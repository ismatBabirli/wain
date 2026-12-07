"""Drives the Android app through the Cloud terms step for the #260 proof, against the scratch
servers proof.sh starts (`TEST=terms proof.sh android light|dark [large]`): Sign in with Boat asks
first, ticked as drawn, Not now leaves its line on the Boat row, Use an API key goes on to the key,
and a Boat connected on an earlier version is asked again, titled "The Cloud terms changed", as
Settings › Cloud opens. "Cloud 7 · Your own Boat" on "Android — tabs"."""
from droid import *  # noqa: F403
from android_boat_steps import open_cloud, boat_row

TICK = "I accept the Cloud terms"

scenario({"termsUnaccepted": True})
pair()
open_cloud()
boat_row("Not connected")

tap("Sign in with Boat", exact=True)
check("Accept the Cloud terms", "Sign in with Boat opened no terms step")
tap(TICK, exact=True)
if LARGE:
    # As drawn: scrolled to the end, Continue and Not now on screen.
    for _ in range(2):
        adb("shell", "input", "swipe", "540", "1900", "540", "1100", "600")
        time.sleep(1)
    check("Not now", "Not now isn't on screen at 200%")
    shot("terms-largest")
    print("FAILS", len(fails))
    sys.exit(1 if fails else 0)
shot("terms-accept")
tap("Not now", exact=True)
boat_row("Not connected · Cloud terms not accepted")
shot("terms-not-now")

# Use an API key: the same step, its button Continue, then the key.
tap("Use an API key", exact=True)
check(TICK, "Use an API key opened no terms step")
tap(TICK, exact=True)
tap("Continue", exact=True)
check("Add a Boat API key", "Continue didn't go on to the key")
back()

# Connected on an earlier version: asked again on opening, and Continue accepts alone.
scenario({"boat": "connected", "termsUnaccepted": True})
back()
tap("Cloud", exact=True, timeout=30)
check("The Cloud terms changed", "a connected reader wasn't asked again", timeout=30)
check("What changed", "no What changed link")
tap(TICK, exact=True)
shot("terms-changed")
tap("Continue", exact=True)
boat_row("Connected as plorigo-boat")
scenario({})
print("FAILS", len(fails))
sys.exit(1 if fails else 0)
