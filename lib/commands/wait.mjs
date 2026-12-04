import { readController, controllerFence } from '../controller.mjs';
// orq wait: drive the plan until something needs the orchestrator, then print one summary line.
import fs from 'node:fs';
import path from 'node:path';
import { createT3 } from '../t3.mjs';
import { createGit, defaultExec as gitExec } from '../git.mjs';
import { validatePlan } from '../plan.mjs';
import { replacedPlan } from '../plan-guard.mjs';
import { loadMachineConfig, loadProjectConfig } from '../config.mjs';
import { resolveCap } from '../probe.mjs';
import { withRunnerLock } from '../lock.mjs';
import { readJson } from '../store.mjs';
import { emptyRegistry } from '../registry.mjs';
import {
  DEFAULT_LEASE_TTL_MINUTES, countActive, defaultGateCap, listLeases, liveGateLeases,
} from '../leases.mjs';
import {
  assertNotArchiving, commit, readState, unitOf, FINAL,
} from '../ledger.mjs';
import { tick } from '../tick.mjs';
import { perform } from '../effects.mjs';
import { collectGate, spawnGateRun, pidAlive } from '../gaterun.mjs';
import { adoptLaunches, tendLeases } from '../reconcile.mjs';
import { observeThreads } from '../wait-threads.mjs';
import { goalLines } from '../goal.mjs';
import {
  gateLeasesDir, leasesDir, machineConfigPath, planPath, projectConfigPath, projectDir, registryPath, runnerLockPath,
} from '../paths.mjs';
import { CliError, parseFlags, playbook, usage } from './common.mjs';
import { applyUsage, readUsage } from '../usage-source.mjs';
import { refreshQuota } from '../quota.mjs';
import { threadError } from '../t3-log.mjs';
import { provenProject } from '../archive-move.mjs';
import { decide, evidenceNote, staleNote, timeoutLines, withNotes } from './wait-report.mjs';
import { staleBase, syncBase } from './wait-sync.mjs';
import { sweepNotes } from '../sweep.mjs';
import { playbookNotice } from './kit-info.mjs';
import { readGoal } from './project.mjs';
import { takeInbox } from './inbox.mjs';
import {
  byId, readPlanFiles, settleLine, settleList,
} from '../settle.mjs';
import { holdText, machineAdmission } from '../admission.mjs';
import { startCleanup } from '../maint.mjs';
import { clearPrintedPumpNotes, readPumpNotes, writeWaitStamp } from '../pump-notes.mjs';
import { attention, ownQueue } from '../attention.mjs';
import { strayFiles, strayNotes, strayThreads } from '../strays.mjs';

const realSleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const defined = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

export async function prepare(ctx) {
  const plan = await readJson(planPath(ctx.cwd), null);
  const at = (f) => path.join(ctx.cwd, f);
  const rules = playbook('routing.json');
  const checked = plan && validatePlan(plan, {
    cwd: ctx.cwd, jobs: rules.jobs, exists: (f) => fs.existsSync(at(f)), readFile: (f) => fs.readFileSync(at(f), 'utf8'),
  });
  if (!checked?.ok) {
    // only a missing plan is told to plan its next part: an invalid one may have units in flight
    const goal = plan === null ? await readGoal(ctx.cwd).catch(() => undefined) : undefined;
    throw new CliError(['no valid plan; run "orq plan check"', ...goalLines(goal, 'noPlan')].join('\n'), 4);
  }
  if (plan.units.some((u) => u.id === FINAL)) throw new CliError(`unit id "${FINAL}" is reserved for the final gate; rename it`, 4);
  const replaced = replacedPlan(plan, await readState(ctx.cwd));
  if (replaced) throw new CliError(replaced, 4);
  const config = await loadProjectConfig(projectConfigPath(ctx.cwd));
  if (!config.t3) throw new CliError('no usable t3; run "orq init"');
  const machine = await loadMachineConfig(machineConfigPath(ctx.env));
  const facts = ctx.deps.readMachine();
  const capConfig = machine.cap ? { cap: machine.cap } : {}; // the cap itself is resolved on every poll
  const fx = {
    cwd: ctx.cwd, env: ctx.env, now: ctx.now, t3: createT3({ bin: config.t3.bin, exec: ctx.deps.exec }),
    git: createGit({ exec: ctx.deps.gitExec ?? gitExec }), spawnGate: ctx.deps.spawnGate ?? spawnGateRun, isAlive: ctx.deps.isAlive ?? pidAlive, deps: ctx.deps, cleanup: config.cleanup !== false,
    threadError: (id, after) => threadError(ctx, machine, id, { after }),
    gateCap: machine.gateCap ?? defaultGateCap(facts.cores), // gates of every project on this machine (gaterun.mjs)
  };
  const tickConfig = defined({
    stallMinutes: config.stallMinutes, gateConcurrency: config.gateConcurrency, leaseTtlMinutes: config.leaseTtlMinutes, finalDebounceMinutes: config.finalDebounceMinutes,
    perInstanceLimit: machine.perInstanceLimit, continuous: config.autonomy === 'continuous' || undefined, proven: (await provenProject(ctx.cwd)) || undefined,
  });
  return {
    fx, plan, config, capConfig, rules, tickConfig, pollMs: (config.pollSeconds ?? 15) * 1000, machine,
    playbookLine: playbookNotice(ctx, config), evidence: evidenceNote(checked.warnings),
  };
}

async function collectGates(fx, plan, state, continuous) {
  const out = {};
  for (const { id } of plan.units) {
    const u = unitOf(state, id);
    if (u.state === 'gating' && u.gateStarts > 0) out[id] = await collectGate(fx, id, u.attempt, u.headSha);
  }
  const p = state.plan;
  // continuous: a final run belongs to the head it started on, wherever the integration head is now
  const head = continuous ? p.finalHead : p.integrationHead;
  const started = continuous ? (p.finalHeadStarts ?? 0) > 0 : p.finalGateStarts > 0;
  if (started && p.final?.head !== head) out[FINAL] = await collectGate(fx, FINAL, 1, head);
  return out;
}

// An early final-fail is reported once per head: record it, so the next one printed is for a newer head.
async function noteFinalFail(fx, lines, state) {
  const head = state.plan.final?.head;
  if (!lines[0].startsWith('final-fail: ') || !head) return;
  await commit(fx.cwd, (s) => (s.plan.noted === head ? [] : [{ type: 'final-noted', unit: null, at: fx.now(), head }]));
}

// Once per call per thread: T3 reported a status this version does not know (the thread is treated as running).
function noteUnknownStatus(run, threads) {
  for (const t of threads) {
    if (!t.unknownStatus || run.unknown.has(t.id)) continue;
    run.unknown.add(t.id);
    run.notes.push(`note: thread ${t.id} has status "${t.unknownStatus}" that this version does not know; treated as running`);
  }
}

// Probe failure holds new allocations; running work and evidence collection can still finish.
async function admit(run) {
  try {
    const a = await machineAdmission(run.fx, run.machine);
    if (a.storageHeld) await cleanOnce(run, a);
    return a;
  } catch (e) {
    const reason = `machine admission probe failed (${String(e.message).split('\n')[0]})`;
    const note = `note: ${reason}; new work is held`;
    if (!run.notes.includes(note)) run.notes.push(note);
    return { held: true, since: run.admission?.since ?? run.fx.now(), reasons: [reason] };
  }
}

// A filesystem under its free-space limit: one cleanup run (maint/), at most once an hour on this machine.
async function cleanOnce(run, a) {
  try {
    const opts = run.fx.deps.spawnClean ? { spawnClean: run.fx.deps.spawnClean } : {};
    if (await startCleanup(run.fx, opts)) run.notes.push(`note: disk low (${a.reasons.filter((r) => r.startsWith('disk ')).join('; ')}); started one cleanup run (maint/tmp-churn.sh, maint/disk-clean.sh)`);
  } catch (e) {
    run.notes.push(`note: the cleanup run could not start (${String(e.message).split('\n')[0]})`);
  }
}

// Own queue, pending requests and peers are advice: a failure is said once and the plan goes on. What could not be
// recorded as told is not told, so a failing disk cannot make every call return at once.
const advice = (run, what, promise) => promise.catch((e) => {
  const note = `note: ${what} could not be checked (${e.code ?? String(e.message).split('\n')[0]})`; // a code: the message names a temp file
  if (!run.notes.includes(note)) run.notes.push(note);
  return null;
});

// Once per call, after the first poll's adoption: threads and .orq/ files orq did not make (strays.mjs).
async function noteStrays(run, listed) {
  if (run.straysNoted) return;
  run.straysNoted = true;
  const leases = await listLeases(leasesDir(run.fx.env));
  const keep = [run.config.orchestrator?.threadId, run.fx.env?.T3CODE_THREAD_ID];
  run.notes.push(...strayNotes(strayThreads(listed, leases, keep), await strayFiles(run.fx.cwd)));
}

export async function poll(run) {
  const { fx, plan } = run;
  const listed = fx.t3.listThreads({ project: fx.cwd }); // t3 runs outside every lock
  run.listed = listed; // read again for the settle line, without another t3 call
  await adoptLaunches(fx, listed);
  await advice(run, 'threads and files made outside orq', noteStrays(run, listed));
  const before = await readState(fx.cwd);
  const threads = observeThreads(fx, plan, before, listed);
  noteUnknownStatus(run, [...listed, ...Object.values(threads)]);
  const tended = await tendLeases(fx, before, { ...Object.fromEntries(listed.map((t) => [t.id, t])), ...threads }, {
    ttlMs: (run.tickConfig.leaseTtlMinutes ?? DEFAULT_LEASE_TTL_MINUTES) * 60_000,
    ...(run.tickConfig.stallMinutes ? { stallMs: run.tickConfig.stallMinutes * 60_000 } : {}),
  });
  run.notes.push(...tended.notes);
  const gates = await collectGates(fx, plan, before, run.tickConfig.continuous);
  await refreshQuota(fx, run.machine); // real account quota, at most every 5 minutes (quota.mjs); never throws
  const usage = await readUsage(fx, await readJson(registryPath(fx.env), emptyRegistry()), run.machine); // outside the lock
  run.admission = await admit(run); // probes outside the lock
  const facts = fx.deps.readMachine(); // the cap follows the memory left on every poll
  const hold = run.admission?.held ? { reasons: run.admission.reasons, protect: run.admission.protectHeld === true } : null;
  let out;
  await commit(fx.cwd, async (state) => {
    const leases = await listLeases(leasesDir(fx.env));
    run.cap = resolveCap({ machine: facts, config: run.capConfig, activeLeases: countActive(leases, fx.now(), (run.tickConfig.leaseTtlMinutes ?? DEFAULT_LEASE_TTL_MINUTES) * 60_000) }).cap;
    const machineGates = { cap: fx.gateCap, running: (await liveGateLeases(gateLeasesDir(fx.env), { isAlive: fx.isAlive, procStart: fx.procStart, now: fx.now() })).length };
    const registry = applyUsage(await readJson(registryPath(fx.env), emptyRegistry()), usage, run.machine, fx.now());
    out = tick({
      plan, state, threads, registry, rules: run.rules, leases, cap: run.cap, projectCap: run.config.cap, project: fx.cwd, gates, machineGates, config: run.tickConfig, now: fx.now(), hold,
    });
    return out.events;
  });
  run.notes.push(...out.report.notes);
  let launched = 0;
  const capped = []; // the slot was taken (by another project or a review) between this tick and the reservation
  for (const a of out.actions) {
    // the integrate before it may have moved the head this poll: origin's base is merged first, so the run counts
    if (a.type === 'final-gate' && run.beforeFinal) await run.beforeFinal();
    const r = await perform(fx, a, run);
    if (a.type === 'launch' && (r?.threadId || r?.orphaned)) launched += 1;
    if (r?.skipped === 'cap reached') capped.push(a.unit);
    run.notes.push(...[r?.note, ...(r?.notes ?? [])].filter(Boolean));
  }
  const slotWaiting = [...new Set([...out.report.slotWaiting, ...capped])];
  return { report: { ...out.report, noSlots: slotWaiting.length > 0, slotWaiting }, launched };
}

// The decision line, then `settle:` (threads done for good, to settle in T3) when there is one, then notes and details.
async function finish(ctx, run, out) {
  let line = null;
  try {
    line = settleLine(settleList({ ...(await readPlanFiles(projectDir(ctx.cwd))), threads: byId(run.listed ?? []) }));
  } catch { /* advice only: an unreadable file must not hide the decision */ }
  // decision line, then the playbook line (a kit update), then settle: neither is a note, neither is ever trimmed
  const lead = [out[0], ...[run.playbookLine, line].filter(Boolean)];
  return printed(ctx, run, withNotes([...lead, ...out.slice(1)], run.notes, 7, lead.length));
}

// What this call prints: the pump notes among it leave .orq/pump-notes; notes past the cap stay for the next call.
async function printed(ctx, run, lines) {
  if (run.pumpNotes?.length) await advice(run, 'notes from orq pump', clearPrintedPumpNotes(ctx.cwd, lines));
  return lines;
}

async function loop(ctx, run, maxSeconds) {
  const deadline = ctx.now() + maxSeconds * 1000;
  const sleep = ctx.sleep ?? realSleep;
  // what pumps noted while no coordinator ran: told once, then cleared (under the runner lock, like the pump's writes)
  run.pumpNotes = (await advice(run, 'notes from orq pump', readPumpNotes(ctx.cwd))) ?? [];
  run.notes.push(...run.pumpNotes);
  for (;;) {
    const fence = await controllerFence(ctx.cwd, ctx.env?.T3CODE_THREAD_ID, run.fx.controllerGeneration);
    if (fence) throw new CliError(`controller fenced: ${fence}`, 4);
    await advice(run, 'the wait stamp', writeWaitStamp(ctx.cwd, ctx.now())); // the watchdog's sign of a live coordinator
    // within one poll of its arrival; the thread's own queue within a minute
    const message = await takeInbox(ctx, run) ?? await advice(run, 'this thread\'s own queue', ownQueue(ctx, run));
    if (message) return printed(ctx, run, [...message, ...run.pumpNotes.filter((n) => !message.includes(n))]);
    const { continuous } = run.tickConfig;
    if (continuous) await syncBase(ctx, run); // before the tick: a merged base is this poll's integration head
    const { report, launched } = await poll(run);
    const state = await readState(ctx.cwd);
    if (run.fx.cleanup) run.notes.push(...await sweepNotes(run.fx, state, run.listed)); // after integrations, before any return
    const waits = await advice(run, 'pending requests and peers', attention(ctx, run, state, report)); // a request, or a peer with room
    if (waits) return finish(ctx, run, waits);
    const stale = continuous ? staleBase(ctx, run.config, state.plan) : null;
    const lines = decide({ plan: run.plan, report, state, launched, goal: run.config.goal, continuous, stale });
    const note = stale && !lines?.[0].startsWith('ship-blocked:') ? staleNote(state.plan.green, stale) : null; // once per call
    if (note && !run.notes.includes(note)) run.notes.push(note);
    if (lines && continuous) await noteFinalFail(run.fx, lines, state);
    const left = deadline - ctx.now();
    const out = lines ?? (left <= 0 ? timeoutLines(run.plan, state, report, run.cap, run.config.cap, ctx.now(), continuous) : null);
    // a timeout says it in its own `waiting:` line
    if (lines && report.held) run.notes.unshift(`note: this machine starts nothing new (${holdText(run.admission, ctx.now())}); ${report.heldBack} launches or checks wait`);
    if (out) return finish(ctx, run, out);
    await sleep(Math.min(run.pollMs, left));
  }
}

// early: notes from the inbox check before the plan was read; they also follow a refusal.
async function runPlan(ctx, early, maxSeconds) {
  await assertNotArchiving(ctx.cwd);
  const prepared = await prepare(ctx).catch((e) => { throw early.length ? new CliError([e.message, ...early].join('\n'), e.exitCode) : e; });
  const run = { ...prepared, unknown: new Set(), notes: [...early, prepared.evidence].filter(Boolean) }; // once per call
  if (prepared.tickConfig.continuous) run.beforeFinal = () => syncBase(ctx, run, { fresh: true });
  run.fx.controllerGeneration = ctx.controllerGeneration;
  const lockFile = runnerLockPath(ctx.cwd);
  try {
    return await withRunnerLock(lockFile, () => loop(ctx, run, maxSeconds), ctx.deps?.runnerLock); // a pump's poll is waited for
  } catch (e) {
    if (!e.message.startsWith(`lock busy: ${lockFile}`)) throw e;
    const held = await readJson(lockFile, null);
    if (held?.pump) throw new CliError(`orq pump poll still running (pid ${held.pid ?? 'unknown'}); retry`, 5);
    throw new CliError(`another orq wait is running (pid ${held?.pid ?? 'unknown'})`, 5);
  }
}

export async function wait(args, ctx) {
  const generation = (await readController(ctx.cwd))?.generation;
  const fence = await controllerFence(ctx.cwd, ctx.env?.T3CODE_THREAD_ID, generation);
  if (fence) throw new CliError(`controller fenced: ${fence}`, 4);
  ctx = { ...ctx, controllerGeneration: generation };
  // the watchdog's sign of a live coordinator, on every call: one that returns a message or finds no plan counts too.
  // Advice only: a project without .orq/ (or a full disk) has no stamp, and the call goes on.
  await writeWaitStamp(ctx.cwd, ctx.now()).catch(() => {});
  const { flags } = parseFlags(args, { value: ['max-seconds'] }, 'wait');
  const maxSeconds = flags['max-seconds'] === undefined ? 480 : Number(flags['max-seconds']);
  if (!Number.isInteger(maxSeconds) || maxSeconds < 1) throw usage('wait: --max-seconds must be a positive integer');
  const early = { notes: [] };
  const lines = await takeInbox(ctx, early) ?? await runPlan(ctx, early.notes, maxSeconds); // the inbox first: with or without a plan
  ctx.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}
