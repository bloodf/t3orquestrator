import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { cleanAll } from '../lib/cleanup.mjs';
import { sweepIfDue, SWEEP_MINUTES } from '../lib/sweep.mjs';
import { writeLease } from '../lib/leases.mjs';
import { readState } from '../lib/ledger.mjs';
import { run } from '../lib/cli.mjs';
import { registerProject } from '../lib/claims.mjs';
import { makeProject, unitSpec, sh } from './support/project.mjs';

import {
  NOW, exists, fxOf, orqDir, plan, launch, merged, writeLedger, ledger, worktreeOn, hasBranch, listed,
} from './support/cleanup.mjs';

test('cleanup removes worktrees whose only ignored content is dependencies or framework caches, never a link target', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  await fs.appendFile(path.join(p.repo, '.git', 'info', 'exclude'), '/node_modules\n.next/\n');
  const dir = worktreeOn(p, 'a1', 'orq/p/a-a1');
  await fs.mkdir(path.join(dir, '.next'));
  await fs.writeFile(path.join(dir, '.next', 'out.js'), 'x'.repeat(50_000));
  const shared = path.join(p.root, 'shared-node_modules');
  await fs.mkdir(shared);
  await fs.writeFile(path.join(shared, 'dep.js'), 'dep');
  await fs.symlink(shared, path.join(dir, 'node_modules'));
  await ledger(p, [launch('a', 'orq/p/a-a1'), ...merged('a')]);
  const r = await cleanAll(fxOf(p), { force: true });
  assert.deepEqual(r.kept, []);
  assert.equal(await exists(dir), false);
  assert.equal(await fs.readFile(path.join(shared, 'dep.js'), 'utf8'), 'dep'); // the link went, its target stays
  assert.ok(hasBranch(p, 'orq/p/a-a1'));
});

test('cleanup keeps ignored content whose disposability is unproven', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  await fs.appendFile(path.join(p.repo, '.git', 'info', 'exclude'), '.env\n/node_modules\n');
  const dir = worktreeOn(p, 'a1', 'orq/p/a-a1');
  await fs.mkdir(path.join(dir, 'node_modules'));
  await fs.writeFile(path.join(dir, '.env'), 'SECRET=1\n');
  await ledger(p, [launch('a', 'orq/p/a-a1'), ...merged('a')]);
  for (const force of [false, true]) {
    const r = await cleanAll(fxOf(p), { force });
    assert.deepEqual(r.removed, []);
    assert.match(r.kept[0].why, /ignored content \(\.env\) .*disposability is unproven/);
    assert.equal(await fs.readFile(path.join(dir, '.env'), 'utf8'), 'SECRET=1\n');
  }
  assert.equal(await exists(orqDir(p, 'salvage')), false);
});

test('cleanup keeps generic output directories that may hold hand-written files', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  await fs.appendFile(path.join(p.repo, '.git', 'info', 'exclude'), 'build/\ndist/\n');
  const dir = worktreeOn(p, 'a1', 'orq/p/a-a1');
  await fs.mkdir(path.join(dir, 'src', 'build'), { recursive: true });
  await fs.writeFile(path.join(dir, 'src', 'build', 'notes.md'), 'hand written\n');
  await ledger(p, [launch('a', 'orq/p/a-a1'), ...merged('a')]);
  const r = await cleanAll(fxOf(p), { force: true });
  assert.deepEqual(r.removed, []);
  assert.match(r.kept[0].why, /ignored content \(src\/(build\/)?\) .*disposability is unproven/);
  assert.equal(await fs.readFile(path.join(dir, 'src', 'build', 'notes.md'), 'utf8'), 'hand written\n');
});

test('cleanup keeps an ignored regular file that only carries a cache directory name', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  await fs.appendFile(path.join(p.repo, '.git', 'info', 'exclude'), 'node_modules\n.next\n');
  const dir = worktreeOn(p, 'a1', 'orq/p/a-a1');
  await fs.writeFile(path.join(dir, '.next'), 'hand written\n');
  await ledger(p, [launch('a', 'orq/p/a-a1'), ...merged('a')]);
  const r = await cleanAll(fxOf(p), { force: true });
  assert.deepEqual(r.removed, []);
  assert.match(r.kept[0].why, /ignored content \(\.next\) .*disposability is unproven/);
  assert.equal(await fs.readFile(path.join(dir, '.next'), 'utf8'), 'hand written\n');
});

test('cleanup: uncommitted tracked changes and untracked source are saved as a patch that applies, then the worktree goes', async (t) => {
  const p = await makeProject(t, [unitSpec('c')]);
  const dir = worktreeOn(p, 'c1', 'orq/p/c-a1');
  await fs.writeFile(path.join(dir, 'shared.txt'), 'changed\n');
  await fs.mkdir(path.join(dir, 'src'));
  await fs.writeFile(path.join(dir, 'src', 'new.ts'), 'export const x = 1;\n');
  await ledger(p, [launch('c', 'orq/p/c-a1'), ...merged('c')]);
  const r = await cleanAll(fxOf(p), { force: true });
  assert.equal(r.removed.length, 1);
  const { patch } = r.removed[0];
  assert.equal(patch, path.join('.orq', 'salvage', `c-a1-${NOW}.patch`));
  assert.equal(await exists(dir), false);
  assert.ok(hasBranch(p, 'orq/p/c-a1'));
  const text = await fs.readFile(path.join(p.repo, patch), 'utf8');
  assert.match(text, /^# orq salvage of orq\/p\/c-a1/);
  const check = path.join(p.root, 'check');
  sh(p.repo, 'worktree', 'add', '-q', check, 'orq/p/c-a1');
  sh(check, 'apply', path.join(p.repo, patch));
  assert.equal(await fs.readFile(path.join(check, 'shared.txt'), 'utf8'), 'changed\n');
  assert.equal(await fs.readFile(path.join(check, 'src', 'new.ts'), 'utf8'), 'export const x = 1;\n');
});

test('cleanup keeps: a leased thread, a running unit, an unknown launch of the running plan, a locked worktree, the integration worktree', async (t) => {
  const p = await makeProject(t, [unitSpec('a'), unitSpec('b'), unitSpec('d')]);
  const leased = worktreeOn(p, 'd1', 'orq/p/d-a1');
  const running = worktreeOn(p, 'b1', 'orq/p/b-a1');
  const unknown = worktreeOn(p, 'x1', 'orq/p/new-a1'); // T3 made it; the launch is not recorded yet
  const locked = worktreeOn(p, 'a1', 'orq/p/a-a1');
  sh(p.repo, 'worktree', 'lock', locked);
  const integration = orqDir(p, 'integration');
  sh(p.repo, 'worktree', 'add', '-q', '-b', 'orq/p/integration', integration, p.baseSha);
  await fs.writeFile(path.join(integration, 'wip.txt'), 'x\n');
  await ledger(p, [launch('a', 'orq/p/a-a1'), ...merged('a'), launch('b', 'orq/p/b-a1'), launch('d', 'orq/p/d-a1'), ...merged('d')]);
  await writeLease(path.join(p.home, 'leases'), {
    threadId: 't-d-a1', project: p.repo, unit: 'd', instance: 'pa', model: 'm2', startedAt: 1, heartbeatAt: 1, blocked: false, abandoned: true,
  });
  const r = await cleanAll(fxOf(p));
  assert.deepEqual(r.removed, []);
  for (const d of [leased, running, unknown, locked, integration]) assert.equal(await exists(d), true, d);
});

test('cleanup removes worktrees of archived plans, finished reviews and decisions; keeps running ones and a plan no ledger names', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  const archived = worktreeOn(p, 'old', 'orq/old/x-a1');
  const earlier = worktreeOn(p, 'p0', 'orq/p0/review-1'); // a plan this project has no record of: not this project's
  const reviewDone = worktreeOn(p, 'r1', 'orq/p/review-1');
  const reviewRunning = worktreeOn(p, 'r2', 'orq/p/review-2');
  const askDone = worktreeOn(p, 'k1', 'orq/ask-1-abc');
  const askRunning = worktreeOn(p, 'k2', 'orq/p/ask-2');
  await fs.writeFile(path.join(archived, 'leftover.txt'), 'kept work\n');
  await fs.mkdir(orqDir(p, 'archive', 'old'), { recursive: true });
  await writeLedger(orqDir(p, 'archive', 'old', 'ledger.jsonl'), [plan(p, 'old'), launch('x', 'orq/old/x-a1')]);
  await ledger(p, []);
  await fs.writeFile(orqDir(p, 'reviews.json'), JSON.stringify({ reviews: [{ n: 1, threadId: 'r1', status: 'done' }, { n: 2, threadId: 'r2', status: 'running' }] }));
  await fs.writeFile(orqDir(p, 'asks.json'), JSON.stringify({ asks: [{ n: 1, threadId: 'k1', status: 'answered', branch: 'orq/ask-1-abc' }, { n: 2, threadId: null, status: 'starting' }] }));
  const r = await cleanAll(fxOf(p), { force: true });
  assert.deepEqual(r.removed.map((w) => w.path).sort(), [archived, reviewDone, askDone].sort());
  assert.equal(r.removed.find((w) => w.path === archived).patch, path.join('.orq', 'salvage', `x-a1-${NOW}.patch`));
  for (const d of [reviewRunning, askRunning, earlier]) assert.equal(await exists(d), true, d);
});

test('cleanup: a dropped unit keeps its worktree until T3 shows its thread is not active; an active thread always keeps it', async (t) => {
  const p = await makeProject(t, [unitSpec('a'), unitSpec('b')]);
  const dropped = worktreeOn(p, 'a1', 'orq/p/a-a1');
  const busy = worktreeOn(p, 'b1', 'orq/p/b-a1');
  await ledger(p, [launch('a', 'orq/p/a-a1'), { type: 'dropped', unit: 'a', at: 3 }, launch('b', 'orq/p/b-a1'), ...merged('b')]);
  const threads = [{ id: 't-a-a1', status: 'running' }, { id: 't-b-a1', status: 'running' }];
  assert.deepEqual((await cleanAll(fxOf(p), { threads })).removed, []);
  // T3 not asked: the dropped unit's thread may still run; the integrated one's is done
  assert.deepEqual((await cleanAll(fxOf(p))).removed.map((w) => w.path), [busy]);
  const r = await cleanAll(fxOf(p), { threads: [{ id: 't-a-a1', status: 'completed' }] });
  assert.deepEqual(r.removed.map((w) => w.path), [dropped]);
});

test('cleanup: changes over the salvage cap keep the worktree; a missing worktree path is pruned', async (t) => {
  const p = await makeProject(t, [unitSpec('a'), unitSpec('b')]);
  const big = worktreeOn(p, 'a1', 'orq/p/a-a1');
  await fs.writeFile(path.join(big, 'shared.txt'), `${'line of changed text\n'.repeat(200_000)}`);
  const missing = worktreeOn(p, 'b1', 'orq/p/b-a1');
  await fs.rm(missing, { recursive: true });
  await ledger(p, [launch('a', 'orq/p/a-a1'), ...merged('a'), launch('b', 'orq/p/b-a1'), ...merged('b')]);
  const r = await cleanAll(fxOf(p), { force: true });
  assert.deepEqual(r.removed, []);
  assert.deepEqual(r.kept.map((k) => k.path), [big]);
  assert.match(r.kept[0].why, /over the .* salvage cap/);
  assert.equal(await exists(big), true);
  assert.doesNotMatch(listed(p), /wt\/b1\n/);
  assert.equal(await exists(orqDir(p, 'salvage')), false);
});

test('cleanup: gate scratch stays without verified termination of its full process scope', async (t) => {
  const p = await makeProject(t, [unitSpec('a'), unitSpec('b')]);
  const gate = (n) => orqDir(p, 'gate', n);
  sh(p.repo, 'worktree', 'add', '-q', '--detach', gate('a'), p.baseSha); // a registered checkout a killed gate left
  await fs.mkdir(`${gate('a')}.gate-999999-1`, { recursive: true }); // a gate beside it, made by a process that is gone
  await fs.mkdir(gate('b'), { recursive: true });
  await fs.mkdir(orqDir(p, 'units', 'b'), { recursive: true });
  await fs.writeFile(orqDir(p, 'units', 'b', 'gate-1.pid'), `${process.pid}\n`); // b's gate is running
  await ledger(p, [launch('a', 'orq/p/a-a1'), ...merged('a')]);
  const r = await cleanAll(fxOf(p));
  assert.equal(r.gates.length, 0);
  assert.equal(await exists(gate('a')), true);
  assert.equal(await exists(`${gate('a')}.gate-999999-1`), true);
  assert.equal(await exists(gate('b')), true);
  assert.match(listed(p), /gate/);
});

test('sweepIfDue: runs on the first poll, then only when a unit ended, a head shipped, or the interval passed', async (t) => {
  const p = await makeProject(t, [unitSpec('a'), unitSpec('b')]);
  await ledger(p, [launch('a', 'orq/p/a-a1')]);
  const swept = async (now) => (await sweepIfDue(fxOf(p, now), await readState(p.repo))) !== null;
  assert.equal(await swept(NOW), true);
  assert.equal(await swept(NOW + 60_000), false);
  await ledger(p, [launch('a', 'orq/p/a-a1'), ...merged('a')]);
  assert.equal(await swept(NOW + 120_000), true); // integrated
  assert.equal(await swept(NOW + 180_000), false);
  assert.equal(await swept(NOW + 120_000 + SWEEP_MINUTES * 60_000), true);
  // a disk that holds new work: every minute
  const tight = async (now) => (await sweepIfDue(fxOf(p, now), await readState(p.repo), null, { tight: true })) !== null;
  const last = NOW + 120_000 + SWEEP_MINUTES * 60_000;
  assert.equal(await tight(last + 30_000), false);
  assert.equal(await tight(last + 60_000), true);
});

// T3 lists the ledger's threads as stopped. An empty list while launches are recorded reads as unknown (a T3 server
// that does not know them), and nothing is forced then.
const stoppedRows = (p) => () => {
  let ids = [];
  try { ids = ledgerEvents(p).filter((e) => e.type === 'launched').map((e) => e.threadId); } catch { /* no ledger */ }
  const rows = ids.map((id) => ({ threadId: id, projectId: 'p', status: 'completed', itemCount: 1, updatedAt: new Date(NOW).toISOString() }));
  return { code: 0, stdout: JSON.stringify(rows), stderr: '' };
};
const ledgerEvents = (p) => fsSync.readFileSync(path.join(p.repo, '.orq', 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

// `orq worktree prune --force` and `orq wait`, run as the CLI
async function orq(p, args, deps = {}) {
  const out = [];
  const err = [];
  const code = await run(args, {
    stdout: { write: (x) => out.push(x) }, stderr: { write: (x) => err.push(x) }, env: p.env, cwd: p.repo, now: () => NOW,
    deps: { exec: stoppedRows(p), ...deps },
  });
  return { code, out: out.join(''), err: err.join('') };
}

test('worktree prune --force: salvages, removes and reports the space freed; --dry-run removes nothing', async (t) => {
  const p = await makeProject(t, [unitSpec('a'), unitSpec('b')]);
  const clean = worktreeOn(p, 'a1', 'orq/p/a-a1');
  const dirty = worktreeOn(p, 'b1', 'orq/p/b-a1');
  await fs.writeFile(path.join(dirty, 'notes.txt'), 'uncommitted\n');
  await ledger(p, [launch('a', 'orq/p/a-a1'), ...merged('a'), launch('b', 'orq/p/b-a1'), ...merged('b')]);
  const dry = await orq(p, ['worktree', 'prune', '--force', '--dry-run']);
  assert.equal(dry.code, 0, dry.err);
  assert.deepEqual(dry.out.trim().split('\n').sort(), [`would remove ${clean}`, `would remove ${dirty}`].sort());
  assert.equal(await exists(dirty), true);
  const r = await orq(p, ['worktree', 'prune', '--force']);
  assert.equal(r.code, 0, r.err);
  const lines = r.out.trim().split('\n');
  assert.match(lines[0], /^removed 2 worker worktrees, freed \d+(\.\d)? [KMG]?B$/);
  assert.deepEqual(lines.slice(1), [`saved uncommitted work of orq/p/b-a1 to .orq/salvage/b-a1-${NOW}.patch`]);
  for (const d of [clean, dirty]) assert.equal(await exists(d), false);
  assert.equal((await orq(p, ['worktree', 'prune', '--force'])).out, 'nothing to clean\n');
});

test('orq status counts the orq worktrees and the salvage patches; config set cleanup takes true or false', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  worktreeOn(p, 'a1', 'orq/p/a-a1');
  await fs.mkdir(orqDir(p, 'salvage'));
  await fs.writeFile(orqDir(p, 'salvage', 'a-a1-1.patch'), '# x\n');
  const s = await orq(p, ['status'], { readMachine: () => ({ cores: 8, availableMemBytes: 16 * 1024 ** 3, load1: 0 }) });
  assert.equal(s.code, 0, s.err);
  assert.match(s.out, /\nworktrees: 1 on orq branches; 1 salvage patch in \.orq\/salvage\//);
  assert.equal((await orq(p, ['config', 'set', 'cleanup', 'false'])).out, 'cleanup = false\n');
  assert.equal(JSON.parse(await fs.readFile(orqDir(p, 'config.json'), 'utf8')).cleanup, false);
  assert.notEqual((await orq(p, ['config', 'set', 'cleanup', 'maybe'])).code, 0);
});

test('cleanup review fixes: patch applies under diff.noprefix; a nested repository keeps the worktree; T3 at work on an unknown branch keeps it', async (t) => {
  const p = await makeProject(t, [unitSpec('a'), unitSpec('b')]);
  sh(p.repo, 'config', 'diff.noprefix', 'true');
  const dir = worktreeOn(p, 'a1', 'orq/p/a-a1');
  await fs.writeFile(path.join(dir, 'shared.txt'), 'changed\n');
  const nested = worktreeOn(p, 'b1', 'orq/p/b-a1');
  sh(nested, 'init', '-q', 'inner');
  const foreign = worktreeOn(p, 'z1', 'orq/zz/z-a1'); // no plan knows it, but T3 shows a thread at work there
  await ledger(p, [launch('a', 'orq/p/a-a1'), ...merged('a'), launch('b', 'orq/p/b-a1'), ...merged('b')]);
  const r = await cleanAll(fxOf(p), { force: true, threads: [{ id: 'tz', status: 'running', branch: 'orq/zz/z-a1', worktreePath: foreign }] });
  assert.deepEqual(r.removed.map((w) => [w.path, w.skipped]), [[dir, 0]]);
  assert.deepEqual(r.kept.map((k) => k.path), [nested]);
  assert.match(r.kept[0].why, /nested repository/);
  assert.equal(await exists(foreign), true);
  const check = path.join(p.root, 'check');
  sh(p.repo, 'worktree', 'add', '-q', check, 'orq/p/a-a1');
  sh(check, 'apply', path.join(p.repo, r.removed[0].patch));
  assert.equal(await fs.readFile(path.join(check, 'shared.txt'), 'utf8'), 'changed\n');
});

test('archive: when T3 cannot be read, the cleanup removes nothing by force', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  await ledger(p, [launch('a', 'orq/p/a-a1'), ...merged('a')]);
  const dirty = worktreeOn(p, 'old', 'orq/p/a-a1');
  await fs.writeFile(path.join(dirty, 'notes.txt'), 'uncommitted\n');
  const r = await orq(p, ['plan', 'archive'], {
    readMachine: () => ({ cores: 8, availableMemBytes: 16 * 1024 ** 3, load1: 0 }), exec: () => ({ code: 1, stdout: '', stderr: 't3 down' }),
  });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /note: kept worktree .*old: /);
  assert.equal(await exists(path.join(dirty, 'notes.txt')), true);
});

// Every file and directory under `dir` (links not followed) last changed at `when`.
async function age(dir, when) {
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) await age(f, when);
    if (!e.isSymbolicLink()) await fs.utimes(f, when, when);
  }
  await fs.utimes(dir, when, when);
}

test('maint prune: every registered project gets the worktree cleanup and both cache prunes; nothing names a project by hand', async (t) => {
  const p = await makeProject(t, [unitSpec('a'), unitSpec('b'), unitSpec('c')]);
  await registerProject(p.env, p.repo, 'local/repo');
  await fs.appendFile(path.join(p.repo, '.git', 'info', 'exclude'), '/node_modules\n.next/\nnotes.local\n');
  const done = worktreeOn(p, 'a1', 'orq/p/a-a1');
  // b waits for its gate: its thread stopped, its worktree must stay, its install and build output need not
  const waiting = worktreeOn(p, 'b1', 'orq/p/b-a1');
  await fs.mkdir(path.join(waiting, 'node_modules', 'dep'), { recursive: true });
  await fs.mkdir(path.join(waiting, 'apps', 'web', '.next', 'cache'), { recursive: true });
  await fs.writeFile(path.join(waiting, 'notes.local'), 'hand-written, ignored');
  // c's thread still runs: nothing of it is touched
  const running = worktreeOn(p, 'c1', 'orq/p/c-a1');
  await fs.mkdir(path.join(running, 'node_modules'));
  await ledger(p, [launch('a', 'orq/p/a-a1'), ...merged('a'), launch('b', 'orq/p/b-a1'), { type: 'thread-ended', unit: 'b', at: 5, status: 'completed' }, launch('c', 'orq/p/c-a1')]);
  const gate = orqDir(p, 'gate', 'a.gate-999999-1');
  sh(p.repo, 'worktree', 'add', '-q', '--detach', gate, p.baseSha);
  await fs.mkdir(path.join(gate, 'node_modules', 'dep'), { recursive: true });
  await fs.writeFile(path.join(gate, 'receipt.json'), '{}');
  const old = new Date(NOW - 3 * 60 * 60_000);
  for (const d of [gate, waiting, running]) await age(d, old);
  const rows = ['t-a-a1', 't-b-a1', 't-c-a1'].map((id) => ({
    threadId: id, projectId: 'p', status: id === 't-c-a1' ? 'running' : 'completed', itemCount: 1, updatedAt: new Date(NOW).toISOString(),
  }));
  const exec = () => ({ code: 0, stdout: JSON.stringify(rows), stderr: '' });
  const dry = await orq(p, ['maint', 'prune', '--dry-run']);
  assert.equal(dry.out, `${new Date(NOW).toISOString()} maint prune would prune ${p.repo}\n`);
  const r = await orq(p, ['maint', 'prune'], { exec, heldPaths: () => [] });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, new RegExp(`maint prune ${p.repo}: removed 1 worker worktrees`));
  assert.match(r.out, /removed 1 dependency and cache directories in 1 idle gate checkouts/);
  assert.match(r.out, /removed 2 dependency and cache directories in 1 worker worktrees whose threads stopped/);
  assert.equal(await exists(done), false);
  assert.equal(await exists(path.join(gate, 'node_modules')), false);
  assert.equal(await exists(path.join(gate, 'receipt.json')), true);
  assert.equal(await exists(path.join(waiting, 'node_modules')), false);
  assert.equal(await exists(path.join(waiting, 'apps', 'web', '.next')), false);
  for (const f of ['shared.txt', 'notes.local', 'apps/web']) assert.equal(await exists(path.join(waiting, f)), true, f);
  assert.equal(await exists(path.join(running, 'node_modules')), true);
  assert.deepEqual(JSON.parse(await fs.readFile(orqDir(p, 'cache-pruned.json'), 'utf8')), { units: ['b'] }); // b's next turn installs first
  // T3 answering with no threads at all while the ledger records launches: unknown, so nothing is touched
  await fs.mkdir(path.join(waiting, 'node_modules'));
  await age(waiting, old);
  await orq(p, ['maint', 'prune'], { exec: () => ({ code: 0, stdout: '[]', stderr: '' }), heldPaths: () => [] });
  assert.equal(await exists(path.join(waiting, 'node_modules')), true);
});
