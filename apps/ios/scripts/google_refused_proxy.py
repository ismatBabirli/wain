#!/usr/bin/env python3
"""Stands in front of a scratch wain-serve for the phones' "Google refused" line
(#209), so it shows without asking Google to refuse anything. It forwards
everything and marks every browser tab titled "Couldn't sign you in" with
`googleRefused`, the rule a Linux server reads off the reader's own browser; a
Mac's server reads Google's url alone. It also serves a stand-in for Google's
page under that title at http://127.0.0.1:<page port>/.

    google_refused_proxy.py seed <home> [title]   # one idle task, prints the token
    WAIN_HOME=<home> wain-serve --port <p> &
    pip install websockets, then
    google_refused_proxy.py <listen port> <p> <page port> [mac]

Connect a phone to ws://127.0.0.1:<listen port> with the token, open the task's
Local servers, Log in to a site, and type 127.0.0.1:<page port>. The line names
a Mac among the phone's machines: `mac` makes a second scratch server, behind a
second proxy, say it is the Mac app's (`app` in its welcome). Never point it at
a real home: `seed` replaces it. `ServerBrowserTests.testGoogleRefusedLine` in
WainUITests drives all of it on a simulator, with TEST_RUNNER_WAIN_URL, _TOKEN,
_MAC_URL, _MAC_TOKEN, _TASK ("Sign in to Play Console") and _SITE set.
"""
import asyncio, json, os, shutil, sys, uuid
from datetime import datetime, timezone

REFUSED = "couldn't sign you in"
PAGE = b"""<!doctype html><meta name=viewport content="width=device-width"><title>Couldn't sign you in</title>
<body style="font:16px/1.5 system-ui;margin:24px;color:#1f1f1f">
<div style="width:32px;height:32px;border-radius:50%;background:conic-gradient(#ea4335,#fbbc05,#34a853,#4285f4,#ea4335)"></div>
<h1 style="font-weight:400;font-size:28px;margin:16px 0">Couldn't sign you in</h1>
<p>This browser or app may not be secure. <a href=#>Learn more</a></p>
<p>Try using a different browser. If you're already using a supported browser, you can try again to sign in.</p>
<p style="text-align:right"><button style="background:#0b57d0;color:#fff;border:0;border-radius:20px;padding:10px 24px;font-size:15px">Try again</button></p>
"""

if sys.argv[1:2] == ["seed"]:
    home = sys.argv[2]
    stamp = datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    shutil.rmtree(home, ignore_errors=True)
    os.makedirs(f"{home}/sessions")
    token = uuid.uuid4().hex * 2
    open(f"{home}/serve-token", "w").write(token)
    os.chmod(f"{home}/serve-token", 0o600)
    sid = str(uuid.uuid4())
    open(f"{home}/sessions/{sid}.jsonl", "w").close()
    json.dump([{"sessionId": sid, "harness": "claude_code", "cwd": home, "projectPath": home, "branch": None,
                "worktreeName": None, "worktreeRemoved": False, "title": (sys.argv[3:4] or ["Sign in to Play Console"])[0], "titleLocked": True,
                "model": "haiku", "effort": "low", "permissionMode": "auto", "fast": False, "status": "idle",
                "forkFrom": None, "threadId": None, "issues": [], "parentSessionId": None, "created": stamp,
                "modified": stamp, "archived": False, "pinned": False, "hidden": False, "aside": False,
                "continueOff": False}], open(f"{home}/sessions/index.json", "w"))
    print(token)
    sys.exit()

import websockets

LISTEN, UP, PAGE_PORT = map(int, sys.argv[1:4])
MAC = sys.argv[4:5] == ["mac"]


def mark(value):
    """Marks refused tabs anywhere in a frame: `server_browser_tabs`, its answer, `live_state.browsers`."""
    hit = False
    if isinstance(value, dict):
        tabs = value.get("tabs")
        if isinstance(tabs, list):
            for t in tabs:
                if isinstance(t, dict) and str(t.get("title", "")).strip().replace("’", "'").lower() == REFUSED:
                    t["googleRefused"] = hit = True
        for v in value.values():
            hit = mark(v) or hit
    elif isinstance(value, list):
        for v in value:
            hit = mark(v) or hit
    return hit


async def handle(client):
    async with websockets.connect(f"ws://127.0.0.1:{UP}{client.request.path}", max_size=None) as up:
        async def down():
            async for m in up:
                if isinstance(m, str):
                    try:
                        msg = json.loads(m)
                        welcome = MAC and isinstance(msg, dict) and "liveBrowser" in msg and "identity" in msg
                        if welcome:
                            msg["app"] = True
                        if mark(msg) or welcome:
                            m = json.dumps(msg)
                    except ValueError:
                        pass
                await client.send(m)
        task = asyncio.create_task(down())
        try:
            async for m in client:
                await up.send(m)
        finally:
            task.cancel()


async def page(reader, writer):
    await reader.readuntil(b"\r\n\r\n")
    writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: %d\r\nConnection: close\r\n\r\n" % len(PAGE) + PAGE)
    await writer.drain()
    writer.close()


async def main():
    await asyncio.start_server(page, "127.0.0.1", PAGE_PORT)
    async with websockets.serve(handle, "127.0.0.1", LISTEN, max_size=None):
        print("proxy on", LISTEN, "->", UP, "· page on", PAGE_PORT, flush=True)
        await asyncio.Future()

asyncio.run(main())
