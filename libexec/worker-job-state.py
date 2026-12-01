"""Durable state for the inert whole-job fixture, with no executable entry point.

Provision ledger.json ({protocol, sequence: 0, allocations: []}) and ledger.lock
out of band, both 0600 in a protected 0700 directory. Missing state never resets.
Caller authentication, root profiles and kernel observations belong to the trusted
integrator. expected_uid is solely an ownership injection for unprivileged tests.
A trusted root can restore an old valid ledger; detecting that requires an external
monotonic witness. This store cannot detect such rollback or qualify native launch.
"""
import contextlib
import copy
import fcntl
import hashlib
import json
import os
import re
import stat
import threading
import time
import uuid

PROTOCOL = "t3-worker-job-state-v1"
MAX_LEDGER = 8 * 1024 * 1024
MAX_RECORDS = 4096
MAX_REQUEST = 16384
MAX_INTEGER = (1 << 53) - 1
RESOURCES = ("cpuQuotaPercent", "memoryMaxBytes", "tasksMax", "retainedStorageBytes")
LIMITS = ("maxAllocations", "maxLedgerBytes") + RESOURCES
IDENTITY = ("bootId", "invocationId", "cgroupPath", "cgroupDevice", "cgroupInode")


class Refused(ValueError):
    pass


def require(condition, reason):
    if not condition:
        raise Refused(reason)


def fields(value, names):
    require(type(value) is dict and set(value) == set(names), "invalid-fields")


def integer(value, zero=False):
    require(type(value) is int and (0 if zero else 1) <= value <= MAX_INTEGER, "invalid-integer")
    return value


def identifier(value):
    require(type(value) is str and 0 < len(value.encode("utf-8")) <= 1024
            and all(32 < ord(c) < 127 for c in value), "invalid-identifier")
    return value


def canonical(value):
    # Limit nesting, types and numbers before encoding. No NaN, bool-as-int or keys
    # coerced to strings may create two requests with the same apparent identity.
    def check(item, depth=0):
        require(depth <= 32, "json-too-deep")
        if type(item) is dict:
            require(all(type(k) is str for k in item), "invalid-json-key")
            for child in item.values():
                check(child, depth + 1)
        elif type(item) is list:
            for child in item:
                check(child, depth + 1)
        elif type(item) is int:
            require(abs(item) <= MAX_INTEGER, "invalid-json-integer")
        else:
            require(item is None or type(item) in (str, bool), "invalid-json-value")
    check(value)
    try:
        return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("ascii")
    except (ValueError, UnicodeError, RecursionError):
        raise Refused("invalid-json") from None


def digest(value):
    return hashlib.sha256(canonical(value)).hexdigest()


def decode(raw):
    def unique(pairs):
        result = {}
        for key, value in pairs:
            require(key not in result, "duplicate-json-key")
            result[key] = value
        return result
    try:
        value = json.loads(raw, object_pairs_hook=unique)
        canonical(value)
        return value
    except (ValueError, UnicodeError, RecursionError):
        raise Refused("invalid-ledger-json") from None


def profile(value):
    fields(value, ("name", "callers", "limits", "reservation"))
    identifier(value["name"])
    callers = value["callers"]
    require(type(callers) is list and 1 <= len(callers) <= 128, "invalid-callers")
    for caller in callers:
        identifier(caller)
    require(len(set(callers)) == len(callers), "duplicate-caller")
    fields(value["limits"], LIMITS)
    fields(value["reservation"], RESOURCES + ("runtimeMaxSeconds",))
    for number in (*value["limits"].values(), *value["reservation"].values()):
        integer(number)
    require(value["limits"]["maxAllocations"] <= MAX_RECORDS
            and value["limits"]["maxLedgerBytes"] <= MAX_LEDGER, "invalid-metadata-bounds")
    for key in RESOURCES:
        require(value["reservation"][key] <= value["limits"][key], "reservation-exceeds-limit")
    require(len(canonical(value)) <= MAX_REQUEST, "profile-too-large")
    return value


def identity(value):
    fields(value, IDENTITY)
    require(type(value["bootId"]) is str and re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", value["bootId"]), "invalid-boot-id")
    require(type(value["invocationId"]) is str and re.fullmatch(r"[0-9a-f]{32}", value["invocationId"])
            and value["invocationId"] != "0" * 32, "invalid-invocation-id")
    path = value["cgroupPath"]
    require(type(path) is str and len(path) <= 4096
            and re.fullmatch(r"/(?:[A-Za-z0-9_.:@-]+/)*[A-Za-z0-9_.:@-]+", path)
            and all(p not in (".", "..") for p in path.split("/")), "invalid-cgroup-path")
    integer(value["cgroupDevice"], zero=True)
    integer(value["cgroupInode"])
    return value


def validate(ledger):
    fields(ledger, ("protocol", "sequence", "allocations"))
    require(ledger["protocol"] == PROTOCOL, "invalid-protocol")
    integer(ledger["sequence"], zero=True)
    records = ledger["allocations"]
    require(type(records) is list and len(records) <= MAX_RECORDS
            and ledger["sequence"] == len(records), "ledger-history-incomplete")
    ids, keys = set(), set()
    for generation, record in enumerate(records, 1):
        fields(record, ("allocationId", "generation", "callerId", "requestKey", "request", "requestDigest", "profile",
                        "createdAt", "deadline", "permit", "fenced", "identity"))
        require(type(record["allocationId"]) is str and re.fullmatch(r"[0-9a-f]{32}", record["allocationId"]), "invalid-allocation-id")
        require(record["allocationId"] not in ids and type(record["generation"]) is int
                and record["generation"] == generation, "duplicate-allocation")
        ids.add(record["allocationId"])
        key = (identifier(record["callerId"]), identifier(record["requestKey"]))
        require(key not in keys, "duplicate-request-key")
        keys.add(key)
        require(type(record["request"]) is dict and len(canonical(record["request"])) <= MAX_REQUEST
                and record["requestDigest"] == digest(record["request"]), "request-digest-mismatch")
        p = profile(record["profile"])
        require(record["callerId"] in p["callers"], "caller-not-authorized")
        integer(record["createdAt"])
        integer(record["deadline"])
        require(record["deadline"] == record["createdAt"] + p["reservation"]["runtimeMaxSeconds"], "deadline-mismatch")
        require(record["permit"] in ("unarmed", "armed", "spent", "unknown")
                and type(record["fenced"]) is bool, "invalid-lifecycle")
        if record["identity"] is not None:
            identity(record["identity"])
        require((record["permit"] == "spent") == (record["identity"] is not None), "consumption-identity-mismatch")
    # Bounds apply globally, including unknown, spent and fenced records. There is
    # deliberately no deletion or release path in this slice.
    for record in records:
        bounds = record["profile"]["limits"]
        require(len(records) <= bounds["maxAllocations"], "allocation-count-exceeded")
        for key in RESOURCES:
            require(sum(r["profile"]["reservation"][key] for r in records) <= bounds[key], "aggregate-" + key + "-exceeded")
    return ledger


def metadata(info, owner, directory=False):
    require(info.st_uid == owner and (stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode))
            and stat.S_IMODE(info.st_mode) == (0o700 if directory else 0o600)
            and (directory or info.st_nlink == 1), "untrusted-filesystem-object")


class Authority:
    """Internal API. A returned snapshot never grants permission to run code.

    Use `with authority.locked():` around consume_launch and any future trusted
    blocked-bootstrap release so fencing uses the same lifecycle lock. Only a
    qualified root integrator may supply callers, profiles or kernel identity.
    """
    def __init__(self, rootDirectory, expected_uid=0):
        require(type(expected_uid) is int and expected_uid >= 0, "invalid-owner")
        path = os.fspath(rootDirectory)
        require(os.path.isabs(path) and all(p not in ("", ".", "..") for p in path[1:].split("/")), "invalid-authority-path")
        self.owner = expected_uid
        self.directory = None
        self._mutex = threading.RLock()
        self._depth = 0
        self._pid = os.getpid()
        fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        try:
            parts = path[1:].split("/")
            for part in parts:
                info = os.fstat(fd)
                require(stat.S_ISDIR(info.st_mode) and info.st_uid in (0, expected_uid)
                        and not info.st_mode & 0o022, "untrusted-authority-parent")
                child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=fd)
                os.close(fd)
                fd = child
            metadata(os.fstat(fd), self.owner, directory=True)
            self.directory = fd
            fd = None
            with self.locked():
                self._load()
        except BaseException:
            self.close()
            raise
        finally:
            if fd is not None:
                os.close(fd)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def close(self):
        with self._mutex:
            require(self._depth == 0, "authority-still-locked")
            if self.directory is not None:
                os.close(self.directory)
                self.directory = None

    def _file(self, name, flags):
        fd = os.open(name, flags | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_NONBLOCK, dir_fd=self.directory)
        try:
            metadata(os.fstat(fd), self.owner)
            return fd
        except BaseException:
            os.close(fd)
            raise

    @contextlib.contextmanager
    def locked(self):
        with self._mutex:
            require(self.directory is not None and self._pid == os.getpid(), "authority-closed-or-forked")
            if self._depth:
                self._depth += 1
                try:
                    yield self
                finally:
                    self._depth -= 1
                return
            fd = self._file("ledger.lock", os.O_RDWR)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX)
                require(os.path.samestat(os.fstat(fd), os.stat("ledger.lock", dir_fd=self.directory, follow_symlinks=False)), "lock-replaced")
                self._depth = 1
                try:
                    yield self
                finally:
                    self._depth = 0
            finally:
                os.close(fd)

    def _load(self):
        try:
            os.stat("ledger.pending", dir_fd=self.directory, follow_symlinks=False)
        except FileNotFoundError:
            pass
        else:
            raise Refused("incomplete-transaction")
        fd = self._file("ledger.json", os.O_RDONLY)
        try:
            require(os.fstat(fd).st_size <= MAX_LEDGER, "ledger-full")
            raw = bytearray()
            while len(raw) <= MAX_LEDGER:
                part = os.read(fd, min(65536, MAX_LEDGER + 1 - len(raw)))
                if not part:
                    break
                raw.extend(part)
            require(len(raw) <= MAX_LEDGER, "ledger-full")
            ledger = validate(decode(raw))
            self._check_bytes(ledger, len(raw))
            # A prior replace may be visible after its directory sync failed.
            # Replays must establish durability before granting any snapshot.
            os.fsync(fd)
            os.fsync(self.directory)
            return ledger
        finally:
            os.close(fd)

    @staticmethod
    def _check_bytes(ledger, size):
        limit = min([MAX_LEDGER] + [r["profile"]["limits"]["maxLedgerBytes"] for r in ledger["allocations"]])
        require(size <= limit, "ledger-full")

    def _save(self, ledger):
        raw = canonical(validate(ledger))
        self._check_bytes(ledger, len(raw))
        # One fixed staging slot bounds crash debris. An interrupted transaction
        # closes admission until trusted recovery; it cannot silently reuse a permit.
        fd = os.open("ledger.pending", os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                     0o600, dir_fd=self.directory)
        try:
            metadata(os.fstat(fd), self.owner)
            with os.fdopen(fd, "wb", closefd=False) as stream:
                stream.write(raw)
                stream.flush()
                os.fsync(fd)
            os.replace("ledger.pending", "ledger.json", src_dir_fd=self.directory, dst_dir_fd=self.directory)
            os.fsync(self.directory)
        finally:
            os.close(fd)

    @staticmethod
    def _find(ledger, allocation):
        require(type(allocation) is dict, "invalid-allocation")
        found = next((r for r in ledger["allocations"] if r["allocationId"] == allocation.get("allocationId")), None)
        require(found is not None and type(allocation.get("generation")) is int
                and found["generation"] == allocation["generation"], "allocation-not-found")
        return found

    def reserve(self, caller_id, request_key, full_request, root_profile, now):
        caller_id, request_key = identifier(caller_id), identifier(request_key)
        require(type(full_request) is dict and len(canonical(full_request)) <= MAX_REQUEST, "invalid-request")
        p = profile(copy.deepcopy(root_profile))
        require(caller_id in p["callers"], "caller-not-authorized")
        integer(now)
        integer(now + p["reservation"]["runtimeMaxSeconds"])
        with self.locked():
            ledger = self._load()
            record = next((r for r in ledger["allocations"] if (r["callerId"], r["requestKey"]) == (caller_id, request_key)), None)
            if record is not None:
                require(record["requestDigest"] == digest(full_request) and record["profile"] == p, "request-key-conflict")
                return copy.deepcopy(record)
            require(len(ledger["allocations"]) < MAX_RECORDS, "ledger-full")
            record = {"allocationId": uuid.uuid4().hex, "generation": ledger["sequence"] + 1,
                      "callerId": caller_id, "requestKey": request_key, "request": copy.deepcopy(full_request),
                      "requestDigest": digest(full_request), "profile": p, "createdAt": now,
                      "deadline": now + p["reservation"]["runtimeMaxSeconds"], "permit": "unarmed", "fenced": False, "identity": None}
            ledger["allocations"].append(record)
            ledger["sequence"] += 1
            self._save(ledger)
            return copy.deepcopy(record)

    def recover(self, caller_id, request_key):
        identifier(caller_id)
        identifier(request_key)
        with self.locked():
            ledger = self._load()
            record = next((r for r in ledger["allocations"] if (r["callerId"], r["requestKey"]) == (caller_id, request_key)), None)
            require(record is not None, "request-not-found")
            return copy.deepcopy(record)

    def arm(self, allocation):
        with self.locked():
            ledger = self._load()
            record = self._find(ledger, allocation)
            require(not record["fenced"] and record["permit"] in ("unarmed", "armed"), "permission-not-armable")
            require(time.time() < record["deadline"], "deadline-expired")
            if record["permit"] != "armed":
                record["permit"] = "armed"
                self._save(ledger)
            return copy.deepcopy(record)

    def consume_launch(self, allocation, trusted_kernel_identity):
        observed = copy.deepcopy(identity(trusted_kernel_identity))
        with self.locked():
            ledger = self._load()
            record = self._find(ledger, allocation)
            require(not record["fenced"] and record["permit"] == "armed", "permission-not-consumable")
            require(time.time() < record["deadline"], "deadline-expired")
            record["permit"], record["identity"] = "spent", observed
            self._save(ledger)
            return copy.deepcopy(record)

    def fence(self, allocation):
        with self.locked():
            ledger = self._load()
            record = self._find(ledger, allocation)
            if not record["fenced"]:
                record["fenced"] = True
                self._save(ledger)
            return copy.deepcopy(record)
