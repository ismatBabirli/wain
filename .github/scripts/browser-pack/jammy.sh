#!/usr/bin/env bash
# The Ubuntu 22.04 side of pack.sh, run inside a pinned `ubuntu:22.04`
# container. Every package comes from one snapshot of Ubuntu's archive, so two
# runs of the same recipe make the same bytes.
#
#   jammy.sh apt <snapshot>                     point apt at the snapshot
#   jammy.sh install <package>...
#   jammy.sh take <dest> <soname>...            copy each library, links followed
#   jammy.sh nss <dest>                         NSS's own modules, opened by path
#   jammy.sh describe <lib dir> <licence dir>   `file package version source source-version`
#                                               per file, its package's copyright beside
#   jammy.sh fonts <stage> <list>               the font files and their licences;
#                                               `package version` lines into <list>
#   jammy.sh zip <stage> <out.zip> <epoch>      a zip that is the same on every run
#   jammy.sh sources <dest> [--list] <source=version>...
#                                               Ubuntu's source packages, or their URLs
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive LC_ALL=C

triple=$(uname -m)-linux-gnu
cmd=$1
shift

# As root throughout: the container is thrown away, and _apt cannot write into
# the folders mounted from the host.
apt() { apt-get -qq -o Acquire::Retries=5 -o APT::Sandbox::User=root "$@"; }

# Where a library sits on this system.
locate() {
  local dir
  for dir in "/usr/lib/$triple" "/usr/lib/$triple/nss" /usr/lib; do
    if [ -e "$dir/$1" ]; then
      echo "$dir/$1"
      return
    fi
  done
  return 1
}

# The package owning a path, as `name:arch`. dpkg recorded each file under
# /usr/lib or /lib, one folder on a merged-/usr system.
owner() {
  { dpkg -S "$1" || dpkg -S "${1#/usr}"; } 2>/dev/null | head -1 | sed 's/: .*//'
}

case $cmd in
  apt)
    snapshot=$1
    # https: the bare image has no CA bundle, so the host's is mounted where
    # apt reads one. apt checks the archive's signature either way.
    : >/etc/apt/sources.list
    for suite in jammy jammy-updates jammy-security; do
      for kind in deb deb-src; do
        echo "$kind https://snapshot.ubuntu.com/ubuntu/$snapshot $suite main universe" >>/etc/apt/sources.list
      done
    done
    apt update
    ;;

  install)
    apt install -y --no-install-recommends "$@" >/dev/null
    ;;

  take)
    dest=$1
    shift
    for soname in "$@"; do
      if ! path=$(locate "$soname"); then
        echo "::error::no package in the recipe provides $soname; add the one that does to SEEDS in pack.sh" >&2
        exit 1
      fi
      cp -L "$path" "$dest/$soname"
    done
    ;;

  nss)
    # softokn and freebl, and the .chk files beside them, are opened by libnss3
    # from its own folder, never linked, so ldd cannot name them.
    cp -L "/usr/lib/$triple/nss/"* "$1/"
    ;;

  describe)
    lib=$1 licences=$2
    for path in "$lib"/*; do
      f=${path##*/}
      qualified=$(owner "$(locate "$f")")
      pkg=${qualified%%:*}
      cp -L "/usr/share/doc/$pkg/copyright" "$licences/$pkg.copyright"
      echo "$f $pkg $(dpkg-query -W -f='${Version} ${source:Package} ${source:Version}' "$qualified")"
    done
    ;;

  fonts)
    stage=$1 list=$2
    debs=$(mktemp -d) root=$(mktemp -d)
    # liberation2, not liberation: jammy's fonts-liberation is Liberation 1.x,
    # under the GPL; 2.x is OFL and covers more of Latin, Cyrillic and Greek.
    (cd "$debs" && apt download fonts-liberation2 fonts-dejavu-core fonts-noto-cjk fonts-noto-color-emoji)
    mkdir -p "$stage/fonts" "$stage/licenses"
    : >"$list"
    for deb in "$debs"/*.deb; do
      dpkg-deb -x "$deb" "$root"
      pkg=$(dpkg-deb -f "$deb" Package)
      cp -L "$root/usr/share/doc/$pkg/copyright" "$stage/licenses/$pkg.copyright"
      echo "$pkg $(dpkg-deb -f "$deb" Version)" >>"$list"
    done
    fonts=$root/usr/share/fonts
    cp "$fonts"/truetype/liberation2/*.ttf "$fonts"/truetype/dejavu/*.ttf "$stage/fonts/"
    # One TTC carries Simplified and Traditional Chinese, Japanese and Korean.
    # Bold is synthesised; the bold and serif TTCs would add 73 MB.
    cp "$fonts/opentype/noto/NotoSansCJK-Regular.ttc" "$fonts/truetype/noto/NotoColorEmoji.ttf" "$stage/fonts/"
    ;;

  zip)
    stage=$1 out=$2 epoch=$3
    rm -f "$out"
    cd "$stage"
    # Same names, order, modes and times, and no uid/gid or extended-time
    # fields (-X): the archive's bytes depend on its contents alone.
    find . -mindepth 1 -type d -exec chmod 0755 {} +
    find . -type f -exec chmod 0644 {} +
    find . -mindepth 1 -exec touch -h -d "@$epoch" {} +
    find . -mindepth 1 -printf '%P\n' | sort | TZ=UTC zip -q -X -9 "$out" -@
    ;;

  sources)
    dest=$1
    shift
    cd "$dest"
    if [ "$1" = --list ]; then
      shift
      for spec in "$@"; do
        apt source --print-uris "$spec"
      done
      exit
    fi
    for spec in "$@"; do
      apt source --download-only "$spec" >/dev/null
    done
    ;;

  *)
    echo "jammy.sh: unknown command $cmd" >&2
    exit 2
    ;;
esac
