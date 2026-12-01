import nodeTest from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, chmodSync, mkdirSync, rmSync, readFileSync, writeFileSync, symlinkSync, renameSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { openInferenceLedger, provisionInferenceLedger, InferenceLedgerError } from '../lib/inference-ledger.mjs';
import { createInferenceBridge } from '../lib/inference-bridge.mjs';

const qualifiedRuntime = process.versions.node.split('.')[0] === '24';
const test = (name, fn) => nodeTest(name, {
  skip: qualifiedRuntime ? false : 'The root inference ledger requires the pinned Node 24 runtime',
}, fn);
nodeTest('an unqualified runtime refuses before accessing operational state', {
  skip: qualifiedRuntime,
}, () => {
  assert.throws(() => provisionInferenceLedger({ directory: '/missing-inference-authority' }),
    (e) => e instanceof InferenceLedgerError && e.code === 'configuration');
});

const uid = process.getuid();
const bounds = { maxRows: 8, maxAccountOutstanding: 2, maxStorageBytes: 1048576, maxRecordBytes: 4096 };
const policy = { jobId: 'job-1', instanceId: 'instance-1', model: 'gpt-6.1-sol', deadline: Date.now() + 600000,
  maxRequests: 5, maxConcurrent: 2, maxRequestBytes: 4096, maxStreamBytes: 8192,
  maxFrameBytes: 2048, maxOutputTokens: 100, requestTimeoutMs: 1000, reasoningEfforts: ['medium'] };
function fixture(t, overrides = {}) {
  // Resolve the OS TMPDIR alias once. Every path passed to the ledger has
  // protected, non-symlink ancestry, including the test-only UID override.
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'inference-ledger-'));
  chmodSync(directory, 0o700);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const options = { directory, bounds: { ...bounds }, policy: { ...policy }, accountId: 'account-1', maxTotalOutputTokens: 300, expectedUid: uid, ...overrides };
  provisionInferenceLedger(options);
  return { options, path: join(directory, 'ledger.sqlite'), open: (extra = {}) => openInferenceLedger({ ...options, ...extra }) };
}
function admission(options, requestId = 'request-1', extra = {}) {
  const p = options.policy;
  return { jobId: p.jobId, instanceId: p.instanceId, model: p.model, requestId, state: 'admitted', limits: p, maxOutputTokens: 20, ...extra };
}
function record(options, requestId = 'request-1', state = 'bound', extra = {}) {
  const p = options.policy;
  return { jobId: p.jobId, instanceId: p.instanceId, model: p.model, requestId, responseId: 'resp_1', state, ...extra };
}
const usage = { input_tokens: 3, output_tokens: 2, total_tokens: 5 };
const terminal = (options, requestId = 'request-1', extra = {}) => record(options, requestId, 'terminal', { status: 'completed', usage, cleanEof: true, ...extra });
function refuses(fn, code) {
  assert.throws(fn, (e) => e instanceof InferenceLedgerError && (!code || e.code === code)
    && !/SECRET|Bearer|SQLITE|\/private\//.test(e.message) && e.cause === undefined);
}
function child(options, requestId, { crash = false, gate } = {}) {
  const url = new URL('../lib/inference-ledger.mjs', import.meta.url).href;
  const script = `import {openInferenceLedger} from ${JSON.stringify(url)};
    const opts=JSON.parse(process.argv[1]);
    ${gate ? `process.stdout.write('ready\\n'); await new Promise(r=>process.stdin.once('data',r));` : ''}
    try { const l=openInferenceLedger(opts); const p=opts.policy;
      const r=l.admit({jobId:p.jobId,instanceId:p.instanceId,model:p.model,requestId:process.argv[2],state:'admitted',limits:p,maxOutputTokens:20});
      ${crash ? 'process.kill(process.pid,"SIGKILL");' : 'process.stdout.write(JSON.stringify(r)); l.close();'}
    } catch(e) { process.stdout.write(JSON.stringify({code:e.code,message:e.message})); }
  `;
  const processChild = spawn(process.execPath, ['--import', resolve('test/support/offline.mjs'), '--input-type=module', '-e', script, JSON.stringify(options), requestId], { stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '', errors = '', readyResolve;
  const ready = new Promise((r) => { readyResolve = r; });
  processChild.stdout.on('data', (b) => { output += b; if (output.includes('ready\n')) readyResolve(); });
  processChild.stderr.on('data', (b) => { errors += b; });
  const done = new Promise((res, rej) => { processChild.once('error', rej); processChild.once('close', (code, signal) => res({ code, signal, output: output.replace('ready\n', ''), errors })); });
  return { process: processChild, ready, done };
}

test('durable bridge admission, binding, terminal and retained ownership survive reopen', async (t) => {
  const f = fixture(t), ledger = f.open();
  const cap = 'test-capability-'.repeat(4);
  const events = [{ type: 'response.created', response: { id: 'resp_1', model: policy.model, status: 'in_progress' } },
    { type: 'response.completed', response: { id: 'resp_1', model: policy.model, status: 'completed', usage } }];
  const bridge = createInferenceBridge({ policy, capability: cap, ledger, upstream: async () => {
    assert.equal(ledger.snapshot().rows[0].state, 'admitted');
    return { responseId: 'resp_1', model: policy.model, body: (async function* () {
      yield Buffer.from(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
    })() };
  } });
  const result = await bridge.dispatch({ method: 'POST', path: '/v1/responses', headers: { authorization: `Bearer ${cap}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: policy.model, input: 'SECRET prompt', stream: true, store: false, max_output_tokens: 20 }) }, { write: async (b) => {
      if (b.toString().includes('response.completed')) assert.equal(ledger.snapshot().rows[0].state, 'terminal');
    } });
  assert.equal(result.durable, true); ledger.close();
  const reopened = f.open(); t.after(() => reopened.close());
  const snapshot = reopened.snapshot();
  assert.equal(snapshot.rows[0].state, 'terminal'); assert.deepEqual(snapshot.rows[0].terminal, { status: 'completed', usage, cleanEof: true });
  assert.equal(snapshot.retainedRows, 1); assert.equal(snapshot.accountOutstanding, 0);
  assert.equal(snapshot.accountLeaseRetained, true); assert.equal(snapshot.accountReleaseAuthorized, false);
  const bytes = readFileSync(f.path); assert.equal(bytes.includes(Buffer.from('SECRET')), false); assert.equal(bytes.includes(Buffer.from(cap)), false);
  assert.equal(lstatSync(f.path).mode & 0o777, 0o600);
});

test('unknown remote slots, lifetime request and token reservations survive close', (t) => {
  const f = fixture(t, { maxTotalOutputTokens: 30 }), ledger = f.open();
  ledger.admit(admission(f.options));
  ledger.record(record(f.options, 'request-1', 'uncertain', { admissionAcknowledged: true, reservationRetained: true }));
  ledger.close();
  const reopened = f.open(); t.after(() => reopened.close());
  assert.equal(reopened.snapshot().accountOutstanding, 1);
  refuses(() => reopened.admit(admission(f.options, 'request-2')), 'capacity');
  refuses(() => reopened.record(terminal(f.options)), 'transition');
  assert.equal(reopened.snapshot().retainedRows, 1);
});

test('exact replay after process crash finds committed reservation; conflicting replay refuses', async (t) => {
  const f = fixture(t), killed = child(f.options, 'crashed', { crash: true });
  const outcome = await killed.done; assert.equal(outcome.signal, 'SIGKILL');
  const ledger = f.open(); t.after(() => ledger.close());
  const replay = ledger.admit(admission(f.options, 'crashed'));
  assert.equal(replay.admitted, true); assert.equal(replay.replay, true); assert.equal(replay.dispatchAuthorized, false);
  assert.equal(ledger.snapshot().retainedRows, 1);
  refuses(() => ledger.admit(admission(f.options, 'crashed', { maxOutputTokens: 21 })), 'replay');
  refuses(() => ledger.admit(admission(f.options, 'crashed', { model: 'other' })), 'identity');
});

test('simultaneous processes cannot exceed a shared account slot across jobs', async (t) => {
  const f = fixture(t, { bounds: { ...bounds, maxAccountOutstanding: 1 } });
  const children = Array.from({ length: 4 }, (_, i) => child({ ...f.options, policy: { ...policy, jobId: `job-${i}` } }, `request-${i}`, { gate: true }));
  t.after(() => { for (const c of children) if (c.process.exitCode === null) c.process.kill(); });
  await Promise.all(children.map((c) => c.ready));
  for (const c of children) c.process.stdin.end('go');
  const results = await Promise.all(children.map((c) => c.done));
  const values = results.map((r) => { assert.equal(r.code, 0, r.errors); return JSON.parse(r.output); });
  assert.equal(values.filter((r) => r.admitted).length, 1);
  assert(values.filter((r) => !r.admitted).every((r) => ['storage', 'capacity'].includes(r.code)));
  const ledger = f.open(); t.after(() => ledger.close());
  assert.equal(ledger.snapshot().retainedRows, 1); assert.equal(ledger.snapshot().accountOutstanding, 1);
});

test('persisted policy, account identity and bounds cannot be replaced on reopen', (t) => {
  const f = fixture(t), ledger = f.open(); ledger.admit(admission(f.options)); ledger.close();
  for (const extra of [{ accountId: 'other' }, { maxTotalOutputTokens: 301 },
    { policy: { ...policy, model: 'other' } }, { policy: { ...policy, instanceId: 'other' } },
    { policy: { ...policy, maxRequests: 6 } }, { bounds: { ...bounds, maxRows: 9 } }]) refuses(() => f.open(extra), 'policy');
  const other = f.open({ policy: { ...policy, jobId: 'job-2' } }); t.after(() => other.close());
  refuses(() => other.record(record({ policy: { ...policy, jobId: 'job-2' } })), 'identity');
  refuses(() => other.admit(admission({ policy: { ...policy, jobId: 'job-2' } })), 'replay');
});

test('transitions, terminal identity and response ID uniqueness are enforced', (t) => {
  const f = fixture(t), ledger = f.open(); t.after(() => ledger.close());
  ledger.admit(admission(f.options)); ledger.admit(admission(f.options, 'request-2'));
  refuses(() => ledger.record(terminal(f.options)), 'transition');
  ledger.record(record(f.options));
  refuses(() => ledger.record(record(f.options, 'request-1', 'bound', { responseId: 'resp_other' })), 'identity');
  // Unique response IDs are enforced by SQLite. A storage error fences the handle.
  refuses(() => ledger.record(record(f.options, 'request-2')), 'storage');
  ledger.close();
  const next = f.open(); t.after(() => next.close());
  for (const extra of [{ cleanEof: false }, { usage: { ...usage, output_tokens: 21, total_tokens: 24 } },
    { usage: { ...usage, total_tokens: 999 } }, { status: 'in_progress' }, { usage: { ...usage, secret: 'SECRET' } },
    { usage: { ...usage, input_tokens_details: { cached_tokens: 4 } } }]) refuses(() => next.record(terminal(f.options, 'request-1', extra)), 'record');
  next.record(terminal(f.options)); next.record(terminal(f.options));
  next.record(record(f.options, 'request-1', 'uncertain'));
  assert.equal(next.snapshot().rows[0].state, 'terminal');
  refuses(() => next.record(terminal(f.options, 'request-1', { status: 'failed' })), 'replay');
  refuses(() => next.record(record(f.options)), 'transition');
});

test('lifetime requests, concurrent jobs, retained rows and token budgets are independent', (t) => {
  for (const settings of [{ policy: { ...policy, maxConcurrent: 1 } }, { policy: { ...policy, maxRequests: 1 } },
    { bounds: { ...bounds, maxRows: 1 } }, { maxTotalOutputTokens: 20 }]) {
    const f = fixture(t, settings), ledger = f.open(); t.after(() => ledger.close());
    ledger.admit(admission(f.options));
    if (settings.policy?.maxConcurrent !== 1) { ledger.record(record(f.options)); ledger.record(terminal(f.options)); }
    refuses(() => ledger.admit(admission(f.options, 'request-2')), 'capacity');
  }
});

test('missing database never bootstraps and corrupt/empty databases fail closed', (t) => {
  const f = fixture(t); rmSync(f.path);
  refuses(() => f.open(), 'storage');
  assert.equal(lstatSync(f.options.directory).isDirectory(), true);
  writeFileSync(f.path, '', { mode: 0o600 }); refuses(() => f.open(), 'storage');
  writeFileSync(f.path, 'SECRET invalid sqlite bytes'); refuses(() => f.open(), 'storage');
  refuses(() => provisionInferenceLedger(f.options), 'filesystem');
});

test('unsafe paths, file permissions, replacement, missing files and symlinks refuse', (t) => {
  const f = fixture(t);
  chmodSync(f.options.directory, 0o755); refuses(() => f.open(), 'filesystem'); chmodSync(f.options.directory, 0o700);
  chmodSync(f.path, 0o644); refuses(() => f.open(), 'filesystem'); chmodSync(f.path, 0o600);
  const alias = join(f.options.directory, 'alias'); symlinkSync(f.options.directory, alias);
  refuses(() => f.open({ directory: alias }), 'filesystem');
  refuses(() => f.open({ directory: join(f.options.directory, 'missing') }), 'storage');
  const ledger = f.open(); t.after(() => ledger.close());
  renameSync(f.path, `${f.path}.saved`);
  refuses(() => ledger.admit(admission(f.options)), 'storage');
  refuses(() => ledger.snapshot(), 'closed');
  symlinkSync(`${f.path}.saved`, f.path); refuses(() => f.open(), 'filesystem');
});

test('busy database and backing ceiling refuse without dropping reservations', (t) => {
  const f = fixture(t), ledger = f.open(); ledger.admit(admission(f.options));
  const locker = new DatabaseSync(f.path); locker.exec('BEGIN IMMEDIATE');
  refuses(() => ledger.admit(admission(f.options, 'request-2')), 'storage');
  locker.exec('ROLLBACK'); locker.close(); ledger.close();
  const next = f.open(); t.after(() => next.close()); assert.equal(next.snapshot().retainedRows, 1);
  const full = fixture(t, { bounds: { ...bounds, maxRows: 1000, maxAccountOutstanding: 1000, maxStorageBytes: 262144 },
    policy: { ...policy, maxRequests: 1000, maxConcurrent: 1000 }, maxTotalOutputTokens: 100000 });
  const limited = full.open();
  let committed = 0, failure;
  for (let i = 0; i < 1000; i++) {
    try { limited.admit(admission(full.options, `full-${i}`)); committed++; }
    catch (e) { failure = e; break; }
  }
  assert.equal(failure?.code, 'storage'); assert(committed > 0 && committed < 1000);
  limited.close();
  const recovered = full.open(); t.after(() => recovered.close());
  assert.equal(recovered.snapshot().retainedRows, committed);
  assert(lstatSync(full.path).size <= full.options.bounds.maxStorageBytes / 3);
});

test('metadata rejects secret-bearing fields, mismatched policy and oversized records', (t) => {
  const f = fixture(t), ledger = f.open(); t.after(() => ledger.close());
  for (const extra of [{ body: 'SECRET' }, { token: 'SECRET' }, { accountId: 'SECRET' }, { capability: 'SECRET' },
    { prompt: 'SECRET' }, { requestId: 'SECRET '.repeat(100) }]) refuses(() => ledger.admit(admission(f.options, 'request-1', extra)));
  refuses(() => ledger.admit(admission(f.options, 'request-1', { limits: { ...policy, maxRequests: 6 } })), 'policy');
  refuses(() => ledger.admit(admission(f.options, 'request-1', { limits: { ...policy, body: 'SECRET' } })), 'record');
  const getter = admission(f.options); Object.defineProperty(getter, 'model', { enumerable: true, get() { throw new Error('SECRET raw'); } });
  refuses(() => ledger.admit(getter), 'record');
  const hostile = admission(f.options);
  Object.defineProperty(hostile, 'limits', { enumerable: true, get() {
    const error = new InferenceLedgerError('record'); error.message = 'SECRET raw error'; throw error;
  } });
  refuses(() => ledger.admit(hostile), 'record');
  assert.equal(ledger.snapshot().retainedRows, 0);
  assert.equal(readFileSync(f.path).includes(Buffer.from('SECRET')), false);
});

test('unprovisioned authority, unsafe ancestry and closed handles fail safely', (t) => {
  const f = fixture(t), ledger = f.open(); ledger.close(); ledger.close();
  refuses(() => ledger.admit(admission(f.options)), 'closed');
  const parent = join(f.options.directory, 'unsafe'); mkdirSync(parent, { mode: 0o777 }); chmodSync(parent, 0o777);
  const childDir = join(parent, 'private'); mkdirSync(childDir, { mode: 0o700 });
  refuses(() => provisionInferenceLedger({ ...f.options, directory: childDir }), 'filesystem');
  rmSync(f.path); const db = new DatabaseSync(f.path); db.exec('CREATE TABLE bogus (id INTEGER)'); db.close(); chmodSync(f.path, 0o600);
  refuses(() => f.open(), 'storage');
});


test('provisioning refuses any retained artifact and never creates missing authority', (t) => {
  const f = fixture(t); rmSync(f.path);
  writeFileSync(`${f.path}-journal`, 'SECRET stale journal', { mode: 0o600 });
  refuses(() => provisionInferenceLedger(f.options), 'filesystem');
  refuses(() => f.open(), 'storage');
  assert.equal(readFileSync(`${f.path}-journal`, 'utf8'), 'SECRET stale journal');
});

test('unknown schema and invalid stored state refuse instead of releasing slots', (t) => {
  for (const sql of ["CREATE TABLE unexpected (id INTEGER)", "PRAGMA ignore_check_constraints=ON; UPDATE requests SET state='unknown'"]) {
    const f = fixture(t), ledger = f.open(); ledger.admit(admission(f.options)); ledger.close();
    const db = new DatabaseSync(f.path); db.exec(sql); db.close();
    refuses(() => f.open(), 'storage');
  }
});

test('concurrent process admission also enforces shared row, job and token caps', async (t) => {
  for (const settings of [
    { bounds: { ...bounds, maxRows: 1, maxAccountOutstanding: 10 } },
    { bounds: { ...bounds, maxAccountOutstanding: 10 }, policy: { ...policy, maxConcurrent: 1 } },
    { bounds: { ...bounds, maxAccountOutstanding: 10 }, policy: { ...policy, maxRequests: 1 } },
    { bounds: { ...bounds, maxAccountOutstanding: 10 }, maxTotalOutputTokens: 20 },
  ]) {
    const f = fixture(t, settings);
    const children = [child(f.options, 'race-1', { gate: true }), child(f.options, 'race-2', { gate: true })];
    await Promise.all(children.map((c) => c.ready));
    for (const c of children) c.process.stdin.end('go');
    const outcomes = await Promise.all(children.map((c) => c.done));
    assert.equal(outcomes.map((r) => JSON.parse(r.output)).filter((r) => r.admitted).length, 1);
    const ledger = f.open(); assert.equal(ledger.snapshot().retainedRows, 1); ledger.close();
  }
});

test('serialized size bound rejects metadata before persistence', (t) => {
  const f = fixture(t, { bounds: { ...bounds, maxRecordBytes: 1024 },
    policy: { ...policy, jobId: 'j'.repeat(200), instanceId: 'i'.repeat(200), model: 'm'.repeat(200) } });
  const ledger = f.open(); t.after(() => ledger.close());
  refuses(() => ledger.admit(admission(f.options, 'r'.repeat(200))), 'record');
  assert.equal(ledger.snapshot().retainedRows, 0);
});
