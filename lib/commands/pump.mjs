// orq pump: one headless poll for every registered project whose runner lock is free, so launches, gate starts,
// integrations and lease cleanup go on while no coordinator sits in `orq wait`. It takes the lock `orq wait` takes,
// runs exactly one poll (the same one), releases it and exits. It never judges: no decision line, no inbox, no
// pending-request or peer advice; units that need judgment stay parked for the coordinator. A held lock is skipped
// silently (a coordinator is at work there). Runs from the watchdog tick every minute; also callable by hand.
import { readController, controllerFence } from '../controller.mjs';
import { registeredProjects } from '../claims.mjs';
import { assertNotArchiving } from '../ledger.mjs';
import { withLock } from '../lock.mjs';
import { runnerLockPath } from '../paths.mjs';
import { parseFlags, usage } from './common.mjs';
import { prepare, poll } from './wait.mjs';
import { syncBase } from './wait-sync.mjs';
import { appendPumpNotes } from '../pump-notes.mjs';

const firstLine = (e) => String(e?.message ?? e).split('\n')[0];

// One project -> log lines, or null when there is nothing to say: its lock is held, it has no plan, or its controller
// is stopped, on another host or mid-takeover (that is the watchdog's business).
export async function pumpProject(ctx, project) {
  let controller;
  try {
    controller = await readController(project);
  } catch (e) {
    return [`${project}: not pumped: ${firstLine(e)}`]; // an unreadable controller record: nobody may act for it
  }
  // the pump acts for the project's controller thread, so the fenced effects (launch, integrate, gate) accept it
  const fence = controller ? await controllerFence(project, controller.threadId, controller.generation) : null;
  if (fence) return null;
  const { T3CODE_THREAD_ID: _own, ...env } = ctx.env ?? {};
  const pctx = {
    ...ctx, cwd: project, env: controller ? { ...env, T3CODE_THREAD_ID: controller.threadId } : env, controllerGeneration: controller?.generation,
  };
  try {
    return await withLock(runnerLockPath(project), async () => {
      await assertNotArchiving(project);
      const prepared = await prepare(pctx);
      const run = { ...prepared, unknown: new Set(), notes: [], pump: true }; // pump: starvation goes to the inbox
      if (prepared.tickConfig.continuous) run.beforeFinal = () => syncBase(pctx, run, { fresh: true });
      run.fx.controllerGeneration = pctx.controllerGeneration;
      const { launched } = await poll(run);
      await appendPumpNotes(project, run.notes); // the next `orq wait` tells the coordinator
      return [`${project}: pumped, ${launched} launched`, ...run.notes.map((n) => `${project}: ${n}`)];
    }, { timeoutMs: 0, record: { pump: true } }); // wait, ship and archive wait for a pump instead of refusing
  } catch (e) {
    if (String(e.message).startsWith(`lock busy: ${runnerLockPath(project)}`)) return null; // a coordinator is in `orq wait`
    if (String(e.message).startsWith('no valid plan')) return null; // nothing to drive
    return [`${project}: not pumped: ${firstLine(e)}`];
  }
}

// Every registered project, one after another (each poll holds only its own project's lock). -> log lines
export async function pumpAll(ctx) {
  const lines = [];
  for (const { project } of await registeredProjects(ctx.env)) {
    const line = await pumpProject(ctx, project);
    if (line) lines.push(...line);
  }
  return lines;
}

export async function pump(args, ctx) {
  const { positional } = parseFlags(args, {}, 'pump');
  if (positional.length) throw usage('pump: usage: pump');
  const lines = await pumpAll(ctx);
  if (lines.length) ctx.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}
