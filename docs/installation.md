# Installation from source

The [stub](../BOOTSTRAP.md) installs the kit by itself. Use this page when you want `orq` on your `PATH`, or when you install from a checkout you already have.

Requirements: Node >= 22 and git. No package is published and nothing is downloaded: the installer works only from a local checkout.

```sh
git clone https://github.com/bloodf/t3orquestrator.git
cd t3orquestrator
git checkout <release commit>   # read it first: see SECURITY.md
node scripts/install.mjs        # or: npm run orq:install
```

It does two things:

1. **The kit.** It clones the checkout's current commit (`HEAD`) to `~/.t3orq/kit` (`$T3ORQ_HOME/kit` when `T3ORQ_HOME` is set), detached, with `origin` set to your checkout's `origin` so `orq update` works. The clone uses local git transports only. Uncommitted changes in your checkout are not installed; the installer says so.
2. **The shim.** It writes `~/.local/bin/orq` (`orq.cmd` on Windows), a two-line script that runs `node ~/.t3orq/kit/bin/orq.mjs`. The kit's files and playbook stay where they are. Use `--prefix <absolute dir>` to write `<dir>/bin/orq` instead.

If the shim's directory is not on your `PATH`, the installer prints the line to add to your shell's config. It does not edit that file.

## Running it again

Running it again is safe:

- An existing kit is never changed, even when it is at another commit or has local changes. The installer prints its commit; move it with `orq update`.
- A shim the installer wrote is rewritten only when it would point somewhere else.

## What it refuses

It stops before it writes anything when:

- the kit path holds something that is not an orq kit checkout (an empty directory is used), or is a broken symlink. A symlink to a kit is used as the kit.
- the shim path holds a file the installer did not write, or a symlink.
- `--prefix` is not absolute, or an option is unknown (exit 2).

If the shim cannot be written after a fresh kit was cloned, that kit is removed again and the installer exits 1.

## What it never does

It never uses `sudo`, edits shell config, installs maintenance schedules (run `orq maint install` yourself), fetches code from the network, or publishes anything.

## Uninstall

Delete the shim and the kit: `rm ~/.local/bin/orq` and `rm -rf ~/.t3orq/kit`. Machine state in `~/.t3orq` (registry, leases, config) and each project's `.orq/` are separate; delete them only if you no longer use orq anywhere.
