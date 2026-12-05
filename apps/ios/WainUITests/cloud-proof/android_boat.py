"""Drives the Android app through the reader's own Boat for the #260 proof, against the scratch
servers proof.sh starts (`TEST=boat proof.sh android light|dark [large]`): New task with Your Boat
and its machine menu, then Settings › Cloud's Boat row connected with its menu open, not
connected, and with its key refused. "Cloud 7 · Your own Boat" on "Android — tabs"."""
from droid import *  # noqa: F403


def open_cloud():
    tap("Machines", timeout=30)
    tap("Settings", exact=True)
    tap("Cloud", exact=True, timeout=30)


def boat_row(line):
    """Scrolls Settings › Cloud down to the Boat row, below the fold at 200%, and waits for its line."""
    check("Your accounts", "no Your accounts", timeout=30)
    for _ in range(4):
        if find(line, timeout=2):
            break
        adb("shell", "input", "swipe", "540", "1700", "540", "700", "600")
        time.sleep(1)
    check(line, f"the Boat row doesn't say {line!r}")


# The Boat is read when Cloud first is, so it is connected before the app asks.
scenario({} if LARGE else {"boat": "connected"})
pair()
if LARGE:
    open_cloud()
    boat_row("Not connected")
    shot("boat-largest")
    print("FAILS", len(fails))
    sys.exit(1 if fails else 0)

tap("New task")
check("Machine", "New task never opened")
tap("Machine", exact=True)
tap("Your Boat", exact=True)
check("Size", "no Size row on Your Boat")
shot("new-task-boat")
tap("Machine", exact=True)
check("Billed by Boat", "the Your Boat row doesn't say Billed by Boat")
shot("boat-machine-menu")
back()
back()

open_cloud()
boat_row("Connected as plorigo-boat")
shot("boat-connected")
tap("Boat options")
check("Remove", "no Boat menu")
shot("boat-menu")
back()
for name, state, line in (("boat-not-connected", {}, "Not connected"),
                          ("boat-key-refused", {"boat": "key_refused"}, "Boat refused the key")):
    scenario(state)
    # Out and in again: the page reads the Boat afresh each time it opens.
    back()
    tap("Cloud", exact=True, timeout=30)
    boat_row(line)
    shot(name)
scenario({})
print("FAILS", len(fails))
sys.exit(1 if fails else 0)
