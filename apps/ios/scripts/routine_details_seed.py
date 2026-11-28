"""Seeds a wain-serve home for RoutineDetailsTests: one bot, Snapper, with its chat
and two routines, "Scratch watch" and "Scratch gone", neither due for a day.

    python3 scripts/routine_details_seed.py /private/tmp/wain-routines        # prints the token
    unset WAIN_SESSION_ID; export WAIN_HOME=/private/tmp/wain-routines/home WAIN_ENDPOINT=$WAIN_HOME/wain.sock
    wain-serve --port 47201 &
    python3 scripts/routine_details_seed.py /private/tmp/wain-routines watch  # the test's signals, 10 min at most

`watch` answers the files the test writes in <root>/signal: `pause` pauses Scratch
watch and `gone` deletes Scratch gone, each through `wain bot routine` so the server
announces `routines_changed`. Run it with the same WAIN_HOME and WAIN_ENDPOINT.
Under /private/tmp, not /tmp: the server canonicalizes paths, and a bot's path
that differs from its chat's cwd by that symlink matches no bot.
"""
import json, os, shutil, subprocess, sys, time, uuid
from datetime import datetime, timedelta, timezone

ROOT = sys.argv[1] if len(sys.argv) > 1 else "/private/tmp/wain-routines"
HOME, SIGNAL = f"{ROOT}/home", f"{ROOT}/signal"
TOKEN = "1645" * 16
WATCH, GONE = "routine-scratch-watch", "routine-scratch-gone"

if sys.argv[2:] == ["watch"]:
    todo = {"pause": ["pause", WATCH], "gone": ["rm", GONE]}
    for _ in range(1200):
        for f, args in list(todo.items()):
            if os.path.exists(f"{SIGNAL}/{f}"):
                subprocess.run(["wain", "bot", "routine", *args], check=False)
                del todo[f]
        if not todo:
            break
        time.sleep(0.5)
    sys.exit()

now = datetime.now(timezone.utc)
stamp = lambda d: d.isoformat(timespec="milliseconds").replace("+00:00", "Z")
shutil.rmtree(ROOT, ignore_errors=True)
os.makedirs(f"{HOME}/sessions")
os.makedirs(SIGNAL)

bid = str(uuid.uuid4())
path = f"{HOME}/bots/{bid}"
os.makedirs(path + "/memory")
open(path + "/AGENTS.md", "w").write("# Snapper\n")
bot = {"id": bid, "name": "Snapper", "path": path, "created": stamp(now - timedelta(days=2)),
       "avatar": {"shape": "cloud", "hue": 185.0}}

sid, at = str(uuid.uuid4()), now - timedelta(minutes=30)
reply = "Both scratch routines are set."
lines = [
    {"type": "user_message", "text": "Watch the scratch folder?", "images": [], "issues": [], "baseline": None,
     "queued": False, "from": None, "cwd": None},
    {"type": "assistant_text", "block": {"messageId": "msg_1", "index": 0}, "text": reply},
    {"type": "turn_completed", "status": "success", "stopReason": "end_turn", "finalText": reply},
]
with open(f"{HOME}/sessions/{sid}.jsonl", "w") as f:
    for seq, p in enumerate(lines):
        f.write(json.dumps({"id": str(uuid.uuid4()), "sessionId": sid, "harness": "claude_code", "seq": seq,
                            "ts": stamp(at + timedelta(seconds=seq)), "turnId": None, "subagent": None,
                            "payload": p}) + "\n")
chat = {"sessionId": sid, "harness": "claude_code", "cwd": path, "projectPath": path, "branch": "main",
        "worktreeName": None, "worktreeRemoved": False, "title": "Snapper", "titleLocked": True,
        "model": "haiku", "effort": "low", "permissionMode": "auto", "fast": False, "status": "idle",
        "forkFrom": None, "threadId": None, "issues": [], "parentSessionId": None,
        "created": stamp(at), "modified": stamp(at + timedelta(seconds=3)), "archived": False,
        "pinned": False, "hidden": False, "aside": False, "continueOff": False}


def routine(rid, name, prompt):
    return {"id": rid, "botId": bid, "name": name, "prompt": prompt, "schedule": {"everyMinutes": 120, "days": []},
            "paused": False, "created": stamp(now - timedelta(days=1)), "nextRun": stamp(now + timedelta(days=1)),
            "lastResult": None}


open(f"{HOME}/serve-token", "w").write(TOKEN)
os.chmod(f"{HOME}/serve-token", 0o600)
json.dump([bot], open(f"{HOME}/bots.json", "w"))
json.dump([chat], open(f"{HOME}/sessions/index.json", "w"))
json.dump([routine(WATCH, "Scratch watch", "Check the scratch folder for new files."),
           routine(GONE, "Scratch gone", "Check the old scratch folder.")], open(f"{HOME}/routines.json", "w"))
print(TOKEN)
