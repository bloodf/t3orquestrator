// `orq plan archive`: put a finished plan away so the next request starts a fresh plan, ledger and integration
// branch. The checks and side jobs live here; the crash-safe move and its marker are in archive-move.mjs.
import fs from 'node:fs/promises';
import path from 'node:path';
import { reduce, unitOf, FINAL } from './ledger.mjs';
import { replacedPlan } from './plan-guard.mjs';
import { readJson, readLines } from './store.mjs';
import { withLock, withRunnerLock as waitRunnerLock } from './lock.mjs';
import { collectGate, pidAlive, lastSafeLine } from './gaterun.mjs';
import { createGit, defaultExec as gitExec } from './git.mjs';
import { cleanAll } from './cleanup.mjs';
import { cleanupLines, t3Threads } from './sweep.mjs';
import { listLeases, removeLease, abandonLease } from './leases.mjs';
import { verificationArchiveBlocker } from './verification.mjs';
import {
  ArchiveRefused, NAME, exists, moveState, wayOut, writeMarker,
} from './archive-move.mjs';
import {
  archiveRoot, archivingPath, integrationDir, leasesDir, ledgerPath, machineLockPath, planPath, projectLockPath, reviewsPath, asksPath, runnerLockPath,
} from './paths.mjs';

export { ArchiveRefused };
const IN_FLIGHT = ['running', 'blocked', 'gating', 'passed'];

// Everything archive needs to decide, read from disk (call it under the project lock to act on it).
async function inspect(cwd, now) {
  const has = (await exists(planPath(cwd))) || (await exists(ledgerPath(cwd)));
  const plan = await readJson(planPath(cwd), null);
  const state = reduce(await readLines(ledgerPath(cwd)));
  const ids = [...new Set([...(Array.isArray(plan?.units) ? plan.units.map((u) => u.id) : []), ...Object.keys(state.units)])];
  const busy = ids.find((id) => IN_FLIGHT.includes(unitOf(state, id).state));
  // finalHeadStarts: in continuous mode a final run outlives the integration that reset finalGateStarts
  const finalStarted = state.plan.finalGateStarts > 0 || (state.plan.finalHeadStarts ?? 0) > 0;
  const finalRunning = finalStarted && (await collectGate({ cwd, isAlive: pidAlive }, FINAL, 1)).running;
  const review = (await readJson(reviewsPath(cwd), { reviews: [] }))?.reviews?.find((r) => r?.status === 'running');
  const ask = (await readJson(asksPath(cwd), { asks: [] }))?.asks?.find((a) => a?.status === 'running');
  const verification = await verificationArchiveBlocker(cwd);
  const blocker = (busy && `unit ${busy} is ${unitOf(state, busy).state}`)
    || (finalRunning && 'the final gate is running')
    || (review && `review ${review.n} is running`)
    || (ask && `decision ${ask.n} is running`) || verification;
  const { planId } = state.plan;
  if (planId !== null && !NAME.test(planId)) throw new ArchiveRefused(`invalid planId "${planId}" in the ledger`);
  // plan.json replaced by the next request: archive the ledger, keep plan.json and the work orders for that request
  const replaced = plan !== null && replacedPlan(plan, state) !== null;
  return {
    has, blocker, planId, base: planId ?? `unstarted-${now.toString(36)}`, keep: replaced ? ['plan.json', 'orders'] : [],
  };
}

// The integration worktree belongs to the archived plan; its branch is kept. Runs git: never under the project lock.
async function removeIntegrationWorktree(cwd, git) {
  const dir = integrationDir(cwd);
  if (!(await exists(dir))) return;
  if (!(await exists(path.join(dir, '.git')))) throw new ArchiveRefused(`${dir} exists but is not a git worktree`);
  const { clean, files } = git.isClean(dir);
  if (!clean) throw new ArchiveRefused(`the integration worktree has uncommitted changes (${files.slice(0, 3).join(', ')})`);
  if (git.gateStatus(dir) !== '') throw new ArchiveRefused('the integration worktree contains untracked or ignored content');
  const removed = git.tryRemoveWorktree(cwd, dir);
  if (!removed.ok) throw new ArchiveRefused(`the integration worktree was retained: ${removed.error}`);
}

// Worker, review and decision worktrees (branch orq/*) of this and earlier plans, by the rules of cleanup.mjs: no
// branch delete, salvage or --force. Archiving never discards uncommitted work.
// Runs git and t3: never under the project lock; never fails the archive.
async function removeWorkerWorktrees(ctx) {
  try {
    const fx = {
      cwd: ctx.cwd, env: ctx.env, now: ctx.now, git: createGit({ exec: ctx.deps?.gitExec ?? gitExec }),
    };
    const threads = await t3Threads(ctx);
    return cleanupLines(await cleanAll(fx, { threads, force: false }));
  } catch (e) {
    return [`note: worker worktree cleanup failed: ${lastSafeLine(e.message)}`];
  }
}

// Holding the runner lock keeps `orq wait` out for the whole archive; a running wait refuses it.
async function withRunnerLock(cwd, fn, opts) {
  const file = runnerLockPath(cwd);
  try {
    return await waitRunnerLock(file, fn, opts); // a pump's poll is waited for
  } catch (e) {
    if (!String(e.message).startsWith(`lock busy: ${file}`)) throw e;
    const held = await readJson(file, null);
    if (held?.pump) throw new ArchiveRefused(`orq pump poll still running (pid ${held.pid ?? 'unknown'}); retry`);
    throw new ArchiveRefused(`orq wait is running (pid ${held?.pid ?? 'unknown'})`);
  }
}

async function removeProjectLeases(ctx) {
  const threads = await t3Threads(ctx);
  const observed = new Map((threads ?? []).map((t) => [t.id, t]));
  return withLock(machineLockPath(ctx.env), async () => {
    const dir = leasesDir(ctx.env);
    const all = (await listLeases(dir)).filter((l) => l.project === ctx.cwd);
    const kept = [];
    let removed = 0;
    for (const l of all) {
      if (!l.reservation && await removeLease(dir, l.threadId, { terminal: observed.get(l.threadId) })) removed++;
      else {
        await abandonLease(dir, l.threadId);
        kept.push(l.threadId);
      }
    }
    return { removed, kept };
  });
}

// Decisions archived while their thread still ran: nothing will read their outcome now.
const runningAsks = (doc) => (Array.isArray(doc?.asks) ? doc.asks : []).filter((a) => a?.status === 'running')
  .map((a) => `note: decision ${a.n} is still running in thread ${a.threadId}; its outcome will not be recorded`);

// What the archive holds, read back from it: the ledger and plan as they were when archived.
async function report(cwd, marker, notes) {
  const { planId, name } = marker;
  const dir = path.join(archiveRoot(cwd), name);
  const plan = await readJson(path.join(dir, 'plan.json'), null);
  const state = reduce(await readLines(path.join(dir, 'ledger.jsonl')));
  const ids = [...new Set([...(Array.isArray(plan?.units) ? plan.units.map((u) => u.id) : []), ...Object.keys(state.units)])];
  const integrated = ids.filter((id) => unitOf(state, id).state === 'integrated');
  const open = ids.filter((id) => ['queued', 'failed'].includes(unitOf(state, id).state));
  return [
    `archived: plan ${planId ?? name} (${integrated.length} integrated, ${ids.length - integrated.length} not) -> .orq/archive/${name}/`,
    ...(state.plan.integrationBranch ? [`integration branch kept: ${state.plan.integrationBranch}`] : []),
    ...(open.length ? [`note: ${open.length} units were not integrated: ${open.join(', ')}`] : []),
    ...runningAsks(await readJson(path.join(dir, 'asks.json'), null)),
    ...((marker.keep ?? []).includes('plan.json') ? ['note: plan.json did not match the ledger; archived the ledger and kept plan.json for the next request'] : []),
    ...notes,
  ];
}

// Under the project lock: start a new archive (checks, then the marker first) or resume an interrupted one.
async function markOrResume(ctx, onStep) {
  const resumed = await readJson(archivingPath(ctx.cwd), null);
  if (resumed) return resumed;
  const now = await inspect(ctx.cwd, ctx.now());
  if (!now.has) throw new ArchiveRefused('nothing to archive');
  if (now.blocker) throw new ArchiveRefused(now.blocker);
  const marker = await writeMarker(ctx.cwd, {
    planId: now.planId, base: now.base, now: ctx.now(), keep: now.keep,
  });
  await onStep('marker written');
  return marker;
}

// Lock order: runner lock (whole run) -> project lock (the move only); machine lock after the project lock is released.
export function archivePlan(ctx, { onStep = async () => {} } = {}) {
  const { cwd } = ctx;
  return withRunnerLock(cwd, async () => { // deps.runnerLock: how long to wait for a pump (tests)
    if (!(await exists(archivingPath(cwd)))) {
      const before = await inspect(cwd, ctx.now());
      if (!before.has) throw new ArchiveRefused('nothing to archive');
      if (before.blocker) throw new ArchiveRefused(before.blocker);
    }
    await removeIntegrationWorktree(cwd, createGit({ exec: ctx.deps?.gitExec ?? gitExec }));
    const marker = await withLock(projectLockPath(cwd), async () => {
      const m = await markOrResume(ctx, onStep);
      try {
        await moveState(cwd, m, ctx.now(), onStep);
      } catch (e) {
        const cause = String(e.message).trim().split('\n').at(-1).replace(/\.$/, '');
        throw new ArchiveRefused(`${cause}. ${wayOut(m.name)}`);
      }
      return m;
    });
    const notes = await removeWorkerWorktrees(ctx); // a dropped unit's stays: its thread may still run
    const { removed, kept } = await removeProjectLeases(ctx);
    if (removed) notes.push(`note: removed ${removed} lease${removed === 1 ? '' : 's'} left by the archived plan`);
    notes.push(...kept.map((id) => `note: thread ${id} was given up and may still be running: interrupt it (t3_thread_interrupt)`));
    return report(cwd, marker, notes);
  }, ctx.deps?.runnerLock);
}

// {count, latest} of the archived plans; latest by archive time.
export async function listArchives(cwd) {
  let names = [];
  try {
    names = (await fs.readdir(archiveRoot(cwd))).filter((n) => !n.startsWith('.'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const marks = await Promise.all(names.map((n) => readJson(path.join(archiveRoot(cwd), n, 'archive.json'), { name: n, archivedAt: 0 })));
  const latest = marks.reduce((a, b) => (b.archivedAt > (a?.archivedAt ?? -1) ? b : a), null);
  return { count: names.length, latest: latest?.name ?? null };
}
