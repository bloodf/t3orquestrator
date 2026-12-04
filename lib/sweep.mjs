// When and how the cleanup of cleanup.mjs runs: the sweep inside `orq wait`, T3's view of the threads it needs, and the
// lines `orq worktree prune --force` and `orq plan archive` print.
import { createT3 } from './t3.mjs';
import { loadProjectConfig } from './config.mjs';
import { readJson, readLines, writeJsonAtomic } from './store.mjs';
import { lastSafeLine } from './gaterun.mjs';
import { formatBytes } from './salvage.mjs';
import { cleanAll, ENDED } from './cleanup.mjs';
import { cleanupPath, ledgerPath, projectConfigPath } from './paths.mjs';

export const SWEEP_MINUTES = 10;
export const SWEEP_BUDGET_MS = 60_000; // per poll: `orq wait` must return within its own time; the rest goes on the next poll
export const PUMP_SWEEP_BUDGET_MS = 20_000; // per project in `orq pump`, which the watchdog runs every minute
const TIGHT_SWEEP_MS = 60_000; // while a disk holds new work: a sweep at most every minute

// T3's rows for this project's threads, so a dropped unit's worktree goes once its thread stopped; null when unknown.
// An empty list while the ledger records launches is unknown too: a job started without this machine's T3CODE_HOME
// can reach another T3 server, which knows none of these threads.
export async function t3Threads(ctx) {
  try {
    const config = await loadProjectConfig(projectConfigPath(ctx.cwd));
    if (!config.t3) return null;
    const rows = createT3({ bin: config.t3.bin, exec: ctx.deps.exec }).listThreads({ project: ctx.cwd });
    if (rows.length === 0 && (await readLines(ledgerPath(ctx.cwd))).some((e) => e.type === 'launched')) return null;
    return rows;
  } catch {
    return null;
  }
}

export function cleanupLines(r) {
  if (r.busy) return ['note: another cleanup is running; it removes what is left'];
  const [n, g] = [r.removed.length, r.gates.length];
  const skipped = (w) => (w.skipped ? ` (${w.skipped} new files over 256 KiB not saved, named in it)` : '');
  return [
    ...(n || g ? [`removed ${n} worker worktrees${g ? ` and ${g} gate checkouts` : ''}, freed ${formatBytes(r.freed)}`] : []),
    ...r.removed.filter((w) => w.patch).map((w) => `saved uncommitted work of ${w.branch} to ${w.patch}${skipped(w)}`),
    ...r.kept.map((k) => `note: kept worktree ${k.path}: ${k.why}`),
    ...(r.left ? [`note: ${r.left} more to remove; run it again`] : []),
    ...(r.notes ?? []),
  ];
}

// From every poll (`orq wait` and `orq pump`): a cleanup in the poll where a unit ended or a head shipped, otherwise at
// most every SWEEP_MINUTES (every minute while `tight`: a disk holds new work), and on the next poll while a backlog
// is left. It runs inside the poll, at most `budgetMs` of removals each.
export async function sweepIfDue(fx, state, threads = null, { tight = false, budgetMs = SWEEP_BUDGET_MS } = {}) {
  const ended = Object.values(state.units).filter((u) => ENDED.includes(u.state)).length + (state.plan.ships ?? 0);
  const last = await readJson(cleanupPath(fx.cwd), null);
  if (last?.ended === ended && fx.now() - last.at < (tight ? TIGHT_SWEEP_MS : SWEEP_MINUTES * 60_000)) return null;
  await writeJsonAtomic(cleanupPath(fx.cwd), { at: fx.now(), ended });
  const r = await cleanAll(fx, {
    threads, measure: false, budgetMs, clock: fx.clock ?? Date.now, // sizes: only prune --force and archive print them
  });
  if (r.left) await writeJsonAtomic(cleanupPath(fx.cwd), { at: fx.now(), ended: null }); // due again on the next poll
  return r;
}

// Never fails a poll. What a sweep saved, and what it keeps for want of a safe patch, are one note each.
export async function sweepNotes(fx, state, threads, opts = {}) {
  try {
    const r = await sweepIfDue(fx, state, threads, opts);
    const saved = r?.removed?.filter((w) => w.patch).length;
    const kept = r?.kept?.length;
    return [
      ...(saved ? [`note: cleanup saved the uncommitted work of ${saved} removed worktrees under .orq/salvage/`] : []),
      ...(kept ? [`note: cleanup kept ${kept} finished worktrees it could not empty safely; run "orq worktree prune --force" to see why`] : []),
      ...(r?.notes ?? []),
    ];
  } catch (e) {
    return [`note: worktree cleanup failed: ${lastSafeLine(e.message)}`];
  }
}
