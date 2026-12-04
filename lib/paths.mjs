import os from 'node:os';
import path from 'node:path';

export function homeDir(env = process.env) {
  const set = env.T3ORQ_HOME;
  if (!set) return path.join(os.homedir(), '.t3orq');
  if (!path.isAbsolute(set)) throw new Error('T3ORQ_HOME must be an absolute path');
  return set;
}

export const projectDir = (cwd = process.cwd()) => path.join(cwd, '.orq');

export const registryPath = (env = process.env) => path.join(homeDir(env), 'registry.json');
export const leasesDir = (env = process.env) => path.join(homeDir(env), 'leases');
export const gateLeasesDir = (env = process.env) => path.join(homeDir(env), 'gate-leases');
export const depCacheDir = (env = process.env) => path.join(homeDir(env), 'dep-cache');
export const depStoreDir = (cwd = process.cwd()) => path.join(projectDir(cwd), 'deps'); // dep-store.mjs
export const provenDir = (env = process.env) => path.join(homeDir(env), 'proven');
export const maintStatePath = (env = process.env) => path.join(homeDir(env), 'maint-clean.json');
export const machineConfigPath = (env = process.env) => path.join(homeDir(env), 'config.json');

export const projectConfigPath = (cwd = process.cwd()) => path.join(projectDir(cwd), 'config.json');
export const ledgerPath = (cwd = process.cwd()) => path.join(projectDir(cwd), 'ledger.jsonl');

export const toolsPath = (env = process.env) => path.join(homeDir(env), 'tools.json');
export const machineLockPath = (env = process.env) => path.join(homeDir(env), 'lock');
export const planPath = (cwd = process.cwd()) => path.join(projectDir(cwd), 'plan.json');
export const projectLockPath = (cwd = process.cwd()) => path.join(projectDir(cwd), 'lock');
export const runnerLockPath = (cwd = process.cwd()) => path.join(projectDir(cwd), 'runner.lock');
export const integrationDir = (cwd = process.cwd()) => path.join(projectDir(cwd), 'integration');
// Temp space on the project's disk, never /tmp: a gate's `<unit>-<attempt>`, a worker's `<unit>-a<attempt>`
export const tmpRoot = (cwd) => path.join(projectDir(cwd), 'tmp');
export const gateTmpDir = (cwd, unit, attempt) => path.join(tmpRoot(cwd), `${unit}-${attempt}`);
export const workerTmpDir = (cwd, unit, attempt) => path.join(tmpRoot(cwd), `${unit}-a${attempt}`);
export const gateWorkDir = (cwd, unit) => path.join(projectDir(cwd), 'gate', unit);
export const isVerificationId = (id) => /^verification-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id);
export const unitDir = (cwd, unit) => path.join(projectDir(cwd), isVerificationId(unit) ? 'verifications' : 'units', unit);
export const gateFile = (cwd, unit, attempt, ext) => path.join(unitDir(cwd, unit), `gate-${attempt}.${ext}`);
export const reviewsPath = (cwd = process.cwd()) => path.join(projectDir(cwd), 'reviews.json');
export const asksPath = (cwd = process.cwd()) => path.join(projectDir(cwd), 'asks.json');
export const summaryPath = (cwd = process.cwd()) => path.join(projectDir(cwd), 'summary.md');
export const archivingPath = (cwd = process.cwd()) => path.join(projectDir(cwd), 'archiving.json');
export const archiveRoot = (cwd = process.cwd()) => path.join(projectDir(cwd), 'archive');
export const inboxPath = (cwd = process.cwd()) => path.join(projectDir(cwd), 'inbox.md');
export const inboxReadDir = (cwd = process.cwd()) => path.join(projectDir(cwd), 'inbox-read');
export const salvageDir = (cwd = process.cwd()) => path.join(projectDir(cwd), 'salvage');
export const cleanupPath = (cwd = process.cwd()) => path.join(projectDir(cwd), 'cleanup.json');
export const cleanupLockPath = (cwd = process.cwd()) => path.join(projectDir(cwd), 'cleanup.lock');
export const protectPath = (env = process.env) => path.join(homeDir(env), 'protect.json');
export const peersDir = (env = process.env) => path.join(homeDir(env), 'peers');
export const attentionPath = (cwd = process.cwd()) => path.join(projectDir(cwd), 'attention.json');
