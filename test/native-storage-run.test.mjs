import test from 'node:test';
import assert from 'node:assert/strict';
import { runStorageGate } from '../lib/native-storage-run.mjs';

const options = () => ({ repo: "/owned/project '$(touch /escape)",
  headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), runtimeProfile: 'native-pilot',
  storage: { bytes: 16777216, inodes: 512 }, limits: { cpuPercent: 100, memoryBytes: 268435456, pids: 64 },
  timeoutMs: 20000, job: { unit: { id: 'example', evidence: 'test evidence' }, checks: { unit: 'test checks' } } });
const proved = (code = 0) => ({ code, timedOut: false, output: '{"verdict":"pass"}',
  scope: { limitsVerified: true }, drain: { verified: true } });

test('one enforced scope contains the stream producer and fixed installed whole-gate job', async () => {
  let calls = 0;
  const request = options();
  const result = await runStorageGate(request, { execute: async (command, o) => {
    calls++;
    assert.equal(o.cwd, request.repo);
    assert.deepEqual(o.limits, request.limits);
    assert.equal(o.timeoutMs, 20000);
    assert.match(command, /\/usr\/bin\/env' '-i'/);
    assert.match(command, /'GIT_CONFIG_GLOBAL=\/dev\/null'/);
    assert.match(command, /'core.hooksPath=\/dev\/null'/);
    assert.match(command, /'pack-objects' '--stdout' '--revs'/);
    assert.ok(command.includes("'/owned/project '\\''$(touch /escape)'"));
    assert.match(command, /native-storage-job\.mjs/);
    assert.ok(command.includes('/usr/local/lib/orq/runtime/bin/node'));
    assert.match(command, /\/usr\/bin\/sudo -n \/usr\/bin\/python3 -I -B \/usr\/local\/libexec\/orq\/native-storage\.py run$/);
    assert.equal((command.match(/sudo/g) ?? []).length, 1);
    return proved();
  } });
  assert.equal(calls, 1);
  assert.equal(result.code, 0);
  assert.equal(result.storage.lifetime, 'whole-job');
  assert.equal(result.storage.gateIntegrationQualified, false);
});

test('printed PASS cannot override command failure, missing limits, or unknown drain', async () => {
  assert.equal((await runStorageGate(options(), { execute: async () => proved(1) })).code, 1);
  for (const bad of [{ ...proved(), scope: null }, { ...proved(), drain: { verified: false } }]) {
    assert.equal((await runStorageGate(options(), { execute: async () => bad })).code, 125);
  }
});

test('one bounded output budget applies across the whole job and preserves abort/persistence callbacks', async () => {
  const controller = new AbortController();
  const onScope = async () => {};
  const kept = [];
  const result = await runStorageGate({ ...options(), maxLogBytes: 5, signal: controller.signal,
    onScope, onOutput: (bytes) => kept.push(Buffer.from(bytes)) }, { execute: async (_c, o) => {
    assert.equal(o.signal, controller.signal);
    assert.equal(o.onScope, onScope);
    o.onOutput(Buffer.from('abc')); o.onOutput(Buffer.from('defgh')); o.onOutput(Buffer.from('i'));
    return proved();
  } });
  assert.equal(Buffer.concat(kept).toString(), 'abcde');
  assert.equal(result.logIncomplete, true);
});

test('invalid or oversized headers and conflicting identities never enter a scope', async () => {
  let calls = 0;
  for (const mutation of [ { headSha: 'HEAD' }, { runtimeProfile: '../profile' },
    { storage: { bytes: 0, inodes: 1 } }, { maxLogBytes: 67108865 },
    { job: { headSha: 'c'.repeat(40) } }, { job: { targetDirectory: '/outside' } },
    { job: { checks: { unit: 'x'.repeat(40000) } } } ]) {
    await assert.rejects(runStorageGate({ ...options(), ...mutation }, { execute: async () => { calls++; return proved(); } }), TypeError);
  }
  assert.equal(calls, 0);
});
