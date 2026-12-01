// Cooperative growth promises, not OS enforcement. All mutations require the machine lock.
import fs from 'node:fs/promises';
import path from 'node:path';
import { readHostResourceCapacity, resourceExecutionStatus } from './resource-host.mjs';
import { homeDir } from './paths.mjs';
import { readJson, writeJsonAtomic } from './store.mjs';

const JOBS = ['worker', 'review', 'decision', 'gate'];
const COMPUTE = ['cpu', 'ramBytes', 'pids'];
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const amount = (v) => Number.isSafeInteger(v) && v >= 0;
const positive = (v) => amount(v) && v > 0;
const keys = (v, allowed) => Object.keys(v).every((k) => allowed.includes(k));

export function resourceBudgetError(v) {
  if (v === undefined || v === false) return null;
  if (!object(v) || !keys(v, ['enabled', 'capacity', 'profiles', 'requireEnforcement']) || typeof v.enabled !== 'boolean') return 'resourceBudget must be false or {enabled, capacity?, profiles?, requireEnforcement?}';
  if (v.requireEnforcement !== undefined && typeof v.requireEnforcement !== 'boolean') return 'resourceBudget.requireEnforcement must be boolean';
  if (v.capacity !== undefined && (!object(v.capacity) || !keys(v.capacity, COMPUTE) || !COMPUTE.every((k) => positive(v.capacity[k])))) return 'resourceBudget.capacity needs positive integer cpu, ramBytes and pids';
  if (v.profiles !== undefined && (!object(v.profiles) || !keys(v.profiles, JOBS))) return 'resourceBudget.profiles accepts worker, review, decision and gate only';
  for (const [job, p] of Object.entries(v.profiles ?? {})) {
    if (!object(p) || !keys(p, ['qualified', 'evidence', 'cpu', 'ramBytes', 'pids', 'storage', 'nativeStorage']) || typeof p.qualified !== 'boolean') return `resourceBudget.${job} needs qualified: true or false`;
    if (p.evidence !== undefined && (typeof p.evidence !== 'string' || !p.evidence.trim())) return `resourceBudget.${job}.evidence must be non-empty`;
    if (p.qualified && !p.evidence) return `resourceBudget.${job} qualification needs evidence`;
    for (const k of COMPUTE) {
      if ((p.qualified || p[k] !== undefined) && !positive(p[k])) return `resourceBudget.${job}.${k} must be a positive integer`;
    }
    if (p.storage !== undefined && (!Array.isArray(p.storage) || !p.storage.length || p.storage.some((s) => !object(s) || !keys(s, ['path', 'bytes', 'inodes']) || typeof s.path !== 'string' || !path.isAbsolute(s.path) || !amount(s.bytes) || !amount(s.inodes)))) return `resourceBudget.${job}.storage needs absolute path, bytes and inodes for each growth destination`;
    if (p.qualified && !p.storage) return `resourceBudget.${job}.storage is required`;
    if (Object.hasOwn(p, 'nativeStorage')) {
      const n = p.nativeStorage;
      if (job !== 'gate' || v.enabled !== true || v.requireEnforcement !== true) return `resourceBudget.${job}.nativeStorage requires an enabled gate profile with requireEnforcement: true`;
      if (!object(n) || !keys(n, ['runtimeProfile', 'bytes', 'inodes', 'maxInputBytes', 'timeoutMs'])
        || typeof n.runtimeProfile !== 'string' || !/^[a-z][a-z0-9-]{0,47}(?![\s\S])/.test(n.runtimeProfile)
        || !['bytes', 'inodes', 'maxInputBytes', 'timeoutMs'].every((k) => positive(n[k]))
        || n.timeoutMs > 86400000 || n.maxInputBytes > 1073741824 || n.maxInputBytes > n.bytes) return 'resourceBudget.gate.nativeStorage needs runtimeProfile and positive safe integer bytes, inodes, maxInputBytes and timeoutMs within limits';
      if (!positive(p.ramBytes) || n.bytes > p.ramBytes) return 'resourceBudget.gate.nativeStorage.bytes must fit profile.ramBytes';
      for (const k of ['bytes', 'inodes']) {
        const reserved = p.storage?.reduce((sum, s) => sum + s[k], 0);
        if (!amount(reserved) || n[k] > reserved) return `resourceBudget.gate.nativeStorage.${k} exceeds reserved profile.storage`;
      }
    }
  }
  return null;
}

export function resourceBudgetStatus(config, job = 'worker', platform = process.platform) {
  if (!config) return { state: 'disabled', reason: 'resource budgets are opt-in; legacy slot admission only' };
  const error = resourceBudgetError(config);
  if (error) return { state: 'pending', reason: error };
  if (config.enabled === false) return { state: 'disabled', reason: 'resource budgets are opt-in; legacy slot admission only' };
  const execution = resourceExecutionStatus(platform);
  const nativeGate = config.requireEnforcement && job === 'gate' && platform === 'linux';
  if (config.requireEnforcement && !nativeGate) return { state: 'pending', accounting: 'cooperative', ...execution, reason: `resource-budget-enforcement-unsupported:${execution.reason}` };
  if (!config.capacity) return { state: 'pending', reason: 'resource-budget-capacity-unqualified' };
  const profile = config.profiles?.[job];
  if (!profile?.qualified) return { state: 'pending', reason: `resource-budget-profile-unqualified:${job}` };
  return { state: 'qualified', accounting: 'cooperative', enforced: false,
    ...(nativeGate ? { execution: 'linux-systemd-gate' } : {}),
    reason: nativeGate ? (profile.nativeStorage
      ? 'requested whole-job native storage execution requires verified actual scope, CPU/RAM/PID limits and drain; admission does not prove execution'
      : 'gate payload requires verified native CPU/RAM/PID limits and drain; storage claims remain cooperative') : 'cooperative claims only; no OS resource enforcement', profile };
}

function refusal(code, message) {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

const claimsPath = (env) => path.join(homeDir(env), 'resource-claims.json');

export async function listResourceClaims(env) {
  let ledger;
  try { ledger = await readJson(claimsPath(env), { version: 1, claims: [] }); } catch (e) { throw refusal('RESOURCE_BUDGET_PENDING', `unreadable resource claim ledger: ${e.message}`); }
  if (ledger?.version !== 1 || !Array.isArray(ledger.claims)) throw refusal('RESOURCE_BUDGET_PENDING', 'unreadable resource claim ledger');
  for (const c of ledger.claims) {
    if (!object(c) || typeof c.id !== 'string' || !c.id || typeof c.project !== 'string' || !(c.threadId === null || (typeof c.threadId === 'string' && c.threadId)) || !COMPUTE.every((k) => positive(c[k])) || !Array.isArray(c.storage) || !c.storage.length
      || c.storage.some((s) => !object(s) || typeof s.volume !== 'string' || !s.volume || !amount(s.bytes) || !amount(s.inodes) || !amount(s.materializedBytes) || !amount(s.materializedInodes) || s.materializedBytes > s.bytes || s.materializedInodes > s.inodes)) throw refusal('RESOURCE_BUDGET_PENDING', 'invalid resource claim ledger');
  }
  if (new Set(ledger.claims.map((c) => c.id)).size !== ledger.claims.length) throw refusal('RESOURCE_BUDGET_PENDING', 'duplicate resource claim identifiers');
  return ledger.claims;
}

const save = (env, claims) => writeJsonAtomic(claimsPath(env), { version: 1, claims });

// Native snapshots deduct the recovery floor; injected capacity adapters must return usable
// headroom after that floor. Neither snapshot reserves OS resources or binds future processes.
export async function readResourceCapacity(profile, capacity, deps = {}) {
  const stat = deps.stat ?? fs.stat;
  const statfs = deps.statfs ?? fs.statfs;
  const volumes = new Map();
  for (const s of profile.storage) {
    const info = await stat(s.path);
    if (!(amount(info.dev) || (typeof info.dev === 'bigint' && info.dev >= 0n))) throw new Error(`unknown required volume identity: ${s.path}`);
    const free = await statfs(s.path);
    const volume = String(info.dev);
    if (!['bavail', 'bsize', 'blocks', 'files', 'ffree'].every((k) => amount(free[k])) || free.bsize === 0 || free.blocks === 0 || free.files === 0 || free.bavail > free.blocks || free.ffree > free.files) throw new Error(`unknown required storage capacity: ${s.path}`);
    const totalBytes = free.blocks * free.bsize;
    if (!amount(totalBytes)) throw new Error(`unknown required storage capacity: ${s.path}`);
    // Match the storage guard release boundary; retain at least 12.5% for recovery.
    const freeBytes = Math.max(0, free.bavail * free.bsize - Math.ceil(totalBytes / 8));
    const freeInodes = Math.max(0, free.ffree - Math.ceil(free.files / 8));
    if (!amount(freeBytes) || !amount(freeInodes)) throw new Error(`unknown required storage capacity: ${s.path}`);
    const old = volumes.get(volume);
    volumes.set(volume, { volume, bytes: (old?.bytes ?? 0) + s.bytes, inodes: (old?.inodes ?? 0) + s.inodes, freeBytes: Math.min(old?.freeBytes ?? Infinity, freeBytes), freeInodes: Math.min(old?.freeInodes ?? Infinity, freeInodes), materializedBytes: 0, materializedInodes: 0 });
  }
  const available = await (deps.host ?? (() => readHostResourceCapacity(deps)))();
  for (const k of COMPUTE) {
    if (!amount(available?.[k])) throw new Error(`unknown required ${k} capacity`);
  }
  return { storage: [...volumes.values()], ...Object.fromEntries(COMPUTE.map((k) => [k, Math.min(capacity[k], available[k])])) };
}

// Called inside launch.reserve's existing machine critical section, including the fresh capacity read.
export async function reserveResourceClaim(env, { id, project, job = 'worker', config, now = Date.now() }, deps = {}) {
  const status = resourceBudgetStatus(config, job, deps.platform);
  if (status.state === 'disabled') return null;
  if (status.state !== 'qualified') throw refusal('RESOURCE_BUDGET_PENDING', status.reason);
  const claims = await listResourceClaims(env);
  if (claims.some((c) => c.id === id)) throw refusal('RESOURCE_BUDGET_PENDING', `unsettled prior launch claim ${id}`);
  let free;
  try { free = await (deps.capacity ?? readResourceCapacity)(status.profile, config.capacity, deps); } catch (e) { throw refusal('RESOURCE_BUDGET_PENDING', e.message); }
  if (!object(free) || !Array.isArray(free.storage) || free.storage.length === 0) throw refusal('RESOURCE_BUDGET_PENDING', 'unknown required storage capacity');
  const seenVolumes = new Set();
  for (const s of free.storage) {
    if (!object(s) || typeof s.volume !== 'string' || !s.volume || seenVolumes.has(s.volume)
      || !['bytes', 'inodes', 'freeBytes', 'freeInodes'].every((k) => amount(s[k]))
      || s.materializedBytes !== 0 || s.materializedInodes !== 0) throw refusal('RESOURCE_BUDGET_PENDING', 'invalid required storage capacity');
    seenVolumes.add(s.volume);
  }
  for (const k of ['bytes', 'inodes']) {
    const requested = status.profile.storage.reduce((n, s) => n + s[k], 0);
    const observed = free.storage.reduce((n, s) => n + s[k], 0);
    if (!amount(requested) || !amount(observed) || requested !== observed) throw refusal('RESOURCE_BUDGET_PENDING', `incomplete required ${k} capacity`);
  }
  for (const k of COMPUTE) {
    if (!amount(free[k])) throw refusal('RESOURCE_BUDGET_PENDING', `unknown required ${k} capacity`);
    const promised = claims.reduce((n, c) => n + c[k], 0);
    if (!amount(promised)) throw refusal('RESOURCE_BUDGET_PENDING', `invalid total ${k} claims`);
    if (promised + status.profile[k] > Math.min(config.capacity[k], free[k])) throw refusal('RESOURCE_BUDGET_REFUSED', `${k} capacity already claimed`);
  }
  for (const s of free.storage) {
    for (const [budget, materialized, capacity] of [['bytes', 'materializedBytes', 'freeBytes'], ['inodes', 'materializedInodes', 'freeInodes']]) {
      if (!amount(s[capacity])) throw refusal('RESOURCE_BUDGET_PENDING', `unknown required ${budget} capacity on ${s.volume}`);
      const remaining = claims.flatMap((c) => c.storage).filter((c) => c.volume === s.volume).reduce((n, c) => n + (c[budget] - c[materialized]), 0);
      if (!amount(remaining)) throw refusal('RESOURCE_BUDGET_PENDING', `invalid total ${budget} claims`);
      if (remaining + s[budget] > s[capacity]) throw refusal('RESOURCE_BUDGET_REFUSED', `${budget} capacity already claimed on volume ${s.volume}`);
    }
  }
  const { cpu, ramBytes, pids } = status.profile;
  await save(env, [...claims, { id, project, job, createdAt: now, threadId: null, cpu, ramBytes, pids, storage: free.storage.map(({ freeBytes, freeInodes, ...s }) => s) }]);
  return id;
}

export async function resourceClaimForReservation(env, reservation) {
  return (await listResourceClaims(env)).find((c) => c.id === reservation)?.id ?? null;
}

export async function confirmResourceClaim(env, id, threadId) {
  if (!id) return;
  if (typeof threadId !== 'string' || !threadId) throw new Error('resource claim needs a threadId');
  const claims = await listResourceClaims(env);
  const claim = claims.find((c) => c.id === id);
  if (!claim || (claim.threadId !== null && claim.threadId !== threadId)) throw new Error(`resource claim owner mismatch: ${id}`);
  claim.threadId = threadId;
  await save(env, claims);
}

export async function releaseResourceClaim(env, id, { threadId, notStarted = false } = {}) {
  if (!id) return false;
  const claims = await listResourceClaims(env);
  const claim = claims.find((c) => c.id === id);
  if (!claim) return false;
  if (claim.threadId === null ? !notStarted : claim.threadId !== threadId) throw new Error(`resource claim release needs matching terminal owner or proof of no start: ${id}`);
  await save(env, claims.filter((c) => c.id !== id));
  return true;
}

// Only caller-attributed, still-present growth may retire a promise. Never infer it from free-space deltas.
// Report current totals, not increments, so retries cannot retire the same materialized bytes twice.
export async function materializeResourceClaim(env, id, { threadId, volume, bytes, inodes }) {
  const claims = await listResourceClaims(env);
  const claim = claims.find((c) => c.id === id);
  const storage = claim?.storage.find((s) => s.volume === volume);
  if (!claim?.threadId || claim.threadId !== threadId || !storage || !amount(bytes) || !amount(inodes) || bytes > storage.bytes || inodes > storage.inodes) throw new Error(`invalid materialized growth or claim owner: ${id}`);
  storage.materializedBytes = bytes;
  storage.materializedInodes = inodes;
  await save(env, claims);
}
