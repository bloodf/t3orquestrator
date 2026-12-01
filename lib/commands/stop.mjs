import { stopController } from '../controller.mjs';
import { listLeases, readGateLeases } from '../leases.mjs';
import { listResourceClaims } from '../resource-budget.mjs';
import { leasesDir, gateLeasesDir } from '../paths.mjs';
import { parseFlags, usage } from './common.mjs';

// Fence first. Termination requires host evidence, never a TTL or a successful stop request.
export async function stop(args, ctx) {
  const { flags, positional } = parseFlags(args, { bool: ['json'] }, 'stop');
  if (positional.length) throw usage('stop: usage: stop [--json]');
  const controller = await stopController(ctx.cwd);
  const threads = (await listLeases(leasesDir(ctx.env))).filter((l) => l.project === ctx.cwd);
  const gates = (await readGateLeases(gateLeasesDir(ctx.env))).filter((l) => l.project === ctx.cwd);
  const resources = (await listResourceClaims(ctx.env)).filter((l) => l.project === ctx.cwd);
  const result = { state: 'fenced', generation: controller.generation, terminationVerified: false, threads, gates, resources };
  ctx.stdout.write(flags.json ? `${JSON.stringify(result)}\n` : `dispatch fenced at generation ${controller.generation}; termination NOT verified\n${threads.length} thread leases, ${gates.length} gate leases, ${resources.length} resource claims require host reconciliation; nothing was deleted\n`);
  return 0;
}
