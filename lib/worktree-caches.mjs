// A worker worktree stays while its unit waits (gating, queued for a retry): the gate and any later turn need its
// commits. Its dependency install and framework build output do not: once every thread of it has stopped, nothing in
// it changed for a while and no process uses it, its git-ignored cache directories (salvage.mjs DISPOSABLE) go.
// Real directories only: a shared dependency link stays for the next turn. The worktree and its files stay.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readLines } from './store.mjs';
import { listLeases } from './leases.mjs';
import { ACTIVE } from './t3.mjs';
import { HARDEN } from './git.mjs';
import { DISPOSABLE } from './salvage.mjs';
import { isGateWorktree } from './worktree-cleanup.mjs';
import {
  GATE_IDLE_MINUTES, TIGHT_IDLE_MINUTES, heldPaths, newestShallow, pruneGateCaches, underHeld,
} from './gate-prune.mjs';
import { integrationDir, ledgerPath, leasesDir } from './paths.mjs';

export const WORKTREE_IDLE_MINUTES = 30;
export const TIGHT_WORKTREE_IDLE_MINUTES = 15;
const MAX_DEPTH = 4;

// The ignored cache directories git lists in `dir` (as salvage judges them), as absolute paths, real directories only.
function ignoredCaches(dir) {
  const r = spawnSync('git', [...HARDEN, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], {
    cwd: dir, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
  });
  if (r.status !== 0) return [];
  return r.stdout.split('\0').filter((p) => p.endsWith('/')).map((p) => p.slice(0, -1))
    .filter((p) => p.split('/').length <= MAX_DEPTH && DISPOSABLE.has(p.split('/').at(-1)))
    .map((p) => path.join(dir, p))
    .filter((p) => { try { return fs.lstatSync(p).isDirectory(); } catch { return false; } });
}

/**
 * Drop the ignored caches of every worker worktree of this project's running plan whose threads all stopped.
 * threads: T3's rows (null: unknown, nothing is touched); held: tests only, a function -> paths processes use, or null.
 * -> { pruned: [worktree], removed: n, left: n, error? }
 */
export async function pruneWorktreeCaches(fx, {
  threads, held, idleMinutes = WORKTREE_IDLE_MINUTES, now = fx.now(), deadline = Infinity, clock = Date.now,
}) {
  const out = { pruned: [], removed: 0, left: 0 };
  if (!Array.isArray(threads)) return out;
  const status = new Map(threads.map((t) => [t.id, t.status]));
  const byBranch = new Map();
  for (const e of await readLines(ledgerPath(fx.cwd))) {
    if (e.type === 'launched' && e.branch) byBranch.set(`refs/heads/${e.branch}`, [...(byBranch.get(`refs/heads/${e.branch}`) ?? []), e.threadId]);
  }
  const leased = new Set((await listLeases(leasesDir(fx.env))).map((l) => l.threadId));
  const stopped = (ids) => ids.every((id) => status.has(id) && !ACTIVE.includes(status.get(id)) && !leased.has(id));
  const integration = integrationDir(fx.cwd);
  const found = fx.git.listWorktrees(fx.cwd).filter((w) => byBranch.has(w.branch) && !w.locked && w.path !== integration
    && !isGateWorktree(fx.cwd, w.path) && stopped(byBranch.get(w.branch)));
  let holding;
  for (const w of found) {
    if (clock() >= deadline) { out.left += 1; continue; }
    try {
      if (now - newestShallow(w.path) < idleMinutes * 60_000) continue;
      const caches = ignoredCaches(w.path);
      if (!caches.length) continue;
      holding ??= (held ?? (() => heldPaths((p) => found.some((f) => p === f.path || p.startsWith(`${f.path}${path.sep}`)))))(); // once, when needed
      if (holding === null) return { ...out, error: 'the processes using worktrees could not be listed' };
      if (underHeld(holding, w.path)) continue;
      for (const c of caches) fs.rmSync(c, { recursive: true, force: true, maxRetries: 2 });
      out.pruned.push(w.path);
      out.removed += caches.length;
    } catch { /* gone or unreadable: the next run tries again */ }
  }
  return out;
}

/**
 * Both cache prunes for one project: idle gate checkouts (gate-prune.mjs) and stopped worker worktrees (above).
 * tight: a disk holds new work, shorter idle times. threads: T3's rows read just now (null: worker worktrees stay).
 * held: tests only. No new removal starts at or after `deadline`. -> lines for notes
 */
export async function pruneCaches(fx, {
  threads, tight = false, deadline = Infinity, clock = Date.now, held,
}) {
  const lines = [];
  const g = await pruneGateCaches(fx.cwd, {
    idle: tight ? TIGHT_IDLE_MINUTES : GATE_IDLE_MINUTES, now: fx.now(), deadline, clock, ...(held ? { held } : {}),
  });
  if (g.error) lines.push(`note: gate caches kept: ${g.error}`);
  if (g.pruned.length) lines.push(`removed ${g.removed} dependency and cache directories in ${g.pruned.length} idle gate checkouts`);
  const w = await pruneWorktreeCaches(fx, {
    threads, held, idleMinutes: tight ? TIGHT_WORKTREE_IDLE_MINUTES : WORKTREE_IDLE_MINUTES, deadline, clock,
  });
  if (w.error) lines.push(`note: worker worktree caches kept: ${w.error}`);
  if (w.pruned.length) lines.push(`removed ${w.removed} dependency and cache directories in ${w.pruned.length} worker worktrees whose threads stopped`);
  if (g.left + w.left) lines.push(`note: ${g.left + w.left} more checkouts to prune; the next run goes on`);
  return lines;
}
