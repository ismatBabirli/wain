"""Seeds a wain-serve home for ComposerAssistTests and Android's composer shots,
and the repo it attaches.

    python3 scripts/composer_seed.py <home> <repos>   # prints the token and the session ids
    HOME=<empty> CLAUDE_CONFIG_DIR=<empty> WAIN_HOME=<home> wain-serve --port <p> &

The empty HOME and CLAUDE_CONFIG_DIR keep the reader's own skills and plugins
out of the `/` list, which a screenshot would show. "Fix the login redirect
loop" holds a prompt a restart left queued, which takes a Cancel. "Write the
login redirect tests" has an auto-continue armed hours ahead. "Tidy the
README" runs on fx, which publishes no slash commands. The repo holds the
files the boards' @login search finds.

Home and repo want short paths without a symlink in them, such as under
`~/.wain-worktrees`: the server canonicalizes paths, so one through `/tmp`
matches no project.
"""
import json, os, shutil, subprocess, sys, uuid
from datetime import datetime, timedelta, timezone

now = datetime.now(timezone.utc)
stamp = lambda d: d.isoformat(timespec="milliseconds").replace("+00:00", "Z")
home, repos = sys.argv[1:3]


def write_log(sid, harness, turns, start):
    with open(f"{home}/sessions/{sid}.jsonl", "w") as f:
        seq = 0
        for i, (prompt, reply) in enumerate(turns):
            for p in ({"type": "user_message", "text": prompt, "images": [], "issues": [], "baseline": None,
                       "queued": False, "from": None, "cwd": None},
                      {"type": "assistant_text", "block": {"messageId": f"msg_{i}", "index": 0}, "text": reply},
                      {"type": "turn_completed", "status": "success", "stopReason": "end_turn", "finalText": reply}):
                f.write(json.dumps({"id": str(uuid.uuid4()), "sessionId": sid, "harness": harness, "seq": seq,
                                    "ts": stamp(start + timedelta(minutes=i, seconds=seq)), "turnId": None,
                                    "subagent": None, "payload": p}, separators=(",", ":")) + "\n")
                seq += 1


def session(cwd, title, harness, model, turns, ago, **extra):
    sid = str(uuid.uuid4())
    modified = now - ago
    write_log(sid, harness, turns, modified - timedelta(minutes=len(turns)))
    return {"sessionId": sid, "harness": harness, "cwd": cwd, "projectPath": cwd, "branch": "main",
            "worktreeName": None, "worktreeRemoved": False, "title": title, "titleLocked": True,
            "model": model, "effort": "high", "permissionMode": "auto", "fast": False, "status": "idle",
            "forkFrom": None, "threadId": None, "issues": [], "parentSessionId": None,
            "created": stamp(modified - timedelta(hours=1)), "modified": stamp(modified), "archived": False,
            "pinned": False, "hidden": False, "aside": False, "continueOff": False, **extra}


def git(*args):
    subprocess.run(["git", "-c", "user.name=Wain Test", "-c", "user.email=test@example.com", *args],
                   cwd=repo, check=True, capture_output=True)


shutil.rmtree(repos, ignore_errors=True)
repo = f"{repos}/wain"
files = {
    "README.md": "# wain\n",
    "package.json": '{ "name": "wain" }\n',
    "src/app.tsx": "export function App() {}\n",
    "src/auth/LoginRedirect.tsx": "export function LoginRedirect() {}\n",
    "src/auth/__tests__/login.test.ts": "test('login', () => {})\n",
    "src/auth/session.ts": "export const session = null\n",
    "apps/ios/Wain/Views/LoginPage.swift": "struct LoginPage {}\n",
}
for name, text in files.items():
    os.makedirs(os.path.dirname(f"{repo}/{name}"), exist_ok=True)
    open(f"{repo}/{name}", "w").write(text)
git("init", "-q", "-b", "main")
git("add", "-A")
git("commit", "-q", "-m", "First")

shutil.rmtree(home, ignore_errors=True)
os.makedirs(f"{home}/sessions")
os.makedirs(f"{home}/queued")
token = "4321" * 16
open(f"{home}/serve-token", "w").write(token)
os.chmod(f"{home}/serve-token", 0o600)
json.dump([{"path": repo, "name": "wain", "lastSelected": stamp(now)}], open(f"{home}/projects.json", "w"))
json.dump([], open(f"{home}/drafts.json", "w"))

login = session(repo, "Fix the login redirect loop", "claude_code", "opus",
                [("The login page sends me back to itself after I sign in. Find out why and fix it.",
                  "Found it: the guard sent /login back to itself once the session cookie landed. "
                  "It now skips the redirect on the login page. Running the tests next.")],
                timedelta(minutes=2))
limit = session(repo, "Write the login redirect tests", "claude_code", "opus",
                [("Write tests for the login redirect.", "Usage limit reached. Resets in three hours.")],
                timedelta(minutes=5), continueAt=stamp(now + timedelta(hours=3)))
readme = session(repo, "Tidy the README", "fx", "", [("Tidy the README.", "Tidied: one heading, no stray blank lines.")],
                 timedelta(minutes=30))
json.dump([login, limit, readme], open(f"{home}/sessions/index.json", "w"))

sid = login["sessionId"]
held = [{"id": str(uuid.uuid4()), "sessionId": sid, "text": text, "attachmentPaths": [], "issues": []}
        for text in ("Also add a test for the expired token case.",)]
json.dump(held, open(f"{home}/queued/{sid}.json", "w"))

print(json.dumps({"token": token, "login": sid, "repo": repo}))
