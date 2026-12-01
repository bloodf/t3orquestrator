import test from 'node:test';
import assert from 'node:assert/strict';
import { storageGateResult, runStorageGateAdapter } from '../lib/commands/gate-run.mjs';
import { runStorageGate } from '../lib/native-storage-run.mjs';
import { consumeStorageResultHeader } from '../lib/native-storage-result.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const headSha = 'a'.repeat(40);
const supplied = () => ({ code: 0, timedOut: false, scope: { limitsVerified: true }, drain: { verified: true },
  gateResult: { verdict: 'pass', headSha, failures: [], flags: [{ kind: 'outside-paths', path: 'extra', detail: 'kept' }],
    steps: [{ name: 'checks', code: 0, durationMs: 1, tail: 'actual check' }], cleanup: 'inner retention until outer teardown' } });

test('authenticated complete outcomes preserve every finding and replace only obsolete inner retention', () => {
  const execution = supplied();
  const result = storageGateResult(execution, headSha);
  assert.equal(result.verdict, 'pass');
  assert.deepEqual(result.flags, execution.gateResult.flags);
  assert.deepEqual(result.steps, execution.gateResult.steps);
  assert.equal(result.cleanup, undefined);
  assert.deepEqual(result.storageExecution.drain, execution.drain);
});

test('authenticated failed checks remain failed and preserve complete failure details', () => {
  const execution = supplied(); execution.code = 1;
  execution.gateResult.verdict = 'fail'; execution.gateResult.failures.push('checks failed (exit 8)');
  const result = storageGateResult(execution, headSha);
  assert.equal(result.verdict, 'fail');
  assert.deepEqual(result.failures, ['checks failed (exit 8)']);
  assert.equal(result.reportingIncomplete, undefined);
});

test('missing result, mismatched identity, unknown drain and helper teardown failure retain uncertainty', () => {
  for (const change of [ { gateResult: undefined }, { code: 125 }, { timedOut: true },
    { drain: { verified: false } }, { scope: null },
    { gateResult: { ...supplied().gateResult, headSha: 'b'.repeat(40) } },
    { gateResult: { ...supplied().gateResult, flags: null } } ]) {
    const result = storageGateResult({ ...supplied(), ...change }, headSha);
    assert.equal(result.verdict, 'fail');
    assert.equal(result.reportingIncomplete, true);
  }
});

test('uncertain teardown keeps every authenticated finding and step while refusing PASS', () => {
  const execution = supplied(); execution.code = 125; execution.error = 'teardown uncertain';
  const result = storageGateResult(execution, headSha);
  assert.equal(result.verdict, 'fail');
  assert.equal(result.reportingIncomplete, true);
  assert.deepEqual(result.flags, execution.gateResult.flags);
  assert.deepEqual(result.steps, execution.gateResult.steps);
  assert.ok(result.failures.includes('teardown uncertain'));
  assert.equal(result.cleanup, execution.gateResult.cleanup);
});

test('production gate adapter aborts on real log write failure even when the signer returns PASS', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'storage-log-failure-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let aborted = false;
  const execute = (request) => runStorageGate(request, { execute: async (command, options) => {
    const match = command.match(/'(\{"unit":[^\n]*"resultAuth":\{[^\n]*?\}\})'/);
    assert.ok(match);
    const header = JSON.parse(match[1]);
    const sign = consumeStorageResultHeader(header);
    const frame = sign({ ...supplied().gateResult, materialized: true, directory: '/work/repo',
      workDir: '/work/repo/gate', logFile: '/work/repo/gate.log', exitCode: 0,
      authoritative: false, outerScopeRequired: true });
    options.onOutput(Buffer.from('actual check output\n'));
    aborted = options.signal.aborted;
    options.onOutput(frame);
    return supplied();
  } });
  const result = await runStorageGateAdapter({ repo: '/owned/source', headSha, baseSha: 'b'.repeat(40),
    runtimeProfile: 'native-pilot', storage: { bytes: 16777216, inodes: 512 },
    limits: { cpuPercent: 100, memoryBytes: 268435456, pids: 64 }, timeoutMs: 20000,
    job: { unit: { id: 'example' }, checks: { unit: 'true' } } }, directory, { execute });
  assert.equal(aborted, true);
  assert.equal(result.verdict, 'fail');
  assert.equal(result.reportingIncomplete, true);
  assert.match(result.failures.join('\n'), /native-storage-result-output-callback/);
});
