"""Live static-unit activation fence. No recovery, retirement or release API.

Import and use `drain` exported here to create the canonical observer. Trusted
operations are an offline test seam, never request data. Root integration owns
stopping the original invocation. All reservations remain charged.
"""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import select
import stat
import subprocess
import time

_spec = importlib.util.spec_from_file_location('worker_job_activation_drain',
                    Path(__file__).with_name('worker-job-drain.py'))
drain = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(drain)
_require = drain._require
kernel = drain.kernel
_FIELDS = ('Id', 'InvocationID', 'ControlGroup', 'ActiveState', 'SubState',
           'LoadState', 'CanStart', 'FragmentPath', 'Job')


class _NativeOperations(drain._NativeIO):
    def sync(self, fd):
        os.fsync(fd)

    def mask(self, parent, unit):
        os.symlink('/dev/null', unit, dir_fd=parent)

    def target(self, parent, unit):
        return os.readlink(unit, dir_fd=parent)

    def command(self, args):
        fds = []
        try:
            fd = self.open_dir('/')
            fds.append(fd)
            for name in ('usr', 'bin'):
                kernel._metadata(self.metadata(fd))
                fd = self.open_dir(name, fd)
                fds.append(fd)
            kernel._metadata(self.metadata(fd))
            info = self.child_metadata(fd, 'systemctl')
            kernel._metadata(info, directory=False)
            _require(info.st_mode & 0o111, 'systemctl not executable')
            with subprocess.Popen([kernel.SYSTEMCTL, '--system', '--no-pager'] + args,
                    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT, close_fds=True,
                    env={'PATH': '/usr/bin:/bin', 'LANG': 'C', 'LC_ALL': 'C',
                         'SYSTEMD_COLORS': '0', 'SYSTEMD_PAGER': ''}) as process:
                end = time.monotonic() + 2
                data = bytearray()
                try:
                    while True:
                        remaining = end - time.monotonic()
                        _require(remaining > 0, 'manager timeout')
                        ready, _, _ = select.select([process.stdout], [], [], remaining)
                        _require(ready, 'manager timeout')
                        part = os.read(process.stdout.fileno(), min(4096, 16385-len(data)))
                        if not part:
                            break
                        data.extend(part)
                        _require(len(data) <= 16384, 'manager overflow')
                    _require(process.wait(timeout=max(.001, end-time.monotonic())) == 0,
                             'manager command failed')
                    return data.decode('ascii')
                except BaseException:
                    process.kill()
                    process.wait(timeout=2)
                    raise
        finally:
            for fd in reversed(fds):
                self.close(fd)

    def activation_show(self, unit):
        return self.command(['show', '--property=' + ','.join(_FIELDS), '--', unit])

    def reload(self):
        self.command(['daemon-reload'])


def _properties(raw):
    _require(type(raw) is str and len(raw.encode('ascii')) <= 16384, 'manager overflow')
    result = {}
    for line in raw.splitlines():
        key, sep, value = line.partition('=')
        _require(sep and key in _FIELDS and key not in result, 'unknown manager fields')
        result[key] = value
    _require(set(result) == set(_FIELDS), 'missing manager fields')
    return result


class _Fence:
    def __init__(self, observer, operations):
        self._observer, self._ops = observer, operations
        self._pid = os.getpid()
        self._closed = self._failed = False
        self._fds, self._links = [], []
        self._unit = 'orq-worker-fixture-' + observer._record['allocationId'] + '.service'
        _require(re.fullmatch(r'orq-worker-fixture-[0-9a-f]{32}\.service', self._unit),
                 'invalid allocation')
        self._source_path = '/run/systemd/system/' + self._unit
        self._mask_path = '/etc/systemd/system/' + self._unit
        self._intent_name = 'activation-' + observer._record['allocationId'] + '.json'
        try:
            with observer._locked_record() as (authority, record):
                self._identity = record['identity'].copy()
                self._original()
                self._source_parent = self._parent(('run', 'systemd', 'system'))
                self._mask_parent = self._parent(('etc', 'systemd', 'system'))
                self._source = self._source_value()
                before = self._manager(False, initial=True)
                self._absent(self._mask_parent, self._unit)
                self._absent(authority.directory, 'activation-mask-' + record['allocationId'] + '.json')
                self._ancestry()
                self._original()
                _require(before == self._manager(False, initial=True), 'initial manager changed')
                self._intent = json.dumps({'allocationId': record['allocationId'],
                    'generation': record['generation'], 'identity': self._identity,
                    'source': self._source, 'unit': self._unit},
                    sort_keys=True, separators=(',', ':')).encode('ascii')
                _require(len(self._intent) <= 4096, 'intent overflow')
                fd = os.open(self._intent_name, os.O_WRONLY | os.O_CREAT | os.O_EXCL |
                             os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=authority.directory)
                try:
                    _require(os.write(fd, self._intent) == len(self._intent), 'short intent write')
                    self._ops.sync(fd)
                    self._intent_id = kernel._identity(os.fstat(fd))
                finally:
                    os.close(fd)
                self._ops.sync(authority.directory)
                self._ancestry()
                _require(self._source_value() == self._source, 'source changed')
                self._original()
                self._ops.mask(self._mask_parent, self._unit)
                self._ops.sync(self._mask_parent)
                self._mask = self._mask_value()
                self._mask_record_name = 'activation-mask-' + record['allocationId'] + '.json'
                self._mask_record = json.dumps({'device': self._mask[0], 'inode': self._mask[1],
                    'target': '/dev/null', 'intentSha256': hashlib.sha256(self._intent).hexdigest()},
                    sort_keys=True, separators=(',', ':')).encode('ascii')
                fd = os.open(self._mask_record_name, os.O_WRONLY | os.O_CREAT | os.O_EXCL |
                             os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=authority.directory)
                try:
                    _require(os.write(fd, self._mask_record) == len(self._mask_record),
                             'short mask record write')
                    self._ops.sync(fd)
                    self._mask_record_id = kernel._identity(os.fstat(fd))
                finally:
                    os.close(fd)
                self._ops.sync(authority.directory)
                self._ops.reload()
                self._check(authority)
                first = self._manager(False)
                self._active_pin()
                _require(first == self._manager(False), 'masked manager changed')
                self._check(authority)
        except BaseException:
            self.close()
            raise

    def _absent(self, parent, name):
        try:
            self._ops.child_metadata(parent, name)
        except FileNotFoundError:
            return
        raise drain.DrainError('existing mask')

    def _parent(self, parts):
        fd = self._ops.open_dir('/')
        self._fds.append((fd, kernel._identity(self._ops.metadata(fd))))
        for part in parts:
            child = self._ops.open_dir(part, fd)
            self._fds.append((child, kernel._identity(self._ops.metadata(child))))
            self._links.append((fd, part, child))
            fd = child
        self._ancestry()
        return fd

    def _ancestry(self):
        for fd, identity in self._fds:
            info = self._ops.metadata(fd)
            kernel._metadata(info)
            _require(kernel._identity(info) == identity, 'protected parent replaced')
        for parent, name, fd in self._links:
            info = self._ops.child_metadata(parent, name)
            kernel._metadata(info)
            _require(kernel._identity(info) == kernel._identity(self._ops.metadata(fd)),
                     'protected ancestry replaced')

    def _source_value(self):
        info = self._ops.child_metadata(self._source_parent, self._unit)
        kernel._metadata(info, directory=False)
        raw = self._ops.read_at(self._source_parent, self._unit, 16384)
        _require(type(raw) is str and len(raw.encode('ascii')) <= 16384, 'source overflow')
        after = self._ops.child_metadata(self._source_parent, self._unit)
        _require(info == after, 'source changed during read')
        return [info.st_dev, info.st_ino, info.st_mode, info.st_uid,
                hashlib.sha256(raw.encode('ascii')).hexdigest()]

    def _mask_value(self):
        info = self._ops.child_metadata(self._mask_parent, self._unit)
        _require(stat.S_ISLNK(info.st_mode) and info.st_uid == 0 and
                 self._ops.target(self._mask_parent, self._unit) == '/dev/null', 'invalid mask')
        return kernel._identity(info)

    def _original(self):
        pin = self._observer._pin
        _require(pin.snapshot == self._identity, 'pin identity changed')
        snapshot, _ = pin._observe()
        _require(snapshot == self._identity, 'original invocation changed')

    def _active_pin(self):
        pin = self._observer._pin
        _require(not pin._scope(), 'original cgroup deleted before activation fence')
        _require(drain._events(pin._io.read_at(pin._fds[-1], 'cgroup.events', 4096)) ==
                 {'populated': '1', 'frozen': '0'}, 'original no longer populated')
        _require(pin._boot() == self._identity['bootId'], 'boot changed')
        pin._outside()

    def _manager(self, terminal, initial=False):
        value = _properties(self._ops.activation_show(self._unit))
        _require(value['Id'] == self._unit and value['Job'] == '', 'wrong unit or queued job')
        _require(value['LoadState'] == ('loaded' if initial else 'masked') and
                 value['FragmentPath'] == (self._source_path if initial else self._mask_path),
                 'wrong static fragment or mask')
        if not initial:
            _require(value['CanStart'] == 'no', 'mask not effective')
        if terminal:
            _require((value['ActiveState'], value['SubState']) in
                     (('inactive', 'dead'), ('failed', 'failed')) and
                     value['ControlGroup'] == '' and
                     value['InvocationID'] in ('', self._identity['invocationId']),
                     'not original terminal masked service')
        else:
            _require(value['InvocationID'] == self._identity['invocationId'] and
                     value['ControlGroup'] == self._identity['cgroupPath'] and
                     (value['ActiveState'], value['SubState']) == ('active', 'running'),
                     'original active service required')
        return value

    def _check(self, authority):
        self._ancestry()
        _require(self._source_value() == self._source and self._mask_value() == self._mask,
                 'source or mask replaced')
        for name, identity, content in (
                (self._intent_name, self._intent_id, self._intent),
                (self._mask_record_name, self._mask_record_id, self._mask_record)):
            info = os.stat(name, dir_fd=authority.directory, follow_symlinks=False)
            _require(stat.S_ISREG(info.st_mode) and info.st_uid == self._observer._uid and
                     info.st_mode & 0o777 == 0o600 and kernel._identity(info) == identity,
                     'activation record replaced')
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                         dir_fd=authority.directory)
            try:
                _require(kernel._identity(os.fstat(fd)) == identity and
                         os.read(fd, 4097) == content, 'activation record changed')
            finally:
                os.close(fd)

    def _scope(self):
        pin = self._observer._pin
        _require(pin.snapshot == self._identity, 'pin changed')
        _require(pin._boot() == self._identity['bootId'], 'boot changed')
        outside = pin._outside()
        deleted = pin._scope()
        info = pin._io.metadata(pin._fds[-1])
        _require(kernel._identity(info) == (self._identity['cgroupDevice'],
                 self._identity['cgroupInode']), 'original cgroup changed')
        events = None if deleted else drain._events(
            pin._io.read_at(pin._fds[-1], 'cgroup.events', 4096))
        return outside, deleted, events

    def verify_drained(self):
        try:
            start = time.monotonic()
            _require(not self._closed and not self._failed and self._pid == os.getpid(),
                     'live fence unavailable')
            with self._observer._locked_record() as (authority, _):
                self._check(authority)
                manager = self._manager(True)
                scope = self._scope()
                _require(manager == self._manager(True) and scope == self._scope(),
                         'observation changed')
                self._check(authority)
                _require(time.monotonic() - start <= 2, 'observation timeout')
                drained = scope[1] or scope[2]['populated'] == '0'
                return {'state': 'drained' if drained else 'populated', 'retainedOwnership': True}
        except Exception:
            self._failed = True
            return {'state': 'unknown', 'retainedOwnership': True}

    def close(self):
        self._closed = True
        for fd, _ in reversed(self._fds):
            self._ops.close(fd)
        self._fds.clear()


def begin_activation_fence(observer, *, trusted_operations=None):
    """Acquire once from this module's canonical live drain observer only."""
    _require(type(observer) is drain._Observer, 'canonical live observer required')
    _require(observer._pid == os.getpid() and not observer._failed and
             observer._pin is not None and not observer._pin._closed and
             not observer._pin._failed, 'live observer required')
    return _Fence(observer, _NativeOperations() if trusted_operations is None else trusted_operations)
