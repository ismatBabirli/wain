#!/bin/sh
# The Wain Cloud phone proof (#256, #255): one pass of the iPhone UI test or the Android driver
# against scratch wain-serves and a stand-in for the site's Cloud routes and push relay. No
# Cloud provider, no billing, no account, nothing of ~/.wain or wainhq.com.
#
#   WAIN_SERVE=<wain-serve> SIM=<simulator id> apps/ios/WainUITests/cloud-proof/proof.sh ios light|dark [large]
#   WAIN_SERVE=<wain-serve> ANDROID_HOME=<sdk> apps/ios/WainUITests/cloud-proof/proof.sh android light|dark [large]
#
# TEST=CloudProjectsTests (iOS) or TEST=projects (Android) runs the Projects pass (#259) instead,
# TEST=CloudBotsTests (iOS) or TEST=bots (Android) the bots on Cloud pass (#258),
# TEST=CloudBoatTests (iOS) or TEST=boat (Android) the reader's own Boat (#260),
# TEST=CloudBoatTests/testCloudTerms (iOS) or TEST=terms (Android) its Cloud terms step,
# TEST=CloudBillingTests (iOS) or TEST=billing (Android) plans and spend (#255), and
# TEST=CloudTasksTests/testVaultCloudKeys (iOS) or TEST=vault (Android) Cloud keys in Vault (#257).
# SIGN_IN=1 runs the agent sign-in pass instead (#257): Settings → Cloud's Your accounts and the
# paste sheet, then a start on the spare machine whose claude is signed out, its card, its login
# in the task's terminal, and the task once signed in. The machine's claude is fake-agent/claude.
#
# WAIN_SERVE is `cargo build --no-default-features --features serve --bin wain-serve` from
# apps/desktop/src-tauri. Android wants the debug app installed on the one running emulator,
# which reaches the servers at 10.0.2.2. Homes, logs and shots go to $WAIN_PROOF
# (/tmp/wain-cloud-proof by default). Every server stops when the pass ends.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
export WAIN_PROOF=${WAIN_PROOF:-/tmp/wain-cloud-proof}
export PYTHONDONTWRITEBYTECODE=1
offset=${WAIN_PROOF_OFFSET:-0}
R=$WAIN_PROOF
: "${WAIN_SERVE:?set WAIN_SERVE to a wain-serve binary}"
mkdir -p "$R/logs" "$R/shots/ios"
rm -f "$R/sign-in-go"
python3 "$HERE/seed.py" > /dev/null && echo '{}' > "$R/scenario.json" || exit 1
SIGN_IN=${SIGN_IN:-}

PIDS=""
if [ "${PAUSE_PROOF:-}" = 1 ]; then rm -f "$R/pause-reply-go" "$R/pause-prompts.txt"; fi
rm -f "$R"/pushes.jsonl "$R"/push-*.json
SIM=${SIM:-} node "$HERE/site.mjs" > "$R/logs/site.log" 2>&1 & PIDS="$PIDS $!"
for spec in acct:47301 m1:47303 m2:47304 m3:47305 b1:47306 b3:47308; do
  n=${spec%%:*}; base=${spec##*:}; p=$((base + offset))
  path=$PATH; boat=
  [ "$n" = m3 ] && path=$HERE/slow-gh:$PATH
  [ "$n" = m3 ] && [ -n "$SIGN_IN" ] && { path=$HERE/fake-agent:$PATH; boat=c3; }
  if [ "$n" = m1 ] && [ "${PAUSE_PROOF:-}" = 1 ]; then path=$HERE/fake-agent:$PATH; boat=c1; fi
  # The account's server relays pushes through the stand-in, and reads Cloud's warnings every 5s.
  env HOME="$R/homes/$n/user" WAIN_HOME="$R/homes/$n" WAIN_NO_ANALYTICS=1 PATH="$path" ${boat:+BOAT_ID=$boat} WAIN_PROOF="$R" \
    HTTPS_PROXY=http://127.0.0.1:1 HTTP_PROXY=http://127.0.0.1:1 ALL_PROXY=http://127.0.0.1:1 NO_PROXY=127.0.0.1,localhost,10.0.2.2 \
    WAIN_ACCOUNT_URL=http://127.0.0.1:$((47310 + offset)) WAIN_CLOUD_ALERTS_EVERY=5 \
    "$WAIN_SERVE" --port "$p" > "$R/logs/$n.log" 2>&1 &
  PIDS="$PIDS $!"
done
trap 'kill $PIDS 2>/dev/null; wait $PIDS 2>/dev/null' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
sleep 6
for pid in $PIDS; do
  kill -0 "$pid" 2>/dev/null || { echo "A proof server failed to start. See $R/logs."; exit 1; }
done

case $1 in
  ios)
    : "${SIM:?set SIM to a booted simulator id}"
    cd "$HERE/../.." && xcodegen generate -q || exit 1
    test=${TEST:-CloudTasksTests/testCloudTasks}; [ -n "$SIGN_IN" ] && test=${TEST:-CloudTasksTests/testAgentSignIn}
    LOG="$R/logs/ios-$(echo "$test" | tr / -)-$2${3:-}.log"
    # A fresh app: no org, skipped notice or pairing left from a pass before.
    xcrun simctl uninstall "$SIM" com.plorigo.wain.ios 2>/dev/null
    status=0
    env TEST_RUNNER_WAIN_URL=ws://127.0.0.1:$((47301 + offset)) TEST_RUNNER_WAIN_TOKEN="$(cat "$R/homes/acct/serve-token")" \
      TEST_RUNNER_CLOUD_SCENARIO="$R/scenario.json" TEST_RUNNER_SHOTS="$R/shots/ios" TEST_RUNNER_MODE="$2" \
      TEST_RUNNER_PROOF="$R" \
      ${SIGN_IN:+TEST_RUNNER_SIGN_IN_GO="$R/sign-in-go"} ${3:+TEST_RUNNER_TEXT=$3} \
      xcodebuild test -project Wain.xcodeproj -scheme Wain -destination "id=$SIM" -parallel-testing-enabled NO \
      ${WAIN_PROOF_DERIVED:+-derivedDataPath "$WAIN_PROOF_DERIVED"} \
      -only-testing:WainUITests/$test > "$LOG" 2>&1 || status=$?
    grep -E "error:|Test Case .*(passed|failed)" "$LOG" || true
    exit "$status" ;;
  android)
    case ${TEST:-} in
      projects|boat|bots|billing|terms|vault) python3 "$HERE/android_$TEST.py" "$2" ${3:+"$3"} ;;
      pause) python3 "$HERE/android_pause.py" "$2" ;;
      *) SIGN_IN=$SIGN_IN python3 "$HERE/android.py" "$2" ${3:+"$3"} ;;
    esac ;;
  ordering) node "$HERE/pause-ordering.mjs" ;;
  desktop)
    cd "$HERE/../../../desktop" || exit 1
    WAIN_HOME="$R/homes/acct" WAIN_NO_ANALYTICS=1 WAIN_ACCOUNT_URL=http://127.0.0.1:$((47310 + offset)) \
      HTTPS_PROXY=http://127.0.0.1:1 HTTP_PROXY=http://127.0.0.1:1 ALL_PROXY=http://127.0.0.1:1 NO_PROXY=127.0.0.1,localhost pnpm tauri dev
    ;;
  *) echo "usage: proof.sh ios|android light|dark [large] | ordering"; exit 2 ;;
esac
