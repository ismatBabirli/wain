//! A bot's task on a new Wain Cloud machine whose agent can't sign in (#257):
//! no API key in use and signed out there. Its machine holds the start rather
//! than refusing it. The task's row is written as it will stand and its create
//! kept here, and it starts once a key arrives or the user signs the agent in
//! ([`release`]). The bot's server collects the hold with the task's reports
//! and draws a card in the bot's chat, the way `browser_ask.rs` relays a login
//! ask; this copies that file's shape. A bot's server that never said it draws
//! these gets today's refusal instead (`Caller::sign_ins`).

use std::sync::Mutex;

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

use crate::events::{AgentEvent, AgentEventPayload, SecretTask, SignInOutcome};
use crate::harness::Harness;
use crate::orchestration::Caller;
use crate::store::SessionIndexItem;
use crate::{session::manager, sink::Sink, store, Fail};

// --- The task's machine ------------------------------------------------------

/// One held start, kept in `<home>/cloud-held.json` so a restart keeps it.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Held {
    request_id: String,
    session_id: String,
    harness: Harness,
    title: String,
    create: wain_proto::CreateSession,
    caller: Caller,
    /// The user turned the card down. The task stays held, and starts if a
    /// key arrives later, but asks no more.
    #[serde(default)]
    declined: bool,
    /// Its start failed once released. Never tried again, since a try can
    /// leave a worktree behind; the task is a session like any failed start.
    #[serde(default)]
    failed: bool,
}

/// Held over every read-modify-write of either file.
static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// The held sessions, for the asking flags and a send, which read them
/// without waiting. Loaded by [`start`].
static HELD: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// Held starts [`release`] is starting now, so a second release beside it
/// leaves them alone.
static STARTING: Mutex<Vec<String>> = Mutex::new(Vec::new());

async fn held_path() -> Result<std::path::PathBuf> {
    Ok(store::get_home_app_dir().await?.join("cloud-held.json"))
}

async fn read_held() -> Vec<Held> {
    let Ok(path) = held_path().await else { return Vec::new() };
    store::read_json(&path).await.unwrap_or_default()
}

async fn write_held(held: Vec<Held>) -> Result<()> {
    store::write_atomic(&held_path().await?, serde_json::to_string(&held)?).await?;
    *HELD.lock().unwrap() = held.into_iter().filter(|h| !h.failed).map(|h| h.session_id).collect();
    Ok(())
}

/// Loads the held starts and the open cards.
pub async fn start() {
    let held = read_held().await;
    *HELD.lock().unwrap() = held.into_iter().filter(|h| !h.failed).map(|h| h.session_id).collect();
    if let Ok(open) = read_cards().await {
        *OPEN.lock().unwrap() = open;
    }
}

/// Whether `session_id` waits here for its agent's sign-in.
pub fn holds(session_id: &str) -> bool {
    HELD.lock().unwrap().iter().any(|s| s == session_id)
}

/// The sessions waiting here, which count as asking: the stall judge must not
/// nudge a bot over a task that waits on the user.
pub fn asking() -> Vec<String> {
    let mut asking = HELD.lock().unwrap().clone();
    asking.extend(OPEN.lock().unwrap().iter().map(|e| e.session_id.clone()));
    asking
}

/// Holds `create` for `item`'s session: its row written now, so the task is
/// there to track and to settle, and its start kept for [`release`].
pub async fn hold(item: SessionIndexItem, create: wain_proto::CreateSession, caller: Caller) -> Result<()> {
    let _lifecycle = crate::session_processes::lock(&item.session_id).await;
    let _held = LOCK.lock().await;
    store::append_session_index_item(item.clone()).await?;
    let mut held = read_held().await;
    held.push(Held {
        request_id: uuid::Uuid::new_v4().to_string(),
        session_id: item.session_id,
        harness: item.harness,
        title: item.title,
        create,
        caller,
        declined: false,
        failed: false,
    });
    write_held(held).await
}

/// Starts every held task whose agent can sign in now: after a sign-in here,
/// and whenever the keys are read again.
pub async fn release(app: &Sink) {
    let ready = {
        let _held = LOCK.lock().await;
        let mut ready = Vec::new();
        for h in read_held().await {
            let starting = h.failed || STARTING.lock().unwrap().contains(&h.session_id);
            if !starting && crate::cloud_agents::refusal(h.harness).await.is_none() {
                ready.push(h);
            }
        }
        STARTING.lock().unwrap().extend(ready.iter().map(|h| h.session_id.clone()));
        ready
    };
    // Each stays held until it has started, so the card never reads as
    // started for a task that didn't; a failure is reported as one.
    for h in ready {
        match crate::orchestration::start_held(h.create, h.caller, h.session_id.clone(), app).await {
            Ok(()) => forget(&h.session_id).await,
            Err(e) => {
                eprintln!("[cloud held] {} didn't start: {e:#}", h.session_id);
                mark_failed(&h.session_id).await;
            }
        }
        STARTING.lock().unwrap().retain(|id| *id != h.session_id);
    }
}

async fn mark_failed(session_id: &str) {
    let _held = LOCK.lock().await;
    let mut held = read_held().await;
    held.iter_mut().filter(|h| h.session_id == session_id).for_each(|h| h.failed = true);
    if let Err(e) = write_held(held).await {
        eprintln!("[cloud held] could not mark {session_id} failed: {e:#}");
    }
}

/// Drops a session's held start, once started, settled or deleted, and its
/// open cards.
pub async fn forget(session_id: &str) {
    let _held = LOCK.lock().await;
    let held = read_held().await;
    if held.iter().any(|h| h.session_id == session_id) {
        if let Err(e) = write_held(held.into_iter().filter(|h| h.session_id != session_id).collect()).await {
            eprintln!("[cloud held] could not drop {session_id}: {e:#}");
        }
    }
    let Ok(mut open) = read_cards().await else { return };
    let before = open.len();
    open.retain(|e| e.session_id != session_id);
    if open.len() != before {
        if let Err(e) = write_cards(open).await {
            eprintln!("[cloud held] could not drop {session_id}'s cards: {e:#}");
        }
    }
}

/// A held start as the bot's server collects it with the task's reports.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignInAsk {
    pub request_id: String,
    pub session_id: String,
    pub title: String,
    pub harness: Harness,
    /// It was released and failed to start: the card closes, and none is drawn.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub failed: bool,
}

/// The held starts among `children` the user has not turned down, for `parent_reports`.
pub async fn asks_for(children: &[String]) -> Vec<SignInAsk> {
    open_asks(read_held().await, children)
}

fn open_asks(held: Vec<Held>, children: &[String]) -> Vec<SignInAsk> {
    held.into_iter()
        .filter(|h| !h.declined && children.contains(&h.session_id))
        .map(|h| SignInAsk { request_id: h.request_id, session_id: h.session_id, title: h.title, harness: h.harness, failed: h.failed })
        .collect()
}

/// The bot's server passing on the user's decline: the task asks no more, and
/// a sign-in under way here ends. Answers false, changing nothing, for a start
/// no longer held or already declined.
pub async fn deliver_decline(session_id: String, request_id: String) -> Result<bool, Fail> {
    let harness = {
        let _held = LOCK.lock().await;
        let mut held = read_held().await;
        let Some(h) = held.iter_mut().find(|h| h.session_id == session_id && h.request_id == request_id && !h.declined) else {
            return Ok(false);
        };
        h.declined = true;
        let harness = h.harness;
        write_held(held).await?;
        harness
    };
    // Counts the decline too, as the task's own card does.
    let _ = crate::cloud_agents::cancel_sign_in(harness).await;
    Ok(true)
}

// --- The bot's server ---------------------------------------------------------

/// The open cards as logged, for `live_state` and the asking flags.
static OPEN: Mutex<Vec<AgentEvent>> = Mutex::new(Vec::new());

/// Cards this server declined, as (machine id, the task's request id), so a
/// collect read before the decline cannot card one again.
static SENT: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());

async fn cards_path() -> Result<std::path::PathBuf> {
    Ok(store::get_home_app_dir().await?.join("cloud-sign-ins.json"))
}

async fn read_cards() -> Result<Vec<AgentEvent>> {
    match tokio::fs::read(cards_path().await?).await {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes).unwrap_or_default()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(e.into()),
    }
}

async fn write_cards(open: Vec<AgentEvent>) -> Result<()> {
    store::write_atomic(&cards_path().await?, serde_json::to_string(&open)?).await?;
    *OPEN.lock().unwrap() = open;
    Ok(())
}

/// The open cards, as `live_state` sends them.
pub fn open_cards() -> Vec<AgentEvent> {
    OPEN.lock().unwrap().clone()
}

fn card_of(event: &AgentEvent) -> Option<(&str, Harness, &SecretTask)> {
    match &event.payload {
        AgentEventPayload::AgentSignInRequested { request_id, harness, task } => Some((request_id, *harness, task)),
        _ => None,
    }
}

/// Draws a held start collected from `saved` in `chat`, the bot chat its task
/// reports to. One already carded, or declined here, is left.
#[cfg(any(feature = "serve", feature = "desktop"))]
pub async fn relay(saved: &crate::machines::Saved, ask: SignInAsk, chat: &str, app: &Sink) {
    if let Err(e) = relay_one(saved, ask, chat, app).await {
        eprintln!("[cloud held] relay from {}: {e:#}", saved.name);
    }
}

#[cfg(any(feature = "serve", feature = "desktop"))]
async fn relay_one(saved: &crate::machines::Saved, ask: SignInAsk, chat: &str, app: &Sink) -> Result<()> {
    let _held = LOCK.lock().await;
    let mut open = read_cards().await?;
    let carded = |e: &AgentEvent| card_of(e).is_some_and(|(_, _, t)| t.request_id == ask.request_id && t.machine_id == saved.id);
    let declined = SENT.lock().unwrap().iter().any(|(m, r)| *m == saved.id && *r == ask.request_id);
    if declined || open.iter().any(carded) {
        return Ok(());
    }
    let chat_item = store::get_session_index_item(chat).await?.with_context(|| format!("no session {chat}"))?;
    let task = SecretTask {
        session_id: ask.session_id,
        title: ask.title,
        machine: saved.name.clone(),
        machine_id: saved.id.clone(),
        request_id: ask.request_id,
    };
    let payload = AgentEventPayload::AgentSignInRequested { request_id: uuid::Uuid::new_v4().to_string(), harness: ask.harness, task };
    let event = manager().log_event(&chat_item.session_id, chat_item.harness, payload, app).await?;
    open.push(event);
    write_cards(open).await
}

/// After a collect from `saved` asking about `children`: closes the cards for
/// that machine's held starts it no longer reports. A task in `gone` was
/// settled or deleted; any other started.
#[cfg(any(feature = "serve", feature = "desktop"))]
pub async fn close_vanished(saved: &crate::machines::Saved, asks: &[SignInAsk], children: &[String], gone: &[String], app: &Sink) {
    SENT.lock().unwrap().retain(|(m, r)| *m != saved.id || asks.iter().any(|a| a.request_id == *r));
    close_where(app, |t| vanished(t, &saved.id, asks, children, gone)).await;
}

/// Closes as gone every card whose task was on `machine`, a machine row
/// removed here, which no collect reaches again: a Cloud task's machine goes
/// as soon as its task is settled.
#[cfg(any(feature = "serve", feature = "desktop"))]
pub async fn close_machine(machine: &str, app: &Sink) {
    SENT.lock().unwrap().retain(|(m, _)| m != machine);
    close_where(app, |t| (t.machine_id == machine).then_some(SignInOutcome::Gone)).await;
}

/// Closes each open card `outcome` answers for, and drops it from the list.
async fn close_where(app: &Sink, outcome: impl Fn(&SecretTask) -> Option<SignInOutcome>) {
    let _held = LOCK.lock().await;
    let Ok(open) = read_cards().await else { return };
    let before = open.len();
    let mut kept = Vec::with_capacity(open.len());
    for event in open {
        if let Some(outcome) = card_of(&event).and_then(|(_, _, t)| outcome(t)) {
            if close(&event, outcome, app).await {
                continue;
            }
        }
        kept.push(event);
    }
    if kept.len() != before {
        if let Err(e) = write_cards(kept).await {
            eprintln!("[cloud held] could not drop closed cards: {e:#}");
        }
    }
}

/// How a card for `task` closes after a collect from `machine`, or `None`
/// while it stays: still held, another machine's, or a task not asked about,
/// as under a settled chat.
fn vanished(task: &SecretTask, machine: &str, asks: &[SignInAsk], children: &[String], gone: &[String]) -> Option<SignInOutcome> {
    if task.machine_id != machine {
        return None;
    }
    if let Some(ask) = asks.iter().find(|a| a.request_id == task.request_id) {
        return ask.failed.then_some(SignInOutcome::Failed);
    }
    if gone.contains(&task.session_id) {
        Some(SignInOutcome::Gone)
    } else {
        children.contains(&task.session_id).then_some(SignInOutcome::Started)
    }
}

/// Logs how `card` closed. Answers whether it may go from the open list.
async fn close(card: &AgentEvent, outcome: SignInOutcome, app: &Sink) -> bool {
    let Some((request_id, harness, task)) = card_of(card) else { return false };
    let Ok(Some(item)) = store::get_session_index_item(&card.session_id).await else { return true };
    let payload = AgentEventPayload::AgentSignInAnswered { request_id: request_id.to_string(), harness, outcome, task: task.clone() };
    match manager().log_event(&card.session_id, item.harness, payload, app).await {
        Ok(_) => true,
        Err(e) => {
            eprintln!("[cloud held] could not close a card: {e:#}");
            false
        }
    }
}

/// The card `request_id` in `session_id`'s chat, and the machine its task is on.
#[cfg(any(feature = "serve", feature = "desktop"))]
async fn card_and_machine(session_id: &str, request_id: &str) -> Result<(AgentEvent, crate::machines::Saved), Fail> {
    let card = OPEN
        .lock()
        .unwrap()
        .iter()
        .find(|e| e.session_id == session_id && card_of(e).is_some_and(|(r, _, _)| r == request_id))
        .cloned()
        .ok_or_else(|| anyhow::anyhow!("this card is already closed"))?;
    let task = card_of(&card).map(|(_, _, t)| t.clone()).context("not a sign-in card")?;
    let saved = crate::machines::load()
        .await
        .into_iter()
        .find(|m| m.id == task.machine_id)
        .ok_or_else(|| anyhow::anyhow!("{} is no longer one of this machine's machines", task.machine))?;
    Ok((card, saved))
}

/// `decline_cloud_sign_in`: the card's ×. The task's machine stops asking, and
/// the task waits on, starting only if a key arrives.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn decline_cloud_sign_in(session_id: String, request_id: String, sink: Sink) -> Result<(), Fail> {
    #[cfg(any(feature = "serve", feature = "desktop"))]
    {
        let (card, saved) = card_and_machine(&session_id, &request_id).await?;
        let task = card_of(&card).map(|(_, _, t)| t.clone()).context("not a sign-in card")?;
        let args = serde_json::json!({ "sessionId": task.session_id, "requestId": task.request_id });
        let took = crate::machines::call(&saved, "cloud_sign_in_deliver", args).await.map_err(anyhow::Error::msg)?.as_bool() == Some(true);
        if !took {
            return Err(anyhow::anyhow!("{} is no longer waiting on this", task.title).into());
        }
        SENT.lock().unwrap().push((task.machine_id.clone(), task.request_id.clone()));
        let _held = LOCK.lock().await;
        if close(&card, SignInOutcome::Declined, &sink).await {
            let open = read_cards().await?.into_iter().filter(|e| e.id != card.id).collect();
            write_cards(open).await?;
        }
        Ok(())
    }
    #[cfg(not(any(feature = "serve", feature = "desktop")))]
    {
        let _ = (session_id, request_id, sink);
        Err(anyhow::anyhow!("this build reaches no other machines").into())
    }
}

/// `check_cloud_sign_in`: after the user added an API key from the card, has
/// the task's machine read its keys again, so the task starts now rather than
/// at the machine's next read. The card closes at the next collect.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn check_cloud_sign_in(session_id: String, request_id: String) -> Result<(), Fail> {
    #[cfg(any(feature = "serve", feature = "desktop"))]
    {
        let (_, saved) = card_and_machine(&session_id, &request_id).await?;
        crate::machines::call(&saved, "cloud_agent_sign_ins", serde_json::json!({})).await.map_err(anyhow::Error::msg)?;
        Ok(())
    }
    #[cfg(not(any(feature = "serve", feature = "desktop")))]
    {
        let _ = (session_id, request_id);
        Err(anyhow::anyhow!("this build reaches no other machines").into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn held(session: &str, declined: bool) -> Held {
        Held {
            request_id: format!("r-{session}"),
            session_id: session.into(),
            harness: Harness::ClaudeCode,
            title: session.into(),
            create: Default::default(),
            caller: Caller {
                session: SessionIndexItem::new("chat", Harness::ClaudeCode, "/b", "/b", None, None, "hi", Default::default(), None, Default::default(), false, None),
                depth: 0,
                bot_tree: true,
                sign_ins: true,
            },
            declined,
            failed: false,
        }
    }

    fn task(session: &str, machine: &str) -> SecretTask {
        SecretTask {
            session_id: session.into(),
            title: session.into(),
            machine: machine.into(),
            machine_id: machine.into(),
            request_id: format!("r-{session}"),
        }
    }

    #[test]
    fn a_declined_start_asks_no_more_and_only_tasks_asked_about_are_reported() {
        let asks = open_asks(vec![held("a", false), held("b", true), held("c", false)], &["a".into(), "b".into()]);
        assert_eq!(asks.iter().map(|a| a.session_id.as_str()).collect::<Vec<_>>(), ["a"]);
    }

    #[test]
    fn a_card_closes_as_started_or_gone_once_its_machine_stops_reporting_it() {
        let reported = open_asks(vec![held("a", false)], &["a".into()]);
        let children = ["a".to_string(), "b".into()];
        assert_eq!(vanished(&task("a", "m"), "m", &reported, &children, &[]), None, "still held");
        assert_eq!(vanished(&task("b", "m"), "m", &reported, &children, &[]), Some(SignInOutcome::Started));
        assert_eq!(vanished(&task("b", "m"), "m", &[], &children, &["b".into()]), Some(SignInOutcome::Gone));
        assert_eq!(vanished(&task("b", "other"), "m", &[], &children, &[]), None, "another machine's");
        assert_eq!(vanished(&task("z", "m"), "m", &[], &children, &[]), None, "not asked about");
    }

    #[test]
    fn a_start_that_failed_closes_its_card_as_failed_and_is_never_carded_again() {
        let failed = Held { failed: true, ..held("a", false) };
        let reported = open_asks(vec![failed], &["a".into()]);
        assert!(reported[0].failed);
        assert_eq!(vanished(&task("a", "m"), "m", &reported, &["a".into()], &[]), Some(SignInOutcome::Failed));
    }

    #[test]
    fn a_caller_from_before_this_collects_no_sign_ins() {
        let row = held("a", false).caller.session;
        let old: Caller = serde_json::from_value(serde_json::json!({ "session": row, "depth": 0, "bot_tree": true })).unwrap();
        assert!(old.bot_tree && !old.sign_ins);
    }
}
