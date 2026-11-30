import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const MAX = BigInt(Number.MAX_SAFE_INTEGER);
const same = (a, b) => ['dev', 'ino', 'mode', 'size', 'blocks', 'nlink', 'mtimeNs', 'ctimeNs'].every((key) => a[key] === b[key]);

// Read-only observations, never admission or cleanup authorization. Node's
// portable path APIs cannot provide an atomic snapshot against directory swaps.
export async function measureStorageUsage(explicitRoots, options = {}) {
  if (!Array.isArray(explicitRoots) || explicitRoots.length === 0 || explicitRoots.length > 1024
    || explicitRoots.some((root) => typeof root !== 'string' || root.includes('\0')
      || root.split(/[\\/]/).includes('..') || root.length > 4096
      || !path.isAbsolute(root) || path.resolve(root) === path.parse(root).root)) {
    throw new TypeError('explicitRoots must contain 1..1024 absolute non-filesystem-root paths without parent traversal');
  }
  if (!options || typeof options !== 'object' || Array.isArray(options)
    || Object.keys(options).some((key) => !['maxEntries', 'maxDurationMs'].includes(key))) {
    throw new TypeError('options accepts only maxEntries and maxDurationMs');
  }
  const { maxEntries = 10_000, maxDurationMs = 1000 } = options;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 1_000_000
    || !Number.isSafeInteger(maxDurationMs) || maxDurationMs < 1 || maxDurationMs > 60_000) {
    throw new TypeError('maxEntries must be 1..1000000 and maxDurationMs 1..60000');
  }
  const roots = [...new Set(explicitRoots.map((root) => path.resolve(root)))];
  const started = performance.now();
  const result = {
    roots, complete: true, reasons: [], entriesMeasured: 0, directoryEntries: 0,
    symlinkEntries: 0, regularFileEntries: 0, otherEntries: 0, uniqueObjects: 0,
    logicalBytes: 0, allocatedBytesUpperBound: 0,
    regularFilesWithOutsideLinks: 0, hardlinksOutsideMeasuredSet: 0,
    actualReclaimableBytes: null, cowExtentDeduplication: 'unavailable',
    snapshotConsistent: false,
    limitations: [
      'Allocated bytes sum stat.blocks * 512 for unique dev+inode objects; CoW/reflink shared extents cannot be deduplicated.',
      'Actual reclaim is unknown, including for files with hardlinks outside the measured set.',
      'This is a non-atomic observation with cooperative entry/time limits; pending filesystem calls cannot be interrupted.',
      'Portable Node path APIs cannot exclude concurrent ancestor replacement. Use only quiescent owned paths.',
      'This metric grants no admission decision or cleanup authorization.',
    ],
  };
  const seenPaths = new Set();
  const objects = new Map();
  let attempts = 0;
  let stopped = false;
  const fail = (code, entry) => {
    result.complete = false;
    // Bound diagnostics independently of the traversal budget.
    if (result.reasons.length < 100) result.reasons.push({ code, path: entry });
    else if (!result.reasons.some((reason) => reason.code === 'diagnostics-truncated')) {
      result.reasons.push({ code: 'diagnostics-truncated', path: null });
    }
  };
  const timeLeft = () => {
    if (!stopped && performance.now() - started >= maxDurationMs) {
      fail('time-budget', null);
      stopped = true;
    }
    return !stopped;
  };
  const stat = async (entry) => {
    const value = await fs.lstat(entry, { bigint: true });
    for (const key of ['dev', 'ino', 'mode', 'size', 'blocks', 'nlink']) {
      if (typeof value[key] !== 'bigint' || value[key] < 0n) throw Object.assign(new Error(), { code: 'invalid-stat' });
    }
    if (value.nlink < 1n || typeof value.mtimeNs !== 'bigint' || typeof value.ctimeNs !== 'bigint') {
      throw Object.assign(new Error(), { code: 'invalid-stat' });
    }
    return value;
  };
  const noSymlinkAncestors = async (entry) => {
    let current = path.parse(entry).root;
    for (const component of path.relative(current, path.dirname(entry)).split(path.sep).filter(Boolean)) {
      if (!timeLeft()) return false;
      current = path.join(current, component);
      const info = await stat(current);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        fail('unsafe-ancestor', current);
        return false;
      }
    }
    return timeLeft();
  };
  const add = (key, value, entry) => {
    if (value > MAX || BigInt(result[key]) + value > MAX) {
      fail('numeric-overflow', entry);
      stopped = true;
      return false;
    }
    result[key] += Number(value);
    return true;
  };
  const visit = async (entry) => {
    if (seenPaths.has(entry) || !timeLeft()) return;
    if (attempts >= maxEntries) {
      fail('entry-budget', entry);
      stopped = true;
      return;
    }
    attempts++;
    seenPaths.add(entry);
    try {
      if (!await noSymlinkAncestors(entry)) return;
      const info = await stat(entry);
      if (!timeLeft()) return;
      const key = `${info.dev}:${info.ino}`;
      const previous = objects.get(key);
      if (previous && !same(previous.info, info)) {
        fail('changed-object', entry);
        return;
      }
      if (!previous) {
        if (!add('allocatedBytesUpperBound', info.blocks * 512n, entry)) return;
        if (info.isFile() && !add('logicalBytes', info.size, entry)) return;
        objects.set(key, { info, entries: 1n });
        result.uniqueObjects++;
      } else {
        previous.entries++;
      }
      result.entriesMeasured++;
      if (info.isSymbolicLink()) result.symlinkEntries++;
      else if (info.isFile()) result.regularFileEntries++;
      else if (!info.isDirectory()) result.otherEntries++;
      else {
        result.directoryEntries++;
        if (previous) return;
        if (!await noSymlinkAncestors(entry) || !same(info, await stat(entry))) {
          fail('changed-directory', entry);
          return;
        }
        // opendir streams names so one large directory cannot allocate a full listing.
        const directory = await fs.opendir(entry, { bufferSize: 1 });
        try {
          if (!await noSymlinkAncestors(entry) || !same(info, await stat(entry))) {
            fail('changed-directory', entry);
            return;
          }
          while (timeLeft()) {
            const child = await directory.read();
            if (!timeLeft() || child === null) break;
            await visit(path.join(entry, child.name));
            if (stopped) break;
          }
        } finally {
          await directory.close();
        }
      }
      if (timeLeft() && (!await noSymlinkAncestors(entry) || !same(info, await stat(entry)))) {
        fail('changed-object', entry);
      }
    } catch (error) {
      fail(typeof error.code === 'string' ? error.code : 'filesystem-error', entry);
    }
  };
  for (const root of roots) {
    await visit(root);
    if (stopped) break;
  }
  for (const { info, entries } of objects.values()) {
    if (!info.isFile()) continue;
    if (entries > info.nlink) fail('changed-link-count', null);
    else if (info.nlink > entries) {
      result.regularFilesWithOutsideLinks++;
      add('hardlinksOutsideMeasuredSet', info.nlink - entries, null);
    }
  }
  timeLeft();
  result.elapsedMs = performance.now() - started;
  return result;
}
