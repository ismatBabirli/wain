---
name: wain
description: Create, list and message Wain sessions, drive this session's browser and use its terminals, from the command line. Use when the user asks to work on several things at once — a batch of issues, tickets, or tasks — and each deserves its own agent, its own branch, and its own place in the sidebar; for checking on sessions you started and messaging between them; and whenever a page needs looking at or acting on — a dev server, a deployed site, docs — through `wain browser`, never a headless browser or a browser MCP.
---

# Wain sessions

Wain runs coding agents in parallel, one chat per piece of work. The `wain` CLI
creates those sessions from outside the app, so an agent in one session can fan
work out into several.

Every session created this way appears in the user's sidebar immediately. They
can open it, read the transcript, interrupt it, or delete it like any other.

## When to reach for this

The user has **several separate pieces of work** and wants them going at once —
"work through these 3 Linear issues", "fix all four of these bugs", "start a
session for each of these tickets".

Do **not** use it to break one task into steps. Sessions are for work that is
genuinely independent: separate branches, separate PRs. Steps of one job belong
in one session, and subagents already handle parallelism inside a turn.

The other reason is **a web page**: checking the dev server you just changed,
reading a docs site, filling a form, taking a screenshot. `wain browser` is the
browser this session already has open in the app — see *Driving the browser*.

## Creating a session

```bash
wain session new "Fix the login redirect loop described in ENG-412"
```

Prints the new session's id. It returns immediately — the session starts working
on its own, and nothing waits for it.

Write the prompt as if briefing a colleague who has not read this conversation.
The new session starts empty: it inherits no context, no files you have read, and
no decisions made here. Include the issue text, the reproduction, the constraints
— everything it needs.

Options:

| flag | meaning |
|---|---|
| `--project <path>` | Repo to run in. Defaults to the current session's, or the repo you are in. With `--no-worktree`, any folder. |
| `--no-worktree` | Run in the `--project` folder as it is, with no worktree or branch — see *Work outside a worktree*. |
| `--model <alias>` | `opus`, `sonnet`, `fable`, `haiku` on Claude Code; a `provider/model` id on pi. Defaults to the current session's model — see *Model and effort*. |
| `--effort <level>` | `low`, `medium`, `high`, `xhigh`, `max`, `ultra`. Defaults to the current session's — see *Model and effort*. |
| `--harness <name>` | `claude_code`, `codex`, `pi`, `fx` or `grok`. Defaults to the current session's. |
| `--base <session\|ref>` | Start the worktree on existing work instead of `origin/<default>`. |
| `--title <title>` | The session's title. Without it one is generated from the prompt; pass one when you already know the right name, like the issue's title. |
| `--issue <ID>` | The issue this work is against, like `DRA-53`. Repeat for several. |
| `--fast` | Run at the agent's faster tier, which spends more usage. Inherits this session's when the harness is the same — see *Fast mode*. |
| `--permission-mode <mode>` | `auto`, `manual` (ask every time), `plan` or `bypassPermissions`. Defaults to the current session's; a bot's tasks start on `auto`. Never looser than your own stance: a looser ask is lowered, and the output says so. Pass it only when the user asked for a stance. |
| `--hidden` | Keep the session out of the sidebar — see *Hidden sessions*. |

### Fast mode

Claude Code, Codex, fx and Grok each have a faster tier, and each charges for it —
Codex's own words for it are "2x speed, increased usage". pi has none, and the
flag is ignored there.

**Pass `--fast` when the user asked for speed, and not otherwise.** Inheriting
covers the ordinary case on its own: a session already on it spawns children on
it, within the same harness. What earns a question is the same one raised effort
earns — fanning out multiplies the cost by however many sessions you are about
to start, so if this session is on fast mode and the user has asked for several,
ask once whether they all want it.

It is not available on every model. Claude Code offers it on Opus alone, and the
others answer per model; a session started with `--fast` on a model without one
simply runs at ordinary speed, with nothing said about it.

### Model and effort

A new session inherits this one's harness, model and effort. Pass whatever the
user named. Where they named nothing, two cases are worth a question rather than
an inherited answer:

- **This session is on Fable.** Ask which model and which effort. Fable is a
  pick somebody made for this chat. It is not one to hand to a session nobody
  will be sitting in front of.
- **This session is above its harness's default effort.** Ask which effort.
  On Claude Code the default is High, so `xhigh` and `max` ask. On Codex it is
  Medium, so `high` and above ask. One session at a raised level is a cost the
  user chose once, and fanning it out multiplies it by however many sessions
  you are about to start.

Everything else inherits with no question: any model but Fable, at the default
effort or below. On Codex the model never raises one either — Sol performs and
costs like Opus, so the choice between Codex's models is not worth a turn.

Ask **once for the whole batch**, not once per session, and start them all on
the answer.

Changing harness carries nothing across, because the ladders are not one scale.
A Codex session spawned from a Claude one takes Codex's own default, and the
reverse likewise: Claude Code is Opus 5.5 on High, Codex is Sol on Medium. Pass
`--model` and `--effort` there only when the user named them.

### Switching a running session's model

```bash
wain session model <id> fable                 # switch model; keeps its effort where fable has it
wain session model <id> opus --effort high    # model and effort
wain session model <id> --effort low          # effort alone
wain session model <id>                       # print what it runs on
wain session model <id> qwen4-max --harness opencode   # name the agent too
```

The composer's model picker, from here. The pick lands from the session's next
turn — the next message it gets, from you or the user, one already waiting
included — and a running turn is not stopped. An effort the model lacks is
refused with the levels it has. A model the session's own agent does not list,
but exactly one other installed agent does, moves the task to that agent, like
`gpt-6-luna` on a Claude Code session: it keeps its worktree, branch and
transcript, the new agent is handed the conversation so far, and it is refused
while a turn runs. Where several agents list the model, nothing changes and the
error names them: run it again with `--harness <agent>`. Where none does, or
the agent you named does not, nothing changes either. A bare name finds a
provider's model (`qwen4-max` is OpenCode's `opencode-go/qwen4-max`); where
two providers serve it, name it in full. A session on another machine is found by its id. Switch a session only
where the user asked, or one you started yourself, and ask before raising one
to Fable or above its harness's default effort, for the reasons above.

**pi names no default at all**, and that is deliberate rather than a gap: it is
multi-provider, so which models exist depends on which providers the user has
logged into, and any name this skill picked might be one they have no key for.
A pi session started with no `--model` runs whatever pi's own settings say,
which is the choice they already made. Pass one only when the user named it,
and pass it whole — `xai/grok-4.6`, not `grok-4.6`, since two providers can
serve the same model name.

**pi runs without a permission gate.** It has no approval system, and Wain's
own is not built for it yet, so a pi session does what the model asks. Say so
when you start one for work that writes.

### Tagging a session with its issue

```bash
wain session new --issue DRA-53 "Add the issue panel described in DRA-53"
wain issue link DRA-53 --title "Add the issue panel" --url https://linear.app/acme/issue/DRA-53
wain issue link DRA-53 DRA-54
wain issue unlink DRA-54

wain issue link DRA-53 --session <session-id> --title "Add the issue panel"

wain issue link owner/repo#12 --title "Paste images into the composer" --url https://github.com/owner/repo/issues/12
```

A GitHub issue is named `owner/repo#12`, GitHub's own cross-repo spelling, and
**never a bare `#12`** — a number alone means nothing without a repository, so
it is refused rather than guessed at. That shape is also what tells the trackers
apart, since nothing here asks one which issue this is.

`link` and `unlink` tag **your own session** when you do not name one, so you
never have to write `$WAIN_SESSION_ID` — and you must not, because Claude Code
refuses a command naming an environment variable inside a worktree, which is
where every session `wain session new` creates runs. Pass `--session` to tag
one you spawned.

A tagged session shows an **Issue** tab in the user's panel, and its prompt gains
one line per issue: the identifier and the title, nothing else.

`wain issue link` **writes down what you give it and asks the tracker nothing.**
So pass `--title` and `--url` — you have just read the issue and they cost you
nothing, where without them the tag is a bare `#DRA-53` that links nowhere. They
describe one issue, so name one issue when you use them.

That line is deliberately thin. **Read the issue yourself** through the tracker's
own MCP server — `linear-server` for Linear — which is where the description,
the comments, the links and the current status live. For GitHub the `gh` CLI is
the same answer: `gh issue view owner/repo#12`. The line in the prompt is an
address, not a briefing.

If that MCP server is not connected, say so rather than guessing: you have the
title and the identifier and nothing behind them. `claude mcp list` says which
servers are reachable.

`--issue`, and a `#DRA-53` written into a prompt, are the other half and they
*do* need the user to have connected a tracker in Wain — that is where the title
is looked up. If they have not, the tag stays plain text, the session still runs,
and nothing fails. Report it rather than working around it.

You can also write `#DRA-53` straight into a prompt — `wain session new`, `wain session send`, or
the user's own composer. Wain resolves the tag and links it exactly as `--issue`
does.

### Each session gets its own worktree

Every session runs in its own git worktree on its own branch. It is what makes
running them at once safe — without it, three agents write to one checkout and
overwrite each other.

By default the worktree branches from `origin/<default>`, **not** from the branch
you are on. So a session created plainly cannot see unpushed work — yours or
another session's.

### Work outside a worktree

```bash
wain session new --no-worktree --project '~' "Set up Docker on this machine and report the version"
wain session new --no-worktree --project ~/code/app "Find out why the dev server here fails to start"
```

`--no-worktree` runs the session in the `--project` folder as it is: a repo's
own checkout, or a folder that is no repo at all. It is for work that changes no
repo's files — setting up a machine, infra, research. **Never for editing a
repo**: the session shares that checkout with the user and every other session
in it. It takes no `--base`.

`'~'` is the home folder of the machine that runs it. Quoted, so with
`--machine` the shell leaves it for that machine to expand; unquoted, it is this
one's. With `--machine`, `--project` is otherwise a folder on that machine, or a
repo it has a checkout of.

### Basing a session on existing work

```bash
wain session new --base <session-id> "Review the work on this branch and report what you find"
wain session new --base feature/login "Write tests for the login flow on this branch"
```

`--base` takes a **session id** — the same id `wain session ls` prints and
`wain session send` takes — or a branch, tag or commit. Naming a session is the usual case: you have
its id already, and you do not have to know how Wain names its branches.

**A branch name is worked on by that name**, the same way the app's new-task
branch picker does it, so the new session's commits land on that branch:

- The default branch (`main`) starts from `origin/main`, as with no `--base`.
- A branch only on the remote is fetched, and a local branch tracking it made.
- A branch only here is used as it is.
- A branch in both places is fetched first. Behind its remote, it is moved up;
  holding commits the remote lacks, it is used as it is, so none are lost.
- A branch already checked out in another tree — the main checkout or another
  session — gets a tree detached at its tip, and the agent is told to push
  with `git push <remote> HEAD:refs/heads/<branch>`.

This is what makes review possible. Spawn a session with a different model or a
different harness, point it at yours with `--base`, and it gets its own checkout
of the same commits — so it collides with nobody while it reads.

A session spawned to review this one's work must be told to send its findings
back to this session — the user asked *you* for the review, so that is where it
has to land. No other kind of session reports back unless the user says so.

Three things to know:

- **Committed work only.** The new worktree starts at a commit. Anything the
  other session has changed but not committed is *not* there. If you are asking
  for a review of work in progress, commit it first — or say plainly in your
  prompt what is missing, or the reviewer will report on a tree that lacks the
  very change the user is looking at.
- **A session's work gets a new branch, not a shared one.** Named by session
  id, a tag or a commit, the session gets its own `worktree-<name>` branch
  starting there. It never checks out that session's branch, so it cannot
  commit onto its work or move it.
- **Not a shared checkout.** `--base` never runs two sessions in one
  directory. Two agents writing to one checkout overwrite
  each other, and the changes panel cannot tell them apart.

The line `wain session new` prints says what it resolved: `Started "…" in worktree
calm-owl, based on worktree-brisk-jade`, or `on branch feature/login` for a branch. Worth reading back when you passed a
session id, since the branch that id resolved to is something only the app knew.

### Hidden sessions

```bash
wain session new --hidden --base <session-id> "Review the work on this branch and send your findings back to <session-id>"
```

`--hidden` keeps the session out of the sidebar; it shows only in the crew
beside this session.

**Hide review sessions by default.** A review session checks work already done
— a code or PR review, a second opinion on a diff — and sends its findings back
to you rather than making changes of its own. Follow the user where they have
said otherwise, in this conversation, `CLAUDE.md`, `AGENTS.md` or memory. Where
nothing says, pass `--hidden` and tell the user in one line that the reviewer is
in the crew beside this session, and that they can have you record a preference
in `CLAUDE.md`, `AGENTS.md` or memory. Every other session stays in the sidebar
unless the user asks.

## Listing sessions

```bash
wain session ls              # this project, human-readable
wain session ls --json       # machine-readable
wain session ls --all        # every project
```

Each row carries the session id, title, status (`idle`, `in_progress`,
`completed`), and branch. A session created by another one also says which —
`spawned by <id>` in the table, `parentSessionId` in the JSON. This is how you
check on sessions you started — nothing reports back on its own, so poll
`wain session ls` if you need to know when one finishes.

## Messaging a session

```bash
wain session send <session-id> "Code review is done. Two findings, both fixed."
```

Works in both directions and between any two sessions:

- A session you created can report a summary back to the one that created it.
- You can hand a session you created extra context after it has started.

The message arrives as an ordinary prompt and **starts a turn** in the receiving
session, so it wakes an idle agent up. If that session is mid-turn the message is
queued and picked up at the next boundary — that is reported, and is not a
failure.

The receiving agent is told which session the message came from, and is given its
id — so it can answer with `wain session send <that-id>` without looking anything up.
Write it as a message to a colleague, not as a note to yourself.

Send when there is something the other session genuinely needs. A message costs
it a whole turn, so "done" on its own is rarely worth one.

A prompt can name a session as `&Title (id)`, picked from the composer's `&`
menu. The id in the parentheses is the address — use it as written rather than
looking the session up again.

## Managing a session

```bash
wain session rename <id> "Add retry to the upload client"
wain session model <id> sonnet              # its next turn runs on sonnet; see "Model and effort"
wain session stop <id>                      # stop the running turn, like its Stop button
wain session settle <id>                    # it stops and leaves the active list; worktree kept
wain session settle <id> --delete-worktree  # and the worktree and branch go too
wain session unsettle <id>
wain session set-aside <id>                 # sink it in the sidebar: started, not wanted now
wain session unset-aside <id>
wain session detach <id>                    # out of its parent: a top-level row of its own
wain session attach <id> --bot <name>       # hand it to a bot: the bot's task from now on
```

These are the user's sidebar buttons, so act on sessions the user named, or
ones you started yourself. A rename sticks: no generated title replaces it.
Wait for a running turn to finish or stop it before settling. A session
cannot settle itself or any of its ancestors.

`detach` is the sidebar's Detach from parent. The session stops nesting under
the one that started it, a hidden one shows in the sidebar, and it no longer
reports back. Use it when the user wants to work with a task directly.

`attach` is the sidebar's Attach to bot, detach's reverse: the task leaves the
sidebar for the bot's Tasks, the bot gets a note saying where it stands, and
its reports go to the bot after every turn. The bot must have a chat already.
It may be on another machine than the task: run it there, or pass that
machine's `--machine`, and its machine must reach the task's (`wain machine add`).

**`--delete-worktree` deletes whatever the worktree holds**, uncommitted and
unpushed work included, and nothing asks. Before passing it, check the tree
yourself — `git -C <cwd> status --short` and `git -C <cwd> log @{u}..` or
against `origin/<default>` — and ask the user, naming what would be lost. A
session started with `--no-worktree` has none, and refuses the flag.

## Handing a pull request to the user

```bash
wain session merge-card <task-id>   # a card in your chat for that task's open PR
```

Wain posts this card in your chat on its own once GitHub says a task you started
has a pull request ready to merge, on this machine or another. So don't post one
yourself; run the command only when the user asks for a card. It lands in your own chat with the task's
title, its live status, a Merge button (Fix conflicts when the branch
conflicts) and the PR number, which opens the PR. It is refused when the task's branch has no open pull request, and while
the task is still mid-turn.

## Showing the user GitHub issues

```bash
wain session issue-card owner/repo 12              # one issue
wain session issue-card owner/repo 12 15 18
```

Whenever you show the user GitHub issues, one or several, post them as a card
instead of writing them out. It lands in your own chat: each issue's number,
purple once closed, its title and its labels, in the order given, 20 at
most. The user opens an issue in Wain from the card, or presses Work on it,
which reaches you as a message of its own naming the issue: start on it then.
Don't restate the card in your reply; say only what it can't, such as why
these issues.

```bash
wain session need <task-id> "Pick: keep the button or drop it"   # no text clears it
```

When a task you started is waiting on the user and you cannot answer it
yourself, write what it needs in one short line. The user sees it on the task's
row in the "Waiting on you" card at the foot of your chat, and it clears as soon
as the task moves.

```bash
wain session react 👀   # or ✅ 🎉 👍 👎 ❤️ 😂 😢; also seen, done, celebrate, like, dislike, love, laugh, sad
```

A bot only. Puts the emoji on the user's newest message in your chat, in place
of a reply: 👍 got it (an ok or go-ahead), 👀 looking into it (investigating or
checking), ✅ done, 🎉 celebrate, ❤️ thanks, 😂 funny, 😢 sorry to hear. Never
react to starting or messaging a task: the chat already shows that row. A new one on the same message replaces the old. End
your turn without writing anything after it.

## Asking the user for a secret

```bash
wain secret ls                    # names saved on this machine, and which agents use without asking
wain secret request GITHUB_TOKEN --reason "Sign gh in" --url https://github.com/settings/tokens
wain secret request R2_ACCOUNT_ID R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY --label "Cloudflare R2" --reason "Upload builds"
wain secret cancel GITHUB_TOKEN   # take that card back: you no longer need it
```

Whenever you need a token, API key or password, ask this way. Run `wain secret
ls` first and ask by a saved name where one fits, so the user hands it over in
one click; the card offers the nearest saved one either way. Keep the reason to
a few words: the card shows who is asking. Never ask for one in chat,
never invent one. The request puts a masked card in your chat with your reason and
link and returns at once: end your turn and say you're waiting. The user pastes
the value there, or declines. Either way the answer reaches you as a message of
its own. A value lives in a file only this user can read, on the machine this
session runs on, and the message names it: use it inside the command that needs
it, like `gh auth login --with-token < <file>` or `NAME="$(cat <file>)"
<command>`. Never print, echo or log the value, and never copy it into another
file, a commit or a message.

A secret is one-time unless the user turns on Save to Vault: its file is
deleted after 24 hours. A saved one stays on that machine, but you still ask for
it with `wain secret request`: the card offers the saved one in one click. Where
the user lets agents use a saved name without asking, the request posts no card
and prints the file's path at once: use it and carry on. Asking again for a
name whose card is still open replaces that card.

**Secrets that go together go in one card**: name them all in one `wain secret
request`, and `--label` heads the card. The user fills a row each, declines any
they won't give, and shares them at once, and one message names every file and
what was declined. A name agents may use without asking is printed at once and
left off the card. `cancel` still takes names back one at a time.

**Take back a card you no longer need** with `wain secret cancel NAME`: you
found another way in, the user switched login method, the work moved on. The
card closes in every client and no answer comes. Never leave one open for the
user to decline by hand. It finds only this chat's own cards, and says so when
none was open for that name.

A bot's task on another machine asks the same way. Its bot's machine keeps the
secrets, the card shows in the bot's chat, and the value arrives as a one-time
file on the task's own machine. Its `cancel` closes the card in the bot's chat
too, within seconds.

## Saving work for later

```bash
wain draft new "Add retry to the upload client"   # prints the draft id
wain draft ls                                     # every draft; --project, --json
wain draft rm <draft-id>
wain draft start <draft-id>                       # prints the new session id
```

A draft is a task the user starts when they choose. Nothing runs and no
worktree exists until it starts. It shows in the user's sidebar, where they
can open it, edit it and send it themselves.

Reach for it when the user asks you to note work down rather than begin it —
"park this", "save that for later", "queue up a task". Write the prompt for
someone who has not read your conversation, the same as for `wain session new`.

`draft new` takes `--project`, `--model`, `--effort`, `--harness`, `--fast`,
`--permission-mode` and `--base`, inheriting from your session exactly as `wain session new` does. `draft start` starts
it as a session spawned by yours, so the depth limit and `wain session ls`'s
`spawned by` apply as usual. A draft the user saved with the worktree off
starts in the project checkout, and the line `start` prints says so.

Start or remove only drafts the user named. The list is theirs.

## Bots

```bash
wain bot new "Ops" --shape sun --colour teal   # prints the bot id; shape and colour optional
wain bot new --template designer               # role, rules, 3 skills; named "Designer", "Designer 2"…
wain bot ls                                    # id, chat, name, group, role, open tasks; --json
wain bot send "Ops" "<message>"                # by name or id
wain bot send --ask "Ops" "<question>"         # its answer comes back to you
wain bot rename "Ops" "Release Ops"
wain bot group "Ops" "Wain"                    # file it under a group; --none takes it out
wain bot rm "Ops"                              # settles its chat, deletes its folder
wain bot new "Ops" --machine cloud             # on a Wain Cloud machine of its own; --size, --org
```

A bot on Wain Cloud bills one of the user's orgs on Plus or Pro. If the
command asks which, pass `--org` with one the user names. Its machine is
listed as "<name> on Cloud", and `wain bot rm` deletes it with the bot.

A bot is one long-lived chat with instructions and memory of its own, listed
at the top of the user's sidebar. A bot is named by its name, in any case, or
by its id; two bots cannot share a name.

`wain bot send` lands in the bot's chat, signed as you, and starts its turn
(or queues behind the one running). A bot nobody has written to yet starts its
chat with your message. **Without `--ask`, nothing comes back on its own**:
the bot answers only if it chooses to, with `wain bot send` of its own. With
`--ask`, Wain passes the bot's reply, its turn's last words, back to you when
that turn ends: to a bot's chat, or to the task or routine run that asked.

A bot's role is the first line of its `AGENTS.md`. `wain bot ls` shows each
bot's role, whether it is working, and its open tasks. `wain session new` from
a bot warns on stderr when other bots have open tasks in the same project.

`wain --machine <name> bot …` acts on the bots of a machine from
`wain machine ls`, every verb and routine alike. `--ask` works there too: the
answer comes back to you once that machine's server is reachable from this one,
usually within seconds of the bot's turn ending. `routine add` there needs
`--bot`, since the calling bot is on this machine.

Between bots, Wain stops an exchange after 4 messages back and forth, a
message repeated within one exchange, or 20 messages between two bots in 5
minutes. The refused send fails with the reason; tell the user what is still
open rather than trying another way.

Shapes: round, organic, boxy, capsule, nub, cloud, hexagon, sun, triangle.
Colours: red, orange, amber, green, teal, blue, purple, pink, or a hue in
degrees. Make, rename or delete a bot only when the user asks: the list is
theirs, and `rm` deletes the bot's instructions and memory with it.

### Routines

```bash
wain bot routine add "PR watch" "<what to do each run>" --every 2h
wain bot routine add "Standup" "<what to do>" --at 9am --days weekdays
wain bot routine add "CI" "<what to do>" --every 10m --check "gh pr view 970 --json statusCheckRollup -q '.statusCheckRollup[] | .conclusion // .state'"
wain bot routine ls            # this bot's: schedule, next run, last result; --json
wain bot routine pause <id|name>    # also resume, rm, and run (fires once, now)
```

A routine is a bot's own scheduled check: Wain sends the bot its prompt on the
schedule, hidden from the chat, and the user sees and stops it under Routines in
the bot's More tab. Run from a bot's chat, every verb acts on that bot; `--bot`
names another. `--every` is at least 5m, or 1m with a `--check`; `--at` is
local time, daily unless `--days` says otherwise. A machine that slept through
runs runs once on waking.

`--check` runs a shell command in the bot's folder first and wakes the bot only
when its output differs from the last run's, so a quiet watch costs no turn.
Print only what matters, and nothing that changes every run. A failing check
wakes the bot once, then waits quietly until it passes again. A check is cut
off after 60s, so a one-minute watch wants a quick one.

### Library

```bash
wain bot library add http://100.66.247.24:4401/ --title "Weekly review dashboard"
wain bot library add ./out/q4-chart.png --title "Q4 signups chart"
wain bot library ls            # docs and filed items; --json
wain bot library rm <id|url|path>
```

A bot's Library sits in its More tab: every document, image and video in its
`docs/` folder, listed on its own, and the links and files filed here. Code,
data and fonts in `docs/` are not listed. File what the user will come back to
that lives outside `docs/`: a dashboard or a page you host, or a report, image
or video somewhere on this machine. A file stays where it is,
and drops out of the Library if it is deleted. Filing one already there
retitles it. Run from a bot's chat, every verb acts on that bot; `--bot` names
another.

## Driving the browser

Every session has its own browser, drawn in the app beside the chat. `wain
browser` drives it: the user watches the same tabs you act on, and no other
session's pages are reachable from here. The verbs are agent-browser's.

```bash
wain browser open http://localhost:3000       # a page, in the active tab
wain browser snapshot -i                      # what is on it, with @refs
wain browser click @e4                        # a @ref or a CSS selector
wain browser fill @e2 "hello"                 # fill clears first; type appends
wain browser press Enter
wain browser find role button click --name "Sign in"
wain browser find text "Forgot password" click
wain browser find label "Email" fill "me@example.com"
wain browser get text                         # the page's text; or html, value, attr, title, url, count, box
wain browser is visible ".toast"
wain browser wait ".results"                  # or 1500, or --url /done, --text "Saved", --load load
wain browser screenshot --full                # prints the PNG's path; a path of your own must be inside the checkout
                                              # laid out at 1440×900 whatever the pane's width, or the last set viewport/device
wain browser eval "document.title"
wain browser console                          # what the page logged since last asked; `errors` for errors alone
wain browser set device "iPhone 15"           # or: set viewport 375 667 — what screenshots are
                                              # laid out at; the pane on screen is left alone
wain browser zoom 150                         # page zoom, 25–500; `zoom reset` for 100. The user sees it too,
                                              # screenshots and recordings carry it, and it holds for that site
wain browser record start                     # record the active tab, at the screenshot size
wain browser record stop "checkout flow"      # prints the MP4's path: checkout-flow.mp4
wain browser tab                              # list tabs; also: tab new [url], tab <id>, tab close [id]
wain browser back                             # also: forward, reload, close
```

`snapshot` is the way to see a page: one line per element with a `@e<n>` ref
that the actions take. Refs are re-numbered on every snapshot, so take a fresh
one after anything that changes the page. `-i` lists interactive elements only,
`-c` interactive elements and headings, `-s <selector>` limits it to one
region. Only `http(s)` pages open here. Read a screenshot
with your image tooling only when the layout itself is the question; the
snapshot is cheaper and names what to act on.

**On a server, the user can take the browser over**, to log in for you. While
they drive, every `wain browser` verb waits; when they are done it fails with
"The user drove this browser" and does nothing, so take a fresh `snapshot`
before acting again. A login they make there is kept on that server for every
session on it.

**Ask for a login only the user can give** with `wain browser ask`:

```bash
wain browser ask "Log in to linear.app" --reason "To read the sprint board."
wain browser ask "Log in to GitHub" --url https://github.com/login
wain browser ask --cancel          # take the card back: you found another way in
```

It puts a card in this chat whose Log in hands the user this browser, and
returns at once: end your turn and say you're waiting on it. Without `--url`
the card is for the page your own tab shows. A message tells you once they click
Done, or that they declined. Done means only that they think they are done, so
take a fresh `snapshot` and check the page before acting. Asking again replaces
the chat's open card. A bot's task on another machine asks the same way: the
card shows in the bot's chat and the user logs in in the task's browser. On
This Mac the browser is the user's own window, so ask in chat there instead.
Never ask for a password or a code in chat.

**Record a video when you have built something the user will want to see
working.** `record start`, walk through the feature the way a person would,
`record stop` with a name for the feature, since the file travels by it. Put
the path it prints in your reply: the app plays it inline,
so the user checks your work by watching instead of redoing it. Clicks are
marked with a ring and pauses between your actions are cut to a second, so
don't rush or pad. Screenshots work while recording.

**Every other video goes through `wain video add`.** A screen recording, a clip
from a test run: the chat plays nothing else, and a path of your own draws a link.

```bash
wain video add ~/Desktop/run.mov "login flow"  # prints the path to put in your reply
```

It works out the folder and the session itself, keeps an MP4 as it is and
converts anything else: with `avconvert` on a Mac, `ffmpeg` where that cannot read
it and on Linux. A machine with no way to convert it says so. A Linux server
downloads its own ffmpeg, so there it may say to try again in a minute.
**It runs on the machine serving this session**,
so a video made on another machine, a VM or a remote box has to be copied here
first. Name no environment variable to find any of this, and don't build the path
by hand: the home moves. It is deleted with the session.

**A screenshot shows the same way through `wain image add`.** A PNG or JPEG
from a simulator, a sandbox desktop or `wain browser screenshot`: put the path
it prints in your reply and the chat draws the picture. Crop it to what changed
first. Same rules as `wain video add`: this machine, folder worked out for you.

```bash
wain image add ~/shots/after.png "settings after"  # prints the path to put in your reply
```

**Keep a video of the test that confirms UI work or work on another machine**,
and show it the same way, so the user can watch it pass.

**On a Mac, `screencapture -v` needs Screen Recording for Wain.** Until the user
turns it on in System Settings it exits 1 and prints nothing, and raises a prompt
only they can answer. Say so rather than retrying.

`open` waits for the page to load; `click` and `press` wait for any navigation
they cause. A local dev server is the usual page — start it in the background
first, then open it. `--json` on any verb answers as JSON for scripting.

## Using the terminals

Every session has terminals in the app, drawn as tabs or in a drawer under the
chat. The user watches them and types in them too, so a command you run there is
one they can see, stop and answer. Run what lasts or talks back there: a dev
server, a watcher, a REPL, a command that asks questions. Quick one-off commands
stay in your own shell tool.

```bash
wain terminal ls                                   # number, name, what runs, ports, who opened it
wain terminal run "npm test"                       # in the one you used last, or a fresh one
wain terminal run --new --name "dev server" --wait-for "ready on" "npm run dev"
wain terminal run --visible --new "npm run dev"            # the user asked to try it themselves
wain terminal run --wait-exit "cargo build"        # waits for it to end; --timeout 600 at most
wain terminal read --new                           # what came since you last read
wain terminal read 2 --lines 40                    # the last 40 lines of Terminal 2
wain terminal type --enter "y"                     # answer a prompt, a REPL line
wain terminal key Ctrl+C                           # also Enter, Tab, Escape, Up, Down, Ctrl+D, q
wain terminal wait --for "Compiled"                # or --exit
wain terminal stop                                 # Ctrl-C; again kills it and what it started
wain terminal end "dev server"                     # the terminal and everything started in it
wain terminal rename -t 2 "worker"
```

A terminal is named by its number, its name or its id, and `-t`/the first
argument defaults to the one you used last. `run` types the command only once
the user's line is empty and they have paused, and takes one command line: join
several with `&&` or `;`, or put them in a script. `run`, `type` and `key` go
through the session's permission mode, like Bash, and Plan mode reads terminals
but types into, stops or ends none.

**Never type a password.** When a command asks for one, `run` and `type` stop
and the user is asked to type it there; wait for it rather than working around
it. **Leave the user's own commands and terminals alone**: stopping or ending
one they started takes `--user-asked`, which means they asked you to.

`--visible` on `new` and `run` marks work the user explicitly asked to watch or
use — running the app for them to try — as theirs to see. Without it, a terminal
you opened is routine background: it stays readable with `read`, and once you
have read its output and it has sat idle half a minute, Wain closes it so short
commands do not pile up. A terminal the user opens, takes over or renames is
never closed that way, and nothing running under one is stopped by the close.

## Sharing a dev server

```bash
wain share start 5173    # prints a public https://….relay.wainhq.com link
wain share ls            # this project's live links; --all, --json
wain share stop 5173
```

A public link to one of this session's own dev servers — the ones
the user's Browser tab lists for it, nothing else on the machine. **Anyone with
the link can open it**, so share when the user asked for a link they can open
elsewhere or send on, and not to check your own work: `wain browser` does that
without publishing anything. The link shows on that server's row in the app,
where the user can stop it, and it goes when the session is settled or deleted.
Sharing the same port from the same session again gives the same link.

## Other machines

```bash
wain machine add vps root@203.0.113.7                   # or ssh -p 2222 …, or an ~/.ssh/config alias
wain machine add --token-file t vps ws://127.0.0.1:7417  # a token from stdin works too
wain machine add --token-file t mac wss://….relay.wainhq.com   # a Mac, by its Remote access address
wain machine ls                                          # name, address, connected or not; --json
wain machine rename vps box                              # '' puts back the host
wain machine disconnect vps                              # stays listed; requests to it are refused
wain machine connect vps                                 # tries now, says if it worked
wain machine rm vps
```

The machines this one can reach, on any Wain server — a Mac, a Linux box, a
headless Mac. On a Mac it is the same list as Settings → Servers. A name
belongs to one machine: `add` and `rename` refuse one another machine already
has. Reach for it after you have set a machine up and the user wants it
reachable. A Mac is reached by its Remote access address and token (Settings →
This Mac), never over SSH. `add` connects before it saves, so a refusal is the
machine telling you what is wrong — an unknown host key, a password login, no
Wain on the server — and its fix is the user's to make, never yours: do not
accept a host key on their behalf. An SSH add uses this machine's own `ssh`,
so its key must already be authorized there. A token never goes on the command
line. Remove only machines the user named.

## Working on another machine

```bash
wain --machine vps session new "Run the load test" --title "Load test"
wain --machine vps session ls                # that machine's sessions
wain session ls --machine all                # this one's and every connected machine's
wain session send <session-id> "Use the staging DB"   # finds the machine on its own
wain session model <session-id> sonnet                # so does every verb taking an id
```

`--machine <name>` runs a `session`, `draft`, `issue`, `browser`, `share` or `bot`
command on a machine from `wain machine ls`, through this machine's Wain
server — app open or not. A session id needs no `--machine`: one this machine
has never heard of is looked for on every machine it reaches.

A new session there runs in that machine's checkout of the same repository,
found by its `origin` remote; pass `--project <path on that machine>` where it
has none. `--base <session-id>` names that session's branch, which the other
machine can only see once it is pushed. Model, effort, agent and fast mode
inherit from you as they do here.

**Reach follows tokens.** You reach a machine this one added; it reaches you
only if it added this one too. A session you start there can message you back
with `wain session send <your-id>` where it can — otherwise check on it with
`wain session ls --machine <name>`, and ask it to open a PR or push a branch
when its result should come back.

## This machine's server

```bash
wain server install      # install what is missing, then start the server; --tools git,gh,… to skip asking
wain server start        # in the background, surviving reboot
wain server run          # in this terminal instead
wain server status       # running or not, and its tunnel address
wain server tunnel on    # a public address in front of it, the same across restarts; off takes it down
wain server pair         # a QR code the Wain iPhone app scans to add this server
wain server stop         # stop it and remove it from the background
```

What makes a machine with no Wain app — Linux, or a headless Mac — a Wain
server. On a Mac with the app, the app runs the server and these are refused,
apart from `tunnel`, which is the Remote access button in Settings → Servers.

## Reporting back to the user

Say briefly what is now running, in terms of the work — "three sessions, one per
issue". **Do not list session names or ids.** The user sees every session in the
sidebar, nested under this one, and reading ids back is noise they cannot act on.

Don't poll in a loop waiting for sessions to finish unless the user asked you to.
They can watch the sidebar.

### When a report needs the user

A turn that another session's or a bot's message starts notifies no one, even
in a session the user started: they hear about the turns they start. When your
reply in such a turn is the final result they are waiting on, or a question
only they can answer, run `wain session for-user` before you end the turn, and
your reply notifies them. Never for progress.

## Notifications

```bash
wain notify set Designer mute --for 2h   # or everything, mute-completely, default
wain notify ls                           # the user's switches, and chats with their own setting
```

Only when the user asks ("mute Designer for two hours", "tell me everything
from this task"). A chat is a bot, by name or id, which covers its chat and
every task under it, or a session by id. `mute` still lets questions and
approvals through; `mute-completely` lets nothing through; `everything` alerts
on every turn that ends there and every message it gets. Say in one line which
chat changed; the chat where they asked shows a line with Undo. A task's
setting ends when it is settled. Never set one on your own.

### Where the user typed

A message the user typed ends with a line such as `[sent from iPhone]`: Mac app,
Windows app, Linux app, iPhone, iPad, Android or Island. Wain adds it and the user
never sees it, so never quote it. In a bot's chat it also holds the user's local
time (`[sent from iPhone, 14:32]`). On a phone, reply shorter, skip wide tables,
never ask them to open a file or look at their screen, put screenshot and video
paths in the reply so they show inline, and read past dictation typos. On
Island, keep it to a line or two. Messages from `wain session send`, other
sessions and routines carry no tag, so never add one yourself.

## Staying current

```bash
wain update
```

Resolves the newest release and stops there when it is the one already running,
so this is cheap to run and safe to run often. Otherwise it downloads the new
binary over the current one — and rewrites this skill, which ships inside that
binary. So whatever you are reading always describes the `wain` you actually
have.

`wain update --force` installs the newest release even when it is the one you
have, which repairs a damaged binary. A beta build updates to betas and a stable
one to stable releases; `--channel beta` or `--channel stable` switches.

On a Mac with the Wain app, the app ships this CLI and puts it in
`~/.local/bin` each launch, so `wain update` there says so and does nothing.
Updating the app is how the CLI moves.

The app and this CLI ship separately, so they can drift. When they disagree about
the protocol the app **refuses the command** — every command, not just whichever
one is new — rather than doing something you cannot see is wrong. You do not need
to know which flags need which version: run the command, and if the two disagree
you get a refusal naming the cure. There are only two:

- *"this wain CLI speaks protocol vN, the app speaks vM — run `wain update`"* —
  you are behind. Run it, then retry the command. This is the common case and
  you can fix it yourself, in one step, without asking anyone.
- *"… — update the Wain app"* — the **app** is behind. You cannot fix this from
  here. Say so to the user, name the command you were trying to run, and stop.
  Do not work around it.

A refusal is not a failure of the thing you were doing. Nothing was created and
nothing was sent, so retrying after the fix is safe.

## When a command cannot reach the app

Every `wain` command reaches the app over a unix socket — `ls` as much as `new` —
so a failure to connect is one of three things, and the line tells you which.

- **`permission denied reaching Wain at …`** — something blocked the connection,
  usually a sandbox. If this command is sandboxed, retry this one command with
  escalated permissions; ask on that command alone, never for a sandbox-free
  shell. A retry refused the same way is the socket path's own permissions, which
  no escalation fixes — say so and name the path.
- **`Wain isn't running. Start the app and try again.`** — the app is closed and
  you cannot fix it from here. Only this sentence means that.
- **`could not connect to Wain at …`** — the line names its own reason. Report it
  as written; it says nothing about whether the app is up.

Nothing was created and nothing was sent in any of the three, so retrying after
the cure is safe.

## Limits

- **`wain` does not write to the tracker.** Tagging records the link on the
  session and nothing else: no status change, no comment, no attachment. If the
  user wants the issue moved or commented on, do it through the tracker's own
  MCP server. (The app's own issue panel has status and priority menus, but they
  are the user's to click — nothing here reaches them.)
- **The browser is the session's own.** `wain browser` reaches the tabs of the
  session running it and nothing else; downloads, file pickers and native
  dialogs are out of reach.
- **No reading transcripts.** You can create, list and message. You cannot read
  what another session said — ask it to send you a summary instead.
- **Another machine answers only where it can reach this one.** A session
  there can be started, messaged and listed from here; it can message you back
  only if its machine added this one — see *Working on another machine*.
- **Two levels deep.** A session you create may create sessions of its own; those
  may not. If you hit this, say so — the user can start the next batch from a
  top-level session.
- **Wain must be running.** If it is not, `wain` says so in those words and
  exits non-zero. Only that sentence means it — see above, and do not read any
  other connection failure as the app being down.
- **Nothing updates itself.** A CLI too old for the app is refused with a line
  saying so; `wain update` is how that gets fixed. If the refusal says the *app*
  is behind, tell the user — you cannot update it from here. Updating the app
  first is the smoother order for exactly that reason: it leaves the CLI behind,
  which is the half that can fix itself.
