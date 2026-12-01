import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('../libexec/worker-job-state.py', import.meta.url));
const setup = String.raw`
import atexit, copy, importlib.util, json, os, pathlib, shutil, stat, subprocess, sys, tempfile, time
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('worker_job_state', sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
# This is the only owner injection. No installed authority or privileged account.
root = pathlib.Path(tempfile.mkdtemp(prefix='worker-job-state-', dir=os.path.realpath(tempfile.gettempdir()))).resolve()
atexit.register(shutil.rmtree, root)
os.chmod(root, 0o700)
EMPTY = {'protocol': m.PROTOCOL, 'sequence': 0, 'allocations': []}
def write(name, value):
    with open(root / name, 'w') as f:
        os.fchmod(f.fileno(), 0o600)
        f.write(json.dumps(value))
        f.flush()
        os.fsync(f.fileno())
write('ledger.json', EMPTY)
write('ledger.lock', '')
dfd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
os.fsync(dfd)
os.close(dfd)
P = {'name': 'inert-fixture', 'callers': ['uid:fixture'],
     'limits': {'maxAllocations': 8, 'maxLedgerBytes': 65536, 'cpuQuotaPercent': 800,
                'memoryMaxBytes': 8000, 'tasksMax': 80, 'retainedStorageBytes': 80000},
     'reservation': {'cpuQuotaPercent': 100, 'memoryMaxBytes': 1000, 'tasksMax': 10,
                     'retainedStorageBytes': 10000, 'runtimeMaxSeconds': 300}}
I = {'bootId': '12345678-1234-1234-1234-123456789abc', 'invocationId': '1' * 32,
     'cgroupPath': '/system.slice/t3-inert-fixture.service', 'cgroupDevice': 1, 'cgroupInode': 2}
NOW = int(time.time())
def authority():
    return m.Authority(str(root), expected_uid=os.getuid())
def reserve(a, key='one', payload=None, profile=None, now=None):
    return a.reserve('uid:fixture', key, {'recipe': 'inert', 'nested': {'x': 1}} if payload is None else payload,
                     P if profile is None else profile, NOW if now is None else now)
def refused(fn, message=None):
    try:
        fn()
    except (m.Refused, OSError) as e:
        if message:
            assert message in str(e), (message, str(e))
    else:
        raise AssertionError('operation unexpectedly accepted')
def raw():
    return (root / 'ledger.json').read_bytes()
def no_effects(fn, message=None):
    before, names = raw(), sorted(os.listdir(root))
    refused(fn, message)
    assert raw() == before
    assert sorted(os.listdir(root)) == names
CHILD = '''
import importlib.util, json, os, pathlib, sys, time
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('worker_job_state', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
root = pathlib.Path(sys.argv[2])
a = m.Authority(str(root), expected_uid=os.getuid())
'''
def child(code, *args):
    return subprocess.Popen([sys.executable, '-I', '-c', CHILD + code, sys.argv[1], str(root), *args],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
def result(p, status=0):
    out, err = p.communicate(timeout=15)
    assert p.returncode == status, (p.returncode, out, err)
    return out.strip()
`;

function fixture(body) {
  const result = spawnSync('python3', ['-I', '-c', setup + '\n' + body, helper], {
    encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

test('lost reservation response recovers by authenticated caller and key after process death', () => fixture(String.raw`
code = '''
p = json.loads(sys.argv[3])
a.reserve('uid:fixture', 'lost', {'recipe': 'inert'}, p, int(time.time()))
os._exit(71)
'''
result(child(code, json.dumps(P)), 71)
with authority() as a:
    r = a.recover('uid:fixture', 'lost')
    assert r['generation'] == 1 and r['permit'] == 'unarmed'
    assert reserve(a, 'lost', {'recipe': 'inert'}) == r
    refused(lambda: a.recover('uid:other', 'lost'), 'request-not-found')
    refused(lambda: a.recover('uid:fixture', 'absent'), 'request-not-found')
assert json.loads(raw())['sequence'] == 1
`));

test('exact immutable request digest rejects payload and trusted profile conflicts without writes', () => fixture(String.raw`
with authority() as a:
    r = reserve(a)
    assert reserve(a, payload={'nested': {'x': 1}, 'recipe': 'inert'}) == r
    no_effects(lambda: reserve(a, payload={'nested': {'x': True}, 'recipe': 'inert'}), 'request-key-conflict')
    p = copy.deepcopy(P); p['reservation']['runtimeMaxSeconds'] += 1
    no_effects(lambda: reserve(a, profile=p), 'request-key-conflict')
    no_effects(lambda: a.reserve('uid:other', 'one', {}, P, NOW), 'caller-not-authorized')
    r['profile']['reservation']['tasksMax'] = 1
    assert a.recover('uid:fixture', 'one')['profile']['reservation']['tasksMax'] == 10
`));

test('consumed permission and pinned identity survive death and never rearm or replay', () => fixture(String.raw`
with authority() as a:
    r = reserve(a); a.arm(r)
code = '''
r = a.recover('uid:fixture', 'one')
a.consume_launch(r, json.loads(sys.argv[3]))
os._exit(72)
'''
result(child(code, json.dumps(I)), 72)
with authority() as a:
    r = a.recover('uid:fixture', 'one')
    assert r['permit'] == 'spent' and r['identity'] == I
    assert reserve(a) == r
    no_effects(lambda: a.arm(r), 'permission-not-armable')
    no_effects(lambda: a.consume_launch(r, I), 'permission-not-consumable')
    assert a.fence(r)['fenced'] is True
    assert a.recover('uid:fixture', 'one')['permit'] == 'spent'
`));

test('concurrent requests share one generation and concurrent consume has one winner', () => fixture(String.raw`
code = '''
p = json.loads(sys.argv[3])
r = a.reserve('uid:fixture', 'parallel', {'recipe': 'inert'}, p, int(time.time()))
print(r['allocationId'], flush=True)
'''
processes = [child(code, json.dumps(P)) for _ in range(8)]
ids = [result(p) for p in processes]
assert len(set(ids)) == 1
with authority() as a:
    r = a.recover('uid:fixture', 'parallel'); a.arm(r)
code = '''
try:
    a.consume_launch(a.recover('uid:fixture', 'parallel'), json.loads(sys.argv[3]))
    print('consumed')
except m.Refused:
    print('refused')
'''
processes = [child(code, json.dumps(I)) for _ in range(8)]
answers = [result(p) for p in processes]
assert answers.count('consumed') == 1 and answers.count('refused') == 7
assert json.loads(raw())['sequence'] == 1
`));

test('outer lifecycle lock holds fence until durable consume and fixture release complete', () => fixture(String.raw`
with authority() as a:
    r = reserve(a); a.arm(r)
code = '''
with a.locked():
    a.consume_launch(a.recover('uid:fixture', 'one'), json.loads(sys.argv[3]))
    print('consumed-and-locked', flush=True)
    sys.stdin.readline()
    with open(root / 'fixture-release', 'w') as f:
        f.write('one'); f.flush(); os.fsync(f.fileno())
'''
p = subprocess.Popen([sys.executable, '-I', '-c', CHILD + code, sys.argv[1], str(root), json.dumps(I)],
                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
assert p.stdout.readline().strip() == 'consumed-and-locked'
fencer = child("a.fence(a.recover('uid:fixture', 'one')); print('fenced')")
# A competing process cannot finish its fence while this outer lock is held.
try:
    fencer.communicate(timeout=0.2)
except subprocess.TimeoutExpired:
    pass
else:
    raise AssertionError('fence bypassed the lifecycle lock')
p.stdin.write('\n'); p.stdin.flush()
assert result(p) == ''
assert result(fencer) == 'fenced'
assert (root / 'fixture-release').read_text() == 'one'
with authority() as a:
    r = a.recover('uid:fixture', 'one')
    assert r['permit'] == 'spent' and r['fenced'] is True
    no_effects(lambda: a.consume_launch(r, I))
`));

test('fence wins before activation, remains irreversible, and deadline is absolute', () => fixture(String.raw`
with authority() as a:
    r = reserve(a); a.arm(r); fenced = a.fence(r)
    before = raw(); assert a.fence(r) == fenced; assert raw() == before
    no_effects(lambda: a.arm(r), 'permission-not-armable')
    no_effects(lambda: a.consume_launch(r, I), 'permission-not-consumable')
    expired = reserve(a, 'expired', now=NOW - 301)
    assert expired['deadline'] == NOW - 1
    no_effects(lambda: a.arm(expired), 'deadline-expired')
    assert reserve(a, 'expired', now=NOW)['deadline'] == NOW - 1
`));

test('racing fence and consume has no consumption after the durable fence', () => fixture(String.raw`
with authority() as a:
    for j in range(8):
        r = reserve(a, str(j)); a.arm(r)
for j in range(8):
    consumer = child('''
try:
    with a.locked():
        a.consume_launch(a.recover('uid:fixture', sys.argv[3]), json.loads(sys.argv[4]))
        with open(root / ('release-' + sys.argv[3]), 'w') as f:
            f.write('released-before-fence'); f.flush(); os.fsync(f.fileno())
    print('spent')
except m.Refused:
    print('refused')
''', str(j), json.dumps(I))
    fencer = child("a.fence(a.recover('uid:fixture', sys.argv[3])); print('fenced')", str(j))
    outcome = result(consumer); assert result(fencer) == 'fenced'
    with authority() as a:
        r = a.recover('uid:fixture', str(j))
        assert r['fenced'] is True
        assert (root / ('release-' + str(j))).exists() == (outcome == 'spent')
        no_effects(lambda: a.consume_launch(r, I))
`));

test('all lifecycle states keep CPU RAM PID and retained storage charged', () => fixture(String.raw`
for resource in m.RESOURCES:
    # One full reservation leaves insufficient capacity for a second.
    p = copy.deepcopy(P); p['limits'][resource] = p['reservation'][resource]
    write('ledger.json', EMPTY)
    with authority() as a:
        r = reserve(a, profile=p); a.arm(r); a.consume_launch(r, I); a.fence(r)
        no_effects(lambda: reserve(a, 'two', profile=p), 'aggregate-' + resource + '-exceeded')
    # Unknown ownership is also retained, never armable.
    ledger = json.loads(raw()); ledger['allocations'][0]['permit'] = 'unknown'; ledger['allocations'][0]['identity'] = None
    write('ledger.json', ledger)
    with authority() as a:
        r = a.recover('uid:fixture', 'one')
        no_effects(lambda: a.arm(r), 'permission-not-armable')
        no_effects(lambda: reserve(a, 'two', profile=p), 'aggregate-' + resource + '-exceeded')
`));

test('ledger slot and byte saturation refuse before transaction or external effects', () => fixture(String.raw`
p = copy.deepcopy(P); p['limits']['maxAllocations'] = 1
with authority() as a:
    reserve(a, profile=p)
    no_effects(lambda: reserve(a, 'two', profile=p), 'allocation-count-exceeded')
write('ledger.json', EMPTY)
p = copy.deepcopy(P); p['limits']['maxLedgerBytes'] = 100
with authority() as a:
    no_effects(lambda: reserve(a, profile=p), 'ledger-full')
assert json.loads(raw()) == EMPTY
# Fixed hard byte bound also applies before any JSON parsing.
(root / 'ledger.json').write_bytes(b' ' * (m.MAX_LEDGER + 1))
refused(authority, 'ledger-full')
assert sorted(os.listdir(root)) == ['ledger.json', 'ledger.lock']
`));

test('missing ledger lock directory or corrupt authority never bootstrap or reset', () => fixture(String.raw`
for missing in ('ledger.json', 'ledger.lock'):
    saved = (root / missing).read_bytes(); (root / missing).unlink()
    refused(authority)
    assert not (root / missing).exists()
    (root / missing).write_bytes(saved); os.chmod(root / missing, 0o600)
for bad in ({}, {'protocol': m.PROTOCOL, 'sequence': 1, 'allocations': []}):
    write('ledger.json', bad); before = raw(); refused(authority); assert raw() == before
(root / 'ledger.json').write_text('{"protocol":1,"protocol":2}')
refused(authority)
absent = root / 'absent'
refused(lambda: m.Authority(str(absent), expected_uid=os.getuid()))
assert not absent.exists()
`));

test('untrusted ownership modes symlinks and hardlinks refuse', () => fixture(String.raw`
refused(lambda: m.Authority(str(root), expected_uid=os.getuid() + 1), 'untrusted-')
for mode in (0o755, 0o770, 0o777):
    os.chmod(root, mode); refused(authority); os.chmod(root, 0o700)
for name in ('ledger.json', 'ledger.lock'):
    for mode in (0o644, 0o620, 0o666, 0o700):
        os.chmod(root / name, mode); refused(authority); os.chmod(root / name, 0o600)
    saved = root / (name + '.saved'); (root / name).rename(saved)
    (root / name).symlink_to(saved); refused(authority); (root / name).unlink()
    os.link(saved, root / name); refused(authority); (root / name).unlink()
    saved.rename(root / name)
link = root / 'directory-link'; link.symlink_to(root, target_is_directory=True)
refused(lambda: m.Authority(str(link), expected_uid=os.getuid()))
# A symlink in an ancestor component is equally forbidden.
refused(lambda: m.Authority(str(link / 'child'), expected_uid=os.getuid()))
`));

test('crash before atomic replace leaves one bounded pending file and closes admission', () => fixture(String.raw`
with authority() as a:
    r = reserve(a); a.arm(r)
before = raw()
code = '''
def crash(*args, **kwargs):
    os._exit(73)
m.os.replace = crash
a.consume_launch(a.recover('uid:fixture', 'one'), json.loads(sys.argv[3]))
'''
result(child(code, json.dumps(I)), 73)
assert raw() == before
assert (root / 'ledger.pending').stat().st_size <= m.MAX_LEDGER
refused(authority, 'incomplete-transaction')
assert sorted(os.listdir(root)) == ['ledger.json', 'ledger.lock', 'ledger.pending']
`));

test('failed directory sync after replacement blocks reservation replay and reopened recovery', () => fixture(String.raw`
with authority() as a:
    fsync, replace = m.os.fsync, m.os.replace
    replaced = False
    def rename(*args, **kwargs):
        global replaced
        replace(*args, **kwargs); replaced = True
    def sync(fd):
        if replaced and stat.S_ISDIR(os.fstat(fd).st_mode):
            raise OSError('directory sync unavailable')
        fsync(fd)
    m.os.fsync, m.os.replace = sync, rename
    try:
        refused(lambda: reserve(a), 'directory sync unavailable')
        assert json.loads(raw())['allocations'][0]['requestKey'] == 'one'
        assert not (root / 'ledger.pending').exists()
        refused(lambda: reserve(a), 'directory sync unavailable')
        refused(lambda: a.recover('uid:fixture', 'one'), 'directory sync unavailable')
        refused(authority, 'directory sync unavailable')
    finally:
        m.os.fsync, m.os.replace = fsync, replace
with authority() as a:
    events = []
    def successful_sync(fd):
        fsync(fd); events.append('directory' if stat.S_ISDIR(os.fstat(fd).st_mode) else 'file')
    m.os.fsync = successful_sync
    try:
        assert reserve(a) == a.recover('uid:fixture', 'one')
        assert events == ['file', 'directory', 'file', 'directory']
    finally:
        m.os.fsync = fsync
`));

test('failed lifecycle directory sync never makes arm consume or fence recoverable before a barrier', () => fixture(String.raw`
for transition in ('arm', 'consume', 'fence'):
    write('ledger.json', EMPTY)
    with authority() as a:
        r = reserve(a)
        if transition in ('consume', 'fence'):
            a.arm(r)
        fsync, replace = m.os.fsync, m.os.replace
        replaced = False
        def rename(*args, **kwargs):
            global replaced
            replace(*args, **kwargs); replaced = True
        def sync(fd):
            if replaced and stat.S_ISDIR(os.fstat(fd).st_mode):
                raise OSError('directory sync unavailable')
            fsync(fd)
        m.os.fsync, m.os.replace = sync, rename
        try:
            operation = {'arm': lambda: a.arm(r), 'consume': lambda: a.consume_launch(r, I),
                         'fence': lambda: a.fence(r)}[transition]
            refused(operation, 'directory sync unavailable')
            snapshot = json.loads(raw())['allocations'][0]
            assert (snapshot['fenced'] if transition == 'fence' else snapshot['permit'] ==
                    ('spent' if transition == 'consume' else 'armed'))
            refused(lambda: a.recover('uid:fixture', 'one'), 'directory sync unavailable')
            refused(authority, 'directory sync unavailable')
            refused(operation, 'directory sync unavailable')
        finally:
            m.os.fsync, m.os.replace = fsync, replace
    with authority() as a:
        assert a.recover('uid:fixture', 'one') == snapshot
        if transition in ('consume', 'fence'):
            refused(lambda: a.arm(r))
`));

test('atomic replace and directory fsync precede consumption return', () => fixture(String.raw`
with authority() as a:
    r = reserve(a); a.arm(r)
    events = []
    fsync, replace = m.os.fsync, m.os.replace
    def sync(fd):
        events.append('directory-sync' if stat.S_ISDIR(os.fstat(fd).st_mode) else 'file-sync')
        fsync(fd)
    def rename(*args, **kwargs):
        events.append('replace'); replace(*args, **kwargs)
    m.os.fsync, m.os.replace = sync, rename
    try:
        result = a.consume_launch(r, I)
        events.append('returned')
    finally:
        m.os.fsync, m.os.replace = fsync, replace
    assert events == ['file-sync', 'directory-sync', 'file-sync', 'replace', 'directory-sync', 'returned'], events
    assert json.loads(raw())['allocations'][0]['identity'] == I
    assert result['permit'] == 'spent' and 'runnable' not in result
`));

test('crash after durable directory sync preserves consumption without a response', () => fixture(String.raw`
with authority() as a:
    r = reserve(a); a.arm(r)
code = '''
import stat
fsync, replace = m.os.fsync, m.os.replace
replaced = False
def rename(*args, **kwargs):
    global replaced
    replace(*args, **kwargs); replaced = True
def sync(fd):
    fsync(fd)
    if replaced and stat.S_ISDIR(os.fstat(fd).st_mode):
        os._exit(74)
m.os.fsync, m.os.replace = sync, rename
a.consume_launch(a.recover('uid:fixture', 'one'), json.loads(sys.argv[3]))
'''
result(child(code, json.dumps(I)), 74)
with authority() as a:
    r = a.recover('uid:fixture', 'one')
    assert r['permit'] == 'spent' and r['identity'] == I
    no_effects(lambda: a.arm(r))
    no_effects(lambda: a.consume_launch(r, I))
`));

test('invalid inputs and proof booleans never mutate authority', () => fixture(String.raw`
with authority() as a:
    r = reserve(a); a.arm(r)
    no_effects(lambda: a.consume_launch(r, True), 'invalid-fields')
    no_effects(lambda: a.consume_launch(r, {**I, 'verified': True}), 'invalid-fields')
    no_effects(lambda: a.consume_launch({**r, 'generation': True}, I), 'allocation-not-found')
    no_effects(lambda: reserve(a, 'bad', {'float': float('nan')}))
    no_effects(lambda: reserve(a, 'bad', {1: 'coerced-key'}))
    no_effects(lambda: reserve(a, 'bad', {'body': 'x' * m.MAX_REQUEST}))
    no_effects(lambda: reserve(a, 'bad', now=True))
    assert not hasattr(a, 'release') and not hasattr(a, 'retire') and not hasattr(a, 'delete')
`));
