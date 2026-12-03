#!/bin/sh
# Inside a bare base image: the pack's Xvfb, then the reader's full Chrome on
# it, started the way wain-serve starts them (human.rs), but with a DevTools
# port for check.mjs to drive. The server itself never gives this browser one.
#
#   desktop.sh <chrome folder> <port>
# Xvfb's and Chrome's output land in /out.
set -eu
chrome=$1 port=$2

# As wain-serve sets a display up (human.rs): Xvfb runs xkbcomp from its
# working directory, and the keymap folder it names with -xkbdir is where the
# compiled keymap is written and read back, so that folder is the display's
# own, linking to the pack's keymaps. xkbcomp never searches it for includes,
# so its wrapper names the pack's keymaps with -I.
mkdir -p /tmp/display
for f in /display/xkb/*; do
  ln -s "$f" /tmp/display/
done
printf '#!/bin/sh\nexec /display/bin/xkbcomp -I/display/xkb "$@"\n' >/tmp/display/xkbcomp
chmod 700 /tmp/display/xkbcomp
cd /tmp/display
/display/bin/Xvfb -displayfd 3 -screen 0 1440x900x24 -nolisten tcp -xkbdir /tmp/display -noreset -extension GLX \
  3>/tmp/display/number 2>/out/xvfb.log &
for _ in $(seq 100); do
  [ -s /tmp/display/number ] && break
  sleep 0.1
done
if [ ! -s /tmp/display/number ]; then
  echo "Xvfb did not start" >&2
  cat /out/xvfb.log >&2
  exit 1
fi

exec env DISPLAY=":$(cat /tmp/display/number)" XKB_CONFIG_ROOT=/display/xkb "$chrome/chrome" \
  --no-sandbox --remote-debugging-port="$port" --ozone-platform=x11 --user-data-dir=/tmp/profile \
  --window-size=1440,900 --no-first-run --no-default-browser-check --mute-audio --password-store=basic \
  --use-mock-keychain about:blank 2>/out/chromium-desktop.log
