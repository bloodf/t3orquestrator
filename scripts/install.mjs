#!/usr/bin/env node
// Install orq from this source checkout: node scripts/install.mjs [--prefix <dir>]
//
// 1. The kit: a git repository at $T3ORQ_HOME/kit (default ~/.t3orq/kit) holding this checkout's HEAD commit, detached,
//    fetched without tags from the local checkout only, with origin set to this checkout's origin so `orq update` works.
//    Git may not use any network transport. An existing kit is never changed (`orq update` moves it); anything else at
//    that path is refused.
// 2. The shim: <prefix>/bin/orq (orq.cmd on Windows), default prefix ~/.local. It runs `node <kit>/bin/orq.mjs`, so the
//    kit's ESM files and playbook are used in place. Only a shim identical to the one this script writes is accepted.
// Everything is checked before anything is written, then checked again under locks on the kit and the shim, so two
// installs never interleave. A failure after the kit was published removes that fresh kit only while it is unchanged.
// It never uses sudo, edits shell config, schedules maintenance or reaches the network.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { homeDir } from '../lib/paths.mjs';
import { HARDEN } from '../lib/git.mjs';
import { withLock } from '../lib/lock.mjs';

const SOURCE = fileURLToPath(new URL('..', import.meta.url));
const WINDOWS = process.platform === 'win32';
const MARKER = 'orq shim written by t3orquestrator scripts/install.mjs';
// local transports only: a fetch from a source whose remotes point elsewhere still cannot reach anything
const LOCAL_ONLY = ['-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always'];
// No GIT_* from the caller: GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE and the like would point git somewhere else.
const GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
const LOCK_MS = 300_000; // a waiting install outlasts another one's local fetch
const USAGE = 'usage: node scripts/install.mjs [--prefix <absolute dir>]   (default prefix: ~/.local)';

class Fail extends Error {
  constructor(message, code = 1) { super(message); this.code = code; }
}

function git(cwd, args) {
  const r = spawnSync('git', [...HARDEN, ...LOCAL_ONLY, ...args], { cwd, encoding: 'utf8', env: GIT_ENV });
  if (r.error) throw new Fail(`git is required: ${r.error.message}`);
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

function gitOrFail(cwd, args, what) {
  const r = git(cwd, args);
  if (!r.ok) throw new Fail(`${what}: ${r.err.split('\n').at(-1) || 'git failed'}`);
  return r.out;
}

const realpath = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

// An orq checkout: the top of a git work tree with a HEAD commit, the CLI and the playbook.
function isOrqCheckout(dir) {
  try {
    if (JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name !== 't3orquestrator') return false;
  } catch { return false; }
  if (!isFile(path.join(dir, 'bin', 'orq.mjs')) || !isFile(path.join(dir, 'playbook', 'ORCHESTRATOR.md'))) return false;
  const top = git(dir, ['rev-parse', '--show-toplevel']);
  return top.ok && realpath(top.out) === realpath(dir) && git(dir, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']).ok;
}

function options(argv, env) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: { prefix: { type: 'string' }, help: { type: 'boolean', short: 'h' } } }));
  } catch (e) { throw new Fail(`${e.message}\n${USAGE}`, 2); }
  if (values.help) return { help: true };
  const prefix = values.prefix ?? path.join(os.homedir(), '.local');
  if (!path.isAbsolute(prefix)) throw new Fail(`--prefix must be an absolute path\n${USAGE}`, 2);
  let kit;
  try { kit = path.join(homeDir(env), 'kit'); } catch (e) { throw new Fail(e.message, 2); }
  // both paths end up inside the launcher text
  for (const p of [prefix, kit]) if (/[\0\r\n]/.test(p)) throw new Fail(`${JSON.stringify(p)} contains a NUL or line break; not supported`, 2);
  return { kit, bin: path.join(path.resolve(prefix), 'bin') };
}

// For a path that does not exist yet: its nearest existing ancestor must be a directory.
function checkAncestors(p) {
  for (let d = path.dirname(p); ; d = path.dirname(d)) {
    let st;
    try { st = fs.statSync(d); } catch (e) {
      if ((e.code === 'ENOENT' || e.code === 'ENOTDIR') && path.dirname(d) !== d) continue;
      throw e;
    }
    if (!st.isDirectory()) throw new Fail(`${d} is not a directory; cannot create ${p}`);
    return;
  }
}

function lstatOrNull(p) {
  try { return fs.lstatSync(p); } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
    checkAncestors(p);
    return null;
  }
}

// absent | empty | kit (an orq checkout, possibly through a symlink) | self (this checkout); anything else is refused
function kitState(kit) {
  const st = lstatOrNull(kit);
  if (!st) return 'absent';
  if (st.isSymbolicLink() && !realpath(kit)) throw new Fail(`${kit} is a broken symlink; remove it or point it at a kit`);
  if (realpath(kit) === realpath(SOURCE)) return 'self';
  if (!fs.statSync(kit).isDirectory()) throw new Fail(`${kit} exists and is not an orq kit; not touching it`);
  if (isOrqCheckout(kit)) return 'kit';
  if (!st.isSymbolicLink() && fs.readdirSync(kit).length === 0) return 'empty';
  throw new Fail(`${kit} exists and is not an orq kit; not touching it`);
}

function shimText(kit) {
  const entry = path.join(kit, 'bin', 'orq.mjs');
  if (WINDOWS) return `@echo off\r\nrem ${MARKER}\r\nnode "${entry.replaceAll('%', '%%')}" %*\r\n`;
  return `#!/bin/sh\n# ${MARKER}\nexec node '${entry.replaceAll("'", "'\\''")}' "$@"\n`;
}

// Existing launchers must match byte for byte. A marker alone never authorizes overwriting local edits.
// A file of another size is refused unread.
function shimState(shim, text) {
  const st = lstatOrNull(shim);
  if (!st) return 'absent';
  const same = st.isFile() && st.size === Buffer.byteLength(text) && fs.readFileSync(shim, 'utf8') === text;
  if (!same) throw new Fail(`${shim} exists and was not written by this installer or has been modified; not touching it`);
  return 'same';
}

// git treats `scheme://…` and scp-like `host:path` as remote URLs; anything else is a path, relative to the source.
function originFor(source) {
  const r = git(source, ['remote', 'get-url', 'origin']);
  if (!r.ok || !r.out) return source;
  const url = r.out;
  const remote = /^[a-z][a-z0-9+.-]*:\/\//i.test(url) || (/^[^/\\]+:/.test(url) && !/^[a-z]:[\\/]/i.test(url));
  return remote || path.isAbsolute(url) ? url : path.resolve(source, url);
}

// Builds the kit in a private temp dir beside it, then publishes it with one rename. A pre-existing empty directory
// is moved aside, not deleted, so a rollback can put the very same directory back.
// -> { tmp, aside } for rollback; the caller removes tmp.
function publishKit(kit, sha, tmp) {
  const into = path.join(tmp, 'kit');
  gitOrFail(tmp, ['init', '--quiet', '--template=', '--', into], 'git init failed');
  gitOrFail(into, ['fetch', '--quiet', '--no-tags', '--', SOURCE, 'HEAD'], 'fetch of the source commit failed');
  if (gitOrFail(into, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}'], 'fetch of the source commit failed') !== sha) {
    throw new Fail('the source checkout moved while installing; run the installer again');
  }
  gitOrFail(into, ['checkout', '--quiet', '--detach', '--end-of-options', sha], 'checkout failed');
  gitOrFail(into, ['remote', 'add', '--', 'origin', originFor(SOURCE)], 'setting origin failed');
  let aside = null;
  if (fs.existsSync(kit)) { aside = path.join(tmp, 'empty'); fs.renameSync(kit, aside); } // kitState proved it empty
  try { fs.renameSync(into, kit); } catch (e) {
    if (aside) fs.renameSync(aside, kit);
    throw e;
  }
  return aside;
}

// Undo publishKit, but only while the kit is still exactly what this run published.
function rollbackKit(kit, sha, ino, tmp, aside) {
  const st = lstatOrNull(kit);
  const unchanged = st && st.isDirectory() && st.ino === ino && git(kit, ['rev-parse', 'HEAD']).out === sha
    && git(kit, ['status', '--porcelain', '--untracked-files=all']).out === '';
  if (!unchanged) return false;
  fs.renameSync(kit, path.join(tmp, 'rolled-back'));
  if (aside) fs.renameSync(aside, kit);
  return true;
}

function writeShim(shim, text) {
  fs.mkdirSync(path.dirname(shim), { recursive: true });
  const tmp = `${shim}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  let owned = false; // a name clash ('wx') means the file belongs to someone else: never remove it
  try {
    const fd = fs.openSync(tmp, 'wx', 0o755);
    owned = true;
    try { fs.writeFileSync(fd, text); } finally { fs.closeSync(fd); }
    fs.linkSync(tmp, shim); // Refuse a file created since preflight instead of replacing it.
  } finally {
    if (owned) fs.rmSync(tmp, { force: true });
  }
}

function onPath(dir, env) {
  const key = (p) => { const r = realpath(p) ?? path.resolve(p); return WINDOWS ? r.toLowerCase() : r; };
  const want = key(dir);
  return (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean).some((p) => key(p) === want);
}

function pathHint(bin) {
  if (WINDOWS) return `note: ${bin} is not on your PATH. Add it to your user Path environment variable (Settings > System > About > Advanced system settings > Environment Variables).`;
  return `note: ${bin} is not on your PATH. Add it in your shell's config, for example:\n  export PATH='${bin.replaceAll("'", "'\\''")}':"$PATH"`;
}

function reportExisting(state, kit, sha, out) {
  if (state === 'self') {
    out(`kit at ${kit} is this source checkout; left as it is. Edits here are live for every orq run.`);
    return;
  }
  const head = git(kit, ['rev-parse', 'HEAD']).out;
  if (head === sha) out(`kit already installed at ${kit} (${sha.slice(0, 12)}); left as it is`);
  else {
    out(`kit already installed at ${kit} (${head.slice(0, 12) || 'unknown'}); it differs from this checkout's ${sha.slice(0, 12)} and was not changed.`);
    out(`  to move it: orq update --to ${sha}   (works only once that commit is available from the kit's origin)`);
  }
  if (git(kit, ['status', '--porcelain']).out !== '') out('note: the kit has local changes; they were not touched');
}

// Runs under the kit and shim locks: everything is checked again, since another install may have finished meanwhile.
function installLocked({ kit, shim, text, sha, out, deps }) {
  const state = kitState(kit);
  const shimNow = shimState(shim, text);
  let fresh = null;
  if (state === 'absent' || state === 'empty') {
    if (git(SOURCE, ['status', '--porcelain']).out !== '') out(`note: the source checkout has uncommitted changes; only commit ${sha.slice(0, 12)} is installed`);
    const tmp = fs.mkdtempSync(path.join(path.dirname(kit), '.kit-install-'));
    try {
      const aside = publishKit(kit, sha, tmp);
      fresh = { tmp, aside, ino: fs.lstatSync(kit).ino };
    } catch (e) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw e;
    }
    out(`kit installed at ${kit} (${sha.slice(0, 12)})`);
  } else reportExisting(state, kit, sha, out);

  try {
    if (shimNow === 'same') out(`shim already installed at ${shim}`);
    else {
      try { (deps.writeShim ?? writeShim)(shim, text); } catch (e) {
        if (!fresh) throw new Fail(`could not write ${shim}: ${e.message}`);
        if (rollbackKit(kit, sha, fresh.ino, fresh.tmp, fresh.aside)) throw new Fail(`could not write ${shim}: ${e.message}; the new kit was rolled back`);
        throw new Fail(`could not write ${shim}: ${e.message}; the new kit at ${kit} changed since it was installed and was left in place`);
      }
      out(`shim installed at ${shim}`);
    }
  } finally {
    if (fresh) fs.rmSync(fresh.tmp, { recursive: true, force: true });
  }
}

// deps: { out, env, writeShim } — env and writeShim exist for tests.
export async function install(argv, deps = {}) {
  const out = deps.out ?? ((s) => process.stdout.write(`${s}\n`));
  const env = deps.env ?? process.env;
  const [major] = process.versions.node.split('.').map(Number);
  if (major < 22) throw new Fail(`Node >= 22 is required (this is ${process.versions.node})`);
  const opts = options(argv, env);
  if (opts.help) { out(USAGE); return; }
  if (!isOrqCheckout(SOURCE)) throw new Fail(`${SOURCE} is not a git checkout of t3orquestrator with a commit; clone it first`);
  const sha = gitOrFail(SOURCE, ['rev-parse', '--verify', 'HEAD^{commit}'], 'source has no commit');
  const { kit, bin } = opts;
  const shim = path.join(bin, WINDOWS ? 'orq.cmd' : 'orq');
  const text = shimText(kit);
  // preflight: refuse before creating any directory or lock
  kitState(kit);
  shimState(shim, text);

  // Lock order is always kit then shim, so installs sharing either one wait instead of deadlocking.
  const lock = (target, fn) => withLock(path.join(path.dirname(target), `.${path.basename(target)}.install-lock`), fn, { timeoutMs: LOCK_MS });
  await lock(kit, () => lock(shim, () => installLocked({ kit, shim, text, sha, out, deps })));

  if (!onPath(bin, env)) out(pathHint(bin));
  out('next: in a project root, run: orq init');
}

if (process.argv[1] && realpath(process.argv[1]) === realpath(fileURLToPath(import.meta.url))) {
  try {
    await install(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`install: ${e.message}\n`);
    process.exitCode = e instanceof Fail ? e.code : 1;
  }
}
