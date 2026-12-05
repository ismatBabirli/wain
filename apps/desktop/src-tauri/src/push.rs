//! Phone alerts (#1299): a turn done, a permission or a question asked, a
//! pull request ready to merge, sent through the push relay on wainhq.com,
//! which alone holds the APNs key.
//!
//! A phone registers over the serve wire with a handle the relay sealed its
//! APNs token into, and a tag: its own id for this server, echoed back so a
//! tap opens the right chat. The handles live in `<home>/push.json`.


use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::events::{AgentEventPayload, PermissionOptionKind};
use crate::store;

#[derive(Clone, Serialize, Deserialize)]
struct Phone {
    handle: String,
    tag: String,
    /// The kinds this phone turned off. Kept as what is off, so a kind added
    /// later reaches a phone that never heard of it.
    #[serde(default)]
    off: Vec<String>,
    /// The relay's id for the phone behind the handle, learned off its answers:
    /// one phone registered under several tags or handles is still one phone,
    /// and gets one alert.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device: Option<String>,
}

/// Every read-modify-write of the file goes through this, so a register racing a 410's removal loses nothing.
static FILE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn path() -> Result<std::path::PathBuf, String> {
    Ok(store::get_home_app_dir().await.map_err(|e| format!("{e:#}"))?.join("push.json"))
}

async fn read() -> Vec<Phone> {
    let Ok(path) = path().await else { return vec![] };
    tokio::fs::read(path).await.ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

async fn update(change: impl FnOnce(&mut Vec<Phone>)) -> Result<(), String> {
    let _held = FILE.lock().await;
    let mut phones = read().await;
    change(&mut phones);
    let bytes = serde_json::to_vec_pretty(&phones).map_err(|e| e.to_string())?;
    let path = path().await?;
    store::write_private_atomic(&path, &bytes).map_err(|e| format!("could not write {}: {e}", path.display()))
}

/// A phone asks for this server's alerts, bar the kinds in `off`. A tag
/// already held takes the new handle, since a phone that re-registered with
/// APNs has a new token. `off` is absent from a phone built before it.
pub async fn push_register(handle: String, tag: String, off: Option<Vec<String>>) -> Result<(), String> {
    if !handle.starts_with("dph_") || handle.len() > 512 || tag.is_empty() || tag.len() > 64 {
        return Err("not a push handle".into());
    }
    let new = !read().await.iter().any(|p| p.handle == handle && p.device.is_some());
    update(|phones| register(phones, handle, tag, off.unwrap_or_default())).await?;
    // A handle not named yet may be a phone already here under an older one:
    // tidied now, off the reply, so registering again never adds an alert.
    if new {
        tokio::spawn(tidy());
    }
    Ok(())
}

/// [`push_register`]'s change to the list. The same handle is the same phone,
/// so what the relay said of it carries over to its new entry.
fn register(phones: &mut Vec<Phone>, handle: String, tag: String, off: Vec<String>) {
    let device = phones.iter().find(|p| p.handle == handle).and_then(|p| p.device.clone());
    phones.retain(|p| p.tag != tag && p.handle != handle);
    phones.push(Phone { handle, tag, off, device });
}

/// Asks the relay which phone each handle not yet named is, then keeps one
/// entry per phone. Asked once per handle, since a name, once learned, is kept.
async fn tidy() {
    let (mut learned, mut gone) = (Vec::new(), Vec::new());
    for phone in read().await.into_iter().filter(|p| p.device.is_none()) {
        match identify(&phone.handle).await {
            Some(Ok(device)) => learned.push((phone.handle, device)),
            Some(Err(())) => gone.push(phone.handle),
            None => {}
        }
    }
    if learned.is_empty() && gone.is_empty() {
        return;
    }
    let _ = update(|phones| {
        settle(phones, &learned, &gone);
        keep_newest(phones);
    })
    .await;
}

/// One entry per phone the relay has named: the newest, whose tag is the one
/// the phone gave last.
fn keep_newest(phones: &mut Vec<Phone>) {
    let mut seen = std::collections::HashSet::new();
    let mut keep: Vec<bool> = phones.iter().rev().map(|p| p.device.as_ref().is_none_or(|d| seen.insert(d.clone()))).collect();
    keep.reverse();
    let mut keep = keep.into_iter();
    phones.retain(|_| keep.next().unwrap_or(true));
}

/// Records what the relay named each handle's phone, and drops the handles
/// that go: gone, or a phone already reached through a newer one.
fn settle(phones: &mut Vec<Phone>, learned: &[(String, String)], dropped: &[String]) {
    for (handle, device) in learned {
        if let Some(p) = phones.iter_mut().find(|p| &p.handle == handle) {
            p.device = Some(device.clone());
        }
    }
    phones.retain(|p| !dropped.contains(&p.handle));
}

/// A phone that turned alerts off, or a handle the relay says is gone.
pub async fn push_unregister(handle: String) -> Result<(), String> {
    update(|phones| phones.retain(|p| p.handle != handle)).await
}

/// The Mac's server leaves an alert to the desktop while someone used it in
/// the last two minutes. A headless server has nobody at it, so it always pushes.
fn at_the_computer() -> bool {
    #[cfg(feature = "desktop")]
    return crate::apps::idle_seconds().is_some_and(|s| s < 120.0);
    #[allow(unreachable_code)]
    false
}

/// How long a client's word that it shows a chat holds unless said again. A
/// client renews well inside it while its reader is there, so one that hangs
/// or drops off the network with its socket still open holds nothing for long.
const VIEWING_LEASE: std::time::Duration = std::time::Duration::from_secs(60);

/// The most chats one client may name, so a client cannot grow this without bound.
const VIEWING_MAX: usize = 16;

type Viewing = std::collections::BTreeMap<u64, (Vec<String>, std::time::Instant)>;

/// The chats each connected client says its reader is looking at, by
/// connection. Only the client can say: this machine's own input tells
/// nothing of a reader at a desktop on another one (#60).
static VIEWING: std::sync::Mutex<Viewing> = std::sync::Mutex::new(Viewing::new());

fn viewing() -> std::sync::MutexGuard<'static, Viewing> {
    VIEWING.lock().unwrap_or_else(|e| e.into_inner())
}

/// `connection`'s reader is looking at `sessions`, replacing what it said
/// before; an empty list is looking at nothing.
pub fn set_viewing(connection: u64, sessions: Vec<String>) {
    let sessions: Vec<String> = sessions.into_iter().take(VIEWING_MAX).collect();
    let mut list = viewing();
    let before = list.remove(&connection);
    // Logged on a change alone, not on every renewal: what this says is what
    // tells a held alert from a lost report afterwards.
    if before.as_ref().map_or(&[][..], |(s, _)| &s[..]) != &sessions[..] {
        eprintln!("[push] connection {connection} shows {}", short_ids(&sessions));
    }
    if !sessions.is_empty() {
        list.insert(connection, (sessions, std::time::Instant::now()));
    }
}

/// Session ids cut to their first eight characters, enough to match in a log.
fn short_ids(ids: &[String]) -> String {
    match ids {
        [] => "nothing".into(),
        _ => ids.iter().map(|s| s.chars().take(8).collect::<String>()).collect::<Vec<_>>().join(", "),
    }
}

/// When each connection's reader last said they were at their computer.
static PRESENT: std::sync::Mutex<std::collections::BTreeMap<u64, std::time::Instant>> =
    std::sync::Mutex::new(std::collections::BTreeMap::new());

fn present() -> std::sync::MutexGuard<'static, std::collections::BTreeMap<u64, std::time::Instant>> {
    PRESENT.lock().unwrap_or_else(|e| e.into_inner())
}

/// `connection`'s reader used their computer in the last two minutes, in any
/// app: while that holds they see alerts there, and no phone needs one for any
/// chat. Held for [`VIEWING_LEASE`] unless said again; `false` lets go at once.
pub fn set_present(connection: u64, now: bool) {
    let mut list = present();
    let was = list.remove(&connection).is_some();
    if now {
        list.insert(connection, std::time::Instant::now());
    }
    if was != now {
        eprintln!("[push] connection {connection} {}", if now { "is at its computer" } else { "left its computer" });
    }
}

/// Whether some client's reader is at their computer now.
fn someone_present() -> bool {
    present().values().any(|at| at.elapsed() < VIEWING_LEASE)
}

/// A closed connection shows nothing any more, and its reader is not here.
pub fn connection_closed(connection: u64) {
    if viewing().remove(&connection).is_some() {
        eprintln!("[push] connection {connection} closed, showing a chat");
    }
    if present().remove(&connection).is_some() {
        eprintln!("[push] connection {connection} closed, at its computer");
    }
}

/// Whether some client's reader is looking at `session` now, not counting
/// what `asker` said itself.
fn viewed(session: &str, asker: Option<u64>) -> bool {
    viewing().iter().any(|(c, (shown, at))| {
        Some(*c) != asker && at.elapsed() < VIEWING_LEASE && shown.iter().any(|s| s == session)
    })
}

/// Whether a reader on another client is looking at `session`, or at the bot
/// chat its alert opens: the desktop then holds its own banner and sound, as
/// the phone's push holds for a chat on the desktop's screen.
pub async fn viewed_elsewhere(session: &str, asker: u64) -> bool {
    if viewed(session, Some(asker)) {
        return true;
    }
    let Some(item) = store::get_session_index_item(session).await.ok().flatten() else { return false };
    bot_chat_for(&item).await.is_some_and(|chat| viewed(&chat, Some(asker)))
}

/// The bot chat a tap on `item`'s alert opens, where its card waits: a bot's
/// task's, or a bot chat's newest.
async fn bot_chat_for(item: &store::SessionIndexItem) -> Option<String> {
    let chat = crate::bots::bot_chat_of(item).await?;
    Some(crate::bots::current_chat(chat).await.session_id)
}

/// A turn's last words as one line an alert can hold: the first line with
/// text, its markdown marks dropped and each link as its text alone.
fn first_line(text: &str) -> String {
    let line = text.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("");
    let line = link_text(line.trim_start_matches(['#', '>', '-', '*', ' '])).replace("**", "").replace('`', "");
    let mut out: String = line.chars().take(200).collect();
    if line.chars().count() > 200 {
        out.push('…');
    }
    out
}

/// `[text](target)` as `text`: an alert draws no links, and a path in one is noise.
fn link_text(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(open) = rest.find('[') {
        let after = &rest[open + 1..];
        let Some(close) = after.find("](") else { break };
        let Some(end) = after[close + 2..].find(')') else { break };
        out.push_str(&rest[..open]);
        out.push_str(&after[..close]);
        rest = &after[close + 2 + end + 1..];
    }
    out.push_str(rest);
    out
}

/// Who an alert is from.
struct Sender {
    name: String,
    /// The bot's face, on its own chat's alerts alone.
    face: Option<Value>,
}

async fn sender(item: &store::SessionIndexItem) -> Sender {
    if let Some(bot) = crate::bots::bot_at(&item.cwd).await {
        let face = json!({ "id": bot.id, "shape": bot.avatar.as_ref().map(|a| &a.shape), "hue": bot.avatar.as_ref().map(|a| a.hue) });
        return Sender { name: bot.name, face: Some(face) };
    }
    Sender { name: item.title.clone(), face: None }
}

/// The chat a tap on `item`'s alert opens where it is not the session: a
/// bot's task opens the bot's chat, where its card waits. A task a bot on
/// another machine started is in no bot's tree here, so it opens itself.
pub async fn opens(item: &store::SessionIndexItem) -> Option<String> {
    if crate::bots::bot_at(&item.cwd).await.is_some() {
        return None;
    }
    bot_chat_for(item).await
}

/// The alert a payload raises on the phone, if any, without who it is from.
/// Whether to raise it at all is `notify`'s to say.
pub fn alert_json(payload: &AgentEventPayload, said: Option<&str>) -> Option<Value> {
    match payload {
        AgentEventPayload::TurnCompleted { status, .. } => {
            let failed = *status == crate::events::TurnStatus::Error;
            let body = said.map(first_line).filter(|l| !l.is_empty());
            Some(json!({ "kind": "done", "body": body.unwrap_or_else(|| if failed { "Turn failed" } else { "Done" }.into()) }))
        }
        AgentEventPayload::PermissionRequested { request_id, tool_name, display_name, title, description, options, .. } => {
            let pick = |kind| options.iter().find(|o| o.kind == kind).map(|o| o.id.clone());
            let tool = display_name.as_deref().unwrap_or(tool_name);
            let body = title.clone().or_else(|| description.clone()).unwrap_or_else(|| format!("Wants to use {tool}"));
            Some(json!({
                "kind": "permission",
                "body": first_line(&body),
                "request": request_id,
                "allow": pick(PermissionOptionKind::Once),
                "deny": pick(PermissionOptionKind::Deny),
            }))
        }
        AgentEventPayload::QuestionsAsked { request_id, questions, .. } => {
            let first = questions.first()?;
            // Only a question whose buttons answer it whole goes on the alert:
            // one alone, a single pick, and text the relay need not shorten,
            // since the answer is matched on the exact question and label.
            let fits = questions.len() == 1
                && !first.multi_select
                && first.options.len() <= 4
                && first.question.chars().count() <= 300
                && first.options.iter().all(|o| o.label.chars().count() <= 60);
            let question = fits.then(|| {
                json!({
                    "text": first.question,
                    "options": first.options.iter().map(|o| &o.label).collect::<Vec<_>>(),
                    "freeText": first.free_text,
                })
            });
            Some(json!({ "kind": "question", "body": first_line(&first.question), "request": request_id, "question": question }))
        }
        // Named for the task, not the chat it is posted in: a bot's chat holds many.
        AgentEventPayload::MergeCard { title, .. } => {
            Some(json!({ "kind": "ready", "title": title, "body": "Ready to merge" }))
        }
        // `done` rather than a kind of their own: the relay knows four, and the
        // card is answered in the chat, which the alert opens.
        AgentEventPayload::SecretRequested { reason, .. } => Some(json!({ "kind": "done", "body": first_line(reason) })),
        AgentEventPayload::BrowserLoginRequested { what, .. } => Some(json!({ "kind": "done", "body": first_line(what) })),
        AgentEventPayload::AgentSignInRequested { harness, .. } => {
            Some(json!({ "kind": "done", "body": format!("Sign in to {}", crate::cloud_agents::sign_in_name(*harness)) }))
        }
        _ => None,
    }
}

/// A reply's first line as an alert's body.
pub fn body_of(said: &str) -> Option<String> {
    Some(first_line(said)).filter(|l| !l.is_empty())
}

/// Sends `alert`, which `notify` decided to raise, to every registered phone
/// with its kind on, unless the reader is at a computer or a client shows the
/// chat. The relay's kinds are `done`, `permission`, `question` and `ready`;
/// `group` names the reader's switch it falls under (#224), for a phone to
/// file it by. `own` is a chat asking for everything, whose alert opens itself.
pub async fn deliver(item: &store::SessionIndexItem, mut alert: Value, own: bool) {
    let session_id = item.session_id.clone();
    let kind = alert["kind"].as_str().unwrap_or_default().to_string();
    let phones: Vec<Phone> = read().await.into_iter().filter(|p| !p.off.contains(&kind)).collect();
    if phones.is_empty() {
        return;
    }
    let short = short_ids(std::slice::from_ref(&session_id));
    if at_the_computer() {
        return eprintln!("[push] {kind} in {short} held: someone is at this computer");
    }
    // The reader's desktop draws its own banner for this.
    if someone_present() {
        return eprintln!("[push] {kind} in {short} held: a client's reader is at their computer");
    }
    let from = sender(item).await;
    let open = if own { None } else { opens(item).await };
    // A chat on someone's screen is its own alert. A bot's task's alert
    // waits as a card in the bot's chat, so that chat counts too.
    if viewed(&session_id, None) || open.as_deref().is_some_and(|chat| viewed(chat, None)) {
        return eprintln!("[push] {kind} in {short} held: a client shows its chat");
    }
    alert["session"] = json!(session_id);
    alert["open"] = json!(open);
    if alert["title"].is_null() {
        alert["title"] = json!(from.name);
        alert["bot"] = json!(from.face);
    }
    let group = alert["group"].as_str().unwrap_or("messages").to_string();
    send_all(phones, &alert, &kind, &group, &short).await;
}

/// The Wain Cloud prefix a billing warning's `session` carries (#255): the
/// relay wants one, and a phone opens `cloud:<org>:<warning>` as Settings →
/// Cloud on that org rather than a chat. The warning is part of it because the
/// relay lets an alert replace the last one with its session: the day-before
/// warning must not take the week-before one off the lock screen.
pub const CLOUD_SESSION: &str = "cloud:";

/// Sends one Wain Cloud billing warning (#255) to every phone with Done
/// alerts on, under the Messages to me switch, unless the reader is at a
/// computer, where the desktop raises its own. Answers whether it went.
pub async fn deliver_cloud(org: &str, warning: &str, title: &str, body: &str) -> bool {
    let phones: Vec<Phone> = read().await.into_iter().filter(|p| !p.off.iter().any(|k| k == "done")).collect();
    if phones.is_empty() || at_the_computer() || someone_present() {
        return false;
    }
    let alert = json!({ "kind": "done", "group": "messages", "session": format!("{CLOUD_SESSION}{org}:{warning}"), "title": title, "body": body });
    send_all(phones, &alert, "done", "cloud", "cloud").await > 0
}

/// Whether any phone asked this server for alerts.
pub async fn has_phones() -> bool {
    !read().await.is_empty()
}

/// Hands `alert` to the relay once per phone, then keeps what the relay said
/// of each handle. `counted` is the kind the send is counted under.
async fn send_all(phones: Vec<Phone>, alert: &Value, kind: &str, counted: &str, short: &str) -> usize {
    // A phone held under several handles gets this once, not once per handle.
    let phones = if phones.iter().any(|p| p.device.is_none()) {
        tidy().await;
        let kept: Vec<String> = phones.iter().map(|p| p.handle.clone()).collect();
        read().await.into_iter().filter(|p| kept.contains(&p.handle)).collect()
    } else {
        phones
    };
    let round = deliver_round(phones, |phone| {
        let mut body = alert.clone();
        body["handle"] = json!(phone.handle);
        body["server"] = json!(phone.tag);
        async move { send(&body).await }
    })
    .await;
    eprintln!("[push] {kind} in {short} delivered {} time(s), {} handle(s) dropped", round.delivered, round.dropped.len());
    if round.delivered > 0 {
        crate::analytics::alert_shown(counted, "push", "phone");
    }
    if !round.learned.is_empty() || !round.dropped.is_empty() {
        let _ = update(|phones| settle(phones, &round.learned, &round.dropped)).await;
    }
    round.delivered
}

/// What one alert's sends taught: each handle's phone, the handles to drop,
/// and how many sends landed.
#[derive(Debug, Default, PartialEq)]
struct Round {
    learned: Vec<(String, String)>,
    dropped: Vec<String>,
    delivered: usize,
}

/// Sends to each phone once. Newest entry first: a phone registered twice is
/// reached on the entry it gave last, and the older one is the duplicate. A
/// phone the relay names only in its answer is caught from the second send on.
async fn deliver_round<F, Fut>(phones: Vec<Phone>, send: F) -> Round
where
    F: Fn(&Phone) -> Fut,
    Fut: std::future::Future<Output = Result<Answer, reqwest::Error>>,
{
    let mut round = Round::default();
    let mut reached: Vec<String> = Vec::new();
    for phone in phones.into_iter().rev() {
        if phone.device.as_ref().is_some_and(|d| reached.contains(d)) {
            round.dropped.push(phone.handle);
            continue;
        }
        let answer = match send(&phone).await {
            Ok(answer) => answer,
            Err(e) => {
                eprintln!("[push] relay unreachable: {e}");
                continue;
            }
        };
        if let Some(device) = answer.phone {
            if reached.contains(&device) {
                round.dropped.push(phone.handle.clone());
            } else {
                reached.push(device.clone());
            }
            if phone.device.as_ref() != Some(&device) {
                round.learned.push((phone.handle.clone(), device));
            }
        }
        match answer.status {
            reqwest::StatusCode::GONE => round.dropped.push(phone.handle),
            status if !status.is_success() => {
                eprintln!("[push] relay answered {status}: {}", answer.error.as_deref().unwrap_or("no reason given"))
            }
            _ => round.delivered += 1,
        }
    }
    round
}

/// What the relay said of one send. `phone` is its id for the phone behind
/// the handle, absent from a relay older than it.
struct Answer {
    status: reqwest::StatusCode,
    phone: Option<String>,
    error: Option<String>,
}

/// A relay's phone id, where it reads as one.
fn device_id(said: &Value) -> Option<String> {
    said["phone"].as_str().filter(|p| !p.is_empty() && p.len() <= 64).map(str::to_string)
}

/// Hands one alert to the relay, which lives on the site `org_link` names.
#[cfg(any(feature = "serve", feature = "desktop"))]
async fn send(body: &Value) -> Result<Answer, reqwest::Error> {
    let url = format!("{}/api/push/send", crate::org_link::site());
    let res = crate::http().post(url).json(body).timeout(std::time::Duration::from_secs(15)).send().await?;
    let status = res.status();
    let said: Value = res.json().await.unwrap_or_default();
    Ok(Answer { status, phone: device_id(&said), error: said["error"].as_str().map(str::to_string) })
}

/// The relay's id for the phone behind `handle`, sending nothing: `Err` for a
/// handle it says is gone, `None` where it could not say, a relay older than
/// the question included.
#[cfg(any(feature = "serve", feature = "desktop"))]
async fn identify(handle: &str) -> Option<Result<String, ()>> {
    let url = format!("{}/api/push/phone", crate::org_link::site());
    let res = crate::http()
        .post(url)
        .json(&json!({ "handle": handle }))
        .timeout(std::time::Duration::from_secs(10))
        .send()
        .await
        .ok()?;
    if res.status() == reqwest::StatusCode::GONE {
        return Some(Err(()));
    }
    if !res.status().is_success() {
        return None;
    }
    device_id(&res.json().await.ok()?).map(Ok)
}

/// A build with neither the app nor the server knows no site, so it sends nothing.
#[cfg(not(any(feature = "serve", feature = "desktop")))]
async fn send(_: &Value) -> Result<Answer, reqwest::Error> {
    Ok(Answer { status: reqwest::StatusCode::OK, phone: None, error: None })
}

#[cfg(not(any(feature = "serve", feature = "desktop")))]
async fn identify(_: &str) -> Option<Result<String, ()>> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_line_drops_marks_and_blank_lines() {
        assert_eq!(first_line("\n\n## **Fixed** the `parser`\nmore"), "Fixed the parser");
        assert_eq!(first_line("- one\n- two"), "one");
        assert_eq!(first_line(&"x".repeat(300)).chars().count(), 201);
        assert_eq!(first_line("I saved Medium to [size.txt](/tmp/p/size.txt)."), "I saved Medium to size.txt.");
        assert_eq!(first_line("[a](x) and [b](y) but [not a link"), "a and b but [not a link");
    }

    /// Agents name issues, PRs and tickets as links (`links.md`), so an alert
    /// reads their labels, `#` and all.
    #[test]
    fn an_issue_link_alerts_as_its_label() {
        let said = "**[Android #84](https://github.com/acme/android/pull/84)** and [PLO-637 App Attest](https://linear.app/acme/issue/PLO-637/app-attest) are blocked.";
        assert_eq!(first_line(said), "Android #84 and PLO-637 App Attest are blocked.");
        assert_eq!(first_line("- [#84](https://github.com/acme/android/pull/84) merged"), "#84 merged");
    }

    #[test]
    fn a_turn_end_says_what_it_said() {
        let turn = |stop: Option<&str>| AgentEventPayload::TurnCompleted {
            status: crate::events::TurnStatus::Error,
            stop_reason: stop.map(Into::into),
            final_text: None,
            usage: None,
            duration_ms: None,
            head: None,
            auth_failed: false,
        };
        assert_eq!(alert_json(&turn(None), None).unwrap()["body"], "Turn failed");
        assert_eq!(alert_json(&turn(None), Some("All green.\nDetails")).unwrap()["body"], "All green.");
    }

    #[test]
    fn ready_to_merge_names_the_task() {
        let card = AgentEventPayload::MergeCard {
            task_id: "t".into(),
            title: "Fix login".into(),
            project_path: "/p".into(),
            branch: "b".into(),
            number: 12,
            url: "https://github.com/acme/app/pull/12".into(),
            machine: None,
            repo: None,
        };
        let a = alert_json(&card, None).unwrap();
        assert_eq!((a["kind"].as_str(), a["title"].as_str()), (Some("ready"), Some("Fix login")));
        assert_eq!(a["body"], "Ready to merge");
    }

    #[test]
    fn only_a_question_its_buttons_answer_whole_gets_them() {
        let ask = |multi_select: bool, label: &str| AgentEventPayload::QuestionsAsked {
            request_id: "r".into(),
            tool_use_id: "t".into(),
            questions: vec![crate::events::Question {
                question: "Which color?".into(),
                header: None,
                multi_select,
                options: ["Red", label].iter().map(|l| crate::events::QuestionOption { label: (*l).into(), description: None, preview: None }).collect(),
                free_text: true,
            }],
        };
        assert!(alert_json(&ask(false, "Green"), None).unwrap()["question"].is_object());
        assert!(alert_json(&ask(true, "Green"), None).unwrap()["question"].is_null());
        assert!(alert_json(&ask(false, &"g".repeat(61)), None).unwrap()["question"].is_null());
    }

    #[test]
    fn a_chat_is_viewed_while_a_connection_says_so() {
        set_viewing(901, vec!["s1".into(), "s2".into()]);
        set_viewing(902, vec!["s2".into()]);
        assert!(viewed("s1", None) && viewed("s2", None) && !viewed("s3", None));
        set_viewing(901, vec![]);
        assert!(!viewed("s1", None), "an empty list is looking at nothing");
        assert!(viewed("s2", None), "another client still shows it");
        connection_closed(902);
        assert!(!viewed("s2", None), "a closed connection shows nothing");

        set_viewing(904, vec!["s5".into()]);
        assert!(!viewed("s5", Some(904)), "the asker's own word is not counted");
        assert!(viewed("s5", Some(905)));
        connection_closed(904);

        set_viewing(903, vec!["s4".into()]);
        if let Some((_, at)) = viewing().get_mut(&903) {
            *at = at.checked_sub(VIEWING_LEASE).unwrap();
        }
        assert!(!viewed("s4", None), "a lease not renewed runs out");
        connection_closed(903);
    }

    #[test]
    fn a_client_names_a_bounded_list() {
        set_viewing(906, (0..40).map(|i| format!("cap{i}")).collect());
        assert!(viewed("cap15", None) && !viewed("cap16", None));
        connection_closed(906);
    }

    #[test]
    fn a_reader_at_their_computer_holds_every_alert_while_fresh() {
        assert!(!someone_present());
        set_present(911, true);
        assert!(someone_present());
        set_present(911, false);
        assert!(!someone_present(), "let go at once");
        set_present(912, true);
        present().values_mut().for_each(|at| *at = at.checked_sub(VIEWING_LEASE).unwrap());
        assert!(!someone_present(), "a lease not renewed runs out");
        set_present(912, true);
        connection_closed(912);
        assert!(!someone_present(), "a closed connection is not there");
    }

    fn phone(handle: &str, tag: &str, device: Option<&str>) -> Phone {
        Phone { handle: handle.into(), tag: tag.into(), off: vec![], device: device.map(Into::into) }
    }

    fn handles(phones: &[Phone]) -> Vec<&str> {
        phones.iter().map(|p| p.handle.as_str()).collect()
    }

    #[test]
    fn registering_again_replaces_by_tag_or_handle() {
        let mut phones = vec![phone("dph_a", "t1", Some("d1")), phone("dph_b", "t2", None)];
        register(&mut phones, "dph_a".into(), "t3".into(), vec![]);
        assert_eq!(phones.iter().map(|p| (&p.handle[..], &p.tag[..])).collect::<Vec<_>>(), [("dph_b", "t2"), ("dph_a", "t3")]);
        assert_eq!(phones[1].device.as_deref(), Some("d1"), "the same handle is the same phone");
        register(&mut phones, "dph_c".into(), "t2".into(), vec![]);
        assert_eq!(phones.len(), 2, "a tag held takes the new handle");
        register(&mut phones, "dph_c".into(), "t2".into(), vec![]);
        assert_eq!(phones.len(), 2, "the same registration again adds nothing");
    }

    #[test]
    fn one_entry_is_kept_per_phone_the_newest() {
        let mut phones = vec![
            phone("dph_old", "t1", Some("d1")),
            phone("dph_other", "t2", Some("d2")),
            phone("dph_unnamed", "t4", None),
            phone("dph_new", "t3", Some("d1")),
        ];
        keep_newest(&mut phones);
        assert_eq!(handles(&phones), ["dph_other", "dph_unnamed", "dph_new"]);
    }

    #[test]
    fn settling_names_phones_and_drops_handles() {
        let mut phones = vec![phone("dph_old", "t1", None), phone("dph_gone", "t2", None), phone("dph_new", "t3", None)];
        let learned = [("dph_new".to_string(), "d1".to_string()), ("dph_old".to_string(), "d1".to_string())];
        settle(&mut phones, &learned, &["dph_old".into(), "dph_gone".into()]);
        assert_eq!(handles(&phones), ["dph_new"]);
        assert_eq!(phones[0].device.as_deref(), Some("d1"));
    }

    fn answer(status: u16, phone: Option<&str>) -> Result<Answer, reqwest::Error> {
        Ok(Answer { status: reqwest::StatusCode::from_u16(status).unwrap(), phone: phone.map(Into::into), error: None })
    }

    #[tokio::test]
    async fn a_phone_under_seven_handles_gets_one_alert() {
        let mut phones: Vec<Phone> = (0..7).map(|i| phone(&format!("dph_{i}"), &format!("t{i}"), Some("d1"))).collect();
        phones.push(phone("dph_other", "t9", Some("d2")));
        let sent = std::sync::Mutex::new(Vec::new());
        let round = deliver_round(phones, |p| {
            sent.lock().unwrap().push(p.handle.clone());
            let device = if p.handle == "dph_other" { "d2" } else { "d1" };
            std::future::ready(answer(200, Some(device)))
        })
        .await;
        assert_eq!(*sent.lock().unwrap(), ["dph_other", "dph_6"], "each phone on the entry it gave last");
        assert_eq!(round.delivered, 2);
        assert_eq!(round.dropped, ["dph_5", "dph_4", "dph_3", "dph_2", "dph_1", "dph_0"]);
        assert!(round.learned.is_empty());
    }

    #[tokio::test]
    async fn a_handle_the_relay_names_only_on_sending_is_caught_after() {
        // Why `notify` tidies before a round: an unnamed duplicate is only
        // known once it has been sent to.
        let phones = vec![phone("dph_unnamed", "t1", None), phone("dph_new", "t2", Some("d1"))];
        let round = deliver_round(phones, |_| std::future::ready(answer(200, Some("d1")))).await;
        assert_eq!(round.dropped, ["dph_unnamed"]);
        assert_eq!(round.learned, [("dph_unnamed".to_string(), "d1".to_string())]);
    }

    #[tokio::test]
    async fn a_gone_handle_is_dropped_and_an_older_relay_names_nothing() {
        let phones = vec![phone("dph_a", "t1", None), phone("dph_b", "t2", None)];
        let round = deliver_round(phones, |p| {
            std::future::ready(if p.handle == "dph_b" { answer(410, None) } else { answer(200, None) })
        })
        .await;
        assert_eq!(round, Round { learned: vec![], dropped: vec!["dph_b".into()], delivered: 1 });
    }

    #[test]
    fn a_phone_saved_before_kinds_hears_everything() {
        let phones: Vec<Phone> = serde_json::from_str(r#"[{"handle":"dph_x","tag":"t"}]"#).unwrap();
        assert!(phones[0].off.is_empty());
    }
}
