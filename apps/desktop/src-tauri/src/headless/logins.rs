//! Cookies a server's browser keeps (#168): each session's own across the
//! idle shutdown, and the logins a reader made by hand, shared by every
//! session on this server.
//!
//! **Two files, one rule.** A session's own cookies go into its profile
//! (`wain-cookies.json`) as its Chromium closes, so a cookie with no expiry
//! outlives the process, and they go with the profile when the session is
//! settled. The login jar (`browser/logins/cookies.json`) holds only what
//! changed while a reader drove, and settle never touches it. A launch loads
//! both, and where the two hold one cookie the one saved later wins: a jar
//! written after a session closed is a login newer than anything that session
//! knew, and a session closed after the login may hold the site's rotated
//! copy of it.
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
use std::sync::Mutex;

/// What a cookie is known by: two with the same key are one cookie to
/// Chromium, and the newer replaces the older.
type Key = (String, String, String, String);

fn key(cookie: &Value) -> Key {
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

/// A removed cookie as the jar keeps it: its key and expiry, never its value.
/// It lasts as long as the cookie would have; a login on the site again
/// replaces it, so the jar never holds more than one entry per cookie.
fn tombstone(cookie: &Value) -> Value {
    let mut gone = json!({ "removed": true });
    for name in ["name", "domain", "path", "partitionKey", "expires"] {
        if let Some(value) = cookie.get(name) {
            gone[name] = value.clone();
        }
    }
    gone
}

fn removed(cookie: &Value) -> bool {
    cookie["removed"] == true
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// What a drive did to the browser's cookies: set or changed, and removed.
#[derive(Debug, Default, PartialEq)]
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
    let mut removed: Vec<Value> = before.iter().filter(|(k, _)| !after.contains_key(*k)).map(|(_, c)| c.clone()).collect();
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
fn read_jar(jar: &Path) -> Vec<(u64, Value)> {
    let Ok(text) = std::fs::read_to_string(jar) else { return Vec::new() };
    let Ok(jar) = serde_json::from_str::<Value>(&text) else { return Vec::new() };
    jar["cookies"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|k| Some((k["saved"].as_u64()?, k.get("cookie")?.clone())))
        .collect()
}

/// Folds a drive's changes into the jar and answers how many cookies it now
/// holds. Expired cookies are dropped on the way.
pub(super) fn keep(changes: &Changes) -> std::io::Result<usize> {
    keep_in(&jar_path(), changes).map(|(count, _)| count)
}

/// [`keep`] into the jar at `path`, also answering when it saved them.
pub(crate) fn keep_in(path: &Path, changes: &Changes) -> std::io::Result<(usize, u64)> {
    let _one = JAR.lock().unwrap_or_else(|e| e.into_inner());
    let now = now_ms();
    let mut jar: HashMap<Key, (u64, Value)> = read_jar(path).into_iter().map(|(at, c)| (key(&c), (at, c))).collect();
    for cookie in &changes.removed {
        jar.insert(key(cookie), (now, tombstone(cookie)));
    }
    for cookie in &changes.set {
        jar.insert(key(cookie), (now, cookie.clone()));
    }
    let now_secs = now as f64 / 1000.0;
    let mut cookies: Vec<(u64, Value)> = jar.into_values().filter(|(_, c)| !expired(c, now_secs)).collect();
    cookies.sort_by_key(|(_, c)| key(c));
    let count = cookies.iter().filter(|(_, c)| !removed(c)).count();
    let file = json!({ "cookies": cookies.into_iter().map(|(saved, cookie)| json!({ "saved": saved, "cookie": cookie })).collect::<Vec<_>>() });
    let dir = path.parent().map(PathBuf::from).unwrap_or_default();
    std::fs::create_dir_all(&dir)?;
    // Logins, readable by this account alone.
    crate::platform::set_mode(&dir, 0o700)?;
    crate::store::write_private_atomic(path, file.to_string().as_bytes())?;
    Ok((count, now))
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
pub(super) async fn keep_own(session: &str) -> Result<(), String> {
    let cookies = all(session).await?;
    let file = json!({ "saved": now_ms(), "cookies": cookies.iter().map(param).collect::<Vec<_>>() });
    crate::store::write_private_atomic(&own_path(session), file.to_string().as_bytes()).map_err(|e| e.to_string())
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

/// Loads a freshly launched Chromium's cookies, before its first tab.
pub(super) async fn restore(session: &str) {
    let cookies = to_restore(session);
    if !cookies.is_empty() {
        set(session, &cookies).await;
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
        let gone = tombstone(&param(&cookie("sid", "secret")));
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
