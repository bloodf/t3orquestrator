// What a coordinator's own activity leaves behind, as opposed to `orq pump`'s: the wait stamp (`orq wait` writes it
// on every call and poll; the watchdog reads it as progress, so a pump's ledger writes never keep a dead orchestrator
// alive), and the notes a pump poll produced, kept in .orq/pump-notes until an `orq wait` has printed them.
// The notes file is written and read under the runner lock.
import fs from 'node:fs/promises';
import path from 'node:path';
import { projectDir } from './paths.mjs';

export const MAX_PUMP_NOTES = 200; // lines kept; the oldest go first
export const waitStampPath = (cwd) => path.join(projectDir(cwd), 'wait-stamp');
export const pumpNotesPath = (cwd) => path.join(projectDir(cwd), 'pump-notes');

export const writeWaitStamp = (cwd, at) => fs.writeFile(waitStampPath(cwd), `${at}\n`);
export const readWaitStamp = (cwd) => fs.readFile(waitStampPath(cwd), 'utf8').then((s) => s.trim(), () => '');

// -> the notes waiting, oldest first, each once
export async function readPumpNotes(cwd) {
  const text = await fs.readFile(pumpNotesPath(cwd), 'utf8').catch((e) => (e.code === 'ENOENT' ? '' : Promise.reject(e)));
  return [...new Set(text.split('\n').filter(Boolean))];
}

// The file holds exactly `notes` (at most MAX_PUMP_NOTES, the newest); none: no file.
async function writePumpNotes(cwd, notes) {
  const kept = notes.slice(-MAX_PUMP_NOTES);
  if (kept.length === 0) await fs.rm(pumpNotesPath(cwd), { force: true });
  else await fs.writeFile(pumpNotesPath(cwd), kept.map((n) => `${n}\n`).join(''));
}

export async function appendPumpNotes(cwd, notes) {
  const fresh = notes.map((n) => n.replace(/\n/g, ' '));
  if (fresh.length === 0) return;
  const before = await readPumpNotes(cwd);
  await writePumpNotes(cwd, [...new Set([...before, ...fresh])]);
}

// After a wait printed `lines`: the pump notes among them are gone from the file, the rest wait for the next one.
export async function clearPrintedPumpNotes(cwd, lines) {
  const shown = new Set(lines);
  const before = await readPumpNotes(cwd);
  const left = before.filter((n) => !shown.has(n));
  if (left.length !== before.length) await writePumpNotes(cwd, left);
}
