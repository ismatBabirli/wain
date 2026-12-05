"""Steps the Boat drivers share: Settings › Cloud, and the Boat row's line."""
from droid import *  # noqa: F403


def open_cloud():
    tap("Machines", timeout=30)
    tap("Settings", exact=True)
    tap("Cloud", exact=True, timeout=30)


def boat_row(line):
    """Scrolls Settings › Cloud down to the Boat row, below the fold at 200%, and waits for its line."""
    # At 200% Your accounts itself is below the fold, so scroll before asking for anything. A node
    # with no children is falsy, hence `is not None`.
    for _ in range(6):
        if find(line, timeout=4, exact=True) is not None:
            return
        adb("shell", "input", "swipe", "540", "1700", "540", "1000", "600")
        time.sleep(1)
    check(line, f"the Boat row doesn't say {line!r}")
