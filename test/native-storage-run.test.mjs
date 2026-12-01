import test from 'node:test';
import assert from 'node:assert/strict';
import { runStorageGate } from '../lib/native-storage-run.mjs';
import { consumeStorageResultHeader } from '../lib/native-storage-result.mjs';
import { spawnSync } from 'node:child_process';

const options = () => ({ repo: "/owned/project '$(touch /escape)",
  headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), runtimeProfile: 'native-pilot',
  storage: { bytes: 16777216, inodes: 512 }, limits: { cpuPercent: 100, memoryBytes: 268435456, pids: 64 },
  timeoutMs: 20000, job: { unit: { id: 'example', evidence: 'test evidence' }, checks: { unit: 'test checks' } } });
function signed(command, overrides = {}) {
  const match = command.match(/'(\{"unit":[^\n]*"resultAuth":\{[^\n]*?\}\})'/);
  assert.ok(match, 'trusted first stdin header');
  const header = JSON.parse(match[1].replaceAll("'\\''", "'"));
  const sign = consumeStorageResultHeader(header);
  return sign({ verdict: 'pass', failures: [], flags: [],
    steps: [{ name: 'evidence', code: 0, durationMs: 1, tail: '' }], headSha: header.headSha,
    materialized: true, directory: '/work/repo', workDir: '/work/repo/gate', logFile: '/work/repo/gate.log',
    exitCode: 0, authoritative: false, outerScopeRequired: true, ...overrides });
}
const proved = (code = 0) => ({ code, timedOut: false, output: '{"verdict":"pass"}',
  scope: { limitsVerified: true }, drain: { verified: true } });

test('pinned Node flag prevents a workload signal from opening the signer inspector', () => {
  const script = `const inspector=require('node:inspector');if(process.execArgv.includes('--disable-sigusr1'))process.on('SIGUSR1',()=>{});process.kill(process.pid,'SIGUSR1');setTimeout(()=>{process.exitCode=inspector.url()?13:0},150)`;
  const run = (flags) => spawnSync(process.execPath, [...flags, '--inspect-port=127.0.0.1:0', '-e', script], {
    env: { ...process.env, NODE_OPTIONS: '' }, encoding: 'utf8', timeout: 3000, maxBuffer: 16384,
  });
  const vulnerable = run([]);
  assert.ifError(vulnerable.error);
  assert.equal(vulnerable.status, 13, 'control detects SIGUSR1 inspector activation');
  const hardened = run(['--disable-sigusr1']);
  assert.ifError(hardened.error);
  assert.equal(hardened.status, 0);
  assert.doesNotMatch(hardened.stderr, /Debugger listening/);
});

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
    assert.ok(command.includes('--disable-sigusr1'));
    assert.match(command, /\/usr\/bin\/sudo -n \/usr\/bin\/python3 -I -B \/usr\/local\/libexec\/orq\/native-storage\.py run$/);
    assert.equal((command.match(/sudo/g) ?? []).length, 1);
    o.onOutput(signed(command));
    return proved();
  } });
  assert.equal(calls, 1);
  assert.equal(result.code, 0);
  assert.equal(result.storage.lifetime, 'whole-job');
  assert.equal(result.storage.gateIntegrationQualified, false);
});

test('printed PASS and absent authenticated result refuse even with zero exit and proof', async () => {
  for (const code of [0, 1]) {
    const result = await runStorageGate(options(), { execute: async (_c, o) => {
      o.onOutput(Buffer.from('{"verdict":"pass","exitCode":0}\n'));
      return proved(code);
    } });
    assert.equal(result.code, 125);
    assert.equal(result.error, 'native-storage-result-missing');
    assert.equal(result.gateResult, undefined);
    assert.deepEqual(result.drain, { verified: true });
  }
});

test('signed PASS requires zero actual exit, verified limits and drain', async () => {
  for (const bad of [proved(1), { ...proved(), scope: null }, { ...proved(), drain: { verified: false } }]) {
    const result = await runStorageGate(options(), { execute: async (command, o) => {
      o.onOutput(signed(command)); return bad;
    } });
    assert.equal(result.code, 125);
    assert.match(result.error, /exit-mismatch|scope-unverified/);
  }
});

test('authenticated failure retains complete findings and actual nonzero exit', async () => {
  const failures = Array.from({ length: 24 }, (_, n) => `${n}: ${'failure'.repeat(400)}`);
  const flags = failures.map((detail) => ({ kind: 'test-weakened', path: 'a', detail }));
  const result = await runStorageGate(options(), { execute: async (command, o) => {
    o.onOutput(signed(command, { verdict: 'fail', exitCode: 1, failures, flags }));
    return proved(1);
  } });
  assert.equal(result.code, 1);
  assert.deepEqual(result.gateResult.failures, failures);
  assert.deepEqual(result.gateResult.flags, flags);
});

test('one bounded output budget applies across the whole job and preserves abort/persistence callbacks', async () => {
  const controller = new AbortController();
  const onScope = async () => {};
  const kept = [];
  const result = await runStorageGate({ ...options(), maxLogBytes: 5, signal: controller.signal,
    onScope, onOutput: (bytes) => kept.push(Buffer.from(bytes)) }, { execute: async (_c, o) => {
    assert.equal(o.signal.aborted, false);
    controller.abort();
    assert.equal(o.signal.aborted, true);
    assert.equal(o.onScope, onScope);
    o.onOutput(Buffer.from('abc')); o.onOutput(Buffer.from('defgh')); o.onOutput(Buffer.from('i'));
    return proved();
  } });
  assert.equal(Buffer.concat(kept).toString(), 'abcde');
  assert.equal(result.logIncomplete, true);
  assert.equal(result.code, 125);
  assert.equal(result.error, 'native-storage-result-output-limit');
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


test('authenticated incomplete raw log aborts the owned scope and refuses acceptance', async () => {
  const result = await runStorageGate(options(), { execute: async (command, o) => {
    o.onOutput(signed(command, { logIncomplete: true }));
    assert.equal(o.signal.aborted, true);
    return proved();
  } });
  assert.equal(result.code, 125);
  assert.equal(result.error, 'native-storage-result-log-incomplete');
  assert.equal(result.gateResult.logIncomplete, true);
});


test('raw output callback failure aborts and returns named refusal with drain proof', async () => {
  const result = await runStorageGate({ ...options(), onOutput: () => { throw new Error('cannot persist'); } }, {
    execute: async (_command, o) => {
      o.onOutput(Buffer.alloc(100, 120));
      assert.equal(o.signal.aborted, true);
      return proved();
    },
  });
  assert.equal(result.code, 125);
  assert.equal(result.error, 'native-storage-result-output-callback');
  assert.deepEqual(result.scope, { limitsVerified: true });
  assert.deepEqual(result.drain, { verified: true });
});
