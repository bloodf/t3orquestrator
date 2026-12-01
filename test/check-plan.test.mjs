import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createCheckReuse, checkReuseError } from '../lib/check-plan.mjs';
import { runGate, defaultRun } from '../lib/gate.mjs';
import { createGit, defaultExec } from '../lib/git.mjs';
import { loadProjectConfig } from '../lib/config.mjs';

const descriptor = { id: 'suite', scope: 'unit', command: 'true', complete: true, deterministic: true, readOnly: true, relocatable: true, inputs: ['.'], toolchain: [process.execPath] };
const scope = { kind: 'unit', unit: 'u1' };
const pass = { code: 0, output: 'passed', timedOut: false };
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orq-check-plan-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'repo'));
  const cwd = await fs.realpath(path.join(dir, 'repo'));
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  await fs.writeFile(path.join(cwd, 'tracked'), 'original');
  await fs.writeFile(path.join(cwd, '.gitignore'), 'generated\n');
  git('add', '.');
  git('commit', '-m', 'base');
  return { cwd, git, root: path.join(dir, 'receipts'), options: { cwd, env: { SECRET: 'never-persist-me' }, timeoutMs: 10000 } };
}
const reuse = (f, over = {}) => createCheckReuse({ root: f.root, descriptors: [descriptor], scope, context: { config: 1 }, ...over });

test('descriptor validation requires explicit complete inputs and toolchain', async (t) => {
  assert.equal(checkReuseError([descriptor]), null);
  for (const d of [{ ...descriptor, complete: false }, { ...descriptor, deterministic: false }, { ...descriptor, readOnly: false }, { ...descriptor, inputs: [] }, { ...descriptor, toolchain: [] }, { ...descriptor, command: '' }]) {
    assert.match(checkReuseError([d]), /checks.reuse/);
  }
  const f = await fixture(t);
  const file = path.join(f.cwd, 'config.json');
  await fs.writeFile(file, JSON.stringify({ checks: { reuse: [{ ...descriptor, complete: false }] } }));
  await assert.rejects(loadProjectConfig(file), /checks.reuse/);
});

test('exact PASS reuses only an in-memory independent check and persists nothing', async (t) => {
  const f = await fixture(t);
  let calls = 0;
  const run = async () => { calls++; return pass; };
  const check = reuse(f);
  const first = await check.execute('true', f.options, run);
  const second = await check.execute('true', f.options, run);
  assert.equal(calls, 1);
  assert.equal(first.checkReceipt.reused, false);
  assert.equal(second.checkReceipt.reused, true);
  assert.equal(second.checkReceipt.provenance.kind, 'independent-gate-check');
  assert.equal(second.completedNormally, false);
  await assert.rejects(fs.readdir(f.root), /ENOENT/);
  assert.equal(JSON.stringify(second).includes('never-persist-me'), false);
  await check.execute('other command', f.options, run);
  assert.equal(calls, 2);
});

test('tracked, untracked, ignored generated, toolchain, config and environment changes invalidate', async (t) => {
  const f = await fixture(t);
  const tool = path.join(path.dirname(f.cwd), 'compiler');
  await fs.writeFile(tool, 'v1');
  const descriptors = [{ ...descriptor, toolchain: [tool] }];
  const check = reuse(f, { descriptors });
  let calls = 0;
  const run = async () => { calls++; return pass; };
  await check.execute('true', f.options, run);
  for (const [name, body] of [['tracked', 'changed'], ['new-untracked', 'new'], ['generated', 'generated']]) {
    await fs.writeFile(path.join(f.cwd, name), body);
    const r = await check.execute('true', f.options, run);
    assert.equal(r.checkReceipt.reused, false, name);
  }
  await fs.writeFile(tool, 'v2');
  assert.equal((await check.execute('true', f.options, run)).checkReceipt.reused, false);
  assert.equal((await reuse(f, { descriptors, context: { config: 2 } }).execute('true', f.options, run)).checkReceipt.reused, false);
  assert.equal((await check.execute('true', { ...f.options, env: { SECRET: 'changed' } }, run)).checkReceipt.reused, false);
  assert.equal(calls, 7);
});

test('failed, timed-out, incomplete and missing input executions cannot publish reusable PASS', async (t) => {
  const f = await fixture(t);
  const check = reuse(f);
  for (const result of [{ ...pass, code: 1 }, { ...pass, timedOut: true }, { ...pass, incomplete: true }, { code: 0, output: '' }]) {
    assert.equal((await check.execute('true', f.options, async () => result)).checkReceipt, undefined);
    await assert.rejects(fs.readdir(f.root), /ENOENT/);
  }
  const missing = reuse(f, { descriptors: [{ ...descriptor, toolchain: [path.join(f.cwd, 'missing')] }] });
  assert.equal((await missing.execute('true', f.options, async () => pass)).checkReceipt, undefined);
  const required = reuse(f, { descriptors: [{ ...descriptor, inputs: ['.', 'generated-required'] }] });
  assert.equal((await required.execute('true', f.options, async () => pass)).checkReceipt, undefined);
  await fs.rm(path.join(f.cwd, 'tracked'));
  assert.equal((await check.execute('true', f.options, async () => pass)).checkReceipt, undefined);
  await fs.writeFile(path.join(f.cwd, 'tracked'), 'original');
  await fs.symlink('tracked', path.join(f.cwd, 'linked-input'));
  assert.equal((await check.execute('true', f.options, async () => pass)).checkReceipt, undefined);
});

test('fresh controllers and full scopes cannot consume another invocation result', async (t) => {
  const f = await fixture(t);
  await reuse(f).execute('true', f.options, async () => pass);
  for (const check of [reuse(f), reuse(f, { scope: { kind: 'full', unit: 'u1' } })]) {
    let calls = 0;
    await check.execute('true', f.options, async () => { calls++; return pass; });
    assert.equal(calls, 1);
  }
});

test('a check that mutates its inputs cannot publish a receipt', async (t) => {
  const f = await fixture(t);
  const r = await reuse(f).execute('true', f.options, async () => {
    await fs.writeFile(path.join(f.cwd, 'tracked'), 'changed during execution');
    return pass;
  });
  assert.equal(r.checkReceipt, undefined);
});

test('integrated gate reuses explicit checks but reruns author evidence and unrelated mandatory checks', async (t) => {
  const f = await fixture(t);
  const baseSha = f.git('rev-parse', 'HEAD');
  await fs.writeFile(path.join(f.cwd, 'tracked'), 'head');
  f.git('add', '.');
  f.git('commit', '-m', 'work');
  const headSha = f.git('rev-parse', 'HEAD');
  const commands = [];
  const run = (command, options) => { commands.push(command); return defaultRun(command, options); };
  const options = { repo: f.cwd, baseSha, headSha, workDir: path.join(f.cwd, '.orq', 'gate', 'u1'),
    unit: { id: 'u1', paths: ['**'], evidence: 'echo author', forbidden: [] }, checks: { setup: null, unit: 'true' },
    git: createGit({ exec: defaultExec }), run, checkReuse: reuse(f), env: {}, retry: false };
  await fs.mkdir(path.dirname(options.workDir), { recursive: true });
  const first = await runGate(options);
  const second = await runGate({ ...options, workDir: `${options.workDir}-second` });
  assert.equal(first.verdict, 'pass');
  assert.equal(second.verdict, 'pass');
  assert.equal(first.steps.find((s) => s.name === 'checks').checkReceipt.reused, false);
  assert.equal(second.steps.find((s) => s.name === 'checks').checkReceipt.reused, true);
  assert.deepEqual(commands, ['echo author', 'true', 'echo author']);
  await assert.rejects(fs.stat(options.workDir), /ENOENT/);
  await assert.rejects(fs.stat(`${options.workDir}-second`), /ENOENT/);
  const third = await runGate({ ...options, workDir: `${options.workDir}-third`, checks: { setup: null, unit: 'echo mandatory' } });
  assert.equal(third.verdict, 'pass');
  assert.equal(third.steps.find((s) => s.name === 'checks').checkReceipt, undefined);
  assert.equal(commands.at(-1), 'echo mandatory');
});

test('persistent PASS files cannot authorize a fresh independent gate', async (t) => {
  const f = await fixture(t);
  const first = await reuse(f).execute('true', f.options, async () => pass);
  await fs.mkdir(f.root, { recursive: true });
  await fs.writeFile(path.join(f.root, `${first.checkReceipt.key}.json`), JSON.stringify({
    version: 1, key: first.checkReceipt.key, verdict: 'PASS', complete: true,
    provenance: first.checkReceipt.provenance,
  }));
  let calls = 0;
  const result = await reuse(f).execute('true', f.options, async () => { calls++; return { ...pass, code: 1 }; });
  assert.equal(calls, 1);
  assert.equal(result.code, 1);
});
