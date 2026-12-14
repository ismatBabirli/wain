# Stage 6: the browser on a remote server

ismatbabirli/wain#430. An agent on a VPS gets `wain browser`, driving a
headless Chromium on that VPS. The reader's own browsing stays on the Mac, and
the two are not connected: screenshots and recordings reach the reader through
the transcript alone.

## What changes for the reader

- **Agent side.** Same `wain browser` grammar, same `HELPERS_JS`, same skill
  text. A remote screenshot or recording is a path in the reply, which already
  opens (Files view, `read_file`) or plays inline (`VideoPlayer` through
  `wainserver://` and `/file`).
- **Reader side.** A remote session's Browser tab is the Mac's own browser,
  exactly as for a local session. The one change is its server list: for a
  remote session it lists the dev servers running *on that server*, and a click
  forwards the port over the session's SSH login and opens
  `http://localhost:<local port>` in the Mac's browser. No screenshot of the
  agent's page, no Refresh, no live view.

## Which Chromium: Chrome for Testing's `chrome-headless-shell`

Measured, not assumed:

| | linux64 | linux-arm64 |
|---|---|---|
| published for 155.0.8059.39 | yes | yes (CfT added arm64 Linux) |
| zip | 124,203,329 B | 124,553,121 B |
| launch over the pipe (OrbStack) | 0.59s (Rosetta) | 0.05s |
| real VPS, Ubuntu 26.04 x86_64 | 0.09s | — |
| `Page.startScreencast`, page changing every 50ms | 61 frames / 3s | 61 frames / 3s |
| `Page.captureScreenshot` loop | 61 / 3s | 63 / 3s |
| JPEG sampling | 4:2:0 | 4:2:0 |

- **Why this one.** It is a standalone binary that speaks CDP, so the server
  spawns it and talks to it — no host executable, no bindings, no CMake in the
  serve build. Pinned by version, and the sha256 below is of the zip as
  downloaded, checked by hand (Google publishes md5/crc32c only).
- **CEF's Linux minimal tarball was the alternative** (same CDN as the Mac, one
  version for both). It ships `libcef.so` and no executable, so it needs a host
  binary running CEF off-screen with its own message loop, plus the `cef` crate
  and its CMake build in `wain-serve`. Same system libraries on top. Far more
  code for no gain the agent can see.
- **Playwright's builds** were the fallback for arm64. Not needed now that CfT
  publishes it.
- **Screencast works here**, unlike this CEF build, which sends a frame only on
  scroll or resize. The recorder keeps polling `captureScreenshot` anyway: it
  measures the same rate and it is the code the Mac already runs.

**System libraries.** A fresh Ubuntu lacks 12 shared libraries the binary links
(`ldd` names them: nss, nspr, atk, atk-bridge, atspi, Xcomposite, Xdamage,
Xfixes, Xrandr, gbm, xkbcommon, asound), and with no fontconfig config it
aborts on the first page (`SkFontMgr_FontConfigInterface: Not implemented`).
A Debian 13 box lacked 13, and a slim or Fedora image more.

**Wain brings them itself, with no root** (#169). `wain setup` once had two
apt rows for them, run as root or handed over as a `sudo sh -c '…'` line, and
nothing ran them on an update, so a server stayed broken until someone read the
error. Gone: nobody runs a setup command or a sudo line for the browser.
Instead `browser-pack.yml` builds a **browser pack** per arch from Ubuntu 22.04
packages, Wain's glibc floor, at one snapshot of Ubuntu's archive: every
library `chrome-headless-shell` needs beyond glibc on a bare Ubuntu 22.04 or
24.04, Debian 12 or 13 or Fedora 41 (36 on x86_64, NSS's modules beside them),
and a font zip (Liberation 2, DejaVu, Noto Sans CJK and Noto Color Emoji) with
a `fonts.conf` template. It is reproducible, checked in those five bare images
on both arches, published to downloads.wainhq.com with its sources, and pinned
in `headless/browser-pack.json`. A Chromium bump that needs a new library
fails that check.

The server takes only the gaps ([pack.rs](src-tauri/src/headless/pack.rs)):
`ldd` with nothing added, each soname it cannot find linked from the pack into
`<home>/chromium/libs/active/`, and `ldd` again until nothing is missing. The
whole pack first on the path was rejected: jammy's glib beside a newer system's
GIO modules fails ("undefined symbol: g_module_open_full"). The folder is
rebuilt every start, so a library apt installs later wins, and a box with every
library downloads no pack.

Fonts fill gaps the same way. With no `/etc/fonts/fonts.conf`, Chromium gets
Wain's whole `fonts.conf` and every font in the zip. With one, `fc-list -q`
asks the system's config, once per start, for `zh-cn`, `zh-tw`, `ja`, `ko` and
a colour font with U+1F600. Where any is missing, Chromium gets `gaps.conf`:
the system's config included first, then Wain's, with every Wain font
rejected but the CJK TTC or the emoji font that fills the gap. So the system's
fonts still draw Latin, and a family its config prefers stays ahead. A box
that covers all five fetches no font zip; one with a config but no `fc-list`
counts as not covered, a download rather than boxes. `fc-match` is no witness
here: jammy's answers the SC face for every language under `gaps.conf`, while
Chromium's bundled fontconfig picks JP, KR and TC.

`LD_LIBRARY_PATH` and `FONTCONFIG_FILE` go on Chromium's own
`Command`, never the server's environment, or every agent's shell and `git`
would load the pack too.

**The sandbox does not start on a typical VPS.** Measured on the real one: as
root Chromium refuses to run without `--no-sandbox`; as a non-root user Ubuntu
23.10+'s AppArmor `apparmor_restrict_unprivileged_userns=1` leaves it "No usable
sandbox". On OrbStack as non-root it runs sandboxed. So: root gets
`--no-sandbox` up front; anyone else is tried sandboxed first and relaunched
without it on that exact failure, remembered for the process. The cost, stated:
a renderer exploit runs as the server's user — the same rights the agent's own
shell already holds. The cure that keeps the sandbox is an AppArmor profile
granting `userns` to the binary, which needs root and a fixed path; not here.

**The cookie key lives in a plain file** (`--password-store=basic`, and
`--use-mock-keychain` for the Mac's twin), #1317. Chromium otherwise asks the
Secret Service for it before its network service sends a request, and on a
server with a user session bus that D-Bus-activates gnome-keyring's unlock
prompt, which nobody answers. Every page hung while `data:` URLs loaded, so
it reads as a network fault. A bare `--dump-dom http://…` with and without
the flag is the quick check.

## The seam

`automation.rs` (the verbs, `HELPERS_JS`, the recorder clock, the capture lock)
moves from `cef/` to `browser/automation.rs` and stops naming CEF. Each backend
includes it as `automation` with `#[path]`, and the backend module *is* the
seam: `automation.rs` reads a short list of functions from `super`.

```text
tabs     tabs_of  active_id  session_of  tab_state  touch  awake
actions  open_url  nav  close_tab  activate_tab  set_zoom
cdp      send_cdp(tab, id, message)   →  automation::answer(tab, id, reply)
screen   reveal_for_input  relayout  cover  uncover  emit  browser_dir
```

- **Mac (`cef/cef.rs`)** answers each from what it does today; the DevTools
  observer, the shutter (`SHUTTER_*`, `await_shutter`, `browser_snapshot`),
  `reveal`, `apply_layout` and `on_main` move into it or stay there. Nothing it
  does changes.
- **Headless (`headless.rs`)** answers the same names; the screen row is
  no-ops (`cover` mints a number and returns, nothing is emitted).
- `cfg`: headless is `all(feature = "serve", not(feature = "cef"))`, any unix.
  That is what the required `cargo check --no-default-features --features
  serve` compiles on the Mac, so the headless half is type-checked where
  everyone builds; and a Mac `wain-serve` gets a browser too, which is how it
  is tried locally. Downloads are pinned for linux64, linux-arm64, mac-arm64
  and mac-x64.

**What stays Mac-only, behind `cef`:** the `NSView`, occlusion, the shutter and
its still, `reveal`, the pump, popups as native views, the element picker,
DevTools windows, focus refusal. None of it is reachable from headless.

**A headless browser's events have names of their own.** `browser_tabs` from a
server would reach the Mac's frontend keyed by the remote session's id, which is
the key the Mac's own tabs for that session use — the server's list would
replace the reader's strip. So the server's tab list goes out as
`server_browser_tabs` and the agent's marks as `server_browser_driven`
([The live view](#the-live-view-168)); everything else `automation.rs` emits is
the Mac pane's and goes nowhere.

## The headless backend

- **One process per session that uses the browser**, `--user-data-dir
  <home>/browser/<session>`: the Mac's per-session profile, persisted, and
  killed with the session. Launched on the first verb that needs a tab.
- **`--remote-debugging-pipe`, not a port.** A debugging port on localhost is
  open to every account on the machine, and a VPS is often shared; DevTools
  reads files, cookies and drives the page. The pipe is fd 3 in, fd 4 out,
  NUL-delimited JSON, set up with `dup2` in `pre_exec`. Flattened sessions
  (`Target.attachToTarget {flatten: true}`), so one pipe carries every tab.
- **Tab state from CDP events**: `Target.targetInfoChanged` (url, title —
  except that it lands as the navigation commits, before the page has a
  `<title>`, and nothing announces one later, so `Page.loadEventFired` asks
  `Target.getTargetInfo` once more; measured, every title read as the URL
  without it), `Page.frameStartedLoading`/`frameStoppedLoading` on the main frame (loading,
  which `wait_loaded` reads), `Runtime.consoleAPICalled` and
  `Runtime.exceptionThrown` (the console buffer), `Target.targetCreated` with an
  opener (a popup becomes a tab), `Target.targetDestroyed`. A JavaScript dialog
  is accepted and logged, since an open one blocks every `Runtime.evaluate`.
- **Default window 1440×900**, the Mac's `DEFAULT_VIEWPORT`, so `snapshot` and
  `click` see the laptop layout a screenshot shows.
- **Discard**: a session's browser unused for 5 minutes is closed and its tabs
  kept with url and title; the next verb on one relaunches and reopens it under
  the same id. Not while recording, driven by the agent or a reader, or
  watched. The Mac's reason, worse on a small VPS. **Closed, never killed**
  (#168): the session's cookies are written to `wain-cookies.json` in its
  profile, then `Browser.close`, waited out up to 5s, so Chromium flushes its
  own cookie writes. A launch sets them back before its first tab, so a cookie
  with no expiry — most logins — outlives the process. The server's own
  shutdown closes every browser the same way.
- **Zoom** is CSS `zoom` on the document. ponytail: resets on navigation, unlike
  the Mac's per-host level; CDP exposes no browser zoom.
- **Before launching**, the gap-fill above. A soname still missing after it
  is a bug in Wain, not the machine's: the agent reads one sentence naming the
  library and saying so, the server's log names the pack and Chromium version,
  and nothing tells anyone to install anything.

## The download

`chromium.rs`'s reading, under `<home>/chromium/` (`WAIN_HOME`-aware): zip to
`.part` through `download::download_verified` (size and sha256), unpacked by
the `zip` crate — already in the lockfile under the updater, and needed since a
fresh Ubuntu has no `unzip` — into `<version>.part/`, renamed into place, older
versions swept. The pack's two zips come the same way, one at a time after
Chromium and only where wanted: the libraries where the first `ldd` finds a
gap, the fonts where the machine has no fontconfig or its fonts lack CJK or
colour emoji. Never the libraries just for fonts.

**A Linux `wain-serve` fetches at start** (`headless::prefetch`, then
ffmpeg's, from `start_core`), so a first install and every update both set the
browser up with nobody asking: an update is a restart onto the new binary. A
home with under 2 GiB free (`PREFETCH_MIN_FREE`) waits for first use instead,
and so does every other server: a Mac's, and the Linux app's own, which has
the app's CEF. A call that comes first answers "Chromium is still downloading
(n%)", one sentence across all three zips, as later ones do until it lands.
Failure answers the reason and "Trying again; ask in a minute", with backoff
and retry as on the Mac. No UI: the status lives in the server's memory and
reaches only the agent.

`wain server install` offers neither the browser nor ffmpeg. `--tools
browser,ffmpeg` is still taken on Linux, so an old script works, and prints
that the server sets them up itself.

## Screenshots and recordings

- Screenshots: unchanged. The default directory is `<home>/browser/shots`, and
  `/file` serves it beside attachments and recordings.
- Recording: the same frame clock and the same Photo-JPEG `.mov` muxer, then
  `ffmpeg -c:v libx264 -pix_fmt yuv420p -movflags +faststart` where the Mac
  runs `avconvert`. A system `ffmpeg` wins; a Linux server with none downloads
  Wain's own ([ffmpeg.rs](src-tauri/src/ffmpeg.rs)): BtbN's static GPL build,
  `libx264` in it, repacked with only `ffmpeg` by `ffmpeg.yml`, its complete
  source beside it on downloads.wainhq.com, pinned in `ffmpeg.json`, into
  `<home>/ffmpeg/<version>/`. Until it lands, `record start` answers that it
  is still downloading, with progress. A Mac `wain-serve` keeps `avconvert`.

## The live view (#168)

A reader watches a server session's browser and drives it, so they can log in
for the agent. All of it rides the authenticated serve connection; no debugging
port is opened. [live.rs](src-tauri/src/headless/live.rs) is the module,
[logins.rs](src-tauri/src/headless/logins.rs) the cookies.

**A server that has it says `"liveBrowser": 1` in its welcome.** An older one
does not, and a client tells it to update. An older client never asks to watch,
so it is never sent a frame it cannot read.

**Whether a Mac's app hosts the browser is live state** (#210). With Wain open
there, every `wain browser` step goes to the app's CEF, so the session's pages
are on that Mac's screen alone and the server's headless tabs are a second
browser no agent drives. `live_state` carries `appBrowser`, and
`app_browser {on}` goes to every client when the app connects or leaves. A
client then draws "Open Wain on ‹machine› to see this session's pages" in place
of the tab list; the app on that Mac reads its own server as This Mac and shows
its pages as ever. An older server says neither and reads as off.

**The tab list.** `server_browser_tabs` is an event to every client whenever a
session's server tabs or driver change, and the same payload is a command
(`{sessionId}`) and a `live_state` key (`browsers`, one per session with tabs or
a driver), so a reconnect is caught up:

```json
{"sessionId":"…","agentTab":1,"driver":{"id":3,"device":"Ismat's MacBook","connected":true},
 "tabs":[{"id":1,"url":"https://linear.app/login","title":"Linear","loading":false,"discarded":false,"opener":null}]}
```

`agentTab` is where the agent's next verb lands. `opener` names the tab a popup
came from; when the popup closes the opener becomes active again, so a client
following an OAuth window goes back with it. `driver` is `null` while nobody
drives. `server_browser_driven` (`{sessionId, run, tab, verb}`, `verb: null`
closing the run) is the agent acting, the Mac's `browser_driven` under its own
name. The session id is the browser's owner, which for a bot chat that switched
agent is its oldest session (`bots::browser_owner`).

**Frames.** `server_browser_watch {sessionId, tab, maxWidth?, maxHeight?,
quality?}` streams the tab to this connection; `server_browser_unwatch {tab?}`
stops one tab or all. A frame is a binary WebSocket message:

```text
0xFE | header length (u32, big-endian) | header JSON | JPEG
header: {"sessionId","tab","seq","metadata":{deviceWidth,deviceHeight,pageScaleFactor,offsetTop,scrollOffsetX,scrollOffsetY,timestamp}}
```

`0xFE` can never start a raw deflate stream (its block-type bits read `11`,
which deflate reserves), so it tells a frame from the deflated JSON the same
socket sends as binary. The client answers `{"ack":<seq>}` once it has painted
a frame. The server keeps one slot per client and tab, overwritten by each new
frame, and sends the newest only after the last one is acked: a slow client
drops frames, never queues them, and never holds back Chromium or another
watcher. One `Page.startScreencast` per tab feeds every watcher, acked to
Chromium on arrival, at the largest `maxWidth`/`maxHeight` and best `quality`
any watcher asked for (default 75; ask for less on mobile data). A still page
sends nothing; a late watcher gets the last frame at once. Watch only while the
tab is on screen. Map a pointer from the frame's `metadata`, never the JPEG's
pixel size: `deviceWidth`×`deviceHeight` is the viewport in CSS pixels.

**Driving.** One driver per session, the last take winning:

- `server_browser_take {sessionId, tab, device, width?, height?, scale?,
  mobile?}` answers `{driver: id}`. The flag is up before anything awaits, so
  the agent's next verb waits from that moment; a verb already running
  finishes. A take from another device moves the drive there and the first
  device's input is refused with "Driving on <device>". A take also wakes a
  discarded tab and reads the cookies the drive starts from.
- `server_browser_resize {sessionId, tab, width, height, scale, mobile}`, from
  the driver, debounced by the client.
- `server_browser_input {sessionId, tab, mac?, events}`, from the driver, each
  event one of `{"type":"mouse","action":"down|up|move","x","y","button","buttons","clickCount","modifiers"}`,
  `{"type":"wheel","x","y","deltaX","deltaY"}`,
  `{"type":"key","action":"down|up","key","code","keyCode","text?","modifiers"}`,
  `{"type":"text","text"}` (a paste, a phone keyboard, committed IME text) and
  `{"type":"compose","text","selectionStart","selectionEnd"}`. Coordinates are
  CSS pixels; modifiers are CDP's (Alt 1, Ctrl 2, Meta 4, Shift 8). Handled in
  the connection's own loop, so they reach the page in the order sent. A key
  with `text` types it as a real keyboard does, so a code box that jumps to its
  next digit on keydown works; Enter gets its `\r`. With `mac: true`, ⌘A/C/X/V/Z/⇧Z/Y
  become Ctrl and ⌘/⌥ arrows and ⌥⌫ become line and word moves on a server
  that is not a Mac. Paste is the client reading its own clipboard and sending
  `text` — the server's clipboard is empty, so never send ⌘V.
- `server_browser_selection {sessionId, tab}` answers `{text, editable}`: the
  selection, for the client's clipboard on copy, and whether the focused
  element takes text, for raising a phone's keyboard. A password field's
  selection reads as empty.
- `server_browser_done {sessionId}`, from the driver, answers `{kept: n}`, the
  cookies the login jar holds.
- `server_browser_nav {sessionId, tab, verb, url?}`, from the driver: `verb` is
  `go` (with `url`, read as `server_browser_open` reads one), `back`,
  `forward`, `reload` or `stop`. The pane's own toolbar and address bar.
- `server_browser_dialog {sessionId, tab, accept, text?}`, from the driver,
  answers the page's open `alert`, `confirm`, `prompt` or leave-page dialog.
  While a reader drives, a dialog is held rather than accepted, and the tab
  list carries it as `dialog: {type, message, defaultPrompt}` (`null`
  otherwise) for the client to draw; a drive ending accepts any still open, as
  the agent's browser always has.

**Setting up.** What the server fetches for itself (#169), for a pane that
waits on it:

- `server_browser_setup {}` answers `{browser, ffmpeg}`, each
  `{"state":"absent"}`, `{"state":"setting_up","percent"}`, `{"state":"ready"}`
  or `{"state":"failed","reason",…}`. `percent` covers Chromium and the pack's
  zips as one download and stays under 100 until it is ready. `reason` is
  `disk` (a full disk or quota met anywhere in the fetch), `network` with the
  `host` that never answered, `unsupported` (no build for this OS or arch), or
  `other` with its `detail`. `ffmpeg` is `null` off Linux and never holds the
  browser: only a recording wants it.
- `server_browser_setup_retry {}` starts the prefetch again, whatever the disk
  says, waking a loop in its backoff or one that gave up. It answers at once;
  the next poll shows it.

A server from before them answers `unknown command`, and the client draws no
setup state. The Mac draws them in log-in-ahead.

**A drive outlives its tab, not its last one.** It belongs to the session, so a
closed popup leaves the reader driving its opener. Closing the session's last
tab hands the browser back as Done does, login kept: no client could show a Done
for it, and the agent would wait behind it.

**The ask** ([browser_ask.rs](src-tauri/src/browser_ask.rs)). `wain browser ask
"Log in to <site>"` (protocol v33) logs a `browser_login_requested` card —
`requestId`, `what`, `reason`, `site` (the host without `www.`), `url` (the
`--url`, else the agent's page) — and a `browser_login_answered` closes it,
`outcome` `done`, `declined`, `withdrawn` (`--cancel`) or `replaced` (a newer
ask). One open card per chat. Open cards sit in `<home>/browser/asks.json`,
ride `live_state` as `logins`, and count as asking for the stall judge, the way
a secret's do. **Done answers it**: `server_browser_done` hands back, then
closes the chat's open card and sends the agent one hidden prompt, so any
client's Done does, a phone's included; a drive ended any other way leaves it
open. `decline_browser_login {sessionId, requestId}` is the card's other
answer. A bot's task on another machine keeps its card as `bot: true` and the
bot's server relays it into the bot's chat through `parent_reports`, which asks
with `logins: true`; a Decline there goes back through `browser_login_deliver`,
and a Done on the task's machine comes back as `logins_answered` on the next
collect. **On a Mac app's own server the ask is the app's** (#210): the page is
the app's active tab (`browser_step(Tabs)`), the card carries `app: true`, and
the login happens in the Wain app on that machine. Its pane's Done is
`finish_browser_login {sessionId}`, which closes the card and sends the prompt
as `server_browser_done` does. `app` rides a relayed `BotAsk` too, so a bot's
chat elsewhere knows its Log in cannot open that browser. An older client reads
the card as a server's and its take meets `may_launch`'s refusal, as before.

**A `<select>` opens inside the page while a reader drives.** Its native popup
is a window of its own: measured on Chromium 158, it is in no screencast frame,
and while open it takes every key, so the page seemed to ignore the reader.
Each tab a drive places gets `select, ::picker(select) { appearance:
base-select }` as a constructed stylesheet (`Page.addScriptToEvaluateOnNewDocument`,
so a page it loads gets it too), and Done takes it off. The picker is then part
of the page, filmed and driven like the rest of it.

**The stage is a screen, not a metrics override.** A screencast frame is drawn
at the pixel ratio of the screen the tab's window sits on, whatever
`Emulation.setDeviceMetricsOverride` says: measured, a 2x override on the
server's 1x screen laid the page out at 2x and still sent 1000×700 frames.
`--force-device-scale-factor=2` sends 2x frames, but rasters every page the
agent loads at 4× the pixels. Each tab is its own window, so a take moves the
tab's window onto a screen added at the reader's ratio (`Emulation.addScreen`,
1, 2 or 3) at the reader's size; the agent's other tabs stay at 1x. A phone
(`mobile: true`) also gets the override, since a page reads its viewport meta
only then. Done moves the window back to 1440×900 on the server's own screen. A
moved window sends no frame until its page changes, so the screencast is
started again after each move. A recorded tab is left at the recording's size.

**The agent waits.** `orchestration::browse` asks `live::agent_may_act` before
every `wain browser` verb. While a reader drives it waits, up to 90s (under a
harness's two-minute default for one command), and then answers an error
without acting: "The user drove this browser and is done…" once Done comes, or
"The user is driving this browser…" if it does not. A verb that waited never
acts, since the page is not the one the agent read. Nothing is filmed while a
reader drives: a recording holds its frames until Done. A drive whose
connection closed waits for a device to take it again, and is handed back
after 10 minutes, or one closed lid would hold the agent's browser for good.

**Never logged.** Input carries passwords, so nothing writes it to stderr, the
session log or `parse_failures.jsonl`, and the CDP replies to input are read by
nobody. A frame never enters the event broadcast; it goes to its watchers alone.

**Keeping the login** ([logins.rs](src-tauri/src/headless/logins.rs)):

- **One jar per server**, `<home>/browser/logins/cookies.json`, `0600` in a
  `0700` folder, which neither settle nor the launch sweep removes (they judge
  uuid-named profiles only; settle merges into it, below). Every session on
  the server shares it — Ismat's decision, as Grok Bot shares one per account.
  Anyone holding the server's token can already run shells there.
- **What the drive changed, and what browsing refreshed** (#529). Done diffs
  the browser's cookies against the ones read at the take: set or changed
  cookies go into the jar, and a removed one — a sign-out — stays as a dated
  tombstone with no value, since a session closed before the sign-out still
  holds the cookie in its own file and would come back signed in. At a clean
  close or settle, the diff against the cookies the launch actually held
  (read back after the restore lands) merges too, shared cookies only —
  localhost and private-network cookies stay the session's own. Merged by
  name, domain, path and partition, never replaced, since every vendor with
  saved profiles warns the last writer wins. Ordering: a copy older than a
  tombstone's stamp never resurrects it; between live copies a close merge
  lets the later expiry win (rotations carry expiry forward from issue),
  while a drive's login always wins; Google's rotating PSIDTS/SIDCC family
  is never tombstoned and an expired copy never replaces a live entry; a
  cookie past its own expiry is no sign-out, and a close removal never
  tombstones over a different live login saved since.
- **Pushed into every running browser** on the server with
  `Storage.setCookies` on a drive's Done, each recipient's baseline moved by
  what it was sent; a removed one is set again already expired, which
  deletes it. A close merge pushes nothing — live copies are at least as
  fresh. A browser launched later reads the jar.
- **A launch loads both** the jar and the session's own `wain-cookies.json`,
  and where both hold one cookie, the one saved later wins: a jar written after
  the session closed is a newer login, a session closed after the login may
  hold the site's rotated copy. Expired cookies are dropped.
- **Known gaps.** A login kept in localStorage or IndexedDB does not travel. A
  `<select>` inside a shadow root keeps its native popup, out of reach of the
  document's stylesheet.

**On Linux a drive is in the reader's own browser** (#209,
[human.rs](src-tauri/src/headless/human.rs)). Google refused every sign-in
from the server's browser ("Couldn't sign you in. This browser or app may not
be secure"), and the cause, measured one change at a time on one IP and one
test account, is DevTools itself: `chrome-headless-shell` under the pipe was
refused, so was the full Chrome for Testing headful on a virtual display with
its pipe open, even idle and with input coming in through the display, and the
same Chrome with no DevTools signed in, password and phone prompt included.
Chrome started with a DevTools pipe or port reports `navigator.webdriver`
true, the "controlled through software automation" Google's help names. So:

- **A take closes the agent's Chromium and opens a full Chrome for Testing on
  the same page and profile, with no DevTools at all**, on an Xvfb display of
  its own. It is Chrome as it ships: its own user agent and client hints,
  kiosk so only the page is drawn, and `--disable-infobars` for its
  for-testing notice, which no page can see. Nothing proxies or rewrites its
  traffic. A page the agent had open reloads at the take.
- **The live view is a remote desktop of that display.** Frames are read off
  it (XDamage, at most every 80ms) and sent as screencast frames are; the
  reader's mouse and keys go in through XTest, on a thread of the seat's own,
  so the connection never waits. A key goes up by the physical key that went
  down, and lets go of the modifiers its press held: X keeps them held where
  CDP does not. A character no key types is pasted from a clipboard the server
  owns on the display: Chrome reads the keymap once, so a remapped spare key
  types nothing there. The display takes a cookie (`-auth`) only the server
  and that Chrome hold, since a password is typed into it. A resize moves
  Chrome's window, as a window manager would, within a display started with
  room to grow, so nothing reloads. The address bar's url reopens Chrome on
  it, its cookies kept, since a url handed to a running Chrome opens hidden.
- **Done closes it through its windows** (a signal skipped its last cookie
  write, measured) and reads its cookies back with the same Chrome, headless
  under DevTools with nothing loading, so the session cookies "continue where
  you left off" keeps come too. They go into the jar as any drive's do. Its
  page is not read: the tab wakes for the agent where the drive began.
- **It downloads after the agent's browser**, on a loop of its own: the full
  Chrome (208MB x86_64) beside the shell, and the pack's display zip (Xvfb,
  xkbcomp, keymaps; [pack.rs](src-tauri/src/headless/pack.rs)). Until it is
  on disk, or where it cannot start, a drive is the agent's Chromium's, as
  before. Not off Linux: the Mac's and Windows' servers keep that.
- **Its gaps.** The address bar shows the url the drive began on, or the one
  typed there: nothing reads the page's url without DevTools. The title
  follows the window's name. Copying the page's selection out is not wired. A
  session cookie the agent's browser held only in memory is not in the
  profile, so the reader's browser does not send it (the agent keeps it). An
  input method's preview is not drawn until it commits.
- **If Google refuses anyway**, the tab carries `googleRefused` until the
  next take: read off the window's title ("Couldn't sign you in", English, the
  language this Chrome asks for) or, on a drive in the agent's Chromium, its
  url (`accounts.google.com/…/signin/rejected`). The desktop pane draws the
  line Paper's "Google won't sign in" boards give it, in the passkey hint's
  slot, again under the watching strip after Done, × hiding it until the next
  refusal; the strip then names the server alone, never "Kept on". Done's
  reply carries it too, and an agent that asked for the login is told nothing
  was signed in. The phones do not draw it yet.

**The Mac's own server** answers these only while the app is closed: with it
open, its sessions browse in the app's CEF under the same profile directories,
and a second Chromium on one would fight it for the profile lock. The one
exception is `server_browser_open`, which hands the URL to the app (#210) and
answers `{"tab": null, "app": true}`, so a link opened from another machine
lands in the browser the agent drives. It goes as the host call `open_tab`, the
reader's tab as the app's URL bar opens one, never the agent's `tab new`, which
would make it the tab the agent's next verb lands on.

**Logging in ahead** is `server_browser_open {sessionId, url}` (`https://` added
to a bare host, `http://` to localhost or a bare address, as the Mac's URL bar
reads them), which opens a tab — launching Chromium if needed — that is not
made the agent's, then a take on it. `server_browser_close {sessionId, tab}`
closes a tab from the row.

**The phones** (iPhone `ServerBrowser.swift`, Android `StoreBrowser.kt`) draw
the same wire from the Local servers sheet: a row per tab, Log in to a site…
on any server but This Mac with its app open, and the setup state while #169's
download runs. A tab opens full screen; driving sends `mobile: true` at the
screen's own ratio (Android's fractional density as it is) and resizes with
the keyboard and rotation. A tap is a press and a release, a swipe one wheel
per input call, coalesced. One printable ASCII character goes as a key
carrying its text, so a code box that jumps on keydown still does; anything
longer, a paste, is `text`; Return and Backspace are keys. Android's keyboard
is asked for incognito, and a word it is still composing goes as `compose`.
Watching asks for quality 50 on mobile data or a hotspot, 75 otherwise. A phone
sends no `deflate`, so every binary frame it gets is a browser's, acked once
drawn. No analytics on phones: their store privacy answers name app opens and
active days alone.

## Forwarding ports

- **The list.** `list_local_servers` already routes to the session's server
  and is in `serve.rs`'s table. Its `lsof` is not on a fresh Ubuntu, nor `ss`,
  so on Linux listeners are read from `/proc/net/tcp{,6}` (state `0A`), mapped
  to a pid through `/proc/<pid>/fd` socket inodes, named from `/proc/<pid>/comm`
  and placed by `/proc/<pid>/cwd`. Same two signals, same answer shape.
- **The forward.** `forward_port(server, port)` in `servers.rs` runs a second
  login, `ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes -L
  127.0.0.1:<free>:localhost:<port>`, and answers once the local port accepts.
  `localhost` on the far end, so a dev server bound to `::1` only is reached.
  SSH-PLAN.md set up no control socket, and adding one to the main login is a
  bigger change than a second login.
- **Lifecycle.** Held on the server's connection, keyed by remote port: reused
  by every session on that server, dropped when the connection drops, the
  server is turned off or removed. A dead forward is replaced on the next click.
- **A server added by address** has no login to forward over, so its forward
  runs over Wain's own connection (#775). The app listens on a free port, and
  each connection there opens its own socket to the server, whose hello carries
  `forward: <port>`. The token admits it, the server dials its own `localhost`,
  and `serve::pipe` passes bytes both ways. Any port is allowed, since the token
  already runs shells there. One socket per connection, so a page costs a TLS
  handshake per browser connection and nothing new in the protocol. A probe
  socket goes first, so a stopped port or a server too old to read `forward`
  answers in a sentence: an old one reads that hello as a client's and sends a
  welcome without `forwarding`.
- A port that stopped listening between the list and the click still
  forwards — ssh connects per connection — so the page shows Chromium's own
  refusal. The list polls every 5s, so that window is short.
- **Frontend.** The Browser tab is drawn for remote sessions. The list heading
  names the server ("Running on vps"), and a row's click asks `forward_port`
  (local) and opens the answer with `openInBrowser`, whose error slot reports a
  failed forward.

Known gaps: the Mac's tabs for a remote session are not closed when that
session is deleted on its server. A transcript link in a remote session still
leaves the app, as today.

## Stages

Each leaves the Mac browser exactly as it is.

1. **Seam.** Move `automation.rs`, the backend functions into `cef.rs`.
   `cargo check --features cef` (with `CEF_PATH`), bare `cargo test`.
2. **Headless + download + recording + `/file` + setup rows.** Proven by a
   script against `wain-serve` in OrbStack Ubuntu, x86_64 and arm64: open,
   snapshot, click, type, screenshot, record, discard and wake, the
   downloading sentence, the missing-libraries sentence.
3. **Forwards + `/proc` listing + the remote Browser tab.** Proven against the
   VPS with a dev server running there.

What ran (2026-10-07): the e2e script passes on OrbStack Ubuntu arm64 and
x86_64 and on the VPS (Ubuntu 26.04 x86_64, as root, so without the sandbox) —
the downloading sentence, every verb, popup and dialog, `set device`, full-page
screenshot, recording to a 750×1334 H.264 MP4 where ffmpeg is installed and
the refusal where it is not. A killed Chromium comes back on the next verb with
its tabs. A bare Ubuntu answers the missing-libraries sentence, and `wain setup
--install browser,ffmpeg` cured it then; since #169 the server fills both
gaps itself and those rows are gone. `ssh::forward` against the VPS fetched a
page through the forwarded port (`forwards_a_real_dev_server`, ignored by
default); `finds_its_own_listener` runs the real `/proc` read on Linux. The
Browser tab's click on a remote row was type-checked, not clicked by hand.
