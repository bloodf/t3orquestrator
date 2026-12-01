import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runNativeScope } from '../lib/native-scope.mjs';

const limits = { cpuPercent: 25, memoryBytes: 67108864, pids: 16 };
const invocationId = 'a'.repeat(32);
const helper = fileURLToPath(new URL('../lib/native-scope-child.mjs', import.meta.url));
function fixture({ badMemory = false, populated = false, missing = false, removed = false,
  identityChanges = false, onRead } = {}) {
  let killed = false, resident, runtime = '0s';
  const calls = [];
  const unit = 'orq-native-test.scope';
  const group = `/user.slice/user-1000.slice/user@1000.service/app.slice/${unit}`;
  return {
    calls,
    io: {
      platform: 'linux', uuid: () => 'test',
      async membership(pid) { assert.equal(pid, resident.pid); return `0::${group}`; },
      spawn(executable, args, options) {
        calls.push({ executable, args, options });
        runtime = args.find((value) => value.startsWith('--property=RuntimeMaxSec=')).split('=').at(-1);
        resident = spawn(process.execPath, [helper], { ...options, detached: true });
        return resident;
      },
      async execute(executable, args) {
        calls.push({ executable, args });
        if (args.includes('show')) return { stdout: `Id=${unit}\nInvocationID=${invocationId}\nControlGroup=${group}\nActiveState=active\nSubState=running\nMemoryMax=67108864\nMemorySwapMax=0\nTasksMax=16\nCPUQuotaPerSecUSec=250ms\nRuntimeMaxUSec=${runtime}\nKillSignal=9\nKillMode=control-group\n` };
        if (args.includes('kill')) {
          killed = true;
          try { process.kill(-resident.pid, 'SIGKILL'); } catch {}
        }
        return { stdout: '' };
      },
      async openCgroup(path) {
        assert.equal(path, `/sys/fs/cgroup${group}`);
        return {
          async stat() { return { dev: 7, ino: killed && identityChanges ? 43 : 42,
            nlink: killed && removed ? 0 : 2, isDirectory: () => true }; },
          async statfs() { return { type: 0x63677270 }; },
          async read(name) {
            await onRead?.(name);
            if (killed && missing) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
            return { 'memory.max': badMemory ? 'max' : '67108864', 'memory.swap.max': '0', 'pids.max': '16',
              'cpu.max': '25000 100000', 'cgroup.events': `populated ${killed && !populated ? 0 : 1}\nfrozen 0` }[name];
          },
          async close() {},
        };
      },
    },
  };
}
const options = { limits, timeoutMs: 1000, startupMs: 1000, drainMs: 80 };

test('unsupported platform and invalid limits never launch', async () => {
  let launches = 0;
  const io = { platform: 'darwin', spawn: () => launches++ };
  const unsupported = await runNativeScope('exit 0', { ...options, io });
  assert.equal(unsupported.error, 'native-scope-unsupported');
  assert.equal(unsupported.drain.verified, false);
  const invalid = await runNativeScope('exit 0', { ...options, limits: { ...limits, pids: 0 }, io: { ...io, platform: 'linux' } });
  assert.equal(invalid.error, 'native-scope-invalid-options');
  assert.equal(launches, 0);
});

test('payload waits until verified files; bounded diagnostics and streamed output stay separate', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'orq-native-test-'));
  const marker = join(directory, 'released');
  const output = [];
  let reads = 0;
  const f = fixture({ onRead: async () => {
    reads++;
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
  } });
  // The cgroup.events read happens after release; only assert at limit reads.
  const open = f.io.openCgroup;
  f.io.openCgroup = async (path) => {
    const handle = await open(path);
    const read = handle.read;
    handle.read = (name) => name === 'cgroup.events' ? Promise.resolve('populated 0') : read(name);
    return handle;
  };
  try {
    const result = await runNativeScope(`printf yes > '${marker}'; printf 'abcdefghij'; printf 'klmnop' >&2`,
      { ...options, io: f.io, maxOutputBytes: 8, onOutput: (chunk) => output.push(chunk) });
    assert.equal(result.code, 0);
    assert.equal(await readFile(marker, 'utf8'), 'yes');
    assert.equal(reads, 4);
    assert.equal(result.output, 'ijklmnop');
    assert.equal(Buffer.concat(output).toString(), 'abcdefghijklmnop');
    assert.equal(result.drain.method, 'cgroup-v2-populated-zero');
    assert.equal(result.drain.invocationId, invocationId);
    assert.equal(result.scope.limitsVerified, true);
    assert.equal(result.drain.evidence.events, 'populated 0');
    assert.deepEqual(result.drain.cgroupIdentity, { dev: 7, ino: 42 });
    assert.ok(f.calls[0].args.includes('--property=CPUQuota=25%'));
    assert.ok(f.calls.some((call) => call.args.includes('--kill-whom=all')));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('mismatched actual limit blocks payload even if systemd property matches', async () => {
  const f = fixture({ badMemory: true });
  let output = '';
  const result = await runNativeScope('printf SHOULD_NOT_RUN', { ...options, io: f.io, onOutput: (chunk) => { output += chunk; } });
  assert.equal(result.error, 'native-scope-limits-failed');
  assert.equal(result.scope.limitsVerified, false);
  assert.equal(result.code, 125);
  assert.equal(output, '');
  assert.equal(result.drain.verified, true);
});

for (const [name, state] of [
  ['live descendants', { populated: true }],
  ['missing event file', { missing: true }],
  ['replaced cgroup identity', { identityChanges: true }],
]) {
  test(`leader exit does not prove drain with ${name}`, async () => {
    const f = fixture(state);
    const result = await runNativeScope('exit 0', { ...options, io: f.io });
    assert.equal(result.drain.verified, false);
    assert.equal(result.code, 125);
    assert.equal(result.error, 'native-scope-drain-unverified');
  });
}

test('removed pinned cgroup-v2 inode proves terminal identity', async () => {
  const f = fixture({ removed: true, missing: true });
  const result = await runNativeScope('exit 7', { ...options, io: f.io });
  assert.equal(result.code, 7);
  assert.equal(result.drain.method, 'cgroup-v2-removed');
  assert.equal(result.drain.cgroupIdentity.ino, 42);
  assert.equal(result.drain.evidence.nlink, 0);
});

test('kernfs deletion proof works when the pinned inode retains nlink=2', async () => {
  const f = fixture({ missing: true });
  const open = f.io.openCgroup;
  f.io.openCgroup = async (path) => ({ ...await open(path), deletedLink: async () => `${path} (deleted)` });
  const result = await runNativeScope('exit 0', { ...options, io: f.io });
  assert.equal(result.code, 0);
  assert.equal(result.drain.method, 'cgroup-v2-removed');
  assert.equal(result.drain.evidence.nlink, 2);
  assert.match(result.drain.evidence.deletedLink, /\.scope \(deleted\)$/);
});

test('swap must be disabled before any payload release', async () => {
  const f = fixture();
  const open = f.io.openCgroup;
  f.io.openCgroup = async (path) => {
    const g = await open(path);
    return { ...g, read: (name) => name === 'memory.swap.max' ? Promise.resolve('max') : g.read(name) };
  };
  const result = await runNativeScope('printf MUST_NOT_RUN', { ...options, io: f.io });
  assert.equal(result.error, 'native-scope-limits-failed');
  assert.equal(result.scope.limitsVerified, false);
  assert.equal(result.output, '');
  assert.ok(f.calls[0].args.includes('--property=MemorySwapMax=0'));
});

test('scope identity persistence completes before payload release and failures refuse execution', async () => {
  const f = fixture();
  let saved;
  const result = await runNativeScope('printf persisted', { ...options, io: f.io,
    onScope: async (scope) => {
      assert.equal(scope.runtimeMaxMs, 3000);
      assert.equal(scope.limitsVerified, true);
      assert.equal(scope.invocationId, invocationId);
      saved = structuredClone(scope);
      await new Promise((resolve) => setTimeout(resolve, 10));
    } });
  assert.equal(result.code, 0);
  assert.deepEqual(saved, result.scope);
  assert.equal(result.output, 'persisted');
  const failed = await runNativeScope('printf MUST_NOT_RUN', { ...options, io: fixture().io,
    onScope: async () => { throw new Error('disk write failed'); } });
  assert.equal(failed.code, 125);
  assert.equal(failed.output, '');
  assert.equal(failed.drain.verified, true);
});

test('missing systemd-owned runtime limit refuses payload', async () => {
  const f = fixture();
  const execute = f.io.execute;
  f.io.execute = async (...args) => {
    const result = await execute(...args);
    return { ...result, stdout: result.stdout.replace(/RuntimeMaxUSec=\d+s/, 'RuntimeMaxUSec=infinity') };
  };
  const result = await runNativeScope('printf MUST_NOT_RUN', { ...options, io: f.io });
  assert.equal(result.error, 'native-scope-limits-failed');
  assert.equal(result.output, '');
});

test('timeout kills the entire scope and still requires drain', async () => {
  const f = fixture();
  const result = await runNativeScope('sleep 30', { ...options, timeoutMs: 60, io: f.io });
  assert.equal(result.timedOut, true);
  assert.equal(result.code, 125);
  assert.equal(result.drain.verified, true);
  assert.ok(f.calls.some((call) => call.args.includes('--signal=SIGKILL')));
});

test('abort kills scope; an already aborted request never launches', async () => {
  const f = fixture();
  const controller = new AbortController();
  const result = await runNativeScope('printf START; sleep 30', { ...options,
    signal: controller.signal, io: f.io, onOutput: () => controller.abort() });
  assert.equal(result.code, 125);
  assert.equal(result.drain.verified, true);
  const before = f.calls.length;
  const aborted = await runNativeScope('exit 0', { ...options, signal: controller.signal, io: f.io });
  assert.equal(aborted.error, 'native-scope-aborted');
  assert.equal(f.calls.length, before);
});

 test('helper outside verified cgroup never receives payload', async () => {
  const f = fixture();
  f.io.membership = async () => '0::/another.scope';
  let output = '';
  const result = await runNativeScope('printf SHOULD_NOT_RUN', { ...options, io: f.io,
    onOutput: (chunk) => { output += chunk; } });
  assert.equal(result.error, 'native-scope-limits-failed');
  assert.equal(output, '');
});
