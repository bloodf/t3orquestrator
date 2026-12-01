import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('../libexec/worker-job-namespace.py', import.meta.url));

// No namespace/block/mount commands run. Real descriptors exercise protected
// image identity and collision locks; kernel state is trusted fixture injection.
const fixture = String.raw`
import dataclasses, errno, os, pathlib, runpy, stat, struct, sys, tempfile
from contextlib import contextmanager, ExitStack
from types import SimpleNamespace
from unittest.mock import patch
m = runpy.run_path(sys.argv[1])
Job, Ops, images, native = m['NamespaceImageJob'], m['NativeOperations'], m['images'], m['native']
ID = 'ab' * 16
limits = images.Limits(8388608, 128)
uid = os.geteuid()
real_fstat, real_stat = os.fstat, os.stat

def refuses(fn, text=None):
    try:
        fn()
    except Exception as error:
        if text:
            assert text in str(error), repr(error)
        return error
    raise AssertionError('operation unexpectedly accepted')

@contextmanager
def fixture():
    with tempfile.TemporaryDirectory(prefix='orq-image-namespace-') as temporary, ExitStack() as stack:
        root = os.path.realpath(temporary)
        image_root, state = root + '/images', root + '/state'
        os.mkdir(image_root, 0o700)
        os.mkdir(state, 0o700)
        os.mkdir(state + '/root', 0o755)
        image = image_root + '/' + ID + '.img'
        fd = os.open(image, os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o600)
        os.ftruncate(fd, limits.bytes)
        data = bytearray(1024)
        for offset, value in [(0,128),(4,2048),(20,0),(24,2),(32,32768),(40,128),(76,1),(336,0),
                              (92,4),(96,66),(100,3)]:
            struct.pack_into('<I', data, offset, value)
        struct.pack_into('<H', data, 56, 0xEF53)
        struct.pack_into('<H', data, 88, 256)
        data[104:120] = bytes(range(16))
        os.pwrite(fd, data, 1024)
        os.close(fd)
        def metadata(fd):
            info = real_fstat(fd)
            if stat.S_ISREG(info.st_mode):
                values = {key: getattr(info,key) for key in (
                    'st_mode','st_uid','st_dev','st_ino','st_nlink','st_size','st_blocks','st_rdev')}
                values['st_blocks'] = limits.bytes // 512
                return SimpleNamespace(**values)
            return info
        directory = images._directory
        def protected(info, expected_uid, leaf=False):
            # Only writable temporary ancestors are modeled as protected.
            values = {key: getattr(info,key) for key in ('st_mode','st_uid')}
            values['st_mode'] &= ~0o022
            return directory(SimpleNamespace(**values), expected_uid, leaf)
        stack.enter_context(patch.object(os, 'fstat', metadata))
        stack.enter_context(patch.object(images, '_directory', protected))
        with images._root(image_root, uid) as (root_fd, recheck):
            fd = os.open(image, os.O_RDONLY)
            identity = images._observe(fd, root_fd, ID + '.img', ID, limits, uid)
            os.close(fd)
        root_info = os.stat(state + '/root')
        record = dict(rootIdentity=[root_info.st_dev,root_info.st_ino],
                      request=dict(storage=dict(bytes=limits.bytes,inodes=limits.inodes)))
        f = SimpleNamespace(root=root, image=image, image_root=image_root, state=state, record=record,
                            identity=identity, events=[], attached=False, collision=False, deferred=False, detach_requested=False,
                            fail=None, mismatch=None, job=None)
        class Fake(Ops):
            expected_uid = uid
            def authority(self):
                f.events.append('authority')
            def run(self, argv, *, pass_fds=()):
                if '--find' in argv:
                    assert argv[:-1] == ['/usr/sbin/losetup','--find','--show','--sizelimit','8388608',
                                         '--sector-size','512','--']
                    assert pass_fds == (f.job.image_fd,)
                    assert argv[-1] == '/proc/self/fd/' + str(f.job.image_fd)
                    f.events.append('attach')
                    f.attached = True
                    if f.fail == 'attach':
                        raise RuntimeError('attach failed')
                    return b'/dev/loop9\n'
                assert argv == ['/usr/bin/mount','-t','ext4','-o','rw,nodev,nosuid,exec','--','/dev/loop9',state+'/root']
                f.events.append('mount')
                if f.fail == 'mount':
                    raise RuntimeError('mount failed')
                return b''
            def open_loop(self, path):
                assert path == '/dev/loop9'
                return os.dup(f.job.image_fd)
            def verify_loop_path(self, path, fd):
                if f.mismatch == 'loop-path':
                    raise RuntimeError('loop device path identity mismatch')
            def loop_info(self, fd):
                f.events.append('loop-readback')
                if not f.attached:
                    raise OSError(errno.ENXIO, 'unattached')
                result = dict(device=identity.image_dev,inode=identity.image_ino,offset=0,size=limits.bytes,
                              number=9,encryption=0,key_size=0,flags=0,rdev=os.makedev(7,9))
                if f.mismatch in result:
                    result[f.mismatch] += 1
                if f.detach_requested and f.deferred:
                    result['flags'] = 4
                    if f.fail == 'deferred-identity':
                        result['inode'] += 1
                    if f.fail == 'deferred-flags':
                        result['flags'] = 0
                return result
            def detach_loop(self, fd):
                assert fd == f.job.loop_fd
                f.events.append('detach')
                if f.fail == 'detach':
                    raise RuntimeError('detach failed')
                f.detach_requested = True
                if f.fail != 'detach-readback' and not f.deferred:
                    f.attached = False
            def associations(self, identity):
                if f.collision:
                    return ['/dev/loop8', '/dev/loop9']
                return ['/dev/loop9'] if f.attached else []
            def superblock(self, fd):
                f.events.append('superblock-readback')
                data = os.pread(fd,1024,1024)
                return data if f.mismatch != 'uuid' else data[:104]+b'X'*16+data[120:]
            def mount_entry(self, root):
                return f.entry
            def fresh(self, root):
                f.events.append('fresh')
                if f.fail == 'fresh':
                    raise RuntimeError('not fresh')
        f.ops = Fake()
        def make(**kwargs):
            f.job = Job(state, record, image_root, ID, limits, identity, operations=f.ops, **kwargs)
            f.job.private_pid = True
            return f.job
        f.make = make
        yield f
        if f.job:
            f.job.handles.close()
            if f.job.loop_fd is not None:
                os.close(f.job.loop_fd)

def attach(f):
    job = f.make()
    with patch.object(os, 'getpid', lambda: 1):
        job.mount_backing(f.record['request']['storage'])
    return job

@contextmanager
def mounted(f):
    job = attach(f)
    device = os.makedev(7,9)
    f.entry = dict(id='42', device='7:9', source='/dev/loop9', fs='ext4',
                   options={'rw','nodev','nosuid'}, super={'rw'}, root='/')
    job.identity = ('42','7:9',device,2)
    job.pin = os.open(job.root,os.O_RDONLY)
    job.bound = [job.root]
    job.backing_verified = True  # Cleanup fixtures stand in for successful mount verification.
    pinned = job.pin
    root_info = SimpleNamespace(st_dev=device, st_ino=2)
    def metadata(fd):
        return root_info if fd == pinned else real_fstat(fd) if fd == job.initial_root_fd else base_fstat(fd)
    base_fstat = os.fstat
    def root_stat(path, **kwargs):
        return root_info if path == job.root else real_stat(path, **kwargs)
    with patch.object(os,'fstat',metadata), patch.object(os,'stat',root_stat):
        yield job
    if job.pin is not None:
        os.close(job.pin)
        job.pin = None

def cleanup_patches(f, stack):
    def drain(job):
        f.events.append('drain')
        if f.fail == 'drain':
            raise RuntimeError('drain failed')
    def teardown(job):
        f.events.append('unmount')
        if f.fail == 'unmount':
            raise RuntimeError('unmount failed')
        os.close(job.pin)
        job.pin = None
        job.bound.clear()
    stack.enter_context(patch.object(native.NamespaceJob,'drain',drain))
    stack.enter_context(patch.object(native.NamespaceJob,'teardown',teardown))
`;

function python(body) {
  const result = spawnSync('python3', ['-I', '-B', '-c', fixture + '\n' + body, helper], {
    encoding: 'utf8', timeout: 10000, maxBuffer: 128 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
}

test('callable adapter inherits namespace, population, credential drop and execution without a CLI', () => {
  python(String.raw`
assert issubclass(Job,native.NamespaceJob)
for name in ('namespace','mount','execute'):
    assert getattr(Job,name) is getattr(native.NamespaceJob,name)
assert 'main' not in m and 'argparse' not in m
with patch.object(sys,'platform','darwin'):
    refuses(lambda: Ops().authority(),'Linux root')
`);
});

test('success verifies pinned backing before mount, then drains and normally unmounts before verified detach', () => {
  python(String.raw`
with fixture() as f, mounted(f) as job, ExitStack() as stack:
    cleanup_patches(f,stack)
    usage = SimpleNamespace(f_blocks=2000,f_frsize=4096,f_files=120)
    job.verify_backing(f.entry,usage,f.record['request']['storage'])
    assert f.events[:5] == ['authority','attach','loop-readback','superblock-readback','mount']
    job.drain()
    job.teardown()
    assert job.drained and job.unmounted and job.detached
    assert f.events.index('drain') < f.events.index('unmount') < f.events.index('detach')
    assert f.events[f.events.index('unmount')+1:f.events.index('detach')] == ['loop-readback','superblock-readback']
    assert f.events[-2:] == ['detach','loop-readback']
    assert not f.attached and os.path.exists(f.image)
    job.teardown()
    assert f.events.count('detach') == 1
`);
});

test('retained image replacement, UUID change and admission mismatch refuse before attachment', () => {
  python(String.raw`
for change in ('replace','uuid','admission','mode','symlink-root'):
    with fixture() as f:
        if change == 'replace':
            os.rename(f.image,f.image+'.retained')
            pathlib.Path(f.image).write_bytes(b'x')
            os.chmod(f.image,0o600)
        elif change == 'uuid':
            fd = os.open(f.image,os.O_RDWR)
            os.pwrite(fd,b'x'*16,1128)
            os.close(fd)
        elif change == 'admission':
            f.record['request']['storage']['bytes'] += 4096
        elif change == 'mode':
            os.chmod(f.image,0o666)
        else:
            os.rmdir(f.state+'/root')
            os.symlink(f.image_root,f.state+'/root')
        refuses(f.make)
        assert f.events == ['authority'] and os.path.lexists(f.image)
`);
});

test('same-image lock and existing kernel association prevent attachment collisions', () => {
  python(String.raw`
with fixture() as f:
    first = f.make()
    refuses(lambda: Job(f.state,f.record,f.image_root,ID,limits,f.identity,operations=f.ops))
    f.job = first
    f.collision = True
    with patch.object(os,'getpid',lambda:1):
        refuses(lambda:first.mount_backing(f.record['request']['storage']),'already attached')
    assert 'attach' not in f.events
    assert os.path.exists(f.image)
`);
});

test('exact kernel association, offset, bound, flags and UUID are required before mount', () => {
  python(String.raw`
for field in ('device','inode','offset','size','number','encryption','key_size','flags','uuid','loop-path'):
    with fixture() as f:
        f.mismatch = field
        refuses(lambda:attach(f),'mismatch')
        assert 'attach' in f.events and 'mount' not in f.events and 'detach' not in f.events
        assert os.path.exists(f.image) and f.attached
`);
});

test('mount source, filesystem, mount flags, root, device, inode and admission readback must agree', () => {
  python(String.raw`
for field,value in [('source','/dev/loop8'),('fs','tmpfs'),('root','/subdir'),
                    ('options',{'rw','nosuid'}),('options',{'rw','nosuid','nodev','noexec'}),
                    ('super',{'ro'}),('device','7:8'),('id','43')]:
    with fixture() as f, mounted(f) as job:
        entry = dict(f.entry)
        f.entry[field] = value
        refuses(lambda:job.verify_backing(entry,SimpleNamespace(f_blocks=2000,f_frsize=4096,f_files=120),
                                          f.record['request']['storage']))
        assert 'detach' not in f.events and os.path.exists(f.image)
for blocks,inodes in [(2049,120),(2000,129),(0,120),(2000,0)]:
    with fixture() as f, mounted(f) as job:
        refuses(lambda:job.verify_backing(f.entry,SimpleNamespace(f_blocks=blocks,f_frsize=4096,f_files=inodes),
                                          f.record['request']['storage']),'admission')
with fixture() as f, mounted(f) as job:
    job.identity = ('42','7:9',os.makedev(7,9),99)
    refuses(lambda:job.verify_backing(f.entry,SimpleNamespace(f_blocks=2000,f_frsize=4096,f_files=120),
                                      f.record['request']['storage']),'inode')
`);
});

test('old workload contents and symlink mountpoints refuse; empty fresh filesystem is explicit', () => {
  python(String.raw`
with tempfile.TemporaryDirectory() as root:
    with patch.object(os,'lstat',lambda path: SimpleNamespace(st_mode=stat.S_IFDIR|0o755,st_uid=0,st_dev=1)):
        Ops().fresh(root)
        pathlib.Path(root+'/work').mkdir()
        refuses(lambda:Ops().fresh(root),'not fresh')
        os.rmdir(root+'/work')
    os.symlink('/tmp',root+'/work')
    refuses(lambda:Ops().fresh(root),'unsafe image') if os.geteuid()!=0 else refuses(lambda:Ops().fresh(root),'not fresh')
with fixture() as f, mounted(f) as job:
    f.fail = 'fresh'
    refuses(lambda:job.verify_backing(f.entry,SimpleNamespace(f_blocks=2000,f_frsize=4096,f_files=120),
                                      f.record['request']['storage']),'not fresh')
    assert 'detach' not in f.events
`);
});

test('attach and mount failures retain uncertain loop and image, even after drain', () => {
  python(String.raw`
for failure in ('attach','mount'):
    with fixture() as f, ExitStack() as stack:
        cleanup_patches(f,stack)
        f.fail = failure
        refuses(lambda:attach(f),failure+' failed')
        f.job.drain()
        refuses(f.job.teardown,'partial image mount')
        assert f.attached and 'detach' not in f.events and os.path.exists(f.image)
`);
});

test('drain, normal unmount and detach failures never authorize image removal or later guessed cleanup', () => {
  python(String.raw`
for failure in ('drain','unmount','detach','detach-readback'):
    with fixture() as f, mounted(f) as job, ExitStack() as stack:
        cleanup_patches(f,stack)
        f.fail = failure
        if failure == 'drain':
            refuses(job.drain,'drain failed')
            refuses(job.teardown,'drain unverified')
        else:
            job.drain()
            refuses(job.teardown)
        if failure in ('drain','unmount'):
            assert 'detach' not in f.events
        assert not job.detached and os.path.exists(f.image)
        if failure in ('detach','detach-readback'):
            before = f.events.count('detach')
            refuses(job.teardown,'partial image mount')
            assert f.events.count('detach') == before
`);
});

test('image path replacement after pin and association changes before cleanup retain both sources', () => {
  python(String.raw`
with fixture() as f:
    job = f.make()
    os.rename(f.image,f.image+'.retained')
    pathlib.Path(f.image).write_bytes(b'replacement')
    with patch.object(os,'getpid',lambda:1):
        refuses(lambda:job.mount_backing(f.record['request']['storage']),'identity')
    assert 'attach' not in f.events
    assert os.path.exists(f.image) and os.path.exists(f.image+'.retained')
with fixture() as f, mounted(f) as job, ExitStack() as stack:
    cleanup_patches(f,stack)
    job.drain()
    f.mismatch = 'inode'
    refuses(job.teardown,'backing mismatch')
    assert 'unmount' not in f.events and 'detach' not in f.events
    assert os.path.exists(f.image)
`);
});


test('failed backing verification cannot proceed to normal teardown or detach', () => {
  python(String.raw`
with fixture() as f, mounted(f) as job, ExitStack() as stack:
    cleanup_patches(f,stack)
    job.backing_verified = False
    job.drain()
    refuses(job.teardown,'verification incomplete')
    assert 'unmount' not in f.events and 'detach' not in f.events
    assert f.attached and os.path.exists(f.image)
`);
});


test('exact-FD ioctl handles deferred AUTOCLEAR only after final close and empty association readback', () => {
  python(String.raw`
with patch.object(m['fcntl'],'ioctl') as ioctl:
    Ops().detach_loop(123)
    ioctl.assert_called_once_with(123,0x4C01,0)
for failure in (None,'deferred-identity','deferred-flags','deferred-foreign'):
    with fixture() as f, mounted(f) as job, ExitStack() as stack:
        cleanup_patches(f,stack)
        f.deferred, f.fail = True, failure
        close = os.close
        def closing(fd):
            if fd == job.loop_fd:
                f.events.append('close-loop')
                if f.fail != 'deferred-foreign':
                    f.attached = False
            close(fd)
        stack.enter_context(patch.object(os,'close',closing))
        job.drain()
        if failure:
            refuses(job.teardown,'uncertain' if failure != 'deferred-foreign' else 'remains attached')
            assert not job.detached
            if failure != 'deferred-foreign':
                assert 'close-loop' not in f.events
        else:
            job.teardown()
            assert job.detached and not f.attached
            assert f.events.index('unmount') < f.events.index('detach') < f.events.index('close-loop')
        assert os.path.exists(f.image)
`);
});

test('mounted ext4 journal recovery flag is allowed without relaxing retained geometry or UUID', () => {
  python(String.raw`
with fixture() as f, mounted(f) as job:
    os.pwrite(job.image_fd,struct.pack('<I',0x46),1024+96)
    usage = SimpleNamespace(f_blocks=2000,f_frsize=4096,f_files=120)
    job.verify_backing(f.entry,usage,f.record['request']['storage'])
    os.pwrite(job.image_fd,struct.pack('<I',0xC6),1024+96)
    refuses(lambda:job.verify_backing(f.entry,usage,f.record['request']['storage']),'features changed')
with fixture() as f, mounted(f) as job:
    os.pwrite(job.image_fd,struct.pack('<I',2049),1024+4)
    refuses(lambda:job.verify_backing(f.entry,SimpleNamespace(f_blocks=2000,f_frsize=4096,f_files=120),
                                     f.record['request']['storage']),'geometry')
`);
});

test('inherited lifecycle populates one image, recursively protects runtime, drains PID1 and normally unmounts', () => {
  python(String.raw`
with fixture() as f, ExitStack() as stack:
    f.record.update(uid=uid,gid=os.getegid(),profile=dict(runtimeRoots=['/usr']),
                    hostPidNamespace='pid:[host]',hostMountNamespace='mnt:[host]')
    job = f.make()
    entries, f.mounted, f.root_pin_fd = [], False, None
    device = os.makedev(7,9)
    base_stat, base_fstat, base_open, base_readlink = os.stat, os.fstat, os.open, os.readlink
    def root_metadata(info, mounted):
        values = {key:getattr(info,key) for key in ('st_mode','st_uid','st_dev','st_ino')}
        values['st_uid'] = 0
        if mounted:
            values.update(st_dev=device,st_ino=2)
        return SimpleNamespace(**values)
    def metadata(path, **kwargs):
        info = base_stat(path,**kwargs)
        if path == job.root:
            return root_metadata(info,f.mounted)
        if isinstance(path,str) and path.startswith(job.root+'/') and f.mounted:
            return root_metadata(info,True)
        return info
    def descriptor(fd):
        info = base_fstat(fd)
        return root_metadata(info,f.mounted) if fd == f.root_pin_fd else info
    def opening(path, flags, *args, **kwargs):
        fd = base_open(path,flags,*args,**kwargs)
        if path == job.root:
            f.root_pin_fd = fd
        return fd
    def reading(path, **kwargs):
        return {'/proc/self/ns/pid':'pid:[private]','/proc/self/ns/mnt':'mnt:[private]',
                job.root+'/proc/self':'1'}.get(path) or base_readlink(path,**kwargs)
    def mounted_entry(point,fs='none',options=None):
        return dict(id=str(42+len(entries)),device='7:9',source='/dev/loop9',fs=fs,
                    options=set(options or ['rw']),super={'rw'},root='/',optional=[],point=point)
    run = f.ops.run
    def backing(argv, **kwargs):
        output = run(argv,**kwargs)
        if argv[0] == '/usr/bin/mount':
            f.mounted = True
            f.entry = mounted_entry(job.root,'ext4',{'rw','nodev','nosuid'})
            entries.append(f.entry)
        return output
    f.ops.run = backing
    def command(argv, **kwargs):
        assert argv[0] in ('/usr/bin/mount','/usr/bin/umount')
        if argv[0] == '/usr/bin/umount':
            f.events.append('unmount:'+argv[-1])
            entries[:] = [entry for entry in entries if entry['point'] != argv[-1]]
            if argv[-1] == job.root:
                f.mounted = False
            return
        if '--make-rprivate' in argv:
            return
        if '--rbind' in argv or '--bind' in argv:
            entries.append(mounted_entry(argv[-1]))
            if '--rbind' in argv:
                entries.append(mounted_entry(argv[-1]+'/nested'))
            return
        if '-t' in argv:
            entries.append(mounted_entry(argv[-1],'proc',{'ro','nosuid','nodev','noexec'}))
            return
        assert argv[1:3] == ['-o',argv[2]] and argv[2].startswith('remount,')
        for entry in entries:
            if entry['point'] == argv[-1]:
                entry['options'] = set(argv[2].split(','))-{'remount','bind'}
    def kill(pid, sig):
        assert pid == -1
        f.events.append('kill-descendants')
        raise ProcessLookupError()
    def waitpid(pid, flags):
        assert pid == -1
        f.events.append('reap-complete')
        raise ChildProcessError()
    def execute(self):
        assert self is job
        for path in native.VOLUME_DIRECTORIES:
            assert os.stat(job.root+path).st_dev == device
        runtime = [entry for entry in entries if entry['point'].startswith(job.root+'/usr')]
        assert len(runtime) == 2 and all({'ro','nodev','nosuid'} <= entry['options'] for entry in runtime)
        f.events.append('execute')
        return 7
    for obj,name,value in [(os,'stat',metadata),(os,'fstat',descriptor),(os,'open',opening),
                           (os,'readlink',reading),(os,'getpid',lambda:1),(os,'kill',kill),(os,'waitpid',waitpid),
                           (os,'statvfs',lambda root:SimpleNamespace(f_blocks=2000,f_frsize=4096,f_files=120)),
                           (native,'mounts',lambda:list(entries)),(native,'command',command),
                           (native,'journal',lambda state,record:None),(native.NamespaceJob,'execute',execute)]:
        stack.enter_context(patch.object(obj,name,value))
    assert native.lifecycle(job) == 7
    assert job.detached and not entries and not f.attached
    assert f.events.index('execute') < f.events.index('kill-descendants') < f.events.index('reap-complete')
    assert f.events.index('reap-complete') < f.events.index('unmount:'+job.root) < f.events.index('detach')
    assert os.path.exists(f.image)
`);
});

test('native operation parsers use exact loop ABI and reject changed block node identities', () => {
  python(String.raw`
info = m['_LOOP_INFO'].pack(1,2,0,0,8388608,9,0,0,0,b'',b'',b'',0,0)
with patch.object(m['fcntl'],'ioctl',return_value=info) as ioctl, \
     patch.object(os,'fstat',return_value=SimpleNamespace(st_rdev=os.makedev(7,9))):
    assert Ops().loop_info(123) == dict(device=1,inode=2,offset=0,size=8388608,number=9,
                                      encryption=0,key_size=0,flags=0,rdev=os.makedev(7,9))
    ioctl.assert_called_once_with(123,0x4C05,bytes(232))
with patch.object(os,'lstat',return_value=SimpleNamespace(st_mode=stat.S_IFBLK,st_dev=1,st_ino=2,st_rdev=3)), \
     patch.object(os,'fstat',return_value=SimpleNamespace(st_dev=1,st_ino=99,st_rdev=3)):
    refuses(lambda:Ops().verify_loop_path('/dev/loop9',123),'path identity changed')
with tempfile.TemporaryDirectory() as root:
    os.mkdir(root+'/lost+found',0o700)
    lstat = os.lstat
    def root_owned(path):
        info = lstat(path)
        return SimpleNamespace(st_uid=0,st_mode=info.st_mode,st_dev=info.st_dev)
    with patch.object(os,'lstat',root_owned):
        Ops().fresh(root)
        os.rmdir(root+'/lost+found')
        os.symlink('/tmp',root+'/lost+found')
        refuses(lambda:Ops().fresh(root),'unsafe lost+found')
`);
});

test('extent metadata may vary only within explicit reserved backing bytes', () => {
  python(String.raw`
for mounted in (False, True):
 with fixture() as f:
  job=f.make(backing_budget_bytes=limits.bytes+4096)
  base=os.fstat
  def allocated(fd):
   info=base(fd)
   if not stat.S_ISREG(info.st_mode): return info
   values={k:getattr(info,k) for k in ('st_mode','st_uid','st_dev','st_ino','st_nlink','st_size','st_blocks','st_rdev')}
   values['st_blocks']+=growth//512
   return SimpleNamespace(**values)
  job.mount_issued=mounted
  with patch.object(os,'fstat',allocated):
   growth=4096
   job._image()
   growth=8192
   refuses(job._image,'physical backing exceeds reserved budget')
   growth=-512
   refuses(job._image,'physical backing is not fully reserved')
  assert job.image_identity==f.identity
with fixture() as f:
 job=f.make()
 base=os.fstat
 def allocated(fd):
  info=base(fd)
  if not stat.S_ISREG(info.st_mode):return info
  values={k:getattr(info,k) for k in ('st_mode','st_uid','st_dev','st_ino','st_nlink','st_size','st_blocks','st_rdev')}
  values['st_blocks']+=8
  return SimpleNamespace(**values)
 with patch.object(os,'fstat',allocated):
  refuses(job._image,'physical backing exceeds reserved budget')
for budget in (True,0,limits.bytes-1,2**41+1):
 with fixture() as f:
  refuses(lambda:f.make(backing_budget_bytes=budget),'invalid reserved image backing budget')
`);
});

test('waits for positive asynchronous detach and retains held or unknown association', () => {
  python(String.raw`
class Deferred(Ops):
 def associations(self, identity):
  calls.append(identity)
  return ['/dev/loop9'] if len(calls)<3 else []
calls=[];sleeps=[];tick=[100.0]
def clock():
 tick[0]+=.01
 return tick[0]
with patch.object(m['time'],'monotonic',clock),patch.object(m['time'],'sleep',sleeps.append):
 Deferred().wait_detached('retained-image')
assert calls==['retained-image']*3 and sleeps==[.02,.02]
class Held(Ops):
 def associations(self, identity):
  calls.append(identity)
  return ['/dev/loop9']
calls=[];tick=[100.0]
def expired():
 tick[0]+=1
 return tick[0]
with patch.object(m['time'],'monotonic',expired),patch.object(m['time'],'sleep',sleeps.append):
 refuses(lambda:Held().wait_detached('retained-image'),'image remains attached')
assert len(calls)<=3
class Unknown(Ops):
 def associations(self, identity):raise OSError('unreadable kernel association')
refuses(lambda:Unknown().wait_detached('retained-image'),'unreadable kernel association')
`);
});

test('teardown waits for the kernel to remove the final deferred loop association', () => {
  python(String.raw`
with fixture() as f, mounted(f) as job, ExitStack() as stack:
 cleanup_patches(f,stack)
 f.deferred=True
 original=f.ops.associations
 close=os.close
 scans=[]
 f.loop_was_closed=False
 def closing(fd):
  if fd==job.loop_fd:f.loop_was_closed=True
  close(fd)
 def associations(identity):
  if f.loop_was_closed:
   scans.append(identity)
   if len(scans)==2:f.attached=False
  return original(identity)
 stack.enter_context(patch.object(os,'close',closing))
 stack.enter_context(patch.object(f.ops,'associations',associations))
 job.drain()
 job.teardown()
 assert job.detached and not f.attached and len(scans)==2
 assert os.path.exists(f.image)
`);
});
