// Narrow migration for the reviewed native desktop release, not generic error matching.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const NATIVE_REFUSAL_VERSION = 'v0.1.13-nightly.20261125.5258';
const ARCHIVE_HASH = 'dd2b6994e25d91b29af1087277160d3abdb409b735d98c36a3f8299e729b634f';

export function nativeWrapper(bin, app, archive) {
  return `#!/bin/sh
# Written by T3 Code: runs the desktop app's bundled t3 CLI.
export T3CODE_CLI_PATH='${bin}'
home='${path.dirname(path.dirname(bin))}'
export T3CODE_HOME="\${T3CODE_HOME:-$home}"
export ELECTRON_RUN_AS_NODE=1
app='${app}'
if [ ! -x "$app" ]; then
  echo "T3 Code has moved or been removed. Open the app once to update this command." >&2
  exit 127
fi
exec "$app" '${archive}/apps/server/dist/bin.mjs' "$@"
`;
}

const unchanged = (a, b) => ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs'].every((key) => a[key] === b[key]);
function historicalFile(file, startedAt) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || fs.realpathSync(file) !== file || st.mtimeMs > startedAt || st.ctimeMs > startedAt) throw new Error('native artifact provenance unavailable');
  return st;
}

// Optional bounds/hash are trusted test seams. The command never accepts them from users.
export async function inspectNativeStartArtifact(bin, startedAt, { archiveHash = ARCHIVE_HASH, maxBytes = 300 * 1024 * 1024, maxMs = 5000 } = {}) {
  try {
    if (!path.isAbsolute(bin) || !Number.isFinite(startedAt) || startedAt > Date.now()) return null;
    const wrapper = historicalFile(bin, startedAt);
    if (wrapper.size > 8192) return null;
    const text = fs.readFileSync(bin, 'utf8');
    const app = text.match(/^app='([^'\n]+)'$/m)?.[1];
    if (!app || !path.isAbsolute(app)) return null;
    const archive = path.resolve(path.dirname(app), '../Resources/app.asar');
    if (text !== nativeWrapper(bin, app, archive)) return null;
    const executable = historicalFile(app, startedAt);
    const before = historicalFile(archive, startedAt);
    if (before.size > maxBytes) return null;
    const deadline = performance.now() + maxMs;
    const hash = createHash('sha256');
    let bytes = 0;
    for await (const chunk of fs.createReadStream(archive, { flags: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW, highWaterMark: 64 * 1024 })) {
      bytes += chunk.length;
      if (bytes > maxBytes || performance.now() > deadline) return null;
      hash.update(chunk);
    }
    if (performance.now() > deadline || hash.digest('hex') !== archiveHash
      || !unchanged(before, historicalFile(archive, startedAt))
      || !unchanged(wrapper, historicalFile(bin, startedAt))
      || !unchanged(executable, historicalFile(app, startedAt))) return null;
    return { version: NATIVE_REFUSAL_VERSION, archiveHash, archive, wrapper: bin,
      archiveIdentity: { dev: before.dev, ino: before.ino, ctimeMs: before.ctimeMs },
      observedAt: Date.now() };
  } catch { return null; }
}

export function nativeModelRejection(intent, unit, t3) {
  if (t3?.version !== NATIVE_REFUSAL_VERSION || !Number.isFinite(intent.startedAt)
    || unit?.state !== 'queued' || unit.launches !== 1 || unit.threadId !== null
    || unit.runStartedAt < intent.startedAt || !Number.isFinite(unit.runStartedAt)
    || unit.runStartedAt - intent.startedAt > 30000
    || unit.failedLaunch?.status !== 'start-failed' || unit.failedLaunch.threadId !== null
    || unit.failedLaunch.key !== `${intent.instance}::${intent.model}`
    || unit.instance !== intent.instance || unit.model !== intent.model
    || unit.attempt !== unit.failedLaunch.attempt
    || !intent.threadId.endsWith(`-${intent.unit}-a${unit.failedLaunch.attempt}`)) return null;
  const prefix = `START_OUTCOME_UNCERTAIN: launch outcome uncertain; thread start failed (exit 1): Model ${intent.model} is not advertised by provider ${intent.instance}. Advertised models: `;
  const suffix = '; verify the host start outcome before retrying';
  const reason = intent.blockedReason;
  if (typeof reason !== 'string' || !reason.startsWith(prefix) || !reason.endsWith(suffix)) return null;
  const models = reason.slice(prefix.length, -suffix.length).trim();
  if (!/^[A-Za-z0-9_./:+-]+(?:, [A-Za-z0-9_./:+-]+)*\.$/.test(models)) return null;
  if (models.slice(0, -1).split(', ').includes(intent.model)) return null;
  return { contract: 'native-model-precreation-refusal', version: t3.version,
    reservation: intent.threadId, project: intent.project, unit: intent.unit,
    instance: intent.instance, model: intent.model, attempt: unit.failedLaunch.attempt };
}
