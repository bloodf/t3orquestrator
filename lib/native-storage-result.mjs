import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const RESULT_BYTES = 256 * 1024;
export const RESULT_PREFIX = Buffer.from('\x1eORQ-STORAGE-RESULT-v1 ');
export const RESULT_WIRE_BYTES = RESULT_PREFIX.length + Math.ceil(RESULT_BYTES / 3) * 4 + 66;
const PROTOCOL = 'orq-storage-result-v1';
const hex = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const fields = (v, required, optional = []) => object(v)
  && required.every((k) => Object.hasOwn(v, k))
  && Object.keys(v).every((k) => required.includes(k) || optional.includes(k));
const string = (v) => typeof v === 'string';
const sha = (v) => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v);
const digest = (specification) => createHash('sha256').update(JSON.stringify(specification)).digest('hex');
const identity = (specification) => ({ headSha: specification.headSha, baseSha: specification.baseSha, jobDigest: digest(specification) });
const mac = (key, bytes) => createHmac('sha256', key).update(bytes).digest();

// This schema is the full result of runStorageGateJob, without diagnostic slicing.
function validResult(r, expected) {
  return fields(r, ['verdict', 'failures', 'flags', 'steps', 'headSha', 'materialized', 'directory', 'workDir', 'logFile', 'exitCode', 'authoritative', 'outerScopeRequired'], ['setupFailed', 'cleanup', 'logIncomplete'])
    && ['pass', 'fail', 'no-evidence'].includes(r.verdict) && r.headSha === expected.headSha
    && r.exitCode === (r.verdict === 'pass' ? 0 : 1)
    && Array.isArray(r.failures) && r.failures.every(string)
    && (r.verdict === 'fail' ? r.failures.length > 0 : r.failures.length === 0)
    && Array.isArray(r.flags) && r.flags.every((f) => fields(f, ['kind', 'path', 'detail']) && [f.kind, f.path, f.detail].every(string))
    && Array.isArray(r.steps) && r.steps.every((s) => fields(s, ['name', 'code', 'durationMs', 'tail'], ['tailTruncated'])
      && ['setup', 'setup (retry)', 'evidence', 'evidence (retry)', 'checks', 'checks (retry)'].includes(s.name)
      && Number.isInteger(s.code) && s.code >= 0 && s.code <= 255
      && Number.isFinite(s.durationMs) && s.durationMs >= 0 && string(s.tail)
      && (s.tailTruncated === undefined || typeof s.tailTruncated === 'boolean'))
    && r.materialized === (r.steps.length > 0)
    && (r.verdict !== 'pass' || r.materialized)
    && [r.directory, r.workDir, r.logFile].every((v) => string(v) && v.startsWith('/'))
    && r.authoritative === false && r.outerScopeRequired === true
    && ['setupFailed', 'logIncomplete'].every((k) => r[k] === undefined || typeof r[k] === 'boolean')
    && (r.cleanup === undefined || string(r.cleanup));
}

/** Private per-run authority. The key is delivered only in the first job stdin header. */
export function createStorageResultAuthority(specification, { maxLogBytes, onOutput, onInvalid, onResult } = {}) {
  const key = randomBytes(32), nonce = randomBytes(32).toString('hex');
  const expected = identity(specification);
  let pending = Buffer.alloc(0), inRecord = false, records = 0, result, error;
  let recordParts = [], recordBytes = 0;
  let total = 0, rawBytes = 0;
  const fail = (name) => { if (!error) { error = `native-storage-result-${name}`; onInvalid?.(error); } };
  const raw = (bytes) => {
    const kept = bytes.subarray(0, Math.max(0, maxLogBytes - rawBytes));
    rawBytes += bytes.length;
    if (kept.length) {
      try { onOutput?.(kept); } catch { fail('output-callback'); }
    }
    if (rawBytes > maxLogBytes) fail('output-limit');
  };
  const readRecord = (line) => {
    records++;
    if (records !== 1) return fail('duplicate');
    const text = line.toString('latin1');
    if (!/^[A-Za-z0-9+/]+={0,2}\.[a-f0-9]{64}$/.test(text)) return fail('invalid-record');
    const split = text.lastIndexOf('.');
    const bytes = Buffer.from(text.slice(0, split), 'base64');
    if (bytes.length > RESULT_BYTES || bytes.toString('base64') !== text.slice(0, split)) return fail('oversized-or-invalid');
    if (!timingSafeEqual(mac(key, bytes), Buffer.from(text.slice(split + 1), 'hex'))) return fail('authentication');
    try {
      const payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (!fields(payload, ['protocol', 'nonce', 'identity', 'gateResult']) || payload.protocol !== PROTOCOL || payload.nonce !== nonce
          || !fields(payload.identity, ['headSha', 'baseSha', 'jobDigest'])
          || Object.keys(expected).some((k) => payload.identity[k] !== expected[k])) return fail('identity');
      if (!validResult(payload.gateResult, expected)) return fail('schema');
      result = payload.gateResult;
      onResult?.(result);
    } catch { fail('invalid-payload'); }
  };
  return {
    header() {
      return JSON.stringify({ ...specification, resultAuth: { protocol: PROTOCOL, key: key.toString('hex'), nonce } });
    },
    push(chunk) {
      if (error) return;
      if (!(chunk instanceof Uint8Array)) return fail('invalid-stream');
      total += chunk.length;
      if (total > maxLogBytes + RESULT_WIRE_BYTES) return fail('output-limit');
      let bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      for (;;) {
        if (!inRecord) {
          bytes = Buffer.concat([pending, bytes]);
          pending = Buffer.alloc(0);
          const at = bytes.indexOf(RESULT_PREFIX);
          if (at < 0) {
            let keep = 0;
            for (let size = Math.min(bytes.length, RESULT_PREFIX.length - 1); size > 0; size--) {
              if (bytes.subarray(-size).equals(RESULT_PREFIX.subarray(0, size))) { keep = size; break; }
            }
            raw(bytes.subarray(0, bytes.length - keep));
            pending = Buffer.from(bytes.subarray(bytes.length - keep));
            return;
          }
          raw(bytes.subarray(0, at));
          if (error) return;
          bytes = bytes.subarray(at + RESULT_PREFIX.length);
          inRecord = true;
        }
        const end = bytes.indexOf(10);
        const part = end < 0 ? bytes : bytes.subarray(0, end);
        recordBytes += part.length;
        if (recordBytes > RESULT_WIRE_BYTES - RESULT_PREFIX.length - 1) return fail('oversized');
        if (part.length) {
          // Fixed blocks keep memory and copying linear even for one-byte chunks.
          let offset = 0;
          while (offset < part.length) {
            const position = recordBytes - part.length + offset;
            const index = Math.floor(position / 4096), within = position % 4096;
            recordParts[index] ??= Buffer.alloc(4096);
            const size = Math.min(4096 - within, part.length - offset);
            part.copy(recordParts[index], within, offset, offset + size);
            offset += size;
          }
        }
        if (end < 0) return;
        readRecord(Buffer.concat(recordParts, recordBytes));
        recordParts = [];
        recordBytes = 0;
        bytes = bytes.subarray(end + 1);
        inRecord = false;
        if (error) return;
      }
    },
    finish() {
      if (!error) {
        if (inRecord) fail('truncated');
        else {
          for (let size = Math.min(pending.length, RESULT_PREFIX.length - 1); size > 0; size--) {
            if (pending.subarray(-size).equals(RESULT_PREFIX.subarray(0, size))) { fail('truncated'); break; }
          }
          if (!error) raw(pending);
        }
        if (!records) fail('missing');
      }
      pending = Buffer.alloc(0);
      recordParts = [];
      key.fill(0);
      return error ? { error } : { gateResult: result };
    },
  };
}

/** Consume before ordinary strict request validation. Never return the secret. */
export function consumeStorageResultHeader(header) {
  const auth = header?.resultAuth;
  if (!fields(auth, ['protocol', 'key', 'nonce']) || auth.protocol !== PROTOCOL || !hex(auth.key) || !hex(auth.nonce)) {
    throw new Error('native-storage-result-invalid-auth-header');
  }
  const key = Buffer.from(auth.key, 'hex'), nonce = auth.nonce;
  delete header.resultAuth;
  const expected = identity(header);
  if (!sha(expected.headSha) || !sha(expected.baseSha)) throw new Error('native-storage-result-invalid-identity');
  let used = false;
  return (gateResult) => {
    if (used) throw new Error('native-storage-result-already-signed');
    used = true;
    try {
      if (!validResult(gateResult, expected)) throw new Error('native-storage-result-invalid-schema');
      const bytes = Buffer.from(JSON.stringify({ protocol: PROTOCOL, nonce, identity: expected, gateResult }));
      if (bytes.length > RESULT_BYTES) throw new Error('native-storage-result-oversized');
      return Buffer.concat([RESULT_PREFIX, Buffer.from(`${bytes.toString('base64')}.${mac(key, bytes).toString('hex')}\n`)]);
    } finally { key.fill(0); }
  };
}
