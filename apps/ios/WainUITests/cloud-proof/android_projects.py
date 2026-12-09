"""Drives the Android app through Settings › Cloud › Projects and New task's no-base notice for the
#259 proof, against the scratch servers proof.sh starts (`TEST=projects proof.sh android light|dark [large]`)."""
from droid import *  # noqa: F403


def open_cloud():
    tap("Machines")
    tap("Settings", exact=True)
    tap("Cloud", exact=True, timeout=30)


def projects():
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
        return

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

def scroll_to(words):
    for _ in range(4):
        if find(words, timeout=1, exact=True):
            return
        adb("shell", "input", "swipe", "540", "1800", "540", "700", "550")


def notice():
    scenario({"noBase": True})
    tap("New task")
    check("Machine", "New task never opened")
    tap("Prompt")
    draft = "Fix the login redirect loop and open a PR."
    type_text(draft)
    back()
    tap("Machine", exact=True)
    tap("Cloud", exact=True)
    tap("Project", exact=True)
    tap("plorigo/wain", exact=True, timeout=30)
    scroll_to("Build base")
    check("plorigo/wain has no base yet.", "no notice for a repo with no base")
    check("Set up once so future Cloud sessions start with dependencies installed.", "missing benefit")
    check("A base is optional. Without one, the task installs dependencies as it runs.", "missing optional copy")
    check("Don't ask for this project", "missing opt-out")
    scroll_to("Start without a base")
    check("Start without a base", "Start doesn't read Start without a base")
    shot("projects-notice")
    if LARGE:
        return

    tap("Build base", exact=True)
    check("Not built", "New task's Build base did not open setup without building")
    check("Build base", "missing project page Build base")
    shot("projects-notice-setup")
    scenario({"noBase": True, "readOnly": True})
    tap("Build base", exact=True)
    check("Ask a repository maintainer for push access.", "permission loss did not make setup read-only")
    if find("Build base", timeout=1, exact=True):
        fail("read-only setup can build")
    shot("projects-notice-read-only")
    back()
    scroll_to("Choose another project")
    check("Push access required", "no denial after permission loss")
    if find("Start without a base", timeout=1, exact=True):
        fail("denied task can start")
    shot("projects-notice-denied")

    scenario({"noBase": True})
    tap("Choose another project", exact=True)
    tap("plorigo/wain", exact=True)
    check(draft, "Build base or permission denial lost the draft")
    scroll_to("Build base")
    tap("Build base", exact=True)
    tap("Build base", exact=True)
    check("Step 3 of 5", "project page Build base did not start the fixture build")
    back()
    scroll_to("Don't ask for this project")
    tap("Don't ask for this project", exact=True)
    scroll_to("Start task")
    check("Start task", "opt-out didn't restore Start task")
    if find("Build base", timeout=1, exact=True):
        fail("opt-out left the notice up")

    if not find("Project", timeout=2, exact=True):
        adb("shell", "input", "swipe", "540", "900", "540", "1350", "500")
    if not find("Project", timeout=2, exact=True):
        tap("New task", exact=True)
    tap("Project", exact=True)
    tap("plorigo/site", exact=True)
    scroll_to("Build base")
    check("plorigo/site has no base yet.", "opt-out leaked to a different repo")
    scroll_to("Start without a base")
    scenario({"noBase": True, "readOnly": True})
    tap("Start without a base", exact=True)
    scroll_to("Choose another project")
    check("Push access required", "stale start permission did not show the denial")
    scenario({"noBase": True, "recordStart": True, "place": "busy", "holds": {"plorigo/site": ["o1", "o2"]}})
    tap("Choose another project", exact=True)
    tap("plorigo/wain", exact=True)
    tap("Project", exact=True)
    tap("plorigo/site", exact=True)
    scroll_to("Start without a base")
    tap("Start without a base", exact=True)
    check("Which organization pays?", "The new repo did not offer its own payer")
    tap("Chatale AI", exact=True)
    check("Retry", "Start did not reach the disposable fixture")
    with open(f"{R}/start-request.json") as request:
        if json.load(request) != {"repo": "plorigo/site", "org": "org_chatale4", "task": draft}:
            fail("Start did not use the original prompt, project and payer")


pair()
if not os.environ.get("BASE_NOTICE_ONLY"):
    projects()
if not LARGE or os.environ.get("BASE_NOTICE_ONLY"):
    notice()
scenario({})
print("FAILS", len(fails))
sys.exit(1 if fails else 0)
