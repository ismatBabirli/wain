"""What the Android proof drivers share (#256, #259): adb, `uiautomator dump` lookups, taps,
screenshots to $WAIN_PROOF/shots/android, the scenario file, and pairing the MacBook Pro.
Both drivers take the same arguments: light|dark [large]."""
import json, os, re, subprocess, sys, time
import xml.etree.ElementTree as ET

R = os.environ.get("WAIN_PROOF", "/tmp/wain-cloud-proof")
ADB = [os.environ.get("ANDROID_HOME", "") + "/platform-tools/adb"] + (["-s", os.environ["ANDROID_SERIAL"]] if "ANDROID_SERIAL" in os.environ else [])
MODE = sys.argv[1]
LARGE = len(sys.argv) > 2
SUFFIX = f"-{MODE}" + ("-large" if LARGE else "")
os.makedirs(f"{R}/shots/android", exist_ok=True)
fails = []


def adb(*a, out=False):
    r = subprocess.run(ADB + list(a), capture_output=True, text=not out, timeout=60)
    return r.stdout


def nodes():
    """The screen's nodes as attribute dicts, never Elements: an Element with no children reads
    false, so a matched text node failed `if find(...)`. uiautomator writes every attribute on every
    node, so a dict here is never empty."""
    for _ in range(3):
        raw = adb("exec-out", "uiautomator", "dump", "/dev/tty")
        i = raw.find("<?xml")
        j = raw.rfind("</hierarchy>")
        if i >= 0 and j > 0:
            return [n.attrib for n in ET.fromstring(raw[i:j + 12]).iter("node")]
        time.sleep(1)
    return []


def label(n):
    return (n.get("text") or "") + "|" + (n.get("content-desc") or "")


def find(words, timeout=20, exact=False, gone=False):
    """The first node reading `words`, or True once none does with `gone`; None if the timeout comes first."""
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


def pair():
    """Fresh app state, the boards' status bar, then the MacBook Pro paired."""
    adb("shell", "pm", "clear", "com.plorigo.wain")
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
    port = 47301 + int(os.environ.get("WAIN_PROOF_OFFSET", "0"))
    link = f"wain://connect?url=ws%3A%2F%2F10.0.2.2%3A{port}&token={token}&name=MacBook%20Pro"
    adb("shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", f"'{link}'", "com.plorigo.wain")
    time.sleep(4)
    tap("Add", exact=True, timeout=30)
    time.sleep(3)
