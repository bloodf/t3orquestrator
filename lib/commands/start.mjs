// No host-history absence or operator assertion can prove that a start never entered T3.
import { listLeases, completeStartReservation } from '../leases.mjs';
import { leasesDir } from '../paths.mjs';
import { withMachine } from '../launch.mjs';
import { usage, CliError } from './common.mjs';

export async function start(args, ctx) {
  const [action, id] = args;
  if (!['inspect', 'reconcile'].includes(action) || args.length !== 2 || !id) {
    throw usage('start: usage: start inspect <reservation> | start reconcile <reservation>');
  }
  return withMachine(ctx, async () => {
    const dir = leasesDir(ctx.env);
    const leases = await listLeases(dir);
    const intent = leases.find((l) => l.threadId === id);
    if (!intent?.reservation || !intent.startPending || intent.project !== ctx.cwd) {
      throw new CliError(`pending start reservation not owned by this project: ${id}`, 4);
    }
    const successors = leases.filter((l) => !l.reservation && l.startReservationId === id);
    const matching = successors.filter((l) => ['project', 'unit', 'instance', 'model', 'resourceClaimId'].every((k) => l[k] === intent[k])
      && (!intent.successorThreadId || intent.successorThreadId === l.threadId));
    const adoptable = successors.length === 1 && matching.length === 1;
    if (action === 'reconcile' && adoptable) await completeStartReservation(dir, id, matching[0].threadId);
    ctx.stdout.write(`${JSON.stringify({ reservation: intent, outcome: adoptable ? (action === 'reconcile' ? 'successor-adopted' : 'successor-recorded') : 'UNKNOWN', successorThreadId: adoptable ? matching[0].threadId : null, missingEvidence: adoptable ? null : 'A uniquely linked persisted successor with matching ownership and identity; history absence does not prove non-entry.' })}\n`);
    return action === 'reconcile' && !adoptable ? 4 : 0;
  });
}
