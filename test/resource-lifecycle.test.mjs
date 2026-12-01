import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { spawnWithinBudget } from '../lib/gaterun.mjs';
import { listResourceClaims } from '../lib/resource-budget.mjs';
import { removeGateLease, readGateLeases, gateLeaseLive } from '../lib/leases.mjs';
import { machineConfigPath, gateLeasesDir, machineLockPath } from '../lib/paths.mjs';
import { withLock } from '../lib/lock.mjs';
import { makeProject, unitSpec } from './support/project.mjs';

const profile = { qualified: true, evidence: 'offline fixture only', cpu: 1, ramBytes: 10, pids: 2, storage: [{ path: '/fixture', bytes: 50, inodes: 4 }] };
const budget = { enabled: true, capacity: { cpu: 4, ramBytes: 100, pids: 10 }, profiles: { gate: profile } };
const capacity = () => ({ cpu: 4, ramBytes: 100, pids: 10, storage: [{ volume: 'fixture', bytes: 50, inodes: 4, freeBytes: 75, freeInodes: 10, materializedBytes: 0, materializedInodes: 0 }] });

test('gates reserve growth before spawn and release only through their confirmed owner', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  await fs.writeFile(machineConfigPath(p.env), JSON.stringify({ resourceBudget: budget }));
  const fx = { cwd: p.repo, env: p.env, now: () => Date.now(), isAlive: () => true, procStart: () => 'same', resourceBudgetDeps: { capacity } };
  let calls = 0;
  const spawn = async () => { calls += 1; return 2345; };
  assert.equal((await spawnWithinBudget(fx, spawn, 'a')).pid, 2345);
  assert.match((await spawnWithinBudget(fx, spawn, 'b')).skipped, /RESOURCE_BUDGET_REFUSED/);
  assert.equal(calls, 1);
  const [claim] = await listResourceClaims(p.env);
  const [lease] = await readGateLeases(gateLeasesDir(p.env));
  assert.equal(lease.resourceClaimId, claim.id);
  assert.equal(claim.threadId, `gate:${lease.id}`);
  await withLock(machineLockPath(p.env), () => removeGateLease(gateLeasesDir(p.env), lease.id));
  assert.deepEqual(await listResourceClaims(p.env), []);
});

test('gate missing a qualified profile never spawns', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  await fs.writeFile(machineConfigPath(p.env), JSON.stringify({ resourceBudget: { enabled: true } }));
  let called = false;
  const result = await spawnWithinBudget({ cwd: p.repo, env: p.env, now: Date.now, isAlive: () => false }, () => { called = true; }, 'a');
  assert.match(result.skipped, /RESOURCE_BUDGET_PENDING/);
  assert.equal(called, false);
  assert.deepEqual(await listResourceClaims(p.env), []);
});

test('native gate scope promises survive controller death until verified drain', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  await fs.writeFile(machineConfigPath(p.env), JSON.stringify({ resourceBudget: { ...budget, requireEnforcement: true } }));
  const fx = { cwd: p.repo, env: p.env, now: Date.now, isAlive: () => false,
    procStart: () => 'same', resourceBudgetDeps: { platform: 'linux', capacity } };
  assert.equal((await spawnWithinBudget(fx, async () => 2345, 'a')).pid, 2345);
  const [lease] = await readGateLeases(gateLeasesDir(p.env));
  assert.deepEqual(lease.nativeLimits, { cpuPercent: 100, memoryBytes: 10, pids: 2 });
  assert.equal(gateLeaseLive(lease, { isAlive: () => false, now: Date.now() + 30 * 86400000 }), true);
  await withLock(machineLockPath(p.env), () => removeGateLease(gateLeasesDir(p.env), lease.id));
  assert.equal((await readGateLeases(gateLeasesDir(p.env))).length, 1);
  assert.equal((await listResourceClaims(p.env)).length, 1);
  await withLock(machineLockPath(p.env), () => removeGateLease(gateLeasesDir(p.env), lease.id, { drainVerified: true }));
  assert.deepEqual(await readGateLeases(gateLeasesDir(p.env)), []);
  assert.deepEqual(await listResourceClaims(p.env), []);
});
