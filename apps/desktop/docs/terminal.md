# The built-in terminal

Every session can open terminals: real shells on the session's machine, in its folder, shared between the reader's devices and the session's agent (#270). The core lives in [terminal/](../src-tauri/src/terminal/); the desktop screens are a client of it, and so are the phones next (#271) and Wain Cloud's agent sign-in (#257).

## Where a terminal lives

**The server holds every terminal, never a window.** Closing a tab, quitting Wain or losing the connection leaves the shell running; a client that attaches later is replayed its scrollback, then streamed what follows. Several clients can watch one terminal at once. Ending the terminal or its session stops it.

- **A pty per terminal** (`portable-pty`, ConPTY on Windows) running the reader's login shell (`getpwuid`, PowerShell on Windows; no picker, #270 decision 6) in the session's `cwd`, with the agent's own environment: `WAIN_SESSION_ID` and `WAIN_ENDPOINT`, so `wain` typed there is the session.
- **Output is kept twice**: a 2 MB ring in memory, and `<home>/terminals/<id>.log` on disk, rewritten down to the ring once it doubles. `<id>.json` holds the rest (name, number, marks, last command, size). Owner-only, since output holds anything a command printed.
- **A restart marks terminal tabs ended** (`EndReason::Restart`). Their saved output stays read-only until the tab is closed. On macOS and Linux, the host can still find jobs in a recorded terminal's process session after the shell has gone. Settle and delete clean them up before dropping the terminal tab.
- **A private terminal is the reader's alone** (`open_private`, `TerminalInfo.private`): one program and no shell, opened by the server for Wain Cloud's agent sign-in (#257, [cloud.md](cloud.md)). Its output lives in the ring and nowhere else — no `.log`, no `.json`, gone with a restart — and the agent's paths (`shared`: `wain terminal ls`, `find`, Run's fallback, a stopped turn) never see it. The reader's tab, typing and size work as on any other; the server reads Claude Code's output only up to its sign-in link.

## The wire

Terminal commands run **in the connection's own loop** (`terminal::COMMANDS`), like the headless browser's: keys reach the shell in the order typed, and an attach registers before the output after it.

- `terminal_attach` answers the whole ring as `items` (output and marks, in order) and subscribes the connection. The reply goes **through the connection's `Outbox`**, queued under the terminal's lock before its pending entry, so the writer sends it ahead of any output after the snapshot. Through the writer's own channel, output pulled meanwhile could overtake it.
- **Output is pulled, never broadcast.** Each connection has an `Outbox`: per terminal, the offset and mark it has been sent up to. New output only marks it pending and wakes the writer, which reads the ring from there (`take`). A slow client lets its range grow rather than queueing copies; one left behind the ring gets `terminal_reset` and attaches again. Frames are at most 64 KB and cut on a character's edge — a split character waits for its last byte.
- Everything else a client draws rides `terminal_changed` (a whole `TerminalInfo`) to every client, and `terminal_removed` once a terminal closes for good. `live_state` carries `terminals`, so a client connecting later starts right.
- **The size follows one device**: the last connection that opened the terminal on screen (`show`), claimed it (`claim`) or typed in it — `driver` names it.

Lock order is the terminal's `inner`, then an outbox's `pending`. `take` settles `pending` while holding `inner`, so output landing between its drain and its read is neither lost nor sent twice.

## What the shell says

**Shell integration** — OSC 133 `A`/`B`/`C`/`D;code` and 633 `E;cmdline`, the sequences VS Code prints — tells the core where the prompt ends, what command runs and how it exited. The scripts sit in [terminal/shell/](../src-tauri/src/terminal/shell/) and are written to `<home>/terminals/shell/` on every open:

- zsh: our `ZDOTDIR` whose `.zshenv`, `.zprofile` and `.zshrc` source the reader's own (from `WAIN_USER_ZDOTDIR`), then hand `ZDOTDIR` back for good. The status hook is **first** in `precmd_functions`, so no theme has touched `$?`; the `B` mark goes on **last**, since themes rebuild `PS1` in their own hook.
- bash: `--init-file`, which reads what a login shell reads, then `PROMPT_COMMAND` and a `DEBUG` trap armed last thing before the prompt, so the reader's own `PROMPT_COMMAND` never reads as a command. Works on macOS's bash 3.2.
- fish: `-C` with its `fish_preexec`/`fish_postexec`/`fish_prompt` events. PowerShell: a wrapped `prompt` and PSReadLine's Enter.

A shell with none (cmd.exe, a plain `sh`) still runs; its commands are told off the pty's foreground process group, and a Windows one reports none.

**Never trust the integration for safety.** It is what the user's shell config makes of it. A password prompt is read off the pty itself: echo off with line editing on, while something other than the shell holds the foreground (the shell's own line editor turns echo off too).

## The agent's side

`wain terminal ls|new|read|run|type|key|wait|stop|end|rename` (protocol v41), in `wain --help`, the skill and every harness's prompt.

- **You first** (decision 1). The agent types only when the reader's line is empty and they have paused 2.5 s: at a prompt the screen is read from where `B` left the cursor (a right prompt past a two-space gap is not typing); elsewhere their keystrokes since Enter count. It waits up to 60 s, saying so in the strip, then is told to try later. A new shell's first prompt is waited for too (`STARTUP`, 3 s, since a shell without integration never says): typed ahead, the command's echo stays above the prompt on an emulator that starts each prompt on a fresh line, as the iPhone's SwiftTerm does.
- **Never a password.** `type`, `key` and `run` refuse while a password is asked, judged again after the you-first wait and before every write, since an earlier line can start a prompt. `run` takes one line for the same reason. A password asked by the agent's command raises a "Needs you" alert and puts the session among the asking ones.
- **Plan mode reads only** (decision 7), refused by the server: no `run`, `type`, `key`, `stop` or `end`.
- **Interrupts and ends are the agent's own.** Ctrl-C or Ctrl-D into the reader's command or terminal, and stopping or ending theirs, need `--user-asked`.
- **The permission flow is the harness's.** Claude Code's allow list names every `wain` verb but `terminal run`, `type` and `key`, which go through the session's stance like any Bash call. The CLI refuses `--machine` on `terminal`, since `Bash(wain --machine:*)` is allowed.
- A command the agent runs logs `terminal_command` in the chat, and `terminal_command_ended` when the shell says it ended. One nothing waited on is reported to the agent as a hidden prompt 8 s after it ends, unless the agent read the terminal meanwhile.
- **Background or shown is the terminal's classification** (`TerminalInfo.background`, #425): an agent's opens are background routine work unless `--visible` on `new`/`run` says the user explicitly asked for that work to watch or use. The reader promotes one by opening it on screen, typing in it or renaming it; a password it is waiting on stays reachable through the usual Needs you card. Clients still draw a background terminal today — hiding it is a design change that has not landed — but the sweep below and the field itself are the plumbing it needs.
- **Idle agent background terminals close** (`sweep_idle` in the poll, #425): at the prompt, nothing submitted, pending, running or waited on, no reader attached or line half-typed, the agent's last command finished by the agent at least 30 s ago and read up to where it ended (a shell opened and never used closes on the same clock from its open, unless it was given a name for work not started yet; the agent touching it within the grace holds it open either way). The sweep then walks the shell's process tree off the lock and closes only when nothing lives under it, so a backgrounded server or watcher keeps its terminal and no process dies because a reply finished. Closing claims `ending` under the lock first, which `write_seqs` and reader input refuse from there on. A user-opened, shown, kept or private terminal is never a candidate, and the chat keeps its command and exit rows either way.
- **Stop** is Ctrl-C, then on a second Stop a kill of what the command was made of; whatever of it outlives the command is killed once the command ends, so a stopped dev server frees its port. Every kill, End's included, is a SIGTERM (SIGHUP to the shell) and 5 s before SIGKILL, wind_down's grace, since a `claude` run there and cut off mid-refresh signs the machine out (#161). **Stopping the turn stops only a command the turn is waiting on** (decision 3), never one the agent left running.
- Reads are plain text: colours dropped, progress bars settled, Vault values shown as `[secret NAME]`, token shapes as `[secret github]` and the like (decision 5).

## The desktop screens

xterm.js draws each terminal ([terminalScreen.ts](../src/lib/terminalScreen.ts)); [terminals.ts](../src/lib/terminals.ts) holds every server's `TerminalInfo` and [terminalUi.ts](../src/lib/terminalUi.ts) what is this window's own: settings, tab or drawer, the drawer's height, unread.

- **A screen outlives its tab.** Screens live in a module map, never in React: a tab hidden, a pane split or the drawer collapsed re-parents `screen.el` and keeps scrollback, selection and the stream. Close, Keep running and End dispose it, which detaches.
- **The attach reply and the output race.** `terminal_attach`'s reply and `terminal_output` reach the webview by different channels, so a screen holds frames while an attach is out, replays the reply's items, then the held frames, and drops output whose `end` it already has and marks by `seq`. A gap or an overlap clears the screen and attaches again. `live_state` re-attaches every open screen on that server, since subscriptions die with the connection.
- **Id-only calls name their server.** `terminal_attach`, `_input`, `_stop` and the rest carry no session id, so each passes the `server` its `Term` was read from, or a remote terminal's keys go to This Mac.
- **Marks are drawn, never written.** The agent's ✳, "Stopped by …" and a long command's exit note sit on an overlay in the left padding, placed by xterm markers. Writing them into the terminal would move the shell's cursor out from under it.
- **`` ⌃` `` is literal Control on a Mac too** (`Chord.ctrl` in [shortcuts.ts](../src/lib/shortcuts.ts)), since `` ⌘` `` cycles windows. xterm stops the keys it takes, so the screen's `attachCustomKeyEventHandler` hands `` ⌃` ``, every `⌘` chord and, off a Mac, `Ctrl+Shift+C/V` back to the app; everything else is the shell's.
- **Tab or drawer is per terminal, in memory**: a terminal first seen takes Settings' answer and keeps it until moved. The drawer is open or collapsed per session, one height for the app.
- **Needs you is the server's alert** (`AlertKind::Asks`), so the card in the window, the banner and the island come for free; the app adds the yellow tab icon and the card in the chat ([TerminalNeedsYou](../src/components/chat/TerminalNeedsYou.tsx)).
- **Hide secrets covers what is drawn** ([terminalSecrets.ts](../src/lib/terminalSecrets.ts)), visible rows only; the agent's reads are masked on the server.
- **Counts** (`track_terminal`, [analytics.md](analytics.md)): the reader's opens, reconnects and Keep running from the app; the agent's opens, commands, waits and every Stop from the server.

## Phones

The iPhone and Android apps are clients of the same wire (#271): [TerminalScreen.swift](../../ios/Wain/TerminalScreen.swift) on SwiftTerm, [Terminal.kt](../../android/app/src/main/java/com/wainhq/wain/ui/Terminal.kt) on ConnectBot's termlib (libvterm). The welcome's `terminals: 1` is what shows their terminal button; an older server has none.

- **Every attach is `show: true`, and every size sent is the phone's own**, at its own text size, so typing there hands the terminal that size (decision 2). While another device drives, the phone fits the driver's size by text size, never larger than the reader's own: iOS picks the font, termlib's `forcedSize` does on Android, which also draws termlib's own green frame around it (0.4.0 has no switch).
- **An emulator answers what a program asks** (device kind, cursor place, a colour), and a phone's answer would be typed into the shell and take the size. So only the driver's goes, and never one to a question in a replayed scrollback. iOS knows an answer by its arriving inside `feed`; termlib posts answers to the main looper, so Android tells them by shape (`isTerminalReply`) and holds a replay open until its answers have drained.
- **Opening a session opens its needs-you terminal once**, so a password the agent's command asks for needs no new push.
- **The marks** (agent, stopped, a failed exit) draw in a gutter on iOS. Android has none, and termlib 0.4.0 is why: placing a mark needs the cursor's line in the scrollback when the mark lands, the view's scroll offset and the cell height it fitted, and all three are `internal` (`TerminalSnapshot`, the composable's own `TerminalScreenState`, and a `ScrollController` handed only to an internal test overload). It parses OSC 133 itself and draws nothing for it. A mark is never the only sign (board 25): the bars and TalkBack say what the agent ran.
- **Add to chat** (board 20) quotes a selection into the task's draft in `terminalQuote`'s shape and goes back to the chat. iOS adds it to SwiftTerm's menu through `buildMenu(with:)`, Paste stepping aside over a selection; termlib draws its own Copy and More buttons with no slot for another, so Android puts it in a contextual bar in the top bar's place, and takes the text through `copySelection()` with Compose's clipboard held, leaving the reader's untouched.
- **Read as text** is a VoiceOver action on iOS, and a top-bar button on Android shown while TalkBack is on, since TalkBack's focus sits on termlib's own nodes. Android takes the text through termlib's Select all, the same way.
- **Android's open terminal lives in the store** (`TerminalState.shown`), and `App` draws it over the whole window: a turned phone recreates the activity and composes the chat beside the tabs, where the chat's own saved state would not follow, and the terminal gets the full width.
- **Past the largest standard text size the key row is two rows of five** (board 25), keys at least 44 pt or 48 dp tall; the iPhone's bars stack their buttons under the words there.
- **Text size, cursor and the extra-key row are per phone** (Settings → Terminal), never synced. The row's order follows Paper's board 18; Shift+Tab is in Settings only (decision 4).

