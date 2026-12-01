import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { run } from '../lib/cli.mjs';

async function call(args, cwd) {
  let out = ''; let err = '';
  const code = await run(['storage', ...args], { cwd, env: {}, stdout: { write(s) { out += s; } }, stderr: { write(s) { err += s; } } });
  return { code, out, err };
}

test('storage command counts hardlinks once and preserves every byte', async (t) => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'orq-storage-command-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'first'), 'owned-data');
  await fs.link(path.join(root, 'first'), path.join(root, 'alias'));
  const result = await call(['usage', root, '--json'], root);
  assert.equal(result.code, 0, result.err);
  const data = JSON.parse(result.out);
  assert.equal(data.logicalBytes, 10);
  assert.equal(data.regularFileEntries, 2);
  assert.equal(data.actualReclaimableBytes, null);
  assert.equal(data.snapshotConsistent, false);
  assert.equal(await fs.readFile(path.join(root, 'first'), 'utf8'), 'owned-data');
  assert.match((await call(['usage', root], root)).out, /No cleanup or admission is authorized/);
  const partial = await call(['usage', root, '--json', '--max-entries', '1'], root);
  assert.equal(partial.code, 4);
  assert.equal(JSON.parse(partial.out).complete, false);
  assert.equal((await call(['usage', path.join(root, 'missing'), '--json'], root)).code, 4);
});

test('storage command rejects ambiguous scope and invalid budgets', async () => {
  for (const args of [[], ['usage'], ['usage', '/'], ['usage', 'relative'], ['usage', '/owned/link/../data'],
    ['usage', '/tmp', '--max-ms', '0'], ['usage', '/tmp', '--max-entries', '1e3'],
    ['usage', '/tmp', '--max-ms', '60001'], ['delete', '/tmp']]) {
    const result = await call(args, process.cwd());
    assert.equal(result.code, 2, `${args}: ${result.err}`);
  }
});
