// Start-of-poll reconciliation of this project's leases with the ledger: adopt launches a crash left
// unrecorded, keep live leases' heartbeats fresh, and reap leases nothing references any more.
import { commit, unitOf } from './ledger.mjs';
import {
  DEFAULT_LEASE_TTL_MINUTES, listLeases, removeLease, writeLease,
} from './leases.mjs';
import { leasesDir } from './paths.mjs';
import { withMachine } from './launch.mjs';

const RESERVATION_TTL_MS = 2 * 60_000;
const DEFAULT_STALL_MS = 20 * 60_000; // tick's stallMinutes default
const TERMINAL = ['completed', 'failed', 'cancelled', 'interrupted'];

const launchedFromLease = (l, at) => ({
  type: 'launched', unit: l.unit, at, attempt: l.attempt, launch: l.launch, threadId: l.threadId, key: l.key,
  instance: l.instance, model: l.model, branch: l.branch, baseSha: l.baseSha, tier: l.tier, family: l.family ?? null,
  ...(l.wantedTier ? { wantedTier: l.wantedTier } : {}), ...(l.continues ? { continues: l.continues, continuesKey: l.continuesKey ?? null } : {}),
  // the run clock taken before T3 was called: adoption must not move it to the (later) adoption time
  ...(Number.isFinite(l.runStartedAt) ? { runStartedAt: l.runStartedAt } : {}),
});

// listed: the project's threads from `t3 thread list`. Returns the ids of the units adopted.
export async function adoptLaunches(fx, listed) {
  const alive = new Set(listed.map((t) => t.id));
  const candidates = (await listLeases(leasesDir(fx.env)))
    .filter((l) => l.project === fx.cwd && !l.reservation && !l.abandoned && Number.isInteger(l.launch) && alive.has(l.threadId));
  if (candidates.length === 0) return [];
  const { events } = await commit(fx.cwd, (state) => {
    const taken = new Set();
    return candidates.filter((l) => {
      const u = unitOf(state, l.unit);
      const ok = !taken.has(l.unit) && u.state === 'queued' && Math.max(1, u.attempt) === l.attempt && u.launches + 1 === l.launch;
      if (ok) taken.add(l.unit);
      return ok;
    }).map((l) => launchedFromLease(l, fx.now()));
  });
  return events.map((e) => e.unit);
}

// Is this lease's thread still doing work for a running or blocked unit?
function referenced(lease, units, threads) {
  const u = units.find((x) => (x.state === 'running' || x.state === 'blocked') && x.threadId === lease.threadId);
  const t = threads[lease.threadId];
  if (!u || !t) return false;
  const feedbackPending = t.status === 'completed' && u.since !== null && t.updatedAt <= u.since;
  return feedbackPending || !TERMINAL.includes(t.status);
}

function keep(l, {
  now, units, threads,
}) {
  if (l.reservation) return l.startPending || now - l.startedAt <= RESERVATION_TTL_MS;
  // Missing records or telemetry cannot establish that a launched thread stopped.
  const thread = threads[l.threadId];
  if (!thread || !TERMINAL.includes(thread.status)) return true;
  if (Number.isFinite(l.runStartedAt) && (!Number.isFinite(thread.updatedAt) || thread.updatedAt < l.runStartedAt)) return true;
  // A terminal observation predating feedback belongs to an earlier run of this thread.
  return !l.abandoned && referenced(l, units, threads);
}

// An abandoned lease whose thread T3 has not updated for twice stallMinutes since it was abandoned: T3's CLI cannot
// interrupt it, so it stops counting against the cap (blocked: the record stays, its slot is free) until T3 shows it
// moving again. The clock starts at abandonment (abandonedAt; older leases: their last heartbeat, kept unrefreshed
// since), so a thread given up as quiet still holds its slot for a further 2 x stallMinutes.
function quietAbandoned(l, thread, now, stallMs) {
  if (!l.abandoned || !thread || !Number.isFinite(thread.updatedAt)) return false;
  const since = l.abandonedAt ?? l.heartbeatAt ?? l.startedAt;
  return now - Math.max(since, thread.updatedAt) >= 2 * stallMs;
}

// One machine-locked pass over this project's leases. threads: every listed thread by id; absence is not terminal evidence.
export async function tendLeases(fx, state, threads, { ttlMs = DEFAULT_LEASE_TTL_MINUTES * 60_000, stallMs = DEFAULT_STALL_MS } = {}) {
  const ctx = {
    now: fx.now(), units: Object.values(state.units), threads,
  };
  return withMachine(fx, async () => {
    const dir = leasesDir(fx.env);
    const out = { refreshed: [], removed: [], notes: [] };
    for (const l of (await listLeases(dir)).filter((x) => x.project === fx.cwd)) {
      if (keep(l, ctx)) {
        if (!l.reservation && !l.abandoned) { // retain the original abandoned heartbeat for diagnosis
          await writeLease(dir, { ...l, heartbeatAt: ctx.now });
          out.refreshed.push(l.threadId);
        } else if (l.abandoned && !l.reservation) {
          const free = quietAbandoned(l, threads[l.threadId], ctx.now, stallMs);
          if (free !== (l.blocked === true)) await writeLease(dir, { ...l, blocked: free });
        }
        continue;
      }
      const terminal = { id: l.threadId, ...threads[l.threadId] };
      if (await removeLease(dir, l.threadId, { terminal, now: ctx.now })) out.removed.push(l.threadId);
      const t = threads[l.threadId];
      if (t && !TERMINAL.includes(t.status)) out.notes.push(`note: unit ${l.unit} is no longer running; thread ${l.threadId} left running — interrupt it`);
    }
    return out;
  });
}
