//! Secrets an agent asks the user for: `wain secret request` puts a
//! masked card in the chat, and the value the user saves goes to an
//! owner-only file on this machine, never to the transcript, the log, the
//! index or the model. The agent is told the file's path in a hidden prompt
//! and reads it inside its own command, so the harness's sandbox and
//! approvals still apply. That keeps a secret out of chat; it does not hide
//! it from the agent, which can read the file, and the card says so.
//!
//! One-time by default: `once/` files are swept a day after they are written.
//! Save to Vault writes `saved/NAME` instead, which any task here can find
//! through `wain secret request NAME`, handed over in one click or, where the
//! user lets agents use it without asking, at once. Settings → Vault lists
//! them by name. docs/secrets.md holds the rules.
//!
//! An open card is kept in `pending.json` beside them (what was asked, never
//! a value), so it still answers after a restart and every client is told of
//! it on connect.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

use anyhow::{bail, Context, Result};
use wain_proto::{CancelSecret, RequestSecret, Response, SecretAsked, SecretSummary};
use serde::{Deserialize, Serialize};

use crate::events::{AgentEvent, AgentEventPayload, SecretOutcome};
use crate::{session::manager, sink::Sink, store, Fail};

/// How long a one-time secret's file lives.
const ONCE_FOR: Duration = Duration::from_secs(24 * 60 * 60);

/// A value shorter than this is not masked in transcripts: a short password
/// matching ordinary text would blank words out of the conversation.
const MASK_MIN: usize = 6;

const MAX_VALUE: usize = 64 * 1024;

/// Emitted when the saved list changes, so Settings re-reads it.
pub const SECRETS_CHANGED: &str = "secrets_changed";

/// Held over every read-modify-write of `pending.json` and the answer that
/// closes a card, so a double click cannot save twice.
static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// The open cards as logged, for `live_state`. Loaded by [`start`].
static OPEN: Mutex<Vec<AgentEvent>> = Mutex::new(Vec::new());

/// Every value saved here this run or found on disk at start, for [`mask`],
/// with the name it was saved under where one is known, for [`mask_named`].
static MASKS: Mutex<Vec<(String, Option<String>)>> = Mutex::new(Vec::new());

/// Relayed asks this server has delivered, as (machine id, the task's request
/// id), so a collect read before the delivery cannot card one again. Pruned
/// by [`close_vanished`] once the task stops reporting it.
static SENT: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());

/// An env-var-like name: it becomes a file name and the agent's variable.
pub fn valid_name(name: &str) -> bool {
    let mut chars = name.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
        && name.len() <= 64
}

fn check_name(name: &str) -> Result<()> {
    if !valid_name(name) {
        bail!("name the secret like an environment variable, such as GITHUB_TOKEN: letters, digits and _, not \"{name}\"");
    }
    Ok(())
}

/// A link on a card must be http(s): the card opens it in the system browser.
fn check_url(url: Option<&str>) -> Result<()> {
    if url.is_some_and(|u| !u.starts_with("https://") && !u.starts_with("http://")) {
        bail!("--url takes an http or https link");
    }
    Ok(())
}

/// `<home>/secrets/<sub>`, each level `0700`.
async fn dir(sub: Option<&str>) -> Result<PathBuf> {
    let root = store::app_subdir("secrets").await?;
    store::restrict_to_owner(&root).await;
    let Some(sub) = sub else { return Ok(root) };
    let path = root.join(sub);
    tokio::fs::create_dir_all(&path).await?;
    store::restrict_to_owner(&path).await;
    Ok(path)
}

/// Writes `value` to `path` as a `0600` file: a fresh temp beside it, created
/// with that mode rather than chmodded after, then renamed over.
async fn write_private(path: PathBuf, value: String) -> Result<()> {
    tokio::task::spawn_blocking(move || -> Result<()> {
        use std::io::Write;
        let temp = path.with_file_name(format!(".{}.tmp", uuid::Uuid::new_v4()));
        let mut open = std::fs::OpenOptions::new();
        open.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut open, 0o600);
        let mut file = open.open(&temp).with_context(|| format!("could not create {}", temp.display()))?;
        let written = file.write_all(value.as_bytes()).and_then(|()| file.sync_all());
        drop(file);
        if let Err(e) = written.map_err(anyhow::Error::from).and_then(|()| Ok(std::fs::rename(&temp, &path)?)) {
            let _ = std::fs::remove_file(&temp);
            return Err(e.context(format!("could not write {}", path.display())));
        }
        Ok(())
    })
    .await?
}

/// Has [`mask`] blank `value` wherever it shows up, for the rest of this run.
#[cfg(test)]
pub(crate) fn remember(value: &str) {
    remember_named(None, value);
}

/// [`remember`], naming the secret, so an agent's terminal read says which one
/// it hid.
pub(crate) fn remember_as(name: &str, value: &str) {
    remember_named(Some(name), value);
}

fn remember_named(name: Option<&str>, value: &str) {
    if value.len() < MASK_MIN {
        return;
    }
    let mut masks = MASKS.lock().unwrap();
    match masks.iter_mut().find(|(m, _)| m == value) {
        Some((_, known)) => {
            if known.is_none() {
                *known = name.map(String::from);
            }
        }
        None => masks.push((value.to_string(), name.map(String::from))),
    }
}

/// `text` with every known secret value replaced by `[secret NAME]`, or
/// `[secret]` where no name is known: what an agent reads from a terminal
/// (#270), where the name tells it what was there without what it was.
/// `None` where nothing matched.
pub fn mask_named(text: &str) -> Option<String> {
    let masks = MASKS.lock().unwrap();
    let mut out: Option<String> = None;
    for (value, name) in masks.iter() {
        let current = out.as_deref().unwrap_or(text);
        if current.contains(value.as_str()) {
            let label = name.as_deref().map_or("[secret]".to_string(), |n| format!("[secret {n}]"));
            out = Some(current.replace(value.as_str(), &label));
        }
    }
    out
}

/// `text` with every known secret value blanked. Best effort: a value split
/// across deltas, encoded or reformatted gets through, which is why nothing
/// here relies on it.
pub fn mask_text(text: &str) -> Option<String> {
    let masks = MASKS.lock().unwrap();
    let mut out: Option<String> = None;
    for (value, _) in masks.iter() {
        // The JSON-escaped form too, since a log line holds the value that way.
        let escaped = serde_json::to_string(value).ok().map(|s| s[1..s.len() - 1].to_string());
        for needle in std::iter::once(value.as_str()).chain(escaped.as_deref()) {
            let current = out.as_deref().unwrap_or(text);
            if current.contains(needle) {
                out = Some(current.replace(needle, "••••••••"));
            }
        }
    }
    out
}

/// [`mask_text`] over a whole event, cheap when nothing is saved.
pub fn mask(event: &mut AgentEvent) {
    mask_json(&mut event.payload);
}

/// [`mask`] for an event already turned into JSON, as the sink holds it.
pub fn mask_value(value: &mut serde_json::Value) {
    mask_json(value);
}

/// Round-trips `item` through its JSON with every known value blanked. One
/// the masking leaves unreadable is kept as it was.
fn mask_json<T: Serialize + serde::de::DeserializeOwned>(item: &mut T) {
    if MASKS.lock().unwrap().is_empty() {
        return;
    }
    let Ok(json) = serde_json::to_string(item) else { return };
    if let Some(masked) = mask_text(&json) {
        if let Ok(back) = serde_json::from_str(&masked) {
            *item = back;
        }
    }
}

/// Loads the open cards and the values to mask, sweeps expired one-time
/// files, and keeps sweeping hourly.
pub async fn start() {
    if let Ok(open) = read_pending().await {
        *OPEN.lock().unwrap() = open;
    }
    for sub in ["saved", "once"] {
        let Ok(dir) = dir(Some(sub)).await else { continue };
        let Ok(mut entries) = tokio::fs::read_dir(&dir).await else { continue };
        while let Ok(Some(entry)) = entries.next_entry().await {
            if let Ok(value) = tokio::fs::read_to_string(entry.path()).await {
                let file = entry.file_name().to_string_lossy().into_owned();
                // A one-time file is `NAME-<32 hex>`.
                let name = match sub {
                    "once" => file.rsplit_once('-').map_or(file.clone(), |(name, _)| name.to_string()),
                    _ => file,
                };
                remember_as(&name, &value);
            }
        }
    }
    tokio::spawn(async {
        loop {
            sweep().await;
            tokio::time::sleep(Duration::from_secs(60 * 60)).await;
        }
    });
}

/// Deletes one-time files older than [`ONCE_FOR`].
async fn sweep() {
    let Ok(dir) = dir(Some("once")).await else { return };
    let Ok(mut entries) = tokio::fs::read_dir(&dir).await else { return };
    while let Ok(Some(entry)) = entries.next_entry().await {
        let old = entry
            .metadata()
            .await
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| SystemTime::now().duration_since(t).ok())
            .is_some_and(|age| age >= ONCE_FOR);
        if old {
            let _ = tokio::fs::remove_file(entry.path()).await;
        }
    }
}

async fn pending_path() -> Result<PathBuf> {
    Ok(dir(None).await?.join("pending.json"))
}

async fn read_pending() -> Result<Vec<AgentEvent>> {
    match tokio::fs::read(pending_path().await?).await {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes).unwrap_or_default()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(e.into()),
    }
}

async fn write_pending(open: Vec<AgentEvent>) -> Result<()> {
    write_private(pending_path().await?, serde_json::to_string(&open)?).await?;
    *OPEN.lock().unwrap() = open;
    Ok(())
}

/// Saved names agents get without a card, in `always.json`: names alone.
async fn read_always() -> Vec<String> {
    let Ok(path) = dir(None).await.map(|d| d.join("always.json")) else { return Vec::new() };
    tokio::fs::read(path).await.ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

async fn set_always(name: &str, on: bool) -> Result<()> {
    let mut names = read_always().await;
    names.retain(|n| n != name);
    if on {
        names.push(name.to_string());
        names.sort();
    }
    write_private(dir(None).await?.join("always.json"), serde_json::to_string(&names)?).await
}

async fn saved_path(name: &str) -> Result<Option<PathBuf>> {
    let path = dir(Some("saved")).await?.join(name);
    Ok(tokio::fs::try_exists(&path).await.unwrap_or(false).then_some(path))
}

/// The names saved here.
async fn saved_names() -> Vec<String> {
    saved().await.map(|list| list.into_iter().map(|s| s.name).collect()).unwrap_or_default()
}

/// Words that say what kind of secret, never whose: two names sharing only
/// these are not the same secret.
const KIND_WORDS: [&str; 8] = ["TOKEN", "KEY", "API", "SECRET", "PAT", "PASSWORD", "ACCESS", "AUTH"];

/// The saved name nearest `name` by its words, with GH read as GITHUB and so
/// on: they must share a word that is not a kind word, and half their words.
fn closest_name(name: &str, saved: &[String]) -> Option<String> {
    if saved.iter().any(|s| s == name) {
        return Some(name.to_string());
    }
    let words = |n: &str| -> std::collections::BTreeSet<String> {
        n.split('_')
            .filter(|w| !w.is_empty())
            .map(|w| match w.to_ascii_uppercase().as_str() {
                "GH" => "GITHUB".to_string(),
                "GL" => "GITLAB".to_string(),
                "CF" => "CLOUDFLARE".to_string(),
                "PASS" | "PW" | "PWD" => "PASSWORD".to_string(),
                other => other.to_string(),
            })
            .collect()
    };
    let asked = words(name);
    saved
        .iter()
        .filter_map(|s| {
            let theirs = words(s);
            let shared: Vec<&String> = asked.intersection(&theirs).collect();
            if !shared.iter().any(|w| !KIND_WORDS.contains(&w.as_str())) {
                return None;
            }
            let score = shared.len() as f32 / asked.union(&theirs).count() as f32;
            (score >= 0.5).then_some((score, s))
        })
        .max_by(|a, b| a.0.total_cmp(&b.0).then_with(|| b.1.len().cmp(&a.1.len())))
        .map(|(_, s)| s.clone())
}

/// Which saved secret a request for one name was answered with before, by
/// name: `aliases.json`, names alone.
async fn read_aliases() -> std::collections::BTreeMap<String, String> {
    let Ok(path) = dir(None).await.map(|d| d.join("aliases.json")) else { return Default::default() };
    tokio::fs::read(path).await.ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

async fn set_alias(name: &str, to: Option<&str>) -> Result<()> {
    let mut aliases = read_aliases().await;
    match to {
        Some(to) if to != name => aliases.insert(name.to_string(), to.to_string()),
        _ => aliases.remove(name),
    };
    write_private(dir(None).await?.join("aliases.json"), serde_json::to_string(&aliases)?).await
}

/// The saved secret a request for `name` answers with: itself where saved,
/// else the one picked for it before, while that is still saved.
async fn resolve(name: &str, saved: &[String]) -> Option<String> {
    if saved.iter().any(|s| s == name) {
        return Some(name.to_string());
    }
    read_aliases().await.remove(name).filter(|to| saved.contains(to))
}

/// Drops a settled or deleted session's open cards: nobody waits on them.
pub async fn forget(session_id: &str) {
    let _held = LOCK.lock().await;
    let Ok(mut open) = read_pending().await else { return };
    let before = open.len();
    open.retain(|e| e.session_id != session_id);
    if open.len() != before {
        if let Err(e) = write_pending(open).await {
            eprintln!("[secrets] could not drop {session_id}'s cards: {e:#}");
        }
    }
}

/// The open cards, as `live_state` sends them. A task's ask of its bot on
/// another machine is not one: that machine draws its card.
pub fn open_cards() -> Vec<AgentEvent> {
    OPEN.lock().unwrap().iter().filter(|e| !asks_bot(e)).cloned().collect()
}

fn asks_bot(event: &AgentEvent) -> bool {
    matches!(event.payload, AgentEventPayload::SecretRequested { bot: true, .. })
}

/// The sessions behind an open card.
pub fn asking() -> impl Iterator<Item = String> {
    open_cards().into_iter().map(|e| e.session_id)
}

/// A card closed by Wain or the agent rather than answered: nothing kept.
fn closed(request_id: &str, name: &str, outcome: SecretOutcome, task: Option<crate::events::SecretTask>) -> AgentEventPayload {
    AgentEventPayload::SecretAnswered {
        request_id: request_id.to_string(),
        name: name.to_string(),
        outcome,
        kept: false,
        always: false,
        auto: false,
        task,
        from: None,
    }
}

/// Closes `chat`'s open cards for `name` as replaced, so a retry never leaves
/// two. Answers whether there was one.
async fn close_replaced(open: &mut Vec<AgentEvent>, chat: &store::SessionIndexItem, name: &str, app: &Sink) -> Result<bool> {
    let mut replaced = false;
    for old in open.iter().filter(|e| e.session_id == chat.session_id) {
        let Some((request_id, old_name)) = card_of(old) else { continue };
        if old_name != name {
            continue;
        }
        let payload = closed(request_id, name, SecretOutcome::Replaced, None);
        manager().log_event(&chat.session_id, chat.harness, payload, app).await?;
        replaced = true;
    }
    open.retain(|e| !(e.session_id == chat.session_id && card_of(e).is_some_and(|(_, n)| n == name)));
    Ok(replaced)
}

/// A pasted value as it is kept: trimmed, and neither empty nor huge.
fn tidy_value(value: &str) -> Result<String> {
    let value = value.trim();
    if value.is_empty() {
        bail!("paste the value first");
    }
    if value.len() > MAX_VALUE {
        bail!("that is longer than a secret should be");
    }
    Ok(value.to_string())
}

/// [`tidy_value`] for one field of a card, named in the error where the card
/// asked for several, so the reader knows which to fix.
fn field_value(value: &str, name: &str, several: bool) -> Result<String> {
    tidy_value(value).map_err(|e| if several { anyhow::anyhow!("{name}: {e}") } else { e })
}

fn card_of(event: &AgentEvent) -> Option<(&str, &str)> {
    match &event.payload {
        AgentEventPayload::SecretRequested { request_id, name, .. } => Some((request_id, name)),
        _ => None,
    }
}

/// The most names one card asks for: past this it is a form, not a card.
const MAX_NAMES: usize = 12;

/// `wain secret request`: posts the card in the calling chat and answers at
/// once. An open card for the same name there is closed as replaced, so a
/// retry never leaves two. Several names share one card, each still its own
/// ask: a name agents may use without asking goes back at once, the rest wait.
pub async fn request(ask: RequestSecret, app: &Sink) -> Result<Response> {
    let mut names: Vec<String> = Vec::new();
    for name in std::iter::once(&ask.name).chain(&ask.more) {
        let name = name.trim().to_string();
        check_name(&name)?;
        if !names.contains(&name) {
            names.push(name);
        }
    }
    if names.len() > MAX_NAMES {
        bail!("ask for at most {MAX_NAMES} secrets in one card");
    }
    let reason = ask.reason.trim().to_string();
    if reason.is_empty() {
        bail!("say why with --reason: the user reads it before pasting anything");
    }
    let tidy = |s: Option<String>| s.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let url = tidy(ask.url);
    check_url(url.as_deref())?;
    let chat = store::get_session_index_item(&ask.session_id)
        .await?
        .with_context(|| format!("no session {}", ask.session_id))?;
    let group = (names.len() > 1).then(|| uuid::Uuid::new_v4().to_string());
    let card = Card { label: tidy(ask.label), reason, url, group };
    // Only where the bot's server has said it collects asks: an older one
    // would never draw the card, and the agent would wait on nothing.
    if let Some(root) = bot_root(&chat).await {
        if crate::remote_reports::collects_secrets(&root).await {
            return Ok(asked(ask_bot(chat, names, card, app).await?, true));
        }
    }

    let _held = LOCK.lock().await;
    let saved = saved_names().await;
    let always = read_always().await;
    let mut open = read_pending().await?;
    let mut out = Vec::new();
    let posted = async {
        for name in names {
            let resolved = resolve(&name, &saved).await;
            let auto = match &resolved {
                Some(r) if always.contains(r) => saved_path(r).await?,
                _ => None,
            };
            if let Some(path) = auto {
                // Used without asking: no card, and the path goes back in the tool's own answer.
                let payload = AgentEventPayload::SecretAnswered {
                    request_id: uuid::Uuid::new_v4().to_string(),
                    from: resolved.clone().filter(|r| *r != name),
                    name: name.clone(),
                    outcome: SecretOutcome::Used,
                    kept: true,
                    always: true,
                    auto: true,
                    task: None,
                };
                manager().log_event(&chat.session_id, chat.harness, payload, app).await?;
                out.push((String::new(), SecretAsked { name, replaced: false, path: Some(path.display().to_string()) }));
                continue;
            }
            let replaced = close_replaced(&mut open, &chat, &name, app).await?;
            let request_id = uuid::Uuid::new_v4().to_string();
            let payload = AgentEventPayload::SecretRequested {
                request_id: request_id.clone(),
                name: name.clone(),
                label: card.label.clone(),
                reason: card.reason.clone(),
                url: card.url.clone(),
                saved: saved.contains(&name),
                closest: resolved.or_else(|| closest_name(&name, &saved)),
                saved_names: saved.clone(),
                bot: false,
                task: None,
                group: card.group.clone(),
            };
            open.push(manager().log_event(&chat.session_id, chat.harness, payload, app).await?);
            out.push((request_id, SecretAsked { name, replaced, path: None }));
        }
        anyhow::Ok(())
    }
    .await;
    // Whatever was logged is open, even where a later name failed.
    write_pending(open).await?;
    posted?;
    Ok(asked(out, false))
}

/// What a card says besides its names, the same on each of them.
struct Card {
    label: Option<String>,
    reason: String,
    url: Option<String>,
    group: Option<String>,
}

/// The CLI's answer: one name the way it always was, several as a list.
fn asked(mut out: Vec<(String, SecretAsked)>, bot: bool) -> Response {
    if out.len() == 1 {
        let (request_id, SecretAsked { name, replaced, path }) = out.remove(0);
        return Response::SecretRequested { request_id, name, replaced, path, bot };
    }
    Response::SecretsRequested { secrets: out.into_iter().map(|(_, a)| a).collect(), bot }
}

/// Groups already alerted for, newest last: the names of one card log an ask
/// each, and the reader is told of the card once.
static ALERTED: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// Whether an ask in `group` is the first of its card to raise an alert.
pub fn first_of_group(group: &str) -> bool {
    let mut seen = ALERTED.lock().unwrap();
    if seen.iter().any(|g| g == group) {
        return false;
    }
    if seen.len() >= 64 {
        seen.remove(0);
    }
    seen.push(group.to_string());
    true
}

/// `wain secret cancel`: the agent takes back its own open card for `name`,
/// and is sent no answer. A task's ask of its bot is one too: the bot's
/// server closes its card once the ask drops out of the next collect.
pub async fn cancel(cancel: CancelSecret, app: &Sink) -> Result<Response> {
    let name = cancel.name.trim().to_string();
    check_name(&name)?;
    let chat = store::get_session_index_item(&cancel.session_id)
        .await?
        .with_context(|| format!("no session {}", cancel.session_id))?;
    let _held = LOCK.lock().await;
    let mut open = read_pending().await?;
    let Some(at) = open.iter().position(|e| own_card(e, &chat.session_id, &name)) else {
        return Ok(Response::SecretCancelled { name, withdrawn: false });
    };
    let request_id = card_of(&open[at]).map(|(id, _)| id.to_string()).unwrap_or_default();
    let payload = closed(&request_id, &name, SecretOutcome::Withdrawn, None);
    manager().log_event(&chat.session_id, chat.harness, payload, app).await?;
    open.remove(at);
    write_pending(open).await?;
    Ok(Response::SecretCancelled { name, withdrawn: true })
}

/// `session_id`'s own open card for `name`. Never one relayed into a bot's
/// chat from a task: that card is the task's to take back.
fn own_card(event: &AgentEvent, session_id: &str, name: &str) -> bool {
    event.session_id == session_id
        && matches!(&event.payload, AgentEventPayload::SecretRequested { name: n, task: None, .. } if n == name)
}

/// What the agent is told once the user saved it. Hidden, like an issue
/// hand-off.
fn saved_prompt(name: &str, path: &Path, kept: bool, always: bool) -> String {
    let path = path.display();
    let life = match (kept, always) {
        (true, true) => format!(
            "It is saved on this machine as {name} and agents may use it without asking: a later `wain secret request {name}` answers with its path at once, no card."
        ),
        (true, false) => format!("It is saved on this machine as {name}: a later `wain secret request {name}` lets the user hand it over in one click."),
        _ => "It is one-time: the file is deleted after 24 hours.".to_string(),
    };
    format!(
        "The user gave you {name} through Wain's secret card. Its value is in the file {path}, readable only by this user. {life} \
         Use it inside the command that needs it: redirect the file into a command that reads it on stdin (<command> < {path}), pass it to a flag that takes a file, \
         or set it for that one command, like {name}=\"$(cat {path})\" <command>. A login command that stores the credential wants stdin: a variable set beside it can stop it storing anything. \
         Never print, echo or log the value, never copy it into another file, a commit or a message, and never ask the user for it in chat. \
         Carry on with what you needed it for."
    )
}

fn declined_prompt(name: &str) -> String {
    format!(
        "The user declined the secret card for {name}. Don't ask for it in chat. Carry on without it, or say what you can't do without it and stop."
    )
}

/// One field of a card as the reader answered it: `value` pasted (kept under
/// its name with `keep`), the saved `from` used with `use_saved`, or neither
/// to decline.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretReply {
    pub request_id: String,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub keep: bool,
    #[serde(default)]
    pub use_saved: bool,
    #[serde(default)]
    pub always: bool,
    #[serde(default)]
    pub from: Option<String>,
}

/// The reader answered a secret card: `value` saved (kept under its name with
/// `keep`), or `None` to decline. The agent is told in a hidden prompt, then
/// the card is closed in the log. The value goes to the file alone.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn answer_secret_request(
    session_id: String,
    request_id: String,
    value: Option<String>,
    keep: bool,
    use_saved: Option<bool>,
    always: Option<bool>,
    from: Option<String>,
    sink: Sink,
) -> Result<(), Fail> {
    let reply = SecretReply {
        request_id,
        value,
        keep,
        use_saved: use_saved.unwrap_or(false),
        always: always.unwrap_or(false),
        from,
    };
    answer_secret_requests(session_id, vec![reply], sink).await
}

/// The reader answered a card asking for several names with one Share or one
/// Decline: each value to its own file, and the agent told of them all in one
/// hidden prompt.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn answer_secret_requests(session_id: String, answers: Vec<SecretReply>, sink: Sink) -> Result<(), Fail> {
    if answers.is_empty() {
        return Err(anyhow::anyhow!("nothing to answer").into());
    }
    for reply in &answers {
        if let Some(from) = &reply.from {
            check_name(from)?;
        }
    }
    let _held = LOCK.lock().await;
    let mut open = read_pending().await?;
    let mut cards = Vec::new();
    for reply in answers {
        let Some(AgentEventPayload::SecretRequested { name, task, .. }) = open
            .iter()
            .find(|e| e.session_id == session_id && card_of(e).is_some_and(|(id, _)| id == reply.request_id))
            .map(|e| &e.payload)
        else {
            return Err(anyhow::anyhow!("this card is already closed").into());
        };
        cards.push(Answered { name: name.clone(), task: task.clone(), reply });
    }
    let mut closed = Vec::new();
    let answered = answer_cards(&session_id, cards, &mut closed, &sink).await;
    if !closed.is_empty() {
        open.retain(|e| !(e.session_id == session_id && card_of(e).is_some_and(|(id, _)| closed.iter().any(|c| c == id))));
        write_pending(open).await?;
    }
    answered
}

/// A field's answer beside what its card asked.
struct Answered {
    name: String,
    task: Option<crate::events::SecretTask>,
    reply: SecretReply,
}

/// Answers `cards`, putting each request id it closed in `closed`: those
/// relayed from a task go back to it, one call per task, the rest go here.
async fn answer_cards(session_id: &str, cards: Vec<Answered>, closed: &mut Vec<String>, sink: &Sink) -> Result<(), Fail> {
    #[cfg(any(feature = "serve", feature = "desktop"))]
    let cards = {
        let (mut relayed, here): (Vec<Answered>, Vec<Answered>) = cards.into_iter().partition(|c| c.task.is_some());
        while let Some(task) = relayed.first().and_then(|c| c.task.clone()) {
            let (same, rest): (Vec<Answered>, Vec<Answered>) = relayed
                .into_iter()
                .partition(|c| c.task.as_ref().is_some_and(|t| t.machine_id == task.machine_id && t.session_id == task.session_id));
            relayed = rest;
            let ids: Vec<String> = same.iter().map(|c| c.reply.request_id.clone()).collect();
            answer_relayed(session_id, same, sink).await?;
            closed.extend(ids);
        }
        here
    };
    if cards.is_empty() {
        return Ok(());
    }
    let ids: Vec<String> = cards.iter().map(|c| c.reply.request_id.clone()).collect();
    let item = store::get_session_index_item(session_id).await?.context("no such session")?;
    if crate::bots::current_chat(item.clone()).await.archived {
        closed.extend(ids);
        return Err(anyhow::anyhow!("this chat is settled, so nobody is waiting on it").into());
    }
    answer_here(&item, cards, sink).await?;
    closed.extend(ids);
    Ok(())
}

/// What one field handed over, before and after its file is written.
struct Handed {
    request_id: String,
    name: String,
    outcome: SecretOutcome,
    /// The saved secret used, which Auto belongs to: `name` unless another.
    used: String,
    path: Option<PathBuf>,
    /// A pasted value not yet written to `path`.
    value: Option<String>,
    kept: bool,
    always: bool,
}

impl Handed {
    fn declined(request_id: String, name: String) -> Self {
        Handed {
            request_id,
            used: name.clone(),
            name,
            outcome: SecretOutcome::Declined,
            path: None,
            value: None,
            kept: false,
            always: false,
        }
    }
}

/// Writes each pasted value in `handed` to its file, answering the one-time
/// files written, which a failed send deletes again.
async fn write_handed(handed: &mut [Handed]) -> Result<Vec<PathBuf>> {
    let mut once = Vec::new();
    for h in handed {
        let (Some(path), Some(value)) = (&h.path, h.value.take()) else { continue };
        write_private(path.clone(), value.clone()).await?;
        remember_as(&h.name, &value);
        if !h.kept {
            once.push(path.clone());
        }
    }
    Ok(once)
}

/// A card answered on this machine for a chat here.
async fn answer_here(item: &store::SessionIndexItem, cards: Vec<Answered>, sink: &Sink) -> Result<()> {
    let several = cards.len() > 1;
    // Every field checked before any is written, so one wrong leaves the card as it was.
    let mut handed = Vec::new();
    for Answered { name, reply, .. } in cards {
        // Using it without asking only makes sense for a secret that stays.
        let keep = reply.keep || reply.always;
        let mut h = Handed::declined(reply.request_id, name);
        if reply.use_saved {
            let from = reply.from.unwrap_or_else(|| h.name.clone());
            let path = saved_path(&from).await?.with_context(|| format!("{from} is no longer saved here; paste it instead"))?;
            (h.outcome, h.path, h.used, h.kept) = (SecretOutcome::Used, Some(path), from, true);
        } else if let Some(value) = reply.value {
            let value = field_value(&value, &h.name, several)?;
            let path = if keep {
                dir(Some("saved")).await?.join(&h.name)
            } else {
                dir(Some("once")).await?.join(format!("{}-{}", h.name, uuid::Uuid::new_v4().simple()))
            };
            (h.outcome, h.path, h.value, h.kept) = (SecretOutcome::Saved, Some(path), Some(value), keep);
        }
        h.always = reply.always && h.kept;
        handed.push(h);
    }
    let once = write_handed(&mut handed).await?;
    let prompt = match handed.as_slice() {
        [h] => match &h.path {
            Some(path) => saved_prompt(&h.name, path, h.kept, h.always),
            None => declined_prompt(&h.name),
        },
        _ => several_prompt(&handed, false),
    };
    // Told before the card closes, so a send that fails leaves it open to retry.
    if let Err(e) = crate::orchestration::send_review(item.session_id.clone(), prompt, sink.clone()).await {
        for path in once {
            let _ = tokio::fs::remove_file(path).await;
        }
        return Err(e);
    }
    for h in &handed {
        if h.outcome == SecretOutcome::Used {
            set_alias(&h.name, Some(&h.used)).await?;
        }
        if h.always {
            set_always(&h.used, true).await?;
        }
    }
    let kept = handed.iter().any(|h| h.kept);
    for h in handed {
        let payload = AgentEventPayload::SecretAnswered {
            request_id: h.request_id,
            from: (h.used != h.name).then_some(h.used),
            name: h.name,
            outcome: h.outcome,
            kept: h.kept,
            always: h.always,
            auto: false,
            task: None,
        };
        manager().log_event(&item.session_id, item.harness, payload, sink).await?;
    }
    if kept {
        sink.emit(SECRETS_CHANGED, ()).ok();
    }
    Ok(())
}

/// "A", "A and B", "A, B and C".
fn and_list(names: &[&str]) -> String {
    match names.split_last() {
        Some((last, rest)) if !rest.is_empty() => format!("{} and {last}", rest.join(", ")),
        _ => names.concat(),
    }
}

/// What the agent is told of a card that asked for several names, answered
/// whole: each file, and which were declined. `bot` for a task given them
/// from its bot's machine, where every file is one-time.
fn several_prompt(handed: &[Handed], bot: bool) -> String {
    let given: Vec<(&Handed, &PathBuf)> = handed.iter().filter_map(|h| Some((h, h.path.as_ref()?))).collect();
    let declined: Vec<&str> = handed.iter().filter(|h| h.path.is_none()).map(|h| h.name.as_str()).collect();
    if given.is_empty() {
        return format!(
            "The user declined the secret card for {}. Don't ask for them in chat. Carry on without them, or say what you can't do without them and stop.",
            and_list(&declined)
        );
    }
    let whence = if bot { "from your bot's machine" } else { "through Wain's secret card" };
    let names: Vec<&str> = given.iter().map(|(h, _)| h.name.as_str()).collect();
    let mut out = format!("The user gave you {} {whence}. Each value is in its own file here, readable only by this user:\n", and_list(&names));
    for (h, path) in &given {
        let name = &h.name;
        let life = if bot || !h.kept {
            "one-time: deleted after 24 hours".to_string()
        } else if h.always {
            format!("saved on this machine, and agents may use it without asking: a later `wain secret request {name}` answers with its path at once")
        } else {
            format!("saved on this machine: a later `wain secret request {name}` lets the user hand it over in one click")
        };
        out += &format!("- {name}: {} ({life})\n", path.display());
    }
    if !declined.is_empty() {
        let it = if declined.len() == 1 { "it" } else { "them" };
        out += &format!("They declined {}: don't ask for {it} in chat.\n", and_list(&declined));
    }
    if bot {
        out += "Ask with `wain secret request` again when you need them after that: your bot's machine keeps the saved ones.\n";
    }
    let example: Vec<String> = given.iter().map(|(h, path)| format!("{}=\"$(cat {})\"", h.name, path.display())).collect();
    out += &format!(
        "Use each inside the command that needs it: redirect a file into a command that reads it on stdin (<command> < <file>), pass it to a flag that takes a file, \
         or set them for that one command, like {} <command>. A login command that stores the credential wants stdin: a variable set beside it can stop it storing anything. \
         Never print, echo or log a value, never copy one into another file, a commit or a message, and never ask the user for them in chat. \
         Carry on with what you needed them for.",
        example.join(" ")
    );
    out
}

/// The saved secrets here, by name, never a value.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn list_secrets() -> Result<Vec<SecretSummary>, Fail> {
    Ok(saved().await?)
}

async fn saved() -> Result<Vec<SecretSummary>> {
    let dir = dir(Some("saved")).await?;
    let always = read_always().await;
    let mut entries = tokio::fs::read_dir(&dir).await?;
    let mut out = Vec::new();
    while let Some(entry) = entries.next_entry().await? {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !valid_name(&name) {
            continue;
        }
        let modified = entry
            .metadata()
            .await
            .and_then(|m| m.modified())
            .map(|t| chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339())
            .unwrap_or_default();
        let always = always.contains(&name);
        out.push(SecretSummary { name, modified, always });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

/// Settings' add and replace.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn save_secret(name: String, value: String, sink: Sink) -> Result<(), Fail> {
    let name = name.trim().to_string();
    check_name(&name)?;
    let value = tidy_value(&value)?;
    write_private(dir(Some("saved")).await?.join(&name), value.clone()).await?;
    remember_as(&name, &value);
    sink.emit(SECRETS_CHANGED, ()).ok();
    Ok(())
}

/// Settings' "Let agents use it without asking" switch on a saved secret.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn set_secret_always(name: String, on: bool, sink: Sink) -> Result<(), Fail> {
    check_name(&name)?;
    if on && saved_path(&name).await?.is_none() {
        return Err(anyhow::anyhow!("{name} is not saved here").into());
    }
    set_always(&name, on).await?;
    sink.emit(SECRETS_CHANGED, ()).ok();
    Ok(())
}

/// Settings' Delete: the saved file, its Auto mark and any alias naming it.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn delete_secret(name: String, sink: Sink) -> Result<(), Fail> {
    check_name(&name)?;
    set_always(&name, false).await?;
    let mut aliases = read_aliases().await;
    let before = aliases.len();
    aliases.retain(|_, to| *to != name);
    if aliases.len() != before {
        let json = serde_json::to_string(&aliases).map_err(anyhow::Error::from)?;
        write_private(dir(None).await?.join("aliases.json"), json).await?;
    }
    match tokio::fs::remove_file(dir(Some("saved")).await?.join(&name)).await {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(anyhow::Error::from(e).into()),
    }
    sink.emit(SECRETS_CHANGED, ()).ok();
    Ok(())
}

/// `wain secret path NAME`: answers only for a name agents may use without asking,
/// since a saved secret is otherwise the user's to hand over each time.
pub async fn path_of(name: &str) -> Result<Response> {
    check_name(name)?;
    let Some(path) = saved_path(name).await? else {
        bail!("no secret saved here as {name}. Ask the user for it with `wain secret request {name} --reason \"…\"`, never in chat.");
    };
    if !read_always().await.iter().any(|n| n == name) {
        bail!(
            "{name} is saved here, but the user hands it over each time. Ask with `wain secret request {name} --reason \"…\"`: they give it in one click."
        );
    }
    Ok(Response::SecretPath { name: name.to_string(), path: path.display().to_string() })
}

/// `wain secret ls`.
pub async fn list() -> Result<Response> {
    Ok(Response::Secrets { secrets: saved().await? })
}


/// The bot chat's session on another machine this task reports to, through
/// itself or a task above it here: whose machine keeps the secrets it uses.
pub(crate) async fn bot_root(item: &crate::store::SessionIndexItem) -> Option<String> {
    let mut at = item.clone();
    for _ in 0..16 {
        if crate::remote_reports::owed(&at.session_id).await {
            return Some(at.session_id);
        }
        let parent = at.parent_session_id.clone()?;
        at = store::get_session_index_item(&parent).await.ok().flatten()?;
    }
    None
}

/// A bot's task on another machine asking: no card here. The asks wait in
/// `pending.json` for the bot's server, which collects them with the task's
/// reports, draws the card in the bot's chat and sends the answers back.
async fn ask_bot(chat: store::SessionIndexItem, names: Vec<String>, card: Card, app: &Sink) -> Result<Vec<(String, SecretAsked)>> {
    let _held = LOCK.lock().await;
    let mut open = read_pending().await?;
    let mut out = Vec::new();
    let posted = async {
        for name in names {
            let replaced = close_replaced(&mut open, &chat, &name, app).await?;
            let request_id = uuid::Uuid::new_v4().to_string();
            let payload = AgentEventPayload::SecretRequested {
                request_id: request_id.clone(),
                name: name.clone(),
                label: card.label.clone(),
                reason: card.reason.clone(),
                url: card.url.clone(),
                saved: false,
                saved_names: Vec::new(),
                closest: None,
                bot: true,
                task: None,
                group: card.group.clone(),
            };
            open.push(manager().log_event(&chat.session_id, chat.harness, payload, app).await?);
            out.push((request_id, SecretAsked { name, replaced, path: None }));
        }
        anyhow::Ok(())
    }
    .await;
    write_pending(open).await?;
    posted?;
    Ok(out)
}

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
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// The names asked together share it, and share a card in the bot's chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
}

/// The open asks under `children`, for `parent_reports`.
pub async fn asks_for(children: &[String]) -> Vec<BotAsk> {
    let mut out = Vec::new();
    let cards: Vec<AgentEvent> = OPEN.lock().unwrap().clone();
    for event in cards.into_iter().filter(asks_bot) {
        let AgentEventPayload::SecretRequested { request_id, name, label, reason, url, group, .. } = event.payload else { continue };
        let Ok(Some(item)) = store::get_session_index_item(&event.session_id).await else { continue };
        let Some(child) = bot_root(&item).await.filter(|c| children.contains(c)) else { continue };
        out.push(BotAsk { request_id, session_id: event.session_id, child, title: item.title, name, label, reason, url, group });
    }
    out
}

/// One relayed field's answer as it crosses to the task's machine.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Delivery {
    pub request_id: String,
    #[serde(default)]
    pub value: Option<String>,
}

/// The bot's server answering a task's ask here: `value` becomes a one-time
/// file on this machine and the task is told its path, or with `None` that
/// the user declined. Answers false, changing nothing, for an ask no longer
/// open here: replaced, or its task settled.
pub async fn deliver(session_id: String, request_id: String, value: Option<String>, sink: Sink) -> Result<bool, Fail> {
    Ok(!deliver_many(session_id, vec![Delivery { request_id, value }], sink).await?.is_empty())
}

/// [`deliver`] for a card that asked for several: one prompt tells the task of
/// them all. Answers the request ids it took; one no longer open is left out.
pub async fn deliver_many(session_id: String, deliveries: Vec<Delivery>, sink: Sink) -> Result<Vec<String>, Fail> {
    let _held = LOCK.lock().await;
    let mut open = read_pending().await?;
    let mut handed = Vec::new();
    for Delivery { request_id, value } in deliveries {
        let Some(name) = open
            .iter()
            .filter(|e| e.session_id == session_id && asks_bot(e))
            .filter_map(card_of)
            .find_map(|(id, name)| (id == request_id).then(|| name.to_string()))
        else {
            continue;
        };
        let mut h = Handed::declined(request_id, name);
        if let Some(value) = value {
            let value = tidy_value(&value)?;
            let path = dir(Some("once")).await?.join(format!("{}-{}", h.name, uuid::Uuid::new_v4().simple()));
            (h.outcome, h.path, h.value) = (SecretOutcome::Saved, Some(path), Some(value));
        }
        handed.push(h);
    }
    if handed.is_empty() {
        return Ok(Vec::new());
    }
    let item = store::get_session_index_item(&session_id).await?.context("no such session")?;
    let written = write_handed(&mut handed).await?;
    let prompt = match handed.as_slice() {
        [h] => match &h.path {
            Some(path) => bot_prompt(&h.name, path),
            None => declined_prompt(&h.name),
        },
        _ => several_prompt(&handed, true),
    };
    if let Err(e) = crate::orchestration::send_review(session_id.clone(), prompt, sink.clone()).await {
        for path in written {
            let _ = tokio::fs::remove_file(path).await;
        }
        return Err(e.into());
    }
    let ids: Vec<String> = handed.iter().map(|h| h.request_id.clone()).collect();
    for h in handed {
        let payload = AgentEventPayload::SecretAnswered {
            request_id: h.request_id,
            name: h.name,
            outcome: h.outcome,
            kept: false,
            always: false,
            auto: false,
            task: None,
            from: None,
        };
        manager().log_event(&session_id, item.harness, payload, &sink).await?;
    }
    open.retain(|e| !(e.session_id == session_id && card_of(e).is_some_and(|(id, _)| ids.contains(&id.to_string()))));
    write_pending(open).await?;
    Ok(ids)
}

/// What a bot's task is told of a secret sent from its bot's machine.
fn bot_prompt(name: &str, path: &Path) -> String {
    let path = path.display();
    format!(
        "The user gave you {name} from your bot's machine. Its value is in the file {path} here, readable only by this user, and deleted after 24 hours. \
         Ask with `wain secret request {name}` again when you need it after that: your bot's machine keeps the saved ones. \
         Use it inside the command that needs it: redirect the file into a command that reads it on stdin (<command> < {path}), pass it to a flag that takes a file, \
         or set it for that one command, like {name}=\"$(cat {path})\" <command>. A login command that stores the credential wants stdin: a variable set beside it can stop it storing anything. \
         Never print, echo or log the value, never copy it into another file, a commit or a message, and never ask the user for it in chat. \
         Carry on with what you needed it for."
    )
}

/// The bot's server, given a task's ask collected from `saved`: an
/// name agents may use without asking is sent at once; anything else draws a card in
/// `chat`, the bot chat the task reports to. An ask already carded is left.
#[cfg(any(feature = "serve", feature = "desktop"))]
pub async fn relay(saved: &crate::machines::Saved, ask: BotAsk, chat: &str, app: &Sink) {
    if let Err(e) = relay_one(saved, ask, chat, app).await {
        eprintln!("[secrets] relay from {}: {e:#}", saved.name);
    }
}

#[cfg(any(feature = "serve", feature = "desktop"))]
async fn relay_one(saved: &crate::machines::Saved, ask: BotAsk, chat: &str, app: &Sink) -> Result<()> {
    let _held = LOCK.lock().await;
    let mut open = read_pending().await?;
    let carded = |e: &AgentEvent| {
        matches!(&e.payload, AgentEventPayload::SecretRequested { task: Some(t), .. }
            if t.request_id == ask.request_id && t.machine_id == saved.id)
    };
    let delivered = SENT.lock().unwrap().iter().any(|(m, r)| *m == saved.id && *r == ask.request_id);
    if delivered || open.iter().any(carded) || decline_held(&saved.id, &ask.request_id).await {
        return Ok(());
    }
    let task = crate::events::SecretTask {
        session_id: ask.session_id.clone(),
        title: ask.title.clone(),
        machine: saved.name.clone(),
        machine_id: saved.id.clone(),
        request_id: ask.request_id.clone(),
    };
    // The task's server is the other side's word: a name becomes a path under
    // the vault and the link is opened, so both are held to what `request`
    // takes. Declined back, or the ask comes round again on every collect.
    if let Err(e) = check_name(&ask.name).and_then(|()| check_url(ask.url.as_deref())) {
        let _ = send_to_task(&task, None).await;
        return Err(e.context(format!("refused an ask from {}", saved.name)));
    }
    let chat_item = store::get_session_index_item(chat).await?.with_context(|| format!("no session {chat}"))?;
    let names = saved_names().await;
    let resolved = resolve(&ask.name, &names).await;
    let auto = match &resolved {
        Some(r) if read_always().await.contains(r) => saved_path(r).await?,
        _ => None,
    };
    if let Some(path) = &auto {
        let value = tokio::fs::read_to_string(path).await?;
        // A delivery that fails here would leave the task waiting on a card
        // nobody sees, so the reader gets the card and its error instead.
        match send_to_task(&task, Some(value)).await {
            Err(e) => eprintln!("[secrets] auto-use to {} failed, drawing the card: {e}", saved.name),
            // The task stopped waiting meanwhile: nothing went, and nothing to card.
            Ok(false) => return Ok(()),
            Ok(true) => {
                let payload = AgentEventPayload::SecretAnswered {
                    request_id: uuid::Uuid::new_v4().to_string(),
                    from: resolved.clone().filter(|r| *r != ask.name),
                    name: ask.name,
                    outcome: SecretOutcome::Used,
                    kept: true,
                    always: true,
                    auto: true,
                    task: Some(task),
                };
                manager().log_event(&chat_item.session_id, chat_item.harness, payload, app).await?;
                return Ok(());
            }
        }
    }
    let payload = AgentEventPayload::SecretRequested {
        request_id: uuid::Uuid::new_v4().to_string(),
        saved: names.contains(&ask.name),
        closest: resolved.or_else(|| closest_name(&ask.name, &names)),
        name: ask.name,
        label: ask.label,
        reason: ask.reason,
        url: ask.url,
        saved_names: names,
        bot: false,
        task: Some(task),
        group: ask.group,
    };
    let event = manager().log_event(&chat_item.session_id, chat_item.harness, payload, app).await?;
    open.push(event);
    write_pending(open).await?;
    Ok(())
}

/// Sends a relayed card's answer to the task's machine, encrypted in transit.
/// Answers whether the task still held the ask and took it.
#[cfg(any(feature = "serve", feature = "desktop"))]
async fn send_to_task(task: &crate::events::SecretTask, value: Option<String>) -> Result<bool, String> {
    let deliveries = vec![Delivery { request_id: task.request_id.clone(), value }];
    send_many_to_task(task, deliveries, false).await.map(|took| !took.is_empty()).map_err(Undelivered::said)
}

/// Why a relayed answer did not reach its task.
#[cfg(any(feature = "serve", feature = "desktop"))]
#[derive(Debug)]
enum Undelivered {
    /// The task's machine is no longer listed here, so nothing is left to tell.
    Gone(String),
    Unreached(String),
}

#[cfg(any(feature = "serve", feature = "desktop"))]
impl Undelivered {
    fn said(self) -> String {
        match self {
            Undelivered::Gone(e) | Undelivered::Unreached(e) => e,
        }
    }
}

/// Where a relayed answer stands once its send returned: the card closes
/// either way, its decline `Held` here for a machine that did not answer.
#[cfg(any(feature = "serve", feature = "desktop"))]
#[derive(Debug, PartialEq)]
enum Sent {
    Delivered(Vec<String>),
    Held,
}

/// A card wholly declined always closes: a machine down holds the decline,
/// one no longer listed has no task left to tell. A value that did not get
/// there keeps the card open, with the reason.
#[cfg(any(feature = "serve", feature = "desktop"))]
fn after_send(declined: bool, outcome: Result<Vec<String>, Undelivered>) -> Result<Sent, String> {
    match outcome {
        Ok(took) => Ok(Sent::Delivered(took)),
        Err(Undelivered::Gone(_)) if declined => Ok(Sent::Delivered(Vec::new())),
        Err(Undelivered::Unreached(e)) if declined => {
            eprintln!("[secrets] decline held: {e}");
            Ok(Sent::Held)
        }
        Err(e) => Err(e.said()),
    }
}

/// Several of one task's asks answered at once go as one
/// `secret_deliver_many`, so the task hears of them in one prompt. One alone
/// goes as `secret_deliver`, which every task's server knows. Answers the
/// request ids the task still held and took. With `wake`, a stopped Boat or
/// Cloud task machine is woken and asked again.
#[cfg(any(feature = "serve", feature = "desktop"))]
async fn send_many_to_task(task: &crate::events::SecretTask, deliveries: Vec<Delivery>, wake: bool) -> Result<Vec<String>, Undelivered> {
    let machines = crate::machines::load().await;
    let saved = machines
        .iter()
        .find(|m| m.id == task.machine_id)
        .ok_or_else(|| Undelivered::Gone(format!("{} is no longer one of this machine's machines", task.machine)))?;
    send_to_machine(saved, &task.session_id, deliveries, wake).await.map_err(Undelivered::Unreached)
}

#[cfg(any(feature = "serve", feature = "desktop"))]
async fn send_to_machine(saved: &crate::machines::Saved, session_id: &str, mut deliveries: Vec<Delivery>, wake: bool) -> Result<Vec<String>, String> {
    let (command, args) = match deliveries.len() {
        1 => {
            let Delivery { request_id, value } = deliveries.remove(0);
            ("secret_deliver", serde_json::json!({ "sessionId": session_id, "requestId": request_id, "value": value }))
        }
        _ => ("secret_deliver_many", serde_json::json!({ "sessionId": session_id, "answers": deliveries })),
    };
    send_once(saved, command, args, wake).await
}

/// Wakes a stopped task machine where this build can: the app's connection
/// wake on desktop, the sandbox/cloud resume on a headless server.
#[cfg(any(feature = "serve", feature = "desktop"))]
async fn wake_machine(saved: &crate::machines::Saved) -> bool {
    #[cfg(feature = "desktop")]
    {
        crate::servers::resume_boat(saved.id.clone()).await.is_ok()
    }
    #[cfg(not(feature = "desktop"))]
    {
        if saved.boat.is_some() {
            // No connection wake headless: ask the app that is open, if any.
            matches!(crate::serve::host_call("resume_boat", serde_json::json!({ "id": saved.id })).await, Some(Ok(_)))
        } else if let Some(sandbox) = saved.cloud.as_deref().or(saved.cloud_machine.as_deref()) {
            crate::cloud_tasks::wake(sandbox.to_string()).await.is_ok()
        } else {
            false
        }
    }
}

/// One `secret_deliver[_many]` call, retried once after waking its machine
/// where `wake` says to. Answers the request ids the task still held.
#[cfg(any(feature = "serve", feature = "desktop"))]
async fn send_once(saved: &crate::machines::Saved, command: &str, args: serde_json::Value, wake: bool) -> Result<Vec<String>, String> {
    let asked = args.get("requestId").and_then(|v| v.as_str()).unwrap_or_default().to_string();
    let answer = match crate::machines::call_private(saved, command, args.clone()).await {
        Err(_) if wake && wake_machine(saved).await =>
            crate::machines::call_private(saved, command, args).await?,
        answer => answer?,
    };
    let took: Vec<String> = if command == "secret_deliver" {
        let id = asked;
        (answer.as_bool() == Some(true)).then_some(id).into_iter().collect()
    } else {
        serde_json::from_value(answer).unwrap_or_default()
    };
    SENT.lock().unwrap().extend(took.iter().map(|r| (saved.id.clone(), r.clone())));
    Ok(took)
}

/// A decline the reader gave a task's card while the task's machine could not
/// be reached: the card closed at once, and the bot's server sends this when
/// it next hears from that machine. Ids alone, never a value.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeldDecline {
    pub machine_id: String,
    pub session_id: String,
    pub request_ids: Vec<String>,
}

/// Held over every read-modify-write of `held.json`.
static HELD: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn held_path() -> Result<PathBuf> {
    Ok(dir(None).await?.join("held.json"))
}

async fn read_held() -> Vec<HeldDecline> {
    let Ok(path) = held_path().await else { return Vec::new() };
    tokio::fs::read(path).await.ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

async fn write_held(held: &[HeldDecline]) -> Result<()> {
    write_private(held_path().await?, serde_json::to_string(held)?).await
}

async fn hold_decline(task: &crate::events::SecretTask, request_ids: Vec<String>) -> Result<()> {
    let _held = HELD.lock().await;
    let mut held = read_held().await;
    held.push(HeldDecline { machine_id: task.machine_id.clone(), session_id: task.session_id.clone(), request_ids });
    write_held(&held).await
}

/// Whether the task's ask `request_id` on `machine_id` was declined here and
/// waits to be sent: its card is closed, so a collect must not draw it again.
async fn decline_held(machine_id: &str, request_id: &str) -> bool {
    held_has(&read_held().await, machine_id, request_id)
}

fn held_has(held: &[HeldDecline], machine_id: &str, request_id: &str) -> bool {
    held.iter().any(|h| h.machine_id == machine_id && h.request_ids.iter().any(|id| id == request_id))
}

/// Sends `saved`'s held declines, once it has answered this round's collect.
/// One it still refuses then is a task that can no longer take it, and is
/// dropped: a task gone answers Ok. Answers the request ids no longer held,
/// whose asks this round's collect may still list and must not card again.
#[cfg(any(feature = "serve", feature = "desktop"))]
pub async fn flush_held(saved: &crate::machines::Saved) -> Vec<String> {
    let mine: Vec<HeldDecline> = read_held().await.into_iter().filter(|h| h.machine_id == saved.id).collect();
    let mut done = Vec::new();
    for h in mine {
        let deliveries = h.request_ids.iter().map(|id| Delivery { request_id: id.clone(), value: None }).collect();
        if let Err(e) = send_to_machine(saved, &h.session_id, deliveries, false).await {
            eprintln!("[secrets] {} refused a held decline, dropped: {e}", saved.name);
        }
        done.push(h);
    }
    if done.is_empty() {
        return Vec::new();
    }
    let _held = HELD.lock().await;
    let held: Vec<HeldDecline> = read_held().await.into_iter().filter(|h| !done.contains(h)).collect();
    if let Err(e) = write_held(&held).await {
        eprintln!("[secrets] could not drop sent declines for {}: {e:#}", saved.name);
    }
    done.into_iter().flat_map(|h| h.request_ids).collect()
}

/// Drops the declines held for a machine in none of `machines`: no bot's task
/// here runs there any more, so nobody is left to tell.
pub async fn forget_held(machines: &std::collections::HashSet<String>) {
    let _held = HELD.lock().await;
    let held = read_held().await;
    let kept = keep_held_on(held.clone(), machines);
    if kept.len() != held.len() {
        if let Err(e) = write_held(&kept).await {
            eprintln!("[secrets] could not drop held declines: {e:#}");
        }
    }
}

fn keep_held_on(held: Vec<HeldDecline>, machines: &std::collections::HashSet<String>) -> Vec<HeldDecline> {
    held.into_iter().filter(|h| machines.contains(&h.machine_id)).collect()
}

/// After a collect from `saved`: closes this server's cards for that machine's
/// asks it no longer reports, replaced or taken back there, or with their task
/// settled, so none is left whose answer would go nowhere.
#[cfg(any(feature = "serve", feature = "desktop"))]
pub async fn close_vanished(saved: &crate::machines::Saved, asks: &[BotAsk], deferred: &[&str], app: &Sink) {
    let reported = |id: &str| asks.iter().any(|a| a.request_id == id);
    if deferred.is_empty() {
        SENT.lock().unwrap().retain(|(m, r)| *m != saved.id || reported(r));
    }
    let _held = LOCK.lock().await;
    let Ok(mut open) = read_pending().await else { return };
    let before = open.len();
    let mut kept = Vec::with_capacity(open.len());
    for event in open.drain(..) {
        let vanished = match &event.payload {
            AgentEventPayload::SecretRequested { task: Some(t), .. } => t.machine_id == saved.id && !deferred.contains(&t.session_id.as_str()) && !reported(&t.request_id),
            _ => false,
        };
        if vanished && close_silently(&event, app).await {
            continue;
        }
        kept.push(event);
    }
    if kept.len() != before {
        if let Err(e) = write_pending(kept).await {
            eprintln!("[secrets] could not drop vanished cards from {}: {e:#}", saved.name);
        }
    }
}

/// Logs a relayed card closed with no row: its ask is gone on the task's side.
#[cfg(any(feature = "serve", feature = "desktop"))]
async fn close_silently(card: &AgentEvent, app: &Sink) -> bool {
    let AgentEventPayload::SecretRequested { request_id, name, task, .. } = &card.payload else { return false };
    let Ok(Some(item)) = store::get_session_index_item(&card.session_id).await else { return true };
    let payload = closed(request_id, name, SecretOutcome::Replaced, task.clone());
    match manager().log_event(&card.session_id, item.harness, payload, app).await {
        Ok(_) => true,
        Err(e) => {
            eprintln!("[secrets] could not close a vanished card: {e:#}");
            false
        }
    }
}

/// The reader answered `cards`, all relayed into this chat from one task on
/// another machine: values are kept here where asked (this is the bot's
/// machine, its vault), and sent to the task's machine as one-time files.
#[cfg(any(feature = "serve", feature = "desktop"))]
async fn answer_relayed(chat: &str, cards: Vec<Answered>, sink: &Sink) -> Result<(), Fail> {
    let several = cards.len() > 1;
    let mut sent = Vec::new();
    for Answered { name, task, reply } in cards {
        let Some(task) = task else { continue };
        let used = reply.from.clone().unwrap_or_else(|| name.clone());
        let (value, outcome) = if reply.use_saved {
            let path = saved_path(&used).await?.with_context(|| format!("{used} is no longer saved here; paste it instead"))?;
            (Some(tokio::fs::read_to_string(path).await.map_err(anyhow::Error::from)?), SecretOutcome::Used)
        } else if let Some(value) = &reply.value {
            (Some(field_value(value, &name, several)?), SecretOutcome::Saved)
        } else {
            (None, SecretOutcome::Declined)
        };
        sent.push((name, task, reply, used, value, outcome));
    }
    let Some(first) = sent.first().map(|s| s.1.clone()) else { return Ok(()) };
    // Each ask under the task's own id for it, which its server finds it by.
    let deliveries = sent.iter().map(|(_, task, _, _, value, _)| Delivery { request_id: task.request_id.clone(), value: value.clone() }).collect();
    // Sent before anything is kept or logged, so a value that cannot get
    // there leaves the card open to retry; a stopped machine is woken for
    // one. A decline never wakes a machine and never waits on one: the card
    // closes now and the decline is held here until the machine answers.
    // One whose task stopped waiting took nothing: for a value the card
    // stays to say so, and the next collect closes it; for a decline every
    // field closes without a row below.
    let declined = sent.iter().all(|s| s.4.is_none());
    let outcome = send_many_to_task(&first, deliveries, !declined).await;
    let took = match after_send(declined, outcome).map_err(anyhow::Error::msg)? {
        Sent::Delivered(took) => took,
        Sent::Held => {
            hold_decline(&first, sent.iter().map(|s| s.1.request_id.clone()).collect()).await?;
            Vec::new()
        }
    };
    if took.is_empty() && !declined {
        return Err(anyhow::anyhow!("{} is no longer waiting on this, so nothing was sent", first.title).into());
    }
    let item = store::get_session_index_item(chat).await?.context("no such session")?;
    let mut any_kept = false;
    for (name, task, reply, used, value, outcome) in sent {
        // A field its task let go meanwhile went nowhere: closed without a row.
        if !took.contains(&task.request_id) {
            let payload = closed(&reply.request_id, &name, SecretOutcome::Replaced, Some(task));
            manager().log_event(chat, item.harness, payload, sink).await?;
            continue;
        }
        if outcome == SecretOutcome::Used {
            set_alias(&name, Some(&used)).await?;
        }
        let kept = match (&value, outcome) {
            (Some(v), SecretOutcome::Saved) => {
                remember_as(&name, v);
                let keep = reply.keep || reply.always;
                if keep {
                    write_private(dir(Some("saved")).await?.join(&name), v.clone()).await?;
                }
                keep
            }
            (_, SecretOutcome::Used) => true,
            _ => false,
        };
        any_kept |= kept;
        let always = reply.always && kept;
        let used = if outcome == SecretOutcome::Used { used } else { name.clone() };
        if always {
            set_always(&used, true).await?;
        }
        let payload = AgentEventPayload::SecretAnswered {
            request_id: reply.request_id,
            from: (used != name).then_some(used),
            name,
            outcome,
            kept,
            always,
            auto: false,
            task: Some(task),
        };
        manager().log_event(chat, item.harness, payload, sink).await?;
    }
    if any_kept {
        sink.emit(SECRETS_CHANGED, ()).ok();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[cfg(any(feature = "serve", feature = "desktop"))]
    fn a_secret_crosses_machines_only_encrypted() {
        use crate::machines::private_url;
        for ok in ["wss://box.example/x", "ws://127.0.0.1:7391", "ws://localhost:9", "ws://[::1]:9"] {
            assert!(private_url(ok), "{ok}");
        }
        for bad in ["ws://203.0.113.7:7317", "ws://box.lan", "http://127.0.0.1", "ws://127.0.0.1.evil.com:1"] {
            assert!(!private_url(bad), "{bad}");
        }
    }

    /// An agent asks for a secret in chat unless the way to ask is always in
    /// front of it, so every harness, the skill and the bot prompt carry it.
    #[test]
    fn every_prompt_and_the_skill_say_how_to_ask_for_a_secret() {
        for prompt in [
            include_str!("harness/claude_code/system_prompt.md"),
            include_str!("harness/codex/developer_instructions.md"),
            include_str!("harness/fx/system_prompt.md"),
            include_str!("harness/grok/system_prompt.md"),
            include_str!("harness/pi/system_prompt.md"),
            include_str!("harness/opencode/system_prompt.md"),
            include_str!("../../../cli/skill/SKILL.md"),
        ] {
            assert!(
                prompt.lines().any(|line| line.contains("wain secret request ") && line.contains(" --reason ")),
                "a secret request needs a name and a reason"
            );
            assert!(prompt.contains("wain secret cancel NAME"), "an agent leaves a card it no longer needs unless told how to take it back");
            assert!(
                prompt.contains("never invent one")
                    || prompt.contains("Never ask for secrets in chat, type a password, invent a value"),
                "the agent must be told never to invent a secret"
            );
        }
        assert!(include_str!("bots/bot_prompt.md").contains("wain secret request"));
    }

    fn card(session_id: &str, name: &str, bot: bool, task: Option<crate::events::SecretTask>) -> AgentEvent {
        AgentEvent {
            id: uuid::Uuid::new_v4().to_string(),
            session_id: session_id.into(),
            harness: crate::harness::Harness::ClaudeCode,
            seq: 1,
            ts: String::new(),
            turn_id: None,
            subagent: None,
            payload: AgentEventPayload::SecretRequested {
                request_id: "r1".into(),
                name: name.into(),
                label: None,
                reason: "why".into(),
                url: None,
                saved: false,
                saved_names: Vec::new(),
                closest: None,
                bot,
                task,
                group: None,
            },
        }
    }

    #[test]
    fn a_session_takes_back_only_its_own_card() {
        let mine = card("a", "GH_TOKEN", false, None);
        assert!(own_card(&mine, "a", "GH_TOKEN"));
        assert!(!own_card(&mine, "b", "GH_TOKEN"), "another session's card");
        assert!(!own_card(&mine, "a", "NPM_TOKEN"), "another name");
        assert!(own_card(&card("a", "GH_TOKEN", true, None), "a", "GH_TOKEN"), "a task's ask of its bot");
        let task = crate::events::SecretTask {
            session_id: "task".into(),
            title: "Task".into(),
            machine: "vps".into(),
            machine_id: "m1".into(),
            request_id: "t1".into(),
        };
        let relayed = card("a", "GH_TOKEN", false, Some(task));
        assert!(!own_card(&relayed, "a", "GH_TOKEN"), "a task's card in the bot's chat is the task's");
    }

    #[test]
    fn the_closest_saved_name_shares_a_real_word() {
        let saved = ["GITHUB_TOKEN".to_string(), "NPM_TOKEN".to_string(), "OPENAI_API_KEY".to_string()];
        assert_eq!(closest_name("GITHUB_TOKEN", &saved).as_deref(), Some("GITHUB_TOKEN"));
        assert_eq!(closest_name("GH_TOKEN", &saved).as_deref(), Some("GITHUB_TOKEN"));
        assert_eq!(closest_name("OPENAI_KEY", &saved).as_deref(), Some("OPENAI_API_KEY"));
        assert_eq!(closest_name("CARGO_TOKEN", &saved), None, "TOKEN alone is no match");
        assert_eq!(closest_name("STRIPE_KEY", &[]), None);
    }

    #[test]
    fn a_name_reads_like_an_env_var() {
        for ok in ["GITHUB_TOKEN", "_x", "a1", "CLOUDFLARE_API_TOKEN"] {
            assert!(valid_name(ok), "{ok}");
        }
        for bad in ["", "1ABC", "has space", "../etc", "a/b", "a.b", "toolong".repeat(10).as_str()] {
            assert!(!valid_name(bad), "{bad}");
        }
    }

    #[test]
    fn a_card_link_is_http_or_https() {
        for ok in [None, Some("https://github.com/settings/tokens"), Some("http://localhost:3000")] {
            assert!(check_url(ok).is_ok(), "{ok:?}");
        }
        for bad in ["javascript:alert(1)", "file:///etc/passwd", "ssh://host", "github.com"] {
            assert!(check_url(Some(bad)).is_err(), "{bad}");
        }
    }

    #[test]
    fn masking_blanks_the_value_and_its_escaped_form() {
        remember("s3cr3t-\"quoted\"-value");
        remember("short");
        let raw = "token is s3cr3t-\"quoted\"-value here";
        assert_eq!(mask_text(raw).as_deref(), Some("token is •••••••• here"));
        let json = serde_json::to_string(raw).unwrap();
        assert!(!mask_text(&json).unwrap().contains("s3cr3t"));
        assert_eq!(mask_text("a short word"), None);
    }

    #[test]
    fn named_masking_says_which_secret() {
        remember_as("GH_TOKEN", "gho-terminal-value-1");
        remember("unnamed-terminal-value");
        let raw = "x gho-terminal-value-1 y unnamed-terminal-value";
        assert_eq!(mask_named(raw).as_deref(), Some("x [secret GH_TOKEN] y [secret]"));
        assert_eq!(mask_named("nothing here"), None);
    }

    #[test]
    fn the_prompts_name_the_path_and_never_ask_in_chat() {
        let once = saved_prompt("GH_TOKEN", Path::new("/h/.wain/secrets/once/GH_TOKEN-1"), false, false);
        assert!(once.contains("GH_TOKEN=\"$(cat /h/.wain/secrets/once/GH_TOKEN-1)\""));
        assert!(once.contains("< /h/.wain/secrets/once/GH_TOKEN-1"));
        assert!(once.contains("24 hours"));
        let kept = saved_prompt("GH_TOKEN", Path::new("/p"), true, false);
        assert!(kept.contains("one click"));
        assert!(saved_prompt("GH_TOKEN", Path::new("/p"), true, true).contains("without asking"));
        assert!(declined_prompt("GH_TOKEN").contains("Don't ask for it in chat"));
    }

    fn handed(name: &str, path: Option<&str>, kept: bool, always: bool) -> Handed {
        let mut h = Handed::declined("r".into(), name.into());
        h.path = path.map(PathBuf::from);
        (h.kept, h.always) = (kept, always);
        h
    }

    #[test]
    fn several_answered_in_one_prompt_name_every_file() {
        let given = [
            handed("R2_ACCOUNT_ID", Some("/s/once/R2_ACCOUNT_ID-1"), false, false),
            handed("R2_ACCESS_KEY_ID", Some("/s/saved/R2_ACCESS_KEY_ID"), true, false),
            handed("R2_SECRET_ACCESS_KEY", Some("/s/saved/R2_SECRET_ACCESS_KEY"), true, true),
        ];
        let prompt = several_prompt(&given, false);
        assert!(prompt.starts_with("The user gave you R2_ACCOUNT_ID, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY through Wain's secret card"));
        assert!(prompt.contains("- R2_ACCOUNT_ID: /s/once/R2_ACCOUNT_ID-1 (one-time"));
        assert!(prompt.contains("- R2_ACCESS_KEY_ID: /s/saved/R2_ACCESS_KEY_ID (saved on this machine:"));
        assert!(prompt.contains("R2_SECRET_ACCESS_KEY (saved on this machine, and agents may use it without asking"));
        assert!(prompt.contains("R2_ACCOUNT_ID=\"$(cat /s/once/R2_ACCOUNT_ID-1)\" R2_ACCESS_KEY_ID=\"$(cat /s/saved/R2_ACCESS_KEY_ID)\""));
        assert!(!prompt.contains("declined"));

        let bot = several_prompt(&given, true);
        assert!(bot.contains("from your bot's machine"));
        assert_eq!(bot.matches("one-time: deleted after 24 hours").count(), 3, "a task's copies are all one-time");

        let declined = [handed("A", None, false, false), handed("B", None, false, false)];
        assert!(several_prompt(&declined, false).starts_with("The user declined the secret card for A and B. Don't ask for them in chat."));
        let mixed = [handed("A", Some("/a"), false, false), handed("B", None, false, false)];
        assert!(several_prompt(&mixed, false).contains("They declined B: don't ask for it in chat."));
    }

    #[test]
    fn a_wrong_field_is_named_only_among_several() {
        assert_eq!(field_value("  v  ", "A", true).unwrap(), "v");
        assert_eq!(field_value(" ", "R2_BUCKET", true).unwrap_err().to_string(), "R2_BUCKET: paste the value first");
        assert_eq!(field_value(" ", "R2_BUCKET", false).unwrap_err().to_string(), "paste the value first");
    }

    #[test]
    fn a_card_of_several_alerts_once() {
        let group = uuid::Uuid::new_v4().to_string();
        assert!(first_of_group(&group));
        assert!(!first_of_group(&group), "the card's second name");
        assert!(first_of_group(&uuid::Uuid::new_v4().to_string()), "another card");
    }

    #[test]
    fn a_reply_reads_the_wire_shape() {
        let declined: SecretReply = serde_json::from_str(r#"{"requestId":"a"}"#).unwrap();
        assert!(declined.value.is_none() && !declined.use_saved && !declined.keep);
        let saved: SecretReply = serde_json::from_str(r#"{"requestId":"b","useSaved":true,"always":true,"from":"GH"}"#).unwrap();
        assert!(saved.use_saved && saved.always && saved.from.as_deref() == Some("GH"));
    }

    #[test]
    #[cfg(any(feature = "serve", feature = "desktop"))]
    fn a_decline_closes_its_card_whatever_the_machine() {
        let down = || Err(Undelivered::Unreached("vps: connection refused".into()));
        let gone = || Err(Undelivered::Gone("vps is no longer one of this machine's machines".into()));
        assert_eq!(after_send(true, Ok(vec!["a".into()])), Ok(Sent::Delivered(vec!["a".into()])));
        assert_eq!(after_send(true, down()), Ok(Sent::Held), "held for the machine's return");
        assert_eq!(after_send(true, gone()), Ok(Sent::Delivered(Vec::new())), "no task left to tell");
        assert_eq!(after_send(false, Ok(vec!["a".into()])), Ok(Sent::Delivered(vec!["a".into()])));
        assert_eq!(after_send(false, down()), Err("vps: connection refused".into()), "a value keeps its card open");
        assert!(after_send(false, gone()).is_err());
    }

    #[test]
    fn a_held_decline_is_known_by_machine_and_ask() {
        let held = vec![
            HeldDecline { machine_id: "m1".into(), session_id: "t1".into(), request_ids: vec!["a".into(), "b".into()] },
            HeldDecline { machine_id: "m2".into(), session_id: "t2".into(), request_ids: vec!["c".into()] },
        ];
        assert!(held_has(&held, "m1", "b"));
        assert!(!held_has(&held, "m2", "b"), "the same id from another machine is another ask");
        let tracked = std::collections::HashSet::from(["m2".to_string()]);
        assert_eq!(keep_held_on(held, &tracked).iter().map(|h| h.machine_id.as_str()).collect::<Vec<_>>(), ["m2"]);
    }

    #[tokio::test]
    async fn a_private_file_is_owner_only() {
        let dir = std::env::temp_dir().join(format!("wain-secret-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("X");
        write_private(path.clone(), "v1".into()).await.unwrap();
        write_private(path.clone(), "v2".into()).await.unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "v2");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1, "no temp left behind");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
