import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as domain from '../lib/domain/lifecycle/state.mjs';
import * as ledger from '../lib/ledger.mjs';

const freeze = (value) => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
};

test('lifecycle replay is immutable and rejects integration before a passing gate', () => {
  const events = freeze([
    { type: 'plan-started', planId: 'example', baseSha: 'a'.repeat(40), integrationBranch: 'orq/example/integration' },
    { type: 'launched', unit: 'compile', attempt: 1, threadId: 'worker', key: 'local::example', tier: 1 },
    { type: 'thread-ended', unit: 'compile', status: 'completed' },
  ]);
  const state = freeze(domain.reduce(events));
  assert.equal(domain.unitOf(state, 'compile').state, 'gating');
  assert.throws(() => domain.apply(state, { type: 'integrated', unit: 'compile' }), /illegal transition/);
  const passed = domain.apply(state, { type: 'gated', unit: 'compile', attempt: 1, verdict: 'pass' });
  assert.equal(domain.unitOf(passed, 'compile').state, 'passed');
  assert.equal(domain.unitOf(state, 'compile').state, 'gating');
  assert.deepEqual(domain.reduce(events), state);
});

test('ledger keeps the existing lifecycle API as a compatibility facade', () => {
  for (const name of ['FINAL', 'initialUnit', 'emptyState', 'unitOf', 'doneUnits', 'apply', 'reduce']) {
    assert.equal(ledger[name], domain[name], name);
  }
  for (const name of ['assertNotArchiving', 'readState', 'readStateLocked', 'commitLocked', 'commit', 'authorsOf']) {
    assert.equal(typeof ledger[name], 'function', name);
  }
});

test('lifecycle state rules have no module dependencies or ambient I/O', () => {
  const source = readFileSync(new URL('../lib/domain/lifecycle/state.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /^\s*(?:import\s|export\s.*\bfrom\s)/m);
  assert.doesNotMatch(source, /\b(?:process|fetch|require|import)\s*[.(]/);
});
