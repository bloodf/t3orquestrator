import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createDepStore, installDirs, linkTree, onlyNpmInstalls, pruneStore, referenced, replayOf, storeForCommit, storeKey,
} from '../lib/dep-store.mjs';
import { linkThreadWorktree } from '../lib/share.mjs';

const tmp = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orq-dep-store-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const KEY = 'a'.repeat(64);
const asUser = process.getuid?.() !== 0; // root ignores file modes: the read-only checks hold for any other user

// A checkout with an installed node_modules: a package, a nested one, a .bin symlink and an app's own.
function installed(dir) {
  fs.mkdirSync(path.join(dir, 'node_modules', 'dep', 'node_modules', 'inner'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(dir, 'node_modules', 'dep', 'node_modules', 'inner', 'index.js'), 'module.exports = 2;\n');
  fs.mkdirSync(path.join(dir, 'node_modules', '.bin'));
  fs.symlinkSync('../dep/index.js', path.join(dir, 'node_modules', '.bin', 'dep'));
  fs.mkdirSync(path.join(dir, 'apps', 'web', 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'apps', 'web', 'node_modules', 'x', 'a.js'), 'x\n');
}

test('onlyNpmInstalls and installDirs: npm ci/install only, with cd and --prefix between', () => {
  for (const ok of ['npm ci', 'npm ci --no-audit --prefer-offline', 'NODE_ENV=test npm install', 'npm ci && cd apps/web && npm ci', 'npm --prefix apps/web ci', 'npm clean-install --ignore-scripts']) {
    assert.equal(onlyNpmInstalls(ok), true, ok);
  }
  for (const no of [null, '', 'pnpm install', 'npm ci && npm run build', 'npm ci; rm -rf x', 'npm install left-pad', 'cd x', 'npm ci && nuxt prepare']) {
    assert.equal(onlyNpmInstalls(no), false, String(no));
  }
  assert.deepEqual(installDirs('npm ci && cd apps/web && npm ci --ignore-scripts'), [{ dir: '.', scripts: true }, { dir: 'apps/web', scripts: false }]);
  assert.deepEqual(installDirs('npm --prefix apps/web ci'), [{ dir: 'apps/web', scripts: true }]);
});

test('replayOf: the install dirs\' own lifecycle scripts run again, in npm\'s order; one anywhere else blocks the store', () => {
  const pkg = (scripts) => JSON.stringify({ scripts });
  assert.deepEqual(replayOf('npm ci', { 'package.json': pkg({ build: 'x' }) }), { replay: null });
  assert.deepEqual(replayOf('npm ci', { 'package.json': pkg({ prepare: 'husky', postinstall: 'nuxt prepare' }) }), {
    replay: '(npm run --ignore-scripts postinstall) && (npm run --ignore-scripts prepare)',
  });
  assert.deepEqual(replayOf('npm ci && cd apps/web && npm ci', { 'apps/web/package.json': pkg({ postinstall: 'nuxt prepare' }) }), {
    replay: '(cd apps/web && npm run --ignore-scripts postinstall)',
  });
  assert.deepEqual(replayOf('npm ci --ignore-scripts', { 'package.json': pkg({ postinstall: 'x' }) }), { replay: null });
  assert.deepEqual(replayOf('npm ci', { 'packages/a/package.json': pkg({ postinstall: 'x' }) }), { blocked: 'packages/a/package.json has a postinstall script' });
  assert.deepEqual(replayOf('npm ci', { 'package.json': '{' }), { blocked: 'package.json cannot be read' });
});

test('storeKey: a lockfile, setup, node or npm change is a new entry; files that are no install input are not', () => {
  const tree = (lock) => `100644 blob ${lock}\tpackage-lock.json\n100644 blob ${'1'.repeat(40)}\tpackage.json\n100644 blob ${'2'.repeat(40)}\tsrc/a.js`;
  const base = {
    lsTree: tree('3'.repeat(40)), setup: 'npm ci', node: 'v24.0.0', npm: '11.0.0', platform: 'linux', arch: 'x64',
  };
  const k = storeKey(base);
  assert.match(k, /^[0-9a-f]{64}$/);
  assert.equal(storeKey({ ...base, lsTree: base.lsTree.replace('2'.repeat(40), '9'.repeat(40)) }), k);
  for (const change of [{ lsTree: tree('4'.repeat(40)) }, { setup: 'npm install' }, { node: 'v24.1.0' }, { npm: '11.1.0' }, { nodeEnv: 'production' }]) {
    assert.notEqual(storeKey({ ...base, ...change }), k, JSON.stringify(change));
  }
});

test('createDepStore: a miss publishes read-only hard links; a hit links the same files into the next checkout', { skip: !asUser }, (t) => {
  const root = tmp(t);
  const store = path.join(root, '.orq', 'deps');
  const first = path.join(root, 'gate-1');
  installed(first);
  const mk = () => createDepStore({ root: store, keyOf: () => ({ key: KEY, replay: 'npm run --ignore-scripts postinstall' }), now: () => 1 });
  const s1 = mk();
  assert.equal(s1.restore(first), false); // nothing stored yet
  assert.equal(s1.publish(first), true);
  assert.equal(s1.replay, 'npm run --ignore-scripts postinstall');
  const stored = path.join(store, KEY, 'tree', 'node_modules', 'dep', 'index.js');
  const own = path.join(first, 'node_modules', 'dep', 'index.js');
  assert.equal(fs.statSync(stored).ino, fs.statSync(own).ino); // no data copied
  assert.equal(fs.statSync(stored).mode & 0o222, 0); // read-only, and so the publishing checkout's link too
  assert.throws(() => fs.writeFileSync(own, 'changed'), { code: 'EACCES' }); // an in-place write cannot reach the store
  assert.equal(mk().publish(first), false); // published once

  const next = path.join(root, 'gate-2');
  fs.mkdirSync(next);
  const s2 = mk();
  assert.equal(s2.restore(next), true);
  assert.equal(fs.statSync(path.join(next, 'node_modules', 'dep', 'index.js')).ino, fs.statSync(stored).ino);
  assert.equal(fs.readFileSync(path.join(next, 'node_modules', 'dep', 'node_modules', 'inner', 'index.js'), 'utf8'), 'module.exports = 2;\n');
  assert.equal(fs.readlinkSync(path.join(next, 'node_modules', '.bin', 'dep')), '../dep/index.js');
  assert.ok(fs.existsSync(path.join(next, 'apps', 'web', 'node_modules', 'x', 'a.js')));
  assert.deepEqual(fs.readdirSync(next).sort(), ['apps', 'node_modules']); // no temp directory left
  // a file replaced (written anew and renamed over, as installers do) breaks only its own link
  fs.writeFileSync(path.join(next, 'node_modules', 'dep', 'new.js'), 'n\n');
  fs.renameSync(path.join(next, 'node_modules', 'dep', 'new.js'), path.join(next, 'node_modules', 'dep', 'index.js'));
  assert.equal(fs.readFileSync(stored, 'utf8'), 'module.exports = 1;\n');
  s2.discard();
  assert.equal(fs.existsSync(path.join(next, 'node_modules')), false);
  assert.equal(fs.existsSync(stored), true);
});

test('createDepStore never uses the store as root, without a key, over an existing node_modules, or when a link fails', (t) => {
  const root = tmp(t);
  const store = path.join(root, 'deps');
  const dir = path.join(root, 'gate');
  installed(dir);
  const logs = [];
  assert.equal(createDepStore({ root: store, keyOf: () => ({ key: KEY }), uid: 0, log: (l) => logs.push(l) }).publish(dir), false);
  assert.match(logs[0], /running as root/);
  assert.equal(createDepStore({ root: store, keyOf: () => null }).publish(dir), false);
  assert.equal(createDepStore({ root: store, keyOf: () => ({ key: 'nope' }) }).publish(dir), false);
  assert.equal(createDepStore({ root: store, keyOf: () => ({ key: KEY }), uid: 1 }).publish(dir), true);
  assert.equal(createDepStore({ root: store, keyOf: () => ({ key: KEY }), uid: 1 }).restore(dir), false); // node_modules exists
  const next = path.join(root, 'next');
  fs.mkdirSync(next);
  let n = 0;
  const failing = (src, dst) => { n += 1; if (n === 2) throw Object.assign(new Error('too many links'), { code: 'EMLINK' }); linkTree(src, dst); };
  assert.equal(createDepStore({
    root: store, keyOf: () => ({ key: KEY }), link: failing, uid: 1,
  }).restore(next), false);
  assert.deepEqual(fs.readdirSync(next).filter((x) => x !== 'apps'), []); // what it placed went again
  assert.equal(fs.existsSync(path.join(next, 'apps', 'web', 'node_modules')), false);
});

test('pruneStore keeps the newest entries and every entry a checkout still links; old unlinked entries go', (t) => {
  const root = tmp(t);
  const store = path.join(root, 'deps');
  const old = Date.now() - 3 * 3600_000;
  const entry = (i, linkedFrom = null) => {
    const name = String(i).repeat(64);
    const file = path.join(store, name, 'tree', 'node_modules', 'f.js');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x');
    if (linkedFrom) fs.linkSync(file, linkedFrom);
    const t2 = new Date(old - i * 1000);
    fs.utimesSync(path.join(store, name), t2, t2);
    return name;
  };
  const names = [1, 2, 3, 4, 5].map((i) => entry(i));
  const kept = entry(6, path.join(root, 'still-linked.js'));
  fs.mkdirSync(path.join(store, '.tmp-old'));
  fs.utimesSync(path.join(store, '.tmp-old'), new Date(old), new Date(old));
  assert.equal(referenced(path.join(store, kept)), true);
  assert.equal(referenced(path.join(store, names[4])), false);
  assert.deepEqual(pruneStore(store, { now: Date.now() }), { removed: 1, kept: 5 });
  assert.deepEqual(fs.readdirSync(store).sort(), [...names.slice(0, 4), kept].sort());
  assert.deepEqual(pruneStore(path.join(root, 'missing')), { removed: 0, kept: 0 });
});

test('storeForCommit: a worker worktree gets the store only for a stored commit whose unit cannot change dependencies', (t) => {
  const cwd = tmp(t);
  const found = { key: KEY, replay: null, inputs: ['package.json', 'package-lock.json'] };
  const args = {
    cwd, git: {}, commit: 'c'.repeat(40), setup: 'npm ci', keyOf: () => found, uid: 1,
  };
  assert.equal(storeForCommit(args), null); // no store yet
  fs.mkdirSync(path.join(cwd, '.orq', 'deps', KEY), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.orq', 'deps', KEY, 'manifest.json'), '{"dirs":["node_modules"]}');
  assert.notEqual(storeForCommit(args), null);
  assert.notEqual(storeForCommit({ ...args, unit: { paths: ['src/**'] } }), null);
  assert.equal(storeForCommit({ ...args, unit: { paths: ['package.json'] } }), null);
  assert.equal(storeForCommit({ ...args, setup: 'pnpm install' }), null);
  assert.equal(storeForCommit({ ...args, machine: { depCache: false } }), null);
  assert.equal(storeForCommit({ ...args, keyOf: () => ({ ...found, key: 'b'.repeat(64) }) }), null);
});

test('a worker worktree gets node_modules from the store once T3 shows it', { skip: !asUser }, async (t) => {
  const cwd = tmp(t);
  const gateDir = path.join(cwd, 'gate');
  installed(gateDir);
  const found = { key: KEY, replay: null, inputs: ['package-lock.json'] };
  assert.equal(createDepStore({ root: path.join(cwd, '.orq', 'deps'), keyOf: () => found }).publish(gateDir), true);
  const store = storeForCommit({
    cwd, git: {}, commit: 'c'.repeat(40), setup: 'npm ci', unit: { paths: ['src/**'] }, keyOf: () => found,
  });
  const wt = path.join(cwd, 'worktree');
  fs.mkdirSync(wt);
  const fx = { cwd, git: {}, t3: { showThread: () => ({ thread: { worktreePath: wt } }) } };
  const l = await linkThreadWorktree(fx, 'th', [], { restore: (dir) => store.restore(dir) });
  assert.deepEqual([l.missing, l.restored], [[], true]);
  assert.equal(fs.statSync(path.join(wt, 'node_modules', 'dep', 'index.js')).ino, fs.statSync(path.join(gateDir, 'node_modules', 'dep', 'index.js')).ino);
  const none = await linkThreadWorktree({ ...fx, t3: { showThread: () => { throw new Error('gone'); } }, pause: async () => {} }, 'th', [], { restore: () => true, tries: 1 });
  assert.equal(none.restored, false);
});
