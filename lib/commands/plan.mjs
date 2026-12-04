import fs from 'node:fs';
import path from 'node:path';
import { readJson } from '../store.mjs';
import { validatePlan } from '../plan.mjs';
import { planPath } from '../paths.mjs';
import { archivePlan, ArchiveRefused } from '../archive.mjs';
import {
  assertNotArchiving, doneUnits, readState, unitOf,
} from '../ledger.mjs';
import { planShape, shapeLines, slotLines } from '../plan-shape.mjs';
import { readyUnits } from '../plan.mjs';
import { awaitsFeedback } from '../tick-util.mjs';
import { resolveCap } from '../probe.mjs';
import {
  countActive, DEFAULT_LEASE_TTL_MINUTES, freeSlots, listLeases,
} from '../leases.mjs';
import { replacedPlan } from '../plan-guard.mjs';
import { CliError, parseFlags, playbook, usage } from './common.mjs';
import { unsettled } from './settle.mjs';
import { readGoal } from './project.mjs';
import { goalLines } from '../goal.mjs';
import { cleanLine } from '../worker-status.mjs';
import {
  localClaims, overlapWarnings, registerProject, repoOf,
} from '../claims.mjs';
import { loadMachineConfig } from '../config.mjs';
import { leasesDir, machineConfigPath, projectConfigPath } from '../paths.mjs';
import { readPeers } from '../peers.mjs';

export async function plan(args, ctx) {
  const { flags, positional } = parseFlags(args, { bool: ['json'] }, 'plan');
  if (positional.length === 1 && positional[0] === 'archive' && !flags.json) return archive(ctx);
  if (positional.length !== 1 || positional[0] !== 'check') throw usage('plan: usage: plan check [--json] | plan archive');
  await assertNotArchiving(ctx.cwd);
  const file = planPath(ctx.cwd);
  const data = await readJson(file, null);
  if (data === null) throw new CliError(`no plan at ${file}`);
  const state = await readState(ctx.cwd);
  const replaced = replacedPlan(data, state); // appending units, or editing a running goal, is fine
  if (replaced) {
    ctx.stdout.write(`error: ${replaced}\n`);
    return 4;
  }
  const at = (f) => path.join(ctx.cwd, f);
  const result = validatePlan(data, {
    cwd: ctx.cwd,
    jobs: playbook('routing.json').jobs,
    exists: (f) => fs.existsSync(at(f)),
    readFile: (f) => fs.readFileSync(at(f), 'utf8'),
    done: doneUnits(state),
  });
  // only a valid plan has units to look at: a malformed one is reported by its errors below
  const over = result.ok ? data.units.filter((u) => ['integrated', 'dropped'].includes(unitOf(state, u.id).state)).map((u) => u.id) : [];
  // printed, never fatal; nothing can be done about a unit that is finished, so it is not warned about again
  const kept = [...result.warnings.filter((w) => !over.some((id) => w.startsWith(`${id}: `))), ...(result.ok ? await claimWarnings(ctx, data) : [])];
  const warnings = kept.map((w) => `warning: ${w}`);
  const slots = result.ok ? await slotCounts(ctx, data, state) : null;
  if (flags.json) ctx.stdout.write(`${JSON.stringify({ ...result, warnings: kept, ...(slots ? { slots } : {}) })}\n`);
  else if (result.ok) {
    const shape = shapeLines(planShape(data.units, over));
    const slotText = slots.error ? [`note: free slots could not be read: ${slots.error}`] : slotLines(slots);
    ctx.stdout.write(`${[...warnings, ...shape, ...slotText, `plan ok: ${data.units.length} units, order: ${result.order.join(' ')}`].join('\n')}\n`);
  }
  else ctx.stdout.write(`${result.errors.map((e) => `error: ${e}`).join('\n')}\n`);
  return result.ok ? 0 : 4;
}

// -> {free, ready, toStart}: this machine's cap less its live leases (or the project's own cap less the project's
// leases, when that is lower), the units not started whose deps are integrated, and all units not started.
// Advice only: a failure is {error}.
async function slotCounts(ctx, data, state) {
  try {
    const machine = await loadMachineConfig(machineConfigPath(ctx.env));
    const project = (await readJson(projectConfigPath(ctx.cwd), {})) ?? {};
    const leases = await listLeases(leasesDir(ctx.env));
    const ttlMs = (project.leaseTtlMinutes ?? DEFAULT_LEASE_TTL_MINUTES) * 60_000;
    // the cap as `orq wait` resolves it on each poll: the memory left, with the threads already running
    const { cap } = resolveCap({
      machine: ctx.deps.readMachine(), config: machine.cap ? { cap: machine.cap } : {}, activeLeases: countActive(leases, ctx.now(), ttlMs),
    });
    const { slots } = freeSlots({
      cap, projectCap: project.cap, project: ctx.cwd, leases, now: ctx.now(), ttlMs,
    });
    const notStarted = (id) => unitOf(state, id).state === 'queued' && !awaitsFeedback(unitOf(state, id));
    const integrated = data.units.filter((u) => unitOf(state, u.id).state === 'integrated').map((u) => u.id);
    return {
      free: Math.max(0, slots), ready: readyUnits(data, integrated).filter(notStarted).length, toStart: data.units.map((u) => u.id).filter(notStarted).length,
    };
  } catch (e) {
    return { error: cleanLine(e.message, 200) };
  }
}

// Registers this project for `orq peers --self` and warns about claims another orchestrator holds. Advice only: a
// failure is one note, never an error.
async function claimWarnings(ctx, data) {
  try {
    const repo = repoOf(ctx.cwd, ctx.deps?.gitExec);
    await registerProject(ctx.env, ctx.cwd, repo);
    if (!data.claims?.length) return [];
    const machine = await loadMachineConfig(machineConfigPath(ctx.env));
    return overlapWarnings({
      cwd: ctx.cwd, repo, claims: data.claims, local: await localClaims(ctx.env), peers: await readPeers(ctx, machine.peers),
    });
  } catch (e) {
    return [`claims could not be checked: ${cleanLine(e.message, 200)}`];
  }
}

// After the archive, outside every lock: one t3 call says whether archived plans left threads to settle. Advice only.
async function settleHint(ctx) {
  try {
    return (await unsettled(ctx, { all: true, current: false })).length ? ['settle: run "orq settle --all"'] : [];
  } catch {
    return [];
  }
}

// The archive already happened: an unreadable config is a note, never a failure.
async function goalTail(ctx) {
  try {
    return goalLines(await readGoal(ctx.cwd), 'archive');
  } catch (e) {
    return [`note: config unreadable: ${cleanLine(e.message, 200)}`];
  }
}

async function archive(ctx) {
  try {
    const lines = await archivePlan(ctx);
    ctx.stdout.write(`${[...lines, ...(await settleHint(ctx)), ...await goalTail(ctx)].join('\n')}\n`);
    return 0;
  } catch (e) {
    if (!(e instanceof ArchiveRefused)) throw e;
    throw new CliError(e.message === 'nothing to archive' ? 'plan: nothing to archive' : `plan: cannot archive: ${e.message}`, 4);
  }
}
