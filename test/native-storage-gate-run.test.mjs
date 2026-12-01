import test from 'node:test';
import assert from 'node:assert/strict';
import { storageGateResult } from '../lib/commands/gate-run.mjs';

const headSha = 'a'.repeat(40);
const supplied = () => ({ code: 0, timedOut: false, scope: { limitsVerified: true }, drain: { verified: true },
  gateResult: { verdict: 'pass', headSha, failures: [], flags: [{ kind: 'outside-paths', path: 'extra', detail: 'kept' }],
    steps: [{ name: 'checks', code: 0, tail: 'actual check' }], cleanup: 'inner retention until outer teardown' } });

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
