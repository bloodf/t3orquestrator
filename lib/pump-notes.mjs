// What a coordinator's own activity leaves behind, as opposed to `orq pump`'s: the wait stamp (`orq wait` writes it
// every poll; the watchdog reads it as progress, so a pump's ledger writes never keep a dead orchestrator alive), and
// the notes a pump poll produced, kept in .orq/pump-notes until the next `orq wait` prints and clears them.
// Both files are written and read under the runner lock.
import fs from 'node:fs/promises';
import path from 'node:path';
import { projectDir } from './paths.mjs';

export const waitStampPath = (cwd) => path.join(projectDir(cwd), 'wait-stamp');
export const pumpNotesPath = (cwd) => path.join(projectDir(cwd), 'pump-notes');

export const writeWaitStamp = (cwd, at) => fs.writeFile(waitStampPath(cwd), `${at}\n`);
export const readWaitStamp = (cwd) => fs.readFile(waitStampPath(cwd), 'utf8').then((s) => s.trim(), () => '');

export async function appendPumpNotes(cwd, notes) {
  if (notes.length) await fs.appendFile(pumpNotesPath(cwd), notes.map((n) => `${n.replace(/\n/g, ' ')}\n`).join(''));
}

// -> the notes, once: the file is removed after reading
export async function takePumpNotes(cwd) {
  const text = await fs.readFile(pumpNotesPath(cwd), 'utf8').catch((e) => (e.code === 'ENOENT' ? '' : Promise.reject(e)));
  if (text === '') return [];
  await fs.rm(pumpNotesPath(cwd), { force: true });
  return [...new Set(text.split('\n').filter(Boolean))];
}
