import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { open, statfs, readlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const execute = promisify(execFile);
const CGROUP2 = 0x63677270;
const helper = fileURLToPath(new URL('./native-scope-child.mjs', import.meta.url));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const positive = (n) => Number.isSafeInteger(n) && n > 0;
async function membership(pid) {
  const file = await open(`/proc/${pid}/cgroup`, 'r');
  try {
    const bytes = Buffer.alloc(4097);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead > 4096) throw new Error('membership exceeds bound');
    return bytes.subarray(0, bytesRead).toString('utf8').trim();
  } finally { await file.close(); }
}

async function openCgroup(path) {
  const directory = await open(path, 'r');
  const base = `/proc/self/fd/${directory.fd}`;
  return {
    stat: () => directory.stat(),
    statfs: () => statfs(base),
    // kernfs retains nlink=2 after rmdir. procfs reports the pinned dentry's deletion.
    deletedLink: async () => {
      const link = await readlink(base);
      return link === `${path} (deleted)` ? link : null;
    },
    async read(name) {
      const file = await open(`${base}/${name}`, 'r');
      try {
        const buffer = Buffer.alloc(4097);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        if (bytesRead > 4096) throw new Error('cgroup value exceeds bound');
        return buffer.subarray(0, bytesRead).toString('utf8').trim();
      } finally { await file.close(); }
    },
    close: () => directory.close(),
  };
}

function properties(text) {
  return Object.fromEntries(text.trim().split('\n').map((line) => {
    const at = line.indexOf('=');
    return [line.slice(0, at), line.slice(at + 1)];
  }));
}

function durationMs(text = '') {
  const units = { d: 86400000, h: 3600000, min: 60000, s: 1000, ms: 1, us: 0.001 };
  const parts = [...text.matchAll(/(\d+(?:\.\d+)?)(us|ms|min|s|h|d)/g)];
  if (!parts.length || parts.map((part) => part[0]).join('') !== text.replaceAll(' ', '')) return null;
  const value = parts.reduce((sum, part) => sum + Number(part[1]) * units[part[2]], 0);
  return Number.isSafeInteger(value) ? value : null;
}

// This contains cooperative workloads. A same-UID payload can ask the user manager
// to move itself elsewhere; this is not a sandbox for malicious code.
export async function runNativeScope(command, {
  cwd, env = process.env, prefix = [], timeoutMs, limits, signal,
  maxOutputBytes = 65536, onOutput, onScope, startupMs = 10000, drainMs = 5000,
  io = {},
} = {}) {
  const ops = { spawn, execute, openCgroup, membership, pause, now: Date.now,
    platform: process.platform, uuid: randomUUID, ...io };
  const result = { code: 125, output: '', timedOut: false, scope: null,
    drain: { verified: false, method: 'unverified' } };
  if (ops.platform !== 'linux') return { ...result, error: 'native-scope-unsupported' };
  if (typeof command !== 'string' || !command || !positive(timeoutMs)
      || !positive(limits?.cpuPercent) || !positive(limits?.memoryBytes) || !positive(limits?.pids)
      || timeoutMs > 86400000 || !positive(startupMs) || startupMs > 60000
      || !positive(drainMs) || drainMs > 60000 || !positive(maxOutputBytes)
      || maxOutputBytes > 1024 * 1024 || !Array.isArray(prefix)
      || prefix.some((part) => typeof part !== 'string')) {
    return { ...result, error: 'native-scope-invalid-options' };
  }
  if (signal?.aborted) return { ...result, error: 'native-scope-aborted' };
  const unit = `orq-native-${ops.uuid()}.scope`;
  const runtimeSeconds = Math.ceil((timeoutMs + startupMs + drainMs) / 1000);
  if (!/^orq-native-[a-zA-Z0-9-]+\.scope$/.test(unit)) return { ...result, error: 'native-scope-invalid-identity' };
  const control = (args) => ops.execute('systemctl', ['--user', ...args], {
    timeout: Math.min(2000, drainMs), killSignal: 'SIGKILL', maxBuffer: 16384, encoding: 'utf8',
    env: process.env,
  });
  const show = async () => properties((await control(['show', unit,
    '--property=Id,InvocationID,ControlGroup,ActiveState,SubState,MemoryMax,MemorySwapMax,TasksMax,CPUQuotaPerSecUSec,RuntimeMaxUSec,KillSignal,KillMode'])).stdout);
  let child, group, identity, released = false, controlBuffer = '', tail = Buffer.alloc(0);
  let helperPid;
  let ready = false, exited = false, failed = false, payloadCode, aborted = false;
  const abort = () => { aborted = true; };
  signal?.addEventListener('abort', abort, { once: true });
  const same = (s) => s.dev === identity.dev && s.ino === identity.ino;
  try {
    child = ops.spawn('systemd-run', ['--user', '--scope', '--quiet', `--unit=${unit}`,
      `--property=MemoryMax=${limits.memoryBytes}`, '--property=MemorySwapMax=0', `--property=TasksMax=${limits.pids}`,
      `--property=CPUQuota=${limits.cpuPercent}%`, '--property=CPUQuotaPeriodSec=100ms',
      `--property=RuntimeMaxSec=${runtimeSeconds}s`,
      '--property=KillMode=control-group', '--property=KillSignal=SIGKILL', process.execPath, helper], {
      cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.on('error', () => { failed = true; });
    child.on('exit', () => { exited = true; });
    child.stdin.on('error', () => { failed = true; });
    child.stdout.on('data', (chunk) => {
      if (controlBuffer.length + chunk.length > 4096) { failed = true; return; }
      controlBuffer += chunk.toString('utf8');
      let end;
      while ((end = controlBuffer.indexOf('\n')) >= 0) {
        const line = controlBuffer.slice(0, end);
        controlBuffer = controlBuffer.slice(end + 1);
        try {
          const message = JSON.parse(line);
          if (message.type === 'ready' && !ready && positive(message.pid)) {
            helperPid = message.pid;
            ready = true;
          }
          else if (message.type === 'exit' && released && Number.isInteger(message.code)
              && message.code >= 0 && message.code <= 255) payloadCode = message.code;
          else failed = true;
        } catch { failed = true; }
      }
    });
    child.stderr.on('data', (chunk) => {
      // Suppress systemd diagnostics before release. They can include local paths.
      if (!released) return;
      const suffix = chunk.subarray(-maxOutputBytes);
      tail = Buffer.concat([tail.subarray(Math.max(0, tail.length - (maxOutputBytes - suffix.length))), suffix]);
      try { onOutput?.(chunk); } catch { failed = true; }
    });
    const startupEnd = ops.now() + startupMs;
    while (!ready && !failed && !exited && !aborted && ops.now() < startupEnd) await ops.pause(20);
    if (!ready || failed || exited || aborted) throw new Error('native-scope-start-failed');
    const state = await show();
    if (state.Id !== unit || !/^[a-f0-9]{32}$/.test(state.InvocationID || '')
        || state.ActiveState !== 'active' || !state.ControlGroup?.startsWith('/')) {
      throw new Error('native-scope-identity-failed');
    }
    const segments = state.ControlGroup.split('/').slice(1);
    if (segments.some((part) => !part || part === '.' || part === '..')
        || segments.at(-1) !== unit) throw new Error('native-scope-identity-failed');
    group = await ops.openCgroup(`/sys/fs/cgroup${state.ControlGroup}`);
    const stat = await group.stat();
    identity = { dev: stat.dev, ino: stat.ino };
    if (!stat.isDirectory() || (await group.statfs()).type !== CGROUP2 || stat.nlink === 0) {
      throw new Error('native-scope-cgroup-failed');
    }
    result.scope = { unit, invocationId: state.InvocationID, controlGroup: state.ControlGroup,
      cgroupIdentity: identity, limits: { ...limits }, runtimeMaxMs: runtimeSeconds * 1000, limitsVerified: false };
    const memory = await group.read('memory.max');
    const swap = await group.read('memory.swap.max');
    const pids = await group.read('pids.max');
    const cpu = (await group.read('cpu.max')).split(/\s+/);
    const quota = Number(cpu[0]), period = Number(cpu[1]);
    if (durationMs(state.RuntimeMaxUSec) !== runtimeSeconds * 1000 || state.KillSignal !== '9' || state.KillMode !== 'control-group'
        || memory !== String(limits.memoryBytes) || swap !== '0' || state.MemorySwapMax !== '0' || pids !== String(limits.pids)
        || !positive(quota) || period !== 100000 || quota !== limits.cpuPercent * 1000
        || state.MemoryMax !== memory || state.TasksMax !== pids
        || await ops.membership(helperPid) !== `0::${state.ControlGroup}`
        || !same(await group.stat()) || (await show()).InvocationID !== state.InvocationID) {
      throw new Error('native-scope-limits-failed');
    }
    result.scope.limitsVerified = true;
    // The admitted gate persists identity before any command can execute.
    await onScope?.(structuredClone(result.scope));
    if (failed || exited || aborted || signal?.aborted) throw new Error('native-scope-aborted');
    if (failed || exited || aborted || signal?.aborted) throw new Error('native-scope-aborted');
    const instruction = JSON.stringify({ command, prefix, env }) + '\n';
    if (Buffer.byteLength(instruction) > 1024 * 1024) throw new Error('native-scope-input-too-large');
    released = true;
    child.stdin.write(instruction);
    const end = ops.now() + timeoutMs;
    while (payloadCode === undefined && !failed && !exited && !aborted && ops.now() < end) await ops.pause(20);
    if (payloadCode !== undefined && !failed && !aborted) result.code = payloadCode;
    else {
      result.timedOut = ops.now() >= end;
      result.error = result.timedOut ? 'native-scope-timeout' : 'native-scope-interrupted';
    }
  } catch (error) {
    result.error = /^native-scope-[a-z-]+$/.test(error.message) ? error.message : 'native-scope-failed';
  } finally {
    signal?.removeEventListener('abort', abort);
    // Kill the cgroup, including descendants that created a new session.
    try { await control(['kill', '--kill-whom=all', '--signal=SIGKILL', unit]); } catch { /* proof below decides */ }
    try { await control(['stop', unit]); } catch { /* proof below decides */ }
    if (group && identity && result.scope) {
      const end = ops.now() + drainMs;
      do {
        try {
          const stat = await group.stat();
          if (!same(stat)) break;
          const deletedLink = await group.deletedLink?.();
          if (stat.nlink === 0 || deletedLink) {
            // A pinned cgroup-v2 directory can only be removed once it is empty.
            result.drain = { verified: true, method: 'cgroup-v2-removed', ...result.scope,
              evidence: { fsType: CGROUP2, dev: stat.dev, ino: stat.ino, nlink: stat.nlink,
                ...(deletedLink ? { deletedLink } : {}) } };
            break;
          }
          const events = await group.read('cgroup.events');
          if (/^populated 0$/m.test(events)) {
            result.drain = { verified: true, method: 'cgroup-v2-populated-zero', ...result.scope,
              evidence: { fsType: CGROUP2, dev: stat.dev, ino: stat.ino, events } };
            break;
          }
        } catch { /* absence/errors are never proof */ }
        await ops.pause(20);
      } while (ops.now() < end);
    }
    await group?.close().catch(() => {});
    child?.stdin.destroy();
    child?.stdout.destroy();
    child?.stderr.destroy();
    // This only reaps the local launcher; it never counts as scope drain proof.
    if (child && !exited) child.kill('SIGKILL');
  }
  result.output = tail.toString('utf8');
  if (!result.drain.verified) {
    result.code = 125;
    result.error = 'native-scope-drain-unverified';
  }
  return result;
}
