// The gate's own checkout: a fresh detached worktree of the commit being judged, made, linked and removed here.
import fs from 'node:fs';
import path from 'node:path';
import { eligibleShares, linkShares, unlinkOldShares } from './share.mjs';

// A gate directory is orq's own scratch space: <repo>/.orq/gate/<unit>, with no symlink on the way (real paths).
function isGateScratch(repo, dir) {
  try {
    const root = path.join(fs.realpathSync(repo), '.orq', 'gate');
    return !fs.lstatSync(dir).isSymbolicLink() && fs.realpathSync(path.dirname(dir)) === root
      && path.dirname(fs.realpathSync(dir)) === root;
  } catch {
    return false;
  }
}

// A gate killed mid-run can leave its directory after `git worktree prune` dropped the registration. The generic
// helper refuses any such directory; here, and only inside .orq/gate/, it is cleared and the checkout made again.
// Returns the directory of the checkout: workDir, or one beside it when workDir cannot be had.
function addCheckout(git, repo, workDir, sha) {
  try {
    git.addDetachedWorktree(repo, workDir, sha);
    return workDir;
  } catch (e) {
    // also a registered checkout git cannot remove (an earlier gate's step left files it could not delete)
    if (!isGateScratch(repo, workDir)) throw e;
  }
  // An earlier install may still own this directory. Never erase it to make a new gate fit.
  const own = `${workDir}.gate-${process.pid}-${Date.now()}`;
  git.addDetachedWorktree(repo, own, sha);
  return own;
}

// Run `body(dir)` inside a fresh detached checkout of `sha`; always remove it, never mask body's error. Returns null,
// or why the checkout could not be removed after body finished: that is no reason to lose what body found. Shared
// dependency directories are linked in (only ignored ones, only when the manifests match: committed files stay fresh).
export async function inFreshCheckout({
  git, repo, workDir, sha, share,
}, body) {
  const dir = addCheckout(git, repo, workDir, sha);
  let failure;
  try {
    unlinkOldShares(dir, repo); // never a pnpm link: setup installs a real copy
    if (share.paths.length) { // inside the try: whatever happens, the checkout is removed below
      const paths = eligibleShares({
        cwd: repo, commit: sha, paths: share.paths, unit: share.unit, git,
      });
      linkShares({
        dir, cwd: repo, paths, git,
      });
    }
    await body(dir);
  } catch (e) {
    failure = { error: e };
  }
  try {
    git.removeWorktree(repo, dir);
  } catch (removeError) {
    // left for the next gate (it clears the directory or works beside it) and for `orq plan archive`
    if (!failure) return removeError.message;
  }
  if (failure) throw failure.error;
  return null;
}
