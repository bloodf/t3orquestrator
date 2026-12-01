"""Offline injected operations only. Never authorize or invoke a privileged run."""
import errno
import runpy
import subprocess
import sys
from types import SimpleNamespace
from unittest.mock import patch

m = runpy.run_path(sys.argv[1])
g = m['lifecycle'].__globals__
Invalid = m['Invalid']


def rejected(action):
    try:
        action()
    except (Invalid, ValueError):
        return
    raise AssertionError('unsafe case accepted')


class Operations:
    def __init__(self, fail=None):
        self.events, self.fail = [], fail

    def event(self, name):
        self.events.append(name)
        if name == self.fail:
            raise OSError('injected failure')
        return 0

    def namespace(self): return self.event('namespace')
    def mount(self): return self.event('mount')
    def execute(self): return self.event('drop/exec')
    def drain(self): return self.event('drain')
    def teardown(self): return self.event('teardown')


ops = Operations()
assert m['lifecycle'](ops) == 0
assert ops.events == ['namespace', 'mount', 'drop/exec', 'drain', 'teardown']
for stage in ['namespace', 'mount', 'drop/exec', 'drain', 'teardown']:
    ops = Operations(stage)
    rejected(lambda: m['lifecycle'](ops))
    if stage == 'drain':
        assert 'teardown' not in ops.events
    else:
        assert ops.events[-2:] == ['drain', 'teardown']

record = {'uid': 1000, 'gid': 1000, 'request': {'job': {'argv': ['/usr/bin/true']}},
          'profile': {'maxRuntimeSeconds': 10}}
job = m['NamespaceJob']('/trusted/state', record)
events = []


def popen(argv, **kwargs):
    assert argv == ['/usr/bin/true']
    assert kwargs['close_fds'] is True
    assert kwargs['env'] == m['ENVIRONMENT']
    assert 'stdin' not in kwargs and 'stdout' not in kwargs and 'stderr' not in kwargs
    kwargs['preexec_fn']()
    events.append('exec')
    return SimpleNamespace(wait=lambda timeout: events.append(('wait', timeout)) or 0)


with patch.dict(g, drop_privileges=lambda root, uid, gid: events.append(('drop', root, uid, gid))):
    with patch.object(subprocess, 'Popen', popen):
        assert job.execute() == 0
assert events == [('drop', '/trusted/state/root', 1000, 1000), 'exec', ('wait', 10)]

# Drain checks waitpid's kernel result, not Popen leader state or session ids.
waits = iter([(99, 0), (0, 0), (101, 0), ChildProcessError()])
kills = []


def waitpid(pid, flags):
    value = next(waits)
    if isinstance(value, Exception):
        raise value
    return value


job.private_pid = True
with patch.object(g['os'], 'getpid', lambda: 1), patch.object(g['os'], 'kill', lambda pid, sig: kills.append((pid, sig))):
    with patch.object(g['os'], 'waitpid', waitpid), patch.object(g['time'], 'sleep', lambda _: None):
        job.drain()
assert len(kills) == 2 and all(pid == -1 for pid, _ in kills)

# Refuse normal unmount if either the current mount or the pinned inode changed.
job.bound, job.identity, job.pin = [job.root], ('9', '0:1', 1, 2), 10
with patch.dict(g, mounts=lambda: [{'point': job.root, 'id': '10', 'device': '0:1'}],
                command=lambda argv: (_ for _ in ()).throw(AssertionError('must not unmount'))):
    with patch.object(g['os'], 'getpid', lambda: 1), patch.object(g['os'], 'stat', lambda *a, **k: SimpleNamespace(st_dev=1, st_ino=2)), \
         patch.object(g['os'], 'fstat', lambda _: SimpleNamespace(st_dev=1, st_ino=2)):
        rejected(job.teardown)

# Real namespace setup makes propagation private before mount/setup is allowed.
with patch.dict(g, command=lambda argv: events.append(argv), mounts=lambda: []):
    with patch.object(g['os'], 'getpid', lambda: 1), \
         patch.object(g['os'], 'readlink', lambda p: 'private-' + p):
        record.update(hostPidNamespace='host-pid', hostMountNamespace='host-mnt')
        job.namespace()
assert events[-1] == ['/usr/bin/mount', '--make-rprivate', '/']

for value in ['infinity', '0', '-1s', '1s garbage']:
    rejected(lambda: m['duration_seconds'](value))
assert m['duration_seconds']('1min 5s') == 65

print('offline execution checks passed')

# Exercise the actual mount/readback/remount/identity/unmount implementation.
# All platform commands and ownership changes are injected; only a temporary
# fixture tree is created by this unprivileged test process.
import os
import pathlib
import stat
import tempfile

with tempfile.TemporaryDirectory(prefix='orq-storage-offline-') as state:
    os.mkdir(state + '/root')
    table, commands = [], []
    record = {'uid': os.getuid(), 'gid': os.getgid(),
              'request': {'storage': {'bytes': 8388608, 'inodes': 128}},
              'profile': {'runtimeRoots': ['/usr']},
              'rootIdentity': [os.stat(state + '/root').st_dev, os.stat(state + '/root').st_ino]}
    job = m['NamespaceJob'](state, record)
    job.private_pid = True
    real_stat, real_readlink = os.stat, os.readlink

    def command(argv):
        commands.append(argv)
        if argv[0] == '/usr/bin/umount':
            table[:] = [x for x in table if x['point'] != argv[-1]]
            return
        if 'remount,bind,ro,nosuid,nodev' in argv or 'remount,bind,ro,nosuid,noexec' in argv:
            next(x for x in table if x['point'] == argv[-1])['options'].update({'ro', 'nosuid', 'nodev'})
            return
        point = argv[-1]
        entry = {'point': point, 'id': str(len(table) + 1), 'device': '0:42',
                 'fs': 'tmpfs' if '-t' in argv and 'tmpfs' in argv else 'bind',
                 'options': {'rw', 'nodev', 'nosuid'}, 'optional': []}
        if 'proc' in argv:
            entry['options'] = {'ro', 'nodev', 'nosuid', 'noexec'}
        table.append(entry)
        if '--rbind' in argv:
            table.append({**entry, 'id': 'nested', 'point': point + '/nested', 'options': {'rw'}})

    def fake_stat(path, **kwargs):
        if str(path) in ['/dev/null', '/dev/zero', '/dev/random', '/dev/urandom']:
            return SimpleNamespace(st_mode=stat.S_IFCHR)
        info = real_stat(path, **kwargs)
        if str(path) == job.root:
            return SimpleNamespace(st_mode=info.st_mode, st_uid=0, st_dev=info.st_dev, st_ino=info.st_ino)
        return info

    with patch.dict(g, command=command, mounts=lambda: list(table), journal=lambda *args: None):
        with patch.object(os, 'getpid', lambda: 1), patch.object(os, 'chown', lambda *args: None), patch.object(os, 'stat', fake_stat), \
             patch.object(os, 'statvfs', lambda _: SimpleNamespace(f_blocks=2048, f_frsize=4096, f_files=128)), \
             patch.object(os, 'readlink', lambda p: '1' if p == job.root + '/proc/self' else real_readlink(p)):
            previous_umask = os.umask(0o077)
            try:
                job.mount()
            finally:
                os.umask(previous_umask)
            for relative in ['/home', '/home/gate', '/var', '/var/tmp', '/dev', '/dev/shm', '/usr']:
                assert stat.S_IMODE(real_stat(job.root + relative).st_mode) == 0o755, relative
            assert stat.S_IMODE(real_stat(state).st_mode) == 0o700
            assert len({real_stat(job.root + p).st_dev for p in m['VOLUME_DIRECTORIES']}) == 1
            assert any('remount,bind,ro,nosuid,nodev' in cmd and cmd[-1].endswith('/nested') for cmd in commands)
            assert job.identity and job.pin is not None
            job.teardown()
    assert table == []
    unmounts = [cmd for cmd in commands if cmd[0] == '/usr/bin/umount']
    assert unmounts[-1] == ['/usr/bin/umount', '--', job.root]
    assert all(cmd[1] == '--' and len(cmd) == 3 for cmd in unmounts)

# Exercise the actual credential drop in order, with every syscall replaced.
events = []
libc = SimpleNamespace(prctl=lambda *args: events.append(('prctl', args[0], args[1])) or 0,
                       capset=lambda *args: events.append('capset') or 0)
status = '\n'.join(key + ':\t0000000000000000' for key in ['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb']) + '\nNoNewPrivs:\t1\n'
with patch.object(g['ctypes'], 'CDLL', lambda *args, **kwargs: libc), \
     patch.object(pathlib.Path, 'read_text', lambda p: '2' if str(p).endswith('cap_last_cap') else status), \
     patch.object(os, 'chroot', lambda p: events.append(('chroot', p))), \
     patch.object(os, 'chdir', lambda p: events.append(('chdir', p))), \
     patch.object(os, 'setgroups', lambda v: events.append(('groups', v))), \
     patch.object(os, 'setresgid', lambda *v: events.append(('gid', v)), create=True), \
     patch.object(os, 'setresuid', lambda *v: events.append(('uid', v)), create=True), \
     patch.object(os, 'getgroups', lambda: []):
    m['drop_privileges']('/volume', 1000, 1001)
assert events == [('prctl', 24, 0), ('prctl', 24, 1), ('prctl', 24, 2),
                  ('prctl', 47, 4), ('prctl', 38, 1), ('chroot', '/volume'),
                  ('chdir', '/work'), ('groups', []), ('gid', (1001, 1001, 1001)),
                  ('uid', (1000, 1000, 1000)), 'capset']
print('mount and credential checks passed')

# A namespace setup failure must never turn kill(-1) into a host-wide signal.
job = m['NamespaceJob']('/unused', {})
with patch.object(os, 'kill', lambda *a: (_ for _ in ()).throw(AssertionError('host kill attempted'))):
    rejected(job.drain)
print('host drain guard passed')

# A normal root-owned Python interpreter symlink must be usable after its
# resolved executable and both ancestries have been checked.
checked = []
with patch.dict(g, __file__=m['INSTALLED_HELPER'],
                sys=SimpleNamespace(platform='linux', flags=SimpleNamespace(isolated=1), executable=m['INTERPRETER']),
                trusted_directory=lambda p: checked.append(('directory', p)),
                check_root_owned_path=lambda p: checked.append(('file', p))):
    with patch.object(os, 'geteuid', lambda: 0), \
         patch.object(os, 'lstat', lambda p: SimpleNamespace(st_uid=0, st_mode=(stat.S_IFLNK | 0o777) if p == m['INTERPRETER'] else (stat.S_IFREG | 0o755))), \
         patch.object(os, 'readlink', lambda p: '/usr/bin/python3.11'):
        m['installed']()
assert ('file', '/usr/bin/python3.11') in checked
assert ('file', m['INSTALLED_HELPER']) in checked

with patch.object(os, 'getuid', lambda: 0), \
     patch.object(g['pwd'], 'getpwuid', lambda uid: SimpleNamespace(pw_gid=1001, pw_name='gate')):
    with patch.dict(os.environ, {'SUDO_UID': '1000', 'SUDO_GID': '1001', 'SUDO_USER': 'gate'}, clear=True):
        assert m['caller']() == (1000, 1001)
        os.environ['SUDO_GID'] = '1002'
        rejected(m['caller'])
        os.environ['SUDO_UID'] = '0'
        rejected(m['caller'])

# Read actual scope controls through an injected kernel/systemd view. No bus,
# credentials, subprocess, cgroup or host file is touched by these tests.
values = {'memory.max': '33554432', 'memory.swap.max': '0', 'pids.max': '64', 'cpu.max': '50000 100000'}
relative = '/user.slice/user-1000.slice/user@1000.service/app.slice/orq-native-test.scope'


class KernelPath:
    def __init__(self, path): self.path = path
    def __truediv__(self, key): return KernelPath(self.path + '/' + key)
    def __str__(self): return self.path
    def resolve(self): return self
    def stat(self): return SimpleNamespace(st_dev=4, st_ino=42)
    def read_text(self):
        if self.path == '/proc/self/cgroup': return '0::' + relative + '\n'
        return values[self.path.rsplit('/', 1)[-1]]


systemd = {'ControlGroup': relative, 'InvocationID': 'a' * 32, 'ActiveState': 'active',
           'RuntimeMaxUSec': '10s', 'KillSignal': '9', 'KillMode': 'control-group', 'SendSIGKILL': 'yes'}
profile = {'metadataBytes': 1048576, 'runtimeMemoryBytes': 8388608, 'maxRuntimeSeconds': 20}
request = {'storage': {'bytes': 8388608}}
with patch.object(pathlib, 'Path', KernelPath), \
     patch.dict(g, mounts=lambda: [{'point': '/sys/fs/cgroup', 'fs': 'cgroup2'}]), \
     patch.object(subprocess, 'run', lambda *args, **kwargs: SimpleNamespace(stdout='\n'.join(k + '=' + v for k, v in systemd.items()).encode())):
    observed = m['scope'](profile, request, 1000, 1001)
    assert observed['placementIndependentlyPinned'] is False
    assert observed['deadlineSeconds'] == 10
    for key, bad in [('memory.max', 'max'), ('memory.max', '8388608'), ('memory.swap.max', '1'),
                     ('pids.max', 'max'), ('cpu.max', 'max 100000')]:
        with patch.dict(values, {key: bad}):
            rejected(lambda: m['scope'](profile, request, 1000, 1001))
    for key, bad in [('RuntimeMaxUSec', 'infinity'), ('RuntimeMaxUSec', '30s'), ('KillSignal', '15'),
                     ('KillMode', 'process'), ('SendSIGKILL', 'no'), ('ControlGroup', '/unrelated')]:
        with patch.dict(systemd, {key: bad}):
            rejected(lambda: m['scope'](profile, request, 1000, 1001))
print('installation, caller and scope checks passed')
