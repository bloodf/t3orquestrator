# Shared by disk-clean.sh and tmp-churn.sh (sourced): what a cleanup must never delete. Every path is compared by its
# real path, so a symlinked alias (/tmp and /private/tmp, a linked home) cannot bypass a rule.
#
#   protect_init     reads the keep list (`orq maint keep`), the maint-skip globs and the paths processes hold. It
#                    fails (returns 1) when the keep list cannot be learned: the caller then deletes nothing.
#   under_kept PATH  true when PATH is, or is under, a kept path or a maint-skip match, or is inside a repository
#   protected PATH   true when PATH must stay: it is, is under, or holds a kept path; it matches a maint-skip glob, is
#                    under one, or holds a match; it is or holds a git repository or worktree (.git); a process holds
#                    it or something in it (an open file, working directory, memory map, start argument, or a unix
#                    socket bound by path in /proc/net/unix).
#
# $T3ORQ_HOME/maint-skip: one shell glob per line, matched against real paths (for example */t3-home.backup-*).

# No pathname expansion anywhere: a value is never a pattern unless a `case` or `find` says so. The one place built-in
# root patterns are expanded (emit_roots in the scripts) turns it on for that loop only and validates every match.
set -f

# Paths are read one per line, so a name with a newline (or any control character) could split into another path:
# every candidate is found with `! -path "$CTRL_GLOB"` and checked with safe_under before anything is deleted.
LC_ALL=C; export LC_ALL # byte-wise globs and ranges in find, case and awk
CTRL_GLOB=$(printf '*[\001-\037\177]*')

# PATH is absolute, strictly under ROOT, and has no control character.
safe_under() {
  # shellcheck disable=SC2254 # CTRL_GLOB is a pattern on purpose: any control character
  case "$1" in $CTRL_GLOB) return 1 ;; esac
  case "$1" in "$2"/?*) return 0 ;; esac
  return 1
}

# The real path of a cleanup root, or failure. A root is never reached through a symlink, with one fixed exception: the
# platform's own temp aliases, which may be links themselves. Always /tmp, /var/tmp, /private/tmp and /dev/shm (/tmp
# is a link to /private/tmp on macOS); $TMPDIR only on macOS and only when its real path is exactly the user's system
# temp dir (`getconf DARWIN_USER_TEMP_DIR`, under /private/var/folders/). Below an alias nothing may be a link either. Any other root (a $TMPDIR that points at a
# documents folder, a glob match that is a link to elsewhere) must resolve to itself, or it is skipped.
temp_aliases() {
  printf '%s\n' /tmp /var/tmp /private/tmp /dev/shm
  [ "$(uname -s)" = Darwin ] || return 0
  _t=${TMPDIR%/}
  case "$_t" in /?*) ;; *) return 0 ;; esac
  _rt=$(cd "$_t" 2>/dev/null && pwd -P) || return 0
  _sys=$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null) || return 0
  _rs=$(cd "$_sys" 2>/dev/null && pwd -P) || return 0
  case "$_rs/" in /private/var/folders/?*/) ;; *) return 0 ;; esac
  [ "$_rt" = "$_rs" ] && printf '%s\n' "$_t" # exactly this user's system temp dir, nothing below or beside it
}

# What ROOT must resolve to: through the first temp alias it is under (matched literally, read line by line), or
# itself. "!" when that alias cannot be resolved.
alias_want() {
  temp_aliases | while IFS= read -r _a; do
    case "$1" in "$_a"|"$_a"/*) ;; *) continue ;; esac
    _ca=$(cd "$_a" 2>/dev/null && pwd -P) || { printf '!\n'; exit 0; }
    printf '%s%s\n' "$_ca" "${1#"$_a"}"
    exit 0
  done
}

resolve_root() {
  _r=${1%/}
  case "$_r" in /?*) ;; *) return 1 ;; esac
  # shellcheck disable=SC2254 # CTRL_GLOB is a pattern on purpose
  case "$_r" in $CTRL_GLOB) return 1 ;; esac
  [ -d "$_r" ] || return 1
  _want=$(alias_want "$_r")
  [ -n "$_want" ] || _want=$_r
  [ "$_want" = '!' ] && return 1
  _real=$(cd "$_r" 2>/dev/null && pwd -P) || return 1
  [ "$_real" = "$_want" ] || return 1
  printf '%s\n' "$_real"
}

# The real path of PATH without following PATH itself when it is a symlink (deleting a link never touches its target).
canon_path() {
  _d=$(dirname "$1")
  _b=$(basename "$1")
  _r=$(cd "$_d" 2>/dev/null && pwd -P) || { printf '%s\n' "$1"; return 0; }
  case "$_r" in /) printf '/%s\n' "$_b" ;; *) printf '%s/%s\n' "$_r" "$_b" ;; esac
}

# A glob with the directory before its first wildcard made real, so it matches canon_path output.
canon_glob() {
  _g=$1
  _lit=${_g%%[*?[]*}
  case "$_lit" in */*) _dir=${_lit%/*} ;; *) printf '%s\n' "$_g"; return 0 ;; esac
  [ -n "$_dir" ] || { printf '%s\n' "$_g"; return 0; }
  _real=$(cd "$_dir" 2>/dev/null && pwd -P) || { printf '%s\n' "$_g"; return 0; }
  printf '%s%s\n' "$_real" "${_g#"$_dir"}"
}

# A literal entry (no wildcard) that exists, fully resolved, its last component too: a symlink protects its target.
canon_target() {
  case "$1" in *[*?[]*) return 0 ;; esac
  [ -e "$1" ] || return 0
  if [ -d "$1" ]; then (cd "$1" 2>/dev/null && pwd -P); return 0; fi
  if command -v realpath >/dev/null 2>&1; then realpath "$1" 2>/dev/null; return 0; fi
  _t=$1
  while [ -L "$_t" ]; do
    _l=$(readlink "$_t")
    case "$_l" in /*) _t=$_l ;; *) _t=$(dirname "$_t")/$_l ;; esac
  done
  canon_path "$_t"
}

protect_init() {
  if [ -e "${T3ORQ_HOME:-$HOME/.t3orq}/maintenance.hold" ] || [ -L "${T3ORQ_HOME:-$HOME/.t3orq}/maintenance.hold" ]; then
    echo 'maintenance held: nothing deleted' >&2
    return 1
  fi
  PROTECT_WORK=$1
  _home=${T3ORQ_HOME:-$HOME/.t3orq}
  _me=$(id -u)
  # paths any process holds (open files, cwd, memory maps), made real
  if [ -d /proc/self ]; then
    # Stream kernel entry names without statting PIDs that may exit mid-scan.
    # The existing Node runtime is required; failed or partial output is unusable.
    node "$KIT/maint/proc-census.mjs" > "$PROTECT_WORK/processes" 2> "$PROTECT_WORK/keep.err" || return 1
    if ! grep -qxF "/proc/$$" "$PROTECT_WORK/processes"; then
      echo 'process census omitted the cleanup process' > "$PROTECT_WORK/keep.err"
      return 1
    fi
    {
      while IFS= read -r p; do
        find "$p/fd" -mindepth 1 -maxdepth 1 -type l -exec readlink {} + 2>/dev/null
        readlink "$p/cwd" 2>/dev/null
        awk '{print $6}' "$p/maps" 2>/dev/null
        tr '\000' '\n' < "$p/cmdline" 2>/dev/null # a path a process was started with
      done < "$PROTECT_WORK/processes"
      # unix sockets bound by path: a listening socket shows in fd/ only as socket:[inode]
      awk 'NR > 1 && $8 ~ /^\// { print $8 }' /proc/net/unix 2>/dev/null
      unix_sockets_test
    } | sed 's/ (deleted)$//' | grep '^/' | sort -u > "$PROTECT_WORK/busy"
  else
    # no open file listed at all is no census (lsof missing, refused, or failed): the caller then deletes nothing.
    # lsof exits 1 when some files could not be read; what it did list still counts.
    lsof -n -u "$_me" -F n > "$PROTECT_WORK/lsof" 2> /dev/null
    if ! grep -q '^n/' "$PROTECT_WORK/lsof"; then
      echo 'lsof listed no open files' > "$PROTECT_WORK/keep.err"
      return 1
    fi
    {
      sed -n 's/^n//p' "$PROTECT_WORK/lsof"
      # paths processes were started with; /tmp is /private/tmp here, and lsof names the real path
      ps -axww -o args= 2>/dev/null | tr ' ' '\n' | awk '/^\// { print; if ($0 ~ /^\/tmp\//) print "/private" $0 }'
      unix_sockets_test
    } | grep '^/' | sort -u > "$PROTECT_WORK/busy"
  fi
  # what orq must keep: leased projects, worktrees of leased and working threads (given raw and real)
  if [ -n "${ORQ:-}" ]; then
    # shellcheck disable=SC2086 # ORQ is a command with its arguments (tests, another kit); split, never globbed (set -f)
    $ORQ maint keep > "$PROTECT_WORK/keep.raw" 2> "$PROTECT_WORK/keep.err" || return 1
  else
    node "$KIT/bin/orq.mjs" maint keep > "$PROTECT_WORK/keep.raw" 2> "$PROTECT_WORK/keep.err" || return 1
  fi
  : > "$PROTECT_WORK/keep"
  while IFS= read -r k; do
    [ -n "$k" ] || continue
    {
      printf '%s\n' "$k"
      if [ -d "$k" ]; then (cd "$k" 2>/dev/null && pwd -P); else canon_path "$k"; fi
    } >> "$PROTECT_WORK/keep"
  done < "$PROTECT_WORK/keep.raw"
  : > "$PROTECT_WORK/skip"
  if [ -f "$_home/maint-skip" ]; then
    while IFS= read -r g; do
      [ -n "$g" ] || continue
      case "$g" in
        *[*?[]*) # a glob: kept as written, and with its literal directory made real
          {
            printf '%s\n' "$g"
            canon_glob "$g"
          } >> "$PROTECT_WORK/skip" ;;
        *) # a literal path: escaped (a backslash in it is a backslash), as written, real, and through a final link
          {
            find_literal "$g"
            find_literal "$(canon_glob "$g")"
            _t=$(canon_target "$g")
            [ -z "$_t" ] || find_literal "$_t"
          } >> "$PROTECT_WORK/skip" ;;
      esac
    done < "$_home/maint-skip"
  fi
  return 0
}

# PATH (real) is, is under, or holds an entry of FILE.
_prefix_hit() {
  while IFS= read -r k; do
    [ -n "$k" ] || continue
    case "$1/" in "$k"/*) return 0 ;; esac
    case "$k/" in "$1"/*) return 0 ;; esac
  done < "$2"
  return 1
}

# PATH (real) is a kept path or under one, or matches or is under a maint-skip glob: everything below it stays. For a
# root that is only searched (a temp dir), not deleted.
under_kept() {
  _p=$(canon_path "$1")
  while IFS= read -r k; do
    [ -n "$k" ] || continue
    case "$_p/" in "$k"/*) return 0 ;; esac
  done < "$PROTECT_WORK/keep"
  while IFS= read -r g; do
    [ -n "$g" ] || continue
    # shellcheck disable=SC2254 # a maint-skip entry is a glob on purpose
    case "$_p" in $g|$g/*) return 0 ;; esac
  done < "$PROTECT_WORK/skip"
  # a repository, or a directory anywhere inside one, is never a temp root
  _a=$_p
  while :; do
    [ -e "$_a/.git" ] && return 0
    [ "$_a" = / ] || [ -z "$_a" ] && break
    _a=$(dirname "$_a")
  done
  git -C "$_p" rev-parse --show-toplevel >/dev/null 2>&1 && return 0
  return 1
}

protected() {
  _p=$(canon_path "$1")
  _prefix_hit "$_p" "$PROTECT_WORK/keep" && return 0
  grep -qxF "$_p" "$PROTECT_WORK/busy" && return 0 # held itself
  grep -qF "$_p/" "$PROTECT_WORK/busy" && return 0 # something in it is held
  while IFS= read -r g; do
    [ -n "$g" ] || continue
    # shellcheck disable=SC2254 # a maint-skip entry is a glob on purpose
    case "$_p" in $g|$g/*) return 0 ;; esac
    [ -d "$_p" ] && [ ! -L "$_p" ] && [ -n "$(find "$_p" -path "$g" -print -quit 2>/dev/null)" ] && return 0
  done < "$PROTECT_WORK/skip"
  [ "$(basename "$_p")" = .git ] && return 0
  if [ -d "$_p" ] && [ ! -L "$_p" ]; then
    [ -e "$_p/.git" ] && return 0
    [ -n "$(find "$_p" -name .git -print -quit 2>/dev/null)" ] && return 0
  fi
  return 1
}

# Print each argument that has no control character, one per line: a list of roots that read -r cannot misread.
emit_paths() {
  for _e in "$@"; do
    # shellcheck disable=SC2254 # CTRL_GLOB is a pattern on purpose
    case "$_e" in ''|$CTRL_GLOB) continue ;; esac
    printf '%s\n' "$_e"
  done
}

# A find -path pattern that matches PATH literally (its *, ?, [ and \ escaped).
find_literal() {
  printf '%s\n' "$1" | sed 's/[][*?\\]/\\&/g'
}

# Root overrides (MAINT_TEMP_ROOTS, MAINT_CHURN_ROOTS) are for tests only: honored when ORQ_MAINT_TEST=1 and every
# root is inside ORQ_MAINT_TEST_AREA, itself a directory under a system temp dir. Prints the roots one per line, or
# fails: the caller then deletes nothing.
override_roots() {
  [ "${ORQ_MAINT_TEST:-}" = 1 ] || return 1
  _area=${ORQ_MAINT_TEST_AREA:-}
  case "$_area" in /?*) ;; *) return 1 ;; esac
  _ra=$(cd "$_area" 2>/dev/null && pwd -P) || return 1
  case "$_ra/" in /tmp/?*|/private/tmp/?*|/var/tmp/?*|/private/var/folders/?*) ;; *) return 1 ;; esac
  printf '%s\n' "$1" | tr ' ' '\n' | while IFS= read -r _x; do
    [ -n "$_x" ] || continue
    # shellcheck disable=SC2254 # CTRL_GLOB is a pattern on purpose
    case "$_x" in $CTRL_GLOB) exit 1 ;; esac
    case "$_x" in */..|*/../*|*/.|*/./*) exit 1 ;; esac # no way out of the area by name
    case "$_x" in "$_area"/?*|"$_ra"/?*) printf '%s\n' "$_x" ;; *) exit 1 ;; esac
  done
}

# Tests only (ORQ_MAINT_TEST=1): the socket paths of ORQ_MAINT_TEST_NET_UNIX, a file in /proc/net/unix's format, as
# if bound now. Prints nothing otherwise.
unix_sockets_test() {
  [ "${ORQ_MAINT_TEST:-}" = 1 ] && [ -n "${ORQ_MAINT_TEST_NET_UNIX:-}" ] || return 0
  awk 'NR > 1 && $8 ~ /^\// { print $8 }' "$ORQ_MAINT_TEST_NET_UNIX" 2>/dev/null
}

# Tests only: stop between validating a root and deleting in it, until the test says go (ORQ_MAINT_TEST_PAUSE).
test_pause() {
  [ "${ORQ_MAINT_TEST:-}" = 1 ] && [ -n "${ORQ_MAINT_TEST_PAUSE:-}" ] || return 0
  : > "$ORQ_MAINT_TEST_PAUSE.ready"
  _n=0
  while [ ! -e "$ORQ_MAINT_TEST_PAUSE.go" ] && [ "$_n" -lt 300 ]; do
    sleep 0.1
    _n=$((_n + 1))
  done
}
