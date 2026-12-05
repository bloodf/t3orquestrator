// Idle gate checkouts and preserved gates lose their dependency and framework caches; nothing else of them goes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pruneGateCaches, ignoredCaches, TIGHT_IDLE_MINUTES } from '../lib/gate-prune.mjs';

const NOW = 1_800_000_000_000;
const MIN = 60_000;

function project(t) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orq-gate-prune-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  return repo;
}

// A checkout with source, a receipt, node_modules, a nested package's .next, a deep cache past the limit, and a
// tracked (vendored) .turbo, which is never removed.
function allocation(repo, kind, name, ageMin) {
  const dir = path.join(repo, '.orq', kind, name);
  const files = ['src/a.js', 'receipt.json', 'node_modules/dep/index.js', 'apps/web/.next/cache/x', 'a/b/c/d/e/node_modules/deep.js', 'vendor/.turbo/x'];
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), 'x');
  }
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules\n.next/\n');
  for (const args of [['init', '-q'], ['add', '.gitignore', 'src', 'receipt.json', 'vendor']]) spawnSync('git', args, { cwd: dir });
  const at = new Date(NOW - ageMin * MIN);
  const touch = (p) => { fs.utimesSync(p, at, at); if (fs.lstatSync(p).isDirectory()) fs.readdirSync(p).forEach((n) => touch(path.join(p, n))); };
  touch(dir);
  return dir;
}
const has = (dir, f) => fs.existsSync(path.join(dir, f));
const none = () => [];

test('gate prune: an idle gate drops node_modules and framework caches; source, receipts and deep paths stay', async (t) => {
  const repo = project(t);
  const gate = allocation(repo, 'gate', 'a.gate-999999-1', 45);
  const r = await pruneGateCaches(repo, { now: NOW, held: none });
  assert.deepEqual(r.pruned, [gate]);
  assert.equal(r.removed, 2);
  assert.equal(has(gate, 'node_modules'), false);
  assert.equal(has(gate, 'apps/web/.next'), false);
  for (const f of ['src/a.js', 'receipt.json', 'apps/web', 'a/b/c/d/e/node_modules/deep.js', 'vendor/.turbo/x']) assert.ok(has(gate, f), f);
});

test('gate prune: recent activity, a holding process, or a name in config or an unfinished verification keeps the caches', async (t) => {
  const repo = project(t);
  const recent = allocation(repo, 'gate', 'recent', 10);
  const held = allocation(repo, 'gate', 'held', 45);
  const named = allocation(repo, 'gate', 'named-in-config', 45);
  const verifying = allocation(repo, 'gate', 'v-123', 45);
  const verified = allocation(repo, 'gate', 'v-456', 45);
  const young = allocation(repo, 'preserved-gates', 'kept-1', 60); // preserved: 120 minutes by default
  const short = allocation(repo, 'gate', 'a', 45); // a short name that appears in the config text, not as a name
  fs.writeFileSync(path.join(repo, '.orq', 'config.json'), JSON.stringify({ keep: '.orq/gate/named-in-config', base: 'main' }));
  fs.mkdirSync(path.join(repo, '.orq', 'verifications'));
  fs.writeFileSync(path.join(repo, '.orq', 'verifications', 'v-123.json'), JSON.stringify({ id: 'v-123', state: 'running' }));
  fs.writeFileSync(path.join(repo, '.orq', 'verifications', 'v-456.json'), JSON.stringify({ id: 'v-456', state: 'pass' }));
  const holding = () => [path.join(held, 'src')];
  const r = await pruneGateCaches(repo, { now: NOW, held: holding });
  assert.deepEqual(r.pruned.sort(), [short, verified].sort());
  for (const d of [recent, held, named, verifying, young]) assert.ok(has(d, 'node_modules'), d);
  // a disk that holds: tighter idle times
  assert.deepEqual((await pruneGateCaches(repo, { now: NOW, held: holding, idle: TIGHT_IDLE_MINUTES })).pruned, [young]);
});

test('gate prune: processes that cannot be listed prune nothing; a link named node_modules goes as a link', async (t) => {
  const repo = project(t);
  const gate = allocation(repo, 'preserved-gates', 'p-1', 200);
  const r = await pruneGateCaches(repo, { now: NOW, held: () => null });
  assert.match(r.error, /could not be listed/);
  assert.ok(has(gate, 'node_modules'));
  const target = path.join(repo, 'shared');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'keep.js'), 'x');
  fs.rmSync(path.join(gate, 'node_modules'), { recursive: true });
  fs.symlinkSync(target, path.join(gate, 'node_modules'));
  const at = new Date(NOW - 200 * MIN);
  fs.utimesSync(gate, at, at);
  assert.equal((await pruneGateCaches(repo, { now: NOW, held: none })).removed, 2);
  assert.equal(fs.existsSync(path.join(gate, 'node_modules')), false);
  assert.ok(fs.existsSync(path.join(target, 'keep.js')));
});

test('gate prune: past the deadline the rest is left for the next run', async (t) => {
  const repo = project(t);
  allocation(repo, 'gate', 'g1', 45);
  allocation(repo, 'gate', 'g2', 45);
  let n = 0;
  const r = await pruneGateCaches(repo, { now: NOW, held: none, deadline: 1, clock: () => n++ });
  assert.equal(r.pruned.length, 1);
  assert.equal(r.left, 1);
});

test('gate prune: a gate whose process is alive keeps its caches, however old the checkout looks', async (t) => {
  const repo = project(t);
  const live = allocation(repo, 'gate', `a.gate-${process.pid}-1`, 300);
  assert.deepEqual((await pruneGateCaches(repo, { now: NOW, held: none })).pruned, []);
  assert.ok(has(live, 'node_modules'));
});


test('gate prune: ignored CLI build output is reclaimed only when idle and unused', async (t) => {
  const repo = project(t);
  const gate = allocation(repo, 'gate', 'cli-output', 45);
  fs.appendFileSync(path.join(gate, '.gitignore'), '.next-cli-build/\n');
  const output = path.join(gate, '.next-cli-build');
  fs.mkdirSync(output);
  fs.writeFileSync(path.join(output, 'server.js'), 'generated');
  const at = new Date(NOW - 45 * MIN);
  for (const p of [gate, output, path.join(gate, '.gitignore')]) fs.utimesSync(p, at, at);
  assert.ok(ignoredCaches(gate).includes(output));
  assert.equal((await pruneGateCaches(repo, { now: NOW, held: () => [output] })).removed, 0);
  assert.ok(has(gate, '.next-cli-build/server.js'));
  assert.equal((await pruneGateCaches(repo, { now: NOW, held: none })).removed, 3);
  assert.equal(has(gate, '.next-cli-build'), false);
  assert.ok(has(gate, 'receipt.json'));
});

test('gate prune: tracked CLI build output and unignored output are not disposable caches', (t) => {
  const repo = project(t);
  const gate = allocation(repo, 'gate', 'cli-tracked', 45);
  const output = path.join(gate, '.next-cli-build');
  fs.mkdirSync(output);
  fs.writeFileSync(path.join(output, 'source.js'), 'keep');
  assert.ok(!ignoredCaches(gate).includes(output));
  assert.equal(spawnSync('git', ['add', '.next-cli-build'], { cwd: gate }).status, 0);
  fs.appendFileSync(path.join(gate, '.gitignore'), '.next-cli-build/\n');
  assert.ok(!ignoredCaches(gate).includes(output));
  assert.ok(has(gate, '.next-cli-build/source.js'));
});
