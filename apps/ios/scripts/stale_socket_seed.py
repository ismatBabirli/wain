"""Seeds a wain-serve home for StaleSocketTests (#68): the bot Ops, its chat
holding "Reply 1" to "Reply 6". `append` adds a turn to that chat's log saying
"Night shift started.", for the proxy's freeze command: the chat moves on while
the app is away, with no agent running.

    python3 scripts/stale_socket_seed.py
    WAIN_HOME=/private/tmp/wain-stale-socket wain-serve --port 47301 &
    python3 scripts/freeze_proxy.py 47300 47301 47302 'python3 scripts/stale_socket_seed.py append' &
    TEST_RUNNER_WAIN_URL=ws://127.0.0.1:47300 TEST_RUNNER_WAIN_TOKEN=<printed> TEST_RUNNER_WAIN_BOT=Ops \\
    TEST_RUNNER_WAIN_PHRASE="Night shift started." TEST_RUNNER_WAIN_CONTROL=http://127.0.0.1:47302 \\
    xcodebuild test -only-testing:WainUITests/StaleSocketTests …

Under /private/tmp, not /tmp: the server canonicalizes paths, and a bot's path
that differs from its chat's cwd by that symlink matches no bot.
"""
import json, os, shutil, sys, uuid
from datetime import datetime, timedelta, timezone

ROOT = "/private/tmp/wain-stale-socket"
TOKEN = "6800" * 16
CHAT = "01a1d052-e620-74d4-8ef2-aa99659268aa"
now = datetime.now(timezone.utc)
stamp = lambda d: d.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def lines(start, payloads, at):
    return "".join(json.dumps({"id": str(uuid.uuid4()), "sessionId": CHAT, "harness": "claude_code", "seq": start + i,
                               "ts": stamp(at + timedelta(seconds=i)), "turnId": None, "subagent": None,
                               "payload": p}) + "\n" for i, p in enumerate(payloads))


def turn(n, text):
    return [{"type": "user_message", "text": f"Message {n}", "images": [], "issues": [], "baseline": None,
             "queued": False, "from": None, "cwd": None},
            {"type": "assistant_text", "block": {"messageId": f"msg_{n}", "index": 0}, "text": text},
            {"type": "turn_completed", "status": "success", "stopReason": "end_turn", "finalText": text}]


log = f"{ROOT}/sessions/{CHAT}.jsonl"
if sys.argv[1:] == ["append"]:
    seq = sum(1 for _ in open(log))
    open(log, "a").write(lines(seq, turn(7, "Night shift started."), now))
    sys.exit()

shutil.rmtree(ROOT, ignore_errors=True)
bid = str(uuid.uuid4())
path = f"{ROOT}/bots/{bid}"
os.makedirs(path + "/memory")
os.makedirs(f"{ROOT}/sessions")
open(path + "/AGENTS.md", "w").write("# Ops\n")
at = now - timedelta(hours=8)
open(log, "w").write(lines(0, [p for n in range(1, 7) for p in turn(n, f"Reply {n}")], at))
json.dump([{"id": bid, "name": "Ops", "path": path, "created": stamp(now - timedelta(days=2)),
            "avatar": {"shape": "cloud", "hue": 185.0}}], open(f"{ROOT}/bots.json", "w"))
json.dump([{"sessionId": CHAT, "harness": "claude_code", "cwd": path, "projectPath": path, "branch": "main",
            "worktreeName": None, "worktreeRemoved": False, "title": "Ops", "titleLocked": True,
            "model": "haiku", "effort": "low", "permissionMode": "auto", "fast": False, "status": "idle",
            "forkFrom": None, "threadId": None, "issues": [], "parentSessionId": None,
            "created": stamp(at), "modified": stamp(at + timedelta(seconds=18)), "archived": False,
            "pinned": False, "hidden": False, "aside": False, "continueOff": False}],
          open(f"{ROOT}/sessions/index.json", "w"))
open(f"{ROOT}/serve-token", "w").write(TOKEN)
os.chmod(f"{ROOT}/serve-token", 0o600)
print(TOKEN)
