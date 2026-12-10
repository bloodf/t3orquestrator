// Tick passes after the threads are observed: gate results, feedback, and integration of passed units.
import { unitOf, FINAL } from './domain/lifecycle/state.mjs';
import {
  unitIds, jobOf, emit, awaitsFeedback, fixFirst, ramp,
} from './tick-util.mjs';

const MAX_GATE_STARTS = 2; // a start after a recovered dead allocation (g.recovered) is not counted against it
// gates in checks.setup at once, over every project on the machine: one per 16 cores, at least one
export const GATE_RAMP_CORES = 16;
const NO_GATE = { running: false, result: null };
const NO_GATES = { setups: 0, units: 0, finals: 0 };
const machine = (t) => ({ ...NO_GATES, ...t.machineGates });
// A hold of load, cpu, io or busy alone: launches go on and the machine runs one gate at a time. A final run goes
// first (its head waits to ship), when no other final runs and no unit gate of any project is in checks.setup.
const gateOnly = (t) => t.gateHold && !t.launchHold;
const finalMayStart = (t) => machine(t).finals === 0 && machine(t).setups === 0 && t.machineGateFree > 0;

// After the final passes, under a gate-only hold: one unit gate, when no final took the turn and no gate of any project
// runs or installs (a final run included: one gate at a time).
export function oneHeldGate(t) {
  const id = t.heldGates?.[0];
  if (!gateOnly(t) || t.finalStarted || id === undefined) return;
  const m = machine(t);
  if (m.setups > 0 || m.units > 0 || m.finals > 0 || t.gates[FINAL]?.running || t.machineGateFree <= 0 || t.projectGateFree <= 0) return;
  t.actions.push({ type: 'gate-start', unit: id, attempt: unitOf(t.st, id).attempt });
  t.heldBack -= 1;
}

// Under a hold the final waits, except a gate-only hold, where it has the first claim to the one gate.
function startFinal(t, free) {
  if (gateOnly(t) ? !finalMayStart(t) : t.gateHold || free <= 0) {
    if (t.gateHold) t.heldBack += 1;
    return;
  }
  t.actions.push({ type: 'final-gate' });
  t.finalStarted = true;
}
export const MAX_NUDGES = 1; // per launch, shared by empty turns and stop reports: the second one takes the ordinary path
const NO_COMMITS = 'no commits on top of ';
const NO_EVIDENCE = { kind: 'no-evidence', path: '', detail: 'passed without an evidence command' };

function onResult(t, id, unit, result) {
  const { verdict, failures } = result;
  // the project's setup failed, not the unit: no feedback, no relaunch, no rung of the quality ladder
  if (result.setupFailed) {
    emit(t, 'needs-judgment', id, { reason: failures.join('; '), setup: true });
    return;
  }
  // nothing committed and nothing else wrong: the worker ended its turn early (seen in one gate out of four)
  const noCommits = verdict === 'fail' && failures.length === 1 && failures[0].startsWith(NO_COMMITS);
  if (noCommits && unit.nudges < MAX_NUDGES && unit.threadId) {
    emit(t, 'unfinished', id, { failures, headSha: result.headSha });
    return;
  }
  const flags = verdict === 'no-evidence' ? [...result.flags, NO_EVIDENCE] : result.flags;
  // told once already and again nothing committed: saying it a third time is no rung, a new thread is
  const unanswered = noCommits && unit.nudges > 0 && unit.attempt === 1;
  emit(t, 'gated', id, { attempt: unit.attempt, verdict, failures, flags, headSha: result.headSha, ...(unanswered ? { unanswered } : {}) });
  // the model's record: the first verdict of each launch, on work it began (not feedback, not a continuation)
  if (!unit.judged && !unit.continues) t.actions.push({ type: 'record-result', unit: id, key: unit.key, job: jobOf(t, id), pass: verdict !== 'fail' });
  if (verdict !== 'fail') {
    t.actions.push({ type: 'record-success', unit: id, key: unit.key, job: jobOf(t, id), firstPass: unit.attempt === 1 && unit.nudges === 0 });
  } else if (unit.attempt >= 3) {
    emit(t, 'needs-judgment', id, { reason: `gate failed 3 times: ${failures.join('; ')}` });
  }
  // attempt 1 failed: the unit now awaits feedback (feedback pass); attempt 2 failed: it relaunches one tier up
}

// A result is trusted only for the commit recorded when this attempt's gate started.
function gateOf(t, id, unit) {
  const g = unit.gateStarts > 0 ? t.gates[id] ?? NO_GATE : NO_GATE;
  return g.result && g.result.headSha !== unit.headSha ? { running: g.running, result: null } : g;
}

export function gates(t) {
  const want = [];
  // continuous: the final gate runs on its own slot, so unit gates keep all gateConcurrency slots
  let running = t.gates[FINAL]?.running && !t.config.continuous ? 1 : 0;
  for (const id of unitIds(t, ['gating'])) {
    const unit = unitOf(t.st, id);
    const g = gateOf(t, id, unit);
    if (g.result) onResult(t, id, unit, g.result);
    else if (g.running) running += 1;
    else if (g.deferred) continue; // an automatic reconcile of its dead allocation will try again (gate-artifacts.mjs)
    else if (unit.gateStarts >= MAX_GATE_STARTS && !g.recovered) emit(t, 'needs-judgment', id, { reason: `gate could not complete${g.error ? `: ${g.error}` : ''}`, regate: true });
    else want.push(id);
  }
  // Resource holds stop new gates; results of existing runs above still drain.
  // machineGates: the machine's gate budget (gateCap) and the gates of every project running on it; the start itself
  // re-checks it under the machine lock (gaterun.mjs), this only keeps a poll from asking for starts it cannot have
  t.machineGateFree = t.machineGates ? t.machineGates.cap - t.machineGates.running : Infinity;
  t.projectGateFree = t.config.gateConcurrency - running;
  if (gateOnly(t)) { // one gate at a time on the machine, a final first: oneHeldGate after the final passes decides
    t.gateFree = 0;
    t.heldGates = fixFirst(t, want);
    t.heldBack += want.length;
    return;
  }
  // the ramp counts every project's unit gates still in checks.setup (machineGates.setups); memory, disk and protect
  // hold them all
  const rampSize = t.gateHold ? 0 : ramp(t.cores, GATE_RAMP_CORES);
  t.gateFree = Math.min(t.projectGateFree, t.machineGateFree, rampSize - machine(t).setups);
  if (t.gateHold) t.heldBack += Math.max(0, want.length - Math.max(0, t.gateFree));
  for (const id of fixFirst(t, want).slice(0, Math.max(0, t.gateFree))) {
    t.actions.push({ type: 'gate-start', unit: id, attempt: unitOf(t.st, id).attempt });
    t.gateFree -= 1;
    t.machineGateFree -= 1;
  }
}

// Feedback restarts the same thread, so it takes a slot; without one it waits for a later poll.
export function feedback(t) {
  for (const id of fixFirst(t, unitIds(t, ['queued']))) {
    const u = unitOf(t.st, id);
    if (!awaitsFeedback(u)) continue;
    if (t.launchHold) {
      t.heldBack += 1; // feedback restarts the thread: it waits like a launch
      continue;
    }
    if (t.slots < 1) {
      t.slotWaiting.push(id); // still in flight: `wait` keeps polling until a slot frees
      continue;
    }
    t.slots -= 1;
    t.actions.push({
      type: 'send-feedback', unit: id, attempt: u.attempt, threadId: u.threadId, failures: u.lastFailure, key: u.key, instance: u.instance, model: u.model,
    });
  }
}

// Every poll: the merge is idempotent, so a passed unit is never stranded by a crash or an error.
export function integrations(t) {
  for (const id of unitIds(t, ['passed'])) t.actions.push({ type: 'integrate', unit: id });
}

// continuous: the final gate rolls. It starts on the integration head while units keep landing, and a run is
// recorded for the head it started on: one in flight when the head moves is never discarded or restarted.
export function rollingFinal(t) {
  const p = t.st.plan;
  const ran = p.finalHead ?? null;
  const starts = p.finalHeadStarts ?? 0;
  const g = starts > 0 && p.final?.head !== ran ? t.gates[FINAL] ?? NO_GATE : NO_GATE;
  const result = g.result?.headSha === ran ? g.result : null;
  if (result?.setupFailed) {
    t.finalJudgment = result.failures.join('; '); // not a verdict on the integrated work
    return;
  }
  if (result) emit(t, 'final-gated', null, { verdict: result.verdict, failures: result.failures, head: ran, checks: result.checks ?? null });
  else if (g.running || g.deferred) return;
  else if (ran === p.integrationHead && starts >= MAX_GATE_STARTS && p.final?.head !== ran && !g.recovered) {
    t.finalJudgment = `final gate could not complete${g.error ? `: ${g.error}` : ''}`;
    return;
  }
  if (t.st.plan.final?.head === p.integrationHead) return;
  // Recovery resumes the already selected head; only a new head needs another debounce window.
  if (!(g.recovered && ran === p.integrationHead) && debounced(t, p)) return;
  startFinal(t, t.machineGateFree); // its own project slot, but the machine's gate budget counts it
}

// A final run costs minutes of the whole suite: start one only when the head has settled (no unit in its gate or
// waiting to merge, which would move it again) and at most every finalDebounceMinutes. A head that never settles
// still gets its run after STARVE_FACTOR debounce windows, so continuous mode keeps shipping under a steady stream.
const STARVE_FACTOR = 6;
function debounced(t, p) {
  const window = t.config.finalDebounceMinutes * 60_000;
  if (Number.isFinite(p.finalStartedAt) && t.now - p.finalStartedAt < window) return true;
  const waiting = t.now - (p.finalStartedAt ?? p.firstIntegratedAt ?? t.now); // since the last run, or the first merge
  return waiting < STARVE_FACTOR * window && unitIds(t, ['gating', 'passed']).length > 0;
}

export function finalGate(t) {
  const p = t.st.plan;
  const g = p.finalGateStarts > 0 ? t.gates[FINAL] ?? NO_GATE : NO_GATE;
  if (g.result?.setupFailed && g.result.headSha === p.integrationHead) {
    t.finalJudgment = g.result.failures.join('; '); // not a verdict on the integrated work
    return false;
  }
  if (g.result && g.result.headSha === p.integrationHead) {
    emit(t, 'final-gated', null, { verdict: g.result.verdict, failures: g.result.failures, head: g.result.headSha });
    return true;
  }
  if (g.running || g.deferred) return false;
  if (p.finalGateStarts >= MAX_GATE_STARTS && !g.recovered) t.finalJudgment = `final gate could not complete${g.error ? `: ${g.error}` : ''}`;
  else startFinal(t, t.gateFree);
  return false;
}
