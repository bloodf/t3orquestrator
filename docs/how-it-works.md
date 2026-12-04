# How it works

## Two halves

| The orchestrating agent | `orq` |
|---|---|
| Reads the request and recalls memory | Counts active threads against a machine-wide cap (and a project's own cap, when set) |
| Decides how many units, their paths, evidence and job class | Routes each unit to a model by job class and tier |
| Writes the plan and one work order per unit | Launches worker threads in their own git worktrees |
| Judges failures `orq` cannot resolve | Gates every result in a clean checkout |
| Opens the pull request, runs the review, merges if allowed | Merges passed units into an integration branch |

The agent follows `playbook/ORCHESTRATOR.md`. It never writes product code itself. Every change comes from a worker, so every change passes through the gate. `orq` makes no judgment calls. When something needs one, `orq wait` returns and says what.

## The life of one request

1. **Intake.** The orchestrator recalls memory once and sizes the work. The default is one unit. It fans out only for three or more independent, substantial units.
2. **Plan.** It writes `.orq/plan.json` and a work order per unit under `.orq/orders/` (at most 40 lines each). Units that could run in parallel must own disjoint `paths`. `paths` says where a unit works; `forbidden` is what the gate refuses. `orq plan check` validates the plan.
3. **Start.** The first `orq wait` resolves `base` (from the plan, else project config, default `main`) to a commit. It records a plan id and creates the integration branch `orq/<planId>/integration`, checked out at `.orq/integration`.
4. **Launch.** Each ready unit is routed to a model and started as a T3 thread. The thread runs in a new worktree on branch `orq/<planId>/<unit>-a<attempt>` (plus `-l<n>` on a relaunch), based on the current integration head, so it sees the work its dependencies merged. The work order is the thread's first message.
5. **Gate.** When the thread completes, a detached gate process checks the commits on the worker's branch. See [The gate](#the-gate).
6. **Integrate.** A unit that passes is merged into the integration branch. First its own commits (those the integration head and every remote-tracking ref lack) lose any tool or model credit in their messages: `Co-authored-by:`, `Assisted-by:` and `Generated-by:` trailers at the start of a line whose name is a model or tool (`Claude Sonnet 5.5`, `Cursor`, `minimax-m2`) or whose address is a vendor's or a bot's (`@anthropic.com`, `@cursor.com`, an OpenAI or z.ai `noreply`, a `[bot]` or Copilot GitHub address), and `Generated with/by <model>` lines (with or without a leading 🤖). People stay, even one named Claude or with an OpenAI address. So do every other byte of the message, the tree, the author, the committer and the dates; merge commits keep their parents (mapped) and a merged tag. A rewritten commit loses its signature, which would no longer verify. A commit whose message is not UTF-8 keeps its message bytes and only gets its parents mapped. orq writes the new commits with `git hash-object`, merges the new head, and only then moves the unit's local branch to it when it still points at the gated one (never pushed; a conflict leaves the worker's branch as it was); the `integrated` event records it as `sha` and the gated head as `original`. The trees are identical, so the gate's verdict holds. A unit with nothing to drop keeps its commits. On a merge conflict the same worker is told to merge the integration head and resolve it; after two conflicts in one launch the unit returns to the orchestrator.
7. **Final checks.** When every unit is integrated or dropped, `checks.full` runs on the integration head. `orq wait` then returns `done` with `pass` or `no-evidence`, or `final-fail` with the failures. In `continuous` mode the final checks start as soon as one unit is integrated and run again on each newer head while units keep landing (see [Continuous mode](scheduling.md#continuous-mode)).
8. **Finish.** The orchestrator runs `orq summary`, pushes the integration branch, and opens a draft pull request with the git-host slot. In the review modes it reviews first (see [Autonomy modes](#autonomy-modes)). In `continuous` mode there is no single pull request per plan: every head that passed the final checks ships as its own through `orq ship`.

A request can be larger than one plan. The orchestrator then stores a standing goal with `orq config set goal "<sentence>"`. While a goal is set, `orq wait` (on `done` and when there is no valid plan), `orq plan archive` and `orq status` print it, and all but `orq status` add a `next:` line telling the orchestrator to plan the next part instead of ending its turn. It clears the goal with `orq config set goal null` when nothing of it is left to build. The `next:` line on `done` has the orchestrator finish the plan as usual, archive it and plan the next part: the biggest gaps between the goal and the code as it stands, several at once when slots are free. In a mode that does not merge, that plan sets `base` to the previous plan's integration branch, which `orq plan archive` keeps. Later parts do not go back to the user with the intake questions; their open points go to `orq ask`. A `goal:` line that a new request is not part of is put to the user once. The no-plan `next:` line appears only when no plan file exists: an invalid plan gets the error alone. With no goal set, none of this output changes.

A plan can grow. Append units to `plan.json` after `done` and call `orq wait` again. The new units run, and the final checks run again on the new head.

## Where state lives

| Path | Scope | Contents |
|---|---|---|
| `~/.t3orq/kit` | machine | The kit checkout the stub cloned |
| `~/.t3orq/registry.json` | machine | Provider instances and models, tiers, health, cooldowns |
| `~/.t3orq/leases/` | machine | One file per thread `orq` started; the cap counts these |
| `~/.t3orq/config.json` | machine | `cap`, `perInstanceLimit`, `usageThreshold`, `freeModels`, `excludeModels`, `decisionOnly`, `instanceFamilies`, `t3Home` (T3's data directory, recorded by `orq sync`) |
| `~/.t3orq/tools.json` | machine | Your own tool catalog, tried before the kit's |
| `.orq/config.json` | project | `autonomy`, `questions`, `base`, `cap` (optional), `checks`, resolved slots, scheduler settings, the orchestrator's own model |
| `.orq/plan.json`, `.orq/orders/` | project | The plan and its work orders |
| `.orq/ledger.jsonl` | project | Append-only event log; unit states are derived from it |
| `.orq/units/<id>/gate-<n>.json` | project | Gate result per attempt, with `.log` beside it |
| `.orq/integration/` | project | The integration worktree |
| `.orq/reviews.json`, `.orq/asks.json`, `.orq/summary.md` | project | Review threads, decisions taken by `orq ask`, and the pull request body |
| `.orq/salvage/`, `.orq/cleanup.json` | project | Uncommitted work saved from removed worktrees, and when `orq wait` last swept (see [Cleanup](#cleanup)) |

Set `T3ORQ_HOME` to an absolute path to move the machine state.

`orq` adds `.orq/` to the repository's local exclude file (`info/exclude` in the git directory), not to `.gitignore`. Nothing in your tracked files changes. Workers run in their own worktrees and never see `.orq/`.

### Shared dependency directories

Each worker, review and decision thread runs in its own worktree, and each gate in its own checkout. Installing dependencies in every one of them costs gigabytes per thread, so `orq` links the main checkout's dependency directories into them instead (the `share` config key). `orq init` detects only `node_modules` directories whose installer was tested safe with a link (below): bun (`bun.lock`, `bun.lockb`). `.venv`, `vendor` and other directories are never detected, since their installers are untested; they are linked only when you list them in `share` yourself. When `orq init` finds a `node_modules` it will not share, it says why: `share: none (npm projects are not shared: "npm ci" empties a linked node_modules)`, `share: none (yarn is untested)`, `share: none (pnpm projects are not shared: ...)` or `share: none (no lockfile)`. A path is linked as a symlink to the main checkout's directory only when all of these hold:

- for a `node_modules`: the lockfile next to it or at the repository root is bun's, and there is no `package-lock.json`, `npm-shrinkwrap.json` (npm: `npm ci` empties a linked directory), `yarn.lock` (untested) or `pnpm-lock.yaml` (below) there; with no lockfile at all it is not linked either. This holds whatever `share` says;
- the directory exists in the main checkout, and nothing exists at that path in the worktree (nothing is ever replaced or deleted); for a `node_modules`, a `package.json` sits next to it in the main checkout;
- no directory on the way to it is a symbolic link, neither in the commit nor in the worktree;
- git ignores the path in the worktree, so the link can never be committed. A `.gitignore` pattern with a trailing slash (`node_modules/`) matches directories only, not a symlink, so `orq` keeps anchored lines (`/node_modules`) in the repository's `info/exclude` (local, never committed, shared by every worktree), in a block between `# orq share begin` and `# orq share end`. A line is added only for a path git already ignores in the main checkout and tracks nothing under; `orq init` and `orq config set share` rewrite the block to match `share` (a dropped path or `share null` removes its line), and linking adds a missing line first. Lines outside the block are never touched, and the file is replaced atomically. Only a well-formed block is rewritten (one `begin` line, then one `end` line); with a stray, duplicated or reversed marker `orq` changes nothing and prints `note: .git/info/exclude has unbalanced "orq share" markers; left untouched` (links may then not be made until the markers are fixed by hand). A path git tracks files under cannot be shared: `config set share` refuses it (`share: "<p>" has tracked files; only untracked, ignored directories can be shared`) and `orq init` drops it with that text as a `note:`;
- the files that govern it are byte-identical in the worktree's commit and the main checkout's working tree: for `node_modules`, `package.json`, `package-lock.json`, `npm-shrinkwrap.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock` and `bun.lockb` next to it and at the repository root (other kinds have none and are linked when the rest holds);
- the unit does not opt out (`"share": false` in the plan) and its `paths` do not cover any of those files (a unit that changes dependencies installs its own).

The decision is made from git before the thread starts, and the work order then begins with `Dependencies: <paths> are linked from the main checkout. Do not install, delete or modify them; if you must change dependencies, report NEEDS_CONTEXT.` The links are made once T3 reports the worktree (it is retried for a few seconds); if that fails, `orq wait` prints `note: unit <id>: dependencies not linked: <paths> (<why>)` and the worker installs as before. The gate links into its own checkout only when no setup step will run there (`checks.setup` is unset, or the unit has `"setup": false`), under the same rules, for the commit it judges; only ignored dependency directories are linked, so the committed files it judges are still a fresh checkout. When a setup step runs, the gate's checkout is left unlinked and setup installs a private copy: the disk saving in the gate is given up rather than risk the main checkout's install (see the npm result below). Removing a worktree, the gate's checkout or a leftover gate directory removes the link, never the directory it points to.

Anything inside a directory you list in `share` yourself (for example ignored build output under `vendor`) is visible to every worker whose worktree links it and, when the gate links, to the evidence command.

The links are shared, not copied: a thread can write through its link into the main checkout's directory, and every other worktree sees the change. Workers are told not to install; nothing enforces it.

What package managers do when run in a checkout whose `node_modules` is such a link (tested by `test/share-installers.test.mjs` on macOS with Node 26.13.0, offline, with a `file:` dependency; each test is skipped when its tool is missing):

| Tool and command | Result |
|---|---|
| npm 11.20.0 `npm ci` | Destructive. It empties the directory the link points to (the main checkout's `node_modules` is left empty), then replaces the link with a directory of its own. |
| npm 11.20.0 `npm install` | Replaces the link with a directory of its own; the main checkout's directory is untouched. |
| pnpm 12.18.0 `pnpm install --frozen-lockfile --offline` and `pnpm install --offline` | Keeps the link and writes through it; files already in the main checkout's directory stay. A `.modules.yaml` recorded for another store directory or an older layout did not make it purge the directory. Other pnpm settings (for example a non-global virtual store) and other versions are untested. |
| bun 1.4.2 `bun install` and `bun install --frozen-lockfile` | Keeps the link; files already in the main checkout's directory stay. |
| yarn | Untested (not installed). |

pnpm keeps the main checkout's files, but it writes its own links into the main checkout's `node_modules` relative to the worktree's path (`node_modules/eslint -> ../../<worktree>/node_modules/.pnpm/eslint@x/...`). They work while that worktree exists and dangle once it is removed, after which every other checkout misses those packages. So pnpm projects are not shared either: a worker's order carries `Dependencies: pnpm dependencies are not linked into this worktree. Install them before running anything: <command>` (after the line for any bun paths it links), and a gate with no `checks.setup` runs that command as its setup step (unless `share` is `null`). The command is `pnpm install --frozen-lockfile --prefer-offline` in every directory up to 4 levels deep with a `pnpm-lock.yaml` and an installed `node_modules` in the main checkout (`pnpm -C <dir> ...`, joined by `&&`; a directory name that needs it is single-quoted); from a warm store it takes about a second (0.1 to 0.6 s per directory measured on a 1 GB install, ext4). A checkout an earlier version linked keeps its link: before feedback goes to a worker whose worktree still links the main checkout's pnpm `node_modules`, the link (never its target) is removed and the command runs there (the worker is told to run it when it fails); a gate checkout loses such a link before its setup step. `orq share repair` fixes links an earlier version left behind (see [Commands](commands.md#share-repair)).

That is why npm, yarn and pnpm projects are never shared, and why the gate never links when a setup step runs. A worker in a shared bun project can still write through its link (an install there writes into the main checkout's `node_modules`); turn sharing off with `orq config set share null`, or set `"share": false` on units that may install, if that is not acceptable.

Each request gets its own plan. When a request is finished, `orq plan archive` moves that plan's state into `.orq/archive/<planId>/` and keeps its integration branch, so the next request starts a fresh plan from the base branch. It also runs the cleanup below over the worker, review and decision worktrees; no branch is deleted.

### Cleanup

Every worker, review and decision thread leaves a worktree, and every gate a checkout; a long-running project otherwise fills the disk with them. `orq` removes what it made once nothing uses it, by default (`orq config set cleanup false` turns it off):

- **When.** Every poll sweeps, the one `orq wait` runs and the one `orq pump` runs for the watchdog between coordinator turns: in the poll where a unit is integrated or dropped or a head ships, and otherwise at most every 10 minutes (`.orq/cleanup.json` records the last sweep), so a unit's worktrees go as soon as it ends, coordinator or not. While a disk it writes to is under its free-space limit the sweep runs every minute and, at most every 5 minutes (`.orq/cache-prune.json`), the cache prune below runs with shorter idle times (gate checkouts 15 minutes, preserved gates 30, worker worktrees 15). Sweep and prune share one budget: no new removal starts after 60 seconds (20 in `orq pump`); what is left goes on the next poll, so a backlog never keeps `orq wait` past its own time. `orq plan archive` runs it once the plan is archived, and `orq worktree prune --force` on demand; when T3 cannot list the threads, both remove with a plain `git worktree remove` (no salvage, no `--force`). One cleanup runs at a time (`.orq/cleanup.lock`).
- **What.** Only worktrees on an `orq/*` branch that this project's current or archived ledgers, reviews or decisions name (a decision by the branch recorded with it in `.orq/asks.json`; one recorded before this, asked before its plan started, is kept): those of units that are integrated or dropped, of reviews and decisions no longer running, and of archived plans. Gate directories under `.orq/gate/` whose gate is not running, checked again on a fresh read of the ledger right before each goes. Registrations of worktrees whose directory is gone (`git worktree prune`). An archive whose files cannot be read is skipped with `note: skipped archive <name>: its files cannot be read`.
- **Never.** A branch; the integration worktree; an `orq/*` branch no ledger of this project names (another orq project in a linked worktree of the same repository, a person's own, a launch being recorded); a worktree of a unit still open; one whose thread holds a lease, or where T3 reports a thread at work (by thread, branch or path); one other than the worktree T3 recorded for its thread; one of a dropped unit until T3 shows its thread stopped (`orq unit drop` leaves it running); a locked one.
- **Uncommitted work.** Ignored dependency and framework-cache directories (`node_modules`, `.next` and the others listed in [Resource safety](resource-safety.md)) go with the worktree; any other ignored file, `dist` and `build` included, keeps it. Changes to tracked files and new files git does not ignore (renames included) are first saved as `.orq/salvage/<branch name>-<ms>.patch`, made against the worktree's `HEAD`, which is on the branch that stays: restore it with `git apply` in a checkout of that branch. A new file over 256 KiB is named in the patch header, not saved. When the patch would exceed 2 MiB, or the worktree holds a repository of its own or any initialized submodule (whose commits may exist only there), the worktree is kept and reported instead. The worktree is then removed with `git worktree remove --force`; a shared dependency link goes as a link, never its target. Patches are kept 30 days; one under 7 days old is never removed, and past 7 days at most the 100 newest stay.

**Caches.** A gate checkout under `.orq/gate/` or a preserved one under `.orq/preserved-gates/` stays as long as its [artifact lifecycle](resource-safety.md) says, each with its own dependency install. Once nothing in it (to two levels deep) changed for 30 minutes (preserved: 120), no gate of it may run (checked again right before), no process works in it or holds a file in it, and neither `.orq/config.json` nor a verification request not yet finished names it (as a whole JSON string or a path segment), its git-ignored `node_modules`, `.pnpm-store`, `.next`, `.nuxt`, `.svelte-kit`, `.turbo`, `.vite` and `.parcel-cache` directories (up to four levels deep; a link goes as a link) are removed. Source, receipts, logs and records stay. A worker worktree whose unit still waits (gating, or queued for another turn) stays too, since the gate and the next turn need its commits; once T3 shows every thread of it stopped, none holds a lease, nothing in it changed for 30 minutes and no process uses it, the same directories go from it when git ignores them (real directories only: a shared dependency link stays), and the next turn sent to that thread starts with the install line (`.orq/cache-pruned.json` records the unit). None goes while a start reservation of the unit is open (a turn being sent), checked again right before. When T3's threads or the processes cannot be listed, nothing is pruned; an empty thread list while the ledger records launches counts as unknown. `orq maint prune` does this every 30 minutes; a poll under a disk hold does it with the shorter times above.

With `cleanup: false`, a unit's worktrees are removed at integration and at archive with a plain `git worktree remove` (git keeps one with uncommitted or untracked files), as in 0.9.0, and `orq wait` does not sweep.

## Capability slots

The orchestrator uses four roles. Each one resolves to an ordered chain of tools that ends in a built-in path, which needs nothing installed.

| Slot | Used for | Built-in last path |
|---|---|---|
| `judge` | Small classification calls. It advises; it never decides a gate, merge or deletion | `self`: decide it yourself |
| `memory` | Recall at intake, retain decisions and outcomes at the end | `file`: append to and read `.orq/memory.md` |
| `code-index` | Code search before broad file reads | `search`: plain text search |
| `git-host` | Pull requests and host checks | `local`: keep the integration branch local and report it |

Candidates come from `~/.t3orq/tools.json` first, then from `playbook/tools.json`. An entry is detected by a command on `PATH` or by an MCP tool name that matches a pattern. `orq init` checks commands. `orq sync` also checks the tool names the agent passes in. `orq init` prints the first tool for each slot, and `orq config get` shows the full chains. If a tool fails, the orchestrator moves to the next one in the chain. A missing tool is never a reason to stop.

## Autonomy modes

`orq init` prints `autonomy=unset` until you choose a mode. The orchestrator asks once and stores your answer with `orq config set autonomy <mode>`.

| Mode | What the orchestrator does |
|---|---|
| `draft` | Pushes the integration branch and opens a draft pull request. You review and merge. |
| `review-fix` | Before the pull request, `orq review start` runs a reviewer on a model from another family, started once every unit is integrated or dropped so it runs alongside the final checks. Findings that come with a reproducing command become `fix` units; a second round only confirms those fixes. There are at most two rounds. Then it opens a draft pull request. You merge. |
| `review-fix-merge` | As `review-fix`, then it waits for the host's checks, marks the pull request ready and merges it. |
| `continuous` | Every integration head that passes the final checks ships as its own pull request: `orq wait` says `ship-ready:` and the orchestrator runs `orq ship`, which pushes the head to its own branch, opens the pull request and fast-forwards the base to it, while the other units keep running. The review runs every few ships instead of once per pull request (after every 5 ships or when a plan ends); its accepted findings become fix units, and a high-severity one pauses shipping until its fix ships. |

It never force-pushes, never deletes a branch, and never bypasses a required check or branch protection, whatever the mode. If the repository has no remote, the branch stays local.

## Questions

Workers and the orchestrator hit questions the plan does not settle. By default (`questions=auto`) the user is not asked: `orq ask` starts a short read-only thread on the strongest enabled model, which answers in the user's place or escalates. It escalates only what stays with the user: data loss, money, publishing beyond the autonomy mode, or a secret or intent nothing records. When the orchestrator itself runs on the strongest enabled tier, `orq ask` tells it to decide. What cannot be decided is asked in the orchestrator's thread, never in a worker's. Answered decisions are listed in the pull request body. `orq config set questions user` sends every question to the user.

## The gate

The gate judges the committed bytes between the unit's base and the worker's branch head. Uncommitted work does not count.

1. There must be at least one commit on top of the base.
2. No changed file may match the unit's `forbidden` globs. A changed file outside the unit's `paths` that nothing forbids does not fail the gate: it adds the `outside-paths` flag. The exception is a package manifest or lockfile (the files listed under shared dependencies below): changed outside `paths`, it fails the gate, because the worktree's linked dependencies are valid only while those files are unchanged.
3. A fresh detached checkout of the head runs `checks.setup` (skipped for a unit whose plan entry has `"setup": false`), then the unit's `evidence` command, then `checks.unit` if it is set. Each step has `unitTimeoutMinutes` (default 20). A failed step is run once more. If it passes the second time, the gate passes with a `flaky` flag. The final gate is different: each of its steps has `finalTimeoutMinutes` (default 60), and a failed `checks.full` is not run again, since a full suite costs minutes; its `checks.setup` still is. A unit gate whose `checks.unit` fails only tests that the final run on the head the unit forked from also failed passes with a `pre-existing-failures` flag. orq compares the failing-test lines of bun, node:test, jest, vitest, pytest and tsc (named by file where the runner prints one), every other line that reads as an error, failure, warning, unmet threshold or lint diagnostic, and the runner's failure count, read from the unit's whole output and from that run's kept log, tail and stored `baseline` (a failed final run keeps one in `head-<sha12>.json`, so it outlives the log). The flag notes that checks after the failing step did not run on the unit. Any failure or error line of its own, a higher count, an unknown output format or no final result for that head fails it as before; the evidence step and units with job `fix` are never excused. A test that fails on both for a different reason passes when its error lines read the same. A setup step that fails twice is not held against the unit: it goes to the orchestrator as `setup failed`, because the worker cannot fix the project's install step.

The evidence belongs in the repository: `orq plan check` warns (never fails) when a unit's evidence runs a file outside the project or under `.orq/`, since such a check is not in the worker's commit or the pull request.

The verdict is `pass` or `fail`. The final gate on the integration head runs `checks.setup` and then `checks.full`; a unit's `setup` field does not affect it. Its verdict is `no-evidence` when `checks.full` is not set.

Flags never fail the gate. They tell the orchestrator what to read before it accepts the work. `orq status` lists them per unit.

| Flag | Raised when |
|---|---|
| `skipped-test` | An added line skips or focuses a test (`.skip(`, `.only(`, `xit(`, `@pytest.mark.skip`, `t.Skip(`, `#[ignore]` and similar) |
| `placeholder` | An added line contains `TODO`, `FIXME`, `not implemented` or a similar marker |
| `deleted-test` | A test file was deleted |
| `test-weakened` | An existing test file lost lines |
| `evidence-target-changed` | The evidence command names a file that the unit modified, deleted, renamed or replaced. A file the unit added itself is not flagged |
| `flaky` | Setup, evidence or checks failed once and passed on the retry |
| `outside-paths` | The unit changed files outside its `paths` that its `forbidden` list does not name; the detail lists them |
| `no-evidence` | The unit passed with no evidence command and no `checks.unit` |

A test file is any path under `test/`, `tests/`, `__tests__/` or `spec/`, or a name ending in `.test.*`, `.spec.*` or `_test.*`.
