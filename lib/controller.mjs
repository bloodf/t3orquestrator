// Local project authority. Aliases share this file and lock; independent host copies do not.
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { projectDir, projectLockPath, projectConfigPath } from './paths.mjs';
import { readJson, writeJsonAtomic } from './store.mjs';
import { withLock } from './lock.mjs';

export const controllerPath = (cwd) => path.join(projectDir(cwd), 'controller.json');
export async function readController(cwd) {
  const c = await readJson(controllerPath(cwd), null);
  if (c !== null && (typeof c !== 'object' || typeof c.projectId !== 'string' || typeof c.threadId !== 'string'
    || typeof c.host !== 'string' || !Number.isSafeInteger(c.generation) || c.generation < 1
    || !['running', 'stopped'].includes(c.desiredState))) throw new Error('invalid controller record; reconcile ownership before acting');
  return c;
}
export const newController = (threadId) => ({ projectId: randomUUID(), host: os.hostname(), threadId, generation: 1, desiredState: 'running' });
export const saveController = (cwd, c) => writeJsonAtomic(controllerPath(cwd), c);

// Caller holds the project lock at side-effect boundaries.
export async function controllerFence(cwd, threadId, generation) {
  const c = await readController(cwd);
  if (!c) return null;
  if (c.host !== os.hostname()) return 'controller belongs to another host';
  if (c.desiredState === 'stopped') return 'controller desired state is stopped';
  if (c.threadId !== threadId || (generation !== undefined && c.generation !== generation)) return 'stale controller ownership';
  if (c.pendingStart) return 'unreconciled start intent';
  return null;
}

// Stop only fences local ORQ effects. It does not prove that T3 threads or host processes terminated.
export const stopController = (cwd) => withLock(projectLockPath(cwd), async () => {
  let c = await readController(cwd);
  if (!c) {
    const config = await readJson(projectConfigPath(cwd), {});
    c = newController(config.orchestrator?.threadId ?? '');
  }
  if (c.desiredState !== 'stopped') c = { ...c, desiredState: 'stopped', generation: c.generation + 1 };
  await saveController(cwd, c);
  return c;
});

// Serialize the external effect with stop/takeover. Callback must not reacquire the project lock.
export const controllerEffect = (cwd, threadId, effect, generation) => withLock(projectLockPath(cwd), async () => {
  const reason = await controllerFence(cwd, threadId, generation);
  if (reason) throw Object.assign(new Error(`controller fenced: ${reason}`), { code: 'CONTROLLER_FENCED' });
  return effect();
});
