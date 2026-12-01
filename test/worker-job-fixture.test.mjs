import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('../libexec/worker-job-fixture.py', import.meta.url));
const setup = String.raw`
import atexit, contextlib, copy, importlib.util, json, os, pathlib, shutil, stat, sys, tempfile, threading, time
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('worker_job_fixture', sys.argv[1])
f = importlib.util.module_from_spec(spec)
spec.loader.exec_module(f)
s = f.state
root = pathlib.Path(tempfile.mkdtemp(prefix='worker-job-fixture-', dir=os.path.realpath(tempfile.gettempdir()))).resolve()
atexit.register(shutil.rmtree, root)
os.chmod(root, 0o700)
for name, value in [('ledger.json', {'protocol': s.PROTOCOL, 'sequence': 0, 'allocations': []}), ('ledger.lock', '')]:
    with open(root / name, 'w') as stream:
        os.fchmod(stream.fileno(), 0o600)
        stream.write(json.dumps(value))
        stream.flush()
        os.fsync(stream.fileno())
P = {'name': 'inert-fixture', 'callers': ['uid:fixture'],
     'limits': {'maxAllocations': 8, 'maxLedgerBytes': 65536, 'cpuQuotaPercent': 800,
                'memoryMaxBytes': 8000, 'tasksMax': 80, 'retainedStorageBytes': 80000},
     'reservation': {'cpuQuotaPercent': 100, 'memoryMaxBytes': 1000, 'tasksMax': 10,
                     'retainedStorageBytes': 10000, 'runtimeMaxSeconds': 300}}
def authority():
    return s.Authority(str(root), expected_uid=os.getuid())
def prepare(profile=P):
    with authority() as a:
        record = a.reserve('uid:fixture', 'one', {'inert': True}, profile, int(time.time()))
        return a.arm(record)
def recovered():
    with authority() as a:
        return a.recover('uid:fixture', 'one')
def markers():
    return list(root.glob('fixture-*.json'))
def refused(call, reason=None):
    try:
        call()
    except (s.Refused, OSError, RuntimeError) as error:
        if reason:
            assert reason in str(error), (reason, str(error))
    else:
        raise AssertionError('unexpected fixture acceptance')
class Pin:
    def __init__(self, allocation):
        self.snapshot = {'bootId': '12345678-1234-1234-1234-123456789abc', 'invocationId': '1' * 32,
                         'cgroupPath': '/system.slice/' + f.fixture_unit(allocation),
                         'cgroupDevice': 1, 'cgroupInode': 2}
        self.actual_limits = copy.deepcopy(P['reservation'])
        self.calls = 0
    def verify_current(self):
        self.calls += 1
@contextlib.contextmanager
def probe(allocation, limits, deadline):
    assert limits == {key: P['reservation'][key] for key in ('cpuQuotaPercent', 'memoryMaxBytes', 'tasksMax', 'runtimeMaxSeconds')}
    assert deadline == json.loads((root / 'ledger.json').read_bytes())['allocations'][0]['deadline']
    yield Pin(allocation)
def execute(probe_fn=probe):
    return f.execute_fixture(str(root), 'uid:fixture', 'one', expected_uid=os.getuid(), pin_current_service=probe_fn)
`;

function fixture(body) {
  const result = spawnSync('python3', ['-I', '-c', setup + '\n' + body, helper], {
    encoding: 'utf8', timeout: 20_000, maxBuffer: 1024 * 1024,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

test('one durable spent permit creates one fixed bounded 0600 marker and cannot replay', () => fixture(String.raw`
r = prepare()
result = execute()
assert result == {'allocationId': r['allocationId'], 'generation': r['generation'], 'marker': f.marker_basename(r['allocationId'])}
path, = markers()
raw = path.read_bytes()
assert len(raw) <= f.MAX_MARKER and stat.S_IMODE(path.stat().st_mode) == 0o600
marker = json.loads(raw)
assert marker['identity'] == recovered()['identity']
assert marker['unit'] == f.fixture_unit(r['allocationId']) and marker['generation'] == r['generation']
assert recovered()['permit'] == 'spent'
refused(execute, 'permission-not-consumable')
assert path.read_bytes() == raw and len(markers()) == 1
`));

test('wrong unit, malformed identity and failed current kernel proof cannot consume or mark', () => fixture(String.raw`
r = prepare()
for change in ['unit', 'boot', 'proof']:
    @contextlib.contextmanager
    def wrong(allocation, limits, deadline):
        pin = Pin(allocation)
        if change == 'unit':
            pin.snapshot['cgroupPath'] = '/user.slice/orq-worker-fixture-' + allocation + '.service'
        elif change == 'boot':
            pin.snapshot['bootId'] = 'invalid'
        else:
            def fail(): raise RuntimeError('kernel-proof-unknown')
            pin.verify_current = fail
        yield pin
    refused(lambda: execute(wrong))
    assert recovered()['permit'] == 'armed' and not markers()
`));

test('wrong profile and missing state never mark or recreate the ledger', () => fixture(String.raw`
p = copy.deepcopy(P); p['name'] = 'production'
r = prepare(p)
refused(execute, 'fixture-profile-required')
assert recovered()['permit'] == 'armed' and not markers()
with authority() as a:
    a.fence(r)
refused(execute)
(root / 'ledger.json').unlink()
refused(execute)
assert not markers() and not (root / 'ledger.json').exists()
`));

test('missing authority directory is never created', () => fixture(String.raw`
missing = root / 'missing'
refused(lambda: f.execute_fixture(str(missing), 'uid:fixture', 'one', expected_uid=os.getuid(), pin_current_service=probe))
assert not missing.exists() and not markers()
`));

test('deadline and fenced or unarmed permits refuse before probing', () => fixture(String.raw`
def unexpected(*args): raise AssertionError('kernel probe must not run')
with authority() as a:
    r = a.reserve('uid:fixture', 'one', {}, P, int(time.time()))
refused(lambda: execute(unexpected), 'permission-not-consumable')
with authority() as a: a.arm(r)
original_time = time.time
time.time = lambda: r['deadline']
refused(lambda: execute(unexpected), 'deadline-expired')
time.time = original_time
with authority() as a: a.fence(r)
refused(lambda: execute(unexpected), 'permission-not-consumable')
assert not markers()
`));

test('consume response loss remains durably spent without a marker or relaunch', () => fixture(String.raw`
r = prepare()
consume = s.Authority.consume_launch
def lost(self, *args):
    consume(self, *args)
    raise RuntimeError('consume-response-crash')
s.Authority.consume_launch = lost
refused(execute, 'consume-response-crash')
s.Authority.consume_launch = consume
assert recovered()['permit'] == 'spent' and not markers()
refused(execute, 'permission-not-consumable')
assert not markers()
`));

test('kernel proof loss after consumption leaves spent state and no marker', () => fixture(String.raw`
r = prepare()
@contextlib.contextmanager
def changing(allocation, limits, deadline):
    pin = Pin(allocation)
    def verify():
        pin.calls += 1
        if pin.calls == 2:
            assert json.loads((root / 'ledger.json').read_bytes())['allocations'][0]['permit'] == 'spent'
            raise RuntimeError('kernel-identity-changed')
    pin.verify_current = verify
    yield pin
refused(lambda: execute(changing), 'kernel-identity-changed')
assert recovered()['permit'] == 'spent' and not markers()
refused(execute, 'permission-not-consumable')
`));

test('deadline expiring during the second proof leaves spent state without a marker', () => fixture(String.raw`
r = prepare()
original_time = time.time
@contextlib.contextmanager
def expiring(allocation, limits, deadline):
    pin = Pin(allocation)
    def verify():
        pin.calls += 1
        if pin.calls == 2: time.time = lambda: deadline
    pin.verify_current = verify
    yield pin
refused(lambda: execute(expiring), 'deadline-expired')
time.time = original_time
assert recovered()['permit'] == 'spent' and not markers()
refused(execute, 'permission-not-consumable')
`));

test('failed marker fsync returns no success and cannot create another marker', () => fixture(String.raw`
r = prepare()
real_fsync = os.fsync
def fail_marker(fd):
    path = root / f.marker_basename(r['allocationId'])
    if path.exists() and os.fstat(fd).st_ino == path.stat().st_ino:
        raise OSError('marker-sync-failed')
    return real_fsync(fd)
os.fsync = fail_marker
refused(execute, 'marker-sync-failed')
os.fsync = real_fsync
assert recovered()['permit'] == 'spent' and len(markers()) == 1
before = markers()[0].read_bytes()
refused(execute, 'permission-not-consumable')
assert len(markers()) == 1 and markers()[0].read_bytes() == before
`));

test('fence waits for consumption and marker fsync on the same lifecycle lock', () => fixture(String.raw`
r = prepare()
fencer = authority()
attempted, done = threading.Event(), threading.Event()
errors = []
def fence():
    attempted.set()
    try: fencer.fence(r)
    except BaseException as error: errors.append(error)
    finally: done.set()
t = threading.Thread(target=fence)
@contextlib.contextmanager
def racing(allocation, limits, deadline):
    pin = Pin(allocation)
    def verify():
        pin.calls += 1
        if pin.calls == 1:
            t.start()
            assert attempted.wait(2)
        assert not done.wait(0.05), 'fence escaped lifecycle lock'
        if pin.calls == 2: assert json.loads((root / 'ledger.json').read_bytes())['allocations'][0]['permit'] == 'spent'
    pin.verify_current = verify
    yield pin
real_fsync = os.fsync
marker_syncs = []
def sync(fd):
    if markers() and os.fstat(fd).st_ino == markers()[0].stat().st_ino:
        assert not done.is_set()
        assert json.loads((root / 'ledger.json').read_bytes())['allocations'][0]['permit'] == 'spent'
        marker_syncs.append(fd)
    return real_fsync(fd)
os.fsync = sync
execute(racing)
os.fsync = real_fsync
t.join(3)
assert done.is_set() and not errors and len(marker_syncs) == 1
fencer.close()
assert recovered()['fenced'] and len(markers()) == 1
refused(execute)
assert len(markers()) == 1
`));

test('exclusive marker rejects a planted symlink and never writes outside authority', () => fixture(String.raw`
r = prepare()
target = root / 'untouched'
target.write_text('unchanged')
(root / f.marker_basename(r['allocationId'])).symlink_to(target)
refused(execute)
assert target.read_text() == 'unchanged' and recovered()['permit'] == 'spent'
`));

test('default probe loads the actual sibling kernel module and never substitutes proof', () => fixture(String.raw`
r = prepare()
load = f._module
def missing(name):
    assert name == 'worker-job-kernel'
    raise FileNotFoundError('kernel-module-unavailable')
f._module = missing
refused(lambda: f.execute_fixture(str(root), 'uid:fixture', 'one', expected_uid=os.getuid()), 'kernel-module-unavailable')
assert recovered()['permit'] == 'armed' and not markers()
f._module = load
`));
