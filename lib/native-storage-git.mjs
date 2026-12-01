import { spawn } from 'node:child_process';
import { mkdir, realpath, lstat, readdir, access } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { HARDEN } from './git.mjs';

const OUTPUT_LIMIT = 64 * 1024;
const ENV = Object.freeze({
  PATH: '/usr/bin:/bin',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_NO_REPLACE_OBJECTS: '1', GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  GIT_ALLOW_PROTOCOL: '', LC_ALL: 'C',
});

// Cancellation must not wait for an uncooperative AsyncIterable's pending next().
async function* chunks(input, signal) {
  const iterator = input[Symbol.asyncIterator]();
  try {
    while (true) {
      signal.throwIfAborted();
      let abort;
      const cancelled = new Promise((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
      });
      let item;
      try { item = await Promise.race([iterator.next(), cancelled]); }
      finally { signal.removeEventListener('abort', abort); }
      if (item.done) return;
      if (!(item.value instanceof Uint8Array)) throw new TypeError('pack input must yield bytes');
      yield item.value;
    }
  } finally {
    if (input instanceof Readable) input.destroy();
    // The caller owns the producer. Do not await arbitrary producer teardown.
    try { Promise.resolve(iterator.return?.()).catch(() => {}); } catch {}
  }
}

async function run(git, cwd, args, { input, maxInputBytes, signal } = {}) {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const child = spawn(git, [...HARDEN, '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], {
    cwd, env: ENV, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let failure;
  const fail = (error) => {
    failure ??= error;
    controller.abort(error);
    child.stdin.destroy();
    child.kill('SIGKILL');
  };
  const abort = () => fail(signal.reason);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const output = [[], []];
  for (const [i, stream] of [child.stdout, child.stderr].entries()) {
    let size = 0;
    stream.on('data', (chunk) => {
      size += chunk.length;
      if (size > OUTPUT_LIMIT) fail(new Error('Git output exceeded limit'));
      else output[i].push(chunk);
    });
  }
  child.on('error', fail);
  // Attach before pumping so every failure waits until the owned child is reaped.
  const closed = new Promise((resolve) => child.once('close', (code) => {
    if (input && !child.stdin.writableFinished) fail(new Error('Git closed before pack input finished'));
    resolve(code);
  }));
  let bytes = 0;
  const pumped = input ? pipeline(
    Readable.from(chunks(input, controller.signal), { objectMode: false, highWaterMark: 16 * 1024 }),
    new Transform({
      highWaterMark: 16 * 1024,
      transform(chunk, encoding, callback) {
        if (chunk.length > maxInputBytes - bytes) return callback(new Error('pack input exceeded maxInputBytes'));
        bytes += chunk.length;
        callback(null, chunk);
      },
    }),
    child.stdin,
    { signal: controller.signal },
  ).catch(fail) : Promise.resolve(child.stdin.end());
  // Ignore pipe errors only after recording them; non-streaming commands have no payload.
  child.stdin.on('error', fail);
  try {
    const code = await closed;
    await pumped;
    if (failure) throw failure;
    if (code !== 0) throw new Error(`Git ${args[0]} failed (exit ${code})`);
    signal?.throwIfAborted();
    return Buffer.concat(output[0]).toString('utf8').trim();
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

async function absent(file) {
  try { await lstat(file); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  throw new Error('private Git repository contains a forbidden shared-state path');
}

async function privateFiles(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    const stat = await lstat(file);
    if (stat.isDirectory()) await privateFiles(file);
    else if (!stat.isFile() || stat.nlink !== 1) throw new Error('private Git files must not be links');
  }
}

/**
 * Import raw, complete SHA-1 pack bytes into a fresh, object-only repository.
 * No checkout or filters run. Failed scratch stays for the outer quota owner.
 * This does not provide quota, cgroup containment, or native-scope proof.
 * The caller must protect the target parent against concurrent replacement.
 */
export async function importGatePack({ input, targetDirectory, headSha, baseSha, maxInputBytes, signal }) {
  if (![headSha, baseSha].every((sha) => typeof sha === 'string' && /^[0-9a-fA-F]{40}$/.test(sha))) {
    throw new TypeError('headSha and baseSha must be exact 40-hex SHAs');
  }
  if (!Number.isSafeInteger(maxInputBytes) || maxInputBytes <= 0) {
    throw new TypeError('maxInputBytes must be a positive safe integer');
  }
  if (!input || typeof input[Symbol.asyncIterator] !== 'function') throw new TypeError('input must be an AsyncIterable of bytes');
  if (typeof targetDirectory !== 'string' || !path.isAbsolute(targetDirectory)) throw new TypeError('targetDirectory must be absolute');
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError('signal must be an AbortSignal');
  signal?.throwIfAborted();
  headSha = headSha.toLowerCase();
  baseSha = baseSha.toLowerCase();
  // Never trust PATH or inherited Git redirects to choose the executable or store.
  const git = await realpath('/usr/bin/git');
  await access(git);
  const destination = path.resolve(targetDirectory);
  const parent = await realpath(path.dirname(destination));
  const directory = path.join(parent, path.basename(destination));
  await mkdir(directory, { mode: 0o700 }); // Atomic refusal for any existing entry, including a symlink.
  const call = (args, options) => run(git, directory, args, { signal, ...options });
  await call(['init', '--quiet', '--template=', '--object-format=sha1', '--initial-branch=admitted']);
  await call(['index-pack', '--stdin', '--strict'], { input, maxInputBytes });
  for (const sha of [headSha, baseSha]) {
    if (await call(['cat-file', '-t', sha]) !== 'commit') throw new Error('admitted SHA must identify a commit');
  }
  // fsck traverses both histories, including ancestors and trees absent from a shallow pack.
  await call(['fsck', '--strict', '--no-reflogs', '--no-dangling', headSha, baseSha]);
  const headTreeSha = await call(['rev-parse', '--verify', `${headSha}^{tree}`]);
  const baseTreeSha = await call(['rev-parse', '--verify', `${baseSha}^{tree}`]);
  await call(['update-ref', 'refs/gate/base', baseSha]);
  await call(['update-ref', '--no-deref', 'HEAD', headSha]);
  const gitDirectory = await realpath(path.join(directory, '.git'));
  const commonDirectory = await realpath(await call(['rev-parse', '--path-format=absolute', '--git-common-dir']));
  const objectDirectory = await realpath(await call(['rev-parse', '--path-format=absolute', '--git-path', 'objects']));
  if (gitDirectory !== path.join(directory, '.git') || commonDirectory !== gitDirectory || objectDirectory !== path.join(gitDirectory, 'objects')) {
    throw new Error('Git directories must be private to targetDirectory');
  }
  for (const file of ['commondir', 'shallow', 'objects/info/alternates', 'objects/info/http-alternates']) {
    await absent(path.join(gitDirectory, file));
  }
  await privateFiles(gitDirectory);
  signal?.throwIfAborted();
  return { directory, gitDirectory, commonDirectory, objectDirectory, headSha, baseSha, headTreeSha, baseTreeSha, materialized: false };
}
