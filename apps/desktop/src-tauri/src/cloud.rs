//! Wain Cloud's control plane (#857), as the app speaks to it: list the
//! machines, start one for a task, resume one, delete a settled task's. The connections are `servers.rs`'s, each
//! machine a `Saved` marked `cloud`; this file only talks HTTP.
//!
//! The contract is fixed in the issue and shared with `apps/web` and
//! `wain-serve`, so a field here changes there too.

use serde::Deserialize;
use serde_json::Value;
use std::time::Duration;

/// Where the client key sits in `credentials.json`.
pub const KEY: &str = "wain-cloud";

const DEFAULT_URL: &str = "https://www.wainhq.com/api/cloud";

/// Boat answers a fork or a create slower than a list, so one timeout for all
/// would cut either short.
const READ: Duration = Duration::from_secs(15);
pub const START: Duration = Duration::from_secs(90);

/// `WAIN_CLOUD_URL`, else wainhq.com's.
pub fn base() -> String {
    std::env::var("WAIN_CLOUD_URL")
        .ok()
        .filter(|u| !u.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_URL.into())
        .trim_end_matches('/')
        .to_string()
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

#[derive(Debug, Clone, Deserialize)]
pub struct Machine {
    pub id: String,
    pub state: State,
    /// `None` until boat assigns the sandbox its subdomain, which a fork's
    /// first answer and its first listings can come before.
    #[serde(default)]
    pub url: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Listing {
    /// Every machine's serve token, derived from one secret.
    pub token: String,
    pub machines: Vec<Machine>,
}

#[derive(Deserialize)]
struct One {
    machine: Machine,
}

/// One authorized call, answered as JSON or a sentence the Settings row can show.
async fn call(key: &str, method: reqwest::Method, path: &str, body: Option<Value>, wait: Duration) -> Result<Value, String> {
    let mut request = crate::http().request(method, format!("{}{path}", base())).bearer_auth(key).timeout(wait);
    if let Some(body) = body {
        request = request.json(&body);
    }
    let answer = request.send().await.map_err(|e| format!("Couldn't reach Wain Cloud: {e}"))?;
    let status = answer.status().as_u16();
    let body: Value = answer.json().await.unwrap_or(Value::Null);
    match status {
        200..=299 => Ok(body),
        _ => Err(refusal(status, &body)),
    }
}

/// What a refused call says. Every route answers 404 while the control plane has
/// no key set, so 404 and 401 both read as the key being wrong. A refusal
/// carrying its own line, such as Boat's for a task on the user's Boat, says it.
pub fn refusal(status: u16, body: &Value) -> String {
    match (status, body["error"].as_str()) {
        // A machine already deleted; a key it doesn't take is a bare 404.
        (404, Some("not_found")) => "Wain Cloud no longer has that machine.".into(),
        (401 | 403 | 404, _) => "Wain Cloud didn't accept this key.".into(),
        (500.., None) => format!("Wain Cloud isn't answering right now ({status})."),
        (_, Some(_)) if body["message"].is_string() => body["message"].as_str().unwrap_or_default().to_string(),
        (_, Some(error)) => format!("Wain Cloud said: {error}"),
        _ => format!("Wain Cloud answered {status}."),
    }
}

pub async fn list(key: &str) -> Result<Listing, String> {
    let body = call(key, reqwest::Method::GET, "/machines", None, READ).await?;
    serde_json::from_value(body).map_err(|e| format!("Wain Cloud answered in a shape this build can't read: {e}"))
}

/// A new machine for one task, created from the saved snapshot. `host` is
/// `boat` for one on the user's own Boat (#260), else Wain Cloud's.
pub async fn start(key: &str, host: Option<&str>) -> Result<Machine, String> {
    let body = host.map(|host| serde_json::json!({ "host": host }));
    one(call(key, reqwest::Method::POST, "/machines", body, START).await?)
}

/// Deletes a machine for good. One already gone answers the same.
pub async fn delete(key: &str, id: &str) -> Result<(), String> {
    call(key, reqwest::Method::DELETE, &format!("/machines/{id}"), None, READ).await.map(drop)
}

pub async fn resume(key: &str, id: &str) -> Result<Machine, String> {
    one(call(key, reqwest::Method::POST, &format!("/machines/{id}/resume"), None, START).await?)
}

fn one(body: Value) -> Result<Machine, String> {
    serde_json::from_value::<One>(body)
        .map(|one| one.machine)
        .map_err(|e| format!("Wain Cloud answered in a shape this build can't read: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_the_contracts_listing() {
        let listing: Listing = serde_json::from_value(json!({
            "token": "ab".repeat(32),
            "machines": [
                { "id": "sb_1", "state": "running", "url": "wss://abc-7417.on.boat.dev" },
                { "id": "sb_2", "state": "hibernating", "url": "wss://def-7417.on.boat.dev" },
            ],
        }))
        .unwrap();
        assert_eq!(listing.machines[0].state, State::Running);
        assert_eq!(listing.machines[1].state, State::Unknown);
    }

    #[test]
    fn a_machine_with_no_address_yet_costs_nothing() {
        let listing: Listing = serde_json::from_value(json!({
            "token": "ab".repeat(32),
            "machines": [{ "id": "bx_23456789", "state": "starting", "url": null }],
        }))
        .unwrap();
        assert_eq!(listing.machines[0].url, None);
        let one = one(json!({ "machine": { "id": "bx_23456789", "state": "starting", "url": null } })).unwrap();
        assert_eq!(one.url, None);
    }

    #[test]
    fn refusals_read_as_sentences() {
        assert_eq!(refusal(404, &Value::Null), "Wain Cloud didn't accept this key.");
        assert_eq!(refusal(404, &json!({ "error": "not_found" })), "Wain Cloud no longer has that machine.");
        assert_eq!(refusal(500, &json!({ "error": "boat down" })), "Wain Cloud said: boat down");
        assert_eq!(refusal(502, &Value::Null), "Wain Cloud isn't answering right now (502).");
        let boat = json!({ "error": "boat_refused", "message": "You've reached your machine limit.", "reason": "limit_reached" });
        assert_eq!(refusal(429, &boat), "You've reached your machine limit.");
    }
}
