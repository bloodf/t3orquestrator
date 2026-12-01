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
    directories: ['/work', '/work/home', '/cache', '/tmp', '/var/tmp', '/run', '/out', '/dev/shm'],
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
  assert.equal(env.HOME, '/work/home');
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

test('signer isolation requires kernel denial of descendant ptrace before any job state', () => {
  injectedPython(`
import io
from unittest.mock import patch
guard = module['require_ptrace_policy']
for policy in [b'1', b'2\\n', b'3\\n']:
 with patch('builtins.open', lambda *a: io.BytesIO(policy)): guard()
for policy in [b'0\\n', b'', b'garbage', b'1 ' * 20, b'4\\n']:
 with patch('builtins.open', lambda *a: io.BytesIO(policy)):
  try: guard(); raise AssertionError('unqualified policy admitted')
  except module['Invalid']: pass
with patch('builtins.open', side_effect=OSError('missing')):
 try: guard(); raise AssertionError('unknown policy admitted')
 except module['Invalid']: pass
g = module['run'].__globals__
with patch.dict(g, installed=lambda: None, caller=lambda: (1000, 1000), load_profile=lambda *a: {}):
 with patch('builtins.open', lambda *a: io.BytesIO(b'0\\n')), patch.object(g['tempfile'], 'mkdtemp', side_effect=AssertionError('state created')):
  try:
   module['run']({'protocol': module['PROTOCOL'], 'runtimeProfile': 'node22', 'storage': {'bytes': 8, 'inodes': 8}, 'job': {'argv': ['/usr/bin/node']}})
   raise AssertionError('unqualified signer admitted')
  except module['Invalid'] as e: assert 'ptrace' in str(e)
`);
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

test('namespace backing keeps the fixed tmpfs command and exact readback guards', () => {
  injectedPython(`
from unittest.mock import patch
job = module['NamespaceJob']('/unused', {})
storage = {'bytes': 8388608, 'inodes': 64}
entry = {'fs': 'tmpfs', 'options': {'nodev', 'nosuid', 'rw'}}
usage = SimpleNamespace(f_blocks=2048, f_frsize=4096, f_files=64)
commands = []
with patch.dict(job.mount_backing.__globals__, command=commands.append):
 job.mount_backing(storage)
assert commands == [['/usr/bin/mount', '-t', 'tmpfs', '-o',
 'size=8388608,nr_inodes=64,mode=0755,nodev,nosuid,exec', 'orq-job', '/unused/root']]
job.verify_backing(entry, usage, storage)
for bad in [dict(entry, fs='ext4')] + [dict(entry, options=entry['options'] - {option}) for option in entry['options']] + [dict(entry, options=entry['options'] | {'noexec'})]:
 try: job.verify_backing(bad, usage, storage)
 except module['Invalid'] as error: assert str(error) == 'tmpfs mount options mismatch'
 else: raise AssertionError('unsafe backing admitted')
for bad in [SimpleNamespace(f_blocks=2047, f_frsize=4096, f_files=64),
            SimpleNamespace(f_blocks=2049, f_frsize=4096, f_files=64),
            SimpleNamespace(f_blocks=2048, f_frsize=4096, f_files=63),
            SimpleNamespace(f_blocks=2048, f_frsize=4096, f_files=65)]:
 try: job.verify_backing(entry, bad, storage)
 except module['Invalid'] as error: assert str(error) == 'tmpfs byte/inode readback mismatch; bytes must be page aligned'
 else: raise AssertionError('inexact backing limits admitted')
`);
});

test('namespace backing overrides retain identity before verification and population', () => {
  injectedPython(`
from unittest.mock import patch
class StopPopulation(Exception): pass
class BackingJob(module['NamespaceJob']):
 def mount_backing(self, storage):
  assert storage is self.record['request']['storage']
  assert self.bound == [] and self.pin is None and self.identity is None
  events.append('mount')
 def verify_backing(self, entry, usage, storage):
  assert entry is backing and usage is readback
  assert storage is self.record['request']['storage']
  assert self.bound == [self.root] and self.pin == 42
  assert self.identity == ('7', '0:1', 1, 2)
  assert self.record['mountIdentity'] == ['7', '0:1', 1, 2]
  events.append('verify')
  if fail: raise module['Invalid']('injected backing failure')
def mounted():
 events.append('mounts')
 return [backing] if 'mount' in events else []
def populate(root, directory):
 assert root == job.root and directory == module['VOLUME_DIRECTORIES'][0]
 events.append('populate')
 raise StopPopulation()
for fail in [True, False]:
 events = []
 record = {'rootIdentity': [1, 2], 'request': {'storage': {'bytes': 8388608, 'inodes': 64}}}
 job = BackingJob('/unused', record)
 job.private_pid = True
 backing = {'point': job.root, 'id': '7', 'device': '0:1'}
 readback = SimpleNamespace()
 def pin(*args):
  assert job.bound == [job.root]
  events.append('pin')
  return 42
 def journal(state, value):
  assert state == job.state and value is record
  assert job.pin == 42 and value['mountIdentity'] == ['7', '0:1', 1, 2]
  events.append('journal')
 g = job.mount.__globals__
 with patch.dict(g, mounts=mounted, journal=journal, volume_directory=populate,
                 command=lambda argv: (_ for _ in ()).throw(AssertionError('unexpected command'))), \
      patch.object(os, 'getpid', lambda: 1), \
      patch.object(os, 'stat', lambda *a, **k: SimpleNamespace(st_mode=stat.S_IFDIR, st_uid=0, st_dev=1, st_ino=2)), \
      patch.object(os, 'open', pin), patch.object(os, 'statvfs', lambda path: readback):
  try: job.mount()
  except module['Invalid'] as error:
   assert fail and str(error) == 'injected backing failure'
  except StopPopulation: assert not fail
  else: raise AssertionError('mount unexpectedly completed')
 assert events == ['mounts', 'mount', 'pin', 'mounts', 'journal', 'verify'] + ([] if fail else ['populate'])
 assert job.bound == [job.root] and job.pin == 42
 assert job.identity == ('7', '0:1', 1, 2)
`);
});

test('runtime profile loading refuses mutable, caller-owned and special descendants', () => {
  injectedPython(`
from types import SimpleNamespace
load = module['load_profile']
g = load.__globals__
profile = dict(callerUids=[1000], maxBytes=8388608, maxInodes=64, maxRuntimeSeconds=30, metadataBytes=1, runtimeMemoryBytes=1, runtimeRoots=['/usr'])
g['load_json_fd'] = lambda fd: profile
g['trusted_file'] = lambda path: 0
g['trusted_directory'] = lambda path: None
g['os'].walk = lambda *a, **k: [('/usr', ['tool'], ['node'])]
Invalid = module['Invalid']
for bad in [stat.S_IFDIR | 0o777, stat.S_IFREG | 0o664, stat.S_IFSOCK | 0o600, stat.S_IFIFO | 0o600]:
 g['os'].lstat = lambda path: SimpleNamespace(st_uid=0, st_mode=bad if path == '/usr/tool' else stat.S_IFDIR | 0o755)
 try: load('node22', 1000); raise AssertionError('mutable/special runtime admitted')
 except Invalid: pass
g['os'].lstat = lambda p: SimpleNamespace(st_uid=1000 if p == '/usr/tool' else 0, st_mode=stat.S_IFDIR | 0o755)
try: load('node22', 1000); raise AssertionError('caller-owned runtime admitted')
except Invalid: pass
g['os'].lstat = lambda p: SimpleNamespace(st_uid=0, st_mode=stat.S_IFREG | 0o644 if p == '/usr/node' else stat.S_IFDIR | 0o755)
load('node22', 1000)
`);
});

test('volume intermediate traversal survives the real restrictive state umask', () => {
  injectedPython(`
import tempfile, pathlib, shutil
root = tempfile.mkdtemp()
original = os.umask(0o077)
try:
 for relative in ['/work/home', '/var/tmp', '/dev/shm', '/opt/tool']:
  module['volume_directory'](root, relative)
  current = pathlib.Path(root)
  for part in relative.strip('/').split('/'):
   current = current / part
   assert stat.S_IMODE(current.stat().st_mode) == 0o755, str(current)
 assert stat.S_IMODE(os.stat(root).st_mode) == 0o700
finally:
 os.umask(original); shutil.rmtree(root)
`);
});

test('large valid Unicode requests round-trip through the separate bounded journal', () => {
  injectedPython(`
import tempfile, pathlib, shutil, json
request = {'protocol': module['PROTOCOL'], 'runtimeProfile': 'node22', 'storage': {'bytes': 8388608, 'inodes': 64}, 'job': {'argv': ['/usr/bin/node'] + ['\\u0800' * 4096] * 5}}
assert len(json.dumps(request, ensure_ascii=False).encode()) < module['MAX_REQUEST_BYTES']
module['validate_request'](request)
record = {'request': request, 'profile': {'runtimeRoots': ['/usr']}, 'status': 'created', 'rootIdentity': [1, 2]}
assert len(json.dumps(record).encode()) > module['MAX_REQUEST_BYTES']
state = tempfile.mkdtemp()
try:
 module['journal'](state, record)
 value = module['load_json_fd'](os.open(state + '/journal.json', os.O_RDONLY), module['MAX_JOURNAL_BYTES'])
 assert value == record
 before = pathlib.Path(state + '/journal.json').read_bytes()
 try: module['journal'](state, {'oversized': 'x' * module['MAX_JOURNAL_BYTES']}); raise AssertionError('oversize journal accepted')
 except module['Invalid']: pass
 assert pathlib.Path(state + '/journal.json').read_bytes() == before
 assert not pathlib.Path(state + '/journal.new').exists()
finally: shutil.rmtree(state)
`);
});

test('Node anonymous stdio socketpairs require caller credentials and reject service sockets', () => {
  injectedPython(`
import struct, socket
from unittest.mock import patch, MagicMock
f = module['validate_fds']; g=f.__globals__
for bad in ['none', 'named-local', 'named-peer', 'listener', 'network', 'wrong-uid', 'extra-fd']:
 endpoint=MagicMock();endpoint.__enter__.return_value=endpoint
 endpoint.family=socket.AF_INET if bad=='network' else socket.AF_UNIX
 endpoint.type=socket.SOCK_STREAM
 endpoint.getsockname.return_value='/tmp/named' if bad=='named-local' else ''
 endpoint.getpeername.return_value='/run/service.sock' if bad=='named-peer' else ''
 def option(level, name, *args):
  if args:return struct.pack('3i',123,999 if bad=='wrong-uid' else 1000,1000)
  return 1 if bad=='listener' else 0
 endpoint.getsockopt.side_effect=option
 with patch.object(g['os'],'listdir',lambda p:['3'] if bad=='extra-fd' else ['1']), patch.object(g['os'],'fstat',lambda fd:SimpleNamespace(st_mode=stat.S_IFSOCK)), patch.object(g['os'],'dup',lambda fd:99), patch.object(g['socket'],'socket',lambda **kw:endpoint), patch.object(g['socket'],'SO_PEERCRED',17,create=True):
  if bad=='none':f(1000)
  else:
   try:f(1000);raise AssertionError('unsafe socket accepted: '+bad)
   except module['Invalid']:pass
`);
});

test('only immutable authorized readonly CLOEXEC runtime handles survive descriptor preflight', () => {
  injectedPython(`
from unittest.mock import patch
f=module['validate_fds'];g=f.__globals__
for bad in ['none','writable','inheritable','foreign-owner','mutable','outside','replaced']:
 info=SimpleNamespace(st_mode=stat.S_IFREG | (0o664 if bad=='mutable' else 0o644),st_uid=1000 if bad=='foreign-owner' else 0,st_dev=1,st_ino=2)
 def flags(fd, operation):
  if operation==g['fcntl'].F_GETFL:return os.O_RDWR if bad=='writable' else os.O_RDONLY
  return 0 if bad=='inheritable' else g['fcntl'].FD_CLOEXEC
 target='/root/private' if bad=='outside' else '/usr/lib/libffi.so'
 with patch.object(g['os'],'listdir',lambda p:['3']),patch.object(g['os'],'fstat',lambda fd:info),patch.object(g['os'],'readlink',lambda p:target),patch.object(g['os'],'stat',lambda *a,**k:SimpleNamespace(st_dev=1,st_ino=3 if bad=='replaced' else 2)),patch.object(g['fcntl'],'fcntl',flags),patch.dict(g,check_root_owned_path=lambda p:None):
  if bad=='none':f(1000, ['/usr'])
  else:
   try:f(1000,['/usr']);raise AssertionError('unsafe runtime fd accepted: '+bad)
   except module['Invalid']:pass
`);
});
