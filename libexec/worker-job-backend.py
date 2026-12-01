"""Callable inert backend observation, never a launcher CLI or qualification receipt.

The trusted caller has already placed this unprivileged process in the admitted
image and private PID/network namespaces, raised private lo, and sealed the whole
release. This module cannot prove those properties. The parent must kill/reap ALL
namespace descendants and prove scope drain even after success or an exception.
IO is an in-process offline-test seam only. No caller JSON, URLs or argv accepted.
"""
from datetime import datetime
import http.client
import io
import json
import os
from pathlib import Path
import re
import select
import socket
import stat
import subprocess
import time
import uuid

WORK = '/work'
BASE = '/work/t3'
HOME = '/work/home'
PORT = 43871
MAX_OUTPUT = 65536
MAX_TOKEN = 4096
MAX_HTTP = 65536
SECONDS = 20
DRIVERS = ('codex', 'claudeAgent', 'cursor', 'fx', 'opencode', 'antigravity',
           'kiro', 'pi', 'muse', 'acpRegistry', 'grok')
GAPS = ('installed-binary-source-lineage-unattested',
        'installed-provider-inventory-and-settings-compatibility-unqualified',
        'namespace-image-native-compatibility-and-scope-drain-owned-by-parent')


class BackendObservationError(RuntimeError):
    """Static, secret-free refusal. Partial private state is retained."""


def _require(ok, code):
    if not ok:
        raise BackendObservationError(code) from None


def _http(path, token, deadline):
    """One fixed loopback connection. No proxy, redirect, cookie or retry support."""
    headers = ('GET ' + path + ' HTTP/1.1\r\nHost: 127.0.0.1:' + str(PORT) +
               '\r\nConnection: close\r\nx-t3-orchestration-protocol: 2\r\n')
    if token is not None:
        headers += 'Authorization: Bearer ' + token + '\r\n'
    with socket.create_connection(('127.0.0.1', PORT),
                                  timeout=max(.001, deadline-time.monotonic())) as sock:
        sock.sendall((headers + '\r\n').encode('ascii'))
        sock.setblocking(False)
        raw = bytearray()
        while True:
            remaining = deadline-time.monotonic()
            _require(remaining > 0, 'http-deadline')
            _require(select.select([sock], [], [], remaining)[0], 'http-deadline')
            chunk = sock.recv(min(8192, MAX_HTTP + 8192 + 1 - len(raw)))
            if not chunk:
                break
            raw.extend(chunk)
            _require(len(raw) <= MAX_HTTP + 8192, 'http-response-too-large')
    class ResponseSocket:
        def makefile(self, *args, **kwargs):
            return io.BytesIO(raw)
    response = http.client.HTTPResponse(ResponseSocket())
    response.begin()
    _require(response.length is None or response.length <= MAX_HTTP, 'http-response-too-large')
    body = response.read(MAX_HTTP + 1)
    _require(len(body) <= MAX_HTTP, 'http-response-too-large')
    return response.status, body


class IO:
    path = staticmethod(Path)
    popen = staticmethod(subprocess.Popen)
    http = staticmethod(_http)
    clock = staticmethod(time.monotonic)
    sleep = staticmethod(time.sleep)


def _private(path, uid):
    info = path.lstat()
    _require(stat.S_ISDIR(info.st_mode) and info.st_uid == uid
             and stat.S_IMODE(info.st_mode) == 0o700, 'nonprivate-directory')


def _runtime(binary, io_):
    _require(type(binary) is str and re.fullmatch(
        r'/var/lib/orq-runtime-qualification-[0-9a-f]{32}/t3-release/t3', binary),
        'fixed-sealed-binary-required')
    path = Path('/')
    for component in Path(binary).parts[1:]:
        path /= component
        info = io_.path(str(path)).lstat()
        forbidden = 0o222 if str(path).startswith('/var/lib/orq-runtime-qualification-') else 0o022
        _require(info.st_uid == 0 and not info.st_mode & forbidden, 'runtime-not-protected')
        _require(not stat.S_ISLNK(info.st_mode), 'runtime-symlink')
        _require(stat.S_ISREG(info.st_mode) and bool(info.st_mode & 0o111)
                 if str(path) == binary else stat.S_ISDIR(info.st_mode), 'runtime-type')


def _write(path, data):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'wb') as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())


def _read(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        info = os.fstat(stream.fileno())
        _require(stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid()
                 and not info.st_mode & 0o077 and info.st_size <= MAX_HTTP, 'unsafe-state-file')
        data = stream.read(MAX_HTTP + 1)
        _require(len(data) <= MAX_HTTP, 'state-file-too-large')
        return data


def _stop(process):
    """Only signal the actual owned Popen leader. Parent owns descendant drain."""
    if process is None:
        return
    try:
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=1)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=1)
        else:
            process.wait(timeout=1)
    except Exception:
        raise BackendObservationError('owned-process-cleanup-failed') from None
    finally:
        for pipe in (process.stdout, process.stderr):
            if pipe is not None:
                pipe.close()


def observe_backend(binary_path, *, _io=None):
    """Create fresh /work/{home,t3}, observe auth rejection and zero projects.

    Uses fixed port 43871 and a 20-second observation deadline. Runtime path is
    trusted and sealed by root, never source or an installation on PATH. Returns
    only allowlisted metadata. Does not attest provider inventory or disablement
    in the installed release; native root qualification must close those gaps.
    Refusals never include subprocess output, HTTP bodies or exception strings.
    """
    io_ = _io or IO()
    server = issuer = log = None
    try:
        _require(os.geteuid() != 0, 'unprivileged-caller-required')
        _runtime(binary_path, io_)
        _private(io_.path(WORK), os.geteuid())
        # No existing base, HOME or symlink is adopted, including after a failure.
        for name in (BASE, HOME):
            _require(not os.path.lexists(io_.path(name)), 'fresh-state-required')
        io_.path(BASE).mkdir(mode=0o700)
        io_.path(HOME).mkdir(mode=0o700)
        userdata = io_.path(BASE) / 'userdata'
        userdata.mkdir(mode=0o700)
        settings = {'providerInstances': {d: {'driver': d, 'enabled': False,
                    'config': {'enabled': False}, 'environment': {}} for d in DRIVERS},
                    'mcpServers': {}, 'projectSettingsOverrides': {}, 'textGenerators': {},
                    'secretProviders': {}, 'usageLimitSources': {}}
        _write(userdata / 'settings.json', json.dumps(settings).encode())
        for name in ('tmp', 'cache', 'config', 'data'):
            (io_.path(HOME) / name).mkdir(mode=0o700)
        env = {'HOME': HOME, 'PATH': '/usr/bin:/bin', 'TMPDIR': HOME+'/tmp',
               'XDG_CACHE_HOME': HOME+'/cache', 'XDG_CONFIG_HOME': HOME+'/config',
               'XDG_DATA_HOME': HOME+'/data', 'T3CODE_HOME': BASE, 'LANG': 'C.UTF-8'}
        deadline = io_.clock() + SECONDS
        log_path = io_.path(WORK) / 'backend-output'
        log = os.fdopen(os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL |
                               os.O_NOFOLLOW, 0o600), 'wb')
        output_size = 0
        def spawn(args):
            p = io_.popen([binary_path] + args, cwd=WORK, env=env.copy(),
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, start_new_session=True, close_fds=True, umask=0o077)
            # Register ownership before any fallible pipe operation.
            return p
        def drain(p, limit, capture=False):
            nonlocal output_size
            collected = bytearray()
            for pipe in (p.stdout, p.stderr):
                os.set_blocking(pipe.fileno(), False)
                while True:
                    try:
                        chunk = os.read(pipe.fileno(), 8192)
                    except BlockingIOError:
                        break
                    if not chunk:
                        break
                    if capture:
                        _require(len(collected) + len(chunk) <= limit, 'auth-output-too-large')
                        # stderr is bounded but is never accepted as a token.
                        if pipe is p.stdout:
                            collected.extend(chunk)
                        else:
                            _require(False, 'auth-stderr')
                    else:
                        output_size += len(chunk)
                        _require(output_size <= MAX_OUTPUT, 'server-output-too-large')
                        log.write(chunk)
            return bytes(collected)
        def alive():
            _require(io_.clock() < deadline, 'observation-deadline')
            drain(server, MAX_OUTPUT)
            _require(server.poll() is None, 'server-exited')
        # The local CLI and server claim the same home ownership database.
        # Complete and reap local auth initialization before starting the server.
        # This is not a vendor-account login.
        issuer = spawn(['auth', 'session', 'issue', '--token-only', '--ttl', '2m', '--base-dir', BASE])
        raw_token = bytearray()
        while True:
            _require(io_.clock() < deadline, 'observation-deadline')
            raw_token.extend(drain(issuer, MAX_TOKEN, True))
            _require(len(raw_token) <= MAX_TOKEN, 'auth-output-too-large')
            if issuer.poll() is not None:
                raw_token.extend(drain(issuer, MAX_TOKEN, True))
                break
            io_.sleep(.02)
        _require(issuer.wait(timeout=1) == 0, 'auth-command-failed')
        # The CLI formatter and Console.log may each append one LF.
        # Accept only that bounded framing, never general whitespace or lines.
        _require(len(raw_token) <= MAX_TOKEN and re.fullmatch(rb'[A-Za-z0-9_.~+/-]{16,4095}\n{0,2}', raw_token),
                 'malformed-auth-token')
        token = raw_token.decode('ascii').strip()
        server = spawn(['serve', '--base-dir', BASE, '--host', '127.0.0.1', '--port', str(PORT)])
        def request(path, bearer=None):
            alive()
            status, body = io_.http(path, bearer, min(deadline, io_.clock()+2))
            alive()
            _require(type(status) is int and type(body) is bytes and len(body) <= MAX_HTTP,
                     'invalid-http-response')
            return status, body
        # Bounded startup retry only on connection refusal, never on bad HTTP/auth.
        while True:
            try:
                status, body = request('/.well-known/t3/environment')
                if status == 503:
                    # T3 listens before migrations/command readiness complete.
                    # Only its exact startup envelope is retryable, never auth,
                    # redirects, arbitrary failures, or a successful verdict.
                    try:
                        startup = json.loads(body)
                    except (ValueError, UnicodeError):
                        raise BackendObservationError('descriptor-http-failed') from None
                    _require(type(startup) is dict and set(startup) == {'status', 'migration'}
                             and startup['status'] == 'starting', 'descriptor-http-failed')
                    migration = startup['migration']
                    _require(migration is None or
                             (type(migration) is dict and set(migration) == {'current', 'total'}
                              and type(migration['current']) is int and type(migration['total']) is int
                              and 0 <= migration['current'] <= migration['total']
                              and migration['total'] > 0), 'descriptor-http-failed')
                    io_.sleep(min(1, max(0, deadline - io_.clock())))
                    continue
                break
            except ConnectionRefusedError:
                alive()
                io_.sleep(.05)
        _require(status == 200, 'descriptor-http-failed')
        descriptor = json.loads(body)
        environment_id = _read(userdata / 'environment-id').decode().strip()
        _require(str(uuid.UUID(environment_id)) == environment_id, 'invalid-environment-id')
        _require(type(descriptor) is dict and descriptor.get('environmentId') == environment_id
                 and descriptor.get('orchestrationProtocolVersion') == 2, 'environment-binding-failed')
        status, _ = request('/api/projects')
        _require(status == 401, 'unauthenticated-command-not-refused')
        status, body = request('/api/projects', token)
        _require(status == 200, 'authenticated-command-failed')
        snapshot = json.loads(body)
        _require(type(snapshot) is dict and snapshot.get('projects') == []
                 and type(snapshot.get('updatedAt')) is str and len(snapshot['updatedAt']) <= 64,
                 'nonempty-or-invalid-projects')
        _require(datetime.fromisoformat(snapshot['updatedAt'].replace('Z', '+00:00')).tzinfo is not None,
                 'invalid-snapshot-timestamp')
        runtime_path = userdata / 'server-runtime.json'
        runtime_bound = False
        if os.path.lexists(runtime_path):
            runtime = json.loads(_read(runtime_path))
            _require(type(runtime) is dict and runtime.get('version') == 1
                     and runtime.get('pid') == server.pid and runtime.get('port') == PORT
                     and runtime.get('origin') == f'http://127.0.0.1:{PORT}', 'runtime-binding-failed')
            runtime_bound = True
        _require(_read(userdata / 'environment-id').decode().strip() == environment_id,
                 'environment-identity-changed')
        alive()
        return {'protocol': 'orq-inert-backend-observation-v1', 'environmentId': environment_id,
                'serverPid': server.pid, 'runtimeFileBound': runtime_bound,
                'unauthenticatedStatus': 401, 'authenticatedStatus': 200, 'projects': 0,
                'gaps': list(GAPS) + ([] if runtime_bound else ['server-runtime-file-unavailable'])}
    except BackendObservationError:
        raise
    except Exception:
        raise BackendObservationError('backend-observation-failed') from None
    finally:
        try:
            _stop(issuer)
        finally:
            try:
                _stop(server)
            finally:
                if log is not None:
                    log.close()
