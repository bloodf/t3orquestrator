// orq pump: one headless poll per registered project whose runner lock is free; never judges.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { run } from '../lib/cli.mjs';
import { registerProject } from '../lib/claims.mjs';
import { withLock } from '../lib/lock.mjs';
import { runnerLockPath } from '../lib/paths.mjs';
import { readState, unitOf } from '../lib/ledger.mjs';
import { inboxCount } from '../lib/commands/inbox.mjs';
import { runTick } from '../lib/watchdog.mjs';
import {
  appendPumpNotes, MAX_PUMP_NOTES, pumpNotesPath, readPumpNotes, readWaitStamp,
} from '../lib/pump-notes.mjs';
import fsSync from 'node:fs';
import { makeProject, unitSpec, sh } from './support/project.mjs';

const NOW = Date.parse('2026-12-03T12:00:00Z');
const GIB = 1024 ** 3;

// A t3 that starts threads (they stay running) and lists them; it never answers anything else.
function fakeT3(p) {
  const threads = [];
  const calls = [];
  const ok = (v) => ({ code: 0, stdout: JSON.stringify(v), stderr: '' });
  const opt = (args, name) => args[args.indexOf(name) + 1];
  const row = (t) => ({
    threadId: t.id, projectId: 'p', status: 'running', itemCount: 1, updatedAt: new Date(NOW).toISOString(), providerInstanceId: t.instance, model: t.model,
  });
  const exec = (_bin, args) => {
    calls.push(args.slice(0, 2).join(' '));
    if (args[0] !== 'thread') return { code: 0, stdout: 't3 v1\n', stderr: '' };
    if (args[1] === 'list') return ok(threads.map(row));
    if (args[1] === 'show') return ok({ thread: row(threads.find((t) => t.id === args[2])), messages: [] });
    if (args[1] === 'start') {
      sh(p.repo, 'branch', opt(args, '--branch'), opt(args, '--worktree'));
      const t = { id: `th${threads.length + 1}`, instance: opt(args, '--provider'), model: opt(args, '--model') };
      threads.push(t);
      return ok({ threadId: t.id, projectId: 'p', runId: 'r' });
    }
    return { code: 1, stdout: '', stderr: `unexpected t3 ${args.join(' ')}` };
  };
  return { exec, calls, threads };
}

async function setup(t) {
  const p = await makeProject(t, [unitSpec('a'), unitSpec('b')], { cap: 2 });
  await registerProject(p.env, p.repo, 'local/repo');
  return { p, t3: fakeT3(p) };
}

async function pump(p, t3, deps = {}) {
  const out = [];
  const err = [];
  const code = await run(['pump'], {
    stdout: { write: (x) => out.push(x) }, stderr: { write: (x) => err.push(x) }, env: p.env, cwd: p.root, now: () => NOW,
    deps: { exec: t3.exec, readMachine: () => ({ cores: 8, availableMemBytes: 16 * GIB, load1: 0 }), ...deps },
  });
  return { code, out: out.join(''), err: err.join('') };
}

test('pump: a held runner lock is skipped silently', async (t) => {
  const { p, t3 } = await setup(t);
  const r = await withLock(runnerLockPath(p.repo), () => pump(p, t3), { timeoutMs: 0 });
  assert.deepEqual([r.code, r.out, r.err], [0, '', '']);
  assert.deepEqual(t3.calls, []);
  assert.equal(unitOf(await readState(p.repo), 'a').state, 'queued');
});

test('pump: a free lock gets exactly one poll that launches, and no judgment: the inbox stays for the coordinator', async (t) => {
  const { p, t3 } = await setup(t);
  await fs.mkdir(path.join(p.repo, '.orq'), { recursive: true });
  const inboxRun = await run(['inbox', 'hello coordinator'], {
    stdout: { write: () => {} }, stderr: { write: () => {} }, env: p.env, cwd: p.repo, now: () => NOW, deps: {},
  });
  assert.equal(inboxRun, 0);
  const r = await pump(p, t3);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, `${p.repo}: pumped, 1 launched\n`); // one in flight until a first unit passes (tick)
  assert.equal(t3.calls.filter((c) => c === 'thread list').length, 1); // one poll
  assert.equal(t3.calls.filter((c) => c === 'thread send').length, 0);
  const st = await readState(p.repo);
  assert.deepEqual(['a', 'b'].map((id) => unitOf(st, id).state), ['running', 'queued']);
  assert.equal(await inboxCount(p.repo), 1); // never delivered: that is the coordinator's
  // the lock is released again
  await withLock(runnerLockPath(p.repo), async () => {}, { timeoutMs: 0 });
});

test('pump: its poll runs the worktree cleanup, so finished worktrees go without a coordinator in orq wait', async (t) => {
  const { p, t3 } = await setup(t);
  assert.equal(fsSync.existsSync(path.join(p.repo, '.orq', 'cleanup.json')), false);
  const r = await pump(p, t3, { readStorage: () => [{ path: p.root, freeBytes: 100 * GIB, bytesPct: 60, freeInodes: 1e6, inodesPct: 60 }] });
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(fsSync.existsSync(path.join(p.repo, '.orq', 'cleanup.json'))); // the sweep ran in the pump's poll
  assert.equal(fsSync.existsSync(path.join(p.repo, '.orq', 'cache-prune.json')), false); // no disk hold: no cache prune
});

test('pump: under a disk hold its poll prunes caches, at most every 5 minutes', async (t) => {
  const { p, t3 } = await setup(t);
  const low = {
    readStorage: () => [{ path: p.root, freeBytes: GIB, bytesPct: 2, freeInodes: 1e6, inodesPct: 50 }],
    spawnClean: () => {}, heldPaths: () => [],
  };
  const r = await pump(p, t3, low);
  assert.equal(r.code, 0, r.out + r.err);
  const stamp = path.join(p.repo, '.orq', 'cache-prune.json');
  assert.deepEqual(JSON.parse(fsSync.readFileSync(stamp, 'utf8')), { at: NOW });
  const lists = t3.calls.filter((c) => c === 'thread list').length;
  await pump(p, t3, low);
  assert.equal(t3.calls.filter((c) => c === 'thread list').length, lists + 1); // the poll's own listing only
});

test('pump: a project without a plan is skipped silently', async (t) => {
  const { p, t3 } = await setup(t);
  await fs.rm(path.join(p.repo, '.orq', 'plan.json'));
  const r = await pump(p, t3);
  assert.deepEqual([r.code, r.out], [0, '']);
});

test('pump: an unreadable controller record is one line, and the runner lock is never taken', async (t) => {
  const { p, t3 } = await setup(t);
  await fs.writeFile(path.join(p.repo, '.orq', 'controller.json'), JSON.stringify({ threadId: 'x' }));
  const r = await pump(p, t3);
  assert.equal(r.out, `${p.repo}: not pumped: invalid controller record; reconcile ownership before acting\n`);
  assert.deepEqual(t3.calls, []);
  await assert.rejects(fs.stat(runnerLockPath(p.repo)));
});

// `orq wait` on the fake t3, its clock moved by its own sleeps. -> {code, lines}
async function waitOnce(p, t3, args = ['wait', '--max-seconds', '1'], deps = {}) {
  const out = [];
  let clock = NOW;
  const code = await run(args, {
    stdout: { write: (x) => out.push(x) }, stderr: { write: (x) => out.push(x) }, env: p.env, cwd: p.repo, now: () => clock, sleep: async (ms) => { clock += ms; },
    deps: {
      exec: t3.exec, readMachine: () => ({ cores: 8, availableMemBytes: 16 * GIB, load1: 0 }), ...deps,
    },
  });
  return { code, out: out.join(''), lines: out.join('').split('\n') };
}

test('pump: its notes wait in .orq/pump-notes; the next orq wait prints them once and clears the file', async (t) => {
  const { p, t3 } = await setup(t);
  await appendPumpNotes(p.repo, ['note: from a pump poll']);
  await appendPumpNotes(p.repo, ['note: from a pump poll', 'note: another']);
  const { code, out, lines } = await waitOnce(p, t3);
  assert.equal(code, 0, out);
  assert.equal(lines.filter((l) => l === 'note: from a pump poll').length, 1);
  assert.ok(lines.includes('note: another'));
  await assert.rejects(fs.stat(pumpNotesPath(p.repo)));
});

test('pump notes past the wait\'s note cap stay in the file for the next wait', async (t) => {
  const { p, t3 } = await setup(t);
  const many = Array.from({ length: 12 }, (_, i) => `note: pump note ${i}`);
  await appendPumpNotes(p.repo, many);
  const first = await waitOnce(p, t3);
  const shown = many.filter((n) => first.lines.includes(n));
  assert.ok(shown.length > 0 && shown.length < many.length, first.out);
  const left = await readPumpNotes(p.repo);
  assert.deepEqual(left, many.filter((n) => !shown.includes(n)));
});

test('pump notes follow a message the wait returns, and leave the file', async (t) => {
  const { p, t3 } = await setup(t);
  await appendPumpNotes(p.repo, ['note: from a pump poll']);
  // a message arriving between polls: the loop returns it (the first inbox read, before the plan, is empty)
  const once = { done: false };
  const exec = (bin, args, o) => {
    if (!once.done && args[1] === 'list') {
      once.done = true;
      fsSync.appendFileSync(path.join(p.repo, '.orq', 'inbox.md'), `## ${new Date(NOW).toISOString()}\nhello coordinator\n`);
    }
    return t3.exec(bin, args, o);
  };
  const r = await waitOnce(p, { exec }, ['wait', '--max-seconds', '60']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /^message: /);
  assert.ok(r.lines.includes('note: from a pump poll'), r.out);
  await assert.rejects(fs.stat(pumpNotesPath(p.repo)));
});

test('pump notes: appended once each, and the file keeps only the newest 200', async (t) => {
  const { p } = await setup(t);
  await appendPumpNotes(p.repo, ['note: a', 'note: b']);
  await appendPumpNotes(p.repo, ['note: b', 'note: c']);
  assert.deepEqual(await readPumpNotes(p.repo), ['note: a', 'note: b', 'note: c']);
  await appendPumpNotes(p.repo, Array.from({ length: MAX_PUMP_NOTES + 5 }, (_, i) => `note: n${i}`));
  const kept = await readPumpNotes(p.repo);
  assert.equal(kept.length, MAX_PUMP_NOTES);
  assert.equal(kept.at(-1), `note: n${MAX_PUMP_NOTES + 4}`);
  assert.ok(!kept.includes('note: a'));
});

test('orq wait writes its stamp on every call: with a message waiting, and with no plan', async (t) => {
  const { p, t3 } = await setup(t);
  await run(['inbox', 'hi'], {
    stdout: { write: () => {} }, stderr: { write: () => {} }, env: p.env, cwd: p.repo, now: () => NOW, deps: {},
  });
  const r = await waitOnce(p, t3);
  assert.match(r.out, /^message: /);
  assert.equal(await readWaitStamp(p.repo), String(NOW));
  await fs.rm(path.join(p.repo, '.orq', 'wait-stamp'));
  await fs.rm(path.join(p.repo, '.orq', 'plan.json'));
  const none = await waitOnce(p, t3);
  assert.equal(none.code, 4, none.out);
  assert.equal(await readWaitStamp(p.repo), String(NOW));
});

test('a pump holding the runner lock past the wait: wait, archive and ship say so', async (t) => {
  const { p, t3 } = await setup(t);
  const cfgFile = path.join(p.repo, '.orq', 'config.json');
  await fs.writeFile(cfgFile, JSON.stringify({ ...JSON.parse(await fs.readFile(cfgFile, 'utf8')), autonomy: 'continuous' }));
  const short = { runnerLock: { waitMs: 50 } };
  await withLock(runnerLockPath(p.repo), async () => {
    const msg = `orq pump poll still running (pid ${process.pid}); retry`;
    const w = await waitOnce(p, t3, ['wait', '--max-seconds', '1'], short);
    assert.deepEqual([w.code, w.out], [5, `orq: ${msg}\n`]);
    const a = await waitOnce(p, t3, ['plan', 'archive'], short);
    assert.deepEqual([a.code, a.out], [4, `orq: plan: cannot archive: ${msg}\n`]);
    const s = await waitOnce(p, t3, ['ship'], short);
    assert.deepEqual([s.code, s.out], [5, `orq: ship: ${msg}\n`]);
  }, { timeoutMs: 0, record: { pump: true } });
});

test('watchdog tick runs the pump after the orchestrators, and a dry run does not', async (t) => {
  const { p } = await setup(t);
  const seen = [];
  const ctx = {
    env: p.env,
    now: () => NOW,
    deps: {
      exec: () => ({}),
      pump: async (c) => {
        // the watchdog lock is free while the pump runs: a long pump never blocks the next tick
        await withLock(path.join(p.home, 'watchdog', 'lock'), async () => {}, { timeoutMs: 0 });
        seen.push(c.env);
        return ['pumped here'];
      },
    },
  };
  assert.deepEqual(await runTick(ctx), ['pumped here']);
  assert.equal(seen.length, 1);
  assert.deepEqual(await runTick({ ...ctx, dryRun: true }), []);
  assert.equal(seen.length, 1);
  const failing = { ...ctx, deps: { ...ctx.deps, pump: async () => { throw new Error('boom'); } } };
  assert.deepEqual(await runTick(failing), ['pump failed: boom']);
});
