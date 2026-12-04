// `orq maint prune`, scheduled every 30 minutes by `orq maint install`: for every orq project on this machine (those
// `orq plan check` registered and those a lease names), the cleanup `orq worktree prune --force` runs, and idle gate
// checkouts lose their dependency and framework caches (gate-prune.mjs). Nothing names a project by hand.
import fs from 'node:fs';
import path from 'node:path';
import { registeredProjects } from './claims.mjs';
import { listLeases, readGateLeases } from './leases.mjs';
import { loadProjectConfig } from './config.mjs';
import { assertNotArchiving } from './ledger.mjs';
import { createGit, defaultExec as gitExec } from './git.mjs';
import { cleanAll } from './cleanup.mjs';
import { cleanupLines, t3Threads } from './sweep.mjs';
import { pruneCaches } from './worktree-caches.mjs';
import { maintenanceHeld } from './maint.mjs';
import { gateLeasesDir, leasesDir, projectConfigPath, projectDir } from './paths.mjs';

const firstLine = (e) => String(e?.message ?? e).split('\n')[0];

export async function orqProjects(env) {
  const leases = await listLeases(leasesDir(env)).catch(() => []);
  const gates = await readGateLeases(gateLeasesDir(env)).catch(() => []);
  const named = [...(await registeredProjects(env).catch(() => [])).map((r) => r.project), ...[...leases, ...gates].map((l) => l.project)];
  return [...new Set(named.filter((p) => typeof p === 'string' && path.isAbsolute(p) && fs.existsSync(projectDir(p))))].sort();
}

async function pruneProject(ctx, project) {
  await assertNotArchiving(project);
  const config = await loadProjectConfig(projectConfigPath(project)).catch(() => ({}));
  const lines = [];
  const threads = await t3Threads({ ...ctx, cwd: project }); // null when unknown: nothing is forced, worker caches stay
  const fx = {
    cwd: project, env: ctx.env, now: ctx.now ?? Date.now, git: createGit({ exec: ctx.deps.gitExec ?? gitExec }),
  };
  if (config.cleanup !== false) { // `cleanup: false` keeps finished worktrees until asked
    lines.push(...cleanupLines(await cleanAll(fx, { threads, force: threads !== null, measure: false })));
  }
  lines.push(...await pruneCaches(fx, { threads, ...(ctx.deps.heldPaths ? { held: ctx.deps.heldPaths } : {}) }));
  return lines;
}

// -> output lines, each "<project>: <line>"; one project's failure is its own line and the others still run
export async function pruneAll(ctx) {
  if (maintenanceHeld(ctx.env)) return ['maintenance held: maintenance.hold exists; nothing pruned'];
  const out = [];
  for (const project of await orqProjects(ctx.env)) {
    try {
      out.push(...(await pruneProject(ctx, project)).map((l) => `${project}: ${l}`));
    } catch (e) {
      out.push(`${project}: not pruned: ${firstLine(e)}`);
    }
  }
  return out;
}
