// What orq leaves on disk, removed once nothing uses it: worktrees on orq/* branches of finished work of THIS project
// (their branches stay; only explicit force salvages recoverable changes under .orq/salvage/), gate checkouts no gate uses, and
// registrations of worktrees whose directory is gone. Only branches this project's ledgers, reviews or decisions
// name: another orq project in a linked worktree, or a person's own orq/* worktree, is never touched.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { reduce, unitOf } from './ledger.mjs';
import { listLeases, readGateLeases } from './leases.mjs';
import { withLock } from './lock.mjs';
import { ACTIVE } from './t3.mjs';
import { HARDEN } from './git.mjs';
import { lastSafeLine } from './gaterun.mjs';
import { gateLeftovers, removeGate } from './gate-leftovers.mjs';
import { archivedDirs, readPlanFiles } from './settle.mjs';
import { removeArgs, isGateWorktree } from './worktree-cleanup.mjs';
import { diskBytes, savePatch } from './salvage.mjs';
import {
  archiveRoot, cleanupLockPath, gateLeasesDir, integrationDir, leasesDir, projectDir, tmpRoot,
} from './paths.mjs';

export const ENDED = ['integrated', 'dropped'];
const LIVE = ['running', 'starting']; // a review or decision whose thread is (about to be) at work
const real = (p) => (fs.existsSync(p) ? fs.realpathSync(p) : p);

// branch -> { threads, live, dropped } for one plan's files; `current`: the running plan, whose open work is live.
function planBranches({ events, reviews, asks }, current) {
  const state = reduce(events);
  const id = state.plan.planId;
  const out = new Map();
  for (const e of events) {
    if (e.type !== 'launched' || !e.branch) continue;
    const s = unitOf(state, e.unit).state;
    const had = out.get(e.branch)?.threads ?? [];
    out.set(e.branch, { threads: [...had, e.threadId], live: current && !ENDED.includes(s), dropped: s === 'dropped' });
  }
  const side = (list, kind) => (Array.isArray(list) ? list : []).filter(Boolean).forEach((r) => {
    const k = { threads: r.threadId ? [r.threadId] : [], live: current && LIVE.includes(r.status), dropped: false };
    // a decision records its branch; before that was recorded, only one asked in a running plan had a known one
    if (kind === 'ask' && r.branch) out.set(r.branch, k);
    else if (id) out.set(`orq/${id}/${kind}-${r.n}`, k);
  });
  side(reviews?.reviews, 'review');
  side(asks?.asks, 'ask');
  return out;
}

// An archive whose files cannot be read is skipped with a note; its worktrees then count as unknown and stay.
async function archivedBranches(fx) {
  const notes = [];
  const maps = await Promise.all((await archivedDirs(archiveRoot(fx.cwd))).map(async (dir) => {
    try {
      return planBranches(await readPlanFiles(dir), false);
    } catch {
      notes.push(`note: skipped archive ${path.basename(dir)}: its files cannot be read`);
      return new Map();
    }
  }));
  return { maps, notes };
}

async function readFacts(fx, threads) {
  const current = await readPlanFiles(projectDir(fx.cwd));
  const { maps, notes } = await archivedBranches(fx);
  // a branch named by two plans' files counts as both
  const known = new Map();
  for (const [k, v] of [...maps, planBranches(current, true)].flatMap((m) => [...m])) {
    const had = known.get(k);
    known.set(k, had ? { threads: [...had.threads, ...v.threads], live: had.live || v.live, dropped: had.dropped || v.dropped } : v);
  }
  const busy = (threads ?? []).filter((t) => ACTIVE.includes(t.status));
  const leases = await listLeases(leasesDir(fx.env));
  // units a lease of this project names (abandoned ones included: their thread may still run), and a gate's
  const gates = await readGateLeases(gateLeasesDir(fx.env)).catch(() => null); // unreadable: every unit counts as leased
  return {
    state: reduce(current.events), events: current.events, known, notes,
    leased: new Set(leases.map((l) => l.threadId)),
    leasedUnits: gates === null ? null : new Set([...leases, ...gates].filter((l) => l.project === fx.cwd).map((l) => l.unit)),
    threads: threads && Object.fromEntries(threads.map((t) => [t.id, t])),
    busyAt: new Set(busy.flatMap((t) => [t.branch, t.worktreePath && real(t.worktreePath)]).filter(Boolean)), // known or not
  };
}

// The temp dirs of a unit's gates (`<unit>-<n>`) and workers (`<unit>-a<n>`) under .orq/tmp/. Best effort: a dir
// left behind is tried again on the next cleanup.
export function removeUnitTmp(cwd, unit) {
  const mine = new RegExp(`^${unit.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-a?\\d+$`);
  let names;
  try { names = fs.readdirSync(tmpRoot(cwd)); } catch { return; }
  for (const n of names.filter((x) => mine.test(x))) fs.rmSync(path.join(tmpRoot(cwd), n), { recursive: true, force: true, maxRetries: 2 });
}

const STALE_TMP_MS = 24 * 60 * 60_000;

// Ended units whose temp dirs can go: integrated ones, and dropped ones once T3 shows none of their threads at work;
// never while a lease (worker, abandoned or gate) names the unit. Then any gate temp dir (`<unit>-<n>`) a killed gate
// left: untouched for a day and no lease names its unit.
function endedTmp(fx, f, events) {
  if (f.leasedUnits === null) return;
  const threadsOf = (id) => events.filter((e) => e.type === 'launched' && e.unit === id).map((e) => e.threadId);
  for (const [id, u] of Object.entries(f.state.units)) {
    if (!ENDED.includes(u.state) || f.leasedUnits.has(id)) continue;
    if (u.state === 'dropped' && (f.threads === null || threadsOf(id).some((t) => ACTIVE.includes(f.threads[t]?.status)))) continue;
    try { removeUnitTmp(fx.cwd, id); } catch { /* the next cleanup tries again */ }
  }
  let names;
  try { names = fs.readdirSync(tmpRoot(fx.cwd)); } catch { return; }
  for (const n of names) {
    const unit = n.match(/^(.+)-\d+$/)?.[1];
    if (!unit || /-a\d+$/.test(n) || f.leasedUnits.has(unit)) continue;
    const dir = path.join(tmpRoot(fx.cwd), n);
    try {
      if (fx.now() - newestMtime(dir) < STALE_TMP_MS) continue;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
    } catch { /* the next cleanup tries again */ }
  }
}

// The newest mtime in a tree (links not followed): a dir is stale only when nothing in it changed.
function newestMtime(p) {
  const st = fs.lstatSync(p);
  if (!st.isDirectory()) return st.mtimeMs;
  return Math.max(st.mtimeMs, ...fs.readdirSync(p).map((n) => newestMtime(path.join(p, n))));
}

// null when the worktree can go, else why it stays.
function keepReason(w, f) {
  const known = f.known.get(w.branch);
  if (!known) return 'no ledger of this project names its branch'; // a launch being recorded, or not this project's
  if (w.locked) return 'locked';
  if (known.live) return 'in use';
  if (f.busyAt.has(w.branch) || f.busyAt.has(w.path)) return 'T3 shows a thread at work in it';
  if (known.threads.some((t) => f.leased.has(t))) return 'its thread holds a lease';
  const recorded = known.threads.map((t) => f.threads?.[t]?.worktreePath).filter(Boolean).map(real);
  if (recorded.length && !recorded.includes(w.path)) return 'it is not the worktree T3 recorded for its thread';
  // a dropped unit's thread is left running by `orq unit drop`: only T3 can tell it has stopped
  if (f.threads === null ? known.dropped : known.threads.some((t) => ACTIVE.includes(f.threads[t]?.status))) return 'its thread may still run';
  return null;
}

function candidates(fx, f) {
  const skip = new Set([fx.cwd, integrationDir(fx.cwd)].map(real));
  return fx.git.listWorktrees(fx.cwd)
    .filter((w) => w.branch?.startsWith('refs/heads/orq/') && !w.branch.endsWith('/integration') && !skip.has(w.path)
      && !isGateWorktree(fx.cwd, w.path))
    .map((w) => ({ ...w, branch: w.branch.slice('refs/heads/'.length) }))
    .filter((w) => keepReason(w, f) === null);
}

const prune = (cwd) => spawnSync('git', [...HARDEN, 'worktree', 'prune'], { cwd }); // registrations of missing paths

function removeWorktree(cwd, dir, force) {
  const args = force ? [...HARDEN, 'worktree', 'remove', '--force', '--end-of-options', dir] : removeArgs(dir);
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return r.status === 0 ? null : lastSafeLine(r.stderr || r.error?.message || `exit ${r.status}`);
}

// Explicit force salvages first. A failed removal keeps its patch even if the registration remains.
function removeOne(fx, w, { force, measure }) {
  const bytes = measure ? diskBytes(w.path) : 0;
  const saved = savePatch(fx.cwd, w, fx.now(), !force, force);
  if (saved.error) return saved;
  const error = removeWorktree(fx.cwd, w.path, force);
  // A registered worktree can already have lost files during a failed removal. Keep every recovery patch.
  return error ? { error } : {
    path: w.path, branch: w.branch, bytes, ...saved,
  };
}

// The dry run: what the run would remove and what it would keep for want of a safe patch. Changes nothing.
function preview(fx, found, gates, force, notes) {
  const checked = found.map((w) => ({ w, why: savePatch(fx.cwd, w, 0, true, force).error }));
  return {
    removed: checked.filter((c) => !c.why).map(({ w }) => ({ path: w.path, branch: w.branch, patch: null })),
    gates: gates.map((g) => ({ path: g })),
    kept: checked.filter((c) => c.why).map(({ w, why }) => ({ path: w.path, why })),
    freed: 0, left: 0, notes,
  };
}

async function clean(fx, {
  threads, force, dryRun, measure, budgetMs, clock,
}) {
  if (!dryRun) prune(fx.cwd);
  const f = await readFacts(fx, threads);
  const found = candidates(fx, f);
  if (dryRun) return preview(fx, found, gateLeftovers(fx.cwd, f.state), force, f.notes);
  endedTmp(fx, f, f.events);
  const deadline = clock() + budgetMs; // what is left goes on the next run
  const timeUp = () => clock() >= deadline;
  const results = [];
  let left = 0;
  for (const w of found) {
    if (timeUp()) left += 1;
    else results.push({ path: w.path, ...removeOne(fx, w, { force, measure }) });
  }
  for (const g of gateLeftovers(fx.cwd, f.state)) { // listed after the worktrees went; each is checked again before it goes
    if (timeUp()) left += 1;
    else results.push({ gate: true, path: g, ...(await removeGate(fx.cwd, g, measure)) });
  }
  prune(fx.cwd);
  const ok = results.filter((r) => !r.error);
  return {
    removed: ok.filter((r) => !r.gate),
    gates: ok.filter((r) => r.gate),
    kept: results.filter((r) => r.error).map((r) => ({ path: r.path, why: r.error })),
    freed: ok.reduce((n, r) => n + r.bytes, 0),
    left,
    notes: f.notes,
  };
}

/**
 * Remove every orq worktree of this project no live work uses, and gate leftovers. threads: T3's rows when known;
 * force: false runs a plain `git worktree remove` (no salvage; git keeps a dirty one); measure: false skips the sizes;
 * budgetMs: no new removal starts after it (by `clock`). One cleanup at a time.
 * -> { removed: [{path, branch, bytes, patch, skipped}], gates: [{path, bytes}], kept: [{path, why}], freed, left, notes }
 *  | { busy: true }
 */
export async function cleanAll(fx, {
  threads = null, force = false, dryRun = false, measure = true, budgetMs = Infinity, clock = Date.now,
} = {}) {
  try {
    return await withLock(cleanupLockPath(fx.cwd), () => clean(fx, {
      threads, force, dryRun, measure, budgetMs, clock,
    }), { timeoutMs: 0 });
  } catch (e) {
    if (String(e.message).startsWith('lock busy')) return { busy: true };
    throw e;
  }
}
