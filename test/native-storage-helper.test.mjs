import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('../libexec/native-storage.py', import.meta.url));
const protocol = 'orq-native-storage-v1';
const request = () => ({ protocol, runtimeProfile: 'node22',
  storage: { bytes: 8388608, inodes: 64 }, job: { argv: ['/usr/bin/node', '--version'] } });

function invoke(input = request(), operation = 'plan') {
  const result = spawnSync('python3', ['-I', '-B', helper, operation], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8', timeout: 5000, maxBuffer: 256 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.trim().split('\n').length, 1);
  return { code: result.status, response: JSON.parse(result.stdout) };
}

function injectedPython(body) {
  const result = spawnSync('python3', ['-I', '-B', '-c', `
import os, runpy, stat, sys
from types import SimpleNamespace
module = runpy.run_path(sys.argv[1])
${body}
`, helper], { encoding: 'utf8', timeout: 5000, maxBuffer: 65536 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return result.stdout.trim();
}

test('native storage plan declares one executable whole-job volume without proof receipts', () => {
  const { code, response } = invoke();
  assert.equal(code, 0);
  assert.equal(response.status, 'planned-unverified');
  assert.equal(response.executionSupported, false);
  assert.equal(response.cgroupPlacementVerified, false);
  assert.deepEqual(response.volume, {
    count: 1, filesystem: 'tmpfs', lifetime: 'whole-job-including-import-and-setup',
    requestedBytes: 8388608, requestedInodes: 64, requiredOptions: ['nodev', 'nosuid', 'exec'],
    directories: ['/work', '/home/gate', '/cache', '/tmp', '/var/tmp', '/run', '/out', '/dev/shm'],
    gitDirectory: '/work/.git',
    limitsMeaning: 'allocated-data-and-filesystem-inodes-not-logical-file-lengths',
  });
  assert.deepEqual(response.job, { argv: ['/usr/bin/node', '--version'], cwd: '/work' });
  assert.equal(response.installation.helper, '/usr/local/libexec/orq/native-storage.py');
  assert.equal(response.installation.interpreter, '/usr/bin/python3');
  assert.equal(response.installation.profile, '/etc/orq/native-storage/profiles/node22.json');
  assert.equal(response.installation.automaticInstallation, false);
  assert.ok(response.requiredProofs.includes('outer-runner-pinned-enclosing-cgroup-memory-swap-placement-and-deadline'));
  assert.ok(response.requiredProofs.includes('trusted-runtime-recursive-readonly-mount-readback'));
  for (const key of ['ready', 'disposed', 'allocation', 'mountIdentity']) assert.equal(key in response, false);
});

test('native storage plan fixes internal caches and discards inherited environment', () => {
  const { response } = invoke();
  assert.equal(response.environment.inherit, false);
  const env = response.environment.values;
  assert.equal(env.HOME, '/home/gate');
  assert.equal(env.TMPDIR, '/tmp');
  assert.equal(env.XDG_RUNTIME_DIR, '/run/gate');
  assert.equal(env.NPM_CONFIG_CACHE, '/cache/npm');
  assert.equal(env.npm_config_store_dir, '/cache/pnpm');
  assert.equal(env.BUN_INSTALL_CACHE_DIR, '/cache/bun');
  assert.equal(env.GOCACHE, '/cache/go-build');
  assert.equal(env.CARGO_HOME, '/cache/cargo');
  assert.equal(env.PIP_CACHE_DIR, '/cache/pip');
  assert.equal(env.GRADLE_USER_HOME, '/cache/gradle');
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(env.GIT_CONFIG_GLOBAL, '/dev/null');
  for (const key of ['SUDO_UID', 'LD_PRELOAD', 'PYTHONPATH', 'GIT_DIR', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
    assert.equal(key in env, false);
  }
});

test('native storage rejects unknown fields including root paths and forged proofs', () => {
  for (const field of ['uid', 'gid', 'mountPath', 'cleanupPath', 'cgroupPlacementVerified', 'profilePath', 'env']) {
    const input = request();
    input[field] = '/';
    const { code, response } = invoke(input);
    assert.equal(code, 2, field);
    assert.equal(response.status, 'invalid');
  }
  for (const section of ['storage', 'job']) {
    const input = request();
    input[section].extra = true;
    assert.equal(invoke(input).code, 2);
  }
});

test('native storage rejects malformed budgets without accepting bools or rounding', () => {
  for (const key of ['bytes', 'inodes']) {
    for (const value of [true, false, 0, -1, 1.5, null, '8388608', 9007199254740992]) {
      const input = request();
      input.storage[key] = value;
      assert.equal(invoke(input).code, 2, `${key}=${value}`);
    }
  }
});

test('native storage rejects profile traversal and unbounded or invalid argv', () => {
  for (const value of ['../node', '/etc/profile', 'node/22', 'node.json', '', 'A', 'a'.repeat(49)]) {
    const input = request();
    input.runtimeProfile = value;
    assert.equal(invoke(input).code, 2, value);
  }
  for (const argv of [[], 'node', ['/bin/../bin/sh'], ['/bin//sh'], ['node'], ['/'],
    ['/usr/bin/node', '\u0000'], ['/usr/bin/node', '\ud800'], ['/usr/bin/node', 'a'.repeat(4097)],
    Array(129).fill('/bin/true')]) {
    const input = request();
    input.job.argv = argv;
    assert.equal(invoke(input).code, 2);
  }
});

test('native storage bounds JSON and rejects duplicates, nonfinite numbers, trailing input and nesting', () => {
  for (const raw of ['', '{', 'null', '[]', '{}', '{"protocol":1,"protocol":2}',
    '{"x":NaN}', '{"x":Infinity}', '{} {}', ' '.repeat(65537), '['.repeat(1500) + ']'.repeat(1500)]) {
    const { code, response } = invoke(raw);
    assert.equal(code, 2);
    assert.equal(response.status, 'invalid');
    assert.equal(response.executionSupported, false);
  }
  const invalidUtf8 = spawnSync('python3', ['-I', '-B', helper, 'plan'], {
    input: Buffer.from([0xff]), encoding: 'utf8', timeout: 5000,
  });
  assert.equal(invalidUtf8.status, 2);
  assert.equal(invalidUtf8.stderr, '');
});

test('checkout source refuses execution without emitting forgeable control receipts', () => {
  const directory = mkdtempSync(join(tmpdir(), 'orq-storage-refusal-'));
  const marker = join(directory, 'executed');
  try {
    const input = request();
    input.job.argv = ['/bin/sh', '-c', `touch '${marker}'`];
    assert.equal(invoke(input).code, 0);
    const result = spawnSync('python3', ['-I', '-B', helper, 'run'], {
      input: JSON.stringify(input), encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.status, 125);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /native-storage diagnostic: (Linux root helper required|checkout-source-is-not-installed-helper)/);
    assert.equal(existsSync(marker), false);
    assert.equal(invoke(input, 'cleanup').code, 2);
    assert.equal(invoke(input, 'install').code, 2);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('native storage ownership preflight rejects unsafe ancestry and symlinks at every level', () => {
  assert.equal(injectedPython(`
check = module['check_root_owned_path']
Invalid = module['Invalid']
path = '/trusted/orq/helper.py'
chain = ['/', '/trusted', '/trusted/orq', path]
def metadata(name):
    return SimpleNamespace(st_uid=0, st_mode=(stat.S_IFREG | 0o644) if name == path else (stat.S_IFDIR | 0o755))
seen = []
def safe(name):
    seen.append(name)
    return metadata(name)
check(path, safe)
assert seen == chain
for victim in chain:
    for uid, mode in [(1000, metadata(victim).st_mode), (0, metadata(victim).st_mode | 0o020),
                      (0, metadata(victim).st_mode | 0o002), (0, stat.S_IFLNK | 0o777)]:
        def unsafe(name):
            return SimpleNamespace(st_uid=uid, st_mode=mode) if name == victim else metadata(name)
        try:
            check(path, unsafe)
        except Invalid:
            pass
        else:
            raise AssertionError('accepted unsafe ancestry: ' + victim)
for bad in ['relative', '/trusted/../helper.py', '/trusted//helper.py']:
    try:
        check(bad, safe)
    except Invalid:
        pass
    else:
        raise AssertionError('accepted invalid path')
print('ownership checks passed')
`), 'ownership checks passed');
});

test('native storage lifecycle, real stage wiring and failure boundaries work offline', () => {
  const fixture = fileURLToPath(new URL('./support/native-storage-fixtures.py', import.meta.url));
  const result = spawnSync('python3', ['-I', '-B', fixture, helper], {
    encoding: 'utf8', timeout: 10000, maxBuffer: 65536,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /offline execution checks passed/);
});
