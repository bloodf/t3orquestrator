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
