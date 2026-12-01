"""Callable persistent-image adapter. No CLI, readiness or release authority.

Only a fresh empty filesystem (or empty root-owned lost+found) is accepted.
Existing workload files require a separate safe population design. Failures keep
all image/allocation ownership; this module never deletes an image. Native
mounting, exhaustion and source-crash behavior still require qualification.
operations is trusted in-process test injection, never a request/config field.
"""

from contextlib import ExitStack
from dataclasses import replace
import errno
import fcntl
import importlib.util
import os
import pathlib
import re
import stat
import struct
import sys
import time


def _local(name, filename):
    if name not in sys.modules:
        spec = importlib.util.spec_from_file_location(name, pathlib.Path(__file__).with_name(filename))
        module = importlib.util.module_from_spec(spec)
        sys.modules[name] = module
        try:
            spec.loader.exec_module(module)
        except BaseException:
            del sys.modules[name]
            raise
    return sys.modules[name]


images = _local('orq_worker_job_storage', 'worker-job-storage.py')
native = _local('orq_native_storage', 'native-storage.py')
require = native.require
_LOOP_INFO = struct.Struct('=QQQQQIIII64s64s32sQQ')


class NativeOperations:
    expected_uid = 0

    def authority(self):
        require(sys.platform == 'linux' and os.geteuid() == 0,
                'persistent image namespace requires Linux root authority')
        for tool in ('/usr/sbin/losetup', '/usr/bin/mount', '/usr/bin/umount'):
            fd = native.trusted_file(tool)
            os.close(fd)

    def run(self, argv, *, pass_fds=()):
        return native.command(argv, pass_fds=pass_fds).stdout

    def open_loop(self, path):
        require(re.fullmatch(r'/dev/loop[0-9]+', path) is not None, 'invalid loop path; retained')
        fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK)
        try:
            info = os.fstat(fd)
            require(stat.S_ISBLK(info.st_mode) and os.major(info.st_rdev) == 7
                    and os.minor(info.st_rdev) == int(path[9:]), 'loop device identity mismatch; retained')
            return fd
        except BaseException:
            os.close(fd)
            raise

    def verify_loop_path(self, path, fd):
        observed, pinned = os.lstat(path), os.fstat(fd)
        require(stat.S_ISBLK(observed.st_mode) and
                (observed.st_dev, observed.st_ino, observed.st_rdev) ==
                (pinned.st_dev, pinned.st_ino, pinned.st_rdev),
                'loop device path identity changed; retained')

    def loop_info(self, fd):
        data = fcntl.ioctl(fd, 0x4C05, bytes(_LOOP_INFO.size))  # LOOP_GET_STATUS64
        values = _LOOP_INFO.unpack(data)
        return dict(device=values[0], inode=values[1], offset=values[3],
                    size=values[4], number=values[5], encryption=values[6],
                    key_size=values[7], flags=values[8], rdev=os.fstat(fd).st_rdev)

    def detach_loop(self, fd):
        # LOOP_CLR_FD targets the verified open device, never a reselected path.
        fcntl.ioctl(fd, 0x4C01, 0)

    def associations(self, identity):
        found = []
        with os.scandir('/sys/class/block') as entries:
            for index, item in enumerate(entries):
                require(index < 4096, 'block device scan exceeds bound; retained')
                if re.fullmatch(r'loop[0-9]+', item.name) is None:
                    continue
                fd = self.open_loop('/dev/' + item.name)
                try:
                    try:
                        info = self.loop_info(fd)
                    except OSError as error:
                        if error.errno == errno.ENXIO:
                            continue
                        raise
                    if (info['device'], info['inode']) == (identity.image_dev, identity.image_ino):
                        found.append('/dev/' + item.name)
                finally:
                    os.close(fd)
        return found

    def wait_detached(self, identity):
        # LOOP_CLR_FD may queue destruction after the final reference closes.
        deadline = time.monotonic() + 2
        for _ in range(101):
            if not self.associations(identity):
                return
            require(time.monotonic() < deadline, 'image remains attached; retained')
            time.sleep(.02)
        raise native.Invalid('image remains attached; retained')

    def superblock(self, fd):
        data = os.pread(fd, 1024, 1024)
        require(len(data) == 1024 and data[56:58] == b'\x53\xef', 'loop ext4 readback mismatch; retained')
        return data

    def mount_entry(self, root):
        def unescape(value):
            return re.sub(r'\\([0-7]{3})', lambda match: chr(int(match[1], 8)), value)
        matches = []
        with open('/proc/self/mountinfo', encoding='ascii') as source:
            data = source.read(1024 * 1024 + 1)
        require(len(data) <= 1024 * 1024, 'mount readback exceeds bound; retained')
        for line in data.splitlines():
            left, right = line.split(' - ', 1)
            fields, tail = left.split(), right.split()
            if unescape(fields[4]) == root:
                matches.append(dict(id=fields[0], device=fields[2], source=unescape(tail[1]),
                                    fs=tail[0], options=set(fields[5].split(',')),
                                    super=set(tail[2].split(',')), root=unescape(fields[3])))
        require(len(matches) == 1, 'ambiguous image mount; retained')
        return matches[0]

    def fresh(self, root):
        info = os.lstat(root)
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022,
                'unsafe image filesystem root; retained')
        entries = os.listdir(root)
        require(entries in ([], ['lost+found']), 'image filesystem is not fresh and empty; retained')
        if entries:
            path = root + '/lost+found'
            info = os.lstat(path)
            require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0
                    and info.st_dev == os.stat(root).st_dev and not info.st_mode & 0o077
                    and not os.listdir(path), 'unsafe lost+found; retained')


class NamespaceImageJob(native.NamespaceJob):
    """Root supplies retained identity, admission and trusted namespace state.

    Use this module's images.Limits/ImageIdentity classes. Reuse native.lifecycle
    and the existing namespace entry authorization/claim outside this adapter.
    A failure is never permission to release allocation or remove source data.
    """

    def __init__(self, state, record, trusted_root, allocation_id, limits, identity, *,
                 backing_budget_bytes=None, operations=None):
        super().__init__(state, record)
        self.ops = NativeOperations() if operations is None else operations
        self.ops.authority()
        self.image_root, self.allocation_id = trusted_root, allocation_id
        self.limits, self.image_identity = limits, identity
        # Extent metadata can change st_blocks without changing file identity.
        # This is an already-reserved observation ceiling, not a host quota.
        self.backing_budget_bytes = identity.physical_bytes if backing_budget_bytes is None else backing_budget_bytes
        require(type(self.backing_budget_bytes) is int
                and limits.bytes <= identity.physical_bytes <= self.backing_budget_bytes <= 2**41,
                'invalid reserved image backing budget')
        self.loop = self.loop_fd = None
        self.drained = self.unmounted = self.detached = False
        self.attempted = self.backing_verified = self.mount_issued = False
        self.handles = ExitStack()
        try:
            images.inspect_image(trusted_root, allocation_id, limits, identity,
                                 expected_uid=self.ops.expected_uid)
            require(record['request']['storage'] == dict(bytes=limits.bytes, inodes=limits.inodes),
                    'image admission differs from namespace storage')
            state_fd, self.recheck_state = self.handles.enter_context(images._root(state, self.ops.expected_uid))
            self.initial_root_fd = os.open('root', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,
                                           dir_fd=state_fd)
            self.handles.callback(os.close, self.initial_root_fd)
            original = os.fstat(self.initial_root_fd)
            require(original.st_uid == self.ops.expected_uid and not original.st_mode & 0o022
                    and [original.st_dev, original.st_ino] == record['rootIdentity'], 'unsafe initial root')
            root_fd, self.recheck_image = self.handles.enter_context(images._root(trusted_root, self.ops.expected_uid))
            self.image_root_fd = root_fd
            self.image_name = allocation_id + '.img'
            self.image_fd = os.open(self.image_name, os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK,
                                    dir_fd=root_fd)
            self.handles.callback(os.close, self.image_fd)
            fcntl.flock(self.image_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self._image()
            self.initial_superblock = os.pread(self.image_fd, 1024, 1024)
        except BaseException:
            self.handles.close()
            raise

    def _image(self):
        self.recheck_state()
        self.recheck_image()
        if not self.mount_issued or self.unmounted:
            observed = images._observe(self.image_fd, self.image_root_fd, self.image_name,
                                       self.allocation_id, self.limits, self.ops.expected_uid)
            require(observed.physical_bytes <= self.backing_budget_bytes,
                    'physical backing exceeds reserved budget; retained')
            require(replace(observed, physical_bytes=self.image_identity.physical_bytes) == self.image_identity,
                    'retained image identity/readback changed')
            return
        # ext4 sets INCOMPAT_RECOVER while its journal is mounted. Geometry,
        # UUID and all other admitted feature bits must remain unchanged.
        info = images._file(self.image_fd, self.image_root_fd, self.image_name, self.ops.expected_uid)
        images._backing(info, self.limits)
        require(info.st_blocks * 512 <= self.backing_budget_bytes,
                'physical backing exceeds reserved budget; retained')
        root = os.fstat(self.image_root_fd)
        identity = self.image_identity
        require((root.st_dev, root.st_ino, info.st_dev, info.st_ino, info.st_size) ==
                (identity.root_dev, identity.root_ino, identity.image_dev, identity.image_ino,
                 identity.image_bytes), 'mounted image identity changed; retained')
        data = os.pread(self.image_fd, 1024, 1024)
        require(len(data) == 1024, 'short mounted image superblock; retained')
        for start, end in ((0,8),(20,28),(32,36),(40,44),(56,58),(76,80),(88,96),(100,120),(336,340)):
            require(data[start:end] == self.initial_superblock[start:end], 'mounted image geometry/UUID changed; retained')
        require(struct.unpack_from('<I', data, 96)[0] in (identity.features[1], identity.features[1] | 4),
                'mounted image features changed; retained')

    def _loop(self):
        self._image()
        require(self.loop_fd is not None, 'loop descriptor missing; retained')
        self.ops.verify_loop_path(self.loop, self.loop_fd)
        info = self.ops.loop_info(self.loop_fd)
        require((info['device'], info['inode'], info['offset'], info['size'], info['number'],
                 info['encryption'], info['key_size'], info['flags']) ==
                (self.image_identity.image_dev, self.image_identity.image_ino, 0, self.limits.bytes,
                 int(self.loop[9:]), 0, 0, 0), 'kernel loop backing mismatch; retained')
        require(self.ops.associations(self.image_identity) == [self.loop], 'image loop collision; retained')
        data = self.ops.superblock(self.loop_fd)
        require(data == os.pread(self.image_fd, 1024, 1024)
                and data[104:120].hex() == self.image_identity.filesystem_uuid,
                'loop superblock/UUID readback mismatch; retained')
        return info

    def mount_backing(self, storage):
        require(self.private_pid and os.getpid() == 1, 'private namespace PID1 required')
        require(not self.attempted, 'persistent image mount cannot be replayed')
        self._image()
        require(storage == dict(bytes=self.limits.bytes, inodes=self.limits.inodes), 'storage admission changed')
        require(not self.ops.associations(self.image_identity), 'image already attached; retained')
        original = os.stat(self.root, follow_symlinks=False)
        require((original.st_dev, original.st_ino) ==
                (os.fstat(self.initial_root_fd).st_dev, os.fstat(self.initial_root_fd).st_ino),
                'initial root path changed')
        self.attempted = True
        output = self.ops.run(['/usr/sbin/losetup', '--find', '--show', '--sizelimit', str(self.limits.bytes),
                               '--sector-size', '512', '--', '/proc/self/fd/' + str(self.image_fd)],
                              pass_fds=(self.image_fd,))
        require(type(output) is bytes and len(output) <= 128, 'invalid loop attachment output; retained')
        self.loop = output.decode('ascii').strip()
        require(re.fullmatch(r'/dev/loop[0-9]+', self.loop) is not None, 'invalid attached loop path; retained')
        self.loop_fd = self.ops.open_loop(self.loop)
        self._loop()
        self.mount_issued = True
        self.ops.run(['/usr/bin/mount', '-t', 'ext4', '-o', 'rw,nodev,nosuid,exec', '--', self.loop, self.root])

    def verify_backing(self, entry, usage, storage):
        info = self._loop()
        observed = self.ops.mount_entry(self.root)
        require(all(observed[key] == entry[key] for key in ('id', 'device', 'fs', 'options', 'super')),
                'mount observation changed; retained')
        require(observed['source'] == self.loop and observed['root'] == '/' and observed['fs'] == 'ext4'
                and {'rw', 'nodev', 'nosuid'} <= observed['options']
                and 'noexec' not in observed['options'] and 'rw' in observed['super'],
                'ext4 mount source/filesystem/options mismatch; retained')
        device = str(os.major(info['rdev'])) + ':' + str(os.minor(info['rdev']))
        root = os.stat(self.root, follow_symlinks=False)
        require(observed['device'] == device and root.st_dev == info['rdev']
                and self.identity == (entry['id'], device, root.st_dev, root.st_ino)
                and (os.fstat(self.pin).st_dev, os.fstat(self.pin).st_ino) == (root.st_dev, root.st_ino),
                'mounted device/inode identity mismatch; retained')
        require(0 < usage.f_blocks * usage.f_frsize <= storage['bytes']
                and 0 < usage.f_files <= storage['inodes'], 'ext4 byte/inode readback exceeds admission; retained')
        self.ops.fresh(self.root)
        self.backing_verified = True

    def drain(self):
        super().drain()
        self.drained = True

    def teardown(self):
        require(self.drained, 'namespace drain unverified; retained')
        if self.detached:
            return
        if self.attempted:
            # A partial mount without the base class's pinned identity is uncertain.
            require(self.bound and self.identity is not None and self.pin is not None,
                    'partial image mount uncertain; retained')
            require(self.backing_verified, 'image mount verification incomplete; retained')
            self._loop()
            super().teardown()
            self.unmounted = True
            before = self._loop()
            self.ops.detach_loop(self.loop_fd)
            try:
                after = self.ops.loop_info(self.loop_fd)
            except OSError as error:
                require(error.errno == errno.ENXIO, 'loop detach readback uncertain; retained')
            else:
                # Other open references defer LOOP_CLR_FD. Only the same exact
                # association with kernel AUTOCLEAR is an acceptable transition.
                require(after == dict(before, flags=4), 'loop deferred detach identity uncertain; retained')
            os.close(self.loop_fd)
            self.loop_fd = None
            self.ops.wait_detached(self.image_identity)
            self.detached = True
        self.handles.close()
