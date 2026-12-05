//! Wain Cloud's machine plane (#256), as a Wain server or the app speaks to
//! it: `/api/app/cloud/*` on the site this machine is signed in to, with its
//! app sign-in as the bearer (`account.json`, shared by the app and its
//! server). List the user's machines, start one for a task, wake one, delete a
//! settled task's, and read what the machine picker draws. The connections
//! are `servers.rs`'s and `machines.rs`'s; this file only talks HTTP, and
//! keeps the size and payer last picked.
//!
//! The shapes are the site's (`apps/web/src/lib/cloud/machines.ts`,
//! `state.ts`), so a field here changes there too.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::Duration;
use ts_rs::TS;

/// A list or a delete. A start waits on the provider's create.
pub const READ: Duration = Duration::from_secs(15);
pub const START: Duration = Duration::from_secs(90);

/// A call Wain Cloud refused, or that never reached it, as the one line the
/// picker and the CLI show. `code` is the site's (`machine_cap`, `no_plan`,
/// `choose_org`…), or this side's own (`signed_out`, `unreachable`).
#[derive(Debug, Clone)]
pub struct Refused {
    pub status: u16,
    pub code: String,
    pub message: String,
    pub details: Value,
}

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl From<Refused> for String {
    fn from(r: Refused) -> String {
        r.message
    }
}

fn refused(status: u16, code: &str, message: impl Into<String>) -> Refused {
    Refused { status, code: code.into(), message: message.into(), details: Value::Null }
}

pub const SIGNED_OUT: &str = "Sign in to Wain to use Cloud.";

/// One call to `/api/app/cloud<path>`, answered as JSON or a refusal.
pub async fn call(method: reqwest::Method, path: &str, body: Option<Value>, wait: Duration) -> Result<Value, Refused> {
    let (token, site) = crate::wain_account::app_session().await.ok_or_else(|| refused(401, "signed_out", SIGNED_OUT))?;
    let mut request = crate::http()
        .request(method, format!("{}/api/app/cloud{path}", site.trim_end_matches('/')))
        .bearer_auth(token)
        .timeout(wait);
    if let Some(body) = body {
        request = request.json(&body);
    }
    let answer = request.send().await.map_err(|e| refused(0, "unreachable", format!("Couldn't reach Wain Cloud: {e}")))?;
    let status = answer.status().as_u16();
    let body: Value = answer.json().await.unwrap_or(Value::Null);
    match status {
        200..=299 => Ok(body),
        _ => Err(refusal(status, body)),
    }
}

/// What a refused call says: the site's own line where it gave one.
pub fn refusal(status: u16, body: Value) -> Refused {
    let code = body["error"].as_str().unwrap_or_default().to_string();
    if let Some(message) = body["message"].as_str() {
        return Refused { status, code, message: message.into(), details: body };
    }
    let message = match status {
        // Every route answers a bare 404 where the site has no Cloud set up.
        404 if code == "not_found" => "Wain Cloud no longer has that machine.".into(),
        404 => "Wain Cloud isn't available on this site.".into(),
        401 => "Sign in to Wain again to use Cloud.".into(),
        429 | 502..=504 => "Cloud is busy. Try again in a minute.".into(),
        _ if !code.is_empty() => format!("Wain Cloud said: {code}"),
        _ => format!("Wain Cloud answered {status}."),
    };
    Refused { status, code, message, details: body }
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Starting,
    Running,
    Stopping,
    Stopped,
    Error,
    /// A state this build cannot spell costs that machine's phase, not the list.
    #[serde(other)]
    Unknown,
}

/// The org a machine bills, by name for "Plorigo pays".
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
pub struct CloudOrg {
    pub id: String,
    pub name: String,
}

/// A task's machine as its header and menu draw it, never its address or
/// token. `phase` is the site's (`awake`, `paused`, `saved`, `deleted`);
/// waking and restoring are the client's own, while its wake is out.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct CloudMachine {
    /// The control plane's id, which `Saved::cloud` holds.
    pub id: String,
    pub repo: String,
    /// `2cpu-4gb`, `4cpu-8gb` or `8cpu-16gb`.
    pub size: String,
    /// The provider's state while awake (`starting`, `running`), else `stopped`.
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub phase: String,
    /// `idle`, `silent` or `no_credit`, while paused.
    #[serde(default)]
    pub paused_for: Option<String>,
    /// `cloud`, or `boat` on the reader's own Boat account (#260).
    #[serde(default)]
    pub host: String,
    /// Time awake and cost so far, as of the listing. On a Boat, which
    /// bills it, no cost and only this stretch awake, both null otherwise.
    #[serde(default, deserialize_with = "crate::harness::null_as_default")]
    pub seconds: f64,
    #[serde(default, deserialize_with = "crate::harness::null_as_default")]
    pub cents: f64,
    /// The open run's rate, null while not awake.
    #[serde(default)]
    pub per_hour_cents: Option<f64>,
    #[serde(default)]
    pub org: CloudOrg,
    /// Set once the org is inside the last 7 days before its saved tasks go.
    #[serde(default)]
    pub deletes_at: Option<String>,
    #[serde(default)]
    pub deleted_at: Option<String>,
    /// `lapsed` where Wain deleted it because the org paid nothing for 30 days.
    #[serde(default)]
    pub deleted_for: Option<String>,
    /// Set on a bot's own machine (#258), which the server that made the bot
    /// keeps as a machine of its own (`Saved::cloud_machine`): never a task's
    /// connection, nor one a settle deletes.
    #[serde(default)]
    pub bot: Option<CloudBot>,
    /// Set on a Boat machine while Wain can't use that Boat: removed, or its
    /// key or sign-in refused.
    #[serde(default)]
    pub unreachable: Option<CloudUnreachable>,
}

/// What a bot's machine says of its bot: its name as its beats last said, and
/// the one line its chat and sidebar row show, if any holds.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
pub struct CloudBot {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub line: Option<CloudBotLine>,
}

/// `kind` is the site's: `deleted`, `deletes`, `needs_plan`, `out_of_time`,
/// `waiting` or `disk_full`. A string, so a new one still draws its text.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
pub struct CloudBotLine {
    pub kind: String,
    pub text: String,
}

/// Why a machine on the reader's Boat can't be reached, `code` being
/// `boat_not_connected`, `boat_key_refused` or `boat_sign_in_ended`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
pub struct CloudUnreachable {
    pub code: String,
    pub message: String,
}

/// A listed machine, with what connects to it.
#[derive(Debug, Clone, Deserialize)]
pub struct Listed {
    #[serde(flatten)]
    pub view: CloudMachine,
    /// `None` while the provider has none yet, and while paused or saved.
    #[serde(default)]
    pub url: Option<String>,
    /// Its own serve token, derived per machine.
    #[serde(default)]
    pub token: Option<String>,
}

impl Listed {
    pub fn state(&self) -> State {
        serde_json::from_value(Value::String(self.view.state.clone())).unwrap_or(State::Unknown)
    }
}

/// What a start or a wake answers.
#[derive(Debug, Clone, Deserialize)]
pub struct Machine {
    pub id: String,
    pub state: State,
    #[serde(default)]
    pub url: Option<String>,
}

pub async fn list() -> Result<Vec<Listed>, Refused> {
    #[derive(Deserialize)]
    struct Listing {
        machines: Vec<Listed>,
    }
    let body = call(reqwest::Method::GET, "/machines", None, READ).await?;
    serde_json::from_value::<Listing>(body).map(|l| l.machines).map_err(shape)
}

/// A new machine for one task: `{repo, org?, size?, task?, agent?}`.
pub async fn start(body: Value) -> Result<Machine, Refused> {
    one(call(reqwest::Method::POST, "/machines", Some(body), START).await?)
}

/// Deletes a machine for good. One already gone answers the same.
pub async fn delete(id: &str) -> Result<(), Refused> {
    call(reqwest::Method::DELETE, &format!("/machines/{id}"), None, READ).await.map(drop)
}

pub async fn resume(id: &str) -> Result<Machine, Refused> {
    one(call(reqwest::Method::POST, &format!("/machines/{id}/resume"), None, START).await?)
}

/// Restarts a bot's machine at `size` (#258). A busy bot answers `{busy}`
/// with the site's line rather than failing, so the app can ask first and
/// send it again with `restart`.
pub async fn resize(id: &str, size: &str, restart: bool) -> Result<Value, String> {
    if !valid_id(id) {
        return Err("That isn't a Wain Cloud machine.".into());
    }
    let body = json!({ "size": size, "restart": restart });
    match call(reqwest::Method::PATCH, &format!("/machines/{id}"), Some(body), START).await {
        Err(r) if r.code == "bot_busy" => Ok(json!({ "busy": r.message })),
        other => other.map_err(String::from),
    }
}

/// Settings → Cloud's Bots card for one org (#258): its size for bots,
/// whether the reader may change it, and each bot on Cloud there.
pub async fn org_bots(org: &str) -> Result<Value, Refused> {
    let org = org_id(org)?;
    call(reqwest::Method::GET, &format!("/orgs/{org}/bots"), None, READ).await
}

/// The size a new bot on Cloud in `org` starts at. Owners and admins alone.
pub async fn set_bot_size(org: &str, size: &str) -> Result<Value, Refused> {
    let org = org_id(org)?;
    call(reqwest::Method::PUT, &format!("/orgs/{org}/bots"), Some(json!({ "defaultSize": size })), READ).await
}

fn org_id(org: &str) -> Result<&str, Refused> {
    valid_id(org).then_some(org).ok_or_else(|| refused(400, "invalid_org", "That isn't an organization."))
}

fn one(body: Value) -> Result<Machine, Refused> {
    #[derive(Deserialize)]
    struct One {
        machine: Machine,
    }
    serde_json::from_value::<One>(body).map(|one| one.machine).map_err(shape)
}

fn shape(e: serde_json::Error) -> Refused {
    refused(0, "shape", format!("Wain Cloud answered in a shape this build can't read: {e}"))
}

/// The size and payer last picked, so a next task starts on them: the size
/// for every repo, the payer per repo held by two orgs. Kept beside the
/// server's sessions, so the app, the CLI and the phones share them.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Picks {
    #[serde(default)]
    pub size: Option<String>,
    /// The size last picked on the reader's Boat, which Boat bills.
    #[serde(default)]
    pub boat_size: Option<String>,
    #[serde(default)]
    pub payers: HashMap<String, String>,
}

impl Picks {
    /// Takes one start's picks. A start on the reader's Boat keeps its size
    /// apart and names no payer: Boat bills nobody, and a payer it picked
    /// without asking would bill the next Cloud start of the repo.
    fn note(&mut self, repo: &str, size: Option<&str>, org: Option<&str>, boat: bool) {
        if let Some(size) = size {
            *(if boat { &mut self.boat_size } else { &mut self.size }) = Some(size.into());
        }
        if let (Some(org), false) = (org, boat) {
            self.payers.insert(repo.into(), org.into());
        }
    }
}

async fn picks_path() -> Option<std::path::PathBuf> {
    Some(crate::store::get_home_app_dir().await.ok()?.join("cloud-picks.json"))
}

pub async fn picks() -> Picks {
    let Some(path) = picks_path().await else { return Picks::default() };
    tokio::fs::read(path).await.ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// Remembers a start's picks. A failed write costs only the memory of them.
pub async fn remember(repo: &str, size: Option<&str>, org: Option<&str>, boat: bool) {
    static FILE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _file = FILE.lock().await;
    let mut picks = picks().await;
    picks.note(repo, size, org, boat);
    let (Some(path), Ok(bytes)) = (picks_path().await, serde_json::to_vec_pretty(&picks)) else { return };
    if let Err(e) = crate::store::write_private_atomic(&path, &bytes) {
        eprintln!("[cloud] could not remember picks: {e}");
    }
}

/// What the machine picker draws (`cloud_state`): the site's answer, with
/// `signedIn`, the size last picked, and the payer remembered for `repo`
/// where it still holds the repo. Signed out is an answer, not an error.
pub async fn state(repo: Option<&str>) -> Result<Value, Refused> {
    let path = match repo {
        // A slug's own characters need no escaping in a query.
        Some(repo) if repo.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-/".contains(&b)) => format!("/state?repo={repo}"),
        Some(_) => return Err(refused(400, "invalid_repo", "That isn't a GitHub repo.")),
        None => "/state".into(),
    };
    let mut body = match call(reqwest::Method::GET, &path, None, READ).await {
        Err(r) if r.code == "signed_out" => {
            return Ok(json!({ "signedIn": false, "sizes": [], "defaultSize": null, "lastSize": null, "lastBoatSize": null, "orgs": [], "repo": null }))
        }
        other => other?,
    };
    let picks = picks().await;
    body["signedIn"] = json!(true);
    // Where See plans opens: the site this machine is signed in to.
    body["site"] = json!(crate::wain_account::app_session().await.map(|(_, site)| site));
    body["lastSize"] = json!(picks.size);
    body["lastBoatSize"] = json!(picks.boat_size);
    if let (Some(repo), Some(held)) = (repo, body.get_mut("repo").filter(|r| r.is_object())) {
        let payer = picks.payers.get(repo).filter(|org| held["orgIds"].as_array().is_some_and(|ids| ids.iter().any(|id| id == *org)));
        held["payer"] = json!(payer);
    }
    Ok(body)
}

/// The `owner/repo` an `origin` like `github.com/owner/repo` names.
pub fn slug_of(origin: &str) -> Option<&str> {
    origin.strip_prefix("github.com/").filter(|slug| slug.split('/').count() == 2)
}

/// A sandbox id goes into a URL path, so only one that cannot step out of it.
pub fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_boat_start_keeps_its_size_apart_and_names_no_payer() {
        let mut picks = Picks::default();
        picks.note("plorigo/wain", Some("8cpu-16gb"), Some("o1"), false);
        picks.note("plorigo/wain", Some("2cpu-4gb"), Some("o2"), true);
        picks.note("plorigo/site", Some("4cpu-8gb"), Some("o2"), true);
        assert_eq!((picks.size.as_deref(), picks.boat_size.as_deref()), (Some("8cpu-16gb"), Some("4cpu-8gb")));
        assert_eq!(picks.payers.get("plorigo/wain").map(String::as_str), Some("o1"));
        assert_eq!(picks.payers.get("plorigo/site"), None);
    }

    #[test]
    fn reads_the_sites_listing() {
        let listed: Vec<Listed> = serde_json::from_value(json!([
            { "id": "6f1c", "repo": "plorigo/wain", "size": "8cpu-16gb", "state": "running", "phase": "awake",
              "pausedFor": null, "url": "wss://m-7417.instabox.dev", "token": "ab", "seconds": 7800, "cents": 43.3,
              "perHourCents": 20, "org": { "id": "o1", "name": "Plorigo" }, "deletesAt": null, "deletedAt": null, "deletedFor": null },
            { "id": "7a2d", "repo": "plorigo/wain", "size": "4cpu-8gb", "state": "hibernating", "phase": "saved", "url": null },
            { "id": "8b3e", "repo": "plorigo/wain", "size": "2cpu-4gb", "state": "stopped", "phase": "paused", "host": "boat",
              "seconds": null, "cents": null, "perHourCents": null,
              "unreachable": { "code": "boat_not_connected", "message": "Can't reach your Boat." } },
        ]))
        .unwrap();
        assert_eq!((listed[2].view.host.as_str(), listed[2].view.seconds, listed[2].view.cents), ("boat", 0.0, 0.0));
        assert_eq!(listed[2].view.unreachable.as_ref().map(|u| u.code.as_str()), Some("boat_not_connected"));
        assert_eq!((listed[0].view.host.as_str(), listed[0].view.unreachable.as_ref()), ("", None));
        assert_eq!(listed[0].state(), State::Running);
        assert_eq!(listed[0].view.org.name, "Plorigo");
        assert_eq!(listed[0].view.per_hour_cents, Some(20.0));
        assert_eq!(listed[1].state(), State::Unknown);
        assert_eq!(listed[1].url, None);
        assert_eq!(listed[0].view.bot, None);
        let out = serde_json::to_value(&listed[0].view).unwrap();
        assert!(out.get("url").is_none() && out.get("token").is_none(), "a view never carries the address or token");
    }

    #[test]
    fn refusals_read_as_sentences() {
        let cap = json!({ "error": "machine_cap", "message": "Plorigo has 10 of 10 Cloud machines awake. Try again when one pauses." });
        let r = refusal(429, cap);
        assert_eq!((r.code.as_str(), r.message.as_str()), ("machine_cap", "Plorigo has 10 of 10 Cloud machines awake. Try again when one pauses."));
        assert_eq!(refusal(404, Value::Null).message, "Wain Cloud isn't available on this site.");
        assert_eq!(refusal(404, json!({ "error": "not_found" })).message, "Wain Cloud no longer has that machine.");
        assert_eq!(refusal(502, Value::Null).message, "Cloud is busy. Try again in a minute.");
        assert_eq!(refusal(401, json!({ "error": "unauthorized" })).message, "Sign in to Wain again to use Cloud.");
        let boat = json!({ "error": "boat_refused", "message": "You've reached your machine limit.", "reason": "limit_reached" });
        assert_eq!(refusal(429, boat).message, "You've reached your machine limit.");
    }

    #[test]
    fn only_a_github_origin_has_a_slug() {
        assert_eq!(slug_of("github.com/plorigo/wain"), Some("plorigo/wain"));
        assert_eq!(slug_of("gitlab.com/plorigo/wain"), None);
        assert_eq!(slug_of("github.com/plorigo"), None);
    }
}
