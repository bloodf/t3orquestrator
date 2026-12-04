// Machine maintenance shipped with the kit (maint/disk-clean.sh, maint/tmp-churn.sh): what the cleanup must keep,
// one cleanup run when the disk runs low, and the cron (Linux) or launchd (macOS) entries that run them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readJson, writeJsonAtomic } from './store.mjs';
import { withLock } from './lock.mjs';
import { listLeases, readGateLeases } from './leases.mjs';
import { ACTIVE, createT3, resolveT3Bin } from './t3.mjs';
import {
  gateLeasesDir, homeDir, leasesDir, maintStatePath, projectConfigPath,
} from './paths.mjs';

export const MAINT_DIR = fileURLToPath(new URL('../maint/', import.meta.url));
export const SCRIPTS = ['tmp-churn', 'disk-clean'];
export const KIT_DIR = fileURLToPath(new URL('..', import.meta.url));
// Every schedule `maint install` keeps: its name and what it runs through the shim. prune: `orq maint prune`.
export const JOBS = { 'tmp-churn': ['tmp-churn'], 'disk-clean': ['disk-clean'], prune: ['maint', 'prune'] };
const CLEAN_EVERY_MS = 60 * 60_000; // a low disk starts at most one cleanup run an hour
const MARK = '# orq-maint';

// The paths a cleanup must never remove: every project an orq lease or gate lease names, the worktree of every
// leased thread, and the worktree of every T3 thread at work in those projects and in `projects` (absolute paths).
// Each is given as written and, when it exists, by its real path too (a cleanup compares real paths).
// Throws when anything is uncertain: an unreadable lease or gate lease, threads of a project that cannot be listed
// (also one only named in `projects`), a leased thread whose worktree is not known. The caller then deletes nothing.
export async function keepPaths(ctx, projects = []) {
  const leases = await listLeases(leasesDir(ctx.env));
  const gates = await readGateLeases(gateLeasesDir(ctx.env));
  const leased = [...new Set([...leases, ...gates].map((l) => l.project).filter((p) => typeof p === 'string' && path.isAbsolute(p)))];
  const keep = new Set(leased);
  const t3For = async (project) => {
    const bin = (await readJson(projectConfigPath(project), null).catch(() => null))?.t3?.bin
      ?? resolveT3Bin({ env: ctx.env, homedir: ctx.deps.homedir(), exists: fs.existsSync });
    return createT3({ bin, exec: ctx.deps.exec });
  };
  const threadIds = new Set(leases.filter((l) => !l.reservation).map((l) => l.threadId).filter((id) => typeof id === 'string'));
  for (const project of new Set([...leased, ...projects])) {
    let threads;
    let t3;
    try {
      t3 = await t3For(project);
      threads = t3.listThreads({ project });
    } catch (e) {
      throw new Error(`threads of ${project} could not be read: ${String(e.message).split('\n')[0]}`);
    }
    for (const t of threads) {
      if (!ACTIVE.includes(t.status) && !threadIds.has(t.id)) continue;
      // Newer T3 builds leave worktreePath out of `thread list`; `thread show` still carries it.
      let wt = t.worktreePath;
      if (!wt) {
        let shown;
        try {
          shown = t3.showThread(t.id, { messages: 0 });
        } catch (e) {
          throw new Error(`thread ${t.id} of ${project} could not be read: ${String(e.message).split('\n')[0]}`);
        }
        if (!shown.worktreeKnown) throw new Error(`thread ${t.id} of ${project}: thread show did not report its worktree`);
        wt = shown.thread.worktreePath;
      }
      if (wt !== null && wt !== undefined && (typeof wt !== 'string' || !path.isAbsolute(wt))) {
        throw new Error(`thread ${t.id} of ${project}: invalid worktree path ${JSON.stringify(wt)}`);
      }
      keep.add(wt || project); // no worktree: the thread works in the project root
      threadIds.delete(t.id);
    }
  }
  if (threadIds.size > 0) throw new Error(`the worktree of leased thread ${[...threadIds][0]} is not known`);
  const real = (p) => {
    try {
      return [p, fs.realpathSync(p)];
    } catch {
      return [p];
    }
  };
  return [...new Set([...keep].flatMap(real))].sort();
}

// The cleanup's environment: never a test-only override (MAINT_*, ORQ_MAINT_*) that this process happened to carry.
export const cleanupEnv = (env) => Object.fromEntries(Object.entries(env).filter(([k]) => !/^(MAINT_|ORQ_MAINT_)/.test(k)));

export function maintenanceHeld(env) {
  try { fs.lstatSync(path.join(homeDir(env), 'maintenance.hold')); return true; }
  catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}

// Start one cleanup run (tmp-churn, then disk-clean) in the background, at most once an hour. -> true when started.
export async function startCleanup(ctx, { spawnClean = defaultSpawnClean } = {}) {
  const file = maintStatePath(ctx.env);
  return withLock(`${file}.lock`, async () => {
    if (maintenanceHeld(ctx.env)) return false;
    const last = await readJson(file, null).catch(() => null);
    const now = ctx.now();
    if (Number.isFinite(last?.at) && now - last.at < CLEAN_EVERY_MS && now >= last.at) return false;
    await writeJsonAtomic(file, { at: now });
    spawnClean({ env: cleanupEnv({ ...process.env, ...ctx.env, T3ORQ_HOME: homeDir(ctx.env) }), log: path.join(homeDir(ctx.env), 'maint.log') });
    return true;
  });
}

function defaultSpawnClean({ env, log }) {
  const fd = fs.openSync(log, 'a');
  try {
    const [churn, disk] = SCRIPTS.map((n) => path.join(MAINT_DIR, `${n}.sh`));
    spawn('/bin/sh', ['-c', '/bin/sh "$1"; /bin/sh "$2"', 'orq-clean', churn, disk], {
      env, detached: true, stdio: ['ignore', fd, fd],
    }).unref();
  } finally {
    fs.closeSync(fd);
  }
}

// Minutes staggered per machine, so peers that share a disk array or a network never clean at the same minute.
export function schedule(host) {
  const n = createHash('sha256').update(String(host)).digest().readUInt32BE(0);
  const churn = n % 60;
  return {
    churn, disk: (churn + 30) % 60, diskHour: Math.floor(n / 60) % 6, prune: [(churn + 15) % 60, (churn + 45) % 60].sort((a, b) => a - b),
  };
}

const shq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const cronq = (s) => shq(s).replace(/%/g, '\\%'); // cron reads a bare % as a newline

// The one file every schedule runs: it names the kit and node this `maint install` ran from. A kit upgrade or move is
// then one more `orq maint install` (or `orq watchdog install`), which rewrites it; no schedule names the kit itself.
export const shimPath = (orqHome) => path.join(orqHome, 'bin', 'orq-maint');
export function shimText({ kit = KIT_DIR, node = process.execPath } = {}) {
  return `#!/bin/sh
# ${MARK.slice(2)}: written by orq maint install; the orq schedules run through this file. Re-run "orq maint install" after
# upgrading or moving the kit.
KIT=${shq(kit.replace(/\/$/, ''))}
NODE=${shq(node)}
[ -x "$NODE" ] || { echo "orq-maint: $NODE is gone; using node on PATH. Run orq maint install again." >&2; NODE=node; }
case "\${1:-}" in
  tmp-churn|disk-clean) exec /bin/sh "$KIT/maint/$1.sh" ;;
esac
exec "$NODE" "$KIT/bin/orq.mjs" "$@"
`;
}

// Written whole or not at all, executable. -> the shim's path
export function writeShim(orqHome, opts = {}) {
  const file = shimPath(orqHome);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, shimText(opts), { mode: 0o755 });
  fs.renameSync(tmp, file);
  return file;
}

// The cron lines for this machine: tmp-churn hourly, disk-clean every 6 hours, prune every 30 minutes (its lines go
// to `log`; the scripts write their own).
export function cronLines({
  host, shim, env = {}, log = '/dev/null',
}) {
  const s = schedule(host);
  const vars = Object.entries(env).map(([k, v]) => `${k}=${cronq(v)}`).join(' ');
  const cmd = (name) => `${vars ? `${vars} ` : ''}/bin/sh ${cronq(shim)} ${JOBS[name].join(' ')} ${name === 'prune' ? `>>${cronq(log)}` : '>/dev/null'} 2>&1 ${MARK} ${name}`;
  const hours = [0, 1, 2, 3].map((i) => s.diskHour + 6 * i).join(',');
  return [`${s.churn} * * * * ${cmd('tmp-churn')}`, `${s.disk} ${hours} * * * ${cmd('disk-clean')}`, `${s.prune.join(',')} * * * * ${cmd('prune')}`];
}

// A crontab with our lines in place: only lines carrying the orq-maint marker are replaced. Any other line that runs
// a disk-clean.sh or tmp-churn.sh is kept and listed in `legacy` (it may be another tool's): remove it by hand.
export function mergeCrontab(current, lines) {
  const all = String(current ?? '').split('\n').filter((l) => l !== '');
  const ours = (l) => l.includes(MARK);
  // wt-prune.sh and gate-nm-prune.sh: per-machine stopgaps the prune job replaces
  const legacy = all.filter((l) => !ours(l) && !l.trimStart().startsWith('#') && /(disk-clean|tmp-churn|wt-prune|gate-nm-prune)\.sh\b/.test(l));
  return { text: `${[...all.filter((l) => !ours(l)), ...lines].join('\n')}\n`, replaced: all.filter(ours).length, legacy };
}

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const plistLabel = (name) => `com.t3orq.${name}`;

// A launchd agent for one script: calendar times only, never RunAtLoad (a run right after boot competes with it).
export function plist({
  name, host, shim, env = {}, log = '/dev/null',
}) {
  const s = schedule(host);
  const times = {
    'tmp-churn': [{ Minute: s.churn }],
    'disk-clean': [0, 1, 2, 3].map((i) => ({ Hour: s.diskHour + 6 * i, Minute: s.disk })),
    prune: s.prune.map((m) => ({ Minute: m })),
  }[name];
  const out = name === 'prune' ? log : '/dev/null';
  const dict = (o) => `<dict>${Object.entries(o).map(([k, v]) => `<key>${xml(k)}</key>${typeof v === 'number' ? `<integer>${v}</integer>` : `<string>${xml(v)}</string>`}`).join('')}</dict>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- ${MARK.slice(2)}: written by orq maint install -->
<plist version="1.0">
<dict>
  <key>Label</key><string>${plistLabel(name)}</string>
  <key>ProgramArguments</key><array>${['/bin/sh', shim, ...JOBS[name]].map((a) => `<string>${xml(a)}</string>`).join('')}</array>
  <key>StartCalendarInterval</key><array>${times.map(dict).join('')}</array>
  <key>EnvironmentVariables</key>${dict(env)}
  <key>RunAtLoad</key><false/>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(out)}</string>
  <key>StandardErrorPath</key><string>${xml(out)}</string>
</dict>
</plist>
`;
}

// Install or update the entries, idempotently. dryRun: say what would be written, change nothing. -> output lines
export function install({
  platform = process.platform, host = os.hostname().split('.')[0], env, exec, home = os.homedir(), uid = process.getuid?.(), dryRun = false, writeFile = fs.writeFileSync, now = Date.now,
  kit = KIT_DIR, node = process.execPath,
}) {
  const orqHome = env.T3ORQ_HOME ?? path.join(home, '.t3orq');
  if (maintenanceHeld({ ...env, T3ORQ_HOME: orqHome })) return ['maintenance held: maintenance.hold exists; schedules unchanged'];
  if (platform !== 'darwin' && platform !== 'linux') throw new Error(`maint install: ${platform} is not supported (macOS launchd, Linux cron)`);
  // T3CODE_HOME: the T3 server this machine runs; without it `t3` reaches the default one (see sweep.mjs t3Threads)
  const vars = { PATH: env.PATH ?? '/usr/bin:/bin', ...Object.fromEntries(['T3ORQ_HOME', 'T3CODE_HOME'].filter((k) => env[k]).map((k) => [k, env[k]])) };
  const shim = shimPath(orqHome);
  const log = path.join(orqHome, 'maint.log');
  const head = dryRun ? [`would write ${shim} (kit ${kit})`] : [`wrote ${writeShim(orqHome, { kit, node })} (kit ${kit})`];
  if (platform === 'darwin') {
    return [...head, ...Object.keys(JOBS).flatMap((name) => {
      const file = path.join(home, 'Library', 'LaunchAgents', `${plistLabel(name)}.plist`);
      const text = plist({
        name, host, shim, env: vars, log,
      });
      // a plist with this label that orq did not write is kept beside the new one, never lost
      const foreign = fs.existsSync(file) && !fs.readFileSync(file, 'utf8').includes(MARK.slice(2));
      if (dryRun) return [`would write ${file}${foreign ? ` (the existing one kept as ${file}.bak-<time>)` : ''}`, text];
      const notes = [];
      if (foreign) {
        fs.copyFileSync(file, `${file}.bak-${now()}`);
        notes.push(`note: the earlier ${file} is kept as ${file}.bak-${now()}`);
      }
      writeFile(file, text);
      exec('launchctl', ['bootout', `gui/${uid}/${plistLabel(name)}`]); // not loaded yet: fails, fine
      const r = exec('launchctl', ['bootstrap', `gui/${uid}`, file]);
      if (r.code !== 0) throw new Error(`launchctl bootstrap ${plistLabel(name)} failed: ${String(r.stderr).trim().split('\n')[0]}`);
      return [`installed ${plistLabel(name)} (${file})`, ...notes];
    })];
  }
  const lines = cronLines({
    host, shim, env: vars, log,
  });
  const current = exec('crontab', ['-l']);
  // only "no crontab" reads as empty: any other failure would install a crontab without the user's lines
  if (current.code !== 0 && !/no crontab/i.test(current.stderr ?? '')) throw new Error(`crontab -l failed: ${String(current.stderr).trim().split('\n')[0]}`);
  const merged = mergeCrontab(current.code === 0 ? current.stdout : '', lines);
  const legacy = merged.legacy.map((l) => `note: kept an earlier line that runs a cleanup script; remove it by hand if it duplicates these: ${l}`);
  if (dryRun) return [...head, 'would install crontab:', merged.text.trimEnd(), ...legacy];
  const r = exec('crontab', ['-'], { input: merged.text });
  if (r.code !== 0) throw new Error(`crontab - failed: ${String(r.stderr).trim().split('\n')[0]}`);
  return [...head, `installed cron entries (${merged.replaced} earlier orq-maint line${merged.replaced === 1 ? '' : 's'} replaced)`, ...lines, ...legacy];
}
