import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  reserveGateArtifact, activateGateArtifact, acquireArtifactReader, readGateArtifact, reconcileGateArtifact,
} from '../lib/artifacts.mjs';
import { gateArtifacts, recoverDeadGate } from '../lib/commands/gate-artifacts.mjs';
import { createGit, defaultExec } from '../lib/git.mjs';
import { readLines } from '../lib/store.mjs';
import { ledgerPath } from '../lib/paths.mjs';

const moduleURL = new URL('../lib/artifacts.mjs', import.meta.url).href;
const GUARD = { running: false, result: null, error: 'orq: artifact retained: previous allocation is unresolved; reconcile before another gate' };
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();

function project(t) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orq-reconcile-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  git(repo, 'init', '-q');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-qm', 'init');
  return { repo, dir: path.join(repo, '.orq', 'gate', 'unit'), sha: git(repo, 'rev-parse', 'HEAD') };
}

// A gate process that allocated, checked out, took a reader and was killed: its owner and reader are dead.
function killedGate(t) {
  const p = project(t);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { reserveGateArtifact, activateGateArtifact, acquireArtifactReader } from ${JSON.stringify(moduleURL)};
    import { execFileSync } from 'node:child_process';
    const [repo, dir, sha] = ${JSON.stringify([p.repo, p.dir, p.sha])};
    const { id } = reserveGateArtifact(repo, dir, sha);
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '--detach', dir, sha]);
    activateGateArtifact(repo, dir, id);
    acquireArtifactReader(repo, dir, id);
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

test('a reused pid with a different start time counts as dead; an unreadable start time does not', (t) => {
  const p = liveGate(t);
  const unknown = reconcileGateArtifact(p.repo, p.dir, { timeoutMs: 1, alive: () => true, procStart: () => null, boot: null });
  assert.match(unknown.error, /not provably dead/);
  const r = reconcileGateArtifact(p.repo, p.dir, { timeoutMs: 1, alive: () => true, procStart: () => 'Mon Jan  1 00:00:00 2001', boot: null });
  assert.equal(r.reconciled, true, r.error);
  assert.deepEqual(r.evidence.proofs.map((x) => x.proof), ['pid reused: start time differs', 'pid reused: start time differs']);
  assert.equal(readGateArtifact(p.repo, p.dir).state.phase, 'retained');
});

test('a stale lock: an owned one is reclaimed only from a dead creator; a legacy one by age and no live user', (t) => {
  const p = killedGate(t);
  const lock = path.join(slotOf(p), 'lock');
  // created by a live process (this one, same start time): refused
  const holder = { ...readGateArtifact(p.repo, p.dir).identity.owner, pid: process.pid };
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify(holder));
  const live = reconcileGateArtifact(p.repo, p.dir, { timeoutMs: 1000, procStart: (pid) => (pid === process.pid ? holder.start : null) });
  assert.match(live.error, /lock holder pid .* alive or not provably dead/);
  fs.rmSync(lock, { recursive: true });

  // legacy (no owner record): too young, then a live user, then reclaimable
  fs.mkdirSync(lock);
  const using = [];
  const at = (ms) => reconcileGateArtifact(p.repo, p.dir, { timeoutMs: 1000, now: Date.now() + ms, processesUsing: () => using });
  assert.match(at(0).error, /not older than twice the gate timeout/);
  using.push(4242);
  assert.match(at(5000).error, /live processes use the checkout: 4242/);
  assert.ok(fs.existsSync(lock));
  using.pop();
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

test('the poll recovers a gate stopped by the guard at most once per allocation', async (t) => {
  const p = killedGate(t);
  const fx = { cwd: p.repo, git: createGit({ exec: defaultExec }) };
  const notes = [];
  assert.equal(await recoverDeadGate(fx, 'unit', { running: true, result: null }, notes).then((g) => g.recovered), undefined);
  const first = await recoverDeadGate(fx, 'unit', GUARD, notes);
  assert.equal(first.recovered, true);
  assert.match(notes[0], /proven dead; checkout preserved at \.orq\/preserved-gates\//);
  assert.equal(readGateArtifact(p.repo, p.dir).state.phase, 'preserved');
  const again = await recoverDeadGate(fx, 'unit', GUARD, notes);
  assert.equal(again.recovered, undefined);
  assert.equal(notes.length, 1);

  // refused once (live owner), then never tried again for that allocation
  const q = liveGate(t);
  const qfx = { cwd: q.repo, git: createGit({ exec: defaultExec }) };
  const qnotes = [];
  assert.equal((await recoverDeadGate(qfx, 'unit', GUARD, qnotes)).recovered, undefined);
  assert.match(qnotes[0], /automatic reconcile refused: .*alive or not provably dead/);
  const dead = { ...qfx, isAlive: () => false };
  assert.equal((await recoverDeadGate(dead, 'unit', GUARD, qnotes)).recovered, undefined);
  assert.equal(qnotes.length, 1);
  assert.equal(readGateArtifact(q.repo, q.dir).state.phase, 'active');
});
