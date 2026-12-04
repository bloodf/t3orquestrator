// Loaded before every test file (package.json `test`): no test reaches the network. A test that needs an HTTP answer
// passes its own fetch (ctx.deps.fetch). On a machine that runs EasyCLIProxyAPI, `orq wait` would otherwise ask it.
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

globalThis.fetch = async (url) => {
  throw new Error(`network disabled in tests: ${String(url).split('?')[0]}`);
};

// Nor does any test start the machine's real cleanup run or a full-system process listing. On a machine whose disk is
// actually low, every `orq wait` or `orq pump` in a test would otherwise start maint/tmp-churn.sh and disk-clean.sh
// (each test has its own T3ORQ_HOME, so the once-an-hour limit never applies), and the cache prune would run `lsof`.
// The maint tests run those scripts themselves, with test roots; that path is untouched.
const realSpawn = cp.spawn;
const realSpawnSync = cp.spawnSync;
// A real run: no test root override (the cleanup run `orq wait` starts strips every MAINT_* and ORQ_MAINT_* variable).
const cleanupRun = (args, opts) => {
  const env = opts?.env ?? process.env;
  return (Array.isArray(args) ? args : []).some((a) => /\/maint\/(tmp-churn|disk-clean)\.sh\b/.test(String(a)))
    && !env.MAINT_TEMP_ROOTS && !env.MAINT_CHURN_ROOTS && env.ORQ_MAINT_TEST !== '1';
};
cp.spawn = function spawn(cmd, args, opts) {
  if (cleanupRun(args, opts)) return { unref() {}, on() { return this; }, pid: undefined };
  return realSpawn.apply(this, arguments);
};
cp.spawnSync = function spawnSync(cmd, args, opts) {
  if (cmd === 'lsof' && Array.isArray(args) && args[0] === '-w') return { status: 1, stdout: '', stderr: 'lsof disabled in tests', error: new Error('lsof disabled in tests') };
  return realSpawnSync.apply(this, arguments);
};
syncBuiltinESMExports();
