"""Drives the Android app through the Wain Cloud states for the #256 proof, against the
scratch servers proof.sh starts. Usage: python3 android.py light|dark [large] [billing]. Finds
what to tap in `uiautomator dump` by text or content description; screenshots go to
$WAIN_PROOF/shots. `billing` (or TEST=billing) runs the plans and spend pass (#255) instead of
the Cloud tasks one, and TEXT=large runs either at the largest text, since proof.sh passes one
word after the mode."""
import json, os, re, shlex, subprocess, sys, time
import xml.etree.ElementTree as ET

R = os.environ.get("WAIN_PROOF", "/tmp/wain-cloud-proof")
ADB = [os.environ.get("ANDROID_HOME", "") + "/platform-tools/adb"] + (["-s", os.environ["ANDROID_SERIAL"]] if "ANDROID_SERIAL" in os.environ else [])
MODE = sys.argv[1]
LARGE = "large" in sys.argv[2:] or os.environ.get("TEXT") == "large"
BILLING = "billing" in sys.argv[2:] or os.environ.get("TEST") in ("billing", "CloudBillingTests")
SUFFIX = f"-{MODE}" + ("-large" if LARGE else "")
APP = "com.plorigo.wain"
os.makedirs(f"{R}/shots/android", exist_ok=True)
fails = []


def adb(*a, out=False):
    r = subprocess.run(ADB + list(a), capture_output=True, text=not out, timeout=60)
    return r.stdout


def nodes():
    for _ in range(3):
        raw = adb("exec-out", "uiautomator", "dump", "/dev/tty")
        i = raw.find("<?xml")
        j = raw.rfind("</hierarchy>")
        if i >= 0 and j > 0:
            return list(ET.fromstring(raw[i:j + 12]).iter("node"))
        time.sleep(1)
    return []


def label(n):
    return (n.get("text") or "") + "|" + (n.get("content-desc") or "")


def find(words, timeout=20, exact=False, gone=False):
    end = time.time() + timeout
    while time.time() < end:
        hits = [n for n in nodes() if any((w == t if exact else w in t) for t in (n.get("text") or "", n.get("content-desc") or "") for w in [words])]
        if bool(hits) != gone:
            return hits[0] if hits else True
        time.sleep(1)
    return None


def center(n):
    x1, y1, x2, y2 = map(int, re.findall(r"\d+", n.get("bounds")))
    return (x1 + x2) // 2, (y1 + y2) // 2


def tap(words, timeout=20, exact=False):
    n = find(words, timeout, exact)
    if n is None:
        fail(f"nothing reads {words!r}")
        return None
    x, y = center(n)
    adb("shell", "input", "tap", str(x), str(y))
    time.sleep(1.2)
    return n


def check(words, why, timeout=20):
    if find(words, timeout) is None:
        fail(why)


def fail(why):
    fails.append(why)
    print("FAIL", why, flush=True)
    shot(f"fail-{len(fails)}")


def type_text(text):
    adb("shell", "input", "text", text.replace(" ", "%s"))
    time.sleep(0.8)


def back():
    adb("shell", "input", "keyevent", "4")
    time.sleep(1.2)


def shot(name):
    time.sleep(1.2)
    png = subprocess.run(ADB + ["exec-out", "screencap", "-p"], capture_output=True, timeout=60).stdout
    open(f"{R}/shots/android/{name}{SUFFIX}.png", "wb").write(png)
    print("shot", name, flush=True)


def scenario(state):
    json.dump(state, open(f"{R}/scenario.json", "w"))


def tab(name):
    """A bottom tab: the lowest node reading the name, since the Tasks header reads it too."""
    for _ in range(20):
        hits = [n for n in nodes() if n.get("text") == name]
        if hits:
            x, y = center(max(hits, key=lambda n: center(n)[1]))
            adb("shell", "input", "tap", str(x), str(y))
            time.sleep(1.2)
            return
        time.sleep(1)
    fail(f"no {name} tab")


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


# Plans and spend (#255): the same states as the iPhone's CloudBillingTests, bar Manage on
# wainhq.com, which Android never shows.

def swipe(up=True):
    """Scrolls the page a screen's half, from its middle."""
    w, h = map(int, re.findall(r"(\d+)x(\d+)", adb("shell", "wm", "size"))[-1])
    a, b = (h * 3 // 4, h // 4) if up else (h // 4, h * 3 // 4)
    adb("shell", "input", "swipe", str(w // 2), str(a), str(w // 2), str(b), "400")
    time.sleep(1.2)


def tap_last(text, timeout=10):
    """The last node reading exactly `text`: a menu's popup is drawn after the row naming the same org."""
    end = time.time() + timeout
    while time.time() < end:
        hits = [n for n in nodes() if n.get("text") == text]
        if hits:
            x, y = center(hits[-1])
            adb("shell", "input", "tap", str(x), str(y))
            time.sleep(1.2)
            return
        time.sleep(1)
    fail(f"no {text!r} in the menu")


def open_cloud():
    """Settings sits in the Machines sheet, behind the tabs' machines button."""
    tap("Machines")
    tap("Settings", exact=True)
    tap("Cloud", exact=True, timeout=30)


def reopen_cloud():
    """Back out of Cloud and in again, which reads the plan afresh."""
    back()
    tap("Cloud", exact=True)


def leave_settings():
    back()
    back()


def pick_org(frm, to):
    tap(f"Organization, {frm}")
    tap_last(to)


delivered = 0
bodies = []


def push_to_app(words, timeout=40):
    """Waits for the account's server to send a push saying `words` through the stand-in relay,
    then hands every new one to the app as FCM would: the debug build's `pushPayload`, which it
    draws 3s later, so the app goes home at once and the alert lands as it would in the background."""
    global delivered
    path = f"{R}/pushes.jsonl"
    end = time.time() + timeout
    while time.time() < end:
        lines = open(path).read().splitlines() if os.path.exists(path) else []
        if lines[delivered:]:
            # An intent waits behind the lock screen; the alerts it draws don't.
            adb("shell", "wm", "dismiss-keyguard")
        for line in lines[delivered:]:
            alert = json.loads(line)
            data = {"title": alert.get("title", "Wain"), "body": alert.get("body", ""), "tag": alert.get("session", ""),
                    "wain": json.dumps({k: alert[k] for k in ("kind", "server", "session", "group") if k in alert})}
            adb("shell", f"am start -n {APP}/com.wainhq.wain.MainActivity --es pushPayload {shlex.quote(json.dumps(data))}")
            adb("shell", "input", "keyevent", "3")
            bodies.append(data["body"])
        delivered = len(lines)
        # One server tick can send two warnings, so the one asked for may have come with the last.
        if any(words in b for b in bodies):
            time.sleep(5)
            return True
        time.sleep(1)
    fail(f"no push saying {words!r}")
    return False


def lock_screen(name, *words):
    """Screen off and on: the lock screen with its alerts, as the boards draw them. An emulator
    with no screen lock wakes to the home screen instead, so the shade stands in."""
    adb("shell", "input", "keyevent", "223")
    time.sleep(1.5)
    adb("shell", "input", "keyevent", "224")
    time.sleep(2)
    shade = find(words[0], timeout=5) is None
    if shade:
        adb("shell", "cmd", "statusbar", "expand-notifications")
        time.sleep(1.5)
    for w in words:
        check(w, f"no {w!r} alert on the lock screen", timeout=10)
    shot(name)
    if shade:
        adb("shell", "cmd", "statusbar", "collapse")


def machine_menu_80():
    """Chatale AI at 80% pays for the repo: its Cloud row carries the mark."""
    scenario({"holds": {"plorigo/wain": ["o2"], "plorigo/site": ["o2"]}})
    tab("Tasks")
    tap("New task")
    check("Machine", "New task never opened")
    pick_local("wain")
    menu_machine()
    check("80% used", "the Cloud row has no 80% mark", timeout=30)
    shot("machine-menu-80")
    back()  # the menu
    back()  # the sheet


def billing_pass():
    open_cloud()
    check("$31.20 left", "no balance on Plorigo's plan", timeout=30)
    check("Renews", "no renewal under the plan")
    if find("Manage on wainhq.com", timeout=2):
        fail("Android links out to buy")
    shot("plus")
    if LARGE:
        leave_settings()
        machine_menu_80()
        return

    swipe(up=True)
    check("Biggest spenders", "no spenders card", timeout=5)
    shot("plus-usage")
    swipe(up=True)
    tap("Show all", exact=True)
    check("across 5 tasks", "Show all lists no spenders", timeout=5)
    shot("spenders")
    back()
    swipe(up=False)
    swipe(up=False)

    pick_org("Plorigo", "Chatale AI")
    check("Chatale AI has used 80%", "no 80% strip")
    shot("chatale-82")
    pick_org("Chatale AI", "Side Projects")
    check("Side Projects has no Cloud plan.", "no no-plan row")
    shot("no-plan")
    pick_org("Side Projects", "Plorigo")

    for state, words in (("out", "Plorigo is out of Cloud time"), ("lapse7", "will be deleted on"),
                         ("lapse1", "Tomorrow,"), ("deleted", "were deleted on")):
        scenario({"plorigo": state})
        reopen_cloud()
        check(words, f"no {state} words")
        shot(f"plorigo-{state}")

    # A task whose machine paused at $0 says so at the end of its chat.
    scenario({"plorigo": "out", "phases": {"c1": "paused"}, "pausedFor": {"c1": "no_credit"}})
    leave_settings()
    tab("Tasks")
    tap("Fix the login redirect loop", exact=True)
    check("Paused: Plorigo is out of Cloud time.", "no paused line", timeout=30)
    shot("task-paused")
    back()

    machine_menu_80()

    # Left on Chatale AI, so a tap on Plorigo's warning has its org to move to.
    scenario({})
    open_cloud()
    pick_org("Plorigo", "Chatale AI")
    check("Chatale AI has used 80%", "no 80% strip")
    leave_settings()

    # The warnings the server held while the relay said push off go out once it is on, with the
    # app in the background.
    adb("shell", "input", "keyevent", "3")
    scenario({"pushes": True, "plorigo": "out"})
    push_to_app("Plorigo is out of Cloud time")
    push_to_app("Chatale AI has used 80%", timeout=20)
    lock_screen("pushes-80-and-0", "Plorigo is out of Cloud time", "Chatale AI has used 80%")
    scenario({"pushes": True, "plorigo": "lapse7"})
    push_to_app("will be deleted on")
    scenario({"pushes": True, "plorigo": "lapse1"})
    push_to_app("Tomorrow,")
    lock_screen("pushes-7-and-1", "will be deleted on", "Tomorrow,")

    # Unlocked, from the shade: a tap opens Settings → Cloud on the warning's org.
    adb("shell", "wm", "dismiss-keyguard")
    time.sleep(1)
    adb("shell", "cmd", "statusbar", "expand-notifications")
    time.sleep(1.5)
    # The shade bundles an app's alerts, Wain's on top; a tap on the bundle opens the app with no
    # alert behind it, so open the bundle out and tap the warning itself.
    bundle = next((n for n in nodes() if n.get("resource-id") == "android:id/expand_button"), None)
    if bundle is not None:
        x, y = center(bundle)
        adb("shell", "input", "tap", str(x), str(y))
        time.sleep(1.5)
    tap("Tomorrow,")
    check("Organization, Plorigo", "the push opened no Settings → Cloud on Plorigo")
    check("Tomorrow,", "Settings → Cloud doesn't show the deletion")
    shot("push-opened")
    scenario({})


# Fresh app state, then pair the MacBook Pro.
adb("shell", "pm", "clear", APP)
adb("shell", "cmd", "uimode", "night", "yes" if MODE == "dark" else "no")
adb("shell", "settings", "put", "system", "font_scale", "2.0" if LARGE else "1.0")
adb("shell", "pm", "grant", "com.plorigo.wain", "android.permission.POST_NOTIFICATIONS")
# The boards' 9:41 status bar.
adb("shell", "settings", "put", "global", "sysui_demo_allowed", "1")
for extra in (["-e", "command", "clock", "-e", "hhmm", "0941"], ["-e", "command", "notifications", "-e", "visible", "false"],
              ["-e", "command", "battery", "-e", "level", "100", "-e", "plugged", "false"], ["-e", "command", "network", "-e", "wifi", "show", "-e", "level", "4"]):
    adb("shell", "am", "broadcast", "-a", "com.android.systemui.demo", "-e", "command", "enter")
    adb("shell", "am", "broadcast", "-a", "com.android.systemui.demo", *extra)
token = open(f"{R}/homes/acct/serve-token").read().strip()
link = f"wain://connect?url=ws%3A%2F%2F10.0.2.2%3A47301&token={token}&name=MacBook%20Pro"
adb("shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", f"'{link}'", "com.plorigo.wain")
time.sleep(4)
tap("Add", exact=True, timeout=30)
time.sleep(3)

if BILLING:
    billing_pass()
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
