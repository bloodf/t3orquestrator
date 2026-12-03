import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { run } from '../lib/cli.mjs';
import { newController, saveController } from '../lib/controller.mjs';
import { createGit } from '../lib/git.mjs';
import {
  createVerification, readVerification, startVerification, verificationSpec, verificationStatus,
} from '../lib/verification.mjs';
import { gateFile, gateLeasesDir } from '../lib/paths.mjs';
import { processStart } from '../lib/leases.mjs';
import { archivePlan } from '../lib/archive.mjs';
import { validatePlan } from '../lib/plan.mjs';

const HEAD = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const NOW = 1_800_000_000_000;
const CHECK = 'node --test tests/acceptance/job-status.test.mjs';
const GIB = 1024 ** 3;
const json = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));

async function fixture(t, options = {}) {
  const root = fsSync.realpathSync(await fs.mkdtemp(path.join(os.tmpdir(), 'orq-verify-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'project');
  const home = options.home ?? path.join(root, 'home');
  await fs.mkdir(path.join(cwd, '.orq'), { recursive: true });
  await fs.mkdir(home, { recursive: true });
  const controller = newController('owner');
  await saveController(cwd, controller);
  const config = { checks: { setup: null, full: CHECK }, share: null, finalTimeoutMinutes: 1 };
  await fs.writeFile(path.join(cwd, '.orq/config.json'), JSON.stringify(config));
  if (!options.home) await fs.writeFile(path.join(home, 'config.json'), JSON.stringify({ gateCap: 1, pressure: false, storage: false }));
  let head = HEAD;
  let clock = NOW;
  const spawned = [];
  const gitExec = (_command, args) => {
    if (args.includes('rev-parse')) {
      const ref = args.at(-1);
      return { code: 0, stdout: `${ref === 'HEAD' ? head : ref.replace(/\^\{commit\}$/, '')}\n`, stderr: '' };
    }
    throw new Error(`unexpected git command: ${args.join(' ')}`);
  };
  const ctx = {
    cwd, env: { T3ORQ_HOME: home, T3CODE_THREAD_ID: 'owner' }, now: () => clock,
    stdout: { write() {} }, stderr: { write() {} },
    deps: {
      gitExec, isAlive: () => true, procStart: (pid) => `start-${pid}`,
      readMachine: () => ({ cores: 8, availableMemBytes: 16 * GIB, load1: 0 }),
      readStorage: () => [],
      spawnGate: (launch) => { spawned.push(launch); return 987654; },
      sleep: async (ms) => { clock += ms; },
    },
  };
  const cli = async (...args) => {
    const out = [], err = [];
    const code = await run(args, {
      ...ctx,
      stdout: { write: (s) => out.push(s) }, stderr: { write: (s) => err.push(s) },
    });
    return { code, out: out.join(''), err: err.join('') };
  };
  return {
    root, cwd, home, controller, config, ctx, spawned, cli,
    setHead: (next) => { head = next; },
    writeConfig: async (next) => fs.writeFile(path.join(cwd, '.orq/config.json'), JSON.stringify(next)),
  };
}

async function result(f, request, changes = {}) {
  const file = gateFile(f.cwd, request.id, 1, 'json');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({
    headSha: request.headSha, verificationId: request.id, descriptorHash: request.descriptorHash,
    verdict: 'pass', failures: [], steps: [{ name: 'checks', command: CHECK, code: 0 }], ...changes,
  }));
}

test('an unchanged qualified head gets an explicit request without a source plan or a new commit', async (t) => {
  const f = await fixture(t);
  const final = { plan: { final: { head: HEAD, verdict: 'pass' }, proven: true }, green: HEAD };
  const stateFile = path.join(f.cwd, '.orq/state.json');
  const prior = `${JSON.stringify(final)}\n`;
  await fs.writeFile(stateFile, prior);
  const old = path.join(f.cwd, '.orq/units/integration');
  await fs.mkdir(old, { recursive: true });
  await fs.writeFile(path.join(old, 'gate-1.json'), 'original PASS receipt\n');
  await fs.writeFile(path.join(old, `head-${HEAD.slice(0, 12)}.log`), 'original raw evidence\n');

  const request = await createVerification(f.ctx);
  assert.match(request.id, /^verification-[0-9a-f-]{36}$/);
  assert.equal(request.headSha, HEAD);
  assert.equal(request.checkoutHead, HEAD);
  assert.equal(request.state, 'queued');
  assert.equal(request.descriptor.checks.unit, CHECK);
  assert.equal(request.descriptor.checks.setup, null);
  assert.equal(request.descriptor.timeoutMs, 60_000);
  assert.match(request.descriptorHash, /^[0-9a-f]{64}$/);
  assert.equal((await startVerification(f.ctx, request.id)).pid, 987654);
  assert.deepEqual(f.spawned[0].args, [request.id, '1', HEAD]);
  assert.equal(await fs.readFile(gateFile(f.cwd, request.id, 1, 'pid'), 'utf8'), '987654\n');
  assert.equal(Number(await fs.readFile(gateFile(f.cwd, request.id, 1, 'pid'), 'utf8')), 987654);
  assert.match(f.spawned[0].env.ORQ_GATE_LEASE, /^[0-9a-f]{16}$/);
  const leases = await fs.readdir(gateLeasesDir(f.ctx.env));
  const lease = await json(path.join(gateLeasesDir(f.ctx.env), leases[0]));
  assert.equal(lease.unit, request.id);
  assert.equal(lease.headSha, HEAD);
  assert.equal(lease.project, f.cwd);
  assert.equal(lease.pid, 987654);

  await result(f, request);
  assert.equal((await verificationStatus(f.ctx, request.id)).state, 'pass');
  assert.equal(await fs.readFile(stateFile, 'utf8'), prior);
  assert.equal(await fs.readFile(path.join(old, 'gate-1.json'), 'utf8'), 'original PASS receipt\n');
  assert.equal(await fs.readFile(path.join(old, `head-${HEAD.slice(0, 12)}.log`), 'utf8'), 'original raw evidence\n');
  assert.equal(fsSync.existsSync(path.join(f.cwd, '.orq/plan.json')), false);
});

test('repeated verification requests have distinct identities and independently retained results', async (t) => {
  const f = await fixture(t);
  const first = await createVerification(f.ctx);
  const second = await createVerification(f.ctx);
  assert.notEqual(first.id, second.id);
  assert.equal(first.descriptorHash, second.descriptorHash);
  await result(f, first, { verdict: 'fail', failures: ['acceptance failed'] });
  await result(f, second);
  assert.equal((await verificationStatus(f.ctx, first.id)).state, 'fail');
  assert.equal((await verificationStatus(f.ctx, second.id)).state, 'pass');
  assert.deepEqual((await verificationStatus(f.ctx, first.id)).result.failures, ['acceptance failed']);
  assert.equal((await readVerification(f.cwd, first.id)).id, first.id);
  assert.equal((await readVerification(f.cwd, second.id)).id, second.id);
});

test('verification requires an explicit nonempty descriptor and full immutable head', async (t) => {
  const f = await fixture(t);
  await assert.rejects(createVerification(f.ctx, 'main'), /full commit SHA/);
  await assert.rejects(createVerification(f.ctx, 'A'.repeat(40)), /full commit SHA/);
  await f.writeConfig({ ...f.config, checks: { full: '  ' } });
  await assert.rejects(createVerification(f.ctx), /checks.full/);
  assert.equal(fsSync.existsSync(path.join(f.cwd, '.orq/verifications')), false);
});

test('queued head or check-descriptor drift refuses dispatch without altering the captured request', async (t) => {
  const f = await fixture(t);
  const request = await createVerification(f.ctx);
  f.setHead(OTHER);
  await assert.rejects(startVerification(f.ctx, request.id), /checkout HEAD changed/);
  f.setHead(HEAD);
  await f.writeConfig({ ...f.config, checks: { setup: null, full: 'node unexpected.mjs' } });
  await assert.rejects(startVerification(f.ctx, request.id), /descriptor changed/);
  assert.equal(f.spawned.length, 0);
  assert.equal((await readVerification(f.cwd, request.id)).descriptor.checks.unit, CHECK);
  assert.equal((await readVerification(f.cwd, request.id)).state, 'queued');
});

test('the gate specification binds request, candidate and same-head verification mode', async (t) => {
  const f = await fixture(t);
  const request = await createVerification(f.ctx, OTHER);
  const git = createGit({ exec: f.ctx.deps.gitExec });
  const { spec } = await verificationSpec(f.cwd, request.id, OTHER, git);
  assert.equal(spec.baseSha, OTHER);
  assert.equal(spec.sinceSha, OTHER);
  assert.equal(spec.verification, true);
  assert.equal(spec.unit.id, request.id);
  assert.deepEqual(spec.checks, request.descriptor.checks);
  await assert.rejects(verificationSpec(f.cwd, request.id, HEAD, git), /admitted head does not match/);
});

test('a stopped or foreign controller cannot create or dispatch verification requests', async (t) => {
  const f = await fixture(t);
  await assert.rejects(createVerification({ ...f.ctx, env: { ...f.ctx.env, T3CODE_THREAD_ID: 'other' } }), /stale controller ownership/);
  const request = await createVerification(f.ctx);
  await saveController(f.cwd, { ...f.controller, desiredState: 'stopped', generation: 2 });
  await assert.rejects(createVerification(f.ctx), /desired state is stopped/);
  await assert.rejects(startVerification(f.ctx, request.id), /desired state is stopped/);
  await saveController(f.cwd, { ...f.controller, generation: 2 });
  await assert.rejects(startVerification(f.ctx, request.id), /another controller generation/);
  assert.equal(f.spawned.length, 0);
});

test('machine pressure leaves the request queued and never spawns a gate', async (t) => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.home, 'config.json'), JSON.stringify({ gateCap: 1, storage: false, pressure: { cpu: 75 } }));
  f.ctx.deps.readMachine = () => ({ cores: 8, availableMemBytes: 16 * GIB, load1: 0, pressure: { cpu: 100 } });
  const request = await createVerification(f.ctx);
  assert.match((await startVerification(f.ctx, request.id)).skipped, /cpu pressure/);
  assert.equal((await verificationStatus(f.ctx, request.id)).state, 'queued');
  assert.equal(f.spawned.length, 0);
});

test('verification shares the existing machine gate cap across independent project workspaces', async (t) => {
  const first = await fixture(t);
  const second = await fixture(t, { home: first.home });
  const a = await createVerification(first.ctx);
  const b = await createVerification(second.ctx);
  await startVerification(first.ctx, a.id);
  assert.equal((await startVerification(second.ctx, b.id)).skipped, 'gate cap reached');
  assert.equal(first.spawned.length, 1);
  assert.equal(second.spawned.length, 0);
  assert.equal((await readVerification(second.cwd, b.id)).state, 'queued');
});

test('concurrent callers dispatch a request only once', async (t) => {
  const f = await fixture(t);
  const request = await createVerification(f.ctx);
  await Promise.all([startVerification(f.ctx, request.id), startVerification(f.ctx, request.id)]);
  assert.equal(f.spawned.length, 1);
  assert.equal((await verificationStatus(f.ctx, request.id)).state, 'running');
});

test('a dispatch claim survives a lost caller and cannot spawn the same request again', async (t) => {
  const f = await fixture(t);
  const request = await createVerification(f.ctx);
  let spawns = 0;
  f.ctx.deps.spawnGate = () => {
    spawns++;
    const claimed = JSON.parse(fsSync.readFileSync(path.join(f.cwd, '.orq/verifications', `${request.id}.json`), 'utf8'));
    assert.equal(claimed.state, 'dispatching');
    throw new Error('caller lost after dispatch began');
  };
  await assert.rejects(startVerification(f.ctx, request.id), /caller lost/);
  assert.equal((await readVerification(f.cwd, request.id)).state, 'dispatching');
  assert.equal((await verificationStatus(f.ctx, request.id)).state, 'unknown');
  await startVerification(f.ctx, request.id);
  assert.equal(spawns, 1);
});

test('a receipt arriving during process-exit observation wins over unknown', async (t) => {
  const f = await fixture(t);
  const request = await createVerification(f.ctx);
  await startVerification(f.ctx, request.id);
  f.ctx.deps.isAlive = () => {
    fsSync.writeFileSync(gateFile(f.cwd, request.id, 1, 'json'), JSON.stringify({
      headSha: request.headSha, verificationId: request.id, descriptorHash: request.descriptorHash, verdict: 'pass',
    }));
    return false;
  };
  assert.equal((await verificationStatus(f.ctx, request.id)).state, 'pass');
  assert.equal((await f.cli('verify', 'wait', request.id, '--json')).code, 0);
});

test('plan archive refuses pending verification and preserves completed verification evidence', async (t) => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.cwd, '.orq/plan.json'), JSON.stringify({ goal: 'finished fixture', units: [] }));
  f.ctx.deps.exec = () => ({ code: 0, stdout: '{}', stderr: '' });
  const request = await createVerification(f.ctx);
  await assert.rejects(archivePlan(f.ctx), /verification .* is queued/);
  await startVerification(f.ctx, request.id);
  await assert.rejects(archivePlan(f.ctx), /verification .* is (running|unknown)/);
  await result(f, request);
  const raw = gateFile(f.cwd, request.id, 1, 'output.log');
  await fs.writeFile(raw, 'retained acceptance output\n');
  assert.equal(raw.startsWith(path.join(f.cwd, '.orq/verifications', request.id)), true);
  assert.equal(gateFile(f.cwd, 'ordinary-unit', 1, 'json'), path.join(f.cwd, '.orq/units/ordinary-unit/gate-1.json'));
  const before = await fs.readFile(path.join(f.cwd, '.orq/verifications', `${request.id}.json`), 'utf8');
  await archivePlan(f.ctx);
  assert.equal((await verificationStatus(f.ctx, request.id)).state, 'pass');
  assert.equal(await fs.readFile(raw, 'utf8'), 'retained acceptance output\n');
  assert.equal(await fs.readFile(path.join(f.cwd, '.orq/verifications', `${request.id}.json`), 'utf8'), before);
});

test('source units cannot use the verification namespace or collide with an explicit request', async (t) => {
  const f = await fixture(t);
  const request = await createVerification(f.ctx);
  const plan = { goal: 'source fixture', units: [{
    id: request.id, title: 'source', job: 'implement', paths: ['src/**'], evidence: 'real tests', order: '.orq/order.md',
  }] };
  const checked = validatePlan(plan, {
    cwd: f.cwd, jobs: { implement: {} }, exists: () => true, readFile: () => 'source order\n',
  });
  assert.equal(checked.ok, false);
  assert.ok(checked.errors.some((error) => /verification- is reserved/.test(error)));
  await fs.writeFile(path.join(f.cwd, '.orq/plan.json'), JSON.stringify(plan));
  await assert.rejects(verificationSpec(f.cwd, request.id, HEAD, createGit({ exec: f.ctx.deps.gitExec })), /collides with a source unit/);
  await assert.rejects(startVerification(f.ctx, request.id), /collides with a source unit/);
  assert.equal(f.spawned.length, 0);
});

test('a dead gate with no receipt remains unknown instead of being silently retried', async (t) => {
  const f = await fixture(t);
  const request = await createVerification(f.ctx);
  await startVerification(f.ctx, request.id);
  f.ctx.deps.isAlive = () => false;
  const status = await verificationStatus(f.ctx, request.id);
  assert.equal(status.state, 'unknown');
  assert.match(status.reason, /without a receipt/);
  await startVerification(f.ctx, request.id);
  assert.equal(f.spawned.length, 1);
  assert.equal((await readVerification(f.cwd, request.id)).state, 'running');
});

test('a gate whose process identity is unavailable or reused is unknown, not restarted', async (t) => {
  const f = await fixture(t);
  const request = await createVerification(f.ctx);
  await startVerification(f.ctx, request.id);
  f.ctx.deps.procStart = () => 'reused-process';
  assert.equal((await verificationStatus(f.ctx, request.id)).state, 'unknown');
  const file = path.join(f.cwd, '.orq/verifications', `${request.id}.json`);
  const recorded = await readVerification(f.cwd, request.id);
  await fs.writeFile(file, JSON.stringify({ ...recorded, pidStart: null }));
  assert.equal((await verificationStatus(f.ctx, request.id)).state, 'unknown');
  await startVerification(f.ctx, request.id);
  assert.equal(f.spawned.length, 1);
});

test('mismatched receipts and tampered request descriptors are refused without adoption', async (t) => {
  const f = await fixture(t);
  const request = await createVerification(f.ctx);
  await result(f, request, { headSha: OTHER });
  await assert.rejects(verificationStatus(f.ctx, request.id), /receipt identity mismatch/);
  const file = path.join(f.cwd, '.orq/verifications', `${request.id}.json`);
  await fs.writeFile(file, JSON.stringify({ ...request, descriptor: { ...request.descriptor, checks: { unit: 'other' } } }));
  await assert.rejects(readVerification(f.cwd, request.id), /invalid request identity or descriptor/);
  await assert.rejects(readVerification(f.cwd, '../integration'), /invalid verification id/);
});

test('public start/status/wait expose the explicit run and its acceptance failure', async (t) => {
  const f = await fixture(t);
  const start = await f.cli('verify', 'start', '--json');
  assert.equal(start.code, 0, start.err);
  const request = JSON.parse(start.out);
  assert.equal(request.state, 'running');
  assert.equal((await f.cli('verify', 'status', request.id, '--json')).code, 0);
  await result(f, await readVerification(f.cwd, request.id), { verdict: 'fail', failures: ['job remained idle'] });
  const wait = await f.cli('verify', 'wait', request.id, '--json');
  assert.equal(wait.code, 1, wait.err);
  assert.equal(JSON.parse(wait.out).state, 'fail');
  assert.deepEqual(JSON.parse(wait.out).result.failures, ['job remained idle']);
});

test('public wait is bounded under pressure and rechecks controller fencing', async (t) => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.home, 'config.json'), JSON.stringify({ gateCap: 1, storage: false, pressure: { cpu: 75 } }));
  f.ctx.deps.readMachine = () => ({ cores: 8, availableMemBytes: 16 * GIB, load1: 0, pressure: { cpu: 100 } });
  const request = await createVerification(f.ctx);
  const held = await f.cli('verify', 'wait', request.id, '--max-seconds', '1', '--json');
  assert.equal(held.code, 4, held.err);
  assert.equal(JSON.parse(held.out).state, 'queued');
  assert.match(JSON.parse(held.out).reason, /cpu pressure/);
  assert.equal(f.spawned.length, 0);
  await saveController(f.cwd, { ...f.controller, desiredState: 'stopped', generation: 2 });
  const fenced = await f.cli('verify', 'wait', request.id, '--max-seconds', '1', '--json');
  assert.equal(fenced.code, 4, fenced.err);
  assert.match(fenced.err, /controller fenced/);
});

test('internal verification execution still requires an admitted gate lease', async (t) => {
  const f = await fixture(t);
  const request = await createVerification(f.ctx);
  const r = await f.cli('gate-run', request.id, '1', HEAD);
  assert.equal(r.code, 4, r.err);
  assert.match(r.err, /requires an admitted gate lease/);
  assert.equal(fsSync.existsSync(gateFile(f.cwd, request.id, 1, 'json')), false);
});

test('an admitted verification runs its actual internal gate and retains its own PASS output', async (t) => {
  const f = await fixture(t);
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], { cwd: f.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Verification fixture');
  git('config', 'user.email', 'verification@example.invalid');
  await fs.writeFile(path.join(f.cwd, '.git/info/exclude'), '.orq\n');
  await fs.writeFile(path.join(f.cwd, 'README.md'), 'immutable accepted software\n');
  git('add', 'README.md');
  git('commit', '-qm', 'fixture: accepted software');
  const head = git('rev-parse', 'HEAD');
  delete f.ctx.deps.gitExec;
  f.ctx.deps.procStart = processStart;
  f.ctx.deps.spawnGate = (launch) => { f.spawned.push(launch); return process.pid; };
  f.ctx.deps.run = async (command, options) => {
    assert.equal(command, CHECK);
    assert.equal(options.env.ORQ_GATE, 'verification');
    assert.equal(await fs.readFile(options.env.ORQ_CHANGED_FILES, 'utf8'), '');
    await fs.appendFile(options.logFile, 'acceptance-proof\n');
    return { code: 0, output: 'acceptance-proof', completedNormally: true, timedOut: false };
  };
  const old = path.join(f.cwd, '.orq/units/integration');
  await fs.mkdir(old, { recursive: true });
  await fs.writeFile(path.join(old, 'gate-1.json'), 'prior-final-receipt\n');
  await fs.writeFile(path.join(old, `head-${head.slice(0, 12)}.log`), 'prior-final-output\n');
  const request = await createVerification(f.ctx);
  assert.equal(request.headSha, head);
  await startVerification(f.ctx, request.id);
  f.ctx.env.ORQ_GATE_LEASE = f.spawned[0].env.ORQ_GATE_LEASE;
  const gate = await f.cli('gate-run', request.id, '1', head);
  assert.equal(gate.code, 0, gate.err);
  const status = await verificationStatus(f.ctx, request.id);
  assert.equal(status.state, 'pass');
  assert.equal(status.result.verificationId, request.id);
  assert.equal(status.result.descriptorHash, request.descriptorHash);
  assert.equal(status.result.headSha, head);
  assert.equal((await f.cli('verify', 'wait', request.id, '--json')).code, 0);
  assert.match(status.result.checkoutPath, new RegExp(`${request.id}-allocation-`));
  assert.match(await fs.readFile(path.join(f.cwd, status.result.output), 'utf8'), /acceptance-proof/);
  assert.equal(await fs.readFile(path.join(old, 'gate-1.json'), 'utf8'), 'prior-final-receipt\n');
  assert.equal(await fs.readFile(path.join(old, `head-${head.slice(0, 12)}.log`), 'utf8'), 'prior-final-output\n');
  assert.equal(fsSync.existsSync(path.join(f.cwd, '.orq/plan.json')), false);
});
