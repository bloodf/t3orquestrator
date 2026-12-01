"""Trusted inert service entry, callable only; no launcher or production CLI.

The marker lives in the authority directory, not in retained source storage.
This proves no worker readiness, source persistence, drain or release property.
Only trusted test code may inject ownership or the kernel pin implementation.
"""
import copy
import importlib.util
import os
from pathlib import Path
import re
import time


def _module(name):
    spec = importlib.util.spec_from_file_location(name.replace('-', '_'), Path(__file__).with_name(name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


state = _module('worker-job-state')
MAX_MARKER = 4096


def fixture_unit(allocation_id):
    state.require(type(allocation_id) is str and re.fullmatch(r'[0-9a-f]{32}', allocation_id),
                  'invalid-allocation-id')
    return 'orq-worker-fixture-' + allocation_id + '.service'


def marker_basename(allocation_id):
    fixture_unit(allocation_id)
    return 'fixture-' + allocation_id + '.json'


def execute_fixture(authorityRoot, caller_id, request_key, *, expected_uid=0, pin_current_service=None):
    """Consume one armed request and fsync one fixed marker under the fence lock.

    The caller and key come from a reviewed root wrapper's known request. A
    recovered snapshot alone never grants launch permission. Probe failures,
    including a missing kernel module, propagate without a synthetic fallback.
    """
    with state.Authority(authorityRoot, expected_uid=expected_uid) as authority:
        with authority.locked():
            record = authority.recover(caller_id, request_key)
            state.require(record['profile']['name'] == 'inert-fixture', 'fixture-profile-required')
            state.require(not record['fenced'] and record['permit'] == 'armed', 'permission-not-consumable')
            state.require(time.time() < record['deadline'], 'deadline-expired')
            allocation_id = record['allocationId']
            unit = fixture_unit(allocation_id)
            limits = {key: record['profile']['reservation'][key] for key in
                      ('cpuQuotaPercent', 'memoryMaxBytes', 'tasksMax', 'runtimeMaxSeconds')}
            probe = pin_current_service
            if probe is None:
                probe = _module('worker-job-kernel').pin_current_service
            with probe(allocation_id, copy.deepcopy(limits), record['deadline']) as pin:
                observed = copy.deepcopy(state.identity(pin.snapshot))
                state.require(observed['cgroupPath'] == '/system.slice/' + unit, 'fixture-unit-mismatch')
                pin.verify_current()
                spent = authority.consume_launch(record, observed)
                # A lost consume response leaves the permit spent and no marker.
                pin.verify_current()
                state.require(time.time() < spent['deadline'], 'deadline-expired')
                state.require(pin.snapshot == observed, 'fixture-identity-changed')
                raw = state.canonical({'protocol': 't3-worker-job-fixture-v1',
                                       'allocationId': allocation_id, 'generation': spent['generation'],
                                       'identity': observed, 'unit': unit}) + b'\n'
                state.require(len(raw) <= MAX_MARKER, 'fixture-marker-too-large')
                name = marker_basename(allocation_id)
                fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                             0o600, dir_fd=authority.directory)
                try:
                    state.metadata(os.fstat(fd), authority.owner)
                    with os.fdopen(fd, 'wb', closefd=False) as stream:
                        stream.write(raw)
                        stream.flush()
                        os.fsync(fd)
                    os.fsync(authority.directory)
                finally:
                    os.close(fd)
                return {'allocationId': allocation_id, 'generation': spent['generation'], 'marker': name}
