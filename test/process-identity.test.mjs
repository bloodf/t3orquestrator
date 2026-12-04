import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { processStart } from '../lib/leases.mjs';
import {
  identityOf, ownerDeath, parseLstart, processesUsing, startEpoch, startKey, LEGACY_START_SLACK_MS,
} from '../lib/process-identity.mjs';

const host = os.hostname();
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const two = (n) => String(n).padStart(2, '0');
const lstart = (d) => `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${String(d.getDate()).padStart(2)} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())} ${d.getFullYear()}`;

test('start identity is stable and the same whatever the caller locale or time zone', () => {
  const key = startKey(process.pid);
  assert.match(key, /^(ticks|epoch):\d+$/);
  assert.equal(startKey(process.pid), key);
  const epoch = startEpoch(process.pid);
  assert.ok(Math.abs(epoch - (Date.now() - process.uptime() * 1000)) < 5000, `${epoch}`);
  assert.equal(parseLstart('Fri Dec  4 03:21:42 2026', true), Date.UTC(2026, 11, 4, 3, 21, 42));
  assert.equal(parseLstart('Fr  4 Dez 03:21:42 2026', true), null);
});

test('a current record is dead only when the pid is gone or its start identity, or boot, differs', () => {
  const me = { host, pid: process.pid, start: processStart(process.pid), ...identityOf(process.pid) };
  assert.equal(ownerDeath(me), null);
  assert.equal(ownerDeath({ ...me, host: 'elsewhere' }, { alive: () => false }), null);
  assert.equal(ownerDeath(me, { alive: () => false }), 'pid absent');
  assert.equal(ownerDeath({ ...me, startKey: 'ticks:1' }), 'pid reused: start time differs');
  assert.equal(ownerDeath(me, { startKey: () => null }), null);
  assert.equal(ownerDeath({ ...me, boot: 'old-boot' }, { boot: 'new-boot' }), 'boot id differs');
});

test('a pid recorded in another PID namespace proves nothing', () => {
  const me = { host, pid: process.pid, start: 'x', startKey: 'ticks:1', pidns: 'pid:[1]' };
  assert.equal(ownerDeath(me, { alive: () => false, pidns: 'pid:[2]' }), null);
  assert.equal(ownerDeath(me, { alive: () => false, pidns: null }), null);
  assert.equal(ownerDeath(me, { alive: () => false, pidns: 'pid:[1]' }), 'pid absent');
});

test('a legacy record compares its lstart by epoch, with slack; an unparsable one proves nothing', () => {
  const started = new Date(startEpoch(process.pid));
  const legacy = { host, pid: process.pid, start: lstart(started) };
  assert.equal(ownerDeath(legacy), null);
  assert.equal(ownerDeath({ ...legacy, start: lstart(new Date(started.getTime() - LEGACY_START_SLACK_MS + 1000)) }), null);
  assert.equal(ownerDeath({ ...legacy, start: lstart(new Date(started.getTime() - 3600_000)) }), 'pid reused: start time differs');
  assert.equal(ownerDeath({ ...legacy, start: 'jeudi 4 déc. 2026' }), null);
});

test('processes using a directory: this process is found by an open fd; an unlistable answer is null', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orq-using-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(processesUsing(dir), []);
  const fd = fs.openSync(path.join(dir, 'held'), 'w');
  try { assert.deepEqual(processesUsing(dir), [process.pid]); } finally { fs.closeSync(fd); }
  // lsof reports a missing directory on stderr: not a proof that nothing uses it (Linux reads /proc instead)
  if (process.platform !== 'linux') assert.equal(processesUsing(path.join(dir, 'missing')), null);
});
