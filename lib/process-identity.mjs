// Which process a recorded owner was, and proof that it is gone. Start times are read in a fixed form (Linux
// /proc/<pid>/stat clock ticks since boot, else `ps lstart` under LC_ALL=C TZ=UTC), so two processes with different
// locales or time zones record and compare the same value.
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// A legacy `start` (lstart in the recorder's locale and time zone) is compared by epoch with this much slack.
export const LEGACY_START_SLACK_MS = 5000;

const once = (read) => { let v; return () => (v === undefined ? (v = read()) : v); };

// This boot's identity, or null when the platform does not expose one.
export const bootId = once(() => {
  try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null; } catch {
    try {
      return execFileSync('sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
    } catch { return null; }
  }
});

// This process's PID namespace (Linux), or null. Pids recorded in another namespace prove nothing here.
export const pidNamespace = once(() => { try { return fs.readlinkSync('/proc/self/ns/pid'); } catch { return null; } });

// `Fri Dec  4 03:21:42 2026` -> epoch ms, read as UTC or as this process's local time; null when unparsable.
export function parseLstart(text, utc) {
  const m = /^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(String(text).trim());
  const month = m ? MONTHS.indexOf(m[1]) : -1;
  if (month < 0) return null;
  const parts = [Number(m[6]), month, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])];
  return utc ? Date.UTC(...parts) : new Date(...parts).getTime();
}

// The start of `pid` as epoch ms from `ps` in C/UTC, or null.
export function startEpoch(pid) {
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    });
    return parseLstart(out, true);
  } catch { return null; }
}

// A stable start identity for `pid`: `ticks:<n>` on Linux, else `epoch:<ms>`; null when it cannot be read.
export function startKey(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]; // field 22: starttime
    if (/^\d+$/.test(ticks ?? '')) return `ticks:${ticks}`;
  } catch { /* not Linux, or the process is gone */ }
  const epoch = startEpoch(pid);
  return epoch === null ? null : `epoch:${epoch}`;
}

// What an owner records beyond host, pid and its legacy `start`.
export function identityOf(pid) {
  const key = startKey(pid);
  const b = bootId();
  const ns = pidNamespace();
  return { ...(key ? { startKey: key } : {}), ...(b ? { boot: b } : {}), ...(ns ? { pidns: ns } : {}) };
}

export const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// Why owner `o` is provably dead, or null when it is alive or cannot be proven dead. Proof is a boot id that differs,
// an absent pid, or a live pid with a different start identity (the pid was reused). Another host or PID namespace,
// or a start that cannot be read, proves nothing.
export function ownerDeath(o, {
  alive = pidAlive, startKey: keyOf = startKey, startEpoch: epochOf = startEpoch, boot = bootId(), pidns = pidNamespace(), host = os.hostname(),
} = {}) {
  if (!o || o.host !== host || !Number.isInteger(o.pid) || o.pid <= 0) return null;
  if (o.boot && boot && o.boot !== boot) return 'boot id differs';
  if (o.pidns && o.pidns !== pidns) return null; // a record without one predates it
  if (!alive(o.pid)) return 'pid absent';
  if (o.startKey) {
    const now = keyOf(o.pid);
    return now !== null && now !== o.startKey ? 'pid reused: start time differs' : null;
  }
  // a legacy record: its lstart was printed in the recorder's locale and zone, read here as local time
  const then = parseLstart(o.start, false);
  const now = epochOf(o.pid);
  return then !== null && now !== null && Math.abs(now - then) > LEGACY_START_SLACK_MS ? 'pid reused: start time differs' : null;
}

// Pids of live processes whose cwd or an open fd lies in `dir`, or null when that cannot be proven complete.
export function processesUsing(dir) {
  const inside = (p) => p === dir || p.startsWith(`${dir}/`);
  if (process.platform === 'linux') {
    const uid = process.getuid();
    const pids = [];
    for (const name of fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
      const base = `/proc/${name}`;
      let links;
      try { links = [`${base}/cwd`, ...fs.readdirSync(`${base}/fd`).map((fd) => `${base}/fd/${fd}`)]; } catch (e) {
        if (e.code === 'ENOENT') continue; // exited
        // The kernel hands /proc/<pid>/fd to root for another user's process and for a non-dumpable one of ours
        // (ssh-agent, sshd sessions, sd-pam): those cannot be inspected and are skipped. An fd directory we own
        // but cannot read voids the proof. ponytail: a gate's children (test runners, browsers) stay dumpable.
        try { if (fs.statSync(`${base}/fd`).uid !== uid) continue; } catch { continue; }
        return null;
      }
      if (links.some((l) => { try { return inside(fs.readlinkSync(l)); } catch { return false; } })) pids.push(Number(name));
    }
    return pids;
  }
  const r = spawnSync('lsof', ['-t', '+D', dir], { encoding: 'utf8', timeout: 120000 });
  const pids = (r.stdout ?? '').split('\n').filter(Boolean).map(Number);
  if (pids.length) return pids;
  return !r.error && [0, 1].includes(r.status) && (r.stderr ?? '').trim() === '' ? [] : null;
}
