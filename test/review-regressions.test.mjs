import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { run } from '../lib/cli.mjs';
import { newController, saveController, stopController } from '../lib/controller.mjs';
import { readState, commit } from '../lib/ledger.mjs';
import { perform } from '../lib/effects.mjs';
import { writeLease, listLeases, countActive } from '../lib/leases.mjs';
import { reserveResourceClaim, confirmResourceClaim, listResourceClaims } from '../lib/resource-budget.mjs';
import { tendLeases } from '../lib/reconcile.mjs';
import { withMachine } from '../lib/launch.mjs';
import { tick } from '../lib/tick.mjs';
import { makeProject, unitSpec } from './support/project.mjs';

const NOW = Date.now();
for (const kind of [undefined, 'review', 'ask']) {
  test(`missing ${kind ?? 'worker'} records cannot free a living claim`, async (t) => {
    const p = await makeProject(t, [unitSpec('a')]);
    const fx = { cwd: p.repo, env: p.env, now: () => NOW };
    const profile = { qualified: true, evidence: 'fixture', cpu: 1, ramBytes: 1, pids: 1, storage: [{ path: '/fixture', bytes: 10, inodes: 1 }] };
    const cfg = { enabled: true, capacity: { cpu: 2, ramBytes: 2, pids: 2 }, profiles: { worker: profile } };
    await withMachine(fx, async () => {
      await reserveResourceClaim(p.env, { id: 'claim', project: p.repo, config: cfg }, { capacity: () => ({ cpu: 2, ramBytes: 2, pids: 2, storage: [{ volume: 'fixture', bytes: 10, inodes: 1, freeBytes: 20, freeInodes: 2, materializedBytes: 0, materializedInodes: 0 }] }) });
      await confirmResourceClaim(p.env, 'claim', 'owner');
      await writeLease(path.join(p.home, 'leases'), { threadId: 'owner', project: p.repo, unit: 'a', instance: 'p', model: 'm', startedAt: NOW, runStartedAt: NOW, resourceClaimId: 'claim', ...(kind ? { kind } : {}) });
    });
    await tendLeases(fx, await readState(p.repo), {});
    if (!kind) {
      await commit(p.repo, () => [
        { type: 'plan-started', unit: null, at: NOW - 1, planId: 'p', baseSha: p.baseSha, integrationBranch: 'orq/p/integration' },
        { type: 'launched', unit: 'a', at: NOW, attempt: 1, threadId: 'owner', key: 'pa::m2', instance: 'pa', model: 'm2', branch: 'orq/p/a-a1', baseSha: p.baseSha, tier: 2 },
      ]);
      const result = tick({ plan: JSON.parse(await fs.readFile(path.join(p.repo, '.orq/plan.json'))),
        state: await readState(p.repo), threads: {}, registry: JSON.parse(await fs.readFile(path.join(p.home, 'registry.json'))),
        rules: JSON.parse(await fs.readFile(new URL('../playbook/routing.json', import.meta.url))),
        leases: await listLeases(path.join(p.home, 'leases')), cap: 1, gates: {}, config: {}, now: NOW + 1 });
      assert.equal(result.actions.some((a) => a.type === 'launch'), false);
      for (const action of result.actions.filter((a) => a.type.startsWith('lease-'))) await perform(fx, action, {});
      assert.equal((await listResourceClaims(p.env)).length, 1, 'same-poll missing telemetry must retain the confirmed claim');
    }
    await tendLeases(fx, await readState(p.repo), { owner: { status: 'running' } });
    assert.equal(countActive(await listLeases(path.join(p.home, 'leases'))), 1);
    assert.equal((await listResourceClaims(p.env)).length, 1);
    await tendLeases(fx, await readState(p.repo), { owner: { status: 'completed', updatedAt: NOW - 1 } });
    assert.equal((await listResourceClaims(p.env)).length, 1);
    await tendLeases(fx, await readState(p.repo), { owner: { status: 'completed', updatedAt: NOW + 1 } });
    assert.equal((await listResourceClaims(p.env)).length, 0);
  });
}

test('fresh stale-owner wait cannot borrow the new configured owner identity', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  await saveController(p.repo, newController('new-owner'));
  const config = path.join(p.repo, '.orq/config.json');
  await fs.writeFile(config, JSON.stringify({ ...JSON.parse(await fs.readFile(config)), orchestrator: { threadId: 'new-owner', instance: 'pa', model: 'm2' } }));
  let called = false;
  let error = '';
  const code = await run(['wait', '--max-seconds', '1'], { cwd: p.repo, env: { ...p.env, T3CODE_THREAD_ID: 'old-owner' }, stdout: { write() {} }, stderr: { write(s) { error += s; } }, deps: { exec: () => { called = true; throw new Error('must not dispatch'); } } });
  assert.equal(code, 4);
  assert.match(error, /stale controller ownership/);
  assert.equal(called, false);
});

test('an integration chosen before stop cannot move Git or append its result after stop', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  await saveController(p.repo, newController('owner'));
  await commit(p.repo, () => [{ type: 'plan-started', unit: null, at: NOW, planId: 'p1', baseSha: p.baseSha, integrationBranch: 'orq/p1/integration' }]);
  await commit(p.repo, () => [
    { type: 'launched', unit: 'a', at: NOW, attempt: 1, threadId: 'worker', key: 'pa::m2', instance: 'pa', model: 'm2', branch: 'orq/p1/a-a1', baseSha: p.baseSha, tier: 2 },
    { type: 'thread-ended', unit: 'a', at: NOW, status: 'completed' },
    { type: 'gate-started', unit: 'a', at: NOW, attempt: 1, headSha: p.baseSha, pid: 1 },
    { type: 'gated', unit: 'a', at: NOW, attempt: 1, verdict: 'pass', failures: [], flags: [], headSha: p.baseSha },
  ]);
  const before = await fs.readFile(path.join(p.repo, '.orq/ledger.jsonl'), 'utf8');
  await stopController(p.repo);
  let gitCalls = 0;
  const fx = { cwd: p.repo, env: { ...p.env, T3CODE_THREAD_ID: 'owner' }, controllerGeneration: 1, now: () => NOW, git: new Proxy({}, { get: () => () => { gitCalls++; throw new Error('must not mutate'); } }) };
  await assert.rejects(perform(fx, { type: 'integrate', unit: 'a' }, {}), /desired state is stopped/);
  assert.equal(gitCalls, 0);
  assert.equal(await fs.readFile(path.join(p.repo, '.orq/ledger.jsonl'), 'utf8'), before);
});

test('direct gate-run cannot bypass admission or the stop fence', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  let called = false;
  const code = await run(['gate-run', 'a', '1', p.baseSha], { cwd: p.repo, env: p.env, stdout: { write() {} }, stderr: { write() {} }, deps: { run: async () => { called = true; } } });
  assert.equal(code, 4);
  assert.equal(called, false);
});
