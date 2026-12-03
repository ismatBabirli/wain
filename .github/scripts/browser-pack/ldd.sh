#!/bin/sh
# What the pinned Chromiums and the display cannot find on this system.
# pack.sh runs it inside each bare base image, with both Chromium folders
# mounted at /chrome and the display's programs at /display.
#
#   ldd.sh missing <pack dir>
#       Every soname either Chromium, their own libraries, the display or a
#       library in the pack needs and this system lacks, with the pack on the
#       library path: the walk that grows the pack.
#   ldd.sh gapfill <shell|desktop> <pack lib dir> <active dir> <nss file>...
#       What a server does with the pack (#169, #209): link into <active> only
#       the libraries ldd says one set is missing, then ldd again, until
#       nothing is. `shell` is the agent's chrome-headless-shell; `desktop` the
#       reader's full Chrome and its display. Prints each library linked;
#       fails naming any the pack lacks.
set -eu

# The files a set's programs load, as the server lists them (pack.rs).
files() {
  case $1 in
    shell) set -- /chrome/chrome-headless-shell-*/chrome-headless-shell /chrome/chrome-headless-shell-*/*.so* ;;
    desktop) set -- /chrome/chrome-linux*/chrome /chrome/chrome-linux*/*.so* /display/bin/* ;;
  esac
  for f in "$@"; do
    [ -f "$f" ] && echo "$f"
  done
}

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
    pack=$1
    # shellcheck disable=SC2046
    scan "$pack" $(files shell) $(files desktop) "$pack"/*
    ;;

  gapfill)
    set=$1 pack=$2 active=$3
    shift 3
    mkdir -p "$active"
    while :; do
      # shellcheck disable=SC2046
      missing=$(scan "$active" $(files "$set") "$active"/*)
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
