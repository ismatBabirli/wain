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
#   jammy.sh display <stage> <list>             Xvfb, its keymap compiler and keymaps;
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
    # The image's own packages up to the snapshot's, so every library the pack
    # takes is the snapshot's and its source is there: the image's libkrb5-3
    # was a version the snapshot's sources no longer carry.
    apt upgrade -y >/dev/null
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

  display)
    stage=$1 list=$2
    debs=$(mktemp -d) root=$(mktemp -d)
    (cd "$debs" && apt download xvfb x11-xkb-utils xkb-data)
    mkdir -p "$stage/bin" "$stage/licenses"
    : >"$list"
    for deb in "$debs"/*.deb; do
      dpkg-deb -x "$deb" "$root"
      pkg=$(dpkg-deb -f "$deb" Package)
      cp -L "$root/usr/share/doc/$pkg/copyright" "$stage/licenses/$pkg.copyright"
      echo "$pkg $(dpkg-deb -f "$deb" Version)" >>"$list"
    done
    cp "$root/usr/bin/Xvfb" "$root/usr/bin/xkbcomp" "$stage/bin/"
    # `compiled` is a link to /var/lib/xkb, which the patch below replaces.
    cp -r "$root/usr/share/X11/xkb" "$stage/xkb"
    rm -f "$stage/xkb/compiled"
    # Xvfb runs its keymap compiler from a folder fixed at build time,
    # /usr/bin, which a server without root cannot fill, and writes the
    # compiled keymap to /var/lib/xkb/. Each is one string in the binary; both
    # become the working directory, which wain-serve makes private to each
    # display and puts an xkbcomp wrapper in (human.rs). The same length,
    # NUL-padded, so nothing else in the file moves.
    xvfb=$stage/bin/Xvfb
    for s in /usr/bin /var/lib/xkb/; do
      n=$(grep -c -a -o -P "\x00\Q$s\E\x00" "$xvfb" || true)
      if [ "$n" != 1 ]; then
        echo "::error::Xvfb holds $s $n times, not once: the patch would miss or hit something else" >&2
        exit 1
      fi
    done
    perl -0777 -pi -e '
      s|\x00/usr/bin\x00|"\x00.".("\x00" x 7)."\x00"|e or die "no xkbcomp folder\n";
      s|\x00/var/lib/xkb/\x00|"\x00./".("\x00" x 11)."\x00"|e or die "no keymap folder\n";
    ' "$xvfb"
    ;;

  zip)
    stage=$1 out=$2 epoch=$3
    rm -f "$out"
    cd "$stage"
    # Same names, order, modes and times, and no uid/gid or extended-time
    # fields (-X): the archive's bytes depend on its contents alone.
    find . -mindepth 1 -type d -exec chmod 0755 {} +
    find . -type f -exec chmod 0644 {} +
    # The display's programs run, so they unpack executable.
    if [ -d bin ]; then
      chmod 0755 bin/*
    fi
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
