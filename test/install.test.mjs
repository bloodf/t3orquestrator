// scripts/install.mjs: installs the kit checkout and an `orq` shim from a local source checkout. Every test runs the
// real script in a temp root whose path has a space; the source is this repository, cloned locally (no network).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = path.join(REPO, 'scripts', 'install.mjs');
const WINDOWS = process.platform === 'win32';
const git = (cwd, ...args) => spawnSync('git', args, { cwd, encoding: 'utf8' }).stdout.trim();
const SOURCE_HEAD = git(REPO, 'rev-parse', 'HEAD');

function setup(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orq install ')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'my home');
  const orqHome = path.join(home, '.t3orq');
  const prefix = path.join(root, 'local prefix');
  fs.mkdirSync(home, { recursive: true });
  const kit = path.join(orqHome, 'kit');
  const shim = path.join(prefix, 'bin', WINDOWS ? 'orq.cmd' : 'orq');
  const env = { ...process.env, HOME: home, USERPROFILE: home, T3ORQ_HOME: orqHome };
  const install = (...args) => {
    const r = spawnSync(process.execPath, [SCRIPT, '--prefix', prefix, ...args], { env, encoding: 'utf8' });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { root, home, orqHome, prefix, kit, shim, env, install };
}

const runShim = (s, ...args) => spawnSync(s.shim, args, { env: s.env, encoding: 'utf8', shell: WINDOWS, cwd: s.root });

test('fresh install clones the source commit and writes a shim that runs orq offline', (t) => {
  const s = setup(t);
  const r = s.install();
  assert.equal(r.code, 0, r.err);
  assert.equal(git(s.kit, 'rev-parse', 'HEAD'), SOURCE_HEAD);
  assert.equal(git(s.kit, 'status', '--porcelain'), '');
  assert.ok(fs.existsSync(path.join(s.kit, 'playbook', 'ORCHESTRATOR.md')));
  const v = runShim(s, 'version');
  assert.equal(v.status, 0, v.stderr);
  assert.match(v.stdout, new RegExp(`kit=${SOURCE_HEAD.slice(0, 12)}`));
  const origin = git(REPO, 'remote', 'get-url', 'origin') || REPO;
  assert.equal(git(s.kit, 'remote', 'get-url', 'origin'), origin);
  assert.deepEqual(fs.readdirSync(path.dirname(s.kit)), ['kit'], 'no temp dir left beside the kit');
});

test('repeat install leaves the kit and shim as they are', (t) => {
  const s = setup(t);
  assert.equal(s.install().code, 0);
  const shimBefore = fs.readFileSync(s.shim, 'utf8');
  const r = s.install();
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /already installed/);
  assert.equal(git(s.kit, 'rev-parse', 'HEAD'), SOURCE_HEAD);
  assert.equal(fs.readFileSync(s.shim, 'utf8'), shimBefore);
});

test('a dirty existing kit is never touched', (t) => {
  const s = setup(t);
  assert.equal(s.install().code, 0);
  fs.writeFileSync(path.join(s.kit, 'local-note.txt'), 'mine');
  fs.appendFileSync(path.join(s.kit, 'README.md'), '\nlocal edit\n');
  const readme = fs.readFileSync(path.join(s.kit, 'README.md'), 'utf8');
  const r = s.install();
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /local changes/);
  assert.equal(fs.readFileSync(path.join(s.kit, 'local-note.txt'), 'utf8'), 'mine');
  assert.equal(fs.readFileSync(path.join(s.kit, 'README.md'), 'utf8'), readme);
});

test('an unrelated directory at the kit path is refused and left alone, before any shim is written', (t) => {
  const s = setup(t);
  fs.mkdirSync(s.kit, { recursive: true });
  fs.writeFileSync(path.join(s.kit, 'precious.txt'), 'keep');
  const r = s.install();
  assert.notEqual(r.code, 0);
  assert.match(r.err, /not an orq kit/);
  assert.deepEqual(fs.readdirSync(s.kit), ['precious.txt']);
  assert.equal(fs.existsSync(s.shim), false);
});

test('a foreign file at the shim path is refused before the kit is cloned', (t) => {
  const s = setup(t);
  fs.mkdirSync(path.dirname(s.shim), { recursive: true });
  fs.writeFileSync(s.shim, 'someone else\n');
  const r = s.install();
  assert.notEqual(r.code, 0);
  assert.match(r.err, /not written by this installer/);
  assert.equal(fs.readFileSync(s.shim, 'utf8'), 'someone else\n');
  assert.equal(fs.existsSync(s.kit), false);
});

test('a modified generated shim is preserved even when its ownership comment remains', (t) => {
  const s = setup(t);
  assert.equal(s.install().code, 0);
  const edited = fs.readFileSync(s.shim, 'utf8') + '\n# local customization\n';
  fs.writeFileSync(s.shim, edited);
  const r = s.install();
  assert.notEqual(r.code, 0);
  assert.equal(fs.readFileSync(s.shim, 'utf8'), edited);
  assert.equal(git(s.kit, 'rev-parse', 'HEAD'), SOURCE_HEAD);
});

test('a symlink at the kit path to an installed kit is used, not replaced; a broken one is refused', { skip: WINDOWS }, (t) => {
  const s = setup(t);
  const real = path.join(s.root, 'real kit');
  assert.equal(s.install().code, 0);
  fs.renameSync(s.kit, real);
  fs.symlinkSync(real, s.kit);
  const r = s.install();
  assert.equal(r.code, 0, r.err);
  assert.ok(fs.lstatSync(s.kit).isSymbolicLink());
  assert.equal(runShim(s, 'version').status, 0);
  fs.rmSync(s.kit);
  fs.symlinkSync(path.join(s.root, 'gone'), s.kit);
  const broken = s.install();
  assert.notEqual(broken.code, 0);
  assert.match(broken.err, /broken symlink/);
  assert.ok(fs.lstatSync(s.kit).isSymbolicLink());
});

test('a failed shim write rolls the fresh kit back', { skip: WINDOWS || process.getuid?.() === 0 }, (t) => {
  const s = setup(t);
  const bin = path.dirname(s.shim);
  fs.mkdirSync(bin, { recursive: true });
  fs.chmodSync(bin, 0o555);
  t.after(() => { try { fs.chmodSync(bin, 0o755); } catch { /* root already removed */ } });
  const r = s.install();
  assert.notEqual(r.code, 0);
  assert.match(r.err, /rolled back/);
  assert.equal(fs.existsSync(s.kit), false);
  assert.deepEqual(fs.readdirSync(s.orqHome), []);
  assert.deepEqual(fs.readdirSync(bin), []);
});

test('it never edits shell config: a prefix off PATH only prints the line to add', (t) => {
  const s = setup(t);
  const r = s.install();
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /not on your PATH/);
  assert.deepEqual(fs.readdirSync(s.home), ['.t3orq']);
});

test('unknown options and a relative prefix are usage errors that write nothing', (t) => {
  const s = setup(t);
  assert.equal(s.install('--sudo').code, 2);
  const rel = spawnSync(process.execPath, [SCRIPT, '--prefix', 'rel'], { env: s.env, encoding: 'utf8', cwd: s.root });
  assert.equal(rel.status, 2);
  assert.equal(fs.existsSync(s.orqHome), false);
});
