import fs from 'node:fs';
import path from 'node:path';
// Real location of p, following symlinks in the nearest existing ancestor. null for a dangling symlink.
function realOf(p) {
  const rest = [];
  for (let cur = p; ; cur = path.dirname(cur)) {
    let exists = true;
    try {
      fs.lstatSync(cur);
    } catch (e) {
      if (e.code !== 'ENOENT') return null;
      exists = false;
    }
    if (exists) {
      try {
        return path.join(fs.realpathSync(cur), ...rest);
      } catch {
        return null; // dangling symlink: not provably inside
      }
    }
    if (path.dirname(cur) === cur) return null;
    rest.unshift(path.basename(cur));
  }
}

// A relative path that stays inside the project's .orq/ directory after normalization. With cwd, symlinks
// are resolved too, so one planted under .orq/ cannot redirect a read or write outside it.
export function underOrq(file, cwd) {
  if (typeof file !== 'string' || path.isAbsolute(file)) return false;
  const norm = path.posix.normalize(file);
  if (!norm.startsWith('.orq/')) return false;
  if (cwd === undefined) return true;
  const root = realOf(path.join(cwd, '.orq'));
  const real = realOf(path.join(cwd, norm));
  return root !== null && real !== null && (real === root || real.startsWith(root + path.sep));
}

export function inspectOrder(file, { cwd, exists, readFile }) {
  const norm = path.posix.normalize(file);
  if (!underOrq(file, cwd)) return { outside: true };
  if (!exists(norm)) return { missing: true };
  return { lines: readFile(norm).replace(/\n$/, '').split('\n').length };
}
