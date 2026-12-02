# Retained gate recovery

Run these commands in the project root. Keep its controller stopped while inspecting retained work.

```sh
orq gate-artifacts inspect <unit> --json
orq gate-artifacts preserve <unit> --json
```

`inspect` reads the allocation identity and lifecycle without changing them. Missing ownership remains `UNKNOWN`.

`preserve` requires recorded normal foreground completion, released readers, the exact directory identity, unchanged committed HEAD and matching Git registration. It moves the entire checkout with ordinary non-force `git worktree move` to `.orq/preserved-gates/<artifact-id>`. Staged changes, dirty source, untracked files and ignored private installs stay intact. The move and its completion are journaled. A later gate can allocate the original path only after matching durable preservation and absent original Git registration are verified.

Preserved data continues to consume disk. This command does not authorize deleting it, release an uncertain T3 start, qualify a failed check or resume a stopped controller. Commands must honor the existing cooperating foreground contract and finish their children. This is not a kernel drain receipt. An explicitly supplied scope verifier cannot be bypassed with foreground completion.

For a first allocation made by v0.23.0, completion may be recovered from its existing native result:

```sh
orq gate-artifacts preserve <unit> --receipt .orq/units/<unit>/gate-1.json --json
```

The compatibility path requires a unique allocation, matching committed head, released readers owned by the original invocation, bounded normal step results and the exact native dirty-checkout retention diagnostic. That diagnostic was emitted only after foreground completion and reader closure were checked. Another unit's result, a timeout, generic errors, later allocations or missing evidence refuse preservation. A PID disappearing or a caller assertion supplies no proof. Cooperative records do not protect against another process of the same user forging them.

A crash during movement remains uncertain, keeps all data and blocks further allocation. Do not edit the journal, force-remove a worktree or clear its lock to retry. Exit 4 reports a preservation refusal; inspect the retained evidence before taking another action.
