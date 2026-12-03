// The worktrees of an integrated unit's threads are no longer needed: its commits are merged and its branches stay.
// A long plan otherwise keeps every worktree (and each one's own dependency install) until `orq plan archive`.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { readLines } from './store.mjs';
import { listLeases } from './leases.mjs';
import { ledgerPath, leasesDir, projectDir } from './paths.mjs';
import { HARDEN } from './git.mjs';
import { ignoredBlocker } from './salvage.mjs';
import { readState } from './ledger.mjs';
import { lastSafeLine } from './gaterun.mjs';

// No --force: git refuses a worktree with modified or untracked files, or a locked one. It decides that with
// `git status`, which follows the repository's config: untracked files must count whatever that config says.
export const removeArgs = (dir) => [...HARDEN, '-c', 'status.showUntrackedFiles=all', 'worktree', 'remove', '--end-of-options', dir];

// Artifact namespace takes precedence over branch names in every worker selector.
export function isGateWorktree(cwd, dir) {
  const real = (p) => (fs.existsSync(p) ? fs.realpathSync(p) : p);
  const gate = path.join(projectDir(cwd), 'gate');
  const roots = [gate, real(gate)];
  return [dir, real(dir)].some((p) => roots.some((root) => p === root || p.startsWith(`${root}${path.sep}`)));
}

// Removable: no modified or untracked file, and every ignored path sits in a dependency or framework-cache directory
// (salvage.mjs). Any other ignored content (a .env, notes, build output) blocks removal; unknown status also refuses.
function disposable(dir) {
  const opts = { cwd: dir, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 };
  const r = spawnSync('git', [...HARDEN, 'status', '--porcelain=v1', '--untracked-files=all'], opts);
  if (r.status !== 0 || r.stdout.trim() !== '') return false;
  // an assume-unchanged or skip-worktree edit hides from status: any flag other than H blocks, as in salvage
  const flags = spawnSync('git', [...HARDEN, 'ls-files', '-v', '-z'], opts);
  if (flags.status !== 0 || flags.stdout.split('\0').some((f) => f && !f.startsWith('H '))) return false;
  const ig = spawnSync('git', [...HARDEN, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], opts);
  return ig.status === 0 && ignoredBlocker(ig.stdout, dir) === undefined;
}

// Deleting an install can take a while: git runs detached, so it neither holds up the poll nor is cut off half way.
function removeDetached(cwd, dir) {
  if (!disposable(dir)) return;
  spawn('git', removeArgs(dir), { cwd, detached: true, stdio: 'ignore' }).unref();
}

// Waited for, with no time limit: a removal cut off half way would leave a worktree git then refuses to remove.
function removeNow(cwd, dir) {
  if (!disposable(dir)) return { ok: false, error: 'uncommitted or ignored content requires preservation' };
  const r = spawnSync('git', removeArgs(dir), { cwd, encoding: 'utf8' });
  return r.status === 0 ? { ok: true } : { ok: false, error: lastSafeLine(r.stderr || r.error?.message || `git ended on ${r.signal ?? `exit ${r.status}`}`) };
}

// The worktrees of every launch of `units` in the running plan, except a thread that still holds a lease (one orq
// gave up on may still run there).
async function launchWorktrees(fx, units) {
  const held = new Set((await listLeases(leasesDir(fx.env))).map((l) => l.threadId));
  const launches = (await readLines(ledgerPath(fx.cwd))).filter((e) => e.type === 'launched' && units.has(e.unit) && e.branch && !held.has(e.threadId));
  const branches = new Set(launches.map((e) => `refs/heads/${e.branch}`));
  return fx.git.listWorktrees(fx.cwd).filter((w) => branches.has(w.branch) && !isGateWorktree(fx.cwd, w.path));
}

/**
 * Start removing the worktrees of every launch of `unit` in the running plan. Never --force and never a branch
 * delete: git refuses a worktree with modified or untracked files and it is kept; ignored content also blocks removal. Never
 * under a lock. Best effort: whatever stays is removed by `orq worktree prune` or `orq plan archive`.
 * -> how many removals were started.
 */
export async function removeUnitWorktrees(fx, unit) {
  try {
    const mine = await launchWorktrees(fx, new Set([unit]));
    const clean = mine.filter((w) => disposable(w.path));
    for (const w of clean) (fx.removeDetached ?? removeDetached)(fx.cwd, w.path);
    return clean.length;
  } catch {
    return 0;
  }
}

/**
 * `orq worktree prune`: the same removal for every integrated unit of the running plan, one worktree at a time and
 * waited for. For units an older orq integrated, and for a removal at integration that did not happen (a lease
 * still held then, a machine that went down). Same limits as above. Never under a lock.
 * -> { paths: found, removed: n, kept: [{ path, error }] }; with dryRun nothing is removed.
 */
export async function pruneIntegrated(fx, { dryRun = false } = {}) {
  const { units } = await readState(fx.cwd);
  const done = new Set(Object.keys(units).filter((id) => units[id].state === 'integrated'));
  const paths = (await launchWorktrees(fx, done)).map((w) => w.path);
  if (dryRun) return { paths, removed: 0, kept: [] };
  const results = paths.map((p) => ({ path: p, ...(disposable(p) ? (fx.removeNow ?? removeNow)(fx.cwd, p) : { ok: false, error: 'uncommitted or ignored content requires preservation' }) }));
  return { paths, removed: results.filter((r) => r.ok).length, kept: results.filter((r) => !r.ok).map((r) => ({ path: r.path, error: r.error })) };
}
