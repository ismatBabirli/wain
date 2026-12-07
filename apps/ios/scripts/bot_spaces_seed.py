"""Make two fresh wain-serve homes with legacy, assigned, and paired bots.

Run the primary on port 47591 and the peer on 47592, each with its own
WAIN_HOME. Pair the phone with the primary. Neither host needs an agent.
Pass --preview to add a roster that exercises the collapsed strip.
"""

import argparse
import json
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("root", type=Path)
parser.add_argument("--preview", action="store_true")
args = parser.parse_args()
ROOT = args.root.resolve()
AT = "2026-12-07T05:00:00Z"
PRIMARY_TOKEN = "3591" * 16
PEER_TOKEN = "3592" * 16


def save(path, value):
    path.write_text(json.dumps(value, indent=2) + "\n")


def make_bot(home, name, order, *, group=None, space=None):
    bot_id = f"{home.name}-{order}"
    path = home / "bots" / bot_id
    path.mkdir(parents=True)
    (path / "AGENTS.md").write_text(f"You are {name}.\n")
    bot = dict(id=bot_id, name=name, path=str(path), created=AT, order=order)
    if group:
        bot["group"] = group
    if space:
        bot["space"] = space
    return bot


def make_home(name, token):
    home = ROOT / name
    (home / "sessions").mkdir(parents=True)
    token_file = home / "serve-token"
    token_file.write_text(token)
    token_file.chmod(0o600)
    return home


def seed_peer_chat(home, bot, *, unread=False):
    chat = "7192e1fb-8864-48f2-8001-c8831874d359"
    task = "b238f435-c798-4a69-894d-2edcb0d9a359"
    path = bot["path"]
    item = dict(
        sessionId=chat, harness="claude_code", cwd=path, projectPath=path,
        branch="main", title=bot["name"], titleLocked=True, model="haiku",
        permissionMode="manual", status="completed" if unread else "idle", created=AT, modified=AT,
        archived=False, pinned=False, hidden=False, aside=False,
        continueOff=False, fast=False, worktreeRemoved=False, issues=[],
    )
    task_dir = home / "task"
    task_dir.mkdir()
    child = dict(item, sessionId=task, cwd=str(task_dir),
                 title="Fixture task", parentSessionId=chat, hidden=True)
    save(home / "sessions" / "index.json", [item, child])
    event = dict(
        id="fixture-first", sessionId=chat, harness="claude_code", seq=1, ts=AT,
        payload=dict(type="assistant_text", block=dict(messageId="fixture", index=0),
                     text="Fixture conversation stays here."),
    )
    (home / "sessions" / f"{chat}.jsonl").write_text(json.dumps(event) + "\n")


primary = make_home("primary", PRIMARY_TOKEN)
peer = make_home("peer", PEER_TOKEN)
legacy = make_bot(primary, "Legacy: QA", 0, group="QA")
paired = make_bot(peer, "Paired Engineer", 20 if args.preview else 1, space="Work")
research = make_bot(primary, "Research", 2, space="Studio")
extras = [
    make_bot(primary, f"Fixture Bot {n}", n + 2, space="Work")
    for n in range(1, 8)
] if args.preview else []
save(primary / "bots.json", [legacy, research, *extras])
save(peer / "bots.json", [paired])
seed_peer_chat(peer, paired, unread=args.preview)
save(primary / "spaces.json", ["Work", "Studio"])
save(primary / "servers.json", [
    dict(id="peer", name="Fixture Peer", url="ws://127.0.0.1:47592"),
])
save(primary / "credentials.json", {"server:peer": PEER_TOKEN})
save(primary / "settings.json", {"shareMachines": True})
