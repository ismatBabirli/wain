#!/usr/bin/env bash
# Runs the Mac bundle command, and runs it again where it failed only because
# hdiutil could not eject the DMG's scratch image (#207).
#
#   bundle-retry.sh <command> [args...]
#
# The bundler's bundle_dmg.sh tries that eject three times over about six
# seconds, then gives up with "Resource busy"; something on the runner can hold
# a fresh volume longer. Tauri cannot build the DMG alone without building the
# app again, so a retry is the whole `tauri bundle` (sign, notarize, DMG,
# updater), about two minutes, and every artifact still comes from one run.
# Any other failure returns at once, with its own exit status.
set -uo pipefail

ATTEMPTS=3
log="$(mktemp)"
trap 'rm -f "$log"' EXIT

# The image file behind /dev/<disk>, read off `hdiutil info`.
image_of() {
  hdiutil info | awk -v dev="/dev/$1" '
    /^image-path/ { sub(/^image-path *: */, ""); path = $0 }
    $1 == dev { print path; exit }'
}

for attempt in $(seq "$ATTEMPTS"); do
  "$@" 2>&1 | tee "$log"
  status=${PIPESTATUS[0]}
  [ "$status" -eq 0 ] && exit 0
  disks=$(grep -o "couldn't eject \"disk[0-9]*\" - Resource busy" "$log" | grep -o 'disk[0-9]*' | sort -u)
  [ -n "$disks" ] || exit "$status"
  # Left attached, the scratch image and its file outlive the job on the
  # self-hosted Mac. Only create-dmg's own rw.<pid>.<name>.dmg is deleted.
  for d in $disks; do
    img=$(image_of "$d")
    if hdiutil detach -force "/dev/$d"; then
      case "${img##*/}" in rw.*.dmg) rm -f "$img" ;; esac
    fi
  done
  if [ "$attempt" -lt "$ATTEMPTS" ]; then
    echo "::warning::bundle_dmg.sh could not eject ${disks//$'\n'/ } (Resource busy); bundling again, try $((attempt + 1)) of $ATTEMPTS"
  fi
done
echo "::error::the DMG's scratch image stayed busy through $ATTEMPTS bundles"
exit "$status"
