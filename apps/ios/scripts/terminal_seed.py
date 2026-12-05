"""Fixture for TerminalScreenTests (#271): a home with one task, "Fix the login redirect loop", whose
folder holds a dev server that prints a localhost link, tests that fail, and a password prompt.

    terminal_seed.py <home> <project>

Then start `wain-serve` on the home and drive its terminals as the agent with `wain terminal`.
"""
import json, os, shutil, subprocess, sys, uuid
from datetime import datetime, timedelta, timezone

home, proj = sys.argv[1], sys.argv[2]
now = datetime.now(timezone.utc)
stamp = lambda d: d.isoformat(timespec="milliseconds").replace("+00:00", "Z")

for d in (home, proj):
    shutil.rmtree(d, ignore_errors=True)
os.makedirs(f"{home}/sessions")
os.makedirs(proj)
subprocess.run(["git", "init", "-q", proj], check=True)

files = {
    # Clears first, so the link sits on the same row every run.
    "dev.sh": r"""printf '\033[2J\033[H'
printf '\n  \033[1;32mVITE\033[0m v6.0.3  \033[2mready in\033[0m 312 ms\n\n'
printf '  \033[32m➜\033[0m  \033[1mLocal\033[0m:   \033[36mhttp://localhost:5173/\033[0m\n'
printf '  \033[2m➜  Network: use --host to expose\033[0m\n\n'
exec python3 -m http.server 5173 --bind 127.0.0.1 2>&1 | sed -u 's/^/  /'
""",
    "test.sh": r"""printf '\n \033[1;32m✓\033[0m src/session.test.ts \033[2m(12 tests)\033[0m 41ms\n'
printf ' \033[1;32m✓\033[0m src/redirect.test.ts \033[2m(4 tests)\033[0m 9ms\n'
printf ' \033[1;31m✗\033[0m src/login.test.ts \033[2m(3 tests | 1 failed)\033[0m 18ms\n'
printf '   \033[31m→ keeps the return path after sign-in\033[0m\n'
printf '     expected \033[32m"/settings"\033[0m, got \033[31m"/login"\033[0m\n\n'
printf ' \033[1mTests\033[0m  \033[1;31m1 failed\033[0m | \033[1;32m18 passed\033[0m (19)\n'
sleep 2
exit 1
""",
    "ask.sh": "read -s -p 'Password: ' pw\necho\n",
}
for name, body in files.items():
    path = f"{proj}/{name}"
    open(path, "w").write(body)
    os.chmod(path, 0o755)

sid = "7f3c2a1e-5b9d-4e8f-a6c0-2d4b8e1f9a37"
at = now - timedelta(minutes=20)
events = [
    {"type": "user_message", "text": "Run the tests and start the dev server so I can check the redirect.",
     "images": [], "issues": [], "baseline": None, "queued": False, "from": None, "cwd": None},
    {"type": "assistant_text", "block": {"messageId": "msg_0", "index": 0},
     "text": "I'll run the tests in a terminal, then start the dev server beside them."},
]
with open(f"{home}/sessions/{sid}.jsonl", "w") as f:
    for seq, p in enumerate(events):
        f.write(json.dumps({"id": str(uuid.uuid4()), "sessionId": sid, "harness": "claude_code", "seq": seq,
                            "ts": stamp(at + timedelta(seconds=seq)), "turnId": None, "subagent": None,
                            "payload": p}, separators=(",", ":")) + "\n")
item = {"sessionId": sid, "harness": "claude_code", "cwd": proj, "projectPath": proj, "branch": "main",
        "worktreeName": None, "worktreeRemoved": False, "title": "Fix the login redirect loop", "titleLocked": True,
        "model": "haiku", "effort": "low", "permissionMode": "auto", "fast": False, "status": "idle",
        "forkFrom": None, "threadId": None, "issues": [], "parentSessionId": None,
        "created": stamp(at), "modified": stamp(at + timedelta(seconds=len(events))), "archived": False,
        "pinned": False, "hidden": False, "aside": False, "continueOff": True,
        # Off the stall judge, whose nudge would run a turn in a chat no agent holds.
        "continueAt": stamp(now + timedelta(days=1))}
json.dump([item], open(f"{home}/sessions/index.json", "w"))
print(sid)
