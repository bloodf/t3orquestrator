// scripts/install.mjs: installs the kit checkout and an `orq` shim from a local source checkout. Every test runs the
// real script in a temp root whose path has a space; the source is this repository, cloned locally (no network).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { install as installInProcess } from '../scripts/install.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = path.join(REPO, 'scripts', 'install.mjs');
const WINDOWS = process.platform === 'win32';
const git = (cwd, ...args) => spawnSync('git', args, { cwd, encoding: 'utf8' }).stdout.trim();
const SOURCE_HEAD = git(REPO, 'rev-parse', 'HEAD');

function setup(t, { homeName = 'my home', prefixName = 'local prefix', extraEnv = {} } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orq install ')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, homeName);
  const orqHome = path.join(home, '.t3orq');
  const prefix = path.join(root, prefixName);
  fs.mkdirSync(home, { recursive: true });
  const kit = path.join(orqHome, 'kit');
  const shim = path.join(prefix, 'bin', WINDOWS ? 'orq.cmd' : 'orq');
  const env = { ...process.env, HOME: home, USERPROFILE: home, T3ORQ_HOME: orqHome, ...extraEnv };
  const args = (...more) => [SCRIPT, '--prefix', prefix, ...more];
  const install = (...more) => {
    const r = spawnSync(process.execPath, args(...more), { env, encoding: 'utf8' });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const installAsync = () => new Promise((resolve) => {
    const child = spawn(process.execPath, args(), { env });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolve({ code, out, err }));
  });
  return { root, home, orqHome, prefix, kit, shim, env, install, installAsync };
}

// Runs install() in this process so a test can make the shim write fail after the kit was published.
async function installWithFailingShim(s, beforeFail = () => {}) {
  const lines = [];
  let error;
  try {
    await installInProcess(['--prefix', s.prefix], {
      env: s.env,
      out: (line) => lines.push(line),
      writeShim: () => { beforeFail(); throw new Error('simulated write failure'); },
    });
  } catch (e) { error = e; }
  return { error, out: lines.join('\n') };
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

test('an unwritable shim directory is refused before the kit is cloned', { skip: WINDOWS || process.getuid?.() === 0 }, (t) => {
  const s = setup(t);
  const bin = path.dirname(s.shim);
  fs.mkdirSync(bin, { recursive: true });
  fs.chmodSync(bin, 0o555);
  t.after(() => { try { fs.chmodSync(bin, 0o755); } catch { /* root already removed */ } });
  const r = s.install();
  assert.notEqual(r.code, 0);
  assert.equal(fs.existsSync(s.kit), false);
  assert.deepEqual(fs.readdirSync(bin), []);
});

test('a failed shim write preserves the published kit for retry', async (t) => {
  const s = setup(t);
  const r = await installWithFailingShim(s);
  assert.match(r.error?.message ?? '', /left in place/);
  assert.equal(git(s.kit, 'rev-parse', 'HEAD'), SOURCE_HEAD);
  assert.equal(fs.existsSync(s.shim), false);
});
test('a failed shim write preserves ignored data in the published kit', async (t) => {
  const s = setup(t);
  const r = await installWithFailingShim(s, () => fs.writeFileSync(path.join(s.kit, 'adopted.log'), 'keep'));
  assert.match(r.error?.message ?? '', /left in place/);
  assert.equal(fs.readFileSync(path.join(s.kit, 'adopted.log'), 'utf8'), 'keep');
});
test('rollback leaves a fresh kit that was changed before the failure', async (t) => {
  const s = setup(t);
  const r = await installWithFailingShim(s, () => fs.writeFileSync(path.join(s.kit, 'adopted.txt'), 'mine'));
  assert.match(r.error?.message ?? '', /left in place/);
  assert.equal(fs.readFileSync(path.join(s.kit, 'adopted.txt'), 'utf8'), 'mine');
  assert.equal(git(s.kit, 'rev-parse', 'HEAD'), SOURCE_HEAD);
});

test('concurrent installs are serialized: one kit, one shim, no leftovers', async (t) => {
  const s = setup(t);
  const runs = await Promise.all([s.installAsync(), s.installAsync(), s.installAsync()]);
  for (const r of runs) assert.equal(r.code, 0, r.err);
  assert.equal(runs.filter((r) => /kit installed at/.test(r.out)).length, 1);
  assert.equal(git(s.kit, 'rev-parse', 'HEAD'), SOURCE_HEAD);
  assert.equal(git(s.kit, 'status', '--porcelain'), '');
  assert.deepEqual(fs.readdirSync(s.orqHome), ['kit']);
  assert.deepEqual(fs.readdirSync(path.dirname(s.shim)), [path.basename(s.shim)]);
  assert.equal(runShim(s, 'version').status, 0);
});

test('a kit-path git repository without a commit is refused', (t) => {
  const s = setup(t);
  fs.mkdirSync(path.join(s.kit, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(s.kit, 'playbook'));
  fs.writeFileSync(path.join(s.kit, 'package.json'), '{"name":"t3orquestrator"}');
  fs.writeFileSync(path.join(s.kit, 'bin', 'orq.mjs'), '');
  fs.writeFileSync(path.join(s.kit, 'playbook', 'ORCHESTRATOR.md'), '');
  assert.equal(spawnSync('git', ['init', '-q', s.kit]).status, 0);
  const r = s.install();
  assert.notEqual(r.code, 0);
  assert.match(r.err, /not an orq kit/);
  assert.equal(fs.existsSync(s.shim), false);
});

test('a file where a parent directory belongs is refused before anything is written', (t) => {
  const s = setup(t);
  fs.writeFileSync(s.orqHome, 'not a dir');
  const r = s.install();
  assert.notEqual(r.code, 0);
  assert.match(r.err, /not a directory/);
  assert.equal(fs.readFileSync(s.orqHome, 'utf8'), 'not a dir');
  assert.equal(fs.existsSync(s.prefix), false);

  const p = setup(t);
  fs.writeFileSync(p.prefix, 'not a dir');
  const r2 = p.install();
  assert.notEqual(r2.code, 0);
  assert.match(r2.err, /not a directory/);
  assert.equal(fs.existsSync(p.orqHome), false);
});

test('ambient git environment variables do not redirect the installer', (t) => {
  const decoyRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orq decoy ')));
  t.after(() => fs.rmSync(decoyRoot, { recursive: true, force: true }));
  assert.equal(spawnSync('git', ['init', '-q', decoyRoot]).status, 0);
  const gitDir = path.join(decoyRoot, '.git');
  const extraEnv = {
    GIT_DIR: gitDir, GIT_WORK_TREE: decoyRoot, GIT_INDEX_FILE: path.join(gitDir, 'other-index'),
    GIT_OBJECT_DIRECTORY: path.join(gitDir, 'objects'), GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(gitDir, 'objects'),
    GIT_COMMON_DIR: gitDir, GIT_SUPER_PREFIX: 'x/',
  };
  const s = setup(t, { extraEnv });
  const r = s.install();
  assert.equal(r.code, 0, r.err);
  assert.equal(git(s.kit, 'rev-parse', 'HEAD'), SOURCE_HEAD);
  assert.equal(fs.existsSync(path.join(gitDir, 'other-index')), false);
  assert.deepEqual(fs.readdirSync(decoyRoot), ['.git']);
});

test('paths with quotes and spaces are quoted in the shim and PATH hint', { skip: WINDOWS }, (t) => {
  const s = setup(t, { homeName: "it's home", prefixName: "it's prefix" });
  const r = s.install();
  assert.equal(r.code, 0, r.err);
  assert.equal(runShim(s, 'version').status, 0);
  const bin = path.dirname(s.shim);
  assert.ok(r.out.includes(`export PATH='${bin.replaceAll("'", "'\\''")}':"$PATH"`), r.out);
});

test('a prefix already on PATH through a symlinked alias gets no PATH hint', { skip: WINDOWS }, (t) => {
  const s = setup(t);
  fs.mkdirSync(path.dirname(s.shim), { recursive: true });
  const alias = path.join(s.root, 'alias');
  fs.symlinkSync(path.dirname(s.shim), alias);
  s.env.PATH = `${alias}${path.delimiter}${process.env.PATH}`;
  const r = s.install();
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.out, /not on your PATH/);
});

test('paths with line breaks are refused', { skip: WINDOWS }, (t) => {
  const s = setup(t, { prefixName: 'bad\nprefix' });
  const r = s.install();
  assert.equal(r.code, 2);
  assert.match(r.err, /line break|NUL/);
  assert.equal(fs.existsSync(s.orqHome), false);
});

test('the uncommitted-changes note is only for a new kit; an existing different kit is not upgraded', (t) => {
  const s = setup(t);
  assert.equal(s.install().code, 0);
  const commit = spawnSync('git', ['-C', s.kit, '-c', 'user.name=Installer Test',
    '-c', 'user.email=installer@example.invalid', '-c', 'core.hooksPath=/dev/null',
    'commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'Local kit fixture'], { encoding: 'utf8' });
  assert.equal(commit.status, 0, commit.stderr);
  const existingHead = git(s.kit, 'rev-parse', 'HEAD');
  const r = s.install();
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.out, /source checkout has uncommitted/);
  assert.match(r.out, /orq update --to/);
  assert.notEqual(existingHead, SOURCE_HEAD);
  assert.equal(git(s.kit, 'rev-parse', 'HEAD'), existingHead);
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

test('a relative source origin is resolved against the source checkout', (t) => {
  const s = setup(t);
  const src = path.join(s.root, 'src');
  assert.equal(spawnSync('git', ['clone', '-q', '--no-hardlinks', REPO, src]).status, 0);
  assert.equal(spawnSync('git', ['-C', src, 'checkout', '-q', '--detach', SOURCE_HEAD]).status, 0);
  assert.equal(spawnSync('git', ['-C', src, 'remote', 'set-url', 'origin', '../upstream']).status, 0);
  fs.copyFileSync(SCRIPT, path.join(src, 'scripts', 'install.mjs')); // the installer under test, uncommitted there
  const r = spawnSync(process.execPath, [path.join(src, 'scripts', 'install.mjs'), '--prefix', s.prefix], { env: s.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(git(s.kit, 'remote', 'get-url', 'origin'), path.join(s.root, 'upstream'));
  assert.equal(git(s.kit, 'tag', '--list'), '', 'no tags copied from the source');
});


test('installs from a shallow source checkout without network access', (t) => {
  const s = setup(t);
  const src = path.join(s.root, 'shallow source');
  const clone = spawnSync('git', ['clone', '-q', '--depth=1', '--no-tags', pathToFileURL(REPO).href, src], { encoding: 'utf8' });
  assert.equal(clone.status, 0, clone.stderr);
  assert.equal(git(src, 'rev-parse', '--is-shallow-repository'), 'true');
  fs.copyFileSync(SCRIPT, path.join(src, 'scripts', 'install.mjs'));
  const r = spawnSync(process.execPath, [path.join(src, 'scripts', 'install.mjs'), '--prefix', s.prefix], { env: s.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(git(s.kit, 'rev-parse', 'HEAD'), git(src, 'rev-parse', 'HEAD'));
  assert.equal(runShim(s, 'version').status, 0);
});
