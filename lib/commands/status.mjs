import fs from 'node:fs';
import {
  assertNotArchiving, readState, unitOf, authorsOf,
} from '../ledger.mjs';
import {
  countActive, freeSlots, listLeases, liveLeases, DEFAULT_LEASE_TTL_MINUTES,
} from '../leases.mjs';
import { loadMachineConfig, loadProjectConfig } from '../config.mjs';
import { resolveCap } from '../probe.mjs';
import { readJson } from '../store.mjs';
import {
  leasesDir, machineConfigPath, planPath, projectConfigPath,
} from '../paths.mjs';
import { CliError, parseFlags, readRegistry } from './common.mjs';
import { providersLine, usageLine } from '../providers.mjs';
import { notable, usageView } from '../usage-source.mjs';
import { playbookNotice } from './kit-info.mjs';
import { countStates } from './wait-report.mjs';
import { listArchives } from '../archive.mjs';
import { readAsks } from '../ask.mjs';
import { goalLines } from '../goal.mjs';
import { inboxCount } from './inbox.mjs';
import { createGit, defaultExec as gitExec } from '../git.mjs';
import { salvageDir } from '../paths.mjs';
import { admissionView } from './peers.mjs';
import { t3Threads } from '../sweep.mjs';
import { strayFiles, strayNotes, strayThreads } from '../strays.mjs';
import { readStarvation } from '../refill.mjs';

const NOTE = 'note: cap covers threads orq started; threads started by hand are not counted';
const short = (sha) => (sha ? sha.slice(0, 12) : 'none');
// the last merge of origin's base by `orq wait`, and a base sha it found conflicting
const syncText = (p) => `${p.synced ? ` synced=${short(p.synced.base)}->${short(p.synced.to)}` : ''}${p.syncConflict ? ` sync-conflict=${short(p.syncConflict.base)} in ${p.syncConflict.files.join(', ')}` : ''}`;

function unitLine(u) {
  const parts = [u.id, u.state];
  if (u.attempt > 0) parts.push(`attempt=${u.attempt}`);
  if (u.key) parts.push(`model=${u.key}`);
  if (u.tier !== null) parts.push(`tier=${u.tier}`);
  if (u.wantedTier) parts.push(`wanted_tier=${u.wantedTier}`);
  if (u.used?.length) parts.push(`used=${u.used.join(',')}`); // every model a launch of it used
  if (u.continues) parts.push('continued'); // its worker took over the commits of one whose provider failed // launched below its tier: no model at it was usable
  if (u.rerouted) parts.push(`rerouted=${u.rerouted.from}->${u.rerouted.to}(${u.rerouted.reason})`); // after a provider failure
  if (u.threadId) parts.push(`thread=${u.threadId}`);
  if (u.flagKinds.length) parts.push(`flags=${u.flagKinds.join(',')}`);
  if (u.state === 'failed' && u.reason) parts.push(u.reason);
  return parts.join(' ');
}

// The project's own cap is named when it is the limit in force: fewer slots left under it than under the machine's.
function projectCapNote(projectCap, cap, leases, cwd, ttl, now) {
  const free = freeSlots({
    cap, projectCap, project: cwd, leases, now, ttlMs: ttl,
  });
  if (free.by !== 'project') return null;
  const machine = freeSlots({ cap, leases, now, ttlMs: ttl }).slots;
  return `note: project cap ${projectCap} is the limit in force: ${Math.max(0, free.slots)} slots free for this project, ${Math.max(0, machine)} under the machine cap ${cap}`;
}

async function slots(ctx) {
  const leases = await listLeases(leasesDir(ctx.env));
  const project = await loadProjectConfig(projectConfigPath(ctx.cwd));
  const ttl = (project.leaseTtlMinutes ?? DEFAULT_LEASE_TTL_MINUTES) * 60_000;
  const live = liveLeases(leases, ctx.now(), ttl).length;
  const machine = await loadMachineConfig(machineConfigPath(ctx.env));
  const facts = ctx.deps.readMachine();
  const config = machine.cap ? { cap: machine.cap } : {};
  const { cap } = resolveCap({ machine: facts, config, activeLeases: countActive(leases, ctx.now(), ttl) });
  // Unknown starts and abandoned threads retain slots until their outcome is proved, or an abandoned one stays quiet
  // in T3 for twice stallMinutes (reconcile.mjs).
  const abandoned = liveLeases(leases, ctx.now(), ttl).filter((l) => l.abandoned && l.project === ctx.cwd)
    .map((l) => `abandoned: thread ${l.threadId} of unit ${l.unit} ${l.blocked ? 'is quiet in T3; its slot is free' : 'holds a slot until it ends'}`);
  const projectCap = project.cap ?? null;
  const projectLeases = liveLeases(leases, ctx.now(), ttl).filter((l) => l.project === ctx.cwd).length;
  const notes = [projectCap && projectCapNote(projectCap, cap, leases, ctx.cwd, ttl, ctx.now()),
    ...leases.filter((l) => l.project === ctx.cwd && l.startPending).map((l) => `note: ${l.blockedReason}; reservation ${l.threadId} retains its slot`),
    ...strayNotes(strayThreads(await t3Threads(ctx) ?? [], leases, [project.orchestrator?.threadId, ctx.env?.T3CODE_THREAD_ID]), await strayFiles(ctx.cwd))];
  return {
    cap, goal: project.goal, live, expired: leases.length - live, notes: notes.filter(Boolean), abandoned, projectCap, projectLeases, autonomy: project.autonomy,
  };
}

const capLine = ({
  cap, live, expired, projectCap, projectLeases,
}, c) => `cap=${cap} active=${c.running} blocked=${c.blocked} gates=${c.gating} machine_leases=${live}${expired ? ` expired_leases=${expired}` : ''}${
  projectCap ? ` project_cap=${projectCap} project_leases=${projectLeases}` : ''}`;

// One `git worktree list` and a directory read; no size: summing it reads every file of every worktree.
function worktreeLines(ctx) {
  try {
    const n = createGit({ exec: ctx.deps.gitExec ?? gitExec }).listWorktrees(ctx.cwd)
      .filter((w) => w.branch?.startsWith('refs/heads/orq/') && !w.branch.endsWith('/integration')).length;
    const k = fs.existsSync(salvageDir(ctx.cwd)) ? fs.readdirSync(salvageDir(ctx.cwd)).filter((f) => f.endsWith('.patch')).length : 0;
    const patches = k ? `; ${k} salvage patch${k === 1 ? '' : 'es'} in .orq/salvage/ (retained until recovery is verified)` : '';
    return n || k ? [`worktrees: ${n} on orq branches${patches}`] : [];
  } catch {
    return []; // display only
  }
}

// A kit update the orchestrator has not read yet (see `orq wait`).
async function playbookLines(ctx) {
  const line = playbookNotice(ctx, await loadProjectConfig(projectConfigPath(ctx.cwd)));
  const waiting = await inboxCount(ctx.cwd);
  return [...(line ? [line] : []), ...(waiting ? [`inbox: ${waiting} message(s) waiting`] : [])];
}

// The registry as routing sees it (account usage laid over it), and that usage.
async function routingState(ctx) {
  const { usage, registry } = await usageView(ctx, await readRegistry(ctx.env), await loadMachineConfig(machineConfigPath(ctx.env)));
  const shown = notable(usage.instances);
  return { registry, usage, accounts: Object.keys(shown).length ? shown : null };
}

// Between requests: the previous plan was archived and no new plan.json exists yet.
async function noPlan(ctx, json) {
  const s = await slots(ctx);
  const archives = await listArchives(ctx.cwd);
  const u = await routingState(ctx);
  const machine = await admissionView(ctx);
  if (json) {
    ctx.stdout.write(`${JSON.stringify({
      plan: null, cap: s.cap, projectCap: s.projectCap, projectLeases: s.projectLeases, machineLeases: s.live, expiredLeases: s.expired, archives, ...(u.accounts ? { usage: u.accounts } : {}), ...machine.json,
    })}\n`);
    return 0;
  }
  ctx.stdout.write(`${[
    'plan: none', ...goalLines(s.goal, 'status'), ...await playbookLines(ctx), capLine(s, { running: 0, blocked: 0, gating: 0 }), ...machine.lines,
    ...usageLine(u.usage),
    ...(archives.count ? [`archives: ${archives.count} (latest ${archives.latest})`] : []), ...worktreeLines(ctx), ...s.notes, NOTE,
  ].join('\n')}\n`);
  return 0;
}

export async function status(args, ctx) {
  const { flags } = parseFlags(args, { bool: ['json'] }, 'status');
  await assertNotArchiving(ctx.cwd);
  const plan = await readJson(planPath(ctx.cwd), null);
  if (plan === null) return noPlan(ctx, flags.json);
  if (!Array.isArray(plan.units)) throw new CliError(`invalid plan at ${planPath(ctx.cwd)}; run "orq plan check"`);
  const state = await readState(ctx.cwd);
  const s = await slots(ctx);
  const {
    cap, live, expired, abandoned, projectCap, projectLeases,
  } = s;
  const units = plan.units.map((u) => {
    const s = unitOf(state, u.id);
    return { id: u.id, ...s, flagKinds: [...new Set(s.flags.map((f) => f.kind))] };
  });
  const p = state.plan;
  const integration = p.planId ? { branch: p.integrationBranch, head: p.integrationHead, base: p.baseSha } : null;
  const { registry, usage, accounts } = await routingState(ctx); // display only: read outside the lock
  const cooling = Object.entries(registry.instances)
    .filter(([, i]) => i.cooldownUntil != null && i.cooldownUntil > ctx.now())
    .map(([instance, i]) => ({ instance, until: i.cooldownUntil }));
  const who = authorsOf(plan.units.map((u) => u.id), state, registry); // the same value tick routes review/fix on
  const deciding = (await readAsks(ctx.cwd)).asks.filter((a) => a.status === 'running')
    .map((a) => ({ n: a.n, threadId: a.threadId, key: a.key }));
  const machine = await admissionView(ctx); // this machine's pressure, protected services and peers
  const starved = await readStarvation(ctx.cwd); // the last poll's finding (refill.mjs)
  const starving = Number.isInteger(starved?.free) ? { free: starved.free, ready: starved.ready, since: starved.since } : null;
  if (flags.json) {
    ctx.stdout.write(`${JSON.stringify({
      goal: plan.goal, plan: p, integration, authors: who, decisions: deciding, cap, projectCap, projectLeases, machineLeases: live, expiredLeases: expired, cooling, starving, units, ...(accounts ? { usage: accounts } : {}), ...machine.json,
    })}\n`);
    return 0;
  }
  const c = countStates(plan, state);
  ctx.stdout.write(`${[
    `plan: ${plan.goal} (${p.planId ?? 'not started'})`,
    ...goalLines(s.goal, 'status'),
    ...await playbookLines(ctx),
    ...(integration ? [`integration: ${integration.branch} head=${short(integration.head)} base=${short(integration.base)}`] : []),
    ...(s.autonomy === 'continuous' ? [`ship: green=${short(p.green)} shipped=${short(p.shipped)} ships=${p.ships ?? 0}${syncText(p)}`] : []),
    capLine(s, c),
    ...(starving ? [`starving: ${starving.free} free slots, ${starving.ready} ready since ${new Date(starving.since).toISOString()}`] : []),
    ...machine.lines,
    providersLine(registry, ctx.now()),
    ...usageLine(usage),
    ...worktreeLines(ctx),
    ...units.map(unitLine),
    ...(who ? [`authors: max_tier=${who.maxTier} family=${who.family}`] : []),
    ...deciding.map((a) => `ask: decision ${a.n} running thread=${a.threadId} model=${a.key}`),
    ...abandoned,
    ...(cooling.length ? [`cooling: ${cooling.map((c) => `${c.instance} until ${new Date(c.until).toISOString()}`).join(', ')}`] : []),
    ...s.notes,
    NOTE,
  ].join('\n')}\n`);
  return 0;
}
