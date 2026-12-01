# Secrets

**An agent asks for a token or password with `wain secret request`, and the value never enters chat** (#69). File delivery only.

- `wain secret request NAME --reason … [--label …] [--url …]` logs `secret_requested` in the calling session and answers at once. The agent is told to end its turn. Its card is open until a `secret_answered` with the same `request_id` closes it.
- The card ([SecretRequest.tsx](../src/components/chat/SecretRequest.tsx)) draws from `buildTranscript`'s `pendingAsks`, so it shows in the chat, a bot chat and the crew column alike. Masked text rather than a password field, autofill attributes off, so no password manager saves or fills it. The URL opens in the system browser, never the session's: the agent can drive that one. A settled chat draws none.
- `answer_secret_request` (serve wire only) takes the value to the session's own server, which writes it to `<home>/secrets/once/NAME-<id>` or, with Save to Vault, `<home>/secrets/saved/NAME`: `0600` files in `0700` dirs, created with the mode, then renamed over. The agent learns the path in a hidden prompt (`send_review`) and reads it inside its own command, so its sandbox and approvals still apply.
- **This keeps a secret out of chat; it does not hide it from the agent**, which runs as the same user and can read the file. The line under the card says no more than that.
- One-time files are swept a day after they are written, at start and hourly. Saved ones stay until Settings → Vault deletes them, and reach a task only through `request` (below). `wain secret path NAME` answers for a name agents may use without asking alone: answering for any saved one let an agent skip the card the user had not waived. `SecretPath` and `ListSecrets` are `this_machine_only`: a path is this machine's.
- The value crosses only links the server's own commands already cross. Every serve listener binds `127.0.0.1`, reached through an SSH forward or the `wss://` Remote access tunnel, so the client-to-server leg is never plain off-host. The bot-to-task leg is guarded on its own (below).

## Saved, and used without asking

- **A name already saved here** puts `saved` on the card, which then offers Use saved NAME in one click above the paste field. The agent gets the saved file's path in the same hidden prompt.
- **Let agents use it without asking** (on the card beside Save to Vault, and per row in Settings → Vault, where it reads Auto) puts the name in `<home>/secrets/always.json`. It implies Save to Vault, since only a kept secret can be handed over later. A later `wain secret request NAME` then posts no card: it logs `secret_answered` with `auto` (drawn as "Used saved NAME without asking") and answers the CLI with the path, so the agent carries on in the same turn. Deleting the secret drops it from the list.

## Offering a saved one

- The card carries `saved_names` (every name saved on the machine that answers) and `closest`: the name asked for where saved, else the one picked for it before (`aliases.json`, names alone), else the nearest by words (`closest_name`: GH reads as GITHUB, and two names must share a word that is not TOKEN, KEY, API and the like). It opens on Use saved CLOSEST, with a ⌄ for any other saved one and Paste a new one beside it; pasting has an arrow back to Use saved.
- The ⌄ opens a dialog on the desktop ([SecretPicker.tsx](../src/components/chat/SecretPicker.tsx)), a bottom sheet on Android and a sheet on the iPhone, never a dropdown, which stops reading at about ten names. Picking a name only makes it the card's Use saved. Past `SECRET_SEARCH_AFTER` (6) saved names it opens with a search, every word matched in the name with `_` read as a space; [secretPicker.ts](../src/lib/secretPicker.ts) and Android's `model/Secrets.kt` say it twice, and an iPhone port takes the same number.
- Using a saved one under another name answers with `from` and records the alias, so the next request for that name offers, or with Auto hands over, the same one. The agent always gets it under the name it asked for. Auto belongs to the saved secret used.
- Prompts and the skill tell agents to run `wain secret ls` and ask by a saved name where one fits. A bot's task on another machine lists its own machine's names there, not the bot's; the card's nearest match covers that.
- The card names who is asking only when it sits in someone else's chat: a bot's chat showing its task's ask gets the task's chip above the title, with the server mark for a task elsewhere. In its own chat the chat is the asker, so there is no chip and Decline sits beside the title. While pasting, a muted line under the card (`lifeLine`) says the value is kept out of chat and logs, and how long it lives, following the switches: deleted in 24 hours, saved on this machine, or for a relayed task 24 hours on its machine. Use saved draws none. Change it with the server's rules, not apart from them. The lines a closed card leaves are "Started a new task"'s size, open on the card's solid key, and use its `PartyChip`.
- Settings → Vault shows one machine at a time, picked at the top, each row with Auto and a ⋯ for Replace and Delete; add and replace open a dialog. [secrets.html](../demo/secrets.html) mounts all of it.

## A bot's tasks use the bot's machine

A task the user started keeps its own machine's secrets. **A task in a bot's tree on another machine uses the bot's machine's** (`bot_root`: it, or a task above it on that machine, is `remote_reports::owed`), so one bot holds one vault for every machine it runs work on.

- The task still runs `wain secret request`. Its server posts no card: it logs `secret_requested` with `bot`, drawn in the task's chat as "Asked <bot> for NAME", and keeps it in `pending.json`, left out of `live_state` and the asking flags.
- **Only where the bot's server collects asks.** A collector says so with `secrets: true` on `parent_reports`, which the task's server records per task (`collects_secrets` in `parent-reports.json`). A bot's server from before secrets never says it, so its tasks keep a card in their own chat rather than one nobody would draw; so does a task asking before its first collect.
- The bot's server collects those asks with the task's reports (`parent_reports` answers `secrets`, names and reasons only) and checks its own vault. A name agents may use without asking goes straight back; anything else draws the card in the bot's chat, carrying `task` (title, machine, and the task's request id). A relayed name and link are held to `request`'s own rules, since they come from the other machine; a bad one is declined back.
- The answer goes back with `secret_deliver` over `machines::call_private`, which refuses a plain `ws://` address off the host, checked on each address the call uses: SSH forwards and `wss://` only. The task's server writes the usual one-time `0600` file and tells the task its path. Save to Vault and the switch keep the value on the bot's machine, never the task's.
- `secret_deliver` answers whether it delivered: false for an ask no longer open there, replaced or with its task settled. The card then says nothing was sent, rather than logging "Sent", and after each collect `close_vanished` closes, with no row, every card for that machine whose ask it no longer reports. An ask just delivered is remembered (`SENT`) until the task stops reporting it, so a collect read before the delivery never cards it again.
- Each delivery is a line in the bot's chat, "Sent GH_TOKEN to <task>", never the value. Like every secret line, it sits outside the folded tool-call group (`turn.cards`).
- One switch covers both: a name agents may use without asking on the bot's machine reaches that bot's tasks on any machine with no card. An auto delivery that fails draws the card instead, so the task never waits on a card nobody sees.

## Why logged, unlike a permission card

A permission card is answered to the child that asked, so it dies with the child and is never persisted. A secret's answer goes to a file and a fresh prompt, so the card outlives the turn, the child and a restart. `pending.json` beside the files holds every open card's event (never a value): `answer_secret_request` checks it, `live_state` carries it as `secrets`, and the stall judge counts it as asking. A client keeps those ids in `secretAsks`, apart from `asksBySession`, since a turn ending or a task set draining strands permission asks and must not strand these. Settle and delete drop a session's cards.

Asking again for a name whose card is still open in that session closes the old one as `replaced`, which draws no row.

## Taking a card back

**`wain secret cancel NAME` closes the calling session's open card for NAME as `withdrawn`** (#124), so an agent that found another way in never leaves a card for the user to decline. By name, since asking again replaces a card and a name has at most one open per chat. It logs `secret_answered` with `withdrawn` and drops the card from `pending.json`, so every client closes it the way it closes any answered card, and nothing is sent to the agent. `withdrawn` draws no row, like `replaced`: the agent says why in its own reply. The desktop and the phones draw only `saved`, `declined` and `used`, so none needed a change to draw nothing. A session finds only its own cards, never another session's, and never a card relayed into a bot's chat from a task: that one is the task's to take back. None open answers `withdrawn: false`, which the CLI says in words and exits 0, since the card is gone either way.

A bot's task on another machine takes back its ask the same way, on its own server. The bot's server needs nothing new: the ask is gone from the task's next collect answer (every 10s), so `close_vanished` closes the relayed card with no row, as it does for a replaced ask or a settled task. An answer the reader sends in between finds no ask there (`secret_deliver` answers false), and the card says nothing was sent until that collect closes it.

## Masking is a safety net

`secrets::mask` blanks any value saved here (6 characters or more) out of events at three places: in `ingest_event` (so a push notification built from the event is masked too), in `Sink::emit` for every `agent_event` (which covers the cards each harness emits itself), and in `append_session_event` before the log. `parse_failures.jsonl` lines are masked the same way. It matches the raw and the JSON-escaped form. A value split across deltas, encoded or reformatted gets through, and the model has already seen whatever a command printed. Nothing relies on it.

## Phones

**Android draws the card and Settings › Vault** ([SecretCard.kt](../../android/app/src/main/java/com/wainhq/wain/ui/SecretCard.kt), [SecretsSettings.kt](../../android/app/src/main/java/com/wainhq/wain/ui/SecretsSettings.kt)). The card sits in `Store.asks` beside permission cards but survives `strand`, since a turn ending must not drop it; `live_state`'s `secrets` refills it. Its lines sit outside the folds. The phone hides Wain's own kickoff prompt as the desktop does, queued or not, or the answer's hidden prompt drew as a bubble carrying the file's path. A value lives in plain `remember`, never saved state, and is cleared once sent.

**The iPhone draws them too** (#90, [SecretCard.swift](../../ios/Wain/SecretCard.swift), [PLAN.md](../../ios/PLAN.md)). Its cards sit in `Store.secretAsks`, apart from `asks`, since Wain Island shares that store and has no card for them; `cards(_:)` is both together, which the list, Home and a chat draw. A closed card's line leads the turn its answer opens, or else closes the turn that asked, outside the folds. The picker sheet takes the same `secretSearchAfter` and `matchSecrets`. A value lives in view state and is cleared once sent.

## Not yet

Password-manager references.
