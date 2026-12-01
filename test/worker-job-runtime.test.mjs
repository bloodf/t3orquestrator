import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('../libexec/worker-job-runtime.py', import.meta.url));
const fixture = String.raw`
import dataclasses, hashlib, os, pathlib, runpy, stat, sys, tempfile
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import patch
m = runpy.run_path(sys.argv[1])
seal, Manifest, Limits, Error = (m[k] for k in ('seal_runtime', 'Manifest', 'Limits', 'RuntimeSealError'))
uid = os.geteuid()
real_fstat, real_open, real_fsync = os.fstat, os.open, os.fsync

def pinned(files):
    lines = [f'{p} {len(data)} {hashlib.sha256(data).hexdigest()}' for p,data in sorted(files.items())]
    return Manifest(len(files), sum(map(len,files.values())), hashlib.sha256('\n'.join(lines).encode()).hexdigest())

@contextmanager
def fixture():
    with tempfile.TemporaryDirectory(prefix='orq-runtime-unit-') as temp:
        base = pathlib.Path(os.path.realpath(temp))
        src, parent = base/'source', base/'protected'
        src.mkdir(mode=0o700)
        parent.mkdir(mode=0o700)
        files = {'t3': b'fake executable', 'client/index.js': b'fake client'}
        (src/'client').mkdir()
        for name,data in files.items():
            (src/name).write_bytes(data)
        # Only temporary-directory ancestors get fixture protection metadata.
        ancestors = set()
        for path in base.parents:
            ancestors.add(_id(path.stat()))
        def metadata(fd):
            info = real_fstat(fd)
            if _id(info) not in ancestors:
                return info
            attrs = {k:getattr(info,k) for k in dir(info) if k.startswith('st_')}
            attrs['st_mode'] &= ~0o022
            attrs['st_uid'] = 0
            return SimpleNamespace(**attrs)
        f = SimpleNamespace(src=src,parent=parent,files=files,manifest=pinned(files),
                            limits=Limits(10,1024,10),syncs=[])
        def sync(fd):
            f.syncs.append('dir' if stat.S_ISDIR(real_fstat(fd).st_mode) else 'file')
            real_fsync(fd)
        with patch.object(os,'fstat',metadata), patch.object(os,'fsync',sync):
            yield f

def _id(info):
    return info.st_dev, info.st_ino

def make(f, **kw):
    args = dict(executable_paths=('t3',), expected_uid=uid)
    args.update(kw)
    return seal(str(f.src),str(f.parent),'release',f.manifest,f.limits,**args)

def refuses(fn, text=None):
    try:
        fn()
    except (Error,OSError) as error:
        if text:
            assert text in str(error), str(error)
        return
    raise AssertionError('unexpected seal success')
`;

function python(body) {
  const result = spawnSync('python3', ['-I', '-B', '-c', fixture + '\n' + body, helper], {
    encoding: 'utf8', timeout: 10000, maxBuffer: 128 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
}

test('copies pinned content once, seals exact modes and fsyncs files and directories', () => {
  python(String.raw`
with fixture() as f:
    obs = make(f)
    root = f.parent/'release'
    assert dataclasses.asdict(obs) == dict(device=root.stat().st_dev,inode=root.stat().st_ino,
        files=2,bytes=26,entries=3,manifest_sha256=f.manifest.sha256)
    assert stat.S_IMODE(root.stat().st_mode) == 0o555
    assert stat.S_IMODE((root/'client').stat().st_mode) == 0o555
    assert stat.S_IMODE((root/'t3').stat().st_mode) == 0o555
    assert stat.S_IMODE((root/'client/index.js').stat().st_mode) == 0o444
    for name,data in f.files.items():
        assert (root/name).read_bytes() == data
        assert (root/name).stat().st_ino != (f.src/name).stat().st_ino
    assert f.syncs.count('file') == 2 and f.syncs.count('dir') == 4
    refuses(lambda: make(f))
    assert (root/'t3').read_bytes() == f.files['t3']
    os.chmod(root,0o700)
    os.chmod(root/'client',0o700)
`);
});

test('copies literal dollar-sign package filenames without interpretation', () => {
  python(String.raw`
with fixture() as f:
    name='client/$_StatsigGlobal.js'
    data=b'literal package source'
    (f.src/name).write_bytes(data)
    files=dict(f.files, **{name:data})
    obs=seal(str(f.src),str(f.parent),'release',pinned(files),f.limits,expected_uid=uid)
    assert obs.files==3 and obs.manifest_sha256==pinned(files).sha256
    assert (f.parent/'release'/name).read_bytes()==data
    assert (f.src/name).read_bytes()==data
    assert sorted(p.name for p in (f.parent/'release/client').iterdir())==['$_StatsigGlobal.js','index.js']
    os.chmod(f.parent/'release',0o700)
    os.chmod(f.parent/'release/client',0o700)
`);
});

test('rejects symlinks, special files, hardlinks and unsafe names without following them', () => {
  python(String.raw`
for kind in ('symlink','fifo','hardlink','unsafe'):
    with fixture() as f:
        if kind == 'symlink': (f.src/'bad').symlink_to(f.src/'t3')
        if kind == 'fifo': os.mkfifo(f.src/'bad')
        if kind == 'hardlink': os.link(f.src/'t3',f.src/'bad')
        if kind == 'unsafe': (f.src/'bad\nname').write_bytes(b'x')
        refuses(lambda: make(f))
        assert (f.parent/'release').exists()
        assert (f.src/'t3').read_bytes() == f.files['t3']
`);
});

test('source symlink swap and mutation during reads refuse success', () => {
  python(String.raw`
with fixture() as f:
    def swap(name, flags, *args, **kwargs):
        if name == 't3' and not flags & os.O_CREAT:
            (f.src/'t3').unlink()
            (f.src/'t3').symlink_to(f.src/'client/index.js')
        return real_open(name,flags,*args,**kwargs)
    with patch.object(os,'open',swap):
        refuses(lambda: make(f))
with fixture() as f:
    real_read = os.read
    changed = False
    def mutate(fd, length):
        global changed
        data = real_read(fd,length)
        if not changed and _id(real_fstat(fd)) == _id((f.src/'t3').stat()):
            changed = True
            (f.src/'t3').write_bytes(b'changed content')
        return data
    with patch.object(os,'read',mutate):
        refuses(lambda: make(f),'source')
`);
});

test('byte, entry, depth and time bounds retain partial snapshots', () => {
  python(String.raw`
for limits in (Limits(2,1024,10),Limits(10,24,10),Limits(10,1024,10,1)):
    with fixture() as f:
        if limits.depth == 1:
            (f.src/'client/deeper').mkdir()
        if limits.bytes == 24:
            # Manifest can fit the admission, but the actual source cannot.
            f.manifest = Manifest(2,24,f.manifest.sha256)
        f.limits = limits
        refuses(lambda: make(f))
        assert (f.parent/'release').exists()
with fixture() as f:
    times = iter([0,0,20])
    refuses(lambda: make(f,clock=lambda: next(times)), 'deadline')
    assert (f.parent/'release').exists()
`);
});

test('wrong digest, count, length and executable recipe cannot seal', () => {
  python(String.raw`
for change in ('digest','count','bytes','executable'):
    with fixture() as f:
        if change == 'digest': f.manifest = dataclasses.replace(f.manifest,sha256='0'*64)
        if change == 'count': f.manifest = dataclasses.replace(f.manifest,files=3)
        if change == 'bytes': f.manifest = dataclasses.replace(f.manifest,bytes=27)
        kw = dict(executable_paths=('absent',)) if change == 'executable' else {}
        refuses(lambda: make(f,**kw))
        assert stat.S_IMODE((f.parent/'release').stat().st_mode) == 0o700
        refuses(lambda: make(f,**kw))
`);
});

test('fsync failure never returns observations and never deletes partial content', () => {
  python(String.raw`
for fail_at in range(1,7):
    with fixture() as f:
        calls = 0
        def fail(fd):
            global calls
            calls += 1
            if calls == fail_at: raise OSError('injected fsync failure')
            real_fsync(fd)
        with patch.object(os,'fsync',fail):
            refuses(lambda: make(f),'injected fsync')
        root = f.parent/'release'
        assert root.exists()
        refuses(lambda: make(f))
        os.chmod(root,0o700)
        if (root/'client').exists(): os.chmod(root/'client',0o700)
`);
});

test('target ancestry, owner, collision and recipe validation fail closed', () => {
  python(String.raw`
with fixture() as f:
    os.chmod(f.parent,0o777)
    refuses(lambda: make(f),'unprotected')
    assert not (f.parent/'release').exists()
with fixture() as f:
    (f.parent/'release').symlink_to(f.src)
    refuses(lambda: make(f))
    assert (f.parent/'release').is_symlink()
    assert (f.src/'t3').read_bytes() == f.files['t3']
with fixture() as f:
    alias = f.parent/'alias'
    alias.symlink_to(f.parent,target_is_directory=True)
    refuses(lambda: seal(str(f.src),str(alias),'release',f.manifest,f.limits,expected_uid=uid))
    for kw in (dict(expected_uid=uid+1),dict(expected_uid=True),
               dict(executable_paths=('t3','t3')),dict(executable_paths=('../t3',))):
        refuses(lambda: make(f,**kw))
    for bad in (Limits(True,1024,10), Limits(10,-1,10), Limits(10,1024,float('nan'))):
        f.limits = bad
        refuses(lambda: make(f))
    assert not (f.parent/'release').exists()
`);
});

test('hashes destination content and handles short writes without trusting source modes', () => {
  python(String.raw`
with fixture() as f:
    os.chmod(f.src/'client/index.js',0o777)
    real_write = os.write
    with patch.object(os,'write',lambda fd,data: real_write(fd,data[:2])):
        make(f)
    root = f.parent/'release'
    assert (root/'t3').read_bytes() == f.files['t3']
    assert stat.S_IMODE((root/'client/index.js').stat().st_mode) == 0o444
    os.chmod(root,0o700)
    os.chmod(root/'client',0o700)
with fixture() as f:
    def corrupt(fd,data):
        return real_write(fd,b'x'*len(data))
    with patch.object(os,'write',corrupt):
        refuses(lambda: make(f),'manifest mismatch')
    assert (f.parent/'release').exists()
`);
});

test('target ancestry replacement and changed owner prevent seal observations', () => {
  python(String.raw`
with fixture() as f:
    moved = False
    def relocate(fd):
        global moved
        real_fsync(fd)
        if not moved and stat.S_ISREG(real_fstat(fd).st_mode):
            moved = True
            f.parent.rename(f.parent.with_name('moved'))
            f.parent.mkdir(mode=0o700)
    with patch.object(os,'fsync',relocate):
        refuses(lambda: make(f),'binding changed')
    assert (f.parent.with_name('moved')/'release').exists()
with fixture() as f:
    inherited = os.fstat
    def wrong_owner(fd):
        info = inherited(fd)
        if _id(info) != _id(f.parent.stat()): return info
        attrs = {k:getattr(info,k) for k in dir(info) if k.startswith('st_')}
        attrs['st_uid'] = uid+1
        return SimpleNamespace(**attrs)
    with patch.object(os,'fstat',wrong_owner):
        refuses(lambda: make(f),'target ancestry')
    assert not (f.parent/'release').exists()
`);
});

test('rejects equal and descendant destination ancestry before source mutation', () => {
  python(String.raw`
for nested in (False, True):
 with fixture() as f:
  parent=f.src
  if nested:
   parent=f.src/'nested'
   parent.mkdir(mode=0o700)
  def snapshot():
   return {str(p.relative_to(f.src)):(p.lstat().st_mode,p.lstat().st_mtime_ns,p.read_bytes() if p.is_file() else None) for p in [f.src]+list(f.src.rglob('*'))}
  before=snapshot()
  refuses(lambda: seal(str(f.src),str(parent),'release',f.manifest,f.limits,expected_uid=uid),'source/destination ancestry overlap')
  assert snapshot()==before, 'overlap refusal changed source'
`);
});
