// Read-only accounting snapshots. These do not bind a future T3 process tree.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const amount = (v) => Number.isSafeInteger(v) && v >= 0;
function integer(text, label, positive = false) {
  if (!/^\d+$/.test(text) || !amount(Number(text)) || (positive && Number(text) === 0)) throw new Error(`invalid ${label}`);
  return Number(text);
}
const limit = (text, label) => text === 'max' ? Infinity : integer(text, label);

// Proc files often report size zero. Bound the actual reads, not a post-read stat.
export async function readBoundedResourceText(file, maximum = 65536) {
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 1024 * 1024) throw new TypeError('invalid resource reading bound');
  const handle = await fs.open(file, 'r');
  try {
    const bytes = Buffer.alloc(maximum + 1);
    let used = 0;
    while (used < bytes.length) {
      const { bytesRead } = await handle.read(bytes, used, bytes.length - used, null);
      if (!bytesRead) break;
      used += bytesRead;
    }
    if (used > maximum) throw new Error('oversized resource reading');
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used));
  } finally { await handle.close(); }
}

export function resourceExecutionStatus(platform = process.platform) {
  return {
    enforced: false,
    reason: platform === 'linux'
      ? 'linux: T3 launch has no per-job cgroup assignment, descendant scope or verified drain contract'
      : `${platform}: native host resource accounting and per-job execution enforcement are unsupported`,
  };
}

export async function readHostResourceCapacity(deps = {}) {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') throw new Error(`resource-host-unsupported:${platform}: native PID headroom telemetry unavailable`);
  const read = async (file) => {
    try {
      const maximum = file === '/proc/self/mountinfo' ? 1024 * 1024 : 65536;
      const value = deps.readFile ? await deps.readFile(file, 'utf8') : await readBoundedResourceText(file, maximum);
      if (typeof value !== 'string' || Buffer.byteLength(value) > maximum) throw new Error('invalid or oversized reading');
      return value.trim();
    } catch (e) { throw new Error(`resource-host-unknown:${file}: ${e.message}`); }
  };
  const membership = await read('/proc/self/cgroup');
  if (!/^0::\/[^\n]*$/.test(membership)) throw new Error('resource-host-unsupported: Linux requires unified cgroup v2 membership');
  const group = membership.slice(3);
  if (group !== path.posix.normalize(group) || group.split('/').some((s) => s === '.' || s === '..')) throw new Error('invalid cgroup membership path');
  const mounts = (await read('/proc/self/mountinfo')).split('\n').filter((line) => line.includes(' - cgroup2 '));
  if (mounts.length !== 1) throw new Error('resource-host-unknown: unique cgroup v2 mount required');
  const fields = mounts[0].split(' ');
  // A subtree mount hides ancestor limits. Do not qualify that partial view.
  if (fields[3] !== '/' || !fields[4]?.startsWith('/') || /\\/.test(fields[4])) throw new Error('resource-host-unsupported: hidden or escaped cgroup mount ancestry');
  const mount = fields[4];
  const parallelism = (deps.availableParallelism ?? os.availableParallelism)();
  const freeMemory = (deps.freemem ?? os.freemem)();
  const load = (deps.loadavg ?? os.loadavg)()[0];
  if (!amount(parallelism) || parallelism === 0 || !amount(freeMemory) || !Number.isFinite(load) || load < 0) throw new Error('resource-host-unknown: invalid OS cpu or RAM telemetry');
  const tasks = (await read('/proc/loadavg')).match(/^\S+ \S+ \S+ \d+\/(\d+) \d+$/);
  if (!tasks) throw new Error('invalid OS task count');
  const currentTasks = integer(tasks[1], 'OS task count', true);
  const threadsMax = integer(await read('/proc/sys/kernel/threads-max'), 'threads-max', true);
  const pidMax = integer(await read('/proc/sys/kernel/pid_max'), 'pid_max', true);
  const processLimits = (await read('/proc/self/limits')).match(/^Max processes[ \t]+(unlimited|\d+)[ \t]+(unlimited|\d+)[ \t]+processes[ \t]*$/m);
  if (!processLimits) throw new Error('resource-host-unknown: missing Max processes limit');
  // Global tasks overestimate real-UID tasks, so this also conservatively bounds RLIMIT_NPROC.
  const userLimit = processLimits[1] === 'unlimited' ? Infinity : integer(processLimits[1], 'Max processes');
  const hardUserLimit = processLimits[2] === 'unlimited' ? Infinity : integer(processLimits[2], 'Max processes hard limit');
  if (userLimit > hardUserLimit) throw new Error('invalid Max processes limits');
  // Linux skips the first 300 PID numbers after wraparound; do not promise those slots.
  let pids = Math.max(0, Math.min(threadsMax, Math.max(0, pidMax - 300), userLimit) - currentTasks);
  let ramBytes = freeMemory;
  let cpu = parallelism;
  let relative = group.slice(1);
  if (relative.split('/').length > 128) throw new Error('resource-host-unknown: cgroup ancestry too deep');
  // The unified root has no cpu.max, memory.max or pids.max; OS limits bound it.
  while (relative) {
    const base = path.join(mount, relative);
    const maxPids = limit(await read(path.join(base, 'pids.max')), 'pids.max');
    const usedPids = integer(await read(path.join(base, 'pids.current')), 'pids.current');
    pids = Math.min(pids, Math.max(0, maxPids - usedPids));
    const maxMemory = limit(await read(path.join(base, 'memory.max')), 'memory.max');
    const usedMemory = integer(await read(path.join(base, 'memory.current')), 'memory.current');
    ramBytes = Math.min(ramBytes, Math.max(0, maxMemory - usedMemory));
    const quota = (await read(path.join(base, 'cpu.max'))).split(' ');
    if (quota.length !== 2) throw new Error('invalid cpu.max');
    const period = integer(quota[1], 'cpu.max period', true);
    cpu = Math.min(cpu, quota[0] === 'max' ? Infinity : integer(quota[0], 'cpu.max quota', true) / period);
    relative = path.posix.dirname(relative);
    if (relative === '.') relative = '';
  }
  // Membership changes invalidate the ancestor snapshot. This is still accounting, not a reservation.
  if (await read('/proc/self/cgroup') !== membership) throw new Error('resource-host-unknown: cgroup membership changed during sampling');
  return { cpu: Math.max(0, Math.floor(cpu - load)), ramBytes, pids };
}
