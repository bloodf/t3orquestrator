// Install once, hard-linked (npm): a checkout whose `checks.setup` is only npm installs (`npm ci` or `npm install`,
// joined by &&, with `cd <dir>` between) gets its node_modules as hard links into a store entry an earlier gate
// installed for the same inputs, instead of a fresh install. The store is per project, `.orq/deps/<key>/`, so it is on
// the same filesystem as the gate checkouts and worktrees; the key hashes every input of the install (the blob ids of
// the commit's package.json, package-lock.json, npm-shrinkwrap.json and .npmrc files, the setup command, NODE_ENV,
// node and npm versions, platform and arch). A copy costs directory entries, not file data.
// The store is never written through a checkout: publishing makes every stored file read-only (the checkout's copy is
// the same inode), so a step that rewrites a file in place fails instead of corrupting it; a file replaced (written
// anew, renamed over) only breaks its own link. Root ignores file modes, so as root the store is not used. pnpm keeps
// its own store (dep-cache.mjs clones there); bun links from the main checkout (share.mjs). Machine config
// `depCache false` turns this off too.
// The setup's own lifecycle scripts (preinstall .. postprepare of the package.json in each directory it installs in,
// e.g. `nuxt prepare`) write outside node_modules: on a hit they run again on their own (`npm run --ignore-scripts
// <name>`, which runs that one script). A commit where any other package.json has one is never stored.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { findModules } from './dep-cache.mjs';
import { matchesAny } from './glob.mjs';

export const KEEP = 4; // the newest entries kept even when no checkout links them
const FRESH_MS = 60 * 60_000; // an entry this young is never pruned: a checkout may be linking from it
const SAFE = '[\\w./@+-]+';
const CD = new RegExp(`^cd\\s+(${SAFE})$`);
const INSTALL = new RegExp(`^(?:[A-Z_][A-Z0-9_]*=${SAFE}\\s+)*npm(?:\\s+--prefix(?:=|\\s+)(${SAFE}))?\\s+(?:ci|clean-install|install|i)(?:\\s+--?[\\w-]+(?:=${SAFE})?)*$`);
const INPUTS = new Set(['package.json', 'package-lock.json', 'npm-shrinkwrap.json', '.npmrc']);
export const LIFECYCLE = ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare'];

// Is the setup command nothing but npm installs (joined by &&, with `cd <dir>` between)? Only then may it be skipped.
export function onlyNpmInstalls(setup) {
  if (typeof setup !== 'string') return false;
  const parts = setup.split('&&').map((p) => p.trim());
  return parts.some((p) => INSTALL.test(p)) && parts.every((p) => INSTALL.test(p) || CD.test(p));
}

// The directories (relative, posix, '.' for the root) the setup installs in, each with whether it ran scripts.
export function installDirs(setup) {
  let cwd = '.';
  const out = [];
  for (const part of setup.split('&&').map((p) => p.trim())) {
    const cd = CD.exec(part);
    if (cd) { cwd = path.posix.normalize(path.posix.join(cwd, cd[1])); continue; }
    const m = INSTALL.exec(part);
    out.push({ dir: path.posix.normalize(path.posix.join(cwd, m[1] ?? '.')), scripts: !/\s--ignore-scripts\b/.test(part) });
  }
  return out;
}

const isInput = (file) => INPUTS.has(path.posix.basename(file));
const shq = (s) => (/^[\w./@+-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);

// What a hit must run again, or why nothing may be stored. files: {path: text} of every package.json of the commit.
// -> {replay: command|null} | {blocked: why}
export function replayOf(setup, files) {
  const dirs = installDirs(setup);
  const roots = new Map(dirs.map((d) => [d.dir === '.' ? 'package.json' : `${d.dir}/package.json`, d]));
  const steps = [];
  for (const [file, text] of Object.entries(files)) {
    let pkg;
    try {
      pkg = JSON.parse(text);
    } catch {
      return { blocked: `${file} cannot be read` };
    }
    const scripts = LIFECYCLE.filter((k) => typeof pkg?.scripts?.[k] === 'string');
    if (scripts.length === 0) continue;
    const root = roots.get(file);
    if (!root) return { blocked: `${file} has a ${scripts[0]} script` };
    if (!root.scripts) continue;
    const cd = root.dir === '.' ? '' : `cd ${shq(root.dir)} && `;
    steps.push(...scripts.map((k) => `(${cd}npm run --ignore-scripts ${k})`));
  }
  return { replay: steps.length ? steps.join(' && ') : null };
}

// lsTree: `git ls-tree -r --full-tree <sha>` output. -> hex key
export function storeKey({
  lsTree, setup, nodeEnv = '', node, npm, platform = process.platform, arch = process.arch,
}) {
  const files = String(lsTree).split('\n').filter((l) => l && isInput(l.slice(l.indexOf('\t') + 1)));
  const h = createHash('sha256');
  for (const part of [`npm-v1\n${setup}\n${nodeEnv}\n${node}\n${npm}\n${platform}-${arch}\n`, ...files.map((l) => `${l}\n`)]) h.update(part);
  return h.digest('hex');
}

// The real key: the commit's install inputs from git, node and npm as the step's shell would find them.
// -> (dir) => {key, replay, inputs: [path]} | null (no store: setup runs as always)
export function realStoreKeyOf({
  git, repo, sha, setup, env = process.env, exec = execFileSync, log = () => {},
}) {
  return (dir) => {
    const version = (cmd) => String(exec(cmd, ['--version'], {
      cwd: dir, env, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'ignore'],
    })).trim();
    try {
      const lsTree = git.raw(repo, ['ls-tree', '-r', '--full-tree', sha]);
      const inputs = String(lsTree).split('\n').map((l) => l.slice(l.indexOf('\t') + 1)).filter((f) => f && isInput(f));
      const files = Object.fromEntries(inputs.filter((f) => path.posix.basename(f) === 'package.json').map((f) => [f, git.showFile(repo, sha, f)]));
      const r = replayOf(setup, files);
      if (r.blocked) {
        log(`install store not used: ${r.blocked}`);
        return null;
      }
      const key = storeKey({
        lsTree, setup, nodeEnv: env.NODE_ENV ?? '', node: version('node'), npm: version('npm'),
      });
      return { key, replay: r.replay, inputs };
    } catch {
      return null; // no npm, no node: no store
    }
  };
}

// A copy of src at dst (dst must not exist) whose files are hard links to src's; symlinks are copied as links.
// readOnly: src's files lose their write bits first (the store's files; the links share the mode).
export function linkTree(src, dst, { readOnly = false } = {}) {
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) {
    fs.symlinkSync(fs.readlinkSync(src), dst);
    return;
  }
  if (st.isDirectory()) {
    fs.mkdirSync(dst);
    for (const name of fs.readdirSync(src)) linkTree(path.join(src, name), path.join(dst, name), { readOnly });
    return;
  }
  if (!st.isFile()) throw new Error(`${src} is not a file, directory or symlink`);
  if (readOnly && (st.mode & 0o222)) fs.chmodSync(src, st.mode & 0o7555);
  fs.linkSync(src, dst);
}

const sameDevice = (a, b) => {
  try {
    return fs.statSync(a).dev === fs.statSync(b).dev;
  } catch {
    return false;
  }
};

// Whether any file under dir has another link: a checkout still uses the entry (deleting it would free nothing).
export function referenced(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (referenced(p)) return true;
    } else if (e.isFile() && fs.lstatSync(p).nlink > 1) return true;
  }
  return false;
}

/**
 * Garbage-collect the store at `root`: an entry goes when it is past the newest `keep`, idle (last used) over an hour
 * and no checkout links any of its files; a leftover temp directory over an hour old goes too. Never throws.
 * -> {removed: n, kept: n}
 */
export function pruneStore(root, { now = Date.now(), keep = KEEP } = {}) {
  let names;
  try {
    names = fs.readdirSync(root);
  } catch {
    return { removed: 0, kept: 0 };
  }
  const list = names.map((name) => {
    try {
      return { name, mtime: fs.statSync(path.join(root, name)).mtimeMs };
    } catch {
      return null;
    }
  }).filter(Boolean);
  const entries = list.filter((e) => !e.name.startsWith('.')).sort((a, b) => b.mtime - a.mtime);
  const idle = (e) => now - e.mtime > FRESH_MS;
  const gone = [
    ...entries.slice(keep).filter((e) => idle(e) && !referenced(path.join(root, e.name))),
    ...list.filter((e) => e.name.startsWith('.tmp-') && idle(e)),
  ];
  let removed = 0;
  for (const e of gone) {
    try {
      fs.rmSync(path.join(root, e.name), { recursive: true, force: true });
      if (!e.name.startsWith('.')) removed += 1;
    } catch { /* the next run tries again */ }
  }
  return { removed, kept: entries.length - removed };
}

/**
 * keyOf(dir) -> {key, replay} | null (realStoreKeyOf). link: linkTree. uid: process.getuid() (0: never used).
 * -> {key, replay, restore(dir), discard(), publish(dir)}: restore says whether the checkout got its node_modules from
 * the store (then `replay`, when set, is what setup must still run; discard() undoes the restore); none throws.
 */
export function createDepStore({
  root, keyOf, link = linkTree, uid = process.getuid?.(), now = Date.now, log = () => {},
}) {
  let found;
  let restored = []; // what the last restore placed: discard() takes it away again
  const usable = (dir) => {
    if (uid === 0) {
      log('install store not used: running as root, which a read-only file does not stop');
      return false;
    }
    fs.mkdirSync(root, { recursive: true });
    if (!sameDevice(root, dir)) return false; // a hard link cannot cross filesystems
    found ??= keyOf(dir) ?? null;
    return typeof found?.key === 'string' && /^[0-9a-f]{64}$/.test(found.key);
  };
  const tmpName = (tag) => `.tmp-${tag}-${process.pid}-${randomBytes(4).toString('hex')}`;
  return {
    get key() { return found?.key ?? null; },
    get replay() { return found?.replay ?? null; },
    restore(dir) {
      const placed = [];
      let tmp = null;
      try {
        if (!usable(dir)) return false;
        const entry = path.join(root, found.key);
        const manifest = JSON.parse(fs.readFileSync(path.join(entry, 'manifest.json'), 'utf8'));
        if (!Array.isArray(manifest.dirs) || manifest.dirs.length === 0) return false;
        for (const rel of manifest.dirs) {
          const dst = path.join(dir, rel);
          if (typeof rel !== 'string' || rel.split('/').includes('..') || fs.existsSync(dst)) throw new Error(`cannot place ${rel}`);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          // linked beside, then renamed in: an install that starts meanwhile never sees half a node_modules
          tmp = path.join(path.dirname(dst), tmpName(path.basename(dst)));
          link(path.join(entry, 'tree', rel), tmp);
          fs.renameSync(tmp, dst);
          tmp = null;
          placed.push(dst);
        }
        const t = new Date(now());
        fs.utimesSync(entry, t, t); // the newest entries are the ones kept
        restored = placed;
        return true;
      } catch (e) {
        if (e.code !== 'ENOENT') log(`install store not used: ${e.message}`);
        for (const p of [tmp, ...placed].filter(Boolean)) fs.rmSync(p, { recursive: true, force: true }); // setup installs from scratch
        return false;
      }
    },
    // the replayed scripts failed (one may write into a stored file): the checkout installs from scratch instead
    discard() {
      for (const p of restored) fs.rmSync(p, { recursive: true, force: true });
      restored = [];
    },
    publish(dir) {
      let tmp = null;
      try {
        if (!usable(dir)) return false;
        const entry = path.join(root, found.key);
        if (fs.existsSync(entry)) return false;
        const dirs = findModules(dir);
        if (dirs.length === 0) return false;
        tmp = path.join(root, tmpName(found.key.slice(0, 12)));
        for (const rel of dirs) {
          fs.mkdirSync(path.dirname(path.join(tmp, 'tree', rel)), { recursive: true });
          link(path.join(dir, rel), path.join(tmp, 'tree', rel), { readOnly: true });
        }
        fs.writeFileSync(path.join(tmp, 'manifest.json'), `${JSON.stringify({ dirs, at: now() })}\n`);
        fs.renameSync(tmp, entry); // another checkout that published the same key first wins: this rename fails
        tmp = null;
        pruneStore(root, { now: now() });
        return true;
      } catch (e) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(e.code)) log(`install store not written: ${e.message}`);
        return false;
      } finally {
        if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  };
}

export const storeLine = 'Dependencies: node_modules is hard-linked from orq\'s install store for this lockfile once your worktree exists (a few seconds). Its files are read-only and shared with other checkouts: do not install, delete or modify them; if you must change dependencies, report NEEDS_CONTEXT. Only if node_modules is still missing after a minute, install with the project\'s setup command.';

/**
 * A worker worktree on `commit`: the install store, when it holds that commit's install (an earlier gate published
 * it) and the unit cannot change dependencies (its paths cover no install input). Same rules as a gate: npm-only
 * setup, `depCache` not false. keyOf: realStoreKeyOf, injected by tests. -> createDepStore(...) | null; never throws.
 */
export function storeForCommit({
  cwd, git, commit, setup, unit = null, machine = {}, keyOf = null, uid,
}) {
  try {
    if (machine.depCache === false || !onlyNpmInstalls(setup) || unit?.share === false) return null;
    const root = path.join(cwd, '.orq', 'deps');
    if (!fs.readdirSync(root).some((n) => !n.startsWith('.'))) return null; // no entry yet: the next gate publishes one
    const found = (keyOf ?? realStoreKeyOf({
      git, repo: cwd, sha: commit, setup,
    }))(cwd);
    if (!found || !fs.existsSync(path.join(root, found.key, 'manifest.json'))) return null;
    if (unit && (found.inputs ?? []).some((f) => matchesAny(f, unit.paths ?? []))) return null;
    return createDepStore({ root, keyOf: () => found, ...(uid !== undefined ? { uid } : {}) });
  } catch {
    return null;
  }
}
