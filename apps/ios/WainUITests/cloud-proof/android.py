"""Drives the Android app through the Wain Cloud states for the #256 proof, or with SIGN_IN set
the agent sign-in states for #257, against the scratch servers proof.sh starts.
Usage: python3 android.py light|dark [large]. Finds what to
tap in `uiautomator dump` by text or content description; screenshots go to $WAIN_PROOF/shots."""
from droid import *  # noqa: F403


def menu_machine():
    tap("Machine", exact=True)


def pick_local(name):
    """One of the MacBook Pro's own projects; the same one again asks nothing, so step off it first."""
    row = find("Project", exact=True)
    current = [n for n in nodes() if (n.get("text") or "") in ("wain", "site", "infra")]
    for target in (["site", name] if any(n.get("text") == name for n in current) else [name]):
        tap("Project", exact=True)
        tap(target, exact=True)
        check("Start task", "not back on New task")


def remove_key():
    tap("Claude (Anthropic) options")
    tap("Remove", exact=True)
    check("Remove your Anthropic API key?", "no remove confirm")
    tap("Remove", exact=True)


def sign_in():
    """The agent sign-in pass (#257): Your accounts and its paste sheet, then a start on a machine
    whose claude is signed out: the card, its login in the task's terminal, the task once signed in."""
    if not LARGE:
        scenario({"accounts": {"anthropic": {"last4": "4f2a", "way": "key"}}})
        tap("Machines")
        tap("Settings", exact=True)
        tap("Cloud", exact=True)
        check("API key ····4f2a · in your Vault", "no key on the Claude row", timeout=30)
        check("Cloud tasks use", "no Cloud tasks use row")
        adb("shell", "input", "swipe", "500", "1600", "500", "700", "400")
        shot("your-accounts")
        remove_key()
        tap("Add an Anthropic API key", exact=True)
        check("Anthropic API key", "no paste sheet")
        shot("add-key")
        # A placeholder drawn over a text field is not in the dump; the sheet has one field.
        field = next((n for n in nodes() if n.get("class") == "android.widget.EditText"), None)
        if field is None:
            fail("no key field")
        else:
            adb("shell", "input", "tap", *map(str, center(field)))
            time.sleep(1.2)
        type_text("sk-ant-proof-000000000000000000009b1c")
        back()  # the keyboard
        tap("Save", exact=True)
        check("API key ····9b1c · in your Vault", "the saved key isn't on its row")
        # Signed out again, so the start below asks.
        remove_key()
        check("Add an Anthropic API key", "the key stayed")
        back()
        back()

    tap("New task")
    check("Machine", "New task never opened")
    tap("Prompt")
    type_text("The login page sends you back to itself after sign-in. Fix it and open a PR.")
    back()  # the keyboard
    menu_machine()
    tap("Cloud", exact=True)
    tap("Project", exact=True)
    tap("plorigo/wain", exact=True, timeout=30)
    tap("Start task", exact=True)
    check("Sign in to Claude", "the start never asked to sign in", timeout=120)
    check("Sends once you sign in to Claude", "the held message doesn't say what it waits on")
    shot("largest-text" if LARGE else "sign-in-card")
    if LARGE:
        return
    tap("Sign in with Claude", exact=True)
    check("Signing in to Claude", "the login's terminal never opened", timeout=90)
    if find("Add to chat", timeout=1):
        fail("a sign-in's terminal offers Add to chat")
    time.sleep(2)
    shot("signing-in")
    # Stands in for the code typed back: the machine's claude takes it as signed in.
    open(f"{R}/sign-in-go", "w").close()
    check("Signed in to Claude", "the task never said it signed in", timeout=90)
    shot("signed-in")


pair()

if os.environ.get("SIGN_IN"):
    sign_in()
    print("FAILS", len(fails))
    sys.exit(1 if fails else 0)

tab("Tasks")
check("Fix the flaky worktree test", "the Cloud tasks never listed", timeout=40)
shot("tasks-list")

tap("New task")
check("Machine", "New task never opened")
if LARGE:
    tap("Prompt")
    type_text("Fix the login redirect loop and open a PR.")
    back()  # the keyboard
    menu_machine()
    tap("Cloud", exact=True)
    tap("Project", exact=True)
    tap("plorigo/wain", exact=True, timeout=30)
    check("Start task", "not back on New task")
    shot("largest-text")
    print("FAILS", len(fails))
    sys.exit(1 if fails else 0)

# The menu as drawn, on the MacBook Pro.
menu_machine()
check("Plorigo · $31.20 left", "the Cloud row doesn't name who pays")
tap("MacBook Pro", exact=True)
menu_machine()
check("Cloud", "no Cloud row")
shot("machine-menu")
tap("Cloud", exact=True)

tap("Size", exact=True)
check("Default", "the size menu doesn't mark the default")
shot("size-menu")
tap("4 vCPU · 8 GB", exact=True)

tap("Project", exact=True)
check("plorigo/wain", "no repos by organization", timeout=30)
check("Side Projects", "Side Projects' repos aren't grouped")
shot("projects-by-org")
tap("plorigo/wain", exact=True)
check("Start task", "not back on New task")
shot("new-task-cloud")

menu_machine()
tap("MacBook Pro", exact=True)
for name, state, line in [
    ("no-plan", {"holds": {"plorigo/wain": ["o3"], "plorigo/site": ["o3"]}}, "No plan on Side Projects"),
    ("out-of-time", {"refused": {"o1": {"code": "out_of_time", "message": "Plorigo is out of Cloud time"}}}, "Plorigo is out of Cloud time"),
    ("awake-cap", {"refused": {"o1": {"code": "machine_cap", "message": "Plorigo has 10 of 10 Cloud machines awake."}}}, "Plorigo has 10 of 10"),
    ("github", {"repoRefused": {"code": "no_org", "message": "Connect plorigo's GitHub to use Cloud."}}, "Connect plorigo's GitHub"),
]:
    scenario(state)
    pick_local("wain")
    menu_machine()
    check(line, f"the greyed row doesn't say {line!r}")
    if name == "github":
        check("Connect GitHub", "no Connect GitHub")
    shot(f"greyed-{name}")
    back()

scenario({"holds": {"plorigo/wain": ["o1", "o2"]}, "place": "clone"})
pick_local("wain")
menu_machine()
tap("Cloud", exact=True)
check("Which organization pays?", "two organizations hold the repo and nothing asked who pays")
shot("which-org-pays")
tap("Plorigo", exact=True)
check("Start task", "not back on New task")

tap("Prompt")
type_text("Fix the login redirect loop")
back()
tap("Start task", exact=True)
check("Sends once Claude Code starts", "the start opened no steps")
check("Cloning plorigo/wain", "the start never reached its clone", timeout=60)
time.sleep(3)
shot("starting")
back()

scenario({"holds": {"plorigo/wain": ["o1", "o2"]}, "place": "busy"})
tap("New task")
tap("Prompt")
type_text("Fix the login redirect loop")
back()
tap("Start task", exact=True)
if find("Which organization pays?", timeout=3):
    tap("Plorigo", exact=True)
check("Retry", "a refused start offered no Retry", timeout=30)
check("Cloud is busy", "the failure doesn't say why")
shot("failed-start")
back()

scenario({})
tab("Tasks")
tap("Fix the login redirect loop", exact=True)
check("Cloud · Awake", "the header doesn't say Awake")
shot("chat-title")
tap("Cloud · Awake")
check("Plorigo pays", "the sheet doesn't say who pays")
check("Cloud · 8 vCPU · 16 GB", "the sheet doesn't name the size")
shot("machine-sheet")
back()

for phase, words in (("saved", "will be deleted on 31 Jan"), ("deleted", "Deleted on 31 Jan")):
    scenario({"phases": {"c1": phase}})
    back()
    tap("Fix the login redirect loop", exact=True)
    check(words, f"no {phase} notice", timeout=30)
    shot(f"{phase}-task")
scenario({})
print("FAILS", len(fails))
sys.exit(1 if fails else 0)
