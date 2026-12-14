use crate::{
    attachments,
    events::{
        AgentEvent, AgentEventPayload, ApprovalPolicy, ErrorSource, ImageRef,
        MessageSender, PermissionBehavior, TurnStatus,
    },
    git,
    harness::{
        claude_code::{
            self,
            control::{ControlLine, ControlRequest, FlagSettings},
            permissions::{answer_response, decision_response, PendingPermissions, Reply},
        },
        fx::DeferredControls,
        rpc::WriteJournal,
        FastMode,
    },
    issues::{self, IssueRef},
    models::{find_model, resolve_effort, runs_on, Effort, Model, ModelId},
    store::{
        append_session_event, append_session_index_item, clear_fork_from, copy_session_log,
        delete_session_log, get_session_index_item, link_session_issue, list_session_events, next_seq_by_session_id,
        relocate_session_to_project, resolve_unclaimed_worktree_name, set_session_status,
        touch_session_index_item, worktree_path, SessionIndexItem, SessionSnapshot, SessionStatus,
    },
};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::json;
use ts_rs::TS;
use uuid::Uuid;

// `Harness` is defined in `crate::harness`; re-exported so existing
// `crate::session::Harness` imports keep working.
pub use crate::harness::Harness;
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering::Relaxed},
        Arc,
    },
    time::{Duration, Instant},
};
use crate::sink::Sink;
use tokio::{
    io::AsyncWriteExt,
    process::{Child, ChildStdin},
    sync::Mutex,
};

/// Emitted as `session_status` when a session's status changes, so the sidebar
/// and composer update without a refetch. Like `SessionTitleEvent`, this is not
/// an `AgentEvent`: it's derived state, and must never reach the `.jsonl` log.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct SessionStatusEvent {
    pub session_id: String,
    pub status: SessionStatus,
    /// The entry's `modified` as the status write left it — completion bumps it,
    /// and the sidebar orders by it, so a session finishing has to move to the
    /// top without a refetch. `None` only when the id is no longer indexed.
    pub modified: Option<String>,
    /// The last turn's result when known; a read leaves it alone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub finished: Option<bool>,
}

/// Emitted as `session_serving` when the serving sweep's verdict on a session
/// changes. Derived state like [`SessionStatusEvent`], never logged.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct SessionServingEvent {
    pub session_id: String,
    /// The ports the session's background shells listen on, where those
    /// servers are all it has left running: the turn is over and nothing will
    /// wake the agent, so it waits on the reader. Empty otherwise. Holds for
    /// the current task set alone; a new one drops it.
    pub ports: Vec<u16>,
}

/// A prompt typed while a turn was running, held here until the turn reaches a
/// point where handing it to the CLI costs nothing.
///
/// It is *not* logged while it waits, and that is what makes cancelling it
/// clean: the log is append-only, so a queued message written on arrival could
/// only be retracted with a tombstone event. Held here instead, a cancel leaves
/// no trace at all; the flush logs it. It is kept beside the log, in
/// `queued/<session-id>.json`, rewritten whole as the queue moves
/// ([`save_queue`]), so a restart that cuts the turn it waits behind still
/// sends it after the resume (#165).
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct QueuedMessage {
    pub id: String,
    pub session_id: String,
    /// The raw prompt. Attachments are resolved at flush rather than now, so
    /// what the composer gets back on a cancel is what the user typed.
    pub text: String,
    pub attachment_paths: Vec<String>,
    /// Held with the prompt rather than looked up at flush: a relayed message
    /// can wait out a long turn, and the sending session may be renamed or
    /// deleted before the boundary that delivers it.
    #[serde(default)]
    pub from: Option<MessageSender>,
    /// Resolved when the prompt was typed, not at flush, for `from`'s reason:
    /// a held prompt can wait out a long turn, and re-reading the tracker at
    /// the boundary would put a network call — and its failure — inside the
    /// flush.
    #[serde(default)]
    pub issues: Vec<IssueRef>,
    /// Wain's own prompt, which nobody typed: a bot's kickoff or review, or a
    /// reaction told to the agent. No client draws it and a cancel never takes
    /// it back, as its logged event draws nothing either.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub hidden: bool,
    /// Where it was typed, for the tag the flush hands the agent. Held here
    /// only: no client draws it.
    #[serde(skip)]
    #[ts(skip)]
    pub origin: Option<Origin>,
}

/// The device a reader typed a prompt on, named to the agent so it can fit its
/// reply to the screen. Each client sends its own with `send_msg`; Wain's own
/// prompts, relays and the CLI send none.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Device {
    Mac,
    Windows,
    Linux,
    Iphone,
    Ipad,
    Android,
    Island,
    /// A name from a newer client. Read as no device rather than failing the send.
    #[serde(other)]
    Other,
}

impl Device {
    /// The phone this is, as analytics names it; `None` for anything else.
    pub fn phone(self) -> Option<&'static str> {
        match self {
            Device::Iphone => Some("iphone"),
            Device::Ipad => Some("ipad"),
            Device::Android => Some("android"),
            _ => None,
        }
    }

    fn name(self) -> Option<&'static str> {
        Some(match self {
            Device::Mac => "Mac app",
            Device::Windows => "Windows app",
            Device::Linux => "Linux app",
            Device::Iphone => "iPhone",
            Device::Ipad => "iPad",
            Device::Android => "Android",
            Device::Island => "Island",
            Device::Other => return None,
        })
    }
}

/// Where a reader typed a prompt and, in a bot's chat, their local time then,
/// told to the agent in one tag after the prompt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Origin {
    pub device: Device,
    /// `14:32`, or `Nov 25 09:10` where the reader's date is not `today`.
    pub time: Option<String>,
}

impl Origin {
    /// `sent_at` is the client's own clock with its offset (RFC 3339), so the
    /// time is the reader's wall clock, not the server's. `today` is the date
    /// the harness has, the server's: the reader's is named only where it differs.
    pub fn new(device: Device, sent_at: Option<&str>, today: chrono::NaiveDate) -> Origin {
        let time = sent_at.and_then(|at| chrono::DateTime::parse_from_rfc3339(at).ok()).map(|at| {
            match at.date_naive() == today {
                true => at.format("%H:%M").to_string(),
                false => at.format("%b %-d %H:%M").to_string(),
            }
        });
        Origin { device, time }
    }

    /// The line the agent is given after the prompt, or `None` for an unknown device.
    pub fn tag(&self) -> Option<String> {
        let name = self.device.name()?;
        Some(match &self.time {
            Some(time) => format!("[sent from {name}, {time}]"),
            None => format!("[sent from {name}]"),
        })
    }
}

impl QueuedMessage {
    /// Whether the reader typed this, the only kind a client draws or cancels.
    fn typed(&self) -> bool {
        self.from.is_none() && !self.hidden
    }
}

/// Held prompts, oldest first. Shared with the stdout task, which is where the
/// boundary that flushes them is seen.
pub type QueuedMessages = Arc<Mutex<Vec<QueuedMessage>>>;

/// Emitted as `queue_changed` with a session's whole queue each time it moves.
/// Never logged, like the queue itself; `serve.rs`'s `Live` holds the latest so
/// a reconnect sees it too.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct QueueChangedEvent {
    pub session_id: String,
    pub queued: Vec<QueuedMessage>,
}

/// Tells every client what a session still holds. `send_msg` answers only the
/// sender, so without this a prompt queued from the island or `wain session
/// send` showed nowhere until its flush. Emitted under the lock, so two
/// changes racing each other can never arrive in the wrong order.
///
/// A relayed message — a task's report, another bot's or session's send — is
/// left out: it is for the agent, and every client drew it as the reader's own
/// bubble until its flush. So is Wain's own prompt ([`QueuedMessage::hidden`]).
pub async fn publish_queue(session_id: &str, queued: &QueuedMessages, app: &Sink) {
    emit_queue(session_id, &queued.lock().await, app);
}

fn emit_queue(session_id: &str, held: &[QueuedMessage], app: &Sink) {
    let event = QueueChangedEvent {
        session_id: session_id.to_string(),
        queued: held.iter().filter(|m| m.typed()).cloned().collect(),
    };
    if let Err(e) = app.emit("queue_changed", &event) {
        eprintln!("[queue emit err] {e}");
    }
}

/// `queued/` under the home, where each session's queue is written as it
/// moves, one file per session, so a restart still sends it (#165). Set by
/// [`restore_queues`] at server start; unset, as in tests, nothing is written.
static QUEUE_DIR: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

/// The queues the last server left, each waiting on its session's next child,
/// which takes it whole ([`take_restored`]).
static RESTORED: std::sync::LazyLock<std::sync::Mutex<HashMap<String, Vec<QueuedMessage>>>> =
    std::sync::LazyLock::new(Default::default);

/// One held prompt as kept on disk: the message, and the far ask id its own
/// serde leaves out, without which a remote `--ask`'s answer has nowhere to go.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Kept {
    #[serde(flatten)]
    message: QueuedMessage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ask_id: Option<String>,
}

/// Writes `held` as `session_id`'s queue, or removes the file once it is empty.
/// Called under the queue's lock at every change, so the file lands in the
/// order the changes did. A flush calls it as it takes the batch, before
/// anything is sent, so a crash mid-send can lose a prompt but never send one
/// twice. A far task's report is left out: it is acked only once logged, so its
/// server hands it again after a restart (`remote_reports::HANDED`).
fn save_queue(session_id: &str, held: &[QueuedMessage]) {
    if let Err(e) = write_queue(session_id, held) {
        eprintln!("[queue keep err] {session_id}: {e}");
    }
}

fn write_queue(session_id: &str, held: &[QueuedMessage]) -> std::io::Result<()> {
    let Some(dir) = QUEUE_DIR.get() else { return Ok(()) };
    let path = dir.join(format!("{session_id}.json"));
    let kept: Vec<Kept> = held
        .iter()
        .filter(|m| m.from.as_ref().is_none_or(|f| f.report.is_none()))
        .map(|m| Kept { message: m.clone(), ask_id: m.from.as_ref().and_then(|f| f.ask_id.clone()) })
        .collect();
    match kept.is_empty() {
        true => std::fs::remove_file(&path).or_else(|e| match e.kind() {
            std::io::ErrorKind::NotFound => Ok(()),
            _ => Err(e),
        }),
        false => serde_json::to_vec(&kept)
            .map_err(std::io::Error::from)
            .and_then(|bytes| crate::store::write_private_atomic(&path, &bytes)),
    }
}

/// A reply held on disk is already accepted, even if the client lost its receipt.
#[cfg(any(feature = "serve", feature = "desktop"))]
pub(crate) async fn persisted_message(session: &str, id: &str) -> Result<Option<QueuedMessage>> {
    let path = crate::store::get_home_app_dir().await?.join("queued").join(format!("{session}.json"));
    let bytes = match tokio::fs::read(path).await {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let kept: Vec<Kept> = serde_json::from_slice(&bytes)?;
    Ok(kept.into_iter().map(|kept| kept.message).find(|message| message.id == id))
}

/// At server start, before any send: reads back the queues the last server
/// left, drops those of sessions gone or settled, and shows the rest as
/// queued again, as each stood. Answers the far ask ids they hold, whose
/// questions must outlive the start.
pub fn restore_queues(home: &std::path::Path, live: &std::collections::HashSet<String>, app: &Sink) -> Vec<String> {
    let dir = home.join("queued");
    if let Err(e) = std::fs::create_dir_all(&dir) {
        eprintln!("[queue keep err] {e}");
        return Vec::new();
    }
    let mut asks = Vec::new();
    let mut restored = RESTORED.lock().unwrap();
    for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
        let path = entry.path();
        let Some(id) = path.file_stem().and_then(|s| s.to_str()).map(str::to_string) else { continue };
        let kept: Option<Vec<Kept>> = std::fs::read(&path).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok());
        let Some(kept) = kept.filter(|_| live.contains(&id)) else {
            let _ = std::fs::remove_file(&path);
            continue;
        };
        let held: Vec<QueuedMessage> = kept
            .into_iter()
            .map(|Kept { mut message, ask_id }| {
                if let Some(from) = message.from.as_mut() {
                    asks.extend(ask_id.clone());
                    from.ask_id = ask_id;
                }
                // The mark lives in memory: without it the flush would log
                // Wain's own prompt as one the reader typed.
                if message.hidden {
                    crate::bots::mark_wain_prompt(&id, &message.text);
                }
                message
            })
            .collect();
        emit_queue(&id, &held, app);
        restored.insert(id, held);
    }
    let _ = QUEUE_DIR.set(dir);
    asks
}

/// The queue the last server left for `session_id`, taken by its first child.
fn take_restored(session_id: &str) -> Vec<QueuedMessage> {
    RESTORED.lock().unwrap().remove(session_id).unwrap_or_default()
}

/// Puts back a restored queue whose child never got going, for the next send.
fn put_back(session_id: &str, held: Vec<QueuedMessage>) {
    if !held.is_empty() {
        RESTORED.lock().unwrap().insert(session_id.to_string(), held);
    }
}

/// Lets the same session resume its unsent queue after a stopped pipe is replaced.
pub(crate) async fn preserve_queue_for_resume(session_id: &str, queued: &QueuedMessages) {
    put_back(session_id, std::mem::take(&mut *queued.lock().await));
}

/// How many prompts a restart left queued for `session_id` and no child has
/// taken yet — the restored half of a queue count, disjoint from the live
/// one a child holds (taking it removes it here).
fn restored_queue_len(session_id: &str) -> usize {
    RESTORED.lock().unwrap().get(session_id).map_or(0, |held| held.len())
}

/// The restored queue's prompt ids, for sleep's blocker fingerprint: a
/// replaced queued prompt must not inherit its predecessor's confirmation.
fn restored_queue_ids(session_id: &str) -> Vec<String> {
    RESTORED
        .lock()
        .unwrap()
        .get(session_id)
        .map_or_else(Vec::new, |held| held.iter().map(|q| q.id.clone()).collect())
}

/// Forgets a deleted session's queue, file and all.
pub fn forget_queue(session_id: &str) {
    RESTORED.lock().unwrap().remove(session_id);
    save_queue(session_id, &[]);
}

/// [`Session::cancel_queued`] for a queue a restart left and no child holds yet.
fn cancel_restored(session_id: &str, app: &Sink) -> Option<QueuedMessage> {
    let mut restored = RESTORED.lock().unwrap();
    let held = restored.get_mut(session_id)?;
    let newest = held.iter().rposition(QueuedMessage::typed)?;
    let cancelled = held.remove(newest);
    save_queue(session_id, held);
    emit_queue(session_id, held, app);
    if held.is_empty() {
        restored.remove(session_id);
    }
    Some(cancelled)
}

/// What a send did. The two fields are mutually exclusive in practice — a
/// session being created cannot already be running a turn — but they answer
/// different questions and the frontend acts on each separately.
#[derive(Debug, Default, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct SendOutcome {
    /// `Some` only when this send created the session.
    pub snapshot: Option<SessionSnapshot>,
    /// `Some` when a turn was already running, so the prompt is held rather
    /// than sent. The frontend draws it as pending and can still take it back.
    pub queued: Option<QueuedMessage>,
    /// Every issue the session is linked to now, as written.
    ///
    /// Answered on **every** path — created, live, queued and resumed — because
    /// a `#DRA-53` is expanded and recorded on every one of them, and the
    /// frontend has no other way to learn what a prompt just linked. Without it
    /// a tag typed into an existing session persisted in Rust and reached the
    /// panel only on a reselect or a restart: the Issue tab went on drawing the
    /// session's old links while the index on disk held the new ones.
    ///
    /// The whole list rather than what this send added, for [`store::
    /// link_session_issue`]'s reason — re-tagging *replaces* an entry, so what
    /// changed is not a set the caller can apply on its own.
    pub issues: Vec<IssueRef>,
}

/// What a sleep or a wake did (#396): the entry as written, and one line per
/// thing sleep stopped, for a client to show. `stopped` is empty on a wake,
/// and on a sleep that found nothing running.
///
/// A sleep asked for while work is live and not confirmed answers with
/// `blocked` instead — one line per thing sleep would stop — and stops
/// nothing. The client explains those lines and only then repeats the ask
/// with `blocked_token`, the fingerprint of the blocker list it was shown:
/// a confirmed ask whose blockers have since changed (the warned turn
/// ended, another started) answers the new list instead of stopping work
/// nobody was shown. Nothing is interrupted before the reader has seen
/// what it costs, specifically.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct SleepOutcome {
    pub session_id: String,
    pub sleeping: bool,
    #[serde(default)]
    pub stopped: Vec<String>,
    #[serde(default)]
    pub blocked: Vec<String>,
    #[serde(default)]
    pub blocked_token: String,
    pub item: Option<SessionIndexItem>,
}

/// The fingerprint of the work itself, not of the lines describing it: the
/// tracker epoch (moves on every turn opening, closing and send), the task,
/// queued-prompt, question and terminal-process ids. Two different turns
/// behind one "Interrupt the running turn" line hash differently, so a
/// confirmation given for one never stops the other. A per-process hasher
/// is enough — a token from before a restart simply mismatches and the
/// reader is asked again.
fn blocker_token(
    epoch: u64,
    child_pid: u32,
    tasks: &[String],
    queued: &[String],
    pending: &[String],
    term_pids: &[u32],
    term_commands: &[String],
) -> String {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    (epoch, child_pid, tasks, queued, pending, term_pids, term_commands).hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

/// What stands in sleep's way right now (#396): the display lines for the
/// reader, and a token over the work's identity — turn epoch and child pid
/// (a replacement child restarts the epoch at zero, its pid does not
/// repeat), task, queued-prompt and question ids, and terminal descendant
/// pids with their tracked command ids.
struct SleepBlockers {
    turn: bool,
    tasks: Vec<(String, String)>,
    pending: usize,
    lines: Vec<String>,
    token: String,
}

impl SleepOutcome {
    /// This outcome for `item` as written, with `stopped` lines.
    fn new(item: &SessionIndexItem, stopped: Vec<String>) -> Self {
        Self {
            session_id: item.session_id.clone(),
            sleeping: item.sleeping,
            stopped,
            blocked: Vec::new(),
            blocked_token: String::new(),
            item: Some(item.clone()),
        }
    }

    /// This outcome refusing an unconfirmed sleep: `blocked` lines, nothing stopped.
    fn blocked(item: &SessionIndexItem, blocked: Vec<String>, blocked_token: String) -> Self {
        Self { blocked, blocked_token, ..Self::new(item, Vec::new()) }
    }
}

/// The model `harness` knows as `model`, from whichever table can name it. The
/// two single-vendor harnesses have one written here; pi, fx, grok and Codex
/// answer from what the machine last reported, so a model shipped after this
/// build still spawns.
///
/// `None` is legal for pi alone and means "let pi decide" — its own settings
/// already name a model, and Wain naming one it might have no key for is the
/// worst possible first run.
pub async fn model_spec(harness: Harness, model: &ModelId) -> Result<Option<Model>> {
    Ok(match harness {
        Harness::Pi => crate::harness::pi::models::find(model).await,
        Harness::Fx => crate::harness::fx::models::find(model).await,
        Harness::Grok => crate::harness::grok::models::find(model).await,
        Harness::OpenCode => crate::harness::opencode::models::find(model).await,
        Harness::Codex => crate::harness::codex::models::find(model).await,
        _ => Some(find_model(model).with_context(|| format!("unknown model {model}"))?),
    })
}

/// [`model_spec`], refusing a model `harness` cannot run.
///
/// A model belongs to exactly one harness, and the pair reaches a send or a
/// switch from places that each know only half of it — the composer's stored
/// defaults and the `wain` CLI's own flags — so nothing upstream makes them
/// agree. Refused rather than quietly repaired: a session running on a model
/// nobody picked is the failure that looks like success.
///
/// The unset sentinel is exempt: it names no model, so there is nothing to be
/// wrong about, and refusing it would refuse pi's own default. Codex answers
/// the wider question itself: its lookup searches what Codex reported *and*
/// the table, where `runs_on` knows only the table and would refuse a model
/// newer than this build. pi's own list is the authority on pi too, plugin
/// providers included; `runs_on` is the fallback for a probe that has not
/// answered.
pub async fn runnable_model_spec(harness: Harness, model: &ModelId) -> Result<Option<Model>> {
    let spec = model_spec(harness, model).await?;
    let runnable = match harness {
        Harness::Codex => spec.is_some(),
        Harness::Pi => spec.is_some() || runs_on(model, harness),
        _ => runs_on(model, harness),
    };
    if !model.is_unset() && !runnable {
        let named = spec.as_ref().map_or_else(|| model.to_string(), |m| m.label.clone());
        bail!("{named} is not a {} model", harness.label());
    }
    Ok(spec)
}

/// Refuses a send to an existing session off its row, read under the
/// session's lock. A move that landed after the caller read the row leaves
/// picks belonging to the agent the task just left. A settle holds the same
/// lock across its flag write (`lock_idle`), so a settled row read here is
/// final: sent anyway, the prompt would resume an agent behind a row the
/// reader closed, working where nobody looks.
fn refuse_send(row: Option<&SessionIndexItem>, harness: Harness) -> Result<()> {
    let Some(row) = row else { return Ok(()) };
    if row.harness != harness {
        bail!("This task just moved to {}. Send again.", row.harness.label());
    }
    if row.archived {
        bail!("This task is settled. Unsettle it to send.");
    }
    Ok(())
}

/// Whether a send has to replace the child rather than write to it.
///
/// A **setting change** waits for everything to be idle, background tasks
/// included: the kill takes a dev server or a Monitor with it, and the index
/// records the pick either way, so the next idle send is what applies it.
///
/// A **login that ran out** does not wait, and that asymmetry is the whole
/// reason this is a function. A deferred setting costs a pick that lands late;
/// a deferred login costs the session, because a logged-out child refuses every
/// prompt from its own memory and a `local_bash` task never ends on its own —
/// so "wait for idle" there means wait forever. The reader's only other cure
/// was restarting the app, which kills those tasks too, so the trade is a dev
/// server against a session and it was already being made.
///
/// A **turn in flight** refuses both. There is nothing to recover into while
/// the child is mid-call, and a prompt arriving then is queued below instead.
fn respawn_needed(
    auth_failed: bool,
    turn_in_flight: bool,
    busy: bool,
    settings_changed: bool,
) -> bool {
    if turn_in_flight {
        return false;
    }
    auth_failed || (!busy && settings_changed)
}

/// Whether a child of `harness` spawned on `launched` can be moved onto `mode`
/// without a respawn. Claude Code refuses Bypass to a child not launched on it
/// (`bypass_not_launched`, v2.1.335) in a `control_response` nothing reads, so
/// sending it anyway left a bot asking for approval with Bypass saved. Not
/// fixed by `--allow-dangerously-skip-permissions` on every spawn, which may
/// stop the CLI starting at all as root, where Bypass itself does.
fn stance_in_place(harness: Harness, launched: ApprovalPolicy, mode: ApprovalPolicy) -> bool {
    use ApprovalPolicy::BypassPermissions as Bypass;
    harness.caps().applies_permission_in_place
        && !(harness == Harness::ClaudeCode && mode == Bypass && launched != Bypass)
}

/// Whether switching to `to` resumes a conversation that agent already
/// holds here. Codex, fx and OpenCode keep one thread id on the index, so
/// they always start fresh; every other agent resumes only where it took
/// part before.
fn resumed_on_switch(item: &SessionIndexItem, to: Harness) -> bool {
    item.other_agents.contains(&to) && !matches!(to, Harness::Codex | Harness::Fx | Harness::OpenCode)
}

/// Moves a task to another agent (#1414): stops the old child, records the
/// move on the index and logs an `agent_switched` event. The conversation goes
/// across at the next spawn, which reads that line back
/// ([`crate::bots::mark_switch_if_unanswered`]). Each CLI resumes only its own
/// sessions, so the old child cannot carry on, background tasks included.
async fn move_agent(
    slot: &mut Option<Session>,
    item: SessionIndexItem,
    to: Harness,
    pick: crate::store::AgentPick,
    app: &Sink,
) -> Result<SessionIndexItem> {
    if let Some(s) = slot.as_ref() {
        if s.status.lock().await.turn_in_flight() {
            bail!("Wait for this turn to finish before switching to {}.", to.label());
        }
    }
    // A bot chat moves by starting a new session in its folder (`mark_new_chat`).
    if crate::bots::bot_at(&item.cwd).await.is_some() {
        bail!("a bot chat moves to another agent from its own picker");
    }
    if !crate::binpath::agent_available(to).await {
        bail!("{} isn't installed. {}, then send again.", to.label(), to.install_advice());
    }
    let id = &item.session_id;
    // Numbered off the old child's counter while one runs, since its reader
    // can still log a late line after the kill.
    let seq = match slot.take() {
        Some(s) => {
            // Its background tasks go too (a dev server, a `Monitor`): the next
            // agent cannot see or stop them. Cleared off the panel here, since
            // the old reader's settle skips a slot the next child already holds.
            if !s.status.lock().await.background_task_ids().is_empty() {
                let payload = AgentEventPayload::BackgroundTasksChanged { tasks: vec![] };
                let cleared = AgentEvent::mint(id.clone(), item.harness, s.seq.fetch_add(1, Relaxed), None, None, payload);
                app.emit("agent_event", &cleared).ok();
            }
            let seq = s.seq.fetch_add(1, Relaxed);
            s.kill_tree().await?;
            seq
        }
        None => next_seq_by_session_id(id).await?,
    };
    // A replay queued for a switch that never reached its agent (one logged
    // out, say) speaks of that agent and its history; the next spawn builds
    // this one's.
    crate::bots::drop_task_handover(id);
    // Only an agent that took part has a conversation here to go back to.
    let remember = crate::bots::agent_joined(&item).await;
    // Codex, fx and OpenCode keep one thread id on the index, so they always
    // start fresh. Pi resumes by file, so a compaction another agent landed
    // while the task was away voids pi's resume too (#532): its file still
    // holds the full pre-compaction conversation, and the fresh start's
    // replay is capped where the file was not.
    let compacted_away = to == Harness::Pi
        && crate::bots::compacted_since_joined(id, Harness::Pi).await;
    let resumed = resumed_on_switch(&item, to) && !compacted_away;
    let payload = AgentEventPayload::AgentSwitched { from: item.harness, to, resumed };
    let event = AgentEvent::mint(id.clone(), to, seq, None, None, payload);
    // The marker before the index: a marker whose agent the index never took
    // is ignored at the next spawn, while an index moved with no marker would
    // hand the new agent nothing.
    append_session_event(id, event.clone()).await?;
    app.emit("agent_event", &event)?;
    let item = crate::store::set_session_agent(id, to, pick, remember)
        .await?
        .with_context(|| format!("unknown session {id}"))?;
    app.emit(crate::orchestration::SESSION_CHANGED, &item).ok();
    Ok(item)
}

/// Drives [`SessionStatus`] from the mapped event stream plus the user's own
/// sends.
///
/// Two axes, deliberately kept apart. The status follows the *turn*: a `result`
/// completes it, whatever background tasks are outstanding. The task set is
/// recorded beside it and answers two questions only — whether the child can
/// be replaced, and whether a restart waits on a subagent — because a subagent
/// that reports back later opens its own turn (a promptless `init`) to do so,
/// while a `local_bash` task may never end.
#[derive(Debug, Default)]
pub struct StatusTracker {
    status: SessionStatus,
    /// An `init` opened a model call that no `result` has closed yet.
    model_call_open: bool,
    /// A prompt went to the child and its turn has not closed yet. A promptless
    /// `init` never sets it, which is how [`Self::prompt_waiting`] tells the
    /// two kinds of turn apart.
    prompt_waiting: bool,
    /// The outstanding background tasks. Only whether the set is empty is read
    /// in anger — by `has_outstanding_work`, `holds_restart` and the
    /// stranded-task sweep a dying child runs — and the ids are kept rather
    /// than a count because the set arrives whole on every
    /// `background_tasks_changed` and the tests pin that it is recorded as
    /// sent. The panel's per-task stop names an id off
    /// those same events, not off here. Each id rides with its kind
    /// (`local_bash`, `local_agent`), which the idle report names.
    background_tasks: Vec<(String, String)>,
    /// What each outstanding task that is not a shell is doing: the subagents
    /// a server exit would stop, named in the resume that follows (#165).
    subagents: Vec<String>,
    /// Every outstanding task is a shell, not a subagent: the precondition for
    /// [`Self::serving_question`].
    shells_only: bool,
    /// When the last subagent left the task set. Its report-back turn opens a
    /// moment later, and a restart landing between the two would cut it.
    subagent_ended: Option<Instant>,
    /// The serving sweep's last published verdict for this task set.
    serving: Vec<u16>,
    /// Moves on every task set, so a sweep can tell the set it scanned for
    /// from one that replaced it mid-scan.
    tasks_gen: u64,
    /// Main-thread tool calls started and not yet finished. Not a status input —
    /// it decides whether an arriving prompt is written now or held.
    open_tool_calls: usize,
    /// The newest turn died for want of a login.
    auth_failed: bool,
    /// When the usage limit that refused this turn resets. Read off the turn's
    /// end by [`Self::take_limit_reset`], which schedules the auto-continue.
    limit_reset: Option<String>,
    /// Moves on every turn opening or closing. What Stop's watchdog compares,
    /// so it closes only a turn nothing has moved since the interrupt.
    epoch: u64,
    /// When a turn last opened or closed or the task set last moved: what the
    /// idle sweep counts from. `None` until the first send.
    quiet_since: Option<Instant>,
    /// When anything last happened: what a stuck turn is judged by.
    active_at: Option<Instant>,
    /// The turn already reported stuck, by `epoch`, so it says so once.
    stuck_told: Option<u64>,
}

impl StatusTracker {
    /// The user sent a prompt; work is starting regardless of what stdout says.
    pub fn on_send(&mut self) -> Option<SessionStatus> {
        self.opening();
        self.model_call_open = true;
        self.prompt_waiting = true;
        self.epoch += 1;
        self.quiet_since = Some(Instant::now());
        self.set(SessionStatus::InProgress)
    }

    /// Moves on every turn opening or closing.
    pub fn epoch(&self) -> u64 {
        self.epoch
    }

    /// Advances on one mapped event. `Some` when the status changed — the
    /// caller persists and emits only then.
    pub fn on_event(&mut self, payload: &AgentEventPayload) -> Option<SessionStatus> {
        self.active_at = Some(Instant::now());
        match payload {
            // Fires per model call, not per prompt — including the call the
            // agent opens for itself to report a finished background task. That
            // one arrives with no send in front of it, so a completed session
            // must be able to go straight back to in-progress here.
            AgentEventPayload::TurnStarted(_) => {
                self.opening();
                self.model_call_open = true;
                self.epoch += 1;
                self.quiet_since = Some(Instant::now());
                self.limit_reset = None;
                self.set(SessionStatus::InProgress)
            }
            // Overage in use means the turn carried on, billed; only a limit
            // with nothing to fall back on stops it.
            AgentEventPayload::RateLimited { using_overage: false, resets_at: Some(at), .. } => {
                self.limit_reset = Some(at.clone());
                None
            }
            // A `result` ends the turn whatever tasks are outstanding. Holding
            // the session open on them was built for a subagent that reports
            // back later — but that report opens its own turn (`TurnStarted`
            // above), so the hold bought nothing there and cost everything for
            // a `local_bash` task that never ends: a dev server, a Monitor, a
            // poll loop kept the Stop button, the indicator and the completion
            // notice hanging until the reader clicked Stop.
            AgentEventPayload::TurnCompleted { auth_failed, .. } => {
                self.model_call_open = false;
                self.prompt_waiting = false;
                self.epoch += 1;
                self.quiet_since = Some(Instant::now());
                self.auth_failed = *auth_failed;
                self.set(SessionStatus::Completed)
            }
            // Recorded, never a status input. The set has its own indicator
            // and its own per-task Stop.
            AgentEventPayload::BackgroundTasksChanged { tasks } => {
                let had_subagent = self.subagent_running();
                self.background_tasks = tasks.iter().map(|t| (t.task_id.clone(), t.task_type.clone())).collect();
                self.subagents = subagents_of(tasks);
                self.shells_only = self.subagents.is_empty();
                if had_subagent && !self.subagent_running() {
                    self.subagent_ended = Some(Instant::now());
                }
                // Clients drop theirs on the same event, so the two never differ.
                self.serving.clear();
                self.tasks_gen += 1;
                self.quiet_since = Some(Instant::now());
                None
            }
            _ => None,
        }
    }

    /// Whether anything at all is still working, background tasks included.
    ///
    /// The safe-to-replace-the-child question, and nothing else. Wider than the
    /// status: a session whose turn ended reads `Completed` while a background
    /// task still runs, and killing that child would take the task with it.
    pub fn has_outstanding_work(&self) -> bool {
        self.model_call_open || !self.background_tasks.is_empty()
    }

    /// Whether a model call is open right now. Two readers: it decides that an
    /// arriving prompt is queued rather than sent — read *before* `on_send`,
    /// which opens one unconditionally and would answer for itself — and it is
    /// what [`SessionManager::fork`] refuses on.
    ///
    /// Also exactly what [`SessionStatus::InProgress`] reports, which is the
    /// reading the sidebar's own fork guard takes. Neither side can call the
    /// other, so that equivalence is pinned by test rather than assumed.
    ///
    /// Deliberately narrower than [`has_outstanding_work`](Self::has_outstanding_work). A background task
    /// keeps that one true long after its turn ended, but the CLI's main thread
    /// is idle and answers a prompt straight away — verified
    /// against v2.1.232, where a prompt written with a background `sleep 300`
    /// outstanding was answered in 1.8s. Queueing on status instead held that
    /// prompt until the task drained, and since a `local_bash` task emits none
    /// of the boundaries `read_stdout` flushes at, "until it drained" was the
    /// whole wait.
    pub fn turn_in_flight(&self) -> bool {
        self.model_call_open
    }

    /// Whether a background task that is not a shell is running: a subagent,
    /// or a kind first seen tomorrow, read the way [`SHELL_TASKS`] reads it.
    fn subagent_running(&self) -> bool {
        !self.background_tasks.is_empty() && !self.shells_only
    }

    /// Whether a server restart must wait on this session: a turn running, or,
    /// while `subagents`, a background subagent, which a restart would kill
    /// before it reports back. One that left the set under
    /// [`REPORT_BACK_GRACE`] ago still holds, for the turn its report opens.
    /// Shells never hold it, since a dev server or a `Monitor` never ends.
    pub fn holds_restart(&self, subagents: bool, now: Instant) -> bool {
        self.model_call_open
            || subagents
                && (self.subagent_running()
                    || self.subagent_ended.is_some_and(|at| now.saturating_duration_since(at) < REPORT_BACK_GRACE))
    }

    /// Whether a prompt sent to the child is still waiting for the turn that
    /// answers it. Read by Claude Code's read loop on a model-less task
    /// notification turn: ahead of such a prompt its `result` is not the
    /// prompt's and must not close it (#330); with none waiting it is the only
    /// close the turn its `init` opened will ever get (#1227).
    pub fn prompt_waiting(&self) -> bool {
        self.prompt_waiting
    }

    /// How long nothing has run, or `None` while anything does — background
    /// tasks included, since stopping the child would take them with it.
    pub fn idle_for(&self, now: Instant) -> Option<Duration> {
        if self.has_outstanding_work() {
            return None;
        }
        Some(now.saturating_duration_since(self.quiet_since?))
    }

    /// When the usage limit that stopped the turn just completed resets, once.
    pub fn take_limit_reset(&mut self) -> Option<String> {
        self.limit_reset.take()
    }

    /// Whether the newest turn failed on authentication.
    ///
    /// The child caches the answer to "am I logged in": once a CLI has decided
    /// it is not, every later prompt is refused from its own memory — measured
    /// at ~200ms with no network call — so a reader who logs in next door is
    /// still refused by the process that was already running. Restarting the
    /// app was the only cure, because that is the only thing that dropped the
    /// child. Read by [`SessionManager::send_msg`] as one more reason to
    /// replace it.
    ///
    /// Cleared by the next turn to complete, since that one says so by
    /// completing — the same rule the composer's notice reads.
    pub fn auth_failed(&self) -> bool {
        self.auth_failed
    }

    /// The status the sidebar draws from, so a guard here can be checked
    /// against the word the frontend reads.
    pub fn status(&self) -> SessionStatus {
        self.status
    }

    /// What the serving sweep asks of this session, or `None` where the
    /// question does not apply: a turn running, nothing in the background, or
    /// a subagent among it — that one is the agent working.
    pub fn serving_question(&self) -> Option<ServingAsk> {
        let shells = self.background_tasks.len();
        (!self.model_call_open && shells > 0 && self.shells_only)
            .then_some(ServingAsk { shells, at: (self.epoch, self.tasks_gen) })
    }

    /// Records the sweep's verdict on `ask`, answering whether it moved. An
    /// answer to an older ask is dropped: a turn or a task set came and went
    /// during the scan, and what it found was said of something else.
    pub fn set_serving(&mut self, ask: ServingAsk, ports: Vec<u16>) -> bool {
        if self.serving_question() != Some(ask) || self.serving == ports {
            return false;
        }
        self.serving = ports;
        true
    }

    /// The outstanding background tasks — the latest reading, since the set is
    /// republished whole on every change rather than accumulated here.
    pub fn background_task_ids(&self) -> Vec<String> {
        self.background_tasks.iter().map(|(id, _)| id.clone()).collect()
    }

    /// The outstanding background tasks as `(id, kind)`.
    pub fn background_tasks(&self) -> Vec<(String, String)> {
        self.background_tasks.clone()
    }

    /// What the outstanding subagents are doing, shells left out.
    pub fn subagents(&self) -> &[String] {
        &self.subagents
    }

    /// Counts main-thread tool calls in and out. Fed separately from
    /// [`Self::on_event`] because only the caller holds the event envelope, and
    /// a *subagent's* tool call must not count: it runs on its own thread and
    /// its result is not a point where the CLI injects a queued prompt.
    pub fn note_tool_call(&mut self, payload: &AgentEventPayload) {
        match payload {
            AgentEventPayload::ToolCallStarted { .. } => self.open_tool_calls += 1,
            AgentEventPayload::ToolCallCompleted { .. } => {
                self.open_tool_calls = self.open_tool_calls.saturating_sub(1)
            }
            // A turn cannot end with a call still running, and an interrupt ends
            // one without completing its calls — so the count is reset here
            // rather than left to drift up over a session.
            AgentEventPayload::TurnCompleted { .. } => self.open_tool_calls = 0,
            _ => {}
        }
    }

    /// Whether a main-thread tool call is running right now.
    ///
    /// This is what decides that a prompt goes out immediately instead of being
    /// held: the CLI injects a buffered prompt at the next tool *result*, and
    /// while a tool runs that result is still ahead — so writing now catches it,
    /// where waiting for the boundary this app can see would miss it by the few
    /// milliseconds between the result line and the model call that follows it.
    pub fn tool_in_flight(&self) -> bool {
        self.open_tool_calls > 0
    }

    /// Gives back a turn reserved by [`Self::on_send`] that never reached the
    /// child — an fx flush whose whole queue failed to send, or was emptied by
    /// a cancel between the reservation and the flush. Back to `Completed`, the
    /// state the ending turn would have left had nothing been queued behind it.
    pub fn release_reserved_turn(&mut self) -> Option<SessionStatus> {
        self.model_call_open = false;
        self.prompt_waiting = false;
        self.set(SessionStatus::Completed)
    }

    fn opening(&mut self) {
        self.active_at = Some(Instant::now());
    }

    /// Whether the open turn has gone `after` with nothing happening and no
    /// command it is visibly waiting on, said once per turn: `Some(epoch)`
    /// the first time it is.
    pub fn stuck(&mut self, now: Instant, after: Duration) -> Option<u64> {
        let quiet = now.saturating_duration_since(self.active_at?) >= after;
        let stuck = self.model_call_open && self.open_tool_calls == 0 && quiet && self.stuck_told != Some(self.epoch);
        stuck.then(|| {
            self.stuck_told = Some(self.epoch);
            self.epoch
        })
    }

    /// The user read the finished session, or marked a read one unread again.
    /// Only the two resting states move: selecting a running session must not
    /// stop it reading as busy, and marking one unread mid-turn must not claim
    /// its turn ended.
    pub fn mark_read(&mut self, read: bool) -> Option<SessionStatus> {
        let (from, to) = if read {
            (SessionStatus::Completed, SessionStatus::Idle)
        } else {
            (SessionStatus::Idle, SessionStatus::Completed)
        };
        (self.status == from).then(|| self.set(to)).flatten()
    }

    fn set(&mut self, next: SessionStatus) -> Option<SessionStatus> {
        (self.status != next).then(|| {
            self.status = next;
            next
        })
    }
}

/// What a tree left detached at `branch` tells its agent, as
/// `start_pr_session`'s line does for a pull request's head: another tree
/// has the branch, so commits go up by `HEAD:<branch>`.
async fn detached_push_line(project_path: &str, branch: &str) -> String {
    match git::branch_remote(project_path, branch).await {
        Some(remote) => format!(
            "Another tree has {branch} checked out, so this one is detached at its tip. Commit here and push with \
             `git push {remote} HEAD:refs/heads/{branch}`. If the push is refused, fetch and rebase onto {remote}/{branch} first."
        ),
        None => format!(
            "Another tree has {branch} checked out, so this one is detached at its tip. Commit here; this repository \
             has no remote to push to."
        ),
    }
}

/// Deletes the worktree an index entry names, if it names one.
///
/// A session that never had a worktree is a no-op rather than an error: this
/// sits on the delete path too, where most sessions have no tree to remove.
///
/// The path is rebuilt from `project_path` and the name rather than read off
/// `cwd`. The two agree today, but `cwd` is a field the agent can move —
/// `EnterWorktree` relocates a live session — and the one argument this must
/// never get wrong is which directory to delete.
/// Answers whether a tree was actually **there** to remove.
///
/// Removing an absent checkout's registration does not count as deleting a tree.
async fn remove_session_worktree(item: &SessionIndexItem, prune: bool) -> Result<bool> {
    let Some(name) = item.worktree_name.as_deref() else {
        return Ok(false);
    };
    if crate::store::merge_checkout_preserved(item) {
        bail!("The checkout was kept because queued cleanup could not safely remove it.");
    }
    if crate::store::held_merge_checkout_needs_relocation(item).await? {
        return Ok(false);
    }

    let path = worktree_path(&item.project_path, name);
    // Claude Code's own naming, minted at creation and never written to the
    // index — the same rebuild `sessionBranch` does on the frontend.
    let branch = git::worktree_branch(name);

    let existed = std::path::Path::new(&path).exists();

    if prune {
        git::remove_worktree(&item.project_path, &path, Some(&branch)).await?;
    } else {
        git::remove_worktree_targeted(&item.project_path, &path, Some(&branch)).await?;
    }

    Ok(existed)
}

/// Sessions that were unread when their open turn began: a quiet end leaves
/// the mark as it found it rather than reading it (#224).
static UNREAD_BEFORE: std::sync::LazyLock<std::sync::Mutex<std::collections::HashSet<String>>> =
    std::sync::LazyLock::new(Default::default);

/// Persists a status change and tells the frontend. Failures are logged, not
/// propagated: status is derived state, and losing one update must not take
/// down the stdout loop that noticed it.
pub async fn publish_status(session_id: &str, status: SessionStatus, app: &Sink) {
    publish_status_moving(session_id, status, None, None, app).await
}

/// [`publish_status`], with `moves` saying whether the row's time moves where
/// the default would not do: a quiet turn's end leaves the row where it was.
async fn publish_status_moving(
    session_id: &str,
    status: SessionStatus,
    moves: Option<bool>,
    finished: Option<bool>,
    app: &Sink,
) {
    // A turn only the reader's own prompt opened moves the row up as it starts;
    // anyone else's waits to see whether it ends with anything for them (#224).
    let moves = moves.unwrap_or(match status {
        SessionStatus::Idle => false,
        SessionStatus::InProgress => crate::notify::starter_now(session_id) == Some(crate::notify::Starter::User),
        _ => true,
    });
    let (modified, finished) = match crate::store::set_session_status_moving(session_id, status, moves, finished).await {
        Ok(Some((item, was))) => {
            if status == SessionStatus::InProgress && was != SessionStatus::InProgress {
                let mut unread = UNREAD_BEFORE.lock().unwrap_or_else(|e| e.into_inner());
                if was == SessionStatus::Completed {
                    unread.insert(session_id.to_string());
                } else {
                    unread.remove(session_id);
                }
            }
            (Some(item.modified), item.finished)
        }
        Ok(None) => (None, None),
        Err(e) => {
            eprintln!("[status write err] {e}");
            (None, None)
        }
    };

    let event = SessionStatusEvent {
        session_id: session_id.to_string(),
        status,
        modified,
        finished,
    };
    if let Err(e) = app.emit("session_status", &event) {
        eprintln!("[status emit err] {e}");
    }
}

/// How long Stop waits for Claude Code's own `result` before closing the turn
/// itself. A real interrupt answers well inside it.
const STOP_GRACE: std::time::Duration = std::time::Duration::from_secs(5);

/// The turn end a `result` would have been, for a turn Wain closes itself.
/// `stop_reason` starting `aborted` is what keeps a reader's own Stop from
/// drawing as a failure.
fn closing_turn(stop_reason: &str, final_text: Option<&str>) -> AgentEventPayload {
    AgentEventPayload::TurnCompleted {
        status: crate::events::TurnStatus::Error,
        stop_reason: Some(stop_reason.to_string()),
        final_text: final_text.map(str::to_string),
        usage: None,
        duration_ms: None,
        head: None,
        auth_failed: false,
    }
}

/// Closes the turn Stop was pressed on, where nothing has moved it since.
///
/// Through [`ingest`] like a real `result`, so the closing snapshot is taken
/// and a prompt queued behind the stuck turn goes out rather than waiting on a
/// boundary that is never coming.
async fn close_unanswered_stop(
    slot: &Slot,
    session_id: &str,
    status: &Arc<Mutex<StatusTracker>>,
    epoch: u64,
    app: &Sink,
) {
    let guard = slot.lock().await;
    // A respawn put a new tracker in the slot; that child has a turn of its own.
    let Some(s) = guard.as_ref().filter(|s| Arc::ptr_eq(&s.status, status)) else {
        return;
    };
    let turn = OpenTurn { session_id, harness: s.harness, seq: &s.seq, status, queued: &s.queued, transport: &s.stdin };
    close_turn_unmoved(&turn, epoch, closing_turn("aborted", None), app).await;
}

/// A turn Wain closes itself, and everything closing it through [`ingest`]
/// needs: the child's own tracker, its queue and its transport.
struct OpenTurn<'a> {
    session_id: &'a str,
    harness: Harness,
    seq: &'a Arc<AtomicU64>,
    status: &'a Arc<Mutex<StatusTracker>>,
    queued: &'a QueuedMessages,
    transport: &'a Transport,
}

/// Closes `turn` with `payload` where nothing has moved it since `epoch`.
/// Through [`ingest`] like a real turn end, so the closing snapshot is taken
/// and a prompt queued behind the turn goes out.
async fn close_turn_unmoved(turn: &OpenTurn<'_>, epoch: u64, payload: AgentEventPayload, app: &Sink) {
    let session_cwd = match get_session_index_item(turn.session_id).await {
        Ok(Some(item)) => item.cwd,
        _ => return,
    };

    // Checked and closed under one lock. Released between the two, the read
    // loop could end this turn and open the next, which this would then close.
    let (closed, next) = {
        let mut tracker = turn.status.lock().await;
        if !tracker.turn_in_flight() || tracker.epoch() != epoch {
            return;
        }
        let closed = AgentEvent::mint(
            turn.session_id.to_string(),
            turn.harness,
            turn.seq.fetch_add(1, Relaxed),
            None,
            None,
            payload,
        );
        tracker.note_tool_call(&closed.payload);
        let next = tracker.on_event(&closed.payload);
        (closed, next)
    };
    let ctx = Ingest {
        session_id: turn.session_id,
        harness: turn.harness,
        session_cwd: &session_cwd,
        status: turn.status,
        queued: turn.queued,
        flush_seq: turn.seq,
        flush_transport: turn.transport,
    };
    ingest_event(&ctx, closed, app, IngestTracking::AlreadyClosed(next)).await;
}

/// Runs pi's compaction, which answers only once the summary is written and
/// opens no run, then closes the turn the send opened for it. Off the slot's
/// lock: awaited inside the send, it held that lock for minutes, every other
/// send and turn check on the session waiting behind it, with nothing on
/// screen saying the session was busy.
#[allow(clippy::too_many_arguments)]
async fn run_pi_compaction(
    session_id: String,
    client: crate::harness::pi::rpc::PiClient,
    epoch: u64,
    seq: Arc<AtomicU64>,
    status: Arc<Mutex<StatusTracker>>,
    queued: QueuedMessages,
    transport: Transport,
    app: Sink,
) {
    let closing = match crate::harness::pi::compact(&client).await {
        Ok(()) => AgentEventPayload::TurnCompleted {
            status: TurnStatus::Success,
            stop_reason: None,
            final_text: None,
            usage: None,
            duration_ms: None,
            head: None,
            auth_failed: false,
        },
        Err(e) => closing_turn("error", Some(&format!("pi couldn't compact this conversation: {e:#}"))),
    };
    let turn = OpenTurn {
        session_id: &session_id,
        harness: Harness::Pi,
        seq: &seq,
        status: &status,
        queued: &queued,
        transport: &transport,
    };
    // Closed before the flag drops, so a send landing between the two finds
    // the turn over and goes out as an ordinary prompt, never steered into a
    // compaction that has ended.
    close_turn_unmoved(&turn, epoch, closing, &app).await;
    client.set_compacting(false);
}

/// [`run_pi_compaction`] as an erased future, for the one caller inside
/// `ingest_event`'s own future chain (the queued flush): naming the concrete
/// future there cycles the two opaque types (E0391), because the compaction
/// closes through `ingest_event`.
#[allow(clippy::too_many_arguments)]
fn boxed_pi_compaction(
    session_id: String,
    client: crate::harness::pi::rpc::PiClient,
    epoch: u64,
    seq: Arc<AtomicU64>,
    status: Arc<Mutex<StatusTracker>>,
    queued: QueuedMessages,
    transport: Transport,
    app: Sink,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    Box::pin(run_pi_compaction(session_id, client, epoch, seq, status, queued, transport, app))
}

/// What a child that exited leaves behind: its background tasks, which died
/// with it, and an open turn no `result` can close. Without the second the
/// session sat `in_progress` for good: sends queued behind it and Stop,
/// settle and fork all refused until a restart.
///
/// Only while the slot still holds this child, under the slot's lock. A send
/// that finds it exited starts a replacement, and this child's reader can
/// reach here after that — where it would write `completed` over the
/// replacement's running turn.
///
/// Emitted, never logged: a delete may have removed the file, where an append
/// would quietly recreate it.
///
/// Prompts queued behind the dead turn are the exception, and only while the
/// slot still holds this child: they are stranded first, each as a bubble with
/// a failure beside it, the way fx and grok report theirs. Left alone they
/// stayed drawn as pending and the next send dropped them with the `Session`,
/// saying nothing. An emptied slot is a session being deleted or settled,
/// whose log must not be written back.
pub async fn settle_dead_child(
    session_id: &str,
    harness: Harness,
    seq: &Arc<AtomicU64>,
    status: &Arc<Mutex<StatusTracker>>,
    queued: &QueuedMessages,
    why: &str,
    app: &Sink,
) {
    let slot = manager().existing(session_id).await;
    let guard = match &slot {
        Some(slot) => Some(slot.lock().await),
        None => None,
    };
    let held = guard.as_ref().and_then(|g| g.as_ref());
    if held.is_some_and(|s| !Arc::ptr_eq(&s.status, status)) {
        return;
    }
    if held.is_some() {
        strand_queue_on_exit(session_id, harness, queued, seq, app).await;
    }

    let mint = |payload| {
        AgentEvent::mint(session_id.to_string(), harness, seq.fetch_add(1, Relaxed), None, None, payload)
    };
    let next = {
        let mut tracker = status.lock().await;
        let mut closing = Vec::new();
        if !tracker.background_task_ids().is_empty() {
            closing.push(mint(AgentEventPayload::BackgroundTasksChanged { tasks: vec![] }));
        }
        let died_mid_turn = tracker.turn_in_flight();
        if died_mid_turn {
            closing.push(mint(closing_turn("process_exited", Some(why))));
        }
        let mut next = None;
        for event in closing {
            if let Err(err) = app.emit("agent_event", &event) {
                eprintln!("[emit err] {err}");
            }
            tracker.note_tool_call(&event.payload);
            next = tracker.on_event(&event.payload).or(next);
        }
        (next, died_mid_turn)
    };
    let (next, died_mid_turn) = next;
    // A server on its way out leaves the cut turn `in_progress` on the index,
    // which is how the next start knows to resume it (#165); that resume, or
    // a report saying why there is none, stands in for the one below.
    if let Some(next) = next.filter(|_| !exiting()) {
        publish_status(session_id, next, app).await;
    }
    // This close never passes through `ingest_event`, where a bot's child
    // reports; without this the bot would wait on a turn that is over.
    if died_mid_turn {
        forget_turn(session_id);
        if !exiting() {
            crate::notify::note_failure(session_id);
            report(session_id, format!("(the session's process exited mid-turn: {why})"), app);
            crate::notify::crashed(session_id, why, app);
        }
        crate::routines::turn_ended(session_id, None, false, app).await;
    }
}

/// How long a subagent that just finished holds a restart. Claude Code drops
/// it from the task set a few lines before the `init` of the turn it reports
/// in (`multi_turn.jsonl`), and the restart's poll could land between them.
const REPORT_BACK_GRACE: Duration = Duration::from_secs(10);

/// Task kinds that are a shell: Claude Code's `local_bash`, grok's `bash`.
/// Named rather than "anything but a subagent", so a kind first seen tomorrow
/// keeps its task working, which is today's reading.
const SHELL_TASKS: &[&str] = &["local_bash", "bash", "shell"];

/// The descriptions of the tasks in `tasks` that are not shells.
pub fn subagents_of(tasks: &[crate::events::BackgroundTask]) -> Vec<String> {
    tasks.iter().filter(|t| !SHELL_TASKS.contains(&t.task_type.as_str())).map(|t| t.description.clone()).collect()
}

/// One question the serving sweep asks: how many background shells must be
/// found listening, and which turn and task set that was asked of.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ServingAsk {
    pub shells: usize,
    at: (u64, u64),
}

/// How often [`SessionManager::sweep_serving`] looks. A stall is two minutes,
/// so a quarter minute late costs nothing.
const SERVING_EVERY: Duration = Duration::from_secs(15);

/// How long a child may sit with nothing running before [`SessionManager::reap_idle`]
/// stops it.
const IDLE_LIMIT: Duration = Duration::from_secs(15 * 60);

/// How long a send waits out an fx compaction before queueing behind it
/// anyway. One measured 39s at 187K tokens.
const FX_COMPACTION_WAIT_SECS: u32 = 10 * 60;

/// Starts the idle sweep once, with the first child, so only a process that
/// hosts sessions runs one.
fn start_idle_sweep() {
    static STARTED: std::sync::Once = std::sync::Once::new();
    STARTED.call_once(|| {
        tokio::spawn(async {
            let mut tick = tokio::time::interval(Duration::from_secs(60));
            loop {
                tick.tick().await;
                manager().reap_idle(Instant::now()).await;
            }
        });
    });
}

/// Starts the serving sweep once, with the first child, on the sink that child
/// reports through: a process has the one.
fn start_serving_sweep(app: &Sink) {
    static STARTED: std::sync::Once = std::sync::Once::new();
    STARTED.call_once(|| {
        let app = app.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(SERVING_EVERY);
            loop {
                tick.tick().await;
                manager().sweep_serving(&app).await;
                manager().sweep_stuck(Instant::now(), &app).await;
            }
        });
    });
}

/// One session's child, or `None` while it has none. The lock is what orders
/// that session's own sends, stops and replies against each other.
type Slot = Arc<Mutex<Option<Session>>>;

/// **The map's lock is held only to find a slot, never across work.** A send
/// can kill a child, spawn and handshake a new one and run git, which takes
/// seconds — and under one lock for every session, a respawn in one froze Stop,
/// sends and permission replies in all the others for that long.
#[derive(Debug, Default)]
pub struct SessionManager {
    sessions: Mutex<HashMap<String, Slot>>,
}

/// The process's one manager. A static rather than Tauri managed state, so the
/// desktop's commands, the orchestration socket and `wain-serve` all reach the
/// same map without a Tauri app in between.
pub fn manager() -> &'static SessionManager {
    static MANAGER: std::sync::LazyLock<SessionManager> =
        std::sync::LazyLock::new(SessionManager::default);
    &MANAGER
}

/// Refuses a folder that is gone. Spawned there, every harness fails with the
/// OS's bare `No such file or directory`, pinned on the agent's name — read as
/// "claude isn't installed" when the project was what went missing.
async fn require_dir(dir: &str, what: &str) -> Result<()> {
    if tokio::fs::metadata(dir).await.is_ok_and(|m| m.is_dir()) {
        return Ok(());
    }
    bail!("{what} {dir} no longer exists. Restore it, or remove the project from Wain.")
}

/// The live session in a locked slot, or the error every caller answers a dead
/// child with.
fn live<'a>(slot: &'a mut Option<Session>, id: &str) -> Result<&'a mut Session> {
    slot.as_mut().with_context(|| format!("no running session {id}"))
}

/// Sends under way, and whether the server has committed to exiting. See
/// [`SessionManager::close_if_idle`].
static SENDS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
static CLOSING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
use std::sync::atomic::Ordering::SeqCst;

/// Whether a send is under way, which a new session's first is before it
/// joins the map.
pub fn sends_under_way() -> bool {
    SENDS.load(SeqCst) > 0
}

/// One session with something running, as [`SessionManager::activity`] reads it.
#[derive(Debug, Clone, PartialEq)]
pub struct SessionActivity {
    pub session_id: String,
    pub turn: bool,
    /// `(id, kind)` per outstanding background task.
    pub tasks: Vec<(String, String)>,
    /// Its slot was locked, so what runs could not be read: counted as busy.
    pub unknown: bool,
}

/// Set once the server is exiting for good, never reset.
static EXITING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Holds every send from now on, for a server that is exiting regardless.
pub fn hold_sends() {
    EXITING.store(true, SeqCst);
    CLOSING.store(true, SeqCst);
}

/// Whether the server is on its way out, so a child dying now was stopped by
/// the exit rather than failing.
pub fn exiting() -> bool {
    EXITING.load(SeqCst)
}

/// One send counted for its whole length, waiting first while a restart is
/// closing the server — which ends the wait by exiting, or by finding work
/// and reopening.
pub(crate) struct Sending;

impl Sending {
    pub(crate) async fn enter() -> Self {
        loop {
            SENDS.fetch_add(1, SeqCst);
            if !CLOSING.load(SeqCst) {
                return Sending;
            }
            SENDS.fetch_sub(1, SeqCst);
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }
}

impl Drop for Sending {
    fn drop(&mut self) {
        SENDS.fetch_sub(1, SeqCst);
    }
}

impl SessionManager {
    /// This session's slot, made on first use. Slots are never removed: one is
    /// a few words, and removing it under a send still holding it would strand
    /// the child that send puts back.
    async fn slot(&self, id: &str) -> Slot {
        self.sessions.lock().await.entry(id.to_string()).or_default().clone()
    }

    /// The slot only where one exists, so a read of a session never touched
    /// allocates nothing.
    async fn existing(&self, id: &str) -> Option<Slot> {
        self.sessions.lock().await.get(id).cloned()
    }

    /// Whether a child runs for `session_id`, so a fact it read at spawn may be
    /// stale. A slot locked by a send counts: that send may be spawning one.
    pub async fn has_child(&self, session_id: &str) -> bool {
        let Some(slot) = self.existing(session_id).await else { return false };
        slot.try_lock().map_or(true, |guard| guard.is_some())
    }

    /// Commits the server to exiting if nothing holds a restart, background
    /// subagents included while `subagents`, and holds every send from then on
    /// — the process is about to end under it. Counted from a send's start,
    /// since a new session joins the map only once its prompt is out. `SENDS`
    /// goes up before `CLOSING` is read and the reverse here, so one of the two
    /// always sees the other.
    pub async fn close_if_idle(&self, subagents: bool) -> bool {
        CLOSING.store(true, SeqCst);
        if SENDS.load(SeqCst) == 0 && !self.any_restart_hold(subagents).await {
            return true;
        }
        CLOSING.store(false, SeqCst);
        false
    }

    /// Ends every live child the way a settle does, all at once, for a server
    /// on its way out. Unbounded on its own — a stuck send holds its slot —
    /// so the caller bounds it.
    pub async fn stop_all(&self) {
        let slots: Vec<Slot> = self.sessions.lock().await.values().cloned().collect();
        futures_util::future::join_all(slots.into_iter().map(|slot| async move {
            if let Some(session) = slot.lock().await.take() {
                let _ = session.kill().await;
            }
        }))
        .await;
    }

    /// Each session an exit now would cut off, with its subagents: a turn
    /// running, a subagent still out after its turn ended, or prompts still
    /// queued. A slot or tracker
    /// held right now is a send or a stop mid-way, passed over: a turn it
    /// opened is `in_progress` on the index, which the next start reads too.
    pub async fn cut_by_exit(&self) -> Vec<(String, Vec<String>)> {
        let slots: Vec<(String, Slot)> =
            self.sessions.lock().await.iter().map(|(id, slot)| (id.clone(), slot.clone())).collect();
        let mut cut = Vec::new();
        for (id, slot) in slots {
            let Ok(guard) = slot.try_lock() else { continue };
            let Some(session) = guard.as_ref() else { continue };
            let Ok(tracker) = session.status.try_lock() else { continue };
            // A turn that ended as the exit began leaves its queue unflushed,
            // and only a resume sends it.
            let held = session.queued.try_lock().is_ok_and(|q| !q.is_empty());
            if tracker.turn_in_flight() || !tracker.subagents().is_empty() || held {
                cut.push((id, tracker.subagents().to_vec()));
            }
        }
        cut
    }

    /// Whether any session holds a restart off, by
    /// [`StatusTracker::holds_restart`]. A slot locked by a send or a respawn
    /// counts as running.
    async fn any_restart_hold(&self, subagents: bool) -> bool {
        let now = Instant::now();
        let slots: Vec<Slot> = self.sessions.lock().await.values().cloned().collect();
        for slot in slots {
            let Ok(guard) = slot.try_lock() else { return true };
            if let Some(session) = guard.as_ref() {
                let Ok(tracker) = session.status.try_lock() else { return true };
                if tracker.holds_restart(subagents, now) {
                    return true;
                }
            }
        }
        false
    }

    /// What every session here has running, for Wain Cloud's idle report: a
    /// turn, its background tasks, or `unknown` for a slot a send or respawn
    /// holds now, which may be a turn starting. A new session's first send is
    /// not in the map yet; [`sends_under_way`] answers for it.
    pub async fn activity(&self) -> Vec<SessionActivity> {
        let slots: Vec<(String, Slot)> =
            self.sessions.lock().await.iter().map(|(id, slot)| (id.clone(), slot.clone())).collect();
        slots
            .into_iter()
            .filter_map(|(session_id, slot)| {
                let unknown = |session_id| SessionActivity { session_id, turn: false, tasks: Vec::new(), unknown: true };
                let Ok(guard) = slot.try_lock() else { return Some(unknown(session_id)) };
                let session = guard.as_ref()?;
                let Ok(tracker) = session.status.try_lock() else { return Some(unknown(session_id)) };
                let (turn, tasks) = (tracker.turn_in_flight(), tracker.background_tasks());
                (turn || !tasks.is_empty()).then_some(SessionActivity { session_id, turn, tasks, unknown: false })
            })
            .collect()
    }

    /// Whether a `harness` child here is mid-turn, or waits on a card or a
    /// queued prompt. A slot locked now, or a first send not in the map yet,
    /// could be that harness, so either counts.
    pub async fn harness_busy(&self, harness: Harness) -> bool {
        if SENDS.load(SeqCst) > 0 {
            return true;
        }
        let slots: Vec<Slot> = self.sessions.lock().await.values().cloned().collect();
        slots.iter().any(|slot| {
            let Ok(guard) = slot.try_lock() else { return true };
            let Some(session) = guard.as_ref().filter(|s| s.harness == harness) else { return false };
            session.status.try_lock().map_or(true, |t| t.turn_in_flight())
                || !session.pending_permissions.try_lock().is_ok_and(|p| p.is_empty())
                || !session.queued.try_lock().is_ok_and(|q| q.is_empty())
        })
    }

    /// Stops every child idle past [`IDLE_LIMIT`]. Each holds ~250MB doing
    /// nothing, and the next send resumes it as it does after a restart. A slot
    /// or tracker locked right now is busy by definition, so it is skipped.
    async fn reap_idle(&self, now: Instant) {
        let slots: Vec<Slot> = self.sessions.lock().await.values().cloned().collect();
        for slot in slots {
            let Ok(mut guard) = slot.try_lock() else { continue };
            if !guard.as_ref().is_some_and(|s| s.idle_past(now, IDLE_LIMIT)) {
                continue;
            }
            // Plain `kill`, as a respawn does: the next send stands in for one.
            if let Some(session) = guard.take() {
                let _ = session.kill().await;
            }
        }
    }

    /// Asks of every session whose turn is over with only shells behind it
    /// whether those shells are all servers, and tells clients where the
    /// answer moved. One process scan covers every session, and none runs while
    /// no session asks. A slot or tracker locked now is skipped, as
    /// [`Self::reap_idle`] does: the next tick catches it.
    async fn sweep_serving(&self, app: &Sink) {
        let slots: Vec<(String, Slot)> =
            self.sessions.lock().await.iter().map(|(id, s)| (id.clone(), s.clone())).collect();
        let mut asks = Vec::new();
        for (id, slot) in slots {
            let Ok(guard) = slot.try_lock() else { continue };
            let Some(session) = guard.as_ref() else { continue };
            let Some(root) = session.child.id() else { continue };
            let Ok(tracker) = session.status.try_lock() else { continue };
            if let Some(ask) = tracker.serving_question() {
                asks.push((id, session.status.clone(), root, ask));
            }
        }
        if asks.is_empty() {
            return;
        }
        let roots: Vec<(u32, usize)> = asks.iter().map(|(_, _, root, ask)| (*root, ask.shells)).collect();
        let verdicts = tokio::task::spawn_blocking(move || crate::local_servers::serving(&roots))
            .await
            .unwrap_or_default();
        for ((id, status, _, ask), ports) in asks.into_iter().zip(verdicts) {
            let mut tracker = status.lock().await;
            if !tracker.set_serving(ask, ports.clone()) {
                continue;
            }
            drop(tracker);
            if let Err(e) = app.emit("session_serving", &SessionServingEvent { session_id: id, ports }) {
                eprintln!("[serving emit err] {e}");
            }
        }
    }

    /// Tells the reader of a turn that has run with nothing happening for
    /// [`crate::notify::STUCK_AFTER`] and no command it is visibly waiting on
    /// (row 11), once per turn. Locked slots are skipped till the next tick.
    async fn sweep_stuck(&self, now: Instant, app: &Sink) {
        let slots: Vec<(String, Slot)> =
            self.sessions.lock().await.iter().map(|(id, s)| (id.clone(), s.clone())).collect();
        for (id, slot) in slots {
            let Ok(guard) = slot.try_lock() else { continue };
            let Some(session) = guard.as_ref() else { continue };
            let Ok(mut tracker) = session.status.try_lock() else { continue };
            if tracker.stuck(now, crate::notify::STUCK_AFTER).is_some() {
                crate::notify::raise(
                    &id,
                    crate::notify::AlertKind::Failures,
                    "Stuck",
                    Some("Nothing has happened in its turn for 15 minutes".into()),
                    None,
                    app,
                );
            }
        }
    }

    /// Takes the live child out, leaving the slot empty for the next send.
    async fn take(&self, id: &str) -> Option<Session> {
        self.existing(id).await?.lock().await.take()
    }

    /// Stops a session's child the way the idle reaper does, leaving the
    /// session as one that resumes on its next send.
    pub async fn stop(&self, id: &str) {
        if let Some(session) = self.take(id).await {
            let _ = session.kill().await;
        }
    }

    /// Persists a Codex picker choice between turns, including a return to Auto.
    pub async fn set_codex_approval(
        &self, session_id: &str, choice: Option<bool>, app: &Sink,
    ) -> Result<()> {
        let slot = self.slot(session_id).await;
        let guard = slot.lock().await;
        if let Some(session) = guard.as_ref() {
            if choice.is_some() && session.status.lock().await.turn_in_flight() {
                bail!("Permission can't be changed mid-turn.");
            }
        }
        let item = get_session_index_item(session_id).await?.context("Session not found")?;
        if item.harness != Harness::Codex {
            bail!("Automatic approval review is only available for Codex.");
        }
        let selected = if let Some(review) = choice {
            let options = crate::harness::codex::approval_options_for(&item.cwd, review).await?;
            let available = if review { options.reviewing } else { options.auto_allowed };
            if !available || options.effective != Some(ApprovalPolicy::Auto) {
                bail!("{}", options.reason.as_deref().unwrap_or("The host couldn't confirm that Codex permission setting."));
            }
            Some((review, options))
        } else {
            None
        };
        if let Some(item) = crate::store::edit_codex_approval(session_id, |approval, mode| {
            if let Some((review, options)) = selected {
                approval.review = Some(review);
                approval.effective = options.effective;
                approval.reviewing = options.reviewing;
                approval.reason = options.reason;
                *mode = ApprovalPolicy::Auto;
            }
            approval.notice = false;
        }).await? {
            app.emit(crate::orchestration::SESSION_CHANGED, &item).ok();
        }
        Ok(())
    }

    /// Routes a prompt to a session: spawns a new child, reuses a live one, or
    /// respawns via `--resume` when the id is known but its process is gone.
    pub async fn send_msg(
        &self,
        session_id: &str,
        prompt: &str,
        // Absolute paths of what the composer had attached. Re-read here rather
        // than uploaded: the frontend holds a thumbnail, not bytes.
        attachment_paths: &[String],
        // Issues named outright rather than tagged in the text. `wain new
        // --issue` is the only caller: the app sends none, since nothing in it
        // starts a session against a row. Merged with the prompt's own `#` tags,
        // which is why one list arrives here and not two — and naming an issue
        // here is what *links* it, where a tag in the text only mentions.
        issue_ids: &[String],
        harness: Harness,
        model: ModelId,
        effort: Option<Effort>,
        permission_mode: ApprovalPolicy,
        // The composer's fast-mode pick. Where a harness cannot honour it this
        // is clamped rather than obeyed — see `fast` below — so what reaches
        // the index is always what the child was actually told.
        fast: bool,
        cwd: &str,
        // Recorded, not acted on: the picker checks the branch out when the
        // user picks it, so by here the tree is already on it.
        branch: Option<&str>,
        use_worktree: bool,
        worktree_name: Option<&str>,
        // Where the worktree starts from, already resolved by the caller — the
        // orchestration socket turns a session id into a branch, and nothing
        // below here knows sessions. `None`, or the default branch picked, is
        // the ordinary case and hands the tree to `claude -w`, which forks it
        // from `origin/<default>`.
        base: Option<&git::Base>,
        is_new_session: bool,
        // Set only for a session created over the orchestration socket. The
        // composer never has one, and it is recorded rather than acted on —
        // the depth cap reads it back off the index on the *next* create.
        parent_session_id: Option<&str>,
        // Kept out of the sidebar, surfacing only as cards beside the parent. Only the
        // orchestration socket sets it, and only with a parent.
        hidden: bool,
        // A title the caller already knows, set and locked now so none is
        // generated. Only `wain session new --title` names one.
        title: Option<&str>,
        // The session that relayed this prompt, for a message arriving over the
        // orchestration socket. `None` everywhere else: the composer's prompts
        // are the user's own, and a `user_message` with a sender is drawn
        // differently.
        from: Option<MessageSender>,
        // The client's device, and in a bot's chat its time, named to the agent
        // beside the prompt. Only the `send_msg` command sets it: a relay, a
        // routine or Wain's own prompt was typed on nothing.
        origin: Option<Origin>,
        // Set by the auto-continue timer alone: the schedule it fires for. It
        // is claimed under this session's lock below, the lock a user's send
        // holds while it drops the schedule, so whichever goes first wins and
        // a prompt of theirs is never followed by a stale `continue`.
        claim_continue: Option<&str>,
        codex_auto_review: Option<bool>,
        app: &Sink,
    ) -> Result<SendOutcome> {
        let _admission = crate::cloud_retirement::admit().await?;
        #[cfg(any(feature = "serve", feature = "desktop"))]
        let cloud = crate::cloud_pause::before_send((origin.is_some() || crate::cloud_pause::is_client_send()) && !is_new_session).await?;
        #[cfg(any(feature = "serve", feature = "desktop"))]
        if cloud.scheduled() {
            if is_new_session || claim_continue.is_some() {
                bail!("The Cloud machine has a scheduled pause.");
            }
            let slot = self.slot(session_id).await;
            let guard = slot.lock().await;
            let Some(session) = guard.as_ref() else { bail!("The Cloud machine has a scheduled pause.") };
            let issues = get_session_index_item(session_id).await?.map(|item| item.issues).unwrap_or_default();
            let queued = session.queue_msg(prompt, attachment_paths, &[], from, origin, app).await?;
            return Ok(SendOutcome { queued: Some(queued), issues, ..Default::default() });
        }
        let _counted = Sending::enter().await;
        // A task moves agent only through `switch_agent`, ahead of the send
        // that picked it. A caller that read the index before a move (a relay,
        // the auto-continue timer) sends on what the task runs now instead of
        // moving it back.
        let moved = match is_new_session {
            true => None,
            false => get_session_index_item(session_id).await?.filter(|i| i.harness != harness),
        };
        let (harness, model, effort, mut permission_mode, fast) = match moved {
            Some(i) => (i.harness, i.model, i.effort, i.permission_mode, i.fast),
            None => (harness, model, effort, permission_mode, fast),
        };
        let model_spec = runnable_model_spec(harness, &model).await?;

        let effort = model_spec
            .as_ref()
            .and_then(|spec| resolve_effort(spec, effort));

        // Clamped to what this harness *and this model* have a route to, and
        // clamped **here** so the index records what the child was told rather
        // than what was asked for. A `true` sitting on an entry that cannot
        // honour it is not a cosmetic lie: it draws a lit switch over a session
        // running at ordinary speed, and `wain new` hands it down to every
        // same-harness child the session spawns.
        //
        // Both halves are needed and the composer is not one of them. It runs
        // the same narrowing in `fastFor`, but `wain new --fast --model haiku`
        // never goes near it — the orchestration socket reaches this function
        // directly, which is the whole reason the rule is restated on this side.
        //
        // `None` means no model was named at all, since a model that *is* named
        // and cannot run here already bailed above. fx is the one harness where
        // that is ordinary and still fast: it applies fast mode per model itself
        // and publishes no list of which, so "let fx decide" is as able to run
        // fast as any named model. `standsWithNoModel` in `fastMode.ts` is the
        // same reading, stated there because neither side can call the other.
        let fast = fast
            && harness.caps().fast_mode.offered()
            && model_spec
                .as_ref()
                .map_or(harness == Harness::Fx, |spec| spec.supports_fast);

        // Resolved once for every path below — created, live, queued and
        // resumed alike — so a `#DRA-53` means the same thing whichever one the
        // prompt takes. The prompt comes back with any *named* issue appended as
        // a tag, so from here `prompt` is what the model will actually be given
        // and the transcript will actually draw. Best effort by design: an
        // unreachable tracker leaves the text as it was and costs nothing else.
        //
        // Two lists, and the split is the point: `mentioned` rides the prompt
        // event so the tag draws as a button, `linked` is written onto the
        // session and holds only what a caller named outright. See
        // [`issues::expand_tags`].
        let expanded = issues::expand_tags(prompt, issue_ids).await;
        let prompt = expanded.prompt.as_str();
        let issues = &expanded.mentioned;
        let linked_issues = &expanded.linked;

        // No child has ever run for it, so a send would resume nothing.
        if !is_new_session && crate::cloud_held::holds(session_id) {
            bail!("This task hasn't started: it waits for the user to sign its agent in on its Cloud machine, or add an API key.");
        }
        // A send into a chat whose prompt cache has gone cold compacts first
        // (#515), ahead of the lifecycle lock below — the compaction's own
        // send takes that lock, and this wait holds none. A restart's resume
        // and a bare `/compact` are not sends into a cold chat in this sense.
        if !is_new_session
            && claim_continue.is_none()
            && !crate::bots::compact::is_compact(prompt, attachment_paths)
        {
            self.compact_first_if_cold(session_id, app).await;
        }
        let _lifecycle = crate::session_processes::lock(session_id).await;
        let mut fallback_clear = false;
        if !is_new_session {
            let item = get_session_index_item(session_id).await?.context("Session not found")?;
            if item.archived {
                bail!("This session is settled. Unsettle it to send a message.");
            }
            // A fallback stance recorded on an unverified OpenCode host
            // (#420) restores the request once the host honors delivered
            // config again — but only while the pick still matches what was
            // recorded: a newer explicit pick supersedes the fallback.
            // Clearing waits until the spawn lands, so a rejected send
            // cannot erase the requested stance.
            if harness == Harness::OpenCode {
                if let Some(requested) = item.fallback_from {
                    if permission_mode != item.permission_mode {
                        fallback_clear = true;
                    } else {
                        let version = crate::binpath::opencode_version_tuple().await;
                        // v1 honors delivered config; on v2 only the 2.4.x
                        // line is verified to. Unread (0,0,0) never restores.
                        let honoring = version.0 == 1
                            || ((2, 4, 0) <= version && version < (2, 5, 0));
                        if honoring {
                            permission_mode = requested;
                            fallback_clear = true;
                        }
                    }
                }
            }
        }
        if is_new_session {
            // Refused before anything is written, and that ordering is the
            // whole of it. The index entry lands before spawn on purpose, so a
            // session failing for a reason we could not predict is still
            // visible in the sidebar — but a missing CLI is predictable, and
            // taken through that path it leaves an empty row pointing at an
            // agent that can never start, which every retry fails against
            // identically.
            //
            // Refusing here instead means there is nothing to delete and
            // nothing to select: the composer never unmounts, `useDraft` still
            // holds the text under the new-task key, and retry is pressing send
            // again once the CLI is installed.
            if !crate::binpath::agent_available(harness).await {
                bail!(
                    "{} isn't installed. {}, then send again.",
                    harness.label(),
                    harness.install_advice(),
                );
            }
            // An agent a Wain Cloud machine can't sign in is predictable the
            // same way (#257): no key in use and not signed in here.
            if let Some(line) = crate::cloud_agents::refusal(harness).await {
                bail!("{line}");
            }
            require_dir(cwd, "The project folder").await?;
            // A bot whose chat opens on a welcome has it logged ahead of this
            // first prompt; marked here, where "first" is known for certain.
            // An agent switch is marked here too, for the hand-over.
            crate::bots::mark_new_chat(session_id, cwd, harness).await;

            // Only Claude Code's `-w` makes its own tree. For everything else
            // the tree has to be one Wain makes — the same route `--from`
            // already takes, started where the CLI would have started it.
            // Without this the tree is never created, and the session bails
            // inside `Session::init` with its row already in the index: a
            // sidebar row pointing at a directory that never existed and can
            // never start. `HEAD` where there is no remote, matching what the
            // CLI itself falls back to when the fetch fails.
            //
            // The default branch picked by name is no base at all: it starts
            // from `origin/<default>` as an unpicked one does.
            //
            // Fetched for `-w` too, though the CLI fetches again: the baseline
            // below is read before the child starts, and read off a stale
            // `origin/<default>` it counts every newer upstream commit as the
            // first turn's work.
            let base = match base {
                Some(git::Base::Branch(b)) if git::is_default_branch(cwd, b).await => None,
                other => other,
            };
            let default_base = match (use_worktree, base) {
                (true, None) => git::fetched_default_base(cwd).await,
                _ => None,
            };
            let resolved_base = match (harness.caps().creates_own_worktree, use_worktree, base) {
                (false, true, None) => Some(git::Base::Fork(default_base.unwrap_or_else(|| "HEAD".into()))),
                _ => None,
            };
            let base = base.or(resolved_base.as_ref());

            let worktree_name = if use_worktree {
                Some(resolve_unclaimed_worktree_name(cwd, worktree_name).await?)
            } else {
                None
            };

            let session_cwd = match &worktree_name {
                Some(name) => worktree_path(cwd, name),
                None => cwd.to_string(),
            };

            // Read back rather than taken from the caller: the picker sends
            // `None` when the user didn't touch it, and the repo is still on
            // some branch worth recording. Non-repos report `None` and stay that
            // way.
            //
            // Ahead of the worktree below, though it reads the project root and
            // `worktree add` never moves that HEAD: it is one more fallible step
            // that would otherwise sit inside the window the rollback has to
            // cover, and the shortest window is the one least able to go wrong.
            let branch = match branch {
                Some(b) => Some(b.to_string()),
                None => git::head_branch(cwd).await,
            };

            // A base ref is the one case Wain makes the tree itself. The harness
            // cannot be told where to fork from — `-w` resolves the default
            // branch and fetches `origin/<it>`, and its flag surface exposes no
            // base at all — so the tree is created here and the child is spawned
            // *into* it with no `-w`. Refused for a session with no worktree,
            // which would mean checking a ref out over whatever the reader has
            // in the project root.
            //
            // Ahead of the index write, unlike the spawn below: a base git
            // cannot resolve has left nothing behind at all and the caller is
            // getting the error.
            // The branch a tree on an existing branch is on, and for one left
            // detached, the line telling its agent how to push.
            let tree = match (base, &worktree_name) {
                (Some(git::Base::Pr(head)), Some(name)) => {
                    // `start_pr_session` already put the push line in the prompt.
                    git::create_worktree_on_branch(cwd, name, head).await?;
                    Some((Some(head.branch.clone()), None))
                }
                (Some(git::Base::Branch(branch)), Some(name)) => {
                    let made = git::create_worktree_from_branch(cwd, name, branch).await?;
                    let push = match made {
                        git::PrTree::Detached => Some(detached_push_line(cwd, branch).await),
                        git::PrTree::OnBranch => None,
                    };
                    Some((Some(branch.clone()), push))
                }
                (Some(git::Base::Fork(base)), Some(name)) => {
                    git::create_worktree(cwd, name, base).await?;
                    Some((None, None))
                }
                (Some(_), None) => bail!("a base needs a worktree to check it out into"),
                (None, _) => None,
            };
            let owned_worktree = tree.is_some();

            // Indexed before the process spawns, so a session that fails to
            // start is still visible rather than vanishing without a trace.
            let mut item = SessionIndexItem::new(
                session_id,
                harness,
                &session_cwd,
                cwd,
                worktree_name.as_deref(),
                branch.as_deref(),
                prompt,
                model,
                effort,
                permission_mode,
                fast,
                parent_session_id,
            );
            if let Some(approval) = &mut item.codex_approval {
                approval.review = Some(codex_auto_review.unwrap_or(true));
            }
            // A tree on an existing branch is on that branch, not
            // `worktree-<name>`, even detached, and the record is what every
            // reader of a session's branch goes by.
            let push_line = match tree {
                Some((on_branch, push)) => {
                    if on_branch.is_some() {
                        item.branch = on_branch;
                    }
                    push
                }
                None => None,
            };
            // Written with the entry rather than linked after it: the row
            // appears before the child spawns, and a tab that arrived a beat
            // later would be one more thing moving while the first turn starts.
            item.issues = linked_issues.clone();
            item.hidden = hidden;
            // In the entry's first write, or a client reading the index between
            // two writes would take the run for the bot's chat.
            item.routine_run = crate::routines::pending_run(session_id);
            let title = title.map(str::trim).filter(|t| !t.is_empty());
            if let Some(title) = title {
                item.title = title.to_string();
                item.title_locked = true;
            }

            // Preserve the checkout if the index write cannot establish its session.
            append_session_index_item(item.clone()).await?;

            // Reported here rather than at the top of this block, where the
            // harness is already known: everything between the two can still
            // fail, and a session counted before its row exists is a start that
            // never happened. Which harness and model people actually reach for
            // is the question this answers — nothing about the prompt, which is
            // the reader's own text and never leaves the machine.
            // Read off the index entry rather than the arguments, which the
            // build above has already consumed — and which is the better source
            // anyway: this reports what was actually written down. Skipped for
            // a remote reader's app, which reports the session itself.
            if !crate::analytics::client_counts() {
                crate::analytics::session_started(&item);
            }

            // The snapshot can return the indexed title while generation runs.
            if title.is_none() {
                crate::title::spawn_title_generation(session_id, harness, prompt, app);
            }

            // Taken before the child exists, so nothing it does can end up
            // inside its own baseline. A worktree the CLI has yet to create has
            // no directory to snapshot, so that case resolves the fork point the
            // tree will start from instead — slightly approximate, since the CLI
            // fetches `origin/<default>` again and an upstream commit landing
            // since the fetch above would read as this turn's work. A tree created above has
            // none of that: it is on disk and clean, so its snapshot is exact.
            let baseline = match (owned_worktree, worktree_name.is_some()) {
                (false, true) => git::base_ref_tree(cwd).await,
                _ => git::snapshot_tree(&session_cwd).await,
            };

            // A tree we made is a directory that already exists and a checkout
            // already on the right commit, so the child starts in it and is told
            // nothing about worktrees at all. Every other creation spawns at the
            // project root, because the directory `-w` is about to make cannot
            // be `chdir`ed into before it exists.
            let (spawn_cwd, spawn_worktree) = if owned_worktree {
                (session_cwd.as_str(), None)
            } else {
                (cwd, worktree_name.as_deref())
            };

            let mut session = Session::init(
                session_id,
                harness,
                model_spec.as_ref(),
                effort,
                permission_mode,
                fast,
                spawn_cwd,
                &session_cwd,
                spawn_worktree,
                is_new_session,
                None,
                app,
            )
            .await?;
            // As on the respawn path: a harness-may-run-a-different-stance
            // fallback (OpenCode 2 Manual→Auto, #420) must reach the index
            // the snapshot is built from, or the row keeps naming Manual.
            if session.permission_mode != permission_mode {
                let written = async {
                    // Marker first: a failure between the writes then leaves
                    // the old mode beside its own fallback, never Bypass
                    // with no way back.
                    crate::store::set_fallback_from(session_id, Some(permission_mode)).await?;
                    record_picks(
                        session_id,
                        session.model.clone(),
                        effort,
                        session.permission_mode,
                        fast,
                        app,
                    )
                    .await?;
                    Ok::<(), anyhow::Error>(())
                }
                .await;
                if let Err(error) = written {
                    // Unregistered child: nothing can reach it again, so the
                    // whole tree goes rather than leaking the process.
                    let _ = session.kill_tree().await;
                    return Err(error);
                }
            }
            // After the title and the index's first-prompt reading, which
            // describe the reader's words, not how the tree pushes.
            let sent = match &push_line {
                Some(line) => format!("{prompt}\n\n{line}"),
                None => prompt.to_string(),
            };
            if let Err(error) = session
                .send_msg(&sent, attachment_paths, issues, baseline, from, origin, app)
                .await
            {
                // Nothing has this session yet — it is inserted below — so
                // returning here is the last anything can reach that child, and
                // a `Child` is not reaped on drop. Reachable with the child
                // alive and well on Codex, where the send is a request the
                // server can refuse or leave unanswered.
                //
                // The whole tree, unlike the respawn below, which wants the dev
                // server it started to outlive it: nothing can reach *this*
                // child again, so an MCP server it got as far as spawning has
                // no owner left. The same reading `grok::open_session` takes of
                // an agent left half-started.
                let _ = session.kill_tree().await;
                return Err(error);
            }
            // The prompt event is synthesized by `send_msg`, so read the log
            // back rather than returning empty — otherwise the frontend's first
            // render drops the user's own message.
            let events = list_session_events(session_id).await?;
            let item = get_session_index_item(session_id).await?.unwrap_or(item);
            *self.slot(session_id).await.lock().await = Some(session);

            // Returned so the frontend learns the resolved worktree name and
            // the backend-truncated title rather than guessing either.
            return Ok(SendOutcome {
                issues: item.issues.clone(),
                snapshot: Some(SessionSnapshot {
                    index_item: item,
                    events,
                    older_before: None,
                    lite: false,
                }),
                queued: None,
            });
        }

        // This session's lock alone, held across the kill, spawn and git below
        // so two sends to one session cannot both respawn it — while every other
        // session's Stop and send carry on.
        let slot = self.slot(session_id).await;
        let mut slot_guard = slot.lock().await;

        let codex_review = if harness == Harness::Codex {
            get_session_index_item(session_id).await?.and_then(|item| item.codex_approval)
                .and_then(|approval| approval.review).unwrap_or(true)
        } else {
            false
        };

        // A child that exited on its own still sits in the slot, and writing to
        // it fails. Dropped here, so this send resumes it like any idle session.
        if slot_guard.as_ref().is_some_and(|s| s.stdin.interrupted_opencode_input()) {
            if let Some(s) = slot_guard.take() {
                preserve_queue_for_resume(session_id, &s.queued).await;
                tokio::spawn(s.kill());
            }
        }
        drop_exited(&mut slot_guard, app).await;

        // A send landing while an fx compaction runs waits it out, so it never
        // queues onto the compacting child: that child compacts again before
        // every request past a tenth of the window, which would cost a real
        // turn its own context. Unlocked while it waits, as the compaction's
        // close may need the slot.
        let fx_compact =
            harness == Harness::Fx && !is_new_session && crate::bots::compact::is_compact(prompt, attachment_paths);
        for _ in 0..FX_COMPACTION_WAIT_SECS {
            let compacting = match slot_guard.as_ref() {
                Some(s) if !fx_compact && matches!(&s.stdin, Transport::Fx(fx) if fx.compacts()) => s.status.clone(),
                _ => break,
            };
            if !compacting.lock().await.turn_in_flight() {
                break;
            }
            drop(slot_guard);
            tokio::time::sleep(Duration::from_secs(1)).await;
            slot_guard = slot.lock().await;
            drop_exited(&mut slot_guard, app).await;
        }

        // This send is a restart's resume, which goes ahead of the queue the
        // restart left: that queue waited behind the turn the resume carries on.
        let mut resuming = false;
        if let Some(at) = claim_continue {
            let Some((item, send, cut)) = crate::store::take_continue_at(session_id, at).await? else {
                return Ok(SendOutcome::default());
            };
            app.emit(crate::orchestration::SESSION_CHANGED, &item).ok();
            if !send {
                return Ok(SendOutcome::default());
            }
            // A resume or a continue carries on a turn, and its end is for
            // whoever started that one (#224).
            crate::notify::carry_on(session_id).await;
            // The line goes in under this lock, after the claim, so it never
            // names a resume a send of the reader's beat. The prompt is
            // Wain's own, which no client draws.
            if let Some(cut) = cut {
                resuming = true;
                crate::bots::mark_wain_prompt(session_id, prompt);
                let seq = match slot_guard.as_ref() {
                    Some(s) => s.seq.fetch_add(1, Relaxed),
                    None => next_seq_by_session_id(session_id).await?,
                };
                crate::restart::log_line(session_id, harness, seq, crate::events::CutOutcome::Resumed, &cut, app).await;
            }
        }

        refuse_send(get_session_index_item(session_id).await?.as_ref(), harness)?;
        // An idle child whose first turn since a switch ended before it said
        // anything may have dropped that prompt, and the replay with it. A
        // spawn below asks the same itself.
        if let Some(s) = slot_guard.as_ref() {
            if !s.status.lock().await.turn_in_flight() {
                if let Some(item) = get_session_index_item(session_id).await? {
                    crate::bots::mark_switch_if_unanswered(&item).await;
                }
            }
        }

        // Decided here rather than by the caller: the frontend's own `busy` is
        // optimistic, and this is the only reading taken on the same lock the
        // write goes out under.
        // Three readings, not one, because the questions below differ: whether
        // anything is working at all decides that the child must not be
        // replaced, while only an open model call means this prompt has a turn
        // to be folded into.
        let (busy, turn_in_flight, tool_in_flight, auth_failed) =
            match slot_guard.as_ref() {
                Some(s) => {
                    let tracker = s.status.lock().await;
                    (
                        tracker.has_outstanding_work(),
                        tracker.turn_in_flight(),
                        tracker.tool_in_flight(),
                        tracker.auth_failed(),
                    )
                }
                None => (false, false, false, false),
            };

        // Effort is fixed at spawn — the CLI has no `set_effort` control request
        // — so changing it means replacing the child. Resuming by id keeps the
        // conversation, and the log continues from the persisted seq.
        //
        // Never while anything runs, which is the *wider* reading on purpose:
        // the kill would destroy not just a turn in flight but every background
        // task the child is still carrying. The index still records the pick
        // below, so the next idle send is what respawns.
        //
        // A login that ran out is the other reason, and it is not a setting at
        // all — see [`respawn_needed`], which is where the two part company.
        let settings_changed = slot_guard.as_ref().is_some_and(|s| {
            let caps = s.harness.caps();

            (matches!(&s.stdin, Transport::Rpc(thread) if
                s.permission_mode != permission_mode
                || (permission_mode == ApprovalPolicy::Auto
                    && (thread.requested_review != codex_review || s.model != model))))
                || (s.effort != effort && !caps.applies_effort_in_place)
                || (s.model != model && !caps.applies_model_in_place)
                || (s.permission_mode != permission_mode
                    && !stance_in_place(s.harness, s.launch_stance, permission_mode))
            // No fast-mode arm: every harness that has one moves a running
            // child, so a pick never replaces anything.
        });

        // Codex, pi and fx compact through a call of their own
        // (`deliver_prompt`), which would abort or be refused inside a running
        // turn, so none is steered or queued into one. fx's also replaces the
        // child (`fx::compact`), so it waits on background tasks too: a
        // `/compact` and the send after it each swap the child for the other
        // kind, under the same idle rule as a setting.
        let own_compact = fx_compact
            || (matches!(harness, Harness::Codex | Harness::Pi)
                && crate::bots::compact::is_compact(prompt, attachment_paths));
        // pi alone held rather than refused (#532): a mid-turn `/compact`
        // queues behind the turn like any other prompt and compacts at its
        // end, instead of erroring here or reaching the model as text
        // through the steering queue below.
        let pi_compact = harness == Harness::Pi
            && crate::bots::compact::is_compact(prompt, attachment_paths);
        if own_compact && !pi_compact && (turn_in_flight || (fx_compact && busy)) {
            let tasks = if fx_compact { " or background task" } else { "" };
            bail!("{} can compact only once this task is idle, with no turn{tasks} running.", harness.label());
        }
        let swap_fx = slot_guard
            .as_ref()
            .is_some_and(|s| matches!(&s.stdin, Transport::Fx(fx) if fx.compacts() != fx_compact));

        if respawn_needed(auth_failed, turn_in_flight, busy, settings_changed || swap_fx) {
            if let Some(s) = slot_guard.take() {
                s.kill().await?;
            }
        }
        // Cleared on every other fx send, so a compaction that failed before its
        // spawn leaves no ordinary send a compacting child.
        if harness == Harness::Fx {
            crate::harness::fx::compact_on_next_spawn(session_id, fx_compact && slot_guard.is_none());
        }

        // The caller's `cwd` is a hint for a new session only. From here on the
        // recorded one wins: with a project picker the two can disagree, and
        // resuming in the wrong directory is both silent and destructive. It is
        // also where the baseline gets snapshotted, so a stale value would
        // diff the wrong tree.
        let indexed = get_session_index_item(session_id).await?;
        let session_cwd = match &indexed {
            Some(item) => item.cwd.clone(),
            None => cwd.to_string(),
        };
        // A fork into a new worktree has no folder until this send makes one,
        // further down; only its project has to be there already.
        match indexed.as_ref().filter(|i| i.fork_from.is_some() && i.worktree_name.is_some()) {
            Some(unmade) => require_dir(&unmade.project_path, "The project folder").await?,
            None => require_dir(&session_cwd, "This session's folder").await?,
        }

        // Recorded before the prompt goes out, and before the queue branch
        // below returns: a tag on a prompt held behind a running turn still
        // says what the session is about, and the panel's tab should not wait
        // on a boundary to appear. Failures are logged and dropped — the link
        // is a record, and losing one must not cost the send.
        //
        // What each write answered with is kept, because that is what goes back
        // to the frontend: re-tagging *replaces* an entry rather than appending
        // one, so the list as written is not something the caller could work out
        // from `issues` alone. A session nothing was tagged on answers with the
        // links it already had, so every path can report the same fact.
        let mut linked = indexed
            .as_ref()
            .map(|item| item.issues.clone())
            .unwrap_or_default();
        for issue in linked_issues {
            match link_session_issue(session_id, issue.clone()).await {
                Ok(next) => linked = next,
                Err(e) => eprintln!("[issue link err] {e:#}"),
            }
        }

        if let Some(s) = slot_guard.as_mut() {
            // A turn-end flush may have moved an fx child off the settings this
            // record holds; catch up before anything is compared against it.
            if let Transport::Fx(fx) = &s.stdin {
                if let Some(landed) = fx.take_applied() {
                    if let Some(model) = landed.model {
                        s.model = model;
                    }
                    if let Some(effort) = landed.effort {
                        s.effort = Some(effort);
                    }
                    if let Some(mode) = landed.mode {
                        s.permission_mode = mode;
                    }
                    if let Some(fast) = landed.fast {
                        s.fast = fast;
                    }
                }
            }

            // An index model this record doesn't hold was written by a refusal's
            // fallback: the CLI moved itself. What the child runs is no longer
            // known here, so the record is cleared and the pick below goes out
            // whatever it is — under this lock, so no ordering can lose it.
            if s.harness == Harness::ClaudeCode && indexed.as_ref().is_some_and(|i| i.model != s.model) {
                s.model = ModelId::default();
            }

            if !turn_in_flight && settings_changed && busy && matches!(s.stdin, Transport::Rpc(_)) {
                bail!("The new Codex permission setting takes effect once background work finishes.");
            }

            // Before the send, so the index reflects intent even if writing to
            // the child fails — the prompt event is persisted ahead of stdin too.
            record_picks(session_id, model.clone(), effort, permission_mode, fast, app).await?;

            // Mid-turn only where the harness takes a live control while a
            // model call is open, verified against each CLI: Claude Code's and
            // pi's next call inside the turn runs on the new model, and grok
            // and OpenCode take the option. fx refuses ("Prompt already in progress"), so
            // its pick is deferred to the flush that opens the queued turn.
            // Codex steers a queued prompt into the running turn and ignores
            // its model, so nothing can move it — the composer locks those
            // controls mid-turn instead.
            let applied = !turn_in_flight
                || matches!(s.harness, Harness::ClaudeCode | Harness::Grok | Harness::Pi | Harness::OpenCode);
            if applied {
                apply_live_controls(s, session_id, &model, model_spec.as_ref(), effort, permission_mode, fast, app)
                    .await?;
            }

            // A model call is open, so this prompt is held rather than sent. The
            // live controls above have already gone out where the harness takes
            // them mid-turn; elsewhere the index has the pick for the next idle
            // send.
            //
            // Gated on the turn, not on `busy`: a session holding a background
            // task reads busy with its main thread idle, and queueing there left
            // the prompt waiting on a boundary that task would never produce.
            if turn_in_flight {
                // A pi `/compact` mid-turn waits in Wain's queue for the
                // turn's end, where the flush routes it to pi's own
                // compaction (#532). Queued under the status lock like the
                // fx branch below, so a turn ending here cannot strand it;
                // `None` means the turn already ended and the idle send
                // below takes it.
                if pi_compact {
                    if let Some(queued) = s
                        .queue_if_in_flight(prompt, attachment_paths, issues, from.clone(), origin.clone(), app)
                        .await?
                    {
                        return Ok(SendOutcome {
                            snapshot: None,
                            queued: Some(queued),
                            issues: linked,
                        });
                    }
                }

                // A tool is running, so the CLI's next injection point — that
                // tool's result — is still ahead, and writing now is what lands
                // the prompt on it. Holding for the `tool_call_completed` this
                // app can see would miss it: the CLI dispatches the next model
                // call within a few milliseconds of emitting the result line, so
                // the prompt would sit in its buffer through another whole tool
                // call before being read. Measured, and the reason this branch
                // exists rather than one uniform hold.
                //
                // The cost is that there is no window to cancel in — which the
                // UI states by itself, since a prompt written straight through
                // draws no pending row and so offers no Esc.
                // pi and grok each hold a steering queue of their own and
                // drain it at the next boundary inside the run, so there is
                // nothing for Wain's queue to do here and no boundary for it to
                // race for — whether or not a tool happens to be running now.
                if s.stdin.steers() && !pi_compact {
                    s.steer(prompt, attachment_paths, issues, from, origin, app).await?;
                    return Ok(SendOutcome {
                        issues: linked,
                        ..Default::default()
                    });
                }

                // fx has no injection point at all: `session/prompt` blocks for
                // the turn and a second one written meanwhile takes over the one
                // id the read loop settles the turn on, so the first is never
                // closed. It queues to the turn's end, whatever is running — and
                // the decision is atomic with the turn-end reservation, so a
                // completion cannot slip between the check and the enqueue.
                // `None` means the turn ended under this read: fall through and
                // start a new one.
                if s.stdin.one_prompt_per_turn() {
                    // Deferred before the enqueue, so the flush that drains this
                    // prompt finds it under the same locks. The whole pick rather
                    // than what differs from the `Session`: a flush still out
                    // can move the child after this comparison, and a repeat is a
                    // request fx answers without complaint.
                    if let (false, Transport::Fx(fx)) = (applied, &s.stdin) {
                        fx.defer_controls(DeferredControls {
                            model: model_spec.clone(),
                            effort,
                            mode: permission_mode,
                            fast,
                        });
                    }
                    if let Some(queued) = s
                        .queue_if_in_flight(prompt, attachment_paths, issues, from.clone(), origin.clone(), app)
                        .await?
                    {
                        return Ok(SendOutcome {
                            snapshot: None,
                            queued: Some(queued),
                            issues: linked,
                        });
                    }
                    // The turn ended under the read, so this send opens the next
                    // one itself and can apply its settings the ordinary way.
                    if !applied {
                        if let Transport::Fx(fx) = &s.stdin {
                            fx.take_deferred();
                        }
                        apply_live_controls(s, session_id, &model, model_spec.as_ref(), effort, permission_mode, fast, app)
                            .await?;
                    }
                } else {
                    if tool_in_flight {
                        let queued = s.queue_and_flush(prompt, attachment_paths, issues, from, origin, app).await?;
                        return Ok(SendOutcome {
                            queued,
                            issues: linked,
                            ..Default::default()
                        });
                    }

                    // Re-read under the status lock: `turn_in_flight` above is
                    // stale by every await since, and a turn that ended in
                    // between has already run its flush. Queued then, the
                    // prompt waited on a boundary that never came.
                    if let Some(queued) = s
                        .queue_if_in_flight(prompt, attachment_paths, issues, from.clone(), origin.clone(), app)
                        .await?
                    {
                        return Ok(SendOutcome {
                            snapshot: None,
                            queued: Some(queued),
                            issues: linked,
                        });
                    }
                }
            }

            // Last thing before the prompt goes down the pipe: the child is idle
            // but alive, so the narrower the gap the less of the user's own
            // editing lands on the turn's side of the diff.
            let baseline = git::snapshot_tree(&session_cwd).await;
            if !s.queued.lock().await.is_empty() && !s.status.lock().await.turn_in_flight() {
                let _handoff = s.stdin.hold_handoff().await;
                s.queue_msg(prompt, attachment_paths, issues, from, origin, app).await?;
                if s.stdin.one_prompt_per_turn() {
                    if let Some(next) = s.status.lock().await.on_send() {
                        publish_status(session_id, next, app).await;
                    }
                }
                flush_queued_admitted(session_id, harness, &s.queued, &s.seq, &s.stdin, &s.status, baseline, None, app).await;
                let queued = check_cloud_handoff(session_id, &s.queued).await?;
                return Ok(SendOutcome { queued, issues: linked, ..Default::default() });
            }
            s.send_msg(prompt, attachment_paths, issues, baseline, from, origin, app)
                .await?;
            return Ok(SendOutcome {
                issues: linked,
                ..Default::default()
            });
        }

        record_picks(session_id, model, effort, permission_mode, fast, app).await?;

        // A fork that hasn't spawned yet. The app's half happened when the user
        // asked for it — log copied, entry written — and this is the spawn that
        // carries out the CLI's, after which the session resumes like any other.
        let fork_from = indexed.as_ref().and_then(|i| i.fork_from.clone());

        // A fork into a *new* worktree is the one resume whose directory does
        // not exist yet, and a missing directory cannot be `chdir`ed into.
        //
        // Read off `fork_from`, which is why every fork sets it now — pi's has
        // no CLI half to perform and ignores it, but "this fork has not spawned
        // yet" is a fact both need and only the entry can carry. Probing the
        // directory instead looks equivalent and is worse: a tree deleted by
        // hand would also read as unmade, and remaking it runs
        // `worktree add -B`, which *resets the branch* and takes any commits on
        // it with it.
        let unmade_worktree = fork_from
            .as_ref()
            .and(indexed.as_ref())
            .filter(|item| item.worktree_name.is_some())
            .cloned();

        // Two ways to make it, and which one is the harness's own answer.
        // Claude Code takes `-w` and creates the tree itself after launch, so
        // the child spawns at the project root and the baseline can only be the
        // fork point it is about to resolve. Every other harness needs the tree
        // to exist first — so Wain makes it, and then the ordinary snapshot
        // works, which is the more exact of the two baselines.
        let mut pending_worktree = None;
        let (spawn_cwd, baseline) = match unmade_worktree {
            Some(item) if harness.caps().creates_own_worktree => {
                pending_worktree = item.worktree_name.clone();
                let baseline = git::base_ref_tree(&item.project_path).await;
                (item.project_path.clone(), baseline)
            }
            Some(item) => {
                // Made only once, however many times this runs. The tree is
                // created before the child is spawned and `fork_from` is only
                // cleared after it, so a spawn that fails leaves the
                // instruction standing and the next send arrives here again —
                // where `worktree add` on a path that exists refuses outright,
                // and a fork that failed to start once could never start at
                // all. Nothing is lost by adopting the tree: it belongs to this
                // fork, whose first send is what this is, so there is no work
                // in it yet to be surprised by.
                if !tokio::fs::try_exists(&session_cwd).await.unwrap_or(false) {
                    let name = item.worktree_name.clone().expect("checked just above");
                    let base = git::fetched_default_base(&item.project_path)
                        .await
                        .unwrap_or_else(|| "HEAD".into());

                    git::create_worktree(&item.project_path, &name, &base).await?;
                }

                (session_cwd.clone(), git::snapshot_tree(&session_cwd).await)
            }
            None => (session_cwd.clone(), git::snapshot_tree(&session_cwd).await),
        };

        // The CLI's half of a fork, for a harness that has one. pi's fork was
        // whole the moment its session file was copied, so it gets `None` here
        // and its spawn is an ordinary resume — while `fork_from` above stays
        // unfiltered, because both harnesses need the *other* fact in it: that
        // this is a fork's first send, so a worktree may still have to be made
        // and the instruction has to be cleared afterwards.
        let cli_fork = fork_from
            .as_deref()
            .filter(|_| harness.caps().fork_needs_cli);

        // A bot chat whose first send failed before its welcome was written
        // comes back here, not through creation, after a restart.
        crate::bots::mark_welcome_if_unlogged(session_id, &session_cwd).await;
        crate::bots::mark_handover_if_unanswered(session_id, &session_cwd, harness).await;
        // A task just moved to an agent with no conversation of its own here
        // starts one, and an unspawned fork has nothing on that agent to fork.
        let fresh = match indexed.as_ref() {
            Some(item) => crate::bots::mark_switch_if_unanswered(item).await == Some(false),
            None => false,
        };
        let cli_fork = cli_fork.filter(|_| !fresh);

        let mut session = Session::init(
            session_id,
            harness,
            model_spec.as_ref(),
            effort,
            permission_mode,
            fast,
            &spawn_cwd,
            &session_cwd,
            pending_worktree.as_deref(),
            is_new_session || fresh,
            cli_fork,
            app,
        )
        .await?;

        // A harness may run a stance other than the one asked for (OpenCode
        // 2 builds that ignore delivered config fall back to Auto, #420):
        // record what it actually runs on, or the pick that sent it respawns
        // the child on every send and the composer keeps naming the old one.
        if session.permission_mode != permission_mode {
            let written = async {
                crate::store::set_fallback_from(session_id, Some(permission_mode)).await?;
                record_picks(
                    session_id,
                    session.model.clone(),
                    effort,
                    session.permission_mode,
                    fast,
                    app,
                )
                .await?;
                Ok::<(), anyhow::Error>(())
            }
            .await;
            if let Err(error) = written {
                let _ = session.kill_tree().await;
                return Err(error);
            }
        } else if fallback_clear {
            if let Err(error) = crate::store::set_fallback_from(session_id, None).await {
                let _ = session.kill_tree().await;
                return Err(error);
            }
        }

        // After the spawn, so a child that fails to start leaves the instruction
        // standing and the next send forks again. Cleared before the prompt goes
        // out for the opposite reason: from here the CLI owns a session under
        // this id, and forking the parent a second time would abandon it.
        if fork_from.is_some() {
            clear_fork_from(session_id).await?;
        }

        // The queue the last server left, as it stood (#165). A resume goes
        // ahead of it and it flushes at the turn's next boundary, as it would
        // have behind the cut turn; any other send waits behind it, so a
        // prompt typed after the restart never overtakes one typed before.
        let restored = take_restored(session_id);
        let behind = !restored.is_empty() && !resuming;
        *session.queued.lock().await = restored;
        let sent = if behind {
            let _handoff = session.stdin.hold_handoff().await;
            let enqueued = session.queue_msg(prompt, attachment_paths, issues, from, origin, app).await;
            // The reservation `ingest` makes for a one-prompt-per-turn flush.
            if enqueued.is_ok() && session.stdin.one_prompt_per_turn() {
                if let Some(next) = session.status.lock().await.on_send() {
                    publish_status(session_id, next, app).await;
                }
            }
            // A fresh turn on a new child, so its first prompt takes the send's baseline.
            let (queued, seq, stdin, status) = (&session.queued, &session.seq, &session.stdin, &session.status);
            if enqueued.is_ok() {
                flush_queued_admitted(session_id, harness, queued, seq, stdin, status, baseline, None, app).await;
            }
            enqueued.map(|_| ())
        } else {
            session.send_msg(prompt, attachment_paths, issues, baseline, from, origin, app).await
        };
        if let Err(error) = sent {
            put_back(session_id, std::mem::take(&mut *session.queued.lock().await));
            // Same reason as the creation path above: the insert is below, so
            // this is the last reference to a child that is still running.
            let _ = session.kill().await;
            return Err(error);
        }
        let queued = if behind { check_cloud_handoff(session_id, &session.queued).await } else { Ok(None) };
        *slot_guard = Some(session);
        Ok(SendOutcome {
            queued: queued?,
            issues: linked,
            ..Default::default()
        })
    }

    /// Copies a session onto a new id, to be continued separately from the one
    /// it came from. `worktree` puts the fork in a tree of its own rather than
    /// leaving it in the parent's directory.
    ///
    /// Nothing spawns here. The CLI's fork only happens on a spawn, and spawning
    /// one to sit idle would cost a child process per fork and a turn's wait
    /// before the row appeared — so this writes the app's half now and leaves
    /// [`fork_from`](crate::store::SessionIndexItem::fork_from) as the
    /// instruction for the first send. The copied log is what the fork replays
    /// meanwhile, so it opens reading exactly like its parent.
    ///
    /// Refused while the parent's turn is in flight, and on nothing wider. The
    /// CLI forks by reading the parent's transcript, which a live child is
    /// appending to mid-turn, so a fork taken there inherits half of one. A
    /// background task outstanding is not that case: it appends *after* the
    /// turn ended — that is how a subagent reports back — and what this takes
    /// is a copy at a point in time, which is what a fork is.
    ///
    /// Reading [`has_outstanding_work`](StatusTracker::has_outstanding_work)
    /// here was the bug. That is the safe-to-replace-the-child question, and
    /// this replaces no child — it borrowed a guard written for the paths that
    /// kill one. A `local_bash` task never ends on its own, so a session
    /// running a dev server could not be forked again for the rest of its life,
    /// while the menu item stayed enabled: the sidebar guards on
    /// `status === "in_progress"`, which the same `result` had already moved to
    /// `completed`. The two must answer one question, which they now do —
    /// `InProgress` *is* `turn_in_flight`, pinned by test. An item offering
    /// what this refuses reads as Fork being broken rather than busy.
    pub async fn fork(
        &self,
        session_id: &str,
        fork_id: &str,
        worktree: bool,
    ) -> Result<SessionSnapshot> {
        let _admission = crate::cloud_retirement::admit().await?;
        let _lifecycle = crate::session_processes::lock(fork_id).await;
        if get_session_index_item(fork_id).await?.is_some() {
            bail!("this machine already has session {fork_id}");
        }
        let parent = get_session_index_item(session_id)
            .await?
            .with_context(|| format!("unknown session {session_id}"))?;

        // Ahead of every write below, not left to the first send. A fork copies
        // the log and appends an index entry before any child exists, so a
        // refusal that late leaves a row in the sidebar holding a whole
        // conversation it can never carry on.
        if !parent.harness.caps().forkable {
            bail!("{} sessions cannot be forked yet", parent.harness.label());
        }
        if !parent.harness.names_a_cli() {
            bail!(
                "this session runs on {}, which this version of Wain can't drive — update Wain",
                parent.harness.label()
            );
        }

        if self.turn_in_flight(session_id).await {
            bail!("wait for the turn to finish before forking it");
        }

        // **grok addresses a conversation by session id *and directory*, so
        // "can this be forked" is a question only grok's own store answers.**
        // Wain's index stops naming the right directory the moment a worktree
        // is removed — `cwd` is rewritten to the project root, where grok never
        // put anything — and `worktree_removed` cannot stand in for the
        // question either, being set from a *shape* whose own false positive is
        // a project-root session that never moved. So the store is asked, which
        // both refuses the sessions grok has genuinely lost and keeps the ones
        // a flag would have refused wrongly.
        //
        // Asked *here*, with everything else that has to be known before a row
        // exists. Left to the first send it is the exact failure the `forkable`
        // check above is placed early to avoid: log copied, entry appended, and
        // a sidebar row holding a whole conversation that can never be carried
        // on, failing identically on every retry.
        //
        // **A store this build cannot read is not a refusal.** `Err` means no
        // store or a layout that moved, and refusing on it would take fork away
        // from every grok session at once the day grok rearranges its files —
        // where letting it through costs, at worst, the late failure this is
        // here to avoid. `fork_conversation` reads the same answer again for
        // the address itself.
        //
        // grok's alone. Claude Code finds its transcript by scanning
        // `~/.claude/projects` for `<id>.jsonl` and pi's resume handle is a
        // file copied by id, so neither is addressed by directory.
        if parent.harness == Harness::Grok
            && matches!(crate::harness::grok::stored_cwd(session_id).await, Ok(None))
        {
            bail!(
                "grok has no record of this conversation — it files one under the directory it \
                 ran in, and that directory is gone"
            );
        }

        // `thread/fork` and `session recover` both name the parent's own id, so
        // a Codex or fx parent that never got one has nothing to fork — refused
        // before a row exists.
        if matches!(parent.harness, Harness::Codex | Harness::Fx | Harness::OpenCode) && parent.thread_id.is_none() {
            bail!("this {} session has no conversation to fork yet", parent.harness.label());
        }

        // OpenCode files a session under the folder it was made in, and a fork
        // or resume naming another `cwd` still runs in that one — measured, so a
        // fork into a worktree would edit the parent's checkout.
        if worktree && parent.harness == Harness::OpenCode {
            bail!(
                "OpenCode keeps a session in the folder it started in, so a fork can't move to a new \
                 worktree. Fork it in place instead."
            );
        }

        // Resolved against the project rather than the parent's own name, so a
        // fork of a fork can't collide with the tree it came from — and against
        // the index as well as disk, since a fork's tree does not exist until
        // its first send.
        let worktree_name = if worktree {
            Some(resolve_unclaimed_worktree_name(&parent.project_path, None).await?)
        } else {
            None
        };

        let events = copy_session_log(session_id, fork_id, &parent.cwd).await?;

        // The parent never got a conversation off the ground — indexed, then its
        // spawn failed — so the CLI has no transcript under that id to fork
        // from. Refused here, where it can be said plainly; left to the first
        // send it would come back as the CLI's own "no conversation found".
        // Checked after the copy because that read is what answers it, and it
        // writes nothing when there is nothing to write.
        if events.is_empty() {
            bail!("this session has no conversation to fork yet");
        }

        // For pi this *is* the fork: its resume handle is the file, so the copy
        // carries the conversation and the first send is an ordinary spawn.
        // Propagated rather than logged, unlike the delete path's — a fork whose
        // file failed to copy would open as an empty session claiming to hold
        // its parent's conversation, and the entry has not been written yet, so
        // failing here leaves nothing behind.
        //
        // Asked for by harness rather than by probing the path, so that a
        // missing file is an error where it means something and never reached
        // where it is the ordinary state. Every other harness forks through the
        // CLI and has no transcript of its own here.
        if parent.harness == Harness::Pi {
            crate::store::copy_pi_session_file(session_id, fork_id).await?;
        }

        // fx's copy is made here, like pi's, since `session recover` needs no
        // child: the first send then resumes the copy in the fork's directory.
        let fx_copy = match (&parent.harness, &parent.thread_id) {
            (Harness::Fx, Some(thread)) => Some(crate::harness::fx::fork_conversation(thread).await?),
            _ => None,
        };

        let mut item = parent.fork(fork_id, worktree_name.as_deref());
        if fx_copy.is_some() {
            item.thread_id = fx_copy;
        }
        // The parent's Codex thread, taken now rather than looked up at the
        // first send: a parent deleted in between would otherwise leave a fork
        // that fails every send. Safe while `fork_from` stands, since that is
        // what makes the first spawn fork this thread instead of resuming it.
        if matches!(parent.harness, Harness::Codex | Harness::OpenCode) {
            item.thread_id = parent.thread_id.clone();
        }
        append_session_index_item(item.clone()).await?;

        Ok(SessionSnapshot {
            index_item: item,
            events,
            older_before: None,
            lite: false,
        })
    }

    /// Stops the turn in flight and nothing else. Errors when no live child
    /// holds the id — nothing is running, so there is nothing to stop.
    ///
    /// Background tasks are deliberately left alone: backgrounding one asks for
    /// it to outlive the turn, and the CLI's own interrupt honours that. Stop
    /// used to fan `stop_task` out over the whole set, from when an outstanding
    /// task held the session `in_progress` — the status follows the turn alone
    /// now, so that fan-out only killed dev servers the reader still wanted.
    /// Per-task stops stay available in the subagent panel for the narrower ask.
    /// `wain session model` for a prompt already held behind a running turn.
    /// That prompt opens the next turn but is flushed straight to the child,
    /// never through `send_msg`, so the pick goes out now by the rule a prompt
    /// queued now would take: live on Claude Code, deferred to the flush on fx.
    /// An effort Claude Code cannot move in place waits for the next send.
    ///
    /// Stance and fast come off `item`, not the child: the queued send wrote
    /// its own to the index, and on fx they are still pending beside the
    /// model, so the child's would undo them.
    pub async fn carry_pick_to_queue(&self, item: &SessionIndexItem, app: &Sink) -> Result<()> {
        let session_id = item.session_id.as_str();
        let (model, effort, mode, fast) = (&item.model, item.effort, item.permission_mode, item.fast);
        let Some(slot) = self.sessions.lock().await.get(session_id).cloned() else {
            return Ok(());
        };
        let mut guard = slot.lock().await;
        let Some(s) = guard.as_mut() else { return Ok(()) };
        if !s.status.lock().await.turn_in_flight() || s.queued.lock().await.is_empty() {
            return Ok(());
        }
        let spec = model_spec(s.harness, model).await?;
        match &s.stdin {
            Transport::Fx(fx) => fx.defer_controls(DeferredControls { model: spec, effort, mode, fast }),
            // OpenCode queues like fx but takes a config option mid-prompt, so
            // the pick goes out now rather than at the flush.
            _ if matches!(s.harness, Harness::ClaudeCode | Harness::OpenCode) => {
                apply_live_controls(s, session_id, model, spec.as_ref(), effort, mode, fast, app).await?
            }
            // pi and grok steer a prompt into the running turn rather than
            // holding it here, and so does Codex: nothing of theirs is queued.
            _ => {}
        }
        Ok(())
    }

    pub async fn interrupt(&self, session_id: &str, app: &Sink) -> Result<()> {
        // pi stops off its own desk, for `answer_questions`' reason and one
        // more: the optimistic row the composer draws for a new session puts
        // Stop on screen while the backend `Session` is still a local inside
        // `send_msg`, so reaching for the map here answered "no running session"
        // over a blocked agent. Claude Code and Codex go on through
        // `Session::interrupt` below.
        // Stop reaches the terminal command the turn waits on, never one the
        // agent left running on purpose (#270).
        #[cfg(any(feature = "serve", feature = "desktop"))]
        crate::terminal::turn_stopped(session_id);
        let stopped_write = crate::harness::opencode::stop_handoff(session_id);
        if let Some(desk) = crate::harness::pi::desk::find(session_id) {
            return desk.stop(app).await;
        }

        let slot = self.slot(session_id).await;
        let mut guard = slot.lock().await;
        let session = match live(&mut guard, session_id) {
            Ok(session) => session,
            Err(_) if stopped_write => return Ok(()),
            Err(error) => return Err(error),
        };
        if let Err(error) = session.interrupt().await {
            if !stopped_write || !session.stdin.interrupted_opencode_input() { return Err(error); }
        }

        // Claude Code acks an interrupt with no turn to stop and sends nothing
        // else (v2.1.310) — and a turn it opened for a task notification can
        // be exactly that, `init` with no model call and no `result`. So Stop
        // closes the turn itself where the CLI has not within the grace.
        if matches!(session.stdin, Transport::Lines(_)) {
            let status = session.status.clone();
            let epoch = status.lock().await.epoch();
            drop(guard);
            let (slot, session_id, app) = (slot.clone(), session_id.to_string(), app.clone());
            tokio::spawn(async move {
                tokio::time::sleep(STOP_GRACE).await;
                close_unanswered_stop(&slot, &session_id, &status, epoch, &app).await;
            });
        }
        Ok(())
    }

    /// Stops one of a session's background tasks. Errors for a dead child like
    /// the rest of these: the task ran inside that process and died with it.
    pub async fn stop_task(&self, session_id: &str, task_id: &str) -> Result<()> {
        let slot = self.slot(session_id).await;
        let mut guard = slot.lock().await;
        live(&mut guard, session_id)?.stop_task(task_id).await
    }

    /// Takes back the newest prompt still waiting on a boundary, returning it
    /// so the composer can put the text back where the user left it.
    ///
    /// A session with no live child takes it back from the queue a restart
    /// left, under the slot's lock, which a send taking that queue holds too.
    /// With none it answers `None`, the "nothing to take back" the frontend
    /// already handles.
    pub async fn cancel_queued(&self, session_id: &str, app: &Sink) -> Option<QueuedMessage> {
        let slot = self.slot(session_id).await;
        let guard = slot.lock().await;
        match guard.as_ref() {
            Some(session) => session.cancel_queued(app).await,
            None => cancel_restored(session_id, app),
        }
    }

    /// Answers a permission request. Errors when the session has no live child:
    /// the request died with the process, and the CLI will re-ask on resume.
    pub async fn respond_permission(
        &self,
        session_id: &str,
        request_id: &str,
        option_id: &str,
        app: &Sink,
    ) -> Result<()> {
        let slot = self.slot(session_id).await;
        let mut guard = slot.lock().await;
        live(&mut guard, session_id)?
            .respond_permission(request_id, option_id, app)
            .await
    }

    /// Answers an `AskUserQuestion`. Fails for a dead child like
    /// [`respond_permission`](Self::respond_permission) does, and for the same
    /// reason: only the process that asked can be told.
    pub async fn answer_questions(
        &self,
        session_id: &str,
        request_id: &str,
        answers: HashMap<String, String>,
        app: &Sink,
    ) -> Result<()> {
        // pi answers off its own desk and never touches the map below, because
        // it can ask while the map does not hold the session or while this very
        // lock is held by the send it is blocking. Both left the card drawn with
        // buttons that did nothing until the prompt timed out 30 seconds later.
        // See `harness::pi::desk`.
        if let Some(desk) = crate::harness::pi::desk::find(session_id) {
            return desk.answer(request_id, &answers, app);
        }

        let slot = self.slot(session_id).await;
        let mut guard = slot.lock().await;
        live(&mut guard, session_id)?
            .answer_questions(request_id, answers, app)
            .await
    }

    /// Deletes the worktree a session was running in and moves the session to
    /// its project root, keeping the transcript and everything in it.
    ///
    /// The child is killed first and unconditionally, even when it is idle:
    /// its working directory is about to stop existing, and the lock git
    /// refuses the removal over names that process. A session with no live
    /// child is the ordinary case here — this is offered on settle, which is
    /// something a reader does to finished work.
    ///
    /// Ordering is the whole of the method. Disk first, index second: an entry
    /// relocated before a removal that then failed would describe a session as
    /// living at the project root while its files sat in a directory nothing
    /// pointed at any more.
    pub async fn remove_worktree(&self, session_id: &str) -> Result<SessionIndexItem> {
        // A bot's task's sub-tasks outlive it, worktrees and all.
        let with_children = match get_session_index_item(session_id).await? {
            Some(item) => !crate::bots::keeps_children(&item).await,
            None => true,
        };
        let (relocated, existed) = self.remove_tree(session_id, with_children).await?;

        // Reported here and not at the command, since only this side can tell a
        // deletion from a tidy-up — and only on the explicit route: `delete`
        // calls the same helper, but removing a session is a different action
        // and counting it here would report two features for one press. Once
        // per press, however many hidden children's trees went with it.
        if existed {
            crate::analytics::feature_used("worktree_deleted");
        }

        Ok(relocated)
    }

    /// [`Self::remove_worktree`]'s work, answering whether the tree was still
    /// there.
    async fn remove_tree(&self, session_id: &str, with_children: bool) -> Result<(SessionIndexItem, bool)> {
        let item = get_session_index_item(session_id)
            .await?
            .with_context(|| format!("no session {session_id}"))?;

        if item.worktree_name.is_none() {
            bail!("that session is not running in a worktree");
        }

        // A hidden child is listed nowhere on screen, so nothing there
        // screen offers to remove its tree: it goes with this one. First, and a
        // refusal stops here — this session's own button is then still there to
        // retry with, where a child failing after it had nowhere to be retried.
        let children = match with_children {
            true => crate::store::hidden_children(session_id).await?,
            false => Vec::new(),
        };
        for child in children {
            if child.worktree_name.is_some() {
                Box::pin(self.remove_tree(&child.session_id, true)).await.with_context(|| {
                    format!("could not remove the worktree of hidden session \"{}\"", child.title)
                })?;
            }
        }

        if let Some(session) = self.take(session_id).await {
            session.kill().await?;
        }
        let existed = remove_session_worktree(&item, true).await?;
        let relocated = relocate_session_to_project(session_id)
            .await?
            .with_context(|| format!("no session {session_id}"))?;

        Ok((relocated, existed))
    }

    /// Logs and emits an event Wain writes into a session's chat itself. Numbered
    /// through the live child's counter where one runs — the agent posting a card
    /// is mid-turn — and off the log otherwise, under the slot's lock either way
    /// so a spawn cannot take the same `seq`.
    pub async fn post_event(&self, session_id: &str, harness: Harness, payload: AgentEventPayload, app: &Sink) -> Result<()> {
        self.log_event(session_id, harness, payload.clone(), app).await?;
        // A merge card, by hand or automatic, is "ready to merge" for the reader.
        if let AgentEventPayload::MergeCard { title, .. } = &payload {
            let push = crate::push::alert_json(&payload, None);
            crate::notify::raise(session_id, crate::notify::AlertKind::Ready, "Ready to merge", Some(title.clone()), push, app);
        }
        POSTED.lock().unwrap().insert(session_id.to_string());
        Ok(())
    }

    /// [`post_event`](Self::post_event) for a note made outside any turn, such
    /// as an Undo: marked as posted it would leave the next silent turn
    /// counted as an answered one.
    /// Answers the event as logged, for a caller that keeps it.
    pub async fn log_event(&self, session_id: &str, harness: Harness, payload: AgentEventPayload, app: &Sink) -> Result<AgentEvent> {
        let slot = self.slot(session_id).await;
        let guard = slot.lock().await;
        let (harness, seq) = match guard.as_ref() {
            Some(s) => (s.harness, s.seq.fetch_add(1, Relaxed)),
            None => (harness, next_seq_by_session_id(session_id).await?),
        };
        note_reaction(session_id, &payload);
        let event = AgentEvent::mint(session_id.to_string(), harness, seq, None, None, payload);
        app.emit("agent_event", &event)?;
        append_session_event(session_id, event.clone()).await?;
        // A card drawn here waits on the reader; `bot: true` is one another
        // machine's bot chat draws, and alerts there.
        let ask = match &event.payload {
            // Names asked together are one card, so one alert.
            AgentEventPayload::SecretRequested { bot: false, group: Some(group), .. } if !crate::secrets::first_of_group(group) => None,
            AgentEventPayload::SecretRequested { bot: false, reason, .. } => Some(("Needs a secret", reason.clone())),
            AgentEventPayload::BrowserLoginRequested { bot: false, what, .. } => Some(("Needs a login", what.clone())),
            AgentEventPayload::AgentSignInRequested { harness, task, .. } => {
                Some(("Needs a sign-in", format!("Sign in to {} for {}", crate::cloud_agents::sign_in_name(*harness), task.title)))
            }
            _ => None,
        };
        if let Some((label, body)) = ask {
            let push = crate::push::alert_json(&event.payload, None);
            crate::notify::raise(session_id, crate::notify::AlertKind::Asks, label, Some(body), push, app);
        }
        Ok(event)
    }

    /// The agent process's pid, for finding what it started (a dev server is a
    /// descendant). `None` while no child is running.
    pub async fn child_pid(&self, session_id: &str) -> Option<u32> {
        let slot = self.existing(session_id).await?;
        let guard = slot.lock().await;
        guard.as_ref()?.child.id()
    }

    /// [`move_agent`] ahead of a send: the composer's `switch_agent`, and
    /// `wain session model` naming another agent's model.
    pub async fn switch_agent(
        &self,
        session_id: &str,
        to: Harness,
        pick: crate::store::AgentPick,
        app: &Sink,
    ) -> Result<SessionIndexItem> {
        let slot = self.slot(session_id).await;
        let mut guard = slot.lock().await;
        // Read under the lock: two switches racing for it would each have
        // read the agent before either moved it, and logged the move twice.
        let item = get_session_index_item(session_id)
            .await?
            .with_context(|| format!("unknown session {session_id}"))?;
        if item.harness == to {
            return Ok(item);
        }
        move_agent(&mut guard, item, to, pick, app).await
    }

    /// Whether a turn is running in this session now. Fork and the CLI's
    /// settle refuse on it, the same question the sidebar asks of `in_progress`.
    pub async fn turn_in_flight(&self, session_id: &str) -> bool {
        let Some(slot) = self.existing(session_id).await else { return false };
        let guard = slot.lock().await;
        match guard.as_ref() {
            Some(s) => s.status.lock().await.turn_in_flight(),
            None => false,
        }
    }

    /// Whether a live child holds a turn or a background task: the wider
    /// reading [`turn_in_flight`](Self::turn_in_flight) deliberately is not.
    /// fx compaction swaps the child, so it owes this one (#515).
    pub async fn has_outstanding_work(&self, session_id: &str) -> bool {
        let Some(slot) = self.existing(session_id).await else { return false };
        let guard = slot.lock().await;
        match guard.as_ref() {
            Some(s) => s.status.lock().await.has_outstanding_work(),
            None => false,
        }
    }

    /// The blockers to a sleep right now, with their fingerprint. Read at
    /// the gate and again after the journal work, so work that changed
    /// while the confirmation was in flight is seen rather than stopped
    /// under the old consent. The queued count is both halves — the live
    /// queue a child holds and the one a restart restored for the next
    /// child — which never overlap: taking the restored one removes it
    /// from the map.
    async fn sleep_blockers(&self, session_id: &str) -> SleepBlockers {
        let (turn, epoch, child_pid, tasks, queued_ids, pending_ids) = match self.existing(session_id).await {
            Some(slot) => {
                let guard = slot.lock().await;
                match guard.as_ref() {
                    Some(s) => {
                        let tracker = s.status.lock().await;
                        let mut pending: Vec<String> = s
                            .pending_permissions
                            .try_lock()
                            .map_or_else(|_| Vec::new(), |p| p.keys().cloned().collect());
                        pending.sort();
                        (
                            tracker.turn_in_flight(),
                            tracker.epoch(),
                            s.child.id().unwrap_or(0),
                            tracker.background_tasks(),
                            s.queued.lock().await.iter().map(|q| q.id.clone()).collect(),
                            pending,
                        )
                    }
                    None => (false, 0, 0, Vec::new(), Vec::new(), Vec::new()),
                }
            }
            None => (false, 0, 0, Vec::new(), Vec::new(), Vec::new()),
        };
        let mut queued_ids = queued_ids;
        queued_ids.extend(restored_queue_ids(session_id));
        let queued = queued_ids.len();
        let pending = pending_ids.len();
        let mut running_terms = 0;
        let mut term_pids: Vec<u32> = Vec::new();
        let mut term_commands: Vec<String> = Vec::new();
        #[cfg(any(feature = "serve", feature = "desktop"))]
        {
            (running_terms, term_pids, term_commands) = crate::terminal::busy_terminals(session_id).await;
        }

        let mut lines: Vec<String> = Vec::new();
        if turn {
            lines.push("Interrupt the running turn".into());
        }
        if !tasks.is_empty() {
            lines.push(format!("Stop {} background task{}", tasks.len(), if tasks.len() == 1 { "" } else { "s" }));
        }
        if queued > 0 {
            lines.push(format!("Drop {} queued prompt{}", queued, if queued == 1 { "" } else { "s" }));
        }
        if pending > 0 {
            lines.push(format!("Drop {} unanswered question{}", pending, if pending == 1 { "" } else { "s" }));
        }
        if running_terms > 0 {
            lines.push(format!(
                "End what is running in {} terminal{}",
                running_terms,
                if running_terms == 1 { "" } else { "s" }
            ));
        }
        let mut task_ids: Vec<String> = tasks.iter().map(|(id, _)| id.clone()).collect();
        task_ids.sort();
        let token = blocker_token(epoch, child_pid, &task_ids, &queued_ids, &pending_ids, &term_pids, &term_commands);
        SleepBlockers { turn, tasks, pending, lines, token }
    }

    /// Puts a session to sleep (#396): interrupts its turn, stops its
    /// background tasks, winds the agent child down, reaps the processes it
    /// started through the same recorded scopes a settle uses, and ends its
    /// terminals. Conversation, worktree and settings stay. The mark is
    /// written only once the stopping is verified, so a failed cleanup reads
    /// as awake rather than asleep with things still running.
    ///
    /// Unconfirmed, live work answers `blocked` lines and stops nothing: the
    /// caller explains them and repeats the ask with `blocked_token`, so the
    /// interruption is the reader's instructed choice, made with its cost
    /// on the table — never a surprise discovered from the outcome, and
    /// never the wrong turn's.
    pub async fn sleep(&self, session_id: &str, confirmed_token: Option<&str>, app: &Sink) -> Result<SleepOutcome> {
        let _lifecycle = crate::session_processes::lock(session_id).await;
        let item = get_session_index_item(session_id)
            .await?
            .with_context(|| format!("unknown session {session_id}"))?;
        if item.archived {
            bail!("This session is settled, so nothing of it is running. Unsettle it before putting it to sleep.");
        }
        if item.sleeping {
            return Ok(SleepOutcome::new(&item, Vec::new()));
        }

        // What sleep is about to stop, read before anything is touched: the
        // outcome names it, and nothing here is interrupted unannounced. An
        // idle child is not a blocker — winding it down interrupts no work,
        // and is the ordinary sleep. An unconfirmed ask with blockers stops
        // here; the caller explains these lines and asks again with the
        // token, which binds its consent to this work specifically.
        let snap = self.sleep_blockers(session_id).await;
        if !snap.lines.is_empty() && confirmed_token != Some(snap.token.as_str()) {
            return Ok(SleepOutcome::blocked(&item, snap.lines.clone(), snap.token.clone()));
        }
        let turn = snap.turn;
        let tasks = snap.tasks.clone();
        let pending = snap.pending;

        // Record the scopes before anything destructive, while every process
        // they name is still findable — and fail here, with the turn, tasks
        // and queues untouched, if the record cannot be made: verification
        // below only inspects scopes that were marked, so pressing on past
        // a failed mark could call the session asleep with an unmarked
        // scope's processes (and its shared terminals' scopes) still running.
        // Marking saves scope by scope, so a failure midway leaves the
        // earlier ones pending — scopes the retry loop would then clean
        // under an awake session. Snapshot first, and un-mark exactly what
        // this attempt marked before failing.
        #[cfg(unix)]
        #[allow(unused_assignments)]
        let mut marked_before: Option<std::collections::HashSet<String>> = None;
        #[cfg(unix)]
        {
            let before = crate::session_processes::pending_tokens(session_id).await
                .context("This session's cleanup records could not be read, so it is not asleep. Nothing was stopped.")?;
            if let Err(e) = crate::session_processes::mark_tentative(session_id).await {
                // The rollback can fail on the same journal that interrupted
                // the mark, and a mark that reached disk would then outlive
                // this error — say so plainly instead of "nothing was
                // stopped" (the processes were not, but scopes may remain
                // pending for the next settle, delete or sleep).
                let context = match crate::session_processes::unmark_new(session_id, &before).await {
                    Ok(()) => "This session's processes could not be recorded for cleanup, so it is not asleep. Nothing was stopped.",
                    Err(rollback) => {
                        eprintln!("[sleep] could not roll back pending scopes for {session_id}: {rollback:#}");
                        "This session's processes could not be recorded for cleanup, and the partial record could not be rolled back either, so it is not asleep. Anything it started may be cleaned up when it next settles, is deleted, or sleeps."
                    }
                };
                return Err(e).context(context);
            }
            marked_before = Some(before);
        }

        // Re-read the blockers after the journal work: sends and terminal
        // keys take the lifecycle lock held above, so what changed in the
        // meantime arrived on its own (a task notification's turn, a journal
        // write's delay) — and changed work answers its new list, un-marked,
        // rather than stopping under the old consent.
        let again = self.sleep_blockers(session_id).await;
        if !again.lines.is_empty() && again.token != snap.token {
            #[cfg(unix)]
            if let Some(before) = &marked_before {
                if let Err(e) = crate::session_processes::unmark_new(session_id, before).await {
                    eprintln!("[sleep] could not roll back pending scopes for {session_id}: {e:#}");
                }
            }
            return Ok(SleepOutcome::blocked(&item, again.lines, again.token));
        }

        // Empty both queues before interrupting: a turn ending into the
        // interrupt would otherwise flush a queued prompt to the child being
        // wound down, after sleep counted it dropped. The lifecycle lock
        // held above is what keeps new prompts out meanwhile.
        let drained = match self.existing(session_id).await {
            Some(slot) => {
                let guard = slot.lock().await;
                match guard.as_ref() {
                    Some(s) => std::mem::take(&mut *s.queued.lock().await).len(),
                    None => 0,
                }
            }
            None => 0,
        };
        let dropped_queue = drained + restored_queue_len(session_id);
        if dropped_queue > 0 {
            forget_queue(session_id);
            // Publish the empty queue: the flush that normally announces one
            // returns at once on an empty queue and cannot repair this, so
            // clients (and a reconnect's live state) kept the dropped prompts.
            emit_queue(session_id, &[], app);
        }

        let mut stopped: Vec<String> = Vec::new();
        if turn {
            stopped.push("Interrupted the running turn".into());
            if let Err(e) = self.interrupt(session_id, app).await {
                eprintln!("[sleep] could not interrupt {session_id}: {e:#}");
            }
        }
        if !tasks.is_empty() {
            stopped.push(format!("Stopped {} background task{}", tasks.len(), if tasks.len() == 1 { "" } else { "s" }));
            for (task_id, _) in &tasks {
                if let Err(e) = self.stop_task(session_id, task_id).await {
                    eprintln!("[sleep] could not stop task {task_id} of {session_id}: {e:#}");
                }
            }
        }
        if pending > 0 {
            stopped.push(format!("Dropped {pending} unanswered question{}", if pending == 1 { "" } else { "s" }));
        }
        if dropped_queue > 0 {
            stopped.push(format!("Dropped {dropped_queue} queued prompt{}", if dropped_queue == 1 { "" } else { "s" }));
        }
        // pi answers off its desk, which the slot below may not hold yet (its
        // first send, blocked as this one was) — stop it there too, as
        // `interrupt` does, or its child outlives the sleep.
        let desk_stopped = match crate::harness::pi::desk::find(session_id) {
            Some(desk) => {
                if let Err(e) = desk.stop(app).await {
                    eprintln!("[sleep] could not stop {session_id} at its pi desk: {e:#}");
                }
                true
            }
            None => false,
        };

        let running = self.take(session_id).await;
        let agent_stopped = running.is_some();
        #[cfg(unix)]
        {
            let agent = running.as_ref().and_then(|s| s.child.id());
            let (killed, cleaned) = tokio::join!(
                async {
                    match running {
                        Some(session) => session.stop_for_settle().await,
                        None => Ok(()),
                    }
                },
                crate::session_processes::clean_pending(session_id, agent, false),
            );
            killed?;
            match cleaned {
                Ok(true) => {}
                Ok(false) => bail!("The processes this session started could not all be confirmed stopped, so it is not marked asleep. Sleep it again to retry."),
                Err(e) if e.is::<crate::session_processes::ScopedSignalsUnavailable>() => return Err(e),
                Err(e) => return Err(e).context("Could not verify the processes this session started stopped. It is not marked asleep."),
            }
        }
        #[cfg(not(unix))]
        if let Some(session) = running {
            session.kill_tree().await?;
        }

        #[allow(unused_mut)]
        let mut terminals = 0;
        #[cfg(any(feature = "serve", feature = "desktop"))]
        {
            terminals = crate::terminal::end_session(session_id).await;
        }
        crate::share::close_session(session_id).await;

        if agent_stopped || desk_stopped {
            stopped.push("Stopped the agent and what it started".into());
        }
        if terminals > 0 {
            stopped.push(format!(
                "Ended {terminals} terminal{}",
                if terminals == 1 { "" } else { "s" }
            ));
        }

        let item = crate::store::set_sleeping(session_id, true)
            .await?
            .with_context(|| format!("unknown session {session_id}"))?;
        crate::orchestration::announce_change(std::slice::from_ref(&session_id.to_string()), app).await;
        Ok(SleepOutcome::new(&item, stopped))
    }

    /// Wakes a sleeping session (#396) by clearing the mark only. The next
    /// send spawns through the ordinary resume path, as an unsettled session
    /// does; spawning here would hold the runtime again before the reader
    /// has said anything. Terminals and dev servers do not come back: wake
    /// resumes the conversation and worktree, nothing it chose to stop.
    pub async fn wake(&self, session_id: &str, app: &Sink) -> Result<SleepOutcome> {
        let _lifecycle = crate::session_processes::lock(session_id).await;
        let item = get_session_index_item(session_id)
            .await?
            .with_context(|| format!("unknown session {session_id}"))?;
        if !item.sleeping {
            return Ok(SleepOutcome::new(&item, Vec::new()));
        }
        let item = crate::store::set_sleeping(session_id, false)
            .await?
            .with_context(|| format!("unknown session {session_id}"))?;
        crate::orchestration::announce_change(std::slice::from_ref(&session_id.to_string()), app).await;
        Ok(SleepOutcome::new(&item, Vec::new()))
    }

    /// Holds this session's lock while no turn runs, for a settle to write its
    /// flag under, or refuses where one does. The lock is what a send holds
    /// from its settled check to its prompt reaching the child, so the two
    /// cannot cross: a send that got in first is a turn this refuses, and one
    /// after reads the flag and stops. The flush lock too: a turn reads closed
    /// before its flush has opened the next one from the queue, so a flush
    /// under way is waited out and a prompt still queued refused. Drop the
    /// guard before [`settle`](Self::settle), which takes the same lock.
    pub async fn lock_idle(&self, session_id: &str) -> Result<Idle> {
        let slot = self.slot(session_id).await.lock_owned().await;
        let flushing = FlushLock::of(session_id);
        let flush = flushing.lock.clone().lock_owned().await;
        if let Some(s) = slot.as_ref() {
            if s.status.lock().await.turn_in_flight() || !s.queued.lock().await.is_empty() {
                bail!("This task is mid-turn. Settle it once the turn finishes, or stop it first.");
            }
        }
        Ok(Idle { _flush: flush, _flushing: flushing, _slot: slot })
    }

    /// Stops what a session has running and nothing else: the child with
    /// everything it started, and its browser tabs. Log and index entry stay,
    /// so an unsettle resumes as any idle session does. Settle and delete both
    /// come through here — settling is the reader saying the work is done,
    /// and a child left running behind a settled row was a dev server and a
    /// page nobody could see.
    pub async fn settle(&self, session_id: &str) -> Result<()> {
        let _lifecycle = crate::session_processes::lock(session_id).await;
        self.settle_locked(session_id, false, false).await
    }

    /// An Archive acknowledgement can authorize checkout cleanup, so it requires verification.
    pub(crate) async fn settle_locked(
        &self,
        session_id: &str,
        verify_cleanup: bool,
        delete_owed: bool,
    ) -> Result<()> {
        let stopped = self.stop_processes_locked(session_id, verify_cleanup, delete_owed).await;
        self.finish_end_locked(session_id).await;
        stopped
    }

    /// Verify shutdown before a lifecycle action can remove session data.
    /// The caller names the policy explicitly: only a Delete's verification
    /// marks survivors as Delete obligations (`delete_owed`); the queued
    /// merge's checkout verification is Archive policy, and a reopen moots
    /// those records like any archive's.
    pub(crate) async fn verify_shutdown_locked(
        &self,
        session_id: &str,
        delete_owed: bool,
    ) -> Result<()> {
        self.stop_processes_locked(session_id, true, delete_owed).await
    }

    async fn stop_processes_locked(
        &self,
        session_id: &str,
        verify_cleanup: bool,
        delete_owed: bool,
    ) -> Result<()> {
        #[cfg(unix)]
        if let Err(e) = crate::session_processes::mark_pending(session_id).await {
            eprintln!("[session processes] could not persist cleanup for {session_id}: {e:#}");
        }
        // Before the agent dies: listeners this session owns by working
        // directory alone — started by hand in its tree, so no process scope
        // holds them — are snapshotted with their evidence while the ancestry
        // exclusion still reads live.
        let leftovers = crate::local_servers::snapshot_session_end(session_id).await;
        let running = self.take(session_id).await;
        #[cfg(unix)]
        let killed = {
            let agent = running.as_ref().and_then(|s| s.child.id());
            let (killed, cleaned) = tokio::join!(
                async {
                    match running {
                        Some(session) => session.stop_for_settle().await,
                        None => Ok(()),
                    }
                },
                crate::session_processes::clean_pending(session_id, agent, false),
            );
            match cleaned {
                Ok(true) => killed,
                Ok(false) if verify_cleanup => bail!("Cleanup for session {session_id} is still pending. Its data was kept."),
                Ok(false) => {
                    eprintln!("[session processes] cleanup remains pending for {session_id}");
                    killed
                }
                Err(e) if e.is::<crate::session_processes::ScopedSignalsUnavailable>() => Err(e),
                Err(e) if verify_cleanup => Err(e).context("Could not verify session cleanup. Its data was kept."),
                Err(e) => {
                    eprintln!("[session processes] cleanup remains pending for {session_id}: {e:#}");
                    killed
                }
            }
        };
        #[cfg(not(unix))]
        let killed = {
            let killed = match running {
                Some(session) => session.kill_tree().await,
                None => Ok(()),
            };
            // No scope journal off Unix: verify the snapshotted descendants
            // (agent and this session's terminals alike) actually exited,
            // and journal any survivor for the retry loop. Terminals end
            // first: their descendants are legitimately alive until then,
            // and verifying before the stop would refuse healthy ends.
            #[cfg(any(feature = "serve", feature = "desktop"))]
            crate::terminal::end_session(session_id).await;
            match killed {
                Ok(()) => {
                    crate::local_servers::verify_gone(&leftovers.descendants, verify_cleanup, delete_owed).await
                }
                Err(e) => {
                    let _ = crate::local_servers::verify_gone(&leftovers.descendants, false, false).await;
                    Err(e)
                }
            }
        };
        // Working-directory leftovers stop on every platform — but only once
        // the end itself succeeded: a failed end leaves the session active,
        // and journaling its servers as leftovers then would have the retry
        // loop stop a live session's processes. A survivor here is pending
        // on this host and, when verifying, refuses the end.
        match killed {
            Ok(()) => crate::local_servers::stop_cwd_owned(&leftovers, verify_cleanup, delete_owed).await,
            Err(e) => Err(e),
        }
    }

    async fn finish_end_locked(&self, session_id: &str) {
        crate::secrets::forget(session_id).await;
        crate::browser_ask::forget(session_id).await;
        crate::cloud_held::forget(session_id).await;
        #[cfg(any(feature = "serve", feature = "desktop"))]
        crate::terminal::end_session(session_id).await;
        #[cfg(feature = "cef")]
        if !crate::is_server() {
            crate::cef::close_session(session_id);
        }
        // The Mac's server: the tabs are the app's, if it is open.
        #[cfg(feature = "desktop")]
        if crate::is_server() {
            let args = serde_json::json!({ "sessionId": session_id });
            tokio::spawn(async move { crate::serve::host_call("close_session", args).await });
        }
        // What this session's browsing refreshed goes back to the jar before
        // its Chromium and profile go (#529).
        #[cfg(any(feature = "serve", feature = "desktop"))]
        crate::headless::logins::merge_live(session_id).await;
        #[cfg(any(feature = "serve", feature = "desktop"))]
        crate::headless::close_session(session_id);
        crate::share::close_session(session_id).await;
        // Settled is done with, so the profile goes too: an unsettled session's
        // browser starts signed out. Both, whichever browser made one.
        #[cfg(feature = "cef")]
        crate::cef::automation::delete_profile(session_id);
        #[cfg(any(feature = "serve", feature = "desktop"))]
        crate::headless::automation::delete_profile(session_id);
    }

    /// Updates clients and removes the transcript when the delete commits.
    pub(crate) async fn finish_delete_locked(&self, session_id: &str, sink: &Sink) {
        self.finish_delete_state(session_id, sink).await;
        if let Err(error) = delete_session_log(session_id).await {
            eprintln!("could not remove the transcript for {session_id}: {error:#}");
        }
        let event = crate::orchestration::SessionDeletedEvent { session_id: session_id.to_string() };
        if let Err(e) = sink.emit(crate::orchestration::SESSION_DELETED, &event) {
            eprintln!("[delete emit err] {e}");
        }
    }

    async fn finish_delete_state(&self, session_id: &str, sink: &Sink) {
        self.finish_end_locked(session_id).await;
        forget_queue(session_id);
        crate::notify::forget_chat(session_id, sink).await;
    }
}

/// Serializes deferred artifact cleanup across requests and background retries.
static SWEEPS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Runs the confirmed delete's existing Git removal once, outside the recovery ledger.
pub(crate) fn remove_worktrees_after_live_delete(
    rows: Vec<SessionIndexItem>,
    guards: Vec<tokio::sync::OwnedMutexGuard<()>>,
) {
    static WORKTREE_SWEEPS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    tokio::spawn(async move {
        let _one_at_a_time = WORKTREE_SWEEPS.lock().await;
        for item in rows.iter().filter(|item| !item.worktree_removed) {
            if let Err(error) = remove_session_worktree(item, false).await {
                eprintln!("could not remove worktree for {}: {error:#}", item.session_id);
            }
        }
        drop(guards);
    });
}

/// Recovers committed artifact and reporting cleanup after startup.
pub(crate) async fn run_cleanup(sink: Sink) {
    let mut tick = tokio::time::interval(Duration::from_secs(30));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tick.tick().await;
        match crate::store::pending_report_detachments().await {
            Ok(targets) => for target in targets {
                if let Err(error) = crate::store::finish_report_detachment(&target).await {
                    eprintln!("[session archive] reporting detachment for {} is pending: {error:#}", target.id);
                }
            },
            Err(error) => eprintln!("[session archive] could not read pending detachments: {error:#}"),
        }
        run_delete_cleanup_round(None, &sink).await;
    }
}

/// Schedules artifact cleanup for one deleted generation after the index commits.
pub(crate) fn resume_delete_cleanup(root: crate::store::ArchiveTarget, sink: Sink) {
    tokio::spawn(async move { run_delete_cleanup_round(Some(&root), &sink).await });
}

async fn run_delete_cleanup_round(root: Option<&crate::store::ArchiveTarget>, sink: &Sink) {
    let _one_at_a_time = SWEEPS.lock().await;
    let jobs = match crate::store::delete_cleanups().await {
        Ok(jobs) => jobs,
        Err(error) => {
            eprintln!("[session delete] could not read cleanup records: {error:#}");
            return;
        }
    };
    for job in jobs.iter().filter(|job| root.is_none_or(|root| job.root == *root)) {
        if let Err(error) = sweep_deleted(job, sink).await {
            eprintln!("[session delete] cleanup for {} is pending: {error:#}", job.target.id);
        }
    }
}

async fn sweep_deleted(job: &crate::store::DeleteCleanup, sink: &Sink) -> Result<()> {
    let id = &job.target.id;
    let _lifecycle = crate::session_processes::lock(id).await;
    let Some(unclaimed) = job.artifacts_unclaimed().await? else { return Ok(()) };
    #[cfg(any(feature = "serve", feature = "desktop"))]
    let reports_complete = crate::remote_reports::adopt_deleted_locked(&job.target).await;
    if unclaimed {
        manager().finish_delete_state(id, sink).await;
        delete_session_log(id).await?;
        attachments::delete_session_attachments(id).await?;
        #[cfg(feature = "cef")]
        crate::cef::automation::delete_recordings(id).context("could not remove browser recordings")?;
        #[cfg(any(feature = "serve", feature = "desktop"))]
        crate::headless::automation::delete_recordings(id).context("could not remove headless browser recordings")?;
        crate::store::delete_pi_session_file(id).await?;
    }
    #[cfg(any(feature = "serve", feature = "desktop"))]
    if !reports_complete? {
        return Ok(());
    }
    crate::store::complete_delete_cleanup(&job.target).await
}

impl SessionManager {
    /// Moves a session's unread mark: `Completed` → `Idle` on a read, `Idle` →
    /// `Completed` on an unread, anything else untouched. Returns the status as
    /// written, `None` for no change.
    ///
    /// The live tracker is updated first so the in-memory machine agrees with
    /// the index; a session with no live process falls back to the index alone.
    pub async fn mark_read(&self, session_id: &str, read: bool) -> Result<Option<SessionStatus>> {
        let (from, to) = if read {
            (SessionStatus::Completed, SessionStatus::Idle)
        } else {
            (SessionStatus::Idle, SessionStatus::Completed)
        };
        if let Some(slot) = self.existing(session_id).await {
            let guard = slot.lock().await;
            if let Some(session) = guard.as_ref() {
                let Some(next) = session.status.lock().await.mark_read(read) else {
                    return Ok(None);
                };
                set_session_status(session_id, next).await?;
                return Ok(Some(next));
            }
        }

        match get_session_index_item(session_id).await? {
            Some(item) if item.status == from => {
                set_session_status(session_id, to).await?;
                Ok(Some(to))
            }
            _ => Ok(None),
        }
    }
}

/// Claude Code's stdin, shared by the session and its read loop. `None` once
/// [`Session::kill`] has closed it, which is the CLI's cue to exit.
pub type LinePipe = Arc<Mutex<Option<ChildStdin>>>;

/// How a session writes to its child.
///
/// The two harnesses do not merely encode differently — they have different
/// shapes. Claude Code takes newline-delimited JSON and its reader shares the
/// pipe, because an unanswerable `control_request` has to be refused from where
/// it is read. `codex app-server` is a JSON-RPC peer, so every write goes
/// through one queue and a send has an answer worth waiting for.
///
/// An enum rather than two fields with one always `None`: a session has exactly
/// one way to write, and the compiler should say so.
#[derive(Clone, Debug)]
pub enum Transport {
    Lines(LinePipe),
    /// The conversation every Codex write is addressed to, and the settings
    /// each one restates. See [`Thread`](crate::harness::codex::Thread).
    Rpc(crate::harness::codex::Thread),
    /// pi's connection. A peer like Codex's, but not JSON-RPC and with nothing
    /// to address a write to: pi has one conversation per process, so the
    /// client is the whole of it.
    Pi(crate::harness::pi::rpc::PiClient),
    /// fx's connection: JSON-RPC like Codex's, addressed to the session fx
    /// minted. See [`FxSession`](crate::harness::fx::FxSession).
    Fx(crate::harness::fx::FxSession),
    /// grok's connection: ACP like fx's, addressed to the session id **Wain**
    /// chose — grok honours `_meta.sessionId`, so there is no minted id to
    /// carry. See [`GrokSession`](crate::harness::grok::GrokSession).
    Grok(crate::harness::grok::GrokSession),
    /// OpenCode's connection: ACP, addressed to the session OpenCode minted.
    /// See [`OpenCodeSession`](crate::harness::opencode::OpenCodeSession).
    OpenCode(crate::harness::opencode::OpenCodeSession),
}

impl Transport {
    fn interrupted_opencode_input(&self) -> bool {
        matches!(self, Transport::OpenCode(session) if session.client.interrupted_input())
    }

    /// Whether this child takes **one prompt per turn**, with no way to inject
    /// a second into the one already running.
    ///
    /// fx does, and it is ACP's own doing rather than a choice fx made:
    /// `session/prompt` is a request that blocks for the whole turn, and a
    /// second written meanwhile takes over the single id the read loop settles
    /// the turn on — so the first would never be closed. fx refuses it outright
    /// with `-32600 Prompt already in progress`. grok speaks the same protocol
    /// and is not here, because it has a way in beside it: `_x.ai/interject` —
    /// see [`Session::steer`].
    ///
    /// So a prompt typed mid-turn is *held* rather than written through, and
    /// released at the turn's end as one joined prompt — see
    /// [`flush_one_per_turn`]. Every other transport has a tool boundary to hand
    /// a batch over at, seconds away, which is why this is a question about the
    /// transport rather than a flag on the session.
    ///
    /// OpenCode is here for fx's reason: a second `session/prompt` is refused,
    /// and 1 has no interject. 2's `_session/steering` is [`Self::steers`].
    pub fn one_prompt_per_turn(&self) -> bool {
        matches!(self, Transport::Fx(_) | Transport::OpenCode(_))
    }

    /// Keeps the reader's EOF cleanup behind an ACP queue reservation.
    async fn hold_handoff(&self) -> Option<tokio::sync::OwnedMutexGuard<()>> {
        let client = match self {
            Transport::Fx(session) => &session.client,
            Transport::OpenCode(session) => &session.client,
            _ => return None,
        };
        Some(client.hold_handoff().await)
    }

    /// Whether a prompt sent mid-turn goes into the running turn rather than
    /// Wain's queue: pi and grok always, OpenCode from 2.
    pub fn steers(&self) -> bool {
        match self {
            // A compaction opens no run, so a prompt waits in Wain's queue
            // for its close instead.
            Transport::Pi(client) => !client.compacting(),
            Transport::Grok(_) => true,
            Transport::OpenCode(session) => session.steers,
            _ => false,
        }
    }

    /// Opens a turn with one prompt, for the transports that take it as a
    /// request. `None` where this transport writes prompts some other way.
    ///
    /// Stated once because the queue path and the ordinary send path both need
    /// it, and a harness added to one and not the other reads as correct in
    /// both — the same trap `title_command`'s one match exists to close.
    ///
    /// fx drops `images`: its Codex provider answered `refused` to one on capture.
    pub async fn open_turn(
        &self,
        session_id: &str,
        text: &str,
        images: &[attachments::PreparedImage],
        journal: Option<WriteJournal>,
    ) -> Option<Result<()>> {
        match self {
            Transport::Fx(session) => Some(crate::harness::fx::start_turn(session, text, journal).await),
            Transport::Grok(session) => {
                Some(crate::harness::grok::start_turn(session, text, images).await)
            }
            Transport::OpenCode(session) => {
                Some(crate::harness::opencode::start_turn(session, session_id, text, images, journal).await)
            }
            _ => None,
        }
    }

    /// The line-writing pipe, for the paths that only Claude Code has.
    ///
    /// An error rather than a silent no-op: reaching one of those with a
    /// session that writes some other way is a wiring mistake, and a control
    /// that quietly does nothing is the failure mode `control.rs` exists to
    /// warn about.
    pub fn lines(&self) -> Result<&LinePipe> {
        match self {
            Transport::Lines(stdin) => Ok(stdin),
            Transport::Rpc(_) | Transport::Pi(_) | Transport::Fx(_) | Transport::Grok(_) | Transport::OpenCode(_) => {
                bail!("this control is not wired for this harness")
            }
        }
    }
}

#[derive(Debug)]
pub struct Session {
    pub id: String,
    pub child: Child,
    /// Shared with the stdout task, which has to write back on its own: an
    /// unanswerable `control_request` must be refused from where it is read,
    /// since the CLI blocks its turn until something replies.
    pub stdin: Transport,
    pub harness: Harness,
    pub model: ModelId,
    pub effort: Option<Effort>,
    pub permission_mode: ApprovalPolicy,
    /// The stance the child was spawned on, which decides whether Claude Code
    /// can move it onto Bypass in place ([`stance_in_place`]).
    pub launch_stance: ApprovalPolicy,
    /// What the child was last told about fast mode: the pick it was spawned
    /// on, then whatever [`Session::set_fast`] last landed. Compared against
    /// the composer's pick to decide whether anything has to happen at all.
    pub fast: bool,
    pub seq: Arc<AtomicU64>,
    /// Shared with the stdout task: sends flip it here, `result` and
    /// `background_tasks_changed` flip it there.
    pub status: Arc<Mutex<StatusTracker>>,
    /// Permission requests the mapper has registered and nobody has answered.
    pub pending_permissions: PendingPermissions,
    /// Prompts typed during a running turn, waiting for the next boundary.
    /// Shared with the stdout task, which is what flushes them.
    pub queued: QueuedMessages,
}

impl Session {
    /// Closes the harness protocol before a session ends. The owning scopes
    /// handle descendants separately, including children of older launches.
    #[cfg(unix)]
    async fn stop_for_settle(self) -> Result<()> {
        match &self.stdin {
            Transport::Rpc(thread) => thread.client.close(),
            Transport::Grok(session) => session.client.close(),
            Transport::OpenCode(session) => session.client.close(),
            _ => return self.kill().await,
        }
        crate::harness::wind_down::wind_down(self.child, crate::harness::wind_down::EXIT_GRACE).await;
        Ok(())
    }

    /// Spawns the child process for the given harness.
    ///
    /// `model` is optional because pi's is: it is multi-provider, so Wain names
    /// no default it could be wrong about and lets pi's own settings decide.
    /// The other two name one in `default_model_for`, so `None` reaching them
    /// is a caller that skipped resolution rather than a state to spawn in.
    pub async fn init(
        session_id: &str,
        harness: Harness,
        model: Option<&Model>,
        effort: Option<Effort>,
        permission_mode: ApprovalPolicy,
        fast: bool,
        cwd: &str,
        // The session's own tree, for the turn-end snapshot. Differs from `cwd`
        // on a worktree creation, where the child spawns at the project root.
        session_cwd: &str,
        worktree_name: Option<&str>,
        is_new_session: bool,
        fork_from: Option<&str>,
        app: &Sink,
    ) -> Result<Session> {
        start_idle_sweep();
        start_serving_sweep(app);
        match harness {
            Harness::ClaudeCode => {
                claude_code::init(
                    session_id,
                    model.context("a Claude Code session needs a model")?,
                    effort,
                    permission_mode,
                    fast,
                    cwd,
                    session_cwd,
                    worktree_name,
                    is_new_session,
                    fork_from,
                    app,
                )
                .await
            }
            Harness::Codex => {
                // A worktree reaches Codex as a directory that already exists,
                // never as a name to create: `send_msg` resolves a base and
                // makes the tree itself, because Codex has no `-w`. A name
                // arriving here is a caller that skipped that, and a session
                // that silently ran in the wrong tree is the failure worth
                // refusing outright.
                if worktree_name.is_some() {
                    bail!("Codex cannot create a worktree — it has to be made first");
                }

                crate::harness::codex::init(
                    session_id,
                    model.context("a Codex session needs a model")?,
                    effort,
                    permission_mode,
                    fast,
                    cwd,
                    session_cwd,
                    is_new_session,
                    fork_from,
                    app,
                )
                .await
            }
            Harness::Pi => {
                // A worktree reaches pi as a directory that already exists,
                // never as a name to create — pi has no `-w`, so `send_msg`
                // resolves a base and makes the tree itself. A name arriving
                // here is a caller that skipped that, and a session that
                // silently ran in the wrong tree is worth refusing outright.
                if worktree_name.is_some() {
                    bail!("pi cannot create a worktree — it has to be made first");
                }
                // A fork reaches here as an ordinary resume, because pi's fork
                // is whole the moment its session file is copied — `send_msg`
                // filters the instruction out on `fork_needs_cli`. One arriving
                // anyway is a caller expecting a CLI-side fork pi cannot
                // perform: its own `fork` names the file rather than taking the
                // one Wain chose, since `--fork` and `--session` are refused
                // together.
                if fork_from.is_some() {
                    bail!("a pi fork is the copied session file — there is nothing to resume from");
                }

                // `None` where pi picked for itself. The spawn omits `--model`
                // there, which is the honest answer for a multi-provider CLI
                // whose user has already configured one.
                crate::harness::pi::init(
                    session_id,
                    is_new_session,
                    model,
                    effort,
                    permission_mode,
                    cwd,
                    session_cwd,
                    app,
                )
                .await
            }
            Harness::Fx => {
                // Same two refusals as pi's, for the same reasons: fx has no
                // `-w`, so the tree is made before this; and its fork was made
                // at the press, so the first send is an ordinary resume.
                if worktree_name.is_some() {
                    bail!("fx cannot create a worktree — it has to be made first");
                }
                if fork_from.is_some() {
                    bail!("an fx fork is the copy made when it was forked — there is nothing to fork on spawn");
                }

                crate::harness::fx::init(
                    session_id,
                    model,
                    effort,
                    permission_mode,
                    fast,
                    cwd,
                    session_cwd,
                    is_new_session,
                    app,
                )
                .await
            }
            Harness::Grok => {
                // The same refusal fx and pi take, for the same reason: grok's
                // `-w` makes a Grove copy under `~/.grok/worktrees` on a layout
                // of its own, so Wain makes the tree here as it does for them.
                // A name arriving anyway is a caller that skipped that, and a
                // session silently running in the wrong tree is worth refusing
                // outright.
                if worktree_name.is_some() {
                    bail!("grok cannot create a worktree — it has to be made first");
                }

                crate::harness::grok::init(
                    session_id,
                    model,
                    effort,
                    permission_mode,
                    // Rides every spawn, resume included: the fast tier is a
                    // model id here, so a respawn that dropped it would put the
                    // session back on standard speed with the switch still lit.
                    fast,
                    cwd,
                    session_cwd,
                    is_new_session,
                    fork_from,
                    app,
                )
                .await
            }
            Harness::OpenCode => {
                // No `-w`, so the tree is made before this. A fork's first send
                // carries `fork_from`, and the spawn makes the copy.
                if worktree_name.is_some() {
                    bail!("OpenCode cannot create a worktree — it has to be made first");
                }

                crate::harness::opencode::init(
                    session_id,
                    model,
                    effort,
                    permission_mode,
                    cwd,
                    session_cwd,
                    is_new_session,
                    fork_from,
                    app,
                )
                .await
            }
            // A session some newer build wrote into the shared index. Its
            // transcript still reads and its row still draws — that is what the
            // tolerant read bought — but there is no CLI here to carry it on,
            // and picking one would run a different agent inside somebody
            // else's conversation.
            Harness::Other(name) => {
                bail!("this session runs on {name}, which this version of Wain can't drive — update Wain")
            }
        }
    }

    /// Builds and saves the user's own prompt event, then writes it to the
    /// child's stdin — the CLI never echoes it back.
    ///
    /// `baseline` is the caller's working-tree snapshot, taken before this
    /// prompt reaches the child. It is passed in rather than taken here because
    /// only the manager knows which directory to snapshot: a worktree session's
    /// tree does not exist until the CLI creates it.
    pub async fn send_msg(
        &mut self,
        prompt: &str,
        attachment_paths: &[String],
        issues: &[IssueRef],
        baseline: Option<String>,
        from: Option<MessageSender>,
        origin: Option<Origin>,
        app: &Sink,
    ) -> Result<()> {
        // At a turn's end the turn reads closed before its flush has written
        // what was queued behind it, so this prompt goes under the flush lock
        // and after anything still queued, never between two of them. fx is
        // out: it reserves the next turn for its queue in `ingest`.
        let flushing = FlushLock::of(&self.id);
        let _in_order = flushing.lock.lock().await;
        // A drained pi `/compact` rides to the spawn below, against this
        // send's own turn registration (#532).
        let mut drained_compact: Option<crate::harness::pi::rpc::PiClient> = None;
        if !self.stdin.one_prompt_per_turn() {
            let earlier = std::mem::take(&mut *self.queued.lock().await);
            if !earlier.is_empty() {
                // Behind a drained pi `/compact` stays queued for its
                // close, like the flush path (#532).
                let (earlier, suffix) = split_at_pi_compact(earlier, &self.stdin, true);
                let mut delivered = 0;
                drained_compact =
                    deliver_batch(earlier, &self.id, self.harness, &self.seq, &self.stdin, None, app, &mut delivered)
                        .await;
                if suffix.is_empty() {
                    save_queue(&self.id, &[]);
                } else {
                    let mut now = self.queued.lock().await;
                    let mut restored = suffix;
                    restored.extend(now.drain(..));
                    *now = restored;
                    save_queue(&self.id, &now);
                }
                publish_queue(&self.id, &self.queued, app).await;
            }
        }
        // A drained `/compact` runs alone (#532): this send's own prompt
        // queues behind the suffix the drain left there, in the order
        // typed, and the compaction's close flushes the lot. Sent here it
        // would run beside the compaction — and ahead of the older queued
        // prompt that was already waiting.
        if let Some(client) = drained_compact
            .clone()
            .filter(|_| !crate::bots::compact::is_compact(prompt, attachment_paths))
        {
            self.queue_msg(prompt, attachment_paths, issues, from, origin, app).await?;
            if let Some(next) = self.status.lock().await.on_send() {
                publish_status_moving(&self.id, next, None, None, app).await;
            }
            let epoch = self.status.lock().await.epoch();
            tokio::spawn(run_pi_compaction(
                self.id.clone(),
                client,
                epoch,
                self.seq.clone(),
                self.status.clone(),
                self.queued.clone(),
                self.stdin.clone(),
                app.clone(),
            ));
            return Ok(());
        }
        let delivery = deliver_prompt(
            &self.id,
            self.harness,
            prompt,
            attachment_paths,
            issues,
            baseline.clone(),
            false,
            delivery_id(&self.id),
            crate::harness::pi::Delivery::WhenIdle,
            true,
            from,
            origin,
            &self.seq,
            &self.stdin,
            app,
        )
        .await?;

        // After the write: a prompt that never reached the child starts
        // nothing, and the command's error is what the frontend acts on.
        let mut next = self.status.lock().await.on_send();

        let compacting = match &self.stdin {
            Transport::Pi(client) if crate::bots::compact::is_compact(prompt, attachment_paths) => {
                client.set_compacting(true);
                Some(client.clone())
            }
            _ => None,
        };

        // A prompt pi handled itself starts no run, so nothing will ever close
        // the turn the send just opened — and the composer, already busy
        // optimistically, would sit on Stop for good. Closed here, after
        // `on_send`, since doing it before would be reopened by it. The head is
        // the baseline: nothing ran, so the changes panel reads the turn as
        // having changed nothing rather than diffing it against "now".
        if !delivery.runs {
            let closed = AgentEvent::mint(
                self.id.clone(),
                self.harness,
                self.seq.fetch_add(1, Relaxed),
                None,
                None,
                AgentEventPayload::TurnCompleted {
                    status: TurnStatus::Success,
                    stop_reason: None,
                    final_text: None,
                    auth_failed: false,
                    usage: None,
                    duration_ms: None,
                    head: baseline,
                },
            );
            if let Err(err) = app.emit("agent_event", &closed) {
                eprintln!("[emit err] {err}");
            }
            next = self.status.lock().await.on_event(&closed.payload).or(next);
            append_session_event(&self.id, closed).await?;
        }

        if let Some(next) = next {
            publish_status_moving(&self.id, next, None, (!delivery.runs).then_some(true), app).await;
        }
        // Even an immediate compaction result has to follow the running status.
        if let Some(client) = compacting.or(drained_compact) {
            let epoch = self.status.lock().await.epoch();
            tokio::spawn(run_pi_compaction(
                self.id.clone(),
                client,
                epoch,
                self.seq.clone(),
                self.status.clone(),
                self.queued.clone(),
                self.stdin.clone(),
                app.clone(),
            ));
        }

        Ok(())
    }

    /// Keeps a prompt on disk until [`flush_queued`] hands it to the running child.
    pub async fn queue_msg(
        &self,
        prompt: &str,
        attachment_paths: &[String],
        issues: &[IssueRef],
        from: Option<MessageSender>,
        origin: Option<Origin>,
        app: &Sink,
    ) -> Result<QueuedMessage> {
        let identified = delivery_id(&self.id);
        let message = QueuedMessage {
            id: identified.clone().unwrap_or_else(|| Uuid::now_v7().to_string()),
            session_id: self.id.clone(),
            text: prompt.to_string(),
            attachment_paths: attachment_paths.to_vec(),
            from,
            issues: issues.to_vec(),
            // Peeked, not taken: the flush that logs it takes the mark, and
            // logs it as a kickoff that draws nothing.
            hidden: crate::bots::is_wain_prompt(&self.id, prompt),
            origin,
        };
        let mut held = self.queued.lock().await;
        held.push(message.clone());
        if identified.is_some() {
            if let Err(error) = write_queue(&self.id, &held) {
                held.pop();
                return Err(error.into());
            }
        } else {
            save_queue(&self.id, &held);
        }
        emit_queue(&self.id, &held, app);
        Ok(message)
    }

    /// What keeps a prompt from being queued behind a turn that already ended.
    /// Decides, **under the status lock**, whether this prompt joins the running turn —
    /// queued for the turn-end flush — or finds the turn already over and must
    /// start a fresh one. `Some` was queued; `None` means the turn ended and
    /// the caller delivers now.
    ///
    /// Holding the status lock across the `turn_in_flight` read *and* the
    /// enqueue is the point: it makes this exclusive with [`ingest`]'s
    /// completion-and-reservation, which takes the same lock across its own
    /// `on_event` and queue inspection. Read `turn_in_flight` and enqueue in
    /// two separate lock holds — as reading it up in `send_msg` and queueing
    /// later would — and a completion can slip between, marking the turn done
    /// with a prompt queued behind it and no reservation, which is the race.
    ///
    /// For fx it is the whole of what keeps its two-prompt race shut: fx has no
    /// injection point, so a prompt for a live turn only ever waits here for
    /// its end. Claude Code's turn-end flush runs after the tracker closes the
    /// turn, so a prompt queued here while it is still open is drained by it.
    async fn queue_if_in_flight(
        &self,
        prompt: &str,
        attachment_paths: &[String],
        issues: &[IssueRef],
        from: Option<MessageSender>,
        origin: Option<Origin>,
        app: &Sink,
    ) -> Result<Option<QueuedMessage>> {
        let _turn = self.status.lock().await;
        if !_turn.turn_in_flight() {
            return Ok(None);
        }
        self.queue_msg(prompt, attachment_paths, issues, from, origin, app).await.map(Some)
    }

    /// Takes back the newest held prompt, newest-first because that is the one
    /// the user just typed and the only one the composer is offering to undo.
    ///
    /// `None` means the flush won the race, which needs no handling beyond
    /// leaving the composer alone: the prompt is on its way and the frontend
    /// learns so from the `user_message` that follows. A relayed message is
    /// skipped: the reader never saw it, so Esc must not drop a task's report.
    pub async fn cancel_queued(&self, app: &Sink) -> Option<QueuedMessage> {
        let mut held = self.queued.lock().await;
        let newest = held.iter().rposition(QueuedMessage::typed)?;
        let cancelled = held.remove(newest);
        save_queue(&self.id, &held);
        emit_queue(&self.id, &held, app);
        Some(cancelled)
    }

    /// Sends a prompt *into* the turn already running, for a harness that takes
    /// one.
    ///
    /// pi and grok do, and they are the reason this is not a queue. grok's
    /// is `_x.ai/interject`, read at the next tool or model gap; see
    /// [`interject`](crate::harness::grok::interject).
    ///
    /// pi's `streamingBehavior: "steer"` puts the prompt on pi's own steering
    /// queue, which it drains at the next tool-call boundary inside the run —
    /// before the model call after it, verified live. So the boundary is pi's
    /// to find and the prompt is pi's to hold, where Wain's queue exists
    /// precisely because Claude Code offers neither.
    ///
    /// Written through rather than held, which trades the same thing
    /// [`queue_and_flush`](Self::queue_and_flush) trades and buys more for it:
    /// there is no window to cancel in, and in exchange the prompt lands at a
    /// boundary pi guarantees rather than one this side raced for. The UI
    /// states the trade by itself — a prompt written straight through draws no
    /// pending row, so it offers no Esc.
    pub async fn steer(
        &mut self,
        prompt: &str,
        attachment_paths: &[String],
        issues: &[IssueRef],
        from: Option<MessageSender>,
        origin: Option<Origin>,
        app: &Sink,
    ) -> Result<()> {
        let sent = deliver_prompt(
            &self.id,
            self.harness,
            prompt,
            attachment_paths,
            issues,
            // No baseline, for the reason a flushed prompt has none: the
            // changes panel pairs the newest baseline with the newest head
            // after it, so a snapshot taken mid-turn would cut the running
            // turn's range in two and credit it with only the work that
            // followed this prompt.
            None,
            false,
            delivery_id(&self.id),
            crate::harness::pi::Delivery::Steer,
            true,
            from,
            origin,
            &self.seq,
            &self.stdin,
            app,
        )
        .await;
        match sent {
            // Drawn beside the bubble, for `deliver_batch`'s reason: returned to
            // the composer, it leaves a message nothing answers, and a retry
            // draws it twice.
            Err(err) if err.is::<Undelivered>() && delivery_id(&self.id).is_none() => {
                eprintln!("[steer err] {err:#}");
                report_send_failure(&self.id, self.harness, &format!("{err:#}"), &self.seq, app).await;
                Ok(())
            }
            // Nothing logged yet — an attachment that could not be read — so the
            // composer keeps the draft and says why.
            other => other.map(|_| ()),
        }
    }

    /// Holds a prompt and immediately hands it over, for the case where a tool
    /// call is already running.
    ///
    /// Through the queue rather than written directly, so a prompt already
    /// waiting goes out ahead of this one instead of being overtaken.
    pub async fn queue_and_flush(
        &self,
        prompt: &str,
        attachment_paths: &[String],
        issues: &[IssueRef],
        from: Option<MessageSender>,
        origin: Option<Origin>,
        app: &Sink,
    ) -> Result<Option<QueuedMessage>> {
        self.queue_msg(prompt, attachment_paths, issues, from, origin, app).await?;
        flush_queued_admitted(
            &self.id,
            self.harness,
            &self.queued,
            &self.seq,
            &self.stdin,
            &self.status,
            None,
            None,
            app,
        )
        .await;
        check_cloud_handoff(&self.id, &self.queued).await
    }

    /// Switches the model of a running child. Verified against the CLI: the
    /// reply after this arrives from the new model, so no respawn is needed.
    /// There is no `set_effort` counterpart — the CLI rejects that subtype, and
    /// an `effort` field on this request is accepted but ignored.
    pub async fn set_model(&mut self, model: &Model, app: &Sink) -> Result<()> {
        if let Transport::Fx(session) = &self.stdin {
            // `app` reaches fx alone, and for one reason: its reply restates
            // the new model's effort ladder, which the composer's picker has to
            // be told about or it keeps offering the old model's levels.
            let outcome = crate::harness::fx::set_model(session, model, app).await;
            // **What the child is on, not what was asked for, and the refusal
            // path is the whole reason.** A cross-provider switch moves the
            // provider first, and fx answers that by putting the session on the
            // *new provider's* own remembered model — so a model call refused
            // after it leaves the child somewhere neither side chose. Adopting
            // fx's own answer is what stops this struct, the index and the
            // child naming three different models, which is a session whose
            // every later send retries the same refusal.
            if let Some(landed) = crate::harness::fx::landed_model(session) {
                self.model = landed;
            }
            // fx turns fast mode off on a model without it, so the fast check
            // after this must compare against what the child is on.
            self.fast = session.current_fast();
            outcome?;
            self.model = model.id.clone();
            return Ok(());
        }

        // grok's is the same request without fx's provider half — one vendor,
        // so there is nothing for a model to belong to but grok.
        if let Transport::Grok(session) = &self.stdin {
            crate::harness::grok::set_model(session, model, self.fast).await?;
            self.model = model.id.clone();
            return Ok(());
        }

        if let Transport::Pi(client) = &self.stdin {
            crate::harness::pi::set_model(client, model).await?;
            self.model = model.id.clone();
            return Ok(());
        }

        // OpenCode drops effort on a model change and this sends it again, so
        // the effort arm after this compares against what the child is on.
        if let Transport::OpenCode(session) = &self.stdin {
            self.effort = crate::harness::opencode::set_model(session, model, self.effort).await?;
            self.model = model.id.clone();
            return Ok(());
        }

        // Codex takes it on the next `turn/start`, which sticks to the thread.
        if let Transport::Rpc(thread) = &self.stdin {
            thread.update(|settings| settings.set_model(model));
            self.model = model.id.clone();
            return Ok(());
        }

        write_line(
            self.stdin.lines()?,
            &ControlLine::new(ControlRequest::SetModel { model: &model.arg }),
        )
        .await?;
        self.model = model.id.clone();

        Ok(())
    }

    /// Moves a running child on or off its harness's faster tier — Claude
    /// Code's `apply_flag_settings`, grok's model twin, fx's `fast` config
    /// option, Codex's `serviceTier` on the next `turn/start`.
    ///
    /// `Capabilities::fast_mode` is what keeps pi, which has none, off this
    /// path. The recorded value moves only once the write has, so a failed
    /// control leaves the session describing what the child is still on.
    pub async fn set_fast(&mut self, fast: bool) -> Result<()> {
        // grok's fast tier is a model id, so its switch is a model switch and
        // there is no flag to send. `fast_arg` is what pairs the two, and the
        // recorded model stays the *base* id either way: what the reader picked
        // and what the switch does to it are two settings, and collapsing them
        // onto the index would make the picker read as having moved itself.
        if let Transport::Grok(session) = &self.stdin {
            let model = crate::harness::grok::models::find(&self.model)
                .await
                .context("this session's model is not one grok lists")?;
            crate::harness::grok::set_model(session, &model, fast).await?;
            self.fast = fast;
            return Ok(());
        }

        // Codex's `serviceTier`, on the next `turn/start`.
        if let Transport::Rpc(thread) = &self.stdin {
            thread.update(|settings| settings.set_fast(fast));
            self.fast = fast;
            return Ok(());
        }

        // fx's is a session config option; the session records what fx said.
        if let Transport::Fx(session) = &self.stdin {
            let result = crate::harness::fx::set_fast(session, fast).await;
            self.fast = session.current_fast();
            return result;
        }

        write_line(
            self.stdin.lines()?,
            &ControlLine::new(ControlRequest::ApplyFlagSettings {
                settings: FlagSettings { fast_mode: fast },
            }),
        )
        .await?;
        self.fast = fast;

        Ok(())
    }

    /// Switches the effort of a running child wherever the wire carries one:
    /// a config option on fx and grok, `set_thinking_level` on pi, the next
    /// `turn/start` on Codex. Claude Code respawns for one, and
    /// `caps().applies_effort_in_place` is what keeps it off this path.
    ///
    /// `None` is the harness's own default, which nothing here can spell back
    /// onto the wire, so it is recorded and left to the next respawn.
    pub async fn set_effort(&mut self, effort: Option<Effort>, app: &Sink) -> Result<()> {
        // grok takes the same config option and needs no `Sink`: its
        // ladder rides the handshake, per model, so the picker learns nothing
        // from a reply the list has not already told it.
        if let Transport::Grok(session) = &self.stdin {
            if let Some(effort) = effort {
                let model = crate::harness::grok::models::find(&self.model).await;
                crate::harness::grok::set_effort(session, model.as_ref(), effort).await?;
            }
            self.effort = effort;
            return Ok(());
        }

        // OpenCode's `effort` option. `None` is OpenCode's own default.
        if let Transport::OpenCode(session) = &self.stdin {
            if let Some(effort) = effort {
                crate::harness::opencode::set_effort(session, effort).await?;
            }
            self.effort = effort;
            return Ok(());
        }

        // pi's `set_thinking_level`. `None` is pi's own default, which nothing
        // here can spell, so it is recorded and left to the next respawn.
        if let Transport::Pi(client) = &self.stdin {
            if let Some(effort) = effort {
                crate::harness::pi::set_effort(client, effort).await?;
            }
            self.effort = effort;
            return Ok(());
        }

        // Codex's rides the next `turn/start`. `None` leaves the field off,
        // which keeps the thread's level until the next respawn.
        if let Transport::Rpc(thread) = &self.stdin {
            thread.update(|settings| settings.set_effort(effort));
            self.effort = effort;
            return Ok(());
        }

        let Transport::Fx(session) = &self.stdin else {
            bail!("this harness has no in-place effort switch");
        };
        if let Some(effort) = effort {
            // `app` is here for the same reason `set_model` has it: fx accepting
            // the level is what proves the active model takes it, and the
            // picker is drawn from a list that cannot otherwise learn so.
            let config = crate::harness::fx::set_effort(session, effort).await?;
            crate::harness::fx::note_effort(session, &config, effort, app);
        }
        self.effort = effort;

        Ok(())
    }

    /// Interrupts the in-flight turn without killing the child. Verified
    /// against the CLI: it acks with a `control_response`, aborts running tools
    /// (`terminal_reason: "aborted_tools"`) or streaming
    /// (`"aborted_streaming"`), ends the turn as `error_during_execution`, and
    /// usually opens a follow-up turn to narrate the abort — so the status
    /// machine needs nothing special here, the resulting events drive it.
    pub async fn interrupt(&mut self) -> Result<()> {
        // Codex answers the ack immediately and ends the turn with its own
        // `turn/completed` carrying `interrupted`, so the reader is what
        // reports the stop — nothing waits here for the turn to actually end.
        if let Transport::Rpc(thread) = &self.stdin {
            return crate::harness::codex::interrupt_turn(thread).await;
        }

        // A notification: fx answers the prompt itself with `cancelled`, and
        // the reader reports the stop off that.
        if let Transport::Fx(session) = &self.stdin {
            return crate::harness::fx::cancel(session);
        }

        // grok's is the same notification. It kills the running *foreground*
        // tool and answers the prompt `cancelled`; a backgrounded task survives
        // it, which is settle's problem rather than Stop's.
        if let Transport::Grok(session) = &self.stdin {
            return crate::harness::grok::cancel(session);
        }

        // The same notification; OpenCode aborts the running tool itself.
        if let Transport::OpenCode(session) = &self.stdin {
            return crate::harness::opencode::cancel(session);
        }

        // pi never reaches here: its Stop goes through
        // [`pi::desk`](crate::harness::pi::desk), which is registered for the
        // life of the reader. Arriving means the desk has gone and the child
        // with it, so there is nothing left to abort.
        if matches!(self.stdin, Transport::Pi(_)) {
            bail!("that pi session is no longer running");
        }

        write_line(self.stdin.lines()?, &ControlLine::new(ControlRequest::Interrupt)).await?;

        Ok(())
    }

    /// Stops one background task by id.
    ///
    /// Separate from [`interrupt`](Self::interrupt) because the CLI keeps them
    /// separate, and because they are asked for separately: Stop ends the turn
    /// and leaves every running task alone, so this is the only way to name one.
    ///
    /// Nothing is emitted here. The CLI republishes the task set and files a
    /// `task_notification` with `status: "stopped"` on its own, which is what
    /// settles the panel row — so minting anything would be a second source for
    /// what already arrives. The session's status is not among the things it
    /// settles: that followed the turn, which ended without waiting for this.
    ///
    /// The model is not told, and that is Claude Code's own behaviour rather
    /// than a gap left here. It notifies on a task *completing* — a
    /// `<task-notification>` user line naming the task and its exit — and says
    /// of stops in its own orphan-scan text that those made "via the UI, Monitor
    /// timeout, or agent teardown … leave no transcript marker". Synthesizing
    /// one would mean waking the model for a turn to announce something the
    /// harness deliberately keeps quiet.
    pub async fn stop_task(&mut self, task_id: &str) -> Result<()> {
        if let Transport::Grok(session) = &self.stdin {
            return crate::harness::grok::stop_task(session, task_id).await;
        }

        write_line(
            self.stdin.lines()?,
            &ControlLine::new(ControlRequest::StopTask { task_id }),
        )
        .await?;

        Ok(())
    }

    /// Switches the permission stance of a running child. Unlike effort, the CLI
    /// does have a `set_permission_mode` subtype, so this needs no respawn.
    pub async fn set_permission_mode(&mut self, mode: ApprovalPolicy) -> Result<()> {
        if let Transport::Fx(session) = &self.stdin {
            crate::harness::fx::set_mode(session, mode).await?;
            self.permission_mode = mode;
            return Ok(());
        }

        // Both of Codex's halves ride the next `turn/start`: the approval
        // policy and the sandbox as a policy object.
        if let Transport::Rpc(thread) = &self.stdin {
            thread.update(|settings| settings.set_stance(mode));
            self.permission_mode = mode;
            return Ok(());
        }

        write_line(
            self.stdin.lines()?,
            &ControlLine::new(ControlRequest::SetPermissionMode {
                mode: mode.as_arg(),
            }),
        )
        .await?;
        self.permission_mode = mode;

        Ok(())
    }

    /// Answers a pending permission request and records the decision.
    ///
    /// The reply goes out before the event is minted: the CLI's turn is blocked
    /// on it, and a failure to persist the transcript row is not worth holding
    /// an agent still for. Taking the entry out of the map is what makes this
    /// single-shot — a second click on a card the frontend hasn't repainted yet
    /// finds nothing and errors rather than double-answering.
    pub async fn respond_permission(
        &mut self,
        request_id: &str,
        option_id: &str,
        app: &Sink,
    ) -> Result<()> {
        let (pending, chosen) = {
            let mut guard = self
                .pending_permissions
                .lock()
                .expect("pending permissions mutex poisoned");

            let pending = guard
                .get(request_id)
                .with_context(|| format!("no pending permission request {request_id}"))?;

            let chosen = pending
                .options
                .get(option_id)
                .with_context(|| format!("unknown permission option {option_id}"))?
                .clone();

            // Only removed once the option resolved: an unknown id leaves the
            // request answerable rather than stranding the turn.
            let pending = guard.remove(request_id).expect("just read under this lock");
            (pending, chosen)
        };

        // Answered on the channel that asked. Codex's button carries the whole
        // result — the server's own decision for an approval, an elicitation
        // result for an MCP tool call; Claude's verdict is composed here out of
        // the rule the button carried.
        match (&self.stdin, &pending.reply) {
            (Transport::Rpc(thread), Reply::Rpc(rpc_id)) => {
                let result = chosen
                    .decision
                    .clone()
                    .context("this option carries no decision to send")?;
                thread.client.respond(*rpc_id, result)?;
            }
            // fx's decision is the whole ACP outcome envelope, built by the
            // button, so it goes back as the result itself.
            (Transport::Fx(session), Reply::Rpc(rpc_id)) => {
                let outcome = chosen
                    .decision
                    .clone()
                    .context("this option carries no outcome to send")?;
                session.client.respond(*rpc_id, outcome)?;
            }
            // grok's is the same envelope for a consent, and the **whole**
            // result for a plan approval — `{"outcome":"approved"}` rather than
            // a `selected` wrapper — so the button's payload goes back as it was
            // built and nothing here composes one.
            (Transport::Grok(session), Reply::Rpc(rpc_id)) => {
                let outcome = chosen
                    .decision
                    .clone()
                    .context("this option carries no outcome to send")?;
                session.client.respond(*rpc_id, outcome)?;
            }
            // ACP's outcome envelope again, built by the button.
            (Transport::OpenCode(session), Reply::Rpc(rpc_id)) => {
                let outcome = chosen
                    .decision
                    .clone()
                    .context("this option carries no outcome to send")?;
                session.client.respond(*rpc_id, outcome)?;
            }
            _ => {
                write_line(
                    self.stdin.lines()?,
                    &decision_response(request_id, &pending, &chosen),
                )
                .await?;
            }
        }

        let payload = AgentEventPayload::PermissionDecided {
            request_id: request_id.to_string(),
            tool_use_id: pending.tool_use_id,
            behavior: chosen.option.behavior,
            label: chosen.option.label,
            automatic: false,
        };

        // Emitted, never persisted — it exists to retire the request's card, and
        // the request itself is not persisted either. Still numbered through the
        // shared counter so the live transcript orders it correctly.
        let decision = AgentEvent::mint(
            self.id.clone(),
            self.harness,
            self.seq.fetch_add(1, Relaxed),
            None,
            None,
            payload,
        );

        app.emit("agent_event", &decision)?;

        Ok(())
    }

    /// Sends the user's answers back and retires the card.
    ///
    /// Single-shot and reply-first for the same reasons as
    /// [`respond_permission`](Self::respond_permission), and it mints the same
    /// `PermissionDecided` — the frontend has one way to clear a pending card,
    /// and giving questions a second one would mean two things to keep in step.
    /// The verdict is always an allow; the label is what actually happened,
    /// since no option was picked.
    ///
    /// An empty map is a skip, not an error: the harness turns it into "the user
    /// did not answer", which is the truthful thing to tell the agent.
    pub async fn answer_questions(
        &mut self,
        request_id: &str,
        answers: HashMap<String, String>,
        app: &Sink,
    ) -> Result<()> {
        // Refused *before* the entry is taken, which is the whole of the
        // ordering. pi never reaches here — its answers go through
        // [`pi::desk`](crate::harness::pi::desk) — so arriving means the desk
        // has gone and the child with it. Taking the entry first and refusing
        // second consumed the one thing the reader's own retirement needed to
        // find, so the card it could no longer answer was never retired either.
        if matches!(self.stdin, Transport::Pi(_)) {
            bail!("that pi session is no longer running");
        }

        let pending = {
            let mut guard = self
                .pending_permissions
                .lock()
                .expect("pending permissions mutex poisoned");

            guard
                .remove(request_id)
                .with_context(|| format!("no pending permission request {request_id}"))?
        };

        // grok asks as a JSON-RPC peer, so the answer names the id it asked
        // with — and its result is an **internally tagged enum** rather than
        // Claude Code's "allow with the answers folded into the tool's own
        // input". Every shape without that `outcome` tag is refused outright,
        // which fails the tool; see `grok::permissions::question_answer`.
        match (&self.stdin, &pending.reply) {
            (Transport::Grok(session), Reply::Rpc(rpc_id)) => {
                let result = crate::harness::grok::permissions::question_answer(&answers);
                session.client.respond(*rpc_id, result)?;
            }
            // OpenCode 2's `elicitation/create`: answers go back on the form's
            // own field keys, held on the entry when the card was raised.
            (Transport::OpenCode(session), Reply::Rpc(rpc_id)) => {
                let result = crate::harness::opencode::questions::answer(&pending.input, &answers);
                session.client.respond(*rpc_id, result)?;
            }
            _ => {
                write_line(
                    self.stdin.lines()?,
                    &answer_response(request_id, &pending, &answers),
                )
                .await?;
            }
        }

        let decision = dialog_decided(
            &self.id,
            self.harness,
            &self.seq,
            request_id,
            pending.tool_use_id,
            answers.is_empty(),
        );

        app.emit("agent_event", &decision)?;

        Ok(())
    }

    /// Ends the child process. Takes `self` by value — a stopped session can't
    /// be reused.
    ///
    /// grok is killed, and that is measured rather than assumed. It was asked
    /// to leave for its own session store's sake, which cost ~4s on every
    /// settle and delete: `session/close` is honoured — the session's process
    /// scope is reclaimed within milliseconds — and **never answered**, so the
    /// whole grace went on a reply that was not coming, and the child then
    /// takes ~3s to exit whatever is sent, so the second grace timed out and
    /// killed it anyway. Nothing is lost: `~/.grok/sessions/<cwd>/<id>/` is
    /// written per turn rather than at exit, a killed session keeps a complete
    /// history and summary, and the `.lock` files beside them are flocks the
    /// kernel drops with the process.
    ///
    /// pi is asked to exit rather than killed, and that is not politeness: it
    /// holds `~/.pi/agent/auth.json.lock` while it runs and a `SIGKILL`ed one
    /// leaves it behind, so the cost of killing lands on the **next** pi, which
    /// waits that stale lock out for ~30s before answering anything. Every
    /// caller here is one where another pi follows — a respawn for an effort
    /// change, an update install, a delete and retry.
    ///
    /// Claude Code is never killed outright either (#161): one cut off while
    /// refreshing its login leaves a spent refresh token on disk, and every
    /// session on the machine is logged out. Its stdin is closed and it exits
    /// by itself. A turn still running would carry on past that, so it is sent
    /// `SIGTERM` at once instead, which the CLI handles by stopping; so is one
    /// whose pipe a write holds, since that write may be stuck on a child no
    /// longer reading. Awaited, since a respawn must not resume the
    /// conversation beside the old child.
    pub async fn kill(mut self) -> Result<()> {
        if let Transport::Lines(stdin) = &self.stdin {
            let running = self.status.try_lock().map_or(true, |t| t.turn_in_flight());
            let closed = stdin.try_lock().map(|mut pipe| drop(pipe.take())).is_ok();
            let exit = match running || !closed {
                true => Duration::ZERO,
                false => crate::harness::wind_down::EXIT_GRACE,
            };
            crate::harness::wind_down::wind_down(self.child, exit).await;
            return Ok(());
        }

        if let Transport::Pi(client) = &self.stdin {
            // The desk is deliberately *not* closed here. Its reader owns that,
            // and closing ahead of the shutdown meant every explicit kill — a
            // respawn, a delete, a first send that failed — left the reader
            // nothing to retire and its cards up for good. Until EOF reaches the
            // reader an answer still fails honestly: `close` breaks the writer,
            // so the reply errors rather than being claimed as delivered.
            crate::harness::pi::shutdown(&mut self.child, client).await;
            return Ok(());
        }

        // fx holds a `session.lock` per session, released on a clean exit.
        if let Transport::Fx(session) = &self.stdin {
            crate::harness::fx::shutdown(&mut self.child, session).await;
            return Ok(());
        }

        // OpenCode's language and MCP servers are its children, and would
        // outlive a kill of the parent alone.
        if let Transport::OpenCode(_) = &self.stdin {
            crate::harness::opencode::kill_tree(&mut self.child).await;
            return Ok(());
        }

        let _ = self.child.kill().await?;
        Ok(())
    }

    /// Whether nothing has run for `limit` and nothing waits on this child: no
    /// card up, which only it can answer, and no prompt queued for it.
    fn idle_past(&self, now: Instant, limit: Duration) -> bool {
        let Ok(tracker) = self.status.try_lock() else { return false };
        tracker.idle_for(now).is_some_and(|idle| idle >= limit)
            && self.pending_permissions.try_lock().is_ok_and(|p| p.is_empty())
            && self.queued.try_lock().is_ok_and(|q| q.is_empty())
    }

    /// [`kill`](Self::kill), then everything the child had started — a
    /// background Bash, a dev server. `kill` alone signals the agent's own pid,
    /// so those were orphaned and kept running under launchd. Only delete and
    /// settle take this route: a respawn wants the dev server to survive it.
    ///
    /// The descendants go *before* the parent, and straight off the walk. A
    /// dead parent's children are reparented and the walk can no longer find
    /// them; and a pid held across the parent's shutdown could belong to
    /// some other process by the time it is signalled. Signalled while the
    /// parent lives, a pid the walk just found is still its child. Cost:
    /// anything spawned during a pi or fx graceful exit is missed.
    pub async fn kill_tree(self) -> Result<()> {
        if let Some(root) = self.child.id() {
            crate::local_servers::kill_descendants(root).await;
        }
        self.kill().await
    }
}

/// The event that retires an answered question's card.
///
/// Shared with [`pi::desk`](crate::harness::pi::desk), which answers pi's
/// dialogs without going through the session map at all — so this is the one
/// place the shape is stated. Two copies would differ on exactly the field
/// nobody is watching, and the card is retired by this event alone.
///
/// Always `Allow`: a question is not a consent, the call runs either way, and
/// the answer *is* the reply. `Skipped` is a real answer too — pi resolves the
/// dialog to the default it was built with — so the label reports which of the
/// two happened rather than whether anything did.
pub fn dialog_decided(
    session_id: &str,
    harness: Harness,
    seq: &Arc<AtomicU64>,
    request_id: &str,
    tool_use_id: String,
    skipped: bool,
) -> AgentEvent {
    AgentEvent::mint(
        session_id.to_string(),
        harness,
        seq.fetch_add(1, Relaxed),
        None,
        None,
        AgentEventPayload::PermissionDecided {
            request_id: request_id.to_string(),
            tool_use_id,
            behavior: PermissionBehavior::Allow,
            label: if skipped { "Skipped" } else { "Answered" }.to_string(),
            automatic: false,
        },
    )
}

/// Writes one JSON line to a child's stdin. The CLI's input format is
/// line-delimited, so the newline and the flush are part of the message rather
/// than tidiness.
///
/// Takes anything serializable rather than a built [`Value`](serde_json::Value),
/// so a typed line goes out without being rendered into one first.
pub async fn write_line(stdin: &LinePipe, value: &impl Serialize) -> Result<()> {
    let mut line = serde_json::to_string(value)?;
    line.push('\n');

    let mut guard = stdin.lock().await;
    let pipe = guard.as_mut().context("the agent is shutting down")?;
    pipe.write_all(line.as_bytes()).await?;
    pipe.flush().await?;
    Ok(())
}

/// A prompt already drawn and logged whose send then failed, so a caller can
/// tell it from a failure that left nothing on screen. Marked on the two sends
/// [`Session::steer`] reaches, pi's and grok's.
#[derive(Debug)]
struct Undelivered;

impl std::fmt::Display for Undelivered {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("couldn't hand the prompt to the agent")
    }
}

/// A bot chat's hand-over, taken for one send and put back unless that send
/// reached the agent, so a retry still carries the conversation. An ask the
/// prompt armed is taken back the same way, or the next turn would answer it.
struct HandoverGuard<'a> {
    session_id: &'a str,
    text: Option<String>,
    ask: bool,
}

impl HandoverGuard<'_> {
    fn sent(&mut self) {
        self.text = None;
        self.ask = false;
    }
}

impl Drop for HandoverGuard<'_> {
    fn drop(&mut self) {
        if let Some(text) = self.text.take() {
            crate::bots::restore_handover(self.session_id, text);
        }
        if self.ask {
            crate::bots::talk::undo_ask(self.session_id);
        }
    }
}

/// A bot chat's hidden lead-in for its next prompt: the hand-over, then what
/// the reader did to its tasks. Taken once; put back with
/// [`crate::bots::restore_handover`] where the send fails.
async fn take_hidden(session_id: &str) -> Option<String> {
    let hidden: String = [crate::bots::take_handover(session_id), crate::bots::take_since(session_id).await]
        .into_iter()
        .flatten()
        .collect();
    (!hidden.is_empty()).then_some(hidden)
}

/// `text` with the hidden lead-in ahead of it, or after it where `after`: a
/// slash command only reads as one at the start, and fx's skills take the
/// words that follow as theirs.
fn lead_in_around(hidden: Option<&str>, text: &str, after: bool) -> String {
    match hidden {
        // A hand-over's closing cue points at words that now sit above it.
        Some(hidden) if after => {
            let hidden = hidden.replace(&format!("{}\n\n", crate::bots::NEW_MESSAGE_CUE), "");
            format!("{text}\n\n{}", hidden.trim_end())
        }
        Some(hidden) => format!("{hidden}{text}"),
        None => text.to_string(),
    }
}

struct PromptDelivery {
    text: String,
    images: Vec<attachments::PreparedImage>,
    runs: bool,
    event_id: String,
    pending_event: Option<AgentEvent>,
    #[cfg(any(feature = "serve", feature = "desktop"))]
    handoff: Option<crate::cloud_pause::Handoff>,
}

fn delivery_id(session_id: &str) -> Option<String> {
    #[cfg(any(feature = "serve", feature = "desktop"))]
    return crate::cloud_pause::message_id(session_id);
    #[cfg(not(any(feature = "serve", feature = "desktop")))]
    None
}

/// A flush can send an older message even when the reply that triggered it fails.
async fn check_cloud_handoff(session: &str, queued: &QueuedMessages) -> Result<Option<QueuedMessage>> {
    let Some(id) = delivery_id(session) else { return Ok(None) };
    #[cfg(any(feature = "serve", feature = "desktop"))]
    if crate::cloud_pause::was_accepted() {
        return Ok(None);
    }
    if let Some(message) = queued.lock().await.iter().find(|message| message.id == id) {
        return Ok(Some(message.clone()));
    }
    bail!("The Cloud machine couldn't send this message. Your draft is still here.")
}

/// Delivers a prompt to the child and records it in the transcript.
/// A Cloud message with a retry identity is recorded once the child accepts it.
///
/// Free rather than a method because a queued prompt is delivered from the
/// stdout task, which holds the same handles but no `Session`.
#[allow(clippy::too_many_arguments)]
async fn deliver_prompt(
    session_id: &str,
    // Whose conversation this prompt joins. Recorded on the event rather than
    // assumed, since this is the one event Wain mints itself for every harness.
    harness: Harness,
    prompt: &str,
    attachment_paths: &[String],
    // Already resolved against the tracker by the caller. Appended to the text
    // the child is given, so the transcript keeps showing exactly what the
    // model was told — the same rule a non-image attachment's `@path` follows.
    issues: &[IssueRef],
    baseline: Option<String>,
    queued: bool,
    message_id: Option<String>,
    // Where this lands on a harness that can take a prompt into a turn already
    // running. Ignored by every other transport, which has one way in.
    delivery: crate::harness::pi::Delivery,
    // `false` logs the prompt and hands its prepared text back without sending
    // it — [`flush_one_per_turn`] alone, which logs every held message as its
    // own bubble and then opens **one** turn with the lot, fx taking one prompt
    // per turn. No other transport is written to answer it, and none passes it.
    send: bool,
    from: Option<MessageSender>,
    origin: Option<Origin>,
    seq: &Arc<AtomicU64>,
    transport: &Transport,
    app: &Sink,
) -> Result<PromptDelivery> {
    // Ahead of the event, because it is what decides the event's own text:
    // a non-image attachment becomes an `@path` mention on the prompt, and
    // the transcript has to show what the model was actually given.
    #[cfg(any(feature = "serve", feature = "desktop"))]
    let handoff = match &message_id {
        Some(id) => crate::cloud_pause::Handoff::find(session_id, id).await?,
        None => None,
    };
    #[cfg(any(feature = "serve", feature = "desktop"))]
    let identified_send = handoff.is_some();
    #[cfg(not(any(feature = "serve", feature = "desktop")))]
    let identified_send = false;
    let prepared = attachments::prepare(session_id, prompt, attachment_paths, harness, identified_send).await?;
    if identified_send && matches!(transport, Transport::Fx(_)) && !prepared.images.is_empty() {
        bail!("fx cannot send the image attachments in this reply");
    }
    let text = prepared.text;
    // A bot chat taking over from another agent: the conversation so far goes
    // ahead of the first prompt, sent and never logged, so the chat draws only
    // what the reader typed. What the reader did to the bot's tasks meanwhile
    // rides the same way, and a failed send keeps it for the retry with the rest.
    // A logged-only prompt leaves it for [`flush_one_per_turn`], which owns the
    // send. So does a slash command, which only reads as one at the start,
    // except on Codex, whose input carries the lead-in as an item of its own,
    // and fx, whose commands are all skills that read the words after them.
    let slash = text.starts_with('/');
    let fx = matches!(transport, Transport::Fx(_));
    // Codex, pi and fx expand no `/compact` typed as a prompt — Codex and fx
    // hand it to the model as text, pi runs only extension commands — so each
    // is routed to its own compaction below, with nothing riding along.
    let compact = crate::bots::compact::is_compact(prompt, attachment_paths)
        && (matches!(transport, Transport::Rpc(_))
            || (matches!(transport, Transport::Pi(_))
                && matches!(delivery, crate::harness::pi::Delivery::WhenIdle))
            || (send && matches!(transport, Transport::Fx(session) if session.compacts())));
    let lead_in = send && !compact && (!slash || fx || matches!(transport, Transport::Rpc(_)));
    let mut handover =
        HandoverGuard { session_id, text: if lead_in { take_hidden(session_id).await } else { None }, ask: false };
    // Here, where the prompt reaches the child, not at send: a queued message
    // joins whichever turn takes it, and that turn is the one that answers.
    handover.ask = crate::bots::talk::delivered(session_id, from.as_ref());
    let given = lead_in_around(handover.text.as_deref(), &text, slash && fx);
    // After the prompt and never logged, so no transcript draws it and a resend
    // of the logged text cannot carry it twice. Not on a slash command, whose
    // arguments it would join, nor on a prompt nobody typed.
    let tag = origin
        .filter(|_| from.is_none() && !slash && !crate::bots::is_wain_prompt(session_id, prompt))
        .and_then(|origin| origin.tag());
    let given = match &tag {
        Some(tag) if given.is_empty() => tag.clone(),
        Some(tag) => format!("{given}\n\n{tag}"),
        None => given,
    };

    // Ahead of the event for a second reason, and this one is about failure
    // rather than content. Codex resolves a leading `/skill` by asking its own
    // child, which can go unanswered — and everything below this line is
    // irreversible: the event is emitted and appended to a log
    // that only grows. Failing after it leaves a bubble with no turn behind it,
    // and the retry the error invites draws the reader's sentence twice.
    let codex = match transport {
        Transport::Rpc(thread) if send && !compact => {
            // The skill is resolved off the reader's own text, so a lead-in
            // cannot hide its leading `/`.
            let mut input = crate::harness::codex::turn_input(thread, &text, &prepared.images).await?;
            if let (Some(hidden), Some(items)) = (&handover.text, input.as_array_mut()) {
                let at = usize::from(items.first().is_some_and(|i| i["type"] != "text"));
                items.insert(at, json!({"type": "text", "text": hidden}));
            }
            if let (Some(tag), Some(items)) = (&tag, input.as_array_mut()) {
                items.push(json!({"type": "text", "text": tag}));
            }
            Some((thread, input))
        }
        _ => None,
    };

    // A bot whose chat opens on a welcome (Wain Bot) has it written down as
    // the chat's first message, ahead of the prompt that started the session,
    // so the chat reads after a restart as it did before the first send. One
    // event per message, each its own bubble. The agent is handed the same
    // words in the hidden lead-in, never as a turn of its own.
    for text in crate::bots::take_welcome(session_id).unwrap_or_default() {
        let event = AgentEvent::mint(
            session_id.to_string(),
            harness,
            seq.fetch_add(1, Relaxed),
            None,
            None,
            AgentEventPayload::AssistantText { block: None, text },
        );
        app.emit("agent_event", &event)?;
        append_session_event(session_id, event).await?;
    }
    let counter = seq;
    let seq = seq.fetch_add(1, Relaxed);
    let wain = crate::bots::take_wain_prompt(session_id, prompt);
    crate::bots::learn::note_prompt(session_id, prompt, from.as_ref(), wain);
    // Who this turn is for is read off who sent its prompts (#224).
    crate::notify::note_prompt(session_id, crate::notify::Starter::of(from.as_ref(), wain));
    crate::notify::taken_up(from.as_ref());
    if let Some(sender) = &from {
        crate::notify::received(session_id, &sender.title, &text, app);
    }

    let payload = AgentEventPayload::UserMessage {
        text: text.clone(),
        issues: issues.to_vec(),
        images: prepared
            .images
            .iter()
            .map(|i| ImageRef {
                path: Some(i.stored_path.clone()),
                url: None,
                mime_type: Some(i.mime_type.clone()),
            })
            .collect(),
        baseline,
        queued,
        from,
        // Absent means "this session's own cwd", which is the truth for every
        // message a session logs itself. Only a fork records one.
        cwd: None,
        kickoff: wain,
    };
    // Nothing tracks turns yet; Claude Code opens one per `init`.
    let mut agent_event = AgentEvent::mint(session_id.to_string(), harness, seq, None, None, payload);
    if let Some(id) = message_id {
        agent_event.id = id;
    }

    let event_id = agent_event.id.clone();

    // The frontend clears aside and any scheduled continue on the event below,
    // so the index has to agree —
    // and first, so a Set aside the reader makes after seeing the event lands
    // after this and wins. Best effort: a sidebar flag is not worth failing a
    // delivery over.
    if queued {
        if let Err(e) = crate::store::clear_on_delivery(session_id).await {
            eprintln!("[clear aside err] {e:#}");
        }
    }

    if !identified_send {
        record_prompt(session_id, agent_event.clone(), counter, app).await?;
    }

    let mut delivery_result = PromptDelivery {
        text: given, images: Vec::new(), runs: true, event_id, pending_event: None,
        #[cfg(any(feature = "serve", feature = "desktop"))]
        handoff,
    };
    let given = &delivery_result.text;

    // Logged, not sent: the caller holds the text and opens the turn itself.
    if !send {
        handover.sent();
        delivery_result.images = prepared.images;
        if identified_send {
            delivery_result.pending_event = Some(agent_event);
        }
        return Ok(delivery_result);
    }

    #[cfg(any(feature = "serve", feature = "desktop"))]
    if let Some(handoff) = &delivery_result.handoff {
        handoff.begin().await?;
    }

    let sent = async {
        // Codex's and fx's compactions open a turn of their own, closed as any
        // other. pi's opens none, and [`Session::send_msg`] runs it as the turn
        // that send opens, off the session's lock.
        if compact {
            match transport {
                Transport::Rpc(thread) => {
                    crate::harness::codex::compact(thread).await?;
                    handover.sent();
                    return Ok(());
                }
                Transport::Pi(_) => {
                    handover.sent();
                    return Ok(());
                }
                Transport::Fx(session) => {
                    let before = crate::bots::compact::occupancy(session_id).await;
                    crate::harness::fx::compact(session, before).await?;
                    handover.sent();
                    return Ok(());
                }
                _ => {}
            }
        }
        // Codex takes a prompt as a request that opens a turn, so the write is the
        // send rather than a line the child picks up on its own schedule. Its
        // input was built above, images included, where a failure could still be
        // a no-op.
        if let Some((thread, input)) = codex {
            crate::harness::codex::start_turn(thread, input).await?;
            handover.sent();
            return Ok(());
        }
        // pi takes a prompt as a command whose answer says it was accepted, so the
        // write is the send rather than a line the child picks up on its own
        // schedule.
        if let Transport::Pi(client) = transport {
            let runs = crate::harness::pi::send_prompt(client, given, delivery, &prepared.images)
                .await
                .context(Undelivered)?;
            handover.sent();
            delivery_result.runs = runs;
            return Ok(());
        }
        // grok takes a prompt into the running turn through a method of its own;
        // a second `session/prompt` would take over the id the turn settles on.
        if let (Transport::Grok(session), crate::harness::pi::Delivery::Steer) = (transport, delivery) {
            crate::harness::grok::interject(session, given, &prepared.images)
                .await
                .context(Undelivered)?;
            handover.sent();
            return Ok(());
        }
        // OpenCode 2 takes a prompt into the running turn through
        // `_session/steering`. A turn that ended under the caller's check answers
        // "promptRequired", and the prompt opens the next turn instead: written
        // before the last turn's answer was read, it takes over the id that
        // closes the turn, so the two read as one.
        if let (Transport::OpenCode(session), crate::harness::pi::Delivery::Steer) = (transport, delivery) {
            let injected = crate::harness::opencode::steer(session, given, &prepared.images)
                .await
                .context(Undelivered)?;
            if !injected {
                crate::harness::opencode::start_turn(session, session_id, given, &prepared.images, None)
                    .await
                    .context(Undelivered)?;
            }
            handover.sent();
            return Ok(());
        }
        // fx and grok take a prompt as a request that blocks for the turn, so the
        // write is the send and the reader settles the answer.
        if let Some(sent) = transport.open_turn(session_id, given, &prepared.images, None).await {
            sent?;
            handover.sent();
            return Ok(());
        }
        let stdin = transport.lines()?;

        // A bare string is the whole content when nothing is attached — the
        // shape every fixture captures, kept rather than always sending the
        // one-element block array it is sugar for.
        let content = if prepared.images.is_empty() {
            json!(given)
        } else {
            let mut blocks = Vec::new();
            if !given.is_empty() {
                blocks.push(json!({"type": "text", "text": given}));
            }
            for image in &prepared.images {
                blocks.push(json!({
                    "type": "image",
                    "source": {
                        "type": "base64",
                        "media_type": image.mime_type,
                        "data": image.data,
                    },
                }));
            }
            json!(blocks)
        };

        let line = json!({"type":"user","message":{"role":"user","content": content}});
        write_line(stdin, &line).await?;
        handover.sent();
        Ok::<_, anyhow::Error>(())
    }
    .await;
    #[cfg(any(feature = "serve", feature = "desktop"))]
    if let Some(handoff) = &delivery_result.handoff {
        handoff.finish(&sent).await;
    }
    sent?;
    if identified_send {
        if let Err(error) = record_prompt(session_id, agent_event, counter, app).await {
            eprintln!("[cloud delivery] {error:#}");
        }
    }
    // A prompt pi handled itself ran no model call, so without this line the
    // turn closes over the reader's message with nothing between them saying
    // so (#532) — the empty turns a swallowed "continue" ended in. Said here,
    // where the disposition is known, so the direct send, a steered prompt
    // and a queued flush all carry it; the extension's own `notify`, where
    // it sent one, lands beside it in the reader's words.
    if !delivery_result.runs {
        let note = AgentEvent::mint(
            session_id.to_string(),
            harness,
            counter.fetch_add(1, Relaxed),
            None,
            None,
            AgentEventPayload::Notice {
                text: "pi handled this message without running the model. An extension may have answered it.".to_string(),
                model: None,
                routine: None,
            },
        );
        app.emit("agent_event", &note).ok();
        append_session_event(session_id, note).await.ok();
    }
    Ok(delivery_result)
}

async fn record_prompt(session_id: &str, event: AgentEvent, counter: &AtomicU64, app: &Sink) -> Result<()> {
    let harness = event.harness;
    append_session_event(session_id, event.clone()).await?;
    app.emit("agent_event", &event).ok();
    if crate::cloud_agents::take_signed_in(session_id) {
        let payload = AgentEventPayload::AgentSignedIn { harness };
        let event = AgentEvent::mint(session_id.to_string(), harness, counter.fetch_add(1, Relaxed), None, None, payload);
        append_session_event(session_id, event.clone()).await?;
        app.emit("agent_event", &event).ok();
    }
    Ok(())
}

/// The handles a read loop needs once its harness has stopped being relevant.
///
/// Bundled rather than passed loose because [`ingest`] takes eight of them and
/// every harness's reader holds the same set.
pub struct Ingest<'a> {
    pub session_id: &'a str,
    /// Stamped on prompts flushed from the queue, which this mints itself.
    pub harness: Harness,
    /// The session's own tree, for the turn-end snapshot. Differs from the
    /// spawn directory on a worktree creation.
    pub session_cwd: &'a str,
    pub status: &'a Arc<Mutex<StatusTracker>>,
    pub queued: &'a QueuedMessages,
    pub flush_seq: &'a Arc<AtomicU64>,
    pub flush_transport: &'a Transport,
}

/// Everything that happens to a mapped event, from the snapshot on a closing
/// turn to the queued flush at a boundary.
///
/// Lives here rather than in a harness because none of it is one harness's
/// business: which payloads are persisted, when the tree is snapshotted, where
/// a tool result's images are archived, and what counts as a boundary are all
/// properties of Wain's own event model. With a copy per harness they would
/// drift, and the drift would be silent — a second harness whose deltas were
/// persisted looks exactly like one whose logs are simply larger.
pub async fn ingest(ctx: &Ingest<'_>, agent_event: AgentEvent, app: &Sink) {
    ingest_event(ctx, agent_event, app, IngestTracking::Live).await
}

enum IngestTracking {
    Live,
    /// Stop and compaction already checked the epoch and closed the tracker under one lock.
    AlreadyClosed(Option<SessionStatus>),
}

/// Each session's last main-thread reply this turn. Only Claude Code fills
/// `TurnCompleted.final_text`; Codex, fx, grok and pi say their answer in
/// `AssistantText` alone, so a report reading the closing event found nothing.
static LAST_REPLY: std::sync::LazyLock<std::sync::Mutex<HashMap<String, String>>> =
    std::sync::LazyLock::new(Default::default);

/// Sessions something was posted into this turn, a merge card being the one
/// kind: drawn with no reply beside it, so the turn is not a silent one.
static POSTED: std::sync::LazyLock<std::sync::Mutex<std::collections::HashSet<String>>> =
    std::sync::LazyLock::new(Default::default);

/// The emoji each bot reacted with this turn. A reply saying only that emoji
/// says it twice, whatever led the agent to write it, so it is dropped.
static REACTED: std::sync::LazyLock<std::sync::Mutex<HashMap<String, String>>> =
    std::sync::LazyLock::new(Default::default);

/// Bot chats whose turn a silent tool (`react`, `no_reply_needed`) closed,
/// with the ids of those calls not refused: one batch can hold both, and a
/// refused `react` beside a `no_reply_needed` leaves the turn closed. Anything the agent writes after it is filler: a CLI
/// that ignores `claude/endTurn`, or a batch holding an errored result, gives
/// the model one more call, and it narrated the close ("(Turn ended without a
/// reply.)"). Closed on the call itself, not on Wain's answer to it: the CLI
/// runs the tool while the response is still streaming, and a stray token the
/// model wrote after the call ("ↀ") could reach the pipe before the call did.
static CLOSED: std::sync::LazyLock<std::sync::Mutex<HashMap<String, std::collections::HashSet<String>>>> =
    std::sync::LazyLock::new(Default::default);

/// Drops what `session_id`'s turn noted for its close, for a turn that closes
/// without a `TurnCompleted` reaching `ingest_event`: kept, it would count
/// against the next turn.
fn forget_turn(session_id: &str) {
    crate::notify::forget_turn(session_id);
    LAST_REPLY.lock().unwrap().remove(session_id);
    POSTED.lock().unwrap().remove(session_id);
    REACTED.lock().unwrap().remove(session_id);
    CLOSED.lock().unwrap().remove(session_id);
}

/// Records a reaction landing in `session_id`, for [`REACTED`].
fn note_reaction(session_id: &str, payload: &AgentEventPayload) {
    if let AgentEventPayload::Reaction { emoji, by_user: false, .. } = payload {
        REACTED.lock().unwrap().insert(session_id.to_string(), emoji.clone());
    }
}

/// Whether a main-thread event in `session_id` must be dropped: text after a
/// silent tool closed the turn, its stream included so no preview flashes, or
/// a reply only repeating this turn's reaction. A turn's close forgets both,
/// and takes what they dropped out of its `final_text` so the turn still counts
/// as silent.
fn drops_echo(session_id: &str, payload: &mut AgentEventPayload) -> bool {
    use crate::{bots::react::echoes, harness::claude_code::no_reply};
    note_reaction(session_id, payload);
    // A new turn opens on its own `init`, so a mark a dead child left behind
    // — replaced before its cleanup ran `forget_turn` — never reaches it.
    if matches!(payload, AgentEventPayload::TurnStarted(_)) {
        CLOSED.lock().unwrap().remove(session_id);
    }
    let closed = CLOSED.lock().unwrap().contains_key(session_id);
    let mut reacted = REACTED.lock().unwrap();
    match payload {
        AgentEventPayload::ToolCallStarted { call_id, name, .. } if no_reply::is_silent(name) => {
            CLOSED.lock().unwrap().entry(session_id.to_string()).or_default().insert(call_id.clone());
            false
        }
        // A refused `react` carries no `endTurn`, and the bot must answer it.
        AgentEventPayload::ToolCallCompleted { call_id, result } if result.is_error => {
            let mut closed = CLOSED.lock().unwrap();
            if let Some(calls) = closed.get_mut(session_id) {
                calls.remove(call_id.as_str());
                if calls.is_empty() {
                    closed.remove(session_id);
                }
            }
            false
        }
        AgentEventPayload::Delta(_) => closed,
        AgentEventPayload::AssistantText { text, .. } => {
            closed || reacted.get(session_id).is_some_and(|e| echoes(text, e))
        }
        AgentEventPayload::TurnCompleted { final_text, .. } => {
            let emoji = reacted.remove(session_id);
            let echoed = matches!((&emoji, final_text.as_deref()), (Some(e), Some(t)) if echoes(t, e));
            if CLOSED.lock().unwrap().remove(session_id).is_some() || echoed {
                *final_text = None;
            }
            false
        }
        _ => false,
    }
}

/// Sends `text` to the session that started `session_id`, where it is a bot's.
fn report(session_id: &str, text: String, app: &Sink) {
    let report = crate::orchestration::report_to_parent(session_id.to_string(), text, app.clone());
    tokio::spawn(async move {
        if let Err(e) = report.await {
            eprintln!("[bot report err] {e:#}");
        }
    });
}

/// Logs what a bot's turn learned and asks for a review where one is owed
/// (#973). Logged here rather than through `post_event`, whose slot lock a
/// send can hold while it waits on this read loop.
async fn after_bot_turn(ctx: &Ingest<'_>, turn: crate::bots::learn::Turn, app: &Sink) {
    if let Some(payload) = turn.learned() {
        let seq = ctx.flush_seq.fetch_add(1, Relaxed);
        let event = AgentEvent::mint(ctx.session_id.to_string(), ctx.harness, seq, None, None, payload);
        app.emit("agent_event", &event).ok();
        if let Err(err) = append_session_event(ctx.session_id, event).await {
            eprintln!("[learned write err] {err}");
        }
    }
    if let Some(prompt) = turn.review(ctx.session_id) {
        // Spawned: the send lands in this same session, whose read loop this is.
        let review = crate::orchestration::send_review(ctx.session_id.to_string(), prompt, app.clone());
        tokio::spawn(async move {
            if let Err(e) = review.await {
                eprintln!("[bot review err] {e:#}");
            }
        });
    }
}

/// Classifies a main-thread turn's end (#224): who started it, where it ran,
/// what it said. Raises the alert where one is due and answers whether the
/// reader is owed a look, which keeps the row's unread mark. A merge card the
/// turn posted with no words beside it alerted as itself, so it marks alone.
async fn turn_needs_reader(
    ctx: &Ingest<'_>,
    payload: &AgentEventPayload,
    said: Option<&str>,
    reviewing: bool,
    posted: bool,
    app: &Sink,
) -> bool {
    use crate::notify::{AlertKind, Starter, TurnEnd};
    let AgentEventPayload::TurnCompleted { status, stop_reason, .. } = payload else { return true };
    let starter = crate::notify::take_starter(ctx.session_id);
    let for_user = crate::notify::take_for_user_now(ctx.session_id);
    let item = crate::store::get_session_index_item(ctx.session_id).await.ok().flatten();
    let bot_chat = match &item {
        Some(i) => crate::bots::chat_bot(i).await.is_some(),
        None => false,
    };
    let bot_above = !bot_chat
        && match &item {
            Some(i) => crate::bots::in_bot_tree(i).await,
            None => false,
        };
    let stopped = stop_reason.as_deref().is_some_and(|r| r.starts_with("aborted"));
    let end = TurnEnd {
        starter,
        bot_chat,
        bot_above,
        // A review's words are hidden like its prompt.
        replied: said.is_some() && !reviewing,
        for_user,
        failed: *status == TurnStatus::Error && !stopped,
        stopped,
    };
    let mode = crate::notify::own_mode(ctx.session_id).await;
    let needs = crate::notify::with_everything(crate::notify::turn_end(&end), mode, &end);
    if end.failed && bot_above {
        crate::notify::watch_failure(ctx.session_id, app);
    } else {
        crate::notify::forget_failure(ctx.session_id);
    }
    let Some(kind) = needs else {
        crate::analytics::quiet(match (stopped, starter) {
            (true, _) => "stopped",
            (_, Starter::User) => "silent",
            (_, Starter::Session) => "session",
            (_, Starter::Bot) => "bot",
            (_, Starter::Wain) => "wain",
            (_, Starter::Background) => "background",
        });
        return posted && bot_chat;
    };
    let label = match kind {
        AlertKind::Failures => "Turn failed",
        _ => "Done",
    };
    let body = said.filter(|_| !reviewing).and_then(crate::push::body_of);
    crate::notify::raise(ctx.session_id, kind, label, body, crate::push::alert_json(payload, said), app);
    true
}

/// What a child's closing turn says to the bot: its last words, or what became
/// of a turn that ended without any, so the bot is never left waiting on one.
fn report_text(status: TurnStatus, stop_reason: Option<&str>, final_text: Option<&str>) -> String {
    match final_text.map(str::trim).filter(|t| !t.is_empty()) {
        Some(text) => text.to_string(),
        None if status == TurnStatus::Error => {
            format!("(the turn failed: {})", stop_reason.unwrap_or("no reason given"))
        }
        None => "(the turn ended without a message)".to_string(),
    }
}

async fn ingest_event(ctx: &Ingest<'_>, mut agent_event: AgentEvent, app: &Sink, tracking: IngestTracking) {
    crate::idle::touch(crate::idle::Kind::Agent);
    // Never logged or drawn: the `block_stop` behind it retires its preview.
    if agent_event.subagent.is_none() && drops_echo(ctx.session_id, &mut agent_event.payload) {
        return;
    }
    // Why Wain compacted (#515): the send that started this compaction was
    // Wain's own, and only this layer still knows it by the time the harness
    // reports the boundary. A manual `/compact` carries no mark and keeps
    // `reason: None`.
    if agent_event.subagent.is_none() {
        if let AgentEventPayload::ContextCompacted { reason, .. } = &mut agent_event.payload {
            if reason.is_none() {
                *reason = crate::bots::compact::take_reason(ctx.session_id);
            }
        }
    }

    // Filled here rather than in the mapper because only the session layer
    // knows the cwd. Freezing the tree id onto the closing event is what
    // stops an idle session's diff from absorbing everything that later
    // touches the same checkout. ~20ms once per turn; a background
    // subagent's writes land after this, but its report-back turn closes
    // with its own, fresher snapshot.
    if let AgentEventPayload::TurnCompleted { ref mut head, .. } = agent_event.payload {
        *head = crate::git::snapshot_tree(ctx.session_cwd).await;
    }

    // Here for the same reason: only the session layer knows which session's
    // directory the bytes belong in. Before the emit below, so the live
    // transcript and the replayed one load the same file.
    if let AgentEventPayload::ToolCallCompleted { ref mut result, .. } = agent_event.payload {
        crate::attachments::archive_result_images(ctx.session_id, &mut result.images).await;
    }
    // Before the emit and the log alike: a value saved here that a command
    // printed reaches neither.
    crate::secrets::mask(&mut agent_event);

    // Read before the event is moved into the log below. These three are
    // the turn's boundaries in the sense that matters here: each is a point
    // where handing the CLI a held prompt costs nothing. A tool starting or
    // finishing means the next tool result — where the CLI injects a
    // buffered prompt — is still ahead, and a turn ending means there is no
    // result left to absorb one, so the prompt opens the next turn instead.
    //
    // A subagent's call counts here and deliberately does not in
    // `note_tool_call` below, because the two ask different questions.
    // That one asks whether a main-thread result is close enough ahead to
    // write straight through; this asks only whether handing over now is
    // safe, and it is at any point inside a turn — a prompt written early
    // waits in the CLI's own buffer for the same main-thread result it
    // would have waited here for.
    let at_boundary = match agent_event.payload {
        AgentEventPayload::TurnCompleted { .. } => true,
        // A tool boundary is a place to hand over only where the child has a
        // buffer to absorb the prompt into; fx's next prompt is its next turn.
        AgentEventPayload::ToolCallStarted { .. } | AgentEventPayload::ToolCallCompleted { .. } => {
            !ctx.flush_transport.one_prompt_per_turn()
        }
        _ => false,
    };

    if let Err(err) = app.emit("agent_event", &agent_event) {
        eprintln!("[emit err] {err}");
    }

    // A bot's child reports every turn it closes. Spawned: the send lands in
    // the parent's session, which must not hold this one's read loop up.
    // Whether the turn ended with nothing for the reader (#224): its end then
    // leaves no unread mark and moves no row.
    let mut quiet_turn = false;
    let mut bot_turn = None;
    let mut ask_name: Option<String> = None;
    if agent_event.subagent.is_none() {
        crate::task_pr::note_tool(ctx.session_id, &agent_event.payload);
        match &agent_event.payload {
            AgentEventPayload::AssistantText { text, .. } if crate::events::has_text(text) => {
                LAST_REPLY.lock().unwrap().insert(ctx.session_id.to_string(), text.clone());
            }
            AgentEventPayload::TurnCompleted { status, stop_reason, final_text, .. } => {
                crate::task_pr::learn(ctx.session_id, app);
                let last = LAST_REPLY.lock().unwrap().remove(ctx.session_id);
                let said = final_text.as_deref().filter(|t| crate::events::has_text(t)).or(last.as_deref());
                let posted = POSTED.lock().unwrap().remove(ctx.session_id);
                let notes = crate::bots::learn::take_notes(ctx.session_id);
                // A run waiting on its bot's answer has already said what it
                // needs in its question, so this turn's end reports nothing.
                let waiting =
                    crate::routines::turn_ended(ctx.session_id, said, *status == TurnStatus::Success, app).await;
                // A routine's run that found nothing new ends silent, and the
                // bot is not woken to read that (#972).
                let quiet_run = crate::routines::found_nothing(said)
                    && *status == TurnStatus::Success
                    && crate::routines::is_run(ctx.session_id).await;
                if *status == TurnStatus::Error {
                    crate::notify::note_failure(ctx.session_id);
                }
                if !quiet_run && !waiting {
                    report(ctx.session_id, report_text(*status, stop_reason.as_deref(), said), app);
                }
                quiet_turn = !turn_needs_reader(ctx, &agent_event.payload, said, notes.reviewing(), posted, app).await;
                let asks = crate::bots::talk::take_asks(ctx.session_id);
                if !asks.is_empty() {
                    let text = report_text(*status, stop_reason.as_deref(), said);
                    let pass = crate::bots::talk::pass_back(ctx.session_id.to_string(), asks, text, app.clone());
                    tokio::spawn(async move {
                        if let Err(e) = pass.await {
                            eprintln!("[bot answer err] {e:#}");
                        }
                    });
                }
                ask_name = crate::bots::take_name_ask(ctx.session_id).filter(|_| *status == TurnStatus::Success);
                // Awaited, not spawned: the queued flush below would start the
                // next turn, which could overwrite this one's notes unsaved.
                bot_turn = crate::bots::commit_turn(ctx.session_cwd, notes, app).await;
            }
            AgentEventPayload::PermissionRequested { .. } => {
                let push = crate::push::alert_json(&agent_event.payload, None);
                crate::notify::raise(ctx.session_id, crate::notify::AlertKind::Asks, "Needs permission", None, push, app);
            }
            AgentEventPayload::QuestionsAsked { questions, .. } => {
                let push = crate::push::alert_json(&agent_event.payload, None);
                let body = questions.first().map(|q| q.question.clone());
                crate::notify::raise(ctx.session_id, crate::notify::AlertKind::Asks, "Has a question", body, push, app);
            }
            _ => {}
        }
    }

    // The CLI moved the session to another model for good. Recorded, or the
    // next send restates the model it left and the CLI goes back to it.
    if let AgentEventPayload::Notice { model: Some(model), .. } = &agent_event.payload {
        match crate::store::set_session_model(ctx.session_id, model.clone()).await {
            Ok(Some(item)) => {
                app.emit(crate::orchestration::SESSION_CHANGED, &item).ok();
            }
            Ok(None) => {}
            Err(e) => eprintln!("[model fallback write err] {e:#}"),
        }
    }

    // One lock for both. The tool count is fed here rather than from inside
    // `on_event` because the subagent test needs the envelope: a subagent's
    // tool call runs on its own thread, and its result is not a point where
    // the CLI injects a queued prompt.
    //
    // fx reserves its next turn here, atomically with the completion, and the
    // queue is inspected **under the status lock** — the crux. fx has a single
    // prompt id and no injection point, so a turn ending with a prompt queued
    // must hand straight to it, and between this completion and the flush below
    // sit two awaits (publish, append). A send racing that gap would read no
    // turn in flight and start a second fx prompt over the one id.
    //
    // A send decides queue-vs-deliver in `queue_if_in_flight`, which takes
    // this same status lock across its `turn_in_flight` read *and* its enqueue.
    // So this section and that one cannot interleave: whichever holds the lock
    // runs whole. Either the send queues first and this sees the message and
    // reserves, or this completes first and the send reads the completed turn
    // and delivers directly instead of queueing. Inspecting the queue outside
    // this lock is what reopened the race — a send could enqueue in the gap
    // between the inspection and this taking the lock.
    //
    // Order is status→queued, matching every other holder of both, so no
    // deadlock: nothing holds `queued` while awaiting `status`.
    let handoff = if matches!(agent_event.payload, AgentEventPayload::TurnCompleted { .. }) {
        ctx.flush_transport.hold_handoff().await
    } else {
        None
    };
    let (next_status, reserved, limit_reset, moves) = if let IngestTracking::AlreadyClosed(next) = tracking {
        (next, false, None, None)
    } else {
        let mut tracker = ctx.status.lock().await;
        let before = tracker.status();
        if agent_event.subagent.is_none() {
            tracker.note_tool_call(&agent_event.payload);
        }
        tracker.on_event(&agent_event.payload);
        if quiet_turn && !UNREAD_BEFORE.lock().unwrap_or_else(|e| e.into_inner()).contains(ctx.session_id) {
            tracker.mark_read(true);
        }
        let limit_reset = matches!(agent_event.payload, AgentEventPayload::TurnCompleted { .. })
            .then(|| tracker.take_limit_reset())
            .flatten();
        #[cfg(any(feature = "serve", feature = "desktop"))]
        let held_by_pause = crate::cloud_pause::holds_queue();
        #[cfg(not(any(feature = "serve", feature = "desktop")))]
        let held_by_pause = false;
        let reserve = !held_by_pause && ctx.flush_transport.one_prompt_per_turn()
            && matches!(agent_event.payload, AgentEventPayload::TurnCompleted { .. })
            && !ctx.queued.lock().await.is_empty();
        if reserve {
            tracker.on_send();
        }
        let after = tracker.status();
        ((after != before).then_some(after), reserve, limit_reset, quiet_turn.then_some(false))
    };
    let main_thread = agent_event.subagent.is_none();
    let completion = main_thread.then(|| crate::store::completed_turn(&agent_event.payload)).flatten();
    let boundary = completion.is_some()
        || (main_thread && matches!(agent_event.payload, AgentEventPayload::TurnStarted(_)));
    let finished = if boundary {
        // Recovery reads the log's last boundary when a status write did not land.
        match append_session_event(ctx.session_id, agent_event.clone()).await {
            Ok(()) => completion,
            Err(err) => {
                eprintln!("[write err] {err}");
                completion.map(|_| false)
            }
        }
    } else {
        None
    };
    if let Some(next) = next_status {
        publish_status_moving(ctx.session_id, next, moves, finished, app).await;
    } else if !reserved {
        if let Some(finished) = finished {
            match crate::store::set_session_finished(ctx.session_id, finished).await {
                Ok(Some(item)) => { app.emit(crate::orchestration::SESSION_CHANGED, &item).ok(); }
                Ok(None) => {}
                Err(err) => eprintln!("[finish write err] {err}"),
            }
        }
    }
    if let Some(at) = limit_reset {
        crate::auto_continue::schedule(ctx.session_id, &at, app).await;
    }

    // Live-view only, never retained. Deltas are superseded by the
    // committed event; a usage update is a running counter whose final
    // value lands on `turn_completed` — and `thinking_tokens` alone fires
    // dozens of times per turn, which would be most of a session's log.
    //
    // A permission request is here for a different reason: it is a question,
    // and it can only be answered by the child that asked. That child does
    // not survive a restart, so a persisted request would come back as a
    // card whose buttons cannot work. Dropping it is what makes the stale
    // card impossible rather than merely unlikely. Nothing is lost — the
    // tool call it belongs to is persisted and shows the outcome either way,
    // and a live card survives re-selection because the frontend keeps a
    // loaded session in memory rather than re-reading it.
    //
    // Questions are dropped on the same reasoning, and the "nothing is lost"
    // half holds harder there: the `AskUserQuestion` result the harness
    // writes carries both the questions and the answers, so the transcript
    // keeps the whole exchange without this line.
    if matches!(
        agent_event.payload,
        AgentEventPayload::Delta(_)
            | AgentEventPayload::UsageUpdate(_)
            // Transient by the same rule: it says a request is in flight,
            // and no request survives the process that made it. Persisting
            // it would also be most of a busy session's log — it fires once
            // per turn *and* once per tool result, 89 times in one capture.
            | AgentEventPayload::ModelRequestStarted
            // A prompt to re-read git and GitHub, true only of the moment.
            | AgentEventPayload::RepoChanged { .. }
            | AgentEventPayload::PermissionRequested { .. }
            | AgentEventPayload::QuestionsAsked { .. }
            // The decision retiring a withdrawn card. Dropped for the same
            // reason as the request it retires, and to keep one rule: the
            // decision `Session::respond_permission` mints is emitted and
            // never written, so persisting this one would make "was it
            // answered" true of cancels and false of real answers.
            | AgentEventPayload::PermissionDecided { .. }
    ) {
        return;
    }

    // The data: URL a failed archive leaves behind must not reach the
    // log: it is the whole image as base64, in a log read whole
    // on every open — the exact cost archiving exists to avoid. Stripped
    // here rather than in the archiver because the emit above must keep it:
    // the live transcript draws the picture either way, and only a reload
    // pays for the failure by showing the row without it.
    if let AgentEventPayload::ToolCallCompleted { ref mut result, .. } = agent_event.payload {
        for image in &mut result.images {
            image.url = None;
        }
    }

    if !boundary {
        if let Err(err) = append_session_event(ctx.session_id, agent_event).await {
            eprintln!("[write err] {err}");
        }
    }

    // A new bot's greeting, then Wain's question for the user's name as a
    // message of its own (#1076), ahead of anything the turn learned.
    if let Some(text) = ask_name {
        let payload = AgentEventPayload::AssistantText { block: None, text };
        let seq = ctx.flush_seq.fetch_add(1, Relaxed);
        let event = AgentEvent::mint(ctx.session_id.to_string(), ctx.harness, seq, None, None, payload);
        app.emit("agent_event", &event).ok();
        if let Err(err) = append_session_event(ctx.session_id, event).await {
            eprintln!("[name ask write err] {err}");
        }
    }

    // After the turn's close in the log, so its "Learned" rows draw under the
    // turn that made them, and ahead of any queued prompt.
    if let Some(turn) = bot_turn {
        after_bot_turn(ctx, turn, app).await;
    }

    // After the boundary event is logged, so the prompt that follows it
    // lands behind it in the file as well as by `seq`. Cheap when the queue
    // is empty, which is nearly always.
    if !at_boundary {
        return;
    }

    // A one-prompt-per-turn transport hands over only a turn reserved above.
    // With nothing reserved there is nothing to hand over, and a flush run
    // anyway would release a turn a direct send may already have started —
    // publishing `Completed` over a running prompt.
    if ctx.flush_transport.one_prompt_per_turn() && !reserved {
        return;
    }

    // On a request/response transport the flush must not run on the read loop.
    //
    // Delivering a prompt there means `turn/start`, which waits for a response
    // that only the read loop can deliver — so awaiting it here is the reader
    // waiting on itself, and the session stops dead. Reachable, not theoretical:
    // type while Codex is working and the next tool boundary hangs the session.
    //
    // Spawned rather than made fire-and-forget so the send still reports its own
    // failure. Ordering is unaffected — the queue was drained under one lock, and
    // `flush_queued` already logs rather than propagates.
    // fx applies deferred settings here too. Both ACP writers can wait for a
    // pipe the child will read only after we drain its stdout.
    if matches!(ctx.flush_transport, Transport::Rpc(_) | Transport::Fx(_) | Transport::OpenCode(_)) {
        let session_id = ctx.session_id.to_string();
        let harness = ctx.harness;
        let queued = ctx.queued.clone();
        let seq = ctx.flush_seq.clone();
        let transport = ctx.flush_transport.clone();
        let status = ctx.status.clone();
        let app = app.clone();

        tokio::spawn(async move {
            let _handoff = handoff;
            flush_queued(
                &session_id, harness, &queued, &seq, &transport, &status, None, finished, &app,
            )
            .await;
        });
        return;
    }

    flush_queued(
        ctx.session_id,
        ctx.harness,
        ctx.queued,
        ctx.flush_seq,
        ctx.flush_transport,
        ctx.status,
        None,
        finished,
        app,
    )
    .await;
}

/// Puts a running child on the composer's settings, where its harness takes
/// them without a respawn. Shared by the idle send, a prompt arriving for a
/// turn that ends under it, and a mid-turn send on a harness verified to take
/// live controls while a model call is open.
#[allow(clippy::too_many_arguments)]
async fn apply_live_controls(
    s: &mut Session,
    session_id: &str,
    model: &ModelId,
    model_spec: Option<&Model>,
    effort: Option<Effort>,
    permission_mode: ApprovalPolicy,
    fast: bool,
    app: &Sink,
) -> Result<()> {
    // The other side of `send_msg`'s respawn rule, read off the same table so
    // the two cannot disagree: a pick neither respawns for nor applies would
    // be recorded in the index and never reach the child.
    let caps = s.harness.caps();
    // fx carries the old model's level across a switch and lists it among the
    // new one's, so the ladder it teaches leaves that level out until fx is
    // seen taking it. Re-sent, fx either takes it, which teaches the ladder, or
    // refuses it, which is reported. Left alone, the next send judged the
    // level unsupported and dropped it from the index (#1492).
    let reapply_effort = matches!(s.stdin, Transport::Fx(_)) && s.model != *model && model_spec.is_some();

    if caps.applies_model_in_place && s.model != *model {
        // Claude Code names a default, so the spec is there by
        // construction. fx does not — a pick falling to "let fx
        // decide" has nothing to switch to, and the session stays on
        // whatever it is running, which is what the unset pick means.
        match model_spec {
            Some(spec) => {
                if let Err(err) = s.set_model(spec, app).await {
                    // The send still fails — the reader asked for a
                    // model they are not getting, and their prompt is
                    // better kept in the composer than run on another
                    // one. What must not survive it is `send_msg`'s
                    // optimistic index touch: fx moves the provider ahead of
                    // a cross-provider model, so a refusal can leave the child
                    // on a model neither side picked. `set_model` has already
                    // adopted what fx answered, and every field written back
                    // is the session's own, since this returns before the
                    // effort, stance and fast arms run.
                    record_picks(
                        session_id,
                        s.model.clone(),
                        s.effort,
                        s.permission_mode,
                        s.fast,
                        app,
                    )
                    .await?;
                    return Err(err);
                }
            }
            None if model.is_unset() => {}
            None => bail!("no model to switch the session to"),
        }
    }
    if caps.applies_effort_in_place && (s.effort != effort || (reapply_effort && effort.is_some())) {
        // A declined effort must not take the prompt down with it. fx
        // refuses one on a model that does no reasoning, and losing the
        // message over a level is a far worse answer than running the
        // turn on fx's own default and saying so — which is the whole
        // of DRA-221: the refusal used to reach the reader as a raw
        // `-32602` where it reached them at all, with the index and the
        // picker both left naming a level the session was not on.
        if let Err(err) = s.set_effort(effort, app).await {
            report_session_error(
                session_id,
                s.harness,
                &format!("{err:#}"),
                &s.seq,
                app,
            )
            .await;
            // Written back over the optimistic touch above, so the row
            // and `wain ls` name the effort that is running rather than
            // the one that was asked for. Every other field is still
            // the pick: fast mode is applied below this block, so
            // recording the child's current value here would drop it.
            record_picks(
                session_id,
                model.clone(),
                s.effort,
                permission_mode,
                fast,
                app,
            )
            .await?;
        }
    }
    // A stance the child cannot take is left for the respawn at the next idle
    // send, which `settings_changed` sees only while `s.permission_mode` still
    // names the old one.
    if s.permission_mode != permission_mode && stance_in_place(s.harness, s.launch_stance, permission_mode) {
        s.set_permission_mode(permission_mode).await?;
    }
    if caps.fast_mode == FastMode::InPlace && s.fast != fast {
        if let Err(err) = s.set_fast(fast).await {
            // fx turns fast mode down on a model with no fast lane, and that is
            // effort's case: run the turn at ordinary speed and say so, rather
            // than lose the prompt over it.
            if s.harness != Harness::Fx {
                return Err(err);
            }
            report_session_error(session_id, s.harness, &format!("{err:#}"), &s.seq, app).await;
            record_picks(session_id, s.model.clone(), s.effort, s.permission_mode, s.fast, app).await?;
        }
    }
    Ok(())
}

static FLUSHING: std::sync::LazyLock<std::sync::Mutex<HashMap<String, Arc<Mutex<()>>>>> =
    std::sync::LazyLock::new(Default::default);

/// A session's flush lock, out of [`FLUSHING`] and back out of it on drop
/// once nobody else waits on it, so the map holds only flushes in progress.
/// Keyed on the id rather than kept on the queue, since six harnesses build
/// their queue and none of them a lock beside it.
struct FlushLock {
    id: String,
    lock: Arc<Mutex<()>>,
}

impl FlushLock {
    fn of(session_id: &str) -> Self {
        let mut map = FLUSHING.lock().unwrap_or_else(|e| e.into_inner());
        let lock = map.entry(session_id.to_string()).or_default().clone();
        FlushLock { id: session_id.to_string(), lock }
    }
}

impl Drop for FlushLock {
    fn drop(&mut self) {
        let mut map = FLUSHING.lock().unwrap_or_else(|e| e.into_inner());
        // The map's and ours: no other flush holds or waits on it.
        if Arc::strong_count(&self.lock) == 2 {
            map.remove(&self.id);
        }
    }
}

/// A session held idle for a settle's flag write, by [`SessionManager::lock_idle`].
/// Fields drop in order, the flush guard ahead of the `FlushLock` that counts
/// its holders.
pub struct Idle {
    _flush: tokio::sync::OwnedMutexGuard<()>,
    _flushing: FlushLock,
    _slot: tokio::sync::OwnedMutexGuard<Option<Session>>,
}

/// Records a send's picks on the index and tells every client where they
/// changed: a phone's selector shows the index's model, and without this a
/// pick sent from it fell back to the model the session had left.
async fn record_picks(
    session_id: &str,
    model: ModelId,
    effort: Option<Effort>,
    permission_mode: ApprovalPolicy,
    fast: bool,
    app: &Sink,
) -> Result<()> {
    let (item, cut) = touch_session_index_item(session_id, model, effort, permission_mode, fast).await?;
    if let Some(item) = item {
        app.emit(crate::orchestration::SESSION_CHANGED, &item).ok();
    }
    // A send beating a restart's resume still tells the agent its turn was
    // cut, ahead of the send's own words and never logged (#165).
    if let (Some(cut), Some(item)) = (cut, get_session_index_item(session_id).await?) {
        crate::bots::lead_in(session_id, crate::restart::note(&item, &cut).await);
    }
    Ok(())
}

/// Applies an fx session's deferred settings. A refusal is drawn in the
/// transcript rather than failing the flush: the queued prompts are already on
/// screen, and running them on the old setting and saying so beats dropping
/// them. What landed is recorded on the `FxSession` for the next send to
/// catch the `Session` up on, since this runs where the `Session` is not.
async fn apply_deferred(
    fx: &crate::harness::fx::FxSession,
    controls: DeferredControls,
    session_id: &str,
    harness: Harness,
    seq: &Arc<AtomicU64>,
    app: &Sink,
) {
    use crate::harness::fx;

    let mut landed = crate::harness::fx::AppliedControls::default();

    // Model first: a ladder is per model, so a level sent ahead of it would be
    // asked of the model being left.
    if let Some(model) = &controls.model {
        match fx::set_model(fx, model, app).await {
            Ok(()) => landed.model = Some(model.id.clone()),
            Err(err) => {
                // A cross-provider switch can land on neither model, so what
                // fx says it is on is the record, not what was asked.
                landed.model = fx::landed_model(fx);
                report_session_error(session_id, harness, &format!("{err:#}"), seq, app).await;
            }
        }
    }
    if let Some(effort) = controls.effort {
        match fx::set_effort(fx, effort).await {
            Ok(config) => {
                fx::note_effort(fx, &config, effort, app);
                landed.effort = Some(effort);
            }
            Err(err) => {
                report_session_error(session_id, harness, &format!("{err:#}"), seq, app).await;
            }
        }
    }
    match fx::set_mode(fx, controls.mode).await {
        Ok(()) => landed.mode = Some(controls.mode),
        Err(err) => report_session_error(session_id, harness, &format!("{err:#}"), seq, app).await,
    }
    // After the model, which can turn fast mode off or take the option away.
    if let Err(err) = fx::set_fast(fx, controls.fast).await {
        report_session_error(session_id, harness, &format!("{err:#}"), seq, app).await;
    }
    landed.fast = Some(fx.current_fast());

    fx.record_applied(landed);
}

/// Hands every held prompt to the child, oldest first.
///
/// Called from the stdout loop on a tool call starting or finishing, or on the
/// turn ending. Those are the points where writing costs nothing: the CLI
/// buffers a mid-turn prompt and injects it at its *next* tool result, so a
/// prompt written while a tool runs lands on that tool's result rather than
/// waiting for the one after — and a turn that never calls a tool would not
/// have absorbed it at all, so flushing at the end just starts the new turn the
/// CLI would have started anyway.
///
/// Verified against the CLI: nothing is written back to say a prompt was
/// absorbed, so the boundary is the app's only handle on when to let go of one.
///
/// Failures are logged, not propagated — the stdout loop must survive anything,
/// and a prompt that cannot be written is one the user can retype.
///
/// `baseline` goes on the first prompt, and only a batch that opens a fresh
/// turn has one: a send behind a restored queue (#165). At a boundary it is
/// `None`, for [`deliver_batch`]'s reason.
pub async fn flush_queued(
    session_id: &str,
    harness: Harness,
    queued: &QueuedMessages,
    seq: &Arc<AtomicU64>,
    transport: &Transport,
    status: &Arc<Mutex<StatusTracker>>,
    baseline: Option<String>,
    previous_finished: Option<bool>,
    app: &Sink,
) {
    let admission = crate::cloud_retirement::admit().await;
    #[cfg(any(feature = "serve", feature = "desktop"))]
    let pause = admission.as_ref().ok().and_then(|_| crate::cloud_pause::queue_guard());
    let allowed = admission.is_ok();
    #[cfg(any(feature = "serve", feature = "desktop"))]
    let allowed = allowed && pause.is_some();
    if !allowed {
        if transport.one_prompt_per_turn() {
            if let Some(next) = status.lock().await.release_reserved_turn() {
                publish_status_moving(session_id, next, None, previous_finished, app).await;
            }
        }
        return;
    }
    flush_queued_admitted(session_id, harness, queued, seq, transport, status, baseline, previous_finished, app).await;
}

/// Splits a drained batch at its first pi `/compact` (#532): what is
/// delivered, and what stays queued behind the compaction.
///
/// Nothing in the batch may run beside the compaction — its synthetic
/// close would end a live prompt's turn, and pi's compact would abort or
/// be refused inside a running turn. So the compact runs only when it
/// leads the batch: a prefix before it goes out alone and flushes it at
/// that turn's close, a suffix after it waits for the compaction's close,
/// and with a turn still running the compact travels with its suffix to
/// the turn's end.
fn split_at_pi_compact(
    batch: Vec<QueuedMessage>,
    transport: &Transport,
    include_compact: bool,
) -> (Vec<QueuedMessage>, Vec<QueuedMessage>) {
    if !matches!(transport, Transport::Pi(_)) {
        return (batch, Vec::new());
    }
    let Some(at) = batch
        .iter()
        .position(|m| crate::bots::compact::is_compact(&m.text, &m.attachment_paths))
    else {
        return (batch, Vec::new());
    };
    // Only a leading compact runs: a prefix prompt goes out alone and its
    // own turn's close flushes the compact next. Delivered together, the
    // prefix's run would start beside the compaction.
    let cut = if include_compact && at == 0 { 1 } else { at };
    let mut batch = batch;
    let held_back = batch.split_off(cut);
    (batch, held_back)
}

async fn flush_queued_admitted(
    session_id: &str,
    harness: Harness,
    queued: &QueuedMessages,
    seq: &Arc<AtomicU64>,
    transport: &Transport,
    status: &Arc<Mutex<StatusTracker>>,
    baseline: Option<String>,
    previous_finished: Option<bool>,
    app: &Sink,
) {
    // A server on its way out hands nothing to a child it is about to stop:
    // the queue stays on disk and goes after the restart's resume (#165).
    if exiting() {
        return;
    }

    // fx drains one prompt per turn and reserves the next in `ingest`, so its
    // release is a two-lock affair the batch model has no answer to. Its own
    // path.
    if transport.one_prompt_per_turn() {
        flush_one_per_turn(session_id, harness, queued, seq, transport, status, baseline, previous_finished, app).await;
        return;
    }

    // Every other transport takes the whole batch at a boundary. Drained under
    // one lock so a cancel arriving mid-flush either takes a message back before
    // any of this or finds nothing — never races a half-written batch.
    //
    // Taken and delivered under the session's flush lock: a tool starting
    // flushes from the read loop while a send seeing that tool flushes too,
    // and two batches written at once interleave (P1, P3, P2). Held through
    // the status publish too: at a turn's end the turn reads closed until
    // then, and a settle judging it idle in that gap killed the turn this
    // opens.
    //
    // Nothing queued returns before the lock. A direct send holds it while
    // pi answers its prompt through the very reader that flushes here, so
    // waiting would deadlock the two; and nothing can be queued meanwhile,
    // every enqueue taking the session lock that send holds.
    if queued.lock().await.is_empty() {
        return;
    }
    let flushing = FlushLock::of(session_id);
    let _in_order = flushing.lock.lock().await;
    // A queued pi `/compact` waits for the turn's end, not the next tool
    // boundary (#532): this flush runs at tool boundaries too, and a
    // compaction started there would close a turn pi is still running.
    // Read before the queue lock, keeping the status → queue order.
    let turn_running = matches!(transport, Transport::Pi(_))
        && status.lock().await.turn_in_flight();
    let mut held = queued.lock().await;
    if held.is_empty() {
        return;
    }
    let batch = std::mem::take(&mut *held);
    let (batch, held_back) = split_at_pi_compact(batch, transport, !turn_running);
    if !held_back.is_empty() {
        // Back ahead of anything queued meanwhile, in the order drained.
        let mut restored = held_back;
        restored.extend(held.drain(..));
        *held = restored;
        save_queue(session_id, &held);
    } else {
        save_queue(session_id, &[]);
    }
    #[cfg(any(feature = "serve", feature = "desktop"))]
    let _draining = crate::cloud_pause::draining(session_id, &batch);
    drop(held);

    let mut delivered = 0;
    let pending_compact = deliver_batch(
        batch, session_id, harness, seq, transport, baseline, app, &mut delivered,
    )
    .await;
    // After delivery, so the pending row goes as its bubble lands.
    publish_queue(session_id, queued, app).await;

    // A delivered batch at `turn_completed` opens a turn the CLI has not
    // announced yet, so without this the composer reads idle for the second or
    // so until `init` arrives — offering to send into a session that is already
    // working. Redundant at a tool boundary, where the session is in-progress
    // and `on_send` reports no change.
    //
    // Only where something actually reached the child. A batch that all failed
    // starts no turn, and reporting one would leave the session running forever
    // on a prompt the agent never received.
    if delivered == 0 {
        return;
    }
    if let Some(next) = status.lock().await.on_send() {
        publish_status(session_id, next, app).await;
    }
    // The batch's pi `/compact` (#532): run against the turn just opened,
    // captured after its registration so the epoch guard in
    // `close_turn_unmoved` is this turn's.
    if let Some(client) = pending_compact {
        let epoch = status.lock().await.epoch();
        tokio::spawn(boxed_pi_compaction(
            session_id.to_string(),
            client,
            epoch,
            seq.clone(),
            status.clone(),
            queued.clone(),
            transport.clone(),
            app.clone(),
        ));
    }
}

/// The fx flush: the **whole** queue as one turn, and the release symmetric to
/// the reservation `ingest` makes.
///
/// fx takes one prompt per turn — `session/prompt` blocks for the turn and a
/// second one written meanwhile takes over the id the read loop settles on — so
/// draining one message per boundary made a reader's second sentence wait out a
/// whole turn answering their first. Every held message is still its own bubble
/// and its own line in the log; what they share is the turn they open.
///
/// The empty-check and the release of the reservation are done **while holding
/// both status and queued** — the crux, symmetric to `queue_if_in_flight` on
/// the send side. Release the queue lock before marking the turn Completed
/// and a send can enqueue in the gap, leaving a prompt with no turn to flush
/// it. Holding both, a send either lands its message before the take (drained
/// here, or reserved for the next turn) or reads the released Completed after
/// and delivers directly.
///
/// A batch that fails to reach the child starts no turn and so no flush to
/// reach the next, hence the loop: keep taking until something is delivered or
/// the queue is empty under both locks. Locks are dropped across each attempt,
/// so a cancel or a send can move the queue between them — which the next round
/// re-reads.
///
/// Order is status -> queued, as everywhere; nothing holds queued while
/// awaiting status, so no deadlock.
async fn flush_one_per_turn(
    session_id: &str,
    harness: Harness,
    queued: &QueuedMessages,
    seq: &Arc<AtomicU64>,
    transport: &Transport,
    status: &Arc<Mutex<StatusTracker>>,
    mut baseline: Option<String>,
    previous_finished: Option<bool>,
    app: &Sink,
) {
    loop {
        let mut tracker = status.lock().await;
        let mut held = queued.lock().await;
        let (batch, deferred) = {
            let batch = std::mem::take(&mut *held);
            // Nothing to hand over: the whole queue failed to send, or a cancel
            // emptied it. Give the reserved turn back under both locks, or the
            // session hangs `InProgress` on a prompt no child holds — and a send
            // racing this either queued before the take (so it is in the batch)
            // or reads Completed after and delivers.
            if batch.is_empty() {
                let released = tracker.release_reserved_turn();
                drop(held);
                if let Some(next) = released {
                    publish_status_moving(session_id, next, None, previous_finished, app).await;
                }
                return;
            }
            // Under the queue lock with the batch: a send defers before it
            // enqueues, so every prompt drained here has its settings here too.
            let deferred = match transport {
                Transport::Fx(fx) => fx.take_deferred(),
                _ => None,
            };
            (batch, deferred)
        };
        #[cfg(any(feature = "serve", feature = "desktop"))]
        let _draining = crate::cloud_pause::draining(session_id, &batch);
        save_queue(session_id, &[]);
        drop(held);
        drop(tracker);

        // Off the read loop: `ingest` spawns every fx flush.
        if let (Some(controls), Transport::Fx(fx)) = (deferred, transport) {
            apply_deferred(fx, controls, session_id, harness, seq, app).await;
        }

        // Logged outside the locks — attachment prep and the log write both
        // await. Each message mints its own `user_message`, so the transcript
        // draws what the reader typed, separately, in the order they typed it.
        // The text comes back prepared — a non-image attachment is an `@path` on
        // it by now — which is what may be joined.
        let mut prepared = Vec::new();
        for message in batch {
            match deliver_prompt(
                session_id,
                harness,
                &message.text,
                &message.attachment_paths,
                &message.issues,
                // None past the first, for `deliver_batch`'s reason.
                baseline.take(),
                true,
                Some(message.id),
                crate::harness::pi::Delivery::WhenIdle,
                false,
                message.from,
                message.origin,
                seq,
                transport,
                app,
            )
            .await
            {
                Ok(delivery) => prepared.push(delivery),
                Err(err) => {
                    eprintln!("[queued flush err] {err}");
                    report_send_failure(session_id, harness, &err.to_string(), seq, app)
                        .await;
                }
            }
        }
        publish_queue(session_id, queued, app).await;

        if prepared.is_empty() {
            continue;
        }

        // One prompt, blank-line separated, because one is all fx takes. On
        // success the reservation stands as `InProgress` and the turn is this
        // batch's; on failure every message is already on screen and in the log,
        // so the sentence saying why is the only thing still owing.
        let mut handover = HandoverGuard { session_id, text: take_hidden(session_id).await, ask: false };
        let mut ready = Vec::with_capacity(prepared.len());
        for delivery in prepared {
            #[cfg(any(feature = "serve", feature = "desktop"))]
            if let Some(handoff) = &delivery.handoff {
                if let Err(error) = handoff.begin().await {
                    report_send_failure(session_id, harness, &error.to_string(), seq, app).await;
                    continue;
                }
            }
            ready.push(delivery);
        }
        if ready.is_empty() {
            continue;
        }
        let joined = ready.iter().map(|delivery| delivery.text.as_str()).collect::<Vec<_>>().join("\n\n");
        let given = lead_in_around(handover.text.as_deref(), &joined, joined.starts_with('/'));
        let message_ids = ready.iter().filter(|delivery| delivery.pending_event.is_none())
            .map(|delivery| delivery.event_id.clone()).collect();
        let journal = queued_handoff_journal(session_id, harness, message_ids, seq);
        let images = ready.iter_mut().flat_map(|delivery| std::mem::take(&mut delivery.images)).collect::<Vec<_>>();
        if let Some(sent) = transport.open_turn(session_id, &given, &images, Some(journal)).await {
            #[cfg(any(feature = "serve", feature = "desktop"))]
            for delivery in &ready {
                if let Some(handoff) = &delivery.handoff {
                    handoff.finish(&sent).await;
                }
            }
            match sent {
                Ok(()) => {
                    handover.sent();
                    for event in ready.into_iter().filter_map(|delivery| delivery.pending_event) {
                        if let Err(error) = record_prompt(session_id, event, seq, app).await {
                            eprintln!("[cloud delivery] {error:#}");
                        }
                    }
                    return;
                }
                Err(err) => {
                    eprintln!("[queued flush err] {err}");
                    // Each message armed its ask as it was logged; the turn
                    // that would answer them never opened.
                    crate::bots::talk::take_asks(session_id);
                    report_send_failure(session_id, harness, &err.to_string(), seq, app)
                        .await;
                    if matches!(transport, Transport::OpenCode(_)) &&
                        (err.is::<crate::harness::rpc::WriteStopped>() || err.is::<crate::harness::rpc::ReplyMissing>()) {
                        let next = status.lock().await.release_reserved_turn();
                        if let Some(next) = next {
                            publish_status_moving(session_id, next, None, previous_finished, app).await;
                        }
                        return;
                    }
                }
            }
        }

        // Nothing reached the child, so nothing will flush whatever queued
        // behind this. Round again: the reservation is only given back where the
        // queue is empty under both locks.
    }
}

/// A pipe write and a log append cannot commit together, so an uncanceled intent survives as interrupted work.
fn queued_handoff_journal(
    id: &str,
    harness: Harness,
    message_ids: Vec<String>,
    seq: &Arc<AtomicU64>,
) -> WriteJournal {
    let event = AgentEvent::mint(
        id.to_string(), harness, seq.fetch_add(1, Relaxed), None, None,
        AgentEventPayload::QueuedTurnHandoff { message_ids: message_ids.clone() },
    );
    let handoff_id = event.id.clone();
    let id = event.session_id.clone();
    let cancel_id = id.clone();
    let cancel_seq = Arc::clone(seq);
    WriteJournal {
        prepare: Box::pin(async move { append_session_event(&id, event).await }),
        cancel: Box::pin(async move {
            let event = AgentEvent::mint(
                cancel_id.clone(), harness, cancel_seq.fetch_add(1, Relaxed), None, None,
                AgentEventPayload::QueuedTurnHandoffFailed { handoff_id, message_ids: Some(message_ids) },
            );
            append_session_event(&cancel_id, event).await
        }),
    }
}

/// Hands one drained batch to the child, oldest first, counting what landed.
///
/// A pi `/compact` in the batch lands nothing on pi's stdin —
/// `deliver_prompt` routes it to pi's compaction, which only
/// [`Session::send_msg`] knows to run. It comes back as the pending client
/// instead, and the caller runs it once the turn this batch opens is
/// registered (#532): run here, its closing turn would race that
/// registration's epoch and never close.
async fn deliver_batch(
    batch: Vec<QueuedMessage>,
    session_id: &str,
    harness: Harness,
    seq: &Arc<AtomicU64>,
    transport: &Transport,
    mut baseline: Option<String>,
    app: &Sink,
    delivered: &mut usize,
) -> Option<crate::harness::pi::rpc::PiClient> {
    let mut pending_compact: Option<crate::harness::pi::rpc::PiClient> = None;
    for message in batch {
        // Only a fresh turn's first prompt takes a baseline. A boundary's
        // batch takes none, and this is the load-bearing half of the queued
        // case: the changes panel pairs the newest baseline with the newest
        // head after it, so a snapshot taken here would cut the running turn's
        // range in two and credit it with only the work that came after this
        // prompt. `None` makes `changeRange` walk past it to the real prompt.
        match deliver_prompt(
            session_id,
            harness,
            &message.text,
            &message.attachment_paths,
            &message.issues,
            baseline.take(),
            true,
            Some(message.id),
            // A flush runs at a boundary, so there is no turn to steer into.
            crate::harness::pi::Delivery::WhenIdle,
            true,
            message.from,
            message.origin,
            seq,
            transport,
            app,
        )
        .await
        {
            Ok(delivery) => {
                // A prompt pi handled itself opened no run, so it must not
                // count toward the turn the flush registers — that turn
                // would never close. Its note is already in the log
                // (`deliver_prompt` writes it where the disposition lands).
                if delivery.runs {
                    *delivered += 1;
                }
                if crate::bots::compact::is_compact(&message.text, &message.attachment_paths) {
                    if let Transport::Pi(client) = transport {
                        client.set_compacting(true);
                        pending_compact = Some(client.clone());
                    }
                }
            }
            Err(err) => {
                eprintln!("[queued flush err] {err}");
                // Drawn, not only logged. The prompt is already on screen and in
                // the log — `deliver_prompt` writes the user's own event before
                // the send — so silence here leaves a message sitting above a
                // session that will never answer it, with nothing saying why.
                // It is out of the queue for good: retrying would mean a second
                // copy of an event already persisted.
                report_send_failure(session_id, harness, &err.to_string(), seq, app).await;
            }
        }
    }
    pending_compact
}

/// Files a prompt that could not be handed to the child as an error in the
/// transcript, beside the message it belongs to.
///
/// Persisted like the prompt above it, so reopening the session still explains
/// why that message was never answered. Not fatal: the session is intact and
/// the next prompt may well go through — the write is what failed, not the
/// conversation.
async fn report_send_failure(
    session_id: &str,
    harness: Harness,
    message: &str,
    seq: &Arc<AtomicU64>,
    app: &Sink,
) {
    let message = format!("This message could not be sent: {message}");
    report_session_error(session_id, harness, &message, seq, app).await;
}

/// Files a sentence about the session itself — not about a turn — as a
/// non-fatal error row, emitted and persisted like any other event.
///
/// For what went wrong *around* the conversation rather than in it: a prompt
/// that never reached the child, a setting the harness declined. Non-fatal
/// because the session is intact either way, and the reader needs the sentence
/// far more than the turn needs to be marked failed.
pub(crate) async fn report_session_error(
    session_id: &str,
    harness: Harness,
    message: &str,
    seq: &Arc<AtomicU64>,
    app: &Sink,
) {
    let agent_event = AgentEvent::mint(
        session_id.to_string(),
        harness,
        seq.fetch_add(1, Relaxed),
        None,
        None,
        AgentEventPayload::Error {
            source: ErrorSource::Process,
            message: message.to_string(),
            fatal: false,
        },
    );

    if let Err(err) = app.emit("agent_event", &agent_event) {
        eprintln!("[session error emit err] {err}");
    }
    if let Err(err) = append_session_event(session_id, agent_event).await {
        eprintln!("[session error log err] {err}");
    }
}

/// A read loop calls this when its child's stdout ends, before ingesting the
/// closing turn. Two failures to head off: a turn in flight never gets its
/// answer, so the session would hang `in_progress`; and prompts queued behind
/// it would be handed to the *dead* child by the turn-end boundary flush —
/// `start_turn` there sends into a writer whose child is gone and waits on a
/// response that never comes, hanging the session again. So the queue is
/// drained and reported here, and the caller ingests the closing turn with the
/// queue already empty, which is what stops that flush from firing into a
/// corpse.
///
/// Each stranded prompt gets its own bubble and a failure beside it, so a queued
/// row the composer is showing resolves into the transcript rather than sitting
/// pending forever, and the reader sees the prompt was lost and can resend it.
/// Drops a child that exited on its own from its slot, stranding what was
/// queued behind its dead turn first. The dead child's reader strands it too,
/// but only while the slot still holds that child, so a send getting here
/// first took the queue away with the `Session` and the prompt sat pending
/// forever, never logged. Both drain one queue under its lock, so a prompt
/// is stranded once whichever comes first.
async fn drop_exited(slot: &mut Option<Session>, app: &Sink) {
    if !slot.as_mut().is_some_and(|s| matches!(s.child.try_wait(), Ok(Some(_)))) {
        return;
    }
    if let Some(dead) = slot.take() {
        strand_queue_on_exit(&dead.id, dead.harness, &dead.queued, &dead.seq, app).await;
    }
}

pub async fn strand_queue_on_exit(
    session_id: &str,
    harness: Harness,
    queued: &QueuedMessages,
    seq: &Arc<AtomicU64>,
    app: &Sink,
) {
    // Stopped by a server on its way out: kept, for the restart to send (#165).
    if exiting() {
        return;
    }
    let stranded: Vec<QueuedMessage> = {
        let mut held = queued.lock().await;
        if !held.is_empty() {
            save_queue(session_id, &[]);
        }
        std::mem::take(&mut *held)
    };
    for message in stranded {
        // The same preparation delivery does, so the bubble carries exactly what
        // would have been sent: images resolved to `ImageRef`, non-image
        // attachments folded into the text as `@path` mentions. Without it the
        // row retiring the queued prompt would drop its attachments from the
        // transcript while telling the reader to resend it. Best effort — a
        // failed prep still surfaces the text rather than losing the prompt.
        let (text, images) =
            match attachments::prepare(session_id, &message.text, &message.attachment_paths, harness, false)
                .await
            {
                Ok(prepared) => (
                    prepared.text,
                    prepared
                        .images
                        .iter()
                        .map(|i| ImageRef {
                            path: Some(i.stored_path.clone()),
                            url: None,
                            mime_type: Some(i.mime_type.clone()),
                        })
                        .collect(),
                ),
                Err(err) => {
                    eprintln!("[fx strand prepare err] {err:#}");
                    (message.text.clone(), Vec::new())
                }
            };
        // A report from another machine that never reached the agent: logged
        // with its mark, it would read as delivered and be acked unread.
        let mut from = message.from.clone();
        if let Some(report) = from.as_mut().and_then(|f| f.report.take()) {
            crate::remote_reports::unhand(&report);
        }
        let bubble = AgentEvent::mint(
            session_id.to_string(),
            harness,
            seq.fetch_add(1, Relaxed),
            None,
            None,
            AgentEventPayload::UserMessage {
                text,
                issues: message.issues.clone(),
                images,
                baseline: None,
                queued: true,
                from,
                cwd: None,
                kickoff: false,
            },
        );
        if let Err(err) = app.emit("agent_event", &bubble) {
            eprintln!("[fx strand emit err] {err}");
        }
        if let Err(err) = append_session_event(session_id, bubble).await {
            eprintln!("[fx strand log err] {err}");
        }
        report_send_failure(
            session_id,
            harness,
            "the agent exited before this queued message was sent — send it again to retry",
            seq,
            app,
        )
        .await;
    }
    publish_queue(session_id, queued, app).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::harness::claude_code::{mapper::Mapper, no_reply, parser};

    #[test]
    fn a_lead_in_never_hides_a_leading_slash() {
        let hidden = Some("[Since your last turn: x]\n\n");
        assert_eq!(lead_in_around(hidden, "hi", false), "[Since your last turn: x]\n\nhi");
        assert_eq!(lead_in_around(hidden, "/hello", true), "/hello\n\n[Since your last turn: x]");
        assert_eq!(lead_in_around(None, "/hello", true), "/hello");
        // After the words, a hand-over no longer points at them as coming next.
        let replay = Some("[Wain: …]\n\n<conversation>\nx\n</conversation>\n\nThe user's new message:\n\n");
        assert_eq!(lead_in_around(replay, "/fix", true), "/fix\n\n[Wain: …]\n\n<conversation>\nx\n</conversation>");
    }

    #[test]
    fn a_reply_repeating_this_turns_reaction_is_dropped() {
        let session = "echo-test";
        let text = |t: &str| AgentEventPayload::AssistantText { block: None, text: t.into() };
        let close = |t: &str| -> AgentEventPayload {
            serde_json::from_value(serde_json::json!({"type": "turn_completed", "status": "success", "finalText": t}))
                .unwrap()
        };
        let reaction = AgentEventPayload::Reaction { message_id: "m".into(), emoji: "❤️".into(), by_user: false };

        assert!(!drops_echo(session, &mut text("❤️")), "no reaction yet");
        assert!(!drops_echo(session, &mut reaction.clone()));
        assert!(drops_echo(session, &mut text("❤")));
        assert!(!drops_echo(session, &mut text("❤️ anytime")));
        let mut closing = close("❤️");
        assert!(!drops_echo(session, &mut closing));
        assert!(matches!(closing, AgentEventPayload::TurnCompleted { final_text: None, .. }));

        assert!(!drops_echo(session, &mut text("❤️")), "the next turn has not reacted");
        let mut closing = close("❤️");
        drops_echo(session, &mut closing);
        assert!(matches!(closing, AgentEventPayload::TurnCompleted { final_text: Some(_), .. }));
    }

    #[test]
    fn nothing_written_after_a_silent_tool_closed_the_turn_is_drawn() {
        let session = "closed-test";
        let text = |t: &str| AgentEventPayload::AssistantText { block: None, text: t.into() };
        let close = |t: &str| -> AgentEventPayload {
            serde_json::from_value(serde_json::json!({"type": "turn_completed", "status": "success", "finalText": t}))
                .unwrap()
        };
        let delta = || {
            AgentEventPayload::Delta(crate::events::DeltaEvent::TextDelta {
                block: crate::events::BlockRef { message_id: "m".into(), index: 0 },
                text: "(Turn".into(),
            })
        };

        assert!(!drops_echo(session, &mut text("Checking.")), "the turn is still open");
        assert!(!drops_echo(session, &mut delta()));
        assert!(!drops_echo(session, &mut call("c1", "Bash")), "an ordinary tool closes nothing");
        assert!(!drops_echo(session, &mut text("Ran it.")));
        assert!(!drops_echo(session, &mut call("c2", no_reply::TOOL_NAME)), "the call itself is drawn");
        // Before Wain has even answered the call: the CLI runs it mid-stream.
        assert!(drops_echo(session, &mut delta()));
        assert!(drops_echo(session, &mut text("ↀ")));
        assert!(drops_echo(session, &mut text("(Turn ended without a reply.)")));
        let mut closing = close("ↀ");
        assert!(!drops_echo(session, &mut closing));
        assert!(matches!(closing, AgentEventPayload::TurnCompleted { final_text: None, .. }));

        assert!(!drops_echo(session, &mut text("Hi again.")), "the next turn is open");
        drops_echo(session, &mut call("c3", no_reply::REACT_NAME));
        forget_turn(session);
        assert!(!drops_echo(session, &mut text("Resumed.")), "a dead child's close is forgotten");

        drops_echo(session, &mut call("c4", no_reply::TOOL_NAME));
        let mut opening = AgentEventPayload::TurnStarted(Default::default());
        assert!(!drops_echo(session, &mut opening));
        assert!(!drops_echo(session, &mut text("Answer.")), "a replacement child's turn opens clear");
    }

    #[test]
    fn a_refused_reaction_leaves_the_turn_open_for_an_answer() {
        let session = "refused-react";
        let text = |t: &str| AgentEventPayload::AssistantText { block: None, text: t.into() };
        drops_echo(session, &mut call("r1", no_reply::REACT_NAME));
        assert!(!drops_echo(session, &mut result("other", true)), "another call's error reopens nothing");
        assert!(drops_echo(session, &mut text("ↀ")));
        assert!(!drops_echo(session, &mut result("r1", true)));
        assert!(!drops_echo(session, &mut text("Noted, thanks.")), "the bot answers the refusal");

        drops_echo(session, &mut call("r2", no_reply::REACT_NAME));
        drops_echo(session, &mut result("r2", false));
        assert!(drops_echo(session, &mut text("👍")), "a reaction that landed keeps the turn closed");
        forget_turn(session);

        drops_echo(session, &mut call("n1", no_reply::TOOL_NAME));
        drops_echo(session, &mut call("r3", no_reply::REACT_NAME));
        drops_echo(session, &mut result("r3", true));
        assert!(drops_echo(session, &mut text("ↀ")), "the batch's no_reply_needed still closes it");
        forget_turn(session);
    }

    fn call(id: &str, name: &str) -> AgentEventPayload {
        serde_json::from_value(serde_json::json!({
            "type": "tool_call_started", "callId": id, "name": name, "toolType": "mcp", "input": {},
        }))
        .unwrap()
    }

    fn result(id: &str, is_error: bool) -> AgentEventPayload {
        serde_json::from_value(serde_json::json!({
            "type": "tool_call_completed", "callId": id, "result": {"text": "", "isError": is_error},
        }))
        .unwrap()
    }

    #[test]
    fn a_queued_wain_prompt_is_neither_drawn_nor_cancelled() {
        let session = "queued-wain-prompt";
        let note = "The user reacted 👍 (like) to your message";
        crate::bots::mark_wain_prompt(session, note);
        assert!(crate::bots::is_wain_prompt(session, note));
        // Peeked, the mark is still there for the flush that logs it.
        assert!(crate::bots::take_wain_prompt(session, note));
        assert!(!crate::bots::is_wain_prompt(session, note));

        let held = |hidden: bool| QueuedMessage {
            id: "q".into(),
            session_id: session.into(),
            text: note.into(),
            attachment_paths: vec![],
            from: None,
            issues: vec![],
            hidden,
            origin: None,
        };
        assert!(held(false).typed());
        assert!(!held(true).typed());
    }

    #[test]
    fn a_turn_its_child_died_in_forgets_its_reaction() {
        let session = "echo-dead-child";
        let reaction = AgentEventPayload::Reaction { message_id: "m".into(), emoji: "👍".into(), by_user: false };
        assert!(!drops_echo(session, &mut reaction.clone()));
        forget_turn(session);
        let mut reply = AgentEventPayload::AssistantText { block: None, text: "👍".into() };
        assert!(!drops_echo(session, &mut reply), "the resumed turn never reacted");
    }

    #[test]
    fn a_report_says_something_whatever_the_turn_left() {
        assert_eq!(report_text(TurnStatus::Success, None, Some(" pong ")), "pong");
        assert_eq!(
            report_text(TurnStatus::Error, Some("max_tokens"), None),
            "(the turn failed: max_tokens)"
        );
        assert_eq!(report_text(TurnStatus::Success, None, Some("  ")), "(the turn ended without a message)");
    }

    /// `steer` tells a send that failed after the bubble was logged from one
    /// that failed before it by the marker alone, so it has to survive as
    /// context over the harness's own error and not match a plain one.
    #[test]
    fn a_failed_send_is_told_from_a_failed_prepare() {
        let sent = Err::<(), _>(anyhow::anyhow!("broken pipe")).context(Undelivered).unwrap_err();
        assert!(sent.is::<Undelivered>());
        assert_eq!(format!("{sent:#}"), "couldn't hand the prompt to the agent: broken pipe");
        assert!(!anyhow::anyhow!("attachment unreadable").is::<Undelivered>());
    }

    /// A send holding one session's lock across a respawn — seconds of kill,
    /// spawn and git — must not hold up Stop in another, and must still order
    /// its own session's calls behind it.
    #[tokio::test]
    async fn a_busy_session_holds_up_only_itself() {
        use std::time::{Duration, Instant};

        let manager = SessionManager::default();
        let busy = manager.slot("busy").await;
        let _respawning = busy.lock().await;

        let started = Instant::now();
        let other = tokio::time::timeout(Duration::from_secs(1), manager.stop_task("other", "t")).await;
        eprintln!("stop on another session answered in {:?}", started.elapsed());
        assert!(other.expect("held up by another session's lock").is_err());

        let same = tokio::time::timeout(Duration::from_millis(50), manager.stop_task("busy", "t")).await;
        assert!(same.is_err(), "ran over its own session's send");
    }

    #[cfg(unix)]
    async fn running_finish_fixture(harness: Harness) -> (SessionIndexItem, Arc<Mutex<StatusTracker>>) {
        let id = Uuid::now_v7().to_string();
        let dir = std::env::temp_dir();
        let cwd = dir.to_str().unwrap();
        let mut item = SessionIndexItem::new(
            &id, harness, cwd, cwd, None, None, "Finish fixture",
            ModelId::new(""), None, ApprovalPolicy::default(), false, None,
        );
        item.status = SessionStatus::InProgress;
        crate::store::append_session_index_item(item.clone()).await.unwrap();
        let mut tracker = StatusTracker::default();
        tracker.on_send();
        (item, Arc::new(Mutex::new(tracker)))
    }

    #[tokio::test]
    #[cfg(unix)]
    async fn finish_outcomes_are_published_from_isolated_fixtures() {
        const CHILD: &str = "WAIN_FINISHED_TEST_CHILD";
        if std::env::var_os(CHILD).is_some() {
            a_successful_pi_compaction_publishes_the_persisted_finish().await;
            an_fx_follow_up_that_never_reaches_the_child_keeps_the_previous_finish().await;
            for harness in [Harness::Fx, Harness::OpenCode] {
                a_broken_acp_pipe_cancels_the_handoff(harness).await;
                the_acp_batch_is_recovered_before_the_first_update(harness).await;
                acp_eof_distinguishes_partial_and_complete_writes(harness).await;
                for blocked_writer in [false, true] {
                    acp_eof_before_handoff(harness, blocked_writer).await;
                }
                an_explicit_cut_does_not_resume_a_canceled_handoff(harness).await;
            }
            return;
        }
        // The store caches its home for the life of the process.
        let home = std::env::temp_dir().join(format!("wain-finish-{}", Uuid::now_v7()));
        let result = tokio::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "session::tests::finish_outcomes_are_published_from_isolated_fixtures"])
            .env(CHILD, "1")
            .env("WAIN_HOME", &home)
            .output()
            .await
            .unwrap();
        let _ = tokio::fs::remove_dir_all(home).await;
        assert!(result.status.success(), "{}\n{}", String::from_utf8_lossy(&result.stdout), String::from_utf8_lossy(&result.stderr));
    }

    #[cfg(unix)]
    async fn a_successful_pi_compaction_publishes_the_persisted_finish() {
        use tokio::io::{AsyncBufReadExt, BufReader};

        let (item, status) = running_finish_fixture(Harness::Pi).await;
        let mut child = tokio::process::Command::new("cat")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let client = crate::harness::pi::rpc::PiClient::new(child.stdin.take().unwrap());
        let mut requests = BufReader::new(child.stdout.take().unwrap()).lines();
        let (sent, mut updates) = tokio::sync::mpsc::unbounded_channel();
        let sink = Sink::new(move |event, payload| {
            if event == "session_status" {
                sent.send(payload).unwrap();
            }
        });
        let epoch = status.lock().await.epoch();
        let compact = run_pi_compaction(
            item.session_id.clone(), client.clone(), epoch, Default::default(), status,
            Default::default(), Transport::Pi(client.clone()), sink,
        );
        let answer = async {
            let request: serde_json::Value = serde_json::from_str(&requests.next_line().await.unwrap().unwrap()).unwrap();
            assert_eq!(request["type"], "compact");
            let response = json!({"type":"response","id":request["id"],"command":"compact","success":true});
            client.accept(&response.to_string()).await;
        };
        tokio::time::timeout(Duration::from_secs(5), async { tokio::join!(compact, answer) }).await.unwrap();
        let events = crate::store::list_session_events(&item.session_id).await.unwrap();
        assert_eq!(crate::store::completed_turn(&events.last().unwrap().payload), Some(true));
        assert_eq!(updates.try_recv().unwrap()["finished"], true);
        assert_eq!(get_session_index_item(&item.session_id).await.unwrap().unwrap().finished, Some(true));
        crate::store::remove_session_fixture(&item.session_id).await.unwrap();
    }

    #[cfg(unix)]
    async fn finish_with_queued_follow_ups(
        item: &SessionIndexItem,
        status: &Arc<Mutex<StatusTracker>>,
        transport: &Transport,
        sink: &Sink,
        messages: &[&str],
    ) -> (QueuedMessages, Arc<AtomicU64>) {
        let queued = Arc::new(Mutex::new(messages.iter().map(|text| QueuedMessage {
            id: Uuid::now_v7().to_string(),
            session_id: item.session_id.clone(),
            text: (*text).into(),
            attachment_paths: vec![],
            from: None,
            issues: vec![],
            hidden: false,
            origin: None,
        }).collect()));
        let completed_seq = crate::store::next_seq_by_session_id(&item.session_id).await.unwrap();
        let seq = Arc::new(AtomicU64::new(completed_seq + 1));
        let ctx = Ingest {
            session_id: &item.session_id, harness: item.harness, session_cwd: &item.cwd,
            status, queued: &queued, flush_seq: &seq, flush_transport: transport,
        };
        let completed = AgentEvent::mint(item.session_id.clone(), item.harness, completed_seq, None, None, turn_completed());
        ingest(&ctx, completed, sink).await;
        (queued, seq)
    }

    #[cfg(unix)]
    async fn an_fx_follow_up_that_never_reaches_the_child_keeps_the_previous_finish() {
        let (item, status) = running_finish_fixture(Harness::Fx).await;
        let transport = Transport::Fx(crate::harness::fx::FxSession::without_writer());
        let (sent, mut updates) = tokio::sync::mpsc::unbounded_channel();
        let sink = Sink::new(move |event, payload| {
            if event == "session_status" {
                sent.send(payload).unwrap();
            }
        });
        finish_with_queued_follow_ups(&item, &status, &transport, &sink, &["Follow up"]).await;
        let update = tokio::time::timeout(Duration::from_secs(5), updates.recv()).await.unwrap().unwrap();
        assert_eq!(update["status"], "completed");
        assert_eq!(update["finished"], true);
        let events = crate::store::list_session_events(&item.session_id).await.unwrap();
        assert!(matches!(&events.last().unwrap().payload, AgentEventPayload::Error { message, .. } if message.contains("could not be sent")));
        assert_eq!(get_session_index_item(&item.session_id).await.unwrap().unwrap().finished, Some(true));

        // Model a crash before the rejected reservation could return to Completed.
        set_session_status(&item.session_id, SessionStatus::InProgress).await.unwrap();
        assert!(crate::store::reset_in_progress_sessions().await.unwrap().is_empty());
        let recovered = get_session_index_item(&item.session_id).await.unwrap().unwrap();
        assert_eq!(recovered.status, SessionStatus::Idle);
        assert_eq!(recovered.finished, Some(true));
        crate::store::remove_session_fixture(&item.session_id).await.unwrap();
    }

    #[cfg(unix)]
    fn acp_test_transport(harness: Harness, stdin: ChildStdin) -> Transport {
        match harness {
            Harness::Fx => Transport::Fx(crate::harness::fx::FxSession::with_test_writer(stdin)),
            Harness::OpenCode => Transport::OpenCode(crate::harness::opencode::OpenCodeSession::with_test_writer(stdin)),
            _ => panic!("expected an ACP harness"),
        }
    }

    #[cfg(all(unix, any(feature = "desktop", feature = "serve")))]
    #[tokio::test]
    async fn cloud_opencode_send_waits_for_its_pipe_write() {
        use crate::harness::{codex::rpc::RpcClient, opencode::OpenCodeSession, rpc::Outbound};

        let (item, _) = running_finish_fixture(Harness::OpenCode).await;
        let session = &item.session_id;
        let retry_id = Uuid::new_v4();
        let uncertain_id = Uuid::new_v4();
        let counter = Arc::new(AtomicU64::new(0));
        let sink = Sink::new(|_, _| {});
        for (id, start, acknowledge) in [(retry_id, false, false), (retry_id, true, true), (uncertain_id, true, false)] {
            let (tx, mut writer) = tokio::sync::mpsc::unbounded_channel();
            let transport = Transport::OpenCode(OpenCodeSession::with_test_client(RpcClient::over(tx)));
            let send = crate::cloud_pause::deliver(session, id, async {
                deliver_prompt(session, item.harness, "Read the attached evidence", &[], &[], None, false,
                    Some(id.to_string()), crate::harness::pi::Delivery::WhenIdle, true, None, None, &counter, &transport, &sink).await?;
                Ok(SendOutcome::default())
            });
            let writer = async {
                let Some(Outbound::PreparedLine { line, prepare, written, .. }) = writer.recv().await else {
                    panic!("the direct prompt must wait for a tracked write");
                };
                assert!(line.contains("session/prompt"));
                if start { prepare.await.unwrap(); }
                if acknowledge { assert!(written.send(Ok(())).is_ok()); }
            };
            let (result, ()) = tokio::time::timeout(Duration::from_secs(5), async { tokio::join!(send, writer) }).await.unwrap();
            assert_eq!(result.is_ok(), acknowledge);
            let receipt = crate::cloud_pause::receipt(session, id).await.unwrap();
            if !start {
                assert!(receipt.is_none());
            } else {
                assert_eq!(serde_json::to_value(receipt.unwrap()).unwrap()["uncertain"], !acknowledge);
            }
        }
        let transcript = crate::store::list_session_events(session).await.unwrap();
        assert_eq!(transcript.iter().filter(|event| event.id == retry_id.to_string()).count(), 1);
        assert!(!transcript.iter().any(|event| event.id == uncertain_id.to_string()));
        crate::store::remove_session_fixture(session).await.unwrap();
    }

    #[cfg(all(unix, any(feature = "desktop", feature = "serve")))]
    #[tokio::test]
    async fn stop_unblocks_an_idle_opencode_send_before_waiting_for_the_session_slot() {
        use tokio::io::{AsyncBufReadExt, BufReader};

        let session = Uuid::new_v4().to_string();
        let id = Uuid::new_v4();
        let dir = std::env::temp_dir();
        let cwd = dir.to_str().unwrap();
        let item = SessionIndexItem::new(
            &session, Harness::OpenCode, cwd, cwd, None, None, "Idle Cloud reply",
            ModelId::new(""), None, ApprovalPolicy::default(), false, None,
        );
        assert_eq!(item.status, SessionStatus::Idle);
        crate::store::append_session_index_item(item).await.unwrap();
        let mut child = tokio::process::Command::new("/bin/sh")
            .args(["-c", "dd bs=1 count=1 of=/dev/null 2>/dev/null; printf 'blocked\n'; exec sleep 30"])
            .stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).kill_on_drop(true).spawn().unwrap();
        let open = crate::harness::opencode::OpenCodeSession::with_test_writer(child.stdin.take().unwrap());
        let transport = Transport::OpenCode(open);
        let manager = manager();
        let slot = manager.slot(&session).await;
        let sink = Sink::new(|_, _| {});
        let counter = Arc::new(AtomicU64::new(0));
        let payload = "x".repeat(2 * 1024 * 1024);
        let send = async {
            let _slot = slot.lock().await;
            crate::cloud_pause::deliver(&session, id, async {
                deliver_prompt(&session, Harness::OpenCode, &payload, &[], &[], None, false,
                    Some(id.to_string()), crate::harness::pi::Delivery::WhenIdle, true, None, None, &counter, &transport, &sink).await?;
                Ok(SendOutcome::default())
            }).await
        };
        let stop = async {
            let mut stdout = BufReader::new(child.stdout.take().unwrap()).lines();
            assert_eq!(stdout.next_line().await.unwrap().as_deref(), Some("blocked"));
            assert_eq!(get_session_index_item(&session).await.unwrap().unwrap().status, SessionStatus::Idle);
            let stop = crate::bots::reader_did(&session, Some(crate::bots::Act::Stopped), &sink, manager.interrupt(&session, &sink));
            tokio::time::timeout(Duration::from_secs(1), stop).await.unwrap().unwrap();
        };
        let (result, ()) = tokio::time::timeout(Duration::from_secs(3), async { tokio::join!(send, stop) }).await.unwrap();
        assert!(result.is_err());
        let receipt = crate::cloud_pause::receipt(&session, id).await.unwrap().unwrap();
        assert_eq!(serde_json::to_value(receipt).unwrap()["uncertain"], true);
        assert!(crate::cloud_pause::deliver(&session, id, async { panic!("an uncertain message cannot be written again") }).await.is_err());
        crate::store::remove_session_fixture(&session).await.unwrap();
    }

    #[cfg(all(unix, any(feature = "desktop", feature = "serve")))]
    #[tokio::test]
    async fn cloud_acp_queue_only_receipts_attachments_the_transport_can_send() {
        use tokio::io::{AsyncBufReadExt, BufReader};

        for harness in [Harness::OpenCode, Harness::Fx] {
            let (item, status) = running_finish_fixture(harness).await;
            let session = &item.session_id;
            let image = std::env::temp_dir().join(format!("{session}.png"));
            let text = std::env::temp_dir().join(format!("{session}.txt"));
            tokio::fs::write(&image, b"queued image").await.unwrap();
            tokio::fs::write(&text, b"queued text").await.unwrap();
            let attachment_id = Uuid::new_v4();
            let plain_id = Uuid::new_v4();
            let mut batch = Vec::new();
            for (id, prompt, paths) in [
                (attachment_id, "With attachments", vec![image.to_string_lossy().into_owned(), text.to_string_lossy().into_owned()]),
                (plain_id, "Plain follow-up", vec![]),
            ] {
                let queued = QueuedMessage { id: id.to_string(), session_id: session.clone(), text: prompt.into(),
                    attachment_paths: paths, issues: vec![], from: None, hidden: false, origin: None };
                crate::cloud_pause::deliver(session, id, async {
                    Ok(SendOutcome { queued: Some(queued.clone()), ..Default::default() })
                }).await.unwrap();
                batch.push(queued);
            }

            let mut child = tokio::process::Command::new("cat")
                .stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).kill_on_drop(true).spawn().unwrap();
            let transport = acp_test_transport(harness, child.stdin.take().unwrap());
            let mut stdout = BufReader::new(child.stdout.take().unwrap()).lines();
            let sink = Sink::new(|_, _| {});
            let queued = Arc::new(Mutex::new(batch));
            let counter = Arc::new(AtomicU64::new(0));
            let flush = flush_one_per_turn(session, harness, &queued, &counter, &transport, &status, None, None, &sink);
            let ((), line) = tokio::time::timeout(Duration::from_secs(5), async { tokio::join!(flush, stdout.next_line()) }).await.unwrap();
            let request: serde_json::Value = serde_json::from_str(&line.unwrap().unwrap()).unwrap();
            let blocks = request["params"]["prompt"].as_array().unwrap();
            assert!(blocks[0]["text"].as_str().unwrap().contains("Plain follow-up"));
            let receipt = crate::cloud_pause::receipt(session, attachment_id).await.unwrap();
            if harness == Harness::OpenCode {
                assert!(blocks[0]["text"].as_str().unwrap().contains(&*text.to_string_lossy()));
                assert_eq!(blocks[1], json!({"type": "image", "mimeType": "image/png", "data": "cXVldWVkIGltYWdl"}));
                assert_eq!(serde_json::to_value(receipt.unwrap()).unwrap()["uncertain"], false);
            } else {
                assert_eq!(blocks.len(), 1);
                assert!(!blocks[0]["text"].as_str().unwrap().contains("With attachments"));
                assert!(receipt.is_none());
            }
            assert!(crate::cloud_pause::receipt(session, plain_id).await.unwrap().is_some());
            tokio::fs::remove_file(image).await.unwrap();
            tokio::fs::remove_file(text).await.unwrap();
            crate::store::remove_session_fixture(session).await.unwrap();
        }
    }

    #[cfg(unix)]
    async fn a_broken_acp_pipe_cancels_the_handoff(harness: Harness) {
        use tokio::io::{AsyncBufReadExt, BufReader};

        let (item, status) = running_finish_fixture(harness).await;
        let mut child = tokio::process::Command::new("/bin/sh")
            .args(["-c", "exec 0<&-; printf 'stdin closed\n'; exec sleep 30"])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn().unwrap();
        let mut stdout = BufReader::new(child.stdout.take().unwrap()).lines();
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(5), stdout.next_line()).await.unwrap().unwrap().as_deref(),
            Some("stdin closed"),
        );
        let transport = acp_test_transport(harness, child.stdin.take().unwrap());
        let (sent, mut updates) = tokio::sync::mpsc::unbounded_channel();
        let sink = Sink::new(move |event, payload| {
            if event == "session_status" {
                sent.send(payload).unwrap();
            }
        });
        finish_with_queued_follow_ups(&item, &status, &transport, &sink, &["Undelivered follow-up"]).await;
        let update = tokio::time::timeout(Duration::from_secs(5), updates.recv()).await.unwrap().unwrap();
        assert_eq!(update["status"], "completed");
        assert_eq!(update["finished"], true);
        assert!(child.try_wait().unwrap().is_none(), "stdout must remain open");

        let events = crate::store::list_session_events(&item.session_id).await.unwrap();
        let [_, _, handoff, canceled, error] = events.as_slice() else { panic!("unexpected log: {events:?}") };
        assert!(matches!(&handoff.payload, AgentEventPayload::QueuedTurnHandoff { .. }));
        assert!(matches!(&canceled.payload, AgentEventPayload::QueuedTurnHandoffFailed { handoff_id, .. } if handoff_id == &handoff.id));
        assert!(matches!(&error.payload, AgentEventPayload::Error { message, .. } if message.contains("writing to the agent's input pipe failed")));
        set_session_status(&item.session_id, SessionStatus::InProgress).await.unwrap();
        assert!(crate::store::reset_in_progress_sessions().await.unwrap().is_empty());
        assert_eq!(get_session_index_item(&item.session_id).await.unwrap().unwrap().finished, Some(true));
        crate::store::remove_session_fixture(&item.session_id).await.unwrap();
    }

    #[cfg(unix)]
    async fn the_acp_batch_is_recovered_before_the_first_update(harness: Harness) {
        use tokio::io::{AsyncBufReadExt, BufReader};

        let (item, status) = running_finish_fixture(harness).await;
        let mut child = tokio::process::Command::new("cat")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let transport = acp_test_transport(harness, child.stdin.take().unwrap());
        let mut requests = BufReader::new(child.stdout.take().unwrap()).lines();
        let sink = Sink::new(|_, _| {});
        let previous_prompt = serde_json::from_value(json!({
            "type": "user_message", "text": "Previous batch", "queued": true,
        })).unwrap();
        append_session_event(
            &item.session_id,
            AgentEvent::mint(item.session_id.clone(), harness, 0, None, None, previous_prompt),
        ).await.unwrap();
        finish_with_queued_follow_ups(&item, &status, &transport, &sink, &["First follow-up", "Second follow-up"]).await;

        let request = tokio::time::timeout(Duration::from_secs(5), requests.next_line()).await.unwrap().unwrap().unwrap();
        let request: serde_json::Value = serde_json::from_str(&request).unwrap();
        assert_eq!(request["method"], "session/prompt");
        assert_eq!(request["params"]["prompt"][0]["text"], "First follow-up\n\nSecond follow-up");

        let events = crate::store::list_session_events(&item.session_id).await.unwrap();
        let [_, result, first, second, handoff] = events.as_slice() else { panic!("unexpected log: {events:?}") };
        assert_eq!(crate::store::completed_turn(&result.payload), Some(true));
        assert!(matches!(&handoff.payload, AgentEventPayload::QueuedTurnHandoff { message_ids }
            if message_ids == &[first.id.clone(), second.id.clone()]));
        assert_eq!(get_session_index_item(&item.session_id).await.unwrap().unwrap().status, SessionStatus::InProgress);

        let cuts = crate::store::reset_in_progress_sessions().await.unwrap();
        assert_eq!(cuts, [item.session_id.clone()]);
        let recovered = get_session_index_item(&item.session_id).await.unwrap().unwrap();
        assert_eq!(recovered.status, SessionStatus::Idle);
        assert_eq!(recovered.finished, Some(false));
        let handoff_time = chrono::DateTime::parse_from_rfc3339(&handoff.ts).unwrap();
        let log = crate::store::get_session_path(&item.session_id).await.unwrap();
        std::fs::File::open(log).unwrap().set_modified(handoff_time.into()).unwrap();
        let (at, log_end) = crate::restart::abrupt_boundary(&item.session_id, chrono::Utc::now()).await;
        assert_eq!(chrono::DateTime::parse_from_rfc3339(&at).unwrap(), handoff_time);
        let cut = crate::store::Cut { cause: crate::events::CutCause::Crash, subagents: vec![], at, log_end };
        let explicit = crate::store::Cut { cause: crate::events::CutCause::Update, log_end: None, ..cut.clone() };
        assert!(!crate::restart::prompt(&recovered, &explicit).await.contains("First follow-up"));
        crate::store::set_cut(&item.session_id, &cut.at, false, cut.clone(), None).await.unwrap();
        let later = AgentEvent::mint(item.session_id.clone(), harness, handoff.seq + 1, None, None, turn_completed());
        append_session_event(&item.session_id, later).await.unwrap();
        let reopened = get_session_index_item(&item.session_id).await.unwrap().unwrap();
        assert_eq!(reopened.cut.as_ref(), Some(&cut));
        let prompt = crate::restart::prompt(&reopened, reopened.cut.as_ref().unwrap()).await;
        assert!(prompt.contains("<message>\nFirst follow-up\n</message>\n\n<message>\nSecond follow-up\n</message>"), "{prompt}");
        assert!(!prompt.contains("Previous batch"), "{prompt}");
        assert_eq!(prompt.matches("<message>").count(), 2, "{prompt}");
        crate::store::remove_session_fixture(&item.session_id).await.unwrap();
    }

    #[cfg(unix)]
    async fn acp_eof_distinguishes_partial_and_complete_writes(harness: Harness) {
        use std::process::Stdio;

        for (complete, reopen) in [(false, false), (false, true), (true, false)] {
            let (item, status) = running_finish_fixture(harness).await;
            let read = if complete { "IFS= read -r line" } else { "dd bs=1 count=1 of=/dev/null 2>/dev/null" };
            let after_eof = if reopen {
                r#"while [ ! -f "$1-start" ]; do sleep 0.01; done
                    dd bs=2097152 count=1 of="$1-buffered" 2>/dev/null || exit 1
                    : > "$1-drained"
                    exec cat > "$1-extra""#
            } else {
                "exec sleep 30"
            };
            let script = format!(
                "printf '%s\\n' '{{\"jsonrpc\":\"2.0\",\"method\":\"fixture/ready\"}}'; {read} || exit 1; exec 1>&-; {after_eof}",
            );
            let root = crate::store::get_home_app_dir().await.unwrap();
            let capture = format!("pipe-{}", item.session_id);
            let mut child = tokio::process::Command::new("/bin/sh")
                .args(["-c", &script, "sh"])
                .arg(root.join(&capture))
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .kill_on_drop(true)
                .spawn().unwrap();
            let transport = acp_test_transport(harness, child.stdin.take().unwrap());
            let client = acp_test_client(&transport);
            let stdout = child.stdout.take().unwrap();
            let sink = Sink::new(|_, _| {});
            // One byte reaches the child before EOF, but this request cannot fit in the pipe.
            let message = if complete { "Fully sent".into() } else { "x".repeat(2 * 1024 * 1024) };
            let (queued, seq) = finish_with_queued_follow_ups(&item, &status, &transport, &sink, &[&message]).await;
            let read = async {
                match transport {
                    Transport::Fx(session) => session.read_test_stdout(stdout, &item, status, queued, seq, sink).await,
                    Transport::OpenCode(session) => session.read_test_stdout(stdout, &item, status, queued, seq, sink).await,
                    _ => unreachable!(),
                }
            };
            let drain = async {
                if reopen {
                    client.wait_for_output_end().await;
                    std::fs::write(root.join(format!("{capture}-start")), []).unwrap();
                    // Keep the current-thread writer off the reactor until the child frees pipe space.
                    let ready = root.join(format!("{capture}-drained"));
                    for _ in 0..500 {
                        if ready.exists() {
                            return;
                        }
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    panic!("the child did not drain the partial frame");
                }
            };
            let (reader, ()) = tokio::time::timeout(Duration::from_secs(10), async {
                tokio::join!(read, drain)
            }).await.unwrap();
            reader.unwrap();
            if reopen {
                assert!(tokio::time::timeout(Duration::from_secs(5), child.wait()).await.unwrap().unwrap().success());
                assert!(tokio::fs::metadata(root.join(format!("{capture}-buffered"))).await.unwrap().len() > 0);
                assert_eq!(tokio::fs::metadata(root.join(format!("{capture}-extra"))).await.unwrap().len(), 0);
            } else {
                assert!(child.try_wait().unwrap().is_none(), "stdin must remain open when stdout closes");
            }

            let events = crate::store::list_session_events(&item.session_id).await.unwrap();
            let results: Vec<_> = events.iter().filter_map(|event| crate::store::completed_turn(&event.payload)).collect();
            if complete {
                assert_eq!(results, [true, false], "{harness:?}");
                assert!(!events.iter().any(|e| matches!(e.payload, AgentEventPayload::QueuedTurnHandoffFailed { .. })));
            } else {
                assert_eq!(results, [true], "{harness:?}");
                let handoff = events.iter().find(|e| matches!(e.payload, AgentEventPayload::QueuedTurnHandoff { .. })).unwrap();
                assert!(events.iter().any(|e| matches!(&e.payload, AgentEventPayload::QueuedTurnHandoffFailed { handoff_id, .. } if handoff_id == &handoff.id)));
            }
            let persisted = get_session_index_item(&item.session_id).await.unwrap().unwrap();
            assert_ne!(persisted.status, SessionStatus::InProgress, "{harness:?}");
            assert_eq!(persisted.finished, Some(!complete), "{harness:?}");
            crate::store::remove_session_fixture(&item.session_id).await.unwrap();
        }
    }

    #[cfg(unix)]
    fn acp_test_client(transport: &Transport) -> crate::harness::codex::rpc::RpcClient {
        match transport {
            Transport::Fx(session) => session.client.clone(),
            Transport::OpenCode(session) => session.client.clone(),
            _ => unreachable!(),
        }
    }

    #[cfg(unix)]
    async fn acp_eof_before_handoff(harness: Harness, blocked_writer: bool) {
        use std::process::Stdio;
        use tokio::sync::oneshot;

        let (item, status) = running_finish_fixture(harness).await;
        let completed = turn_completed();
        status.lock().await.on_event(&completed);
        crate::store::set_session_status_moving(&item.session_id, SessionStatus::Completed, false, Some(true))
            .await.unwrap();
        append_session_event(
            &item.session_id,
            AgentEvent::mint(item.session_id.clone(), harness, 0, None, None, completed),
        ).await.unwrap();
        let mut message_ids = Vec::new();
        for (i, text) in ["First dropped message", "Second dropped message"].into_iter().enumerate() {
            let payload = serde_json::from_value(json!({
                "type": "user_message", "text": text, "queued": true,
            })).unwrap();
            let event = AgentEvent::mint(item.session_id.clone(), harness, i as u64 + 1, None, None, payload);
            message_ids.push(event.id.clone());
            append_session_event(&item.session_id, event).await.unwrap();
        }
        let cut = crate::store::Cut {
            cause: crate::events::CutCause::Update,
            subagents: vec![],
            at: chrono::Utc::now().to_rfc3339(),
            log_end: None,
        };

        let capture = crate::store::get_home_app_dir().await.unwrap().join(format!("stdin-{}", item.session_id));
        let script = if blocked_writer {
            "printf '%s\n' '{\"jsonrpc\":\"2.0\",\"method\":\"fixture/ready\"}'; dd bs=1 count=1 of=/dev/null 2>/dev/null || exit 1; exec 1>&-; exec sleep 30"
        } else {
            "printf '%s\n' '{\"jsonrpc\":\"2.0\",\"method\":\"fixture/ready\"}'; exec 1>&-; exec cat > \"$1\""
        };
        let mut child = tokio::process::Command::new("/bin/sh")
            .args(["-c", script, "sh"])
            .arg(&capture)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn().unwrap();
        let transport = acp_test_transport(harness, child.stdin.take().unwrap());
        let stdout = child.stdout.take().unwrap();
        let client = acp_test_client(&transport);
        if blocked_writer {
            client.notify("fixture/block", json!({"text": "x".repeat(2 * 1024 * 1024)})).unwrap();
        }
        let seq = Arc::new(AtomicU64::new(3));
        let mut journal = queued_handoff_journal(&item.session_id, harness, message_ids.clone(), &seq);
        let (prepared, wait_prepared) = oneshot::channel();
        let (release, wait_release) = oneshot::channel();
        let prepare = journal.prepare;
        journal.prepare = Box::pin(async move {
            prepare.await?;
            let _ = prepared.send(());
            wait_release.await?;
            Ok(())
        });

        let guard = transport.hold_handoff().await;
        let deliver = async {
            let result = transport.open_turn(&item.session_id, "Must not reach stdin", &[], Some(journal)).await.unwrap();
            drop(guard);
            result
        };
        let read = async {
            if !blocked_writer {
                wait_prepared.await.unwrap();
            }
            let queued = Default::default();
            let sink = Sink::new(|_, _| {});
            match transport.clone() {
                Transport::Fx(session) => session.read_test_stdout(stdout, &item, status, queued, seq.clone(), sink).await,
                Transport::OpenCode(session) => session.read_test_stdout(stdout, &item, status, queued, seq.clone(), sink).await,
                _ => unreachable!(),
            }
        };
        let unblock = async {
            client.wait_for_output_end().await;
            if !blocked_writer {
                release.send(()).unwrap();
            }
        };
        let (delivered, reader, ()) = tokio::time::timeout(Duration::from_secs(10), async {
            tokio::join!(deliver, read, unblock)
        }).await.unwrap();
        assert!(delivered.is_err(), "{harness:?} wrote after EOF");
        reader.unwrap();
        let events = crate::store::list_session_events(&item.session_id).await.unwrap();
        let AgentEventPayload::QueuedTurnHandoffFailed { handoff_id, message_ids: Some(canceled) } =
            &events.last().unwrap().payload else { panic!("missing batch cancellation") };
        assert_eq!(canceled, &message_ids);
        let prepared = events.iter().any(|e| &e.id == handoff_id && matches!(e.payload, AgentEventPayload::QueuedTurnHandoff { .. }));
        assert_eq!(prepared, !blocked_writer);
        if blocked_writer {
            assert!(child.try_wait().unwrap().is_none());
        } else {
            assert!(tokio::time::timeout(Duration::from_secs(5), child.wait()).await.unwrap().unwrap().success());
            assert!(tokio::fs::read(capture).await.unwrap().is_empty());
        }
        let persisted = get_session_index_item(&item.session_id).await.unwrap().unwrap();
        assert_eq!(persisted.finished, Some(true));
        let resume = crate::restart::prompt(&persisted, &cut).await;
        assert!(!resume.contains("dropped message"), "{resume}");
        crate::store::remove_session_fixture(&item.session_id).await.unwrap();
    }

    #[cfg(unix)]
    async fn an_explicit_cut_does_not_resume_a_canceled_handoff(harness: Harness) {
        for previous_closed in [false, true] {
            let (item, _) = running_finish_fixture(harness).await;
            let event = |seq, second, payload| {
                let mut event = AgentEvent::mint(item.session_id.clone(), harness, seq, None, None, payload);
                event.ts = format!("2026-12-08T00:00:{second:02}Z");
                event
            };
            let user = |text: &str, queued| serde_json::from_value(json!({
                "type": "user_message", "text": text, "queued": queued,
            })).unwrap();
            let original = event(0, 0, user("Original request", false));
            let canceled = event(2, 2, user("Canceled batch", true));
            let marked = event(3, 3, AgentEventPayload::QueuedTurnHandoff { message_ids: vec![canceled.id.clone()] });
            let failed = event(5, 5, AgentEventPayload::QueuedTurnHandoffFailed { handoff_id: marked.id.clone(), message_ids: None });
            append_session_event(&item.session_id, original).await.unwrap();
            if previous_closed {
                append_session_event(&item.session_id, event(1, 1, turn_completed())).await.unwrap();
            }
            for entry in [canceled, marked, event(4, 4, user("Later request", false)), failed] {
                append_session_event(&item.session_id, entry).await.unwrap();
            }

            let cut = crate::store::Cut {
                cause: crate::events::CutCause::Update,
                subagents: vec![],
                at: "2026-12-08T00:00:04Z".into(),
                log_end: None,
            };
            crate::store::set_cut(&item.session_id, &cut.at, false, cut.clone(), None).await.unwrap();
            let reopened = get_session_index_item(&item.session_id).await.unwrap().unwrap();
            let prompt = crate::restart::prompt(&reopened, reopened.cut.as_ref().unwrap()).await;
            assert!(!prompt.contains("Canceled batch"), "{harness:?}: {prompt}");
            assert!(!prompt.contains("Later request"), "{harness:?}: {prompt}");
            assert_eq!(prompt.contains("Original request"), harness == Harness::Fx && !previous_closed, "{prompt}");
            crate::store::remove_session_fixture(&item.session_id).await.unwrap();
        }
    }

    /// A live child over `cat`, its tracker as given.
    #[cfg(unix)]
    async fn child_with(manager: &SessionManager, id: &str, tracker: StatusTracker) -> Slot {
        let child = tokio::process::Command::new("cat")
            .stdin(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let slot = manager.slot(id).await;
        *slot.lock().await = Some(lines_session(id, child, tracker));
        slot
    }

    /// A Claude Code session over `child`, whose stdin it takes.
    #[cfg(unix)]
    fn lines_session(id: &str, mut child: Child, tracker: StatusTracker) -> Session {
        let stdin = child.stdin.take().unwrap();
        Session {
            id: id.to_string(),
            child,
            stdin: Transport::Lines(Arc::new(Mutex::new(Some(stdin)))),
            harness: Harness::ClaudeCode,
            model: ModelId::new("m"),
            effort: None,
            permission_mode: ApprovalPolicy::default(),
            launch_stance: ApprovalPolicy::default(),
            fast: false,
            seq: Default::default(),
            status: Arc::new(Mutex::new(tracker)),
            pending_permissions: Default::default(),
            queued: Default::default(),
        }
    }

    /// A Claude Code child is let go, never killed (#161). Idle, its stdin is
    /// closed and it exits by itself; mid-turn it is sent `SIGTERM` at once,
    /// which it can handle. Each child writes down which it saw, and neither
    /// waits out a grace.
    #[tokio::test]
    #[cfg(unix)]
    async fn a_claude_child_is_let_go_rather_than_killed() {
        use tokio::io::{AsyncBufReadExt, BufReader};
        let cases = [
            (false, "cat >/dev/null; echo eof > \"$1\"", "eof"),
            (true, "while :; do sleep 0.05; done", "term"),
        ];
        for (running, body, saw) in cases {
            let note = std::env::temp_dir().join(format!("wain-kill-{}-{running}", std::process::id()));
            let script = format!("trap 'echo term > \"$1\"; exit 0' TERM; echo ready; {body}");
            let mut child = tokio::process::Command::new("/bin/sh")
                .args(["-c", &script, "sh", &note.to_string_lossy()])
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .spawn()
                .unwrap();
            // A `SIGTERM` landing before the trap is set kills `sh` outright
            // and leaves no note, so nothing is sent until it says it is set.
            let mut ready = String::new();
            BufReader::new(child.stdout.take().unwrap()).read_line(&mut ready).await.unwrap();
            assert_eq!(ready.trim(), "ready");
            let mut tracker = StatusTracker::default();
            if running {
                tracker.on_send();
            }

            let started = Instant::now();
            lines_session("s", child, tracker).kill().await.unwrap();

            assert!(started.elapsed() < Duration::from_secs(2), "{saw}: {:?}", started.elapsed());
            assert_eq!(std::fs::read_to_string(&note).unwrap().trim(), saw);
            std::fs::remove_file(&note).unwrap();
        }
    }

    /// A write to a pipe the kill has closed says so, rather than reaching a
    /// child on its way out.
    #[tokio::test]
    async fn a_closed_pipe_refuses_the_write() {
        let pipe: LinePipe = Arc::new(Mutex::new(None));
        let err = write_line(&pipe, &json!({"type": "user"})).await.unwrap_err();
        assert!(err.to_string().contains("shutting down"), "{err:#}");
    }

    /// The device tag reaches the agent after the prompt and never the logged
    /// event, and is left off a relay, a slash command and an unknown device.
    #[tokio::test]
    #[cfg(unix)]
    async fn the_device_tag_reaches_the_agent_and_not_the_transcript() {
        use tokio::io::{AsyncBufReadExt, BufReader};
        let mut child = tokio::process::Command::new("cat")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let transport = Transport::Lines(Arc::new(Mutex::new(Some(child.stdin.take().unwrap()))));
        let mut echoed = BufReader::new(child.stdout.take().unwrap()).lines();
        let logged = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let sink = {
            let logged = logged.clone();
            Sink::new(move |_, event| logged.lock().unwrap().extend(event["payload"]["text"].as_str().map(String::from)))
        };
        let id = format!("device-tag-{}", Uuid::now_v7());
        let seq = Arc::new(AtomicU64::new(0));
        let relay = MessageSender { session_id: "t".into(), title: "T".into(), ..Default::default() };
        let on = |device| Some(Origin { device, time: None });
        let timed = Some(Origin { device: Device::Iphone, time: Some("14:32".into()) });
        let sends = [
            ("hi", None, on(Device::Iphone), "hi\n\n[sent from iPhone]"),
            ("hi", None, on(Device::Mac), "hi\n\n[sent from Mac app]"),
            ("hi", None, timed, "hi\n\n[sent from iPhone, 14:32]"),
            ("done", Some(relay), on(Device::Android), "done"),
            ("/compact", None, on(Device::Island), "/compact"),
            ("hi", None, on(Device::Other), "hi"),
            ("hi", None, None, "hi"),
        ];
        for (prompt, from, origin, given) in sends {
            deliver_prompt(
                &id, Harness::ClaudeCode, prompt, &[], &[], None, false, None,
                crate::harness::pi::Delivery::WhenIdle, true, from, origin, &seq, &transport, &sink,
            )
            .await
            .unwrap();
            let line: serde_json::Value = serde_json::from_str(&echoed.next_line().await.unwrap().unwrap()).unwrap();
            assert_eq!(line["message"]["content"], given);
            assert_eq!(logged.lock().unwrap().last().unwrap(), prompt, "the transcript keeps the text as typed");
        }
        let log = crate::store::get_home_app_dir().await.unwrap().join("sessions").join(format!("{id}.jsonl"));
        assert!(!std::fs::read_to_string(&log).unwrap().contains("sent from"));
        let _ = std::fs::remove_file(log);
    }

    /// A prompt an extension swallows draws its note instead of an empty
    /// turn, counts as nothing delivered, and a queued `/compact` comes back
    /// as the pending compaction rather than vanishing into the batch
    /// (#532). Pi is `cat` with a pump answering its prompt requests the way
    /// an extension-handled prompt is answered.
    #[tokio::test]
    #[cfg(unix)]
    async fn a_handled_prompt_says_so_and_a_queued_compact_stays_pending() {
        use tokio::io::{AsyncBufReadExt, BufReader};

        let mut child = tokio::process::Command::new("cat")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let client = crate::harness::pi::rpc::PiClient::new(child.stdin.take().unwrap());
        let pump_client = client.clone();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let pump = tokio::spawn(async move {
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(request) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
                let Some(id) = request["id"].as_str() else { continue };
                let command = request["type"].as_str().unwrap_or_default();
                let answered = format!(
                    r#"{{"id":"{id}","type":"response","command":"{command}","success":true,"data":{{"disposition":"handled"}}}}"#
                );
                pump_client.accept(&answered).await;
            }
        });

        let shown = Arc::new(std::sync::Mutex::new(Vec::<serde_json::Value>::new()));
        let sink = {
            let shown = shown.clone();
            Sink::new(move |_, event| shown.lock().unwrap().push(event))
        };
        let transport = Transport::Pi(client);
        let id = format!("handled-{}", Uuid::now_v7());
        let seq = Arc::new(AtomicU64::new(0));
        let queued = |text: &str| QueuedMessage {
            id: Uuid::now_v7().to_string(),
            session_id: id.clone(),
            text: text.to_string(),
            attachment_paths: Vec::new(),
            from: None,
            issues: Vec::new(),
            hidden: false,
            origin: None,
        };

        let mut delivered = 0;
        let pending = deliver_batch(
            vec![queued("continue")],
            &id,
            Harness::Pi,
            &seq,
            &transport,
            None,
            &sink,
            &mut delivered,
        )
        .await;
        assert_eq!(delivered, 0, "a handled prompt opens no turn to register");
        assert!(pending.is_none());
        let noted = shown
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["payload"]["type"] == "notice" && e["payload"]["text"].as_str().is_some_and(|t| t.contains("handled this message")));
        assert!(noted, "the swallowed prompt says so: {:?}", shown.lock().unwrap());

        let mut delivered = 0;
        let pending = deliver_batch(
            vec![queued("/compact")],
            &id,
            Harness::Pi,
            &seq,
            &transport,
            None,
            &sink,
            &mut delivered,
        )
        .await;
        assert_eq!(delivered, 1);
        assert!(pending.is_some(), "the queued /compact is pi's to run, not the batch's");

        pump.abort();
        let log = crate::store::get_home_app_dir().await.unwrap().join("sessions").join(format!("{id}.jsonl"));
        let _ = std::fs::remove_file(log);
    }

    /// A queued pi `/compact` is held out of tool-boundary flushes and runs
    /// at the turn's end (#532): flushing it mid-turn would compact beside
    /// the live run and close a turn pi is still working on.
    #[tokio::test]
    #[cfg(unix)]
    async fn a_queued_compact_waits_for_the_turns_end_not_a_tool_boundary() {
        use tokio::io::{AsyncBufReadExt, BufReader};

        let mut child = tokio::process::Command::new("cat")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let client = crate::harness::pi::rpc::PiClient::new(child.stdin.take().unwrap());
        let pump_client = client.clone();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let pump = tokio::spawn(async move {
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(request) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
                let Some(id) = request["id"].as_str() else { continue };
                let command = request["type"].as_str().unwrap_or_default();
                let answered = format!(
                    r#"{{"id":"{id}","type":"response","command":"{command}","success":true,"data":{{}}}}"#
                );
                pump_client.accept(&answered).await;
            }
        });

        let shown = Arc::new(std::sync::Mutex::new(Vec::<serde_json::Value>::new()));
        let sink = {
            let shown = shown.clone();
            Sink::new(move |_, event| shown.lock().unwrap().push(event))
        };
        let transport = Transport::Pi(client);
        let id = format!("hold-compact-{}", Uuid::now_v7());
        let seq = Arc::new(AtomicU64::new(0));
        let status = Arc::new(Mutex::new(StatusTracker::default()));
        status.lock().await.on_send();
        assert!(status.lock().await.turn_in_flight());

        let queued: QueuedMessages = Arc::new(Mutex::new(vec![QueuedMessage {
            id: Uuid::now_v7().to_string(),
            session_id: id.clone(),
            text: "/compact".to_string(),
            attachment_paths: Vec::new(),
            from: None,
            issues: Vec::new(),
            hidden: false,
            origin: None,
        }]));
        let bubbles = |shown: &Arc<std::sync::Mutex<Vec<serde_json::Value>>>| {
            shown
                .lock()
                .unwrap()
                .iter()
                .filter(|e| e["payload"]["type"] == "user_message" && e["payload"]["text"] == "/compact")
                .count()
        };

        flush_queued_admitted(&id, Harness::Pi, &queued, &seq, &transport, &status, None, None, &sink).await;
        assert_eq!(queued.lock().await.len(), 1, "the /compact stays queued mid-turn");
        assert_eq!(bubbles(&shown), 0, "and nothing reaches pi at the tool boundary");

        status.lock().await.on_event(&AgentEventPayload::TurnCompleted {
            status: TurnStatus::Success,
            stop_reason: None,
            final_text: None,
            usage: None,
            duration_ms: None,
            head: None,
            auth_failed: false,
        });
        flush_queued_admitted(&id, Harness::Pi, &queued, &seq, &transport, &status, None, None, &sink).await;
        assert!(queued.lock().await.is_empty(), "the turn's end flushes it");
        assert_eq!(bubbles(&shown), 1, "and its bubble lands with that flush");

        // A prompt queued after the `/compact` in one batch waits behind
        // it too: sent beside the compaction, its turn would be closed by
        // the compaction's synthetic end while pi is still running it.
        let idle = Arc::new(Mutex::new(StatusTracker::default()));
        {
            let mut held = queued.lock().await;
            held.push(QueuedMessage {
                id: Uuid::now_v7().to_string(),
                session_id: id.clone(),
                text: "/compact".to_string(),
                attachment_paths: Vec::new(),
                from: None,
                issues: Vec::new(),
                hidden: false,
                origin: None,
            });
            held.push(QueuedMessage {
                id: Uuid::now_v7().to_string(),
                session_id: id.clone(),
                text: "after".to_string(),
                attachment_paths: Vec::new(),
                from: None,
                issues: Vec::new(),
                hidden: false,
                origin: None,
            });
        }
        flush_queued_admitted(&id, Harness::Pi, &queued, &seq, &transport, &idle, None, None, &sink).await;
        assert_eq!(bubbles(&shown), 2, "the /compact itself flushes");
        let waiting = queued.lock().await;
        assert_eq!(waiting.len(), 1, "the prompt behind it stays queued for the compaction's close");
        assert_eq!(waiting[0].text, "after");
        drop(waiting);
        let after_bubbles = shown
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e["payload"]["type"] == "user_message" && e["payload"]["text"] == "after")
            .count();
        assert_eq!(after_bubbles, 0, "and never reaches pi beside the compaction");

        // A prompt queued *before* the `/compact` goes out alone: delivered
        // together, its run would start beside the compaction. Its turn's
        // close flushes the `/compact` next, now leading the batch.
        queued.lock().await.clear();
        for text in ["A", "/compact"] {
            queued.lock().await.push(QueuedMessage {
                id: Uuid::now_v7().to_string(),
                session_id: id.clone(),
                text: text.to_string(),
                attachment_paths: Vec::new(),
                from: None,
                issues: Vec::new(),
                hidden: false,
                origin: None,
            });
        }
        let idle = Arc::new(Mutex::new(StatusTracker::default()));
        flush_queued_admitted(&id, Harness::Pi, &queued, &seq, &transport, &idle, None, None, &sink).await;
        assert_eq!(bubbles(&shown), 2, "the /compact is not reached in the prefix's batch");
        let waiting = queued.lock().await;
        assert_eq!(waiting.len(), 1, "it stays queued, now leading");
        assert_eq!(waiting[0].text, "/compact");
        drop(waiting);
        let a_bubbles = shown
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e["payload"]["type"] == "user_message" && e["payload"]["text"] == "A")
            .count();
        assert_eq!(a_bubbles, 1, "the prefix went out alone");

        pump.abort();
        let log = crate::store::get_home_app_dir().await.unwrap().join("sessions").join(format!("{id}.jsonl"));
        let _ = std::fs::remove_file(log);
    }

    #[test]
    fn a_device_from_a_newer_client_is_no_device() {
        assert_eq!(serde_json::from_value::<Device>(json!("iphone")).unwrap(), Device::Iphone);
        assert_eq!(Origin { device: Device::Ipad, time: None }.tag().unwrap(), "[sent from iPad]");
        assert_eq!(serde_json::from_value::<Device>(json!("vision_pro")).unwrap(), Device::Other);
        assert_eq!(Origin { device: Device::Other, time: None }.tag(), None);
    }

    /// The reader's own wall clock, and their date only where it is not the
    /// harness's.
    #[test]
    fn a_bot_chat_tag_carries_the_readers_time() {
        let today = chrono::NaiveDate::from_ymd_opt(2026, 11, 24).unwrap();
        let at = |sent| Origin::new(Device::Mac, Some(sent), today).tag().unwrap();
        assert_eq!(at("2026-11-24T14:32:10+05:45"), "[sent from Mac app, 14:32]");
        assert_eq!(at("2026-11-25T09:10:00-08:00"), "[sent from Mac app, Nov 25 09:10]");
        assert_eq!(Origin::new(Device::Mac, Some("soon"), today).tag().unwrap(), "[sent from Mac app]");
    }

    /// A task's report waits in the bot's queue unseen: no client draws it,
    /// and Esc takes back the reader's own prompt from under it.
    #[tokio::test]
    #[cfg(unix)]
    async fn a_relayed_message_is_held_but_never_shown_or_cancelled() {
        let manager = SessionManager::default();
        let slot = child_with(&manager, "bot", StatusTracker::default()).await;
        let shown = Arc::new(std::sync::Mutex::new(Vec::<serde_json::Value>::new()));
        let sink = {
            let shown = shown.clone();
            Sink::new(move |_, payload| shown.lock().unwrap().push(payload["queued"].clone()))
        };
        let guard = slot.lock().await;
        let session = guard.as_ref().unwrap();
        let report = MessageSender { session_id: "t".into(), title: "T".into(), machine: None, bot_id: None, routine: None, ..Default::default() };
        session.queue_msg("mine", &[], &[], None, None, &sink).await.unwrap();
        session.queue_msg("done", &[], &[], Some(report), None, &sink).await.unwrap();

        let last = shown.lock().unwrap().last().unwrap().clone();
        assert_eq!(last.as_array().unwrap().len(), 1);
        assert_eq!(last[0]["text"], "mine");

        assert_eq!(session.cancel_queued(&sink).await.unwrap().text, "mine");
        assert!(session.cancel_queued(&sink).await.is_none());
        assert_eq!(session.queued.lock().await[0].text, "done", "the report still reaches the bot");
        assert_eq!(shown.lock().unwrap().last().unwrap(), &serde_json::json!([]));
    }

    /// A restart's queue comes back as it stood (#165): a far ask keeps its
    /// id, Wain's own prompt stays Wain's, a far task's report is left for its
    /// server to hand again, and a settled session's file goes. Esc still takes
    /// the reader's prompt back before any child holds it, and the next child's
    /// flush sends the rest in order, the file gone before the first is out.
    #[tokio::test]
    #[cfg(unix)]
    async fn a_queue_outlives_a_restart() {
        use tokio::io::{AsyncBufReadExt, BufReader};
        let home = std::env::temp_dir().join(format!("wain-queue-{}", Uuid::new_v4().simple()));
        let id = format!("kept-{}", Uuid::now_v7());
        let gone = format!("gone-{}", Uuid::now_v7());
        let live: std::collections::HashSet<String> = [id.clone()].into();
        let shown = Arc::new(std::sync::Mutex::new(Vec::<serde_json::Value>::new()));
        let sink = {
            let shown = shown.clone();
            Sink::new(move |name, payload| {
                if name == "queue_changed" {
                    shown.lock().unwrap().push(payload);
                }
            })
        };
        restore_queues(&home, &live, &sink);
        let dir = home.join("queued");
        let file = |id: &str| dir.join(format!("{id}.json"));

        let manager = SessionManager::default();
        let slot = child_with(&manager, &id, StatusTracker::default()).await;
        {
            let guard = slot.lock().await;
            let s = guard.as_ref().unwrap();
            let ask = MessageSender {
                session_id: "a".into(),
                title: "Ops".into(),
                bot_id: Some("ops".into()),
                ask: Some(true),
                ask_id: Some("q1".into()),
                ..Default::default()
            };
            let report = MessageSender { session_id: "t".into(), title: "T".into(), report: Some("r1".into()), ..Default::default() };
            s.queue_msg("first", &[], &[], None, None, &sink).await.unwrap();
            s.queue_msg("asked", &[], &[], Some(ask), None, &sink).await.unwrap();
            s.queue_msg("far report", &[], &[], Some(report), None, &sink).await.unwrap();
            crate::bots::mark_wain_prompt(&id, "[Wain: x]");
            s.queue_msg("[Wain: x]", &[], &[], None, None, &sink).await.unwrap();
            s.queue_msg("second", &[], &[], None, None, &sink).await.unwrap();
        }
        let kept: Vec<serde_json::Value> = serde_json::from_slice(&std::fs::read(file(&id)).unwrap()).unwrap();
        assert_eq!(kept.len(), 4, "the far report is left out");
        std::fs::write(file(&gone), "[]").unwrap();

        // The server goes, and its memory with it.
        slot.lock().await.take();
        assert!(crate::bots::take_wain_prompt(&id, "[Wain: x]"));

        assert_eq!(restore_queues(&home, &live, &sink), ["q1"]);
        assert!(!file(&gone).exists(), "a session gone or settled has its queue dropped");
        assert!(crate::bots::is_wain_prompt(&id, "[Wain: x]"), "Wain's own prompt still logs as one");
        let drawn = shown.lock().unwrap().iter().rev().find(|e| e["sessionId"] == id.as_str()).cloned().unwrap();
        let texts: Vec<&str> = drawn["queued"].as_array().unwrap().iter().map(|m| m["text"].as_str().unwrap()).collect();
        assert_eq!(texts, ["first", "second"], "shown queued again, as the reader typed them");

        assert_eq!(manager.cancel_queued(&id, &sink).await.unwrap().text, "second");
        let kept: Vec<serde_json::Value> = serde_json::from_slice(&std::fs::read(file(&id)).unwrap()).unwrap();
        assert_eq!(kept.len(), 3, "the cancel is kept too");

        let restored = take_restored(&id);
        assert_eq!(restored[1].from.as_ref().unwrap().ask_id.as_deref(), Some("q1"));
        let mut child = tokio::process::Command::new("cat")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let transport = Transport::Lines(Arc::new(Mutex::new(Some(child.stdin.take().unwrap()))));
        let mut echoed = BufReader::new(child.stdout.take().unwrap()).lines();
        let queued: QueuedMessages = Arc::new(Mutex::new(restored));
        let status = Arc::new(Mutex::new(StatusTracker::default()));
        let seq = Arc::new(AtomicU64::new(0));
        flush_queued(&id, Harness::ClaudeCode, &queued, &seq, &transport, &status, Some("tree".into()), None, &sink).await;
        assert!(!file(&id).exists());
        for text in ["first", "asked", "[Wain: x]"] {
            let line: serde_json::Value = serde_json::from_str(&echoed.next_line().await.unwrap().unwrap()).unwrap();
            assert_eq!(line["message"]["content"], text);
        }
        assert_eq!(crate::bots::talk::take_asks(&id)[0].remote.as_deref(), Some("q1"), "the far ask is armed");

        let log = crate::store::get_home_app_dir().await.unwrap().join("sessions").join(format!("{id}.jsonl"));
        let logged = std::fs::read_to_string(&log).unwrap();
        assert_eq!(logged.lines().filter(|l| l.contains("\"kickoff\":true")).count(), 1);
        let baselines: Vec<serde_json::Value> = logged
            .lines()
            .map(|l| serde_json::from_str::<serde_json::Value>(l).unwrap()["payload"]["baseline"].clone())
            .collect();
        assert_eq!(baselines, [serde_json::json!("tree"), serde_json::Value::Null, serde_json::Value::Null], "a fresh turn's first prompt alone");
        let _ = std::fs::remove_file(log);
        let _ = std::fs::remove_dir_all(home);
    }

    /// The send path read the turn as running, then awaited long enough for it
    /// to end and flush an empty queue. Queued now, the prompt would wait on a
    /// boundary already past, so the re-read under the lock must refuse it and
    /// leave the queue empty for the direct send. While the turn still runs it
    /// queues, and the turn-end flush that follows drains it.
    #[tokio::test]
    #[cfg(unix)]
    async fn a_prompt_is_never_queued_behind_a_turn_that_ended() {
        let manager = SessionManager::default();
        let mut running = StatusTracker::default();
        running.on_send();
        let slot = child_with(&manager, "s", running).await;
        let sink = Sink::new(|_, _| {});
        let guard = slot.lock().await;
        let session = guard.as_ref().unwrap();

        let stale = session.status.lock().await.turn_in_flight();
        assert!(stale, "the send's first read sees the turn running");
        assert!(session.queue_if_in_flight("early", &[], &[], None, None, &sink).await.unwrap().is_some());
        assert_eq!(session.queued.lock().await.len(), 1, "held for the turn-end flush");
        session.queued.lock().await.clear();

        session.status.lock().await.on_event(&turn_completed());
        assert!(session.queue_if_in_flight("late", &[], &[], None, None, &sink).await.unwrap().is_none());
        assert!(session.queued.lock().await.is_empty(), "nothing left for a flush that already ran");
    }

    /// A tool starting flushes from the read loop while a send that saw the
    /// tool flushes too. The second batch waits for the first, so the agent
    /// gets the prompts in the order they were sent, never P1, P3, P2.
    #[tokio::test]
    #[cfg(unix)]
    async fn two_flushes_at_once_deliver_in_the_order_sent() {
        use std::time::Duration;
        use tokio::io::{AsyncBufReadExt, BufReader};
        let mut child = tokio::process::Command::new("cat")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let pipe = Arc::new(Mutex::new(Some(child.stdin.take().unwrap())));
        let transport = Transport::Lines(pipe.clone());
        let mut echoed = BufReader::new(child.stdout.take().unwrap()).lines();
        let id = format!("flush-order-{}", Uuid::now_v7());
        let seq = Arc::new(AtomicU64::new(0));
        let queued: QueuedMessages = Default::default();
        let status = Arc::new(Mutex::new(StatusTracker::default()));
        let held = |text: &str| QueuedMessage {
            id: text.into(),
            session_id: id.clone(),
            text: text.into(),
            attachment_paths: Vec::new(),
            from: None,
            issues: Vec::new(),
            hidden: false,
            origin: None,
        };
        let flush = || {
            let (id, queued, seq, transport, status) =
                (id.clone(), queued.clone(), seq.clone(), transport.clone(), status.clone());
            tokio::spawn(async move {
                let sink = Sink::new(|_, _| {});
                flush_queued(&id, Harness::ClaudeCode, &queued, &seq, &transport, &status, None, None, &sink).await;
            })
        };
        queued.lock().await.extend([held("P1"), held("P2")]);

        // The pipe held, so the first flush stops on P1 with P2 still in hand
        // when the send queues P3 and flushes it.
        let writing = pipe.lock().await;
        let first = flush();
        tokio::time::sleep(Duration::from_millis(200)).await;
        queued.lock().await.push(held("P3"));
        let second = flush();
        tokio::time::sleep(Duration::from_millis(200)).await;
        drop(writing);
        first.await.unwrap();
        second.await.unwrap();

        let mut got = Vec::new();
        for _ in 0..3 {
            let line: serde_json::Value = serde_json::from_str(&echoed.next_line().await.unwrap().unwrap()).unwrap();
            got.push(line["message"]["content"].as_str().unwrap().to_string());
        }
        assert_eq!(got, ["P1", "P2", "P3"]);
        assert!(FLUSHING.lock().unwrap().get(&id).is_none(), "the flush lock outlived its flushes");
        let log = crate::store::get_home_app_dir().await.unwrap().join("sessions").join(format!("{id}.jsonl"));
        let _ = std::fs::remove_file(log);
    }

    /// A live `cat` child whose turn just ended with P1 and P2 still queued
    /// behind it, the pipe held so a flush of them stops on P1, and what it
    /// echoes back.
    #[cfg(unix)]
    async fn turn_end_with_queue(
        manager: &SessionManager,
        id: &str,
    ) -> (Slot, tokio::sync::OwnedMutexGuard<Option<tokio::process::ChildStdin>>, tokio::io::Lines<tokio::io::BufReader<tokio::process::ChildStdout>>) {
        use tokio::io::AsyncBufReadExt;
        let mut child = tokio::process::Command::new("cat")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let pipe = Arc::new(Mutex::new(Some(child.stdin.take().unwrap())));
        let echoed = tokio::io::BufReader::new(child.stdout.take().unwrap()).lines();
        let mut ended = StatusTracker::default();
        ended.on_send();
        ended.on_event(&turn_completed());
        let slot = manager.slot(id).await;
        let sink = Sink::new(|_, _| {});
        let session = Session {
            id: id.to_string(),
            child,
            stdin: Transport::Lines(pipe.clone()),
            harness: Harness::ClaudeCode,
            model: ModelId::new("m"),
            effort: None,
            permission_mode: ApprovalPolicy::default(),
            launch_stance: ApprovalPolicy::default(),
            fast: false,
            seq: Default::default(),
            status: Arc::new(Mutex::new(ended)),
            pending_permissions: Default::default(),
            queued: Default::default(),
        };
        session.queue_msg("P1", &[], &[], None, None, &sink).await.unwrap();
        session.queue_msg("P2", &[], &[], None, None, &sink).await.unwrap();
        *slot.lock().await = Some(session);
        (slot, pipe.lock_owned().await, echoed)
    }

    /// The turn-end flush of the queue, as `ingest` runs it, off the slot lock.
    #[cfg(unix)]
    async fn flush_from_reader(slot: &Slot) -> tokio::task::JoinHandle<()> {
        let (id, queued, seq, transport, status) = {
            let guard = slot.lock().await;
            let s = guard.as_ref().unwrap();
            (s.id.clone(), s.queued.clone(), s.seq.clone(), s.stdin.clone(), s.status.clone())
        };
        tokio::spawn(async move {
            flush_queued(&id, Harness::ClaudeCode, &queued, &seq, &transport, &status, None, None, &Sink::new(|_, _| {})).await;
        })
    }

    /// A turn reads closed before its flush has written what was queued
    /// behind it. A send in that gap goes direct, and must still land after
    /// the queue, whether or not the flush has taken it yet.
    #[tokio::test]
    #[cfg(unix)]
    async fn a_send_at_a_turns_end_waits_behind_its_queue() {
        use std::time::Duration;
        for flush_first in [true, false] {
            let manager = SessionManager::default();
            let id = format!("turn-end-send-{}", Uuid::now_v7());
            let (slot, writing, mut echoed) = turn_end_with_queue(&manager, &id).await;
            let flush = match flush_first {
                true => Some(flush_from_reader(&slot).await),
                false => None,
            };
            tokio::time::sleep(Duration::from_millis(100)).await;
            let send = tokio::spawn({
                let slot = slot.clone();
                async move {
                    let mut guard = slot.lock().await;
                    let sink = Sink::new(|_, _| {});
                    guard.as_mut().unwrap().send_msg("P3", &[], &[], None, None, None, &sink).await.unwrap();
                }
            });
            tokio::time::sleep(Duration::from_millis(100)).await;
            drop(writing);
            send.await.unwrap();
            if let Some(flush) = flush {
                flush.await.unwrap();
            }
            let mut got = Vec::new();
            for _ in 0..3 {
                let line: serde_json::Value = serde_json::from_str(&echoed.next_line().await.unwrap().unwrap()).unwrap();
                got.push(line["message"]["content"].as_str().unwrap().to_string());
            }
            assert_eq!(got, ["P1", "P2", "P3"], "flush first: {flush_first}");
            let log = crate::store::get_home_app_dir().await.unwrap().join("sessions").join(format!("{id}.jsonl"));
            let _ = std::fs::remove_file(log);
        }
    }

    /// A read loop's flush with nothing queued never waits on the flush lock: a
    /// direct send holds it while that same loop reads the answer.
    #[tokio::test]
    #[cfg(unix)]
    async fn an_empty_flush_never_waits_on_a_send() {
        let id = format!("empty-flush-{}", Uuid::now_v7());
        let flushing = FlushLock::of(&id);
        let _sending = flushing.lock.lock().await;
        let mut child = tokio::process::Command::new("cat")
            .stdin(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let transport = Transport::Lines(Arc::new(Mutex::new(Some(child.stdin.take().unwrap()))));
        let (queued, seq, status) = (QueuedMessages::default(), Arc::default(), Arc::default());
        let sink = Sink::new(|_, _| {});
        let flush = flush_queued(&id, Harness::ClaudeCode, &queued, &seq, &transport, &status, None, None, &sink);
        let waited = tokio::time::timeout(std::time::Duration::from_millis(200), flush).await;
        assert!(waited.is_ok(), "the reader waited on a send that waits on the reader");
    }

    /// A settle in the gap between a turn closing and its flush opening the
    /// next turn from the queue: refused while the prompts wait, and after the
    /// flush has them, waits it out and refuses the turn it opened.
    #[tokio::test]
    #[cfg(unix)]
    async fn a_settle_at_a_turns_end_refuses_the_queued_turn() {
        use std::time::Duration;
        let manager = SessionManager::default();
        let id = format!("turn-end-settle-{}", Uuid::now_v7());
        let (slot, writing, _echoed) = turn_end_with_queue(&manager, &id).await;
        assert!(manager.lock_idle(&id).await.is_err(), "settled over prompts about to open a turn");

        let flush = flush_from_reader(&slot).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        let settle = tokio::time::timeout(Duration::from_millis(200), manager.lock_idle(&id)).await;
        assert!(settle.is_err(), "judged idle while a flush was opening a turn");
        drop(writing);
        flush.await.unwrap();
        assert!(manager.lock_idle(&id).await.is_err(), "settled over the turn the flush opened");
        let log = crate::store::get_home_app_dir().await.unwrap().join("sessions").join(format!("{id}.jsonl"));
        let _ = std::fs::remove_file(log);
    }

    /// A send that finds the child dead drops it from the slot, and what was
    /// queued behind its turn is drawn as sent and failed rather than going
    /// with the `Session`, never logged and pending for good.
    #[tokio::test]
    #[cfg(unix)]
    async fn a_dead_childs_queue_is_stranded_when_a_send_replaces_it() {
        let manager = SessionManager::default();
        let id = format!("dead-queue-{}", Uuid::now_v7());
        let mut running = StatusTracker::default();
        running.on_send();
        let slot = child_with(&manager, &id, running).await;
        let shown = Arc::new(std::sync::Mutex::new(Vec::<serde_json::Value>::new()));
        let sink = {
            let shown = shown.clone();
            Sink::new(move |_, payload| shown.lock().unwrap().push(payload.clone()))
        };
        let mut guard = slot.lock().await;
        let session = guard.as_mut().unwrap();
        session.queue_msg("P1", &[], &[], None, None, &sink).await.unwrap();
        session.child.kill().await.unwrap();

        drop_exited(&mut guard, &sink).await;
        assert!(guard.is_none(), "the dead child stayed in the slot");
        let shown = shown.lock().unwrap().clone();
        let of = |kind: &str| shown.iter().filter(|e| e["payload"]["type"] == kind).cloned().collect::<Vec<_>>();
        assert_eq!(of("user_message").len(), 1, "{shown:?}");
        assert_eq!(of("user_message")[0]["payload"]["text"], "P1");
        assert_eq!(of("error").len(), 1, "nothing said the prompt was lost: {shown:?}");
        assert_eq!(shown.iter().filter_map(|e| e.get("queued")).last(), Some(&serde_json::json!([])), "still drawn as pending");
        let log = crate::store::get_home_app_dir().await.unwrap().join("sessions").join(format!("{id}.jsonl"));
        let _ = std::fs::remove_file(log);
    }

    /// A settle takes the session's lock only between turns, and keeps it for
    /// its flag write, so a send cannot start a turn the settle then kills.
    #[tokio::test]
    #[cfg(unix)]
    async fn a_settle_refuses_a_turn_and_holds_off_a_send() {
        let manager = SessionManager::default();
        let mut running = StatusTracker::default();
        running.on_send();
        let slot = child_with(&manager, "s", running).await;
        let refused = manager.lock_idle("s").await.err().expect("settled over a running turn");
        assert!(refused.to_string().contains("mid-turn"), "{refused}");

        slot.lock().await.as_ref().unwrap().status.lock().await.on_event(&turn_completed());
        let settling = manager.lock_idle("s").await.expect("an idle session settles");
        assert!(slot.try_lock().is_err(), "a send could take the session under the settle");
        drop(settling);
        assert!(manager.lock_idle("never-ran").await.is_ok(), "a session with no child settles");
    }

    /// A settled row refuses the send read under the session's lock, as a
    /// moved one does; an open one, or none, sends.
    #[test]
    fn a_settled_task_takes_no_send() {
        let row = |archived: bool, harness: &str| -> SessionIndexItem {
            serde_json::from_value(serde_json::json!({
                "sessionId": "s", "harness": harness, "cwd": "/p", "projectPath": "/p",
                "title": "s", "status": "idle", "created": "2026-01-01T00:00:00Z",
                "modified": "2026-01-01T00:00:00Z", "archived": archived, "pinned": false,
            }))
            .unwrap()
        };
        let settled = refuse_send(Some(&row(true, "claude_code")), Harness::ClaudeCode).unwrap_err();
        assert_eq!(settled.to_string(), "This task is settled. Unsettle it to send.");
        assert!(refuse_send(Some(&row(false, "codex")), Harness::ClaudeCode).unwrap_err().to_string().contains("moved"));
        assert!(refuse_send(Some(&row(false, "claude_code")), Harness::ClaudeCode).is_ok());
        assert!(refuse_send(None, Harness::ClaudeCode).is_ok());
    }

    /// Only a child with nothing running and nothing waiting on it is stopped,
    /// and its slot left empty for the next send to resume into.
    #[tokio::test]
    #[cfg(unix)]
    async fn the_idle_sweep_stops_only_a_quiet_child() {
        let manager = SessionManager::default();
        let done = || {
            let mut tracker = StatusTracker::default();
            tracker.on_send();
            tracker.on_event(&turn_completed());
            tracker
        };
        let idle = child_with(&manager, "idle", done()).await;
        let mut with_task = done();
        with_task.on_event(&AgentEventPayload::BackgroundTasksChanged {
            tasks: vec![crate::events::BackgroundTask {
                task_id: "b1".to_string(),
                task_type: "local_bash".to_string(),
                description: "pnpm dev".to_string(),
            }],
        });
        let tasked = child_with(&manager, "tasked", with_task).await;
        let mut running = StatusTracker::default();
        running.on_send();
        let running = child_with(&manager, "running", running).await;
        let sending = child_with(&manager, "sending", done()).await;
        let _held = sending.try_lock().unwrap();
        let carded = child_with(&manager, "carded", done()).await;
        carded.lock().await.as_ref().unwrap().pending_permissions.lock().unwrap().insert(
            "r1".to_string(),
            crate::harness::claude_code::permissions::PendingRequest {
                tool_use_id: "t1".to_string(),
                tool_name: "Write".to_string(),
                input: serde_json::Value::Null,
                options: HashMap::new(),
                reply: crate::harness::claude_code::permissions::Reply::Control,
            },
        );
        let queued = child_with(&manager, "queued", done()).await;
        queued.lock().await.as_ref().unwrap().queued.lock().await.push(QueuedMessage {
            id: "q1".to_string(),
            session_id: "queued".to_string(),
            text: "next".to_string(),
            attachment_paths: vec![],
            from: None,
            issues: vec![],
            hidden: false,
            origin: None,
        });

        manager.reap_idle(Instant::now()).await;
        assert!(idle.lock().await.is_some(), "not idle long enough yet");

        manager.reap_idle(Instant::now() + IDLE_LIMIT).await;
        assert!(idle.lock().await.is_none());
        assert!(tasked.lock().await.is_some(), "a dev server keeps its child");
        assert!(running.lock().await.is_some(), "a turn in flight keeps its child");
        assert!(carded.lock().await.is_some(), "an open card keeps the only child that can answer it");
        assert!(queued.lock().await.is_some(), "a queued prompt keeps its child");
        drop(_held);
        assert!(sending.lock().await.is_some(), "a send holding the slot keeps its child");
    }

    /// The clock restarts when the task set drains, so a session is not stopped
    /// the moment its last background task ends.
    #[test]
    fn idle_counts_from_the_last_thing_that_ran() {
        let mut tracker = StatusTracker::default();
        assert_eq!(tracker.idle_for(Instant::now()), None, "never sent to");
        tracker.on_send();
        assert_eq!(tracker.idle_for(Instant::now()), None, "turn running");
        tracker.on_event(&AgentEventPayload::BackgroundTasksChanged {
            tasks: vec![crate::events::BackgroundTask {
                task_id: "b1".to_string(),
                task_type: "local_bash".to_string(),
                description: "sleep 300".to_string(),
            }],
        });
        tracker.on_event(&turn_completed());
        assert_eq!(tracker.idle_for(Instant::now()), None, "task running");
        let drained = Instant::now();
        tracker.on_event(&AgentEventPayload::BackgroundTasksChanged { tasks: vec![] });
        let idle = tracker.idle_for(drained + Duration::from_secs(60)).unwrap();
        assert!(idle <= Duration::from_secs(60));
    }

    /// Drives the real capture through the counter that decides whether a
    /// prompt is written now or held. Two things have to hold across it: a call
    /// in flight is visible while it runs, and nothing is left in flight once
    /// the turns are over — a counter that drifted up would make every later
    /// prompt skip the queue and lose its cancel window for the rest of the
    /// session.
    #[test]
    fn tool_flight_tracks_calls_and_settles_at_zero() {
        let mut mapper = Mapper::default();
        let mut tracker = StatusTracker::default();
        let mut ever_in_flight = false;

        for line in include_str!("harness/claude_code/fixtures/complex.jsonl")
            .lines()
            .filter(|line| !line.trim().is_empty())
        {
            let Ok(Some(event)) = mapper.map(parser::parse_line(line).unwrap()) else {
                continue;
            };
            // Mirrors `read_stdout`: a subagent's call is not a boundary the CLI
            // injects a queued prompt at, so it must not count.
            if event.subagent.is_none() {
                tracker.note_tool_call(&event.payload);
            }
            ever_in_flight |= tracker.tool_in_flight();
        }

        assert!(ever_in_flight, "the fixture runs main-thread tool calls");
        assert!(
            !tracker.tool_in_flight(),
            "every call is closed by the end of the capture"
        );
    }

    /// An interrupt ends a turn with its calls still open, so `turn_completed`
    /// is what clears them. Without it the count only ever climbs.
    #[test]
    fn an_interrupted_turn_clears_its_open_calls() {
        let mut mapper = Mapper::default();
        let mut tracker = StatusTracker::default();

        for line in include_str!("harness/claude_code/fixtures/interrupted_tools.jsonl")
            .lines()
            .filter(|line| !line.trim().is_empty())
        {
            let Ok(Some(event)) = mapper.map(parser::parse_line(line).unwrap()) else {
                continue;
            };
            if event.subagent.is_none() {
                tracker.note_tool_call(&event.payload);
            }
        }

        assert!(!tracker.tool_in_flight());
    }

    /// fx reserves its next turn the instant one ends with a prompt queued, so
    /// the tracker never reads idle in the window before the flush hands the
    /// queued prompt over — a send racing that window would otherwise start a
    /// second fx prompt over the one id. The reservation nets `InProgress`, and
    /// a flush that then delivers nothing gives the turn back to `Completed`.
    #[test]
    fn an_fx_reservation_holds_the_turn_across_the_flush() {
        let done = AgentEventPayload::TurnCompleted {
            status: TurnStatus::Success,
            stop_reason: None,
            final_text: None,
            usage: None,
            duration_ms: None,
            head: None,
            auth_failed: false,
        };

        let mut tracker = StatusTracker::default();
        tracker.on_send();

        // The completion followed at once by the reservation, as `ingest` does
        // it under one lock: net `InProgress`, and the turn still in flight, so
        // a racing send queues rather than sending.
        assert_eq!(tracker.on_event(&done), Some(SessionStatus::Completed));
        assert_eq!(tracker.on_send(), Some(SessionStatus::InProgress));
        assert!(tracker.turn_in_flight());

        // The flush delivered nothing — every queued prompt failed, or a cancel
        // emptied the queue — so the reservation is given back.
        assert_eq!(
            tracker.release_reserved_turn(),
            Some(SessionStatus::Completed)
        );
        assert!(!tracker.turn_in_flight());
    }

    /// What Stop's watchdog reads: the epoch moves on a send and on every turn
    /// edge, so a turn the CLI closed or reopened after the interrupt is left
    /// alone, and Wain's own closing payload closes the turn it is handed.
    #[test]
    fn the_epoch_moves_on_every_turn_edge_and_a_synthetic_close_ends_the_turn() {
        let mut tracker = StatusTracker::default();

        tracker.on_send();
        let at_stop = tracker.epoch();
        assert!(tracker.turn_in_flight());

        tracker.on_event(&closing_turn("aborted", None));
        assert!(!tracker.turn_in_flight());
        assert_eq!(tracker.status(), SessionStatus::Completed);
        assert_ne!(tracker.epoch(), at_stop);
    }

    /// The fixture's second turn spawns a background agent: its `result`
    /// arrives while a task is outstanding, the set drains later, and the CLI
    /// opens a promptless turn to report. The trajectory pins all of it — most
    /// importantly that the mid-flight `result` completes the turn, and that
    /// the set draining moves nothing.
    #[test]
    fn a_result_completes_the_turn_whatever_tasks_are_outstanding() {
        let mut mapper = Mapper::default();
        let mut tracker = StatusTracker::default();

        let mut transitions = vec![tracker.on_send().expect("a send starts work")];

        for line in include_str!("harness/claude_code/fixtures/multi_turn.jsonl")
            .lines()
            .filter(|line| !line.trim().is_empty())
        {
            let Ok(Some(event)) = mapper.map(parser::parse_line(line).unwrap()) else {
                continue;
            };
            if let Some(next) = tracker.on_event(&event.payload) {
                transitions.push(next);
            }
        }

        use SessionStatus::*;
        assert_eq!(
            transitions,
            vec![
                InProgress, // the send
                Completed,  // turn 1: result with nothing outstanding
                InProgress, // turn 2 opens
                Completed,  // turn 2's result, with a background task still open
                // the task set draining is *absent*: it is not a status input
                InProgress, // the promptless report-back turn
                Completed,  // its result
            ]
        );
    }

    /// The real capture of a background subagent outliving its turn, through
    /// what an update restart waits on. Its turn ends with the subagent still
    /// out, which holds the restart where the turn alone did not; the set
    /// draining keeps holding it for the report-back turn opening lines later;
    /// past the cap only the turn counts.
    #[test]
    fn a_running_subagent_holds_a_restart_until_its_report_is_in() {
        let mut mapper = Mapper::default();
        let mut tracker = StatusTracker::default();
        tracker.on_send();

        let mut held = Vec::new();
        for line in include_str!("harness/claude_code/fixtures/multi_turn.jsonl")
            .lines()
            .filter(|line| !line.trim().is_empty())
        {
            let Ok(Some(event)) = mapper.map(parser::parse_line(line).unwrap()) else {
                continue;
            };
            let edge = match &event.payload {
                AgentEventPayload::TurnCompleted { .. } => "result",
                AgentEventPayload::TurnStarted(_) => "init",
                AgentEventPayload::BackgroundTasksChanged { tasks } if tasks.is_empty() => "drained",
                AgentEventPayload::BackgroundTasksChanged { .. } => "tasks",
                _ => continue,
            };
            tracker.on_event(&event.payload);
            let now = Instant::now();
            held.push((
                edge,
                tracker.holds_restart(true, now),
                tracker.holds_restart(true, now + REPORT_BACK_GRACE),
                tracker.holds_restart(false, now),
            ));
        }

        assert_eq!(
            held,
            vec![
                ("init", true, true, true),
                ("result", false, false, false), // turn 1, nothing outstanding
                ("init", true, true, true),
                ("tasks", true, true, true),
                ("result", true, true, false), // the subagent outlives its turn
                ("drained", true, false, false), // its report-back is about to open
                ("init", true, true, true),
                ("result", true, false, false), // the grace runs out, then nothing
            ]
        );
    }

    /// A dev server or a `Monitor` never ends, so a shell holds no restart,
    /// and a shell beside a subagent does not stop the subagent holding one.
    #[test]
    fn a_shell_holds_no_restart() {
        let task = |id: &str, kind: &str| crate::events::BackgroundTask {
            task_id: id.to_string(),
            task_type: kind.to_string(),
            description: String::new(),
        };
        let mut tracker = StatusTracker::default();
        tracker.on_send();
        tracker.on_event(&AgentEventPayload::BackgroundTasksChanged { tasks: vec![task("b1", "local_bash")] });
        tracker.on_event(&turn_completed());
        assert!(!tracker.holds_restart(true, Instant::now()));

        tracker.on_event(&AgentEventPayload::BackgroundTasksChanged {
            tasks: vec![task("b1", "local_bash"), task("a1", "local_agent")],
        });
        assert!(tracker.holds_restart(true, Instant::now()));
        tracker.on_event(&AgentEventPayload::BackgroundTasksChanged { tasks: vec![task("b1", "bash")] });
        assert!(!tracker.holds_restart(true, Instant::now() + REPORT_BACK_GRACE), "the shell left behind holds nothing");
    }

    /// Across sessions: one subagent anywhere holds the restart until the cap
    /// drops subagents, and a slot a send holds always does.
    #[tokio::test]
    #[cfg(unix)]
    async fn a_restart_waits_on_a_subagent_in_any_session() {
        let manager = SessionManager::default();
        let with = |kind: &str| {
            let mut tracker = StatusTracker::default();
            tracker.on_send();
            tracker.on_event(&AgentEventPayload::BackgroundTasksChanged {
                tasks: vec![crate::events::BackgroundTask {
                    task_id: kind.to_string(),
                    task_type: kind.to_string(),
                    description: String::new(),
                }],
            });
            tracker.on_event(&turn_completed());
            tracker
        };
        let _shell = child_with(&manager, "shell", with("local_bash")).await;
        assert!(!manager.any_restart_hold(true).await, "a dev server holds nothing");

        let _agent = child_with(&manager, "agent", with("local_agent")).await;
        assert!(manager.any_restart_hold(true).await);
        assert!(!manager.any_restart_hold(false).await, "past the cap only turns count");

        let sending = child_with(&manager, "sending", StatusTracker::default()).await;
        let _held = sending.try_lock().unwrap();
        assert!(manager.any_restart_hold(false).await, "a send under way may be opening a turn");
    }

    /// The capture that settled the rule. Background Bash and Monitor both
    /// register as `local_bash`, and a `result` lands with both still open —
    /// so the turn completes with two tasks outstanding, and the reader is not
    /// left clicking Stop to end a turn that already ended.
    #[test]
    fn a_monitor_is_a_local_bash_task_and_holds_nothing() {
        let mut mapper = Mapper::default();
        let mut tracker = StatusTracker::default();
        tracker.on_send();

        let mut kinds = Vec::new();
        let mut outstanding_at_result = None;

        for line in include_str!("harness/claude_code/fixtures/background_bash_monitor.jsonl")
            .lines()
            .filter(|line| !line.trim().is_empty())
        {
            let Ok(Some(event)) = mapper.map(parser::parse_line(line).unwrap()) else {
                continue;
            };
            if let AgentEventPayload::BackgroundTasksChanged { tasks } = &event.payload {
                kinds.extend(tasks.iter().map(|t| t.task_type.clone()));
            }
            let next = tracker.on_event(&event.payload);
            if matches!(event.payload, AgentEventPayload::TurnCompleted { .. }) {
                outstanding_at_result = Some((next, tracker.background_task_ids().len()));
            }
        }

        assert!(!kinds.is_empty() && kinds.iter().all(|k| k == "local_bash"));
        assert_eq!(
            outstanding_at_result,
            Some((Some(SessionStatus::Completed), 2)),
            "the result completes the turn with both tasks still running"
        );
    }

    fn turn_completed() -> AgentEventPayload {
        turn_completed_auth(false)
    }

    /// A limit with nothing to fall back on schedules the auto-continue, once;
    /// overage in use carried the turn on and schedules nothing.
    #[test]
    fn only_a_blocking_limit_schedules_a_continue() {
        let limited = |using_overage| AgentEventPayload::RateLimited {
            status: Some("rejected".into()),
            resets_at: Some("2026-10-12T20:00:00.000Z".into()),
            limit_type: Some("five_hour".into()),
            overage_status: None,
            using_overage,
            overage_disabled_reason: None,
        };
        let mut tracker = StatusTracker::default();

        tracker.on_event(&limited(true));
        tracker.on_event(&turn_completed());
        assert_eq!(tracker.take_limit_reset(), None, "overage kept the turn going");

        tracker.on_event(&limited(false));
        tracker.on_event(&turn_completed());
        assert_eq!(tracker.take_limit_reset().as_deref(), Some("2026-10-12T20:00:00.000Z"));
        assert_eq!(tracker.take_limit_reset(), None, "taken once");
    }

    fn turn_completed_auth(auth_failed: bool) -> AgentEventPayload {
        AgentEventPayload::TurnCompleted {
            status: TurnStatus::Success,
            stop_reason: None,
            auth_failed,
            final_text: None,
            usage: None,
            duration_ms: None,
            head: None,
        }
    }

    /// The asymmetry between the two reasons to replace a child. A setting
    /// change defers to a background task; an auth failure cannot, since a
    /// `local_bash` task never ends and the session would stay logged out for
    /// as long as it ran.
    #[test]
    fn only_an_auth_failure_outranks_a_background_task() {
        // auth_failed, turn_in_flight, busy, settings_changed
        assert!(!respawn_needed(false, false, false, false), "nothing to do");
        assert!(
            respawn_needed(false, false, false, true),
            "an idle pick applies"
        );
        assert!(
            !respawn_needed(false, false, true, true),
            "a pick waits for the task rather than killing it"
        );
        assert!(
            respawn_needed(true, false, true, false),
            "a login does not wait for a task that may never end"
        );
        assert!(
            !respawn_needed(true, true, true, true),
            "nothing replaces a child mid-turn"
        );
    }

    /// Claude Code answers `bypass_not_launched` to Bypass on a child spawned
    /// on anything else, and that reply is never read, so only a respawn moves it.
    #[test]
    fn bypass_on_claude_code_respawns_unless_launched_on_it() {
        use ApprovalPolicy::{Auto, BypassPermissions as Bypass, Manual, Plan};
        let cc = Harness::ClaudeCode;
        for launched in [Manual, Auto, Plan] {
            assert!(!stance_in_place(cc, launched, Bypass), "{launched:?} → Bypass respawns");
            assert!(stance_in_place(cc, launched, Plan), "{launched:?} → Plan is in place");
        }
        assert!(stance_in_place(cc, Bypass, Manual), "off Bypass is in place");
        assert!(stance_in_place(cc, Bypass, Bypass), "back onto Bypass is in place");
        assert!(stance_in_place(cc, Manual, Auto));
        assert!(stance_in_place(Harness::Fx, Manual, Bypass), "only Claude Code refuses");
        assert!(stance_in_place(Harness::Codex, Auto, Bypass), "Codex carries it on the next turn");
        assert!(!stance_in_place(Harness::Pi, Manual, Auto), "follows the caps table");
    }

    /// What makes a logged-out session curable without restarting the app. The
    /// child answers every later prompt "not logged in" from its own memory, so
    /// `send_msg` replaces it — and it must stop doing that the moment a turn
    /// completes, or every send respawns for the rest of the session.
    #[test]
    fn an_auth_failure_lasts_until_the_next_turn_completes() {
        let mut tracker = StatusTracker::default();
        assert!(!tracker.auth_failed(), "a fresh session has not failed");

        tracker.on_send();
        tracker.on_event(&turn_completed_auth(true));
        assert!(tracker.auth_failed());

        tracker.on_send();
        assert!(tracker.auth_failed(), "sending is not logging in");

        tracker.on_event(&turn_completed());
        assert!(
            !tracker.auth_failed(),
            "a turn that completed says so itself"
        );
    }

    /// The reason the two readings exist separately. A background task keeps
    /// the child from being replaced after its turn ended, but must not hold
    /// the turn: a `local_bash` task — dev server, Monitor, poll loop — may
    /// never end, and the CLI's main thread is idle meanwhile (verified against
    /// v2.1.232, a prompt written in this state is answered in under two
    /// seconds).
    /// Serving is asked only of a finished turn with shells alone behind it,
    /// and a moved task set forgets the last answer.
    /// The idle report names each task's kind, so a dev server reads apart
    /// from a subagent.
    #[test]
    fn background_tasks_keep_their_kind() {
        let task = |id: &str, kind: &str| crate::events::BackgroundTask {
            task_id: id.to_string(),
            task_type: kind.to_string(),
            description: String::new(),
        };
        let mut tracker = StatusTracker::default();
        tracker.on_event(&AgentEventPayload::BackgroundTasksChanged {
            tasks: vec![task("b1", "local_bash"), task("a1", "local_agent")],
        });
        assert_eq!(
            tracker.background_tasks(),
            vec![("b1".to_string(), "local_bash".to_string()), ("a1".to_string(), "local_agent".to_string())]
        );
        assert_eq!(tracker.background_task_ids(), ["b1", "a1"]);
        tracker.on_event(&AgentEventPayload::BackgroundTasksChanged { tasks: vec![] });
        assert!(tracker.background_tasks().is_empty());
    }

    #[test]
    fn serving_is_asked_of_shells_behind_a_finished_turn() {
        let task = |id: &str, kind: &str| crate::events::BackgroundTask {
            task_id: id.to_string(),
            task_type: kind.to_string(),
            description: String::new(),
        };
        let mut tracker = StatusTracker::default();
        tracker.on_send();
        tracker.on_event(&AgentEventPayload::BackgroundTasksChanged { tasks: vec![task("b1", "local_bash")] });
        assert_eq!(tracker.serving_question(), None, "the turn is still running");
        tracker.on_event(&turn_completed());
        let ask = tracker.serving_question().unwrap();
        assert_eq!(ask.shells, 1);
        assert!(tracker.set_serving(ask, vec![1420]));
        assert!(!tracker.set_serving(ask, vec![1420]), "the same answer is no news");

        tracker.on_event(&AgentEventPayload::BackgroundTasksChanged {
            tasks: vec![task("b1", "local_bash"), task("a1", "local_agent")],
        });
        assert_eq!(tracker.serving_question(), None, "a subagent is the agent working");
        tracker.on_event(&AgentEventPayload::BackgroundTasksChanged { tasks: vec![task("b1", "local_bash")] });
        let ask = tracker.serving_question().unwrap();
        assert!(tracker.set_serving(ask, vec![1420]), "the moved set dropped the old answer");
        tracker.on_event(&AgentEventPayload::BackgroundTasksChanged { tasks: vec![] });
        assert_eq!(tracker.serving_question(), None);
    }

    /// What an exit names in the resume: subagents by description, never the
    /// shells, which a restart takes by design (#165).
    #[test]
    fn the_subagents_an_exit_stops_leave_shells_out() {
        let task = |kind: &str, description: &str| crate::events::BackgroundTask {
            task_id: description.to_string(),
            task_type: kind.to_string(),
            description: description.to_string(),
        };
        let mut tracker = StatusTracker::default();
        tracker.on_event(&AgentEventPayload::BackgroundTasksChanged {
            tasks: vec![task("local_bash", "pnpm dev"), task("local_agent", "Review the diff"), task("bash", "watch")],
        });
        assert_eq!(tracker.subagents(), ["Review the diff"]);
        tracker.on_event(&AgentEventPayload::BackgroundTasksChanged { tasks: vec![task("local_bash", "pnpm dev")] });
        assert!(tracker.subagents().is_empty());
    }

    /// A scan answers the set it was asked of. A turn that adds a build and
    /// ends while the scan runs leaves the same question shape behind, and the
    /// old answer must not land on it.
    #[test]
    fn a_verdict_for_a_replaced_task_set_is_dropped() {
        let shell = |id: &str| crate::events::BackgroundTask {
            task_id: id.to_string(),
            task_type: "local_bash".to_string(),
            description: String::new(),
        };
        let mut tracker = StatusTracker::default();
        tracker.on_send();
        tracker.on_event(&AgentEventPayload::BackgroundTasksChanged { tasks: vec![shell("dev")] });
        tracker.on_event(&turn_completed());
        let ask = tracker.serving_question().unwrap();

        tracker.on_send();
        tracker.on_event(&AgentEventPayload::BackgroundTasksChanged { tasks: vec![shell("build")] });
        tracker.on_event(&turn_completed());
        assert_eq!(tracker.serving_question().map(|a| a.shells), Some(1));
        assert!(!tracker.set_serving(ask, vec![5173]), "said of the dev server, not the build");
    }

    #[test]
    fn a_background_task_holds_the_child_but_not_the_turn() {
        let mut tracker = StatusTracker::default();
        tracker.on_send();

        tracker.on_event(&AgentEventPayload::BackgroundTasksChanged {
            tasks: vec![crate::events::BackgroundTask {
                task_id: "b0n57ez9b".to_string(),
                task_type: "local_bash".to_string(),
                description: "sleep 300".to_string(),
            }],
        });
        assert!(tracker.turn_in_flight(), "the turn that spawned it is open");
        assert_eq!(
            tracker.background_task_ids(),
            vec!["b0n57ez9b".to_string()],
            "recorded as sent — Stop deliberately leaves it running"
        );

        assert_eq!(
            tracker.on_event(&turn_completed()),
            Some(SessionStatus::Completed),
            "the turn is over whatever the task is doing"
        );
        assert!(
            tracker.has_outstanding_work(),
            "but the child must not be replaced while it carries the task"
        );
        assert!(
            !tracker.turn_in_flight(),
            "and the main thread is idle, so a prompt goes straight out"
        );

        // Stopping it drains the set, which is what the CLI republishes. Not a
        // status change: the turn already ended.
        assert_eq!(
            tracker.on_event(&AgentEventPayload::BackgroundTasksChanged { tasks: vec![] }),
            None
        );
        assert!(!tracker.has_outstanding_work());
    }

    /// What [`SessionManager::fork`] reads. A dev server, a Monitor, a poll
    /// loop — a `local_bash` task never ends, so guarding fork on the wide
    /// reading took Fork away from that session for the rest of its life. The
    /// transcript it copies is not being appended to mid-turn here; the turn
    /// ended, and a task reporting back later opens a turn of its own.
    #[test]
    fn a_session_carrying_a_background_task_can_still_be_forked() {
        let mut tracker = StatusTracker::default();
        tracker.on_send();

        tracker.on_event(&AgentEventPayload::BackgroundTasksChanged {
            tasks: vec![crate::events::BackgroundTask {
                task_id: "b0n57ez9b".to_string(),
                task_type: "local_bash".to_string(),
                description: "pnpm dev".to_string(),
            }],
        });
        assert!(tracker.turn_in_flight(), "mid-turn, fork is refused");

        tracker.on_event(&turn_completed());
        assert!(
            tracker.has_outstanding_work(),
            "the child still carries the task, so it must not be replaced"
        );
        assert!(
            !tracker.turn_in_flight(),
            "but no model call is open, so there is no half a turn to inherit"
        );
    }

    /// The two guards on Fork are one question, and this is what keeps them so.
    /// The backend refuses on `turn_in_flight`; the sidebar disables the menu
    /// item on `status === "in_progress"`. Neither side can call the other, so
    /// the rule is stated twice — and a disabled item disagreeing with a
    /// refusal is exactly what made Fork read as broken rather than busy.
    #[test]
    fn the_fork_guard_is_the_status_the_sidebar_reads() {
        let mut mapper = Mapper::default();
        let mut tracker = StatusTracker::default();

        let check = |tracker: &StatusTracker| {
            assert_eq!(
                tracker.turn_in_flight(),
                tracker.status() == SessionStatus::InProgress,
                "the backend's fork guard and the word the sidebar reads have drifted"
            );
        };

        check(&tracker);
        tracker.on_send();
        check(&tracker);

        // The state this is all about: the turn over, tasks still running.
        let mut forkable_with_a_task_running = false;

        for line in include_str!("harness/claude_code/fixtures/background_bash_monitor.jsonl")
            .lines()
            .filter(|line| !line.trim().is_empty())
        {
            let Ok(Some(event)) = mapper.map(parser::parse_line(line).unwrap()) else {
                continue;
            };
            tracker.on_event(&event.payload);
            check(&tracker);
            forkable_with_a_task_running |=
                !tracker.turn_in_flight() && tracker.has_outstanding_work();
        }

        // Reading the finished session moves it off `Completed`, the one
        // transition that touches the status without touching the turn.
        tracker.mark_read(true);
        check(&tracker);
        assert!(
            forkable_with_a_task_running,
            "the fixture runs its turn out with both tasks outstanding, which is the case that was refused"
        );
    }


    /// Row 11 of #224: a turn with nothing happening for the limit reads as
    /// stuck, once, and never while a command runs or after the turn ends.
    #[test]
    fn a_quiet_turn_reads_as_stuck_once() {
        let after = Duration::from_secs(60);
        let mut tracker = StatusTracker::default();
        tracker.on_send();
        let start = Instant::now();
        assert_eq!(tracker.stuck(start, after), None, "just opened");
        let later = start + after;
        let epoch = tracker.epoch();
        assert_eq!(tracker.stuck(later, after), Some(epoch));
        assert_eq!(tracker.stuck(later + after, after), None, "said once");

        // A command it is waiting on is not stuck.
        let mut busy = StatusTracker::default();
        busy.on_send();
        busy.note_tool_call(&AgentEventPayload::ToolCallStarted {
            call_id: "c".into(),
            name: "Bash".into(),
            tool_type: crate::events::ToolType::Shell,
            input: json!({}),
            raw_input: None,
            title: None,
        });
        assert_eq!(busy.stuck(Instant::now() + after, after), None);

        // Nor is a turn that ended.
        let mut ended = StatusTracker::default();
        ended.on_send();
        ended.on_event(&closing_turn("done", None));
        assert_eq!(ended.stuck(Instant::now() + after, after), None);
    }

    /// Only a finished-and-unread session clears on read; selecting a running
    /// one must not stop it reading as busy. Unread is the same rule mirrored:
    /// only an idle session takes the mark back.
    #[test]
    fn mark_read_moves_only_the_resting_states() {
        let mut tracker = StatusTracker::default();
        assert_eq!(tracker.mark_read(true), None, "idle has nothing to clear");

        tracker.on_send();
        assert_eq!(tracker.mark_read(true), None, "a running session stays busy");
        assert_eq!(tracker.mark_read(false), None, "and cannot be marked unread");

        tracker.on_event(&turn_completed());
        assert_eq!(tracker.mark_read(true), Some(SessionStatus::Idle));
        assert_eq!(tracker.mark_read(true), None, "already read");

        assert_eq!(tracker.mark_read(false), Some(SessionStatus::Completed));
        assert_eq!(tracker.mark_read(false), None, "already unread");
    }

    /// pi's compaction opens no run, so a prompt sent while it runs waits in
    /// Wain's queue rather than being steered into nothing, on every clone of
    /// the client, and pi steers again once it is over.
    #[tokio::test]
    async fn pi_steers_again_only_once_its_compaction_is_over() {
        let client = crate::harness::pi::rpc::PiClient::detached();
        let transport = Transport::Pi(client.clone());
        assert!(transport.steers());
        client.set_compacting(true);
        assert!(!transport.steers());
        client.set_compacting(false);
        assert!(transport.steers());
    }
}
