import { measureStorageUsage } from '../storage-usage.mjs';
import { parseFlags, usage } from './common.mjs';

export async function storage(args, ctx) {
  const { flags, positional } = parseFlags(args, { bool: ['json'], value: ['max-entries', 'max-ms'] }, 'storage');
  const [sub, ...roots] = positional;
  if (sub !== 'usage' || !roots.length) throw usage('storage: usage: storage usage <absolute owned roots...> [--json] [--max-entries N] [--max-ms N]');
  const options = {};
  for (const [flag, key] of [['max-entries', 'maxEntries'], ['max-ms', 'maxDurationMs']]) {
    if (flags[flag] === undefined) continue;
    if (!/^[1-9]\d*$/.test(flags[flag])) throw usage(`storage: --${flag} must be a positive integer`);
    options[key] = Number(flags[flag]);
  }
  let result;
  try { result = await measureStorageUsage(roots, options); } catch (error) {
    if (error instanceof TypeError) throw usage(`storage: ${error.message}`);
    throw error;
  }
  ctx.stdout.write(flags.json ? `${JSON.stringify(result)}\n`
    : [`storage: ${result.complete ? 'complete traversal' : 'INCOMPLETE'}; ${result.entriesMeasured} entries, ${result.uniqueObjects} unique objects, ${result.symlinkEntries} symlink entries not followed`,
      `logical_bytes=${result.logicalBytes} allocated_bytes_upper_bound=${result.allocatedBytesUpperBound} actual_reclaimable_bytes=unknown`,
      'Non-atomic observation of quiescent owned paths only. CoW sharing is not deduplicated. No cleanup or admission is authorized.',
      ...result.reasons.map((r) => `${r.code}: ${JSON.stringify(r.path)}`), ''].join('\n'));
  return result.complete ? 0 : 4;
}
