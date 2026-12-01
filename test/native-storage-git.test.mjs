import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { importGatePack } from '../lib/native-storage-git.mjs';

function git(cwd, args, input, binary = false) {
  const result = spawnSync('/usr/bin/git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'commit.gpgsign=false', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args,
  ], {
    cwd, input, encoding: binary ? null : 'utf8', maxBuffer: 16 * 1024 * 1024,
    env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1' },
  });
  assert.equal(result.status, 0, String(result.stderr));
  return binary ? result.stdout : result.stdout.trim();
}

async function fixture(t, large = false) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'orq-private-git-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  await fs.mkdir(source);
  git(source, ['init', '--quiet', '--template=', '--initial-branch=fixture']);
  const commit = async (name, contents) => {
    await fs.writeFile(path.join(source, name), contents);
    git(source, ['add', '--', name]);
    git(source, ['commit', '--quiet', '-m', name]);
    return git(source, ['rev-parse', 'HEAD']);
  };
  const ancestor = await commit('common', 'ancestor\n');
  const headSha = await commit('head', large ? randomBytes(4 * 1024 * 1024) : 'head bytes\n');
  // Divergent base proves three-dot diff retains the actual common ancestor.
  git(source, ['update-ref', '--no-deref', 'HEAD', ancestor]);
  const baseSha = await commit('base', 'base bytes\n');
  git(source, ['update-ref', 'refs/heads/unrelated', baseSha]);
  const refsBefore = git(source, ['show-ref']);
  // Fixed producer: only full admitted commit IDs, no refs or source mutation.
  const pack = git(source, ['pack-objects', '--stdout', '--revs'], `${headSha}\n${baseSha}\n`, true);
  assert.equal(git(source, ['show-ref']), refsBefore);
  return { root, source, ancestor, headSha, baseSha, pack, targetDirectory: path.join(root, 'private') };
}

function options(f, extra = {}) {
  return { input: Readable.from([f.pack]), targetDirectory: f.targetDirectory, headSha: f.headSha, baseSha: f.baseSha, maxInputBytes: f.pack.length, ...extra };
}

function trackChildren(t, onSpawn = () => {}) {
  const children = [];
  const original = ChildProcess.prototype.spawn;
  t.mock.method(ChildProcess.prototype, 'spawn', function (opts) {
    const result = original.call(this, opts);
    children.push({ child: this, args: opts.args, pid: this.pid });
    onSpawn(this, opts);
    return result;
  });
  return children;
}

function reaped(children) {
  for (const { child, pid } of children) {
    assert.ok(child.exitCode !== null || child.signalCode !== null);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  }
}

test('imports exact identity, complete divergent history and private stores without source refs', async (t) => {
  const f = await fixture(t);
  const identity = await importGatePack(options(f));
  assert.deepEqual(identity, {
    directory: f.targetDirectory, gitDirectory: `${f.targetDirectory}/.git`,
    commonDirectory: `${f.targetDirectory}/.git`, objectDirectory: `${f.targetDirectory}/.git/objects`,
    headSha: f.headSha, baseSha: f.baseSha,
    headTreeSha: git(f.source, ['rev-parse', `${f.headSha}^{tree}`]),
    baseTreeSha: git(f.source, ['rev-parse', `${f.baseSha}^{tree}`]), materialized: false,
  });
  assert.equal(git(identity.directory, ['rev-parse', 'HEAD']), f.headSha);
  assert.equal(git(identity.directory, ['merge-base', f.baseSha, f.headSha]), f.ancestor);
  assert.equal(git(identity.directory, ['diff', '--no-ext-diff', '--no-textconv', `${f.baseSha}...${f.headSha}`]),
    git(f.source, ['diff', '--no-ext-diff', '--no-textconv', `${f.baseSha}...${f.headSha}`]));
  assert.equal(git(identity.directory, ['show-ref']), `${f.baseSha} refs/gate/base`);
  assert.deepEqual(await fs.readdir(identity.directory), ['.git']);
  for (const name of ['commondir', 'objects/info/alternates', 'objects/info/http-alternates']) {
    await assert.rejects(fs.lstat(path.join(identity.gitDirectory, name)), { code: 'ENOENT' });
  }
  const packs = await fs.readdir(path.join(identity.objectDirectory, 'pack'));
  assert.ok(packs.some((name) => name.endsWith('.pack')));
  for (const name of packs) assert.equal((await fs.stat(path.join(identity.objectDirectory, 'pack', name))).nlink, 1);
  await fs.rm(f.source, { recursive: true });
  assert.equal(git(identity.directory, ['show', `${f.headSha}:head`]), 'head bytes');
});

test('existing destination and symlink sentinels are preserved without any child', async (t) => {
  const f = await fixture(t);
  await fs.mkdir(f.targetDirectory);
  await fs.writeFile(path.join(f.targetDirectory, 'sentinel'), 'keep');
  const children = trackChildren(t);
  await assert.rejects(importGatePack(options(f)), { code: 'EEXIST' });
  const link = path.join(f.root, 'link');
  await fs.symlink(f.targetDirectory, link);
  await assert.rejects(importGatePack(options(f, { targetDirectory: link })), { code: 'EEXIST' });
  assert.equal(await fs.readFile(path.join(f.targetDirectory, 'sentinel'), 'utf8'), 'keep');
  assert.equal(await fs.readlink(link), f.targetDirectory);
  assert.equal(children.length, 0);
});

test('validates identities, byte budget and path before starting Git', async (t) => {
  const f = await fixture(t);
  const children = trackChildren(t);
  for (const extra of [
    { headSha: 'HEAD' }, { baseSha: `${f.baseSha}\n` }, { maxInputBytes: 0 },
    { maxInputBytes: Infinity }, { maxInputBytes: 1.5 }, { maxInputBytes: Number.MAX_SAFE_INTEGER + 1 },
    { targetDirectory: 'relative' }, { input: Buffer.from('bytes') },
  ]) await assert.rejects(importGatePack(options(f, extra)), TypeError);
  assert.equal(children.length, 0);
  await assert.rejects(fs.stat(f.targetDirectory), { code: 'ENOENT' });
});

for (const kind of ['corrupt', 'truncated', 'oversized', 'producer-error', 'nonbytes']) {
  test(`${kind} input refuses, leaves scratch and reaps only owned Git children`, async (t) => {
    const f = await fixture(t);
    const children = trackChildren(t);
    const badPack = Buffer.from(f.pack);
    badPack[0] ^= 255;
    const extra = {
      corrupt: { input: Readable.from([badPack]) },
      truncated: { input: Readable.from([f.pack.subarray(0, -10)]) },
      oversized: { maxInputBytes: f.pack.length - 1 },
      'producer-error': { input: (async function* () { yield f.pack.subarray(0, 12); throw new Error('producer failed'); })() },
      nonbytes: { input: (async function* () { yield 'not bytes'; })() },
    }[kind];
    await assert.rejects(importGatePack(options(f, extra)));
    assert.ok((await fs.stat(f.targetDirectory)).isDirectory());
    assert.equal(children.length, 2);
    assert.ok(children[1].args.includes('index-pack'));
    reaped(children);
  });
}

test('pre-aborted input starts no child or scratch', async (t) => {
  const f = await fixture(t);
  const children = trackChildren(t);
  await assert.rejects(importGatePack(options(f, { signal: AbortSignal.abort() })), { name: 'AbortError' });
  assert.equal(children.length, 0);
  await assert.rejects(fs.stat(f.targetDirectory), { code: 'ENOENT' });
});

test('abort reaps index-pack even when the producer has an unresolved next', async (t) => {
  const f = await fixture(t);
  const controller = new AbortController();
  const children = trackChildren(t, (_child, opts) => {
    if (opts.args.includes('index-pack')) setImmediate(() => controller.abort());
  });
  const input = { [Symbol.asyncIterator]() { return { next: () => new Promise(() => {}) }; } };
  await assert.rejects(importGatePack(options(f, { input, signal: controller.signal })), { name: 'AbortError' });
  assert.equal(children.length, 2);
  reaped(children);
});

test('missing admitted commit and incomplete history refuse before admitted refs', async (t) => {
  const f = await fixture(t);
  await assert.rejects(importGatePack(options(f, { headSha: '1'.repeat(40) })), /Git cat-file failed/);
  const incomplete = git(f.source, ['pack-objects', '--stdout'], `${f.headSha}\n`, true);
  await assert.rejects(importGatePack(options(f, { targetDirectory: path.join(f.root, 'incomplete'), input: Readable.from([incomplete]) })));
  const refs = await fs.readdir(path.join(f.targetDirectory, '.git/refs'));
  assert.deepEqual(refs.sort(), ['heads', 'tags']);
});

test('inherited Git redirects, hooks, filters and templates cannot redirect or execute', async (t) => {
  const f = await fixture(t);
  const marker = path.join(f.root, 'executed');
  const template = path.join(f.root, 'template');
  await fs.mkdir(path.join(template, 'hooks'), { recursive: true });
  await fs.writeFile(path.join(template, 'hooks/post-checkout'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  await fs.writeFile(path.join(f.source, '.gitattributes'), '* filter=evil\n');
  git(f.source, ['add', '.gitattributes']);
  git(f.source, ['commit', '--quiet', '-m', 'attributes']);
  f.headSha = git(f.source, ['rev-parse', 'HEAD']);
  f.pack = git(f.source, ['pack-objects', '--stdout', '--revs'], `${f.headSha}\n${f.baseSha}\n`, true);
  const injected = {
    GIT_DIR: `${f.source}/.git`, GIT_WORK_TREE: f.source, GIT_COMMON_DIR: `${f.source}/.git`,
    GIT_OBJECT_DIRECTORY: `${f.source}/.git/objects`, GIT_ALTERNATE_OBJECT_DIRECTORIES: `${f.source}/.git/objects`,
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'init.templateDir', GIT_CONFIG_VALUE_0: template,
    GIT_CONFIG_KEY_1: 'filter.evil.smudge', GIT_CONFIG_VALUE_1: `touch '${marker}'`,
    GIT_CONFIG_PARAMETERS: "'core.hooksPath'='/not-trusted'", GIT_TEMPLATE_DIR: template,
  };
  for (const [key, value] of Object.entries(injected)) {
    const prior = process.env[key];
    process.env[key] = value;
    t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
  }
  const identity = await importGatePack(options(f));
  assert.equal(identity.commonDirectory, `${f.targetDirectory}/.git`);
  assert.deepEqual(await fs.readdir(f.targetDirectory), ['.git']);
  await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(identity.gitDirectory, 'hooks')), { code: 'ENOENT' });
});

test('large pack streams through real pipe backpressure with bounded read-ahead', async (t) => {
  const f = await fixture(t, true);
  let produced = 0;
  let blockedAt = null;
  let maxReadAhead = 0;
  let backpressure = 0;
  const children = trackChildren(t, (child, opts) => {
    if (!opts.args.includes('index-pack')) return;
    const write = child.stdin.write;
    child.stdin.write = function (...args) {
      const accepted = write.apply(this, args);
      if (!accepted) { backpressure++; blockedAt ??= produced; }
      return accepted;
    };
    child.stdin.on('drain', () => { blockedAt = null; });
  });
  const input = (async function* () {
    for (let offset = 0; offset < f.pack.length; offset += 4096) {
      produced += Math.min(4096, f.pack.length - offset);
      if (blockedAt !== null) maxReadAhead = Math.max(maxReadAhead, produced - blockedAt);
      yield f.pack.subarray(offset, offset + 4096);
    }
  })();
  const identity = await importGatePack(options(f, { input }));
  assert.equal(identity.headSha, f.headSha);
  assert.equal(produced, f.pack.length);
  assert.ok(backpressure > 0, 'real Git pipe exerted backpressure');
  assert.ok(maxReadAhead <= 128 * 1024, `read-ahead ${maxReadAhead} exceeded stream bounds`);
  reaped(children);
});
