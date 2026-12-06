# Retained gate recovery

Run these commands in the project root. Keep its controller stopped while inspecting retained work.

```sh
orq gate-artifacts inspect <unit> --json
orq gate-artifacts preserve <unit> --json
```

`inspect` reads the allocation identity and lifecycle without changing them. Missing ownership remains `UNKNOWN`.

`preserve` requires recorded normal foreground completion, released readers, the exact directory identity, unchanged committed HEAD and matching Git registration. It moves the entire checkout with ordinary non-force `git worktree move` to `.orq/preserved-gates/<artifact-id>`. Staged changes, dirty source, untracked files and ignored private installs stay intact. The move and its completion are journaled. A later gate can allocate the original path only after matching durable preservation and absent original Git registration are verified.

Preserved data continues to consume disk. This command does not authorize deleting it, release an uncertain T3 start, qualify a failed check or resume a stopped controller. Commands must honor the existing cooperating foreground contract and finish their children. This is not a kernel drain receipt. An explicitly supplied scope verifier cannot be bypassed with foreground completion.

Starting with v0.23.2, plan archive leaves gate directories and allocation records at their original paths, including unknown legacy scratch. Qualified preservation can run separately before or after archive. Integration worktree removal refuses ignored content and uses non-force Git removal. Earlier versions' archive path could delete gate scratch outside these guards; the repair prevents further deletion and does not restore already deleted bytes.

## Reconcile a killed gate

A gate whose processes were killed (a host or T3 server restart) leaves its allocation `active` with active readers, and every later gate of that unit fails with `previous allocation is unresolved; reconcile before another gate`:

```sh
orq gate-artifacts reconcile <unit> --json
orq gate-artifacts preserve <unit> --json
orq unit retry <unit>
```

`reconcile` succeeds only when the allocation owner and every reader marked active are provably dead, and no live process has the checkout as its cwd or an open file in it (children of a killed gate, such as test runners, can outlive it). Proof of death is an absent PID, or a PID whose start identity or boot id differs from the recorded owner (the PID was reused, or the host rebooted). Owners record their start as Linux clock ticks since boot, or elsewhere as `ps` start time read in the C locale and UTC, so a process in another time zone or locale reads the same value. A record from before that proves death only by an absent PID or another boot id; its live PID proves nothing, and neither does a start identity read the other way. A live owner, an owner on another host or PID namespace, a start that cannot be read, or a process listing that is incomplete (`lsof` errors, unreadable `/proc` entries of your own user) is refused with the reason named. A leftover allocation lock is reclaimed only when its recorded creator is provably dead; a lock written before creators were recorded only when it is older than twice the longer gate step timeout.

Where the allocation ends depends on what is on disk:

| Lifecycle | On disk | Result |
| --- | --- | --- |
| `active`, `retained` | checkout with its recorded directory identity | `retained`; run `preserve` |
| any unfinished | no checkout and no Git registration | `disposed`: nothing was left to keep |
| `preserving` | checkout moved and registered at `.orq/preserved-gates/<id>` | `preserved`: the move is completed |
| `allocating`, `disposing` | checkout still present | refused: recover by hand |
| any | checkout gone but still registered, or no recorded directory identity | refused: recover by hand |

Readers proven dead are marked released, and the evidence (who reconciled, each owner and its proof, the processes check, the lock proof, the result, when) is written immutably as `<artifact-id>.reconciled.json` beside `state.json` and as a `gate-artifact-reconciled` ledger event. `preserve` accepts that evidence in place of foreground completion and moves the checkout as above; nothing is deleted. Exit 4 reports a refusal.

`orq wait` and `orq pump` run the same reconcile, then preserve, when a gate died on this guard: at most three attempts per allocation, one then two minutes apart. A reconcile done by hand goes straight to preserve. The gate then counts as recovered and starts again without counting that start, even if a hold or the gate budget defers the start to a later poll, until a gate that ran after the recovery fails. While an attempt remains, the gate is neither started nor judged. A refusal is reported in a note; once the attempts are used up the unit is judged as usual, and the commands above work once the named owner is gone. The process listing runs before the project lock is taken, and a checkout already reconciled by hand is checked again before it is moved.

Old allocations without durable completion or reconcile evidence remain held. A historical dirty-checkout diagnostic cannot prove that an explicit host verifier was absent. Gate JSON, normal step codes or a caller assertion cannot supply the missing proof; a dead owner only allows `reconcile` to retain the checkout for preservation, or to record a checkout that is already gone; it never deletes one. There is no receipt-adoption or force flag. Keep the old worktree and records intact. Cooperative records do not protect against another process of the same user forging them.

A crash during movement remains uncertain, keeps all data and blocks further allocation. Do not edit the journal, force-remove a worktree or clear its lock to retry. Exit 4 reports a preservation refusal; inspect the retained evidence before taking another action.

## Retry with independent scratch

An unresolved allocation cannot authorize reuse of its path. To retry an existing unit or final gate without touching that allocation, explicitly select independent scratch for this project:

```sh
orq config set gateAllocation unique
orq unit retry integration
orq wait
```

Use the real unit id instead of `integration` for a unit retry. Each admitted gate chooses a framework-generated `.orq/gate/<unit>-allocation-<uuid>` path. The existing lease still authorizes the project, unit, immutable head and process; logical attempt reporting and check descriptors are unchanged. Capacity, pressure and storage admission still apply. No arbitrary path or caller-supplied completion proof is accepted.

The result's `checkoutPath` and gate log identify the selected scratch; they alone do not prove allocation, completion or drain. Inspect a retained new allocation with `orq gate-artifacts inspect <unit>-allocation-<uuid> --json`. Old directories, identities, readers, UNKNOWN lifecycle and failures remain untouched. A fresh passing check is not acceptance of an old allocation. Existing explicit scope verifiers still control disposal of the new checkout.

Retained scratch continues to use disk; this option adds no deletion or capacity-release authority. Repeated retries may retain more directories. Set `gateAllocation stable` or clear it with `orq config set gateAllocation null` to restore canonical paths; an unresolved canonical allocation will still refuse reuse.

## Reclaim duplicate source from one delivered allocation

Cache pruning does not reclaim retained source checkouts. Use `compact` for one exact allocation after its owner has stopped, establishing delivery, and reconciling custody:

```sh
git fetch origin
orq gate-artifacts reconcile <exact-allocation> --json
orq gate-artifacts compact <exact-allocation> --delivered-ref refs/remotes/origin/main --json
```

A previously reconciled allocation can go directly to `compact`. The command requires the recorded directory device and inode, unchanged HEAD, matching Git registration, durable reconciliation, every owner and reader provably dead, and a fresh complete empty process-use listing. Missing proof, changed volume identity, live or unknown users, and active readers refuse the operation. It does not infer safety from the allocation name, age, `retained` phase, or an empty lease list.

The caller must fetch and verify the explicit remote-tracking reference first; `compact` performs no network access and does not certify that a cached remote reference is current. The allocation commit must be an ancestor of that reference. For a squash delivery, supply `--source-ref <local-delivered-head>` as well: that source must contain the allocation commit and its complete tree must equal the remote target tree. When the remote branch has advanced, add `--delivered-commit <full-published-sha>`. That exact commit must be an ancestor of the supplied remote reference; the source tree must match this published commit. The receipt records both commits. A similar diff or a successful test is insufficient.

Compaction removes only single-link regular files whose bytes match their committed Git blob and whose index entry also matches the commit. Dirty, staged, untracked and ignored data remain. Symlinks, submodules and hardlinked files remain. The index, directory structure, worktree registration, logs, lifecycle and identity records remain. It pins the original commit under `refs/orq/gate-artifacts/<id>` and writes an immutable `<id>.compact.json` manifest beside the allocation state before unlinking any file. The reported `bytes` is the sum of removed file lengths, not a measurement of physical disk space recovered.

The allocation stays `retained`, so another gate cannot reuse it. Compaction never uses skip-worktree flags or force-removes a checkout; Git status deliberately shows the reclaimed paths as deleted. Preservation refuses a compacted checkout until restoration. Restore with:

```sh
orq gate-artifacts restore <exact-allocation> --json
```

Restore uses the pinned objects and manifest, restores file modes, and never overwrites newer data. It uses the same custody and identity guards. A failure after the manifest was written leaves a blocked allocation that can be restored, including a partially compacted checkout. An interruption before the manifest is durable removes no source; missing or damaged recovery evidence requires manual inspection. Keep all records and the pin. A completed restoration is recorded separately. Each allocation supports one compaction cycle; repeated compaction refuses instead of replacing its evidence.

This is an explicit bounded operation, not a bulk maintenance selector or automatic disposal policy. It does not reclaim unique ignored payload. Old allocations with a device/inode mismatch remain blocked even after a host restart; this command adds no volume-identity override.

`compact` and `restore` hold only the exact allocation lock, not the project lock. Admission and unrelated gates can proceed during file I/O; mutation or reuse of the selected allocation remains excluded. Reconcile and preserve retain their project-lock requirements. Run one compaction at a time per host to bound disk contention; do not run an older preservation command on a compacted allocation.


### Prune one generated CLI output

`orq gate-artifacts prune-cache <exact-allocation> --delivered-ref refs/remotes/origin/main --delivered-commit <published-sha> --source-ref <delivered-source-sha> --json`

This removes the root `.next-cli-build` by default. Use `--cache-path <relative-path>` for an exact `.output` or `.next-cli-build` directory at most four path segments deep. For up to three non-overlapping outputs in the same allocation, use `--cache-paths '["apps/shop/.output","apps/packs/.output",".output"]'` instead. All paths are validated before the first removal; each gets its own durable receipt. Committed ignore rules must classify the directory as ignored, and neither HEAD nor the index may track anything inside it. Modified ignore rules and symbolic directory paths refuse the operation. It requires the same bound dead-owner reconciliation, released readers, unchanged directory/checkout identity, no live or unknown users, and public delivery proof as compaction. A fully compacted allocation may be cleaned only with its matching durable receipt and recovery pin intact. Interrupted compaction remains blocked. Ignore rules removed by compaction are read from their verified committed blobs in a temporary isolated Git directory; the retained checkout and its recovery manifest remain unchanged. The checkout must be idle for at least 30 minutes and not named by configuration or an unfinished verification. A missing or unreadable ledger/configuration refuses the operation. The allocation lock remains held throughout; the project admission lock is not taken. A durable receipt is written before deletion and marked removed afterward. Source, index, other caches and unique payload remain; an interrupted receipt does not claim successful removal. UNKNOWN allocations must not be selected without independently resolving their custody first.
