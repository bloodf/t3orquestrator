import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectGateArtifact } from '../lib/commands/gate-artifacts.mjs';

test('missing ownership remains unknown and inspection never creates scratch', () => {
  const result = inspectGateArtifact('/nonexistent-orq-inspection', '/nonexistent-orq-inspection/.orq/gate/unit');
  assert.equal(result.status, 'UNKNOWN');
  assert.match(result.reason, /missing or ambiguous/);
  assert.equal(result.missingProof.length, 1);
});
