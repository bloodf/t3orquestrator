import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createNativeGateRunner, runGate } from '../lib/gate.mjs';

const limits = { cpuPercent: 100, memoryBytes: 134217728, pids: 32 };
const result = (verified = true) => ({ code: 0, output: 'proof', timedOut: false,
  scope: { unit: 'synthetic.scope', limitsVerified: true }, drain: { verified } });
const request = { challenge: 'fresh', identity: { id: 'artifact', path: '/scratch', commit: 'a'.repeat(40), owner: { pid: 123 } },
  state: { directory: { dev: 1, ino: 2 }, readers: { reader: { phase: 'released' } } } };

test('native execution streams bounded logs and retains scope proof in the gate result', async (t) => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orq-native-gate-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const workDir = path.join(repo, '.orq', 'gate', 'a');
  const commands = [];
  const runner = createNativeGateRunner(limits, { execute: async (command, options) => {
    assert.deepEqual(options.limits, limits);
    assert.equal(options.env.PRIVATE_GATE, 'yes');
    commands.push(command);
    options.onOutput(Buffer.from('proof\n'));
    return result();
  } });
  const out = await runGate({ repo, baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), workDir,
    unit: { id: 'a', paths: ['**'], forbidden: [], evidence: 'evidence' }, checks: { setup: 'setup', unit: 'checks' },
    run: runner.run, verifyArtifactScope: runner.verifyArtifactScope, env: { PRIVATE_GATE: 'yes' },
    logFile: path.join(repo, 'raw.log'), maxLogBytes: 30,
    git: { commitsAhead: () => 1, changedFiles: () => [], addedLines: () => [], removedLines: () => [],
      addDetachedWorktree: (_repo, dir) => fs.mkdirSync(dir), removeWorktree: (_repo, dir) => fs.rmSync(dir, { recursive: true }) },
  });
  assert.equal(out.verdict, 'pass');
  assert.deepEqual(commands, ['setup', 'evidence', 'checks']);
  assert.ok(out.steps.every((step) => step.execution.scope.limitsVerified && step.execution.drain.verified));
  assert.equal(out.cleanup, undefined);
  assert.equal(fs.existsSync(workDir), false);
  assert.ok(fs.statSync(path.join(repo, 'raw.log')).size <= 51);
});

test('unverified drain blocks all further payloads and cannot authorize artifact disposal', async () => {
  let calls = 0;
  const runner = createNativeGateRunner(limits, { execute: async () => { calls++; return result(false); } });
  assert.equal((await runner.run('checks', {})).code, 125);
  assert.equal(runner.drained(), false);
  assert.equal((await runner.run('retry', {})).code, 125);
  assert.equal(calls, 1);
  assert.equal(await runner.verifyArtifactScope(request), null);
});

test('in-flight execution cannot authorize cleanup; settled proof is not writable receipt state', async () => {
  let finish;
  const runner = createNativeGateRunner(limits, { execute: () => new Promise((resolve) => { finish = resolve; }) });
  const active = runner.run('checks', {});
  assert.equal(await runner.verifyArtifactScope(request), null);
  finish(result());
  const returned = await active;
  returned.drain.verified = false;
  const proof = await runner.verifyArtifactScope(request);
  assert.equal(proof.terminated, true);
  assert.equal(proof.executions[0].drain.verified, true);
  assert.equal(proof.challenge, 'fresh');
  assert.deepEqual(proof.readerIds, ['reader']);
});

test('uncertain execution exceptions preserve ownership and stop retries', async () => {
  let calls = 0;
  const runner = createNativeGateRunner(limits, { execute: async () => { calls++; throw new Error('lost scope'); } });
  await assert.rejects(runner.run('checks', {}), /lost scope/);
  assert.equal((await runner.run('retry', {})).code, 125);
  assert.equal(calls, 1);
  assert.equal(runner.drained(), false);
});
