import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('../libexec/worker-job-storage.py', import.meta.url));

// Every tool is injected. File identity and descriptor operations use real temp
// files; directory ancestry and physical backing are explicit fixture metadata.
const fixture = String.raw`
import dataclasses, os, pathlib, runpy, stat, struct, sys, tempfile
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import patch
m = runpy.run_path(sys.argv[1])
Limits, ImageIdentity, ImageError = m['Limits'], m['ImageIdentity'], m['ImageError']
create, inspect = m['create_image'], m['inspect_image']
ID = 'ab' * 16
limits = Limits(8 * 1024**2, 128)
uid = os.geteuid()
real_fstat = os.fstat

def superblock(blocks=2048, inodes=128, magic=0xEF53, log=2,
               features=(4, 0x42, 3), high=0, uuid=bytes(range(16))):
    b = bytearray(1024)
    for offset, value in [(0,inodes), (4,blocks), (20,0), (24,log),
                          (32,32768), (40,128), (76,1), (336,high)]:
        struct.pack_into('<I', b, offset, value)
    struct.pack_into('<H', b, 56, magic)
    struct.pack_into('<H', b, 88, 256)
    for offset, value in zip((92,96,100), features):
        struct.pack_into('<I', b, offset, value)
    b[104:120] = uuid
    return b

@contextmanager
def fixture():
    with tempfile.TemporaryDirectory(prefix='orq-storage-unit-') as temporary:
        root = os.path.realpath(temporary)
        root_identity = os.stat(root)
        state = SimpleNamespace(root=root, calls=[], backing=limits.bytes,
                                data=superblock(), after=None, fsyncs=[])
        def metadata(fd):
            info = real_fstat(fd)
            values = {key: getattr(info, key) for key in (
                'st_mode','st_uid','st_dev','st_ino','st_nlink','st_size','st_blocks')}
            if stat.S_ISDIR(info.st_mode):
                if (info.st_dev, info.st_ino) != (root_identity.st_dev, root_identity.st_ino):
                    values['st_mode'] &= ~0o022  # Fixture-only /tmp ancestry.
            elif state.backing is not None:
                values['st_blocks'] = state.backing // 512
            return SimpleNamespace(**values)
        def runner(argv, *, pass_fds):
            state.calls.append(argv)
            assert len(pass_fds) == 1
            fd, = pass_fds
            assert argv[-1] == '/proc/self/fd/' + str(fd)
            assert stat.S_IMODE(real_fstat(fd).st_mode) == 0o600
            assert os.get_inheritable(fd) is False
            assert real_fstat(fd).st_ino == os.stat(state.root + '/' + ID + '.img').st_ino
            if argv[0] == '/usr/bin/fallocate':
                assert argv == ('/usr/bin/fallocate', '--length', str(limits.bytes), '--', argv[-1])
                os.ftruncate(fd, limits.bytes)  # Sparse unit fixture, not native allocation.
            else:
                assert argv == ('/usr/sbin/mkfs.ext4', '-q', '-F', '-t', 'ext4',
                    '-b', '4096', '-I', '256', '-N', '128', '-m', '0', '-O',
                    'none,has_journal,extent,filetype,sparse_super,large_file', '-E',
                    'nodiscard,lazy_itable_init=0,lazy_journal_init=0', argv[-1])
                os.pwrite(fd, state.data, 1024)
            if state.after:
                state.after(argv, fd)
        state.runner = runner
        real_fsync = os.fsync
        def sync(fd):
            state.fsyncs.append('directory' if stat.S_ISDIR(real_fstat(fd).st_mode) else 'file')
            real_fsync(fd)
        with patch.object(os, 'fstat', metadata), patch.object(os, 'fsync', sync):
            yield state

def make(f, **kwargs):
    return create(f.root, ID, limits, expected_uid=uid, runner=f.runner, **kwargs)

def check(f, identity, **kwargs):
    return inspect(f.root, ID, limits, identity, expected_uid=uid, **kwargs)

def refuses(fn, match=None):
    try:
        fn()
    except (ImageError, OSError) as error:
        if match:
            assert match in str(error), str(error)
        return error
    raise AssertionError('operation unexpectedly accepted')
`;

function python(body) {
  const result = spawnSync('python3', ['-I', '-B', '-c', fixture + '\n' + body, helper], {
    encoding: 'utf8', timeout: 10000, maxBuffer: 128 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
}

test('create observes immutable ext4 bounds and retained root/file identity through fixed fd commands', () => {
  python(String.raw`
with fixture() as f:
    identity = make(f)
    root, image = os.stat(f.root), os.stat(f.root + '/' + ID + '.img')
    assert dataclasses.asdict(identity) == dict(
        allocation_id=ID, root_dev=root.st_dev, root_ino=root.st_ino,
        image_dev=image.st_dev, image_ino=image.st_ino,
        image_bytes=8388608, physical_bytes=8388608, filesystem_bytes=8388608,
        filesystem_inodes=128, block_size=4096, inode_size=256,
        features=(4,66,3), filesystem_uuid=bytes(range(16)).hex())
    assert check(f, identity) == identity
    assert len(f.calls) == 2
    assert f.fsyncs == ['file','directory','file','file','directory']
    for obj, field in [(identity,'image_bytes'), (limits,'bytes')]:
        try:
            setattr(obj, field, 1)
            raise AssertionError('mutable record')
        except dataclasses.FrozenInstanceError:
            pass
`);
});

test('readback reports actual filesystem geometry rather than requested mkfs values', () => {
  python(String.raw`
with fixture() as f:
    f.data = superblock(blocks=2000, inodes=120)
    identity = make(f)
    assert identity.filesystem_bytes == 8192000
    assert identity.filesystem_inodes == 120
    assert identity.image_bytes == 8388608
    assert check(f, identity) == identity
`);
});

test('rejects malformed and oversized admission integers and path/argv injection before creation', () => {
  python(String.raw`
with fixture() as f:
    for bad in ['', 'a'*31, 'a'*33, 'A'*32, '../'+'a'*32, 'a'*32+'\n', '/tmp/x', 'a;id']:
        refuses(lambda: create(f.root, bad, limits, expected_uid=uid, runner=f.runner))
    for bad in [True, False, 1.0, '8388608', None, -1, 0, 8388609, 2**200]:
        refuses(lambda: create(f.root, ID, Limits(bad,128), expected_uid=uid, runner=f.runner))
    for bad in [True, 128.0, '128', None, -1, 0, 127, 2**200]:
        refuses(lambda: create(f.root, ID, Limits(limits.bytes,bad), expected_uid=uid, runner=f.runner))
    for bad in [True, -1, 2**32, '0']:
        refuses(lambda: create(f.root, ID, limits, expected_uid=bad, runner=f.runner))
    for bad in [f.root+'/', f.root+'/../x', f.root+'//x', 'relative', '/', None]:
        refuses(lambda: create(bad, ID, limits, expected_uid=uid, runner=f.runner))
    assert os.listdir(f.root) == []
    assert f.calls == []
`);
});

test('protected directories, symlinks, existing images and hardlinks fail without overwrites', () => {
  python(String.raw`
with fixture() as f:
    os.chmod(f.root, 0o770)
    refuses(lambda: make(f), 'unprotected')
    os.chmod(f.root, 0o700)
    target = pathlib.Path(f.root) / 'keep'
    target.write_bytes(b'unchanged')
    name = pathlib.Path(f.root) / (ID + '.img')
    name.symlink_to(target)
    refuses(lambda: make(f))
    assert name.is_symlink() and target.read_bytes() == b'unchanged'
    name.unlink()  # Explicit test setup, never helper cleanup.
    name.write_bytes(b'existing')
    refuses(lambda: make(f))
    assert name.read_bytes() == b'existing'
    assert f.calls == []
with fixture() as f:
    identity = make(f)
    name = f.root + '/' + ID + '.img'
    os.link(name, f.root + '/second')
    refuses(lambda: check(f, identity), 'exclusive protected')
    assert os.stat(name).st_nlink == 2
with fixture() as f:
    real = f.root + '/real'
    os.mkdir(real, 0o700)
    os.symlink(real, f.root + '/alias')
    refuses(lambda: create(f.root+'/alias', ID, limits, expected_uid=uid, runner=f.runner))
    assert os.listdir(real) == []
`);
});

test('logical sparse length cannot establish physical reservation, before or after format', () => {
  python(String.raw`
for stage in ['before-format','after-format']:
    with fixture() as f:
        def after(argv, fd):
            if stage == 'before-format' or argv[0].endswith('mkfs.ext4'):
                f.backing = 0  # Explicit unreserved backing metadata.
        f.after = after
        error = refuses(lambda: make(f), 'retain image and reservation')
        assert 'physical backing' in str(error.__cause__)
        assert len(f.calls) == (1 if stage == 'before-format' else 2)
        info = os.stat(f.root + '/' + ID + '.img')
        assert info.st_size == limits.bytes
`);
});

test('format failure and partial allocation preserve files and never retry commands', () => {
  python(String.raw`
for stage in ['/usr/bin/fallocate','/usr/sbin/mkfs.ext4']:
    with fixture() as f:
        def after(argv, fd):
            if argv[0] == stage:
                os.pwrite(fd, b'partial retained bytes', 0)
                raise OSError('injected command failure')
        f.after = after
        refuses(lambda: make(f), 'retain image and reservation')
        name = pathlib.Path(f.root) / (ID + '.img')
        assert name.read_bytes()[:22] == b'partial retained bytes'
        calls = list(f.calls)
        refuses(lambda: make(f))
        assert f.calls == calls
`);
});

test('fsync failures at every durable boundary retain image and fail closed', () => {
  python(String.raw`
for fail_at in range(1,6):
    with fixture() as f:
        count = [0]
        original = os.fsync
        def failing(fd):
            count[0] += 1
            if count[0] == fail_at:
                raise OSError('injected fsync failure')
            original(fd)
        with patch.object(os, 'fsync', failing):
            refuses(lambda: make(f), 'retain image and reservation')
        assert os.path.isfile(f.root + '/' + ID + '.img')
        if fail_at <= 2:
            assert f.calls == []
`);
});

test('bounded superblock read rejects excess bounds, feature surprises and malformed data', () => {
  python(String.raw`
cases = [dict(blocks=2049), dict(inodes=129), dict(blocks=0), dict(inodes=0),
         dict(magic=0), dict(log=31), dict(high=1), dict(uuid=bytes(16)),
         dict(features=(4,0xC2,3)), dict(features=(0,0x42,3))]
for case in cases:
    with fixture() as f:
        f.data = superblock(**case)
        calls = []
        original = os.pread
        def pread(fd, size, offset):
            calls.append((size,offset))
            return original(fd,size,offset)
        with patch.object(os, 'pread', pread):
            refuses(lambda: make(f), 'retain image and reservation')
        assert calls == [(1024,1024)]
        assert os.path.isfile(f.root + '/' + ID + '.img')
with fixture() as f:
    with patch.object(os, 'pread', return_value=b'short'):
        error = refuses(lambda: make(f))
    assert 'short ext4 superblock' in str(error.__cause__)
with fixture() as f:
    original = os.pread
    def lose_backing(fd, size, offset):
        data = original(fd,size,offset)
        f.backing = 0
        return data
    with patch.object(os, 'pread', lose_backing):
        error = refuses(lambda: make(f))
    assert 'physical backing' in str(error.__cause__)
`);
});

test('inspection requires strict retained identity and never creates missing state', () => {
  python(String.raw`
with fixture() as f:
    identity = make(f)
    for field, value in [('root_ino',0), ('image_ino',0), ('physical_bytes',0),
                         ('filesystem_inodes',127), ('filesystem_uuid','bad')]:
        refuses(lambda: check(f, dataclasses.replace(identity, **{field:value})))
    refuses(lambda: check(f, None))
    name = f.root + '/' + ID + '.img'
    os.chmod(name, 0o644)
    refuses(lambda: check(f, identity))
    os.chmod(name, 0o600)
    os.rename(name, f.root + '/original')
    refuses(lambda: check(f, identity))
    assert not os.path.exists(name)
    pathlib.Path(name).write_bytes(pathlib.Path(f.root+'/original').read_bytes())
    os.chmod(name, 0o600)
    refuses(lambda: check(f, identity), 'identity changed')
    assert len(f.calls) == 2
`);
});

test('concurrent duplicate creation admits exactly one formatter', () => {
  python(String.raw`
from concurrent.futures import ThreadPoolExecutor
from threading import Event
with fixture() as f:
    allocated, resume = Event(), Event()
    def after(argv, fd):
        if argv[0] == '/usr/bin/fallocate':
            allocated.set()
            assert resume.wait(3)
    f.after = after
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(make, f)
        assert allocated.wait(3)
        try:
            refuses(lambda: make(f))
        finally:
            resume.set()
        identity = first.result(timeout=3)
    assert check(f, identity) == identity
    assert len(f.calls) == 2
`);
});

test('image replacement during formatting cannot substitute the pinned descriptor', () => {
  python(String.raw`
with fixture() as f:
    pinned = []
    def after(argv, fd):
        if argv[0].endswith('mkfs.ext4'):
            name = f.root + '/' + ID + '.img'
            pinned.append(real_fstat(fd).st_ino)
            os.rename(name, f.root+'/retained-original')
            pathlib.Path(name).write_bytes(b'replacement')
            os.chmod(name, 0o600)
    f.after = after
    error = refuses(lambda: make(f), 'retain image and reservation')
    assert 'path identity changed' in str(error.__cause__)
    assert os.stat(f.root+'/retained-original').st_ino == pinned[0]
    assert pathlib.Path(f.root+'/'+ID+'.img').read_bytes() == b'replacement'
`);
});

test('ancestor metadata and directory replacement are refused while preserving pinned image', () => {
  python(String.raw`
directory = m['_directory']
for mode, owner in [(stat.S_IFDIR|0o777,uid), (stat.S_IFDIR|0o770,uid),
                    (stat.S_IFREG|0o700,uid), (stat.S_IFDIR|0o700,uid+10001)]:
    refuses(lambda: directory(SimpleNamespace(st_mode=mode,st_uid=owner), uid))
with fixture() as f:
    outer = f.root
    f.root = outer + '/images'
    os.mkdir(f.root, 0o700)
    def after(argv, fd):
        if argv[0] == '/usr/bin/fallocate':
            os.rename(f.root, outer+'/retained-directory')
            os.mkdir(f.root, 0o700)
    f.after = after
    error = refuses(lambda: make(f), 'retain image and reservation')
    assert 'directory identity changed' in str(error.__cause__)
    assert len(f.calls) == 1
    assert os.path.isfile(outer+'/retained-directory/'+ID+'.img')
    assert os.listdir(f.root) == []
`);
});

test('native runner uses fixed clean subprocess policy and module has no CLI effects', () => {
  python(String.raw`
run = m['_run']
with patch.object(sys, 'platform', 'linux'), patch.object(os, 'geteuid', return_value=0):
    with patch.object(m['subprocess'], 'run') as command:
        run(('/usr/bin/fallocate','--length','8388608','--','/proc/self/fd/19'), pass_fds=(19,))
    args, kwargs = command.call_args
    assert args == (('/usr/bin/fallocate','--length','8388608','--','/proc/self/fd/19'),)
    assert kwargs == dict(pass_fds=(19,), check=True, timeout=120,
        stdin=m['subprocess'].DEVNULL, stdout=m['subprocess'].DEVNULL,
        stderr=m['subprocess'].DEVNULL, close_fds=True, cwd='/',
        env={'PATH':'/usr/bin:/usr/sbin','LANG':'C','LC_ALL':'C','MKE2FS_CONFIG':'/dev/null'})
with patch.object(sys, 'platform', 'darwin'), patch.object(m['subprocess'], 'run') as command:
    refuses(lambda: run(('/usr/bin/fallocate',), pass_fds=()), 'Linux root')
    command.assert_not_called()
with patch.object(sys, 'platform', 'linux'), patch.object(os, 'geteuid', return_value=1000):
    refuses(lambda: run(('/usr/bin/fallocate',), pass_fds=()), 'Linux root')
with fixture() as f:
    with patch.object(sys, 'platform', 'darwin'):
        refuses(lambda: create(f.root, ID, limits, expected_uid=uid), 'Linux root')
    assert os.listdir(f.root) == []
with patch.object(os, 'open', side_effect=AssertionError('CLI opened a path')):
    with patch.object(m['subprocess'], 'run', side_effect=AssertionError('CLI ran command')):
        runpy.run_path(sys.argv[1], run_name='__main__')
assert not any(key in m for key in ['main','delete_image','resize_image','unmount','reclaim'])
`);
});
