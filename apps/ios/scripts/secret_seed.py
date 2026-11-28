"""Seeds a wain-serve home for SecretCardTests, and starts the tasks that ask.

    python3 scripts/secret_seed.py <home> <repo>                # prints the token
    PATH=<dir holding a wain with `secret`>:$PATH WAIN_HOME=<home> wain-serve --port <p> &
    WAIN_HOME=<home> python3 scripts/secret_seed.py ask DEMO_API_KEY "Secret A"

Each `ask` starts a real Haiku session on Bypass permissions, through the server's
own CLI, that runs `wain secret request NAME` and ends its turn. Answered, it
replies with the first 12 characters of the file's sha256, never the value, so
`printf %s VALUE | shasum -a 256 | cut -c1-12` is what the test waits for.

The home wants a short path without a symlink in it, such as under
`~/.wain-worktrees`: the orchestration socket lives there.
"""
import json, os, shutil, subprocess, sys, uuid
from datetime import datetime, timezone

stamp = lambda: datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")

if sys.argv[1:2] == ["ask"]:
    name, title = sys.argv[2], sys.argv[3]
    home = os.environ["WAIN_HOME"]
    project = json.load(open(f"{home}/projects.json"))[0]["path"]
    prompt = (f"Run the shell command `wain secret request {name} --reason \"The demo needs it\"`, then end your turn. "
              f"Once a message names the file holding {name}, run `shasum -a 256 < FILE | cut -c1-12` on it and reply "
              "with that output alone. Never print the value itself.")
    d = {"id": str(uuid.uuid4()), "prompt": prompt, "projectPath": project, "harness": "claude_code",
         "model": "haiku", "effort": None, "permissionMode": "bypassPermissions", "fast": False,
         "useWorktree": False, "created": stamp()}
    drafts = json.load(open(f"{home}/drafts.json"))
    json.dump(drafts + [d], open(f"{home}/drafts.json", "w"))
    out = subprocess.run(["wain", "draft", "start", d["id"]], capture_output=True, text=True, check=True).stdout
    sid = next(w for w in out.split() if len(w) == 36 and w.count("-") == 4)
    subprocess.run(["wain", "session", "rename", sid, title], check=True)
    print(sid)
    sys.exit()

home, repo = sys.argv[1:3]
shutil.rmtree(home, ignore_errors=True)
shutil.rmtree(repo, ignore_errors=True)
os.makedirs(f"{home}/sessions")
os.makedirs(repo)
subprocess.run(["git", "init", "-q", "-b", "main"], cwd=repo, check=True)
token = uuid.uuid4().hex * 2
open(f"{home}/serve-token", "w").write(token)
os.chmod(f"{home}/serve-token", 0o600)
json.dump([{"path": os.path.realpath(repo), "name": "secrets-demo", "lastSelected": stamp()}], open(f"{home}/projects.json", "w"))
json.dump([], open(f"{home}/drafts.json", "w"))
print(token)
