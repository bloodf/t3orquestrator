import { appendLine, readLines } from '../store.mjs';
import { withLock } from '../lock.mjs';
import fs from 'node:fs/promises';
import { archivingPath, ledgerPath, projectLockPath } from '../paths.mjs';

import { apply, reduce } from '../domain/lifecycle/state.mjs';

// Ledger I/O. Only orq writes the ledger, always under the project lock; never run a subprocess inside `fn`.
// While `orq plan archive` is unfinished the plan state is frozen: everything that reads or writes it refuses,
// so nothing can change between a crash and the re-run that completes the archive.
export async function assertNotArchiving(cwd) {
  let marker;
  try {
    marker = JSON.parse(await fs.readFile(archivingPath(cwd), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return;
    marker = { planId: 'unknown' }; // a torn marker still freezes the project
  }
  const err = new Error(`an archive of plan ${marker.planId ?? marker.name} was interrupted; run "orq plan archive" to finish it (or delete .orq/archiving.json to unfreeze without archiving)`);
  err.exitCode = 4;
  throw err;
}

export async function readState(cwd) {
  await assertNotArchiving(cwd);
  return reduce(await readLines(ledgerPath(cwd)));
}
export const readStateLocked = (cwd) => withLock(projectLockPath(cwd), () => readState(cwd));

// Only for callers already holding projectLockPath, such as a fenced integration transaction.
export async function commitLocked(cwd, fn) {
  await assertNotArchiving(cwd);
  const state = reduce(await readLines(ledgerPath(cwd)));
  const events = await fn(state);
  const next = events.reduce(apply, state);
  for (const e of events) await appendLine(ledgerPath(cwd), e);
  return { state: next, events };
}

export const commit = (cwd, fn) => withLock(projectLockPath(cwd), () => commitLocked(cwd, fn));

