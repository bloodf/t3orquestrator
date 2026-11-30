import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { collectGate } from '../lib/gaterun.mjs';
import { readBaseline } from '../lib/baseline.mjs';
import { gateFile } from '../lib/paths.mjs';

const HEAD = 'b'.repeat(40);
async function fixture(t) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'orq-report-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  await fs.mkdir(path.dirname(gateFile(cwd, 'a', 1, 'pid')), { recursive: true });
  return { cwd, env: {}, isAlive: () => false };
}

test('streamed baseline parsing bounds newline-free and distinct failures, preserving normal diagnostics', async (t) => {
  const fx = await fixture(t);
  const file = path.join(fx.cwd, 'output.log');
  await fs.writeFile(file, '== checks\n(fail) known\nerror: known\n1 fail\n');
  assert.deepEqual(await readBaseline(file), { failures: ['(fail) known'], errors: ['(fail) known', 'error: known'], count: 1 });
  await fs.appendFile(file, 'x'.repeat(1024 * 1024));
  const long = await readBaseline(file);
  assert.equal(long.incomplete, true);
  assert.deepEqual(long.failures, ['(fail) known']);
  await fs.writeFile(file, '== checks\n' + Array.from({ length: 5000 }, (_, i) => `(fail) unique-${i}`).join('\n'));
  const many = await readBaseline(file);
  assert.equal(many.incomplete, true);
  assert.ok(many.failures.length <= 1000);
  assert.ok(Buffer.byteLength(JSON.stringify(many)) < 128 * 1024);
  assert.equal(await readBaseline(path.join(fx.cwd, 'missing')), null);
  assert.equal((await readBaseline(fx.cwd)).incomplete, true);
});

test('collectGate reads a bounded suffix of a megabyte newline-free dead-gate log', async (t) => {
  const fx = await fixture(t);
  await fs.writeFile(gateFile(fx.cwd, 'a', 1, 'log'), 'x'.repeat(1024 * 1024) + '\nfinal error\x00\n');
  assert.deepEqual(await collectGate(fx, 'a', 1, HEAD), { running: false, result: null, error: 'final error' });
});

test('collectGate fails closed on an oversized legacy result', async (t) => {
  const fx = await fixture(t);
  await fs.writeFile(gateFile(fx.cwd, 'a', 1, 'json'), JSON.stringify({ headSha: HEAD, verdict: 'pass', steps: [{ tail: 'x'.repeat(2 * 1024 * 1024) }] }));
  const out = await collectGate(fx, 'a', 1, HEAD);
  assert.equal(out.running, false);
  assert.equal(out.result.verdict, 'fail');
  assert.equal(out.result.headSha, HEAD);
  assert.match(out.result.failures[0], /exceeds 1 MiB/);
});

test('collectGate ends a stalled reporting phase with the original step and exit preserved', async (t) => {
  const fx = await fixture(t);
  const result = { verdict: 'fail', headSha: HEAD, failures: ['checks failed (exit 7)'], flags: [], steps: [{ name: 'checks', code: 7, tail: 'failure' }] };
  await fs.writeFile(gateFile(fx.cwd, 'a', 1, 'pid'), '4242');
  const checkpoint = gateFile(fx.cwd, 'a', 1, 'report.json');
  await fs.writeFile(checkpoint, JSON.stringify({ pid: 4242, deadline: Date.now() - 1000, result }));
  const live = { ...fx, isAlive: () => true };
  const out = await collectGate(live, 'a', 1, HEAD);
  assert.equal(out.running, false);
  assert.equal(out.result.verdict, 'fail');
  assert.deepEqual(out.result.steps, result.steps);
  assert.equal(out.result.headSha, HEAD);
  assert.deepEqual(out.result.failures, ['checks failed (exit 7)', 'gate reporting timed out after 30 seconds']);
  assert.equal(out.result.reportingIncomplete, true);
  // A checkpoint from another head or pid cannot terminate the current reporter.
  assert.deepEqual(await collectGate(live, 'a', 1, 'c'.repeat(40)), { running: true, result: null });
  await fs.writeFile(checkpoint, JSON.stringify({ pid: 99, deadline: 0, result }));
  assert.deepEqual(await collectGate(live, 'a', 1, HEAD), { running: true, result: null });
});
