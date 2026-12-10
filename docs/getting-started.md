# Getting started

This guide walks through prerequisites, installing or running `t3orquestrator` from source, initializing a project, and operating your first orchestrated plan safely.

## Prerequisites

- **T3 Code** installed and signed in to at least one coding-agent provider, with the `t3` CLI reachable at `$T3CODE_CLI_PATH`, `~/.t3/bin/t3`, or on `PATH`.
- **Node.js `>= 22`** (`node -v`). `t3orquestrator` uses native ESM (`.mjs`) and has zero external dependencies.
- **`git`** with a repository checked out locally.
- **POSIX environment** (Linux or macOS). Detached gate process groups and `maint/*.sh` scripts assume POSIX tools; Windows is untested.

Before enabling unattended execution on any subscription, review [Provider terms](provider-terms.md) and [SECURITY.md](../SECURITY.md).

## Choose how to install or run

### 1. Paste the pinned bootstrap stub in T3 Code

For normal project orchestration inside T3 Code, copy the pinned stub from [BOOTSTRAP.md](../BOOTSTRAP.md) (also in [README.md](../README.md)) and paste it as the **first message** of a new thread in your target project.

What the stub does:
1. Clones this repository into `~/.t3orq/kit` if it is not already present, and checks out the pinned release commit (`v0.26.0`).
2. Runs `node ~/.t3orq/kit/bin/orq.mjs init` in the project root.
3. Instructs the thread to read and follow `~/.t3orq/kit/playbook/ORCHESTRATOR.md`.

Important rules:
- **Never put the stub in `AGENTS.md`.** Worker threads read `AGENTS.md` and must not act as orchestrators.
- **Inspect the pinned commit first.** Treat the stub like any install script (see [SECURITY.md](../SECURITY.md)).
- **Exempt `.orq/` projects in global agent instructions.** If a home-level instruction file defines its own dispatch or routing loop, append the exemption block from [BOOTSTRAP.md](../BOOTSTRAP.md) on every provider your orchestrators use.

If `~/.t3orq/kit` already exists, the stub leaves it untouched; `orq init` prints the commit currently checked out, and `orq update` moves it when you decide to upgrade.

### 2. Run or install from a local source checkout

If you are developing `t3orquestrator`, testing changes locally, or setting up the kit from a local checkout without an external package registry:

```sh
git clone https://github.com/bloodf/t3orquestrator.git
cd t3orquestrator
node bin/orq.mjs --version
node bin/orq.mjs --help
npm test
sh scripts/check-privacy.sh
```

No `npm install` or build step is required. Run `node scripts/install.mjs` to install this checkout's committed version. See [Installation](installation.md) for options and preservation rules. Set `T3ORQ_HOME` to an absolute path if you want machine-wide state stored outside `~/.t3orq`.

## First-run initialization

When `node ~/.t3orq/kit/bin/orq.mjs init` runs in a project root, it creates `.orq/config.json`, adds `.orq/` to `.git/info/exclude` (never modifying tracked `.gitignore`), and prints a summary such as:

```text
t3=<version|missing> cap=<n> kit=<sha>
slots: judge=... memory=... code-index=... git-host=...
checks: setup=<cmd|none> full=<cmd|none>
autonomy=unset questions=auto
share: <paths|none (...)>
registry: <n> instances, <m> models, synced <never|Xh ago>
providers: ...
next: pipe orchestrator_capabilities JSON to "orq sync"
```

Work through the initial setup items once per project (and once per machine for the registry):

### 1. Choose an autonomy mode

Set how far the orchestrator may proceed on its own:

```sh
node ~/.t3orq/kit/bin/orq.mjs config set autonomy <mode>
```

| Mode | Behavior |
|---|---|
| `draft` | Opens a draft pull request (or leaves the integration branch local if no remote/git-host tool is configured). You review and merge. |
| `review-fix` | Runs a cross-family reviewer alongside final checks, fixes accepted findings (up to two rounds), then opens a draft pull request. You merge. |
| `review-fix-merge` | Same as `review-fix`, then merges once the git host's checks pass and no accepted findings remain open. |
| `continuous` | Ships each integration head that passes `checks.full` as its own pull request via `orq ship` while other units continue; runs periodic reviews every 5 ships or at plan end. Recommended for standing goals. |

### 2. Sync T3 capabilities and settle model tiers

Inside the orchestrator thread, T3 exposes `orchestrator_capabilities`. The orchestrator writes `{"capabilities": ..., "tools": [...]}` to `.orq/capabilities.json` and runs:

```sh
node ~/.t3orq/kit/bin/orq.mjs sync < .orq/capabilities.json
```

After syncing:
- Review any `inferred:` model tiers (`4` strongest down to `1` smallest) and confirm them with `orq tier set <instance::model> <1-4>`.
- If a provider reports `models: []`, register the models you run on it with `orq model add <instance> <model> --tier <1-4>`.
- To keep automated threads off a specific provider instance on this machine, disable it explicitly:

```sh
node ~/.t3orq/kit/bin/orq.mjs instance list
node ~/.t3orq/kit/bin/orq.mjs instance disable <id>
```

`orq sync` never re-enables a user-disabled instance.

### 3. Configure project checks

`orq init` detects obvious defaults when possible, but you should verify all three check commands so gates validate committed code faithfully:

```sh
node ~/.t3orq/kit/bin/orq.mjs config set checks.setup "<install command>"
node ~/.t3orq/kit/bin/orq.mjs config set checks.unit "<scoped test/lint command>"
node ~/.t3orq/kit/bin/orq.mjs config set checks.full "<full integration suite>"
```

- `checks.setup`: pinned dependency installation for clean gate checkouts (skipped for units with `"setup": false`).
- `checks.unit`: checks scoped to changed files and affected dependents using `ORQ_BASE_SHA`, `ORQ_CHANGED_FILES`, and `ORQ_DELETED_FILES`.
- `checks.full`: complete integration suite run on the integration head. Without `checks.full`, final qualification reports `no-evidence`.

### 4. Verify dependency sharing

- **bun projects:** `orq` can symlink `node_modules` from the main checkout into worker worktrees when manifests/lockfiles match. Run your project's install once in the main checkout before `orq init`. Disable sharing anytime with `orq config set share null`.
- **npm projects:** never symlinked (`npm ci` empties symlink targets); gates and worktrees hard-link from `.orq/deps/`.
- **pnpm projects:** never symlinked (relative `.pnpm` links dangle after worktree removal); checkouts install quickly from the local pnpm store.
- **yarn and other runtimes:** not auto-shared; configure `checks.setup` for the project's existing toolchain.

## Running your first plan

Once initialized, describe your request in the orchestrator thread:

1. **Intake:** The orchestrator answers what it can from the request, repository, and memory, and asks at most five numbered questions only for material ambiguities.
2. **Plan and validate:** It writes `.orq/plan.json` and one work order per unit under `.orq/orders/` (each at most 40 lines), then runs `orq plan check` until it reports `plan ok`.
3. **Execute and gate:** It calls `orq wait`. `orq` routes ready units, launches T3 workers in isolated worktrees, runs detached gates on committed changes, strips model/tool credit trailers from new commits, merges passing units into `orq/<planId>/integration`, and returns only when something needs judgment, user input, shipping, or finish.
4. **Finish:** On `done`, the orchestrator runs `orq summary` and completes the workflow for your chosen autonomy mode.

## Essential operator commands

You can inspect or steer a running project from any shell in the project root (using `orq` as shorthand for `node ~/.t3orq/kit/bin/orq.mjs` or `node bin/orq.mjs`):

| Command | Purpose |
|---|---|
| `orq status` | Show plan progress, active slots, per-unit states, and any gate warning flags (`--json` supported). |
| `orq probe` | Show current machine thread cap, available memory, load, and active lease reasons. |
| `orq inbox "<text>"` | Deliver a message to the orchestrator on its next `orq wait` poll. |
| `orq stop` | Persist a stopped controller generation to fence new dispatch and list unresolved work (`terminationVerified: false`; does not kill running T3 threads). |
| `orq config get` | Inspect effective project and resolved capability-slot configuration (`--machine` for machine config). |
| `orq peers` | Inspect local pressure, protected services, storage holds, and advisory peer status. |
| `orq usage` | View account quota state (`--refresh` or `--json`). |
| `orq worktree prune --dry-run` | Preview finished `orq/*` worktrees eligible for cleanup (pass `--force` to prune after salvage). |
| `orq update --check` | Check for newer tagged kit releases before updating (`orq update --to <full-sha>` for strict pinning). |
| `orq maint install --dry-run` | Preview per-machine cron/launchd schedules for temp cleanup, cache pruning, and watchdog ticks (run without `--dry-run` once per machine and after kit updates). |

## Safety checklist before unattended use

- Confirm you trust the repository and its dependencies: workers run in T3's full-access mode and gates execute project code as your OS user without a sandbox ([SECURITY.md](../SECURITY.md)).
- Confirm `autonomy` and `questions` (`auto` vs `user`) match the level of oversight you want.
- Confirm any provider account you do not want automated threads on is disabled via `orq instance disable <id>`.
- Remember that `orq` admission controls and `resourceBudget` are cooperative accounting, not OS cgroup/PID/memory enforcement ([Resource safety](resource-safety.md)).
- If a start or gate is interrupted mid-flight, never delete leases or scratch checkouts by hand—use the supported recovery flows in [Start recovery](start-recovery.md) and [Gate recovery](gate-recovery.md).

## Next reading

- [How it works](how-it-works.md) — full operational lifecycle, capability slots, cleanup, and gate flags
- [Architecture](architecture.md) — code layers, DDD bounded contexts, and extension boundaries
- [Commands](commands.md) — complete CLI reference and exit codes
- [Scheduling](scheduling.md) — routing rules, failure ladders, pressure holds, and continuous mode
