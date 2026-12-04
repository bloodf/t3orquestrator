// Gates run as detached `orq gate-run` children so they outlive the `orq wait` call that started them.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  commit, readState, unitOf, FINAL,
} from './ledger.mjs';
import { conflictPending } from './tick-util.mjs';
import { withLock } from './lock.mjs';
import { repairing } from './share-repair.mjs';
import { controllerEffect } from './controller.mjs';
import { loadMachineConfig } from './config.mjs';
import { reserveResourceClaim, confirmResourceClaim } from './resource-budget.mjs';
import {
  gateCounts, liveGateLeases, newGateLeaseId, processStart, removeGateLease, removeGateLeasesWhere, writeGateLease,
} from './leases.mjs';
import {
  gateFile, gateLeasesDir, machineLockPath, machineConfigPath, unitDir,
} from './paths.mjs';

const BIN = fileURLToPath(new URL('../bin/orq.mjs', import.meta.url));

export function spawnGateRun({
  cwd, env, args, logFile,
}) {
  const fd = fs.openSync(logFile, 'a');
  try {
    const child = spawn(process.execPath, [BIN, 'gate-run', ...args], {
      cwd, env: { ...process.env, ...env }, detached: true, stdio: ['ignore', fd, fd],
    });
    if (!child.pid) throw new Error('could not start gate-run');
    child.unref();
    return child.pid;
  } finally {
    fs.closeSync(fd);
  }
}

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

const readPid = async (file) => {
  try {
    return Number((await fsp.readFile(file, 'utf8')).trim());
  } catch (e) {
    if (e.code === 'ENOENT') return 0;
    throw e;
  }
};

const exists = (file) => fsp.stat(file).then(() => true, (e) => {
  if (e.code === 'ENOENT') return false;
  throw e;
});

// Claim the pid file by exclusive create: a FileHandle when we own it, or the pid of a live gate that does.
// A pid whose attempt already has a result is finished, whatever process now owns that pid.
async function claimPidFile(file, resultFile, isAlive) {
  for (;;) {
    try {
      return await fsp.open(file, 'wx');
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const pid = await readPid(file);
    if (pid > 0 && isAlive(pid) && !(await exists(resultFile))) return pid;
    await fsp.rm(file, { force: true }); // left by a gate that died or a spawn that never happened
  }
}

// Under the machine lock: start the gate only while the machine's gate budget (fx.gateCap, every project's gates)
// has room. Its lease is reserved before the spawn (a crash after it still counts the gate) and then names the gate's
// pid and start time; the gate confirms it too (gate-run). Without fx.gateCap there is no budget, but the lease is
// still written: `orq share repair` sees a running gate by it. -> {pid} or {skipped: why}
export async function spawnWithinBudget(fx, spawn, unit, headSha) {
  const dir = gateLeasesDir(fx.env);
  const procStart = fx.procStart ?? processStart;
  return controllerEffect(fx.cwd, fx.env?.T3CODE_THREAD_ID, () => withLock(machineLockPath(fx.env), async () => {
    // `orq share repair` holds this project for its walk (it marks under this lock): no gate starts
    if (repairing(fx.cwd)) return { skipped: 'share repair in progress' };
    const live = fx.gateCap || fx.gateRamp || fx.gateOneAtATime ? await liveGateLeases(dir, { isAlive: fx.isAlive, procStart, now: fx.now() }) : [];
    const n = gateCounts(live);
    // a function: the memory-driven default, the gates running now plus what available memory allows (leases.mjs)
    const cap = typeof fx.gateCap === 'function' ? fx.gateCap(live.length) : fx.gateCap;
    if (cap && live.length >= cap) return { skipped: 'gate cap reached' };
    const final = unit === FINAL;
    if (fx.gateOneAtATime) { // a hold of load, cpu, io or busy alone (orq wait): one gate at a time on the machine
      // a final waits only for other finals and unit setups (it goes first); a unit gate for any gate at all
      if (n.setups > 0 || (final ? n.finals : n.units + n.finals) > 0) return { skipped: 'one gate at a time under pressure' };
    } else if (!final && fx.gateRamp && n.setups >= fx.gateRamp) {
      return { skipped: 'gate setups at the ramp' }; // fx.gateRamp (orq wait): unit gates still in checks.setup; `orq verify` sets none
    }
    const id = newGateLeaseId();
    const machine = await loadMachineConfig(machineConfigPath(fx.env));
    let resourceClaimId;
    try {
      resourceClaimId = await reserveResourceClaim(fx.env, { id: `gate-${id}`, project: fx.cwd, job: 'gate', config: machine.resourceBudget, now: fx.now() }, fx.resourceBudgetDeps ?? {});
      if (resourceClaimId) await confirmResourceClaim(fx.env, resourceClaimId, `gate:${id}`);
    } catch (e) {
      if (/^RESOURCE_BUDGET_/.test(e.code ?? '')) return { skipped: e.message };
      throw e;
    }
    const base = {
      id, ...(headSha ? { headSha } : {}), ...(resourceClaimId ? { resourceClaimId } : {}), project: fx.cwd, unit, startedAt: fx.now(), owner: process.pid, ownerStart: procStart(process.pid),
    };
    await writeGateLease(dir, { ...base, reservation: true });
    let pid;
    try {
      pid = await spawn({ ORQ_GATE_LEASE: id });
    } catch (e) {
      await removeGateLease(dir, id);
      throw e;
    }
    // best effort: the reservation, then the gate's own confirmation, count it if this write fails
    await writeGateLease(dir, { ...base, pid, pidStart: procStart(pid) }).catch(() => {});
    return { pid };
  }), fx.controllerGeneration);
}

async function launchGate(fx, unit, attempt, headSha) {
  const file = (ext) => gateFile(fx.cwd, unit, attempt, ext);
  await fsp.mkdir(unitDir(fx.cwd, unit), { recursive: true });
  const claim = await claimPidFile(file('pid'), file('json'), fx.isAlive);
  let pid = claim;
  let skipped = null;
  if (typeof claim !== 'number') {
    try {
      // a result or a log left by an earlier life of this unit must not be read as this gate's
      await Promise.all(['json', 'log'].map((ext) => fsp.rm(file(ext), { force: true })));
      ({ pid = null, skipped = null } = await spawnWithinBudget(fx, (extra) => fx.spawnGate({
        cwd: fx.cwd, env: { ...fx.env, ...extra }, args: [unit, String(attempt), headSha], logFile: file('log'),
      }), unit, headSha));
      if (pid !== null) await claim.writeFile(`${pid}\n`);
    } finally {
      await claim.close();
    }
    if (pid === null) { // the machine's gate budget is full, or a share repair holds the project: a later poll
      await fsp.rm(file('pid'), { force: true });
      return { skipped };
    }
  }
  await commit(fx.cwd, (s) => {
    const u = unitOf(s, unit);
    const applies = unit === FINAL || (u.state === 'gating' && u.attempt === attempt);
    return applies ? [{ type: 'gate-started', unit, at: fx.now(), attempt, headSha, pid }] : [];
  });
}

export async function startUnitGate(fx, { unit, attempt }) {
  const u = unitOf(await readState(fx.cwd), unit);
  let headSha;
  try {
    headSha = fx.git.resolveSha(fx.cwd, `refs/heads/${u.branch}`);
  } catch (e) {
    await commit(fx.cwd, (s) => (unitOf(s, unit).state !== 'gating' ? [] : [{
      type: 'needs-judgment', unit, at: fx.now(), reason: `gate could not start: ${e.message}`,
    }]));
    return;
  }
  // u.headSha still names the commit the previous attempt's gate failed, until this attempt's gate starts.
  // Only after real feedback (u.judged): after a nudge the gate runs, so its failure takes the ordinary path
  // (the model's record, and the judgment at attempt 3).
  const afterFeedback = u.since !== null && u.gateStarts === 0 && u.judged;
  // a gate that only timed out judged the machine, not the work: the same commit is gated again
  const onlyTimedOut = (u.lastFailure ?? []).length > 0 && u.lastFailure.every((f) => /\btimed out\b/.test(f));
  if (afterFeedback && u.headSha === headSha && !onlyTimedOut) return sameCommit(fx, unit, u);
  return launchGate(fx, unit, attempt, headSha);
}

// After feedback the branch did not move: the gate that already failed this commit would fail again.
// Record the same quality failure and let the ladder take its next rung.
function sameCommit(fx, unit, u) {
  const failures = ['no new commit after feedback', ...(u.lastFailure ?? [])];
  return commit(fx.cwd, (s) => {
    const now = unitOf(s, unit);
    if (now.state !== 'gating' || now.attempt !== u.attempt) return [];
    // after a conflict the commit already passed: it passes again, integrates, and conflicts toward the cap
    if (conflictPending(u)) return [{ type: 'gated', unit, at: fx.now(), attempt: u.attempt, verdict: 'pass', failures: [], flags: now.flags, headSha: u.headSha }];
    const gated = {
      type: 'gated', unit, at: fx.now(), attempt: u.attempt, verdict: 'fail', failures, flags: now.flags, headSha: u.headSha,
    };
    // cannot happen today (feedback is attempt 2), but this path must never be the one that lets attempts run on
    return u.attempt < 3 ? [gated] : [gated, { type: 'needs-judgment', unit, at: fx.now(), reason: `gate failed 3 times: ${failures.join('; ')}` }];
  });
}

export async function startFinalGate(fx) {
  const { plan } = await readState(fx.cwd);
  return launchGate(fx, FINAL, 1, plan.integrationHead);
}

export const REPORTING_MS = 30_000;
export const reportingTimeout = (result) => ({
  ...result, verdict: 'fail', failures: [...result.failures, 'gate reporting timed out after 30 seconds'], reportingIncomplete: true,
});

// Results written before byte budgets existed may be enormous. Never load them in the poller.
async function readGateJson(file) {
  let handle;
  try {
    handle = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('gate diagnostic exceeds 1 MiB or is not a regular file');
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > stat.size) throw new Error('gate diagnostic changed while reading');
    return JSON.parse(buffer.subarray(0, bytesRead).toString('utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  } finally { await handle?.close().catch(() => {}); }
}

// Result file present -> result; else the recorded pid alive -> running; else neither. A result for a commit
// other than `expectedHead` is stale (an earlier life of this unit): it is removed and ignored.
export async function collectGate(fx, unit, attempt, expectedHead) {
  const file = gateFile(fx.cwd, unit, attempt, 'json');
  let result;
  try { result = await readGateJson(file); } catch (e) {
    return { running: false, result: { verdict: 'fail', failures: [`gate result unreadable: ${lastSafeLine(e.message)}`], flags: [], steps: [], headSha: expectedHead } };
  }
  if (result !== null && (expectedHead === undefined || result.headSha === expectedHead)) {
    // finished: never read it as running again, and its slot in the machine's gate budget is free
    const pid = await readPid(gateFile(fx.cwd, unit, attempt, 'pid'));
    await withLock(machineLockPath(fx.env), () => removeGateLeasesWhere(gateLeasesDir(fx.env), (l) => l.project === fx.cwd && l.unit === unit && l.pid === pid && !fx.isAlive(pid)));
    if (!(pid > 0 && fx.isAlive(pid))) await fsp.rm(gateFile(fx.cwd, unit, attempt, 'pid'), { force: true });
    return { running: false, result };
  }
  if (result !== null) await fsp.rm(file, { force: true });
  const pid = await readPid(gateFile(fx.cwd, unit, attempt, 'pid'));
  if (pid > 0 && fx.isAlive(pid)) {
    const report = await readGateJson(gateFile(fx.cwd, unit, attempt, 'report.json')).catch(() => null);
    if (report && report.pid === pid && Array.isArray(report.result?.failures) && Number.isFinite(report.deadline) && Date.now() >= report.deadline
      && (expectedHead === undefined || report.result?.headSha === expectedHead)) {
      // Keep the live process's lease. A terminal reporting failure does not make its resource use disappear.
      return { running: false, result: reportingTimeout(report.result) };
    }
    return { running: true, result: null };
  }
  const error = await lastLogLine(gateFile(fx.cwd, unit, attempt, 'log'));
  return { running: false, result: null, ...(error ? { error } : {}) };
}

// Why a gate process died without a result: the last line it logged, safe to print.
async function lastLogLine(file) {
  // the line only explains a failure already being reported: an unreadable log must not fail the poll
  let handle;
  try {
    handle = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile()) return '';
    const bytes = Math.min(stat.size, 64 * 1024);
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, stat.size - bytes);
    return lastSafeLine(buffer.subarray(0, bytesRead).toString('utf8'));
  } catch { return ''; } finally { await handle?.close().catch(() => {}); }
}

// The last non-empty line of text with control characters removed, capped for printing.
export function lastSafeLine(text) {
  const lines = String(text).slice(-64 * 1024).split('\n').map((l) => l.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()).filter((l) => l !== '');
  return (lines.at(-1) ?? '').slice(0, 160);
}
