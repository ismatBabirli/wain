//! Cookies a server's browser keeps (#168): each session's own across the
//! idle shutdown, and the logins a reader made by hand, shared by every
//! session on this server.
//!
//! **Two files, one rule.** A session's own cookies go into its profile
//! (`wain-cookies.json`) as its Chromium closes, so a cookie with no expiry
//! outlives the process, and they go with the profile when the session is
//! settled. The login jar (`browser/logins/cookies.json`) holds what a
//! reader's drive changed, and — since #529 — what a session's browsing
//! refreshed: at close or settle the session's cookies are merged back
//! (newest wins), so a site's rotating cookies (Google's PSIDTS/SIDCC
//! family) reach the jar instead of dying with the profile. A launch loads
//! both files, and where the two hold one cookie the one saved later wins.
//!
//! **Merged, never replaced.** Every vendor with saved profiles warns that
//! the last writer wins; here a drive changes the cookies it changed. A
//! cookie it removed — a sign-out — stays in the jar as a dated tombstone,
//! holding no value: a session closed before the sign-out still has the
//! cookie in its own file, and only something newer saying "gone" keeps it
//! from coming back signed in.
//!
//! Page storage (localStorage, IndexedDB) is not carried, so a site keeping
//! its login there is signed out in every other session.
//!
//! **The app's own browser keeps a jar of its own** (#215, `cef/logins.rs`):
//! the same file shape and code, at `browser/logins/app.json`, since the app
//! and the server are two processes and `JAR` serializes one.

use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

/// What a cookie is known by: two with the same key are one cookie to
/// Chromium, and the newer replaces the older.
pub(crate) type Key = (String, String, String, String);

pub(crate) fn key(cookie: &Value) -> Key {
    let field = |name: &str| cookie[name].as_str().unwrap_or_default().to_string();
    let partition = cookie["partitionKey"]["topLevelSite"].as_str().unwrap_or_default().to_string();
    (field("name"), field("domain"), field("path"), partition)
}

/// A cookie `Storage.getCookies` answered, as `Storage.setCookies` takes it
/// back: only `CookieParam`'s fields, and no expiry on a session cookie, or
/// it would be set to expire at `-1`.
pub(crate) fn param(cookie: &Value) -> Value {
    const KEPT: &[&str] = &[
        "name", "value", "domain", "path", "secure", "httpOnly", "sameSite", "priority", "sourceScheme", "sourcePort",
        "partitionKey",
    ];
    let mut param = Map::new();
    for name in KEPT {
        if let Some(value) = cookie.get(*name).filter(|v| !v.is_null()) {
            param.insert((*name).into(), value.clone());
        }
    }
    let expires = cookie["expires"].as_f64().filter(|e| *e > 0.0 && cookie["session"] != true);
    if let Some(expires) = expires {
        param.insert("expires".into(), json!(expires));
    }
    Value::Object(param)
}

fn expired(cookie: &Value, now_secs: f64) -> bool {
    cookie["expires"].as_f64().is_some_and(|e| e > 0.0 && e < now_secs)
}

/// Google's rotating sign-in family: short-lived cookies the site reissues
/// while a session browses, sometimes landing under a new partition key.
/// A rotation in flight at a diff reads as the old copy gone, so these are
/// never tombstoned and an expired copy never replaces a live jar entry —
/// the failure behind #529's stale logins.
fn rotating(cookie: &Value) -> bool {
    let name = cookie["name"].as_str().unwrap_or_default();
    name.ends_with("PSIDTS") || name.ends_with("PSIDCC") || name.ends_with("SIDCC")
}

/// Name, domain and path alone: the parts of a key a rotation keeps while
/// its partition key moves.
fn triple(cookie: &Value) -> (String, String, String) {
    let (name, domain, path, _) = key(cookie);
    (name, domain, path)
}

/// A removed cookie as the jar keeps it: its key and expiry, never its value.
/// A login on the site again replaces it, so the jar never holds more than
/// one entry per cookie. An expiry already past is not copied: carrying the
/// dead cookie's own expiry made the tombstone expire with it, so the write
/// dropped both the tombstone and the live entry it had just replaced.
fn tombstone(cookie: &Value, now_secs: f64) -> Value {
    let mut gone = json!({ "removed": true });
    for name in ["name", "domain", "path", "partitionKey"] {
        if let Some(value) = cookie.get(name) {
            gone[name] = value.clone();
        }
    }
    if cookie["expires"].as_f64().is_some_and(|e| e > now_secs) {
        gone["expires"] = cookie["expires"].clone();
    }
    gone
}

pub(crate) fn removed(cookie: &Value) -> bool {
    cookie["removed"] == true
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// What a drive did to the browser's cookies: set or changed, and removed.
#[derive(Debug, Default, PartialEq, Clone)]
pub(crate) struct Changes {
    pub set: Vec<Value>,
    pub removed: Vec<Value>,
}

impl Changes {
    pub fn is_empty(&self) -> bool {
        self.set.is_empty() && self.removed.is_empty()
    }
}

/// The cookies `after` holds that `before` did not, or held otherwise, and
/// the ones it lost. Both as `param` shapes.
pub(crate) fn changes(before: &[Value], after: &[Value]) -> Changes {
    let before: HashMap<Key, Value> = before.iter().map(|c| (key(c), param(c))).collect();
    let after: HashMap<Key, Value> = after.iter().map(|c| (key(c), param(c))).collect();
    let mut set: Vec<Value> = after.iter().filter(|(k, c)| before.get(*k) != Some(*c)).map(|(_, c)| c.clone()).collect();
    // A rotating cookie that moved partition between the reads is a rotation,
    // not a removal: its new copy is in `set` above.
    let rotated_to: std::collections::HashSet<(String, String, String)> =
        after.values().filter(|c| rotating(c)).map(triple).collect();
    let mut removed: Vec<Value> = before
        .iter()
        .filter(|(k, c)| !after.contains_key(*k) && !(rotating(c) && rotated_to.contains(&triple(c))))
        .map(|(_, c)| c.clone())
        .collect();
    // A stable order, for the file and the tests.
    set.sort_by_key(key);
    removed.sort_by_key(key);
    Changes { set, removed }
}

/// `browser/logins/cookies.json`, beside the profiles and never named like
/// one, so neither settle nor the launch sweep reaches it.
fn jar_path() -> PathBuf {
    super::browser_dir().join("logins").join("cookies.json")
}

/// The app's jar (#215): logins made in its own browser, for every session
/// on this machine.
#[cfg_attr(not(feature = "cef"), allow(dead_code))]
pub(crate) fn app_jar_path() -> PathBuf {
    super::browser_dir().join("logins").join("app.json")
}

fn own_path(session: &str) -> PathBuf {
    super::browser_dir().join(session).join("wain-cookies.json")
}

/// One writer at a time: two drives finishing together would each read the
/// jar and write back their own copy.
static JAR: Mutex<()> = Mutex::new(());

/// Each cookie in the jar with when it was saved, in ms.
pub(crate) fn read_jar(jar: &Path) -> Vec<(u64, Value)> {
    let Ok(text) = std::fs::read_to_string(jar) else { return Vec::new() };
    let Ok(jar) = serde_json::from_str::<Value>(&text) else { return Vec::new() };
    jar["cookies"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|k| Some((k["saved"].as_u64()?, k.get("cookie")?.clone())))
        .collect()
}

/// What a merge into a jar applied, and the jar's state after it.
#[derive(Debug)]
pub(crate) struct Merged {
    /// Live cookies the jar now holds.
    pub count: usize,
    /// When the merge saved them, in ms: the jar's clock others sync by.
    #[cfg_attr(not(feature = "cef"), allow(dead_code))]
    pub at: u64,
    /// The changes that landed, for handing to running browsers. A copy the
    /// jar already beat is not in here, so it is never set back.
    pub applied: Changes,
}

/// Folds `sets` and `removed` into the jar at `path`, newest wins. Each set
/// carries the vintage (ms) of the copy it came from — its creation for a
/// profile merge, `u64::MAX` for a diff whose baseline already proves the
/// change is the session's newest. A vintage older than a tombstone's saved
/// stamp loses to it, so an older session closing late never brings back a
/// login a reader removed; between live copies, the later expiry wins (see
/// below). Rotating cookies are
/// never tombstoned and never overwrite a live entry with an expired copy;
/// a rotating set also drops same-name copies left under other partitions.
/// Expired live cookies are dropped on the way, as is a tombstone past the
/// expiry it carried; a tombstone with no expiry — a session cookie's
/// sign-out — stays until a login replaces it.
pub(crate) fn merge_in(path: &Path, sets: &[(u64, Value)], removed_cookies: &[Value], removed_at: u64) -> std::io::Result<Merged> {
    merge_in_at(path, sets, removed_cookies, removed_at, true)
}

/// [`merge_in`] with expiry ordering of live copies switched per caller:
/// true for a close merge, where two sessions' rotations race; false for
/// a drive's Done, whose reader just made the login and must always win,
/// whatever expiry the site gave it.
pub(crate) fn merge_in_at(
    path: &Path,
    sets: &[(u64, Value)],
    removed_cookies: &[Value],
    removed_at: u64,
    by_expiry: bool,
) -> std::io::Result<Merged> {
    let _one = JAR.lock().unwrap_or_else(|e| e.into_inner());
    let now = now_ms();
    let now_secs = now as f64 / 1000.0;
    let mut jar: HashMap<Key, (u64, Value)> = read_jar(path).into_iter().map(|(at, c)| (key(&c), (at, c))).collect();
    let mut applied = Changes::default();
    for cookie in removed_cookies {
        // Past its own expiry is no sign-out: Chromium dropped it, the site
        // did not, and another session's refreshed copy may still be live.
        if rotating(cookie) || expired(cookie, now_secs) {
            continue;
        }
        let k = key(cookie);
        // On a close merge, a live jar copy unlike the one being removed is
        // a login saved since this session launched (or a different
        // account's): losing this cookie must not erase it. A drive's
        // sign-out always tombstones: the reader just made it.
        if jar.get(&k).is_some_and(|(at, c)| *at > removed_at || (by_expiry && !removed(c) && c["value"] != cookie["value"])) {
            continue;
        }
        jar.insert(k, (now, tombstone(cookie, now_secs)));
        applied.removed.push(cookie.clone());
    }
    for (at, cookie) in sets {
        if rotating(cookie) && expired(cookie, now_secs) {
            continue;
        }
        let k = key(cookie);
        // The saved stamp is a merge time; a CEF copy's vintage is its
        // creation, not on that clock, so the stamp guards only against a
        // tombstone — what it protects. Live copies order by expiry below.
        if jar.get(&k).is_some_and(|(saved, c)| removed(c) && *saved > *at) {
            continue;
        }
        // A persistent live copy the jar already holds with a later expiry
        // is a fresher rotation of the same cookie: rotations carry their
        // expiry forward from when they were issued, so expiry orders them
        // even where no creation time is known (headless) and closes race.
        // A tombstone's carried expiry never blocks a later login.
        let later = jar
            .get(&k)
            .filter(|(_, c)| !removed(c))
            .and_then(|(_, c)| c["expires"].as_f64())
            .zip(cookie["expires"].as_f64());
        if by_expiry {
            if let Some((held, incoming)) = later {
                if held > incoming {
                    continue;
                }
            }
        }
        if rotating(cookie) {
            let t = triple(cookie);
            jar.retain(|k, _| !(k != &key(cookie) && triple_of(k) == t));
        }
        jar.insert(k, (now, cookie.clone()));
        applied.set.push(cookie.clone());
    }
    let mut cookies: Vec<(u64, Value)> = jar
        .into_values()
        .filter(|(_, c)| !expired(c, now_secs) || (removed(c) && c.get("expires").is_none()))
        .collect();
    cookies.sort_by_key(|(_, c)| key(c));
    let count = cookies.iter().filter(|(_, c)| !removed(c)).count();
    let file = json!({ "cookies": cookies.into_iter().map(|(saved, cookie)| json!({ "saved": saved, "cookie": cookie })).collect::<Vec<_>>() });
    let dir = path.parent().map(PathBuf::from).unwrap_or_default();
    std::fs::create_dir_all(&dir)?;
    // Logins, readable by this account alone.
    crate::platform::set_mode(&dir, 0o700)?;
    crate::store::write_private_atomic(path, file.to_string().as_bytes())?;
    Ok(Merged { count, at: now, applied })
}

fn triple_of(k: &Key) -> (String, String, String) {
    (k.0.clone(), k.1.clone(), k.2.clone())
}

/// Folds a drive's changes into the server jar.
pub(super) fn keep(changes: &Changes) -> std::io::Result<Merged> {
    let sets: Vec<(u64, Value)> = changes.set.iter().map(|c| (u64::MAX, c.clone())).collect();
    merge_in_at(&jar_path(), &sets, &changes.removed, u64::MAX, false)
}

/// [`merge_in_at`] a whole [`Changes`] into the jar at `path`, also answering
/// when it saved them, with no expiry ordering: a drive's login always wins.
pub(crate) fn keep_in(path: &Path, changes: &Changes) -> std::io::Result<(usize, u64)> {
    let sets: Vec<(u64, Value)> = changes.set.iter().map(|c| (u64::MAX, c.clone())).collect();
    merge_in_at(path, &sets, &changes.removed, u64::MAX, false).map(|m| (m.count, m.at))
}

/// What the jar at `path` learned after `seen` (ms), sign-outs included, and
/// when it last learned anything. A profile that took the jar up to `seen`
/// takes these alone, so a cookie it rotated since is never set back.
#[cfg_attr(not(feature = "cef"), allow(dead_code))]
pub(crate) fn since(path: &Path, seen: u64) -> (Changes, u64) {
    let jar = {
        let _one = JAR.lock().unwrap_or_else(|e| e.into_inner());
        read_jar(path)
    };
    let newest = jar.iter().map(|(at, _)| *at).max().unwrap_or(0).max(seen);
    let now_secs = now_ms() as f64 / 1000.0;
    let mut changes = Changes::default();
    for (_, cookie) in jar.into_iter().filter(|(at, _)| *at > seen) {
        if removed(&cookie) {
            changes.removed.push(cookie);
        } else if !expired(&cookie, now_secs) {
            changes.set.push(cookie);
        }
    }
    (changes, newest)
}

/// Whether a cookie may go to every session: never one for this machine or
/// its network, where each session's dev server would read the others'.
#[cfg_attr(not(feature = "cef"), allow(dead_code))]
pub(crate) fn shared(cookie: &Value) -> bool {
    let domain = cookie["domain"].as_str().unwrap_or_default().trim_start_matches('.').to_ascii_lowercase();
    let host = domain.trim_start_matches('[').trim_end_matches(']');
    if host.is_empty() || host == "localhost" || host.ends_with(".localhost") || host.ends_with(".local") {
        return false;
    }
    match host.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(ip)) => {
            let shared_space = ip.octets()[0] == 100 && ip.octets()[1] & 0xc0 == 64;
            !(ip.is_private() || ip.is_loopback() || ip.is_link_local() || ip.is_unspecified() || shared_space)
        }
        Ok(std::net::IpAddr::V6(ip)) => {
            let first = ip.segments()[0];
            !(ip.is_loopback() || ip.is_unspecified() || first & 0xfe00 == 0xfc00 || first & 0xffc0 == 0xfe80)
        }
        Err(_) => true,
    }
}

/// Writes a session's own cookies into its profile, as its Chromium closes.
pub(super) fn keep_own(session: &str, cookies: &[Value]) -> Result<(), String> {
    let file = json!({ "saved": now_ms(), "cookies": cookies.iter().map(param).collect::<Vec<_>>() });
    crate::store::write_private_atomic(&own_path(session), file.to_string().as_bytes()).map_err(|e| e.to_string())
}

/// Each running session's starting cookies, taken at its launch restore:
/// what a close diffs against, so only what browsing changed is merged back
/// and a cookie left untouched never overwrites a newer jar copy. In memory
/// only — a restart loses it, and that session's next close merges nothing.
static BASELINES: LazyLock<Mutex<HashMap<String, Vec<Value>>>> = LazyLock::new(Default::default);

/// Records what `session` started with, in `param` shape.
pub(crate) fn note_baseline(session: &str, cookies: &[Value]) {
    BASELINES.lock().unwrap().insert(session.to_string(), cookies.iter().map(param).collect());
}

/// Takes and forgets `session`'s starting cookies, if it has them recorded.
pub(super) fn take_baseline(session: &str) -> Option<Vec<Value>> {
    BASELINES.lock().unwrap().remove(session)
}

/// Moves `session`'s baseline forward by exactly `changes` — the ones a
/// drive of its own just kept — rather than re-reading its cookies, which
/// would absorb refreshes its browsing made that no merge has seen yet.
pub(crate) fn advance_baseline(session: &str, changes: &Changes) {
    if let Some(base) = BASELINES.lock().unwrap().get_mut(session) {
        let gone: std::collections::HashSet<Key> = changes.removed.iter().chain(changes.set.iter()).map(key).collect();
        base.retain(|c| !gone.contains(&key(c)));
        base.extend(changes.set.iter().cloned());
    }
}

/// Whether two cookie reads answer the same, field for field.
pub(crate) fn same_cookies(a: &[Value], b: &[Value]) -> bool {
    let index = |v: &[Value]| v.iter().map(|c| (key(c), param(c))).collect::<HashMap<Key, Value>>();
    index(a) == index(b)
}

/// Every cookie the session's Chromium holds, waited on until two reads a
/// short wait apart agree: at a sign-in's Done the site's rotating cookies
/// can still be landing, and a diff read in that gap saves half a login.
/// Bounded, so a site setting cookies forever still answers.
pub(super) async fn all_stable(session: &str) -> Result<Vec<Value>, String> {
    let mut prev = all(session).await?;
    for _ in 0..10 {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        let cur = all(session).await?;
        if same_cookies(&prev, &cur) {
            return Ok(cur);
        }
        prev = cur;
    }
    Ok(prev)
}

/// Merges what browsing changed in `session`'s Chromium into the jar, from
/// the cookies it held at close against the ones it started with. Nothing is
/// pushed to other running browsers: a live session's own copies are at
/// least as fresh as a closing one's, and the jar is where they meet at the
/// next launch. Nothing without a recorded baseline, or every cookie it
/// holds would read as its browsing's work.
pub(super) fn merge_on_close(session: &str, cookies: &[Value]) {
    let Some(before) = take_baseline(session) else { return };
    let mut changes = changes(&before, cookies);
    // Browsing changes include this session's dev-server cookies, which are
    // its own: cookies ignore ports, so sharing them would sign every other
    // session in as this one's dev app. A reader's drive keeps what it
    // changed unfiltered, as before; an agent's browsing does not.
    changes.set.retain(shared);
    changes.removed.retain(shared);
    if changes.is_empty() {
        return;
    }
    let sets: Vec<(u64, Value)> = changes.set.iter().map(|c| (u64::MAX, c.clone())).collect();
    if let Err(e) = merge_in(&jar_path(), &sets, &changes.removed, u64::MAX) {
        eprintln!("[headless] could not merge {session}'s cookies back: {e}");
    }
}

/// Merges a still-running session's cookies back before its profile goes,
/// for settle and delete. A Chromium already gone merged at its close, or
/// crashed: either way its baseline goes unmerged.
pub(crate) async fn merge_live(session: &str) {
    if !BASELINES.lock().unwrap().contains_key(session) {
        return;
    }
    match all(session).await {
        Ok(cookies) => merge_on_close(session, &cookies),
        Err(_) => {
            take_baseline(session);
        }
    }
}

/// Every cookie the session's Chromium holds.
pub(super) async fn all(session: &str) -> Result<Vec<Value>, String> {
    let reply = super::call(session, None, "Storage.getCookies", json!({})).await?;
    Ok(reply["cookies"].as_array().cloned().unwrap_or_default())
}

/// What a session's Chromium starts with: its own cookies and the jar's, the
/// newer of each kept.
fn to_restore(session: &str) -> Vec<Value> {
    let own = std::fs::read_to_string(own_path(session)).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok());
    let own_saved = own.as_ref().and_then(|o| o["saved"].as_u64()).unwrap_or(0);
    let own: Vec<(u64, Value)> = own
        .as_ref()
        .and_then(|o| o["cookies"].as_array().cloned())
        .unwrap_or_default()
        .into_iter()
        .map(|c| (own_saved, c))
        .collect();
    let jar = {
        let _one = JAR.lock().unwrap_or_else(|e| e.into_inner());
        read_jar(&jar_path())
    };
    newest(own.into_iter().chain(jar), now_ms() as f64 / 1000.0)
}

/// The newest saved copy of each cookie, the expired and the removed left out.
pub(crate) fn newest(cookies: impl Iterator<Item = (u64, Value)>, now_secs: f64) -> Vec<Value> {
    let mut by_key: HashMap<Key, (u64, Value)> = HashMap::new();
    for (saved, cookie) in cookies {
        let k = key(&cookie);
        if by_key.get(&k).is_none_or(|(at, _)| saved >= *at) {
            by_key.insert(k, (saved, cookie));
        }
    }
    let mut out: Vec<Value> =
        by_key.into_values().map(|(_, c)| c).filter(|c| !expired(c, now_secs) && !removed(c)).collect();
    out.sort_by_key(key);
    out
}

/// Loads a freshly launched Chromium's cookies, before its first tab, and
/// records them as the baseline its close merges against.
pub(super) async fn restore(session: &str) {
    let cookies = to_restore(session);
    if !cookies.is_empty() {
        set(session, &cookies).await;
    }
    // What Chromium really holds: its own profile's persisted cookies
    // included, and minus any the restore could not set. The list above is
    // only what was asked for — diffing a close against it would read a
    // profile cookie the jar had since tombstoned as this session's set,
    // undoing the sign-out, and a refused set as a removal.
    match all(session).await {
        Ok(held) => note_baseline(session, &held),
        Err(_) => {
            take_baseline(session);
        }
    }
}

/// Sets `cookies` in a session's Chromium. One refused cookie fails the
/// whole call, so a refusal is retried a cookie at a time and the rest land.
async fn set(session: &str, cookies: &[Value]) {
    if super::call(session, None, "Storage.setCookies", json!({ "cookies": cookies })).await.is_ok() {
        return;
    }
    for cookie in cookies {
        let _ = super::call(session, None, "Storage.setCookies", json!({ "cookies": [cookie] })).await;
    }
}

/// Hands a drive's changes to every other session's running Chromium: one
/// launched later reads the jar, but a running one would never see it.
pub(super) async fn push(from: &str, changes: &Changes) {
    // Set again already expired, a cookie is deleted, as a `Set-Cookie` with
    // a date in the past deletes it.
    let gone = changes.removed.iter().map(|c| {
        let mut c = c.clone();
        c["expires"] = json!(1);
        c
    });
    let all: Vec<Value> = changes.set.iter().cloned().chain(gone).collect();
    if all.is_empty() {
        return;
    }
    for session in super::running().into_iter().filter(|s| s != from) {
        set(&session, &all).await;
        // Its baseline moves by what it was sent, or its close would merge
        // the pushed login back as its own browsing's work.
        advance_baseline(&session, changes);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cookie(name: &str, value: &str) -> Value {
        json!({ "name": name, "value": value, "domain": ".linear.app", "path": "/", "expires": -1, "size": 12,
                "httpOnly": true, "secure": true, "session": true, "sameSite": "Lax", "priority": "Medium" })
    }

    #[test]
    fn a_session_cookie_goes_back_with_no_expiry() {
        let p = param(&cookie("sid", "a"));
        assert!(p.get("expires").is_none());
        assert!(p.get("size").is_none() && p.get("session").is_none(), "not CookieParam fields");
        assert_eq!(p["httpOnly"], true);
        let mut lasting = cookie("sid", "a");
        lasting["session"] = json!(false);
        lasting["expires"] = json!(2_000_000_000.0);
        assert_eq!(param(&lasting)["expires"], 2_000_000_000.0);
    }

    #[test]
    fn a_drive_keeps_what_it_changed_and_drops_what_it_removed() {
        let before = [cookie("sid", "old"), cookie("theme", "dark"), cookie("csrf", "x")];
        let after = [cookie("sid", "new"), cookie("theme", "dark"), cookie("token", "t")];
        let c = changes(&before, &after);
        let names = |v: &[Value]| v.iter().map(|c| c["name"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        assert_eq!(names(&c.set), ["sid", "token"], "an untouched cookie is not the drive's");
        assert_eq!(names(&c.removed), ["csrf"]);
        assert!(changes(&before, &before).is_empty());
    }

    #[test]
    fn the_newer_copy_of_a_cookie_wins() {
        let restored = newest([(10, cookie("sid", "stale")), (20, cookie("sid", "login")), (5, cookie("theme", "dark"))].into_iter(), 0.0);
        assert_eq!(restored.len(), 2);
        assert_eq!(restored.iter().find(|c| c["name"] == "sid").unwrap()["value"], "login");
        let restored = newest([(30, cookie("sid", "rotated")), (20, cookie("sid", "login"))].into_iter(), 0.0);
        assert_eq!(restored[0]["value"], "rotated");
    }

    #[test]
    fn a_sign_out_outranks_an_older_saved_login_and_a_newer_login_outranks_it() {
        let gone = tombstone(&param(&cookie("sid", "secret")), 0.0);
        assert!(gone.get("value").is_none(), "a tombstone keeps no value");
        // A session closed before the sign-out still has the login in its file.
        assert!(newest([(10, cookie("sid", "old")), (20, gone.clone())].into_iter(), 0.0).is_empty());
        // One that signed in again afterwards keeps its new login.
        let back = newest([(30, cookie("sid", "new")), (20, gone)].into_iter(), 0.0);
        assert_eq!(back[0]["value"], "new");
    }

    #[test]
    fn an_expired_cookie_is_never_restored() {
        let mut old = param(&cookie("sid", "a"));
        old["expires"] = json!(100.0);
        assert!(newest([(1, old)].into_iter(), 200.0).is_empty());
        assert_eq!(newest([(1, param(&cookie("sid", "a")))].into_iter(), 200.0).len(), 1, "a session cookie never expires here");
    }

    #[test]
    fn one_cookie_per_name_domain_path_and_partition() {
        let mut other_path = cookie("sid", "a");
        other_path["path"] = json!("/app");
        let mut partitioned = cookie("sid", "a");
        partitioned["partitionKey"] = json!({ "topLevelSite": "https://example.com", "hasCrossSiteAncestor": false });
        let all = newest([(1, cookie("sid", "a")), (1, other_path), (1, partitioned)].into_iter(), 0.0);
        assert_eq!(all.len(), 3);
    }

    #[test]
    fn a_profile_takes_only_what_the_jar_learned_since_it_looked() {
        let dir = std::env::temp_dir().join(format!("wain-jar-{}", uuid::Uuid::new_v4()));
        let jar = dir.join("app.json");
        let (_, first) = keep_in(&jar, &Changes { set: vec![param(&cookie("sid", "a"))], removed: vec![] }).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));
        let (_, second) = keep_in(&jar, &Changes { set: vec![param(&cookie("theme", "dark"))], removed: vec![param(&cookie("csrf", "x"))] }).unwrap();
        let (all, newest) = since(&jar, 0);
        assert_eq!(newest, second);
        assert_eq!(all.set.len(), 2);
        let (later, _) = since(&jar, first);
        assert_eq!(later.set.iter().map(|c| c["name"].as_str().unwrap()).collect::<Vec<_>>(), ["theme"], "a profile that saw the login keeps its own copy");
        assert_eq!(later.removed.len(), 1, "a sign-out since reaches it");
        assert!(later.removed[0].get("value").is_none());
        assert!(since(&jar, second).0.is_empty());
        assert_eq!(since(&dir.join("none.json"), 7), (Changes::default(), 7));
        let _ = std::fs::remove_dir_all(dir);
    }

    fn temp_jar() -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!("wain-jar-{}", uuid::Uuid::new_v4()));
        let jar = dir.join("cookies.json");
        (dir, jar)
    }

    /// A persistent copy of `cookie`s rotation-prone namesake, as `param` keeps it.
    fn lasting(name: &str, value: &str) -> Value {
        let mut c = cookie(name, value);
        c["domain"] = json!(".google.com");
        c["session"] = json!(false);
        c["expires"] = json!(2_000_000_000.0);
        param(&c)
    }

    fn saved_cookie(jar: &Path, name: &str) -> Option<(u64, Value)> {
        read_jar(jar).into_iter().find(|(_, c)| c["name"] == name)
    }

    #[test]
    fn a_rotating_cookie_is_never_saved_as_a_tombstone_or_expired() {
        let (dir, jar) = temp_jar();
        let name = "__Secure-1PSIDTS";
        keep_in(&jar, &Changes { set: vec![lasting(name, "fresh")], removed: vec![] }).unwrap();
        // A rotation in flight read as a removal at a diff: no tombstone lands.
        let merged = merge_in(&jar, &[], &[lasting(name, "fresh")], u64::MAX).unwrap();
        assert!(merged.applied.is_empty(), "a rotating removal never reaches the jar");
        let (_, kept) = saved_cookie(&jar, name).unwrap();
        assert_eq!(kept["value"], "fresh");
        assert_ne!(kept["removed"], true);
        // An already-expired rotating copy does not overwrite the live one.
        let mut dead = lasting(name, "stale");
        dead["expires"] = json!(100.0);
        let merged = merge_in(&jar, &[(u64::MAX, dead)], &[], u64::MAX).unwrap();
        assert!(merged.applied.is_empty());
        let (_, kept) = saved_cookie(&jar, name).unwrap();
        assert_eq!(kept["value"], "fresh", "the live copy survives an expired one");
        assert_eq!(kept["expires"], 2_000_000_000.0);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_cookie_past_its_own_expiry_is_no_sign_out() {
        let (dir, jar) = temp_jar();
        keep_in(&jar, &Changes { set: vec![lasting("sid", "refreshed")], removed: vec![] }).unwrap();
        // Another session's copy simply expired during its life: no tombstone
        // lands, and the jar's live refreshed copy stands.
        let mut gone = lasting("sid", "old");
        gone["expires"] = json!(100.0);
        let merged = merge_in(&jar, &[], &[gone], u64::MAX).unwrap();
        assert!(merged.applied.is_empty());
        let (_, kept) = saved_cookie(&jar, "sid").unwrap();
        assert_eq!(kept["value"], "refreshed");
        assert_ne!(kept["removed"], true);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_fresher_rotation_keeps_its_later_expiry_over_an_older_close() {
        let (dir, jar) = temp_jar();
        let mut fresh = lasting("token", "fresh");
        fresh["expires"] = json!(2_000_100_000.0);
        keep_in(&jar, &Changes { set: vec![fresh], removed: vec![] }).unwrap();
        // An idle session closing late, holding the same cookie rotated
        // earlier (its expiry carried forward from then): it does not win.
        let merged = merge_in(&jar, &[(u64::MAX, lasting("token", "older"))], &[], u64::MAX).unwrap();
        assert!(merged.applied.set.is_empty());
        assert_eq!(saved_cookie(&jar, "token").unwrap().1["value"], "fresh");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_close_removal_never_erases_a_newer_different_login() {
        let (dir, jar) = temp_jar();
        keep_in(&jar, &Changes { set: vec![lasting("sid", "newer-login")], removed: vec![] }).unwrap();
        // This session launched with the old login and lost it while running:
        // tombstoning it must not take the jar's different, newer one with it.
        let merged = merge_in(&jar, &[], &[lasting("sid", "launched-with")], u64::MAX).unwrap();
        assert!(merged.applied.is_empty());
        let (_, kept) = saved_cookie(&jar, "sid").unwrap();
        assert_eq!(kept["value"], "newer-login");
        assert_ne!(kept["removed"], true);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_drives_login_always_wins_over_the_jars_expiry_ordering() {
        let (dir, jar) = temp_jar();
        let mut held = lasting("token", "account-a");
        held["expires"] = json!(2_000_100_000.0);
        keep_in(&jar, &Changes { set: vec![held], removed: vec![] }).unwrap();
        // The reader just signed in as another account, on a card: that login
        // wins whatever expiry the site issued, expiry ordering being only
        // for close merges racing each other.
        keep_in(&jar, &Changes { set: vec![lasting("token", "account-b")], removed: vec![] }).unwrap();
        assert_eq!(saved_cookie(&jar, "token").unwrap().1["value"], "account-b");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_drives_sign_out_tombstones_even_when_its_copy_differs_from_the_jars() {
        let (dir, jar) = temp_jar();
        keep_in(&jar, &Changes { set: vec![lasting("sid", "jar-copy")], removed: vec![] }).unwrap();
        // The session's own browsing refreshed its copy, then the reader
        // signed out on a card: the drive's removal tombstones regardless of
        // the value, unlike a close merge.
        keep_in(&jar, &Changes { set: vec![], removed: vec![lasting("sid", "refreshed-copy")] }).unwrap();
        let (_, kept) = saved_cookie(&jar, "sid").unwrap();
        assert_eq!(kept["removed"], true);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn advancing_a_baseline_moves_only_by_what_was_kept() {
        let session = format!("advance-test-{}", uuid::Uuid::new_v4());
        note_baseline(&session, &[param(&cookie("sid", "old")), param(&cookie("theme", "dark"))]);
        advance_baseline(
            &session,
            &Changes { set: vec![param(&cookie("sid", "kept"))], removed: vec![param(&cookie("theme", "dark"))] },
        );
        let base = take_baseline(&session).unwrap();
        assert_eq!(base.len(), 1, "the kept change replaces, the removed one goes, nothing else is absorbed");
        assert_eq!(base[0]["value"], "kept");
    }

    #[test]
    fn a_rotating_cookie_moving_partition_is_a_rotation_not_a_removal() {
        let mut before = lasting("__Secure-1PSIDTS", "old");
        before["partitionKey"] = json!({ "topLevelSite": "https://accounts.google.com" });
        let mut after = lasting("__Secure-1PSIDTS", "new");
        after["partitionKey"] = json!({ "topLevelSite": "https://google.com" });
        let c = changes(&[before], &[after]);
        assert!(c.removed.is_empty(), "the same cookie under its new partition is no sign-out");
        assert_eq!(c.set.len(), 1);
        assert_eq!(c.set[0]["value"], "new");
    }

    #[test]
    fn an_older_copy_never_brings_back_a_signed_out_login() {
        let (dir, jar) = temp_jar();
        keep_in(&jar, &Changes { set: vec![param(&cookie("sid", "login"))], removed: vec![] }).unwrap();
        let (_, signed_out) = keep_in(&jar, &Changes { set: vec![], removed: vec![param(&cookie("sid", "login"))] }).unwrap();
        let merged = merge_in(&jar, &[(1, param(&cookie("sid", "older-copy")))], &[], u64::MAX).unwrap();
        assert!(merged.applied.set.is_empty(), "a copy older than the sign-out loses");
        let (since, _) = since(&jar, 0);
        assert_eq!(since.set.len(), 0);
        assert_eq!(since.removed.len(), 1, "the sign-out still stands");
        // A login made after it wins again.
        let merged = merge_in(&jar, &[(signed_out + 1000, param(&cookie("sid", "back-in")))], &[], u64::MAX).unwrap();
        assert_eq!(merged.applied.set.len(), 1);
        assert_eq!(saved_cookie(&jar, "sid").unwrap().1["value"], "back-in");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn two_closes_in_turn_leave_the_newer_state() {
        let (dir, jar) = temp_jar();
        merge_in(&jar, &[(1000, lasting("token", "first"))], &[], u64::MAX).unwrap();
        // A fresher rotation (later expiry) closing after it wins, whatever
        // the vintages: live copies order by expiry, not merge time.
        let mut second = lasting("token", "second");
        second["expires"] = json!(2_000_100_000.0);
        let merged = merge_in(&jar, &[(1000, second)], &[], u64::MAX).unwrap();
        assert_eq!(merged.applied.set[0]["value"], "second");
        // And a third closing after both, holding the oldest copy, changes nothing.
        let merged = merge_in(&jar, &[(u64::MAX, lasting("token", "first"))], &[], u64::MAX).unwrap();
        assert!(merged.applied.set.is_empty());
        assert_eq!(saved_cookie(&jar, "token").unwrap().1["value"], "second");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_sign_out_leaves_a_tombstone_that_stays() {
        let (dir, jar) = temp_jar();
        keep_in(&jar, &Changes { set: vec![param(&cookie("sid", "login"))], removed: vec![] }).unwrap();
        keep_in(&jar, &Changes { set: vec![], removed: vec![param(&cookie("sid", "login"))] }).unwrap();
        let (_, kept) = saved_cookie(&jar, "sid").expect("the tombstone is kept, not filtered away with the entry it replaced");
        assert_eq!(kept["removed"], true);
        assert!(kept.get("expires").is_none(), "a session cookie's tombstone carries no expiry to lapse at");
        assert_eq!(since(&jar, 0).0.removed.len(), 1);
        // A persistent cookie's sign-out carries its still-future expiry.
        keep_in(&jar, &Changes { set: vec![lasting("token", "login")], removed: vec![] }).unwrap();
        keep_in(&jar, &Changes { set: vec![], removed: vec![lasting("token", "login")] }).unwrap();
        let (_, kept) = saved_cookie(&jar, "token").unwrap();
        assert_eq!(kept["removed"], true);
        assert_eq!(kept["expires"], 2_000_000_000.0);
        // Signing back in with a shorter-lived cookie is not blocked by the
        // tombstone's carried expiry.
        let mut back = lasting("token", "back-in");
        back["expires"] = json!(1_999_999_999.0);
        let merged = merge_in(&jar, &[(u64::MAX, back)], &[], u64::MAX).unwrap();
        assert_eq!(merged.applied.set.len(), 1);
        assert_eq!(saved_cookie(&jar, "token").unwrap().1["value"], "back-in");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn this_machine_and_its_network_are_never_shared() {
        let on = |domain: &str| shared(&json!({ "name": "sid", "domain": domain }));
        for private in ["localhost", "app.localhost", "printer.local", "127.0.0.1", "10.0.0.4", "192.168.1.20", "172.16.3.1",
            "169.254.1.1", "100.101.2.3", "::1", "[::1]", "fd12::1", "fe80::1", "0.0.0.0", ""] {
            assert!(!on(private), "{private}");
        }
        for public in [".linear.app", "github.com", "8.8.8.8", "172.32.0.1", "2001:db8::1"] {
            assert!(on(public), "{public}");
        }
    }
}
