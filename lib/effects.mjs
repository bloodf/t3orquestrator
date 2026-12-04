// Perform one action decided by tick. Controller-fenced mutations share the project lock with stop/takeover;
// other result events re-check that they still apply when committed (a unit may have been dropped).
import { integrate } from './integrate.mjs';
import { controllerEffect } from './controller.mjs';
import { resourceClaimForReservation, confirmResourceClaim } from './resource-budget.mjs';
import {
  commit, commitLocked, readState, unitOf,
} from './ledger.mjs';
import {
  abandonLease, cancelStartReservation, completeStartReservation, markStartUncertain, recordStartSuccessor, removeLease, setLeaseBlocked, writeLease,
} from './leases.mjs';
import {
  markAlive, recordFailure, recordLimit, recordResult, recordSuccess,
} from './health.mjs';
import path from 'node:path';
import { integrationDir, leasesDir, projectDir } from './paths.mjs';
import { moveBranch, stripUnitCredit } from './strip-credit.mjs';
import {
  gateFeedback, launchUnit, reserve, ttlMs, updateRegistry, withMachine,
} from './launch.mjs';
import { startFinalGate, startUnitGate } from './gaterun.mjs';
import { awaitsFeedback, CONFLICT } from './tick-util.mjs';
import { removeUnitWorktrees } from './worktree-cleanup.mjs';
import { prunedUnits, setPrunedUnits } from './worktree-caches.mjs';
import { removeUnitTmp } from './cleanup.mjs';
import { installLine, replaceOldShares } from './share.mjs';
import { recordIntegrated } from './proof.mjs';
import { defaultExec } from './git.mjs';

const lastLine = (message) => String(message).trim().split('\n').at(-1);
const commitIf = (fx, unit, applies, events) => commit(fx.cwd, (s) => (applies(unitOf(s, unit)) ? events() : []));
const isPassed = (u) => u.state === 'passed';

// A worker whose turn ended without a commit (seen: a progress note, "INCOMPLETE", in any language) gets a plain
// instruction instead of a failure list: it is the implementer, and asking is the only way to stop. A worker that
// stopped with BLOCKED or NEEDS_CONTEXT is quoted and asked to go on, or to name the one thing it lacks.
export function feedbackMessage(failures, report) {
  const stop = (failures ?? []).find((f) => String(f).startsWith('worker reported '));
  if (stop) {
    return [
      `You stopped with: "${String(stop).slice('worker reported '.length)}".`,
      'Unfinished work is not a blocker: you are the implementer, so continue the work order in this worktree, commit it, then report.',
      'A file outside "You may write" that the goal needs and that "You must not touch" does not list is yours to edit, unless it is a package manifest or lockfile: edit it and name it in your report. Do not ask for it.',
      'If you truly cannot go on without something you do not have, reply again with first line BLOCKED (or NEEDS_CONTEXT) and name the one specific thing you need and where you looked for it.',
    ].join('\n');
  }
  const conflict = (failures ?? []).find((f) => String(f).startsWith(CONFLICT));
  if (conflict) return `Your work passed its checks, but it could not be merged: ${conflict}`;
  const none = (failures ?? []).find((f) => String(f).startsWith('no commits on top of '));
  if (!none) return `The gate rejected this work:\n${report}\nFix it, commit, and report.`;
  return [
    `Your turn ended with nothing committed (${none}), so the work order is not done.`,
    'You are the implementer of this work order: do the work in this worktree yourself, commit it, then report.',
    'Do not wait for another thread or for approval, and do not end your turn to report progress.',
    'If something truly blocks you, or you find that nothing needs to change, reply with first line BLOCKED or NEEDS_CONTEXT and say why.',
  ].join('\n');
}

export const MAX_CONFLICTS = 2; // per launch: past it the plan's paths overlap, and that is the orchestrator's call

// A unit that conflicts goes back to its worker, which merges the head and resolves it: a fresh worker for a
// conflict redid the whole unit (seen: about an hour each time, and the head moved on and conflicted again).
function conflictEvent(u, files, head) {
  const reason = `merge conflict: ${files.join(', ')}`;
  if (!u.threadId || u.conflicts >= MAX_CONFLICTS) return { type: 'needs-judgment', reason };
  const failures = [`${CONFLICT}${files.join(', ')}: other units landed first. In this worktree run \`git merge ${head}\` `
    + '(exactly this commit, not the branch, which moves), resolve each conflict keeping both sides\' changes, run the checks that cover those files, commit, and report.'];
  return { type: 'conflicted', failures, baseSha: head };
}

async function integrateUnitLocked(fx, unit) {
  const { plan, units } = await readState(fx.cwd);
  const u = units[unit];
  if (!u || !isPassed(u)) return { skipped: 'not passed' };
  let r;
  let sha = u.headSha;
  let move = null;
  try {
    // its own commits lose any tool or model credit first: same trees, so the gate's verdict holds for them
    ({ head: sha, move } = stripUnitCredit({
      git: fx.git, cwd: fx.cwd, head: u.headSha, stop: [plan.integrationHead], branch: u.branch, scratch: path.join(projectDir(fx.cwd), 'commit.tmp'),
    }));
    r = integrate({
      repo: fx.cwd, dir: integrationDir(fx.cwd), branch: plan.integrationBranch, baseSha: plan.baseSha,
      units: [{ id: unit, sha }], git: fx.git,
    });
    if (r.ok) moveBranch(fx.git, fx.cwd, move); // a conflict leaves the worker's branch as it was
  } catch (e) {
    await commitLocked(fx.cwd, (state) => isPassed(unitOf(state, unit)) ? [{ type: 'needs-judgment', unit, at: fx.now(), reason: `integrate failed: ${lastLine(e.message)}` }] : []);
    return { error: e.message };
  }
  const e = r.ok ? { type: 'integrated', sha, head: r.head, ...(sha === u.headSha ? {} : { original: u.headSha }) } : conflictEvent(u, r.conflict.files, plan.integrationHead);
  const { events } = await commitLocked(fx.cwd, (state) => isPassed(unitOf(state, unit)) ? [{ ...e, unit, at: fx.now() }] : []);
  // this check set worked: later checkouts of it start at full width (proof.mjs). A failed write only loses that
  if (r.ok && events.length && fx.checks) {
    await recordIntegrated({
      env: fx.env, cwd: fx.cwd, exec: fx.deps?.gitExec ?? defaultExec, checks: fx.checks, gated: u.headSha, before: plan.integrationHead, head: r.head, now: fx.now(),
    }).catch(() => {});
  }
  // merged: its threads' checkouts only take disk now (with cleanup on, `orq wait` sweeps them right after this poll)
  if (r.ok && events.length && !fx.cleanup) await removeUnitWorktrees(fx, unit);
  if (r.ok && events.length) { try { removeUnitTmp(fx.cwd, unit); } catch { /* the next cleanup tries again */ } }
  return {};
}

const integrateUnit = (fx, unit) => controllerEffect(fx.cwd, fx.env?.T3CODE_THREAD_ID, () => integrateUnitLocked(fx, unit), fx.controllerGeneration);

// Keep intent through the ledger acknowledgement. A crash before acknowledgement must not resend.
async function sendFeedback(fx, a, run) {
  const awaiting = (u) => awaitsFeedback(u) && u.threadId === a.threadId;
  const u = unitOf(await readState(fx.cwd), a.unit);
  if (!awaiting(u)) return { skipped: 'no longer awaiting feedback' };
  const dir = leasesDir(fx.env);
  let reservation;
  try { reservation = await reserve(fx, a, run.cap, ttlMs(run.config)); } catch (e) {
    if (/^RESOURCE_BUDGET_/.test(e.code ?? '') || e.code === 'START_OUTCOME_UNCERTAIN') return { skipped: e.message };
    throw e;
  }
  if (reservation === null) return { skipped: 'cap reached' };
  // read before the send, outside any lock. Feedback quotes the previous attempt's gate; a nudge is about this attempt's
  const report = await gateFeedback(fx.cwd, a.unit, a.attempt - (u.nudge ? 0 : 1), a.failures);
  // an old pnpm link in its worktree (orq once shared pnpm node_modules) becomes a real install before it works again
  const old = replaceOldShares(fx, a.threadId);
  // its worktree's dependency and build caches were pruned while it waited (worktree-caches.mjs): install first
  const pruned = (await prunedUnits(fx.cwd)).includes(a.unit);
  const message = feedbackMessage(a.failures, report);
  const runStartedAt = fx.now(); // before the send: a refusal logged at once belongs to this run
  let entered = false;
  try {
    await controllerEffect(fx.cwd, fx.env?.T3CODE_THREAD_ID, async () => {
      if (!awaiting(unitOf(await readState(fx.cwd), a.unit))) {
        throw new Error('feedback is no longer awaiting acknowledgement');
      }
      entered = true;
      return fx.t3.sendThread(a.threadId, old.installed === false || pruned ? [installLine(fx.cwd, run.config.install ?? null), message].filter(Boolean).join('\n\n') : message);
    }, fx.controllerGeneration);
  } catch (e) {
    if (!entered) {
      await withMachine(fx, () => cancelStartReservation(dir, reservation, { neverStarted: true }));
      return { skipped: e.message };
    }
    await withMachine(fx, () => markStartUncertain(dir, reservation, e.message));
    await commitIf(fx, a.unit, awaiting, () => [{ type: 'needs-judgment', unit: a.unit, at: fx.now(),
      reason: `START_OUTCOME_UNCERTAIN: feedback may be running; reservation ${reservation} retained` }]);
    return { error: e.message, note: `START_OUTCOME_UNCERTAIN: feedback reservation ${reservation} retained; reconcile before retrying` };
  }
  if (pruned) await setPrunedUnits(fx.cwd, (await prunedUnits(fx.cwd)).filter((u) => u !== a.unit)).catch(() => {});
  await withMachine(fx, async () => {
    await recordStartSuccessor(dir, reservation, a.threadId);
    const resourceClaimId = await resourceClaimForReservation(fx.env, reservation);
    if (resourceClaimId) await confirmResourceClaim(fx.env, resourceClaimId, a.threadId);
    await writeLease(dir, {
      ...(resourceClaimId ? { resourceClaimId } : {}),
      threadId: a.threadId, project: fx.cwd, unit: a.unit, instance: a.instance, model: a.model, startedAt: fx.now(), heartbeatAt: fx.now(), runStartedAt, startReservationId: reservation, blocked: false,
    });
  });
  const { events } = await commitIf(fx, a.unit, awaiting, () => [
    { type: 'feedback-sent', unit: a.unit, at: fx.now(), attempt: a.attempt, threadId: a.threadId, runStartedAt },
  ]);
  if (events.length === 0) await withMachine(fx, () => abandonLease(dir, a.threadId, fx.now()));
  else await withMachine(fx, () => completeStartReservation(dir, reservation, a.threadId));
  return {};
}

const lease = (fx, fn) => withMachine(fx, () => fn(leasesDir(fx.env)));

const EFFECTS = {
  launch: (fx, a, run) => launchUnit(fx, a, run),
  'lease-block': (fx, a) => lease(fx, (dir) => setLeaseBlocked(dir, a.threadId, true)),
  'lease-unblock': (fx, a) => lease(fx, (dir) => setLeaseBlocked(dir, a.threadId, false)),
  'lease-remove': (fx, a) => lease(fx, (dir) => removeLease(dir, a.threadId, { terminal: a.terminal, now: fx.now() })),
  'lease-abandon': (fx, a) => lease(fx, (dir) => abandonLease(dir, a.threadId, fx.now())),
  'record-success': (fx, a) => updateRegistry(fx, (r) => recordSuccess(r, a.key, { now: fx.now(), jobClass: a.job, firstPass: a.firstPass })),
  'record-result': (fx, a) => updateRegistry(fx, (r) => (r.models[a.key] ? recordResult(r, a.key, { now: fx.now(), jobClass: a.job, pass: a.pass }) : r)),
  'record-failure': (fx, a) => updateRegistry(fx, (r) => recordFailure(r, a.key, { now: fx.now(), jobClass: a.job, kind: a.kind })),
  'record-limit': (fx, a) => updateRegistry(fx, (r) => (r.models[a.key] ? recordLimit(r, a.key, a.limit, fx.now(), { running: a.running }) : r)),
  'mark-alive': (fx, a) => updateRegistry(fx, (r) => (r.models[a.key] ? markAlive(r, a.key, fx.now()) : r)),
  'gate-start': (fx, a) => startUnitGate(fx, a),
  'final-gate': (fx) => startFinalGate(fx),
  integrate: (fx, a) => integrateUnit(fx, a.unit),
  'send-feedback': (fx, a, run) => sendFeedback(fx, a, run),
};

export async function perform(fx, action, run) {
  const effect = EFFECTS[action.type];
  if (!effect) throw new Error(`unknown action "${action.type}"`);
  return effect(fx, action, run);
}
