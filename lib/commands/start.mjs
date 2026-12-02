// No host-history absence or operator assertion can prove that a start never entered T3.
import fs from 'node:fs/promises';
import path from 'node:path';
import { listLeases, completeStartReservation, cancelStartReservation } from '../leases.mjs';
import { leasesDir, projectLockPath, projectConfigPath } from '../paths.mjs';
import { withMachine } from '../launch.mjs';
import { readState, unitOf } from '../ledger.mjs';
import { loadProjectConfig } from '../config.mjs';
import { readJson } from '../store.mjs';
import { withLock } from '../lock.mjs';
import { inspectNativeStartArtifact, nativeModelRejection } from '../native-start-refusal.mjs';
import { usage, CliError } from './common.mjs';

export async function start(args, ctx) {
  const [action, id] = args;
  if (!['inspect', 'reconcile'].includes(action) || args.length !== 2 || !/^[A-Za-z0-9._-]+$/.test(id ?? '') || id.includes('..')) {
    throw usage('start: usage: start inspect <reservation> | start reconcile <reservation>');
  }
  const recover = () => withMachine(ctx, async () => {
    const dir = leasesDir(ctx.env);
    const leases = await listLeases(dir);
    const intent = leases.find((l) => l.threadId === id);
    if (!intent?.reservation || !intent.startPending || intent.project !== ctx.cwd) {
      throw new CliError(`pending start reservation not owned by this project: ${id}`, 4);
    }
    const successors = leases.filter((l) => !l.reservation && l.startReservationId === id);
    const matching = successors.filter((l) => ['project', 'unit', 'instance', 'model', 'resourceClaimId'].every((k) => l[k] === intent[k])
      && (!intent.successorThreadId || intent.successorThreadId === l.threadId));
    const adoptable = successors.length === 1 && matching.length === 1;
    if (action === 'reconcile' && adoptable) await completeStartReservation(dir, id, matching[0].threadId);
    // Legacy text is accepted only with positive historical native-artifact evidence.
    // No source inspection, app modification, external launch or assertion flag is used.
    if (!adoptable && successors.length === 0 && !intent.successorThreadId
      && leases.filter((l) => l.project === ctx.cwd && l.unit === intent.unit).length === 1) {
      const config = await loadProjectConfig(projectConfigPath(ctx.cwd));
      const unit = unitOf(await readState(ctx.cwd), intent.unit);
      const refusal = nativeModelRejection(intent, unit, config.t3);
      const controller = await readJson(path.join(ctx.cwd, '.orq', 'controller.json'), null);
      const artifact = refusal && controller?.desiredState === 'stopped'
        ? await (ctx.deps?.inspectNativeStartArtifact ?? inspectNativeStartArtifact)(config.t3.bin, intent.startedAt) : null;
      if (artifact) {
        const proof = { ...refusal, artifact, originalReservation: intent };
        if (action === 'reconcile') {
          const file = path.join(ctx.cwd, '.orq', 'start-recovery', `${id}.json`);
          const parent = path.dirname(file);
          await fs.mkdir(parent, { recursive: true });
          if (!(await fs.lstat(parent)).isDirectory() || await fs.realpath(parent) !== parent) throw new CliError('unsafe native-refusal evidence directory', 4);
          let audit;
          try { audit = await fs.open(file, 'wx', 0o600); }
          catch (error) {
            if (error.code !== 'EEXIST') throw error;
            if (!(await fs.lstat(file)).isFile()) throw new CliError('unsafe native-refusal evidence', 4);
            const previous = await readJson(file);
            const stable = (p) => ({ ...p, artifact: { ...p.artifact, observedAt: null } });
            if (JSON.stringify(stable(previous)) !== JSON.stringify(stable(proof))) throw new CliError('conflicting native-refusal evidence; reservation retained', 4);
          }
          if (audit) {
            try { await audit.writeFile(`${JSON.stringify(proof)}\n`); await audit.sync(); }
            finally { await audit.close(); }
          }
          const fd = await fs.open(path.dirname(file), 'r');
          try { await fd.sync(); } finally { await fd.close(); }
          await cancelStartReservation(dir, id, { neverStarted: true });
        }
        ctx.stdout.write(`${JSON.stringify({ reservation: intent, outcome: action === 'reconcile' ? 'native-refusal-reconciled' : 'native-refusal-verified', proof })}\n`);
        return 0;
      }
    }
    ctx.stdout.write(`${JSON.stringify({ reservation: intent, outcome: adoptable ? (action === 'reconcile' ? 'successor-adopted' : 'successor-recorded') : 'UNKNOWN', successorThreadId: adoptable ? matching[0].threadId : null, missingEvidence: adoptable ? null : 'A uniquely linked persisted successor with matching ownership and identity; history absence does not prove non-entry.' })}\n`);
    return action === 'reconcile' && !adoptable ? 4 : 0;
  });
  return action === 'reconcile' ? withLock(projectLockPath(ctx.cwd), recover) : recover();
}
