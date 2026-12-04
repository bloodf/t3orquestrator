// orq review start|show: a reviewer thread on another model family reads the integrated result.
import { assertNotArchiving, authorsOf, readState } from '../ledger.mjs';
import { loadProjectConfig } from '../config.mjs';
import { readJson } from '../store.mjs';
import { REVIEW_ORDER } from '../review.mjs';
import { planPath, projectConfigPath } from '../paths.mjs';
import { CliError, parseFlags, usage } from './common.mjs';
import { show } from './review-show.mjs';
import {
  launchReview, none, planReviews, readOrder,
} from './review-launch.mjs';

async function start(flags, ctx) {
  const plan = await readJson(planPath(ctx.cwd), null);
  const state = await readState(ctx.cwd);
  if (state.plan.planId === null || !plan?.units || !authorsOf(plan.units.map((u) => u.id), state)) {
    throw new CliError('review: nothing integrated yet', 4);
  }
  const orderFile = flags.order ?? REVIEW_ORDER;
  const order = await readOrder(ctx.cwd, orderFile);
  const config = await loadProjectConfig(projectConfigPath(ctx.cwd));
  if (!config.t3) throw new CliError('no usable t3; run "orq init"');
  // one review per batch of units not reviewed yet, each on a family none of its authors is of (planReviews)
  const { batches, uncovered, families, all } = await planReviews(ctx, plan, state);
  const head = state.plan.integrationHead;
  let code = 0;
  for (const units of batches) {
    const scoped = units.length !== all.length || uncovered.length > 0;
    const tag = scoped ? ` units=${units.join(',')}` : '';
    const r = await launchReview(ctx, {
      plan, state, config, order, orderFile, head, units, scoped,
    });
    if (r.none) {
      code = none(ctx, r.none, scoped ? units : null);
      continue;
    }
    if (r.error) throw new CliError(r.uncertain
      ? `review: ${r.note ?? r.error}; reconcile the pending start before another attempt`
      : `review: start failed on ${r.c.key}; run it again for the next candidate`, 4);
    ctx.stdout.write(`review ${r.n}: thread=${r.threadId} model=${r.c.key} head=${head.slice(0, 12)}${tag}\n${r.note ? `${r.note}\n` : ''}`);
  }
  if (uncovered.length) {
    code = none(ctx, { blocked: 'family', retryAt: null, reason: `no usable model outside the author families (${families(uncovered).join(', ')}) of units ${uncovered.join(', ')}; a review never runs on its author's family` }, uncovered);
  }
  return code; // 4 when any batch did not start: the orchestrator retries or reports those units
}

export async function review(args, ctx) {
  const { flags, positional } = parseFlags(args, { value: ['order'] }, 'review');
  const [sub, n] = positional;
  const usageText = 'review: usage: review start [--order <file>] | review show [<n>]';
  await assertNotArchiving(ctx.cwd);
  if (sub === 'start' && positional.length === 1) return start(flags, ctx);
  if (sub === 'show' && positional.length <= 2 && flags.order === undefined) {
    if (n !== undefined && !/^[1-9]\d*$/.test(n)) throw usage(usageText);
    return show(n === undefined ? undefined : Number(n), ctx);
  }
  throw usage(usageText);
}
