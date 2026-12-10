import { findCycle, overlapErrors, topoOrder } from './graph.mjs';
import { evidenceWarning, outsidePaths } from '../../evidence-check.mjs';

const ID = /^[a-z0-9][a-z0-9-]*$/;
const MAX_ORDER_LINES = 40;

const blank = (s) => typeof s !== 'string' || s.trim() === '';
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStrings = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string' && x !== '');
const idsOf = (units) => units.map((u) => u.id);

// Type errors only: a unit that has any is skipped by every deeper check.
function shapeErrors(u, label) {
  if (!isObject(u)) return [`${label}: must be an object`];
  const errs = ['id', 'title', 'job', 'evidence', 'order']
    .filter((k) => typeof u[k] !== 'string').map((k) => `${label}: ${k} must be a string`);
  if (!isStrings(u.paths)) errs.push(`${label}: paths must be an array of non-empty strings`);
  for (const k of ['deps', 'forbidden']) {
    if (u[k] !== undefined && !isStrings(u[k])) errs.push(`${label}: ${k} must be an array of non-empty strings`);
  }
  // setup: false skips checks.setup in this unit's gate (a unit that needs no install, such as docs)
  // share: false keeps the worker's worktree and gate from linking the main checkout's dependency directories
  for (const k of ['setup', 'share']) {
    if (u[k] !== undefined && typeof u[k] !== 'boolean') errs.push(`${label}: ${k} must be true or false`);
  }
  return errs;
}

function orderErrors(u, orderFile) {
  const at = `unit ${u.id}`;
  if (blank(u.order)) return [`${at}: order (work-order file) must be set`];
  const { outside, missing, lines } = orderFile;
  if (outside) return [`${at}: order must be a file under .orq/`];
  if (missing) return [`${at}: work order ${u.order} is missing`];
  return lines > MAX_ORDER_LINES ? [`${at}: work order has ${lines} lines, limit is ${MAX_ORDER_LINES}`] : [];
}

function unitErrors(u, jobs, orderFile) {
  const errs = [];
  const at = `unit ${u.id}`;
  if (!ID.test(u.id)) errs.push(`unit id "${u.id}" must match ${ID}`);
  if (u.id.startsWith('verification-')) errs.push(`${at}: verification- is reserved for explicit verification requests`);
  if (!(u.job in jobs)) errs.push(`${at}: unknown job "${u.job}"; valid jobs: ${Object.keys(jobs).join(', ')}`);
  if (u.paths.length === 0) errs.push(`${at}: paths must not be empty`);
  if (blank(u.evidence)) errs.push(`${at}: evidence must not be empty`);
  return [...errs, ...orderErrors(u, orderFile)];
}

export function planShape(plan, claimsError) {
  const invalid = (errors) => ({ errors, good: [], known: [] });
  if (!isObject(plan)) return invalid(['plan must be an object']);
  const errors = [];
  if (blank(plan.goal)) errors.push('goal must be a non-empty string');
  const claims = claimsError(plan.claims);
  if (claims) errors.push(claims);
  if (!Array.isArray(plan.units)) return invalid([...errors, 'units must be an array']);
  if (plan.units.length === 0) errors.push('plan has no units');
  const label = (u, i) => (isObject(u) && typeof u.id === 'string' ? `unit ${u.id}` : `units[${i}]`);
  const good = plan.units.filter((u, i) => {
    const errs = shapeErrors(u, label(u, i));
    errors.push(...errs);
    return errs.length === 0;
  });
  return { good, known: plan.units.filter(isObject).map((u) => u.id), errors };
}

export function checkPlan({ good, known, errors: shapeErrors }, { jobs, done, orderFiles, root, home }) {
  const errors = [...shapeErrors];
  const ids = idsOf(good);
  ids.forEach((id, i) => { if (ids.indexOf(id) !== i) errors.push(`duplicate unit id "${id}"`); });
  for (const [i, u] of good.entries()) {
    errors.push(...unitErrors(u, jobs, orderFiles[i]));
    for (const d of u.deps ?? []) if (!known.includes(d)) errors.push(`unit ${u.id}: dependency "${d}" does not exist`);
  }
  const cycle = findCycle(good);
  if (cycle) errors.push(`dependency cycle among units: ${cycle.join(' -> ')}`);
  else errors.push(...overlapErrors(good, done));
  const warnings = good.flatMap((u) => {
    const found = outsidePaths(u.evidence, { root, home });
    return found.length ? [evidenceWarning(u.id, found)] : [];
  });
  return {
    ok: errors.length === 0, errors, order: errors.length === 0 ? topoOrder(good) : [], warnings,
  };
}
