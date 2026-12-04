// Starting a review thread: shared by `orq review start` and the replacement `orq review show` starts for a failed one.
import fs from 'node:fs/promises';
import path from 'node:path';
import { route as pick } from '../route.mjs';
import { authorsOf, unitOf } from '../ledger.mjs';
import { loadMachineConfig } from '../config.mjs';
import { resolveCap } from '../probe.mjs';
import {
  DEFAULT_LEASE_TTL_MINUTES, completeStartReservation, countActive, listLeases, runningByInstance,
} from '../leases.mjs';
import { withMachine } from '../launch.mjs';
import { startSideThread } from '../side-thread.mjs';
import { reviewTitle } from '../thread-title.mjs';
import { underOrq } from '../plan.mjs';
import {
  addReview, lineCount, MAX_ORDER_LINES, pendingUnits, readReviews, reviewBatches, updateReviews,
} from '../review.mjs';
import { leasesDir, machineConfigPath } from '../paths.mjs';
import {
  CliError, playbook, readRoutingRegistry, usage,
} from './common.mjs';

export async function readOrder(cwd, file) {
  if (!underOrq(file, cwd) || !path.posix.normalize(file).startsWith('.orq/orders/')) {
    throw usage('review: --order must be a file under .orq/orders/');
  }
  let text;
  try {
    const full = path.join(cwd, file);
    if (!(await fs.stat(full)).isFile()) throw new CliError(`review: order ${file} is not a regular file`, 4);
    text = await fs.readFile(full, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') throw new CliError(`review: order file ${file} is missing`, 4);
    throw e;
  }
  const lines = lineCount(text);
  if (lines > MAX_ORDER_LINES) throw new CliError(`review: order file ${file} has ${lines} lines, limit is ${MAX_ORDER_LINES}`, 4);
  return text;
}

// units: the units a scoped review would have covered, named on the line
export function none(ctx, { blocked, retryAt, reason }, units = null) {
  ctx.stdout.write(`none blocked=${blocked}${units ? ` units=${units.join(',')}` : ''} retry_at=${retryAt === null ? '-' : new Date(retryAt).toISOString()} reason="${reason}"\n`);
  return 4;
}

// units: the units the review covers (its authors' families are excluded); unset: every unit of the plan
async function chooseCandidate(ctx, plan, state, config, exclude = [], avoidInstances = [], units = null) {
  const machine = await loadMachineConfig(machineConfigPath(ctx.env));
  const registry = await readRoutingRegistry(ctx, machine);
  const author = authorsOf(units ?? plan.units.map((u) => u.id), state, registry);
  const ttl = (config.leaseTtlMinutes ?? DEFAULT_LEASE_TTL_MINUTES) * 60_000;
  const result = pick({
    registry,
    defaultLimit: machine.perInstanceLimit,
    rules: playbook('routing.json'),
    job: 'review',
    authorTier: author.maxTier,
    authorFamily: author.families, // the family of every author of the covered units: a reviewer is of none of them
    exclude,
    avoidInstances, // instances of earlier reviews that failed: another instance first
    running: runningByInstance(await listLeases(leasesDir(ctx.env)), ctx.now(), ttl),
    now: ctx.now(),
  });
  const activeLeases = countActive(await listLeases(leasesDir(ctx.env)), ctx.now(), ttl); // their memory is already in use
  const { cap } = resolveCap({ machine: ctx.deps.readMachine(), config: machine.cap ? { cap: machine.cap } : {}, activeLeases });
  return { result, cap, ttl };
}

/**
 * The review batches of `orq review start`: the integrated units not reviewed yet (pendingUnits), split so that every
 * batch has a model outside all its authors' families. -> {batches: [[id]], uncovered: [id], families(ids), all: [id]}
 */
export async function planReviews(ctx, plan, state) {
  const machine = await loadMachineConfig(machineConfigPath(ctx.env));
  const registry = await readRoutingRegistry(ctx, machine);
  const ids = plan.units.map((u) => u.id);
  const all = pendingUnits(ids, state, await readReviews(ctx.cwd));
  const families = (list) => authorsOf(list, state, registry).families;
  const reviewable = (list) => {
    const a = authorsOf(list, state, registry);
    return pick({
      registry, rules: playbook('routing.json'), job: 'review', authorTier: a.maxTier, authorFamily: a.families, now: ctx.now(),
    }).blocked !== 'family'; // cooling or a limit passes: the start says so for its own batch
  };
  return { ...reviewBatches(all, (id) => families([id]), reviewable), families, all };
}

// The order a review of only some units gets: the order file, then which units and commits it covers.
export function scopedOrder(order, units, state) {
  const lines = units.map((id) => {
    const u = unitOf(state, id);
    const range = u.baseSha && u.headSha ? ` (${u.baseSha.slice(0, 12)}..${u.headSha.slice(0, 12)})` : '';
    return `- ${id}: branch ${u.branch ?? '-'}${range}`;
  });
  return `${order.replace(/\n*$/, '\n')}\nReview scope: only these integrated units and their commits; other units are reviewed on another model family.\n${lines.join('\n')}\n`;
}

/**
 * Start review n on the best candidate (excluding `exclude` keys). The record keeps the order file, the units it
 * covers and, for a replacement, the review it replaces. units: unset covers every unit of the plan; scoped: the order
 * names the units (scopedOrder). -> {n, c, threadId} | {none: route result} | {error, c}.
 */
export async function launchReview(ctx, {
  plan, state, config, order, orderFile, head, exclude = [], avoidInstances = [], replaces = null, units = null, scoped = false,
}) {
  const { result, cap, ttl } = await chooseCandidate(ctx, plan, state, config, exclude, avoidInstances, units);
  if (result.candidates.length === 0) return { none: result };
  const c = result.candidates[0];
  const n = (await readReviews(ctx.cwd)).reviews.length + 1;
  const started = await startSideThread(ctx, {
    bin: config.t3.bin, c, cap, ttl, kind: 'review', n, jobClass: 'review', message: scoped && units ? scopedOrder(order, units, state) : order, worktree: head, share: config.share ?? [], install: config.install ?? null, branch: `orq/${state.plan.planId}/review-${n}`, title: reviewTitle(n, plan, state),
  });
  if (started.noSlot) return { none: { blocked: 'limit', retryAt: null, reason: 'cap reached' } };
  if (started.error) return { error: started.error, c, uncertain: started.uncertain, note: started.note };
  const { threadId } = started;
  // The pending review identity remains reserved through this durable record.
  const added = await updateReviews(ctx.cwd, (doc) => {
    const next = addReview(doc, {
      threadId, key: c.key, instance: c.instance, model: c.model, tier: c.tier, family: c.family, head, orderFile, startedAt: ctx.now(), status: 'running', endedAt: null,
      ...(units ? { units } : {}), ...(scoped ? { scoped } : {}), ...(replaces ? { replaces } : {}),
    });
    return { doc: next, result: next.reviews.at(-1).n };
  });
  await withMachine({ env: ctx.env }, () => completeStartReservation(leasesDir(ctx.env), started.reservation, threadId));
  return {
    n: added, c, threadId, note: started.note,
  };
}
