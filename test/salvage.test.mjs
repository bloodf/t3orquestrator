import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { cleanAll } from '../lib/cleanup.mjs';
import { sweepIfDue, SWEEP_MINUTES } from '../lib/sweep.mjs';
import { readState } from '../lib/ledger.mjs';
import { makeProject, unitSpec, sh } from './support/project.mjs';
import {
  NOW, exists, fxOf, orqDir, launch, merged, ledger, worktreeOn,
} from './support/cleanup.mjs';

test('cleanup preserves 300 KiB untracked source byte for byte across repeated sweeps and explicit force', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  const dir = worktreeOn(p, 'a1', 'orq/p/a-a1');
  const source = Buffer.from('export const source = 1;\n'.repeat(13_000));
  assert.ok(source.length > 300 * 1024);
  await fs.writeFile(path.join(dir, 'source.js'), source);
  await ledger(p, [launch('a', 'orq/p/a-a1'), ...merged('a')]);
  const head = sh(dir, 'rev-parse', 'HEAD');
  for (const now of [NOW, NOW + SWEEP_MINUTES * 60_000]) {
    const r = await sweepIfDue(fxOf(p, now), await readState(p.repo));
    assert.deepEqual(r.removed, []);
    assert.match(r.kept[0].why, /unattended cleanup requires a clean worktree/);
    assert.deepEqual(await fs.readFile(path.join(dir, 'source.js')), source);
  }
  for (const dryRun of [true, false]) {
    const r = await cleanAll(fxOf(p), { force: true, dryRun });
    assert.deepEqual(r.removed, []);
    assert.match(r.kept[0].why, /salvage would skip 1 new files over 256 KiB/);
    assert.deepEqual(await fs.readFile(path.join(dir, 'source.js')), source);
  }
  assert.equal(sh(dir, 'rev-parse', 'HEAD'), head);
  assert.equal(await exists(orqDir(p, 'salvage')), false);
});

test('cleanup preserves distinct staged and working versions, including staged-only new content', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  const dir = worktreeOn(p, 'a1', 'orq/p/a-a1');
  await fs.writeFile(path.join(dir, 'shared.txt'), 'staged version\n');
  await fs.writeFile(path.join(dir, 'index-only.txt'), 'only in index\n');
  sh(dir, 'add', 'shared.txt', 'index-only.txt');
  await fs.writeFile(path.join(dir, 'shared.txt'), 'working version\n');
  await fs.rm(path.join(dir, 'index-only.txt'));
  await ledger(p, [launch('a', 'orq/p/a-a1'), ...merged('a')]);
  const indexPath = sh(dir, 'rev-parse', '--git-path', 'index').trim();
  const index = await fs.readFile(path.resolve(dir, indexPath));
  for (const force of [false, true, true]) {
    const r = await cleanAll(fxOf(p), { force });
    assert.deepEqual(r.removed, []);
    assert.match(r.kept[0].why, /index state cannot be restored/);
    assert.equal(sh(dir, 'show', ':shared.txt').trim(), 'staged version');
    assert.equal(sh(dir, 'show', ':index-only.txt').trim(), 'only in index');
    assert.equal(await fs.readFile(path.join(dir, 'shared.txt'), 'utf8'), 'working version\n');
    assert.equal(await exists(path.join(dir, 'index-only.txt')), false);
    assert.deepEqual(await fs.readFile(path.resolve(dir, indexPath)), index);
  }
});

test('cleanup refuses an unresolved merge and preserves every index stage and conflict file', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  const dir = worktreeOn(p, 'a1', 'orq/p/a-a1');
  sh(dir, 'checkout', '-q', '-b', 'other');
  await fs.writeFile(path.join(dir, 'shared.txt'), 'other\n');
  sh(dir, 'add', 'shared.txt');
  sh(dir, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'other');
  sh(dir, 'checkout', '-q', 'orq/p/a-a1');
  await fs.writeFile(path.join(dir, 'shared.txt'), 'ours\n');
  sh(dir, 'add', 'shared.txt');
  sh(dir, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'ours');
  assert.throws(() => sh(dir, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'merge', 'other'));
  const stages = sh(dir, 'ls-files', '-u');
  assert.match(stages, /shared.txt/);
  const conflict = await fs.readFile(path.join(dir, 'shared.txt'));
  await ledger(p, [launch('a', 'orq/p/a-a1'), ...merged('a')]);
  for (const force of [false, true]) {
    const r = await cleanAll(fxOf(p), { force });
    assert.deepEqual(r.removed, []);
    assert.match(r.kept[0].why, /conflicted/);
    assert.equal(sh(dir, 'ls-files', '-u'), stages);
    assert.deepEqual(await fs.readFile(path.join(dir, 'shared.txt')), conflict);
  }
});

test('explicit salvage refuses content changed by clean filters rather than deleting original bytes', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  const dir = worktreeOn(p, 'a1', 'orq/p/a-a1');
  sh(dir, 'config', 'core.autocrlf', 'true');
  await fs.writeFile(path.join(dir, 'shared.txt'), 'changed\r\n');
  await ledger(p, [launch('a', 'orq/p/a-a1'), ...merged('a')]);
  const r = await cleanAll(fxOf(p), { force: true });
  assert.deepEqual(r.removed, []);
  assert.match(r.kept[0].why, /cannot restore exact bytes/);
  assert.equal(await fs.readFile(path.join(dir, 'shared.txt'), 'utf8'), 'changed\r\n');
});

test('cleanup preserves intent-to-add and index flags that can hide working changes', async (t) => {
  for (const kind of ['intent-to-add', 'assume-unchanged', 'skip-worktree']) {
    const p = await makeProject(t, [unitSpec('a')]);
    const dir = worktreeOn(p, 'a1', 'orq/p/a-a1');
    const file = kind === 'intent-to-add' ? 'new.txt' : 'shared.txt';
    await fs.writeFile(path.join(dir, file), 'must survive\n');
    if (kind === 'intent-to-add') sh(dir, 'add', '-N', file);
    else sh(dir, 'update-index', `--${kind}`, file);
    const index = sh(dir, 'ls-files', '--stage', '-v');
    await ledger(p, [launch('a', 'orq/p/a-a1'), ...merged('a')]);
    for (const force of [false, true]) {
      const r = await cleanAll(fxOf(p), { force });
      assert.deepEqual(r.removed, [], kind);
      assert.match(r.kept[0].why, /index state cannot be restored/);
      assert.equal(sh(dir, 'ls-files', '--stage', '-v'), index);
      assert.equal(await fs.readFile(path.join(dir, file), 'utf8'), 'must survive\n');
    }
  }
});

test('clean worktree removal retains an unpushed branch tip without a remote across repeated cleanup', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  const dir = worktreeOn(p, 'a1', 'orq/p/a-a1');
  await fs.writeFile(path.join(dir, 'shared.txt'), 'only on this branch\n');
  sh(dir, 'add', 'shared.txt');
  sh(dir, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'unpushed');
  const sha = sh(dir, 'rev-parse', 'HEAD');
  assert.equal(sh(dir, 'remote').trim(), '');
  await ledger(p, [launch('a', 'orq/p/a-a1'), ...merged('a')]);
  assert.deepEqual((await cleanAll(fxOf(p))).removed.map((w) => w.path), [dir]);
  assert.deepEqual((await cleanAll(fxOf(p))).removed, []);
  assert.equal(sh(p.repo, 'rev-parse', 'orq/p/a-a1'), sha);
  assert.equal(sh(p.repo, 'show', 'orq/p/a-a1:shared.txt').trim(), 'only on this branch');
});
