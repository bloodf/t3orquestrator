#!/usr/bin/python3 -I
"""One-job Linux tmpfs boundary. Install and qualify independently before use.

plan reads bounded JSON to EOF. run reads one JSON line, then leaves fd 0 for
streaming job input. run emits no control receipts on workload output channels;
its exit status is the only public result. Root-owned state records teardown.
The outer nativeScope controller owns pinned placement, output caps and the
independent systemd deadline. Observed local placement is not that proof.
"""

import ctypes
import errno
import fcntl
import json
import pathlib
import pwd
import signal
import socket
import struct
import subprocess
import tempfile
import time
import os
import re
import stat
import sys


PROTOCOL = "orq-native-storage-v1"
MAX_REQUEST_BYTES = 65536
MAX_JOURNAL_BYTES = 262144
MAX_INTEGER = (1 << 53) - 1
INSTALLED_HELPER = "/usr/local/libexec/orq/native-storage.py"
INTERPRETER = "/usr/bin/python3"
PROFILE_DIRECTORY = "/etc/orq/native-storage/profiles"
VOLUME_DIRECTORIES = (
    "/work", "/work/home", "/cache", "/tmp", "/var/tmp", "/run",
    "/out", "/dev/shm",
)
ENVIRONMENT = {
    "PATH": "/usr/local/bin:/usr/bin:/bin",
    "HOME": "/work/home",
    "TMPDIR": "/tmp", "TMP": "/tmp", "TEMP": "/tmp",
    "XDG_CACHE_HOME": "/cache", "XDG_CONFIG_HOME": "/work/home/.config",
    "XDG_DATA_HOME": "/work/home/.local/share", "XDG_RUNTIME_DIR": "/run/gate",
    "NPM_CONFIG_CACHE": "/cache/npm", "NPM_CONFIG_USERCONFIG": "/work/home/.npmrc",
    "NPM_CONFIG_GLOBALCONFIG": "/work/home/.npmrc",
    "PNPM_HOME": "/work/home/.local/share/pnpm",
    "npm_config_store_dir": "/cache/pnpm", "BUN_INSTALL": "/work/home/.bun",
    "BUN_INSTALL_CACHE_DIR": "/cache/bun", "GOCACHE": "/cache/go-build",
    "GOMODCACHE": "/cache/go-mod", "GOPATH": "/work/home/go",
    "CARGO_HOME": "/cache/cargo", "RUSTUP_HOME": "/work/home/.rustup",
    "PIP_CACHE_DIR": "/cache/pip", "PYTHONUSERBASE": "/work/home/.local",
    "PYTHONPYCACHEPREFIX": "/cache/pycache", "GRADLE_USER_HOME": "/cache/gradle",
    "GIT_CONFIG_NOSYSTEM": "1", "GIT_TERMINAL_PROMPT": "0", "GIT_CONFIG_GLOBAL": "/dev/null",
}
MISSING_PROOFS = (
    "authenticated-sudo-caller-nonroot-uid-gid-and-authorization",
    "installed-helper-interpreter-profile-and-ancestry-ownership",
    "outer-runner-pinned-enclosing-cgroup-memory-swap-placement-and-deadline",
    "private-mount-and-pid-namespaces-changed-root-and-fresh-procfs",
    "single-executable-tmpfs-byte-inode-readback-and-mount-identity",
    "trusted-runtime-recursive-readonly-mount-readback",
    "minimal-devices-no-host-paths-sockets-or-inherited-writable-descriptors",
    "empty-supplementary-groups-all-capabilities-dropped-no-new-privs",
    "kernel-denial-of-workload-descendant-ptrace",
    "durable-root-owned-lease-namespace-pins-and-crash-reconciliation",
    "all-namespace-descendants-drained-before-identity-checked-normal-unmount",
    "outer-runner-aggregate-bounded-streaming-output",
)


class Invalid(ValueError):
    pass


def exact_keys(value, keys, label):
    if not isinstance(value, dict) or set(value) != set(keys):
        raise Invalid(label + " has missing or unknown fields")


def positive_integer(value, label):
    if type(value) is not int or not 0 < value <= MAX_INTEGER:
        raise Invalid(label + " must be a positive safe integer")
    return value


def text(value, label, maximum=4096):
    if not isinstance(value, str) or not value or len(value) > maximum:
        raise Invalid(label + " must be nonempty bounded text")
    if any(ord(c) < 32 or ord(c) == 127 or 0xD800 <= ord(c) <= 0xDFFF for c in value):
        raise Invalid(label + " contains a control character or invalid Unicode")
    return value


def profile_id(value):
    if not isinstance(value, str) or not re.fullmatch(r"[a-z][a-z0-9-]{0,47}", value):
        raise Invalid("runtimeProfile must be a fixed installed profile identifier")
    return value


def validate_request(request):
    # No caller uid/gid, mount roots, cleanup paths, shell text or proof booleans.
    exact_keys(request, ("protocol", "runtimeProfile", "storage", "job"), "request")
    if request["protocol"] != PROTOCOL:
        raise Invalid("unsupported protocol")
    profile_id(request["runtimeProfile"])
    exact_keys(request["storage"], ("bytes", "inodes"), "storage")
    for key in ("bytes", "inodes"):
        positive_integer(request["storage"][key], "storage." + key)
    exact_keys(request["job"], ("argv",), "job")
    argv = request["job"]["argv"]
    if not isinstance(argv, list) or not 1 <= len(argv) <= 128:
        raise Invalid("job.argv must have 1 to 128 arguments")
    for argument in argv:
        text(argument, "job.argv entry")
    executable = argv[0]
    if not executable.startswith("/") or any(p in ("", ".", "..") for p in executable[1:].split("/")):
        raise Invalid("job.argv executable must be a normalized absolute in-gate path")
    return request


def plan(request):
    validate_request(request)
    return {
        "protocol": PROTOCOL, "status": "planned-unverified", "executionSupported": False,
        "runtimeProfile": request["runtimeProfile"],
        "volume": {
            "count": 1, "filesystem": "tmpfs", "lifetime": "whole-job-including-import-and-setup",
            "requestedBytes": request["storage"]["bytes"],
            "requestedInodes": request["storage"]["inodes"],
            "requiredOptions": ["nodev", "nosuid", "exec"],
            "directories": list(VOLUME_DIRECTORIES), "gitDirectory": "/work/.git",
            "limitsMeaning": "allocated-data-and-filesystem-inodes-not-logical-file-lengths",
        },
        "environment": {"inherit": False, "values": dict(ENVIRONMENT)},
        "job": {"argv": list(request["job"]["argv"]), "cwd": "/work"},
        "installation": {
            "helper": INSTALLED_HELPER, "interpreter": INTERPRETER,
            "profile": PROFILE_DIRECTORY + "/" + request["runtimeProfile"] + ".json",
            "automaticInstallation": False,
        },
        "requiredProofs": list(MISSING_PROOFS),
        "cgroupPlacementVerified": False,
    }


def check_root_owned_path(path, lstat=os.lstat):
    """Read-only preflight, not authentication or permission to execute.

    Never follow symlinks. No caller-supplied paths reach this function from the
    CLI. A later executor must pin descriptors and recheck identities against
    races; this preliminary path walk alone cannot authorize root execution.
    """
    if not path.startswith("/") or any(p in ("", ".", "..") for p in path[1:].split("/")):
        raise Invalid("installation path must be normalized and absolute")
    paths = ["/"]
    for component in path[1:].split("/"):
        paths.append(os.path.join(paths[-1], component))
    for index, current in enumerate(paths):
        info = lstat(current)
        wanted_type = stat.S_ISREG if index == len(paths) - 1 else stat.S_ISDIR
        if not wanted_type(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise Invalid("installation ownership/type/mode rejected: " + current)



STATE_DIRECTORY = "/run/orq-native-storage"
TOOLS = ("/usr/bin/unshare", "/usr/bin/mount", "/usr/bin/umount", "/usr/bin/systemctl")
PRIVILEGED_ENV = {"PATH": "/usr/bin:/bin", "LANG": "C", "LC_ALL": "C"}
RUNTIME_PATH = re.compile(r"/(?:usr|opt)(?:/[A-Za-z0-9_.+-]+)*$|/(?:bin|sbin|lib|lib64)$")


def require(condition, message):
    if not condition:
        raise Invalid(message)


def trusted_file(path):
    check_root_owned_path(path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    info = os.fstat(fd)
    require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022,
            "untrusted opened file")
    return fd


def trusted_directory(path):
    # Reuse the ancestry walk with a synthetic regular leaf, without opening it.
    def metadata(name):
        if name == path + "/.directory-check":
            return type("Metadata", (), {"st_uid": 0, "st_mode": stat.S_IFREG | 0o600})()
        return os.lstat(name)
    check_root_owned_path(path + "/.directory-check", metadata)


def installed():
    require(sys.platform == "linux" and os.geteuid() == 0, "Linux root helper required")
    require(sys.flags.isolated, "python-isolated-mode-required")
    require(os.path.abspath(__file__) == INSTALLED_HELPER, "checkout-source-is-not-installed-helper")
    check_root_owned_path(INSTALLED_HELPER)
    # Distribution Python commonly is a root-owned symlink. Validate every link
    # and its ancestry, then validate the resolved regular executable.
    for path in (INTERPRETER,) + TOOLS:
        target = path
        for _ in range(16):
            trusted_directory(os.path.dirname(target))
            info = os.lstat(target)
            require(info.st_uid == 0 and (stat.S_ISLNK(info.st_mode) or not info.st_mode & 0o022),
                    "untrusted tool")
            if not stat.S_ISLNK(info.st_mode):
                check_root_owned_path(target)
                break
            link = os.readlink(target)
            target = os.path.normpath(os.path.join(os.path.dirname(target), link))
        else:
            raise Invalid("tool symlink loop")
    require(os.path.realpath(sys.executable) == os.path.realpath(INTERPRETER), "fixed-interpreter-required")


def validate_fds(peer_uid=None, runtime_roots=()):
    for name in os.listdir("/proc/self/fd"):
        fd = int(name)
        try:
            info = os.fstat(fd)
        except OSError as error:
            if error.errno == errno.EBADF:
                continue
            raise
        if fd > 2:
            # CPython/libffi may retain a runtime-library handle. It must be
            # immutable, read-only and close-on-exec; never a payload descriptor.
            require(stat.S_ISREG(info.st_mode) and info.st_uid == 0
                    and not info.st_mode & 0o022
                    and fcntl.fcntl(fd, fcntl.F_GETFL) & os.O_ACCMODE == os.O_RDONLY
                    and fcntl.fcntl(fd, fcntl.F_GETFD) & fcntl.FD_CLOEXEC,
                    "unexpected inherited descriptor")
            target = os.readlink("/proc/self/fd/" + str(fd))
            require(any(target.startswith(root + "/") for root in runtime_roots), "descriptor outside runtime")
            check_root_owned_path(target)
            current = os.stat(target, follow_symlinks=False)
            require((current.st_dev, current.st_ino) == (info.st_dev, info.st_ino), "runtime descriptor identity changed")
            continue
        if stat.S_ISSOCK(info.st_mode):
            require(peer_uid is not None, "stdio socket needs authenticated caller")
            # Node implements subprocess pipes as anonymous Unix socketpairs.
            # Named, listening, network and foreign-credential sockets stay forbidden.
            with socket.socket(fileno=os.dup(fd)) as endpoint:
                require(endpoint.family == socket.AF_UNIX and endpoint.type == socket.SOCK_STREAM
                        and not endpoint.getsockname() and not endpoint.getpeername()
                        and endpoint.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN) == 0,
                        "stdio socket is not an anonymous connected stream")
                credentials = endpoint.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
                require(struct.unpack("3i", credentials)[1] == peer_uid, "stdio peer is not the caller")
        else:
            require(stat.S_ISFIFO(info.st_mode) or stat.S_ISCHR(info.st_mode)
                    and info.st_rdev == os.makedev(1, 3), "stdio is not a pipe or null")


def load_json_fd(fd, maximum=MAX_REQUEST_BYTES):
    with os.fdopen(fd, "rb") as stream:
        raw = stream.read(maximum + 1)
    require(len(raw) <= maximum, "trusted JSON exceeds bound")
    return json.loads(raw, object_pairs_hook=unique_object, parse_constant=reject_constant)


def validate_runtime_tree(root, lstat=None, walk=None, now=None):
    lstat, walk, now = lstat or os.lstat, walk or os.walk, now or time.monotonic
    deadline = now() + 10
    count = 0
    for directory, directories, files in walk(root, followlinks=False,
                                             onerror=lambda error: (_ for _ in ()).throw(error)):
        for name in [directory] + [os.path.join(directory, n) for n in directories + files]:
            info = lstat(name)
            count += 1
            require(count <= 1000000 and now() <= deadline, "runtime scan exceeds bound")
            require(info.st_uid == 0, "runtime descendant is not root-owned")
            require(stat.S_ISLNK(info.st_mode) or
                    (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode))
                    and not info.st_mode & 0o022, "runtime descendant is mutable or special")


def load_profile(name, uid):
    profile = load_json_fd(trusted_file(PROFILE_DIRECTORY + "/" + profile_id(name) + ".json"))
    exact_keys(profile, ("callerUids", "maxBytes", "maxInodes", "maxRuntimeSeconds",
                         "metadataBytes", "runtimeMemoryBytes", "runtimeRoots"), "profile")
    require(isinstance(profile["callerUids"], list) and uid in profile["callerUids"]
            and all(type(x) is int and x > 0 for x in profile["callerUids"]), "caller not authorized")
    for key in ("maxBytes", "maxInodes", "maxRuntimeSeconds", "metadataBytes", "runtimeMemoryBytes"):
        positive_integer(profile[key], "profile." + key)
    roots = profile["runtimeRoots"]
    require(isinstance(roots, list) and 1 <= len(roots) <= 32 and all(isinstance(root, str) for root in roots) and len(set(roots)) == len(roots),
            "invalid runtime roots")
    for root in roots:
        require(isinstance(root, str) and RUNTIME_PATH.fullmatch(root)
                and all(x not in (".", "..") for x in root.split("/")), "runtime root outside allowlist")
        trusted_directory(root)
        validate_runtime_tree(root)
    require(not any(a != b and b.startswith(a + "/") for a in roots for b in roots),
            "overlapping runtime roots")
    return profile


def caller():
    require(os.getuid() == 0, "sudo root execution required")
    uid = int(os.environ.get("SUDO_UID", "0"))
    gid = int(os.environ.get("SUDO_GID", "0"))
    account = pwd.getpwuid(uid)
    require(uid > 0 and gid > 0 and account.pw_gid == gid
            and account.pw_name == os.environ.get("SUDO_USER"), "sudo caller/passwd mismatch")
    return uid, gid


def require_ptrace_policy():
    # The signer and its children share a UID. Descendants must not inspect the
    # signer's memory, even though hostile processes outside the job are excluded.
    try:
        with open('/proc/sys/kernel/yama/ptrace_scope', 'rb') as stream:
            policy = stream.read(16)
    except OSError as error:
        raise Invalid('signer-ptrace-policy-unavailable') from error
    require(policy in (b'1', b'2', b'3', b'1\n', b'2\n', b'3\n'), 'signer-ptrace-policy-unqualified')


def command(argv, **kwargs):
    return subprocess.run(argv, check=True, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          env=PRIVILEGED_ENV, close_fds=True, timeout=10, **kwargs)


def duration_seconds(value):
    tokens = re.findall(r"([0-9]+(?:\.[0-9]+)?)(us|ms|s|min|h|d)", value)
    require(tokens and "".join(n + u for n, u in tokens) == value.replace(" ", ""),
            "finite systemd deadline required")
    return sum(float(n) * {"us": .000001, "ms": .001, "s": 1, "min": 60,
                           "h": 3600, "d": 86400}[u] for n, u in tokens)


def scope(profile, request, uid, gid):
    entries = pathlib.Path("/proc/self/cgroup").read_text().splitlines()
    require(len(entries) == 1 and entries[0].startswith("0::/"), "unified cgroup v2 required")
    relative = entries[0][3:]
    unit = relative.rsplit("/", 1)[-1]
    require(re.fullmatch(r"orq-native-[A-Za-z0-9-]+\.scope", unit)
            and ("/user-" + str(uid) + ".slice/") in relative, "enclosing native scope required")
    require(any(m["point"] == "/sys/fs/cgroup" and m["fs"] == "cgroup2" for m in mounts()),
            "actual cgroup v2 mount required")
    group = pathlib.Path("/sys/fs/cgroup" + relative)
    require(str(group.resolve()) == str(group), "cgroup path not canonical")
    values = {key: (group / key).read_text().strip() for key in
              ("memory.max", "memory.swap.max", "pids.max", "cpu.max")}
    memory = int(values["memory.max"])
    require(memory > 0 and int(values["pids.max"]) > 0 and values["memory.swap.max"] == "0",
            "finite memory/pids and no swap required")
    cpu = values["cpu.max"].split()
    require(len(cpu) == 2 and int(cpu[0]) > 0 and int(cpu[1]) > 0, "finite cpu quota required")
    reserve = request["storage"]["bytes"] + profile["metadataBytes"] + profile["runtimeMemoryBytes"]
    require(memory >= reserve, "memory envelope does not reserve tmpfs/metadata/runtime")
    # The query runs as the authenticated caller, never as a privileged bus client.
    def as_caller():
        os.setgroups([])
        os.setgid(gid)
        os.setuid(uid)
    result = subprocess.run(["/usr/bin/systemctl", "--user", "show", unit,
                             "--property=ControlGroup,InvocationID,ActiveState,RuntimeMaxUSec,KillSignal,KillMode,SendSIGKILL"],
                            preexec_fn=as_caller, env={**PRIVILEGED_ENV, "XDG_RUNTIME_DIR": "/run/user/" + str(uid)},
                            stdin=subprocess.DEVNULL, capture_output=True, close_fds=True, timeout=10, check=True)
    state = dict(line.split("=", 1) for line in result.stdout.decode().splitlines() if "=" in line)
    deadline = duration_seconds(state.get("RuntimeMaxUSec", ""))
    require(state.get("ControlGroup") == relative and state.get("ActiveState") == "active"
            and re.fullmatch(r"[a-f0-9]{32}", state.get("InvocationID", ""))
            and state.get("KillSignal") == "9" and state.get("KillMode") == "control-group"
            and state.get("SendSIGKILL") == "yes" and 0 < deadline <= profile["maxRuntimeSeconds"],
            "outer native scope deadline/kill policy missing")
    return {"path": relative, "device": group.stat().st_dev, "inode": group.stat().st_ino,
            "invocationId": state["InvocationID"], "deadlineSeconds": deadline,
            "placementIndependentlyPinned": False}


def mounts():
    def unescape(value):
        return re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), value)
    result = []
    for line in pathlib.Path("/proc/self/mountinfo").read_text().splitlines():
        left, right = line.split(" - ", 1)
        fields, tail = left.split(), right.split()
        result.append({"id": fields[0], "device": fields[2], "point": unescape(fields[4]),
                       "options": set(fields[5].split(",")), "optional": fields[6:],
                       "fs": tail[0], "super": set(tail[2].split(","))})
    return result


def journal_bytes(value):
    data = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    require(len(data) <= MAX_JOURNAL_BYTES, "lifecycle journal exceeds bound")
    return data


def journal(state, value):
    # State is helper-created mode 0700; atomic records are never workload data.
    path = os.path.join(state, "journal.json")
    temporary = os.path.join(state, "journal.new")
    data = journal_bytes(value)
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "wb") as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, path)
    fd = os.open(state, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def drop_privileges(root, uid, gid):
    libc = ctypes.CDLL(None, use_errno=True)
    def prctl(option, value):
        require(libc.prctl(option, value, 0, 0, 0) == 0, "prctl failed")
    last = int(pathlib.Path("/proc/sys/kernel/cap_last_cap").read_text())
    for cap in range(last + 1):
        prctl(24, cap)  # PR_CAPBSET_DROP
    prctl(47, 4)  # PR_CAP_AMBIENT_CLEAR_ALL
    prctl(38, 1)  # PR_SET_NO_NEW_PRIVS
    os.chroot(root)
    os.chdir("/work")
    os.setgroups([])
    os.setresgid(gid, gid, gid)
    os.setresuid(uid, uid, uid)
    class Header(ctypes.Structure):
        _fields_ = [("version", ctypes.c_uint32), ("pid", ctypes.c_int)]
    class Data(ctypes.Structure):
        _fields_ = [("effective", ctypes.c_uint32), ("permitted", ctypes.c_uint32), ("inheritable", ctypes.c_uint32)]
    require(libc.capset(ctypes.byref(Header(0x20080522, 0)), (Data * 2)()) == 0, "capset failed")
    status = pathlib.Path("/proc/self/status").read_text()
    for key in ("CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"):
        require(int(re.search(r"^" + key + r":\s*([0-9a-f]+)$", status, re.M)[1], 16) == 0,
                "capabilities remain")
    require(os.getgroups() == [] and "NoNewPrivs:\t1" in status, "credential drop unverified")


def volume_directory(root, relative):
    current = root
    for part in relative.strip("/").split("/"):
        require(part not in ("", ".", ".."), "invalid volume directory")
        current = os.path.join(current, part)
        os.makedirs(current, mode=0o755, exist_ok=True)
        require(stat.S_ISDIR(os.lstat(current).st_mode), "volume directory is not a directory")
        os.chmod(current, 0o755)
    return current


class NamespaceJob:
    def __init__(self, state, record):
        self.state, self.record = state, record
        self.root = os.path.join(state, "root")
        self.bound = []
        self.identity = None
        self.pin = None
        self.private_pid = False

    def namespace(self):
        require(os.getpid() == 1, "private namespace PID1 required")
        require(os.readlink("/proc/self/ns/pid") != self.record["hostPidNamespace"], "PID namespace unchanged")
        require(os.readlink("/proc/self/ns/mnt") != self.record["hostMountNamespace"], "mount namespace unchanged")
        self.private_pid = True
        command(["/usr/bin/mount", "--make-rprivate", "/"])
        require(all(not any(x.startswith(("shared:", "master:", "propagate_from:"))
                            for x in m["optional"]) for m in mounts()), "mount propagation not private")

    def mount_backing(self, storage):
        command(["/usr/bin/mount", "-t", "tmpfs", "-o",
                 "size={bytes},nr_inodes={inodes},mode=0755,nodev,nosuid,exec".format(**storage),
                 "orq-job", self.root])

    def verify_backing(self, entry, usage, storage):
        require(entry["fs"] == "tmpfs" and {"nodev", "nosuid", "rw"} <= entry["options"]
                and "noexec" not in entry["options"], "tmpfs mount options mismatch")
        require(usage.f_blocks * usage.f_frsize == storage["bytes"] and usage.f_files == storage["inodes"],
                "tmpfs byte/inode readback mismatch; bytes must be page aligned")

    def mount(self):
        require(self.private_pid and os.getpid() == 1, "private PID namespace not established")
        original = os.stat(self.root, follow_symlinks=False)
        require(stat.S_ISDIR(original.st_mode) and original.st_uid == 0
                and [original.st_dev, original.st_ino] == self.record["rootIdentity"], "initial root identity changed")
        require(not any(m["point"] == self.root or m["point"].startswith(self.root + "/") for m in mounts()),
                "initial root already contains mounts")
        storage = self.record["request"]["storage"]
        self.mount_backing(storage)
        self.bound.append(self.root)
        info = os.stat(self.root)
        self.pin = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        entry = next(m for m in mounts() if m["point"] == self.root)
        self.identity = (entry["id"], entry["device"], info.st_dev, info.st_ino)
        self.record["mountIdentity"] = list(self.identity)
        journal(self.state, self.record)
        usage = os.statvfs(self.root)
        self.verify_backing(entry, usage, storage)
        for directory in VOLUME_DIRECTORIES + ("/run/gate", "/proc"):
            path = volume_directory(self.root, directory)
            if directory != "/proc":
                os.chown(path, self.record["uid"], self.record["gid"])
        for link, target in (("bin", "usr/bin"), ("sbin", "usr/sbin"), ("lib", "usr/lib"), ("lib64", "usr/lib64")):
            # Profiles may bind real /bin on non-merged systems instead.
            if "/" + link not in self.record["profile"]["runtimeRoots"]:
                os.symlink(target, self.root + "/" + link)
        for source in self.record["profile"]["runtimeRoots"]:
            target = self.root + source
            volume_directory(self.root, source)
            command(["/usr/bin/mount", "--rbind", source, target])
            self.bound.append(target)
            nested = [m for m in mounts() if m["point"] == target or m["point"].startswith(target + "/")]
            for entry in sorted(nested, key=lambda m: len(m["point"]), reverse=True):
                command(["/usr/bin/mount", "-o", "remount,bind,ro,nosuid,nodev", entry["point"]])
            require(all("ro" in m["options"] and "nosuid" in m["options"] and "nodev" in m["options"]
                        for m in mounts() if m["point"] == target or m["point"].startswith(target + "/")),
                    "runtime nested mount is writable")
        for device in ("null", "zero", "random", "urandom"):
            source, target = "/dev/" + device, self.root + "/dev/" + device
            require(stat.S_ISCHR(os.stat(source).st_mode), "device type mismatch")
            pathlib.Path(target).touch()
            command(["/usr/bin/mount", "--bind", source, target])
            self.bound.append(target)
            command(["/usr/bin/mount", "-o", "remount,bind,ro,nosuid,noexec", target])
        command(["/usr/bin/mount", "-t", "proc", "-o", "ro,nosuid,nodev,noexec", "proc", self.root + "/proc"])
        self.bound.append(self.root + "/proc")
        require(os.readlink(self.root + "/proc/self") == "1", "fresh procfs PID view required")
        require(len({os.stat(self.root + path).st_dev for path in VOLUME_DIRECTORIES}) == 1,
                "writable paths do not share tmpfs")
        actual = [m for m in mounts() if m["point"] == self.root or m["point"].startswith(self.root + "/")]
        allowed = set(self.bound)
        runtime = [self.root + p for p in self.record["profile"]["runtimeRoots"]]
        require(all(m["point"] in allowed or any(m["point"].startswith(p + "/") for p in runtime) for m in actual),
                "unexpected mount in payload view")
        require(all(m["point"] == self.root or "ro" in m["options"] for m in actual), "writable secondary mount")

    def execute(self):
        # Popen closes every descriptor other than streamed stdio after preexec.
        self.child = subprocess.Popen(self.record["request"]["job"]["argv"],
                                      preexec_fn=lambda: drop_privileges(self.root, self.record["uid"], self.record["gid"]),
                                      close_fds=True, env=ENVIRONMENT)
        return self.child.wait(timeout=self.record["profile"]["maxRuntimeSeconds"])

    def drain(self):
        # Namespace PID1 may kill(-1) without signalling itself or host processes.
        # Repeat kill/reap until waitpid says no children, including reparented,
        # detached sessions. A leader exit is never used as drain evidence.
        require(self.private_pid and os.getpid() == 1, "refusing drain outside private PID1")
        deadline = time.monotonic() + 5
        while True:
            try:
                os.kill(-1, signal.SIGKILL)
            except ProcessLookupError:
                pass
            try:
                while True:
                    pid, _ = os.waitpid(-1, os.WNOHANG)
                    if pid == 0:
                        break
            except ChildProcessError:
                return
            require(time.monotonic() < deadline, "descendant drain unverified")
            time.sleep(.02)

    def teardown(self):
        if not self.bound:
            return
        require(self.private_pid and os.getpid() == 1, "refusing teardown outside private PID1")
        require(self.identity is not None and self.pin is not None, "mount identity missing; retained")
        info = os.stat(self.root, follow_symlinks=False)
        pinned = os.fstat(self.pin)
        entry = next(m for m in mounts() if m["point"] == self.root)
        require((entry["id"], entry["device"], info.st_dev, info.st_ino) == self.identity
                and (pinned.st_dev, pinned.st_ino) == self.identity[2:], "mount identity changed; retained")
        os.close(self.pin)
        self.pin = None
        # Enumerate nested runtime mounts, deepest first. No lazy/force unmount.
        entries = [m for m in mounts() if m["point"].startswith(self.root + "/")]
        for entry in sorted(entries, key=lambda m: len(m["point"]), reverse=True):
            command(["/usr/bin/umount", "--", entry["point"]])
        entry = next(m for m in mounts() if m["point"] == self.root)
        info = os.stat(self.root, follow_symlinks=False)
        require((entry["id"], entry["device"], info.st_dev, info.st_ino) == self.identity, "root identity changed")
        command(["/usr/bin/umount", "--", self.root])
        require(not any(m["point"] == self.root or m["point"].startswith(self.root + "/") for m in mounts()),
                "unmount unverified")
        self.bound.clear()


def lifecycle(operations):
    """Injected operations permit offline fault/order tests without root execution."""
    code, failure = 125, None
    try:
        operations.namespace()
        operations.mount()
        code = operations.execute()
    except Exception as error:
        failure = error
    # Teardown is forbidden if drain is uncertain, even after partial setup.
    try:
        operations.drain()
        operations.teardown()
    except Exception as error:
        raise Invalid("drain/teardown unverified; root state retained") from error
    if failure:
        raise Invalid("job setup/execution failed") from failure
    return code if 0 <= code <= 124 else 125


def namespace_entry(state):
    installed()
    require(re.fullmatch(re.escape(STATE_DIRECTORY) + r"/job-[a-z0-9_]+", state), "invalid state path")
    trusted_directory(state)
    require(os.stat(state).st_mode & 0o777 == 0o700, "state permissions mismatch")
    require(os.getpid() == 1, "internal entry requires namespace PID1")
    # Claim before reading mutable lifecycle state. Duplicate/replayed internal
    # entry cannot create a second namespace for the same root/state identity.
    claim = os.open(state + "/namespace.claim", os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    os.close(claim)
    record = load_json_fd(trusted_file(state + "/journal.json"), MAX_JOURNAL_BYTES)
    require(record["status"] == "created", "state not fresh")
    require(pwd.getpwuid(record["uid"]).pw_gid == record["gid"], "caller changed")
    operations = NamespaceJob(state, record)
    try:
        code = lifecycle(operations)
        record.update(status="unmounted", exitCode=code)
        journal(state, record)
        return code
    except Exception:
        record["status"] = "unverified"
        journal(state, record)
        return 125


def run(request):
    validate_request(request)
    installed()
    uid, gid = caller()
    profile = load_profile(request["runtimeProfile"], uid)
    require_ptrace_policy()
    validate_fds(uid, profile["runtimeRoots"])
    for key in ("bytes", "inodes"):
        require(request["storage"][key] <= profile["max" + key.capitalize()], "storage exceeds profile")
    observed_scope = scope(profile, request, uid, gid)
    record = {"status": "created", "request": request, "profile": profile, "uid": uid, "gid": gid,
              "scopeObserved": observed_scope, "bootId": pathlib.Path("/proc/sys/kernel/random/boot_id").read_text().strip(),
              "hostPidNamespace": os.readlink("/proc/self/ns/pid"),
              "hostMountNamespace": os.readlink("/proc/self/ns/mnt"), "rootIdentity": None}
    # Reserve space for mount identity and final status before creating any state.
    require(len(journal_bytes(record)) <= MAX_JOURNAL_BYTES - 4096, "lifecycle journal has no metadata headroom")
    os.environ.clear()
    os.environ.update(PRIVILEGED_ENV)
    os.umask(0o077)
    try:
        os.mkdir(STATE_DIRECTORY, 0o700)
    except FileExistsError:
        pass
    trusted_directory(STATE_DIRECTORY)
    require(os.stat(STATE_DIRECTORY).st_mode & 0o777 == 0o700, "state parent permissions mismatch")
    state = tempfile.mkdtemp(prefix="job-", dir=STATE_DIRECTORY)
    root = state + "/root"
    os.mkdir(root, 0o700)
    original = os.stat(root)
    record["rootIdentity"] = [original.st_dev, original.st_ino]
    journal(state, record)
    # Independent lifetime enforcement belongs to the already proven outer
    # nativeScope deadline. Neither this process nor its child pins that proof.
    result = subprocess.run(["/usr/bin/unshare", "--mount", "--pid", "--fork", "--kill-child=KILL",
                             INTERPRETER, "-I", "-B", INSTALLED_HELPER, "_namespace", state],
                            env=PRIVILEGED_ENV, close_fds=True,
                            timeout=profile["maxRuntimeSeconds"] + 30)
    final = load_json_fd(trusted_file(state + "/journal.json"), MAX_JOURNAL_BYTES)
    require(final["status"] == "unmounted" and final["exitCode"] == result.returncode,
            "namespace result/teardown unverified; state retained")
    now = os.stat(root, follow_symlinks=False)
    require([now.st_dev, now.st_ino] == record["rootIdentity"], "underlying root identity changed")
    os.rmdir(root)
    os.unlink(state + "/journal.json")
    os.unlink(state + "/namespace.claim")
    os.rmdir(state)
    return result.returncode


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise Invalid("duplicate JSON field")
        result[key] = value
    return result


def reject_constant(_value):
    raise Invalid("non-finite JSON number")


def main():
    operation = sys.argv[1] if len(sys.argv) >= 2 else ""
    try:
        if operation == "_namespace" and len(sys.argv) == 3:
            return namespace_entry(sys.argv[2])
        require(len(sys.argv) == 2 and operation in ("plan", "run"),
                "usage: python3 -I native-storage.py plan|run < request.json")
        if operation == "run":
            # Read exactly through the newline. Python buffering must not consume
            # bytes belonging to streamed job stdin after the request record.
            raw = bytearray()
            while len(raw) <= MAX_REQUEST_BYTES:
                byte = os.read(0, 1)
                if not byte or byte == b"\n":
                    break
                raw.extend(byte)
        else:
            raw = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
        require(len(raw) <= MAX_REQUEST_BYTES, "request exceeds 65536 bytes")
        request = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_object,
                             parse_constant=reject_constant)
        validate_request(request)
        if operation == "run":
            return run(request)
        response = plan(request)
        code = 0
    except (Invalid, ValueError, OSError, KeyError, RecursionError, subprocess.SubprocessError) as error:
        message = str(error) if isinstance(error, Invalid) else "invalid request or missing runtime prerequisite"
        response = {"protocol": PROTOCOL, "status": "invalid", "error": message,
                    "executionSupported": False}
        code = 2
        if operation in ("run", "_namespace"):
            # stdout/stderr carry workload bytes. Never emit authoritative control
            # records here, even on refusal. Integration needs a separate channel.
            sys.stderr.write("native-storage diagnostic: " + message + "\n")
            return 125
    sys.stdout.write(json.dumps(response, ensure_ascii=True, separators=(",", ":")) + "\n")
    return code


if __name__ == "__main__":
    sys.exit(main())
