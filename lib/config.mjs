// Machine and project config: defaults, validation, and whitelisted edits. Pure apart from the loaders.
import { readJson } from './store.mjs';
import { validSharePath } from './share.mjs';
import { cleanGoal, MAX_GOAL } from './goal.mjs';
import { parsePolicyValue, policyError, POLICY_KEYS } from './policy.mjs';
import { pressureError } from './pressure.mjs';
import { protectError } from './protect.mjs';
import { peersError } from './peers.mjs';
import { storageError, storageRootsError } from './storage.mjs';
import { gatePriorityError } from './gate-priority.mjs';
import { quotaSourceError } from './quota.mjs';
import { resourceBudgetError, resourceBudgetSetError } from './resource-budget.mjs';
import { checkReuseError } from './check-plan.mjs';

// continuous: every integration head that passes the final checks ships as its own pull request (`orq ship`)
export const AUTONOMY = ['draft', 'review-fix', 'review-fix-merge', 'continuous'];
// shipMode: `push` (unset) fast-forwards the base by a push; `pr-squash` only squash-merges the pull request on the host
export const SHIP_MODES = ['push', 'pr-squash'];
export const GATE_ALLOCATIONS = ['stable', 'unique'];
export const QUESTIONS = ['auto', 'user']; // auto: `orq ask` lets the strongest model decide; user: the user does
// pressure: this machine's load limits (pressure.mjs); protect: services that must keep answering (protect.mjs);
// peers: the other machines it may name for work (peers.mjs); quotaSource: where real account quota comes from
// (quota.mjs); storage, storageRoots: free bytes and inodes limits and extra roots (storage.mjs); gatePriority: the
// command prefix gate steps run under (gate-priority.mjs); depCache: false turns off the install cache (dep-cache.mjs).
// Each is set as one JSON value.
const usageThresholdsError = (v) => {
  if (v === undefined) return null;
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return 'usageThresholds must be an object {"<instance pattern>": <used percent 1-100>}';
  for (const [re, n] of Object.entries(v)) {
    try { new RegExp(re); } catch { return `usageThresholds: "${re}" is not a valid pattern`; }
    if (!(Number.isInteger(n) && n >= 1 && n <= 100)) return `usageThresholds: "${re}" must map to an integer 1-100`;
  }
  return null;
};
const depCacheError = (v) => (v === undefined || typeof v === 'boolean' ? null : 'depCache must be true or false');
const ADMISSION = {
  resourceBudget: resourceBudgetError,
  pressure: pressureError, protect: protectError, peers: peersError, quotaSource: quotaSourceError, storage: storageError, storageRoots: storageRootsError, gatePriority: gatePriorityError, depCache: depCacheError, usageThresholds: usageThresholdsError,
};
// gateCap: gates (unit and final) running at once on this machine, over every project (default one per 4 GiB of available memory, at least one)
// gatingCap: units waiting in gating with their author worktree, over every project, before no new author starts (gating-cap.mjs)
const MACHINE_KEYS = ['cap', 'perInstanceLimit', 'usageThreshold', 'gateCap', 'gatingCap', ...POLICY_KEYS, ...Object.keys(ADMISSION)];
// finalTimeoutMinutes: the limit of each step of the final gate (a whole suite under load passes 20 minutes)
export const DEFAULT_FINAL_TIMEOUT_MINUTES = 60;
// unitTimeoutMinutes: the limit of each step of a unit gate (a fix unit runs the whole suite)
export const DEFAULT_UNIT_TIMEOUT_MINUTES = 20;
const SCHEDULER_KEYS = ['pollSeconds', 'stallMinutes', 'gateConcurrency', 'leaseTtlMinutes', 'finalTimeoutMinutes', 'unitTimeoutMinutes', 'finalDebounceMinutes'];
const PROJECT_KEYS = ['autonomy', 'base', 'cap', 'checks.setup', 'checks.unit', 'checks.full', ...SCHEDULER_KEYS, 'questions', 'share', 'goal', 'cleanup', 'shipMode', 'install', 'gateAllocation', 'backlog', 'depCache'];
const INT_KEYS = ['cap', 'perInstanceLimit', 'usageThreshold', 'gateCap', 'gatingCap', ...SCHEDULER_KEYS];
const CHECK_NAMES = ['setup', 'unit', 'full'];
// every poll runs t3 once plus once per running thread: faster polling only loads the machine
export const MIN_POLL_SECONDS = 5;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isLabels = (v) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === 'string' && x !== ''));
export const BACKLOG_NEEDS_LABELS = 'backlog needs labels: only issues carrying every listed label are promoted; label issues you vetted as implementable on this machine';
// label words that mark an epic or work no unattended worker can do (refill.mjs); `backlog.exclude` adds more
export const EXCLUDE_WORDS = ['epic', 'tracking', 'meta', 'umbrella', 'needs-owner', 'owner', 'blocked', 'on-hold', 'question', 'discussion'];
// A label naming an excluded word: the whole label, or one of its words split on anything but letters and digits (and
// again keeping `-`, so `needs-owner` and `on-hold` stay whole), singular or plural, any case.
export function excludedLabel(label, extra = []) {
  const words = new Set([...EXCLUDE_WORDS, ...extra].map((w) => w.toLowerCase()));
  const text = String(label).toLowerCase();
  const tokens = [text, ...text.split(/[^a-z0-9-]+/), ...text.split(/[^a-z0-9]+/)].filter(Boolean);
  return tokens.some((w) => words.has(w) || (w.endsWith('s') && words.has(w.slice(0, -1))));
}
// backlog: where a starving continuous plan takes its next units (refill.mjs); unset or null: none. `stored`: a
// config file written before labels were required still loads; refill treats it as disabled, with a note.
export function backlogError(b, { stored = false } = {}) {
  if (b === undefined || b === null) return null;
  const ok = isObject(b) && b.source === 'github-issues' && [undefined, null, 'even', 'odd'].includes(b.parity)
    && isLabels(b.labels) && isLabels(b.excludeLabels) && isLabels(b.exclude) && isLabels(b.authors) && (b.max === undefined || (Number.isInteger(b.max) && b.max >= 1))
    && Object.keys(b).every((k) => ['source', 'parity', 'labels', 'excludeLabels', 'exclude', 'authors', 'max'].includes(k));
  if (!ok) return 'backlog must be null or {"source": "github-issues", "labels": [..], "parity"?: "even"|"odd"|null, "excludeLabels"?: [..], "exclude"?: [..], "authors"?: [..], "max"?: <positive integer>}';
  if (stored) return null;
  if (!b.labels?.length) return BACKLOG_NEEDS_LABELS;
  const bad = b.labels.find((l) => excludedLabel(l, b.exclude));
  return bad === undefined ? null : `backlog: label "${bad}" names an excluded word (${[...EXCLUDE_WORDS, ...(b.exclude ?? [])].join(', ')}); pick a vetting label without one`;
}
const isPositiveInt = (v) => Number.isInteger(v) && v >= 1;
const isNullableString = (v) => v === null || typeof v === 'string';

function fail(file, what) {
  throw new Error(`invalid config ${file}: ${what}`);
}

function validateMachine(c, file) {
  if (c.cap !== undefined && !isPositiveInt(c.cap)) fail(file, 'cap must be a positive integer');
  if (c.gateCap !== undefined && !isPositiveInt(c.gateCap)) fail(file, 'gateCap must be a positive integer');
  if (c.gatingCap !== undefined && !isPositiveInt(c.gatingCap)) fail(file, 'gatingCap must be a positive integer');
  if (c.perInstanceLimit !== undefined && !isPositiveInt(c.perInstanceLimit)) fail(file, 'perInstanceLimit must be a positive integer'); // unset: no limit but the provider's (route.mjs)
  // usageThreshold: the used percent at which a model waits for its usage window to reset (usage.mjs)
  if (c.t3Home !== undefined && !(typeof c.t3Home === 'string' && c.t3Home.startsWith('/'))) fail(file, 't3Home must be an absolute path');
  if (c.usageThreshold !== undefined && !(Number.isInteger(c.usageThreshold) && c.usageThreshold >= 1 && c.usageThreshold <= 100)) fail(file, 'usageThreshold must be an integer 1-100');
  const policy = policyError(c) ?? Object.entries(ADMISSION).map(([k, check]) => check(c[k])).find(Boolean); // unset: the defaults
  if (policy) fail(file, policy);
  return c;
}

function validateProject(c, file) {
  if (c.autonomy !== null && !AUTONOMY.includes(c.autonomy)) fail(file, `autonomy must be null or one of ${AUTONOMY.join(', ')}`);
  if (!QUESTIONS.includes(c.questions)) fail(file, `questions must be one of ${QUESTIONS.join(', ')}`);
  // share: dependency directories worktrees link from the main checkout; null = off, unset = `orq init` detects
  if (c.share !== undefined && c.share !== null && !(Array.isArray(c.share) && c.share.every(validSharePath))) {
    fail(file, 'share must be null or a list of relative paths inside the repository');
  }
  // the playbook each orchestrator thread has read (`playbooks`, by thread id), recorded by `orq init` and `orq sync`;
  // `playbook` is the single record of the previous version, still read
  const isMark = (pb) => isObject(pb) && typeof pb.hash === 'string' && (pb.kit === undefined || typeof pb.kit === 'string');
  if (c.playbook !== undefined && !isMark(c.playbook)) fail(file, 'playbook must be {hash, kit?}');
  if (c.playbooks !== undefined && !(isObject(c.playbooks) && Object.values(c.playbooks).every(isMark))) {
    fail(file, 'playbooks must map thread ids to {hash, kit?, at}');
  }
  const o = c.orchestrator; // the orchestrator's own model, recorded by `orq sync`
  if (o !== undefined && !(isObject(o) && typeof o.instance === 'string' && typeof o.model === 'string'
    && (o.threadId === undefined || typeof o.threadId === 'string'))) {
    fail(file, 'orchestrator must be {instance, model, threadId?}');
  }
  // cleanup: false keeps finished worktrees until `orq worktree prune` or `orq plan archive` (unset: on)
  if (c.cleanup !== undefined && typeof c.cleanup !== 'boolean') fail(file, 'cleanup must be true or false');
  // depCache: false keeps this project's gates and worktrees out of the install cache and store (dep-store.mjs)
  if (c.depCache !== undefined && c.depCache !== null && typeof c.depCache !== 'boolean') fail(file, 'depCache must be true or false');
  if (c.install !== undefined && c.install !== null && (typeof c.install !== 'string' || !c.install.trim())) fail(file, 'install must be "off" or a non-empty install command');
  if (c.shipMode !== undefined && !SHIP_MODES.includes(c.shipMode)) fail(file, `shipMode must be one of ${SHIP_MODES.join(', ')}`);
  if (c.gateAllocation !== undefined && !GATE_ALLOCATIONS.includes(c.gateAllocation)) fail(file, `gateAllocation must be one of ${GATE_ALLOCATIONS.join(', ')}`);
  const backlog = backlogError(c.backlog, { stored: true });
  if (backlog) fail(file, backlog);
  // cap: this project's own thread limit, under the machine cap (unset or null: none)
  if (c.cap !== undefined && c.cap !== null && !isPositiveInt(c.cap)) fail(file, 'cap must be a positive integer');
  // goal: the standing goal, one clean line (unset: none)
  if (c.goal !== undefined && !(typeof c.goal === 'string' && c.goal !== '' && c.goal.length <= MAX_GOAL && cleanGoal(c.goal) === c.goal)) {
    fail(file, `goal must be one clean line of 1 to ${MAX_GOAL} characters`);
  }
  if (typeof c.base !== 'string' || c.base === '') fail(file, 'base must be a non-empty string');
  if (!isObject(c.checks)) fail(file, 'checks must be an object');
  for (const k of CHECK_NAMES) {
    if (!isNullableString(c.checks[k])) fail(file, `checks.${k} must be a string or null`);
  }
  const reuseError = checkReuseError(c.checks.reuse);
  if (reuseError) fail(file, reuseError);
  if (!isObject(c.slots)) fail(file, 'slots must be an object');
  for (const k of SCHEDULER_KEYS) {
    if (c[k] !== undefined && !isPositiveInt(c[k])) fail(file, `${k} must be a positive integer`);
  }
  const t = c.t3;
  if (t !== null && !(isObject(t) && typeof t.bin === 'string' && typeof t.version === 'string')) {
    fail(file, 't3 must be null or {bin, version}');
  }
  // a value from before the floor existed is read as the floor, not refused
  return c.pollSeconds < MIN_POLL_SECONDS ? { ...c, pollSeconds: MIN_POLL_SECONDS } : c;
}

async function load(file, defaults, validate) {
  const stored = await readJson(file, {});
  if (!isObject(stored)) fail(file, 'expected an object');
  const { goal, ...withoutGoal } = stored;
  const read = goal === null ? withoutGoal : stored; // a cleared goal means none
  const { questions, ...rest } = read;
  const raw = questions === null ? rest : read; // a cleared key means the default
  return validate({ ...defaults, ...raw, ...('checks' in defaults && isObject(raw.checks) ? { checks: { ...defaults.checks, ...raw.checks } } : {}) }, file);
}

export const loadMachineConfig = (file) => load(file, {}, validateMachine);

export const loadProjectConfig = (file) => load(file, {
  autonomy: null, questions: 'auto', base: 'main', checks: { setup: null, unit: null, full: null }, slots: {}, t3: null,
}, validateProject);

function parseAdmission(key, value) {
  let v;
  try {
    v = JSON.parse(value);
  } catch {
    throw new Error(`${key} must be a JSON value`);
  }
  const error = (key === 'resourceBudget' ? resourceBudgetSetError : ADMISSION[key])(v);
  if (error) throw new Error(error);
  return v;
}

function parseValue(key, value) {
  const nullable = key === 'autonomy' || key === 'cap' || key === 'perInstanceLimit' || key === 'gateCap' || key === 'gatingCap' || key === 'goal' || key === 'share' || key === 'shipMode' || key === 'install' || key === 'gateAllocation' || key === 'backlog' || SCHEDULER_KEYS.includes(key) || POLICY_KEYS.includes(key) || key in ADMISSION || key.startsWith('checks.');
  if (value === 'null') {
    if (!nullable) throw new Error(`${key} cannot be cleared`);
    return null;
  }
  if (POLICY_KEYS.includes(key)) return parsePolicyValue(key, value);
  if (key in ADMISSION) return parseAdmission(key, value);
  if (key === 'backlog') {
    let v;
    try {
      v = JSON.parse(value);
    } catch {
      throw new Error('backlog must be a JSON value');
    }
    const error = backlogError(v);
    if (error) throw new Error(error);
    return v;
  }
  if (key === 'share') {
    const list = value.split(',').map((x) => x.trim()).filter((x) => x !== '');
    const bad = list.find((x) => !validSharePath(x));
    if (bad !== undefined) throw new Error(`share: "${bad}" must be a relative path inside the repository (not .git or .orq)`);
    return list;
  }
  if (key === 'goal') {
    const goal = cleanGoal(value);
    if (goal === '') throw new Error('goal must not be empty');
    if (goal.length > MAX_GOAL) throw new Error(`goal must be at most ${MAX_GOAL} characters, got ${goal.length}`);
    return goal;
  }
  if (key === 'cleanup') {
    if (value !== 'true' && value !== 'false') throw new Error('cleanup must be true or false');
    return value === 'true';
  }
  if (key === 'install') {
    if (!value.trim()) throw new Error('install must be null, "off" or a non-empty install command');
    return value;
  }
  if (key === 'shipMode') {
    if (!SHIP_MODES.includes(value)) throw new Error(`shipMode must be null or one of ${SHIP_MODES.join(', ')}`);
    return value;
  }
  if (key === 'gateAllocation') {
    if (!GATE_ALLOCATIONS.includes(value)) throw new Error(`gateAllocation must be one of ${GATE_ALLOCATIONS.join(', ')}`);
    return value;
  }
  if (key === 'questions') {
    if (!QUESTIONS.includes(value)) throw new Error(`questions must be one of ${QUESTIONS.join(', ')}`);
    return value;
  }
  if (key === 'autonomy') {
    if (!AUTONOMY.includes(value)) throw new Error(`autonomy must be null or one of ${AUTONOMY.join(', ')}`);
    return value;
  }
  if (INT_KEYS.includes(key)) {
    const n = Number(value);
    if (!isPositiveInt(n)) throw new Error(`${key} must be a positive integer, got ${value}`);
    if (key === 'usageThreshold' && n > 100) throw new Error(`usageThreshold must be at most 100, got ${value}`);
    if (key === 'pollSeconds' && n < MIN_POLL_SECONDS) {
      throw new Error(`pollSeconds must be at least ${MIN_POLL_SECONDS} (every poll runs t3 once, plus once per running thread), got ${value}`);
    }
    return n;
  }
  if (value === '') throw new Error(`${key} must not be empty`);
  return value;
}

export function setConfigValue(config, key, value, scope) {
  const valid = scope === 'machine' ? MACHINE_KEYS : PROJECT_KEYS;
  if (!valid.includes(key)) throw new Error(`unknown ${scope} config key "${key}"; valid keys: ${valid.join(', ')}`);
  const v = parseValue(key, value);
  // continuous: a head that passes checks.full moves the base with no other check, so it must exist
  if (key === 'autonomy' && v === 'continuous' && !config.checks?.full) throw new Error('autonomy continuous needs checks.full: a head that passes it moves the base; set checks.full first');
  if (key === 'checks.full' && v === null && config.autonomy === 'continuous') throw new Error('checks.full cannot be cleared while autonomy is continuous: it is the only check before the base moves');
  if (key.startsWith('checks.')) return { ...config, checks: { ...config.checks, [key.slice(7)]: v } };
  if (v === null && (scope === 'machine' || key === 'cap' || key === 'goal' || key === 'shipMode' || key === 'install' || key === 'gateAllocation' || key === 'backlog' || SCHEDULER_KEYS.includes(key))) { // unset: the default applies
    const { [key]: _drop, ...rest } = config;
    return rest;
  }
  return { ...config, [key]: v };
}
