"""Bounded read-only tree equality observations; never cleanup authorization."""
from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import math
import os
import stat
import time


@dataclass(frozen=True)
class Limits:
    entries: int
    bytes: int
    seconds: float


class Refused(ValueError):
    pass


def require(ok, reason):
    if not ok:
        raise Refused(reason)


def identity(info):
    return info.st_dev, info.st_ino


def stamp(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_gid,
            info.st_nlink, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK


@contextmanager
def root(path, uid):
    require(type(path) is str and len(os.fsencode(path)) <= 4096 and path.startswith('/') and path != '/' and
            all(p not in ('', '.', '..') for p in path[1:].split('/')),
            'root-must-be-normalized-absolute')
    fds = [os.open('/', FLAGS | os.O_DIRECTORY)]
    edges = []
    try:
        for part in path[1:].split('/'):
            parent = fds[-1]
            before = os.stat(part, dir_fd=parent, follow_symlinks=False)
            fd = os.open(part, FLAGS | os.O_DIRECTORY, dir_fd=parent)
            fds.append(fd)
            info = os.fstat(fd)
            require(identity(before) == identity(info), 'root-replaced')
            require(info.st_uid in (0, uid) and info.st_mode & 0o022 == 0,
                    'unprotected-root-or-ancestor')
            edges.append((parent, part, fd, (info.st_uid, info.st_mode)))
        require(os.fstat(fds[-1]).st_uid == uid, 'wrong-root-owner')
        def recheck():
            for parent, part, fd, protection in edges:
                current = os.fstat(fd)
                require((current.st_uid, current.st_mode) == protection, 'root-protection-changed')
                require(identity(os.fstat(fd)) == identity(os.stat(
                    part, dir_fd=parent, follow_symlinks=False)), 'root-replaced')
        yield fds[-1], recheck
        recheck()
    finally:
        for fd in reversed(fds):
            os.close(fd)


class Budget:
    def __init__(self, limits):
        require(isinstance(limits, Limits) and type(limits.entries) is int and
                type(limits.bytes) is int and limits.entries > 0 and limits.bytes > 0
                and type(limits.seconds) in (int, float) and
                math.isfinite(limits.seconds) and limits.seconds > 0, 'invalid-limits')
        self.limits = limits
        self.deadline = time.monotonic() + limits.seconds
        self.entries = self.bytes = 0

    def check(self, entries=0, size=0):
        self.entries += entries
        self.bytes += size
        require(time.monotonic() < self.deadline, 'time-limit')
        require(self.entries <= self.limits.entries, 'entry-limit')
        require(self.bytes <= self.limits.bytes, 'byte-limit')


def scan(fd, budget):
    records, versions, objects, groups = {}, {}, set(), {}

    def visit(directory, path, depth):
        require(depth <= 128, 'depth-limit')
        budget.check(entries=1, size=len(os.fsencode(path)))
        before = os.fstat(directory)
        objects.add(identity(before))
        records[path] = {'type': 'directory', 'mode': stat.S_IMODE(before.st_mode)}
        versions[path] = stamp(before)
        # scandir streams entries, rather than allocating an unbounded listdir.
        with os.scandir(directory) as entries:
            for entry in entries:
                budget.check(entries=1, size=len(os.fsencode(entry.name)))
                name = entry.name
                rel = name if path == '.' else path + '/' + name
                info = os.stat(name, dir_fd=directory, follow_symlinks=False)
                versions[rel] = stamp(info)
                mode = stat.S_IMODE(info.st_mode)
                if stat.S_ISDIR(info.st_mode):
                    child = os.open(name, FLAGS | os.O_DIRECTORY, dir_fd=directory)
                    try:
                        require(stamp(info) == stamp(os.fstat(child)), 'directory-race')
                        visit(child, rel, depth + 1)
                    finally:
                        os.close(child)
                elif stat.S_ISREG(info.st_mode):
                    objects.add(identity(info))
                    groups.setdefault(identity(info), []).append(rel)
                    child = os.open(name, FLAGS, dir_fd=directory)
                    try:
                        require(stamp(info) == stamp(os.fstat(child)), 'file-race')
                        digest = hashlib.sha256()
                        count = 0
                        while True:
                            budget.check()
                            data = os.read(child, min(65536, budget.limits.bytes - budget.bytes + 1))
                            if not data:
                                break
                            budget.check(size=len(data))
                            count += len(data)
                            digest.update(data)
                        require(count == info.st_size and stamp(info) == stamp(os.fstat(child)),
                                'file-mutated')
                        records[rel] = {'type': 'file', 'mode': mode,
                                        'bytes': count, 'sha256': digest.hexdigest()}
                    finally:
                        os.close(child)
                elif stat.S_ISLNK(info.st_mode):
                    objects.add(identity(info))
                    groups.setdefault(identity(info), []).append(rel)
                    target = os.readlink(name, dir_fd=directory)
                    budget.check(size=len(os.fsencode(target)))
                    records[rel] = {'type': 'symlink', 'mode': mode, 'target': target}
                else:
                    raise Refused('special-node')
                require(stamp(info) == stamp(os.stat(name, dir_fd=directory,
                                                    follow_symlinks=False)), 'entry-mutated')
        require(stamp(before) == stamp(os.fstat(directory)), 'directory-mutated')

    visit(fd, '.', 0)
    for paths in groups.values():
        budget.check()
        representative = min(paths)
        for path in paths:
            budget.check()
            records[path]['hardlinkGroup'] = representative
            require(versions[path][5] == len(paths), 'hardlink-outside-tree')
    budget.check()
    return records, versions, objects



def equal_maps(first, second, budget):
    if len(first) != len(second):
        return False
    for key, value in first.items():
        budget.check()
        if key not in second or value != second[key]:
            return False
    return True


def equal_scans(first, second, budget):
    return (equal_maps(first[0], second[0], budget) and
            equal_maps(first[1], second[1], budget) and first[2] == second[2])


def attest(source_root, exported_root, limits, *, expected_uid=0):
    """Return VERIFIED equality evidence or UNKNOWN. Neither authorizes cleanup.

    Caller must freeze the source and independently own the export. Scans are
    non-atomic; concurrent mutation can escape detection. Limits are cooperative.
    Permission modes, paths, file bytes, symlinks and hardlinks are compared;
    ACLs, xattrs, timestamps, ownership and remote durability are not attested.
    """
    try:
        budget = Budget(limits)
        require(type(expected_uid) is int and expected_uid >= 0, 'invalid-owner')
        require(type(source_root) is str and type(exported_root) is str, 'invalid-roots')
        require(source_root != exported_root and
                not source_root.startswith(exported_root + '/') and
                not exported_root.startswith(source_root + '/'), 'overlapping-roots')
        with root(source_root, expected_uid) as (source, source_check), \
                root(exported_root, expected_uid) as (exported, export_check):
            first = scan(source, budget)
            other = scan(exported, budget)
            require(not first[2] & other[2], 'shared-filesystem-objects')
            require(equal_maps(first[0], other[0], budget), 'tree-mismatch')
            require(equal_scans(first, scan(source, budget), budget), 'source-mutated')
            require(equal_scans(other, scan(exported, budget), budget), 'export-mutated')
            source_check()
            export_check()
            budget.check()
            return {'status': 'VERIFIED', 'protocol': 'source-export-equality-v1',
                    'source': source_root, 'exported': exported_root,
                    'manifest': first[0], 'cleanup_authorized': False}
    except (OSError, ValueError, OverflowError, RecursionError) as error:
        return {'status': 'UNKNOWN', 'reason': str(error), 'cleanup_authorized': False}
