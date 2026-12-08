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
import { readJson, writeJsonAtomic } from '../store.mjs';
import { emptyRegistry } from '../registry.mjs';
import {
  DEFAULT_LEASE_TTL_MINUTES, countActive, defaultGateCap, gateCounts, listLeases, liveGateLeases,
} from '../leases.mjs';
import {
  assertNotArchiving, commit, doneUnits, readState, unitOf, FINAL,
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
import { hasProof, proofKey } from '../proof.mjs';
import { GATE_RAMP_CORES } from '../tick-gates.mjs';
import { ramp } from '../tick-util.mjs';
import { decide, evidenceNote, staleNote, timeoutLines, withNotes } from './wait-report.mjs';
import { staleBase, syncBase } from './wait-sync.mjs';
import { sweepNotes, PUMP_SWEEP_BUDGET_MS, SWEEP_BUDGET_MS } from '../sweep.mjs';
import { pruneCaches } from '../worktree-caches.mjs';
import { GATING_NOTE_END, gatingHold } from '../gating-cap.mjs';

const GATING_EVERY_MS = 30_000;
import { orqProjects } from '../maint-prune.mjs';
import { playbookNotice } from './kit-info.mjs';
import { readGoal } from './project.mjs';
import { takeInbox } from './inbox.mjs';
import { recoverDeadGate } from './gate-artifacts.mjs';
import {
  byId, readPlanFiles, settleLine, settleList,
} from '../settle.mjs';
import { holdText, machineAdmission } from '../admission.mjs';
import { startCleanup } from '../maint.mjs';
import { tmpfsInodesHigh } from '../storage.mjs';
import { clearPrintedPumpNotes, readPumpNotes, writeWaitStamp } from '../pump-notes.mjs';
import { attention, ownQueue } from '../attention.mjs';
import { strayFiles, strayNotes, strayThreads } from '../strays.mjs';
import { refill } from '../refill.mjs';

const realSleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const defined = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

export async function prepare(ctx) {
  const plan = await readJson(planPath(ctx.cwd), null);
  const at = (f) => path.join(ctx.cwd, f);
  const rules = playbook('routing.json');
  // a ledger that cannot be read (archiving) is reported after the plan's own errors, by replacedPlan's read below
  const state = plan && await readState(ctx.cwd).catch(() => null);
  const checked = plan && validatePlan(plan, {
    cwd: ctx.cwd, jobs: rules.jobs, exists: (f) => fs.existsSync(at(f)), readFile: (f) => fs.readFileSync(at(f), 'utf8'), done: state ? doneUnits(state) : undefined,
  });
  if (!checked?.ok) {
    // only a missing plan is told to plan its next part: an invalid one may have units in flight
    const goal = plan === null ? await readGoal(ctx.cwd).catch(() => undefined) : undefined;
    throw new CliError(['no valid plan; run "orq plan check"', ...goalLines(goal, 'noPlan')].join('\n'), 4);
  }
  if (plan.units.some((u) => u.id === FINAL)) throw new CliError(`unit id "${FINAL}" is reserved for the final gate; rename it`, 4);
  const replaced = replacedPlan(plan, state ?? await readState(ctx.cwd));
  if (replaced) throw new CliError(replaced, 4);
  const config = await loadProjectConfig(projectConfigPath(ctx.cwd));
  if (!config.t3) throw new CliError('no usable t3; run "orq init"');
  const machine = await loadMachineConfig(machineConfigPath(ctx.env));
  const facts = ctx.deps.readMachine();
  const capConfig = machine.cap ? { cap: machine.cap } : {}; // the cap itself is resolved on every poll
  const proof = proofKey(ctx.cwd, config.checks, ctx.deps.gitExec ?? gitExec);
  const fx = {
    cwd: ctx.cwd, env: ctx.env, now: ctx.now, t3: createT3({ bin: config.t3.bin, exec: ctx.deps.exec }),
    git: createGit({ exec: ctx.deps.gitExec ?? gitExec }), spawnGate: ctx.deps.spawnGate ?? spawnGateRun, isAlive: ctx.deps.isAlive ?? pidAlive, deps: ctx.deps, cleanup: config.cleanup !== false,
    threadError: (id, after) => threadError(ctx, machine, id, { after }),
    gateCap: machine.gateCap ?? defaultGateCap(facts.availableMemBytes), // every project's gates (gaterun.mjs); unset: memory and running gates, each poll
    checks: config.checks, // an integrated unit proves this check set (proof.mjs)
  };
  const tickConfig = defined({
    stallMinutes: config.stallMinutes, gateConcurrency: config.gateConcurrency, leaseTtlMinutes: config.leaseTtlMinutes, finalDebounceMinutes: config.finalDebounceMinutes,
    perInstanceLimit: machine.perInstanceLimit, continuous: config.autonomy === 'continuous' || undefined, proven: (await provenProject(ctx.cwd)) || hasProof(ctx.env, proof) || undefined,
  });
  return {
    fx, plan, config, capConfig, facts, cores: facts.cores, availableMemBytes: facts.availableMemBytes, rules, tickConfig, pollMs: (config.pollSeconds ?? 15) * 1000, machine,
    playbookLine: playbookNotice(ctx, config), evidence: evidenceNote(checked.warnings),
  };
}

// A gate that died on an unresolved earlier allocation (its processes were killed) is reconciled and preserved, with
// proof that every owner died, and marked recovered so the tick starts it again (gate-artifacts.mjs).
async function collectGates(fx, plan, state, continuous, notes) {
  const out = {};
  for (const { id } of plan.units) {
    const u = unitOf(state, id);
    if (u.state === 'gating' && u.gateStarts > 0) out[id] = await recoverDeadGate(fx, id, u.attempt, await collectGate(fx, id, u.attempt, u.headSha), notes);
  }
  const p = state.plan;
  // continuous: a final run belongs to the head it started on, wherever the integration head is now
  const head = continuous ? p.finalHead : p.integrationHead;
  const started = continuous ? (p.finalHeadStarts ?? 0) > 0 : p.finalGateStarts > 0;
  if (started && p.final?.head !== head) out[FINAL] = await recoverDeadGate(fx, FINAL, 1, await collectGate(fx, FINAL, 1, head), notes);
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

// A failed probe holds new launches and gates, except a failed read tagged cpu or io (admission.mjs), which is noted
// and holds nothing. Running work and evidence collection still finish.
async function admit(run) {
  try {
    const a = await machineAdmission(run.fx, run.machine);
    // a tmpfs /tmp with 80% of its inodes used: clean before it holds
    if (a.storageHeld || tmpfsInodesHigh(run.fx.deps.statfs ? { statfs: run.fx.deps.statfs } : {})) await cleanOnce(run, a);
    return a;
  } catch (e) {
    const reason = `machine admission probe failed (${String(e.message).split('\n')[0]})`;
    const holds = e.probe !== 'cpu' && e.probe !== 'io';
    const note = `note: ${reason}; ${holds ? 'new work is held' : 'nothing is held'}`;
    if (!run.notes.includes(note)) run.notes.push(note);
    if (!holds) return { held: false, launchHeld: false, since: null, reasons: [], launchReasons: [] };
    return {
      held: true, launchHeld: true, since: run.admission?.since ?? run.fx.now(), reasons: [reason], launchReasons: [reason],
    };
  }
}

// A filesystem under its free-space limit: one cleanup run (maint/), at most once an hour on this machine.
async function cleanOnce(run, a) {
  try {
    const opts = run.fx.deps.spawnClean ? { spawnClean: run.fx.deps.spawnClean } : {};
    const why = a.storageHeld ? `disk low (${a.reasons.filter((r) => r.startsWith('disk ')).join('; ')})` : '/tmp is a tmpfs with 80% or more of its inodes used';
    if (await startCleanup(run.fx, opts)) run.notes.push(`note: ${why}; started one cleanup run (maint/tmp-churn.sh, maint/disk-clean.sh)`);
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
  const gates = await collectGates(fx, plan, before, run.tickConfig.continuous, run.notes);
  await refreshQuota(fx, run.machine); // real account quota, at most every 5 minutes (quota.mjs); never throws
  const usage = await readUsage(fx, await readJson(registryPath(fx.env), emptyRegistry()), run.machine); // outside the lock
  run.admission = await admit(run); // probes outside the lock
  // the facts the admission probe read this poll; a failed probe keeps the last ones (the cap and the gate cap follow
  // the memory left on every poll)
  const facts = run.admission.facts ?? run.facts;
  run.facts = facts;
  run.availableMemBytes = facts.availableMemBytes;
  // unit gates still in checks.setup over every project, at most one per 16 cores; a hold of load, cpu, io or busy
  // alone lets one gate run at a time on the machine (gaterun.mjs re-checks both under the machine lock)
  fx.gateRamp = ramp(run.cores, GATE_RAMP_CORES);
  fx.gateOneAtATime = run.admission.held && !run.admission.launchHeld;
  const hold = run.admission?.held ? { reasons: run.admission.reasons, launch: run.admission.launchReasons ?? run.admission.reasons } : null;
  // too many units of every project wait in gating with their worktrees: no new author until gates drain (outside the lock)
  // counted at most every GATING_EVERY_MS: it reads every project's ledger and worktree list
  if (!run.gating || fx.now() - run.gating.at >= GATING_EVERY_MS || fx.now() < run.gating.at) {
    const value = await advice(run, 'units waiting in gating', gatingHold({
      projects: [fx.cwd, ...await orqProjects(fx.env)], git: fx.git, cwd: fx.cwd, cap: run.machine.gatingCap ?? null, ...(fx.deps.statfs ? { statfs: fx.deps.statfs } : {}),
    }));
    run.gating = { at: fx.now(), value };
  }
  const gating = run.gating.value;
  // the note says the hold while it lasts: once gates drained, the earlier one goes
  const stale = run.notes.findIndex((n) => n.endsWith(GATING_NOTE_END) && n !== `note: ${gating?.reason}`);
  if (stale >= 0) run.notes.splice(stale, 1); // in place: the notes array is shared by the call
  if (gating?.reason && !run.notes.includes(`note: ${gating.reason}`)) run.notes.push(`note: ${gating.reason}`);
  let out;
  await commit(fx.cwd, async (state) => {
    const leases = await listLeases(leasesDir(fx.env));
    run.cap = resolveCap({ machine: facts, config: run.capConfig, activeLeases: countActive(leases, fx.now(), (run.tickConfig.leaseTtlMinutes ?? DEFAULT_LEASE_TTL_MINUTES) * 60_000) }).cap;
    const live = await liveGateLeases(gateLeasesDir(fx.env), { isAlive: fx.isAlive, procStart: fx.procStart, now: fx.now() });
    const counts = gateCounts(live);
    if (run.machine.gateCap == null) fx.gateCap = defaultGateCap(run.availableMemBytes, live.length);
    const machineGates = { ...counts, cap: fx.gateCap };
    const unreadable = `note: ${counts.unreadable} gate lease files in ${gateLeasesDir(fx.env)} could not be read; they count against the gate cap but not the setup ramp`;
    if (counts.unreadable > 0 && !run.notes.includes(unreadable)) run.notes.push(unreadable);
    const registry = applyUsage(await readJson(registryPath(fx.env), emptyRegistry()), usage, run.machine, fx.now());
    out = tick({
      plan, state, threads, registry, rules: run.rules, leases, cap: run.cap, projectCap: run.config.cap, project: fx.cwd, gates, machineGates, config: run.tickConfig, now: fx.now(), hold, gatingHold: gating?.reason ?? null, cores: run.cores,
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
  // a continuous plan with fewer startable units than free slots: the backlog or the coordinator refills it
  if (run.tickConfig.continuous && !run.admission.launchHeld) {
    const notes = (await advice(run, 'starvation', refill(run, out.report))) ?? [];
    // A fresh, throttled reminder needs the coordinator, not another eight minutes of polling.
    // Only an existing goal authorizes further planning; running workers and all gates stay intact.
    run.planningDue = Boolean(run.config.goal && notes.some((n) => n.startsWith('note: starving:')));
    for (const n of notes) if (!run.notes.includes(n)) run.notes.push(n);
  }
  await cleanAfterPoll(run);
  const slotWaiting = [...new Set([...out.report.slotWaiting, ...capped])];
  return { report: { ...out.report, noSlots: slotWaiting.length > 0, slotWaiting }, launched };
}

// After integrations: the worktrees of units that ended this poll go (sweep.mjs), in `orq wait` and `orq pump` alike.
// While a disk holds new work the sweep runs every minute and, at most every CACHE_PRUNE_MS, idle gate checkouts and
// the worktrees of stopped worker threads lose their dependency and cache directories (worktree-caches.mjs). Both share
// one time budget, so the pump's poll stays well under the PUMP_WAIT_MS others wait for it.
const CACHE_PRUNE_MS = 5 * 60_000;
async function cleanAfterPoll(run) {
  const { fx } = run;
  const tight = run.admission.storageHeld === true;
  const clock = fx.clock ?? Date.now;
  const deadline = clock() + (run.pump ? PUMP_SWEEP_BUDGET_MS : SWEEP_BUDGET_MS);
  if (fx.cleanup) {
    const state = await readState(fx.cwd);
    run.notes.push(...await sweepNotes(fx, state, run.listed, { tight, budgetMs: deadline - clock() }));
  }
  if (!tight) return;
  try {
    const stamp = path.join(projectDir(fx.cwd), 'cache-prune.json');
    const last = await readJson(stamp, null).catch(() => null);
    if (Number.isFinite(last?.at) && fx.now() - last.at < CACHE_PRUNE_MS && fx.now() >= last.at) return;
    await writeJsonAtomic(stamp, { at: fx.now() });
    const threads = fx.t3.listThreads({ project: fx.cwd }); // read again: this poll may have sent a thread a new turn
    const lines = await pruneCaches(fx, {
      threads, tight, deadline, clock, ...(fx.deps?.heldPaths ? { held: fx.deps.heldPaths } : {}),
    });
    run.notes.push(...lines.map((l) => (l.startsWith('note: ') ? l : `note: disk low; ${l}`)));
  } catch (e) {
    run.notes.push(`note: cache prune failed: ${String(e.message).split('\n')[0]}`);
  }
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
    const waits = await advice(run, 'pending requests and peers', attention(ctx, run, state, report)); // a request, or a peer with room
    if (waits) return finish(ctx, run, waits);
    const stale = continuous ? staleBase(ctx, run.config, state.plan) : null;
    const lines = decide({ plan: run.plan, report, state, launched, goal: run.config.goal, continuous, stale });
    const note = stale && !lines?.[0].startsWith('ship-blocked:') ? staleNote(state.plan.green, stale) : null; // once per call
    if (note && !run.notes.includes(note)) run.notes.push(note);
    if (lines && continuous) await noteFinalFail(run.fx, lines, state);
    const left = deadline - ctx.now();
    const planning = run.planningDue
      ? ['planning: capacity is available for the authorized goal; append independent remaining work, then orq wait; do not duplicate active work or invent scope'] : null;
    const out = lines ?? planning ?? (left <= 0 ? timeoutLines(run.plan, state, report, run.cap, run.config.cap, ctx.now(), continuous) : null);
    // a timeout says it in its own `waiting:` line
    if (lines && report.held && run.admission.held) run.notes.unshift(`note: this machine starts ${run.admission.launchHeld ? 'nothing new' : 'no new gates beyond one at a time'} (${holdText(run.admission, ctx.now())}); ${report.heldBack} launches or checks wait`);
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
