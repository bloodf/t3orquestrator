# Resource safety and project restart

These controls apply to every project type. They do not resume stopped products, qualify a deployment, or promise that resource exhaustion is impossible.

## Preserve source before reclaiming storage

Unattended worktree cleanup does not force removal of dirty work. Explicit salvage refuses files it cannot recover exactly, staged changes, unresolved indexes and ignored content. Ignore rules do not prove that a file is disposable. Recovery patches do not expire automatically.

Gate checkout allocation records an immutable identity and commit before creating scratch. The durable lifecycle records allocation, active readers, retention, disposal intent and completed disposal. Readers must release their own tokens. Unknown, crashed or mismatched owners remain retained. A host-supplied scope verifier must answer an exact challenge binding the artifact identity, owner, commit, directory identity and closed readers before removal. A boolean cleanup flag or a dead controller PID is insufficient. Disposal intent is durable before removal; a crash leaves reconciliation work instead of silently freeing ownership. Writable disposal records do not authorize reallocation. The controller records every reserved slot in memory before external execution. Moving or deleting writable allocation records does not reset that active ownership. Only controller-memory authority from verified disposal permits another generation in the same invocation. A fresh controller requires reconciliation even if a file claims disposal finished. The Git allocation helper refuses collisions and never force-removes an existing destination.

Legacy gate execution supplies no qualified full-process-scope drain verifier. Its scratch is retained and a second allocation on that gate path is blocked pending reconciliation. The Linux native gate runner below supplies verified scope evidence for its own commands. Neither path creates unlimited sibling builds. Abandoned scratch without a complete ownership record stays preserved. Direct `gate-run` requires its reserved project, unit, head and process lease; it cannot allocate new work independently.

Generated installs, builds and test data therefore need explicit ownership and verified dead readers before a separate cleanup action can remove them. Do not force prune retained worktrees to obtain space. Package stores and build outputs are separate storage classes. pnpm still installs from its store; compatible gate dependency clones remain private. A failed clone removes its own partial destination.

For a bounded read-only inventory, use `orq storage usage <absolute owned roots...> --json`. Supply only quiescent paths whose ownership you know. It does not discover projects or follow symlink entries; paths with symlink ancestors are refused. Entry/time limits produce an explicit incomplete result and exit 4. Hardlinked content is counted once across the supplied roots. Allocated bytes are an upper bound because shared CoW extents cannot be deduplicated; actual reclaim remains unknown. This diagnostic is not an atomic snapshot, admission proof or deletion authorization.

## Hold new allocation when capacity is unknown

Required storage readings fail closed. Storage and pressure holds stop new unit and final gates. Existing gates can drain. Hysteresis releases strictly above its stated boundary. One machine lock serializes low-disk maintenance starts. Docker pruning is off unless `MAINT_DOCKER=1` is explicitly supplied.

Machine `resourceBudget` is opt-in and does not raise existing caps. It accepts `enabled`, optional `requireEnforcement`, a `capacity` pool with positive integer `cpu`, `ramBytes` and `pids`, and `profiles` for `worker`, `review`, `decision` and `gate`. Each qualified profile needs an evidence reference, compute requirements and absolute storage destinations with reserved `bytes` and `inodes`.

Qualification is a claim backed by operator evidence, not a boolean that proves a benchmark occurred. Do not mark profiles qualified before their measurements and capability checks pass.

Claims are durable in `resource-claims.json` under the ORQ machine home. Allocation checks and writes occur under the machine lock. Claims account for future storage growth per volume. Attributed current materialization may retire only the matching outstanding promise. Filesystem free-space changes do not establish attribution. Unknown capacity and missing profiles return `RESOURCE_BUDGET_PENDING`; insufficient capacity returns `RESOURCE_BUDGET_REFUSED`.

The native Linux accounting adapter requires a complete unified cgroup v2 ancestor view and readable OS task limits. Missing, malformed or hidden limits refuse admission. Other platforms have no native PID adapter and remain pending unless a trusted capacity adapter is supplied. These measurements describe the controller host, not an independently placed T3 target. Native storage capacity deducts one eighth of total volume bytes and inodes as recovery headroom before promising growth. Injected capacity adapters must return usable capacity after recovery headroom. Claims remain cooperative storage accounting, without filesystem or I/O quotas. Automatic T3 worktree sampling and portable OS enforcement remain unqualified. Do not enable product work on the strength of unit tests alone.

### Linux gate execution and drain

With machine `resourceBudget.enabled: true`, `requireEnforcement: true` and a qualified `gate` profile, Linux gates use a new systemd user scope for each setup, evidence or independent check command. The admitted lease freezes CPU, RAM and PID limits. Before sending payload bytes, the parent verifies the scope invocation, helper membership and actual cgroup-v2 `cpu.max`, `memory.max`, `memory.swap.max` and `pids.max` values. Swap is disabled. Missing systemd, unsupported hosts or mismatched limits fail closed. This does not enable products or qualify a profile automatically.

The parent kills the complete scope on exit, timeout or cancellation, including descendants that create new sessions. A verified systemd-owned runtime deadline with scope-wide SIGKILL also bounds execution if the controller dies. It includes startup and drain allowances. The admitted gate lease records the unit, invocation and cgroup identity before payload release. The parent requires `populated 0` from the pinned cgroup identity, or kernel removal of that exact pinned cgroup-v2 directory. The latter uses its procfs descriptor's deleted-dentry link because kernfs may retain `nlink=2` after removal. Pathname absence and leader exit alone never prove drain. Uncertain drain blocks retries, checkout disposal and capacity release. An abruptly killed gate controller retains its lease for host reconciliation; elapsed time does not release it. SIGINT and SIGTERM request awaited scope cleanup.

Only in-memory evidence from the actual native command executions can answer the artifact disposal challenge. Dependency cloning and check reuse are disabled on this path so they cannot bypass its command ownership. This contains cooperative workloads, not malicious same-UID code that can ask systemd to move elsewhere. Disk growth still requires qualified reservations and ownership controls; this is not a filesystem quota.

T3 workers, reviews and decisions remain pending when enforcement is required. The installed T3 backend has shared agent resource slices, but its public launch/interrupt API lacks a per-thread limit and trusted drain receipt. Wrapping the `t3` client would contain the client rather than the backend provider. Provider executable overrides also do not establish complete thread ownership for shared servers and MCP work. No silent fallback to cooperative admission is permitted for these jobs.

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
4. Required host resource telemetry and enforcement are available and qualified. Claims prevent overgrant and leave recovery headroom.
5. Stop, controller crash, reporting failure and interrupted install drills leave no unaccounted process or disposable path.
6. Any cross-host workflow has acknowledged exclusive ownership. One controller integrates and publishes.
7. Each product's package manager, runtime, required checks and deployment boundaries have an explicit profile. No product work or deployment restarts implicitly.
