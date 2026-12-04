// No host-history absence or operator assertion can prove that a start never entered T3.
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { listLeases, completeStartReservation, cancelStartReservation } from '../leases.mjs';
import {
  leasesDir, planPath, projectLockPath, projectConfigPath,
} from '../paths.mjs';
import { unitTitle } from '../thread-title.mjs';
import { withMachine } from '../launch.mjs';
import { commitLocked, readState, unitOf } from '../ledger.mjs';
import { createT3 } from '../t3.mjs';
import { loadProjectConfig } from '../config.mjs';
import { readJson } from '../store.mjs';
import { withLock } from '../lock.mjs';
import { inspectNativeStartArtifact, nativeModelRejection } from '../native-start-refusal.mjs';
import { usage, CliError } from './common.mjs';

export const RELEASE_AFTER_MS = 10 * 60_000;
const SLACK_MS = 60_000; // T3's clock and the reservation's may differ a little: the window starts a minute early

const escape = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// the branch a start of this unit makes: orq/<plan>/<unit>-a<n>[-l<n>] (launch.mjs), or orq/<plan>/<unit> for a side
// thread such as review-<n> (side-thread.mjs), or orq/<unit>-<base36 time> for a decision asked before any plan started
// (ask.mjs); a plan not known yet: any plan
const launchBranch = (planId, unit) => new RegExp(`^(orq/${planId ? escape(planId) : '[^/]+'}/${escape(unit)}(-a\\d+(-l\\d+)?)?|orq/${escape(unit)}-[0-9a-z]+)$`);

// A T3 thread that may be this start's, among those updated since the reservation (minus slack). `thread list` carries
// no branch (docs/t3-surface.md), so a branchless one is asked with `thread show`: a branch decides (only this unit's
// launch branch). With none yet, a thread titled as orq titled another plan unit is that unit's; any other on the
// reservation's instance and model may be this start's. A failed show proves nothing. A thread the ledger records as a
// launch (an earlier attempt of this unit still updating, or any other unit's) is never this unrecorded start's.
function mayBeOurs(t3, t, intent, { branch: own, titles, recorded }) {
  if (!(t.updatedAt >= intent.startedAt - SLACK_MS)) return false;
  if (recorded.has(t.id)) return false; // the ledger already names it as another launch: not a start nobody recorded
  let { branch } = t;
  if (!branch) {
    try { branch = t3.showThread(t.id).thread.branch; } catch { return true; }
  }
  if (branch) return own.test(branch);
  if (t.title && t.title !== titles.own && titles.others.has(t.title)) return false;
  return t.instance === intent.instance && t.model === intent.model;
}

// `orq start release <reservation>`: a pending start at least 10 minutes old with no T3 thread of the project that
// carries its identity is proven never to have entered. Its reservation is released and the unit stays queued; the
// evidence goes to .orq/start-recovery/<reservation>.json and, for a plan unit, the ledger (start-released).
async function release(ctx, id) {
  const find = async () => (await listLeases(leasesDir(ctx.env))).find((l) => l.threadId === id);
  const intent = await find();
  if (!intent?.reservation || !intent.startPending || intent.project !== ctx.cwd) throw new CliError(`pending start reservation not owned by this project: ${id}`, 4);
  // a lease that names this reservation as its start: the thread exists and reconcile adopts it
  const successor = (await listLeases(leasesDir(ctx.env))).find((l) => !l.reservation && l.startReservationId === id);
  if (successor) throw new CliError(`start release: refused: lease ${successor.threadId} records this start; run "orq start reconcile ${id}"`, 4);
  const age = ctx.now() - intent.startedAt;
  if (!(age >= RELEASE_AFTER_MS)) throw new CliError(`start release: refused: the reservation is ${Math.max(0, Math.floor(age / 60_000))} min old; T3 may still be starting it (wait until it is 10 min old)`, 4);
  const config = await loadProjectConfig(projectConfigPath(ctx.cwd));
  const t3 = ctx.deps?.t3 ?? createT3({ bin: config.t3?.bin, exec: ctx.deps?.exec });
  let threads;
  try {
    threads = t3.listThreads({ project: ctx.cwd });
  } catch (e) {
    throw new CliError(`start release: refused: T3's threads could not be listed (${String(e.message).split('\n')[0]})`, 4);
  }
  const units = (await readJson(planPath(ctx.cwd), null).catch(() => null))?.units ?? [];
  const spec = intent.kind ? null : units.find((u) => u?.id === intent.unit);
  const titles = {
    own: spec ? unitTitle(spec) : null,
    others: new Set(units.filter((u) => u?.id && u.id !== intent.unit).map(unitTitle)),
  };
  const state = await readState(ctx.cwd);
  const { planId } = state.plan;
  const recorded = new Set(Object.values(state.units).flatMap((u) => (u.launchLog ?? []).map((l) => l.threadId)).filter(Boolean));
  const found = threads.filter((t) => mayBeOurs(t3, t, intent, { branch: launchBranch(planId, intent.unit), titles, recorded }));
  if (found.length) throw new CliError(`start release: refused: T3 thread ${found[0].id} may be this start's (run "orq start reconcile ${id}" once its lease is recorded)`, 4);
  // the launch's own branch moved past its base: something worked in it, whatever T3 lists
  const launch = intent.kind ? null : unitOf(await readState(ctx.cwd), intent.unit).failedLaunch;
  if (launch?.branch) {
    const head = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${launch.branch}^{commit}`], { cwd: ctx.cwd, encoding: 'utf8' });
    // exit 1 is a missing ref; any other failure (git missing, a broken repository) proves nothing
    if (head.status !== 0 && head.status !== 1) throw new CliError(`start release: refused: branch ${launch.branch} could not be read (${head.error?.message ?? `git exit ${head.status}`})`, 4);
    if (head.status === 0 && head.stdout.trim() !== launch.baseSha) throw new CliError(`start release: refused: branch ${launch.branch} has commits past its base; that start may have run`, 4);
  }
  const evidence = {
    outcome: 'released', reservation: intent, checkedAt: ctx.now(), threadsListed: threads.length,
    proof: `no T3 thread of the project updated since ${new Date(intent.startedAt - SLACK_MS).toISOString()} carries unit ${intent.unit} or, without a branch (list and show) and without another unit's title, ${intent.instance}::${intent.model}`,
  };
  return withLock(projectLockPath(ctx.cwd), () => withMachine(ctx, async () => {
    const now = await find(); // unchanged since the threads were listed, or nothing is released
    if (JSON.stringify(now) !== JSON.stringify(intent)) throw new CliError('start release: refused: the reservation changed while T3 was asked; run it again', 4);
    const file = path.join(ctx.cwd, '.orq', 'start-recovery', `${id}.json`);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `${JSON.stringify(evidence)}\n`, { mode: 0o600 });
    await cancelStartReservation(leasesDir(ctx.env), id, { neverStarted: true });
    if (!intent.kind && unitOf(await readState(ctx.cwd), intent.unit).state === 'queued') {
      await commitLocked(ctx.cwd, (s) => (unitOf(s, intent.unit).state === 'queued' ? [{ type: 'start-released', unit: intent.unit, at: ctx.now(), reservation: id, key: `${intent.instance}::${intent.model}`, proof: evidence.proof }] : []));
    }
    ctx.stdout.write(`${JSON.stringify(evidence)}\n`);
    return 0;
  }));
}

export async function start(args, ctx) {
  const [action, id] = args;
  if (!['inspect', 'reconcile', 'release'].includes(action) || args.length !== 2 || !/^[A-Za-z0-9._-]+$/.test(id ?? '') || id.includes('..')) {
    throw usage('start: usage: start inspect <reservation> | start reconcile <reservation> | start release <reservation>');
  }
  if (action === 'release') return release(ctx, id);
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
