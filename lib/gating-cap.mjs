// A unit waiting in `gating` keeps its author worktree (its commits, often its own node_modules and build output)
// until its gate takes it. When gates run one at a time under load, such units pile up and fill the disk. Machine
// config `gatingCap`: over this many of them, over every orq project on the machine, no new author starts until gates
// drain (feedback, gates and integration go on). Unset: one per GATING_UNIT_BYTES of free disk under the project, at
// least MIN_GATING_CAP: as the pile fills the disk the cap falls with it.
import fs from 'node:fs';
import { readState } from './ledger.mjs';

export const GATING_UNIT_BYTES = 4 * 2 ** 30;
export const MIN_GATING_CAP = 4;
export const defaultGatingCap = (freeBytes) => Math.max(MIN_GATING_CAP, Math.floor((Number(freeBytes) || 0) / GATING_UNIT_BYTES));

// The units of `state` in gating whose branch still has a worktree on disk. worktrees: git.listWorktrees.
export function retainedGating(state, worktrees) {
  const branches = new Set(worktrees.filter((w) => w.branch && fs.existsSync(w.path)).map((w) => w.branch.replace(/^refs\/heads\//, '')));
  return Object.entries(state.units).filter(([, u]) => u.state === 'gating' && u.branch && branches.has(u.branch)).map(([id]) => id);
}

// -> {count, cap, reason: string|null}. projects: every orq project on the machine (this one included); one that cannot
// be read (archiving, no git) counts nothing. statfs: fs.statfsSync, injected by tests.
export async function gatingHold({
  projects, git, cwd, cap = null, statfs = fs.statfsSync,
}) {
  let count = 0;
  for (const p of new Set(projects)) {
    try {
      count += retainedGating(await readState(p), git.listWorktrees(p)).length;
    } catch { /* unreadable: not counted */ }
  }
  let limit = cap;
  if (limit == null) {
    try {
      const s = statfs(cwd);
      limit = defaultGatingCap(s.bavail * s.bsize);
    } catch {
      limit = MIN_GATING_CAP;
    }
  }
  const reason = count >= limit ? `${count} units wait in gating with their author worktrees (gatingCap ${limit}${cap == null ? ', from free disk' : ''}); no new author starts until gates drain` : null;
  return { count, cap: limit, reason };
}
