// Identity is durable before allocation. Missing records and interrupted mutations retain ownership.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { processStart } from './leases.mjs';

export const UNVERIFIED_SCOPE = 'gate process scope termination is unverified; retain scratch for explicit reconciliation';
const uuid = /^[0-9a-f-]{36}$/;
// Cooperative lifecycle records are not a hostile-same-UID security boundary.
const allocationAuthority = new Map();
const ownerValid = (o) => o && typeof o.host === 'string' && o.host !== ''
  && Number.isInteger(o.pid) && o.pid > 0 && typeof o.start === 'string' && o.start !== '';
const owner = () => ({ host: os.hostname(), pid: process.pid, start: processStart(process.pid) });
const sameOwner = (a, b) => ownerValid(a) && ownerValid(b)
  && ['host', 'pid', 'start'].every((k) => a[k] === b[k]);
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
  // A dead PID, old mtime or malformed record never authorizes taking over a crashed mutation.
  fs.mkdirSync(file);
  syncDirectory(slot);
  return () => { fs.rmdirSync(file); syncDirectory(slot); };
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
// never deletes data and never treats an absent PID as command-completion evidence.
// Caller holds the project lock and supplies ordinary Git identity/move operations.
export async function preserveGateArtifact(repo, dir, id, { verifyCompletion, verifyCheckout, move } = {}) {
  let unlock;
  try {
    const loc = location(repo, dir);
    unlock = lock(loc.slot);
    const record = readGateArtifact(repo, dir);
    if (record.identity.id !== id || record.state.phase !== 'retained') fail('retained identity required');
    if (Object.values(record.state.readers).some((r) => r.phase !== 'released')) fail('active or uncertain readers');
    matchingDirectory(dir, record.state);
    const completion = record.state.completion ?? await verifyCompletion?.(record);
    const expected = { contract: 'cooperating-foreground', artifactId: id,
      commit: record.identity.commit, owner: record.identity.owner,
      directory: record.state.directory, readerIds: Object.keys(record.state.readers).sort(),
      requiresScopeVerifier: false };
    if (!completion || Object.keys(expected).some((k) => JSON.stringify(completion[k]) !== JSON.stringify(expected[k]))
      || !Number.isFinite(completion.completedAt)) fail('bound foreground completion proof is unavailable');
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
    write(path.join(loc.slot, `${id}.preserved.json`), record.state, true);
    write(path.join(loc.slot, 'state.json'), record.state);
    allocationAuthority.set(loc.slot, { id, phase: 'preserved' });
    return { preserved: true, path: target };
  } catch (error) { return { error: `artifact retained: ${error.message}` }; }
  finally { if (unlock) unlock(); }
}
