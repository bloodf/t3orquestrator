import { controllerEffect, readController } from './controller.mjs';
// Side threads: one leased T3 thread outside the plan, for a review (`orq review`) or a decision (`orq ask`).
// The lease counts against the machine cap from reservation until the outcome is recorded.
import { createT3 } from './t3.mjs';
import { readReviews } from './review.mjs';
import {
  markUsed, recordFailure, recordLimit, recordSuccess,
} from './health.mjs';
import {
  listLeases, removeLease, writeLease, cancelStartReservation, markStartUncertain, recordStartSuccessor,
} from './leases.mjs';
import {
  instanceLeases, reserve, updateRegistry, withMachine,
} from './launch.mjs';
import { leasesDir } from './paths.mjs';
import { classifyFailure, hostRefusal, noThreadCreated } from './limits.mjs';
import { confirmResourceClaim, resourceClaimForReservation } from './resource-budget.mjs';
import { createGit, defaultExec as gitExec } from './git.mjs';
import {
  dependencyLines, eligibleShares, linkThreadWorktree,
} from './share.mjs';

/**
 * Reserve, start under the controller fence, then persist its lease. The caller records the operation before
 * completing the returned reservation. An unrecorded operation retains its intent and cannot be duplicated.
 * kind/n name the lease (`<kind>-<n>`); jobClass is the routing job the model's health is counted under. Returns {threadId}, {noSlot: true} or {error} (the model's failure is recorded).
 */
export async function startSideThread(ctx, {
  bin, c, cap, ttl, kind, n, jobClass, message: order, worktree, branch, title, share = [], install = null,
}) {
  const controllerGeneration = (await readController(ctx.cwd))?.generation;
  // dependencies the main checkout shares with this thread's worktree (decided from git before the launch)
  const git = createGit({ exec: ctx.deps.gitExec ?? gitExec });
  const shared = eligibleShares({
    cwd: ctx.cwd, commit: worktree, paths: share, git,
  });
  const deps = dependencyLines(ctx.cwd, shared, install).join('\n\n');
  const message = deps ? `${deps}\n\n${order}` : order;
  const fx = { cwd: ctx.cwd, env: ctx.env, now: ctx.now, resourceBudgetDeps: ctx.deps.resourceBudgetDeps };
  const dir = leasesDir(ctx.env);
  const unit = `${kind}-${n}`;
  const mark = { kind, [kind]: n };
  let reservation;
  try { reservation = await reserve(fx, {
    unit, attempt: 1, instance: c.instance, model: c.model, mark,
  }, cap, ttl); } catch (e) {
    if (!e.code?.startsWith('RESOURCE_BUDGET_') && e.code !== 'START_OUTCOME_UNCERTAIN' && e.code !== 'START_MODEL_UNAVAILABLE') throw e;
    return { error: e.message, ...(e.code === 'START_OUTCOME_UNCERTAIN' ? { uncertain: true } : {}) };
  }
  if (reservation === null) return { noSlot: true };
  let threadId;
  const runStartedAt = ctx.now();
  let entered = false;
  try {
    ({ threadId } = await controllerEffect(ctx.cwd, ctx.env?.T3CODE_THREAD_ID, async () => {
      if (kind === 'review' && (await readReviews(ctx.cwd)).reviews.length >= n) {
        throw new Error(`review identity ${n} is already recorded; reload before starting another review`);
      }
      entered = true;
      return createT3({ bin, exec: ctx.deps.exec }).startThread({
        project: ctx.cwd, message, provider: c.instance, model: c.model, worktree, branch, title,
      });
    }, controllerGeneration));
  } catch (e) {
    if (!entered || noThreadCreated(e.message)) { // T3 said it created no thread: a proven non-start
      await withMachine(fx, () => cancelStartReservation(dir, reservation, { neverStarted: true }));
      return { error: e.message };
    }
    const note = await withMachine(fx, () => markStartUncertain(dir, reservation, e));
    if (hostRefusal(e.message)) return { error: e.message, note, uncertain: true }; // T3 refused, not the provider
    const limit = classifyFailure(e.message, ctx.now()); // t3 relays the provider's refusal, as for a unit (launch.mjs)
    const running = limit ? await instanceLeases(fx, c.instance, reservation) : undefined; // its own reservation included
    await updateRegistry(fx, (r) => (limit ? recordLimit(r, c.key, limit, ctx.now(), { running }) : recordFailure(r, c.key, { now: ctx.now(), jobClass, kind: 'unknown' })));
    return { error: e.message, note, uncertain: true };
  }
  await withMachine(fx, async () => {
    await recordStartSuccessor(dir, reservation, threadId);
    const resourceClaimId = await resourceClaimForReservation(ctx.env, reservation);
    await confirmResourceClaim(ctx.env, resourceClaimId, threadId);
    await writeLease(dir, {
      threadId, startReservationId: reservation, project: ctx.cwd, unit, instance: c.instance, model: c.model, startedAt: ctx.now(), heartbeatAt: ctx.now(), runStartedAt, blocked: false, ...mark,
      ...(resourceClaimId ? { resourceClaimId } : {}),
    });
  });
  await updateRegistry(fx, (r) => markUsed(r, c.key, ctx.now()));
  if (shared.length === 0) return { threadId, reservation };
  const t3 = createT3({ bin, exec: ctx.deps.exec });
  const l = await linkThreadWorktree({
    t3, git, cwd: ctx.cwd, pause: ctx.deps.pause,
  }, threadId, shared);
  return l.why ? { threadId, reservation, note: `note: ${kind === 'ask' ? 'decision' : kind} ${n}: dependencies not linked: ${l.missing.join(', ')} (${l.why})` } : { threadId, reservation };
}

// Still running: keep its lease fresh so `orq wait` and the TTL do not reap it.
export async function refreshSideLease(fx, threadId) {
  await withMachine(fx, async () => {
    const lease = (await listLeases(leasesDir(fx.env))).find((l) => l.threadId === threadId);
    if (lease) await writeLease(leasesDir(fx.env), { ...lease, heartbeatAt: fx.now() });
  });
}

// Ended: record the model's health once and free the slot. ok: the thread completed (whatever it said);
// done: it did its job (a review that completed, a decision that answered), counted as a first-pass success.
// limit (limits.mjs): its provider stopped it at a quota, sign-out or capacity limit, which cools until the reset.
export async function settleSideThread(fx, {
  key, threadId, jobClass, ok, done = false, limit = null, terminal,
}) {
  const own = limit ? (await listLeases(leasesDir(fx.env))).find((l) => l.threadId === threadId) : null;
  const running = own ? await instanceLeases(fx, own.instance) : undefined; // its own lease is still there
  await updateRegistry(fx, (reg) => {
    if (limit) return recordLimit(reg, key, limit, fx.now(), { running });
    return ok ? recordSuccess(reg, key, { now: fx.now(), jobClass, firstPass: done }) : recordFailure(reg, key, { now: fx.now(), jobClass, kind: 'unknown' });
  });
  await withMachine(fx, () => removeLease(leasesDir(fx.env), threadId, { terminal }));
}
