# Commands

Run `orq` as `node ~/.t3orq/kit/bin/orq.mjs`. Project commands act on the current directory and its `.orq/`.

| Command | Purpose |
|---|---|
| [`init`](#init) | Set up this project: detect T3, slots and checks |
| [`sync`](#sync) | Merge `orchestrator_capabilities` output into the registry |
| [`instance`](#instance) | List provider instances, or keep one out of automated use |
| [`model add`](#model-add) | Add a model a provider does not list |
| [`tier set`](#tier-set) | Correct a model's tier |
| [`route`](#route) | Show which models a job class routes to |
| [`config`](#config) | Read or change project or machine settings |
| [`plan check`](#plan-check) | Validate `.orq/plan.json` |
| [`plan archive`](#plan-archive) | Put a finished plan away so the next request starts a fresh one |
| [`wait`](#wait) | Run the plan until something needs the orchestrator |
| [`inbox`](#inbox) | Leave a message for the orchestrator's next `orq wait` |
| [`status`](#status) | The plan, slots and one line per unit |
| [`unit`](#unit) | Retry or drop a unit after judgment |
| [`review`](#review) | Start or read a review of the integrated result |
| [`ask`](#ask) | Get a decision from the strongest enabled model instead of the user |
| [`stats`](#stats) | Which model did well: launches, gates, first passes |
| [`summary`](#summary) | Write the pull request body |
| [`ship`](#ship) | Continuous mode: ship the head that passed the final checks as its own pull request |
| [`settle`](#settle) | List finished threads to settle in T3 |
| [`worktree prune`](#worktree-prune) | Remove the worktrees finished work left behind |
| [`probe`](#probe) | Print the machine cap and why |
| [`version`](#version) | Print the `orq` and kit versions |
| [`update`](#update) | Move the kit to a release |
| [`watchdog`](#watchdog) | Keep orchestrator threads working and pump every project; install the 1-minute schedule |
| [`pump`](#pump) | One headless poll for every registered project no `orq wait` runs in |
| [`env-report`](#env-report) | Versions, schedules and disk of this machine, and drift against its peers |
| `help` | List commands (also `--help`, `-h`, or no arguments) |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | Error; the message follows `orq:` on stderr |
| 2 | Usage error: unknown command, unknown option or missing argument |
| 3 | `init` or `ask` was run inside a worker thread |
| 4 | Refused or nothing to do: invalid plan, no route, tier owned by the user, unit busy, review not possible, update refused |
| 5 | Another `orq wait` is running for this project (for `ship`: a wait, an archive or another ship) |

## init

`orq init`

This command records the `t3` binary and its version. It resolves the capability slots from commands on `PATH`, and detects check commands from the project files. It adds `.orq/` to the repository's local exclude file. Checks you have set, even to `null`, are never overwritten.

```
t3=<version|missing> cap=<n> kit=<sha|unknown>
slots: judge=<name> memory=<name> code-index=<name> git-host=<name>
checks: setup=<cmd|none> full=<cmd|none>
autonomy=<draft|review-fix|review-fix-merge|continuous|unset> questions=<auto|user>
share: <paths>|none[ (<why not>)]
registry: <n> instances, <n> models, synced <n>h ago|never
providers: <n> usable (<ids>); <n> disabled in T3 (<ids>); <n> disabled by you (<ids>); <n> cooling (<ids>)[; <n> no models listed (<ids>)]
next: pipe orchestrator_capabilities JSON to "orq sync"
```

The `next:` line appears when the registry has never been synced or is more than 12 hours old. `init` (and `sync`, which starts each session) records which playbook the orchestrator has read, per orchestrator thread: `playbooks: {<T3CODE_THREAD_ID>: {kit: <sha12>, hash: <16 hex>, at}}` in `.orq/config.json` (the hash of the running kit's `playbook/ORCHESTRATOR.md`; `kit` only when the kit is a git checkout; a caller without a thread id uses the shared record `_`, and the single `playbook` record of the previous version still counts for it). At most 10 records are kept, the most recent. Each orchestrator thread is compared with its own record, so one orchestrator's `init` does not silence the line for another. Running `init` again re-records it and changes nothing else. Exit 3 with `this thread is a worker started by orq; follow your work order` when a lease exists for the calling thread.

## sync

`orq sync < capabilities.json`

This command reads JSON on stdin: either the `orchestrator_capabilities` result, or `{"capabilities": <that result>, "tools": [<tool names>]}`. It merges providers and models into the registry and harvests models proven by completed threads in this project. With `tools`, it also resolves the MCP-based slots. Tiers set by you or the orchestrator are never overwritten. Instances you disabled stay disabled. When the payload names the orchestrator's own model (`inheritedProviderInstanceId` and `inheritedModel`), it is recorded in `.orq/config.json` as `orchestrator: {instance, model, threadId}` (`threadId` from `parentThreadId`, the caller's own thread), so `orq ask` called from that thread knows when no stronger model exists. A payload without those fields removes the record.

```
+instances: <ids>
-instances: <ids>
enabled: <ids>
+models: <n>
unavailable: <n>
synced: <n> instances (<n> enabled), <n> models (<n> confirmed)
providers: … (as for init)
usage: <instance> <used>% <window>[ resets <iso time>]|down|stale|unreadable; …   (see status)
inferred: <keys> — set with: orq tier set <key> <1-4>
```

When T3 reports [account usage](scheduling.md#account-usage), `sync` prints the `usage:` line (see [status](#status)). Lines with nothing to report are left out. `inferred:` lists at most 8 keys, then `+<n> more`. Exit 2 when stdin is empty or over 8 MiB. Exit 1 when the JSON is invalid or the capabilities look truncated.

## instance

`orq instance list | orq instance disable <id> [--until <time>] | orq instance enable <id> [--until <time>]`

`list` prints one line per instance:

```
<id> on|off-user|off-t3[ until=<iso time>] models=<n>[ cooldown_until=<iso time>]
```

`off-t3` means T3 reports the instance disabled or did not report it. `off-user` means you disabled it, and `sync` never changes that. The switch is stored for the machine, so it applies to every project that uses this kit. `disable` and `enable` print `instance <id>: disabled by user` or `instance <id>: enabled`.

`--until <time>` (an ISO time such as `2026-11-27T10:00Z`, or a duration from now: `90m`, `6h`, `2d`) keeps the switch until then and flips it after: `disable codex-2 --until 6h` is off now and routable again in 6 hours, `enable claudeAgent --until 2026-11-27T18:00Z` is on until then and off by the user after. The line adds `until <iso time>, then enabled|disabled by user`, and `list` shows `until=` while it is ahead. A plain `disable` or `enable` clears it. This replaces cron jobs that flip instances from outside orq (a script that runs `orq instance enable <id>` at a set time, or one that turns a provider's instances off and on again around a date): run `orq instance disable <id> --until <time>` once per instance and remove the cron line. A model filter (`excludeModels`) has no `--until`; set it and clear it with `orq config set --machine`.

## model add

`orq model add <instance> <model> [--tier N]`

Adds a model to an instance that lists none, such as an agent that reports `models: []`. Prints `added <instance>::<model> tier=<n> (<source>)`.

## tier set

`orq tier set <instance>::<model> <1-4> [--by user|orchestrator]`

Prints `tier <key> = <n> (<by>)`. `--by` defaults to `orchestrator`. A tier set by `user` outranks one set by `orchestrator`, which outranks one that was suggested or inferred. When the current tier has a higher source, it prints `unchanged: <key> is set by <source>` and exits 4.

## route

`orq route --job <class> [--author-tier N] [--author-family F] [--json]`

Lists the eligible models in the order `orq` would use them:

```
1 <instance> <model> tier=<n> family=<family> confirmed|unconfirmed[ free][ below-tier][ over-limit][ score=<rate|-> n=<attempts>][ demoted][ headroom=<n>%]
```

`headroom` is what is left of the fullest usage window that binds the model, when T3 reports [account usage](scheduling.md#account-usage).

`review` and `fix` need the author's tier, and `review` also needs the family. If the project has integrated units, the values come from the ledger: the highest tier, and the family of every launch of every integrated unit (for `review`, only of the units no review covered yet: see [review](#review)), except launches proven never to have run (`launch-never-ran`, see [unit](#unit)) (a launch that recorded none takes its model's or instance's family from the registry, else `unknown`). `review` never lists a model of unknown family or one sharing any part of an author's family (a composite family such as `a+b` is each of its parts); when no other is usable it exits 4 with `none blocked=family … reason="no usable model outside the author families (<families>); a review never runs on its author's family"`. Exit 4 with `none blocked=<excluded|cooling|limit|mixed|empty> retry_at=<iso time|-> reason="<why>"` when nothing is eligible. When every model at the job's tier is cooling down for long, the best free tier below is listed instead (`below-tier`), and `plan` and `decide` list a model over its instance's concurrency limit (`over-limit`) rather than none: see [Routing](scheduling.md#routing).

## config

`orq config get [--machine] | orq config set [--machine] <key> <value>`

`get` prints the config as JSON. `set` prints `<key> = <value>`. The value `null` clears `autonomy`, `cap` (machine or project), `goal`, a check, or a scheduler key (`pollSeconds`, `stallMinutes`, `gateConcurrency`, `leaseTtlMinutes`, `finalTimeoutMinutes`, `unitTimeoutMinutes`, `finalDebounceMinutes`: back to its default). `pollSeconds` is at least 5. `share` is a comma list of repository-relative dependency directories (`node_modules, apps/shop/node_modules`) that worktrees link from the main checkout, or `null` to turn sharing off; `orq init` detects it when the key is absent or an empty list (so a project whose dependencies were not installed yet is detected once they are; the `share:` line then reads `none (node_modules is not installed in the project root: install there once, then run "orq init" again)`): every git-ignored `node_modules` up to 4 levels deep, not inside another one, whose lockfile (next to it or at the root) is pnpm's or bun's; npm, yarn and lockfile-less projects are never shared, whatever `share` says, and `.venv`/`vendor` only when listed explicitly. The init line then reads `share: <paths>`, or `share: none (<why>)` when a `node_modules` was found but cannot be shared. Setting it rewrites `orq`'s block of anchored lines (`/node_modules`) in the repository's `info/exclude`, so a link is ignored even where `.gitignore` says `node_modules/` (a pattern that matches directories only, not symlinks); only paths git already ignores get a line, and a path git tracks files under is refused (`share: "<p>" has tracked files; only untracked, ignored directories can be shared`). See [Shared dependency directories](how-it-works.md#shared-dependency-directories). `autonomy` is `draft`, `review-fix`, `review-fix-merge` or `continuous` (see [Autonomy modes](how-it-works.md#autonomy-modes)); only `continuous` changes what `orq` itself does: the final gate rolls while units still run, and `orq ship` ships each head that passed (see [ship](#ship)). `questions` is `auto` (the default: `orq ask` lets the strongest enabled model decide) or `user` (every question goes to the user). `cleanup` is `true` (the default) or `false`: see [Cleanup](how-it-works.md#cleanup); `false` keeps the removal of a unit's worktrees at integration and at archive as in 0.9.0 (a plain `git worktree remove`, which keeps any worktree with uncommitted or untracked files) and turns the sweep in `orq wait` off. `shipMode` is `push` (unset or `null`: the default) or `pr-squash`: see [ship](#ship). `install` sets the dependency line orq puts in every worker, review and decision order of a pnpm project: unset (or `null`) suggests the plain `pnpm install`; `off` suggests nothing (the order or the project's own docs say how to install); any other string is the project's own install command, quoted exactly (use it when an install must run with a private `HOME` or data directory, so a worker never touches real user data).

| Scope | Keys |
|---|---|
| project (`.orq/config.json`) | `autonomy`, `base`, `cap`, `checks.setup`, `checks.unit`, `checks.full`, `pollSeconds`, `stallMinutes`, `gateConcurrency`, `leaseTtlMinutes`, `finalTimeoutMinutes`, `unitTimeoutMinutes`, `finalDebounceMinutes`, `questions`, `share`, `goal`, `cleanup`, `shipMode`, `install`, `backlog`, `depCache` (`false` keeps this project out of the install cache and store: see [Gates on a machine](scheduling.md#gates-on-a-machine)) |
| machine (`~/.t3orq/config.json`) | `cap`, `perInstanceLimit`, `usageThreshold` (1-100, default 100: see [Account usage](scheduling.md#account-usage)), `usageThresholds` (one JSON object `{"<instance pattern>": <1-100>}`, per-instance thresholds, first match wins), `freeModels`, `excludeModels`, `decisionOnly`, `instanceFamilies` (see [Machine routing policy](scheduling.md#machine-routing-policy)); `t3Home` is recorded by `sync`, `pressure`, `protect`, `peers`, `storage`, `storageRoots` (each one JSON value: see [Machine pressure, protected services and peers](scheduling.md#machine-pressure-protected-services-and-peers)), `gateCap`, `gatingCap`, `gatePriority`, `depCache` (see [Gates on a machine](scheduling.md#gates-on-a-machine)), `quotaSource` (one JSON value: see [Real account quota](easycli-quota.md)) |

`checks.unit` runs in every unit's gate after the evidence. `checks.full` runs once on the integration head.

Every gate step (`checks.setup`, the evidence, `checks.unit` or `checks.full`) gets `ORQ_GATE` in its environment: `unit` in a unit's gate, `final` in the final gate. A unit's gate also gets `ORQ_BASE_SHA`, the commit the unit's work is judged against, `ORQ_UNIT_JOB` (its job class), and `ORQ_CHANGED_FILES` and `ORQ_DELETED_FILES`: absolute paths to files listing, one repository-relative path a line, the files the unit added, copied, modified or renamed (the new path) and the files it deleted (including the old path of a rename), from the diff of the base to the unit's commit. The lists are removed when the gate ends. Neither list is set for a unit with job `fix` (it fixes what the whole suite fails), when the diff cannot be computed, or when a changed path contains a newline: a command that scopes its tests must then run them all. The final gate gets `ORQ_GATE=final`; once a head has passed it (`green`), it also gets `ORQ_BASE_SHA` set to that head and the two lists for what changed since, so `checks.full` may narrow itself (with neither it runs whole); orq's own variables are never passed down from the environment orq runs in. A `checks.unit` that runs only the tests related to the unit's change, and everything when a file was deleted (a deleted module's tests are not related to anything left):

```
orq config set checks.unit 'if [ -s "$ORQ_CHANGED_FILES" ] && [ ! -s "$ORQ_DELETED_FILES" ]; then tr "\n" "\0" < "$ORQ_CHANGED_FILES" | xargs -0 vitest related --run --passWithNoTests; else vitest run; fi'
```

`tr`/`xargs -0` keeps paths with spaces whole.

A scoped unit run that fails tests the integration head already failed is still excused as below (its failures are a subset of the head's, and its failure count is no higher).

`cap` exists in both scopes. With `--machine` it is the machine-wide cap, as before. Without it, it is this project's own optional limit (a positive integer; `null` removes it): the project's threads (units, reviews, decisions) never exceed it, and the machine cap still applies to all projects together. A value that is not a positive integer is refused (`orq: cap must be a positive integer, got <value>`, exit 1). See [The cap](scheduling.md#the-cap).

`goal` is the project's standing goal, for work larger than one plan. Set it with `orq config set goal "<sentence>"`; `null` clears it (a config file that holds `"goal": null` reads as no goal). The value is cut to one line (whitespace runs, including newlines, become one space) and control characters are removed. It must not be empty and is at most 500 characters (`orq: goal must be at most 500 characters, got <n>`, exit 1). `set` prints the stored value. If `orq plan archive` cannot read the config after archiving, it prints `note: config unreadable: <why>` and still exits 0. While it is set, `orq wait`, `orq plan archive` and `orq status` print it (see below).

`backlog` (one JSON value, `null` clears it) is where a starving `continuous` plan takes its next units: `{"source": "github-issues", "labels": [..], "parity": "even"|"odd"|null, "excludeLabels": [..], "exclude": [..], "authors": [..], "max": <n>}`. `labels` is required and not empty: label only the issues you vetted as implementable on this machine (a config saved without labels still loads, but its backlog adds nothing and says so in a note). `parity` keeps only even or odd issue numbers (two machines on one repository take one each); an issue must carry every one of `labels` and none of `excludeLabels`; issues with sub-issues or the issue type `Epic`, titles that start with an epic marker (`[Epic]`, `Epic:`, `[Tracking]`, `Meta:`, `Umbrella:`, plural or any case), and issues with a label other than the vetting `labels` that names `epic`, `tracking`, `meta`, `umbrella`, `needs-owner`, `owner`, `blocked`, `on-hold`, `question`, `discussion` (the whole label or a word of it, split on punctuation and `-`, singular or plural, any case) or a word of `exclude`, are never taken; a vetting label that itself names one of those words is refused; `authors` lists the author associations taken (default `OWNER`, `MEMBER`, `COLLABORATOR`); `max` caps the units one refill adds. See [Starvation and the backlog](scheduling.md#starvation-and-the-backlog).

## plan check

`orq plan check [--json]`

Prints `plan ok: <n> units, order: <ids>`, or one `error: <problem>` line per problem and exit 4. The lines before `plan ok` include `machine free slots <n>, ready now <m>`: this machine's cap less its live leases (or the project's own `cap` less its leases, when lower), against the units not yet started whose deps are integrated; when `m` is at least 1 and below `n` it adds `warning: <m> units ready for <n> free slots; split the work into more independent vertical slices with disjoint paths, or append the next units` (advice, never an error; when the slots cannot be read it prints one `note:` instead). `--json` has `slots`: `{free, ready, toStart}`, or `{error}`. When three or more units are still to run, the line before `plan ok` says how parallel they are: `shape: <n> units to run, <r> can start now, longest chain <c>`, or, when every one of them waits on another, `warning: the <n> units still to run form one chain, so they run one at a time; keep a dep only where a unit needs what another commits`. `--json` carries the same warnings as the text. Before `plan ok` it prints `warning: <unit>: evidence runs a file outside the repository (<paths>); a check belongs in the repository, written by a unit` for a unit whose evidence names a file under `.orq/`, or an absolute path (`/…`, `~/…`) outside the project that is a command word or ends in a file extension; paths under system locations (`/usr`, `/bin`, `/sbin`, `/opt`, `/nix`, `/snap`, `/dev`, `/proc`, `/sys`, `/etc`, `/System`, `/Library`, `/Applications`) are not counted. A warning never changes the exit code; `orq wait` sums them up once per call in one note: `note: <n> units run evidence outside the repository (<up to 3 ids>[ +<k> more]); run "orq plan check" for the list`. `--json` adds a `warnings` array. A unit may set `"setup": false` (boolean, default `true`) to skip `checks.setup` in its own gate, and `"share": false` (boolean, default `true`) to keep its worktree and gate from linking shared dependency directories; any other value is an error. When the ledger knows units that `plan.json` no longer lists (a new request written over a plan that was not archived), `plan check` and `orq wait` refuse with exit 4: `plan.json no longer lists units the ledger knows (<ids>); this looks like a new request: restore plan.json or run "orq plan archive" first`. Adding units is fine, and so is editing the goal while the plan runs. Once the ledger's plan is finished (every unit integrated or dropped and the final gate has judged the current head), a plan.json with another goal is refused the same way: `plan.json has a new goal ("<new>", was "<old>") but the ledger's plan is finished; this looks like a new request: restore plan.json or run "orq plan archive" first`. Ledgers from before goals were recorded are not checked. `orq plan archive` then archives the ledger without that `plan.json`, leaves `plan.json` and the work orders in place for the next request, and prints `note: plan.json did not match the ledger; archived the ledger and kept plan.json for the next request`. Exit 1 when there is no plan. A plan may list the issues and pull requests it works on as `"claims": [<number>, …]` (numbers of the repository `origin` points at; any other value is an error). `plan check` registers the project in `~/.t3orq/claims/` and prints `warning: claim <owner/repo>#<n> is also claimed by the orchestrator in <path>` (another checkout on this machine) or `… by an orchestrator on <peer>` (a peer's `orq peers --self`) for each claim another orchestrator holds, before `plan ok`; a warning, never an error. Claims are read from each project's live `plan.json`, so an archived or edited plan claims nothing more. It checks the schema, job classes, unit ids, dependencies and cycles. It also checks that each work order is a file under `.orq/` of at most 40 lines, and that units which could run in parallel have non-overlapping `paths`; a unit the ledger has integrated or dropped holds no paths, so a new unit may reuse them.

## plan archive

`orq plan archive`

Each request gets its own plan, ledger and integration branch. This moves the current plan's state (`plan.json`, `ledger.jsonl`, `units/`, `orders/`, `reviews.json`, `summary.md`) into `.orq/archive/<planId>/`, removes the integration worktree when it is clean, and keeps the integration branch. It also runs the [cleanup](how-it-works.md#cleanup) over the worker, review and decision worktrees (every worktree on an `orq/*` branch, including leftovers of earlier plans): uncommitted work is saved under `.orq/salvage/`, then the worktree is removed, and it prints `removed <n> worker worktrees, freed <size>` and one `saved uncommitted work of <branch> to <file>` line per patch. A new file over 256 KiB is named in the patch, not saved, and the line says how many. A worktree it keeps (locked, a thread still holding a lease or at work in T3, work over the salvage cap, a repository or an initialized submodule inside it) gets a `note: kept worktree <path>: <why>` line. An `orq/*` worktree no ledger of this project names is left alone. It asks T3 for the project's threads once; when that fails it falls back to a plain `git worktree remove`. The worktree of a dropped unit is left alone (its thread may still be working there); the sweep of the next `orq wait` removes it once T3 shows the thread stopped. With `cleanup: false` the removal is a plain `git worktree remove`, which keeps a worktree with uncommitted or untracked files. No branch is ever deleted. Config, memory and capabilities stay. The next `plan.json` starts a new plan cut from the configured base.

It refuses, with exit 4, while anything is in flight: a unit that is running, blocked, gating or passed but not merged, a running gate or review, a running `orq wait`, or an integration worktree with uncommitted changes. Units that were never integrated do not block it; it lists them in a note.

```
archived: plan <planId> (<n> integrated, <m> not) -> .orq/archive/<planId>/
integration branch kept: <branch>
```

When a standing goal is set (see [config](#config)), two lines follow the others: `goal: <text>` and `next: the goal is still open: plan its next part now and call "orq wait"; run "orq config set goal null" only when nothing of it is left to build`.

While an archive is in progress the project is frozen: it writes `.orq/archiving.json` first, and every other command that touches plan state refuses until the archive finishes. If it was interrupted, run it again; nothing is deleted until the archived ledger matches the live one. If it can never finish, its error says how to unfreeze: deleting `.orq/archiving.json` keeps whatever plan state is still under `.orq/` in use.

## verify start|status|wait

Run explicit additional verification on an immutable commit, including a commit whose source or final gate already passed. No source unit, new commit, or valid nonempty plan is required. Initialize and sync this workspace's actual controller first. This does not change the plan's final verdict, proven status, integration head, or shipping eligibility.

Set `checks.setup` and `checks.full` to the intended setup and acceptance commands, then:

```sh
orq verify start --head <full-commit-sha> --json
orq verify wait <verification-id> --max-seconds 480 --json
orq verify status <verification-id> --json
```

`start` defaults to the checkout's current HEAD and creates a distinct `verification-<uuid>` request. It captures the candidate SHA, checkout HEAD, setup/checks descriptor, timeout, sharing configuration and controller generation. A queued request refuses changed checkout HEAD or descriptor; finalize the inputs and create a new explicit request instead. A configuration change cannot replace a running request's captured checks.

Dispatch uses the same machine pressure checks, shared gate cap, resource claims, controller fence and admitted `gate-run` lease as ordinary gates. A held request stays queued. `wait` drives admission and collection, yielding after the requested time (default 480 seconds); call it again for the same request to continue waiting. A process that exits without a receipt is reported `unknown`, retained, and never silently retried. `status` is read-only. Workers cannot start verification.

Each request keeps its record and a separate receipt/raw-output directory in `.orq/verifications/`, plus its unique checkout allocation. These never overwrite original unit, final-head or previous verification evidence. Plan archive refuses pending or uncertain verification; completed verification records and output remain readable after archive. Source unit IDs cannot use the reserved `verification-` prefix. A durable pre-spawn claim prevents a lost caller from dispatching the same request again. `verify wait` returns 0 for a pass, 1 for failed/no-evidence checks, and 4 when still queued/running or unknown. A verification pass is evidence for that exact head and descriptor, not a source review or a release authorization.

Verification supplies `ORQ_GATE=verification`, `ORQ_BASE_SHA=<candidate>` and explicit empty changed/deleted file lists. It does not treat an unchanged head as permission to run all ordinary unit tests. The configured command must explicitly select the intended acceptance checks and respect the project's scope and stage policy. Additional setup runs only when its captured setup command calls for it.

## wait

`orq wait [--max-seconds N]`

This runs the scheduler for up to `N` seconds (default 480). The first line it prints is one of `message:`, `queued:`, `pending:`, `balance:`, `done:`, `final-fail:`, `judgment:`, `idle:` or `timeout:`, and in `continuous` mode also `ship-ready:`. It exits 0 for each of them. When the running kit's playbook differs from the one recorded (`orq update` moved the kit, or the project was set up by an older kit), the second line is `playbook: the kit was updated (<old kit12|unknown> -> <new kit12|unknown>); read <path of the running kit's playbook/ORCHESTRATOR.md> again now, then run "orq init"`. When threads orq started are done for good and still unsettled in T3, the next line is `settle: <threadId> <threadId> …` (at most 20 ids, then `+<n> more`); notes and detail lines follow. See [Scheduling](scheduling.md#what-orq-wait-returns). When a standing goal is set (see [config](#config)), the `done:` line is followed by `goal: <text>` and `next: the goal is still open: finish this plan as the playbook says, run "orq plan archive", then plan the next part and call "orq wait" again in this same turn`. Exit 4 when the plan is invalid or uses the reserved unit id `integration`. When there is no plan file and a goal is set, the `no valid plan` error on stderr is followed by `goal: <text>` and `next: the goal is still open: plan its next part, run "orq plan check", then call "orq wait"`; an invalid plan that exists gets the error alone, since its units may be in flight. Exit 1 when no usable `t3` is recorded. Exit 5 when another `orq wait` holds this project, except that a waiting message is delivered first.

Before anything else, when `.orq/inbox.md` (see [inbox](#inbox)) is not empty, `orq wait` moves it to `.orq/inbox-read/<iso time>.md` and returns at once, exit 0, with the first line `message: from the user, through orq inbox; read it and follow it before anything else` followed by the file's lines as written (its `## <iso time>` headers included). It prints at most 60 of them; a longer message ends with `… <n> more lines in .orq/inbox-read/<file>`. Each message is delivered once. This happens with or without a plan, and while an archive is unfinished; while the scheduler runs, a message that arrives is returned on its next poll. Delivery takes the project lock, so two calls never deliver the same message and a message appended meanwhile is never lost. When `.orq/inbox.md` is tracked by git it is not delivered (it may have come in a commit, not from the user): the file stays and `note: .orq/inbox.md is tracked by git, so it may not come from the user; not delivered` is printed once per call (after the error, when the call then fails).

In `continuous` mode two lines are added and `done:` means more:

- `ship-ready: <green12> passed the final checks; <k> units not shipped yet; run "orq ship --title <conventional title> --body-file <summary file>"` when the latest head that passed the final checks is not shipped yet; `k` counts the units integrated since the last ship up to that head. It comes after `pending:` and `judgment:` lines and before anything else.
- While units integrated since the last ship are unshipped, `orq wait` fetches origin's base (at most every 5 minutes across calls, kept in `.orq/sync.json`, 60 s timeout) and, when it has commits the integration head lacks, merges that commit into the integration branch itself (a merge commit in the integration worktree, never a rewrite; a `synced` event with `from`, `to` and `base`; `note: merged origin/<base> (<sha12>) into the integration branch at <head12>; the final checks run on it`). The merged head contains origin's base, so once its final checks pass `orq ship` fast-forwards the base to it; origin is not merged again until that head has its final verdict. A merge that conflicts is aborted, recorded once per origin sha (`sync-conflicted`, with the files) and tried again only when origin moves: `note: origin/<base> (<sha12>) conflicts with the integration branch in <files>; a unit with job "fix" has to merge it`. A head origin's base moved past gets no `ship-ready:` line (`orq ship` would refuse it); `orq wait` keeps working with a note, and when the merge conflicted and nothing else is open it prints `ship-blocked: <green12> passed the final checks, but origin/<base> moved past it[ and merging it conflicts in <files>]; append a unit with job "fix" that merges origin/<base> into the integration branch`.
- `final-fail: <head12> fails the final checks while units are still open; <failures>; details in .orq/units/integration/head-<head12>.json` once per failing head while units are still open. Printing it records a `final-noted` event, so the same head is not reported again; a later final run on a newer head may report again. A `final-fail:` once every unit is in reads as in the other modes.
- `done:` only when every unit is integrated or dropped and the integration head is shipped (or nothing was integrated).

## inbox

`orq inbox <text> | orq inbox - < text`

Appends a message for the orchestrator to `.orq/inbox.md`, under the project lock, and adds `.orq/` to git's exclude file as `orq init` does: a header line `## <iso time>`, then the text (the arguments joined by spaces, or stdin with `-`). It prints `inbox: queued for the next "orq wait"` while an `orq wait` runs (a live process holds `.orq/runner.lock`) and exits 0; empty text is exit 2. With no `orq wait` running the message is still queued, and it prints `not delivered: no orq wait is running; queued for the next "orq wait"`, then one line about the orchestrator thread `orq sync` recorded: `woke orchestrator thread <id> to run "orq wait"` when T3 shows it not at work (it is sent a short message to run `orq wait`), `note: orchestrator thread <id> is at work; it reads the message at its next "orq wait"` when it is (a message to a running thread waits for its turn to end), `note: could not wake orchestrator thread <id>: <why>`, or `note: no orchestrator thread is recorded …`. Nothing is sent when `orq inbox` runs in the orchestrator thread itself. The thread is woken at most once every 5 minutes (`.orq/inbox-wake.json` records the last wake, under the project lock, so two senders at once wake it once): a later message in that time prints `note: orchestrator thread <id> was woken in the last 5 min; not woken again`. A supervisor's watchdog may keep a directory `<T3ORQ_HOME>/watchdog/<name>/` with a `path` file naming the project root; while such a directory for this project also holds a `hold` file, nothing is sent and it prints `note: not waking orchestrator thread <id>: watchdog <name> holds it (remove its hold file to resume)`. Without such directories nothing changes. A message sent to the orchestrator's thread waits until its turn ends, which can be hours; `orq wait` returns at least every 8 minutes, so its next call delivers the message (see [wait](#wait)). `orq status` prints `inbox: <n> message(s) waiting` while it is not empty. `orq plan archive` leaves `.orq/inbox.md` and `.orq/inbox-read/` in place.

## status

`orq status [--json]`

```
plan: <goal> (<planId>|not started)
goal: <text>   (only when a standing goal is set)
playbook: the kit was updated (…); read <file> again now, then run "orq init"   (only after a kit update)
inbox: <n> message(s) waiting   (only while .orq/inbox.md is not empty)
integration: <branch> head=<sha> base=<sha>
ship: green=<sha12|none> shipped=<sha12|none> ships=<n>[ synced=<base12>-><head12>][ sync-conflict=<base12> in <files>]   (continuous mode only)
cap=<n> active=<n> blocked=<n> gates=<n> machine_leases=<n>[ expired_leases=<n>][ project_cap=<n> project_leases=<n>]
starving: <n> free slots, <m> ready since <iso time>   (continuous mode, only while the last poll found fewer startable units than free slots)
pressure: load=<x>/core[ cpu=<n>% io=<n>% mem=<n>%][ busy=<n>%][ mem_level=<n>] ok|HELD, nothing new starts: <reasons>[, for <n> min]
protect: <name> ok|recovering|FAILING (<why>), …   (only with machine `protect`)
peers: <host> ok|HELD free=<n>/<cap> load=<x>/core …[ protect=failing]|<host> stale (status <n> min old)|<host> unreachable (<why>); …[; least loaded with room: <host>]   (only with machine `peers`)
providers: … (as for init)
usage: <instance> <used>% <window>[ resets <iso time>]|<group> <used>% <window>[ resets <iso time>], …|down|stale|unreadable; …   or   usage: no T3 provider cache in <dir>
worktrees: <n> on orq branches[; <k> salvage patches in .orq/salvage/ (kept 30 days; past 7 days, at most 100)]   (only when there are any)
<unit> <state>[ attempt=<n>][ model=<key>][ tier=<n>][ wanted_tier=<n>][ continued][ rerouted=<from>-><to>(<reason>)][ thread=<id>][ flags=<kinds>][ <reason>]
authors: max_tier=<n> family=<family>
cooling: <instance> until <iso time>, …
note: cap covers threads orq started; threads started by hand are not counted
```

Two notes flag work `orq` did not make; they are advice and never stop anything, and `orq wait` prints them once per call. `note: <n> thread(s) in this project run without an orq lease (started outside orq): <ids>; start work only as orq units` names T3 threads at work in the project that hold no lease, are on no `orq/` branch and are not the recorded orchestrator thread (nor the thread running the command). `note: .orq/ holds <n> file(s) orq did not write: <names>; orq status and the ledger are the record` names entries of `.orq/` that are neither the kit's own files nor `plan.json`, `orders/`, `capabilities.json` and `memory.md` (at most five names each, then `and <k> more`). Both come before the last note.

The machine cap follows the memory left (`orq wait` resolves it again on every poll); an explicit machine `cap` overrides it without a note. When the project sets its own `cap`, the cap line ends with `project_cap=<n> project_leases=<n>` (this project's live leases), and when that cap leaves fewer free slots than the machine cap does, a line `note: project cap <n> is the limit in force: <k> slots free for this project, <m> under the machine cap <c>` comes before the last note. `--json` has `projectCap` (null when unset) and `projectLeases`. The `goal:` line is the standing goal from the project config; the `plan:` line and `--json` `plan.goal` are the running plan's own goal. A line `ask: decision <n> running thread=<id> model=<key>` follows the `authors:` line for each decision thread still running, then `abandoned: thread <id> of unit <u> holds a slot until it ends` for each thread `orq` gave up on whose lease still counts against the cap (`… is quiet in T3; its slot is free` once T3 has shown no update for it for twice `stallMinutes` after it was given up). The `usage:` line shows [account usage](scheduling.md#account-usage) as T3 reports it, also between plans: per instance its fullest window, `down` (T3 reports it in error or signed out), `stale` (the reading is over an hour old) or `unreadable`; instances with nothing to report are left out, and the line too when none has anything. When no instance has a T3 cache file it reads `usage: no T3 provider cache in <dir>`, naming the directory searched. `--json` has the reported instances as `usage` (absent when none). The `integration:`, `authors:`, `ask:` and `cooling:` lines appear only when they apply. `wanted_tier` appears when the unit was launched below its minimum tier because no model at that tier was usable. `rerouted` appears when the unit's current launch followed a provider failure on another model: the model it left, the one it runs on, and why (`limit`, `auth` or `capacity` for a [limit failure](scheduling.md#failure-ladders), else how the thread ended). The `worktrees:` line counts the worktrees on `orq/*` branches other than the integration worktree, and the patches the [cleanup](how-it-works.md#cleanup) saved; it shows no size, since summing it reads every file. It is printed between plans too.

## peers

`orq peers [--json] | orq peers --self`

Prints this machine's `pressure:`, `protect:` and `peers:` lines as `orq status` does (`--json`: `{held, since, reasons, pressure, protect, peers}`), asking each peer whose cached answer is due. `--self` prints this machine's own status as one JSON object and publishes it in `~/.t3orq/peers/self.json`; it is what a peer runs here over ssh. Its `claims` lists the plan claims of every project on this machine that ran `orq plan check` (`<owner/repo>#<n>`, read live, not kept in the file); a peer keeps only strings of that shape. `orq status --json` carries the same under `machine`.

## usage

`orq usage [--refresh] [--json]`

Prints the real quota of each account, read from EasyCLIProxyAPI on this machine or from the snapshot a peer published, and the instance each maps to: `quota: from easycli|peer <host>, <n> min old`, then one line per account, `<provider> <account> -> <instances>|no instance[ plan=<plan>]: <window> <n>% left (resets in <time>), …[ credits=<n>]` (`no windows read` when the provider's usage could not be read). EasyCLI is asked when its last try is 5 minutes old (`--refresh`: now). With nothing read it prints `quota: none read (<why>); routing uses T3's usage readings and refusals`. `--json` prints the snapshot (`null` when none). Always exits 0. See [Real account quota](easycli-quota.md).

## unit

`orq unit retry <id> [--tier N] | orq unit drop <id> | orq unit reconcile-authors [<id>]`

`retry` moves a `failed` unit back to `queued` and clears its attempts, its excluded models and its provider failure count. `--tier` sets a minimum tier (1-4). It prints `retried <id>: queued[, minimum tier <n>]`, with `, continues from the work left by <key>` when the unit was judged for provider reasons and no `--tier` is given (the next worker then continues that work). A unit that failed because `checks.setup` failed goes back to `gating` instead, to gate its branch again; it prints `retried <id>: its branch will be gated again`. `--tier` is refused for such a unit (exit 1), since no new worker runs. A unit that failed with `gate could not complete` is gated again the same way and prints the same line, unless `--tier` is given: then it is queued for a new worker. `orq unit retry integration` runs the final gate again when it could not complete, when its setup failed, or when its checks failed (`final-fail:`); it uses the current `checks.full`. In `continuous` mode it looks at the head the last final run started on, and counts that head's starts only.

`drop` removes a unit from the run and prints `dropped <id>`. If its thread was running, a note says it keeps running in T3. Dropping is refused, with exit 4, while the unit is being gated or merged, and while a unit that is not dropped depends on it: `cannot drop <id>: <ids> depend on it; drop them first, or remove "<id>" from their deps in .orq/plan.json`.

`reconcile-authors` finds launches that count as authors although their provider never ran. For every launch in the ledger with a T3 thread (of `<id>` only, when given), it reads the thread with `t3 thread show` and the launch's branch with git. The proof is all of: the thread is `failed`, `cancelled` or `interrupted`; T3 reports its `worktreePath` as null; its latest 20 messages are fewer than 20 and are only the orders sent to it (no reply); its `runCount` is known and no larger than the number of those orders; no run T3 lists has a `startedAt` or an `executedModel`; and the launch branch is missing or still at the commit it started from. For each proven launch it appends `launch-never-ran` (unit, launch number, key, thread id and the evidence) and prints `never ran: <unit> launch <n> <key> (thread <id>): no longer an author`; other launches print `kept: <unit> launch <n> <key>: <why>`. The key then stops counting as an author of the unit, unless another launch of the unit that is not proven idle used it or continued its work. Existing events are never changed, and running it again adds nothing new. When T3 cannot show a thread nothing is concluded for that launch and it exits 4 (`<n> threads could not be read from T3`) after recording the others. `orq wait` records the same event by itself when it sees a launched thread stop with that proof.

## review

`orq review start [--order <file>] | orq review show [<n>]`

`start` needs at least one integrated unit. A review covers the integrated units no running or completed review covers yet (each review records its `units`; a review recorded before 0.26.0 covers the units integrated up to its head; when every integrated unit is covered, all of them are reviewed again). It routes job `review` on the author's tier and on the families of the authors of the units it covers: the reviewer is of none of them, never an author's family. When no model is outside all of them, it splits the units into batches, units with the same author families together, so that every batch has a reviewer, and starts one review per batch; each such review's order ends with `Review scope:` and one `- <unit>: branch <branch> (<base>..<head>)` line per unit it covers, and its line ends with ` units=<ids>`. A unit no model can review even alone (its own authors span every family) is named in `none blocked=family units=<ids> retry_at=- reason="no usable model outside the author families (<families>) of units <ids>; a review never runs on its author's family"`; the other batches still start. It exits 4 when any batch did not start (no reviewer of another family, or the route's own `none` line for that batch), 0 when all did. Each review starts a thread on the integration head, on branch `orq/<planId>/review-<n>`, with the order file as its first message. The order file defaults to `.orq/orders/review.md`, must be under `.orq/orders/`, and is at most 40 lines. It prints `review <n>: thread=<id> model=<key> head=<sha>`. When no model is eligible it prints the same `none …` line as `route` and exits 4.

`show` reads the latest review, or review `n`. It prints `review <n>: running`, or `review <n>: completed` followed by the reviewer's last message, quoted: each line indented two spaces, control characters removed, at most 300 characters per line and 40 lines (the last then says `… <n> more lines`). A failed review (its thread ended failed, cancelled or interrupted) is replaced at once on another model, with the same order and head, and prints `review <n>: failed on <key>; replaced by review <m> on <key> (thread <id>)` (exit 0); the failed review's lease is released. At most two replacements are made for one review; after that, or when no other model is free, it prints `review <n>: failed; run "orq review start" again` and exits 4.

## ask

`orq ask [--unit <id>] [--max-seconds N] < question | orq ask --show [<n>]`

Gets a decision without the user. The question is read from stdin (required, at most 16 KiB; exit 2 otherwise). The orchestrator acts on the first line printed (at most 160 characters after the word). Up to 29 lines of the deciding model's reasons follow it, each indented two spaces and cut at 160 characters, with control characters and Unicode line breaks removed, so no line of the reply can pose as an orq line. The exit code is 0 for every outcome below; only usage errors (exit 2) and the worker guard (exit 3) exit otherwise.

| First line | Meaning |
|---|---|
| `answer: <decision>` | The deciding model decided. Act on it. |
| `escalate: <question>` | The deciding model says only the user can decide (data loss, money, publishing beyond the autonomy mode, a secret). Ask the user in your own thread. |
| `escalate: no decision (<why>)` | No decision was made: `no model: <reason>`, `no free machine slot`, `start failed on <key>`, `the decision thread failed`, `the reply had no ANSWER or ESCALATE line`, `no usable t3; run "orq init"`, `no checkout to read: …`, `decision <n> never started`, `decision <n> is not in this plan`, `no decision in this plan`, or the first line of any other error (an unreadable `.orq/` file, an archive in progress). Ask the user in your own thread. |
| `user: questions are set to user` | `questions` is `user`. Ask the user. No thread is started. |
| `self: you run on the strongest enabled tier; decide it yourself` | The caller is the thread `orq sync` recorded (`T3CODE_THREAD_ID` equals the recorded thread id) and its model has a tier at least as high as every enabled model. No thread is started. |
| `pending: decision <n> still running; run "orq ask --show <n>"` | `--max-seconds` (default 300) passed while the decision thread runs. |

The decision thread routes job `decide`: tier 4, strongest first. When no tier-4 model exists, or all are cooling down or at their limit, the strongest free model decides instead (its key and tier are recorded and shown in the summary); `no model` means nothing at all is routable. When a decision thread fails, or does not start, the next `decide` candidate is tried (the failed models are excluded and their instances avoided), at most 3 threads per ask within `--max-seconds`; each try is a record in `.orq/asks.json`. Only then does it print `escalate: no decision (<last reason>; tried <key>, …)`. It holds a machine lease while it runs. When every slot is held it waits for one within `--max-seconds`, then prints `escalate: no decision (no free machine slot)`. Its first message is `playbook/templates/decision-order.md`, then `## Question (data)`, `## Plan (data)` (goal and decisions, when a plan exists) and, with `--unit`, `## Unit (data)` (id, title, paths and the work order; an unknown id is exit 2). Each section's text is inside a code fence longer than any backtick run in it, so a heading or a rule inside a question cannot change the order's rules. It runs on the integration head on branch `orq/<planId>/ask-<n>` once the plan has started, else on the configured base on branch `orq/ask-<n>-<time>`. The decision's number and branch are reserved in `.orq/asks.json` (status `starting`, with `branch`) before the thread starts, so concurrent asks never share a branch or a lease, and the [cleanup](how-it-works.md#cleanup) removes its worktree by that exact branch. `.orq/asks.json` records each decision (`starting`, `running`, `answered`, `escalated` or `failed`, with the model's key and tier), and `orq plan archive` moves it with the plan; a decision still running then gets a `note: decision <n> is still running in thread <id>; its outcome will not be recorded` line.

`--show` looks at decision `n` (default: the latest) once and prints the same lines; it records an outcome only once. A decision still `starting` prints `pending:` until its asker's deadline, then `escalate: no decision (decision <n> never started)`. A decision that is not in `.orq/asks.json` (for example archived) prints `escalate: no decision (decision <n> is not in this plan)`. Exit 3 inside a worker thread, as for `init`.

## maint

`orq maint install [--dry-run] | orq maint keep [<project>...] | orq maint prune [--dry-run]`

`install` installs or updates this machine's maintenance entries for the kit's `maint/tmp-churn.sh` (hourly), `maint/disk-clean.sh` (every 6 hours) and `orq maint prune` (every 30 minutes, logged to `~/.t3orq/maint.log`), then runs [`orq watchdog install`](#watchdog) (every minute). Every entry runs through one shim, `~/.t3orq/bin/orq-maint`, which `install` rewrites to name the kit and the `node` it ran from (falling back to `node` on `PATH` when that one is gone); no entry names the kit itself. After a kit upgrade or move, running `orq maint install` again is the whole upgrade of the schedules. The entries are launchd agents `com.t3orq.tmp-churn`, `com.t3orq.disk-clean` and `com.t3orq.prune` in `~/Library/LaunchAgents` on macOS (calendar times only, no `RunAtLoad`, low-priority I/O), cron lines marked `# orq-maint` on Linux. The minute is derived from the host name, so machines do not clean at the same minute. It is idempotent: it replaces only its own entries. A cron line without the marker that runs a `disk-clean.sh`, `tmp-churn.sh`, `wt-prune.sh` or `gate-nm-prune.sh` is kept and listed in a `note:` line, to remove by hand; a launchd plist with the same label that `orq` did not write is copied to `<file>.bak-<time>` first. When `crontab -l` fails for any reason but "no crontab", nothing is written. The entries pass `PATH`, `T3ORQ_HOME` and `T3CODE_HOME` as they are when you run it (run it from a shell where `t3` reaches this machine's T3 server). `--dry-run` prints what it would write and changes nothing.

`prune` runs, for every orq project on the machine (each `orq plan check` registered and each a lease or gate lease names; a project mid-archive is skipped with a line), the cleanup of [`orq worktree prune --force`](#worktree-prune) (left out for a project with `cleanup: false`) and the [cache prune](how-it-works.md#cleanup) of idle gate checkouts (30 minutes), preserved gates (120) and worker worktrees whose threads stopped (30), and then the project's npm [install store](scheduling.md#gates-on-a-machine) (`.orq/deps/`): an entry past the newest 4, unused for an hour, that no checkout links any more. It prints `<time> maint prune <project>: <line>` per result, `<project>: not pruned: <why>` for a project that failed, and nothing else changes; `--dry-run` prints `<time> maint prune would prune <project>` per project and changes nothing. With `~/.t3orq/maintenance.hold` present it prunes nothing. A worker thread cannot run it.

`keep` prints, one per line, the paths a cleanup must not remove: every project an orq lease or gate lease names, the worktree of every leased thread, and the worktree of every T3 thread at work in those projects and in the projects named, each as written and by its real path. It exits 1 when anything is uncertain: an unreadable lease or gate lease, a project whose threads cannot be listed, a leased thread whose worktree is not known. Both scripts then delete nothing.

Gates and workers keep their temp files off `/tmp`. Each gate step runs with `TMPDIR`, `TMP`, `TEMP` and `ORQ_TMP` set to `.orq/tmp/<unit>-<attempt>` in the project (gitignored with the rest of `.orq/`), removed when the gate ends, pass or fail; those variables do not change a check-reuse receipt. A worker's order ends with its own dir, `.orq/tmp/<unit>-a<attempt>`, and the `export` line to use it, since T3 starts threads with its own environment. A unit's dirs are removed when it integrates, or when it was dropped, no lease names it and T3 shows none of its threads at work (the cleanup in `orq wait`); a gate dir a killed gate left goes once nothing in it changed for a day and no lease names its unit. `orq wait` starts the cleanup run (at most once an hour) when a disk is low and also when `/tmp` is a tmpfs with 80% or more of its inodes in use.

Both scripts share `maint/protect.sh`. They compare real paths (a symlinked alias cannot bypass a rule) and never delete: a kept path, anything under it or holding it; a path matching a glob in `~/.t3orq/maint-skip` (one per line, for example a rollback copy of a T3 home), anything under it or holding a match; a git repository or worktree, or anything holding one (a cleanup root inside a repository is not searched at all; a literal `maint-skip` entry that is a symlink protects its target); a file a process holds open, works in, maps or was started with (`/proc/*/cmdline`; `ps` on macOS), a unix socket bound by path (`/proc/net/unix`), or a directory with any of these in it. Neither removes worktrees or checkouts: `orq wait` and `orq worktree prune` remove those orq made, knowing their leases and saving uncommitted work first.

**`maint/disk-clean.sh`** removes, at the lowest I/O priority (`ionice -c3`/`taskpolicy -b`), top-level entries of the temp roots owned by the user and, with everything inside, idle for `AGE` minutes (default 180; `/var/tmp`, which by convention keeps files longer, `VAR_TMP_AGE`, default 360), with no socket, FIFO or device file at any depth, and not named as a session or runtime dir (`tmux-*`, `systemd-*`, `.X*`, `.ICE*`, `.font*`, `snap*`, `ssh-*`, `PostgreSQL.*`, `*.sock`, `com.apple.*`, `launchd*`, T3's `effect-proxy-*` spawn proxy, `t3*`, `tsx-*`, `claude-*`, `node-compile-cache*`, `v8-compile-cache*`, `.com.google*`, `vscode-*`); a permission error deletes less and is counted in its log line (`denied=<n>`), never fatal, plus Docker build cache older than a day and dangling images (never tagged images, containers or volumes). `DRY=1` prints what would go and changes nothing. **`maint/tmp-churn.sh`** deletes files idle for `AGE` minutes (default 120) inside temp roots that never go idle as a whole: `claude-<uid>`, `node-compile-cache`, `tsx-<uid>`, `playwright-*` under `/tmp` and `$TMPDIR`, `~/.cache/node-compile-cache` and `~/.cache/agent-tmp`. A root is searched only when it is a real directory (not a link) the user owns, and never across filesystems. Neither script follows a root reached through a symlink, except the platform temp aliases (`/tmp`, `/var/tmp`, `/private/tmp`, `/dev/shm`, and on macOS a `$TMPDIR` whose real path is exactly the user's system temp dir, `getconf DARWIN_USER_TEMP_DIR` under `/private/var/folders/`); any other root, a `$TMPDIR` that is a link included, must resolve to itself, and a glob match that is a link to elsewhere is skipped. When a root's filesystem has 90% (`EMERGENCY`) or more of its inodes in use, files idle for 10 minutes (`EMERGENCY_AGE`) go too. Both log one line to `~/.t3orq/maint.log`. Deletion is done by `find -P` walking the validated root, never by a path string, so a root swapped for a link after the checks deletes nothing. `MAINT_TEMP_ROOTS` and `MAINT_CHURN_ROOTS` are for tests only: honored with `ORQ_MAINT_TEST=1` and every root inside `ORQ_MAINT_TEST_AREA` (a directory in a system temp dir); set any other way, the script deletes nothing and exits 2. `orq wait` never passes them to its cleanup run.

## settle

`orq settle [--all]`

Lists the threads `orq` started that are done for good and that T3 reports as not settled, one per line: `<threadId> unit <id> integrated|dropped|replaced`, `<threadId> review <n>` or `<threadId> decision <n>`. It prints `nothing to settle` when there are none, and exits 0. `--all` also covers the archived plans under `.orq/archive/`. T3 has no CLI command to settle a thread: the orchestrator settles each listed id with its `t3_thread_organize` tool (`action: "settle"`). It calls `t3 thread list` once, outside any lock. `orq plan archive` prints `settle: run "orq settle --all"` when archived plans leave such threads.

## worktree prune

`orq worktree prune [--force] [--dry-run]`

Removes the worker worktrees of every integrated unit of the running plan: the same removal `orq wait` starts when a unit is integrated, done one worktree at a time and waited for. Use it for units an older `orq` integrated (before 0.3.0 nothing was removed until `orq plan archive`), or when a removal at integration did not happen. It runs a plain `git worktree remove`, with no time limit: a worktree with uncommitted or untracked files, or a locked one, is kept and reported in a `note: kept worktree <path>: <git's message>` line, files git ignores go with the worktree, and no branch is deleted. It picks worktrees by branch: every worktree checked out on a launch branch of an integrated unit, wherever it is. Worktrees of units that are not integrated, of a thread that still holds a lease, the integration worktree and gate checkouts are not touched. It prints `removed <n> worktrees of integrated units`, or `nothing to prune`, and exits 0. `--dry-run` prints one `would remove <path>` line per worktree and removes nothing. It takes no lock; a worktree that `orq wait` is removing at the same moment may be reported as kept, and is gone on the next run. Exit 3 inside a worker thread, as for `init`; exit 4 while an archive is unfinished.

`--force` runs the [cleanup](how-it-works.md#cleanup) that `orq wait` runs, on everything it covers, including the worktrees of earlier, archived plans and gate leftovers, and waits for it. It asks T3 for the project's threads once; when that fails it removes nothing by force (a plain `git worktree remove`, which keeps a dirty worktree, and a dropped unit's worktree stays). It prints `removed <n> worker worktrees[ and <g> gate checkouts], freed <size>`, one `saved uncommitted work of <branch> to .orq/salvage/<file>` line per patch and one `note: kept worktree <path>: <why>` line per worktree it kept, or `nothing to clean`, and exits 0. With `--dry-run` it prints `would remove <path>` per worktree and gate directory, and `would keep <path>: <why>` for one the run would keep for want of a safe patch, and changes nothing. One run starts no new removal once it has none left; `note: <n> more to remove; run it again` only appears after a sweep inside `orq wait` hit its time budget. When another cleanup holds `.orq/cleanup.lock` it prints `note: another cleanup is running; it removes what is left`.

## share repair

`orq share repair [--dry-run]`: a one-off fix for the links pnpm wrote into the main checkout's shared `node_modules` through a worktree that linked it (before pnpm projects stopped being shared), which dangle once that worktree is removed. A link is rewritten, relative and by an atomic rename from a fresh temporary name, only when its target lies in a known orq checkout (a registered worktree on an `orq/*` branch, a directory beside one, or `.orq/gate/`), under a shared path that is gone there or links to the main checkout's directory, and the same entry exists in the main checkout, is not the link itself and resolves; a link that changed since it was read is left alone. A shared directory reached through a symlink, or outside the project, is refused. It refuses to run while a thread or gate of the project runs; under the machine lock, briefly, it checks that and writes `.orq/share-repair.json` (its pid and start time), which thread and gate reservations of this project respect until the walk ends (other projects never wait; a gate held back reports `share repair in progress`). The mark lasts while its process runs with the same start time; it is ignored once that process is gone, or after an hour when no start time can be read, and a repair removes only its own mark. Refusals: `share repair: refused: <n> threads and <m> gates of this project are running; run it when none is` and `share repair: refused: another repair of this project is running`. `--dry-run` changes nothing and runs anyway. Output: `repaired <n> links` (or `would repair`), up to 5 examples, `skipped <n>: <why>` per reason and `refused <path>: ...`. Nothing runs it on its own.

## ship

`orq ship [--title <text>] [--body-file <path>]`

Continuous mode only; in any other mode it refuses with exit 4: `ship: runs only in continuous mode (autonomy is <mode>); "orq config set autonomy continuous" turns it on`. It ships the latest integration head that passed the final checks (`green`) when it differs from the last shipped head, and prints `nothing to ship: …; run "orq wait"` (exit 0) otherwise. The base branch is the config `base` without a leading `origin/`; the remote is `origin`.

0. When the first free ship branch already holds the head and its pull request was merged on the host (by hand, squashed), it records the ship and prints `recorded <sha12> as shipped: <pr url> was merged on the host`, nothing pushed.
1. `git fetch origin <base>`. When origin's base already has the head's exact content (a squash merge of it), it records the ship and prints `recorded <sha12> as shipped: <base> on origin already has its content`, nothing pushed. Otherwise, unless `origin/<base>` is an ancestor of the head, it refuses with exit 4: `ship: <base> moved on origin; append a fix unit that merges origin/<base> into the integration branch`.
2. It pushes the head to `orq/<planId>/ship-<n>` (`n` counts the ships of this plan; see below) and opens a pull request against the base with `gh pr create`. Title: `--title` (one line, at most 72 characters; the orchestrator writes a conventional-commit title); without it, the title of the first unit in this ship without its leading `#<n>` issue refs or its id, plus ` and <k> more` when there are more, cut to 72 characters. Body: the `--body-file` text (a path relative to the project), then a line for each issue the shipped units' titles start with (`#<n>` refs before the first word): `Closes #<n>` once every unit of the plan naming it is in the head being shipped, `Refs #<n>` before; then `Final checks passed on <sha12>.`. Plan, ship and unit ids appear only in the branch name. A title (given or made) or body that credits a tool or model for the change (🤖, `generated with`/`by <model>`, `written`/`prepared`/`authored`/`orchestrated`/`reviewed` `with`/`by <model>`, a `Co-Authored-By:` or `Assisted-by:` line naming one, `built`/`made` `using`/`with Claude Code`, `<model> responding on behalf of`), an over-long or multi-line title, or an unreadable body file is refused with exit 2 before anything is pushed. An open pull request on that branch and head, left by an interrupted ship, is reused.
3. It fast-forwards the base on `origin` with a plain push of the head (never forced: git refuses a non-fast-forward). The host marks the pull request merged once its head is in the base; `orq ship` polls `gh pr view` for up to 30 seconds. When the push is refused (a protected base), it merges the pull request on the host with `gh pr merge --merge`, or `--squash` when the repository allows no merge commits; `orq wait` merges the base back into the integration branch. Otherwise it never merges the pull request itself, so no merge commit lands on the base; when the host has not marked it merged by then, the ship is recorded anyway and a line `note: <pr url> is not marked merged yet; GitHub marks it once it sees the push, nothing to do` follows.
   With `shipMode` `pr-squash` (for a repository that forbids direct pushes to the base) it never pushes to the base: it only runs `gh pr merge <pr url> --squash` (never `--admin`, never `--delete-branch`), then polls as above. When the host refuses, it fails with exit 1: `ship: <pr url> is open, but the host refused to squash-merge it: <gh error>; fix that, or merge it on the host, and run "orq ship" again (it reuses or records the pull request)`. The squash commit is not in the integration branch, so `orq wait` merges the base back, as after a host merge.
4. It records a `shipped` event and prints `shipped <sha12> as <pr url>: <k> units`. When commits between origin's base and the head still credit a tool or model in their message (integrated before orq removed that), a line `note: <n> commits still credit a tool or model (<sha12>, …)` follows; it never stops the ship.

The base moves by a direct fast-forward push, so the host's checks on the pull request do not run before it does: `checks.full` is the gate. Only a head whose final run passed ships: a head with any other verdict is refused with exit 4 (`ship: <sha12> has no passing final checks (verdict <v>); set checks.full …`). `orq config set autonomy continuous` is refused while `checks.full` is not set, and `checks.full` cannot be cleared while the mode is `continuous`. The `checks.full` command that run used stays in the ledger. The ship branch is the first `orq/<planId>/ship-<n>` from the next number on that is free on `origin` or already holds the head; a pull request is reused only when it is open and its head is the head being shipped. `orq ship` holds the runner lock (the one `orq wait` and `orq plan archive` hold), so it refuses with exit 5 while either runs or another ship does, and a head that is not later in the integration order than the head shipped before is refused with exit 4 before anything is pushed (the order comes from every `integrated` event in the ledger, so a plan switched to `continuous` midway works).

Every failure prints one line naming the step that failed and the way out, with exit 1: a failed fetch or branch push ships nothing; a failed `gh pr create` names the pushed branch; a failed base push that the host also refuses to merge names the open pull request (running `orq ship` again reuses it, or records it once merged on the host). git and `gh` run outside every lock.

## summary

`orq summary [--out <file>]`

Writes the pull request body to `.orq/summary.md`, or to another `.md` file directly under `.orq/`. The body has these sections: goal, decisions, decisions taken without you (answered `orq ask` decisions: question → answer and the model; omitted when there are none), a unit table, evidence results, final checks, reviews, and units not done. It prints `summary: <file> (<n> lines)`. Exit 4 when the plan has not started.

`orq summary --plan <planId>` prints the summary of an archived plan and writes nothing.

## stats

`orq stats [--all] [--json]`

Counts, per model, how the runs went, read from the ledger. Events count for the model the unit was last launched on. Columns: `launched`; `done` (thread ended completed); `prov-fail` (thread ended any other way, a failed start included); `gate-pass` and `gate-fail`; `first-pass` (the unit's first gate result was a pass or no-evidence on attempt 1, on a launch that did not continue another worker's commits); `no-commit` (a gate failure because the worker committed nothing, or a turn that ended empty and was told to go on); `stopped` (the worker reported `BLOCKED` or `NEEDS_CONTEXT`, counted for each report: the first one, told to go on, and a later one that went to judgment); a unit told to go on either way has no first pass; `continued` (launches that took over the commits of a worker whose provider failed). The `--json` object also has `integrated` per model. Above the table: plans, units, integrated, dropped and failed units, wall-clock minutes (first to last event per plan, summed), worker minutes (launch or feedback to thread end), launches per tier and per instance. Rows are most-launched first, at most 40. `--all` adds every archived plan of this project. Prints `no runs recorded` when the ledger is empty.

## probe

`orq probe [--json]`

Prints `cap=<n> cores=<n> mem_gb=<n> load1=<n> reasons="<why>"`.

## version

`orq version`

Prints `orq <package version> kit=<sha|unknown>[ tag=<tag>]`. `orq --version` prints the package version alone.

## update

`orq update [--to <tag|sha>] [--check]`

This fetches the kit's `origin` and moves the kit checkout to the highest `vX.Y.Z` tag, or to `--to`, which must be a full 40-hex commit SHA or an existing tag. It refuses, with exit 4, when the kit has local changes, is not a git checkout, has no release tag yet, or its origin cannot be reached.

It does not move backwards on its own. When the target is not ahead of the current commit, for example a development clone that is past the latest tag, it refuses and tells you to pass `--to`. With `--to` it moves anyway and prints `moved (not a fast-forward): <old> -> <new>` in place of `updated:`.

The kit's origin is trusted and tags are not signature-checked. The commit pinned in the stub is the trust anchor; `update` is a convenience.

```
updated: <old sha> -> <new sha>[ (<tag>)]
review the changes: git -C <kit dir> log --oneline <old>..<new>
running orchestrators are told on their next "orq wait"
```

With `--check` it changes nothing, works even when the kit has local changes, and prints `update available: <old> -> <new>[ (<tag>)]` or `would move (not a fast-forward): <old> -> <new>`. Either way, it prints `up to date at <sha>` when there is nothing to do.

## watchdog

`orq watchdog tick [--dry-run] | orq watchdog install [--dry-run]`

`tick` looks after the orchestrators a supervisor lists in `~/.t3orq/watchdog/<name>/`: `path` (the project), `thread` (its orchestrator thread), `start.txt` (its start message; `OLD_THREAD` stands for the thread a fresh one takes over), and optionally `title`, `hold` (leave it alone) and `remote` (it runs on another host, whose own tick looks after it). A directory without `thread` is skipped. For each one it prints a line and appends it to `~/.t3orq/watchdog/log`:

| The orchestrator thread | What the tick does |
|---|---|
| at work (`queued`, `preparing`, `starting`, `running`) | nothing |
| `failed` | starts a fresh orchestrator thread from `start.txt` on another account than the failed one, writes its id to `thread` |
| ended, with the project's `goal` set or an undelivered `orq inbox` message | sends one nudge (`nudge.json` records it and the progress mark: the archived plans and `.orq/wait-stamp`, which every `orq wait` call and poll writes, also one that returns a message or finds no plan; ledger writes do not count, since `orq pump` makes them while the orchestrator may be dead) |
| still ended 8 minutes or more after the nudge, the wait stamp and archive unchanged | starts a fresh orchestrator thread, as for `failed` |
| ended, no goal and no inbox message | nothing |

A fresh thread takes the strongest job class that has a route (`plan`, then `implement-complex`, `implement`, `mechanical`), prefers an account no other orchestrator in the list uses, skips decision-only and small models (`fable`, `haiku`), and never repeats a route it tried in the last 2 hours (`replaced`). After 3 fresh threads in 2 hours, or with no usable model, it writes one line to `~/.t3orq/supervisor/escalations.log` (at most once per 2 hours per orchestrator) and tries again once the window has passed; it never waits for the user. `--dry-run` says what it would do and changes nothing. Right before it nudges or starts a thread it reads the folder and the thread again, and leaves it alone when a `hold` or `remote` appeared, `thread` changed, or the thread's status moved. A fresh thread that fails to start counts as an attempt: the next tick tries another route, and the 2-hour limit escalates. `--dry-run` writes nothing, not even an escalation. Two ticks never run at once (a lock in the watchdog directory).

After the orchestrators, once the watchdog lock is released, every tick runs [`orq pump`](#pump) and appends its lines to the same log (a failing pump is one line, `pump failed: <why>`). A nudge goes out at most once every 8 minutes per orchestrator, however often the tick runs.

`install` runs the tick every minute, through the shim `~/.t3orq/bin/orq-maint` it writes as `orq maint install` does (so a kit upgrade is one more install, never an edit of the job), and is idempotent: on macOS a launchd agent `com.t3orq.watchdog` in `~/Library/LaunchAgents` (the label of the earlier `watch.sh` job, which it replaces) loaded with `launchctl bootstrap`; elsewhere one crontab line tagged `# orq-watchdog`. It creates `~/.t3orq/watchdog/` for the job's log, records `PATH`, `T3ORQ_HOME` and `T3CODE_HOME` from the shell it runs in (run it where `t3` works), and on macOS checks with `launchctl print` that the job is loaded, loading a current plist again when it is not, and exits 1 when it cannot. It never writes a crontab it could not read: only `no crontab for <user>` counts as empty. It prints `note: an older watchdog job is still in crontab …` for each `watch.sh` or `keeper.sh` line; remove those by hand once the tick runs. `--dry-run` prints what it would change.

## pump

`orq pump`

For every project `orq plan check` registered in `~/.t3orq/claims/`, one after another: when its `.orq/runner.lock` is free (no `orq wait` running there), it takes the lock, runs exactly one poll of the plan (the same poll `orq wait` runs: adoption, lease cleanup, gate collection, launches, gate starts, integrations, final gate), releases the lock and goes on. It never judges: it prints no decision line, takes no inbox message, answers no pending request and asks nothing; a unit that needs judgment stays parked for the coordinator's next `orq wait`. It acts for the project's controller thread (`.orq/controller.json`), so its launches and integrations pass the same fence. A project whose lock is held, that has no valid plan, or whose controller is stopped, on another host or mid-takeover is skipped silently; a controller record that cannot be read (invalid or unreadable) is skipped before the lock is taken, with `<project>: not pumped: <why>`. Otherwise it prints `<project>: pumped, <n> launched`, then that poll's notes, each prefixed with the project path, or `<project>: not pumped: <why>`. The poll's notes are also appended to `.orq/pump-notes` (each once, at most the newest 200); the next `orq wait` prints them among its notes, or after the message it returns, and removes from the file only the ones it printed (notes past its cap wait for the next call). A pump still holding the lock after 90 seconds gets `orq pump poll still running (pid <n>); retry` from wait, ship and archive. An abandoned lease freed as quiet counts on no instance either. The pump's lock record carries `pump: true`: `orq wait`, `orq ship` and `orq plan archive` wait for it (up to 90 seconds) instead of refusing with exit 5, and `orq inbox` does not count it as a running `orq wait`, so it still wakes a stopped orchestrator. In a `continuous` plan with fewer startable units than free slots it appends `backlog` issues and queues the starvation message in the inbox, waking a stopped orchestrator (see [Starvation and the backlog](scheduling.md#starvation-and-the-backlog)). Exit 0. `orq watchdog tick` runs it every minute; it adds no service of its own.

## env-report

`orq env-report [--json] | orq env-report --peers`

Prints what this machine runs: `kit` (commit and tag, or `untagged`), `t3`, `node`, `pnpm`, `bun`, `gh`, `rtk`, `claude`, `codex`, `docker` (the first line of each `--version`, or `missing`), `playwright` (the browser builds in its cache), every `crontab -l` line and LaunchAgents name, and free bytes and inodes of the home directory, `~/.t3orq`, T3's directory and the temp directory. `--json` prints the same as one object. `--peers` runs `orq env-report --versions` on each machine in the `peers` config over ssh (it prints only `{v, versions}`: no crontab line, path or disk figure leaves a machine) and prints one line per version, `<key>: <host>=<value> | …`, ending in `DRIFT` where the machines that answered differ, then `note: <host> not read (<why>)` for each that did not. Only a peer's version strings are kept, cleaned and cut to 120 characters. Read-only. Run it weekly, before an update: update the machines one at a time, then `orq env-report --peers` again until nothing drifts.
