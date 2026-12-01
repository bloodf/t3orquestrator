// Opt-in reuse of one independently executed check. Never reads author evidence or whole-gate results.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const stable = (value) => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v);
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function checkReuseError(value) {
  if (value === undefined) return null;
  if (!Array.isArray(value)) return 'checks.reuse must be an array';
  const ids = new Set();
  for (const d of value) {
    if (!object(d) || typeof d.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(d.id) || ids.has(d.id)
      || !['unit', 'full'].includes(d.scope) || typeof d.command !== 'string' || !d.command.trim()
      || d.complete !== true || d.deterministic !== true || d.readOnly !== true || d.relocatable !== true
      || !Array.isArray(d.inputs) || !d.inputs.includes('.') || d.inputs.length > 128
      || !d.inputs.every((p) => typeof p === 'string' && p.length > 0 && !path.isAbsolute(p)
        && !p.split(/[\\/]/).some((part) => part === '..' || part === '.git'))
      || !Array.isArray(d.toolchain) || !d.toolchain.length || !d.toolchain.every((p) => typeof p === 'string' && path.isAbsolute(p))) {
      return 'checks.reuse entries need unique id, scope unit/full, explicit command, complete:true, deterministic:true, readOnly:true, relocatable:true, relative required inputs including ".", and absolute toolchain paths';
    }
    ids.add(d.id);
  }
  return null;
}

// shortcut: hash every checkout file, including ignored/generated inputs; symlinks and large trees disable reuse.
// A complete toolchain declaration is an operator contract, not something inferred from shell text.
// deterministic/readOnly declare no network, clock, undeclared external mutable inputs, or outputs needed downstream.
// relocatable declares the result independent of the fresh checkout's absolute pathname.
async function snapshot(root, toolchain) {
  const h = createHash('sha256');
  let bytes = 0;
  let files = 0;
  const deadline = Date.now() + 10000;
  const visit = async (file, label) => {
    if (Date.now() >= deadline) throw new Error('input time budget exceeded');
    const s = await fs.lstat(file);
    if (++files > 100000 || s.isSymbolicLink()) throw new Error('unsupported input');
    h.update(stable([label, s.mode]));
    if (s.isDirectory()) {
      for (const name of (await fs.readdir(file)).sort()) {
        if (label === '.' && name === '.git') continue;
        await visit(path.join(file, name), `${label}/${name}`);
      }
    } else if (s.isFile()) {
      bytes += s.size;
      if (s.size > 256 * 1024 * 1024 || bytes > 512 * 1024 * 1024) throw new Error('input budget exceeded');
      const data = await fs.readFile(file, { signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) });
      if (data.length !== s.size) throw new Error('input changed while reading');
      h.update(hash(data));
    } else throw new Error('unsupported input');
  };
  await visit(root, '.');
  for (const p of [...new Set([process.execPath, '/bin/sh', ...toolchain])].sort()) {
    // Runtime launchers commonly use symlinks. Include their resolved path and target bytes.
    const resolved = await fs.realpath(p);
    h.update(stable([p, resolved]));
    await visit(resolved, `toolchain:${p}`);
  }
  return h.digest('hex');
}

export function createCheckReuse({ root, descriptors, scope, context }) {
  if (!descriptors?.length) return null;
  const error = checkReuseError(descriptors);
  if (error) throw new Error(error);
  return {
    async execute(command, options, run) {
      const descriptor = descriptors.find((d) => d.command === command && d.scope === scope.kind);
      if (!descriptor) return run(command, options);
      const identity = async () => {
        try {
          const git = (args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
            cwd: options.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, maxBuffer: 2 * 1024 * 1024,
          }).trim();
          const tree = git(['rev-parse', 'HEAD^{tree}']);
          if (!/^[a-f0-9]{40,64}$/.test(tree)) return null;
          if (git(['ls-files', '--deleted', '-z'])) return null;
          // Additional literal inputs declare required generated dependencies; absence disables reuse.
          for (const input of descriptor.inputs) await fs.lstat(path.join(options.cwd, input));
          return hash(stable({ version: 1, descriptor, scope, context, tree, commit: git(['rev-parse', 'HEAD']),
            gitConfig: hash(git(['config', '--list', '--null'])),
            inputs: await snapshot(options.cwd, descriptor.toolchain),
            // Persist only a digest. This covers the complete effective environment, including gate variables.
            environment: hash(stable(options.env ?? {})), timeoutMs: options.timeoutMs,
            runtime: [process.version, process.platform, process.arch, os.release(), os.hostname()],
          }));
        } catch { return null; }
      };
      const key = await identity();
      const file = key && path.join(root, `${key}.json`);
      let prior;
      if (file) {
        try {
          const stat = await fs.lstat(file);
          if (stat.isFile() && stat.size <= 16384) prior = JSON.parse(await fs.readFile(file, 'utf8'));
        } catch { /* no usable receipt */ }
      }
      if (key && prior?.version === 1 && prior.key === key && prior.verdict === 'PASS' && prior.complete === true
        && prior.provenance?.kind === 'independent-gate-check' && prior.provenance.scope === stable(scope)
        && prior.provenance.checkId === descriptor.id && prior.provenance.commandDigest === hash(command)
        && typeof prior.provenance.runId === 'string' && Number.isFinite(prior.provenance.finishedAt)
        && await identity() === key) {
        return { code: 0, output: `reused independent check ${descriptor.id} (${key})`, timedOut: false,
          checkReceipt: { key, reused: true, provenance: prior.provenance } };
      }
      // A failure or interrupted execution must never leave a PASS at this identity.
      if (file) await fs.rm(file, { force: true }).catch(() => {});
      const result = await run(command, options);
      if (!key || result.code !== 0 || result.timedOut !== false || typeof result.output !== 'string'
        || result.incomplete || options.logBudget?.incomplete
        || await identity() !== key) return result;
      const provenance = { kind: 'independent-gate-check', scope: stable(scope), checkId: descriptor.id,
        commandDigest: hash(command), runId: randomUUID(), finishedAt: Date.now() };
      const receipt = { version: 1, key, verdict: 'PASS', complete: true, provenance };
      try {
        await fs.mkdir(root, { recursive: true });
        const temp = `${file}.${randomUUID()}.tmp`;
        try { await fs.writeFile(temp, JSON.stringify(receipt), { mode: 0o600 }); await fs.rename(temp, file); }
        finally { await fs.rm(temp, { force: true }); }
      } catch { return result; } // cache failure never changes a check's verdict
      return { ...result, checkReceipt: { key, reused: false, provenance } };
    },
  };
}
