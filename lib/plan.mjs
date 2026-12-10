import os from 'node:os';
import path from 'node:path';
import { claimsError } from './claims.mjs';
import { checkPlan, planShape } from './domain/planning/validation.mjs';
import { inspectOrder } from './infrastructure/planning/order-files.mjs';

export { literalPrefix, readyUnits } from './domain/planning/graph.mjs';
export { underOrq } from './infrastructure/planning/order-files.mjs';

// cwd: the project root, so a work order symlinked out of .orq/ is refused (see underOrq).
// done: ids of units the ledger has integrated or dropped (their paths are free again).
// warnings: evidence that runs a file outside the repository; never an error (home: to resolve `~/`, for tests).
export function validatePlan(plan, {
  jobs, exists, readFile, cwd, home = os.homedir(), done = new Set(),
}) {
  if (typeof cwd !== 'string') throw new Error('validatePlan: cwd (the project root) is required');
  const shape = planShape(plan, claimsError);
  const orderFiles = shape.good.map(({ order }) =>
    order.trim() ? inspectOrder(order, { cwd, exists, readFile }) : null);
  return checkPlan(shape, { jobs, done, orderFiles, root: shape.good.length ? path.resolve(cwd) : cwd, home });
}
