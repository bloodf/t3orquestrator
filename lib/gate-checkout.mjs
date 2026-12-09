// A fresh gate checkout has durable ownership before Git creates it.
import fs from 'node:fs';
import path from 'node:path';
import { eligibleShares, linkShares, unlinkOldShares } from './share.mjs';
import {
  reserveGateArtifact, activateGateArtifact, retainGateArtifact, disposeGateArtifact,
  acquireArtifactReader, releaseArtifactReader,
} from './artifacts.mjs';
import { onlyCaches } from './gate-prune.mjs';

// Refuse pre-existing paths. The Git helper also refuses collisions without removing them.
// An unresolved prior allocation blocks this gate path instead of accumulating another build beside it.
function addCheckout(git, repo, dir, sha) {
  const artifact = reserveGateArtifact(repo, dir, sha, {
    registrationGone: () => !git.listWorktrees(repo).some((w) => w.path === dir),
  });
  try {
    if (fs.lstatSync(dir, { throwIfNoEntry: false })) throw new Error(`gate checkout path appeared: ${dir}`);
    git.addDetachedWorktree(repo, dir, sha);
    activateGateArtifact(repo, dir, artifact.id);
  } catch (e) {
    try { retainGateArtifact(repo, dir, artifact.id); } catch { /* leave the allocation uncertain */ }
    throw e;
  }
  return artifact;
}

// Dispose under the cooperating foreground contract or an explicit host verifier.
// Cleanup never masks the body's error.
// Shared dependency links retain their existing manifest and committed-file fences.
export async function inFreshCheckout({
  git, repo, workDir, sha, share, verifyArtifactScope, foregroundCompleted,
}, body) {
  const artifact = addCheckout(git, repo, workDir, sha);
  const dir = workDir;
  let failure;
  let reader;
  let linked = [];
  try {
    reader = acquireArtifactReader(repo, dir, artifact.id);
    unlinkOldShares(dir, repo);
    if (share.paths.length) {
      const paths = eligibleShares({ cwd: repo, commit: sha, paths: share.paths, unit: share.unit, git });
      linked = linkShares({ dir, cwd: repo, paths, git }).map((rel) => ({
        rel, target: fs.readlinkSync(path.join(dir, rel)),
      }));
    }
    await body(dir);
  } catch (e) { failure = { error: e }; }
  let cleanup;
  try {
    if (reader) releaseArtifactReader(repo, dir, artifact.id, reader);
    retainGateArtifact(repo, dir, artifact.id);
    cleanup = await disposeGateArtifact(repo, dir, artifact.id, {
      verifyScope: verifyArtifactScope,
      foregroundCompleted,
      verifyCheckout: () => {
        if (failure) throw new Error('checkout body did not complete');
        if (git.headSha(dir) !== sha) throw new Error('committed HEAD changed');
        // Unlink only the exact shared symlinks registered by this invocation.
        for (const { rel, target } of linked) {
          const at = path.join(dir, rel);
          const parents = rel.split('/').slice(0, -1);
          let parent = dir;
          for (const part of parents) {
            parent = path.join(parent, part);
            if (!fs.lstatSync(parent).isDirectory()) throw new Error('shared link parent changed');
          }
          if (!fs.lstatSync(at).isSymbolicLink() || fs.readlinkSync(at) !== target
            || git.tracked(dir, rel)) throw new Error('registered shared link changed');
          fs.unlinkSync(at);
        }
        // A checkout holding nothing beyond its commit but the gate's own installs and framework caches (salvage.mjs
        // DISPOSABLE, real directories git ignores) goes: left in place, every gate with a setup kept its whole
        // checkout. Any other dirty, untracked or ignored content retains it, installs included.
        for (const cache of onlyCaches(dir) ?? []) fs.rmSync(cache, { recursive: true, force: true, maxRetries: 2 });
        if (git.gateStatus(dir) !== '') throw new Error('checkout contains dirty tracked, untracked or ignored content');
      },
      remove: () => {
        if (git.headSha(dir) !== sha) throw new Error('committed HEAD changed');
        if (git.gateStatus(dir) !== '') throw new Error('checkout contains dirty tracked, untracked or ignored content');
        const result = git.tryRemoveWorktree(repo, dir);
        if (!result.ok) throw new Error(result.error);
        if (git.listWorktrees(repo).some((w) => w.path === dir)) throw new Error('Git registration remains');
      },
    });
  } catch (e) { cleanup = { error: `artifact retained: ${e.message}` }; }
  if (failure) throw failure.error;
  return cleanup.error ?? null;
}
