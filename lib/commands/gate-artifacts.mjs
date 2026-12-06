// Inspect, reconcile or preserve retained allocations. Absence never supplies completion proof; reconcile records
// proof that the owner and every active reader are dead before preserve may move the checkout.
import fs from 'node:fs';
import path from 'node:path';
import {
  compactGateArtifact, readGateArtifact, artifactRetentionReason, preserveGateArtifact, reconcileGateArtifact,
} from '../artifacts.mjs';
import { processesUsing } from '../process-identity.mjs';
import { createGit, defaultExec } from '../git.mjs';
import { withLock } from '../lock.mjs';
import { gateFile, projectLockPath, projectConfigPath } from '../paths.mjs';
import { commitLocked } from '../ledger.mjs';
import { loadProjectConfig, DEFAULT_FINAL_TIMEOUT_MINUTES, DEFAULT_UNIT_TIMEOUT_MINUTES } from '../config.mjs';
import { parseFlags, refuseWorker, usage } from './common.mjs';

export function inspectGateArtifact(repo, dir) {
  const reason = artifactRetentionReason(repo, dir);
  try {
    const record = readGateArtifact(repo, dir);
    const terminal = ['disposed', 'preserved'].includes(record.state.phase);
    return { ...record, status: terminal ? record.state.phase.toUpperCase() : 'UNKNOWN',
      reason, missingProof: terminal ? [] : [
        'Original allocation owner and authority are required for disposal.',
        'Observed normal foreground completion, an exact scope verifier or reconcile proof that every owner died is required.',
        'Every reader must be released; directory identity, HEAD and all checkout data must be verified.',
      ] };
  } catch (error) {
    return { status: 'UNKNOWN', reason, missingProof: [error.message] };
  }
}

// Move the retained checkout to .orq/preserved-gates with ordinary Git. Caller holds the project lock.
function preserveLocked(repo, dir, git) {
  const record = readGateArtifact(repo, dir);
  return preserveGateArtifact(repo, dir, record.identity.id, {
    verifyCheckout: (identity) => {
      if (git.headSha(dir) !== identity.commit || git.commonDir(dir) !== git.commonDir(repo)
        || !git.listWorktrees(repo).some((w) => w.path === dir)) throw new Error('registered checkout identity changed');
    },
    move: (from, to, identity) => {
      git.raw(repo, ['worktree', 'move', '--', from, to]);
      if (git.headSha(to) !== identity.commit || git.commonDir(to) !== git.commonDir(repo)
        || git.listWorktrees(repo).some((w) => w.path === from)
        || !git.listWorktrees(repo).some((w) => w.path === to)) throw new Error('preserved Git registration is unverified');
    },
  });
}

// Reconcile, then record the evidence in the ledger. Caller holds the project lock.
// The longest step timeout of a unit or final gate bounds how old a legacy ownerless lock must be.
async function reconcileLocked(repo, dir, unit, git, options) {
  const config = await loadProjectConfig(projectConfigPath(repo)).catch(() => ({}));
  const timeoutMs = Math.max(config.finalTimeoutMinutes ?? DEFAULT_FINAL_TIMEOUT_MINUTES, config.unitTimeoutMinutes ?? DEFAULT_UNIT_TIMEOUT_MINUTES) * 60000;
  const registered = (p) => git.listWorktrees(repo).some((w) => w.path === p);
  const result = reconcileGateArtifact(repo, dir, { timeoutMs, registered, ...options });
  if (!result.reconciled) return result;
  const e = result.evidence;
  try {
    await commitLocked(repo, () => [{
      type: 'gate-artifact-reconciled', unit, at: e.at, artifactId: e.artifactId, by: e.by, auto: e.auto, resolution: e.resolution,
      proofs: e.proofs.map((p) => ({ role: p.role, pid: p.owner.pid, proof: p.proof })), lock: e.lock ? (e.lock.proof ?? 'legacy lock') : null,
    }]);
  } catch (error) { return { ...result, ledgerError: error.message }; } // the evidence beside state.json still stands
  return result;
}

const unitDirOf = (repo, unit) => path.join(repo, '.orq', 'gate', unit);
const GUARD = /previous allocation is unresolved/;
const readOrNull = (repo, dir) => { try { return readGateArtifact(repo, dir); } catch { return null; } };
const mtime = (file) => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;

// The processes using the checkout (or the target of its interrupted move), listed before the project lock is taken:
// lsof can take seconds. Reconcile accepts the list only for that same path. -> {users, processesUsing}
function listUsers(repo, dir, using = processesUsing) {
  const state = readOrNull(repo, dir)?.state;
  const target = state?.phase === 'preserving' && typeof state.preservedPath === 'string' ? state.preservedPath : null;
  const at = fs.existsSync(dir) ? dir : target && fs.existsSync(target) ? target : null;
  const users = at ? using(at) : [];
  return { users, processesUsing: (p) => (p === at ? users : null) };
}
const usersError = (users) => (!Array.isArray(users) ? 'processes using the checkout cannot be listed'
  : users.length ? `live processes use the checkout: ${users.join(', ')}` : null);

// Reconcile (unless an earlier call already did), then preserve a present checkout.
// -> {note, deferred}: deferred while a refused or waiting automatic reconcile has attempts left
async function recover(fx, repo, dir, unit) {
  const listed = listUsers(repo, dir, fx.reconcileDeps?.processesUsing);
  const outcome = await withLock(projectLockPath(repo), async () => {
    const pending = readOrNull(repo, dir)?.state;
    if (pending?.phase === 'retained' && pending.reconciled) {
      const busy = usersError(listed.users); // straight to preserve: the move still needs an unused checkout
      if (busy) return { error: busy };
    } else {
      const options = { auto: true, ...(fx.isAlive ? { alive: fx.isAlive } : {}), ...fx.reconcileDeps, processesUsing: listed.processesUsing };
      const r = await reconcileLocked(repo, dir, unit, fx.git, options);
      if (!r.reconciled) return r;
      if (r.evidence.resolution !== 'retained') return { resolved: r.evidence.resolution };
    }
    return preserveLocked(repo, dir, fx.git);
  }).catch((e) => ({ error: e.message }));
  const deferred = outcome.retryable === true;
  if (outcome.skipped) return { note: null, deferred };
  if (outcome.resolved) return { note: `gate ${unit}: owner and readers proven dead; allocation ${outcome.resolved}; gate retried` };
  if (outcome.preserved) return { note: `gate ${unit}: owner and readers proven dead; checkout preserved at ${path.relative(repo, outcome.path)}; gate retried` };
  return { note: `gate ${unit}: automatic reconcile refused: ${outcome.error}${deferred ? '; tried again later' : ''}; see "orq gate-artifacts inspect ${unit}"`, deferred };
}

// The poll's recovery for a gate that died on the unresolved-allocation guard (its earlier gate was killed). A gate
// counts as recovered while its allocation was resolved by reconcile after the dead gate's log was last written, so a
// restart deferred to a later poll (holds, budget) is not lost; a gate that fails again after that counts normally.
// -> the gate, with `recovered: true` when the tick may start it again regardless of its start count, or
// `deferred: true` while an automatic attempt remains (the tick neither starts nor judges it meanwhile)
export async function recoverDeadGate(fx, unit, attempt, gate, notes) {
  if (gate.running || gate.result) return gate;
  let repo;
  try { repo = fs.realpathSync(fx.cwd); } catch { return gate; }
  const dir = unitDirOf(repo, unit);
  let record = readOrNull(repo, dir);
  if (!record) return gate;
  if (!['disposed', 'preserved'].includes(record.state.phase) && GUARD.test(gate.error ?? '')) {
    const { note, deferred } = await recover(fx, repo, dir, unit);
    if (note) notes.push(note);
    if (deferred) return { ...gate, deferred: true };
    record = readOrNull(repo, dir);
  }
  const { state } = record ?? {};
  const resolvedAt = state?.preservedAt ?? state?.reconciled?.at;
  const recovered = ['disposed', 'preserved'].includes(state?.phase) && state.reconciled
    && resolvedAt > mtime(gateFile(fx.cwd, unit, attempt, 'log'));
  return recovered ? { ...gate, recovered: true } : gate;
}

export async function gateArtifacts(args, ctx) {
  const { positional, flags } = parseFlags(args, { bool: ['json'], value: ['delivered-ref', 'delivered-commit', 'source-ref', 'cache-path', 'cache-paths'] }, 'gate-artifacts');
  const [command, unit] = positional;
  if (positional.length !== 2 || !['inspect', 'reconcile', 'preserve', 'compact', 'restore', 'prune-cache'].includes(command)
    || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(unit) || unit.includes('..')) throw usage('gate-artifacts: inspect|reconcile|preserve|compact|restore|prune-cache <unit> [--json] [--delivered-ref <remote-ref>] [--delivered-commit <sha>] [--source-ref <ref>]');
  if (!['compact', 'prune-cache'].includes(command) && Object.keys(flags).some((k) => k !== 'json')) throw usage('delivery refs apply only to compact or prune-cache');
  if (flags['cache-path'] && flags['cache-paths']) throw usage('choose cache-path or cache-paths');
  if ((flags['cache-path'] || flags['cache-paths']) && command !== 'prune-cache') throw usage('cache-path applies only to prune-cache');
  const repo = fs.realpathSync(ctx.cwd);
  const dir = unitDirOf(repo, unit);
  if (command === 'inspect') {
    ctx.stdout.write(`${JSON.stringify(inspectGateArtifact(repo, dir))}\n`);
    return 0;
  }
  await refuseWorker(ctx);
  const git = createGit({ exec: ctx.deps.gitExec ?? defaultExec });
  if (['compact', 'restore', 'prune-cache'].includes(command)) {
    // The allocation lock protects custody; long file I/O must not block project admission.
    const result = compactGateArtifact(repo, dir, { git, deliveredRef: flags['delivered-ref'], deliveredCommit: flags['delivered-commit'], sourceRef: flags['source-ref'], restore: command === 'restore', pruneCache: command === 'prune-cache', cachePath: flags['cache-path'], cachePaths: flags['cache-paths'] ? JSON.parse(flags['cache-paths']) : undefined, ...ctx.deps.compact });
    ctx.stdout.write(`${JSON.stringify(result)}\n`);
    return result.compacted || result.restored || result.pruned ? 0 : 4;
  }
  const listed = command === 'reconcile' ? listUsers(repo, dir, ctx.deps.reconcile?.processesUsing) : null;
  return withLock(projectLockPath(repo), async () => {
    const result = command === 'reconcile'
      ? await reconcileLocked(repo, dir, unit, git, { ...ctx.deps.reconcile, processesUsing: listed.processesUsing })
      : await preserveLocked(repo, dir, git);
    ctx.stdout.write(`${JSON.stringify(result)}\n`);
    return result.reconciled || result.preserved || result.compacted || result.restored || result.pruned ? 0 : 4;
  });
}
