"""Internal blocked-bootstrap barrier for the inert whole-job fixture.

The root service parent observes the manager outside PIDNS. Only a reviewed
in-process integrator supplies spawn_blocked and the namespace helper's caller.
This module neither executes payloads nor owns cleanup, drain or retirement.
Test seams are trusted Python objects, never caller JSON or proof booleans.
"""
import copy
import importlib.util
import math
import os
from pathlib import Path
import re
import select
import sys
import time


def _module(name):
    spec = importlib.util.spec_from_file_location(name.replace('-', '_'), Path(__file__).with_name(name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


state = _module('worker-job-state')
MAX_PROCESSES = 256
MAX_DEPTH = 64
READY = b'READY\n'
GO = b'GO\n'


def _require(ok, reason):
    state.require(ok, reason)


def _end(timeout):
    _require(type(timeout) in (int, float) and math.isfinite(timeout)
             and 0 < timeout <= 30, 'invalid-bootstrap-timeout')
    return time.monotonic() + timeout


def _receive(fd, expected, end, *, eof=True):
    """Read a fixed frame; GO additionally requires exclusive-writer EOF."""
    raw = bytearray()
    while True:
        left = end - time.monotonic()
        _require(left > 0, 'bootstrap-timeout')
        ready, _, _ = select.select([fd], [], [], left)
        _require(ready, 'bootstrap-timeout')
        part = os.read(fd, len(expected) + 1 - len(raw))
        if not part:
            _require(raw == expected, 'invalid-bootstrap-frame')
            return
        raw.extend(part)
        _require(len(raw) <= len(expected) and expected.startswith(raw),
                 'invalid-bootstrap-frame')
        if not eof and raw == expected:
            return


def _close(fd):
    if fd is not None:
        os.close(fd)


def namespace_helper(ready_write_fd, go_read_fd, *, timeout=5, _check_identity=None):
    """Trusted PID1 calls this before any untrusted code; return authorizes once.

    Caller retains its existing isolation/credential-drop/payload execution flow.
    That flow must use close_fds=True and must never catch refusal and execute.
    No manager calls run here. The identity seam exists for offline tests only.
    """
    try:
        end = _end(timeout)
        if _check_identity is None:
            _require(sys.platform == 'linux' and os.getpid() == 1
                     and os.getuid() == 0 and os.geteuid() == 0,
                     'root-namespace-pid1-required')
        else:
            _check_identity()
        _require(ready_write_fd != go_read_fd, 'invalid-control-descriptors')
        os.set_inheritable(ready_write_fd, False)
        os.set_inheritable(go_read_fd, False)
        _require(os.write(ready_write_fd, READY) == len(READY), 'short-ready-write')
        _close(ready_write_fd)
        ready_write_fd = None
        _receive(go_read_fd, GO, end)
    finally:
        _close(ready_write_fd)
        _close(go_read_fd)


def _pid(value):
    _require(type(value) is int and 0 < value <= 2147483647, 'invalid-process-id')
    return value


def _numbers(raw):
    _require(type(raw) is str and re.fullmatch(r'[0-9]+(?:[ \t]+[0-9]+)*', raw),
             'invalid-proc-numbers')
    return tuple(int(n) for n in raw.split())


class _NativeProc:
    """Bounded fixed proc reads. No arbitrary path or control operation API."""

    def __init__(self):
        _require(sys.platform == 'linux' and os.getuid() == 0 and os.geteuid() == 0,
                 'linux-root-parent-required')

    @staticmethod
    def _read(pid, name, maximum=16384):
        _pid(pid)
        _require(name in ('stat', 'status', 'cgroup', 'task/' + str(pid) + '/children'),
                 'invalid-proc-field')
        fd = os.open('/proc/' + str(pid) + '/' + name,
                     os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            raw = bytearray()
            while len(raw) <= maximum:
                part = os.read(fd, maximum + 1 - len(raw))
                if not part:
                    return raw.decode('ascii').strip()
                raw.extend(part)
            raise state.Refused('proc-read-too-large')
        finally:
            os.close(fd)

    def snapshot(self, pid):
        _pid(pid)
        before = self._read(pid, 'stat')
        fields = before[before.rfind(')') + 2:].split()
        _require(before.startswith(str(pid) + ' (') and len(fields) >= 20,
                 'invalid-proc-stat')
        ppid, start = _numbers(fields[1])[0], _numbers(fields[19])[0]
        status = {}
        for line in self._read(pid, 'status').splitlines():
            key, sep, value = line.partition(':')
            if key in ('Uid', 'NSpid'):
                _require(sep and key not in status, 'invalid-proc-status')
                status[key] = _numbers(value.strip())
        _require(set(status) == {'Uid', 'NSpid'}, 'missing-proc-status')
        ns = os.stat('/proc/' + str(pid) + '/ns/pid')
        cgroup = self._read(pid, 'cgroup')
        after = self._read(pid, 'stat')
        # Ignore CPU counters, but require identity and parent to remain stable.
        after_fields = after[after.rfind(')') + 2:].split()
        _require(after.startswith(str(pid) + ' (') and len(after_fields) >= 20
                 and after_fields[1] == fields[1] and after_fields[19] == fields[19]
                 and fields[0] not in ('Z', 'X') and after_fields[0] not in ('Z', 'X'),
                 'process-identity-changed')
        return {'pid': pid, 'ppid': ppid, 'startTicks': start, 'uids': status['Uid'],
                'nspids': status['NSpid'], 'namespace': (ns.st_dev, ns.st_ino),
                'cgroup': cgroup}

    def children(self, pid):
        raw = self._read(pid, 'task/' + str(pid) + '/children', 4096)
        result = _numbers(raw) if raw else ()
        _require(len(result) <= MAX_PROCESSES, 'too-many-bootstrap-processes')
        return result


def _root_process(snapshot, pid, cgroup):
    _require(type(snapshot) is dict and snapshot.get('pid') == _pid(pid)
             and type(snapshot.get('startTicks')) is int and snapshot['startTicks'] > 0
             and snapshot.get('uids') == (0, 0, 0, 0)
             and snapshot.get('cgroup') == '0::' + cgroup,
             'bootstrap-process-mismatch')
    nspids = snapshot.get('nspids')
    ns = snapshot.get('namespace')
    _require(type(nspids) is tuple and 0 < len(nspids) <= MAX_DEPTH
             and nspids[0] == pid and all(type(n) is int and n > 0 for n in nspids)
             and type(ns) is tuple and len(ns) == 2
             and all(type(n) is int and n >= 0 for n in ns), 'invalid-process-namespace')


def _child(proc, wrapper, parent, cgroup):
    """Find one independently observed private PID1 under the owned wrapper."""
    queue = [(wrapper['pid'], None, 0)]
    seen, observed, candidates = set(), {}, []
    while queue:
        pid, ancestor, depth = queue.pop(0)
        _require(pid not in seen and len(seen) < MAX_PROCESSES and depth < MAX_DEPTH,
                 'invalid-bootstrap-descendants')
        seen.add(pid)
        snap = proc.snapshot(_pid(pid))
        _root_process(snap, pid, cgroup)
        _require(snap['ppid'] == (parent['pid'] if ancestor is None else ancestor),
                 'bootstrap-not-owned-descendant')
        if ancestor is None:
            _require(snap == wrapper, 'wrapper-identity-changed')
        observed[pid] = snap
        if (snap['namespace'] != parent['namespace']
                and len(snap['nspids']) == len(parent['nspids']) + 1
                and snap['nspids'][-1] == 1):
            candidates.append(snap)
        children = proc.children(pid)
        _require(type(children) in (tuple, list) and len(children) <= MAX_PROCESSES,
                 'invalid-bootstrap-descendants')
        queue.extend((child, pid, depth + 1) for child in children)
    _require(len(candidates) == 1, 'private-pid1-not-found')
    # Re-read every link; PID reuse/reparenting fails closed.
    _require(all(proc.snapshot(pid) == snap for pid, snap in observed.items()),
             'bootstrap-child-identity-changed')
    return candidates[0]


def release_job(authority, caller_id, request_key, *, spawn_blocked,
                pin_current_service=None, proc=None, timeout=5):
    """Consume and release one inert fixture; return evidence, never readiness.

    spawn_blocked(ready_write_fd, go_read_fd) is trusted fixed code. It returns
    its directly owned Popen wrapper, with pid and poll(). It must use
    close_fds=True, pass_fds=(ready_write_fd, go_read_fd), never fork without
    exec, and never retain/duplicate control ends. No caller-supplied argv.
    On every exception the caller still owns wrapper cleanup and allocation.
    The parent never kills by an observed PID and never rearms a permit.
    """
    end = _end(timeout)
    record = authority.recover(caller_id, request_key)
    _require(record['profile']['name'] == 'inert-fixture', 'fixture-profile-required')
    _require(not record['fenced'] and record['permit'] == 'armed', 'permission-not-consumable')
    _require(time.time() < record['deadline'], 'deadline-expired')
    probe = pin_current_service or _module('worker-job-kernel').pin_current_service
    proc = _NativeProc() if proc is None else proc
    limits = {key: record['profile']['reservation'][key] for key in
              ('cpuQuotaPercent', 'memoryMaxBytes', 'tasksMax', 'runtimeMaxSeconds')}
    with probe(record['allocationId'], copy.deepcopy(limits), record['deadline']) as pin:
        identity = copy.deepcopy(state.identity(pin.snapshot))
        _require(identity['cgroupPath'] == '/system.slice/orq-worker-fixture-'
                 + record['allocationId'] + '.service', 'fixture-unit-mismatch')
        pin.verify_current()
        parent = proc.snapshot(os.getpid())
        _root_process(parent, os.getpid(), identity['cgroupPath'])
        ready_read = ready_write = go_read = go_write = None
        try:
            ready_read, ready_write = os.pipe()
            go_read, go_write = os.pipe()
            for fd in (ready_read, ready_write, go_read, go_write):
                os.set_inheritable(fd, False)
            wrapper = spawn_blocked(ready_write, go_read)
            _close(ready_write)
            ready_write = None
            _close(go_read)
            go_read = None
            _pid(wrapper.pid)
            wrapper_snapshot = proc.snapshot(wrapper.pid)
            _root_process(wrapper_snapshot, wrapper.pid, identity['cgroupPath'])
            _require(wrapper.poll() is None, 'bootstrap-wrapper-exited')
            _receive(ready_read, READY, end, eof=False)
            _close(ready_read)
            ready_read = None
            child = _child(proc, wrapper_snapshot, parent, identity['cgroupPath'])
            with authority.locked():
                _require(authority.recover(caller_id, request_key) == record,
                         'bootstrap-request-changed')
                def verify():
                    _require(time.monotonic() < end, 'bootstrap-timeout')
                    _require(time.time() < record['deadline'], 'deadline-expired')
                    pin.verify_current()
                    _require(pin.snapshot == identity, 'bootstrap-kernel-identity-changed')
                    _require(proc.snapshot(parent['pid']) == parent, 'parent-identity-changed')
                    _require(wrapper.poll() is None, 'bootstrap-wrapper-exited')
                    _require(_child(proc, wrapper_snapshot, parent, identity['cgroupPath']) == child,
                             'bootstrap-child-identity-changed')
                    _require(time.monotonic() < end, 'bootstrap-timeout')
                    _require(time.time() < record['deadline'], 'deadline-expired')
                verify()
                authority.consume_launch(record, copy.deepcopy(identity))
                # Lost consume response or any subsequent uncertainty remains spent.
                verify()
                _require(os.write(go_write, GO) == len(GO), 'short-go-write')
                _close(go_write)
                go_write = None
                return {'allocationId': record['allocationId'], 'generation': record['generation'],
                        'identity': identity, 'childPid': child['pid'],
                        'childStartTicks': child['startTicks'], 'release': 'sent'}
        finally:
            for fd in (ready_read, ready_write, go_read, go_write):
                _close(fd)
