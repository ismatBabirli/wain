"""Seeds a wain-serve home for bot groups on the iPhone (#196): the Paper boards'
roster. Wain Bot and Research ungrouped, then Wain ADE, Chatale AI, Jango AI and
Infra, long enough to scroll, Infra's two engineers both reading "Engineer" and so
keeping their whole names. Designer
and Jango's Engineer finished unread. Chatale AI's Manager has no chat yet, so a
real send can start one that asks (see below).

    python3 scripts/bot_groups_seed.py            # --flat files no bot, for the flat roster
    unset WAIN_SESSION_ID; export WAIN_HOME=/private/tmp/wain-bot-groups WAIN_ENDPOINT=$WAIN_HOME/wain.sock
    wain-serve --port 47196 &

Pair the simulator with ws://127.0.0.1:47196 and the printed token. For "Needs you":

    wain bot send "Chatale AI: Manager" "Use AskUserQuestion to ask me which paywall plan goes first, Monthly or Yearly."
 Under
/private/tmp for the reason lone_bot_seed.py gives. wain-serve must know
`set_bot_group` (#187); build it from the repo if the installed one is older.
"""
import json, os, shutil, sys, uuid
from datetime import datetime, timedelta, timezone

args = [a for a in sys.argv[1:] if not a.startswith("--")]
ROOT = args[0] if args else "/private/tmp/wain-bot-groups"
# The flat roster a user with no groups sees: the same bots, none filed.
FLAT = "--flat" in sys.argv
TOKEN = "0196" * 16
now = datetime.now(timezone.utc)
stamp = lambda d: d.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def bot(name, shape, hue, order, group=None):
    bid = str(uuid.uuid4())
    path = f"{ROOT}/bots/{bid}"
    os.makedirs(path + "/memory")
    open(path + "/AGENTS.md", "w").write(f"# {name}\n")
    b = {"id": bid, "name": name, "path": path, "created": stamp(now - timedelta(days=2)),
         "avatar": {"shape": shape, "hue": hue}, "order": order}
    if group:
        b["group"] = group
    return b


def session(cwd, title, reply, minutes, unread=False):
    sid = str(uuid.uuid4())
    at = now - timedelta(minutes=minutes)
    lines = [
        {"type": "user_message", "text": f"{title}?", "images": [], "issues": [], "baseline": None,
         "queued": False, "from": None, "cwd": None},
        {"type": "assistant_text", "block": {"messageId": "msg_1", "index": 0}, "text": reply},
        {"type": "turn_completed", "status": "success", "stopReason": "end_turn", "finalText": reply},
    ]
    with open(f"{ROOT}/sessions/{sid}.jsonl", "w") as f:
        for seq, p in enumerate(lines):
            f.write(json.dumps({"id": str(uuid.uuid4()), "sessionId": sid, "harness": "claude_code", "seq": seq,
                                "ts": stamp(at + timedelta(seconds=seq)), "turnId": None, "subagent": None,
                                "payload": p}) + "\n")
    return {"sessionId": sid, "harness": "claude_code", "cwd": cwd, "projectPath": cwd, "branch": "main",
            "worktreeName": None, "worktreeRemoved": False, "title": title, "titleLocked": True,
            "model": "haiku", "effort": "low", "permissionMode": "manual", "fast": False,
            "status": "completed" if unread else "idle",
            "forkFrom": None, "threadId": None, "issues": [], "parentSessionId": None,
            "created": stamp(at), "modified": stamp(at + timedelta(seconds=3)), "archived": False,
            "pinned": False, "hidden": False, "aside": False, "continueOff": False}


roster = [
    # name, shape, hue, group, reply, minutes ago, unread
    ("Wain Bot", "round", 212.0, None, "Morning. Two PRs merged overnight.", 120, False),
    ("Research", "triangle", 215.0, None, "I found three patterns worth testing.", 20, False),
    ("Wain ADE: Manager", "organic", 130.0, "Wain ADE", "The phone groups brief is ready.", 1, False),
    ("Wain ADE: Senior Engineer", "boxy", 270.0, "Wain ADE", "The header pins as you scroll.", 2, False),
    ("Wain ADE: Designer", "round", 70.0, "Wain ADE", "Two options for the Bots tab.", 6, True),
    ("Wain ADE: QA", "organic", 125.0, "Wain ADE", "The keyboard paths pass.", 18, False),
    ("Chatale AI: Manager", "hexagon", 20.0, "Chatale AI", None, 4, False),
    ("Chatale AI: Engineer", "capsule", 180.0, "Chatale AI", "PR #212 is merged.", 180, False),
    ("Chatale AI: Designer", "round", 75.0, "Chatale AI", "The onboarding frames are ready.", 58, False),
    ("Chatale AI: Marketing", "triangle", 15.0, "Chatale AI", "Launch copy is in review.", 121, False),
    ("Jango AI: Engineer", "cloud", 330.0, "Jango AI", "Webhook retries are in. Two PRs ready.", 12, True),
    ("Jango AI: Manager", "organic", 135.0, "Jango AI", "The rollout plan is ready.", 25, False),
    ("Jango AI: QA", "cloud", 325.0, "Jango AI", "Retry coverage is in.", 52, False),
    ("Infra: Engineer", "capsule", 175.0, "Infra", "Disk alerts are back to normal.", 60, False),
    ("Infra Engineer", "boxy", 265.0, "Infra", "Backups passed the restore check.", 125, False),
    ("Infra: Ops", "round", 212.0, "Infra", "The staging hosts are patched.", 240, False),
]

shutil.rmtree(ROOT, ignore_errors=True)
os.makedirs(f"{ROOT}/sessions")
bots, sessions = [], []
for i, (name, shape, hue, group, reply, minutes, unread) in enumerate(roster):
    b = bot(name, shape, hue, i, None if FLAT else group)
    bots.append(b)
    if reply:
        sessions.append(session(b["path"], name, reply, minutes, unread))
open(f"{ROOT}/serve-token", "w").write(TOKEN)
os.chmod(f"{ROOT}/serve-token", 0o600)
json.dump(bots, open(f"{ROOT}/bots.json", "w"))
json.dump(sessions, open(f"{ROOT}/sessions/index.json", "w"))
print(TOKEN)
