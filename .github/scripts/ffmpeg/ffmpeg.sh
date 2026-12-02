#!/usr/bin/env bash
# Wain's ffmpeg for Linux servers (#169): BtbN's static GPL build, with only
# bin/ffmpeg kept, repacked as a zip a server unpacks with the `zip` crate it
# already has. ffmpeg.yml runs it once per arch; it runs the same on any Linux
# machine with Docker, jq and curl.
#
#   ffmpeg.sh zip <out dir>        wain-ffmpeg-<version>-<arch>.zip from the pinned
#                                  upstream build; FFMPEG_ARCH picks another arch
#   ffmpeg.sh check <out dir>      that zip's ffmpeg in bare containers, doing
#                                  recording.rs's own conversion
#   ffmpeg.sh pins <out dir>       the zip against ffmpeg.json
#   ffmpeg.sh published            whether the sources are already on downloads.wainhq.com
#   ffmpeg.sh sources <out dir>    the complete corresponding source, into <out>/sources
#
# The recipe is ffmpeg.json and these scripts. Two runs make the same zip,
# which is what lets its pin be committed before the upload.
set -euo pipefail
export LC_ALL=C

here=$(cd "$(dirname "$0")" && pwd)
pins=$(cd "$here/../../../apps/desktop/src-tauri/src" && pwd)/ffmpeg.json
version=$(jq -r .version "$pins")
arch=${FFMPEG_ARCH:-$(uname -m)}
release=$(jq -r .btbn.release "$pins")
# Every file in the zip carries the upstream build's time, from its tag.
epoch=$(date -u -d "$(sed -E 's/^autobuild-(....-..-..)-(..)-(..)$/\1T\2:\3:00Z/' <<<"$release")" +%s)
zip_name=wain-ffmpeg-$version-$arch.zip
# Sources sit beside the zips: <downloads>/ffmpeg/<version>/sources/.
sources_url=$(jq -r '.x86_64.url | sub("/[^/]*$"; "/sources/")' "$pins")

# browser-pack's Ubuntu 22.04, by digest, for a zip tool that never moves.
jammy=ubuntu:22.04@sha256:b000e69a50ff940390233025e7a337fb8469b509e2334fa4d018ac30f3e18cdb
# The barest systems Wain runs on, as in browser-pack.
bases=(
  "$jammy"
  ubuntu:24.04@sha256:261d8cb462e9e7dba34577fd5e443220b1d9cc650157958bbab4523a5c5124e2
  debian:12-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
  debian:13-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
  fedora:41@sha256:f1a3fab47bcb3c3ddf3135d5ee7ba8b7b25f2e809a47440936212a3a50957f3d
)
uid=$(id -u):$(id -g)
container=wain-ffmpeg-$$

# Fetches `url` to `file` and checks it is `size` bytes with sha256 `sha`.
fetch() {
  local url=$1 file=$2 size=$3 sha=$4
  curl -fsSL --retry 5 -o "$file" "$url"
  if [ "$(stat -c %s "$file")" != "$size" ] || ! sha256sum -c --status <<<"$sha  $file"; then
    echo "::error::$url does not match ffmpeg.json" >&2
    exit 1
  fi
}

zip() {
  local out=$1 stage name size sha top
  stage=$out/stage-$arch
  rm -rf "$stage" && mkdir -p "$stage"
  read -r name size sha < <(jq -r ".\"$arch\".upstream | \"\(.name) \(.size) \(.sha256)\"" "$pins")
  fetch "https://github.com/BtbN/FFmpeg-Builds/releases/download/$release/$name" "$out/$name" "$size" "$sha"
  top=${name%.tar.xz}
  tar -xJf "$out/$name" -C "$stage" --strip-components=1 "$top/bin/ffmpeg" "$top/LICENSE.txt"
  mv "$stage/bin/ffmpeg" "$stage/ffmpeg"
  rmdir "$stage/bin"
  rm "$out/$name"
  # GPLv3 6(d): the source's place, named beside the program.
  cat >"$stage/SOURCES.txt" <<EOF
FFmpeg $version (https://github.com/FFmpeg/FFmpeg/commit/$(jq -r .commit "$pins")),
from $name, the static GPL build that BtbN/FFmpeg-Builds
published as $release (build scripts at commit $(jq -r .btbn.commit "$pins")).
Only bin/ffmpeg is kept. It is licensed under the GNU General Public License,
version 3: see LICENSE.txt.

The complete corresponding source, FFmpeg's and that of every library built
into it, with the scripts that built them, is at
$sources_url
where SHA256SUMS lists each file.
EOF

  docker run -d --name "$container" \
    -v /etc/ssl/certs/ca-certificates.crt:/etc/ssl/certs/ca-certificates.crt:ro \
    -v "$here/../browser-pack:/scripts:ro" -v "$out:/work" "$jammy" sleep infinity >/dev/null
  trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT
  docker exec "$container" bash /scripts/jammy.sh apt "$(jq -r .snapshot "$pins")"
  docker exec "$container" bash /scripts/jammy.sh install zip
  # As browser-pack's zips: fixed names, order, modes and times, no uid/gid
  # or extended-time fields, so the bytes depend on the contents alone.
  docker exec -w "/work/stage-$arch" "$container" bash -c '
    set -euo pipefail
    chmod 0755 ffmpeg && chmod 0644 LICENSE.txt SOURCES.txt
    touch -d "@$1" ffmpeg LICENSE.txt SOURCES.txt
    rm -f "/work/$2"
    printf "%s\n" LICENSE.txt SOURCES.txt ffmpeg | TZ=UTC zip -q -X -9 "/work/$2" -@
    chown -R '"$uid"' /work' _ "$epoch" "$zip_name"
  ls -l "$out/$zip_name"
}

check() {
  local out=$1 base dir failed=''
  local bin=$out/check-$arch/bin
  rm -rf "$out/check-$arch" && mkdir -p "$bin"
  unzip -q -o "$out/$zip_name" ffmpeg -d "$bin"
  for base in "${bases[@]}"; do
    dir=$out/check-$arch/${base%%@*}
    dir=${dir//:/-}
    mkdir -p "$dir"
    if docker run --rm -u "$uid" -v "$bin:/ff:ro" -v "$here:/scripts:ro" -v "$dir:/work" \
      "$base" sh /scripts/check.sh /ff/ffmpeg /work; then
      echo "${base%%@*}: ok"
    else
      echo "::error::${base%%@*}: the downloaded ffmpeg failed; see above"
      failed=1
    fi
  done
  [ -z "$failed" ]
}

pins() {
  local out=$1 file size sha
  file=$out/$zip_name
  size=$(stat -c %s "$file")
  sha=$(sha256sum "$file" | cut -d' ' -f1)
  if [ "$(jq -r ".\"$arch\" | \"\(.size) \(.sha256)\"" "$pins")" = "$size $sha" ]; then
    echo "$zip_name matches its pin: $size bytes, sha256 $sha"
    return
  fi
  echo "::error::$zip_name is not what ffmpeg.json pins for $arch. Pin it as \"size\": $size, \"sha256\": \"$sha\" (and bump \"version\" if $version is already published)."
  exit 1
}

# SHA256SUMS goes up last, so its being there means the rest is.
published() {
  if curl -fsSI -o /dev/null "${sources_url}SHA256SUMS"; then echo true; else echo false; fi
}

# What GPLv3 calls the Corresponding Source: FFmpeg at the commit built, BtbN's
# scripts and patches at the release's commit, and every library at the
# commit its script pins, fetched by BtbN's own download.sh. That covers every
# target BtbN builds, a superset of what the Linux builds link. The compilers
# and their runtime libraries are the GPL's System Libraries, so not here.
sources() {
  local out=$1 dest work btbn base f
  dest=$out/sources work=$out/sources-work
  rm -rf "$dest" "$work" && mkdir -p "$dest" "$work"
  btbn=$(jq -r .btbn.commit "$pins")
  curl -fsSL --retry 5 -o "$dest/ffmpeg-$version.tar.gz" \
    "https://github.com/FFmpeg/FFmpeg/archive/$(jq -r .commit "$pins").tar.gz"
  curl -fsSL --retry 5 -o "$dest/FFmpeg-Builds-$btbn.tar.gz" \
    "https://github.com/BtbN/FFmpeg-Builds/archive/$btbn.tar.gz"
  tar -xzf "$dest/FFmpeg-Builds-$btbn.tar.gz" -C "$work"

  # download.sh runs each script's fetch inside BtbN's base image, which it
  # names by tag; the tag is pointed at the pinned digest so nothing moves.
  base=$(jq -r .btbn.base "$pins")
  docker pull -q "$base"
  docker tag "$base" ghcr.io/ffmpeg-builds/ffmpeg-builds/base:latest
  (cd "$work/FFmpeg-Builds-$btbn" && GITHUB_REPOSITORY=ffmpeg-builds/ffmpeg-builds ./download.sh)
  # One archive per script, named after it (`50-x264.tar.xz`): download.sh
  # writes each under a hash and links that name to it.
  for f in "$work/FFmpeg-Builds-$btbn"/.cache/downloads/*.tar.xz; do
    if [ -L "$f" ]; then
      cp -L "$f" "$dest/"
    fi
  done

  # rav1e's crates are fetched when it builds, not by download.sh, and are
  # linked into ffmpeg; vendored from its lock file.
  mkdir "$work/rav1e"
  tar -xJf "$(ls "$dest"/*-rav1e.tar.xz)" -C "$work/rav1e"
  (cd "$work/rav1e" && CARGO_HOME="$work/cargo" cargo vendor --locked --versioned-dirs vendor >/dev/null)
  tar -C "$work/rav1e" -cJf "$dest/rav1e-crates.tar.xz" vendor

  rm -rf "$work"
  (cd "$dest" && sha256sum -- * >SHA256SUMS)
  ls -l "$dest"
  du -sh "$dest"
}

cmd=$1
shift
"$cmd" "$@"
