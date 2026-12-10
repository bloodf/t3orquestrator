# t3orquestrator

An open-source, zero-dependency orchestration kit for T3 Code. You paste a short bootstrap stub into a project thread, turning that thread into an orchestrator that plans requests, dispatches work to isolated worker threads across your enabled providers, and judges verified results. A deterministic Node.js (`>= 22`, native ESM) CLI, `orq`, handles admission, routing, gating, integration, and cleanup.

It is built for developers running multiple coding agents through T3 Code who want parallel progress on one repository without overloading the host or accepting unverified changes.

Orchestrators and unit roles follow the [agent responsibility contract](playbook/AGENT.md). Cross-project supervisors follow the [supervisor playbook](playbook/SUPERVISOR.md): own the authorized outcome, advance independent work, and resolve ordinary blockers without repeated commands while honoring explicit stops and approval boundaries.

## Quick start

### Option 1: Bootstrap a T3 Code project thread

Paste this stub as the first message of a thread in your project:

```
You are the orchestrator for this project.
1. If ~/.t3orq/kit is missing: git clone https://github.com/bloodf/t3orquestrator.git ~/.t3orq/kit
   then: git -C ~/.t3orq/kit checkout 70817f1afb47665e8e2df2d566fb3737140324fd
2. In the project root, run: node ~/.t3orq/kit/bin/orq.mjs init
3. Read ~/.t3orq/kit/playbook/ORCHESTRATOR.md and follow it for every request in this project.
If step 1 or 2 fails, say why in one line and continue by hand: one worker thread at a time, and run the project's checks on its commit yourself before you accept it.
You plan, dispatch and judge. You never write product code yourself.
```

Never place this stub in `AGENTS.md`: worker threads read `AGENTS.md` and must not act as orchestrators (see [BOOTSTRAP.md](BOOTSTRAP.md)). The stub pins an exact release commit SHA (`v0.26.0`); inspect that commit before running it (see [SECURITY.md](SECURITY.md)).

### Option 2: Run or install from a local source checkout

`t3orquestrator` has zero runtime and zero development dependencies (`package.json` is `"private": true` and does not require a package registry). From a local clone, you can invoke the CLI directly with Node `>= 22`:

```sh
git clone https://github.com/bloodf/t3orquestrator.git
cd t3orquestrator
node bin/orq.mjs --help
npm test
```

Install the checked-out commit with `node scripts/install.mjs`, or `npm run orq:install`. It creates a local kit and an `orq` launcher without sudo, shell-config edits or maintenance schedules. Existing kits and modified launchers are preserved. See [Installation](docs/installation.md) for paths, upgrades and removal, then [Getting started](docs/getting-started.md) for project setup.

## How a request runs

1. **Initialize and sync.** The orchestrator runs `orq init` to detect T3, machine thread slots, project checks, and dependency-sharing eligibility, then asks you once to pick an autonomy mode (`draft`, `review-fix`, `review-fix-merge`, or `continuous`). It syncs your enabled T3 providers, models, and tools via `orq sync`.
2. **Plan continuously.** For each request, the orchestrator asks only the few material questions not already answered by the request, codebase, or memory (at most five), then appends independent vertical slices with disjoint `paths` to `.orq/plan.json` (plus work orders under `.orq/orders/`) so ready units make use of available slots. Tightly coupled changes stay in one unit.
3. **Run workers in isolated worktrees.** `orq wait` routes each ready unit by job class, tier, health record, and account usage headroom, then starts a T3 worker thread in its own git worktree. Dependency handling follows each package manager's verified safety profile: bun worktrees symlink `node_modules` from the main checkout; pnpm worktrees and gates install per checkout from the local pnpm store; npm worktrees and gates hard-link `node_modules` from a per-lockfile install store under `.orq/deps/`; yarn is untested and not shared.
4. **Gate and integrate.** When a worker completes, a detached gate checks out the committed bytes in a clean checkout and runs `checks.setup` (unless `"setup": false`), the unit's `evidence` command, and `checks.unit`. Passing units have tool/model credit trailers stripped from their new commits and merge into the integration branch. A worker that ends without committing is nudged once in the same thread. A failed gate returns feedback to the same worker once, then escalates to a fresh worker one tier up; only a third gate failure escalates to orchestrator judgment. Provider failures, stalls, or limits reroute to another eligible model while preserving commits already made.
5. **Decide without blocking.** Routine questions go through `orq ask` to the strongest enabled model (or to the orchestrator itself if it is on that tier) and are recorded for the summary. Only destructive actions, spending, and actions beyond the chosen autonomy mode wait on you, always in the orchestrator thread. Switch to manual questions with `orq config set questions user`.
6. **Verify and finish.** When units integrate, `checks.full` qualifies the integration head. The orchestrator then finishes according to the autonomy mode (`draft` PR, cross-family `review-fix`, `review-fix-merge`, or per-passing-head `continuous` shipping via `orq ship`). For multi-plan roadmaps, a standing `goal` keeps planning the next slices until the goal is complete.

Read [Getting Started](docs/getting-started.md) for onboarding, [How it works](docs/how-it-works.md) for the operational lifecycle, and [Architecture](docs/architecture.md) for code structure and boundaries.

## Requirements

- T3 Code (`t3` CLI available via `$T3CODE_CLI_PATH`, `~/.t3/bin/t3`, or `PATH`)
- Node.js `>= 22`
- `git`
- POSIX shell environment (for detached gate process groups and maintenance scripts)

## Boundaries and limitations

- **Early release (`0.x`).** CLI subcommands, config schemas, and `.orq/` state formats may change between releases.
- **Platform support.** The offline test suite runs in CI on Linux (`ubuntu-latest`) and macOS (`macos-latest`, ARM64) across Node 22 and 24. Live T3 Code integration was observed on macOS and Linux against specific T3 Code nightlies (see [T3 surface](docs/t3-surface.md)). Windows is untested.
- **Unstable T3 CLI surface.** T3 Code's `t3` CLI is not a versioned public contract; T3 updates can break the adapter in `lib/t3.mjs`. T3 does not expose token-usage counts or a CLI flag for reasoning effort, and interrupting a running thread (`t3_thread_interrupt`) is available only through in-thread MCP tools, not the CLI. Account quota limits are read best-effort from T3's local usage probe caches (see [Account usage](docs/scheduling.md#account-usage)).
- **Security and trust boundaries.** Workers run in T3's full-access mode (editing files and running commands without interactive prompts). Gates run project commands as your user without an OS sandbox. Machine state under `~/.t3orq/` is shared across projects on the host. Use `t3orquestrator` only in repositories you trust (or run inside a VM/container). Read [SECURITY.md](SECURITY.md) before unattended use.
- **Cooperative admission, not OS enforcement.** The thread cap counts only threads started by `orq` (hand-started T3 threads are not counted; per-project lower caps can be set with `orq config set cap <n>`). Pressure, low-disk, and protected-service holds throttle or pause new starts, and the opt-in `resourceBudget` feature provides cooperative accounting only—`requireEnforcement: true` is rejected because portable OS cgroup/PID/memory enforcement per T3 job is not available. `orq stop` fences local controller dispatch (`terminationVerified: false`) and does not kill running T3 threads or processes. See [Resource safety](docs/resource-safety.md).
- **Local controller authority.** Controller locks and generation fences apply only to one local checkout. Separate clones on other machines are not a distributed consensus system; `orq peers` is advisory and cross-host send-then-drop transfer is unsupported.
- **Shared dependency caveats.** In bun projects, a linked `node_modules` points into your main checkout and a worker can write through it; disable sharing with `orq config set share null`. npm, pnpm, and yarn `node_modules` are never symlink-shared.
- **Global instruction file conflicts.** If a user-level instruction file mandates another dispatch or routing loop, add the exemption block in [BOOTSTRAP.md](BOOTSTRAP.md) on every provider your orchestrators use.
- **Provider limits and silent threads.** Providers that report `models: []` require one-time manual registration (`orq model add`). A thread silent for twice `stallMinutes` (default `20`) is given up and rerouted; raise `stallMinutes` for long single commands.
- **Cleanup and maintenance.** Finished `orq/*` worktrees and unused gate checkouts are pruned automatically after saving uncommitted tracked/non-ignored edits to `.orq/salvage/` (branches are never deleted; `orq config set cleanup false` disables automatic sweeps). Run `orq maint install` once per machine (and again after kit updates) to schedule temp cleanup, cache pruning, and the watchdog; see [maint](docs/commands.md#maint) and [Cleanup](docs/how-it-works.md#cleanup).

## Models and providers

The framework embeds no model or provider names in core code or playbook instructions. It discovers what is enabled on your machine and routes by tier, family, health record, and usage headroom. Dated, optional suggestions live only in `playbook/suggestions.json` and `playbook/tools.json`. Before letting automated threads run on any subscription, review [Provider terms](docs/provider-terms.md).

## Engineering principles

`t3orquestrator` is maintained with open-source hygiene and minimal complexity:

- **Zero dependencies, Node `>= 22` ESM:** standard library only, `.mjs` modules, no build step.
- **Offline-first TDD:** `npm test` runs `node --test` with an offline preload (`test/support/offline.mjs`) that replaces global fetch and selected host commands; it is not a network sandbox.
- **DDD boundaries & pragmatic SOLID:** planning and lifecycle transitions have explicit domain/infrastructure boundaries. Other contexts migrate incrementally; admission modules still combine decision helpers with host I/O.
- **Privacy gate:** `sh scripts/check-privacy.sh` enforces that no personal paths, hostnames, private IPs, or account identifiers enter the repository.

See [Architecture](docs/architecture.md) and [Contributing](CONTRIBUTING.md) for the full design and contributor workflow.

## Documentation

- [Installation](docs/installation.md): source install, paths, upgrades and removal
- [Getting started](docs/getting-started.md): prerequisites, local source setup, first-run `init`/`sync`, and daily commands
- [Bootstrap](BOOTSTRAP.md): pinned paste stub and global instruction file exemption block
- [Architecture](docs/architecture.md): system boundaries, bounded contexts (DDD), functional core / imperative shell, and module layout
- [How it works](docs/how-it-works.md): agent vs `orq`, request lifecycle, state files, dependency sharing, cleanup, autonomy modes, and the gate
- [Scheduling](docs/scheduling.md): unit state machine, concurrency caps, pressure/storage/peers, routing, account usage, and failure ladders
- [Commands](docs/commands.md): complete `orq` CLI reference, output formats, and exit codes
- [Resource safety](docs/resource-safety.md): preservation rules, cooperative admission vs OS enforcement, stop fencing, and reuse boundaries
- [Start recovery](docs/start-recovery.md) and [Gate recovery](docs/gate-recovery.md): reconciling uncertain starts and interrupted gates
- [Provider terms](docs/provider-terms.md): accounts, credentials, and disabling instances
- [T3 surface](docs/t3-surface.md): observed T3 Code CLI and MCP behavior
- [EasyCLI quota](docs/easycli-quota.md): optional external quota polling
- [Example profile](docs/example-profile.md): worked illustration of sync, tiers, and routing
- [Gortex](docs/gortex.md): optional code-navigation integration with T3

## Project

- [Contributing](CONTRIBUTING.md)
- [Security](SECURITY.md)
- [Code of Conduct](CODE_OF_CONDUCT.md)
- [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE)
