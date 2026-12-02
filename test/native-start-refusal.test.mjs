import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { inspectNativeStartArtifact, nativeWrapper, nativeModelRejection, NATIVE_REFUSAL_VERSION } from '../lib/native-start-refusal.mjs';

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'orq-native-refusal-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bin = path.join(root, '.t3', 'bin', 't3');
  const app = path.join(root, 'T3.app', 'Contents', 'MacOS', 'T3');
  const archive = path.join(root, 'T3.app', 'Contents', 'Resources', 'app.asar');
  for (const file of [bin, app, archive]) await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(bin, nativeWrapper(bin, app, archive));
  await fs.writeFile(app, 'inert executable fixture');
  const bytes = Buffer.from('reviewed inert archive');
  await fs.writeFile(archive, bytes);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const startedAt = Date.now();
  return { bin, app, archive, startedAt, archiveHash: createHash('sha256').update(bytes).digest('hex') };
}

test('historical native artifact verification pins exact wrapper, bytes and pre-invocation metadata', async (t) => {
  const f = await fixture(t);
  const proof = await inspectNativeStartArtifact(f.bin, f.startedAt, { archiveHash: f.archiveHash });
  assert.equal(proof.archiveHash, f.archiveHash);
  assert.equal(proof.version, NATIVE_REFUSAL_VERSION);
  assert.equal(proof.archive, f.archive);
  assert.ok(proof.archiveIdentity.ctimeMs <= f.startedAt);
  // The production allowlist cannot accept this synthetic archive.
  assert.equal(await inspectNativeStartArtifact(f.bin, f.startedAt), null);
  assert.equal(await inspectNativeStartArtifact(f.bin, f.startedAt, { archiveHash: f.archiveHash, maxBytes: 1 }), null);
  assert.equal(await inspectNativeStartArtifact(f.bin, f.startedAt, { archiveHash: f.archiveHash, maxMs: -1 }), null);
});

test('changed artifacts, wrapper commands and symlinked native paths remain unknown', async (t) => {
  for (const kind of ['archive', 'app', 'wrapper', 'symlink']) {
    const f = await fixture(t);
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (kind === 'archive') {
      await fs.appendFile(f.archive, 'changed');
      await fs.utimes(f.archive, 0, 0); // Restoring mtime cannot restore ctime.
    } else if (kind === 'app') await fs.appendFile(f.app, 'changed');
    else if (kind === 'wrapper') await fs.appendFile(f.bin, '\nprintf unexpected\n');
    else {
      await fs.rename(f.archive, `${f.archive}.real`);
      await fs.symlink(`${f.archive}.real`, f.archive);
    }
    assert.equal(await inspectNativeStartArtifact(f.bin, f.startedAt, { archiveHash: f.archiveHash }), null, kind);
  }
});

test('the rejection contract requires intact response identifiers and one matching first launch', () => {
  const intent = { threadId: 'reserve-1-project-a-a1', unit: 'a', project: '/project', instance: 'provider', model: 'gone', startedAt: 10,
    blockedReason: 'START_OUTCOME_UNCERTAIN: launch outcome uncertain; thread start failed (exit 1): Model gone is not advertised by provider provider. Advertised models: other, last.\n; verify the host start outcome before retrying' };
  const unit = { state: 'queued', launches: 1, threadId: null, instance: 'provider', model: 'gone', attempt: 1, runStartedAt: 11,
    failedLaunch: { status: 'start-failed', threadId: null, key: 'provider::gone', attempt: 1 } };
  const t3 = { version: NATIVE_REFUSAL_VERSION };
  assert.equal(nativeModelRejection(intent, unit, t3).contract, 'native-model-precreation-refusal');
  for (const mutate of [
    (i, u, c) => { c.version = 'new-version'; },
    (i) => { i.model = 'different'; },
    (i) => { i.blockedReason = i.blockedReason.replace('last.', 'gone.'); },
    (i) => { i.blockedReason = i.blockedReason.replace('last.\n', 'truncated'); },
    (i) => { i.blockedReason = i.blockedReason.replace('exit 1', 'exit 124'); },
    (i, u) => { u.launches = 2; },
    (i, u) => { u.threadId = 'host-thread'; },
    (i, u) => { u.runStartedAt = 100000; },
    (i, u) => { u.failedLaunch.attempt = 2; },
  ]) {
    const [i, u, c] = structuredClone([intent, unit, t3]); mutate(i, u, c);
    assert.equal(nativeModelRejection(i, u, c), null);
  }
});
