import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { liveReferences, sweepTmp, tmpfsInodesHigh } from '../lib/tmp-sweep.mjs';

const NOW = Date.now();
const HOUR = 60 * 60_000;
const noRefs = { paths: [], cmdlines: [] };

function root(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orq-sweep-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
// a top-level entry with a file inside, its mtime `hours` ago
function entry(dir, name, hours = 4) {
  const p = path.join(dir, name);
  fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(path.join(p, 'f'), 'x');
  const at = (NOW - hours * HOUR) / 1000;
  fs.utimesSync(p, at, at);
  return p;
}
const sweep = (dir, over = {}) => sweepTmp({ roots: [dir], uid: process.getuid(), now: NOW, refs: noRefs, ...over });

test('tmp sweep removes old, unreferenced entries this user owns', (t) => {
  const dir = root(t);
  const old = entry(dir, 'cofre-provision-1');
  const nested = entry(dir, 'inv-pg-2');
  fs.mkdirSync(path.join(nested, 'a', 'b'), { recursive: true });
  fs.writeFileSync(path.join(nested, 'a', 'b', 'g'), 'y');
  const at = (NOW - 4 * HOUR) / 1000;
  fs.utimesSync(nested, at, at); // only the top-level entry's mtime counts
  const r = sweep(dir);
  assert.deepEqual(r.removed.sort(), [old, nested].sort());
  assert.equal(r.denied, 0);
  assert.equal(fs.existsSync(old) || fs.existsSync(nested), false);
});

test('tmp sweep keeps recent, live-referenced, keep-listed and kept entries; never follows a link', (t) => {
  const dir = root(t);
  const outside = root(t);
  fs.writeFileSync(path.join(outside, 'precious'), 'p');
  const recent = entry(dir, 'recent', 1);
  const cwd = entry(dir, 'cwd-held');
  const arg = entry(dir, 'cmd-held');
  const kept = entry(dir, 'kept-project');
  const named = ['tmux-501', '.X11-unix', 'systemd-private-x', 'effect-proxy-abc', 'tsx-501', 'node-compile-cache', 'v8-compile-cache-501', '.com.google.Chrome.x', 'vscode-ipc', 't3-home', 'ssh-xyz', 'snap-private-tmp', '.font-unix', '.ICE-unix'].map((n) => entry(dir, n));
  const link = path.join(dir, 'link-out');
  fs.symlinkSync(outside, link);
  const at = (NOW - 4 * HOUR) / 1000;
  fs.lutimesSync(link, at, at);
  const gone = entry(dir, 'leaked');
  const r = sweep(dir, {
    keep: [path.join(kept, 'sub')],
    refs: { paths: [path.join(cwd, 'deep', 'file.log')], cmdlines: [`node --dir=${arg} run`] },
  });
  assert.deepEqual(r.removed.sort(), [link, gone].sort()); // the link itself goes, never what it points to
  for (const p of [recent, cwd, arg, kept, ...named]) assert.ok(fs.existsSync(p), p);
  assert.equal(fs.readFileSync(path.join(outside, 'precious'), 'utf8'), 'p');
});

test('tmp sweep keeps an entry holding a socket or FIFO at any depth', async (t) => {
  const dir = root(t);
  const proxy = entry(dir, 'proxy-x');
  fs.mkdirSync(path.join(proxy, 'deep'));
  const sock = path.join(proxy, 'deep', 's');
  const server = net.createServer();
  await new Promise((resolve) => server.listen(sock, resolve));
  t.after(() => server.close());
  const at = (NOW - 4 * HOUR) / 1000;
  fs.utimesSync(proxy, at, at);
  const r = sweep(dir);
  assert.deepEqual(r.removed, []);
  assert.ok(fs.existsSync(sock));
});

test('a socket bound by path in /proc/net/unix keeps its entry (Linux)', (t) => {
  const dir = root(t);
  const proxy = entry(dir, 'effect-x');
  const files = {
    '/proc/net/unix': `Num       RefCount Protocol Flags    Type St Inode Path\n0000: 00000002 00000000 00010000 0001 01 4242 ${proxy}/socket\n0000: 00000002 00000000 00010000 0001 01 4243 @abstract\n`,
    '/proc/7/cmdline': 'node\0server.js\0',
  };
  const refs = liveReferences({
    platform: 'linux',
    readFile: (p) => { if (p in files) return files[p]; throw Object.assign(new Error('gone'), { code: 'ENOENT' }); },
    readdir: (p) => (p === '/proc' ? ['7', 'self', 'net'] : p === '/proc/7/fd' ? ['0', '1'] : []),
    readlink: (p) => ({ '/proc/7/cwd': '/home/u', '/proc/7/fd/0': 'socket:[4242]', '/proc/7/fd/1': '/var/log/x (deleted)' })[p],
  });
  assert.deepEqual(refs.paths, [`${proxy}/socket`, '/home/u', '/var/log/x']);
  assert.deepEqual(refs.cmdlines, ['node server.js ']);
  assert.deepEqual(sweep(dir, { refs }).removed, []);
  assert.ok(fs.existsSync(proxy));
});

test('tmp sweep tolerates permission errors: it counts them, keeps going and never throws', (t) => {
  const dir = root(t);
  const locked = entry(dir, 'crm-locked');
  const free = entry(dir, 'crm-free');
  const denied = path.join(locked, 'f');
  const r = sweep(dir, {
    unlink: (p) => { if (p === denied) throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); fs.unlinkSync(p); },
  });
  assert.deepEqual(r.removed, [free]);
  assert.ok(r.denied >= 1);
  assert.ok(fs.existsSync(denied));
  // an unreadable root is a count too
  const r2 = sweepTmp({ roots: [dir], uid: process.getuid(), now: NOW, refs: noRefs, readdir: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); } });
  assert.deepEqual([r2.removed, r2.denied], [[], 1]);
});

test('another user\'s entry is never touched', (t) => {
  const dir = root(t);
  const p = entry(dir, 'theirs');
  const r = sweepTmp({ roots: [dir], uid: process.getuid() + 1, now: NOW, refs: noRefs });
  assert.deepEqual(r.removed, []);
  assert.ok(fs.existsSync(p));
});

test('tmpfsInodesHigh: only a tmpfs /tmp at 80% or more of its inodes', () => {
  const tmpfs = 0x01021994;
  assert.equal(tmpfsInodesHigh({ statfs: () => ({ type: tmpfs, files: 1000, ffree: 200 }) }), true);
  assert.equal(tmpfsInodesHigh({ statfs: () => ({ type: tmpfs, files: 1000, ffree: 201 }) }), false);
  assert.equal(tmpfsInodesHigh({ statfs: () => ({ type: 0xef53, files: 1000, ffree: 10 }) }), false);
  assert.equal(tmpfsInodesHigh({ statfs: () => { throw new Error('no'); } }), false);
});
