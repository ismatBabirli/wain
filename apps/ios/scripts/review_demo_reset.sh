#!/bin/sh
# Rebuilds the App Review demo from the store seed: two bots, three projects,
# finished tasks, routines, and live question and permission cards. Keeps the
# demo's own token and tunnel, so the connect line in the review notes still
# works afterwards. Run it before each submission: cards vanish once answered.
set -eu
export PATH="$HOME/.local/bin:$PATH"
SEED="$HOME/demo-seed/store_seed.py"
ROOT="$HOME/demo"
DEMO="$ROOT/home"
KEEP="$HOME/.config/wain-demo/keep"
mkdir -p "$KEEP"

systemctl --user stop wain.service 2>/dev/null || true
for f in serve-token settings.json opentunnel; do
  if [ -e "$DEMO/$f" ]; then rm -rf "${KEEP:?}/$f"; cp -a "$DEMO/$f" "$KEEP/"; fi
done

python3 -I "$SEED" "$ROOT" >/dev/null

# The seed's token is printed in a public repo; this box has its own, even
# where a home seeded by hand already saved the seed's.
if [ ! -s "$KEEP/serve-token" ] || cmp -s "$KEEP/serve-token" "$DEMO/serve-token"; then
  (umask 077; od -An -tx1 -N32 /dev/urandom | tr -d ' \n' > "$KEEP/serve-token")
fi
for f in serve-token settings.json opentunnel; do
  if [ -e "$KEEP/$f" ]; then rm -rf "${DEMO:?}/$f"; cp -a "$KEEP/$f" "$DEMO/"; fi
done

systemctl --user start wain.service
sleep 3
WAIN_HOME="$DEMO" python3 -I "$SEED" live
