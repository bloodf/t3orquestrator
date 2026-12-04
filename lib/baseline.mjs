import fs from 'node:fs';

// A unit forks from the integration head: when that head already failed its final checks, the unit's checks fail
// the same tests. Those failures are not the unit's.
// Limit: a test that fails on both for a different reason reads as the same failure, unless its error lines differ.

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const DURATION = /(\[\d+(?:\.\d+)?\s*m?s\]|\(\d+(?:\.\d+)?\s*m?s\))/g; // bun [1.2ms], node (1.2ms), jest (5 ms)
const TRAILING_MS = /\s+\d+(?:\.\d+)?\s*m?s$/; // vitest: `× name 12ms`
// Tokenize once. An unanchored \S* prefix retries every suffix of a long path without a gate directory.
const gateDirs = (line) => line.replace(/\S+/g, (token) => {
  const at = token.lastIndexOf('/.orq/gate/');
  if (at < 0) return token;
  const start = at + '/.orq/gate/'.length;
  let end = start;
  while (end < token.length && token[end] !== '/' && token[end] !== ')') end++;
  return end === start ? token : `<gate>${token.slice(end)}`;
});
const TIMESTAMP = /\d{4}-\d{2}-\d{2}T[\d:_.]+Z/g;
const TEST = [
  /^\(fail\) \S/, // bun
  /^not ok \d+ - \S/, // node:test TAP
  /^✖ (?!failing tests:)\S/, // node:test spec
  /^● (?!Console)\S/, // jest: `● suite › test`
  /^FAIL \S+ > \S/, // vitest
  /^[✕×] \S/, // jest, vitest
  /^FAILED \S+::\S/, // pytest
  // tsc, plain and pretty. Lookaheads are atomic: the first token is taken whole, never re-split per location.
  /^(?=\S+?(?:\(\d+,\d+\)|:\d+:\d+))(?=(\S+))\1\s.*\berror TS\d+:/,
];
const FILE = [/^(\S+\.\w+):$/, /^(?:FAIL|PASS) (\S+)$/]; // bun's file headers; jest's FAIL/PASS <file>
const COUNT = [/^(\d+) fail$/, /^ℹ fail (\d+)$/, /^# fail (\d+)$/, /^Tests: .*?(?<!\d)(\d+) failed/, /^=+ .*?\b(\d+) failed\b/];
const SUMMARY = /^\d+ tests? failed:$|^✖ failing tests:$|^Test Suites:/; // bun lists its failures again, with no file
const PASSED = /^(?:\(pass\)|✓|✔|ok \d+ |PASS )/;
const ERROR = /error|fail|not met|warn|problem|violation|^\S+:\d+:\d+:/i; // anything a check could stop on: excusing only gets rarer
const KEPT = 1000;
const INPUT_BYTES = 4 * 1024 * 1024;
const LINE_BYTES = 8 * 1024;
const DIAGNOSTIC_BYTES = 128 * 1024; // conservative JSON bound, including escaped control characters
const READ_MS = 5000;
const CHECKS_FAILED = /^checks failed \(exit \d+\)$/;

const normalise = (raw) => gateDirs(raw.replace(ANSI, '').replace(DURATION, '')).replace(TIMESTAMP, '<time>').replace(/\(node:\d+\)/g, '(node)')
  .trim().replace(/\s+/g, ' ');
const testKey = (l) => (/^[✕×✖] /.test(l) ? l.replace(TRAILING_MS, '') : l).replace(/^not ok \d+ - /, 'not ok - ').replace(/^(FAILED \S+) - .*$/, '$1');

// What a test run's output says: its failing tests (`<file>: <line>` where the runner names the file), the error-
// looking lines no pattern knows, the runner's failure count (null when not printed), and whether a failing file
// named no failing test.
function scanner(checksOnly = false) {
  const failures = new Set();
  const errors = new Set();
  const failing = new Set();
  const named = new Set();
  let file = null;
  let count = null;
  let incomplete = false;
  let bytes = 0;
  let diagnosticBytes = 0;
  let lines = 0;
  let pending = Buffer.alloc(0);
  let checks = !checksOnly;
  const add = (set, value) => {
    if (set.has(value)) return;
    const cost = Buffer.byteLength(value) * 6 + 16;
    if (set.size >= KEPT || diagnosticBytes + cost > DIAGNOSTIC_BYTES) { incomplete = true; return; }
    diagnosticBytes += cost;
    set.add(value);
  };
  const line = (raw) => {
    if (++lines > 100_000) { incomplete = true; return; }
    if (raw === '== log truncated') { incomplete = true; return; }
    const step = /^== (setup|evidence|checks)(?: \(retry\))?$/.exec(raw);
    if (checksOnly && step) { checks = step[1] === 'checks'; file = null; return; }
    if (!checks) return;
    const l = normalise(raw);
    const header = FILE.map((re) => re.exec(l)).find(Boolean);
    const n = COUNT.map((re) => re.exec(l)).find(Boolean);
    if (n) count = Math.max(count ?? 0, Number(n[1]));
    if (n || SUMMARY.test(l)) file = null;
    else if (header && !TEST.some((re) => re.test(l))) {
      file = header[1];
      if (l.startsWith('FAIL ')) add(failing, file);
    } else if (TEST.some((re) => re.test(l))) {
      add(failures, file ? `${file}: ${testKey(l)}` : testKey(l));
      if (file) add(named, file);
    }
    if (ERROR.test(l) && !n && !SUMMARY.test(l) && !PASSED.test(l)) add(errors, l);
  };
  return {
    get incomplete() { return incomplete; },
    fail() { incomplete = true; },
    feed(chunk) {
      if (incomplete) return;
      bytes += chunk.length;
      if (bytes > INPUT_BYTES) { incomplete = true; return; }
      let start = 0;
      while (start < chunk.length && !incomplete) {
        const newline = chunk.indexOf(10, start);
        const end = newline < 0 ? chunk.length : newline;
        if (pending.length + end - start > LINE_BYTES) { incomplete = true; break; }
        pending = Buffer.concat([pending, chunk.subarray(start, end)]);
        if (newline < 0) break;
        line(pending.toString('utf8').replace(/\r$/, ''));
        pending = Buffer.alloc(0);
        start = end + 1;
      }
    },
    finish() {
      if (pending.length && !incomplete) line(pending.toString('utf8'));
      return { failures, errors, count, unnamed: [...failing].some((f) => !named.has(f)), ...(incomplete ? { incomplete: true } : {}) };
    },
  };
}

function scanText(text, checksOnly = false) {
  const s = scanner(checksOnly);
  const input = String(text ?? '');
  // Slice before encoding, including for callers holding oversized legacy strings.
  for (let i = 0; i < input.length && !s.incomplete;) {
    let end = Math.min(input.length, i + 4096);
    if (end < input.length && /[\uD800-\uDBFF]/.test(input[end - 1])) end--;
    s.feed(Buffer.from(input.slice(i, end)));
    i = end;
  }
  return s.finish();
}

export const scan = (text) => scanText(text);
const snapshot = (s, keepUnnamed = false) => ({ failures: [...s.failures], errors: [...s.errors], count: s.count, ...(keepUnnamed && s.unnamed ? { unnamed: true } : {}), ...(s.incomplete ? { incomplete: true } : {}) });

// No whole-log allocation. Every file scan has byte, line, distinct-string and wall-time limits.
export async function readBaseline(file, { keepUnnamed = false } = {}) {
  const s = scanner(true);
  let handle;
  try {
    handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    if (!(await handle.stat()).isFile()) { s.fail(); return snapshot(s.finish(), keepUnnamed); }
    const stream = handle.createReadStream({ highWaterMark: 64 * 1024, signal: AbortSignal.timeout(READ_MS) });
    for await (const chunk of stream) {
      s.feed(chunk);
      if (s.incomplete) break;
    }
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    s.fail();
  } finally { await handle?.close().catch(() => {}); }
  return snapshot(s.finish(), keepUnnamed);
}

export const failureLines = (text) => scan(text).failures;

// The output of the checks steps (and their retry) in a gate log, whose steps start with `== <step>` lines.
export function checksOutput(log) {
  const text = String(log ?? '');
  const buffer = Buffer.from(text.slice(0, INPUT_BYTES));
  const clipped = text.length > INPUT_BYTES || buffer.length > INPUT_BYTES;
  const parts = buffer.subarray(0, INPUT_BYTES).toString('utf8').split(/^== (setup|evidence|checks)(?: \(retry\))?\n/m);
  return parts.filter((_, i) => i > 0 && i % 2 === 0 && parts[i - 1] === 'checks').join('\n') + (clipped ? '\n== log truncated\n' : '');
}

// What a failed final run's checks printed, kept in its result: the raw log goes once a later head passes.
export function baselineOf(log) {
  return log === null || log === undefined ? null : snapshot(scanText(log, true));
}

// Persisted baselines are external input too. Do not trust old or oversized arrays.
function keptScan(kept) {
  const s = scanner();
  let bytes = 0;
  const bounded = (items) => {
    const out = new Set();
    if (!Array.isArray(items) || items.length > KEPT * 6) { s.fail(); return out; }
    for (const item of items) {
      if (typeof item !== 'string' || item.length > LINE_BYTES * 2 || (!out.has(item) && out.size >= KEPT)) { s.fail(); break; }
      bytes += Buffer.byteLength(item) * 6 + 16;
      if (bytes > DIAGNOSTIC_BYTES) { s.fail(); break; }
      out.add(item);
    }
    return out;
  };
  const failures = bounded(kept.failures);
  const errors = bounded(kept.errors);
  return { failures, errors, count: Number.isFinite(kept.count) ? kept.count : null, unnamed: kept.unnamed, ...(kept.incomplete || s.incomplete ? { incomplete: true } : {}) };
}
const asScan = (log) => typeof log === 'object' && log !== null ? keptScan(log) : scanText(log, true);

function baseScan(base) {
  const seen = asScan(base.log);
  if (base.result.logIncomplete || base.result.baselineIncomplete || base.result.reportingIncomplete) return { ...seen, incomplete: true };
  const parts = [seen];
  // The gate creates at most six steps. Bound legacy results before collecting tails.
  const steps = base.result.steps ?? [];
  if (!Array.isArray(steps) || steps.length > 6) return { ...seen, incomplete: true };
  const checks = steps.filter((s) => typeof s?.name === 'string' && s.name.startsWith('checks'));
  if (checks.some((s) => typeof s.tail !== 'string' || s.tail.length > 16 * 1024)) return { ...seen, incomplete: true };
  parts.push(scan(checks.map((s) => s.tail).join('\n')));
  if (base.result.baseline) parts.push(keptScan(base.result.baseline));
  const merged = keptScan({
    failures: parts.flatMap((s) => [...s.failures]), errors: parts.flatMap((s) => [...s.errors]),
    count: null, incomplete: parts.some((s) => s.incomplete),
  });
  const counts = parts.map((s) => s.count).filter((n) => n !== null);
  merged.count = counts.length ? Math.max(...counts) : null;
  return merged;
}
const within = (mine, theirs) => [...mine].every((l) => theirs.has(l));

// result: the unit's gate result. unitLog: the unit's whole gate output (null when not kept). base: { sha, result,
// log } for the final run on the head the unit forked from, or null. A unit whose checks fail only tests that base
// also failed, with no error line the base did not print and no more failures than it counted, passes, flagged.
// Only lines actually seen in the base's log or tail are excused.
export function excuse(result, unitLog, base) {
  const onlyChecks = result.verdict === 'fail' && result.failures.length === 1 && CHECKS_FAILED.test(result.failures[0]);
  if (!onlyChecks || result.logIncomplete || unitLog === null) return result;
  if (base?.result?.verdict !== 'fail' || base.result.headSha !== base.sha) return result;
  const mine = asScan(unitLog);
  const theirs = baseScan(base);
  const counted = mine.count === null || (theirs.count !== null && mine.count <= theirs.count);
  if (mine.incomplete || theirs.incomplete || mine.failures.size === 0 || mine.unnamed || !counted || !within(mine.failures, theirs.failures) || !within(mine.errors, theirs.errors)) return result;
  const names = [...mine.failures];
  const more = names.length > 3 ? `; +${names.length - 3} more` : '';
  const flag = {
    kind: 'pre-existing-failures', path: '', detail: `${names.length} failing tests also fail on the integration head ${base.sha.slice(0, 12)}: ${names.slice(0, 3).map((n) => n.length > 512 ? `${n.slice(0, 512)}…` : n).join('; ')}${more}; checks after the failing step did not run on this unit`,
  };
  return { ...result, verdict: 'pass', failures: [], flags: [...result.flags, flag] };
}
