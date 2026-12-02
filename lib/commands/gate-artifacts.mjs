// Inspect or preserve retained allocations. Absence never supplies completion proof.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readGateArtifact, artifactRetentionReason, preserveGateArtifact } from '../artifacts.mjs';
import { createGit, defaultExec } from '../git.mjs';
import { withLock } from '../lock.mjs';
import { projectLockPath } from '../paths.mjs';
import { parseFlags, refuseWorker, usage } from './common.mjs';

export function inspectGateArtifact(repo, dir) {
  const reason = artifactRetentionReason(repo, dir);
  try {
    const record = readGateArtifact(repo, dir);
    const terminal = ['disposed', 'preserved'].includes(record.state.phase);
    return { ...record, status: terminal ? record.state.phase.toUpperCase() : 'UNKNOWN',
      reason, missingProof: terminal ? [] : [
        'Original allocation owner and authority are required for disposal.',
        'Observed normal foreground completion or an exact scope verifier is required.',
        'Every reader must be released; directory identity, HEAD and all checkout data must be verified.',
      ] };
  } catch (error) {
    return { status: 'UNKNOWN', reason, missingProof: [error.message] };
  }
}

// v0.23.0 emitted this exact cleanup result only AFTER the original owner checked
// normal closed foreground commands and released every reader. Accept it only for
// a unique first allocation and one matching native result; generic errors, PID
// absence and a caller's assertion never establish this compatibility proof.
export function legacyGateCompletion(repo, dir, record, receipt) {
  const unit = path.basename(dir);
  const expectedParent = path.join(repo, '.orq', 'units', unit);
  const file = path.resolve(receipt);
  if (path.dirname(file) !== expectedParent || !/^gate-[1-9][0-9]*\.json$/.test(path.basename(file))
    || fs.realpathSync(file) !== file) throw new Error('receipt is not this unit\'s native gate result');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let stat;
  let result;
  try {
    stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 256 * 1024 || stat.mtimeMs < record.identity.createdAt) throw new Error('receipt identity or bound is invalid');
    const bytes = Buffer.alloc(256 * 1024 + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = fs.readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    const after = fs.fstatSync(fd);
    if (size > 256 * 1024 || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs
      || fs.lstatSync(file).ino !== stat.ino) throw new Error('receipt changed or exceeds its bound');
    result = JSON.parse(bytes.subarray(0, size).toString('utf8'));
  } finally { fs.closeSync(fd); }
  const slot = createHash('sha256').update(dir).digest('hex');
  const identities = fs.readdirSync(path.join(repo, '.orq', 'artifacts', slot, 'identities'));
  if (identities.length !== 1 || identities[0] !== `${record.identity.id}.json`) throw new Error('legacy receipt cannot identify a later allocation');
  if (result.headSha !== record.identity.commit || !['pass', 'fail'].includes(result.verdict)
    || result.cleanup !== 'artifact retained: checkout contains dirty tracked, untracked or ignored content'
    || !Array.isArray(result.steps) || result.steps.length < 1 || result.steps.length > 6
    || result.steps.some((s) => !/^(setup|evidence|checks)( \(retry\))?$/.test(s.name)
      || !Number.isInteger(s.code) || s.timedOut === true || !Number.isFinite(s.durationMs) || s.durationMs < 0)
    || Object.keys(record.state.readers).length === 0
    || Object.values(record.state.readers).some((r) => r.phase !== 'released'
      || JSON.stringify(r.owner) !== JSON.stringify(record.identity.owner))) throw new Error('native result does not prove this allocation completed normally');
  return { contract: 'cooperating-foreground', artifactId: record.identity.id,
    commit: record.identity.commit, owner: record.identity.owner, directory: record.state.directory,
    readerIds: Object.keys(record.state.readers).sort(), requiresScopeVerifier: false,
    completedAt: stat.mtimeMs, receipt: file };
}

export async function gateArtifacts(args, ctx) {
  const { positional, flags } = parseFlags(args, { bool: ['json'], value: ['receipt'] }, 'gate-artifacts');
  const [command, unit] = positional;
  if (positional.length !== 2 || !['inspect', 'preserve'].includes(command)
    || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(unit) || unit.includes('..')
    || (command === 'inspect' && flags.receipt)) throw usage('gate-artifacts: inspect|preserve <unit> [--json] [--receipt <native gate-N.json>]');
  const repo = fs.realpathSync(ctx.cwd);
  const dir = path.join(repo, '.orq', 'gate', unit);
  if (command === 'inspect') {
    ctx.stdout.write(`${JSON.stringify(inspectGateArtifact(repo, dir))}\n`);
    return 0;
  }
  await refuseWorker(ctx);
  return withLock(projectLockPath(repo), async () => {
    const record = readGateArtifact(repo, dir);
    const git = createGit({ exec: ctx.deps.gitExec ?? defaultExec });
    const result = await preserveGateArtifact(repo, dir, record.identity.id, {
      verifyCompletion: flags.receipt ? (r) => legacyGateCompletion(repo, dir, r, flags.receipt) : undefined,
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
    ctx.stdout.write(`${JSON.stringify(result)}\n`);
    return result.preserved ? 0 : 4;
  });
}
