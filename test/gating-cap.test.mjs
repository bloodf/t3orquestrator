import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { commit } from '../lib/ledger.mjs';
import {
  GATING_UNIT_BYTES, MIN_GATING_CAP, defaultGatingCap, gatingHold, retainedGating,
} from '../lib/gating-cap.mjs';
import { setConfigValue } from '../lib/config.mjs';

test('defaultGatingCap: one per 4 GiB of free disk, at least 4', () => {
  assert.equal(defaultGatingCap(0), MIN_GATING_CAP);
  assert.equal(defaultGatingCap(100 * 2 ** 30), 25);
  assert.equal(defaultGatingCap(GATING_UNIT_BYTES * 3), MIN_GATING_CAP);
});

test('retainedGating: only gating units whose branch still has a worktree on disk', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orq-gating-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const state = {
    units: {
      a: { state: 'gating', branch: 'orq/p/a-a1' }, b: { state: 'gating', branch: 'orq/p/b-a1' }, c: { state: 'running', branch: 'orq/p/c-a1' }, d: { state: 'gating', branch: 'orq/p/d-a1' },
    },
  };
  const worktrees = [
    { path: dir, branch: 'refs/heads/orq/p/a-a1' }, { path: dir, branch: 'refs/heads/orq/p/c-a1' }, { path: path.join(dir, 'gone'), branch: 'refs/heads/orq/p/d-a1' },
  ];
  assert.deepEqual(retainedGating(state, worktrees), ['a']);
});

test('gatingHold: counts every project once, holds at the cap, derives the cap from free disk when unset', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orq-gating-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const projects = [];
  for (const name of ['one', 'two']) {
    const p = path.join(root, name);
    await fs.mkdir(path.join(p, '.orq'), { recursive: true });
    await commit(p, () => [{
      type: 'plan-started', unit: null, planId: 'p', baseSha: 'a'.repeat(40), integrationBranch: 'orq/p/integration', at: 1,
    }, ...['a', 'b'].flatMap((id) => [
      {
        type: 'launched', unit: id, attempt: 1, launch: 1, threadId: `t-${id}`, key: 'i::m', instance: 'i', model: 'm', branch: `orq/p/${id}-a1`, baseSha: 'a'.repeat(40), tier: 2, at: 1,
      },
      { type: 'thread-ended', unit: id, status: 'completed', at: 1 },
    ])]);
    projects.push(p);
  }
  const git = { listWorktrees: () => [{ path: root, branch: 'refs/heads/orq/p/a-a1' }, { path: root, branch: 'refs/heads/orq/p/b-a1' }] };
  const statfs = () => ({ bavail: 1, bsize: 12 * 2 ** 30 }); // 12 GiB free: the minimum cap, 4
  const held = await gatingHold({
    projects: [...projects, projects[0], path.join(root, 'missing')], git, cwd: root, statfs,
  });
  assert.deepEqual([held.count, held.cap], [4, 4]);
  assert.equal(held.reason, '4 units wait in gating with their author worktrees (gatingCap 4, from free disk); no new author starts until gates drain');
  const free = await gatingHold({
    projects, git, cwd: root, cap: 5, statfs,
  });
  assert.deepEqual([free.count, free.cap, free.reason], [4, 5, null]);
});

test('gatingCap is a machine key: a positive integer, or null to derive it from free disk', () => {
  assert.equal(setConfigValue({}, 'gatingCap', '40', 'machine').gatingCap, 40);
  assert.equal(setConfigValue({ gatingCap: 40 }, 'gatingCap', 'null', 'machine').gatingCap, undefined);
  assert.throws(() => setConfigValue({}, 'gatingCap', '0', 'machine'), /positive integer/);
  assert.throws(() => setConfigValue({}, 'gatingCap', '4', 'project'));
});
