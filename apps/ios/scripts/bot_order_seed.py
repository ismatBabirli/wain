"""Seeds a wain-serve home for BotOrderTests (#89): four bots listed Ops, Scout,
Backup, Marketer, where the desktop placed Backup first and Scout second.

    python3 scripts/bot_order_seed.py
    WAIN_HOME=/private/tmp/wain-bot-order wain-serve --port 47110 &
    TEST_RUNNER_WAIN_URL=ws://127.0.0.1:47110 TEST_RUNNER_WAIN_TOKEN=<printed> \
      TEST_RUNNER_WAIN_BOTS=Backup,Scout,Ops,Marketer xcodebuild test … -only-testing:WainUITests/BotOrderTests

Under /private/tmp for the reason lone_bot_seed.py gives. wain-serve must know
`order`; build it from the repo if the installed one is older.
"""
import json, os, shutil, sys, uuid
from datetime import datetime, timedelta, timezone

ROOT = sys.argv[1] if len(sys.argv) > 1 else "/private/tmp/wain-bot-order"
TOKEN = "0089" * 16
now = datetime.now(timezone.utc)
stamp = lambda d: d.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def bot(name, hue, order=None):
    bid = str(uuid.uuid4())
    path = f"{ROOT}/bots/{bid}"
    os.makedirs(path + "/memory")
    open(path + "/AGENTS.md", "w").write(f"# {name}\n")
    b = {"id": bid, "name": name, "path": path, "created": stamp(now - timedelta(days=2)),
         "avatar": {"shape": "cloud", "hue": hue}}
    if order is not None:
        b["order"] = order
    return b


def session(cwd, title, reply, minutes):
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
            "model": "haiku", "effort": "low", "permissionMode": "auto", "fast": False, "status": "idle",
            "forkFrom": None, "threadId": None, "issues": [], "parentSessionId": None,
            "created": stamp(at), "modified": stamp(at + timedelta(seconds=3)), "archived": False,
            "pinned": False, "hidden": False, "aside": False, "continueOff": False}


shutil.rmtree(ROOT, ignore_errors=True)
os.makedirs(f"{ROOT}/sessions")
bots = [bot("Ops", 185.0), bot("Scout", 40.0, order=1), bot("Backup", 300.0, order=0), bot("Marketer", 120.0)]
sessions = [session(b["path"], b["name"], f"{b['name']} here.", 30 + i) for i, b in enumerate(bots)]
open(f"{ROOT}/serve-token", "w").write(TOKEN)
os.chmod(f"{ROOT}/serve-token", 0o600)
json.dump(bots, open(f"{ROOT}/bots.json", "w"))
json.dump(sessions, open(f"{ROOT}/sessions/index.json", "w"))
print(TOKEN)
