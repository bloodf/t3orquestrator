import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readHostResourceCapacity, readBoundedResourceText, resourceExecutionStatus } from '../lib/resource-host.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

function fixture(overrides = {}) {
  const files = {
    '/proc/self/cgroup': '0::/parent/job\n',
    '/proc/self/mountinfo': '29 23 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
    '/proc/loadavg': '0.10 0.20 0.30 1/100 1234\n',
    '/proc/sys/kernel/threads-max': '1000\n',
    '/proc/sys/kernel/pid_max': '2000\n',
    '/proc/self/limits': 'Limit                     Soft Limit           Hard Limit           Units\nMax processes             800                  1000                 processes\n',
    '/sys/fs/cgroup/parent/pids.max': '300',
    '/sys/fs/cgroup/parent/pids.current': '280',
    '/sys/fs/cgroup/parent/memory.max': '1000',
    '/sys/fs/cgroup/parent/memory.current': '700',
    '/sys/fs/cgroup/parent/cpu.max': '200000 100000',
    '/sys/fs/cgroup/parent/job/pids.max': 'max',
    '/sys/fs/cgroup/parent/job/pids.current': '2',
    '/sys/fs/cgroup/parent/job/memory.max': 'max',
    '/sys/fs/cgroup/parent/job/memory.current': '100',
    '/sys/fs/cgroup/parent/job/cpu.max': 'max 100000',
    ...overrides,
  };
  return {
    platform: 'linux', availableParallelism: () => 8, freemem: () => 5000, loadavg: () => [0],
    readFile: async (file) => {
      if (files[file] === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return files[file];
    },
  };
}

test('Linux snapshots account for ancestor limits even when the leaf is unlimited', async () => {
  assert.deepEqual(await readHostResourceCapacity(fixture()), { cpu: 2, ramBytes: 300, pids: 20 });
});

test('kernel process-limit padding preserves the exact numeric limits', async () => {
  const deps = fixture({ '/proc/self/limits': 'Max processes             800                  1000                 processes \t\nMax open files            1024                 4096                 files\n' });
  assert.deepEqual(await readHostResourceCapacity(deps), { cpu: 2, ramBytes: 300, pids: 20 });
});

test('a complete large kernel mount table still identifies the unique cgroup mount', async () => {
  const ordinary = '42 23 0:27 / /ordinary-mount rw - tmpfs tmpfs rw\n';
  const mountinfo = ordinary.repeat(5000) + '29 23 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n';
  assert.ok(Buffer.byteLength(mountinfo) > 65536);
  assert.deepEqual(await readHostResourceCapacity(fixture({ '/proc/self/mountinfo': mountinfo })), { cpu: 2, ramBytes: 300, pids: 20 });
});

test('native resource reads enforce byte bounds and reject malformed text before parsing', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'resource-reader-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'reading');
  await fs.writeFile(file, Buffer.alloc(65, 120));
  await assert.rejects(readBoundedResourceText(file, 64), /oversized/);
  assert.equal((await readBoundedResourceText(file, 65)).length, 65);
  await fs.writeFile(file, Buffer.from([0xff]));
  await assert.rejects(readBoundedResourceText(file, 64));
  for (const bound of [0, -1, 1.5, 1048577]) await assert.rejects(readBoundedResourceText(file, bound), TypeError);
  await assert.rejects(readHostResourceCapacity(fixture({ '/proc/self/mountinfo': 'x'.repeat(1048577) })), /oversized/);
  await assert.rejects(readHostResourceCapacity(fixture({ '/proc/self/limits': 'Max processes\n800 1000 processes' })), /Max processes/);
});

test('OS limits and real-UID limit conservatively bound tasks, independent of configured pool caps', async () => {
  for (const [file, text] of [
    ['/proc/sys/kernel/threads-max', '105'],
    ['/proc/sys/kernel/pid_max', '405'],
    ['/proc/self/limits', 'Max processes 105 1000 processes'],
  ]) {
    assert.equal((await readHostResourceCapacity(fixture({ [file]: text }))).pids, 5);
  }
  const deps = fixture();
  deps.freemem = () => 40;
  deps.availableParallelism = () => 1;
  deps.loadavg = () => [0.25];
  assert.deepEqual(await readHostResourceCapacity(deps), { cpu: 0, ramBytes: 40, pids: 20 });
});

test('exhausted cgroup resources report zero headroom', async () => {
  assert.deepEqual(await readHostResourceCapacity(fixture({
    '/sys/fs/cgroup/parent/pids.current': '301',
    '/sys/fs/cgroup/parent/memory.current': '1001',
    '/sys/fs/cgroup/parent/cpu.max': '50000 100000',
  })), { cpu: 0, ramBytes: 0, pids: 0 });
});

test('required OS and cgroup files must be present and valid', async () => {
  const cases = [
    ['/proc/sys/kernel/threads-max', undefined],
    ['/proc/sys/kernel/pid_max', '9007199254740992'],
    ['/proc/loadavg', '0.1 0.2 0.3 1/unknown 1'],
    ['/proc/self/limits', 'Max processes unknown unlimited processes'],
    ['/sys/fs/cgroup/parent/pids.max', '-1'],
    ['/sys/fs/cgroup/parent/pids.current', '2.5'],
    ['/sys/fs/cgroup/parent/memory.max', undefined],
    ['/sys/fs/cgroup/parent/memory.current', 'NaN'],
    ['/sys/fs/cgroup/parent/cpu.max', '100 0'],
    ['/sys/fs/cgroup/parent/job/cpu.max', 'max 100 extra'],
  ];
  for (const [file, value] of cases) await assert.rejects(readHostResourceCapacity(fixture({ [file]: value })), undefined, file);
});

test('v1, hybrid, partial mounts, malformed paths and unknown platforms refuse explicitly', async () => {
  for (const membership of ['2:pids:/job', '0::/job\n2:pids:/job', '0::/parent/../job']) {
    await assert.rejects(readHostResourceCapacity(fixture({ '/proc/self/cgroup': membership })), /cgroup/);
  }
  await assert.rejects(readHostResourceCapacity(fixture({ '/proc/self/mountinfo': '29 23 0:26 /hidden /sys/fs/cgroup rw - cgroup2 cgroup rw' })), /hidden.*ancestry/);
  for (const platform of ['darwin', 'win32', 'freebsd']) {
    await assert.rejects(readHostResourceCapacity({ platform }), new RegExp(`resource-host-unsupported:${platform}`));
    assert.equal(resourceExecutionStatus(platform).enforced, false);
    assert.match(resourceExecutionStatus(platform).reason, new RegExp(platform));
  }
  assert.match(resourceExecutionStatus('linux').reason, /T3 launch.*descendant scope.*drain/);
});

test('changing cgroup membership refuses a stale snapshot', async () => {
  const deps = fixture();
  const read = deps.readFile;
  let n = 0;
  deps.readFile = (file) => file === '/proc/self/cgroup' && n++ > 0 ? '0::/moved' : read(file);
  await assert.rejects(readHostResourceCapacity(deps), /membership changed/);
});

