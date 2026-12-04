#!/usr/bin/env bash
# The files on R2 that say what each channel's newest release is, read by the
# app's updater, install.sh, install.ps1 and the version checks (#268). Their
# GitHub twins, the Pages feeds and the releases API, stay until the repo goes
# private.
#
#   r2-channels.sh feeds <dir>
#     Copies the app's update feeds, <dir>/stable.json and beta.json, to
#     updates/. Both every time, so a beta run puts stable.json there too.
#   r2-channels.sh cli <version> <stable|beta>
#     Points cli/beta.json and, for a stable release, cli/stable.json at
#     <version>: `{"version": "<version>"}`. Never backwards, release.yml's
#     `promote` rule, so a stable hotfix cut while a newer beta is out leaves
#     the beta's file alone. Needs `semver` (npm) and `jq`.
#
# Wants R2_BUCKET and R2_ACCOUNT_ID, and the R2 key in the AWS_* variables.
set -euo pipefail

: "${R2_BUCKET:?}" "${R2_ACCOUNT_ID:?}"
ENDPOINT="https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Five minutes at the edge: these move on every release, unlike the files
# under a tag.
put() {
  aws s3 cp "$1" "s3://${R2_BUCKET}/$2" --endpoint-url "$ENDPOINT" \
    --content-type application/json --cache-control "public, max-age=300"
}

# The version a channel file names, empty where there is none yet. Read from
# the bucket, not the public URL, which the edge may hold for five minutes. A
# failure other than a missing key stops the run rather than reading as none,
# which would let an older release overwrite a newer one.
current() {
  if aws s3api get-object --bucket "$R2_BUCKET" --key "$1" --endpoint-url "$ENDPOINT" "$TMP/current" >/dev/null 2>"$TMP/err"; then
    jq -r '.version // empty' "$TMP/current" 2>/dev/null || true
  elif ! grep -q NoSuchKey "$TMP/err"; then
    cat "$TMP/err" >&2
    return 1
  fi
}

promote() {
  local key="cli/$1.json" new="$2" cur
  cur="$(current "$key")"
  # node-semver, prerelease rules included, as release.yml's `promote` asks it.
  if [ -n "$cur" ] && semver -p -r ">$new" "$cur" >/dev/null; then
    echo "keeping $key at $cur — $new is older"
    return
  fi
  jq -n --arg v "$new" '{version: $v}' > "$TMP/$1.json"
  put "$TMP/$1.json" "$key"
  echo "$key: $new"
}

case "${1:-}" in
  feeds)
    for f in stable.json beta.json; do
      [ -f "$2/$f" ] || continue
      put "$2/$f" "updates/$f"
      echo "updates/$f: $(jq -r .version "$2/$f")"
    done
    ;;
  cli)
    case "$3" in stable | beta) ;; *) echo "channel must be stable or beta, not '$3'" >&2; exit 1 ;; esac
    promote beta "$2"
    [ "$3" = beta ] || promote stable "$2"
    ;;
  *)
    echo "usage: r2-channels.sh feeds <dir> | cli <version> <stable|beta>" >&2
    exit 1
    ;;
esac
