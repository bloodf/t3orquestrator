// launch-never-ran: a launch whose T3 thread never ran a turn is no author, so a review may route to its family.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { makeProject, unitSpec } from './support/project.mjs';
import { unit } from '../lib/commands/unit.mjs';
import { authorsOf, commit, readState } from '../lib/ledger.mjs';
import { threadNeverRan } from '../lib/never-ran.mjs';
import { observeThreads } from '../lib/wait-threads.mjs';

const thread = (id, over = {}) => ({
  id, projectId: 'p', status: 'failed', instance: 'g', model: 'm', itemCount: 1, updatedAt: 1, pending: 0, runCount: 1, worktreePath: null, branch: null, title: null, ...over,
});
const idle = (id) => ({ thread: thread(id), messages: [{ role: 'user', text: 'order' }], worktreeKnown: true, runs: [{ startedAt: null, executedModel: null }] });

async function setup(t) {
  const p = await makeProject(t, [unitSpec('a'), unitSpec('b')]);
  const at = Date.now() - 60 * 60_000;
  const launched = (u, n, key, family, threadId) => ({
    type: 'launched', unit: u, attempt: 1, launch: n, at, threadId, instance: key.split('::')[0], model: 'm', key, family, branch: `orq/test/${u}-a1${n > 1 ? `-l${n}` : ''}`, baseSha: p.baseSha, tier: 2,
  });
  const ran = (u) => [
    launched(u, 2, 'o::m', 'openai', `${u}-o`), { type: 'thread-ended', unit: u, at, status: 'completed' },
    { type: 'gated', unit: u, at, attempt: 1, verdict: 'pass', failures: [], flags: [], headSha: p.baseSha }, { type: 'integrated', unit: u, at, sha: p.baseSha, head: p.baseSha },
  ];
  await commit(p.repo, () => [
    { type: 'plan-started', unit: null, at, planId: 'test', baseSha: p.baseSha, integrationBranch: 'orq/test/integration', goal: 'g' },
    launched('a', 1, 'g::m', 'google', 'a-g'), { type: 'thread-ended', unit: 'a', at, status: 'failed' }, ...ran('a'),
    launched('b', 1, 'g::m', 'google', 'b-g'), { type: 'thread-ended', unit: 'b', at, status: 'failed' }, ...ran('b'),
  ]);
  return p;
}

const ctxOf = (p, show) => {
  const out = [];
  return {
    out, cwd: p.repo, env: p.env, now: () => Date.now(), stdout: { write: (s) => out.push(s) }, deps: { t3: { showThread: show } },
  };
};
const families = async (p, id) => authorsOf([id], await readState(p.repo)).families.sort();

test('unit reconcile-authors: a launch whose thread never ran stops being an author; one that ran stays', async (t) => {
  const p = await setup(t);
  const shows = {
    'a-g': idle('a-g'),
    // b's google thread ran a turn: it replied, and T3 lists a started run
    'b-g': { ...idle('b-g'), messages: [{ role: 'user', text: 'order' }, { role: 'assistant', text: 'working' }], runs: [{ startedAt: '2026-12-01T00:00:00Z', executedModel: 'm' }] },
  };
  const ctx = ctxOf(p, (id) => shows[id] ?? { ...idle(id), thread: thread(id, { status: 'completed', worktreePath: '/w' }) });
  assert.deepEqual(await families(p, 'a'), ['google', 'openai']);
  assert.equal(await unit(['reconcile-authors'], ctx), 0);
  assert.deepEqual(await families(p, 'a'), ['openai']); // a review may now route to google
  assert.deepEqual(await families(p, 'b'), ['google', 'openai']);
  assert.match(ctx.out.join(''), /never ran: a launch 1 g::m \(thread a-g\): no longer an author/);
  assert.match(ctx.out.join(''), /kept: b launch 1 g::m: thread b-g ran or may have run/);
  const events = (await fs.readFile(path.join(p.repo, '.orq', 'ledger.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(events.filter((e) => e.type === 'launch-never-ran').map((e) => [e.unit, e.launch, e.threadId]), [['a', 1, 'a-g']]);
  // run again: nothing new is appended
  assert.equal(await unit(['reconcile-authors', 'a'], ctx), 0);
  const again = (await fs.readFile(path.join(p.repo, '.orq', 'ledger.jsonl'), 'utf8')).trim().split('\n');
  assert.equal(again.length, events.length);
});

test('unit reconcile-authors: a thread T3 cannot show changes nothing and exits 4', async (t) => {
  const p = await setup(t);
  const before = await fs.readFile(path.join(p.repo, '.orq', 'ledger.jsonl'), 'utf8');
  const ctx = ctxOf(p, () => { throw new Error('t3 unreachable'); });
  await assert.rejects(unit(['reconcile-authors', 'a'], ctx), /2 threads could not be read from T3/);
  assert.equal(await fs.readFile(path.join(p.repo, '.orq', 'ledger.jsonl'), 'utf8'), before);
  assert.deepEqual(await families(p, 'a'), ['google', 'openai']);
});

test('orq wait: a stopped thread that never ran carries its proof to tick; one that ran does not', async (t) => {
  const p = await makeProject(t, [unitSpec('a')]);
  const u = { state: 'running', threadId: 'th', branch: 'orq/test/a-a1', baseSha: p.baseSha, continues: null };
  const state = { units: { a: u } };
  const plan = { units: [{ id: 'a' }] };
  const observe = (shown) => observeThreads({ cwd: p.repo, now: () => 1, t3: { showThread: () => shown } }, plan, state, [thread('th')]).th;
  assert.deepEqual(observe(idle('th')).neverRan, { status: 'failed', worktreePath: null, messages: 1, runCount: 1, runs: 1, branch: 'missing' });
  assert.equal(observe({ ...idle('th'), runs: [{ startedAt: 'x' }] }).neverRan, undefined);
});

test('threadNeverRan: only a stopped thread with no worktree, no reply and no started run', () => {
  assert.ok(threadNeverRan(idle('x')));
  assert.ok(threadNeverRan({ ...idle('x'), runs: null })); // a T3 that lists no runs: the rest still proves it
  assert.equal(threadNeverRan({ ...idle('x'), runs: [{ startedAt: 'x' }] }), null);
  assert.equal(threadNeverRan({ ...idle('x'), runs: [{ executedModel: 'm' }] }), null);
  assert.equal(threadNeverRan({ ...idle('x'), worktreeKnown: false }), null);
  assert.equal(threadNeverRan({ ...idle('x'), thread: thread('x', { worktreePath: '/w' }) }), null);
  assert.equal(threadNeverRan({ ...idle('x'), thread: thread('x', { status: 'running' }) }), null);
  assert.equal(threadNeverRan({ ...idle('x'), messages: [{ role: 'user' }, { role: 'assistant' }] }), null);
  // more runs than orders sent: it replied once (out of the window) and then failed; unknown runCount proves nothing
  assert.equal(threadNeverRan({ ...idle('x'), thread: thread('x', { runCount: 2 }) }), null);
  assert.equal(threadNeverRan({ ...idle('x'), thread: thread('x', { runCount: null }) }), null);
  assert.ok(threadNeverRan({ ...idle('x'), thread: thread('x', { runCount: 2 }), messages: [{ role: 'user' }, { role: 'user' }] }));
  assert.equal(threadNeverRan({ ...idle('x'), messages: [] }), null);
});
