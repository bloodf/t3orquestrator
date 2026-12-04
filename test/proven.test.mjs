import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { provenProject } from '../lib/archive-move.mjs';
import { spawnSync } from 'node:child_process';
import { hasProof, proofKey, recordIntegrated, recordProof } from '../lib/proof.mjs';
import { defaultExec } from '../lib/git.mjs';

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

const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};
async function repo(dir, name, files) {
  const cwd = path.join(dir, name);
  await fs.mkdir(cwd, { recursive: true });
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'config', 'user.name', 'T');
  git(cwd, 'config', 'user.email', 't@example.invalid');
  git(cwd, 'remote', 'add', 'origin', 'https://example.invalid/r.git');
  await commitFiles(cwd, files);
  return cwd;
}
async function commitFiles(cwd, files) {
  for (const [f, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(cwd, f)), { recursive: true });
    await fs.writeFile(path.join(cwd, f), text);
  }
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', 'c');
  return git(cwd, 'rev-parse', 'HEAD');
}

test('proofKey: keyed by repository, setup and unit checks and every tracked lockfile, not by checkout', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orq-proof-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const files = { 'a.txt': 'a', 'web/bun.lock': '{"v":1}' };
  const [a, b] = [await repo(dir, 'a', files), await repo(dir, 'b', files)];
  const checks = { setup: 'npm ci', unit: 'npm test', full: 'npm run all' };
  const key = (cwd, c = checks) => proofKey(cwd, c, defaultExec);
  assert.equal(key(a), key(b)); // two checkouts of one repository
  assert.equal(key(a), key(a, { ...checks, full: 'other' })); // checks.full is not part of the key
  assert.notEqual(key(a), key(a, { ...checks, unit: 'npm run unit' }));
  assert.notEqual(key(a), key(a, { ...checks, setup: null }));
  assert.equal(key(a), proofKey(a, checks, defaultExec, 'HEAD')); // the index and the committed tree agree
  await commitFiles(b, { 'web/bun.lock': '{"v":2}' }); // a nested lockfile (bun.lock) changes the check set
  assert.notEqual(key(a), key(b));
  await commitFiles(a, { 'tools/Cargo.lock': 'x' });
  assert.notEqual(key(a), proofKey(a, checks, defaultExec, 'HEAD~1'));
  git(b, 'remote', 'set-url', 'origin', 'https://example.invalid/other.git');
  assert.notEqual(proofKey(b, checks, defaultExec, 'HEAD~1'), proofKey(a, checks, defaultExec, 'HEAD~1'));
  const plain = path.join(dir, 'plain');
  await fs.mkdir(plain);
  assert.notEqual(proofKey(plain, checks, defaultExec), proofKey(dir, checks, defaultExec)); // no git: the path stands in
  const env = { T3ORQ_HOME: path.join(dir, 'home') };
  assert.equal(hasProof(env, key(a)), false);
  await recordProof(env, key(a), 1);
  assert.equal(hasProof(env, key(a)), true);
  await fs.stat(path.join(env.T3ORQ_HOME, 'proven', key(a)));
});

test('recordIntegrated: a unit that changed a lockfile or a file checks.setup names proves nothing; otherwise the integrated tree is keyed', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orq-proof-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cwd = await repo(dir, 'r', { 'package-lock.json': '{}', 'scripts/setup.sh': 'true', 'src/a.js': '1' });
  const checks = { setup: 'bash scripts/setup.sh && npm ci', unit: 'npm test' };
  const env = { T3ORQ_HOME: path.join(dir, 'home') };
  const integrate = async (files) => {
    const before = git(cwd, 'rev-parse', 'HEAD');
    const head = await commitFiles(cwd, files);
    return recordIntegrated({ env, cwd, exec: defaultExec, checks, gated: head, before, head, now: 1 });
  };
  assert.equal(await integrate({ 'package-lock.json': '{"x":1}' }), false);
  assert.equal(await integrate({ 'pkg/yarn.lock': 'y' }), false);
  assert.equal(await integrate({ 'scripts/setup.sh': 'echo' }), false);
  assert.equal(await integrate({ 'web/package.json': '{}' }), false); // install inputs at any depth
  assert.equal(await integrate({ 'web/.npmrc': 'x=1' }), false);
  assert.equal(await integrate({ 'pnpm-workspace.yaml': 'packages: []' }), false);
  assert.equal(await fs.readdir(path.join(env.T3ORQ_HOME, 'proven')).catch(() => []).then((l) => l.length), 0);
  assert.equal(await integrate({ 'src/a.js': '2' }), true);
  assert.equal(hasProof(env, proofKey(cwd, checks, defaultExec)), true); // the next checkout of this tree is proven
  assert.equal(await recordIntegrated({ env, cwd, exec: defaultExec, checks, gated: 'HEAD', before: 'nope', head: 'HEAD', now: 1 }), false); // unreadable diff
});

test('recordIntegrated: nothing is recorded unless the dependency files at the gated head equal those at the integrated head', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orq-proof-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cwd = await repo(dir, 'r', { 'package-lock.json': '{}', 'src/a.js': '1' });
  const checks = { setup: 'npm ci', unit: 'npm test' };
  const env = { T3ORQ_HOME: path.join(dir, 'home') };
  const gated = await commitFiles(cwd, { 'src/a.js': '2' }); // the unit's head, gated under the old lockfile
  const landed = await commitFiles(cwd, { 'package-lock.json': '{"other":1}' }); // another unit changed it meanwhile
  const head = await commitFiles(cwd, { 'src/a.js': '3' }); // this unit's merge: it changed no dependency file
  const at = (g) => recordIntegrated({ env, cwd, exec: defaultExec, checks, gated: g, before: landed, head, now: 1 });
  assert.equal(await at(gated), false);
  assert.equal(await at(landed), true); // gated on the same dependency files: proven
  assert.equal(await at('nope'), false); // unreadable gated tree
});

test('proofKey: git runs hardened, NUL-separated and unquoted: unusual paths are keyed by their real names', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orq-proof-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cwd = await repo(dir, 'r', { 'ünï code/package.json': '{}' });
  const calls = [];
  const exec = (cmd, args, o) => { calls.push(args); return defaultExec(cmd, args, o); };
  const before = proofKey(cwd, {}, exec);
  await commitFiles(cwd, { 'ünï code/package.json': '{"v":2}' });
  assert.notEqual(proofKey(cwd, {}, exec), before); // the nested, non-ASCII dependency file is part of the key
  assert.equal(proofKey(cwd, {}, exec, 'HEAD'), proofKey(cwd, {}, exec)); // index and tree agree on its name
  for (const args of calls) {
    for (const flag of ['core.hooksPath=/dev/null', 'core.fsmonitor=false', 'core.quotepath=false']) assert.ok(args.includes(flag), `${flag} in ${args.join(' ')}`);
  }
  assert.ok(calls.some((a) => a.includes('ls-files') && a.includes('-z')) && calls.some((a) => a.includes('ls-tree') && a.includes('-z')));
});
