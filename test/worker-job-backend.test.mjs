import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('../libexec/worker-job-backend.py', import.meta.url));
const fixture = String.raw`
import io, json, os, pathlib, runpy, socket, stat, subprocess, sys, tempfile
from types import SimpleNamespace
from unittest.mock import patch
from contextlib import contextmanager
m = runpy.run_path(sys.argv[1])
observe = m['observe_backend']
g = observe.__globals__
Error = m['BackendObservationError']
BINARY = '/var/lib/orq-runtime-qualification-' + 'a'*32 + '/t3-release/t3'
ID = '01234567-89ab-4cde-8fab-0123456789ab'
TOKEN = b'local-secret-control-token-never-report\n'
REAL_POPEN = subprocess.Popen
REAL_FSTAT = os.fstat
UID = os.geteuid() or 1001

class MappedPath(type(pathlib.Path())):
    def lstat(self):
        info = super().lstat()
        attrs = {k:getattr(info,k) for k in dir(info) if k.startswith('st_')}
        attrs['st_uid'] = 0 if 'orq-runtime-qualification-' in str(self) or str(self).endswith(('/var','/var/lib')) else UID
        return SimpleNamespace(**attrs)

class Process:
    def __init__(self, pid, output=b'', error=b'', done=False, code=0, stubborn=False):
        self.pid, self.done, self.code, self.stubborn = pid, done, code, stubborn
        self.signals = []
        self.stdout = self.pipe(output)
        self.stderr = self.pipe(error)
    def pipe(self, content):
        r,w = os.pipe()
        # Large output tests attach several small chunks through os.read patches.
        os.write(w, content)
        os.close(w)
        return os.fdopen(r,'rb')
    def poll(self):
        return self.code if self.done else None
    def terminate(self):
        self.signals.append('terminate')
        self.done = not self.stubborn
    def kill(self):
        self.signals.append('kill')
        self.done = True
    def wait(self, timeout):
        if not self.done:
            raise subprocess.TimeoutExpired('owned-fixture', timeout)
        self.signals.append('wait')
        return self.code

class FakeIO:
    def __init__(self, root):
        self.root = root
        self.calls, self.requests, self.processes = [], [], []
        self.responses = {}
        self.now = 0
        self.server_output = b''
        self.token_output, self.token_error, self.token_code = TOKEN, b'', 0
        self.server_exited = False
        self.token_hangs = False
        self.runtime_pid = 9001
        self.runtime_missing = False
        self.stubborn = False
        self.refusals = 0
        self.starting = 0
        self.migration = None
    def path(self, name):
        return MappedPath(str(self.root) + name)
    def clock(self): return self.now
    def sleep(self, seconds): self.now += seconds
    def popen(self, args, **kw):
        self.calls.append((args,kw))
        assert args[0] == BINARY
        assert kw['env']['HOME']=='/work/home' and kw['cwd']=='/work'
        assert kw['env']['T3CODE_HOME']=='/work/t3'
        assert not any(k in kw['env'] for k in ('OPENAI_API_KEY','HTTP_PROXY','SSH_AUTH_SOCK','NODE_OPTIONS'))
        settings=json.loads((self.path('/work/t3/userdata/settings.json')).read_bytes())
        assert set(settings['providerInstances']) == set(g['DRIVERS'])
        assert all(v['enabled'] is False and v['config']['enabled'] is False
                   and v['environment']=={} for v in settings['providerInstances'].values())
        assert settings['mcpServers']=={} and settings['projectSettingsOverrides']=={}
        assert not (self.path('/work/home')/'.t3').exists()
        if args[1]=='serve':
            assert args[1:]==['serve','--base-dir','/work/t3','--host','127.0.0.1','--port','43871']
            assert not (self.path('/work/t3/userdata')/'environment-id').exists()
            p=Process(9001,self.server_output,done=self.server_exited,stubborn=self.stubborn)
            self.write('environment-id',ID.encode())
            if not self.runtime_missing:
                self.write('server-runtime.json',json.dumps(dict(version=1,pid=self.runtime_pid,
                    port=43871,origin='http://127.0.0.1:43871')).encode())
        else:
            assert args[1:]==['auth','session','issue','--token-only','--ttl','2m','--base-dir','/work/t3']
            p=Process(9002,self.token_output,self.token_error,done=not self.token_hangs,code=self.token_code)
        self.processes.append(p)
        return p
    def write(self,name,data):
        p=self.path('/work/t3/userdata')/name
        p.write_bytes(data)
        p.chmod(0o600)
    def http(self,path,token,deadline):
        self.requests.append((path,token,deadline))
        assert deadline <= self.now+2
        if self.refusals:
            self.refusals-=1
            raise ConnectionRefusedError('secret-never-report')
        if (path,token is not None) in self.responses:
            value=self.responses[(path,token is not None)]
            if isinstance(value,Exception): raise value
            return value
        if path=='/.well-known/t3/environment':
            if self.starting:
                self.starting-=1
                return 503,json.dumps(dict(status='starting',migration=self.migration)).encode()
            return 200,json.dumps(dict(environmentId=ID,orchestrationProtocolVersion=2)).encode()
        assert path=='/api/projects'
        if token is None: return 401,b'secret-negative-body'
        assert token==TOKEN.decode().strip()
        return 200,b'{"projects":[],"updatedAt":"2026-12-01T00:00:00.000Z"}'

@contextmanager
def case():
    with tempfile.TemporaryDirectory(prefix='orq-backend-unit-') as temp:
        root=pathlib.Path(temp)
        (root/'work').mkdir(mode=0o700)
        binary=root/BINARY[1:]
        binary.parent.mkdir(parents=True)
        # Explicit trusted-runtime modes, independent of the host's umask.
        for ancestor in (root/'var', root/'var/lib'):
            ancestor.chmod(0o755)
        binary.write_bytes(b'INERT: never executable code')
        binary.chmod(0o555)
        for p in (binary.parent,binary.parent.parent): p.chmod(0o555)
        f=FakeIO(root)
        def metadata(fd):
            info=REAL_FSTAT(fd)
            attrs={k:getattr(info,k) for k in dir(info) if k.startswith('st_')}
            attrs['st_uid']=UID
            return SimpleNamespace(**attrs)
        # No real process or socket is permitted anywhere in these tests.
        with patch.object(os,'geteuid',lambda:UID), patch.object(os,'fstat',metadata), \
             patch.object(subprocess,'Popen',side_effect=AssertionError('real process forbidden')), \
             patch.object(socket,'create_connection',side_effect=AssertionError('real network forbidden')):
            yield f
        for p in (binary.parent.parent,binary.parent): p.chmod(0o700)

def process(f,pid): return next(p for p in f.processes if p.pid==pid)
def run(f,binary=BINARY): return observe(binary,_io=f)
def refuses(f,code=None):
    try: run(f)
    except Error as e:
        assert 'secret' not in str(e) and 'token-never-report' not in str(e)
        if code: assert str(e)==code,(str(e),code)
    else: raise AssertionError('unexpected observation')
    assert all(p.done and p.stdout.closed and p.stderr.closed for p in f.processes)
`;
function python(body) {
  const result = spawnSync('python3', ['-I', '-B', '-c', fixture + '\n' + body, helper], {
    encoding: 'utf8', timeout: 10000, maxBuffer: 128 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, '');
}

test('deadline refusal suppresses secret-bearing connection context in formatted tracebacks', () => {
  python(String.raw`
import traceback
with case() as f:
    marker='synthetic-private-connection-diagnostic'
    def connection(path, token, deadline):
        f.now=g['SECONDS']+1
        raise ConnectionRefusedError(marker)
    f.http=connection
    try:
        run(f)
    except Error as error:
        formatted=traceback.format_exc()
        assert str(error)=='observation-deadline'
        assert marker not in formatted and 'ConnectionRefusedError' not in formatted
    else:
        raise AssertionError('expired connection unexpectedly accepted')
    assert all(p.done and p.stdout.closed and p.stderr.closed for p in f.processes)
`);
});

test('fresh disabled settings precede fixed argv; real authenticated command binds private identity', () => {
  python(String.raw`
with case() as f:
    f.refusals=2
    f.server_output=b'private backend diagnostics'
    with patch.dict(os.environ,{'OPENAI_API_KEY':'secret','HTTP_PROXY':'http://external','SSH_AUTH_SOCK':'/host/socket','NODE_OPTIONS':'--bad'}):
        obs=run(f)
    assert obs==dict(protocol='orq-inert-backend-observation-v1',environmentId=ID,serverPid=9001,
        runtimeFileBound=True,unauthenticatedStatus=401,authenticatedStatus=200,projects=0,gaps=list(g['GAPS']))
    assert 'secret' not in json.dumps(obs)
    assert not any(k in obs for k in ('ready','qualified','capacityReleased'))
    assert process(f,9001).signals==['terminate','wait']
    assert process(f,9002).signals==['wait','wait']
    assert (f.path('/work')/'backend-output').read_bytes()==f.server_output
    for p in (f.path('/work/t3/userdata/settings.json'),f.path('/work/backend-output')):
        assert stat.S_IMODE(p.stat().st_mode)==0o600
    assert [r[:2] for r in f.requests][-2:]==[('/api/projects',None),('/api/projects',TOKEN.decode().strip())]
`);
});

test('rejects reused state, symlinks, public work and unsealed or source binaries before process launch', () => {
  python(String.raw`
for target in ('/work/t3','/work/home'):
    for link in (False,True):
        with case() as f:
            p=f.path(target)
            p.symlink_to(f.path('/work')) if link else p.mkdir(mode=0o700)
            refuses(f,'fresh-state-required')
            assert not f.calls
with case() as f:
    f.path('/work').chmod(0o755)
    refuses(f,'nonprivate-directory')
    assert not f.calls
for bad in ('/source/t3','t3','/usr/bin/t3',BINARY+'/../t3'):
    with case() as f:
        try: run(f,bad)
        except Error as e: assert str(e)=='fixed-sealed-binary-required'
        else: assert False
        assert not f.calls
with case() as f:
    f.path(BINARY).chmod(0o755)
    refuses(f,'runtime-not-protected')
    assert not f.calls
with case() as f:
    binary=f.path(BINARY)
    binary.parent.chmod(0o755)
    binary.unlink()
    binary.symlink_to('/host/t3')
    binary.parent.chmod(0o555)
    refuses(f,'runtime-not-protected')
    assert not f.calls
`);
});

test('refuses bad HTTP, auth failures, redirects, malformed and oversized snapshots', () => {
  python(String.raw`
cases=[(('/api/projects',False),(200,b'{}'),'unauthenticated-command-not-refused'),
       (('/api/projects',False),(403,b'{}'),'unauthenticated-command-not-refused'),
       (('/api/projects',True),(401,b'secret'),'authenticated-command-failed'),
       (('/api/projects',True),(302,b'secret'),'authenticated-command-failed'),
       (('/api/projects',True),(500,b'secret'),'authenticated-command-failed'),
       (('/api/projects',True),(200,b'{'),'backend-observation-failed'),
       (('/api/projects',True),(200,b'{"projects":[{}]}'),'nonempty-or-invalid-projects'),
       (('/api/projects',True),(200,b'{}'),'nonempty-or-invalid-projects'),
       (('/api/projects',True),(200,b'{"projects":[]}'),'nonempty-or-invalid-projects'),
       (('/api/projects',True),(200,b'{"projects":[],"updatedAt":"bad"}'),'backend-observation-failed'),
       (('/api/projects',True),(200,b'x'*65537),'invalid-http-response'),
       (('/api/projects',True),TimeoutError('secret'),'backend-observation-failed'),
       (('/.well-known/t3/environment',False),(200,b'{}'),'environment-binding-failed')]
for key,value,code in cases:
    with case() as f:
        f.responses[key]=value
        refuses(f,code)
`);
});

test('startup exit, unsupported flags, malformed tokens and bounded timeouts cannot forge success', () => {
  python(String.raw`
for attr,value,code in [('server_exited',True,'server-exited'),
    ('token_code',2,'auth-command-failed'),('token_hangs',True,'observation-deadline'),
    ('token_output',b'PASS\n','malformed-auth-token'),
    ('token_output',b'secret\nextra\n','malformed-auth-token'),
    ('token_error',b'unknown flag --base-dir secret','auth-stderr'),
    ('token_output',b'a'*4097,'auth-output-too-large')]:
    with case() as f:
        setattr(f,attr,value)
        refuses(f,code)
with case() as f:
    f.refusals=1000
    refuses(f,'observation-deadline')
with case() as f:
    f.stubborn=True
    obs=run(f)
    assert process(f,9001).signals==['terminate','kill','wait']
`);
});

test('runtime pid mismatch refuses without targeting recorded pid; missing runtime remains explicit', () => {
  python(String.raw`
with case() as f:
    f.runtime_pid=12345
    refuses(f,'runtime-binding-failed')
    assert [p.pid for p in f.processes]==[9002,9001]
    assert process(f,9001).signals==['terminate','wait']
with case() as f:
    f.runtime_missing=True
    obs=run(f)
    assert obs['runtimeFileBound'] is False and obs['gaps']
with case() as f:
    original=f.http
    def changed(path,token,deadline):
        if token: f.write('environment-id',b'11234567-89ab-4cde-8fab-0123456789ab')
        return original(path,token,deadline)
    f.http=changed
    refuses(f,'environment-identity-changed')
`);
});

test('server output is bounded in the private image and exceptions never expose diagnostic text', () => {
  python(String.raw`
with case() as f:
    original=os.read
    reads=0
    def noisy(fd,size):
        global reads
        if any(p.pid==9001 and fd==p.stdout.fileno() for p in f.processes):
            reads+=1
            return b'x'*8192
        return original(fd,size)
    with patch.object(os,'read',noisy):
        refuses(f,'server-output-too-large')
    assert (f.path('/work')/'backend-output').stat().st_size==65536
with case() as f:
    original=f.popen
    def missing_flags(args,**kw):
        if args[1]=='serve': raise RuntimeError('secret unsupported --base-dir')
        return original(args,**kw)
    f.popen=missing_flags
    refuses(f,'backend-observation-failed')
with case() as f:
    original=f.popen
    def fail_issuer(args,**kw):
        if args[1]=='auth': raise RuntimeError('secret')
        return original(args,**kw)
    f.popen=fail_issuer
    refuses(f,'backend-observation-failed')
    assert not f.processes  # Auth start failed before any server was launched.
with case() as f:
    with patch.object(os,'geteuid',lambda:0):
        refuses(f,'unprivileged-caller-required')
    assert not f.calls
`);
});

test('fixed HTTP transport sends protocol and bearer only to loopback with no redirect or proxy handling', () => {
  python(String.raw`
class Sock:
    def __init__(self,raw): self.raw=raw; self.sent=b''
    def __enter__(self): return self
    def __exit__(self,*args): pass
    def sendall(self,data): self.sent+=data
    def setblocking(self,value): assert value is False
    def recv(self,size):
        chunk,self.raw=self.raw[:size],self.raw[size:]
        return chunk

def request(raw):
    sock=Sock(raw)
    with patch.object(socket,'create_connection',return_value=sock) as connect, \
         patch.object(g['select'],'select',return_value=([sock],[],[])), \
         patch.object(g['time'],'monotonic',return_value=10):
        result=g['_http']('/api/projects','control-token',12)
    connect.assert_called_once_with(('127.0.0.1',43871),timeout=2)
    assert sock.sent==b'GET /api/projects HTTP/1.1\r\nHost: 127.0.0.1:43871\r\nConnection: close\r\nx-t3-orchestration-protocol: 2\r\nAuthorization: Bearer control-token\r\n\r\n'
    return result
assert request(b'HTTP/1.1 200 OK\r\nContent-Length: 15\r\n\r\n{"projects":[]}')==(200,b'{"projects":[]}')
assert request(b'HTTP/1.1 302 Found\r\nLocation: https://external/\r\nContent-Length: 0\r\n\r\n')==(302,b'')
for raw in (b'HTTP/1.1 200 OK\r\nContent-Length: 65537\r\n\r\n',b'x'*73729):
    try: request(raw)
    except Error as e: assert str(e)=='http-response-too-large'
    else: assert False
sock=Sock(b'')
with patch.object(socket,'create_connection',return_value=sock), \
     patch.object(g['select'],'select',return_value=([],[],[])), \
     patch.object(g['time'],'monotonic',return_value=10):
    try: g['_http']('/api/projects',None,12)
    except Error as e: assert str(e)=='http-deadline'
    else: assert False
`);
});


test('local auth initialization exits and is reaped before the fresh server starts', () => {
  python(String.raw`
with case() as f:
    original=f.popen
    def ownership(args,**kw):
        if args[1]=='serve':
            assert [p.pid for p in f.processes]==[9002], 'server and auth must never overlap'
            assert f.processes[0].done and f.processes[0].signals==['wait']
        return original(args,**kw)
    f.popen=ownership
    assert run(f)['authenticatedStatus']==200
    assert [p.pid for p in f.processes]==[9002,9001]
`);
});


test('local token framing permits the formatter and console line feeds only', () => {
  python(String.raw`
for suffix in (b'',b'\n',b'\n\n'):
    with case() as f:
        f.token_output=TOKEN.rstrip(b'\n')+suffix
        assert run(f)['authenticatedStatus']==200
for suffix in (b'\n\n\n',b' ',b'\r\n',b'\nsecret'):
    with case() as f:
        f.token_output=TOKEN.rstrip(b'\n')+suffix
        refuses(f,'malformed-auth-token')
`);
});


test('only the fixed startup 503 envelope can wait within the original deadline', () => {
  python(String.raw`
for migration in (None,dict(current=1,total=2)):
    with case() as f:
        f.starting=2; f.migration=migration
        assert run(f)['authenticatedStatus']==200
        assert f.now==2
        assert sum(path=='/.well-known/t3/environment' for path,_,_ in f.requests)==3
for code,body in ((401,b'{}'),(302,b'{}'),(500,b'{}'),(503,b'{}'),
                  (503,b'{"status":"ready","migration":null}'),
                  (503,b'{"status":"starting","migration":{"current":true,"total":2}}'),
                  (503,b'{"status":"starting","migration":{"current":3,"total":2}}'),
                  (503,b'{"status":"starting","migration":null,"extra":"secret"}')):
    with case() as f:
        f.responses[('/.well-known/t3/environment',False)]=(code,body)
        refuses(f,'descriptor-http-failed')
        assert f.now==0
with case() as f:
    f.starting=100
    refuses(f,'observation-deadline')
    assert f.now==g['SECONDS']
`);
});
