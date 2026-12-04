// Inventory gate scratch, including older sibling allocations. Uncertain registry/process ownership retains it.
import fs from 'node:fs';
import path from 'node:path';
import { reduce, unitOf } from './ledger.mjs';
import { readLines } from './store.mjs';
import { pidAlive } from './gaterun.mjs';
import { ledgerPath, projectDir, unitDir } from './paths.mjs';
import { artifactRetentionReason } from './artifacts.mjs';

// Unless a gate of that unit may be running.
export function gateBusy(cwd, state, name) {
  const m = /^(.*)\.gate-(\d+)-\d+(?:-[0-9a-f-]{36})?$/.exec(name);
  const unit = m ? m[1] : name;
  if ((m && pidAlive(Number(m[2]))) || unitOf(state, unit).state === 'gating') return true;
  let pids = [];
  try {
    pids = fs.readdirSync(unitDir(cwd, unit)).filter((f) => /^gate-\d+\.pid$/.test(f));
  } catch {
    return false;
  }
  return pids.some((f) => {
    let text;
    try {
      text = fs.readFileSync(path.join(unitDir(cwd, unit), f), 'utf8');
    } catch {
      return false; // gone since the listing: that gate finished
    }
    const pid = Number(text.trim());
    return !(pid > 0) || pidAlive(pid); // an empty pid file: a gate being started
  });
}

export function gateLeftovers(cwd, state) {
  const root = path.join(projectDir(cwd), 'gate');
  let names = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  return names.filter((n) => !gateBusy(cwd, state, n)).map((n) => path.join(root, n));
}

// Checked again on a fresh read of the ledger right before it goes: worker removals before it can take minutes.
export async function removeGate(cwd, dir, measure = true) {
  if (gateBusy(cwd, reduce(await readLines(ledgerPath(cwd))), path.basename(dir))) return { error: 'its gate is running' };
  return { error: artifactRetentionReason(cwd, dir) };
}
