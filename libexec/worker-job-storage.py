"""Persistent ext4 fixture images. No CLI, mounting, resizing or reclamation.

The root authority must durably reserve storage BEFORE create_image. An error
never authorizes releasing that reservation, retrying creation or deleting an
image. This component supplies observations, not launch/readiness receipts.
expected_uid and runner are trusted in-process fixture seams, never user input.
"""

from contextlib import contextmanager
from dataclasses import dataclass
import os
import re
import stat
import struct
import subprocess
import sys


class ImageError(RuntimeError):
    """Ownership remains held; the caller must reconcile any uncertain effects."""


@dataclass(frozen=True)
class Limits:
    bytes: int
    inodes: int


@dataclass(frozen=True)
class ImageIdentity:
    allocation_id: str
    root_dev: int
    root_ino: int
    image_dev: int
    image_ino: int
    image_bytes: int
    physical_bytes: int
    filesystem_bytes: int
    filesystem_inodes: int
    block_size: int
    inode_size: int
    features: tuple
    filesystem_uuid: str


def _require(condition, message):
    if not condition:
        raise ImageError(message)


def _validate(allocation_id, limits, expected_uid):
    _require(type(allocation_id) is str and
             re.fullmatch(r"[0-9a-f]{32}", allocation_id) is not None,
             "allocation_id must be 32 lowercase hex characters")
    _require(type(expected_uid) is int and 0 <= expected_uid < 2**32 - 1,
             "invalid expected_uid")
    _require(type(limits) is Limits, "Limits required")
    _require(type(limits.bytes) is int and
             8 * 1024**2 <= limits.bytes <= 1024**4 and limits.bytes % 4096 == 0,
             "image bytes must be aligned, between 8 MiB and 1 TiB")
    _require(type(limits.inodes) is int and
             128 <= limits.inodes <= min(2**32 - 1, limits.bytes // 256),
             "invalid inode admission bound")


def _directory(info, expected_uid, leaf=False):
    _require(stat.S_ISDIR(info.st_mode) and
             info.st_uid in ((expected_uid,) if leaf else (0, expected_uid)) and
             info.st_mode & 0o022 == 0,
             "unprotected image directory or ancestor")


def _same(left, right):
    return (left.st_dev, left.st_ino) == (right.st_dev, right.st_ino)


@contextmanager
def _root(trusted_root, expected_uid):
    _require(type(trusted_root) is str and trusted_root.startswith("/") and
             trusted_root != "/" and
             all(part not in ("", ".", "..") for part in trusted_root[1:].split("/")),
             "trusted_root must be a normalized absolute directory")
    fds = []
    links = []
    try:
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
        fds.append(os.open("/", flags))
        _directory(os.fstat(fds[0]), expected_uid)
        parts = trusted_root[1:].split("/")
        for index, part in enumerate(parts):
            parent = fds[-1]
            child = os.open(part, flags, dir_fd=parent)
            fds.append(child)
            _directory(os.fstat(child), expected_uid, index == len(parts) - 1)
            links.append((parent, part, child))

        def recheck():
            _directory(os.fstat(fds[0]), expected_uid)
            for index, (parent, part, child) in enumerate(links):
                observed = os.stat(part, dir_fd=parent, follow_symlinks=False)
                pinned = os.fstat(child)
                _directory(pinned, expected_uid, index == len(links) - 1)
                _require(_same(observed, pinned), "directory identity changed")

        recheck()
        yield fds[-1], recheck
    finally:
        for fd in reversed(fds):
            os.close(fd)


def _file(fd, root_fd, name, expected_uid):
    info = os.fstat(fd)
    _require(stat.S_ISREG(info.st_mode) and info.st_uid == expected_uid and
             stat.S_IMODE(info.st_mode) == 0o600 and info.st_nlink == 1,
             "image must be an exclusive protected regular file")
    observed = os.stat(name, dir_fd=root_fd, follow_symlinks=False)
    _require(_same(info, observed), "image path identity changed")
    return info


def _backing(info, limits):
    _require(info.st_size == limits.bytes, "image logical length differs from reservation")
    _require(info.st_blocks * 512 >= limits.bytes,
             "image physical backing is not fully reserved")


def _observe(fd, root_fd, name, allocation_id, limits, expected_uid):
    info = _file(fd, root_fd, name, expected_uid)
    _backing(info, limits)
    data = os.pread(fd, 1024, 1024)
    _require(len(data) == 1024, "short ext4 superblock")
    u16 = lambda offset: struct.unpack_from("<H", data, offset)[0]
    u32 = lambda offset: struct.unpack_from("<I", data, offset)[0]
    _require(u16(56) == 0xEF53 and u32(76) == 1, "invalid ext4 magic or revision")
    _require(u32(24) == 2 and u32(20) == 0 and u16(88) == 256,
             "unexpected ext4 block or inode geometry")
    features = (u32(92), u32(96), u32(100))
    _require(features == (4, 0x42, 3), "unexpected ext4 features")
    _require(u32(336) == 0, "ext4 high block count is outside fixed profile")
    blocks, inodes = u32(4), u32(0)
    _require(blocks > 0 and blocks * 4096 <= limits.bytes and
             11 <= inodes <= limits.inodes, "ext4 readback exceeds admitted bounds")
    _require(u32(32) > 0 and u32(40) > 0 and
             u32(40) <= 4096 * 8 and u32(32) <= 4096 * 8,
             "invalid ext4 group geometry")
    uuid = data[104:120]
    _require(uuid != bytes(16), "missing ext4 UUID")
    info = _file(fd, root_fd, name, expected_uid)
    _backing(info, limits)
    root = os.fstat(root_fd)
    # st_size is logical length; st_blocks describes backing allocation only.
    return ImageIdentity(allocation_id, root.st_dev, root.st_ino,
                         info.st_dev, info.st_ino, info.st_size,
                         info.st_blocks * 512, blocks * 4096, inodes,
                         4096, 256, features, uuid.hex())


def _run(argv, *, pass_fds):
    _require(sys.platform == "linux" and os.geteuid() == 0,
             "native image creation requires Linux root authority")
    # No inherited configuration, shell, script, input or unbounded tool output.
    subprocess.run(argv, pass_fds=pass_fds, check=True, timeout=120,
                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                   stderr=subprocess.DEVNULL, close_fds=True, cwd="/",
                   env={"PATH": "/usr/bin:/usr/sbin", "LANG": "C", "LC_ALL": "C",
                        "MKE2FS_CONFIG": "/dev/null"})


def create_image(trusted_root, allocation_id, limits, *, expected_uid=0, runner=_run):
    """Create once, after durable reservation. Every failure retains ownership.

    runner is trusted fixture injection, receiving only helper-built argv and
    pass_fds. Native operation is unqualified until separately exercised.
    """
    _validate(allocation_id, limits, expected_uid)
    if runner is _run:
        _require(sys.platform == "linux" and os.geteuid() == 0 and expected_uid == 0,
                 "native image creation requires Linux root authority")
    name = allocation_id + ".img"
    with _root(trusted_root, expected_uid) as (root_fd, recheck):
        fd = os.open(name, os.O_RDWR | os.O_CREAT | os.O_EXCL |
                     os.O_NOFOLLOW | os.O_CLOEXEC, 0o600, dir_fd=root_fd)
        try:
            os.fchmod(fd, 0o600)
            _file(fd, root_fd, name, expected_uid)
            os.fsync(fd)
            os.fsync(root_fd)
            target = "/proc/self/fd/" + str(fd)
            runner(("/usr/bin/fallocate", "--length", str(limits.bytes), "--", target),
                   pass_fds=(fd,))
            os.fsync(fd)
            _backing(_file(fd, root_fd, name, expected_uid), limits)
            recheck()
            runner(("/usr/sbin/mkfs.ext4", "-q", "-F", "-t", "ext4",
                    "-b", "4096", "-I", "256", "-N", str(limits.inodes),
                    "-m", "0", "-O", "none,has_journal,extent,filetype,sparse_super,large_file",
                    "-E", "nodiscard,lazy_itable_init=0,lazy_journal_init=0", target),
                   pass_fds=(fd,))
            os.fsync(fd)
            os.fsync(root_fd)
            identity = _observe(fd, root_fd, name, allocation_id, limits, expected_uid)
            recheck()
            return identity
        except Exception as error:
            # Preserve even partially formatted files and make no rollback claim.
            for retained in (fd, root_fd):
                try:
                    os.fsync(retained)
                except OSError:
                    pass
            raise ImageError("image creation uncertain; retain image and reservation") from error
        finally:
            os.close(fd)


def inspect_image(trusted_root, allocation_id, limits, expected_identity, *, expected_uid=0):
    """Read the same retained identity. Never creates or repairs missing state."""
    _validate(allocation_id, limits, expected_uid)
    _require(type(expected_identity) is ImageIdentity and
             expected_identity.allocation_id == allocation_id,
             "expected image identity required")
    name = allocation_id + ".img"
    with _root(trusted_root, expected_uid) as (root_fd, recheck):
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC |
                     os.O_NONBLOCK, dir_fd=root_fd)
        try:
            info = _file(fd, root_fd, name, expected_uid)
            root = os.fstat(root_fd)
            _require((root.st_dev, root.st_ino, info.st_dev, info.st_ino) ==
                     (expected_identity.root_dev, expected_identity.root_ino,
                      expected_identity.image_dev, expected_identity.image_ino),
                     "retained image identity changed")
            observed = _observe(fd, root_fd, name, allocation_id, limits, expected_uid)
            recheck()
            _require(observed == expected_identity, "retained image observations changed")
            return observed
        finally:
            os.close(fd)
