import path from 'node:path';
import { runNativeScope } from './native-scope.mjs';
import { createStorageResultAuthority } from './native-storage-result.mjs';

const SHA = /^[0-9a-f]{40}$/;
const HELPER = '/usr/local/libexec/orq/native-storage.py';
const JOB = '/usr/local/lib/orq/runtime/lib/native-storage-job.mjs';
const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;
const positive = (n) => Number.isSafeInteger(n) && n > 0;

// Qualification entry point only. Native T3 placement and gate-run admission are
// separate contracts. One scope encloses the producer and the entire storage job.
export async function runStorageGate({
  repo, headSha, baseSha, runtimeProfile, storage, limits, timeoutMs,
  job, signal, onScope, onOutput, maxLogBytes = 64 * 1024 * 1024,
}, { execute = runNativeScope } = {}) {
  if (typeof repo !== 'string' || !path.isAbsolute(repo) || repo.includes('\0')
      || !SHA.test(headSha ?? '') || !SHA.test(baseSha ?? '')
      || !/^[a-z][a-z0-9-]{0,47}$/.test(runtimeProfile ?? '')
      || !positive(storage?.bytes) || !positive(storage?.inodes)
      || !positive(timeoutMs) || timeoutMs > 86400000
      || !positive(limits?.cpuPercent) || !positive(limits?.memoryBytes) || !positive(limits?.pids)
      || !positive(maxLogBytes) || maxLogBytes > 64 * 1024 * 1024
      || !job || typeof job !== 'object' || Array.isArray(job)) {
    throw new TypeError('invalid bounded storage gate request');
  }
  // Identity belongs to admission, never a potentially conflicting job field.
  if ('headSha' in job || 'baseSha' in job || 'targetDirectory' in job || 'resultAuth' in job) {
    throw new TypeError('job cannot replace admitted Git identity or destination');
  }
  const request = JSON.stringify({ protocol: 'orq-native-storage-v1', runtimeProfile, storage,
    job: { argv: ['/usr/local/lib/orq/runtime/bin/node', '--disable-sigusr1', JOB] } });
  const specification = JSON.stringify({ ...job, headSha, baseSha });
  if (Buffer.byteLength(request) > 65535 || Buffer.byteLength(specification) > 32767) {
    throw new TypeError('storage gate header exceeds bound');
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  const authority = createStorageResultAuthority(JSON.parse(specification), {
    maxLogBytes, onOutput, onInvalid: abort,
    onResult: (result) => { if (result.logIncomplete) abort(); },
  });
  const authenticatedHeader = authority.header();
  const revisions = `${headSha}\n${baseSha}\n`;
  // env -i prevents inherited object stores, replacement refs and user Git config.
  // No bundle, temporary pack, host checkout, or writable dependency share exists.
  const producer = [
    '/usr/bin/env', '-i', 'PATH=/usr/bin:/bin', 'LC_ALL=C',
    'GIT_CONFIG_NOSYSTEM=1', 'GIT_CONFIG_SYSTEM=/dev/null', 'GIT_CONFIG_GLOBAL=/dev/null',
    'GIT_NO_REPLACE_OBJECTS=1', 'GIT_ATTR_NOSYSTEM=1', 'GIT_TERMINAL_PROMPT=0',
    '/usr/bin/git', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'pack.threads=1',
    '-C', repo, 'pack-objects', '--stdout', '--revs',
  ].map(quote).join(' ');
  // Both headers precede the raw pack. Only the fixed installed helper receives
  // sudo. Its profile supplies immutable runtimes and authorizes the caller.
  const command = `{ printf '%s\n' ${quote(request)} ${quote(authenticatedHeader)}; printf '%s' ${quote(revisions)} | ${producer}; } | /usr/bin/sudo -n /usr/bin/python3 -I -B ${HELPER} run`;
  // The parent shell has the header outside the private PID namespace. This is
  // cooperative containment, not protection from hostile same-UID host processes.
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  let out, authenticated;
  try {
    out = await execute(command, {
      cwd: repo, timeoutMs, limits, signal: controller.signal, onScope,
      onOutput: (chunk) => authority.push(chunk),
    });
  } finally {
    signal?.removeEventListener('abort', abort);
    authenticated = authority.finish();
  }
  // Never parse the workload's printed JSON or the native scope's diagnostic tail.
  const gateResult = authenticated.gateResult;
  const mismatch = gateResult && out.code !== gateResult.exitCode;
  const error = authenticated.error || (gateResult?.logIncomplete ? 'native-storage-result-log-incomplete' : null)
    || (mismatch ? 'native-storage-result-exit-mismatch' : null)
    || (!out.scope?.limitsVerified || !out.drain?.verified ? 'native-storage-result-scope-unverified' : null);
  return { ...out, code: error ? 125 : out.code,
    ...(error ? { error } : {}), ...(gateResult ? { gateResult } : {}),
    ...(authenticated.error?.includes('limit') ? { logIncomplete: true } : {}),
    storage: { runtimeProfile, bytes: storage.bytes, inodes: storage.inodes,
      lifetime: 'whole-job', gateIntegrationQualified: false } };
}
