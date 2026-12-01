// Internal: run one gate and write its result atomically. Spawned detached by `orq wait`.
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { runGate, defaultRun, createNativeGateRunner } from '../gate.mjs';
import { runStorageGate } from '../native-storage-run.mjs';
import { createCheckReuse } from '../check-plan.mjs';
import { readBaseline, excuse } from '../baseline.mjs';
import { REPORTING_MS, reportingTimeout } from '../gaterun.mjs';
import { envFiles, gateEnv } from '../gate-env.mjs';
import { createGit, defaultExec as gitExec } from '../git.mjs';
import {
  assertNotArchiving, readState, unitOf, FINAL,
} from '../ledger.mjs';
import {
  loadMachineConfig, loadProjectConfig, DEFAULT_FINAL_TIMEOUT_MINUTES, DEFAULT_UNIT_TIMEOUT_MINUTES,
} from '../config.mjs';
import { gatePrefix } from '../gate-priority.mjs';
import { createDepCache, onlyPnpmInstalls, realKeyOf } from '../dep-cache.mjs';
import { confirmGateLease, processStart, removeGateLease, writeGateLease } from '../leases.mjs';
import { readJson, writeJsonAtomic } from '../store.mjs';
import { withLock } from '../lock.mjs';
import { pnpmInstall } from '../share.mjs';
import {
  depCacheDir, gateFile, gateLeasesDir, gateWorkDir, machineConfigPath, machineLockPath, planPath, projectConfigPath, unitDir,
} from '../paths.mjs';
import { CliError, parseFlags, usage } from './common.mjs';

// A pnpm project's checkout is never linked (share.mjs): without a setup step of its own the gate installs from the
// pnpm store, unless sharing was turned off (`share null`: the gate has always run without dependencies then).
const setupOf = (cwd, config) => config.checks.setup ?? (config.share === null ? null : pnpmInstall(cwd));

async function spec(cwd, id, state, config) {
  if (id === FINAL) {
    return {
      unit: { id, paths: ['**'], forbidden: [], evidence: null },
      baseSha: state.plan.baseSha,
      sinceSha: state.plan.green ?? null, // the last head that passed: the changed-file lists start there
      checks: { setup: setupOf(cwd, config), unit: config.checks.full },
      share: { paths: config.share ?? [], unit: null },
      // capped at a day: past 24.8 days Node runs a timer after 1 ms, and every step would time out at once
      timeoutMs: Math.min(config.finalTimeoutMinutes ?? DEFAULT_FINAL_TIMEOUT_MINUTES, 1440) * 60000,
      // a full suite that failed is not run again to tell flaky from real: that doubled every failed final gate
      // (15-20 minutes in a real project); the playbook has the orchestrator rerun the failing test instead
      retry: false,
    };
  }
  const plan = await readJson(planPath(cwd), null);
  const unit = plan?.units?.find((u) => u.id === id);
  if (!unit) throw new CliError(`gate-run: unit ${id} is not in the plan`);
  const setup = unit.setup === false ? null : setupOf(cwd, config); // the unit opted out of the install step
  return {
    unit, baseSha: unitOf(state, id).baseSha, checks: { setup, unit: config.checks.unit }, share: { paths: config.share ?? [], unit },
    timeoutMs: Math.min(config.unitTimeoutMinutes ?? DEFAULT_UNIT_TIMEOUT_MINUTES, 1440) * 60000,
  };
}

// A final gate that ran out of time is not a verdict on the work: say which setting moves the limit.
function withTimeoutAdvice(result, timeoutMs) {
  const raise = '"orq config set finalTimeoutMinutes <minutes>"';
  const advise = (f) => {
    if (f === 'checks timed out') return `${f} after ${timeoutMs / 60000} min: raise the limit with ${raise} or narrow checks.full, then "orq unit retry integration"`;
    return f.startsWith('setup timed out') ? `${f} (the limit is ${timeoutMs / 60000} min a step; ${raise} raises it)` : f;
  };
  return { ...result, failures: result.failures.map(advise) };
}

async function removeLogs(dir) {
  const names = await fs.readdir(dir).catch(() => []);
  await Promise.all(names.filter((n) => /^head-[0-9a-f]{12}\.log$/.test(n)).map((n) => fs.rm(path.join(dir, n), { force: true }).catch(() => {}))); // never at the cost of the verdict
}

// Legacy result files can predate diagnostic budgets. Read at most 256 KiB before JSON parsing.
async function readBaseResult(file) {
  let handle;
  try {
    handle = await fs.open(file, fsSync.constants.O_RDONLY | fsSync.constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 256 * 1024) return { incomplete: true };
    const buffer = Buffer.alloc(256 * 1024 + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return bytesRead > 256 * 1024 ? { incomplete: true } : JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
  } catch (e) { return e.code === 'ENOENT' ? null : { incomplete: true }; } finally { await handle?.close().catch(() => {}); }
}

// A unit whose checks fail only what the final run on its base head failed is not failed for them (baseline.mjs).
// Never a fix unit: it exists to fix those failures.
async function baselined(cwd, result, s, logFile) {
  if (result.verdict !== 'fail' || s.unit.job === 'fix') return result;
  const at = path.join(unitDir(cwd, FINAL), `head-${s.baseSha.slice(0, 12)}`);
  const base = await readBaseResult(`${at}.json`);
  if (base?.incomplete) return { ...result, baselineIncomplete: true };
  const mine = await readBaseline(logFile, { keepUnnamed: true });
  const theirs = base && await readBaseline(`${at}.log`);
  const out = excuse(result, mine, base && { sha: s.baseSha, result: base, log: theirs });
  return mine?.incomplete || theirs?.incomplete ? { ...out, baselineIncomplete: true } : out;
}

// gateResult is supplied only by the authenticated in-memory storage receiver.
// Workload output and writable result files never enter this conversion.
export function storageGateResult(execution, headSha) {
  const result = execution.gateResult;
  if (!result || result.headSha !== headSha || !['pass', 'fail', 'no-evidence'].includes(result.verdict)
      || !Array.isArray(result.failures) || !Array.isArray(result.flags) || !Array.isArray(result.steps)) {
    return { verdict: 'fail', headSha, flags: [], steps: [],
      failures: [execution.error ?? 'storage gate outcome is incomplete or mismatched'],
      reportingIncomplete: true };
  }
  if (!execution.scope?.limitsVerified || !execution.drain?.verified
      || execution.timedOut || execution.code !== (result.verdict === 'pass' ? 0 : 1)) {
    return { ...result, verdict: 'fail', reportingIncomplete: true,
      failures: [...result.failures, execution.error ?? 'storage scope or teardown outcome is incomplete or mismatched'] };
  }
  const { cleanup: _innerRetention, ...complete } = result;
  return { ...complete, ...(execution.logIncomplete ? { logIncomplete: true } : {}),
    storageExecution: { scope: execution.scope, drain: execution.drain, storage: execution.storage } };
}

export async function gateRun(args, ctx) {
  const { positional } = parseFlags(args, {}, 'gate-run');
  const [id, attemptText, headSha] = positional;
  const attempt = Number(attemptText);
  if (positional.length !== 3 || !Number.isInteger(attempt) || attempt < 1) {
    throw usage('gate-run: usage: gate-run <unit> <attempt> <headSha>');
  }
  await assertNotArchiving(ctx.cwd);
  const leaseId = ctx.env.ORQ_GATE_LEASE;
  let gateLease;
  if (!/^[0-9a-f]{16}$/.test(leaseId ?? '')) throw new CliError('gate-run requires an admitted gate lease; run orq wait', 4);
  await withLock(machineLockPath(ctx.env), async () => {
    const lease = await readJson(path.join(gateLeasesDir(ctx.env), `${leaseId}.json`), null);
    if (!lease || lease.project !== ctx.cwd || lease.unit !== id || (lease.headSha && lease.headSha !== headSha)
      || (lease.pid !== undefined && (lease.pid !== process.pid || (lease.pidStart && lease.pidStart !== processStart(process.pid))))) throw new CliError('gate-run lease does not authorize this project, unit, head and process', 4);
    await confirmGateLease(gateLeasesDir(ctx.env), leaseId, { pid: process.pid, pidStart: processStart(process.pid), startedAt: Date.now() });
    gateLease = lease;
  });
  const controller = new AbortController();
  const abort = () => controller.abort();
  let native;
  let storagePending = false, storageUncertain = false;
  const recordScope = (scope) => withLock(machineLockPath(ctx.env), async () => {
    const file = path.join(gateLeasesDir(ctx.env), `${leaseId}.json`);
    const lease = await readJson(file, null);
    if (!lease?.nativeDrainRequired || lease.pid !== process.pid || lease.pidStart !== processStart(process.pid)) {
      throw new Error('native scope lost its admitted gate owner');
    }
    await writeGateLease(gateLeasesDir(ctx.env), { ...lease, nativeScopes: [...(lease.nativeScopes ?? []), scope] });
  });
  if (gateLease.nativeStorage && !gateLease.nativeDrainRequired) throw new CliError('storage gate lacks native admission', 4);
  if (gateLease.nativeDrainRequired && !gateLease.nativeStorage) {
    native = createNativeGateRunner(gateLease.nativeLimits, {
      signal: controller.signal,
      onScope: recordScope,
    });
  }
  if (gateLease.nativeDrainRequired) {
    process.on('SIGINT', abort);
    process.on('SIGTERM', abort);
  }
  let keepOutput = false;
  try {
    const config = await loadProjectConfig(projectConfigPath(ctx.cwd));
    const s = await spec(ctx.cwd, id, await readState(ctx.cwd), config);
    // a final run keeps its whole output while it runs: the 15 lines in the result rarely name the failing test,
    // and without them the orchestrator reruns the full suite to find it. Kept only when the run failed.
    // A unit gate's output is removed after comparison unless incomplete reporting needs the raw evidence.
    const head = `head-${headSha.slice(0, 12)}`;
    const logFile = id === FINAL ? path.join(unitDir(ctx.cwd, FINAL), `${head}.log`) : gateFile(ctx.cwd, id, attempt, 'output.log');
    await fs.mkdir(path.dirname(logFile), { recursive: true });
    await fs.rm(logFile, { force: true });
    const exec = ctx.deps.gitExec ?? gitExec;
    const git = createGit({ exec });
    const env = gateLease.nativeStorage ? {} : await gateEnv({
      git, cwd: ctx.cwd, id, attempt, baseSha: s.baseSha, headSha, job: s.unit.job, final: id === FINAL, sinceSha: s.sinceSha,
    });
    // machine settings only tune how the gate runs: an unreadable machine config must not cost the verdict
    const machine = await loadMachineConfig(machineConfigPath(ctx.env)).catch(() => ({}));
    const prefix = gatePrefix(machine.gatePriority, ctx.deps.gatePriority ?? {}); // low CPU and I/O priority
    const run = native?.run ?? ctx.deps.run ?? defaultRun;
    const depCache = !native && !gateLease.nativeStorage && machine.depCache !== false && onlyPnpmInstalls(s.checks.setup) ? createDepCache({
      root: depCacheDir(ctx.env),
      keyOf: ctx.deps.depCacheKey ?? realKeyOf({
        git, repo: ctx.cwd, sha: headSha, setup: s.checks.setup, env: { ...process.env, ...env }, log: (line) => ctx.stdout.write(`${line}\n`),
      }),
      ...(ctx.deps.clone !== undefined ? { clone: ctx.deps.clone } : {}),
      log: (line) => ctx.stdout.write(`${line}\n`),
    }) : null;
    let result;
    if (gateLease.nativeStorage) {
      storagePending = true;
      try {
        let exportIncomplete = false;
        const { runtimeProfile, bytes, inodes, timeoutMs, maxInputBytes } = gateLease.nativeStorage;
        const execution = await runStorageGate({ repo: ctx.cwd, headSha, baseSha: s.baseSha,
          runtimeProfile, storage: { bytes, inodes }, timeoutMs, limits: gateLease.nativeLimits,
          signal: controller.signal, onScope: recordScope,
          job: { unit: Object.fromEntries(['id', 'paths', 'forbidden', 'evidence', 'job']
            .filter((key) => s.unit[key] !== undefined).map((key) => [key, s.unit[key]])),
          checks: s.checks, timeoutMs: s.timeoutMs, retry: s.retry ?? true, maxInputBytes },
          onOutput(chunk) {
            if (exportIncomplete) return;
            try { fsSync.appendFileSync(logFile, chunk); } catch { exportIncomplete = true; }
          },
        });
        result = storageGateResult(execution, headSha);
        if (exportIncomplete) result.logIncomplete = true;
        // Kernel drain alone does not prove successful privileged storage teardown.
        storageUncertain = Boolean(result.reportingIncomplete);
      } catch (error) { storageUncertain = true; throw error; }
      finally { storagePending = false; }
    } else result = await runGate({
      repo: ctx.cwd, headSha, git, run: (command, o) => run(command, { ...o, prefix }),
      workDir: gateWorkDir(ctx.cwd, id), ...s, logFile, env, depCache,
      verifyArtifactScope: native?.verifyArtifactScope ?? ctx.deps.verifyArtifactScope,
      checkReuse: native ? null : createCheckReuse({
        descriptors: config.checks.reuse,
        scope: { kind: id === FINAL ? 'full' : 'unit', unit: id },
        context: { config, machine, prefix, checks: s.checks, unit: s.unit, baseSha: s.baseSha },
      }),
    });
    const reportFile = gateFile(ctx.cwd, id, attempt, 'report.json');
    const deadline = Date.now() + REPORTING_MS;
    await writeJsonAtomic(reportFile, { pid: process.pid, deadline, result });
    const final = id === FINAL;
    const failed = final && result.verdict === 'fail' && fsSync.existsSync(logFile);
    // a pass makes every older head's log moot: only failures since the last pass are worth reading
    if (final && result.verdict === 'pass') await removeLogs(path.dirname(logFile));
    else if (final && !failed) await fs.rm(logFile, { force: true }).catch(() => {});
    let out = final ? {
      ...withTimeoutAdvice(result, s.timeoutMs), checks: s.checks.unit,
      ...(failed ? { output: path.relative(ctx.cwd, logFile), baseline: await readBaseline(logFile) } : {}),
    } : await baselined(ctx.cwd, result, s, logFile);
    if (Date.now() >= deadline) out = reportingTimeout(result);
    // An incomplete diagnostic must retain the bounded raw evidence that could not be compared.
    keepOutput = !final && out.verdict === 'fail' && Boolean(out.baselineIncomplete || out.logIncomplete || out.reportingIncomplete);
    if (keepOutput) out = { ...out, output: path.relative(ctx.cwd, logFile) };
    // a final result is also kept per head: the next run (continuous mode starts one at once) removes gate-1.json
    if (id === FINAL) await writeJsonAtomic(path.join(unitDir(ctx.cwd, FINAL), `${head}.json`), out);
    await writeJsonAtomic(gateFile(ctx.cwd, id, attempt, 'json'), out);
    ctx.stdout.write(`gate ${id} attempt ${attempt}: ${result.verdict}${result.cleanup ? ` (checkout not removed: ${result.cleanup})` : ''}\n`);
    return 0;
  } finally {
    process.removeListener('SIGINT', abort);
    process.removeListener('SIGTERM', abort);
    // this gate is over: a pid file left behind would read as running once the OS reuses the pid, and its slot in the
    // machine's gate budget is free (`orq wait` started it as this process: the lease is named by this pid)
    await fs.rm(gateFile(ctx.cwd, id, attempt, 'pid'), { force: true });
    await withLock(machineLockPath(ctx.env), () => removeGateLease(gateLeasesDir(ctx.env), leaseId, {
      drainVerified: gateLease.nativeStorage ? !storagePending && !storageUncertain : native?.drained() === true,
    })).catch(() => {});
    // Complete unit comparisons need no raw output; incomplete failures keep their bounded evidence.
    const done = [gateFile(ctx.cwd, id, attempt, 'report.json'), ...(id === FINAL || keepOutput ? [] : [gateFile(ctx.cwd, id, attempt, 'output.log')]), ...envFiles(ctx.cwd, id, attempt)];
    await Promise.all(done.map((f) => fs.rm(f, { force: true }).catch(() => {})));
  }
}
