"""Read-only, process-local drain observation for the consumed inert fixture.

Pin while the exact authority-owned service is active. Losing this process's
FDs loses the observation; snapshots cannot recover a pin or release ownership.
No CLI, retirement, capacity release, source-volume or backend readiness API.
"""
import copy
import contextlib
import importlib.util
import os
from pathlib import Path
import re
import time


def _module(name):
    spec = importlib.util.spec_from_file_location(name.replace('-', '_'),
                                                Path(__file__).with_name(name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


state = _module('worker-job-state')
kernel = _module('worker-job-kernel')
DrainError = kernel.KernelError
_require = kernel._require


class _NativeIO(kernel._NativeIO):
    def fd_link(self, fd):
        value = os.readlink('/proc/self/fd/' + str(fd))
        _require(len(value) <= 4096, 'FD link too large')
        return value


def _events(raw):
    _require(type(raw) is str and len(raw.encode('ascii')) <= 4096,
             'unknown cgroup events')
    result = {}
    for line in raw.splitlines():
        words = line.split()
        _require(len(words) == 2 and words[0] in ('populated', 'frozen')
                 and words[0] not in result and words[1] in ('0', '1'),
                 'unknown cgroup events')
        result[words[0]] = words[1]
    _require(set(result) == {'populated', 'frozen'}, 'unknown cgroup events')
    return result


class _ServicePin(kernel._Pin):
    """Share the package's root FD, manager and active identity validators."""

    def _outside(self):
        membership = self._io.kernel('/proc/self/cgroup')
        _require(type(membership) is str and
                 re.fullmatch(r'0::/(?:[A-Za-z0-9_.:@-]+/)*[A-Za-z0-9_.:@-]*', membership)
                 and membership != '0::' + self._path
                 and not membership.startswith('0::' + self._path + '/'),
                 'observer must be outside fixture scope')
        mountinfo = self._io.kernel('/proc/self/mountinfo', kernel.MOUNTINFO_MAX_BYTES)
        _require(type(mountinfo) is str and len(mountinfo.encode('ascii')) <= kernel.MOUNTINFO_MAX_BYTES,
                 'unknown cgroup mount root')
        mounts = [line.split() for line in mountinfo.splitlines() if ' - cgroup2 ' in line]
        _require(len(mounts) == 1 and len(mounts[0]) >= 10
                 and mounts[0][3] == '/' and mounts[0][4] == kernel.ROOT,
                 'unknown cgroup mount root')
        return membership, mountinfo

    def _observe(self):
        start = time.monotonic()
        boot = self._boot()
        before, _, _ = self._manager()
        self._ancestry()
        outside = self._outside()
        _require(self._io.fd_link(self._fds[-1]) == kernel.ROOT + self._path,
                 'unknown pinned FD path')
        events = _events(self._io.read_at(self._fds[-1], 'cgroup.events', 4096))
        _require(events == {'populated': '1', 'frozen': '0'},
                 'initial pin requires populated active service')
        after, _, _ = self._manager()
        self._ancestry()
        _require(before == after and boot == self._boot() and outside == self._outside(),
                 'service identity changed during pin')
        _require(time.monotonic() - start <= 2, 'whole observation timed out')
        info = self._io.metadata(self._fds[-1])
        return {'bootId': boot, 'invocationId': before['InvocationID'],
                'cgroupPath': self._path, 'cgroupDevice': info.st_dev,
                'cgroupInode': info.st_ino}, before

    def _scope(self):
        _require(not self._closed and not self._failed, 'pin unavailable')
        link = self._io.fd_link(self._fds[-1])
        _require(link in (kernel.ROOT + self._path, kernel.ROOT + self._path + ' (deleted)'),
                 'unknown pinned FD path')
        deleted = link.endswith(' (deleted)')
        for index, fd in enumerate(self._fds):
            info = self._io.metadata(fd)
            kernel._metadata(info)
            _require(kernel._identity(info) == self._directory_ids[index],
                     'pinned directory changed')
        for index, (parent, name, fd) in enumerate(self._links):
            try:
                info = self._io.child_metadata(parent, name)
            except FileNotFoundError:
                _require(deleted and index == len(self._links) - 1,
                         'missing cgroup ancestry')
            else:
                kernel._metadata(info)
                _require(kernel._identity(info) == kernel._identity(self._io.metadata(fd))
                         and not (deleted and index == len(self._links) - 1),
                         'cgroup ancestry replaced')
        for fd in self._fds[3:]:
            _require(self._io.filesystem(fd) == kernel.CGROUP2_SUPER_MAGIC
                     and self._io.metadata(fd).st_dev == self._snapshot['cgroupDevice'],
                     'not exact cgroup v2 device')
        return deleted

    def _terminal_manager(self):
        value = kernel._properties(self._io.show(self._unit))
        _require((value['ActiveState'], value['SubState']) in
                 (('active', 'running'), ('inactive', 'dead'), ('failed', 'failed')),
                 'unknown manager lifecycle')
        _require(value['ControlGroup'] == self._path or
                 (value['ActiveState'] != 'active' and value['ControlGroup'] == ''),
                 'manager service path mismatch')
        for key in kernel.SHOW_FIELDS:
            if key not in ('ActiveState', 'SubState', 'ControlGroup'):
                _require(value[key] == self._actual[key], 'manager identity or properties changed')
        return value

    def observe(self):
        start = time.monotonic()
        _require(self._boot() == self._snapshot['bootId'], 'boot identity changed')
        outside = self._outside()
        before = self._terminal_manager()
        deleted = self._scope()
        if deleted:
            result, proof = 'drained', 'pinned-cgroup2-dentry-deleted'
        else:
            events = _events(self._io.read_at(self._fds[-1], 'cgroup.events', 4096))
            result = 'drained' if events['populated'] == '0' else 'populated'
            proof = 'pinned-cgroup.events'
        _require(before == self._terminal_manager() and deleted == self._scope()
                 and self._boot() == self._snapshot['bootId'] and outside == self._outside(),
                 'identity changed during observation')
        if not deleted:
            _require(events == _events(self._io.read_at(self._fds[-1], 'cgroup.events', 4096)),
                     'cgroup events changed during observation')
        _require(time.monotonic() - start <= 2, 'whole observation timed out')
        return result, proof


class _Observer:
    def __init__(self, root, caller, key, uid, io):
        self._authority = state.Authority(root, expected_uid=uid)
        self._root, self._uid = os.fspath(root), uid
        self._caller, self._key = caller, key
        self._pin = None
        self._pid = os.getpid()
        self._failed = False
        try:
            with self._authority.locked():
                self._authority_id = kernel._identity(os.fstat(self._authority.directory))
                self._lock_id = self._lock_identity(self._authority)
                record = self._authority.recover(caller, key)
                _require(record['permit'] == 'spent' and record['identity'] is not None
                         and record['profile']['name'] == 'inert-fixture',
                         'consumed inert fixture required')
                self._record = {k: copy.deepcopy(v) for k, v in record.items() if k != 'fenced'}
                limits = {k: record['profile']['reservation'][k] for k in kernel.LIMIT_KEYS}
                self._pin = _ServicePin(record['allocationId'], limits, record['deadline'], io)
                self._pin._open()
                _require(self._pin.snapshot == record['identity'], 'authority identity mismatch')
        except BaseException:
            self.close()
            raise

    @staticmethod
    def _lock_identity(authority):
        return kernel._identity(os.stat('ledger.lock', dir_fd=authority.directory,
                                        follow_symlinks=False))

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def close(self):
        if self._pin is not None:
            self._pin.close()
        self._authority.close()

    @contextlib.contextmanager
    def _locked_record(self):
        """Internal composition point; the caller keeps this lock through effects."""
        _require(not self._failed and self._pid == os.getpid(), 'pin unavailable')
        with state.Authority(self._root, expected_uid=self._uid) as current:
            with current.locked():
                _require(kernel._identity(os.fstat(current.directory)) == self._authority_id
                         and self._lock_identity(current) == self._lock_id,
                         'authority replaced')
                record = current.recover(self._caller, self._key)
                _require({k: v for k, v in record.items() if k != 'fenced'} == self._record,
                         'authority generation or record changed')
                _require(record['fenced'] is True, 'authority not fenced')
                yield current, record

    def observe_fenced(self):
        evidence = {'retainedOwnership': True}
        try:
            # Reopen the protected path: the retained authority FD alone cannot
            # detect a replaced authority directory or lifecycle lock.
            with self._locked_record() as (_, record):
                result, proof = self._pin.observe()
                evidence.update({'proof': proof, 'identity': copy.deepcopy(record['identity']),
                                 'allocationId': record['allocationId'],
                                 'generation': record['generation']})
                return {'state': result, 'evidence': evidence, 'retainedOwnership': True}
        except Exception as error:
            # An observed gap cannot later become a recovered-pin receipt.
            if str(error) != 'authority not fenced':
                self._failed = True
            evidence['reason'] = str(error)[:256]
            return {'state': 'unknown', 'evidence': evidence, 'retainedOwnership': True}


def pin_service_for_drain(authorityRoot, caller_id, request_key, *, expected_uid=0,
                          trusted_io=None):
    """Pin an active consumed generation; injected IO is trusted test code only.

    Fencing is read durably under the authority's lifecycle lock on every call.
    This observer never fences, retires, releases, admits or signals anything.
    """
    return _Observer(authorityRoot, caller_id, request_key, expected_uid,
                     _NativeIO() if trusted_io is None else trusted_io)
