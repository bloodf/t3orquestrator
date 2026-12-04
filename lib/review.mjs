// Reviews of the integrated result, tracked in .orq/reviews.json (not in the ledger: they commit nothing).
import { readJson, writeJsonAtomic } from './store.mjs';
import { withLock } from './lock.mjs';
import { projectLockPath, reviewsPath } from './paths.mjs';
import { assertNotArchiving, unitOf } from './ledger.mjs';

export const REVIEW_ORDER = '.orq/orders/review.md';
export const MAX_ORDER_LINES = 40;
const TERMINAL = ['completed', 'failed', 'cancelled', 'interrupted'];

export const emptyReviews = () => ({ reviews: [] });
export const nextN = (doc) => doc.reviews.length + 1;
export const findReview = (doc, n) => (n === undefined ? doc.reviews.at(-1) : doc.reviews.find((r) => r.n === n));
export const isEnded = (threadStatus) => TERMINAL.includes(threadStatus);

export const addReview = (doc, review) => ({ reviews: [...doc.reviews, { ...review, n: nextN(doc) }] });

// ended is true only when this call moved the review out of "running": the caller records the outcome once.
// extra: fields recorded with the end (`limited`: its provider stopped it at a limit)
export function endReview(doc, n, status, endedAt, extra = {}) {
  const cur = findReview(doc, n);
  if (!cur || cur.status !== 'running') return { doc, ended: false };
  return { doc: { reviews: doc.reviews.map((r) => (r.n === n ? { ...r, status, endedAt, ...extra } : r)) }, ended: true };
}

export function lastMessage(messages) {
  const text = messages.at(-1)?.text;
  return typeof text === 'string' && text !== '' ? text : '(no message)';
}

// The units a review that records no `units` (one from before 0.26.0) covered: those integrated up to its head.
function unitsAtHead(state, head) {
  const list = state.plan.integrations ?? [];
  const last = list.map((x) => x.head).lastIndexOf(head);
  return last < 0 ? [] : list.slice(0, last + 1).map((x) => x.unit);
}

// The integrated units a new review covers: those no running or completed review covers yet (a review records its
// `units`; an older one covers what was integrated up to its head), else every integrated unit again (a re-review).
export function pendingUnits(ids, state, doc) {
  const integrated = ids.filter((id) => unitOf(state, id).state === 'integrated' && unitOf(state, id).tier !== null);
  const covered = new Set(doc.reviews.filter((r) => r.status !== 'failed').flatMap((r) => (Array.isArray(r.units) ? r.units : unitsAtHead(state, r.head))));
  const left = integrated.filter((id) => !covered.has(id));
  return left.length ? left : integrated;
}

// Split units into review batches, each one a reviewer outside every author family in it can take: reviewable(ids).
// Units with the same author families (familiesOf(id) -> [family]) are tried together first; a unit no reviewer can
// take even alone is uncovered. Each batch keeps the order of `ids`. -> {batches: [[id]], uncovered: [id]}
export function reviewBatches(ids, familiesOf, reviewable) {
  const key = (id) => [...familiesOf(id)].sort().join('+');
  const batches = [];
  const uncovered = [];
  for (const id of [...ids].sort((a, b) => key(a).localeCompare(key(b)))) { // stable: plan order within one key
    const fit = batches.findIndex((b) => reviewable([...b, id]));
    if (fit >= 0) batches[fit] = [...batches[fit], id];
    else if (reviewable([id])) batches.push([id]);
    else uncovered.push(id);
  }
  const order = (list) => [...list].sort((a, b) => ids.indexOf(a) - ids.indexOf(b));
  return { batches: batches.map(order), uncovered: order(uncovered) };
}

export const lineCount = (text) => text.replace(/\n$/, '').split('\n').length;

export const readReviews = (cwd) => readJson(reviewsPath(cwd), emptyReviews());

// Read-modify-write under the project lock; fn(doc) -> {doc, result}. fn must not spawn anything.
export function updateReviews(cwd, fn) {
  return withLock(projectLockPath(cwd), async () => {
    await assertNotArchiving(cwd); // an archive may have started since the caller checked
    const { doc, result } = fn(await readReviews(cwd));
    await writeJsonAtomic(reviewsPath(cwd), doc);
    return result;
  });
}
