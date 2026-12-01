"""Callable, create-once release snapshot. No CLI or readiness certification.

All arguments belong to the trusted root recipe, never job config. One snapshot
is shared per host. expected_uid and clock are offline test seams. Failures leave
the partial snapshot in place and never authorize cleanup or retry at that name.
The caller supplies a local filesystem: deadlines are checked between bounded
operations, and cannot interrupt a blocked kernel filesystem call. GNU closure,
bootstrap, mount policy and native qualification belong to root integration.
"""

from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import math
import os
import re
import stat
import time


class RuntimeSealError(RuntimeError):
    """The snapshot is unusable; retain any partial target for reconciliation."""


@dataclass(frozen=True)
class Manifest:
    files: int
    bytes: int
    sha256: str


@dataclass(frozen=True)
class Limits:
    entries: int
    bytes: int
    seconds: float
    depth: int = 64


@dataclass(frozen=True)
class SnapshotObservation:
    device: int
    inode: int
    files: int
    bytes: int
    entries: int
    manifest_sha256: str


def _require(ok, message):
    if not ok:
        raise RuntimeSealError(message)


def _name(name):
    _require(type(name) is str and len(name) <= 255 and name not in ('.', '..')
             and re.fullmatch(r'[A-Za-z0-9_.@+,$\-]+', name) is not None,
             'unsafe path component')


def _parts(path):
    _require(type(path) is str and path.startswith('/') and path != '/',
             'expected normalized absolute directory')
    parts = path[1:].split('/')
    for part in parts:
        _name(part)
    _require(len(parts) <= 64, 'directory path too deep')
    return parts


def _identity(info):
    return info.st_dev, info.st_ino


def _version(info):
    return (_identity(info), info.st_mode, info.st_uid, info.st_gid,
            info.st_nlink, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


_DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
_FILE = os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK


@contextmanager
def _directory_path(path, uid, protected):
    """Keep every ancestor fd open and recheck its binding before success."""
    parts = _parts(path)
    fds = [os.open('/', _DIR)]
    try:
        for part in parts:
            fds.append(os.open(part, _DIR, dir_fd=fds[-1]))

        def check():
            for i, fd in enumerate(fds):
                info = os.fstat(fd)
                _require(stat.S_ISDIR(info.st_mode), 'directory changed type')
                if protected:
                    _require(info.st_uid in (0, uid) and info.st_mode & 0o022 == 0,
                             'unprotected target ancestry')
                if i:
                    bound = os.stat(parts[i - 1], dir_fd=fds[i - 1], follow_symlinks=False)
                    _require(_identity(bound) == _identity(info), 'directory binding changed')
            if protected:
                _require(os.fstat(fds[-1]).st_uid == uid, 'target parent owner mismatch')

        check()
        yield fds[-1], check, frozenset(_identity(os.fstat(fd)) for fd in fds)
    finally:
        for fd in reversed(fds):
            os.close(fd)


def seal_runtime(source_root, trusted_parent, snapshot_name, manifest, limits, *,
                 executable_paths=(), expected_uid=0, clock=time.monotonic):
    """Copy and seal one pinned release; return observations only after fsync.

    Manifest hashes sorted ``relative_path size file_sha256`` lines joined with
    newline, WITHOUT a final newline. executable_paths is an exact recipe tuple
    of regular-file paths. Every other file becomes 0444; directories become
    0555. No executable mode is inferred from the mutable source.
    """
    _name(snapshot_name)
    _parts(source_root)
    _parts(trusted_parent)
    _require(type(expected_uid) is int and 0 <= expected_uid < 2**32
             and os.geteuid() == expected_uid, 'root recipe authority mismatch')
    _require(type(manifest) is Manifest and type(limits) is Limits, 'invalid recipe records')
    _require(type(limits.entries) is int and 1 <= limits.entries <= 100000
             and type(limits.bytes) is int and 0 <= limits.bytes <= 2**31
             and type(limits.depth) is int and 1 <= limits.depth <= 64
             and type(limits.seconds) in (int, float) and math.isfinite(limits.seconds)
             and 0 < limits.seconds <= 3600, 'invalid snapshot limits')
    _require(type(manifest.files) is int and 0 <= manifest.files <= limits.entries
             and type(manifest.bytes) is int and 0 <= manifest.bytes <= limits.bytes
             and type(manifest.sha256) is str
             and re.fullmatch(r'[0-9a-f]{64}', manifest.sha256) is not None,
             'invalid pinned manifest')
    _require(type(executable_paths) is tuple and len(executable_paths) <= manifest.files,
             'invalid executable recipe')
    for path in executable_paths:
        _require(type(path) is str and len(path) <= 4096, 'invalid executable path')
        for part in path.split('/'):
            _name(part)
    executable = set(executable_paths)
    _require(len(executable) == len(executable_paths), 'duplicate executable path')
    deadline = clock() + limits.seconds
    entries = total = 0
    records = []
    seen_executable = set()

    def tick():
        _require(clock() < deadline, 'snapshot deadline exceeded')

    def binding(fd, parent, name, original):
        _require(_version(os.fstat(fd)) == _version(original)
                 and _version(os.stat(name, dir_fd=parent, follow_symlinks=False)) == _version(original),
                 'source changed during copy')

    def walk(src, dst, prefix, depth):
        nonlocal entries, total
        tick()
        _require(depth <= limits.depth, 'snapshot depth exceeded')
        before = os.fstat(src)
        with os.scandir(src) as children:
            for child in children:
                tick()
                entries += 1
                _require(entries <= limits.entries, 'snapshot entry limit exceeded')
                _name(child.name)
                path = prefix + child.name
                _require(len(path) <= 4096, 'snapshot path too long')
                info = os.stat(child.name, dir_fd=src, follow_symlinks=False)
                _require(info.st_dev == before.st_dev, 'source mount boundary')
                if stat.S_ISDIR(info.st_mode):
                    source = os.open(child.name, _DIR, dir_fd=src)
                    try:
                        binding(source, src, child.name, info)
                        os.mkdir(child.name, 0o700, dir_fd=dst)
                        target = os.open(child.name, _DIR, dir_fd=dst)
                        try:
                            walk(source, target, path + '/', depth + 1)
                            binding(source, src, child.name, info)
                            os.fchmod(target, 0o555)
                            os.fsync(target)
                        finally:
                            os.close(target)
                    finally:
                        os.close(source)
                else:
                    _require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1,
                             'source must contain only directories and exclusive regular files')
                    _require(info.st_size <= min(limits.bytes, manifest.bytes) - total,
                             'snapshot byte limit exceeded')
                    source = os.open(child.name, os.O_RDONLY | _FILE, dir_fd=src)
                    try:
                        binding(source, src, child.name, info)
                        target = os.open(child.name, os.O_RDWR | os.O_CREAT | os.O_EXCL | _FILE,
                                         0o600, dir_fd=dst)
                        try:
                            remaining = info.st_size
                            while remaining:
                                tick()
                                data = os.read(source, min(1024 * 1024, remaining))
                                _require(bool(data), 'source truncated during copy')
                                remaining -= len(data)
                                view = memoryview(data)
                                while view:
                                    tick()
                                    written = os.write(target, view)
                                    _require(written > 0, 'snapshot write made no progress')
                                    view = view[written:]
                            _require(os.read(source, 1) == b'', 'source grew during copy')
                            binding(source, src, child.name, info)
                            os.fchmod(target, 0o555 if path in executable else 0o444)
                            os.fsync(target)
                            # Hash the copied inode, not the mutable source buffer.
                            os.lseek(target, 0, os.SEEK_SET)
                            digest = hashlib.sha256()
                            copied = 0
                            while True:
                                tick()
                                data = os.read(target, min(1024 * 1024, info.st_size - copied + 1))
                                if not data:
                                    break
                                copied += len(data)
                                _require(copied <= info.st_size, 'snapshot length changed')
                                digest.update(data)
                            sealed = os.fstat(target)
                            _require(copied == info.st_size and sealed.st_uid == expected_uid
                                     and sealed.st_nlink == 1 and sealed.st_mode & 0o222 == 0,
                                     'snapshot file is not sealed')
                            records.append((path, copied, digest.hexdigest()))
                            if path in executable:
                                seen_executable.add(path)
                            total += copied
                        finally:
                            os.close(target)
                    finally:
                        os.close(source)
        _require(_version(before) == _version(os.fstat(src)), 'source directory changed during copy')
        _require(os.fstat(dst).st_uid == expected_uid, 'snapshot directory owner mismatch')

    with _directory_path(source_root, expected_uid, False) as (src, check_source, _), \
            _directory_path(trusted_parent, expected_uid, True) as (parent, check_parent, ancestry):
        tick()
        check_source()
        check_parent()
        _require(_identity(os.fstat(src)) not in ancestry, 'source/destination ancestry overlap')
        os.mkdir(snapshot_name, 0o700, dir_fd=parent)  # EEXIST is final, including partial retries.
        target = os.open(snapshot_name, _DIR, dir_fd=parent)
        try:
            identity = os.fstat(target)
            os.fsync(parent)
            walk(src, target, '', 0)
            digest = hashlib.sha256('\n'.join(f'{p} {n} {h}' for p, n, h in sorted(records)).encode('utf-8')).hexdigest()
            _require((len(records), total, digest) == (manifest.files, manifest.bytes, manifest.sha256),
                     'copied manifest mismatch')
            _require(seen_executable == executable, 'executable recipe path missing')
            check_source()
            check_parent()
            _require(_identity(os.stat(snapshot_name, dir_fd=parent, follow_symlinks=False)) == _identity(identity),
                     'snapshot binding changed')
            os.fchmod(target, 0o555)
            os.fsync(target)
            os.fsync(parent)
            check_parent()
            tick()
            return SnapshotObservation(identity.st_dev, identity.st_ino, len(records), total, entries, digest)
        finally:
            os.close(target)
