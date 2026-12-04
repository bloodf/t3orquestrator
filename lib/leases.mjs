// A lease marks one thread launched by orq; the machine-wide cap counts leases, a project's own cap counts its leases.
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readJson, writeJsonAtomic } from './store.mjs';
import { releaseResourceClaim } from './resource-budget.mjs';

const STRINGS = ['threadId', 'project', 'unit', 'instance', 'model'];

function leaseFile(dir, threadId) {
  if (typeof threadId !== 'string' || threadId === '' || /[\\/]/.test(threadId)) {
    throw new Error(`lease.threadId must be a non-empty string without path separators, got ${threadId}`);
  }
  return path.join(dir, `${threadId}.json`);
}

export async function writeLease(dir, lease) {
  for (const k of STRINGS) {
    if (typeof lease?.[k] !== 'string' || lease[k] === '') throw new Error(`lease.${k} must be a non-empty string`);
  }
  if (!Number.isFinite(lease.startedAt)) throw new Error('lease.startedAt must be an epoch ms number');
  if (lease.blocked !== undefined && typeof lease.blocked !== 'boolean') throw new Error('lease.blocked must be a boolean');
  if (lease.heartbeatAt !== undefined && !Number.isFinite(lease.heartbeatAt)) throw new Error('lease.heartbeatAt must be an epoch ms number');
  await writeJsonAtomic(leaseFile(dir, lease.threadId), lease);
}

export function terminalLeaseEvidence(lease, thread) {
  return Boolean(lease && thread?.id === lease.threadId
    && ['completed', 'failed', 'cancelled', 'interrupted'].includes(thread.status)
    && Number.isFinite(thread.updatedAt)
    && Number.isFinite(lease.runStartedAt ?? lease.startedAt)
    && thread.updatedAt >= (lease.runStartedAt ?? lease.startedAt));
}

export async function removeLease(dir, threadId, { terminal, now } = {}) {
  const lease = await readJson(leaseFile(dir, threadId), null);
  if (lease?.startPending) return false; // only a verified successor or proven no-start can settle this intent
  if (lease && !lease.reservation && !terminalLeaseEvidence(lease, terminal)) {
    await abandonLease(dir, threadId, now);
    return false;
  }
  if (lease?.resourceClaimId && !lease.reservation) await releaseResourceClaim({ T3ORQ_HOME: path.dirname(dir) }, lease.resourceClaimId, { threadId });
  await fs.rm(leaseFile(dir, threadId), { force: true });
  return true;
}

export async function hasLease(dir, threadId) {
  try {
    await fs.stat(leaseFile(dir, threadId));
    return true;
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  }
}

// Start transitions require the machine lock. Only a persisted, explicitly linked successor retires intent.
export async function recordStartSuccessor(dir, reservation, threadId) {
  const intent = await readJson(leaseFile(dir, reservation), null);
  leaseFile(dir, threadId); // validate the recorded host identity before persisting it
  if (!intent?.reservation || !intent.startPending || (intent.successorThreadId && intent.successorThreadId !== threadId)) {
    throw new Error(`start reservation identity mismatch: ${reservation}`);
  }
  await writeLease(dir, { ...intent, successorThreadId: threadId });
}

export async function completeStartReservation(dir, reservation, threadId) {
  const intent = await readJson(leaseFile(dir, reservation), null);
  const successor = await readJson(leaseFile(dir, threadId), null);
  if (!intent?.reservation || !intent.startPending || successor?.reservation
    || (intent.successorThreadId && intent.successorThreadId !== threadId)
    || successor?.startReservationId !== reservation || successor?.threadId !== threadId
    || ['project', 'unit', 'instance', 'model', 'resourceClaimId'].some((k) => intent[k] !== successor[k])) {
    throw new Error(`start reservation successor mismatch: ${reservation}`);
  }
  await fs.rm(leaseFile(dir, reservation));
}

export async function cancelStartReservation(dir, reservation, { neverStarted = false } = {}) {
  const intent = await readJson(leaseFile(dir, reservation), null);
  if (!intent?.reservation || !intent.startPending || !neverStarted) throw new Error(`start cancellation needs proof of no start: ${reservation}`);
  if (intent.resourceClaimId) await releaseResourceClaim({ T3ORQ_HOME: path.dirname(dir) }, intent.resourceClaimId, { notStarted: true });
  await fs.rm(leaseFile(dir, reservation));
}

export async function markStartUncertain(dir, reservation, error) {
  const intent = await readJson(leaseFile(dir, reservation), null);
  if (!intent?.reservation || !intent.startPending) throw new Error(`missing pending start reservation: ${reservation}`);
  const blockedReason = `START_OUTCOME_UNCERTAIN: launch outcome uncertain; ${String(error?.message ?? error)}; verify the host start outcome before retrying`;
  await writeLease(dir, { ...intent, blocked: false, blockedReason });
  return blockedReason;
}

export async function listLeases(dir) {
  let names;
  try {
    names = await fs.readdir(dir);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const files = names.filter((n) => n.endsWith('.json') && !n.startsWith('.')).sort();
  return Promise.all(files.map((n) => readJson(path.join(dir, n))));
}

export const DEFAULT_LEASE_TTL_MINUTES = 30;

// A stale heartbeat does not prove a launched thread or pending external start stopped.
// Reconciliation removes real leases after terminal host evidence.
export function liveLeases(leases, now, ttlMs) {
  return now === undefined ? leases : leases.filter((l) => !l.reservation || l.startPending || (l.heartbeatAt ?? l.startedAt) >= now - ttlMs);
}

// Threads that reached their provider, for measuring a refusal (launch.mjs instanceLeases): a pending start has not,
// except `own`, the start that was refused. Routing still counts pending starts: each will take a slot on its instance.
export const reachedProvider = (l, own = null) => !l.startPending || l.threadId === own;

// An abandoned lease freed as quiet (blocked, reconcile.mjs) holds no slot, so it runs on no instance either.
export function runningByInstance(leases, now, ttlMs) {
  return liveLeases(leases, now, ttlMs).filter((l) => !(l.abandoned && l.blocked)).reduce((acc, l) => ({ ...acc, [l.instance]: (acc[l.instance] ?? 0) + 1 }), {});
}

// A thread orq gave up on: the lease stays, still counting, but no longer belongs to its unit. abandonedAt (kept from
// the first abandonment) starts the quiet clock after which it stops counting (reconcile.mjs).
export async function abandonLease(dir, threadId, now = Date.now()) {
  const lease = await readJson(leaseFile(dir, threadId), null);
  if (lease === null) return false;
  await writeJsonAtomic(leaseFile(dir, threadId), { ...lease, abandoned: true, abandonedAt: lease.abandonedAt ?? now });
  return true;
}

// A blocked lease (thread waiting on a request) keeps its record but frees its slot under the cap.
export async function setLeaseBlocked(dir, threadId, blocked) {
  const lease = await readJson(leaseFile(dir, threadId), null);
  if (lease === null) return false;
  await writeLease(dir, { ...lease, blocked });
  return true;
}

export const countActive = (leases, now, ttlMs) => liveLeases(leases, now, ttlMs).filter((l) => !l.blocked).length;

// The slots one project may still fill: the machine cap less every active lease and, when the project sets its own
// cap, that cap less the project's active leases (every orq thread of the project: units, reviews, decisions).
// by: the limit in force, the smaller of the two (the machine's on a tie).
export function freeSlots({
  cap, projectCap, project, leases, now, ttlMs,
}) {
  const machine = cap - countActive(leases, now, ttlMs);
  if (projectCap === undefined || projectCap === null) return { slots: machine, by: 'machine' };
  const own = projectCap - countActive(leases.filter((l) => l.project === project), now, ttlMs);
  return own < machine ? { slots: own, by: 'project' } : { slots: machine, by: 'machine' };
}

// A gate lease marks one running gate (a unit's or a final run) of any project on this machine: the machine-wide
// gate budget (`gateCap`) counts them, so many projects' gates do not start at once. One file per gate, <id>.json.
// It is written as a reservation (owner: the `orq wait` that starts the gate) before the gate is spawned, then holds
// the gate's pid and that process's start time; the gate itself confirms it when it starts (`orq gate-run`), so a
// launch whose parent died half way is still counted. A pid whose process started at another time is a reused pid.
export const GATE_LEASE_MAX_MS = 2 * 24 * 60 * 60_000;
export const GATE_RESERVE_MS = 2 * 60_000; // a reservation the gate never confirmed counts this long
// With no `gateCap`: the gates running now plus one more per 4 GiB of memory available now (read on every poll), at
// least one. Running gates already took their memory out of what is available; a gate's install and test run is what
// runs a machine out of memory, not its count.
const GATE_MEM_BYTES = 4 * 1024 ** 3;
export const defaultGateCap = (availableMemBytes, running = 0) => Math.max(1, running + (Number.isFinite(availableMemBytes) ? Math.floor(availableMemBytes / GATE_MEM_BYTES) : 0));
const FINAL_UNIT = 'integration'; // ledger.mjs FINAL
// Live gate leases by kind. setups: unit gates still in checks.setup (the install: the heavy, bursty part), the setup
// ramp; a final run's long setup does not count against it. An unreadable lease counts as running (the gate cap) but
// not as a unit, a final or a setup: what it is cannot be told, and `orq wait` reports it in a note.
export function gateCounts(leases) {
  const known = leases.filter((l) => l && !l.unreadable);
  const units = known.filter((l) => l.unit !== FINAL_UNIT);
  return {
    running: leases.length, units: units.length, finals: known.length - units.length, setups: units.filter((l) => l.setupDone !== true).length, unreadable: leases.length - known.length,
  };
}
export const inSetup = (leases) => gateCounts(leases).setups;
const GATE_ID = /^[0-9a-f]{16}$/;
export const newGateLeaseId = () => randomBytes(8).toString('hex');

// The start time of a process as `ps` prints it, or null when it cannot be read (then a live pid is trusted).
export function processStart(pid) {
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return out || null;
  } catch {
    return null;
  }
}

const sameProcess = (pid, start, { isAlive, procStart }) => {
  if (!(Number.isInteger(pid) && pid > 0 && isAlive(pid))) return false;
  if (typeof start !== 'string') return true;
  const now = procStart(pid);
  return now === null || now === start;
};

export function gateLeaseLive(l, { isAlive, procStart = processStart, now }) {
  if (l === null || typeof l !== 'object') return false;
  const age = now - (l.startedAt ?? 0);
  if (Number.isInteger(l.pid)) return sameProcess(l.pid, l.pidStart, { isAlive, procStart });
  // an unconfirmed reservation counts for its whole window, whoever wrote it: its gate may be starting now
  return age >= 0 && age < GATE_RESERVE_MS;
}

// Every gate lease file. An unreadable one throws: a count or a keep list built without it would be wrong.
export async function readGateLeases(dir) {
  const names = await fs.readdir(dir).catch((e) => { if (e.code === 'ENOENT') return []; throw e; });
  return Promise.all(names.filter((n) => /^[0-9a-f]{16}\.json$/.test(n)).map(async (n) => ({ ...(await readJson(path.join(dir, n))), file: n })));
}

// For the budget an unreadable file counts as a running gate (it may be one): never fewer than are running.
export async function liveGateLeases(dir, deps) {
  const names = await fs.readdir(dir).catch((e) => { if (e.code === 'ENOENT') return []; throw e; });
  const all = await Promise.all(names.filter((n) => /^[0-9a-f]{16}\.json$/.test(n)).map((n) => readJson(path.join(dir, n), null).then((l) => ({ l }), () => ({ unreadable: true }))));
  return all.filter((x) => x.unreadable || gateLeaseLive(x.l, deps)).map((x) => x.l ?? { unreadable: true });
}

export async function writeGateLease(dir, lease) {
  if (!GATE_ID.test(lease?.id ?? '')) throw new Error('gate lease id must be 16 hex characters');
  await writeJsonAtomic(path.join(dir, `${lease.id}.json`), lease);
}

// The gate confirms its own lease: its pid and start time. Missing (the parent never wrote it): written now.
export async function confirmGateLease(dir, id, fields) {
  if (!GATE_ID.test(id ?? '')) return;
  const file = path.join(dir, `${id}.json`);
  const { reservation: _r, ...lease } = await readJson(file, null) ?? { startedAt: fields.startedAt };
  await writeJsonAtomic(file, {
    ...lease, id, pid: fields.pid, pidStart: fields.pidStart,
  });
}

// The gate finished its checks.setup step (or has none): it no longer counts against the setup ramp.
export async function markGateSetupDone(dir, id) {
  if (!GATE_ID.test(id ?? '')) return;
  const file = path.join(dir, `${id}.json`);
  const lease = await readJson(file, null);
  if (lease) await writeJsonAtomic(file, { ...lease, setupDone: true });
}

export async function removeGateLease(dir, id) {
  if (GATE_ID.test(id ?? '')) {
    const file = path.join(dir, `${id}.json`);
    const lease = await readJson(file, null);
    if (lease?.resourceClaimId) await releaseResourceClaim({ T3ORQ_HOME: path.dirname(dir) }, lease.resourceClaimId, { threadId: `gate:${id}` });
    await fs.rm(file, { force: true });
  }
}

// Remove the leases `match` picks (a finished gate's, found by project, unit and pid). Unreadable files stay.
export async function removeGateLeasesWhere(dir, match) {
  const names = await fs.readdir(dir).catch(() => []);
  for (const n of names.filter((x) => /^[0-9a-f]{16}\.json$/.test(x))) {
    const l = await readJson(path.join(dir, n), null).catch(() => null);
    if (l && match(l)) await removeGateLease(dir, l.id);
  }
}
