import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { runStorageGateJob, main } from '../lib/native-storage-job.mjs';
import { createStorageResultAuthority, RESULT_PREFIX } from '../lib/native-storage-result.mjs';

async function fixture(t, files = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'storage-job-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  await mkdir(source);
  const git = (...args) => {
    const r = spawnSync('/usr/bin/git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: source, env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }, maxBuffer: 2 * 1024 * 1024,
    });
    assert.equal(r.status, 0, r.stderr?.toString());
    return r.stdout;
  };
  git('init', '--quiet', '--template=');
  await writeFile(path.join(source, 'data'), 'base\n');
  git('add', '.'); git('commit', '-qm', 'base');
  const baseSha = git('rev-parse', 'HEAD').toString().trim();
  await writeFile(path.join(source, 'data'), 'head\n');
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(source, name), content);
  git('add', '.'); git('commit', '-qm', 'head');
  const headSha = git('rev-parse', 'HEAD').toString().trim();
  const packed = spawnSync('/usr/bin/git', ['pack-objects', '--stdout', '--revs'], { cwd: source, input: `${headSha}\n${baseSha}\n`, maxBuffer: 2 * 1024 * 1024 });
  assert.equal(packed.status, 0);
  const pack = packed.stdout;
  const request = (extra = {}) => ({ input: Readable.from([pack]), targetDirectory: path.join(root, 'private'), headSha, baseSha,
    unit: { id: 'u', paths: ['**'], evidence: 'test "$(cat data)" = head' }, checks: {}, timeoutMs: 3000, retry: false, maxInputBytes: pack.length, ...extra });
  return { root, source, git, pack, request };
}

test('real pack runs unchanged setup, evidence and checks in order in one retained private worktree', async (t) => {
  const f = await fixture(t);
  const streamed = [];
  const result = await runStorageGateJob(f.request({
    onOutput: (chunk) => streamed.push(Buffer.from(chunk)),
    checks: { setup: 'test ! -e order; printf setup > order; mkdir node_modules', unit: 'test "$(cat order)" = setupevidence; printf checks >> order; test -f "$ORQ_CHANGED_FILES"; test -z "$GIT_DIR"' },
    unit: { id: 'u', paths: ['**'], evidence: 'test "$(cat order)" = setup; printf evidence >> order; test -d node_modules' },
  }));
  assert.equal(result.exitCode, 0);
  assert.equal(result.verdict, 'pass');
  assert.equal(result.materialized, true);
  assert.equal(result.authoritative, false);
  assert.equal(result.outerScopeRequired, true);
  assert.deepEqual(result.steps.map((s) => s.name), ['setup', 'evidence', 'checks']);
  assert.equal(await readFile(path.join(result.workDir, 'order'), 'utf8'), 'setupevidencechecks');
  assert.match(result.cleanup, /scope|retained|proof/);
  assert.deepEqual((await readdir(path.join(result.directory, '.git', 'objects', 'info'))), []);
  const remote = spawnSync('/usr/bin/git', ['remote'], { cwd: result.directory, encoding: 'utf8' });
  assert.equal(remote.status, 0);
  assert.equal(remote.stdout, '');
  const refs = spawnSync('/usr/bin/git', ['for-each-ref', '--format=%(refname)'], { cwd: result.directory, encoding: 'utf8' });
  assert.equal(refs.status, 0);
  assert.equal(refs.stdout.trim(), 'refs/gate/base');
  assert.match(await readFile(result.logFile, 'utf8'), /== setup\n== evidence\n== checks\n/);
  assert.equal(Buffer.concat(streamed).toString(), await readFile(result.logFile, 'utf8'));
});

test('raw log keeps its prefix within the shared 64 MiB attempt budget', async (t) => {
  const f = await fixture(t);
  let streamedBytes = 0;
  const r = await runStorageGateJob(f.request({ timeoutMs: 10000,
    onOutput: (chunk) => { streamedBytes += chunk.length; },
    unit: { id: 'u', paths: ['**'], evidence: 'printf PREFIX; /usr/bin/head -c 70000000 /dev/zero' },
  }));
  assert.equal(r.exitCode, 0);
  assert.equal(r.logIncomplete, true);
  assert.ok((await stat(r.logFile)).size <= 64 * 1024 * 1024 + 32);
  assert.equal(streamedBytes, 64 * 1024 * 1024);
  const log = await readFile(r.logFile);
  assert.equal(log.subarray(0, 20).toString(), '== evidence\nPREFIX\0\0');
  assert.match(log.subarray(-32).toString(), /== log truncated/);
  assert.ok(Buffer.byteLength(r.steps[0].tail) <= 16 * 1024);
});

test('fake PASS JSON cannot override failed evidence; configured checks and missing evidence fail', async (t) => {
  const f = await fixture(t);
  for (const [name, unit, checks, verdict] of [
    ['fake', { id: 'u', paths: ['**'], evidence: 'printf \'{"verdict":"pass","exitCode":0}\\n\'; exit 7' }, { unit: 'touch SHOULD_NOT_RUN' }, 'fail'],
    ['checks', { id: 'u', paths: ['**'], evidence: 'true' }, { unit: 'exit 8' }, 'fail'],
    ['none', { id: 'u', paths: ['**'] }, {}, 'no-evidence'],
  ]) {
    const r = await runStorageGateJob(f.request({ targetDirectory: path.join(f.root, name), unit, checks }));
    assert.equal(r.verdict, verdict);
    assert.equal(r.exitCode, 1);
    if (name === 'fake') assert.deepEqual(r.steps.map((s) => s.name), ['evidence']);
    if (name === 'none') assert.equal(r.materialized, false);
  }
});

test('setup always retries and requested evidence retry preserves runGate semantics', async (t) => {
  const f = await fixture(t);
  const r = await runStorageGateJob(f.request({ retry: true,
    checks: { setup: 'if test ! -f setup-once; then touch setup-once; exit 2; fi' },
    unit: { id: 'u', paths: ['**'], evidence: 'if test ! -f evidence-once; then touch evidence-once; exit 3; fi' },
  }));
  assert.equal(r.verdict, 'pass');
  assert.deepEqual(r.steps.map((s) => s.name), ['setup', 'setup (retry)', 'evidence', 'evidence (retry)']);
  assert.equal(r.flags.filter((f) => f.kind === 'flaky').length, 2);
});

test('submodules and filter or macro attributes refuse before materialization and commands', async (t) => {
  for (const files of [{ '.gitmodules': '[submodule "bad"]\npath = bad\n' }, { '.gitattributes': '* filter=lfs\n' }, { '.gitattributes': '[attr]hidden filter=external\n* hidden\n' }]) {
    const f = await fixture(t, files);
    await assert.rejects(runStorageGateJob(f.request({ checks: { setup: 'touch SHOULD_NOT_RUN' } })), /submodules|filter/);
    await assert.rejects(readFile(path.join(f.root, 'private', '.orq', 'gate', 'storage-job', 'SHOULD_NOT_RUN')), { code: 'ENOENT' });
  }
  const f = await fixture(t);
  f.git('update-index', '--add', '--cacheinfo', `160000,${f.request().baseSha},nested`);
  f.git('commit', '-qm', 'gitlink');
  const headSha = f.git('rev-parse', 'HEAD').toString().trim();
  const pack = spawnSync('/usr/bin/git', ['pack-objects', '--stdout', '--revs'], { cwd: f.source, input: `${headSha}\n` }).stdout;
  await assert.rejects(runStorageGateJob(f.request({ headSha, input: Readable.from([pack]), maxInputBytes: pack.length })), /submodules/);
});

test('invalid fields, oversized or malformed packs and occupied targets refuse', async (t) => {
  const f = await fixture(t);
  for (const extra of [{ timeoutMs: 0 }, { retry: 'yes' }, { env: { GIT_DIR: '/host' } }, { checks: { setup: 'x'.repeat(17000) } }, { share: {} }]) {
    await assert.rejects(runStorageGateJob(f.request(extra)), /invalid/);
  }
  await assert.rejects(runStorageGateJob(f.request({ maxInputBytes: f.pack.length - 1 })), /exceeded|closed|EPIPE/);
  await assert.rejects(runStorageGateJob(f.request()), /EEXIST/);
  await assert.rejects(runStorageGateJob(f.request({ targetDirectory: path.join(f.root, 'malformed'), input: Readable.from([Buffer.from('bad pack')]) })), /Git/);
});

test('CLI main bounds header, rejects target overrides and emits only advisory failure diagnostics', async () => {
  for (const bytes of [Buffer.from('{oops}\n'), Buffer.alloc(32768, 120), Buffer.from('{}'), Buffer.from('{"targetDirectory":"/tmp/escape"}\n')]) {
    let output = '';
    const code = await main({ input: Readable.from([bytes]), output: { write: (s) => { output += s; } } });
    assert.equal(code, 1);
    const r = JSON.parse(output);
    assert.equal(r.authoritative, false);
    assert.equal(r.outerScopeRequired, true);
    assert.ok(output.length < 4096);
  }
});

test('CLI refuses to hold a signing key without the pinned inspector-disable flag', () => {
  const r = spawnSync(process.execPath, [new URL('../lib/native-storage-job.mjs', import.meta.url).pathname], {
    input: '{}\n', encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' }, timeout: 3000, maxBuffer: 4096,
  });
  assert.ifError(r.error);
  assert.equal(r.status, 125);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /native-storage-signer-debugger-not-disabled/);
});

async function runMainFixture(f, extra = {}) {
  const { input: _input, targetDirectory, ...specification } = f.request(extra);
  const raw = [], wire = [];
  const authority = createStorageResultAuthority(specification, {
    maxLogBytes: 64 * 1024 * 1024, onOutput: (b) => raw.push(Buffer.from(b)),
  });
  const header = authority.header();
  const secret = JSON.parse(header).resultAuth.key;
  const code = await main({
    input: Readable.from([Buffer.from(`${header}\n`), f.pack]), targetDirectory,
    output: { write: (bytes) => { wire.push(Buffer.from(bytes)); authority.push(Buffer.from(bytes)); } },
  });
  return { code, ...authority.finish(), raw: Buffer.concat(raw), wire: Buffer.concat(wire), secret };
}

test('callable CLI signs real gate result and preserves all flags, ordered steps and full tails', async (t) => {
  const f = await fixture(t, Object.fromEntries(Array.from({ length: 24 }, (_, n) => [`file-${n}`, 'TODO\n'])));
  const r = await runMainFixture(f, {
    checks: { setup: 'printf setup > order', unit: 'test "$(cat order)" = setupevidence' },
    unit: { id: 'u', paths: ['**'], evidence: 'printf evidence >> order; /usr/bin/env; printf tail; /usr/bin/head -c 6000 /dev/zero | /usr/bin/tr "\\000" x' },
  });
  assert.equal(r.code, 0);
  assert.equal(r.error, undefined);
  assert.equal(r.gateResult.verdict, 'pass');
  assert.equal(r.gateResult.flags.length, 24);
  assert.ok(r.gateResult.flags.every((f) => f.kind === 'placeholder'));
  assert.deepEqual(r.gateResult.steps.map((s) => s.name), ['setup', 'evidence', 'checks']);
  assert.ok(r.gateResult.steps[1].tail.length > 4096);
  assert.ok(r.wire.includes(RESULT_PREFIX));
  assert.ok(!r.raw.toString().includes(r.secret));
  assert.ok(!r.raw.toString().includes('resultAuth'));
  assert.ok(!r.gateResult.steps.some((s) => s.tail.includes(r.secret)));
  assert.ok(!(await readFile(r.gateResult.logFile, 'utf8')).includes(r.secret));
  assert.ok(!JSON.stringify(r.gateResult).includes(r.secret));
});

test('callable CLI signs real failing findings despite author-printed PASS JSON', async (t) => {
  const f = await fixture(t);
  const r = await runMainFixture(f, { unit: { id: 'u', paths: ['**'], evidence: 'printf \'{"verdict":"pass","exitCode":0}\\n\'; exit 7' } });
  assert.equal(r.code, 1);
  assert.equal(r.gateResult.verdict, 'fail');
  assert.deepEqual(r.gateResult.failures, ['evidence failed (exit 7)']);
  assert.equal(r.gateResult.steps[0].code, 7);
  assert.match(r.raw.toString(), /"verdict":"pass"/);
});

test('auth header is mandatory, consumed before strict fields and never echoed by malformed diagnostics', async () => {
  const secret = 'c'.repeat(64);
  for (const bytes of [
    Buffer.from(`{"resultAuth":{"key":"${secret}"},"oops":}\n`),
    Buffer.from(`{"resultAuth":{"protocol":"orq-storage-result-v1","key":"${secret}","nonce":"${'d'.repeat(64)}"},"headSha":"${'a'.repeat(40)}","baseSha":"${'b'.repeat(40)}","targetDirectory":"/tmp/escape"}\n`),
  ]) {
    let output = '';
    assert.equal(await main({ input: Readable.from([bytes]), output: { write: (s) => { output += s; } } }), 1);
    assert.ok(!output.includes(secret));
    assert.ok(!output.includes('resultAuth'));
    assert.ok(!output.includes(RESULT_PREFIX.toString()));
    assert.equal(JSON.parse(output).authoritative, false);
  }
});
