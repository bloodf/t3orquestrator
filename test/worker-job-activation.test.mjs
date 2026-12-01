import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Reuse the existing raw manager/kernel fixture without modifying its module.
const existing = readFileSync(new URL('./worker-job-drain.test.mjs', import.meta.url), 'utf8');
const base = existing.split('const setup = String.raw`')[1].split('`;')[0].replace('dir=os.path.realpath(tempfile.gettempdir())', 'dir=os.path.expanduser("~")');
const helper = fileURLToPath(new URL('../libexec/worker-job-activation.py', import.meta.url));
const setup = base.replace("m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
  "activation = importlib.util.module_from_spec(spec); spec.loader.exec_module(activation); m = activation.drain") + String.raw`
class Operations:
    def __init__(self, io):
        self.io = io
        self.tree = root / 'static'
        self.tree.mkdir(exist_ok=True)
        for name in ('run/systemd/system', 'etc/systemd/system'):
            (self.tree / name).mkdir(parents=True, exist_ok=True)
        self.source = self.tree / 'run/systemd/system' / UNIT
        self.maskpath = self.tree / 'etc/systemd/system' / UNIT
        self.source.write_text('[Service]\nExecStart=/usr/bin/sleep 25\n')
        self.native = None
        self.masked = False; self.terminal = False; self.fail = None; self.job = ''; self.inv = None
        self.on_show = None; self.shows = 0
    def open_dir(self, name, parent=None):
        return os.open(self.tree if parent is None else name,
                       os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    def close(self, fd): os.close(fd)
    def protected(self, info):
        return types.SimpleNamespace(st_mode=info.st_mode, st_uid=0, st_dev=info.st_dev, st_ino=info.st_ino)
    def metadata(self, fd): return self.protected(os.fstat(fd))
    def child_metadata(self, parent, name): return self.protected(os.stat(name, dir_fd=parent, follow_symlinks=False))
    def read_at(self, parent, name, maximum):
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=parent)
        try:
            data = os.read(fd, maximum+1); assert len(data) <= maximum
            return data.decode('ascii')
        finally: os.close(fd)
    def target(self, parent, unit): return os.readlink(unit, dir_fd=parent)
    def sync(self, fd):
        if self.fail == 'sync': raise OSError('fsync failed')
        os.fsync(fd)
    def mask(self, parent, unit):
        os.symlink('/dev/null', unit, dir_fd=parent)
        if self.fail == 'lost-mask': raise OSError('lost response')
    def reload(self):
        if self.fail == 'reload': raise OSError('reload failed')
        self.masked = True
    def activation_show(self, unit):
        self.shows += 1
        if self.on_show: self.on_show(self.shows)
        if self.fail == 'show': raise OSError('show failed')
        v = {'Id': unit, 'InvocationID': ('' if self.terminal else INVOCATION) if self.inv is None else self.inv,
             'ControlGroup': '' if self.terminal else PATH,
             'ActiveState': 'inactive' if self.terminal else 'active',
             'SubState': 'dead' if self.terminal else 'running',
             'LoadState': 'masked' if self.masked else 'loaded',
             'CanStart': 'no' if self.masked else 'yes', 'Job': self.job,
             'FragmentPath': ('/etc' if self.masked else '/run') + '/systemd/system/' + unit}
        return '\n'.join(k+'='+v[k] for k in activation._FIELDS)

def acquire():
    io = FakeIO(); p = pin(io); a.fence(r); ops = Operations(io)
    before = (root / 'ledger.json').read_bytes()
    f = activation.begin_activation_fence(p, trusted_operations=ops)
    return io, p, ops, f, before

def unchanged(before): assert (root / 'ledger.json').read_bytes() == before

def refused(call):
    try: call()
    except Exception: return
    raise AssertionError('unsafe acquisition accepted')
`;
function fixture(body) {
  const result = spawnSync('python3', ['-I', '-c', setup + '\n' + body, helper], {
    encoding: 'utf8', timeout: 15_000, maxBuffer: 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

test('masked terminal empty invocation needs original events and retains ownership', () => fixture(String.raw`
io,p,ops,f,before = acquire()
ops.terminal = True
assert f.verify_drained() == {'state':'populated','retainedOwnership':True}
io.files['cgroup.events'] = 'populated 0\nfrozen 0'
assert f.verify_drained() == {'state':'drained','retainedOwnership':True}
unchanged(before)
f.close(); f.close()
assert io.handles  # fence never closes the observer's descriptors
assert f.verify_drained()['state'] == 'unknown'
p.close(); assert not io.handles
assert ops.maskpath.is_symlink() and ops.source.exists()
assert (root / ('activation-'+A+'.json')).exists()
`));

test('exact original deleted pinned cgroup proves drain', () => fixture(String.raw`
io,p,ops,f,before = acquire(); ops.terminal = True
io.deleted = True; del io.nodes['/sys/fs/cgroup'+PATH]; del io.files['cgroup.events']
assert f.verify_drained()['state'] == 'drained'
unchanged(before); f.close(); p.close()
`));

for (const failure of ['source', 'source-inode', 'mask', 'mask-inode', 'intent', 'mask-record', 'pin', 'missing-path', 'record', 'lock', 'boot', 'fork', 'observer-fork', 'closed', 'observer-closed', 'job', 'invocation', 'show', 'events', 'manager-empty', 'race']) {
  test(`permanently refuses ${failure}`, () => fixture(String.raw`
io,p,ops,f,before = acquire(); ops.terminal = True
io.files['cgroup.events'] = 'populated 0\nfrozen 0'
case = ${JSON.stringify(failure)}
if case == 'source': ops.source.write_text('changed')
if case == 'source-inode':
    replacement = ops.source.with_suffix('.replacement'); replacement.write_bytes(ops.source.read_bytes()); os.replace(replacement, ops.source)
if case == 'mask': ops.maskpath.unlink(); ops.maskpath.symlink_to('/other')
if case == 'mask-inode':
    replacement = ops.maskpath.with_suffix('.replacement'); replacement.symlink_to('/dev/null'); os.replace(replacement, ops.maskpath)
if case == 'intent': (root / ('activation-'+A+'.json')).write_text('{}')
if case == 'mask-record': (root / ('activation-mask-'+A+'.json')).write_text('{}')
if case == 'pin': io.nodes['/sys/fs/cgroup'+PATH].st_ino += 1
if case == 'missing-path': del io.nodes['/sys/fs/cgroup'+PATH]
if case == 'record': mutate(lambda rec: rec.update(generation=2))
if case == 'lock': os.rename(root/'ledger.lock', root/'old.lock'); write('ledger.lock', '')
if case == 'boot': io.kernel_files['/proc/sys/kernel/random/boot_id'] = '0'*36
if case == 'fork': f._pid += 1
if case == 'observer-fork': p._pid += 1
if case == 'closed': f.close()
if case == 'observer-closed': p.close()
if case == 'job': ops.job = '17'
if case == 'invocation': ops.inv = '2'*32
if case == 'show': ops.fail = 'show'
if case in ('events', 'manager-empty'): del io.files['cgroup.events']
if case == 'race':
    target = ops.shows + 2
    def race(n):
        if n == target: io.files['cgroup.events'] = 'populated 1\nfrozen 0'
    ops.on_show = race
assert f.verify_drained()['state'] == 'unknown', case
ops.fail = None; ops.job = ''; ops.inv = None
assert f.verify_drained()['state'] == 'unknown'
if case != 'record': unchanged(before)
f.close()
if case != 'observer-closed': p.close()
`));
}

for (const failure of ['sync', 'reload', 'show', 'lost-mask', 'intent-collision', 'existing-mask', 'missing-fence', 'stale', 'closed', 'fork', 'wrong', 'foreign']) {
  test(`acquisition refuses ${failure} without releasing resources`, () => fixture(String.raw`
io = FakeIO(); p = pin(io); ops = Operations(io)
case = ${JSON.stringify(failure)}
if case != 'missing-fence': a.fence(r)
before = (root/'ledger.json').read_bytes()
if case in ('sync','reload','show','lost-mask'): ops.fail = case
if case == 'intent-collision': (root/('activation-'+A+'.json')).write_text('pending')
if case == 'existing-mask': ops.maskpath.symlink_to('/dev/null')
if case == 'stale': p._record['generation'] += 1
if case == 'closed': p.close()
if case == 'fork': p._pid += 1
if case == 'wrong': p = object()
if case == 'foreign':
    foreign = m._module('worker-job-drain')
    p.__class__ = foreign._Observer
refused(lambda: activation.begin_activation_fence(p, trusted_operations=ops))
unchanged(before)
assert len(json.loads(before)['allocations']) == 1
if case == 'lost-mask':
    assert ops.maskpath.is_symlink()
    ops.fail = None
    refused(lambda: activation.begin_activation_fence(p, trusted_operations=ops))
if hasattr(p,'close'): p.close()
`));
}
