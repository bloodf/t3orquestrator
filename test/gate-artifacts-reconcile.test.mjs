import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  reserveGateArtifact, activateGateArtifact, acquireArtifactReader, readGateArtifact, reconcileGateArtifact,
} from '../lib/artifacts.mjs';
import { gateArtifacts, recoverDeadGate } from '../lib/commands/gate-artifacts.mjs';
import { createGit, defaultExec } from '../lib/git.mjs';
import { readLines } from '../lib/store.mjs';
import { gateFile, ledgerPath } from '../lib/paths.mjs';
import { identityOf, startKey } from '../lib/process-identity.mjs';

const moduleURL = new URL('../lib/artifacts.mjs', import.meta.url).href;
const GUARD = { running: false, result: null, error: 'orq: artifact retained: previous allocation is unresolved; reconcile before another gate' };
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();

function project(t, unit = 'unit') {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orq-reconcile-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  git(repo, 'init', '-q');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-qm', 'init');
  return { repo, dir: path.join(repo, '.orq', 'gate', unit), sha: git(repo, 'rev-parse', 'HEAD') };
}

// A gate process that allocated, checked out, took a reader and was killed: its owner and reader are dead.
// retained: it finished its checks, released its reader and retained the checkout before it was killed.
function killedGate(t, { unit = 'unit', retained = false } = {}) {
  const p = project(t, unit);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { reserveGateArtifact, activateGateArtifact, acquireArtifactReader, releaseArtifactReader, retainGateArtifact } from ${JSON.stringify(moduleURL)};
    import { execFileSync } from 'node:child_process';
    const [repo, dir, sha] = ${JSON.stringify([p.repo, p.dir, p.sha])};
    const { id } = reserveGateArtifact(repo, dir, sha);
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '--detach', dir, sha]);
    activateGateArtifact(repo, dir, id);
    const reader = acquireArtifactReader(repo, dir, id);
    if (${retained}) { releaseArtifactReader(repo, dir, id, reader); retainGateArtifact(repo, dir, id); }
    process.kill(process.pid, 'SIGKILL');
  `], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  fs.writeFileSync(path.join(p.dir, 'dirty.txt'), 'kept\n'); // uncommitted data must survive
  return { ...p, pid: child.pid };
}

// A live allocation owned by this test process.
function liveGate(t) {
  const p = project(t);
  const { id } = reserveGateArtifact(p.repo, p.dir, p.sha);
  git(p.repo, 'worktree', 'add', '-q', '--detach', p.dir, p.sha);
  activateGateArtifact(p.repo, p.dir, id);
  acquireArtifactReader(p.repo, p.dir, id);
  return { ...p, id };
}

const slotOf = (p) => path.join(p.repo, '.orq', 'artifacts', fs.readdirSync(path.join(p.repo, '.orq', 'artifacts'))[0]);
function cli(p, args, deps = {}) {
  let out = '';
  const ctx = { cwd: p.repo, env: {}, deps, stdout: { write: (s) => { out += s; } }, stderr: { write: () => {} } };
  return gateArtifacts(args, ctx).then((code) => ({ code, out: JSON.parse(out) }));
}

test('dead owner and readers: reconciled with evidence, preserved, and the next gate may allocate', async (t) => {
  const p = killedGate(t);
  assert.throws(() => reserveGateArtifact(p.repo, p.dir, p.sha), /previous allocation is unresolved/);
  const before = await cli(p, ['preserve', 'unit']);
  assert.equal(before.code, 4);
  assert.match(before.out.error, /retained identity required/);

  const reconciled = await cli(p, ['reconcile', 'unit']);
  assert.equal(reconciled.code, 0, JSON.stringify(reconciled.out));
  const { identity, state } = readGateArtifact(p.repo, p.dir);
  assert.equal(state.phase, 'retained');
  assert.ok(Object.values(state.readers).every((r) => r.phase === 'released' && r.releasedBy === 'reconcile'));
  const evidence = JSON.parse(fs.readFileSync(path.join(slotOf(p), `${identity.id}.reconciled.json`), 'utf8'));
  assert.deepEqual(evidence.proofs.map((x) => [x.role, x.owner.pid, x.proof]), [['allocation owner', p.pid, 'pid absent'], ['reader', p.pid, 'pid absent']]);
  assert.equal(evidence.by.pid, process.pid);
  const events = (await readLines(ledgerPath(p.repo))).filter((e) => e.type === 'gate-artifact-reconciled');
  assert.equal(events.length, 1);
  assert.equal(events[0].artifactId, identity.id);
  assert.deepEqual(events[0].proofs.map((x) => x.proof), ['pid absent', 'pid absent']);
  assert.match((await cli(p, ['reconcile', 'unit'])).out.error, /already reconciled/);

  const preserved = await cli(p, ['preserve', 'unit']);
  assert.equal(preserved.code, 0, JSON.stringify(preserved.out));
  assert.equal(fs.readFileSync(path.join(preserved.out.path, 'dirty.txt'), 'utf8'), 'kept\n');
  assert.equal(fs.existsSync(p.dir), false);
  const gitOps = createGit({ exec: defaultExec });
  const next = reserveGateArtifact(p.repo, p.dir, p.sha, { registrationGone: () => !gitOps.listWorktrees(p.repo).some((w) => w.path === p.dir) });
  assert.notEqual(next.id, identity.id);
});

test('a live owner is refused and nothing changes', async (t) => {
  const p = liveGate(t);
  const before = readGateArtifact(p.repo, p.dir);
  const result = await cli(p, ['reconcile', 'unit']);
  assert.equal(result.code, 4);
  assert.match(result.out.error, new RegExp(`allocation owner pid ${process.pid} .* alive or not provably dead`));
  assert.deepEqual(readGateArtifact(p.repo, p.dir), before);
  // a dead owner does not excuse a reader that is still alive
  const k = killedGate(t);
  acquireArtifactReader(k.repo, k.dir, readGateArtifact(k.repo, k.dir).identity.id);
  const reader = reconcileGateArtifact(k.repo, k.dir, { timeoutMs: 1 });
  assert.match(reader.error, new RegExp(`reader pid ${process.pid} .* alive or not provably dead`));
  assert.equal(readGateArtifact(k.repo, k.dir).state.phase, 'active');
});

test('a live owner in another time zone and locale is still the same process', async (t) => {
  const p = project(t);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { reserveGateArtifact, activateGateArtifact, acquireArtifactReader } from ${JSON.stringify(moduleURL)};
    import { execFileSync } from 'node:child_process';
    const [repo, dir, sha] = ${JSON.stringify([p.repo, p.dir, p.sha])};
    const { id } = reserveGateArtifact(repo, dir, sha);
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '--detach', dir, sha]);
    activateGateArtifact(repo, dir, id);
    acquireArtifactReader(repo, dir, id);
    console.log('ready');
    setInterval(() => {}, 1000);
  `], { env: { ...process.env, TZ: 'Pacific/Kiritimati', LANG: 'de_DE.UTF-8', LC_ALL: 'de_DE.UTF-8' }, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill('SIGKILL'));
  await new Promise((resolve, reject) => { child.stdout.on('data', resolve); child.on('exit', reject); });
  const live = reconcileGateArtifact(p.repo, p.dir, { timeoutMs: 1 });
  assert.match(live.error, new RegExp(`allocation owner pid ${child.pid} .* alive or not provably dead`));
  child.kill('SIGKILL');
  await new Promise((resolve) => { child.on('exit', resolve); });
  const dead = reconcileGateArtifact(p.repo, p.dir, { timeoutMs: 1 });
  assert.equal(dead.reconciled, true, dead.error);
});

test('a reused pid with a different start identity counts as dead; an unreadable one does not', (t) => {
  const p = liveGate(t);
  const unknown = reconcileGateArtifact(p.repo, p.dir, { timeoutMs: 1, alive: () => true, startKey: () => null });
  assert.match(unknown.error, /not provably dead/);
  const r = reconcileGateArtifact(p.repo, p.dir, { timeoutMs: 1, alive: () => true, startKey: (pid) => startKey(pid).replace(/\d+$/, '1') });
  assert.equal(r.reconciled, true, r.error);
  assert.deepEqual(r.evidence.proofs.map((x) => x.proof), ['pid reused: start time differs', 'pid reused: start time differs']);
  assert.equal(readGateArtifact(p.repo, p.dir).state.phase, 'retained');
});

test('a process still using the checkout keeps it, even when every owner is dead', (t) => {
  const p = killedGate(t);
  assert.match(reconcileGateArtifact(p.repo, p.dir, { timeoutMs: 1, processesUsing: () => [4242] }).error, /live processes use the checkout: 4242/);
  assert.match(reconcileGateArtifact(p.repo, p.dir, { timeoutMs: 1, processesUsing: () => null }).error, /cannot be listed/);
  assert.equal(readGateArtifact(p.repo, p.dir).state.phase, 'active');
});

test('a stale lock: an owned one is reclaimed only from a dead creator; a legacy one only by age', (t) => {
  const p = killedGate(t);
  const lock = path.join(slotOf(p), 'lock');
  // created by a live process (this one, same start identity): refused
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ ...readGateArtifact(p.repo, p.dir).identity.owner, pid: process.pid, ...identityOf(process.pid) }));
  assert.match(reconcileGateArtifact(p.repo, p.dir, { timeoutMs: 1000 }).error, /lock holder pid .* alive or not provably dead/);
  fs.rmSync(lock, { recursive: true });

  // legacy (no owner record): too young, then reclaimable; a live user of the checkout refuses before that
  fs.mkdirSync(lock);
  const at = (ms, users = []) => reconcileGateArtifact(p.repo, p.dir, { timeoutMs: 1000, now: Date.now() + ms, processesUsing: () => users });
  assert.match(at(0).error, /not older than twice the gate timeout/);
  assert.match(at(5000, [4242]).error, /live processes use the checkout: 4242/);
  assert.ok(fs.existsSync(lock));
  const r = at(5000);
  assert.equal(r.reconciled, true, r.error);
  assert.equal(r.evidence.lock.legacy, true);
  assert.equal(fs.existsSync(lock), false);
});

test('a lock left by a dead creator is reclaimed with its proof recorded', (t) => {
  const p = killedGate(t);
  const lock = path.join(slotOf(p), 'lock');
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify(readGateArtifact(p.repo, p.dir).identity.owner));
  const r = reconcileGateArtifact(p.repo, p.dir, { timeoutMs: 1000 });
  assert.equal(r.reconciled, true, r.error);
  assert.equal(r.evidence.lock.proof, 'pid absent');
});

test('interrupted lifecycles: a gone checkout is disposed, an interrupted move is completed, the rest is refused', async (t) => {
  const registered = (p) => (repo) => createGit({ exec: defaultExec }).listWorktrees(p.repo).some((w) => w.path === repo);
  // killed while allocating, before Git created the checkout
  const a = project(t);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { reserveGateArtifact } from ${JSON.stringify(moduleURL)};
    reserveGateArtifact(...${JSON.stringify([a.repo, a.dir, a.sha])});
    process.kill(process.pid, 'SIGKILL');
  `]);
  assert.equal(child.signal, 'SIGKILL');
  assert.match(reconcileGateArtifact(a.repo, a.dir, { timeoutMs: 1 }).error, /Git registration cannot be checked/);
  const gone = reconcileGateArtifact(a.repo, a.dir, { timeoutMs: 1, registered: registered(a) });
  assert.equal(gone.evidence?.resolution, 'disposed', gone.error);
  assert.ok(reserveGateArtifact(a.repo, a.dir, a.sha, { registrationGone: () => true }).id);

  // killed while allocating, after Git created the checkout: no recorded directory identity
  const b = killedGate(t);
  const state = path.join(slotOf(b), 'state.json');
  const s = JSON.parse(fs.readFileSync(state, 'utf8'));
  fs.writeFileSync(state, JSON.stringify({ ...s, phase: 'allocating', directory: undefined }));
  assert.match(reconcileGateArtifact(b.repo, b.dir, { timeoutMs: 1, registered: registered(b) }).error, /allocating with its checkout still present .* recover by hand/);
  fs.writeFileSync(state, JSON.stringify({ ...s, phase: 'disposing' }));
  assert.match(reconcileGateArtifact(b.repo, b.dir, { timeoutMs: 1, registered: registered(b) }).error, /disposing with its checkout still present/);

  // killed while preserving, after the move
  const c = killedGate(t);
  const cstate = path.join(slotOf(c), 'state.json');
  const target = path.join(c.repo, '.orq', 'preserved-gates', JSON.parse(fs.readFileSync(cstate, 'utf8')).id);
  fs.mkdirSync(path.dirname(target));
  fs.writeFileSync(cstate, JSON.stringify({ ...JSON.parse(fs.readFileSync(cstate, 'utf8')), phase: 'preserving', preservedPath: target }));
  git(c.repo, 'worktree', 'move', c.dir, target);
  const moved = reconcileGateArtifact(c.repo, c.dir, { timeoutMs: 1, registered: registered(c) });
  assert.equal(moved.evidence?.resolution, 'preserved', moved.error);
  assert.equal(fs.readFileSync(path.join(target, 'dirty.txt'), 'utf8'), 'kept\n');
  assert.ok(reserveGateArtifact(c.repo, c.dir, c.sha, { registrationGone: () => true }).id);
});

test('the poll recovers a gate stopped by the guard, keeps it recovered until a later gate fails', async (t) => {
  const p = killedGate(t);
  const fx = { cwd: p.repo, git: createGit({ exec: defaultExec }) };
  const log = gateFile(p.repo, 'unit', 1, 'log');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(log, `${GUARD.error}\n`);
  fs.utimesSync(log, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  const notes = [];
  assert.equal((await recoverDeadGate(fx, 'unit', 1, { running: true, result: null }, notes)).recovered, undefined);
  assert.equal((await recoverDeadGate(fx, 'unit', 1, GUARD, notes)).recovered, true);
  assert.match(notes[0], /proven dead; checkout preserved at \.orq\/preserved-gates\//);
  assert.equal(readGateArtifact(p.repo, p.dir).state.phase, 'preserved');
  // the restart was held back: the next polls still see a recovered gate, without another note
  assert.equal((await recoverDeadGate(fx, 'unit', 1, GUARD, notes)).recovered, true);
  fs.rmSync(log); // a budget skip removed the log
  assert.equal((await recoverDeadGate(fx, 'unit', 1, { running: false, result: null }, notes)).recovered, true);
  assert.equal(notes.length, 1);
  // a gate that ran after the recovery and failed again counts normally
  fs.writeFileSync(log, `${GUARD.error}\n`);
  fs.utimesSync(log, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
  assert.equal((await recoverDeadGate(fx, 'unit', 1, GUARD, notes)).recovered, undefined);
});

test('the poll does not preserve a reconciled checkout that a live process still uses', async (t) => {
  const p = killedGate(t);
  assert.equal((await cli(p, ['reconcile', 'unit'])).code, 0);
  const notes = [];
  const fx = { cwd: p.repo, git: createGit({ exec: defaultExec }), reconcileDeps: { processesUsing: () => [4242] } };
  assert.equal((await recoverDeadGate(fx, 'unit', 1, GUARD, notes)).recovered, undefined);
  assert.match(notes[0], /live processes use the checkout: 4242/);
  assert.equal(readGateArtifact(p.repo, p.dir).state.phase, 'retained');
});

test('the poll goes straight to preserve after a manual reconcile', async (t) => {
  const p = killedGate(t);
  assert.equal((await cli(p, ['reconcile', 'unit'])).code, 0);
  const notes = [];
  const g = await recoverDeadGate({ cwd: p.repo, git: createGit({ exec: defaultExec }) }, 'unit', 1, GUARD, notes);
  assert.equal(g.recovered, true, notes.join('\n'));
  assert.equal((await readLines(ledgerPath(p.repo))).filter((e) => e.type === 'gate-artifact-reconciled').length, 1);
});

test('automatic reconcile makes at most three spaced attempts per allocation', async (t) => {
  const q = liveGate(t);
  const notes = [];
  const start = Date.now();
  const poll = (ms) => recoverDeadGate({ cwd: q.repo, git: createGit({ exec: defaultExec }), reconcileDeps: { now: start + ms } }, 'unit', 1, GUARD, notes);
  // deferred (neither started nor judged by the tick) while a later attempt remains
  const deferred = [];
  for (const ms of [0, 1000, 60_000, 61_000, 180_000, 10 * 60_000, 60 * 60_000]) {
    const g = await poll(ms);
    assert.equal(g.recovered, undefined);
    deferred.push(g.deferred === true);
  }
  assert.deepEqual(deferred, [true, true, true, true, false, false, false]);
  assert.equal(notes.length, 3, notes.join('\n'));
  assert.ok(notes.every((n) => /automatic reconcile refused: .*alive or not provably dead/.test(n)));
  assert.equal(readGateArtifact(q.repo, q.dir).state.phase, 'active');
});

test('the final integration gate: a retained allocation of a dead gate is reconciled, preserved and recovered', async (t) => {
  // by hand
  const m = killedGate(t, { unit: 'integration', retained: true });
  assert.equal(readGateArtifact(m.repo, m.dir).state.phase, 'retained');
  const reconciled = await cli(m, ['reconcile', 'integration']);
  assert.equal(reconciled.code, 0, JSON.stringify(reconciled.out));
  assert.deepEqual(reconciled.out.evidence.proofs.map((x) => x.role), ['allocation owner']);
  const preserved = await cli(m, ['preserve', 'integration']);
  assert.equal(preserved.code, 0, JSON.stringify(preserved.out));
  assert.ok(reserveGateArtifact(m.repo, m.dir, m.sha, { registrationGone: () => true }).id);

  // by the poll: the final gate's log carries the guard, the allocation is retained
  const p = killedGate(t, { unit: 'integration', retained: true });
  const log = gateFile(p.repo, 'integration', 1, 'log');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(log, `${GUARD.error}\n`);
  fs.utimesSync(log, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
  const notes = [];
  const g = await recoverDeadGate({ cwd: p.repo, git: createGit({ exec: defaultExec }) }, 'integration', 1, GUARD, notes);
  assert.equal(g.recovered, true, notes.join('\n'));
  assert.match(notes[0], /^gate integration: owner and readers proven dead; checkout preserved at/);
  assert.equal(readGateArtifact(p.repo, p.dir).state.phase, 'preserved');
  assert.ok(reserveGateArtifact(p.repo, p.dir, p.sha, { registrationGone: () => true }).id);
});
