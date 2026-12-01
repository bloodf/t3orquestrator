import { createT3 } from '../t3.mjs';
import {
  mergeCapabilities, harvestThreads, validateCapabilities, userOff,
} from '../registry.mjs';
import { providersLine, usageLine } from '../providers.mjs';
import { usageView } from '../usage-source.mjs';
import { loadCatalog, resolveSlots } from '../detect.mjs';
import { loadMachineConfig, loadProjectConfig } from '../config.mjs';
import path from 'node:path';
import os from 'node:os';
import { readJson, writeJsonAtomic } from '../store.mjs';
import { machineConfigPath, projectConfigPath, registryPath } from '../paths.mjs';
import {
  CliError, MAX_INPUT, loadToolCatalog, parseFlags, playbook, readRegistry, usage, withMachineLock,
} from './common.mjs';
import { updateProjectConfig } from './project.mjs';
import { readController, newController, saveController } from '../controller.mjs';
import { currentPlaybook, withPlaybookRecord } from './kit-info.mjs';

function parsePayload(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new CliError(`stdin is not valid JSON: ${e.message}`);
  }
  const wrapped = data !== null && typeof data === 'object' && 'capabilities' in data;
  const tools = wrapped ? data.tools : undefined;
  if (tools !== undefined && !(Array.isArray(tools) && tools.every((t) => typeof t === 'string'))) {
    throw new CliError('tools must be an array of strings');
  }
  return { capabilities: wrapped ? data.capabilities : data, tools };
}

// Slow (spawns t3): must run before the machine lock is taken.
function listHistory(project, ctx) {
  if (!project.t3) return { threads: [], note: null };
  try {
    const t3 = createT3({ bin: project.t3.bin, exec: ctx.deps.exec });
    return { threads: t3.listThreads({ project: ctx.cwd }), note: null };
  } catch (e) {
    return { threads: [], note: `note: history not harvested (${e.message.split('\n')[0].slice(0, 100)})` };
  }
}

function report(registry, diff) {
  const out = [];
  const list = (label, ids) => { if (ids.length) out.push(`${label}: ${ids.join(', ')}`); };
  list('+instances', diff.instancesAdded);
  list('-instances', diff.instancesDisabled);
  list('enabled', diff.instancesEnabled);
  if (diff.modelsAdded.length) out.push(`+models: ${diff.modelsAdded.length}`);
  if (diff.modelsUnavailable.length) out.push(`unavailable: ${diff.modelsUnavailable.length}`);
  const instances = Object.values(registry.instances);
  const models = Object.values(registry.models);
  out.push(`synced: ${instances.length} instances (${instances.filter((i) => i.enabled).length} enabled), `
    + `${models.length} models (${models.filter((m) => m.confirmedAt !== null).length} confirmed)`);
  const off = Object.keys(registry.instances).filter((id) => userOff(registry.instances[id])).sort();
  if (off.length) out.push(`user-disabled: ${off.join(', ')}`);
  return out;
}

function inferredLine(registry) {
  const keys = Object.keys(registry.models).filter((k) => registry.models[k].tierSource === 'inferred').sort();
  if (!keys.length) return [];
  const more = keys.length > 8 ? ` +${keys.length - 8} more` : '';
  return [`inferred: ${keys.slice(0, 8).join(', ')}${more} — set with: orq tier set <key> <1-4>`];
}

// The model the orchestrator itself runs on, so `orq ask` knows when no stronger model exists. Absent: left unset.
// threadId (`parentThreadId`, the caller's own id) ties the record to the thread that synced: `orq ask` trusts it only
// from that thread. Missing model fields clear only the model metadata; canonical ownership remains recorded.
async function saveOrchestrator(ctx, capabilities, flags) {
  const { inheritedProviderInstanceId: instance, inheritedModel: model, parentThreadId: threadId } = capabilities;
  const known = (v) => typeof v === 'string' && v !== '';
  const read = currentPlaybook(ctx).mark; // a session starts with sync: its orchestrator read this playbook
  await updateProjectConfig(ctx, async (_current, raw) => { // raw: keep unset keys unset
    let controller = await readController(ctx.cwd);
    const owner = controller?.threadId || raw.orchestrator?.threadId;
    if (flags['controller-from'] && flags['controller-from'] !== owner) throw new CliError('sync: --controller-from does not match the recorded owner', 4);
    if (controller?.pendingStart) throw new CliError('sync: unreconciled controller start intent; reconcile its T3 outcome first', 4);
    if (controller && controller.host !== os.hostname()) throw new CliError('sync: cross-host controller transfer is unsupported; retain the recorded owner until distributed ownership and host drain are verified', 4);
    if (owner && (owner !== threadId || (controller && controller.host !== os.hostname())) && flags['controller-from'] !== owner) {
      throw new CliError(`sync: controller is ${owner}; explicit --controller-from ${owner} is required to replace it`, 4);
    }
    if (controller?.desiredState === 'stopped' && !flags['resume-controller']) throw new CliError('sync: controller desired state is stopped; explicit --resume-controller is required', 4);
    if ((flags['controller-from'] || flags['resume-controller']) && !known(threadId)) throw new CliError('sync: controller changes require capabilities.parentThreadId', 4);
    if (ctx.env.T3CODE_THREAD_ID && known(threadId) && ctx.env.T3CODE_THREAD_ID !== threadId) throw new CliError('sync: capabilities.parentThreadId differs from the calling thread', 4);
    if ((flags['controller-from'] || flags['resume-controller']) && (!known(instance) || !known(model))) throw new CliError('sync: controller changes require inherited provider and model', 4);
    if (known(threadId) && known(instance) && known(model)) {
      controller = controller ? { ...controller, host: os.hostname(), threadId, desiredState: 'running', generation: controller.generation + (controller.threadId !== threadId || controller.host !== os.hostname() || controller.desiredState !== 'running' ? 1 : 0) } : newController(threadId);
      await saveController(ctx.cwd, controller);
    }
    const { orchestrator: _old, ...rest } = raw;
    const next = read ? { ...rest, playbooks: withPlaybookRecord(raw, ctx.env, read, ctx.now()) } : rest;
    if (!known(instance) || !known(model)) return next;
    return { ...next, orchestrator: { instance, model, ...(known(threadId) ? { threadId } : {}) } };
  });
}

async function saveSlots(ctx, tools) {
  const catalog = loadCatalog(await loadToolCatalog(ctx.env));
  await updateProjectConfig(ctx, (current) => ({
    ...current, slots: resolveSlots({ catalog, which: ctx.deps.which, toolNames: tools }),
  }));
}

// Where T3 keeps its data, as the thread that syncs sees it: commands run without T3CODE_HOME (a watchdog, a shell)
// then read T3's usage from the right place (usage-source.mjs). Under the machine lock.
async function recordT3Home(ctx) {
  const home = ctx.env.T3CODE_HOME;
  const file = machineConfigPath(ctx.env);
  const raw = await readJson(file, {});
  if (!home || !path.isAbsolute(home) || raw.t3Home === home) return;
  await writeJsonAtomic(file, { ...raw, t3Home: home });
}

export async function sync(args, ctx) {
  const { flags } = parseFlags(args, { bool: ['resume-controller'], value: ['controller-from'] }, 'sync');
  const text = await ctx.stdin();
  if (Buffer.byteLength(text) > MAX_INPUT) throw usage('sync: input too large');
  if (text.trim() === '') throw usage('sync: expects JSON on stdin');
  const { capabilities, tools } = parsePayload(text);
  validateCapabilities(capabilities);
  await saveOrchestrator(ctx, capabilities, flags);
  const suggestions = playbook('suggestions.json');
  const project = await loadProjectConfig(projectConfigPath(ctx.cwd));
  const history = listHistory(project, ctx);
  const done = await withMachineLock(ctx, async () => {
    const merged = mergeCapabilities(await readRegistry(ctx.env), capabilities, { now: ctx.now(), suggestions });
    const registry = harvestThreads(merged.registry, history.threads, { suggestions });
    await writeJsonAtomic(registryPath(ctx.env), registry);
    await recordT3Home(ctx);
    return { registry, note: history.note, diff: merged.diff };
  });
  if (tools) await saveSlots(ctx, tools);
  const lines = report(done.registry, done.diff);
  const head = lines.slice(0, -1);
  const machine = await loadMachineConfig(machineConfigPath(ctx.env));
  const view = await usageView(ctx, done.registry, machine);
  ctx.stdout.write(`${[...head, ...(done.note ? [done.note] : []), lines.at(-1), providersLine(view.registry, ctx.now()), ...usageLine(view.usage), ...inferredLine(done.registry)].join('\n')}\n`);
  return 0;
}
