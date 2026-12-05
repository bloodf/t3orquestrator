// Gate checkouts (.orq/gate/<n>) and preserved gates (.orq/preserved-gates/<n>) stay on disk while their artifact
// lifecycle says so (artifacts.mjs), each with its own dependency install. Once one has been idle long enough, its
// dependency and framework-cache directories go (salvage.mjs DISPOSABLE); source, receipts, logs and records stay.
// Never one a process works in or holds a file of, one whose gate may run, nor one .orq/config.json or a verification
// not yet finished names.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DISPOSABLE } from './salvage.mjs';
import { HARDEN } from './git.mjs';
import { gateBusy } from './gate-leftovers.mjs';
import { reduce } from './ledger.mjs';
import { readLines } from './store.mjs';
import { ledgerPath, projectDir, projectConfigPath } from './paths.mjs';

export const GATE_IDLE_MINUTES = { gate: 30, preserved: 120 };
export const TIGHT_IDLE_MINUTES = { gate: 15, preserved: 30 }; // while a disk holds new work
const ACTIVE_VERIFICATION = ['queued', 'dispatching', 'running', 'pending', 'starting', 'admitted', 'preparing', 'gating'];
const MAX_DEPTH = 4; // a cache directory this deep under the allocation at most (monorepo packages)
const MAX_IDLE_DEPTH = 2;

// Every path a live process works in, holds open or maps (Linux; processes in other mount namespaces are not seen) for which `match` is true, or null when that cannot be read in full.
export function heldPaths(match = () => true, { platform = process.platform } = {}) {
  if (platform === 'linux') {
    const uid = process.getuid();
    const out = [];
    for (const name of fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
      const base = `/proc/${name}`;
      let links;
      try { links = [`${base}/cwd`, ...fs.readdirSync(`${base}/fd`).map((fd) => `${base}/fd/${fd}`)]; } catch (e) {
        if (e.code === 'ENOENT') continue; // exited
        try { if (fs.statSync(`${base}/fd`).uid !== uid) continue; } catch { continue; } // another user's, as processesUsing
        return null;
      }
      for (const l of links) {
        try { const p = fs.readlinkSync(l); if (match(p)) out.push(p); } catch { /* closed since the listing */ }
      }
      try { // a mapped file (a native module) whose fd is closed
        for (const line of fs.readFileSync(`${base}/maps`, 'utf8').split('\n')) {
          const p = line.slice(line.indexOf('/'));
          if (line.includes('/') && match(p)) out.push(p);
        }
      } catch { /* exited, or not ours */ }
    }
    return out;
  }
  const r = spawnSync('lsof', ['-w', '-n', '-P', '-Fn'], { encoding: 'utf8', timeout: 20_000, maxBuffer: 512 * 1024 * 1024 });
  if (r.error || ![0, 1].includes(r.status) || !r.stdout) return null;
  return r.stdout.split('\n').filter((l) => l.startsWith('n') && match(l.slice(1))).map((l) => l.slice(1));
}
export const heldOrqPaths = () => heldPaths((p) => p.includes(`${path.sep}.orq${path.sep}`));

// Whether a held path lies in `dir` (as written or by its real path).
export function underHeld(holding, dir) {
  let real = dir;
  try { real = fs.realpathSync(dir); } catch { /* gone */ }
  return [dir, real].some((d) => holding.some((h) => h === d || h.startsWith(`${d}${path.sep}`)));
}

// The newest mtime of `dir`, its entries and theirs (links not followed).
export function newestShallow(dir, depth = 0) {
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || depth >= MAX_IDLE_DEPTH) return st.mtimeMs;
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return Infinity; } // unreadable: never idle
  return Math.max(st.mtimeMs, ...names.map((n) => {
    try { return newestShallow(path.join(dir, n), depth + 1); } catch { return st.mtimeMs; } // gone since the listing
  }));
}

// Named as a whole JSON string or as a path segment (".../gate/<name>/..."), never as part of a longer word.
const named = (text, name) => text.includes(`"${name}"`) || text.includes(`/${name}"`) || text.includes(`/${name}/`);

// The text of .orq/config.json and of every verification request not known finished: an allocation named there stays.
function namingText(cwd) {
  const texts = [];
  try { texts.push(fs.readFileSync(projectConfigPath(cwd), 'utf8')); } catch { /* no config */ }
  const dir = path.join(projectDir(cwd), 'verifications');
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { /* none */ }
  for (const n of names) {
    let text;
    try { text = fs.readFileSync(path.join(dir, n), 'utf8'); } catch { continue; }
    let state;
    try { ({ state } = JSON.parse(text)); } catch { state = 'unreadable'; } // unreadable counts as active
    if (state === 'unreadable' || ACTIVE_VERIFICATION.includes(state)) texts.push(text);
  }
  return texts.join('\n');
}

// The cache directories git ignores in the checkout `dir` (as salvage judges them: a tracked or vendored one stays),
// depth 1..MAX_DEPTH, as absolute paths. links: a link with such a name counts too (it goes as a link, never its
// target). A checkout git cannot read has none.
export function ignoredCaches(dir, { links = false } = {}) {
  const r = spawnSync('git', [...HARDEN, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], {
    cwd: dir, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
  });
  if (r.status !== 0) return [];
  return r.stdout.split('\0').filter(Boolean).map((p) => p.replace(/\/$/, ''))
    .filter((p) => p.split('/').length <= MAX_DEPTH && DISPOSABLE.has(p.split('/').at(-1)))
    .map((p) => path.join(dir, p))
    .filter((p) => {
      try { const st = fs.lstatSync(p); return st.isDirectory() || (links && st.isSymbolicLink()); } catch { return false; }
    });
}

// Exact destructive maintenance must fail closed on unreadable ledger/config/verification evidence.
export function assertCachePruneIdle(repo, dir, now = Date.now()) {
  const name = path.basename(dir);
  const events = fs.readFileSync(ledgerPath(repo), 'utf8').split('\n').filter((s) => s.trim()).map((s) => JSON.parse(s));
  if (gateBusy(repo, reduce(events), name)) throw new Error('gate may still run');
  fs.readFileSync(projectConfigPath(repo), 'utf8');
  const requests = path.join(projectDir(repo), 'verifications');
  try {
    for (const n of fs.readdirSync(requests).filter((n) => n.endsWith('.json'))) JSON.parse(fs.readFileSync(path.join(requests, n), 'utf8'));
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (named(namingText(repo), name)) throw new Error('allocation is named by configuration or verification');
  if (now - newestShallow(dir) < GATE_IDLE_MINUTES.gate * 60000) throw new Error('allocation is not idle');
}

// Whether a gate of this allocation may run, on a fresh read of the ledger (an unreadable one: it may).
async function busyGate(cwd, kind, name) {
  if (kind !== 'gate') return false; // a preserved gate is moved out of .orq/gate/: no gate runs in it
  try { return gateBusy(cwd, reduce(await readLines(ledgerPath(cwd))), name); } catch { return true; }
}

/**
 * Drop the cache directories of every idle gate allocation of the project at `cwd`.
 * idle: minutes per kind ({gate, preserved}); held: heldOrqPaths, injected by tests, called only once an allocation
 * passed every other check; deadline: no new allocation is started at or after it (by `clock`).
 * -> { pruned: [allocation], removed: n dirs, left: n, error? }
 */
export async function pruneGateCaches(cwd, {
  idle = GATE_IDLE_MINUTES, now = Date.now(), held = heldOrqPaths, deadline = Infinity, clock = Date.now,
} = {}) {
  const kinds = [['gate', path.join(projectDir(cwd), 'gate')], ['preserved', path.join(projectDir(cwd), 'preserved-gates')]];
  const allocations = kinds.flatMap(([kind, root]) => {
    let names = [];
    try { names = fs.readdirSync(root); } catch { return []; }
    return names.map((n) => ({ kind, dir: path.join(root, n), name: n }));
  });
  const out = { pruned: [], removed: 0, left: 0 };
  const naming = allocations.length ? namingText(cwd) : '';
  const idleNow = (a) => fs.lstatSync(a.dir).isDirectory() && now - newestShallow(a.dir) >= idle[a.kind] * 60_000;
  let holding;
  for (const a of allocations) {
    if (clock() >= deadline) { out.left += 1; continue; }
    try {
      if (!idleNow(a) || named(naming, a.name) || await busyGate(cwd, a.kind, a.name)) continue; // a link is never followed
      const caches = ignoredCaches(a.dir, { links: true });
      if (!caches.length) continue;
      holding ??= held(); // the process listing is slow: only once an allocation needs it
      if (holding === null) return { ...out, error: 'the processes holding files under .orq/ could not be listed' };
      if (underHeld(holding, a.dir)) continue;
      if (!idleNow(a) || await busyGate(cwd, a.kind, a.name)) continue; // again, right before: a gate may have started since
      for (const c of caches) fs.rmSync(c, { recursive: true, force: true, maxRetries: 2 });
      out.pruned.push(a.dir);
      out.removed += caches.length;
    } catch { /* gone or unreadable: the next run tries again */ }
  }
  return out;
}
