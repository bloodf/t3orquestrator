import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commitOn, makeProject, sh, unitSpec } from './support/project.mjs';
import { start } from '../lib/commands/start.mjs';
import { writeLease, listLeases } from '../lib/leases.mjs';
import { leasesDir } from '../lib/paths.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { commit, readState, unitOf } from '../lib/ledger.mjs';
import { readJson, writeJsonAtomic } from '../lib/store.mjs';
import { NATIVE_REFUSAL_VERSION } from '../lib/native-start-refusal.mjs';
import { unitTitle } from '../lib/thread-title.mjs';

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

test('start release: frees a pending start T3 never made once it is 10 minutes old; refuses while a thread may be its own', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  const at = Date.now() - 20 * 60_000;
  await commit(p.repo, () => [
    { type: 'plan-started', unit: null, at, planId: 'test', baseSha: p.baseSha, integrationBranch: 'orq/test/integration', goal: 'test' },
    { type: 'launched', unit: 'a', attempt: 1, at, runStartedAt: at, threadId: null, instance: 'p', model: 'm', key: 'p::m', branch: 'orq/test/a-a1', baseSha: p.baseSha },
    { type: 'thread-ended', unit: 'a', at, status: 'start-failed' },
  ]);
  const dir = leasesDir(p.env);
  const intent = { threadId: 'reserve-1-project-a-a1', project: p.repo, unit: 'a', instance: 'p', model: 'm', startedAt: at, reservation: true, startPending: true, blockedReason: 'START_OUTCOME_UNCERTAIN: launch outcome uncertain; boom' };
  await writeLease(dir, intent);
  let threads = [];
  let output;
  const ctx = (now) => ({
    cwd: p.repo, env: p.env, now: () => now, stdout: { write: (s) => { output = JSON.parse(s); } }, deps: { t3: { listThreads: () => threads } },
  });
  const row = (over) => ({ id: 'th9', status: 'running', updatedAt: at + 1000, instance: 'p', model: 'm', branch: null, ...over });
  // too young: T3 may still be making it
  await assert.rejects(start(['release', intent.threadId], ctx(at + 5 * 60_000)), /refused: the reservation is 5 min old/);
  // a thread on the unit's branch, or with no branch on the same model, since the reservation: may be its own
  threads = [row({ branch: 'orq/test/a-a1' })];
  await assert.rejects(start(['release', intent.threadId], ctx(Date.now())), /refused: T3 thread th9 may be this start's/);
  threads = [row({})];
  await assert.rejects(start(['release', intent.threadId], ctx(Date.now())), /refused: T3 thread th9/);
  assert.equal((await listLeases(dir)).length, 1);
  // another unit's thread, and one last updated before the reservation, are not its own: released
  threads = [row({ branch: 'orq/test/b-a1' }), row({ branch: 'orq/test/a-a1', updatedAt: at - 10 * 60_000 })];
  assert.equal(await start(['release', intent.threadId], ctx(Date.now())), 0);
  assert.equal(output.outcome, 'released');
  assert.deepEqual(await listLeases(dir), []);
  assert.equal((await readJson(path.join(p.repo, '.orq', 'start-recovery', `${intent.threadId}.json`))).outcome, 'released');
  const events = (await fs.readFile(path.join(p.repo, '.orq', 'ledger.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual([events.at(-1).type, events.at(-1).reservation], ['start-released', intent.threadId]);
  await assert.rejects(start(['release', intent.threadId], ctx(Date.now())), /not owned/);
});

test('start release: a later thread of another unit (branch from thread show, or its title) does not block; one on this unit\'s branch does', async (t) => {
  const b = unitSpec('library-compatibility-boundaries');
  const p = await makeProject(t, [unitSpec('a'), b]);
  const at = Date.now() - 60 * 60_000;
  await commit(p.repo, () => [
    { type: 'plan-started', unit: null, at, planId: 'test', baseSha: p.baseSha, integrationBranch: 'orq/test/integration', goal: 'test' },
    { type: 'launched', unit: 'a', attempt: 1, at, runStartedAt: at, threadId: null, instance: 'p', model: 'm', key: 'p::m', branch: 'orq/test/a-a1', baseSha: p.baseSha },
    { type: 'thread-ended', unit: 'a', at, status: 'start-failed' },
  ]);
  const intent = { threadId: 'reserve-4-project-a-a1', project: p.repo, unit: 'a', instance: 'p', model: 'm', startedAt: at, reservation: true, startPending: true };
  const later = { id: 'th7', status: 'completed', updatedAt: at + 70 * 60_000, instance: 'p', model: 'm', branch: null, title: null };
  const run = async (rows, branches) => {
    await writeLease(leasesDir(p.env), intent);
    const t3 = { listThreads: () => rows, showThread: (id) => ({ thread: { id, branch: branches[id] ?? null } }) };
    return start(['release', intent.threadId], { cwd: p.repo, env: p.env, now: () => Date.now(), stdout: { write: () => {} }, deps: { t3 } });
  };
  // the same deterministic branch, seen through thread show: may be its own
  await assert.rejects(run([later], { th7: 'orq/test/a-a1' }), /refused: T3 thread th7 may be this start's/);
  // no branch yet and this unit's own title, or no title: may be its own
  await assert.rejects(run([{ ...later, title: unitTitle(unitSpec('a')) }], {}), /refused: T3 thread th7/);
  await assert.rejects(run([later], {}), /refused: T3 thread th7/);
  // shown whatever its instance and model: a thread on another model on this unit's launch branch may be its own
  await assert.rejects(run([{ ...later, instance: 'q', model: 'z' }], { th7: 'orq/test/a-a2-l3' }), /refused: T3 thread th7/);
  // only the exact launch branch shape: a branch of unit "a-b", or not under this plan's orq/test, is another's
  assert.equal(await run([later, { ...later, id: 'th9' }], { th7: 'orq/test/a-b-a1', th9: 'orq/other/a-a1' }), 0);
  // another unit's branch, and another unit's title with no branch yet: released
  assert.equal(await run([later, { ...later, id: 'th8', title: unitTitle(b) }], { th7: 'orq/test/library-compatibility-boundaries-a1' }), 0);
  assert.deepEqual(await listLeases(leasesDir(p.env)), []);
});

test('start release: an earlier attempt\'s recorded thread on this unit\'s branch, updated after the reservation, does not block', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  const at = Date.now() - 60 * 60_000;
  await commit(p.repo, () => [
    { type: 'plan-started', unit: null, at, planId: 'test', baseSha: p.baseSha, integrationBranch: 'orq/test/integration', goal: 'test' },
    { type: 'launched', unit: 'a', attempt: 1, at, runStartedAt: at, threadId: 'th1', instance: 'p', model: 'm', key: 'p::m', branch: 'orq/test/a-a1', baseSha: p.baseSha },
  ]);
  const intent = { threadId: 'reserve-5-project-a-a3', project: p.repo, unit: 'a', instance: 'p', model: 'm', startedAt: at + 60_000, reservation: true, startPending: true };
  const row = { id: 'th1', status: 'completed', updatedAt: at + 5 * 60_000, instance: 'p', model: 'm', branch: 'orq/test/a-a1', title: null };
  const run = async (rows) => {
    await writeLease(leasesDir(p.env), intent);
    const t3 = { listThreads: () => rows, showThread: (id) => ({ thread: { id, branch: null } }) };
    return start(['release', intent.threadId], { cwd: p.repo, env: p.env, now: () => Date.now(), stdout: { write: () => {} }, deps: { t3 } });
  };
  // an unrecorded thread on the same branch may still be this start's
  await assert.rejects(run([{ ...row, id: 'th2' }]), /refused: T3 thread th2 may be this start's/);
  // a lease that records this start (crash before the reservation was completed): reconcile, never release
  await writeLease(leasesDir(p.env), { ...intent, threadId: 'th3', reservation: false, startPending: false, startReservationId: intent.threadId });
  await assert.rejects(run([row]), /refused: lease th3 records this start/);
  await fs.rm(path.join(leasesDir(p.env), (await fs.readdir(leasesDir(p.env))).find((f) => f.includes('th3'))));
  // the ledger's own launch thread is the earlier attempt's: released
  assert.equal(await run([row]), 0);
  assert.deepEqual(await listLeases(leasesDir(p.env)), []);
});

test('start release: a decision asked before any plan started is matched by its orq/ask-<n>-<time> branch', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  const at = Date.now() - 60 * 60_000;
  const intent = {
    threadId: 'reserve-5-project-ask-1-a1', project: p.repo, unit: 'ask-1', kind: 'ask', ask: 1, instance: 'p', model: 'm', startedAt: at, reservation: true, startPending: true,
  };
  const later = { id: 'th7', status: 'running', updatedAt: at + 5 * 60_000, instance: 'q', model: 'z', branch: null, title: null };
  const run = async (branch) => {
    await writeLease(leasesDir(p.env), intent);
    const t3 = { listThreads: () => [later], showThread: (id) => ({ thread: { id, branch } }) };
    return start(['release', intent.threadId], { cwd: p.repo, env: p.env, now: () => Date.now(), stdout: { write: () => {} }, deps: { t3 } });
  };
  await assert.rejects(run(`orq/ask-1-${at.toString(36)}`), /refused: T3 thread th7 may be this start's/);
  assert.equal(await run(`orq/ask-12-${at.toString(36)}`), 0); // another decision's branch
});

test('start release: refuses when the launch branch has commits past its base; a release takes the key out of the authors', async (t) => {
  for (const ahead of [true, false]) {
    const p = await makeProject(t, [unitSpec('a')]);
    const at = Date.now() - 20 * 60_000;
    await commit(p.repo, () => [
      { type: 'plan-started', unit: null, at, planId: 'test', baseSha: p.baseSha, integrationBranch: 'orq/test/integration', goal: 'test' },
      { type: 'launched', unit: 'a', attempt: 1, at, runStartedAt: at, threadId: null, instance: 'p', model: 'm', key: 'p::m', branch: 'orq/test/a-a1', baseSha: p.baseSha },
      { type: 'thread-ended', unit: 'a', at, status: 'start-failed' },
    ]);
    sh(p.repo, 'branch', 'orq/test/a-a1', p.baseSha); // made by T3
    if (ahead) await commitOn(p.repo, 'orq/test/a-a1', { 'a.txt': 'A\n' }); // and something ran in it
    const intent = { threadId: 'reserve-2-project-a-a1', project: p.repo, unit: 'a', instance: 'p', model: 'm', startedAt: at, reservation: true, startPending: true };
    await writeLease(leasesDir(p.env), intent);
    const ctx = { cwd: p.repo, env: p.env, now: () => Date.now(), stdout: { write: () => {} }, deps: { t3: { listThreads: () => [] } } };
    if (ahead) {
      await assert.rejects(start(['release', intent.threadId], ctx), /branch orq\/test\/a-a1 has commits past its base/);
      continue;
    }
    assert.equal(await start(['release', intent.threadId], ctx), 0);
    assert.deepEqual(unitOf(await readState(p.repo), 'a').used, []);
  }
});

test('start release: refuses when git cannot say whether the launch branch exists', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  const at = Date.now() - 20 * 60_000;
  await commit(p.repo, () => [
    { type: 'plan-started', unit: null, at, planId: 'test', baseSha: p.baseSha, integrationBranch: 'orq/test/integration', goal: 'test' },
    { type: 'launched', unit: 'a', attempt: 1, at, runStartedAt: at, threadId: null, instance: 'p', model: 'm', key: 'p::m', branch: 'orq/test/a-a1', baseSha: p.baseSha },
    { type: 'thread-ended', unit: 'a', at, status: 'start-failed' },
  ]);
  const intent = { threadId: 'reserve-3-project-a-a1', project: p.repo, unit: 'a', instance: 'p', model: 'm', startedAt: at, reservation: true, startPending: true };
  await writeLease(leasesDir(p.env), intent);
  const ctx = { cwd: p.repo, env: p.env, now: () => Date.now(), stdout: { write: () => {} }, deps: { t3: { listThreads: () => [] } } };
  const head = path.join(p.repo, '.git', 'HEAD');
  await fs.rename(head, `${head}.away`); // git no longer sees a repository here: exit 128, not "missing ref"
  try {
    await assert.rejects(start(['release', intent.threadId], ctx), /branch orq\/test\/a-a1 could not be read/);
  } finally { await fs.rename(`${head}.away`, head); }
  assert.equal((await listLeases(leasesDir(p.env))).length, 1);
  assert.equal(await start(['release', intent.threadId], ctx), 0); // a missing branch (exit 1) proves nothing ran there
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

test('native refusal reconciliation preserves its evidence and refuses an artifact or successor conflict', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  const configPath = path.join(p.repo, '.orq', 'config.json');
  const config = await readJson(configPath);
  await writeJsonAtomic(configPath, { ...config, t3: { bin: 'native-t3', version: NATIVE_REFUSAL_VERSION } });
  await writeJsonAtomic(path.join(p.repo, '.orq', 'controller.json'), { desiredState: 'stopped' });
  const at = Date.now();
  await commit(p.repo, () => [
    { type: 'plan-started', unit: null, at, planId: 'test', baseSha: p.baseSha, integrationBranch: 'orq/test/integration', goal: 'test' },
    { type: 'launched', unit: 'a', attempt: 1, at, runStartedAt: at, threadId: null, instance: 'p', model: 'gone', key: 'p::gone', branch: 'orq/test/a-a1', baseSha: p.baseSha },
    { type: 'thread-ended', unit: 'a', at, status: 'start-failed' },
  ]);
  const intent = { threadId: 'reserve-1-project-a-a1', project: p.repo, unit: 'a', instance: 'p', model: 'gone', startedAt: at, reservation: true, startPending: true,
    blockedReason: 'START_OUTCOME_UNCERTAIN: launch outcome uncertain; thread start failed (exit 1): Model gone is not advertised by provider p. Advertised models: other.\n; verify the host start outcome before retrying' };
  const dir = leasesDir(p.env);
  await writeLease(dir, intent);
  let artifact = null;
  let output;
  const ctx = { cwd: p.repo, env: p.env, deps: { inspectNativeStartArtifact: async () => artifact }, stdout: { write(s) { output = JSON.parse(s); } } };
  assert.equal(await start(['reconcile', intent.threadId], ctx), 4);
  artifact = { version: NATIVE_REFUSAL_VERSION, archiveHash: 'test-pinned-artifact' };
  const conflict = { ...intent, threadId: 'host', reservation: false, startReservationId: intent.threadId, model: 'different' };
  await writeLease(dir, conflict);
  assert.equal(await start(['reconcile', intent.threadId], ctx), 4);
  await fs.rm(path.join(dir, 'host.json'));
  assert.equal(await start(['inspect', intent.threadId], ctx), 0);
  assert.equal(output.outcome, 'native-refusal-verified');
  assert.equal((await listLeases(dir)).length, 1);
  const recoveryFile = path.join(p.repo, '.orq', 'start-recovery', `${intent.threadId}.json`);
  await writeJsonAtomic(recoveryFile, { sentinel: 'preserve existing data' });
  await assert.rejects(start(['reconcile', intent.threadId], ctx), /conflicting native-refusal evidence/);
  assert.equal((await listLeases(dir)).length, 1);
  assert.deepEqual(await readJson(recoveryFile), { sentinel: 'preserve existing data' });
  await fs.rename(recoveryFile, `${recoveryFile}.kept`);
  assert.equal(await start(['reconcile', intent.threadId], ctx), 0);
  assert.equal(output.outcome, 'native-refusal-reconciled');
  assert.deepEqual(await listLeases(dir), []);
  const saved = await readJson(recoveryFile);
  assert.deepEqual(saved.originalReservation, intent);
  assert.equal(saved.artifact.archiveHash, 'test-pinned-artifact');
  const bytes = await fs.readFile(recoveryFile, 'utf8');
  // Recreate only the lease to model response loss after evidence persistence.
  await writeLease(dir, intent);
  artifact = { ...artifact, observedAt: Date.now() };
  assert.equal(await start(['reconcile', intent.threadId], ctx), 0);
  assert.equal(await fs.readFile(recoveryFile, 'utf8'), bytes);
});
