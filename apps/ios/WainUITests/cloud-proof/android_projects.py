"""Drives the Android app through Settings › Cloud › Projects and New task's no-base notice for the
#259 proof, against the scratch servers proof.sh starts (`TEST=projects proof.sh android light|dark [large]`)."""
from droid import *  # noqa: F403


def open_cloud():
    tap("Machines")
    tap("Settings", exact=True)
    tap("Cloud", exact=True, timeout=30)


pair()
open_cloud()
check("plorigo/wain", "no Projects card", timeout=30)
if LARGE:
    # At 200% the Projects card sits below the fold, and the dump holds only what is on screen.
    adb("shell", "input", "swipe", "540", "1800", "540", "700", "600")
    time.sleep(1)
check("plorigo/wainhq-site", "the building project isn't listed")
shot("projects-list")

tap("plorigo/wain", exact=True)
check("Rebuild", "no Rebuild on a ready base")
shot("projects-setup")
if LARGE:
    # Steps and the log must wrap at 200% too.
    back()
    adb("shell", "input", "swipe", "540", "1800", "540", "700", "600")
    tap("plorigo/wainhq-site", exact=True)
    check("Cancel", "no Cancel on a running build")
    shot("projects-building")
    print("FAILS", len(fails))
    sys.exit(1 if fails else 0)

tap("Show value of STRIPE_SECRET_KEY")
check("proof-only-not-a-key", "the value never showed")
tap("Hide value of STRIPE_SECRET_KEY")
tap("STRIPE_SECRET_KEY", exact=True)
check("Value", "no edit sheet")
tap("Value", exact=True)
type_text("proof-only-new-value")
shot("projects-edit-env")
tap("Save", exact=True)
check("Out of date", "a saved setup didn't put the base out of date")
back()

tap("plorigo/wainhq-site", exact=True)
check("Cancel", "no Cancel on a running build")
check("Step 3 of 5 · Build web", "the base doesn't say its step")
shot("projects-building")
back()

tap("Organization, Plorigo")
tap("Chatale AI", exact=True)
tap("chatale-ai/chatale-app", exact=True, timeout=30)
check("Failed at Test api", "the failed step isn't named")
shot("projects-failed")
back()
tap("Organization, Chatale AI")
tap("Plorigo", exact=True)

scenario({"readOnly": True})
tap("plorigo/wain", exact=True, timeout=30)
check("Only someone who can push to plorigo/wain", "no read-only line")
if find("Rebuild", timeout=2):
    fail("a reader who can't push can build")
shot("projects-read-only")
scenario({})
back()
back()
back()

# New task on Cloud for a repo with no base.
scenario({"noBase": True})
tap("New task")
check("Machine", "New task never opened")
tap("Prompt")
type_text("Fix the login redirect loop and open a PR.")
back()  # the keyboard
tap("Machine", exact=True)
tap("Cloud", exact=True)
tap("Project", exact=True)
tap("plorigo/wain", exact=True, timeout=30)
check("plorigo/wain has no base yet.", "no notice for a repo with no base")
check("Start anyway", "Start doesn't read Start anyway")
shot("projects-notice")
tap("Set up", exact=True)
check("Build base", "Set up opened no project")
back()
tap("Don't ask for this project", exact=True)
if find("Set up", timeout=3, exact=True):
    fail("Don't ask left the notice up")
check("Start task", "Start didn't go back to Start task")
scenario({})
print("FAILS", len(fails))
sys.exit(1 if fails else 0)
