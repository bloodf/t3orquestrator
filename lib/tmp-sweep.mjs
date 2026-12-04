// The tmp sweep (`orq maint tmp-sweep`, run by maint/disk-clean.sh): top-level entries of the system temp dirs that
// worker and gate runs leaked there (pnpm installs, fixtures, evidence dirs). One goes only when it is owned by this
// user, its mtime is over 3 hours old, no live process references it (a working directory, an open file, a command
// line argument) and it is not on the keep list (session sockets, `orq maint keep`). Symlinks are never followed and
// nothing on another filesystem is touched; a permission error only counts.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const SWEEP_AGE_MS = 3 * 60 * 60_000;
// session and runtime dirs: the X server, systemd, tmux, ssh agents, snaps, fonts, Claude Code's own scratch, macOS,
// T3's spawn proxy (effect-proxy-*: removing its socket stops T3 from spawning git), tsx, Node and V8 compile caches,
// Chrome, VS Code and T3
export const KEEP_NAMES = [/^\.X/, /^\.ICE/, /^systemd-/, /^tmux-/, /^ssh-/, /^snap/, /^\.font/, /^claude-/, /^com\.apple\./, /^launchd/,
  /^effect-proxy-/, /^tsx-/, /^node-compile-cache/, /^v8-compile-cache/, /^\.com\.google/, /^vscode-/, /^t3/];
const TMPFS_MAGIC = 0x01021994;
const DENIED = ['EACCES', 'EPERM', 'EROFS', 'EBUSY'];

const fsDeps = {
  lstat: (p) => fs.lstatSync(p), readdir: (p) => fs.readdirSync(p), realpath: (p) => fs.realpathSync(p),
  unlink: (p) => fs.unlinkSync(p), rmdir: (p) => fs.rmdirSync(p), readlink: (p) => fs.readlinkSync(p), readFile: (p) => fs.readFileSync(p, 'utf8'),
};

// What live processes reference: {paths, cmdlines}. Linux reads /proc (cwd, fd targets, cmdline); macOS runs
// `lsof -Fn` and `ps` once each. Throws when nothing can be learned: the caller then deletes nothing.
export function liveReferences({ platform = process.platform, exec = spawnSync, ...over } = {}) {
  const d = { ...fsDeps, ...over };
  const paths = [];
  const cmdlines = [];
  if (platform === 'linux') {
    // bound unix sockets by path (a listening socket shows in fd/ only as socket:[inode]): the path is the last column
    for (const line of d.readFile('/proc/net/unix').split('\n').slice(1)) {
      const p = line.trim().split(/\s+/)[7];
      if (p) paths.push(p);
    }
    const pids = d.readdir('/proc').filter((n) => /^\d+$/.test(n));
    for (const pid of pids) {
      const at = `/proc/${pid}`;
      const read = (fn) => { try { return fn(); } catch { return null; } }; // a process may exit mid-scan, or be another user's
      paths.push(read(() => d.readlink(`${at}/cwd`)));
      for (const fd of read(() => d.readdir(`${at}/fd`)) ?? []) paths.push(read(() => d.readlink(`${at}/fd/${fd}`)));
      const cmd = read(() => d.readFile(`${at}/cmdline`));
      if (cmd) cmdlines.push(cmd.split('\0').join(' '));
    }
  } else {
    const run = (cmd, args) => exec(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    const lsof = run('lsof', ['-n', '-Fn']);
    // lsof exits 1 when some files could not be read: its output still counts, but none at all is no census
    if (lsof.error || !lsof.stdout) throw new Error(`lsof failed: ${lsof.error?.message ?? String(lsof.stderr).split('\n')[0]}`);
    for (const line of lsof.stdout.split('\n')) if (line.startsWith('n/')) paths.push(line.slice(1));
    const ps = run('ps', ['-axww', '-o', 'args=']);
    if (ps.error || ps.status !== 0) throw new Error(`ps failed: ${ps.error?.message ?? String(ps.stderr).split('\n')[0]}`);
    cmdlines.push(...ps.stdout.split('\n').filter(Boolean));
  }
  return { paths: paths.filter((p) => typeof p === 'string' && p.startsWith('/')).map((p) => p.replace(/ \(deleted\)$/, '')), cmdlines };
}

const within = (p, dir) => p === dir || p.startsWith(`${dir}/`);
// the path appears in a command line as a whole path or a path's start: /tmp/x, /tmp/x/f, "/tmp/x", --dir=/tmp/x
const inCommand = (line, p) => {
  for (let i = line.indexOf(p); i !== -1; i = line.indexOf(p, i + 1)) {
    if (/^(?:$|[/\s'"=:,])/.test(line.slice(i + p.length, i + p.length + 1))) return true;
  }
  return false;
};

// A socket, FIFO or device anywhere in the tree (links not followed, one filesystem): something live may use it.
function holdsSpecial(p, dev, d) {
  let st;
  try { st = d.lstat(p); } catch { return false; }
  if (st.isSocket() || st.isFIFO() || st.isCharacterDevice() || st.isBlockDevice()) return true;
  if (!st.isDirectory() || st.dev !== dev) return false;
  let names;
  try { names = d.readdir(p); } catch { return true; } // unreadable: cannot prove it holds none
  return names.some((n) => holdsSpecial(path.join(p, n), dev, d));
}

// Remove a tree without following links or leaving the filesystem `dev`. Permission errors are counted, not thrown.
function removeTree(p, dev, d, tally) {
  let st;
  try { st = d.lstat(p); } catch (e) { if (e.code !== 'ENOENT') tally.denied += 1; return; }
  if (st.dev !== dev) { tally.otherFs += 1; return; }
  try {
    if (st.isDirectory()) {
      for (const n of d.readdir(p)) removeTree(path.join(p, n), dev, d, tally);
      d.rmdir(p);
    } else d.unlink(p);
  } catch (e) {
    if (DENIED.includes(e.code) || e.code === 'ENOTEMPTY') tally.denied += 1;
    else if (e.code !== 'ENOENT') throw e;
  }
}

/**
 * roots: temp dirs to sweep (only their top-level entries); keep: absolute paths never removed, nor anything holding
 * or under one; refs: liveReferences(). -> {removed: [path], denied, otherFs}
 */
export function sweepTmp({
  roots, uid, now, keep = [], refs, ageMs = SWEEP_AGE_MS, dryRun = false, ...over
}) {
  const d = { ...fsDeps, ...over };
  const tally = { removed: [], denied: 0, otherFs: 0 };
  const seen = new Set();
  for (const root of roots) {
    let real;
    let rootStat;
    try {
      real = d.realpath(root);
      rootStat = d.lstat(real);
    } catch { continue; }
    if (seen.has(real) || !rootStat.isDirectory()) continue;
    seen.add(real);
    let names;
    try { names = d.readdir(real); } catch { tally.denied += 1; continue; }
    for (const name of names) {
      if (KEEP_NAMES.some((re) => re.test(name))) continue;
      const p = path.join(real, name);
      let st;
      try { st = d.lstat(p); } catch (e) { if (e.code !== 'ENOENT') tally.denied += 1; continue; }
      if (st.uid !== uid || st.dev !== rootStat.dev || now - st.mtimeMs < ageMs) continue;
      const forms = [...new Set([p, path.join(root, name)])];
      if (forms.some((f) => keep.some((k) => within(k, f) || within(f, k)))) continue;
      if (forms.some((f) => refs.paths.some((r) => within(r, f)) || refs.cmdlines.some((c) => inCommand(c, f)))) continue;
      if (holdsSpecial(p, rootStat.dev, d)) continue;
      if (!dryRun) {
        const before = tally.denied + tally.otherFs;
        removeTree(p, rootStat.dev, d, tally);
        if (tally.denied + tally.otherFs > before) continue; // partly removed: what is left goes on the next sweep
      }
      tally.removed.push(p);
    }
  }
  return tally;
}

// /tmp is a tmpfs with at least `pct` percent of its inodes in use: the storage trigger runs a cleanup then too.
export function tmpfsInodesHigh({ statfs = (p) => fs.statfsSync(p), pct = 80 } = {}) {
  try {
    const s = statfs('/tmp');
    return s.type === TMPFS_MAGIC && s.files > 0 && (100 * (s.files - s.ffree)) / s.files >= pct;
  } catch {
    return false;
  }
}
