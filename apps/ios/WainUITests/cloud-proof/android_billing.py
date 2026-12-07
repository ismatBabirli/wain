"""Drives the Android app through Wain Cloud's plans and spend (#255) for the proof, against the
scratch servers proof.sh starts: the same states as the iPhone's CloudBillingTests, bar Manage on
wainhq.com, which Android never shows. Usage: python3 android_billing.py light|dark [large]."""
import shlex

from droid import *  # noqa: F403

APP = "com.plorigo.wain"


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


def swipe(up=True):
    """Scrolls the page a screen's half, from its middle: slowly, so it doesn't fling past a card."""
    w, h = map(int, re.findall(r"(\d+)x(\d+)", adb("shell", "wm", "size"))[-1])
    a, b = (h * 3 // 4, h // 4) if up else (h // 4, h * 3 // 4)
    adb("shell", "input", "swipe", str(w // 2), str(a), str(w // 2), str(b), "1500")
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


pair()
billing_pass()
print("FAILS", len(fails))
sys.exit(1 if fails else 0)
