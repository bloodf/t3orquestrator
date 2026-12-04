// orq maint: the machine maintenance shipped with the kit (maint.mjs, maint/*.sh).
//   maint install [--dry-run]: install or update the cron (Linux) or launchd (macOS) entries for tmp-churn (hourly),
//     disk-clean (every 6 hours) and prune (every 30 minutes), at minutes staggered per machine, and the watchdog tick
//     (every minute). Each runs through ~/.t3orq/bin/orq-maint, which names this kit: after a kit upgrade, running
//     `maint install` again is the whole upgrade of the schedules. Idempotent; never RunAtLoad.
//   maint prune [--dry-run]: for every orq project on the machine, `worktree prune --force` and the gate cache prune.
//   maint keep [<project>...]: the paths disk-clean must keep, one per line (leased projects, worktrees of leased and
//     working T3 threads). Exit 1 on any doubt: disk-clean and tmp-churn then delete nothing.
import { install, keepPaths, maintenanceHeld } from '../maint.mjs';
import { orqProjects, pruneAll } from '../maint-prune.mjs';
import { installWatchdog } from './watchdog.mjs';
import { CliError, parseFlags, refuseWorker, usage } from './common.mjs';

export async function maint(args, ctx) {
  const [sub, ...rest] = args;
  if (sub === 'install') {
    const { flags, positional } = parseFlags(rest, { bool: ['dry-run'] }, 'maint install');
    if (positional.length) throw usage('maint install: usage: maint install [--dry-run]');
    const dryRun = Boolean(flags['dry-run']);
    const lines = install({
      env: { ...process.env, ...ctx.env }, exec: ctx.deps.exec, dryRun, ...(ctx.deps.maint ?? {}),
    });
    const held = maintenanceHeld(ctx.env);
    const wd = held ? { lines: [], ok: true } : await installWatchdog(ctx, dryRun);
    ctx.stdout.write(`${[...lines, ...wd.lines].join('\n')}\n`);
    return wd.ok ? 0 : 1;
  }
  if (sub === 'prune') {
    const { flags, positional } = parseFlags(rest, { bool: ['dry-run'] }, 'maint prune');
    if (positional.length) throw usage('maint prune: usage: maint prune [--dry-run]');
    await refuseWorker(ctx);
    const stamp = new Date((ctx.now ?? Date.now)()).toISOString();
    const lines = flags['dry-run'] ? (await orqProjects(ctx.env)).map((p) => `would prune ${p}`) : await pruneAll(ctx);
    ctx.stdout.write(`${(lines.length ? lines : ['nothing to prune']).map((l) => `${stamp} maint prune ${l}`).join('\n')}\n`);
    return 0;
  }
  if (sub === 'keep') {
    const { positional } = parseFlags(rest, {}, 'maint keep');
    let paths;
    try {
      paths = await keepPaths(ctx, positional);
    } catch (e) {
      throw new CliError(`maint keep: ${e.message}`, 1);
    }
    if (paths.length) ctx.stdout.write(`${paths.join('\n')}\n`);
    return 0;
  }
  throw usage('maint: usage: maint install [--dry-run] | maint keep [<project>...] | maint prune [--dry-run]');
}
