//! A bot on Wain Cloud (#258), as a server reaches the control plane for it.
//! Two callers: the signed-in user, through `cloud.rs` and this server's own
//! sign-in, making a bot's own Cloud machine and waking it; and a bot's own
//! Cloud machine, with its machine secret, starting, waking and dropping the
//! tasks it runs on new Cloud machines, and retiring itself.

use crate::cloud;
use crate::cloud_retirement::DropError;
use reqwest::Method;
use serde::Deserialize;
use serde_json::{json, Value};
use std::time::Duration;
use wain_proto::{CloudPick, CreateBot};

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

/// This server as a bot's own Cloud machine: where its control plane is, its
/// secret, and its id there.
struct OnBot {
    url: String,
    secret: String,
    sandbox: String,
}

async fn on_bot() -> Result<Option<OnBot>, String> {
    let Some(file) = crate::cloud_machine::bot_file().await else { return Ok(None) };
    let sandbox = crate::cloud_machine::sandbox().await.ok_or("this machine doesn't know its Wain Cloud id")?;
    Ok(Some(OnBot { url: file.url, secret: file.secret, sandbox }))
}

async fn bot_request(bot: OnBot, method: Method, path: &str, mut body: Value) -> Result<reqwest::Response, String> {
    body["sandbox"] = json!(bot.sandbox);
    crate::http()
        .request(method, format!("{}/{path}", bot.url.trim_end_matches('/')))
        .bearer_auth(bot.secret.trim())
        .json(&body)
        .timeout(ASK)
        .send()
        .await
        .map_err(|e| format!("Couldn't reach Wain Cloud: {e}"))
}

/// `POST <url>/<path>` as the bot's machine, with its secret.
async fn as_bot(bot: OnBot, path: &str, body: Value) -> Result<Value, String> {
    bot_json(bot, Method::POST, path, body).await
}

async fn bot_json(bot: OnBot, method: Method, path: &str, body: Value) -> Result<Value, String> {
    let answer = bot_request(bot, method, path, body).await?;
    let status = answer.status().as_u16();
    let body: Value = answer.json().await.unwrap_or(Value::Null);
    match status {
        200..=299 => Ok(body),
        _ => Err(line(cloud::refusal(status, body))),
    }
}

const INCOMPLETE_RETIREMENT: &str = "Wain Cloud did not return a complete retirement result.";

async fn retire_as_bot(bot: OnBot, method: Method, path: &str, body: Value) -> Result<(), DropError> {
    let answer = bot_request(bot, method, path, body).await.map_err(DropError::Uncertain)?;
    match answer.status().as_u16() {
        204 => Ok(()),
        200..=299 => Err(DropError::Uncertain(INCOMPLETE_RETIREMENT.into())),
        status => Err(cloud::refusal(status, answer.json().await.unwrap_or(Value::Null)).into()),
    }
}

/// A refusal as the reader acts on it: the control plane's own line, plus
/// the orgs to pick from where it asks which pays for a bot.
fn line(r: cloud::Refused) -> String {
    let orgs: Vec<String> = r.details["orgs"]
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
    match r.code.as_str() {
        "choose_org" if !orgs.is_empty() => format!("{} Pass --org with one of: {}.", r.message, orgs.join(", ")),
        "bots_need_plan" if !orgs.is_empty() => format!("{} Yours: {}.", r.message, orgs.join(", ")),
        _ => r.message,
    }
}

fn machine_of(body: Value) -> Result<Machine, String> {
    serde_json::from_value(body["machine"].clone()).map_err(|_| "Wain Cloud answered a machine in a shape this build can't read".to_string())
}

fn checked(id: &str) -> Result<&str, String> {
    cloud::valid_id(id).then_some(id).ok_or_else(|| "That isn't a Wain Cloud machine.".to_string())
}

/// The IANA zone this machine keeps, which a bot's routines on Cloud keep too.
fn zone() -> Option<String> {
    iana_time_zone::get_timezone().ok()
}

/// Makes the bot's own Cloud machine for the signed-in user: `name` its
/// row's until its beats say otherwise, billed to `pick.org` or the one org
/// of theirs on Plus or Pro, at `pick.size` or the org's size for bots.
/// `device` is what asked (`cli`, `mac`…), for the count alone.
pub async fn start_bot(create: &CreateBot, pick: Option<&CloudPick>, name: &str, device: &str) -> Result<Machine, String> {
    let avatar = match (&create.shape, create.hue) {
        (Some(shape), Some(hue)) => json!({ "shape": shape, "hue": hue }),
        _ => Value::Null,
    };
    let body = json!({
        "kind": "bot",
        "name": name,
        "org": pick.and_then(|p| p.org.as_deref()),
        "size": pick.and_then(|p| p.size.as_deref()),
        "avatar": avatar,
        "timezone": zone(),
        "device": device,
    });
    machine_of(cloud::call(reqwest::Method::POST, "/machines", Some(body), cloud::START).await.map_err(line)?)
}

/// A task on a new Cloud machine, from a bot's own machine: billed to the
/// bot's org as a task of its own, at `size` or the default.
pub async fn start_task(slug: &str, size: Option<&str>) -> Result<Machine, String> {
    let bot = on_bot().await?.ok_or("Only a bot's own Cloud machine starts tasks this way.")?;
    machine_of(as_bot(bot, "machines", json!({ "repo": slug, "size": size })).await?)
}

/// Wakes machine `id`, or answers where it is if awake: its address may still
/// be coming while it starts.
pub async fn wake(id: &str) -> Result<Machine, String> {
    let id = checked(id)?;
    let body = match on_bot().await? {
        Some(bot) => as_bot(bot, "machines/wake", json!({ "id": id })).await?,
        None => cloud::call(reqwest::Method::POST, &format!("/machines/{id}/resume"), None, cloud::START).await.map_err(line)?,
    };
    machine_of(body)
}

/// Deletes machine `id` for good, best effort: a machine left behind is still
/// listed in Settings → Cloud for deleting by hand.
pub async fn drop(id: &str) {
    let dropped = match (checked(id), on_bot().await) {
        (Err(e), _) | (_, Err(e)) => Err(e),
        (Ok(id), Ok(Some(bot))) => as_bot(bot, "machines/drop", json!({ "id": id })).await.map(|_| ()),
        (Ok(id), Ok(None)) => cloud::delete(id).await.map_err(line),
    };
    if let Err(e) = dropped {
        eprintln!("[wain cloud] machine {id} not deleted: {e}");
    }
}

/// Retires a registered machine, keeping ambiguous provider outcomes distinct.
pub(crate) async fn drop_registered(id: &str, provider_id: &str) -> Result<(), DropError> {
    let id = checked(id).map_err(DropError::Refused)?;
    match on_bot().await.map_err(DropError::Refused)? {
        Some(bot) => retire_as_bot(bot, Method::DELETE, "machines/retirement", json!({ "id": id, "providerId": provider_id })).await,
        None => {
            let answer = cloud::call(Method::DELETE, &format!("/machines/{id}/retirement"), Some(json!({ "providerId": provider_id })), cloud::READ)
                .await.map_err(DropError::from)?;
            match answer.as_object() {
                Some(body) if body.get("leftOnBoat") == Some(&Value::Bool(true)) => Err(DropError::LeftOnBoat),
                Some(body) if body.is_empty() => Ok(()),
                _ => Err(DropError::Uncertain(INCOMPLETE_RETIREMENT.into())),
            }
        }
    }
}

/// Verifies the remote provider outcome even when the owner server has gone.
pub(crate) async fn registered_retirement(id: &str, provider_id: &str) -> anyhow::Result<crate::cloud_retirement::RetirementState> {
    let id = checked(id).map_err(anyhow::Error::msg)?;
    let answer = match on_bot().await.map_err(anyhow::Error::msg)? {
        Some(bot) => bot_json(bot, Method::PUT, "machines/retirement", json!({ "id": id, "providerId": provider_id })).await.map_err(anyhow::Error::msg)?,
        None => cloud::call(Method::PUT, &format!("/machines/{id}/retirement"), Some(json!({ "providerId": provider_id })), cloud::READ)
            .await.map_err(|error| anyhow::anyhow!(error.message))?,
    };
    Ok(serde_json::from_value(answer["retirement"].clone())?)
}

/// An older control plane must be detected before the owner accepts a retirement fence.
pub(crate) async fn retirement_supported(id: Option<&str>, provider_id: &str) -> anyhow::Result<()> {
    let mut body = json!({ "providerId": provider_id });
    let answer = match on_bot().await.map_err(anyhow::Error::msg)? {
        Some(bot) => {
            let path = if let Some(id) = id {
                body["id"] = json!(checked(id).map_err(anyhow::Error::msg)?);
                "machines/retirement"
            } else {
                "retire"
            };
            bot_json(bot, Method::PATCH, path, body).await.ok()
        }
        None => {
            let id = checked(id.ok_or_else(|| anyhow::anyhow!("Missing Cloud registration."))?).map_err(anyhow::Error::msg)?;
            cloud::call(Method::PATCH, &format!("/machines/{id}/retirement"), Some(body), cloud::READ).await.ok()
        }
    };
    anyhow::ensure!(answer.is_some_and(|body| body["boundRetirement"] == true), "Wain Cloud could not confirm support for bound retirement.");
    Ok(())
}

/// This bot's machine deletes itself: its bot is gone (#258).
pub(crate) async fn retire(provider_id: &str) -> Result<(), DropError> {
    let bot = on_bot().await.map_err(DropError::Refused)?
        .ok_or_else(|| DropError::Refused("This isn't a bot's own Cloud machine.".into()))?;
    if bot.sandbox != provider_id {
        return Err(DropError::Refused("The Cloud owner changed before retirement.".into()));
    }
    retire_as_bot(bot, Method::POST, "retire", json!({})).await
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
        let body = json!({
            "error": "choose_org",
            "message": "Which organization pays for this bot?",
            "orgs": [{ "name": "Plorigo", "plan": "plus", "bots": true }, { "name": "Side Projects", "plan": "pro", "bots": true }],
        });
        assert_eq!(line(cloud::refusal(409, body)), "Which organization pays for this bot? Pass --org with one of: Plorigo, Side Projects.");
        let body = json!({
            "error": "bots_need_plan",
            "message": "Bots on Cloud need Plus or Pro.",
            "orgs": [{ "name": "Plorigo", "plan": "free", "bots": false }, { "name": "Home", "plan": null, "bots": false }],
        });
        assert_eq!(line(cloud::refusal(403, body)), "Bots on Cloud need Plus or Pro. Yours: Plorigo (free), Home (no plan).");
        assert_eq!(line(cloud::refusal(402, json!({ "message": "Plorigo is out of Cloud time." }))), "Plorigo is out of Cloud time.");
        assert_eq!(line(cloud::refusal(502, Value::Null)), "Cloud is busy. Try again in a minute.");
    }
}
