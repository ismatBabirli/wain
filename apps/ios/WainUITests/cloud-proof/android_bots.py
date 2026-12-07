"""Drives the Android app through bots on Wain Cloud for the #258 proof, as CloudBotsTests does on the
iPhone: Designer on its own machine in the Bots tab, its chat's lines and routine prompts, the
deletion lines, the delete confirm, Settings › Cloud's Bots section, the template sheet and New bot
with Cloud picked, and a bot made on Cloud (`TEST=bots proof.sh android light|dark [large]`)."""
import uuid
from datetime import datetime, timezone

from droid import *  # noqa: F403

CHAT = "d3519000-0000-4000-8000-000000000001"
DELETES = "Plorigo has no Cloud plan or credit. Designer's Cloud machine will be deleted on 31 Jan."
DELETED = "Designer's Cloud machine was deleted on 31 Jan: Plorigo had no Cloud plan or credit for 30 days."


def append(payload):
    """One more line in Designer's log, as its machine would write it."""
    line = {"id": str(uuid.uuid4()), "sessionId": CHAT, "harness": "claude_code", "seq": 99,
            "ts": datetime.now(timezone.utc).isoformat(), "turnId": None, "subagent": None, "payload": payload}
    with open(f"{R}/homes/b1/sessions/{CHAT}.jsonl", "a") as f:
        f.write(json.dumps(line) + "\n")


def designer(phase, line):
    return {"id": "b1", "name": "Designer", "avatar": {"shape": "round", "hue": 80}, "size": "4cpu-8gb", "phase": phase,
            "pausedFor": "no_credit" if phase == "paused" else None, "line": line, "seconds": 0, "cents": 0, "mine": True}


def long_press(words):
    n = find(words, exact=True)
    if n is None:
        return fail(f"nothing reads {words!r}")
    x, y = center(n)
    adb("shell", "input", "swipe", str(x), str(y), str(x), str(y), "900")
    time.sleep(1.2)


def swipe_up():
    adb("shell", "input", "swipe", "540", "1800", "540", "700", "600")
    time.sleep(1)


def open_cloud():
    tap("Machines")
    tap("Settings", exact=True)
    tap("Cloud", exact=True, timeout=30)


pair()
tab("Bots")
check("Designer", "Designer's Cloud machine never listed its bot", timeout=40)

check("On Cloud", "no cloud glyph after Designer's name")
shot("bots-tab")

tap("Designer", exact=True)
if not LARGE:  # at 200% it sits above the chat's tail
    check("Waiting for a free Cloud machine", "no waiting line", timeout=30)
check("Skipped: Plorigo is out of Cloud time.", "no skipped line", timeout=30)
check("Cloud · Plorigo", "the header doesn't name the payer")
check("Morning check · routine", "no routine prompt")
shot("bots-chat-three-lines")

# The machine posts the deletion warning; then the site deletes it, and its line comes from the listing.
# A held transcript isn't read again on reopening, so a fresh start reads what the machine wrote.
append({"type": "notice", "text": DELETES, "model": None})
scenario({"phases": {"b1": "deleted"}, "botLine": {"kind": "deleted", "text": DELETED}})
adb("shell", "am", "force-stop", "com.plorigo.wain")
adb("shell", "am", "start", "-n", "com.plorigo.wain/com.wainhq.wain.MainActivity")
time.sleep(4)
tab("Bots")
tap("Designer", exact=True, timeout=40)
check(DELETES, "no deletion warning", timeout=30)
check(DELETED, "no deleted line", timeout=30)
check("No Cloud machine", "the header still names a machine")
shot("bots-chat-deletion-lines")
scenario({})
back()

# Delete asks first, and says the machine goes too.
long_press("Designer")
tap("Delete bot…")
check("Delete Designer?", "no confirm")
check("Its Cloud machine and everything on it go too.", "the confirm doesn't say the machine goes")
shot("bots-delete-confirm")
back()
check("Designer", "dismissing deleted the bot")

open_cloud()
check("Default size for bots", "no Bots section", timeout=30)
check("December", "no month")
shot("bots-settings-bots")
for name, state, line in [
    ("bots-settings-bots-deletes", {"since": "2027-01-01T00:00:00.000Z", "orgBots": [designer("paused", {"kind": "deletes", "text": DELETES})]}, DELETES),
    ("bots-settings-bots-deleted", {"since": "2027-02-01T00:00:00.000Z", "orgBots": [designer("deleted", {"kind": "deleted", "text": DELETED})]}, DELETED),
]:
    scenario(state)
    back()
    tap("Cloud", exact=True, timeout=30)
    check(line, f"no {name} line", timeout=30)
    shot(name)
    if state["orgBots"][0]["phase"] == "deleted":
        # The reader's own bot, its machine gone: tapping asks to remove its row.
        tap("Designer", exact=True)
        check("Remove Designer?", "a deleted bot doesn't ask to remove it")
        tap("Cancel", exact=True)
scenario({})
back()
back()
back()

# The template sheet with Cloud picked.
tab("Bots")
tap("New bot")
tap("On MacBook Pro")
tap("Cloud", exact=True)
# The menu stays open for the org and size, over the row it names.
if find("Chatale AI", timeout=3) is not None:
    back()
check("On Cloud · Plorigo · 4 vCPU · 8 GB", "the machine row doesn't read On Cloud · Plorigo · 4 vCPU · 8 GB")
shot("bots-template-cloud")

# New bot from scratch, Cloud picked, then made.
for _ in range(4):
    if find("Start from scratch", timeout=2) is not None:
        break
    swipe_up()
tap("Start from scratch")
tap("Bot name")
type_text("Reviewer")
back()  # the keyboard
for _ in range(6):
    if find("Runs on", timeout=2) is not None:
        break
    swipe_up()
tap("Runs on")
tap("Cloud", exact=True)
if LARGE:
    # The 200% board: scrolled to the Cloud, Organization and Size rows.
    for _ in range(6):
        if find("Size, 4 vCPU · 8 GB", timeout=2) is not None:
            break
        swipe_up()
check("Organization, Plorigo", "no Organization pick on Cloud")
check("Size, 4 vCPU · 8 GB", "Size doesn't start at the org's size")
shot("bots-new-bot-cloud")
tap("Organization, Plorigo")
chatale = find("Chatale AI", exact=True)
if chatale is not None and find("Bots on Cloud need Plus or Pro", timeout=3) is None:
    fail("a Free org isn't greyed with why")
shot("bots-new-bot-orgs")
tap("Plorigo", exact=True)
tap("Create", exact=True)
check("Reviewer", "the bot on Cloud's chat never opened", timeout=120)
shot("bots-new-bot-started")
print("FAILS", len(fails))
sys.exit(1 if fails else 0)
