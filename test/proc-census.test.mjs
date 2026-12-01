import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { census } from '../maint/proc-census.mjs';

function fixture(names = ['1', '42', 'self']) {
  let index = 0;
  const state = { closed: false, inode: 7, reads: 0 };
  const io = {
    lstatSync(path) {
      assert.equal(path, '/proc');
      return { dev: 3, ino: state.inode, isDirectory: () => true };
    },
    statfsSync(path) { assert.equal(path, '/proc'); return { type: 0x9fa0 }; },
    opendirSync(path, options) {
      assert.equal(path, '/proc');
      assert.deepEqual(options, { bufferSize: 32 });
      return {
        readSync() {
          state.reads++;
          if (index === names.length) return null;
          return { name: names[index++], isDirectory() { throw new Error('PID must not be statted'); } };
        },
        closeSync() { state.closed = true; },
      };
    },
  };
  return { state, io };
}

test('streams only numeric kernel names without inspecting individual PIDs', () => {
  const { io, state } = fixture(['self', '1', '42', '0', '00', '42x', '../2', '7\n8']);
  const lines = [];
  census({ io, now: () => 0, emit: (line) => lines.push(line) });
  assert.deepEqual(lines, ['/proc/1\n', '/proc/42\n']);
  assert.equal(state.closed, true);
});

test('unknown procfs, unreadable root and directory-read errors refuse', () => {
  const a = fixture();
  a.io.statfsSync = () => ({ type: 0 });
  assert.throws(() => census({ io: a.io, now: () => 0, emit() {} }), /requires procfs/);
  const b = fixture();
  b.io.opendirSync = () => { throw new Error('unreadable'); };
  assert.throws(() => census({ io: b.io, now: () => 0, emit() {} }), /unreadable/);
  const c = fixture();
  const open = c.io.opendirSync;
  c.io.opendirSync = (...args) => ({ ...open(...args), readSync() { throw new Error('read failed'); } });
  assert.throws(() => census({ io: c.io, now: () => 0, emit() {} }), /read failed/);
  assert.equal(c.state.closed, true);
});

test('changed proc root and failed output refuse after closing the directory', () => {
  const a = fixture();
  assert.throws(() => census({ io: a.io, now: () => 0, emit() { a.state.inode++; } }), /root changed/);
  assert.equal(a.state.closed, true);
  const b = fixture();
  assert.throws(() => census({ io: b.io, now: () => 0, emit() { throw new Error('output failed'); } }), /output failed/);
  assert.equal(b.state.closed, true);
});

test('entry and cooperative time limits refuse rather than accept partial output', () => {
  const a = fixture();
  a.io.opendirSync = () => ({ readSync: () => ({ name: '123' }), closeSync() { a.state.closed = true; } });
  let writes = 0;
  assert.throws(() => census({ io: a.io, now: () => 0, emit() { writes++; } }), /census limit/);
  assert.equal(writes, 100000);
  assert.equal(a.state.closed, true);
  const b = fixture();
  let calls = 0;
  assert.throws(() => census({ io: b.io, now: () => calls++ ? 5000 : 0, emit() {} }), /census limit/);
  assert.equal(b.state.closed, true);
});

test('a vanished PID restarts the whole directory scan without losing its buffered peers', () => {
  const f = fixture();
  let opened = 0;
  let closed = 0;
  f.io.opendirSync = () => {
    const attempt = ++opened;
    let index = 0;
    return {
      readSync() {
        if (attempt === 1 && index === 1) throw Object.assign(new Error('PID exited'), {
          code: 'ENOENT', syscall: 'lstat', path: '/proc/555',
        });
        return index < 2 ? { name: ['1', '42'][index++] } : null;
      },
      closeSync() { closed++; },
    };
  };
  const lines = [];
  census({ io: f.io, now: () => 0, emit: (line) => lines.push(line) });
  assert.deepEqual(lines, ['/proc/1\n', '/proc/1\n', '/proc/42\n']);
  assert.equal(opened, 2);
  assert.equal(closed, 2);
});

test('repeated exits are bounded and unrelated errors never receive a fresh scan', () => {
  for (const [overrides, expected] of [[{}, 3], [{ code: 'EACCES' }, 1],
    [{ path: '/proc/sys/1' }, 1], [{ syscall: 'open' }, 1]]) {
    const f = fixture();
    let opened = 0;
    let closed = 0;
    const error = Object.assign(new Error('refused'), { code: 'ENOENT', syscall: 'lstat', path: '/proc/555', ...overrides });
    f.io.opendirSync = () => {
      opened++;
      return { readSync() { throw error; }, closeSync() { closed++; } };
    };
    assert.throws(() => census({ io: f.io, now: () => 0, emit() {} }), (e) => e === error);
    assert.equal(opened, expected);
    assert.equal(closed, expected);
  }
});

test('fresh scans share the original entry and time budgets', () => {
  const f = fixture();
  let opened = 0;
  let writes = 0;
  f.io.opendirSync = () => {
    const attempt = ++opened;
    let reads = 0;
    return {
      readSync() {
        if (attempt === 1 && ++reads === 99999) throw Object.assign(new Error('exit'), {
          code: 'ENOENT', syscall: 'lstat', path: '/proc/555',
        });
        return { name: '1' };
      }, closeSync() {},
    };
  };
  assert.throws(() => census({ io: f.io, now: () => 0, emit() { writes++; } }), /census limit/);
  assert.equal(opened, 2);
  assert.ok(writes <= 100000);
  let clock = 0;
  const timed = fixture();
  timed.io.opendirSync = () => ({ readSync() {
    clock = 5000;
    throw Object.assign(new Error('exit'), { code: 'ENOENT', syscall: 'lstat', path: '/proc/555' });
  }, closeSync() {} });
  assert.throws(() => census({ io: timed.io, now: () => clock, emit() {} }), /census limit/);
});

test('Linux CLI includes its own live PID and writes no diagnostics on success', { skip: process.platform !== 'linux' }, () => {
  const helper = fileURLToPath(new URL('../maint/proc-census.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [helper], { encoding: 'utf8', timeout: 7000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const lines = result.stdout.trim().split('\n');
  assert.ok(lines.includes(`/proc/${result.pid}`));
  assert.ok(lines.every((line) => /^\/proc\/[1-9][0-9]{0,9}$/.test(line)));
});
