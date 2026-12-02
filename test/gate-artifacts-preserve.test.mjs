import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readGateArtifact, preserveGateArtifact, reserveGateArtifact } from '../lib/artifacts.mjs';
import { gateArtifacts, legacyGateCompletion } from '../lib/commands/gate-artifacts.mjs';
import { run } from '../lib/cli.mjs';

const gateURL = new URL('../lib/gate.mjs', import.meta.url).href;
const gitURL = new URL('../lib/git.mjs', import.meta.url).href;

function fixture(t, { completed = true, verifier = false, legacy = false } = {}) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orq-preserve-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  fs.writeFileSync(path.join(repo, '.gitignore'), '.orq/\nnode_modules/\n');
  fs.writeFileSync(path.join(repo, 'source.txt'), 'base');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(repo, 'source.txt'), 'head');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'head');
  const head = git('rev-parse', 'HEAD');
  const dir = path.join(repo, '.orq', 'gate', 'unit');
  const receipt = path.join(repo, '.orq', 'units', 'unit', 'gate-1.json');
  const slot = path.join(repo, '.orq', 'artifacts', createHash('sha256').update(dir).digest('hex'));
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import path from 'node:path';
    import { runGate, defaultRun } from ${JSON.stringify(gateURL)};
    import { createGit, defaultExec } from ${JSON.stringify(gitURL)};
    const result = await runGate({
      repo: ${JSON.stringify(repo)}, workDir: ${JSON.stringify(dir)},
      baseSha: ${JSON.stringify(base)}, headSha: ${JSON.stringify(head)},
      unit: { paths: ['source.txt'], evidence: 'true' },
      checks: { setup: 'mkdir node_modules; printf dependency > node_modules/kept; printf staged > source.txt; git add source.txt; printf dirty > source.txt; printf untracked > new.txt', unit: 'true' },
      git: createGit({ exec: defaultExec }),
      run: async (...args) => ({ ...await defaultRun(...args), completedNormally: ${completed} }),
      ${verifier ? "verifyArtifactScope: () => { throw new Error('explicit host refusal'); }," : ''}
    });
    fs.mkdirSync(path.dirname(${JSON.stringify(receipt)}), { recursive: true });
    fs.writeFileSync(${JSON.stringify(receipt)}, JSON.stringify(result));
    ${legacy ? `const file = ${JSON.stringify(path.join(slot, 'state.json'))}; const state = JSON.parse(fs.readFileSync(file)); delete state.completion; fs.writeFileSync(file, JSON.stringify(state));` : ''}
  `], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  let output = '';
  const ctx = { cwd: repo, env: { T3ORQ_HOME: path.join(repo, 'machine') }, deps: {},
    stdout: { write(s) { output += s; } }, stderr: { write(s) { assert.fail(s); } } };
  return { repo, dir, head, base, slot, receipt, git, ctx, output: () => output };
}

test('preservation keeps staged, dirty, untracked and ignored bytes and permits a new process gate', async (t) => {
  const f = fixture(t);
  const before = readGateArtifact(f.repo, f.dir);
  assert.equal(before.state.completion.requiresScopeVerifier, false);
  const index = f.git('-C', f.dir, 'show', ':source.txt');
  assert.equal(await run(['gate-artifacts', 'preserve', 'unit', '--json'], f.ctx), 0);
  const saved = JSON.parse(f.output()).path;
  assert.equal(fs.readFileSync(path.join(saved, 'source.txt'), 'utf8'), 'dirty');
  assert.equal(f.git('-C', saved, 'show', ':source.txt'), index);
  assert.equal(index, 'staged');
  assert.equal(fs.readFileSync(path.join(saved, 'new.txt'), 'utf8'), 'untracked');
  assert.equal(fs.readFileSync(path.join(saved, 'node_modules', 'kept'), 'utf8'), 'dependency');
  assert.equal(fs.existsSync(f.dir), false);
  assert.equal(readGateArtifact(f.repo, f.dir).state.phase, 'preserved');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { runGate, defaultRun } from ${JSON.stringify(gateURL)};
    import { createGit, defaultExec } from ${JSON.stringify(gitURL)};
    const result = await runGate({ repo: ${JSON.stringify(f.repo)}, workDir: ${JSON.stringify(f.dir)},
      baseSha: ${JSON.stringify(f.base)}, headSha: ${JSON.stringify(f.head)},
      unit: { paths: ['source.txt'], evidence: 'true' }, checks: { setup: 'true', unit: 'true' },
      git: createGit({ exec: defaultExec }), run: defaultRun });
    assert.equal(result.verdict, 'pass', JSON.stringify(result));
    assert.equal(result.cleanup, undefined, JSON.stringify(result));
  `], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(fs.readFileSync(path.join(saved, 'node_modules', 'kept'), 'utf8'), 'dependency');
  assert.equal(fs.readdirSync(path.join(f.slot, 'identities')).length, 2);
});

test('unknown completion and an explicit host verifier cannot use foreground preservation', async (t) => {
  for (const options of [{ completed: false }, { verifier: true }]) {
    const f = fixture(t, options);
    assert.equal(await gateArtifacts(['preserve', 'unit', '--json'], f.ctx), 4);
    assert.match(f.output(), /bound foreground completion proof is unavailable/);
    assert.equal(readGateArtifact(f.repo, f.dir).state.phase, 'retained');
    assert.equal(fs.readFileSync(path.join(f.dir, 'node_modules', 'kept'), 'utf8'), 'dependency');
  }
});

test('a matching native first-allocation legacy result permits preservation without deleting data', async (t) => {
  const f = fixture(t, { legacy: true });
  assert.equal(await gateArtifacts(['preserve', 'unit', '--receipt', f.receipt], f.ctx), 0);
  const record = readGateArtifact(f.repo, f.dir);
  assert.equal(record.state.phase, 'preserved');
  assert.equal(record.state.completion.receipt, f.receipt);
  assert.equal(fs.readFileSync(path.join(record.state.preservedPath, 'source.txt'), 'utf8'), 'dirty');
});

test('legacy proof refuses mismatched heads, uncertain steps, generic errors and later allocations', (t) => {
  const f = fixture(t, { legacy: true });
  const record = readGateArtifact(f.repo, f.dir);
  const original = JSON.parse(fs.readFileSync(f.receipt));
  for (const change of [
    (r) => { r.headSha = 'b'.repeat(40); },
    (r) => { r.cleanup = 'gate process scope termination is unverified'; },
    (r) => { r.steps[0].timedOut = true; },
    (r) => { r.steps = []; },
  ]) {
    const altered = structuredClone(original); change(altered);
    fs.writeFileSync(f.receipt, JSON.stringify(altered));
    assert.throws(() => legacyGateCompletion(f.repo, f.dir, record, f.receipt), /does not prove/);
  }
  fs.writeFileSync(f.receipt, JSON.stringify(original));
  fs.writeFileSync(path.join(f.slot, 'identities', 'older.json'), '{}');
  assert.throws(() => legacyGateCompletion(f.repo, f.dir, record, f.receipt), /later allocation/);
  assert.equal(readGateArtifact(f.repo, f.dir).state.phase, 'retained');
});

test('an interrupted move retains durable uncertainty and cannot allocate another gate', async (t) => {
  const f = fixture(t);
  const { identity } = readGateArtifact(f.repo, f.dir);
  let saved;
  const result = await preserveGateArtifact(f.repo, f.dir, identity.id, {
    verifyCheckout: () => {},
    move(from, to) { saved = to; f.git('worktree', 'move', '--', from, to); throw new Error('lost move response'); },
  });
  assert.match(result.error, /lost move response/);
  assert.equal(readGateArtifact(f.repo, f.dir).state.phase, 'preserving');
  assert.equal(fs.readFileSync(path.join(saved, 'node_modules', 'kept'), 'utf8'), 'dependency');
  assert.throws(() => reserveGateArtifact(f.repo, f.dir, f.head), /previous allocation is unresolved/);
});

test('Git identity mismatch and preservation destination collisions keep the original checkout', async (t) => {
  for (const collision of [false, true]) {
    const f = fixture(t);
    const { identity } = readGateArtifact(f.repo, f.dir);
    if (collision) {
      const target = path.join(f.repo, '.orq', 'preserved-gates', identity.id);
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(target, 'sentinel'), 'untouched');
    } else {
      // Change only the detached ref; preserve all staged and working bytes.
      f.git('-C', f.dir, 'update-ref', 'HEAD', f.base);
    }
    assert.equal(await gateArtifacts(['preserve', 'unit'], f.ctx), 4);
    assert.equal(readGateArtifact(f.repo, f.dir).state.phase, 'retained');
    assert.equal(fs.readFileSync(path.join(f.dir, 'node_modules', 'kept'), 'utf8'), 'dependency');
  }
});
