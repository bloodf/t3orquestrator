"""Trusted, read-only observer for the inert root system-service fixture.

No CLI, admission, payload execution, drain, retirement or capacity release.
The authority holds its lock while pinning, consuming permission and releasing
its fixed marker. `io` is a trusted in-process test seam, never caller JSON.
This observer does not detect a privileged clock rollback or hostile root.
"""
import contextlib
import copy
import ctypes
import math
import os
import re
import select
import stat
import subprocess
import sys
import time

ROOT = "/sys/fs/cgroup"
SYSTEMCTL = "/usr/bin/systemctl"
CGROUP2_SUPER_MAGIC = 0x63677270
MOUNTINFO_MAX_BYTES = 1024 * 1024
LIMIT_KEYS = ("cpuQuotaPercent", "memoryMaxBytes", "tasksMax", "runtimeMaxSeconds")
SHOW_FIELDS = ("Id", "InvocationID", "ControlGroup", "ActiveState", "SubState",
               "MemoryMax", "MemorySwapMax", "TasksMax", "CPUQuotaPerSecUSec",
               "CPUQuotaPeriodUSec", "RuntimeMaxUSec", "KillMode", "KillSignal",
               "SendSIGKILL", "ExitType", "Restart")
MAX_INTEGER = (1 << 53) - 1


class KernelError(RuntimeError):
    """Unknown observation: keep every reservation held."""


def _require(ok, reason):
    if not ok:
        raise KernelError(reason)


def _number(value, zero=False):
    _require(type(value) is str and re.fullmatch(r"0|[1-9][0-9]{0,15}", value),
             "invalid finite kernel number")
    result = int(value)
    _require((0 if zero else 1) <= result <= MAX_INTEGER, "invalid finite kernel number")
    return result


def _metadata(info, directory=True):
    _require((stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode))
             and info.st_uid == 0 and info.st_mode & 0o022 == 0,
             "untrusted root ancestry or file")


def _identity(info):
    return info.st_dev, info.st_ino


def _properties(raw):
    _require(type(raw) is str and len(raw.encode("ascii")) <= 16384,
             "manager output too large")
    result = {}
    for line in raw.splitlines():
        key, sep, value = line.partition("=")
        _require(sep and key in SHOW_FIELDS and key not in result,
                 "unknown or duplicate manager property")
        result[key] = value
    _require(set(result) == set(SHOW_FIELDS), "incomplete manager properties")
    return result


def _duration(value):
    # systemctl prints timespan properties as human-readable durations.
    # Only exact finite decimal components with known systemd units are accepted.
    scales = {"us": 1, "ms": 1000, "s": 1000000, "min": 60000000,
              "h": 3600000000, "d": 86400000000}
    _require(type(value) is str and 0 < len(value) <= 128, "unknown manager duration")
    total = 0
    for component in value.split(" "):
        match = re.fullmatch(r"([0-9]+)(?:\.([0-9]+))?(us|ms|s|min|h|d)", component)
        _require(match is not None, "unknown manager duration")
        fraction = match[2] or ""
        numerator = int(match[1] + fraction) * scales[match[3]]
        denominator = 10 ** len(fraction)
        _require(numerator % denominator == 0, "non-integral manager microseconds")
        total += numerator // denominator
    _require(0 < total <= MAX_INTEGER, "invalid manager duration")
    return total


class _NativeIO:
    """Fixed Linux observations. There is deliberately no command injection API."""

    def __init__(self):
        _require(sys.platform == "linux" and os.getuid() == 0 and os.geteuid() == 0,
                 "Linux root observer required")

    def open_dir(self, name, parent=None):
        return os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,
                       dir_fd=parent)

    def close(self, fd):
        os.close(fd)

    def metadata(self, fd):
        return os.fstat(fd)

    def child_metadata(self, parent, name):
        return os.stat(name, dir_fd=parent, follow_symlinks=False)

    def filesystem(self, fd):
        # Oversized aligned buffer avoids depending on architecture-specific
        # statfs tails; Linux f_type is the first native long on supported ABIs.
        buf = (ctypes.c_long * 128)()
        libc = ctypes.CDLL(None, use_errno=True)
        if libc.fstatfs(fd, ctypes.byref(buf)) != 0:
            raise OSError(ctypes.get_errno(), "fstatfs failed")
        return buf[0]

    def read_at(self, parent, name, maximum=4096):
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
                     dir_fd=parent)
        try:
            _metadata(os.fstat(fd), directory=False)
            data = bytearray()
            while len(data) <= maximum:
                part = os.read(fd, maximum + 1 - len(data))
                if not part:
                    return data.decode("ascii").strip()
                data.extend(part)
            raise KernelError("kernel read too large")
        finally:
            os.close(fd)

    def kernel(self, path, maximum=4096):
        parent, name = os.path.split(path)
        # /proc/self is a kernel-provided symlink. Only these fixed observations
        # use it; cgroup ancestry always uses no-follow directory descriptors.
        fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        try:
            return self.read_at(fd, name, maximum)
        finally:
            os.close(fd)

    def clock(self):
        return time.time(), time.monotonic()

    def show(self, unit):
        fds = []
        try:
            parent = self.open_dir("/")
            fds.append(parent)
            _metadata(self.metadata(parent))
            for part in ("usr", "bin"):
                parent = self.open_dir(part, parent)
                fds.append(parent)
                _metadata(self.metadata(parent))
            info = self.child_metadata(parent, "systemctl")
            _metadata(info, directory=False)
            _require(info.st_mode & 0o111, "systemctl is not executable")
            command = [SYSTEMCTL, "--system", "--no-pager", "show",
                       "--property=" + ",".join(SHOW_FIELDS), "--", unit]
            with subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                  stderr=subprocess.STDOUT, close_fds=True,
                                  env={"PATH": "/usr/bin:/bin", "LANG": "C", "LC_ALL": "C",
                                       "SYSTEMD_COLORS": "0", "SYSTEMD_PAGER": ""}) as process:
                end = time.monotonic() + 2
                output = bytearray()
                try:
                    while True:
                        remaining = end - time.monotonic()
                        _require(remaining > 0, "manager observation timed out")
                        ready, _, _ = select.select([process.stdout], [], [], remaining)
                        _require(ready, "manager observation timed out")
                        part = os.read(process.stdout.fileno(), min(4096, 16385 - len(output)))
                        if not part:
                            break
                        output.extend(part)
                        _require(len(output) <= 16384, "manager output too large")
                    _require(process.wait(timeout=max(0.001, end - time.monotonic())) == 0,
                             "manager observation failed")
                except BaseException:
                    process.kill()
                    process.wait()
                    raise
            _require(_identity(info) == _identity(self.child_metadata(parent, "systemctl")),
                     "systemctl replaced")
            return output.decode("ascii")
        finally:
            for fd in reversed(fds):
                self.close(fd)


class _Pin:
    def __init__(self, allocation_id, limits, deadline, io):
        _require(type(allocation_id) is str and re.fullmatch(r"[0-9a-f]{32}", allocation_id),
                 "invalid allocation id")
        _require(type(limits) is dict and set(limits) == set(LIMIT_KEYS), "invalid limits")
        _require(all(type(v) is int and 0 < v <= MAX_INTEGER for v in limits.values()),
                 "invalid limits")
        _require(type(deadline) is int and 0 < deadline <= MAX_INTEGER, "invalid deadline")
        self._io = io
        self._limits = copy.deepcopy(limits)
        self._deadline = deadline
        self._unit = "orq-worker-fixture-" + allocation_id + ".service"
        self._path = "/system.slice/" + self._unit
        self._fds = []
        self._links = []
        self._closed = False
        self._failed = False
        self._snapshot = None
        self._actual = None
        self._last_clock = None

    @property
    def snapshot(self):
        _require(not self._closed and not self._failed, "pin unavailable")
        return copy.deepcopy(self._snapshot)

    @property
    def actual_limits(self):
        _require(not self._closed and not self._failed, "pin unavailable")
        return copy.deepcopy(self._actual)

    def _clock(self):
        wall, mono = self._io.clock()
        _require(type(wall) in (int, float) and type(mono) in (int, float)
                 and math.isfinite(wall) and math.isfinite(mono) and wall > 0 and mono >= 0,
                 "unknown clock observation")
        if self._last_clock is not None:
            old_wall, old_mono = self._last_clock
            _require(mono >= old_mono and wall >= old_wall
                     and abs((wall - old_wall) - (mono - old_mono)) <= 0.25,
                     "clock observation changed")
        self._last_clock = wall, mono
        _require(wall < self._deadline, "allocation deadline expired")
        return wall, mono

    def _boot(self):
        value = self._io.kernel("/proc/sys/kernel/random/boot_id", 64)
        _require(re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", value),
                 "unknown boot identity")
        return value

    def _manager(self):
        value = _properties(self._io.show(self._unit))
        _require(value["Id"] == self._unit and value["ControlGroup"] == self._path,
                 "manager service path mismatch")
        _require(re.fullmatch(r"[0-9a-f]{32}", value["InvocationID"])
                 and value["InvocationID"] != "0" * 32, "unknown invocation identity")
        _require(value["ActiveState"] == "active" and value["SubState"] == "running",
                 "service is not active and running")
        _require(value["KillMode"] == "control-group" and value["KillSignal"] == "9"
                 and value["SendSIGKILL"] == "yes" and value["ExitType"] == "cgroup"
                 and value["Restart"] == "no", "unsafe service lifecycle")
        limits = self._limits
        _require(_number(value["MemoryMax"]) == limits["memoryMaxBytes"]
                 and _number(value["MemorySwapMax"], zero=True) == 0
                 and _number(value["TasksMax"]) == limits["tasksMax"], "manager limits mismatch")
        quota = _duration(value["CPUQuotaPerSecUSec"])
        period = _duration(value["CPUQuotaPeriodUSec"])
        _require(quota * 100 == limits["cpuQuotaPercent"] * 1000000
                 and period == 100000, "manager CPU limits mismatch")
        runtime = _duration(value["RuntimeMaxUSec"])
        wall, _ = self._clock()
        _require(runtime <= limits["runtimeMaxSeconds"] * 1000000
                 and runtime <= math.floor((self._deadline - wall) * 1000000),
                 "manager runtime exceeds absolute deadline or profile")
        return value, runtime, period

    def _ancestry(self):
        for index, fd in enumerate(self._fds):
            info = self._io.metadata(fd)
            _metadata(info)
            _require(_identity(info) == self._directory_ids[index], "pinned directory changed")
        for parent, name, fd in self._links:
            info = self._io.child_metadata(parent, name)
            _metadata(info)
            _require(_identity(info) == _identity(self._io.metadata(fd)), "cgroup ancestry replaced")
        for fd in self._fds[3:]:
            _require(self._io.filesystem(fd) == CGROUP2_SUPER_MAGIC, "not cgroup v2")
        _require(len({self._io.metadata(fd).st_dev for fd in self._fds[3:]}) == 1,
                 "cgroup device changed")

    def _observe(self):
        start_wall, start_mono = self._clock()
        boot = self._boot()
        before, runtime, period = self._manager()
        self._ancestry()
        _require(self._io.kernel("/proc/self/cgroup") == "0::" + self._path,
                 "observer outside exact system service")
        mountinfo = self._io.kernel("/proc/self/mountinfo", MOUNTINFO_MAX_BYTES)
        mounts = [line.split() for line in mountinfo.splitlines()
                  if " - cgroup2 " in line]
        _require(len(mounts) == 1 and len(mounts[0]) >= 10 and mounts[0][3] == "/"
                 and mounts[0][4] == ROOT, "unknown cgroup mount root")
        fd = self._fds[-1]
        names = ("cpu.max", "memory.max", "memory.swap.max", "pids.max", "cgroup.events")
        observed = {name: self._io.read_at(fd, name, 4096) for name in names}
        read = observed.__getitem__
        cpu = read("cpu.max").split()
        _require(len(cpu) == 2, "unknown cpu.max")
        cpu_quota, cpu_period = map(_number, cpu)
        _require(cpu_period == period and cpu_quota * 100 ==
                 self._limits["cpuQuotaPercent"] * cpu_period, "kernel CPU limits mismatch")
        _require(_number(read("memory.max")) == self._limits["memoryMaxBytes"]
                 and _number(read("memory.swap.max"), zero=True) == 0
                 and _number(read("pids.max")) == self._limits["tasksMax"],
                 "kernel limits mismatch")
        events = {}
        for line in read("cgroup.events").splitlines():
            words = line.split()
            _require(len(words) == 2 and words[0] in ("populated", "frozen")
                     and words[0] not in events and words[1] in ("0", "1"),
                     "unknown cgroup events")
            events[words[0]] = words[1]
        _require(events == {"populated": "1", "frozen": "0"}, "current service not populated or frozen")
        after, runtime_after, period_after = self._manager()
        self._ancestry()
        _require(self._io.kernel("/proc/self/cgroup") == "0::" + self._path
                 and self._io.kernel("/proc/self/mountinfo", MOUNTINFO_MAX_BYTES) == mountinfo,
                 "current cgroup membership or mount changed")
        _require(observed == {name: self._io.read_at(fd, name, 4096) for name in names},
                 "effective cgroup limits or events changed")
        _require(before == after and runtime == runtime_after and period == period_after
                 and boot == self._boot(), "service identity changed during observation")
        end_wall, end_mono = self._clock()
        _require(end_mono - start_mono <= 2 and end_wall - start_wall <= 2,
                 "whole observation timed out")
        info = self._io.metadata(fd)
        snapshot = {"bootId": boot, "invocationId": after["InvocationID"],
                    "cgroupPath": self._path, "cgroupDevice": info.st_dev,
                    "cgroupInode": info.st_ino}
        actual = {**self._limits, "memorySwapMaxBytes": 0,
                  "runtimeMaxSeconds": runtime / 1000000,
                  "cpuQuotaPeriodUSec": period, "cpuMaxQuotaUSec": cpu_quota}
        return snapshot, actual

    def _open(self):
        root = self._io.open_dir("/")
        self._fds.append(root)
        _metadata(self._io.metadata(root))
        parent = root
        for part in ("sys", "fs", "cgroup", "system.slice", self._unit):
            fd = self._io.open_dir(part, parent)
            self._fds.append(fd)
            _metadata(self._io.metadata(fd))
            self._links.append((parent, part, fd))
            parent = fd
        self._directory_ids = [_identity(self._io.metadata(fd)) for fd in self._fds]
        self._snapshot, self._actual = self._observe()
        # Pin and reread are separate passes, so a changing initial observation
        # cannot become the identity the authority durably consumes.
        self.verify_current()
        return self

    def verify_current(self):
        _require(not self._closed and not self._failed, "pin unavailable")
        try:
            snapshot, actual = self._observe()
            _require(snapshot == self._snapshot and actual == self._actual,
                     "pinned service identity or limits changed")
            return copy.deepcopy(snapshot)
        except Exception as error:
            self._failed = True
            if isinstance(error, KernelError):
                raise
            raise KernelError("kernel observation failed") from error

    def close(self):
        self._closed = True
        for fd in reversed(self._fds):
            self._io.close(fd)
        self._fds.clear()


@contextlib.contextmanager
def pin_current_service(allocation_id, limits, deadline, *, io=None):
    """Pin this exact root system service. Failure never releases ownership.

    `deadline` is an absolute Unix timestamp from the protected authority.
    Manager runtime must fit inside its remaining time, conservatively counted
    from the observation, and inside the profile. Limits are trusted root policy.
    Reverify immediately before consuming launch permission under authority lock.
    """
    pin = None
    try:
        try:
            pin = _Pin(allocation_id, limits, deadline, _NativeIO() if io is None else io)
            pin._open()
        except Exception as error:
            if isinstance(error, KernelError):
                raise
            raise KernelError("kernel observation failed") from error
        yield pin
    finally:
        if pin is not None:
            pin.close()
