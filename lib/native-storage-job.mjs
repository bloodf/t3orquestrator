import { spawnSync } from 'node:child_process';
import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { importGatePack } from './native-storage-git.mjs';
import { createGit } from './git.mjs';
import { defaultRun, runGate } from './gate.mjs';
import { gateEnv } from './gate-env.mjs';
import { consumeStorageResultHeader } from './native-storage-result.mjs';

const HEADER_BYTES = 32767;
const GIT_BYTES = 1024 * 1024;
const MAX_PACK = 1024 * 1024 * 1024;
const KEYS = ['input', 'targetDirectory', 'headSha', 'baseSha', 'unit', 'checks', 'timeoutMs', 'retry', 'maxInputBytes', 'signal', 'env', 'onOutput'];
const SAFE_ENV = new Set(['CI', 'LANG', 'LC_ALL', 'TZ', 'TERM', 'NO_COLOR', 'NODE_ENV']);
const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
function record(v, keys, label) {
  if (!plain(v) || Object.keys(v).some((k) => !keys.includes(k))) throw new TypeError(`invalid ${label} fields`);
}
function text(v, size, label) {
  if (typeof v !== 'string' || !v.length || v.includes('\0') || Buffer.byteLength(v) > size) throw new TypeError(`invalid ${label}`);
}
function validate(request) {
  record(request, KEYS, 'job');
  const { targetDirectory, headSha, baseSha, unit, checks, input, signal } = request;
  text(targetDirectory, 4096, 'targetDirectory');
  if (!path.isAbsolute(targetDirectory)) throw new TypeError('targetDirectory must be absolute');
  for (const sha of [headSha, baseSha]) if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) throw new TypeError('exact lowercase SHA required');
  record(unit, ['id', 'paths', 'forbidden', 'evidence', 'job'], 'unit');
  text(unit.id, 128, 'unit.id');
  if (unit.job !== undefined) text(unit.job, 128, 'unit.job');
  for (const key of ['paths', 'forbidden']) {
    if (key === 'forbidden' && unit[key] === undefined) continue;
    if (!Array.isArray(unit[key]) || unit[key].length > 128) throw new TypeError(`invalid unit.${key}`);
    for (const glob of unit[key]) text(glob, 1024, `unit.${key}`);
  }
  record(checks, ['setup', 'unit'], 'checks');
  for (const command of [unit.evidence, checks.setup, checks.unit]) if (command !== undefined && command !== null) text(command, 16 * 1024, 'command');
  const timeoutMs = request.timeoutMs ?? 20 * 60 * 1000;
  const maxInputBytes = request.maxInputBytes;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 24 * 60 * 60 * 1000) throw new TypeError('invalid timeoutMs');
  if (!Number.isSafeInteger(maxInputBytes) || maxInputBytes < 1 || maxInputBytes > MAX_PACK) throw new TypeError('invalid maxInputBytes');
  if (request.retry !== undefined && typeof request.retry !== 'boolean') throw new TypeError('invalid retry');
  if (!input || typeof input[Symbol.asyncIterator] !== 'function') throw new TypeError('input must yield pack bytes');
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError('invalid signal');
  if (request.onOutput !== undefined && typeof request.onOutput !== 'function') throw new TypeError('invalid onOutput');
  const env = request.env ?? {};
  record(env, [...SAFE_ENV], 'env');
  for (const value of Object.values(env)) text(value, 1024, 'environment value');
  const { input: _input, signal: _signal, ...spec } = request;
  if (Buffer.byteLength(JSON.stringify(spec)) > HEADER_BYTES) throw new TypeError('job spec exceeded limit');
  return { timeoutMs, maxInputBytes, env };
}

/** Trusted runtime only. Outer containment owns quota, cancellation and final drain proof. */
export async function runStorageGateJob(request) {
  const { timeoutMs, env } = validate(request);
  const { input, targetDirectory, headSha, baseSha, unit, checks, maxInputBytes, signal, retry = true } = request;
  const admitted = await importGatePack({ input, targetDirectory, headSha, baseSha, maxInputBytes, signal });
  const root = admitted.directory;
  const home = path.join(root, 'private-home');
  const tmp = path.join(root, 'private-tmp');
  await mkdir(home, { mode: 0o700 });
  await mkdir(tmp, { mode: 0o700 });
  // Explicit undefined values remove inherited redirects and credentials in spawn's environment.
  const cleanEnv = {
    ...Object.fromEntries(Object.keys(process.env).map((k) => [k, undefined])),
    PATH: '/usr/local/lib/orq/runtime/bin:/usr/bin:/bin', HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    XDG_CONFIG_HOME: home, XDG_CACHE_HOME: path.join(home, 'cache'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: '', LC_ALL: 'C', ...env,
  };
  const gitPath = await realpath('/usr/bin/git');
  const exec = (_cmd, args, options = {}) => {
    signal?.throwIfAborted();
    const r = spawnSync(gitPath, ['-c', 'core.attributesFile=/dev/null', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
      cwd: options.cwd, env: cleanEnv, encoding: 'utf8', timeout: Math.min(timeoutMs, 60000), maxBuffer: GIT_BYTES,
    });
    if (r.error) throw new Error(`private Git failed: ${r.error.code ?? 'execution error'}`);
    return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
  };
  const call = (args) => {
    const r = exec('git', args, { cwd: root });
    if (r.code !== 0) throw new Error(`private Git ${args[0]} failed`);
    return r.stdout;
  };
  // Inspect committed trees before worktree add can invoke checkout conversion.
  for (const sha of new Set([baseSha, headSha])) {
    for (const entry of call(['ls-tree', '-rz', sha]).split('\0').filter(Boolean)) {
      const split = entry.indexOf('\t');
      const [mode, type, oid] = entry.slice(0, split).split(' ');
      const name = entry.slice(split + 1);
      if (mode === '160000' || path.posix.basename(name) === '.gitmodules') throw new Error('submodules are unsupported');
      if (path.posix.basename(name) === '.gitattributes') {
        if (type !== 'blob' || mode === '120000') throw new Error('unsupported .gitattributes');
        const attributes = call(['cat-file', 'blob', oid]);
        if (/(?:^|\s)[-!]?filter(?:=|\s|$)|\[attr\]|\blfs\b/m.test(attributes)) throw new Error('external filter/LFS attributes are unsupported');
      }
    }
  }
  const git = createGit({ exec });
  const workDir = path.join(root, '.orq', 'gate', 'storage-job');
  const logFile = path.join(root, 'gate.log');
  await mkdir(path.join(root, '.orq', 'units', 'storage-job'), { recursive: true, mode: 0o700 });
  const internalEnv = await gateEnv({ git, cwd: root, id: 'storage-job', attempt: 1, baseSha, headSha, job: unit.job, final: unit.id === 'integration' });
  const result = await runGate({
    repo: root, headSha, baseSha, unit, checks, git, workDir, logFile, timeoutMs, retry, onOutput: request.onOutput,
    share: { paths: [], unit: null }, env: { ...cleanEnv, ...internalEnv },
    run: async (command, options) => {
      signal?.throwIfAborted();
      const r = await defaultRun(command, options);
      signal?.throwIfAborted();
      return r;
    },
    // No verifier: this live job cannot attest its own complete descendant drain.
  });
  signal?.throwIfAborted();
  return { ...result, materialized: result.steps.length > 0, directory: root, workDir, logFile,
    exitCode: result.verdict === 'pass' ? 0 : 1, authoritative: false, outerScopeRequired: true };
}

async function readRequest(input, targetDirectory) {
  const iterator = input[Symbol.asyncIterator]();
  let header = Buffer.alloc(0);
  for (;;) {
    const { value, done } = await iterator.next();
    if (done) throw new Error('missing JSON header newline');
    if (!(value instanceof Uint8Array)) throw new TypeError('input must yield bytes');
    const chunk = Buffer.from(value);
    const newline = chunk.indexOf(10);
    const size = newline < 0 ? chunk.length : newline;
    if (header.length + size > HEADER_BYTES + 512) throw new Error('JSON header exceeded limit');
    header = Buffer.concat([header, chunk.subarray(0, size)]);
    if (newline < 0) continue;
    const request = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(header));
    const sign = consumeStorageResultHeader(request);
    record(request, KEYS.filter((k) => !['input', 'signal', 'targetDirectory', 'onOutput'].includes(k)), 'header');
    if (targetDirectory === '/work/repo' && await realpath('/work') !== '/work') throw new Error('CLI requires private /work');
    async function* pack() {
      try {
        if (newline + 1 < chunk.length) yield chunk.subarray(newline + 1);
        for (;;) { const next = await iterator.next(); if (next.done) return; yield next.value; }
      } finally { try { Promise.resolve(iterator.return?.()).catch(() => {}); } catch {} }
    }
    return { request: { ...request, targetDirectory, input: pack() }, sign };
  }
}

// Only this immutable controller signs the full result after the mandatory gate.
// targetDirectory is a callable-main test seam, never a CLI/header/environment option.
export async function main({ input = process.stdin, output = process.stdout, targetDirectory = '/work/repo' } = {}) {
  try {
    const { request, sign } = await readRequest(input, targetDirectory);
    const result = await runStorageGateJob({ ...request, onOutput: (chunk) => output.write(chunk) });
    output.write(sign(result));
    return result.exitCode;
  } catch (error) {
    // JSON parser errors can quote the input header, which contains the secret.
    const name = /^native-storage-result-[a-z-]+$/.test(error.message) ? error.message : 'native-storage-job-failed';
    output.write(`${JSON.stringify({ error: name, exitCode: 1, authoritative: false, outerScopeRequired: true })}\n`);
    return 1;
  } finally {
    input.destroy?.();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.execArgv.includes('--disable-sigusr1')) {
    process.stderr.write('native-storage-signer-debugger-not-disabled\n');
    process.exitCode = 125;
  } else {
    const ignore = () => {};
    process.on('SIGUSR1', ignore);
    try { process.exitCode = await main(); }
    finally { process.removeListener('SIGUSR1', ignore); }
  }
}
