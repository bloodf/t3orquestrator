import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createStorageResultAuthority, consumeStorageResultHeader, RESULT_PREFIX, RESULT_BYTES, RESULT_WIRE_BYTES } from '../lib/native-storage-result.mjs';

const specification = () => ({ headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), unit: { id: 'u', paths: ['**'], evidence: 'true' }, checks: {} });
const result = (extra = {}) => ({ verdict: 'pass', failures: [], flags: [],
  steps: [{ name: 'evidence', code: 0, durationMs: 1, tail: '' }], headSha: 'a'.repeat(40),
  materialized: true, directory: '/work/repo', workDir: '/work/repo/gate', logFile: '/work/repo/gate.log',
  exitCode: 0, authoritative: false, outerScopeRequired: true, ...extra });
function pair(extra = {}) {
  const chunks = [], invalid = [];
  const authority = createStorageResultAuthority(specification(), { maxLogBytes: 1024, onOutput: (b) => chunks.push(b), onInvalid: (e) => invalid.push(e), ...extra });
  const header = JSON.parse(authority.header());
  const sign = consumeStorageResultHeader(header);
  assert.equal(header.resultAuth, undefined);
  return { authority, sign, chunks, invalid };
}
function rewrite(wire, change, key) {
  const line = wire.subarray(RESULT_PREFIX.length).toString().trim();
  const [encoded, signature] = line.split('.');
  const payload = JSON.parse(Buffer.from(encoded, 'base64'));
  change(payload);
  const bytes = Buffer.from(JSON.stringify(payload));
  return Buffer.concat([RESULT_PREFIX, Buffer.from(`${bytes.toString('base64')}.${key ? createHmac('sha256', Buffer.from(key, 'hex')).update(bytes).digest('hex') : signature}\n`)]);
}

test('full flags, failures, step tails and optional properties survive byte-at-a-time transport', () => {
  const { authority, sign, chunks } = pair();
  const expected = result({ verdict: 'fail', exitCode: 1, setupFailed: true, cleanup: 'scope retained', logIncomplete: true,
    flags: Array.from({ length: 32 }, (_, n) => ({ kind: 'test-weakened', path: `file-${n}`, detail: 'detail'.repeat(500) })),
    failures: Array.from({ length: 30 }, (_, n) => `${n}: ${'failure'.repeat(400)}`),
    steps: [{ name: 'setup', code: 1, durationMs: 12.25, tail: 'tail'.repeat(3000), tailTruncated: true }] });
  const wire = sign(expected);
  authority.push(Buffer.from('raw without newline'));
  for (const byte of wire) authority.push(Buffer.from([byte]));
  assert.deepEqual(authority.finish(), { gateResult: expected });
  assert.equal(Buffer.concat(chunks).toString(), 'raw without newline');
});

test('tampered, forged, replayed, missing, duplicate, truncated and oversized records refuse', () => {
  const cases = [
    ['authentication', (wire) => rewrite(wire, (p) => { p.gateResult.verdict = 'fail'; })],
    ['authentication', (wire) => Buffer.from(wire.toString().replace(/\.[a-f0-9]{64}\n$/, `.${'0'.repeat(64)}\n`))],
    ['duplicate', (wire) => Buffer.concat([wire, wire])],
    ['truncated', (wire) => wire.subarray(0, -1)],
    ['truncated', (wire) => Buffer.concat([wire, RESULT_PREFIX.subarray(0, -1)])],
    ['oversized', () => Buffer.concat([RESULT_PREFIX, Buffer.alloc(RESULT_WIRE_BYTES, 65)])],
    ['missing', () => Buffer.from('{"verdict":"pass"}\n')],
    ['authentication', () => pair().sign(result())],
    ['invalid-record', (wire) => { const copy = Buffer.from(wire); copy[RESULT_PREFIX.length] |= 128; return copy; }],
  ];
  for (const [name, alter] of cases) {
    const { authority, sign, invalid } = pair({ maxLogBytes: 2 * RESULT_WIRE_BYTES });
    authority.push(alter(sign(result())));
    const r = authority.finish();
    assert.match(r.error, new RegExp(name), name);
    assert.equal(r.gateResult, undefined);
    assert.equal(invalid.length, 1);
  }
});

test('even correctly signed payloads must bind nonce, head, base, exact job and schema', () => {
  for (const change of [
    (p) => { p.nonce = '0'.repeat(64); },
    (p) => { p.identity.headSha = 'c'.repeat(40); },
    (p) => { p.identity.baseSha = 'c'.repeat(40); },
    (p) => { p.identity.jobDigest = '0'.repeat(64); },
    (p) => { p.gateResult.flags = {}; },
    (p) => { p.gateResult.steps[0].tail = 42; },
    (p) => { delete p.gateResult.failures; },
    (p) => { p.gateResult.unvalidated = true; },
  ]) {
    const authority = createStorageResultAuthority(specification(), { maxLogBytes: 1024 });
    const header = JSON.parse(authority.header()), key = header.resultAuth.key;
    const sign = consumeStorageResultHeader(header);
    authority.push(rewrite(sign(result()), change, key));
    assert.match(authority.finish().error, /identity|schema/);
  }
});

test('raw prefix and proof have separate bounded budgets; overflow aborts once', () => {
  const p = pair({ maxLogBytes: 5 });
  p.authority.push(Buffer.from('abcde'));
  const wire = p.sign(result());
  p.authority.push(wire);
  assert.deepEqual(p.authority.finish(), { gateResult: result() });
  assert.equal(Buffer.concat(p.chunks).toString(), 'abcde');
  const bad = pair({ maxLogBytes: 5 });
  bad.authority.push(Buffer.alloc(RESULT_WIRE_BYTES + 6));
  bad.authority.push(Buffer.alloc(1));
  assert.equal(bad.authority.finish().error, 'native-storage-result-output-limit');
  assert.equal(bad.invalid.length, 1);
  const raw = pair({ maxLogBytes: 5 });
  raw.authority.push(Buffer.alloc(30, 120));
  assert.equal(raw.authority.finish().error, 'native-storage-result-output-limit');
  assert.equal(Buffer.concat(raw.chunks).toString(), 'xxxxx');
});

test('overlarge full result refuses instead of truncating findings or returning READY', () => {
  const { sign } = pair();
  assert.throws(() => sign(result({ flags: [{ kind: 'test-weakened', path: 'a', detail: 'x'.repeat(RESULT_BYTES) }] })), /oversized/);
  assert.throws(() => sign(result()), /already-signed/);
});

test('fresh authorities expose no key property and produce different single-use headers', () => {
  const a = pair(), b = pair();
  assert.deepEqual(Object.keys(a.authority).sort(), ['finish', 'header', 'push']);
  assert.notEqual(a.authority.header(), b.authority.header());
  for (const auth of [undefined, {}, { protocol: 'orq-storage-result-v1', key: 'secret', nonce: '0'.repeat(64) }]) {
    assert.throws(() => consumeStorageResultHeader({ ...specification(), resultAuth: auth }), /^Error: native-storage-result-invalid-auth-header$/);
  }
});


test('final proof arrives beyond a full 64 MiB raw prefix without growing the raw budget', () => {
  const limit = 64 * 1024 * 1024;
  let kept = 0;
  const authority = createStorageResultAuthority(specification(), { maxLogBytes: limit, onOutput: (b) => { kept += b.length; } });
  const sign = consumeStorageResultHeader(JSON.parse(authority.header()));
  const chunk = Buffer.alloc(1024 * 1024, 120);
  for (let n = 0; n < 64; n++) authority.push(chunk);
  authority.push(sign(result()));
  assert.deepEqual(authority.finish(), { gateResult: result() });
  assert.equal(kept, limit);
});
