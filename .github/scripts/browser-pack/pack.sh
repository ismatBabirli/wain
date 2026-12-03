#!/usr/bin/env bash
# Builds and checks Wain's browser pack (#169, #209): the libraries and fonts
# the pinned Chromiums need on a bare Linux system, and the virtual display
# the reader's own browser draws on, taken from Ubuntu 22.04 packages, Wain's
# glibc floor. browser-pack.yml runs it once per arch; it runs the same on any
# Linux machine with Docker, jq and unzip.
#
#   pack.sh chromium <dir>                     download.rs's two Chromiums for this
#                                              arch, verified and unzipped; prints
#                                              the folder holding both
#   pack.sh display <out dir>                  wain-browser-display-<pack>-<arch>.zip
#   pack.sh libs <chromium dir> <out dir>      wain-browser-libs-<pack>-<arch>.zip,
#                                              after `display`
#   pack.sh fonts <out dir>                    wain-browser-fonts-<pack>.zip
#   pack.sh sources <out dir> <libs manifest>... [--list]
#                                              every library's Ubuntu source package,
#                                              or with --list only their URLs
#   pack.sh check <chromium dir> <out dir>     every zip in bare containers
#   pack.sh pins <out dir>                     the zips against browser-pack.json
#
# The recipe is the snapshot and pack number in browser-pack.json, the images
# and seeds below, and these scripts. Two runs of one recipe make the same
# bytes, which is what lets the pins be committed before the upload.
set -euo pipefail
# Every list that lands in a manifest is sorted; this sorts it the same on
# every machine.
export LC_ALL=C

here=$(cd "$(dirname "$0")" && pwd)
headless=$(cd "$here/../../../apps/desktop/src-tauri/src/headless" && pwd)
pins=$headless/browser-pack.json
pack=$(jq -r .version "$pins")
snapshot=$(jq -r .snapshot "$pins")
# Every file in a zip carries the snapshot's time.
epoch=$(date -u -d "$(sed -E 's/(....)(..)(..)T(..)(..)(..)Z/\1-\2-\3T\4:\5:\6Z/' <<<"$snapshot")" +%s)
arch=$(uname -m)

# By digest, since a base image that moves would move the closure with it.
jammy=ubuntu:22.04@sha256:b000e69a50ff940390233025e7a337fb8469b509e2334fa4d018ac30f3e18cdb
# The barest systems Wain runs on, and the newest of each family: a library
# any of them lacks goes in the pack.
bases=(
  "$jammy"
  ubuntu:24.04@sha256:261d8cb462e9e7dba34577fd5e443220b1d9cc650157958bbab4523a5c5124e2
  debian:12-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
  debian:13-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
  fedora:41@sha256:f1a3fab47bcb3c3ddf3135d5ee7ba8b7b25f2e809a47440936212a3a50957f3d
)
# The packages behind what the Chromiums and the display link beyond glibc;
# apt pulls in what they need. Only the libraries some base lacks are taken
# from them. The full Chrome adds printing and its own text drawing to the
# shell's list; xvfb and x11-xkb-utils bring the display's.
seeds=(
  libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0 libxcomposite1
  libxdamage1 libxfixes3 libxrandr2 libgbm1 libxkbcommon0 libasound2
  libglib2.0-0 libdbus-1-3 libx11-6 libxext6 libxcb1 libexpat1 libudev1
  libcups2 libcairo2 libpango-1.0-0 xvfb x11-xkb-utils
)
# Every glibc system's own. A base lacking one is a broken recipe, never a gap
# to fill: a bundled libc cannot load beside the system's.
never=" ld-linux-x86-64.so.2 ld-linux-aarch64.so.1 libc.so.6 libm.so.6 libdl.so.2 libpthread.so.0 librt.so.1 libresolv.so.2 libutil.so.1 libgcc_s.so.1 "

container=wain-browser-pack-$$
uid=$(id -u):$(id -g)

# One Ubuntu 22.04 container on the snapshot, with <out> as /work.
start_jammy() {
  docker run -d --name "$container" \
    -v /etc/ssl/certs/ca-certificates.crt:/etc/ssl/certs/ca-certificates.crt:ro \
    -v "$here:/scripts:ro" -v "$1:/work" "$jammy" sleep infinity >/dev/null
  trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT
  in_jammy apt "$snapshot"
}

# jammy.sh in that container, its files handed back to this user.
in_jammy() {
  docker exec "$container" bash -c 'bash /scripts/jammy.sh "$@"; s=$?; chown -R '"$uid"' /work; exit $s' _ "$@"
}

# The zips a server downloads, by download.rs's own pins: the agent's
# chrome-headless-shell and the reader's full Chrome (#209). A Chromium bump
# runs this check against the new binaries.
chromium() {
  local dir=$1 platform const cdn version stem name size sha
  case $arch in
    x86_64) platform=linux64 const=LINUX_X64 ;;
    aarch64) platform=linux-arm64 const=LINUX_ARM64 ;;
  esac
  cdn=$(sed -n 's/^const CDN: &str = "\(.*\)";$/\1/p' "$headless/download.rs")
  version=$(sed -n 's/^pub const VERSION: &str = "\(.*\)";$/\1/p' "$headless/download.rs")
  mkdir -p "$dir"
  for stem in chrome-headless-shell chrome; do
    name=$const
    if [ "$stem" = chrome ]; then
      name=DESKTOP_$const
    fi
    read -r size sha < <(awk -v p="const $name: Zip" '
      index($0, p) { found = 1; next }
      found && /size:/ { gsub(/[_,]/, "", $2); size = $2 }
      found && /sha256:/ { gsub(/[",]/, "", $2); print size, $2; exit }' "$headless/download.rs")
    curl -fsSL --retry 5 -o "$dir/chromium.zip" "$cdn/$version/$platform/$stem-$platform.zip"
    if [ "$(stat -c %s "$dir/chromium.zip")" != "$size" ] || ! sha256sum -c --status <<<"$sha  $dir/chromium.zip"; then
      echo "::error::$stem $version for $platform does not match download.rs" >&2
      exit 1
    fi
    unzip -q -o "$dir/chromium.zip" -d "$dir"
    rm "$dir/chromium.zip"
    echo "$stem $version ($platform)" >&2
  done
  echo "$dir"
}

# Xvfb, xkbcomp and the keymaps: the display the reader's own browser draws on
# (#209). Its programs' libraries go in the library pack, so `libs` runs after.
display() {
  local out=$1
  local stage=$out/display-$arch
  rm -rf "$stage" && mkdir -p "$stage"
  start_jammy "$out"
  in_jammy install zip
  in_jammy display "/work/display-$arch" /work/display.list
  jq -n --arg pack "$pack" --arg arch "$arch" --arg snapshot "$snapshot" --rawfile list "$out/display.list" '
    {
      pack: $pack, kind: "display", arch: $arch, from: "ubuntu-22.04", snapshot: $snapshot,
      xvfb: "bin/Xvfb", xkbcomp: "bin/xkbcomp", xkb: "xkb",
      patched: "bin/Xvfb runs xkbcomp from, and writes compiled keymaps to, its working directory",
      packages: ($list | split("\n") | map(select(. != "") | split(" ")
        | {package: .[0], version: .[1], copyright: "licenses/\(.[0]).copyright"}))
    }' >"$stage/manifest.json"
  in_jammy zip "/work/display-$arch" "/work/wain-browser-display-$pack-$arch.zip" "$epoch"
  rm -f "$out/display.list"
}

libs() {
  local chrome=$1 out=$2
  local stage=$out/libs-$arch missing soname round
  rm -rf "$stage" && mkdir -p "$stage/lib" "$stage/licenses"
  start_jammy "$out"
  in_jammy install "${seeds[@]}" zip binutils
  in_jammy nss "/work/libs-$arch/lib"
  local nss
  nss=$(ls "$stage/lib")

  if [ ! -d "$out/display-$arch/bin" ]; then
    echo "::error::run \`pack.sh display\` first: the libraries cover its programs too" >&2
    exit 1
  fi
  # Grow the pack until no base misses anything for either Chromium, the
  # display or the pack itself, each library's own needs showing up a round
  # after it lands.
  for round in $(seq 1 12); do
    : >"$out/missing"
    for base in "${bases[@]}"; do
      docker run --rm -v "$chrome:/chrome:ro" -v "$out/display-$arch/bin:/display/bin:ro" -v "$stage/lib:/pack:ro" \
        -v "$here:/scripts:ro" "$base" sh /scripts/ldd.sh missing /pack >>"$out/missing"
    done
    missing=$(sort -u "$out/missing")
    [ -n "$missing" ] || break
    echo "round $round:" $missing
    for soname in $missing; do
      if [[ $never == *" $soname "* ]]; then
        echo "::error::a base image lacks $soname, which the pack never carries" >&2
        exit 1
      fi
    done
    in_jammy take "/work/libs-$arch/lib" $missing
  done
  if [ -n "$missing" ]; then
    echo "::error::still missing after $round rounds:" $missing >&2
    exit 1
  fi
  for soname in libnss3.so libpcre.so.3 libsqlite3.so.0; do
    [ -e "$stage/lib/$soname" ] || { echo "::error::the pack has no $soname" >&2; exit 1; }
  done
  # mesa's GBM backend pulls in all of mesa, and headless Chromium draws with
  # its own SwiftShader. Nothing above takes it; this keeps it that way.
  if compgen -G "$stage/lib/*dri*" >/dev/null; then
    echo "::error::the pack carries a DRI driver" >&2
    exit 1
  fi

  # The newest glibc symbol any of it needs: Wain's floor is 2.35.
  local glibc
  glibc=$(docker exec "$container" sh -c "objdump -T /work/libs-$arch/lib/*.so* | grep -o 'GLIBC_[0-9.]*' | sort -uV | tail -1")
  glibc=${glibc#GLIBC_}
  if [ "$(printf '%s\n' "$glibc" 2.35 | sort -V | tail -1)" != 2.35 ]; then
    echo "::error::the pack needs glibc $glibc, past Wain's 2.35 floor" >&2
    exit 1
  fi

  in_jammy describe "/work/libs-$arch/lib" "/work/libs-$arch/licenses" >"$out/libs-$arch.tsv"
  jq -n --arg pack "$pack" --arg arch "$arch" --arg snapshot "$snapshot" --arg glibc "$glibc" \
    --rawfile tsv "$out/libs-$arch.tsv" --arg nss "$nss" '
    ($nss | split("\n") | map(select(. != ""))) as $nss
    | ($tsv | split("\n") | map(select(. != "") | split(" ")
        | {file: .[0], package: .[1], version: .[2], source: .[3], sourceVersion: .[4]})) as $rows
    | {
        pack: $pack, kind: "libs", arch: $arch, from: "ubuntu-22.04", snapshot: $snapshot, glibc: $glibc,
        libs: [$rows[].file | select(IN($nss[]) | not)],
        nss: $nss,
        packages: ($rows | group_by(.package) | map({
          package: .[0].package, version: .[0].version, source: .[0].source,
          sourceVersion: .[0].sourceVersion, copyright: "licenses/\(.[0].package).copyright",
          files: map(.file)
        }))
      }' >"$stage/manifest.json"
  in_jammy zip "/work/libs-$arch" "/work/wain-browser-libs-$pack-$arch.zip" "$epoch"
  rm -f "$out/missing" "$out/libs-$arch.tsv"
}

fonts() {
  local out=$1
  local stage=$out/fonts
  rm -rf "$stage" && mkdir -p "$stage"
  start_jammy "$out"
  in_jammy install zip
  in_jammy fonts /work/fonts /work/fonts.list
  cp "$here/fonts.conf.in" "$stage/fonts.conf.in"
  jq -n --arg pack "$pack" --arg snapshot "$snapshot" --rawfile list "$out/fonts.list" \
    --arg fonts "$(ls "$stage/fonts")" '
    {
      pack: $pack, kind: "fonts", from: "ubuntu-22.04", snapshot: $snapshot,
      config: "fonts.conf.in",
      fonts: ($fonts | split("\n") | map(select(. != "") | "fonts/\(.)")),
      packages: ($list | split("\n") | map(select(. != "") | split(" ")
        | {package: .[0], version: .[1], copyright: "licenses/\(.[0]).copyright"}))
    }' >"$stage/manifest.json"
  in_jammy zip /work/fonts "/work/wain-browser-fonts-$pack.zip" "$epoch"
  rm -f "$out/fonts.list"
}

# The libraries' sources, as Ubuntu publishes them: the LGPL and MPL ones are
# owed beside the binaries, and the rest cost little more to carry too. The
# fonts are OFL and Bitstream Vera, which ask for no source.
sources() {
  local out=$1
  shift
  local list=
  if [ "${*: -1}" = --list ]; then
    list=1
    set -- "${@:1:$#-1}"
  fi
  local specs
  specs=$(jq -r '.packages[] | "\(.source)=\(.sourceVersion)"' "$@" | sort -u)
  mkdir -p "$out/sources"
  start_jammy "$out"
  if [ -n "$list" ]; then
    in_jammy sources /work/sources --list $specs
  else
    in_jammy sources /work/sources $specs
  fi
}

check() {
  local chrome=$1 out=$2
  local root=$out/check-$arch failed='' base name dir linked port platform
  case $arch in
    x86_64) platform=linux64 ;;
    aarch64) platform=linux-arm64 ;;
  esac
  rm -rf "$root" && mkdir -p "$root"
  unzip -q "$out/wain-browser-libs-$pack-$arch.zip" -d "$root/libs"
  unzip -q "$out/wain-browser-fonts-$pack.zip" -d "$root/fonts"
  unzip -q "$out/wain-browser-display-$pack-$arch.zip" -d "$root/display"
  local nss
  nss=$(jq -r '.nss[]' "$root/libs/manifest.json")
  sed -e 's|@WAIN_FONTS@|/fonts/fonts|' -e 's|@WAIN_FONT_CACHE@|/tmp/fontconfig|' \
    "$root/fonts/fonts.conf.in" >"$root/fonts.conf"

  for base in "${bases[@]}"; do
    name=${base%@*}
    dir=$root/${name//[:\/]/-}
    mkdir -p "$dir"
    echo "::group::$name ($arch)"
    # Linked as a server links them: only what this system lacks, each set
    # into its own folder.
    for set in shell desktop; do
      linked=$(docker run --rm -v "$chrome:/chrome:ro" -v "$root/display:/display:ro" -v "$root/libs/lib:/pack:ro" \
        -v "$dir:/out" -v "$here:/scripts:ro" "$base" \
        sh -c 'sh /scripts/ldd.sh gapfill "$@"; s=$?; chown -R '"$uid"' /out; exit $s' _ "$set" /pack "/out/active-$set" $nss) ||
        { echo "::error::$name: the pack cannot fill this system's gaps for the $set browser"; failed=1; echo "::endgroup::"; continue 2; }
      echo "linked from the pack for the $set browser ($(wc -w <<<"$linked")):" $linked
    done
    docker run --rm -v "$chrome:/chrome:ro" -v "$root/libs/lib:/pack:ro" -v "$dir/active-shell:/active:ro" \
      -e LD_LIBRARY_PATH=/active "$base" ldd "/chrome/chrome-headless-shell-$platform/chrome-headless-shell" >"$dir/ldd.txt"
    docker run --rm -v "$chrome:/chrome:ro" -v "$root/display:/display:ro" -v "$root/libs/lib:/pack:ro" \
      -v "$dir/active-desktop:/active:ro" -e LD_LIBRARY_PATH=/active "$base" \
      ldd "/chrome/chrome-$platform/chrome" /display/bin/Xvfb /display/bin/xkbcomp >"$dir/ldd-desktop.txt"
    echo "ldd chrome-headless-shell: $(grep -c 'not found' "$dir/ldd.txt" || true) not found;" \
      "chrome, Xvfb and xkbcomp: $(grep -c 'not found' "$dir/ldd-desktop.txt" || true) not found"

    port=$((20000 + RANDOM % 20000))
    # Root in a container, where Chromium's sandbox has no user namespaces:
    # Wain itself passes --no-sandbox there (headless.rs).
    docker run -d --name "$container-chrome" --network host \
      -v "$chrome:/chrome:ro" -v "$root/libs/lib:/pack:ro" -v "$dir/active-shell:/active:ro" \
      -v "$root/fonts:/fonts:ro" -v "$root/fonts.conf:/etc/wain-fonts.conf:ro" -v "$here:/check:ro" \
      -e LD_LIBRARY_PATH=/active -e FONTCONFIG_FILE=/etc/wain-fonts.conf "$base" \
      "/chrome/chrome-headless-shell-$platform/chrome-headless-shell" --no-sandbox --remote-debugging-port="$port" \
      --user-data-dir=/tmp/profile --window-size=1440,900 --no-first-run --no-default-browser-check \
      --mute-audio --password-store=basic --use-mock-keychain about:blank >/dev/null
    if node "$here/check.mjs" "$port" file:///check/page.html "$dir/screenshot.png" >"$dir/check.json"; then
      echo "agent's browser: fonts, screenshot, keys and HTTPS ok"
    else
      echo "::error::$name: $(jq -r '.failures | join("; ")' "$dir/check.json" 2>/dev/null || echo "check.mjs failed")"
      failed=1
    fi
    cat "$dir/check.json" || true
    docker logs "$container-chrome" >"$dir/chromium.log" 2>&1
    docker rm -f "$container-chrome" >/dev/null

    # The reader's browser: full Chrome on the pack's own Xvfb (#209).
    port=$((20000 + RANDOM % 20000))
    docker run -d --name "$container-desktop" --network host \
      -v "$chrome:/chrome:ro" -v "$root/display:/display:ro" -v "$root/libs/lib:/pack:ro" \
      -v "$dir/active-desktop:/active:ro" -v "$root/fonts:/fonts:ro" -v "$root/fonts.conf:/etc/wain-fonts.conf:ro" \
      -v "$here:/check:ro" -v "$dir:/out" -e LD_LIBRARY_PATH=/active -e FONTCONFIG_FILE=/etc/wain-fonts.conf "$base" \
      sh /check/desktop.sh "/chrome/chrome-$platform" "$port" >/dev/null
    if node "$here/check.mjs" "$port" file:///check/page.html "$dir/screenshot-desktop.png" >"$dir/check-desktop.json"; then
      echo "reader's browser on Xvfb: fonts, screenshot, keys and HTTPS ok"
    else
      echo "::error::$name, reader's browser: $(jq -r '.failures | join("; ")' "$dir/check-desktop.json" 2>/dev/null || echo "check.mjs failed")"
      docker logs "$container-desktop" 2>&1 | tail -20
      failed=1
    fi
    cat "$dir/check-desktop.json" || true
    docker rm -f "$container-desktop" >/dev/null
    docker run --rm -v "$dir:/out" "$base" chown -R "$uid" /out

    # xkbcommon and fontconfig say so on stderr when their data is missing,
    # and Xvfb when it cannot build its keymap.
    if grep -iE 'xkb|fontconfig' "$dir/chromium.log" "$dir/chromium-desktop.log" "$dir/xvfb.log"; then
      echo "::error::$name: a browser or Xvfb complained about its keyboard or fonts"
      failed=1
    fi
    echo "::endgroup::"
  done
  [ -z "$failed" ]
}

# Each zip this run built against its pin. A mismatch prints the pin these
# bytes want and, where the pinned zip is already published, what moved.
pins() {
  local out=$1 failed='' key name file size sha url
  for key in "libs.$arch" "display.$arch" fonts; do
    url=$(jq -r ".$key.url" "$pins")
    name=${url##*/}
    file=$out/$name
    if [ ! -f "$file" ]; then
      echo "::error::$key's pin names $name, which this run did not build" >&2
      failed=1
      continue
    fi
    size=$(stat -c %s "$file")
    sha=$(sha256sum "$file" | cut -d' ' -f1)
    if [ "$(jq -r ".$key | \"\(.size) \(.sha256)\"" "$pins")" = "$size $sha" ]; then
      echo "$name matches its pin: $size bytes, sha256 $sha"
      continue
    fi
    failed=1
    echo "::error::$name is not what browser-pack.json pins. Pin it as \"size\": $size, \"sha256\": \"$sha\" (and bump \"version\" if pack $pack is already published)."
    if curl -fsSL -o "$out/pinned.zip" "$url" 2>/dev/null; then
      echo "Against the published $name (< published, > built):"
      diff <(unzip -p "$out/pinned.zip" manifest.json | jq -r '(.libs // .fonts // [])[], (.packages[] | "\(.package) \(.version)")') \
        <(unzip -p "$file" manifest.json | jq -r '(.libs // .fonts // [])[], (.packages[] | "\(.package) \(.version)")') || true
      rm -f "$out/pinned.zip"
    fi
  done
  [ -z "$failed" ]
}

cmd=$1
shift
"$cmd" "$@"
