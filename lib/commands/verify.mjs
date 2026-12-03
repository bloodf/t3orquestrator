import { createVerification, startVerification, verificationStatus, verificationAuthority } from '../verification.mjs';
import { refuseWorker, parseFlags, usage } from './common.mjs';

const USAGE = 'verify start [--head <sha>] [--json] | verify status <id> [--json] | verify wait <id> [--max-seconds N] [--json]';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function print(ctx, status, json) {
  ctx.stdout.write(`${json ? JSON.stringify(status) : `${status.id}: ${status.state} head=${status.headSha}${status.reason ? ` (${status.reason})` : ''}`}\n`);
}

export async function verify(args, ctx) {
  await refuseWorker(ctx);
  const { positional, flags } = parseFlags(args, { bool: ['json'], value: ['head', 'max-seconds'] }, 'verify');
  const [action, id] = positional;
  if (!['start', 'status', 'wait'].includes(action) || positional.length !== (action === 'start' ? 1 : 2)
    || (action !== 'start' && flags.head !== undefined) || (action !== 'wait' && flags['max-seconds'] !== undefined)) throw usage(USAGE);
  if (action === 'status') {
    print(ctx, await verificationStatus(ctx, id), flags.json);
    return 0;
  }
  if (action === 'start') {
    const request = await createVerification(ctx, flags.head);
    const launch = await startVerification(ctx, request.id);
    print(ctx, { ...await verificationStatus(ctx, request.id), ...(launch.skipped ? { reason: launch.skipped } : {}) }, flags.json);
    return 0;
  }
  const maxSeconds = flags['max-seconds'] === undefined ? 480 : Number(flags['max-seconds']);
  if (!Number.isInteger(maxSeconds) || maxSeconds < 1 || maxSeconds > 86400) throw usage('verify: --max-seconds must be an integer from 1 to 86400');
  const deadline = ctx.now() + maxSeconds * 1000;
  for (;;) {
    await verificationAuthority(ctx);
    let status = await verificationStatus(ctx, id);
    let launch = {};
    if (status.state === 'queued') {
      launch = await startVerification(ctx, id);
      status = await verificationStatus(ctx, id);
    }
    if (['pass', 'fail', 'no-evidence', 'unknown'].includes(status.state) || ctx.now() >= deadline) {
      print(ctx, { ...status, ...(launch.skipped ? { reason: launch.skipped } : {}) }, flags.json);
      return status.state === 'pass' ? 0 : status.state === 'fail' || status.state === 'no-evidence' ? 1 : 4;
    }
    await (ctx.deps.sleep ?? sleep)(Math.min(5000, deadline - ctx.now()));
  }
}
