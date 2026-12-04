// Free bytes and free inodes of the filesystems agents write to: the checkout, orq's home, T3's home/worktrees and the
// temp dir and pnpm/bun stores (plus machine config `storageRoots`). A filesystem under its limit holds new launches, like pressure,
// and `orq wait` starts one cleanup run (maint/). Machine config `storage` overrides the limits; `false` turns it off.
//   bytes, inodes: the free share in percent under which the machine holds (default 10 each)
//   release: a filesystem that held keeps holding until its free share is back over limit / release (hysteresis)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { homeDir } from './paths.mjs';

export const DEFAULT_STORAGE = Object.freeze({ bytes: 10, inodes: 10, release: 0.8 });

const pct = (part, whole) => Math.round((1000 * part) / whole) / 10; // one decimal

// Required destinations fail closed. Missing optional stores share their nearest existing parent volume.
export function storageRoots(env = process.env, machine = {}, { home = os.homedir(), platform = process.platform, tmpdir = os.tmpdir(), cwd = process.cwd() } = {}) {
  const t3 = env.T3CODE_HOME || machine.t3Home || path.join(home, '.t3');
  const pnpmHome = env.PNPM_HOME ?? (platform === 'darwin' ? path.join(home, 'Library', 'pnpm') : path.join(env.XDG_DATA_HOME ?? path.join(home, '.local', 'share'), 'pnpm'));
  return [
    homeDir(env), cwd, t3, { path: path.join(t3, 'worktrees'), optional: true }, env.TMPDIR || tmpdir,
    { path: env.npm_config_store_dir || path.join(pnpmHome, 'store'), optional: true },
    { path: env.BUN_INSTALL_CACHE_DIR || path.join(env.BUN_INSTALL ?? path.join(home, '.bun'), 'install', 'cache'), optional: true },
    ...(Array.isArray(machine.storageRoots) ? machine.storageRoots : []),
  ];
}

const defaults = { statfs: (p) => fs.statfsSync(p), stat: (p) => fs.statSync(p) };

// One successful reading per filesystem. A failed path may retry through another path on that device.
// Missing optional destinations are measured at their existing parent; unreadable telemetry holds admission.
export function readStorage(roots, deps = {}) {
  const d = { ...defaults, ...deps };
  const seen = new Set();
  const failed = new Map();
  const out = [];
  for (const entry of roots) {
    const root = typeof entry === 'string' ? entry : entry.path;
    let probe = root;
    let dev;
    try {
      for (;;) {
        try { dev = d.stat(probe).dev; break; } catch (e) {
          if (!entry.optional || e.code !== 'ENOENT' || path.dirname(probe) === probe) throw e;
          probe = path.dirname(probe);
        }
      }
      if (seen.has(dev)) continue;
      const s = d.statfs(probe);
      if (!(Number.isFinite(s.blocks) && s.blocks > 0 && Number.isFinite(s.bsize) && s.bsize > 0
        && Number.isFinite(s.bavail) && s.bavail >= 0 && Number.isFinite(s.files) && s.files >= 0
        && (s.files === 0 || (Number.isFinite(s.ffree) && s.ffree >= 0)))) throw new Error('invalid statfs reading');
      seen.add(dev);
      failed.delete(dev);
      const fsInfo = { path: root, freeBytes: s.bavail * s.bsize, bytesPct: pct(s.bavail, s.blocks) };
      out.push(s.files > 0 ? { ...fsInfo, freeInodes: s.ffree, inodesPct: pct(s.ffree, s.files) } : fsInfo);
    } catch (e) {
      failed.set(dev ?? root, { path: root, error: e.code ?? e.message });
    }
  }
  return [...out, ...failed.values()];
}

const KINDS = [['bytes', 'bytesPct', 'space'], ['inodes', 'inodesPct', 'inodes']];

// holding: what held on the last poll ("bytes:<path>", "inodes:<path>"); each keeps holding until its free share is
// over limit / release. -> {held, holding, reasons}
export function judgeStorage(list, config = {}, holding = []) {
  if (config === false || !Array.isArray(list)) return { held: false, holding: [], reasons: [] };
  const limits = { ...DEFAULT_STORAGE, ...config };
  const was = new Set(Array.isArray(holding) ? holding : []);
  const now = [];
  const reasons = [];
  for (const f of list) {
    if (f.error) {
      now.push(`unreadable:${f.path}`);
      reasons.push(`disk ${f.path}: storage probe failed (${f.error})`);
      continue;
    }
    for (const [kind, field, word] of KINDS) {
      const key = `${kind}:${f.path}`;
      const at = was.has(key) ? limits[kind] / limits.release : limits[kind];
      if (!(Number.isFinite(f[field]) && (was.has(key) ? f[field] <= at : f[field] < at))) continue;
      now.push(key);
      reasons.push(`disk ${f.path}: ${f[field]}% ${word} free (limit ${limits[kind]}%${f[field] >= limits[kind] ? `, releases over ${Math.round(at * 10) / 10}%` : ''})`);
    }
  }
  return { held: now.length > 0, holding: now, reasons };
}

// The least free share over every filesystem, for the published status: {bytesPct, inodesPct}, either may be missing.
export function storageSummary(list) {
  const least = (field) => {
    const v = (list ?? []).map((f) => f[field]).filter(Number.isFinite);
    return v.length ? Math.min(...v) : undefined;
  };
  return Object.fromEntries([['bytesPct', least('bytesPct')], ['inodesPct', least('inodesPct')]].filter(([, v]) => v !== undefined));
}

// A stored `storage` value: why it is invalid, or null.
export function storageError(v) {
  if (v === undefined || v === false) return null;
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return 'storage must be false or an object of limits';
  for (const [k, n] of Object.entries(v)) {
    if (!Object.hasOwn(DEFAULT_STORAGE, k)) return `storage: unknown key "${k}"; valid keys: ${Object.keys(DEFAULT_STORAGE).join(', ')}`;
    if (!(Number.isFinite(n) && n > 0)) return `storage: ${k} must be a positive number`;
  }
  if (v.release !== undefined && v.release > 1) return 'storage: release must be over 0 and at most 1';
  return ['bytes', 'inodes'].some((k) => v[k] !== undefined && v[k] >= 100) ? 'storage: bytes and inodes are percents under 100' : null;
}

// A stored `storageRoots` value: why it is invalid, or null.
export function storageRootsError(v) {
  if (v === undefined) return null;
  return Array.isArray(v) && v.every((p) => typeof p === 'string' && path.isAbsolute(p)) ? null : 'storageRoots must be a list of absolute paths';
}

// /tmp is a tmpfs with at least `pct` percent of its inodes in use: `orq wait` starts a cleanup run then too, before
// the free-inode limit holds new work (a tmpfs /tmp is small: worker and gate scratch can fill its inodes in hours).
const TMPFS_MAGIC = 0x01021994;
export function tmpfsInodesHigh({ statfs = (p) => fs.statfsSync(p), pct = 80 } = {}) {
  try {
    const s = statfs('/tmp');
    return s.type === TMPFS_MAGIC && s.files > 0 && (100 * (s.files - s.ffree)) / s.files >= pct;
  } catch {
    return false;
  }
}
