import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const modulePath = fileURLToPath(new URL('../libexec/worker-job-export.py', import.meta.url));

test('offline actual-byte equality and fail-closed observations', () => {
  const script = String.raw`
import importlib.util, os, tempfile, pathlib, shutil, unittest.mock as mock
spec = importlib.util.spec_from_file_location('export', ${JSON.stringify(modulePath)})
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
# Protected ancestors are required, so do not use world-writable /tmp.
with tempfile.TemporaryDirectory(dir=os.path.expanduser('~')) as base:
    base = pathlib.Path(base)
    a, b = base/'a', base/'b'
    a.mkdir(mode=0o700); b.mkdir(mode=0o700)
    def run(limits=None):
        return m.attest(str(a), str(b), limits or m.Limits(1000, 100000, 5), expected_uid=os.getuid())
    def unknown():
        result = run()
        assert result['status'] == 'UNKNOWN', result
        assert 'manifest' not in result and result['cleanup_authorized'] is False
    assert run()['status'] == 'VERIFIED'
    (a/'.gitignore').write_text('ignored\n')
    (a/'ignored').write_bytes(b'ignored actual bytes')
    (a/'.untracked').write_bytes(b'hidden')
    (a/'empty').mkdir()
    external = base/'outside'; external.write_text('do not follow')
    (a/'link').symlink_to(external)
    os.link(a/'ignored', a/'hardlink')
    shutil.copytree(a, b, dirs_exist_ok=True, symlinks=True)
    # copytree does not preserve hardlink topology.
    unknown()
    (b/'hardlink').unlink(); os.link(b/'ignored', b/'hardlink')
    result = run(); assert result['status'] == 'VERIFIED', result
    assert result['manifest']['empty']['type'] == 'directory'
    assert result['manifest']['link']['target'] == str(external)
    assert result['manifest']['ignored']['hardlinkGroup'] == 'hardlink'
    assert external.read_text() == 'do not follow'
    # Symlink inodes have hardlink topology too. Distinct copies must refuse.
    (a/'syma').symlink_to(external)
    os.link(a/'syma', a/'symb', follow_symlinks=False)
    (b/'syma').symlink_to(external); (b/'symb').symlink_to(external)
    unknown()
    (b/'symb').unlink(); os.link(b/'syma', b/'symb', follow_symlinks=False)
    assert run()['status'] == 'VERIFIED'
    os.link(a/'syma', base/'outside-symlink', follow_symlinks=False)
    unknown(); (base/'outside-symlink').unlink()
    for tree in (a,b):
        (tree/'syma').unlink(); (tree/'symb').unlink()

    (b/'.untracked').write_text('changed'); unknown()
    (b/'.untracked').write_bytes(b'hidden')
    (b/'ignored').write_bytes(b'wrong ignored bytes'); unknown()
    (b/'ignored').write_bytes(b'ignored actual bytes')
    (b/'empty').rmdir(); unknown(); (b/'empty').mkdir()
    original_mode = (a/'.untracked').stat().st_mode & 0o7777
    (b/'.untracked').chmod(original_mode ^ 0o100); unknown(); (b/'.untracked').chmod(original_mode)
    assert run(m.Limits(1, 100000, 5))['status'] == 'UNKNOWN'
    assert run(m.Limits(1000, 1, 5))['status'] == 'UNKNOWN'
    assert run(m.Limits(1000, 100000, 1e-12))['status'] == 'UNKNOWN'
    assert m.attest(str(a), str(a), m.Limits(1000,100000,5), expected_uid=os.getuid())['status'] == 'UNKNOWN'
    assert m.attest(str(a), str(a/'empty'), m.Limits(1000,100000,5), expected_uid=os.getuid())['status'] == 'UNKNOWN'
    alias = base/'alias'; alias.symlink_to(a)
    assert m.attest(str(alias), str(b), m.Limits(1000,100000,5), expected_uid=os.getuid())['status'] == 'UNKNOWN'
    # Large hardlink groups use a scalar representative in every record.
    for tree in (a,b):
        for number in range(128): os.link(tree/'ignored', tree/('many-'+str(number)))
    grouped = run(m.Limits(10000, 1000000, 5))
    assert grouped['status'] == 'VERIFIED', grouped
    assert all(type(v.get('hardlinkGroup','')) is str for v in grouped['manifest'].values())
    for tree in (a,b):
        for number in range(128): (tree/('many-'+str(number))).unlink()
    original_read = os.read
    with mock.patch.object(m.os, 'read', side_effect=PermissionError('failed read')):
        unknown()
    mutated = [False]
    def mutate(fd, size):
        data = original_read(fd, size)
        if not mutated[0]:
            mutated[0] = True
            (a/'.untracked').write_text('mutation during scan')
        return data
    with mock.patch.object(m.os, 'read', side_effect=mutate):
        unknown()
    (a/'.untracked').write_bytes(b'hidden')
    original_scan = m.scan
    calls = [0]
    def between(fd, budget):
        result = original_scan(fd, budget)
        calls[0] += 1
        if calls[0] == 2:
            (a/'.untracked').write_text('between scans')
        return result
    with mock.patch.object(m, 'scan', side_effect=between):
        unknown()
    (a/'.untracked').write_bytes(b'hidden')
    os.mkfifo(a/'fifo'); unknown(); (a/'fifo').unlink()
    (b/'.untracked').unlink(); os.link(a/'.untracked', b/'.untracked'); unknown()
    (b/'.untracked').unlink(); (b/'.untracked').write_bytes(b'hidden')
    shutil.rmtree(b); unknown()
print('all offline cases passed')
`;
  const result = spawnSync('python3', ['-B', '-c', script], { encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  assert.match(result.stdout, /all offline cases passed/);
});
