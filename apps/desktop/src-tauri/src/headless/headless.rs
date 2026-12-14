//! `wain browser` on a server: Chrome for Testing's `chrome-headless-shell`,
//! one process per session, driven over the DevTools pipe. The verbs are
//! `automation.rs`, shared with the Mac; this module answers the functions it
//! reads and nothing else. See HEADLESS-PLAN.md.
//!
//! **The pipe, never a debugging port.** A port on localhost is open to every
//! account on the machine and a VPS is often shared, while DevTools reads
//! files and cookies and drives the page. `--remote-debugging-pipe` is fd 3
//! in and fd 4 out, NUL-delimited JSON, and only this process holds the ends.
//! Windows has no fds to hand over, so the two handles ride the command line
//! instead (`spawn_piped`).
//!
//! **Every tab arrives through `Target.attachedToTarget`.** Auto-attach is on
//! at the browser level with `flatten`, so one pipe carries every page under
//! its own CDP session, a popup included, and each is paused until its
//! domains are enabled — or its first load's events go by unseen.
//!
//! **Its own events, never the Mac's.** A `browser_tabs` from here would
//! reach the Mac's frontend under the remote session's id, which is the key
//! the Mac's *own* tabs for that session are held under: the server's list
//! would replace the reader's strip. So the tab list goes out as
//! `server_browser_tabs` (`tabs_changed`) and the agent's marks as
//! `server_browser_driven`; the rest of what `automation.rs` emits is the
//! Mac pane's and goes nowhere. Watching and driving a tab is `live.rs`.

#[path = "../browser/automation.rs"]
pub mod automation;
#[path = "download.rs"]
mod download;
#[cfg(target_os = "linux")]
#[path = "human.rs"]
mod human;
#[path = "live.rs"]
pub mod live;
#[path = "logins.rs"]
pub(crate) mod logins;
#[path = "pack.rs"]
mod pack;

pub use download::prefetch;

/// Off Linux the reader drives the agent's own Chromium, as before #209: no
/// server there draws a display of its own.
#[cfg(not(target_os = "linux"))]
mod human {
    pub(super) enum Act {
        Move { x: f64, y: f64 },
        Button { down: bool, button: String, x: f64, y: f64, modifiers: u32 },
        Wheel { x: f64, y: f64, dx: f64, dy: f64 },
        Key { down: bool, key: String, physical: String, text: Option<String>, modifiers: u32 },
        Text(String),
    }

    pub(super) struct Left {
        pub cookies: Vec<serde_json::Value>,
    }

    pub(super) fn holds(_: &str) -> bool {
        false
    }

    pub(super) fn shows(_: i32) -> bool {
        false
    }

    pub(super) async fn open(_: &str, _: i32, _: &str, _: (u32, u32), _: u32, _: bool) -> Result<(), String> {
        Err("this server has no browser of its own for the reader".into())
    }

    pub(super) fn resize(_: &str, _: (u32, u32)) -> Result<(), String> {
        Ok(())
    }

    pub(super) fn input(_: &str, _: Vec<Act>) -> Result<(), String> {
        Err("that browser is gone".into())
    }

    pub(super) async fn nav(_: &str, _: &str, _: Option<String>) -> Result<(), String> {
        Err("that browser is gone".into())
    }

    pub(super) async fn close(_: &str) -> Option<Result<Left, String>> {
        None
    }

    pub(super) fn discard(_: &str) {}

    pub(super) fn sessions() -> Vec<String> {
        Vec::new()
    }
}

use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Write};
#[cfg(unix)]
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::sync::oneshot;

/// One tab as `automation.rs` reads it.
pub struct TabInfo {
    pub id: i32,
    pub url: String,
    pub title: String,
    pub active: bool,
    pub discarded: bool,
}

struct Tab {
    id: i32,
    session: String,
    /// The page target, once Chromium named one; `None` while discarded.
    target: Option<String>,
    /// The flattened CDP session the tab is driven through, from its attach.
    cdp: Option<String>,
    url: String,
    title: String,
    loading: bool,
    /// The tab a popup was opened from, which takes the active tab back when
    /// the popup closes: an OAuth window done with its work.
    opener: Option<i32>,
    /// A page's `alert`, `confirm` or `prompt`, held for the reader driving it:
    /// `{type, message, defaultPrompt}`. Never held while the agent drives.
    dialog: Option<Value>,
    /// The reader's drive here is on, or ended on, Google's refusal page
    /// (#209): the pane says so until the next take.
    refused: bool,
}

/// One session's Chromium.
struct Chrome {
    /// Minted per launch, so a reader outliving its process cannot touch the
    /// next one's tabs.
    generation: u64,
    out: mpsc::Sender<Vec<u8>>,
    /// Dropped with the entry, which kills the process: `kill_on_drop` moved
    /// into the task that waits on it.
    _kill: oneshot::Sender<()>,
    /// Last driven, for the discard.
    seen: Instant,
    /// Tabs asked for and not yet attached, oldest first: an attach with no
    /// opener is the oldest of them.
    creating: VecDeque<i32>,
    /// Asked to close: the pages it destroys on the way out are kept as
    /// discarded tabs, not taken for pages that closed themselves.
    closing: bool,
}

static TABS: Mutex<Vec<Tab>> = Mutex::new(Vec::new());
static ACTIVE: LazyLock<Mutex<HashMap<String, i32>>> = LazyLock::new(Default::default);
static CHROMES: LazyLock<Mutex<HashMap<String, Chrome>>> = LazyLock::new(Default::default);
static NEXT_TAB: AtomicI32 = AtomicI32::new(1);
static GENERATION: AtomicU64 = AtomicU64::new(1);
/// Ids of this module's own calls. `automation.rs` counts up from 1 under
/// the same pipe, so these start well clear of it and a reply is routed by
/// which side of the line its id falls.
const OWN: i32 = 1 << 30;
static NEXT_CALL: AtomicI32 = AtomicI32::new(OWN);
/// Each held with the generation it was written to, so a process exiting
/// fails its own calls and never a successor's.
static CALLS: LazyLock<Mutex<HashMap<i32, (u64, oneshot::Sender<Result<Value, String>>)>>> =
    LazyLock::new(Default::default);
/// One launch at a time, so two verbs arriving together start one Chromium.
static LAUNCH: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
/// The server is shutting down: a watched tab whose Chromium closes is not
/// woken again (`live::restart`).
static CLOSING: AtomicBool = AtomicBool::new(false);
/// This machine's Chromium answered "No usable sandbox" once; see `launch`.
static NO_SANDBOX: AtomicBool = AtomicBool::new(false);

/// The Mac's `DEFAULT_VIEWPORT`, so `snapshot` and `click` read the laptop
/// layout a screenshot shows.
const WINDOW: (u32, u32) = (1440, 900);
/// A session's browser unused this long is closed and its tabs kept by url.
/// The Mac's reason — one renderer reached 5.7GB in 20h — and a VPS has less.
const DISCARD_AFTER: Duration = Duration::from_secs(5 * 60);
const TIMEOUT: Duration = Duration::from_secs(30);

// --- What `wain browser` reads ----------------------------------------------

/// Every Chromium's profiles, headless and CEF: `browser/` in the home, so two
/// servers on two homes never share one.
pub(crate) fn browser_dir() -> PathBuf {
    crate::store::home_override()
        .unwrap_or_else(|| std::env::home_dir().unwrap_or_default().join(".wain"))
        .join("browser")
}

/// Removes a profile lock another machine left, so Chromium starts.
///
/// `SingletonLock` is a symlink naming `<host>-<pid>`. Chromium clears a dead
/// lock from its own host itself, but one naming another host it leaves, and
/// refuses the profile as in use elsewhere — which is every lock a sandbox
/// leaves behind, since a resume changes the hostname. Cleared only when no
/// process of this binary's name holds that pid here, so a Wain still running
/// across a hostname change keeps its lock.
pub(crate) fn clear_stale_lock(dir: &Path) {
    let Ok(target) = std::fs::read_link(dir.join("SingletonLock")) else { return };
    let Some((host, pid)) = target.to_str().and_then(|t| t.rsplit_once('-')) else { return };
    if host == hostname() || pid.parse().is_ok_and(holds_lock) {
        return;
    }
    eprintln!("[browser] clearing {host}'s profile lock in {}", dir.display());
    for name in ["SingletonLock", "SingletonSocket", "SingletonCookie"] {
        let _ = std::fs::remove_file(dir.join(name));
    }
}

fn hostname() -> String {
    crate::platform::hostname()
}

/// Whether `pid` is alive and, where `/proc` can say, runs this binary: a
/// resume reuses low pids, so a live pid alone is often someone else.
fn holds_lock(pid: i32) -> bool {
    // Only a pid this user may signal holds it, unlike `platform::pid_alive`:
    // after a host rename a stale lock's pid can belong to a root daemon, and
    // counting `EPERM` as alive would refuse the profile for good.
    #[cfg(unix)]
    // SAFETY: signal 0 only checks the pid.
    if pid <= 0 || unsafe { libc::kill(pid, 0) } != 0 {
        return false;
    }
    #[cfg(windows)]
    if pid <= 0 || !crate::platform::pid_alive(pid as u32) {
        return false;
    }
    let comm = |p: &str| std::fs::read_to_string(format!("/proc/{p}/comm")).ok();
    match (comm(&pid.to_string()), comm("self")) {
        (Some(theirs), Some(ours)) => theirs == ours,
        _ => true,
    }
}

fn tabs_of(session: &str) -> Vec<TabInfo> {
    let active = active_id(session);
    TABS.lock()
        .unwrap()
        .iter()
        .filter(|t| t.session == session)
        .map(|t| TabInfo {
            id: t.id,
            url: t.url.clone(),
            title: t.title.clone(),
            active: active == Some(t.id),
            discarded: t.target.is_none() && !t.loading,
        })
        .collect()
}

fn active_id(session: &str) -> Option<i32> {
    ACTIVE.lock().unwrap().get(session).copied()
}

fn set_active(session: &str, id: Option<i32>) {
    let mut active = ACTIVE.lock().unwrap();
    match id {
        Some(id) => active.insert(session.to_string(), id),
        None => active.remove(session),
    };
}

/// The page target a tab shows, while it has one.
fn target_of(tab: i32) -> Option<String> {
    TABS.lock().unwrap().iter().find(|t| t.id == tab).and_then(|t| t.target.clone())
}

/// The url the reader asked their own browser for, as the tab's.
fn moved_to(tab: i32, url: &str) {
    let session = {
        let mut tabs = TABS.lock().unwrap();
        let Some(t) = tabs.iter_mut().find(|t| t.id == tab) else { return };
        t.url = url.to_string();
        t.session.clone()
    };
    tabs_changed(&session);
}

/// The title the reader's own browser shows a tab under, from its window.
fn retitle_tab(tab: i32, title: &str) {
    // Only a title reads off the reader's own browser, which has no DevTools.
    // Judged each time, never only on a change: the agent's browser may have
    // read the same title before the take forgot the last refusal.
    let refused = google_refused_title(title);
    let session = {
        let mut tabs = TABS.lock().unwrap();
        let Some(t) = tabs.iter_mut().find(|t| t.id == tab && (t.title != title || t.refused != refused)) else { return };
        t.title = title.to_string();
        t.refused = refused;
        t.session.clone()
    };
    tabs_changed(&session);
}

/// Google's refusal page by its title, "Couldn't sign you in", with either
/// apostrophe. In English, the language this server's Chrome asks for; a page
/// in another loses the line, never the sign-in.
fn google_refused_title(title: &str) -> bool {
    title.trim().replace('\u{2019}', "'").eq_ignore_ascii_case("couldn't sign you in")
}

/// Google's refusal page by its url, where the agent's Chromium drew it: a
/// drive before the reader's own browser is on disk.
fn google_refused_url(url: &str) -> bool {
    reqwest::Url::parse(url)
        .is_ok_and(|u| u.host_str() == Some("accounts.google.com") && u.path().contains("/signin/rejected"))
}

/// A take starts a drive afresh: a refusal from the last one is not this one's.
fn forget_refusal(tab: i32) {
    if let Some(t) = TABS.lock().unwrap().iter_mut().find(|t| t.id == tab) {
        t.refused = false;
    }
}

/// Whether the session's drive ended on Google's refusal page.
pub(super) fn refused(session: &str) -> bool {
    TABS.lock().unwrap().iter().any(|t| t.session == session && t.refused)
}

fn session_of(tab: i32) -> Option<String> {
    TABS.lock().unwrap().iter().find(|t| t.id == tab).map(|t| t.session.clone())
}

fn tab_state(tab: i32) -> Option<(String, String, bool)> {
    TABS.lock()
        .unwrap()
        .iter()
        .find(|t| t.id == tab)
        .map(|t| (t.url.clone(), t.title.clone(), t.loading))
}

fn touch(tab: i32) {
    if let Some(session) = session_of(tab) {
        if let Some(chrome) = CHROMES.lock().unwrap().get_mut(&session) {
            chrome.seen = Instant::now();
        }
    }
}

/// Reopens a discarded tab on its url under the same id, launching the
/// session's Chromium first where the discard took it, and waits for the page.
async fn awake(tab: i32) -> Result<(), String> {
    let Some((session, url, live)) = TABS
        .lock()
        .unwrap()
        .iter()
        .find(|t| t.id == tab)
        .map(|t| (t.session.clone(), t.url.clone(), t.cdp.is_some() || t.loading))
    else {
        return Err(format!("tab {tab} closed"));
    };
    if live && alive(&session) {
        return Ok(());
    }
    let url = if url.is_empty() { "about:blank".to_string() } else { url };
    create_tab(&session, &url, Some(tab)).await?;
    automation::wait_loaded(tab).await
}

/// A call on one tab whose answer nobody reads, sent at once and in order:
/// the reader's input, a screencast's start and stop.
fn fire_tab(tab: i32, method: &str, params: Value) -> Result<(), String> {
    let id = NEXT_CALL.fetch_add(1, Ordering::Relaxed);
    send_cdp(tab, id, json!({ "id": id, "method": method, "params": params }))
}

fn send_cdp(tab: i32, _id: i32, mut message: Value) -> Result<(), String> {
    let (session, cdp) = TABS
        .lock()
        .unwrap()
        .iter()
        .find(|t| t.id == tab)
        .and_then(|t| Some((t.session.clone(), t.cdp.clone()?)))
        .ok_or("that tab is gone")?;
    message["sessionId"] = json!(cdp);
    write(&session, &message).map(|_| ()).map_err(|_| "that tab is gone".to_string())
}

async fn open_url(session: &str, url: String, tab: Option<i32>) -> Result<(), String> {
    if let Some(tab) = tab.filter(|&t| live(t)) {
        // An unreachable server still answers a page, Chromium's own
        // error page, as on the Mac; `errorText` is not a refusal.
        automation::cdp(tab, "Page.navigate", json!({ "url": url })).await?;
        return Ok(());
    }
    let id = create_tab(session, &url, None).await?;
    set_active(session, Some(id));
    Ok(())
}

/// Back, forward, reload or stop.
pub(super) async fn nav(tab: i32, verb: &str) -> Result<(), String> {
    match verb {
        "back" | "forward" => {
            let history = automation::cdp(tab, "Page.getNavigationHistory", json!({})).await?;
            let at = history["currentIndex"].as_i64().unwrap_or(0) + if verb == "back" { -1 } else { 1 };
            if let Some(entry) = usize::try_from(at).ok().and_then(|i| history["entries"].get(i)) {
                automation::cdp(tab, "Page.navigateToHistoryEntry", json!({ "entryId": entry["id"] })).await?;
            }
        }
        "stop" => {
            automation::cdp(tab, "Page.stopLoading", json!({})).await?;
        }
        "hard_reload" => {
            automation::cdp(tab, "Page.reload", json!({ "ignoreCache": true })).await?;
        }
        _ => {
            automation::cdp(tab, "Page.reload", json!({})).await?;
        }
    }
    Ok(())
}

/// Answers the dialog a tab holds for its driver: OK or Cancel, and a
/// prompt's text.
pub(super) fn answer_dialog(tab: i32, accept: bool, text: Option<String>) -> Result<(), String> {
    let held = TABS.lock().unwrap().iter_mut().find(|t| t.id == tab).and_then(|t| t.dialog.take());
    let Some(dialog) = held else { return Err("No dialog is open.".into()) };
    let text = text.or_else(|| dialog["defaultPrompt"].as_str().map(str::to_string)).unwrap_or_default();
    let answered = fire_tab(tab, "Page.handleJavaScriptDialog", json!({ "accept": accept, "promptText": text }));
    if let Some(session) = session_of(tab) {
        tabs_changed(&session);
    }
    answered
}

/// Every dialog a session holds, accepted as the agent's are, once its drive
/// ends: a page left on one would block the agent's next look.
pub(super) fn release_dialogs(session: &str) {
    let held: Vec<i32> = TABS.lock().unwrap().iter().filter(|t| t.session == session && t.dialog.is_some()).map(|t| t.id).collect();
    for tab in held {
        let _ = answer_dialog(tab, true, None);
    }
}

async fn close_tab(session: &str, id: i32) -> Result<(), String> {
    let target = TABS
        .lock()
        .unwrap()
        .iter()
        .find(|t| t.id == id && t.session == session)
        .map(|t| t.target.clone())
        .ok_or_else(|| format!("no tab {id}"))?;
    remove_tab(session, id);
    if let Some(target) = target {
        let _ = call(session, None, "Target.closeTarget", json!({ "targetId": target })).await;
    }
    Ok(())
}

async fn activate_tab(session: &str, id: i32) -> Result<(), String> {
    if session_of(id).as_deref() == Some(session) {
        set_active(session, Some(id));
    }
    Ok(())
}

/// CSS `zoom` on the document. ponytail: resets on navigation, where the
/// Mac's level is kept per host; CDP exposes no browser zoom to set instead.
async fn set_zoom(tab: i32, percent: u32) -> Result<(), String> {
    let zoom = percent as f64 / 100.0;
    automation::eval(tab, &format!("document.documentElement.style.zoom = '{zoom}'; true")).await?;
    Ok(())
}

/// Nothing to bring out of hiding: focus is emulated from the attach, so
/// every page takes input as the focused one would.
async fn reveal_for_input(_tab: i32) -> Result<(), String> {
    Ok(())
}

fn relayout() -> Result<(), String> {
    Ok(())
}

/// No pane to cover. Still numbered, since a recording's number is what
/// `film` checks it is still running for.
async fn cover(_session: &str, _tab: i32) -> u64 {
    static SHOT: AtomicU64 = AtomicU64::new(0);
    SHOT.fetch_add(1, Ordering::Relaxed) + 1
}

async fn uncover(_session: &str, _shot: u64) {}

/// Only the agent's marks leave, renamed: the pane they were made for is the
/// Mac's, keyed by the same session id. A mark is also the agent moving to
/// another tab, which the tab list says.
fn emit(event: &str, payload: Value) {
    if event == "browser_driven" {
        crate::serve::HUB.publish("server_browser_driven", &payload);
        if let Some(session) = payload["sessionId"].as_str() {
            tabs_changed(session);
        }
    }
}

/// A session's server tabs as clients read them, with the agent's tab and who
/// drives.
pub(crate) fn tabs_payload(session: &str) -> Value {
    let tabs: Vec<Value> = TABS
        .lock()
        .unwrap()
        .iter()
        .filter(|t| t.session == session)
        .map(|t| {
            json!({
                "id": t.id,
                "url": t.url,
                "title": t.title,
                "loading": t.loading,
                "discarded": t.target.is_none() && !t.loading && !human::shows(t.id),
                "opener": t.opener,
                "dialog": t.dialog,
                "googleRefused": t.refused,
            })
        })
        .collect();
    json!({
        "sessionId": session,
        "tabs": tabs,
        "agentTab": automation::agent_tab(session),
        "driver": live::driver_of(session),
    })
}

/// Tells every client a session's server tabs moved, where they did.
fn tabs_changed(session: &str) {
    static SENT: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(Default::default);
    let payload = tabs_payload(session);
    let text = payload.to_string();
    {
        let mut sent = SENT.lock().unwrap();
        if sent.get(session) == Some(&text) {
            return;
        }
        if payload["tabs"].as_array().is_some_and(|t| t.is_empty()) && payload["driver"].is_null() {
            sent.remove(session);
        } else {
            sent.insert(session.to_string(), text);
        }
    }
    crate::serve::HUB.publish(live::TABS_EVENT, &payload);
}

// --- The session's Chromium -------------------------------------------------

fn alive(session: &str) -> bool {
    CHROMES.lock().unwrap().contains_key(session)
}

/// Every session whose Chromium is running.
fn running() -> Vec<String> {
    CHROMES.lock().unwrap().keys().cloned().collect()
}

fn live(tab: i32) -> bool {
    TABS.lock().unwrap().iter().any(|t| t.id == tab && t.cdp.is_some())
}

/// Writes one message to the session's Chromium and answers which launch of
/// it took the message.
fn write(session: &str, message: &Value) -> Result<u64, ()> {
    let mut bytes = serde_json::to_vec(message).map_err(|_| ())?;
    bytes.push(0);
    let chromes = CHROMES.lock().unwrap();
    let chrome = chromes.get(session).ok_or(())?;
    chrome.out.send(bytes).map_err(|_| ())?;
    Ok(chrome.generation)
}

/// One call of this module's own, answered through `CALLS`.
async fn call(session: &str, cdp: Option<&str>, method: &str, params: Value) -> Result<Value, String> {
    let id = NEXT_CALL.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = oneshot::channel();
    let mut message = json!({ "id": id, "method": method, "params": params });
    if let Some(cdp) = cdp {
        message["sessionId"] = json!(cdp);
    }
    // Filed before the write, under the launch it goes to, so neither a quick
    // reply nor a quick exit can land before the entry does.
    let generation = CHROMES.lock().unwrap().get(session).map(|c| c.generation);
    let Some(generation) = generation else { return Err("Chromium is not running".into()) };
    CALLS.lock().unwrap().insert(id, (generation, tx));
    if write(session, &message).is_err() {
        CALLS.lock().unwrap().remove(&id);
        return Err("Chromium is not running".into());
    }
    match tokio::time::timeout(TIMEOUT, rx).await {
        Ok(Ok(reply)) => reply,
        Ok(Err(_)) => Err("Chromium exited before answering".into()),
        Err(_) => {
            CALLS.lock().unwrap().remove(&id);
            Err(format!("{method} timed out after {}s", TIMEOUT.as_secs()))
        }
    }
}

/// A call whose answer nobody reads — sent from the reader thread, which
/// cannot wait on one.
fn fire(session: &str, cdp: &str, method: &str, params: Value) {
    let id = NEXT_CALL.fetch_add(1, Ordering::Relaxed);
    let _ = write(session, &json!({ "id": id, "sessionId": cdp, "method": method, "params": params }));
}

/// Asks the session's Chromium for a page at `url`, as tab `id` when waking a
/// discarded one. The tab is listed at once, loading, so `new_tab` finds it
/// and `wait_loaded` waits for its page; the attach fills in the rest.
async fn create_tab(session: &str, url: &str, id: Option<i32>) -> Result<i32, String> {
    chrome_for(session).await?;
    let id = id.unwrap_or_else(|| NEXT_TAB.fetch_add(1, Ordering::SeqCst));
    {
        let mut tabs = TABS.lock().unwrap();
        match tabs.iter_mut().find(|t| t.id == id) {
            Some(t) => {
                t.loading = true;
                t.target = None;
                t.cdp = None;
            }
            None => tabs.push(Tab {
                id,
                session: session.to_string(),
                target: None,
                cdp: None,
                url: url.to_string(),
                title: String::new(),
                loading: true,
                opener: None,
                dialog: None,
                refused: false,
            }),
        }
    }
    tabs_changed(session);
    if let Some(chrome) = CHROMES.lock().unwrap().get_mut(session) {
        chrome.creating.push_back(id);
    }
    match call(session, None, "Target.createTarget", json!({ "url": url })).await {
        Ok(reply) => {
            let target = reply["targetId"].as_str().unwrap_or_default().to_string();
            if let Some(t) = TABS.lock().unwrap().iter_mut().find(|t| t.id == id) {
                t.target.get_or_insert(target);
            }
            Ok(id)
        }
        Err(e) => {
            if let Some(chrome) = CHROMES.lock().unwrap().get_mut(session) {
                chrome.creating.retain(|&c| c != id);
            }
            if let Some(t) = TABS.lock().unwrap().iter_mut().find(|t| t.id == id) {
                t.loading = false;
            }
            tabs_changed(session);
            Err(format!("Chromium did not open a tab: {e}"))
        }
    }
}

/// Takes a tab's entry out. The active tab passes to the popup's opener where
/// it is still open, else to the last one left, the Mac's rule.
fn remove_tab(session: &str, id: i32) {
    // Before the entry goes, so it can still read the page the tab ended on.
    automation::forget(id);
    live::tab_closed(id);
    let remaining = {
        let mut tabs = TABS.lock().unwrap();
        let opener = tabs.iter().find(|t| t.id == id).and_then(|t| t.opener);
        tabs.retain(|t| t.id != id);
        opener
            .filter(|o| tabs.iter().any(|t| t.id == *o))
            .or_else(|| tabs.iter().rev().find(|t| t.session == session).map(|t| t.id))
    };
    if active_id(session) == Some(id) {
        set_active(session, remaining);
    }
    tabs_changed(session);
    if remaining.is_none() {
        live::no_tabs_left(session);
    }
}

/// The session's Chromium, launched if it is not running.
async fn chrome_for(session: &str) -> Result<(), String> {
    if alive(session) {
        return Ok(());
    }
    // The id names the profile directory.
    if session.is_empty() || !session.chars().all(|c| c.is_ascii_hexdigit() || c == '-') {
        return Err(format!("{session:?} is not a session id"));
    }
    let _held = LAUNCH.lock().await;
    if alive(session) {
        return Ok(());
    }
    // One profile, one Chromium: the reader's own holds it until they are done.
    if human::holds(session) {
        return Err(live::STILL_DRIVING.into());
    }
    let browser = download::browser().await?;
    start_sweep();
    // Chromium refuses to run as root with its sandbox, and a non-root user on
    // Ubuntu 23.10+ is refused the user namespaces it needs by AppArmor —
    // both measured on a real VPS. So the sandbox is tried where it can work
    // and dropped, once and for the life of the process, where Chromium says
    // it cannot. Without it a renderer exploit runs as this server's user,
    // which is what the agent's own shell already is.
    let root = crate::platform::is_root();
    let sandboxed = !root && !NO_SANDBOX.load(Ordering::Relaxed);
    match launch(session, &browser, sandboxed).await {
        Err(e) if sandboxed && e.contains("No usable sandbox") => {
            eprintln!("[headless] Chromium has no usable sandbox here; running it without one");
            NO_SANDBOX.store(true, Ordering::Relaxed);
            launch(session, &browser, false).await
        }
        other => other,
    }
}

/// Starts Chromium with the DevTools pipe's far ends, answering the child
/// and this process's two ends: what Chromium reads, what it writes.
///
/// fd 3 is what Chromium reads, fd 4 what it writes. Copied clear of 3 and 4
/// first, since either end may already sit on one of them; the copies are
/// close-on-exec and the dup2'd pair is not.
#[cfg(unix)]
fn spawn_piped(
    command: &mut tokio::process::Command,
) -> Result<(tokio::process::Child, std::io::PipeWriter, std::io::PipeReader), String> {
    let (chrome_reads, to_chrome) = std::io::pipe().map_err(|e| e.to_string())?;
    let (from_chrome, chrome_writes) = std::io::pipe().map_err(|e| e.to_string())?;
    let (read_fd, write_fd) = (chrome_reads.as_raw_fd(), chrome_writes.as_raw_fd());
    command.arg("--remote-debugging-pipe");
    unsafe {
        command.pre_exec(move || {
            let r = libc::fcntl(read_fd, libc::F_DUPFD_CLOEXEC, 10);
            let w = libc::fcntl(write_fd, libc::F_DUPFD_CLOEXEC, 10);
            if r < 0 || w < 0 || libc::dup2(r, 3) < 0 || libc::dup2(w, 4) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child = command.spawn().map_err(|e| format!("could not start Chromium: {e}"))?;
    Ok((child, to_chrome, from_chrome))
}

/// Windows: Chromium takes the pipe as two inherited handles named on its
/// command line, `--remote-debugging-io-pipes=<read>,<write>`. They are made
/// inheritable for the spawn alone, but std spawns with inheritance on and
/// takes its own lock only around its stdio, so a process another thread
/// starts in that window inherits them too and can hold the pipe open past
/// Chromium. `launch` therefore watches the process itself for the exit. A
/// `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` would close the window, and std's
/// way to set one is unstable.
#[cfg(windows)]
fn spawn_piped(
    command: &mut tokio::process::Command,
) -> Result<(tokio::process::Child, std::io::PipeWriter, std::io::PipeReader), String> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT};
    let (chrome_reads, to_chrome) = std::io::pipe().map_err(|e| e.to_string())?;
    let (from_chrome, chrome_writes) = std::io::pipe().map_err(|e| e.to_string())?;
    let (r, w) = (chrome_reads.as_raw_handle(), chrome_writes.as_raw_handle());
    command.arg("--remote-debugging-pipe").arg(format!("--remote-debugging-io-pipes={},{}", r as usize, w as usize));
    let inherit = |on: bool| unsafe {
        let flag = if on { HANDLE_FLAG_INHERIT } else { 0 };
        SetHandleInformation(r, HANDLE_FLAG_INHERIT, flag) != 0 && SetHandleInformation(w, HANDLE_FLAG_INHERIT, flag) != 0
    };
    if !inherit(true) {
        return Err(format!("could not hand Chromium its pipe: {}", std::io::Error::last_os_error()));
    }
    let spawned = command.spawn();
    inherit(false);
    let child = spawned.map_err(|e| format!("could not start Chromium: {e}"))?;
    Ok((child, to_chrome, from_chrome))
}

async fn launch(session: &str, browser: &download::Browser, sandboxed: bool) -> Result<(), String> {
    let profile = browser_dir().join(session);
    std::fs::create_dir_all(&profile).map_err(|e| format!("could not create {}: {e}", profile.display()))?;
    clear_stale_lock(&profile);
    let mut command = tokio::process::Command::new(&browser.exe);
    command
        // The browser pack's library path and fonts, on this command alone:
        // set on the server, every agent's `git` would load them too. Its
        // zygote and renderers inherit them from here.
        .envs(browser.env.clone())
        .arg(format!("--user-data-dir={}", profile.display()))
        .arg(format!("--window-size={},{}", WINDOW.0, WINDOW.1))
        .args(["--no-first-run", "--no-default-browser-check", "--mute-audio"])
        // FedCM's chooser dereferences a null tab interface in embedded
        // Chromium and kills the process (#531); no dialog can be answered
        // here either, so the feature stays off, as in the CEF browser.
        .arg("--disable-features=FedCM,FedCm")
        // The cookie key in a plain file. Otherwise Chromium asks the keyring
        // for it before any request goes out, and on a server with a session
        // bus that starts gnome-keyring's unlock prompt, which nobody answers:
        // every page hung, `data:` URLs alone loading (#1317). The Mac's
        // Keychain asks the same way. A profile is per session and throwaway.
        .args(["--password-store=basic", "--use-mock-keychain"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if !sandboxed {
        command.arg("--no-sandbox");
    }
    let (mut child, to_chrome, from_chrome) = spawn_piped(&mut command)?;

    let stderr = Arc::new(Mutex::new(String::new()));
    if let Some(mut pipe) = child.stderr.take() {
        let stderr = stderr.clone();
        tokio::spawn(async move {
            let mut chunk = [0u8; 2048];
            while let Ok(n @ 1..) = pipe.read(&mut chunk).await {
                let mut said = stderr.lock().unwrap();
                said.push_str(&String::from_utf8_lossy(&chunk[..n]));
                if said.len() > 16384 {
                    let cut = said.len() - 8192;
                    let cut = (cut..said.len()).find(|&i| said.is_char_boundary(i)).unwrap_or(0);
                    said.drain(..cut);
                }
            }
        });
    }

    let generation = GENERATION.fetch_add(1, Ordering::Relaxed);
    let (out, outgoing) = mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut pipe = to_chrome;
        for message in outgoing {
            if pipe.write_all(&message).is_err() {
                break;
            }
        }
    });
    {
        let owner = session.to_string();
        // Entered on the reader thread, so what `dispatch` hands to
        // `crate::spawn` runs: a server's runtime is not global, and a task
        // spawned off it is dropped.
        let runtime = tokio::runtime::Handle::current();
        std::thread::spawn(move || {
            let _runtime = runtime.enter();
            let mut reader = BufReader::new(from_chrome);
            let mut buf = Vec::new();
            loop {
                buf.clear();
                match reader.read_until(0, &mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        if buf.last() == Some(&0) {
                            buf.pop();
                        }
                        if let Ok(message) = serde_json::from_slice::<Value>(&buf) {
                            dispatch(&owner, &message);
                        }
                    }
                }
            }
            gone(&owner, generation);
        });
    }
    // The process exiting is read off the process too, not only off the
    // pipe's EOF: on Windows a process another thread started while the
    // handles were inheritable holds the write end open, an agent's dev server
    // for hours, and a crashed Chromium then never read as gone.
    let (kill, killed) = oneshot::channel::<()>();
    {
        let owner = session.to_string();
        tokio::spawn(async move {
            tokio::select! {
                _ = child.wait() => gone(&owner, generation),
                _ = killed => {
                    let _ = child.kill().await;
                }
            }
        });
    }
    CHROMES.lock().unwrap().insert(
        session.to_string(),
        Chrome { generation, out, _kill: kill, seen: Instant::now(), creating: VecDeque::new(), closing: false },
    );

    let ready = async {
        call(session, None, "Browser.getVersion", json!({})).await?;
        // A page Chromium opened on its own would attach as a tab nobody
        // asked for.
        let targets = call(session, None, "Target.getTargets", json!({})).await?;
        for t in targets["targetInfos"].as_array().into_iter().flatten().filter(|t| t["type"] == "page") {
            call(session, None, "Target.closeTarget", json!({ "targetId": t["targetId"] })).await?;
        }
        call(session, None, "Target.setDiscoverTargets", json!({ "discover": true })).await?;
        call(
            session,
            None,
            "Target.setAutoAttach",
            json!({ "autoAttach": true, "waitForDebuggerOnStart": true, "flatten": true }),
        )
        .await?;
        // Before the first tab, so its first request carries them.
        logins::restore(session).await;
        Ok::<_, String>(())
    }
    .await;
    if let Err(e) = ready {
        CHROMES.lock().unwrap().remove(session);
        // The stderr reader may still hold the last chunk.
        tokio::time::sleep(Duration::from_millis(100)).await;
        let said = stderr.lock().unwrap().clone();
        let why = said
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .find(|l| l.contains("FATAL") || l.contains("ERROR") || l.contains("error while loading"))
            .or_else(|| said.lines().map(str::trim).filter(|l| !l.is_empty()).last())
            .map(str::to_string)
            .unwrap_or(e);
        return Err(format!("Chromium did not start: {why}"));
    }
    Ok(())
}

/// The reader reached the end of the pipe: Chromium exited. Its tabs are kept
/// as discarded, so a crash costs the page state and nothing an agent holds an
/// id to. A process already replaced or closed is left alone.
fn gone(session: &str, generation: u64) {
    let ours = {
        let mut chromes = CHROMES.lock().unwrap();
        let ours = chromes.get(session).is_some_and(|c| c.generation == generation);
        if ours {
            chromes.remove(session);
        }
        ours
    };
    if ours {
        eprintln!("[headless] Chromium for {session} exited");
        // No clean close read its cookies, so nothing merges back (#529).
        logins::take_baseline(session);
        discard_tabs(session);
        let ids: Vec<i32> = tabs_of(session).iter().map(|t| t.id).collect();
        // As a tab closing would: a recording stops filming a page that is
        // gone and keeps its frames for `record stop`.
        for &id in &ids {
            automation::forget(id);
        }
        // A tab someone watches wakes again, on a Chromium of its own.
        live::restart(&ids);
    }
    let mut calls = CALLS.lock().unwrap();
    let dead: Vec<i32> = calls.iter().filter(|(_, (g, _))| *g == generation).map(|(id, _)| *id).collect();
    for id in dead {
        if let Some((_, tx)) = calls.remove(&id) {
            let _ = tx.send(Err("Chromium exited".into()));
        }
    }
}

fn discard_tabs(session: &str) {
    for t in TABS.lock().unwrap().iter_mut().filter(|t| t.session == session) {
        t.target = None;
        t.cdp = None;
        t.loading = false;
    }
    tabs_changed(session);
}

/// One message off the pipe. A reply goes to whoever asked; an event updates
/// the tab it names.
fn dispatch(session: &str, message: &Value) {
    if let Some(id) = message["id"].as_i64() {
        let id = id as i32;
        let reply = match message.get("error") {
            Some(e) => Err(e["message"].as_str().unwrap_or("the page refused the command").to_string()),
            None => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
        };
        if id >= OWN {
            if let Some((_, tx)) = CALLS.lock().unwrap().remove(&id) {
                let _ = tx.send(reply);
            } else if let Some(info) = reply.ok().and_then(|r| r.get("targetInfo").cloned()) {
                retitle(&info, live::driven(session));
                tabs_changed(session);
            }
        } else if let Some(tab) = message["sessionId"].as_str().and_then(tab_by_cdp) {
            automation::answer(tab, id, reply);
        }
        return;
    }
    let params = &message["params"];
    let tab = message["sessionId"].as_str().and_then(tab_by_cdp);
    match message["method"].as_str().unwrap_or_default() {
        "Target.attachedToTarget" => attached(session, params),
        "Target.targetInfoChanged" => {
            retitle(&params["targetInfo"], live::driven(session));
            tabs_changed(session);
        }
        "Page.screencastFrame" => {
            if let (Some(tab), Some(cdp)) = (tab, message["sessionId"].as_str()) {
                live::frame(session, cdp, tab, params);
            }
        }
        // The page closed itself: `window.close()`, a popup done with OAuth.
        "Target.targetDestroyed" => {
            if CHROMES.lock().unwrap().get(session).is_none_or(|c| c.closing) {
                return;
            }
            let target = params["targetId"].as_str();
            let id = TABS.lock().unwrap().iter().find(|t| t.target.as_deref() == target && t.cdp.is_some()).map(|t| t.id);
            if let Some(id) = id {
                remove_tab(session, id);
            }
        }
        // The main frame's id is its target's.
        "Page.frameStartedLoading" | "Page.frameStoppedLoading" | "Page.loadEventFired" => {
            let started = message["method"] == "Page.frameStartedLoading";
            let frame = params["frameId"].as_str();
            let target = {
                let mut tabs = TABS.lock().unwrap();
                let Some(t) = tabs.iter_mut().find(|t| Some(t.id) == tab) else { return };
                if frame.is_some() && frame != t.target.as_deref() {
                    return;
                }
                t.loading = started;
                t.target.clone()
            };
            tabs_changed(session);
            // `targetInfoChanged` lands as the navigation commits, before the
            // page has a `<title>`, and nothing announces one later — so it is
            // asked for once the page has loaded, the reply read in the `id`
            // arm above.
            if message["method"] == "Page.loadEventFired" {
                if let Some(target) = target {
                    let id = NEXT_CALL.fetch_add(1, Ordering::Relaxed);
                    let _ = write(session, &json!({ "id": id, "method": "Target.getTargetInfo", "params": { "targetId": target } }));
                }
            }
        }
        // A main-frame document committing, a back/forward cache restore
        // included; same-document moves are `navigatedWithinDocument`.
        "Page.frameNavigated" => {
            if let Some(tab) = tab.filter(|_| params["frame"]["parentId"].is_null()) {
                automation::navigated(tab);
            }
        }
        "Runtime.consoleAPICalled" => {
            let Some(tab) = tab else { return };
            let text = params["args"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|a| match &a["value"] {
                    Value::String(s) => s.clone(),
                    Value::Null => a["description"].as_str().unwrap_or("undefined").to_string(),
                    v => v.to_string(),
                })
                .collect::<Vec<_>>()
                .join(" ");
            let error = matches!(params["type"].as_str(), Some("error" | "assert"));
            automation::log(tab, error, text);
        }
        "Runtime.exceptionThrown" => {
            let Some(tab) = tab else { return };
            let details = &params["exceptionDetails"];
            let text = details["exception"]["description"]
                .as_str()
                .or_else(|| details["text"].as_str())
                .unwrap_or("uncaught exception");
            automation::log(tab, true, text.to_string());
        }
        // An open dialog blocks every `Runtime.evaluate` until answered. A
        // reader driving answers it; otherwise nobody is there to.
        "Page.javascriptDialogOpening" => {
            let (Some(tab), Some(cdp)) = (tab, message["sessionId"].as_str()) else { return };
            let kind = params["type"].as_str().unwrap_or("dialog");
            let text = params["message"].as_str().unwrap_or("");
            if live::driven(session) {
                automation::log(tab, false, format!("[{kind}] {text} (shown to the user)"));
                let dialog = json!({ "type": kind, "message": text, "defaultPrompt": params["defaultPrompt"] });
                if let Some(t) = TABS.lock().unwrap().iter_mut().find(|t| t.id == tab) {
                    t.dialog = Some(dialog);
                }
                tabs_changed(session);
            } else {
                automation::log(tab, false, format!("[{kind}] {text} (accepted)"));
                fire(session, cdp, "Page.handleJavaScriptDialog", json!({ "accept": true, "promptText": params["defaultPrompt"] }));
            }
        }
        "Page.javascriptDialogClosed" => {
            let Some(tab) = tab else { return };
            let held = TABS.lock().unwrap().iter_mut().find(|t| t.id == tab).and_then(|t| t.dialog.take()).is_some();
            if held {
                tabs_changed(session);
            }
        }
        _ => {}
    }
}

/// A target's url and title onto the tab showing it.
fn retitle(info: &Value, driven: bool) {
    let Some(target) = info["targetId"].as_str() else { return };
    if let Some(t) = TABS.lock().unwrap().iter_mut().find(|t| t.target.as_deref() == Some(target)) {
        t.url = info["url"].as_str().unwrap_or_default().to_string();
        t.title = info["title"].as_str().unwrap_or_default().to_string();
        if driven {
            t.refused = google_refused_url(&t.url);
        }
    }
}

fn tab_by_cdp(cdp: &str) -> Option<i32> {
    TABS.lock().unwrap().iter().find(|t| t.cdp.as_deref() == Some(cdp)).map(|t| t.id)
}

/// A target paused on its start: a page is filed as a tab — the one asked for,
/// or a popup of its own — its domains enabled, and it is let go.
fn attached(session: &str, params: &Value) {
    let Some(cdp) = params["sessionId"].as_str() else { return };
    let info = &params["targetInfo"];
    if info["type"] != "page" {
        fire(session, cdp, "Runtime.runIfWaitingForDebugger", json!({}));
        return;
    }
    let target = info["targetId"].as_str().unwrap_or_default().to_string();
    let opener_target = info["openerId"].as_str();
    let popup = opener_target.is_some();
    let id = {
        let mut chromes = CHROMES.lock().unwrap();
        let creating = chromes.get_mut(session).map(|c| &mut c.creating);
        let mut tabs = TABS.lock().unwrap();
        let known = tabs.iter().find(|t| t.target.as_deref() == Some(target.as_str())).map(|t| t.id);
        let opener = opener_target.and_then(|o| tabs.iter().find(|t| t.target.as_deref() == Some(o)).map(|t| t.id));
        let id = match (known, creating) {
            (Some(id), Some(creating)) => {
                creating.retain(|&c| c != id);
                Some(id)
            }
            (Some(id), None) => Some(id),
            (None, Some(creating)) if !popup => creating.pop_front(),
            _ => None,
        };
        let id = id.unwrap_or_else(|| {
            let id = NEXT_TAB.fetch_add(1, Ordering::SeqCst);
            tabs.push(Tab {
                id,
                session: session.to_string(),
                target: None,
                cdp: None,
                url: String::new(),
                title: String::new(),
                loading: true,
                opener,
                dialog: None,
                refused: false,
            });
            id
        });
        if let Some(t) = tabs.iter_mut().find(|t| t.id == id) {
            t.target = Some(target);
            t.cdp = Some(cdp.to_string());
            t.url = info["url"].as_str().unwrap_or_default().to_string();
            t.title = info["title"].as_str().unwrap_or_default().to_string();
        }
        id
    };
    // A popup is the tab the page just opened, as on the Mac.
    if popup {
        set_active(session, Some(id));
    }
    for (method, params) in [
        ("Page.enable", json!({})),
        ("Runtime.enable", json!({})),
        ("Emulation.setFocusEmulationEnabled", json!({ "enabled": true })),
        ("Runtime.runIfWaitingForDebugger", json!({})),
    ] {
        fire(session, cdp, method, params);
    }
    tabs_changed(session);
    // A new target has no screencast, so one watched since before it attached
    // (a wake, a relaunch) starts again.
    live::restart(&[id]);
}

/// Every minute, closes the Chromium of each session unused for
/// `DISCARD_AFTER`. Not while recording, being driven or mid-screenshot.
fn start_sweep() {
    static STARTED: AtomicBool = AtomicBool::new(false);
    if STARTED.swap(true, Ordering::Relaxed) {
        return;
    }
    crate::spawn(async {
        loop {
            tokio::time::sleep(Duration::from_secs(60)).await;
            live::release_orphans().await;
            if automation::capturing() {
                continue;
            }
            let idle: Vec<String> = CHROMES
                .lock()
                .unwrap()
                .iter()
                .filter(|(_, c)| c.seen.elapsed() >= DISCARD_AFTER)
                .map(|(s, _)| s.clone())
                .collect();
            for session in idle {
                let recording = tabs_of(&session).iter().any(|t| automation::parked(t.id).is_some());
                if recording || automation::driving(&session) || live::busy(&session) {
                    continue;
                }
                eprintln!("[headless] closing Chromium for {session}, unused for {}m", DISCARD_AFTER.as_secs() / 60);
                close_chrome(&session).await;
            }
        }
    });
}

/// How long a closing Chromium may take to exit before it is killed.
const CLOSE_WAIT: Duration = Duration::from_secs(5);

/// Closes a session's Chromium cleanly, its tabs kept as discarded: its
/// cookies saved first, since one with no expiry dies with the process, then
/// `Browser.close`, waited out, so Chromium flushes its own cookie writes —
/// a kill can lose them.
async fn close_chrome(session: &str) {
    let Some(generation) = CHROMES.lock().unwrap().get_mut(session).map(|c| {
        c.closing = true;
        c.generation
    }) else {
        return;
    };
    match logins::all(session).await {
        Ok(cookies) => {
            if let Err(e) = logins::keep_own(session, &cookies) {
                eprintln!("[headless] could not keep {session}'s cookies: {e}");
            }
            // What browsing refreshed goes back to the jar (#529), from the
            // cookies it started with: the profile may settle next.
            logins::merge_on_close(session, &cookies);
        }
        Err(e) => eprintln!("[headless] could not keep {session}'s cookies: {e}"),
    }
    let _ = tokio::time::timeout(CLOSE_WAIT, call(session, None, "Browser.close", json!({}))).await;
    let start = Instant::now();
    let running = || CHROMES.lock().unwrap().get(session).is_some_and(|c| c.generation == generation);
    while running() && start.elapsed() < CLOSE_WAIT {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    // Still there: killed, as dropping the entry does.
    if running() {
        CHROMES.lock().unwrap().remove(session);
        discard_tabs(session);
    }
}

/// Closes every session's Chromium cleanly, for the server's own shutdown. A
/// reader driving one has their login kept first, since the drive and what
/// it began with live only in this process.
pub async fn close_all() {
    CLOSING.store(true, Ordering::Relaxed);
    let mut sessions = running();
    // A reader signing in has no agent's Chromium running, only their own.
    for session in human::sessions() {
        if !sessions.contains(&session) {
            sessions.push(session);
        }
    }
    let closing = sessions.into_iter().map(|session| async move {
        if live::driven(&session) {
            live::save_login(&session).await;
        }
        close_chrome(&session).await;
    });
    futures_util::future::join_all(closing).await;
}

/// Closes a session's Chromium and forgets its tabs, for settle and delete.
pub fn close_session(session: &str) {
    automation::drop_recording(session);
    human::discard(session);
    CHROMES.lock().unwrap().remove(session);
    let ids: Vec<i32> = TABS.lock().unwrap().iter().filter(|t| t.session == session).map(|t| t.id).collect();
    TABS.lock().unwrap().retain(|t| t.session != session);
    for &id in &ids {
        automation::forget(id);
    }
    live::forget_session(session, &ids);
    set_active(session, None);
    tabs_changed(session);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Google's refusal page, by the title the reader's own browser shows and
    /// the url the agent's Chromium reads, as seen in #209's repro.
    #[test]
    fn google_s_refusal_page_is_known_by_title_and_url() {
        assert!(google_refused_title("Couldn\u{2019}t sign you in"));
        assert!(google_refused_title("Couldn't sign you in"));
        assert!(!google_refused_title("Sign in - Google Accounts"));
        assert!(google_refused_url(
            "https://accounts.google.com/v3/signin/rejected?continue=https%3A%2F%2Faccounts.google.com%2F&dsh=S1&epd=Ae"
        ));
        assert!(!google_refused_url("https://accounts.google.com/v3/signin/identifier?continue=x"));
        assert!(!google_refused_url("https://evil.example/accounts.google.com/v3/signin/rejected"));
    }
}
