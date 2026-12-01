// A fresh gate checkout has durable ownership before Git creates it.
import fs from 'node:fs';
import { eligibleShares, linkShares, unlinkOldShares } from './share.mjs';
import {
  reserveGateArtifact, activateGateArtifact, retainGateArtifact, disposeGateArtifact,
  acquireArtifactReader, releaseArtifactReader,
} from './artifacts.mjs';

// Never call the Git helper on a pre-existing path: it can force-remove registered worktrees.
// An unresolved prior allocation blocks this gate path instead of accumulating another build beside it.
function addCheckout(git, repo, dir, sha) {
  const artifact = reserveGateArtifact(repo, dir, sha);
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

// Retain unknown scopes; dispose only after exact host proof. Cleanup never masks body's error.
// Shared dependency links retain their existing manifest and committed-file fences.
export async function inFreshCheckout({
  git, repo, workDir, sha, share, verifyArtifactScope,
}, body) {
  const artifact = addCheckout(git, repo, workDir, sha);
  const dir = workDir;
  let failure;
  let reader;
  try {
    reader = acquireArtifactReader(repo, dir, artifact.id);
    unlinkOldShares(dir, repo);
    if (share.paths.length) {
      const paths = eligibleShares({ cwd: repo, commit: sha, paths: share.paths, unit: share.unit, git });
      linkShares({ dir, cwd: repo, paths, git });
    }
    await body(dir);
  } catch (e) { failure = { error: e }; }
  let cleanup;
  try {
    if (reader) releaseArtifactReader(repo, dir, artifact.id, reader);
    retainGateArtifact(repo, dir, artifact.id);
    cleanup = await disposeGateArtifact(repo, dir, artifact.id, {
      verifyScope: verifyArtifactScope, remove: () => git.removeWorktree(repo, dir),
    });
  } catch (e) { cleanup = { error: `artifact retained: ${e.message}` }; }
  if (failure) throw failure.error;
  return cleanup.error ?? null;
}
