// orq unit reconcile-authors [<id>]: for ledgers written before launch-never-ran was recorded. Each launch with a T3
// thread is read again; where T3 and git prove it never ran (never-ran.mjs), launch-never-ran is appended, so its
// model is no author. Existing events are never edited. A thread T3 cannot show changes nothing and exits 4.
import { commit, unitOf } from '../ledger.mjs';
import { readLines } from '../store.mjs';
import { ledgerPath, projectConfigPath } from '../paths.mjs';
import { loadProjectConfig } from '../config.mjs';
import { createT3 } from '../t3.mjs';
import { proveNeverRan } from '../never-ran.mjs';
import { CliError } from './common.mjs';

// launched events with a thread, numbered as the reducer numbers them (per unit, in ledger order)
function launches(events, only) {
  const count = {};
  return events.filter((e) => e.type === 'launched').map((e) => {
    count[e.unit] = (count[e.unit] ?? 0) + 1;
    return { ...e, launch: count[e.unit] };
  }).filter((e) => e.threadId && (!only || e.unit === only));
}

export async function reconcileAuthors(ctx, only) {
  const events = await readLines(ledgerPath(ctx.cwd));
  const todo = launches(events, only);
  if (only && todo.length === 0) throw new CliError(`unit ${only} has no launch with a T3 thread`);
  const config = await loadProjectConfig(projectConfigPath(ctx.cwd));
  const t3 = ctx.deps?.t3 ?? createT3({ bin: config.t3?.bin, exec: ctx.deps?.exec });
  const lines = [];
  const proven = [];
  let unreadable = 0;
  for (const e of todo) { // t3 and git run outside the lock
    const r = proveNeverRan(t3, ctx.cwd, { threadId: e.threadId, branch: e.branch, start: e.continues ?? e.baseSha });
    if (r.evidence) proven.push({ type: 'launch-never-ran', unit: e.unit, at: ctx.now(), launch: e.launch, key: e.key, threadId: e.threadId, evidence: r.evidence });
    else lines.push(`kept: ${e.unit} launch ${e.launch} ${e.key}: ${r.why}`);
    if (r.why?.startsWith('T3 could not')) unreadable += 1;
  }
  const { events: added } = await commit(ctx.cwd, (state) => proven.filter((p) => {
    const u = unitOf(state, p.unit);
    return !(u.neverRan ?? []).includes(p.launch) && (u.launchLog ?? []).some((l) => l.launch === p.launch && l.key === p.key && l.threadId === p.threadId);
  }));
  for (const p of added) lines.push(`never ran: ${p.unit} launch ${p.launch} ${p.key} (thread ${p.threadId}): no longer an author`);
  ctx.stdout.write(`${lines.join('\n')}${lines.length ? '\n' : ''}reconciled: ${added.length} launches proven never run\n`);
  if (unreadable) throw new CliError(`unit reconcile-authors: ${unreadable} threads could not be read from T3; nothing was concluded for them`, 4);
  return 0;
}
