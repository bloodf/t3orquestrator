# Installation from source

The [stub](../BOOTSTRAP.md) installs the kit by itself. Use this page when you want `orq` on your `PATH`, or when you install from a checkout you already have.

Requirements: Node >= 22 and git. No package is published. The initial clone below requires network access; the installer itself uses only the local checkout. The installer is new on `main`; older release tags do not contain it. The pinned bootstrap remains the released installation path.

```sh
git clone https://github.com/bloodf/t3orquestrator.git
cd t3orquestrator
# Review the checked-out commit first: see SECURITY.md
node scripts/install.mjs        # or: npm run orq:install
```

Options go after `--` when you use npm, for example `npm run orq:install -- --prefix "$HOME/.local"`.

It does two things:

1. **The kit.** It creates a git repository at `~/.t3orq/kit` (`$T3ORQ_HOME/kit` when `T3ORQ_HOME` is set) holding only the checkout's current commit (`HEAD`), detached, fetched without tags. Its `origin` is your checkout's `origin` (a relative path is resolved against your checkout; with no `origin`, the checkout itself) so `orq update` works. Git uses local transports only and ignores `GIT_*` variables from your shell. Uncommitted changes in your checkout are not installed; a new install says so.
2. **The shim.** It writes `~/.local/bin/orq` (`orq.cmd` on Windows), a small script that runs `node ~/.t3orq/kit/bin/orq.mjs`. The kit's files and playbook stay where they are. Use `--prefix <absolute dir>` to write `<dir>/bin/orq` instead.

If the shim's directory is not on your `PATH` (an entry that resolves to the same directory through a symlink counts), the installer prints the line to add to your shell's config, or on Windows where to add it to your user `Path`. It does not edit either.

Two installs at once are safe: each takes a lock beside the kit and beside the shim, checks everything again, and the later one finds the work done.

## Running it again

Running it again is safe:

- An existing kit is never changed, even when it is at another commit or has local changes. When its commit differs from your checkout's, the installer prints both and the command `orq update --to <sha>`, which works only once that commit is available from the kit's `origin` (for example, after you push it).
- If the kit path resolves to your source checkout itself, it is used as is; edits in that checkout are live for every orq run.
- An identical shim is left alone. A modified shim, including one pointing at a different kit, is refused. Preserve your edits before deliberately removing it to install a new launcher.

## What it refuses

It stops before it writes anything when:

- the kit path holds something that is not an orq kit checkout (an empty directory is used), or is a broken symlink. A kit is the top of a git work tree with a commit checked out, `bin/orq.mjs` and the playbook. A symlink to a kit is used as the kit.
- the shim path holds a file that differs from the expected launcher, or a symlink.
- a parent of the kit or shim path is a file, or cannot be read.
- `--prefix` is not absolute, the kit or prefix path contains a NUL or line break, or an option is unknown (exit 2).

If the shim cannot be written after a fresh kit was published, the kit is left in place and the installer exits 1. Rerun the installer to finish the launcher. Published kits are never deleted as rollback; this also preserves ignored files and Git metadata added by other processes.

## What it never does

It never uses `sudo`, edits shell config, installs maintenance schedules (run `orq maint install` yourself), fetches code from the network, or publishes anything.

## Uninstall

Stop active orchestrators and confirm their workers have ended before removal. If you enabled maintenance separately, inspect and remove only its cron or launchd entries before removing the kit. There is no maintenance uninstall command; see the [maintenance reference](commands.md#maint) for the installed jobs. Remove only the launcher path printed by the installer. Inspect the kit for local changes before removing its directory; if it is a symlink, remove the link and preserve its target. Keep a pre-existing source checkout. Machine state in `~/.t3orq` and each project's `.orq/` are separate and contain recovery evidence; uninstalling the launcher does not require deleting them.
