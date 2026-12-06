// Identity is durable before allocation. Missing records and interrupted mutations retain ownership.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { compactCheckout, restoreCheckout, deliveryProof, assertGeneratedCache } from './gate-compact.mjs';
import { assertCachePruneIdle } from './gate-prune.mjs';
import { processStart } from './leases.mjs';
import { identityOf, ownerDeath, processesUsing } from './process-identity.mjs';

export const UNVERIFIED_SCOPE = 'gate process scope termination is unverified; retain scratch for explicit reconciliation';
const uuid = /^[0-9a-f-]{36}$/;
// Cooperative lifecycle records are not a hostile-same-UID security boundary.
const allocationAuthority = new Map();
const optional = (v) => v === undefined || (typeof v === 'string' && v !== '');
const ownerValid = (o) => o && typeof o.host === 'string' && o.host !== ''
  && Number.isInteger(o.pid) && o.pid > 0 && typeof o.start === 'string' && o.start !== ''
  && optional(o.boot) && optional(o.startKey) && optional(o.pidns);
// `start` stays for records and readers that predate startKey, boot and pidns (process-identity.mjs).
const owner = () => ({ host: os.hostname(), pid: process.pid, start: processStart(process.pid), ...identityOf(process.pid) });
const sameOwner = (a, b) => ownerValid(a) && ownerValid(b)
  && ['host', 'pid', 'start'].every((k) => a[k] === b[k]) && ['boot', 'startKey', 'pidns'].every((k) => !a[k] || !b[k] || a[k] === b[k]);
const fail = (why) => { throw new Error(`artifact retained: ${why}`); };

function syncDirectory(dir) {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function directory(dir, create = false) {
  if (create) {
    try { fs.mkdirSync(dir); syncDirectory(path.dirname(dir)); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync(dir) !== dir) fail('unsafe directory');
}

function location(repo, dir, create = false) {
  repo = fs.realpathSync(repo);
  const root = path.join(repo, '.orq');
  directory(root, create);
  const registry = path.join(root, 'artifacts');
  directory(registry, create);
  const gate = path.join(root, 'gate');
  directory(gate, create);
  if (!path.isAbsolute(dir) || path.dirname(dir) !== gate) fail('path is not direct gate scratch');
  const slot = path.join(registry, createHash('sha256').update(dir).digest('hex'));
  return { repo, dir, registry, slot };
}

function write(file, value, immutable = false) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try { fs.writeFileSync(fd, `${JSON.stringify(value)}\n`); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  try {
    if (immutable) fs.linkSync(tmp, file);
    else fs.renameSync(tmp, file);
    syncDirectory(path.dirname(file));
  } finally { fs.rmSync(tmp, { force: true }); }
}

function json(file) {
  if (!fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink()) fail('unsafe record');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function readGateArtifact(repo, dir) {
  const { slot, repo: realRepo } = location(repo, dir);
  directory(slot);
  directory(path.join(slot, 'identities'));
  const state = json(path.join(slot, 'state.json'));
  if (!uuid.test(state.id)) fail('invalid artifact identity');
  const identity = json(path.join(slot, 'identities', `${state.id}.json`));
  if (identity.version !== 1 || identity.id !== state.id || identity.kind !== 'gate-checkout'
    || identity.repo !== realRepo || identity.path !== dir || !/^[0-9a-f]{40}$/.test(identity.commit)
    || !ownerValid(identity.owner)
    || !['allocating', 'active', 'retained', 'disposing', 'disposed', 'preserving', 'preserved'].includes(state.phase)
    || !state.readers || Array.isArray(state.readers) || typeof state.readers !== 'object'
    || Object.entries(state.readers).some(([id, r]) => !uuid.test(id) || !ownerValid(r?.owner)
      || !['active', 'released'].includes(r.phase))) fail('missing or ambiguous identity, owner or lifecycle');
  return { identity, state };
}

function lock(slot) {
  directory(slot);
  const file = path.join(slot, 'lock');
  // Only reconcileGateArtifact takes over a crashed mutation, and only with recorded proof that its creator is dead.
  fs.mkdirSync(file);
  try { write(path.join(file, 'owner.json'), owner()); } catch (e) { fs.rmSync(file, { recursive: true, force: true }); throw e; }
  syncDirectory(slot);
  return () => { fs.rmSync(path.join(file, 'owner.json'), { force: true }); fs.rmdirSync(file); syncDirectory(slot); };
}

function update(repo, dir, id, change) {
  const { slot } = location(repo, dir);
  const unlock = lock(slot);
  try {
    const record = readGateArtifact(repo, dir);
    if (record.identity.id !== id) fail('identity mismatch');
    change(record);
    write(path.join(slot, 'state.json'), record.state);
    return record;
  } finally { unlock(); }
}

export function reserveGateArtifact(repo, dir, commit, { registrationGone } = {}) {
  if (!/^[0-9a-f]{40}$/.test(commit)) fail('immutable commit required');
  const loc = location(repo, dir, true);
  const me = owner();
  if (!ownerValid(me)) fail('process identity is unknown');
  const previous = allocationAuthority.get(loc.slot);
  if (previous && !['disposed', 'preserved'].includes(previous.phase)) fail('previous allocation is unresolved; reconcile before another gate');
  directory(loc.slot, true);
  const unlock = lock(loc.slot);
  try {
    const stateFile = path.join(loc.slot, 'state.json');
    const identities = path.join(loc.slot, 'identities');
    if (fs.existsSync(stateFile)) {
      const prior = readGateArtifact(repo, dir);
      if (!['disposed', 'preserved'].includes(prior.state.phase)) fail('previous allocation is unresolved; reconcile before another gate');
      if (prior.state.phase === 'preserved') {
        const saved = path.join(loc.repo, '.orq', 'preserved-gates', prior.identity.id);
        if (prior.state.preservedPath !== saved) fail('preserved path mismatch');
        matchingDirectory(saved, prior.state);
      }
      if (previous?.id !== prior.identity.id) {
        const suffix = prior.state.phase === 'preserved' ? 'preserved' : 'terminal';
        const terminal = json(path.join(loc.slot, `${prior.identity.id}.${suffix}.json`));
        if (JSON.stringify(terminal) !== JSON.stringify(prior.state)
          || typeof registrationGone !== 'function' || registrationGone() !== true) {
          fail('previous allocation is unresolved; reconcile before another gate');
        }
      }
    } else if (fs.existsSync(identities)) fail('previous allocation is incomplete');
    if (fs.lstatSync(dir, { throwIfNoEntry: false })) fail('path already exists');
    directory(identities, true);
    const identity = { version: 1, id: randomUUID(), kind: 'gate-checkout', repo: loc.repo,
      path: dir, commit, owner: me, createdAt: Date.now() };
    allocationAuthority.set(loc.slot, { id: identity.id, phase: 'allocating' });
    write(path.join(identities, `${identity.id}.json`), identity, true);
    write(stateFile, { id: identity.id, phase: 'allocating', readers: {} });
    return identity;
  } finally { unlock(); }
}

function matchingDirectory(dir, state) {
  directory(dir);
  const st = fs.statSync(dir);
  if (st.dev !== state.directory?.dev || st.ino !== state.directory?.ino) fail('directory identity changed');
}

export function activateGateArtifact(repo, dir, id) {
  return update(repo, dir, id, ({ identity, state }) => {
    if (!sameOwner(identity.owner, owner()) || state.phase !== 'allocating') fail('allocation owner mismatch');
    directory(dir);
    const st = fs.statSync(dir);
    state.directory = { dev: st.dev, ino: st.ino };
    state.phase = 'active';
  });
}

export function retainGateArtifact(repo, dir, id) {
  return update(repo, dir, id, ({ identity, state }) => {
    if (!sameOwner(identity.owner, owner()) || !['allocating', 'active', 'retained'].includes(state.phase)) fail('retention owner or lifecycle mismatch');
    state.phase = 'retained';
  });
}

export function acquireArtifactReader(repo, dir, id) {
  const token = randomUUID();
  update(repo, dir, id, ({ state }) => {
    const me = owner();
    if (state.phase !== 'active' || !ownerValid(me)) fail('artifact is not available to readers');
    matchingDirectory(dir, state);
    state.readers[token] = { owner: me, phase: 'active' };
  });
  return token;
}

export function releaseArtifactReader(repo, dir, id, token) {
  update(repo, dir, id, ({ state }) => {
    const reader = state.readers[token];
    if (!reader || reader.phase !== 'active' || !sameOwner(reader.owner, owner())) fail('reader owner mismatch');
    reader.phase = 'released';
  });
}

export function artifactRetentionReason(repo, dir) {
  try {
    const { slot } = location(repo, dir);
    if (fs.existsSync(path.join(slot, 'lock'))) return 'artifact mutation is active or uncertain';
    const { state } = readGateArtifact(repo, dir);
    if (Object.values(state.readers).some((r) => r.phase === 'active')) return 'artifact has active or uncertain readers';
    if (!['active', 'retained'].includes(state.phase)) return `artifact lifecycle is ${state.phase}`;
    matchingDirectory(dir, state);
    return UNVERIFIED_SCOPE;
  } catch { return 'artifact ownership or lifecycle is missing or ambiguous'; }
}

// The default caller supplies observed foreground completion and checkout checks under a
// cooperating-command contract. This is not a process-drain attestation. An optional
// legacy host verifier must still answer the exact scope challenge; booleans are not proof.
export async function disposeGateArtifact(repo, dir, id, { verifyScope, remove, foregroundCompleted, verifyCheckout } = {}) {
  if ((typeof verifyScope !== 'function' && typeof foregroundCompleted !== 'function') || typeof remove !== 'function') return { error: artifactRetentionReason(repo, dir) };
  let unlock;
  try {
    const { slot } = location(repo, dir);
    unlock = lock(slot);
    const record = readGateArtifact(repo, dir);
    if (record.identity.id !== id) fail('identity mismatch');
    if (!sameOwner(record.identity.owner, owner()) || allocationAuthority.get(slot)?.id !== id) fail('allocation owner mismatch');
    if (!['active', 'retained'].includes(record.state.phase)) fail('lifecycle is not disposable');
    if (Object.values(record.state.readers).some((r) => r.phase !== 'released')) fail('active or uncertain readers');
    matchingDirectory(dir, record.state);
    const challenge = randomUUID();
    const request = { ...structuredClone(record), challenge };
    let proof;
    if (typeof foregroundCompleted === 'function') {
      if (foregroundCompleted() !== true) fail('foreground command completion is unknown or abnormal');
      // Completion and data disposal are separate facts. A private install may have
      // to remain intact even though every cooperating foreground command closed.
      record.state.completion = { contract: 'cooperating-foreground', artifactId: id,
        commit: record.identity.commit, owner: record.identity.owner,
        directory: record.state.directory, readerIds: Object.keys(record.state.readers).sort(),
        requiresScopeVerifier: typeof verifyScope === 'function', completedAt: Date.now() };
      write(path.join(slot, 'state.json'), record.state);
      if (typeof verifyCheckout !== 'function') fail('checkout verification is unavailable');
      await verifyCheckout(record.identity);
      proof = { contract: 'cooperating-foreground', artifactId: id };
    }
    if (typeof verifyScope === 'function') {
      proof = await verifyScope(request);
      const expected = { challenge, artifactId: id, path: dir, commit: record.identity.commit,
        owner: record.identity.owner, directory: record.state.directory,
        readerIds: Object.keys(record.state.readers).sort(), scope: 'complete', terminated: true };
      if (!proof || Object.keys(expected).some((key) => JSON.stringify(proof[key]) !== JSON.stringify(expected[key]))) fail('scope proof is missing or mismatched');
    }
    // An awaiting verifier may have let an external actor replace the directory or records.
    if (JSON.stringify(readGateArtifact(repo, dir)) !== JSON.stringify(record)) fail('record changed during verification');
    matchingDirectory(dir, record.state);
    record.state.phase = 'disposing';
    record.state.proof = proof;
    write(path.join(slot, 'state.json'), record.state);
    await remove(record.identity);
    if (fs.lstatSync(dir, { throwIfNoEntry: false })) fail('removal did not remove the owned directory');
    record.state.phase = 'disposed';
    write(path.join(slot, `${id}.terminal.json`), record.state, true);
    write(path.join(slot, 'state.json'), record.state);
    allocationAuthority.set(slot, { id, phase: 'disposed' });
    return { removed: true };
  } catch (e) { return { error: `artifact retained: ${e.message}` }; }
  finally { if (unlock) unlock(); }
}

// Preserve every byte, including ignored installs and dirty source. This operation
// never deletes data and never treats an absent PID as command-completion evidence; reconcile evidence only lets it move.
// Caller holds the project lock and supplies ordinary Git identity/move operations.
export async function preserveGateArtifact(repo, dir, id, { verifyCheckout, move } = {}) {
  let unlock;
  try {
    const loc = location(repo, dir);
    unlock = lock(loc.slot);
    const record = readGateArtifact(repo, dir);
    if (record.identity.id !== id || record.state.phase !== 'retained') fail('retained identity required');
    if (Object.values(record.state.readers).some((r) => r.phase !== 'released')) fail('active or uncertain readers');
    matchingDirectory(dir, record.state);
    const { completion, reconciled } = record.state;
    const bound = { artifactId: id, commit: record.identity.commit, owner: record.identity.owner,
      directory: record.state.directory, readerIds: Object.keys(record.state.readers).sort() };
    const matches = (proof, expected) => proof && Object.keys(expected).every((k) => JSON.stringify(proof[k]) === JSON.stringify(expected[k]));
    // Normal foreground completion, or recorded proof that the owner and every reader died (reconcileGateArtifact).
    if (!(matches(completion, { contract: 'cooperating-foreground', ...bound, requiresScopeVerifier: false }) && Number.isFinite(completion.completedAt))
      && !(matches(reconciled, { contract: 'dead-owner-reconcile', ...bound }) && Number.isFinite(reconciled.at))) fail('bound foreground completion proof is unavailable');
    if (record.state.compaction) fail('compacted checkout must be restored before preservation');
    if (typeof verifyCheckout !== 'function' || typeof move !== 'function') fail('Git preservation is unavailable');
    await verifyCheckout(record.identity);
    if (JSON.stringify(readGateArtifact(repo, dir)) !== JSON.stringify(record)) fail('record changed during verification');
    matchingDirectory(dir, record.state);
    const parent = path.join(loc.repo, '.orq', 'preserved-gates');
    directory(parent, true);
    const target = path.join(parent, id);
    if (fs.lstatSync(target, { throwIfNoEntry: false })) fail('preserved destination already exists');
    record.state.phase = 'preserving';
    record.state.completion = completion;
    record.state.preservedPath = target;
    write(path.join(loc.slot, 'state.json'), record.state);
    await move(dir, target, record.identity);
    matchingDirectory(target, record.state);
    if (fs.lstatSync(dir, { throwIfNoEntry: false })) fail('original path still exists');
    record.state.phase = 'preserved';
    record.state.preservedAt = Date.now();
    write(path.join(loc.slot, `${id}.preserved.json`), record.state, true);
    write(path.join(loc.slot, 'state.json'), record.state);
    allocationAuthority.set(loc.slot, { id, phase: 'preserved' });
    return { preserved: true, path: target };
  } catch (error) { return { error: `artifact retained: ${error.message}` }; }
  finally { if (unlock) unlock(); }
}

// A stale slot lock: proof its creator is dead, or for a legacy lock without an owner record, age over twice the gate
// timeout (the caller has already proven that no live process uses the checkout). Throws while it may be live.
function staleLock(slot, { timeoutMs, now, proofOpts }) {
  const file = path.join(slot, 'lock');
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isDirectory()) fail('lock is not a directory');
  const ownerFile = path.join(file, 'owner.json');
  if (fs.lstatSync(ownerFile, { throwIfNoEntry: false })) {
    const holder = json(ownerFile);
    const proof = ownerDeath(holder, proofOpts);
    if (!proof) fail(`lock holder pid ${holder?.pid} is alive or not provably dead`);
    return { holder, proof };
  }
  const ageMs = now - st.mtimeMs;
  if (!(timeoutMs > 0) || ageMs <= 2 * timeoutMs) fail('legacy lock without an owner is not older than twice the gate timeout');
  return { legacy: true, ageMs, timeoutMs };
}

const exists = (p) => Boolean(fs.lstatSync(p, { throwIfNoEntry: false }));
export const AUTO_ATTEMPTS = 3;
export const AUTO_SPACING_MS = 60_000;

// The poll's automatic attempts: at most AUTO_ATTEMPTS per allocation, 1, 2, ... minutes apart.
// -> {skipped?: why, retryable: whether a later attempt remains}
function autoAttempt(slot, id, now) {
  const file = path.join(slot, `${id}.auto-reconcile.json`);
  const { attempts } = exists(file) ? json(file) : { attempts: [] };
  if (!Array.isArray(attempts) || attempts.length >= AUTO_ATTEMPTS) return { skipped: `automatic reconcile stopped after ${AUTO_ATTEMPTS} attempts`, retryable: false };
  if (attempts.length && now - attempts.at(-1) < AUTO_SPACING_MS * 2 ** (attempts.length - 1)) return { skipped: 'automatic reconcile waits before its next attempt', retryable: true };
  write(file, { attempts: [...attempts, now] });
  return { retryable: attempts.length + 1 < AUTO_ATTEMPTS };
}

// Where a reconcile leaves the allocation, from what is on disk. Anything ambiguous throws, for recovery by hand.
function resolution(dir, state, registered) {
  const isRegistered = (p) => {
    if (typeof registered !== 'function') fail('Git registration cannot be checked');
    return registered(p) === true;
  };
  if (state.phase === 'preserving') {
    const target = state.preservedPath;
    if (exists(dir) || typeof target !== 'string' || !exists(target)) fail('preservation was interrupted with the checkout in neither or both places; recover by hand');
    matchingDirectory(target, state);
    if (!isRegistered(target) || isRegistered(dir)) fail('interrupted preservation has unverified Git registration; recover by hand');
    return { to: 'preserved', inUse: target };
  }
  if (!exists(dir)) {
    // allocating, active, retained or disposing with nothing left at the path: no data remains to keep
    if (isRegistered(dir)) fail('checkout is gone but Git still registers it; recover by hand');
    return { to: 'disposed', inUse: null };
  }
  if (!['active', 'retained'].includes(state.phase)) fail(`lifecycle ${state.phase} with its checkout still present is not reconcilable; recover by hand`);
  if (!state.directory) fail('checkout exists without a recorded directory identity; recover by hand');
  matchingDirectory(dir, state);
  return { to: 'retained', inUse: dir };
}

// Supported recovery after a gate's processes died (a host or server restart). The allocation owner and every active
// reader must be provably dead (process-identity.mjs) and no live process may use the checkout. Readers are released
// and the evidence is recorded beside state.json. A present checkout becomes 'retained' for preserveGateArtifact; a
// gone one (never created, or its removal had finished) becomes 'disposed'; an interrupted preservation is completed.
// Deletes no checkout data. auto: the poll's call, limited by autoAttempt; its refusals say whether a later attempt
// remains (retryable). processesUsing(path): the caller may list them before taking its locks. Other options inject
// the proof's probes.
export function reconcileGateArtifact(repo, dir, {
  timeoutMs, now = Date.now(), processesUsing: using = processesUsing, registered, auto = false, ...proofOpts
} = {}) {
  let unlock;
  let retryable = false;
  try {
    const loc = location(repo, dir);
    const seen = readGateArtifact(repo, dir);
    const { identity, state } = seen;
    if (['disposed', 'preserved'].includes(state.phase)) fail(`lifecycle ${state.phase} is already resolved`);
    if (state.reconciled) fail('allocation is already reconciled; run preserve');
    if (auto) {
      const attempt = autoAttempt(loc.slot, identity.id, now);
      if (attempt.skipped) return attempt;
      ({ retryable } = attempt);
    }
    const proofs = [];
    const prove = (role, o, token) => {
      const proof = ownerDeath(o, proofOpts);
      if (!proof) fail(`${role} pid ${o.pid} on ${o.host} is alive or not provably dead`);
      proofs.push({ role, ...(token ? { token } : {}), owner: o, proof });
    };
    prove('allocation owner', identity.owner);
    for (const [token, r] of Object.entries(state.readers)) if (r.phase === 'active') prove('reader', r.owner, token);
    const { to, inUse } = resolution(dir, state, registered);
    // children of a killed gate (test runners, browsers) can outlive it
    const users = inUse ? using(inUse) : [];
    if (!Array.isArray(users)) fail('processes using the checkout cannot be listed');
    if (users.length) fail(`live processes use the checkout: ${users.join(', ')}`);
    const lockProof = staleLock(loc.slot, { timeoutMs, now, proofOpts });
    if (lockProof) {
      fs.rmSync(path.join(loc.slot, 'lock', 'owner.json'), { force: true });
      fs.rmdirSync(path.join(loc.slot, 'lock'));
      syncDirectory(loc.slot);
    }
    unlock = lock(loc.slot);
    const record = readGateArtifact(repo, dir);
    if (JSON.stringify(record) !== JSON.stringify(seen)) fail('record changed during reconciliation');
    for (const p of proofs) if (p.token) record.state.readers[p.token] = { ...record.state.readers[p.token], phase: 'released', releasedBy: 'reconcile' };
    const evidence = {
      contract: 'dead-owner-reconcile', artifactId: identity.id, commit: identity.commit, owner: identity.owner,
      directory: record.state.directory, readerIds: Object.keys(record.state.readers).sort(), previousPhase: state.phase,
      resolution: to, by: owner(), at: now, proofs, processesUsing: users, lock: lockProof, auto,
    };
    record.state.phase = to;
    record.state.reconciled = evidence;
    write(path.join(loc.slot, `${identity.id}.reconciled.json`), evidence, true);
    if (to === 'disposed') write(path.join(loc.slot, `${identity.id}.terminal.json`), record.state, true);
    if (to === 'preserved') {
      record.state.preservedAt = now;
      write(path.join(loc.slot, `${identity.id}.preserved.json`), record.state, true);
    }
    write(path.join(loc.slot, 'state.json'), record.state);
    if (to !== 'retained') allocationAuthority.set(loc.slot, { id: identity.id, phase: to });
    return { reconciled: true, evidence };
  } catch (e) { return { error: `artifact retained: ${e.message}`, retryable }; }
  finally { if (unlock) unlock(); }
}

// Exact-selector reclamation keeps the allocation retained, including its unchanged index.
// A reconcile is mandatory; neither a normal exit nor an old receipt proves current custody.
export function compactGateArtifact(repo, dir, { git, deliveredRef, deliveredCommit, sourceRef, restore = false, pruneCache = false, cachePath = '.next-cli-build', cachePaths,
  processesUsing: using = processesUsing, ...proofOpts } = {}) {
  let unlock;
  try {
    const { slot } = location(repo, dir);
    unlock = lock(slot);
    const record = readGateArtifact(repo, dir);
    const { identity, state } = record;
    const bound = { artifactId: identity.id, commit: identity.commit, owner: identity.owner,
      directory: state.directory, readerIds: Object.keys(state.readers).sort() };
    if (state.phase !== 'retained' || !state.reconciled
      || state.reconciled.contract !== 'dead-owner-reconcile'
      || Object.keys(bound).some((k) => JSON.stringify(state.reconciled[k]) !== JSON.stringify(bound[k]))
      || JSON.stringify(json(path.join(slot, `${identity.id}.reconciled.json`))) !== JSON.stringify(state.reconciled)) fail('bound reconciliation required');
    const guard = () => {
      if (Object.values(state.readers).some((r) => r.phase !== 'released')) fail('active or uncertain readers');
      for (const o of [identity.owner, ...Object.values(state.readers).map((r) => r.owner)]) {
        if (!ownerDeath(o, proofOpts)) fail('owner or reader is alive or not provably dead');
      }
      const users = using(dir);
      if (!Array.isArray(users) || users.length) fail('checkout users are live or unknown');
      matchingDirectory(dir, state);
      if (git.headSha(dir) !== identity.commit || git.commonDir(dir) !== git.commonDir(repo)
        || !git.listWorktrees(repo).some((w) => w.path === dir)) fail('registered checkout identity changed');
      if (JSON.stringify(readGateArtifact(repo, dir)) !== JSON.stringify(record)) fail('record changed during compaction');
    };
    guard();
    const receipt = path.join(slot, `${identity.id}.compact.json`);
    if (restore) {
      if (!state.compaction) fail('no compaction to restore');
      restoreCheckout(repo, dir, identity, json(receipt), guard);
      state.compaction = null;
      const restored = path.join(slot, `${identity.id}.restored.json`);
      if (!exists(restored)) write(restored, { artifactId: identity.id, at: Date.now() }, true);
      write(path.join(slot, 'state.json'), state);
      return { restored: true };
    }
    if (!pruneCache && (state.compaction || exists(receipt))) fail('compaction already journaled; restore before further work');
    if (pruneCache) {
      const delivery = deliveryProof(repo, identity, { deliveredRef, deliveredCommit, sourceRef });
      assertCachePruneIdle(repo, dir);
      if (Boolean(state.compaction) !== exists(receipt)) fail('compaction journal mismatch');
      const manifest = state.compaction ? json(receipt) : null;
      if (state.compaction && state.compaction.receipt !== receipt) fail('compaction receipt path mismatch');
      const selected = cachePaths ?? [cachePath];
      if (!Array.isArray(selected) || !selected.length || selected.length > 3 || selected.some((p) => typeof p !== 'string')
        || new Set(selected).size !== selected.length || selected.some((a) => selected.some((b) => a !== b && a.startsWith(`${b}/`)))) fail('invalid exact cache selection');
      const caches = selected.map((relative) => {
        const cache = assertGeneratedCache(repo, dir, identity, relative, state.compaction, manifest);
        const before = fs.lstatSync(cache);
        return { relative, cache, before, audit: path.join(slot, `${identity.id}.cache-prune-${randomUUID()}.json`) };
      });
      guard();
      assertCachePruneIdle(repo, dir);
      // All targets must be idle before this operation changes their parent mtimes.
      for (const { relative, cache, before, audit } of caches) {
        guard();
        const fresh = fs.lstatSync(cache);
        if (!fresh.isDirectory() || fresh.dev !== before.dev || fresh.ino !== before.ino
          || fresh.mtimeMs !== before.mtimeMs || fresh.ctimeMs !== before.ctimeMs
          || assertGeneratedCache(repo, dir, identity, relative, state.compaction, manifest) !== cache) fail('cache identity or classification changed');
        write(audit, { artifactId: identity.id, commit: identity.commit, cache, ...delivery,
          dev: before.dev, ino: before.ino, phase: 'prepared', at: Date.now() }, true);
        fs.rmSync(cache, { recursive: true, force: false });
        syncDirectory(path.dirname(cache));
        write(audit, { ...json(audit), phase: 'removed', finishedAt: Date.now() });
      }
      return caches.length === 1 ? { pruned: true, cache: caches[0].cache, receipt: caches[0].audit }
        : { pruned: true, caches: caches.map(({ cache, audit }) => ({ cache, receipt: audit })) };
    }

    const result = compactCheckout(repo, dir, identity, { deliveredRef, deliveredCommit, sourceRef, guard,
      checkpoint(manifest) {
        state.compaction = { receipt, phase: 'compacting', at: Date.now() };
        write(path.join(slot, 'state.json'), state);
        write(receipt, manifest, true);
      },
    });
    state.compaction.phase = 'compacted';
    write(path.join(slot, 'state.json'), state);
    return { compacted: true, files: result.files, bytes: result.bytes, receipt };
  } catch (error) { return { error: `artifact retained: ${error.message}` }; }
  finally { if (unlock) unlock(); }
}
