//! `wain browser ask`: an agent asks the user to log in to a site in its
//! session's server browser (#168). The card's Log in opens that browser with
//! the user driving; their Done hands it back and tells the agent in a hidden
//! prompt. No password crosses anything here: the user types into the page.
//!
//! Copied from `secrets.rs` with no vault: logged as `browser_login_requested`,
//! kept in `<home>/browser/asks.json` so a restart and a reconnect keep it,
//! carried in `live_state` as `logins`, and counted as asking by the stall
//! judge. Closed as done, declined, withdrawn or replaced. A bot's task on
//! another machine posts no card of its own: the bot's server collects the ask
//! with the task's reports and draws it in the bot's chat, as for a secret.
//! docs/browser.md holds the rules.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use wain_proto::{AskLogin, Response};

use crate::events::{AgentEvent, AgentEventPayload, LoginOutcome, SecretTask};
use crate::{session::manager, sink::Sink, store, Fail};

/// Held over every read-modify-write of `asks.json` and the answer that closes
/// a card, so a double click cannot answer twice.
static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// The open cards as logged, for `live_state`. Loaded by [`start`].
static OPEN: Mutex<Vec<AgentEvent>> = Mutex::new(Vec::new());

/// A bot's task's asks answered here lately, so the bot's server closes its
/// card with what happened rather than silently. Kept a while, never on disk:
/// a restart in between costs only the line.
static ANSWERED: Mutex<Vec<(String, LoginOutcome, Instant)>> = Mutex::new(Vec::new());
const ANSWERED_FOR: Duration = Duration::from_secs(10 * 60);

/// Relayed asks this server declined, as (machine id, the task's request id),
/// so a collect read before the decline cannot card one again.
static SENT: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());

async fn pending_path() -> Result<std::path::PathBuf> {
    Ok(store::app_subdir("browser").await?.join("asks.json"))
}

async fn read_pending() -> Result<Vec<AgentEvent>> {
    match tokio::fs::read(pending_path().await?).await {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes).unwrap_or_default()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(e.into()),
    }
}

async fn write_pending(open: Vec<AgentEvent>) -> Result<()> {
    store::write_atomic(&pending_path().await?, serde_json::to_string(&open)?).await?;
    *OPEN.lock().unwrap() = open;
    Ok(())
}

/// Loads the open cards.
pub async fn start() {
    if let Ok(open) = read_pending().await {
        *OPEN.lock().unwrap() = open;
    }
}

/// The open cards, as `live_state` sends them. A task's ask of its bot on
/// another machine is not one: that machine draws its card.
pub fn open_cards() -> Vec<AgentEvent> {
    OPEN.lock().unwrap().iter().filter(|e| !asks_bot(e)).cloned().collect()
}

/// The sessions behind an open card.
pub fn asking() -> impl Iterator<Item = String> {
    open_cards().into_iter().map(|e| e.session_id)
}

fn asks_bot(event: &AgentEvent) -> bool {
    matches!(event.payload, AgentEventPayload::BrowserLoginRequested { bot: true, .. })
}

struct Card<'a> {
    request_id: &'a str,
    site: &'a str,
    task: Option<&'a SecretTask>,
}

fn card_of(event: &AgentEvent) -> Option<Card<'_>> {
    match &event.payload {
        AgentEventPayload::BrowserLoginRequested { request_id, site, task, .. } => {
            Some(Card { request_id, site, task: task.as_ref() })
        }
        _ => None,
    }
}

/// `session_id`'s own open card: never one relayed into a bot's chat from a
/// task, which is the task's to take back.
fn own_card(event: &AgentEvent, session_id: &str) -> bool {
    event.session_id == session_id && card_of(event).is_some_and(|c| c.task.is_none())
}

fn answered(request_id: &str, site: &str, outcome: LoginOutcome, task: Option<SecretTask>) -> AgentEventPayload {
    AgentEventPayload::BrowserLoginAnswered { request_id: request_id.to_string(), site: site.to_string(), outcome, task }
}

/// The host a login is for, as the card and its closed line name it.
fn site_of(url: &str) -> Option<String> {
    let host = reqwest::Url::parse(url).ok()?.host_str()?.to_string();
    Some(host.strip_prefix("www.").map(str::to_string).unwrap_or(host))
}

/// Drops a settled or deleted session's open cards: nobody waits on them.
pub async fn forget(session_id: &str) {
    let _held = LOCK.lock().await;
    let Ok(mut open) = read_pending().await else { return };
    let before = open.len();
    open.retain(|e| e.session_id != session_id);
    if open.len() != before {
        if let Err(e) = write_pending(open).await {
            eprintln!("[browser ask] could not drop {session_id}'s cards: {e:#}");
        }
    }
}

/// `wain browser ask`: posts the card in the calling chat and answers at once.
/// The chat's open card is closed as replaced, so a retry never leaves two.
pub async fn request(ask: AskLogin, app: &Sink) -> Result<Response> {
    // While the app hosts browsing, this machine's sessions browse in its own
    // browser: the card's Log in opens that one, in that app (#210).
    let in_app = in_app();
    let what = ask.what.trim().to_string();
    if what.is_empty() {
        bail!("say what to log in to, like `wain browser ask \"Log in to linear.app\"`");
    }
    let reason = ask.reason.map(|r| r.trim().to_string()).filter(|r| !r.is_empty());
    let chat = store::get_session_index_item(&ask.session_id)
        .await?
        .with_context(|| format!("no session {}", ask.session_id))?;
    let url = match ask.url.map(|u| u.trim().to_string()).filter(|u| !u.is_empty()) {
        Some(url) => crate::headless::live::site_url(&url).map_err(anyhow::Error::msg)?,
        None => agent_page(&chat.session_id, in_app).await.context(
            "this session's browser has no page open. Open the login page first with `wain browser open <url>`, or pass --url.",
        )?,
    };
    let site = site_of(&url).context("that page has no host to log in to")?;
    // Only where the bot's server has said it collects login asks: an older
    // one would never draw the card, and the agent would wait on nothing.
    let mut bot = false;
    if let Some(root) = crate::secrets::bot_root(&chat).await {
        bot = crate::remote_reports::collects_logins(&root).await;
    }

    let _held = LOCK.lock().await;
    let mut open = read_pending().await?;
    let mut replaced = false;
    for old in open.iter().filter(|e| own_card(e, &chat.session_id)) {
        let Some(card) = card_of(old) else { continue };
        manager().log_event(&chat.session_id, chat.harness, answered(card.request_id, card.site, LoginOutcome::Replaced, None), app).await?;
        replaced = true;
    }
    open.retain(|e| !own_card(e, &chat.session_id));
    let request_id = uuid::Uuid::new_v4().to_string();
    let payload = AgentEventPayload::BrowserLoginRequested {
        request_id: request_id.clone(),
        what,
        reason,
        site: site.clone(),
        url,
        bot,
        app: in_app,
        task: None,
    };
    let event = manager().log_event(&chat.session_id, chat.harness, payload, app).await?;
    open.push(event);
    write_pending(open).await?;
    Ok(Response::LoginAsked { request_id, site, replaced, bot })
}

/// Whether this machine's sessions browse in the app's own browser right now.
fn in_app() -> bool {
    #[cfg(feature = "desktop")]
    return crate::serve::host_browser();
    #[cfg(not(feature = "desktop"))]
    false
}

/// The page the agent's own tab shows, where it has one.
async fn agent_page(session_id: &str, in_app: bool) -> Option<String> {
    let session_id = crate::bots::browser_owner(session_id).await;
    #[cfg(feature = "desktop")]
    if in_app {
        let step = crate::orchestration::browser_step(&session_id, wain_proto::BrowserAction::Tabs).await.ok()?;
        let Response::Browser { data, .. } = step else { return None };
        return page_of(data.as_array()?.iter().find(|t| t["active"] == true)?);
    }
    let _ = in_app;
    let tabs = crate::headless::tabs_payload(&session_id);
    let agent = tabs["agentTab"].as_i64()?;
    page_of(tabs["tabs"].as_array()?.iter().find(|t| t["id"].as_i64() == Some(agent))?)
}

fn page_of(tab: &serde_json::Value) -> Option<String> {
    tab["url"].as_str().filter(|u| u.starts_with("http")).map(str::to_string)
}

/// `wain browser ask --cancel`: the agent takes back its own open card, and is
/// sent no answer. A task's ask of its bot is one too: the bot's server closes
/// its card once the ask drops out of the next collect.
pub async fn cancel(session_id: &str, app: &Sink) -> Result<Response> {
    let chat = store::get_session_index_item(session_id).await?.with_context(|| format!("no session {session_id}"))?;
    let _held = LOCK.lock().await;
    let mut open = read_pending().await?;
    let Some(at) = open.iter().position(|e| own_card(e, session_id)) else {
        return Ok(Response::LoginCancelled { withdrawn: false });
    };
    let payload = card_of(&open[at]).map(|c| answered(c.request_id, c.site, LoginOutcome::Withdrawn, None));
    if let Some(payload) = payload {
        manager().log_event(session_id, chat.harness, payload, app).await?;
    }
    open.remove(at);
    write_pending(open).await?;
    Ok(Response::LoginCancelled { withdrawn: true })
}

/// A server's jar and an app's (#215) both keep the login for every session
/// on the machine.
fn done_prompt(site: &str) -> String {
    format!(
        "The user logged in to {site} in this session's browser and clicked Done. The login is kept on this machine, for every session here. \
         Their Done means only that they think they are done: look at the page again before acting (`wain browser snapshot`), and if it still wants a login, say so and stop. \
         Never ask for their password in chat. Carry on with what you needed it for."
    )
}

/// After a Done on Google's refusal page: the Mac's own browser signs in to
/// Google where a server's is refused.
fn refused_prompt(site: &str) -> String {
    format!(
        "The user tried to log in to {site} in this session's browser, but Google refused the sign-in on this server's browser, \
         so nothing was signed in. Ask the user to sign in from a task on their Mac, or carry on without Google. \
         Never ask for their password in chat."
    )
}

fn declined_prompt(site: &str) -> String {
    format!(
        "The user declined to log in to {site}. Never ask for their password in chat. \
         Carry on without the login, or say what you can't do without it and stop."
    )
}

/// The reader clicked Done on this session's server browser. Answers the open
/// card of every session browsing in it, as done: the agent is told, and the
/// card closes. Done with no card open, an unasked take-over, says nothing.
#[cfg(any(feature = "serve", feature = "desktop"))]
/// `refused`: the drive ended on Google's refusal page (#209), so the agent
/// is told nothing was signed in.
pub async fn handed_back(session_id: &str, refused: bool, app: &Sink) {
    // After an agent switch a bot chat asks from its newest session, while
    // its pages, and so the Done, are on its oldest (`bots::browser_owner`).
    let asking: Vec<String> = OPEN.lock().unwrap().iter().filter(|e| own_card(e, &e.session_id)).map(|e| e.session_id.clone()).collect();
    for asker in asking {
        if asker != session_id && crate::bots::browser_owner(&asker).await != session_id {
            continue;
        }
        if let Err(e) = close_own(&asker, None, LoginOutcome::Done, refused, app).await {
            eprintln!("[browser ask] Done on {session_id}: {e:#}");
        }
    }
}

/// The reader's Done in the app's own browser (#210), the one Log in opens
/// for a card with `app` set. A server browser's Done is `server_browser_done`.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn finish_browser_login(session_id: String, sink: Sink) -> Result<(), Fail> {
    #[cfg(any(feature = "serve", feature = "desktop"))]
    handed_back(&session_id, false, &sink).await;
    Ok(())
}

/// Tells the agent and closes `session_id`'s own card, the one named by
/// `request_id` where given. Answers whether there was one.
async fn close_own(
    session_id: &str,
    request_id: Option<&str>,
    outcome: LoginOutcome,
    refused: bool,
    app: &Sink,
) -> Result<bool> {
    let _held = LOCK.lock().await;
    let mut open = read_pending().await?;
    let Some(at) = open
        .iter()
        .position(|e| own_card(e, session_id) && request_id.is_none_or(|id| card_of(e).is_some_and(|c| c.request_id == id)))
    else {
        return Ok(false);
    };
    let (id, site) = card_of(&open[at]).map(|c| (c.request_id.to_string(), c.site.to_string())).unwrap_or_default();
    let item = store::get_session_index_item(session_id).await?.context("no such session")?;
    let prompt = match outcome {
        LoginOutcome::Done if refused => refused_prompt(&site),
        LoginOutcome::Done => done_prompt(&site),
        _ => declined_prompt(&site),
    };
    // Told before the card closes, so a send that fails leaves it open to retry.
    crate::orchestration::send_review(session_id.to_string(), prompt, app.clone()).await?;
    if asks_bot(&open[at]) {
        let mut answered = ANSWERED.lock().unwrap();
        answered.retain(|(_, _, at)| at.elapsed() < ANSWERED_FOR);
        answered.push((id.clone(), outcome, Instant::now()));
    }
    manager().log_event(session_id, item.harness, answered(&id, &site, outcome, None), app).await?;
    open.remove(at);
    write_pending(open).await?;
    Ok(true)
}

/// The reader declined a login card. One relayed from a task on another
/// machine is declined there first, so a machine that does not answer leaves
/// the card open to retry.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn decline_browser_login(session_id: String, request_id: String, sink: Sink) -> Result<(), Fail> {
    #[cfg(any(feature = "serve", feature = "desktop"))]
    {
        let relayed = {
            let open = OPEN.lock().unwrap();
            open.iter().find(|e| e.session_id == session_id && card_of(e).is_some_and(|c| c.request_id == request_id)).and_then(|e| {
                let card = card_of(e)?;
                Some((card.site.to_string(), card.task?.clone()))
            })
        };
        if let Some((site, task)) = relayed {
            if !send_decline(&task).await.map_err(anyhow::Error::msg)? {
                return Err(anyhow::anyhow!("{} is no longer waiting on this", task.title).into());
            }
            let _held = LOCK.lock().await;
            let mut open = read_pending().await?;
            open.retain(|e| !(e.session_id == session_id && card_of(e).is_some_and(|c| c.request_id == request_id)));
            let item = store::get_session_index_item(&session_id).await?.context("no such session")?;
            manager().log_event(&session_id, item.harness, answered(&request_id, &site, LoginOutcome::Declined, Some(task)), &sink).await?;
            write_pending(open).await?;
            return Ok(());
        }
    }
    if !close_own(&session_id, Some(&request_id), LoginOutcome::Declined, false, &sink).await? {
        return Err(anyhow::anyhow!("this card is already closed").into());
    }
    Ok(())
}

/// The bot's server declining its task's ask here. Answers false, changing
/// nothing, for an ask no longer open: answered, taken back, or settled.
pub async fn deliver_decline(session_id: String, request_id: String, sink: Sink) -> Result<bool, Fail> {
    Ok(close_own(&session_id, Some(&request_id), LoginOutcome::Declined, false, &sink).await?)
}

// --- A bot's task on another machine ---------------------------------------------

/// A task's ask of its bot, as the bot's server collects it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotAsk {
    pub request_id: String,
    /// The task that asked.
    pub session_id: String,
    /// The task the bot's server tracks it under: it, or one above it.
    pub child: String,
    pub title: String,
    pub what: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub site: String,
    pub url: String,
    /// The task browses in its machine's Wain app, which alone opens it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub app: bool,
}

/// A task's ask answered here lately, so the bot's server draws its line.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BotAnswered {
    pub request_id: String,
    pub outcome: LoginOutcome,
}

/// The open asks under `children`, and those answered lately, for `parent_reports`.
pub async fn asks_for(children: &[String]) -> (Vec<BotAsk>, Vec<BotAnswered>) {
    let mut out = Vec::new();
    let cards: Vec<AgentEvent> = OPEN.lock().unwrap().clone();
    for event in cards.into_iter().filter(asks_bot) {
        let AgentEventPayload::BrowserLoginRequested { request_id, what, reason, site, url, app, .. } = event.payload else { continue };
        let Ok(Some(item)) = store::get_session_index_item(&event.session_id).await else { continue };
        let Some(child) = crate::secrets::bot_root(&item).await.filter(|c| children.contains(c)) else { continue };
        out.push(BotAsk { request_id, session_id: event.session_id, child, title: item.title, what, reason, site, url, app });
    }
    let answered = ANSWERED
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, _, at)| at.elapsed() < ANSWERED_FOR)
        .map(|(request_id, outcome, _)| BotAnswered { request_id: request_id.clone(), outcome: *outcome })
        .collect();
    (out, answered)
}

/// The bot's server, given a task's ask collected from `saved`: draws its card
/// in `chat`, the bot chat the task reports to. An ask already carded is left.
#[cfg(any(feature = "serve", feature = "desktop"))]
pub async fn relay(saved: &crate::machines::Saved, ask: BotAsk, chat: &str, app: &Sink) {
    if let Err(e) = relay_one(saved, ask, chat, app).await {
        eprintln!("[browser ask] relay from {}: {e:#}", saved.name);
    }
}

#[cfg(any(feature = "serve", feature = "desktop"))]
async fn relay_one(saved: &crate::machines::Saved, ask: BotAsk, chat: &str, app: &Sink) -> Result<()> {
    let _held = LOCK.lock().await;
    let mut open = read_pending().await?;
    let carded = |e: &AgentEvent| card_of(e).and_then(|c| c.task).is_some_and(|t| t.request_id == ask.request_id && t.machine_id == saved.id);
    let declined = SENT.lock().unwrap().iter().any(|(m, r)| *m == saved.id && *r == ask.request_id);
    if declined || open.iter().any(carded) {
        return Ok(());
    }
    // The other machine's word: the link is opened on the reader's side, so it
    // is held to what `request` takes.
    let url = crate::headless::live::site_url(&ask.url).map_err(anyhow::Error::msg)?;
    let site = site_of(&url).context("no host")?;
    let chat_item = store::get_session_index_item(chat).await?.with_context(|| format!("no session {chat}"))?;
    let task = SecretTask {
        session_id: ask.session_id,
        title: ask.title,
        machine: saved.name.clone(),
        machine_id: saved.id.clone(),
        request_id: ask.request_id,
    };
    let payload = AgentEventPayload::BrowserLoginRequested {
        request_id: uuid::Uuid::new_v4().to_string(),
        what: ask.what,
        reason: ask.reason,
        site,
        url,
        bot: false,
        app: ask.app,
        task: Some(task),
    };
    let event = manager().log_event(&chat_item.session_id, chat_item.harness, payload, app).await?;
    open.push(event);
    write_pending(open).await?;
    Ok(())
}

/// Declines a relayed card's ask on the task's machine. Answers whether the
/// task still held the ask.
#[cfg(any(feature = "serve", feature = "desktop"))]
async fn send_decline(task: &SecretTask) -> Result<bool, String> {
    let machines = crate::machines::load().await;
    let saved = machines
        .iter()
        .find(|m| m.id == task.machine_id)
        .ok_or_else(|| format!("{} is no longer one of this machine's machines", task.machine))?;
    let args = serde_json::json!({ "sessionId": task.session_id, "requestId": task.request_id });
    let took = crate::machines::call(saved, "browser_login_deliver", args).await?.as_bool() == Some(true);
    if took {
        SENT.lock().unwrap().push((task.machine_id.clone(), task.request_id.clone()));
    }
    Ok(took)
}

/// After a collect from `saved`: closes this server's cards for that machine's
/// asks it no longer reports, with the line for one answered there (the
/// reader's Done on the task's browser) and silently otherwise.
#[cfg(any(feature = "serve", feature = "desktop"))]
pub async fn close_vanished(saved: &crate::machines::Saved, asks: &[BotAsk], answered_there: &[BotAnswered], deferred: &[&str], app: &Sink) {
    let reported = |id: &str| asks.iter().any(|a| a.request_id == id);
    if deferred.is_empty() {
        SENT.lock().unwrap().retain(|(m, r)| *m != saved.id || reported(r));
    }
    let _held = LOCK.lock().await;
    let Ok(mut open) = read_pending().await else { return };
    let before = open.len();
    let mut kept = Vec::with_capacity(open.len());
    for event in open.drain(..) {
        let vanished = card_of(&event).and_then(|c| c.task).filter(|t| t.machine_id == saved.id && !deferred.contains(&t.session_id.as_str()) && !reported(&t.request_id));
        if let Some(task) = vanished {
            let outcome = answered_there
                .iter()
                .find(|a| a.request_id == task.request_id)
                .map(|a| a.outcome)
                .unwrap_or(LoginOutcome::Replaced);
            if close_relayed(&event, outcome, app).await {
                continue;
            }
        }
        kept.push(event);
    }
    if kept.len() != before {
        if let Err(e) = write_pending(kept).await {
            eprintln!("[browser ask] could not drop vanished cards from {}: {e:#}", saved.name);
        }
    }
}

#[cfg(any(feature = "serve", feature = "desktop"))]
async fn close_relayed(card: &AgentEvent, outcome: LoginOutcome, app: &Sink) -> bool {
    let Some(c) = card_of(card) else { return false };
    let Ok(Some(item)) = store::get_session_index_item(&card.session_id).await else { return true };
    let payload = answered(c.request_id, c.site, outcome, c.task.cloned());
    match manager().log_event(&card.session_id, item.harness, payload, app).await {
        Ok(_) => true,
        Err(e) => {
            eprintln!("[browser ask] could not close a vanished card: {e:#}");
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn card(session_id: &str, task: Option<SecretTask>, bot: bool) -> AgentEvent {
        AgentEvent {
            id: uuid::Uuid::new_v4().to_string(),
            session_id: session_id.into(),
            harness: crate::harness::Harness::ClaudeCode,
            seq: 1,
            ts: String::new(),
            turn_id: None,
            subagent: None,
            payload: AgentEventPayload::BrowserLoginRequested {
                request_id: "r1".into(),
                what: "Log in to linear.app".into(),
                reason: None,
                site: "linear.app".into(),
                url: "https://linear.app/login".into(),
                bot,
                app: false,
                task,
            },
        }
    }

    #[test]
    fn a_session_answers_only_its_own_card() {
        assert!(own_card(&card("a", None, false), "a"));
        assert!(!own_card(&card("a", None, false), "b"), "another session's card");
        assert!(own_card(&card("a", None, true), "a"), "a task's ask of its bot is its own to close");
        let task = SecretTask {
            session_id: "task".into(),
            title: "Task".into(),
            machine: "worker-ai".into(),
            machine_id: "m1".into(),
            request_id: "t1".into(),
        };
        assert!(!own_card(&card("a", Some(task), false), "a"), "a card relayed into a bot's chat is the task's");
    }

    /// The bot's server draws the card with no live word from the task's
    /// machine, so the ask itself says the browser is that machine's app's.
    #[test]
    fn a_task_on_an_app_tells_its_bot_so_and_an_older_one_says_nothing() {
        let ask = serde_json::json!({
            "requestId": "t1", "sessionId": "task", "child": "task", "title": "Play Console",
            "what": "Log in", "site": "play.google.com", "url": "https://play.google.com/console",
        });
        let old: BotAsk = serde_json::from_value(ask.clone()).unwrap();
        assert!(!old.app);
        let mut new = ask;
        new["app"] = true.into();
        let new: BotAsk = serde_json::from_value(new).unwrap();
        assert!(new.app);
        assert_eq!(serde_json::to_value(&old).unwrap().get("app"), None, "an older bot server reads the same shape");
    }

    #[test]
    fn a_task_asking_its_bot_is_no_card_here() {
        assert!(asks_bot(&card("a", None, true)));
        assert!(!asks_bot(&card("a", None, false)));
    }

    #[test]
    fn the_site_is_the_host_without_www() {
        assert_eq!(site_of("https://www.linear.app/login").as_deref(), Some("linear.app"));
        assert_eq!(site_of("https://github.com/login?x=1").as_deref(), Some("github.com"));
        assert_eq!(site_of("http://localhost:3000/").as_deref(), Some("localhost"));
        assert_eq!(site_of("not a url"), None);
    }

    #[test]
    fn the_prompts_send_the_agent_back_to_the_page_and_never_to_chat() {
        let done = done_prompt("linear.app");
        assert!(done.contains("look at the page again"));
        assert!(done.contains("every session here"));
        assert!(done.contains("Never ask for their password in chat"));
        assert!(declined_prompt("linear.app").contains("Never ask for their password in chat"));
    }

    /// The ask is useless to an agent that does not know it exists.
    #[test]
    fn every_prompt_and_the_skill_say_how_to_ask_for_a_login() {
        for prompt in [
            include_str!("harness/claude_code/system_prompt.md"),
            include_str!("harness/codex/developer_instructions.md"),
            include_str!("harness/fx/system_prompt.md"),
            include_str!("harness/grok/system_prompt.md"),
            include_str!("harness/pi/system_prompt.md"),
            include_str!("harness/opencode/system_prompt.md"),
            include_str!("../../../cli/skill/SKILL.md"),
        ] {
            assert!(prompt.contains("wain browser ask \""), "a login request needs a heading");
            assert!(prompt.contains("wain browser ask --cancel"));
            assert!(
                prompt.contains("After Done, check the page again")
                    || prompt.contains("check the page before acting"),
                "Done must prompt the agent to verify the login"
            );
        }
    }
}
