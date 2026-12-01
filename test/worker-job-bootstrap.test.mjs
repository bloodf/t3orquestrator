import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('../libexec/worker-job-bootstrap.py', import.meta.url));
const setup = String.raw`
import atexit, contextlib, copy, importlib.util, json, os, pathlib, shutil, subprocess, sys, tempfile, threading, time
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('bootstrap', sys.argv[1])
b = importlib.util.module_from_spec(spec); spec.loader.exec_module(b)
s = b.state
root = pathlib.Path(tempfile.mkdtemp(prefix='worker-job-bootstrap-', dir=os.path.realpath(tempfile.gettempdir()))).resolve()
atexit.register(shutil.rmtree, root)
os.chmod(root, 0o700)
for name, value in [('ledger.json', {'protocol': s.PROTOCOL, 'sequence': 0, 'allocations': []}), ('ledger.lock', '')]:
    with open(root / name, 'w') as stream:
        os.fchmod(stream.fileno(), 0o600); stream.write(json.dumps(value)); stream.flush(); os.fsync(stream.fileno())
P = {'name': 'inert-fixture', 'callers': ['uid:fixture'],
     'limits': {'maxAllocations': 8, 'maxLedgerBytes': 65536, 'cpuQuotaPercent': 800,
                'memoryMaxBytes': 8000, 'tasksMax': 80, 'retainedStorageBytes': 80000},
     'reservation': {'cpuQuotaPercent': 100, 'memoryMaxBytes': 1000, 'tasksMax': 10,
                     'retainedStorageBytes': 10000, 'runtimeMaxSeconds': 300}}
def authority(): return s.Authority(str(root), expected_uid=os.getuid())
def prepare():
    with authority() as a:
        return a.arm(a.reserve('uid:fixture', 'one', {'inert': True}, P, int(time.time())))
def recovered():
    with authority() as a: return a.recover('uid:fixture', 'one')
def refused(fn, reason=None):
    try: fn()
    except (s.Refused, RuntimeError, OSError) as error:
        if reason: assert reason in str(error), (reason, str(error))
    else: raise AssertionError('unexpected acceptance')
class Pin:
    def __init__(self, allocation):
        self.snapshot = {'bootId': '12345678-1234-1234-1234-123456789abc', 'invocationId': '1' * 32,
            'cgroupPath': '/system.slice/orq-worker-fixture-' + allocation + '.service',
            'cgroupDevice': 1, 'cgroupInode': 2}
        self.calls = 0
    def verify_current(self):
        self.calls += 1
        if on_verify: on_verify(self)
on_verify = None
@contextlib.contextmanager
def probe(allocation, limits, deadline):
    assert limits == {k: P['reservation'][k] for k in ('cpuQuotaPercent','memoryMaxBytes','tasksMax','runtimeMaxSeconds')}
    yield Pin(allocation)
class Proc:
    def __init__(self): self.pid = None; self.change = None; self.reads = 0
    def snapshot(self, pid):
        self.reads += 1
        parent = pid == os.getpid()
        snap = {'pid': pid, 'ppid': os.getppid() if parent else os.getpid(),
                'startTicks': 100 if parent else 200, 'uids': (0,0,0,0),
                'nspids': (pid,) if parent else (pid,1),
                'namespace': (1,10) if parent else (1,20),
                'cgroup': '0::/system.slice/orq-worker-fixture-' + record['allocationId'] + '.service'}
        if self.change: self.change(snap, parent, self.reads)
        return snap
    def children(self, pid): return ()
CHILD = r'''
import importlib.util, os, pathlib, subprocess, sys, time
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('bootstrap', sys.argv[1])
b = importlib.util.module_from_spec(spec); spec.loader.exec_module(b)
r, g = int(sys.argv[2]), int(sys.argv[3]); mode = sys.argv[4]; target = pathlib.Path(sys.argv[5])
try:
    if mode == 'normal':
        b.namespace_helper(r, g, timeout=2, _check_identity=lambda: None)
        for fd in (r,g):
            try: os.fstat(fd)
            except OSError: pass
            else: raise AssertionError('helper leaked control fd')
        # Caller-side stand-in for its existing close_fds payload flow.
        subprocess.run([sys.executable, '-I', '-c', 'import os,sys; assert all(not os.path.exists("/proc/self/fd/"+x) for x in sys.argv[1:])', str(r), str(g)], close_fds=True, check=True)
        target.write_text('payload')
    elif mode == 'leak-ready':
        os.write(r, b.READY)
        b._receive(g, b.GO, time.monotonic() + 2)
        target.write_text('payload')
    elif mode == 'silent':
        b._receive(g, b.GO, time.monotonic() + 2)
    else:
        os.write(r, bytes.fromhex(mode)); os.close(r)
        b._receive(g, b.GO, time.monotonic() + 2)
except BaseException:
    target.with_suffix('.refused').write_text('refused')
    sys.exit(3)
'''
children = []
mode = 'normal'
after_spawn = None
proc = Proc()
def spawn(r, g):
    assert not os.get_inheritable(r) and not os.get_inheritable(g)
    p = subprocess.Popen([sys.executable, '-I', '-B', '-c', CHILD, sys.argv[1], str(r), str(g), mode, str(root/'payload')],
                         pass_fds=(r,g), close_fds=True, stdin=subprocess.DEVNULL,
                         stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    children.append(p); proc.pid = p.pid
    if after_spawn: after_spawn(p)
    return p
def release(a=None, timeout=1):
    if a is None:
        with authority() as a: return release(a, timeout)
    return b.release_job(a, 'uid:fixture', 'one', spawn_blocked=spawn,
                         pin_current_service=probe, proc=proc, timeout=timeout)
def finish(expected=3):
    for p in children:
        try: out, err = p.communicate(timeout=3)
        except subprocess.TimeoutExpired:
            p.kill(); out, err = p.communicate(); raise AssertionError('unbounded child wait')
        assert p.returncode == expected, (p.returncode, err)
    children.clear()
`;

function fixture(body) {
  const result = spawnSync('python3', ['-I', '-B', '-c', setup + '\n' + body, helper], {
    encoding: 'utf8', timeout: 20_000, maxBuffer: 1024 * 1024,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

test('durably consumes exact identity before one GO; helper closes control descriptors', () => fixture(String.raw`
record = prepare()
result = release()
finish(0)
assert (root/'payload').read_text() == 'payload'
assert result['release'] == 'sent' and result['childStartTicks'] == 200
assert recovered()['permit'] == 'spent' and recovered()['identity'] == result['identity']
refused(release, 'permission-not-consumable')
with authority() as a: refused(lambda: a.arm(record), 'permission-not-armable')
assert len(list(root.glob('payload'))) == 1
`));

test('READY need not reach EOF when the trusted waiting wrapper retains its child ends', () => fixture(String.raw`
record = prepare(); mode = 'leak-ready'
release(); finish(0)
assert recovered()['permit'] == 'spent' and (root/'payload').exists()
`));

test('malformed, oversized, declared-PID and partial READY cannot release', () => fixture(String.raw`
record = prepare()
for raw in (b'', b'READY', b'READY\nextra', b'READY 123\n', b'X'*10000, b'GO\n'):
    mode = raw.hex()
    refused(release, 'invalid-bootstrap-frame'); finish()
    assert recovered()['permit'] == 'armed' and not (root/'payload').exists()
mode = 'silent'
started = time.monotonic(); refused(lambda: release(timeout=.05), 'bootstrap-timeout'); finish()
assert time.monotonic() - started < 2
`));

test('wrong PID, start time, namespace, UID, cgroup and descendant observations refuse', () => fixture(String.raw`
record = prepare()
changes = [lambda x: x.update(pid=x['pid']+1), lambda x: x.update(startTicks=0),
 lambda x: x.update(namespace=(1,10)), lambda x: x.update(nspids=(x['pid'],2)),
 lambda x: x.update(nspids=(x['pid'],1,1)), lambda x: x.update(uids=(0,0,1000,0)),
 lambda x: x.update(cgroup=x['cgroup']+'/child'), lambda x: x.update(ppid=999999)]
for change in changes:
    proc.change = lambda snap, parent, n: None if parent else change(snap)
    refused(release); finish()
    assert recovered()['permit'] == 'armed' and not (root/'payload').exists()
proc.change = lambda snap, parent, n: snap.update(startTicks=n) if not parent else None
refused(release, 'wrapper-identity-changed'); finish()
proc.change = None
proc.children = lambda pid: (pid,)
refused(release, 'invalid-bootstrap-descendants'); finish()
`));

test('fence racing READY wins before durable consume', () => fixture(String.raw`
record = prepare()
def fence(p):
    with authority() as a: a.fence(record)
after_spawn = fence
refused(release, 'bootstrap-request-changed'); finish()
assert recovered()['fenced'] and recovered()['permit'] == 'armed'
assert not (root/'payload').exists()
refused(release, 'permission-not-consumable')
`));

test('fence cannot interleave between consume and GO; fence after GO prevents restart', () => fixture(String.raw`
record = prepare(); entered = threading.Event(); fenced = threading.Event()
def contender():
    entered.set()
    with authority() as other: other.fence(record)
    fenced.set()
with authority() as a:
    consume = a.consume_launch
    def wrapped(*args):
        result = consume(*args)
        thread = threading.Thread(target=contender); threads.append(thread); thread.start()
        assert entered.wait(1) and not fenced.wait(.05)
        return result
    threads = []; a.consume_launch = wrapped
    release(a)
    for t in threads: t.join(2); assert not t.is_alive()
finish(0)
assert fenced.is_set() and recovered()['fenced'] and recovered()['permit'] == 'spent'
refused(release, 'permission-not-consumable')
`));

test('lost consume response retains spent allocation without GO', () => fixture(String.raw`
record = prepare()
with authority() as a:
    consume = a.consume_launch
    def lost(*args):
        consume(*args); raise RuntimeError('lost-consume-response')
    a.consume_launch = lost
    refused(lambda: release(a), 'lost-consume-response'); finish()
assert recovered()['permit'] == 'spent' and not (root/'payload').exists()
refused(release, 'permission-not-consumable')
`));

test('deadline and changed kernel proof refuse before GO, including after consume', () => fixture(String.raw`
record = prepare()
def fail(pin):
    if pin.calls == 3: raise RuntimeError('postconsume-unknown')
on_verify = fail
refused(release, 'postconsume-unknown'); finish()
assert recovered()['permit'] == 'spent' and not (root/'payload').exists()
refused(release, 'permission-not-consumable')
`));

test('deadline expiration while blocked and parent identity change keep permit armed', () => fixture(String.raw`
record = prepare()
real_time = b.time.time
b.time.time = lambda: record['deadline'] if children else real_time()
refused(release, 'deadline-expired'); finish()
b.time.time = real_time
proc.change = lambda snap, parent, n: snap.update(startTicks=n) if parent else None
refused(release, 'parent-identity-changed'); finish()
assert recovered()['permit'] == 'armed' and not (root/'payload').exists()
`));

test('accepted GO with lost caller response remains spent and cannot repeat', () => fixture(String.raw`
record = prepare()
def lost():
    release(); raise RuntimeError('lost-release-response')
refused(lost, 'lost-release-response'); finish(0)
assert recovered()['permit'] == 'spent' and (root/'payload').read_text() == 'payload'
refused(release, 'permission-not-consumable')
`));

test('helper rejects EOF, extra GO bytes and retained release writer within its bound', () => fixture(String.raw`
for raw, close_writer in ((b'', True), (b'GO', True), (b'GO\nextra', True), (b'GO\n', False)):
    r, w = os.pipe(); gr, gw = os.pipe()
    os.write(gw, raw)
    if close_writer: os.close(gw)
    start = time.monotonic()
    refused(lambda: b.namespace_helper(w, gr, timeout=.03, _check_identity=lambda: None))
    assert time.monotonic() - start < .5
    assert os.read(r, 100) == b.READY; os.close(r)
    if not close_writer: os.close(gw)
    for fd in (w,gr):
        try: os.fstat(fd)
        except OSError: pass
        else: raise AssertionError('control descriptor leaked')
`));

test('actual keeper process death before and after consume closes exclusive writer and refuses child', () => fixture(String.raw`
record = prepare()
for phase in ('before', 'after'):
    keeper = os.fork()
    if keeper == 0:
        # Authority is opened in this process, never reused across fork.
        with authority() as a:
            consume = a.consume_launch
            def crash(*args):
                if phase == 'after': consume(*args)
                os._exit(71)
            a.consume_launch = crash
            release(a)
        os._exit(99)
    pid, status = os.waitpid(keeper, 0)
    assert os.waitstatus_to_exitcode(status) == 71
    end = time.monotonic() + 3
    while not (root/'payload.refused').exists() and time.monotonic() < end: time.sleep(.01)
    assert (root/'payload.refused').read_text() == 'refused'
    (root/'payload.refused').unlink()
    assert not (root/'payload').exists()
    assert recovered()['permit'] == ('armed' if phase == 'before' else 'spent')
refused(release, 'permission-not-consumable')
`));

test('accepts independently observed PID1 beneath a live waiting wrapper', () => fixture(String.raw`
record = prepare()
class Tree(Proc):
    def snapshot(self, pid):
        snap = super().snapshot(pid)
        if pid == self.pid:
            snap.update(nspids=(pid,), namespace=(1,10))
        elif pid != os.getpid():
            snap.update(ppid=self.pid)
        return snap
    def children(self, pid): return (pid+100000,) if pid == self.pid else ()
proc = Tree()
result = release(); finish(0)
assert result['childPid'] == proc.pid+100000 and recovered()['permit'] == 'spent'
`));

test('fixed proc parser bounds raw reads and rejects missing or duplicate namespace metadata', () => fixture(String.raw`
# Raw kernel data is injected; no native namespace or manager is invoked.
from unittest.mock import patch
pid = 321
statline = str(pid) + ' (name with ) parentheses) S 99 ' + ' '.join(['0']*17) + ' 123 0'
values = {'stat': statline, 'status': 'Uid:\t0\t0\t0\t0\nNSpid:\t321\t1',
          'cgroup': '0::/system.slice/fixture.service', 'task/321/children': '322 323'}
proc = object.__new__(b._NativeProc)
proc._read = lambda pid, name, maximum=16384: values[name]
class NS: st_dev = 4; st_ino = 5
with patch.object(b.os, 'stat', return_value=NS()):
    observed = proc.snapshot(pid)
    assert observed['startTicks'] == 123 and observed['ppid'] == 99
    assert observed['nspids'] == (321,1) and observed['namespace'] == (4,5)
    assert proc.children(pid) == (322,323)
    for status in ('Uid: 0 0 0 0', 'Uid: 0 0 0 0\nNSpid: 321 1\nNSpid: 321 1', 'Uid: x\nNSpid: 321 1'):
        values['status'] = status
        refused(lambda: proc.snapshot(pid))
# Verify the native fixed reader itself caps bytes and closes on refusal.
r, w = os.pipe(); os.write(w, b'x'*100); os.close(w)
with patch.object(b.os, 'open', return_value=r):
    refused(lambda: b._NativeProc._read(pid, 'status', 32), 'proc-read-too-large')
try: os.fstat(r)
except OSError: pass
else: raise AssertionError('proc reader leaked descriptor')
refused(lambda: b._NativeProc._read(pid, '../arbitrary'), 'invalid-proc-field')
`));

test('spawn uncertainty, unknown request and preexpired request never create a release', () => fixture(String.raw`
with authority() as a: refused(lambda: release(a), 'request-not-found')
record = prepare()
spawn_blocked = spawn
def failed_spawn(r,g):
    spawn_blocked(r,g)
    raise RuntimeError('spawn-response-lost')
spawn = failed_spawn
refused(release, 'spawn-response-lost'); finish()
assert recovered()['permit'] == 'armed' and not (root/'payload').exists()
spawn = spawn_blocked
real_time = b.time.time; b.time.time = lambda: record['deadline']
refused(release, 'deadline-expired')
b.time.time = real_time
assert not children
`));

test('GO write accepted before its response is lost cannot release a second time', () => fixture(String.raw`
record = prepare(); write = b.os.write
def lose_response(fd, raw):
    count = write(fd, raw)
    if raw == b.GO: raise RuntimeError('accepted-go-response-lost')
    return count
b.os.write = lose_response
refused(release, 'accepted-go-response-lost')
b.os.write = write
finish(0)
assert recovered()['permit'] == 'spent' and (root/'payload').read_text() == 'payload'
refused(release, 'permission-not-consumable')
`));

test('deadline expiring immediately after durable consume leaves spent allocation and no payload', () => fixture(String.raw`
record = prepare(); real_time = b.time.time
with authority() as a:
    consume = a.consume_launch
    def expire(*args):
        result = consume(*args)
        b.time.time = lambda: record['deadline']
        return result
    a.consume_launch = expire
    refused(lambda: release(a), 'deadline-expired')
b.time.time = real_time
finish()
assert recovered()['permit'] == 'spent' and not (root/'payload').exists()
refused(release, 'permission-not-consumable')
`));
