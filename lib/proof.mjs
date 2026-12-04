// A check set that worked once: a unit integrated under it. The marker is keyed by what the checks depend on (the
// repository, checks.setup, checks.unit and its lockfiles), not by the checkout, so a fresh clone or worktree of a
// proven project need not start one unit first. Any change to those inputs is a new, unproven check set.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { provenDir } from './paths.mjs';
import { writeJsonAtomic } from './store.mjs';

const LOCKFILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'Cargo.lock', 'go.sum', 'uv.lock', 'poetry.lock'];
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

// exec: git.mjs defaultExec shape. Without an origin remote the checkout's path stands in for the repository.
export function proofKey(cwd, checks, exec) {
  let remote = '';
  try { remote = exec('git', ['config', '--get', 'remote.origin.url'], { cwd }).stdout?.trim() ?? ''; } catch { /* no git: path below */ }
  const locks = LOCKFILES.flatMap((f) => {
    try { return [`${f}:${sha256(fs.readFileSync(path.join(cwd, f)))}`]; } catch { return []; }
  });
  return sha256(JSON.stringify([remote || `path:${cwd}`, checks?.setup ?? null, checks?.unit ?? null, locks]));
}

export const hasProof = (env, key) => fs.existsSync(path.join(provenDir(env), key));
export const recordProof = (env, key, now) => writeJsonAtomic(path.join(provenDir(env), key), { at: now });
