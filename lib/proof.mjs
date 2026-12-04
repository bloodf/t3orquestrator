// A check set that worked once: a unit integrated under it. The marker is keyed by what the checks depend on (the
// repository, checks.setup, checks.unit and every tracked dependency file), not by the checkout, so a fresh clone or
// worktree of a proven project need not start one unit first. Any change to those inputs is a new, unproven check set.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { provenDir } from './paths.mjs';
import { writeJsonAtomic } from './store.mjs';
import { GLOBAL, HARDEN } from './git.mjs';

// lockfiles and the files that steer an install, by name at any depth
const DEPENDENCY_FILES = [
  'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', 'Cargo.lock', 'go.sum', 'uv.lock', 'poetry.lock',
  'package.json', '.npmrc', 'pnpm-workspace.yaml',
];
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
export const isDependencyFile = (file) => DEPENDENCY_FILES.includes(path.posix.basename(file));

// hardened like git.mjs: a worker can plant hooks and fsmonitor in the shared .git; paths unquoted
function git(exec, cwd, args) {
  try {
    const r = exec('git', [...HARDEN, ...GLOBAL, '-c', 'core.quotepath=false', ...args], { cwd });
    return r.code === 0 ? String(r.stdout ?? '') : null;
  } catch {
    return null;
  }
}

// Tracked dependency files anywhere in the repository as `<path>:<blob id>`, sorted: of the index, or of commit `rev`.
// NUL-separated records: `git ls-files -s -z` gives `<mode> <blob> <stage>\t<path>`, `git ls-tree -r -z` gives
// `<mode> blob <blob>\t<path>`. null: git could not tell.
function dependencyFiles(exec, cwd, rev) {
  const out = rev ? git(exec, cwd, ['ls-tree', '-r', '-z', '--end-of-options', rev]) : git(exec, cwd, ['ls-files', '-s', '-z']);
  if (out === null) return null;
  return out.split('\0').flatMap((record) => {
    const tab = record.indexOf('\t');
    const file = record.slice(tab + 1);
    const blob = /\b[0-9a-f]{40,64}\b/.exec(record.slice(0, tab))?.[0];
    return tab > 0 && blob && isDependencyFile(file) ? [`${file}:${blob}`] : [];
  }).sort();
}

// exec: git.mjs defaultExec shape. Without an origin remote the checkout's path stands in for the repository.
// rev: hash the dependency files of that commit (an integrated tree) instead of the checkout's index.
export function proofKey(cwd, checks, exec, rev = null) {
  const remote = git(exec, cwd, ['config', '--get', 'remote.origin.url'])?.trim();
  return sha256(JSON.stringify([remote || `path:${cwd}`, checks?.setup ?? null, checks?.unit ?? null, dependencyFiles(exec, cwd, rev) ?? []]));
}

export const hasProof = (env, key) => fs.existsSync(path.join(provenDir(env), key));
export const recordProof = (env, key, now) => writeJsonAtomic(path.join(provenDir(env), key), { at: now });

// A changed file the setup command names (its path, or a basename with an extension): the setup itself changed.
const setupNames = (setup, file) => Boolean(setup) && (setup.includes(file) || (path.posix.basename(file).includes('.') && setup.includes(path.posix.basename(file))));

// After a merge from `before` to `head` of a unit gated at `gated`: record the proof of the integrated tree's check
// set only when its gate ran under exactly that set: the dependency files at `gated` equal those at `head`, and the
// unit changed no dependency file and no file checks.setup names. -> whether a marker was written. Anything git cannot
// tell records nothing.
export async function recordIntegrated({
  env, cwd, exec, checks, gated, before, head, now,
}) {
  const diff = git(exec, cwd, ['diff', '--name-only', '-z', '--end-of-options', before, head]);
  if (diff === null) return false;
  const changed = diff.split('\0').filter(Boolean);
  if (changed.some((f) => isDependencyFile(f) || setupNames(checks?.setup, f))) return false;
  const atGate = dependencyFiles(exec, cwd, gated);
  const atHead = dependencyFiles(exec, cwd, head);
  if (atGate === null || atHead === null || String(atGate) !== String(atHead)) return false;
  await recordProof(env, proofKey(cwd, checks, exec, head), now);
  return true;
}
