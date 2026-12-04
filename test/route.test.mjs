import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { route } from '../lib/route.mjs';

const rules = JSON.parse(readFileSync(new URL('../playbook/routing.json', import.meta.url), 'utf8'));

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); Object.values(o).forEach(deepFreeze); }
  return o;
}
const inst = (over = {}) => ({ enabled: true, constraints: [], limit: 2, failures: 0, cooldownUntil: null, ...over });
const mod = (instance, model, tier, over = {}) => [`${instance}::${model}`, {
  instance, model, family: 'fam-a', tier, tierSource: 'user', available: true, confirmedAt: null,
  failures: 0, cooldownUntil: null, lastUsedAt: null, ...over,
}];
const reg = (instances, models) => ({ version: 1, instances, models: Object.fromEntries(models) });
const go = (registry, over = {}) => route({ registry: deepFreeze(registry), rules, job: 'implement', now: 1000, ...over });
const keys = (r) => r.candidates.map((c) => c.key);

test('routing.json lists the expected jobs', () => {
  assert.deepEqual(Object.keys(rules.jobs).sort(), [
    'architecture', 'debug-hard', 'decide', 'docs', 'explore', 'fix', 'implement', 'implement-complex',
    'mechanical', 'plan', 'review', 'summarize', 'test',
  ]);
});

test('unknown job throws listing valid jobs', () => {
  assert.throws(() => go(reg({ a: inst() }, [mod('a', 'm', 2)]), { job: 'nope' }), /unknown job "nope".*plan.*review/);
});

test('author minTier requires authorTier', () => {
  const r = reg({ a: inst() }, [mod('a', 'm', 2)]);
  assert.throws(() => go(r, { job: 'fix' }), /authorTier/);
  assert.throws(() => go(r, { job: 'fix', authorTier: 5 }), /authorTier/);
  assert.deepEqual(keys(go(r, { job: 'fix', authorTier: 2 })), ['a::m']);
});

test('eligibility: tier floor', () => {
  const r = reg({ a: inst() }, [mod('a', 'low', 1), mod('a', 'mid', 2), mod('a', 'top', 4)]);
  assert.deepEqual(keys(go(r, { job: 'implement-complex' })), ['a::top']);
});

test('eligibility: disabled instance, missing instance, unavailable model', () => {
  const r = reg({ a: inst({ enabled: false }), b: inst() }, [
    mod('a', 'm', 2), mod('ghost', 'm', 2), mod('b', 'gone', 2, { available: false }), mod('b', 'ok', 2),
  ]);
  assert.deepEqual(keys(go(r)), ['b::ok']);
});

test('eligibility: cooldowns honoured, expired ones ignored', () => {
  const r = reg({ a: inst({ cooldownUntil: 2000 }), b: inst(), c: inst({ cooldownUntil: 1000 }) }, [
    mod('a', 'm', 2), mod('b', 'hot', 2, { cooldownUntil: 1500 }), mod('b', 'cool', 2, { cooldownUntil: 999 }), mod('c', 'm', 2),
  ]);
  assert.deepEqual(keys(go(r)), ['b::cool', 'c::m']);
});

test('eligibility: concurrency limit and exclude', () => {
  const r = reg({ a: inst({ limit: 1 }), b: inst() }, [mod('a', 'm', 2), mod('b', 'x', 2), mod('b', 'y', 2)]);
  assert.deepEqual(keys(go(r, { running: { a: 1 }, exclude: ['b::x'] })), ['b::y']);
});

test('ordering: tier, then load, then lastUsedAt (never first), then key', () => {
  const r = reg({ a: inst({ limit: 5 }), b: inst({ limit: 5 }) }, [
    mod('a', 'hi', 3), mod('a', 'z', 2, { lastUsedAt: 5 }), mod('a', 'y', 2, { lastUsedAt: 1 }),
    mod('b', 'q', 2), mod('b', 'p', 2),
  ]);
  assert.deepEqual(keys(go(r, { running: { a: 2, b: 1 } })), ['b::p', 'b::q', 'a::y', 'a::z', 'a::hi']);
  assert.deepEqual(keys(go(r, { running: {} })), ['b::p', 'b::q', 'a::y', 'a::z', 'a::hi']);
});

test('candidate shape and confirmed flag', () => {
  const r = reg({ a: inst() }, [mod('a', 'm', 2, { confirmedAt: 7 }), mod('a', 'n', 2)]);
  const out = go(r);
  assert.deepEqual(out.candidates[0], { key: 'a::m', instance: 'a', model: 'm', tier: 2, family: 'fam-a', confirmed: true });
  assert.equal(out.candidates[1].confirmed, false);
  assert.equal(out.retryAt, null);
});

test('differentFamily: only other families, never the author family or unknown', () => {
  const r = reg({ a: inst() }, [
    mod('a', 'same', 2, { family: 'fam-a' }), mod('a', 'unk', 2, { family: 'unknown' }),
    mod('a', 'other', 3, { family: 'fam-b' }),
  ]);
  const out = go(r, { job: 'review', authorTier: 2, authorFamily: 'fam-a' });
  assert.deepEqual(keys(out), ['a::other']);
  assert.equal(out.candidates[0].sameFamily, undefined);
});

test('differentFamily: a multi-unit review excludes every author family, and fails loudly when none is left', () => {
  const r = reg({ a: inst() }, [
    mod('a', 'x', 3, { family: 'fam-a' }), mod('a', 'y', 3, { family: 'fam-b' }), mod('a', 'z', 2, { family: 'fam-c' }),
  ]);
  assert.deepEqual(keys(go(r, { job: 'review', authorTier: 2, authorFamily: ['fam-a', 'fam-b'] })), ['a::z']);
  const none = go(r, { job: 'review', authorTier: 2, authorFamily: ['fam-a', 'fam-b', 'fam-c'] });
  assert.deepEqual(none.candidates, []);
  assert.equal(none.blocked, 'family');
  assert.match(none.reason, /no usable model outside the author families \(fam-a, fam-b, fam-c\)/);
});

test('differentFamily: composite families overlap on any part, on either side', () => {
  const r = reg({ a: inst() }, [
    mod('a', 'anth', 3, { family: 'anthropic' }), mod('a', 'mix', 3, { family: 'openai+anthropic' }), mod('a', 'oa', 3, { family: 'openai' }),
  ]);
  assert.deepEqual(keys(go(r, { job: 'review', authorTier: 2, authorFamily: ['google+anthropic'] })), ['a::oa']);
  assert.deepEqual(keys(go(r, { job: 'review', authorTier: 2, authorFamily: 'anthropic' })), ['a::oa']);
  assert.deepEqual(keys(go(r, { job: 'review', authorTier: 2, authorFamily: 'google' })), ['a::anth', 'a::mix', 'a::oa']);
});

test('below tier: best available flagged when nothing reaches the floor', () => {
  const r = reg({ a: inst() }, [mod('a', 'low', 1), mod('a', 'mid', 2), mod('a', 'mid2', 2)]);
  const out = go(r, { job: 'plan' });
  assert.equal(out.reason, 'no model at tier 4; using best available');
  assert.deepEqual(keys(out), ['a::mid', 'a::mid2']);
  assert.ok(out.candidates.every((c) => c.belowTier === true));
});

test('below tier does not apply when a cooling model reaches the floor', () => {
  const r = reg({ a: inst() }, [mod('a', 'top', 4, { cooldownUntil: 5000 }), mod('a', 'mid', 2)]);
  const out = go(r, { job: 'plan' });
  assert.deepEqual(out.candidates, []);
  assert.equal(out.reason, 'all cooling down');
  assert.equal(out.retryAt, 5000);
});

test('blocked reasons: cooling (earliest retry), limit, excluded', () => {
  const cool = reg({ a: inst({ cooldownUntil: 3000 }), b: inst() }, [mod('a', 'm', 2), mod('b', 'm', 2, { cooldownUntil: 2500 })]);
  const c = go(cool);
  assert.deepEqual([c.reason, c.retryAt], ['all cooling down', 2500]);
  const lim = go(reg({ a: inst({ limit: 1 }) }, [mod('a', 'm', 2)]), { running: { a: 1 } });
  assert.deepEqual([lim.reason, lim.retryAt, lim.candidates], ['all at concurrency limit', null, []]);
  const ex = go(reg({ a: inst() }, [mod('a', 'm', 2)]), { exclude: ['a::m'] });
  assert.deepEqual([ex.reason, ex.retryAt], ['all excluded', null]);
});

test('retryAt waits for both model and instance cooldown', () => {
  const r = reg({ a: inst({ cooldownUntil: 3000 }) }, [mod('a', 'm', 2, { cooldownUntil: 2000 })]);
  assert.equal(go(r).retryAt, 3000);
});

test('no usable model in registry', () => {
  const out = go(reg({ a: inst({ enabled: false }) }, [mod('a', 'm', 2)]));
  assert.deepEqual(out, { candidates: [], blocked: 'empty', reason: 'no usable model in registry; run sync', retryAt: null });
  assert.equal(go(reg({}, [])).reason, 'no usable model in registry; run sync');
});

test('determinism and no mutation', () => {
  const r = deepFreeze(reg({ a: inst(), b: inst() }, [mod('a', 'm', 2), mod('b', 'm', 2), mod('b', 'n', 3)]));
  const args = { registry: r, rules: deepFreeze(structuredClone(rules)), job: 'implement', now: 1000, running: deepFreeze({ a: 1 }), exclude: deepFreeze([]) };
  const first = route(args);
  assert.deepEqual(route(args), first);
  assert.deepEqual(route(args), first);
});

test('blocked codes: null, cooling, limit, excluded, mixed, empty', () => {
  assert.equal(go(reg({ a: inst() }, [mod('a', 'm', 2)])).blocked, null);
  assert.equal(go(reg({ a: inst() }, [mod('a', 'm', 2, { cooldownUntil: 5000 })])).blocked, 'cooling');
  assert.equal(go(reg({ a: inst({ limit: 1 }) }, [mod('a', 'm', 2)]), { running: { a: 1 } }).blocked, 'limit');
  assert.equal(go(reg({ a: inst() }, [mod('a', 'm', 2)]), { exclude: ['a::m'] }).blocked, 'excluded');
  const mixed = go(reg({ a: inst() }, [mod('a', 'm', 2, { cooldownUntil: 5000 }), mod('a', 'n', 2)]), { exclude: ['a::n'] });
  assert.equal(mixed.blocked, 'mixed');
  assert.equal(go(reg({}, [])).blocked, 'empty');
});

test('ordering: load alone decides between same-tier models on different instances', () => {
  const r = reg({ a: inst({ limit: 9 }), b: inst({ limit: 9 }) }, [mod('a', 'm', 2), mod('b', 'm', 2)]);
  assert.deepEqual(keys(go(r, { running: { a: 3, b: 1 } })), ['b::m', 'a::m']);
  assert.deepEqual(keys(go(r, { running: { a: 1, b: 3 } })), ['a::m', 'b::m']);
});

test('ordering: lastUsedAt alone decides, never-used first', () => {
  const r = reg({ a: inst(), b: inst() }, [mod('a', 'm', 2, { lastUsedAt: 50 }), mod('b', 'm', 2, { lastUsedAt: 10 }), mod('c', 'm', 2)]);
  r.instances.c = inst();
  assert.deepEqual(keys(go(r)), ['c::m', 'b::m', 'a::m']);
});

test('differentFamily job without authorFamily throws', () => {
  const r = reg({ a: inst() }, [mod('a', 'm', 2)]);
  assert.throws(() => go(r, { job: 'review', authorTier: 2 }), /job "review" needs authorFamily \(use "unknown" if not known\)/);
});

test('a rejected (unavailable) model is not routable', () => {
  const r = reg({ a: inst() }, [mod('a', 'm', 2, { available: false, rejectedAt: 5 }), mod('a', 'n', 2)]);
  assert.deepEqual(keys(go(r)), ['a::n']);
});

test('instance limit null uses defaultLimit; a number is an explicit override', () => {
  const r = reg({ a: inst({ limit: null }), b: inst({ limit: 3 }) }, [mod('a', 'm', 2), mod('b', 'm', 2)]);
  assert.deepEqual(keys(go(r, { running: { a: 1, b: 2 }, defaultLimit: 1 })), ['b::m']);
  assert.deepEqual(keys(go(r, { running: { a: 1, b: 2 }, defaultLimit: 2 })), ['a::m', 'b::m']);
  assert.deepEqual(keys(go(r, { running: { a: 1 } })), ['b::m', 'a::m']);
  assert.deepEqual(keys(go(r, { running: { a: 9 } })), ['b::m', 'a::m']); // no fixed default limit
  assert.equal(go(r, { running: { a: 1, b: 3 }, defaultLimit: 1 }).blocked, 'limit');
});

test('adaptive limit: a provider refusal limits its instance, rising again after 6 h; a user limit always wins', () => {
  const held = { limit: null, adaptiveLimit: 2, adaptiveCeiling: 3, adaptiveAt: 1000 };
  const r = reg({ a: inst(held), b: inst({ limit: null }) }, [mod('a', 'm', 2), mod('b', 'm', 2)]);
  assert.deepEqual(keys(go(r, { running: { a: 2 } })), ['b::m']); // at its refusal's limit
  assert.deepEqual(keys(go(r, { running: { a: 1 } })), ['b::m', 'a::m']);
  assert.deepEqual(keys(go(r, { running: { a: 2 }, now: 1000 + 6 * 3600_000 - 1 })), ['b::m']); // still held
  assert.deepEqual(keys(go(r, { running: { a: 2 }, now: 1000 + 6 * 3600_000 })), ['b::m', 'a::m']); // back at its ceiling
  assert.deepEqual(keys(go(r, { running: { a: 2 }, defaultLimit: 4 })), ['b::m', 'a::m']); // machine perInstanceLimit wins
  const own = reg({ a: inst({ ...held, limit: 3 }) }, [mod('a', 'm', 2)]);
  assert.deepEqual(keys(go(own, { running: { a: 2 } })), ['a::m']); // the instance's own limit wins
});

test('a wanted tier merely at its limit does not hold back a lower-tier fallback on another instance', () => {
  const r = reg({
    a: inst({ limit: null, adaptiveLimit: 1, adaptiveCeiling: 2, adaptiveAt: 1000 }),
    b: inst({ limit: null }),
    c: inst({ limit: null }),
  }, [mod('a', 'm3', 3), mod('b', 'm3', 3, { cooldownUntil: 1000 + 3600_000 }), mod('c', 'm2', 2)]);
  const out = go(r, { job: 'implement-complex', running: { a: 1 } });
  assert.deepEqual(keys(out), ['c::m2']);
  assert.match(out.reason, /or at its concurrency limit; using tier 2/);
  // the wanted tier back within minutes: still waited for
  const soon = reg({ ...r.instances }, [mod('a', 'm3', 3), mod('b', 'm3', 3, { cooldownUntil: 1000 + 60_000 }), mod('c', 'm2', 2)]);
  assert.deepEqual(keys(go(soon, { job: 'implement-complex', running: { a: 1 } })), []);
});

test('atLeast raises the minimum tier and never lowers it', () => {
  const r = reg({ a: inst() }, [mod('a', 'm2', 2), mod('a', 'm3', 3), mod('a', 'm4', 4)]);
  assert.deepEqual(keys(go(r, { atLeast: 3 })), ['a::m3', 'a::m4']);
  assert.deepEqual(keys(go(r, { atLeast: 1 })), ['a::m2', 'a::m3', 'a::m4']);
  assert.equal(go(reg({ a: inst() }, [mod('a', 'm2', 2)]), { atLeast: 4 }).candidates[0].belowTier, true);
});

test('avoidInstances outranks tier; avoided-only candidates are still returned and flagged', () => {
  const r = reg({ a: inst(), b: inst() }, [mod('a', 'm2', 2), mod('a', 'm3', 3), mod('b', 'm4', 4), mod('b', 'm3', 3)]);
  assert.deepEqual(keys(go(r, { avoidInstances: ['a'] })), ['b::m3', 'b::m4', 'a::m2', 'a::m3']);
  assert.deepEqual(go(r, { avoidInstances: ['a'] }).candidates.map((c) => Boolean(c.avoided)), [false, false, true, true]);
  assert.deepEqual(keys(go(r)), ['a::m2', 'a::m3', 'b::m3', 'b::m4']);
  assert.deepEqual(keys(go(r, { avoidInstances: [] })), keys(go(r)));
  const only = go(r, { avoidInstances: ['a', 'b'] });
  assert.deepEqual(keys(only), keys(go(r)));
  assert.ok(only.candidates.every((c) => c.avoided === true));
  assert.deepEqual(go(r, { avoidInstances: ['a'] }), go(r, { avoidInstances: ['a'] }));
});

test('avoidKeys: a model that failed this unit goes last, behind one only on a failed instance; never excluded', () => {
  const r = reg({ a: inst(), b: inst() }, [mod('a', 'm2', 2), mod('a', 'm3', 3), mod('b', 'm4', 4)]);
  assert.deepEqual(keys(go(r, { avoidKeys: ['a::m2'], avoidInstances: ['a'] })), ['b::m4', 'a::m3', 'a::m2']);
  const one = reg({ a: inst() }, [mod('a', 'm2', 2)]);
  const only = go(one, { avoidKeys: ['a::m2'] });
  assert.deepEqual([keys(only), only.candidates[0].avoided], [['a::m2'], true]);
});

test('decide: routing.json asks for tier 4 and the strongest model', () => {
  assert.deepEqual(rules.jobs.decide, { minTier: 4, strongest: true, always: true });
});

test('strongest: highest tier first, then the usual order; best available below tier 4; health rules apply', () => {
  const strong = { jobs: { x: { minTier: 1, strongest: true }, decide: rules.jobs.decide } };
  const r = reg({ a: inst(), b: inst() }, [mod('a', 'm2', 2), mod('b', 'm4', 4), mod('a', 'm3', 3), mod('b', 'n4', 4, { lastUsedAt: 5 })]);
  assert.deepEqual(keys(go(r, { rules: strong, job: 'x' })), ['b::m4', 'b::n4', 'a::m3', 'a::m2']);
  const no4 = reg({ a: inst() }, [mod('a', 'm2', 2), mod('a', 'm3', 3)]);
  const below = go(no4, { rules: strong, job: 'decide' });
  assert.deepEqual([keys(below), below.candidates[0].belowTier], [['a::m3'], true]);
  const cooling = reg({ a: inst(), b: inst() }, [mod('a', 'm4', 4, { cooldownUntil: 5000 }), mod('b', 'm4', 4)]);
  assert.deepEqual(keys(go(cooling, { rules: strong, job: 'decide' })), ['b::m4']);
  const off = reg({ a: inst(), b: inst({ enabled: false }) }, [mod('a', 'm3', 3), mod('b', 'm4', 4)]);
  assert.deepEqual(keys(go(off, { rules: strong, job: 'decide' })), ['a::m3']);
});

test('strongest: when every top-tier model is cooling or at its limit, the strongest free model is used', () => {
  const strong = { jobs: { decide: rules.jobs.decide } };
  const r = reg({ a: inst(), b: inst({ limit: 1 }) }, [mod('a', 'm4', 4, { cooldownUntil: 5000 }), mod('b', 'n4', 4), mod('a', 'm2', 2), mod('b', 'm3', 3)]);
  const got = go(r, { rules: strong, job: 'decide', running: { b: 1 } });
  assert.deepEqual([keys(got), got.candidates[0].belowTier, got.candidates[0].wantedTier], [['a::m2'], true, 4]);
  const free3 = go(reg({ a: inst(), b: inst() }, [mod('a', 'm4', 4, { cooldownUntil: 5000 }), mod('b', 'm3', 3), mod('b', 'm2', 2)]), { rules: strong, job: 'decide' });
  assert.deepEqual(keys(free3), ['b::m3', 'b::m2']);
  const nothing = go(reg({ a: inst() }, [mod('a', 'm4', 4, { cooldownUntil: 5000 }), mod('a', 'm2', 2, { cooldownUntil: 6000 })]), { rules: strong, job: 'decide' });
  assert.deepEqual([nothing.candidates, nothing.blocked, nothing.retryAt], [[], 'cooling', 5000]);
  // other jobs keep waiting for their tier (plan runs one over its instance limit instead: see `always`)
  assert.equal(go(r, { job: 'architecture', running: { b: 1 } }).candidates.length, 0);
  assert.deepEqual(keys(go(r, { job: 'plan', running: { b: 1 } })), ['b::n4']);
});

// the last results for the job, oldest first (`results` is the scored record; old `outcomes` rows are ignored)
const rec = (attempts, firstPass, at = 900) => ({ implement: Array.from({ length: attempts }, (_, i) => ({ at, pass: i < firstPass })) });

test('M2: within a tier, a better first-pass record goes first; few attempts are neutral; equal scores still spread load', () => {
  const r = reg({ a: inst(), b: inst(), c: inst() }, [
    mod('a', 'm2', 2, { results: rec(10, 4) }), mod('b', 'm2', 2, { results: rec(6, 5) }), mod('c', 'm2', 2, { results: rec(2, 0) }), mod('a', 'm3', 3),
  ]);
  const got = go(r);
  assert.deepEqual(keys(got), ['b::m2', 'c::m2', 'a::m2', 'a::m3']); // 0.83, neutral 0.5 (only 2 attempts), 0.4; tier first
  assert.deepEqual(got.candidates.slice(0, 3).map((c) => [c.score, c.n]), [[0.83, 6], [null, 2], [0.4, 10]]);
  // two models with the same record: load, then least recently used, decide
  const same = reg({ a: inst(), b: inst() }, [mod('a', 'm2', 2, { results: rec(4, 3), lastUsedAt: 9 }), mod('b', 'm2', 2, { results: rec(8, 6), lastUsedAt: 1 })]);
  assert.deepEqual(keys(go(same)), ['b::m2', 'a::m2']);
  assert.deepEqual(keys(go(same, { running: { b: 1 } })), ['a::m2', 'b::m2']);
});

test('M2: a model with a poor record for the job is tried after every other adequate model, but stays usable', () => {
  const r = reg({ a: inst(), b: inst() }, [mod('a', 'm2', 2, { results: rec(6, 1) }), mod('b', 'm4', 4), mod('a', 'm3', 3, { results: rec(3, 0) })]);
  const got = go(r);
  assert.deepEqual(keys(got), ['a::m3', 'b::m4', 'a::m2']); // a::m3 has only 3 attempts: not demoted yet
  assert.deepEqual(got.candidates.map((c) => Boolean(c.demoted)), [false, false, true]);
  const alone = reg({ a: inst() }, [mod('a', 'm2', 2, { results: rec(9, 0) })]);
  assert.deepEqual(keys(go(alone)), ['a::m2']);
  // records of other jobs, and of review and decide (never gated), do not count
  const other = reg({ a: inst(), b: inst() }, [mod('a', 'm2', 2, { results: { docs: rec(9, 0).implement } }), mod('b', 'm2', 2, { lastUsedAt: 5 })]);
  assert.deepEqual(keys(go(other)), ['a::m2', 'b::m2']);
  const rv = reg({ a: inst() }, [mod('a', 'm2', 2, { family: 'x', results: { review: rec(9, 0).implement } })]);
  assert.equal(go(rv, { job: 'review', authorTier: 2, authorFamily: 'y' }).candidates[0].demoted, undefined);
});

test('R1: only the last 10 results count, old outcome counts are ignored, and a demotion lapses after 24 h', () => {
  const DAY = 24 * 3600_000;
  // 10 recent passes after 5 old failures: the failures fell out of the window
  const window = { implement: [...rec(5, 0).implement, ...rec(10, 10).implement] };
  assert.deepEqual(go(reg({ a: inst() }, [mod('a', 'm2', 2, { results: window })])).candidates.map((c) => [c.score, c.n]), [[1, 10]]);
  // counts from before this version (outcomes) say nothing
  const old = go(reg({ a: inst() }, [mod('a', 'm2', 2, { outcomes: { implement: { attempts: 9, firstPass: 0 } } })]));
  assert.deepEqual([old.candidates[0].score, old.candidates[0].n, old.candidates[0].demoted], [undefined, undefined, undefined]);
  // demoted while its last result is recent; neutral again 24 h after it, so it gets another chance
  const r = (at) => reg({ a: inst(), b: inst() }, [mod('a', 'm2', 2, { results: rec(6, 0, at) }), mod('b', 'm2', 2, { lastUsedAt: 5 })]);
  assert.deepEqual(keys(go(r(900))), ['b::m2', 'a::m2']);
  const lapsed = go(r(900), { now: 900 + DAY + 1 });
  assert.deepEqual(keys(lapsed), ['a::m2', 'b::m2']);
  assert.equal(lapsed.candidates[0].demoted, undefined);
});

// v0.17.0: degrade instead of stopping
const HOUR = 3600_000;

test('fallback: when every model at the tier cools for long, the best free tier below it is used, with a note', () => {
  const r = reg({ a: inst({ cooldownUntil: 1000 + 5 * HOUR }), b: inst() }, [mod('a', 'top', 4), mod('b', 'mid', 3), mod('b', 'low', 2)]);
  const out = go(r, { job: 'plan' });
  assert.deepEqual(keys(out), ['b::mid']);
  assert.deepEqual([out.candidates[0].belowTier, out.candidates[0].wantedTier, out.blocked], [true, 4, null]);
  assert.equal(out.reason, `every model at tier 4 or above is cooling down until ${new Date(1000 + 5 * HOUR).toISOString()}; using tier 3`);
});

test('fallback: not for a short cooldown, a tier that is only busy, or models that failed the quality ladder; half busy, half cooling falls back', () => {
  const short = reg({ a: inst({ cooldownUntil: 1000 + 5 * 60_000 }), b: inst() }, [mod('a', 'top', 3), mod('b', 'low', 2)]);
  assert.equal(go(short, { job: 'implement-complex' }).blocked, 'cooling');
  const busy = reg({ a: inst({ limit: 1 }), b: inst() }, [mod('a', 'top', 3), mod('b', 'low', 2)]);
  assert.equal(go(busy, { job: 'implement-complex', running: { a: 1 } }).blocked, 'limit');
  const halfBusy = reg({ a: inst({ limit: 1 }), c: inst({ cooldownUntil: 1000 + HOUR }), b: inst() }, [mod('a', 'top', 3), mod('c', 'top', 3), mod('b', 'low', 2)]);
  assert.deepEqual(keys(go(halfBusy, { job: 'implement-complex', running: { a: 1 } })), ['b::low']);
  const failed = reg({ a: inst(), b: inst() }, [mod('a', 'top', 3), mod('b', 'low', 2)]);
  assert.equal(go(failed, { job: 'implement-complex', exclude: ['a::top'] }).blocked, 'excluded');
});

test('fallback: a rule can forbid it, and review does', () => {
  const r = reg({ a: inst({ cooldownUntil: 1000 + 5 * HOUR }), b: inst() }, [mod('a', 'top', 3, { family: 'fam-b' }), mod('b', 'low', 2, { family: 'fam-b' })]);
  assert.equal(rules.jobs.review.fallback, false);
  assert.equal(go(r, { job: 'review', authorTier: 3, authorFamily: 'fam-a' }).blocked, 'cooling');
  assert.deepEqual(keys(go(r, { job: 'fix', authorTier: 3 })), ['b::low']);
  const strict = { jobs: { implement: { minTier: 3, fallback: false } } };
  assert.equal(go(r, { rules: strict }).blocked, 'cooling');
});

test('always: plan and decide take a model over its instance limit rather than none', () => {
  assert.deepEqual([rules.jobs.plan.always, rules.jobs.decide.always], [true, true]);
  const r = reg({ a: inst({ limit: 1 }), b: inst({ limit: 1 }) }, [mod('a', 'top', 4), mod('b', 'mid', 3)]);
  const running = { a: 1, b: 1 };
  for (const job of ['plan', 'decide']) {
    const out = go(r, { job, running });
    assert.deepEqual(keys(out), ['a::top'], job);
    assert.equal(out.candidates[0].overLimit, true);
    assert.match(out.reason, /at its concurrency limit; using one over the limit/);
  }
  assert.equal(go(r, { job: 'architecture', running }).blocked, 'limit'); // any other job waits for the slot
  const below = go(reg({ a: inst({ limit: 1 }) }, [mod('a', 'mid', 3)]), { job: 'plan', running: { a: 1 } });
  assert.deepEqual([keys(below), below.candidates[0].belowTier, below.candidates[0].overLimit], [['a::mid'], true, true]);
});

test('degrading never undercuts the unit\'s quality ladder, and waits out a tier that is back within minutes', () => {
  const r = reg({ a: inst({ cooldownUntil: 1000 + HOUR }), b: inst(), c: inst() }, [mod('a', 'big', 4), mod('b', 'small', 2), mod('c', 'big2', 4)]);
  // escalated to tier 4 after gate failures: a tier that already failed is no way out
  assert.equal(go(reg({ a: r.instances.a, b: inst() }, [mod('a', 'big', 4), mod('b', 'small', 2)]), { job: 'implement', atLeast: 4 }).blocked, 'cooling');
  // one wanted model tried and excluded by this unit, the other cooling
  assert.equal(go(r, { job: 'implement-complex', exclude: ['c::big2'] }).blocked, 'mixed');
  // plan: tier 4 back in five minutes and only a busy tier 2 otherwise: wait for the planner
  const soon = reg({ a: inst({ cooldownUntil: 1000 + 5 * 60_000 }), b: inst({ limit: 1 }) }, [mod('a', 'big', 4), mod('b', 'small', 2)]);
  const waits = go(soon, { job: 'plan', running: { b: 1 } });
  assert.deepEqual([waits.blocked, waits.retryAt], ['cooling', 1000 + 5 * 60_000]);
  // tier 4 out for hours: a busy tier 2 still beats none, and the reason says what it is
  const long = reg({ a: inst({ cooldownUntil: 1000 + 5 * HOUR }), b: inst({ limit: 1 }) }, [mod('a', 'big', 4), mod('b', 'small', 2)]);
  const over = go(long, { job: 'plan', running: { b: 1 } });
  assert.deepEqual([keys(over), over.candidates[0].overLimit, over.candidates[0].belowTier], [['b::small'], true, true]);
  assert.equal(over.reason, 'no model at tier 4 or above can run now; using a tier 2 model over its concurrency limit');
  // decide wants an answer now: a weaker busy model decides rather than the user being asked
  assert.deepEqual(keys(go(soon, { job: 'decide', running: { b: 1 } })), ['b::small']);
});

test('always: still none when no model has quota, and a model with quota is preferred to an over-limit one', () => {
  const dead = reg({ a: inst({ cooldownUntil: 1000 + HOUR }) }, [mod('a', 'top', 4)]);
  assert.equal(go(dead, { job: 'plan' }).blocked, 'cooling');
  const r = reg({ a: inst({ limit: 1 }), b: inst() }, [mod('a', 'top', 4), mod('b', 'low', 1)]);
  const out = go(r, { job: 'decide', running: { a: 1 } });
  assert.deepEqual([keys(out), out.candidates[0].overLimit], [['b::low'], undefined]);
});

test('an always job runs over a wanted model\'s limit instead of falling back to a lower tier', () => {
  const r = reg({
    a: inst({ limit: null, adaptiveLimit: 1, adaptiveCeiling: 2, adaptiveAt: 1000 }),
    b: inst({ limit: null }),
    c: inst({ limit: null }),
  }, [mod('a', 'm4', 4), mod('b', 'm4', 4, { cooldownUntil: 1000 + 3600_000 }), mod('c', 'm2', 2)]);
  const out = go(r, { job: 'plan', running: { a: 1 } });
  assert.deepEqual(keys(out), ['a::m4']);
  assert.equal(out.candidates[0].overLimit, true);
});
