# Architecture

`t3orquestrator` is a zero-dependency Node.js (`>= 22`, native ESM) control plane and playbook kit layered on top of T3 Code. It separates **judgment and planning** (performed by an orchestrating agent following markdown playbooks) from **deterministic orchestration mechanics** (enforced by the `orq` CLI).

## System overview

```mermaid
flowchart LR
  User["User / Supervisor"] --> Orch["Orchestrator Thread (Playbook)"]
  Orch -->|"plan.json, orders/, orq commands"| CLI["orq CLI (bin/orq.mjs -> lib/cli.mjs)"]
  CLI --> Core["Domain policies (planning, lifecycle, scheduling, routing)"]
  CLI --> Shell["Imperative Shell & Adapters (effects, gaterun, t3, git, store)"]
  Shell -->|"t3 thread start/send/show/list"| T3["T3 Code Host & Workers"]
  Shell -->|"clean checkout + checks"| Gate["Detached Gate Runner"]
  Shell -->|"atomic JSON / append-only JSONL"| State[".orq/ & ~/.t3orq/ State"]
  T3 -->|"commits on orq/* branches"| Git["Git Repository & Worktrees"]
  Gate -->|"verdicts & logs"| State
  Shell -->|"strip credit + merge"| Git
```

### Two-half responsibility split

| Layer | Location | Owns | Does not own |
|---|---|---|---|
| **Agent & Playbooks** | `playbook/ORCHESTRATOR.md`, `playbook/AGENT.md`, `playbook/SUPERVISOR.md`, `playbook/templates/` | Goal decomposition, work-order authoring, ambiguity resolution, judgment on escalated failures, PR/review decisions | Thread counting, model routing math, lease accounting, gate execution, direct product-code edits |
| **Deterministic CLI (`orq`)** | `bin/orq.mjs`, `lib/cli.mjs`, `lib/commands/`, `lib/*.mjs`, `maint/` | Plan validation, append-only ledger folding, model routing, cooperative admission, T3 thread lifecycle, clean-checkout gating, commit integration, safe cleanup | Product design decisions, rewriting work orders, judging ambiguous failures |

## Architectural style: functional core, imperative shell

`t3orquestrator` has zero runtime dependencies, zero dev dependencies, and no build step. Every source file is plain JavaScript ESM (`.mjs`).

1. **Entry and CLI dispatch (`bin/orq.mjs`, `lib/cli.mjs`, `lib/commands/*.mjs`).**
   `bin/orq.mjs` invokes `run(argv, ctx)` in `lib/cli.mjs`. `lib/cli.mjs` registers all subcommands in a plain `commands` map and supplies default I/O ports via `withDefaults(ctx)` (`now`, `stdin`, `deps.exec`, `deps.which`, `deps.homedir`, `deps.readMachine`). Command handlers parse flags, load state, call pure domain functions, and delegate side effects to adapters.
2. **Pure domain core.**
   Planning validation and dependency/overlap rules live in `lib/domain/planning/validation.mjs` and `lib/domain/planning/graph.mjs`. Lifecycle transitions live in `lib/domain/lifecycle/state.mjs`. These modules consume data and return decisions without filesystem or subprocess operations.
   Scheduling (`lib/tick.mjs`) and routing (`lib/route.mjs`) also compute decisions from supplied observations. Existing flat modules such as `lib/claims.mjs`, `lib/config.mjs`, `lib/probe.mjs`, `lib/pressure.mjs`, and `lib/gating-cap.mjs` still combine pure helpers with I/O; they are not fully separated domain modules.
3. **Imperative shell and infrastructure adapters.**
   Subprocess execution, file locking, atomic persistence, detached gates, and cleanup accept injected dependencies where available:
   - Effect execution and reconciliation: `lib/effects.mjs`, `lib/launch.mjs`, `lib/reconcile.mjs`, `lib/wait-threads.mjs`, `lib/refill.mjs`.
   - Host/tool adapters: `lib/t3.mjs`, `lib/t3-log.mjs`, `lib/git.mjs`, `lib/integrate.mjs`, `lib/strip-credit.mjs`, `lib/ship.mjs`, `lib/easycli.mjs`.
   - Persistence and concurrency control: `lib/infrastructure/ledger.mjs`, `lib/store.mjs`, `lib/lock.mjs`, `lib/paths.mjs`, `lib/controller.mjs`, `lib/leases.mjs`, `lib/archive.mjs`, `lib/archive-move.mjs`.
   - Detached verification and resource/cleanup subsystems: `lib/gate.mjs`, `lib/gaterun.mjs`, `lib/gate-checkout.mjs`, `lib/artifacts.mjs`, `lib/admission.mjs`, `lib/resource-budget.mjs`, `lib/resource-host.mjs`, `lib/share.mjs`, `lib/dep-store.mjs`, `lib/cleanup.mjs`, `lib/salvage.mjs`, `lib/maint.mjs`.

### Evolving domain/infrastructure boundaries

Planning rules live in `lib/domain/planning/graph.mjs` and `validation.mjs`. They consume work-order observations prepared by `lib/infrastructure/planning/order-files.mjs`; the adapter resolves symlinks and checks containment before reading a file. `lib/plan.mjs` preserves the public validation API and supplies the claims validator.

Unit transitions live in `lib/domain/lifecycle/state.mjs`, with no module dependencies. `lib/infrastructure/ledger.mjs` handles locked persistence and archive fencing. `lib/ledger.mjs` preserves the public API; scheduling and authorship helpers import lifecycle rules directly.

These are enforced boundaries, covered by `test/planning-boundary.test.mjs` and `test/lifecycle-domain.test.mjs`. Other contexts still use the existing flat modules, some combining pure helpers with I/O. This is an incremental migration, not a claim that every module has been separated. Keep the compatibility facades until callers can migrate without changing stored events or command behavior.

## Bounded contexts (DDD) and ubiquitous language

`t3orquestrator` is organized around five domain contexts. Contributors should reuse these exact terms in code, tests, events, and docs.

### 1. Planning

- **Ubiquitous language:** *Plan*, *Unit*, *Work Order*, *Dependency DAG*, *Paths*, *Forbidden Fence*, *Claims*, *Plan Shape*, *Replaced-Plan Guard*.
- **Key modules:** `lib/domain/planning/graph.mjs`, `lib/domain/planning/validation.mjs`, `lib/infrastructure/planning/order-files.mjs`, `lib/plan.mjs`, `lib/plan-shape.mjs`, `lib/plan-guard.mjs`, `lib/claims.mjs`, `lib/evidence-check.mjs`, `lib/commands/plan.mjs`.
- **Core invariants:**
  - Every unit has a valid slug ID (`verification-*` is rejected by plan validation; `integration` is reserved by `orq wait`), a known `job` class from `playbook/routing.json`, non-empty `paths`, an `evidence` command, and a work-order file (`<= 40` lines) whose real path stays inside `.orq/`.
  - Dependencies form an acyclic DAG; parallel units (with no ancestry relationship and not already integrated/dropped) must have disjoint `paths`.
  - `paths` communicates intended scope (`outside-paths` is a review flag, except for dependency manifests/lockfiles which fail the gate); `forbidden` is the hard gate fence.
  - `lib/plan-guard.mjs` prevents overwriting an unarchived running plan with a new request that drops units known to the ledger.

### 2. Execution and scheduling

- **Ubiquitous language:** *Ledger*, *Unit State*, *Attempt*, *Launch*, *Nudge/Feedback*, *Tick*, *Action/Effect*, *Start Reservation*, *Pump*.
- **Key modules:** `lib/domain/lifecycle/state.mjs`, `lib/infrastructure/ledger.mjs`, `lib/ledger.mjs`, `lib/tick.mjs`, `lib/tick-gates.mjs`, `lib/tick-util.mjs`, `lib/effects.mjs`, `lib/launch.mjs`, `lib/reconcile.mjs`, `lib/wait-threads.mjs`, `lib/refill.mjs`, `lib/commands/wait.mjs`, `lib/commands/pump.mjs`, `lib/commands/start.mjs`.
- **Core invariants:**
  - `.orq/ledger.jsonl` is an append-only event log; all plan and unit state is derived deterministically by folding events (`queued -> running <-> blocked -> gating -> passed -> integrated`, plus `failed` and `dropped`).
  - `tick()` is a pure function: given the current plan, derived state, thread observations, gate verdicts, registry, leases, and clock, it computes new ledger events and declarative side-effect actions.
  - `effects.mjs` executes those actions under controller fences and re-checks preconditions when committing results.
  - Before invoking external thread creation or feedback, a durable pending start intent/reservation is persisted so ambiguous failures (`START_OUTCOME_UNCERTAIN`) block duplicate launches until reconciled (`orq start inspect|reconcile|release`).

### 3. Routing and capability registry

- **Ubiquitous language:** *Provider Instance*, *Model Key (`instance::model`)*, *Job Class*, *Tier (`1`–`4`)*, *Family*, *Earned Tier*, *Health Record*, *Headroom*, *Capability Slot*.
- **Key modules:** `lib/registry.mjs`, `lib/route.mjs`, `lib/tiers.mjs`, `lib/health.mjs`, `lib/policy.mjs`, `lib/usage.mjs`, `lib/usage-source.mjs`, `lib/quota.mjs`, `lib/limits.mjs`, `lib/authors.mjs`, `lib/detect.mjs`, `lib/providers.mjs`.
- **Core invariants:**
  - Core framework code contains no hardcoded model or provider names. Dated optional suggestions live only in `playbook/suggestions.json` and `playbook/tools.json`.
  - Routing selects the lowest capable tier (or strongest tier for `decide`), factoring in preferred instances, free-model earned tiers, account headroom bands, recent per-job gate pass rate (demoting sustained failures temporarily), active load, and least-recently-used tie-breaking.
  - Cross-family review (`job: "review"`) requires a model outside the authoring units' model families (`differentFamily: true`, `fallback: false`).
  - User-disabled instances (`off-user`) are respected across projects and never re-enabled by `orq sync`.

### 4. Verification and integration

- **Ubiquitous language:** *Unit Gate*, *Final Gate*, *Detached Gate Checkout*, *Verdict (`pass` | `fail` | `no-evidence`)*, *Gate Flags*, *Baseline*, *Integration Branch*, *Credit Stripping*, *Verification Request*, *Ship*.
- **Key modules:** `lib/gate.mjs`, `lib/gaterun.mjs`, `lib/gate-checkout.mjs`, `lib/gate-env.mjs`, `lib/gate-priority.mjs`, `lib/artifacts.mjs`, `lib/scan.mjs`, `lib/baseline.mjs`, `lib/check-plan.mjs`, `lib/verification.mjs`, `lib/integrate.mjs`, `lib/strip-credit.mjs`, `lib/ship.mjs`, `lib/proof.mjs`.
- **Core invariants:**
  - Gates judge only committed bytes between a unit's base and branch head in a fresh detached checkout, never uncommitted worktree edits.
  - Each gate step runs in its own detached POSIX process group and kills the group on exit or timeout so background services do not leak.
  - `lib/scan.mjs` raises diff flags (`skipped-test`, `placeholder`, `deleted-test`, `test-weakened`, `evidence-target-changed`). `lib/gate.mjs` adds `outside-paths` and `flaky`; `lib/baseline.mjs` adds `pre-existing-failures`. Gate verdict handling in `lib/tick-gates.mjs` and `lib/summary.mjs` handles `no-evidence`. Raw evidence remains available.
  - Before merging into `orq/<planId>/integration`, `lib/strip-credit.mjs` strips tool/model attribution trailers from new unit commits while keeping commit trees byte-identical.
  - Opt-in `checks.reuse` fingerprints the full checkout and toolchain in controller memory only; on-disk receipts never authorize skipping a required check.

### 5. Admission, authority, and machine safety

- **Ubiquitous language:** *Controller Generation Fence*, *Lease*, *Admission Hold*, *Cooperative Resource Budget*, *Advisory Peer*, *Salvage*, *Dependency Share/Store*, *Maintenance Schedule*.
- **Key modules:** `lib/controller.mjs`, `lib/lock.mjs`, `lib/leases.mjs`, `lib/probe.mjs`, `lib/admission.mjs`, `lib/pressure.mjs`, `lib/storage.mjs`, `lib/storage-usage.mjs`, `lib/protect.mjs`, `lib/peers.mjs`, `lib/resource-budget.mjs`, `lib/resource-host.mjs`, `lib/gating-cap.mjs`, `lib/share.mjs`, `lib/dep-store.mjs`, `lib/cleanup.mjs`, `lib/salvage.mjs`, `lib/sweep.mjs`, `lib/worktree-cleanup.mjs`, `lib/worktree-caches.mjs`, `lib/maint.mjs`.
- **Core invariants:**
  - Machine-wide concurrency (`leases/`, `gate-leases/`) and admission holds (`pressure`, `storage`, `protect`) throttle or pause new starts before saturating CPU, memory, disk bytes/inodes, or protected services.
  - Controller authority (`.orq/controller.json`) binds one host, thread ID, and monotonic generation under `.orq/lock`. `orq stop` increments the generation to fence future local side effects and returns `terminationVerified: false`.
  - Worktree cleanup operates only on `orq/*` branches recorded by this project's ledgers/reviews/asks, salvages uncommitted tracked and non-ignored changes to `.orq/salvage/` before removal, never deletes branches, and never forces removal of dirty work it cannot salvage.

## Persistence and external adapters

### Storage model (`lib/store.mjs`, `lib/lock.mjs`, `lib/paths.mjs`)

- **Machine state (`~/.t3orq/` or `$T3ORQ_HOME`):** `registry.json`, `config.json`, `tools.json`, `leases/`, `gate-leases/`, `peers/`, `resource-claims.json`, `lock`, and the default kit checkout `kit/`.
- **Project state (`.orq/`, excluded via `.git/info/exclude`):** `config.json`, `controller.json`, `plan.json`, `orders/`, `ledger.jsonl`, `units/<id>/`, `verifications/`, `integration/`, `gate/`, `preserved-gates/`, `deps/`, `salvage/`, `reviews.json`, `asks.json`, `summary.md`, `archive/`, and lock files (`lock`, `runner.lock`, `cleanup.lock`).
- **Crash resilience:** JSON files are written atomically (`writeJsonAtomic`: temporary file -> `fsync` -> `rename`). Append-only JSONL files repair torn trailing lines on read/append (`repairTail` in `lib/store.mjs`).

### T3 CLI adapter (`lib/t3.mjs`)

`lib/t3.mjs` is the only module that constructs `t3` CLI invocations and parses their JSON payloads (`thread start`, `thread send`, `thread show`, `thread list`). Strict field validators fail loudly on schema drift. Transient T3 SQLite session-token contention (`Failed to issue session token`) is retried with backoff before exiting with code `6` (`T3_BUSY_EXIT`).

## Explicit architectural boundaries

Understanding what `t3orquestrator` deliberately does **not** guarantee is essential for safe operation and contribution:

| Area | What `orq` provides | Explicit boundary / non-goal |
|---|---|---|
| **Execution isolation** | Separate git worktrees per worker and clean detached checkouts per gate | **Not a sandbox.** Workers run in T3's full-access mode and gates execute project code as your OS user with your environment and network. |
| **Resource control** | Cooperative leases, pressure/storage/protected-service holds, opt-in `resourceBudget` accounting | **Not OS enforcement.** `requireEnforcement: true` is refused because portable per-job cgroup/PID/memory enforcement is unavailable across T3 execution paths. |
| **Stopping work** | Durable controller generation fence blocking new dispatch/integration/shipping | **Not process termination proof.** `orq stop` reports `terminationVerified: false`; running T3 threads and child processes must be confirmed separately. |
| **Multi-host coordination** | Advisory peer health snapshots (`orq peers`, `balance:` notices) | **Not distributed consensus.** Controller authority is local per checkout; atomic cross-host unit transfer is unsupported. |
| **Provider integration** | Adapter over T3 CLI + in-thread MCP tools | **Not a T3 fork or credential proxy.** Does not read or forward provider secrets; limited to capabilities exposed by T3 (no token counts or reasoning-effort CLI flag). |

## Pragmatic SOLID and testability

The codebase applies SOLID principles using plain functions and narrow data contracts rather than class hierarchies or frameworks:

- **Single Responsibility:** Small focused modules (generally under ~200 lines) separate validation, state reduction, routing, gating, git operations, and T3 adaptation.
- **Open/Closed:** Job rules (`playbook/routing.json`), tool slot catalogs (`playbook/tools.json`), ledger event handlers (`UNIT_EVENTS` in `lib/domain/lifecycle/state.mjs`), and CLI subcommands (`commands` in `lib/cli.mjs`) extend via declarative tables.
- **Liskov Substitution:** Injected adapters (`exec`, `git`, `t3`, `fetch`, `readMachine`, `readStorage`) keep uniform contracts so offline test doubles behave identically to production adapters.
- **Interface Segregation:** Pure functions accept only the narrow fields or callbacks they need (for example `{ exists, readFile }` or `{ now, running }`), not global singletons.
- **Dependency Inversion:** Extracted planning and lifecycle rules consume data or injected validators; `lib/tick.mjs` and `lib/route.mjs` compute decisions from observations. `lib/plan.mjs` and `lib/ledger.mjs` are compatibility facades wiring domain rules to infrastructure. `lib/config.mjs` remains a mixed module with I/O dependencies.

`npm test` uses the offline preload (`node --test --import ./test/support/offline.mjs`), which blocks `globalThis.fetch`, host maintenance scripts, and system `lsof` calls unless explicitly injected or enabled in dedicated maintenance tests.

The offline preload is not a network sandbox. It replaces global fetch and selected host commands; tests must still use isolated paths and injected adapters for other I/O.
