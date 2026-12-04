// Whether this machine may start more work now: its own pressure (pressure.mjs) and its protected services
// (protect.mjs). Read on every `orq wait` poll and by `orq status`; the result is also what the machine publishes for
// its peers (peers.mjs), and that file carries the hold from one poll to the next (hysteresis, and since when).
import os from 'node:os';
import { readJson, writeJsonAtomic } from './store.mjs';
import { loadMachineConfig } from './config.mjs';
import { resolveCap } from './probe.mjs';
import { countActive, listLeases, DEFAULT_LEASE_TTL_MINUTES } from './leases.mjs';
import { leasesDir, machineConfigPath } from './paths.mjs';
import { judge, pressureSample } from './pressure.mjs';
import { checkProtect, protectReasons } from './protect.mjs';
import { selfPath, selfStatus } from './peers.mjs';
import { judgeStorage, readStorage, storageRoots } from './storage.mjs';
import { localQuota } from './quota.mjs';

const PUBLISH_EVERY_MS = 30_000;
const MEM_METRICS = ['mem', 'memLevel']; // authors are network-bound: of the pressure metrics only memory holds launches
const hostName = (ctx) => String((ctx.deps?.hostname ?? os.hostname)()).split('.')[0];

// -> {held, launchHeld, since, reasons, launchReasons, sample, services, status, protectHeld, storageHeld}.
// held/reasons: what holds new gates (every limit). launchHeld/launchReasons: memory, storage and protected services,
// which also hold new author launches; "nothing new starts", `balance:` and the published status (what a peer reads
// as held) follow this one. since: when the launch hold began, else when the gate-only hold began. facts:
// probe.mjs readMachine; storage: storage.mjs readStorage (free bytes and inodes per filesystem; unset: not judged).
export async function admission(ctx, {
  machine, facts, cap, active, storage,
}) {
  const now = ctx.now();
  const prev = await readJson(selfPath(ctx.env), null).catch(() => null);
  const sample = pressureSample(facts);
  const pressure = judge(sample, machine.pressure, prev?.holding);
  const disk = judgeStorage(storage, machine.storage, prev?.holding); // like pressure: new launches wait, gates drain
  const services = await checkProtect(ctx, machine.protect);
  const failing = protectReasons(services);
  const reasons = [...pressure.reasons, ...disk.reasons, ...failing];
  const holding = [...pressure.holding, ...disk.holding];
  const launchReasons = [...pressure.reasons.filter((_, i) => MEM_METRICS.includes(pressure.holding[i])), ...disk.reasons, ...failing];
  const held = reasons.length > 0;
  const launchHeld = launchReasons.length > 0;
  const launchSince = launchHeld ? (prev?.held === true && Number.isFinite(prev.since) ? prev.since : now) : null;
  const gateSince = held ? (Number.isFinite(prev?.gateSince) ? prev.gateSince : now) : null;
  const status = {
    ...selfStatus({
      host: hostName(ctx), now, facts, sample, held: launchHeld, since: launchSince, holding, reasons, cap, active, services, storage, quota: machine.quotaSource?.kind === 'off' ? null : await localQuota(ctx.env, now),
    }),
    gateHeld: held, gateSince,
  };
  const changed = !prev || prev.held !== launchHeld || prev.gateHeld !== held || String(prev.holding) !== String(holding) || !Number.isFinite(prev.at) || now < prev.at;
  if (changed || now - prev.at >= PUBLISH_EVERY_MS) await writeJsonAtomic(selfPath(ctx.env), status).catch(() => {}); // published again on the next poll
  return {
    held, launchHeld, since: launchHeld ? launchSince : gateSince, reasons, launchReasons,
    sample, services, status, protectHeld: failing.length > 0, storageHeld: disk.held,
  };
}

// A failed read names what it could not read (e.probe; one the reader set itself wins). `orq wait` holds on any
// failed read except one tagged cpu or io (wait.mjs admit).
const tagged = (probe, read) => {
  try { return read(); } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e));
    throw Object.assign(err, { probe: err.probe ?? probe });
  }
};

// The same, from what is on this machine now: its config, its facts, its cap and its active leases.
export async function machineAdmission(ctx, config) {
  const machine = config ?? await loadMachineConfig(machineConfigPath(ctx.env));
  // cores, load and available memory; its cpu and io pressure reads never throw (a metric not read is not judged)
  const facts = tagged('machine', () => ctx.deps.readMachine());
  const active = countActive(await listLeases(leasesDir(ctx.env)), ctx.now(), DEFAULT_LEASE_TTL_MINUTES * 60_000);
  const { cap } = resolveCap({ machine: facts, config: machine.cap ? { cap: machine.cap } : {}, activeLeases: active });
  const storage = machine.storage === false ? [] : tagged('disk', () => (ctx.deps.readStorage ?? readStorage)(storageRoots(ctx.env, machine, { cwd: ctx.cwd })));
  return {
    ...await admission(ctx, {
      machine, facts, cap, active, storage,
    }),
    facts,
  };
}

const minutes = (ms) => Math.floor(ms / 60_000);
// One line for `orq status` and the `orq wait` note: what holds this machine, and for how long.
// Under a launch hold only its own reasons (memory, storage, protect): a pressure reason holds nothing more then.
export const holdText = (a, now) => `${(a.launchHeld ? a.launchReasons ?? a.reasons : a.reasons).join('; ')}${a.since !== null && now - a.since >= 60_000 ? `, for ${minutes(now - a.since)} min` : ''}`;
