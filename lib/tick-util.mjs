// Helpers shared by the tick passes. `t` is tick's private accumulator; inputs are never mutated.
import { apply, unitOf } from './domain/lifecycle/state.mjs';
import { recordFailure, recordLimit, markAlive } from './health.mjs';
import { reachedProvider, terminalLeaseEvidence } from './leases.mjs';

export const MIN = 60_000;
// Starts per poll on a machine of `cores`: one per `per` cores, at least one; unknown cores (a test's tick): no ramp.
export const ramp = (cores, per) => (Number.isFinite(cores) && cores > 0 ? Math.max(1, Math.floor(cores / per)) : Infinity);

export const unitIds = (t, states) => t.plan.units.map((u) => u.id).filter((id) => states.includes(unitOf(t.st, id).state));
export const jobOf = (t, id) => t.plan.units.find((u) => u.id === id).job;
// A fix unit repairs what blocks the final checks, so it takes free launch, feedback and gate slots first; plan order otherwise.
export const fixFirst = (t, ids) => {
  const fix = new Set(t.plan.units.filter((u) => u.job === 'fix').map((u) => u.id));
  return [...ids.filter((id) => fix.has(id)), ...ids.filter((id) => !fix.has(id))];
};
export const leaseOf = (t, threadId) => t.leases.find((l) => l.threadId === threadId);

export const CONFLICT = 'merge conflict with the integration branch in '; // the start of a `conflicted` event's failure
// The unit's last word is a conflict (not a later gate failure): its commit passed and only the merge is left.
export const conflictPending = (u) => u.conflicts > 0 && String(u.lastFailure?.[0] ?? '').startsWith(CONFLICT);
// A unit whose thread has a message due: its first gate failed (the failures), or its turn ended with no commit (a nudge).
export const awaitsFeedback = (u) => u.state === 'queued' && u.threadId !== null && (u.attempt === 2 || u.nudge === true);

export function emit(t, type, unit, extra = {}) {
  const e = { type, unit, at: t.now, ...extra };
  t.st = apply(t.st, e);
  t.events.push(e);
}

export function removeLease(t, id, threadId) {
  const l = leaseOf(t, threadId);
  const observed = t.threads[threadId];
  const terminal = { id: observed?.id ?? threadId, status: observed?.status, updatedAt: observed?.updatedAt };
  if (l && !terminalLeaseEvidence(l, terminal)) {
    abandonLease(t, id, threadId);
    return;
  }
  if (l && !l.blocked) t.slots += 1;
  t.actions.push({ type: 'lease-remove', unit: id, threadId, terminal });
}

// Registry changes are applied to tick's own copy at once, so later routing in this poll sees them; the
// matching action persists the same change once (the next poll reads it from disk, never applied twice).
const known = (t, key) => key !== null && t.registry.models[key] !== undefined;

// A thread orq gives up on may still run in T3: its lease stays (abandoned), counting against the cap until T3 shows
// no update for twice stallMinutes after the abandonment (reconcile.mjs tendLeases), since T3's CLI cannot interrupt it.
export function abandonLease(t, id, threadId) {
  t.actions.push({ type: 'lease-abandon', unit: id, threadId });
}

// limit (limits.mjs): the provider said why it stopped (quota, sign-out, capacity). It cools what it names until the
// reset instead of a failure strike, and the ledger does not count it toward the unit's provider-failure judgment.
export function providerFailure(t, id, unit, status, limit = null) {
  emit(t, 'thread-ended', id, { status, ...(limit ? { limit } : {}) });
  if (unit.threadId && status === 'stalled') abandonLease(t, id, unit.threadId);
  else if (unit.threadId) removeLease(t, id, unit.threadId);
  if (limit?.source === 'usage') return; // read from T3's usage, which routing reads again: nothing to store
  if (limit) {
    // threads on its instance when the provider refused, this one included (its lease is still in t.leases)
    const instance = known(t, unit.key) ? t.registry.models[unit.key].instance : null;
    const running = t.leases.filter((l) => l.instance === instance && reachedProvider(l, unit.threadId)).length; // as launch.mjs instanceLeases
    if (known(t, unit.key)) t.registry = recordLimit(t.registry, unit.key, limit, t.now, { running });
    t.actions.push({ type: 'record-limit', unit: id, key: unit.key, limit, running });
    return;
  }
  const job = jobOf(t, id);
  if (known(t, unit.key)) t.registry = recordFailure(t.registry, unit.key, { now: t.now, jobClass: job, kind: 'unknown' });
  t.actions.push({ type: 'record-failure', unit: id, key: unit.key, job, kind: 'unknown' });
}

export function alive(t, id, unit) {
  if (known(t, unit.key)) t.registry = markAlive(t.registry, unit.key, t.now);
  t.actions.push({ type: 'mark-alive', unit: id, key: unit.key });
}
