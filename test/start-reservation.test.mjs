import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { readFileSync, readdirSync, appendFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeProject, unitSpec } from './support/project.mjs';
import { launchUnit, reserve, withMachine } from '../lib/launch.mjs';
import { startSideThread } from '../lib/side-thread.mjs';
import { createGit, defaultExec } from '../lib/git.mjs';
import { createT3 } from '../lib/t3.mjs';
import { readState } from '../lib/ledger.mjs';
import { listLeases, freeSlots, writeLease, completeStartReservation, cancelStartReservation, removeLease } from '../lib/leases.mjs';
import { tendLeases } from '../lib/reconcile.mjs';
import { listResourceClaims } from '../lib/resource-budget.mjs';
import { saveController, newController } from '../lib/controller.mjs';

const profile = { qualified: true, evidence: 'offline fixture', cpu: 1, ramBytes: 20, pids: 2, storage: [{ path: '/growth', bytes: 10, inodes: 1 }] };
const budget = { enabled: true, capacity: { cpu: 8, ramBytes: 1000, pids: 100 }, profiles: { worker: profile, review: profile, decision: profile } };
const capacity = () => ({ cpu: 8, ramBytes: 1000, pids: 100, storage: [{ volume: 'offline', bytes: 10, inodes: 1, freeBytes: 1000, freeInodes: 100, materializedBytes: 0, materializedInodes: 0 }] });
const candidate = { instance: 'pa', model: 'm2', key: 'pa::m2', tier: 2, job: 'implement' };
const unit = { ...candidate, unit: 'a', attempt: 1 };
const run = { plan: { units: [unitSpec('a')] }, config: { base: 'main' }, cap: 8 };
const side = (kind) => ({ bin: 'offline-t3', c: candidate, cap: 8, ttl: 1, kind, n: 1, jobClass: kind, message: 'offline order', worktree: 'base', branch: 'branch', title: 'same title' });

function fixtures(p, now, exec) {
  const fx = { cwd: p.repo, env: p.env, now, resourceBudgetDeps: { capacity }, git: createGit({ exec: defaultExec }), t3: createT3({ bin: 'offline-t3', exec }) };
  const ctx = { cwd: p.repo, env: p.env, now, deps: { exec, resourceBudgetDeps: { capacity } } };
  return { fx, ctx };
}

async function setup(t, enabled) {
  const p = await makeProject(t, [unitSpec('a')]);
  await fs.writeFile(path.join(p.home, 'config.json'), JSON.stringify({ cap: 8, resourceBudget: enabled ? budget : false }));
  return p;
}

// Runs after the fake host accepts the start and returns its response, before the caller can record it.
const crashScript = `
  import { launchUnit } from ${JSON.stringify(new URL('../lib/launch.mjs', import.meta.url).href)};
  import { startSideThread } from ${JSON.stringify(new URL('../lib/side-thread.mjs', import.meta.url).href)};
  import { createGit, defaultExec } from ${JSON.stringify(new URL('../lib/git.mjs', import.meta.url).href)};
  import { createT3 } from ${JSON.stringify(new URL('../lib/t3.mjs', import.meta.url).href)};
  import { appendFileSync, readdirSync, readFileSync } from 'node:fs';
  import assert from 'node:assert/strict';
  import path from 'node:path';
  const [p, kind, candidate, run, options] = JSON.parse(process.argv[1]);
  const capacity = ${capacity.toString()};
  const exec = () => {
    const dir = path.join(p.home, 'leases');
    const intent = readdirSync(dir).map(n => JSON.parse(readFileSync(path.join(dir, n))));
    assert.equal(intent.length, 1);
    assert.equal(intent[0].startPending, true);
    appendFileSync(path.join(p.home, 'accepted'), 'accepted\\n');
    queueMicrotask(() => process.exit(73));
    return { code: 0, stdout: JSON.stringify({threadId:'host-accepted', projectId:'p', runId:'r'}), stderr:'' };
  };
  if (kind === 'worker') await launchUnit({cwd:p.repo,env:p.env,now:()=>1,resourceBudgetDeps:{capacity},git:createGit({exec:defaultExec}),t3:createT3({bin:'offline-t3',exec})}, {...candidate,unit:'a',attempt:1}, run);
  else await startSideThread({cwd:p.repo,env:p.env,now:()=>1,deps:{exec,resourceBudgetDeps:{capacity}}}, options);
  process.exit(74);
`;

for (const enabled of [false, true]) {
  for (const kind of ['worker', 'review', 'ask']) {
    for (const failure of ['lost-response', 'crash-after-response']) {
      test(`${kind}: ${failure} keeps default slot and prevents duplicate, budget=${enabled}`, async (t) => {
        const p = await setup(t, enabled);
        const accepted = path.join(p.home, 'accepted');
        const dir = path.join(p.home, 'leases');
        let clock = 1;
        let attempts = 0;
        const exec = () => {
          attempts++;
          const intent = readdirSync(dir).map((n) => JSON.parse(readFileSync(path.join(dir, n))));
          assert.equal(intent.length, 1);
          assert.equal(intent[0].startPending, true);
          appendFileSync(accepted, 'accepted\n');
          return { code: 1, stdout: '', stderr: 'connection lost after host accepted; quota exceeded' };
        };
        const { fx, ctx } = fixtures(p, () => clock, exec);
        const start = () => kind === 'worker' ? launchUnit(fx, unit, run) : startSideThread(ctx, side(kind));
        if (failure === 'lost-response') {
          const result = await start();
          assert.match(result.error, /connection lost/);
          assert.match(result.note, /START_OUTCOME_UNCERTAIN/);
          if (kind !== 'worker') assert.equal(result.uncertain, true);
          assert.equal(attempts, 1);
        } else {
          const child = spawnSync(process.execPath, ['--input-type=module', '-e', crashScript, JSON.stringify([p, kind, candidate, run, side(kind)])], { encoding: 'utf8', timeout: 15000 });
          assert.equal(child.status, 73, child.stderr);
          assert.equal(attempts, 0);
        }
        const before = await listLeases(dir);
        assert.equal(before.length, 1);
        assert.equal(before[0].reservation, true);
        assert.equal(before[0].startPending, true);
        assert.equal(before[0].blocked, false);
        assert.match(before[0].blockedReason, /START_OUTCOME_UNCERTAIN/);
        clock = 30 * 24 * 60 * 60_000;
        const state = await readState(p.repo);
        // A similarly titled or otherwise uncorrelated host thread cannot retire pending intent.
        const reconciled = await tendLeases(fx, state, { 'host-accepted': { status: 'completed', title: 'same title', updatedAt: clock } }, { ttlMs: 1 });
        assert.deepEqual(reconciled.removed, []);
        assert.equal(freeSlots({ cap: 1, leases: await listLeases(dir), now: clock, ttlMs: 1 }).slots, 0);
        // Spare global slots also cannot admit the same unit a second time.
        const retry = await start();
        assert.match(retry.error ?? retry.skipped, /START_OUTCOME_UNCERTAIN/);
        if (kind !== 'worker') assert.equal(retry.uncertain, true);
        assert.equal(attempts, failure === 'lost-response' ? 1 : 0);
        assert.equal(await fs.readFile(accepted, 'utf8'), 'accepted\n');
        assert.equal(await withMachine(fx, () => removeLease(dir, before[0].threadId)), false);
        const claims = await listResourceClaims(p.env);
        assert.equal(claims.length, enabled ? 1 : 0);
        if (enabled) assert.equal(claims[0].threadId, null);
      });
    }
  }
}

test('only an explicitly linked persisted successor retires pending reservation', async (t) => {
  const p = await setup(t, false);
  const { fx } = fixtures(p, () => 1, () => { throw new Error('unexpected call'); });
  const dir = path.join(p.home, 'leases');
  const reservation = await reserve(fx, unit, 8, 1);
  const [intent] = await listLeases(dir);
  const successor = { ...intent, threadId: 'real', reservation: false, startPending: false };
  await withMachine(fx, async () => {
    await assert.rejects(cancelStartReservation(dir, reservation), /proof of no start/);
    await writeLease(dir, successor);
    await assert.rejects(completeStartReservation(dir, reservation, 'real'), /successor mismatch/);
    await writeLease(dir, { ...successor, startReservationId: reservation, unit: 'wrong' });
    await assert.rejects(completeStartReservation(dir, reservation, 'real'), /successor mismatch/);
    await writeLease(dir, { ...successor, startReservationId: reservation });
    await completeStartReservation(dir, reservation, 'real');
  });
  assert.deepEqual((await listLeases(dir)).map((l) => l.threadId), ['real']);
});

test('controller rejection before external call safely cancels intent and resource claim', async (t) => {
  const p = await setup(t, true);
  const { ctx } = fixtures(p, () => 1, () => { throw new Error('external call must not run'); });
  const controller = newController('owner');
  await saveController(p.repo, { ...controller, desiredState: 'stopped' });
  const result = await startSideThread(ctx, side('review'));
  assert.match(result.error, /controller fenced/);
  assert.equal(result.uncertain, undefined);
  assert.deepEqual(await listLeases(path.join(p.home, 'leases')), []);
  assert.deepEqual(await listResourceClaims(p.env), []);
});
