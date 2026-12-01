"""Seeds a wain-serve home for BotLibraryTests: one bot, Librarian, with its chat, eight
files in docs/ (one titled "Launch plan", one standup.txt) and five filed items: four links,
"Wain docs" among them, and a picture outside docs/. Thirteen rows, so Load more, search and
the filter all show.

    python3 scripts/library_seed.py /private/tmp/wain-library      # prints the token
    unset WAIN_SESSION_ID; export WAIN_HOME=/private/tmp/wain-library/home WAIN_ENDPOINT=$WAIN_HOME/wain.sock
    wain-serve --port 47202 &

Under /private/tmp, not /tmp: the server canonicalizes paths, and a bot's path that differs
from its chat's cwd by that symlink matches no bot.
"""
import base64, json, os, shutil, sys, uuid
from datetime import datetime, timedelta, timezone

ROOT = sys.argv[1] if len(sys.argv) > 1 else "/private/tmp/wain-library"
HOME = f"{ROOT}/home"
TOKEN = "1736" * 16

now = datetime.now(timezone.utc)
stamp = lambda d: d.isoformat(timespec="milliseconds").replace("+00:00", "Z")
shutil.rmtree(ROOT, ignore_errors=True)
os.makedirs(f"{HOME}/sessions")
os.makedirs(f"{ROOT}/out")

bid = str(uuid.uuid4())
path = f"{HOME}/bots/{bid}"
os.makedirs(path + "/memory")
os.makedirs(path + "/docs/notes")
open(path + "/AGENTS.md", "w").write("# Librarian\n")
bot = {"id": bid, "name": "Librarian", "path": path, "created": stamp(now - timedelta(days=2)),
       "avatar": {"shape": "boxy", "hue": 250.0}}

docs = {
    "launch-plan.md": "# Launch plan\n\n- Beta on Monday\n- Store listing by Friday\n",
    "notes/standup.txt": "Yesterday: the Library.\nToday: the phones.\n",
    **{f"notes/week-{n}.md": f"# Week {n} review\n\nNothing blocked.\n" for n in range(44, 50)},
}
for i, (rel, text) in enumerate(docs.items()):
    file = f"{path}/docs/{rel}"
    open(file, "w").write(text)
    t = (now - timedelta(hours=2 + i)).timestamp()
    os.utime(file, (t, t))

# A 1x1 PNG, enough for Quick Look to draw.
chart = f"{ROOT}/out/q4-chart.png"
open(chart, "wb").write(base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="))
items = [
    ("link", "https://wainhq.com/docs", "Wain docs", 9),
    ("link", "https://github.com/ismatbabirli/wain/pulls", "Open pull requests", 8),
    ("link", "http://localhost:4401/", "Dev dashboard", 7),
    ("link", "https://example.com/", None, 6),
    ("file", chart, "Q4 signups chart", 5),
]
library = {bid: {"items": [
    {"id": f"l{i:08x}", "kind": kind, "target": target, **({"title": title} if title else {}),
     "added": stamp(now - timedelta(minutes=minutes))}
    for i, (kind, target, title, minutes) in enumerate(items)
], "pinned": []}}

sid, at = str(uuid.uuid4()), now - timedelta(minutes=30)
reply = "Filed everything in your Library."
lines = [
    {"type": "user_message", "text": "Keep the launch docs handy?", "images": [], "issues": [], "baseline": None,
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
        "worktreeName": None, "worktreeRemoved": False, "title": "Librarian", "titleLocked": True,
        "model": "haiku", "effort": "low", "permissionMode": "auto", "fast": False, "status": "idle",
        "forkFrom": None, "threadId": None, "issues": [], "parentSessionId": None,
        "created": stamp(at), "modified": stamp(at + timedelta(seconds=3)), "archived": False,
        "pinned": False, "hidden": False, "aside": False, "continueOff": False}

open(f"{HOME}/serve-token", "w").write(TOKEN)
os.chmod(f"{HOME}/serve-token", 0o600)
json.dump([bot], open(f"{HOME}/bots.json", "w"))
json.dump([chat], open(f"{HOME}/sessions/index.json", "w"))
json.dump(library, open(f"{HOME}/library.json", "w"))
print(TOKEN)
