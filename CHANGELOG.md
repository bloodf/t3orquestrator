# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- Source installer (`node scripts/install.mjs` or `npm run orq:install`) with an exact-commit local kit, user-local launcher, repeat-install preservation, offline functional tests, and installation documentation.
- Contributor guides describing domain vocabulary, TDD and dependency boundaries, with updated README and onboarding instructions.

### Changed

- Planning validation and lifecycle event transitions now live in domain modules. Filesystem work-order inspection and ledger persistence live in infrastructure adapters; existing exports, symlink containment, event formats and locking contracts are preserved.
- CI uses `npm test` so the same offline preload protects local and hosted test runs. The lock takeover test uses explicit synchronization instead of a timing race.

### Fixed

- A passing gate whose setup installed dependencies no longer keeps its whole checkout. Disposal refused any ignored content, so every gate with `checks.setup` (an `npm ci`, a store or clone restore) left its checkout and `node_modules` under `.orq/gate/`, blocked the next gate of that unit until reconcile moved it to `.orq/preserved-gates/`, where it stayed for good. When ignored `node_modules`, `.pnpm-store`, `.next`, `.nuxt`, `.svelte-kit`, `.turbo`, `.vite` or `.parcel-cache` directories are the only content beyond the commit, they are removed and the checkout goes. Any dirty, untracked or other ignored path still retains the checkout with its install.

## [0.26.0] - 2026-12-04

### Added

- Install once, hard-linked, for npm projects: when `checks.setup` is nothing but npm installs (`npm ci`, `npm install`, `npm --prefix <dir> ci`, `cd <dir>`, joined by `&&`), the first gate for a set of install inputs publishes its `node_modules` into the project's install store `.orq/deps/<key>/` as hard links, and every later gate with the same key, and every worker worktree on such a commit whose unit cannot change dependencies, gets hard links to those files instead of a full install. The key hashes the `package.json`, `package-lock.json`, `npm-shrinkwrap.json` and `.npmrc` files, the setup command, `NODE_ENV`, `npm_config_*` variables, the user and global npmrc, node and npm versions, platform and arch; a lockfile listing a dependency with an install script (other than known own-directory builds such as esbuild) is never stored. A gate publishes only after its checks pass. Stored files are read-only, so a step that rewrites one in place fails instead of corrupting the store, and an entry found writable again is dropped; as root the store is never used. Note: a gate that links from the store runs its checks on read-only `node_modules` files; a project whose checks write there sets `orq config set depCache false` (new project key). On a hit the install directories' own lifecycle scripts (`postinstall: nuxt prepare` and the like) run again on their own, and when they fail the gate installs in full and the entry is dropped. `orq maint prune` removes an entry past the newest 4 that no checkout links. `depCache false` (machine or project) turns it off. On a sample Nuxt project (740 packages, 24k files, 361 MB of `node_modules`), five gate checkouts took 1.79 GiB as full installs and 0.36 GiB with the store, 80% less; each further checkout costs only its directory entries (`scripts/bench-dep-store.mjs` measures it on any install).
- Machine config `gatingCap`: when the units of every project on the machine waiting in `gating` with their author worktree still on disk reach it, no new author starts until gates drain; feedback, gates and integration go on. Unset, it is one per 4 GiB free on the project's filesystem, at least 4.

### Changed

- A review covers the units it reviews, not the whole plan. `orq review start` reviews the integrated units no running or completed review covers yet, routes each review only around the families of those units' authors, and when no model is outside all of them splits the units into batches (same author families together) that each have a reviewer, starting one review per batch with its units named in the order. A unit no model can review is named in `none blocked=family units=<ids> …`, and `review start` exits 4 when any batch did not start. A review recorded before this version covers the units integrated up to its head. `orq route --job review` and a plan unit of job `review` (around its dependencies) follow the same scope. A review is still never on an author's family.

## [0.25.2] - 2026-12-04

### Added

- `orq maint prune`: for every orq project on the machine (registered or named by a lease, never a hand-written list) it runs the `orq worktree prune --force` cleanup and drops `node_modules` and framework caches (`.next`, `.nuxt`, `.turbo`, `.svelte-kit`, `.vite`, `.parcel-cache`, `.pnpm-store`) from gate checkouts idle 30 minutes and preserved gates idle 120 minutes, and the git-ignored ones from worker worktrees whose unit still waits (gating or queued) once T3 shows its threads stopped and nothing changed in it for 30 minutes; the worktree itself stays for the gate, and the next turn sent to that thread starts with the install line (`.orq/cache-pruned.json`). A checkout a process works in or holds a file of, one whose gate may run, or one `.orq/config.json` or an unfinished verification names (as a whole string or a path segment), is left alone; only directories git ignores go; source, receipts and logs stay. `orq maint install` schedules it every 30 minutes.

### Changed

- Finished worktrees go per unit, coordinator or not: the cleanup sweep now runs in every poll, the one `orq pump` runs from the watchdog included, not only inside `orq wait`. While a disk is under its free-space limit the sweep runs every minute and, at most every 5 minutes, gate and worker worktree caches are pruned with shorter idle times, within the same time budget as the sweep.
- `orq maint install` installs every schedule the kit needs (tmp-churn, disk-clean, prune and the watchdog tick) and runs each through one shim, `~/.t3orq/bin/orq-maint`, which names the current kit and node. After a kit upgrade, running `orq maint install` again is the whole schedule upgrade; `orq watchdog install` uses the same shim. The entries now pass `T3CODE_HOME`.
- An empty T3 thread list while the ledger records launches is treated as unknown by `orq worktree prune --force`, `orq plan archive` and `orq maint prune`, so a job that reaches the wrong T3 server never forces a removal. Cron lines of the per-machine stopgaps `wt-prune.sh` and `gate-nm-prune.sh` are listed for removal.

### Fixed

- `orq start release` no longer refuses because an earlier attempt of the same unit is still updating its thread. A thread the ledger already records as a launch (of this unit or any other) can never be the unrecorded start being released, so it no longer blocks.
- The baseline scan no longer spends quadratic time on long lines that match no pattern. Two patterns still retried every position of a line up to the 8 KiB line limit: the tsc failure line (a first token full of `:1:1` or `(1,1)` locations with no `error TS` after it) and jest's `Tests: ... failed` count (a long run of digits). A 4 MiB log of such lines took tens of seconds; it now scans in milliseconds, with the same failures and counts read. (#18)

## [0.25.1] - 2026-12-04

### Fixed

- The `backlog` refill no longer imports every open issue. `labels` is now required: `orq config set backlog` refuses a backlog without them (`backlog needs labels: ...`), and a config saved earlier without labels still loads but adds no units, with a note. Epics and work no worker can do are never promoted: issues with sub-issues or the issue type `Epic`, titles starting with an epic marker (`[Epic]`, `Epic:`, `Tracking:`, ...; a plain "Tracking pixel" or "Fix owner check" is still work), and labels naming `epic`, `tracking`, `meta`, `umbrella`, `needs-owner`, `owner`, `blocked`, `on-hold`, `question`, `discussion` (plural or any case, plus the new `backlog.exclude` words). The backlog's own vetting labels are never read as excluding, and `orq config set backlog` refuses a vetting label that names one of those words. A project without `checks.unit` gets no backlog units: `checks.full` is no longer used as their evidence.
- The backlog no longer needs gh 2.48 or later: it reads issues with `gh api --paginate --jq '.[]'` (one JSON object per line) instead of `--slurp`, which older gh refused with `unknown flag: --slurp`.
- `orq start release` no longer refuses because of any later thread on the same instance and model. `t3 thread list` has no branch, so every thread looked branchless and a busy project could never release an old reservation. A branchless candidate is now read with `t3 thread show`: only a thread on this unit's own launch branch, with this unit's title, or with nothing that names another unit still blocks.
- A launch whose T3 thread was created but whose provider never ran no longer counts as an author, so it no longer keeps a review off its model's family (`no usable model outside the author families`). When `orq wait` sees a launched thread stop with T3 showing no worktree, no reply, no more runs than orders sent and no started run, and its branch holds nothing, it records `launch-never-ran` with that evidence; the key leaves the unit's authors unless another launch with it ran. New `orq unit reconcile-authors [<unit>]` checks the launches already in a ledger the same way and appends the event where the proof holds; it never edits existing events and changes nothing for a thread T3 cannot show.

## [0.25.0] - 2026-12-04

### Fixed

- Gate and verify runs no longer write temp files to `/tmp`, whose inodes a tmpfs runs out of: every step gets `TMPDIR`, `TMP`, `TEMP` and `ORQ_TMP` set to `.orq/tmp/<unit>-<attempt>` in the project, removed when the gate ends, pass or fail. Worker orders carry their own `.orq/tmp/<unit>-a<attempt>` (`$ORQ_TMP`) with the `export` line to use it. A unit's temp dirs go when it integrates or, once no lease names it and its threads stopped, is dropped; a dir a killed gate left goes after a day. These variables are left out of check-reuse receipts; that changes every receipt's environment digest once, so checks that were reused run once more after the upgrade.
- `maint/disk-clean.sh` guards the temp roots more: an entry is idle for 180 minutes by default (was 360; `/var/tmp` keeps 360, `VAR_TMP_AGE`), everything inside included; on macOS an `lsof` that lists no open files deletes nothing, as a failed Linux census already did; an entry holding a socket, FIFO or device at any depth stays, as do session and runtime dirs by name (T3's `effect-proxy-*` spawn proxy, `t3*`, `tsx-*`, `claude-*`, compile caches, `vscode-*`, `.com.google*`, `.X*`, `snap*`, ...); `maint/protect.sh` also keeps paths a process was started with and unix sockets bound by path (`/proc/net/unix`). Permission errors are counted in the log line. `orq wait` also starts the cleanup run when `/tmp` is a tmpfs with 80% or more of its inodes in use.
- A start that T3 itself refused (its own launch, RPC, transport or workspace error, read only from the start of T3's error text, never a provider's relayed stderr) no longer cools or marks down the provider instance or model and is not charged to the unit as a provider failure. Only T3's words that no thread exists (`No thread was created` as a sentence of its first line, `ThreadLaunchNotRepositoryError`) release the start reservation at once; the unit stays queued, and after 3 such refusals in a row it goes to judgment (`T3 refused to start its thread 3 times: ...`). Other refusals keep the uncertain start, since T3 may have made the thread.
- New `orq start release <reservation>` recovers a start left uncertain with no thread: at least 10 minutes old, no T3 thread of the project that may be its own, and the launch branch not past its base. Its reservation is released, the evidence kept in `.orq/start-recovery/` and the ledger (`start-released`), the unit launches on the next poll, and that launch's model no longer counts as an author when a review picks a family. A continued launch now also counts the model whose commits it inherits as an author.

### Changed

- Admission follows the machine instead of fixed counts. `gateConcurrency` is unset by default; the default `gateCap` is the gates running plus one per 4 GiB of available memory (at least one), read again every poll. Explicit values are still honored. New unit launches ramp at one per 8 cores per poll; new unit gates start only while fewer than one per 16 cores of every project's unit gates on the machine are still in `checks.setup` (gate leases record `setupDone`); final runs and unreadable leases do not count against it, and an unreadable lease is reported in a note. `orq verify` has no ramp.
- Holds are split: memory (`mem`, `memLevel`), disk or inode shortage and a failing protected service hold new gates, launches and feedback; `load`, `cpu`, `io` and `busy` never hold launches and let the machine run one gate at a time, a final run first. The published peer status, `balance:` and the "nothing new starts" texts follow the launch hold.
- Linux `io` pressure is read from the PSI `full` line (every task stalled) instead of `some`, with a default limit of 20 (was 40); `cpu` and `mem` keep `some` (memory `full` stays near 0 until the machine thrashes) and the default `release` 0.9 (was 0.8).
- A failed admission probe still holds new work, except a failure tagged as a cpu or io read.
- The start-one-unit-first guard is keyed by the check set, not the checkout: integrating a unit writes `~/.t3orq/proven/<sha256>` over the `origin` URL, `checks.setup`, `checks.unit` and every tracked lockfile, `package.json`, `.npmrc` and `pnpm-workspace.yaml` (by path and blob id, `bun.lock` included), keyed by the integrated tree. A unit that changed one of them or a file `checks.setup` names, or whose gated commit has other dependency files than the integrated head, writes none. A fresh clone or worktree of a proven project starts at full width; an unproven check set still starts one unit first.
- Author concurrency follows the machine and the providers instead of constants. The machine cap is the active leases plus available memory / 2 GiB, recomputed on every `orq wait` poll, with no upper clamp of 8 and no load penalty; an explicit `cap` still overrides. The override note is gone.
- `perInstanceLimit` has no default. A refusal whose text names concurrency (`too many concurrent requests`, `maximum number of parallel sessions`, …) and no quota, covering the whole instance while `n` threads run on it (Codex turn errors from T3's provider log included), limits it to `n - 1`; with one thread running nothing is learned. The learned limit holds 6 hours after the last refusal, then rises by one every 30 minutes without one until it is back where it was refused, and is gone. Quotas, plain rate limits and overloaded providers (503/529) learn no limit. Unit relaunches and review replacements go to another instance first. A user-set limit always wins. A wanted tier merely at its limit no longer blocks a lower-tier fallback on another instance, except for `always` jobs, which run over the limit instead.
- **Migration:** a machine whose `~/.t3orq/config.json` stores `perInstanceLimit: 2` from the old default keeps that fixed limit. Clear it with `orq config set --machine perInstanceLimit null`.
- `usageThreshold` defaults to 100: a model waits only for a used-up window. Configured `usageThreshold`/`usageThresholds` still apply.
- An unrecognised failure cools only the model, never its instance, and backoff stops at 30 minutes (was 5 hours). Limit and sign-out refusals still cool the instance.

### Removed

- The gate-backlog launch stop (new units waiting while more than twice `gateConcurrency` units waited for checks).

### Fixed

- A unit the ledger has integrated or dropped no longer holds its `paths`: `orq plan check` and `orq wait` skip it in the overlap check, so a new unit can take those paths. Live units that overlap are still refused.
- `orq wait` no longer returns `queued:` again and again for messages already cancelled from the orchestrator's queue. Cancelled runs keep counting in T3's `runCount`, so the queue is now told only when its length rises above the length last told, or `runCount` rises within the same run.
- `orq config set --machine resourceBudget` refuses `requireEnforcement: true`: no platform can enforce it, so it held every launch forever. A config that already stores it still loads; `status` reports the budget pending.
- A gate whose processes were killed (a host or T3 server restart) no longer blocks its unit forever with "previous allocation is unresolved". `orq gate-artifacts reconcile <unit>` releases the allocation once its owner and every active reader are provably dead (pid absent, or a different start time or boot id) and records the evidence beside the allocation and in the ledger; `preserve` then moves the checkout to `.orq/preserved-gates`. No live process may still use the checkout. An allocation whose checkout is already gone is recorded as disposed, and an interrupted preservation is completed. `orq wait` and `orq pump` try this up to three times per allocation for a gate that hit the guard and start the gate again, also when the start is deferred to a later poll. Allocation owners now record a start identity that does not depend on locale or time zone, the boot id and the PID namespace, and the allocation lock records its creator; a legacy ownerless lock is reclaimed only after twice the gate timeout.

### Added

- Starvation refill for `continuous` plans. Each poll of `orq wait` and `orq pump` compares the free author slots with the units startable now; when slots are left over it records `.orq/starvation.json` (shown by `orq status` as `starving: N free slots, M ready since <time>`, and in `--json` as `starving`) and tells the coordinator at most once per 10 minutes per project: as a `note: starving: …` on the `orq wait` it is in, or, from `orq pump`, as an inbox message that wakes a stopped orchestrator the way `orq inbox` does. A machine holding launches, a unit waiting for an instance, or free slots beyond what the routable instances can take (their limits, cooldowns) are not starvation; an unroutable unit does not count as ready.
- Project config `backlog` (`{"source": "github-issues", "parity": "even"|"odd"|null, "labels": [], "excludeLabels": [], "authors": [], "max": N}`, set with `orq config set backlog '<json>'`). When starving, the poll (at most once a minute per project, recorded before `gh` runs) appends open GitHub issues to plan.json as `issue-<n>` units and to its `claims` (an integrated or dropped issue unit leaves them once its issue is closed; nothing is added while an issue or `implement` unit cannot be routed), `free - startable` of them (at most `max` per refill), oldest first, through the same validation `orq plan check` runs. Only issues whose author is the repository's `OWNER`, a `MEMBER` or a `COLLABORATOR` are taken unless `authors` lists other associations. It skips issues already named by a unit, an order file or the claims of the plan or an archived plan, issues another orchestrator of the same repository claims (this machine, and peers' cached status), and issues an open pull request mentions as `#N`. One `gh api` call reads every open issue and pull request (REST, oldest first, 30 seconds at most) before anything else; plan.json is read after it and written only when unchanged since, so a coordinator's edit is never overwritten. The unit title is `#<n>` plus the issue title without `#N` refs of its own; the work order fences the issue title and text as untrusted data; its evidence is `checks.unit` (or `checks.full`). It reads issues and pull requests with `gh` and never closes or edits one; a missing or signed-out `gh` leaves a note and the starvation message.
- `orq pump`: one headless poll for every registered project whose `orq wait` is not running, so launches, gate starts, integrations and lease cleanup continue between coordinator turns. It never judges, never delivers the inbox and skips a held runner lock silently. Its notes wait in `.orq/pump-notes` (deduplicated, at most 200) until an `orq wait` has printed them. Its lock record says `pump: true`: `orq wait`, `orq ship` and `orq plan archive` wait for it (up to 90 seconds) instead of exiting 5, and `orq inbox` still wakes a stopped orchestrator. `orq watchdog tick` runs it after the orchestrators, outside the watchdog lock.
- `orq plan check` prints `machine free slots N, ready now M` (N bounded by a project `cap`) and warns when units are startable now but fewer than the free slots (lease TTL from the project config); `--json` carries `slots`.

- Project `gateAllocation unique` explicitly retries existing unit/final gates in fresh framework-owned scratch under normal admission. The selected path is reported; unresolved prior checkouts and lifecycle records stay unchanged. No historical proof adoption or cleanup authority is added.

### Changed

- The watchdog tick runs every minute (was 10); nudges stay at most one per 8 minutes per orchestrator. Its progress mark is now the archived plans and a stamp each `orq wait` poll writes (`.orq/wait-stamp`), not the ledger size, so pump writes never keep a dead orchestrator from being replaced. Run `orq watchdog install` again to pick up the new schedule.
- An abandoned lease whose thread T3 has not updated for twice `stallMinutes` after it was given up (`abandonedAt`) no longer counts against the cap, since T3's CLI cannot interrupt the thread; a later T3 update makes it count again.
- Playbook: one coordinator per project per machine runs one wide, continuous plan. A new request appends units to the running plan instead of archiving; size plans so ready units cover the machine's free slots, as small independent vertical slices with disjoint `paths`. Admission is machine-driven: do not set `cap`, `gateCap` or `perInstanceLimit` by hand. Coordinators message the supervisor only for owner decisions or veto actions, real blockers, or a short summary every ~2 hours. `BOOTSTRAP.md` gives the same rules as a block for global instruction files on every provider.

### Fixed

- Plan archive no longer recursively removes gate scratch outside its artifact lifecycle. Retained and unowned directories, allocation records, private installs and source remain intact through archive and interrupted-archive retries. Integration removal also refuses ignored content and uses non-force Git removal. See #21; this prevents further deletion and does not restore previously deleted scratch.
- Fresh T3 capabilities retire unadvertised models, including historical and user-added entries. Local launch preflight rejects retired models before reserving resources.
- `orq start inspect|reconcile` exposes pending starts and reconciles one matching successor. A reviewed native desktop model-selection refusal also supports narrow reconciliation when its exact unchanged artifact and original route are verified; unknown outcomes keep their slots.
- `orq gate-artifacts inspect|preserve` preserves a completed checkout with all dirty, staged, untracked and ignored bytes before another gate uses its path. Missing completion and explicit host-verifier requirements remain held. Legacy gate diagnostics do not authorize recovery.
- Maintenance installer tests use an isolated ORQ home so a real host maintenance hold stays effective without contaminating the fixture.

### Added

- Disk space and inodes: every poll measures free bytes and free inodes of orq's home, T3's worktrees, the temp dir and the pnpm/bun stores (plus `storageRoots`). Under 10% free bytes or inodes on any of them holds new launches like pressure (gates keep draining) and starts one cleanup run, at most once an hour. The least free shares are published in the peer status and shown as `disk=<n>%free inodes=<n>%free`. Machine config `storage` sets the limits or turns it off.
- Machine-wide gate budget `gateCap` (default the larger of 2 and cores / 8): unit gates and final runs of every project on the machine count against it through gate leases in `~/.t3orq/gate-leases/`. A failing protected service still starts no gate.
- Gate steps run at low CPU and I/O priority: `ionice -c2 -n7 nice -n10` on Linux, `taskpolicy -b` on macOS (machine config `gatePriority`: `false` or a command prefix).
- Install once: a `checks.setup` made only of pnpm installs, with no lifecycle script in any package.json, no setting that lets dependencies run build scripts, no `.pnpmfile` and pnpm 10 or later, is skipped when a cloned copy of the `node_modules` an earlier gate installed for the same lockfiles, manifests, workspace config, patches, node and pnpm versions and platform is in `~/.t3orq/dep-cache/`. Only where the filesystem clones (APFS, btrfs, XFS); machine config `depCache false` turns it off.
- `maint/disk-clean.sh` and `maint/tmp-churn.sh` ship with the kit, and `orq maint install [--dry-run]` installs their launchd (macOS) or cron (Linux) entries idempotently, at minutes staggered per machine, with no `RunAtLoad`; it replaces only entries marked `orq-maint` and lists other cleanup lines. `orq maint keep` lists what a cleanup must keep and fails on any doubt. Compared with the scripts they replace: nothing is deleted when the keep list cannot be learned; real paths are compared; repositories and worktrees, kept paths, `maint-skip` matches (and their parents) and files held open are never deleted; worktrees are no longer removed at all (orq's own cleanup does that); `DRY=1` changes nothing; the unconditional `go clean -cache` and the prune of unused tagged Docker images are gone; both run at the lowest I/O priority.
- `orq watchdog tick` keeps the orchestrators listed in `<T3ORQ_HOME>/watchdog/<name>/` working: a failed thread gets a fresh orchestrator from `start.txt` at once; an ended one with an open goal or an undelivered inbox message gets one nudge, and a fresh orchestrator when the next tick sees no ledger progress. Holds and remote directories are respected; 3 fresh threads in 2 hours or no usable model write one line to `<T3ORQ_HOME>/supervisor/escalations.log` instead of waiting for the user. `orq watchdog install` runs it every 10 minutes (launchd `com.t3orq.watchdog` on macOS, a tagged crontab line elsewhere), idempotently. It replaces the supervisor's `watch.sh`.
- Plan `claims` (issue and pull request numbers in `plan.json`): `orq plan check` warns when another checkout on this machine or a peer claims the same one, and `orq peers --self` publishes this machine's claims. Warnings only.
- `orq env-report` prints the kit commit and tag, T3, node, pnpm, bun, gh, rtk, claude, codex, docker and Playwright browser versions, cron and launchd entries, and bytes and inodes free on the key directories; `--peers` asks each peer for its version strings only (`orq env-report --versions`), compares the machines and flags drift. Read-only.
- `orq instance disable|enable <id> --until <time>`: the switch flips back by itself at that time, so a scheduled re-enable needs no cron job.
- `finalDebounceMinutes` (default 10).
- `orq inbox` says `not delivered: no orq wait is running` when no live `orq wait` holds the runner lock, and wakes the orchestrator thread `orq sync` recorded with a short message to run `orq wait`, unless T3 shows it at work or a supervisor watchdog directory for the project (`<T3ORQ_HOME>/watchdog/<name>/{path,hold}`) holds it, and at most once every 5 minutes. The message stays queued either way.
- Real account quota from EasyCLIProxyAPI: on a machine that runs it, `orq wait` reads each account's windows, reset times and credit balance through its management API at most every 5 minutes (`~/.t3orq/quota.json`), maps accounts to instances by T3 display name (or machine `quotaSource.accounts`), and routes by them: headroom from the real windows, a used-up window cools its models until its reset, a real reading ends a limit hold early on every provider, and a `creditInstances` instance with 0 credits counts its windows. The snapshot is published in the peer status, so peers without EasyCLI use it; with neither, routing is as before. Codex and claude are read by default; antigravity only with `quotaSource.allowTokenRefresh: ["antigravity"]`, since CLIProxyAPI may refresh and rewrite its token to read it. Scoped windows (Codex code review, Claude's opus / sonnet / fable weeks) bind only their work. New `orq usage [--refresh] [--json]` prints the per-account table; new machine key `quotaSource`. See docs/easycli-quota.md.
- `orq wait` (once per call) and `orq status` note T3 threads at work in the project that hold no orq lease, and files under `.orq/` the kit did not write. Notes only: nothing stops.

### Changed

- Continuous mode: a final run starts only when no unit is in its gate or waiting to merge, and at most once per `finalDebounceMinutes`; a head that never settles still gets a run 6 windows after the last one. Once a head has passed, the final run gets `ORQ_BASE_SHA` and `ORQ_CHANGED_FILES`/`ORQ_DELETED_FILES` for what changed since that green head, so `checks.full` may narrow itself.
- A pressure hold now stops only new launches and feedback. Unit gates, final runs and integration keep draining, so finished work still ships. A failing protected service still starts no new gate.
- `gateConcurrency` defaults to 2.
- Playbook: unit gates run checks scoped to the changed files and their dependents and the final run is the full suite (the rule that every unit gate runs all non-browser suites is gone); the most recent order from the user or their supervisor overrides older holds and guards in repository documents; work starts only as orq units; no idling between plans.

### Fixed

- pnpm projects no longer share `node_modules` with worker and gate checkouts. pnpm run in a linked checkout (an install, or `pnpm run` reconciling first) wrote its own links into the main checkout's directory relative to that checkout's path; once orq removed the checkout they dangled and later gates and workers missed eslint. Each checkout now installs its own from the pnpm store: workers are told the command, and a gate with no `checks.setup` runs `pnpm install --frozen-lockfile --prefer-offline` (per lockfile directory) as its setup, which the install cache can serve. bun projects are still shared, and a worker gets both lines when a bun root and a pnpm subproject meet. A worktree an earlier version linked has the link removed (never its target) and a real install before the next feedback goes to its worker. `orq share repair [--dry-run]` fixes links an earlier version left; it runs only on demand, only while no thread or gate of the project runs, and it marks the project so none of its threads or gates starts during the walk, without holding the machine lock.
- macOS pressure is judged by CPU busy share from `os.cpus()` time deltas between readings (new metric `busy`, limit 90), not by the load average, which held a Mac at load 6.9 per core with the CPU 56% idle. Linux is unchanged.
- Limit replies: every line of the last 4 KB of a failed thread is read (the first and last lines of a completed turn), not only the first line of a reply under 600 characters. `Token Plan usage limit reached (2056)` and a whole-line `Quota reached` are limits. A limit phrase must end the refusal (end of line, punctuation, a code, the provider's follow-up), so prose such as `Usage limit reached handling now has tests` is not one. A stopped thread's error in T3's log is read before the worker's last words when it was logged during the run that stopped.
- Each limit refusal that comes while the hold before it still stands doubles the wait before a usage reading may lift the hold (10 minutes, at most 4 hours), instead of retrying every 10 minutes.
- A preferred instance that failed a unit loses its preference for that unit.

## [0.22.0] - 2026-11-23

### Fixed

- Continuous mode: `orq wait` fetches origin's base and merges it into the integration branch right before a final run starts, instead of relying on a fetch up to 5 minutes old. A final run takes as long as `checks.full` (over an hour in real projects) and its pass ships only if the head holds origin's base, so a run started on a head that missed a commit pushed in that window was spent: it passed stale, and the merged head had to wait for the next full run. Seen on a project whose base another plan shipped to about every hour: no head ever shipped.

## [0.21.0] - 2026-11-22

### Fixed

- A worker thread its provider refused without a reply is no longer an unexplained failure when T3 logged why. Codex reports its usage limit as a turn error, which `t3 thread show` does not print; `orq wait` now reads the error from T3's log of the thread (`<T3 home>/userdata/logs/provider/events.<thread id>.log`) and treats it like a limit reply: the account is held until the reset it named, with no failure strike on the model, the instance or the unit.
- After a failure on a preferred instance (`preferInstances`), the unit moves to another preferred instance before another model family: `codex` at its limit now hands the work to `codex-2`, not to another vendor.

## [0.20.0] - 2026-11-22

### Added

- Machine setting `preferInstances`: instance ids (regular expressions) routed first among eligible candidates, at any adequate tier and before free models, for every job except `decide`.

## [0.19.0] - 2026-11-22

### Added

- Machine setting `creditInstances`: instance ids (regular expressions) that keep routing past full usage windows, for accounts that run on paid credits once their plan limit is used up. A real provider refusal still cools them.

## [0.18.1] - 2026-11-22

### Fixed

- IO pressure on Linux is read from `user.slice` (`/sys/fs/cgroup/user.slice/io.pressure`) when systemd has it, and from `/proc/pressure/io` otherwise. A slow disk that only system services and containers use stalled those services and held every launch, while the agents in `user.slice` were not stalled at all.

## [0.18.0] - 2026-11-22

### Fixed

- `orq ship` on a protected base. The direct push to the base is refused there, so orchestrators squash-merged the pull request by hand, `orq` never recorded the ship, and `orq wait` kept offering heads whose content was already merged. Now a refused base push merges the pull request on the host (`gh pr merge --merge`, else `--squash`) and records it. `orq ship` also records, without pushing anything, a head whose ship pull request was merged on the host and a head whose exact content origin's base already has.

## [0.17.0] - 2026-11-21

### Added

- Pressure-aware admission. On every poll `orq wait` reads the machine's own pressure: the 1-minute load per core, on Linux the 10-second `some` share of `/proc/pressure/cpu`, `io` and `memory`, on macOS the memory pressure level (one `sysctl`). At or over a limit (load 2 per core, cpu 60%, io 40%, memory 10%, macOS level 4, critical) the machine is held: no launch, no feedback, no unit gate and no final gate starts, in any project and whatever the machine cap or a project's own `cap` allows. Running threads and gates go on, and passed units still merge. A metric that held releases under 0.8 of its limit. The cap is now a ceiling, not a target: a project `cap` override used to fill a machine whose disk was already saturated. Limits are machine config (`orq config set --machine pressure '{"io":30}'`, `false` turns it off).
- Protected services. Machine config `protect` (`[{name, url, timeoutMs}]`) names services on the machine that must keep answering. Each is asked with one `GET` at most once a minute, cached in `~/.t3orq/protect.json` for every project. No answer in `timeoutMs` (default 3000), a connection error or a status of 500 or more holds the machine like pressure does, until two good probes in a row.
- `orq wait` on a held machine keeps polling, a `timeout:` carries `waiting: <n> launches or checks wait for this machine: <reasons>`, other returns a note, and `orq status` shows `pressure: … ok|HELD, nothing new starts: <reasons>` and `protect: <name> ok|recovering|FAILING (<why>)`.
- Peers. Machine config `peers` (`[{host, ssh}]`) names the other machines that run the kit. Each machine publishes its status (pressure, hold, cap, active leases, free slots, protected services) in `~/.t3orq/peers/self.json`; a peer is read over ssh with short timeouts (`orq peers --self` there, so a machine with no `orq wait` running still answers), cached a minute, a failure five. `orq status` and the new `orq peers` show them. When a machine has been held for 10 minutes with work waiting, `orq wait` returns `balance: … Peer <host> has <n> free slots at load <x> per core: hand it work that has not started here`, at most every 30 minutes. `orq` starts nothing on a peer itself (T3's CLI cannot start a thread in a linked environment); the playbook tells the orchestrator how to hand units over with T3's tools that take an `environmentId`, or to report the line.
- `orq wait` sees its own thread. With `T3CODE_THREAD_ID` set it looks at that thread once a minute and, when messages are queued behind the running turn, returns `queued: <n> messages wait in your own thread's queue …` before the poll, once per new message. A message sent to an orchestrator's thread used to wait until its turn ended, which could be never.
- Graceful degradation in routing. When every model at a job's tier is cooling down for more than 10 minutes (a used-up quota, a limit hold), the best free tier below it does the work, marked `below-tier`, instead of the unit waiting for the reset. A tier that is only busy is still waited for, a rule with `"fallback": false` (`review`) never falls, and a unit whose tier came from its own failed gates keeps that tier. `plan` and `decide` (`"always": true`) never return `none` while a model has quota: with every one of them at its instance's concurrency limit, one is returned `over-limit`.

### Changed

- A pending request is told until it is answered. `orq wait` returns `pending: <unit <id>|review <n>|decision <n>>: thread <id> waits on a request: answer it (t3_pending_request, action "respond") or interrupt the thread (t3_thread_interrupt) so orq replaces it` for every thread of the project that `orq` started and that waits on a question or approval, when first seen and every 10 minutes after. It replaces `blocked: <unit> waiting on a request in thread <id>`, which was printed once, for units only: a request missed once stalled its thread for hours.

## [0.16.0] - 2026-11-21

### Changed

- `orq status` and `orq sync` show an Antigravity account's usage per quota group, named as T3 labels them (`antigravity Gemini 14% gemini-weekly resets …, Claude & GPT (shared) 100% 3p-weekly resets …`). The line used to show the account's fullest window alone, so an account with Claude and GPT used up read as out of quota while its Gemini group was nearly unused.
- On Antigravity, a usage reading taken at least 10 minutes after a provider's limit refusal ends that hold for a model when every window of the model's own quota group is under `usageThreshold`. A refusal holds the whole family on the instance until the reset it names; the Gemini quota came back days before that time and the models stayed out of routing. Other providers, and an instance T3 reports no usage for, keep the hold until its time.
- A model's own usage window (`gemini-argon-wtu-weekly`) binds the models T3 lists with that name in the slug or the display name, so `gemini-pro-orchestrator-g1-pro` ("Orchestrator (Argon)") waits with `gemini-4-argon`.

### Fixed

- The Antigravity 1.5 refusal `⚠ Individual quota reached. … Resets in 113h11m4s.` is read as a limit with its reset time. It was counted as an unknown provider failure, so the models were launched again after each short backoff into the same used-up quota.

## [0.15.0] - 2026-11-21

### Changed

- New units wait while more than twice `gateConcurrency` units wait for checks; `orq wait` notes it. Relaunches still go.
- `orq unit retry` refuses a unit that already failed after three retries; split it or drop it, or pass `--force`.

## [0.14.0] - 2026-11-20

### Changed

- A T3 `Failed to issue session token` error is retried five times over about a minute (was four times over six seconds). If it still fails, the orq command exits 6 with `T3 is busy`, and the playbook tells the orchestrator to run the same command again instead of ending its turn. Under heavy load orchestrators had been stopping on this error.
- A free model earns its tier instead of being trusted with the one inferred for it: it starts on tier 1 jobs, reaches tier 2 after 3 passing gates at 60%+ and its own tier after 8 passes at 70%+, never above the registry tier. A tier set with `orq tier set --by user` is kept.

## [0.13.0] - 2026-11-19

### Added

- `unitTimeoutMinutes` (project scheduler key, default 20, at most 1440) sets the limit of each step of a unit gate. A fix unit gets no changed-file lists, so its `checks.unit` runs the whole suite, which on a loaded machine passes 20 minutes and failed as a timeout three times in a row.

## [0.12.2] - 2026-11-19

### Fixed

- A unit whose gate failed only because a step timed out is gated again on the same commit after the feedback round. Before, the worker (rightly) committed nothing, and orq recorded "no new commit after feedback" as a quality failure, moving good work to a new attempt. A failure list with anything besides timeouts still takes the next rung.

## [0.12.1] - 2026-11-19

### Fixed

- A T3 CLI call that fails with `Failed to issue session token` is retried up to four times, two seconds apart. Each CLI call writes a session row to the T3 server's SQLite database; while the server is busy writing, that insert fails with `database is locked`, and orq used to read the failure as the thread being gone.

## [0.12.0] - 2026-11-17

### Changed

- No tool or model credit reaches the host from a worker's commits. Worker agents add trailers such as `Co-Authored-By: <model> <noreply@…>` or `Co-authored-by: Cursor <…>` to their commits. Before a unit is merged into the integration branch (fix and conflict-merge units included), orq now rewrites the messages of the unit's own commits, those the integration head and every remote-tracking ref lack, dropping `Co-authored-by:`, `Assisted-by:` and `Generated-by:` trailers whose name is a model or tool or whose address is a vendor's or a bot's, and `🤖 Generated with …` lines. People stay, even one named Claude or Kimi or with an OpenAI address, and so do indented examples and prose. Trees, author, committer, dates and the rest of each message are kept byte for byte, and merge commits keep their parents; the new commits are written with `git hash-object`, the unit's local branch moves to them once they are merged (never pushed, never forced; a conflict leaves it as the worker left it), a rewritten commit loses its signature (it would no longer verify) while a merged tag is kept, and the `integrated` event records the new head as `sha` and the gated one as `original`. Identical trees keep the gate's verdict. A unit with nothing to drop keeps its commits. A commit whose message is not UTF-8 keeps its message bytes; only its parents are mapped. `orq ship` names, in a note, commits on the shipped head that still carry credit (integrated before this release); it does not stop the ship.

## [0.11.0] - 2026-11-17

### Added

- Thread titles say what a thread is for: `<Type> - <Ticket> | <Name>`, at most 100 characters, cut on a word. A unit's type comes from its job (`Implement`, `Fix`, `Test`, `Docs`, `Chore` for `mechanical`, `Explore`, `Summary`, `Plan` for `plan` and `architecture`, `Debug`, `Review`, `Decision`), its ticket from the `#<n>` refs its title starts with (at most 3, then `+<n>`; else the unit id), its name from the rest of the title. A review is `Review - <the integrated units' refs, or the plan id> | <the plan's goal, or Integration review <n>>`, a decision `Decision - ask-<n> | <the question's first line>`. Before: `orq <unit>: <title>`, `orq review <n>`, `orq ask <n>`. Nothing in orq reads thread titles.
- Machine routing policy (`orq config set --machine <key> <value>`; see [Machine routing policy](docs/scheduling.md#machine-routing-policy)): `freeModels` (default `[":free$"]`) are routed first among eligible candidates, except for `decide`, and `orq route` marks them `free`; `excludeModels` (default `["^ollama-local/"]`) are never routed; `decisionOnly` (default: `astra` or `fable` as a part of the model id) are routed only for `decide`, so a top model no longer implements, fixes, tests, documents or reviews, and a job left with only such models waits, saying so; `instanceFamilies` (default: any instance whose id contains `antigravity` runs only `google` models) limits the families an instance may run. A pattern with a comma needs the JSON list form. A thread already running on a decision-only model when you upgrade keeps its feedback rounds in that thread; its unit's next launch goes elsewhere. The `providers:` line of `orq status` and `orq sync` ends with the free and excluded models and the family limits.

### Changed

- Every relaunch of a unit goes to a model none of its launches used, of another family first, whatever ended the launch before it, `orq unit retry` included; a used model is launched again only when no unused one is eligible, with a note. Each unit records the models it was launched on (`used`); `orq status` shows them as `used=<key>,…`.

## [0.10.1] - 2026-11-17

### Added

- Gate steps learn what the unit changed, so `checks.unit` can run only the related tests while the final gate keeps running `checks.full` whole. Every step gets `ORQ_GATE` (`unit` or `final`); a unit's gate steps also get `ORQ_BASE_SHA` (the commit the unit's work is judged against), `ORQ_UNIT_JOB`, and `ORQ_CHANGED_FILES` and `ORQ_DELETED_FILES`, absolute paths to lists of the repository-relative paths the unit added, copied, modified or renamed (new path), and deleted (including a rename's old path); the lists are removed when the gate ends. For a `fix` unit, when the diff cannot be computed, or when a path contains a newline, the lists are not set, and a command should then run everything. orq's own gate variables are never inherited from the environment it runs in. orq stays project-agnostic: the command decides what to run. See [config](docs/commands.md#config) for a `vitest related` example.

## [0.10.0] - 2026-11-17

### Changed

- In `continuous` mode, `orq wait` keeps the integration branch merged with origin's base. When another machine ships often, a head that passed the final checks was always behind origin by the time it could ship, and the `fix` unit that merged the base took hours (in one project 4 passed heads shipped 0 times, and the green head ended 42 commits behind). Now, while there are unshipped units, `orq wait` fetches origin's base (at most every 5 minutes across calls, recorded in `.orq/sync.json`; the fetch gives up after 60 s) and, when the integration head lacks commits from it, merges that fetched commit into the integration branch itself: a plain merge commit in the integration worktree, under the runner lock, recorded as a `synced` event (`from`, `to`, `base`). The merged head contains origin's base, so its final checks run on it and `orq ship` fast-forwards the base to it; until that head has its final verdict, origin is not merged again. A merge that conflicts is aborted, recorded as `sync-conflicted` (`base`, `files`) and not tried again until origin moves; only then does `ship-blocked:` ask for a `fix` unit, and it names the conflicting files. `orq status` shows `synced=<base12>-><head12>` and `sync-conflict=<base12> in <files>`. `orq ship` itself still refuses a head origin's base moved past. A ledger with `synced` or `sync-conflicted` events cannot be read by an older orq: do not downgrade a project that has them.
- A unit gate whose checks fail only tests that already fail on the integration head it forked from no longer fails. When the final run on that head failed, the failing-test lines of both runs are compared (bun `(fail)`, node:test `not ok` and `✖`, jest `●`, vitest `FAIL <file> > <test>`, `✕`, `×`, pytest `FAILED`, tsc `error TS`; durations, colours and gate checkout paths ignored), each named by its file where the runner prints one (bun's `<file>:` headers, jest's `FAIL <file>`): a unit whose failing tests are all among the head's, whose every other line that reads as an error, failure, warning, unmet threshold or lint diagnostic the head printed too, and whose runner count of failures (bun, node:test, TAP, jest, pytest) is no higher than the head's, passes with a `pre-existing-failures` flag naming them. Anything else fails as before: a failure of its own, a jest file with no test named, an output format none of these match, a missing final result for that head, a timeout, an evidence failure, or a unit with job `fix`. The unit's whole output is read for this (and removed after), and the head's kept log, result tail, and the `baseline` (failing tests, error lines, count; up to 1000 of each) a failed final run now stores in `head-<sha12>.json`, so a unit still has its base's failures after that log is removed by a later pass; never another head's. Only lines actually seen are excused. The flag says that checks after the failing step did not run on the unit. Limit: a test that fails on both for a different reason passes when its error lines read the same. In one project 42 of 66 unit gates failed on the same 10 migration tests that no unit touched.
- `orq ship` takes `--title <text>` and `--body-file <path>`: the orchestrator writes a conventional-commit title and a short summary. orq adds a line for each issue the shipped units' titles start with (`#<n>` refs before the first word): `Closes #<n>` once every unit of the plan naming it is in the head being shipped, `Refs #<n>` before; then `Final checks passed on <sha12>.`; the `checks.full` command stays in the ledger. `--body-file` is read relative to the project. Without `--title` the title is the first unit's title without its issue refs, plus ` and <k> more`. Plan, ship and unit ids now appear only in the branch name (before: `<plan> ship <n>: <unit ids> +<k> more`). A title over 72 characters (after trimming) or on several lines, or a title (given or made from the unit titles) or body that credits a tool or model for the change (🤖, `generated with`/`by`, `written`/`prepared`/`authored`/`orchestrated`/`reviewed` `with`/`by`, a `Co-Authored-By:` or `Assisted-by:` naming one, `built`/`made` `using`/`with Claude Code`, `<model> responding on behalf of`), is refused with exit 2 and nothing is shipped; naming a product (`Add Gemini provider`) is fine. `ship-ready:` now says `run "orq ship --title <conventional title> --body-file <summary file>"`.

## [0.9.2] - 2026-11-17

### Added

- Limit failures. When a thread's provider stops it at a quota or rate limit, a sign-out, or a lack of capacity, and writes that as the thread's last reply (as antigravity, claude and codex do), `orq wait` recognises the text, cools what it names until the reset time the text gives (the instance's models of that family for a limit, the instance for a sign-out, the model for capacity), and relaunches the unit at once on another instance, preferring another model family, continuing the commits the limited worker left. A limit failure costs no attempt, records no failure strike, and does not count toward `3 provider failures`: when every candidate is cooling the unit waits for the earliest reset (`idle: … retry at <time>`) instead of being judged. A turn that completed with a limit reply is not gated. A running thread that went quiet for 5 minutes while T3 shows its account used up (100%) or signed out is given up as a limit failure. Only a short reply whose first line is a provider's error phrasing counts, so worker reports and reviews that mention a rate limit or a login do not. Review and decision threads stopped by a limit cool the same way and are replaced on another model. See [Failure ladders](docs/scheduling.md#failure-ladders).
- A `rerouted` ledger event (`from`, `to`, `reason`, `detail`) for every launch that follows a provider failure on another model, a `note: unit <id> rerouted from <key> to <key> (<kind>: <provider text>)` from `orq wait` after a limit, and `rerouted=<from>-><to>(<reason>)` in `orq status`.

### Changed

- After a provider failure, routing prefers another model family as well as another instance (a failed model, then a failed instance, then a failed family go last).
- Limit failures are counted apart: after 10 the unit goes to judgment (`10 limit failures`), and a second sign-out goes to judgment at once naming the instance to sign in to. A failed thread's narration (`429 tests pass`, `Rate limited the retry loop`) is no longer read as a limit: a bare code or word needs error context. Claude's `5-hour`/`Weekly limit reached ∙ resets …`, `Claude usage limit reached …`, `Claude AI usage limit reached|<epoch>` and Gemini's `RESOURCE_EXHAUSTED` and `OAuth token has expired` are recognised; compact durations (`1h30m`) and daylight-saving changes are read right. A gate pass no longer lifts a limit cooldown; a give-up on T3's usage is not written to the registry; review and decision start failures are classified too, and a review replaced after a limit does not use up its replacements.

## [0.9.1] - 2026-11-17

### Changed

- `orq` now removes the worktrees of finished work even when they hold files, so disk use stays low (on one machine, 110 worktrees of one project held 8.9 GB). `orq wait` sweeps in the poll where a unit is integrated or dropped or a head ships, and otherwise at most every 10 minutes, starting no new removal after 60 seconds per poll; `orq plan archive` runs the same cleanup. It covers every worktree on an `orq/*` branch this project's ledgers, reviews or decisions name, of an integrated or dropped unit, a finished review or decision, or an archived plan (an `orq/*` branch no ledger names, such as another orq project in a linked worktree, is never touched; `orq ask` now records each decision's branch in `.orq/asks.json` for this), plus gate checkouts no gate uses and registrations of missing worktrees. Uncommitted changes to tracked files and new files git does not ignore are first saved as a patch under `.orq/salvage/` (new files over 256 KiB are named, not saved; a worktree whose patch would pass 2 MiB, or that holds a repository of its own or any initialized submodule, is kept and reported; patches are kept 30 days, and past 7 days at most 100), then the worktree is removed with `--force`. Never removed: a branch, the integration worktree, an open unit's worktree, one whose thread holds a lease or where T3 shows a thread at work, a dropped unit's until T3 shows its thread stopped, a locked one. Before, any worktree with an untracked or modified file was kept forever. `orq config set cleanup false` restores the old behavior. See [Cleanup](docs/how-it-works.md#cleanup).

### Added

- `orq worktree prune --force` runs that cleanup on demand, over earlier archived plans too, and prints the space freed (`removed <n> worker worktrees, freed <size>`) and each patch it saved. `orq status` prints `worktrees: <n> on orq branches` and the number of salvage patches.

## [0.9.0] - 2026-11-16

### Added

- Routing reads each instance's usage limits from T3's provider status cache (`<T3 home>/caches/<instance>.json`, written by T3's own usage probe; `orq sync` records the T3 home as `t3Home` for commands run outside T3). A model at 90% or more of a usage window that binds it (`usageThreshold` in the machine config) is skipped until the latest such window resets, instead of failing threads first; an instance T3 reports in error or signed out is skipped too, and readings over an hour old are ignored. Among the rest, models with more headroom go first. `orq status` and `orq sync` print a `usage:` line per instance, and `orq route` a `headroom=` field. Nothing to configure; without T3 usage data, routing is unchanged. See [Account usage](docs/scheduling.md#account-usage).

## [0.8.7] - 2026-11-16

### Fixed

- In `continuous` mode, after `orq ship` refused a passed head because origin's base had moved, `orq wait` returned `ship-ready:` for that same head at once on every call, so it no longer waited. In a real project the orchestrator fell back to polling in the background, ended its turn and sat idle for over 30 minutes. `orq wait` now checks the base as `orq ship` last fetched it: for a head the base moved past it prints no `ship-ready:`, keeps working and adds a note, and with nothing else open it returns `ship-blocked:`, which names the merge unit to append.

## [0.8.6] - 2026-11-16

### Changed

- Units with `job: "fix"` now take free launch, feedback and gate slots before other ready units. Before, they waited in plan order, and a fix appended at the end of a long plan waited behind earlier units. In a real project, a fix for a failed final check waited 10 minutes for a gate slot. A final run then started on a head without the fix and failed again, costing one 23-minute run.

## [0.8.5] - 2026-11-16

### Changed

- A unit whose merge into the integration branch conflicts now goes back to its own worker, on the same attempt, with the integration head to merge and resolve. Before, it went to the orchestrator, whose retry started a fresh worker from scratch: in a real project a large unit passed, conflicted, and was redone twice at about an hour each. After two conflicts in one launch the unit goes to the orchestrator as before. A worker that commits nothing after the conflict message is not sent down the quality ladder: its commit already passed.

## [0.8.4] - 2026-11-16

### Fixed

- A failed final run kept only its last 15 lines, which rarely named the failing test, so orchestrators reran the whole suite (20-50 minutes) to find it. The final gate now writes its whole output to `.orq/units/integration/head-<head12>.log` and names that file as `output` in the result when the run fails. Writing the log is best effort and capped at 64 MB a step; a passing final run removes the logs of earlier heads.

## [0.8.3] - 2026-11-16

### Fixed

- In `continuous` mode a failed final run's result was lost: the next run starts on the next head at once and removes `gate-1.json`, so the orchestrator often had only `checks failed (exit 1)` to go on. Each final result is now also written to `.orq/units/integration/head-<head12>.json`, which later runs leave in place, and the early `final-fail:` line names it.

## [0.8.2] - 2026-11-15

### Changed

- "Start one unit first" applies only until an archived plan of the project has integrated a unit. Its purpose is to prove the project's setup on one unit before many fail the same way; a later plan of a proven project now fills its slots at once. An archive whose units all failed, or one archived before it started, does not count. In a real project, eight units waited about an hour behind one slow browser-journey unit for no reason but this rule.

## [0.8.1] - 2026-11-15

### Added

- `orq inbox <text>` (or `-` for stdin) leaves a message for the orchestrator in `.orq/inbox.md`. The next `orq wait` delivers it before anything else, with or without a plan: it moves the file to `.orq/inbox-read/<iso time>.md` and returns `message: from the user, through orq inbox; read it and follow it before anything else` followed by the message (at most 60 lines). Measured: messages sent to an orchestrator's thread wait until its turn ends, which can be hours; twice in one day one never arrived and the orchestrator set back a mode the user had changed.
- `orq status` prints `inbox: <n> message(s) waiting` while the inbox is not empty. `orq plan archive` leaves the inbox and the read messages in place.
- `orq wait` checks the inbox again before each poll, takes it under the project lock, and does not deliver an inbox tracked by git.

## [0.8.0] - 2026-11-15

### Added

- A fourth autonomy mode, `continuous`: every integration head that passes the final checks ships as its own pull request. Measured across two projects: 2 merged pull requests in 13 hours, because every pull request waited for its whole plan and then for serial final-check and review rounds. Nothing changes in `draft`, `review-fix` and `review-fix-merge`.
- In `continuous` mode the final gate rolls: it starts once at least one unit is integrated, whenever no final run is in flight and the integration head has no verdict yet. It runs on a slot of its own, so unit gates keep all `gateConcurrency` slots. A run in flight when the head moves is recorded for the head it started on, and the next run starts on the newer head. Lost runs are counted per head (`finalHead`, `finalHeadStarts` in the plan state), so a lost run on an older head does not count toward `final gate could not complete` on a newer one. The plan state records `green`, the head of the latest final run that did not fail, with its verdict and the `checks.full` command it ran (`greenVerdict`, `greenChecks`; the final gate result file now carries `checks`), and `integrations`, each unit with the head its merge made.
- `orq ship` (continuous mode only; exit 4 otherwise; exit 5 while `orq wait`, `orq plan archive` or another ship holds the runner lock): refuses with exit 4 unless the head's final verdict is `pass`; fetches the base from `origin`, refuses with exit 4 when `origin/<base>` is not an ancestor of `green`, pushes `green` to the first `orq/<planId>/ship-<n>` that is free on `origin` or already holds it, opens a pull request with `gh pr create` (title naming the units first integrated in this ship, body listing them, the head the final checks passed on and the `checks.full` command they ran), fast-forwards the base with a plain push, polls `gh pr view` for up to 30 seconds until the host marks it merged, then records a `shipped` event. It never merges the pull request itself, so no merge commit lands on the base; when the host has not marked it merged in time, a `note:` line says so and the ship is still recorded. An open pull request on that branch and head, left by an interrupted ship, is reused; a merged or closed one, or one on another head, is not. A head that is not later in the integration order than the shipped one is refused before anything is pushed (the order is rebuilt from every `integrated` event, so a ledger written before this mode was set works too). The base moves by a direct fast-forward push, so the host's checks do not run before it: `checks.full` is the gate. `orq config set autonomy continuous` is refused while `checks.full` is not set, and `checks.full` cannot be cleared while the mode is `continuous`. Each failure prints one line naming the step and the way out.
- `orq wait` in `continuous` mode prints `ship-ready: <sha> passed the final checks; <k> units not shipped yet; run "orq ship"` when the latest passed head is not shipped, and an early `final-fail: <sha> fails the final checks while units are still open; <failures>` once per failing head (recorded with a `final-noted` event; `orq unit retry integration` clears it).
- `orq status` in `continuous` mode prints `ship: green=<sha> shipped=<sha> ships=<n>`.

### Changed

- In `continuous` mode `orq wait` no longer adds the `ship:` line (drop the open units to the next plan) to `timeout:`: every passed head ships on its own.
- In `continuous` mode `orq wait` prints `done:` only when every unit is integrated or dropped and the integration head is shipped.
- `orq unit retry integration` in `continuous` mode looks at the head the last final run started on and counts that head's starts.
- `orq plan archive` also refuses while a final run started on an earlier integration head is still running.
- The playbook lists `continuous` among the autonomy modes, with rows for `ship-ready:` and the early `final-fail:`; in this mode the review runs after every 5 ships or when a plan ends, and a high-severity accepted finding pauses `orq ship` until its fix ships.

## [0.7.2] - 2026-11-15

### Changed

- The playbook's Plan rules ask for `checks.unit` to be the typecheck plus every test suite that needs no browser and no running service (within the 20 minutes a gate step has), not the typecheck alone. Both real projects gated units with the typecheck only, so a unit that broke a test (a route not registered in the API catalog, a migration list, a printer count) passed its gate, was merged, and was found by the final check: one plan finished its 13 units in 44 minutes and then spent 148 minutes on 13 fix units and five final checks. A gate failure goes back to the same worker on its own; `gateConcurrency` bounds the load.
- The review in `review-fix` and `review-fix-merge` starts on a `timeout:` line whose counts are all 0 (only the final checks left), alongside them, instead of after `done`; a second review round only confirms the first round's fixes, and a new finding in it below high severity goes to the next plan (or the pull request body without a goal).
- In `review-fix-merge`, the orchestrator fetches and merges only when `origin/<base>` is an ancestor of the integration branch; otherwise a `fix` unit merges `origin/<base>` into it first (with the upstream files in its `paths`), so the final checks ran on what lands.

## [0.7.1] - 2026-11-15

### Changed

- A failed final check is no longer run a second time to tell a flaky failure from a real one. A full suite takes 15 to 20 minutes in a real project, so every failed final gate cost twice that, once per fix round (four rounds in one plan). The playbook's `final-fail` row now has the orchestrator rerun only the failing tests at the integrated commit first: if they pass, the failure was flaky and the final gate is retried with no fix unit. It also sends one fix unit per independent failure, in parallel. `checks.setup` keeps its second try in the final gate, and unit gates keep theirs.
- The playbook says to write `checks.full` so that one run reports every failure: independent suites joined so each still runs after one fails, and no `--bail`. A real `checks.full` chained five suites with `&&`, so each final gate showed only the first failing suite and each fix round found the next one.

## [0.7.0] - 2026-11-15

### Added

- `orq wait` adds a `ship:` line to its `timeout:` output when at least three quarters of the plan's units (and at least six) are integrated, none has been for 30 minutes, and no unit is in its gate or being merged. It names the units still open and says to drop them to the next plan, so the final checks run and the pull request ships now. In real plans the time from plan start to merged pull request was almost all "waiting for the last unit": one plan had 80% of its 25 units integrated after 22 minutes and its last unit after 305; another 80% of 68 after 206 minutes and the last after 846. The integration time this needs is recorded from the `integrated` events (`lastIntegratedAt`); a ledger written before it gets no `ship:` line until its next integration.
- `orq plan archive` leaves the worktree of a unit dropped from the archived plan, whose thread may still be working in it; the next archive removes it as usual.

### Changed

- The playbook says what to do on a `ship:` line (drop the open units, leave their threads running, ship, and carry each into the next plan from its branch), and to plan each part of a standing goal as at most about 12 units that each fit in an hour. Plans of about 13 units went from start to merged pull request in 47 to 93 minutes; plans of 57 and 68 units took 10 to 14 hours.

## [0.6.4] - 2026-11-15

### Fixed

- A gate no longer loses its verdict when its scratch checkout cannot be removed afterwards. The steps had run and the verdict was known, but `git worktree remove` failing (`failed to delete '.orq/gate/integration': Directory not empty`, seen when processes a browser suite started were still writing) made the gate exit without a result. `orq wait` then ran the whole final gate again, up to twice, and reported `final gate could not complete`; in a real project a 51-minute final gate was lost this way and the plan could not finish for hours. The result now carries the verdict plus a `cleanup` field that says why the checkout is still there.
- A gate checkout left behind as a registered worktree that git still cannot remove no longer stops the next gate from starting: inside `.orq/gate/` the directory is cleared, or the gate runs in a directory of its own beside it, as it already did for a leftover that was not registered.
- `orq plan archive` no longer stops when `.orq/gate` cannot be emptied (a leftover checkout something still writes into): it is scratch space, and the next plan's gates clear it or work beside it.

## [0.6.3] - 2026-11-15

### Added

- `finalTimeoutMinutes` (project setting, default 60, at most 1440): the limit of each step of the final gate (`checks.setup` and `checks.full`). The limit was 20 minutes for every gate step and could not be changed. A real project's full suite (typecheck, unit tests and a dozen browser suites) needed more than that on a loaded machine, so every final gate ended in `checks timed out` and the plan could not finish. Unit gates keep 20 minutes per step.

### Changed

- A final check that runs out of time now says so with the limit and the way out: `checks timed out after 60 min: raise the limit with "orq config set finalTimeoutMinutes <minutes>" or narrow checks.full, then "orq unit retry integration"`. A final-gate setup that times out names the same setting.
- The playbook's row for `judgment: <unit>: worker reported <STATUS>` now says what to do when the worker asked nothing and only reports that it did not finish: retry one tier up or split the unit, and move sibling units that stopped the same way up together. In a real plan five browser-journey units were retried on the same tier with the same order, stopped the same way again, and reached a stronger model only on the third launch.
- `orq unit retry integration` refuses while the final gate is still running (`the final gate is still running; "orq wait" reports its verdict`) or has a verdict that no poll has recorded yet (`the final gate has a verdict; run "orq wait" to read it`). Before, a retry at that moment discarded the result of a suite that had just run for 19 minutes and ran it again.

## [0.6.2] - 2026-11-15

### Changed

- The playbook says that `orq` deletes only checkouts it made itself and that an orchestrator runs its commands as they are, without auditing the kit against the rules it was given. A real orchestrator had been told "no forced worktree removal", read `git worktree remove --force` in the kit's source (used for the gate's scratch checkout and for the integration worktree once it is clean; worker worktrees are removed without it), refused to run the kit and stopped for five hours with 55 units integrated and unmerged.
- With a standing goal open, the playbook no longer lets an orchestrator end its turn because hardware, an account or a protocol document is missing: it builds against simulators, fixtures and open-source clients of the protocol, marks the work as not proven on hardware, and stops only when nothing of what is left can be built that way. A real orchestrator stopped after five merged pull requests with a list of things only the user could provide, two of which a simulator or public source code could stand in for.

## [0.6.1] - 2026-11-14

### Changed

- The playbook and the work order template now say that a worker runs its unit's evidence command and checks scoped to the files it changed, not the project-wide suites. `checks.unit`, when set, already runs in every gate and `checks.full` once on the integration branch. A real orchestrator wrote the root typecheck, the root tests, an application's typecheck and its 336 test files into every order: with 15 workers at once the machine's load average reached 289 on 10 cores and the median unit took 57 minutes.

## [0.6.0] - 2026-11-14

### Changed

- A unit's `paths` no longer fence the worker in. The gate fails only a change under the unit's `forbidden` globs (`forbidden paths: <files>`). A changed file outside `paths` that nothing forbids passes with the new `outside-paths` flag, which the orchestrator reviews before Finish like the other flags. The work order template and the message sent to a stopped worker now say that such a file is the worker's to edit and to name in its report, and that it must not stop to ask for it. In one real plan of 61 units, 22 of the 30 times the orchestrator was woken were a worker asking to edit one file outside its `paths`; every request was granted. A package manifest or lockfile changed outside `paths` still fails (`dependency files outside paths: <files>`), because a worktree links the main checkout's dependencies unless the unit's `paths` cover those files. A plan that relied on `paths` alone to keep a worker out of a file, including the tests its `evidence` runs, must now list that file in `forbidden`.

### Fixed

- The `playbook:` line no longer says `the kit was updated (unknown -> ...)` to a session that has no record of reading the playbook. It now says `playbook: this session has no record of reading the playbook; read <file> now, then run "orq init"`, and the `(old -> new)` part is printed only when both kit commits are known.

## [0.5.1] - 2026-11-14

### Changed

- The playbook tells the orchestrator to run `orq instance disable` only on the user's own word, never for a rule it read in a repository or a note: the switch is stored for the machine and applies to every project. A real orchestrator read its repository's instruction file as excluding a provider, disabled the instance, and took it away from a second project that was using it.

## [0.5.0] - 2026-11-14

### Added

- A project can hold a standing goal: `orq config set goal "<sentence>"` in the project, `null` to clear it, stored in `.orq/config.json`. The text is cut to one line, control characters (including C1, zero-width and bidi ones) are removed, and it is at most 500 characters; `config set goal` prints the stored value, and `"goal": null` in the file reads as no goal. While it is set, `orq wait` (on `done`, and on exit 4 when there is no plan file) and `orq plan archive` add `goal: <text>` and a `next:` line saying the goal is still open and what to do, and `orq status` prints `goal: <text>` after the `plan:` line (the `plan:` line itself is the running plan's goal). If the config cannot be read after an archive, `orq plan archive` adds `note: config unreadable: <why>` and still exits 0. With no goal set the output does not change. Real orchestrator threads finished one plan, reported and ended their turn although the user's goal was much larger; nothing told them the goal was still open.

### Changed

- The playbook tells the orchestrator to store a goal larger than one plan, to ask the user once whether a stale goal still stands, to send the open points of later parts to `orq ask`, and not to end its turn at Finish while `orq` prints a `goal:` line: it plans the biggest gaps next, from the previous integration branch in a mode that does not merge.

## [0.4.0] - 2026-11-14

### Added

- A project can bound its own threads: `orq config set cap <n>` (without `--machine`) in the project, `null` to remove it, stored in `.orq/config.json`. A project then fills at most the smaller of the machine cap less every active lease and its own cap less its own leases, so two projects on one machine can be limited separately. The project cap counts units, reviews and decisions of that project. `orq status` shows `project_cap=` and `project_leases=`, and says so when the project cap is the limit in force, as does the `waiting:` line of `orq wait`. The machine `cap` works as before.

### Changed

- A worker that reports `BLOCKED` or `NEEDS_CONTEXT` is told once, in the same thread, that unfinished work is not a blocker, with its own reason quoted: continue and commit, or report again and name the one thing it needs and where it looked. Only a second report reaches the orchestrator as a judgment. In two real runs 30 of 38 judgments were such reports, and many were only unfinished work. The message shares the one-per-launch budget of the "nothing committed" message. The ledger records it as `unfinished` with a new `stop` field; `orq stats` counts it under `stopped`, and work that passes afterwards is not a first pass.

## [0.3.2] - 2026-11-14

### Changed

- The playbook now says where an orchestrator's rules come from (the user's messages, the repository's instruction file, the playbook) and forbids adding its own. In two real runs the orchestrators had read rules out of a handoff document and their own notes: a `git` wrapper that blocked worktree removal and made gates fail, a private copy of the kit, a three-thread ceiling, acceptance criteria nobody asked for, and whole plans of report-only units. After ten hours one run had 121 commits that existed only on that machine.

## [0.3.1] - 2026-11-14

### Added

- `orq worktree prune [--dry-run]` removes the worker worktrees of units that are already integrated in the running plan. Since 0.3.0 that happens at integration; this covers units an older `orq` integrated, and a removal that did not happen. Same limits: a plain `git worktree remove`, so a worktree with uncommitted or untracked files is kept, and no branch is deleted.

### Fixed

- The removal of an integrated unit's worktrees (0.3.0) let git decide what is untracked from the repository's own config. With `status.showUntrackedFiles=no` set there, by the user or by a worker, a worktree holding untracked files was removed with them. Untracked files now always count, as they already did at `orq plan archive`.

## [0.3.0] - 2026-11-14

### Added

- A worker whose turn ends with nothing committed is told to continue in the same thread, once per thread, before anything counts as a gate failure. In two real runs one gate in four failed only for this reason, and almost every such worker committed on its next turn. The ledger records it as `unfinished`; `orq stats` counts it under `no-commit`.
- `orq plan check` says how parallel the units still to run are, and warns when they form a single chain.
- The worktrees of a unit's threads are removed as soon as the unit is integrated, instead of at `orq plan archive`. Branches are kept, and a worktree with uncommitted or untracked files is never removed. In one real run 162 worktrees (13 GB) had piled up inside a single plan.
- `orq init` says when a pnpm or bun project has no `node_modules` in its root (`share: none (node_modules is not installed in the project root: …)`), and detects sharing again on the next `orq init` once it is installed. An empty `share` list is no longer kept as if it were a choice; `share null` still turns sharing off.

### Changed

- `orq unit retry <unit>` after `gate could not complete` gates the same commit again instead of starting a new worker. `--tier N` still starts a new worker.
- The message for a turn that ended without a commit now also names the way out when nothing needs to change (`BLOCKED` with the reason).
- The work order template tells the worker to finish in one turn.

### Fixed

- A gate no longer fails with `workDir exists and is not a worktree` when a step started by a killed gate still writes into `.orq/gate/<unit>`: it runs in a directory beside it.

## [0.2.0] - 2026-11-13

### Added

- A unit continues after a provider failure: the next worker starts from the commits the failed one left, with a hand-over note, and the gate judges all of it. A failed decision thread is retried on up to two other models, and a failed review is replaced on another model.
- A thread T3 keeps as running but that stays quiet for twice `stallMinutes` is given up and the unit continues on another model.
- `settle:` lines in `orq wait` and the command `orq settle [--all]` name the threads that are finished for good, so the orchestrator can settle them in T3.
- Plan field `setup: false` on a unit skips `checks.setup` in that unit's gate.
- `orq plan check` warns when a unit's evidence runs a file outside the repository or under `.orq/`.
- A `note:` in `orq status` and `orq wait` when the `cap` override is above what the machine computes.
- Worker, review and decision worktrees link `node_modules` from the main checkout in pnpm and bun projects (config key `share`, unit field `share: false`). npm and yarn projects are never linked: `npm ci` was tested to empty a linked directory.
- A `providers:` line in `orq init`, `orq sync` and `orq status`: usable, disabled in T3, disabled by you, cooling.
- Routing prefers, within a tier, models with a better first-pass record for the job class, and tries a model that keeps failing a class last.
- A `playbook:` line in `orq wait` and `orq status` when the kit changed since the orchestrator read the playbook, so running orchestrators update themselves.
- `orq plan check` and `orq wait` refuse a `plan.json` that dropped units the ledger knows; `orq plan archive` handles that case.
- `orq stats [--all] [--json]`: per-model launches, provider failures, gate results, first passes and stops from the ledger, plus tier, instance and time totals.

### Changed

- A thread status from T3 that this version does not know is treated as running, with a note, instead of failing every poll.
- Playbook: before planning, the orchestrator asks once, at most five questions that change what gets built, each with the answer it will assume.
- Playbook: the orchestrator writes no record files of its own, a replacement orchestrator resumes with `orq wait`, and evidence must run what is in the repository.
- Work orders state that the worker implements directly and that standing coordinator rules (delegate, wait for approval, hold) do not apply to it; a missing code search tool is never a reason to stop; the status word is one of the four, in English.
- Playbook: pick the lowest job class that can do the work, with reading and surveying in the cheapest class; the orchestrator leaves `cap`, `perInstanceLimit` and `pollSeconds` alone.
- Feedback after an attempt that committed nothing tells the worker to do the work itself and commit.
- `pollSeconds` has a floor of 5.

### Fixed

- A gate directory left by a killed gate no longer ends the unit with `gate could not complete`.

## [0.1.2] - 2026-11-13

### Added

- `orq ask`: a worker's question, or a product decision the request does not settle, is answered by the strongest enabled model instead of waiting for the user. On by default (`questions=auto`); `orq config set questions user` turns it off. What that model must not decide (destructive actions, spending, anything beyond the autonomy mode) is asked of the user in the orchestrator's thread, never in a worker's.
- `orq summary` lists the decisions taken without the user.
- Routing job `decide`, which picks the strongest available model first.

### Changed

- `orq review show` prints the reviewer's report indented and bounded, so a report cannot be read as an `orq` result line.

## [0.1.1] - 2026-11-13

### Changed

- `orq wait` returns `final-fail:` when the final checks fail. `done:` now always means the checks passed or none were configured.
- A provider failure no longer excludes the model for that unit. Other models are tried first; a lone model is retried after its cooldown, up to three provider failures.
- A `checks.setup` step is retried once. If it still fails the unit goes to the orchestrator as `setup failed` and is not sent back to the worker; `orq unit retry` gates the same commit again.
- `orq unit drop` refuses a unit that others depend on, and a queued unit whose dependency was dropped goes to the orchestrator.
- The paste stub runs `orq init` in the project root and says what to do when the kit or Node is unavailable.
- Playbook: one row per `judgment:` reason, separate rows for the `idle:` forms, a bound on fix units after a failed final check, tiers of unknown models are settled once, and an open accepted finding blocks an automatic merge.

### Fixed

- The gate kills a step's process group when the step succeeds too, so a step cannot leave a background process running.
- Replies from `t3` larger than 1 MiB no longer fail the poll.
- A symlinked work order is rejected by `orq plan check`.
- `note:` lines can no longer push a decision line out of the `orq wait` output.
- `orq unit retry integration` runs the final checks again after a `final-fail`, so narrowing `checks.full` can finish a run.
- A full machine cap no longer hides a unit that no model can take.
- A unit held back only by a provider instance's concurrency limit waits for a slot; it used to end the wait as `idle`.
- When other projects hold every machine slot, `orq wait` keeps waiting for one. It used to return `idle` at once, sometimes with the wrong reason, so an orchestrator calling it again would spin.

### Added

- A `note:` and `wanted_tier=` in `orq status` when a unit runs on a lower tier than its job asked for.
- `orq plan archive` removes worker and review worktrees (`orq/*` branches) with plain `git worktree remove`; worktrees with uncommitted or untracked files are kept and reported, and no branch is deleted.

## [0.1.0] - 2026-11-13

### Added

- Repository foundation: license, contributing guide, code of conduct, security policy, issue and pull request templates, CI workflow.
- `orq` CLI entry with a command table and the `help`, `--version` and `probe` commands.
- Machine probe that computes how many agent threads may be active, with a config override.
- Path helpers and state-file utilities: durable atomic JSON writes, JSON-lines append and read that tolerate and repair a torn tail, `appendLine` that is safe without a caller-held lock, and a file lock (`lib/lock.mjs`) based on owner liveness with a guarded takeover.
- `probe` reports the reason for each bound and note, rejects unknown options, and honours a validated `cap` override that still respects instance limits.
- T3 Code adapter (`lib/t3.mjs`): the only module that talks to the `t3` CLI, with output validation that detects drift in its JSON.
- Capability registry: merges what T3 reports, harvests proven instance and model pairs from thread history, tracks failures with exponential backoff, and never overwrites tiers set by the user or the orchestrator.
- Job routing by class and tier (`playbook/routing.json`), with a different-family preference for review and explicit results when nothing is routable.
- Dated, optional suggestion files for model tiers (`playbook/suggestions.json`) and tools (`playbook/tools.json`).
- Capability slots (judge, memory, code index, git host) resolved from a catalog, each ending in a built-in path that needs nothing installed.
- Commands `init`, `sync`, `route`, `model add`, `tier set`, `config get|set` and `plan check`.
- Plan validation: schema, dependency cycles, work orders confined to `.orq/`, and path overlap between units that could run in parallel.
- Quality gate (`lib/gate.mjs`): judges exactly the committed bytes between two full commit SHAs, checks changed files against a unit's writable and forbidden paths, and runs setup, evidence and scoped checks in a fresh detached worktree with hooks and fsmonitor disabled.
- Diff scan that flags skipped or focused tests, placeholders, deleted or weakened test files, and changes to a file the evidence command names. Flags never fail the gate on their own.
- Integration merge (`lib/integrate.mjs`): merges gated commits one at a time into an integration worktree, skips what is already merged, and aborts cleanly on the first conflict.
- Scheduler: `orq wait` launches ready units as slots free, counts only active threads against a machine-wide cap, gates finished units in detached processes, merges passed units into an integration branch, and returns to the orchestrator only for `done`, `judgment`, `blocked`, `idle` or `timeout`.
- Unit ledger as an explicit state machine over an append-only event log; leases as the machine-wide, heartbeated record of running threads, also used to recover a launch interrupted by a crash.
- Failure ladder: a failed gate first goes back to the same thread, then to a fresh thread one tier up with the failed model excluded, then to the orchestrator. Provider failures relaunch on another model.
- Plans can grow after they finish; final checks are tied to an integration head and re-run when it moves.
- Commands `wait`, `status`, `unit retry|drop`, `review start|show` and `summary`.
- Playbook: the paste stub (`BOOTSTRAP.md`), the orchestrator's operating loop (`playbook/ORCHESTRATOR.md`), work-order and review-order templates, and an example plan, with tests that enforce their size budgets and that they name only real commands.
- Rerouting away from a failing provider instance: a unit avoids any instance that already failed for it, two failures in a row cool the whole instance down for every project, a completed thread marks its instance alive again, and `orq status` lists the instances that are cooling.
- `orq plan archive`: each request gets its own plan, ledger and integration branch. The archive is crash-safe: the project is frozen while it runs and nothing is deleted until the archived ledger matches the live one.
- Gate feedback carries the failing step's output. A worker whose report starts with `BLOCKED` or `NEEDS_CONTEXT` goes to the orchestrator without a gate, and the same commit is never gated twice for one unit.
- `orq version` and `orq update [--to <tag|sha>] [--check]`: move an installed kit to the latest tagged release without moving backwards unless told to; `orq init` prints the kit commit.
- Documentation: how it works, scheduling, command reference, provider terms, and a worked example profile.
- `evidence-target-changed` is no longer raised for a test file the unit added itself.
- `orq instance list|disable|enable`: a local switch that keeps automated threads off a provider instance T3 reports as available. `sync` never overwrites it.
- CI pins `actions/checkout` and `actions/setup-node` by commit SHA and runs on pushes to `main` and on pull requests.
- A gate that dies without a result reports the last line it logged, for unit gates and the final gate. The log of an earlier gate run is never read as the reason.
