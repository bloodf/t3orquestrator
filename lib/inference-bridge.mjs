import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';

const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const exact = (v, allowed) => object(v) && Object.keys(v).every((k) => allowed.includes(k));
const integer = (n) => Number.isSafeInteger(n) && n > 0;
const id = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(v);
const errorCodes = new Set(['input', 'body-fields', 'request-policy', 'output-token-limit', 'instructions', 'tools', 'reasoning', 'configuration', 'fenced', 'route', 'capability', 'headers', 'cancelled', 'body', 'request-byte-limit', 'json', 'capacity', 'admission', 'upstream-binding', 'frame-limit', 'sse', 'terminal', 'duplicate-terminal', 'sse-json', 'event', 'identity', 'created', 'status', 'usage-or-status', 'stream', 'stream-limit', 'utf8', 'truncated-or-missing-terminal', 'upstream-or-journal', 'output-part', 'output-item']);
const fail = (code) => { throw new BridgeError(code); };
export class BridgeError extends Error {
  constructor(code) { code = errorCodes.has(code) ? code : 'upstream-or-journal'; super(`inference-bridge:${code}`); this.name = 'BridgeError'; this.code = code; }
}
const digest = (s) => createHash('sha256').update(s).digest();
const signalAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted').get;
const addListener = EventTarget.prototype.addEventListener;
const removeListener = EventTarget.prototype.removeEventListener;

function validateSignal(signal) {
  if (signal === undefined) return false;
  try {
    const aborted = signalAborted.call(signal);
    if (signal.addEventListener !== addListener || signal.removeEventListener !== removeListener) fail('cancelled');
    return aborted;
  } catch { fail('cancelled'); }
}

function validateInput(input) {
  if (typeof input === 'string') return;
  if (!Array.isArray(input)) fail('input');
  for (const item of input) {
    if (!object(item)) fail('input');
    if (['function_call_output', 'custom_tool_call_output'].includes(item.type)) {
      if (!exact(item, ['type', 'call_id', 'output']) || !id(item.call_id) || typeof item.output !== 'string') fail('input');
    } else if (['function_call', 'custom_tool_call'].includes(item.type)) {
      const field = item.type === 'function_call' ? 'arguments' : 'input';
      if (!exact(item, ['type', 'call_id', 'name', field]) || !id(item.call_id) || !id(item.name) || typeof item[field] !== 'string') fail('input');
    } else {
      if (!exact(item, ['type', 'role', 'content']) || (item.type !== undefined && item.type !== 'message')
          || !['user', 'assistant', 'system', 'developer'].includes(item.role)) fail('input');
      if (typeof item.content === 'string') continue;
      if (!Array.isArray(item.content) || !item.content.every((c) => exact(c, ['type', 'text'])
          && c.type === 'input_text' && typeof c.text === 'string')) fail('input');
    }
  }
}

function validateBody(body, policy) {
  if (!exact(body, ['model', 'input', 'instructions', 'stream', 'store', 'background', 'tools', 'tool_choice',
    'parallel_tool_calls', 'max_output_tokens', 'reasoning', 'previous_response_id'])) fail('body-fields');
  if (body.model !== policy.model || body.stream !== true || body.store !== false
      || (body.background !== undefined && body.background !== false) || body.previous_response_id !== undefined) fail('request-policy');
  if (!integer(body.max_output_tokens) || body.max_output_tokens > policy.maxOutputTokens) fail('output-token-limit');
  if (body.instructions !== undefined && typeof body.instructions !== 'string') fail('instructions');
  if (body.parallel_tool_calls !== undefined && typeof body.parallel_tool_calls !== 'boolean') fail('tools');
  if (body.reasoning !== undefined && (!exact(body.reasoning, ['effort'])
      || !policy.reasoningEfforts.includes(body.reasoning.effort))) fail('reasoning');
  validateInput(body.input);
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) fail('tools');
    const names = new Set();
    for (const tool of body.tools) {
      if (!object(tool) || !id(tool.name) || names.has(tool.name)) fail('tools');
      names.add(tool.name);
      if (tool.description !== undefined && typeof tool.description !== 'string') fail('tools');
      if (tool.type === 'function') {
        if (!exact(tool, ['type', 'name', 'description', 'parameters', 'strict']) || !object(tool.parameters)
            || (tool.strict !== undefined && typeof tool.strict !== 'boolean')) fail('tools');
        // Schemas describe local arguments. External schema resolution is unsupported.
        if (/"\$(?:ref|id|schema)"\s*:/.test(JSON.stringify(tool.parameters))) fail('tools');
      } else if (tool.type === 'custom') {
        if (!exact(tool, ['type', 'name', 'description', 'format'])
            || (tool.format !== undefined && (!exact(tool.format, ['type']) || tool.format.type !== 'text'))) fail('tools');
      } else fail('tools');
    }
  }
  if (body.tool_choice !== undefined && !['auto', 'none', 'required'].includes(body.tool_choice)) fail('tools');
  return body;
}

function safePart(part) {
  if (!exact(part, ['type', 'text', 'annotations', 'logprobs']) || part.type !== 'output_text' || typeof part.text !== 'string'
      || (part.annotations !== undefined && (!Array.isArray(part.annotations) || part.annotations.length))
      || (part.logprobs !== undefined && (!Array.isArray(part.logprobs) || part.logprobs.length))) fail('output-part');
  return { type: 'output_text', text: part.text, annotations: [] };
}

function safeItem(item, tools) {
  if (!object(item) || !id(item.id) || !['in_progress', 'completed', 'incomplete'].includes(item.status)) fail('output-item');
  if (item.type === 'message') {
    if (!exact(item, ['type', 'id', 'status', 'role', 'content']) || item.role !== 'assistant' || !Array.isArray(item.content)) fail('output-item');
    return { ...item, content: item.content.map(safePart) };
  }
  const field = item.type === 'function_call' ? 'arguments' : 'input';
  const type = item.type === 'function_call' ? 'function' : 'custom';
  if (!['function_call', 'custom_tool_call'].includes(item.type) || !exact(item, ['type', 'id', 'status', 'call_id', 'name', field])
      || !id(item.call_id) || !tools.some((t) => t.type === type && t.name === item.name) || typeof item[field] !== 'string') fail('output-item');
  return { ...item };
}

/**
 * Callable protocol core only. The trusted adapter owns TLS, credentials and response metadata.
 * ledger.admit(record) must durably, atomically reserve job/account capacity before returning
 * { admitted: true, dispatchAuthorized: true, replay: false }; it must enforce the supplied limits across restarts and bridge instances.
 * ledger.record(record) must durably append before resolving. Neither callback releases ownership.
 * upstream({ request, requestId, signal }) returns { responseId, model, body: AsyncIterable<Uint8Array> }.
 * write(bytes) is awaited for backpressure. Terminal bytes wait for clean EOF and durable evidence.
 */
export function createInferenceBridge({ policy, capability, upstream, ledger }) {
  const required = ['jobId', 'instanceId', 'model', 'deadline', 'maxRequests', 'maxConcurrent', 'maxRequestBytes',
    'maxStreamBytes', 'maxFrameBytes', 'maxOutputTokens', 'requestTimeoutMs', 'reasoningEfforts'];
  if (!exact(policy, required) || required.some((k) => policy[k] === undefined)
      || !id(policy.jobId) || !id(policy.instanceId) || typeof policy.model !== 'string' || !/^[A-Za-z0-9_.-]{1,200}$/.test(policy.model)
      || !Number.isSafeInteger(policy.deadline)
      || !required.filter((k) => k.startsWith('max') || k === 'requestTimeoutMs').every((k) => integer(policy[k]))
      || policy.maxFrameBytes > policy.maxStreamBytes || !Array.isArray(policy.reasoningEfforts)
      || !policy.reasoningEfforts.every((s) => ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(s))
      || typeof capability !== 'string' || capability.length < 32 || capability.length > 256
      || typeof upstream !== 'function' || typeof ledger?.admit !== 'function' || typeof ledger?.record !== 'function') fail('configuration');
  policy = structuredClone(policy);
  const capabilityHash = digest(`Bearer ${capability}`);
  const active = new Set();
  let fenced = false, admitted = 0, unresolved = 0;
  return Object.freeze({
    fence() { fenced = true; for (const controller of active) controller.abort(); },
    snapshot() { return { fenced, admitted, active: active.size, unresolved }; },
    async dispatch(request, { write, signal } = {}) {
      if (fenced || Date.now() >= policy.deadline) fail('fenced');
      if (!exact(request, ['method', 'path', 'headers', 'body']) || request.method !== 'POST' || request.path !== '/v1/responses') fail('route');
      if (!exact(request.headers, ['authorization', 'content-type', 'accept'])
          || typeof request.headers.authorization !== 'string' || request.headers.authorization.length > 300
          || !timingSafeEqual(capabilityHash, digest(request.headers.authorization))) fail('capability');
      if (request.headers['content-type'] !== 'application/json'
          || (request.headers.accept !== undefined && request.headers.accept !== 'text/event-stream')) fail('headers');
      if (typeof write !== 'function' || validateSignal(signal)) fail('cancelled');
      if (!(typeof request.body === 'string' || request.body instanceof Uint8Array)) fail('body');
      if (Buffer.byteLength(request.body) > policy.maxRequestBytes) fail('request-byte-limit');
      let body;
      try {
        const text = typeof request.body === 'string' ? request.body : new TextDecoder('utf-8', { fatal: true }).decode(request.body);
        body = JSON.parse(text);
      } catch { fail('json'); }
      validateBody(body, policy);
      if (admitted >= policy.maxRequests || unresolved >= policy.maxConcurrent) fail('capacity');
      const controller = new AbortController();
      const cancel = () => controller.abort();
      try { if (signal !== undefined) addListener.call(signal, 'abort', cancel, { once: true }); }
      catch { fail('cancelled'); }
      // Reserve locally before the first await. Unknown remote requests keep their slot.
      admitted++; unresolved++; active.add(controller);
      const localDeadline = Math.min(Date.now() + policy.requestTimeoutMs, policy.deadline);
      const timer = setTimeout(cancel, Math.max(0, localDeadline - Date.now()));
      const record = { jobId: policy.jobId, instanceId: policy.instanceId, requestId: randomUUID(), model: policy.model };
      let reserved = false, iterator;
      const aborted = new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(new BridgeError('cancelled')), { once: true }));
      // All untrusted I/O is raced against cancellation; late results can never emit bytes.
      const wait = (operation) => {
        if (controller.signal.aborted || Date.now() >= localDeadline) fail('cancelled');
        return Promise.race([Promise.resolve().then(() => { if (controller.signal.aborted || Date.now() >= localDeadline) fail('cancelled'); return operation(); }), aborted]);
      };
      const journal = (state, extra = {}) => wait(() => ledger.record({ ...record, state, ...extra }));
      const send = (event) => wait(() => write(Buffer.from(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)));
      try {
        const admission = await wait(() => ledger.admit({ ...record, state: 'admitted', limits: structuredClone(policy), maxOutputTokens: body.max_output_tokens }));
        if (admission?.admitted !== true || admission.dispatchAuthorized !== true || admission.replay !== false) fail('admission');
        reserved = true;
        if (fenced) fail('fenced');
        const response = await wait(() => upstream({ request: structuredClone(body), requestId: record.requestId, signal: controller.signal }));
        if (!id(response?.responseId) || response.model !== policy.model || typeof response.body?.[Symbol.asyncIterator] !== 'function') fail('upstream-binding');
        record.responseId = response.responseId;
        await journal('bound');
        iterator = response.body[Symbol.asyncIterator]();
        const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
        let pending = '', total = 0, created = false, terminal, done = false;
        const items = new Map();
        const frame = async (text) => {
          if (Buffer.byteLength(text) > policy.maxFrameBytes) fail('frame-limit');
          let eventName, data;
          for (const line of text.split('\n')) {
            if (line.startsWith('event: ') && eventName === undefined) eventName = line.slice(7);
            else if (line.startsWith('data: ') && data === undefined) data = line.slice(6);
            else fail('sse');
          }
          if (data === '[DONE]') {
            if (!terminal || done || eventName !== undefined) fail('terminal');
            done = true; return;
          }
          if (terminal || done) fail('duplicate-terminal');
          let event;
          try { event = JSON.parse(data); } catch { fail('sse-json'); }
          if (!object(event) || typeof event.type !== 'string' || (eventName !== undefined && event.type !== eventName)) fail('event');
          if (event.response_id !== undefined && event.response_id !== record.responseId) fail('identity');
          if (event.model !== undefined && event.model !== policy.model) fail('identity');
          if (event.type === 'response.created' || event.type === 'response.in_progress' || ['response.completed', 'response.failed', 'response.incomplete'].includes(event.type)) {
            const r = event.response;
            if (!object(r) || r.id !== record.responseId || r.model !== policy.model) fail('identity');
            if (event.type === 'response.created') {
              if (created || r.status !== 'in_progress') fail('created');
              created = true;
            } else if (!created) fail('created');
            if (event.type === 'response.in_progress' && r.status !== 'in_progress') fail('status');
            const safe = { type: event.type, response: { id: r.id, model: r.model, status: r.status } };
            if (event.type !== 'response.created' && event.type !== 'response.in_progress') {
              const status = event.type.slice('response.'.length);
              if (r.status !== status || !exact(r.usage, ['input_tokens', 'output_tokens', 'total_tokens', 'input_tokens_details', 'output_tokens_details'])
                  || !['input_tokens', 'output_tokens', 'total_tokens'].every((k) => Number.isSafeInteger(r.usage[k]) && r.usage[k] >= 0)
                  || r.usage.output_tokens > body.max_output_tokens
                  || r.usage.total_tokens !== r.usage.input_tokens + r.usage.output_tokens) fail('usage-or-status');
              for (const [key, field] of [['input_tokens_details', 'cached_tokens'], ['output_tokens_details', 'reasoning_tokens']]) {
                if (r.usage[key] !== undefined && (!exact(r.usage[key], [field]) || !Number.isSafeInteger(r.usage[key][field])
                    || r.usage[key][field] < 0 || r.usage[key][field] > r.usage[key === 'input_tokens_details' ? 'input_tokens' : 'output_tokens'])) fail('usage-or-status');
              }
              safe.response.usage = { ...r.usage };
              if (r.output !== undefined) {
                if (!Array.isArray(r.output)) fail('output-item');
                safe.response.output = r.output.map((item) => safeItem(item, body.tools ?? []));
              }
              terminal = safe; return;
            }
            await send(safe); return;
          }
          if (!created) fail('created');
          const itemEvents = ['response.output_item.added', 'response.output_item.done'];
          const partEvents = ['response.content_part.added', 'response.content_part.done'];
          const doneEvents = ['response.output_text.done', 'response.function_call_arguments.done', 'response.custom_tool_call_input.done'];
          if ([...itemEvents, ...partEvents, ...doneEvents].includes(event.type)) {
            const field = itemEvents.includes(event.type) ? 'item' : partEvents.includes(event.type) ? 'part'
              : event.type === 'response.output_text.done' ? 'text' : event.type === 'response.function_call_arguments.done' ? 'arguments' : 'input';
            if (!exact(event, ['type', 'response_id', 'item_id', 'output_index', 'content_index', 'sequence_number', field])
                || !Number.isSafeInteger(event.output_index) || event.output_index < 0
                || (!itemEvents.includes(event.type) && !id(event.item_id))
                || (event.content_index !== undefined && (!Number.isSafeInteger(event.content_index) || event.content_index < 0))
                || (event.sequence_number !== undefined && (!Number.isSafeInteger(event.sequence_number) || event.sequence_number < 0))) fail('event');
            const safe = { ...event };
            if (field === 'item') {
              safe.item = safeItem(event.item, body.tools ?? []);
              if (event.type === 'response.output_item.added') {
                if (items.has(safe.item.id)) fail('output-item');
                items.set(safe.item.id, safe.item.type);
              } else if (items.get(safe.item.id) !== safe.item.type) fail('output-item');
            }
            else if (field === 'part') safe.part = safePart(event.part);
            else if (typeof event[field] !== 'string') fail('event');
            if (['arguments', 'input'].includes(field) && items.get(event.item_id) !== (field === 'arguments' ? 'function_call' : 'custom_tool_call')) fail('output-item');
            await send(safe); return;
          }
          if (!['response.output_text.delta', 'response.function_call_arguments.delta', 'response.custom_tool_call_input.delta'].includes(event.type)
              || !exact(event, ['type', 'response_id', 'item_id', 'output_index', 'content_index', 'delta', 'sequence_number'])
              || typeof event.delta !== 'string' || !id(event.item_id)
              || !Number.isSafeInteger(event.output_index) || event.output_index < 0
              || (event.content_index !== undefined && (!Number.isSafeInteger(event.content_index) || event.content_index < 0))
              || (event.sequence_number !== undefined && (!Number.isSafeInteger(event.sequence_number) || event.sequence_number < 0))) fail('event');
          if (event.type !== 'response.output_text.delta' && items.get(event.item_id) !== (event.type === 'response.function_call_arguments.delta' ? 'function_call' : 'custom_tool_call')) fail('output-item');
          await send(event);
        };
        for (;;) {
          const chunk = await wait(() => iterator.next());
          if (chunk.done) break;
          if (!(chunk.value instanceof Uint8Array)) fail('stream');
          total += chunk.value.byteLength;
          if (total > policy.maxStreamBytes) fail('stream-limit');
          try { pending += decoder.decode(chunk.value, { stream: true }); } catch { fail('utf8'); }
          // CRLF is accepted; bare CR, comments and extension fields are unsupported.
          pending = pending.replace(/\r\n/g, '\n');
          let end;
          while ((end = pending.indexOf('\n\n')) !== -1) {
            const text = pending.slice(0, end); pending = pending.slice(end + 2);
            await frame(text);
          }
          if (Buffer.byteLength(pending) > policy.maxFrameBytes) fail('frame-limit');
        }
        try { pending += decoder.decode(); } catch { fail('utf8'); }
        if (pending.length || !terminal) fail('truncated-or-missing-terminal');
        await journal('terminal', { status: terminal.response.status, usage: terminal.response.usage, cleanEof: true });
        await send(terminal);
        unresolved--;
        return { ...record, status: terminal.response.status, usage: terminal.response.usage, cleanEof: true, durable: true, accountReleaseAuthorized: false };
      } catch (error) {
        controller.abort();
        // A failed admission may already have persisted. Keep its slot and never retry here.
        try { Promise.resolve(ledger.record({ ...record, state: 'uncertain', admissionAcknowledged: reserved, reservationRetained: true })).catch(() => {}); } catch { /* ownership stays retained */ }
        throw new BridgeError(error instanceof BridgeError ? error.code : 'upstream-or-journal');
      } finally {
        clearTimeout(timer); active.delete(controller);
        try { if (signal !== undefined) removeListener.call(signal, 'abort', cancel); }
        catch { fail('cancelled'); }
        // Closing a local iterator is cleanup only, never evidence of remote completion.
        try { Promise.resolve(iterator?.return?.()).catch(() => {}); } catch { /* no raw errors escape */ }
      }
    },
  });
}
