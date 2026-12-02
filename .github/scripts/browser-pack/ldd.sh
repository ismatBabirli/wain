#!/bin/sh
# What the pinned chrome-headless-shell cannot find on this system. pack.sh
# runs it inside each bare base image.
#
#   ldd.sh missing <pack dir> <chromium dir>
#       Every soname Chromium, its own libraries or a library in the pack
#       needs and this system lacks, with the pack on the library path: the
#       walk that grows the pack.
#   ldd.sh gapfill <pack lib dir> <active dir> <chromium dir> <nss file>...
#       What a server does with the pack (#169): link into <active> only the
#       libraries ldd says are missing, then ldd again, until nothing is.
#       Prints each library linked; fails naming any the pack lacks.
set -eu

# ldd over each file with $1 as the library path. Prints the sonames not found;
# a library found in too old a version fails the run.
scan() {
  path=$1
  shift
  out=$(mktemp)
  for f in "$@"; do
    case $f in *.chk) continue ;; esac
    LD_LIBRARY_PATH=$path ldd "$f" >>"$out" 2>&1 || true
  done
  if grep 'version .* not found' "$out" >&2; then
    exit 1
  fi
  awk '/=> not found/ { print $1 }' "$out" | sort -u
  rm -f "$out"
}

mode=$1
shift
case $mode in
  missing)
    pack=$1 chrome=$2
    scan "$pack" "$chrome/chrome-headless-shell" "$chrome"/*.so* "$pack"/*
    ;;

  gapfill)
    pack=$1 active=$2 chrome=$3
    shift 3
    mkdir -p "$active"
    while :; do
      missing=$(scan "$active" "$chrome/chrome-headless-shell" "$chrome"/*.so* "$active"/*)
      [ -n "$missing" ] || break
      for soname in $missing; do
        if [ ! -e "$pack/$soname" ]; then
          echo "the pack has no $soname" >&2
          exit 1
        fi
        if [ -e "$active/$soname" ]; then
          echo "$soname is linked and still not found" >&2
          exit 1
        fi
        ln -s "$pack/$soname" "$active/$soname"
        echo "$soname"
        # libnss3 opens its modules from its own folder, never through ldd.
        if [ "$soname" = libnss3.so ]; then
          for f in "$@"; do
            ln -sf "$pack/$f" "$active/$f"
          done
        fi
      done
    done
    ;;

  *)
    echo "ldd.sh: unknown mode $mode" >&2
    exit 2
    ;;
esac
