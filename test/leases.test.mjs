import { test } from 'node:test';
import { abandonLease as abandonAt } from '../lib/leases.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  writeLease, removeLease, listLeases, runningByInstance, hasLease, setLeaseBlocked, countActive, liveLeases, freeSlots,
} from '../lib/leases.mjs';

const lease = (threadId, instance = 'a') => ({
  threadId, project: 'p', unit: 'u1', instance, model: 'm', startedAt: 5,
});
const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'orq-leases-'));

test('write, has, list, remove', async () => {
  const dir = path.join(await tmp(), 'leases');
  assert.deepEqual(await listLeases(dir), []);
  assert.equal(await hasLease(dir, 't1'), false);
  await writeLease(dir, lease('mcp:t1'));
  await writeLease(dir, lease('t2', 'b'));
  assert.equal(await hasLease(dir, 'mcp:t1'), true);
  const all = await listLeases(dir);
  assert.deepEqual(all.map((l) => l.threadId).sort(), ['mcp:t1', 't2']);
  await removeLease(dir, 'mcp:t1', { terminal: { id: 'mcp:t1', status: 'completed', updatedAt: 5 } });
  await removeLease(dir, 'mcp:t1', { terminal: { id: 'mcp:t1', status: 'completed', updatedAt: 5 } });
  assert.deepEqual((await listLeases(dir)).map((l) => l.threadId), ['t2']);
});

test('writeLease validates fields', async () => {
  const dir = await tmp();
  await assert.rejects(writeLease(dir, { ...lease('t'), unit: '' }), /lease.unit/);
  await assert.rejects(writeLease(dir, { ...lease('t'), startedAt: 'x' }), /lease.startedAt/);
  await assert.rejects(writeLease(dir, { ...lease('../x') }), /threadId/);
});

test('removal requires a matching fresh terminal observation and retains unknown owners', async (t) => {
  const dir = await tmp();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await writeLease(dir, { ...lease('live'), runStartedAt: 10 });
  for (const terminal of [undefined, { id: 'live', status: 'missing', updatedAt: 11 },
    { id: 'other', status: 'completed', updatedAt: 11 }, { id: 'live', status: 'completed', updatedAt: 9 },
    { id: 'live', status: 'completed' }]) {
    assert.equal(await removeLease(dir, 'live', { terminal }), false);
    assert.equal((await listLeases(dir))[0].abandoned, true);
    assert.equal(countActive(await listLeases(dir)), 1);
  }
  assert.equal(await removeLease(dir, 'live', { terminal: { id: 'live', status: 'completed', updatedAt: 10 } }), true);
  assert.deepEqual(await listLeases(dir), []);
});

test('corrupt lease file throws naming it', async () => {
  const dir = await tmp();
  await fs.writeFile(path.join(dir, 'bad.json'), '{nope');
  await assert.rejects(listLeases(dir), /bad\.json/);
});

test('runningByInstance counts per instance', () => {
  assert.deepEqual(runningByInstance([lease('1'), lease('2'), lease('3', 'b')]), { a: 2, b: 1 });
  assert.deepEqual(runningByInstance([]), {});
  // a pending start counts for routing: it will take a slot (a refusal measures without it: launch.mjs instanceLeases)
  assert.deepEqual(runningByInstance([lease('1'), { ...lease('2'), reservation: true, startPending: true }]), { a: 2 });
});

test('setLeaseBlocked flips the flag; countActive skips blocked leases', async () => {
  const dir = await tmp();
  await writeLease(dir, lease('t1'));
  await writeLease(dir, lease('t2'));
  assert.equal(await setLeaseBlocked(dir, 't1', true), true);
  assert.equal(await setLeaseBlocked(dir, 'gone', true), false);
  const all = await listLeases(dir);
  assert.equal(all.find((l) => l.threadId === 't1').blocked, true);
  assert.equal(countActive(all), 1);
  await setLeaseBlocked(dir, 't1', false);
  assert.equal(countActive(await listLeases(dir)), 2);
  await assert.rejects(writeLease(dir, { ...lease('t3'), blocked: 'yes' }), /lease.blocked/);
});

test('launched threads keep slots past TTL; only unconfirmed reservations expire', () => {
  const now = 100 * 60_000;
  const ttl = 30 * 60_000;
  const fresh = { ...lease('1'), heartbeatAt: now - 1000 };
  const old = { ...lease('2', 'b'), heartbeatAt: now - ttl - 1 };
  const legacy = { ...lease('3'), startedAt: now - ttl - 1 };
  assert.equal(countActive([fresh, old, legacy], now, ttl), 3);
  assert.deepEqual(runningByInstance([fresh, old, legacy], now, ttl), { a: 2, b: 1 });
  assert.deepEqual(liveLeases([fresh, old], now, ttl), [fresh, old]);
  assert.deepEqual(liveLeases([{ ...old, reservation: true }], now, ttl), []);
  assert.equal(countActive([fresh, old, legacy]), 3);
});

test('freeSlots: the smaller of the machine cap and the project cap, each less its own active leases', () => {
  const own = (id, over = {}) => ({ ...lease(id), project: '/p', ...over });
  const other = (id) => ({ ...lease(id), project: '/q' });
  // no project cap: the machine cap alone, as before
  assert.deepEqual(freeSlots({ cap: 4, leases: [own('1'), other('2')], project: '/p' }), { slots: 2, by: 'machine' });
  assert.deepEqual(freeSlots({ cap: 4, projectCap: null, leases: [], project: '/p' }), { slots: 4, by: 'machine' });
  // a project cap below the machine's binds this project only
  assert.deepEqual(freeSlots({ cap: 4, projectCap: 2, leases: [own('1')], project: '/p' }), { slots: 1, by: 'project' });
  assert.deepEqual(freeSlots({ cap: 4, leases: [own('1')], project: '/q' }), { slots: 3, by: 'machine' });
  // another project's leases use the machine cap, not this project's cap; blocked leases count for neither
  assert.deepEqual(freeSlots({ cap: 4, projectCap: 2, leases: [other('2'), other('3'), other('4')], project: '/p' }), { slots: 1, by: 'machine' });
  assert.deepEqual(freeSlots({ cap: 4, projectCap: 1, leases: [own('1', { blocked: true }), other('2')], project: '/p' }), { slots: 1, by: 'project' });
  assert.deepEqual(freeSlots({ cap: 4, projectCap: 3, leases: [other('2')], project: '/p' }), { slots: 3, by: 'machine' }); // a tie: the machine's
});

test('confirmed live gate stays counted beyond the legacy age ceiling', async () => {
  const { gateLeaseLive, GATE_LEASE_MAX_MS } = await import('../lib/leases.mjs');
  const gate = { pid: 1234, pidStart: 'original-start', startedAt: 1 };
  const probes = { isAlive: () => true, procStart: () => 'original-start', now: GATE_LEASE_MAX_MS + 1000 };
  assert.equal(gateLeaseLive(gate, probes), true);
  assert.equal(gateLeaseLive(gate, { ...probes, procStart: () => 'reused' }), false);
  assert.equal(gateLeaseLive(gate, { ...probes, isAlive: () => false }), false);
});

test('abandonLease records abandonedAt once: a second abandonment keeps the first time', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orq-abandon-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await writeLease(dir, {
    threadId: 'th', project: '/p', unit: 'a', instance: 'pa', model: 'm', startedAt: 1, heartbeatAt: 1,
  });
  await abandonAt(dir, 'th', 100);
  await abandonAt(dir, 'th', 200);
  const [l] = await listLeases(dir);
  assert.deepEqual([l.abandoned, l.abandonedAt], [true, 100]);
});

test('runningByInstance leaves out an abandoned lease freed as quiet, and keeps a blocked unit lease out of nothing else', () => {
  const leases = [
    { ...lease('t1', 'a'), abandoned: true, blocked: true },
    { ...lease('t2', 'a'), abandoned: true, blocked: false },
    { ...lease('t3', 'b'), blocked: true },
  ];
  assert.deepEqual(runningByInstance(leases), { a: 1, b: 1 });
});
