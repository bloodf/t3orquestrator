import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { provenProject } from '../lib/archive-move.mjs';
import { hasProof, proofKey, recordProof } from '../lib/proof.mjs';

async function project(t, archives) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'orq-proven-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  for (const [name, lines] of Object.entries(archives)) {
    const dir = path.join(cwd, '.orq', 'archive', name);
    await fs.mkdir(dir, { recursive: true });
    if (lines !== null) await fs.writeFile(path.join(dir, 'ledger.jsonl'), lines.map((e) => JSON.stringify(e)).join('\n'));
  }
  return cwd;
}

test('provenProject: only an archived plan that integrated a unit proves the setup', async (t) => {
  const started = { type: 'plan-started', planId: 'p1' };
  assert.equal(await provenProject(await project(t, {})), false); // no archive directory at all
  assert.equal(await provenProject(await project(t, { p1: [started, { type: 'needs-judgment', unit: 'a' }] })), false); // every unit failed
  assert.equal(await provenProject(await project(t, { 'unstarted-abc': null })), false); // archived before it started
  assert.equal(await provenProject(await project(t, { '.p2.tmp': [started, { type: 'integrated', unit: 'a' }] })), false); // staging, not an archive
  assert.equal(await provenProject(await project(t, { p1: [started], p2: [started, { type: 'integrated', unit: 'a', head: 'h' }] })), true);
});

test('provenProject: an archive path that is a file counts as not proven, without throwing', async (t) => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'orq-proven-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  await fs.mkdir(path.join(cwd, '.orq'), { recursive: true });
  await fs.writeFile(path.join(cwd, '.orq', 'archive'), 'not a directory');
  assert.equal(await provenProject(cwd), false);
});

test('proofKey: keyed by repository, setup and unit checks and lockfiles, not by checkout; markers live in the orq home', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orq-proof-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const [a, b] = [path.join(dir, 'a'), path.join(dir, 'b')];
  await fs.mkdir(a);
  await fs.mkdir(b);
  const exec = (remote) => () => ({ code: remote ? 0 : 1, stdout: remote ? `${remote}\n` : '' });
  const checks = { setup: 'npm ci', unit: 'npm test', full: 'npm run all' };
  const key = (cwd, c = checks, remote = 'https://example.invalid/r.git') => proofKey(cwd, c, exec(remote));
  assert.equal(key(a), key(b)); // two checkouts of one repository
  assert.equal(key(a), key(a, { ...checks, full: 'other' })); // checks.full is not part of the key
  assert.notEqual(key(a), key(a, { ...checks, unit: 'npm run unit' }));
  assert.notEqual(key(a), key(a, { ...checks, setup: null }));
  assert.notEqual(key(a), key(a, checks, 'https://example.invalid/other.git'));
  assert.notEqual(key(a, checks, ''), key(b, checks, '')); // no remote: the checkout path stands in
  await fs.writeFile(path.join(a, 'package-lock.json'), '{"v":1}');
  assert.notEqual(key(a), key(b));
  await fs.writeFile(path.join(b, 'package-lock.json'), '{"v":1}');
  assert.equal(key(a), key(b));
  const env = { T3ORQ_HOME: path.join(dir, 'home') };
  assert.equal(hasProof(env, key(a)), false);
  await recordProof(env, key(a), 1);
  assert.equal(hasProof(env, key(b)), true);
  await fs.stat(path.join(env.T3ORQ_HOME, 'proven', key(a)));
});
