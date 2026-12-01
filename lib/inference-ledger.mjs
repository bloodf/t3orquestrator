import { DatabaseSync } from 'node:sqlite';
import { constants, openSync, closeSync, lstatSync, fsyncSync, readdirSync } from 'node:fs';
import { resolve, dirname, join, isAbsolute } from 'node:path';

/**
 * Root-only metadata ledger for injected createInferenceBridge callbacks.
 * Pin the immutable runtime to Node 24 with node:sqlite. This module does not
 * qualify native root isolation, host disk quotas, or operational integration.
 * Provision once under a pre-existing trusted 0700 directory; never recreate a
 * missing operational database. No cleanup, expiry, lease release, or public
 * proof-to-release endpoint exists. Only trusted root callbacks may record.
 *
 * provisionInferenceLedger({ directory, bounds, expectedUid = 0 })
 * openInferenceLedger({ directory, bounds, policy, accountId,
 *   maxTotalOutputTokens, expectedUid = 0 }) -> admit, record, snapshot, close
 * expectedUid is a test-only override, never an untrusted configuration value.
 * bounds: maxRows, maxAccountOutstanding, maxStorageBytes, maxRecordBytes.
 * Policy is exactly the bridge policy. Job token reservations never decrease.
 */
const DEFAULT_DIRECTORY = '/var/lib/t3-inference-ledger';
const FILE = 'ledger.sqlite';
const PAGE = 4096;
const policyKeys = ['jobId', 'instanceId', 'model', 'deadline', 'maxRequests', 'maxConcurrent',
  'maxRequestBytes', 'maxStreamBytes', 'maxFrameBytes', 'maxOutputTokens', 'requestTimeoutMs', 'reasoningEfforts'];
const boundKeys = ['maxRows', 'maxAccountOutstanding', 'maxStorageBytes', 'maxRecordBytes'];
const identityKeys = ['jobId', 'instanceId', 'requestId', 'model'];
const codes = new Set(['configuration', 'filesystem', 'storage', 'identity', 'policy', 'record', 'capacity', 'replay', 'transition', 'closed']);
export class InferenceLedgerError extends Error {
  constructor(code) { code = codes.has(code) ? code : 'storage'; super(`inference-ledger:${code}`); this.name = 'InferenceLedgerError'; this.code = code; }
}
const fail = (code) => { throw new InferenceLedgerError(code); };
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const nonnegative = (n) => Number.isSafeInteger(n) && n >= 0;
const id = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(s);
const model = (s) => typeof s === 'string' && /^[A-Za-z0-9_.-]{1,200}$/.test(s);
function object(value, keys, required = keys) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype || Object.getOwnPropertySymbols(value).length
      || Object.keys(value).some((k) => !keys.includes(k)) || required.some((k) => !Object.hasOwn(value, k))) fail('record');
  for (const k of Object.keys(value)) if (!Object.hasOwn(Object.getOwnPropertyDescriptor(value, k), 'value')) fail('record');
}
const canonical = (value) => JSON.stringify(value, (_, v) => v && !Array.isArray(v) && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v);
function validateBounds(bounds) {
  object(bounds, boundKeys);
  if (!boundKeys.every((k) => positive(bounds[k])) || bounds.maxRecordBytes > 16384
      || bounds.maxRecordBytes < 1024 || bounds.maxRows > 1000000
      || bounds.maxStorageBytes < 262144 || bounds.maxStorageBytes > 1073741824) fail('configuration');
  return JSON.parse(canonical(bounds));
}
function validatePolicy(policy) {
  object(policy, policyKeys);
  if (!id(policy.jobId) || !id(policy.instanceId) || !model(policy.model) || !positive(policy.deadline)
      || !policyKeys.filter((k) => k.startsWith('max') || k === 'requestTimeoutMs').every((k) => positive(policy[k]))
      || policy.maxFrameBytes > policy.maxStreamBytes || !Array.isArray(policy.reasoningEfforts)
      || policy.reasoningEfforts.length > 6 || !policy.reasoningEfforts.every((v) => ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(v))) fail('configuration');
  return JSON.parse(canonical(policy));
}
function trustedDirectory(directory, expectedUid) {
  if (!isAbsolute(directory) || resolve(directory) !== directory || !nonnegative(expectedUid)) fail('filesystem');
  let current = directory;
  for (;;) {
    const stat = lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink() || ![0, expectedUid].includes(stat.uid)
        || (stat.mode & 0o022) || (current === directory && (stat.uid !== expectedUid || (stat.mode & 0o777) !== 0o700))) fail('filesystem');
    if (current === dirname(current)) break;
    current = dirname(current);
  }
}
function fileStat(path, expectedUid) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== expectedUid || (stat.mode & 0o777) !== 0o600 || stat.nlink !== 1) fail('filesystem');
  return stat;
}
function syncDirectory(directory) {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
function configure(db, bounds) {
  db.exec('PRAGMA busy_timeout=0; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;');
  if (db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode !== 'delete'
      || db.prepare('PRAGMA synchronous').get().synchronous !== 2
      || db.prepare('PRAGMA page_size').get().page_size !== PAGE) fail('storage');
  // Allow room for rollback-journal headers and the main file, without WAL growth.
  const pages = Math.floor((bounds.maxStorageBytes - 65536) / (3 * PAGE));
  const actual = db.prepare(`PRAGMA max_page_count=${pages}`).get().max_page_count;
  if (actual > pages || db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') fail('storage');
}
const schema = `
CREATE TABLE authority (singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL CHECK(version=1), bounds TEXT NOT NULL) STRICT;
CREATE TABLE jobs (job_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, policy TEXT NOT NULL, token_budget INTEGER NOT NULL CHECK(token_budget>0)) STRICT;
CREATE TABLE requests (
 request_id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(job_id), admission TEXT NOT NULL,
 max_output INTEGER NOT NULL CHECK(max_output>0), state TEXT NOT NULL CHECK(state IN ('admitted','bound','uncertain','terminal')),
 response_id TEXT UNIQUE, terminal TEXT,
 CHECK((state='admitted' AND response_id IS NULL AND terminal IS NULL)
   OR (state='bound' AND response_id IS NOT NULL AND terminal IS NULL)
   OR (state='uncertain' AND terminal IS NULL)
   OR (state='terminal' AND response_id IS NOT NULL AND terminal IS NOT NULL))
) STRICT;
CREATE INDEX request_job ON requests(job_id);
`;
function shield(fn) {
  try { return fn(); } catch (e) {
    let code = 'storage';
    try { if (e instanceof InferenceLedgerError && codes.has(e.code)) code = e.code; } catch { /* redact hostile getters too */ }
    throw new InferenceLedgerError(code);
  }
}
function runtime() { if (process.versions.node.split('.')[0] !== '24') fail('configuration'); }

export function provisionInferenceLedger({ directory = DEFAULT_DIRECTORY, bounds, expectedUid = 0 }) {
  return shield(() => {
    runtime(); bounds = validateBounds(bounds);
    trustedDirectory(directory, expectedUid);
    if (readdirSync(directory).length !== 0) fail('filesystem');
    const path = join(directory, FILE);
    // An interrupted provision remains unusable. It requires operator investigation.
    const fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    closeSync(fd);
    let db;
    try {
      fileStat(path, expectedUid);
      db = new DatabaseSync(path);
      configure(db, bounds);
      db.exec('BEGIN IMMEDIATE');
      db.exec(schema);
      db.prepare('INSERT INTO authority VALUES (1,1,?)').run(canonical(bounds));
      db.exec('COMMIT');
      syncDirectory(directory);
    } finally { db?.close(); }
    return Object.freeze({ provisioned: true });
  });
}
export function openInferenceLedger({ directory = DEFAULT_DIRECTORY, bounds, policy, accountId, maxTotalOutputTokens, expectedUid = 0 }) {
  return shield(() => {
    runtime(); bounds = validateBounds(bounds); policy = validatePolicy(policy);
    if (!id(accountId) || !positive(maxTotalOutputTokens) || Buffer.byteLength(canonical(policy)) > bounds.maxRecordBytes) fail('configuration');
    trustedDirectory(directory, expectedUid);
    const path = join(directory, FILE), original = fileStat(path, expectedUid);
    if (original.size === 0) fail('storage');
    let db, closed = false, poisoned = false;
    function checkFiles() {
      trustedDirectory(directory, expectedUid);
      const now = fileStat(path, expectedUid);
      if (now.ino !== original.ino || now.dev !== original.dev || now.size === 0 || now.size > bounds.maxStorageBytes / 3) fail('filesystem');
      // SQLite may create a protected rollback journal while another process writes.
      try { const journal = fileStat(`${path}-journal`, expectedUid); if (journal.size > bounds.maxStorageBytes * 2 / 3) fail('filesystem'); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
      for (const suffix of ['-wal', '-shm']) {
        try { lstatSync(`${path}${suffix}`); fail('filesystem'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      }
    }
    const policyText = canonical(policy);
    function verifyJob(row) {
      if (row && (row.account_id !== accountId || row.policy !== policyText || row.token_budget !== maxTotalOutputTokens)) fail('policy');
    }
    function readState() {
      const shapes = db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
      const expected = schema.trim().split(';').filter((s) => s.trim()).map((s) => s.trim()).sort();
      if (canonical(shapes.map((r) => r.sql).sort()) !== canonical(expected)) fail('storage');
      if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok'
          || db.prepare('PRAGMA foreign_key_check').get()) fail('storage');
      if (db.prepare('SELECT count(*) AS n FROM authority').get().n !== 1) fail('storage');
      const authority = db.prepare('SELECT * FROM authority WHERE singleton=1').get();
      if (!authority || authority.version !== 1 || authority.bounds !== canonical(bounds)) fail('policy');
      verifyJob(db.prepare('SELECT * FROM jobs WHERE job_id=?').get(policy.jobId));
      if (db.prepare('SELECT count(*) AS n FROM requests').get().n > bounds.maxRows) fail('storage');
    }
    try {
      checkFiles(); db = new DatabaseSync(path); configure(db, bounds); readState(); checkFiles();
    } catch (e) { db?.close(); throw e; }
    function transaction(fn) {
      return shield(() => {
        if (closed || poisoned) fail('closed');
        let begun = false;
        try {
          checkFiles(); db.exec('BEGIN IMMEDIATE'); begun = true;
          readState();
          const result = fn();
          db.exec('COMMIT'); begun = false;
          // FULL flushes database pages; sync the DELETE journal's directory
          // entry before acknowledging a commit, including on filesystems that
          // do not persist an unlink with the file's own fsync.
          syncDirectory(directory);
          checkFiles();
          return result;
        } catch (e) {
          if (begun) { try { db.exec('ROLLBACK'); } catch { poisoned = true; } }
          // Busy, IO and unknown/corrupt state fence this handle. Capacity and
          // invalid input do not free any previously committed reservation.
          if (!(e instanceof InferenceLedgerError) || ['filesystem','storage','policy'].includes(e.code)) poisoned = true;
          throw e;
        }
      });
    }
    function base(record, keys, required = keys) {
      object(record, keys, required);
      for (const k of identityKeys) {
        if (k === 'requestId' ? !id(record[k]) : record[k] !== policy[k]) fail('identity');
      }
    }
    function size(record) { if (Buffer.byteLength(canonical(record)) > bounds.maxRecordBytes) fail('record'); }
    function entry(row) {
      return { requestId: row.request_id, jobId: row.job_id, state: row.state, responseId: row.response_id,
        maxOutputTokens: row.max_output, terminal: row.terminal === null ? null : JSON.parse(row.terminal),
        reservationRetained: true, accountReleaseAuthorized: false };
    }
    return Object.freeze({
      admit(record) {
        return shield(() => {
          base(record, [...identityKeys, 'state', 'limits', 'maxOutputTokens']);
          if (record.state !== 'admitted' || !positive(record.maxOutputTokens) || record.maxOutputTokens > policy.maxOutputTokens) fail('record');
          validatePolicy(record.limits);
          if (canonical(record.limits) !== policyText) fail('policy');
          size(record);
          // Copy before any IO; callers cannot mutate the metadata we persist.
          const text = canonical(record), requestId = record.requestId, tokens = record.maxOutputTokens;
          return transaction(() => {
            const existing = db.prepare('SELECT * FROM requests WHERE request_id=?').get(requestId);
            if (existing) {
              if (existing.job_id !== policy.jobId || existing.admission !== text) fail('replay');
              return { admitted: true, replay: true, dispatchAuthorized: false, ...entry(existing) };
            }
            if (Date.now() >= policy.deadline) fail('capacity');
            const total = db.prepare('SELECT count(*) AS n FROM requests').get().n;
            const job = db.prepare(`SELECT count(*) AS n, coalesce(sum(max_output),0) AS tokens,
              coalesce(sum(state!='terminal'),0) AS outstanding FROM requests WHERE job_id=?`).get(policy.jobId);
            const account = db.prepare(`SELECT count(*) AS n FROM requests r JOIN jobs j ON r.job_id=j.job_id
              WHERE j.account_id=? AND r.state!='terminal'`).get(accountId).n;
            if (total >= bounds.maxRows || account >= bounds.maxAccountOutstanding || job.n >= policy.maxRequests
                || job.outstanding >= policy.maxConcurrent || tokens > maxTotalOutputTokens - job.tokens) fail('capacity');
            db.prepare('INSERT OR IGNORE INTO jobs VALUES (?,?,?,?)').run(policy.jobId, accountId, policyText, maxTotalOutputTokens);
            db.prepare("INSERT INTO requests VALUES (?,?,?,?,'admitted',NULL,NULL)").run(requestId, policy.jobId, text, tokens);
            return { admitted: true, replay: false, dispatchAuthorized: true,
              ...entry(db.prepare('SELECT * FROM requests WHERE request_id=?').get(requestId)) };
          });
        });
      },
      record(record) {
        return shield(() => {
          const extras = record?.state === 'bound' ? ['responseId'] : record?.state === 'terminal'
            ? ['responseId', 'status', 'usage', 'cleanEof'] : ['responseId', 'admissionAcknowledged', 'reservationRetained'];
          base(record, [...identityKeys, 'state', ...extras], [...identityKeys, 'state']);
          if (!['bound','terminal','uncertain'].includes(record.state)) fail('transition');
          if (record.responseId !== undefined && !id(record.responseId)) fail('record');
          if (record.state !== 'uncertain' && !id(record.responseId)) fail('record');
          if (record.admissionAcknowledged !== undefined && typeof record.admissionAcknowledged !== 'boolean') fail('record');
          if (record.reservationRetained !== undefined && record.reservationRetained !== true) fail('record');
          let terminal = null;
          if (record.state === 'terminal') {
            if (!['completed','failed','incomplete'].includes(record.status) || record.cleanEof !== true) fail('record');
            const u = record.usage;
            object(u, ['input_tokens','output_tokens','total_tokens','input_tokens_details','output_tokens_details'], ['input_tokens','output_tokens','total_tokens']);
            if (![u.input_tokens,u.output_tokens,u.total_tokens].every(nonnegative) || u.total_tokens !== u.input_tokens + u.output_tokens) fail('record');
            for (const [key, field, max] of [['input_tokens_details','cached_tokens',u.input_tokens], ['output_tokens_details','reasoning_tokens',u.output_tokens]]) {
              if (u[key] !== undefined) { object(u[key], [field]); if (!nonnegative(u[key][field]) || u[key][field] > max) fail('record'); }
            }
            terminal = canonical({ status: record.status, usage: u, cleanEof: true });
          }
          size(record);
          const metadata = structuredClone(record);
          return transaction(() => {
            const row = db.prepare('SELECT * FROM requests WHERE request_id=?').get(metadata.requestId);
            if (!row || row.job_id !== policy.jobId) fail('identity');
            if (row.response_id !== null && metadata.responseId !== undefined && row.response_id !== metadata.responseId) fail('identity');
            if (metadata.state === 'uncertain') {
              // Uncertainty cannot erase trusted terminal evidence or add a binding.
              if (row.state !== 'terminal') db.prepare("UPDATE requests SET state='uncertain', response_id=coalesce(response_id,?) WHERE request_id=?").run(metadata.responseId ?? null, metadata.requestId);
            } else if (metadata.state === 'bound') {
              if (row.state !== 'admitted' && !(row.state === 'bound' && row.response_id === metadata.responseId)) fail('transition');
              db.prepare("UPDATE requests SET state='bound', response_id=? WHERE request_id=?").run(metadata.responseId, metadata.requestId);
            } else {
              if (metadata.usage.output_tokens > row.max_output) fail('record');
              if (row.state === 'terminal') { if (row.terminal !== terminal) fail('replay'); }
              else {
                if (row.state !== 'bound' || row.response_id !== metadata.responseId) fail('transition');
                db.prepare("UPDATE requests SET state='terminal', terminal=? WHERE request_id=?").run(terminal, metadata.requestId);
              }
            }
            return entry(db.prepare('SELECT * FROM requests WHERE request_id=?').get(metadata.requestId));
          });
        });
      },
      snapshot() {
        return transaction(() => ({
          rows: db.prepare('SELECT * FROM requests WHERE job_id=? ORDER BY request_id').all(policy.jobId).map(entry),
          retainedRows: db.prepare('SELECT count(*) AS n FROM requests').get().n,
          accountOutstanding: db.prepare(`SELECT count(*) AS n FROM requests r JOIN jobs j ON r.job_id=j.job_id
            WHERE j.account_id=? AND r.state!='terminal'`).get(accountId).n,
          jobLeaseRetained: true, accountLeaseRetained: true, accountReleaseAuthorized: false,
        }));
      },
      close() { return shield(() => { if (!closed) { closed = true; db.close(); } }); },
    });
  });
}
