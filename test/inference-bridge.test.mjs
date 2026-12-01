import test from 'node:test';
import assert from 'node:assert/strict';
import { createInferenceBridge, BridgeError } from '../lib/inference-bridge.mjs';

const cap = 'job-capability-fixture-'.repeat(3);
const policy = () => ({ jobId: 'job-1', instanceId: 'codex-2', model: 'gpt-6.1-sol', deadline: Date.now() + 60_000,
  maxRequests: 3, maxConcurrent: 1, maxRequestBytes: 4096, maxStreamBytes: 8192, maxFrameBytes: 2048,
  maxOutputTokens: 100, requestTimeoutMs: 1000, reasoningEfforts: ['medium'] });
const response = (status = 'in_progress', extra = {}) => ({ id: 'resp_1', model: 'gpt-6.1-sol', status, ...extra });
const usage = { input_tokens: 3, output_tokens: 2, total_tokens: 5 };
const created = () => ({ type: 'response.created', response: response() });
const terminal = (status = 'completed', extra = {}) => ({ type: `response.${status}`, response: response(status, { usage, ...extra }) });
const delta = () => ({ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: 'olá 🌍' });
const wire = (...events) => Buffer.from(events.map((e) => typeof e === 'string' ? e : `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
const body = () => ({ model: 'gpt-6.1-sol', input: 'hi', stream: true, store: false, max_output_tokens: 20, reasoning: { effort: 'medium' } });
function request(b = body()) { return { method: 'POST', path: '/v1/responses', headers: { authorization: `Bearer ${cap}`, 'content-type': 'application/json' }, body: JSON.stringify(b) }; }
async function* chunks(bytes, size = 1) { for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size); }
function fixture(options = {}) {
  const records = [], output = [], calls = [];
  const ledger = options.ledger ?? {
    async admit(r) { records.push(r); return { admitted: true, dispatchAuthorized: true, replay: false }; },
    async record(r) { records.push(r); },
  };
  const upstream = options.upstream ?? (async (call) => {
    calls.push(call); assert.equal(records[0].state, 'admitted');
    return { responseId: 'resp_1', model: 'gpt-6.1-sol', body: chunks(options.bytes ?? wire(created(), delta(), terminal())) };
  });
  const bridge = createInferenceBridge({ policy: { ...policy(), ...options.policy }, capability: cap, ledger, upstream });
  const write = async (b) => { output.push(b.toString()); };
  return { bridge, records, output, calls, write, run: (r = request(), extra = {}) => bridge.dispatch(r, { write, ...extra }) };
}
const refuses = async (fn, code) => assert.rejects(fn, (e) => e instanceof BridgeError && (!code || e.code === code));

test('fragmented UTF-8, CRLF and clean terminal persist before forwarding', async () => {
  const f = fixture({ bytes: Buffer.from(wire(created(), delta(), terminal(), 'data: [DONE]\n\n').toString().replaceAll('\n', '\r\n')) });
  const result = await f.run(request(), { write: async (bytes) => {
    if (bytes.toString().includes('response.completed')) assert.equal(f.records.at(-1).state, 'terminal');
    f.output.push(bytes.toString());
  } });
  assert.equal(result.status, 'completed'); assert.equal(result.durable, true); assert.equal(result.accountReleaseAuthorized, false);
  assert.equal(f.bridge.snapshot().unresolved, 0);
  assert.match(f.output.join(''), /olá 🌍/);
  assert.deepEqual(f.records.map((r) => r.state), ['admitted', 'bound', 'terminal']);
  assert.equal(f.calls[0].request.store, false);
  assert.equal(JSON.stringify(f.calls).includes(cap), false);
});

test('failed and incomplete are real durable terminals and raw errors are stripped', async () => {
  for (const status of ['failed', 'incomplete']) {
    const f = fixture({ bytes: wire(created(), terminal(status, { error: { message: 'SECRET-AUTH', headers: { authorization: 'SECRET-AUTH' } }, incomplete_details: { reason: 'SECRET-AUTH' } })) });
    assert.equal((await f.run()).status, status);
    assert.equal(f.output.join('').includes('SECRET-AUTH'), false);
    assert.equal(f.records.at(-1).status, status);
  }
});

test('forged, missing, duplicate, truncated and mismatched terminal evidence retains ownership', async () => {
  const cases = [
    wire(terminal()), wire(created()), wire(created(), 'data: [DONE]\n\n'),
    wire(created(), terminal(), terminal()), wire(created(), terminal()).subarray(0, -1),
    wire(created(), terminal('completed', { id: 'resp_other' })),
    wire(created(), terminal('completed', { model: 'other' })),
    wire(created(), terminal('completed', { status: 'in_progress' })),
    wire(created(), terminal('completed', { usage: { ...usage, output_tokens: 999 } })),
    wire(created(), terminal(), delta()), wire(created(), terminal(), 'data: [DONE]\n\ndata: [DONE]\n\n'),
    wire({ type: 'response.created', response: response('in_progress', { id: 'resp_other' }) }, terminal()),
  ];
  for (const bytes of cases) {
    const f = fixture({ bytes }); await refuses(() => f.run());
    assert.equal(f.bridge.snapshot().unresolved, 1);
    assert.equal(f.records.some((r) => r.state === 'terminal'), false);
    assert.equal(f.output.join('').includes('response.completed'), false);
    await refuses(() => f.run(), 'capacity');
  }
});

test('method, path, header, capability and body allowlists run before admission', async () => {
  const mutations = [
    (r) => { r.method = 'GET'; }, (r) => { r.method = 'CONNECT'; },
    (r) => { r.path = 'https://elsewhere/v1/responses'; }, (r) => { r.path += '?x=y'; },
    (r) => { r.headers.upgrade = 'websocket'; }, (r) => { r.headers.cookie = 'secret'; },
    (r) => { r.headers.authorization = 'Bearer wrong'; }, (r) => { r.headers.Authorization = r.headers.authorization; },
    (r) => { r.headers['content-type'] = 'text/plain'; }, (r) => { r.headers.accept = '*/*'; },
    (r) => { r.body = '{bad'; }, (r) => { r.body = new Uint8Array([0xff]); },
  ];
  const changes = [{ model: 'other' }, { stream: false }, { store: true }, { background: true },
    { previous_response_id: 'resp_cross_job' }, { metadata: {} }, { max_output_tokens: 101 },
    { reasoning: { effort: 'unbounded' } }, { input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'https://host/secret' }] }] },
    ...['web_search', 'mcp', 'computer_use_preview', 'code_interpreter', 'unknown'].map((type) => ({ tools: [{ type, name: 'tool' }] })),
    { tools: [{ type: 'function', name: 'tool', parameters: { $ref: 'https://host/schema' } }] },
    { tools: [{ type: 'custom', name: 'tool', format: { type: 'grammar', definition: 'anything' } }] },
    { tool_choice: { type: 'mcp', server_label: 'remote' } },
  ];
  for (const change of changes) mutations.push((r) => { r.body = JSON.stringify({ ...body(), ...change }); });
  for (const mutate of mutations) {
    const f = fixture(), r = request(); mutate(r); await refuses(() => f.run(r));
    assert.equal(f.calls.length, 0); assert.equal(f.records.length, 0);
  }
});

test('local function and custom tools and local outputs are admitted', async () => {
  const f = fixture(), b = body();
  b.tools = [{ type: 'function', name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } }, strict: true },
    { type: 'custom', name: 'patch', format: { type: 'text' } }];
  b.input = [{ type: 'function_call_output', call_id: 'call_1', output: 'local content' }, { type: 'custom_tool_call_output', call_id: 'call_2', output: 'ok' }];
  assert.equal((await f.run(request(b))).status, 'completed');
  assert.deepEqual(f.calls[0].request.tools, b.tools);
});

test('admission failure never dispatches; binding and terminal journal failures expose no terminal', async () => {
  for (const stage of ['admitted', 'bound', 'terminal']) {
    let dispatched = 0;
    const f = fixture({ ledger: {
      async admit() { if (stage === 'admitted') throw new Error('SECRET admission'); return { admitted: true, dispatchAuthorized: true, replay: false }; },
      async record(r) { if (r.state === stage) throw new Error('SECRET journal'); },
    }, upstream: async () => { dispatched++; return { responseId: 'resp_1', model: 'gpt-6.1-sol', body: chunks(wire(created(), terminal())) }; } });
    await assert.rejects(() => f.run(), (e) => !e.message.includes('SECRET'));
    assert.equal(dispatched, stage === 'admitted' ? 0 : 1);
    assert.equal(f.output.join('').includes('response.completed'), false);
    assert.equal(f.bridge.snapshot().unresolved, 1);
  }
});

test('upstream errors and metadata are never passed through', async () => {
  for (const upstream of [async () => { throw new Error('Bearer SECRET\nset-cookie: SECRET'); },
    async () => ({ responseId: 'resp_1', model: 'wrong', body: chunks(wire(created(), terminal())) }),
    async () => ({ responseId: 'https://SECRET', model: 'gpt-6.1-sol', body: chunks(wire(created(), terminal())) })]) {
    const f = fixture({ upstream }); await assert.rejects(() => f.run(), (e) => !e.message.includes('SECRET'));
    assert.deepEqual(f.output, []); assert.equal(f.bridge.snapshot().unresolved, 1);
  }
});

test('request, frame, stream and UTF-8 overflow refuse without terminal evidence', async () => {
  for (const opts of [
    { policy: { maxRequestBytes: 5 } },
    { policy: { maxFrameBytes: 30 } },
    { policy: { maxStreamBytes: 250, maxFrameBytes: 250 } },
    { bytes: Buffer.concat([wire(created()), Buffer.from([0xff])]) },
    { bytes: Buffer.concat([wire(created(), terminal()), Buffer.from([0xe2])]) },
  ]) { const f = fixture(opts); await refuses(() => f.run()); assert.equal(f.output.join('').includes('response.completed'), false); }
});

test('request count and persistent ledger denial enforce independent capacity', async () => {
  const f = fixture({ policy: { maxRequests: 1 } }); await f.run(); await refuses(() => f.run(), 'capacity');
  const denied = fixture({ ledger: { async admit() { return { admitted: false }; }, async record() {} } });
  await refuses(() => denied.run(), 'admission'); assert.equal(denied.calls.length, 0);
});

test('backpressure prevents pulling another upstream chunk', async () => {
  let pulled = 0, unblock, entered;
  const gate = new Promise((r) => { unblock = r; });
  const ready = new Promise((r) => { entered = r; });
  const f = fixture({ upstream: async () => ({ responseId: 'resp_1', model: 'gpt-6.1-sol', body: (async function* () {
    pulled++; yield wire(created()); pulled++; yield wire(terminal());
  })() }) });
  const running = f.run(request(), { write: async () => { entered(); await gate; } });
  await ready; assert.equal(pulled, 1); unblock(); await running; assert.equal(pulled, 2);
});

test('disconnect after terminal, cancellation, deadline and fence retain ownership', async () => {
  const disconnect = fixture({ upstream: async () => ({ responseId: 'resp_1', model: 'gpt-6.1-sol', body: (async function* () {
    yield wire(created(), terminal()); throw new Error('SECRET disconnect');
  })() }) });
  await refuses(() => disconnect.run()); assert.equal(disconnect.records.some((r) => r.state === 'terminal'), false);
  for (const action of ['cancel', 'fence', 'timeout']) {
    let start;
    const started = new Promise((r) => { start = r; });
    const f = fixture({ policy: { requestTimeoutMs: 20 }, upstream: async () => {
      start(); return new Promise(() => {});
    } });
    const controller = new AbortController();
    const running = refuses(() => f.run(request(), { signal: controller.signal }));
    await started;
    if (action === 'cancel') controller.abort();
    if (action === 'fence') f.bridge.fence();
    await running;
    assert.equal(f.bridge.snapshot().unresolved, 1);
    assert.equal(f.records.some((r) => r.state === 'terminal'), false);
    if (action === 'fence') await refuses(() => f.run(), 'fenced');
  }
  const expired = fixture({ policy: { deadline: Date.now() - 1 } }); await refuses(() => expired.run(), 'fenced');
});

test('concurrent admission is reserved before awaiting ledger', async () => {
  let unblock, entered;
  const gate = new Promise((r) => { unblock = r; });
  const ready = new Promise((r) => { entered = r; });
  const f = fixture({ ledger: { async admit() { entered(); await gate; return { admitted: false }; }, async record() {} } });
  const first = refuses(() => f.run()); await ready; await refuses(() => f.run(), 'capacity'); unblock(); await first;
});

test('standard local tool item events and usage details survive explicit validation', async () => {
  for (const type of ['function', 'custom']) {
    const field = type === 'function' ? 'arguments' : 'input';
    const item = { type: `${type}_call`, id: 'item_1', status: 'in_progress', call_id: 'call_1', name: 'local', [field]: '' };
    // The custom wire type is custom_tool_call.
    if (type === 'custom') item.type = 'custom_tool_call';
    const eventType = type === 'function' ? 'response.function_call_arguments' : 'response.custom_tool_call_input';
    const bytes = wire(created(), { type: 'response.output_item.added', output_index: 0, item },
      { type: `${eventType}.delta`, item_id: 'item_1', output_index: 0, delta: 'local argument' },
      { type: `${eventType}.done`, item_id: 'item_1', output_index: 0, [field]: 'local argument' },
      { type: 'response.output_item.done', output_index: 0, item: { ...item, status: 'completed', [field]: 'local argument' } },
      terminal('completed', { output: [{ ...item, status: 'completed', [field]: 'local argument' }], usage: {
        ...usage, input_tokens_details: { cached_tokens: 1 }, output_tokens_details: { reasoning_tokens: 1 },
      } }));
    const f = fixture({ bytes }), b = body();
    b.tools = [type === 'function' ? { type, name: 'local', parameters: {} } : { type, name: 'local' }];
    await f.run(request(b)); assert.match(f.output.join(''), /local argument/);
  }
});

test('hosted output, forged tool deltas and secret-bearing event errors refuse', async () => {
  for (const event of [
    { type: 'response.output_item.added', output_index: 0, item: { type: 'web_search_call', id: 'item_1', status: 'completed' } },
    { type: 'response.function_call_arguments.delta', item_id: 'item_1', output_index: 0, delta: 'arbitrary' },
    { type: 'error', message: 'SECRET upstream auth header' },
    { ...delta(), error: 'SECRET upstream error' },
  ]) {
    const f = fixture({ bytes: wire(created(), event, terminal()) });
    await assert.rejects(() => f.run(), (e) => !e.message.includes('SECRET'));
    assert.equal(f.output.join('').includes('SECRET'), false);
    assert.equal(f.bridge.snapshot().unresolved, 1);
  }
  const f = fixture({ upstream: async () => { throw new BridgeError('SECRET credential'); } });
  await assert.rejects(() => f.run(), (e) => !e.message.includes('SECRET'));
});

test('pending ledger or consumer cannot defeat the local deadline', async () => {
  const never = () => new Promise(() => {});
  const pendingLedger = fixture({ policy: { requestTimeoutMs: 10 }, ledger: { admit: never, record: never } });
  await refuses(() => pendingLedger.run(), 'cancelled');
  assert.equal(pendingLedger.calls.length, 0);
  const pendingConsumer = fixture({ policy: { requestTimeoutMs: 10 } });
  await refuses(() => pendingConsumer.run(request(), { write: never }), 'cancelled');
  assert.equal(pendingConsumer.bridge.snapshot().unresolved, 1);
});

test('empty immediately resolved chunks cannot starve the deadline timer', async () => {
  const f = fixture({ policy: { requestTimeoutMs: 10 }, upstream: async () => ({
    responseId: 'resp_1', model: 'gpt-6.1-sol', body: (async function* () { for (;;) yield new Uint8Array(); })(),
  }) });
  await refuses(() => f.run(), 'cancelled');
  assert.equal(f.bridge.snapshot().unresolved, 1);
});

test('fencing before the admission microtask prevents queued dispatch', async () => {
  const f = fixture();
  const result = refuses(() => f.run(), 'cancelled');
  f.bridge.fence();
  await result;
  assert.equal(f.calls.length, 0);
  assert.equal(f.records.some((r) => r.state === 'admitted'), false);
});

test('invalid cancellation signals cannot leak errors or consume admission capacity', async () => {
  const overridden = new AbortController().signal;
  overridden.removeEventListener = () => { throw new Error('SECRET cleanup'); };
  for (const signal of [{ aborted: false }, overridden,
    { get aborted() { throw new Error('SECRET getter'); } }]) {
    const f = fixture();
    await assert.rejects(() => f.run(request(), { signal }), (e) =>
      e instanceof BridgeError && e.code === 'cancelled' && !e.message.includes('SECRET'));
    assert.deepEqual(f.bridge.snapshot(), { fenced: false, admitted: 0, active: 0, unresolved: 0 });
    assert.equal(f.calls.length, 0);
    assert.equal(f.records.length, 0);
    assert.equal((await f.run()).status, 'completed');
  }
});

test('replayed admission cannot dispatch another upstream request', async () => {
  const f = fixture({ ledger: {
    async admit() { return { admitted: true, replay: true, dispatchAuthorized: false }; },
    async record() {},
  } });
  await refuses(() => f.run(), 'admission');
  assert.equal(f.calls.length, 0);
  assert.equal(f.output.length, 0);
  assert.equal(f.bridge.snapshot().unresolved, 1);
});
