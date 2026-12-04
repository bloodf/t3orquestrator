import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createGit, defaultExec } from '../lib/git.mjs';
import { runGate, defaultRun } from '../lib/gate.mjs';

const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const unit = (over = {}) => ({ id: 'u1', paths: ['lib/**', 'test/**'], forbidden: [], evidence: 'ev', ...over });

function fakeGit(over = {}) {
  const calls = [];
  const git = {
    calls,
    commitsAhead: (...a) => { calls.push(['commitsAhead', ...a]); return 1; },
    changedFiles: () => [{ status: 'A', path: 'lib/a.mjs' }],
    addedLines: () => [],
    removedLines: () => [],
    addDetachedWorktree: (...a) => { calls.push(['add', ...a]); fsSync.mkdirSync(a[1]); },
    headSha: () => HEAD,
    gateStatus: () => '',
    listWorktrees: () => [],
    tryRemoveWorktree: (...a) => { calls.push(['remove', ...a]); fsSync.rmSync(a[1], { recursive: true }); return { ok: true }; },
    ...over,
  };
  return git;
}

// scripted run: results keyed by command, consumed in order
function fakeRun(script) {
  const calls = [];
  const run = async (command, opts) => {
    calls.push({ command, ...opts });
    const q = script[command] || [{ code: 0, output: '' }];
    const next = q.length > 1 ? q.shift() : q[0];
    return { completedNormally: true, timedOut: false, ...next };
  };
  return { run, calls };
}

const gate = async (over = {}) => {
  const repo = fsSync.realpathSync(fsSync.mkdtempSync(path.join(os.tmpdir(), 'orq-gate-script-')));
  const workDir = path.join(repo, '.orq', 'gate', 'unit');
  const f = fakeRun(over.script || {});
  const git = over.git || fakeGit();
  try {
    const r = await runGate({
      repo, baseSha: BASE, headSha: HEAD, workDir,
      unit: unit(), checks: { setup: null, unit: null }, run: f.run, now: () => 0,
      ...over, git,
    });
    return { ...r, calls: f.calls, gitCalls: git.calls, repo, workDir };
  } finally { fsSync.rmSync(repo, { recursive: true, force: true }); }
};

test('in-path unit with passing evidence passes, runs in the fresh worktree', async () => {
  const r = await gate();
  assert.equal(r.verdict, 'pass');
  assert.deepEqual(r.failures, []);
  assert.equal(r.headSha, HEAD);
  assert.deepEqual(r.calls.map((c) => c.command), ['ev']);
  assert.equal(r.calls[0].cwd, r.workDir);
  assert.deepEqual(r.gitCalls.filter((c) => c[0] !== 'commitsAhead'), [['add', r.repo, r.workDir, HEAD], ['remove', r.repo, r.workDir]]);
  assert.deepEqual(r.gitCalls[0], ['commitsAhead', r.repo, BASE, HEAD]);
});

test('onSetupDone marks the end of checks.setup (or its absence) before evidence and checks run', async () => {
  const order = [];
  const track = (over) => gate({ ...over, onSetupDone: async () => { order.push('setup-done'); } });
  const withSetup = await track({ checks: { setup: 'install', unit: 'ut' }, script: { install: [{ code: 0, output: '' }] } });
  assert.deepEqual([withSetup.verdict, order], ['pass', ['setup-done']]);
  assert.deepEqual(withSetup.calls.map((c) => c.command), ['install', 'ev', 'ut']);
  order.length = 0;
  await track({ checks: { setup: null, unit: 'ut' } });
  assert.deepEqual(order, ['setup-done']);
  order.length = 0;
  const failed = await track({ checks: { setup: 'install', unit: 'ut' }, script: { install: [{ code: 1, output: 'boom' }] } });
  assert.deepEqual([failed.verdict, order], ['fail', ['setup-done']]); // a failed setup is over too
});

test('shas must be full 40-hex ids', async () => {
  await assert.rejects(gate({ baseSha: 'main' }), /baseSha must be a full commit SHA/);
  await assert.rejects(gate({ headSha: 'b'.repeat(39) }), /headSha must be a full commit SHA/);
  await assert.rejects(gate({ headSha: 'B'.repeat(40) }), /headSha must be a full commit SHA/);
});

test('zero commits ahead fails and stops before anything else', async () => {
  const git = fakeGit({ commitsAhead: () => 0 });
  const r = await gate({ git });
  assert.equal(r.verdict, 'fail');
  assert.deepEqual(r.failures, ['no commits on top of aaaaaaaaaaaa']);
  assert.equal(r.calls.length, 0);
  assert.deepEqual(r.steps, []);
  assert.equal(r.headSha, HEAD);
});

test('explicit verification checks an unchanged head without relaxing ordinary source gates', async () => {
  const git = fakeGit({
    commitsAhead: () => { throw new Error('verification must not require a source commit'); },
    changedFiles: () => [], addedLines: () => [], removedLines: () => [],
  });
  const r = await gate({
    git, baseSha: HEAD, headSha: HEAD, verification: true,
    unit: unit({ evidence: null }), checks: { setup: null, unit: 'acceptance' },
  });
  assert.equal(r.verdict, 'pass');
  assert.deepEqual(r.failures, []);
  assert.deepEqual(r.calls.map((c) => c.command), ['acceptance']);
  assert.equal(r.headSha, HEAD);
});

test('explicit verification refuses a different base instead of excusing changed source', async () => {
  await assert.rejects(gate({ verification: true, baseSha: BASE, headSha: HEAD }), /verification base must equal its immutable head/);
});

test('files outside writable paths pass with one outside-paths flag, listing at most 5', async () => {
  const files = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((n) => ({ status: 'A', path: `x/${n}` }));
  const r = await gate({ git: fakeGit({ changedFiles: () => [...files, { status: 'M', path: 'lib/ok.mjs' }] }) });
  assert.deepEqual([r.verdict, r.failures], ['pass', []]);
  assert.deepEqual(r.flags, [{ kind: 'outside-paths', path: 'x/a', detail: 'x/a, x/b, x/c, x/d, x/e +2 more' }]);
});

test('forbidden globs fail even inside writable paths', async () => {
  const r = await gate({
    unit: unit({ forbidden: ['lib/secret/**'] }),
    git: fakeGit({ changedFiles: () => [{ status: 'M', path: 'lib/secret/k.mjs' }, { status: 'M', path: 'lib/ok.mjs' }] }),
  });
  assert.deepEqual(r.failures, ['forbidden paths: lib/secret/k.mjs']);
  assert.deepEqual(r.flags, []);
});

test('a forbidden file outside the writable paths is a failure, not a flag; a rename counts both of its paths', async () => {
  const r = await gate({
    unit: unit({ forbidden: ['docs/**'] }),
    git: fakeGit({ changedFiles: () => [{ status: 'R', path: 'lib/new.mjs' }, { status: 'D', path: 'docs/old.md' }, { status: 'A', path: 'x/a' }] }),
  });
  assert.deepEqual(r.failures, ['forbidden paths: docs/old.md']);
  assert.deepEqual(r.flags.map((f) => [f.kind, f.detail]), [['outside-paths', 'x/a']]);
});

test('path failures skip the worktree and all commands but keep scan flags', async () => {
  const r = await gate({
    checks: { setup: 'setup', unit: 'chk' },
    git: fakeGit({
      changedFiles: () => [{ status: 'A', path: 'x/a' }],
      addedLines: () => [{ path: 'x/a', line: '// TODO' }],
    }),
    unit: unit({ forbidden: ['x/**'] }),
  });
  assert.equal(r.verdict, 'fail');
  assert.equal(r.calls.length, 0);
  assert.deepEqual(r.steps, []);
  assert.deepEqual(r.gitCalls.map((c) => c[0]), ['commitsAhead']);
  assert.match(r.failures[0], /^forbidden paths: x\/a$/);
  assert.deepEqual(r.flags.map((f) => f.kind), ['placeholder']);
});

test('scan flags (including weakened tests and evidence targets) never fail the gate', async () => {
  const r = await gate({
    unit: unit({ evidence: 'node --test test/a.mjs' }),
    git: fakeGit({
      changedFiles: () => [{ status: 'M', path: 'test/a.mjs' }],
      addedLines: () => [{ path: 'test/a.mjs', line: '// TODO' }],
      removedLines: () => [{ path: 'test/a.mjs', line: 'assert.ok(1)' }],
    }),
  });
  assert.equal(r.verdict, 'pass');
  assert.deepEqual(r.flags.map((f) => f.kind).sort(), ['evidence-target-changed', 'placeholder', 'test-weakened']);
});

test('setup failing twice stops before evidence, is marked as a setup failure, and still removes the worktree', async () => {
  const r = await gate({ checks: { setup: 'setup', unit: 'chk' }, script: { setup: [{ code: 5, output: 'x' }, { code: 5, output: 'npm ERR! network\n\u001b[31mETIMEDOUT\n' }] } });
  assert.equal(r.verdict, 'fail');
  assert.equal(r.setupFailed, true);
  assert.deepEqual(r.failures, ['setup failed (exit 5): [31mETIMEDOUT']); // the last line, control characters removed
  assert.deepEqual(r.calls.map((c) => c.command), ['setup', 'setup']);
  assert.equal(r.gitCalls.at(-1)[0], 'remove');
});

test('setup passing on retry adds a flaky flag and continues; other failures are not setup failures', async () => {
  const r = await gate({ checks: { setup: 'setup', unit: null }, script: { setup: [{ code: 1, output: '' }, { code: 0, output: '' }] } });
  assert.equal(r.verdict, 'pass');
  assert.equal(r.setupFailed, undefined);
  assert.deepEqual(r.flags, [{ kind: 'flaky', path: '', detail: 'setup passed on retry' }]);
  assert.deepEqual(r.calls.map((c) => c.command), ['setup', 'setup', 'ev']);
  const ev = await gate({ checks: { setup: 'setup', unit: null }, script: { ev: [{ code: 1, output: '' }] } });
  assert.deepEqual([ev.verdict, ev.setupFailed], ['fail', undefined]);
});

test('evidence passing on retry adds a flaky flag and continues', async () => {
  const r = await gate({
    checks: { setup: null, unit: 'chk' },
    script: { ev: [{ code: 1, output: '' }, { code: 0, output: '' }] },
  });
  assert.equal(r.verdict, 'pass');
  assert.deepEqual(r.flags, [{ kind: 'flaky', path: '', detail: 'evidence passed on retry' }]);
  assert.deepEqual(r.calls.map((c) => c.command), ['ev', 'ev', 'chk']);
});

test('evidence failing twice fails and skips later commands', async () => {
  const r = await gate({
    checks: { setup: null, unit: 'chk' },
    script: { ev: [{ code: 1, output: '' }, { code: 2, output: '' }] },
  });
  assert.equal(r.verdict, 'fail');
  assert.deepEqual(r.failures, ['evidence failed (exit 2)']);
  assert.deepEqual(r.calls.map((c) => c.command), ['ev', 'ev']);
});

test('evidence timeout fails without retry', async () => {
  const r = await gate({ script: { ev: [{ code: 1, output: '', timedOut: true }] } });
  assert.deepEqual(r.failures, ['evidence timed out']);
  assert.equal(r.calls.length, 1);
});

test('checks.unit follows the same retry rule', async () => {
  const r = await gate({
    unit: unit({ evidence: null }),
    checks: { setup: null, unit: 'chk' },
    script: { chk: [{ code: 1, output: '' }, { code: 3, output: '' }] },
  });
  assert.deepEqual(r.failures, ['checks failed (exit 3)']);
  const ok = await gate({
    unit: unit({ evidence: null }),
    checks: { setup: null, unit: 'chk' },
    script: { chk: [{ code: 1, output: '' }, { code: 0, output: '' }] },
  });
  assert.equal(ok.verdict, 'pass');
  assert.equal(ok.flags[0].kind, 'flaky');
});

test('no-evidence when nothing proves the unit; no worktree is made when nothing would run', async () => {
  const r = await gate({ unit: unit({ evidence: null }) });
  assert.equal(r.verdict, 'no-evidence');
  assert.deepEqual(r.gitCalls.map((c) => c[0]), ['commitsAhead']);
  const setupOnly = await gate({ unit: unit({ evidence: null }), checks: { setup: 'setup', unit: null } });
  assert.equal(setupOnly.verdict, 'no-evidence');
  const f = await gate({ unit: unit({ evidence: null }), git: fakeGit({ commitsAhead: () => 0 }) });
  assert.equal(f.verdict, 'fail');
});

test('the worktree is retained when a command throws, and the error surfaces', async () => {
  const git = fakeGit();
  const run = async () => { throw new Error('spawn exploded'); };
  await assert.rejects(gate({ git, run }), /spawn exploded/);
  assert.equal(git.calls.at(-1)[0], 'add');
});

test('a removal failure after the steps ran keeps the verdict and names what was left', async () => {
  const git = fakeGit({ tryRemoveWorktree: () => { throw new Error('cannot remove'); } });
  const r = await gate({ git });
  assert.equal(r.verdict, 'pass');
  assert.equal(r.cleanup, 'artifact retained: cannot remove');
});

test('steps record name, code, duration from the injected clock and a 15-line tail', async () => {
  let t = 1000;
  const now = () => { t += 50; return t; };
  const output = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n');
  const r = await gate({ now, script: { ev: [{ code: 0, output }] } });
  assert.equal(r.steps.length, 1);
  assert.equal(r.steps[0].name, 'evidence');
  assert.equal(r.steps[0].code, 0);
  assert.equal(r.steps[0].durationMs, 50);
  const tail = r.steps[0].tail.split('\n');
  assert.equal(tail.length, 15);
  assert.equal(tail.at(-1), 'line 30');
  assert.equal(tail[0], 'line 16');
});

test('timeoutMs is passed to run', async () => {
  const r = await gate({ timeoutMs: 1234 });
  assert.equal(r.calls[0].timeoutMs, 1234);
});

test('defaultRun merges output, caps it, reports exit code and timeout', async () => {
  const opts = { cwd: os.tmpdir(), timeoutMs: 10000 };
  const ok = await defaultRun('echo out; echo err 1>&2', opts);
  assert.equal(ok.code, 0);
  assert.match(ok.output, /out/);
  assert.match(ok.output, /err/);
  assert.equal((await defaultRun('exit 7', opts)).code, 7);
  const long = await defaultRun('i=0; while [ $i -lt 300 ]; do echo l$i; i=$((i+1)); done', opts);
  const lines = long.output.trim().split('\n');
  assert.equal(lines.length, 200);
  assert.equal(lines.at(-1), 'l299');
  const slow = await defaultRun('sleep 30', { ...opts, timeoutMs: 2000 });
  assert.equal(slow.timedOut, true);
  // env adds to the inherited environment
  const env = await defaultRun('echo "$ORQ_GATE:$HOME"', { ...opts, env: { ORQ_GATE: 'unit' } });
  assert.equal(env.output.trim(), `unit:${process.env.HOME}`);
  // orq's own variables are never inherited: a stale list must not reach a final gate
  const stale = ['ORQ_GATE', 'ORQ_BASE_SHA', 'ORQ_CHANGED_FILES', 'ORQ_DELETED_FILES', 'ORQ_UNIT_JOB'];
  for (const k of stale) process.env[k] = 'stale';
  try {
    const clean = await defaultRun('echo "$ORQ_GATE|$ORQ_BASE_SHA|$ORQ_CHANGED_FILES|$ORQ_DELETED_FILES|$ORQ_UNIT_JOB"', { ...opts, env: { ORQ_GATE: 'final' } });
    assert.equal(clean.output.trim(), 'final||||');
  } finally {
    for (const k of stale) delete process.env[k];
  }
});

test('runGate hands env to every step', async () => {
  const r = await gate({ checks: { setup: 'su', unit: 'cu' }, env: { ORQ_GATE: 'unit' } });
  assert.deepEqual(r.calls.map((c) => [c.command, c.env]), [['su', { ORQ_GATE: 'unit' }], ['ev', { ORQ_GATE: 'unit' }], ['cu', { ORQ_GATE: 'unit' }]]);
});

test('defaultRun with logFile appends the whole output there, past the 200 lines it returns', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orq-log-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const logFile = path.join(dir, 'out.log');
  await fs.writeFile(logFile, 'before\n');
  const r = await defaultRun('i=0; while [ $i -lt 300 ]; do echo l$i; i=$((i+1)); done; echo e 1>&2', { cwd: dir, timeoutMs: 10000, logFile });
  assert.equal(r.output.trim().split('\n').length, 200);
  const kept = (await fs.readFile(logFile, 'utf8')).trim().split('\n');
  assert.equal(kept[0], 'before');
  assert.equal(kept[1], 'l0');
  assert.ok(kept.includes('l299') && kept.includes('e'));
});

test('defaultRun: a log it cannot write never stops the step or leaves it running', async () => {
  const r = await defaultRun('echo hi; echo bye', { cwd: os.tmpdir(), timeoutMs: 10000, logFile: '/nonexistent-orq-dir/x.log' });
  assert.equal(r.code, 0);
  assert.match(r.output, /bye/);
});

test('runGate: an unwritable log still gives a verdict', async () => {
  const r = await gate({ logFile: '/nonexistent-orq-dir/x.log' });
  assert.equal(r.verdict, 'pass');
});

test('defaultRun stops logging past maxLogBytes and says so', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orq-log-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const logFile = path.join(dir, 'out.log');
  await defaultRun('i=0; while [ $i -lt 2000 ]; do echo line$i; i=$((i+1)); done', { cwd: dir, timeoutMs: 10000, logFile, maxLogBytes: 1000 });
  const kept = await fs.readFile(logFile, 'utf8');
  assert.ok(kept.length < 1200);
  assert.match(kept, /== log truncated/);
});

test('runGate passes logFile to every step and heads each step with its name', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orq-log-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const logFile = path.join(dir, 'out.log');
  const r = await gate({ logFile });
  assert.ok(r.calls.length > 0 && r.calls.every((c) => c.logFile === logFile));
  assert.match(await fs.readFile(logFile, 'utf8'), /^== evidence\n/m);
});

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};

test('defaultRun kills the whole process group on timeout', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orq-run-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const pidFile = path.join(dir, 'pid');
  const running = defaultRun(`sleep 30 & echo $! > ${pidFile}; wait`, { cwd: dir, timeoutMs: 2000 });
  let text = '';
  const until = Date.now() + 5000;
  while (text.trim() === '' && Date.now() < until) {
    text = await fs.readFile(pidFile, 'utf8').catch(() => '');
    if (text.trim() === '') await new Promise((res) => setTimeout(res, 20));
  }
  const r = await running;
  assert.equal(r.timedOut, true);
  const pid = Number(text.trim());
  assert.ok(pid > 0, 'pid file was never written');
  const deadline = Date.now() + 5000;
  while (alive(pid) && Date.now() < deadline) await new Promise((res) => setTimeout(res, 50));
  assert.equal(alive(pid), false);
});

test('defaultRun kills a background process left by a step that succeeded', { skip: process.platform === 'win32' }, async (t) => {
  const r = await defaultRun('sleep 30 >/dev/null 2>&1 & echo $!', { cwd: os.tmpdir(), timeoutMs: 10000 });
  const pid = Number(r.output.trim());
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } });
  assert.equal(r.code, 0);
  assert.ok(pid > 0, `no pid in output: ${r.output}`);
  const deadline = Date.now() + 1000; // reaping by init is not instant
  while (alive(pid) && Date.now() < deadline) await new Promise((res) => setTimeout(res, 20));
  assert.equal(alive(pid), false);
});

function sh(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

async function realWork(t, committed, untracked = {}, baseFiles = {}) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'orq-gate-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  await fs.mkdir(repo);
  sh(repo, 'init', '-b', 'main');
  sh(repo, 'config', 'user.name', 'Test User');
  sh(repo, 'config', 'user.email', 'test@example.invalid');
  await fs.writeFile(path.join(repo, 'README.md'), 'hi\n');
  for (const [name, body] of Object.entries(baseFiles)) await fs.writeFile(path.join(repo, name), body);
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-m', 'init');
  const baseSha = sh(repo, 'rev-parse', 'HEAD');
  const git = createGit({ exec: defaultExec });
  const wt = path.join(root, 'wt');
  git.ensureWorktree(repo, wt, 'unit-1', baseSha);
  const put = async (files) => {
    for (const [name, body] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(wt, name)), { recursive: true });
      await fs.writeFile(path.join(wt, name), body);
    }
  };
  await put(committed);
  sh(wt, 'add', '-A');
  sh(wt, 'commit', '-m', 'work');
  const headSha = sh(wt, 'rev-parse', 'HEAD');
  await put(untracked);
  await fs.mkdir(path.join(repo, '.orq', 'gate'), { recursive: true });
  return { git, repo, baseSha, headSha, workDir: path.join(repo, '.orq', 'gate', 'u1'), wt };
}

const real = (w, evidence, over = {}) => runGate({
  repo: w.repo, baseSha: w.baseSha, headSha: w.headSha, workDir: w.workDir, unit: unit({ evidence }),
  checks: { setup: null, unit: null }, git: w.git, run: defaultRun, ...over,
});

test('end to end: real commit with real evidence passes and the workDir is removed', async (t) => {
  const w = await realWork(t, { 'lib/a.mjs': 'export default 1;\n' });
  const r = await real(w, 'test -f lib/a.mjs && node -e "process.exit(0)"');
  assert.equal(r.verdict, 'pass');
  assert.equal(r.headSha, w.headSha);
  await assert.rejects(fs.stat(w.workDir));
});

test('end to end: a file that exists only uncommitted cannot satisfy the evidence', async (t) => {
  const w = await realWork(t, { 'lib/a.mjs': 'x\n' }, { 'lib/never-committed.txt': 'secret' });
  const r = await real(w, 'test -f lib/never-committed.txt');
  assert.equal(r.verdict, 'fail');
  assert.deepEqual(r.failures, ['evidence failed (exit 1)']);
  await assert.rejects(fs.stat(w.workDir));
});

test('end to end: a gitignored file cannot satisfy the evidence either', async (t) => {
  const w = await realWork(t, { 'lib/a.mjs': 'x\n', '.gitignore': 'lib/ignored.txt\n' }, { 'lib/ignored.txt': 'x' });
  const r = await real(w, 'test -f lib/ignored.txt');
  assert.equal(r.verdict, 'fail');
});

test('end to end: a change outside writable paths runs the evidence and passes with a flag', async (t) => {
  const w = await realWork(t, { 'lib/a.mjs': 'x\n', 'docs/n.md': 'y\n' });
  const r = await real(w, 'test -f docs/n.md');
  assert.deepEqual([r.verdict, r.failures], ['pass', []]);
  assert.deepEqual(r.flags.filter((f) => f.kind === 'outside-paths'), [{ kind: 'outside-paths', path: 'docs/n.md', detail: 'docs/n.md' }]);
});

const gitAt = (w, ...args) => sh(w.repo, ...args);

test('a registration left behind by a crashed gate (directory gone) does not block the next gate', async (t) => {
  const w = await realWork(t, { 'lib/a.mjs': 'x\n' });
  gitAt(w, 'worktree', 'add', '--detach', w.workDir, w.headSha);
  await fs.rm(w.workDir, { recursive: true, force: true });
  const r = await real(w, 'test -f lib/a.mjs');
  assert.equal(r.verdict, 'pass');
  await assert.rejects(fs.stat(w.workDir));
});

test('a registered worktree left behind by a crashed gate blocks replacement and preserves its source', async (t) => {
  const w = await realWork(t, { 'lib/a.mjs': 'x\n' });
  gitAt(w, 'worktree', 'add', '--detach', w.workDir, w.headSha);
  await fs.writeFile(path.join(w.workDir, 'stray.txt'), 'junk');
  await assert.rejects(real(w, 'test -f lib/a.mjs && test ! -f stray.txt'), /path already exists/);
  assert.equal(await fs.readFile(path.join(w.workDir, 'stray.txt'), 'utf8'), 'junk');
  assert.ok(w.git.listWorktrees(w.repo).some((v) => v.path === w.workDir));
});

test('an unrelated plain directory at workDir is refused and left alone', async (t) => {
  const w = await realWork(t, { 'lib/a.mjs': 'x\n' });
  await fs.mkdir(w.workDir, { recursive: true });
  await fs.writeFile(path.join(w.workDir, 'keep.txt'), 'mine');
  await assert.rejects(real(w, 'true'), /path already exists/);
  await fs.stat(path.join(w.workDir, 'keep.txt'));
});

test('a leftover gate directory is preserved and prevents another build', async (t) => {
  const w = await realWork(t, { 'lib/a.mjs': 'x\n' });
  const workDir = path.join(w.repo, '.orq', 'gate', 'u1');
  await fs.mkdir(path.join(workDir, 'node_modules', 'x'), { recursive: true });
  await fs.writeFile(path.join(workDir, 'node_modules', 'x', 'junk.js'), 'junk');
  await assert.rejects(real(w, 'test -f lib/a.mjs && test ! -d node_modules', { workDir }), /path already exists/);
  assert.equal(await fs.readFile(path.join(workDir, 'node_modules/x/junk.js'), 'utf8'), 'junk');
});

test('a leftover in .orq/gate/ owned by an orphaned step blocks another build', async (t) => {
  const w = await realWork(t, { 'lib/a.mjs': 'x\n' });
  const workDir = path.join(w.repo, '.orq', 'gate', 'u1');
  const locked = path.join(workDir, 'locked');
  await fs.mkdir(locked, { recursive: true });
  await fs.writeFile(path.join(locked, 'busy.txt'), 'in use');
  await fs.chmod(locked, 0o555); // its content cannot be removed
  try {
    await assert.rejects(real(w, 'test -f lib/a.mjs && test ! -d locked && pwd', { workDir }), /path already exists/);
    assert.equal(await fs.readFile(path.join(locked, 'busy.txt'), 'utf8'), 'in use');
    assert.deepEqual(await fs.readdir(path.dirname(workDir)), ['u1']);
  } finally {
    await fs.chmod(locked, 0o755); // or the temporary directory cannot be removed
  }
});

test('a checkout that cannot be removed loses no verdict and blocks another build', { skip: process.getuid?.() === 0 }, async (t) => {
  const w = await realWork(t, { 'lib/a.mjs': 'x\n' });
  const workDir = path.join(w.repo, '.orq', 'gate', 'u1');
  const locked = path.join(workDir, 'locked');
  try {
    const first = await real(w, 'mkdir locked && touch locked/busy.txt && chmod 555 locked', { workDir });
    assert.equal(first.verdict, 'pass', JSON.stringify(first));
    assert.match(first.cleanup, /dirty tracked, untracked or ignored/);
    await fs.stat(path.join(locked, 'busy.txt')); // still there, and still a registered worktree
    await assert.rejects(real(w, 'test -f lib/a.mjs && test ! -d locked && pwd', { workDir }), /previous allocation is unresolved/);
    await fs.stat(path.join(locked, 'busy.txt'));
  } finally {
    await fs.chmod(locked, 0o755).catch(() => {}); // or the temporary directory cannot be removed
  }
});

test('a leftover in .orq/gate/ that is a symlink to elsewhere is refused and its target left alone', async (t) => {
  const w = await realWork(t, { 'lib/a.mjs': 'x\n' });
  const elsewhere = path.join(path.dirname(w.repo), 'elsewhere');
  await fs.mkdir(elsewhere);
  await fs.writeFile(path.join(elsewhere, 'keep.txt'), 'mine');
  await fs.mkdir(path.join(w.repo, '.orq', 'gate'), { recursive: true });
  const workDir = path.join(w.repo, '.orq', 'gate', 'u1');
  await fs.symlink(elsewhere, workDir);
  await assert.rejects(real(w, 'true', { workDir }), /path already exists/);
  await fs.stat(path.join(elsewhere, 'keep.txt'));
});

async function plantHooks(repo, root) {
  await fs.writeFile(path.join(repo, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\ntouch "${root}/hook-marker"\n`, { mode: 0o755 });
  const fsm = path.join(root, 'fsm.sh');
  await fs.writeFile(fsm, `#!/bin/sh\ntouch "${root}/fsmonitor-marker"\nexit 0\n`, { mode: 0o755 });
  sh(repo, 'config', 'core.fsmonitor', fsm);
}

test('worker-planted hooks and fsmonitor never run during the gate', async (t) => {
  const w = await realWork(t, { 'lib/a.mjs': 'x\n' });
  const root = path.dirname(w.workDir);
  await plantHooks(w.repo, root);
  const r = await real(w, 'test -f lib/a.mjs');
  assert.equal(r.verdict, 'pass');
  await assert.rejects(fs.stat(path.join(root, 'hook-marker')));
  await assert.rejects(fs.stat(path.join(root, 'fsmonitor-marker')));
});

test('defaultRun sweeps children left behind by a command that exited', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orq-sweep-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const pidFile = path.join(dir, 'pid');
  const r = await defaultRun(`sleep 30 & echo $! > ${pidFile}; exit 0`, { cwd: dir, timeoutMs: 10000 });
  assert.equal(r.code, 0);
  assert.equal(r.timedOut, false);
  const pid = Number((await fs.readFile(pidFile, 'utf8')).trim());
  const deadline = Date.now() + 5000;
  while (alive(pid) && Date.now() < deadline) await new Promise((res) => setTimeout(res, 50));
  assert.equal(alive(pid), false);
});

test('a unit without a forbidden list is gated as if the list were empty', async () => {
  const { forbidden, ...bare } = unit();
  const r = await gate({ unit: bare });
  assert.equal(r.verdict, 'pass');
  const out = await gate({ unit: bare, git: fakeGit({ changedFiles: () => [{ status: 'A', path: 'x/a' }] }) });
  assert.deepEqual([out.verdict, out.flags.map((f) => f.kind)], ['pass', ['outside-paths']]);
});

test('a package manifest or lockfile outside the writable paths fails; inside them it passes', async () => {
  const files = [{ status: 'M', path: 'package.json' }, { status: 'M', path: 'apps/web/pnpm-lock.yaml' }, { status: 'A', path: 'x/a' }];
  const r = await gate({ git: fakeGit({ changedFiles: () => files }) });
  assert.deepEqual(r.failures, ['dependency files outside paths: package.json, apps/web/pnpm-lock.yaml']);
  assert.deepEqual(r.flags.map((f) => [f.kind, f.detail]), [['outside-paths', 'x/a']]);
  const own = await gate({ unit: unit({ paths: ['lib/**', 'package.json', 'apps/web/pnpm-lock.yaml'] }), git: fakeGit({ changedFiles: () => files.slice(0, 2) }) });
  assert.deepEqual([own.verdict, own.failures, own.flags], ['pass', [], []]);
});

test('S: the gate checkout links shared dependencies before its steps; removing it leaves them alone', async (t) => {
  const w = await realWork(t, { 'lib/a.mjs': 'x\n' }, {}, { 'package.json': '{}\n', 'bun.lock': 'lockfileVersion: 1\n', '.gitignore': 'node_modules/\n' });
  await fs.mkdir(path.join(w.repo, 'node_modules', 'x'), { recursive: true });
  await fs.writeFile(path.join(w.repo, 'node_modules', 'x', 'y.js'), '1\n');
  const evidence = 'test -f node_modules/x/y.js && test -z "$(git status --porcelain)"';
  const without = await real(w, evidence);
  assert.equal(without.verdict, 'fail');
  const r = await real(w, `test -L node_modules && ${evidence}`, { share: { paths: ['node_modules'], unit: null } });
  assert.equal(r.verdict, 'pass', JSON.stringify(r.failures));
  // with a setup step the checkout is left unlinked: an installer (npm ci) can empty a directory through a link
  const withSetup = await real(w, 'test ! -e node_modules', { checks: { setup: 'true', unit: null }, share: { paths: ['node_modules'], unit: null } });
  assert.equal(withSetup.verdict, 'pass', JSON.stringify(withSetup.failures));
  await fs.stat(path.join(w.repo, 'node_modules', 'x', 'y.js'));
  assert.equal(fsSync.existsSync(w.workDir), false);
});

test('S3: a pnpm project\'s gate checkout is never linked: pnpm in it cannot write links into the main node_modules', async (t) => {
  const w = await realWork(t, { 'lib/a.mjs': 'x\n' }, {}, { 'package.json': '{}\n', 'pnpm-lock.yaml': 'lockfileVersion: 1\n', '.gitignore': 'node_modules/\n' });
  await fs.mkdir(path.join(w.repo, 'node_modules', 'x'), { recursive: true });
  const r = await real(w, 'test ! -e node_modules', { share: { paths: ['node_modules'], unit: null } });
  assert.equal(r.verdict, 'pass', JSON.stringify(r.failures));
  assert.deepEqual(await fs.readdir(path.join(w.repo, 'node_modules')), ['x']);
});

test('S2: a linking error never kills the gate or leaves its checkout behind', async (t) => {
  const w = await realWork(t, { 'lib/a.mjs': 'x\n' }, {}, { 'package.json': '{}\n', 'bun.lock': 'lockfileVersion: 1\n' });
  await fs.mkdir(path.join(w.repo, 'node_modules'), { recursive: true });
  const git = { ...w.git, ignored: () => { throw new Error('git check-ignore failed (exit 128)'); } };
  const r = await real(w, 'test ! -e node_modules', { git, share: { paths: ['node_modules'], unit: null } });
  assert.equal(r.verdict, 'pass', JSON.stringify(r.failures));
  assert.equal(fsSync.existsSync(w.workDir), false);
});

test('install cache: a hit skips setup, a miss runs setup and publishes, a failed setup publishes nothing', async () => {
  const cache = (hit) => {
    const seen = [];
    return {
      seen, key: 'f'.repeat(64), restore: (dir) => { seen.push(['restore', dir]); return hit; }, publish: (dir) => { seen.push(['publish', dir]); return true; },
    };
  };
  const hit = cache(true);
  const a = await gate({ checks: { setup: 'pnpm install', unit: 'chk' }, depCache: hit });
  assert.equal(a.verdict, 'pass');
  assert.deepEqual(a.calls.map((c) => c.command), ['ev', 'chk']); // no install
  assert.deepEqual([a.steps[0].name, a.steps[0].cached, a.steps[0].tail], ['setup', true, `node_modules from the install cache (${'f'.repeat(12)})`]);
  assert.deepEqual(hit.seen, [['restore', a.workDir]]);
  const miss = cache(false);
  const b = await gate({ checks: { setup: 'pnpm install', unit: 'chk' }, depCache: miss });
  assert.deepEqual(b.calls.map((c) => c.command), ['pnpm install', 'ev', 'chk']);
  assert.deepEqual(miss.seen, [['restore', b.workDir], ['publish', b.workDir]]);
  const broken = cache(false);
  const c = await gate({ checks: { setup: 'pnpm install', unit: 'chk' }, depCache: broken, script: { 'pnpm install': [{ code: 1, output: 'ERR' }] } });
  assert.equal(c.setupFailed, true);
  assert.deepEqual(broken.seen, [['restore', c.workDir]]);
});

test('install store: a hit runs the setup\'s own lifecycle scripts; when they fail, the store copy goes and setup installs', async () => {
  const store = (replay) => {
    const seen = [];
    return {
      seen, key: 'e'.repeat(64), replay, afterChecks: true, restore: () => { seen.push('restore'); return true; }, discard: () => seen.push('discard'), publish: () => { seen.push('publish'); return true; },
    };
  };
  const ok = store('npm run --ignore-scripts postinstall');
  const a = await gate({ checks: { setup: 'npm ci', unit: 'chk' }, depCache: ok });
  assert.equal(a.verdict, 'pass');
  assert.deepEqual(a.calls.map((c) => c.command), ['npm run --ignore-scripts postinstall', 'ev', 'chk']);
  assert.deepEqual(a.steps.slice(0, 2).map((s) => [s.name, s.cached ?? false]), [['setup (scripts)', false], ['setup', true]]);
  assert.deepEqual(ok.seen, ['restore']);
  const bad = store('npm run --ignore-scripts postinstall');
  const b = await gate({ checks: { setup: 'npm ci', unit: 'chk' }, depCache: bad, script: { 'npm run --ignore-scripts postinstall': [{ code: 1, output: 'EACCES' }] } });
  assert.equal(b.verdict, 'pass');
  assert.deepEqual(b.calls.map((c) => c.command), ['npm run --ignore-scripts postinstall', 'npm ci', 'ev', 'chk']);
  assert.deepEqual(bad.seen, ['restore', 'discard', 'publish']); // published after its checks passed
  const failing = store(null);
  failing.restore = () => { failing.seen.push('restore'); return false; };
  const c = await gate({ checks: { setup: 'npm ci', unit: 'chk' }, depCache: failing, script: { chk: [{ code: 1, output: 'x' }, { code: 1, output: 'x' }] } });
  assert.equal(c.verdict, 'fail');
  assert.deepEqual(failing.seen, ['restore']); // a failing gate publishes nothing
});

test('defaultRun bounds newline-free tails and preserves the full log and exact exit', { timeout: 10000 }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orq-long-line-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const logFile = path.join(dir, 'output.log');
  const r = await defaultRun(`node -e 'for(let i=0;i<128;i++)process.stdout.write("x".repeat(8192));process.stdout.write("END");process.exitCode=7'`, {
    cwd: dir, timeoutMs: 5000, logFile,
  });
  assert.equal(r.code, 7);
  assert.equal(r.timedOut, false);
  assert.ok(Buffer.byteLength(r.output) <= 64 * 1024);
  assert.ok(r.output.endsWith('END'));
  const log = await fs.readFile(logFile);
  assert.equal(log.length, 1024 * 1024 + 3);
  assert.equal(log.subarray(-3).toString(), 'END');
});

test('runGate bounds serialized step tails even for an injected megabyte line', async () => {
  const r = await gate({ script: { ev: [{ code: 7, output: 'x'.repeat(1024 * 1024) }] }, retry: false });
  assert.equal(r.verdict, 'fail');
  assert.equal(r.steps[0].code, 7);
  assert.equal(r.steps[0].tailTruncated, true);
  assert.ok(Buffer.byteLength(r.steps[0].tail) <= 16 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(r)) < 20 * 1024);
});

test('runGate shares one byte log budget across setup, checks and their retries', { timeout: 10000 }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orq-log-budget-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const logFile = path.join(dir, 'output.log');
  const write = `node -e 'process.stdout.write("x".repeat(700))'`;
  const r = await gate({
    unit: unit({ evidence: null }), checks: { setup: write, unit: `${write}; exit 7` }, logFile, maxLogBytes: 1000,
    run: (command, opts) => defaultRun(command, { ...opts, cwd: dir }),
  });
  assert.equal(r.verdict, 'fail');
  assert.deepEqual(r.steps.map((s) => [s.name, s.code]), [['setup', 0], ['checks', 7], ['checks (retry)', 7]]);
  assert.equal(r.logIncomplete, true);
  const log = await fs.readFile(logFile, 'utf8');
  assert.equal(Buffer.byteLength(log), 1000 + Buffer.byteLength('\n== log truncated\n'));
  assert.equal(log.split('== log truncated').length - 1, 1);
  assert.ok(r.steps[2].tail.endsWith('x'));
});

test('runGate bounds multibyte tails without introducing split UTF-8 characters', async () => {
  const r = await gate({ script: { ev: [{ code: 7, output: '😀'.repeat(1024 * 1024) }] }, retry: false });
  assert.equal(r.verdict, 'fail');
  assert.ok(Buffer.byteLength(r.steps[0].tail) <= 16 * 1024);
  assert.ok(!r.steps[0].tail.includes('\uFFFD'));
});

test('timeout and unknown runner completion retain the checkout without attempting removal', async () => {
  for (const reply of [
    { code: 1, output: '', timedOut: true, completedNormally: false },
    { code: 0, output: '' },
  ]) {
    const git = fakeGit();
    const r = await gate({ git, run: async () => reply });
    assert.match(r.cleanup, /foreground command completion is unknown or abnormal/);
    assert.equal(git.calls.some(c => c[0] === 'remove'), false);
  }
});
