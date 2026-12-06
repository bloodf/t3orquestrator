import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { compactGateArtifact, readGateArtifact, reconcileGateArtifact, preserveGateArtifact, reserveGateArtifact } from '../lib/artifacts.mjs';
import { createGit, defaultExec } from '../lib/git.mjs';
import { withLock } from '../lib/lock.mjs';
import { projectLockPath } from '../lib/paths.mjs';
import { gateArtifacts } from '../lib/commands/gate-artifacts.mjs';

function fixture(t) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orq-compact-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const run = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  run('init', '-q');
  fs.writeFileSync(path.join(repo, '.gitignore'), '.orq/\nprivate/\n.next-cli-build/\n.output/\n');
  for (const name of ['clean', 'dirty', 'staged', 'executable', 'hardlink', 'line\nbreak']) fs.writeFileSync(path.join(repo, name), `original ${name}`);
  fs.chmodSync(path.join(repo, 'executable'), 0o755);
  fs.symlinkSync('clean', path.join(repo, 'symlink'));
  run('add', '.');
  run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
  const head = run('rev-parse', 'HEAD');
  run('update-ref', 'refs/remotes/origin/main', head);
  const dir = path.join(repo, '.orq', 'gate', 'unit');
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { reserveGateArtifact, activateGateArtifact, retainGateArtifact } from ${JSON.stringify(new URL('../lib/artifacts.mjs', import.meta.url).href)};
    import { execFileSync } from 'node:child_process';
    const repo = ${JSON.stringify(repo)}, dir = ${JSON.stringify(dir)}, head = ${JSON.stringify(head)};
    const a = reserveGateArtifact(repo, dir, head);
    execFileSync('git', ['-C', repo, 'worktree', 'add', '--detach', dir, head]);
    activateGateArtifact(repo, dir, a.id);
    retainGateArtifact(repo, dir, a.id);
  `], { stdio: 'pipe' });
  const git = createGit({ exec: defaultExec });
  const reconcile = reconcileGateArtifact(repo, dir, { registered: (p) => git.listWorktrees(repo).some((w) => w.path === p), processesUsing: () => [] });
  assert.equal(reconcile.reconciled, true, JSON.stringify(reconcile));
  const opts = { git, deliveredRef: 'refs/remotes/origin/main', processesUsing: () => [] };
  return { repo, dir, head, run, git, opts, compact: (extra = {}) => compactGateArtifact(repo, dir, { ...opts, ...extra }) };
}

test('exact compaction reclaims duplicate source and restores bytes, modes and unchanged index', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.dir, 'dirty'), 'unique dirty');
  fs.writeFileSync(path.join(f.dir, 'staged'), 'unique staged');
  f.run('-C', f.dir, 'add', 'staged');
  fs.mkdirSync(path.join(f.dir, 'private'));
  fs.writeFileSync(path.join(f.dir, 'private', 'payload'), 'ignored private payload');
  fs.writeFileSync(path.join(f.dir, 'untracked'), 'untracked payload');
  fs.linkSync(path.join(f.dir, 'hardlink'), path.join(f.dir, 'hardlink-copy'));
  const indexBefore = f.run('-C', f.dir, 'ls-files', '--stage');
  const statusBefore = f.git.gateStatus(f.dir);
  const executableModeBefore = fs.statSync(path.join(f.dir, 'executable')).mode & 0o777;
  const result = f.compact();
  assert.equal(result.compacted, true, JSON.stringify(result));
  assert.ok(result.bytes > 0);
  assert.equal(fs.existsSync(path.join(f.dir, 'clean')), false);
  assert.equal(fs.existsSync(path.join(f.dir, 'line\nbreak')), false);
  for (const [name, value] of [['dirty', 'unique dirty'], ['staged', 'unique staged'], ['untracked', 'untracked payload'], ['private/payload', 'ignored private payload']]) assert.equal(fs.readFileSync(path.join(f.dir, name), 'utf8'), value);
  assert.equal(fs.readlinkSync(path.join(f.dir, 'symlink')), 'clean');
  assert.equal(fs.statSync(path.join(f.dir, 'hardlink')).nlink, 2);
  assert.equal(f.run('-C', f.dir, 'ls-files', '--stage'), indexBefore);
  const record = readGateArtifact(f.repo, f.dir);
  assert.equal(record.state.phase, 'retained');
  assert.throws(() => reserveGateArtifact(f.repo, f.dir, f.head), /unresolved/);
  assert.match((await preserveGateArtifact(f.repo, f.dir, record.identity.id, {})).error, /restored/);
  assert.match(f.compact().error, /already journaled/);
  assert.equal(f.compact({ restore: true }).restored, true);
  assert.equal(f.git.gateStatus(f.dir), statusBefore);
  assert.equal(fs.statSync(path.join(f.dir, 'executable')).mode & 0o777, executableModeBefore);
});

test('custody, identity and delivery uncertainty refuse without removing source', (t) => {
  const f = fixture(t);
  for (const options of [{ processesUsing: () => null }, { processesUsing: () => [123] }, { alive: () => true, startKey: () => null }, { deliveredRef: 'HEAD' }]) {
    assert.ok(f.compact(options).error);
    assert.equal(fs.readFileSync(path.join(f.dir, 'clean'), 'utf8'), 'original clean');
  }
  fs.writeFileSync(path.join(f.repo, 'changed'), 'new');
  f.run('add', 'changed');
  f.run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'undelivered');
  assert.match(f.compact({ sourceRef: 'HEAD' }).error, /trees differ/);
  const statePath = path.join(f.repo, '.orq', 'artifacts', fs.readdirSync(path.join(f.repo, '.orq', 'artifacts'))[0], 'state.json');
  const state = JSON.parse(fs.readFileSync(statePath));
  state.directory.dev += 1;
  fs.writeFileSync(statePath, JSON.stringify(state));
  assert.ok(f.compact().error);
  assert.equal(fs.existsSync(path.join(f.dir, 'clean')), true);
});

test('squash delivery requires identical trees and ancestry; restore never overwrites newer bytes', (t) => {
  const f = fixture(t);
  const tree = f.run('rev-parse', 'HEAD^{tree}');
  const squash = f.run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit-tree', tree, '-m', 'published squash');
  f.run('update-ref', 'refs/remotes/origin/main', squash);
  assert.ok(f.compact().error);
  assert.equal(f.compact({ sourceRef: f.head }).compacted, true);
  fs.writeFileSync(path.join(f.dir, 'clean'), 'new work');
  assert.match(f.compact({ restore: true }).error, /overwrite changed data/);
  assert.equal(fs.readFileSync(path.join(f.dir, 'clean'), 'utf8'), 'new work');
});

test('CLI accepts an exact selector and explicit delivery reference', async (t) => {
  const f = fixture(t);
  let output = '';
  const ctx = { cwd: f.repo, env: {}, deps: { compact: { processesUsing: () => [] } }, stdout: { write: (s) => { output += s; } } };
  assert.equal(await gateArtifacts(['compact', 'unit', '--delivered-ref', 'refs/remotes/origin/main', '--json'], ctx), 0);
  assert.equal(JSON.parse(output).compacted, true);
});

test('interrupted compaction stays blocked and can restore from the durable manifest', async (t) => {
  const f = fixture(t);
  let calls = 0;
  const result = f.compact({ processesUsing: () => ++calls === 1 ? [] : [123] });
  assert.match(result.error, /live or unknown/);
  const record = readGateArtifact(f.repo, f.dir);
  assert.equal(record.state.compaction.phase, 'compacting');
  assert.equal(fs.existsSync(record.state.compaction.receipt), true);
  assert.match((await preserveGateArtifact(f.repo, f.dir, record.identity.id, {})).error, /restored/);
  assert.equal(f.compact({ restore: true }).restored, true);
  assert.equal(fs.readFileSync(path.join(f.dir, 'clean'), 'utf8'), 'original clean');
});

test('missing reconciliation never authorizes compaction', (t) => {
  const f = fixture(t);
  const statePath = path.join(f.repo, '.orq', 'artifacts', fs.readdirSync(path.join(f.repo, '.orq', 'artifacts'))[0], 'state.json');
  const state = JSON.parse(fs.readFileSync(statePath));
  delete state.reconciled;
  fs.writeFileSync(statePath, JSON.stringify(state));
  assert.match(f.compact().error, /reconciliation required/);
  assert.equal(fs.existsSync(path.join(f.dir, 'clean')), true);
});


test('a failure after unlinking source restores from the pin without losing payload', (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.dir, 'untracked'), 'keep me');
  const unlink = fs.unlinkSync;
  let removed = 0;
  let result;
  fs.unlinkSync = (file) => {
    if (path.dirname(file) === f.dir && ++removed === 2) throw new Error('simulated disk failure');
    return unlink(file);
  };
  try { result = f.compact(); } finally { fs.unlinkSync = unlink; }
  assert.match(result.error, /simulated disk failure/);
  assert.equal(readGateArtifact(f.repo, f.dir).state.compaction.phase, 'compacting');
  assert.equal(f.compact({ restore: true }).restored, true);
  assert.equal(fs.readFileSync(path.join(f.dir, 'clean'), 'utf8'), 'original clean');
  assert.equal(fs.readFileSync(path.join(f.dir, 'untracked'), 'utf8'), 'keep me');
  assert.equal(f.run('-C', f.dir, 'diff', '--name-only'), '');
});


test('compaction never executes a repository reference-transaction hook', (t) => {
  const f = fixture(t);
  const hooks = path.join(f.repo, '.git', 'hooks');
  const marker = path.join(f.repo, 'hook-ran');
  fs.writeFileSync(path.join(hooks, 'reference-transaction'), '#!/bin/sh\ntouch "' + marker + '"\n', { mode: 0o755 });
  f.run('config', 'core.hooksPath', hooks);
  assert.equal(f.compact().compacted, true);
  assert.equal(fs.existsSync(marker), false);
});


test('an older delivered commit must be anchored in the current remote history', (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.repo, 'later'), 'later published change');
  f.run('add', 'later');
  f.run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'later');
  f.run('update-ref', 'refs/remotes/origin/main', f.run('rev-parse', 'HEAD'));
  const unrelated = f.run('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit-tree', f.run('rev-parse', `${f.head}^{tree}`), '-m', 'unpublished');
  assert.ok(f.compact({ deliveredCommit: unrelated, sourceRef: f.head }).error);
  assert.equal(fs.existsSync(path.join(f.dir, 'clean')), true);
  assert.equal(f.compact({ deliveredCommit: f.head, sourceRef: f.head }).compacted, true);
});

test('restore preserves explicit file modes under restrictive umask', (t) => {
  const previous = process.umask(0o077);
  try {
    const f = fixture(t);
    const expected = [['executable', 0o755], ['clean', 0o644]];
    for (const [name, mode] of expected) fs.chmodSync(path.join(f.dir, name), mode);
    const result = f.compact();
    assert.equal(result.compacted, true, JSON.stringify(result));
    for (const [name] of expected) assert.equal(fs.existsSync(path.join(f.dir, name)), false);
    const restored = f.compact({ restore: true });
    assert.equal(restored.restored, true, JSON.stringify(restored));
    for (const [name, mode] of expected) {
      assert.equal(fs.statSync(path.join(f.dir, name)).mode & 0o777, mode);
      assert.equal(fs.readFileSync(path.join(f.dir, name), 'utf8'), `original ${name}`);
    }
  } finally { process.umask(previous); }
});

test('compact and restore coexist with project admission but exclude same-allocation mutations', async (t) => {
  const f = fixture(t);
  let output = '', guarded = 0;
  const ctx = { cwd: f.repo, env: {}, deps: { compact: { processesUsing: () => {
    assert.throws(() => reserveGateArtifact(f.repo, f.dir, f.head), /EEXIST/);
    guarded++;
    return [];
  } } }, stdout: { write: (s) => { output += s; } } };
  await withLock(projectLockPath(f.repo), async () => {
    const owner = fs.readFileSync(projectLockPath(f.repo), 'utf8');
    assert.equal(await gateArtifacts(['compact', 'unit', '--delivered-ref', 'refs/remotes/origin/main'], ctx), 0);
    assert.equal(JSON.parse(output).compacted, true);
    assert.equal(fs.readFileSync(projectLockPath(f.repo), 'utf8'), owner);
    output = '';
    assert.equal(await gateArtifacts(['restore', 'unit'], ctx), 0);
    assert.equal(JSON.parse(output).restored, true);
    assert.equal(fs.readFileSync(projectLockPath(f.repo), 'utf8'), owner);
  });
  assert.ok(guarded >= 2);
  assert.equal(fs.readFileSync(path.join(f.dir, 'clean'), 'utf8'), 'original clean');
});


function cacheFixture(t) {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.repo, '.orq', 'ledger.jsonl'), '');
  fs.writeFileSync(path.join(f.repo, '.orq', 'config.json'), '{}');
  const cache = path.join(f.dir, '.next-cli-build');
  fs.mkdirSync(cache);
  fs.writeFileSync(path.join(cache, 'server.js'), 'generated');
  const old = new Date(Date.now() - 3600000);
  const age = (p) => {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) { fs.lutimesSync(p, old, old); return; }
    if (st.isDirectory()) for (const n of fs.readdirSync(p)) age(path.join(p, n));
    fs.utimesSync(p, old, old);
  };
  age(f.dir);
  return { ...f, cache };
}

test('exact cache prune uses custody lock without blocking admission and preserves other allocation/source', async (t) => {
  const f = cacheFixture(t);
  const other = path.join(f.repo, '.orq', 'gate', 'unknown');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'keep'), 'unique');
  let output = '';
  const ctx = { cwd: f.repo, env: {}, deps: { compact: { processesUsing: () => [] } }, stdout: { write: (s) => { output += s; } } };
  await withLock(projectLockPath(f.repo), async () => {
    assert.equal(await gateArtifacts(['prune-cache', 'unit', '--delivered-ref', 'refs/remotes/origin/main', '--json'], ctx), 0, output);
  });
  const result = JSON.parse(output);
  assert.equal(result.pruned, true);
  assert.equal(JSON.parse(fs.readFileSync(result.receipt)).phase, 'removed');
  assert.equal(fs.existsSync(f.cache), false);
  assert.equal(fs.readFileSync(path.join(f.dir, 'clean'), 'utf8'), 'original clean');
  assert.equal(fs.readFileSync(path.join(other, 'keep'), 'utf8'), 'unique');
  assert.equal(readGateArtifact(f.repo, f.dir).state.phase, 'retained');
});

test('exact cache prune refuses live users, recent output, missing ledger and missing delivery', (t) => {
  const f = cacheFixture(t);
  for (const extra of [{ processesUsing: () => [123] }, { deliveredRef: 'HEAD' }]) {
    assert.ok(f.compact({ pruneCache: true, ...extra }).error);
    assert.ok(fs.existsSync(f.cache));
  }
  fs.utimesSync(f.cache, new Date(), new Date());
  assert.match(f.compact({ pruneCache: true }).error, /not idle/);
  fs.rmSync(path.join(f.repo, '.orq', 'ledger.jsonl'));
  assert.ok(f.compact({ pruneCache: true }).error);
  assert.ok(fs.existsSync(f.cache));
  assert.equal(f.compact().compacted, true);
  assert.ok(f.compact({ pruneCache: true }).error);
  assert.ok(fs.existsSync(f.cache));
});

function ageCheckout(dir) {
  const old = new Date(Date.now() - 3600000);
  const visit = (p) => {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) { fs.lutimesSync(p, old, old); return; }
    if (st.isDirectory()) for (const n of fs.readdirSync(p)) visit(path.join(p, n));
    fs.utimesSync(p, old, old);
  };
  visit(dir);
}

test('compacted generated output is reclaimed without changing recovery, index, unique payload or admission lock', async (t) => {
  const f = cacheFixture(t);
  const output = path.join(f.dir, 'apps/shop/.output');
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(path.join(output, 'server.js'), 'generated output');
  fs.mkdirSync(path.join(f.dir, 'private'));
  fs.writeFileSync(path.join(f.dir, 'private/keep'), 'unique evidence');
  const indexBefore = f.run('-C', f.dir, 'ls-files', '--stage');
  assert.equal(f.compact().compacted, true);
  const record = readGateArtifact(f.repo, f.dir);
  const receiptBefore = fs.readFileSync(record.state.compaction.receipt);
  ageCheckout(f.dir);
  await withLock(projectLockPath(f.repo), async () => {
    let outputText = '';
    const ctx = { cwd: f.repo, env: {}, deps: { compact: { processesUsing: () => [] } }, stdout: { write: (s) => { outputText += s; } } };
    assert.equal(await gateArtifacts(['prune-cache', 'unit', '--cache-path', 'apps/shop/.output', '--delivered-ref', 'refs/remotes/origin/main', '--json'], ctx), 0, outputText);
    const result = JSON.parse(outputText);
    assert.equal(result.pruned, true, JSON.stringify(result));
    assert.equal(JSON.parse(fs.readFileSync(result.receipt)).phase, 'removed');
  });
  assert.equal(fs.existsSync(output), false);
  assert.equal(f.run('-C', f.dir, 'ls-files', '--stage'), indexBefore);
  assert.deepEqual(readGateArtifact(f.repo, f.dir), record);
  assert.deepEqual(fs.readFileSync(record.state.compaction.receipt), receiptBefore);
  assert.equal(fs.readFileSync(path.join(f.dir, 'private/keep'), 'utf8'), 'unique evidence');
  assert.equal(f.compact({ restore: true }).restored, true);
  assert.equal(fs.readFileSync(path.join(f.dir, 'clean'), 'utf8'), 'original clean');
});

test('cache pruning rejects arbitrary paths, tracked/staged output and modified ignore rules', (t) => {
  const f = cacheFixture(t);
  for (const cachePath of ['private', '../.output', '/.output', 'apps/../.output', '.git/.output']) {
    assert.ok(f.compact({ pruneCache: true, cachePath }).error);
  }
  f.run('-C', f.dir, 'add', '-f', '.next-cli-build/server.js');
  assert.match(f.compact({ pruneCache: true }).error, /tracked or staged/);
  f.run('-C', f.dir, 'reset', '-q', 'HEAD', '--', '.next-cli-build/server.js');
  fs.appendFileSync(path.join(f.dir, '.gitignore'), '# changed');
  ageCheckout(f.dir);
  assert.match(f.compact({ pruneCache: true }).error, /modified ignore/);
  assert.ok(fs.existsSync(f.cache));
});

test('compacted cache rejects incomplete recovery, changed pin, live users and unsafe target', (t) => {
  const f = cacheFixture(t);
  assert.equal(f.compact().compacted, true);
  ageCheckout(f.dir);
  assert.ok(f.compact({ pruneCache: true, processesUsing: () => [123] }).error);
  const record = readGateArtifact(f.repo, f.dir);
  const statePath = path.join(path.dirname(record.state.compaction.receipt), 'state.json');
  const state = JSON.parse(fs.readFileSync(statePath));
  state.compaction.phase = 'compacting';
  fs.writeFileSync(statePath, JSON.stringify(state));
  assert.match(f.compact({ pruneCache: true }).error, /incomplete/);
  state.compaction.phase = 'compacted';
  fs.writeFileSync(statePath, JSON.stringify(state));
  const manifest = JSON.parse(fs.readFileSync(state.compaction.receipt));
  f.run('update-ref', '-d', manifest.pin);
  assert.ok(f.compact({ pruneCache: true }).error);
  f.run('update-ref', manifest.pin, f.head);
  fs.renameSync(f.cache, f.cache + '-kept');
  fs.symlinkSync(f.cache + '-kept', f.cache);
  ageCheckout(f.dir);
  assert.match(f.compact({ pruneCache: true }).error, /unsafe cache/);
  assert.equal(fs.readFileSync(path.join(f.cache + '-kept', 'server.js'), 'utf8'), 'generated');
});


test('exact output batch validates every target before removal and preserves recovery after pruning all three', async (t) => {
  const f = cacheFixture(t);
  const selected = ['apps/shop/.output', 'apps/packs/.output', '.output'];
  for (const relative of selected) {
    fs.mkdirSync(path.join(f.dir, relative), { recursive: true });
    fs.writeFileSync(path.join(f.dir, relative, 'server.js'), 'build output');
  }
  assert.equal(f.compact().compacted, true);
  ageCheckout(f.dir);
  const record = readGateArtifact(f.repo, f.dir);
  const receipt = fs.readFileSync(record.state.compaction.receipt);
  for (const cachePaths of [[selected[0], 'private'], [selected[0], selected[0]], ['.output', '.output/.output'], []]) {
    assert.ok(f.compact({ pruneCache: true, cachePaths }).error);
    for (const p of selected) assert.ok(fs.existsSync(path.join(f.dir, p)));
  }
  let output = '';
  const ctx = { cwd: f.repo, env: {}, deps: { compact: { processesUsing: () => [] } }, stdout: { write: (s) => { output += s; } } };
  assert.equal(await gateArtifacts(['prune-cache', 'unit', '--cache-paths', JSON.stringify(selected), '--delivered-ref', 'refs/remotes/origin/main', '--json'], ctx), 0, output);
  const result = JSON.parse(output);
  assert.equal(result.caches.length, 3);
  for (const row of result.caches) {
    assert.equal(fs.existsSync(row.cache), false);
    assert.equal(JSON.parse(fs.readFileSync(row.receipt)).phase, 'removed');
  }
  assert.deepEqual(readGateArtifact(f.repo, f.dir), record);
  assert.deepEqual(fs.readFileSync(record.state.compaction.receipt), receipt);
  assert.equal(f.compact({ restore: true }).restored, true);
  assert.equal(fs.readFileSync(path.join(f.dir, 'clean'), 'utf8'), 'original clean');
});


test('untracked ancestor ignore rules refuse pruning even when committed rules ignore the output', (t) => {
  const f = cacheFixture(t);
  const relative = 'apps/shop/.output';
  fs.mkdirSync(path.join(f.dir, relative), { recursive: true });
  fs.writeFileSync(path.join(f.dir, relative, 'keep'), 'generated');
  fs.writeFileSync(path.join(f.dir, 'apps/.gitignore'), '!shop/.output/');
  assert.equal(f.compact().compacted, true);
  ageCheckout(f.dir);
  assert.match(f.compact({ pruneCache: true, cachePath: relative }).error, /untracked ignore rules/);
  assert.equal(fs.readFileSync(path.join(f.dir, relative, 'keep'), 'utf8'), 'generated');
});
