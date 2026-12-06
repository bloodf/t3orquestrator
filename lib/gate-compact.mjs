// Reclaim only duplicate regular-file bytes. The index and all unique payload stay in place.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { HARDEN } from './git.mjs';

const git = (cwd, args, input) => execFileSync('git', [...HARDEN, '-C', cwd, ...args], { input, maxBuffer: 64 * 1024 * 1024 });
const text = (cwd, args) => git(cwd, args).toString('utf8').trim();
const sha = (cwd, ref) => text(cwd, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
function fileAt(dir, name) {
  if (!name || path.isAbsolute(name) || name.split('/').some((p) => p === '..' || p === '.git')) throw new Error('unsafe tracked path');
  const file = path.join(dir, name);
  if (fs.realpathSync(path.dirname(file)) !== path.dirname(file)) throw new Error('tracked parent identity changed');
  return file;
}
function blob(file) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.nlink !== 1) throw new Error('not a single-link regular file');
  const hash = createHash('sha1').update(`blob ${st.size}\0`);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    let n;
    while ((n = fs.readSync(fd, buffer, 0, buffer.length, null))) hash.update(buffer.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return { oid: hash.digest('hex'), mode: st.mode & 0o777, size: st.size, dev: st.dev, ino: st.ino, mtime: st.mtimeMs, ctime: st.ctimeMs };
}
function index(dir) {
  return new Map(git(dir, ['ls-files', '--stage', '-z']).toString('utf8').split('\0').filter(Boolean).map((line) => {
    const tab = line.indexOf('\t');
    return [line.slice(tab + 1), line.slice(0, tab)];
  }));
}
export function deliveryProof(repo, identity, { deliveredRef, deliveredCommit, sourceRef }) {
  if (!/^refs\/remotes\/[^/]+\/.+/.test(deliveredRef ?? '')) throw new Error('explicit remote-tracking delivered-ref required');
  const remoteHead = sha(repo, deliveredRef);
  if (deliveredCommit && !/^[0-9a-f]{40}$/.test(deliveredCommit)) throw new Error('delivered-commit must be an immutable commit');
  const delivered = deliveredCommit ? sha(repo, deliveredCommit) : remoteHead;
  git(repo, ['merge-base', '--is-ancestor', delivered, remoteHead]);
  const source = sha(repo, sourceRef ?? delivered);
  if (text(repo, ['rev-parse', `${source}^{tree}`]) !== text(repo, ['rev-parse', `${delivered}^{tree}`])) throw new Error('source and delivered trees differ');
  git(repo, ['merge-base', '--is-ancestor', identity.commit, source]);
  return { remoteHead, delivered, source };
}
export function compactCheckout(repo, dir, identity, { deliveredRef, deliveredCommit, sourceRef, checkpoint, guard }) {
  const { remoteHead, delivered, source } = deliveryProof(repo, identity, { deliveredRef, deliveredCommit, sourceRef });
  const staged = index(dir);
  const files = [];
  for (const entry of git(dir, ['ls-tree', '-rz', identity.commit]).toString('utf8').split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    const [mode, type, oid] = entry.slice(0, tab).split(' ');
    const name = entry.slice(tab + 1);
    if (type !== 'blob' || !['100644', '100755'].includes(mode) || staged.get(name) !== `${mode} ${oid} 0`) continue;
    const file = fileAt(dir, name);
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st?.isFile() || st.nlink !== 1) continue;
    const data = blob(file);
    if (data.oid === oid && Boolean(data.mode & 0o111) === (mode === '100755')) files.push({ name, ...data });
  }
  const pin = `refs/orq/gate-artifacts/${identity.id}`;
  git(repo, ['update-ref', pin, identity.commit, '0000000000000000000000000000000000000000']);
  const manifest = { version: 1, artifactId: identity.id, commit: identity.commit, deliveredRef, remoteHead, delivered, source, pin, files };
  checkpoint(manifest); // Durable before the first unlink; an interruption never authorizes reuse.
  guard();
  const currentIndex = index(dir);
  for (const f of files) {
    const file = fileAt(dir, f.name);
    if (currentIndex.get(f.name) !== staged.get(f.name) || JSON.stringify(blob(file)) !== JSON.stringify(Object.fromEntries(Object.entries(f).filter(([k]) => k !== 'name')))) throw new Error('tracked file changed during compaction');
    fs.unlinkSync(file);
    const parent = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
  }
  return { files: files.length, bytes: files.reduce((n, f) => n + f.size, 0), manifest };
}
export function restoreCheckout(repo, dir, identity, manifest, guard) {
  if (manifest.artifactId !== identity.id || manifest.commit !== identity.commit || sha(repo, manifest.pin) !== identity.commit) throw new Error('compaction recovery identity changed');
  guard();
  for (const f of manifest.files) {
    const file = fileAt(dir, f.name);
    if (fs.lstatSync(file, { throwIfNoEntry: false })) {
      if (blob(file).oid !== f.oid || blob(file).mode !== f.mode) throw new Error('restore would overwrite changed data');
      continue;
    }
    const tmp = `${file}.${randomUUID()}.restore`;
    const fd = fs.openSync(tmp, 'wx', f.mode);
    try {
      execFileSync('git', [...HARDEN, '-C', repo, 'cat-file', 'blob', f.oid], { stdio: ['ignore', fd, 'pipe'] });
      fs.fchmodSync(fd, f.mode);
      fs.fsyncSync(fd);
    } catch (error) {
      fs.unlinkSync(tmp);
      throw error;
    } finally { fs.closeSync(fd); }
    try {
      if (blob(tmp).oid !== f.oid) throw new Error('recovery blob mismatch');
      fs.linkSync(tmp, file);
    } finally { fs.unlinkSync(tmp); }
    const parent = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
  }
}

// Read ignore rules from the committed tree: compaction may have removed their worktree copies.
export function assertGeneratedCache(repo, dir, identity, relative, compaction, manifest) {
  const parts = relative.split('/');
  if (parts.length > 4 || parts.some((p) => !p || p === '.' || p === '..' || p === '.git')
      || !['.next-cli-build', '.output'].includes(parts.at(-1))) throw new Error('unsupported generated cache path');
  const cache = path.join(dir, relative);
  if (fs.realpathSync(cache) !== cache || !fs.lstatSync(cache).isDirectory()) throw new Error('unsafe cache directory');
  if (git(dir, ['ls-files', '-z', '--', relative]).length
      || git(repo, ['ls-tree', '-rz', identity.commit, '--', relative]).length) throw new Error('cache contains tracked or staged files');
  if (compaction) {
    if (compaction.phase !== 'compacted' || manifest.artifactId !== identity.id || manifest.commit !== identity.commit
        || manifest.pin !== `refs/orq/gate-artifacts/${identity.id}` || sha(repo, manifest.pin) !== identity.commit)
      throw new Error('compaction recovery identity changed or incomplete');
  }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'orq-cache-ignore-'));
  try {
    git(scratch, ['init', '-q', '--template=']);
    const rules = new Set();
    for (let depth = 0; depth < parts.length; depth++) {
      const name = [...parts.slice(0, depth), '.gitignore'].join('/');
      const entry = text(repo, ['ls-tree', identity.commit, '--', name]);
      const live = path.join(dir, name);
      const liveStat = fs.lstatSync(live, { throwIfNoEntry: false });
      if (!entry) {
        if (liveStat) throw new Error('untracked ignore rules');
        continue;
      }
      const [mode, type, oid] = entry.split(/\s+/);
      if (!['100644', '100755'].includes(mode) || type !== 'blob') throw new Error('unsafe committed ignore rules');
      const content = git(repo, ['cat-file', 'blob', oid]);
      if (liveStat) {
        if (fs.realpathSync(live) !== live || !fs.lstatSync(live).isFile() || !fs.readFileSync(live).equals(content))
          throw new Error('modified ignore rules');
      } else if (!compaction || !manifest.files.some((f) => f.name === name && f.oid === oid)) {
        throw new Error('missing ignore rules without recovery proof');
      }
      const target = path.join(scratch, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
      rules.add(name);
    }
    const match = git(scratch, ['-c', 'core.excludesFile=/dev/null', 'check-ignore', '--no-index', '-v', '-z', '--stdin'], `${relative}/\0`).toString('utf8').split('\0');
    if (!rules.has(match[0]) || match[2]?.startsWith('!')) throw new Error('cache is not ignored by committed rules');
    return cache;
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}
