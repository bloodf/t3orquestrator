#!/bin/sh
# Free disk from leaked agent scratch in temp roots. Installed by `orq maint install` (every 6 hours) and started once
# by `orq wait` when a disk runs low.
#
# Deletes a top-level entry of a temp root only when it is owned by this user, it and everything inside are untouched
# for $AGE minutes, it holds no socket, FIFO or device file at any depth, its name is not a session or runtime dir
# (tmux, systemd, X11, ssh, snap, fonts, T3's effect-proxy spawn socket, t3*, tsx, Claude, Node/V8 compile caches,
# Chrome, VS Code, PostgreSQL, *.sock), and protect.sh does not protect it: not kept by `orq maint keep` (leased
# projects, worktrees of leased threads and of T3 threads at work), not matching or holding a maint-skip glob, not a
# git repository or worktree and holding none, held by no process. Paths are compared by their real paths. When the
# keep list cannot be learned, nothing is deleted.
#
# Worktrees and checkouts are never removed here: orq's own cleanup (`orq wait`, `orq worktree prune`) removes those
# it made, knowing their leases and saving uncommitted work first.
#
#   DRY=1        print what would go (du -sk); change nothing at all
#   AGE          minutes a temp entry must be idle (default 180)
#   VAR_TMP_AGE  the same for /var/tmp, which by convention keeps files longer (default 360)
#   ORQ          the orq command (default: node <kit>/bin/orq.mjs)
#   MAINT_TEMP_ROOTS  tests only (ORQ_MAINT_TEST=1, every root inside ORQ_MAINT_TEST_AREA): space-separated temp roots
#                     instead of the built-in list; set any other way, the script deletes nothing. MAINT_DOCKER=1 explicitly opts into Docker pruning
#   $T3ORQ_HOME/maint-skip  globs of paths never touched, one per line
# Runs at the lowest I/O priority it can get: ionice -c3 + nice on Linux, taskpolicy -b on macOS.
set -u
set -f # no pathname expansion: see emit_roots
if [ -z "${ORQ_MAINT_LOWPRIO:-}" ]; then
  ORQ_MAINT_LOWPRIO=1; export ORQ_MAINT_LOWPRIO
  if command -v ionice >/dev/null 2>&1; then exec ionice -c3 nice -n19 /bin/sh "$0" "$@"; fi
  if command -v taskpolicy >/dev/null 2>&1; then exec taskpolicy -b /bin/sh "$0" "$@"; fi
fi

KIT=$(cd "$(dirname "$0")/.." && pwd)
. "$KIT/maint/protect.sh"
AGE=${AGE:-180}
VAR_TMP_AGE=${VAR_TMP_AGE:-360}
DRY=${DRY:-}
ORQ_HOME=${T3ORQ_HOME:-$HOME/.t3orq}
LOG=${LOG:-$ORQ_HOME/maint.log}
me=$(id -u)
work=$(mktemp -d "${TMPDIR:-/tmp}/diskclean.XXXXXX") || exit 1
trap 'rm -rf "$work"' EXIT

stamp() { echo "$(date -u +%FT%TZ) disk-clean${DRY:+ (dry run)} $1"; }
if ! protect_init "$work"; then
  line=$(stamp "nothing deleted: the paths to keep could not be learned ($(head -1 "$work/keep.err" 2>/dev/null))")
  echo "$line" >&2
  [ -z "$DRY" ] && mkdir -p "$(dirname "$LOG")" && echo "$line" >> "$LOG"
  exit 1
fi

clean_root() {
  r=$(resolve_root "$1") || return 0 # never a root reached through a link (but the system temp aliases)
  under_kept "$r" && return 0 # the root itself is kept, or is a repository: nothing under it is scratch
  : > "$work/approved"
  age=$AGE
  case "$r" in /var/tmp|/private/var/tmp) age=$VAR_TMP_AGE ;; esac
  find -P "$r" -mindepth 1 -maxdepth 1 -user "$me" -mmin +"$age" ! -path "$CTRL_GLOB" 2>/dev/null | while IFS= read -r e; do
    safe_under "$e" "$r" || continue # never a split line, never outside the root
    case "$(basename "$e")" in
      PostgreSQL.*|tmux-*|systemd-*|.X*|.ICE*|.font*|snap*|ssh-*|diskclean.*|tmpchurn.*|com.apple.*|launchd*|*.sock) continue ;;
      effect-proxy-*|t3*|tsx-*|claude-*|node-compile-cache*|v8-compile-cache*|.com.google*|vscode-*) continue ;;
    esac
    [ -S "$e" ] || [ -p "$e" ] || [ -c "$e" ] || [ -b "$e" ] && continue
    if [ -d "$e" ] && [ ! -L "$e" ]; then
      # a socket, FIFO or device anywhere inside: a live server may use it (T3's spawn proxy socket shows in no fd/)
      [ -n "$(find "$e" \( -type s -o -type p -o -type c -o -type b \) -print -quit 2>/dev/null)" ] && continue
      [ -n "$(find "$e" -mmin -"$age" -print -quit 2>/dev/null)" ] && continue
    fi
    protected "$e" && continue
    printf '%s\n' "$e" >> "$work/approved"
  done
  [ -s "$work/approved" ] || return 0
  if [ -n "$DRY" ]; then
    while IFS= read -r e; do du -sk "$e" 2>/dev/null; done < "$work/approved"
    return 0
  fi
  test_pause
  # Delete by walking the root, never by a path string: find -P does not follow a symlinked root or any link inside,
  # so a root swapped for a link after the checks above deletes nothing. -xdev: never into another filesystem.
  set --
  while IFS= read -r e; do
    lit=$(find_literal "$e")
    if [ "$#" -gt 0 ]; then set -- "$@" -o; fi
    set -- "$@" -path "$lit" -o -path "$lit/*"
  done < "$work/approved"
  # a permission error deletes less, never stops the run: counted for the log line
  find -P "$r" -xdev -mindepth 1 -depth \( "$@" \) -delete 2>> "$work/delete.err"
}

before=$(df -Pk "$HOME" | awk 'NR==2{print $4}')

# The roots, one per line. MAINT_TEMP_ROOTS (tests): space-separated literal paths, never expanded. Otherwise the
# top-level temp roots, then long-lived container dirs whose children are per-unit scratch (agent TMPDIR roots, orq
# scratch): the only pathname expansion in this script, on fixed patterns, and every match is validated again by
# clean_root (resolve_root: a real directory reached through no link).
emit_roots() {
  if [ -n "${MAINT_TEMP_ROOTS:-}" ]; then
    override_roots "$MAINT_TEMP_ROOTS"
    return
  fi
  emit_paths /tmp /var/tmp /dev/shm "${TMPDIR:-}" /private/tmp
  set +f
  emit_paths /var/tmp/*orq-* /tmp/*orq-* /tmp/claude-* /private/tmp/claude-* \
    "$HOME"/.cache/*-tmp "$HOME"/.cache/*scratch* "$HOME"/.cache/*orq*
  set -f
}
if ! emit_roots > "$work/roots"; then
  echo "disk-clean: nothing deleted: MAINT_TEMP_ROOTS is for tests only (ORQ_MAINT_TEST=1, roots in ORQ_MAINT_TEST_AREA)" >&2
  exit 2
fi
while IFS= read -r r; do
  [ -n "$r" ] && clean_root "$r"
done < "$work/roots"

# Docker: build cache older than a day and dangling images. Tagged images (rollback copies), containers and volumes
# are never touched.
if [ -z "$DRY" ] && [ "${MAINT_DOCKER:-0}" = 1 ] && command -v docker >/dev/null 2>&1; then
  docker builder prune -f --filter until=24h >/dev/null 2>&1
  docker image prune -f >/dev/null 2>&1
fi

after=$(df -Pk "$HOME" | awk 'NR==2{print $4}')
denied=$(grep -c -e 'Permission denied' -e 'Operation not permitted' "$work/delete.err" 2>/dev/null || true)
line=$(stamp "freed=$(( (after - before) / 1048576 ))G avail=$(( after / 1048576 ))G denied=${denied:-0}")
if [ -n "$DRY" ]; then echo "$line"; else mkdir -p "$(dirname "$LOG")" && echo "$line" >> "$LOG" && echo "$line"; fi
