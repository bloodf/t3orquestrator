# Contributing

Thank you for contributing to `t3orquestrator`. This repository is a zero-dependency Node.js (`>= 22`) ESM codebase with strict offline testing, explicit domain boundaries, and a hard privacy gate.

## Run the checks

```sh
npm test
sh scripts/check-privacy.sh
```

`npm test` runs `node --test --import ./test/support/offline.mjs`. Nothing needs to be installed or built (`Node >= 22` only).

To run a single test file while iterating:

```sh
node --test --import ./test/support/offline.mjs test/<name>.test.mjs
```

What the offline preload (`test/support/offline.mjs`) enforces:
- `globalThis.fetch` throws, so tests using global fetch cannot accidentally reach the network (pass a fake `fetch` via `ctx.deps.fetch` when testing HTTP behavior).
- Unscoped host maintenance script launches (`maint/tmp-churn.sh`, `maint/disk-clean.sh`) and `lsof -w` are stubbed so tests never touch your host's real temp/disk state unless explicitly running maintenance tests with isolated test roots.

## TDD workflow

Write tests first for every behavioral change and bug fix:

1. **Red:** Add the smallest focused failing test in `test/<module>.test.mjs` using `node:test` and `node:assert/strict`. Inject fakes via plain arguments or `ctx.deps` rather than spawning real `t3` processes or hitting the network. Run the targeted test file and confirm it fails for the expected reason.
2. **Green:** Implement the smallest complete change that satisfies the failing test, starting in pure domain logic before wiring thin I/O adapters or CLI command handlers.
3. **Refactor:** Simplify duplication, tighten names against the ubiquitous language below, and verify file/function size budgets without weakening assertions.
4. **Verify:** Run the full `npm test` suite (including `test/playbook.test.mjs`) and `sh scripts/check-privacy.sh`.

## DDD vocabulary and boundaries

Read [Architecture](docs/architecture.md) before making structural changes. Planning and lifecycle transitions have explicit domain/infrastructure boundaries. The table below guides further separation across five contexts; several flat modules still contain both pure helpers and I/O:

| Context | Ubiquitous language | Where pure rules belong | Where I/O belongs |
|---|---|---|---|
| **Planning** | Plan, Unit, Work Order, Dependency DAG, `paths`, `forbidden`, Claims, Plan Shape | Shape validation (`lib/domain/planning/validation.mjs`), DAG/overlap/readiness (`lib/domain/planning/graph.mjs`), and replaced-plan checks | Reading `.orq/plan.json`; work-order reads and symlink containment (`lib/infrastructure/planning/order-files.mjs`) |
| **Execution & Scheduling** | Ledger, Unit State, Attempt, Launch, Feedback/Nudge, Tick, Action, Start Reservation | Append-only event folding (`lib/domain/lifecycle/state.mjs`) and pure `tick()` decisions (`lib/tick.mjs`) | Executing effects (`lib/effects.mjs`), T3 thread calls (`lib/t3.mjs`), ledger persistence (`lib/infrastructure/ledger.mjs`), lease persistence |
| **Routing & Registry** | Provider Instance, Model Key (`instance::model`), Job Class, Tier (`1`–`4`), Family, Earned Tier, Health Record, Headroom, Capability Slot | Tier/family/health/headroom ranking (`lib/route.mjs`, `lib/registry.mjs`, `lib/health.mjs`) | Reading T3 caches, EasyCLI HTTP calls, writing `registry.json` |
| **Verification & Integration** | Unit Gate, Final Gate, Detached Gate Checkout, Verdict, Flags, Baseline, Credit Stripping, Verification Request, Ship | Diff scanning (`lib/scan.mjs`), baseline comparison and check-plan validation helpers (their modules also perform I/O) | Clean checkouts, process-group spawning (`lib/gate.mjs`, `lib/gaterun.mjs`), git merges (`lib/integrate.mjs`) |
| **Admission & Safety** | Controller Generation Fence, Lease, Admission Hold, Cooperative Resource Budget, Advisory Peer, Salvage | Pressure/storage/budget judgment helpers (currently mixed with I/O in `lib/pressure.mjs`, `lib/probe.mjs`, `lib/config.mjs`) | Host probes, file locks (`lib/lock.mjs`), atomic writes (`lib/store.mjs`), cleanup/salvage |

Do not blur these boundaries—for example, never put `t3` CLI parsing inside routing or ledger reducers, and never let tests bypass controller fences or privacy rules.

## Pragmatic SOLID guidance

Apply SOLID principles directly with plain ESM functions and small data objects—do not introduce classes, DI containers, or speculative abstractions when a plain function suffices:

- **Single Responsibility:** Give each module one clear reason to change. Aim for small files (under ~200 lines) and small functions (under ~50 lines); split only when responsibilities genuinely diverge.
- **Open/Closed:** Prefer declarative data tables and registries (`playbook/routing.json`, `playbook/tools.json`, `UNIT_EVENTS` in `lib/domain/lifecycle/state.mjs`, `commands` in `lib/cli.mjs`) over sprawling `if/else` chains when adding new jobs, commands, or events.
- **Liskov Substitution:** Keep injected adapter contracts (`exec`, `git`, `t3`, `fetch`, `readMachine`, `readStorage`) uniform between production implementations and test doubles, including error behavior.
- **Interface Segregation:** Pass narrow inputs or capability objects (`{ exists, readFile }`, `{ now, running }`) to pure functions instead of broad context objects.
- **Dependency Inversion:** Pure domain modules depend on plain values and injected function ports, never directly importing concrete subprocess, filesystem, or network implementations. Keep I/O thin at the edges.

## Core coding rules

- Zero runtime and zero dev dependencies. Node built-ins only.
- Native ESM (`.mjs`), no TypeScript, no build step.
- Do not mutate inputs; return new objects.
- Handle errors explicitly and fail fast with a clear one-line message.
- Keep `lib/t3.mjs` as the sole module coupled to `t3` CLI flags and JSON output shapes.
- **No model, provider, or tool names in framework code or playbook docs.** Model and tool suggestions live only in the dated files `playbook/suggestions.json` and `playbook/tools.json`.
- Respect `test/playbook.test.mjs` invariants when touching playbooks or bootstrap docs:
  - `BOOTSTRAP.md <= 25` lines, `playbook/ORCHESTRATOR.md <= 150` lines, and templates under `playbook/templates/` `<= 40` lines.
  - The bootstrap stub in `README.md` and `BOOTSTRAP.md` must remain byte-identical (and remain the first untagged fenced code block in both files).
  - Every `orq <cmd>` referenced in `playbook/ORCHESTRATOR.md` must be a real command in `lib/cli.mjs`.
- Never weaken security, salvage, controller-fencing, or admission controls to simplify code or make tests pass.

## Commits

Use Conventional Commits: `feat|fix|refactor|docs|test|chore(scope): description`.

## Releasing

1. Make sure `npm test` and `sh scripts/check-privacy.sh` pass on `main`.
2. Move the `[Unreleased]` entries in `CHANGELOG.md` under a new `[X.Y.Z]` heading with the date.
3. Tag the release commit `vX.Y.Z` and push the tag. `orq update` moves kits to the highest `v*` tag.
4. In the next commit, update the commit SHA in the stub (and the version label in `BOOTSTRAP.md` and `README.md`) to the full SHA of the tagged commit. The stub in `BOOTSTRAP.md` and `README.md` must stay byte-identical (`test/playbook.test.mjs` verifies this). The stub always points at the latest tagged commit, never at `main`.

### Upgrading a machine

After the kit on a machine moves to a new release (`orq update`, or a checkout of the tag), run `orq maint install` once. It rewrites the shim `~/.t3orq/bin/orq-maint` that every schedule runs (`tmp-churn`, `disk-clean`, `prune`, and the watchdog tick) to point at the current kit, and replaces the schedules in place. No cron or launchd entry is edited by hand. Per-machine cleanup scripts that ran `orq worktree prune --force` or removed `node_modules` from gate checkouts are no longer needed: `orq maint install` lists any such cron line it finds in a `note:` line, to remove by hand.

## Welcome

Bug reports with a reproduction, fixes with a failing test, documentation corrections, and portability fixes for other platforms are welcome. Please open an issue before starting large architectural changes.

## Privacy

Keep the owner's private setup out of source, tests, fixtures, docs, commits,
branch names, issues, pull requests and comments. Do not include machine names,
home or worktree paths, private network details, service ports or hostnames,
thread and task IDs, personal email or provider accounts, quota or credit data,
device identifiers, Wi-Fi names, or secrets.

Use RFC 5737 addresses such as `192.0.2.10`, example domains, `printer-1`,
`<serial>`, and `$HOME/...`. Keep hardware findings and redact the identifying
details. Run `sh scripts/check-privacy.sh` before submitting changes.
