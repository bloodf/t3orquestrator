// Internal: run one gate and write its result atomically. Spawned detached by `orq wait`.
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { runGate, defaultRun } from '../gate.mjs';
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
import { createDepStore, onlyNpmInstalls, realStoreKeyOf } from '../dep-store.mjs';
import {
  confirmGateLease, markGateSetupDone, processStart, removeGateLease,
} from '../leases.mjs';
import { readJson, writeJsonAtomic } from '../store.mjs';
import { withLock } from '../lock.mjs';
import { pnpmInstall } from '../share.mjs';
import {
  depCacheDir, depStoreDir, gateFile, gateLeasesDir, gateTmpDir, gateWorkDir, machineConfigPath, machineLockPath, planPath, projectConfigPath, unitDir,
} from '../paths.mjs';
import { CliError, parseFlags, usage } from './common.mjs';
import { isVerification, verificationSpec } from '../verification.mjs';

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

export async function gateRun(args, ctx) {
  const { positional } = parseFlags(args, {}, 'gate-run');
  const [id, attemptText, headSha] = positional;
  const attempt = Number(attemptText);
  if (positional.length !== 3 || !Number.isInteger(attempt) || attempt < 1) {
    throw usage('gate-run: usage: gate-run <unit> <attempt> <headSha>');
  }
  await assertNotArchiving(ctx.cwd);
  const leaseId = ctx.env.ORQ_GATE_LEASE;
  if (!/^[0-9a-f]{16}$/.test(leaseId ?? '')) throw new CliError('gate-run requires an admitted gate lease; run orq wait', 4);
  await withLock(machineLockPath(ctx.env), async () => {
    const lease = await readJson(path.join(gateLeasesDir(ctx.env), `${leaseId}.json`), null);
    if (!lease || lease.project !== ctx.cwd || lease.unit !== id || (lease.headSha && lease.headSha !== headSha)
      || (lease.pid !== undefined && (lease.pid !== process.pid || (lease.pidStart && lease.pidStart !== processStart(process.pid))))) throw new CliError('gate-run lease does not authorize this project, unit, head and process', 4);
    await confirmGateLease(gateLeasesDir(ctx.env), leaseId, { pid: process.pid, pidStart: processStart(process.pid), startedAt: Date.now() });
  });
  const verification = isVerification(id);
  let keepOutput = verification;
  // every step's temp files go to the project's disk, never /tmp (a tmpfs runs out of inodes); removed when it ends
  const tmp = gateTmpDir(ctx.cwd, id, attempt);
  try {
    await fs.mkdir(tmp, { recursive: true });
    const git = createGit({ exec: ctx.deps.gitExec ?? gitExec });
    const captured = verification ? await verificationSpec(ctx.cwd, id, headSha, git) : null;
    const config = captured?.config ?? await loadProjectConfig(projectConfigPath(ctx.cwd));
    const s = captured?.spec ?? await spec(ctx.cwd, id, await readState(ctx.cwd), config);
    // a final run keeps its whole output while it runs: the 15 lines in the result rarely name the failing test,
    // and without them the orchestrator reruns the full suite to find it. Kept only when the run failed.
    // A unit gate's output is removed after comparison unless incomplete reporting needs the raw evidence.
    const head = `head-${headSha.slice(0, 12)}`;
    const logFile = id === FINAL ? path.join(unitDir(ctx.cwd, FINAL), `${head}.log`) : gateFile(ctx.cwd, id, attempt, 'output.log');
    await fs.mkdir(path.dirname(logFile), { recursive: true });
    if (verification) await (await fs.open(logFile, 'wx')).close();
    else await fs.rm(logFile, { force: true });
    const env = {
      ...await gateEnv({
        git, cwd: ctx.cwd, id, attempt, baseSha: s.baseSha, headSha, job: s.unit.job, final: id === FINAL, sinceSha: s.sinceSha,
      }),
      ORQ_TMP: tmp, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    };
    if (verification) {
      // The explicit descriptor selects acceptance checks. An unchanged head must never imply a whole-unit fallback.
      if (!env.ORQ_CHANGED_FILES || !env.ORQ_DELETED_FILES) throw new CliError('verify: could not create exact changed-file lists', 4);
      env.ORQ_GATE = 'verification';
    }
    // machine settings only tune how the gate runs: an unreadable machine config must not cost the verdict
    const machine = await loadMachineConfig(machineConfigPath(ctx.env)).catch(() => ({}));
    const prefix = gatePrefix(machine.gatePriority, ctx.deps.gatePriority ?? {}); // low CPU and I/O priority
    const run = ctx.deps.run ?? defaultRun;
    const log = (line) => ctx.stdout.write(`${line}\n`);
    const keyArgs = {
      git, repo: ctx.cwd, sha: headSha, setup: s.checks.setup, env: { ...process.env, ...env }, log,
    };
    const cached = machine.depCache !== false && config.depCache !== false; // the machine's or the project's opt-out
    const pnpm = cached && onlyPnpmInstalls(s.checks.setup);
    const npm = cached && onlyNpmInstalls(s.checks.setup);
    const depCache = pnpm ? createDepCache({
      root: depCacheDir(ctx.env),
      keyOf: ctx.deps.depCacheKey ?? realKeyOf(keyArgs),
      ...(ctx.deps.clone !== undefined ? { clone: ctx.deps.clone } : {}),
      log,
    }) : npm ? createDepStore({ // npm: hard links into the project's store (.orq/deps)
      root: depStoreDir(ctx.cwd),
      keyOf: ctx.deps.depStoreKey ?? realStoreKeyOf(keyArgs),
      log,
    }) : null;
    // Explicit opt-in: allocate independent scratch, never reconcile or move an older allocation.
    // Lease authorization above still binds this execution to the original project, unit and head.
    const unique = verification || config.gateAllocation === 'unique';
    const workDir = gateWorkDir(ctx.cwd, unique ? `${id}-allocation-${randomUUID()}` : id);
    const result = await runGate({
      repo: ctx.cwd, headSha, git, run: (command, o) => run(command, { ...o, prefix }),
      workDir, ...s, logFile, env, depCache,
      verifyArtifactScope: ctx.deps.verifyArtifactScope,
      // under the machine lock, like every other lease write; a failed mark only keeps this gate in the setup count
      onSetupDone: () => withLock(machineLockPath(ctx.env), () => markGateSetupDone(gateLeasesDir(ctx.env), leaseId)).catch(() => {}),
      checkReuse: verification ? null : createCheckReuse({
        descriptors: config.checks.reuse,
        scope: { kind: id === FINAL ? 'full' : 'unit', unit: id },
        context: { config, machine, prefix, checks: s.checks, unit: s.unit, baseSha: s.baseSha },
      }),
    });
    if (unique) result.checkoutPath = path.relative(ctx.cwd, workDir);
    const reportFile = gateFile(ctx.cwd, id, attempt, 'report.json');
    const deadline = Date.now() + REPORTING_MS;
    await writeJsonAtomic(reportFile, { pid: process.pid, deadline, result });
    const final = id === FINAL;
    const failed = final && result.verdict === 'fail' && fsSync.existsSync(logFile);
    // a pass makes every older head's log moot: only failures since the last pass are worth reading
    if (final && result.verdict === 'pass') await removeLogs(path.dirname(logFile));
    else if (final && !failed) await fs.rm(logFile, { force: true }).catch(() => {});
    let out = verification ? {
      ...result, verificationId: id, descriptorHash: captured.request.descriptorHash,
      checks: s.checks.unit, output: path.relative(ctx.cwd, logFile),
    } : final ? {
      ...withTimeoutAdvice(result, s.timeoutMs), checks: s.checks.unit,
      ...(failed ? { output: path.relative(ctx.cwd, logFile), baseline: await readBaseline(logFile) } : {}),
    } : await baselined(ctx.cwd, result, s, logFile);
    if (Date.now() >= deadline) out = reportingTimeout(verification ? out : result);
    // An incomplete diagnostic must retain the bounded raw evidence that could not be compared.
    keepOutput = verification || (!final && out.verdict === 'fail' && Boolean(out.baselineIncomplete || out.logIncomplete || out.reportingIncomplete));
    if (keepOutput) out = { ...out, output: path.relative(ctx.cwd, logFile) };
    // a final result is also kept per head: the next run (continuous mode starts one at once) removes gate-1.json
    if (id === FINAL) await writeJsonAtomic(path.join(unitDir(ctx.cwd, FINAL), `${head}.json`), out);
    await writeJsonAtomic(gateFile(ctx.cwd, id, attempt, 'json'), out);
    ctx.stdout.write(`gate ${id} attempt ${attempt}: ${result.verdict}${unique ? ` (checkout: ${result.checkoutPath})` : ''}${result.cleanup ? ` (checkout not removed: ${result.cleanup})` : ''}\n`);
    return 0;
  } finally {
    // this gate is over: a pid file left behind would read as running once the OS reuses the pid, and its slot in the
    // machine's gate budget is free (`orq wait` started it as this process: the lease is named by this pid)
    await fs.rm(gateFile(ctx.cwd, id, attempt, 'pid'), { force: true });
    await withLock(machineLockPath(ctx.env), () => removeGateLease(gateLeasesDir(ctx.env), leaseId)).catch(() => {});
    // Complete unit comparisons need no raw output; incomplete failures keep their bounded evidence.
    const done = [gateFile(ctx.cwd, id, attempt, 'report.json'), ...(id === FINAL || keepOutput ? [] : [gateFile(ctx.cwd, id, attempt, 'output.log')]), ...envFiles(ctx.cwd, id, attempt)];
    await Promise.all([...done.map((f) => fs.rm(f, { force: true }).catch(() => {})), fs.rm(tmp, { recursive: true, force: true }).catch(() => {})]);
  }
}
