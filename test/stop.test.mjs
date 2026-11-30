import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../lib/cli.mjs';
import { readController, controllerEffect } from '../lib/controller.mjs';
import { writeLease, listLeases } from '../lib/leases.mjs';
import { leasesDir } from '../lib/paths.mjs';
import { makeProject, unitSpec } from './support/project.mjs';

test('stop persists an idempotent fence without deleting live leases or claiming drain', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  await writeLease(leasesDir(p.env), { threadId: 'still-running', project: p.repo, unit: 'a', instance: 'p', model: 'm', startedAt: Date.now() });
  let text = '';
  const ctx = { cwd: p.repo, env: p.env, stdout: { write: (s) => { text += s; } }, stderr: { write: () => {} } };
  assert.equal(await run(['stop', '--json'], ctx), 0);
  const first = JSON.parse(text);
  assert.equal(first.state, 'fenced');
  assert.equal(first.terminationVerified, false);
  assert.equal(first.threads.length, 1);
  const generation = (await readController(p.repo)).generation;
  text = '';
  assert.equal(await run(['stop', '--json'], ctx), 0);
  assert.equal((await readController(p.repo)).generation, generation);
  assert.equal((await listLeases(leasesDir(p.env))).length, 1);
  let called = false;
  await assert.rejects(controllerEffect(p.repo, '', () => { called = true; }), /desired state is stopped/);
  assert.equal(called, false);
});
