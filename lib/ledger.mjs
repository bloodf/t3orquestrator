// Unit lifecycle as an explicit state machine. The ledger is append-only; all state is derived here.
//   queued -> running <-> blocked -> gating -> passed -> integrated, plus failed (needs judgment) and dropped.
// A queued unit's `attempt` is the attempt it will launch as (0 means never launched: launches as 1).
import { appendLine, readLines } from './store.mjs';
import { withLock } from './lock.mjs';
import fs from 'node:fs/promises';
import { archivingPath, ledgerPath, projectLockPath } from './paths.mjs';

export const FINAL = 'integration'; // reserved unit id for the final gate on the integration head
const VERDICTS = ['pass', 'fail', 'no-evidence'];
const OPEN = ['queued', 'running', 'blocked', 'gating', 'passed'];

export function initialUnit() {
  return {
    state: 'queued', attempt: 0, providerFailures: 0, launches: 0, threadId: null, key: null, instance: null,
    model: null, family: null, branch: null, baseSha: null, headSha: null, tier: null, wantedTier: null, minTier: null, tried: [], failedKeys: [], triedInstances: [], lastFailure: null,
    reason: null, setupFailed: false, regate: false, providerJudged: false, judged: false, failedLaunch: null, continues: null, continuesKey: null, flags: [], blockedReported: false, gateStarts: 0, since: null,
    nudge: false, nudges: 0, conflicts: 0, retries: 0, rerouted: null, limitFailures: 0, authFailures: 0, used: [], usedFamily: {}, // used: every model launched, never reset; usedFamily: the family each launch recorded
  };
}

export function emptyState() {
  return {
    plan: {
      planId: null, baseSha: null, integrationBranch: null, integrationHead: null, final: null, finalGateStarts: 0, goal: null,
    },
    units: {},
  };
}

export const unitOf = (state, id) => state.units[id] ?? initialUnit();
// Units that will never run again: their plan paths are free for new units (validatePlan's `done`).
export const doneUnits = (state) => new Set(Object.keys(state.units).filter((id) => ['integrated', 'dropped'].includes(state.units[id].state)));

const sameAttempt = (u, e) => { if (e.attempt !== u.attempt) throw new Error(`${e.type} for unit ${e.unit}: attempt ${e.attempt}, unit is at ${u.attempt}`); };

function onGated(u, e) {
  sameAttempt(u, e);
  if (!VERDICTS.includes(e.verdict)) throw new Error(`gated for unit ${e.unit}: unknown verdict "${e.verdict}"`);
  const common = { headSha: e.headSha, flags: e.flags ?? [], judged: true }; // judged: this launch has had a verdict
  if (e.verdict !== 'fail') return { ...common, state: 'passed' };
  // unanswered: the thread was told to go on and again committed nothing, so the feedback rung (attempt 2) is skipped
  const attempt = u.attempt + (e.unanswered === true && u.attempt === 1 ? 2 : 1);
  if (attempt !== 3) return { ...common, state: 'queued', attempt, lastFailure: e.failures };
  // attempt 3 runs one tier up and never on the model that just failed twice
  const tried = u.key === null || u.tried.includes(u.key) ? u.tried : [...u.tried, u.key];
  return {
    ...common, state: 'queued', attempt, minTier: Math.min(4, (u.tier ?? 1) + 1), tried, lastFailure: e.failures,
  };
}

// event type -> [states it may leave from, patch(unit, event)]
const UNIT_EVENTS = {
  launched: [['queued'], (u, e) => ({
    state: 'running', attempt: e.attempt, launches: u.launches + 1, threadId: e.threadId, key: e.key,
    instance: e.instance, model: e.model, family: e.family ?? null, branch: e.branch, baseSha: e.baseSha, tier: e.tier, wantedTier: e.wantedTier ?? null,
    headSha: null, continues: e.continues ?? null, continuesKey: e.continuesKey ?? null, failedLaunch: null, judged: false,
    since: null, runStartedAt: e.runStartedAt ?? e.at, blockedReported: false, gateStarts: 0, nudge: false, nudges: 0, conflicts: e.continues ? u.conflicts : 0, rerouted: null,
    // the key of the work a continued launch inherits wrote it too
    used: [...new Set([...(u.used ?? []), ...(e.continuesKey ? [e.continuesKey] : []), e.key])],
    usedFamily: e.family ? { ...(u.usedFamily ?? {}), [e.key]: e.family } : (u.usedFamily ?? {}),
    ...(u.startRefusals ? { startRefusals: 0 } : {}),
    // this launch added its key to used: a start that never made a thread wrote nothing, and is taken out again
    usedAdded: !(u.used ?? []).includes(e.key),
    // every launch's keys, so a launch proven never to have run (launch-never-ran) can take its key out of used
    launchLog: [...(u.launchLog ?? []), { launch: u.launches + 1, key: e.key, continuesKey: e.continuesKey ?? null, threadId: e.threadId ?? null }],
  })],
  // the launch that followed a provider failure went elsewhere (launch.mjs): from and to keys, and why
  rerouted: [['running'], (u, e) => ({ rerouted: { from: e.from, to: e.to, reason: e.reason } })],
  blocked: [['running'], () => ({ state: 'blocked', blockedReported: true })],
  unblocked: [['blocked'], () => ({ state: 'running', blockedReported: false })],
  'thread-ended': [['running', 'blocked'], (u, e) => (e.status === 'completed'
    ? { state: 'gating', gateStarts: 0 }
    : {
      // a provider failure: prefer other models and instances, but never exclude one (the backoff spaces retries).
      // A limit (quota, sign-out, capacity: e.limit) is counted apart: the unit waits for a reset (tick judges at 10, or at a 2nd sign-out)
      // e.host: T3 refused the start before any provider thread existed: no provider failure, nothing to avoid
      state: 'queued', threadId: null, providerFailures: u.providerFailures + (e.limit || e.host ? 0 : 1),
      limitFailures: (u.limitFailures ?? 0) + (e.limit ? 1 : 0), authFailures: (u.authFailures ?? 0) + (e.limit?.kind === 'auth' ? 1 : 0),
      // the next launch of the same attempt continues from what this one committed. Only a provider failure sets it
      // and every launch clears it: attempt 3 (one tier up after two gate failures) always starts fresh, while a
      // provider failure during attempt 2's feedback run continues on the commits the gate rejected, with its failures
      failedLaunch: {
        threadId: u.threadId, branch: u.branch, baseSha: u.baseSha, key: u.key, attempt: u.attempt, continues: u.continues, continuesKey: u.continuesKey, status: e.status, limit: e.limit ?? null,
      },
      failedKeys: e.host || u.key === null || u.failedKeys.includes(u.key) ? u.failedKeys : [...u.failedKeys, u.key],
      triedInstances: e.host || u.instance === null || u.triedInstances.includes(u.instance) ? u.triedInstances : [...u.triedInstances, u.instance],
    })],
  'feedback-sent': [['queued'], (u, e) => {
    sameAttempt(u, e);
    // runStartedAt: taken before the send, so a refusal the provider logs at once is of this run (wait-threads.mjs)
    return { state: 'running', threadId: e.threadId, since: e.at, runStartedAt: e.runStartedAt ?? e.at, nudge: false };
  }],
  'gate-started': [['gating'], (u, e) => {
    sameAttempt(u, e);
    return { gateStarts: u.gateStarts + 1, headSha: e.headSha };
  }],
  gated: [['gating'], onGated],
  // the thread's turn ended with nothing committed: unfinished work, not a verdict. The same thread is told to go on
  // (the feedback pass sends it), on the same attempt and once per launch
  unfinished: [['gating'], (u, e) => ({ state: 'queued', nudge: true, nudges: u.nudges + 1, lastFailure: e.failures, headSha: e.headSha })],
  integrated: [['passed'], () => ({ state: 'integrated' })],
  // the merge conflicted: the same thread merges the given head, same attempt; the next gate judges only its own work
  conflicted: [['passed'], (u, e) => ({ state: 'queued', nudge: true, conflicts: u.conflicts + 1, baseSha: e.baseSha, lastFailure: e.failures })],
  // provider: judged because no provider could run it (3 provider failures, no model available), not for its work
  'needs-judgment': [OPEN, (u, e) => ({
    state: 'failed', reason: e.reason, setupFailed: e.setup === true, providerJudged: e.provider === true, regate: e.regate === true,
  })],
  dropped: [[...OPEN, 'failed'], () => ({ state: 'dropped' })],
  // evidence only: `orq start release` proved a pending start never made a thread and freed its reservation
  // and that launch ran no code: its key, when that launch added it, is no author (authors.mjs)
  'start-released': [['queued'], (u, e) => (u.usedAdded && e.key && e.key === u.failedLaunch?.key && u.failedLaunch.threadId === null ? {
    used: u.used.filter((k) => k !== e.key), usedFamily: Object.fromEntries(Object.entries(u.usedFamily ?? {}).filter(([k]) => k !== e.key)), usedAdded: false,
    neverRan: [...(u.neverRan ?? []), u.launches],
  } : {})],
  // evidence only: T3 shows the launch's thread never ran a turn and its branch holds nothing (never-ran.mjs). Its key
  // is no author unless another launch of the unit that is not proven idle used it, or inherited its work
  'launch-never-ran': [[...OPEN, 'failed', 'integrated', 'dropped'], (u, e) => {
    const log = u.launchLog ?? [];
    const own = log.find((l) => l.launch === e.launch && l.key === e.key && l.threadId === e.threadId);
    if (!own || (u.neverRan ?? []).includes(e.launch)) return {};
    const neverRan = [...(u.neverRan ?? []), e.launch];
    const ran = log.some((l) => !neverRan.includes(l.launch) && (l.key === e.key || l.continuesKey === e.key));
    return ran ? { neverRan } : {
      neverRan, used: (u.used ?? []).filter((k) => k !== e.key), usedFamily: Object.fromEntries(Object.entries(u.usedFamily ?? {}).filter(([k]) => k !== e.key)),
    };
  }],
  // T3 said it made no thread (launch.mjs): nothing ran and no provider is judged; tick judges the unit after a few
  'start-refused': [['queued'], (u, e) => ({ startRefusals: (u.startRefusals ?? 0) + 1, lastStartRefusal: e.reason ?? null })],
  retried: [['failed'], (u, e) => (u.setupFailed || (u.regate && !e.tier)
    // the project's setup was fixed, or the gate process died: gate the same commit again (since: null, or it reads
    // as "no new commit after feedback"). With --tier the orchestrator asked for a new worker instead.
    ? { state: 'gating', gateStarts: 0, since: null, reason: null, setupFailed: false, regate: false }
    : {
      // the work a failed provider left is continued only after a judgment for provider reasons and without --tier;
      // any other retry is a new start (the orchestrator may have changed the order)
      // (the relaunch is attempt 1: work left by a later attempt's launch would not be continued, so it is dropped)
      ...(u.providerJudged && !e.tier && u.failedLaunch?.attempt === 1 ? {} : { failedLaunch: null }),
      providerJudged: false, regate: false, nudge: false, retries: (u.retries ?? 0) + 1, ...(u.startRefusals ? { startRefusals: 0 } : {}),
      state: 'queued', attempt: 0, providerFailures: 0, limitFailures: 0, authFailures: 0, tried: [], failedKeys: [], triedInstances: [], minTier: e.tier ?? null, reason: null,
      lastFailure: null, gateStarts: 0,
    })],
};

function applyPlan(state, e) {
  const { plan } = state;
  if (e.type === 'plan-started') {
    if (plan.planId !== null) throw new Error(`plan already started as ${plan.planId}`);
    return {
      ...state,
      plan: {
        ...plan, planId: e.planId, baseSha: e.baseSha, integrationBranch: e.integrationBranch, integrationHead: e.baseSha,
        goal: typeof e.goal === 'string' ? e.goal : null, // the request it started for (older ledgers: unknown)
      },
    };
  }
  if (plan.planId === null) throw new Error(`${e.type}: plan not started`);
  // fields added by continuous mode are set when first written: an older ledger reads them as unset
  const patch = {
    'final-retried': () => ({ final: null, finalGateStarts: 0, finalHeadStarts: 0, noted: null }), // orq unit retry integration
    // green: the head of the latest final run that did not fail, with its verdict and checks.full (`orq ship` ships a pass)
    'final-gated': () => ({
      final: { verdict: e.verdict, failures: e.failures, head: e.head }, ...(e.verdict === 'fail' ? {} : { green: e.head, greenVerdict: e.verdict, greenChecks: e.checks ?? null }),
    }),
    shipped: () => ({ shipped: e.head, ships: (plan.ships ?? 0) + 1 }),
    'final-noted': () => ({ noted: e.head }), // `orq wait` reported this head's failure while units were open
    // orq merged origin's base (e.base) into the integration branch: a new head, like an integration with no unit
    synced: () => ({
      integrationHead: e.to, finalGateStarts: 0, integrations: [...(plan.integrations ?? []), { unit: null, head: e.to }], synced: { from: e.from, to: e.to, base: e.base, at: e.at }, syncConflict: null,
    }),
    'sync-conflicted': () => ({ syncConflict: { base: e.base, files: e.files, at: e.at } }), // tried once per base sha
    // gate-started on FINAL. finalGateStarts resets when a unit integrates; finalHeadStarts counts per head
    'gate-started': () => ({
      finalGateStarts: plan.finalGateStarts + 1, finalStartedAt: e.at, finalHead: e.headSha, finalHeadStarts: e.headSha === plan.finalHead ? (plan.finalHeadStarts ?? 0) + 1 : 1,
    }),
  }[e.type];
  return { ...state, plan: { ...plan, ...patch() } };
}

export function apply(state, e) {
  if (e.type === 'gate-artifact-reconciled') return state; // evidence only (gate-artifacts reconcile)
  const planLevel = ['plan-started', 'final-gated', 'final-retried', 'shipped', 'final-noted', 'synced', 'sync-conflicted'].includes(e.type);
  if (planLevel || (e.type === 'gate-started' && e.unit === FINAL)) return applyPlan(state, e);
  const entry = UNIT_EVENTS[e.type];
  if (!entry) throw new Error(`unknown event type "${e.type}"`);
  if (e.type === 'launched' && state.plan.planId === null) throw new Error('launched: plan not started');
  const [from, patch] = entry;
  const u = unitOf(state, e.unit);
  if (!from.includes(u.state)) throw new Error(`illegal transition for unit ${e.unit}: ${e.type} from ${u.state}`);
  // a new integration head needs its own final gate. integrations: each unit with the head its merge made, in order
  const plan = e.type === 'integrated' ? {
    ...state.plan, integrationHead: e.head, finalGateStarts: 0, lastIntegratedAt: e.at, firstIntegratedAt: state.plan.firstIntegratedAt ?? e.at, integrations: [...(state.plan.integrations ?? []), { unit: e.unit, head: e.head }],
  } : state.plan;
  return { plan, units: { ...state.units, [e.unit]: { ...u, ...patch(u, e) } } };
}

export const reduce = (events) => events.reduce(apply, emptyState());

// Ledger I/O. Only orq writes the ledger, always under the project lock; never run a subprocess inside `fn`.
// While `orq plan archive` is unfinished the plan state is frozen: everything that reads or writes it refuses,
// so nothing can change between a crash and the re-run that completes the archive.
export async function assertNotArchiving(cwd) {
  let marker;
  try {
    marker = JSON.parse(await fs.readFile(archivingPath(cwd), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return;
    marker = { planId: 'unknown' }; // a torn marker still freezes the project
  }
  const err = new Error(`an archive of plan ${marker.planId ?? marker.name} was interrupted; run "orq plan archive" to finish it (or delete .orq/archiving.json to unfreeze without archiving)`);
  err.exitCode = 4;
  throw err;
}

export async function readState(cwd) {
  await assertNotArchiving(cwd);
  return reduce(await readLines(ledgerPath(cwd)));
}
export const readStateLocked = (cwd) => withLock(projectLockPath(cwd), () => readState(cwd));

// Only for callers already holding projectLockPath, such as a fenced integration transaction.
export async function commitLocked(cwd, fn) {
  await assertNotArchiving(cwd);
  const state = reduce(await readLines(ledgerPath(cwd)));
  const events = await fn(state);
  const next = events.reduce(apply, state);
  for (const e of events) await appendLine(ledgerPath(cwd), e);
  return { state: next, events };
}

export const commit = (cwd, fn) => withLock(projectLockPath(cwd), () => commitLocked(cwd, fn));

export { authorsOf } from './authors.mjs'; // review/fix routing, kept apart for size
