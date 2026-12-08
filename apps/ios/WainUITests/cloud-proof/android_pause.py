"""Verifies the Cloud pause sheet, frozen meter, draft, and retry on a disposable emulator."""
from droid import *  # noqa: F403
from pathlib import Path

pair()
tab("Tasks")
tap("Fix the login redirect loop")
tap("Cloud machine, Awake")
check("Pause now", "idle pause button missing")
tap("Pause now", exact=True)
check("Cloud machine paused", "manual pause didn't land")
tap("Cloud machine, Paused")
meter = "Awake 18 min · $0.03"
check(meter, "confirmed pause didn't freeze usage")
shot("pause-frozen")
check(meter, "usage ticked while paused")
back()

scenario({"failWake": True})
field = next(n for n in nodes() if n.get("class") == "android.widget.EditText")
adb("shell", "input", "tap", *map(str, center(field)))
type_text("Check the expired token case")
back()
tap("Send message and wake Cloud machine")
check("Couldn’t wake the Cloud machine", "wake failure missing")
check("Check the expired token case", "draft disappeared after the failed wake")
shot("pause-retry")
adb("shell", "am", "force-stop", "com.plorigo.wain")
adb("shell", "am", "start", "-n", "com.plorigo.wain/com.wainhq.wain.MainActivity")
if not find("Retry sending message", timeout=8):
    tab("Tasks")
    tap("Fix the login redirect loop")
check("Retry sending message", "retry disappeared after restart")
check("Check the expired token case", "draft disappeared after restart")
tap("Retry sending message")
check("Sent", "retry was not acknowledged")
check("Check the expired token case", "reply didn't reach the transcript")

def compose(words, replace=False):
    field = next(n for n in nodes() if n.get("class") == "android.widget.EditText")
    adb("shell", "input", "tap", *map(str, center(field)))
    if replace:
        adb("shell", "input", "keyevent", "KEYCODE_MOVE_END", *(["KEYCODE_DEL"] * len(field.get("text", ""))))
    type_text(words)
    back()
    tap("Send", exact=True)


hold = "Hold the current reply"
compose(hold)
check(hold, "the held reply didn't start")
uncertain = "Keep this uncertain draft"
compose(uncertain)
later = "Keep the next failed draft"
compose(later)
proof = Path(R)
home = proof / "homes/m1"
session = json.loads((home / "sessions/index.json").read_text())[0]["sessionId"]
queue = home / "queued" / f"{session}.json"
messages = {}
for _ in range(50):
    try:
        messages.update({item["text"]: item["id"] for item in json.loads(queue.read_text())})
    except FileNotFoundError:
        pass
    if uncertain in messages and later in messages:
        break
    time.sleep(.2)
if uncertain not in messages or later not in messages:
    fail("both pending replies must enter the queue")
    sys.exit(1)
first_intent = home / "cloud-delivery" / session / f"{messages[uncertain]}.intent"
for intent in [first_intent, home / "cloud-delivery" / session / f"{messages[later]}.intent"]:
    intent.write_text("writing\n")
(proof / "pause-reply-go").touch()
check("Couldn’t send your message", "the uncertain draft didn't surface for recovery")
check(uncertain, "the uncertain text disappeared")
tap("Retry sending message")
check("Couldn’t send your message", "retry hid the unresolved status")
check(uncertain, "retry cleared the uncertain draft")
edited = "Send a separate edited reply"
compose(edited, replace=True)
check(edited, "the edited reply could not send independently")
check(uncertain, "the oldest failure disappeared after sending the edit")
first_intent.write_text("accepted\n")
tap("Retry sending message")
check(later, "the next failure stayed hidden after the first resolved")
check("Couldn’t send your message", "the next failure has no recovery card")
prompts = (proof / "pause-prompts.txt").read_text().splitlines()
if uncertain in prompts or later in prompts or edited not in prompts:
    fail("only the edited reply should have reached the agent")

# Recreate the disk state of a process stopped between saving queue admission and clearing its active reply.
adb("shell", "am", "force-stop", "com.plorigo.wain")
preferences = ET.fromstring(adb("exec-out", "run-as", "com.plorigo.wain", "cat", "shared_prefs/store.xml"))
failed = next(node for node in preferences if node.get("name", "").endswith(f".{session}.failed"))
key = failed.get("name").removesuffix(".failed")
confirmed = {"id": messages[uncertain], "text": uncertain, "phase": "SendFailed"}
failed.text = json.dumps([confirmed] + json.loads(failed.text))
for suffix, payload in [("", {**confirmed, "phase": "Sending"}), (".queued", [confirmed])]:
    old = preferences.find(f"./string[@name='{key}{suffix}']")
    if old is not None:
        preferences.remove(old)
    ET.SubElement(preferences, "string", name=f"{key}{suffix}").text = json.dumps(payload)
subprocess.run(
    ADB + ["shell", "-T", "run-as com.plorigo.wain sh -c 'cat > shared_prefs/store.xml'"],
    input=ET.tostring(preferences, encoding="utf-8", xml_declaration=True), check=True, timeout=20,
)
adb("shell", "am", "start", "-n", "com.plorigo.wain/com.wainhq.wain.MainActivity")
if not find("Retry sending message", timeout=8):
    tab("Tasks")
    tap("Fix the login redirect loop")
check(later, "the confirmed reply's duplicate recovery hid the later draft")
(home / "cloud-delivery" / session / f"{messages[later]}.intent").write_text("accepted\n")
tap("Retry sending message")
if not find("Retry sending message", gone=True):
    fail("the confirmed reply reappeared after clearing the later failure")

print("FAILS", len(fails))
sys.exit(1 if fails else 0)
