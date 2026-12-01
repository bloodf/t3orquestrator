# Resource safety and project restart

These controls apply to every project type. They do not resume stopped products, qualify a deployment, or promise that resource exhaustion is impossible.

ORQ coordinates projects through T3's supported task, thread and worktree interfaces. T3 owns provider execution. ORQ does not replace that execution system, fork the T3 harness, launch private T3 backends, or proxy account credentials. Project validation uses the existing ORQ check runner and the project's configured commands.

Resource reservations and concurrency limits are cooperative admission controls. Where T3 does not expose a requested execution or cleanup capability, report that limit and retain uncertain ownership. Do not invent kernel receipts or another executor to satisfy it.

## Preserve source before reclaiming storage

Unattended worktree cleanup does not force removal of dirty work. Explicit salvage refuses files it cannot recover exactly, staged changes, unresolved indexes and ignored content. Ignore rules do not prove that a file is disposable. Recovery patches do not expire automatically.

Gate checkout allocation records an immutable identity and commit before creating scratch. The durable lifecycle records allocation, active readers, retention, disposal intent and completed disposal. Readers release their own tokens. The normal project-command runner records normal foreground exit only after its stdio closes. Cleanup requires that observation for every step and retry, unchanged HEAD, released readers, and a clean Git status including ignored and untracked content. Only exact shared symlinks created by the invocation may be unlinked. Git removal is non-force and registration must disappear. Dirty files, private installs, thrown errors, timeouts and unknown completion retain scratch and block another allocation at that path. Project commands must finish their children and explicitly clean disposable outputs; ORQ does not infer that an ignored path is disposable.

This is a cooperating foreground-command contract, not kernel proof of escaped-descendant termination or a hostile same-user sandbox. An optional host verifier must still answer its exact identity challenge. Disposal intent is durable before removal. A crash before completed disposal retains ownership for reconciliation. A new process can reuse a path only when its matching durable terminal disposal record exists, the directory is absent and Git registration is gone. Controller-memory ownership blocks active record resets within the invocation. Unknown legacy scratch remains preserved. The Git allocation helper refuses collisions without removing an existing destination. Direct `gate-run` requires its reserved project, unit, head and process lease; it cannot allocate new work independently.

Generated installs, builds and test data therefore need explicit ownership and verified dead readers before a separate cleanup action can remove them. Do not force prune retained worktrees to obtain space. Package stores and build outputs are separate storage classes. pnpm still installs from its store; compatible gate dependency clones remain private. A failed clone removes its own partial destination.

For a bounded read-only inventory, use `orq storage usage <absolute owned roots...> --json`. Supply only quiescent paths whose ownership you know. It does not discover projects or follow symlink entries; paths with symlink ancestors are refused. Entry/time limits produce an explicit incomplete result and exit 4. Hardlinked content is counted once across the supplied roots. Allocated bytes are an upper bound because shared CoW extents cannot be deduplicated; actual reclaim remains unknown. This diagnostic is not an atomic snapshot, admission proof or deletion authorization.

## Hold new allocation when capacity is unknown

Required storage readings fail closed. Storage and pressure holds stop new unit and final gates. Existing gates can drain. Hysteresis releases strictly above its stated boundary. One machine lock serializes low-disk maintenance starts. `$T3ORQ_HOME/maintenance.hold` (default `~/.t3orq/maintenance.hold`) blocks new low-disk cleanup launches, schedule installation and both cleanup scripts. The marker is never removed automatically. It does not terminate maintenance already running. Docker pruning is off unless `MAINT_DOCKER=1` is explicitly supplied.

Machine `resourceBudget` is opt-in and does not raise existing caps. It accepts `enabled`, optional `requireEnforcement`, a `capacity` pool with positive integer `cpu`, `ramBytes` and `pids`, and `profiles` for `worker`, `review`, `decision` and `gate`. Each qualified profile needs an evidence reference, compute requirements and absolute storage destinations with reserved `bytes` and `inodes`.

Qualification is a claim backed by operator evidence, not a boolean that proves a benchmark occurred. Do not mark profiles qualified before their measurements and capability checks pass.

Claims are durable in `resource-claims.json` under the ORQ machine home. Allocation checks and writes occur under the machine lock. Claims account for future storage growth per volume. Attributed current materialization may retire only the matching outstanding promise. Filesystem free-space changes do not establish attribution. Unknown capacity and missing profiles return `RESOURCE_BUDGET_PENDING`; insufficient capacity returns `RESOURCE_BUDGET_REFUSED`.

The native Linux accounting adapter requires a complete unified cgroup v2 ancestor view and readable OS task limits. Missing, malformed or hidden limits refuse admission. Other platforms have no native PID adapter and remain pending unless a trusted capacity adapter is supplied. These measurements describe the controller host, not an independently placed T3 target. Native storage capacity deducts one eighth of total volume bytes and inodes as recovery headroom before promising growth. Injected capacity adapters must return usable capacity after recovery headroom. `requireEnforcement: true` refuses all current T3 launch paths before reserving a claim because no per-job placement, descendant scope and verified drain contract is available. Current claims are cooperative accounting, not cgroup, memory, PID or I/O enforcement. Automatic T3 worktree sampling and portable OS enforcement remain unqualified. Do not enable product work on the strength of these unit tests alone.

An ambiguous launch keeps its resource claim and its default concurrency slot, even when resource budgets are disabled. A durable pending intent is written before starting workers, reviews, decisions or feedback. It does not expire. A persisted matching successor retires it after success. Only local proof that the external call was never entered permits automatic cancellation. A lost response or an arbitrary nonzero exit is not that proof. Reconcile the actual host outcome before retrying; decisions do not silently retry an uncertain start under another number.

Feedback, review and decision intents remain reserved until their operation record is durable. A known host thread ID is recorded in the intent before writing its successor lease. If recording fails or the controller crashes, preserve that identity and reconcile the existing operation; do not create another reviewer or resend feedback. Unacknowledged intents currently remain held for explicit reconciliation. A review identity is rechecked under the controller lock before its external start.

Confirmed claims do not expire automatically. Removing a launched lease requires a matching terminal thread observation whose timestamp is at least the start of its current run. Feedback persists that run clock in the lease. Missing or stale telemetry retains ownership, including during the same poll that observes the missing thread. A dropped thread retains an abandoned lease while it may still run. Archiving refuses active decisions and preserves unknown thread leases.

## Stop dispatch before draining processes

`orq stop --json` writes a persistent stopped controller generation before reporting outstanding leases and claims. It fences cooperative launch, gate, feedback, integration, publication, base-sync, watchdog and inbox boundaries. Commands require the actual T3 caller identity when a controller record exists; reading the configured owner does not grant its authority. It does not cancel T3 threads, kill processes, erase files, or certify a completed drain. Its response explicitly says `terminationVerified: false`.

Publication holds the project lock through network commands and merge confirmation. Stop or takeover waits for that admitted publication to drain and can time out. A failed stop is not evidence of a stopped project; retry after the holder finishes. Base-sync fetches are followed by a fresh captured-generation fence before integration mutation and its ledger event.

Confirm host thread and process termination separately before releasing uncertain claims or deleting owned output. A repeated stop preserves the generation and source. Resume or ownership takeover must be explicit through `orq sync` flags. Never resume product work merely because a tooling suite passes.

Controller authority is local to a shared checkout. Separate copies on different machines are not a distributed consensus system. `sync` refuses a controller recorded on another host even with `--controller-from` and `--resume-controller`. Those flags cannot prove that the source host released authority or drained its jobs. Keep cross-host controller transfer disabled until an external authority can acknowledge exclusive ownership. Do not edit controller records to bypass this refusal. Duplicate local watchdog aliases refuse action. An uncertain watchdog start retains its durable intent and blocks replacement until its outcome is reconciled. Cross-host send-then-drop is not a supported transfer protocol. Leave work queued when exclusive ownership cannot be proved.

## Keep validation useful and bounded

Workers run focused evidence. Unit gates independently check immutable committed bytes. Full checks qualify an integration candidate. A passing diagnostic rerun does not prove flakiness, and an older failure does not authorize removing required coverage.

Output tails, attempt logs and baseline comparisons have byte limits. Baseline parsing also bounds line length, distinct diagnostics and reading time. Incomplete comparisons cannot excuse a failure. Reporting has a collector-observed deadline, and incomplete failure evidence is retained within its budget.

Project JSON may opt in to `checks.reuse` descriptors. Each descriptor names an `id`, `scope` of `unit` or `full`, the exact configured `command`, absolute `toolchain` paths, and `inputs` starting with `"."`. Additional required relative inputs may name installs or generated files. The declarations `complete: true`, `deterministic: true`, `readOnly: true` and `relocatable: true` are required. They assert that the command has no network, clock, undeclared mutable external input, required downstream output, or absolute-checkout-path dependence. Arbitrary shell commands cannot be proven to satisfy this contract automatically. Leave them uncached.

Reuse fingerprints the complete checkout including ignored and untracked files, exact commit and tree, runtime and declared toolchain bytes, effective environment digest, Git configuration and gate configuration. Symlinks, missing inputs, deleted tracked files and snapshot limits disable reuse. Failed, timed-out or incomplete checks cannot publish a reusable PASS. Only independently executed checks populate controller-memory receipts; worker evidence still executes. Persistent receipt files never authorize reuse because evidence processes under the same user could forge them. Reuse is limited to the lifetime of one controller-owned reuse object. A fresh gate invocation executes its mandatory command. Cross-invocation reuse needs an authority inaccessible to evidence processes and remains unavailable. Unit and full scopes remain distinct. No environment values are persisted in receipts. The CLI configuration allowlist does not expose this option; configure project JSON explicitly.

This conservatively reuses one proven-equivalent command. It does not deduplicate overlapping coverage or infer equivalence between similar shell commands. Ecosystem-specific validation profiles still need qualification. Never reuse an old whole-head verdict for a changed candidate.

## Conditions before product restart

Keep products stopped until all applicable conditions have evidence:

1. Independent source review and the complete offline framework suite pass for the exact tooling commit.
2. Recovery tests preserve large untracked source, staged content, unpublished commits and dirty worktrees.
3. A controlled host pilot measures cold and warm installs, builds, tests and cleanup. It accounts for actual allocated bytes and inodes without double-counting hard links or copy-on-write extents.
4. Host resource telemetry and the selected supported T3 execution settings are qualified. Claims prevent overgrant and leave recovery headroom. Profiles requiring unavailable enforcement stay blocked; cooperative accounting must not be described as OS enforcement.
5. Stop, controller crash, reporting failure and interrupted install drills leave no unaccounted process or disposable path.
6. Any cross-host workflow has acknowledged exclusive ownership. One controller integrates and publishes.
7. Each product's package manager, runtime, required checks and deployment boundaries have an explicit profile. No product work or deployment restarts implicitly.
