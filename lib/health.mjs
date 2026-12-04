// Health tracking: successes, failures with backoff, and per-job outcome counts.
import { edit } from './registry.mjs';

const MIN = 60_000;

export function backoff(n) {
  return Math.min(10 * MIN * 2 ** (n - 1), 30 * MIN);
}

function countOutcome(m, jobClass, firstPass) {
  if (!jobClass) return;
  const o = (m.outcomes[jobClass] ??= { attempts: 0, firstPass: 0 });
  o.attempts += 1;
  if (firstPass) o.firstPass += 1;
}

// A learned concurrency limit (recordLimit): it holds ADAPTIVE_HOLD_MS after the last refusal, then rises by one each
// ADAPTIVE_STEP_MS without another; once it is back at its ceiling (the count that was refused) there is none.
export const ADAPTIVE_HOLD_MS = 6 * 60 * MIN;
export const ADAPTIVE_STEP_MS = 30 * MIN;
export function adaptiveLimitOf(inst, now) {
  if (!Number.isInteger(inst?.adaptiveLimit)) return Infinity;
  const steps = Math.max(0, Math.floor((now - (inst.adaptiveAt ?? 0) - ADAPTIVE_HOLD_MS) / ADAPTIVE_STEP_MS) + 1);
  const limit = inst.adaptiveLimit + steps;
  return limit >= (inst.adaptiveCeiling ?? Infinity) ? Infinity : limit;
}
const ADAPTIVE_FIELDS = ['adaptiveLimit', 'adaptiveCeiling', 'adaptiveAt'];
// a learned limit back at its ceiling is dropped from the record
const tidy = (inst, now) => {
  if (inst.adaptiveLimit !== undefined && adaptiveLimitOf(inst, now) === Infinity) for (const k of ADAPTIVE_FIELDS) delete inst[k];
};

// A success lifts failure cooldowns, never a limit's (recordLimit's limitUntil): the work began before the limit.
const held = (o, now) => (o?.limitUntil > now ? o.limitUntil : null);
export function recordSuccess(registry, key, { now, jobClass, firstPass }) {
  return edit(registry, key, (m, inst) => {
    Object.assign(m, { confirmedAt: now, lastUsedAt: now, failures: 0, cooldownUntil: held(m, now), available: true, rejectedAt: null });
    if (inst) {
      Object.assign(inst, { failures: 0, cooldownUntil: held(inst, now) });
      tidy(inst, now);
    }
    countOutcome(m, jobClass, firstPass);
  });
}

// The scored record (route.mjs): the first gate verdict of each worker launch, per job class, last 10 only.
export const MAX_RESULTS = 10;
export function recordResult(registry, key, { now, jobClass, pass }) {
  return edit(registry, key, (m) => {
    const list = [...(m.results?.[jobClass] ?? []), { at: now, pass: pass === true }].slice(-MAX_RESULTS);
    m.results = { ...m.results, [jobClass]: list };
  });
}

const FAILURE_KINDS = ['model-rejected', 'provider', 'unknown'];

export function recordFailure(registry, key, { now, kind = 'unknown' }) {
  if (!FAILURE_KINDS.includes(kind)) throw new Error(`unknown failure kind: ${kind}; valid: ${FAILURE_KINDS.join(', ')}`);
  return edit(registry, key, (m, inst) => {
    m.failures += 1; // a provider failure says nothing about the work: no outcome, only the backoff below
    if (kind === 'model-rejected') {
      m.available = false;
      m.rejectedAt = now;
      return;
    }
    // a failure whose reply names no reason (limits.mjs) cools only the model: the instance's other models may still
    // run. A quota or a sign-out names itself (recordLimit), and only those cool the instance.
    m.cooldownUntil = now + backoff(m.failures);
  });
}

// A limit, sign-out or capacity failure (limits.mjs): no failure strike, the provider said why. It cools what the
// provider stopped until it said it is back: `limit` the instance's models of the same family (one account pool, as
// antigravity keeps one per family; an unknown family means all of them), `auth` the instance, `capacity` the model.
const LIMIT_KINDS = ['limit', 'auth', 'capacity'];
const later = (a, b) => Math.max(a ?? 0, b);
// limitStrikes: refusals in a row, each while the hold before it still stood (usage.mjs lifts it ever later)
const strikes = (o, at) => (o.limitUntil > at ? (o.limitStrikes ?? 1) + 1 : 1);
const hold = (o, until, at) => Object.assign(o, {
  cooldownUntil: later(o.cooldownUntil, until), ...(at ? { limitAt: at, limitStrikes: strikes(o, at) } : {}), limitUntil: later(o.limitUntil, until),
});
// A refusal for too many threads at once: only one whose text says so, and names no quota. A quota, a rate limit or
// an overloaded provider (503/529) says nothing about how many threads the account may run.
// a bare "Too Many Requests" is a rate limit: only requests said to be concurrent or parallel count
const CONCURRENCY = /concurren|too many (?:(?:concurrent|parallel) )?(?:sessions|connections)|too many (?:concurrent|parallel) requests|parallel (?:request|session)|max(?:imum)? (?:number of )?(?:concurrent|active|parallel)/i;
const QUOTA = /usage|weekly|daily|per day|\bRPD\b|\bTPD\b|hourly|session limit|hit your limit|(?:usage|weekly|daily|monthly|session|opus|sonnet|fable|\d+-hour) limit reached|resource_exhausted|credit|quota/i;
const concurrent = ({ reason }) => CONCURRENCY.test(reason ?? '') && !QUOTA.test(reason ?? '');

// now: when the provider refused. Kept as limitAt, so a later usage reading that shows room can end the hold (usage.mjs).
// running (optional): threads on the instance when it refused, the refused one included. A concurrency refusal
// (concurrent) that covers the whole instance then learns its limit: one below that, never above a live one. With
// one thread running nothing is learned: a limit of 1 is its own ceiling (adaptiveLimitOf).
export function recordLimit(registry, key, limit, now, { running } = {}) {
  const { kind, until } = limit;
  if (!LIMIT_KINDS.includes(kind)) throw new Error(`unknown limit kind: ${kind}; valid: ${LIMIT_KINDS.join(', ')}`);
  const m = registry.models[key];
  if (!m) throw new Error(`unknown model key: ${key}`);
  const next = structuredClone(registry);
  const inst = next.instances[m.instance];
  if (kind === 'auth' && inst) {
    hold(inst, until, now);
    return next;
  }
  const pool = (o) => o.instance === m.instance && (m.family === 'unknown' || !m.family || o.family === m.family);
  const hit = kind === 'limit' ? Object.values(next.models).filter(pool) : [next.models[key]]; // auth with no instance: the model
  for (const o of hit) hold(o, until, now);
  const all = Object.values(next.models).filter((o) => o.instance === m.instance);
  const whole = all.every((o) => hit.includes(o));
  if (inst && kind === 'limit' && whole) hold(inst, until, now);
  if (inst && Number.isInteger(running) && running > 1 && concurrent(limit) && whole) {
    const live = adaptiveLimitOf(inst, now);
    Object.assign(inst, {
      adaptiveLimit: Math.min(live, Math.max(1, running - 1)), adaptiveCeiling: Math.max(live === Infinity ? 0 : inst.adaptiveCeiling, running), adaptiveAt: now,
    });
  }
  return next;
}

export function markUsed(registry, key, now) {
  return edit(registry, key, (m) => { m.lastUsedAt = now; });
}

// A thread that completed proves its instance is up, whatever the gate later says about the work.
export function markAlive(registry, key, now) {
  return edit(registry, key, (m, inst) => {
    if (inst) {
      Object.assign(inst, { failures: 0, cooldownUntil: held(inst, now) });
      tidy(inst, now);
    }
  });
}
