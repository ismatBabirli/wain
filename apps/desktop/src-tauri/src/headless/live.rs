//! A server session's browser watched and driven over the serve connection
//! (#168): each tab's screencast fanned out to whoever watches it, the
//! reader's mouse and keys while they drive, and the one-driver rule that
//! holds the agent off meanwhile. The wire is in HEADLESS-PLAN.md.
//!
//! **One screencast per tab, one slot per watcher.** Chromium's frames are
//! acked to it as they arrive, so it never waits on a client. Each watching
//! connection keeps the newest frame per tab and is sent it only once it has
//! acked the last one it painted: a slow client drops frames rather than
//! queueing them, and never holds back Chromium or another watcher.
//!
//! **Input is never logged.** A password rides these messages, so nothing
//! here writes one to stderr, the session log or `parse_failures.jsonl`, and
//! the CDP replies to input are read by nobody.
//!
//! **A drive on Linux is in the reader's own browser** (#209, `human.rs`):
//! Google refuses a sign-in from a Chromium under DevTools. A take closes the
//! agent's and opens a full Chrome with none on the same page and profile;
//! its frames and the reader's input go through its display instead of CDP,
//! and Done reads its cookies back for the jar. Where that browser cannot
//! start (still downloading, not Linux) the drive is the agent's Chromium's,
//! as before.

use super::{automation, human, logins};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};
use tokio_tungstenite::tungstenite::Bytes;

/// The first byte of a frame's binary message. Never the first byte of a raw
/// deflate stream — its block type bits read `11`, which deflate reserves —
/// so a client tells a frame from the deflated JSON `serve.rs` also sends as
/// binary by this byte alone.
pub const FRAME_TAG: u8 = 0xFE;

/// What the serve connection hands to this module rather than `dispatch`:
/// they name the connection, and input must reach the page in the order it
/// was sent.
pub const COMMANDS: &[&str] = &[
    "server_browser_tabs",
    "server_browser_open",
    "server_browser_close",
    "server_browser_watch",
    "server_browser_unwatch",
    "server_browser_take",
    "server_browser_resize",
    "server_browser_input",
    "server_browser_selection",
    "server_browser_done",
    "server_browser_nav",
    "server_browser_dialog",
    "server_browser_setup",
    "server_browser_setup_retry",
];

/// The event every client hears when a session's server tabs or driver
/// change. Its own name, never `browser_tabs`: the Mac's own tabs for a remote
/// session are held under that session's id, and this list would replace them.
pub const TABS_EVENT: &str = "server_browser_tabs";

/// How long an agent's verb waits on a reader driving before it gives up and
/// says so: under a harness's two-minute default for one shell command.
const DRIVE_WAIT: Duration = Duration::from_secs(90);
/// A drive whose connection closed and that no device took back is handed
/// back after this, or a reader who shut the lid mid-login would leave the
/// agent's browser held for good.
const ORPHANED: Duration = Duration::from_secs(10 * 60);

pub const USER_DROVE: &str = "The user drove this browser and is done. Nothing was done; look at the page again before acting.";
pub(super) const STILL_DRIVING: &str = "The user is driving this browser, so nothing was done. Wait for them to finish, then look at the page again.";

// --- Frames -----------------------------------------------------------------

/// One frame, ready to send: tag, header length, header, JPEG.
pub struct Frame {
    seq: u64,
    bytes: Bytes,
}

/// A connection's frames: the newest unsent one per tab it watches, and the
/// one sent and not yet acked. `ready` wakes its writer.
#[derive(Default)]
pub struct Frames {
    slots: Mutex<HashMap<i32, Slot>>,
    pub ready: tokio::sync::Notify,
}

#[derive(Default)]
struct Slot {
    latest: Option<Arc<Frame>>,
    unacked: Option<u64>,
}

impl Frames {
    fn offer(&self, tab: i32, frame: Arc<Frame>) {
        let wake = {
            let mut slots = self.slots.lock().unwrap();
            let slot = slots.entry(tab).or_default();
            slot.latest = Some(frame);
            slot.unacked.is_none()
        };
        if wake {
            self.ready.notify_one();
        }
    }

    /// The client painted frame `seq`; the tab's newest goes next.
    pub fn ack(&self, seq: u64) {
        let wake = {
            let mut slots = self.slots.lock().unwrap();
            match slots.values_mut().find(|s| s.unacked == Some(seq)) {
                Some(slot) => {
                    slot.unacked = None;
                    slot.latest.is_some()
                }
                None => false,
            }
        };
        if wake {
            self.ready.notify_one();
        }
    }

    /// Every frame that may go out now, each marked as awaiting its ack.
    pub fn take(&self) -> Vec<Bytes> {
        let mut slots = self.slots.lock().unwrap();
        let mut out = Vec::new();
        for slot in slots.values_mut().filter(|s| s.unacked.is_none()) {
            if let Some(frame) = slot.latest.take() {
                slot.unacked = Some(frame.seq);
                out.push(frame.bytes.clone());
            }
        }
        out
    }

    fn drop_tab(&self, tab: i32) {
        self.slots.lock().unwrap().remove(&tab);
    }
}

/// Splits a frame message into its header and its JPEG, as a client reads it.
pub fn read_frame(bytes: &[u8]) -> Option<(Value, &[u8])> {
    let (&tag, rest) = bytes.split_first()?;
    let len = u32::from_be_bytes(rest.get(..4)?.try_into().ok()?) as usize;
    let header = rest.get(4..4 + len)?;
    (tag == FRAME_TAG).then_some(())?;
    Some((serde_json::from_slice(header).ok()?, &rest[4 + len..]))
}

fn frame_bytes(header: &Value, jpeg: &[u8]) -> Bytes {
    let header = header.to_string();
    let mut bytes = Vec::with_capacity(5 + header.len() + jpeg.len());
    bytes.push(FRAME_TAG);
    bytes.extend_from_slice(&(header.len() as u32).to_be_bytes());
    bytes.extend_from_slice(header.as_bytes());
    bytes.extend_from_slice(jpeg);
    bytes.into()
}

struct Watch {
    connection: u64,
    frames: Arc<Frames>,
    /// The device pixels the client draws the page in, at most.
    max: Option<(u32, u32)>,
    quality: u8,
}

/// What a tab's screencast was started with: the largest any watcher asked
/// for, and the best quality.
#[derive(Clone, Copy, PartialEq, Debug)]
struct Want {
    max: Option<(u32, u32)>,
    quality: u8,
}

struct Cast {
    want: Want,
    /// Kept for a watcher arriving late: a still page sends nothing.
    last: Option<Arc<Frame>>,
}

static WATCHES: LazyLock<Mutex<HashMap<i32, Vec<Watch>>>> = LazyLock::new(Default::default);
static CASTS: LazyLock<Mutex<HashMap<i32, Cast>>> = LazyLock::new(Default::default);
static SEQ: AtomicU64 = AtomicU64::new(1);

fn want(watches: &[Watch]) -> Option<Want> {
    let quality = watches.iter().map(|w| w.quality).max()?;
    // A watcher with no cap wants the page's own size, which caps nothing.
    let max = watches.iter().map(|w| w.max).try_fold((0, 0), |(w, h), m| m.map(|(mw, mh)| (w.max(mw), h.max(mh))));
    Some(Want { max, quality })
}

/// One screencast frame off the pipe: acked to Chromium at once, then handed
/// to every watcher's slot.
pub(super) fn frame(session: &str, cdp: &str, tab: i32, params: &Value) {
    super::fire(session, cdp, "Page.screencastFrameAck", json!({ "sessionId": params["sessionId"] }));
    use base64::Engine;
    let Some(jpeg) = params["data"].as_str().and_then(|d| base64::engine::general_purpose::STANDARD.decode(d).ok()) else {
        return;
    };
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let header = json!({ "sessionId": session, "tab": tab, "seq": seq, "metadata": params["metadata"] });
    let frame = Arc::new(Frame { seq, bytes: frame_bytes(&header, &jpeg) });
    if let Some(cast) = CASTS.lock().unwrap().get_mut(&tab) {
        cast.last = Some(frame.clone());
    }
    for watch in WATCHES.lock().unwrap().get(&tab).into_iter().flatten() {
        watch.frames.offer(tab, frame.clone());
    }
    super::touch(tab);
}

/// The newest frame off a reader's own display, per tab, for a watcher
/// arriving late: a still page sends nothing.
static SHOWN: LazyLock<Mutex<HashMap<i32, Arc<Frame>>>> = LazyLock::new(Default::default);

/// The JPEG quality a tab's watchers asked for, the best of them.
pub(super) fn quality(tab: i32) -> u8 {
    want(WATCHES.lock().unwrap().get(&tab).map(Vec::as_slice).unwrap_or_default()).map_or(75, |w| w.quality)
}

/// One frame off the reader's own display (`human.rs`), handed to the tab's
/// watchers as a screencast frame would be. It is the whole page at `size`,
/// in CSS pixels, so the client maps input as it does for a screencast.
pub(super) fn display_frame(session: &str, tab: i32, size: (u32, u32), jpeg: Vec<u8>) {
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let metadata = json!({ "deviceWidth": size.0, "deviceHeight": size.1, "pageScaleFactor": 1, "offsetTop": 0,
                           "scrollOffsetX": 0, "scrollOffsetY": 0 });
    let header = json!({ "sessionId": session, "tab": tab, "seq": seq, "metadata": metadata });
    let frame = Arc::new(Frame { seq, bytes: frame_bytes(&header, &jpeg) });
    SHOWN.lock().unwrap().insert(tab, frame.clone());
    for watch in WATCHES.lock().unwrap().get(&tab).into_iter().flatten() {
        watch.frames.offer(tab, frame.clone());
    }
    super::touch(tab);
}

/// One at a time per tab, so a watch and an unwatch in quick succession
/// leave the screencast matching whoever watches last.
static RECONCILING: LazyLock<Mutex<HashMap<i32, Arc<tokio::sync::Mutex<()>>>>> = LazyLock::new(Default::default);

/// Starts, restarts or stops a tab's screencast to match its watchers. Not
/// while a reader's own display draws the tab: it has no screencast.
async fn reconcile(tab: i32) {
    if human::shows(tab) {
        return;
    }
    let lock = RECONCILING.lock().unwrap().entry(tab).or_default().clone();
    let _one = lock.lock().await;
    let wanted = want(WATCHES.lock().unwrap().get(&tab).map(Vec::as_slice).unwrap_or_default());
    let current = CASTS.lock().unwrap().get(&tab).map(|c| c.want);
    match (wanted, current) {
        (None, None) => {}
        (None, Some(_)) => {
            CASTS.lock().unwrap().remove(&tab);
            let _ = super::fire_tab(tab, "Page.stopScreencast", json!({}));
        }
        (Some(w), Some(c)) if w == c => {}
        (Some(w), current) => {
            // A watched tab is woken, Chromium relaunched with it if the idle
            // shutdown or a crash took it.
            if super::awake(tab).await.is_err() {
                return;
            }
            if current.is_some() {
                let _ = super::fire_tab(tab, "Page.stopScreencast", json!({}));
            }
            let mut params = json!({ "format": "jpeg", "quality": w.quality, "everyNthFrame": 1 });
            if let Some((mw, mh)) = w.max {
                params["maxWidth"] = json!(mw);
                params["maxHeight"] = json!(mh);
            }
            {
                let mut casts = CASTS.lock().unwrap();
                let last = casts.remove(&tab).and_then(|c| c.last);
                casts.insert(tab, Cast { want: w, last });
            }
            if automation::cdp(tab, "Page.startScreencast", params).await.is_err() {
                CASTS.lock().unwrap().remove(&tab);
            }
        }
    }
}

/// The tab's Chromium went or re-attached it: the screencast is gone with the
/// old target, so a watched tab starts one again.
pub(super) fn restart(tabs: &[i32]) {
    for &tab in tabs {
        CASTS.lock().unwrap().remove(&tab);
        // Its new window is at the launch size; the next input fits it again.
        for drive in DRIVES.lock().unwrap().values_mut() {
            drive.fitted.remove(&tab);
        }
        let closing = super::CLOSING.load(Ordering::Relaxed);
        if !closing && WATCHES.lock().unwrap().get(&tab).is_some_and(|w| !w.is_empty()) {
            crate::spawn(reconcile(tab));
        }
    }
}

/// A tab closed: its watchers get nothing more for it.
pub(super) fn tab_closed(tab: i32) {
    CASTS.lock().unwrap().remove(&tab);
    SHOWN.lock().unwrap().remove(&tab);
    RECONCILING.lock().unwrap().remove(&tab);
    for watch in WATCHES.lock().unwrap().remove(&tab).into_iter().flatten() {
        watch.frames.drop_tab(tab);
    }
}

/// Whether anyone watches or drives the session's browser, which keeps the
/// idle shutdown off it: a still page sends no frames to count as use.
pub(super) fn busy(session: &str) -> bool {
    if DRIVES.lock().unwrap().contains_key(session) {
        return true;
    }
    let watched: Vec<i32> = WATCHES.lock().unwrap().iter().filter(|(_, w)| !w.is_empty()).map(|(t, _)| *t).collect();
    watched.into_iter().any(|t| super::session_of(t).as_deref() == Some(session))
}

// --- Who drives --------------------------------------------------------------

/// The reader's stage: its CSS size, its device pixels per CSS pixel, and
/// whether it is a phone.
#[derive(Clone, Copy, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Metrics {
    width: u32,
    height: u32,
    #[serde(default = "one")]
    scale: f64,
    #[serde(default)]
    mobile: bool,
}

fn one() -> f64 {
    1.0
}

impl Metrics {
    fn size(self) -> (u32, u32) {
        (self.width.clamp(200, SCREEN), self.height.clamp(200, SCREEN))
    }

    /// The screen a stage's tab sits on, by its pixel ratio: 1, 2 or 3.
    fn ratio(self) -> u32 {
        self.scale.round().clamp(1.0, 3.0) as u32
    }
}

/// How large, in CSS pixels, each screen added for a pixel ratio is; a stage
/// is never larger.
const SCREEN: u32 = 4096;

/// Puts a driven tab on a screen at the reader's pixel ratio, its window at
/// the reader's size, once per drive and size.
///
/// **A window on a screen, not a metrics override.** A screencast frame is
/// drawn at the pixel ratio of the screen the tab's window is on, whatever
/// `Emulation.setDeviceMetricsOverride` says: under a 2x override on this
/// server's 1x screen the page laid out at 2x and every frame still came 1x,
/// blurred on a Retina pane. Each tab is its own window, so moving one onto a
/// screen added at 2x (`Emulation.addScreen`) sharpens that tab alone, and the
/// agent's other pages keep rendering at 1x. A phone also gets the override,
/// for `mobile`: a page reads its viewport meta only then.
async fn fit(session: &str, tab: i32) {
    // One at a time, so two takes in quick succession end on the later one's
    // stage, never on whichever window move landed last.
    static FITTING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _one = FITTING.lock().await;
    let (metrics, first) = {
        let mut drives = DRIVES.lock().unwrap();
        let Some(drive) = drives.get_mut(session) else { return };
        // The reader's own browser was opened at their size; the agent's
        // windows are not on screen meanwhile.
        if drive.human {
            return;
        }
        let Some(metrics) = drive.metrics else { return };
        // A recorded tab is laid out at the recording's size; the reader's
        // client scales it instead.
        if automation::parked(tab).is_some() || !drive.fitted.insert(tab) {
            return;
        }
        (metrics, drive.placed.insert(tab))
    };
    if first {
        in_page_selects(session, tab).await;
    }
    let (width, height) = metrics.size();
    let Ok(left) = screen_for(tab, metrics.ratio()).await else { return };
    place(session, tab, json!({ "left": left, "top": 0, "width": width, "height": height })).await;
    if metrics.mobile {
        let params = json!({ "width": width, "height": height, "deviceScaleFactor": metrics.ratio(), "mobile": true });
        let _ = automation::cdp(tab, "Emulation.setDeviceMetricsOverride", params).await;
    } else {
        // A phone's, from before a resize or a take on another device.
        let _ = automation::cdp(tab, "Emulation.clearDeviceMetricsOverride", json!({})).await;
    }
}

/// Moves and sizes the window `tab` is drawn in.
async fn place(session: &str, tab: i32, bounds: Value) {
    let Some(target) = super::target_of(tab) else { return };
    let Ok(window) = super::call(session, None, "Browser.getWindowForTarget", json!({ "targetId": target })).await else { return };
    let params = json!({ "windowId": window["windowId"], "bounds": bounds });
    let _ = super::call(session, None, "Browser.setWindowBounds", params).await;
    // A window moved to another screen sends no frame of its own until the
    // page changes, so its watchers would see the old size: measured, a
    // still page stayed at 2x after Done. A screencast started again sends one.
    if CASTS.lock().unwrap().remove(&tab).is_some() {
        let _ = super::fire_tab(tab, "Page.stopScreencast", json!({}));
        reconcile(tab).await;
    }
}

/// The left edge of this Chromium's screen at `ratio`, added the first time
/// one is asked for. The first screen is the server's own, at 1x.
async fn screen_for(tab: i32, ratio: u32) -> Result<i64, String> {
    if ratio <= 1 {
        return Ok(0);
    }
    let screens = automation::cdp(tab, "Emulation.getScreenInfos", json!({})).await?;
    let found = screens["screenInfos"].as_array().into_iter().flatten().find(|s| s["devicePixelRatio"].as_f64() == Some(ratio as f64));
    if let Some(left) = found.and_then(|s| s["left"].as_i64()) {
        return Ok(left);
    }
    // Clear of the server's own screen and of each other; sized in device pixels.
    let left = 10_000 * ratio as i64;
    let side = SCREEN * ratio;
    let params = json!({ "left": left, "top": 0, "width": side, "height": side, "devicePixelRatio": ratio });
    automation::cdp(tab, "Emulation.addScreen", params).await?;
    Ok(left)
}

/// A `<select>`'s picker drawn inside the page while a reader drives. Its
/// native popup is a window of its own: measured on Chromium 158, it is in no
/// screencast frame, and while open it takes every key, so the reader saw a
/// page that ignored them.
const IN_PAGE_SELECTS: &str = r#"(() => {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync("select, ::picker(select) { appearance: base-select; }");
  sheet.wainDrive = true;
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
})()"#;
const NATIVE_SELECTS: &str = "document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => !s.wainDrive)";

/// Puts `IN_PAGE_SELECTS` on the tab's page and every page it loads this drive.
async fn in_page_selects(session: &str, tab: i32) {
    let params = json!({ "source": IN_PAGE_SELECTS, "runImmediately": true });
    let Ok(reply) = automation::cdp(tab, "Page.addScriptToEvaluateOnNewDocument", params).await else { return };
    let Some(id) = reply["identifier"].as_str() else { return };
    if let Some(drive) = DRIVES.lock().unwrap().get_mut(session) {
        drive.selects.insert(tab, id.to_string());
    }
}

/// Puts a tab back where the agent had it: the server's own screen, at the
/// launch size, its selects native again.
async fn unfit(session: &str, tab: i32) {
    let script = DRIVES.lock().unwrap().get_mut(session).and_then(|d| d.selects.remove(&tab));
    if let Some(identifier) = script {
        let _ = automation::cdp(tab, "Page.removeScriptToEvaluateOnNewDocument", json!({ "identifier": identifier })).await;
        let _ = automation::cdp(tab, "Runtime.evaluate", json!({ "expression": NATIVE_SELECTS })).await;
    }
    if automation::parked(tab).is_some() {
        return;
    }
    let _ = automation::cdp(tab, "Emulation.clearDeviceMetricsOverride", json!({})).await;
    let (width, height) = super::WINDOW;
    place(session, tab, json!({ "left": 0, "top": 0, "width": width, "height": height })).await;
}

/// A reader driving a session's browser. The agent's verbs wait while one is.
struct Drive {
    /// Minted per take, so a device that was taken from reads it is no longer
    /// the driver.
    id: u64,
    /// Minted when the drive began and kept as it moves between devices, so a
    /// take's setup finishing late can tell its drive still stands.
    began: u64,
    /// `None` once its connection closed; `left` says when.
    connection: Option<u64>,
    left: Option<Instant>,
    device: String,
    /// The reader's stage, the tabs fitted to it, and every tab fitted to any
    /// stage this drive, which Done puts back.
    metrics: Option<Metrics>,
    fitted: HashSet<i32>,
    placed: HashSet<i32>,
    /// Each placed tab's `IN_PAGE_SELECTS` script, which Done takes off.
    selects: HashMap<i32, String>,
    /// The cookies when the drive began, read once; what changed since is the
    /// login the jar keeps.
    before: Option<Vec<Value>>,
    /// The reader drives a browser of their own (`human.rs`), not the agent's.
    human: bool,
}

static DRIVES: LazyLock<Mutex<HashMap<String, Drive>>> = LazyLock::new(Default::default);
/// Woken whenever a drive starts or ends, for the agent's verbs waiting on one.
static DRIVE_MOVED: tokio::sync::Notify = tokio::sync::Notify::const_new();
static NEXT_DRIVE: AtomicU64 = AtomicU64::new(1);

pub fn driven(session: &str) -> bool {
    DRIVES.lock().unwrap().contains_key(session)
}

/// Lets an agent's `wain browser` verb run, or holds it while a reader drives.
/// A verb that waited never acts: the page is not the one the agent last read,
/// so it is told to read it again. One already running when the reader took
/// over finishes; nothing cancels it halfway.
pub async fn agent_may_act(session: &str) -> Result<(), String> {
    if !driven(session) {
        return Ok(());
    }
    let deadline = tokio::time::Instant::now() + DRIVE_WAIT;
    loop {
        let moved = DRIVE_MOVED.notified();
        tokio::pin!(moved);
        moved.as_mut().enable();
        if !driven(session) {
            return Err(USER_DROVE.into());
        }
        if tokio::time::timeout_at(deadline, moved).await.is_err() {
            return Err(STILL_DRIVING.into());
        }
    }
}

/// The driver's connection, or why this one may not act.
fn check_driver(session: &str, connection: u64) -> Result<(), String> {
    match DRIVES.lock().unwrap().get(session) {
        Some(d) if d.connection == Some(connection) => Ok(()),
        Some(d) => Err(format!("Driving on {}. Take over first.", d.device)),
        None => Err("Take over first.".into()),
    }
}

/// Takes the session's browser for the reader on `connection`: the agent's
/// verbs wait from this moment. The last take wins, and a drive moving to
/// another device keeps what it began with, so its login is still the
/// difference since the first take. Answers this take's id and its drive's.
fn take(connection: u64, session: &str, device: String, metrics: Option<Metrics>) -> (u64, u64) {
    let id = NEXT_DRIVE.fetch_add(1, Ordering::Relaxed);
    let began = {
        let mut drives = DRIVES.lock().unwrap();
        match drives.get_mut(session) {
            Some(drive) => {
                drive.id = id;
                drive.connection = Some(connection);
                drive.left = None;
                drive.device = device;
                if metrics.is_some() {
                    drive.metrics = metrics;
                    drive.fitted.clear();
                }
                drive.began
            }
            None => {
                let drive = Drive {
                    id,
                    began: id,
                    connection: Some(connection),
                    left: None,
                    device,
                    metrics,
                    fitted: HashSet::new(),
                    placed: HashSet::new(),
                    selects: HashMap::new(),
                    before: None,
                    human: false,
                };
                drives.insert(session.to_string(), drive);
                id
            }
        }
    };
    DRIVE_MOVED.notify_waiters();
    (id, began)
}

/// A take's setup: the tab woken, and the cookies the drive starts from read
/// once, its recording held from then. Undone where it fails before the drive
/// had its cookies: nothing could save a login from that drive, and the agent
/// would sit behind it until the orphan sweep.
async fn set_up(session: &str, tab: i32, id: u64, began: u64) -> Result<(), String> {
    let setup = async {
        super::awake(tab).await?;
        let unread = DRIVES.lock().unwrap().get(session).is_some_and(|d| d.began == began && d.before.is_none());
        if unread {
            let before = logins::all(session).await?;
            let mut drives = DRIVES.lock().unwrap();
            if let Some(drive) = drives.get_mut(session).filter(|d| d.began == began) {
                drive.before.get_or_insert(before);
                // Under the lock a Done releases it under, so one landing
                // meanwhile never leaves it held. Nothing of the login is filmed.
                automation::hold_recording(session, true);
            }
        }
        Ok::<_, String>(())
    }
    .await;
    if setup.is_err() {
        let unusable = DRIVES.lock().unwrap().get(session).is_some_and(|d| d.id == id && d.before.is_none());
        if unusable {
            release(session);
        }
        super::tabs_changed(session);
    }
    setup
}

/// Moves a drive into the reader's own browser (`human.rs`), at their stage,
/// once its starting cookies are read. Where that browser cannot start, the
/// drive stays on the agent's Chromium, woken again if the attempt closed it.
async fn own_browser(session: &str, tab: i32) -> bool {
    let Some((metrics, already)) = DRIVES.lock().unwrap().get(session).map(|d| (d.metrics, d.human)) else { return false };
    if already {
        return true;
    }
    let (size, ratio, mobile) = metrics.map_or((super::WINDOW, 1, false), |m| (m.size(), m.ratio(), m.mobile));
    // A tab opened to log in ahead is taken at once, before its page has
    // committed, when its url still reads about:blank.
    let _ = tokio::time::timeout(Duration::from_secs(15), automation::wait_loaded(tab)).await;
    let Some((url, _, _)) = super::tab_state(tab) else { return false };
    let url = if url.is_empty() { "about:blank".to_string() } else { url };
    if let Err(e) = human::open(session, tab, &url, size, ratio, mobile).await {
        eprintln!("[headless] the reader drives the agent's browser: {e}");
        let _ = super::awake(tab).await;
        return false;
    }
    let mut drives = DRIVES.lock().unwrap();
    match drives.get_mut(session) {
        Some(drive) => {
            drive.human = true;
            true
        }
        // Done landed while it opened: it closes again, keeping what it can.
        None => {
            drop(drives);
            let session = session.to_string();
            crate::spawn(async move { human::close(&session).await });
            false
        }
    }
}

fn human_drive(session: &str) -> bool {
    DRIVES.lock().unwrap().get(session).is_some_and(|d| d.human)
}

/// One input as the reader's own display takes it. Keys are the CDP path's,
/// Mac chords rewritten the same way; a composition still being typed has no
/// key to press, and lands as text when it commits.
fn display_act(input: Input, mac: bool) -> Option<human::Act> {
    Some(match input {
        Input::Mouse { action: Press::Move, x, y, .. } => human::Act::Move { x, y },
        Input::Mouse { action, x, y, button, modifiers, .. } => human::Act::Button {
            down: action == Press::Down,
            button: button.unwrap_or_else(|| "left".into()),
            x,
            y,
            modifiers,
        },
        Input::Wheel { x, y, delta_x, delta_y, .. } => human::Act::Wheel { x, y, dx: delta_x, dy: delta_y },
        Input::Key { action, key, code, key_code, text, modifiers } => {
            // The key pressed, before a Mac chord renames it; a client that
            // sends no code names it by its key.
            let physical = if code.is_empty() { key.clone() } else { code.clone() };
            let (key, _, _, mut modifiers) =
                if mac { from_mac(&key, &code, key_code, modifiers) } else { (key, code, key_code, modifiers) };
            if mac && modifiers & ALT != 0 && modifiers & (CTRL | META) == 0 && text.as_deref().is_some_and(|t| !t.is_empty()) {
                modifiers &= !ALT;
            }
            human::Act::Key { down: action == KeyAction::Down, key, physical, text, modifiers }
        }
        Input::Text { text } => human::Act::Text(text),
        Input::Compose { .. } => return None,
    })
}

/// Ends the session's drive and lets the agent go. The recording is released
/// under the same lock its take holds it under.
fn release(session: &str) {
    {
        let mut drives = DRIVES.lock().unwrap();
        if drives.remove(session).is_none() {
            return;
        }
        automation::hold_recording(session, false);
    }
    // Outside the lock: answering one lists the tabs, which reads the driver.
    super::release_dialogs(session);
    DRIVE_MOVED.notify_waiters();
}

/// Hands the browser back: the reader's size off every tab it was set on, the
/// drive's cookie changes into the jar and every other running browser, then
/// the agent let go. Answers how many cookies the jar keeps.
async fn hand_back(session: &str) -> usize {
    // First: a held dialog blocks the page's `Runtime.evaluate`, which `unfit` runs.
    super::release_dialogs(session);
    let placed: Vec<i32> = DRIVES.lock().unwrap().get(session).map(|d| d.placed.iter().copied().collect()).unwrap_or_default();
    for tab in placed {
        unfit(session, tab).await;
    }
    let kept = save_login(session).await;
    release(session);
    super::tabs_changed(session);
    kept
}

/// What a drive changed in the cookies, into the jar and every other running
/// browser. Nothing where the drive's starting cookies were never read, or
/// every cookie the session had would look like the reader's login.
///
/// A drive in the reader's own browser closes it and reads what it left. That
/// browser opened from the profile, which never holds the agent's session
/// cookies, so their absence there is no sign-out and the baseline leaves
/// them out.
pub(super) async fn save_login(session: &str) -> usize {
    let Some((before, human)) = DRIVES.lock().unwrap().get(session).map(|d| (d.before.clone(), d.human)) else { return 0 };
    let Some(before) = before else { return 0 };
    let (before, after) = if human {
        let left = human::close(session).await;
        if let Some(drive) = DRIVES.lock().unwrap().get_mut(session) {
            drive.human = false;
        }
        let left = match left {
            Some(Ok(left)) => left,
            Some(Err(e)) => {
                eprintln!("[headless] could not keep the login from the reader's browser: {e}");
                return 0;
            }
            None => return 0,
        };
        (before.into_iter().filter(|c| c["session"] != true).collect(), left.cookies)
    } else {
        // Waited on until still, outside a shutdown save: a sign-in's
        // rotating cookies can land after the reader presses Done (#529).
        let read = if super::CLOSING.load(Ordering::Relaxed) {
            logins::all(session).await
        } else {
            logins::all_stable(session).await
        };
        let Ok(after) = read else { return 0 };
        (before, after)
    };
    let changes = logins::changes(&before, &after);
    if changes.is_empty() {
        return 0;
    }
    let merged = match logins::keep(&changes) {
        Ok(merged) => merged,
        Err(e) => {
            eprintln!("[headless] could not keep the login: {e}");
            return 0;
        }
    };
    logins::push(session, &merged.applied).await;
    // The baseline moves on, so a second save in one drive adds only what is new.
    if let Some(drive) = DRIVES.lock().unwrap().get_mut(session) {
        drive.before = Some(after.clone());
    }
    // And the close-merge baseline with it, by exactly what was kept, or the
    // login would merge back a second time at close, newer than a later
    // sign-out — and re-reading the profile would absorb refreshes browsing
    // made before Log in that no merge has seen. The reader-browser path's
    // cookies are not the agent profile's own, so they stay out.
    if !human {
        logins::advance_baseline(session, &merged.applied);
    }
    merged.count
}

/// The session's last tab closed. A drive is handed back, login kept: with no
/// tab left no client can show its Done, and the agent would wait behind it.
pub(super) fn no_tabs_left(session: &str) {
    if driven(session) {
        let session = session.to_string();
        crate::spawn(async move { hand_back(&session).await });
    }
}

/// Drives whose device left and never came back, handed back. From the
/// minute sweep.
pub(super) async fn release_orphans() {
    let orphans: Vec<String> = DRIVES
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, d)| d.left.is_some_and(|at| at.elapsed() >= ORPHANED))
        .map(|(s, _)| s.clone())
        .collect();
    for session in orphans {
        eprintln!("[headless] handing {session}'s browser back: its driver left {}m ago", ORPHANED.as_secs() / 60);
        hand_back(&session).await;
    }
}

/// The connection closed: its watches end, and a drive it held waits for a
/// device to take it back.
pub fn connection_closed(connection: u64) {
    let tabs: Vec<i32> = {
        let mut watches = WATCHES.lock().unwrap();
        let tabs = watches.iter().filter(|(_, w)| w.iter().any(|w| w.connection == connection)).map(|(t, _)| *t).collect();
        for list in watches.values_mut() {
            list.retain(|w| w.connection != connection);
        }
        watches.retain(|_, w| !w.is_empty());
        tabs
    };
    for tab in tabs {
        crate::spawn(reconcile(tab));
    }
    for drive in DRIVES.lock().unwrap().values_mut().filter(|d| d.connection == Some(connection)) {
        drive.connection = None;
        drive.left = Some(Instant::now());
    }
}

/// Settle or delete: the drive and every watch on the session's tabs end,
/// with nothing saved.
pub(super) fn forget_session(session: &str, tabs: &[i32]) {
    for &tab in tabs {
        tab_closed(tab);
    }
    release(session);
}

/// The `driver` a tab list carries.
pub(super) fn driver_of(session: &str) -> Value {
    match DRIVES.lock().unwrap().get(session) {
        Some(d) => json!({ "id": d.id, "device": d.device, "connected": d.connection.is_some() }),
        None => Value::Null,
    }
}

// --- Input --------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Input {
    Mouse {
        action: Press,
        x: f64,
        y: f64,
        #[serde(default)]
        button: Option<String>,
        #[serde(default)]
        buttons: u32,
        #[serde(default)]
        click_count: u32,
        #[serde(default)]
        modifiers: u32,
    },
    Wheel {
        x: f64,
        y: f64,
        #[serde(default)]
        delta_x: f64,
        #[serde(default)]
        delta_y: f64,
        #[serde(default)]
        modifiers: u32,
    },
    Key {
        action: KeyAction,
        key: String,
        #[serde(default)]
        code: String,
        #[serde(default)]
        key_code: u32,
        #[serde(default)]
        text: Option<String>,
        #[serde(default)]
        modifiers: u32,
    },
    /// Typed or pasted text, a phone keyboard's included.
    Text { text: String },
    /// An input method's text still being composed.
    Compose {
        text: String,
        #[serde(default)]
        selection_start: u32,
        #[serde(default)]
        selection_end: u32,
    },
}

#[derive(Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
enum Press {
    Down,
    Up,
    Move,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
enum KeyAction {
    Down,
    Up,
}

const ALT: u32 = 1;
const CTRL: u32 = 2;
const META: u32 = 4;
const SHIFT: u32 = 8;

/// A key as a Mac sends it, rewritten to what does the same thing in this
/// server's Chromium off a Mac: ⌘ for Ctrl on the editing chords Blink maps
/// there (select all, copy, cut, paste, undo, redo), ⌘ and ⌥ arrows for line
/// and word moves. Everything else as it came.
fn from_mac(key: &str, code: &str, key_code: u32, modifiers: u32) -> (String, String, u32, u32) {
    if cfg!(target_os = "macos") {
        return (key.into(), code.into(), key_code, modifiers);
    }
    let shift = modifiers & SHIFT;
    let unchanged = (key.into(), code.into(), key_code, modifiers);
    let named = |key: &str, code: &str, vk: u32, mods: u32| (key.to_string(), code.to_string(), vk, mods | shift);
    if modifiers & META != 0 && modifiers & (CTRL | ALT) == 0 {
        return match key {
            "ArrowLeft" => named("Home", "Home", 36, 0),
            "ArrowRight" => named("End", "End", 35, 0),
            "ArrowUp" => named("Home", "Home", 36, CTRL),
            "ArrowDown" => named("End", "End", 35, CTRL),
            k if k.len() == 1 && "acxvzy".contains(k.to_ascii_lowercase().as_str()) => {
                (key.into(), code.into(), key_code, (modifiers & !META) | CTRL)
            }
            _ => unchanged,
        };
    }
    if modifiers & ALT != 0 && modifiers & (CTRL | META) == 0 {
        return match key {
            "ArrowLeft" | "ArrowRight" | "Backspace" | "Delete" => (key.into(), code.into(), key_code, (modifiers & !ALT) | CTRL),
            _ => unchanged,
        };
    }
    unchanged
}

/// `Input.dispatchKeyEvent`'s params for one key. A key with text types it,
/// as a real keyboard does, so a code box that jumps to its next digit on
/// keydown works; a chord carries no text, since ⌘A must select, not type.
fn key_params(action: KeyAction, key: &str, code: &str, key_code: u32, text: Option<&str>, modifiers: u32, mac: bool) -> Value {
    let (key, code, key_code, mut modifiers) =
        if mac { from_mac(key, code, key_code, modifiers) } else { (key.into(), code.into(), key_code, modifiers) };
    // ⌥ on a Mac types characters of its own (⌥2 is ™); the text is the key's.
    if mac && modifiers & ALT != 0 && modifiers & (CTRL | META) == 0 && text.is_some_and(|t| !t.is_empty()) {
        modifiers &= !ALT;
    }
    let text = match (key.as_str(), text) {
        // Without it Enter types nothing and submits no form.
        ("Enter", None | Some("")) => Some("\r".to_string()),
        (_, Some(t)) if !t.is_empty() => Some(t.to_string()),
        _ => None,
    }
    .filter(|_| modifiers & (CTRL | META | ALT) == 0);
    let mut params = json!({
        "key": key,
        "code": code,
        "windowsVirtualKeyCode": key_code,
        "nativeVirtualKeyCode": key_code,
        "modifiers": modifiers,
    });
    params["type"] = json!(match (action, &text) {
        (KeyAction::Up, _) => "keyUp",
        (KeyAction::Down, Some(_)) => "keyDown",
        (KeyAction::Down, None) => "rawKeyDown",
    });
    if let (KeyAction::Down, Some(text)) = (action, text) {
        params["text"] = json!(text);
        params["unmodifiedText"] = json!(text);
    }
    params
}

/// One input as the CDP call carrying it.
fn cdp_input(input: Input, mac: bool) -> (&'static str, Value) {
    match input {
        Input::Mouse { action, x, y, button, buttons, click_count, modifiers } => {
            let kind = match action {
                Press::Down => "mousePressed",
                Press::Up => "mouseReleased",
                Press::Move => "mouseMoved",
            };
            let button = button.unwrap_or_else(|| if action == Press::Move { "none".into() } else { "left".into() });
            let clicks = if action == Press::Move { click_count } else { click_count.max(1) };
            let params = json!({ "type": kind, "x": x, "y": y, "button": button, "buttons": buttons,
                                 "clickCount": clicks, "modifiers": modifiers, "pointerType": "mouse" });
            ("Input.dispatchMouseEvent", params)
        }
        Input::Wheel { x, y, delta_x, delta_y, modifiers } => {
            let params = json!({ "type": "mouseWheel", "x": x, "y": y, "deltaX": delta_x, "deltaY": delta_y, "modifiers": modifiers });
            ("Input.dispatchMouseEvent", params)
        }
        Input::Key { action, key, code, key_code, text, modifiers } => {
            ("Input.dispatchKeyEvent", key_params(action, &key, &code, key_code, text.as_deref(), modifiers, mac))
        }
        Input::Text { text } => ("Input.insertText", json!({ "text": text })),
        Input::Compose { text, selection_start, selection_end } => (
            "Input.imeSetComposition",
            json!({ "text": text, "selectionStart": selection_start, "selectionEnd": selection_end }),
        ),
    }
}

// --- The commands ---------------------------------------------------------------

/// A live command's answer: now, from the connection's own loop, or later from
/// a task of its own.
pub enum Answer {
    Now(Result<Value, String>),
    Later(Pin<Box<dyn Future<Output = Result<Value, String>> + Send>>),
}

fn later(f: impl Future<Output = Result<Value, String>> + Send + 'static) -> Answer {
    Answer::Later(Box::pin(f))
}

fn args<T: for<'de> Deserialize<'de>>(cmd: &str, args: Value) -> Result<T, String> {
    let args = if args.is_null() { json!({}) } else { args };
    serde_json::from_value(args).map_err(|e| format!("invalid arguments to {cmd}: {e}"))
}

/// The tab, if it is the session's.
fn tab_of(session: &str, tab: i32) -> Result<i32, String> {
    match super::session_of(tab) {
        Some(s) if s == session => Ok(tab),
        _ => Err(format!("no tab {tab} in this session's server browser")),
    }
}

/// The Mac's own server runs its sessions' pages in the app's browser while
/// the app is open, under the same profile directories: a server Chromium
/// started beside it on one would fight it for the profile lock.
fn may_launch() -> Result<(), String> {
    #[cfg(feature = "desktop")]
    if crate::serve::host_browser() {
        return Err("this Mac's sessions browse in the Wain app's own browser".into());
    }
    Ok(())
}

/// `https://` before a site typed with no scheme; only web pages after.
pub(crate) fn site_url(site: &str) -> Result<String, String> {
    let site = site.trim();
    // As the Mac's URL bar reads it: localhost or a bare address is a dev
    // server, which speaks http; anything else is a site, on https.
    let dev = || {
        let host = reqwest::Url::parse(&format!("http://{site}")).ok().and_then(|u| u.host_str().map(str::to_string));
        host.is_some_and(|h| h == "localhost" || h == "[::1]" || h.parse::<std::net::Ipv4Addr>().is_ok())
    };
    let url = if site.contains("://") {
        site.to_string()
    } else if dev() {
        format!("http://{site}")
    } else {
        format!("https://{site}")
    };
    match reqwest::Url::parse(&url) {
        Ok(parsed) if matches!(parsed.scheme(), "http" | "https") && parsed.host().is_some() => Ok(parsed.to_string()),
        _ => Err(format!("{site:?} is not a web address")),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Session {
    session_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OnTab {
    session_id: String,
    tab: i32,
}

/// One live command from `connection`. The quick ones answer from the
/// connection's loop, so they land in the order sent.
pub fn call(connection: u64, frames: &Arc<Frames>, cmd: &str, raw: Value) -> Answer {
    match command(connection, frames, cmd, raw) {
        Ok(answer) => answer,
        Err(e) => Answer::Now(Err(e)),
    }
}

fn command(connection: u64, frames: &Arc<Frames>, cmd: &str, raw: Value) -> Result<Answer, String> {
    Ok(match cmd {
        "server_browser_tabs" => {
            let Session { session_id } = args(cmd, raw)?;
            Answer::Now(Ok(super::tabs_payload(&session_id)))
        }
        "server_browser_open" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Open {
                session_id: String,
                url: String,
            }
            let Open { session_id, url } = args(cmd, raw)?;
            let url = site_url(&url)?;
            // The app's browser is the session's while it hosts (#210): a link
            // opened from another machine lands where the agent will see it.
            // The reader's tab, never the agent's: `wain browser tab new` would
            // make it the one the agent's next verb lands on.
            #[cfg(feature = "desktop")]
            if crate::serve::host_browser() {
                return Ok(later(async move {
                    let session_id = crate::bots::browser_owner(&session_id).await;
                    match crate::serve::host_call("open_tab", json!({ "sessionId": session_id, "url": url })).await {
                        Some(Ok(_)) => Ok(json!({ "tab": null, "app": true })),
                        Some(Err(e)) => Err(e.as_str().map(str::to_string).unwrap_or_else(|| e.to_string())),
                        None => Err("Wain isn't running.".into()),
                    }
                }));
            }
            may_launch()?;
            later(async move {
                crate::store::get_session_index_item(&session_id)
                    .await
                    .ok()
                    .flatten()
                    .ok_or_else(|| format!("no session {session_id}"))?;
                // Not made the active tab: before the agent has driven one,
                // that is the tab its first verb acts on.
                let tab = super::create_tab(&session_id, &url, None).await?;
                Ok(json!({ "tab": tab }))
            })
        }
        "server_browser_close" => {
            let OnTab { session_id, tab } = args(cmd, raw)?;
            let tab = tab_of(&session_id, tab)?;
            later(async move { super::close_tab(&session_id, tab).await.map(|()| Value::Null) })
        }
        "server_browser_watch" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Watching {
                session_id: String,
                tab: i32,
                #[serde(default)]
                max_width: Option<u32>,
                #[serde(default)]
                max_height: Option<u32>,
                #[serde(default)]
                quality: Option<u8>,
            }
            let Watching { session_id, tab, max_width, max_height, quality } = args(cmd, raw)?;
            let tab = tab_of(&session_id, tab)?;
            may_launch()?;
            let max = max_width.zip(max_height).map(|(w, h)| (w.clamp(64, 8192), h.clamp(64, 8192)));
            let watch = Watch { connection, frames: frames.clone(), max, quality: quality.unwrap_or(75).clamp(10, 95) };
            {
                let mut watches = WATCHES.lock().unwrap();
                let list = watches.entry(tab).or_default();
                list.retain(|w| w.connection != connection);
                list.push(watch);
            }
            // A watch again starts over: a frame sent to a window since
            // reloaded is never acked, and would hold the tab's stream.
            frames.drop_tab(tab);
            let last = CASTS.lock().unwrap().get(&tab).and_then(|c| c.last.clone());
            if let Some(last) = last.or_else(|| SHOWN.lock().unwrap().get(&tab).cloned()) {
                frames.offer(tab, last);
            }
            super::touch(tab);
            crate::spawn(reconcile(tab));
            Answer::Now(Ok(Value::Null))
        }
        "server_browser_unwatch" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Unwatch {
                #[serde(default)]
                tab: Option<i32>,
            }
            let Unwatch { tab } = args(cmd, raw)?;
            let tabs: Vec<i32> = {
                let mut watches = WATCHES.lock().unwrap();
                let tabs: Vec<i32> = watches
                    .iter()
                    .filter(|(t, w)| tab.is_none_or(|only| only == **t) && w.iter().any(|w| w.connection == connection))
                    .map(|(t, _)| *t)
                    .collect();
                for t in &tabs {
                    if let Some(list) = watches.get_mut(t) {
                        list.retain(|w| w.connection != connection);
                    }
                }
                watches.retain(|_, w| !w.is_empty());
                tabs
            };
            for t in tabs {
                frames.drop_tab(t);
                crate::spawn(reconcile(t));
            }
            Answer::Now(Ok(Value::Null))
        }
        "server_browser_take" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Take {
                session_id: String,
                tab: i32,
                #[serde(default)]
                device: Option<String>,
                #[serde(flatten)]
                metrics: Option<Metrics>,
            }
            let Take { session_id, tab, device, metrics } = args(cmd, raw)?;
            let tab = tab_of(&session_id, tab)?;
            may_launch()?;
            let device = device.filter(|d| !d.trim().is_empty()).unwrap_or_else(|| "another device".into());
            // The flag goes up here, before anything awaits: from this moment
            // the agent's next verb waits.
            let (id, began) = take(connection, &session_id, device, metrics);
            super::forget_refusal(tab);
            later(async move {
                set_up(&session_id, tab, id, began).await?;
                if !own_browser(&session_id, tab).await {
                    fit(&session_id, tab).await;
                }
                super::tabs_changed(&session_id);
                Ok(json!({ "driver": id }))
            })
        }
        "server_browser_resize" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Resize {
                session_id: String,
                tab: i32,
                #[serde(flatten)]
                metrics: Metrics,
            }
            let Resize { session_id, tab, metrics } = args(cmd, raw)?;
            let tab = tab_of(&session_id, tab)?;
            check_driver(&session_id, connection)?;
            // The reader's own browser's window follows the stage; its pixel
            // ratio stays what it opened at, and the client scales for that.
            if human_drive(&session_id) {
                if let Some(drive) = DRIVES.lock().unwrap().get_mut(&session_id) {
                    drive.metrics = Some(metrics);
                }
                human::resize(&session_id, metrics.size())?;
                return Ok(Answer::Now(Ok(Value::Null)));
            }
            if let Some(drive) = DRIVES.lock().unwrap().get_mut(&session_id) {
                drive.metrics = Some(metrics);
                drive.fitted.clear();
            }
            later(async move {
                fit(&session_id, tab).await;
                Ok(Value::Null)
            })
        }
        "server_browser_input" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Inputs {
                session_id: String,
                tab: i32,
                /// The client is a Mac, so ⌘ chords are rewritten for a
                /// Chromium that is not.
                #[serde(default)]
                mac: bool,
                events: Vec<Input>,
            }
            let Inputs { session_id, tab, mac, events } = args(cmd, raw)?;
            let tab = tab_of(&session_id, tab)?;
            check_driver(&session_id, connection)?;
            if human_drive(&session_id) {
                let acts: Vec<human::Act> = events.into_iter().filter_map(|i| display_act(i, mac)).collect();
                human::input(&session_id, acts)?;
                return Ok(Answer::Now(Ok(Value::Null)));
            }
            // A tab the reader reaches mid-drive, a popup, takes their stage
            // too; the input does not wait for it.
            let unfitted = DRIVES.lock().unwrap().get(&session_id).is_some_and(|d| d.metrics.is_some() && !d.fitted.contains(&tab));
            if unfitted {
                let session = session_id.clone();
                crate::spawn(async move { fit(&session, tab).await });
            }
            for input in events {
                let (method, params) = cdp_input(input, mac);
                super::fire_tab(tab, method, params)?;
            }
            super::touch(tab);
            Answer::Now(Ok(Value::Null))
        }
        "server_browser_selection" => {
            let OnTab { session_id, tab } = args(cmd, raw)?;
            let tab = tab_of(&session_id, tab)?;
            check_driver(&session_id, connection)?;
            // Nothing reads the reader's own page: a phone keeps its keyboard
            // to hand, and there is no selection to copy out.
            if human_drive(&session_id) {
                return Ok(Answer::Now(Ok(json!({ "text": "", "editable": true }))));
            }
            later(async move { automation::eval(tab, SELECTION_JS).await })
        }
        "server_browser_done" => {
            let Session { session_id } = args(cmd, raw)?;
            check_driver(&session_id, connection)?;
            later(async move {
                let kept = hand_back(&session_id).await;
                // After an ask, the agent hears in a hidden prompt; an unasked take-over says nothing.
                let sink = crate::sink::Sink::new(|event, payload| crate::serve::HUB.publish(event, &payload));
                let refused = super::refused(&session_id);
                crate::browser_ask::handed_back(&session_id, refused, &sink).await;
                Ok(json!({ "kept": kept, "googleRefused": refused }))
            })
        }
        "server_browser_nav" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Nav {
                session_id: String,
                tab: i32,
                verb: String,
                #[serde(default)]
                url: Option<String>,
            }
            let Nav { session_id, tab, verb, url } = args(cmd, raw)?;
            let tab = tab_of(&session_id, tab)?;
            check_driver(&session_id, connection)?;
            if human_drive(&session_id) {
                let url = if verb == "go" { Some(site_url(url.as_deref().unwrap_or_default())?) } else { None };
                return Ok(later(async move {
                    human::nav(&session_id, &verb, url.clone()).await?;
                    // Nothing reads the reader's page's url back, so the pane
                    // shows the one they asked for.
                    if let Some(url) = url {
                        super::moved_to(tab, &url);
                    }
                    Ok(Value::Null)
                }));
            }
            super::touch(tab);
            match verb.as_str() {
                "go" => {
                    let url = site_url(url.as_deref().unwrap_or_default())?;
                    later(async move { automation::cdp(tab, "Page.navigate", json!({ "url": url })).await.map(|_| Value::Null) })
                }
                "back" | "forward" | "reload" | "stop" => later(async move { super::nav(tab, &verb).await.map(|()| Value::Null) }),
                other => return Err(format!("unknown verb {other}")),
            }
        }
        "server_browser_dialog" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Dialog {
                session_id: String,
                tab: i32,
                accept: bool,
                #[serde(default)]
                text: Option<String>,
            }
            let Dialog { session_id, tab, accept, text } = args(cmd, raw)?;
            let tab = tab_of(&session_id, tab)?;
            check_driver(&session_id, connection)?;
            super::answer_dialog(tab, accept, text)?;
            Answer::Now(Ok(Value::Null))
        }
        // The browser and ffmpeg apart: a pane waits on the browser alone,
        // where ffmpeg only matters to a recording.
        "server_browser_setup" => later(async {
            #[cfg(target_os = "linux")]
            let ffmpeg = json!(crate::ffmpeg::setup());
            #[cfg(not(target_os = "linux"))]
            let ffmpeg = Value::Null;
            Ok(json!({ "browser": super::download::setup().await, "ffmpeg": ffmpeg }))
        }),
        "server_browser_setup_retry" => {
            may_launch()?;
            crate::spawn(async {
                super::download::retry().await;
                #[cfg(target_os = "linux")]
                crate::ffmpeg::retry().await;
            });
            Answer::Now(Ok(Value::Null))
        }
        other => return Err(format!("unknown command {other}")),
    })
}

/// What the reader has selected, for their own clipboard, and whether the
/// focused element takes text, for a phone's keyboard. A password field's
/// selection is never read out, as no browser copies one.
const SELECTION_JS: &str = "(() => { \
  let el = document.activeElement; \
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement; \
  const field = el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !/^(button|submit|reset|checkbox|radio|file|image|range|color|hidden)$/i.test(el.type))); \
  const editable = !!el && (field || el.isContentEditable); \
  let text = ''; \
  if (field && el.type !== 'password' && typeof el.selectionStart === 'number') text = el.value.slice(el.selectionStart, el.selectionEnd); \
  else if (!field) text = String(getSelection() || ''); \
  return { text, editable }; })()";

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(seq: u64) -> Arc<Frame> {
        Arc::new(Frame { seq, bytes: frame_bytes(&json!({ "seq": seq }), b"jpeg") })
    }

    #[test]
    fn a_slow_client_gets_the_newest_frame_and_never_a_queue() {
        let frames = Frames::default();
        frames.offer(1, frame(1));
        assert_eq!(frames.take().len(), 1, "the first goes at once");
        frames.offer(1, frame(2));
        frames.offer(1, frame(3));
        assert!(frames.take().is_empty(), "nothing more until frame 1 is acked");
        frames.ack(1);
        let sent = frames.take();
        assert_eq!(sent.len(), 1);
        assert_eq!(read_frame(&sent[0]).unwrap().0["seq"], 3, "2 was overwritten, never sent");
        frames.ack(99);
        frames.offer(1, frame(4));
        assert!(frames.take().is_empty(), "an ack for another frame frees nothing");
    }

    #[test]
    fn each_tab_waits_on_its_own_ack() {
        let frames = Frames::default();
        frames.offer(1, frame(1));
        frames.offer(2, frame(2));
        assert_eq!(frames.take().len(), 2);
        frames.offer(1, frame(3));
        frames.offer(2, frame(4));
        frames.ack(2);
        let sent = frames.take();
        assert_eq!(sent.len(), 1);
        assert_eq!(read_frame(&sent[0]).unwrap().0["seq"], 4);
    }

    #[test]
    fn a_frame_reads_back_and_is_never_deflate() {
        let bytes = frame_bytes(&json!({ "tab": 3, "metadata": { "deviceWidth": 1440 } }), &[0xFF, 0xD8, 1, 2]);
        let (header, jpeg) = read_frame(&bytes).unwrap();
        assert_eq!(header["tab"], 3);
        assert_eq!(jpeg, [0xFF, 0xD8, 1, 2]);
        assert_eq!(crate::serve::frame_in(tokio_tungstenite::tungstenite::Message::binary(bytes)), None);
        assert!(read_frame(&[FRAME_TAG, 0, 0]).is_none());
        assert!(read_frame(&[0x00, 0, 0, 0, 0]).is_none());
    }

    #[test]
    fn one_screencast_serves_the_largest_watcher() {
        let w = |max, quality| Watch { connection: 0, frames: Default::default(), max, quality };
        assert_eq!(want(&[]), None);
        let both = want(&[w(Some((800, 600)), 60), w(Some((1200, 400)), 80)]).unwrap();
        assert_eq!(both, Want { max: Some((1200, 600)), quality: 80 });
        assert_eq!(want(&[w(Some((800, 600)), 60), w(None, 60)]).unwrap().max, None, "one watcher at full size");
    }

    /// ⌘← goes to the reader's display as Home, and keeps the key the reader
    /// pressed, so an up arriving as ArrowLeft once ⌘ is let go finds it.
    #[test]
    fn a_renamed_chord_keeps_the_key_pressed() {
        if cfg!(target_os = "macos") {
            return;
        }
        let key = |action, modifiers| Input::Key {
            action,
            key: "ArrowLeft".into(),
            code: "ArrowLeft".into(),
            key_code: 37,
            text: None,
            modifiers,
        };
        let Some(human::Act::Key { key: down, physical, .. }) = display_act(key(KeyAction::Down, META), true) else { panic!() };
        assert_eq!((down.as_str(), physical.as_str()), ("Home", "ArrowLeft"));
        let Some(human::Act::Key { key: up, physical, .. }) = display_act(key(KeyAction::Up, 0), true) else { panic!() };
        assert_eq!((up.as_str(), physical.as_str()), ("ArrowLeft", "ArrowLeft"));
    }

    #[test]
    fn mac_chords_become_this_chromiums() {
        if cfg!(target_os = "macos") {
            return;
        }
        let k = |key: &str, mods: u32| from_mac(key, "", 0, mods);
        assert_eq!(k("a", META).3, CTRL, "select all");
        assert_eq!(k("z", META | SHIFT).3, CTRL | SHIFT, "redo keeps shift");
        assert_eq!(k("v", META).3, CTRL);
        assert_eq!(k("l", META).3, META, "anything else as it came");
        assert_eq!(k("ArrowLeft", META).0, "Home");
        assert_eq!(k("ArrowDown", META | SHIFT), ("End".into(), "End".into(), 35, CTRL | SHIFT));
        assert_eq!(k("ArrowRight", ALT).3, CTRL, "word move");
        assert_eq!(k("Backspace", ALT).3, CTRL, "delete a word");
        assert_eq!(k("a", CTRL).3, CTRL, "a real Ctrl is left alone");
    }

    #[test]
    fn keys_type_text_and_chords_do_not() {
        let down = key_params(KeyAction::Down, "a", "KeyA", 65, Some("a"), 0, false);
        assert_eq!((down["type"].as_str(), down["text"].as_str()), (Some("keyDown"), Some("a")));
        let chord = key_params(KeyAction::Down, "a", "KeyA", 65, Some("a"), META, true);
        assert_eq!(chord["type"], "rawKeyDown");
        assert!(chord.get("text").is_none());
        let enter = key_params(KeyAction::Down, "Enter", "Enter", 13, None, 0, false);
        assert_eq!((enter["text"].as_str(), enter["unmodifiedText"].as_str()), (Some("\r"), Some("\r")));
        let up = key_params(KeyAction::Up, "a", "KeyA", 65, Some("a"), 0, false);
        assert_eq!(up["type"], "keyUp");
        assert!(up.get("text").is_none());
        let trademark = key_params(KeyAction::Down, "™", "Digit2", 50, Some("™"), ALT, true);
        assert_eq!((trademark["text"].as_str(), trademark["modifiers"].as_u64()), (Some("™"), Some(0)));
    }

    #[test]
    fn input_reads_as_the_wire_spells_it() {
        let input: Input = serde_json::from_value(json!({ "type": "mouse", "action": "down", "x": 10.5, "y": 20, "clickCount": 2 })).unwrap();
        let (method, params) = cdp_input(input, false);
        assert_eq!(method, "Input.dispatchMouseEvent");
        assert_eq!((params["type"].as_str(), params["button"].as_str(), params["clickCount"].as_u64()), (Some("mousePressed"), Some("left"), Some(2)));
        let wheel: Input = serde_json::from_value(json!({ "type": "wheel", "x": 1, "y": 2, "deltaY": 120 })).unwrap();
        assert_eq!(cdp_input(wheel, false).1["deltaY"], 120.0);
        let text: Input = serde_json::from_value(json!({ "type": "text", "text": "hunter2" })).unwrap();
        assert_eq!(cdp_input(text, false), ("Input.insertText", json!({ "text": "hunter2" })));
        let mv: Input = serde_json::from_value(json!({ "type": "mouse", "action": "move", "x": 1, "y": 1, "buttons": 1 })).unwrap();
        let (_, mv) = cdp_input(mv, false);
        assert_eq!((mv["button"].as_str(), mv["clickCount"].as_u64()), (Some("none"), Some(0)));
    }

    #[test]
    fn a_site_gets_https_and_nothing_else_opens() {
        assert_eq!(site_url("linear.app").unwrap(), "https://linear.app/");
        assert_eq!(site_url(" http://localhost:3000/login ").unwrap(), "http://localhost:3000/login");
        assert_eq!(site_url("localhost:3000/login").unwrap(), "http://localhost:3000/login");
        assert_eq!(site_url("192.168.1.20:8080").unwrap(), "http://192.168.1.20:8080/");
        assert_eq!(site_url("[::1]:5173").unwrap(), "http://[::1]:5173/");
        assert_eq!(site_url("app.localhost.dev").unwrap(), "https://app.localhost.dev/");
        assert!(site_url("file:///etc/passwd").is_err());
        assert!(site_url("javascript:alert(1)").is_err());
        assert!(site_url("").is_err());
    }

    #[tokio::test]
    async fn a_verb_waits_out_the_drive_and_then_does_nothing() {
        let session = "live-test-drive";
        assert!(agent_may_act(session).await.is_ok());
        take(7, session, "Ismat's MacBook".into(), None);
        assert_eq!(check_driver(session, 8).unwrap_err(), "Driving on Ismat's MacBook. Take over first.");
        let waiting = tokio::spawn(async move { agent_may_act(session).await });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!waiting.is_finished(), "held while the reader drives");
        take(8, session, "iPhone".into(), None);
        assert!(check_driver(session, 7).is_err(), "the last take wins");
        assert!(!waiting.is_finished());
        DRIVES.lock().unwrap().remove(session);
        DRIVE_MOVED.notify_waiters();
        assert_eq!(waiting.await.unwrap().unwrap_err(), USER_DROVE);
    }

    /// A take whose tab cannot be woken must not leave the agent held behind
    /// a drive no client holds.
    #[tokio::test]
    async fn a_take_that_fails_lets_the_agent_go() {
        // Not a session id, so waking its tab fails before any Chromium starts.
        let session = "live-test-failed-take";
        super::super::TABS.lock().unwrap().push(super::super::Tab {
            id: -4242,
            session: session.into(),
            target: None,
            cdp: None,
            url: "https://example.com/".into(),
            title: String::new(),
            loading: false,
            opener: None,
            dialog: None,
            refused: false,
        });
        let frames = Arc::new(Frames::default());
        let Answer::Later(setup) = call(31, &frames, "server_browser_take", json!({ "sessionId": session, "tab": -4242 })) else {
            panic!("a take sets up in a task of its own");
        };
        assert!(driven(session), "the flag goes up at once");
        assert!(setup.await.is_err());
        assert!(!driven(session), "and comes down when the take fails");
        assert!(agent_may_act(session).await.is_ok());
        super::super::TABS.lock().unwrap().retain(|t| t.id != -4242);
    }

    /// A dialog held for the reader is answered when their drive ends, so the
    /// agent's next look is not blocked behind it; and only the driver may
    /// answer one or move the page.
    #[test]
    fn a_held_dialog_goes_with_the_drive() {
        let session = "live-test-dialog";
        super::super::TABS.lock().unwrap().push(super::super::Tab {
            id: -4343,
            session: session.into(),
            target: None,
            cdp: None,
            url: "https://example.com/".into(),
            title: String::new(),
            loading: false,
            opener: None,
            dialog: Some(json!({ "type": "confirm", "message": "Sure?" })),
            refused: false,
        });
        let frames = Arc::new(Frames::default());
        let refused = |cmd: &str, args: Value| match call(41, &frames, cmd, args) {
            Answer::Now(Err(e)) => e,
            _ => panic!("{cmd} answered a reader who is not driving"),
        };
        let on_tab = json!({ "sessionId": session, "tab": -4343, "accept": true, "verb": "back" });
        assert_eq!(refused("server_browser_dialog", on_tab.clone()), "Take over first.");
        assert_eq!(refused("server_browser_nav", on_tab), "Take over first.");
        take(41, session, "Mac".into(), None);
        release(session);
        let held = super::super::TABS.lock().unwrap().iter().find(|t| t.id == -4343).map(|t| t.dialog.clone());
        assert_eq!(held, Some(None), "released with the drive");
        super::super::TABS.lock().unwrap().retain(|t| t.id != -4343);
    }

    /// What a client's pane decodes: the browser's state, ffmpeg's apart.
    #[tokio::test]
    async fn setup_answers_the_browser_and_ffmpeg_apart() {
        let frames = Arc::new(Frames::default());
        let Answer::Later(answer) = call(51, &frames, "server_browser_setup", Value::Null) else {
            panic!("setup reads the home in a task");
        };
        let answer = answer.await.unwrap();
        let state = answer["browser"]["state"].as_str().unwrap_or_default().to_string();
        assert!(["absent", "setting_up", "ready", "failed"].contains(&state.as_str()), "{answer}");
        assert!(answer.get("ffmpeg").is_some());
        #[cfg(not(target_os = "linux"))]
        assert!(answer["ffmpeg"].is_null());
    }

    /// Closing the last tab ends the drive, so the agent is not left behind a
    /// Done nothing can show.
    #[tokio::test(flavor = "multi_thread")]
    async fn the_last_tab_closing_hands_the_browser_back() {
        let session = "live-test-last-tab";
        let tab = |id| super::super::Tab {
            id,
            session: session.into(),
            target: None,
            cdp: None,
            url: "https://example.com/".into(),
            title: String::new(),
            loading: false,
            opener: None,
            dialog: None,
            refused: false,
        };
        super::super::TABS.lock().unwrap().extend([tab(-4444), tab(-4445)]);
        take(51, session, "Mac".into(), None);
        super::super::remove_tab(session, -4444);
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(driven(session), "another tab is left to drive");
        super::super::remove_tab(session, -4445);
        let deadline = Instant::now() + Duration::from_secs(5);
        while driven(session) && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(!driven(session), "handed back with its last tab");
    }

    /// A watch again starts the tab's stream over, so a frame a reloaded
    /// window never acked cannot hold it.
    #[test]
    fn dropping_a_tab_frees_its_unacked_frame() {
        let frames = Frames::default();
        let frame = |seq| Arc::new(Frame { seq, bytes: Bytes::from_static(b"x") });
        frames.offer(7, frame(1));
        assert_eq!(frames.take().len(), 1);
        frames.offer(7, frame(2));
        assert!(frames.take().is_empty(), "held behind the unacked frame");
        frames.drop_tab(7);
        frames.offer(7, frame(3));
        assert_eq!(frames.take().len(), 1);
    }

    #[test]
    fn a_closed_connection_leaves_its_drive_to_be_taken_back() {
        let session = "live-test-orphan";
        take(21, session, "Mac".into(), None);
        connection_closed(21);
        assert!(driven(session), "the agent stays held");
        assert!(check_driver(session, 21).is_err());
        assert_eq!(driver_of(session)["connected"], false);
        take(22, session, "Mac".into(), None);
        assert!(check_driver(session, 22).is_ok());
        DRIVES.lock().unwrap().remove(session);
    }
}
