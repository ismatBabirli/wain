#!/usr/bin/env bash
# Checks beta-version.sh next's numbering (#477) in a tree shaped like the
# repo's, tag shas faked as short strings.
#   bash .github/scripts/beta-version.test.sh
set -euo pipefail

script="$(cd "$(dirname "$0")" && pwd)/beta-version.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fails=0

# make_tree <dir> <app-version> <cli-version>
make_tree() {
  mkdir -p "$1/apps/desktop/src-tauri" "$1/apps/cli"
  printf '{"version": "%s"}\n' "$2" > "$1/apps/desktop/src-tauri/tauri.conf.json"
  printf '[package]\nname = "wain"\nversion = "%s"\n' "$3" > "$1/apps/cli/Cargo.toml"
}

# next <dir> <tags> <manifest> <sha>: the script's stdout, or its exit code.
next() {
  printf '%s' "$2" > "$1/tags.tsv"
  (cd "$1" && bash "$script" next tags.tsv "$3" "$4") 2>"$1/err"
}

check() { # check <want> <description> <dir> <tags> <manifest> <sha>
  local want=$1 what=$2 dir=$3 got
  if got=$(next "$dir" "$4" "$5" "$6") && [ "$got" = "$want" ]; then
    echo "ok   $what"
  else
    echo "FAIL $what"; echo "     want: $want"; echo "     got:  ${got:-<exit $?}>"; sed 's/^/     /' "$dir/err"; fails=1
  fi
}

check_fails() { # check_fails <description> <dir> <tags> <manifest> <sha>
  if next "$2" "$3" "$4" "$5" >/dev/null; then
    echo "FAIL $1: succeeded, want failure"; fails=1
  else
    echo "ok   $1"
  fi
}

want() { printf 'app=%s-beta.%s\ncli=%s-beta.%s\nn=%s' "$1" "$3" "$2" "$3" "$3"; }
T() { printf '%s\t%s\n' "$1" "$2"; }

# The committed tree today: app 0.40.0, CLI 0.24.0, bases 0.40.1 / 0.24.1.
a="$tmp/a"; make_tree "$a" 0.40.0 0.24.0
check "$(want 0.40.1 0.24.1 1)" "no tags, no manifest: first beta is 1" "$a" "" "" ""
tags="$(for n in 216 217 218 219; do T "v0.40.1-beta.$n" other; T "cli-v0.24.1-beta.$n" other; done)"
check "$(want 0.40.1 0.24.1 220)" "current cycle continues past the run-number highs" "$a" "$tags" "0.40.1-beta.218" ""
check "$(want 0.40.1 0.24.1 219)" "pruned tags: beta.json still seeds the published high" "$a" \
  "$(T v0.40.1-beta.216 other; T v0.40.1-beta.3 other)" "0.40.1-beta.218" ""
check "$(want 0.40.1 0.24.1 6)" "unpublished tagged beta is skipped, never reused" "$a" \
  "$(T v0.40.1-beta.5 other)" "" ""
check "$(want 0.40.1 0.24.1 6)" "either kind's seed lifts the shared number" "$a" \
  "$(T v0.40.1-beta.2 other; T cli-v0.24.1-beta.5 other)" "" ""
check "$(want 0.40.1 0.24.1 5)" "other versions' tags and manifest are ignored" "$a" \
  "$(T v0.40.2-beta.99 other; T cli-v0.25.1-beta.99 other; T v0.40.1-beta.x other; T v0.40.1-beta.4 other)" \
  "0.40.2-beta.99" ""
check "$(want 0.40.1 0.24.1 219)" "a re-run reuses the number its own tags took" "$a" \
  "$(T v0.40.1-beta.219 mine; T cli-v0.24.1-beta.219 mine; T v0.40.1-beta.220 other)" "" "mine"
check "$(want 0.40.1 0.24.1 7)" "a re-run whose CLI tag never landed reuses the app's" "$a" \
  "$(T v0.40.1-beta.6 other; T v0.40.1-beta.7 mine)" "" "mine"
check_fails "tags at one sha disagreeing on the number fail" "$a" \
  "$(T v0.40.1-beta.7 mine; T cli-v0.24.1-beta.8 mine)" "" "mine"

# After 0.40.1 / 0.24.1 ship: the next bases start again at 1 (#477's
# acceptance criterion), even though beta.json still names the old cycle.
b="$tmp/b"; make_tree "$b" 0.40.1 0.24.1
check "$(want 0.40.2 0.24.2 1)" "first beta after the next stable is beta.1" "$b" \
  "$(T v0.40.1-beta.219 other; T cli-v0.24.1-beta.219 other)" "0.40.1-beta.219" ""
check "$(want 0.40.2 0.24.2 2)" "tagging beta.1 makes the next beta 2" "$b" \
  "$(T v0.40.2-beta.1 other; T cli-v0.24.2-beta.1 other)" "0.40.2-beta.1" ""

# A committed prerelease keeps its own base, as before.
c="$tmp/c"; make_tree "$c" 0.41.0-beta.9 0.25.0
check "$(want 0.41.0 0.25.1 1)" "a prerelease version keeps its base" "$c" "" "" ""

exit $fails
