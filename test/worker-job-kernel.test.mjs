import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('../libexec/worker-job-kernel.py', import.meta.url));
const setup = String.raw`
import copy, importlib.util, math, os, stat, sys, types
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('worker_job_kernel', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
A = '7c95ad1038b14dd7b4ec58a2f0b19f63'
UNIT = 'orq-worker-fixture-' + A + '.service'
PATH = '/system.slice/' + UNIT
BOOT = '8db1e63d-1f7d-42db-a59a-6eb356854c8b'
INVOCATION = '496afb78952c43e7b1ad4fc6fa90d218'
LIMITS = {'cpuQuotaPercent': 125, 'memoryMaxBytes': 268435456,
          'tasksMax': 64, 'runtimeMaxSeconds': 120}
NOW = 1796126400
DEADLINE = NOW + 100
class FakeIO:
    # Inject kernel/manager/FD metadata as raw observations. No systemctl, native
    # service, cgroup mount, payload or privileged effect is executed by tests.
    def __init__(self):
        self.properties = dict(zip(m.SHOW_FIELDS, [
            UNIT, INVOCATION, PATH, 'active', 'running',
            '268435456', '0', '64', '1.250s', '100ms', '1min 30s',
            'control-group', '9', 'yes', 'cgroup', 'no']))
        self.files = {'cpu.max': '125000 100000', 'memory.max': '268435456',
                      'memory.swap.max': '0', 'pids.max': '64',
                      'cgroup.events': 'populated 1\nfrozen 0'}
        self.kernel_files = {'/proc/sys/kernel/random/boot_id': BOOT,
                             '/proc/self/cgroup': '0::' + PATH,
                             '/proc/self/mountinfo':
                             '29 23 0:26 / /sys/fs/cgroup rw,nosuid,nodev,noexec,relatime - cgroup2 cgroup rw'}
        self.nodes = {}
        parts = ['/', '/sys', '/sys/fs', '/sys/fs/cgroup',
                 '/sys/fs/cgroup/system.slice', '/sys/fs/cgroup' + PATH]
        for index, path in enumerate(parts):
            self.nodes[path] = types.SimpleNamespace(st_mode=stat.S_IFDIR | 0o755,
                st_uid=0, st_dev=26 if index >= 3 else 1, st_ino=31001 + index)
        self.handles = {}; self.next_fd = 10; self.closed = []
        self.shows = 0; self.on_show = None; self.raw_show = None
        self.wall = NOW; self.mono = 5120.; self.fs_type = m.CGROUP2_SUPER_MAGIC
    def open_dir(self, name, parent=None):
        path = name if parent is None else self.handles[parent][0].rstrip('/') + '/' + name
        node = self.nodes[path]
        self.next_fd += 1; self.handles[self.next_fd] = (path, node)
        return self.next_fd
    def close(self, fd):
        assert fd in self.handles, 'double close'
        self.closed.append(fd); del self.handles[fd]
    def metadata(self, fd):
        return self.handles[fd][1]
    def child_metadata(self, parent, name):
        return self.nodes[self.handles[parent][0].rstrip('/') + '/' + name]
    def filesystem(self, fd):
        return self.fs_type
    def read_at(self, fd, name, maximum):
        assert self.handles[fd][0] == '/sys/fs/cgroup' + PATH
        value = self.files[name]
        assert maximum == 4096
        if len(value.encode()) > maximum:
            raise m.KernelError('kernel read too large')
        return value
    def kernel(self, path, maximum=4096):
        value = self.kernel_files[path]
        assert len(value.encode()) <= maximum
        return value
    def clock(self):
        return self.wall, self.mono
    def show(self, unit):
        assert unit == UNIT
        self.shows += 1
        if self.on_show:
            self.on_show(self.shows)
        return self.raw_show if self.raw_show is not None else '\n'.join(k + '=' + v for k, v in self.properties.items()) + '\n'
def pin(io, limits=None, deadline=DEADLINE, allocation=A):
    return m.pin_current_service(allocation, LIMITS if limits is None else limits, deadline, io=io)
def refused(fn, reason=None):
    try:
        fn()
    except m.KernelError as e:
        if reason:
            assert reason in str(e), (reason, str(e))
    else:
        raise AssertionError('observation unexpectedly accepted')
def enter(io, **kwargs):
    with pin(io, **kwargs):
        pass
def reject_io(io, reason=None):
    refused(lambda: enter(io), reason)
    assert not io.handles, 'leaked pinned descriptors'
`;

function fixture(body) {
  const result = spawnSync('python3', ['-I', '-c', setup + '\n' + body, helper], {
    encoding: 'utf8', timeout: 15_000, maxBuffer: 1024 * 1024,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

test('accepts a native-sized service mount table and refuses tables beyond its separate bound', () => fixture(String.raw`
class ServiceMountIO(FakeIO):
    def kernel(self, path, maximum=4096):
        if path == '/proc/self/mountinfo':
            self.mount_limit = maximum
            value = self.kernel_files[path]
            if len(value.encode()) > maximum:
                raise m.KernelError('kernel read too large')
            return value
        return super().kernel(path, maximum)
io = ServiceMountIO()
ordinary = '41 23 0:24 / /fixture-readonly rw,nosuid,nodev - tmpfs tmpfs rw\\n'.replace('\\n','\n')
io.kernel_files['/proc/self/mountinfo'] += '\n' + ordinary * 4000
assert 100000 < len(io.kernel_files['/proc/self/mountinfo']) < 1048576
with pin(io) as p:
    assert p.snapshot['cgroupPath'] == PATH
    p.verify_current()
assert io.mount_limit == 1048576 and not io.handles
io = ServiceMountIO()
io.kernel_files['/proc/self/mountinfo'] += '\n' + ordinary * 20000
assert len(io.kernel_files['/proc/self/mountinfo']) > 1048576
reject_io(io, 'kernel read too large')
assert io.mount_limit == 1048576
`));

test('pins exact system-service identity and rechecks copied observations', () => fixture(String.raw`
io = FakeIO()
with pin(io) as p:
    expected = {'bootId': BOOT, 'invocationId': INVOCATION, 'cgroupPath': PATH,
                'cgroupDevice': 26, 'cgroupInode': 31006}
    assert p.snapshot == expected
    assert p.verify_current() == expected
    assert p.actual_limits == {'cpuQuotaPercent': 125, 'memoryMaxBytes': 268435456,
        'tasksMax': 64, 'runtimeMaxSeconds': 90.0, 'memorySwapMaxBytes': 0,
        'cpuQuotaPeriodUSec': 100000, 'cpuMaxQuotaUSec': 125000}
    snapshot = p.snapshot; snapshot['bootId'] = 'forged'
    limits = p.actual_limits; limits['memoryMaxBytes'] = 1
    assert p.snapshot == expected and p.actual_limits['memoryMaxBytes'] == 268435456
assert not io.handles and len(io.closed) == 6
refused(p.verify_current, 'pin unavailable')
refused(lambda: p.snapshot, 'pin unavailable')
`));

test('rejects every wrong manager limit and unsafe lifecycle setting', () => fixture(String.raw`
for key, values in {
    'MemoryMax': ['infinity', '268435457', '0'], 'MemorySwapMax': ['1', 'infinity'],
    'TasksMax': ['65', 'infinity'], 'CPUQuotaPerSecUSec': ['infinity', '1.251s'],
    'CPUQuotaPeriodUSec': ['1ms', '1s', 'infinity'], 'RuntimeMaxUSec': ['infinity', '0', '2min 1s'],
    'KillMode': ['process', 'mixed'], 'KillSignal': ['15', 'SIGKILL'],
    'SendSIGKILL': ['no'], 'ExitType': ['main'], 'Restart': ['always'],
    'ActiveState': ['activating', 'inactive', 'failed'], 'SubState': ['start', 'dead'],
    'InvocationID': ['0' * 32, 'garbage'], 'ControlGroup': ['/user.slice' + PATH, PATH + '/child'],
    'Id': ['some-other.service']}.items():
    for value in values:
        io = FakeIO(); io.properties[key] = value
        reject_io(io)
`));

test('kernel effective limits independently reject manager-friendly mismatches and infinity', () => fixture(String.raw`
for name, values in {'cpu.max': ['max 100000', '125001 100000', '125000 100001', '125000', '125000 100000 junk'],
    'memory.max': ['max', '268435457', '0'], 'memory.swap.max': ['max', '1'],
    'pids.max': ['max', '65', '0'], 'cgroup.events': ['populated 0\nfrozen 0',
    'populated 1', 'populated 1\nfrozen 1', 'populated 1\nfrozen 0\nfuture 0',
    'populated 1\npopulated 1\nfrozen 0', 'populated yes\nfrozen 0']}.items():
    for value in values:
        io = FakeIO(); io.files[name] = value
        reject_io(io)
for name in ['cpu.max', 'memory.max', 'memory.swap.max', 'pids.max', 'cgroup.events']:
    io = FakeIO(); del io.files[name]; reject_io(io, 'kernel observation failed')
`));

test('requires root-only protected ancestry on the actual cgroup2 mount', () => fixture(String.raw`
for path in FakeIO().nodes:
    for mode in ['uid', 'write', 'symlink']:
        io = FakeIO(); node = io.nodes[path]
        if mode == 'uid': node.st_uid = 1000
        if mode == 'write': node.st_mode |= 0o020
        if mode == 'symlink': node.st_mode = stat.S_IFLNK | 0o777
        reject_io(io, 'untrusted root ancestry')
io = FakeIO(); io.fs_type = 0x01021994; reject_io(io, 'not cgroup v2')
io = FakeIO(); io.nodes['/sys/fs/cgroup' + PATH].st_dev += 1
reject_io(io, 'cgroup device changed')
for root in ['subtree', 'othermount', 'duplicate', 'missing']:
    io = FakeIO()
    value = io.kernel_files['/proc/self/mountinfo']
    if root == 'subtree': value = value.replace('0:26 / ', '0:26 /delegated ')
    if root == 'othermount': value = value.replace('/sys/fs/cgroup', '/tmp/cgroup')
    if root == 'duplicate': value += '\n' + value
    if root == 'missing': value = ''
    io.kernel_files['/proc/self/mountinfo'] = value
    reject_io(io, 'unknown cgroup mount root')
`));

test('rejects delegated, parent, child, hidden or multiple current memberships', () => fixture(String.raw`
for membership in ['0::/', '0::/user.slice/user-1000.slice' + PATH,
                   '0::' + PATH + '/child', '0::/system.slice',
                   '0::' + PATH + '\n1:cpu:/other', '']:
    io = FakeIO(); io.kernel_files['/proc/self/cgroup'] = membership
    reject_io(io, 'observer outside exact system service')
`));

test('detects boot and invocation takeover across initial pinning and later verification', () => fixture(String.raw`
for property_name in ['boot', 'invocation']:
    for point in [2, 3, 5]:
        io = FakeIO()
        def takeover(n):
            if n == point:
                if property_name == 'boot':
                    io.kernel_files['/proc/sys/kernel/random/boot_id'] = 'bdd37e89-38fa-403d-87eb-39da78c99756'
                else: io.properties['InvocationID'] = 'bb64f3a1e5864b0ea22c98d0bd156e77'
        io.on_show = takeover
        if point < 5: reject_io(io)
        else:
            with pin(io) as p:
                refused(p.verify_current)
                # Restoring old observations cannot resurrect a failed pin.
                io.kernel_files['/proc/sys/kernel/random/boot_id'] = BOOT
                io.properties['InvocationID'] = INVOCATION
                refused(p.verify_current, 'pin unavailable')
`));

test('detects replacement of each pinned ancestor and exact leaf after entry', () => fixture(String.raw`
for path in FakeIO().nodes:
    io = FakeIO()
    with pin(io) as p:
        replacement = copy.copy(io.nodes[path]); replacement.st_ino += 100
        io.nodes[path] = replacement
        # / itself has no parent link; a root fd cannot be replaced by name.
        if path == '/':
            io.handles[min(io.handles)] = (path, replacement)
        refused(p.verify_current)
    assert not io.handles
io = FakeIO()
def replace_during_pin(n):
    if n == 2:
        node = copy.copy(io.nodes['/sys/fs/cgroup' + PATH]); node.st_ino += 1
        io.nodes['/sys/fs/cgroup' + PATH] = node
io.on_show = replace_during_pin
reject_io(io, 'cgroup ancestry replaced')
`));

test('missing and deleted pinned objects stay unknown and a new pin cannot reuse the old handle', () => fixture(String.raw`
io = FakeIO()
with pin(io) as p:
    old = io.nodes.pop('/sys/fs/cgroup' + PATH)
    refused(p.verify_current, 'kernel observation failed')
    io.nodes['/sys/fs/cgroup' + PATH] = old
    refused(p.verify_current, 'pin unavailable')
assert not io.handles
with pin(io) as fresh:
    assert fresh.snapshot['invocationId'] == INVOCATION
refused(p.verify_current, 'pin unavailable')
for path in list(FakeIO().nodes)[1:]:
    io = FakeIO(); del io.nodes[path]; reject_io(io, 'kernel observation failed')
`));

test('independent finite manager runtime must fit the persisted absolute deadline', () => fixture(String.raw`
io = FakeIO(); io.properties['RuntimeMaxUSec'] = '2min'
reject_io(io, 'manager runtime exceeds absolute deadline')
io = FakeIO(); refused(lambda: enter(io, deadline=NOW), 'allocation deadline expired')
io = FakeIO()
with pin(io) as p:
    io.wall += 11; io.mono += 11
    refused(p.verify_current, 'manager runtime exceeds absolute deadline')
io = FakeIO(); io.properties['RuntimeMaxUSec'] = '90.000001s'
refused(lambda: enter(io, deadline=NOW + 90), 'manager runtime exceeds absolute deadline')
io = FakeIO(); io.properties['RuntimeMaxUSec'] = '90s'
with pin(io, deadline=NOW + 90) as p:
    assert p.actual_limits['runtimeMaxSeconds'] == 90
`));

test('unknown clocks, observable clock jumps and observation overruns fail closed', () => fixture(String.raw`
for wall, mono in [(float('nan'), 5120), (NOW, float('inf')), (0, 5120), (NOW, -1)]:
    io = FakeIO(); io.wall = wall; io.mono = mono; reject_io(io, 'unknown clock')
for wall_step, mono_step in [(-1, 0), (0, -1), (2, 0), (0, 2), (3, 3)]:
    io = FakeIO()
    def jump(n):
        if n == 2:
            io.wall += wall_step; io.mono += mono_step
    io.on_show = jump; reject_io(io)
`));

test('manager properties are complete, unique, bounded and recognized', () => fixture(String.raw`
base = FakeIO().show(UNIT)
for raw in [base + 'FutureProperty=yes\n', base + 'Id=' + UNIT + '\n',
            base.replace('Restart=no\n', ''), base + '\n', 'x' * 16385]:
    io = FakeIO(); io.raw_show = raw; reject_io(io)
for value in ['infinity', 'NaN', '1e6us', '-1s', '90', '90s ', '0us', '90s garbage']:
    io = FakeIO(); io.properties['RuntimeMaxUSec'] = value; reject_io(io)
io = FakeIO(); io.files['cgroup.events'] = 'x' * 4097
reject_io(io, 'kernel read too large')
`));

test('rejects caller-selected service paths and malformed policy before observations', () => fixture(String.raw`
for allocation in ['../other', UNIT, A.upper(), A + '/child', True]:
    io = FakeIO(); refused(lambda: enter(io, allocation=allocation), 'invalid allocation id')
    assert not io.handles and io.shows == 0
for key in LIMITS:
    for value in [True, 0, -1, float('inf'), '125', 2**53]:
        io = FakeIO(); limits = dict(LIMITS); limits[key] = value
        refused(lambda: enter(io, limits=limits), 'invalid limits')
        assert not io.handles and io.shows == 0
io = FakeIO(); limits = dict(LIMITS); limits['unit'] = 'arbitrary.service'
refused(lambda: enter(io, limits=limits), 'invalid limits')
for deadline in [True, 0, NOW + 0.5, float('nan')]:
    refused(lambda: enter(FakeIO(), deadline=deadline), 'invalid deadline')
`));

test('fixed system manager command has a clean environment and bounded output without execution', () => fixture(String.raw`
import tempfile
calls = []
class Process:
    def __init__(self, output, status=0):
        self.stdout = tempfile.TemporaryFile()
        self.stdout.write(output); self.stdout.seek(0)
        self.status = status; self.killed = False; self.waits = 0
    def __enter__(self): return self
    def __exit__(self, *args): self.stdout.close()
    def wait(self, timeout=None): self.waits += 1; return self.status
    def kill(self): self.killed = True

def system_io():
    io = FakeIO()
    for index, path in enumerate(['/usr', '/usr/bin']):
        io.nodes[path] = types.SimpleNamespace(st_mode=stat.S_IFDIR | 0o755,
            st_uid=0, st_dev=1, st_ino=42000 + index)
    io.nodes['/usr/bin/systemctl'] = types.SimpleNamespace(st_mode=stat.S_IFREG | 0o755,
            st_uid=0, st_dev=1, st_ino=42002)
    return io

def observe(output, status=0, timeout=False):
    io = system_io(); process = Process(output, status)
    def popen(command, **kwargs):
        calls.append((command, kwargs))
        return process
    original_popen = m.subprocess.Popen
    original_select = m.select.select
    m.subprocess.Popen = popen
    if timeout: m.select.select = lambda *args: ([], [], [])
    try:
        return io, process, m._NativeIO.show(io, UNIT)
    finally:
        m.subprocess.Popen = original_popen
        m.select.select = original_select
        assert not io.handles

io, process, output = observe(FakeIO().show(UNIT).encode())
assert m._properties(output)['Id'] == UNIT
command, kwargs = calls[-1]
assert command == ['/usr/bin/systemctl', '--system', '--no-pager', 'show',
    '--property=' + ','.join(m.SHOW_FIELDS), '--', UNIT]
assert '--user' not in command and kwargs['close_fds'] is True
assert kwargs['stdin'] == m.subprocess.DEVNULL and kwargs['stderr'] == m.subprocess.STDOUT
assert kwargs['env'] == {'PATH': '/usr/bin:/bin', 'LANG': 'C', 'LC_ALL': 'C',
    'SYSTEMD_COLORS': '0', 'SYSTEMD_PAGER': ''}
assert process.waits == 1 and process.killed is False
refused(lambda: observe(b'x' * 16385), 'manager output too large')
refused(lambda: observe(b'', status=1), 'manager observation failed')
refused(lambda: observe(b'', timeout=True), 'manager observation timed out')
# Root-controlled executable metadata is checked before subprocess construction.
io = system_io(); io.nodes['/usr/bin/systemctl'].st_uid = 1000
before = len(calls)
refused(lambda: m._NativeIO.show(io, UNIT), 'untrusted root ancestry or file')
assert len(calls) == before and not io.handles
`));

test('a failed manager observation poisons a live pin and payload errors retain their original type', () => fixture(String.raw`
io = FakeIO()
with pin(io) as p:
    def broken(n): raise TimeoutError('injected fixed manager timeout')
    io.on_show = broken
    refused(p.verify_current, 'kernel observation failed')
    io.on_show = None
    refused(p.verify_current, 'pin unavailable')
assert not io.handles
io = FakeIO()
try:
    with pin(io):
        raise LookupError('trusted caller failure')
except LookupError as error:
    assert str(error) == 'trusted caller failure'
else: raise AssertionError('context swallowed caller error')
assert not io.handles
`));

test('final recheck catches membership, mount and effective limits changing during manager reread', () => fixture(String.raw`
for change in ['membership', 'mount', 'cpu', 'memory', 'swap', 'pids', 'events']:
    io = FakeIO()
    with pin(io) as p:
        def mutate(n):
            if n == 6:
                if change == 'membership': io.kernel_files['/proc/self/cgroup'] = '0::/user.slice'
                if change == 'mount': io.kernel_files['/proc/self/mountinfo'] = ''
                if change == 'cpu': io.files['cpu.max'] = 'max 100000'
                if change == 'memory': io.files['memory.max'] = 'max'
                if change == 'swap': io.files['memory.swap.max'] = 'max'
                if change == 'pids': io.files['pids.max'] = 'max'
                if change == 'events': io.files['cgroup.events'] = 'populated 0\nfrozen 0'
        io.on_show = mutate
        refused(p.verify_current)
    assert not io.handles
for value in ['90.000000000000000000000000001s', '0.1us', '999999999999999999999999999999999999s']:
    io = FakeIO(); io.properties['RuntimeMaxUSec'] = value; reject_io(io)
`));
