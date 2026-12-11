#!/usr/bin/env bash
# The versions a beta from `main` ships under, and writing them into a build.
#
#   beta-version.sh next <tags-file> <manifest-version> <sha>
#     Prints `app=<version>`, `cli=<version>` and `n=<number>` for
#     $GITHUB_OUTPUT: the next patch of each, `-beta.<n>`, so 0.37.0 gives
#     0.37.1-beta.<n>. A version already a prerelease keeps its own X.Y.Z,
#     which is still ahead of it. Semver puts the beta below that next
#     release, so beta users move onto the stable release once it ships.
#
#     <n> counts from 1 for each version (#477): one past the highest beta
#     that base already has, taken from <tags-file> (`tag<TAB>sha` lines,
#     both kinds) and from the app's beta.json <manifest-version>, which
#     names the newest published beta and is never pruned. A new base has
#     neither, so its first beta is beta.1; the cycle the switch lands in
#     keeps counting past its run-number highs, so nobody is offered a
#     downgrade. One number serves both kinds, the higher seed winning.
#     A tag already on <sha> is this run's own from a failed attempt, so
#     a re-run reuses its number instead of stranding it.
#   beta-version.sh set-app <version>
#     Writes <version> into the app's package.json, tauri.conf.json,
#     Cargo.toml and Cargo.lock, never committed.
#   beta-version.sh set-cli <version>
#     The same for apps/cli. The lock is written too, since Windows builds
#     with --locked.
set -euo pipefail

app=apps/desktop/src-tauri
cli=apps/cli

die() { echo "::error::$*" >&2; exit 1; }

# The `version = "…"` under [package], the first one in the file.
crate_version() { sed -n 's/^version = "\(.*\)"$/\1/p' "$1/Cargo.toml" | head -n 1; }

base_of() {
  local v=$1 base
  base=${v%%-*}
  [[ "$base" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)$ ]] || die "not a version: $v"
  if [ "$base" = "$v" ]; then
    base="${BASH_REMATCH[1]}.${BASH_REMATCH[2]}.$((BASH_REMATCH[3] + 1))"
  fi
  echo "$base"
}

# The root package's entry: `name = "wain"` and the version line under it.
# Both crates are named wain, and nothing they depend on is.
set_lock() {
  local lock=$1 v=$2 tmp
  tmp=$(mktemp)
  awk -v v="$v" '
    hit && /^version = / { print "version = \"" v "\""; hit = 0; done = 1; next }
    /^name = "wain"$/ { hit = 1 }
    { print }
    END { if (!done) exit 1 }
  ' "$lock" > "$tmp" || { rm -f "$tmp"; die "no wain package in $lock"; }
  mv "$tmp" "$lock"
}

set_crate() {
  local dir=$1 v=$2 tmp
  tmp=$(mktemp)
  awk -v v="$v" '
    !done && /^version = / { print "version = \"" v "\""; done = 1; next }
    { print }
  ' "$dir/Cargo.toml" > "$tmp"
  mv "$tmp" "$dir/Cargo.toml"
  set_lock "$dir/Cargo.lock" "$v"
  [ "$(crate_version "$dir")" = "$v" ] || die "$dir/Cargo.toml still says $(crate_version "$dir")"
}

set_json() {
  local file=$1 v=$2 tmp
  tmp=$(mktemp)
  jq --arg v "$v" '.version = $v' "$file" > "$tmp"
  mv "$tmp" "$file"
}

valid() { [[ "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+-beta\.[0-9]+$ ]] || die "not a beta version: $1"; }

case ${1:-} in
  next)
    tags=${2:?next takes the tags file}
    manifest=${3:-}
    want_sha=${4:-}
    [ -r "$tags" ] || die "cannot read $tags"
    app_base=$(base_of "$(jq -r .version "$app/tauri.conf.json")")
    cli_base=$(base_of "$(crate_version "$cli")")
    # The highest number either base already has, and this sha's own
    # number where a failed attempt tagged it. beta.json seeds the app
    # base only, but the number is shared, so either kind's seed lifts
    # both: a pruned tag can then never be reissued under a manifest
    # that still names its number.
    highest=0 reuse=""
    while IFS=$'\t' read -r tag sha || [ -n "$tag" ]; do
      s=""
      case "$tag" in
        "v$app_base-beta."*) s=${tag#"v$app_base-beta."} ;;
        "cli-v$cli_base-beta."*) s=${tag#"cli-v$cli_base-beta."} ;;
        *) continue ;;
      esac
      [[ "$s" =~ ^[0-9]+$ ]] || continue
      s=$((10#$s))
      [ "$s" -gt "$highest" ] && highest=$s
      if [ -n "$want_sha" ] && [ "$sha" = "$want_sha" ]; then
        { [ -z "$reuse" ] || [ "$reuse" = "$s" ]; } || die "$tag and an earlier tag at $want_sha disagree on the beta number"
        reuse=$s
      fi
    done < "$tags"
    case "$manifest" in
      "$app_base-beta."*)
        s=${manifest#"$app_base-beta."}
        if [[ "$s" =~ ^[0-9]+$ ]] && [ $((10#$s)) -gt "$highest" ]; then highest=$((10#$s)); fi
        ;;
    esac
    n=${reuse:-$((highest + 1))}
    echo "app=$app_base-beta.$n"
    echo "cli=$cli_base-beta.$n"
    echo "n=$n"
    ;;
  set-app)
    v=${2:?set-app takes a version}
    valid "$v"
    set_json "$app/tauri.conf.json" "$v"
    set_json apps/desktop/package.json "$v"
    set_crate "$app" "$v"
    echo "app version: $v"
    ;;
  set-cli)
    v=${2:?set-cli takes a version}
    valid "$v"
    set_crate "$cli" "$v"
    echo "cli version: $v"
    ;;
  *) die "usage: beta-version.sh next <tags-file> <manifest-version> <sha> | set-app <version> | set-cli <version>" ;;
esac
