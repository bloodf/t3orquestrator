// A check set that worked once: a unit integrated under it. The marker is keyed by what the checks depend on (the
// repository, checks.setup, checks.unit and every tracked lockfile), not by the checkout, so a fresh clone or worktree
// of a proven project need not start one unit first. Any change to those inputs is a new, unproven check set.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { provenDir } from './paths.mjs';
import { writeJsonAtomic } from './store.mjs';

const LOCKFILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', 'Cargo.lock', 'go.sum', 'uv.lock', 'poetry.lock'];
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
export const isLockfile = (file) => LOCKFILES.includes(path.posix.basename(file));

function git(exec, cwd, args) {
  try {
    const r = exec('git', args, { cwd });
    return r.code === 0 ? String(r.stdout ?? '') : null;
  } catch {
    return null;
  }
}

// Tracked lockfiles anywhere in the repository as `<path>:<blob id>`: of the index, or of commit `rev`.
// `git ls-files -s` prints `<mode> <blob> <stage>\t<path>`, `git ls-tree -r` prints `<mode> blob <blob>\t<path>`.
function lockfiles(exec, cwd, rev) {
  const out = rev ? git(exec, cwd, ['ls-tree', '-r', rev]) : git(exec, cwd, ['ls-files', '-s']);
  return (out ?? '').split('\n').flatMap((line) => {
    const [meta, file] = line.split('\t');
    const blob = /\b[0-9a-f]{40,64}\b/.exec(meta ?? '')?.[0];
    return file && blob && isLockfile(file) ? [`${file}:${blob}`] : [];
  }).sort();
}

// exec: git.mjs defaultExec shape. Without an origin remote the checkout's path stands in for the repository.
// rev: hash the lockfiles of that commit (an integrated tree) instead of the checkout's index.
export function proofKey(cwd, checks, exec, rev = null) {
  const remote = git(exec, cwd, ['config', '--get', 'remote.origin.url'])?.trim();
  return sha256(JSON.stringify([remote || `path:${cwd}`, checks?.setup ?? null, checks?.unit ?? null, lockfiles(exec, cwd, rev)]));
}

export const hasProof = (env, key) => fs.existsSync(path.join(provenDir(env), key));
export const recordProof = (env, key, now) => writeJsonAtomic(path.join(provenDir(env), key), { at: now });

// A changed file the setup command names (its path, or a basename with an extension): the setup itself changed.
const setupNames = (setup, file) => Boolean(setup) && (setup.includes(file) || (path.posix.basename(file).includes('.') && setup.includes(path.posix.basename(file))));

// After a merge from `before` to `head`: record the proof of the integrated tree's check set, unless the unit changed
// a lockfile or a file checks.setup names (then its gate ran under the old set, which proves nothing about the new one).
// -> whether a marker was written. Unreadable diffs record nothing.
export async function recordIntegrated({
  env, cwd, exec, checks, before, head, now,
}) {
  const diff = git(exec, cwd, ['diff', '--name-only', '-z', before, head]);
  if (diff === null) return false;
  const changed = diff.split('\0').filter(Boolean);
  if (changed.some((f) => isLockfile(f) || setupNames(checks?.setup, f))) return false;
  await recordProof(env, proofKey(cwd, checks, exec, head), now);
  return true;
}
