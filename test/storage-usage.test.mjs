import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { measureStorageUsage } from '../lib/storage-usage.mjs';

async function fixture(t) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'orq-storage-'));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  // macOS temp directories can have a symlink in their system path.
  const base = await fs.realpath(temporary);
  const root = path.join(base, 'owned');
  await fs.mkdir(root);
  return { base, root };
}

test('sparse files, hardlinks, overlap and outside symlinks measure unique objects', async (t) => {
  const { base, root } = await fixture(t);
  const sub = path.join(root, 'sub');
  await fs.mkdir(sub);
  const sparse = path.join(sub, 'sparse');
  const handle = await fs.open(sparse, 'w');
  await handle.truncate(32 * 1024 * 1024);
  await handle.write(Buffer.from('x'), 0, 1, 16 * 1024 * 1024);
  await handle.close();
  await fs.link(sparse, path.join(root, 'hardlink'));
  await fs.link(sparse, path.join(base, 'outside-link'));
  await fs.writeFile(path.join(base, 'outside-data'), 'unowned');
  const symlink = path.join(root, 'outside-symlink');
  await fs.symlink(base, symlink);
  const measured = await measureStorageUsage([sub, root, sparse, root]);
  assert.equal(measured.complete, true, JSON.stringify(measured.reasons));
  assert.equal(measured.logicalBytes, 32 * 1024 * 1024);
  assert.equal(measured.entriesMeasured, 5);
  assert.equal(measured.uniqueObjects, 4);
  assert.equal(measured.regularFileEntries, 2);
  assert.equal(measured.directoryEntries, 2);
  assert.equal(measured.symlinkEntries, 1);
  assert.equal(measured.regularFilesWithOutsideLinks, 1);
  assert.equal(measured.hardlinksOutsideMeasuredSet, 1);
  const infos = await Promise.all([root, sub, sparse, symlink].map((entry) => fs.lstat(entry)));
  assert.equal(measured.allocatedBytesUpperBound, infos.reduce((sum, info) => sum + info.blocks * 512, 0));
  assert.ok(infos[2].blocks * 512 < infos[2].size, 'fixture must really be sparse');
  assert.equal(measured.actualReclaimableBytes, null);
  assert.equal(measured.cowExtentDeduplication, 'unavailable');
  assert.equal(measured.snapshotConsistent, false);
  assert.match(measured.limitations.join(' '), /no admission decision or cleanup authorization/);
  const allLinks = await measureStorageUsage([root, path.join(base, 'outside-link')]);
  assert.equal(allLinks.hardlinksOutsideMeasuredSet, 0);
  assert.equal(allLinks.logicalBytes, measured.logicalBytes);
});

test('root symlink is counted without traversal and symlink ancestors are refused', async (t) => {
  const { base, root } = await fixture(t);
  await fs.writeFile(path.join(root, 'data'), 'private');
  const alias = path.join(base, 'alias');
  await fs.symlink(root, alias);
  const measured = await measureStorageUsage([alias]);
  assert.equal(measured.complete, true);
  assert.equal(measured.symlinkEntries, 1);
  assert.equal(measured.logicalBytes, 0);
  assert.equal(measured.entriesMeasured, 1);
  const descendant = await measureStorageUsage([path.join(alias, 'data')]);
  assert.equal(descendant.complete, false);
  assert.equal(descendant.logicalBytes, 0);
  assert.equal(descendant.reasons[0].code, 'unsafe-ancestor');
});

test('missing and unreadable paths explicitly mark partial totals incomplete', async (t) => {
  const { root } = await fixture(t);
  await fs.writeFile(path.join(root, 'data'), 'ok');
  const realOpendir = fs.opendir;
  t.mock.method(fs, 'opendir', async (entry, options) => {
    if (entry === root) throw Object.assign(new Error('fixture denied'), { code: 'EACCES' });
    return realOpendir(entry, options);
  });
  const measured = await measureStorageUsage([root, path.join(root, 'missing')]);
  assert.equal(measured.complete, false);
  assert.deepEqual(measured.reasons.map((reason) => reason.code), ['EACCES', 'ENOENT']);
  assert.equal(measured.logicalBytes, 0);
});

test('raw parent traversal is rejected before normalization can erase a symlink ancestor', async (t) => {
  const { base, root } = await fixture(t);
  await fs.mkdir(path.join(base, 'outside', 'sub'), { recursive: true });
  await fs.writeFile(path.join(root, 'data'), 'wrong target');
  await fs.writeFile(path.join(base, 'outside', 'data'), 'literal target');
  await fs.symlink(path.join(base, 'outside', 'sub'), path.join(root, 'link'));
  const literal = `${root}/link/../data`; // path.join would erase the component under test
  assert.equal(await fs.readFile(literal, 'utf8'), 'literal target');
  await assert.rejects(measureStorageUsage([literal]), TypeError);
  await assert.rejects(measureStorageUsage([`${root}/sub/../data`]), TypeError);
});

test('vanishing files and changed metadata are incomplete', async (t) => {
  const { root } = await fixture(t);
  const file = path.join(root, 'data');
  await fs.writeFile(file, 'before');
  const realLstat = fs.lstat;
  let reads = 0;
  t.mock.method(fs, 'lstat', async (entry, options) => {
    if (entry === file && ++reads === 2) await fs.unlink(file);
    return realLstat(entry, options);
  });
  const vanished = await measureStorageUsage([file]);
  assert.equal(vanished.complete, false);
  assert.equal(vanished.reasons[0].code, 'ENOENT');
  await fs.writeFile(file, 'before');
  reads = 0;
  fs.lstat.mock.restore();
  t.mock.method(fs, 'lstat', async (entry, options) => {
    if (entry === file && ++reads === 2) await fs.writeFile(file, 'changed content');
    return realLstat(entry, options);
  });
  const changed = await measureStorageUsage([file]);
  assert.equal(changed.complete, false);
  assert.equal(changed.reasons[0].code, 'changed-object');
});

test('entry and time limits are explicit and stop traversal', async (t) => {
  const { root } = await fixture(t);
  await fs.writeFile(path.join(root, 'a'), 'a');
  await fs.writeFile(path.join(root, 'b'), 'b');
  const measured = await measureStorageUsage([root], { maxEntries: 1 });
  assert.equal(measured.complete, false);
  assert.equal(measured.entriesMeasured, 1);
  assert.equal(measured.reasons[0].code, 'entry-budget');
  const realLstat = fs.lstat;
  t.mock.method(fs, 'lstat', async (...args) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    return realLstat(...args);
  });
  const timed = await measureStorageUsage([root], { maxDurationMs: 1 });
  assert.equal(timed.complete, false);
  assert.equal(timed.entriesMeasured, 0);
  assert.ok(timed.reasons.some((reason) => reason.code === 'time-budget'));
});

test('directory replacement during open is incomplete and does not measure outside children', async (t) => {
  const { base, root } = await fixture(t);
  const outside = path.join(base, 'outside');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'secret'), 'unowned bytes');
  const realOpendir = fs.opendir;
  t.mock.method(fs, 'opendir', async (entry, options) => {
    if (entry === root) {
      await fs.rename(root, path.join(base, 'moved'));
      await fs.symlink(outside, root);
    }
    return realOpendir(entry, options);
  });
  const measured = await measureStorageUsage([root]);
  assert.equal(measured.complete, false);
  assert.equal(measured.reasons[0].code, 'changed-directory');
  assert.equal(measured.logicalBytes, 0);
  assert.equal(measured.regularFileEntries, 0);
});

test('reject invalid roots and options before touching the filesystem', async () => {
  for (const roots of [[], null, ['relative'], ['/'], ['/bad\0path'], [42], Array(1025).fill('/owned')]) {
    await assert.rejects(measureStorageUsage(roots), TypeError);
  }
  for (const options of [null, [], { unknown: 1 }, { maxEntries: 0 }, { maxEntries: Infinity },
    { maxEntries: 1.5 }, { maxDurationMs: NaN }, { maxDurationMs: -1 }, { maxDurationMs: 60_001 }]) {
    await assert.rejects(measureStorageUsage(['/owned'], options), TypeError);
  }
});

test('invalid and overflowing numeric telemetry cannot produce successful totals', async (t) => {
  const { root } = await fixture(t);
  const realLstat = fs.lstat;
  let blocks = -1n;
  t.mock.method(fs, 'lstat', async (entry, options) => {
    const info = await realLstat(entry, options);
    if (entry === root) info.blocks = blocks;
    return info;
  });
  const invalid = await measureStorageUsage([root]);
  assert.equal(invalid.complete, false);
  assert.equal(invalid.reasons[0].code, 'invalid-stat');
  blocks = BigInt(Number.MAX_SAFE_INTEGER);
  const overflow = await measureStorageUsage([root]);
  assert.equal(overflow.complete, false);
  assert.equal(overflow.reasons[0].code, 'numeric-overflow');
  assert.equal(overflow.allocatedBytesUpperBound, 0);
});
