import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { matchesAny } from './glob.mjs';
import { isDependencyFile } from './share.mjs';
import { scanDiff } from './scan.mjs';
import { lastSafeLine } from './gaterun.mjs';
import { inFreshCheckout } from './gate-checkout.mjs';
import { ORQ_VARS } from './gate-env.mjs';
import { runNativeScope } from './native-scope.mjs';

const SHA = /^[0-9a-f]{40}$/;
const KILL_GRACE_MS = 2000;
const DRAIN_MS = 500;
const TAIL_BYTES = 64 * 1024;
const STEP_TAIL_BYTES = 16 * 1024;
const lastLines = (text, n, bytes = TAIL_BYTES) => {
  const buffer = Buffer.from(text.slice(-bytes));
  let start = Math.max(0, buffer.length - bytes);
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start++;
  return buffer.subarray(start).toString('utf8').split('\n').slice(-n).join('\n');
};

function killGroup(child, signal) {
  try {
    if (process.platform === 'win32') child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch (e) {
    // ESRCH: the group is gone. EPERM: on macOS, kill(-pgid) fails with EPERM when every process left in the
    // group is a zombie (exited, not yet reaped); seen in about 1 run in 8 of the timeout test. It cannot hide a
    // live child of ours: kill() on a group succeeds if it signals any member, and a live process with our uid
    // is always signallable. Only a live member running as another user (a setuid program) would also give
    // EPERM, and orq could not kill that one anyway. Untested: the zombie window cannot be produced on demand.
    if (e.code !== 'ESRCH' && e.code !== 'EPERM') throw e;
  }
}

/**
 * Run a shell command line. When the step ends (exit, timeout or leftover children after exit)
 * every process in its process group is killed, so a step cannot leave a service running.
 */
const MAX_LOG_BYTES = 64 * 1024 * 1024; // a runaway logger must not fill the disk

// Best effort: a log that cannot be written never stops a step. Returns false once nothing more goes to it.
function appendLog(logFile, data) {
  try { fs.appendFileSync(logFile, data); return true; } catch { return false; }
}

// One budget belongs to the attempt, including step headers and retries. Keep the prefix plus a marker.
function budgetLog(logFile, data, budget, onOutput) {
  if ((!logFile && !onOutput) || budget.stopped) return;
  const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const kept = chunk.subarray(0, budget.remaining);
  budget.remaining -= kept.length;
  if (kept.length && logFile && !appendLog(logFile, kept)) { budget.stopped = true; budget.incomplete = true; }
  if (kept.length && onOutput) {
    try { onOutput(kept); } catch { budget.stopped = true; budget.incomplete = true; }
  }
  if (kept.length < chunk.length && !budget.stopped) {
    if (logFile) appendLog(logFile, '\n== log truncated\n');
    budget.stopped = true;
    budget.incomplete = true;
  }
}

// the parent's environment without orq's own gate variables: a stale list must never reach another gate
const inherited = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !ORQ_VARS.includes(k) && k !== 'ORQ_GATE_LEASE'));

// The verifier closes over actual executions, never writable receipt claims.
export function createNativeGateRunner(limits, { signal, onScope, execute = runNativeScope } = {}) {
  const executions = [];
  let pending = 0, uncertain = false;
  const drained = () => !pending && !uncertain;
  return {
    drained,
    async run(command, options) {
      if (uncertain || signal?.aborted) return { code: 125, output: '', timedOut: false, error: 'native gate stopped; prior scope requires reconciliation' };
      pending++;
      const logBudget = options.logBudget ?? { remaining: MAX_LOG_BYTES };
      try {
        const r = await execute(command, {
          ...options, env: { ...inherited(), ...options.env }, limits, signal, onScope,
          onOutput: (chunk) => budgetLog(options.logFile, chunk, logBudget),
        });
        executions.push(structuredClone({ scope: r.scope, drain: r.drain, error: r.error }));
        if (!r.drain?.verified) uncertain = true;
        return { ...r, code: r.scope?.limitsVerified && r.drain?.verified ? r.code : 125 };
      } catch (error) { uncertain = true; throw error; }
      finally { pending--; }
    },
    async verifyArtifactScope({ identity, state, challenge }) {
      if (!drained()) return null;
      return {
        challenge, artifactId: identity.id, path: identity.path, commit: identity.commit,
        owner: identity.owner, directory: state.directory,
        readerIds: Object.keys(state.readers).sort(), scope: 'complete', terminated: true,
        executions: structuredClone(executions),
      };
    },
  };
}

// prefix: an argv run in front of the step's shell (gate-priority.mjs: ionice/nice, taskpolicy); [] or unset: none
export function defaultRun(command, {
  cwd, timeoutMs, logFile, maxLogBytes = MAX_LOG_BYTES, logBudget = { remaining: maxLogBytes }, env, prefix = [], onOutput,
}) {
  return new Promise((resolve) => {
    const opts = {
      detached: true, cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...inherited(), ...env },
    };
    const child = prefix.length
      ? spawn(prefix[0], [...prefix.slice(1), '/bin/sh', '-c', command], opts)
      : spawn(command, { ...opts, shell: true });
    let buf = Buffer.alloc(0);
    let timedOut = false;
    let done = false;
    const timers = [];
    const collect = (chunk) => {
      if (done) return; // late output from a finished step belongs to no step
      budgetLog(logFile, chunk, logBudget, onOutput);
      // Copy only the bounded suffix, so no slice retains a large backing buffer.
      const suffix = chunk.subarray(-TAIL_BYTES);
      buf = Buffer.concat([buf.subarray(Math.max(0, buf.length - (TAIL_BYTES - suffix.length))), suffix]).subarray(-TAIL_BYTES);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const finish = (code) => {
      if (done) return;
      done = true;
      timers.forEach(clearTimeout);
      if (child.pid) killGroup(child, 'SIGKILL'); // whatever the step started in the background dies with it
      resolve({ code: code ?? 1, output: lastLines(buf.toString('utf8').replace(/\n$/, ''), 200), timedOut });
    };
    timers.push(setTimeout(() => {
      timedOut = true;
      killGroup(child, 'SIGTERM');
      timers.push(setTimeout(() => killGroup(child, 'SIGKILL'), KILL_GRACE_MS));
    }, timeoutMs));
    child.on('error', (e) => { collect(Buffer.from(`${e.message}\n`)); finish(1); });
    child.on('exit', (code) => timers.push(setTimeout(() => finish(code), DRAIN_MS))); // children may hold the pipes
    child.on('close', (code) => finish(code));
  });
}

// `forbidden` is the fence: a change there fails. A file outside `paths` that nothing forbids is passed and flagged:
// workers stopped to ask for such files and every request was granted, so refusing them only cost a round trip.
function pathFindings(files, unit) {
  const forbidden = unit.forbidden ?? []; // optional in the plan
  const hit = (f) => forbidden.length > 0 && matchesAny(f.path, forbidden);
  const unique = (list) => [...new Set(list.map((f) => f.path))];
  const outside = files.filter((f) => !hit(f) && !matchesAny(f.path, unit.paths));
  // the worktree links the main checkout's node_modules unless `paths` cover these files, so they stay fenced
  return {
    forbidden: unique(files.filter(hit)),
    dependencies: unique(outside.filter((f) => isDependencyFile(f.path))),
    outside: unique(outside.filter((f) => !isDependencyFile(f.path))),
  };
}

const listPaths = (paths) => (paths.length > 5
  ? `${paths.slice(0, 5).join(', ')} +${paths.length - 5} more`
  : paths.join(', '));

function requireSha(name, value) {
  if (typeof value !== 'string' || !SHA.test(value)) throw new Error(`${name} must be a full commit SHA`);
}

/**
 * Judge the committed bytes of `headSha` against `baseSha`. `checks.setup` runs in the same fresh
 * checkout as the evidence, but each step's processes are killed when the step ends, so a setup
 * step must not leave a service running for the steps that follow.
 */
export async function runGate({
  repo, baseSha, headSha, unit, checks, git, run, workDir, now = Date.now, timeoutMs = 20 * 60 * 1000, share = { paths: [], unit: null },
  retry = true, // false: a failing evidence or check step is not run again (setup always is)
  maxLogBytes = MAX_LOG_BYTES,
  logFile, // when set, every step's whole output is appended there, under a `== <step>` line
  onOutput, // bounded prefix streamed outside a disposable filesystem before teardown
  env, // added to every step's environment (gate-env.mjs)
  depCache = null, // dep-cache.mjs: a setup of only pnpm installs is skipped when the cache has its node_modules
  checkReuse = null, // exact-input receipts for explicit independent checks only
  verifyArtifactScope, // host proof of complete descendant drain, absent by default
}) {
  requireSha('baseSha', baseSha);
  requireSha('headSha', headSha);
  const failures = [];
  const flags = [];
  const logBudget = { remaining: maxLogBytes };
  const steps = [];
  let setupFailed = false; // a project-level fact, not a defect of the unit: the scheduler asks the orchestrator
  let cleanup = null; // why the gate's checkout is still there, when it could not be removed
  const result = () => {
    const proved = Boolean(unit.evidence || checks.unit);
    const verdict = failures.length > 0 ? 'fail' : proved ? 'pass' : 'no-evidence';
    return { verdict, failures, flags, steps, headSha, ...(setupFailed ? { setupFailed } : {}), ...(cleanup ? { cleanup } : {}), ...(logBudget.incomplete ? { logIncomplete: true } : {}) };
  };

  if (git.commitsAhead(repo, baseSha, headSha) === 0) {
    failures.push(`no commits on top of ${baseSha.slice(0, 12)}`);
    return result();
  }
  const files = git.changedFiles(repo, baseSha, headSha);
  const found = pathFindings(files, unit);
  if (found.forbidden.length > 0) failures.push(`forbidden paths: ${listPaths(found.forbidden)}`);
  if (found.dependencies.length > 0) failures.push(`dependency files outside paths: ${listPaths(found.dependencies)}`);
  if (found.outside.length > 0) flags.push({ kind: 'outside-paths', path: found.outside[0], detail: listPaths(found.outside) });
  flags.push(...scanDiff({
    addedLines: git.addedLines(repo, baseSha, headSha),
    removedLines: git.removedLines(repo, baseSha, headSha),
    changedFiles: files,
    evidence: unit.evidence,
  }));
  if (failures.length > 0) return result();

  let checkout = workDir; // where the steps run: set once the checkout exists (it may be a directory beside workDir)
  const step = async (name, command) => {
    const started = now();
    budgetLog(logFile, `== ${name}\n`, logBudget, onOutput);
    const options = { cwd: checkout, timeoutMs, ...((logFile || onOutput) ? { logFile, logBudget, onOutput } : {}), ...(env ? { env } : {}) };
    // Only the configured checks qualify. Evidence from the author must always execute independently.
    const r = name === 'checks' && checkReuse
      ? await checkReuse.execute(command, { ...options, env: { ...inherited(), ...env } }, run)
      : await run(command, options);
    const tailTruncated = r.output.length > STEP_TAIL_BYTES || Buffer.byteLength(r.output) > STEP_TAIL_BYTES;
    steps.push({ name, code: r.code, durationMs: now() - started, tail: lastLines(r.output, 15, STEP_TAIL_BYTES), ...(tailTruncated ? { tailTruncated: true } : {}), ...(r.checkReceipt ? { checkReceipt: r.checkReceipt } : {}), ...(r.scope ? { execution: { scope: r.scope, drain: r.drain, ...(r.error ? { error: r.error } : {}) } } : {}) });
    return r;
  };
  // run once, retry once on failure; returns an error string or null
  const withRetry = async (label, command, again = retry) => {
    const first = await step(label, command);
    if (first.code === 0 && !first.timedOut) return null;
    if (first.timedOut) return `${label} timed out`;
    if (!again) return `${label} failed (exit ${first.code})`;
    const second = await step(`${label} (retry)`, command);
    if (second.timedOut) return `${label} timed out`;
    if (second.code !== 0) return `${label} failed (exit ${second.code})`;
    flags.push({ kind: 'flaky', path: '', detail: `${label} passed on retry` });
    return null;
  };
  const plan = [
    checks.setup && (async () => {
      const started = now();
      if (depCache?.restore(checkout)) {
        steps.push({
          name: 'setup', code: 0, durationMs: now() - started, tail: `node_modules from the install cache (${depCache.key.slice(0, 12)})`, cached: true,
        });
        budgetLog(logFile, `== setup: node_modules from the install cache (${depCache.key.slice(0, 12)})\n`, logBudget);
        return null;
      }
      const error = await withRetry('setup', checks.setup, true); // an install fails on a network blip: always once more
      if (!error) {
        depCache?.publish(checkout); // never fails the gate
        return null;
      }
      setupFailed = true;
      const last = lastSafeLine(steps.at(-1).tail);
      return last ? `${error}: ${last}` : error;
    }),
    unit.evidence && (() => withRetry('evidence', unit.evidence)),
    checks.unit && (() => withRetry('checks', checks.unit)),
  ].filter(Boolean);
  if (plan.length === 0) return result();

  // Never link when a setup step will run: `npm ci` empties node_modules through a link (tested), which would
  // wipe the main checkout's install. Setup then installs a private copy in the gate's checkout.
  const linked = checks.setup ? { paths: [], unit: null } : share;
  cleanup = await inFreshCheckout({
    git, repo, workDir, sha: headSha, share: linked, verifyArtifactScope,
  }, async (dir) => {
    checkout = dir;
    for (const task of plan) {
      const error = await task();
      if (error) { failures.push(error); break; }
    }
  });
  return result();
}
