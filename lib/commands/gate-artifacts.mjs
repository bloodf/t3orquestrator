// Inspect or preserve retained allocations. Absence never supplies completion proof.
import fs from 'node:fs';
import path from 'node:path';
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

export async function gateArtifacts(args, ctx) {
  const { positional } = parseFlags(args, { bool: ['json'] }, 'gate-artifacts');
  const [command, unit] = positional;
  if (positional.length !== 2 || !['inspect', 'preserve'].includes(command)
    || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(unit) || unit.includes('..')) throw usage('gate-artifacts: inspect|preserve <unit> [--json]');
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
