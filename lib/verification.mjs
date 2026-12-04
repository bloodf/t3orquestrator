// Explicit extra checks are separate runs, not another verdict on a source unit or shipping head.
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { controllerEffect, controllerFence, readController } from './controller.mjs';
import { machineAdmission } from './admission.mjs';
import { loadMachineConfig, loadProjectConfig, DEFAULT_FINAL_TIMEOUT_MINUTES } from './config.mjs';
import { createGit, defaultExec } from './git.mjs';
import { spawnWithinBudget, spawnGateRun, pidAlive } from './gaterun.mjs';
import { defaultGateCap, processStart } from './leases.mjs';
import { assertNotArchiving } from './ledger.mjs';
import { pnpmInstall } from './share.mjs';
import { readJson, writeJsonAtomic } from './store.mjs';
import { withLock } from './lock.mjs';
import { gateFile, isVerificationId, machineConfigPath, planPath, projectConfigPath, projectDir, unitDir } from './paths.mjs';

const SHA = /^[0-9a-f]{40}$/;
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const requestFile = (cwd, id) => path.join(projectDir(cwd), 'verifications', `${id}.json`);
export const isVerification = isVerificationId;

function descriptor(cwd, config) {
  if (typeof config.checks.full !== 'string' || !config.checks.full.trim()) throw new Error('verify: checks.full must contain the explicit verification checks');
  return {
    checks: { setup: config.checks.setup ?? (config.share === null ? null : pnpmInstall(cwd)), unit: config.checks.full },
    share: { paths: config.share ?? [], unit: null },
    timeoutMs: Math.min(config.finalTimeoutMinutes ?? DEFAULT_FINAL_TIMEOUT_MINUTES, 1440) * 60_000,
  };
}

export async function readVerification(cwd, id) {
  if (!isVerification(id)) throw new Error('verify: invalid verification id');
  const request = await readJson(requestFile(cwd, id), null);
  if (!request) throw new Error(`verify: no request ${id}`);
  if (request.version !== 1 || request.id !== id || !SHA.test(request.headSha ?? '') || !SHA.test(request.checkoutHead ?? '')
    || typeof request.owner?.threadId !== 'string' || !request.owner.threadId || typeof request.owner.projectId !== 'string'
    || !Number.isInteger(request.owner.generation) || request.owner.generation < 1 || !['queued', 'dispatching', 'running'].includes(request.state)
    || request.descriptorHash !== digest(request.descriptor)) throw new Error('verify: invalid request identity or descriptor');
  return request;
}

export async function verificationAuthority(ctx) {
  await assertNotArchiving(ctx.cwd);
  const owner = await readController(ctx.cwd);
  if (!owner) throw new Error('verify: no controller; run orq sync with the actual caller capabilities');
  const refusal = await controllerFence(ctx.cwd, ctx.env?.T3CODE_THREAD_ID, owner.generation);
  if (refusal) throw Object.assign(new Error(`controller fenced: ${refusal}`), { exitCode: 4 });
  return owner;
}

export async function createVerification(ctx, head) {
  const owner = await verificationAuthority(ctx);
  const git = createGit({ exec: ctx.deps.gitExec ?? defaultExec });
  const checkoutHead = git.headSha(ctx.cwd);
  if (head !== undefined && !SHA.test(head)) throw new Error('verify: --head must be a full commit SHA');
  const headSha = git.resolveSha(ctx.cwd, head ?? checkoutHead);
  const config = await loadProjectConfig(projectConfigPath(ctx.cwd));
  const captured = descriptor(ctx.cwd, config);
  const request = {
    version: 1, id: `verification-${randomUUID()}`, headSha, checkoutHead, createdAt: ctx.now(),
    owner, descriptor: captured, descriptorHash: digest(captured), state: 'queued',
  };
  await controllerEffect(ctx.cwd, ctx.env?.T3CODE_THREAD_ID, async () => {
    await assertNotArchiving(ctx.cwd);
    if (git.headSha(ctx.cwd) !== checkoutHead) throw new Error('verify: checkout HEAD changed while requesting verification');
    await writeJsonAtomic(requestFile(ctx.cwd, request.id), request);
  }, owner.generation);
  return request;
}

// Rechecked before dispatch and by the admitted gate process. A queued request never silently changes checks.
export async function verificationSpec(cwd, id, headSha, git) {
  const request = await readVerification(cwd, id);
  const plan = await readJson(planPath(cwd), null);
  if (plan?.units?.some((unit) => unit.id === id)) throw new Error('verify: request identity collides with a source unit');
  if (request.headSha !== headSha) throw new Error('verify: admitted head does not match request');
  if (git.headSha(cwd) !== request.checkoutHead) throw new Error('verify: checkout HEAD changed; create a new verification request');
  const config = await loadProjectConfig(projectConfigPath(cwd));
  if (digest(descriptor(cwd, config)) !== request.descriptorHash) throw new Error('verify: checks descriptor changed; create a new verification request');
  return {
    request,
    spec: { ...request.descriptor, unit: { id, paths: ['**'], forbidden: [], evidence: null }, baseSha: headSha, sinceSha: headSha, retry: false, verification: true },
    config,
  };
}

export async function startVerification(ctx, id) {
  const owner = await verificationAuthority(ctx);
  const owns = (request) => {
    if (request.owner.projectId !== owner.projectId || request.owner.threadId !== owner.threadId || request.owner.generation !== owner.generation) throw new Error('verify: request belongs to another controller generation');
  };
  const before = await readVerification(ctx.cwd, id);
  owns(before);
  if (before.state !== 'queued') return { existing: true };
  const machine = await loadMachineConfig(machineConfigPath(ctx.env));
  const a = await machineAdmission(ctx, machine);
  if (a.held) return { skipped: a.reasons.join('; ') };
  const git = createGit({ exec: ctx.deps.gitExec ?? defaultExec });
  const fx = {
    cwd: ctx.cwd, env: ctx.env, now: ctx.now, isAlive: ctx.deps.isAlive ?? pidAlive,
    procStart: ctx.deps.procStart ?? processStart, controllerGeneration: owner.generation,
    gateCap: machine.gateCap ?? ((running) => defaultGateCap(ctx.deps.readMachine().availableMemBytes, running)), // no setup ramp: verify starts at once
    resourceBudgetDeps: ctx.deps.resourceBudgetDeps,
  };
  let request;
  // spawnWithinBudget takes the project lock itself; serialise concurrent callers with a per-request lock.
  return withLock(`${requestFile(ctx.cwd, id)}.lock`, async () => {
    request = await readVerification(ctx.cwd, id);
    owns(request);
    if (request.state !== 'queued') return { existing: true };
    await verificationSpec(ctx.cwd, id, request.headSha, git);
    await fs.mkdir(unitDir(ctx.cwd, id), { recursive: true });
    const launched = await spawnWithinBudget(fx, async (extra) => {
      await assertNotArchiving(ctx.cwd);
      // Persist the claim before spawning. A lost caller must not dispatch this request a second time.
      await writeJsonAtomic(requestFile(ctx.cwd, id), { ...request, state: 'dispatching', dispatchStartedAt: ctx.now() });
      const pid = (ctx.deps.spawnGate ?? spawnGateRun)({
        cwd: ctx.cwd, env: { ...ctx.env, ...extra }, args: [id, '1', request.headSha], logFile: gateFile(ctx.cwd, id, 1, 'log'),
      });
      if (!Number.isInteger(pid) || pid < 1) throw new Error('verify: gate spawn returned no process id');
      await fs.writeFile(gateFile(ctx.cwd, id, 1, 'pid'), `${pid}\n`);
      return pid;
    }, id, request.headSha);
    if (launched.pid) await writeJsonAtomic(requestFile(ctx.cwd, id), { ...request, state: 'running', pid: launched.pid, pidStart: fx.procStart(launched.pid), startedAt: ctx.now() });
    return launched;
  });
}

async function receipt(file) {
  let handle;
  try {
    handle = await fs.open(file, fsSync.constants.O_RDONLY | fsSync.constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('verification receipt is not a regular file under 1 MiB');
    const data = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    if (bytesRead > stat.size) throw new Error('verification receipt changed while reading');
    return JSON.parse(data.subarray(0, bytesRead).toString('utf8'));
  } catch (e) { if (e.code === 'ENOENT') return null; throw e; } finally { await handle?.close(); }
}

export async function verificationStatus(ctx, id) {
  const request = await readVerification(ctx.cwd, id);
  const completed = (result) => {
    if (!result) return null;
    if (result.headSha !== request.headSha || result.verificationId !== id || result.descriptorHash !== request.descriptorHash
      || !['pass', 'fail', 'no-evidence'].includes(result.verdict)) throw new Error('verify: receipt identity mismatch; retained without adoption');
    return { id, headSha: request.headSha, descriptorHash: request.descriptorHash, state: result.verdict, result };
  };
  const file = gateFile(ctx.cwd, id, 1, 'json');
  let result = completed(await receipt(file));
  if (result) return result;
  if (request.state === 'dispatching' || (request.state === 'running' && (!request.pidStart || !(ctx.deps.isAlive ?? pidAlive)(request.pid)
    || (ctx.deps.procStart ?? processStart)(request.pid) !== request.pidStart))) {
    // A gate may write its receipt between the first read and the exit observation.
    result = completed(await receipt(file));
    if (result) return result;
    return { id, headSha: request.headSha, descriptorHash: request.descriptorHash, state: 'unknown', reason: 'gate exited or its process identity is unavailable without a receipt; retained, create a new explicit request' };
  }
  return { id, headSha: request.headSha, descriptorHash: request.descriptorHash, state: request.state };
}

export async function verificationArchiveBlocker(cwd) {
  let files;
  try { files = await fs.readdir(path.join(projectDir(cwd), 'verifications')); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  for (const file of files) {
    if (!file.endsWith('.json') || !isVerification(file.slice(0, -5))) continue;
    const status = await verificationStatus({ cwd, deps: {} }, file.slice(0, -5));
    if (!['pass', 'fail', 'no-evidence'].includes(status.state)) return `verification ${status.id} is ${status.state}`;
  }
  return null;
}
