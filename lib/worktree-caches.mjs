// A worker worktree stays while its unit waits (gating, queued for a retry): the gate and any later turn need its
// commits. Its dependency install and framework build output do not: once every thread of it has stopped, nothing in
// it changed for a while and no process uses it, its git-ignored cache directories (salvage.mjs DISPOSABLE) go.
// Real directories only: a shared dependency link stays for the next turn. The worktree and its files stay.
import fs from 'node:fs';
import path from 'node:path';
import { readJson, readLines, writeJsonAtomic } from './store.mjs';
import { listLeases } from './leases.mjs';
import { ACTIVE } from './t3.mjs';
import { isGateWorktree } from './worktree-cleanup.mjs';
import {
  GATE_IDLE_MINUTES, TIGHT_IDLE_MINUTES, heldPaths, ignoredCaches, newestShallow, pruneGateCaches, underHeld,
} from './gate-prune.mjs';
import { pruneStore } from './dep-store.mjs';
import {
  depStoreDir, integrationDir, ledgerPath, leasesDir, projectDir,
} from './paths.mjs';

export const WORKTREE_IDLE_MINUTES = 30;
export const TIGHT_WORKTREE_IDLE_MINUTES = 15;

// Units whose worker worktree lost its caches: their next feedback turn is told to install first (effects.mjs).
export const cachePrunedPath = (cwd) => path.join(projectDir(cwd), 'cache-pruned.json');
export async function prunedUnits(cwd) {
  const v = await readJson(cachePrunedPath(cwd), null).catch(() => null);
  return Array.isArray(v?.units) ? v.units : [];
}
export async function setPrunedUnits(cwd, units) {
  await writeJsonAtomic(cachePrunedPath(cwd), { units: [...new Set(units)].sort() });
}

// Threads with a lease, and units with a start reservation (a feedback or launch being sent: the thread id comes later).
async function busyLeases(fx) {
  const leases = await listLeases(leasesDir(fx.env));
  return {
    threads: new Set(leases.map((l) => l.threadId).filter(Boolean)),
    units: new Set(leases.filter((l) => (l.reservation || l.startPending) && l.project === fx.cwd).map((l) => l.unit)),
  };
}

const realOf = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
const inside = (p, dirs) => dirs.some((d) => p === d || p.startsWith(`${d}${path.sep}`));

/**
 * Drop the ignored caches of every worker worktree of this project's running plan whose threads all stopped.
 * threads: T3's rows (null: unknown, nothing is touched); held: a function -> paths processes use, or null (default:
 * a listing of these worktrees). -> { pruned: [worktree], units: [unit], removed: n, left: n, error? }
 */
export async function pruneWorktreeCaches(fx, {
  threads, held, idleMinutes = WORKTREE_IDLE_MINUTES, now = fx.now(), deadline = Infinity, clock = Date.now,
}) {
  const out = { pruned: [], units: [], removed: 0, left: 0 };
  if (!Array.isArray(threads)) return out;
  const status = new Map(threads.map((t) => [t.id, t.status]));
  const byBranch = new Map(); // branch -> { unit, threads }
  for (const e of await readLines(ledgerPath(fx.cwd))) {
    if (e.type !== 'launched' || !e.branch) continue;
    const k = `refs/heads/${e.branch}`;
    byBranch.set(k, { unit: e.unit, threads: [...(byBranch.get(k)?.threads ?? []), e.threadId] });
  }
  const stopped = (b, busy) => !busy.units.has(b.unit)
    && b.threads.every((id) => status.has(id) && !ACTIVE.includes(status.get(id)) && !busy.threads.has(id));
  const integration = integrationDir(fx.cwd);
  const first = await busyLeases(fx);
  const found = fx.git.listWorktrees(fx.cwd).filter((w) => byBranch.has(w.branch) && !w.locked && w.path !== integration
    && !isGateWorktree(fx.cwd, w.path) && stopped(byBranch.get(w.branch), first));
  const roots = found.flatMap((w) => [w.path, realOf(w.path)]); // a process shows the real path
  let holding;
  for (const w of found) {
    if (clock() >= deadline) { out.left += 1; continue; }
    try {
      if (now - newestShallow(w.path) < idleMinutes * 60_000) continue;
      const caches = ignoredCaches(w.path);
      if (!caches.length) continue;
      holding ??= (held ?? (() => heldPaths((p) => inside(p, roots))))(); // once, when needed
      if (holding === null) return { ...out, error: 'the processes using worktrees could not be listed' };
      if (underHeld(holding, w.path)) continue;
      if (!stopped(byBranch.get(w.branch), await busyLeases(fx))) continue; // again, right before: a turn may be starting
      for (const c of caches) fs.rmSync(c, { recursive: true, force: true, maxRetries: 2 });
      out.pruned.push(w.path);
      out.units.push(byBranch.get(w.branch).unit);
      out.removed += caches.length;
    } catch { /* gone or unreadable: the next run tries again */ }
  }
  if (out.units.length) await setPrunedUnits(fx.cwd, [...await prunedUnits(fx.cwd), ...out.units]);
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
  // one process listing for both prunes, taken only when one of them needs it
  let listing;
  const orq = (p) => p.includes(`${path.sep}.orq${path.sep}`);
  const shared = held ?? (() => {
    if (listing === undefined) {
      const roots = fx.git.listWorktrees(fx.cwd).flatMap((w) => [w.path, realOf(w.path)]);
      listing = heldPaths((p) => orq(p) || inside(p, roots));
    }
    return listing;
  });
  held = shared;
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
  // after the checkouts: an install store entry whose last link went with them is freed now (dep-store.mjs)
  const s = pruneStore(depStoreDir(fx.cwd), { now: fx.now() });
  if (s.removed) lines.push(`removed ${s.removed} install store entries no checkout links (${s.kept} kept)`);
  return lines;
}
