//! Who an event is for (#224). Wain alerts the reader only for what is
//! addressed to them or blocked on them; messages between sessions and bots
//! are quiet on every surface. This server decides, once, for its own
//! sessions: the turn's status says whether the row is marked (a quiet turn
//! ends `idle`, never `completed`), and an `alert` event says what to raise.
//! Clients only pick the channel by where the reader is; phones are pushed
//! from here.
//!
//! Four kinds alert, each a switch the reader can turn off: questions and
//! approvals, messages to them, ready to merge, failures. The switches and
//! the per-chat settings a bot sets on the reader's word live in
//! `<home>/notify.json`, so every client reads the same answer.

use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use ts_rs::TS;

use crate::events::{AgentEventPayload, MessageSender};
use crate::sink::Sink;
use crate::store::{self, SessionIndexItem};

/// The four kinds that reach the reader, each a switch in Settings →
/// Notifications.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub enum AlertKind {
    /// Permission requests, questions, secret and login requests, a task
    /// waiting on the reader.
    Asks,
    /// A bot or session writing to the reader.
    Messages,
    /// A merge card, a pull request turning ready.
    Ready,
    /// A failed turn, a stuck one, a bot not taking up its task's failure.
    Failures,
}

/// A chat's own setting, which a bot sets when the reader asks.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub enum ChatMode {
    /// Every turn ending in the chat alerts, whoever started it, and so does
    /// each message it receives.
    Everything,
    /// Nothing alerts but questions and approvals.
    Muted,
    /// Nothing alerts at all.
    MutedCompletely,
}

/// The four switches, on unless turned off. `at` is when they were last set,
/// so a client holding several servers carries the newest to the others.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct Toggles {
    #[serde(default = "on")]
    pub asks: bool,
    #[serde(default = "on")]
    pub messages: bool,
    #[serde(default = "on")]
    pub ready: bool,
    #[serde(default = "on")]
    pub failures: bool,
    #[serde(default)]
    pub at: Option<String>,
}

fn on() -> bool {
    true
}

impl Default for Toggles {
    fn default() -> Self {
        Toggles { asks: true, messages: true, ready: true, failures: true, at: None }
    }
}

impl Toggles {
    pub fn allows(&self, kind: AlertKind) -> bool {
        match kind {
            AlertKind::Asks => self.asks,
            AlertKind::Messages => self.messages,
            AlertKind::Ready => self.ready,
            AlertKind::Failures => self.failures,
        }
    }
}

/// One chat with a setting of its own. `chat` is a session id, or `bot:<id>`
/// for a bot, whose chat spans several sessions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct ChatSetting {
    pub chat: String,
    pub mode: ChatMode,
    /// When it was set.
    pub since: String,
    /// When it ends by itself, for a setting the reader gave a duration.
    #[serde(default)]
    pub until: Option<String>,
    /// The bot the reader asked, for the mark's tooltip.
    #[serde(default)]
    pub by: Option<String>,
}

impl ChatSetting {
    fn live(&self, now: chrono::DateTime<chrono::Utc>) -> bool {
        self.until.as_deref().and_then(|u| chrono::DateTime::parse_from_rfc3339(u).ok()).is_none_or(|u| u > now)
    }
}

/// What `notify.json` holds, and what `notify_state` answers.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct NotifyState {
    #[serde(default)]
    pub toggles: Toggles,
    #[serde(default)]
    pub chats: Vec<ChatSetting>,
}

/// An alert this server raises, emitted as `alert`. Clients raise it on the
/// one channel that fits where the reader is; the phones are pushed from here.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct Alert {
    pub session_id: String,
    pub kind: AlertKind,
    /// The short line a card draws: "Done", "Needs permission".
    pub label: String,
    /// What else it says, where there is more: a reply's first line.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub body: Option<String>,
    /// The chat a click opens where it is not the session: a bot's task opens
    /// the bot's chat, where its card waits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub open: Option<String>,
}

/// Who started a turn. Read off the prompts it took, never off their text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Starter {
    /// The reader, from any client.
    User,
    /// Another session: a task's report, a parent's message, a routine's.
    Session,
    /// Another bot, or the answer to one's `--ask`.
    Bot,
    /// Wain's own note: a kickoff, a review, a stall nudge, a resume.
    Wain,
    /// No prompt at all: a background subagent reporting back.
    Background,
}

impl Starter {
    /// A turn holding several prompts is the most reader-facing of them: one
    /// of the reader's own makes it theirs.
    fn rank(self) -> u8 {
        match self {
            Starter::User => 3,
            Starter::Session | Starter::Wain => 2,
            Starter::Background => 1,
            Starter::Bot => 0,
        }
    }

    pub fn of(from: Option<&MessageSender>, wain: bool) -> Starter {
        match from {
            Some(f) if f.bot_id.is_some() => Starter::Bot,
            Some(_) => Starter::Session,
            None if wain => Starter::Wain,
            None => Starter::User,
        }
    }
}

/// The starter of each session's open turn, and whether a carry-on pinned it.
static STARTERS: std::sync::Mutex<Option<HashMap<String, (Starter, bool)>>> = std::sync::Mutex::new(None);
/// Sessions whose turn the agent marked as for the reader (`wain session for-user`).
static FOR_USER: std::sync::Mutex<Option<HashSet<String>>> = std::sync::Mutex::new(None);

/// A prompt reached `session_id`'s child: it joins the turn running, or opens
/// the next. Wain's own note joins a turn without taking it over, and nothing
/// moves a turn a resume or a continue pinned to the one it carries on.
pub fn note_prompt(session_id: &str, starter: Starter) {
    let mut map = STARTERS.lock().unwrap_or_else(|e| e.into_inner());
    let map = map.get_or_insert_default();
    let moves = match map.get(session_id) {
        None => true,
        Some((_, true)) => false,
        Some(_) if starter == Starter::Wain => false,
        Some((now, false)) => starter.rank() > now.rank(),
    };
    if moves {
        map.insert(session_id.to_string(), (starter, false));
    }
}

fn pin(session_id: &str, starter: Starter) {
    STARTERS.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_default().insert(session_id.to_string(), (starter, true));
}

/// The open turn's starter so far, without ending it.
pub fn starter_now(session_id: &str) -> Option<Starter> {
    STARTERS.lock().unwrap_or_else(|e| e.into_inner()).as_ref()?.get(session_id).map(|(s, _)| *s)
}

/// Ends the turn's record: who started it, `Background` where no prompt did.
pub fn take_starter(session_id: &str) -> Starter {
    let taken = STARTERS.lock().unwrap_or_else(|e| e.into_inner()).as_mut().and_then(|m| m.remove(session_id));
    taken.map_or(Starter::Background, |(s, _)| s)
}

/// The agent says this turn's reply is for the reader: a final result or a
/// question, in a turn a session or another bot started.
pub fn mark_for_user(session_id: &str) {
    FOR_USER.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_default().insert(session_id.to_string());
}

/// Takes the agent's mark on the turn that just ended.
pub fn take_for_user_now(session_id: &str) -> bool {
    take_for_user(session_id)
}

fn take_for_user(session_id: &str) -> bool {
    FOR_USER.lock().unwrap_or_else(|e| e.into_inner()).as_mut().is_some_and(|s| s.remove(session_id))
}

/// Drops what an unfinished turn noted, for a close that never reaches the
/// turn-end classification.
pub fn forget_turn(session_id: &str) {
    take_starter(session_id);
    take_for_user(session_id);
}

/// A turn's end as the classification reads it.
#[derive(Debug, Clone, Copy)]
pub struct TurnEnd {
    pub starter: Starter,
    /// The session is a bot's chat (not a routine's run in its folder).
    pub bot_chat: bool,
    /// A bot is above the session: a bot's task at any depth, or a routine run.
    pub bot_above: bool,
    /// The turn ended with words for the chat to draw.
    pub replied: bool,
    /// The agent marked the reply as for the reader.
    pub for_user: bool,
    /// An error ended it.
    pub failed: bool,
    /// The reader's own Stop ended it.
    pub stopped: bool,
}

/// Whether a turn's end needs the reader, and as which kind. `None` is quiet:
/// no alert, no unread mark, no badge.
pub fn turn_end(t: &TurnEnd) -> Option<AlertKind> {
    if t.stopped {
        return None;
    }
    if t.failed {
        // A bot above takes its task's report and handles it; a failure it
        // does not take up is the watchdog's (`watch_failure`).
        return (!t.bot_above).then_some(AlertKind::Failures);
    }
    if t.for_user {
        return Some(AlertKind::Messages);
    }
    let reader = if t.bot_chat {
        // A bot's words in its own chat are for the reader, relaying a task or
        // a routine included, unless another bot's message started the turn:
        // the reply is then for that bot.
        t.replied && t.starter != Starter::Bot
    } else {
        t.starter == Starter::User
    };
    reader.then_some(AlertKind::Messages)
}

/// What a chat's own setting makes of a turn's end: Everything alerts every
/// turn that drew something, whoever started it.
pub fn with_everything(kind: Option<AlertKind>, mode: Option<ChatMode>, t: &TurnEnd) -> Option<AlertKind> {
    match mode {
        Some(ChatMode::Everything) if !t.stopped && (t.replied || !t.bot_chat) => kind.or(Some(AlertKind::Messages)),
        _ => kind,
    }
}

/// Whether an alert of `kind` is raised at all. Marks are not this: a switch
/// off or a muted chat still marks its row unread.
pub fn should_alert(kind: AlertKind, mode: Option<ChatMode>, toggles: &Toggles) -> bool {
    match mode {
        Some(ChatMode::MutedCompletely) => false,
        Some(ChatMode::Muted) => kind == AlertKind::Asks && toggles.allows(kind),
        // A chat the reader asked to hear everything from overrides the switch.
        Some(ChatMode::Everything) => true,
        None => toggles.allows(kind),
    }
}

/// The starter of the turn a resume or an auto-continue carries on, read off
/// the log: the prompts of the newest turn, skipping the end of one that just
/// closed (the turn the usage limit stopped).
pub fn starter_from_log(events: &[crate::events::AgentEvent]) -> Option<Starter> {
    let mut best: Option<Starter> = None;
    let mut skipped_end = false;
    for e in events.iter().rev().filter(|e| e.subagent.is_none()) {
        match &e.payload {
            AgentEventPayload::TurnCompleted { .. } if best.is_none() && !skipped_end => skipped_end = true,
            AgentEventPayload::TurnCompleted { .. } => return Some(best.unwrap_or(Starter::Background)),
            AgentEventPayload::UserMessage { from, kickoff, .. } => {
                let s = Starter::of(from.as_ref(), *kickoff);
                if best.is_none_or(|b| s.rank() > b.rank()) {
                    best = Some(s);
                }
            }
            _ => {}
        }
    }
    best
}

/// Records, for a prompt Wain sends to carry a turn on, the starter of the
/// turn it carries on, pinned so the prompt itself moves nothing. The reader's
/// own cut-off turn still alerts when it ends.
pub async fn carry_on(session_id: &str) {
    if let Ok(Some(starter)) = store::find_newest(session_id, starter_from_log).await {
        pin(session_id, starter);
    }
}

static FILE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn path() -> anyhow::Result<std::path::PathBuf> {
    Ok(store::get_home_app_dir().await?.join("notify.json"))
}

async fn read_file() -> NotifyState {
    let Ok(path) = path().await else { return NotifyState::default() };
    store::read_json(&path).await.unwrap_or_default()
}

/// The state with settings that ran out dropped.
pub async fn state() -> NotifyState {
    let mut state = read_file().await;
    let now = chrono::Utc::now();
    state.chats.retain(|c| c.live(now));
    state
}

async fn update(change: impl FnOnce(&mut NotifyState)) -> Result<NotifyState, String> {
    let _held = FILE.lock().await;
    let mut state = read_file().await;
    change(&mut state);
    let now = chrono::Utc::now();
    state.chats.retain(|c| c.live(now));
    let bytes = serde_json::to_vec_pretty(&state).map_err(|e| e.to_string())?;
    let path = path().await.map_err(|e| format!("{e:#}"))?;
    store::write_atomic(&path, bytes).await.map_err(|e| format!("{e:#}"))?;
    Ok(state)
}

/// Every client follows a change at once, wherever it was made.
pub const NOTIFY_CHANGED: &str = "notify_changed";

/// `notify_state`: the switches and every chat with a setting of its own.
pub async fn notify_state() -> Result<NotifyState, String> {
    Ok(state().await)
}

/// `set_notify_toggles`: the reader moved a switch. An older `at` than the one
/// held loses, so a client catching up a server it reached late never undoes
/// a newer change made elsewhere.
pub async fn set_notify_toggles(mut toggles: Toggles, sink: Sink) -> Result<NotifyState, String> {
    toggles.at.get_or_insert_with(crate::events::now_rfc3339);
    let state = update(|state| {
        let newer = match (&state.toggles.at, &toggles.at) {
            (Some(held), Some(given)) => given >= held,
            _ => true,
        };
        if newer {
            state.toggles = toggles;
        }
    })
    .await?;
    sink.emit(NOTIFY_CHANGED, &state).ok();
    Ok(state)
}

/// `set_chat_notify`: a chat's own setting, or `None` to put it back on the
/// switches. A client's Reset and Undo; a bot's goes through [`set_for`].
pub async fn set_chat_notify(
    chat: String,
    mode: Option<ChatMode>,
    until: Option<String>,
    by: Option<String>,
    sink: Sink,
) -> Result<NotifyState, String> {
    if chat.is_empty() || chat.len() > 160 {
        return Err("not a chat".into());
    }
    let state = update(|state| {
        state.chats.retain(|c| c.chat != chat);
        if let Some(mode) = mode {
            state.chats.push(ChatSetting { chat, mode, since: crate::events::now_rfc3339(), until, by });
        }
    })
    .await?;
    sink.emit(NOTIFY_CHANGED, &state).ok();
    Ok(state)
}

/// A settled or deleted task takes its setting with it.
pub async fn forget_chat(session_id: &str, sink: &Sink) {
    if !state().await.chats.iter().any(|c| c.chat == session_id) {
        return;
    }
    if let Ok(state) = update(|s| s.chats.retain(|c| c.chat != session_id)).await {
        sink.emit(NOTIFY_CHANGED, &state).ok();
    }
}

/// The key a bot's setting is held under.
pub fn bot_key(id: &str) -> String {
    format!("bot:{id}")
}

/// The setting that rules `item`'s alerts: its own, else, for one in a bot's
/// tree whose alert opens the bot's chat, the bot's.
async fn mode_for(item: &SessionIndexItem, state: &NotifyState) -> Option<ChatMode> {
    if let Some(own) = state.chats.iter().find(|c| c.chat == item.session_id) {
        return Some(own.mode);
    }
    let chat = crate::bots::bot_chat_of(item).await?;
    let bot = crate::bots::bot_at(&chat.cwd).await?;
    let key = bot_key(&bot.id);
    state.chats.iter().find(|c| c.chat == key).map(|c| c.mode)
}

/// A session's own setting alone, for what only that chat's setting changes.
pub async fn own_mode(session_id: &str) -> Option<ChatMode> {
    let state = state().await;
    if let Some(own) = state.chats.iter().find(|c| c.chat == session_id) {
        return Some(own.mode);
    }
    let item = store::get_session_index_item(session_id).await.ok().flatten()?;
    let bot = crate::bots::chat_bot(&item).await?;
    let key = bot_key(&bot.id);
    state.chats.iter().find(|c| c.chat == key).map(|c| c.mode)
}

/// Raises an alert for `session_id`, unless its switch is off or its chat's
/// setting holds it: the `alert` event for every client, and a push for the
/// phones, carrying `push` where the payload has more to say (a permission's
/// buttons). Spawned: an alert never holds up the read loop that raised it.
pub fn raise(session_id: &str, kind: AlertKind, label: &str, body: Option<String>, push: Option<Value>, app: &Sink) {
    let (session_id, label, app) = (session_id.to_string(), label.to_string(), app.clone());
    tokio::spawn(async move {
        let Some(item) = store::get_session_index_item(&session_id).await.ok().flatten() else { return };
        let state = state().await;
        // Everything on a task opens the task itself, not its bot's chat.
        let own = state.chats.iter().find(|c| c.chat == session_id).map(|c| c.mode);
        let mode = match own {
            Some(mode) => Some(mode),
            None => mode_for(&item, &state).await,
        };
        if !should_alert(kind, mode, &state.toggles) {
            eprintln!("[notify] {kind:?} in {} held by the reader's settings", short(&session_id));
            crate::analytics::alert_held(kind);
            return;
        }
        let open = if own == Some(ChatMode::Everything) { None } else { crate::push::opens(&item).await };
        let alert = Alert { session_id: session_id.clone(), kind, label: label.clone(), body: body.clone(), open };
        app.emit("alert", &alert).ok();
        let mut push = push.unwrap_or_else(|| json!({ "kind": if kind == AlertKind::Ready { "ready" } else { "done" } }));
        push["group"] = json!(kind);
        if push["body"].is_null() {
            push["body"] = json!(body.as_deref().filter(|b| !b.is_empty()).unwrap_or(&label));
        }
        crate::push::deliver(&item, push, own == Some(ChatMode::Everything)).await;
    });
}

fn short(id: &str) -> String {
    id.chars().take(8).collect()
}

/// A session's agent died mid-turn (row 9, "a session crashed"): a failure
/// for the reader, unless a bot above takes its report.
pub fn crashed(session_id: &str, why: &str, app: &Sink) {
    let (session_id, why, app) = (session_id.to_string(), why.to_string(), app.clone());
    tokio::spawn(async move {
        let Some(item) = store::get_session_index_item(&session_id).await.ok().flatten() else { return };
        let bot_chat = crate::bots::chat_bot(&item).await.is_some();
        if !bot_chat && crate::bots::in_bot_tree(&item).await {
            watch_failure(&session_id, &app);
        } else {
            forget_failure(&session_id);
            raise(&session_id, AlertKind::Failures, "Stopped unexpectedly", Some(why), None, &app);
        }
    });
}

/// A message from another session reached `session_id`: a chat set to
/// Everything alerts for each one it receives.
pub fn received(session_id: &str, sender: &str, text: &str, app: &Sink) {
    let (session_id, label, body, app) =
        (session_id.to_string(), format!("Message from {sender}"), crate::push::body_of(text), app.clone());
    tokio::spawn(async move {
        if own_mode(&session_id).await == Some(ChatMode::Everything) {
            raise(&session_id, AlertKind::Messages, &label, body, None, &app);
        }
    });
}

/// How long a bot has to take up its task's failure before the reader hears.
const TAKE_UP: Duration = Duration::from_secs(5 * 60);

/// Failed tasks whose report their bot has not taken yet, by task.
static FAILED: std::sync::Mutex<Option<HashMap<String, Instant>>> = std::sync::Mutex::new(None);

fn failed() -> std::sync::MutexGuard<'static, Option<HashMap<String, Instant>>> {
    FAILED.lock().unwrap_or_else(|e| e.into_inner())
}

/// A turn failed: noted before its report is sent, since the bot can take the
/// report up before anything awaited after the send has run.
pub fn note_failure(task_id: &str) {
    failed().get_or_insert_default().insert(task_id.to_string(), Instant::now());
}

/// The failure noted for `task_id` needs no watching: no bot is above it.
pub fn forget_failure(task_id: &str) {
    failed().get_or_insert_default().remove(task_id);
}

/// A bot's task failed: its bot has five minutes from the failure to take
/// the report up, or the reader hears of it (row 12: the bot's turn failed,
/// or its machine is down). Nothing to watch where the bot already took it;
/// answers whether it watches.
pub fn watch_failure(task_id: &str, app: &Sink) -> bool {
    let Some(at) = failed().get_or_insert_default().get(task_id).copied() else { return false };
    let (task_id, app) = (task_id.to_string(), app.clone());
    tokio::spawn(async move {
        tokio::time::sleep(TAKE_UP.saturating_sub(at.elapsed())).await;
        let still = {
            let mut map = failed();
            let map = map.get_or_insert_default();
            let still = map.get(&task_id) == Some(&at);
            if still {
                map.remove(&task_id);
            }
            still
        };
        if still {
            raise(&task_id, AlertKind::Failures, "Failed, and its bot hasn't picked it up", None, None, &app);
        }
    });
    true
}

/// A bot took a task's report: whatever it does next, it is handling it.
pub fn taken_up(from: Option<&MessageSender>) {
    if let Some(from) = from {
        taken_up_task(&from.session_id);
    }
}

/// A bot took `task_id`'s report, here or, acked, on its own server.
pub fn taken_up_task(task_id: &str) {
    forget_failure(task_id);
}

/// How long a turn may run with nothing happening before it reads as stuck.
pub const STUCK_AFTER: Duration = Duration::from_secs(15 * 60);

/// Drops settings that ran out and tells clients, so a timed mute's mark goes
/// by itself. Run once a minute.
pub async fn run(sink: Sink) {
    let mut tick = tokio::time::interval(Duration::from_secs(60));
    for minute in 1u64.. {
        tick.tick().await;
        if minute % 60 == 0 {
            crate::analytics::flush_quiet();
        }
        let held = read_file().await;
        let now = chrono::Utc::now();
        if held.chats.iter().all(|c| c.live(now)) {
            continue;
        }
        if let Ok(state) = update(|_| {}).await {
            sink.emit(NOTIFY_CHANGED, &state).ok();
        }
    }
}

/// A duration as the CLI takes it: `90m`, `2h`, `1d`.
pub fn parse_duration(text: &str) -> Option<chrono::Duration> {
    let text = text.trim();
    let (n, unit) = text.split_at(text.find(|c: char| !c.is_ascii_digit())?);
    let n: i64 = n.parse().ok().filter(|n| *n > 0)?;
    match unit.trim() {
        "m" | "min" | "mins" | "minute" | "minutes" => chrono::Duration::try_minutes(n),
        "h" | "hr" | "hrs" | "hour" | "hours" => chrono::Duration::try_hours(n),
        "d" | "day" | "days" => chrono::Duration::try_days(n),
        _ => None,
    }
}

/// A mode as the CLI and its line name it.
pub fn mode_name(mode: Option<ChatMode>) -> &'static str {
    match mode {
        Some(ChatMode::Everything) => "everything",
        Some(ChatMode::Muted) => "muted",
        Some(ChatMode::MutedCompletely) => "muted completely",
        None => "default",
    }
}

/// A chat a bot names, resolved: a bot by name or id, else a session.
pub struct Target {
    pub chat: String,
    pub name: String,
}

/// Sets `target`'s setting on the reader's word, as `wain notify set` asks,
/// and leaves a line in the chat where they asked (`caller`), with what it
/// replaced, so Undo can put that back.
pub async fn set_for(
    caller: Option<&str>,
    target: Target,
    mode: Option<ChatMode>,
    until: Option<String>,
    sink: &Sink,
) -> Result<NotifyState, String> {
    let by = match caller {
        Some(id) => match store::get_session_index_item(id).await.ok().flatten() {
            Some(item) => match crate::bots::bot_at(&item.cwd).await {
                Some(bot) => Some(bot.name),
                None => Some(item.title),
            },
            None => None,
        },
        None => None,
    };
    let previous = state().await.chats.into_iter().find(|c| c.chat == target.chat);
    let state = set_chat_notify(target.chat.clone(), mode, until.clone(), by, sink.clone()).await?;
    crate::analytics::chat_notify_set(mode);
    if let Some(caller) = caller {
        let payload = AgentEventPayload::NotifySet {
            chat: target.chat,
            name: target.name,
            mode,
            until,
            previous,
        };
        let harness = store::get_session_index_item(caller).await.ok().flatten().map(|i| i.harness);
        if let Some(harness) = harness {
            if let Err(e) = crate::session::manager().log_event(caller, harness, payload, sink).await {
                eprintln!("[notify line err] {e:#}");
            }
        }
    }
    Ok(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use AlertKind::*;

    fn end(starter: Starter) -> TurnEnd {
        TurnEnd {
            starter,
            bot_chat: false,
            bot_above: false,
            replied: true,
            for_user: false,
            failed: false,
            stopped: false,
        }
    }

    fn bot_chat(starter: Starter, replied: bool) -> TurnEnd {
        TurnEnd { bot_chat: true, replied, ..end(starter) }
    }

    fn task(starter: Starter) -> TurnEnd {
        TurnEnd { bot_above: true, ..end(starter) }
    }

    // Rows 1–5 (questions and approvals) are raised as `Asks` where each
    // card goes up; `should_alert` pins that Muted still lets them through.
    #[test]
    fn row_01_to_05_asks_alert_through_mute_but_not_mute_completely() {
        let on = Toggles::default();
        assert!(should_alert(Asks, None, &on));
        assert!(should_alert(Asks, Some(ChatMode::Muted), &on));
        assert!(!should_alert(Asks, Some(ChatMode::MutedCompletely), &on));
        assert!(!should_alert(Asks, None, &Toggles { asks: false, ..on }));
    }

    #[test]
    fn row_06_a_bot_writing_to_the_reader_is_a_message() {
        assert_eq!(turn_end(&bot_chat(Starter::User, true)), Some(Messages));
        // Relaying a task's report, a routine's, or what Wain noted.
        assert_eq!(turn_end(&bot_chat(Starter::Session, true)), Some(Messages));
        assert_eq!(turn_end(&bot_chat(Starter::Wain, true)), Some(Messages));
        assert_eq!(turn_end(&bot_chat(Starter::Background, true)), Some(Messages));
    }

    #[test]
    fn row_07_a_turn_the_reader_started_ends_as_a_message() {
        assert_eq!(turn_end(&end(Starter::User)), Some(Messages));
        // With no words too: today's Done.
        assert_eq!(turn_end(&TurnEnd { replied: false, ..end(Starter::User) }), Some(Messages));
        // In a bot's task they wrote in themselves.
        assert_eq!(turn_end(&task(Starter::User)), Some(Messages));
    }

    #[test]
    fn row_08_ready_alerts_unless_switched_off_or_muted() {
        let on = Toggles::default();
        assert!(should_alert(Ready, None, &on));
        assert!(!should_alert(Ready, None, &Toggles { ready: false, ..on.clone() }));
        assert!(!should_alert(Ready, Some(ChatMode::Muted), &on));
    }

    #[test]
    fn row_09_a_failed_turn_with_no_bot_above_is_a_failure() {
        let failed = TurnEnd { failed: true, ..end(Starter::Session) };
        assert_eq!(turn_end(&failed), Some(Failures));
        assert_eq!(turn_end(&TurnEnd { failed: true, ..end(Starter::User) }), Some(Failures));
    }

    // Row 10 (a machine offline for five minutes) is judged by the desktop,
    // which is the side that sees the connection drop: `offlineAlerts` in
    // `machineAlerts.test.ts`. Row 11 (stuck) is `StatusTracker::stuck` in
    // session.rs's tests.

    #[test]
    fn row_12_a_bot_failing_is_a_failure() {
        let failed = TurnEnd { failed: true, ..bot_chat(Starter::Session, false) };
        assert_eq!(turn_end(&failed), Some(Failures));
    }

    #[tokio::test]
    async fn a_failure_its_bot_took_before_the_watch_raises_nothing() {
        // The report can reach an idle bot before the turn's end is classified.
        let sink = Sink::new(|_, _| {});
        note_failure("taken-early");
        taken_up_task("taken-early");
        assert!(!watch_failure("taken-early", &sink));
        note_failure("not-taken");
        assert!(watch_failure("not-taken", &sink));
        forget_failure("not-taken");
    }

    #[test]
    fn row_13_a_tasks_report_to_its_parent_is_quiet() {
        // The task's own turn its parent started ends quiet; the parent's turn
        // the report starts is row 14.
        assert_eq!(turn_end(&task(Starter::Bot)), None);
        assert_eq!(turn_end(&task(Starter::Session)), None);
    }

    #[test]
    fn row_14_messages_between_parent_and_child_are_quiet() {
        assert_eq!(turn_end(&end(Starter::Session)), None);
        assert_eq!(turn_end(&end(Starter::Bot)), None);
        // Unless the session marks its reply as for the reader.
        assert_eq!(turn_end(&TurnEnd { for_user: true, ..end(Starter::Session) }), Some(Messages));
    }

    #[test]
    fn row_15_a_bot_answering_another_bot_is_quiet() {
        assert_eq!(turn_end(&bot_chat(Starter::Bot, true)), None);
        assert_eq!(turn_end(&TurnEnd { for_user: true, ..bot_chat(Starter::Bot, true) }), Some(Messages));
    }

    #[test]
    fn row_16_a_routine_run_is_quiet() {
        // A run is a session in the bot's folder that is not its chat: a bot
        // is above it, and Wain's prompt started it.
        assert_eq!(turn_end(&task(Starter::Wain)), None);
        assert_eq!(turn_end(&TurnEnd { replied: false, ..task(Starter::Wain) }), None);
    }

    #[test]
    fn row_17_a_bot_turn_with_nothing_for_the_reader_is_quiet() {
        assert_eq!(turn_end(&bot_chat(Starter::User, false)), None);
        assert_eq!(turn_end(&bot_chat(Starter::Session, false)), None);
    }

    #[test]
    fn row_18_and_19_wains_notes_and_a_bots_actions_are_quiet() {
        // A note to a task (checks failing, a conflict, a review) starts a
        // quiet turn there; the bot's own action rows draw no reply.
        assert_eq!(turn_end(&task(Starter::Wain)), None);
        assert_eq!(turn_end(&end(Starter::Wain)), None);
        assert_eq!(turn_end(&bot_chat(Starter::Wain, false)), None);
    }

    #[test]
    fn row_20_a_bots_tasks_done_is_quiet() {
        assert_eq!(turn_end(&task(Starter::Bot)), None);
    }

    #[test]
    fn row_21_a_background_subagent_reporting_back_is_quiet() {
        assert_eq!(turn_end(&end(Starter::Background)), None);
    }

    #[test]
    fn row_22_a_session_another_started_is_quiet_until_the_reader_writes() {
        assert_eq!(turn_end(&end(Starter::Session)), None);
        assert_eq!(turn_end(&end(Starter::User)), Some(Messages));
    }

    #[test]
    fn row_23_a_bots_task_failing_is_left_to_the_bot() {
        assert_eq!(turn_end(&TurnEnd { failed: true, ..task(Starter::Bot) }), None);
    }

    // Row 24 (Wain stopping a runaway exchange) posts a notice in the sender's
    // chat outside any turn, which raises nothing; the turn it cut short
    // belongs to another bot's message, so it is row 15.

    // Row 25: a bot's first reaction leaves its turn textless (row 17); a
    // changed one is `row_25_only_a_changed_reaction_is_a_message` in
    // bots/react.rs.

    #[test]
    fn row_26_the_readers_own_stop_is_quiet() {
        let stopped = TurnEnd { stopped: true, failed: true, ..end(Starter::User) };
        assert_eq!(turn_end(&stopped), None);
        assert_eq!(with_everything(None, Some(ChatMode::Everything), &stopped), None);
    }

    #[test]
    fn a_turn_holding_the_readers_prompt_is_theirs() {
        let id = "rank-test";
        note_prompt(id, Starter::Bot);
        note_prompt(id, Starter::User);
        note_prompt(id, Starter::Session);
        assert_eq!(take_starter(id), Starter::User);
        assert_eq!(take_starter(id), Starter::Background, "no prompt opened the next");
        // Wain's note rides a bot's turn without making it Wain's.
        note_prompt(id, Starter::Bot);
        note_prompt(id, Starter::Wain);
        assert_eq!(take_starter(id), Starter::Bot);
        // A continue carries the turn it continues, whatever its prompt says.
        pin(id, Starter::Bot);
        note_prompt(id, Starter::User);
        assert_eq!(take_starter(id), Starter::Bot);
    }

    #[test]
    fn everything_alerts_every_turn_that_drew_something() {
        let quiet = end(Starter::Session);
        assert_eq!(with_everything(turn_end(&quiet), Some(ChatMode::Everything), &quiet), Some(Messages));
        let silent_bot = bot_chat(Starter::Session, false);
        assert_eq!(with_everything(turn_end(&silent_bot), Some(ChatMode::Everything), &silent_bot), None);
        // Everything overrides the switch.
        let off = Toggles { messages: false, ..Toggles::default() };
        assert!(should_alert(Messages, Some(ChatMode::Everything), &off));
        assert!(!should_alert(Messages, Some(ChatMode::Muted), &Toggles::default()));
    }

    #[test]
    fn a_resume_carries_the_cut_turns_starter() {
        use crate::events::{AgentEvent, TurnStatus};
        use crate::session::Harness;
        let mint = |seq, payload| AgentEvent::mint("s".into(), Harness::ClaudeCode, seq, None, None, payload);
        let prompt = |seq, kickoff| {
            mint(
                seq,
                serde_json::from_value(json!({
                    "type": "user_message", "text": "x", "issues": [], "images": [], "queued": false,
                    "from": null, "cwd": null, "kickoff": kickoff,
                }))
                .unwrap(),
            )
        };
        let done = |seq| {
            mint(seq, AgentEventPayload::TurnCompleted {
                status: TurnStatus::Error, stop_reason: None, final_text: None, usage: None,
                duration_ms: None, head: None, auth_failed: false,
            })
        };
        // A restart cut the reader's turn: no end after its prompt.
        let cut = [prompt(1, true), done(2), prompt(3, false)];
        assert_eq!(starter_from_log(&cut), Some(Starter::User));
        // The usage limit ended Wain's turn, which a continue carries on.
        let limited = [prompt(1, false), done(2), prompt(3, true), done(4)];
        assert_eq!(starter_from_log(&limited), Some(Starter::Wain));
    }

    #[test]
    fn durations_read_as_the_reader_says_them() {
        assert_eq!(parse_duration("2h"), chrono::Duration::try_hours(2));
        assert_eq!(parse_duration("90m"), chrono::Duration::try_minutes(90));
        assert_eq!(parse_duration("1 day"), chrono::Duration::try_days(1));
        assert_eq!(parse_duration("soon"), None);
        assert_eq!(parse_duration("0h"), None);
    }

    #[test]
    fn a_setting_that_ran_out_is_gone() {
        let now = chrono::Utc::now();
        let past = (now - chrono::Duration::minutes(1)).to_rfc3339();
        let later = (now + chrono::Duration::minutes(1)).to_rfc3339();
        let at = |until: Option<String>| ChatSetting { chat: "c".into(), mode: ChatMode::Muted, since: past.clone(), until, by: None };
        assert!(!at(Some(past.clone())).live(now));
        assert!(at(Some(later)).live(now));
        assert!(at(None).live(now));
    }
}
