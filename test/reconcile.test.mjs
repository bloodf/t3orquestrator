import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { adoptLaunches, tendLeases } from '../lib/reconcile.mjs';
import { commit, readState, unitOf } from '../lib/ledger.mjs';
import { listLeases, writeLease } from '../lib/leases.mjs';
import fs from 'node:fs/promises';
import { makeProject, unitSpec } from './support/project.mjs';

const NOW = Date.parse('2026-11-12T12:00:00Z');
const MIN = 60_000;

async function setup(t) {
  const p = await makeProject(t, [unitSpec('a'), unitSpec('b')]);
  await commit(p.repo, () => [{ type: 'plan-started', unit: null, at: 1, planId: 'p1', baseSha: p.baseSha, integrationBranch: 'orq/p1/integration' }]);
  const dir = path.join(p.home, 'leases');
  const fx = { cwd: p.repo, env: p.env, now: () => NOW };
  const ahead = (unit, over = {}) => ({
    threadId: `th-${unit}`, project: p.repo, unit, instance: 'pa', model: 'm2', startedAt: NOW - MIN, heartbeatAt: NOW - MIN, blocked: false,
    attempt: 1, launch: 1, key: 'pa::m2', branch: `orq/p1/${unit}-a1`, baseSha: p.baseSha, tier: 2, family: 'f', ...over,
  });
  return { p, dir, fx, ahead, leases: async () => (await listLeases(dir)).sort((x, y) => (x.threadId < y.threadId ? -1 : 1)) };
}

test('adoptLaunches: a lease with a live thread and no launched event is adopted once', async (t) => {
  const s = await setup(t);
  await writeLease(s.dir, s.ahead('a', { wantedTier: 3, continues: 'c'.repeat(40) }));
  await writeLease(s.dir, s.ahead('b', { launch: 2 }));
  assert.deepEqual(await adoptLaunches(s.fx, []), []);
  assert.deepEqual(await adoptLaunches(s.fx, [{ id: 'th-a' }, { id: 'th-b' }]), ['a']);
  const a = unitOf(await readState(s.p.repo), 'a');
  assert.deepEqual([a.state, a.threadId, a.launches, a.branch, a.key, a.tier, a.family], ['running', 'th-a', 1, 'orq/p1/a-a1', 'pa::m2', 2, 'f']);
  assert.equal(a.wantedTier, 3); // launched below its tier: status still says so after a crash
  assert.equal(a.continues, 'c'.repeat(40));
  assert.equal(unitOf(await readState(s.p.repo), 'b').state, 'queued');
  assert.deepEqual(await adoptLaunches(s.fx, [{ id: 'th-a' }]), []);
});

test('adoptLaunches: keeps the lease run clock so an immediate refusal still counts as this run', async (t) => {
  const s = await setup(t);
  await writeLease(s.dir, s.ahead('a', { runStartedAt: NOW - 3 * MIN }));
  await writeLease(s.dir, s.ahead('b'));
  await adoptLaunches(s.fx, [{ id: 'th-a' }, { id: 'th-b' }]);
  const state = await readState(s.p.repo);
  assert.equal(unitOf(state, 'a').runStartedAt, NOW - 3 * MIN); // from the lease, not the adoption time
  assert.equal(unitOf(state, 'b').runStartedAt, NOW); // old leases without the field fall back to the event time
});

test('tendLeases: retains live or unknown threads, reaps stale reservations, leaves other projects alone', async (t) => {
  const s = await setup(t);
  await writeLease(s.dir, s.ahead('a'));
  await writeLease(s.dir, s.ahead('b'));
  await adoptLaunches(s.fx, [{ id: 'th-a' }, { id: 'th-b' }]);
  await commit(s.p.repo, () => [{ type: 'dropped', unit: 'b', at: NOW }]);
  await writeLease(s.dir, { ...s.ahead('a'), threadId: 'reserve-1-a-a1', reservation: true, startedAt: NOW - 3 * MIN, heartbeatAt: NOW - 3 * MIN });
  await writeLease(s.dir, { ...s.ahead('b'), threadId: 'reserve-2-b-a1', reservation: true, startedAt: NOW - MIN });
  await writeLease(s.dir, { ...s.ahead('a'), threadId: 'elsewhere', project: '/other' });
  const state = await readState(s.p.repo);
  const r = await tendLeases(s.fx, state, { 'th-a': { id: 'th-a', status: 'running' }, 'th-b': { id: 'th-b', status: 'running' } });
  assert.deepEqual(r, {
    refreshed: ['th-a', 'th-b'], removed: ['reserve-1-a-a1'],
    notes: [],
  });
  const after = await s.leases();
  assert.deepEqual(after.map((l) => l.threadId), ['elsewhere', 'reserve-2-b-a1', 'th-a', 'th-b']);
  assert.equal(after.find((l) => l.threadId === 'th-a').heartbeatAt, NOW);
  assert.equal(after.find((l) => l.threadId === 'elsewhere').heartbeatAt, NOW - MIN);
  const ended = await tendLeases(s.fx, state, { 'th-a': { id: 'th-a', status: 'failed', updatedAt: NOW } });
  assert.deepEqual(ended.removed, ['th-a']);
});

test('tendLeases: a review lease lives while its review is running and its thread is active', async (t) => {
  const s = await setup(t);
  const reviewLease = (n) => ({ ...s.ahead(`review-${n}`), launch: undefined, threadId: `rv${n}`, kind: 'review' });
  await writeLease(s.dir, reviewLease(1));
  const state = await readState(s.p.repo);
  const reviews = path.join(s.p.repo, '.orq', 'reviews.json');
  const running = { rv1: { id: 'rv1', status: 'running' } };
  await fs.writeFile(reviews, JSON.stringify({ reviews: [{ n: 1, threadId: 'rv1', status: 'running' }] }));
  assert.deepEqual((await tendLeases(s.fx, state, running)).removed, []);
  assert.equal((await s.leases())[0].heartbeatAt, NOW);
  assert.deepEqual((await tendLeases(s.fx, state, { rv1: { id: 'rv1', status: 'completed', updatedAt: NOW } })).removed, ['rv1']);
  await writeLease(s.dir, { ...reviewLease(1), startedAt: NOW - 3 * MIN }); // missing telemetry does not prove termination
  assert.deepEqual((await tendLeases(s.fx, state, {})).removed, []);
  await writeLease(s.dir, reviewLease(1));
  await fs.writeFile(reviews, JSON.stringify({ reviews: [{ n: 1, threadId: 'rv1', status: 'done' }] }));
  assert.deepEqual((await tendLeases(s.fx, state, running)).removed, []);
  await writeLease(s.dir, reviewLease(2));
  await fs.rm(reviews);
  assert.deepEqual((await tendLeases(s.fx, state, { rv2: { id: 'rv2', status: 'running' } })).removed, []);
});

test('tendLeases: a plan unit named review-api is a unit lease, not a review lease', async (t) => {
  const p = await makeProject(t, [unitSpec('review-api')]);
  await commit(p.repo, () => [{ type: 'plan-started', unit: null, at: 1, planId: 'p1', baseSha: p.baseSha, integrationBranch: 'orq/p1/integration' }]);
  const dir = path.join(p.home, 'leases');
  const fx = { cwd: p.repo, env: p.env, now: () => NOW };
  await writeLease(dir, {
    threadId: 'th-r', project: p.repo, unit: 'review-api', instance: 'pa', model: 'm2', startedAt: NOW, heartbeatAt: NOW, blocked: false,
    attempt: 1, launch: 1, key: 'pa::m2', branch: 'orq/p1/review-api-a1', baseSha: p.baseSha, tier: 2, family: 'f',
  });
  await adoptLaunches(fx, [{ id: 'th-r' }]);
  const r = await tendLeases(fx, await readState(p.repo), { 'th-r': { id: 'th-r', status: 'running' } });
  assert.deepEqual(r, { refreshed: ['th-r'], removed: [], notes: [] });
});

test('tendLeases: an abandoned lease frees its slot after twice stallMinutes of quiet since its abandonment, and counts again when T3 moves it', async (t) => {
  const s = await setup(t);
  await writeLease(s.dir, s.ahead('a', { abandoned: true, abandonedAt: NOW - 10 * MIN }));
  const state = await readState(s.p.repo);
  const stallMs = 20 * MIN;
  const blocked = async () => (await s.leases()).find((l) => l.threadId === 'th-a').blocked;
  // quiet for an hour, but given up only 10 min ago: the clock starts at the abandonment
  await tendLeases(s.fx, state, { 'th-a': { id: 'th-a', status: 'running', updatedAt: NOW - 60 * MIN } }, { stallMs });
  assert.equal(await blocked(), false);
  await writeLease(s.dir, { ...(await s.leases()).find((l) => l.threadId === 'th-a'), abandonedAt: NOW - 40 * MIN });
  await tendLeases(s.fx, state, { 'th-a': { id: 'th-a', status: 'running', updatedAt: NOW - 39 * MIN } }, { stallMs });
  assert.equal(await blocked(), false); // an update after the abandonment restarts the clock
  await tendLeases(s.fx, state, { 'th-a': { id: 'th-a', status: 'running', updatedAt: NOW - 60 * MIN } }, { stallMs });
  assert.equal(await blocked(), true);
  await tendLeases(s.fx, state, { 'th-a': { id: 'th-a', status: 'running', updatedAt: NOW - MIN } }, { stallMs });
  assert.equal(await blocked(), false);
  await tendLeases(s.fx, state, {}, { stallMs }); // not listed: no evidence either way, so it counts
  assert.equal(await blocked(), false);
});

test('tendLeases: a just-started review lease whose thread is not listed yet is kept for the grace period', async (t) => {
  const s = await setup(t);
  const reviews = path.join(s.p.repo, '.orq', 'reviews.json');
  await fs.writeFile(reviews, JSON.stringify({ reviews: [{ n: 1, threadId: 'rv1', status: 'running' }] }));
  const lease = (startedAt) => ({ ...s.ahead('review-1'), launch: undefined, threadId: 'rv1', kind: 'review', startedAt, heartbeatAt: startedAt });
  const state = await readState(s.p.repo);
  await writeLease(s.dir, lease(NOW - 30_000));
  assert.deepEqual((await tendLeases(s.fx, state, {})).removed, []);
  await writeLease(s.dir, lease(NOW - 3 * MIN));
  assert.deepEqual((await tendLeases(s.fx, state, {})).removed, []);
});

test('tendLeases: a decision thread keeps its lease while .orq/asks.json lists it running, and loses it after', async (t) => {
  const s = await setup(t);
  const ask = { ...s.ahead('ask-1'), threadId: 'th-ask', kind: 'ask', ask: 1, launch: undefined, startedAt: NOW, heartbeatAt: NOW };
  await writeLease(s.dir, ask);
  await fs.writeFile(path.join(s.p.repo, '.orq', 'asks.json'), JSON.stringify({ asks: [{ n: 1, status: 'running', threadId: 'th-ask' }] }));
  const state = await readState(s.p.repo);
  await tendLeases(s.fx, state, { 'th-ask': { id: 'th-ask', status: 'running' } });
  assert.deepEqual((await s.leases()).map((l) => l.threadId), ['th-ask']);
  await fs.writeFile(path.join(s.p.repo, '.orq', 'asks.json'), JSON.stringify({ asks: [{ n: 1, status: 'answered', threadId: 'th-ask' }] }));
  await tendLeases(s.fx, state, { 'th-ask': { id: 'th-ask', status: 'completed', updatedAt: NOW } });
  assert.deepEqual(await s.leases(), []);
});

test('tendLeases: an abandoned lease holds its slot while T3 shows its thread active, unrefreshed; only confirmed termination frees it, not missing telemetry or TTL', async (t) => {
  const s = await setup(t);
  const gone = { ...s.ahead('a'), threadId: 'th-old', abandoned: true, heartbeatAt: NOW - 5 * MIN };
  await writeLease(s.dir, gone);
  const state = await readState(s.p.repo);
  await tendLeases(s.fx, state, { 'th-old': { id: 'th-old', status: 'running' } }, { ttlMs: 30 * MIN });
  assert.deepEqual((await s.leases()).map((l) => [l.threadId, l.heartbeatAt]), [['th-old', NOW - 5 * MIN]]);
  assert.deepEqual(await adoptLaunches(s.fx, [{ id: 'th-old' }]), []); // never taken back as the unit's thread
  await tendLeases(s.fx, state, { 'th-old': { id: 'th-old', status: 'interrupted', updatedAt: NOW } }, { ttlMs: 30 * MIN });
  assert.deepEqual(await s.leases(), []);
  await writeLease(s.dir, gone);
  await tendLeases(s.fx, state, {}, { ttlMs: 30 * MIN });
  assert.equal((await s.leases()).length, 1);
  await writeLease(s.dir, { ...gone, heartbeatAt: NOW - 31 * MIN });
  await tendLeases(s.fx, state, { 'th-old': { id: 'th-old', status: 'running' } }, { ttlMs: 30 * MIN });
  assert.equal((await s.leases()).length, 1);
});
