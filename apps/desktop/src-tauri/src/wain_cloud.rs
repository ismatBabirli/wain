//! Wain Cloud's control plane as a server reaches it (#258). Two callers: the
//! signed-in user, with this server's Wain account, making a bot's own Cloud
//! machine and waking it; and a bot's own Cloud machine, with its machine
//! secret, starting, waking and dropping the tasks it runs on new Cloud
//! machines. The app's Cloud client (`cloud.rs`) is a separate thing.

use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;
use wain_proto::CreateBot;

/// How long a new or waking machine has to take its address and answer.
const READY: Duration = Duration::from_secs(180);
const ASK: Duration = Duration::from_secs(30);

/// A machine as the control plane answers one: its id, its address once it
/// has one, and the serve token that admits a client.
#[derive(Debug, Clone, Deserialize)]
pub struct Machine {
    pub id: String,
    #[serde(default)]
    pub url: Option<String>,
    pub token: String,
}

/// Who asks, and how the control plane knows them.
enum Caller {
    /// `<site>/api/app/cloud/…`, with the account's own credential.
    User { site: String, token: String },
    /// `<url>/…` from `cloud.json`, with this machine's secret.
    Machine { url: String, secret: String, sandbox: String },
}

const SIGN_IN: &str = "Wain Cloud needs this machine signed in to your Wain account. Sign in from the Wain app, then try again.";

/// This server as a bot's Cloud machine where it is one, else the user.
async fn caller() -> Result<Caller, String> {
    if let Some(file) = crate::cloud_machine::bot_file().await {
        let sandbox = crate::cloud_machine::sandbox().await.ok_or("this machine doesn't know its Wain Cloud id")?;
        return Ok(Caller::Machine { url: file.url, secret: file.secret, sandbox });
    }
    let held = crate::wain_account::held().await.ok_or(SIGN_IN)?;
    Ok(Caller::User { site: held.site, token: held.token })
}

/// One call. `user` is the route under `/api/app/cloud`, `machine` the one
/// under the machine's own base, `None` where that caller has no such route.
async fn call(method: reqwest::Method, user: Option<&str>, machine: Option<&str>, body: Value) -> Result<Value, String> {
    let request = match caller().await? {
        Caller::User { site, token } => {
            let path = user.ok_or("Only the Wain app or a signed-in machine does that on Wain Cloud.")?;
            crate::http()
                .request(method, format!("{}/api/app/cloud/{path}", site.trim_end_matches('/')))
                .bearer_auth(token)
                .json(&body)
        }
        Caller::Machine { url, secret, sandbox } => {
            let path = machine.ok_or("A bot's Cloud machine can't do that.")?;
            let mut body = body;
            body["sandbox"] = json!(sandbox);
            crate::http()
                .post(format!("{}/{path}", url.trim_end_matches('/')))
                .bearer_auth(secret.trim())
                .json(&body)
        }
    };
    let answer = request.timeout(ASK).send().await.map_err(|e| format!("Wain Cloud is out of reach: {e}"))?;
    let status = answer.status();
    let body: Value = answer.json().await.unwrap_or(Value::Null);
    if status == reqwest::StatusCode::UNAUTHORIZED && user.is_some() {
        return Err(SIGN_IN.into());
    }
    if !status.is_success() {
        return Err(refusal(status, &body));
    }
    Ok(body)
}

/// A refusal as the reader acts on it: the control plane's own line, plus
/// the orgs to pick from where it asks which pays.
fn refusal(status: reqwest::StatusCode, body: &Value) -> String {
    let message = body["message"].as_str().map(str::to_string).unwrap_or_else(|| format!("Wain Cloud answered {status}"));
    let orgs: Vec<String> = body["orgs"]
        .as_array()
        .map(|orgs| {
            orgs.iter()
                .filter_map(|o| {
                    let name = o["name"].as_str()?;
                    Some(match (o["bots"].as_bool(), o["plan"].as_str()) {
                        (Some(false), Some(plan)) => format!("{name} ({plan})"),
                        (Some(false), None) => format!("{name} (no plan)"),
                        _ => name.to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    match body["error"].as_str() {
        Some("choose_org") if !orgs.is_empty() => format!("{message} Pass --org with one of: {}.", orgs.join(", ")),
        Some("bots_need_plan") if !orgs.is_empty() => format!("{message} Yours: {}.", orgs.join(", ")),
        _ => message,
    }
}

fn machine_of(body: Value) -> Result<Machine, String> {
    serde_json::from_value(body["machine"].clone()).map_err(|_| "Wain Cloud answered a machine in a shape this build can't read".to_string())
}

/// The IANA zone this machine keeps, which a bot's routines on Cloud keep too.
fn zone() -> Option<String> {
    iana_time_zone::get_timezone().ok()
}

/// Makes the bot's own Cloud machine for the user (#258): `name` its row's
/// until its beats say otherwise, billed to `create.org` or the one org of
/// theirs on Plus or Pro, at `create.size` or the org's size for bots.
pub async fn start_bot(create: &CreateBot, name: &str) -> Result<Machine, String> {
    let avatar = match (&create.shape, create.hue) {
        (Some(shape), Some(hue)) => json!({ "shape": shape, "hue": hue }),
        _ => Value::Null,
    };
    let body = json!({
        "kind": "bot",
        "name": name,
        "org": create.org,
        "size": create.size,
        "avatar": avatar,
        "timezone": zone(),
        "device": "cli",
    });
    machine_of(call(reqwest::Method::POST, Some("machines"), None, body).await?)
}

/// A task on a new Cloud machine, from a bot's own machine: billed to the
/// bot's org as a task of its own.
pub async fn start_task(slug: &str) -> Result<Machine, String> {
    machine_of(call(reqwest::Method::POST, None, Some("machines"), json!({ "repo": slug })).await?)
}

/// Wakes machine `id`, or answers where it is if awake: its address may still
/// be coming while it starts.
pub async fn wake(id: &str) -> Result<Machine, String> {
    let user = format!("machines/{id}/resume");
    machine_of(call(reqwest::Method::POST, Some(&user), Some("machines/wake"), json!({ "id": id })).await?)
}

/// Deletes machine `id` for good, best effort: a machine left behind is still
/// listed in Settings → Cloud for deleting by hand.
pub async fn drop(id: &str) {
    let user = format!("machines/{id}");
    if let Err(e) = call(reqwest::Method::DELETE, Some(&user), Some("machines/drop"), json!({ "id": id })).await {
        eprintln!("[wain cloud] machine {id} not deleted: {e}");
    }
}

/// This bot's machine deletes itself: its bot is gone (#258).
pub async fn retire() -> Result<(), String> {
    call(reqwest::Method::POST, None, Some("retire"), json!({})).await.map(|_| ())
}

/// `machine` once it has an address that admits its token, woken and asked
/// again until it does or [`READY`] runs out.
pub async fn ready(machine: Machine) -> Result<Machine, String> {
    let deadline = tokio::time::Instant::now() + READY;
    let mut machine = machine;
    let mut last = String::from("Wain Cloud started the machine but never gave it an address.");
    loop {
        if let Some(url) = machine.url.as_deref().and_then(|u| crate::machines::normalize(u).ok()) {
            match crate::machines::admit_token(&url, &machine.token).await {
                Ok(()) => return Ok(Machine { url: Some(url), ..machine }),
                Err(e) => last = e,
            }
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(last);
        }
        tokio::time::sleep(Duration::from_secs(3)).await;
        machine = wake(&machine.id).await?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_refusal_names_the_orgs_to_pick_from() {
        let status = reqwest::StatusCode::CONFLICT;
        let body = json!({
            "error": "choose_org",
            "message": "Which organization pays for this bot?",
            "orgs": [{ "name": "Plorigo", "plan": "plus", "bots": true }, { "name": "Side Projects", "plan": "pro", "bots": true }],
        });
        assert_eq!(refusal(status, &body), "Which organization pays for this bot? Pass --org with one of: Plorigo, Side Projects.");
        let body = json!({
            "error": "bots_need_plan",
            "message": "Bots on Cloud need Plus or Pro.",
            "orgs": [{ "name": "Plorigo", "plan": "free", "bots": false }, { "name": "Home", "plan": null, "bots": false }],
        });
        assert_eq!(refusal(status, &body), "Bots on Cloud need Plus or Pro. Yours: Plorigo (free), Home (no plan).");
        assert_eq!(refusal(status, &json!({ "message": "Plorigo is out of Cloud time." })), "Plorigo is out of Cloud time.");
        assert_eq!(refusal(reqwest::StatusCode::BAD_GATEWAY, &Value::Null), "Wain Cloud answered 502 Bad Gateway");
    }
}
