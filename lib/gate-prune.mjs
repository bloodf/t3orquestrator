// Gate checkouts (.orq/gate/<n>) and preserved gates (.orq/preserved-gates/<n>) stay on disk while their artifact
// lifecycle says so (artifacts.mjs), each with its own dependency install. Once one has been idle long enough, its
// dependency and framework-cache directories go (salvage.mjs DISPOSABLE); source, receipts, logs and records stay.
// Never one a process works in or holds a file of, nor one .orq/config.json or a verification not yet finished names.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DISPOSABLE } from './salvage.mjs';
import { projectDir, projectConfigPath } from './paths.mjs';

export const GATE_IDLE_MINUTES = { gate: 30, preserved: 120 };
export const TIGHT_IDLE_MINUTES = { gate: 15, preserved: 30 }; // while a disk holds new work
const ACTIVE_VERIFICATION = ['queued', 'dispatching', 'running', 'pending', 'starting', 'admitted', 'preparing', 'gating'];
const MAX_DEPTH = 4; // a cache directory this deep under the allocation at most (monorepo packages)
const MAX_IDLE_DEPTH = 2;

// Every path a live process works in or holds open that lies under some .orq/, or null when that cannot be read in full.
export function heldOrqPaths({ platform = process.platform } = {}) {
  const orq = (p) => p.includes(`${path.sep}.orq${path.sep}`);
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
        try { const p = fs.readlinkSync(l); if (orq(p)) out.push(p); } catch { /* closed since the listing */ }
      }
    }
    return out;
  }
  const r = spawnSync('lsof', ['-w', '-n', '-P', '-Fn'], { encoding: 'utf8', timeout: 60_000, maxBuffer: 512 * 1024 * 1024 });
  if (r.error || ![0, 1].includes(r.status) || !r.stdout) return null;
  return r.stdout.split('\n').filter((l) => l.startsWith('n') && orq(l)).map((l) => l.slice(1));
}

// The newest mtime of `dir`, its entries and theirs (links not followed).
function newestShallow(dir, depth = 0) {
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || depth >= MAX_IDLE_DEPTH) return st.mtimeMs;
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return Infinity; } // unreadable: never idle
  return Math.max(st.mtimeMs, ...names.map((n) => {
    try { return newestShallow(path.join(dir, n), depth + 1); } catch { return st.mtimeMs; } // gone since the listing
  }));
}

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

// The cache directories under `dir`, depth 1..MAX_DEPTH, not descending into one (nor through a link).
function cacheDirs(dir, depth = 1) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return entries.flatMap((e) => {
    const p = path.join(dir, e.name);
    if (DISPOSABLE.has(e.name) && (e.isDirectory() || e.isSymbolicLink())) return [p]; // a link goes as a link
    return e.isDirectory() && depth < MAX_DEPTH ? cacheDirs(p, depth + 1) : [];
  });
}

/**
 * Drop the cache directories of every idle gate allocation of the project at `cwd`.
 * idle: minutes per kind ({gate, preserved}); held: heldOrqPaths, injected by tests; deadline: no new allocation is
 * started at or after it (by `clock`). -> { pruned: [allocation], removed: n dirs, left: n, error? }
 */
export function pruneGateCaches(cwd, {
  idle = GATE_IDLE_MINUTES, now = Date.now(), held = heldOrqPaths, deadline = Infinity, clock = Date.now,
} = {}) {
  const kinds = [['gate', path.join(projectDir(cwd), 'gate')], ['preserved', path.join(projectDir(cwd), 'preserved-gates')]];
  const allocations = kinds.flatMap(([kind, root]) => {
    let names = [];
    try { names = fs.readdirSync(root); } catch { return []; }
    return names.map((n) => ({ kind, dir: path.join(root, n), name: n }));
  });
  const out = { pruned: [], removed: 0, left: 0 };
  if (!allocations.length) return out;
  const holding = held();
  if (holding === null) return { ...out, error: 'the processes holding files under .orq/ could not be listed' };
  const real = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
  const busy = (dir) => [dir, real(dir)].some((d) => holding.some((h) => h === d || h.startsWith(`${d}${path.sep}`)));
  const naming = namingText(cwd);
  for (const a of allocations) {
    if (clock() >= deadline) { out.left += 1; continue; }
    try {
      if (!fs.lstatSync(a.dir).isDirectory()) continue; // a link or a file: never followed
      if (now - newestShallow(a.dir) < idle[a.kind] * 60_000) continue;
      if (busy(a.dir) || naming.includes(a.name)) continue;
      const caches = cacheDirs(a.dir);
      for (const c of caches) fs.rmSync(c, { recursive: true, force: true, maxRetries: 2 });
      if (caches.length) { out.pruned.push(a.dir); out.removed += caches.length; }
    } catch { /* gone or unreadable: the next run tries again */ }
  }
  return out;
}
