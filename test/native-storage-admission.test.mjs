import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { spawnWithinBudget } from '../lib/gaterun.mjs';
import { readGateLeases } from '../lib/leases.mjs';
import { gateLeasesDir, machineConfigPath } from '../lib/paths.mjs';
import { listResourceClaims, resourceBudgetError, resourceBudgetStatus, reserveResourceClaim } from '../lib/resource-budget.mjs';
import { makeProject, unitSpec } from './support/project.mjs';

const nativeStorage = () => ({ runtimeProfile: 'gate-v1', bytes: 80, inodes: 8, maxInputBytes: 40, timeoutMs: 1000 });
const budget = () => ({ enabled: true, requireEnforcement: true,
  capacity: { cpu: 4, ramBytes: 1000, pids: 100 },
  profiles: { gate: { qualified: true, evidence: 'offline admission fixture only', cpu: 1, ramBytes: 100, pids: 4,
    storage: [{ path: '/fixture-a', bytes: 50, inodes: 5 }, { path: '/fixture-b', bytes: 50, inodes: 5 }], nativeStorage: nativeStorage() } } });
const capacity = (profile) => ({ cpu: 4, ramBytes: 1000, pids: 100,
  storage: [{ volume: 'fixture', bytes: profile.storage.reduce((n, s) => n + s.bytes, 0),
    inodes: profile.storage.reduce((n, s) => n + s.inodes, 0), freeBytes: 150, freeInodes: 15, materializedBytes: 0, materializedInodes: 0 }] });

async function fixture(t, config = budget(), deps = {}) {
  const p = await makeProject(t, [unitSpec('a')]);
  await fs.writeFile(machineConfigPath(p.env), JSON.stringify({ resourceBudget: config }));
  return { ...p, fx: { cwd: p.repo, env: p.env, now: Date.now, isAlive: () => true, procStart: () => 'same',
    resourceBudgetDeps: { platform: 'linux', capacity, ...deps } } };
}

test('real gate admission snapshots native storage before spawn and preserves all reserved claims', async (t) => {
  let admittedProfile;
  const p = await fixture(t, budget(), { capacity: (profile) => { admittedProfile = profile; return capacity(profile); } });
  const expected = nativeStorage();
  let reservation;
  assert.deepEqual(await spawnWithinBudget(p.fx, async () => {
    [reservation] = await readGateLeases(gateLeasesDir(p.env));
    assert.deepEqual(reservation.nativeStorage, expected);
    admittedProfile.nativeStorage.runtimeProfile = 'changed';
    admittedProfile.nativeStorage.bytes = 1;
    const changed = budget();
    changed.profiles.gate.nativeStorage.timeoutMs = 2;
    await fs.writeFile(machineConfigPath(p.env), JSON.stringify({ resourceBudget: changed }));
    return 2345;
  }, 'a'), { pid: 2345 });
  const [lease] = await readGateLeases(gateLeasesDir(p.env));
  assert.deepEqual(lease.nativeStorage, expected);
  assert.deepEqual(lease.nativeLimits, { cpuPercent: 100, memoryBytes: 100, pids: 4 });
  assert.equal(lease.nativeDrainRequired, true);
  const [claim] = await listResourceClaims(p.env);
  assert.equal(lease.resourceClaimId, claim.id);
  assert.equal(claim.threadId, `gate:${lease.id}`);
  assert.deepEqual({ cpu: claim.cpu, ramBytes: claim.ramBytes, pids: claim.pids }, { cpu: 1, ramBytes: 100, pids: 4 });
  assert.deepEqual(claim.storage, [{ volume: 'fixture', bytes: 100, inodes: 10, materializedBytes: 0, materializedInodes: 0 }]);
  const refused = await spawnWithinBudget(p.fx, () => assert.fail('capacity refusal must not spawn'), 'b');
  assert.match(refused.skipped, /RESOURCE_BUDGET_REFUSED/);
  assert.equal((await readGateLeases(gateLeasesDir(p.env))).length, 1);
  assert.equal((await listResourceClaims(p.env)).length, 1);
});

const invalidCases = [
  ['unknown field', (c) => { c.profiles.gate.nativeStorage.extra = true; }],
  ['missing field', (c) => { delete c.profiles.gate.nativeStorage.bytes; }],
  ['null object', (c) => { c.profiles.gate.nativeStorage = null; }],
  ['array object', (c) => { c.profiles.gate.nativeStorage = []; }],
  ...['bytes', 'inodes', 'maxInputBytes', 'timeoutMs'].flatMap((key) => [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1'].map((value) =>
    [`${key} ${value}`, (c) => { c.profiles.gate.nativeStorage[key] = value; }])),
  ...['A', 'a/b', 'a_b', '', 'a\n', 'a\r', 'a'.repeat(49)].map((value) => ['runtime id ' + value, (c) => { c.profiles.gate.nativeStorage.runtimeProfile = value; }]),
  ['timeout ceiling', (c) => { c.profiles.gate.nativeStorage.timeoutMs = 86400001; }],
  ['input ceiling', (c) => {
    c.profiles.gate.ramBytes = c.profiles.gate.storage[0].bytes = c.profiles.gate.nativeStorage.bytes = c.profiles.gate.nativeStorage.maxInputBytes = 1073741825;
  }],
  ['input exceeds bytes', (c) => { c.profiles.gate.nativeStorage.maxInputBytes = 81; }],
  ['bytes exceeds storage sum', (c) => { c.profiles.gate.ramBytes = 200; c.profiles.gate.nativeStorage.bytes = 101; }],
  ['inodes exceeds storage sum', (c) => { c.profiles.gate.nativeStorage.inodes = 11; }],
  ['bytes exceeds RAM', (c) => { c.profiles.gate.ramBytes = 79; }],
  ['disabled', (c) => { c.enabled = false; }],
  ['enforcement false', (c) => { c.requireEnforcement = false; }],
  ['enforcement missing', (c) => { delete c.requireEnforcement; }],
  ...['worker', 'review', 'decision'].map((job) => [job + ' profile', (c) => { c.profiles[job] = structuredClone(c.profiles.gate); }]),
];

test('strict native storage schema rejects invalid contracts before any lease, claim or spawn', async (t) => {
  const p = await fixture(t);
  for (const [name, mutate] of invalidCases) {
    const config = budget();
    mutate(config);
    assert.ok(resourceBudgetError(config), name);
    assert.equal(resourceBudgetStatus(config, 'gate', 'linux').state, 'pending', name);
    await fs.writeFile(machineConfigPath(p.env), JSON.stringify({ resourceBudget: config }));
    await assert.rejects(spawnWithinBudget(p.fx, () => assert.fail(name), 'a'), /invalid config/, name);
    assert.deepEqual(await readGateLeases(gateLeasesDir(p.env)), [], name);
    assert.deepEqual(await listResourceClaims(p.env), [], name);
  }
});

test('boundary values are schema acceptance only, with no execution capability grant', () => {
  const c = budget();
  c.profiles.gate.nativeStorage = { runtimeProfile: 'a' + '-'.repeat(47), bytes: 1073741824, inodes: 10, maxInputBytes: 1073741824, timeoutMs: 86400000 };
  c.profiles.gate.ramBytes = 1073741824;
  c.profiles.gate.storage[0].bytes = 1073741774;
  assert.equal(resourceBudgetError(c), null);
  const status = resourceBudgetStatus(c, 'gate', 'linux');
  assert.equal(status.state, 'qualified');
  assert.equal(status.enforced, false);
  assert.match(status.reason, /requested whole-job native storage execution requires verified actual scope/);
  for (const job of ['worker', 'review', 'decision']) {
    const other = resourceBudgetStatus(c, job, 'linux');
    assert.equal(other.state, 'pending');
    assert.equal(other.execution, undefined);
  }
});

test('unsupported platforms, unqualified profiles and unknown physical capacity never admit', async (t) => {
  for (const platform of ['darwin', 'win32']) {
    const p = await fixture(t, budget(), { platform });
    const result = await spawnWithinBudget(p.fx, () => assert.fail('unsupported platform'), 'a');
    assert.match(result.skipped, /RESOURCE_BUDGET_PENDING.*enforcement-unsupported/);
    assert.deepEqual(await readGateLeases(gateLeasesDir(p.env)), []);
    assert.deepEqual(await listResourceClaims(p.env), []);
  }
  for (const [name, mutate, deps] of [
    ['unqualified', (c) => { c.profiles.gate.qualified = false; }, {}],
    ['missing profile', (c) => { delete c.profiles.gate; }, {}],
    ['missing capacity', (c) => { delete c.capacity; }, {}],
    ['unknown physical capacity', () => {}, { capacity: () => { throw new Error('unknown required volume'); } }],
    ['insufficient physical capacity', () => {}, { capacity: (p) => ({ ...capacity(p), ramBytes: 99 }) }],
  ]) {
    const c = budget();
    mutate(c);
    const p = await fixture(t, c, deps);
    assert.match((await spawnWithinBudget(p.fx, () => assert.fail(name), 'a')).skipped, /RESOURCE_BUDGET_(PENDING|REFUSED)/, name);
    assert.deepEqual(await readGateLeases(gateLeasesDir(p.env)), [], name);
    assert.deepEqual(await listResourceClaims(p.env), [], name);
  }
  const c = budget();
  delete c.profiles.gate.evidence;
  assert.match(resourceBudgetError(c), /qualification needs evidence/);
});

test('nativeStorage absence keeps CPU-only gates and disabled budgets unchanged', async (t) => {
  const c = budget();
  delete c.profiles.gate.nativeStorage;
  const p = await fixture(t, c);
  assert.deepEqual(await spawnWithinBudget(p.fx, async () => 2345, 'a'), { pid: 2345 });
  const [lease] = await readGateLeases(gateLeasesDir(p.env));
  assert.equal(Object.hasOwn(lease, 'nativeStorage'), false);
  assert.equal(lease.nativeDrainRequired, true);
  assert.deepEqual(lease.nativeLimits, { cpuPercent: 100, memoryBytes: 100, pids: 4 });
  assert.match(resourceBudgetStatus(c, 'gate', 'linux').reason, /storage claims remain cooperative/);
  assert.equal(await reserveResourceClaim(p.env, { id: 'off', project: p.repo, config: { enabled: false } }), null);
  assert.equal((await listResourceClaims(p.env)).length, 1);
});
