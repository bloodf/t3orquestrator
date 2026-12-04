import { start } from './commands/start.mjs';
import { gateArtifacts } from './commands/gate-artifacts.mjs';
import fs from 'node:fs';
import os from 'node:os';
import { readMachine, resolveCap } from './probe.mjs';
import { readJson } from './store.mjs';
import { leasesDir, machineConfigPath } from './paths.mjs';
import { DEFAULT_LEASE_TTL_MINUTES, countActive, listLeases } from './leases.mjs';
import { defaultExec } from './t3.mjs';
import { defaultWhich } from './detect.mjs';
import { readStdin } from './commands/common.mjs';
import { init } from './commands/init.mjs';
import { sync } from './commands/sync.mjs';
import { route } from './commands/route.mjs';
import { model } from './commands/model.mjs';
import { tier } from './commands/tier.mjs';
import { config } from './commands/config.mjs';
import { plan } from './commands/plan.mjs';
import { gateRun } from './commands/gate-run.mjs';
import { verify } from './commands/verify.mjs';
import { wait } from './commands/wait.mjs';
import { status } from './commands/status.mjs';
import { stop } from './commands/stop.mjs';
import { stats } from './commands/stats.mjs';
import { storage } from './commands/storage.mjs';
import { unit } from './commands/unit.mjs';
import { version as versionCmd } from './commands/version.mjs';
import { update } from './commands/update.mjs';
import { instance } from './commands/instance.mjs';
import { review } from './commands/review.mjs';
import { summary } from './commands/summary.mjs';
import { ask } from './commands/ask.mjs';
import { settle } from './commands/settle.mjs';
import { worktree } from './commands/worktree.mjs';
import { share } from './commands/share.mjs';
import { ship } from './commands/ship.mjs';
import { inbox } from './commands/inbox.mjs';
import { peers } from './commands/peers.mjs';
import { maint } from './commands/maint.mjs';
import { usage } from './commands/usage.mjs';
import { watchdog } from './commands/watchdog.mjs';
import { pump } from './commands/pump.mjs';
import { envReport } from './commands/env-report.mjs';

const GIB = 1024 ** 3;

async function probe(args, ctx) {
  const bad = args.find((a) => a !== '--json');
  if (bad) {
    ctx.stderr.write(`orq: probe: unknown option "${bad}"\n`);
    return 2;
  }
  const machine = (ctx.readMachine || readMachine)();
  const config = await readJson(machineConfigPath(ctx.env), {});
  const activeLeases = countActive(await listLeases(leasesDir(ctx.env)), ctx.now(), DEFAULT_LEASE_TTL_MINUTES * 60_000);
  const { cap, reasons } = resolveCap({ machine, config, activeLeases });
  if (args.includes('--json')) {
    const { cores, availableMemBytes, load1 } = machine;
    ctx.stdout.write(`${JSON.stringify({ cap, cores, availableMemBytes, load1, reasons })}\n`);
    return 0;
  }
  const mem = (machine.availableMemBytes / GIB).toFixed(1);
  ctx.stdout.write(`cap=${cap} cores=${machine.cores} mem_gb=${mem} load1=${machine.load1.toFixed(2)} reasons="${reasons.join('; ')}"\n`);
  return 0;
}

function help(_args, ctx) {
  for (const name of visible()) ctx.stdout.write(`${name.padEnd(8)} ${commands[name].summary}\n`);
  return 0;
}

function version(_args, ctx) {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  ctx.stdout.write(`${pkg.version}\n`);
  return 0;
}

export const commands = {
  start: { summary: 'start inspect|reconcile|release <reservation>: inspect, adopt a persisted successor, or release a start T3 never made', run: start },
  probe: { summary: 'print how many agent threads may be active', run: probe },
  init: { summary: 'set up this project: detect t3, slots and checks', run: init },
  sync: { summary: 'merge orchestrator capabilities (stdin) into the registry', run: sync },
  route: { summary: 'pick a model for a job class', run: route },
  model: { summary: 'model add <instance> <model> [--tier N]', run: model },
  tier: { summary: 'tier set <key> <1-4> [--by user|orchestrator]', run: tier },
  config: { summary: 'config get|set [--machine]', run: config },
  plan: { summary: 'plan check: validate .orq/plan.json | plan archive: put a finished plan away', run: plan },
  wait: { summary: 'run the plan until something needs you [--max-seconds N]', run: wait },
  verify: { summary: 'start|status|wait: explicit extra checks on an immutable head, without a source unit', run: verify },
  inbox: { summary: 'inbox <text> | inbox - < text: a message for the orchestrator\'s next "orq wait"', run: inbox },
  stop: { summary: 'fence new dispatch and report unresolved work; does not certify termination [--json]', run: stop },
  status: { summary: 'plan, slots and one line per unit [--json]', run: status },
  unit: { summary: 'unit retry <id> [--tier N] | unit drop <id> | unit reconcile-authors [<id>]', run: unit },
  version: { summary: 'print orq and kit versions', run: versionCmd },
  update: { summary: 'update the kit checkout [--to <tag|sha>] [--check] (origin trusted, tags unsigned)', run: update },
  instance: { summary: 'instance list | instance disable|enable <id> [--until <time>]', run: instance },
  review: { summary: 'review start [--order <file>] | review show [<n>]', run: review },
  ask: { summary: 'ask [--unit <id>] [--max-seconds N] < question | ask --show [<n>]: a decision without the user', run: ask },
  stats: { summary: 'which model did well: launches, gates, first passes [--all] [--json]', run: stats },
  storage: { summary: 'usage <absolute owned roots...> [--json]: bounded read-only storage accounting, never cleanup', run: storage },
  summary: { summary: 'write the pull request body to .orq/summary.md [--out <file>] | --plan <id>', run: summary },
  ship: { summary: 'continuous mode: ship the head that passed the final checks as its own pull request', run: ship },
  settle: { summary: 'list finished threads to settle in T3 [--all: archived plans too]', run: settle },
  worktree: { summary: 'worktree prune [--dry-run]: remove the worktrees integrated units left behind', run: worktree },
  share: { summary: 'share repair [--dry-run]: point node_modules links pnpm wrote through removed worktrees back into the main checkout', run: share },
  peers: { summary: 'this machine\'s pressure, protected services and peers [--json] | --self: its status as JSON', run: peers },
  maint: { summary: 'maint install [--dry-run]: cron/launchd entries for tmp-churn, disk-clean, prune and the watchdog | maint keep: paths cleanup must keep | maint prune: worktree and gate cache prune of every orq project', run: maint },
  usage: { summary: 'real quota per account from EasyCLI (or a peer) and its instance [--refresh] [--json]', run: usage },
  watchdog: { summary: 'watchdog tick: keep orchestrator threads working and pump every project | watchdog install: run the tick every minute', run: watchdog },
  pump: { summary: 'one headless poll for every registered project whose `orq wait` is not running; never judges', run: pump },
  'env-report': { summary: 'versions, schedules and disk of this machine [--json] | --peers: compared with its peers', run: envReport },
  help: { summary: 'list commands', run: help },
  'gate-run': { summary: 'internal: run one gate', run: gateRun, hidden: true },
  'gate-artifacts': { summary: 'inspect|reconcile|preserve <unit>: prove a killed gate dead, retain its checkout data before a fresh gate', run: gateArtifacts },
};

const visible = () => Object.keys(commands).filter((name) => !commands[name].hidden);

function withDefaults(ctx) {
  return {
    now: () => Date.now(),
    stdin: readStdin,
    ...ctx,
    deps: {
      exec: defaultExec,
      which: defaultWhich,
      homedir: os.homedir,
      readMachine: ctx.readMachine || readMachine,
      ...ctx.deps,
    },
  };
}

const aliases = { '--help': 'help', '-h': 'help' };

export async function run(argv, ctx) {
  const [first, ...rest] = argv;
  try {
    if (first === undefined) return await help([], ctx);
    if (first === '--version') return version(rest, ctx);
    const cmd = commands[aliases[first] || first];
    if (!cmd) {
      ctx.stderr.write(`orq: unknown command "${first}"; valid: ${visible().join(', ')}\n`);
      return 2;
    }
    return await cmd.run(rest, withDefaults(ctx));
  } catch (e) {
    ctx.stderr.write(`orq: ${e.message}\n`);
    return e.exitCode ?? 1;
  }
}
