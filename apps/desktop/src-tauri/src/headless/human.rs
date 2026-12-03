//! The reader's own browser on a Linux server (#209). Google refuses a sign-in
//! from any Chromium started with DevTools — Chrome then reports itself
//! automation-controlled (`navigator.webdriver`) — so while a reader drives,
//! the session's Chromium closes and a full Chrome for Testing opens the same
//! page on the same profile with no DevTools at all, on a virtual display of
//! its own. The live view then works as a remote desktop does: frames read off
//! the display, the reader's mouse and keys put in through it (XTest), and
//! nothing between that Chrome and the sites it talks to. Measured on one IP
//! and account, changing one thing at a time: the same Chrome on the same
//! display is refused with its DevTools pipe open, even idle, and signs in
//! without it.
//!
//! **A private display.** Xvfb listens on the machine's X socket, which any
//! account here can reach, so it takes only a cookie that this process and
//! that Chrome hold (`-auth`): a password is typed into it.
//!
//! **Cookies cross through the profile.** The agent's Chromium closes before
//! this one opens, its cookies written. This one closes through its windows,
//! as a window manager's close button does: a signal skipped Chrome's last
//! cookie write, measured. Its session cookies survive the close under
//! "continue where you left off" (`session.restore_on_startup`), and a full
//! Chrome under DevTools with nothing on screen reads them all back
//! (`read_back`) before the agent's next launch can restore older copies over
//! them.
//!
//! **Never logged**, as in `live.rs`: keys carry a password.

use super::download::{self, Desktop};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};
use x11rb::connection::Connection;
use x11rb::protocol::damage::{self, ConnectionExt as _};
use x11rb::protocol::xfixes::ConnectionExt as _;
use x11rb::protocol::xproto::{
    self, AtomEnum, ClientMessageEvent, ConnectionExt as _, EventMask, ImageFormat, Keycode, Keysym, Window,
};
use x11rb::protocol::xtest::ConnectionExt as _;
use x11rb::protocol::Event;
use x11rb::rust_connection::{DefaultStream, RustConnection};
use x11rb::wrapper::ConnectionExt as _;

/// At most this often a frame, which a sign-in never notices and a VPS's
/// CPU does: each is the whole screen read and encoded.
const FRAME_GAP: Duration = Duration::from_millis(80);
/// How long a launch may take to show its display or its page.
const START_WAIT: Duration = Duration::from_secs(15);
/// How long Chrome may take to close once asked, before it is signalled.
const CLOSE_WAIT: Duration = Duration::from_secs(8);

/// One session's reader-driven browser and its display.
struct Seat {
    session: String,
    tab: i32,
    /// The window's CSS size, the reader's stage, and device pixels per CSS
    /// pixel. The window moves with the stage; the page is never reloaded.
    size: Mutex<(u32, u32)>,
    ratio: u32,
    /// The display's CSS size, room for the window to grow into.
    screen: (u32, u32),
    profile: PathBuf,
    /// This display's own folder: the cookie file, and xkbcomp's link.
    dir: PathBuf,
    display: String,
    desktop: Desktop,
    conn: Arc<RustConnection>,
    root: Window,
    chrome: Mutex<Option<tokio::process::Child>>,
    /// Killed with the entry: Xvfb holds nothing worth a clean close.
    xvfb: Mutex<Option<tokio::process::Child>>,
    keys: Mutex<Keys>,
    /// The modifiers each key or button still down was pressed with.
    held: Mutex<Held>,
    /// The keycode each physical key still down pressed, for its up.
    pressed: Mutex<HashMap<String, Keycode>>,
    clip: Arc<Clip>,
    /// The reader's input, in order, for the seat's own thread: a paste waits
    /// on Chrome, and the serve connection must not wait with it.
    inputs: std::sync::OnceLock<std::sync::mpsc::Sender<Vec<Act>>>,
    /// Wheel travel not yet a whole notch, per axis.
    wheel: Mutex<(f64, f64)>,
    closing: AtomicBool,
}

static SEATS: LazyLock<Mutex<HashMap<String, Arc<Seat>>>> = LazyLock::new(Default::default);
/// Sessions whose reader's browser is starting, by the tab it will draw: from
/// the moment the agent's Chromium is asked to close, so nothing relaunches
/// it onto the profile in between.
static OPENING: LazyLock<Mutex<HashMap<String, i32>>> = LazyLock::new(Default::default);

fn seat(session: &str) -> Option<Arc<Seat>> {
    SEATS.lock().unwrap().get(session).cloned()
}

/// Whether the reader's own browser holds the session's profile, which the
/// agent's may not open meanwhile.
pub(super) fn holds(session: &str) -> bool {
    SEATS.lock().unwrap().contains_key(session) || OPENING.lock().unwrap().contains_key(session)
}

/// Every session the reader's own browser is open for, for the shutdown.
pub(super) fn sessions() -> Vec<String> {
    SEATS.lock().unwrap().keys().cloned().collect()
}

/// Whether `tab`'s frames come off a reader's display rather than a screencast.
pub(super) fn shows(tab: i32) -> bool {
    SEATS.lock().unwrap().values().any(|s| s.tab == tab) || OPENING.lock().unwrap().values().any(|t| *t == tab)
}

/// Opens `url` in the reader's own browser for `session`, drawn as `tab`, at
/// the reader's CSS size and pixel ratio. The agent's Chromium for the session
/// is closed first, its cookies kept, since both cannot hold one profile.
pub(super) async fn open(session: &str, tab: i32, url: &str, size: (u32, u32), ratio: u32, mobile: bool) -> Result<(), String> {
    if holds(session) {
        return Ok(());
    }
    let desktop = download::desktop().await?;
    // Absolute: xkbcomp takes its keymap folder as one, and `WAIN_HOME` may not be.
    let browser = std::path::absolute(super::browser_dir()).map_err(|e| e.to_string())?;
    let (profile, dir) = (browser.join(session), browser.join("displays").join(session));
    OPENING.lock().unwrap().insert(session.to_string(), tab);
    super::close_chrome(session).await;
    let screen = screen_for(size, mobile);
    let size = (size.0.min(screen.0), size.1.min(screen.1));
    let launched = launch(session, tab, url, size, ratio, screen, &profile, &dir, desktop).await;
    let seat = match launched {
        Ok(seat) => Arc::new(seat),
        Err(e) => {
            OPENING.lock().unwrap().remove(session);
            let _ = std::fs::remove_dir_all(&dir);
            return Err(e);
        }
    };
    {
        // Settled or deleted while it opened: nothing tracks the session now.
        let mut seats = SEATS.lock().unwrap();
        if OPENING.lock().unwrap().remove(session).is_none() {
            drop(seats);
            tear_down(&seat);
            return Err("the session was closed".into());
        }
        seats.insert(session.to_string(), seat.clone());
    }
    let (inputs, queue) = std::sync::mpsc::channel();
    let _ = seat.inputs.set(inputs);
    let typing = seat.clone();
    std::thread::spawn(move || type_in(&typing, &queue));
    std::thread::spawn(move || capture(&seat));
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn launch(
    session: &str,
    tab: i32,
    url: &str,
    size: (u32, u32),
    ratio: u32,
    screen: (u32, u32),
    profile: &Path,
    dir: &Path,
    desktop: Desktop,
) -> Result<Seat, String> {
    let (width, height) = (screen.0 * ratio, screen.1 * ratio);
    let _ = std::fs::remove_dir_all(dir);
    std::fs::create_dir_all(dir).map_err(|e| format!("could not create {}: {e}", dir.display()))?;
    crate::platform::set_mode(dir, 0o700).map_err(|e| e.to_string())?;
    let cookie: [u8; 16] = uuid::Uuid::new_v4().into_bytes();
    let xauth = dir.join("Xauthority");
    crate::store::write_private_atomic(&xauth, &xauthority(&cookie)).map_err(|e| e.to_string())?;
    // Xvfb runs its keymap compiler from, and writes keymaps to, its working
    // directory: the pack patches it so (browser-pack/jammy.sh).
    write_xkbcomp(dir, &desktop.display).map_err(|e| format!("could not prepare the reader's display: {e}"))?;

    let mut xvfb = tokio::process::Command::new(&desktop.display.xvfb);
    xvfb.current_dir(dir)
        .envs(desktop.env.iter().filter(|(k, _)| *k == "LD_LIBRARY_PATH").cloned())
        .args(["-displayfd", "1", "-screen", "0"])
        .arg(format!("{width}x{height}x24"))
        .args(["-nolisten", "tcp", "-noreset", "-extension", "GLX", "-auth"])
        .arg(&xauth)
        .arg("-xkbdir")
        .arg(dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    // Ended with this server, a crash or a kill included: `kill_on_drop` needs
    // the handle dropped, and an Xvfb left over holds tens of MB for good.
    // The signal follows the thread that started it, which is one of the
    // runtime's workers, alive as long as the server.
    #[cfg(target_os = "linux")]
    // SAFETY: prctl only, between fork and exec.
    unsafe {
        xvfb.pre_exec(|| match libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM) {
            0 => Ok(()),
            _ => Err(std::io::Error::last_os_error()),
        });
    }
    let mut xvfb = xvfb.spawn().map_err(|e| format!("could not start the reader's display: {e}"))?;
    let said = tail(xvfb.stderr.take());
    let number = read_display(&mut xvfb).await.map_err(|e| format!("{e}: {}", last_line(&said)))?;
    let display = format!(":{number}");
    let (conn, root) = connect(number, &cookie)?;

    clear_orphan(profile, &desktop.chrome).await;
    continue_where_left_off(profile).map_err(|e| format!("could not prepare the profile: {e}"))?;
    let chrome = start_chrome(&desktop, profile, &display, &xauth, url, size, ratio).await?;
    let keys = Keys::read(&conn).map_err(|e| format!("could not read the display's keyboard: {e}"))?;
    let clip = Clip::start(number, &cookie)?;
    Ok(Seat {
        session: session.to_string(),
        tab,
        size: Mutex::new(size),
        ratio,
        screen,
        profile: profile.to_path_buf(),
        dir: dir.to_path_buf(),
        display,
        desktop,
        conn: Arc::new(conn),
        clip,
        inputs: std::sync::OnceLock::new(),
        root,
        chrome: Mutex::new(Some(chrome)),
        xvfb: Mutex::new(Some(xvfb)),
        keys: Mutex::new(keys),
        held: Mutex::new(Held::default()),
        pressed: Mutex::new(HashMap::new()),
        wheel: Mutex::new((0.0, 0.0)),
        closing: AtomicBool::new(false),
    })
}

/// The display's keymap folder and compiler, both in its own folder. Xvfb
/// names its keymap folder to xkbcomp with `-R`, which xkbcomp changes into,
/// writes the compiled keymap there, and reads it back from there: so that
/// folder is this display's, holding links to the pack's keymaps, and the
/// pack stays read-only. xkbcomp never searches `-R` for includes, which on a
/// machine with no xkb-data of its own found none, so the wrapper names the
/// pack's keymaps with `-I`.
fn write_xkbcomp(dir: &Path, display: &super::pack::Display) -> std::io::Result<()> {
    for entry in std::fs::read_dir(&display.xkb)? {
        let entry = entry?;
        #[cfg(unix)]
        std::os::unix::fs::symlink(entry.path(), dir.join(entry.file_name()))?;
    }
    let path = dir.join("xkbcomp");
    std::fs::write(&path, xkbcomp_script(&display.xkbcomp, &display.xkb))?;
    crate::platform::set_mode(&path, 0o700)
}

fn xkbcomp_script(xkbcomp: &Path, xkb: &Path) -> String {
    format!("#!/bin/sh\nexec {} -I{} \"$@\"\n", quote(xkbcomp), quote(xkb))
}

/// A path as one word to `sh`, whatever it holds.
fn quote(path: &Path) -> String {
    format!("'{}'", path.display().to_string().replace('\'', r"'\''"))
}

/// The display's CSS size for a stage: room for a desktop's pane to grow to a
/// large window, or for a phone to turn. Xvfb's screen cannot grow once it
/// starts, so it starts this large; only the window Chrome draws in follows
/// the stage.
fn screen_for(stage: (u32, u32), mobile: bool) -> (u32, u32) {
    let (w, h) = stage;
    let (w, h) = if mobile { (w.max(h), w.max(h)) } else { (w.max(1920), h.max(1200)) };
    (w.min(SCREEN), h.min(SCREEN))
}

/// The display's largest side, in CSS pixels, as `live.rs` caps a stage.
const SCREEN: u32 = 4096;

/// Moves the reader's browser to a new stage: its windows resized to it, as a
/// window manager would, within the display. Chrome lays the page out again;
/// nothing reloads.
pub(super) fn resize(session: &str, size: (u32, u32)) -> Result<(), String> {
    let seat = seat(session).ok_or("that browser is gone")?;
    let size = (size.0.min(seat.screen.0), size.1.min(seat.screen.1));
    *seat.size.lock().unwrap() = size;
    seat.fit_windows().map_err(|e| format!("the display took no resize: {e}"))
}

/// An `.Xauthority` file holding one cookie for any display, as `xauth add`
/// writes it with `FamilyWild`: Xvfb reads the cookie, Chrome's Xlib finds it.
fn xauthority(cookie: &[u8; 16]) -> Vec<u8> {
    let mut out = Vec::new();
    let field = |out: &mut Vec<u8>, bytes: &[u8]| {
        out.extend_from_slice(&(bytes.len() as u16).to_be_bytes());
        out.extend_from_slice(bytes);
    };
    out.extend_from_slice(&0xffffu16.to_be_bytes());
    field(&mut out, b"");
    field(&mut out, b"");
    field(&mut out, b"MIT-MAGIC-COOKIE-1");
    field(&mut out, cookie);
    out
}

/// The display number Xvfb picked and printed (`-displayfd 1`), once it is
/// ready to take connections.
async fn read_display(xvfb: &mut tokio::process::Child) -> Result<u32, String> {
    use tokio::io::AsyncBufReadExt;
    let stdout = xvfb.stdout.take().ok_or("the display has no output")?;
    let mut line = String::new();
    let mut stdout = tokio::io::BufReader::new(stdout);
    let read = stdout.read_line(&mut line);
    match tokio::time::timeout(START_WAIT, read).await {
        Ok(Ok(n)) if n > 0 => line.trim().parse().map_err(|_| "the display named no number".to_string()),
        _ => Err("the reader's display did not start".into()),
    }
}

fn connect(number: u32, cookie: &[u8; 16]) -> Result<(RustConnection, Window), String> {
    let socket = std::os::unix::net::UnixStream::connect(format!("/tmp/.X11-unix/X{number}"))
        .map_err(|e| format!("could not reach the display: {e}"))?;
    let (stream, _) = DefaultStream::from_unix_stream(socket).map_err(|e| format!("could not reach the display: {e}"))?;
    let conn = RustConnection::connect_to_stream_with_auth_info(stream, 0, b"MIT-MAGIC-COOKIE-1".to_vec(), cookie.to_vec())
        .map_err(|e| format!("the display refused this server: {e}"))?;
    let root = conn.setup().roots[0].root;
    Ok((conn, root))
}

/// Chrome for this session left running by a server that died: it would
/// take the next launch's page and leave the new display empty. Only one
/// running this binary from this host is killed.
async fn clear_orphan(profile: &Path, chrome: &Path) {
    let Ok(target) = std::fs::read_link(profile.join("SingletonLock")) else { return };
    let Some((host, pid)) = target.to_str().and_then(|t| t.rsplit_once('-')) else { return };
    let Ok(pid) = pid.parse::<i32>() else { return };
    let ours = std::fs::read_link(format!("/proc/{pid}/exe")).is_ok_and(|exe| exe == chrome);
    if host != crate::platform::hostname() || !ours {
        return;
    }
    eprintln!("[headless] closing a reader's browser a previous server left running");
    // SAFETY: plain signals to a pid just checked to be this Chrome.
    unsafe { libc::kill(pid, libc::SIGTERM) };
    for _ in 0..30 {
        if !crate::platform::pid_alive(pid as u32) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    unsafe { libc::kill(pid, libc::SIGKILL) };
}

/// "Continue where you left off", so Chrome writes its session cookies at
/// close and the read-back can take them, and no tab of an earlier drive to
/// reopen.
fn continue_where_left_off(profile: &Path) -> std::io::Result<()> {
    let default = profile.join("Default");
    std::fs::create_dir_all(&default)?;
    forget_pages(profile);
    let prefs = default.join("Preferences");
    let mut value: Value = std::fs::read(&prefs).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or(json!({}));
    set_restore_on_startup(&mut value);
    crate::store::write_private_atomic(&prefs, value.to_string().as_bytes())
}

fn set_restore_on_startup(prefs: &mut Value) {
    if !prefs.is_object() {
        *prefs = json!({});
    }
    if !prefs["session"].is_object() {
        prefs["session"] = json!({});
    }
    prefs["session"]["restore_on_startup"] = json!(1);
}

/// The full Chrome on the display, opening `url` and nothing else. It names
/// itself as it is: no switch here changes what a page reads of it.
async fn start_chrome(
    desktop: &Desktop,
    profile: &Path,
    display: &str,
    xauth: &Path,
    url: &str,
    size: (u32, u32),
    ratio: u32,
) -> Result<tokio::process::Child, String> {
    let sandboxed = !crate::platform::is_root() && !super::NO_SANDBOX.load(Ordering::Relaxed);
    match spawn_chrome(desktop, profile, display, xauth, url, size, ratio, sandboxed).await {
        Err(e) if sandboxed && e.contains("No usable sandbox") => {
            eprintln!("[headless] Chromium has no usable sandbox here; running it without one");
            super::NO_SANDBOX.store(true, Ordering::Relaxed);
            spawn_chrome(desktop, profile, display, xauth, url, size, ratio, false).await
        }
        other => other,
    }
}

#[allow(clippy::too_many_arguments)]
async fn spawn_chrome(
    desktop: &Desktop,
    profile: &Path,
    display: &str,
    xauth: &Path,
    url: &str,
    size: (u32, u32),
    ratio: u32,
    sandboxed: bool,
) -> Result<tokio::process::Child, String> {
    let mut command = tokio::process::Command::new(&desktop.chrome);
    command
        .envs(desktop.env.clone())
        .env("DISPLAY", display)
        .env("XAUTHORITY", xauth)
        .arg(format!("--user-data-dir={}", profile.display()))
        .args(display_args(size, ratio))
        // As the agent's: a cookie key in a plain file, never a keyring prompt
        // nobody can answer (headless.rs).
        .args(["--password-store=basic", "--use-mock-keychain"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped());
    if !sandboxed {
        command.arg("--no-sandbox");
    }
    command.arg(url);
    let mut child = command.spawn().map_err(|e| format!("could not start the reader's browser: {e}"))?;
    let said = tail(child.stderr.take());
    // A Chrome that cannot start says so in its first second or two.
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        if let Ok(Some(status)) = child.try_wait() {
            tokio::time::sleep(Duration::from_millis(100)).await;
            return Err(format!("the reader's browser exited ({status}): {}", last_line(&said)));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Ok(child)
}

/// The window and what is drawn of Chrome's own: the page alone, filling the
/// display, at the reader's pixel ratio. Kiosk hides the tab strip and the
/// address bar, which the reader's pane already has; `--disable-infobars`
/// hides Chrome for Testing's notice that it is for testing, which no page
/// can see either way.
fn display_args(size: (u32, u32), ratio: u32) -> Vec<String> {
    vec![
        "--ozone-platform=x11".into(),
        "--kiosk".into(),
        "--disable-infobars".into(),
        "--window-position=0,0".into(),
        format!("--window-size={},{}", size.0, size.1),
        format!("--force-device-scale-factor={ratio}"),
        "--no-first-run".into(),
        "--no-default-browser-check".into(),
        "--restore-last-session".into(),
    ]
}

/// The last 8KB a child printed, read on a thread of its own.
fn tail(pipe: Option<tokio::process::ChildStderr>) -> Arc<Mutex<String>> {
    let said = Arc::new(Mutex::new(String::new()));
    if let Some(mut pipe) = pipe {
        let said = said.clone();
        crate::spawn(async move {
            use tokio::io::AsyncReadExt;
            let mut chunk = [0u8; 2048];
            while let Ok(n @ 1..) = pipe.read(&mut chunk).await {
                let mut s = said.lock().unwrap();
                s.push_str(&String::from_utf8_lossy(&chunk[..n]));
                if s.len() > 8192 {
                    let cut = s.len() - 8192;
                    let cut = (cut..s.len()).find(|&i| s.is_char_boundary(i)).unwrap_or(0);
                    s.drain(..cut);
                }
            }
        });
    }
    said
}

fn last_line(said: &Mutex<String>) -> String {
    let said = said.lock().unwrap();
    said.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .find(|l| l.contains("FATAL") || l.contains("Fatal") || l.contains("No usable sandbox"))
        .or_else(|| said.lines().map(str::trim).filter(|l| !l.is_empty()).last())
        .unwrap_or("no output")
        .to_string()
}

// --- Frames ------------------------------------------------------------------

/// Reads the display whenever it changed, at most every [`FRAME_GAP`], and
/// hands each frame to the tab's watchers. Ends with the display.
fn capture(seat: &Seat) {
    let conn = &seat.conn;
    let damage = match watch_damage(conn, seat.root) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("[headless] the reader's display reports no changes ({e}); its frames stop");
            return;
        }
    };
    // The first frame is read at once; each after waits for a change.
    let mut first = true;
    let mut last = Instant::now() - FRAME_GAP;
    loop {
        if seat.closing.load(Ordering::Relaxed) {
            return;
        }
        if !first {
            match conn.wait_for_event() {
                Ok(Event::DamageNotify(_)) => {}
                Ok(_) => continue,
                Err(_) => return,
            }
        }
        first = false;
        // Changes landing meanwhile are this frame's.
        while let Ok(Some(_)) = conn.poll_for_event() {}
        let wait = FRAME_GAP.saturating_sub(last.elapsed());
        if !wait.is_zero() {
            std::thread::sleep(wait);
        }
        if conn.damage_subtract(damage, x11rb::NONE, x11rb::NONE).is_err() || conn.flush().is_err() {
            return;
        }
        last = Instant::now();
        let size = *seat.size.lock().unwrap();
        let (width, height) = (size.0 * seat.ratio, size.1 * seat.ratio);
        // A window Chrome opened since, a popup or a sign-in window, takes the stage too.
        let _ = seat.fit_windows();
        let Ok(image) = conn
            .get_image(ImageFormat::Z_PIXMAP, seat.root, 0, 0, width as u16, height as u16, !0)
            .map_err(|_| ())
            .and_then(|c| c.reply().map_err(|_| ()))
        else {
            return;
        };
        if let Some(title) = seat.page_title() {
            super::retitle_tab(seat.tab, &title);
        }
        let quality = super::live::quality(seat.tab);
        if let Some(jpeg) = encode(&image.data, width, height, quality) {
            super::live::display_frame(&seat.session, seat.tab, size, jpeg);
        }
    }
}

fn watch_damage(conn: &RustConnection, root: Window) -> Result<damage::Damage, String> {
    let e = |e: &dyn std::fmt::Display| e.to_string();
    conn.xfixes_query_version(5, 0).map_err(|x| e(&x))?.reply().map_err(|x| e(&x))?;
    conn.damage_query_version(1, 1).map_err(|x| e(&x))?.reply().map_err(|x| e(&x))?;
    let id = conn.generate_id().map_err(|x| e(&x))?;
    conn.damage_create(id, root, damage::ReportLevel::NON_EMPTY).map_err(|x| e(&x))?;
    conn.flush().map_err(|x| e(&x))?;
    Ok(id)
}

/// The display's 32-bit pixels, blue first as Xvfb lays a 24-bit screen out
/// on a little-endian machine, as a JPEG.
fn encode(pixels: &[u8], width: u32, height: u32, quality: u8) -> Option<Vec<u8>> {
    if pixels.len() < (width * height * 4) as usize {
        return None;
    }
    let mut out = Vec::new();
    let encoder = jpeg_encoder::Encoder::new(&mut out, quality);
    encoder.encode(pixels, width as u16, height as u16, jpeg_encoder::ColorType::Bgra).ok()?;
    Some(out)
}

// --- Input -------------------------------------------------------------------

/// One input from the reader, in the page's CSS pixels, as `live.rs` reads it.
pub(super) enum Act {
    Move { x: f64, y: f64 },
    Button { down: bool, button: String, x: f64, y: f64, modifiers: u32 },
    Wheel { x: f64, y: f64, dx: f64, dy: f64 },
    /// A key with text types it; one without is pressed or let go, with the
    /// modifiers held around it. `physical` is the key the reader pressed
    /// (the DOM `code`), which a Mac chord's renaming never changes.
    Key { down: bool, key: String, physical: String, text: Option<String>, modifiers: u32 },
    Text(String),
}

/// The reader's inputs onto the display, in order.
pub(super) fn input(session: &str, acts: Vec<Act>) -> Result<(), String> {
    let seat = seat(session).ok_or("that browser is gone")?;
    let queue = seat.inputs.get().ok_or("that browser is gone")?;
    queue.send(acts).map_err(|_| "that browser is gone".to_string())
}

/// The seat's input thread: each batch onto the display in order, until the
/// seat closes.
fn type_in(seat: &Seat, queue: &std::sync::mpsc::Receiver<Vec<Act>>) {
    while !seat.closing.load(Ordering::Relaxed) {
        let Ok(acts) = queue.recv_timeout(Duration::from_secs(1)) else { continue };
        for act in &acts {
            if seat.act(act).is_err() {
                return;
            }
        }
        if seat.conn.flush().is_err() {
            return;
        }
    }
}

const ALT: u32 = 1;
const CTRL: u32 = 2;
const META: u32 = 4;
const SHIFT: u32 = 8;
const MODIFIERS: [(u32, Keysym); 4] = [(CTRL, 0xffe3), (ALT, 0xffe9), (META, 0xffeb), (SHIFT, 0xffe1)];
/// Wheel travel, in CSS pixels, that one notch stands for.
const NOTCH: f64 = 50.0;

type XResult<T> = Result<T, x11rb::errors::ConnectionError>;

impl Seat {
    fn point(&self, x: f64, y: f64) -> (i16, i16) {
        let r = self.ratio as f64;
        let size = *self.size.lock().unwrap();
        let px = (x * r).round().clamp(0.0, (size.0 * self.ratio - 1) as f64) as i16;
        let py = (y * r).round().clamp(0.0, (size.1 * self.ratio - 1) as f64) as i16;
        (px, py)
    }

    /// The title of the page on top, off its window's name: what the tab strip
    /// shows while the reader drives.
    fn page_title(&self) -> Option<String> {
        let atom = |name: &[u8]| self.conn.intern_atom(false, name).ok()?.reply().ok().map(|r| r.atom);
        let (name, utf8) = (atom(b"_NET_WM_NAME")?, atom(b"UTF8_STRING")?);
        let tree = self.conn.query_tree(self.root).ok()?.reply().ok()?;
        // Bottom to top: the last window shown is the one drawn over the rest.
        let top = tree.children.into_iter().rev().find(|&w| {
            self.conn
                .get_window_attributes(w)
                .ok()
                .and_then(|c| c.reply().ok())
                .is_some_and(|a| !a.override_redirect && a.map_state == xproto::MapState::VIEWABLE)
        })?;
        let reply = self.conn.get_property(false, top, name, utf8, 0, 1024).ok()?.reply().ok()?;
        page_title(&String::from_utf8_lossy(&reply.value))
    }

    /// Every window Chrome shows, at the corner and the stage's size. Menus
    /// and the like (override-redirect) place themselves and are left alone.
    fn fit_windows(&self) -> XResult<()> {
        let size = *self.size.lock().unwrap();
        let (w, h) = (size.0 * self.ratio, size.1 * self.ratio);
        let Ok(tree) = self.conn.query_tree(self.root)?.reply() else { return Ok(()) };
        for window in tree.children {
            let Ok(attrs) = self.conn.get_window_attributes(window)?.reply() else { continue };
            if attrs.override_redirect || attrs.map_state != xproto::MapState::VIEWABLE {
                continue;
            }
            let Ok(geometry) = self.conn.get_geometry(window)?.reply() else { continue };
            if (geometry.x, geometry.y, geometry.width as u32, geometry.height as u32) == (0, 0, w, h) {
                continue;
            }
            let aux = xproto::ConfigureWindowAux::new().x(0).y(0).width(w).height(h);
            self.conn.configure_window(window, &aux)?;
        }
        self.conn.flush()
    }

    fn fake(&self, kind: u8, detail: u8, at: (i16, i16)) -> XResult<()> {
        self.conn.xtest_fake_input(kind, detail, x11rb::CURRENT_TIME, self.root, at.0, at.1, 0)?;
        Ok(())
    }

    fn act(&self, act: &Act) -> XResult<()> {
        match *act {
            Act::Move { x, y } => self.fake(xproto::MOTION_NOTIFY_EVENT, 0, self.point(x, y)),
            Act::Button { down, ref button, x, y, modifiers } => {
                let Some(button) = button_number(button) else { return Ok(()) };
                self.fake(xproto::MOTION_NOTIFY_EVENT, 0, self.point(x, y))?;
                self.press(down, xproto::BUTTON_PRESS_EVENT, button, modifiers)
            }
            Act::Wheel { x, y, dx, dy } => {
                self.fake(xproto::MOTION_NOTIFY_EVENT, 0, self.point(x, y))?;
                let (nx, ny) = {
                    let mut wheel = self.wheel.lock().unwrap();
                    (notches(&mut wheel.0, dx), notches(&mut wheel.1, dy))
                };
                for (n, less, more) in [(ny, 4, 5), (nx, 6, 7)] {
                    let button = if n < 0 { less } else { more };
                    for _ in 0..n.unsigned_abs() {
                        self.fake(xproto::BUTTON_PRESS_EVENT, button, (0, 0))?;
                        self.fake(xproto::BUTTON_RELEASE_EVENT, button, (0, 0))?;
                    }
                }
                Ok(())
            }
            Act::Key { down, ref key, ref physical, ref text, modifiers } => {
                let key = key.as_str();
                // An up lets go of what its down pressed, whatever it is named
                // now: ⌘← goes down as Home and, ⌘ let go first, comes up as
                // ArrowLeft. A key that only typed pressed nothing.
                if !down {
                    let Some(code) = self.pressed.lock().unwrap().remove(physical) else { return Ok(()) };
                    return self.press(false, xproto::KEY_PRESS_EVENT, code, 0);
                }
                if let Some(text) = text.as_deref().filter(|t| !t.is_empty() && modifiers & (CTRL | META | ALT) == 0) {
                    return self.type_text(text);
                }
                // A modifier on its own: every other key holds the ones it
                // names, and a character's text carries its own case.
                if matches!(key, "Shift" | "Control" | "Alt" | "AltGraph" | "Meta" | "CapsLock" | "OS") {
                    return Ok(());
                }
                let Some(keysym) = named_keysym(key) else { return Ok(()) };
                let Some((code, _)) = self.keycode(keysym) else { return Ok(()) };
                self.pressed.lock().unwrap().insert(physical.clone(), code);
                self.press(true, xproto::KEY_PRESS_EVENT, code, modifiers)
            }
            Act::Text(ref text) => self.type_text(text),
        }
    }

    /// A key or button down with `modifiers`, or up. X keeps what is held
    /// between events, unlike CDP, and a reader lets go of ⌘ before the
    /// letter as often as after, so an up's own bits cannot say what to let
    /// go of: the press remembers what it held.
    fn press(&self, down: bool, kind: u8, detail: u8, modifiers: u32) -> XResult<()> {
        let id = (kind, detail);
        if down {
            let added = self.held.lock().unwrap().press(id, modifiers);
            self.hold(added, true)?;
            self.fake(kind, detail, (0, 0))
        } else {
            let release = if kind == xproto::KEY_PRESS_EVENT { xproto::KEY_RELEASE_EVENT } else { xproto::BUTTON_RELEASE_EVENT };
            self.fake(release, detail, (0, 0))?;
            let gone = self.held.lock().unwrap().release(id);
            self.hold(gone, false)
        }
    }

    /// Presses or lets go of each modifier `bits` names.
    fn hold(&self, bits: u32, down: bool) -> XResult<()> {
        for (bit, keysym) in MODIFIERS {
            if bits & bit == 0 {
                continue;
            }
            if let Some((code, _)) = self.keycode(keysym) {
                let kind = if down { xproto::KEY_PRESS_EVENT } else { xproto::KEY_RELEASE_EVENT };
                self.fake(kind, code, (0, 0))?;
            }
        }
        Ok(())
    }

    /// Each character typed as the keyboard would: its key, with Shift where
    /// the keymap puts it there. A run no key types is pasted, as a remote
    /// desktop types it.
    fn type_text(&self, text: &str) -> XResult<()> {
        let shift = self.keycode(0xffe1).map(|(c, _)| c);
        let control = self.keycode(0xffe3).map(|(c, _)| c);
        let v = self.keycode(0x76).map(|(c, _)| c);
        let typed = runs(text, |k| self.keycode(k));
        for run in typed {
            match run {
                Run::Key(code, shifted) => {
                    let shift = shift.filter(|_| shifted);
                    if let Some(s) = shift {
                        self.fake(xproto::KEY_PRESS_EVENT, s, (0, 0))?;
                    }
                    self.fake(xproto::KEY_PRESS_EVENT, code, (0, 0))?;
                    self.fake(xproto::KEY_RELEASE_EVENT, code, (0, 0))?;
                    if let Some(s) = shift {
                        self.fake(xproto::KEY_RELEASE_EVENT, s, (0, 0))?;
                    }
                }
                Run::Paste(run) => {
                    let (Some(control), Some(v)) = (control, v) else { continue };
                    let since = self.clip.hold(&run)?;
                    // Chrome reads a new clipboard as it notes the change; a
                    // paste sent before that pastes its old copy.
                    self.clip.settle(since, Duration::from_millis(600));
                    for (kind, code) in [
                        (xproto::KEY_PRESS_EVENT, control),
                        (xproto::KEY_PRESS_EVENT, v),
                        (xproto::KEY_RELEASE_EVENT, v),
                        (xproto::KEY_RELEASE_EVENT, control),
                    ] {
                        self.fake(kind, code, (0, 0))?;
                    }
                    self.conn.flush()?;
                    // Its paste reads it again, after the run that follows
                    // could replace it unless waited out.
                    let noted = self.clip.reads();
                    self.clip.settle(noted, Duration::from_millis(1500));
                }
            }
        }
        Ok(())
    }

    fn keycode(&self, keysym: Keysym) -> Option<(Keycode, bool)> {
        self.keys.lock().unwrap().find(keysym)
    }
}

/// A window's name less the browser's own: "Sign in - Google Accounts -
/// Google Chrome for Testing" is the page "Sign in - Google Accounts".
fn page_title(window: &str) -> Option<String> {
    let page = match window.rsplit_once(" - ") {
        Some((page, browser)) if browser.contains("Chrom") => page,
        _ => window,
    };
    (!page.is_empty()).then(|| page.to_string())
}

/// Which modifiers each key or button still down holds, and how many hold
/// each, so overlapping chords let go of a modifier with the last of them.
#[derive(Default)]
struct Held {
    by_press: HashMap<(u8, u8), u32>,
    count: [u32; 4],
}

impl Held {
    fn bit(i: usize) -> u32 {
        MODIFIERS[i].0
    }

    /// The modifiers to press now. A key repeating is down already and adds none.
    fn press(&mut self, id: (u8, u8), bits: u32) -> u32 {
        if self.by_press.contains_key(&id) {
            return 0;
        }
        self.by_press.insert(id, bits);
        let mut added = 0;
        for i in 0..MODIFIERS.len() {
            if bits & Self::bit(i) != 0 {
                if self.count[i] == 0 {
                    added |= Self::bit(i);
                }
                self.count[i] += 1;
            }
        }
        added
    }

    /// The modifiers to let go of now: those no other press still holds.
    fn release(&mut self, id: (u8, u8)) -> u32 {
        let Some(bits) = self.by_press.remove(&id) else { return 0 };
        let mut gone = 0;
        for i in 0..MODIFIERS.len() {
            if bits & Self::bit(i) != 0 {
                self.count[i] = self.count[i].saturating_sub(1);
                if self.count[i] == 0 {
                    gone |= Self::bit(i);
                }
            }
        }
        gone
    }
}

fn notches(rest: &mut f64, delta: f64) -> i32 {
    *rest += delta;
    let n = (*rest / NOTCH).trunc().clamp(-10.0, 10.0);
    *rest -= n * NOTCH;
    n as i32
}

fn button_number(name: &str) -> Option<u8> {
    Some(match name {
        "left" => 1,
        "middle" => 2,
        "right" => 3,
        "back" => 8,
        "forward" => 9,
        _ => return None,
    })
}

/// The keysym a character types: Latin-1 is its own code, anything else the
/// Unicode block X keeps for it.
fn char_keysym(ch: char) -> Keysym {
    match ch {
        '\r' | '\n' => 0xff0d,
        '\t' => 0xff09,
        '\u{20}'..='\u{7e}' | '\u{a0}'..='\u{ff}' => ch as u32,
        _ => 0x0100_0000 | ch as u32,
    }
}

/// The keysym of a DOM `key` with no text: a named key, or a chord's letter.
fn named_keysym(key: &str) -> Option<Keysym> {
    let named = match key {
        "Enter" => 0xff0d,
        "Tab" => 0xff09,
        "Backspace" => 0xff08,
        "Escape" => 0xff1b,
        "Delete" => 0xffff,
        "Insert" => 0xff63,
        "Home" => 0xff50,
        "End" => 0xff57,
        "PageUp" => 0xff55,
        "PageDown" => 0xff56,
        "ArrowLeft" => 0xff51,
        "ArrowUp" => 0xff52,
        "ArrowRight" => 0xff53,
        "ArrowDown" => 0xff54,
        "ContextMenu" => 0xff67,
        _ => {
            if let Some(n) = key.strip_prefix('F').and_then(|n| n.parse::<u32>().ok()).filter(|n| (1..=24).contains(n)) {
                return Some(0xffbe + n - 1);
            }
            let mut chars = key.chars();
            let (Some(ch), None) = (chars.next(), chars.next()) else { return None };
            // A chord's letter, as the unshifted key: Shift is held apart.
            return Some(char_keysym(ch.to_ascii_lowercase()));
        }
    };
    Some(named)
}

/// The display's keymap: which keycode, and whether with Shift, types each
/// keysym. Read once: Chrome reads it once too, so a key remapped later types
/// its old character there (measured, and xdotool's remapping fails the same
/// way). A character no key types is pasted instead (`Clip`).
struct Keys {
    min: Keycode,
    per: u8,
    syms: Vec<Keysym>,
}

impl Keys {
    fn read(conn: &RustConnection) -> Result<Keys, String> {
        let setup = conn.setup();
        let (min, max) = (setup.min_keycode, setup.max_keycode);
        let reply = conn
            .get_keyboard_mapping(min, max - min + 1)
            .map_err(|e| e.to_string())?
            .reply()
            .map_err(|e| e.to_string())?;
        Ok(Keys { min, per: reply.keysyms_per_keycode, syms: reply.keysyms })
    }

    fn find(&self, keysym: Keysym) -> Option<(Keycode, bool)> {
        let per = self.per.max(1) as usize;
        // Plain first, so a key on both columns types without Shift.
        for column in 0..per.min(2) {
            for (i, key) in self.syms.chunks(per).enumerate() {
                if key.get(column) == Some(&keysym) {
                    return Some((self.min + i as u8, column == 1));
                }
            }
        }
        None
    }
}

/// Text split into what keys type and what is pasted: each run of characters
/// no key types goes in as one paste.
#[derive(Debug, PartialEq)]
enum Run {
    Key(Keycode, bool),
    Paste(String),
}

fn runs(text: &str, find: impl Fn(Keysym) -> Option<(Keycode, bool)>) -> Vec<Run> {
    let mut out: Vec<Run> = Vec::new();
    for ch in text.chars() {
        match find(char_keysym(ch)) {
            Some((code, shifted)) => out.push(Run::Key(code, shifted)),
            None => match out.last_mut() {
                Some(Run::Paste(run)) => run.push(ch),
                _ => out.push(Run::Paste(ch.to_string())),
            },
        }
    }
    out
}

/// How long Chrome's reads of the clipboard must pause before a paste counts
/// as read.
const QUIET: Duration = Duration::from_millis(250);

/// The display's clipboard, owned by the server for pasting text no key
/// types, on a connection and thread of its own, which answer Chrome's
/// requests for it. Its text is the reader's, so it is never logged.
struct Clip {
    conn: RustConnection,
    window: Window,
    clipboard: xproto::Atom,
    text: Mutex<Option<String>>,
    /// Reads answered, for `read_after` to wait on.
    served: Mutex<u64>,
    answered: std::sync::Condvar,
}

impl Clip {
    fn start(number: u32, cookie: &[u8; 16]) -> Result<Arc<Clip>, String> {
        let (conn, root) = connect(number, cookie)?;
        let e = |e: &dyn std::fmt::Display| e.to_string();
        let window = conn.generate_id().map_err(|x| e(&x))?;
        let aux = xproto::CreateWindowAux::new();
        conn.create_window(0, window, root, 0, 0, 1, 1, 0, xproto::WindowClass::INPUT_ONLY, 0, &aux)
            .map_err(|x| e(&x))?;
        let clipboard = conn.intern_atom(false, b"CLIPBOARD").map_err(|x| e(&x))?.reply().map_err(|x| e(&x))?.atom;
        let clip = Arc::new(Clip {
            conn,
            window,
            clipboard,
            text: Mutex::new(None),
            served: Mutex::new(0),
            answered: std::sync::Condvar::new(),
        });
        let answering = clip.clone();
        std::thread::spawn(move || answering.answer());
        Ok(clip)
    }

    /// Answers each request for the clipboard until the display closes.
    fn answer(&self) {
        let atom = |name: &[u8]| self.conn.intern_atom(false, name).ok().and_then(|c| c.reply().ok()).map(|r| r.atom);
        let (Some(targets), Some(utf8), Some(text_atom)) = (atom(b"TARGETS"), atom(b"UTF8_STRING"), atom(b"TEXT")) else {
            return;
        };
        let string: xproto::Atom = AtomEnum::STRING.into();
        while let Ok(event) = self.conn.wait_for_event() {
            let Event::SelectionRequest(request) = event else { continue };
            // An old client names no property: the target is the property.
            let property = if request.property == x11rb::NONE { request.target } else { request.property };
            let held = self.text.lock().unwrap().clone();
            let answered = match held {
                _ if request.target == targets => {
                    let list = [targets, utf8, string, text_atom];
                    self.conn
                        .change_property32(xproto::PropMode::REPLACE, request.requestor, property, AtomEnum::ATOM, &list)
                        .is_ok()
                }
                Some(text) if [utf8, string, text_atom].contains(&request.target) => {
                    let sent = self
                        .conn
                        .change_property8(xproto::PropMode::REPLACE, request.requestor, property, utf8, text.as_bytes())
                        .is_ok();
                    *self.served.lock().unwrap() += 1;
                    self.answered.notify_all();
                    sent
                }
                _ => false,
            };
            let notify = xproto::SelectionNotifyEvent {
                response_type: xproto::SELECTION_NOTIFY_EVENT,
                sequence: 0,
                time: request.time,
                requestor: request.requestor,
                selection: request.selection,
                target: request.target,
                property: if answered { property } else { x11rb::NONE },
            };
            let _ = self.conn.send_event(false, request.requestor, EventMask::NO_EVENT, notify);
            let _ = self.conn.flush();
        }
    }

    /// Offers `text` as the clipboard, answering how many reads came before.
    fn hold(&self, text: &str) -> XResult<u64> {
        *self.text.lock().unwrap() = Some(text.to_string());
        self.conn.set_selection_owner(self.window, self.clipboard, x11rb::CURRENT_TIME)?;
        self.conn.flush()?;
        Ok(*self.served.lock().unwrap())
    }

    fn reads(&self) -> u64 {
        *self.served.lock().unwrap()
    }

    /// Waits for Chrome to read the clipboard after `since` and then go
    /// quiet for a moment, at most `most`. It reads a new one more than once,
    /// measured: as it notes the change, then for the paste, sometimes again.
    /// The text stays until the next paste replaces it, and goes with the
    /// display at Done: taken back sooner, a late read found nothing.
    fn settle(&self, since: u64, most: Duration) {
        let end = Instant::now() + most;
        let mut served = self.served.lock().unwrap();
        let mut last = *served;
        loop {
            let left = end.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return;
            }
            let wait = if last > since { left.min(QUIET) } else { left };
            let (next, timeout) = self.answered.wait_timeout(served, wait).unwrap();
            served = next;
            if *served == last && timeout.timed_out() && last > since {
                return;
            }
            last = *served;
        }
    }
}

// --- Navigation ----------------------------------------------------------------

/// The pane's back, forward, reload, stop and address bar, as the reader would
/// work them in the browser itself: its keys, or a URL handed to the running
/// Chrome the way a desktop opens a link.
pub(super) async fn nav(session: &str, verb: &str, url: Option<String>) -> Result<(), String> {
    let seat = seat(session).ok_or("that browser is gone")?;
    let chord = |key: &str, modifiers: u32| {
        [true, false].map(|down| Act::Key { down, key: key.to_string(), physical: key.to_string(), text: None, modifiers })
    };
    let acts = match verb {
        "back" => chord("ArrowLeft", ALT),
        "forward" => chord("ArrowRight", ALT),
        "reload" => chord("F5", 0),
        "hard_reload" => chord("F5", CTRL),
        "stop" => chord("Escape", 0),
        "go" => return reopen(&seat, url.as_deref().unwrap_or_default()).await,
        other => return Err(format!("unknown verb {other}")),
    };
    input(session, acts.into())
}

/// The address bar's url, opened as the reader's browser's only page. A url
/// handed to a running Chrome opens in a tab of its own, hidden under kiosk
/// and with no history, leaving the old page behind it. So the browser closes
/// as a window does and opens again on the url, on the same display and
/// profile, its cookies kept through the close as at Done.
async fn reopen(seat: &Seat, url: &str) -> Result<(), String> {
    let chrome = seat.chrome.lock().unwrap().take();
    if let Some(chrome) = chrome {
        close_chrome(&seat.conn, seat.root, chrome).await;
    }
    forget_pages(&seat.profile);
    let size = *seat.size.lock().unwrap();
    let xauth = seat.dir.join("Xauthority");
    let chrome = start_chrome(&seat.desktop, &seat.profile, &seat.display, &xauth, url, size, seat.ratio).await?;
    *seat.chrome.lock().unwrap() = Some(chrome);
    Ok(())
}

/// Closes Chrome through its windows, as a window manager's close button
/// does; a signal skipped its last cookie write, measured.
async fn close_chrome(conn: &RustConnection, root: Window, mut chrome: tokio::process::Child) {
    let asked = ask_windows_to_close(conn, root);
    let closed = asked > 0 && tokio::time::timeout(CLOSE_WAIT, chrome.wait()).await.is_ok();
    if !closed {
        eprintln!("[headless] the reader's browser did not close when asked; signalling it");
        if let Some(pid) = chrome.id() {
            // SAFETY: a signal to our own child.
            unsafe { libc::kill(pid as i32, libc::SIGTERM) };
        }
        if tokio::time::timeout(Duration::from_secs(3), chrome.wait()).await.is_err() {
            let _ = chrome.kill().await;
        }
    }
}

// --- Closing ---------------------------------------------------------------------

/// What the reader's browser left: every cookie, session ones included. Not
/// the page it ended on, which nothing without DevTools can read: the tab
/// wakes for the agent where the drive began, as signed in as the reader left it.
pub(super) struct Left {
    pub cookies: Vec<Value>,
}

/// Closes the reader's browser cleanly and reads back what it left.
pub(super) async fn close(session: &str) -> Option<Result<Left, String>> {
    let seat = SEATS.lock().unwrap().remove(session)?;
    seat.closing.store(true, Ordering::Relaxed);
    let chrome = seat.chrome.lock().unwrap().take();
    if let Some(chrome) = chrome {
        close_chrome(&seat.conn, seat.root, chrome).await;
    }
    drop(seat.xvfb.lock().unwrap().take());
    let left = read_back(&seat.desktop, &seat.profile).await;
    let _ = std::fs::remove_dir_all(&seat.dir);
    Some(left)
}

/// Closes the reader's browser and keeps nothing: settle and delete.
pub(super) fn discard(session: &str) {
    OPENING.lock().unwrap().remove(session);
    let Some(seat) = SEATS.lock().unwrap().remove(session) else { return };
    tear_down(&seat);
}

/// Kills the reader's browser and its display, keeping nothing.
fn tear_down(seat: &Seat) {
    seat.closing.store(true, Ordering::Relaxed);
    if let Some(mut chrome) = seat.chrome.lock().unwrap().take() {
        let _ = chrome.start_kill();
    }
    drop(seat.xvfb.lock().unwrap().take());
    let _ = std::fs::remove_dir_all(&seat.dir);
}

/// Sends WM_DELETE_WINDOW to every window that takes it, as a window
/// manager's close button does, and answers how many were asked.
fn ask_windows_to_close(conn: &RustConnection, root: Window) -> usize {
    let atom = |name: &[u8]| conn.intern_atom(false, name).ok()?.reply().ok().map(|r| r.atom);
    let (Some(protocols), Some(delete)) = (atom(b"WM_PROTOCOLS"), atom(b"WM_DELETE_WINDOW")) else { return 0 };
    let Some(tree) = conn.query_tree(root).ok().and_then(|c| c.reply().ok()) else { return 0 };
    let mut asked = 0;
    for window in tree.children {
        let takes = conn
            .get_property(false, window, protocols, AtomEnum::ATOM, 0, 32)
            .ok()
            .and_then(|c| c.reply().ok())
            .and_then(|p| p.value32().map(|mut v| v.any(|a| a == delete)))
            .unwrap_or(false);
        if !takes {
            continue;
        }
        let event = ClientMessageEvent::new(32, window, protocols, [delete, x11rb::CURRENT_TIME, 0, 0, 0]);
        if conn.send_event(false, window, EventMask::NO_EVENT, event).is_ok() {
            asked += 1;
        }
    }
    let _ = conn.flush();
    asked
}

/// The profile's cookies, read by the full Chrome under
/// DevTools with nothing on screen, nobody signing in, and its last session
/// restored: the agent's headless Chromium drops session cookies on load.
async fn read_back(desktop: &Desktop, profile: &Path) -> Result<Left, String> {
    let mut command = tokio::process::Command::new(&desktop.chrome);
    command
        .envs(desktop.env.clone())
        .arg(format!("--user-data-dir={}", profile.display()))
        .args(["--headless", "--restore-last-session", "--no-first-run", "--no-default-browser-check", "--mute-audio"])
        .args(["--password-store=basic", "--use-mock-keychain"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    if crate::platform::is_root() || super::NO_SANDBOX.load(Ordering::Relaxed) {
        command.arg("--no-sandbox");
    }
    let (mut child, to, from) = super::spawn_piped(&mut command)?;
    let talk = tokio::task::spawn_blocking(move || -> Result<Left, String> {
        let mut pipe = Pipe { to, from: BufReader::new(from), next: 1 };
        let cookies = pipe.call("Storage.getCookies")?["cookies"].as_array().cloned().unwrap_or_default();
        let _ = pipe.send("Browser.close");
        Ok(Left { cookies })
    });
    let left = match tokio::time::timeout(Duration::from_secs(20), talk).await {
        Ok(Ok(left)) => left,
        Ok(Err(e)) => Err(format!("could not read the reader's browser back: {e}")),
        Err(_) => Err("reading the reader's browser back timed out".into()),
    };
    if tokio::time::timeout(Duration::from_secs(5), child.wait()).await.is_err() {
        let _ = child.kill().await;
    }
    forget_pages(profile);
    left
}

/// The pages a profile would reopen, so each drive opens its own page alone.
/// Chrome 158 keeps them encrypted, in a folder of its own.
fn forget_pages(profile: &Path) {
    for folder in ["Sessions", "Sessions_Encrypted"] {
        let _ = std::fs::remove_dir_all(profile.join("Default").join(folder));
    }
}

/// DevTools over the pipe, one call at a time, for [`read_back`].
struct Pipe {
    to: std::io::PipeWriter,
    from: BufReader<std::io::PipeReader>,
    next: i64,
}

impl Pipe {
    fn send(&mut self, method: &str) -> Result<i64, String> {
        let id = self.next;
        self.next += 1;
        let mut message = json!({ "id": id, "method": method, "params": {} }).to_string().into_bytes();
        message.push(0);
        self.to.write_all(&message).map_err(|e| e.to_string())?;
        Ok(id)
    }

    fn call(&mut self, method: &str) -> Result<Value, String> {
        let id = self.send(method)?;
        let mut buf = Vec::new();
        loop {
            buf.clear();
            if self.from.read_until(0, &mut buf).map_err(|e| e.to_string())? == 0 {
                return Err("Chromium closed its pipe".into());
            }
            if buf.last() == Some(&0) {
                buf.pop();
            }
            let Ok(message) = serde_json::from_slice::<Value>(&buf) else { continue };
            if message["id"].as_i64() != Some(id) {
                continue;
            }
            if let Some(e) = message.get("error") {
                return Err(e["message"].as_str().unwrap_or("refused").to_string());
            }
            return Ok(message["result"].clone());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The cookie file Xvfb and Chrome's Xlib read: `FamilyWild`, no address,
    /// no display number, so it matches whichever display Xvfb picked.
    #[test]
    fn xauthority_is_one_wildcard_cookie() {
        let cookie = [7u8; 16];
        let file = xauthority(&cookie);
        let mut want = vec![0xff, 0xff, 0, 0, 0, 0, 0, 18];
        want.extend_from_slice(b"MIT-MAGIC-COOKIE-1");
        want.extend_from_slice(&[0, 16]);
        want.extend_from_slice(&cookie);
        assert_eq!(file, want);
    }

    /// Run through `sh` with the arguments Xvfb gives it, the wrapper hands
    /// them all to the pack's xkbcomp, and the keymaps' folder.
    #[test]
    #[cfg(unix)]
    fn xkbcomp_is_told_where_the_keymaps_are() {
        let script = xkbcomp_script(Path::new("/bin/echo"), Path::new("/h/it's xkb"));
        let out = std::process::Command::new("sh")
            .args(["-c", &script, "xkbcomp", "-w", "1", "-R/h/xkb", "-xkm", "-", "-em1", "The XKEYBOARD keymap", "./server-3.xkm"])
            .output()
            .unwrap();
        assert_eq!(
            String::from_utf8_lossy(&out.stdout),
            "-I/h/it's xkb -w 1 -R/h/xkb -xkm - -em1 The XKEYBOARD keymap ./server-3.xkm\n"
        );
    }

    /// The display has room for the stage to grow, as Xvfb's screen cannot:
    /// a desktop to a large window, a phone to turn.
    #[test]
    fn the_display_has_room_for_the_stage_to_grow() {
        assert_eq!(screen_for((864, 630), false), (1920, 1200));
        assert_eq!(screen_for((2400, 1300), false), (2400, 1300));
        assert_eq!(screen_for((390, 844), true), (844, 844));
        assert_eq!(screen_for((9000, 9000), false), (SCREEN, SCREEN));
    }

    #[test]
    fn restore_on_startup_is_set_and_the_rest_kept() {
        let mut prefs = json!({ "session": { "startup_urls": ["x"] }, "profile": { "name": "Person 1" } });
        set_restore_on_startup(&mut prefs);
        assert_eq!(prefs["session"]["restore_on_startup"], 1);
        assert_eq!(prefs["session"]["startup_urls"][0], "x");
        assert_eq!(prefs["profile"]["name"], "Person 1");
        let mut broken = json!("not prefs");
        set_restore_on_startup(&mut broken);
        assert_eq!(broken["session"]["restore_on_startup"], 1);
    }

    /// Nothing that changes what a page reads: no user agent, no automation
    /// or Blink feature switch, no DevTools.
    #[test]
    fn the_reader_s_browser_is_launched_as_itself() {
        let args = display_args((390, 844), 3);
        assert!(args.contains(&"--window-size=390,844".to_string()));
        assert!(args.contains(&"--force-device-scale-factor=3".to_string()));
        for arg in &args {
            for banned in ["user-agent", "remote-debugging", "enable-automation", "disable-blink-features", "headless"] {
                assert!(!arg.contains(banned), "{arg} would change what a site sees");
            }
        }
    }

    #[test]
    fn characters_and_named_keys_find_their_keysyms() {
        assert_eq!(char_keysym('a'), 0x61);
        assert_eq!(char_keysym('@'), 0x40);
        assert_eq!(char_keysym('é'), 0xe9);
        assert_eq!(char_keysym('ə'), 0x0100_0259);
        assert_eq!(char_keysym('\n'), 0xff0d);
        assert_eq!(named_keysym("Enter"), Some(0xff0d));
        assert_eq!(named_keysym("F5"), Some(0xffc2));
        assert_eq!(named_keysym("A"), Some(0x61), "a chord's letter is the unshifted key");
        assert_eq!(named_keysym("Unidentified"), None);
    }

    /// The keymap's two columns: a key types plain where it can, with Shift
    /// where only its second column has the character, and a character on
    /// no key borrows a spare one.
    #[test]
    fn the_keymap_answers_plain_and_shifted() {
        // Keycodes 8..=11: 'a'/'A', '2'/'@', nothing, nothing.
        let keys = Keys { min: 8, per: 2, syms: vec![0x61, 0x41, 0x32, 0x40, 0, 0, 0, 0] };
        assert_eq!(keys.find(0x61), Some((8, false)));
        assert_eq!(keys.find(0x41), Some((8, true)));
        assert_eq!(keys.find(0x40), Some((9, true)));
        assert_eq!(keys.find(0x0100_0259), None);
    }

    /// Keys type what they can; each run of what none types is one paste.
    #[test]
    fn text_no_key_types_is_pasted_in_runs() {
        let keys = Keys { min: 8, per: 2, syms: vec![0x61, 0x41, 0x21, 0x21] };
        let find = |k| keys.find(k);
        assert_eq!(
            runs("aəş!中A", find),
            [Run::Key(8, false), Run::Paste("əş".into()), Run::Key(9, false), Run::Paste("中".into()), Run::Key(8, true)]
        );
        assert_eq!(runs("", find), []);
    }

    #[test]
    fn a_window_s_name_is_its_page_s_title() {
        assert_eq!(page_title("Sign in - Google Accounts - Google Chrome for Testing").as_deref(), Some("Sign in - Google Accounts"));
        assert_eq!(page_title("Test login - Chromium").as_deref(), Some("Test login"));
        assert_eq!(page_title("A - B").as_deref(), Some("A - B"), "a page's own dash stays");
        assert_eq!(page_title(""), None);
    }

    /// ⌘ let go before the letter still lets go of Ctrl; two chords
    /// overlapping let go of it with the last; a repeating key adds nothing.
    #[test]
    fn a_modifier_is_let_go_with_the_press_that_held_it() {
        let (a, c, click) = ((2, 38), (2, 54), (4, 1));
        let mut held = Held::default();
        assert_eq!(held.press(a, CTRL), CTRL);
        assert_eq!(held.release(a), CTRL, "the up said no modifiers, the press held Ctrl");
        assert_eq!(held.press(a, CTRL), CTRL);
        assert_eq!(held.press(c, CTRL | SHIFT), SHIFT);
        assert_eq!(held.release(a), 0, "c still holds Ctrl");
        assert_eq!(held.release(c), CTRL | SHIFT);
        assert_eq!(held.press(a, CTRL), CTRL);
        assert_eq!(held.press(a, CTRL), 0, "a repeat");
        assert_eq!(held.release(a), CTRL);
        assert_eq!(held.release(a), 0, "an up with no press");
        assert_eq!(held.press(click, SHIFT), SHIFT);
        assert_eq!(held.release(click), SHIFT);
    }

    #[test]
    fn the_wheel_turns_in_whole_notches_and_keeps_the_rest() {
        let mut rest = 0.0;
        assert_eq!(notches(&mut rest, 30.0), 0);
        assert_eq!(notches(&mut rest, 30.0), 1);
        assert!((rest - 10.0).abs() < 1e-9);
        assert_eq!(notches(&mut rest, -120.0), -2);
        assert_eq!(notches(&mut rest, 100_000.0), 10, "one event turns ten at most");
    }

    #[test]
    fn a_frame_is_the_display_s_pixels_as_jpeg() {
        let (w, h) = (16, 8);
        let jpeg = encode(&vec![0x80; (w * h * 4) as usize], w, h, 75).unwrap();
        assert_eq!(&jpeg[..2], &[0xff, 0xd8]);
        assert!(encode(&[0; 10], w, h, 75).is_none(), "a short read is no frame");
    }
}
