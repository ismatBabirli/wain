//! The built-in terminal (#270): shells that live on the session's machine,
//! in its folder, shared between the reader's devices and the session's agent.
//!
//! A terminal belongs to this server, never to a window: closing a tab,
//! quitting Wain or losing the connection leaves it running, and any client
//! that attaches is replayed its scrollback and then streamed what follows.
//! Only this process ending ends it, and then its output stays on disk so the
//! tab can still show how it ended.
//!
//! Output goes only to connections that attached, through each connection's
//! [`Outbox`], which the serve writer drains: a slow client lets its pending
//! range grow rather than queueing copies, and one left too far behind is told
//! to attach again. Everything else a client draws — name, the running
//! command, port, the agent's activity — rides `terminal_changed` to every
//! client, and `live_state` carries the list for one that connects later.
//!
//! The agent reaches the same terminals through `wain terminal` (see
//! [`agent`]): it reads, types and waits, under "you first" — it types only
//! once the reader's line is empty and they have paused — and never into a
//! password prompt.

pub mod pty;
pub mod text;

use crate::{events::AgentEventPayload, sink::Sink, store};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, LazyLock, Mutex, OnceLock},
    time::{Duration, Instant},
};
use text::ShellMark;
use tokio::sync::Notify;
use ts_rs::TS;

/// Every client hears this with a terminal's [`TerminalInfo`] whenever what it
/// draws changes.
pub const CHANGED: &str = "terminal_changed";
/// A terminal ended and closed for good: `{ id, sessionId }`.
pub const REMOVED: &str = "terminal_removed";

/// Output kept per terminal, in memory and on disk. 10,000 lines of a busy
/// build with its colours is about this much.
const RING: usize = 2 << 20;
/// The log on disk is rewritten down to [`RING`] once it doubles.
const LOG_CAP: u64 = 2 * RING as u64;
/// An agent opening terminals in a loop stops here.
const PER_SESSION: usize = 16;
/// The reader's pause that lets the agent type: "you first".
const PAUSE: Duration = Duration::from_millis(2500);
/// How long the agent waits for a new shell's first prompt; one without
/// integration never says, so this is all it waits.
const STARTUP: Duration = Duration::from_secs(3);
/// How long the agent's input waits on the reader before it is told to try later.
const GATE: Duration = Duration::from_secs(60);
/// A command quiet this long on a line that reads like a question is waiting for input.
const QUIET: Duration = Duration::from_secs(4);
/// A command that ran at least this long leaves an "exited" line in the scrollback.
const LONG_RUN: Duration = Duration::from_secs(5);
/// A command the agent left unwatched is reported this long after it ends,
/// unless the agent read the terminal meanwhile.
const REPORT_AFTER: Duration = Duration::from_secs(8);
/// An idle agent background terminal with nothing left running closes this
/// long after its last agent command ended and was read (#425): the report
/// above lands well before it, so the agent has had its chance to read.
const IDLE_CLOSE: Duration = Duration::from_secs(30);
/// How often the sweep re-walks a candidate's process tree: a background
/// server that keeps a terminal open is rechecked, not walked every tick.
const SWEEP_RECHECK: Duration = Duration::from_secs(15);
/// What the agent's typing paces itself at, so the reader sees it type.
const TYPE_STEP: Duration = Duration::from_millis(10);
const TYPE_STEPS: usize = 60;
/// A terminal opened before any client says how big it is.
const DEFAULT_SIZE: (u16, u16) = (120, 32);

static SINK: OnceLock<Sink> = OnceLock::new();
static TERMS: LazyLock<Mutex<HashMap<String, Arc<Term>>>> = LazyLock::new(Default::default);
/// The terminal each session's agent last used, which a verb naming none means.
static LAST_USED: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(Default::default);
/// Highest number the idle sweep has freed in each session (#425): a swept
/// number is never handed out again in this run, so a stale numeric target
/// cannot land in whichever terminal opens next.
static SWEPT_MAX: LazyLock<Mutex<HashMap<String, u32>>> = LazyLock::new(Default::default);

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn emit(event: &str, payload: Value) {
    if let Some(sink) = SINK.get() {
        let _ = sink.emit(event, payload);
    }
}

fn now_rfc3339() -> String {
    chrono::Utc::now().to_rfc3339()
}

/// Who opened a terminal, started a command or typed a line.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "events.ts")]
pub enum Who {
    User,
    Agent,
}

/// A place in a terminal's output that clients annotate: a line the agent
/// typed (the gutter mark), a command stopped, a long command's exit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "events.ts")]
pub enum MarkKind {
    Agent,
    Stopped,
    Exited,
}

/// `at` is a byte offset into the terminal's output, always where a frame
/// begins: the line holding the cursor once the output before it is written
/// is the line marked. `seq` orders marks, for a client to apply each once.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "events.ts")]
pub struct Mark {
    #[ts(type = "number")]
    pub seq: u64,
    #[ts(type = "number")]
    pub at: u64,
    pub kind: MarkKind,
    /// Stopped: the agent, or the user and their name where known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub who: Option<Who>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub by: Option<String>,
    /// Exited: the command that exited.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    /// Exited: its code, where the shell said.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<i32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "events.ts")]
pub enum EndReason {
    /// The shell exited: `exit`, or it died.
    Exit,
    /// The server it ran under stopped or restarted.
    Restart,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "events.ts")]
pub struct Ended {
    pub reason: EndReason,
    pub code: Option<i32>,
    pub at: String,
}

/// What a running command waits on. `Password` is read off the pty itself:
/// echo off with line editing on is what `sudo`, `ssh` and `read -s` set.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "events.ts")]
pub enum Waiting {
    Password,
    Input,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "events.ts")]
pub enum AgentState {
    Typing,
    Running,
    WaitingForUser,
}

/// What the strip says the agent is doing in this terminal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "events.ts")]
pub struct AgentActivity {
    pub state: AgentState,
    pub command: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "events.ts")]
pub struct RunningCommand {
    pub text: String,
    pub by: Who,
    pub since: String,
}

/// The device whose size the terminal has: the one that last opened it or
/// typed in it. `client` is the id the client chose, `label` what the strip
/// reads ("Ismat's iPhone").
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "events.ts")]
pub struct Driver {
    pub client: String,
    pub label: String,
}

/// One terminal as every client draws it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "events.ts")]
pub struct TerminalInfo {
    pub id: String,
    pub session_id: String,
    pub number: u32,
    /// "Terminal", "Terminal 2", or the name it was given.
    pub name: String,
    pub custom_name: bool,
    pub opened_by: Who,
    pub cwd: String,
    pub created_at: String,
    /// Its tab was closed with Keep running: listed under Running terminals.
    pub kept: bool,
    pub ended: Option<Ended>,
    pub command: Option<RunningCommand>,
    pub last_command: Option<String>,
    pub last_exit: Option<i32>,
    pub ports: Vec<u16>,
    pub waiting: Option<Waiting>,
    /// The agent's command waits on a password only the reader can type.
    pub needs_you: bool,
    pub agent: Option<AgentActivity>,
    /// Stop was pressed and the command has not ended: the next Stop kills it.
    pub stop_pending: bool,
    pub cols: u16,
    pub rows: u16,
    pub driver: Option<Driver>,
    /// Bytes written so far, the offset the next output starts at.
    #[ts(type = "number")]
    pub end: u64,
    /// Whether the shell reports its commands (zsh, bash, fish, PowerShell).
    pub integrated: bool,
    /// An agent's own sign-in on a Wain Cloud machine (#257): the reader's
    /// alone, kept on no disk and out of the agent's reach.
    pub private: bool,
    /// Routine agent work (#425): opened by the agent without `--visible`
    /// and never taken over by the reader. Clients hide it behind Background
    /// terminals — out of tabs, counts and drawer items — until the reader
    /// takes it over.
    pub background: bool,
}

/// What survives this process, beside the output log.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Meta {
    id: String,
    session_id: String,
    number: u32,
    #[serde(default)]
    name: Option<String>,
    opened_by: Who,
    cwd: String,
    created_at: String,
    #[serde(default)]
    kept: bool,
    #[serde(default)]
    marks: Vec<Mark>,
    #[serde(default)]
    mark_seq: u64,
    /// The output offset of the log file's first byte.
    #[serde(default)]
    log_start: u64,
    #[serde(default)]
    ended: Option<Ended>,
    #[serde(default)]
    last_exit: Option<i32>,
    #[serde(default)]
    last_command: Option<String>,
    cols: u16,
    rows: u16,
    /// Never written, so a private terminal leaves nothing to load back.
    #[serde(skip)]
    private: bool,
    /// Persisted, so the classification survives a restart; absent on a meta
    /// written before #425, which reads as shown.
    #[serde(default)]
    background: bool,
}

/// Where the reader's line begins, as the shell's `133;B` left the screen.
struct Prompt {
    col: u16,
    text: String,
}

struct Command {
    id: String,
    text: String,
    by: Who,
    since: (Instant, String),
    /// The agent's own id for it, from `wain terminal run`.
    agent_id: Option<String>,
    /// Where its output begins, past the line that typed it.
    start_at: u64,
}

/// The command that ended last, for a wait that started before it ended.
#[derive(Clone)]
struct Done {
    id: String,
    agent_id: Option<String>,
    text: String,
    code: Option<i32>,
    stopped: Option<Stopper>,
    start_at: u64,
    /// The command never ran (its pending settled without a start): the
    /// reason its waiter is told, instead of a fabricated exit.
    failed: Option<String>,
}

/// Who pressed Stop: the agent itself, or the user, by name where known.
#[derive(Clone, Debug, PartialEq)]
enum Stopper {
    Agent,
    User(Option<String>),
}

impl Stopper {
    fn name(&self) -> Option<String> {
        match self {
            Stopper::Agent => None,
            Stopper::User(name) => name.clone(),
        }
    }

    fn who(&self) -> Who {
        match self {
            Stopper::Agent => Who::Agent,
            Stopper::User(_) => Who::User,
        }
    }
}

/// The agent pressed Enter on a command the shell has not started yet.
struct Pending {
    text: String,
    id: String,
    at: Instant,
}

struct Stop {
    command_id: String,
    by: Stopper,
    /// The processes the command ran as when Stop was pressed: what is left of
    /// them once it ends is killed, so nothing holds its port.
    pids: Vec<u32>,
}

struct Sub {
    outbox: Arc<Outbox>,
    client: String,
    label: String,
    name: Option<String>,
    cols: u16,
    rows: u16,
    /// This attachment's generation: a detach and reattach on the same
    /// socket reuses the connection id, so queued keys captured against the
    /// old attachment must not pass as the new one's.
    generation: u64,
    /// Inside a bracketed paste: newlines are text being edited, not lines
    /// submitted, so they stamp nothing until the closing marker.
    paste: bool,
    /// Bytes typed since the last Enter, across frames: the line a later
    /// Enter stamps, so CommandStart can match what the shell runs. Ordinary
    /// typing sends text and Enter in separate frames.
    line: Vec<u8>,
    /// The accumulator could not reconstruct `line` exactly (an escape or
    /// control sequence edited it in ways not modelled here, or it passed
    /// the cap): its submission must never be ack-matched by guess.
    line_unknown: bool,
    /// Part of `line` was typed while a foreground program ran: those keys
    /// went to the program (a pager's `q`), not into a shell line being
    /// edited, so they retire at that command's exit instead of pinning
    /// the reader-busy gate forever.
    line_in_foreground: bool,
}

struct Running {
    master: Box<dyn portable_pty::MasterPty + Send>,
    input: std::sync::mpsc::Sender<(Vec<u64>, Vec<u8>, usize)>,
    pid: Option<u32>,
}

/// One line handed to the shell, from enqueue to acknowledgement. Queued
/// (not yet written) entries never expire — the wait for the lifecycle lock
/// is part of their life — delivered ones expire unacknowledged after the
/// freshness window in `busy_terminals`, and only while the shell is idle
/// enough to have acknowledged them by then; behind a running command the
/// shell cannot consume the line, so it stays visible however long that
/// command runs. `conn`/`generation` say whose subscription queued the
/// line: once that subscription is gone (or turned), a still-queued entry
/// stops counting — unless it was already handed to the PTY writer.
/// How long a delivered submission stays visible once the shell could first
/// consume it: an instant command can be over before the poll ever shows a
/// foreground, and five seconds of doubt is cheaper than killing work the
/// blocker list never showed.
const SUBMITTED_FRESH: Duration = Duration::from_secs(5);

struct Submitted {
    seq: u64,
    delivered: Option<Instant>,
    /// When stamped: a delivery callback racing a PromptEnd can back-date
    /// delivery no earlier than this.
    stamped: Instant,
    /// Handed to the PTY writer channel: deliverable even if the reader
    /// subscription that queued it has since gone.
    handed: bool,
    /// Order this frame reached the PTY writer — the order the shell
    /// receives lines in, which stamp-creation order is not (a queued
    /// reader frame can be stamped before an agent frame that writes
    /// first). Acknowledgements retire by this order.
    write_order: Option<u64>,
    conn: u64,
    generation: u64,
    /// The accumulator could not reconstruct this line exactly (an escape or
    /// control sequence edited it in ways we do not model, or it overflowed
    /// the cap): its text must never match a CommandStart by guess.
    unknown: bool,
    /// The line as submitted (capped), matched against the command the shell
    /// acknowledges: a blank Enter's entry must never retire a real line's.
    text: String,
    /// The pending agent command id this submission was stamped under
    /// (agent typing only): how a start knows the submission it matched is
    /// the pending command's own, whatever text the shell reported.
    agent_id: Option<String>,
}

/// Whether `head` is the first simple command of the compound line `full`:
/// bash's history fallback reports only that much for a command kept out of
/// history, so equality alone would orphan the agent's own start.
fn is_prefix_command(full: &str, head: &str) -> bool {
    full == head
        || full
            .strip_prefix(head)
            .is_some_and(|rest| rest.starts_with([' ', ';', '|', '&', '\t']))
}

struct Inner {
    meta: Meta,
    ring: Vec<u8>,
    /// Offset of `ring[0]`.
    start: u64,
    end: u64,
    screen: vt100::Parser,
    scanner: text::OscScanner,
    prompt: Option<Prompt>,
    at_prompt: bool,
    integrated: bool,
    next_line: Option<String>,
    command: Option<Command>,
    last_done: Option<Done>,
    pending: Option<Pending>,
    ports: Vec<u16>,
    waiting: Option<Waiting>,
    agent: Option<AgentActivity>,
    user_key_at: Option<Instant>,
    user_typed: bool,
    /// Lines handed to the shell whose commands the poll has not
    /// acknowledged yet (no foreground process seen), oldest first: started
    /// work sleep's blocker list must still count (#396), each line
    /// individually — the shell acknowledges them in order, so a start
    /// retires only the oldest delivered one. Several can be outstanding
    /// when lines are queued into a busy shell.
    submitted: std::collections::VecDeque<Submitted>,
    submitted_seq: u64,
    /// Last PTY-write order handed out; see `Submitted::write_order`.
    write_seq: u64,
    /// The PTY writer thread failed and closed admission: no further frame
    /// may enter its channel (a send racing the drain would be lost).
    writer_closed: bool,
    /// Pending's own stamp was dropped (write failure) with none left
    /// carrying its id: the poll settles it instead of pinning forever.
    /// Keyed by that pending's id — a bare flag would settle whichever
    /// pending a later Run installed before the poll next ran.
    pending_orphaned: Option<String>,
    /// A start the shell emitted while pending was already delivered went
    /// to someone else (an earlier reader line ahead of it in the shell):
    /// pending is queued behind that command, not skipped, and the
    /// idle-prompt settle must not fail it — for that command's prompt
    /// cycle only (its id): the settle stays barred until the second
    /// prompt-ready moment after it was set, because the first prompt is
    /// the earlier command's own redraw and a buffered line starts right
    /// after it. `pending_missed_ready_at` is the count when it latched.
    pending_missed_start: Option<String>,
    pending_missed_ready_at: u64,
    /// Prompt-ready moments seen (PromptEnd, or PromptStart where an
    /// integration never emits PromptEnd): the clock the missed-start
    /// protection above runs on, fish included. Counted on the rising
    /// edge into readiness (`is_ready`), so a redraw carrying duplex
    /// markers counts once, not twice.
    prompt_ready_count: u64,
    is_ready: bool,
    /// When the shell last became ready to consume a line — its next prompt
    /// drawn, not merely the previous command's exit (precmd hooks run
    /// between the two): a delivered line's freshness window runs from
    /// here, not from when it was written behind a running command.
    ready_at: Option<Instant>,
    /// The prompt-ready moment before `ready_at`: skipped submissions
    /// retire only once delivered before it (a full cycle to be consumed).
    prev_ready_at: Option<Instant>,
    /// Screen offset when readiness last counted: fish recounts a prompt
    /// only when substantial output intervened since (a duplex extra
    /// PromptStart adds only its own marker bytes).
    ready_count_end: u64,
    /// A PromptStart arrived with no PromptEnd since: this integration does
    /// not supply PromptEnd (fish), so PromptStart is its readiness mark.
    no_prompt_end: bool,
    prompt_cycle_open: bool,
    /// Bytes in this terminal's input worker queue, for admission bounds:
    /// stamped submissions are only as bounded as the frames carrying them.
    queued_bytes: usize,
    next_generation: u64,
    /// When this process made the terminal: a shell still starting echoes
    /// what is typed into it above its first prompt.
    opened: Instant,
    /// The agent's read cursor: `read --new` starts here.
    agent_read: u64,
    agent_seen: Option<Instant>,
    subs: HashMap<u64, Sub>,
    driver: Option<Driver>,
    running: Option<Running>,
    stop: Option<Stop>,
    last_output: Instant,
    log: Option<std::fs::File>,
    log_len: u64,
    /// `wain terminal wait`s in flight, so a finished command is not reported twice.
    waits: u32,
    /// Ending on purpose, so the shell's exit is not reported as one.
    ending: bool,
    /// When the last command ended, and whether the agent ran it: the idle
    /// sweep's clock (#425). Cleared when a command starts.
    finished_at: Option<Instant>,
    finished_by_agent: bool,
    /// Output offset when that command ended: the sweep asks only that the
    /// agent read up to here, since the prompt redraw after it is shell
    /// furniture, not the command's output.
    finished_end: u64,
    /// Last process-tree walk by the idle sweep, so a kept-open candidate is
    /// not re-walked every poll tick.
    sweep_checked: Option<Instant>,
}

pub struct Term {
    pub id: String,
    pub session_id: String,
    inner: Mutex<Inner>,
    /// Wakes waits on output and on every state change.
    changed: Notify,
    /// True once removed. Held across each meta write and the delete, so a
    /// late save can never bring a closed terminal back at the next start.
    disk: Mutex<bool>,
}

/// What a change under the lock leaves to do once it is released.
#[derive(Default)]
struct Effects {
    changed: bool,
    meta: bool,
    logs: Vec<AgentEventPayload>,
    /// An agent command ended and nothing was watching it.
    report: Option<String>,
    needs_you: bool,
    kill: Vec<u32>,
}

/// One connection's pending output: per terminal, the offset and mark it has
/// been sent up to. The serve writer drains it when `ready` fires.
#[derive(Default)]
pub struct Outbox {
    pub ready: Notify,
    pending: Mutex<HashMap<String, Sent>>,
    /// Attach replies, sent ahead of any output: through the writer's own
    /// channel, output pulled meanwhile could overtake them.
    first: Mutex<Vec<String>>,
}

#[derive(Clone, Copy)]
struct Sent {
    at: u64,
    mark: u64,
}

impl Inner {
    fn info(&self, id: &str) -> TerminalInfo {
        let base = if self.meta.number <= 1 { "Terminal".to_string() } else { format!("Terminal {}", self.meta.number) };
        TerminalInfo {
            id: id.to_string(),
            session_id: self.meta.session_id.clone(),
            number: self.meta.number,
            custom_name: self.meta.name.is_some(),
            name: self.meta.name.clone().unwrap_or(base),
            opened_by: self.meta.opened_by,
            cwd: self.meta.cwd.clone(),
            created_at: self.meta.created_at.clone(),
            kept: self.meta.kept,
            ended: self.meta.ended.clone(),
            command: self.command.as_ref().map(|c| RunningCommand { text: c.text.clone(), by: c.by, since: c.since.1.clone() }),
            last_command: self.meta.last_command.clone(),
            last_exit: self.meta.last_exit,
            ports: self.ports.clone(),
            waiting: self.waiting,
            needs_you: self.needs_you(),
            agent: self.agent.clone(),
            stop_pending: self.stop.is_some(),
            cols: self.meta.cols,
            rows: self.meta.rows,
            driver: self.driver.clone(),
            end: self.end,
            integrated: self.integrated,
            private: self.meta.private,
            background: self.meta.background,
        }
    }

    fn name(&self) -> String {
        self.info("").name
    }

    fn needs_you(&self) -> bool {
        self.waiting == Some(Waiting::Password) && self.command.as_ref().is_some_and(|c| c.by == Who::Agent)
    }

    /// Whether this terminal is an idle agent background terminal the sweep
    /// may close (#425), process tree aside — that walk is the sweep's, off
    /// this lock. Every summary the reader's own recent work would leave
    /// (a subscription, their line, a wait, submitted work) holds it open,
    /// and an agent command's output holds it until the agent has read it:
    /// closing deletes the log, so unread output is never the price.
    fn idle_to_close(&self) -> bool {
        let meta = &self.meta;
        if !meta.background
            || meta.private
            || meta.kept
            || meta.ended.is_some()
            || meta.opened_by != Who::Agent
            || self.running.is_none()
            || self.ending
            || self.command.is_some()
            || self.pending.is_some()
            || self.waiting.is_some()
            || self.stop.is_some()
            || self.waits > 0
            || !self.subs.is_empty()
            || !self.submitted.is_empty()
            || self.user_line_dirty()
        {
            return false;
        }
        // The agent's own recent use counts too: a terminal it just opened,
        // read or typed into is still in hand between its steps.
        if self.agent_seen.is_some_and(|at| at.elapsed() < IDLE_CLOSE) {
            return false;
        }
        if self.finished_by_agent {
            self.agent_read >= self.finished_end && self.finished_at.is_some_and(|at| at.elapsed() >= IDLE_CLOSE)
        } else {
            // Nothing ever ran here: an opened-and-left shell, no output of
            // anyone's to preserve beyond its own banner. A named one stays:
            // the name was chosen for work not started yet, and closing it
            // would strand the next command addressed to that name.
            self.last_done.is_none() && meta.last_command.is_none() && meta.name.is_none() && self.opened.elapsed() >= IDLE_CLOSE
        }
    }

    fn marks_after(&self, seq: u64) -> impl Iterator<Item = &Mark> {
        self.meta.marks.iter().filter(move |m| m.seq > seq)
    }

    /// Every subscriber gets a pending entry from where it stood, and a wake.
    fn wake_subs(&self, id: &str) {
        let mark = self.meta.mark_seq;
        for sub in self.subs.values() {
            lock(&sub.outbox.pending).entry(id.to_string()).or_insert(Sent { at: self.end, mark });
            sub.outbox.ready.notify_one();
        }
    }

    fn add_mark(&mut self, id: &str, kind: MarkKind, by: Option<&Stopper>, command: Option<String>, code: Option<i32>) {
        // Entries first, from before this mark, so it is sent once.
        self.wake_subs(id);
        self.meta.mark_seq += 1;
        let (who, by) = (by.map(Stopper::who), by.and_then(Stopper::name));
        self.meta.marks.push(Mark { seq: self.meta.mark_seq, at: self.end, kind, who, by, command, code });
    }

    /// The text on screen row `row`, from column `from`.
    fn row_text(&self, row: u16, from: u16) -> String {
        let screen = self.screen.screen();
        let cols = screen.size().1.get();
        screen.rows(from, cols.saturating_sub(from)).nth(row as usize).unwrap_or_default()
    }

    /// Whether the reader's line holds something: what they typed at the
    /// prompt, read off the screen where the shell says where the line begins,
    /// and their keystrokes since Enter where it does not.
    fn user_line_dirty(&self) -> bool {
        if self.at_prompt && self.command.is_none() {
            if let Some(prompt) = &self.prompt {
                let (row, col) = self.screen.screen().cursor_position();
                if col != prompt.col {
                    return true;
                }
                let before = self.row_text(row, 0);
                let before: String = before.chars().take(prompt.col as usize).collect();
                let after = self.row_text(row, prompt.col);
                // A right prompt sits past a gap; what the reader typed does not.
                let empty = after.trim().is_empty() || after.starts_with("  ");
                return !(before.trim_end() == prompt.text.trim_end() && empty);
            }
        }
        self.user_typed
    }

    /// Whether the shell has yet to draw its first prompt.
    fn shell_starting(&self) -> bool {
        self.prompt.is_none() && self.opened.elapsed() < STARTUP
    }

    /// Stamps one submitted line, returning its sequence. No bound: queued
    /// entries are exactly the frames already waiting in the input worker,
    /// so evicting one would hide work its frame still holds — delivered
    /// ones leave by acknowledgement or expiry in `busy_terminals`.
    fn stamp_submitted(&mut self, delivered: bool, conn: u64, generation: u64, text: &str, unknown: bool, agent_id: Option<String>) -> u64 {
        self.submitted_seq += 1;
        let seq = self.submitted_seq;
        self.submitted.push_back(Submitted {
            seq,
            delivered: delivered.then(Instant::now),
            stamped: Instant::now(),
            handed: false,
            write_order: None,
            conn,
            generation,
            unknown,
            agent_id,
            text: text.chars().take(128).collect(),
        });
        seq
    }

    /// Whether a submitted line can still become work: queued entries never
    /// expire except when their subscription is gone, delivered ones expire
    /// once the shell has been able to consume them for a full window —
    /// measured from the last prompt-ready moment after delivery, so the
    /// gap between a command's exit and its next prompt (precmd hooks) is
    /// still unable-to-consume time, not expiry time.
    fn submitted_visible(&self, entry: &Submitted) -> bool {
        // Pending's own stamp never expires out from under it: the poll
        // resolves pending from this entry's delivery state, however long
        // since delivery — expiring it first would pin pending forever.
        if entry.agent_id.is_some()
            && self.pending.as_ref().is_some_and(|p| entry.agent_id.as_deref() == Some(&p.id))
        {
            return true;
        }
        match entry.delivered {
            // Cancellable only while still in the reader's queue: conn 0 is
            // a direct agent write, and a handed entry rides the PTY writer
            // channel — both become work whatever subscriptions do.
            None => {
                entry.handed
                    || entry.conn == 0
                    || self
                        .subs
                        .get(&entry.conn)
                        .is_some_and(|sub| sub.generation == entry.generation)
            }
            Some(at) => {
                if self.command.is_some() || at.elapsed() < SUBMITTED_FRESH {
                    return true;
                }
                // Past the delivery-age window: a prompt-ready moment since
                // delivery grants a fresh window on either shell kind — an
                // unintegrated shell's observed exit sets ready_at, and the
                // line behind that command is consumable only from then.
                // Integrated shells additionally stay visible while no prompt
                // has been ready since delivery at all: precmd hooks run
                // between exit and prompt, and that gap is still
                // unable-to-consume time. An unintegrated shell gets no such
                // clause: its ready_at may never advance on a blank prompt
                // or a between-polls command, which would pin it forever —
                // there the delivery-age bound above decides, and a fresh
                // observed exit (ready_at >= delivery) is the only extension.
                self.ready_at.is_some_and(|ready| ready >= at && ready.elapsed() < SUBMITTED_FRESH)
                    || (self.integrated && self.ready_at.is_none_or(|ready| ready < at))
            }
        }
    }

    /// Drops submissions that can no longer become work, so an idle shell's
    /// history does not accumulate. Called from the poll and from sleep's
    /// blocker snapshot — one predicate, both readers.
    fn prune_submitted(&mut self) {
        let flags: Vec<bool> = self.submitted.iter().map(|entry| self.submitted_visible(entry)).collect();
        let mut idx = 0;
        self.submitted.retain(|_| {
            let keep = flags[idx];
            idx += 1;
            keep
        });
    }

    /// Drops a rejected frame's submissions, so a stale Enter never reads as
    /// running work once its frame is refused.
    fn drop_submitted(&mut self, seqs: &[u64]) {
        if !seqs.is_empty() {
            let dropped_pending = self.pending.as_ref().is_some_and(|p| {
                self.submitted
                    .iter()
                    .any(|entry| seqs.contains(&entry.seq) && entry.agent_id.as_deref() == Some(&p.id))
            });
            self.submitted.retain(|entry| !seqs.contains(&entry.seq));
            if dropped_pending
                && self.pending.as_ref().is_some_and(|p| {
                    !self
                        .submitted
                        .iter()
                        .any(|entry| entry.agent_id.as_deref() == Some(&p.id))
                })
            {
                self.pending_orphaned = self.pending.as_ref().map(|p| p.id.clone());
            }
        }
    }

    fn user_busy(&self) -> bool {
        self.user_key_at.is_some_and(|at| at.elapsed() < PAUSE) || self.user_line_dirty()
    }

    /// Reader activity for the agent's own typing gate: recent reader keys,
    /// or a reader subscription holding an unfinished line. Never the
    /// screen — the agent's typed echo sits after the prompt exactly like
    /// reader typing does, and checking it mid-type would abort the agent
    /// for its own echo. Subscriptions are the reader alone: agent writes
    /// never touch them.
    /// Retires subscription lines typed into a foreground program: the
    /// program consumed those keys, so they are not a reader line being
    /// edited at the next prompt. Lines typed at the prompt itself keep
    /// counting. Called at command exit and at PromptEnd.
    /// Retires submissions the shell consumed without a start at this
    /// prompt boundary — comment lines never emit CommandStart — so a
    /// skipped stamp cannot sit ahead of later lines and throw off their
    /// acknowledgements. Pending's own stamp stays: the idle settle
    /// resolves it from its delivery state.
    fn retire_skipped(&mut self, boundary: Option<Instant>) {
        let pending_id = self.pending.as_ref().map(|p| p.id.clone());
        self.submitted.retain(|entry| {
            // Delivered before the previous prompt-ready moment: the shell
            // has had a full prompt cycle to consume it without a start.
            // Merely writer-begun entries are still buffered toward the
            // current prompt and must not retire at a preceding one.
            let skipped = entry.text.trim_start().starts_with('#')
                && entry
                    .delivered
                    .is_some_and(|d| boundary.is_some_and(|b| d < b));
            let own = pending_id.is_some() && entry.agent_id.as_deref() == pending_id.as_deref();
            !(skipped && !own)
        });
    }

    fn retire_foreground_lines(&mut self) {
        // Screen-checked retirement: keys a foreground program never read
        // (it need not read stdin at all) are still buffered in the PTY
        // and surface as genuine typeahead on the shell's next prompt —
        // visible on screen by then. Only keys nowhere on screen were
        // actually consumed by the program.
        let rows = self.screen.screen().size().0.get();
        let screen: Vec<String> = (0..rows).map(|row| self.row_text(row, 0)).collect();
        let mut retired = false;
        for sub in self.subs.values_mut() {
            if !sub.line_in_foreground {
                continue;
            }
            let text = String::from_utf8_lossy(&sub.line).trim().to_string();
            if !text.is_empty() && screen.iter().any(|row| row.contains(&text)) {
                // Typeahead now sitting on the prompt line: it counts as
                // prompt-typed from here on.
                sub.line_in_foreground = false;
                continue;
            }
            sub.line.clear();
            sub.line_unknown = false;
            sub.line_in_foreground = false;
            retired = true;
        }
        // The screen-independent `user_typed` fallback (fish and
        // unintegrated shells have no PromptEnd to clear it) retires with
        // the foreground keys only when no reader line remains at all.
        if retired && self.subs.values().all(|sub| sub.line.is_empty()) {
            self.user_typed = false;
        }
    }

    fn reader_line_busy(&self) -> bool {
        self.user_key_at.is_some_and(|at| at.elapsed() < PAUSE)
            || self.subs.values().any(|sub| !sub.line.is_empty())
    }

    fn start_command(&mut self, text: Option<String>, fx: &mut Effects) {
        if self.command.is_some() {
            return;
        }
        let supplied = text.filter(|t| !t.is_empty());
        let pending_peek = self.pending.as_ref().map(|p| (p.id.clone(), p.text.clone()));
        // This start acknowledges one submitted line: the oldest delivered
        // entry whose text it is. A blank Enter ahead of it submitted no
        // command and retires nothing here — it expires on its own in
        // busy_terminals — so it can never consume a real line's identity.
        // Entries whose line the accumulator could not reconstruct exactly
        // (shell editing it never modelled) are never matched by guess: they
        // leave by expiry. See the no-match arm below for when FIFO order is
        // all an unintegrated shell offers.
        // Text matching only where the shell supplied the line, and the
        // shell's own line first: a reader line submitted after the agent's
        // idle gate but before its pending write starts first, so matching
        // the pending text would retire the agent's later submission for the
        // reader's start. Pending text matches only its own start (no
        // supplied line). A poll foreground name ("tool") would match a
        // later "tool" submission ahead of the "tool --flag" actually
        // starting — there, FIFO below.
        let ack_text = if self.integrated {
            supplied.clone().or_else(|| pending_peek.as_ref().map(|p| p.1.clone()))
        } else {
            None
        };
        // Unintegrated starts carry a process name, never the line: text
        // matching there would retire a later same-named submission for the
        // earlier different one. FIFO is the only signal — the oldest
        // delivered submission is the one that started, and its stamp (or
        // absence of an agent id) decides attribution below.
        let matched = if self.integrated {
            ack_text.as_ref().and_then(|ack| {
                let textual = |entry: &Submitted| {
                    !entry.unknown
                        && (entry.text == *ack || (entry.text.len() >= 128 && ack.starts_with(&entry.text)))
                };
                // Match within the oldest eligible boundary. Eligible =
                // delivered or write-ordered (the output pump can process
                // CommandStart before the writer records delivery; a frame
                // still queued in a worker has not reached the PTY and
                // cannot be this start), ordered by PTY write order —
                // shells consume lines in that order. The oldest eligible
                // entry bounds the match: if its text is unknown (a
                // history-recalled line we could not reconstruct), this
                // start is that line whatever it reports, and a later
                // textual match must not steal it. If the oldest is known
                // and matches nothing, either the shell skipped it (a
                // comment) and a later textual match is this start, or
                // history expansion rewrote its text wholesale and it is
                // this start anyway — textual earliest, else the oldest.
                let mut ordered: Vec<usize> = self
                    .submitted
                    .iter()
                    .enumerate()
                    .filter(|(_, entry)| {
                        (entry.delivered.is_some() || entry.write_order.is_some())
                            && !(entry.text.is_empty() && !entry.unknown)
                    })
                    .map(|(i, _)| i)
                    .collect();
                ordered.sort_by_key(|&i| self.submitted[i].write_order.unwrap_or(u64::MAX));
                // Scan in write order and stop at the first unknown stamp:
                // past it, a textual match belongs to a later line than the
                // start this unknown line is about to produce. But stopping
                // there must not assign the unknown stamp over an earlier
                // unresolved known line (a history-expanded agent line
                // whose stamp needs no textual match): the earliest entry
                // takes this start instead, and the unknown stays for its
                // own start.
                let first = ordered.first().copied();
                let mut boundary = None;
                for &i in &ordered {
                    let entry = &self.submitted[i];
                    if textual(entry) {
                        boundary = Some(i);
                        break;
                    }
                    if entry.unknown {
                        boundary = Some(first.unwrap_or(i));
                        break;
                    }
                }
                boundary.or(first)
            })
        } else {
            // Write order, skipping known-empty lines: a blank Enter starts
            // no command, so it cannot be the one this foreground process
            // is, however fresh it sits ahead of a real line.
            self.submitted
                .iter()
                .enumerate()
                .filter(|(_, entry)| entry.write_order.is_some() && !(entry.text.is_empty() && !entry.unknown))
                .min_by_key(|(_, entry)| entry.write_order.unwrap_or(u64::MAX))
                .map(|(i, _)| i)
        };
        let matched_agent = matched.and_then(|pos| self.submitted[pos].agent_id.clone());
        // Pending attaches to its own start only, correlated through the
        // matched submission's stamp: the agent's submission carries the
        // pending id (type_in stamps it), so a reader's identical line ahead
        // of it matches first with no agent id and leaves pending attached.
        // No match at all takes pending only when this start is recognisably
        // its head — bash's history fallback reports just the first simple
        // command of a compound line — or on the unintegrated poll path,
        // where the start carries a process name and no pending exists to
        // contradict.
        let take_pending = match (&pending_peek, &matched_agent, matched) {
            (Some((pid, _)), Some(aid), _) => pid == aid,
            (Some((pid, ptext)), None, None) => {
                ack_text.as_ref().is_some_and(|ack| is_prefix_command(ptext, ack))
                    // Unintegrated foreground probe: only once pending's own
                    // submission reached the PTY — before that, the process
                    // in the foreground is not pending's to claim.
                    || (!self.integrated
                        && ack_text.is_none()
                        && self.submitted.iter().any(|entry| {
                            entry.agent_id.as_deref() == Some(pid.as_str())
                                && (entry.delivered.is_some() || entry.write_order.is_some())
                        }))
            }
            _ => false,
        };
        let pending = if take_pending { self.pending.take() } else { None };
        let from_pending = pending.is_some();
        let by = if from_pending { Who::Agent } else { Who::User };
        // The agent's own words first for the record: without integration
        // `supplied` is only a process name.
        let text = pending
            .as_ref()
            .map(|p| p.text.clone())
            .or_else(|| supplied.clone())
            .unwrap_or_else(|| "command".to_string());
        match matched {
            Some(pos) => {
                self.submitted.remove(pos);
            }
            None => {
                // No text match. On an integrated shell that means the start
                // belongs to a line ahead of every known entry (an unknown
                // recalled line, say): retire nothing — the next start
                // matching a known line must not lose its identity to a
                // guess, and the unknown entry leaves by expiry. On an
                // unintegrated shell with no pending text to match, the
                // start carries only a process name, so FIFO order is all
                // there is: the oldest delivered entry is the one that started.
                if !self.integrated && ack_text.is_none() {
                    let oldest = self
                        .submitted
                        .iter()
                        .enumerate()
                        .filter(|(_, entry)| entry.write_order.is_some())
                        .min_by_key(|(_, entry)| entry.write_order.unwrap_or(u64::MAX))
                        .map(|(i, _)| i);
                    if let Some(pos) = oldest {
                        self.submitted.remove(pos);
                    }
                }
            }
        }
        // This start went to someone else while pending's line was already
        // with the shell: pending sits behind this command in the shell's
        // own queue, so the idle-prompt settle must not fail it at the
        // prompt this command exits into. Keyed by this command's id and
        // cleared at its PromptEnd: a later prompt with no start for
        // pending (a comment behind it) settles normally.
        let missed_command_id = (!from_pending
            && self.pending.as_ref().is_some_and(|p| {
                self.submitted
                    .iter()
                    .any(|entry| entry.agent_id.as_deref() == Some(&p.id) && entry.write_order.is_some())
            }))
        .then(|| uuid::Uuid::now_v7().to_string());
        self.ready_at = None;
        self.is_ready = false;
        if by == Who::Agent {
            self.agent = Some(AgentActivity { state: AgentState::Running, command: Some(text.clone()) });
        }
        self.command = Some(Command {
            id: missed_command_id.clone().unwrap_or_else(|| uuid::Uuid::now_v7().to_string()),
            text,
            by,
            since: (Instant::now(), now_rfc3339()),
            agent_id: pending.map(|p| p.id),
            start_at: self.end,
        });
        if let Some(id) = missed_command_id {
            self.pending_missed_start = Some(id);
            self.pending_missed_ready_at = self.prompt_ready_count;
        }
        self.at_prompt = false;
        self.user_typed = false;
        self.finished_at = None;
        self.finished_by_agent = false;
        self.finished_end = 0;
        // They describe the last command to finish. One a restart cuts off
        // never finishes, and the one before's failure would read as its own,
        // so the clearing is saved too.
        self.meta.last_command = None;
        self.meta.last_exit = None;
        fx.changed = true;
        fx.meta = true;
    }

    /// Closes the running command, leaving what the caller must do outside the lock.
    fn finish_command(&mut self, id: &str, code: Option<i32>, fx: &mut Effects) {
        let Some(command) = self.command.take() else { return };
        // Foreground lines retire at the next prompt, screen-checked
        // there: keys the program never read are typeahead by then, and
        // clearing them here would erase genuine reader input.
        self.is_ready = false;
        // Unintegrated shells have no precmd hooks: the exit is the ready
        // moment. Integrated ones redraw the prompt first (PromptEnd below).
        if !self.integrated {
            self.ready_at = Some(Instant::now());
        }
        // A submission made while this command ran is the *next* line's: only
        // its own acknowledgement (start_command) retires it, never this
        // command's exit.
        let stopped = self.stop.take().filter(|s| s.command_id == command.id);
        let ran = command.since.0.elapsed();
        if ran >= LONG_RUN && stopped.is_none() {
            self.add_mark(id, MarkKind::Exited, None, Some(command.text.clone()), code);
        }
        self.meta.last_command = Some(command.text.clone());
        // A Stop's 130 is no failure: clients mark a nonzero exit as one.
        self.meta.last_exit = if stopped.is_some() { None } else { code };
        self.waiting = None;
        self.finished_at = Some(Instant::now());
        self.finished_by_agent = command.by == Who::Agent;
        self.finished_end = self.end;
        let stopper = stopped.as_ref().map(|s| s.by.clone());
        if command.by == Who::Agent {
            self.agent = None;
            if let Some(agent_id) = &command.agent_id {
                fx.logs.push(AgentEventPayload::TerminalCommandEnded {
                    command_id: agent_id.clone(),
                    terminal_id: id.to_string(),
                    exit_code: code,
                    stopped: stopped.is_some(),
                    stopped_by: stopper.as_ref().and_then(Stopper::name),
                    failed: None,
                });
            }
            // Nothing waited on it: the agent hears how it ended, unless it
            // stopped it itself.
            if self.waits == 0 {
                fx.report = match &stopper {
                    Some(Stopper::Agent) => None,
                    Some(Stopper::User(name)) => Some(format!(
                        "{} stopped `{}` in {} (Ctrl-C). Don't run it again unless they ask.",
                        name.as_deref().unwrap_or("The user"),
                        command.text,
                        self.name()
                    )),
                    None => Some(format!(
                        "`{}` in {} {}. Read it with `wain terminal read {} --new`.",
                        command.text,
                        self.name(),
                        exited(code),
                        self.meta.number
                    )),
                };
            }
        }
        if let Some(stop) = &stopped {
            fx.kill.extend(&stop.pids);
        }
        self.last_done = Some(Done {
            id: command.id,
            agent_id: command.agent_id,
            text: command.text,
            code,
            stopped: stopper,
            start_at: command.start_at,
            failed: None,
        });
        fx.changed = true;
        fx.meta = true;
    }

    /// Settles pending without a start — its write was discarded, or the
    /// shell redrew its prompt without ever starting it (a comment-only
    /// line, rejected syntax). The failure is carried on `last_done` under
    /// the pending id itself, so a waiter already or later watching that
    /// id is told the command never ran, never handed a fabricated exit.
    fn fail_pending(&mut self, id: &str, reason: &str, fx: &mut Effects) {
        let Some(pending) = self.pending.take() else { return };
        self.pending_orphaned = None;
        self.pending_missed_start = None;
        self.submitted.retain(|entry| entry.agent_id.as_deref() != Some(&pending.id));
        self.agent = None;
        self.finished_at = Some(Instant::now());
        self.finished_by_agent = true;
        self.finished_end = self.end;
        fx.logs.push(AgentEventPayload::TerminalCommandEnded {
            command_id: pending.id.clone(),
            terminal_id: id.to_string(),
            exit_code: None,
            stopped: false,
            stopped_by: None,
            failed: Some(reason.to_string()),
        });
        if self.waits == 0 {
            fx.report = Some(format!(
                "`{}` in {} never ran: {}. Read it with `wain terminal read {} --new`.",
                pending.text,
                self.name(),
                reason,
                self.meta.number
            ));
        }
        self.last_done = Some(Done {
            id: pending.id.clone(),
            agent_id: Some(pending.id),
            text: pending.text,
            code: None,
            stopped: None,
            start_at: self.end,
            failed: Some(reason.to_string()),
        });
        fx.changed = true;
        fx.meta = true;
    }

    /// Takes in a chunk of output: the screen, the shell's marks, the ring
    /// and the log, and a wake for every attached client.
    fn ingest(&mut self, id: &str, chunk: &[u8], fx: &mut Effects) {
        // First, while every subscriber's place is still where this chunk begins.
        self.wake_subs(id);
        let marks = self.scanner.scan(chunk);
        let mut fed = 0;
        for (at, mark) in marks {
            // Fed up to the mark, so one it leaves sits where the shell said.
            self.feed(&chunk[fed..at]);
            fed = at;
            if !self.integrated {
                // The shell's first mark: what the probe took for a command
                // before it was the shell starting up, and no mark will end it.
                if self.command.as_ref().is_some_and(|c| c.by == Who::User) {
                    self.command = None;
                }
                fx.changed = true;
            }
            self.integrated = true;
            match mark {
                ShellMark::PromptStart => {
                    self.at_prompt = false;
                    // PromptStart marks readiness only for integrations that
                    // never emit PromptEnd (fish): a second start with no end
                    // since is the tell. On bash/zsh this mark precedes the
                    // precmd hooks PromptEnd waits for, so starting the grace
                    // clock here would expire a line buffered through a slow
                    // hook — there, ready_at stays at PromptEnd.
                    let second_start = self.prompt_cycle_open;
                    if second_start {
                        self.no_prompt_end = true;
                    }
                    self.prompt_cycle_open = true;
                    if self.no_prompt_end && second_start {
                        self.prev_ready_at = self.ready_at;
                        self.ready_at = Some(Instant::now());
                        // Fish recounts only when output intervened since
                        // the last count (a consumed line, a redraw): a
                        // duplex extra PromptStart adds only its marker
                        // bytes. prompt_cycle_open stays true across fish
                        // prompts, so the rising edge alone never re-arms.
                        if !self.is_ready || self.end > self.ready_count_end + 24 {
                            self.prompt_ready_count += 1;
                            self.is_ready = true;
                            self.ready_count_end = self.end;
                        }
                        self.retire_foreground_lines();
                        let boundary = self.prev_ready_at;
                        self.retire_skipped(boundary);
                    } else {
                        self.is_ready = false;
                    }
                }
                ShellMark::PromptEnd => {
                    let screen = self.screen.screen();
                    let (row, col) = screen.cursor_position();
                    let text = screen.rows(0, col).nth(row as usize).unwrap_or_default();
                    self.prompt = Some(Prompt { col, text });
                    self.at_prompt = true;
                    self.prompt_cycle_open = false;
                    // This integration does supply PromptEnd after all (an
                    // interrupted redraw can restart the cycle): start-only
                    // mode ends here, never to latch from an old gap.
                    self.no_prompt_end = false;
                    self.prev_ready_at = self.ready_at;
                    self.ready_at = Some(Instant::now());
                    self.user_typed = false;
                    // Not cleared here: this prompt is the earlier
                    // command's own redraw, and a buffered pending line
                    // starts right after it — clearing now would let the
                    // poll discard it in between. The count bars the
                    // settle until the next prompt-ready moment.
                    if !self.is_ready {
                        self.prompt_ready_count += 1;
                        self.is_ready = true;
                        self.ready_count_end = self.end;
                    }
                    self.retire_foreground_lines();
                    let boundary = self.prev_ready_at;
                    self.retire_skipped(boundary);
                }
                ShellMark::CommandLine(line) => self.next_line = Some(line),
                ShellMark::CommandStart => {
                    let line = self.next_line.take();
                    self.start_command(line, fx);
                }
                ShellMark::CommandEnd(code) => self.finish_command(id, code, fx),
            }
        }
        self.feed(&chunk[fed..]);
        self.last_output = Instant::now();
        if self.waiting == Some(Waiting::Input) {
            self.waiting = None;
            fx.changed = true;
        }
        self.append_log(chunk, &mut fx.meta);
    }

    fn feed(&mut self, bytes: &[u8]) {
        self.screen.process(bytes);
        self.ring.extend_from_slice(bytes);
        self.end += bytes.len() as u64;
        if self.ring.len() > RING {
            let cut = self.ring.len() - RING * 3 / 4;
            self.ring.drain(..cut);
            self.start += cut as u64;
            let start = self.start;
            self.meta.marks.retain(|m| m.at >= start);
        }
    }

    fn append_log(&mut self, chunk: &[u8], meta: &mut bool) {
        use std::io::Write;
        let Some(log) = self.log.as_mut() else { return };
        if log.write_all(chunk).is_err() {
            self.log = None;
            return;
        }
        self.log_len += chunk.len() as u64;
        if self.log_len > LOG_CAP {
            if let Some(path) = log_path(&self.meta.id) {
                if write_atomic(&path, &self.ring).is_ok() {
                    self.log = open_log(&path);
                    self.log_len = self.ring.len() as u64;
                    self.meta.log_start = self.start;
                    *meta = true;
                }
            }
        }
    }

    /// The output from `from` to the end as frames: text split at each mark
    /// after `mark`, the mark between. Trailing bytes of a character not yet
    /// whole are left for the next read. `None` where `from` fell out of the
    /// ring, so the client must attach again.
    fn frames(&self, id: &str, from: u64, mark: u64, items: &mut Vec<Value>) -> Option<Sent> {
        if from < self.start {
            return None;
        }
        let whole = whole_end(&self.ring[(from - self.start) as usize..]);
        let to = from + whole as u64;
        let mut at = from;
        let mut last_mark = mark;
        for m in self.marks_after(mark) {
            if m.at > to {
                break;
            }
            if m.at > at {
                push_output(items, id, at, &self.ring[(at - self.start) as usize..(m.at - self.start) as usize]);
                at = m.at;
            }
            items.push(json!({ "id": id, "mark": m }));
            last_mark = m.seq;
        }
        if to > at {
            push_output(items, id, at, &self.ring[(at - self.start) as usize..(to - self.start) as usize]);
        }
        Some(Sent { at: to, mark: last_mark })
    }

    fn write_seqs(&self, bytes: &[u8], seqs: &[u64], reserved: usize) -> Result<()> {
        // Checked under the same lock every caller holds here: once the
        // writer thread has failed and closed admission, a send into its
        // channel could still succeed into a receiver about to drop, with
        // no delivery or failure bookkeeping ever seeing it.
        if self.writer_closed {
            anyhow::bail!("this terminal's writer has closed");
        }
        // Ending is claimed under this lock by `end` and the idle sweep: a
        // write racing either lands nowhere, instead of in a shell being
        // taken down under it.
        if self.ending {
            anyhow::bail!("this terminal has ended");
        }
        let running = self.running.as_ref().context("this terminal has ended")?;
        running.input.send((seqs.to_vec(), bytes.to_vec(), reserved)).ok().context("this terminal has ended")
    }

    /// Assigns PTY-write order to a frame the writer thread has taken from
    /// the channel: the single writer thread makes this the order bytes
    /// reach the shell, for reader-queued and direct agent frames alike.
    fn writer_started(&mut self, seqs: &[u64]) {
        for entry in self.submitted.iter_mut().filter(|entry| seqs.contains(&entry.seq)) {
            if entry.write_order.is_none() {
                self.write_seq += 1;
                entry.write_order = Some(self.write_seq);
            }
            entry.handed = true;
        }
    }

    /// Marks submitted lines delivered when the PTY writer actually writes
    /// them — the channel send in `input` is not delivery: the writer can
    /// still be blocked behind an earlier write, and a line's visibility
    /// window must not run while it sits in that backlog.
    fn mark_delivered(&mut self, seqs: &[u64], write_started: Instant) {
        // The output pump can process this line's PromptEnd before this
        // callback runs: the shell consumed it by then, so delivery is
        // back-dated to that ready moment. Bounded by this write's start,
        // not the enqueue stamp: a prompt ready before this frame reached
        // the head of the writer backlog belongs to an earlier command,
        // and back-dating to it could expire this line on arrival.
        let now = Instant::now();
        let ready = self.ready_at;
        for entry in self.submitted.iter_mut().filter(|entry| seqs.contains(&entry.seq)) {
            if entry.delivered.is_none() {
                entry.delivered = Some(match ready {
                    Some(at) if at >= entry.stamped && at >= write_started && at <= now => at,
                    _ => now,
                });
            }
        }
    }

    /// Makes `driver` the size-setter and applies its size.
    fn drive(&mut self, conn: u64) -> bool {
        let Some(sub) = self.subs.get(&conn) else { return false };
        let driver = Driver { client: sub.client.clone(), label: sub.label.clone() };
        let (cols, rows) = (sub.cols, sub.rows);
        let moved = self.driver.as_ref() != Some(&driver);
        self.driver = Some(driver);
        self.resize(cols, rows) || moved
    }

    fn resize(&mut self, cols: u16, rows: u16) -> bool {
        let (cols, rows) = (cols.clamp(10, 500), rows.clamp(2, 300));
        if (cols, rows) == (self.meta.cols, self.meta.rows) {
            return false;
        }
        self.meta.cols = cols;
        self.meta.rows = rows;
        if let (Some(c), Some(r)) = (std::num::NonZeroU16::new(cols), std::num::NonZeroU16::new(rows)) {
            self.screen.set_size(r, c);
        }
        if let Some(running) = &self.running {
            let _ = running.master.resize(portable_pty::PtySize { rows, cols, pixel_width: 0, pixel_height: 0 });
        }
        true
    }
}

fn exited(code: Option<i32>) -> String {
    match code {
        Some(code) => format!("exited with code {code}"),
        None => "finished".to_string(),
    }
}

/// Output as frames of at most 64 KB, each cut on a character's edge: a
/// client far behind catches up in steps rather than one frame of megabytes.
fn push_output(items: &mut Vec<Value>, id: &str, at: u64, bytes: &[u8]) {
    const FRAME: usize = 64 * 1024;
    let mut off = 0;
    while off < bytes.len() {
        let mut cut = (off + FRAME).min(bytes.len());
        while cut < bytes.len() && cut > off && bytes[cut] & 0xC0 == 0x80 {
            cut -= 1;
        }
        if cut == off {
            cut = (off + FRAME).min(bytes.len());
        }
        items.push(output_item(id, at + off as u64, &bytes[off..cut]));
        off = cut;
    }
}

fn output_item(id: &str, at: u64, bytes: &[u8]) -> Value {
    json!({ "id": id, "at": at, "end": at + bytes.len() as u64, "data": String::from_utf8_lossy(bytes) })
}

/// How many leading bytes of `bytes` end on a whole UTF-8 character.
fn whole_end(bytes: &[u8]) -> usize {
    let len = bytes.len();
    for back in 1..=3.min(len) {
        let b = bytes[len - back];
        if b & 0xC0 == 0x80 {
            continue;
        }
        // A lead byte: is its sequence complete?
        let need = match b {
            0xC0..=0xDF => 2,
            0xE0..=0xEF => 3,
            0xF0..=0xF7 => 4,
            _ => 1,
        };
        return if back < need { len - back } else { len };
    }
    len
}

impl Term {
    /// Waits on a private sign-in's output (#257): `check` is handed the raw
    /// output so far and how the program ended, if it has, and the wait ends
    /// on its first answer.
    pub async fn watch<T>(&self, mut check: impl FnMut(&[u8], Option<&Ended>) -> Option<T>) -> T {
        loop {
            let next = self.changed.notified();
            tokio::pin!(next);
            next.as_mut().enable();
            {
                let inner = lock(&self.inner);
                if let Some(answer) = check(&inner.ring, inner.meta.ended.as_ref()) {
                    return answer;
                }
            }
            next.await;
        }
    }

    pub fn info(&self) -> TerminalInfo {
        lock(&self.inner).info(&self.id)
    }

    fn changed(&self) {
        emit(CHANGED, serde_json::to_value(self.info()).unwrap_or_default());
        self.changed.notify_waiters();
    }

    /// Does what a change left to do: tell every client, log the chat rows,
    /// save, report to the agent, kill what a Stop left behind.
    fn apply(self: &Arc<Self>, fx: Effects) {
        if fx.meta {
            self.save();
        }
        if fx.changed {
            self.changed();
        } else {
            self.changed.notify_waiters();
        }
        if fx.needs_you {
            let name = lock(&self.inner).name();
            if let Some(sink) = SINK.get() {
                crate::notify::raise(
                    &self.session_id,
                    crate::notify::AlertKind::Asks,
                    &format!("Needs you in {name}"),
                    Some("A command is asking for a password.".to_string()),
                    None,
                    sink,
                );
            }
        }
        if !fx.kill.is_empty() {
            let pids = fx.kill;
            tokio::spawn(async move { pty::kill_all(pids).await });
        }
        if !fx.logs.is_empty() {
            let (session, logs) = (self.session_id.clone(), fx.logs);
            tokio::spawn(async move { log_rows(&session, logs).await });
        }
        if let Some(report) = fx.report {
            let term = self.clone();
            tokio::spawn(async move {
                let ended = Instant::now();
                tokio::time::sleep(REPORT_AFTER).await;
                let seen = lock(&term.inner).agent_seen;
                if seen.is_some_and(|at| at > ended) {
                    return;
                }
                if let Some(sink) = SINK.get() {
                    let prompt = format!("[Wain] {report}");
                    let _ = crate::orchestration::send_review(term.session_id.clone(), prompt, sink.clone()).await;
                }
            });
        }
    }

    /// Writes the meta off the async threads, reading it under `disk` so the
    /// newest always lands last and nothing lands once the terminal is removed.
    fn save(self: &Arc<Self>) {
        if lock(&self.inner).meta.private {
            return;
        }
        let term = self.clone();
        tokio::task::spawn_blocking(move || {
            let removed = lock(&term.disk);
            if *removed {
                return;
            }
            let meta = lock(&term.inner).meta.clone();
            if let Some(path) = meta_path(&meta.id) {
                let _ = write_atomic(&path, &serde_json::to_vec(&meta).unwrap_or_default());
            }
        });
    }

    /// The reader took this terminal over — opened it on screen, typed in
    /// it, renamed it — or asked for its work by name: it is shown from
    /// here on and the idle sweep leaves it alone (#425).
    fn show_to_user(self: &Arc<Self>) {
        let moved = {
            let mut inner = lock(&self.inner);
            let moved = inner.meta.background;
            inner.meta.background = false;
            moved
        };
        if moved {
            self.save();
            self.changed();
        }
    }

    /// The agent typed into this terminal or looked at it.
    fn agent_touched(&self) {
        lock(&self.inner).agent_seen = Some(Instant::now());
        lock(&LAST_USED).insert(self.session_id.clone(), self.id.clone());
    }

    fn set_agent(&self, activity: Option<AgentActivity>) {
        let moved = {
            let mut inner = lock(&self.inner);
            let moved = inner.agent != activity;
            inner.agent = activity;
            moved
        };
        if moved {
            self.changed();
        }
    }

    fn write(&self, bytes: &[u8], seqs: &[u64], reserved: usize) -> Result<()> {
        let result = lock(&self.inner).write_seqs(bytes, seqs, reserved);
        // Stamp and send are one operation for direct writes: a refused
        // send (writer closed, channel gone) never reaches the writer
        // thread's failure bookkeeping, so the stamp leaves here or it
        // reads as a permanent blocker on a still-live terminal.
        if result.is_err() && !seqs.is_empty() {
            lock(&self.inner).drop_submitted(seqs);
        }
        result
    }

    /// Marks delivered lines whose bytes the PTY writer just wrote, and
    /// releases their queued-byte budget at the same moment.
    fn writer_delivered(&self, seqs: &[u64], len: usize, write_started: Instant) {
        let mut inner = lock(&self.inner);
        inner.mark_delivered(seqs, write_started);
        inner.queued_bytes = inner.queued_bytes.saturating_sub(len);
    }

    /// A failed PTY write: the frame and everything behind it in the writer
    /// channel will never be delivered (the receiver drops with this
    /// thread), so their stamps and byte reservations leave with it —
    /// otherwise they read as sleep blockers for a shell that never saw them.
    fn writer_failed(&self, seqs: &[u64], reserved: usize) {
        let mut inner = lock(&self.inner);
        // First failure closes admission (see `write_seqs`); the writer
        // thread then drains the channel, and every send already in it is
        // drained through here too.
        inner.writer_closed = true;
        inner.drop_submitted(seqs);
        inner.queued_bytes = inner.queued_bytes.saturating_sub(reserved);
    }

    /// Marks a frame taken by the PTY writer thread: next write order.
    fn writer_started(&self, seqs: &[u64]) {
        lock(&self.inner).writer_started(seqs);
    }
}

/// `<home>/terminals`, set once [`start`] has made it.
static DIR: OnceLock<PathBuf> = OnceLock::new();

pub(super) fn dir() -> Option<PathBuf> {
    DIR.get().cloned()
}

fn meta_path(id: &str) -> Option<PathBuf> {
    dir().map(|d| d.join(format!("{id}.json")))
}

fn log_path(id: &str) -> Option<PathBuf> {
    dir().map(|d| d.join(format!("{id}.log")))
}

/// Output can hold anything a command printed, so every file here is the owner's alone.
fn write_atomic(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    store::write_private_atomic(path, bytes)
}

fn open_log(path: &std::path::Path) -> Option<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path).ok()
}

async fn log_rows(session_id: &str, rows: Vec<AgentEventPayload>) {
    let (Some(sink), Ok(Some(item))) = (SINK.get(), store::get_session_index_item(session_id).await) else { return };
    for row in rows {
        if let Err(e) = crate::session::manager().log_event(session_id, item.harness, row, sink).await {
            eprintln!("[terminal] could not log a row in {session_id}: {e:#}");
        }
    }
}

fn get(id: &str) -> Option<Arc<Term>> {
    lock(&TERMS).get(id).cloned()
}

fn of_session(session_id: &str) -> Vec<Arc<Term>> {
    let mut terms: Vec<Arc<Term>> = lock(&TERMS).values().filter(|t| t.session_id == session_id).cloned().collect();
    terms.sort_by_key(|t| lock(&t.inner).meta.number);
    terms
}

/// A session's terminals the agent may see: all but a private sign-in.
fn shared(session_id: &str) -> Vec<Arc<Term>> {
    of_session(session_id).into_iter().filter(|t| !lock(&t.inner).meta.private).collect()
}

/// Every terminal here, for `live_state`.
pub fn infos() -> Vec<TerminalInfo> {
    let mut all: Vec<TerminalInfo> = lock(&TERMS).values().map(|t| t.info()).collect();
    all.sort_by(|a, b| (&a.session_id, a.number).cmp(&(&b.session_id, b.number)));
    all
}

/// Sessions with a terminal waiting on the reader, for the asking flags.
pub fn asking() -> Vec<String> {
    lock(&TERMS).values().filter(|t| lock(&t.inner).needs_you()).map(|t| t.session_id.clone()).collect()
}

/// Loads what an earlier run left — every terminal it held ended with it —
/// and starts the poll. Terminals of a session no longer here are dropped.
pub async fn start(sink: Sink) {
    let _ = SINK.set(sink);
    match store::app_subdir("terminals").await {
        Ok(dir) => drop(DIR.set(dir)),
        Err(e) => eprintln!("[terminal] no folder for terminals: {e:#}"),
    }
    if let Some(dir) = dir() {
        let mut entries = match tokio::fs::read_dir(&dir).await {
            Ok(entries) => entries,
            Err(_) => return,
        };
        while let Ok(Some(entry)) = entries.next_entry().await {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                if path.to_string_lossy().ends_with(".tmp") {
                    let _ = tokio::fs::remove_file(&path).await;
                }
                continue;
            }
            let Some(mut meta) = tokio::fs::read(&path).await.ok().and_then(|b| serde_json::from_slice::<Meta>(&b).ok()) else {
                continue;
            };
            let alive = store::get_session_index_item(&meta.session_id).await.ok().flatten().is_some_and(|i| !i.archived);
            if !alive {
                forget_files(&meta.id).await;
                continue;
            }
            if meta.ended.is_none() {
                meta.ended = Some(Ended { reason: EndReason::Restart, code: None, at: now_rfc3339() });
                let _ = write_atomic(&path, &serde_json::to_vec(&meta).unwrap_or_default());
            }
            let log = log_path(&meta.id).and_then(|p| std::fs::read(p).ok()).unwrap_or_default();
            let keep = log.len().min(RING);
            let ring = log[log.len() - keep..].to_vec();
            let start = meta.log_start + (log.len() - keep) as u64;
            let term = Arc::new(Term::new(meta, ring, start, None));
            lock(&TERMS).insert(term.id.clone(), term);
        }
    }
    tokio::spawn(poll());
}

async fn forget_files(id: &str) {
    for path in [meta_path(id), log_path(id)].into_iter().flatten() {
        let _ = tokio::fs::remove_file(path).await;
    }
}

impl Term {
    fn new(meta: Meta, ring: Vec<u8>, start: u64, running: Option<Running>) -> Self {
        let rows = std::num::NonZeroU16::new(meta.rows).unwrap_or(std::num::NonZeroU16::MIN);
        let cols = std::num::NonZeroU16::new(meta.cols).unwrap_or(std::num::NonZeroU16::MIN);
        let mut screen = vt100::Parser::new(rows, cols, 1000);
        screen.process(&ring);
        let end = start + ring.len() as u64;
        let log = if meta.private { None } else { log_path(&meta.id).and_then(|p| open_log(&p)) };
        let log_len = log.as_ref().and_then(|f| f.metadata().ok()).map_or(0, |m| m.len());
        Term {
            id: meta.id.clone(),
            session_id: meta.session_id.clone(),
            inner: Mutex::new(Inner {
                meta,
                ring,
                start,
                end,
                screen,
                scanner: Default::default(),
                prompt: None,
                at_prompt: false,
                integrated: false,
                next_line: None,
                command: None,
                last_done: None,
                pending: None,
                ports: Vec::new(),
                waiting: None,
                agent: None,
                user_key_at: None,
                user_typed: false,
                submitted: Default::default(),
                submitted_seq: 0,
                write_seq: 0,
                writer_closed: false,
                pending_orphaned: None,
                pending_missed_start: None,
                pending_missed_ready_at: 0,
                prompt_ready_count: 0,
                is_ready: false,
                ready_at: None,
                prev_ready_at: None,
                ready_count_end: 0,
                no_prompt_end: false,
                prompt_cycle_open: false,
                queued_bytes: 0,
                next_generation: 0,
                opened: Instant::now(),
                agent_read: end,
                agent_seen: None,
                subs: HashMap::new(),
                driver: None,
                running,
                stop: None,
                last_output: Instant::now(),
                log,
                log_len,
                waits: 0,
                ending: false,
                finished_at: None,
                finished_by_agent: false,
                finished_end: 0,
                sweep_checked: None,
            }),
            changed: Notify::new(),
            disk: Mutex::new(false),
        }
    }
}

/// Opens a terminal in the session's folder, on this machine. An agent's
/// opens are background routine work unless `visible` says the user asked
/// for this work by name (#425); the reader's own opens are always shown.
pub async fn open(session_id: &str, by: Who, name: Option<String>, size: Option<(u16, u16)>, visible: bool) -> Result<Arc<Term>> {
    let _admission = crate::cloud_retirement::admit().await?;
    let _lifecycle = crate::session_processes::lock(session_id).await;
    let item = store::get_session_index_item(session_id).await?.with_context(|| format!("no session {session_id}"))?;
    if item.archived {
        bail!("This session is settled. Unsettle it to open a terminal.");
    }
    if item.sleeping {
        bail!("This session is asleep. Wake it to open a terminal.");
    }
    let mine = of_session(session_id);
    if mine.iter().filter(|t| lock(&t.inner).running.is_some()).count() >= PER_SESSION {
        bail!("This session already has {PER_SESSION} terminals running. End one first.");
    }
    // The reader's own opens are counted by the app, which alone knows tab or drawer.
    if by == Who::Agent {
        crate::analytics::track("feature_used", json!({ "feature": "terminal_open", "by": "agent" }));
    }
    let cwd = [&item.cwd, &item.project_path]
        .into_iter()
        .find(|p| !p.is_empty() && std::path::Path::new(p).is_dir())
        .cloned()
        .or_else(|| std::env::home_dir().map(|h| h.to_string_lossy().into_owned()))
        .context("this session's folder is gone")?;
    let (cols, rows) = size.unwrap_or(DEFAULT_SIZE);
    let (cols, rows) = (cols.clamp(10, 500), rows.clamp(2, 300));
    let spawned = pty::spawn(&cwd, cols, rows, session_id).await?;
    Ok(launch(session_id, by, name, cwd, (cols, rows), spawned, false, by == Who::Agent && !visible))
}

/// Runs one program on a pty of its own, as the reader's private terminal in
/// `session_id`'s tab row: an agent's own sign-in on a Wain Cloud machine
/// (#257). Its output stays in memory, never on disk, the agent's `wain
/// terminal` never sees it, and a restart forgets it. The session need not be
/// on this machine yet, since a Cloud task's first prompt waits on the
/// sign-in; the id only says whose tab it draws in.
pub async fn open_private(session_id: &str, cwd: &str, program: portable_pty::CommandBuilder) -> Result<Arc<Term>> {
    let _admission = crate::cloud_retirement::admit().await?;
    let (cols, rows) = DEFAULT_SIZE;
    let spawned = pty::spawn_program(program, cwd, cols, rows).await?;
    Ok(launch(session_id, Who::User, None, cwd.to_string(), (cols, rows), spawned, true, false))
}

/// Sign-in PTYs have no session process scope while waiting for their first prompt.
pub(crate) fn has_private_terminal() -> bool {
    let terms: Vec<_> = lock(&TERMS).values().cloned().collect();
    terms.iter().any(|term| {
        let inner = lock(&term.inner);
        inner.meta.private && inner.running.is_some()
    })
}

/// The next free terminal number in a session, never at or below a number
/// the sweep has closed there: replies name a terminal by number, and a
/// reused number would put the agent's next command in a different shell.
fn next_number(session_id: &str, taken: &[u32]) -> u32 {
    let floor = lock(&SWEPT_MAX).get(session_id).copied().unwrap_or(0);
    (floor + 1..).find(|n| !taken.contains(n)).unwrap_or(floor + 1)
}

/// Registers a spawned pty as a terminal and starts its loops.
fn launch(session_id: &str, by: Who, name: Option<String>, cwd: String, (cols, rows): (u16, u16), spawned: pty::Spawned, private: bool, background: bool) -> Arc<Term> {
    let taken: Vec<u32> = of_session(session_id).iter().map(|t| lock(&t.inner).meta.number).collect();
    let number = next_number(session_id, &taken);
    let id = uuid::Uuid::now_v7().to_string();
    let meta = Meta {
        id: id.clone(),
        session_id: session_id.to_string(),
        number,
        name: name.map(|n| n.trim().to_string()).filter(|n| !n.is_empty()),
        opened_by: by,
        cwd,
        created_at: now_rfc3339(),
        kept: false,
        marks: Vec::new(),
        mark_seq: 0,
        log_start: 0,
        ended: None,
        last_exit: None,
        last_command: None,
        cols,
        rows,
        private,
        background,
    };
    let pty::Spawned { master, reader, writer, child, pid } = spawned;
    let (input, inputs) = std::sync::mpsc::channel::<(Vec<u64>, Vec<u8>, usize)>();
    let term = Arc::new(Term::new(meta, Vec::new(), 0, Some(Running { master, input, pid })));
    term.save();
    lock(&TERMS).insert(id.clone(), term.clone());

    // Keys in order, off every async thread: a program not reading its input
    // blocks the write, and must never block a connection's loop.
    pty::write_loop(writer, inputs, term.clone());
    let (chunks_tx, chunks) = tokio::sync::mpsc::channel::<Vec<u8>>(64);
    pty::read_loop(reader, chunks_tx);
    tokio::spawn(pump(term.clone(), chunks));
    let exited = pty::wait_loop(child);
    let waiter = term.clone();
    tokio::spawn(async move {
        let code = exited.await.ok().flatten();
        finish(&waiter, EndReason::Exit, code);
    });
    term.changed();
    term
}

async fn pump(term: Arc<Term>, mut chunks: tokio::sync::mpsc::Receiver<Vec<u8>>) {
    while let Some(mut chunk) = chunks.recv().await {
        // Whatever else is already here goes in the same pass: under a flood
        // the batches grow rather than the frames multiplying.
        while chunk.len() < 64 * 1024 {
            match chunks.try_recv() {
                Ok(more) => chunk.extend(more),
                Err(_) => break,
            }
        }
        let mut fx = Effects::default();
        lock(&term.inner).ingest(&term.id, &chunk, &mut fx);
        term.apply(fx);
    }
}

/// The shell is gone: the terminal stays, read-only, until its tab closes.
fn finish(term: &Arc<Term>, reason: EndReason, code: Option<i32>) {
    let mut fx = Effects::default();
    {
        let mut inner = lock(&term.inner);
        if inner.meta.ended.is_some() {
            return;
        }
        let id = term.id.clone();
        inner.finish_command(&id, None, &mut fx);
        // The shell's own end reported as a command's would be a second row.
        fx.report = fx.report.filter(|_| !inner.ending);
        inner.meta.ended = Some(Ended { reason, code, at: now_rfc3339() });
        inner.running = None;
        inner.agent = None;
        inner.waiting = None;
        inner.pending = None;
        fx.changed = true;
        fx.meta = true;
    }
    term.apply(fx);
}

/// Ends a terminal and everything started in it, and forgets it: its tab is gone.
pub async fn end(id: &str) -> Result<()> {
    let term = get(id).context("no such terminal")?;
    let pid = {
        let mut inner = lock(&term.inner);
        inner.ending = true;
        inner.running.as_ref().and_then(|r| r.pid)
    };
    if let Some(pid) = pid {
        pty::kill_tree(pid).await;
    }
    finish(&term, EndReason::Exit, None);
    remove(&term).await;
    Ok(())
}

async fn remove(term: &Arc<Term>) {
    lock(&INPUT_WORKERS).remove(&term.id);
    lock(&TERMS).remove(&term.id);
    {
        let mut inner = lock(&term.inner);
        inner.running = None;
        inner.log = None;
    }
    term.changed.notify_waiters();
    let gone = term.clone();
    let _ = tokio::task::spawn_blocking(move || {
        *lock(&gone.disk) = true;
        for path in [meta_path(&gone.id), log_path(&gone.id)].into_iter().flatten() {
            let _ = std::fs::remove_file(path);
        }
    })
    .await;
    emit(REMOVED, json!({ "id": term.id, "sessionId": term.session_id }));
}

/// The shell pid of every running terminal, for ownership walks that must
/// never class a live session's server as a leftover.
pub(crate) fn live_pids() -> Vec<u32> {
    TERMS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .values()
        .filter_map(|term| lock(&term.inner).running.as_ref().and_then(|r| r.pid))
        .collect()
}

/// The shell pids of one session's running terminals, for the same walks.
/// Off Unix only: there it feeds the descendant snapshot, where Unix scopes
/// already hold the terminal's tree.
#[cfg(not(unix))]
pub(crate) fn live_pids_for(session_id: &str) -> Vec<u32> {
    TERMS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .values()
        .filter(|term| term.session_id == session_id)
        .filter_map(|term| lock(&term.inner).running.as_ref().and_then(|r| r.pid))
        .collect()
}

/// How many of the session's terminals have work of their own running —
/// sleep's blocker list asks before it ends them (#396) — with the identity
/// behind that count: descendant pids and tracked command ids, sorted, for
/// sleep's confirmation token. A foreground command is the obvious half;
/// the other is any live job under the shell, because a dev server started
/// in the background reads as nothing at the prompt once it returns, and
/// scoped cleanup would still kill it. `descendants` includes the shell
/// itself, which is never work of its own. Successive childless built-ins
/// (`read` at a prompt) carry no pid to tell them apart — their command ids
/// are what differs, so both ride along.
pub async fn busy_terminals(session_id: &str) -> (usize, Vec<u32>, Vec<String>) {
    let shells: Vec<(String, Option<String>, Option<String>, Vec<u64>, Option<u32>)> = of_session(session_id)
        .iter()
        .map(|term| {
            let mut inner = lock(&term.inner);
            // Pruned here, so a stale blank line at the front can never
            // consume a later command's acknowledgement.
            inner.prune_submitted();
            (
                term.id.clone(),
                inner.command.as_ref().map(|command| command.id.clone()),
                inner.pending.as_ref().map(|pending| pending.id.clone()),
                inner.submitted.iter().map(|entry| entry.seq).collect(),
                inner.running.as_ref().and_then(|running| running.pid),
            )
        })
        .collect();
    if shells.is_empty() {
        return (0, Vec::new(), Vec::new());
    }
    tokio::task::spawn_blocking(move || {
        let mut busy = 0;
        let mut pids: Vec<u32> = Vec::new();
        let mut commands: Vec<String> = Vec::new();
        for (term_id, command, pending, submitted, pid) in &shells {
            let mut under: Vec<u32> = pid
                .map(|root| {
                    crate::local_servers::descendants(root)
                        .into_iter()
                        .filter(|&p| p != root)
                        .collect()
                })
                .unwrap_or_default();
            if command.is_some() || pending.is_some() || !submitted.is_empty() || !under.is_empty() {
                busy += 1;
                if let Some(id) = command {
                    commands.push(id.clone());
                }
                if let Some(id) = pending {
                    commands.push(format!("pending:{id}"));
                }
                // Terminal-scoped, per outstanding line: two terminals' first
                // submissions, or a second line queued behind a busy shell,
                // must not share an identity across a confirmation.
                for seq in submitted {
                    commands.push(format!("submitted:{term_id}:{seq}"));
                }
                pids.append(&mut under);
            }
        }
        pids.sort_unstable();
        pids.dedup();
        commands.sort();
        (busy, pids, commands)
    })
    .await
    .unwrap_or_default()
}

/// Settling or deleting a session ends its terminals and what they started.
/// Answers how many it ended, for a caller reporting what it stopped (#396).
pub async fn end_session(session_id: &str) -> usize {
    let terms = of_session(session_id);
    let ended = terms.len();
    for term in terms {
        // Shared terminals already went through verified scope cleanup.
        #[cfg(unix)]
        if !lock(&term.inner).meta.private {
            lock(&term.inner).ending = true;
            finish(&term, EndReason::Exit, None);
            remove(&term).await;
            continue;
        }
        let _ = end(&term.id).await;
    }
    lock(&LAST_USED).remove(session_id);
    lock(&SWEPT_MAX).remove(session_id);
    ended
}

/// Ctrl-C to the running command; a second Stop before it ends kills it and
/// everything it started. What it leaves behind once it ends is killed too,
/// so a dev server stopped here leaves nothing holding its port.
async fn stop(term: &Arc<Term>, by: Stopper, typed: bool) -> Result<String> {
    let (command_id, again) = {
        let inner = lock(&term.inner);
        let command = inner.command.as_ref().context("nothing is running in this terminal")?;
        (command.id.clone(), inner.stop.as_ref().is_some_and(|s| s.command_id == command.id))
    };
    let who = if matches!(by, Stopper::Agent) { "agent" } else { "user" };
    crate::analytics::track("feature_used", json!({ "feature": "terminal_stop", "by": who }));
    if again {
        let pids = lock(&term.inner).stop.as_ref().map(|s| s.pids.clone()).unwrap_or_default();
        pty::kill_all(pids).await;
        return Ok("Killed it and everything it started.".into());
    }
    let pids = pty::foreground(term).await;
    let mut fx = Effects::default();
    {
        let mut inner = lock(&term.inner);
        if inner.command.as_ref().map(|c| &c.id) != Some(&command_id) {
            return Ok("It had already ended.".into());
        }
        let id = term.id.clone();
        inner.add_mark(&id, MarkKind::Stopped, Some(&by), None, None);
        inner.stop = Some(Stop { command_id, by, pids });
        if !typed {
            inner.write_seqs(b"\x03", &[], 0)?;
        }
        fx.changed = true;
        fx.meta = true;
    }
    term.apply(fx);
    Ok("Sent Ctrl-C.".into())
}

/// Stopping the agent's turn stops the command it is waiting on in that turn,
/// never one it left running on purpose (#270, decision 3).
pub fn turn_stopped(session_id: &str) {
    for term in shared(session_id) {
        let waited = {
            let inner = lock(&term.inner);
            inner.waits > 0 && inner.command.as_ref().is_some_and(|c| c.by == Who::Agent)
        };
        if waited {
            tokio::spawn(async move {
                let _ = stop(&term, Stopper::User(None), false).await;
            });
        }
    }
}

/// Closes idle agent background terminals (#425): short commands over many
/// turns must not pile up shells. The predicate holds a terminal open for
/// anything the reader touched, anything still running, and any output the
/// agent has not read; this walk adds the last guard — nothing alive under
/// the shell, so a backgrounded dev server or watcher is never the price of
/// closing its tab, and a reply finishing never kills a process. The shell
/// itself is the only thing ended, through the same `end` a reader's close
/// takes.
async fn sweep_idle() {
    let mut candidates: Vec<(Arc<Term>, u32)> = Vec::new();
    for term in lock(&TERMS).values() {
        let mut inner = lock(&term.inner);
        if !inner.idle_to_close() {
            continue;
        }
        let now = Instant::now();
        if inner.sweep_checked.is_some_and(|at| now.duration_since(at) < SWEEP_RECHECK) {
            continue;
        }
        inner.sweep_checked = Some(now);
        // No pid, no walk: unverifiable stays open, as anywhere else here.
        if let Some(pid) = inner.running.as_ref().and_then(|r| r.pid) {
            candidates.push((term.clone(), pid));
        }
    }
    if candidates.is_empty() {
        return;
    }
    let busy: Vec<bool> = tokio::task::spawn_blocking({
        let roots: Vec<u32> = candidates.iter().map(|(_, pid)| *pid).collect();
        move || {
            roots
                .iter()
                // Unverifiable (the listing itself failed) keeps the terminal
                // open, exactly as a child under the shell does.
                .map(|root| crate::local_servers::descendants_checked(*root).map_or(true, |d| d.iter().any(|p| p != root)))
                .collect::<Vec<_>>()
        }
    })
    .await
    .unwrap_or_default();
    // A failed walk answers empty and the zip closes nothing: unverifiable
    // stays open.
    for ((term, _pid), has_descendants) in candidates.into_iter().zip(busy) {
        if has_descendants {
            continue;
        }
        // Rechecked under the lock, and claimed by `ending` before the lock
        // drops: keys typed or lines submitted in between land nowhere
        // (`write_seqs` and `input` refuse an ending terminal), and a
        // reader attach in between promotes it out of the sweep's reach.
        let claimed = {
            let mut inner = lock(&term.inner);
            if inner.idle_to_close() && inner.meta.background {
                inner.ending = true;
                // Retire its number with it: the next terminal opened in
                // this session must not take a number the agent may still
                // address by (`read 2`), swept or not.
                let number = inner.meta.number;
                drop(inner);
                let mut swept = lock(&SWEPT_MAX);
                let floor = swept.entry(term.session_id.clone()).or_insert(0);
                *floor = (*floor).max(number);
                true
            } else {
                false
            }
        };
        if claimed {
            crate::analytics::track("feature_used", json!({ "feature": "terminal_idle_closed" }));
            let _ = end(&term.id).await;
        }
    }
}

/// Watches what a pty alone can say: whether a command runs (for a shell
/// that reports nothing), whether it waits on a password or an answer, its
/// ports, and what a Stop left behind.
async fn poll() {
    let mut tick: u64 = 0;
    loop {
        tokio::time::sleep(Duration::from_millis(500)).await;
        tick += 1;
        let live: Vec<Arc<Term>> = lock(&TERMS).values().filter(|t| lock(&t.inner).running.is_some()).cloned().collect();
        let mut busy = Vec::new();
        for term in &live {
            let probe = pty::probe(term);
            let mut fx = Effects::default();
            {
                let mut inner = lock(&term.inner);
                inner.prune_submitted();
                let id = term.id.clone();
                // Pending whose stamp was dropped (a failed write) with
                // none left carrying its id: settle it with the failure
                // carried to its waiter, or it pins sleep forever.
                let orphaned = inner.pending_orphaned.is_some()
                    && inner.pending_orphaned.as_deref() == inner.pending.as_ref().map(|p| p.id.as_str());
                if orphaned && inner.pending.is_some() && inner.command.is_none() {
                    inner.fail_pending(&id, "its Enter was discarded before the shell saw it", &mut fx);
                }
                // Integrated twin: the line was delivered, then the shell
                // redrew its prompt without a CommandStart — a comment-only
                // line or rejected syntax never starts. Delivery followed
                // by a prompt-ready moment with nothing running settles it
                // the same way, instead of pinning sleep behind a wait
                // that already timed out.
                // Fish never sets at_prompt (PromptStart only, no
                // PromptEnd): there the start-only readiness mark is the
                // idle signal. A missed start (someone else's command ran
                // ahead of pending in the shell) means pending is queued,
                // not skipped — never settle it from this prompt.
                // Barred only until the second prompt-ready moment since
                // the missed start: the first is that command's own
                // redraw (a buffered pending line starts right after it),
                // by the second a still-unmatched pending was skipped.
                let missed_fresh = inner.pending_missed_start.is_some()
                    && inner.prompt_ready_count <= inner.pending_missed_ready_at + 1;
                if inner.integrated
                    && inner.pending.is_some()
                    && inner.command.is_none()
                    && !missed_fresh
                    && (inner.at_prompt || inner.no_prompt_end)
                {
                    let settled = inner.pending.as_ref().is_some_and(|p| {
                        let delivered_at = inner
                            .submitted
                            .iter()
                            .filter(|entry| entry.agent_id.as_deref() == Some(&p.id))
                            .filter_map(|entry| entry.delivered)
                            .max();
                        delivered_at.is_some_and(|at| inner.ready_at.is_some_and(|ready| ready >= at))
                    });
                    if settled {
                        inner.fail_pending(&id, "the shell returned to its prompt without starting it", &mut fx);
                    }
                }
                if !inner.integrated {
                    // No PromptEnd here: retire (screen-checked) on a
                    // poll after exit, when buffered typeahead has echoed.
                    if inner.command.is_none() {
                        inner.retire_foreground_lines();
                    }
                    match (probe.foreground, inner.command.is_some()) {
                        (Some(name), false) => inner.start_command(Some(name), &mut fx),
                        (None, true) => inner.finish_command(&id, None, &mut fx),
                        _ => {}
                    }
                    // A command too quick for the poll to see still ran —
                    // but the clock is the pending submission's delivery,
                    // not the Run call: type_in can spend the Run clock
                    // waiting for the lifecycle lock (a sleep in flight),
                    // and the first poll after a late delivery must not
                    // report finished a command the shell has barely seen.
                    let pending_delivered_at = inner.pending.as_ref().and_then(|p| {
                        inner
                            .submitted
                            .iter()
                            .filter(|entry| entry.agent_id.as_deref() == Some(&p.id))
                            .filter_map(|entry| entry.delivered)
                            .max()
                    });
                    if pending_delivered_at.is_some_and(|at| at.elapsed() > Duration::from_secs(3))
                        && inner.command.is_none()
                    {
                        inner.start_command(None, &mut fx);
                        inner.finish_command(&id, None, &mut fx);
                    }
                }
                if inner.command.is_some() {
                    busy.push(term.clone());
                    let was = inner.waiting;
                    let quiet = inner.last_output.elapsed() >= QUIET;
                    inner.waiting = if probe.password {
                        Some(Waiting::Password)
                    } else if quiet && probe.line_mode && inner.command.as_ref().is_some_and(|c| c.by == Who::Agent) {
                        let (row, _) = inner.screen.screen().cursor_position();
                        text::looks_like_question(&inner.row_text(row, 0)).then_some(Waiting::Input)
                    } else {
                        None
                    };
                    if inner.waiting != was {
                        fx.changed = true;
                        fx.needs_you = inner.needs_you();
                    }
                } else if !inner.ports.is_empty() || inner.waiting.is_some() {
                    inner.ports.clear();
                    inner.waiting = None;
                    fx.changed = true;
                }
            }
            term.apply(fx);
        }
        // Ended terminals keep no submissions: nothing they held can become
        // work, and the deque would otherwise outlive its shell.
        for term in lock(&TERMS).values() {
            let mut inner = lock(&term.inner);
            if inner.running.is_none() {
                inner.submitted.clear();
            }
        }
        if !busy.is_empty() {
            crate::idle::touch(crate::idle::Kind::Terminal);
        }
        if tick % 6 == 0 && !busy.is_empty() {
            let roots: Vec<u32> = busy.iter().filter_map(|t| lock(&t.inner).running.as_ref().and_then(|r| r.pid)).collect();
            let ports = tokio::task::spawn_blocking(move || crate::local_servers::ports_under(&roots)).await.unwrap_or_default();
            let mut ports = ports.into_iter();
            for term in busy.iter().filter(|t| lock(&t.inner).running.as_ref().and_then(|r| r.pid).is_some()) {
                let found = ports.next().unwrap_or_default();
                let moved = {
                    let mut inner = lock(&term.inner);
                    let moved = inner.ports != found;
                    inner.ports = found;
                    moved
                };
                if moved {
                    term.changed();
                }
            }
        }
        sweep_idle().await;
    }
}

// ---------------------------------------------------------------------------
// The serve wire.

/// The commands a connection answers in its own loop, in the order sent: keys
/// must reach the shell in the order typed, and an attach must register before
/// the output that follows it.
pub const COMMANDS: &[&str] = &[
    "terminal_list",
    "terminal_open",
    "terminal_attach",
    "terminal_detach",
    "terminal_input",
    "terminal_resize",
    "terminal_stop",
    "terminal_end",
    "terminal_rename",
    "terminal_keep",
    "terminal_takeover",
];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Client {
    /// The client's own id for this window or device, to tell drivers apart.
    #[serde(default)]
    client: String,
    /// What the strip says while this one drives: "Ismat's iPhone".
    #[serde(default)]
    label: String,
    /// The reader's name, for "Stopped by Ismat".
    #[serde(default)]
    name: Option<String>,
}

fn args<T: for<'de> Deserialize<'de>>(cmd: &str, args: Value) -> Result<T, String> {
    let args = if args.is_null() { json!({}) } else { args };
    serde_json::from_value(args).map_err(|e| format!("invalid arguments to {cmd}: {e}"))
}

fn term_arg(id: &str) -> Result<Arc<Term>, String> {
    get(id).ok_or_else(|| "This terminal is gone.".to_string())
}

/// One queued key frame for a terminal's input worker.
struct InputFrame {
    term: Arc<Term>,
    conn: u64,
    /// The subscription generation this frame was queued under, rechecked
    /// after the lifecycle wait in input().
    generation: u64,
    /// The submission sequences this frame's line endings stamped at
    /// enqueue: marked delivered when its write lands, dropped whole when
    /// the frame is refused.
    seqs: Vec<u64>,
    data: Vec<u8>,
    replies: tokio::sync::mpsc::UnboundedSender<String>,
    reply: Box<dyn FnOnce(Result<Value, String>) -> String + Send>,
}

/// Per-terminal FIFO workers for reader keys. Input takes the session's
/// lifecycle lock, which a send can hold for as long as an extension answer
/// takes — awaiting it in the serve read loop would park every later command
/// on that socket behind one key, including the answer being waited on.
/// One worker per terminal keeps that terminal's keys in order (later Enter
/// cannot overtake earlier bytes) while other terminals' keys — a Ctrl-C on
/// another session — proceed, and the socket keeps dispatching.
static INPUT_WORKERS: std::sync::LazyLock<Mutex<HashMap<String, tokio::sync::mpsc::UnboundedSender<InputFrame>>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

/// How many lines in `data` would stamp a submission, given whether the
/// subscription is already inside a bracketed paste. The admission count
/// and the stamp scan are the same question, answered twice.
fn count_submissions(data: &[u8], mut paste: bool) -> usize {
    let mut lines = 0;
    let mut i = 0;
    while i < data.len() {
        if data[i] == 0x1b && data.get(i + 1) == Some(&b'[') {
            if data.get(i + 2..i + 5) == Some(b"200") && data.get(i + 5) == Some(&b'~') {
                paste = true;
                i += 6;
                continue;
            }
            if data.get(i + 2..i + 5) == Some(b"201") && data.get(i + 5) == Some(&b'~') {
                paste = false;
                i += 6;
                continue;
            }
        }
        match data[i] {
            b'\n' => {
                if !paste {
                    lines += 1;
                }
                i += 1;
            }
            b'\r' => {
                if !paste {
                    lines += 1;
                }
                i += if data.get(i + 1) == Some(&b'\n') { 2 } else { 1 };
            }
            _ => i += 1,
        }
    }
    lines
}

/// Admission bounds for one logical write, whole: queued submissions and
/// queued bytes behind the lifecycle lock. Breaching either refuses the
/// write whole — admitted writes are never partially queued.
const MAX_QUEUED_LINES: usize = 128;
const MAX_QUEUED_BYTES: usize = 1024 * 1024;

fn queue_input(
    conn: u64,
    term: Arc<Term>,
    data: Vec<u8>,
    replies: &tokio::sync::mpsc::UnboundedSender<String>,
    reply: Box<dyn FnOnce(Result<Value, String>) -> String + Send>,
) {
    if data.is_empty() {
        let _ = replies.send(reply(Ok(Value::Null)));
        return;
    }
    let sender = {
        let mut workers = lock(&INPUT_WORKERS);
        match workers.get(&term.id) {
            Some(sender) => sender.clone(),
            None => {
                let (sender, mut frames) = tokio::sync::mpsc::unbounded_channel::<InputFrame>();
                tokio::spawn(async move {
                    while let Some(frame) = frames.recv().await {
                        let answer = input(&frame.term, frame.conn, frame.generation, &frame.seqs, &frame.data).await.map(|()| Value::Null);
                        if answer.is_err() {
                            // Refused before the PTY write: the writer never
                            // releases these bytes, so do it here or enough
                            // refusals wedge the terminal at the byte cap.
                            let mut inner = lock(&frame.term.inner);
                            inner.drop_submitted(&frame.seqs);
                            inner.queued_bytes = inner.queued_bytes.saturating_sub(frame.data.len());
                        }
                        // queued_bytes is released by the PTY writer when the
                        // bytes are actually written, not here at channel send.
                        let _ = frame.replies.send((frame.reply)(answer));
                    }
                });
                workers.insert(term.id.clone(), sender.clone());
                sender
            }
        }
    };
    // Captured and stamped at enqueue, before any lock wait: the generation
    // this frame belongs to, and — per line ending in it — the submissions
    // themselves, so a sleep scanning blockers sees work still queued in
    // this worker (however long the lock wait ahead of it takes), not only
    // work already written. A multi-line paste stamps every line: each is
    // acknowledged, and can be stopped, separately.
    // Admission, stamping and enqueue are one operation under this lock:
    // two attached clients cannot both spend the same free line slots, and
    // the stamps' order is the worker FIFO's order by construction. A
    // refusal stamps and enqueues nothing, answers one error, and says so
    // in the terminal itself — the shipped clients drop terminal_input
    // error replies, so the reply alone would vanish silently.
    {
        let mut inner = lock(&term.inner);
        let frame_lines = count_submissions(&data, inner.subs.get(&conn).is_some_and(|sub| sub.paste));
        let queued_lines = inner.submitted.iter().filter(|entry| entry.delivered.is_none()).count();
        if queued_lines + frame_lines > MAX_QUEUED_LINES
            || inner.queued_bytes + data.len() > MAX_QUEUED_BYTES
        {
            let mut fx = Effects::default();
            inner.ingest(
                &term.id,
                b"\r\n[Wain] Input refused: too much is queued for this terminal. None of it reached the shell.\r\n",
                &mut fx,
            );
            drop(inner);
            term.apply(fx);
            let _ = replies.send(reply(Err("Too much input is queued for this terminal. Try again in a moment.".into())));
            return;
        }
        inner.queued_bytes += data.len();
        let generation = inner.subs.get(&conn).map_or(0, |sub| sub.generation);
        // One stamp per submitted line: a line ending outside a bracketed
        // paste. Paste newlines are text still being edited — the Enter
        // after the closing marker is the submission.
        let mut paste = inner.subs.get(&conn).is_some_and(|sub| sub.paste);
        // The line being typed, across frames: ordinary typing sends text
        // and Enter separately, so the Enter frame alone stamps empty. The
        // accumulated bytes are what CommandStart will report.
        let mut line: Vec<u8> = inner.subs.get(&conn).map_or_else(Vec::new, |sub| sub.line.clone());
        let mut unknown = inner.subs.get(&conn).is_some_and(|sub| sub.line_unknown);
        let mut seqs = Vec::new();
        let mut i = 0;
        while i < data.len() {
            if data[i] == 0x1b && data.get(i + 1) == Some(&b'[') {
                if data.get(i + 2..i + 5) == Some(b"200") && data.get(i + 5) == Some(&b'~') {
                    paste = true;
                    i += 6;
                    continue;
                }
                if data.get(i + 2..i + 5) == Some(b"201") && data.get(i + 5) == Some(&b'~') {
                    paste = false;
                    i += 6;
                    continue;
                }
            }
            match data[i] {
                b'\n' => {
                    if paste {
                        if line.len() < 512 {
                            line.push(b'\n');
                        } else {
                            unknown = true;
                        }
                    } else {
                        let text = String::from_utf8_lossy(&line);
                        seqs.push(inner.stamp_submitted(false, conn, generation, &text, unknown, None));
                        line.clear();
                        unknown = false;
                    }
                    i += 1;
                }
                b'\r' => {
                    let following = data.get(i + 1) == Some(&b'\n');
                    if paste {
                        if !following && line.len() < 512 {
                            line.push(b'\n');
                        } else if !following {
                            unknown = true;
                        }
                    } else {
                        let text = String::from_utf8_lossy(&line);
                        seqs.push(inner.stamp_submitted(false, conn, generation, &text, unknown, None));
                        line.clear();
                        unknown = false;
                    }
                    i += if following { 2 } else { 1 };
                }
                // Ctrl-C and Ctrl-U both discard the line being edited.
                0x03 | 0x15 => {
                    line.clear();
                    unknown = false;
                    i += 1;
                }
                0x7f | 0x08 => {
                    line.pop();
                    i += 1;
                }
                0x1b => {
                    // An escape sequence editing the line in ways not modelled
                    // here: the reconstructed text may be wrong, so say so and
                    // never ack-match this line by guess.
                    unknown = true;
                    i += 1;
                }
                b'\t' => {
                    if line.len() < 512 {
                        line.push(b'\t');
                    } else {
                        unknown = true;
                    }
                    i += 1;
                }
                b if b >= 0x20 => {
                    if line.len() < 512 {
                        line.push(b);
                    } else {
                        unknown = true;
                    }
                    i += 1;
                }
                _ => {
                    unknown = true;
                    i += 1;
                }
            }
        }
        let foreground = inner.command.is_some();
        if let Some(sub) = inner.subs.get_mut(&conn) {
            sub.paste = paste;
            // Any key bytes while a program ran count as foreground
            // activity, printable or not (a control key that exits an
            // editor adds no line bytes but must still retire at exit).
            sub.line_in_foreground = if foreground && !data.is_empty() {
                true
            } else if line.is_empty() {
                false
            } else {
                sub.line_in_foreground
            };
            sub.line = line;
            sub.line_unknown = unknown;
        }
        // Enqueued inside the same lock hold that stamped: submission order
        // and worker FIFO order cannot diverge between two clients.
        let _ = sender.send(InputFrame { term: term.clone(), conn, generation, seqs, data, replies: replies.clone(), reply });
        return;
    };
}

/// Answers one terminal command for connection `conn`. `reply` builds the
/// reply frame; an attach queues it before it registers, under the
/// terminal's lock, so no output can overtake the snapshot it describes.
pub fn call(
    conn: u64,
    outbox: &Arc<Outbox>,
    replies: &tokio::sync::mpsc::UnboundedSender<String>,
    cmd: &str,
    raw: Value,
    reply: impl FnOnce(Result<Value, String>) -> String + Send + 'static,
) {
    // A macro, not a closure: each arm moves `reply` on its own.
    macro_rules! send {
        ($answer:expr) => {
            drop(replies.send(reply($answer)))
        };
    }
    match cmd {
        "terminal_list" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                session_id: Option<String>,
            }
            match args::<A>(cmd, raw) {
                Ok(A { session_id }) => {
                    let list: Vec<TerminalInfo> = infos().into_iter().filter(|t| session_id.as_ref().is_none_or(|s| &t.session_id == s)).collect();
                    send!(Ok(serde_json::to_value(list).unwrap_or_default()));
                }
                Err(e) => send!(Err(e)),
            }
        }
        "terminal_open" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                session_id: String,
                #[serde(default)]
                cols: Option<u16>,
                #[serde(default)]
                rows: Option<u16>,
                #[serde(default)]
                name: Option<String>,
            }
            let a = match args::<A>(cmd, raw) {
                Ok(a) => a,
                Err(e) => return send!(Err(e)),
            };
            let replies = replies.clone();
            tokio::spawn(async move {
                let size = a.cols.zip(a.rows);
                let answer = open(&a.session_id, Who::User, a.name, size, true)
                    .await
                    .map(|t| serde_json::to_value(t.info()).unwrap_or_default())
                    .map_err(|e| format!("{e:#}"));
                let _ = replies.send(reply(answer));
            });
        }
        "terminal_attach" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                id: String,
                #[serde(default)]
                cols: Option<u16>,
                #[serde(default)]
                rows: Option<u16>,
                /// On screen now: this device takes the terminal's size.
                #[serde(default)]
                show: bool,
                #[serde(flatten)]
                client: Client,
            }
            let a = match args::<A>(cmd, raw) {
                Ok(a) => a,
                Err(e) => return send!(Err(e)),
            };
            let term = match term_arg(&a.id) {
                Ok(t) => t,
                Err(e) => return send!(Err(e)),
            };
            let (moved, promoted) = {
                let mut inner = lock(&term.inner);
                let mut items = Vec::new();
                let start = inner.start;
                let sent = inner.frames(&term.id, start, 0, &mut items).unwrap_or(Sent { at: start, mark: 0 });
                let (cols, rows) = (a.cols.unwrap_or(inner.meta.cols), a.rows.unwrap_or(inner.meta.rows));
                // An active subscription reattaching (a scrollback refresh)
                // keeps its generation — and its bracketed-paste state, so a
                // refresh landing inside a paste does not turn the paste's
                // remaining newlines into submissions. Only a fresh
                // attachment mints a generation.
                let (generation, paste, line, line_unknown, line_in_foreground) = match inner.subs.get(&conn) {
                    // Same-generation refresh keeps the line and whether it
                    // was typed into a foreground program: resetting the
                    // flag would resurrect the consumed-keys lockout.
                    Some(sub) => (sub.generation, sub.paste, sub.line.clone(), sub.line_unknown, sub.line_in_foreground),
                    None => {
                        inner.next_generation += 1;
                        (inner.next_generation, false, Vec::new(), false, false)
                    }
                };
                inner.subs.insert(
                    conn,
                    Sub { outbox: outbox.clone(), client: a.client.client, label: a.client.label, name: a.client.name, cols, rows, generation, paste, line, line_unknown, line_in_foreground },
                );
                let moved = (a.show && inner.running.is_some()) && inner.drive(conn);
                // On screen now is the reader taking this terminal over:
                // shown from here on, whatever opened it (#425).
                let promoted = a.show && inner.meta.background;
                if promoted {
                    inner.meta.background = false;
                }
                let info = inner.info(&term.id);
                // Queued before the pending entry: `take` drains entries first,
                // so any entry it finds has its reply waiting to go ahead.
                lock(&outbox.first).push(reply(Ok(json!({ "info": info, "start": start, "items": items }))));
                // Registered with what the snapshot left out, so a split
                // character still arrives.
                let mut pending = lock(&outbox.pending);
                pending.remove(&term.id);
                if sent.at < inner.end {
                    pending.insert(term.id.clone(), sent);
                }
                drop(pending);
                outbox.ready.notify_one();
                (moved, promoted)
            };
            if promoted {
                term.save();
            }
            if moved || promoted {
                term.changed();
            }
        }
        "terminal_detach" => {
            #[derive(Deserialize)]
            struct A {
                id: String,
            }
            match args::<A>(cmd, raw) {
                Ok(A { id }) => {
                    if let Some(term) = get(&id) {
                        lock(&term.inner).subs.remove(&conn);
                    }
                    lock(&outbox.pending).remove(&id);
                    send!(Ok(Value::Null));
                }
                Err(e) => send!(Err(e)),
            }
        }
        "terminal_input" => {
            #[derive(Deserialize)]
            struct A {
                id: String,
                data: String,
            }
            let a = match args::<A>(cmd, raw) {
                Ok(a) => a,
                Err(e) => return send!(Err(e)),
            };
            let term = match term_arg(&a.id) {
                Ok(t) => t,
                Err(e) => return send!(Err(e)),
            };
            // One queue item carries the whole write, admitted, stamped and
            // enqueued atomically inside queue_input: its bytes stay
            // contiguous in the terminal's FIFO even against another
            // attached client's keys.
            queue_input(conn, term, a.data.into_bytes(), replies, Box::new(reply));
        }
        "terminal_resize" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct A {
                id: String,
                cols: u16,
                rows: u16,
                /// The tab came on screen: take the size even if another drives.
                #[serde(default)]
                claim: bool,
            }
            let a = match args::<A>(cmd, raw) {
                Ok(a) => a,
                Err(e) => return send!(Err(e)),
            };
            let term = match term_arg(&a.id) {
                Ok(t) => t,
                Err(e) => return send!(Err(e)),
            };
            let moved = {
                let mut inner = lock(&term.inner);
                let driving = inner
                    .subs
                    .get(&conn)
                    .is_some_and(|s| inner.driver.as_ref().is_none_or(|d| d.client == s.client));
                if let Some(sub) = inner.subs.get_mut(&conn) {
                    sub.cols = a.cols;
                    sub.rows = a.rows;
                }
                (driving || a.claim) && inner.running.is_some() && inner.drive(conn)
            };
            if moved {
                term.save();
                term.changed();
            }
            send!(Ok(Value::Null));
        }
        "terminal_stop" => {
            #[derive(Deserialize)]
            struct A {
                id: String,
            }
            let a = match args::<A>(cmd, raw) {
                Ok(a) => a,
                Err(e) => return send!(Err(e)),
            };
            let term = match term_arg(&a.id) {
                Ok(t) => t,
                Err(e) => return send!(Err(e)),
            };
            let by = lock(&term.inner).subs.get(&conn).and_then(|s| s.name.clone());
            let replies = replies.clone();
            tokio::spawn(async move {
                let answer = stop(&term, Stopper::User(by), false).await.map(Value::String).map_err(|e| format!("{e:#}"));
                let _ = replies.send(reply(answer));
            });
        }
        "terminal_end" => {
            #[derive(Deserialize)]
            struct A {
                id: String,
            }
            let a = match args::<A>(cmd, raw) {
                Ok(a) => a,
                Err(e) => return send!(Err(e)),
            };
            let replies = replies.clone();
            tokio::spawn(async move {
                let answer = end(&a.id).await.map(|()| Value::Null).map_err(|e| format!("{e:#}"));
                let _ = replies.send(reply(answer));
            });
        }
        "terminal_rename" => {
            #[derive(Deserialize)]
            struct A {
                id: String,
                name: Option<String>,
            }
            let a = match args::<A>(cmd, raw) {
                Ok(a) => a,
                Err(e) => return send!(Err(e)),
            };
            match term_arg(&a.id) {
                Ok(term) => {
                    let mut inner = lock(&term.inner);
                    inner.meta.name = a.name.map(|n| n.trim().to_string()).filter(|n| !n.is_empty());
                    // The reader naming it is taking it over, as in attach.
                    inner.meta.background = false;
                    drop(inner);
                    term.save();
                    term.changed();
                    send!(Ok(Value::Null));
                }
                Err(e) => send!(Err(e)),
            }
        }
        "terminal_keep" => {
            #[derive(Deserialize)]
            struct A {
                id: String,
                kept: bool,
            }
            let a = match args::<A>(cmd, raw) {
                Ok(a) => a,
                Err(e) => return send!(Err(e)),
            };
            match term_arg(&a.id) {
                Ok(term) => {
                    lock(&term.inner).meta.kept = a.kept;
                    term.save();
                    term.changed();
                    send!(Ok(Value::Null));
                }
                Err(e) => send!(Err(e)),
            }
        }
        "terminal_takeover" => {
            #[derive(Deserialize)]
            struct A {
                id: String,
            }
            let a = match args::<A>(cmd, raw) {
                Ok(a) => a,
                Err(e) => return send!(Err(e)),
            };
            match term_arg(&a.id) {
                Ok(term) => {
                    // The reader's explicit Take over (#425): shown from here
                    // on, and the idle sweep leaves it alone. Answering a
                    // password prompt in it does not do this — see `input`.
                    term.show_to_user();
                    send!(Ok(Value::Null));
                }
                Err(e) => send!(Err(e)),
            }
        }
        _ => send!(Err(format!("unknown command {cmd}"))),
    }
}

/// The reader's keys. Typing takes the terminal's size for this device, and
/// their own Ctrl-C on the agent's command is the same as Stop.
///
/// Typing takes the session's lifecycle lock, as a send does: sleep holds
/// that lock from its blocker check to its cleanup, so keys typed meanwhile
/// land only after the sleep — on terminals it has already ended, which
/// refuse them — never in work the blocker list never saw.
async fn input(term: &Arc<Term>, conn: u64, generation: u64, seqs: &[u64], bytes: &[u8]) -> Result<(), String> {
    let _lifecycle = crate::session_processes::lock(&term.session_id).await;
    let (moved, stop_by) = {
        let mut inner = lock(&term.inner);
        if inner.running.is_none() || inner.ending {
            return Err("This terminal has ended.".into());
        }
        // Checked after the lifecycle wait above, not when the frame was
        // queued: a connection that dropped meanwhile — or detached and
        // reattached on the same socket, generation turned — has its queued
        // frames drained here, unprocessed, instead of landing on a line a
        // reconnect has since changed.
        if !inner.subs.get(&conn).is_some_and(|sub| sub.generation == generation) {
            return Err("This connection is gone.".into());
        }
        let moved = inner.drive(conn);
        // Typing in it is the reader taking it over, as in attach (#425) —
        // bar answering a password prompt, which keeps the run the agent's:
        // the reader came to answer, not to adopt, and Take over is the
        // explicit way to adopt it.
        let promoted = inner.meta.background && inner.waiting != Some(Waiting::Password);
        if promoted {
            inner.meta.background = false;
        }
        inner.user_key_at = Some(Instant::now());
        for &b in bytes {
            match b {
                b'\r' | b'\n' | 0x03 | 0x15 => inner.user_typed = false,
                _ => inner.user_typed = true,
            }
        }
        // Stamped at enqueue (queue_input), not here: a frame still queued
        // behind this one is already visible to sleep's blocker snapshot.
        // Delivery is marked by the PTY writer when these bytes are actually
        // written, not at this channel send: the grace clock starts there.
        let stop_by = (bytes.contains(&0x03)
            && inner.command.as_ref().is_some_and(|c| c.by == Who::Agent)
            && inner.stop.is_none())
        .then(|| inner.subs.get(&conn).and_then(|s| s.name.clone()));
        for entry in inner.submitted.iter_mut().filter(|entry| seqs.contains(&entry.seq)) {
            entry.handed = true;
        }
        inner.write_seqs(bytes, seqs, bytes.len()).map_err(|e| e.to_string())?;
        (moved || promoted, stop_by)
    };
    crate::idle::touch(crate::idle::Kind::Terminal);
    if moved {
        term.save();
        term.changed();
    }
    if let Some(by) = stop_by {
        let term = term.clone();
        tokio::spawn(async move {
            let _ = stop(&term, Stopper::User(by), true).await;
        });
    }
    Ok(())
}

/// Hands the serve writer every frame pending for its connection.
pub fn take(outbox: &Outbox) -> Vec<String> {
    let pending: Vec<(String, Sent)> = lock(&outbox.pending).drain().collect();
    let mut frames = std::mem::take(&mut *lock(&outbox.first));
    for (id, sent) in pending {
        let Some(term) = get(&id) else { continue };
        let mut items = Vec::new();
        {
            let inner = lock(&term.inner);
            let next = inner.frames(&id, sent.at, sent.mark, &mut items);
            // Under the lock, so an entry output added since the drain, already
            // covered by these frames, is replaced. A character still arriving
            // is kept, and woken again by the bytes that finish it.
            let mut pending = lock(&outbox.pending);
            match next {
                Some(next) if next.at < inner.end => drop(pending.insert(id.clone(), next)),
                _ => drop(pending.remove(&id)),
            }
            if next.is_none() {
                frames.push(json!({ "event": "terminal_reset", "payload": { "id": id } }).to_string());
            }
        }
        for item in items {
            let event = if item.get("mark").is_some() { "terminal_mark" } else { "terminal_output" };
            frames.push(json!({ "event": event, "payload": item }).to_string());
        }
    }
    frames
}

/// A connection closed: it no longer drives or receives anything. Its
/// queued key frames are left in their terminal's worker, where input()
/// refuses them now their subscription is gone (below) — undelivered, in
/// order, never written.
pub fn connection_closed(conn: u64) {
    for term in lock(&TERMS).values() {
        lock(&term.inner).subs.remove(&conn);
    }
}

// ---------------------------------------------------------------------------
// The agent's side: `wain terminal`.

use wain_proto::{Response, TerminalAction, TerminalRequest};

/// Every answer to the agent masked whole: a command line or a name can carry
/// a token as surely as output can (#270, decision 5).
fn answer(output: impl Into<String>, data: Value) -> Response {
    let masked = serde_json::to_string(&data).ok().and_then(|json| serde_json::from_str(&text::mask(&json)).ok());
    Response::Terminal { output: text::mask(&output.into()), data: masked.unwrap_or(data) }
}

/// Whether the terminal the agent used last is gone for good — swept after
/// going idle (#425), ended by the agent, or closed by the reader. A stale
/// `LAST_USED` entry is the signal: `remove` deliberately leaves it in
/// place, so a default lookup can tell "closed" from "never had one".
fn last_used_gone(session_id: &str) -> bool {
    lock(&LAST_USED).get(session_id).is_some_and(|id| get(id).is_none())
}

/// Finds the terminal a verb names: a number, a name, an id or its start, or
/// with none the one the agent used last, or the session's only one. When
/// the one used last is gone, that is an error rather than a guess at
/// whichever terminal survives: typing into the reader's terminal because
/// the agent's was swept is never the default's to choose.
fn find(session_id: &str, which: Option<&str>) -> Result<Arc<Term>> {
    let terms = shared(session_id);
    if let Some(which) = which.map(str::trim).filter(|w| !w.is_empty()) {
        let w = which.trim_start_matches('#');
        let lower = w.to_lowercase();
        return terms
            .iter()
            .find(|t| {
                let inner = lock(&t.inner);
                inner.meta.number.to_string() == w || inner.name().to_lowercase() == lower
            })
            .or_else(|| terms.iter().find(|t| t.id == w || (w.len() >= 6 && t.id.starts_with(w))))
            .cloned()
            .with_context(|| format!("no terminal {which} in this session. {}", listing(&terms)));
    }
    let last_id = lock(&LAST_USED).get(session_id).cloned();
    if let Some(last) = last_id.as_deref().and_then(|id| terms.iter().find(|t| t.id == id)) {
        return Ok(last.clone());
    }
    if last_id.is_some() {
        bail!("The terminal you used last is gone. Open one with `wain terminal new`, or name one. {}", listing(&terms));
    }
    let live: Vec<&Arc<Term>> = terms.iter().filter(|t| lock(&t.inner).running.is_some()).collect();
    match live.as_slice() {
        [only] => Ok((*only).clone()),
        [] => bail!("this session has no terminal open. Open one with `wain terminal new`."),
        _ => bail!("which terminal? {}", listing(&terms)),
    }
}

fn listing(terms: &[Arc<Term>]) -> String {
    if terms.is_empty() {
        return "It has none.".into();
    }
    let names: Vec<String> = terms.iter().map(|t| { let i = lock(&t.inner); format!("{} ({})", i.name(), i.meta.number) }).collect();
    format!("It has: {}.", names.join(", "))
}

/// One line per terminal, as `wain terminal ls` prints it.
fn describe(info: &TerminalInfo) -> String {
    let mut line = format!("{}  {}", info.number, info.name);
    line.push_str(match info.opened_by {
        Who::Agent => "  opened by you",
        Who::User => "  opened by the user",
    });
    if info.background {
        line.push_str("  background");
    }
    if let Some(ended) = &info.ended {
        line.push_str(match ended.reason {
            EndReason::Exit => "  ended",
            EndReason::Restart => "  ended when the server restarted",
        });
    } else if let Some(command) = &info.command {
        let by = if command.by == Who::Agent { "you" } else { "the user" };
        line.push_str(&format!("  running `{}` (started by {by})", command.text));
    } else {
        line.push_str("  at the prompt");
        if let (Some(cmd), Some(code)) = (&info.last_command, info.last_exit) {
            line.push_str(&format!(", `{cmd}` exited {code}"));
        }
    }
    for port in &info.ports {
        line.push_str(&format!("  :{port}"));
    }
    match info.waiting {
        Some(Waiting::Password) => line.push_str("  waiting for a password"),
        Some(Waiting::Input) => line.push_str("  waiting for input"),
        None => {}
    }
    line
}

/// Whether this session may type, stop or end: never in Plan mode (#270, decision 7).
async fn may_type(session_id: &str) -> Result<()> {
    let item = store::get_session_index_item(session_id).await?.with_context(|| format!("no session {session_id}"))?;
    if item.permission_mode == crate::events::ApprovalPolicy::Plan {
        bail!("This session is in Plan mode: you can read terminals, but not type into, stop or end them.");
    }
    Ok(())
}

/// Refuses what would type into a password prompt, which only the reader answers.
fn not_a_password(term: &Term) -> Result<()> {
    // Read off the pty now, not the last poll: a prompt that appeared since
    // must still refuse.
    let asking = pty::probe(term).password;
    let inner = lock(&term.inner);
    if inner.running.is_none() {
        bail!("{} has ended. Open another with `wain terminal new`.", inner.name());
    }
    if asking || inner.waiting == Some(Waiting::Password) {
        bail!(
            "{} is asking for a password. Never type one: the user has been asked to type it there. \
             Wait with `wain terminal wait {} --exit`.",
            inner.name(),
            inner.meta.number
        );
    }
    Ok(())
}

/// "You first": waits until the reader's line is empty and they have paused.
/// `check` runs on every pass, so what it refuses (a password prompt, the
/// reader's own command) is judged when the agent types, not when it asked.
async fn gate(term: &Arc<Term>, check: impl Fn(&Term) -> Result<()>) -> Result<Option<Duration>> {
    // `run --new` types the moment the terminal exists, before the shell is listening.
    while lock(&term.inner).shell_starting() {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let started = Instant::now();
    let mut said = false;
    loop {
        if let Err(e) = check(term) {
            if said {
                term.set_agent(None);
            }
            return Err(e);
        }
        let (busy, name) = {
            let inner = lock(&term.inner);
            (inner.user_busy(), inner.name())
        };
        if !busy {
            return Ok(said.then(|| started.elapsed()));
        }
        if !said {
            said = true;
            term.set_agent(Some(AgentActivity { state: AgentState::WaitingForUser, command: None }));
            crate::analytics::feature_used("terminal_agent_waited");
        }
        if started.elapsed() > GATE {
            term.set_agent(None);
            bail!("The user is typing in {name}. Try again later, or ask them; never type over their line.");
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// Types `text` as the agent, a line at a time, each line marked, at a pace
/// the reader can watch. Every write checks for a password prompt first,
/// since an earlier line may have started one.
async fn type_in(term: &Arc<Term>, text: &str, enter: bool, pending_id: Option<&str>) -> Result<()> {
    // The lifecycle lock, as reader keys take it: a sleep in flight either
    // finishes first (this typing then lands on an ended terminal and
    // fails) or waits for the typed line, which its blocker re-read sees.
    let _lifecycle = crate::session_processes::lock(&term.session_id).await;
    // A Run claims its pending slot here, under the same lock: two Runs
    // past the idle gate used to install pending before this wait and
    // overwrite each other, stamping whichever id was current. The loser
    // fails before typing anything; the winner's stamps carry its own id.
    if let Some(pid) = pending_id {
        let mut inner = lock(&term.inner);
        // Both rechecked under the lock: the outer idle gate ran before
        // this wait, and the contender ahead of us may since have moved
        // from pending to a running command — claiming then would type
        // into it.
        if let Some(running) = &inner.command {
            bail!(
                "{} is busy running `{}`. Run it in another terminal: `wain terminal run --new …`.",
                inner.name(),
                running.text
            );
        }
        if inner.pending.is_some() {
            bail!("Another terminal command is already being typed in {}.", inner.name());
        }
        inner.pending = Some(Pending { text: text.to_string(), id: pid.to_string(), at: Instant::now() });
        inner.pending_missed_start = None;
        inner.pending_missed_ready_at = 0;
    }
    crate::analytics::feature_used("terminal_agent_command");
    let lines: Vec<&str> = text.split('\n').collect();
    for (i, line) in lines.iter().enumerate() {
        let line = line.trim_end_matches('\r');
        let shell_prompt;
        {
            let mut inner = lock(&term.inner);
            shell_prompt = inner.command.is_none() && (inner.at_prompt || inner.no_prompt_end);
            // Rechecked under the lifecycle lock: the gate ran before this
            // wait, and a reader frame queued ahead of us has since run —
            // their unfinished line is not ours to type over or submit.
            // Reader-marker only, never the screen: our own coming echo
            // would read as reader typing there.
            if inner.reader_line_busy() {
                bail!("The user is typing in {}. Try again later, or ask them; never type over their line.", inner.name());
            }
            let id = term.id.clone();
            inner.add_mark(&id, MarkKind::Agent, None, None, None);
            inner.agent = Some(AgentActivity { state: AgentState::Typing, command: Some(line.to_string()) });
        }
        term.save();
        term.changed();
        if !shell_prompt {
            // Rollback unverifiable here (answering a foreground program,
            // a Type at an idle shell, an unintegrated prompt): write the
            // line and its Enter in one operation, so no abort checkpoint
            // can strand a partial submission for queued reader keys.
            not_a_password(term)?;
            let submits = i + 1 < lines.len() || enter;
            let seq = if submits {
                let mut inner = lock(&term.inner);
                if inner.reader_line_busy() {
                    bail!("The user is typing in {}. Try again later, or ask them; never type over their line.", inner.name());
                }
                let agent_id = pending_id.map(|pid| pid.to_string());
                Some(inner.stamp_submitted(false, 0, 0, line, false, agent_id))
            } else {
                None
            };
            let mut bytes = line.as_bytes().to_vec();
            if submits {
                bytes.push(b'\r');
            }
            let seqs: Vec<u64> = seq.into_iter().collect();
            term.write(&bytes, &seqs, 0)?;
            continue;
        }
        let chars: Vec<char> = line.chars().collect();
        let step = chars.len().div_ceil(TYPE_STEPS).max(1);
        for chunk in chars.chunks(step) {
            not_a_password(term)?;
            term.write(chunk.iter().collect::<String>().as_bytes(), &[], 0)?;
            tokio::time::sleep(TYPE_STEP).await;
        }
        if i + 1 < lines.len() || enter {
            not_a_password(term)?;
            // Stamped queued, delivered by the writer at the Enter write:
            // the grace clock starts when the PTY actually receives it.
            let busy = {
                let inner = lock(&term.inner);
                inner.reader_line_busy().then(|| inner.name())
            };
            if let Some(name) = busy {
                // Clear our typed-but-unsubmitted line before yielding:
                // reader keys queued behind this typing would otherwise
                // append to it and submit it as theirs. Reaching here at
                // all means a confirmed shell prompt (the streaming path),
                // where Ctrl-U discards the edited line.
                let _ = term.write(b"\x15", &[], 0);
                bail!("The user is typing in {}. Try again later, or ask them; never type over their line.", name);
            }
            let seq = {
                let mut inner = lock(&term.inner);
                let agent_id = pending_id.map(|pid| pid.to_string());
                inner.stamp_submitted(false, 0, 0, line, false, agent_id)
            };
            term.write(b"\r", &[seq], 0)?;
        }
    }
    Ok(())
}

/// What a wait settled on.
enum Settled {
    Found,
    Exited(Done),
    Waiting(Waiting),
    Ended,
    TimedOut,
}

/// Waits for `text` in the output from `from`, or for the command `target`
/// (an agent command id, or a running command's id) to end — returning early
/// when the command waits on input or the terminal ends.
async fn wait_on(term: &Arc<Term>, from: u64, text: Option<&str>, target: Option<String>, timeout: Duration) -> Settled {
    let deadline = Instant::now() + timeout;
    let _watch = Watch::new(term);
    let mut searched = from;
    let settled = loop {
        let notified = term.changed.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        {
            let inner = lock(&term.inner);
            if let Some((text, origin)) = text.zip(search_origin(&inner, from, target.as_deref())) {
                let begin = searched.saturating_sub(text.len() as u64 + 256).max(inner.start).max(origin);
                let seen = text::plain(&inner.ring[(begin - inner.start) as usize..]);
                if seen.contains(text) {
                    break Settled::Found;
                }
                searched = inner.end;
            }
            if let Some(target) = &target {
                let done = inner.last_done.as_ref().filter(|d| &d.id == target || d.agent_id.as_ref() == Some(target));
                if let Some(done) = done {
                    break Settled::Exited(done.clone());
                }
            }
            if inner.running.is_none() {
                break Settled::Ended;
            }
            if let Some(waiting) = inner.waiting {
                break Settled::Waiting(waiting);
            }
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break Settled::TimedOut;
        }
        tokio::select! {
            () = notified => {}
            () = tokio::time::sleep(left.min(Duration::from_millis(500))) => {}
        }
    };
    settled
}

/// A wait on a terminal, counted while it lives: a command ending meanwhile
/// is the wait's to report, not a hidden prompt's, and stopping the turn
/// stops it. Dropped with a cancelled wait too.
struct Watch(Arc<Term>);

impl Watch {
    fn new(term: &Arc<Term>) -> Self {
        lock(&term.inner).waits += 1;
        Watch(term.clone())
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        let mut inner = lock(&self.0.inner);
        inner.waits = inner.waits.saturating_sub(1);
    }
}

/// Where a wait for text starts reading: past the line that typed the
/// command `target`, so its own words never satisfy the wait. `None` while
/// that command has not started.
fn search_origin(inner: &Inner, from: u64, target: Option<&str>) -> Option<u64> {
    let Some(target) = target else { return Some(from) };
    let ours = |id: &str, agent: &Option<String>| id == target || agent.as_deref() == Some(target);
    if inner.integrated {
        let running = inner.command.as_ref().filter(|c| ours(&c.id, &c.agent_id)).map(|c| c.start_at);
        let done = inner.last_done.as_ref().filter(|d| ours(&d.id, &d.agent_id)).map(|d| d.start_at);
        return running.or(done).map(|at| at.max(from));
    }
    // Without integration nothing says where the command began: past the
    // first line after `from`, its echo.
    let begin = from.max(inner.start);
    let tail = &inner.ring[(begin - inner.start) as usize..];
    tail.iter().position(|&b| b == b'\n').map(|i| begin + i as u64 + 1)
}

/// The agent's read: from `from` to now, plain and masked, and the cursor moved.
fn read_new(term: &Term, from: u64, lines: usize) -> String {
    let mut inner = lock(&term.inner);
    let begin = from.max(inner.start);
    // From the start of its line: a shell redrawing the line it was typed on
    // then reads as that one line, not a fragment and the whole.
    let ring = &inner.ring[..(begin - inner.start) as usize];
    let begin = ring.iter().rposition(|&b| b == b'\n').map_or(inner.start, |i| inner.start + i as u64 + 1);
    let out = text::plain(&inner.ring[(begin - inner.start) as usize..]);
    inner.agent_read = inner.end;
    let mut out = text::tail(&out, lines);
    if from < inner.start {
        out = format!("(earlier output is no longer kept)\n{out}");
    }
    text::mask(&out)
}

fn screen_text(term: &Term) -> String {
    let mut inner = lock(&term.inner);
    inner.agent_read = inner.end;
    let contents = inner.screen.screen().contents();
    let trimmed: Vec<&str> = contents.lines().map(str::trim_end).collect();
    let last = trimmed.iter().rposition(|l| !l.is_empty()).map_or(0, |i| i + 1);
    text::mask(&trimmed[..last].join("\n"))
}

fn settled_text(term: &Term, settled: Settled, from: u64) -> String {
    let (name, number) = {
        let inner = lock(&term.inner);
        (inner.name(), inner.meta.number)
    };
    let output = read_new(term, from, 60);
    let head = match settled {
        Settled::Found => "The text appeared.".to_string(),
        Settled::Exited(done) if done.failed.is_some() => {
            format!("`{}` never ran: {}.", done.text, done.failed.as_deref().unwrap_or_default())
        }
        Settled::Exited(done) => match done.stopped {
            Some(Stopper::Agent) => format!("`{}` was stopped.", done.text),
            Some(Stopper::User(name)) => format!(
                "`{}` was stopped by {}. Don't run it again unless they ask.",
                done.text,
                name.as_deref().unwrap_or("the user")
            ),
            None => format!("`{}` {}.", done.text, exited(done.code)),
        },
        Settled::Waiting(Waiting::Password) => format!(
            "{name} is asking for a password. Never type one: the user has been asked to type it there. \
             Wait again with `wain terminal wait {number} --exit`."
        ),
        Settled::Waiting(Waiting::Input) => format!(
            "{name} seems to be waiting for input. Answer with `wain terminal type -t {number} …` or \
             `wain terminal key -t {number} Enter` if you can, or ask the user."
        ),
        Settled::Ended => format!("{name} has ended."),
        Settled::TimedOut => "Still going; the wait timed out. Wait again or read it later.".to_string(),
    };
    format!("{head}\n{output}")
}

/// Answers a `wain terminal` request from the session's own agent.
pub async fn agent(request: TerminalRequest) -> Result<Response> {
    let session_id = request.session_id;
    let session = session_id.as_str();
    match request.action {
        TerminalAction::List => {
            let infos: Vec<TerminalInfo> = shared(session).iter().map(|t| t.info()).collect();
            let text = if infos.is_empty() {
                "No terminals. Open one with `wain terminal new`.".to_string()
            } else {
                infos.iter().map(describe).collect::<Vec<_>>().join("\n")
            };
            Ok(answer(text, serde_json::to_value(infos)?))
        }
        TerminalAction::New { name, visible } => {
            let term = open(session, Who::Agent, name, None, visible).await?;
            term.agent_touched();
            let info = term.info();
            Ok(answer(
                format!("Opened {} ({}) in {}.", info.name, info.number, info.cwd),
                serde_json::to_value(info)?,
            ))
        }
        TerminalAction::Read { terminal, new, lines } => {
            let term = find(session, terminal.as_deref())?;
            term.agent_touched();
            let info = term.info();
            let body = match (new, lines) {
                (true, _) => {
                    let from = lock(&term.inner).agent_read;
                    read_new(&term, from, lines.unwrap_or(400))
                }
                (false, Some(n)) => read_new(&term, 0, n),
                (false, None) => screen_text(&term),
            };
            Ok(answer(format!("{}\n{}", describe(&info), body), json!({ "terminal": info, "text": body })))
        }
        TerminalAction::Run { terminal, command, new, name, visible, wait_for, wait_exit, timeout_secs } => {
            may_type(session).await?;
            let command = command.trim().to_string();
            if command.is_empty() {
                bail!("say what to run");
            }
            // One line is one command the chat can name; later lines would land in whatever the first started.
            if command.contains('\n') {
                bail!("`run` takes one command line. Join commands with `&&` or `;`, or put them in a script.");
            }
            // The one used last was closed (the idle sweep, or the reader):
            // a fresh terminal, as `run` promises, never whichever other
            // terminal happens to be live — often the reader's.
            let last_gone = terminal.is_none() && last_used_gone(session);
            let term = match (new, terminal) {
                (true, _) => open(session, Who::Agent, name, None, visible).await?,
                (false, Some(t)) => find(session, Some(&t))?,
                (false, None) => match find(session, None) {
                    Ok(t) => t,
                    Err(_) if last_gone || shared(session).iter().all(|t| lock(&t.inner).running.is_none()) => {
                        open(session, Who::Agent, name, None, visible).await?
                    }
                    Err(e) => return Err(e),
                },
            };
            // `--visible` on work already running names it for the user, the
            // same takeover a reader's own attach makes (#425).
            if visible {
                term.show_to_user();
            }
            term.agent_touched();
            let idle = |term: &Term| -> Result<()> {
                not_a_password(term)?;
                let inner = lock(&term.inner);
                if let Some(running) = &inner.command {
                    bail!(
                        "{} is busy running `{}`. Run it in another terminal: `wain terminal run --new …`.",
                        inner.name(),
                        running.text
                    );
                }
                Ok(())
            };
            let waited = gate(&term, idle).await?;
            // Counted before typing: a fast command can end before the wait starts.
            let _watch = (wait_for.is_some() || wait_exit).then(|| Watch::new(&term));
            let id = uuid::Uuid::now_v7().simple().to_string();
            let (from, name, number) = {
                let inner = lock(&term.inner);
                (inner.end, inner.name(), inner.meta.number)
            };
            // Pending is claimed inside type_in under the lifecycle lock,
            // by this Run's id; the error path clears only its own.
            if let Err(e) = type_in(&term, &command, true, Some(id.as_str())).await {
                // Only our own claim's activity clears: a contender that
                // lost the claim never owned the Typing state it replaced.
                let ours = {
                    let mut inner = lock(&term.inner);
                    let ours = inner.pending.as_ref().is_some_and(|p| p.id == id);
                    if ours {
                        inner.pending = None;
                        inner.pending_missed_start = None;
                        inner.pending_missed_ready_at = 0;
                    }
                    if inner.pending_orphaned.as_deref() == Some(id.as_str()) {
                        inner.pending_orphaned = None;
                    }
                    ours
                };
                if ours {
                    term.set_agent(None);
                }
                return Err(e);
            }
            {
                let mut inner = lock(&term.inner);
                inner.agent_read = from;
                if inner.agent.as_ref().is_some_and(|a| a.state == AgentState::Typing) {
                    inner.agent = Some(AgentActivity { state: AgentState::Running, command: Some(command.clone()) });
                }
            }
            term.changed();
            let row = AgentEventPayload::TerminalCommand {
                command_id: id.clone(),
                terminal_id: term.id.clone(),
                terminal: name.clone(),
                command: command.clone(),
            };
            log_rows(session, vec![row]).await;
            let mut head = format!("Ran `{command}` in {name} ({number}).");
            if let Some(waited) = waited {
                head.push_str(&format!(" Waited {}s for the user to finish typing first.", waited.as_secs()));
            }
            if wait_for.is_none() && !wait_exit {
                head.push_str(&format!(
                    " Read it with `wain terminal read {number} --new`, or wait with `wain terminal wait {number} --exit`."
                ));
                return Ok(answer(head, json!({ "terminal": term.info(), "commandId": id })));
            }
            let timeout = Duration::from_secs(timeout_secs.unwrap_or(90).min(600));
            let settled = wait_on(&term, from, wait_for.as_deref(), Some(id.clone()), timeout).await;
            Ok(answer(format!("{head}\n{}", settled_text(&term, settled, from)), json!({ "terminal": term.info(), "commandId": id })))
        }
        TerminalAction::Type { terminal, text, enter } => {
            may_type(session).await?;
            let term = find(session, terminal.as_deref())?;
            term.agent_touched();
            let waited = gate(&term, not_a_password).await?;
            let result = type_in(&term, &text, enter, None).await;
            let keep = lock(&term.inner).command.as_ref().is_some_and(|c| c.by == Who::Agent);
            if !keep {
                term.set_agent(None);
            }
            result?;
            let name = lock(&term.inner).name();
            let mut out = format!("Typed into {name}.");
            if let Some(waited) = waited {
                out.push_str(&format!(" Waited {}s for the user to finish typing first.", waited.as_secs()));
            }
            Ok(answer(out, json!({ "terminal": term.info() })))
        }
        TerminalAction::Key { terminal, keys, user_asked } => {
            may_type(session).await?;
            let term = find(session, terminal.as_deref())?;
            term.agent_touched();
            let bytes: Vec<u8> = keys.iter().map(|k| text::key_bytes(k)).collect::<Result<Vec<_>, _>>().map_err(anyhow::Error::msg)?.concat();
            // An interrupt cancels a password prompt rather than answering it.
            let interrupt_only = bytes.iter().all(|b| matches!(b, 0x03 | 0x04 | 0x1a | 0x1c));
            let interrupts = text::interrupts(&bytes);
            let check = |term: &Term| -> Result<()> {
                if !interrupt_only {
                    not_a_password(term)?;
                }
                if interrupts && !user_asked {
                    let inner = lock(&term.inner);
                    let theirs = match &inner.command {
                        Some(c) => c.by == Who::User,
                        None => inner.meta.opened_by == Who::User,
                    };
                    if theirs {
                        bail!(
                            "That would interrupt what the user runs in {}. Send it only when they ask you to, with --user-asked.",
                            inner.name()
                        );
                    }
                }
                Ok(())
            };
            // Stopping its own command is a Stop, which never waits on the reader.
            if interrupts && lock(&term.inner).command.as_ref().is_some_and(|c| c.by == Who::Agent) {
                check(&term)?;
            } else {
                gate(&term, &check).await?;
            }
            // The lifecycle lock, as reader keys and agent typing take it:
            // sleep holds it from blocker scan to cleanup, so an Enter sent
            // through here either lands before the scan (and is stamped a
            // blocker) or waits for the sleep and fails on the ended
            // terminal — never submits a line nobody was shown.
            let _lifecycle = crate::session_processes::lock(&term.session_id).await;
            // Rechecked under the lock: the gate above validated ownership
            // and password state before this wait, and either can have
            // changed while it was queued (a reader command started, a
            // prompt appeared). The write below must not use the stale pass.
            check(&term)?;
            // Rechecked with ownership: the reader may have resumed typing
            // during the lock wait (their worker runs ahead of this key) —
            // an Enter here would submit their unfinished line. The
            // own-command interrupt exception mirrors the gate above.
            let own_interrupt = interrupts
                && lock(&term.inner).command.as_ref().is_some_and(|c| c.by == Who::Agent);
            if !own_interrupt && lock(&term.inner).user_busy() {
                let name = lock(&term.inner).name();
                bail!("The user is typing in {name} right now. Wait for their line to finish, or ask them; never type over it.");
            }
            let seqs: Vec<u64> = if bytes.contains(&b'\r') || bytes.contains(&b'\n') {
                vec![lock(&term.inner).stamp_submitted(false, 0, 0, "", true, None)]
            } else {
                Vec::new()
            };
            term.write(&bytes, &seqs, 0)?;
            let keep = lock(&term.inner).command.as_ref().is_some_and(|c| c.by == Who::Agent);
            if !keep {
                term.set_agent(None);
            }
            let name = lock(&term.inner).name();
            Ok(answer(format!("Sent {} to {name}.", keys.join(" ")), json!({ "terminal": term.info() })))
        }
        TerminalAction::Wait { terminal, for_text, exit, timeout_secs } => {
            let term = find(session, terminal.as_deref())?;
            term.agent_touched();
            if for_text.is_none() && !exit {
                bail!("wait for what? Pass --for <text> or --exit.");
            }
            let (from, target) = {
                let inner = lock(&term.inner);
                let target = inner
                    .command
                    .as_ref()
                    .map(|c| c.agent_id.clone().unwrap_or_else(|| c.id.clone()))
                    .or_else(|| inner.pending.as_ref().map(|p| p.id.clone()));
                (inner.agent_read, target)
            };
            if exit && target.is_none() && for_text.is_none() {
                let inner = lock(&term.inner);
                let last = match (&inner.meta.last_command, inner.meta.last_exit) {
                    (Some(cmd), code) => format!(" The last one, `{cmd}`, {}.", exited(code)),
                    _ => String::new(),
                };
                return Ok(answer(format!("Nothing is running in {}.{last}", inner.name()), json!({ "terminal": inner.info(&term.id) })));
            }
            let timeout = Duration::from_secs(timeout_secs.unwrap_or(90).min(600));
            // The running command bounds a wait for text too: once it ends,
            // nothing more of its output can come.
            let settled = wait_on(&term, from, for_text.as_deref(), target, timeout).await;
            Ok(answer(settled_text(&term, settled, from), json!({ "terminal": term.info() })))
        }
        TerminalAction::Stop { terminal, user_asked } => {
            may_type(session).await?;
            let term = find(session, terminal.as_deref())?;
            term.agent_touched();
            {
                let inner = lock(&term.inner);
                match &inner.command {
                    None => bail!("Nothing is running in {}.", inner.name()),
                    Some(c) if c.by == Who::User && !user_asked => bail!(
                        "`{}` in {} is the user's. Stop it only when they ask you to, with --user-asked.",
                        c.text,
                        inner.name()
                    ),
                    _ => {}
                }
            }
            let said = stop(&term, Stopper::Agent, false).await?;
            Ok(answer(said, json!({ "terminal": term.info() })))
        }
        TerminalAction::End { terminal, user_asked } => {
            may_type(session).await?;
            let term = find(session, terminal.as_deref())?;
            let (name, theirs) = {
                let inner = lock(&term.inner);
                (inner.name(), inner.meta.opened_by == Who::User)
            };
            if theirs && !user_asked {
                bail!("{name} is the user's. End it only when they ask you to, with --user-asked.");
            }
            end(&term.id).await?;
            Ok(answer(format!("Ended {name} and everything started in it."), Value::Null))
        }
        TerminalAction::Rename { terminal, name } => {
            let term = find(session, terminal.as_deref())?;
            lock(&term.inner).meta.name = Some(name.trim().to_string()).filter(|n| !n.is_empty());
            term.save();
            term.changed();
            Ok(answer(format!("Renamed it {}.", lock(&term.inner).name()), json!({ "terminal": term.info() })))
        }
    }
}

#[cfg(test)]
mod tests;
