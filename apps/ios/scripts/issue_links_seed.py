"""Seeds a wain-serve home for IssueLinkTests (#191), and prints its token.

    python3 scripts/issue_links_seed.py /private/tmp/wain-issue-links
    WAIN_HOME=/private/tmp/wain-issue-links wain-serve --port 47191 &
    node scripts/connect_linear.mjs ws://127.0.0.1:47191 <token> < <file holding a Linear key>

A bot, Scout, whose reply names tickets, issues and a PR in every way #191 covers,
and a task, Ship links, whose reply names them as URLs. A project whose origin is
github.com/ismatbabirli/wain, so that repo counts as attached. wain-serve must be
#191's or newer, and `gh` signed in, for GitHub issues to open on the phone.
Under /private/tmp, not /tmp: the server canonicalizes paths, and a bot's path that
differs from its chat's cwd by that symlink matches no bot.
"""
import json, os, shutil, subprocess, sys, uuid
from datetime import datetime, timedelta, timezone

home = sys.argv[1]
now = datetime.now(timezone.utc)
stamp = lambda d: d.isoformat(timespec="milliseconds").replace("+00:00", "Z")

BOT_REPLY = """Morning. Two Dependabot updates, Android #84 and iOS #109, are blocked by the AI review.

Two Linear issues are overdue: PLO-637 App Attest and #PLO-671. The links work is tracked in ismatbabirli/wain#191, and the desktop half landed as ismatbabirli/wain#197.

These stay plain: `PLO-637` in code, UTF-8, SHA-256, GPT-5, ABC-12, the branch plo-637-app-attest and docs/PLO-637.md."""

TASK_REPLY = """Done. The desktop part is https://github.com/ismatbabirli/wain/pull/197 and the issue is https://github.com/ismatbabirli/wain/issues/191, with PLO-637 next."""


def session(cwd, title, reply, minutes, parent=None):
    sid = str(uuid.uuid4())
    at = now - timedelta(minutes=minutes)
    lines = [
        {"type": "user_message", "text": f"{title}?", "images": [], "issues": [], "baseline": None,
         "queued": False, "from": None, "cwd": None},
        {"type": "assistant_text", "block": {"messageId": "msg_1", "index": 0}, "text": reply},
        {"type": "turn_completed", "status": "success", "stopReason": "end_turn", "finalText": reply},
    ]
    with open(f"{home}/sessions/{sid}.jsonl", "w") as f:
        for seq, p in enumerate(lines):
            f.write(json.dumps({"id": str(uuid.uuid4()), "sessionId": sid, "harness": "claude_code", "seq": seq,
                                "ts": stamp(at + timedelta(seconds=seq)), "turnId": None, "subagent": None,
                                "payload": p}) + "\n")
    return {"sessionId": sid, "harness": "claude_code", "cwd": cwd, "projectPath": cwd, "branch": "main",
            "worktreeName": None, "worktreeRemoved": False, "title": title, "titleLocked": True,
            "model": "haiku", "effort": "low", "permissionMode": "auto", "fast": False, "status": "idle",
            "forkFrom": None, "threadId": None, "issues": [], "parentSessionId": parent,
            "created": stamp(at), "modified": stamp(at + timedelta(seconds=3)), "archived": False,
            "pinned": False, "hidden": False, "aside": False, "continueOff": False}


shutil.rmtree(home, ignore_errors=True)
repo = f"{home}/wain"
os.makedirs(f"{home}/sessions")
os.makedirs(repo)
subprocess.run(["git", "init", "-q", "-b", "main"], cwd=repo, check=True)
subprocess.run(["git", "remote", "add", "origin", "https://github.com/ismatbabirli/wain.git"], cwd=repo, check=True)

bid = str(uuid.uuid4())
bot_path = f"{home}/bots/{bid}"
os.makedirs(bot_path + "/memory")
open(bot_path + "/AGENTS.md", "w").write("# Scout\n")
json.dump([{"id": bid, "name": "Scout", "path": bot_path, "created": stamp(now - timedelta(days=2)),
            "avatar": {"shape": "cloud", "hue": 185.0}}], open(f"{home}/bots.json", "w"))
json.dump([session(bot_path, "Scout", BOT_REPLY, 30), session(repo, "Ship links", TASK_REPLY, 20)],
          open(f"{home}/sessions/index.json", "w"))
json.dump([{"path": repo, "name": "wain", "lastSelected": stamp(now)}], open(f"{home}/projects.json", "w"))

token = uuid.uuid4().hex * 2
open(f"{home}/serve-token", "w").write(token)
os.chmod(f"{home}/serve-token", 0o600)
print(token)
