import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeProject, unitSpec } from './support/project.mjs';
import { start } from '../lib/commands/start.mjs';
import { writeLease, listLeases } from '../lib/leases.mjs';
import { leasesDir } from '../lib/paths.mjs';

test('public recovery retains unknown intent and adopts only matching successor', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  const dir = leasesDir(p.env);
  const intent = { threadId: 'reserve-test', project: p.repo, unit: 'a', instance: 'p', model: 'm', startedAt: 1, reservation: true, startPending: true };
  await writeLease(dir, intent);
  let output;
  const ctx = { cwd: p.repo, env: p.env, stdout: { write: (s) => { output = JSON.parse(s); } } };
  assert.equal(await start(['inspect', intent.threadId], ctx), 0);
  assert.equal(output.outcome, 'UNKNOWN');
  assert.equal(await start(['reconcile', intent.threadId], ctx), 4);
  assert.equal((await listLeases(dir)).length, 1);
  await assert.rejects(start(['inspect', intent.threadId], { ...ctx, cwd: '/other' }), /not owned/);
  const successor = { ...intent, threadId: 'host', reservation: false, startPending: false, startReservationId: intent.threadId, model: 'wrong' };
  await writeLease(dir, successor);
  assert.equal(await start(['reconcile', intent.threadId], ctx), 4);
  await writeLease(dir, { ...successor, model: 'm' });
  assert.equal(await start(['reconcile', intent.threadId], ctx), 0);
  assert.equal(output.outcome, 'successor-adopted');
  assert.deepEqual((await listLeases(dir)).map((l) => l.threadId), ['host']);
});

test('locally retired model refuses reservation before dispatch', async (t) => {
  const { reserve } = await import('../lib/launch.mjs');
  const { registryPath } = await import('../lib/paths.mjs');
  const { writeJsonAtomic } = await import('../lib/store.mjs');
  const p = await makeProject(t, [unitSpec('a')]);
  await writeJsonAtomic(registryPath(p.env), { instances: {}, models: { 'p::m': { available: false } } });
  await assert.rejects(reserve({ cwd: p.repo, env: p.env, now: () => 1 }, { unit: 'a', attempt: 1, instance: 'p', model: 'm' }, 8, 100), /START_MODEL_UNAVAILABLE/);
  assert.deepEqual(await listLeases(leasesDir(p.env)), []);
});
