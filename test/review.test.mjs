import { test } from 'node:test';
import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { run } from '../lib/cli.mjs';
import { spawnSync } from 'node:child_process';
import { startSideThread } from '../lib/side-thread.mjs';
import { commit } from '../lib/ledger.mjs';
import { listLeases, writeLease } from '../lib/leases.mjs';
import { pendingUnits, reviewBatches } from '../lib/review.mjs';
import {
  makeProject, unitSpec, REGISTRY, sh,
} from './support/project.mjs';

const NOW = Date.parse('2026-11-12T12:00:00Z');

function fakeT3(world) {
  const calls = [];
  const ok = (o) => ({ code: 0, stdout: JSON.stringify(o), stderr: '' });
  const exec = (_bin, args, opts) => {
    calls.push({ args, input: opts?.input });
    if (args[1] === 'start') {
      world.started = (world.started ?? 0) + 1;
      return world.startFail ? { code: 1, stdout: '', stderr: world.startStderr ?? 'boom' } : ok({ threadId: `rv${world.started + (world.offset ?? 0)}`, projectId: 'pr', runId: 'r1' });
    }
    return ok({
      thread: {
        threadId: args[2], projectId: 'pr', status: world.statusOf?.[args[2]] ?? world.status, itemCount: 2, updatedAt: new Date(world.updatedAt ?? NOW).toISOString(),
        providerInstanceId: 'pa', model: 'm2', pendingRequestCount: 0,
      },
      messages: [{ role: 'user', runId: 'r', text: 'order' }, { role: 'assistant', runId: 'r', text: world.text }],
    });
  };
  return { calls, exec };
}

async function orq(args, p, world = {}) {
  const t3 = fakeT3({ status: 'running', text: 'No findings.', ...world });
  const out = []; const err = [];
  const code = await run(args, {
    stdout: { write: (x) => out.push(x) }, stderr: { write: (x) => err.push(x) }, env: p.env, cwd: p.repo, now: () => NOW,
    deps: { exec: t3.exec, pause: async () => {}, readMachine: () => ({ cores: 8, availableMemBytes: 2 ** 34, load1: 0 }) },
  });
  return { code, out: out.join(''), err: err.join(''), calls: t3.calls };
}

async function integratedProject(t, opts = {}) {
  const p = await makeProject(t, [unitSpec('a')], opts);
  if (opts.lockfile) { // a bun project: its node_modules may be shared (the head must hold the lockfile)
    await fs.writeFile(path.join(p.repo, 'bun.lock'), 'lockfileVersion: 1\n');
    await fs.writeFile(path.join(p.repo, 'package.json'), '{}\n');
    await fs.writeFile(path.join(p.repo, '.gitignore'), 'node_modules/\n');
    sh(p.repo, 'add', 'bun.lock', 'package.json', '.gitignore');
    sh(p.repo, 'commit', '-q', '-m', 'lock');
    p.baseSha = sh(p.repo, 'rev-parse', 'HEAD');
  }
  const ev = [
    { type: 'plan-started', unit: null, planId: 'p1', baseSha: p.baseSha, integrationBranch: 'orq/p1/integration' },
    {
      type: 'launched', unit: 'a', attempt: 1, launch: 1, threadId: 'th1', key: 'pa::m2', instance: 'pa', model: 'm2', branch: 'orq/p1/a-a1', baseSha: p.baseSha, tier: 2, family: 'fam-a',
    },
    { type: 'thread-ended', unit: 'a', status: 'completed' },
    {
      type: 'gated', unit: 'a', attempt: 1, verdict: 'pass', failures: [], flags: [], headSha: p.baseSha,
    },
    { type: 'integrated', unit: 'a', head: p.baseSha },
  ];
  await commit(p.repo, () => ev.map((e) => ({ at: NOW, ...e })));
  await fs.writeFile(path.join(p.repo, '.orq/orders/review.md'), 'Review the integrated diff.\n');
  return p;
}

const readJson = async (f) => JSON.parse(await fs.readFile(f, 'utf8'));
const reviews = (p) => readJson(path.join(p.repo, '.orq/reviews.json'));
const registry = (p) => readJson(path.join(p.home, 'registry.json'));

for (const boundary of ['before-record', 'after-retirement']) {
  test(`review crash ${boundary} cannot duplicate its persisted reviewer`, async (t) => {
    const p = await integratedProject(t, { cap: 8 });
    const script = `
      import fs from 'node:fs/promises';
      import path from 'node:path';
      import { run } from ${JSON.stringify(new URL('../lib/cli.mjs', import.meta.url).href)};
      const [p,now,boundary]=JSON.parse(process.argv[1]);
      const rename=fs.rename, remove=fs.rm;
      fs.rename=async(from,to)=>{
        if(boundary==='before-record' && to===path.join(p.repo,'.orq/reviews.json')) process.exit(73);
        return rename(from,to);
      };
      fs.rm=async(file,...rest)=>{
        const result=await remove(file,...rest);
        if(boundary==='after-retirement' && path.dirname(String(file))===path.join(p.home,'leases') && path.basename(String(file)).startsWith('reserve-')) process.exit(73);
        return result;
      };
      const code=await run(['review','start'],{cwd:p.repo,env:p.env,now:()=>now,stdout:{write(){}},stderr:{write(s){process.stderr.write(s)}},deps:{readMachine:()=>({cores:8,availableMemBytes:2**34,load1:0}),exec:()=>({code:0,stdout:JSON.stringify({threadId:'persisted-reviewer',projectId:'p',runId:'r'}),stderr:''})}});
      process.exit(code||74);
    `;
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify([p, NOW, boundary])], { encoding: 'utf8', timeout: 15000 });
    assert.equal(child.status, 73, child.stderr);
    const held = await listLeases(path.join(p.home, 'leases'));
    assert.equal(held.some((l) => l.threadId === 'persisted-reviewer'), true);
    const recorded = await reviews(p).catch(() => ({ reviews: [] }));
    assert.equal(recorded.reviews.some((r) => r.threadId === 'persisted-reviewer') || held.some((l) => l.startPending), true);
    let starts = 0;
    const retry = await startSideThread({ cwd: p.repo, env: p.env, now: () => NOW, deps: { exec: () => { starts++; throw new Error('duplicate'); } } },
      { bin: 'fake', c: { instance: 'pa', model: 'm2', key: 'pa::m2' }, cap: 8, ttl: 1, kind: 'review', n: 1, jobClass: 'review', message: 'order', worktree: p.baseSha, title: 'same review' });
    assert.match(retry.error, /START_OUTCOME_UNCERTAIN/);
    assert.equal(starts, 0);
  });
}

test('concurrent admissions cannot start two reviewers for one reserved identity', async (t) => {
  const p = await integratedProject(t, { cap: 8 });
  let starts = 0;
  const ctx = { cwd: p.repo, env: p.env, now: () => NOW, deps: { exec: () => { starts++; return { code: 0, stdout: JSON.stringify({ threadId: 'only-reviewer', projectId: 'p', runId: 'r' }), stderr: '' }; } } };
  const spec = { bin: 'fake', c: { instance: 'pa', model: 'm2', key: 'pa::m2' }, cap: 8, ttl: 1, kind: 'review', n: 1, jobClass: 'review', message: 'order', worktree: p.baseSha, title: 'same review' };
  let release;
  const persisted = new Promise((resolve) => { release = resolve; });
  const results = await Promise.all([
    startSideThread(ctx, spec).then((result) => { release(); return result; }),
    persisted.then(() => startSideThread(ctx, spec)), // a caller that read n before the first start finished
  ]);
  assert.equal(starts, 1);
  assert.equal(results.filter((r) => r.threadId).length, 1);
  assert.match(results.find((r) => r.error).error, /START_OUTCOME_UNCERTAIN/);
});

test('start: launches on the integration head with a lease and a record', async (t) => {
  const p = await integratedProject(t);
  const r = await orq(['review', 'start'], p);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, `review 1: thread=rv1 model=pa::m2 head=${p.baseSha.slice(0, 12)}\n`);
  const start = r.calls.find((c) => c.args[1] === 'start');
  assert.equal(start.input, 'Review the integrated diff.\n');
  assert.deepEqual(start.args, [
    'thread', 'start', p.repo, '-', '--provider', 'pa', '--model', 'm2', '--worktree', p.baseSha, '--branch', 'orq/p1/review-1', '--title', 'Review - p1 | test goal', '--json',
  ]);
  const doc = await reviews(p);
  assert.deepEqual(doc.reviews.map(({ n, threadId, key, status, head, tier, family }) => [n, threadId, key, status, head, tier, family]),
    [[1, 'rv1', 'pa::m2', 'running', p.baseSha, 2, 'f']]);
  const leases = await listLeases(path.join(p.home, 'leases'));
  assert.deepEqual(leases.map((l) => [l.threadId, l.unit, l.project, l.kind, l.review]), [['rv1', 'review-1', p.repo, 'review', 1]]);
  assert.equal((await registry(p)).models['pa::m2'].lastUsedAt, NOW);
  const second = await orq(['review', 'start'], p);
  assert.match(second.out, /^review 2: /);
  assert.ok(second.calls.find((c) => c.args[1] === 'start').args.includes('orq/p1/review-2'));
});

test('start: nothing integrated yet', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  const r = await orq(['review', 'start'], p);
  assert.equal(r.code, 4);
  assert.match(r.err, /review: nothing integrated yet/);
  assert.equal(r.calls.length, 0);
});

test('start: no candidate prints the route verdict', async (t) => {
  const p = await integratedProject(t);
  const reg = await registry(p);
  for (const m of Object.values(reg.models)) m.cooldownUntil = NOW + 60_000;
  await fs.writeFile(path.join(p.home, 'registry.json'), JSON.stringify(reg));
  const r = await orq(['review', 'start'], p);
  assert.equal(r.code, 4);
  assert.equal(r.out, `none blocked=cooling retry_at=${new Date(NOW + 60_000).toISOString()} reason="all cooling down"\n`);
  assert.equal(r.calls.length, 0);
});

test('start: the order file must be under .orq/, present and short', async (t) => {
  const p = await integratedProject(t);
  for (const order of ['../x.md', '/etc/hosts', 'README.md', '.orq/plan.json', '.orq/ledger.jsonl']) {
    const r = await orq(['review', 'start', '--order', order], p);
    assert.equal(r.code, 2, order);
    assert.match(r.err, /--order must be a file under \.orq\//);
  }
  const missing = await orq(['review', 'start', '--order', '.orq/orders/nope.md'], p);
  assert.equal(missing.code, 4);
  assert.match(missing.err, /missing/);
  await fs.writeFile(path.join(p.repo, '.orq/orders/long.md'), 'x\n'.repeat(41));
  const long = await orq(['review', 'start', '--order', '.orq/orders/long.md'], p);
  assert.equal(long.code, 4);
  assert.match(long.err, /41 lines.*40/);
  assert.equal(long.calls.length, 0);
});

test('start: an uncertain start retains the reservation and blocks a duplicate review', async (t) => {
  const p = await integratedProject(t);
  const r = await orq(['review', 'start'], p, { startFail: true });
  assert.equal(r.code, 4);
  assert.match(r.err, /START_OUTCOME_UNCERTAIN.*reconcile the pending start/);
  await assert.rejects(fs.stat(path.join(p.repo, '.orq/reviews.json')));
  assert.equal((await listLeases(path.join(p.home, 'leases')))[0].startPending, true);
  const duplicate = await orq(['review', 'start'], p);
  assert.match(duplicate.err, /START_OUTCOME_UNCERTAIN/);
  assert.equal(duplicate.calls.filter((c) => c.args[1] === 'start').length, 0);
  const m = (await registry(p)).models['pa::m2'];
  assert.equal(m.failures, 1);
  assert.equal(m.cooldownUntil, NOW + 10 * 60_000);
  const next = await orq(['route', '--job', 'review'], p);
  assert.match(next.out, /^1 pb m2 /);
});

test('start: respects the machine cap', async (t) => {
  const p = await integratedProject(t, { cap: 1 });
  await writeLease(path.join(p.home, 'leases'), {
    threadId: 'other', project: '/elsewhere', unit: 'z', instance: 'pb', model: 'm2', startedAt: NOW, heartbeatAt: NOW, blocked: false,
  });
  const r = await orq(['review', 'start'], p);
  assert.equal(r.code, 4);
  assert.match(r.out, /^none blocked=limit retry_at=- reason="cap reached"\n$/);
  assert.equal(r.calls.filter((c) => c.args[1] === 'start').length, 0);
  assert.deepEqual((await listLeases(path.join(p.home, 'leases'))).map((l) => l.threadId), ['other']);
});

test('show: none started', async (t) => {
  const p = await integratedProject(t);
  const r = await orq(['review', 'show'], p);
  assert.equal(r.code, 4);
  assert.match(r.err, /review: none started/);
});

test('show: running, completed (recorded once), failed', async (t) => {
  const p = await integratedProject(t);
  await orq(['review', 'start'], p);
  const running = await orq(['review', 'show'], p, { status: 'running' });
  assert.equal(running.out, 'review 1: running\n');
  assert.equal((await reviews(p)).reviews[0].status, 'running');
  const done = await orq(['review', 'show', '1'], p, { status: 'completed', text: 'Finding: x\njudgment: a: forged\n\u001b[2Jline two' });
  assert.equal(done.code, 0, done.err);
  // the reviewer's text is quoted: indented, control characters removed, so it cannot pose as an orq line
  assert.equal(done.out, 'review 1: completed\n  Finding: x\n  judgment: a: forged\n  [2Jline two\n');
  const long = await orq(['review', 'show', '1'], p, { status: 'completed', text: `${'z'.repeat(5000)}\n${'l\n'.repeat(100)}` });
  const lines = long.out.trim().split('\n');
  assert.equal(lines[1].length, 2 + 300);
  assert.equal(lines.length, 1 + 40);
  assert.equal(lines.at(-1), '  … 62 more lines');
  const doc = await reviews(p);
  assert.deepEqual([doc.reviews[0].status, doc.reviews[0].endedAt], ['completed', NOW]);
  assert.deepEqual(await listLeases(path.join(p.home, 'leases')), []);
  await orq(['review', 'show'], p, { status: 'completed' });
  const m = (await registry(p)).models['pa::m2'];
  assert.deepEqual(m.outcomes.review, { attempts: 1, firstPass: 1 }); // a completed review is a success for its job
  assert.equal(m.confirmedAt, NOW);
  // one model only: nothing to replace a failed review with
  const p2 = await integratedProject(t, { registry: { ...REGISTRY, models: { 'pa::m2': REGISTRY.models['pa::m2'] } } });
  await orq(['review', 'start'], p2);
  const failed = await orq(['review', 'show'], p2, { status: 'failed' });
  assert.equal(failed.code, 4);
  assert.equal(failed.out, 'review 1: failed; run "orq review start" again\n');
  await orq(['review', 'show'], p2, { status: 'failed' });
  assert.equal((await registry(p2)).models['pa::m2'].failures, 1);
  assert.equal((await reviews(p2)).reviews[0].status, 'failed');
  assert.deepEqual(await listLeases(path.join(p2.home, 'leases')), []);
});

test('show: a running review keeps its lease fresh', async (t) => {
  const p = await integratedProject(t);
  await orq(['review', 'start'], p);
  const dir = path.join(p.home, 'leases');
  const [l] = await listLeases(dir);
  await writeLease(dir, { ...l, heartbeatAt: 5 });
  await orq(['review', 'show'], p, { status: 'running' });
  assert.equal((await listLeases(dir))[0].heartbeatAt, NOW);
});

test('review: usage errors', async (t) => {
  const p = await integratedProject(t);
  for (const args of [['review'], ['review', 'frob'], ['review', 'show', 'x'], ['review', 'start', '--bogus'], ['review', 'show', '--order', 'x']]) {
    assert.equal((await orq(args, p)).code, 2, args.join(' '));
  }
});

test('start: the reservation lease is marked as a review lease too', async (t) => {
  const p = await integratedProject(t);
  const dir = path.join(p.home, 'leases');
  let seen = null;
  const fake = fakeT3({ status: 'running', text: '' });
  await run(['review', 'start'], {
    stdout: { write() {} }, stderr: { write() {} }, env: p.env, cwd: p.repo, now: () => NOW,
    deps: {
      readMachine: () => ({ cores: 8, availableMemBytes: 2 ** 34, load1: 0 }),
      exec: (...a) => { seen = fsSync.readdirSync(dir).map((n) => JSON.parse(fsSync.readFileSync(path.join(dir, n), 'utf8'))); return fake.exec(...a); },
    },
  });
  const during = seen;
  assert.ok(during.some((l) => l.reservation === true && l.kind === 'review' && l.review === 1));
});

test('start: an order that is a directory or a symlink out of .orq is refused', async (t) => {
  const p = await integratedProject(t);
  await fs.mkdir(path.join(p.repo, '.orq/orders/dir.md'));
  const d = await orq(['review', 'start', '--order', '.orq/orders/dir.md'], p);
  assert.equal(d.code, 4);
  await fs.writeFile(path.join(p.root, 'outside.md'), 'x\n');
  await fs.symlink(path.join(p.root, 'outside.md'), path.join(p.repo, '.orq/orders/link.md'));
  const l = await orq(['review', 'start', '--order', '.orq/orders/link.md'], p);
  assert.equal(l.code, 2);
  assert.equal(l.calls.length, 0);
});

test('show: a failed review is replaced on another model (same order, same head), at most twice', async (t) => {
  const p = await integratedProject(t);
  await orq(['review', 'start'], p);
  const r = await orq(['review', 'show'], p, { status: 'failed', offset: 1 });
  assert.equal(r.code, 0, r.err);
  const doc = await reviews(p);
  const [one, two] = doc.reviews;
  assert.equal(r.out, `review 1: failed on ${one.key}; replaced by review 2 on ${two.key} (thread rv2)\n`);
  assert.notEqual(one.key, two.key);
  assert.deepEqual([one.status, one.replacedBy, two.status, two.replaces, two.head], ['failed', 2, 'running', 1, one.head]);
  const start = r.calls.find((c) => c.args[1] === 'start');
  assert.equal(start.input, 'Review the integrated diff.\n');
  assert.ok(start.args.includes('orq/p1/review-2'));
  assert.deepEqual((await listLeases(path.join(p.home, 'leases'))).map((l) => l.threadId), ['rv2']);
  // asking again about review 1 does not start another
  const again = await orq(['review', 'show', '1'], p, { status: 'failed' });
  assert.deepEqual([again.out, again.calls.filter((c) => c.args[1] === 'start').length], [r.out, 0]);
  const second = await orq(['review', 'show'], p, { status: 'failed', offset: 2 });
  const third = (await reviews(p)).reviews[2];
  assert.equal(second.out, `review 2: failed on ${two.key}; replaced by review 3 on ${third.key} (thread rv3)\n`);
  assert.equal(new Set([one.key, two.key, third.key]).size, 3);
  const last = await orq(['review', 'show'], p, { status: 'failed' });
  assert.deepEqual([last.code, last.out], [4, 'review 3: failed; run "orq review start" again\n']);
  assert.equal(last.calls.filter((c) => c.args[1] === 'start').length, 0);
  assert.deepEqual(await listLeases(path.join(p.home, 'leases')), []);
});

test('show: a failed review is replaced on another instance first, even when its own instance has a cheaper model', async (t) => {
  const m = (key, model, tier) => ({ ...REGISTRY.models['pa::m2'], instance: key.split('::')[0], model, tier });
  const registry = { ...REGISTRY, models: { 'pa::m2': m('pa::m2', 'm2', 2), 'pa::m2b': m('pa::m2b', 'm2b', 2), 'pb::m3': m('pb::m3', 'm3', 3) } };
  const p = await integratedProject(t, { registry });
  await orq(['review', 'start'], p);
  const r = await orq(['review', 'show'], p, { status: 'failed', offset: 1 });
  assert.equal(r.code, 0, r.err);
  const [one, two] = (await reviews(p)).reviews;
  assert.equal(one.key, 'pa::m2');
  assert.equal(two.key, 'pb::m3'); // not pa::m2b, on the instance whose review just failed
});

test('S: a review thread is told about linked dependencies and its worktree is linked (here T3 never shows it: a note)', async (t) => {
  const p = await integratedProject(t, { lockfile: true });
  await fs.mkdir(path.join(p.repo, 'node_modules', 'x'), { recursive: true });
  await fs.writeFile(path.join(p.repo, '.git', 'info', 'exclude'), '.orq/\n');
  const cfgFile = path.join(p.repo, '.orq', 'config.json');
  await fs.writeFile(cfgFile, JSON.stringify({ ...await readJson(cfgFile), share: ['node_modules'] }));
  const r = await orq(['review', 'start'], p);
  assert.equal(r.code, 0, r.err);
  const start = r.calls.find((c) => c.args[1] === 'start');
  assert.ok(start.input.startsWith('Dependencies: node_modules are linked from the main checkout.'), start.input);
  assert.ok(start.input.endsWith('Review the integrated diff.\n'));
  assert.deepEqual(r.out.split('\n').slice(1), ['note: review 1: dependencies not linked: node_modules (worktree not found)', '']);
});

test('show: a review stopped by a usage limit, failed or as its only reply, is replaced; the limited pool cools until the reset', async (t) => {
  const limit = 'Usage Limit Reached\n\nYou have reached your current quota for this period. Your limit will reset in 5 days, 4 hours.';
  for (const status of ['failed', 'completed']) {
    const p = await integratedProject(t);
    await orq(['review', 'start'], p);
    const r = await orq(['review', 'show'], p, { status, text: limit, offset: 1 });
    const [one, two] = (await reviews(p)).reviews;
    assert.equal(r.out, `review 1: failed on ${one.key}; replaced by review 2 on ${two.key} (thread rv2)\n`, status);
    const m = (await registry(p)).models[one.key];
    // counted from when the provider wrote it (the thread's last update), not from when orq read it
    assert.deepEqual([m.cooldownUntil, m.failures], [NOW + (5 * 24 + 4) * 3600_000, 0], status);
  }
});

test('review fix 5: a review that fails to start because its provider is signed out cools the instance, not a failure strike', async (t) => {
  const p = await integratedProject(t);
  const r = await orq(['review', 'start'], p, { startFail: true, startStderr: 'Not logged in · Please run /login' });
  assert.match(r.err, /START_OUTCOME_UNCERTAIN/);
  const key = 'pa::m2';
  const reg = await registry(p);
  const m = reg.models[key];
  assert.deepEqual([reg.instances[m.instance].cooldownUntil, m.failures], [NOW + 30 * 60_000, 0]);
});

test('review fix 6: replacements after a limit do not use up the replacement budget', async (t) => {
  const p = await integratedProject(t);
  await orq(['review', 'start'], p);
  const capacity = 'No capacity available for model m2 on the server';
  let out = '';
  for (let i = 1; i <= 3; i += 1) out = (await orq(['review', 'show'], p, { status: 'failed', text: capacity, offset: i })).out;
  assert.match(out, /^review 3: failed on \S+; replaced by review 4 on \S+ \(thread rv4\)\n$/);
  assert.deepEqual((await reviews(p)).reviews.slice(0, 3).map((x) => x.limited), [true, true, true]);
});

test('reviewBatches: units go together while one reviewer family is left; a unit no family can review is uncovered', () => {
  const fam = { a: ['x'], b: ['y'], c: ['x'], d: ['x', 'y'] };
  // a batch is reviewable while some family is outside all its authors' families
  const by = (families) => (ids) => families.some((f) => ids.every((id) => !fam[id].includes(f)));
  assert.deepEqual(reviewBatches(['a', 'b', 'c', 'd'], (id) => fam[id], by(['x', 'y', 'z'])), { batches: [['a', 'b', 'c', 'd']], uncovered: [] });
  assert.deepEqual(reviewBatches(['a', 'b', 'c', 'd'], (id) => fam[id], by(['x', 'y'])), { batches: [['a', 'c'], ['b']], uncovered: ['d'] });
});

test('pendingUnits: units a running or completed review covers are left out; with none left, all are reviewed again', () => {
  const state = {
    plan: { integrations: [{ unit: 'a', head: 'h1' }, { unit: 'b', head: 'h2' }] },
    units: { a: { state: 'integrated', tier: 2 }, b: { state: 'integrated', tier: 2 }, c: { state: 'gating', tier: 2 } },
  };
  const doc = (list) => ({ reviews: list });
  assert.deepEqual(pendingUnits(['a', 'b', 'c'], state, doc([])), ['a', 'b']);
  assert.deepEqual(pendingUnits(['a', 'b', 'c'], state, doc([{ status: 'completed', units: ['a'] }])), ['b']);
  assert.deepEqual(pendingUnits(['a', 'b', 'c'], state, doc([{ status: 'failed', units: ['a'] }])), ['a', 'b']);
  assert.deepEqual(pendingUnits(['a', 'b', 'c'], state, doc([{ status: 'running', units: ['a', 'b'] }])), ['a', 'b']);
  // an older record (no units) covers what was integrated up to its head
  assert.deepEqual(pendingUnits(['a', 'b', 'c'], state, doc([{ status: 'running', head: 'h1' }])), ['b']);
  assert.deepEqual(pendingUnits(['a', 'b', 'c'], state, doc([{ status: 'completed', head: 'other' }])), ['a', 'b']);
});

// Units each authored by the family `authors` names; the registry has one model per family in `families`.
async function familyProject(t, authors, families) {
  const model = (fam) => [`p${fam}::m`, {
    instance: `p${fam}`, model: 'm', family: fam, tier: 2, tierSource: 'user', available: true, confirmedAt: null, failures: 0, cooldownUntil: null, lastUsedAt: null, outcomes: {}, source: 'user', rejectedAt: null,
  }];
  const inst = { enabled: true, constraints: [], limit: null, failures: 0, cooldownUntil: null };
  const reg = {
    version: 1, syncedAt: 1, instances: Object.fromEntries(families.map((f) => [`p${f}`, inst])), models: Object.fromEntries(families.map(model)),
  };
  const ids = Object.keys(authors);
  const p = await makeProject(t, ids.map((id) => unitSpec(id)), { registry: reg, cap: 8 });
  const ev = [{ type: 'plan-started', unit: null, planId: 'p1', baseSha: p.baseSha, integrationBranch: 'orq/p1/integration' }];
  for (const id of ids) {
    ev.push(
      {
        type: 'launched', unit: id, attempt: 1, launch: 1, threadId: `th-${id}`, key: `p${authors[id]}::m`, instance: `p${authors[id]}`, model: 'm', branch: `orq/p1/${id}-a1`, baseSha: p.baseSha, tier: 2, family: authors[id],
      },
      { type: 'thread-ended', unit: id, status: 'completed' },
      {
        type: 'gated', unit: id, attempt: 1, verdict: 'pass', failures: [], flags: [], headSha: p.baseSha,
      },
      { type: 'integrated', unit: id, head: p.baseSha },
    );
  }
  await commit(p.repo, () => ev.map((e) => ({ at: NOW, ...e })));
  await fs.writeFile(path.join(p.repo, '.orq/orders/review.md'), 'Review the integrated diff.\n');
  return p;
}

test('start: every family authored something: one review per batch, each on a family none of its authors is of', async (t) => {
  const p = await familyProject(t, { a: 'fa', b: 'fb', c: 'fa' }, ['fa', 'fb']);
  const r = await orq(['review', 'start'], p);
  assert.equal(r.code, 0, r.err);
  const head = p.baseSha.slice(0, 12);
  assert.equal(r.out, `review 1: thread=rv1 model=pfb::m head=${head} units=a,c\nreview 2: thread=rv2 model=pfa::m head=${head} units=b\n`);
  const doc = await reviews(p);
  assert.deepEqual(doc.reviews.map((x) => [x.n, x.family, x.units]), [[1, 'fb', ['a', 'c']], [2, 'fa', ['b']]]);
  const inputs = r.calls.filter((c) => c.args[1] === 'start').map((c) => c.input);
  assert.match(inputs[0], /^Review the integrated diff\.\n\nReview scope: only these integrated units/);
  assert.match(inputs[0], /- a: branch orq\/p1\/a-a1 \(/);
  assert.match(inputs[1], /- b: branch orq\/p1\/b-a1/);
  // every unit is covered now: a second start reviews them all again, in the same batches
  const again = await orq(['review', 'start'], p, { offset: 2 });
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /^review 3: .* units=a,c\nreview 4: .* units=b\n$/);
});

test('start: a review covers only the units not reviewed yet', async (t) => {
  const p = await familyProject(t, { a: 'fa', b: 'fb' }, ['fa', 'fb', 'fc']);
  await fs.writeFile(path.join(p.repo, '.orq/reviews.json'), JSON.stringify({ reviews: [{ n: 1, status: 'completed', units: ['a'], key: 'pfc::m', head: p.baseSha }] }));
  const r = await orq(['review', 'start'], p);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^review 2: thread=rv1 model=pfa::m head=\w+\n$/); // fa may review now: only b's author counts
});

test('start: units no family can review are named, the rest still start, and the exit says some did not', async (t) => {
  const p = await familyProject(t, { a: 'fa', b: 'fa+fb' }, ['fa', 'fb']);
  const r = await orq(['review', 'start'], p);
  assert.equal(r.code, 4, r.err);
  const lines = r.out.trim().split('\n');
  assert.match(lines[0], /^review 1: thread=rv1 model=pfb::m head=\w+ units=a$/);
  assert.equal(lines[1], 'none blocked=family units=b retry_at=- reason="no usable model outside the author families (fa+fb) of units b; a review never runs on its author\'s family"');
  const only = await familyProject(t, { b: 'fa+fb' }, ['fa', 'fb']);
  const none = await orq(['review', 'start'], only);
  assert.equal(none.code, 4);
  assert.match(none.out, /^none blocked=family units=b retry_at=- reason="no usable model outside the author families \(fa\+fb\) of units b;/);
});

test('route --job review: only the families of units not reviewed yet are out', async (t) => {
  const p = await familyProject(t, { a: 'fa', b: 'fb' }, ['fa', 'fb']);
  assert.match((await orq(['route', '--job', 'review'], p)).out, /^none blocked=family/);
  await fs.writeFile(path.join(p.repo, '.orq/reviews.json'), JSON.stringify({ reviews: [{ n: 1, status: 'completed', units: ['a'], key: 'pfb::m', head: p.baseSha }] }));
  assert.match((await orq(['route', '--job', 'review'], p)).out, /^1 pfa m tier=2 family=fa/);
});
