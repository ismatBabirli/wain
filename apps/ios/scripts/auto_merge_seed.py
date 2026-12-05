"""Seeds a wain-serve home for Auto merge on the phones (#295), the Paper boards' roster:
Wain Bot, Designer, Wain ADE: Manager and Wain ADE: Senior Engineer. Senior Engineer's
chat ends on a merge card for an open PR (strip off, then on); Manager's on another,
with its Claude settings unreadable, so its switch fails (the strip's error); Designer's
holds a Learned line over a real commit in its folder, for the diff and Undo.

    python3 scripts/auto_merge_seed.py            # prints the token
    unset WAIN_SESSION_ID; export WAIN_HOME=/private/tmp/wain-auto-merge/home
    wain-serve --port 47295 &
    python3 scripts/pr_fixture_proxy.py 47296 47295   # answers pr_marks: both PRs open

Pair the phone with ws://127.0.0.1:47296 (10.0.2.2 from the Android emulator). Undo
tells the bot in a hidden turn, so it runs one Haiku call. Under /private/tmp for the
reason lone_bot_seed.py gives. wain-serve must know `set_bot_auto_merge`; build it
from the repo.
"""
import json, os, shutil, subprocess, sys, uuid
from datetime import datetime, timedelta, timezone

ROOT = sys.argv[1] if len(sys.argv) > 1 else "/private/tmp/wain-auto-merge"
HOME = f"{ROOT}/home"
TOKEN = "0295" * 16
now = datetime.now(timezone.utc)
stamp = lambda d: d.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def git(cwd, *args):
    out = subprocess.run(["git", "-c", "user.name=Wain", "-c", "user.email=shots@example.com",
                          "-c", "commit.gpgSign=false", *args], cwd=cwd, check=True, capture_output=True, text=True)
    return out.stdout.strip()


def bot(name, shape, hue, order, group=None):
    bid = str(uuid.uuid4())
    path = f"{HOME}/bots/{bid}"
    os.makedirs(path + "/memory")
    open(path + "/AGENTS.md", "w").write(f"# {name}\n")
    b = {"id": bid, "name": name, "path": path, "created": stamp(now - timedelta(days=2)),
         "avatar": {"shape": shape, "hue": hue}, "order": order}
    if group:
        b["group"] = group
    return b


def session(cwd, title, payloads, ago, parent=None, sid=None):
    sid = sid or str(uuid.uuid4())
    at = now - ago
    with open(f"{HOME}/sessions/{sid}.jsonl", "w") as f:
        for seq, p in enumerate(payloads):
            f.write(json.dumps({"id": str(uuid.uuid4()), "sessionId": sid, "harness": "claude_code", "seq": seq,
                                "ts": stamp(at + timedelta(seconds=seq * 20)), "turnId": None, "subagent": None,
                                "payload": p}) + "\n")
    return {"sessionId": sid, "harness": "claude_code", "cwd": cwd, "projectPath": cwd, "branch": "main",
            "worktreeName": None, "worktreeRemoved": False, "title": title, "titleLocked": True,
            "model": "haiku", "effort": "low", "permissionMode": "auto", "fast": False, "status": "idle",
            "forkFrom": None, "threadId": None, "issues": [], "parentSessionId": parent,
            "created": stamp(at), "modified": stamp(at + timedelta(seconds=len(payloads) * 20)), "archived": False,
            "pinned": False, "hidden": False, "aside": False, "continueOff": False}


said = lambda text: {"type": "user_message", "text": text, "images": [], "issues": [], "baseline": None,
                     "queued": False, "from": None, "cwd": None}
reply = lambda text, n: {"type": "assistant_text", "block": {"messageId": f"msg_{n}", "index": 0}, "text": text}
done = lambda text: {"type": "turn_completed", "status": "success", "stopReason": "end_turn", "finalText": text}


def task_with_card(chat_bot, repo, title, n):
    """A bot's chat that started a task, which opened PR #812 in `repo` (pr_fixture_proxy's `ready`)."""
    task = str(uuid.uuid4())
    chat = session(chat_bot["path"], chat_bot["name"], [
        said("Fix the login redirect loop and open a PR when it's done."),
        reply("On it. I've started a task in wain.", n), done("On it."),
        reply("Done. The guard sent /login back to itself once the session cookie expired. Tests pass and PR #812 is up.", n + 1),
        {"type": "merge_card", "taskId": task, "title": title, "projectPath": repo, "branch": "fix-login",
         "number": 812, "url": "https://github.com/ismatbabirli/wain/pull/812"},
        done("PR #812 is up."),
    ], timedelta(minutes=40 - n))
    # Top level, not the chat's child: a bot's idle task is judged stalled, and the judge's
    # report would resume a chat no real conversation backs. Visible, so the phone reads its repo's marks.
    return [chat, session(repo, title, [said(title), reply("Opened PR #812.", 1), done("Opened PR #812.")],
                          timedelta(minutes=45), sid=task)]


shutil.rmtree(ROOT, ignore_errors=True)
os.makedirs(f"{HOME}/sessions")
for repo in ("pr-ready", "pr-merge"):
    os.makedirs(f"{ROOT}/{repo}")
    git(f"{ROOT}/{repo}", "init", "-q")

wain_bot = bot("Wain Bot", "round", 210.0, 0)
designer = bot("Designer", "boxy", 40.0, 1)
manager = bot("Wain ADE: Manager", "organic", 125.0, 2, "Wain ADE")
engineer = bot("Wain ADE: Senior Engineer", "capsule", 260.0, 3, "Wain ADE")

# Designer's lesson, committed in its folder the way a review commits one.
d = designer["path"]
open(f"{d}/AGENTS.md", "w").write("# Designer\n\n- Say which page a design is on.\n")
git(d, "init", "-q"); git(d, "add", "-A"); git(d, "commit", "-qm", "Start")
open(f"{d}/AGENTS.md", "w").write("# Designer\n\n- Name designs by file, page, board and node id.\n")
git(d, "commit", "-qam", "Learned: name designs by file, page, board and node id")
lesson = git(d, "rev-parse", "HEAD")

# Manager's switch cannot be written: a settings file that does not parse is never overwritten.
os.makedirs(f"{manager['path']}/.claude")
open(f"{manager['path']}/.claude/settings.local.json", "w").write("{ not json")

sessions = [
    *task_with_card(engineer, f"{ROOT}/pr-ready", "Fix the login redirect loop", 1),
    *task_with_card(manager, f"{ROOT}/pr-merge", "Fix the login redirect loop", 3),
    session(d, "Designer", [
        said("When you send me a design, name the file, page, board and node id. The page alone isn't enough."),
        reply("Got it. From now on I'll name every design by file, page, board and node id.", 1),
        done("Got it."),
        {"type": "learned", "commit": lesson, "files": [
            {"path": "AGENTS.md", "kind": "instructions", "change": "changed",
             "summary": "Name designs by file, page, board and node id"}]},
    ], timedelta(minutes=50)),
]

open(f"{HOME}/serve-token", "w").write(TOKEN)
os.chmod(f"{HOME}/serve-token", 0o600)
json.dump([wain_bot, designer, manager, engineer], open(f"{HOME}/bots.json", "w"))
json.dump(sessions, open(f"{HOME}/sessions/index.json", "w"))
print(TOKEN)
