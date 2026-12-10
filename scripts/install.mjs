#!/usr/bin/env node
// Install orq from this source checkout: node scripts/install.mjs [--prefix <dir>]
//
// 1. The kit: a git clone of this checkout's HEAD commit at $T3ORQ_HOME/kit (default ~/.t3orq/kit), detached, with
//    origin set to this checkout's origin so `orq update` works. The clone is local only: git may not use any network
//    transport. An existing kit is never changed (`orq update` moves it); anything else at that path is refused.
// 2. The shim: <prefix>/bin/orq (orq.cmd on Windows), default prefix ~/.local. It runs `node <kit>/bin/orq.mjs`, so the
//    kit's ESM files and playbook are used in place. Only a shim this script wrote is ever replaced.
// Everything is checked before anything is written. A failure after the kit was cloned removes that fresh kit.
// It never uses sudo, edits shell config, schedules maintenance or reaches the network.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { homeDir } from '../lib/paths.mjs';
import { HARDEN } from '../lib/git.mjs';

const SOURCE = fileURLToPath(new URL('..', import.meta.url));
const WINDOWS = process.platform === 'win32';
const MARKER = 'orq shim written by t3orquestrator scripts/install.mjs';
// local transports only: a clone from a source whose remotes point elsewhere still cannot fetch anything
const LOCAL_ONLY = ['-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always'];
const USAGE = 'usage: node scripts/install.mjs [--prefix <absolute dir>]   (default prefix: ~/.local)';

class Fail extends Error {
  constructor(message, code = 1) { super(message); this.code = code; }
}

function git(cwd, args) {
  const r = spawnSync('git', [...HARDEN, ...LOCAL_ONLY, ...args], { cwd, encoding: 'utf8' });
  if (r.error) throw new Fail(`git is required: ${r.error.message}`);
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

function gitOrFail(cwd, args, what) {
  const r = git(cwd, args);
  if (!r.ok) throw new Fail(`${what}: ${r.err.split('\n').at(-1) || 'git failed'}`);
  return r.out;
}

const realpath = (p) => { try { return fs.realpathSync(p); } catch { return null; } };

function isOrqCheckout(dir) {
  try {
    if (JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name !== 't3orquestrator') return false;
    if (!fs.statSync(path.join(dir, 'bin', 'orq.mjs')).isFile()) return false;
  } catch { return false; }
  const top = git(dir, ['rev-parse', '--show-toplevel']);
  return top.ok && realpath(top.out) === realpath(dir);
}

function options(argv) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: { prefix: { type: 'string' }, help: { type: 'boolean', short: 'h' } } }));
  } catch (e) { throw new Fail(`${e.message}\n${USAGE}`, 2); }
  if (values.help) return { help: true };
  const prefix = values.prefix ?? path.join(os.homedir(), '.local');
  if (!path.isAbsolute(prefix)) throw new Fail(`--prefix must be an absolute path\n${USAGE}`, 2);
  let kit;
  try { kit = path.join(homeDir(), 'kit'); } catch (e) { throw new Fail(e.message, 2); }
  return { kit, bin: path.join(prefix, 'bin') };
}

// absent | empty | kit (an orq checkout, possibly through a symlink) | self (this checkout); anything else is refused
function kitState(kit) {
  let st;
  try { st = fs.lstatSync(kit); } catch { return 'absent'; }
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
function shimState(shim, text) {
  let st;
  try { st = fs.lstatSync(shim); } catch { return 'absent'; }
  const body = st.isFile() ? fs.readFileSync(shim, 'utf8') : null;
  if (body !== text) throw new Fail(`${shim} exists and was not written by this installer or has been modified; not touching it`);
  return 'same';
}

function cloneKit(kit, sha) {
  const parent = path.dirname(kit);
  fs.mkdirSync(parent, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(parent, '.kit-install-'));
  try {
    const into = path.join(tmp, 'kit');
    gitOrFail(parent, ['clone', '--quiet', '--no-checkout', '--', SOURCE, into], 'clone failed');
    gitOrFail(into, ['fetch', '--quiet', '--', SOURCE, 'HEAD'], 'fetch of the source commit failed');
    gitOrFail(into, ['checkout', '--quiet', '--detach', '--end-of-options', sha], 'checkout failed');
    const origin = git(SOURCE, ['remote', 'get-url', 'origin']);
    gitOrFail(into, ['remote', 'set-url', 'origin', origin.ok && origin.out ? origin.out : SOURCE], 'setting origin failed');
    if (fs.existsSync(kit)) fs.rmdirSync(kit); // kitState proved it an empty directory
    fs.renameSync(into, kit);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function writeShim(shim, text) {
  fs.mkdirSync(path.dirname(shim), { recursive: true });
  const tmp = `${shim}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o755, flag: 'wx' });
    fs.linkSync(tmp, shim); // Refuse a file created since preflight instead of replacing it.
    fs.unlinkSync(tmp);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

const onPath = (dir) => (process.env.PATH ?? '').split(path.delimiter).filter(Boolean).some((p) => path.resolve(p) === path.resolve(dir));

export function install(argv, out = (s) => process.stdout.write(`${s}\n`)) {
  const [major] = process.versions.node.split('.').map(Number);
  if (major < 22) throw new Fail(`Node >= 22 is required (this is ${process.versions.node})`);
  const opts = options(argv);
  if (opts.help) { out(USAGE); return; }
  if (!isOrqCheckout(SOURCE)) throw new Fail(`${SOURCE} is not a git checkout of t3orquestrator; clone it first`);
  const sha = gitOrFail(SOURCE, ['rev-parse', '--verify', 'HEAD'], 'source has no commit');
  const { kit, bin } = opts;
  const shim = path.join(bin, WINDOWS ? 'orq.cmd' : 'orq');
  const text = shimText(kit);
  const state = kitState(kit);
  const shimNow = shimState(shim, text);
  if (git(SOURCE, ['status', '--porcelain']).out !== '') out(`note: the source checkout has uncommitted changes; only commit ${sha.slice(0, 12)} is installed`);

  if (state === 'absent' || state === 'empty') {
    cloneKit(kit, sha);
    out(`kit installed at ${kit} (${sha.slice(0, 12)})`);
  } else {
    const head = git(kit, ['rev-parse', 'HEAD']).out.slice(0, 12) || 'unknown';
    out(`kit already installed at ${kit} (${head}); left as it is${head === sha.slice(0, 12) ? '' : `, move it with: orq update`}`);
    if (state === 'kit' && git(kit, ['status', '--porcelain']).out !== '') out('note: the kit has local changes; they were not touched');
  }

  if (shimNow === 'same') out(`shim already installed at ${shim}`);
  else {
    try { writeShim(shim, text); } catch (e) {
      if (state !== 'absent' && state !== 'empty') throw new Fail(`could not write ${shim}: ${e.message}`);
      fs.rmSync(kit, { recursive: true, force: true }); // the kit this run cloned, nothing else
      if (state === 'empty') fs.mkdirSync(kit);
      throw new Fail(`could not write ${shim}: ${e.message}; the new kit was rolled back`);
    }
    out(`shim installed at ${shim}`);
  }
  if (!onPath(bin)) out(`note: ${bin} is not on your PATH. Add it in your shell's config, for example:\n  export PATH='${bin.replaceAll("'", "'\\''")}':"$PATH"`);
  out('next: in a project root, run: orq init');
}

if (process.argv[1] && realpath(process.argv[1]) === realpath(fileURLToPath(import.meta.url))) {
  try {
    install(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`install: ${e.message}\n`);
    process.exitCode = e instanceof Fail ? e.code : 1;
  }
}
