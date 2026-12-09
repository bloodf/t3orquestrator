import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  reserveGateArtifact, readGateArtifact, activateGateArtifact, retainGateArtifact,
  acquireArtifactReader, releaseArtifactReader, artifactRetentionReason, disposeGateArtifact,
  UNVERIFIED_SCOPE,
} from '../lib/artifacts.mjs';
import { inFreshCheckout } from '../lib/gate-checkout.mjs';
import { createGit, defaultExec } from '../lib/git.mjs';
import { removeGate } from '../lib/gate-leftovers.mjs';

const SHA = 'a'.repeat(40);
const moduleURL = new URL('../lib/artifacts.mjs', import.meta.url).href;
function fixture(t) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orq-artifacts-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  return { repo, dir: path.join(repo, '.orq', 'gate', 'unit') };
}
function allocated(t) {
  const f = fixture(t);
  f.identity = reserveGateArtifact(f.repo, f.dir, SHA);
  fs.mkdirSync(f.dir);
  activateGateArtifact(f.repo, f.dir, f.identity.id);
  return f;
}
function attestation({ identity, state, challenge }) {
  return { challenge, artifactId: identity.id, path: identity.path, commit: identity.commit,
    owner: identity.owner, directory: state.directory,
    readerIds: Object.keys(state.readers).sort(), scope: 'complete', terminated: true };
}
const removal = (f) => () => fs.rmSync(f.dir, { recursive: true });
const slotOf = (f) => path.join(f.repo, '.orq', 'artifacts', fs.readdirSync(path.join(f.repo, '.orq', 'artifacts'))[0]);
const dispose = (f, options = {}) => disposeGateArtifact(f.repo, f.dir, f.identity.id, {
  verifyScope: attestation, remove: removal(f), ...options,
});

test('immutable identity and allocating lifecycle survive a process crash', (t) => {
  const f = fixture(t);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { reserveGateArtifact } from ${JSON.stringify(moduleURL)};
    reserveGateArtifact(${JSON.stringify(f.repo)}, ${JSON.stringify(f.dir)}, ${JSON.stringify(SHA)});
    process.kill(process.pid, 'SIGKILL');
  `], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const record = readGateArtifact(f.repo, f.dir);
  assert.equal(record.identity.commit, SHA);
  assert.equal(record.identity.path, f.dir);
  assert.equal(record.identity.owner.pid, child.pid);
  assert.ok(record.identity.owner.start);
  assert.equal(record.state.phase, 'allocating');
  assert.throws(() => reserveGateArtifact(f.repo, f.dir, SHA), /previous allocation is unresolved/);
  assert.equal(readGateArtifact(f.repo, f.dir).identity.id, record.identity.id);
});

test('active readers prevent verifier and removal, even after retention is requested', async (t) => {
  const f = allocated(t);
  acquireArtifactReader(f.repo, f.dir, f.identity.id);
  retainGateArtifact(f.repo, f.dir, f.identity.id);
  let verified = false;
  let removed = false;
  const result = await dispose(f, { verifyScope: () => { verified = true; }, remove: () => { removed = true; } });
  assert.match(result.error, /active or uncertain readers/);
  assert.equal(verified, false);
  assert.equal(removed, false);
  assert.equal(fs.existsSync(f.dir), true);
});

test('concurrent process readers persist and cannot be released by a different process owner', async (t) => {
  const f = allocated(t);
  const children = await Promise.all([1, 2].map(() => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      import { acquireArtifactReader } from ${JSON.stringify(moduleURL)};
      try { console.log(acquireArtifactReader(${JSON.stringify(f.repo)}, ${JSON.stringify(f.dir)}, ${JSON.stringify(f.identity.id)})); }
      catch (e) { if (e.code !== 'EEXIST') throw e; console.log('locked'); }
    `], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; let error = '';
    child.stdout.on('data', (b) => { output += b; });
    child.stderr.on('data', (b) => { error += b; });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve(output.trim()) : reject(new Error(error)));
  })));
  const tokens = children.filter((token) => token !== 'locked');
  assert.ok(tokens.length >= 1);
  for (const token of tokens) {
    assert.throws(() => releaseArtifactReader(f.repo, f.dir, f.identity.id, token), /reader owner mismatch/);
  }
  const result = await dispose(f);
  assert.match(result.error, /active or uncertain readers/);
  assert.equal(fs.existsSync(f.dir), true);
});

test('closed readers still require fresh exact host scope evidence, never literal flags', async (t) => {
  const f = allocated(t);
  const token = acquireArtifactReader(f.repo, f.dir, f.identity.id);
  releaseArtifactReader(f.repo, f.dir, f.identity.id, token);
  assert.equal(artifactRetentionReason(f.repo, f.dir), UNVERIFIED_SCOPE);
  for (const verifyScope of [undefined, true, () => true, () => ({ terminated: true }),
    (r) => ({ ...attestation(r), commit: 'b'.repeat(40) }),
    (r) => ({ ...attestation(r), owner: { ...r.identity.owner, pid: r.identity.owner.pid + 1 } }),
    (r) => ({ ...attestation(r), readerIds: [] }),
    (r) => ({ ...attestation(r), challenge: 'stale' })]) {
    let removed = false;
    const result = await dispose(f, { verifyScope, remove: () => { removed = true; } });
    assert.ok(result.error);
    assert.equal(removed, false);
    assert.equal(fs.existsSync(f.dir), true);
  }
});

test('foreground cleanup still honors an explicitly supplied scope verifier', async (t) => {
  const f = allocated(t);
  for (const verifyScope of [() => { throw new Error('host refusal'); }, () => true,
    (r) => ({ ...attestation(r), commit: 'b'.repeat(40) })]) {
    let checked = false;
    let removed = false;
    const result = await dispose(f, { foregroundCompleted: () => true,
      verifyCheckout: () => { checked = true; }, verifyScope,
      remove: () => { removed = true; } });
    assert.equal(checked, true);
    assert.ok(result.error);
    assert.equal(removed, false);
    assert.equal(fs.existsSync(f.dir), true);
  }
  assert.equal((await dispose(f, { foregroundCompleted: () => true,
    verifyCheckout: () => {}, verifyScope: attestation })).removed, true);
});

test('verified disposal uses exact durable identity, then permits a new generation without losing old bindings', async (t) => {
  const f = allocated(t);
  const token = acquireArtifactReader(f.repo, f.dir, f.identity.id);
  releaseArtifactReader(f.repo, f.dir, f.identity.id, token);
  const first = structuredClone(f.identity);
  const result = await dispose(f, { verifyScope: (r) => {
    assert.deepEqual(r.identity, first);
    assert.deepEqual(r.state.readers[token].phase, 'released');
    assert.ok(r.state.directory.ino);
    assert.match(r.challenge, /^[0-9a-f-]{36}$/);
    return attestation(r);
  } });
  assert.deepEqual(result, { removed: true });
  assert.equal(readGateArtifact(f.repo, f.dir).state.phase, 'disposed');
  const second = reserveGateArtifact(f.repo, f.dir, 'b'.repeat(40));
  assert.notEqual(second.id, first.id);
  const original = JSON.parse(fs.readFileSync(path.join(slotOf(f), 'identities', `${first.id}.json`), 'utf8'));
  assert.deepEqual(original, first);
  assert.equal(readGateArtifact(f.repo, f.dir).identity.commit, 'b'.repeat(40));
});

test('a reader cannot enter during asynchronous verification or disposal', async (t) => {
  const f = allocated(t);
  let release;
  let started;
  const entered = new Promise((r) => { started = r; });
  const wait = new Promise((r) => { release = r; });
  const removalPromise = dispose(f, { verifyScope: async (r) => { started(); await wait; return attestation(r); } });
  await entered;
  assert.throws(() => acquireArtifactReader(f.repo, f.dir, f.identity.id), { code: 'EEXIST' });
  assert.throws(() => reserveGateArtifact(f.repo, f.dir, SHA), /previous allocation is unresolved/);
  release();
  assert.deepEqual(await removalPromise, { removed: true });
});

test('path replacement while the verifier awaits is retained', async (t) => {
  const f = allocated(t);
  const result = await dispose(f, { verifyScope: (r) => {
    fs.renameSync(f.dir, `${f.dir}.original`);
    fs.mkdirSync(f.dir);
    fs.writeFileSync(path.join(f.dir, 'user-source.txt'), 'keep');
    return attestation(r);
  } });
  assert.match(result.error, /directory identity changed/);
  assert.equal(fs.readFileSync(path.join(f.dir, 'user-source.txt'), 'utf8'), 'keep');
  assert.equal(fs.existsSync(`${f.dir}.original`), true);
});

test('a crashed mutation lock has no age-based takeover', async (t) => {
  const f = allocated(t);
  const lock = path.join(slotOf(f), 'lock');
  fs.mkdirSync(lock);
  fs.utimesSync(lock, 1, 1);
  const result = await dispose(f);
  assert.match(result.error, /EEXIST/);
  assert.equal(artifactRetentionReason(f.repo, f.dir), 'artifact mutation is active or uncertain');
  assert.equal(fs.existsSync(f.dir), true);
});

test('missing or ambiguous owner records preserve source, dependency and evidence bytes', async (t) => {
  const f = allocated(t);
  for (const file of ['user-source.txt', 'node_modules/dependency.js', 'evidence/log.txt']) {
    fs.mkdirSync(path.dirname(path.join(f.dir, file)), { recursive: true });
    fs.writeFileSync(path.join(f.dir, file), file);
  }
  const identityFile = path.join(slotOf(f), 'identities', `${f.identity.id}.json`);
  const identity = JSON.parse(fs.readFileSync(identityFile));
  delete identity.owner.start;
  fs.writeFileSync(identityFile, JSON.stringify(identity));
  let removed = false;
  const result = await dispose(f, { remove: () => { removed = true; } });
  assert.ok(result.error);
  assert.equal(removed, false);
  for (const file of ['user-source.txt', 'node_modules/dependency.js', 'evidence/log.txt']) {
    assert.equal(fs.readFileSync(path.join(f.dir, file), 'utf8'), file);
  }
});

test('uncertain removal persists disposing and blocks reallocation', async (t) => {
  const f = allocated(t);
  const result = await dispose(f, { remove: () => { throw new Error('host response lost'); } });
  assert.match(result.error, /host response lost/);
  assert.equal(readGateArtifact(f.repo, f.dir).state.phase, 'disposing');
  assert.throws(() => reserveGateArtifact(f.repo, f.dir, SHA), /previous allocation is unresolved/);
  assert.equal(fs.existsSync(f.dir), true);
});

test('a crash during disposal leaves durable intent and immutable binding, never a reusable path', (t) => {
  const f = fixture(t);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { reserveGateArtifact, activateGateArtifact, disposeGateArtifact } from ${JSON.stringify(moduleURL)};
    const repo = ${JSON.stringify(f.repo)}; const dir = ${JSON.stringify(f.dir)};
    const artifact = reserveGateArtifact(repo, dir, ${JSON.stringify(SHA)});
    fs.mkdirSync(dir);
    fs.writeFileSync(dir + '/evidence.txt', 'retained evidence');
    activateGateArtifact(repo, dir, artifact.id);
    await disposeGateArtifact(repo, dir, artifact.id, {
      verifyScope: ({ identity, state, challenge }) => ({ challenge, artifactId: identity.id,
        path: dir, commit: identity.commit, owner: identity.owner, directory: state.directory,
        readerIds: [], scope: 'complete', terminated: true }),
      remove: () => process.kill(process.pid, 'SIGKILL'),
    });
  `], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const record = readGateArtifact(f.repo, f.dir);
  assert.equal(record.state.phase, 'disposing');
  assert.equal(record.identity.commit, SHA);
  assert.equal(record.identity.owner.pid, child.pid);
  assert.equal(record.state.proof.artifactId, record.identity.id);
  assert.throws(() => reserveGateArtifact(f.repo, f.dir, SHA), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(path.join(f.dir, 'evidence.txt'), 'utf8'), 'retained evidence');
});

test('legacy cleanup consults durable reader ownership before retaining scratch', async (t) => {
  const f = allocated(t);
  const token = acquireArtifactReader(f.repo, f.dir, f.identity.id);
  assert.equal((await removeGate(f.repo, f.dir)).error, 'artifact has active or uncertain readers');
  releaseArtifactReader(f.repo, f.dir, f.identity.id, token);
  assert.equal((await removeGate(f.repo, f.dir)).error, UNVERIFIED_SCOPE);
  assert.equal(fs.existsSync(f.dir), true);
});

test('a symlink ancestor never creates registry records or removes its target', (t) => {
  const f = fixture(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'orq-artifact-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, 'keep'), 'user data');
  fs.symlinkSync(outside, path.join(f.repo, '.orq'));
  assert.throws(() => reserveGateArtifact(f.repo, f.dir, SHA), /unsafe directory/);
  assert.equal(fs.readFileSync(path.join(outside, 'keep'), 'utf8'), 'user data');
  assert.deepEqual(fs.readdirSync(outside), ['keep']);
});

test('real gate lifecycle binds a committed checkout and disposes only with an injected exact scope verifier', async (t) => {
  const f = fixture(t);
  const gitRun = (...args) => execFileSync('git', ['-C', f.repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  gitRun('init', '-q');
  fs.writeFileSync(path.join(f.repo, 'source.txt'), 'committed source');
  gitRun('add', 'source.txt');
  gitRun('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  const commit = gitRun('rev-parse', 'HEAD');
  let seen = false;
  const cleanup = await inFreshCheckout({ git: createGit({ exec: defaultExec }), repo: f.repo,
    workDir: f.dir, sha: commit, share: { paths: [], unit: null }, verifyArtifactScope: (r) => {
      seen = true;
      assert.equal(r.identity.commit, commit);
      assert.equal(r.identity.path, f.dir);
      assert.equal(r.identity.owner.pid, process.pid);
      assert.ok(Object.values(r.state.readers).every((v) => v.phase === 'released'));
      return attestation(r);
    } }, async (dir) => {
    const record = readGateArtifact(f.repo, dir);
    assert.equal(Object.values(record.state.readers).filter((r) => r.phase === 'active').length, 1);
    assert.equal(fs.readFileSync(path.join(dir, 'source.txt'), 'utf8'), 'committed source');
  });
  assert.equal(cleanup, null);
  assert.equal(seen, true);
  assert.equal(fs.existsSync(f.dir), false);
  assert.equal(readGateArtifact(f.repo, f.dir).state.phase, 'disposed');
  assert.equal(fs.readFileSync(path.join(f.repo, 'source.txt'), 'utf8'), 'committed source');
});

test('native gate with no qualified verifier retains one checkout and refuses repeated builds', async (t) => {
  const f = fixture(t);
  const git = {
    addDetachedWorktree: (_repo, dir) => fs.mkdirSync(dir),
    removeWorktree: () => assert.fail('unverified removal'),
  };
  const options = { git, repo: f.repo, workDir: f.dir, sha: SHA, share: { paths: [], unit: null } };
  assert.equal(await inFreshCheckout(options, async () => {}), UNVERIFIED_SCOPE);
  assert.equal(readGateArtifact(f.repo, f.dir).state.phase, 'retained');
  await assert.rejects(inFreshCheckout(options, async () => assert.fail('second build')), /previous allocation is unresolved/);
  assert.deepEqual(fs.readdirSync(path.dirname(f.dir)), ['unit']);
});

test('forged disposed state cannot grant reallocation after scratch is moved aside', (t) => {
  const f = allocated(t);
  fs.renameSync(f.dir, `${f.dir}-still-in-use`);
  const file = path.join(slotOf(f), 'state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  state.phase = 'disposed';
  fs.writeFileSync(file, JSON.stringify(state));
  assert.throws(() => reserveGateArtifact(f.repo, f.dir, SHA), /previous allocation is unresolved/);
  assert.equal(fs.existsSync(`${f.dir}-still-in-use`), true);
});

test('a fresh controller cannot trust a disposed file without host reconciliation', async (t) => {
  const f = allocated(t);
  assert.deepEqual(await dispose(f), { removed: true });
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { reserveGateArtifact } from ${JSON.stringify(moduleURL)};
    try { reserveGateArtifact(${JSON.stringify(f.repo)}, ${JSON.stringify(f.dir)}, ${JSON.stringify(SHA)}); }
    catch (e) { console.error(e.message); process.exit(4); }
  `], { encoding: 'utf8' });
  assert.equal(child.status, 4);
  assert.match(child.stderr, /previous allocation is unresolved/);
  assert.equal(readGateArtifact(f.repo, f.dir).state.phase, 'disposed');
});

test('removing writable allocation records cannot reset controller ownership', (t) => {
  const f = allocated(t);
  fs.renameSync(f.dir, `${f.dir}-live`);
  const slot = slotOf(f);
  fs.renameSync(slot, `${slot}-hidden`);
  assert.throws(() => reserveGateArtifact(f.repo, f.dir, SHA), /previous allocation is unresolved/);
  assert.equal(fs.existsSync(`${f.dir}-live`), true);
});

test('production foreground gates reuse the same path across process lifetimes', (t) => {
  const f = fixture(t);
  const g = (...args) => execFileSync('git', ['-C', f.repo, ...args], { encoding: 'utf8' }).trim();
  g('init', '-q');
  fs.writeFileSync(path.join(f.repo, 'source.txt'), 'base');
  g('add', '.');
  g('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
  const base = g('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(f.repo, 'source.txt'), 'head');
  g('add', '.');
  g('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'head');
  const head = g('rev-parse', 'HEAD');
  const gateURL = new URL('../lib/gate.mjs', import.meta.url).href;
  const gitURL = new URL('../lib/git.mjs', import.meta.url).href;
  const log = path.join(f.repo, 'checks-ran');
  for (let i = 0; i < 2; i++) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { runGate, defaultRun } from ${JSON.stringify(gateURL)};
      import { createGit, defaultExec } from ${JSON.stringify(gitURL)};
      const result = await runGate({
        repo: ${JSON.stringify(f.repo)}, workDir: ${JSON.stringify(f.dir)},
        baseSha: ${JSON.stringify(base)}, headSha: ${JSON.stringify(head)},
        unit: { paths: ['source.txt'], evidence: 'test "$(cat source.txt)" = head' },
        checks: { setup: 'true', unit: ${JSON.stringify("echo checked >> '" + log + "'")} },
        git: createGit({ exec: defaultExec }), run: defaultRun,
      });
      assert.equal(result.verdict, 'pass', JSON.stringify(result));
      assert.equal(result.cleanup, undefined, JSON.stringify(result));
      assert.deepEqual(result.steps.map(s => s.name), ['setup', 'evidence', 'checks']);
    `], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(fs.existsSync(f.dir), false);
    assert.deepEqual(fs.readdirSync(path.dirname(f.dir)), []);
  }
  assert.equal(fs.readFileSync(log, 'utf8'), 'checked\nchecked\n');
});

test('production cleanup preserves dirty tracked, untracked and ignored bytes', async (t) => {
  for (const file of ['source.txt', 'new.txt', 'ignored.env']) {
    const f = fixture(t);
    const g = (...args) => execFileSync('git', ['-C', f.repo, ...args], { encoding: 'utf8' }).trim();
    g('init', '-q');
    fs.writeFileSync(path.join(f.repo, 'source.txt'), 'source');
    fs.writeFileSync(path.join(f.repo, '.gitignore'), 'ignored.env\n');
    g('add', '.');
    g('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
    const cleanup = await inFreshCheckout({
      git: createGit({ exec: defaultExec }), repo: f.repo, workDir: f.dir,
      sha: g('rev-parse', 'HEAD'), share: { paths: [] }, foregroundCompleted: () => true,
    }, async (dir) => fs.writeFileSync(path.join(dir, file), 'sentinel'));
    assert.match(cleanup, /dirty tracked, untracked or ignored/);
    assert.equal(fs.readFileSync(path.join(f.dir, file), 'utf8'), 'sentinel');
  }
});

// A gate's own install (npm ci, a cache restore) is ignored dependency output of a committed checkout: it must not keep
// the whole checkout and its install on disk after every passing gate. Anything else ignored still retains.
test('production cleanup disposes a checkout holding only its own dependency installs', async (t) => {
  const committed = (f) => {
    const g = (...args) => execFileSync('git', ['-C', f.repo, ...args], { encoding: 'utf8' }).trim();
    g('init', '-q');
    fs.writeFileSync(path.join(f.repo, 'source.txt'), 'source');
    fs.writeFileSync(path.join(f.repo, '.gitignore'), 'node_modules\n.next\nignored.env\n');
    fs.mkdirSync(path.join(f.repo, 'pkg'));
    fs.writeFileSync(path.join(f.repo, 'pkg', 'index.js'), '');
    g('add', '.');
    g('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
    return g('rev-parse', 'HEAD');
  };
  const gate = (f, body) => inFreshCheckout({
    git: createGit({ exec: defaultExec }), repo: f.repo, workDir: f.dir,
    sha: committed(f), share: { paths: [] }, foregroundCompleted: () => true,
  }, body);
  const install = (dir) => {
    for (const p of ['node_modules/a/b', 'pkg/node_modules/c', '.next/cache']) fs.mkdirSync(path.join(dir, p), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules/a/b/f.js'), '');
    fs.chmodSync(path.join(dir, 'node_modules/a/b/f.js'), 0o444); // an install store link is read-only
    fs.writeFileSync(path.join(dir, 'pkg/node_modules/c/g.js'), '');
  };

  const clean = fixture(t);
  assert.equal(await gate(clean, install), null);
  assert.equal(fs.existsSync(clean.dir), false);

  const mixed = fixture(t); // an ignored file outside an install still keeps the checkout, install included
  assert.match(await gate(mixed, (dir) => { install(dir); fs.writeFileSync(path.join(dir, 'ignored.env'), 'keep'); }), /ignored content/);
  assert.equal(fs.readFileSync(path.join(mixed.dir, 'ignored.env'), 'utf8'), 'keep');
  assert.equal(fs.existsSync(path.join(mixed.dir, 'node_modules/a/b/f.js')), true);

  const linked = fixture(t); // a link carrying an install name is never followed
  const elsewhere = path.join(linked.repo, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(elsewhere, 'keep.js'), 'keep');
  assert.match(await gate(linked, (dir) => fs.symlinkSync(elsewhere, path.join(dir, 'node_modules'))), /ignored content/);
  assert.equal(fs.readFileSync(path.join(elsewhere, 'keep.js'), 'utf8'), 'keep');

  const failed = fixture(t); // abnormal completion never touches the install
  await assert.rejects(gate(failed, (dir) => { install(dir); throw new Error('boom'); }), /boom/);
  assert.equal(fs.existsSync(path.join(failed.dir, 'node_modules/a/b/f.js')), true);
});
