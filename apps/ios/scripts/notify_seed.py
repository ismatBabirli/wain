"""Seeds a wain-serve home for the phones' notification screens (#224): three
bots, one muted, a task set to Everything, a bot chat with a reply for the
reader (unread), and one whose last turn was a task's report and the bot's
answer to it, which ends quiet (no mark).

    python3 scripts/notify_seed.py
    WAIN_HOME=/private/tmp/wain-notify wain-serve --port 47224 &
    TEST_RUNNER_WAIN_URL=ws://127.0.0.1:47224 TEST_RUNNER_WAIN_TOKEN=<printed> \
      xcodebuild test … -only-testing:WainUITests/NotifySettingsTests

Under /private/tmp for the reason lone_bot_seed.py gives. wain-serve must say
`alerts` in its welcome; build it from the repo if the installed one is older.
Android reads the same home.
"""
import json, os, shutil, sys, uuid
from datetime import datetime, timedelta, timezone

ROOT = sys.argv[1] if len(sys.argv) > 1 else "/private/tmp/wain-notify"
TOKEN = "0224" * 16
now = datetime.now(timezone.utc)
stamp = lambda d: d.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def bot(name, shape, hue):
    bid = str(uuid.uuid4())
    path = f"{ROOT}/bots/{bid}"
    os.makedirs(path + "/memory")
    open(path + "/AGENTS.md", "w").write(f"# {name}\n")
    return {"id": bid, "name": name, "path": path, "created": stamp(now - timedelta(days=3)),
            "avatar": {"shape": shape, "hue": hue}}


def session(cwd, title, payloads, minutes, status="idle", hidden=False, parent=None, sid=None):
    sid = sid or str(uuid.uuid4())
    at = now - timedelta(minutes=minutes)
    with open(f"{ROOT}/sessions/{sid}.jsonl", "w") as f:
        for seq, p in enumerate(payloads):
            f.write(json.dumps({"id": str(uuid.uuid4()), "sessionId": sid, "harness": "claude_code", "seq": seq,
                                "ts": stamp(at + timedelta(seconds=seq)), "turnId": None, "subagent": None,
                                "payload": p}) + "\n")
    return {"sessionId": sid, "harness": "claude_code", "cwd": cwd, "projectPath": cwd, "branch": "main",
            "worktreeName": None, "worktreeRemoved": False, "title": title, "titleLocked": True,
            "model": "haiku", "effort": "low", "permissionMode": "auto", "fast": False, "status": status,
            "forkFrom": None, "threadId": None, "issues": [], "parentSessionId": parent,
            "created": stamp(at), "modified": stamp(at + timedelta(seconds=len(payloads))), "archived": False,
            "pinned": False, "hidden": hidden, "aside": False, "continueOff": False}


def said(text, sender=None):
    return {"type": "user_message", "text": text, "images": [], "issues": [], "baseline": None,
            "queued": False, "from": sender, "cwd": None}


def reply(text, n=1):
    return {"type": "assistant_text", "block": {"messageId": f"msg_{n}", "index": 0}, "text": text}


def done(text):
    return {"type": "turn_completed", "status": "success", "stopReason": "end_turn", "finalText": text}


def notify_set(chat, name, mode, until=None):
    p = {"type": "notify_set", "chat": chat, "name": name, "mode": mode}
    if until:
        p["until"] = until
    return p


shutil.rmtree(ROOT, ignore_errors=True)
os.makedirs(f"{ROOT}/sessions")
project = f"{ROOT}/projects/login"
os.makedirs(project)

wain, designer, senior = bot("Wain Bot", "cloud", 210.0), bot("Designer", "circle", 40.0), bot("Senior Engineer", "squircle", 265.0)
task_id = str(uuid.uuid4())
senior_chat = str(uuid.uuid4())

sessions = [
    # A reply to the reader: unread, the Bots tab counts it.
    session(wain["path"], "Wain Bot", [
        said("mute Designer"),
        notify_set(f"bot:{designer['id']}", "Designer", "muted"),
        reply("Done. Designer won't notify you any more, but its questions and approvals still come through. "
              "Say \"mute it completely\" to stop those too."),
        done(None),
    ], 3, status="completed"),
    session(designer["path"], "Designer", [
        said("Put both options on the page so I can compare."),
        reply("Both options are on the page."),
        done(None),
    ], 60 * 24),
    # The reader's ask, then a turn the task's report started: quiet, so idle and unmoved.
    session(senior["path"], "Senior Engineer", [
        said("Tell me everything about the login fix."),
        notify_set(task_id, "Fix the login redirect loop", "everything"),
        reply("Done. Every update from Fix the login redirect loop notifies you now."),
        done(None),
        said("Pushed the fix, CI running.", {"sessionId": task_id, "title": "Fix the login redirect loop"}),
        reply("Noted, waiting on CI.", 2),
        done(None),
    ], 30, sid=senior_chat),
    session(project, "Fix the login redirect loop", [
        said("Fix the login redirect loop.", {"sessionId": senior_chat, "title": "Senior Engineer", "botId": senior["id"]}),
        reply("Pushed the fix, CI running."),
        done(None),
    ], 35, hidden=True, parent=senior_chat, sid=task_id),
    session(project, "Sidebar search loses focus", [
        said("The sidebar search loses focus after a send."),
        reply("Fixed: the composer no longer takes focus back."),
        done(None),
    ], 20, status="completed"),
]

notify = {
    "toggles": {"asks": True, "messages": True, "ready": True, "failures": True, "at": None},
    "chats": [
        {"chat": f"bot:{designer['id']}", "mode": "muted", "since": stamp(now - timedelta(hours=20)), "until": None, "by": "Wain Bot"},
        {"chat": task_id, "mode": "everything", "since": stamp(now - timedelta(minutes=30)), "until": None, "by": "Senior Engineer"},
    ],
}

# The idle task's nudge counted as sent, or the stall judge's model call starts
# Senior Engineer a turn of its own two minutes in.
task = next(s for s in sessions if s["sessionId"] == task_id)
json.dump({"nudged": [f"{task_id}:{task['modified']}:waiting"], "fixes": []}, open(f"{ROOT}/stalls.json", "w"))
open(f"{ROOT}/serve-token", "w").write(TOKEN)
os.chmod(f"{ROOT}/serve-token", 0o600)
json.dump([wain, designer, senior], open(f"{ROOT}/bots.json", "w"))
json.dump(sessions, open(f"{ROOT}/sessions/index.json", "w"))
json.dump(notify, open(f"{ROOT}/notify.json", "w"), indent=2)
json.dump([{"path": project, "name": "login", "lastSelected": stamp(now)}], open(f"{ROOT}/projects.json", "w"))
print(TOKEN)
