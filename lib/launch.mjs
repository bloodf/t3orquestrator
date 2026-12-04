import { controllerEffect, controllerFence } from './controller.mjs';
// Plan start and unit launch. Locks are only held around file reads and writes, never around t3 or git.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { commit, readState, unitOf } from './ledger.mjs';
import {
  freeSlots, listLeases, liveLeases, reachedProvider, writeLease, DEFAULT_LEASE_TTL_MINUTES,
  completeStartReservation, cancelStartReservation, markStartUncertain,
} from './leases.mjs';
import { emptyRegistry } from './registry.mjs';
import { markUsed, recordFailure, recordLimit } from './health.mjs';
import { unitTitle } from './thread-title.mjs';
import { classifyFailure, hostRefusal, noThreadCreated } from './limits.mjs';
import { lastSafeLine } from './gaterun.mjs';
import { readJson, writeJsonAtomic } from './store.mjs';
import { loadProjectConfig } from './config.mjs';
import { withLock } from './lock.mjs';
import { repairing } from './share-repair.mjs';
import { storeForCommit, storeLine } from './dep-store.mjs';
import { confirmResourceClaim, reserveResourceClaim, resourceClaimForReservation } from './resource-budget.mjs';
import { commitCount, continuation, handOver } from './continue.mjs';
import {
  dependencyLines, eligibleShares, linkThreadWorktree,
} from './share.mjs';
import {
  archiveRoot, gateFile, leasesDir, workerTmpDir, machineConfigPath, machineLockPath, projectConfigPath, registryPath,
} from './paths.mjs';

export const withMachine = (fx, fn) => withLock(machineLockPath(fx.env), fn);

export function updateRegistry(fx, fn) {
  return withMachine(fx, async () => {
    const file = registryPath(fx.env);
    await writeJsonAtomic(file, fn(await readJson(file, emptyRegistry())));
  });
}

export function failureText(failures) {
  return failures.map((f) => `- ${f}`).join('\n');
}

const MAX_TAIL_LINES = 15;
const MAX_TAIL_CHARS = 2000;
const UNDO_FLAGS = ['skipped-test', 'placeholder', 'test-weakened', 'deleted-test'];

function tailOf(text) {
  const lines = String(text).split('\n').slice(-MAX_TAIL_LINES).join('\n');
  return lines.length > MAX_TAIL_CHARS ? lines.slice(-MAX_TAIL_CHARS) : lines;
}

// What a worker needs to fix a failed gate: the failures, the failing step's output tail, and the flags
// naming what to undo. The gate result is best effort: a missing or unreadable file adds nothing.
export async function gateFeedback(cwd, unit, gateAttempt, failures) {
  let result = null;
  try {
    result = await readJson(gateFile(cwd, unit, gateAttempt, 'json'), null);
  } catch {
    result = null; // unreadable result: send the failures without the output
  }
  const step = (result?.steps ?? []).find((s) => s.code !== 0);
  const flags = (result?.flags ?? []).filter((f) => UNDO_FLAGS.includes(f.kind));
  return [
    failureText(failures),
    ...(step ? [`Output of the failing step (${step.name}):\n${tailOf(step.tail)}`] : []),
    ...flags.map((f) => `Flag: ${f.kind} ${f.path} — ${f.detail}`),
  ].join('\n');
}

// planId is the start second in base36; an archived plan may already own it, so take the next free second.
async function freePlanId(cwd, seconds) {
  for (let s = seconds; ; s += 1) {
    const id = s.toString(36);
    const taken = await fs.stat(path.join(archiveRoot(cwd), id)).then(() => true, (e) => {
      if (e.code === 'ENOENT') return false;
      throw e;
    });
    if (!taken) return id;
  }
}

export async function ensurePlanStarted(fx, { plan, config }) {
  const current = await readState(fx.cwd);
  if (current.plan.planId !== null) return current.plan;
  const baseSha = fx.git.resolveSha(fx.cwd, plan.base || config.base); // subprocess: before the lock
  const planId = await freePlanId(fx.cwd, Math.floor(fx.now() / 1000));
  const { state } = await commit(fx.cwd, (s) => (s.plan.planId !== null ? [] : [{
    type: 'plan-started', unit: null, at: fx.now(), planId, baseSha, integrationBranch: `orq/${planId}/integration`, goal: plan.goal,
  }]));
  return state.plan;
}

const isDropped = (state, unit) => unitOf(state, unit).state === 'dropped';

export const ttlMs = (config) => (config.leaseTtlMinutes ?? DEFAULT_LEASE_TTL_MINUTES) * 60_000;

// Under the machine lock: re-count the leases that hold a slot under the machine cap and the project's own cap
// (read here, so units, reviews and decisions all obey it), and reserve one, or return null.
export async function reserve(fx, a, cap, ttlMs) {
  const dir = leasesDir(fx.env);
  const projectId = createHash('sha256').update(fx.cwd).digest('hex').slice(0, 12);
  const id = `reserve-${process.pid}-${projectId}-${a.unit}-a${a.attempt}`;
  const projectCap = (await loadProjectConfig(projectConfigPath(fx.cwd))).cap;
  return withMachine(fx, async () => {
    if (repairing(fx.cwd)) return null; // `orq share repair` holds this project for its walk
    const registry = await readJson(registryPath(fx.env), emptyRegistry());
    const model = registry.models[`${a.instance}::${a.model}`];
    if (model?.available === false) throw Object.assign(new Error(`START_MODEL_UNAVAILABLE: ${a.instance}::${a.model} is unavailable in the local registry; sync capabilities before retrying`), { code: 'START_MODEL_UNAVAILABLE' });
    const leases = await listLeases(dir);
    const pending = leases.find((l) => l.project === fx.cwd && l.unit === a.unit && l.reservation && l.startPending);
    if (pending) throw Object.assign(new Error(`START_OUTCOME_UNCERTAIN: pending start ${pending.threadId}; verify the host start outcome before retrying`), { code: 'START_OUTCOME_UNCERTAIN' });
    if (a.mark && leases.some((l) => l.project === fx.cwd && l.unit === a.unit)) {
      throw Object.assign(new Error(`START_OUTCOME_UNCERTAIN: side-thread identity ${a.unit} is already owned; recover its record before retrying`), { code: 'START_OUTCOME_UNCERTAIN' });
    }
    if (freeSlots({
      cap, projectCap, project: fx.cwd, leases, now: fx.now(), ttlMs,
    }).slots <= 0) return null;
    const machine = await readJson(machineConfigPath(fx.env), {});
    const resourceClaimId = await reserveResourceClaim(fx.env, {
      id, project: fx.cwd, job: a.mark?.kind === 'ask' ? 'decision' : a.mark?.kind === 'review' ? 'review' : 'worker', config: machine.resourceBudget, now: fx.now(),
    }, fx.resourceBudgetDeps);
    await writeLease(dir, {
      threadId: id, project: fx.cwd, unit: a.unit, instance: a.instance, model: a.model, startedAt: fx.now(),
      heartbeatAt: fx.now(), blocked: false, reservation: true, startPending: true, blockedReason: 'START_OUTCOME_UNCERTAIN: pending start; verify the host start outcome before retrying', ...(a.mark ?? {}), ...(resourceClaimId ? { resourceClaimId } : {}),
    });
    return id;
  });
}

// Threads on an instance now, by the machine's live leases: what a provider refusal is measured against (health.mjs).
// own: the refused launch's reservation, counted; another launch's pending reservation has not reached the provider.
export const instanceLeases = async (fx, instance, own = null) => liveLeases(await listLeases(leasesDir(fx.env)), fx.now(), DEFAULT_LEASE_TTL_MINUTES * 60_000)
  .filter((l) => l.instance === instance && reachedProvider(l, own)).length;

async function startFailed(fx, a, launched, reservation, error, entered) {
  if (!entered) {
    await withMachine(fx, () => cancelStartReservation(leasesDir(fx.env), reservation, { neverStarted: true }));
    return { skipped: error.message };
  }
  // T3 said it created no thread: a proven non-start. The reservation goes, no provider is judged, and the unit stays
  // queued for the next poll; the ledger counts the refusal, so a refusal that repeats reaches a judgment (tick.mjs)
  if (noThreadCreated(error.message)) {
    await withMachine(fx, () => cancelStartReservation(leasesDir(fx.env), reservation, { neverStarted: true }));
    const reason = lastSafeLine(error.message);
    await commit(fx.cwd, (s) => (unitOf(s, a.unit).state !== 'queued' ? [] : [{ type: 'start-refused', unit: a.unit, at: fx.now(), key: a.key, reason }]));
    return { skipped: `T3 made no thread: ${reason}` };
  }
  const note = await withMachine(fx, () => markStartUncertain(leasesDir(fx.env), reservation, error));
  // T3 itself refused (no thread, no repository, its RPC failed): no provider is judged, the next poll retries
  const host = hostRefusal(error.message);
  const limit = host ? null : classifyFailure(error.message, fx.now()); // t3 relays the provider's refusal: `… failed (exit n): <text>`
  await commit(fx.cwd, (s) => (isDropped(s, a.unit) ? [] : [
    { ...launched, threadId: null, at: fx.now() },
    { type: 'thread-ended', unit: a.unit, at: fx.now(), status: 'start-failed', ...(limit ? { limit } : {}), ...(host ? { host: true } : {}) },
  ]));
  if (host) return { error: error.message, note };
  const running = limit ? await instanceLeases(fx, a.instance, reservation) : undefined; // its own reservation included
  await updateRegistry(fx, (r) => (limit ? recordLimit(r, a.key, limit, fx.now(), { running }) : recordFailure(r, a.key, { now: fx.now(), jobClass: a.job, kind: 'unknown' })));
  return { error: error.message, note };
}

// The real lease is the write-ahead record of a launch: it holds everything the `launched` event needs,
// so a crash before the ledger append is adopted on the next poll instead of launching twice.
// After a provider failure the unit went to another model: the ledger and `orq status` say from where and why.
function reroute(a, failed) {
  if (!failed?.key || failed.key === a.key) return null;
  const reason = failed.limit?.kind ?? failed.status;
  return { type: 'rerouted', unit: a.unit, from: failed.key, to: a.key, reason, ...(failed.limit ? { detail: failed.limit.reason } : {}) };
}

async function recordStart(fx, a, launched, reservation, threadId, notes = [], failed = null) {
  const dir = leasesDir(fx.env);
  const { type, at, ...fields } = launched;
  await withMachine(fx, async () => {
    const resourceClaimId = await resourceClaimForReservation(fx.env, reservation);
    await confirmResourceClaim(fx.env, resourceClaimId, threadId);
    await writeLease(dir, {
      ...fields, threadId, startReservationId: reservation, project: fx.cwd, startedAt: fx.now(), heartbeatAt: fx.now(), blocked: false,
      ...(resourceClaimId ? { resourceClaimId } : {}),
    });
    await completeStartReservation(dir, reservation, threadId);
  });
  let dropped = false;
  const moved = reroute(a, failed);
  await commit(fx.cwd, (s) => {
    dropped = isDropped(s, a.unit); // `orq unit drop` ran while the thread was starting
    return dropped ? [] : [{ ...launched, threadId, at: fx.now() }, ...(moved ? [{ ...moved, at: fx.now() }] : [])];
  });
  await updateRegistry(fx, (r) => markUsed(r, a.key, fx.now()));
  const limited = moved?.detail ? `note: unit ${a.unit} rerouted from ${moved.from} to ${moved.to} (${moved.reason}: ${moved.detail})` : null;
  const below = a.wantedTier ? `note: unit ${a.unit} wanted tier ${a.wantedTier}; launched on ${a.key} (tier ${a.tier}), the best available` : null;
  const all = [...notes, ...[limited, below].filter(Boolean)];
  if (!dropped) return all.length ? { threadId, notes: all } : { threadId };
  // A dropped unit can still have a living thread. Keep its resource ownership until terminal evidence.
  await withMachine(fx, async () => {
    const held = (await listLeases(dir)).find((l) => l.threadId === threadId);
    if (held) await writeLease(dir, { ...held, abandoned: true, abandonedAt: held.abandonedAt ?? fx.now() });
  });
  return { orphaned: threadId, note: `note: unit ${a.unit} was dropped while launching; thread ${threadId} left running — interrupt it` };
}

const shq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
export const tmpLine = (dir) => `Temp files: use $ORQ_TMP (${dir}), never /tmp. In every shell, before installs or tests: export ORQ_TMP=${shq(dir)}; export TMPDIR="$ORQ_TMP" TMP="$ORQ_TMP" TEMP="$ORQ_TMP"`;

export async function launchUnit(fx, a, {
  plan, config, cap, machine = {},
}) {
  const fence = await controllerFence(fx.cwd, fx.env?.T3CODE_THREAD_ID, fx.controllerGeneration);
  if (fence) return { skipped: `controller fenced: ${fence}` };
  const planState = await ensurePlanStarted(fx, { plan, config });
  const u = unitOf(await readState(fx.cwd), a.unit);
  if (u.state !== 'queued' || Math.max(1, u.attempt) !== a.attempt) return { skipped: 'already launched' };
  const spec = plan.units.find((x) => x.id === a.unit);
  const order = await fs.readFile(path.join(fx.cwd, spec.order), 'utf8');
  let reservation;
  try { reservation = await reserve(fx, a, cap, ttlMs(config)); } catch (e) {
    if (!e.code?.startsWith('RESOURCE_BUDGET_') && e.code !== 'START_OUTCOME_UNCERTAIN' && e.code !== 'START_MODEL_UNAVAILABLE') throw e;
    return { skipped: e.message };
  }
  if (reservation === null) return { skipped: 'cap reached' };
  const branch = `orq/${planState.planId}/${a.unit}-a${a.attempt}${u.launches > 0 ? `-l${u.launches + 1}` : ''}`;
  const prev = continuation(fx, u, a.attempt); // after a provider failure: start where that worker stopped
  const continues = prev !== null && prev.commits > 0;
  // a continued unit keeps its first base, so the gate judges the inherited commits with the new ones
  const baseSha = continues ? prev.base : (await readState(fx.cwd)).plan.integrationHead;
  const launched = {
    type: 'launched', unit: a.unit, attempt: a.attempt, launch: u.launches + 1, key: a.key, instance: a.instance, model: a.model,
    branch, baseSha, tier: a.tier, family: a.family ?? null, ...(a.wantedTier ? { wantedTier: a.wantedTier } : {}),
    ...(continues ? { continues: prev.head, continuesKey: prev.failedKey } : {}),
  };
  const report = a.failures?.length ? await gateFeedback(fx.cwd, a.unit, a.attempt - 1, a.failures) : null;
  // decided before launch, from git: the thread is told, then its worktree is linked once it exists
  const shared = eligibleShares({
    cwd: fx.cwd, commit: continues ? prev.head : baseSha, paths: config.share ?? [], unit: spec, git: fx.git,
  });
  // npm: node_modules hard-linked from the install store, when a gate already installed this commit's dependencies
  const store = storeForCommit({
    cwd: fx.cwd, git: fx.git, commit: continues ? prev.head : baseSha, setup: config.checks?.setup, unit: spec, machine, project: config, shared, keyOf: fx.deps?.depStoreKey,
  });
  // T3 starts the thread with its own environment: the order carries the temp dir, on the project's disk, not /tmp
  const tmp = workerTmpDir(fx.cwd, a.unit, a.attempt);
  await fs.mkdir(tmp, { recursive: true });
  const message = [
    // attempt 2 exists to fix the commits attempt 1's gate rejected: continuing it inherits them, with the failures
    prev && (continues || prev.oldPath) ? handOver({ ...prev, rejected: a.attempt === 2 && Boolean(a.failures?.length) }) : null, report ? `Previous attempt failed the gate:\n${report}` : null,
    ...dependencyLines(fx.cwd, shared, config.install ?? null), store ? storeLine : null, order, tmpLine(tmp),
  ].filter(Boolean).join('\n\n');
  const notes = continues ? [`note: unit ${a.unit} continues on ${a.key} from ${commitCount(prev.commits)} left by ${prev.failedKey}`] : [];
  let threadId;
  // The pending reservation survives a lost response or a crash before recordStart writes the successor.
  const run = { ...launched, runStartedAt: fx.now() }; // before the start: a refusal logged at once belongs to this run
  let entered = false;
  try {
    ({ threadId } = await controllerEffect(fx.cwd, fx.env?.T3CODE_THREAD_ID, () => {
      entered = true;
      return fx.t3.startThread({
        project: fx.cwd, message, provider: a.instance, model: a.model, worktree: continues ? prev.head : baseSha, branch, title: unitTitle(spec),
      });
    }, fx.controllerGeneration));
  } catch (e) {
    return startFailed(fx, a, run, reservation, e, entered);
  }
  const started = await recordStart(fx, a, run, reservation, threadId, notes, u.failedLaunch);
  if (!started.threadId || (shared.length === 0 && !store)) return started;
  const l = await linkThreadWorktree(fx, threadId, shared, store ? { restore: (dir) => store.restore(dir) } : {});
  const linkNotes = [
    l.missing.length ? `note: unit ${a.unit}: dependencies not linked: ${l.missing.join(', ')} (${l.why})` : null,
    l.restored === false ? `note: unit ${a.unit}: node_modules not linked from the install store; its thread installs its own` : null,
  ].filter(Boolean);
  return linkNotes.length ? { ...started, notes: [...(started.notes ?? []), ...linkNotes] } : started;
}
