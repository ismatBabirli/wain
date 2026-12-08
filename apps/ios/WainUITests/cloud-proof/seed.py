"""Seeds scratch wain-serve homes for the Wain Cloud phone proof (#256). Nothing here touches
~/.wain: every server runs with WAIN_HOME and HOME under $WAIN_PROOF/homes.

  acct  :47301  "MacBook Pro", signed in to the stand-in site, relays the Cloud machines
  m1    :47303  Cloud machine c1: "Fix the login redirect loop"
  m2    :47304  Cloud machine c2: "Fix the flaky worktree test"
  m3    :47305  spare Cloud machine c3, handed out by a start; with SIGN_IN set, a Cloud machine
                whose claude is signed out (fake-agent/claude) and whose clone is already made
  b1    :47306  bot Designer's own Cloud machine b1 (#258), its chat holding routine runs and Cloud's lines
  b3    :47308  spare bot machine b3, handed out by New bot on Cloud
"""
import json, os, shutil, uuid
from datetime import datetime, timedelta, timezone

ROOT = os.environ.get("WAIN_PROOF", "/tmp/wain-cloud-proof") + "/homes"
OFFSET = int(os.environ.get("WAIN_PROOF_OFFSET", "0"))
SITE = f"http://127.0.0.1:{47310 + OFFSET}"
TOKENS = {n: (h * 16) for n, h in {"acct": "a256", "m1": "1256", "m2": "2256", "m3": "3256", "b1": "b156", "b3": "b356"}.items()}
# Designer's chat, by a fixed id the UI test appends Cloud's deletion line to.
BOT_CHAT = "d3519000-0000-4000-8000-000000000001"
now = datetime.now(timezone.utc)
stamp = lambda d: d.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def session(home, cwd, project, title, payloads, ago, status="idle", sid=None, times=None):
    sid = sid or str(uuid.uuid4())
    at = now - ago
    with open(f"{home}/sessions/{sid}.jsonl", "w") as f:
        for seq, p in enumerate(payloads):
            ts = times[seq] if times else at + timedelta(seconds=seq)
            f.write(json.dumps({"id": str(uuid.uuid4()), "sessionId": sid, "harness": "claude_code", "seq": seq,
                                "ts": stamp(ts), "turnId": None, "subagent": None,
                                "payload": p}) + "\n")
    return {"sessionId": sid, "harness": "claude_code", "cwd": cwd, "projectPath": project, "branch": "main",
            "worktreeName": None, "worktreeRemoved": False, "title": title, "titleLocked": True,
            "model": "opus", "effort": "high", "permissionMode": "auto", "fast": False, "status": status,
            "forkFrom": None, "threadId": None, "issues": [], "parentSessionId": None,
            "created": stamp(at), "modified": stamp(at + timedelta(seconds=len(payloads))), "archived": False,
            "pinned": False, "hidden": False, "aside": False, "continueOff": False}


def user(text):
    return {"type": "user_message", "text": text, "images": [], "issues": [], "baseline": None,
            "queued": False, "from": None, "cwd": None}


def said(text, msg="msg_1"):
    return {"type": "assistant_text", "block": {"messageId": msg, "index": 0}, "text": text}


def done(text):
    return {"type": "turn_completed", "status": "success", "stopReason": "end_turn", "finalText": text}


def chat(ask, answer):
    return [user(ask), said(answer), done(answer)]


def home(name):
    h = f"{ROOT}/{name}"
    os.makedirs(f"{h}/sessions")
    os.makedirs(f"{h}/user")
    open(f"{h}/serve-token", "w").write(TOKENS[name])
    os.chmod(f"{h}/serve-token", 0o600)
    return h


def write(path, value):
    with open(path, "w") as f:
        json.dump(value, f, indent=2)
    os.chmod(path, 0o600)


shutil.rmtree(ROOT, ignore_errors=True)

# The Mac: four tasks of its own, signed in, and the two Cloud machines on its list.
h = home("acct")
for p in ("wain", "site", "infra"):
    os.makedirs(f"{h}/user/{p}")
write(f"{h}/account.json", {"token": "proof-app-session", "site": SITE, "user": {
    "id": "u1", "name": "Ismat", "email": None, "username": "ismat", "githubLogin": "ismat", "image": None,
    "providers": ["github"]}})
write(f"{h}/servers.json", [
    {"id": "cm1", "name": "cloud-c1", "url": f"ws://127.0.0.1:{47303 + OFFSET}", "cloud": "c1"},
    {"id": "cm2", "name": "cloud-c2", "url": f"ws://127.0.0.1:{47304 + OFFSET}", "cloud": "c2"},
    {"id": "bm1", "name": "Designer on Cloud", "url": f"ws://127.0.0.1:{47306 + OFFSET}", "cloud_machine": "b1"},
])
write(f"{h}/credentials.json", {"server:cm1": TOKENS["m1"], "server:cm2": TOKENS["m2"], "server:bm1": TOKENS["b1"]})
# One phone asking for alerts, so Cloud's warnings (#255) go to the stand-in relay.
write(f"{h}/push.json", [{"handle": "proof-handle", "tag": "proof-phone", "off": [], "device": "proof-phone"}])
write(f"{h}/projects.json", [{"path": f"{h}/user/{p}", "name": p, "lastSelected": stamp(now)} for p in ("wain", "site", "infra")])
# Vault's saved secrets as the Cloud keys boards draw them (#257): made-up values, dated as drawn.
os.makedirs(f"{h}/secrets/saved", mode=0o700)
for name, day in (("GITHUB_TOKEN", "2026-12-01"), ("OPENAI_API_KEY", "2026-11-28"), ("NPM_TOKEN", "2026-11-14")):
    write(f"{h}/secrets/saved/{name}", "proof-only-not-a-secret")
    t = datetime.fromisoformat(f"{day}T12:00:00+00:00").timestamp()
    os.utime(f"{h}/secrets/saved/{name}", (t, t))
write(f"{h}/secrets/always.json", ["GITHUB_TOKEN", "NPM_TOKEN"])
for p in ("wain", "site", "infra"):
    os.system(f"git -C {h}/user/{p} init -q && git -C {h}/user/{p} remote add origin https://github.com/plorigo/{p}.git")
write(f"{h}/sessions/index.json", [
    session(h, f"{h}/user/wain", f"{h}/user/wain", "iOS: bot chats in the list",
            chat("Put bot chats in the Tasks list.", "Done: bot chats sit under their project."), timedelta(minutes=3)),
    session(h, f"{h}/user/site", f"{h}/user/site", "Homepage: bots hero",
            chat("Redo the homepage hero around bots.", "The hero now leads with bots."), timedelta(minutes=40)),
    session(h, f"{h}/user/site", f"{h}/user/site", "Write the release notes",
            chat("Write the release notes for 0.42.", "Release notes are in CHANGELOG.md."), timedelta(minutes=50)),
    session(h, f"{h}/user/infra", f"{h}/user/infra", "Settings: search box",
            chat("Add a search box to Settings.", "Settings has a search box at the top."), timedelta(hours=2)),
])

# Each Cloud task on its own machine, in a worktree of its clone under ~/wain.
for name, title, ask, answer, ago in (
    ("m1", "Fix the login redirect loop", "The login page sends you back to itself after sign-in. Fix it and open a PR.",
     "Fixed: the callback kept the old return URL. PR #231 is open.", timedelta(minutes=8)),
    ("m2", "Fix the flaky worktree test", "The worktree test fails one run in five. Find out why and fix it.",
     "Fixed: the test raced the worktree's lock file. It now waits for git.", timedelta(hours=1)),
):
    h = home(name)
    if name == "m1" and os.environ.get("PAUSE_PROOF") == "1":
        write(f"{h}/cloud.json", {"url": f"{SITE}/api/cloud", "secret": "pause-proof-machine", "kind": "task"})
    repo = f"{h}/user/wain/wain"
    tree = f"{repo}/.claude/worktrees/{name}-task"
    os.makedirs(tree)
    if name == "m1" and os.environ.get("PAUSE_PROOF") == "1":
        with open(f"{tree}/kept.txt", "w") as kept:
            kept.write("The machine keeps this file.\n")
    write(f"{h}/projects.json", [{"path": repo, "name": "wain", "lastSelected": stamp(now)}])
    item = session(h, tree, repo, title, chat(ask, answer), ago)
    item["worktreeName"] = f"{name}-task"
    item["branch"] = f"worktree-{name}-task"
    write(f"{h}/sessions/index.json", [item])

h = home("m3")
os.makedirs(f"{h}/user/wain")
write(f"{h}/sessions/index.json", [])
if os.environ.get("SIGN_IN"):
    # The agent sign-in run (#257): m3 is a Cloud machine to itself, its clone already made, and its
    # remote local so nothing reaches GitHub. `github` names the repo; `origin` is what a fetch reads.
    write(f"{h}/cloud.json", {"url": f"{SITE}/api/cloud", "secret": "proof-machine-secret"})
    bare, clone = f"{ROOT}/bare/wain.git", f"{h}/user/wain/wain"
    os.system(f"git init -q --bare -b main {bare} && git init -q -b main {clone} && "
              f"git -C {clone} -c user.name=proof -c user.email=proof@example.invalid commit -q --allow-empty -m start && "
              f"git -C {clone} remote add origin {bare} && git -C {clone} push -q origin main && "
              f"git -C {clone} remote add github https://github.com/plorigo/wain.git")

# Designer on its own Cloud machine: three mornings of its routine, as the "three lines" board.
h = home("b1")
folder = f"{h}/bots/designer"
os.makedirs(folder)
open(f"{folder}/AGENTS.md", "w").write("You are Designer. Map flows, review designs, and refine prototypes.\n")
write(f"{h}/bots.json", [{"id": "designer1", "name": "Designer", "path": folder, "created": stamp(now - timedelta(days=9)),
                          "avatar": {"shape": "round", "hue": 80}, "template": "designer"}])
prompt = "Check yesterday's merged PRs for design issues."
routine = {"name": "Morning check", "prompt": prompt}
morning = lambda days: (now.astimezone() - timedelta(days=days)).replace(hour=9, minute=0, second=0, microsecond=0)
run = lambda sid: {**user("Morning check finished."), "from": {"sessionId": sid, "title": "Morning check", "routine": True, "prompt": prompt}}
notice = lambda text, r=None: {"type": "notice", "text": text, "model": None, **({"routine": r} if r else {})}
reply = "Two PRs changed the settings cards. Both match the design system."
item = session(h, folder, folder, "Designer", [
    run(str(uuid.uuid4())),
    notice("Waiting for a free Cloud machine"),
    said(reply),
    done(reply),
    notice("Skipped: Plorigo is out of Cloud time.", routine),
    notice("Plorigo is on Free. Bots on Cloud need Plus or Pro.", routine),
], timedelta(days=1), sid=BOT_CHAT, times=[
    morning(3), morning(3) + timedelta(seconds=1), morning(3) + timedelta(minutes=4), morning(3) + timedelta(minutes=4, seconds=1),
    morning(2), morning(1),
])
write(f"{h}/sessions/index.json", [item])

h = home("b3")
write(f"{h}/sessions/index.json", [])

for n, t in TOKENS.items():
    print(n, t)
