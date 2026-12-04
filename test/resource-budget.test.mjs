import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { withLock } from '../lib/lock.mjs';
import { machineLockPath } from '../lib/paths.mjs';
import { listLeases, removeLease } from '../lib/leases.mjs';
import { launchUnit, reserve } from '../lib/launch.mjs';
import { loadMachineConfig, setConfigValue } from '../lib/config.mjs';
import { startSideThread } from '../lib/side-thread.mjs';
import { REGISTRY, makeProject, unitSpec } from './support/project.mjs';
import { createGit, defaultExec } from '../lib/git.mjs';
import {
  resourceBudgetError, resourceBudgetStatus, reserveResourceClaim, listResourceClaims,
  confirmResourceClaim, releaseResourceClaim, materializeResourceClaim, readResourceCapacity,
} from '../lib/resource-budget.mjs';

const profile = (storage = [{ path: '/growth', bytes: 60, inodes: 6 }]) => ({ qualified: true, evidence: 'offline fixture qualification', cpu: 1, ramBytes: 20, pids: 2, storage });
const config = (p = profile()) => ({ enabled: true, capacity: { cpu: 8, ramBytes: 1000, pids: 100 }, profiles: { worker: p, review: p, decision: p, gate: p } });
const capacity = (p) => ({ cpu: 8, ramBytes: 1000, pids: 100, storage: [{ volume: 'same-volume', bytes: p.storage.reduce((n, s) => n + s.bytes, 0), inodes: p.storage.reduce((n, s) => n + s.inodes, 0), freeBytes: 100, freeInodes: 10, materializedBytes: 0, materializedInodes: 0 }] });

async function setup(t, c = config()) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orq-resource-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const env = { T3ORQ_HOME: root };
  const projects = [path.join(root, 'a'), path.join(root, 'b')];
  for (const project of projects) await fs.mkdir(path.join(project, '.orq'), { recursive: true });
  await fs.writeFile(path.join(root, 'config.json'), JSON.stringify({ resourceBudget: c }));
  await fs.writeFile(path.join(root, 'registry.json'), JSON.stringify(REGISTRY));
  const locked = (fn) => withLock(machineLockPath(env), fn);
  const claim = (id, deps = { capacity }, job = 'worker') => locked(() => reserveResourceClaim(env, { id, project: projects[0], job, config: c, now: 1 }, deps));
  return { root, env, projects, locked, claim };
}

test('budget schema is explicit, opt-in and unqualified profiles remain pending', async (t) => {
  assert.equal(resourceBudgetStatus(undefined).state, 'disabled');
  assert.equal(resourceBudgetStatus(false).state, 'disabled');
  assert.equal(resourceBudgetError(config()), null);
  assert.equal(resourceBudgetStatus({ enabled: true }).reason, 'resource-budget-capacity-unqualified');
  const c = config();
  c.profiles.worker = { qualified: false };
  assert.equal(resourceBudgetStatus(c).reason, 'resource-budget-profile-unqualified:worker');
  assert.equal(resourceBudgetStatus(c, 'gate').state, 'qualified');
  assert.match(resourceBudgetError(config({ ...profile(), cpu: -1 })), /cpu/);
  assert.match(resourceBudgetError(config({ ...profile(), evidence: '' })), /evidence/);
  assert.match(resourceBudgetError(config({ ...profile(), storage: [{ path: 'relative', bytes: 1, inodes: 1 }] })), /absolute/);
  assert.match(resourceBudgetError(config({ ...profile(), pids: undefined })), /pids/);
  const s = await setup(t, c);
  assert.equal((await loadMachineConfig(path.join(s.root, 'config.json'))).resourceBudget.enabled, true);
  assert.equal(setConfigValue({}, 'resourceBudget', JSON.stringify(c), 'machine').resourceBudget.enabled, true);
  await assert.rejects(s.claim('a'), /RESOURCE_BUDGET_PENDING.*profile-unqualified:worker/);
  assert.deepEqual(await listResourceClaims(s.env), []);
});

test('simultaneous projects cannot overgrant one shared volume', async (t) => {
  const s = await setup(t);
  const attempts = await Promise.allSettled(s.projects.map((cwd) => reserve({ cwd, env: s.env, now: () => 1, resourceBudgetDeps: { capacity } }, { unit: 'unit', attempt: 1, instance: 'p', model: 'm' }, 8, 60_000)));
  assert.equal(attempts.filter((r) => r.status === 'fulfilled').length, 1);
  assert.match(attempts.find((r) => r.status === 'rejected').reason.message, /RESOURCE_BUDGET_REFUSED.*bytes/);
  assert.equal((await listLeases(path.join(s.root, 'leases'))).length, 1);
  assert.equal((await listResourceClaims(s.env)).length, 1);
});

test('each compute budget refuses growth independently', async (t) => {
  for (const key of ['cpu', 'ramBytes', 'pids']) {
    const s = await setup(t);
    await assert.rejects(s.claim('a', { capacity: (p) => ({ ...capacity(p), [key]: p[key] - 1 }) }), new RegExp(`RESOURCE_BUDGET_REFUSED.*${key}`));
    assert.deepEqual(await listResourceClaims(s.env), []);
  }
});

test('unknown capacity, probe failures and corrupt ledgers refuse without a new promise', async (t) => {
  const s = await setup(t);
  await assert.rejects(s.claim('a', { capacity: (p) => ({ ...capacity(p), pids: null }) }), /RESOURCE_BUDGET_PENDING.*pids/);
  await assert.rejects(s.claim('a', { capacity: () => { throw new Error('statfs failed'); } }), /RESOURCE_BUDGET_PENDING.*statfs failed/);
  await fs.writeFile(path.join(s.root, 'resource-claims.json'), '{"version":2,"claims":[]}');
  await assert.rejects(s.claim('a'), /RESOURCE_BUDGET_PENDING.*ledger/);
});

test('native sampler combines destinations on their device and refuses unknown inode capacity', async () => {
  const p = profile([{ path: '/a', bytes: 30, inodes: 3 }, { path: '/b', bytes: 30, inodes: 3 }]);
  const deps = { stat: async () => ({ dev: 7 }), statfs: async () => ({ bavail: 100, bsize: 1, blocks: 200, files: 80, ffree: 20 }), host: () => ({ cpu: 8, ramBytes: 1000, pids: 100 }) };
  const free = await readResourceCapacity(p, config().capacity, deps);
  assert.equal(free.storage.length, 1);
  assert.equal(free.storage[0].bytes, 60);
  assert.equal(free.storage[0].inodes, 6);
  await assert.rejects(readResourceCapacity(p, config().capacity, { ...deps, statfs: async () => ({ bavail: 100, bsize: 1, files: 0 }) }), /unknown required storage/);
  assert.equal(free.storage[0].freeBytes, 75);
  assert.equal(free.storage[0].freeInodes, 10);
  await assert.rejects(readResourceCapacity(p, config().capacity, { stat: deps.stat, statfs: deps.statfs, platform: 'darwin' }), /resource-host-unsupported:darwin/);
});

test('confirmed living claims do not expire and terminal release validates ownership', async (t) => {
  const s = await setup(t);
  await s.claim('a');
  await s.locked(() => confirmResourceClaim(s.env, 'a', 'living-thread'));
  assert.equal((await listResourceClaims(s.env))[0].createdAt, 1);
  await assert.rejects(s.claim('b'), /RESOURCE_BUDGET_REFUSED/);
  await assert.rejects(s.locked(() => releaseResourceClaim(s.env, 'a', { threadId: 'other' })), /matching terminal owner/);
  await assert.rejects(s.locked(() => releaseResourceClaim(s.env, 'a', { notStarted: true })), /matching terminal owner/);
  assert.equal(await s.locked(() => releaseResourceClaim(s.env, 'a', { threadId: 'living-thread' })), true);
  assert.equal(await s.claim('b'), 'b');
});

test('uncertain reservation survives slot removal; cancellation requires proof of no start', async (t) => {
  const s = await setup(t);
  const id = await reserve({ cwd: s.projects[0], env: s.env, now: () => 1, resourceBudgetDeps: { capacity } }, { unit: 'a', attempt: 1, instance: 'p', model: 'm' }, 8, 1);
  await s.locked(() => removeLease(path.join(s.root, 'leases'), id));
  await assert.rejects(s.claim('b'), /RESOURCE_BUDGET_REFUSED/);
  await assert.rejects(s.locked(() => releaseResourceClaim(s.env, id)), /proof of no start/);
  await s.locked(() => releaseResourceClaim(s.env, id, { notStarted: true }));
  assert.equal(await s.claim('b'), 'b');
});

test('materialized bytes and inodes are counted once and retried totals are idempotent', async (t) => {
  const s = await setup(t);
  await s.claim('a');
  await s.locked(() => confirmResourceClaim(s.env, 'a', 'thread-a'));
  const materialize = () => s.locked(() => materializeResourceClaim(s.env, 'a', { threadId: 'thread-a', volume: 'same-volume', bytes: 60, inodes: 6 }));
  await materialize();
  await materialize();
  const second = config(profile([{ path: '/other', bytes: 40, inodes: 4 }]));
  const observed = (p) => ({ ...capacity(p), storage: capacity(p).storage.map((v) => ({ ...v, freeBytes: 40, freeInodes: 4 })) });
  assert.equal(await s.locked(() => reserveResourceClaim(s.env, { id: 'b', project: s.projects[1], config: second }, { capacity: observed })), 'b');
  await assert.rejects(s.claim('c', { capacity: observed }), /RESOURCE_BUDGET_REFUSED/);
  await assert.rejects(s.locked(() => materializeResourceClaim(s.env, 'a', { threadId: 'other', volume: 'same-volume', bytes: 60, inodes: 6 })), /invalid materialized/);
});

test('side-thread reservations qualify review and decision separately and preserve uncertain starts', async (t) => {
  for (const kind of ['review', 'ask']) {
    const c = config();
    const s = await setup(t, c);
    let starts = 0;
    const ctx = { cwd: s.projects[0], env: s.env, now: () => 1, deps: { resourceBudgetDeps: { capacity }, exec: () => { starts++; return { code: 1, stderr: 'connection lost', stdout: '' }; } } };
    const options = { bin: 'fake-t3', c: { instance: 'pa', model: 'm2', key: 'pa::m2' }, cap: 8, ttl: 60_000, kind, n: 1, jobClass: kind, message: 'order', worktree: 'base', branch: 'branch', title: 'title' };
    const result = await startSideThread(ctx, options);
    assert.match(result.error, /connection lost/);
    assert.match(result.note, /launch outcome uncertain/);
    assert.equal(starts, 1);
    assert.equal((await listResourceClaims(s.env))[0].job, kind === 'ask' ? 'decision' : 'review');
    assert.equal((await listResourceClaims(s.env))[0].threadId, null);
  }
});

test('side-thread success keeps intent until its caller records the operation', async (t) => {
  const s = await setup(t);
  const ctx = { cwd: s.projects[0], env: s.env, now: () => 1, deps: { resourceBudgetDeps: { capacity }, exec: () => ({ code: 0, stdout: JSON.stringify({ threadId: 'review-thread', projectId: 'p', runId: 'r' }), stderr: '' }) } };
  const result = await startSideThread(ctx, { bin: 'fake-t3', c: { instance: 'pa', model: 'm2', key: 'pa::m2' }, cap: 8, ttl: 60_000, kind: 'review', n: 1, jobClass: 'review', message: 'order', worktree: 'base', branch: 'branch', title: 'title' });
  assert.equal(result.threadId, 'review-thread');
  const claims = await listResourceClaims(s.env);
  const leases = await listLeases(path.join(s.root, 'leases'));
  assert.equal(claims[0].threadId, 'review-thread');
  assert.equal(leases.length, 2);
  assert.equal(leases.find((l) => l.startPending).threadId, result.reservation);
  assert.equal(leases.find((l) => l.threadId === result.threadId).resourceClaimId, claims[0].id);
});

test('worker launch confirms its claim; uncertain launch failure retains it; unqualified profile never starts', async (t) => {
  for (const outcome of ['success', 'uncertain', 'unqualified']) {
    const p = await makeProject(t, [unitSpec('a')]);
    const c = config();
    if (outcome === 'unqualified') c.profiles.worker = { qualified: false };
    await fs.writeFile(path.join(p.home, 'config.json'), JSON.stringify({ resourceBudget: c }));
    let starts = 0;
    const fx = { cwd: p.repo, env: p.env, now: () => 1, resourceBudgetDeps: { capacity }, git: createGit({ exec: defaultExec }), t3: { startThread: () => { starts++; if (outcome === 'uncertain') throw new Error('connection lost'); return { threadId: 'worker-thread' }; } } };
    const result = await launchUnit(fx, { unit: 'a', attempt: 1, instance: 'pa', model: 'm2', key: 'pa::m2', tier: 2, job: 'implement' }, { plan: { units: [unitSpec('a')] }, config: { base: 'main' }, cap: 8 });
    const claims = await listResourceClaims(p.env);
    if (outcome === 'unqualified') {
      assert.match(result.skipped, /RESOURCE_BUDGET_PENDING.*profile-unqualified:worker/);
      assert.equal(starts, 0);
      assert.deepEqual(claims, []);
    } else if (outcome === 'uncertain') {
      assert.match(result.error, /connection lost/);
      assert.match(result.note, /launch outcome uncertain/);
      assert.equal(claims[0].threadId, null);
    } else {
      assert.equal(result.threadId, 'worker-thread');
      assert.equal(claims[0].threadId, 'worker-thread');
      assert.equal((await listLeases(path.join(p.home, 'leases')))[0].resourceClaimId, claims[0].id);
    }
  }
});


test('enforcement requirements are refused when set; a stored one still loads and stays pending', async (t) => {
  const c = { ...config(), requireEnforcement: true };
  assert.throws(() => setConfigValue({}, 'resourceBudget', JSON.stringify(c), 'machine'), /requireEnforcement: true can never be met/);
  assert.equal(setConfigValue({}, 'resourceBudget', JSON.stringify({ ...config(), requireEnforcement: false }), 'machine').resourceBudget.requireEnforcement, false);
  assert.equal(resourceBudgetError(c), null); // reading a stored config stays tolerant
  const stored = await fs.mkdtemp(path.join(os.tmpdir(), 'orq-budget-load-'));
  t.after(() => fs.rm(stored, { recursive: true, force: true }));
  await fs.writeFile(path.join(stored, 'config.json'), JSON.stringify({ resourceBudget: c }));
  assert.equal((await loadMachineConfig(path.join(stored, 'config.json'))).resourceBudget.requireEnforcement, true);
  for (const platform of ['linux', 'darwin', 'win32']) {
    const s = await setup(t, c);
    let probes = 0;
    const deps = { platform, enforced: true, execution: { enforced: true }, capacity: (p) => { probes++; return capacity(p); } };
    const status = resourceBudgetStatus(c, 'worker', platform);
    assert.equal(status.state, 'pending');
    assert.equal(status.enforced, false);
    assert.match(status.reason, new RegExp(`enforcement-unsupported:${platform}`));
    await assert.rejects(s.claim('enforced', deps), /RESOURCE_BUDGET_PENDING.*enforcement-unsupported/);
    assert.equal(probes, 0);
    assert.deepEqual(await listResourceClaims(s.env), []);
  }
  assert.match(resourceBudgetError({ ...config(), requireEnforcement: 'true' }), /requireEnforcement/);
  assert.equal(resourceBudgetStatus(config()).accounting, 'cooperative');
  assert.equal(resourceBudgetStatus(config()).enforced, false);
  assert.equal(resourceBudgetStatus({ enabled: false, requireEnforcement: true }).state, 'disabled');
});

test('malformed and incomplete adapter capacity cannot qualify accounting', async (t) => {
  const s = await setup(t);
  const bad = [null, {}, { ...capacity(profile()), storage: [] }];
  for (const key of ['cpu', 'ramBytes', 'pids']) {
    for (const value of ['100', NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) bad.push({ ...capacity(profile()), [key]: value });
  }
  for (const change of [{ bytes: 1 }, { inodes: 1 }, { volume: '' }, { freeBytes: '100' }, { materializedBytes: 1 }]) {
    const c = capacity(profile());
    c.storage[0] = { ...c.storage[0], ...change };
    bad.push(c);
  }
  for (const free of bad) await assert.rejects(s.claim('bad', { capacity: () => free }), /RESOURCE_BUDGET_PENDING/);
  assert.deepEqual(await listResourceClaims(s.env), []);
});

test('native capacity rejects malformed OS values before numeric coercion', async () => {
  const deps = { stat: async () => ({ dev: 7 }), statfs: async () => ({ bavail: 100, bsize: 1, blocks: 200, files: 80, ffree: 20 }) };
  for (const key of ['cpu', 'ramBytes', 'pids']) {
    await assert.rejects(readResourceCapacity(profile(), config().capacity, { ...deps, host: () => ({ cpu: 8, ramBytes: 1000, pids: 100, [key]: '100' }) }), new RegExp(`unknown required ${key}`));
  }
});

test('native growth promises preserve the 12.5 percent bytes and inode recovery floor', async (t) => {
  for (const key of ['bytes', 'inodes']) {
    const requested = { path: '/growth', bytes: 0, inodes: 0, [key]: 76 };
    const s = await setup(t, config(profile([requested])));
    const deps = { stat: async () => ({ dev: 7 }), statfs: async () => ({ bavail: 100, bsize: 1, blocks: 200, files: 200, ffree: 100 }), host: () => ({ cpu: 8, ramBytes: 1000, pids: 100 }) };
    await assert.rejects(s.claim('crosses-recovery-floor', deps), new RegExp(`RESOURCE_BUDGET_REFUSED.*${key}`));
    assert.deepEqual(await listResourceClaims(s.env), []);
  }
});


test('reserveResourceClaim uses native Linux PID sampling and refuses missing limits without a ledger write', async (t) => {
  const s = await setup(t);
  const files = {
    '/proc/self/cgroup': '0::/job',
    '/proc/self/mountinfo': '29 23 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup rw',
    '/proc/loadavg': '0.0 0.0 0.0 1/100 1234',
    '/proc/sys/kernel/threads-max': '1000',
    '/proc/sys/kernel/pid_max': '2000',
    '/proc/self/limits': 'Max processes 800 1000 processes',
    '/sys/fs/cgroup/job/pids.max': '10',
    '/sys/fs/cgroup/job/pids.current': '8',
    '/sys/fs/cgroup/job/memory.max': 'max',
    '/sys/fs/cgroup/job/memory.current': '1',
    '/sys/fs/cgroup/job/cpu.max': 'max 100000',
  };
  const deps = {
    platform: 'linux', availableParallelism: () => 8, freemem: () => 1000, loadavg: () => [0],
    stat: async () => ({ dev: 7 }), statfs: async () => ({ bavail: 100, bsize: 1, blocks: 200, files: 80, ffree: 20 }),
    readFile: async (file) => { if (!(file in files)) throw new Error('ENOENT'); return files[file]; },
  };
  const current = files['/sys/fs/cgroup/job/pids.current'];
  files['/sys/fs/cgroup/job/pids.current'] = '9';
  await assert.rejects(s.claim('refused', deps), /RESOURCE_BUDGET_REFUSED.*pids/);
  delete files['/sys/fs/cgroup/job/pids.current'];
  await assert.rejects(s.claim('unknown', deps), /RESOURCE_BUDGET_PENDING.*pids.current.*ENOENT/);
  assert.deepEqual(await listResourceClaims(s.env), []);
  files['/sys/fs/cgroup/job/pids.current'] = current;
  assert.equal(await s.claim('qualified-accounting', deps), 'qualified-accounting');
  assert.equal((await listResourceClaims(s.env))[0].pids, 2);
});
