import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('../libexec/worker-job-drain.py', import.meta.url));
const setup = String.raw`
import atexit, copy, importlib.util, json, os, pathlib, shutil, stat, sys, tempfile, time, types
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('worker_job_drain', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
root = pathlib.Path(tempfile.mkdtemp(prefix='worker-job-drain-', dir=os.path.realpath(tempfile.gettempdir()))).resolve()
atexit.register(shutil.rmtree, root)
os.chmod(root, 0o700)
def write(name, value):
    with open(root / name, 'w') as f:
        os.fchmod(f.fileno(), 0o600)
        json.dump(value, f); f.flush(); os.fsync(f.fileno())
write('ledger.json', {'protocol': m.state.PROTOCOL, 'sequence': 0, 'allocations': []})
write('ledger.lock', '')
P = {'name': 'inert-fixture', 'callers': ['uid:fixture', 'uid:other'],
     'limits': {'maxAllocations': 8, 'maxLedgerBytes': 65536, 'cpuQuotaPercent': 800,
                'memoryMaxBytes': 2147483648, 'tasksMax': 512, 'retainedStorageBytes': 80000},
     'reservation': {'cpuQuotaPercent': 125, 'memoryMaxBytes': 268435456, 'tasksMax': 64,
                     'retainedStorageBytes': 10000, 'runtimeMaxSeconds': 120}}
a = m.state.Authority(str(root), expected_uid=os.getuid())
atexit.register(a.close)
NOW = int(time.time())
r = a.reserve('uid:fixture', 'one', {'recipe': 'inert'}, P, NOW)
A = r['allocationId']; UNIT = 'orq-worker-fixture-' + A + '.service'
PATH = '/system.slice/' + UNIT
BOOT = '8db1e63d-1f7d-42db-a59a-6eb356854c8b'
INVOCATION = '496afb78952c43e7b1ad4fc6fa90d218'
I = {'bootId': BOOT, 'invocationId': INVOCATION, 'cgroupPath': PATH,
     'cgroupDevice': 26, 'cgroupInode': 31006}
a.arm(r); r = a.consume_launch(r, I)
class FakeIO:
    # Inject kernel/manager/FD metadata as raw observations. No systemctl, native
    # service, cgroup mount, payload or privileged effect is executed by tests.
    def __init__(self):
        self.properties = dict(zip(m.kernel.SHOW_FIELDS, [
            UNIT, INVOCATION, PATH, 'active', 'running',
            '268435456', '0', '64', '1.250s', '100ms', '1min 30s',
            'control-group', '9', 'yes', 'cgroup', 'no']))
        self.files = {'cpu.max': '125000 100000', 'memory.max': '268435456',
                      'memory.swap.max': '0', 'pids.max': '64',
                      'cgroup.events': 'populated 1\nfrozen 0'}
        self.kernel_files = {'/proc/sys/kernel/random/boot_id': BOOT,
                             '/proc/self/cgroup': '0::/system.slice/observer.service',
                             '/proc/self/mountinfo':
                             '29 23 0:26 / /sys/fs/cgroup rw,nosuid,nodev,noexec,relatime - cgroup2 cgroup rw'}
        self.nodes = {}
        parts = ['/', '/sys', '/sys/fs', '/sys/fs/cgroup',
                 '/sys/fs/cgroup/system.slice', '/sys/fs/cgroup' + PATH]
        for index, path in enumerate(parts):
            self.nodes[path] = types.SimpleNamespace(st_mode=stat.S_IFDIR | 0o755,
                st_uid=0, st_dev=26 if index >= 3 else 1, st_ino=31001 + index)
        self.handles = {}; self.next_fd = 10; self.closed = []
        self.deleted = False; self.shows = 0; self.on_show = None; self.raw_show = None
        self.wall = NOW; self.mono = 5120.; self.fs_type = m.kernel.CGROUP2_SUPER_MAGIC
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
        path = self.handles[parent][0].rstrip('/') + '/' + name
        if path not in self.nodes:
            raise FileNotFoundError(path)
        return self.nodes[path]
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
    def fd_link(self, fd):
        return self.handles[fd][0] + (' (deleted)' if self.deleted else '')

def pin(io, **kwargs):
    return m.pin_service_for_drain(str(root), 'uid:fixture', 'one', expected_uid=os.getuid(), trusted_io=io, **kwargs)
def unknown(p):
    result = p.observe_fenced()
    assert result['state'] == 'unknown', result
    assert result['retainedOwnership'] is True
    return result
def refused(io):
    try:
        with pin(io): pass
    except Exception:
        pass
    else:
        raise AssertionError('untrusted acquisition accepted')
    assert not io.handles

def mutate(change):
    ledger = json.loads((root / 'ledger.json').read_bytes())
    change(ledger['allocations'][0]); write('ledger.json', ledger)
`;

function fixture(body) {
  const result = spawnSync('python3', ['-I', '-c', setup + '\n' + body, helper], {
    encoding: 'utf8', timeout: 15_000, maxBuffer: 1024 * 1024,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

test('requires durable fence and retains every reservation without ledger writes', () => fixture(String.raw`
io = FakeIO()
with pin(io) as p:
    before = (root / 'ledger.json').read_bytes()
    io.files['cgroup.events'] = 'populated 0\nfrozen 0'
    assert unknown(p)['evidence']['reason'] == 'authority not fenced'
    assert (root / 'ledger.json').read_bytes() == before
    a.fence(r)
    before = (root / 'ledger.json').read_bytes()
    result = p.observe_fenced()
    assert result == {'state': 'drained', 'retainedOwnership': True, 'evidence': {
        'retainedOwnership': True, 'proof': 'pinned-cgroup.events', 'identity': I,
        'allocationId': A, 'generation': 1}}
    assert (root / 'ledger.json').read_bytes() == before
    assert len(json.loads(before)['allocations']) == 1
assert not io.handles
`));

test('active populated and terminal manager alone never prove drain', () => fixture(String.raw`
io = FakeIO()
with pin(io) as p:
    a.fence(r)
    assert p.observe_fenced()['state'] == 'populated'
    io.properties.update(ActiveState='inactive', SubState='dead', ControlGroup='')
    assert p.observe_fenced()['state'] == 'populated'
    io.files['cgroup.events'] = 'populated 0\nfrozen 1'
    assert p.observe_fenced()['state'] == 'drained'
assert not io.handles
`));

test('exact pinned cgroup2 kernel dentry deletion proves drain without nlink assumptions', () => fixture(String.raw`
io = FakeIO()
with pin(io) as p:
    a.fence(r)
    io.deleted = True
    del io.nodes['/sys/fs/cgroup' + PATH]
    del io.files['cgroup.events']
    io.properties.update(ActiveState='inactive', SubState='dead', ControlGroup='')
    result = p.observe_fenced()
    assert result['state'] == 'drained', result
    assert result['evidence']['proof'] == 'pinned-cgroup2-dentry-deleted'
assert not io.handles
`));

test('missing or reused path and nlink zero never substitute for exact deleted FD evidence', () => fixture(String.raw`
for case in ('missing', 'reused', 'deleted-reused', 'nlink', 'wrong-link', 'deleted-wrong-link'):
    io = FakeIO()
    with pin(io) as p:
        a.fence(r)
        io.files['cgroup.events'] = 'populated 0\nfrozen 0'
        node = io.nodes['/sys/fs/cgroup' + PATH]
        if case == 'missing': del io.nodes['/sys/fs/cgroup' + PATH]
        if case in ('reused', 'deleted-reused'):
            other = copy.copy(node); other.st_ino += 1
            io.nodes['/sys/fs/cgroup' + PATH] = other
            io.deleted = case == 'deleted-reused'
        if case == 'nlink':
            node.st_nlink = 0
            del io.files['cgroup.events']
        if 'wrong-link' in case:
            io.fd_link = lambda fd: '/unrelated' + (' (deleted)' if case.startswith('deleted') else '')
        unknown(p)
`));

test('boot invocation and manager lifecycle or malformed properties become permanently unknown', () => fixture(String.raw`
for case in ('boot', 'invocation', 'unit', 'path', 'manager-missing', 'manager-malformed', 'lifecycle'):
    io = FakeIO()
    with pin(io) as p:
        a.fence(r)
        io.files['cgroup.events'] = 'populated 0\nfrozen 0'
        if case == 'boot': io.kernel_files['/proc/sys/kernel/random/boot_id'] = BOOT[:-1] + '0'
        if case == 'invocation': io.properties['InvocationID'] = '2' * 32
        if case == 'unit': io.properties['Id'] = 'other.service'
        if case == 'path': io.properties['ControlGroup'] = '/user.slice' + PATH
        if case == 'manager-missing': io.raw_show = ''
        if case == 'manager-malformed': io.raw_show = 'Id=x\nId=y'
        if case == 'lifecycle': io.properties['Restart'] = 'always'
        unknown(p)
        io.kernel_files['/proc/sys/kernel/random/boot_id'] = BOOT
        io.properties.update(InvocationID=INVOCATION, Id=UNIT, ControlGroup=PATH, Restart='no')
        io.raw_show = None
        unknown(p)
`));

test('missing malformed and oversized events retain ownership', () => fixture(String.raw`
for raw in (None, '', 'populated 0', 'populated 0\nfrozen 0\nfuture 0',
            'populated 0\npopulated 0\nfrozen 0', 'populated false\nfrozen 0', 'x' * 4097):
    io = FakeIO()
    with pin(io) as p:
        a.fence(r)
        if raw is None: del io.files['cgroup.events']
        else: io.files['cgroup.events'] = raw
        unknown(p)
`));

test('pin acquisition requires active exact consumed authority identity and outside membership', () => fixture(String.raw`
for case in ('inside', 'child', 'multi', 'inactive', 'empty', 'invocation', 'boot', 'device', 'inode'):
    io = FakeIO()
    if case == 'inside': io.kernel_files['/proc/self/cgroup'] = '0::' + PATH
    if case == 'child': io.kernel_files['/proc/self/cgroup'] = '0::' + PATH + '/child'
    if case == 'multi': io.kernel_files['/proc/self/cgroup'] += '\n1:cpu:/other'
    if case == 'inactive': io.properties.update(ActiveState='inactive', SubState='dead')
    if case == 'empty': io.files['cgroup.events'] = 'populated 0\nfrozen 0'
    if case == 'invocation': io.properties['InvocationID'] = '2' * 32
    if case == 'boot': io.kernel_files['/proc/sys/kernel/random/boot_id'] = BOOT[:-1] + '0'
    if case == 'device': io.nodes['/sys/fs/cgroup' + PATH].st_dev += 1
    if case == 'inode': io.nodes['/sys/fs/cgroup' + PATH].st_ino += 1
    refused(io)
`));

test('unspent and wrong profile or caller cannot establish observer', () => fixture(String.raw`
original = (root / 'ledger.json').read_bytes()
for case in ('unspent', 'profile', 'caller'):
    ledger = json.loads(original)
    record = ledger['allocations'][0]
    if case == 'unspent': record.update(permit='armed', identity=None)
    if case == 'profile': record['profile']['name'] = 'other'
    if case == 'caller': record['callerId'] = 'uid:other'
    write('ledger.json', ledger)
    refused(FakeIO())
`));

test('full request profile key generation identity and deadline remain bound to authority', () => fixture(String.raw`
original = (root / 'ledger.json').read_bytes()
for case in ('request', 'profile', 'key', 'caller', 'generation', 'identity', 'deadline', 'allocation'):
    with open(root / 'ledger.json', 'wb') as f: f.write(original)
    io = FakeIO()
    with pin(io) as p:
        a.fence(r)
        def change(rec):
            if case == 'request':
                rec['request'] = {'recipe': 'changed'}
                rec['requestDigest'] = m.state.digest(rec['request'])
            if case == 'profile': rec['profile']['limits']['maxAllocations'] -= 1
            if case == 'key': rec['requestKey'] = 'other'
            if case == 'caller': rec['callerId'] = 'uid:other'
            if case == 'generation': rec['generation'] += 1
            if case == 'identity': rec['identity']['cgroupInode'] += 1
            if case == 'deadline':
                rec['createdAt'] += 1; rec['deadline'] += 1
            if case == 'allocation': rec['allocationId'] = '3' * 32
        mutate(change)
        io.files['cgroup.events'] = 'populated 0\nfrozen 0'
        unknown(p)
`));

test('authority directory and lock replacement invalidate the retained pin', () => fixture(String.raw`
io = FakeIO()
with pin(io) as p:
    a.fence(r)
    os.rename(root / 'ledger.lock', root / 'old.lock')
    write('ledger.lock', '')
    io.files['cgroup.events'] = 'populated 0\nfrozen 0'
    unknown(p)
io = FakeIO()
with pin(io) as p:
    previous = root.with_name(root.name + '-previous')
    os.rename(root, previous)
    atexit.register(shutil.rmtree, previous)
    os.mkdir(root, 0o700)
    shutil.copyfile(previous / 'ledger.json', root / 'ledger.json')
    os.chmod(root / 'ledger.json', 0o600)
    write('ledger.lock', '')
    unknown(p)
`));

test('closed dropped and forked pins cannot be recovered from snapshots', () => fixture(String.raw`
io = FakeIO(); p = pin(io); a.fence(r)
p.close(); unknown(p); assert not io.handles
io = FakeIO()
with pin(io) as p:
    del io.handles[p._pin._fds[-1]]
    unknown(p)
    # Restore the fake handle only so fixture teardown can close it.
    io.handles[p._pin._fds[-1]] = ('/sys/fs/cgroup' + PATH, io.nodes['/sys/fs/cgroup' + PATH])
io = FakeIO()
with pin(io) as p:
    p._pid += 1
    unknown(p)
io = FakeIO(); io.files['cgroup.events'] = 'populated 0\nfrozen 0'
refused(io)
`));

test('root ancestry filesystem and mount metadata cannot be delegated or forged', () => fixture(String.raw`
for case in ('uid', 'write', 'symlink', 'filesystem', 'mount'):
    io = FakeIO()
    if case == 'uid': io.nodes['/sys/fs/cgroup'].st_uid = 1000
    if case == 'write': io.nodes['/sys/fs/cgroup/system.slice'].st_mode |= 0o020
    if case == 'symlink': io.nodes['/sys/fs/cgroup' + PATH].st_mode = stat.S_IFLNK | 0o777
    if case == 'filesystem': io.fs_type = 0
    if case == 'mount': io.kernel_files['/proc/self/mountinfo'] = io.kernel_files['/proc/self/mountinfo'].replace('0:26 / ', '0:26 /delegated ')
    refused(io)
`));

test('spoofed proof fence and release booleans have no API or authority effects', () => fixture(String.raw`
io = FakeIO()
with pin(io) as p:
    p.fenced = True; p.drained = True; p.release = True
    unknown(p)
    for flags in ({'fenced': True}, {'proof': True}, {'release': True}, {'retire': True}):
        try: p.observe_fenced(**flags)
        except TypeError: pass
        else: raise AssertionError('public proof flags accepted')
    assert not hasattr(m, 'release') and not hasattr(m, 'retire')
    assert not hasattr(p, 'retire') and not hasattr(p, 'release_capacity')
    before = (root / 'ledger.json').read_bytes()
    snapshot = a.recover('uid:fixture', 'one'); snapshot['fenced'] = True
    unknown(p)
    assert (root / 'ledger.json').read_bytes() == before
`));

test('uses the shared mount-table bound while every other kernel read stays bounded', () => fixture(String.raw`
io = FakeIO()
io.kernel_files['/proc/self/mountinfo'] += '\n' + ('1 2 0:1 / /mnt rw - tmpfs tmpfs rw\n' * 6000)
assert len(io.kernel_files['/proc/self/mountinfo']) > 199688
read = io.kernel
observed = []
def bounded(path, maximum=4096):
    observed.append((path, maximum))
    return read(path, maximum)
io.kernel = bounded
with pin(io) as p:
    a.fence(r)
    assert p.observe_fenced()['state'] == 'populated'
    assert all(limit == m.kernel.MOUNTINFO_MAX_BYTES if path.endswith('mountinfo')
               else limit <= 4096 for path, limit in observed)
    io.kernel_files['/proc/self/mountinfo'] += 'x' * m.kernel.MOUNTINFO_MAX_BYTES
    unknown(p)
`));

test('identity membership ancestry events and filesystem races refuse drain', () => fixture(String.raw`
for case in ('invocation', 'membership', 'ancestry', 'events', 'filesystem'):
    io = FakeIO()
    with pin(io) as p:
        a.fence(r)
        io.files['cgroup.events'] = 'populated 0\nfrozen 0'
        target = io.shows + 2
        def race(number):
            if number != target: return
            if case == 'invocation': io.properties['InvocationID'] = '4' * 32
            if case == 'membership': io.kernel_files['/proc/self/cgroup'] = '0::' + PATH
            if case == 'ancestry': io.nodes['/sys/fs'].st_uid = 1000
            if case == 'events': io.files['cgroup.events'] = 'populated 1\nfrozen 0'
            if case == 'filesystem': io.fs_type = 0
        io.on_show = race
        unknown(p)
`));

test('observation overrun cannot return drained', () => fixture(String.raw`
io = FakeIO()
with pin(io) as p:
    a.fence(r)
    io.files['cgroup.events'] = 'populated 0\nfrozen 0'
    times = iter((1., 4.))
    original = m.time.monotonic
    m.time.monotonic = lambda: next(times)
    try: assert unknown(p)['evidence']['reason'] == 'whole observation timed out'
    finally: m.time.monotonic = original
`));
