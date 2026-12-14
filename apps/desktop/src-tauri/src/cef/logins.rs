//! Logins shared across the app's own browser (#215): a site the reader signs
//! in to from one session's tab, every session on this machine is signed in
//! to. The server's jar (`headless/logins.rs`) in a file of the app's own.
//!
//! **Each session keeps its own profile; only logins move.** Log in on a card
//! reads the session's cookies (`browser_login_begin`), Done reads them again
//! and keeps what changed (`browser_login_done`): in the jar, and in every
//! profile open now. A profile closing merges what browsing refreshed back
//! the same way (#529, `merge_closed` at context removal), diffed against
//! the cookies it held when it last took the jar (`BASELINE`). A profile
//! opening later takes what
//! the jar learned since it last looked (`load`), told by the jar's own
//! clock in a mark beside its cookies — minus any copy its own persistent
//! cookies already beat on expiry, a rotation of its own that never
//! merged — so a cookie a session rotated after a login is never set back
//! to the jar's older copy.
//!
//! **Seeded once per home** from the profiles already on disk, the newest
//! copy of each cookie winning (`seed`). The jar's file is the mark.
//! Cookies for this machine and its network stay in their own profile
//! (`logins::shared`): each session's dev server would read the others'.

use cef::*;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::os::raw::c_int;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use crate::headless::logins::{self as jar, Changes};

/// Each session's cookies at its Log in, until its Done.
static BEFORE: Mutex<BTreeMap<String, Vec<Value>>> = Mutex::new(BTreeMap::new());

/// Each open profile's cookies as it last took the jar (at open, at a
/// spread, at its own Done): what its close diffs against, so only what
/// browsing changed merges back. A cookie the jar set into the profile
/// carries the set's time as its creation, so creation alone cannot tell a
/// rotation from a load — the baseline can.
static BASELINE: Mutex<BTreeMap<String, Vec<Value>>> = Mutex::new(BTreeMap::new());

/// Moves `session`'s baseline forward by exactly `changes` — the ones it
/// just took from the jar — rather than re-reading its cookies, which would
/// absorb refreshes its own browsing made that no merge has seen yet.
fn advance_baseline(session: &str, changes: &Changes) {
    if let Some(base) = BASELINE.lock().unwrap().get_mut(session) {
        let gone: std::collections::HashSet<jar::Key> = changes.removed.iter().chain(changes.set.iter()).map(jar::key).collect();
        base.retain(|c| !gone.contains(&jar::key(c)));
        base.extend(changes.set.iter().cloned());
    }
}

static SEEDED: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();

/// A profile's mark: the jar's clock (ms) as far as the profile has taken it.
fn seen_path(session: &str) -> PathBuf {
    super::browser_dir().join(session).join("wain-logins-seen")
}

fn seen(session: &str) -> u64 {
    std::fs::read_to_string(seen_path(session)).ok().and_then(|t| t.trim().parse().ok()).unwrap_or(0)
}

/// Never makes the profile's directory: one being purged would come back.
fn mark_seen(session: &str, at: u64) {
    let _ = std::fs::write(seen_path(session), at.to_string());
}

/// CEF's time is microseconds since 1601; the jar's, Unix seconds.
const FROM_1601: f64 = 11_644_473_600.0;

fn unix(t: &Basetime) -> f64 {
    t.val as f64 / 1e6 - FROM_1601
}

fn basetime(secs: f64) -> Basetime {
    Basetime { val: ((secs + FROM_1601) * 1e6) as i64 }
}

/// A CEF cookie as `Storage.getCookies` answers one, which is what the jar
/// code reads, plus when it was made, for the seed.
fn to_json(c: &Cookie) -> Value {
    let mut cookie = json!({
        "name": c.name.to_string(),
        "value": c.value.to_string(),
        "domain": c.domain.to_string(),
        "path": c.path.to_string(),
        "secure": c.secure != 0,
        "httpOnly": c.httponly != 0,
        "session": c.has_expires == 0,
        "expires": if c.has_expires != 0 { json!(unix(&c.expires)) } else { json!(-1) },
        "creation": unix(&c.creation),
    });
    let same_site = [
        (CookieSameSite::NO_RESTRICTION, "None"),
        (CookieSameSite::LAX_MODE, "Lax"),
        (CookieSameSite::STRICT_MODE, "Strict"),
    ];
    if let Some((_, name)) = same_site.iter().find(|(s, _)| *s == c.same_site) {
        cookie["sameSite"] = json!(name);
    }
    let priority = [(CookiePriority::LOW, "Low"), (CookiePriority::MEDIUM, "Medium"), (CookiePriority::HIGH, "High")];
    if let Some((_, name)) = priority.iter().find(|(p, _)| *p == c.priority) {
        cookie["priority"] = json!(name);
    }
    cookie
}

/// What `set_cookie` takes for a jar cookie: a URL on its host, and no domain
/// for a host-only cookie, which naming one would widen to every subdomain.
/// The URL is `https` whatever the cookie: Chromium refuses a secure cookie,
/// or a delete of one, from `http`, and a tombstone no longer says which.
fn from_json(c: &Value) -> Option<(CefString, Cookie)> {
    let field = |name: &str| c[name].as_str().unwrap_or_default();
    let domain = field("domain");
    let host = domain.trim_start_matches('.');
    if host.is_empty() || field("name").is_empty() {
        return None;
    }
    let path = Some(field("path")).filter(|p| p.starts_with('/')).unwrap_or("/");
    let url = format!("https://{host}{path}");
    let expires = c["expires"].as_f64().filter(|e| *e > 0.0);
    let cookie = Cookie {
        name: CefString::from(field("name")),
        value: CefString::from(field("value")),
        domain: CefString::from(if domain.starts_with('.') { domain } else { "" }),
        path: CefString::from(path),
        secure: (c["secure"] == true) as c_int,
        httponly: (c["httpOnly"] == true) as c_int,
        has_expires: expires.is_some() as c_int,
        expires: expires.map(basetime).unwrap_or_default(),
        same_site: match field("sameSite") {
            "None" => CookieSameSite::NO_RESTRICTION,
            "Lax" => CookieSameSite::LAX_MODE,
            "Strict" => CookieSameSite::STRICT_MODE,
            _ => CookieSameSite::UNSPECIFIED,
        },
        priority: match field("priority") {
            "Low" => CookiePriority::LOW,
            "High" => CookiePriority::HIGH,
            _ => CookiePriority::MEDIUM,
        },
        ..Default::default()
    };
    Some((CefString::from(url.as_str()), cookie))
}

wrap_cookie_visitor! {
    struct Collect {
        into: tokio::sync::mpsc::UnboundedSender<Value>,
    }

    impl CookieVisitor {
        fn visit(&self, cookie: Option<&Cookie>, _count: c_int, _total: c_int, _delete: Option<&mut c_int>) -> c_int {
            if let Some(cookie) = cookie {
                let _ = self.into.send(to_json(cookie));
            }
            1
        }
    }
}

/// Every cookie a profile holds. CEF visits them on the main thread and lets
/// the visitor go after the last, or at once where there are none, which is
/// what closes the channel. A read cut short is an error, never a short list:
/// read at Done, every missing cookie would look like a sign-out.
async fn all(ctx: RequestContext) -> Result<Vec<Value>, String> {
    let (visiting, mut rx) = start_read(ctx)?;
    if !visiting.await.unwrap_or(false) {
        return Err("Chromium could not read the cookies".into());
    }
    collect(rx).await
}

/// Starts a cookie read on the main thread and answers its visiting flag and
/// the stream it delivers on. Split from [`all`] so `load` can queue the
/// read ahead of the sets it applies right after, still on the main thread:
/// the cookie manager answers in the order it was called, so the read sees
/// the profile as it stood before those sets.
fn start_read(
    ctx: RequestContext,
) -> Result<
    (tokio::sync::oneshot::Receiver<bool>, tokio::sync::mpsc::UnboundedReceiver<Value>),
    String,
> {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    let (started, visiting) = tokio::sync::oneshot::channel();
    super::on_main(move || {
        let visiting = ctx.cookie_manager(None).is_some_and(|m| m.visit_all_cookies(Some(&mut Collect::new(tx))) == 1);
        let _ = started.send(visiting);
    })?;
    Ok((visiting, rx))
}

/// Drains a started cookie read, bounded.
async fn collect(mut rx: tokio::sync::mpsc::UnboundedReceiver<Value>) -> Result<Vec<Value>, String> {
    let mut cookies = Vec::new();
    let read = async {
        while let Some(cookie) = rx.recv().await {
            cookies.push(cookie);
        }
    };
    tokio::time::timeout(Duration::from_secs(20), read)
        .await
        .map_err(|_| "Chromium took too long to read the cookies")?;
    Ok(cookies)
}

/// Sets and deletes what a profile is told of. Main thread. CEF holds a call
/// made before the profile is ready until it is, ahead of its first page.
fn apply(ctx: &RequestContext, changes: &Changes) {
    let Some(manager) = ctx.cookie_manager(None) else { return };
    for (url, cookie) in changes.set.iter().filter_map(from_json) {
        manager.set_cookie(Some(&url), Some(&cookie), None);
    }
    for (url, cookie) in changes.removed.iter().filter_map(from_json) {
        manager.delete_cookies(Some(&url), Some(&cookie.name), None);
    }
}

/// A session's profile opening (`context_for`): what the jar learned since
/// it last looked, applied on the main thread ahead of the first page, as
/// before. A read of the profile's own cookies is queued just before those
/// sets, so it answers what the profile held before them; in a follow-up
/// task, any jar copy the read shows the profile already beating on expiry
/// — a fresher rotation of its own that never merged, the app having quit
/// before its close — is set back to the profile's copy, and the baseline
/// the close diffs against is taken from that read with what was applied
/// (and not corrected) folded in.
pub(super) fn load(session: &str, ctx: &RequestContext) {
    let seen_before = seen(session);
    let (changes, newest) = jar::since(&jar::app_jar_path(), seen_before);
    let reading = start_read(ctx.clone());
    if !changes.is_empty() {
        apply(ctx, &changes);
    }
    if newest > seen_before {
        // A new profile's directory is not there until Chromium writes it, and
        // a lost mark would set the whole jar over the profile next time.
        let _ = std::fs::create_dir_all(super::browser_dir().join(session));
        mark_seen(session, newest);
    }
    let ctx = ctx.clone();
    let session = session.to_string();
    tauri::async_runtime::spawn(async move {
        let Ok((visiting, rx)) = reading else { return };
        if !visiting.await.unwrap_or(false) {
            return;
        }
        let Ok(held) = collect(rx).await else { return };
        let held_expiry: std::collections::HashMap<jar::Key, f64> = held
            .iter()
            .filter_map(|c| Some((jar::key(&jar::param(c)), c["expires"].as_f64().filter(|e| *e > 0.0)?)))
            .collect();
        let beaten = |c: &Value| {
            matches!((held_expiry.get(&jar::key(c)), c["expires"].as_f64()), (Some(h), Some(i)) if *h > i)
        };
        let beaten_sets: Vec<Value> = changes.set.iter().filter(|c| beaten(c)).cloned().collect();
        if !beaten_sets.is_empty() {
            // Set the profile's own fresher copies back over the jar's.
            let restore: Vec<Value> = held
                .iter()
                .filter(|c| beaten_sets.iter().any(|s| jar::key(s) == jar::key(&jar::param(c))))
                .map(jar::param)
                .collect();
            let correction = Changes { set: restore, removed: Vec::new() };
            let ctx = ctx.clone();
            let _ = super::on_main(move || apply(&ctx, &correction));
        }
        let kept_sets: Vec<Value> = changes.set.iter().filter(|c| !beaten(c)).cloned().collect();
        let mut base: Vec<Value> = held.iter().map(|c| jar::param(c)).collect();
        let gone: std::collections::HashSet<jar::Key> =
            changes.removed.iter().chain(kept_sets.iter()).map(jar::key).collect();
        base.retain(|c| !gone.contains(&jar::key(c)));
        base.extend(kept_sets);
        BASELINE.lock().unwrap().insert(session, base);
    });
}

/// Hands what the jar just kept, at `at`, to every profile open now but
/// `from`, whose own it is, and marks each as having taken it. On the main
/// thread, as a profile opens, so one opening meanwhile is either reached
/// here or reads the jar after the write.
fn spread(from: Option<String>, changes: Changes, at: u64) -> Result<(), String> {
    super::on_main(move || {
        let open: Vec<(String, RequestContext)> =
            super::CONTEXTS.lock().unwrap().iter().flatten().map(|(s, c)| (s.clone(), c.clone())).collect();
        for (session, ctx) in open {
            let own = from.as_deref() == Some(session.as_str());
            if !own {
                apply(&ctx, &changes);
            }
            mark_seen(&session, at);
            // A recipient's baseline moves by exactly what it just took, or
            // its close would merge the spread back as its own browsing's
            // work. The source profile's baseline is advanced by its own
            // Done instead.
            if !own {
                advance_baseline(&session, &changes);
            }
        }
    })
}

/// The session's profile, made where it has none yet: Log in opened its page
/// a moment ago, and that tab's own call came first on the main thread.
async fn context(session: &str) -> Result<RequestContext, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let session = session.to_string();
    super::on_main(move || {
        let ctx = (*super::STARTED.lock().unwrap() == Some(true)).then(|| super::context_for(&session)).flatten();
        let _ = tx.send(ctx);
    })?;
    rx.await.ok().flatten().ok_or_else(|| "Chromium is not running".into())
}

/// Log in on a card in this app's browser (#215): the session's cookies as
/// they stand, so its Done keeps only what the login changed. Read at once,
/// never behind the seed, or a login finished meanwhile would be in it.
#[tauri::command]
pub async fn browser_login_begin(session_id: String) -> Result<(), String> {
    let before = all(context(&session_id).await?).await?;
    BEFORE.lock().unwrap().insert(session_id, before);
    Ok(())
}

/// Done on that card: what the login changed, into the jar and every other
/// profile open now. Nothing where its Log in was never read.
#[tauri::command]
pub async fn browser_login_done(session_id: String) -> Result<(), String> {
    let Some(before) = BEFORE.lock().unwrap().remove(&session_id) else { return Ok(()) };
    let ctx = context(&session_id).await?;
    // Until the reads settle: a sign-in's rotating cookies can land after
    // Done is pressed, and a diff read in that gap saves half a login (#529).
    let mut after = all(ctx.clone()).await?;
    for _ in 0..10 {
        tokio::time::sleep(Duration::from_millis(200)).await;
        let cur = all(ctx.clone()).await?;
        if jar::same_cookies(&after, &cur) {
            break;
        }
        after = cur;
    }
    let mut changes = jar::changes(&before, &after);
    changes.set.retain(jar::shared);
    changes.removed.retain(jar::shared);
    if changes.is_empty() {
        return Ok(());
    }
    // After the seed, which skips a jar already on disk.
    seeded().await;
    let sets: Vec<(u64, Value)> = changes.set.iter().map(|c| (u64::MAX, c.clone())).collect();
    let merged = jar::merge_in_at(&jar::app_jar_path(), &sets, &changes.removed, u64::MAX, false)
        .map_err(|e| format!("could not keep the login: {e}"))?;
    advance_baseline(&session_id, &merged.applied);
    spread(Some(session_id), merged.applied, merged.at)
}

/// Merges a closing profile's refreshed cookies back into the jar (#529):
/// what browsing changed since the profile last took the jar, against its
/// recorded baseline. Untouched copies — jar-loaded ones carry the load's
/// time as their creation — are not merged, and a changed copy carries its
/// real vintage (its creation) into the jar guard, so a profile closing
/// late with an older rotation loses to a fresher one already saved. A
/// sign-out made by browsing, with no card, still sticks. Nothing is
/// spread to other profiles: a live profile's own copies are at least as
/// fresh as a closing one's, and the jar is where they meet at next open.
/// Nothing without a baseline. Spawns its own task: the caller is the main
/// thread, taking the context out of the map.
pub(super) fn merge_closed(session: String, ctx: RequestContext) {
    tauri::async_runtime::spawn(async move {
        let Some(before) = BASELINE.lock().unwrap().remove(&session) else { return };
        let Ok(cookies) = all(ctx).await else { return };
        seeded().await;
        let mut changes = jar::changes(&before, &cookies);
        changes.set.retain(jar::shared);
        changes.removed.retain(jar::shared);
        if changes.is_empty() {
            return;
        }
        let created: std::collections::HashMap<jar::Key, u64> = cookies
            .iter()
            .map(|c| (jar::key(&jar::param(c)), (c["creation"].as_f64().unwrap_or(0.0) * 1000.0) as u64))
            .collect();
        let sets: Vec<(u64, Value)> =
            changes.set.iter().map(|c| (created.get(&jar::key(c)).copied().unwrap_or(0), c.clone())).collect();
        if let Err(e) = jar::merge_in(&jar::app_jar_path(), &sets, &changes.removed, u64::MAX) {
            eprintln!("[browser] could not merge {session}'s cookies back: {e}");
        }
    });
}

/// Starts the seed with Chromium, so logins from before the jar are shared
/// from the first tab on, not from the first Log in.
pub(super) fn start_seed() {
    tauri::async_runtime::spawn(seeded());
}

async fn seeded() {
    SEEDED.get_or_init(seed).await;
}

/// Once per home: every profile on disk read, the newest copy of each cookie
/// kept. A profile no tab has open is opened for the read alone.
async fn seed() {
    let path = jar::app_jar_path();
    if path.exists() {
        return;
    }
    let mut found = Vec::new();
    for session in profiles() {
        let open = super::CONTEXTS.lock().unwrap().as_ref().and_then(|m| m.get(&session).cloned());
        let ctx = match open {
            Some(ctx) => Some(ctx),
            None => {
                let (tx, rx) = tokio::sync::oneshot::channel();
                let cache = super::browser_dir().join(&session);
                let posted = super::on_main(move || {
                    let settings = RequestContextSettings {
                        cache_path: super::path_str(&cache),
                        persist_session_cookies: 1,
                        ..Default::default()
                    };
                    let _ = tx.send(request_context_create_context(Some(&settings), None));
                });
                if posted.is_err() {
                    return;
                }
                rx.await.ok().flatten()
            }
        };
        let Some(ctx) = ctx else { continue };
        match all(ctx).await {
            Ok(cookies) => found.extend(
                cookies.iter().map(|c| ((c["creation"].as_f64().unwrap_or(0.0) * 1000.0) as u64, jar::param(c))),
            ),
            Err(e) => eprintln!("[browser] seeding logins: {session}'s profile: {e}"),
        }
    }
    let now =
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0);
    let set: Vec<Value> = jar::newest(found.into_iter(), now).into_iter().filter(jar::shared).collect();
    let count = set.len();
    let changes = Changes { set, removed: Vec::new() };
    match jar::keep_in(&path, &changes) {
        Ok((_, at)) => {
            eprintln!("[browser] seeded the shared logins with {count} cookies");
            let _ = spread(None, changes, at);
        }
        Err(e) => eprintln!("[browser] could not seed the shared logins: {e}"),
    }
}

/// Every session's profile on disk: the uuid-named directories, as the launch
/// sweep judges them.
fn profiles() -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(super::browser_dir()) else { return Vec::new() };
    entries
        .flatten()
        .filter(|e| e.path().is_dir())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|name| uuid::Uuid::parse_str(name).is_ok())
        .collect()
}
