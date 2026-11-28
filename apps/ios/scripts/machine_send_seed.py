"""Seeds two wain-serve homes for MachineSendTests (#68): `mac`, where
the bot Ops ran `wain session send --machine vps <id> "…"`, and `vps`, which holds
that task. Each has its own token, since the phone reads two servers on one token
as one machine. Prints both, `mac` first.

    python3 scripts/machine_send_seed.py
    WAIN_HOME=/private/tmp/wain-machine-send/mac wain-serve --port 47201 &
    WAIN_HOME=/private/tmp/wain-machine-send/vps wain-serve --port 47202 &
    TEST_RUNNER_WAIN_URL=ws://127.0.0.1:47201 TEST_RUNNER_WAIN_VPS_URL=ws://127.0.0.1:47202 \\
    TEST_RUNNER_WAIN_TOKEN=<mac> TEST_RUNNER_WAIN_VPS_TOKEN=<vps> \\
    TEST_RUNNER_WAIN_BOT=Ops TEST_RUNNER_WAIN_TASK="Fix login redirect" \\
    TEST_RUNNER_WAIN_PROMPT="Fix login redirect?" xcodebuild test -only-testing:WainUITests/MachineSendTests …

Under /private/tmp, not /tmp: the server canonicalizes paths, and a bot's path
that differs from its chat's cwd by that symlink matches no bot.
"""
import json, os, shutil, sys, uuid
from datetime import datetime, timedelta, timezone

ROOT = sys.argv[1] if len(sys.argv) > 1 else "/private/tmp/wain-machine-send"
TOKENS = {"mac": "0068" * 16, "vps": "0680" * 16}
TASK = "01a1d052-e620-74d4-8ef2-aa9965929e13"
now = datetime.now(timezone.utc)
stamp = lambda d: d.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def session(home, cwd, title, payloads, sid=None):
    sid = sid or str(uuid.uuid4())
    at = now - timedelta(minutes=30)
    with open(f"{home}/sessions/{sid}.jsonl", "w") as f:
        for seq, p in enumerate(payloads):
            f.write(json.dumps({"id": str(uuid.uuid4()), "sessionId": sid, "harness": "claude_code", "seq": seq,
                                "ts": stamp(at + timedelta(seconds=seq)), "turnId": None, "subagent": None,
                                "payload": p}) + "\n")
    return {"sessionId": sid, "harness": "claude_code", "cwd": cwd, "projectPath": cwd, "branch": "main",
            "worktreeName": None, "worktreeRemoved": False, "title": title, "titleLocked": True,
            "model": "haiku", "effort": "low", "permissionMode": "auto", "fast": False, "status": "idle",
            "forkFrom": None, "threadId": None, "issues": [], "parentSessionId": None,
            "created": stamp(at), "modified": stamp(at + timedelta(seconds=len(payloads))), "archived": False,
            "pinned": False, "hidden": False, "aside": False, "continueOff": False}


def user(text):
    return {"type": "user_message", "text": text, "images": [], "issues": [], "baseline": None,
            "queued": False, "from": None, "cwd": None}


def said(text, msg):
    return {"type": "assistant_text", "block": {"messageId": msg, "index": 0}, "text": text}


def done(text):
    return {"type": "turn_completed", "status": "success", "stopReason": "end_turn", "finalText": text}


def home(name, bots, sessions):
    h = f"{ROOT}/{name}"
    open(f"{h}/serve-token", "w").write(TOKENS[name])
    os.chmod(f"{h}/serve-token", 0o600)
    json.dump(bots, open(f"{h}/bots.json", "w"))
    json.dump(sessions, open(f"{h}/sessions/index.json", "w"))


shutil.rmtree(ROOT, ignore_errors=True)
proj = f"{ROOT}/proj"
os.makedirs(proj)

h = f"{ROOT}/mac"
os.makedirs(f"{h}/sessions")
bid = str(uuid.uuid4())
path = f"{h}/bots/{bid}"
os.makedirs(path + "/memory")
open(path + "/AGENTS.md", "w").write("# Ops\n")
ops = {"id": bid, "name": "Ops", "path": path, "created": stamp(now - timedelta(days=2)),
       "avatar": {"shape": "cloud", "hue": 185.0}}
cmd = f'wain session send --machine vps {TASK} "Ship it once the tests pass."'
home("mac", [ops], [session(h, path, "Ops", [
    user("Tell the login task on the vps to ship."),
    {"type": "tool_call_started", "callId": "toolu_send", "name": "Bash", "toolType": "shell",
     "input": {"command": cmd, "description": "Message the vps task"}, "rawInput": None, "title": None},
    {"type": "tool_call_completed", "callId": "toolu_send",
     "result": {"text": "Delivered.", "isError": False, "structured": None, "exitCode": 0, "durationMs": 120,
                "images": []}},
    said("Told it to ship once the tests pass.", "msg_1"),
    done("Told it to ship once the tests pass."),
])])

h = f"{ROOT}/vps"
os.makedirs(f"{h}/sessions")
home("vps", [], [session(h, proj, "Fix login redirect", [
    user("Fix login redirect?"),
    said("Fixed. The redirect now keeps the page you came from.", "msg_1"),
    done("Fixed. The redirect now keeps the page you came from."),
], sid=TASK)])

print(TOKENS["mac"])
print(TOKENS["vps"])
