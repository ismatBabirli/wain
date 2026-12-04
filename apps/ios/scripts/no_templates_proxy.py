#!/usr/bin/env python3
"""Stands in front of a scratch wain-serve as a machine from before bot
templates (#202): it forwards everything and drops `botTemplates` from the
welcome, so New bot's sheet says the machine needs an update. It drops
`identity` too, so the phone never folds it into the server behind it.

    WAIN_HOME=<home> wain-serve --port <p> &
    pip install websockets, then
    no_templates_proxy.py <listen port> <p>

Connect a phone to ws://127.0.0.1:<listen port> with the server's token.
`BotTemplateTests.testOldMachine` in WainUITests drives it on a simulator,
with TEST_RUNNER_WAIN_OLD_URL and _OLD_TOKEN set.
"""
import asyncio, json, sys

import websockets

LISTEN, UP = map(int, sys.argv[1:3])


async def handle(client):
    async with websockets.connect(f"ws://127.0.0.1:{UP}{client.request.path}", max_size=None) as up:
        async def down():
            async for m in up:
                if isinstance(m, str) and '"botTemplates"' in m:
                    msg = json.loads(m)
                    if isinstance(msg, dict):
                        msg.pop("botTemplates", None)
                        msg.pop("identity", None)
                        m = json.dumps(msg)
                await client.send(m)
        task = asyncio.create_task(down())
        try:
            async for m in client:
                await up.send(m)
        finally:
            task.cancel()


async def main():
    async with websockets.serve(handle, "127.0.0.1", LISTEN, max_size=None):
        print("proxy on", LISTEN, "->", UP, flush=True)
        await asyncio.Future()

asyncio.run(main())
