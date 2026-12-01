"""Sits between the phone and an isolated wain-serve and forwards everything,
but adds one pull request to every `pr_search` answer, so a merged PR (which
the page's `is:open` search never finds) opens on the PR page. Its body, checks
and comments are still the real server's. What `MermaidTests` runs against.

Setup, from apps/ios:
  1. A server of its own, with the PR's repo attached:
       mkdir -p /tmp/mm-home && echo '[{"path":"'$HOME'/projects/chatale","name":"chatale"}]' > /tmp/mm-home/projects.json
       WAIN_HOME=/tmp/mm-home WAIN_NO_ANALYTICS=1 /Applications/Wain.app/Contents/MacOS/wain --serve &
  2. pip install websockets, then
       python3 scripts/pull_inject_proxy.py 64998 $(head -1 /tmp/mm-home/serve-port) \\
         https://github.com/Plorigo/chatale/pull/231 plo-689-android-library-language "PLO-689: Android fetches…"
  3. TEST_RUNNER_WAIN_URL=ws://127.0.0.1:64998 TEST_RUNNER_WAIN_TOKEN=$(cat /tmp/mm-home/serve-token) \\
       TEST_RUNNER_WAIN_PR_TITLE="PLO-689" xcodebuild test -only-testing:WainUITests/MermaidTests …
"""
import asyncio, copy, json, re, sys
import websockets

LISTEN, UP, URL, BRANCH, TITLE = int(sys.argv[1]), int(sys.argv[2]), sys.argv[3], sys.argv[4], sys.argv[5]
OWNER, NAME, NUMBER = re.match(r"https://github.com/([^/]+)/([^/]+)/pull/(\d+)", URL).groups()

def inject(found):
    prs = found.get("prs") or []
    if not prs or any(p["mark"]["url"] == URL for p in prs):
        return found
    row = copy.deepcopy(prs[0])
    row.update(repo=f"{OWNER}/{NAME}", ownerIsOrg=OWNER != found.get("viewer"))
    row["mark"].update(number=int(NUMBER), url=URL, headRefName=BRANCH, state="MERGED", isDraft=False)
    row["mark"].pop("headOid", None)
    if row["mark"].get("listing"):
        row["mark"]["listing"].update(title=TITLE, viewerDidAuthor=True, reviewRequested=False)
    found["prs"] = [row] + prs
    return found

async def handle(client):
    searches = set()
    async with websockets.connect(f"ws://127.0.0.1:{UP}{client.request.path}", max_size=None) as up:
        async def down():
            async for m in up:
                try:
                    msg = json.loads(m)
                except Exception:
                    msg = None
                if isinstance(msg, dict) and msg.get("id") in searches and isinstance(msg.get("ok"), dict):
                    searches.discard(msg["id"])
                    m = json.dumps(dict(msg, ok=inject(msg["ok"])))
                await client.send(m)
        task = asyncio.create_task(down())
        try:
            async for m in client:
                try:
                    msg = json.loads(m)
                except Exception:
                    msg = None
                if isinstance(msg, dict) and msg.get("cmd") == "pr_search":
                    searches.add(msg.get("id"))
                await up.send(m)
        finally:
            task.cancel()

async def main():
    async with websockets.serve(handle, "127.0.0.1", LISTEN, max_size=None):
        print("proxy on", LISTEN, "->", UP, flush=True)
        await asyncio.Future()

asyncio.run(main())
