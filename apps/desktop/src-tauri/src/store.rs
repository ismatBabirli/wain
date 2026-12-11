use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::Arc,
};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::{fs, io::AsyncWriteExt, sync::Mutex};
use ts_rs::TS;
use uuid::Uuid;

use crate::{
    events::{now_rfc3339, AgentEvent, AgentEventPayload, ApprovalPolicy, TurnStatus},
    issues::IssueRef,
    models::{Effort, ModelId},
    session::Harness,
    Fail,
};

/// Driven by [`StatusTracker`](crate::session::StatusTracker). At rest,
/// `Completed` carries the unread mark, and `Idle` clears it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "snake_case")]
pub enum SessionStatus {
    #[default]
    Idle,
    InProgress,
    Completed,
}

#[derive(Debug, Serialize, Deserialize, Clone, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct SessionIndexItem {
    pub session_id: String,
    pub harness: Harness,
    /// Where the agent actually runs. Equals `project_path` for a normal
    /// session; points inside `.claude/worktrees/<name>` for a worktree one.
    pub cwd: String,
    /// Repo root — the grouping key, so worktree sessions still list under
    /// their project rather than each becoming a project of their own.
    pub project_path: String,
    pub branch: Option<String>,
    /// `Some` marks this a worktree session; Claude Code names the branch
    /// `worktree-<name>`.
    pub worktree_name: Option<String>,
    /// This session ran in a worktree and that tree has since been deleted, so
    /// `cwd` is the project root it was moved back to. The distinction is what
    /// keeps `branch` above authoritative: the shared checkout's HEAD describes
    /// whatever else is going on in it, not this session's work.
    #[serde(default)]
    pub worktree_removed: bool,
    pub title: String,
    /// The reader renamed this session, so no generated title may replace it —
    /// neither `title.rs`'s nor one a harness sends of its own (grok's
    /// `session_info_update`), either of which can land after the rename.
    ///
    /// `#[serde(default)]`: an entry written before the field reads as unnamed.
    #[serde(default)]
    pub title_locked: bool,
    /// Remembered per session so switching between sessions restores the model
    /// the user last picked instead of resetting to a default.
    #[serde(default)]
    pub model: ModelId,
    /// `None` for models that take no effort flag.
    ///
    /// In memory this is the true level, [`Effort::Ultra`] included. **On disk
    /// it never is** — see [`encode_effort`], which is the only place the two
    /// differ, and [`decode_effort`], which puts it back.
    #[serde(default)]
    pub effort: Option<Effort>,
    /// The real level, spelled as the wire spells it, where [`Self::effort`] on
    /// disk is a stand-in an older build can read. `None` in memory except
    /// where it holds a spelling this build cannot.
    ///
    /// **A `String` and never an `Effort`, which is the whole point of the
    /// field.** Typed as the enum, the next rung a newer build writes here
    /// would fail this build's line and take the index down with it — the
    /// exact failure the pair exists to prevent, reproduced one level up. A
    /// string can hold a level nobody here has heard of, so it is carried back
    /// out untouched rather than parsed.
    ///
    /// Written rather than folded into `unknown` because a field this build
    /// mints has to have a name it agrees with itself about; carried *through*
    /// an older build by `unknown`'s flatten, which is what makes the round
    /// trip lossless. `skip_serializing_if`, so the ordinary entry is byte
    /// identical to what shipped. `ts(skip)` because it is a storage detail —
    /// every reader above the file boundary reads `effort`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(skip)]
    pub effort_above: Option<String>,
    /// Defaulted so entries written before this field read as the CLI's own
    /// default rather than failing the whole index.
    #[serde(default)]
    pub permission_mode: ApprovalPolicy,
    /// The stance the reader asked for when `permission_mode` holds a
    /// fallback instead (an OpenCode 2 build that ignores delivered
    /// config runs Bypass, #420). Cleared when a spawn runs the requested
    /// stance again, so the original pick is never lost to the fallback.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub fallback_from: Option<ApprovalPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub codex_approval: Option<CodexApproval>,
    /// Whether the session runs at its harness's faster tier.
    ///
    /// **A bool and not an enum, deliberately.** Every harness with a fast mode
    /// has exactly one of them — Claude Code's `fastMode` flag setting, Codex's
    /// `priority` service tier, fx's `fast_mode` — and a two-valued switch is
    /// the honest shape for all three. A variant is also what an older build
    /// sharing `~/.wain` cannot spell, which fails the line and reads the whole
    /// index as no sessions at all; `false` is what a bool degrades to there,
    /// which is a session running at ordinary speed and nothing worse.
    ///
    /// `#[serde(default)]` for that same rule: an entry written before this
    /// field reads as off rather than failing.
    #[serde(default)]
    pub fast: bool,
    /// Defaulted so index entries written before this field parse as `Idle`.
    #[serde(default)]
    pub status: SessionStatus,
    /// The latest main turn ended successfully. Missing on indexes that still need a log backfill.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub finished: Option<bool>,
    /// An instruction, not a record of lineage: the session this one was forked
    /// from, set until the CLI has actually forked. The fork is lazy — copying
    /// this app's own log and index entry is instant, while the CLI's half only
    /// happens on a spawn — so the first send resumes the parent with
    /// `--fork-session` and clears this. Every send after is an ordinary resume.
    ///
    /// Distinct from `parent_session_id` below, which is lineage and permanent:
    /// this one is cleared the moment the CLI carries the fork out.
    #[serde(default)]
    pub fork_from: Option<String>,
    /// The id the harness knows this session by, where that is not our own.
    ///
    /// Claude Code adopts the id the frontend mints, so this stays `None` there
    /// and the two questions never come apart. `codex app-server` mints its own
    /// thread id and hands it back from `thread/start`, so a Codex session has
    /// two ids and this is the mapping between them.
    ///
    /// Ours stays primary — it keys the index, the log filename, the
    /// attachments directory and every `wain` address, and all of those are
    /// written *before* the child answers. This is read by resume alone.
    #[serde(default)]
    pub thread_id: Option<String>,
    /// The issues this session's work is against, newest link last.
    ///
    /// A list because one session really does carry several — three tags in one
    /// prompt is the case this was built for — and a copy rather than an id,
    /// so the panel's tab and the sidebar's row can be drawn with the tracker
    /// unreachable. `serde(default)` so entries written before the field read
    /// as untagged rather than failing the whole index.
    #[serde(default)]
    pub issues: Vec<IssueRef>,
    /// Pull requests the reader put away from this session (#376).
    ///
    /// A dismissal, not a detachment: the branch still carries them and
    /// automatic detection still finds them, but every client filters them out
    /// of what it shows until the reader attaches one again. Nothing is written
    /// to GitHub. Matched on the URL, since a number alone names nothing across
    /// repos and a reused branch can carry a new PR later.
    ///
    /// `serde(default)`: entries written before the field read as none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dismissed_prs: Vec<DismissedPr>,
    /// The session whose agent created this one, for a session created over the
    /// orchestration socket rather than by a person in the composer. `Some` is
    /// also what the depth guard reads: a session that was itself spawned may
    /// not spawn more.
    #[serde(default)]
    pub parent_session_id: Option<String>,
    pub created: String,
    pub modified: String,
    pub archived: bool,
    pub pinned: bool,
    /// Left out of the sidebar, surfacing only as cards beside its parent — a
    /// review session nobody means to read on its own. `wain new --hidden` sets
    /// it, and detaching clears it, since a session with no parent would
    /// surface nowhere.
    ///
    /// `#[serde(default)]`: an entry written before the field reads as shown.
    #[serde(default)]
    pub hidden: bool,
    /// Set aside by the reader: started, not wanted now. The sidebar sinks it
    /// to the end of its project and fades it. Any send clears it.
    #[serde(default)]
    pub aside: bool,
    /// Put to sleep by the reader (#396): agent, terminals and the processes
    /// the session started are stopped, the conversation and worktree kept.
    /// History reads as usual without waking it; any send clears it, resuming
    /// the same conversation through the ordinary path. Independent of
    /// `archived`: a settled session asleep stays asleep when unsettled.
    ///
    /// `#[serde(default)]`: an entry written before the field reads as awake.
    #[serde(default)]
    pub sleeping: bool,
    /// When the server sends this session `continue`, RFC3339 — set when a
    /// turn dies on the usage limit, cleared by any send or once it fires. On
    /// the index rather than in memory so a server restart re-arms it
    /// ([`crate::auto_continue::rearm`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub continue_at: Option<String>,
    /// The reader cancelled the continue above. Kept beside it rather than
    /// clearing it, so they can turn it back on until the time passes.
    #[serde(default)]
    pub continue_off: bool,
    /// A server restart cut this session off (#165), and `continue_at` is its
    /// resume rather than a usage limit's `continue`. With `continue_off` set
    /// it waits on the reader: cancelled, or never resumed (the log's newest
    /// `restart_cut` says why). Cleared with `continue_at`, by any send.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cut: Option<Cut>,
    /// When a restart last resumed this session: a cut landing within ten
    /// minutes of it is a crash loop, and does not resume again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(skip)]
    pub resumed_at: Option<String>,
    /// What a bot's stalled task needs from the reader, one line the bot wrote
    /// with `wain session need`. Drawn only while `at` is no older than
    /// `modified`, so the task moving clears it without a write.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub need: Option<TaskNeed>,
    /// The nearest live session above a bot's sub-task while the task that
    /// started it is settled or deleted, written by [`readopt`]. A bot's task outlives its parent
    /// task, and a client holding the index's active side alone cannot walk
    /// through a settled parent to find the bot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub adopted_by: Option<String>,
    /// The routine this session is one run of (#972). A run lives in its bot's
    /// folder, which otherwise makes a session part of the bot's chat, so every
    /// reader of "the chat" and "the tasks" skips a session carrying this.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub routine_run: Option<String>,
    /// Agents this session ran on before a switch (#1414). Claude Code, grok
    /// and pi keep their conversation under this session's id, so a switch
    /// back to one listed here resumes it. A fork starts with none, since its
    /// copy of the conversation lives only on its current agent.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(skip)]
    pub other_agents: Vec<Harness>,
    /// The log holds an `agent_switched` marker, so a spawn has a hand-over to
    /// look for; a task never switched skips reading its log for one. A fork
    /// inherits it with the copied log.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(skip)]
    pub switched: bool,
    /// Every key this build does not know, carried through untouched.
    ///
    /// The index is rewritten **whole**, and `INDEX_LOCK` is an in-process
    /// mutex — so two Wain builds sharing `~/.wain` do not merely race, they
    /// downgrade each other's schema. The older one round-trips all 200-odd
    /// entries through *its* struct and silently drops every field it cannot
    /// represent. Observed: a released 0.8.2 running beside a dev build erased
    /// `thread_id` from every Codex session moments after it was written, so
    /// resume answered "this session has no Codex thread to resume" for work
    /// that was still perfectly alive.
    ///
    /// A file lock would not have helped — serialized writes drop the field
    /// just as thoroughly. Only keeping the unknown keys does. This is
    /// insurance for the *next* field rather than a cure for that one: it can
    /// only protect a version that carries it, so it must go in before the
    /// field it saves, not after.
    ///
    /// `#[ts(skip)]` because the frontend must never read through it. A field
    /// worth the frontend's attention is worth declaring.
    #[serde(flatten)]
    #[ts(skip)]
    pub unknown: serde_json::Map<String, Value>,
}

/// One pull request put away from a session, kept on its index entry.
///
/// The URL is the identity: `#12` exists in every repo and a branch can carry
/// several PRs, so neither the number nor the branch names one. The title is
/// kept beside it so the panel can offer it back by name with no read.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct DismissedPr {
    pub url: String,
    pub number: u64,
    #[serde(default)]
    pub title: String,
}

/// See [`SessionIndexItem::need`].
#[derive(Debug, Serialize, Deserialize, Clone, TS)]
#[ts(export, export_to = "events.ts")]
pub struct TaskNeed {
    pub text: String,
    /// RFC3339, when the bot wrote it.
    pub at: String,
}

/// See [`SessionIndexItem::cut`].
#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, TS)]
#[ts(export, export_to = "events.ts")]
pub struct Cut {
    pub cause: crate::events::CutCause,
    /// The background subagents the restart stopped, by description.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub subagents: Vec<String>,
    /// RFC3339, when the turn was cut, as near as the next start can tell.
    pub at: String,
    /// The end of the log at an abrupt restart. An explicit shutdown uses its recorded time.
    #[serde(default, rename = "logEnd", skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub log_end: Option<u64>,
}

impl SessionIndexItem {
    /// Whether a continue is due to go out: a usage limit's, or a restart's
    /// resume nobody cancelled. A restart cut left for the reader to resume
    /// is not one, and the stall judge reads it as waiting on them.
    pub fn continue_pending(&self) -> bool {
        self.continue_at.is_some() && !(self.continue_off && self.cut.is_some())
    }
}

/// Writes or clears a task's need line. `None` where the session is unknown.
/// `modified` is left alone: the line is about the task, not activity in it.
pub async fn set_session_need(session_id: &str, text: Option<String>) -> Result<Option<SessionIndexItem>> {
    update_item(session_id, |item| {
        item.need = text.map(|text| TaskNeed { text, at: now_rfc3339() });
        item.clone()
    })
    .await
}

/// Marks one session sleeping or awake (#396). Sleeping also idles its
/// status — the unread mark a turn cut by sleep would otherwise leave is not
/// sleep's to show — and drops any scheduled continue: a sleeping session
/// must not spawn its agent on a timer nobody sent. Both ways move
/// `modified`: it is what lets a client tell a delayed sleep reply from a
/// newer wake (or the reverse) and refuse the stale one. `None` where the
/// session is unknown.
pub async fn set_sleeping(session_id: &str, sleeping: bool) -> Result<Option<SessionIndexItem>> {
    update_item(session_id, |item| {
        item.sleeping = sleeping;
        item.modified = now_rfc3339();
        if sleeping {
            item.status = SessionStatus::Idle;
            item.continue_at = None;
            item.continue_off = false;
            item.cut = None;
        }
        item.clone()
    })
    .await
}

/// What crosses the IPC boundary for one session: its index entry plus the
/// replayed event log. Distinct from [`crate::session::Session`], which owns a
/// child process and cannot be serialized.
#[derive(Debug, Serialize, Deserialize, Clone, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshot {
    #[serde(flatten)]
    #[ts(flatten)]
    pub index_item: SessionIndexItem,
    pub events: Vec<AgentEvent>,
    /// Where the log's unread older part ends, when `events` is only its tail.
    pub older_before: Option<u64>,
    /// `events` is a first frame from [`crate::thin`]: bodies shortened, and
    /// maybe the page's oldest events missing. The same read without `lite`
    /// is what completes it. Absent from a server older than the argument,
    /// which answered whole.
    #[serde(default)]
    pub lite: bool,
}

static INDEX_LOCK: Mutex<()> = Mutex::const_new(());

/// `~/.wain`, creating it if this is the first run. If `~/.automedon` exists
/// from before the app's rename and `~/.wain` doesn't yet, the old directory
/// is moved into place so a rename never orphans a user's session history.
///
/// The migration and chmod run once per process: this ran on every persisted
/// event. Subdirectories still `create_dir_all` per call, so one deleted while
/// the app runs comes back on the next write.
pub async fn get_home_app_dir() -> Result<PathBuf> {
    static DIR: tokio::sync::OnceCell<PathBuf> = tokio::sync::OnceCell::const_new();
    DIR.get_or_try_init(make_home_app_dir).await.cloned()
}

/// `WAIN_HOME`, where set: a data directory other than `~/.wain`. The index is
/// rewritten whole under a per-*process* lock, so two processes sharing one
/// directory lose each other's writes — which is a `wain-serve` started on a
/// Mac whose app is running. This is what lets the two sit side by side.
///
/// A dev build answers [`dev_home`] where `WAIN_HOME` is unset: its app and
/// its background server are one binary, so both read this and agree with
/// nothing passed between them, and neither touches the real sessions.
pub fn home_override() -> Option<PathBuf> {
    std::env::var_os("WAIN_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| crate::is_dev().then(dev_home))
}

/// `~/.wain-dev`, or `~/.wain-worktrees/<name>` for a build compiled in a
/// worktree. One home is one server, so worktrees sharing one ran whichever
/// build's server started first and never their own code (#495).
fn dev_home() -> PathBuf {
    let home = std::env::home_dir().unwrap_or_default();
    match worktree_name(env!("CARGO_MANIFEST_DIR")) {
        Some(name) => home.join(".wain-worktrees").join(name),
        None => home.join(".wain-dev"),
    }
}

/// Where projects, settings and credentials live: the home, except that every
/// worktree's dev build shares `~/.wain-dev`'s, so a project attached or a
/// login made in one is there in all. Each writer takes
/// [`lock_across_processes`], which is what makes several servers on one
/// file safe. Sessions stay per home, since two servers would resume one
/// conversation at once.
pub async fn config_dir() -> Result<PathBuf> {
    let home = get_home_app_dir().await?;
    if !crate::is_dev() || home != dev_home() {
        return Ok(home);
    }
    let shared = std::env::home_dir().context("could not resolve home directory")?.join(".wain-dev");
    fs::create_dir_all(&shared).await?;
    restrict_to_owner(&shared).await;
    Ok(shared)
}

/// The `<name>` of a path under `.claude/worktrees/<name>/`, the innermost
/// where worktrees nest.
fn worktree_name(dir: &str) -> Option<&str> {
    let (_, rest) = dir
        .rsplit_once("/.claude/worktrees/")
        .or_else(|| dir.rsplit_once("\\.claude\\worktrees\\"))?;
    rest.split(['/', '\\']).next().filter(|name| !name.is_empty())
}

async fn make_home_app_dir() -> Result<PathBuf> {
    if let Some(path) = home_override() {
        fs::create_dir_all(&path).await?;
        restrict_to_owner(&path).await;
        return Ok(path);
    }

    let home = std::env::home_dir().context("could not resolve home directory")?;
    let path = home.join(".wain");

    if !fs::try_exists(&path).await.unwrap_or(false) {
        let legacy = home.join(".automedon");
        if fs::try_exists(&legacy).await.unwrap_or(false) {
            fs::rename(&legacy, &path).await?;
        }
    }

    fs::create_dir_all(&path).await?;
    restrict_to_owner(&path).await;

    Ok(path)
}

/// Narrows the app directory to the owner alone.
///
/// Two things depend on it. Everything under here is private by content —
/// transcripts hold whole files the agent read and wrote — and the default
/// `0755` left all of it readable by any other local account.
///
/// It is also the orchestration socket's real authentication boundary.
/// Connecting to a unix socket needs search permission on every directory in
/// its path, so a `0700` parent settles the question *before the socket
/// exists* — where the socket's own mode cannot, since `bind` applies the
/// process umask and a permissive one leaves a window between bind and chmod.
///
/// Best-effort: a directory that cannot be narrowed is worth carrying on with,
/// since the alternative is an app that refuses to start.
pub(crate) async fn restrict_to_owner(path: &Path) {
    if let Err(e) = crate::platform::set_mode(path, 0o700) {
        eprintln!("[app dir permissions err] {e}");
    }
}

/// `~/.wain/<name>`, creating it if needed.
pub async fn app_subdir(name: &str) -> Result<PathBuf> {
    let path = get_home_app_dir().await?.join(name);

    fs::create_dir_all(&path)
        .await
        .with_context(|| format!("could not create {}", path.display()))?;

    Ok(path)
}

/// `~/.wain/sessions`, creating it if needed.
pub async fn get_sessions_dir() -> Result<PathBuf> {
    app_subdir("sessions").await
}

/// `~/.wain/pi-sessions`, creating it if needed.
pub async fn get_pi_sessions_dir() -> Result<PathBuf> {
    app_subdir("pi-sessions").await
}

/// Where pi writes this session's own transcript.
///
/// pi's resume handle is the *file*, not an id it adopts: it mints its own
/// session id and reports it back, so the path is the one thing Wain gets to
/// choose and the one thing a resume needs. Its own directory rather than
/// beside Wain's `<id>.jsonl` logs, because two unrelated formats under one
/// name pattern can only be told apart by whoever remembers the difference.
pub async fn pi_session_file(session_id: &str) -> Result<PathBuf> {
    Ok(get_pi_sessions_dir()
        .await?
        .join(format!("{session_id}.jsonl")))
}

/// Copies pi's transcript onto a fork's own path, which for pi *is* the fork.
///
/// pi's resume handle is the file, so a fork spawned on this copy opens holding
/// the whole conversation and needs no CLI-side step at all — verified live: pi
/// on a copied file reports the new path, counts the parent's messages and
/// quotes its first prompt back.
///
/// The copy keeps pi's own session id inside it, so two files name one pi
/// session. That collides with nothing: pi's id is not an address anything here
/// uses — Wain's own id is — and pi reports the *file* as what it resumed.
///
/// A source that cannot be read is a failure, and the caller decides whether
/// that matters: only a pi session has a transcript, so the fork path calls
/// this for pi alone.
///
/// Probing first and answering "nothing to do" was the first shape, and it was
/// wrong in the one case worth catching. A pi parent whose file is missing or
/// unreadable would fork into a session showing the parent's whole conversation
/// on screen over an empty pi context: it reads as a working fork and answers
/// as a blank one.
pub async fn copy_pi_session_file(from: &str, to: &str) -> Result<()> {
    let source = pi_session_file(from).await?;
    let destination = pi_session_file(to).await?;
    fs::copy(&source, &destination)
        .await
        .with_context(|| format!("could not copy {}", source.display()))?;

    Ok(())
}

/// Removes pi's transcript for a session being deleted.
///
/// A second file per session, so a second thing to delete — without this a
/// deleted pi session leaves its whole conversation on disk under
/// `~/.wain/pi-sessions/`, which is every file the agent read and wrote in it.
/// Nothing would ever read it again, since the index entry naming it is gone.
///
/// A missing file is success, not an error: every non-pi session has none, and
/// so does a pi session whose child never started.
pub async fn delete_pi_session_file(session_id: &str) -> Result<()> {
    let path = pi_session_file(session_id).await?;

    match fs::remove_file(&path).await {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e).with_context(|| format!("could not delete {}", path.display())),
    }
}

/// Reads and parses `index.json`. Missing or empty file reads as no sessions,
/// not an error.
pub async fn read_index() -> Result<Vec<SessionIndexItem>> {
    Ok(cached_index().await?.as_ref().clone())
}

/// One version of `index.json`. Every write lands by rename, so each is a new
/// inode; mtime and length also catch the file edited in place.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
struct IndexStamp {
    dev: u64,
    ino: u64,
    mtime: std::time::SystemTime,
    len: u64,
}

impl IndexStamp {
    async fn at(path: &Path) -> Option<Self> {
        let meta = fs::metadata(path).await.ok()?;
        #[cfg(unix)]
        let (dev, ino) = {
            use std::os::unix::fs::MetadataExt;
            (meta.dev(), meta.ino())
        };
        // NTFS's file id, as std gives none there. Not mtime alone: its clock
        // ticks every ~15.6ms, so two writes can share one, and not creation
        // time, which NTFS carries onto a file renamed over another.
        #[cfg(windows)]
        let (dev, ino) = crate::platform::file_id(path)?;
        Some(Self { dev, ino, mtime: meta.modified().ok()?, len: meta.len() })
    }
}

/// The index as last read or written, beside the stamp of the file it came from.
static INDEX_CACHE: std::sync::Mutex<Option<(IndexStamp, Arc<Vec<SessionIndexItem>>)>> =
    std::sync::Mutex::new(None);

/// The parsed index, from memory while the file has not moved.
///
/// **A cache of the file, never the truth in its place.** A second Wain build
/// sharing `~/.wain` writes this file too, and a copy that ignored its writes
/// would erase them on the next whole-file rewrite here. So every read still
/// asks the file — one `stat` — and parses only when it changed, which is what
/// a parse per `get_session_index_item` used to cost on every send and status
/// change (~600 entries, 370KB).
async fn cached_index() -> Result<Arc<Vec<SessionIndexItem>>> {
    cached_index_at(&get_sessions_dir().await?.join("index.json")).await
}

async fn cached_index_at(path: &Path) -> Result<Arc<Vec<SessionIndexItem>>> {
    // Stamped before the read, so a file replaced between the two is cached
    // under the older stamp — which costs a re-read, never a stale answer.
    let stamp = IndexStamp::at(path).await;
    if let Some(stamp) = stamp {
        if let Some((cached, items)) = &*INDEX_CACHE.lock().unwrap() {
            if *cached == stamp {
                return Ok(items.clone());
            }
        }
    }

    let mut items: Vec<SessionIndexItem> = read_json(path).await?;
    // The one place the on-disk spelling of effort becomes the real one; every
    // reader above this reads `effort` and nothing else.
    items.iter_mut().for_each(decode_effort);
    let items = Arc::new(items);

    if let Some(stamp) = stamp {
        *INDEX_CACHE.lock().unwrap() = Some((stamp, items.clone()));
    }
    Ok(items)
}

/// One JSON file, read whole. A missing or blank file is the default — the
/// convention every file under `~/.wain` shares, since "nothing written yet"
/// is the ordinary state on a fresh install and never an error.
pub async fn read_json<T: serde::de::DeserializeOwned + Default>(path: &Path) -> Result<T> {
    let contents = match fs::read_to_string(path).await {
        Ok(v) => v,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(T::default()),
        Err(e) => return Err(e).with_context(|| format!("could not open {}", path.display())),
    };

    if contents.trim().is_empty() {
        return Ok(T::default());
    }

    serde_json::from_str(&contents).with_context(|| format!("could not parse {}", path.display()))
}

/// An exclusive `flock` on `<config_dir>/<name>.lock`, held until the file is
/// dropped. On a Mac the app and its background server both rewrite
/// `settings.json` and `credentials.json` whole, as does every worktree's dev
/// server, and a process-local mutex orders none of them against another. `None` where the lock cannot be had,
/// which is the old risk of a lost write rather than a refused one.
pub async fn lock_across_processes(name: &str) -> Option<std::fs::File> {
    let path = config_dir().await.ok()?.join(format!("{name}.lock"));
    tokio::task::spawn_blocking(move || {
        let file = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(path).ok()?;
        file.lock().is_ok().then_some(file)
    })
    .await
    .ok()
    .flatten()
}

/// [`write_atomic`] for a file holding a credential: the temp file is created
/// at `0600`, so the secret never sits on disk at a wider mode for a single
/// byte. `create_new` on a fresh name, since a leftover could be somebody
/// else's at whatever mode they chose. Synchronous so pi's store can call it
/// under a std lock; the files are a few hundred bytes.
pub fn write_private_atomic(path: &Path, contents: &[u8]) -> std::io::Result<()> {
    use std::io::Write;

    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".wain-{}", uuid::Uuid::now_v7()));
    let tmp = path.with_file_name(name);

    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);

    let written = options
        .open(&tmp)
        .and_then(|mut file| {
            file.write_all(contents)?;
            file.sync_all()
        })
        .and_then(|()| std::fs::rename(&tmp, path));

    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written
}

/// Rewrites a file whole, landing via write-temp + `rename` so a reader never
/// sees a torn file: the index parses as one `Vec`, and a half-written one
/// reads as no sessions at all.
pub async fn write_atomic(path: &Path, contents: impl AsRef<[u8]>) -> Result<()> {
    write_atomic_stamped(path, contents, None).await.map(|_| ())
}

/// [`write_atomic`], answering with the stamp of the file it put in place. Read
/// off the temp file before the rename, which keeps inode and mtime: stamping
/// the path afterwards could stamp another build's write that landed between.
async fn write_atomic_stamped(
    path: &Path,
    contents: impl AsRef<[u8]>,
    cleanup: Option<Vec<DeleteCleanup>>,
) -> Result<Option<IndexStamp>> {
    let tmp = path.with_extension("json.tmp");

    fs::write(&tmp, contents)
        .await
        .with_context(|| format!("could not write {}", tmp.display()))?;
    let stamp = IndexStamp::at(&tmp).await;
    if let Some(cleanup) = cleanup {
        let index = stamp.context("could not identify the prepared session index")?;
        let prepared = PreparedDelete { index, cleanup, receipt: None };
        write_private_atomic(&path.with_file_name("delete-prepared.json"), &serde_json::to_vec(&prepared)?)?;
    }

    if let Err(e) = fs::rename(&tmp, path).await {
        // Or the next write inherits a stale temp file it never wrote.
        let _ = fs::remove_file(&tmp).await;
        return Err(e).with_context(|| format!("could not replace {}", path.display()));
    }

    Ok(stamp)
}

/// The index filtered to one side of `archived` — the sidebar shows exactly one
/// of the two at a time, so a parameter keeps it to one function rather than a
/// pair that would drift.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn list_session_index_items(
    archived: bool,
) -> Result<Vec<SessionIndexItem>, Fail> {
    let items = cached_index().await?;
    Ok(items.iter().filter(|i| i.archived == archived).cloned().collect())
}

/// The repo root for an entry whose `cwd` is gone, or `None` where none of the
/// candidates is on disk.
///
/// **A managed worktree is never the answer, even where it is the recorded
/// project and still on disk.** `wain new` used to record the *caller's* own
/// worktree as the project, and that caller is usually a live session — so
/// taking `project_path` at its word would move this session into another
/// session's checkout, which is the one thing a worktree per session exists to
/// prevent. The repo above it is tried first for that reason, and the recorded
/// project only where it names no worktree at all.
///
/// `None` is the important answer: a project on an unmounted drive reads
/// exactly like a deleted one from here, and rewriting it would move the
/// session to a directory the reader never chose. Leaving it alone costs the
/// PR tab until the drive is back.
fn surviving_root(item: &SessionIndexItem, dir_exists: impl Fn(&str) -> bool) -> Option<String> {
    [
        worktree_root_of(&item.project_path),
        Some(item.project_path.as_str()),
        worktree_root_of(&item.cwd),
    ]
    .into_iter()
    .flatten()
    .find(|root| dir_exists(root))
    .map(str::to_string)
}

/// The project root a session belongs to, which is **never a worktree Wain
/// manages**: an entry filed under one is a mis-filed record, since `wain new`
/// used to record the caller's own tree as the new session's project.
///
/// Both places that move a session out of its worktree need this — the backfill
/// below and [`relocate_session_to_project`], which is Wain's own delete. The
/// delete had it wrong and the backfill could not heal it: it rewrote `cwd` to
/// `project_path` unconditionally, and the result *exists*, so the pass that
/// repairs a missing `cwd` never looks at it again.
fn project_root_of(project_path: &str) -> &str {
    worktree_root_of(project_path).unwrap_or(project_path)
}

/// The project a `<project>/.claude/worktrees/<name>` path belongs to, or
/// `None` where the path is not a worktree **Wain manages**.
///
/// `<name>` has to be a *direct* child, which is the same reading
/// `git::is_managed_worktree` takes before it deletes one, and for the
/// same reason: that shape is what `claude -w` and `create_worktree` mint, and
/// nothing else here is ours to reason about. Without it a repository that
/// merely sits somewhere below a `.claude/worktrees/` segment would be read as
/// a worktree and a session in it moved to an ancestor that is not its repo.
///
/// Split on the first occurrence, so the outermost repo is the answer for a
/// tree made inside a tree — where the nested path is then no direct child of
/// it and answers `None`, which is right: the entry's recorded project is what
/// names the repo in that case, and it is tried first anyway.
///
/// Both separators, since [`worktree_path`] writes with `Path::join` and git
/// writes with `/` everywhere. Still a split rather than `Path::components`:
/// the first `.claude/worktrees/` segment is what names the outermost repo,
/// and the name after it must be a direct child.
fn worktree_root_of(path: &str) -> Option<&str> {
    let at = [path.find("/.claude/worktrees/"), path.find("\\.claude\\worktrees\\")].into_iter().flatten().min()?;
    let (root, name) = (&path[..at], &path[at + "/.claude/worktrees/".len()..]);
    let name = name.trim_end_matches(['/', '\\']);
    (!name.is_empty() && !name.contains('/') && !name.contains('\\')).then_some(root)
}

impl SessionIndexItem {
    /// Everything the index needs is known when the first prompt is sent, so a
    /// session appears in the list even if its process fails to start.
    pub fn new(
        session_id: &str,
        harness: Harness,
        cwd: &str,
        project_path: &str,
        worktree_name: Option<&str>,
        branch: Option<&str>,
        first_prompt: &str,
        model: ModelId,
        effort: Option<Effort>,
        permission_mode: ApprovalPolicy,
        fast: bool,
        parent_session_id: Option<&str>,
    ) -> Self {
        let now = now_rfc3339();

        Self {
            session_id: session_id.to_string(),
            harness,
            // Nothing has spawned yet, so no harness has minted anything. A
            // Codex session fills this when `thread/start` answers.
            thread_id: None,
            cwd: cwd.to_string(),
            project_path: project_path.to_string(),
            // A worktree's branch is the CLI's to name, so it's derived rather
            // than read; everything else records the branch actually checked out.
            branch: match worktree_name {
                Some(name) => Some(crate::git::worktree_branch(name)),
                None => branch.map(str::to_string),
            },
            worktree_name: worktree_name.map(str::to_string),
            worktree_removed: false,
            title: title_from_prompt(first_prompt),
            title_locked: false,
            model,
            effort,
            // Never set in memory; `encode_effort` mints it on the way to disk.
            effort_above: None,
            permission_mode,
            fallback_from: None,
            codex_approval: (harness == Harness::Codex).then(CodexApproval::default),
            fast,
            status: SessionStatus::default(),
            finished: Some(false),
            issues: Vec::new(),
            dismissed_prs: Vec::new(),
            fork_from: None,
            parent_session_id: parent_session_id.map(str::to_string),
            created: now.clone(),
            modified: now,
            archived: false,
            pinned: false,
            hidden: false,
            aside: false,
            sleeping: false,
            continue_at: None,
            continue_off: false,
            cut: None,
            resumed_at: None,
            need: None,
            adopted_by: None,
            routine_run: None,
            other_agents: Vec::new(),
            switched: false,
            unknown: Default::default(),
        }
    }

    /// Takes a generated title unless the reader has named this session.
    pub fn take_generated_title(&mut self, title: &str) -> bool {
        if !self.title_locked {
            self.title = title.to_string();
        }
        !self.title_locked
    }

    /// The entry for a fork of `self`. Everything deciding *how* the agent runs
    /// is inherited, since a fork continues the same conversation; everything
    /// describing this session's own history starts fresh.
    ///
    /// `worktree_name` is what the two fork flavours differ on. Forking in place
    /// leaves it `None` even when the parent is a worktree session: the field
    /// means "this session owns that tree", and settling or deleting the fork
    /// would otherwise pull the directory out from under the parent still
    /// working in it. `cwd` and `branch` are inherited either way, so the fork
    /// still runs in the parent's tree and its PR tab still finds the branch.
    pub fn fork(&self, session_id: &str, worktree_name: Option<&str>) -> Self {
        let now = now_rfc3339();

        Self {
            session_id: session_id.to_string(),
            harness: self.harness,
            // Deliberately not inherited. A fork is a new conversation on the
            // harness's side too — `thread/fork` mints its own id — so carrying
            // the parent's here would make the fork's first send resume the
            // parent's thread and write into the conversation it copied.
            thread_id: None,
            cwd: match worktree_name {
                Some(name) => worktree_path(&self.project_path, name),
                None => self.cwd.clone(),
            },
            project_path: self.project_path.clone(),
            branch: match worktree_name {
                Some(name) => Some(crate::git::worktree_branch(name)),
                None => self.branch.clone(),
            },
            worktree_name: worktree_name.map(str::to_string),
            // Inherited, because this decides whether the recorded `branch` or
            // git's own HEAD is believed. A fork in place of a session whose
            // tree was removed sits in the shared checkout exactly as its parent
            // does, so HEAD there names whatever else is going on in it — the
            // same reason the parent carries the flag. A fork into a new tree
            // has one of its own and reads HEAD straight.
            worktree_removed: worktree_name.is_none() && self.worktree_removed,
            title: fork_title(&self.title),
            // Inherited: a name the reader gave the conversation still names it.
            title_locked: self.title_locked,
            model: self.model.clone(),
            effort: self.effort,
            // Never set in memory; `encode_effort` mints it on the way to disk.
            effort_above: None,
            permission_mode: self.permission_mode,
            // Inherited with the mode it fell back from: a fork of a
            // fallback session restores the same requested stance.
            fallback_from: self.fallback_from,
            codex_approval: self.codex_approval.clone().map(|mut approval| {
                approval.notice = false;
                approval
            }),
            // Inherited like the rest of how the agent runs. fx is the one that
            // cannot honour it — its fast mode is stamped on the fx session at
            // creation — but a fork there makes a *new* fx session, so the
            // inherited value is the one it is created with.
            fast: self.fast,
            status: SessionStatus::default(),
            finished: Some(false),
            // Inherited: a fork continues the same conversation, so it is
            // against the same work. Tagging one afterwards leaves the other
            // alone — the copy is a session, not a view of its source.
            issues: self.issues.clone(),
            // Inherited with them: the fork is on the same branch, so a PR the
            // reader put away there is the same one here. A copy, not a shared view.
            dismissed_prs: self.dismissed_prs.clone(),
            // Two facts in one field, and the second is why every fork sets
            // it whatever its harness. It is an *instruction* only where the
            // fork has a CLI half — Claude Code's conversation is forked lazily
            // on the first send — and `send_msg` filters it on `fork_needs_cli`
            // before any spawn reads it that way. It is also the only record
            // that this fork has not spawned yet, which is what tells `send_msg`
            // that a worktree fork's directory still has to be made, and what
            // gets cleared once it has.
            fork_from: Some(self.session_id.clone()),
            // Inherited, so the copy sits exactly where the original does: the
            // sidebar draws it beside its source under the same parent, not
            // under its source, and the orchestration depth cap counts it at the
            // same depth. A fork that reset this to `None` would surface at the
            // top level and be free to spawn where the session it copied was
            // not — a depth cap a copy could walk around. Detach is the way out
            // for anyone who wants the fork standing on its own.
            parent_session_id: self.parent_session_id.clone(),
            created: now.clone(),
            modified: now,
            archived: false,
            pinned: false,
            hidden: false,
            aside: false,
            sleeping: false,
            continue_at: None,
            continue_off: false,
            cut: None,
            resumed_at: None,
            need: None,
            adopted_by: None,
            routine_run: None,
            other_agents: Vec::new(),
            switched: self.switched,
            unknown: Default::default(),
        }
    }
}

/// Marks a fork in the sidebar without costing a second row's worth of reading.
/// Truncated to the same width every other title is, and the suffix survives
/// truncation because a title cut off mid-word is what most needs the mark.
///
/// Strips a suffix already there before adding one, so forking a fork reads
/// `(fork)` once rather than stacking one per generation. Nothing tracks
/// lineage here anyway — see `fork_from`, which is an instruction and never a
/// record of it — so a title counting generations would promise more than the
/// rest of the feature keeps.
fn fork_title(parent: &str) -> String {
    const MAX: usize = 60;
    const SUFFIX: &str = " (fork)";

    let base = parent.strip_suffix(SUFFIX).unwrap_or(parent);

    let title = format!("{base}{SUFFIX}");
    if title.chars().count() <= MAX {
        return title;
    }

    let keep = MAX - SUFFIX.chars().count() - 1;
    let truncated: String = base.chars().take(keep).collect();
    format!("{}…{SUFFIX}", truncated.trim_end())
}

/// A worktree name no tree, no session and no branch has claimed.
///
/// The disk, because worktrees outlive the sessions that made them, so a name
/// already there would silently attach this session to someone else's tree.
///
/// The index, because a fork's tree is not created until its first send, so its
/// name lives only there until then. Resolving against disk alone lets anything
/// else drawing a name — another fork, or an ordinary new worktree session — take
/// one a pending fork is already holding, and that fork's `-w` then fails against
/// the tree the other one made. Permanently, since the name is on its index entry
/// by then and every retry redraws the same one.
///
/// Branches, because a settled session frees its name everywhere but there: the
/// `worktree-<name>` branch stays on `origin` after its PR lands, and the PR tab
/// looks a session up by that branch, so a redrawn name opened onto somebody
/// else's merged PR. A stale local branch is the same one rung down — `-B`
/// reuses it silently.
///
/// Every landed PR retires a name for good, so the pool drains; 32³ of them is
/// what keeps that slow.
pub async fn resolve_unclaimed_worktree_name(
    project_path: &str,
    requested: Option<&str>,
) -> Result<String> {
    let mut claimed: Vec<String> = read_index()
        .await?
        .into_iter()
        .filter(|i| i.project_path == project_path)
        .filter_map(|i| i.worktree_name)
        .collect();
    claimed.extend(crate::git::worktree_branch_names(project_path).await);

    // One spawn, read once. A directory that is not a repository answers
    // nothing, which reads as no branches — right, since there is no branch
    // there to reset.
    let branches = crate::git::list_branches(project_path)
        .await
        .map(|list| list.branches)
        .unwrap_or_default();

    let on_disk = |name: &str| Path::new(&worktree_path(project_path, name)).exists();
    let taken = |name: &str| {
        claimed.iter().any(|c| c == name)
            || branches.contains(&crate::git::worktree_branch(name))
            || on_disk(name)
    };

    // A name the user asked for is answered, never silently swapped — so a
    // collision here is an error rather than a redraw.
    if let Some(name) = requested {
        if claimed.iter().any(|c| c == name) {
            bail!("a session is already using the worktree name '{name}'");
        }
        if branches.contains(&crate::git::worktree_branch(name)) {
            bail!(
                "the branch '{}' already exists, so a worktree named '{name}' \
                 would reset it",
                crate::git::worktree_branch(name)
            );
        }
        if on_disk(name) {
            bail!(
                "a worktree named '{name}' already exists at {}",
                worktree_path(project_path, name)
            );
        }
        return Ok(name.to_string());
    }

    for _ in 0..16 {
        let name = random_worktree_name();
        if !taken(&name) {
            return Ok(name);
        }
    }

    bail!("could not find an unused worktree name after 16 attempts")
}

/// The branch a session's PR is on — the same reading `sessionBranch` in
/// `pr.ts` takes, and the one the merge card, settle and stall checks use.
///
/// One rule, stated in Rust and on every client because none can call the
/// others. What it must not become is several *different* rules — a merge card
/// finding one PR while the PR tab names another is a disagreement nothing on
/// screen could explain.
///
/// `observed` is git's own reading of HEAD, and it wins wherever the session
/// still has a checkout of its own: the recorded branch is a guess made at
/// creation, and a checkout inside the tree moves HEAD without touching it.
///
/// `worktree_removed` is one case it loses. A relocated session runs in the
/// project root, a checkout shared with every other session and with the
/// reader's own editor, so HEAD there answers "what is this checkout on" and
/// never "where did this session's work land".
///
/// A tree still on its own `worktree-<name>` loses to a record naming another
/// branch: the server records the branch an agent pushed its work to under a
/// name of its own ([`crate::task_pr`]), and the PR is on that one.
///
/// The guess itself is just `branch`, with no `worktree-<name>` rebuild beside
/// it: [`SessionIndexItem::new`] and [`SessionIndexItem::fork`] both write that
/// name into the field at creation, so the record already holds it. `pr.ts`
/// rebuilds it because a frontend session object can predate that write.
pub fn session_branch(item: &SessionIndexItem, observed: Option<&str>) -> Option<String> {
    if item.worktree_removed {
        return item.branch.clone();
    }
    let own = item.worktree_name.as_deref().map(crate::git::worktree_branch);
    match observed.filter(|b| !b.is_empty()) {
        Some(b) if own.as_deref() == Some(b) && item.branch.is_some() => item.branch.clone(),
        Some(b) => Some(b.to_string()),
        None => item.branch.clone(),
    }
}

/// Records the branch a session's PR is on, where its agent pushed under a
/// name of its own. Answers the row where that changed it.
pub async fn set_session_branch(session_id: &str, branch: String) -> Result<Option<SessionIndexItem>> {
    let changed = edit_item(session_id, |item| match item.branch.as_deref() == Some(branch.as_str()) {
        true => (None, false),
        false => {
            item.branch = Some(branch);
            (Some(item.clone()), true)
        }
    })
    .await?;
    Ok(changed.flatten())
}

/// `claude -w <name>` places the tree here and names its branch
/// `worktree-<name>` — both confirmed against the worktree fixtures.
pub fn worktree_path(project_path: &str, name: &str) -> String {
    crate::git::worktrees_dir(Path::new(project_path))
        .join(name)
        .to_string_lossy()
        .into_owned()
}

const ADJECTIVES: [&str; 32] = [
    "amber", "brisk", "calm", "dusky", "eager", "fleet", "gentle", "hazy", "ivory", "jolly",
    "keen", "lucid", "mellow", "noble", "opal", "quiet", "rapid", "sunny", "tidy", "vivid",
    "witty", "young", "zesty", "bold", "crisp", "deft", "fair", "glad", "humble", "kind",
    "lively", "merry",
];

const COLORS: [&str; 32] = [
    "azure", "bronze", "crimson", "denim", "emerald", "fuchsia", "gold", "hazel", "indigo", "jade",
    "khaki", "lilac", "maroon", "navy", "olive", "plum", "rose", "sage", "teal", "umber",
    "violet", "wheat", "coral", "cobalt", "ochre", "pearl", "ruby", "slate", "topaz", "cream",
    "mint", "peach",
];

const NOUNS: [&str; 32] = [
    "atlas", "beacon", "cedar", "delta", "ember", "fjord", "grove", "harbor", "isle", "jetty",
    "kite", "lantern", "meadow", "nimbus", "orchard", "pebble", "quarry", "ridge", "summit",
    "tundra", "valley", "willow", "yarrow", "zephyr", "bay", "canyon", "dune", "falcon",
    "glacier", "heron", "inlet", "lagoon",
];

/// Three-word name from v7 UUID entropy — avoids a `rand` dependency. List
/// lengths stay powers of two so `% len` on a byte draws every word evenly.
///
/// Bytes 13–15 only: `uuid` fills bytes 6–11 with a monotonic counter that is
/// reseeded once per millisecond, so a redraw loop running inside one drew the
/// same adjective and colour every time and varied nothing but the noun.
fn random_worktree_name() -> String {
    let bytes = Uuid::now_v7().into_bytes();
    let pick = |i: usize, list: &[&'static str; 32]| list[(bytes[i] as usize) % list.len()];

    format!(
        "{}-{}-{}",
        pick(13, &ADJECTIVES),
        pick(14, &COLORS),
        pick(15, &NOUNS)
    )
}

/// Char-based so a multi-byte prompt can't panic on a byte-index slice.
fn title_from_prompt(prompt: &str) -> String {
    const MAX: usize = 60;
    let title = prompt.trim().replace('\n', " ");

    if title.chars().count() <= MAX {
        return title;
    }

    let truncated: String = title.chars().take(MAX).collect();
    format!("{}…", truncated.trim_end())
}

/// Adds one entry to the index and rewrites it to disk.
pub async fn append_session_index_item(session: SessionIndexItem) -> Result<()> {
    let _guard = INDEX_LOCK.lock().await;

    let mut sessions = read_index().await?;
    // A Cloud task held for its agent's sign-in (#257) is written ahead of its
    // start, which writes it again; two rows for one id would split it.
    sessions.retain(|s| s.session_id != session.session_id);
    sessions.push(session);

    write_session_index(sessions).await
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "events.ts")]
pub struct CodexApproval {
    pub review: Option<bool>,
    pub effective: Option<ApprovalPolicy>,
    pub reviewing: bool,
    pub reason: Option<String>,
    pub notice: bool,
}

/// Updates Codex's choice and effective settings as one index write.
pub async fn edit_codex_approval(
    session_id: &str,
    change: impl FnOnce(&mut CodexApproval, &mut ApprovalPolicy),
) -> Result<Option<SessionIndexItem>> {
    Ok(edit_item(session_id, |item| {
        if item.harness != Harness::Codex {
            return (None, false);
        }
        let original = item.codex_approval.clone();
        let original_mode = item.permission_mode;
        let mut approval = original.clone().unwrap_or_default();
        change(&mut approval, &mut item.permission_mode);
        let changed = original.as_ref() != Some(&approval) || original_mode != item.permission_mode;
        item.codex_approval = Some(approval);
        (changed.then(|| item.clone()), changed)
    }).await?.flatten())
}

/// Records the settable per-session fields, writing only when one changed —
/// the whole index is serialized on every write, and an unchanged send is the
/// ordinary case. `modified` is left to the `InProgress` the send publishes.
/// Answers the entry only where it changed, for the caller to announce, and
/// the restart cut the send took over, whose note it carries to the agent.
pub async fn touch_session_index_item(
    session_id: &str,
    model: ModelId,
    effort: Option<Effort>,
    permission_mode: ApprovalPolicy,
    fast: bool,
) -> Result<(Option<SessionIndexItem>, Option<Cut>)> {
    let item = edit_item(session_id, |item| {
        // An unset pick means "no explicit model" — the truth for a new session,
        // but touching an existing one it must not *erase* a model already recorded.
        // fx's model list is its active provider's and global, so switching provider
        // drops a session's model out of the list, and the composer repairs an
        // out-of-list pick to the unset sentinel; persisting that here would lose
        // the real model and make a later resume omit `--model` and run the new
        // provider's default. Only a real pick overwrites.
        let model = if model.is_unset() { item.model.clone() } else { model };
        // A message brings a set-aside session back, whoever sent it, and
        // stands in for the `continue` a usage limit scheduled. It wakes a
        // sleeping one the same way (#396): the send is about to resume it.
        let changed = item.model != model
            || item.effort != effort
            || item.permission_mode != permission_mode
            || item.fast != fast
            || item.aside
            || item.sleeping
            || item.continue_at.is_some();
        item.aside = false;
        item.sleeping = false;
        item.continue_at = None;
        item.continue_off = false;
        let cut = item.cut.take();
        item.model = model;
        item.effort = effort;
        item.permission_mode = permission_mode;
        item.fast = fast;
        ((changed.then(|| item.clone()), cut), changed)
    })
    .await?;
    Ok(item.unwrap_or_default())
}

/// Brings a set-aside session back, for a queued prompt reaching the child:
/// its send cleared the flag already, but the reader may have set the session
/// aside again while it waited, and delivery is a message like any other. It
/// also stands in for a `continue` scheduled while it waited.
pub async fn clear_on_delivery(session_id: &str) -> Result<()> {
    edit_item(session_id, |item| {
        let changed = item.aside || item.sleeping || item.continue_at.is_some();
        item.aside = false;
        item.sleeping = false;
        item.continue_at = None;
        item.continue_off = false;
        item.cut = None;
        ((), changed)
    })
    .await?;
    Ok(())
}

/// Schedules a session's auto-continue, on. The entry as written where it
/// changed, so the caller announces only a real change.
pub async fn set_continue_at(session_id: &str, at: &str) -> Result<Option<SessionIndexItem>> {
    let written = edit_item(session_id, |item| {
        let changed = item.continue_at.as_deref() != Some(at) || item.continue_off || item.cut.is_some();
        item.continue_at = Some(at.to_string());
        item.continue_off = false;
        item.cut = None;
        (changed.then(|| item.clone()), changed)
    })
    .await?;
    Ok(written.flatten())
}

/// The reader's Cancel, or turning it back on. Only where a continue is
/// scheduled; the entry as written where it changed.
pub async fn set_continue_off(session_id: &str, off: bool) -> Result<Option<SessionIndexItem>> {
    let written = edit_item(session_id, |item| {
        let changed = item.continue_at.is_some() && item.continue_off != off;
        if changed {
            item.continue_off = off;
        }
        (changed.then(|| item.clone()), changed)
    })
    .await?;
    Ok(written.flatten())
}

/// Claims a due continue for its timer: clears it only where it still names
/// `at`, so a send or a newer schedule landing first wins. Answers the entry
/// as written, whether to send — not where the reader cancelled it or settled
/// the session — and the restart cut being resumed, if that is what it is.
///
/// A cancelled restart resume is left standing rather than cleared: it is the
/// reader's Resume, which [`set_continue_off`] turns back on at any time.
pub async fn take_continue_at(
    session_id: &str,
    at: &str,
) -> Result<Option<(SessionIndexItem, bool, Option<Cut>)>> {
    let written = edit_item(session_id, |item| {
        let claimed = claim_continue(item, at, &now_rfc3339());
        // Cleared, it is written; a cancelled restart resume is left as it was.
        let write = claimed.is_some() && item.continue_at.is_none();
        (claimed.map(|(send, cut)| (item.clone(), send, cut)), write)
    })
    .await?;
    Ok(written.flatten())
}

/// [`take_continue_at`]'s edit, `None` where the schedule is not `at`'s: whether
/// to send, and the restart cut being resumed. A restart cut whose resume is
/// sent stamps `resumed_at` with `now`.
fn claim_continue(item: &mut SessionIndexItem, at: &str, now: &str) -> Option<(bool, Option<Cut>)> {
    if item.continue_at.as_deref() != Some(at) {
        return None;
    }
    let send = !item.continue_off && !item.archived;
    if !send && item.cut.is_some() {
        return Some((false, None));
    }
    item.continue_at = None;
    item.continue_off = false;
    let cut = item.cut.take().filter(|_| send);
    if cut.is_some() {
        item.resumed_at = Some(now.to_string());
    }
    Some((send, cut))
}

/// Puts a restart cut on a session's entry: a resume at `at`, or with `off`
/// one waiting on the reader, the row then marked unread so it surfaces;
/// `need` is a bot's task's line on its bot's card.
pub async fn set_cut(
    session_id: &str,
    at: &str,
    off: bool,
    cut: Cut,
    need: Option<String>,
) -> Result<Option<SessionIndexItem>> {
    update_item(session_id, |item| {
        item.continue_at = Some(at.to_string());
        item.continue_off = off;
        item.cut = Some(cut);
        if off {
            item.status = SessionStatus::Completed;
        }
        if let Some(text) = need {
            item.need = Some(TaskNeed { text, at: now_rfc3339() });
        }
        item.clone()
    })
    .await
}

/// Cuts a session loose from the parent that spawned it, so the sidebar draws
/// it as a top-level row rather than nested.
///
/// Nothing re-parents it to another session. The one way back under anyone is
/// [`attach_session`], to a bot, which the reader asks for by name.
///
/// `modified` is left alone for [`set_session_flags`]'s reason: it orders the
/// list, and detaching must not jump the row to the top of it.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn detach_session(session_id: &str) -> Result<Option<SessionIndexItem>, Fail> {
    let _lifecycle = crate::session_processes::lock(session_id).await;
    finish_detach(session_id).await?;
    Ok(update_item(session_id, |item| {
        detach_in(item);
        item.clone()
    }).await?)
}

fn detach_in(item: &mut SessionIndexItem) {
    item.parent_session_id = None;
    item.adopted_by = None;
    item.hidden = false;
}

const PENDING_REPORT_DETACH: &str = "pendingReportDetach";

/// The committed relationship takes precedence over an older reporting outbox.
pub(crate) fn has_report_parent(item: &SessionIndexItem) -> bool {
    item.parent_session_id.is_some() && !item.unknown.contains_key(PENDING_REPORT_DETACH)
}

/// Detachments whose outbox and handover state still need to be cleared.
pub(crate) async fn pending_report_detachments() -> Result<Vec<ArchiveTarget>> {
    Ok(cached_index().await?.iter().filter(|row| row.unknown.contains_key(PENDING_REPORT_DETACH))
        .map(ArchiveTarget::from).collect())
}

/// Finishes a committed detachment under the child's lifecycle lock.
pub(crate) async fn finish_report_detachment(target: &ArchiveTarget) -> Result<()> {
    let _guard = crate::session_processes::lock(&target.id).await;
    let Some(item) = get_session_index_item(&target.id).await? else { return Ok(()) };
    if item.created == target.created && !item.hidden && item.parent_session_id.is_none() && item.adopted_by.is_none() {
        finish_report_detachment_locked(&item).await?;
    }
    Ok(())
}

async fn finish_report_detachment_locked(item: &SessionIndexItem) -> Result<()> {
    finish_detach(&item.session_id).await?;
    edit_item(&item.session_id, |row| {
        let cleared = row.created == item.created && row.unknown.remove(PENDING_REPORT_DETACH).is_some();
        ((), cleared)
    }).await?;
    Ok(())
}

/// Clears reporting and handover state after the detached row commits.
pub(crate) async fn finish_detach(session_id: &str) -> Result<()> {
    crate::remote_reports::disown(session_id).await?;
    crate::bots::take_handover(session_id);
    Ok(())
}

/// Detach's reverse, for a task the reader hands to a bot (#1395): `chat` becomes
/// its parent, and it and everything below it run hidden, as a bot's own tasks
/// do. Answers the ids written, the task first, or `None` for an unknown id.
///
/// The one place parentage stops meaning "who created it". `modified` moves so
/// the stall clock starts at the hand-over: the bot is told where the task
/// stands then, and a nudge for a week it already heard of says nothing new.
pub async fn attach_session(session_id: &str, chat: &str) -> Result<Option<Vec<String>>> {
    let _lifecycle = crate::session_processes::lock(session_id).await;
    clear_pending_report_detach(session_id).await?;
    attach_session_locked(session_id, chat).await
}

/// Clears the old route before a remote handover registers a new reporting link.
pub(crate) async fn attach_remote_session(session_id: &str, chat: &str) -> Result<Option<Vec<String>>> {
    let _lifecycle = crate::session_processes::lock(session_id).await;
    clear_pending_report_detach(session_id).await?;
    crate::remote_reports::owe(session_id).await?;
    let changed = attach_session_locked(session_id, chat).await;
    if !matches!(changed, Ok(Some(_))) {
        crate::remote_reports::disown(session_id).await.ok();
    }
    changed
}

async fn clear_pending_report_detach(session_id: &str) -> Result<()> {
    if let Some(item) = get_session_index_item(session_id).await?.filter(|row| row.unknown.contains_key(PENDING_REPORT_DETACH)) {
        finish_report_detachment_locked(&item).await?;
    }
    Ok(())
}

async fn attach_session_locked(session_id: &str, chat: &str) -> Result<Option<Vec<String>>> {
    let _guard = INDEX_LOCK.lock().await;
    let mut sessions = read_index().await?;
    let Some(changed) = attach_in(&mut sessions, session_id, chat, now_rfc3339()) else {
        return Ok(None);
    };
    write_session_index(sessions).await?;
    Ok(Some(changed))
}

/// [`attach_session`] on a held index.
fn attach_in(sessions: &mut [SessionIndexItem], session_id: &str, chat: &str, now: String) -> Option<Vec<String>> {
    let task = sessions.iter_mut().find(|i| i.session_id == session_id)?;
    task.parent_session_id = Some(chat.to_string());
    task.adopted_by = None;
    task.hidden = true;
    // Neither means anything on a row the sidebar no longer draws, and either
    // would come back with it on a detach.
    task.pinned = false;
    task.aside = false;
    task.modified = now;
    let mut changed = vec![session_id.to_string()];
    let mut queue = std::collections::VecDeque::from([session_id.to_string()]);
    while let Some(parent) = queue.pop_front() {
        let kids: Vec<usize> = (0..sessions.len())
            .filter(|&k| tree_parent_in(sessions, &sessions[k]).is_some_and(|p| p.session_id == parent))
            .collect();
        for k in kids {
            let id = sessions[k].session_id.clone();
            // A cycle in the index cannot queue a session twice.
            if changed.contains(&id) {
                continue;
            }
            sessions[k].hidden = true;
            changed.push(id.clone());
            queue.push_back(id);
        }
    }
    // Hidden now, so an open session under a settled one is listed only by
    // its adopter: the Tasks tab skips the settled step it would walk through.
    for id in readopt_in(sessions, session_id, None) {
        if !changed.contains(&id) {
            changed.push(id);
        }
    }
    Some(changed)
}

/// The hidden sessions `parent_id` started directly — the ones that follow it
/// through settle, delete and worktree removal, since nothing on screen lists them.
pub async fn hidden_children(parent_id: &str) -> Result<Vec<SessionIndexItem>> {
    let items = read_index().await?;
    Ok(items
        .iter()
        .filter(|i| i.hidden && tree_parent_in(&items, i).is_some_and(|p| p.session_id == parent_id))
        .cloned()
        .collect())
}

/// One step up `item`'s tree: its parent while the index holds it, else the
/// session that adopted it when the parent was deleted.
pub async fn tree_parent(item: &SessionIndexItem) -> Result<Option<SessionIndexItem>> {
    let items = cached_index().await?;
    Ok(tree_parent_in(&items, item).cloned())
}

/// The session a report from `item` goes to: its parent while that is live,
/// else the nearest live ancestor. `None` where nothing above it is live.
pub async fn live_ancestor(item: &SessionIndexItem) -> Result<Option<SessionIndexItem>> {
    let items = cached_index().await?;
    Ok(tree_parent_in(&items, item).and_then(|p| live_from_in(&items, p, None)).cloned())
}

/// `from` where it is live, else its nearest live ancestor.
pub async fn live_from(from: &SessionIndexItem) -> Result<Option<SessionIndexItem>> {
    let items = cached_index().await?;
    Ok(live_from_in(&items, from, None).cloned())
}

/// Whether `item` or any session above it is `hit`, crossing an adoption
/// where a parent is gone.
pub async fn reaches(item: &SessionIndexItem, hit: impl Fn(&SessionIndexItem) -> bool) -> Result<bool> {
    let items = cached_index().await?;
    Ok(reaches_in(&items, item, hit))
}

fn reaches_in(items: &[SessionIndexItem], item: &SessionIndexItem, hit: impl Fn(&SessionIndexItem) -> bool) -> bool {
    let mut at = Some(item);
    for _ in 0..8 {
        let Some(item) = at else { return false };
        if hit(item) {
            return true;
        }
        at = tree_parent_in(items, item);
    }
    false
}

fn tree_parent_in<'a>(items: &'a [SessionIndexItem], item: &SessionIndexItem) -> Option<&'a SessionIndexItem> {
    let find = |id: &str| items.iter().find(|i| i.session_id == id && i.session_id != item.session_id);
    match item.parent_session_id.as_deref().and_then(find) {
        Some(parent) => Some(parent),
        None => item.adopted_by.as_deref().and_then(find),
    }
}

/// Checks lineage in this index and returns the links it cannot resolve here.
pub async fn check_ancestry(from: &str, target: &str) -> Result<(bool, Vec<String>)> {
    let items = cached_index().await?;
    let (above, unresolved) = check_ancestry_in(&items, from, target);
    Ok((above, unresolved.into_iter().map(str::to_string).collect()))
}

fn check_ancestry_in<'a>(
    items: &'a [SessionIndexItem],
    from: &str,
    target: &str,
) -> (bool, Vec<&'a str>) {
    let mut at = items.iter().find(|item| item.session_id == from);
    let mut unresolved = Vec::new();
    let mut seen = std::collections::HashSet::new();
    while let Some(item) = at.filter(|item| seen.insert(item.session_id.as_str())) {
        let parent_id = item.parent_session_id.as_deref();
        if item.session_id == target || parent_id == Some(target) {
            return (true, Vec::new());
        }
        at = tree_parent_in(items, item);
        if at.is_none() {
            unresolved.extend(item.adopted_by.as_deref().or(parent_id));
        }
    }
    (from == target, unresolved)
}

/// Live is unsettled and not `gone`, the session a delete is about to remove.
fn live(item: &SessionIndexItem, gone: Option<&str>) -> bool {
    !item.archived && gone != Some(item.session_id.as_str())
}

/// Bounded at 8 like every tree walk here, so a cycle costs a wrong answer.
fn live_from_in<'a>(
    items: &'a [SessionIndexItem],
    from: &'a SessionIndexItem,
    gone: Option<&str>,
) -> Option<&'a SessionIndexItem> {
    let mut at = Some(from);
    for _ in 0..8 {
        let item = at?;
        if live(item, gone) {
            return Some(item);
        }
        at = tree_parent_in(items, item);
    }
    None
}

/// What `item`'s [`SessionIndexItem::adopted_by`] should read: none while its
/// parent is live, else the nearest live ancestor. A deleted parent is crossed
/// by the adoption already written.
fn adoption_in(items: &[SessionIndexItem], item: &SessionIndexItem, gone: Option<&str>) -> Option<String> {
    let parent = item.parent_session_id.as_deref().and_then(|id| items.iter().find(|i| i.session_id == id));
    let start = match parent {
        Some(p) if live(p, gone) => return None,
        Some(p) => tree_parent_in(items, p),
        None => items.iter().find(|i| Some(i.session_id.as_str()) == item.adopted_by.as_deref()),
    };
    Some(live_from_in(items, start?, gone)?.session_id.clone())
}

/// Rewrites adoptions top down as the parent settles, reopens, or is deleted.
fn readopt_in(sessions: &mut [SessionIndexItem], root: &str, gone: Option<&str>) -> Vec<String> {
    let mut changed = Vec::new();
    let mut seen = std::collections::HashSet::from([root.to_string()]);
    let mut queue = std::collections::VecDeque::from([root.to_string()]);
    while let Some(at) = queue.pop_front() {
        let kids: Vec<usize> = (0..sessions.len())
            .filter(|&k| tree_parent_in(&sessions, &sessions[k]).is_some_and(|p| p.session_id == at))
            .collect();
        for k in kids {
            if !seen.insert(sessions[k].session_id.clone()) {
                continue;
            }
            queue.push_back(sessions[k].session_id.clone());
            // Settled ones too: a settled child is still the step its own
            // live children's walk takes up to the bot.
            let next = adoption_in(&sessions, &sessions[k], gone);
            if next != sessions[k].adopted_by {
                sessions[k].adopted_by = next;
                changed.push(sessions[k].session_id.clone());
            }
        }
    }
    changed
}

/// Every hidden session below `parent_id`, at any depth: the set that settles
/// and unsettles with it.
pub async fn hidden_descendants(parent_id: &str) -> Result<Vec<String>> {
    Ok(hidden_descendants_in(&read_index().await?, parent_id))
}

pub(crate) fn hidden_descendants_in(items: &[SessionIndexItem], parent: &str) -> Vec<String> {
    let mut seen = HashSet::from([parent]);
    let mut queue = std::collections::VecDeque::from([parent]);
    let mut ids = Vec::new();
    while let Some(parent) = queue.pop_front() {
        for child in items.iter().filter(|item| item.hidden && tree_parent_in(items, item).is_some_and(|p| p.session_id == parent)) {
            if seen.insert(child.session_id.as_str()) {
                queue.push_back(&child.session_id);
                ids.push(child.session_id.clone());
            }
        }
    }
    ids
}

/// The hidden sessions below `parent_id` that its settle leaves open, topmost
/// first: each open one `stays` answers true for. What lies below one stays
/// with it, so it is never judged on its own.
pub fn left_behind_in(
    items: &[SessionIndexItem],
    parent_id: &str,
    stays: impl Fn(&SessionIndexItem) -> bool,
) -> Vec<String> {
    let mut left = Vec::new();
    let mut seen = std::collections::HashSet::from([parent_id.to_string()]);
    let mut queue = std::collections::VecDeque::from([parent_id.to_string()]);
    while let Some(at) = queue.pop_front() {
        for child in items.iter().filter(|i| i.hidden && tree_parent_in(items, i).is_some_and(|p| p.session_id == at)) {
            if !seen.insert(child.session_id.clone()) {
                continue;
            }
            if !child.archived && stays(child) {
                left.push(child.session_id.clone());
            } else {
                queue.push_back(child.session_id.clone());
            }
        }
    }
    left
}

/// Sets `archived`, `pinned`, `hidden` and/or `aside` on one entry. `None` leaves that
/// flag alone, so the controls share one command without clobbering each
/// other's field. Returns the entry as written, or `None` if the id is unknown.
///
/// The index write alone. The command in `lib.rs` wraps it, since settling
/// also stops the session and that needs the manager.
///
/// Refuses to settle a bot's chat while the bot exists, whoever asks: its
/// tasks hang under it and report to it, so a settle took every one along and
/// stopped the chat mid-turn (#151). Deleting the bot is how a chat ends.
pub async fn set_session_flags(
    session_id: &str,
    archived: Option<bool>,
    pinned: Option<bool>,
    hidden: Option<bool>,
    aside: Option<bool>,
) -> Result<Option<SessionIndexItem>> {
    check_archive_allowed(session_id, archived).await?;
    Ok(write_session_flags(session_id, archived, pinned, hidden, aside, FlagCascade::None, None, None)
        .await?.map(|write| write.item))
}

const HELD_ARCHIVES: &str = "heldArchiveRequests";
const CURRENT_HELD_ARCHIVE: &str = "currentHeldArchiveRequest";
const PRESERVED_MERGE_CHECKOUT: &str = "preservedMergeCheckout";
const PRESERVED_MERGE_IDENTITY: &str = "preservedMergeCheckoutIdentity";
const HELD_MERGE_WARNINGS: &str = "heldMergeCheckoutWarnings";
const HELD_DELETES: &str = "heldDeleteRequests";
const REOPEN_GENERATION: &str = "reopenGeneration";
const ARCHIVE_REVISION: &str = "archiveRevision";

/// Clears source-machine lifecycle metadata before saving a restored generation.
pub(crate) fn clear_restored_lifecycle(item: &mut SessionIndexItem) {
    for key in [HELD_ARCHIVES, CURRENT_HELD_ARCHIVE, PRESERVED_MERGE_CHECKOUT, PRESERVED_MERGE_IDENTITY, HELD_MERGE_WARNINGS, HELD_DELETES,
        REOPEN_GENERATION, ARCHIVE_REVISION, PENDING_REPORT_DETACH] {
        item.unknown.remove(key);
    }
}

/// Queued cleanup preserved the checkout for this session generation.
pub(crate) fn merge_checkout_preserved(item: &SessionIndexItem) -> bool {
    match (preserved_merge_path(item), session_worktree_path(item)) {
        (Some(protected), Some(current)) => protected == current,
        _ => false,
    }
}

fn session_worktree_path(item: &SessionIndexItem) -> Option<String> {
    item.worktree_name.as_ref().map(|name| worktree_path(&item.project_path, name))
}

fn preserved_merge_path(item: &SessionIndexItem) -> Option<String> {
    let saved = item.unknown.get(PRESERVED_MERGE_CHECKOUT)?;
    saved.as_str().map(str::to_owned).or_else(|| {
        (saved.as_bool() == Some(true)).then(|| session_worktree_path(item)).flatten()
    })
}

async fn record_preserved_merge(item: &mut SessionIndexItem, request: &str) -> Result<()> {
    remember_merge_path(item).await?;
    let warnings = item.unknown.entry(HELD_MERGE_WARNINGS).or_insert_with(|| Value::Array(Vec::new()));
    if let Some(warnings) = warnings.as_array_mut() {
        if !warnings.iter().any(|saved| saved.as_str() == Some(request)) {
            warnings.push(Value::String(request.into()));
        }
    }
    Ok(())
}

async fn remember_merge_path(item: &mut SessionIndexItem) -> Result<()> {
    let Some(path) = session_worktree_path(item) else { return Ok(()) };
    if !merge_checkout_preserved(item) {
        item.unknown.remove(PRESERVED_MERGE_IDENTITY);
    }
    let candidate = Path::new(&path);
    let checkout = match captured_preserved_checkout(item, candidate)? {
        Some(captured) => Some(captured),
        None => observe_preserved_checkout(candidate).await.ok().flatten(),
    };
    if let Some(checkout) = checkout {
        item.unknown.insert(PRESERVED_MERGE_IDENTITY.into(), serde_json::to_value(checkout)?);
    }
    item.unknown.insert(PRESERVED_MERGE_CHECKOUT.into(), Value::String(path));
    Ok(())
}

#[derive(Debug)]
pub(crate) struct BotChatArchiveRefused {
    session_id: String,
    bot: String,
}

impl std::fmt::Display for BotChatArchiveRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "session {} is {}'s chat, and a bot's chat is never settled. Settle its tasks instead, or delete the bot", self.session_id, self.bot)
    }
}

impl std::error::Error for BotChatArchiveRefused {}

#[derive(Clone, Debug, Eq, Hash, PartialEq, Serialize, Deserialize)]
pub(crate) struct ArchiveTarget {
    pub(crate) id: String,
    pub(crate) created: String,
}

impl From<&SessionIndexItem> for ArchiveTarget {
    fn from(item: &SessionIndexItem) -> Self {
        Self { id: item.session_id.clone(), created: item.created.clone() }
    }
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub(crate) enum ArchiveReceipt {
    Complete(String),
    Pending {
        request: String,
        targets: Vec<ArchiveTarget>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        detached: Vec<ArchiveTarget>,
    },
}

/// A completed or interrupted archive is never applied to the flags again.
pub(crate) fn recorded_archive(item: &SessionIndexItem, request: &str) -> Result<Option<ArchiveReceipt>> {
    let Some(receipt) = item.unknown.get(HELD_ARCHIVES).and_then(Value::as_array)
        .and_then(|receipts| receipts.iter().find(|value| value.as_str() == Some(request) || value["request"].as_str() == Some(request))) else {
        return Ok(None);
    };
    Ok(Some(serde_json::from_value(receipt.clone())?))
}

/// Records a no-op for this archive before the owner accepts a competing Send.
pub(crate) async fn supersede_held_archive(session_id: &str, created: &str, request: &str) -> Result<()> {
    Uuid::parse_str(request).context("Invalid held action identifier")?;
    edit_item(session_id, |item| {
        let result = (|| -> Result<bool> {
            if item.created != created {
                anyhow::bail!("The session changed before the message could be sent.");
            }
            if item.archived {
                anyhow::bail!("This session is settled. Unsettle it to send a message.");
            }
            if recorded_archive(item, request)?.is_some() {
                return Ok(false);
            }
            push_archive_receipt(item, Value::String(request.to_owned()));
            Ok(true)
        })();
        match result {
            Ok(changed) => (Ok(()), changed),
            Err(error) => (Err(error), false),
        }
    }).await?.context("Session not found")?
}

/// Seals a no-warning result against a late RPC for this exact generation.
pub(crate) async fn fence_superseded_merge(target: &ArchiveTarget, request: &str) -> Result<()> {
    Uuid::parse_str(request).context("Invalid held action identifier")?;
    edit_item(&target.id, |item| {
        if item.created != target.created {
            return (Ok(()), false);
        }
        match recorded_archive(item, request) {
            Ok(None) => {
                push_archive_receipt(item, Value::String(request.to_owned()));
                (Ok(()), true)
            }
            Ok(Some(_)) => (Ok(()), false),
            Err(error) => (Err(error), false),
        }
    }).await?.unwrap_or(Ok(()))
}

fn push_archive_receipt(item: &mut SessionIndexItem, receipt: Value) {
    let receipts = item.unknown.entry(HELD_ARCHIVES).or_insert_with(|| Value::Array(Vec::new()));
    match receipts.as_array_mut() {
        Some(receipts) => receipts.push(receipt),
        None => *receipts = Value::Array(vec![receipt]),
    }
}

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum HeldMergeCheckout {
    Ready,
    Started,
    Removed,
}

#[derive(PartialEq, Serialize, Deserialize)]
struct CheckoutIdentity {
    directory: CheckoutFileIdentity,
    git_link: Option<CheckoutFileIdentity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    registration: Option<CheckoutRegistration>,
}

#[derive(PartialEq, Serialize, Deserialize)]
struct CheckoutRegistration {
    path: PathBuf,
    identity: CheckoutFileIdentity,
}

#[derive(PartialEq, Serialize, Deserialize)]
struct CheckoutFileIdentity {
    device: u64,
    inode: u64,
    birth: Option<std::time::SystemTime>,
}

/// The Git check for Cloud retirement must resolve the owner's recorded linked checkout.
pub(crate) async fn cloud_linked_checkout(item: &SessionIndexItem, root: &Path, git_dir: &Path) -> Result<Value> {
    let name = item.worktree_name.as_deref().context("The Cloud checkout has no worktree name")?;
    let expected = fs::canonicalize(worktree_path(&item.project_path, name)).await?;
    anyhow::ensure!(root == expected, "The Cloud checkout is at a different path");
    let identity = CheckoutIdentity::capture(item).await.context("The Cloud worktree registration could not be verified")?;
    anyhow::ensure!(
        identity.registration.as_ref().is_some_and(|registration| registration.path == git_dir),
        "Git resolved a different Cloud worktree registration",
    );
    Ok(serde_json::to_value(identity)?)
}

impl CheckoutIdentity {
    async fn capture(item: &SessionIndexItem) -> Option<Self> {
        let path = worktree_path(&item.project_path, item.worktree_name.as_deref()?);
        if !crate::git::is_managed_worktree(Path::new(&item.project_path), Path::new(&path)) {
            return None;
        }
        let identity = Self::read(item).await.ok()??;
        let registration = identity.registration.as_ref()?;
        let registry = crate::git::worktree_registry(&item.project_path).await?;
        (registration.path.parent() == Some(registry.as_path())).then_some(identity)
    }

    async fn read(item: &SessionIndexItem) -> Result<Option<Self>> {
        let Some(name) = item.worktree_name.as_deref() else { return Ok(None) };
        let path = PathBuf::from(worktree_path(&item.project_path, name));
        let identity = Self::read_path(&path).await?;
        if identity.is_none() {
            // A missing checkout is only meaningful on a reachable project.
            fs::metadata(&item.project_path).await?;
        }
        Ok(identity)
    }

    async fn read_path(path: &Path) -> Result<Option<Self>> {
        let Some(directory) = Self::file_identity(path, true).await? else { return Ok(None) };
        let git_link = Self::file_identity(&path.join(".git"), false).await?;
        let registration = if git_link.is_some() { Self::registration(path).await? } else { None };
        Ok(Some(Self { directory, git_link, registration }))
    }

    async fn registration(checkout: &Path) -> Result<Option<CheckoutRegistration>> {
        let link = checkout.join(".git");
        let contents = fs::read_to_string(&link).await?;
        let Some(target) = contents.trim().strip_prefix("gitdir: ") else { return Ok(None) };
        let Ok(path) = fs::canonicalize(checkout.join(target)).await else { return Ok(None) };
        let Some(identity) = Self::file_identity(&path, true).await? else { return Ok(None) };
        let Ok(back) = fs::read_to_string(path.join("gitdir")).await else { return Ok(None) };
        let Ok(back) = fs::canonicalize(path.join(back.trim())).await else { return Ok(None) };
        let checkout_link = fs::canonicalize(&link).await?;
        Ok((back == checkout_link).then_some(CheckoutRegistration { path, identity }))
    }

    async fn matches_current(&self, item: &SessionIndexItem) -> Result<bool> {
        Ok(Self::read(item).await?.is_some_and(|current| self.matches(&current)))
    }

    fn matches(&self, current: &Self) -> bool {
        self.directory == current.directory
            && (self.git_link.is_none() || self.git_link == current.git_link)
            && (self.registration.is_none() || self.registration == current.registration)
    }

    async fn file_identity(path: &Path, directory: bool) -> Result<Option<CheckoutFileIdentity>> {
        let metadata = match fs::symlink_metadata(path).await {
            Ok(metadata) if (directory && metadata.is_dir()) || (!directory && metadata.is_file()) => metadata,
            Ok(_) => return Ok(None),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        #[cfg(unix)]
        let (dev, ino) = {
            use std::os::unix::fs::MetadataExt;
            (metadata.dev(), metadata.ino())
        };
        #[cfg(windows)]
        let Some((dev, ino)) = crate::platform::file_id(path) else { return Ok(None) };
        Ok(Some(CheckoutFileIdentity { device: dev, inode: ino, birth: metadata.created().ok() }))
    }
}

#[derive(Default, Serialize, Deserialize)]
struct PreservedMerges {
    warnings: Vec<PreservedMergeWarning>,
    checkouts: Vec<PreservedCheckout>,
}

#[derive(PartialEq, Serialize, Deserialize)]
struct PreservedMergeWarning {
    target: ArchiveTarget,
    request: String,
}

#[derive(PartialEq, Serialize, Deserialize)]
struct PreservedCheckout {
    path: PathBuf,
    identity: CheckoutIdentity,
}

async fn observe_preserved_checkout(path: &Path) -> Result<Option<PreservedCheckout>> {
    Ok(CheckoutIdentity::read_path(path).await?.map(|identity| PreservedCheckout { path: crate::git::resolved(path), identity }))
}

fn captured_preserved_checkout(item: &SessionIndexItem, candidate: &Path) -> Result<Option<PreservedCheckout>> {
    // The path can hold a different checkout by the time Delete publishes protection.
    if let Some(identity) = held_checkout_origin(item)? {
        return Ok(Some(PreservedCheckout { path: resolved_checkout_path(candidate), identity }));
    }
    Ok(item.unknown.get(PRESERVED_MERGE_IDENTITY).cloned().map(serde_json::from_value).transpose()?)
}

fn resolved_checkout_path(path: &Path) -> PathBuf {
    path.parent().zip(path.file_name())
        .map_or_else(|| path.to_path_buf(), |(parent, name)| crate::git::resolved(parent).join(name))
}

async fn preserved_merges_path() -> Result<PathBuf> {
    Ok(get_sessions_dir().await?.join("preserved-merges.json"))
}

/// Keeps completed warnings when the exact generation's row is gone.
pub(crate) async fn recorded_merge_checkout_warning(target: &ArchiveTarget, request: &str) -> Result<bool> {
    if get_session_index_item(&target.id).await?.is_some_and(|row| {
        row.created == target.created && merge_warning_requests(&row).any(|saved| saved == request)
    }) {
        return Ok(true);
    }
    let records: PreservedMerges = read_json(&preserved_merges_path().await?).await?;
    Ok(records.warnings.iter().any(|saved| saved.target == *target && saved.request == request))
}

fn merge_warning_requests(item: &SessionIndexItem) -> impl Iterator<Item = &str> {
    item.unknown.get(HELD_MERGE_WARNINGS).and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str)
}

/// Publishes preservation before the index can drop a row or its checkout association.
/// Callers hold INDEX_LOCK, so the record remains valid even if the next index write fails.
async fn retain_preserved_merges(rows: &[SessionIndexItem]) -> Result<()> {
    if !rows.iter().any(|row| preserved_merge_path(row).is_some() || merge_warning_requests(row).next().is_some()) {
        return Ok(());
    }
    let path = preserved_merges_path().await?;
    let mut records: PreservedMerges = read_json(&path).await?;
    let count = (records.warnings.len(), records.checkouts.len());
    for row in rows {
        for request in merge_warning_requests(row) {
            let receipt = PreservedMergeWarning { target: ArchiveTarget::from(row), request: request.into() };
            if !records.warnings.contains(&receipt) {
                records.warnings.push(receipt);
            }
        }
        if let Some(candidate) = preserved_merge_path(row).filter(|_| merge_checkout_preserved(row)) {
            let candidate = Path::new(&candidate);
            let checkout = match captured_preserved_checkout(row, candidate)? {
                Some(captured) => Some(captured),
                None => observe_preserved_checkout(candidate).await?,
            };
            if let Some(checkout) = checkout {
                if !records.checkouts.contains(&checkout) {
                    records.checkouts.push(checkout);
                }
            }
        }
    }
    if count != (records.warnings.len(), records.checkouts.len()) {
        write_private_atomic(&path, &serde_json::to_vec(&records)?)?;
    }
    Ok(())
}

/// Rechecks the protected checkout's observed identity before retention can remove it.
pub(crate) async fn checkout_preserved_for_retention(path: &Path) -> Result<bool> {
    let records: PreservedMerges = read_json(&preserved_merges_path().await?).await?;
    if records.checkouts.is_empty() {
        return Ok(false);
    }
    let resolved = resolved_checkout_path(path);
    let candidates: Vec<_> = records.checkouts.into_iter().filter(|saved| saved.path == resolved).collect();
    if candidates.is_empty() {
        return Ok(false);
    }
    if let Some(identity) = CheckoutIdentity::read_path(path).await? {
        return Ok(candidates.iter().any(|saved| saved.identity.matches(&identity)));
    }
    for saved in candidates {
        let Some(registration) = saved.identity.registration else { continue };
        if CheckoutIdentity::file_identity(&registration.path, true).await?.as_ref() == Some(&registration.identity) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn held_checkout_origin(item: &SessionIndexItem) -> Result<Option<CheckoutIdentity>> {
    Ok(item.unknown.get(CURRENT_HELD_ARCHIVE).and_then(|state| state.get("original"))
        .filter(|value| !value.is_null()).map(|value| serde_json::from_value(value.clone())).transpose()?)
}

/// A checkout phase belongs to the archive that still owns the settled row.
pub(crate) fn held_merge_checkout(item: &SessionIndexItem, request: &str) -> Result<Option<HeldMergeCheckout>> {
    if !item.archived || !matches!(recorded_archive(item, request)?, Some(ArchiveReceipt::Complete(_))) {
        return Ok(None);
    }
    let Some(archive) = item.unknown.get(CURRENT_HELD_ARCHIVE) else { return Ok(None) };
    checkout_phase(archive, request)
}

fn checkout_phase(archive: &Value, request: &str) -> Result<Option<HeldMergeCheckout>> {
    if archive.as_str() == Some(request) {
        Ok(Some(HeldMergeCheckout::Ready))
    } else if archive["request"].as_str() == Some(request) {
        Ok(Some(serde_json::from_value(archive["checkout"].clone())?))
    } else {
        Ok(None)
    }
}

/// An attempted removal never grants authority over a replacement checkout.
pub(crate) async fn held_merge_checkout_needs_relocation(item: &SessionIndexItem) -> Result<bool> {
    if !item.archived || item.worktree_removed || item.worktree_name.is_none() {
        return Ok(false);
    }
    let Some(archive) = item.unknown.get(CURRENT_HELD_ARCHIVE) else { return Ok(false) };
    let Some(request) = archive["request"].as_str() else { return Ok(false) };
    match checkout_phase(archive, request)? {
        Some(HeldMergeCheckout::Removed) => Ok(true),
        Some(phase @ (HeldMergeCheckout::Ready | HeldMergeCheckout::Started)) => match held_checkout_origin(item)? {
            Some(original) => Ok(!original.matches_current(item).await?),
            None => Ok(phase == HeldMergeCheckout::Started),
        },
        _ => Ok(false),
    }
}

/// Finishes queued checkout handling without running Git against its path.
pub(crate) async fn finish_held_merge_checkout(
    row: &SessionIndexItem, request: &str, phase: HeldMergeCheckout, relocate: bool,
) -> Result<Option<SessionIndexItem>> {
    let _guard = INDEX_LOCK.lock().await;
    let mut rows = read_index().await?;
    let Some(item) = rows.iter_mut().find(|item| item.session_id == row.session_id) else { return Ok(None) };
    if item.created != row.created || item.worktree_removed || item.worktree_name != row.worktree_name
        || item.project_path != row.project_path || item.cwd != row.cwd
        || held_merge_checkout(item, request)? != Some(phase)
    {
        return Ok(None);
    }
    if phase == HeldMergeCheckout::Removed {
        remember_merge_path(item).await?;
    } else {
        record_preserved_merge(item, request).await?;
    }
    if relocate {
        retain_preserved_merges(std::slice::from_ref(item)).await?;
        relocate_to_project(item);
    }
    let result = item.clone();
    write_session_index(rows).await?;
    Ok(Some(result))
}

/// Acknowledge the cascade without rewriting the current flags or a replacement entry.
pub(crate) async fn complete_archive(root: &ArchiveTarget, request: &str) -> Result<()> {
    edit_item(&root.id, |item| {
        if item.created == root.created {
            if let Some(receipt) = item.unknown.get_mut(HELD_ARCHIVES).and_then(Value::as_array_mut)
                .and_then(|receipts| receipts.iter_mut().find(|value| value["request"].as_str() == Some(request))) {
                *receipt = Value::String(request.to_owned());
                return ((), true);
            }
        }
        ((), false)
    }).await?;
    Ok(())
}

pub(crate) enum FlagCascade {
    None,
    Hidden(Vec<ArchiveTarget>),
    Adopt,
}

pub(crate) struct FlagWrite {
    pub(crate) item: SessionIndexItem,
    pub(crate) targets: Vec<ArchiveTarget>,
    pub(crate) adopted: Vec<String>,
    pub(crate) detached: Vec<ArchiveTarget>,
}

#[derive(Clone, Copy)]
pub(crate) struct ArchiveRequest<'a> {
    pub(crate) id: &'a str,
    pub(crate) remove_worktree: bool,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct ReopenFence {
    pub(crate) target: ArchiveTarget,
    pub(crate) request: String,
}

#[derive(Clone, Copy)]
pub(crate) struct ReopenRequest<'a> {
    pub(crate) created: &'a str,
    pub(crate) revision: &'a str,
    pub(crate) fences: &'a [ReopenFence],
}

#[derive(Serialize, Deserialize)]
pub(crate) struct ReopenVersion {
    pub(crate) created: String,
    pub(crate) revision: String,
}

/// Reads one index snapshot for a later owner-checked reopen.
pub(crate) async fn reopen_version(session_id: &str) -> Result<Option<ReopenVersion>> {
    reopen_version_in(&read_index().await?, session_id)
}

fn reopen_version_in(sessions: &[SessionIndexItem], session_id: &str) -> Result<Option<ReopenVersion>> {
    use sha2::{Digest, Sha256};

    let Some(root) = sessions.iter().find(|item| item.session_id == session_id) else { return Ok(None) };
    let children: HashSet<_> = hidden_descendants_in(sessions, session_id).into_iter().collect();
    let mut rows: Vec<_> = sessions.iter().filter(|item| children.contains(&item.session_id)).collect();
    rows.sort_unstable_by_key(|item| &item.session_id);
    let state: Vec<_> = std::iter::once(root).chain(rows).map(|item| {
        (&item.session_id, &item.created, item.archived, item.unknown.get(ARCHIVE_REVISION), item.unknown.get(REOPEN_GENERATION))
    }).collect();
    let revision = Sha256::digest(serde_json::to_vec(&state)?).iter().map(|byte| format!("{byte:02x}")).collect();
    Ok(Some(ReopenVersion { created: root.created.clone(), revision }))
}

impl ReopenRequest<'_> {
    /// Rejects a stale decision before it changes the root or its hidden tasks.
    pub(crate) fn check(&self, current: Option<ReopenVersion>) -> Result<()> {
        anyhow::ensure!(current.is_some_and(|current| current.created == self.created && current.revision == self.revision),
            "The session or its hidden tasks changed before reopen. Try again.");
        Ok(())
    }
}

/// Check this before detaching children in preparation for an archive.
pub(crate) async fn check_archive_allowed(session_id: &str, archived: Option<bool>) -> Result<()> {
    if archived == Some(true) {
        if let Some(item) = get_session_index_item(session_id).await?.filter(|i| !i.archived) {
            if let Some(bot) = crate::bots::chat_bot(&item).await {
                return Err(BotChatArchiveRefused { session_id: session_id.into(), bot: bot.name }.into());
            }
        }
    }
    Ok(())
}

/// Commit the flags, the cascade, and its replay plan as one index replacement.
pub(crate) async fn write_session_flags(
    session_id: &str,
    archived: Option<bool>,
    pinned: Option<bool>,
    hidden: Option<bool>,
    aside: Option<bool>,
    cascade: FlagCascade,
    archive_request: Option<ArchiveRequest<'_>>,
    reopen: Option<ReopenRequest<'_>>,
) -> Result<Option<FlagWrite>> {
    let guard = INDEX_LOCK.lock().await;
    let mut sessions = read_index().await?;
    let Some(root) = sessions.iter().position(|item| item.session_id == session_id) else {
        return Ok(None);
    };
    if let Some(reopen) = reopen {
        reopen.check(reopen_version_in(&sessions, session_id)?)?;
    }
    let item = &mut sessions[root];
    let capture_checkout = archive_request.is_some_and(|request| request.remove_worktree)
        && archived == Some(true) && !item.archived && !item.worktree_removed;
    // Report actual flag changes only after the write has landed.
    let mut actions = Vec::new();

    if let Some(v) = archived {
        if item.archived != v {
            actions.push(if v { "settle" } else { "unsettle" });
        }
        set_archived_in(item, v).await?;
    }
    if let Some(v) = pinned {
        if item.pinned != v {
            actions.push(if v { "pin" } else { "unpin" });
        }
        item.pinned = v;
    }
    if let Some(v) = hidden {
        item.hidden = v;
    }
    if let Some(v) = aside {
        if item.aside != v {
            actions.push(if v { "set_aside" } else { "unset_aside" });
        }
        item.aside = v;
        // Bringing it back restarts the clock that can set it aside again.
        if !v {
            item.modified = now_rfc3339();
        }
    }

    let mut targets = vec![ArchiveTarget::from(&*item)];
    let mut detached = Vec::new();
    let adopted = match (archived, cascade) {
        (Some(archived), FlagCascade::Hidden(keep)) => {
            let keep: HashSet<_> = keep.iter().map(|target| (&target.id, &target.created)).collect();
            let leaving: HashSet<_> = left_behind_in(&sessions, session_id, |item| {
                keep.contains(&(&item.session_id, &item.created))
            }).into_iter().collect();
            for child in sessions.iter_mut().filter(|item| leaving.contains(&item.session_id)) {
                detach_in(child);
                child.unknown.insert(PENDING_REPORT_DETACH.into(), Value::Bool(true));
                detached.push(ArchiveTarget::from(&*child));
            }
            let ids: HashSet<_> = hidden_descendants_in(&sessions, session_id).into_iter().collect();
            for child in sessions.iter_mut().filter(|item| ids.contains(&item.session_id)) {
                set_archived_in(child, archived).await?;
                targets.push(ArchiveTarget::from(&*child));
            }
            Vec::new()
        }
        (Some(_), FlagCascade::Adopt) => readopt_in(&mut sessions, session_id, None),
        _ => Vec::new(),
    };
    if let Some(reopen) = reopen {
        // The same index write selects the cascade and fences its exact generations.
        for fence in reopen.fences.iter().filter(|fence| targets.contains(&fence.target)) {
            let item = sessions.iter_mut().find(|item| item.session_id == fence.target.id).unwrap();
            Uuid::parse_str(&fence.request).context("Invalid held action identifier")?;
            if recorded_archive(item, &fence.request)?.is_none() {
                push_archive_receipt(item, Value::String(fence.request.clone()));
            }
        }
    }
    if let Some(request) = archive_request {
        let receipt = serde_json::to_value(ArchiveReceipt::Pending {
            request: request.id.to_owned(), targets: targets.clone(), detached: detached.clone(),
        })?;
        push_archive_receipt(&mut sessions[root], receipt);
        let mut state = serde_json::json!({ "request": request.id, "checkout": HeldMergeCheckout::Ready });
        if capture_checkout {
            if let Some(original) = CheckoutIdentity::capture(&sessions[root]).await {
                if let Ok(original) = serde_json::to_value(original) {
                    state["original"] = original;
                }
            }
        }
        sessions[root].unknown.insert(CURRENT_HELD_ARCHIVE.into(), state);
        if request.remove_worktree && sessions[root].worktree_name.is_some() && !sessions[root].worktree_removed {
            record_preserved_merge(&mut sessions[root], request.id).await?;
        }
    }
    let item = sessions[root].clone();
    write_session_index(sessions).await?;
    drop(guard);
    for action in actions {
        crate::analytics::feature_used(action);
    }
    Ok(Some(FlagWrite { item, targets, adopted, detached }))
}

async fn set_archived_in(item: &mut SessionIndexItem, archived: bool) -> Result<()> {
    let relocate = held_merge_checkout_needs_relocation(item).await?;
    if relocate || merge_checkout_preserved(item) {
        remember_merge_path(item).await?;
    }
    if relocate {
        retain_preserved_merges(std::slice::from_ref(item)).await?;
        relocate_to_project(item);
    }
    item.unknown.remove(CURRENT_HELD_ARCHIVE);
    if archived {
        item.unknown.insert(ARCHIVE_REVISION.into(), Value::String(Uuid::new_v4().to_string()));
    } else if item.archived {
        item.unknown.insert(REOPEN_GENERATION.into(), Value::String(Uuid::new_v4().to_string()));
    }
    item.archived = archived;
    Ok(())
}

/// Records an issue against a session, answering with the list as written.
///
/// An issue already linked is *replaced* rather than appended: re-tagging is how
/// a stale title gets refreshed, and the alternative is one issue drawn twice
/// under two spellings of its name.
///
/// Matched on the tracker's own id **or** the human identifier, within a
/// tracker — the same reading [`unlink_session_issue`] takes, and for a sharper
/// reason. The two write different things into `id`: a resolved link carries
/// Linear's UUID, while one written blind (`wain issue link`, or a tag no key
/// could be found for) carries the identifier itself. Keyed on `id` alone,
/// `DRA-53` linked blind and `DRA-53` resolved a moment later are two rows for
/// one issue. Neither spelling can collide with the other — one is a UUID.
///
/// `modified` is left alone for [`set_session_flags`]'s reason — it orders the
/// sidebar, and tagging must not jump the row to the top of it.
pub async fn link_session_issue(session_id: &str, issue: IssueRef) -> Result<Vec<IssueRef>> {
    update_item(session_id, |item| {
        match item.issues.iter_mut().find(|linked| {
            linked.tracker == issue.tracker
                && (linked.id == issue.id
                    || linked.identifier.eq_ignore_ascii_case(&issue.identifier))
        }) {
            Some(existing) => *existing = issue,
            None => item.issues.push(issue),
        }
        item.issues.clone()
    })
    .await?
    .with_context(|| format!("no such session: {session_id}"))
}

/// Removes one link, matched on the tracker's own id *or* the human
/// identifier.
///
/// Both, because the two callers hold different things: the panel has the whole
/// [`IssueRef`] and passes its id, while a person at the CLI types `DRA-53`.
/// Neither spelling can collide with the other — one is a UUID.
///
/// A key the session never carried is not an error: the caller asked for it to
/// be gone, and it is.
pub async fn unlink_session_issue(session_id: &str, key: &str) -> Result<Vec<IssueRef>> {
    update_item(session_id, |item| {
        item.issues
            .retain(|linked| linked.id != key && !linked.identifier.eq_ignore_ascii_case(key));
        item.issues.clone()
    })
    .await?
    .with_context(|| format!("no such session: {session_id}"))
}

/// Dismisses one pull request from a session, answering the list as written.
///
/// Keyed on the URL so dismissing twice is one row, and a second dismissal
/// refreshes the title. Nothing reaches GitHub: the PR is untouched, and only
/// what this session shows changes.
pub async fn dismiss_session_pr(
    session_id: &str,
    url: &str,
    number: u64,
    title: Option<String>,
) -> Result<Vec<DismissedPr>> {
    update_item(session_id, |item| {
        let pr = DismissedPr { url: url.to_string(), number, title: title.unwrap_or_default() };
        match item.dismissed_prs.iter_mut().find(|d| d.url == pr.url) {
            Some(existing) => *existing = pr,
            None => item.dismissed_prs.push(pr),
        }
        item.dismissed_prs.clone()
    })
    .await?
    .with_context(|| format!("no such session: {session_id}"))
}

/// Puts one back. A URL the session never carried is not an error: the caller
/// asked for it to be gone, and it is.
pub async fn restore_session_pr(session_id: &str, url: &str) -> Result<Vec<DismissedPr>> {
    update_item(session_id, |item| {
        item.dismissed_prs.retain(|d| d.url != url);
        item.dismissed_prs.clone()
    })
    .await?
    .with_context(|| format!("no such session: {session_id}"))
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct DeletePlan {
    keeps_children: bool,
    targets: Vec<DeleteTarget>,
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
struct DeleteTarget {
    session: ArchiveTarget,
    archived: bool,
    reopened: Option<String>,
}

impl DeletePlan {
    /// The guarded root first, followed by the exact hidden descendants.
    pub(crate) fn ids(&self) -> impl Iterator<Item = &str> {
        self.targets.iter().map(|target| target.session.id.as_str())
    }

    fn check(&self, sessions: &[SessionIndexItem]) -> Result<()> {
        let root = &self.targets.first().context("empty delete plan")?.session.id;
        if delete_plan_in(sessions, root, self.keeps_children).as_ref() != Some(self) {
            return Err(DeleteTargetChanged.into());
        }
        Ok(())
    }
}

#[derive(Debug)]
pub(crate) struct DeleteTargetChanged;

impl std::fmt::Display for DeleteTargetChanged {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("The session or its hidden tasks changed before deletion. Review them and try again.")
    }
}

impl std::error::Error for DeleteTargetChanged {}

fn delete_plan_in(sessions: &[SessionIndexItem], root: &str, keeps_children: bool) -> Option<DeletePlan> {
    let parent = sessions.iter().find(|item| item.session_id == root)?;
    let children: HashSet<_> = if keeps_children { HashSet::new() } else {
        hidden_descendants_in(sessions, root).into_iter().collect()
    };
    let mut rows: Vec<_> = sessions.iter().filter(|item| children.contains(&item.session_id)).collect();
    rows.sort_unstable_by_key(|item| &item.session_id);
    let targets = std::iter::once(parent).chain(rows).map(|item| DeleteTarget {
        session: ArchiveTarget::from(item),
        archived: item.archived,
        reopened: item.unknown.get(REOPEN_GENERATION).and_then(Value::as_str).map(str::to_owned),
    }).collect();
    Some(DeletePlan { keeps_children, targets })
}

/// Records the exact generations in a held delete before shutdown. A replay
/// must not capture new descendants or sessions reopened after that attempt.
pub(crate) async fn prepare_delete(root: &str, keeps_children: bool, request: Option<&str>) -> Result<Option<DeletePlan>> {
    let _guard = INDEX_LOCK.lock().await;
    let mut sessions = read_index().await?;
    let Some(plan) = delete_plan_in(&sessions, root, keeps_children) else { return Ok(None) };
    if let Some(request) = request {
        let item = sessions.iter_mut().find(|item| item.session_id == root).unwrap();
        if let Some(receipt) = item.unknown.get(HELD_DELETES).and_then(|receipts| receipts.get(request)) {
            let recorded: DeletePlan = serde_json::from_value(receipt.clone())?;
            if plan != recorded {
                return Err(DeleteTargetChanged.into());
            }
            return Ok(Some(recorded));
        }
        let mut receipts = item.unknown.get(HELD_DELETES).and_then(Value::as_object).cloned().unwrap_or_default();
        receipts.insert(request.to_owned(), serde_json::to_value(&plan)?);
        item.unknown.insert(HELD_DELETES.into(), Value::Object(receipts));
        write_session_index(sessions).await?;
    }
    Ok(Some(plan))
}

/// Validates the plan after acquiring all target lifecycle locks.
pub(crate) async fn check_delete(plan: &DeletePlan) -> Result<()> {
    plan.check(&read_index().await?)
}

pub(crate) struct DeletedRows {
    pub(crate) rows: Vec<SessionIndexItem>,
    pub(crate) adopted: Vec<String>,
    pub(crate) cleanup_warning: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct DeleteCleanup {
    pub(crate) root: ArchiveTarget,
    pub(crate) target: ArchiveTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) adopt_to: Option<ArchiveTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    receipt: Option<DeleteReceipt>,
}

#[derive(Serialize, Deserialize)]
struct PreparedDelete {
    index: IndexStamp,
    cleanup: Vec<DeleteCleanup>,
    // An earlier prepare journal stored the receipt alongside its jobs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    receipt: Option<DeleteReceipt>,
}

#[derive(Clone, Serialize, Deserialize)]
struct DeleteReceipt {
    #[serde(flatten)]
    commit: DeleteCommit,
    cleanup_warning: Option<String>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct DeleteCommit {
    target: ArchiveTarget,
    request: String,
}

#[derive(Debug)]
pub(crate) struct CommittedDeleteReceiptPending(anyhow::Error);

impl std::fmt::Display for CommittedDeleteReceiptPending {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "The Delete committed, but its receipt is unavailable: {:#}", self.0)
    }
}

impl std::error::Error for CommittedDeleteReceiptPending {}

async fn delete_commits(dir: &Path) -> Result<Vec<DeleteCommit>> {
    read_json(&dir.join("delete-commits.json")).await
}

async fn retain_delete_receipt(dir: &Path, receipt: DeleteReceipt) -> Result<()> {
    let commit = receipt.commit.clone();
    let path = dir.join("delete-receipts.json");
    let mut receipts: Vec<DeleteReceipt> = read_json(&path).await?;
    if !receipts.iter().any(|saved| saved.commit == commit) {
        receipts.push(receipt);
        write_private_atomic(&path, &serde_json::to_vec(&receipts)?)?;
    }
    // Keep independent proof before retiring the job that held the receipt.
    let mut commits = delete_commits(dir).await?;
    if !commits.contains(&commit) {
        commits.push(commit);
        write_private_atomic(&dir.join("delete-commits.json"), &serde_json::to_vec(&commits)?)?;
    }
    Ok(())
}

impl DeleteCommit {
    fn matches(&self, target: &ArchiveTarget, request: &str) -> bool {
        self.target == *target && self.request == request
    }
}

async fn read_delete_jobs(path: &Path) -> Result<HashMap<ArchiveTarget, DeleteCleanup>> {
    // Older ledgers used only the session ID as their JSON key.
    let records: HashMap<String, DeleteCleanup> = read_json(path).await?;
    let mut jobs = HashMap::new();
    for job in records.into_values() {
        if jobs.insert(job.target.clone(), job).is_some() {
            bail!("duplicate session generation in delete cleanup ledger");
        }
    }
    Ok(jobs)
}

fn write_delete_jobs(path: &Path, jobs: &HashMap<ArchiveTarget, DeleteCleanup>) -> Result<()> {
    let records: HashMap<_, _> = jobs.iter().map(|(target, job)| {
        (format!("{}:{}{}", target.id.len(), target.id, target.created), job)
    }).collect();
    write_private_atomic(path, &serde_json::to_vec(&records)?)?;
    Ok(())
}

/// Publish intents only if the prepared index actually replaced the index file.
async fn publish_delete_cleanup(index: &Path) -> Result<()> {
    let path = index.with_file_name("delete-prepared.json");
    let bytes = match fs::read(&path).await {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    let mut prepared: PreparedDelete = serde_json::from_slice(&bytes)?;
    let stamp = IndexStamp::at(index).await.context("could not verify the session index for delete recovery")?;
    if stamp == prepared.index {
        let committed = index.with_file_name("delete-cleanup.json");
        let mut jobs = read_delete_jobs(&committed).await?;
        if let Some(receipt) = prepared.receipt {
            let root = prepared.cleanup.iter_mut().find(|job| job.target == receipt.commit.target)
                .context("the prepared Delete receipt has no matching cleanup job")?;
            root.receipt = Some(receipt);
        }
        for job in prepared.cleanup {
            // A replay of the prepared file must preserve any route already advanced.
            match jobs.entry(job.target.clone()) {
                std::collections::hash_map::Entry::Occupied(mut entry) => {
                    if entry.get().receipt.is_none() {
                        entry.get_mut().receipt = job.receipt;
                    }
                }
                std::collections::hash_map::Entry::Vacant(entry) => { entry.insert(job); }
            }
        }
        write_delete_jobs(&committed, &jobs)?;
    }
    fs::remove_file(&path).await?;
    Ok(())
}

/// Reads the outcome even after the row and its artifact jobs are gone.
pub(crate) async fn recorded_delete_warning(target: &ArchiveTarget, request: &str) -> Result<Option<String>> {
    let _guard = INDEX_LOCK.lock().await;
    let dir = get_sessions_dir().await?;
    publish_delete_cleanup(&dir.join("index.json")).await?;
    let jobs = read_delete_jobs(&dir.join("delete-cleanup.json")).await?;
    if let Some(receipt) = jobs.get(target).and_then(|job| job.receipt.as_ref()).filter(|receipt| receipt.commit.matches(target, request)) {
        return Ok(receipt.cleanup_warning.clone());
    }
    let receipts = read_json::<Vec<DeleteReceipt>>(&dir.join("delete-receipts.json")).await;
    if let Ok(receipts) = &receipts {
        if let Some(receipt) = receipts.iter().find(|receipt| receipt.commit.matches(target, request)) {
            return Ok(receipt.cleanup_warning.clone());
        }
    }
    if delete_commits(&dir).await?.iter().any(|commit| commit.matches(target, request)) {
        let error = receipts.err().unwrap_or_else(|| anyhow::anyhow!("the recorded receipt is missing"));
        return Err(CommittedDeleteReceiptPending(error).into());
    }
    receipts.map(|_| None)
}

/// Loads the committed cleanup records, including the last index rename after a restart.
pub(crate) async fn delete_cleanups() -> Result<Vec<DeleteCleanup>> {
    let _guard = INDEX_LOCK.lock().await;
    let dir = get_sessions_dir().await?;
    publish_delete_cleanup(&dir.join("index.json")).await?;
    let jobs = read_delete_jobs(&dir.join("delete-cleanup.json")).await?;
    Ok(jobs.into_values().collect())
}

/// Pins the report destination until the caller commits its tracking update.
#[cfg(any(feature = "serve", feature = "desktop"))]
pub(crate) async fn with_deleted_report_route<F>(from: &ArchiveTarget, adopt: impl FnOnce(Option<ArchiveTarget>, bool) -> F) -> Result<bool>
where
    F: std::future::Future<Output = Result<bool>>,
{
    let _guard = INDEX_LOCK.lock().await;
    let dir = get_sessions_dir().await?;
    publish_delete_cleanup(&dir.join("index.json")).await?;
    let jobs = read_delete_jobs(&dir.join("delete-cleanup.json")).await?;
    let items = read_index().await?;
    let legacy_unambiguous = !items.iter().any(|row| row.session_id == from.id)
        && jobs.keys().filter(|target| target.id == from.id).take(2).count() == 1;

    let mut current = from;
    let mut visited = HashSet::new();
    while let Some(job) = jobs.get(current) {
        let Some(next) = &job.adopt_to else { return adopt(None, legacy_unambiguous).await };
        if !visited.insert(current) {
            break;
        }
        if items.iter().any(|row| row.session_id == next.id && row.created == next.created) {
            return adopt(Some(next.clone()), legacy_unambiguous).await;
        }
        current = next;
    }
    bail!("the recorded report destination is unavailable")
}

/// Removes only the completed record, never a newer deletion of the same id.
pub(crate) async fn complete_delete_cleanup(target: &ArchiveTarget) -> Result<()> {
    let _guard = INDEX_LOCK.lock().await;
    let dir = get_sessions_dir().await?;
    publish_delete_cleanup(&dir.join("index.json")).await?;
    let path = dir.join("delete-cleanup.json");
    let mut jobs = read_delete_jobs(&path).await?;
    if let Some(completed) = jobs.remove(target) {
        // Leave the receipt on the committed job until it has a durable home.
        if let Some(receipt) = completed.receipt {
            retain_delete_receipt(&dir, receipt).await?;
        }
        for job in jobs.values_mut().filter(|job| job.adopt_to.as_ref() == Some(target)) {
            job.adopt_to.clone_from(&completed.adopt_to);
        }
        write_delete_jobs(&path, &jobs)?;
    }
    Ok(())
}

impl DeleteCleanup {
    /// Checks whether artifacts keyed by ID are unclaimed. `None` means the job already completed.
    pub(crate) async fn artifacts_unclaimed(&self) -> Result<Option<bool>> {
        let _guard = INDEX_LOCK.lock().await;
        let dir = get_sessions_dir().await?;
        let path = dir.join("index.json");
        publish_delete_cleanup(&path).await?;
        let jobs = read_delete_jobs(&dir.join("delete-cleanup.json")).await?;
        if !jobs.contains_key(&self.target) {
            return Ok(None);
        }
        let items: Vec<SessionIndexItem> = serde_json::from_slice(&fs::read(path).await?)?;
        Ok(Some(!items.iter().any(|item| item.session_id == self.target.id)))
    }
}

/// Removes every verified row and adopts surviving tasks in one index write.
pub(crate) async fn commit_delete(root: &str, plan: &DeletePlan, request: Option<&str>) -> Result<DeletedRows> {
    let _guard = INDEX_LOCK.lock().await;
    let mut sessions = read_index().await?;
    plan.check(&sessions)?;
    let (adopted, adopt_to) = if plan.keeps_children {
        let root_item = sessions.iter().find(|item| item.session_id == root).unwrap();
        let above = tree_parent_in(&sessions, root_item).and_then(|item| live_from_in(&sessions, item, Some(root)))
            .map(ArchiveTarget::from);
        (readopt_in(&mut sessions, root, Some(root)), above)
    } else {
        (Vec::new(), None)
    };
    let ids: HashSet<_> = plan.ids().collect();
    let (mut rows, remaining): (Vec<_>, _) = sessions.into_iter().partition(|item| ids.contains(item.session_id.as_str()));
    for row in &mut rows {
        if preserved_merge_path(row).is_none() && held_merge_checkout_needs_relocation(row).await? {
            remember_merge_path(row).await?;
        }
    }
    retain_preserved_merges(&rows).await?;
    let root = plan.targets[0].session.clone();
    let cleanup_warning = (request.is_some() && rows.iter().any(|row| !row.worktree_removed && row.worktree_name.is_some()))
        .then(|| "The session was deleted. Worktree cleanup was skipped because checkout ownership could not be verified for this deferred request.".into());
    let receipt = request.map(|request| DeleteReceipt {
        commit: DeleteCommit { target: root.clone(), request: request.into() },
        cleanup_warning: cleanup_warning.clone(),
    });
    let cleanup = rows.iter().map(|row| {
        let target = ArchiveTarget::from(row);
        let is_root = target == root;
        DeleteCleanup {
            root: root.clone(),
            target,
            adopt_to: if is_root { adopt_to.clone() } else { None },
            receipt: if is_root { receipt.clone() } else { None },
        }
    }).collect();
    write_index_with_cleanup(remaining, Some(cleanup)).await?;
    Ok(DeletedRows { rows, adopted, cleanup_warning })
}

/// Drops a deleted generation's event log under its lifecycle lock.
pub(crate) async fn delete_session_log(session_id: &str) -> Result<()> {
    let path = get_session_path(session_id).await?;
    match fs::remove_file(&path).await {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e).context("failed to delete session log"),
    }
}

#[cfg(test)]
pub(crate) async fn remove_session_fixture(session_id: &str) -> Result<()> {
    let _guard = INDEX_LOCK.lock().await;
    let mut rows = read_index().await?;
    rows.retain(|row| row.session_id != session_id);
    write_session_index(rows).await?;
    delete_session_log(session_id).await
}

/// Sets one entry's status. Returns the entry as written, or `None` if the id
/// is unknown.
///
/// Starting and finishing bump `modified`: the field means "last activity".
/// Starting is the send's bump too, folded in here so a turn costs one index
/// write fewer. Clearing the unread mark is a read, not activity.
pub async fn set_session_status(
    session_id: &str,
    status: SessionStatus,
) -> Result<Option<SessionIndexItem>> {
    Ok(set_session_status_moving(session_id, status, status != SessionStatus::Idle, None).await?.map(|(item, _)| item))
}

/// [`set_session_status`], saying whether the row's time moves: a turn opened
/// by another session's message leaves it where it was (#224), since a row
/// that only got quiet traffic does not move up the list. Answers the status
/// it replaced too.
pub async fn set_session_status_moving(
    session_id: &str,
    status: SessionStatus,
    moves: bool,
    finished: Option<bool>,
) -> Result<Option<(SessionIndexItem, SessionStatus)>> {
    update_item(session_id, |item| {
        let was = item.status;
        item.status = status;
        if status == SessionStatus::InProgress {
            item.finished = Some(false);
        } else if let Some(finished) = finished {
            item.finished = Some(finished);
        }
        if moves {
            item.modified = now_rfc3339();
        }
        (item.clone(), was)
    })
    .await
}

/// Records a turn's result when it leaves the unread status where it was.
pub async fn set_session_finished(session_id: &str, finished: bool) -> Result<Option<SessionIndexItem>> {
    Ok(edit_item(session_id, |item| {
        if item.status == SessionStatus::InProgress || item.finished == Some(finished) {
            return (None, false);
        }
        item.finished = Some(finished);
        (Some(item.clone()), true)
    }).await?.flatten())
}

/// Records a model the harness moved the session to on its own — a refusal's
/// fallback — so a resume and the composer follow it.
pub async fn set_session_model(
    session_id: &str,
    model: ModelId,
) -> Result<Option<SessionIndexItem>> {
    update_item(session_id, |item| {
        item.model = model;
        item.clone()
    })
    .await
}

/// Records a stance picked outside the composer — Edit bot — for the next send
/// to carry out, leaving every other field as it was.
pub async fn set_session_stance(
    session_id: &str,
    permission_mode: ApprovalPolicy,
) -> Result<Option<SessionIndexItem>> {
    update_item(session_id, |item| {
        item.permission_mode = permission_mode;
        item.clone()
    })
    .await
}

/// Records a model and effort picked from outside the composer — `wain session
/// model` — for the session's next send to carry out, as a picker's pick is.
pub async fn set_session_pick(
    session_id: &str,
    model: ModelId,
    effort: Option<Effort>,
) -> Result<Option<SessionIndexItem>> {
    update_item(session_id, |item| {
        item.model = model;
        item.effort = effort;
        // A level a newer build wrote is replaced by this explicit one, or
        // that build would read its own back over it.
        item.effort_above = None;
        item.clone()
    })
    .await
}

/// Moves a session out of the worktree it was running in and back to its
/// project root, which is what makes it survive the directory being deleted.
///
/// `cwd` is the load-bearing field: `send_msg` reads it off the index rather
/// than trusting its caller, so a session left pointing at a deleted directory
/// would fail to spawn on the next prompt. The CLI meets us here — it resumes
/// a session whose worktree is gone in the launch directory and clears its own
/// worktree binding — so after this write both sides agree the session lives
/// at the project root.
///
/// `worktree_name` goes and `branch` stays, and the second half is the one
/// worth stating. `branch` holds `worktree-<name>` — the branch the CLI made
/// and the work landed on, written there by `new` — not the base it forked
/// from, so it is exactly what the PR lookup needs and the only record of it
/// left once the tree and the local branch are gone. `sessionBranch` falls
/// back to it when there is no worktree name, which is what keeps the PR tab
/// on a settled session pointing at that session's own PR. Clearing it here
/// took the tab away from every worktree session the moment it was tidied up.
///
/// `worktree_removed` is what makes that fallback reachable. The PR tab prefers
/// git's own reading of HEAD over anything the index remembers, and after this
/// write that reading comes from the project root — a checkout shared with
/// every other session and with the reader's editor, so it answers `main` and
/// the tab hides itself again. The flag says "this session no longer has a
/// checkout of its own", which is the fact that settles which of the two wins.
///
/// Returns the entry as written, or `None` for an id the index doesn't hold.
pub async fn relocate_session_to_project(
    session_id: &str,
) -> Result<Option<SessionIndexItem>> {
    update_item(session_id, |item| {
        relocate_to_project(item);
        item.clone()
    })
    .await
}

fn relocate_to_project(item: &mut SessionIndexItem) {
    let root = project_root_of(&item.project_path).to_string();
    item.project_path = root.clone();
    item.cwd = root;
    item.worktree_name = None;
    item.worktree_removed = true;
}

/// Marks the sessions whose worktree was deleted before the index recorded it.
///
/// `worktree_removed` arrived after the removal path already worked, so every
/// tree settled before it reads as a session that still owns its directory —
/// which is the one reading that takes its PR tab away, since git's HEAD in the
/// shared project root then outranks the branch the work landed on. Inferred
/// from the shape the relocation leaves behind and nothing else: no worktree
/// name, `cwd` back at the project root, and a `branch` still holding the
/// `worktree-` prefix that only [`SessionIndexItem::new`] mints. A plain
/// session sitting on a branch named that way is the false positive this can
/// produce, and it costs that session its recorded branch instead of its HEAD
/// rather than anything destructive.
///
/// It also repairs the entries that shape cannot describe: a tree removed by
/// anything but Wain's own delete leaves `cwd` naming a directory that is gone,
/// and every `git` and `gh` spawned there then fails with ENOENT before the
/// binary is reached. See [`surviving_root`] for where those go.
///
/// Those get `worktree_removed` too, including the mis-filed `wain new` entries
/// that were never worktree sessions at all — so `session_branch` answers their
/// recorded branch, which is the *caller's*, and their PR tab draws the caller's
/// PR. That is the same false positive the shape rule above can produce,
/// arriving by another door, and it is honest here for the same reason: their
/// work did land on that branch.
///
/// Writes only when it changed something, so this is a read on every launch
/// after the first.
pub async fn backfill_removed_worktrees() -> Result<()> {
    let _guard = INDEX_LOCK.lock().await;

    let mut sessions = read_index().await?;
    // `is_dir` rather than a test for ENOENT specifically, which is the defect
    // being repaired. An unreadable directory — macOS TCC before the folder
    // prompt, a stalled network volume — reads as gone here, and that is only
    // safe because every candidate is an ancestor of the `cwd` or the recorded
    // project, so a whole-subtree failure answers false for all of them and
    // `surviving_root` finds nothing to move to. A candidate readable while the
    // `cwd` is not would relocate a session whose tree is merely unreachable,
    // costing it the flag below rather than anything destructive.
    if mark_relocated(&mut sessions, |dir| Path::new(dir).is_dir()) {
        write_session_index(sessions).await?;
    }

    Ok(())
}

/// Split out from the async read so it can be tested without an `index.json`.
/// Answers whether anything changed, which is what decides the write.
fn mark_relocated(items: &mut [SessionIndexItem], dir_exists: impl Fn(&str) -> bool) -> bool {
    let mut changed = false;
    for item in items.iter_mut() {
        // A fork into a new tree has no directory until its first send makes
        // one, and `fork_from` is what says so. Read as a tree that was
        // deleted, it lost `worktree_name` here and then spawned in the shared
        // checkout it was forked to get away from.
        let unmade_fork = item.fork_from.is_some() && item.worktree_name.is_some();
        if !unmade_fork && !dir_exists(&item.cwd) {
            if let Some(root) = surviving_root(item, &dir_exists) {
                item.project_path = root.clone();
                item.cwd = root;
                item.worktree_name = None;
                item.worktree_removed = true;
                changed = true;
                continue;
            }
        }

        let relocated = item.worktree_name.is_none()
            && item.cwd == item.project_path
            && item
                .branch
                .as_deref()
                .is_some_and(|b| b.starts_with("worktree-"));

        if relocated && !item.worktree_removed {
            item.worktree_removed = true;
            changed = true;
        }
    }
    changed
}

/// Resets persisted running rows and returns only the turns the restart cut.
/// A result can reach the log before its index update, so check the last boundary first.
pub async fn reset_in_progress_sessions() -> Result<Vec<String>> {
    let _guard = INDEX_LOCK.lock().await;

    let dir = get_sessions_dir().await?;
    let mut sessions = read_index().await?;
    let mut reset = Vec::new();
    let mut changed = false;
    for item in sessions.iter_mut().filter(|item| item.status == SessionStatus::InProgress) {
        let boundary = indexed_turn_boundary(item, &dir).await.unwrap_or_else(|e| {
            eprintln!("[finish recovery] {}: {e:#}", item.session_id);
            None
        });
        item.status = SessionStatus::Idle;
        item.finished = Some(matches!(boundary, Some(TurnBoundary::Closed(true))));
        if !matches!(boundary, Some(TurnBoundary::Closed(_))) {
            reset.push(item.session_id.clone());
        }
        changed = true;
    }

    if changed {
        write_session_index(sessions).await?;
    }

    Ok(reset)
}

/// Projects the last real turn into older index entries once, before clients load the list.
pub async fn backfill_finished_sessions() -> Result<()> {
    let _guard = INDEX_LOCK.lock().await;
    let dir = get_sessions_dir().await?;
    let mut sessions = read_index().await?;
    let mut changed = false;
    for item in sessions.iter_mut().filter(|item| item.finished.is_none()) {
        match indexed_turn_boundary(item, &dir).await {
            Ok(boundary) => {
                item.finished = Some(matches!(boundary, Some(TurnBoundary::Closed(true))));
                changed = true;
            }
            Err(e) => eprintln!("[finish backfill] {}: {e:#}", item.session_id),
        }
    }
    if changed {
        write_session_index(sessions).await?;
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TurnBoundary {
    Open,
    Closed(bool),
}

async fn indexed_turn_boundary(item: &SessionIndexItem, dir: &Path) -> Result<Option<TurnBoundary>> {
    if item.fork_from.is_some() || item.cut.is_some() {
        return Ok(None);
    }
    last_turn_boundary(&dir.join(format!("{}.jsonl", item.session_id))).await
}

async fn last_turn_boundary(path: &Path) -> Result<Option<TurnBoundary>> {
    let mut file = match fs::File::open(path).await {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let end = file.metadata().await?.len();
    let found = read_back_bytes(&mut file, end, 16 * 1024, |buf, at_top| {
        let mut failed = HashSet::new();
        newest_line(buf, at_top, |_, line| turn_boundary(line, &mut failed).is_some()).map(|(at, _)| at)
    }).await?;
    Ok(found
        .and_then(|(buf, _)| turn_boundary(buf.split(|&byte| byte == b'\n').next()?, &mut HashSet::new())))
}

/// The result of a main-thread turn. Child results and transcript chatter do not close it.
pub fn completed_turn(payload: &AgentEventPayload) -> Option<bool> {
    match payload {
        AgentEventPayload::TurnCompleted { status, stop_reason, auth_failed, .. } => {
            Some(*status == TurnStatus::Success && !auth_failed && stop_reason.as_deref() != Some("interrupted"))
        }
        _ => None,
    }
}

/// While scanning backward, canceled sends leave the earlier turn's boundary in force.
fn turn_boundary(line: &[u8], failed: &mut HashSet<String>) -> Option<TurnBoundary> {
    if opens_turn(line) {
        return Some(TurnBoundary::Open);
    }
    if ![b"\"turn_completed\"".as_slice(), b"\"turn_started\"", b"\"queued_turn_handoff\"", b"\"queued_turn_handoff_failed\"", b"\"restart_cut\""]
        .iter()
        .any(|needle| line.windows(needle.len()).any(|part| part == *needle))
    {
        return None;
    }
    let event = parse_line::<AgentEvent>(line).filter(|e| e.subagent.is_none())?;
    match event.payload {
        AgentEventPayload::QueuedTurnHandoffFailed { handoff_id, .. } => {
            failed.insert(handoff_id);
            None
        }
        AgentEventPayload::QueuedTurnHandoff { .. } => {
            (!failed.contains(&event.id)).then_some(TurnBoundary::Open)
        }
        AgentEventPayload::TurnStarted(_) | AgentEventPayload::RestartCut { .. } => Some(TurnBoundary::Open),
        payload => completed_turn(&payload).map(TurnBoundary::Closed),
    }
}

/// Replaces one entry's generated title. Returns the entry as written, or
/// `None` if the id is unknown — a session deleted while its title was being
/// generated — or the reader has renamed it, since their name wins.
///
/// `modified` is left alone, like [`set_session_flags`]: it orders the sidebar,
/// and a title landing seconds after the send would jump the session to the top
/// of it for a reason the user never took.
pub async fn set_session_title(session_id: &str, title: &str) -> Result<Option<SessionIndexItem>> {
    let written = edit_item(session_id, |item| {
        let took = item.take_generated_title(title);
        (took.then(|| item.clone()), took)
    })
    .await?;
    Ok(written.flatten())
}

/// The reader's own name for a session, locked against every generated title
/// after it. `modified` is left alone for [`set_session_title`]'s reason.
pub async fn rename_session(session_id: &str, title: &str) -> Result<Option<SessionIndexItem>> {
    update_item(session_id, |item| {
        item.title = title.to_string();
        item.title_locked = true;
        item.clone()
    })
    .await
}

/// How a session runs on the agent it moves to: picks that belong to one agent.
pub struct AgentPick {
    pub model: ModelId,
    pub effort: Option<Effort>,
    pub permission_mode: ApprovalPolicy,
    pub fast: bool,
}

/// Moves a session onto `to` and its picks in one write, so a failed send
/// never leaves an agent beside another's model. Remembers the agent it
/// leaves where `remember`: that agent holds a conversation here to resume.
pub async fn set_session_agent(
    session_id: &str,
    to: Harness,
    pick: AgentPick,
    remember: bool,
) -> Result<Option<SessionIndexItem>> {
    update_item(session_id, |item| {
        if remember && !item.other_agents.contains(&item.harness) {
            item.other_agents.push(item.harness);
        }
        item.harness = to;
        item.model = pick.model;
        item.effort = pick.effort;
        item.effort_above = None;
        item.permission_mode = pick.permission_mode;
        item.fast = pick.fast;
        item.switched = true;
        item.clone()
    })
    .await
}

/// Records the id the harness knows this session by.
///
/// Written once, when `thread/start` answers. A session whose entry has gone —
/// deleted while its child was starting — answers `Ok` rather than erroring:
/// there is nothing to record it on and nothing has gone wrong.
pub async fn set_session_thread_id(session_id: &str, thread_id: &str) -> Result<()> {
    update_item(session_id, |item| item.thread_id = Some(thread_id.to_string())).await?;
    Ok(())
}

/// A level no shipped build can spell, written as one every build can.
///
/// An older Wain sharing `~/.wain` deserializes `effort` as its own closed
/// `Effort`, and serde fails a line on an unknown *variant* where it tolerates
/// an unknown field. The index is one JSON array, so that failed line is the
/// whole file: a single session on `ultra` would read as **no sessions at all**
/// in a release build running beside this one. Proven, not assumed.
///
/// So `ultra` goes down as `max` — a real level, one rung below, which that
/// build can run — with the truth beside it under a name it has never heard of.
/// Its `unknown` flatten carries that field through untouched, so the round
/// trip is lossless as long as nothing rewrites `effort` itself.
///
/// This is the same bargain `Harness::Other` makes, and the same ordering rule:
/// protection has to ship *before* the value it protects, never after. It
/// cannot help builds already out there, which is exactly why the stand-in has
/// to be a level they already know rather than a new spelling of "unknown".
fn encode_effort(item: &SessionIndexItem) -> SessionIndexItem {
    let mut out = item.clone();

    if out.effort == Some(Effort::Ultra) {
        out.effort = Some(Effort::Max);
        out.effort_above = Some(Effort::Ultra.as_arg().to_string());
    } else if !carries_unreadable_level(&out) {
        // Never written beside a level that is not the stand-in, or the pair
        // below cannot tell a real `max` from an encoded `ultra`. Dropped here
        // rather than in `decode_effort` for the level a reader moved *down*
        // to: that entry keeps the stand-in and loses the forward field, which
        // is what the two functions have to agree on.
        out.effort_above = None;
    }

    out
}

/// Whether this entry holds a level written by a build newer than this one.
///
/// Such an entry is passed through whole — stand-in and forward field both —
/// rather than repaired or dropped. This build genuinely cannot say what the
/// level is, so the honest thing is to run the stand-in beside it and leave the
/// record for a build that can. Same shape as `SessionIndexItem.unknown`: what
/// cannot be read is preserved, never erased.
fn carries_unreadable_level(item: &SessionIndexItem) -> bool {
    item.effort == Some(Effort::Max)
        && matches!(&item.effort_above, Some(level) if Effort::from_arg(level).is_none())
}

/// The inverse, and it is **conditional on the stand-in still being there**.
///
/// An older build that rewrites this entry writes whatever level its own
/// composer holds while leaving `effort_above` alone in its `unknown` map — so
/// a pair reading `high` + `ultra` means somebody moved the effort down, and
/// honouring the forward field there would silently put the session back on a
/// level the reader just left.
fn decode_effort(item: &mut SessionIndexItem) {
    // A level this build cannot spell is left exactly as it arrived: `effort`
    // stays the stand-in, which is runnable, and the forward field stays put so
    // the next write hands it back rather than erasing what a newer build knew.
    if carries_unreadable_level(item) {
        return;
    }

    if item.effort == Some(Effort::Max) {
        if let Some(above) = item.effort_above.as_deref().and_then(Effort::from_arg) {
            item.effort = Some(above);
        }
    }

    // Cleared so the in-memory item has exactly one place its effort lives.
    // Everything above this line — the frontend included — reads `effort`.
    item.effort_above = None;
}

/// Caller must hold `INDEX_LOCK`: this rewrites the whole file, so a concurrent
/// writer would drop the other's entry.
async fn write_session_index(sessions: Vec<SessionIndexItem>) -> Result<()> {
    write_index_with_cleanup(sessions, None).await
}

async fn write_index_with_cleanup(sessions: Vec<SessionIndexItem>, cleanup: Option<Vec<DeleteCleanup>>) -> Result<()> {
    let _admission = if sessions.iter().any(|row| !row.archived) {
        Some(crate::cloud_retirement::admit().await?)
    } else {
        None
    };
    let path = get_sessions_dir().await?.join("index.json");
    publish_delete_cleanup(&path).await?;
    let encoded: Vec<SessionIndexItem> = sessions.iter().map(encode_effort).collect();
    let stamp = write_atomic_stamped(&path, serde_json::to_string(&encoded)?, cleanup).await?;
    // What was just written is what the next read would parse back.
    *INDEX_CACHE.lock().unwrap() = stamp.map(|stamp| (stamp, Arc::new(sessions)));
    Ok(())
}

/// Edits one entry under `INDEX_LOCK` and writes the index back. `None` for an
/// id the index doesn't hold, in which case nothing is written.
async fn update_item<R>(
    session_id: &str,
    f: impl FnOnce(&mut SessionIndexItem) -> R,
) -> Result<Option<R>> {
    edit_item(session_id, |item| (f(item), true)).await
}

/// [`update_item`] whose edit also answers whether to write at all, for an
/// edit that often changes nothing.
async fn edit_item<R>(
    session_id: &str,
    f: impl FnOnce(&mut SessionIndexItem) -> (R, bool),
) -> Result<Option<R>> {
    let _guard = INDEX_LOCK.lock().await;

    let mut sessions = read_index().await?;
    let Some(item) = sessions.iter_mut().find(|i| i.session_id == session_id) else {
        return Ok(None);
    };

    let (out, changed) = f(item);
    if changed {
        write_session_index(sessions).await?;
    }

    Ok(Some(out))
}

/// Looks up one session's index entry by id.
pub async fn get_session_index_item(session_id: &str) -> Result<Option<SessionIndexItem>> {
    let items = cached_index().await?;

    Ok(items.iter().find(|i| i.session_id == session_id).cloned())
}

/// `None` means the id isn't in the index. An indexed session with no log yet
/// is normal — it was written before its process spawned — and yields empty
/// `events` rather than `None`.
///
/// `bot` asks for the page as a bot's chat draws it, which is all of what its
/// client holds: see [`crate::thin::chat`]. Not `lite`, since nothing follows.
///
/// `lite` asks for a first frame, small enough to cross a slow link in one
/// flight; see [`crate::thin`]. It may hold fewer turns than asked for, and
/// `older_before` is where those begin, so it pages like any other read.
///
/// `turns` asks for the newest that many turns alone, read off the end of the
/// log, with `older_before` saying where the rest begins. Opening a long
/// session is otherwise the whole log parsed twice — here and by the
/// webview's `JSON.parse`, the dearer half at ~400ms for a 21MB log — for a
/// transcript that draws its newest eight turns first anyway.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn get_session_by_id(
    session_id: &str,
    turns: Option<u32>,
    lite: Option<bool>,
    bot: Option<bool>,
) -> Result<Option<SessionSnapshot>, Fail> {
    let Some(index_item) = get_session_index_item(session_id).await? else {
        return Ok(None);
    };

    let page = match turns {
        Some(turns) => read_session_page(session_id, None, turns).await?,
        None => SessionPage {
            events: list_session_events(session_id).await?,
            older_before: None,
        },
    };

    let (events, older_before, lite) = match (bot, lite) {
        (Some(true), _) => (crate::thin::chat(page.events), page.older_before, false),
        (_, Some(true)) => {
            let thin = crate::thin::thin(page.events);
            // The frame is the page of the turns it kept, so what is above it
            // is read like any page's. Read again rather than reckoned: the
            // offset is the log's and the events here are parsed. A turn
            // landing between the two reads moves this later, which overlaps
            // the page above and never leaves a gap.
            let older_before = match thin.turns {
                Some(turns) => read_session_page(session_id, None, turns).await?.older_before,
                None => page.older_before,
            };
            (thin.events, older_before, thin.lost)
        }
        _ => (page.events, page.older_before, false),
    };

    Ok(Some(SessionSnapshot {
        index_item,
        events,
        older_before,
        lite,
    }))
}

/// The `turns` turns written before byte `before`, for paging a transcript
/// opened with `get_session_by_id`'s `turns` back to its first prompt.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn get_session_page(
    session_id: &str,
    before: u64,
    turns: u32,
    bot: Option<bool>,
    lite: Option<bool>,
) -> Result<SessionPage, Fail> {
    let mut page = read_session_page(session_id, Some(before), turns).await?;
    if bot == Some(true) {
        page.events = crate::thin::chat(page.events);
    } else if lite == Some(true) {
        page.events = crate::thin::cut(page.events).0;
    }
    Ok(page)
}

/// Every event of the tool calls `call_ids` names, whole: what a row out of a
/// first frame asks for when its body is wanted, so one call's output is read
/// and not the transcript's. The log is scanned for the ids as bytes and only
/// the lines naming one are parsed.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn get_session_calls(session_id: &str, call_ids: Vec<String>) -> Result<Vec<AgentEvent>, Fail> {
    let buf = match fs::read(get_session_path(session_id).await?).await {
        Ok(buf) => buf,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(anyhow::Error::from(e).context("could not open session file").into()),
    };
    let needles: Vec<String> = call_ids
        .iter()
        .filter_map(|id| serde_json::to_string(id).ok())
        .map(|id| format!("\"callId\":{id}"))
        .collect();
    Ok(buf
        .split(|&b| b == b'\n')
        .filter(|line| needles.iter().any(|needle| memchr::memmem::find(line, needle.as_bytes()).is_some()))
        .filter_map(parse_line::<AgentEvent>)
        .collect())
}

/// The last thing a session's main thread said, and how many replies it has
/// made since the reader last wrote — read off the end of its log alone.
///
/// The count stands in for "unread": nothing records what the reader has seen,
/// but their own last message is a point they had read up to. A relayed report
/// or a kickoff is not theirs, so neither resets it.
pub async fn last_reply(session_id: &str) -> Result<(Option<String>, u32)> {
    let page = read_session_page(session_id, None, 20).await?;
    let tail = tail_of(&page.events);
    Ok((tail.reply, tail.since))
}

/// A bot chat's inbox row, read off the end of its log: the line it shows,
/// one plain line, and the replies since the reader last wrote.
pub async fn inbox_line(session_id: &str) -> Result<(Option<String>, u32)> {
    let page = read_session_page(session_id, None, 20).await?;
    let tail = tail_of(&page.events);
    Ok((tail.line, tail.since))
}

/// How much of the reader's message a reaction's line quotes: cut any later
/// and the row's own truncation takes the closing quote mark.
const INBOX_QUOTE: usize = 40;

/// How long an inbox line runs: well past what a row draws, short enough
/// that a long reply is not sent whole on every read.
const INBOX_LINE: usize = 200;

/// What the end of a chat's log says, read in one walk so the inbox row's
/// unread count and a task's report can never count replies differently.
#[derive(Debug, Default, PartialEq)]
struct Tail {
    /// The main thread's newest reply, read on past the reader's last
    /// message, or a turn still running would have none.
    reply: Option<String>,
    /// The inbox row's line: the newest of the reader's own message
    /// (`You: …`), the bot's reaction to it, or its reply.
    line: Option<String>,
    /// Replies since the reader last wrote.
    since: u32,
}

/// Hidden notes — a review's turn, a kickoff, a task's report — are no one's
/// line; the reader's reaction to the bot is a badge, read past like the
/// hidden note telling the bot of it. A message showing nothing is read past.
///
/// The bot's reaction is the line only where it said nothing after the
/// reader's message: a reply, then 👀 turning into ✅ on that message, still
/// shows the reply, the newest thing it said.
fn tail_of(events: &[AgentEvent]) -> Tail {
    let review = crate::bots::learn::in_review(events);
    let mut tail = Tail::default();
    let mut counting = true;
    // Held until the reader's message is reached, so a reply in between wins.
    let mut reaction = None;
    let mut signed: Vec<&str> = Vec::new();
    for (event, review) in events.iter().zip(review).rev() {
        if event.subagent.is_some() || review {
            continue;
        }
        match &event.payload {
            AgentEventPayload::AssistantText { text, .. } if crate::events::has_text(text) => {
                tail.since += u32::from(counting);
                tail.reply.get_or_insert_with(|| text.clone());
                tail.line.get_or_insert_with(|| cut(&plain(text), INBOX_LINE));
            }
            AgentEventPayload::Reaction { message_id, emoji, by_user: false }
                if tail.line.is_none() && reaction.is_none() =>
            {
                let reacted = events.iter().find(|e| &e.id == message_id).map(|e| match &e.payload {
                    AgentEventPayload::UserMessage { text, images, .. } => said(text, images.len(), INBOX_QUOTE),
                    _ => None,
                });
                reaction = match reacted {
                    Some(Some(Said::Text(quote))) => Some(format!("Reacted {emoji} to \"{quote}\"")),
                    Some(Some(Said::Images(1))) => Some(format!("Reacted {emoji} to an image")),
                    Some(Some(Said::Images(n))) => Some(format!("Reacted {emoji} to {n} images")),
                    Some(None) => None,
                    // Its message is older than the page read.
                    None => Some(format!("Reacted {emoji} to your message")),
                };
            }
            AgentEventPayload::AgentSignInAnswered { request_id, .. } => signed.push(request_id),
            // A Cloud task's sign-in card open in the chat is what the bot waits on (#257).
            AgentEventPayload::AgentSignInRequested { request_id, harness, .. }
                if tail.line.is_none() && reaction.is_none() && !signed.contains(&request_id.as_str()) =>
            {
                tail.line = Some(format!("Sign in to {}", crate::cloud_agents::sign_in_name(*harness)));
            }
            AgentEventPayload::UserMessage { from: None, kickoff: false, text, images, .. } => {
                counting = false;
                if tail.line.is_none() {
                    tail.line = reaction.take().or_else(|| {
                        said(text, images.len(), INBOX_LINE).map(|said| match said {
                            Said::Text(text) => format!("You: {text}"),
                            Said::Images(1) => "You: Image".into(),
                            Said::Images(n) => format!("You: {n} images"),
                        })
                    });
                }
            }
            _ => {}
        }
        if !counting && tail.reply.is_some() && tail.line.is_some() {
            break;
        }
    }
    // The page ran out before the reader's message: nothing came after it here.
    tail.line = tail.line.or(reaction);
    tail
}

enum Said {
    Text(String),
    Images(usize),
}

/// A message of the reader's on one line, cut to `cap` characters, in their
/// own words: a `*` they typed is theirs, not markdown. Its images where it
/// holds no words; `None` where it shows nothing at all.
fn said(text: &str, images: usize, cap: usize) -> Option<Said> {
    if crate::events::has_text(text) {
        Some(Said::Text(cut(&text.split_whitespace().collect::<Vec<_>>().join(" "), cap)))
    } else {
        (images > 0).then_some(Said::Images(images))
    }
}

/// `line` cut to `cap` characters as a reader counts them, so an emoji
/// joined with ZWJ or a flag is never split, at the last word break where
/// the cut lands inside a word.
fn cut(line: &str, cap: usize) -> String {
    use unicode_segmentation::UnicodeSegmentation;
    let Some((at, next)) = line.grapheme_indices(true).nth(cap) else {
        return line.to_string();
    };
    let head = &line[..at];
    let head = match next.chars().all(char::is_whitespace) {
        true => head,
        false => head.rsplit_once(' ').map_or(head, |(words, _)| words),
    };
    format!("{}…", head.trim_end())
}

/// A reply as one plain line with its markdown marks out, by the rule the
/// clients' `previewLine` follows for a server too old to send this.
fn plain(text: &str) -> String {
    let mut unfenced = String::with_capacity(text.len());
    let mut rest = text;
    // Fences go in pairs; an unclosed one only loses its backticks below.
    while let Some(open) = rest.find("```") {
        let Some(close) = rest[open + 3..].find("```") else { break };
        unfenced.push_str(&rest[..open]);
        unfenced.push(' ');
        rest = &rest[open + 3 + close + 3..];
    }
    unfenced.push_str(rest);
    let unmarked: String = unfenced
        .lines()
        .map(line_marks_out)
        .collect::<Vec<_>>()
        .join("\n")
        .chars()
        // Underscores stay: `parse_args` is a name, and agents bold with `*`.
        .filter(|&c| c != '*' && c != '`')
        .collect();
    unlinked(&unmarked).split_whitespace().collect::<Vec<_>>().join(" ")
}

/// A line without its heading and quote marks — by their place at the line's
/// start alone, since `#908` mid-line is a PR.
fn line_marks_out(line: &str) -> &str {
    let mut rest = line.trim_start();
    loop {
        let hashes = rest.len() - rest.trim_start_matches('#').len();
        if (1..=6).contains(&hashes) && rest[hashes..].starts_with(char::is_whitespace) {
            rest = rest[hashes..].trim_start();
        } else if let Some(quoted) = rest.strip_prefix('>') {
            rest = quoted.strip_prefix(char::is_whitespace).unwrap_or(quoted);
        } else {
            return rest;
        }
    }
}

/// Every `[words](target)` as its words.
fn unlinked(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(open) = rest.find('[') {
        let after = &rest[open + 1..];
        let link = after.find(']').and_then(|close| {
            let target = after[close + 1..].strip_prefix('(')?;
            let end = target.find(')')?;
            Some((close, after.len() - target.len() + end + 1))
        });
        match link {
            Some((close, end)) => {
                out.push_str(&rest[..open]);
                out.push_str(&after[..close]);
                rest = &after[end..];
            }
            None => {
                out.push_str(&rest[..=open]);
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// What `find` picks out of a session's log, read back from the end a few
/// turns at a time, so a long log is parsed only as far back as the answer.
pub async fn find_newest<T>(session_id: &str, find: impl FnMut(&[AgentEvent]) -> Option<T>) -> Result<Option<T>> {
    find_newest_before(session_id, None, find).await
}

/// Scans from a captured end of the log so later appends cannot change the answer.
pub async fn find_newest_before<T>(
    session_id: &str,
    mut end: Option<u64>,
    mut find: impl FnMut(&[AgentEvent]) -> Option<T>,
) -> Result<Option<T>> {
    loop {
        let page = read_session_page(session_id, end, 8).await?;
        if let Some(found) = find(&page.events) {
            return Ok(Some(found));
        }
        match page.older_before {
            Some(before) if end != Some(before) => end = Some(before),
            _ => return Ok(None),
        }
    }
}

/// A session's log opened for reading, with its length; `None` where it has none.
pub async fn open_log(session_id: &str) -> Result<Option<(fs::File, u64)>> {
    match fs::File::open(get_session_path(session_id).await?).await {
        Ok(file) => {
            let len = file.metadata().await?.len();
            Ok(Some((file, len)))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e).context("could not open session file"),
    }
}

/// Hands `visit` a log `chunk` bytes of whole lines at a time, newest first,
/// with the byte offset each starts at, until it answers or reading back
/// reaches `limit` bytes from the end, `len`. Starts at byte `before` where
/// given. Nothing is parsed here, so a caller searching each chunk for a
/// needle walks a long log at the speed of that search.
pub async fn scan_back<T>(
    file: &mut (impl tokio::io::AsyncRead + tokio::io::AsyncSeek + Unpin),
    len: u64,
    before: Option<u64>,
    limit: u64,
    chunk: u64,
    mut visit: impl FnMut(&[u8], u64) -> Option<T>,
) -> Result<Option<T>> {
    use std::io::SeekFrom;
    use tokio::io::{AsyncReadExt, AsyncSeekExt};

    let floor = len.saturating_sub(limit);
    let mut start = before.map_or(len, |b| b.min(len));
    // The older end of the last chunk read, up to its first newline: a line
    // the next chunk finishes.
    let mut carry = Vec::new();
    while start > floor {
        let from = start.saturating_sub(chunk).max(floor);
        let mut buf = vec![0; (start - from) as usize];
        file.seek(SeekFrom::Start(from)).await?;
        file.read_exact(&mut buf).await?;
        buf.extend_from_slice(&carry);
        start = from;
        let (carry_end, first) = match memchr::memchr(b'\n', &buf) {
            _ if from == 0 => (0, 0),
            Some(i) => (i, i + 1),
            None => (buf.len(), buf.len()),
        };
        if let Some(found) = visit(&buf[first..], from + first as u64) {
            return Ok(Some(found));
        }
        buf.truncate(carry_end);
        carry = buf;
    }
    Ok(None)
}

/// Hands `visit` a log's lines from byte `from` on, oldest first, `chunk`
/// bytes read at a time, until it answers `false` or the log ends.
pub async fn scan_forward(
    file: &mut (impl tokio::io::AsyncRead + tokio::io::AsyncSeek + Unpin),
    from: u64,
    chunk: usize,
    mut visit: impl FnMut(&[u8]) -> bool,
) -> Result<()> {
    use std::io::SeekFrom;
    use tokio::io::{AsyncReadExt, AsyncSeekExt};

    file.seek(SeekFrom::Start(from)).await?;
    let mut buf = Vec::new();
    let mut read_into = vec![0; chunk];
    loop {
        let read = file.read(&mut read_into).await?;
        buf.extend_from_slice(&read_into[..read]);
        // At the end, a last line with no newline yet is whole as far as it goes.
        let end = if read == 0 { buf.len() } else { memchr::memrchr(b'\n', &buf).map_or(0, |i| i + 1) };
        for line in buf[..end].split(|&b| b == b'\n').filter(|l| !l.is_empty()) {
            if !visit(line) {
                return Ok(());
            }
        }
        if read == 0 {
            return Ok(());
        }
        buf.drain(..end);
    }
}

/// Visit candidate events for a quoted payload type until the visitor returns false.
pub async fn visit_log_events(session_id: &str, kind: &[u8], visit: impl FnMut(AgentEvent) -> bool) -> Result<()> {
    let Some((mut file, _)) = open_log(session_id).await? else { return Ok(()) };
    visit_events(&mut file, 256 * 1024, kind, visit).await
}

async fn visit_events(
    file: &mut (impl tokio::io::AsyncRead + tokio::io::AsyncSeek + Unpin),
    chunk: usize,
    kind: &[u8],
    mut visit: impl FnMut(AgentEvent) -> bool,
) -> Result<()> {
    let kind = memchr::memmem::Finder::new(kind);
    let escape = memchr::memmem::Finder::new(br"\u");
    scan_forward(file, 0, chunk, |line| {
        // A JSON Unicode escape can hide a byte of the type name.
        if kind.find(line).is_none() && escape.find(line).is_none() {
            return true;
        }
        parse_line(line).is_none_or(&mut visit)
    })
    .await
}

/// One subagent a session ran, read off its log rather than off a transcript,
/// so a bot's Tasks tab can list runs older than the chat has loaded.
#[derive(Debug, Serialize, Deserialize, Clone, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct SubagentSummary {
    /// The spawning call's id, as on `SubagentRun`.
    pub id: String,
    pub session_id: String,
    pub task_id: Option<String>,
    pub label: Option<String>,
    pub description: Option<String>,
    pub started_at: String,
    /// `None` for a run the log never closed: still going, or its child died.
    pub ended_at: Option<String>,
}

/// Where the next page of [`list_subagents`] starts reading back from.
#[derive(Debug, Serialize, Deserialize, Clone, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct SubagentCursor {
    /// Index into the session list the first page was asked with.
    pub session: u32,
    /// Byte offset to read back from; the file's end where `None`.
    pub before: Option<u64>,
    /// Completions already read whose starts lie further back, by run id. A
    /// run's two lines can straddle a page, and dropping these would read the
    /// run back as never finished.
    pub ends: Vec<(String, String)>,
}

/// A page of [`SubagentSummary`], newest first, and where the next one starts.
#[derive(Debug, Serialize, Deserialize, Clone, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct SubagentList {
    pub runs: Vec<SubagentSummary>,
    pub next: Option<SubagentCursor>,
}

/// The subagents `session_id` and then each of `also` ran, newest first, read
/// backwards from `cursor` until `limit` finished ones are in hand and every
/// task in `live` has been met: a running run older than both the loaded chat
/// and the newest finished ones would otherwise show nowhere. Background
/// shells are left out: a finished one is done with, and a running one is in
/// the loaded tail.
///
/// A page costs what it shows rather than a scan of the log: chunks are read
/// from the end, and only lifecycle lines, found by a substring check, are
/// parsed.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn list_subagents(
    session_id: String,
    also: Vec<String>,
    cursor: Option<SubagentCursor>,
    limit: u32,
    live: Option<Vec<String>>,
) -> Result<SubagentList, Fail> {
    let mut live: HashSet<String> = live.unwrap_or_default().into_iter().collect();
    let ids: Vec<&String> = std::iter::once(&session_id).chain(&also).collect();
    let mut cur = cursor.unwrap_or(SubagentCursor { session: 0, before: None, ends: Vec::new() });
    let mut runs = Vec::new();
    let want = limit.max(1) as usize;
    while let Some(id) = ids.get(cur.session as usize) {
        let path = get_session_path(id).await?;
        let mut ends = cur.ends.drain(..).collect();
        let stop = match fs::File::open(&path).await {
            Ok(mut file) => {
                let len = file.metadata().await.map_err(anyhow::Error::from)?.len();
                let end = cur.before.map_or(len, |b| b.min(len));
                subagents_back(id, &mut file, end, 256 * 1024, &mut ends, &mut live, want, &mut runs).await?
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(anyhow::Error::from(e).context("could not open session file").into()),
        };
        match stop {
            Some(at) => {
                cur.before = Some(at);
                cur.ends = ends.into_iter().collect();
                return Ok(SubagentList { runs, next: Some(cur) });
            }
            None => {
                cur.session += 1;
                cur.before = None;
            }
        }
    }
    Ok(SubagentList { runs, next: None })
}

/// Reads one log back from byte `end`, newest line first, pushing each agent
/// run onto `out` as its start is met and crossing off each task of `live` it
/// meets. Once `out` holds `want` finished runs the page is full: reading goes
/// on only while `live` is not empty, keeping just the running runs it finds,
/// and the answer is still the offset where the page filled, with `ends` as it
/// stood there, so the next page reads what was passed over. `None` where the
/// top of the file came first.
async fn subagents_back(
    session_id: &str,
    file: &mut (impl tokio::io::AsyncRead + tokio::io::AsyncSeek + Unpin),
    end: u64,
    chunk: u64,
    ends: &mut HashMap<String, String>,
    live: &mut HashSet<String>,
    want: usize,
    out: &mut Vec<SubagentSummary>,
) -> Result<Option<u64>> {
    use std::io::SeekFrom;
    use tokio::io::{AsyncReadExt, AsyncSeekExt};

    let mut finished = out.iter().filter(|r| r.ended_at.is_some()).count();
    let mut start = end;
    // The older end of the last chunk read, up to its first newline: a line
    // the next chunk finishes.
    let mut carry = Vec::new();
    // Where the page filled, and the completions pending there.
    let mut full: Option<(u64, HashMap<String, String>)> = None;
    while start > 0 {
        let from = start.saturating_sub(chunk);
        let mut buf = vec![0; (start - from) as usize];
        file.seek(SeekFrom::Start(from)).await?;
        file.read_exact(&mut buf).await?;
        buf.extend_from_slice(&carry);
        start = from;
        // Whole lines begin after the chunk's first newline, or at 0 at the
        // top; what precedes it is finished by the next chunk.
        let (carry_end, first) = match buf.iter().position(|&b| b == b'\n') {
            _ if from == 0 => (0, 0),
            Some(i) => (i, i + 1),
            None => (buf.len(), buf.len()),
        };
        carry = buf[..carry_end].to_vec();
        let mut lines = Vec::new();
        let mut at = first;
        for line in buf[first..].split(|&b| b == b'\n') {
            lines.push((at, line));
            at += line.len() + 1;
        }
        for (line_start, line) in lines.into_iter().rev() {
            let at = from + line_start as u64;
            match &full {
                None => {
                    finished += usize::from(subagent_line(session_id, line, ends, live, out));
                    if finished >= want {
                        if live.is_empty() {
                            return Ok(Some(at));
                        }
                        full = Some((at, ends.clone()));
                    }
                }
                Some((filled, kept)) => {
                    let mut passed = Vec::new();
                    subagent_line(session_id, line, ends, live, &mut passed);
                    out.extend(passed.into_iter().filter(|r| r.ended_at.is_none()));
                    if live.is_empty() {
                        *ends = kept.clone();
                        return Ok(Some(*filled));
                    }
                }
            }
        }
    }
    Ok(full.map(|(filled, kept)| {
        *ends = kept;
        filled
    }))
}

/// Folds one log line into the walk. True where it completed a finished run.
fn subagent_line(
    session_id: &str,
    line: &[u8],
    ends: &mut HashMap<String, String>,
    live: &mut HashSet<String>,
    out: &mut Vec<SubagentSummary>,
) -> bool {
    let has = |needle: &[u8]| line.windows(needle.len()).any(|w| w == needle);
    let (started, completed) = (has(br#""subagent_started""#), has(br#""subagent_completed""#));
    if !started && !completed {
        return false;
    }
    let Ok(event) = serde_json::from_slice::<AgentEvent>(line) else { return false };
    let Some(sub) = event.subagent else { return false };
    // A task is known by its harness handle, or by the spawning call's id
    // where the harness names none (fx).
    live.remove(&sub.id);
    match event.payload {
        // Codex logs no start, only a main-thread spawn call, so its run is
        // known from the completion alone, which names the agent on the
        // envelope.
        AgentEventPayload::SubagentCompleted { agent_id, .. } if event.harness == Harness::Codex => {
            live.remove(&agent_id);
            out.push(SubagentSummary {
                id: sub.id,
                session_id: session_id.to_string(),
                task_id: (!agent_id.is_empty()).then_some(agent_id),
                label: sub.label,
                description: None,
                started_at: event.ts.clone(),
                ended_at: Some(event.ts),
            });
            true
        }
        AgentEventPayload::SubagentCompleted { .. } => {
            ends.insert(sub.id, event.ts);
            false
        }
        AgentEventPayload::SubagentStarted { agent_id, label, description, .. } => {
            live.remove(&agent_id);
            let ended_at = ends.remove(&sub.id);
            if label == "local_bash" || label == "bash" {
                return false;
            }
            let done = ended_at.is_some();
            out.push(SubagentSummary {
                id: sub.id,
                session_id: session_id.to_string(),
                task_id: (!agent_id.is_empty()).then_some(agent_id),
                label: sub.label.or(Some(label)),
                description,
                started_at: event.ts,
                ended_at,
            });
            done
        }
        _ => false,
    }
}

/// Events from one stretch of a session's log, and the byte offset the
/// stretch starts at — `None` once it reaches the top. An offset stays valid
/// for the life of the file, since the log is only ever appended to.
#[derive(Debug, Serialize, Deserialize, Clone, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct SessionPage {
    pub events: Vec<AgentEvent>,
    pub older_before: Option<u64>,
}

/// The main thread's pictures and recordings written before byte `before`,
/// newest first, about `limit` of them: for the attachment grid's Load more,
/// which starts where the loaded transcript does and pages back from there.
///
/// Reads backwards in chunks and stops once it has `limit`, so a page costs
/// what it shows rather than a scan of the log. Only lines that can carry
/// media are parsed and sent, found by a substring check, plus the calls that
/// print a recording's path, since the client reads a recording off its call.
/// A page always opens on a turn, so such a call and its result never land in
/// two different pages.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn list_attachments(session_id: &str, before: u64, limit: u32) -> Result<SessionPage, Fail> {
    let path = get_session_path(session_id).await?;
    let mut file = match fs::File::open(&path).await {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(SessionPage { events: Vec::new(), older_before: None })
        }
        Err(e) => return Err(anyhow::Error::from(e).context("could not open session file").into()),
    };
    let len = file.metadata().await.map_err(anyhow::Error::from)?.len();
    Ok(read_attachments(&mut file, before.min(len), limit, 256 * 1024).await?)
}

async fn read_attachments(
    file: &mut (impl tokio::io::AsyncRead + tokio::io::AsyncSeek + Unpin),
    end: u64,
    limit: u32,
    chunk: u64,
) -> Result<SessionPage> {
    let cut = |buf: &[u8], at_top: bool| {
        let mut found = 0;
        newest_line(buf, at_top, |_, line| {
            found += media_in(line);
            found >= limit.max(1) as usize && opens_turn(line)
        })
        .map(|(start, _)| start)
        .or(at_top.then_some(0))
    };
    let Some((buf, begins)) = read_back_bytes(file, end, chunk, cut).await? else {
        return Ok(SessionPage { events: Vec::new(), older_before: None });
    };
    let events = buf
        .split(|&b| b == b'\n')
        .filter(|line| carries_media(line) || prints_recording(line))
        .filter_map(parse_line::<AgentEvent>)
        .filter(|event| event.subagent.is_none())
        .collect();
    Ok(SessionPage { events, older_before: (begins > 0).then_some(begins) })
}

/// A line that may hold a picture or name a recording: the cheap test that
/// decides which lines are worth parsing.
fn carries_media(line: &[u8]) -> bool {
    let has = |needle: &[u8]| line.windows(needle.len()).any(|w| w == needle);
    has(br#""images":[{"#) || (has(b"/recordings/") && has(b".mp4"))
}

/// A call that may be `wain browser record stop` or `wain video add`, whose
/// result names the recording.
fn prints_recording(line: &[u8]) -> bool {
    let has = |needle: &[u8]| line.windows(needle.len()).any(|w| w == needle);
    has(br#""tool_call_started""#) && has(b"wain")
}

/// How many pictures and recordings a main-thread line holds, near enough to
/// size a page: a recording is counted wherever its path appears.
fn media_in(line: &[u8]) -> usize {
    if !carries_media(line) {
        return 0;
    }
    let Some(event) = parse_line::<AgentEvent>(line).filter(|e| e.subagent.is_none()) else {
        return 0;
    };
    let videos = |text: &str| if text.contains("/recordings/") { text.matches(".mp4").count() } else { 0 };
    match event.payload {
        AgentEventPayload::UserMessage { images, .. } => images.len(),
        AgentEventPayload::ToolCallCompleted { result, .. } => result.images.len() + videos(&result.text),
        AgentEventPayload::AssistantText { text, .. } => videos(&text),
        _ => 0,
    }
}

/// Reads the newest `turns` turns ending at byte `end` (the file's end where
/// `None`), backwards in doubling chunks, so only the lines returned are ever
/// parsed as events.
async fn read_session_page(session_id: &str, end: Option<u64>, turns: u32) -> Result<SessionPage> {
    let path = get_session_path(session_id).await?;
    let mut file = match fs::File::open(&path).await {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(SessionPage { events: Vec::new(), older_before: None })
        }
        Err(e) => return Err(e).context("could not open session file"),
    };
    let len = file.metadata().await?.len();

    read_page(session_id, &mut file, end.map_or(len, |end| end.min(len)), turns, 256 * 1024, PAGE_BYTES).await
}

/// The most log one transcript read sends, whatever its turn count asks
/// (#204). Eight turns of a design task were 22.9MB, sent to This Mac's app
/// as one frame past tungstenite's 16MiB cap, so the app dropped the socket
/// and asked again on every reconnect. Room to spare under that cap, since
/// an old client is held to it.
pub const PAGE_BYTES: usize = 4 << 20;

async fn read_page(
    session_id: &str,
    file: &mut (impl tokio::io::AsyncRead + tokio::io::AsyncSeek + Unpin),
    end: u64,
    turns: u32,
    chunk: u64,
    budget: usize,
) -> Result<SessionPage> {
    let cut = |buf: &[u8], at_top: bool| page_cut(buf, at_top, turns.max(1), budget);
    let (events, begins) = read_back(session_id, file, end, chunk, cut).await?.unwrap_or_default();

    Ok(SessionPage { events, older_before: (begins > 0).then_some(begins) })
}

/// Reads backwards from byte `end` in doubling chunks until `cut` names where
/// in what is in hand to start, and parses only from there. `None` where `cut`
/// finds nothing all the way to the top.
async fn read_back(
    session_id: &str,
    file: &mut (impl tokio::io::AsyncRead + tokio::io::AsyncSeek + Unpin),
    end: u64,
    chunk: u64,
    cut: impl Fn(&[u8], bool) -> Option<usize>,
) -> Result<Option<(Vec<AgentEvent>, u64)>> {
    Ok(read_back_bytes(file, end, chunk, cut)
        .await?
        .map(|(buf, begins)| (parse_log(session_id, &buf), begins)))
}

/// [`read_back`] without the parse: the bytes from the cut to `end`, and the
/// offset they begin at.
async fn read_back_bytes(
    file: &mut (impl tokio::io::AsyncRead + tokio::io::AsyncSeek + Unpin),
    end: u64,
    mut chunk: u64,
    cut: impl Fn(&[u8], bool) -> Option<usize>,
) -> Result<Option<(Vec<u8>, u64)>> {
    use std::io::SeekFrom;
    use tokio::io::{AsyncReadExt, AsyncSeekExt};

    let mut start = end;
    let mut buf = Vec::new();
    let cut = loop {
        let from = start.saturating_sub(chunk);
        let mut head = vec![0; (start - from) as usize];
        file.seek(SeekFrom::Start(from)).await?;
        file.read_exact(&mut head).await?;
        head.extend_from_slice(&buf);
        buf = head;
        start = from;
        chunk *= 2;
        if let Some(cut) = cut(&buf, start == 0) {
            break cut;
        }
        if start == 0 {
            return Ok(None);
        }
    };

    buf.drain(..cut);
    Ok(Some((buf, start + cut as u64)))
}

/// Every event in a stretch of log, skipping lines that hold none rather than
/// failing the read: one torn line must never make a whole chat unopenable.
fn parse_log(session_id: &str, buf: &[u8]) -> Vec<AgentEvent> {
    let mut skipped = 0;
    let events = buf
        .split(|&b| b == b'\n')
        .filter(|line| !line.trim_ascii().is_empty())
        .filter_map(|line| {
            let event = parse_line(line);
            skipped += usize::from(event.is_none());
            event
        })
        .collect();
    if skipped > 0 {
        eprintln!("[session log] {session_id}: skipped {skipped} unreadable line(s)");
    }
    events
}

/// One log line read as `T`, recovering the event a torn line carries.
///
/// A process killed mid-append leaves a fragment with no newline, and the next
/// append used to land on the same line (`…"subagent":null{"id":…`). Every
/// event opens with `{"id":"`, which can only be the log's own structure since
/// quotes inside strings are escaped, so the event is the first such suffix
/// that parses whole. A fragment alone parses as nothing.
fn parse_line<T: serde::de::DeserializeOwned>(line: &[u8]) -> Option<T> {
    const OPEN: &[u8] = br#"{"id":""#;
    serde_json::from_slice(line).ok().or_else(|| {
        (1..line.len())
            .filter(|&at| line[at..].starts_with(OPEN))
            .find_map(|at| serde_json::from_slice(&line[at..]).ok())
    })
}

/// The newest whole line in `buf` that `matches`, as its start and its end
/// past the newline, walking from the end. `matches` gets each line's start
/// beside it. The first line is only known whole where `at_top` says `buf`
/// starts the file.
fn newest_line(buf: &[u8], at_top: bool, mut matches: impl FnMut(usize, &[u8]) -> bool) -> Option<(usize, usize)> {
    let mut end = buf.len();
    while end > 0 {
        let body_end = if buf[end - 1] == b'\n' { end - 1 } else { end };
        let start = match buf[..body_end].iter().rposition(|&b| b == b'\n') {
            Some(newline) => newline + 1,
            None if at_top => 0,
            None => return None,
        };
        if matches(start, &buf[start..body_end]) {
            return Some((start, end));
        }
        end = start;
    }
    None
}

/// Where in `buf` a page ending at its end opens, walking lines from the end:
/// the `turns`-th newest turn, or as many whole turns as fit in `budget`
/// bytes. A turn larger than that alone is cut at a line, keeping its newest
/// lines that fit, one at least, and the page above holds the rest. `None`
/// until the answer is in hand.
fn page_cut(buf: &[u8], at_top: bool, turns: u32, budget: usize) -> Option<usize> {
    let (mut found, mut whole, mut fits) = (0, None, None);
    let stop = newest_line(buf, at_top, |start, line| {
        if fits.is_some() && buf.len() - start > budget {
            return true;
        }
        fits = Some(start);
        if opens_turn(line) {
            found += 1;
            whole = Some(start);
        }
        found == turns
    });
    match stop {
        Some((start, _)) if fits == Some(start) => Some(start),
        Some(_) => whole.or(fits),
        None => at_top.then_some(0),
    }
}

/// Just past the newest line whose event id is in `held`.
fn after_held(buf: &[u8], at_top: bool, held: &HashSet<String>) -> Option<usize> {
    #[derive(Deserialize)]
    struct Line {
        id: String,
    }
    newest_line(buf, at_top, |_, line| parse_line::<Line>(line).is_some_and(|line| held.contains(&line.id)))
    .map(|(_, end)| end)
}

/// Everything logged after the newest event in `held`, for a client that kept
/// a copy of the transcript and wants only what is new. `None` where no line
/// names one — nothing held was ever logged — and the client reads the tail
/// instead.
///
/// Keyed on event ids rather than a byte offset: a kept copy goes on taking
/// live events long after the read that gave it an offset, so an offset would
/// re-send all of those, where the ids the copy ends on say exactly where it
/// stops. Never `seq`, which a subagent restarts.
///
/// `None` too where more than [`PAGE_BYTES`] follow it, so the client pages
/// the tail back to its copy a bounded read at a time (#204).
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn get_session_since(session_id: &str, after: Vec<String>) -> Result<Option<Vec<AgentEvent>>, Fail> {
    Ok(read_since(session_id, after.into_iter().collect()).await?)
}

async fn read_since(session_id: &str, held: HashSet<String>) -> Result<Option<Vec<AgentEvent>>> {
    let path = get_session_path(session_id).await?;
    let mut file = match fs::File::open(&path).await {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e).context("could not open session file"),
    };
    let len = file.metadata().await?.len();
    since_in(session_id, &mut file, len, &held, 64 * 1024, PAGE_BYTES).await
}

async fn since_in(
    session_id: &str,
    file: &mut (impl tokio::io::AsyncRead + tokio::io::AsyncSeek + Unpin),
    end: u64,
    held: &HashSet<String>,
    chunk: u64,
    budget: usize,
) -> Result<Option<Vec<AgentEvent>>> {
    use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
    let over = AtomicBool::new(false);
    let found = read_back_bytes(file, end, chunk, |buf, at_top| {
        let at = after_held(buf, at_top, held);
        if at.map_or(buf.len(), |at| buf.len() - at) > budget {
            over.store(true, Relaxed);
            return Some(buf.len());
        }
        at
    })
    .await?;
    Ok(found.filter(|_| !over.load(Relaxed)).map(|(buf, _)| parse_log(session_id, &buf)))
}

/// A main-thread prompt that is not queued — the cut `buildTranscript` makes,
/// since a queued prompt folds into the turn it was typed into.
///
/// The substring test does the work and only a hit is parsed: a quote inside a
/// JSON string is always escaped, so it can only match the log's own structure.
fn opens_turn(line: &[u8]) -> bool {
    #[derive(Deserialize)]
    struct Line {
        subagent: Option<serde::de::IgnoredAny>,
        payload: Payload,
    }
    #[derive(Deserialize)]
    struct Payload {
        #[serde(rename = "type")]
        kind: String,
        #[serde(default)]
        queued: bool,
    }

    const NEEDLE: &[u8] = br#""type":"user_message""#;
    line.windows(NEEDLE.len()).any(|w| w == NEEDLE)
        && parse_line::<Line>(line).is_some_and(|line| {
            line.subagent.is_none() && line.payload.kind == "user_message" && !line.payload.queued
        })
}

/// Replays a session's `.jsonl` log into its full event list. Missing file
/// reads as no events, not an error.
pub async fn list_session_events(session_id: &str) -> Result<Vec<AgentEvent>> {
    let path = get_session_path(session_id).await?;

    let buffer = match fs::read(&path).await {
        Ok(buf) => buf,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e).context("could not open session file"),
    };

    Ok(parse_log(session_id, &buffer))
}

/// Copies a session's log onto a new id, repointing every archived image at the
/// fork's own attachment directory. Returns what the fork will replay.
///
/// The rewrite is what makes the copy stand alone. `ImageRef.path` names a file
/// under `~/.wain/attachments/<session-id>/`, so a log copied verbatim would
/// draw its pictures out of the parent's directory — and deleting the parent
/// takes that directory with it, blanking images in a session that outlived it.
///
/// Missing images are the ordinary case (a session that attached none), and the
/// directory copy is best-effort for the same reason the archive write is: a
/// picture that fails to copy costs one image, not the fork.
/// `from_cwd` is where the parent runs, so a copied `@mention` keeps naming the
/// tree it was written in.
pub async fn copy_session_log(from: &str, to: &str, from_cwd: &str) -> Result<Vec<AgentEvent>> {
    let mut events = list_session_events(from).await?;

    // A session indexed before its process spawned has no log at all, and
    // nothing is written here rather than an empty one — the caller reads the
    // empty answer as "there is nothing to copy", and leaving no file behind is
    // what keeps a refused fork from stranding one under an unused id.
    if events.is_empty() {
        return Ok(events);
    }

    let attachments = get_home_app_dir().await?.join("attachments");
    let from_dir = attachments.join(from);
    let to_dir = attachments.join(to);
    copy_dir(&from_dir, &to_dir).await?;

    repoint_events(&mut events, to, &from_dir, &to_dir, from_cwd);

    let body: String = events
        .iter()
        .map(|e| serde_json::to_string(e).map(|s| format!("{s}\n")))
        .collect::<Result<Vec<_>, _>>()?
        .concat();

    // Written whole rather than appended to, so a fork onto an id that somehow
    // already has a log replaces it instead of interleaving two conversations.
    fs::write(get_session_path(to).await?, body).await?;

    Ok(events)
}

/// Rewrites a copied log to belong to `to`. Split out from the copy so it can be
/// tested without a `~/.wain` to write into.
fn repoint_events(
    events: &mut [AgentEvent],
    to: &str,
    from_dir: &Path,
    to_dir: &Path,
    from_cwd: &str,
) {
    for event in events {
        // An `@mention` is relative to the tree it was typed in. A fork into a
        // new worktree is a different tree holding its own copy of the same
        // files, so an unrecorded mention would open the fork's copy rather
        // than the one the message named. `get_or_insert` and not a plain set:
        // on a fork of a fork the first ancestor to record one is the tree the
        // message was actually written in.
        if let AgentEventPayload::UserMessage { cwd, .. } = &mut event.payload {
            cwd.get_or_insert_with(|| from_cwd.to_string());
        }

        // The envelope names the session that produced the event, and the
        // frontend routes live events by it. Left alone, the fork's log would
        // open claiming to be its parent's and then grow new events under its own
        // id — one log describing two sessions. `id` is deliberately not
        // re-minted: these are the same events, and nothing joins across sessions
        // on it.
        event.session_id = to.to_string();

        for image in event.payload.images_mut() {
            let Some(path) = &image.path else { continue };
            let Ok(rest) = Path::new(path).strip_prefix(from_dir) else {
                continue;
            };
            image.path = Some(to_dir.join(rest).to_string_lossy().into_owned());
        }
    }
}

/// Best-effort recursive copy. A missing source is the ordinary case — most
/// sessions attach no images — so it is not an error.
async fn copy_dir(from: &Path, to: &Path) -> Result<()> {
    let mut entries = match fs::read_dir(from).await {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e).context("failed to read attachments"),
    };

    fs::create_dir_all(to).await?;

    while let Some(entry) = entries.next_entry().await? {
        let target = to.join(entry.file_name());
        if entry.file_type().await?.is_dir() {
            Box::pin(copy_dir(&entry.path(), &target)).await?;
        } else {
            fs::copy(entry.path(), target).await?;
        }
    }

    Ok(())
}

/// Retires a fork's pending-fork instruction once the CLI has carried it out.
/// Returns whether the entry was found; an unknown id means the session was
/// deleted between the spawn and this write, which is nothing to report.
pub async fn clear_fork_from(session_id: &str) -> Result<bool> {
    Ok(update_item(session_id, |item| item.fork_from = None).await?.is_some())
}

/// Records (or clears) the stance a fallback replaced, for the spawn path
/// in `session.rs` to restore once the host honors delivered config again.
pub async fn set_fallback_from(
    session_id: &str,
    requested: Option<ApprovalPolicy>,
) -> Result<bool> {
    Ok(update_item(session_id, |item| item.fallback_from = requested).await?.is_some())
}

/// Appends one event as a line to the session's `.jsonl` log.
///
/// One blocking hop that opens `O_APPEND`, writes and closes. Four tokio fs
/// calls plus a `create_dir_all` were ~10 thread handoffs per event. No handle
/// is kept between events: delete, fork repointing and worktree relocation all
/// rely on each append opening the file afresh.
pub async fn append_session_event(session_id: &str, mut event: AgentEvent) -> Result<()> {
    crate::secrets::mask(&mut event);
    let dir = get_home_app_dir().await?.join("sessions");
    let path = dir.join(format!("{session_id}.jsonl"));
    let mut line = serde_json::to_vec(&event)?;
    line.push(b'\n');

    tokio::task::spawn_blocking(move || append_line(&dir, &path, &line)).await?
}

/// `line` onto `path`, creating `dir` only when the open finds it missing, as
/// `get_sessions_dir` would have before every append.
fn append_line(dir: &Path, path: &Path, line: &[u8]) -> Result<()> {
    use std::io::{Read, Seek, SeekFrom, Write};
    let open = || std::fs::OpenOptions::new().read(true).create(true).append(true).open(path);
    let mut file = match open() {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir_all(dir)
                .with_context(|| format!("could not create {}", dir.display()))?;
            open()
        }
        opened => opened,
    }
    .context("failed to open session file")?;
    // A process killed mid-append leaves a line with no newline; writing on
    // after it glues this event onto the fragment.
    let mut last = [b'\n'];
    if file.seek(SeekFrom::End(-1)).is_ok() {
        file.read_exact(&mut last).context("failed to read session file")?;
    }
    if last[0] != b'\n' {
        file.write_all(b"\n").context("failed to write session file")?;
    }
    file.write_all(line).context("failed to write session file")
}

/// One unreadable line, kept for investigation.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseFailure {
    pub ts: String,
    pub session_id: String,
    /// Which stage gave up: `parse` (no variant matched the wire), `map` (the
    /// mapper errored), or `unknown_subtype` (parsed only by a catch-all).
    pub stage: String,
    pub detail: String,
    /// The raw line, whole. Truncating it would cost exactly the context these
    /// records exist to provide.
    pub raw: String,
}

static FAILURES_LOCK: Mutex<()> = Mutex::const_new(());

/// Records a line the harness layer could not turn into an event.
///
/// One file for the whole app, not one per session: these describe how well
/// this build covers the wire format, which is a property of the build rather
/// than of any conversation — and hunting a coverage gap across N session logs
/// is the thing that makes it never get done. Deliberately kept out of the
/// session `.jsonl`, whose contract is the normalized event model.
///
/// Unlike a session log this file has many concurrent writers, so it takes a
/// lock: a raw line can exceed the size the OS appends atomically, and two
/// sessions failing at once would interleave into unparseable records.
pub async fn record_parse_failure(
    session_id: &str,
    stage: &str,
    detail: &str,
    raw: &str,
) -> Result<()> {
    let failure = ParseFailure {
        ts: now_rfc3339(),
        session_id: session_id.to_string(),
        stage: stage.to_string(),
        detail: detail.to_string(),
        raw: raw.to_string(),
    };

    let path = get_home_app_dir().await?.join("parse_failures.jsonl");
    let line = serde_json::to_string(&failure)?;
    // The raw line is the CLI's own words, so a value a command printed is in it.
    let line = format!("{}\n", crate::secrets::mask_text(&line).unwrap_or(line));

    let _guard = FAILURES_LOCK.lock().await;

    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .await
        .context("failed to open parse failure log")?;

    file.write_all(line.as_bytes()).await?;
    // Waited for, or the lock above is released before the write it guards.
    file.flush().await?;

    Ok(())
}

/// Reads the log's highest `seq` to continue its counter on resume.
pub async fn next_seq_by_session_id(session_id: &str) -> Result<u64> {
    let path = get_session_path(session_id).await?;

    let seq = tokio::task::spawn_blocking(move || match std::fs::File::open(&path) {
        Ok(file) => max_seq_of(file),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    })
    .await?
    .context("could not read session file")?;

    Ok(seq.map_or(0, |seq| seq + 1))
}

/// [`max_seq`] over a log read a megabyte at a time rather than whole: a 40MB
/// log was a 40MB buffer faulted in, a third of the resume. Cut at newlines,
/// so the lines and the UTF-8 check are the ones a whole read would see.
fn max_seq_of(mut file: impl std::io::Read) -> std::io::Result<Option<u64>> {
    let mut buf = vec![0; 1 << 20];
    let (mut held, mut max) = (0, None);
    loop {
        if held == buf.len() {
            buf.resize(buf.len() * 2, 0);
        }
        let read = match file.read(&mut buf[held..]) {
            Ok(read) => read,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        let end = held + read;
        let whole = match buf[..end].iter().rposition(|&b| b == b'\n') {
            _ if read == 0 => end,
            Some(newline) => newline + 1,
            None => {
                held = end;
                continue;
            }
        };
        // Lossy, since a write cut mid-character must not block a resume.
        max = max.max(max_seq(&String::from_utf8_lossy(&buf[..whole])));
        if read == 0 {
            return Ok(max);
        }
        buf.copy_within(whole..end, 0);
        held = end - whole;
    }
}

/// The highest `seq`, never the last line's: a Claude Code subagent's events
/// carry their *own* sequence restarting at 0 and are persisted into this same
/// log, so a log settling on one restarted the whole session at 0 and every
/// later event sorted above the entire history.
///
/// Every line counts, subagent or not. Codex numbers all of its through the
/// main counter, so filtering those out would hand a live `seq` out twice —
/// where over-counting only ever leaves a gap, and nothing reads `seq` but
/// comparison. The max also heals a log already written the broken way. A line
/// that will not parse is skipped, since refusing to resume over one is worse
/// than the gap.
fn max_seq(buf: &str) -> Option<u64> {
    #[derive(Deserialize)]
    struct SeqLine {
        seq: u64,
    }

    buf.lines()
        .filter_map(|line| parse_line::<SeqLine>(line.as_bytes()))
        .map(|line| line.seq)
        .max()
}

/// Path to a session's `.jsonl` log under the sessions dir.
pub async fn get_session_path(session_id: &str) -> Result<PathBuf> {
    let path = get_sessions_dir()
        .await?
        .join(format!("{session_id}.jsonl"));

    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn finished_history_uses_the_latest_main_turn() {
        let path = std::env::temp_dir().join(format!("wain-finished-{}.jsonl", Uuid::now_v7()));
        let line = |payload: Value, subagent: Option<Value>| {
            serde_json::json!({
                "id": "event", "sessionId": "session", "harness": "claude_code",
                "seq": 0, "ts": "2026-12-08T00:00:00Z", "payload": payload, "subagent": subagent,
            }).to_string()
        };
        let result = |status| serde_json::json!({"type": "turn_completed", "status": status});
        let success = line(result("success"), None);
        let failure = line(result("error"), None);
        let interrupted = line(serde_json::json!({
            "type": "turn_completed", "status": "success", "stopReason": "interrupted",
        }), None);
        let child = line(result("success"), Some(serde_json::json!({"id": "child"})));
        let prompt = line(serde_json::json!({"type": "user_message", "text": "Next"}), None);
        let queued = line(serde_json::json!({"type": "user_message", "text": "Later", "queued": true}), None);
        let offered = line(serde_json::json!({"type": "queued_turn_handoff"}), None);
        let sent = offered.replace("\"id\":\"event\"", "\"id\":\"different-handoff\"");
        let canceled = line(serde_json::json!({"type": "queued_turn_handoff_failed", "handoffId": "event"}), None);
        assert_eq!(last_turn_boundary(&path).await.unwrap(), None);
        for (lines, expected) in [
            (vec![&success, &queued], Some(TurnBoundary::Closed(true))),
            (vec![&success, &queued, &offered, &canceled], Some(TurnBoundary::Closed(true))),
            (vec![&failure, &queued, &offered, &canceled], Some(TurnBoundary::Closed(false))),
            (vec![&success, &offered, &canceled, &queued, &sent], Some(TurnBoundary::Open)),
            (vec![&success, &failure, &child], Some(TurnBoundary::Closed(false))),
            (vec![&success, &interrupted], Some(TurnBoundary::Closed(false))),
            (vec![&success, &prompt, &child], Some(TurnBoundary::Open)),
            (vec![&child], None),
            (vec![&failure, &success], Some(TurnBoundary::Closed(true))),
        ] {
            fs::write(&path, lines.into_iter().map(String::as_str).collect::<Vec<_>>().join("\n")).await.unwrap();
            assert_eq!(last_turn_boundary(&path).await.unwrap(), expected);
        }
        fs::remove_file(path).await.unwrap();
    }

    /// Newest first, a page ending on its `want`-th finished run, a run whose
    /// completion and start straddle a page still closed, a shell left out,
    /// and a Codex run known by its completion alone, across tiny chunks.
    #[tokio::test]
    async fn subagents_back_pages_newest_first() {
        let line = |harness: &str, sub: &str, payload: &str, ts: &str| {
            format!(r#"{{"id":"e","sessionId":"s","harness":"{harness}","seq":0,"ts":"{ts}","turnId":null,"subagent":{{"id":"{sub}","label":"{sub}"}},"payload":{payload}}}"#)
        };
        let start = |sub: &str, label: &str, ts: &str| {
            line("claude_code", sub, &format!(r#"{{"type":"subagent_started","agentId":"x{sub}","label":"{label}","description":"do {sub}","prompt":null}}"#), ts)
        };
        let end = |harness: &str, sub: &str, ts: &str| {
            line(harness, sub, r#"{"type":"subagent_completed","agentId":"y","status":"completed","summary":null,"usage":null}"#, ts)
        };
        let log = [
            start("a", "Explore", "t1"),
            start("b", "Explore", "t2"),
            start("sh", "local_bash", "t3"),
            end("claude_code", "b", "t4"),
            start("c", "Explore", "t5"),
            end("claude_code", "c", "t6"),
            end("claude_code", "a", "t7"),
            end("codex", "k", "t8"),
            start("d", "Explore", "t9"),
        ]
        .join("\n")
            + "\n";
        let len = log.len() as u64;

        let mut file = std::io::Cursor::new(log.into_bytes());
        let (mut ends, mut out, mut live) = (HashMap::new(), Vec::new(), HashSet::new());
        let stop = subagents_back("s", &mut file, len, 64, &mut ends, &mut live, 2, &mut out).await.unwrap();
        // d is running, k (Codex) and c finished: the page ends at c's start.
        assert_eq!(out.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(), ["d", "k", "c"]);
        assert_eq!(out[0].ended_at, None);
        assert_eq!(out[2].ended_at.as_deref(), Some("t6"));
        assert!(ends.contains_key("a"), "a's completion rides the cursor");

        let mut rest = Vec::new();
        let top = subagents_back("s", &mut file, stop.unwrap(), 64, &mut ends, &mut live, 10, &mut rest).await.unwrap();
        assert_eq!(top, None);
        assert_eq!(rest.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(), ["b", "a"]);
        assert_eq!(rest[1].ended_at.as_deref(), Some("t7"));
        assert_eq!(rest[1].description.as_deref(), Some("do a"));

        // A live task older than the full page keeps the read going until it
        // is met, keeping only it: `d2` runs past c and b, and the page still
        // resumes at c's start, as if nothing were hunted.
        let log2 = [start("d2", "Explore", "t0"), String::from_utf8(file.into_inner()).unwrap()].join("\n");
        let len2 = log2.len() as u64;
        let mut file = std::io::Cursor::new(log2.into_bytes());
        let (mut ends, mut out) = (HashMap::new(), Vec::new());
        let mut live = HashSet::from(["xd2".to_string()]);
        let hunted = subagents_back("s", &mut file, len2, 64, &mut ends, &mut live, 2, &mut out).await.unwrap();
        assert!(live.is_empty());
        assert_eq!(out.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(), ["d", "k", "c", "d2"]);
        assert_eq!(hunted, stop.map(|at| at + (len2 - len)));
        assert!(ends.contains_key("a"), "ends as they stood where the page filled");
    }

    /// Read in chunks, the answer is the whole read's: lines across a chunk's
    /// edge, a last line with no newline, a torn line, a payload's own `seq`.
    #[test]
    fn max_seq_read_in_chunks_is_the_whole_reads() {
        struct Trickle<'a>(&'a [u8], usize);
        impl std::io::Read for Trickle<'_> {
            fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
                let n = self.1.min(out.len()).min(self.0.len());
                out[..n].copy_from_slice(&self.0[..n]);
                self.0 = &self.0[n..];
                Ok(n)
            }
        }
        let log = [
            r#"{"seq":3,"payload":{"seq":900}}"#,
            r#"{"payload":{"text":"é ✓"},"seq":7}"#,
            r#"{"seq":2}"#,
            "",
            r#"not json {"seq":50}"#,
            r#"{"seq":5,"payload":{"te"#,
            "{\"seq\":6}\r",
            r#"{"seq":4}"#,
        ]
        .join("\n");
        assert_eq!(max_seq(&log), Some(7));
        for chunk in [1, 2, 3, 7, 64, 4096] {
            assert_eq!(max_seq_of(Trickle(log.as_bytes(), chunk)).unwrap(), Some(7), "{chunk}-byte reads");
        }
        let big = (0..40_000).map(|seq| format!(r#"{{"seq":{seq},"payload":{{"pad":"{}"}}}}"#, "x".repeat(seq % 90))).collect::<Vec<_>>().join("\n");
        assert_eq!(max_seq_of(big.as_bytes()).unwrap(), max_seq(&big));
        assert_eq!(max_seq_of(&b""[..]).unwrap(), None);
        assert_eq!(max_seq_of(&b"{\"seq\":1}\n\xff\n{\"seq\":2}\n"[..]).unwrap(), Some(2));
    }

    /// An append after a write cut short starts a line of its own, and an
    /// append onto a whole line or an empty file adds no blank one.
    #[test]
    fn an_append_after_a_torn_line_starts_a_new_one() {
        let dir = std::env::temp_dir().join(format!("wain-torn-{}", Uuid::now_v7()));
        let path = dir.join("s.jsonl");
        append_line(&dir, &path, b"one\n").unwrap();
        append_line(&dir, &path, b"two\n").unwrap();
        std::fs::write(&path, b"one\ntw").unwrap();
        append_line(&dir, &path, b"three\n").unwrap();
        append_line(&dir, &path, b"four\n").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "one\ntw\nthree\nfour\n");
        std::fs::write(&path, b"").unwrap();
        append_line(&dir, &path, b"five\n").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "five\n");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// An append after the sessions directory went away recreates it and the
    /// file, as `get_sessions_dir`'s `create_dir_all` before every append did,
    /// and a later append lands after the first rather than over it.
    #[test]
    fn an_append_recreates_a_removed_directory_and_appends() {
        let dir = std::env::temp_dir().join(format!("wain-append-{}", Uuid::now_v7())).join("sessions");
        let path = dir.join("s.jsonl");
        append_line(&dir, &path, b"one\n").unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
        append_line(&dir, &path, b"two\n").unwrap();
        append_line(&dir, &path, b"three\n").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "two\nthree\n");
        std::fs::remove_dir_all(dir.parent().unwrap()).ok();
    }

    #[test]
    fn a_worktree_build_names_its_own_dev_home() {
        assert_eq!(worktree_name("/r/.claude/worktrees/opal-plum/apps/desktop/src-tauri"), Some("opal-plum"));
        assert_eq!(worktree_name("/r/.claude/worktrees/a/.claude/worktrees/b/apps"), Some("b"));
        assert_eq!(worktree_name("/r/apps/desktop/src-tauri"), None);
        assert_eq!(worktree_name("/r/.claude/worktrees/"), None);
    }

    /// Another build replacing the index must be read back, or the next
    /// whole-file rewrite here erases what it wrote.
    #[tokio::test]
    async fn the_index_cache_sees_a_file_replaced_under_it() {
        let dir = std::env::temp_dir().join(format!("wain-index-{}", Uuid::now_v7()));
        fs::create_dir_all(&dir).await.unwrap();
        let path = dir.join("index.json");
        let item = |id: &str| {
            SessionIndexItem::new(
                id,
                Harness::ClaudeCode,
                "/p",
                "/p",
                None,
                None,
                "hi",
                ModelId::new("opus"),
                None,
                ApprovalPolicy::Auto,
                false,
                None,
            )
        };

        write_atomic(&path, serde_json::to_string(&[item("a")]).unwrap()).await.unwrap();
        let first = cached_index_at(&path).await.unwrap();
        assert!(Arc::ptr_eq(&first, &cached_index_at(&path).await.unwrap()), "unchanged file re-parsed");

        write_atomic(&path, serde_json::to_string(&[item("a"), item("b")]).unwrap()).await.unwrap();
        let ids: Vec<String> =
            cached_index_at(&path).await.unwrap().iter().map(|i| i.session_id.clone()).collect();
        assert_eq!(ids, ["a", "b"]);

        fs::remove_dir_all(&dir).await.unwrap();
    }

    fn tree_item(id: &str, parent: Option<&str>) -> SessionIndexItem {
        let mut item = SessionIndexItem::new(
            id,
            Harness::ClaudeCode,
            "/p",
            "/p",
            None,
            None,
            "hi",
            ModelId::new("opus"),
            None,
            ApprovalPolicy::Auto,
            false,
            None,
        );
        item.title = format!("{id} title");
        item.parent_session_id = parent.map(str::to_string);
        item.hidden = parent.is_some();
        item
    }

    fn adopted<'a>(items: &'a [SessionIndexItem], id: &str) -> Option<&'a str> {
        items.iter().find(|i| i.session_id == id)?.adopted_by.as_deref()
    }

    /// Sleep (#396): an entry written before the field reads as awake, a
    /// sleeping one writes `sleeping` on the wire, and a fork of a sleeping
    /// session starts awake — it has never run, so there is nothing to wake.
    #[test]
    fn sleeping_defaults_awake_and_a_fork_starts_awake() {
        let old = r#"{"sessionId":"a","harness":"claude_code","cwd":"/p","projectPath":"/p",
            "branch":null,"worktreeName":null,"title":"t","created":"c","modified":"m",
            "archived":false,"pinned":false}"#;
        let item: SessionIndexItem = serde_json::from_str(old).unwrap();
        assert!(!item.sleeping);

        let mut asleep = tree_item("a", None);
        asleep.sleeping = true;
        let written = serde_json::to_string(&asleep).unwrap();
        assert!(written.contains(r#""sleeping":true"#), "{written}");
        assert!(!asleep.fork("b", None).sleeping);
    }

    #[test]
    fn settle_ancestry_uses_an_adopter_and_reports_an_unbridged_parent() {
        let mut caller = tree_item("caller", Some("missing"));
        caller.adopted_by = Some("root".into());
        let items = [caller, tree_item("root", None), tree_item("sibling", Some("root")), tree_item("orphan", Some("missing"))];
        assert_eq!(check_ancestry_in(&items, "caller", "root"), (true, vec![]));
        assert_eq!(check_ancestry_in(&items, "caller", "missing"), (true, vec![]));
        assert_eq!(check_ancestry_in(&items, "caller", "sibling"), (false, vec![]));
        assert_eq!(check_ancestry_in(&items, "orphan", "sibling"), (false, vec!["missing"]));
        assert_eq!(check_ancestry_in(&items, "unknown", "root"), (false, vec![]));
    }

    /// bot → task → sub → subsub. Settling the task hands `sub` to the bot;
    /// `subsub` still has a live parent and stays put.
    #[test]
    fn a_settled_parent_hands_its_sub_task_to_the_nearest_live_ancestor() {
        let mut items = vec![
            tree_item("bot", None),
            tree_item("task", Some("bot")),
            tree_item("sub", Some("task")),
            tree_item("subsub", Some("sub")),
        ];
        items[1].archived = true;
        assert_eq!(readopt_in(&mut items, "task", None), ["sub"]);
        assert_eq!(adopted(&items, "sub"), Some("bot"));
        assert_eq!(adopted(&items, "subsub"), None);
        assert_eq!(live_ancestor_in(&items, "sub"), Some("bot"));
        assert_eq!(live_ancestor_in(&items, "subsub"), Some("sub"));

        // Unsettled, the task takes its sub-task back.
        items[1].archived = false;
        assert_eq!(readopt_in(&mut items, "task", None), ["sub"]);
        assert_eq!(adopted(&items, "sub"), None);
        assert_eq!(live_ancestor_in(&items, "sub"), Some("task"));
    }

    /// A task handed to a bot hangs under its chat, hidden, and so does what it
    /// started; nothing else moves.
    #[test]
    fn an_attached_task_and_its_sub_tasks_go_hidden_under_the_chat() {
        let mut items = vec![
            tree_item("chat", None),
            tree_item("task", None),
            tree_item("sub", Some("task")),
            tree_item("other", None),
        ];
        items[2].hidden = false;
        items[1].pinned = true;
        let changed = attach_in(&mut items, "task", "chat", "now".into()).unwrap();
        assert_eq!(changed, ["task", "sub"]);
        assert_eq!(items[1].parent_session_id.as_deref(), Some("chat"));
        assert!(items[1].hidden && items[2].hidden && !items[1].pinned);
        assert_eq!(items[1].modified, "now");
        assert!(!items[3].hidden);
        assert!(attach_in(&mut items, "gone", "chat", "now".into()).is_none());
    }

    /// An open session under a settled one is adopted by the attached task, or
    /// it would be hidden with no list left that reaches it.
    #[test]
    fn attaching_adopts_what_hangs_under_a_settled_sub_task() {
        let mut items = vec![
            tree_item("chat", None),
            tree_item("task", None),
            tree_item("sub", Some("task")),
            tree_item("leaf", Some("sub")),
        ];
        items[2].archived = true;
        items[3].hidden = false;
        let changed = attach_in(&mut items, "task", "chat", "now".into()).unwrap();
        assert_eq!(changed, ["task", "sub", "leaf"]);
        assert!(items[3].hidden);
        assert_eq!(adopted(&items, "leaf"), Some("task"));
    }

    /// A bot's task from another machine is the top of its tree here, its
    /// parent being in no index this server holds.
    #[test]
    fn a_walk_reaches_a_root_through_a_deleted_parent() {
        let mut items = vec![
            tree_item("task", Some("far-bot")),
            tree_item("sub", Some("task")),
            tree_item("gone-mid", Some("sub")),
            tree_item("subsub", Some("gone-mid")),
            tree_item("other", None),
        ];
        items[3].adopted_by = Some("sub".into());
        items.retain(|i| i.session_id != "gone-mid");
        let owed = |i: &SessionIndexItem| i.session_id == "task";
        for id in ["task", "sub", "subsub"] {
            let item = items.iter().find(|i| i.session_id == id).unwrap();
            assert!(reaches_in(&items, item, owed), "{id}");
        }
        assert!(!reaches_in(&items, &items[3], owed));
    }

    /// The task is deleted after its sub-task was adopted: the adoption is the
    /// only bridge left to the bot.
    #[test]
    fn a_deleted_parent_is_bridged_by_the_adoption() {
        let mut items = vec![
            tree_item("bot", None),
            tree_item("mid", Some("bot")),
            tree_item("task", Some("mid")),
            tree_item("sub", Some("task")),
        ];
        assert_eq!(readopt_in(&mut items, "task", Some("task")), ["sub"]);
        assert_eq!(adopted(&items, "sub"), Some("mid"));
        items.retain(|i| i.session_id != "task");
        assert_eq!(live_ancestor_in(&items, "sub"), Some("mid"));
        let sub = items.iter().find(|i| i.session_id == "sub").unwrap();
        assert_eq!(tree_parent_in(&items, sub).map(|p| p.session_id.as_str()), Some("mid"));

        // `mid` settled next: the walk crosses the missing task through the
        // adoption.
        items[1].archived = true;
        assert_eq!(readopt_in(&mut items, "mid", None), ["sub"]);
        assert_eq!(adopted(&items, "sub"), Some("bot"));
    }

    /// bot → task → settled child → live grandchild, then the task deleted:
    /// the settled child keeps a bridge too, or the grandchild's walk stops at
    /// it with no way on to the bot.
    #[test]
    fn a_settled_middle_keeps_the_bridge_for_what_runs_below_it() {
        let mut items = vec![
            tree_item("bot", None),
            tree_item("task", Some("bot")),
            tree_item("child", Some("task")),
            tree_item("grand", Some("child")),
        ];
        items[2].archived = true;
        readopt_in(&mut items, "task", Some("task"));
        items.retain(|i| i.session_id != "task");
        assert_eq!(adopted(&items, "child"), Some("bot"));
        assert_eq!(live_ancestor_in(&items, "grand"), Some("bot"));
    }

    /// Nothing live above it — the bot's chat settled too — is no adoption.
    #[test]
    fn nothing_live_above_is_no_adoption() {
        let mut items = vec![tree_item("bot", None), tree_item("task", Some("bot")), tree_item("sub", Some("task"))];
        items[0].archived = true;
        items[1].archived = true;
        assert!(readopt_in(&mut items, "task", None).is_empty());
        assert_eq!(live_ancestor_in(&items, "sub"), None);
    }

    /// A parent's settle leaves behind each open session `stays` picks, the
    /// topmost one only: a sub-task below it goes where it goes. A settled
    /// child is no reason to stop, and a visible one never followed at all.
    #[test]
    fn a_settle_leaves_behind_the_topmost_work_it_must_not_take() {
        let mut items = vec![
            tree_item("parent", None),
            tree_item("open-pr", Some("parent")),
            tree_item("its-sub", Some("open-pr")),
            tree_item("clean", Some("parent")),
            tree_item("dirty-sub", Some("clean")),
            tree_item("settled", Some("parent")),
            tree_item("shown", Some("parent")),
        ];
        items[5].archived = true;
        items[6].hidden = false;
        let unlanded = ["open-pr", "its-sub", "dirty-sub", "settled", "shown"];
        let left = left_behind_in(&items, "parent", |i| unlanded.contains(&i.session_id.as_str()));
        assert_eq!(left, ["open-pr", "dirty-sub"]);
        assert!(left_behind_in(&items, "parent", |_| false).is_empty());
    }

    fn live_ancestor_in<'a>(items: &'a [SessionIndexItem], id: &str) -> Option<&'a str> {
        let item = items.iter().find(|i| i.session_id == id)?;
        let parent = tree_parent_in(items, item)?;
        live_from_in(items, parent, None).map(|i| i.session_id.as_str())
    }

    /// A redraw loop runs inside one millisecond, where v7's counter bytes hold
    /// still — so the name must be drawn from the random tail, or every retry
    /// keeps the same adjective and colour. 16 draws over 1024 prefixes all
    /// agreeing by chance is 1024⁻¹⁵.
    #[test]
    fn fast_redraws_vary_every_word() {
        let prefixes: std::collections::HashSet<String> = (0..16)
            .map(|_| random_worktree_name())
            .map(|n| n.rsplit_once('-').unwrap().0.to_string())
            .collect();
        assert!(prefixes.len() > 1, "only drew {prefixes:?}");
    }
    #[cfg_attr(windows, allow(unused_imports))]
    use crate::events::{AgentEventPayload, ImageRef, ToolResult};

    /// A field a *newer* build wrote has to survive being read and written back
    /// by this one.
    ///
    /// This is the failure it exists for, and it is not hypothetical: a
    /// released 0.8.2 sharing `~/.wain` with a dev build rewrote the whole
    /// index through its own struct and erased `threadId` from every Codex
    /// session, which turned live work into "this session has no Codex thread
    /// to resume". Without the catch-all, the assert below is what breaks.
    #[test]
    fn a_field_from_a_newer_build_survives_a_round_trip() {
        let newer = r#"{"sessionId":"a","harness":"claude_code","cwd":"/p","projectPath":"/p",
            "branch":null,"worktreeName":null,"title":"t","created":"c","modified":"m",
            "archived":false,"pinned":false,"somethingWeHaveNotShippedYet":{"keep":[1,2]}}"#;

        let item: SessionIndexItem = serde_json::from_str(newer).unwrap();
        let written: Value = serde_json::from_str(&serde_json::to_string(&item).unwrap()).unwrap();

        assert_eq!(
            written.get("somethingWeHaveNotShippedYet"),
            Some(&serde_json::json!({"keep": [1, 2]})),
            "an unknown field was dropped on write, which is how a shared index downgrades"
        );
        // The known fields still land where they belong rather than being
        // swallowed by the catch-all beside them.
        assert_eq!(item.session_id, "a");
        assert!(item.unknown.get("sessionId").is_none());
    }

    /// Every field of a fully populated entry, out and back, byte for byte.
    ///
    /// The index is rewritten *whole*, so a field this build reads into the
    /// wrong place, or writes under a different key, is not a parse error — it
    /// is silent data loss on the next write, and the reader finds out when
    /// resume answers "no thread to resume" for work that is still alive.
    ///
    /// Deliberately a JSON literal rather than a constructed struct: a
    /// constructed one round-trips through the same field list twice and so
    /// agrees with itself whatever it is called on disk. This names the wire.
    #[test]
    fn a_whole_index_entry_round_trips_with_nothing_lost() {
        let on_disk = serde_json::json!({
            "sessionId": "0198c0de-dead-7000-8000-00000000beef",
            "harness": "codex",
            "cwd": "/work/proj/.claude/worktrees/calm-owl",
            "projectPath": "/work/proj",
            "branch": "worktree-calm-owl",
            "worktreeName": "calm-owl",
            "worktreeRemoved": true,
            "title": "Add the issue panel (fork)",
            "titleLocked": true,
            "model": "gpt56_sol",
            "effort": "xhigh",
            "permissionMode": "plan",
            "fast": true,
            "status": "completed",
            "forkFrom": "0198c0de-dead-7000-8000-00000000cafe",
            "threadId": "thread_01JABCDEF",
            "issues": [{
                "tracker": "linear",
                "id": "b8f1e0aa-0000-4000-8000-000000000001",
                "identifier": "DRA-53",
                "title": "Add the issue panel",
                "url": "https://linear.app/wainhq/issue/DRA-53",
            }],
            "parentSessionId": "0198c0de-dead-7000-8000-00000000f00d",
            "created": "2026-08-30T09:00:00Z",
            "modified": "2026-08-30T09:41:00Z",
            "archived": false,
            "pinned": true,
            "hidden": true,
            "aside": true,
            "sleeping": true,
            "continueAt": "2026-08-30T14:01:00Z",
            "continueOff": true,
            "somethingWeHaveNotShippedYet": {"keep": [1, 2]},
        });

        let item: SessionIndexItem = serde_json::from_value(on_disk.clone()).unwrap();
        let written: Value = serde_json::to_value(&item).unwrap();

        assert_eq!(
            written, on_disk,
            "a field changed shape between reading the index and writing it back"
        );

        // And it landed in the fields rather than all of it in the catch-all,
        // which would satisfy the comparison above and lose every rule that
        // reads one of these.
        assert_eq!(item.model.as_str(), "gpt56_sol");
        assert_eq!(item.thread_id.as_deref(), Some("thread_01JABCDEF"));
        assert_eq!(item.issues.len(), 1);
        assert!(item.worktree_removed);
        assert_eq!(item.unknown.len(), 1);
    }

    /// The model id is the field this slice changed, so every spelling on disk
    /// has to survive the trip that rewrites the index around it.
    ///
    /// These are the ten the closed enum could write, plus the two sentinels.
    /// A pi model id joins them the day pi ships, and it is the reason the
    /// closed enum had to go: no arm here could have named it.
    #[test]
    fn every_model_id_on_disk_survives_a_rewrite() {
        for spelling in [
            "opus",
            "sonnet",
            "fable",
            "haiku",
            "gpt56_sol",
            "gpt56_terra",
            "gpt56_luna",
            "gpt55",
            "gpt54",
            "gpt54_mini",
            "anthropic/claude-sonnet-4-5",
            "opus-4-1-20250805",
        ] {
            let on_disk = serde_json::json!({
                "sessionId": "a", "harness": "claude_code", "cwd": "/p", "projectPath": "/p",
                "branch": null, "worktreeName": null, "title": "t", "model": spelling,
                "created": "c", "modified": "m", "archived": false, "pinned": false,
            });

            let item: SessionIndexItem = serde_json::from_value(on_disk.clone()).unwrap();
            let written: Value = serde_json::to_value(&item).unwrap();

            assert_eq!(
                written.get("model"),
                on_disk.get("model"),
                "{spelling} did not survive being written back"
            );
        }

        // Both spellings of "this build cannot name it" write as one, so the
        // sentinel cannot drift into two values that compare unequal.
        for sentinel in ["unknown", ""] {
            let on_disk = serde_json::json!({
                "sessionId": "a", "harness": "claude_code", "cwd": "/p", "projectPath": "/p",
                "branch": null, "worktreeName": null, "title": "t", "model": sentinel,
                "created": "c", "modified": "m", "archived": false, "pinned": false,
            });

            let item: SessionIndexItem = serde_json::from_value(on_disk).unwrap();

            assert!(item.model.is_unset());
            assert_eq!(serde_json::to_value(&item.model).unwrap(), Value::from(""));
        }
    }

    /// A closed `Effort` with no `Ultra`, which is every shipped build's. The
    /// point of the pair below is what *this* type can read.
    #[derive(Debug, serde::Deserialize)]
    #[serde(rename_all = "snake_case")]
    enum OlderBuildEffort {
        Low,
        Medium,
        High,
        Xhigh,
        Max,
    }

    #[derive(Debug, serde::Deserialize)]
    struct OlderBuildItem {
        #[serde(default)]
        effort: Option<OlderBuildEffort>,
        #[serde(flatten)]
        unknown: std::collections::HashMap<String, Value>,
    }

    fn item_on(effort: Option<Effort>) -> SessionIndexItem {
        let mut item: SessionIndexItem = serde_json::from_value(serde_json::json!({
            "sessionId": "a", "harness": "claude_code", "cwd": "/p", "projectPath": "/p",
            "branch": null, "worktreeName": null, "title": "t", "model": "gpt56_sol",
            "created": "c", "modified": "m", "archived": false, "pinned": false,
        }))
        .unwrap();
        item.effort = effort;
        item
    }

    /// A restart's resume goes out once and stamps the resume; cancelled, it
    /// stays as the reader's Resume, where a usage limit's is dropped.
    #[test]
    fn a_cancelled_restart_resume_waits_for_the_reader() {
        let cut = Cut { cause: crate::events::CutCause::Crash, subagents: vec!["x".into()], at: "t".into(), log_end: None };
        let scheduled = |off: bool, cut: Option<Cut>| {
            let mut item = item_on(None);
            item.continue_at = Some("at".into());
            item.continue_off = off;
            item.cut = cut;
            item
        };

        let mut item = scheduled(false, Some(cut.clone()));
        assert_eq!(claim_continue(&mut item, "other", "now"), None, "a newer schedule wins");
        assert_eq!(claim_continue(&mut item, "at", "now"), Some((true, Some(cut.clone()))));
        assert_eq!((item.continue_at, item.cut, item.resumed_at.as_deref()), (None, None, Some("now")));

        let mut item = scheduled(true, Some(cut.clone()));
        assert_eq!(claim_continue(&mut item, "at", "now"), Some((false, None)));
        assert_eq!((item.continue_at.as_deref(), item.continue_off), (Some("at"), true), "left for Resume");
        assert!(!item.continue_pending(), "the stall judge reads it as waiting on the reader");
        assert_eq!(item.resumed_at, None);

        let mut item = scheduled(true, None);
        assert_eq!(claim_continue(&mut item, "at", "now"), Some((false, None)));
        assert_eq!(item.continue_at, None, "a cancelled usage-limit continue is dropped once due");

        let mut item = scheduled(false, None);
        assert_eq!(claim_continue(&mut item, "at", "now"), Some((true, None)));
        assert_eq!(item.resumed_at, None, "a usage limit's continue is no resume");
    }

    /// The whole reason `ultra` is not written as itself. Serde tolerates an
    /// unknown *field* and fails a line on an unknown *variant*, and the index
    /// is one array — so one session on `ultra` would read as **no sessions**
    /// in a release build sharing `~/.wain` with this one.
    #[test]
    fn an_older_build_reads_every_session_beside_an_ultra_one() {
        let written =
            serde_json::to_string(&[encode_effort(&item_on(Some(Effort::Ultra)))]).unwrap();

        let read: Vec<OlderBuildItem> =
            serde_json::from_str(&written).expect("an older build must still read the index");

        assert_eq!(read.len(), 1);
        // A real level it can run, one rung below what was asked for.
        assert!(matches!(read[0].effort, Some(OlderBuildEffort::Max)));
        // And the truth rides along in the map that carries it back untouched.
        assert_eq!(read[0].unknown.get("effortAbove"), Some(&Value::from("ultra")));

        // Nothing anywhere in the file spells the variant it cannot parse.
        assert!(!written.contains("\"effort\":\"ultra\""));
    }

    /// The same protection turned on itself. `effort_above` is a `String`
    /// precisely so a rung invented after this build can sit in it: typed as
    /// `Effort` it would fail this build's line and take the whole index with
    /// it, which is the failure the pair exists to prevent.
    ///
    /// So a future level is *carried*, not repaired and not dropped — this
    /// build runs the stand-in beside it and hands the record back intact, the
    /// way `unknown` treats a field it has never heard of.
    #[test]
    fn a_level_from_a_newer_build_is_carried_rather_than_read_or_lost() {
        let from_the_future = serde_json::json!({
            "sessionId": "a", "harness": "claude_code", "cwd": "/p", "projectPath": "/p",
            "branch": null, "worktreeName": null, "title": "t", "model": "gpt56_sol",
            "created": "c", "modified": "m", "archived": false, "pinned": false,
            "effort": "max", "effortAbove": "hyper",
        });

        let mut item: SessionIndexItem = serde_json::from_value(from_the_future)
            .expect("a rung this build cannot spell must not fail the line");
        decode_effort(&mut item);

        // Runnable, and honestly one this build understands.
        assert_eq!(item.effort, Some(Effort::Max));
        // Still here, so the next write gives it back.
        assert_eq!(item.effort_above.as_deref(), Some("hyper"));

        let rewritten = serde_json::to_value(encode_effort(&item)).unwrap();
        assert_eq!(rewritten["effort"], Value::from("max"));
        assert_eq!(rewritten["effortAbove"], Value::from("hyper"));
    }

    /// Carrying it must not outlive the stand-in it hangs off. Moving the
    /// effort down is the reader saying they want that level, and an unreadable
    /// forward field is no more entitled to survive that than a readable one.
    #[test]
    fn a_carried_level_is_dropped_once_the_stand_in_moves() {
        let mut item = item_on(Some(Effort::Max));
        item.effort_above = Some("hyper".to_string());
        item.effort = Some(Effort::Low);

        let rewritten = serde_json::to_value(encode_effort(&item)).unwrap();

        assert_eq!(rewritten["effort"], Value::from("low"));
        assert_eq!(rewritten.get("effortAbove"), None);
    }

    #[test]
    fn ultra_survives_the_round_trip_and_every_other_level_is_untouched() {
        for level in [
            None,
            Some(Effort::Low),
            Some(Effort::Xhigh),
            Some(Effort::Max),
            Some(Effort::Ultra),
        ] {
            let written = serde_json::to_string(&[encode_effort(&item_on(level))]).unwrap();
            let mut read: Vec<SessionIndexItem> = serde_json::from_str(&written).unwrap();
            read.iter_mut().for_each(decode_effort);

            assert_eq!(read[0].effort, level, "{level:?} did not survive");
            // One place the level lives in memory, so nothing downstream has to
            // know the encoding exists.
            assert_eq!(read[0].effort_above, None);
        }

        // A level that is not the stand-in must never carry the forward field,
        // or a real `max` becomes indistinguishable from an encoded `ultra`.
        let plain = serde_json::to_string(&encode_effort(&item_on(Some(Effort::Max)))).unwrap();
        assert!(!plain.contains("effortAbove"));
    }

    /// An older build rewrites the whole file through its own struct, so it
    /// writes its composer's level into `effort` while `effortAbove` rides
    /// along in `unknown` untouched. Honouring the forward field there would
    /// put the session back on the level the reader just moved off.
    #[test]
    fn a_stale_forward_field_loses_to_the_level_beside_it() {
        let mut moved_down: SessionIndexItem = serde_json::from_value(serde_json::json!({
            "sessionId": "a", "harness": "claude_code", "cwd": "/p", "projectPath": "/p",
            "branch": null, "worktreeName": null, "title": "t", "model": "gpt56_sol",
            "created": "c", "modified": "m", "archived": false, "pinned": false,
            "effort": "high", "effortAbove": "ultra",
        }))
        .unwrap();

        decode_effort(&mut moved_down);

        assert_eq!(moved_down.effort, Some(Effort::High));
        assert_eq!(moved_down.effort_above, None);
    }

    #[test]
    fn index_entries_written_before_these_fields_still_read() {
        let legacy = r#"{"sessionId":"a","harness":"claude_code","cwd":"/p","projectPath":"/p",
            "branch":null,"worktreeName":null,"title":"t","created":"c","modified":"m",
            "archived":false,"pinned":false}"#;

        let item: SessionIndexItem = serde_json::from_str(legacy).unwrap();

        assert_eq!(item.status, SessionStatus::Idle);
        // Reads back as a model no build lists, so it can never reach a spawn.
        assert!(item.model.is_unset());
        assert!(crate::models::find_model(&item.model).is_none());
        // Absent reads as the composer's own default, so an old session resumes
        // under the mode its picker would show.
        assert_eq!(item.permission_mode, ApprovalPolicy::Auto);
    }

    #[test]
    fn legacy_index_entry_reads_as_no_pending_fork() {
        let legacy = r#"{"sessionId":"a","harness":"claude_code","cwd":"/p","projectPath":"/p",
            "branch":null,"worktreeName":null,"title":"t","created":"c","modified":"m",
            "archived":false,"pinned":false}"#;

        let item: SessionIndexItem = serde_json::from_str(legacy).unwrap();

        // The field is an instruction, so absent has to read as "nothing to do".
        // Reading it any other way would fork every session predating it on its
        // next send.
        assert_eq!(item.fork_from, None);
    }

    /// The whole file, not the one entry. `index.json` is parsed as a single
    /// `Vec`, so a value serde refuses fails the line and the line is the file
    /// — which is how one `"harness":"pi"` from a dev build made a released app
    /// read 256 real sessions as none at all.
    ///
    /// The unknown entry survives too, spelling intact. Dropping it would be
    /// worse than the crash rather than milder: the index is rewritten whole,
    /// so an entry left out of a read is deleted by the next write.
    #[test]
    fn one_unknown_harness_does_not_cost_the_other_entries() {
        let entry = |id: &str, harness: &str| {
            format!(
                r#"{{"sessionId":"{id}","harness":"{harness}","cwd":"/p","projectPath":"/p",
                "branch":null,"worktreeName":null,"title":"t","created":"c","modified":"m",
                "archived":false,"pinned":false}}"#
            )
        };
        let file = format!(
            "[{},{},{}]",
            entry("a", "claude_code"),
            entry("b", "some_future_agent"),
            entry("c", "codex")
        );

        let items: Vec<SessionIndexItem> = serde_json::from_str(&file).expect("reads");

        assert_eq!(items.len(), 3);
        assert_eq!(items[0].harness, Harness::ClaudeCode);
        assert_eq!(items[1].harness, Harness::Other("some_future_agent"));
        assert_eq!(items[2].harness, Harness::Codex);

        // And written back as it arrived, so an old build rewriting the index
        // leaves a newer build's sessions exactly as it found them.
        let rewritten = serde_json::to_string(&items).expect("writes");
        assert!(rewritten.contains(r#""harness":"some_future_agent""#));
    }

    /// Every fork records where it came from, whatever its harness forks *by*.
    ///
    /// The field carries two facts and only one of them is Claude Code's. It is
    /// an instruction to run `--resume <parent> --fork-session`, which
    /// `send_msg` filters on `fork_needs_cli` so pi never sees it that way —
    /// pi's fork is whole the moment its session file is copied. It is also the
    /// only record that a fork has not spawned yet, and *that* is what tells
    /// `send_msg` a worktree fork's directory still has to be made.
    ///
    /// Leaving it unset for pi was the first shape, and it cost exactly that:
    /// a pi fork into a new worktree was spawned straight into a directory
    /// nobody had made. Probing the directory instead is the other wrong fix —
    /// a tree deleted by hand reads the same way, and remaking it runs
    /// `worktree add -B`, which resets the branch and takes its commits along.
    #[test]
    fn a_fork_records_its_parent_whichever_harness_it_is_on() {
        for harness in [Harness::ClaudeCode, Harness::Pi, Harness::Grok, Harness::Fx] {
            let parent = SessionIndexItem::new(
                "parent",
                harness,
                "/p",
                "/p",
                None,
                None,
                "add the PR panel",
                ModelId::new("opus"),
                Some(Effort::High),
                ApprovalPolicy::Auto,
                false,
                None,
            );

            assert_eq!(
                parent.fork("child", None).fork_from.as_deref(),
                Some("parent"),
                "{harness:?} loses the one record that this fork has not spawned"
            );
        }

        assert!(
            Harness::ClaudeCode.caps().fork_needs_cli,
            "its conversation is forked lazily, on the first send"
        );
        assert!(
            !Harness::Pi.caps().fork_needs_cli,
            "copying the session file is the whole of pi's fork"
        );
        assert!(
            Harness::Grok.caps().fork_needs_cli,
            "its copy is a request, made on the child the first send spawns"
        );
        assert!(
            !Harness::Fx.caps().fork_needs_cli,
            "`fx session recover` made the copy at the press"
        );
    }

    /// A rename outlives every generated title landing after it, the fork
    /// included — grok titles mid-turn and `title.rs` lands seconds late.
    #[test]
    fn a_renamed_session_keeps_its_name() {
        let mut item = SessionIndexItem::new(
            "s",
            Harness::Grok,
            "/p",
            "/p",
            None,
            None,
            "fix the login bug",
            ModelId::new("grok"),
            None,
            ApprovalPolicy::Auto,
            false,
            None,
        );
        assert!(item.take_generated_title("Fix Login Bug"));
        assert_eq!(item.title, "Fix Login Bug");

        item.title = "Mine".into();
        item.title_locked = true;
        assert!(!item.take_generated_title("Something Else"));
        assert_eq!(item.title, "Mine");
        assert!(item.fork("f", None).title_locked);
    }

    /// Forking in place must not claim the parent's tree: `worktree_name` is what
    /// settling and deleting act on, so a fork carrying it would take the
    /// directory out from under the session still working in it.
    #[test]
    fn forking_in_place_inherits_the_tree_without_owning_it() {
        let mut parent = SessionIndexItem::new(
            "parent",
            Harness::ClaudeCode,
            "/p/.claude/worktrees/wt",
            "/p",
            Some("wt"),
            None,
            "add the PR panel",
            ModelId::new("opus"),
            Some(Effort::High),
            ApprovalPolicy::Auto,
            false,
            None,
        );
        parent.archived = true;
        parent.pinned = true;
        parent.status = SessionStatus::Completed;

        let fork = parent.fork("child", None);

        assert_eq!(fork.cwd, parent.cwd, "the fork runs where the parent does");
        assert_eq!(fork.branch, parent.branch, "so its PR tab finds the branch");
        assert_eq!(fork.worktree_name, None, "but it does not own the tree");
        assert_eq!(fork.fork_from.as_deref(), Some("parent"));

        // How the agent runs is inherited; this session's own history is not.
        assert_eq!(fork.model, parent.model);
        assert_eq!(fork.effort, parent.effort);
        assert_eq!(fork.permission_mode, parent.permission_mode);
        assert_eq!(fork.status, SessionStatus::Idle);
        assert!(!fork.archived, "a fork is new work, not settled work");
        assert!(!fork.pinned);
    }

    /// A relocated session's `cwd` is the shared checkout, so git's HEAD there
    /// names whatever else is going on in it rather than where this session's
    /// work lands. A fork in place inherits that footing exactly, and dropping
    /// the flag would take its PR tab with it.
    #[test]
    fn forking_a_relocated_session_in_place_keeps_its_branch_authoritative() {
        let mut parent = SessionIndexItem::new(
            "parent",
            Harness::ClaudeCode,
            "/p",
            "/p",
            Some("wt"),
            None,
            "add the PR panel",
            ModelId::new("opus"),
            None,
            ApprovalPolicy::Auto,
            false,
            None,
        );
        parent.worktree_name = None;
        parent.worktree_removed = true;

        let here = parent.fork("child", None);
        assert!(here.worktree_removed);
        assert_eq!(here.branch.as_deref(), Some("worktree-wt"));

        // A tree of its own, so HEAD in it is the honest answer again.
        let elsewhere = parent.fork("child", Some("bold-otter"));
        assert!(!elsewhere.worktree_removed);
    }

    /// The four cases `sessionBranch` in `pr.ts` is tested on, so `--from` and
    /// the PR tab cannot come to disagree about which branch a session is on.
    #[test]
    fn a_sessions_branch_reads_the_same_way_the_pr_tab_reads_it() {
        let worktree = SessionIndexItem::new(
            "a",
            Harness::ClaudeCode,
            "/p/.claude/worktrees/calm-owl",
            "/p",
            Some("calm-owl"),
            Some("main"),
            "hi",
            ModelId::new("opus"),
            None,
            ApprovalPolicy::Auto,
            false,
            None,
        );
        // The name the CLI mints, which `new` already wrote into the field.
        assert_eq!(
            session_branch(&worktree, None).as_deref(),
            Some("worktree-calm-owl")
        );
        // Git's own reading outranks the guess: anything checking out another
        // branch inside the tree leaves the record describing one it left.
        assert_eq!(
            session_branch(&worktree, Some("fix/thing")).as_deref(),
            Some("fix/thing")
        );
        // Pushed as `HEAD:my-fix` from a tree still on its own branch.
        let mut pushed = worktree.clone();
        pushed.branch = Some("my-fix".into());
        assert_eq!(session_branch(&pushed, Some("worktree-calm-owl")).as_deref(), Some("my-fix"));
        assert_eq!(session_branch(&pushed, Some("fix/thing")).as_deref(), Some("fix/thing"));

        let plain = SessionIndexItem::new(
            "b",
            Harness::ClaudeCode,
            "/p",
            "/p",
            None,
            Some("feature"),
            "hi",
            ModelId::new("opus"),
            None,
            ApprovalPolicy::Auto,
            false,
            None,
        );
        assert_eq!(session_branch(&plain, None).as_deref(), Some("feature"));

        // Relocated: `cwd` is the shared project root, so HEAD there answers
        // what that checkout is on and never where this session's work landed.
        let mut settled = worktree.clone();
        settled.worktree_name = None;
        settled.cwd = settled.project_path.clone();
        settled.worktree_removed = true;
        assert_eq!(
            session_branch(&settled, Some("main")).as_deref(),
            Some("worktree-calm-owl")
        );
    }

    /// A fork is a copy, so it sits exactly where the original sits: beside its
    /// source under the same parent, at the same depth. Resetting this would
    /// surface the copy at the top level and let it spawn where the session it
    /// copied could not — a depth cap a copy could walk around.
    #[test]
    fn a_fork_keeps_its_source_place_in_the_spawn_chain() {
        let mut spawned = SessionIndexItem::new(
            "spawned",
            Harness::ClaudeCode,
            "/p",
            "/p",
            None,
            None,
            "work the issue",
            ModelId::new("opus"),
            None,
            ApprovalPolicy::Auto,
            false,
            Some("orchestrator"),
        );
        assert_eq!(spawned.parent_session_id.as_deref(), Some("orchestrator"));

        let fork = spawned.fork("child", None);
        assert_eq!(
            fork.parent_session_id.as_deref(),
            Some("orchestrator"),
            "the copy is a sibling of its source, not a root"
        );

        // A session nobody spawned forks to one nobody spawned.
        spawned.parent_session_id = None;
        assert_eq!(spawned.fork("child", None).parent_session_id, None);
    }

    #[test]
    fn forking_into_a_worktree_takes_a_tree_and_branch_of_its_own() {
        let parent = SessionIndexItem::new(
            "parent",
            Harness::ClaudeCode,
            "/p",
            "/p",
            None,
            Some("main"),
            "add the PR panel",
            ModelId::new("opus"),
            None,
            ApprovalPolicy::Auto,
            false,
            None,
        );

        let fork = parent.fork("child", Some("bold-otter"));

        assert_eq!(fork.cwd, worktree_path("/p", "bold-otter"));
        assert_eq!(fork.project_path, "/p", "it still groups under the project");
        assert_eq!(fork.worktree_name.as_deref(), Some("bold-otter"));
        assert_eq!(fork.branch.as_deref(), Some("worktree-bold-otter"));
    }

    /// The suffix is the whole point of the title, so truncation takes its room
    /// from the parent's text rather than from the mark.
    #[test]
    fn a_long_title_keeps_its_fork_mark() {
        let long = "a".repeat(80);
        let title = fork_title(&long);

        assert!(title.ends_with(" (fork)"), "{title}");
        assert_eq!(title.chars().count(), 60);
        assert_eq!(fork_title("short"), "short (fork)");
    }

    /// Forking a fork must not stack the mark — nothing here tracks lineage, so
    /// counting generations in the title would promise more than the feature
    /// keeps.
    #[test]
    fn forking_a_fork_keeps_one_suffix_not_two() {
        assert_eq!(fork_title("Add PR panel (fork)"), "Add PR panel (fork)");
        assert_eq!(
            fork_title(&fork_title("Add PR panel")),
            "Add PR panel (fork)"
        );
    }

    /// A fork's log has to stand on its own. Both rewrites are about outliving
    /// the parent: events still naming it would put one log's worth of history
    /// under two session ids, and an image still pointing into its attachment
    /// directory goes blank the moment the parent is deleted.
    #[test]
    #[cfg(unix)]
    fn a_copied_log_belongs_to_the_fork_that_replays_it() {
        let from_dir = Path::new("/home/.wain/attachments/parent");
        let to_dir = Path::new("/home/.wain/attachments/child");

        let image = |path: &str| ImageRef {
            path: Some(path.to_string()),
            url: None,
            mime_type: None,
        };
        let event = |payload| AgentEvent {
            id: "e1".into(),
            session_id: "parent".into(),
            harness: Harness::ClaudeCode,
            seq: 0,
            ts: "t".into(),
            turn_id: None,
            subagent: None,
            payload,
        };

        let mut events = vec![
            event(AgentEventPayload::UserMessage {
                text: "look at this".into(),
                images: vec![image("/home/.wain/attachments/parent/a.png")],
                issues: vec![],
                baseline: None,
                queued: false,
                from: None,
                cwd: None,
                kickoff: false,
            }),
            // Already carried a cwd, so this copy is a fork of a fork. The
            // first ancestor to record one is the tree the message was
            // actually written in, and it has to survive every copy after.
            event(AgentEventPayload::UserMessage {
                text: "and this".into(),
                images: vec![],
                issues: vec![],
                baseline: None,
                queued: false,
                from: None,
                cwd: Some("/repo/grandparent".into()),
                kickoff: false,
            }),
            event(AgentEventPayload::ToolCallCompleted {
                call_id: "c1".into(),
                result: ToolResult {
                    text: "shot".into(),
                    is_error: false,
                    structured: None,
                    exit_code: None,
                    duration_ms: None,
                    images: vec![
                        image("/home/.wain/attachments/parent/b.png"),
                        // Not ours to move: an image the archive never took.
                        image("/tmp/elsewhere.png"),
                    ],
                },
            }),
        ];

        repoint_events(&mut events, "child", from_dir, to_dir, "/repo/parent");

        assert!(events.iter().all(|e| e.session_id == "child"));

        // The prompt keeps naming the tree it was typed in, so an `@mention`
        // copied into a fork's own worktree does not resolve against the
        // fork's copy of the same file.
        assert!(matches!(
            &events[0].payload,
            AgentEventPayload::UserMessage { cwd: Some(cwd), .. } if cwd == "/repo/parent"
        ));
        assert!(matches!(
            &events[1].payload,
            AgentEventPayload::UserMessage { cwd: Some(cwd), .. } if cwd == "/repo/grandparent"
        ));

        let paths: Vec<_> = events
            .iter_mut()
            .flat_map(|e| e.payload.images_mut().to_vec())
            .filter_map(|i| i.path)
            .collect();
        assert_eq!(
            paths,
            vec![
                "/home/.wain/attachments/child/a.png",
                "/home/.wain/attachments/child/b.png",
                "/tmp/elsewhere.png",
            ]
        );
    }

    /// A worktree session records the branch the CLI is about to make, not the
    /// base it forks from — which is why `relocate_session_to_project` keeps
    /// the field. It is the only place the PR's branch survives once the tree
    /// and the local branch are deleted.
    #[test]
    fn a_worktree_session_records_the_branch_its_work_lands_on() {
        let item = SessionIndexItem::new(
            "a",
            Harness::ClaudeCode,
            "/p/.claude/worktrees/calm-owl",
            "/p",
            Some("calm-owl"),
            Some("main"),
            "hi",
            ModelId::new("opus"),
            None,
            ApprovalPolicy::Auto,
            false,
            None,
        );

        assert_eq!(item.branch.as_deref(), Some("worktree-calm-owl"));
        assert!(!item.worktree_removed);
    }

    /// Entries written before the field existed have to read as sessions that
    /// still own their directory, or every worktree session predating it starts
    /// ignoring a HEAD that is genuinely its own.
    #[test]
    fn an_index_entry_without_the_flag_reads_as_a_tree_still_there() {
        let item: SessionIndexItem = serde_json::from_value(serde_json::json!({
            "sessionId": "a",
            "harness": "claude_code",
            "cwd": "/p/.claude/worktrees/calm-owl",
            "projectPath": "/p",
            "branch": "worktree-calm-owl",
            "worktreeName": "calm-owl",
            "title": "hi",
            "created": "2026-01-01T00:00:00Z",
            "modified": "2026-01-01T00:00:00Z",
            "archived": false,
            "pinned": false,
        }))
        .unwrap();

        assert!(!item.worktree_removed);
    }

    /// The flag arrived after the removal path already worked, so trees settled
    /// before it have to be recognised by the shape relocation leaves: no
    /// worktree name, `cwd` back at the project root, and a branch still
    /// carrying the prefix only `new` mints. Without this those sessions keep
    /// reading the shared checkout's HEAD and keep losing their PR tab.
    #[test]
    fn a_tree_settled_before_the_flag_existed_is_recognised_by_its_shape() {
        let session = |cwd: &str, branch: Option<&str>, worktree: Option<&str>| {
            SessionIndexItem::new(
                "a",
                Harness::ClaudeCode,
                cwd,
                "/p",
                worktree,
                branch,
                "hi",
                ModelId::new("opus"),
                None,
                ApprovalPolicy::Auto,
                false,
                None,
            )
        };

        let mut items = vec![
            // Relocated: the tree is gone and the branch is all that is left.
            session("/p", Some("worktree-calm-owl"), None),
            // Still in its tree — its own HEAD is the right thing to read.
            session("/p/.claude/worktrees/calm-owl", None, Some("calm-owl")),
            // Never had one.
            session("/p", Some("main"), None),
        ];

        let on_disk = |dir: &str| dir == "/p" || dir == "/p/.claude/worktrees/calm-owl";

        assert!(mark_relocated(&mut items, on_disk));
        assert!(items[0].worktree_removed);
        assert!(!items[1].worktree_removed);
        assert!(!items[2].worktree_removed);

        assert!(
            !mark_relocated(&mut items, on_disk),
            "a second pass must report nothing to write"
        );
    }

    /// A tree removed by anything but Wain's own delete leaves `cwd` naming a
    /// directory that is gone, and every `git` and `gh` the session runs then
    /// fails with ENOENT before the binary is reached — which reaches the
    /// reader as the PR panel saying it could not run `gh` while the sidebar's
    /// mark for the same session, read in the project root, is fine.
    #[test]
    fn a_cwd_that_no_longer_exists_moves_back_to_the_project() {
        let session = |cwd: &str, project: &str, worktree: Option<&str>| {
            SessionIndexItem::new(
                "a",
                Harness::ClaudeCode,
                cwd,
                project,
                worktree,
                Some("worktree-calm-owl"),
                "hi",
                ModelId::new("opus"),
                None,
                ApprovalPolicy::Auto,
                false,
                None,
            )
        };

        let mut items = vec![
            // The tree went without the index hearing about it.
            session("/p/.claude/worktrees/calm-owl", "/p", Some("calm-owl")),
            // `wain new` recorded the caller's own worktree as the project, so
            // both fields dangle and only the shape says where the repo is.
            session(
                "/p/.claude/worktrees/gone",
                "/p/.claude/worktrees/gone",
                None,
            ),
            // The project is unreachable, not deleted — leave it alone.
            session("/elsewhere/.claude/worktrees/calm-owl", "/elsewhere", None),
        ];

        assert!(mark_relocated(&mut items, |dir| dir == "/p"));

        for item in &items[..2] {
            assert_eq!(item.cwd, "/p");
            assert_eq!(item.project_path, "/p");
            assert_eq!(item.worktree_name, None);
            assert!(item.worktree_removed);
            assert_eq!(item.branch.as_deref(), Some("worktree-calm-owl"));
        }

        assert_eq!(items[2].cwd, "/elsewhere/.claude/worktrees/calm-owl");
        assert!(!items[2].worktree_removed);

        assert!(
            !mark_relocated(&mut items, |dir| dir == "/p"),
            "a second pass must report nothing to write"
        );
    }

    /// A fork into a new tree is indexed before the tree exists, and a server
    /// restart in between must not read that as a tree someone deleted.
    #[test]
    #[cfg(unix)]
    fn a_fork_whose_tree_is_not_made_yet_keeps_its_worktree() {
        let parent = SessionIndexItem::new(
            "parent",
            Harness::Codex,
            "/p",
            "/p",
            None,
            None,
            "hi",
            ModelId::new("gpt-6.1-sol"),
            None,
            ApprovalPolicy::Auto,
            false,
            None,
        );
        let mut items = vec![parent.fork("child", Some("calm-owl"))];

        assert!(!mark_relocated(&mut items, |dir| dir == "/p"));
        assert_eq!(items[0].cwd, "/p/.claude/worktrees/calm-owl");
        assert_eq!(items[0].worktree_name.as_deref(), Some("calm-owl"));
        assert!(!items[0].worktree_removed);

        // Once it has spawned the instruction is cleared, and a missing tree
        // means what it always did.
        items[0].fork_from = None;
        assert!(mark_relocated(&mut items, |dir| dir == "/p"));
        assert_eq!(items[0].cwd, "/p");
    }

    /// Wain's own delete used to set `cwd = project_path` flat, so a session
    /// whose project was the caller's tree landed in that caller's checkout —
    /// and the backfill could never heal it, since the result exists.
    #[test]
    fn a_project_root_is_never_a_worktree_we_manage() {
        assert_eq!(project_root_of("/repo/.claude/worktrees/caller"), "/repo");
        assert_eq!(project_root_of("/repo"), "/repo");
        assert_eq!(
            project_root_of("/home/me/.claude/worktrees/proj/subrepo"),
            "/home/me/.claude/worktrees/proj/subrepo"
        );
    }

    /// A path is only a worktree Wain manages where `<name>` is a direct child,
    /// so an ordinary repository that happens to sit below such a segment is
    /// left to speak for itself rather than redirected to an ancestor.
    #[test]
    fn only_a_direct_child_of_the_worktrees_dir_is_one_of_ours() {
        assert_eq!(worktree_root_of("/repo/.claude/worktrees/calm-owl"), Some("/repo"));
        assert_eq!(worktree_root_of("/repo/.claude/worktrees/calm-owl/"), Some("/repo"));

        // A repository of its own that merely lives below the segment.
        assert_eq!(worktree_root_of("/home/me/.claude/worktrees/proj/subrepo"), None);
        // A tree made inside a tree: no direct child of the outermost repo.
        assert_eq!(
            worktree_root_of("/repo/.claude/worktrees/caller/.claude/worktrees/mine"),
            None
        );
        assert_eq!(worktree_root_of("/repo/.claude/worktrees/"), None);
        assert_eq!(worktree_root_of("/repo"), None);
    }

    /// `worktree_path` writes backslashes on Windows, where the same repair
    /// must find the root rather than leave a session pointing at a tree that
    /// is gone.
    #[test]
    fn a_worktree_root_is_found_with_either_separator() {
        assert_eq!(worktree_root_of(r"C:\repo\.claude\worktrees\calm-owl"), Some(r"C:\repo"));
        assert_eq!(worktree_root_of(r"C:\repo\.claude\worktrees\calm-owl\"), Some(r"C:\repo"));
        assert_eq!(worktree_root_of(r"C:\repo\.claude\worktrees\proj\subrepo"), None);
        assert_eq!(
            worktree_root_of(r"C:\repo\.claude\worktrees\caller\.claude\worktrees\mine"),
            None
        );
        // git writes `/` even on Windows, so a path can carry either spelling.
        assert_eq!(worktree_root_of(r"C:\repo/.claude/worktrees/calm-owl"), Some(r"C:\repo"));
        // The outermost segment names the repo whichever spelling each carries.
        assert_eq!(worktree_root_of(r"C:\repo\.claude\worktrees\caller/.claude/worktrees/mine"), None);
    }

    /// The caller's worktree recorded as the project is usually a *live*
    /// session's checkout, so taking `project_path` at its word would put two
    /// sessions in one directory — the one thing a worktree per session exists
    /// to prevent. The repo above it is the answer even though the recorded
    /// project is right there on disk.
    #[test]
    fn a_repair_never_lands_in_another_sessions_worktree() {
        let mut items = vec![SessionIndexItem::new(
            "a",
            Harness::ClaudeCode,
            "/repo/.claude/worktrees/caller/.claude/worktrees/mine",
            "/repo/.claude/worktrees/caller",
            None,
            Some("worktree-mine"),
            "hi",
            ModelId::new("opus"),
            None,
            ApprovalPolicy::Auto,
            false,
            None,
        )];

        // The caller is still working in its own tree; only ours has gone.
        let on_disk = |dir: &str| dir == "/repo" || dir == "/repo/.claude/worktrees/caller";

        assert!(mark_relocated(&mut items, on_disk));
        assert_eq!(items[0].cwd, "/repo");
        assert_eq!(items[0].project_path, "/repo");
    }

    #[test]
    fn snapshot_flattens_index_fields_beside_events() {
        let item = SessionIndexItem::new(
            "a",
            Harness::ClaudeCode,
            "/p",
            "/p",
            None,
            Some("main"),
            "hi",
            ModelId::new("opus"),
            Some(Effort::High),
            ApprovalPolicy::Auto,
            false,
            None,
        );
        let json = serde_json::to_value(SessionSnapshot {
            index_item: item,
            events: vec![],
            older_before: None,
            lite: false,
        })
        .unwrap();

        assert_eq!(json["sessionId"], "a");
        assert_eq!(json["status"], "idle");
        assert!(json["events"].is_array());
        assert!(
            json.get("indexItem").is_none(),
            "must stay flat for the generated TS type"
        );
    }

    /// The two harnesses number subagents differently and one rule has to serve
    /// both. Claude Code restarts a subagent at 0 in this same log, so reading
    /// the last line reset a resumed session to 0 and every event after sorted
    /// above the whole history — the transcript looked like the reply had never
    /// arrived. Codex numbers its subagent lines through the main counter, so
    /// skipping them would hand the same `seq` out twice.
    #[test]
    fn resumes_past_a_subagent_that_settled_last() {
        let claude = concat!(
            r#"{"seq":41,"subagent":null,"payload":{"type":"turn_completed"}}"#,
            "\n",
            r#"{"seq":0,"subagent":{"id":"toolu_1","label":null},"payload":{"type":"subagent_completed"}}"#,
            "\n",
        );

        assert_eq!(max_seq(claude), Some(41));

        let codex = concat!(
            r#"{"seq":41,"subagent":null,"payload":{"type":"turn_completed"}}"#,
            "\n",
            r#"{"seq":42,"subagent":{"id":"t_1","label":null},"payload":{"type":"subagent_completed"}}"#,
            "\n",
        );

        assert_eq!(
            max_seq(codex),
            Some(42),
            "Codex numbers a subagent line through the main counter"
        );

        assert_eq!(max_seq(""), None);
    }
}

#[cfg(test)]
mod page_tests {
    use super::*;

    fn line(seq: u64, subagent: bool, payload: Value) -> String {
        let mut event = serde_json::json!({
            "id": format!("e{seq}"), "sessionId": "s", "harness": "claude_code",
            "seq": seq, "ts": "t", "turnId": null, "subagent": null, "payload": payload,
        });
        if subagent {
            event["subagent"] = serde_json::json!({ "id": "call", "label": null });
        }
        format!("{event}\n")
    }

    fn prompt(seq: u64, queued: bool) -> String {
        line(seq, false, serde_json::json!({
            "type": "user_message", "text": "hi \"type\":\"user_message\"", "images": [],
            "issues": [], "baseline": null, "queued": queued, "from": null, "cwd": null,
        }))
    }

    fn text(seq: u64, subagent: bool) -> String {
        line(seq, subagent, serde_json::json!({ "type": "assistant_text", "text": "x".repeat(40) }))
    }

    #[tokio::test]
    async fn finds_main_reply_across_chunks_after_torn_line() {
        let matches = |e: AgentEvent| {
            e.subagent.is_none() && matches!(e.payload, crate::events::AgentEventPayload::AssistantText { .. })
        };
        let mut log = std::io::Cursor::new(format!("{}{}", prompt(0, false), text(1, true)).into_bytes());
        let mut found = false;
        visit_events(&mut log, 7, br#""assistant_text""#, |e| {
            found = matches(e);
            !found
        })
        .await
        .unwrap();
        assert!(!found);

        let reply: AgentEvent = serde_json::from_str(&text(2, false)).unwrap();
        let reply = serde_json::to_string(&reply).unwrap().replace("assistant_text", r"assistant_\u0074ext");
        log.get_mut().extend_from_slice(br#"{"id":"interrupted"#);
        log.get_mut().extend_from_slice(reply.as_bytes());
        visit_events(&mut log, 7, br#""assistant_text""#, |e| {
            found = matches(e);
            !found
        })
        .await
        .unwrap();
        assert!(found);
    }

    /// A queued prompt and a subagent's prompt cut no turn, matching
    /// `buildTranscript`; neither does a prompt's text quoting the marker.
    #[test]
    fn cuts_where_the_transcript_does() {
        let lines = [
            prompt(0, false),
            text(1, false),
            prompt(2, true),
            line(3, true, serde_json::from_str::<Value>(&prompt(3, false)).unwrap()["payload"].clone()),
            prompt(4, false),
            text(5, false),
        ];
        let buf = lines.concat();
        let at = |i: usize| lines[..i].iter().map(String::len).sum::<usize>();

        let cut = |buf: &[u8], top, turns| page_cut(buf, top, turns, usize::MAX);
        assert_eq!(cut(buf.as_bytes(), true, 1), Some(at(4)));
        assert_eq!(cut(buf.as_bytes(), true, 2), Some(0));
        assert_eq!(cut(buf.as_bytes(), true, 3), Some(0), "fewer turns than asked: the whole file");
        // Not the top of the file, so the first line may be a fragment.
        assert_eq!(cut(&buf.as_bytes()[1..], false, 2), None);
    }

    /// Load more's pages: newest first, about `limit` pictures each, opening on
    /// a turn, and carrying no line without one.
    #[tokio::test]
    async fn pages_attachments_back() {
        let shot = |seq: u64| {
            line(seq, false, serde_json::json!({
                "type": "user_message", "text": "look", "images": [{"path": format!("/p/{seq}.png"), "url": null, "mimeType": null}],
                "issues": [], "baseline": null, "queued": false, "from": null, "cwd": null,
            }))
        };
        // Turns 0..6, a picture on each even one; every turn has a reply.
        let log: String = (0..6u64)
            .flat_map(|t| [if t % 2 == 0 { shot(t * 2) } else { prompt(t * 2, false) }, text(t * 2 + 1, false)])
            .collect();
        let mut file = std::io::Cursor::new(log.clone().into_bytes());
        let paths = |page: &SessionPage| page.events.iter().map(|e| e.seq).collect::<Vec<_>>();

        let first = read_attachments(&mut file, log.len() as u64, 2, 7).await.unwrap();
        assert_eq!(paths(&first), [4, 8]);
        let second = read_attachments(&mut file, first.older_before.unwrap(), 2, 7).await.unwrap();
        assert_eq!((paths(&second), second.older_before), (vec![0], None));
    }

    /// Pages walked back from the end, through chunks far smaller than a line,
    /// put the whole log back together in order and stop at the top.
    #[tokio::test]
    async fn pages_back_to_the_first_prompt() {
        let log: String = (0..5u64).flat_map(|t| [prompt(t * 2, false), text(t * 2 + 1, t == 2)]).collect();
        let mut file = std::io::Cursor::new(log.clone().into_bytes());

        let mut seqs = Vec::new();
        let mut end = log.len() as u64;
        let mut pages = 0;
        loop {
            let page = read_page("s", &mut file, end, 2, 7, PAGE_BYTES).await.unwrap();
            pages += 1;
            let mut these: Vec<u64> = page.events.iter().map(|e| e.seq).collect();
            these.extend(seqs);
            seqs = these;
            match page.older_before {
                Some(before) => end = before,
                None => break,
            }
        }

        assert_eq!(pages, 3);
        assert_eq!(seqs, (0..10).collect::<Vec<_>>());
    }

    /// #204: a page holds no more than its byte budget, whatever its turn
    /// count asks. Whole turns where they fit; a turn larger than a page is
    /// cut at a line and read on in the page above. Walked back to the top,
    /// the pages are the log in order, nothing missing and nothing twice.
    #[tokio::test]
    async fn pages_stay_within_their_budget() {
        // A short turn, one forty times its size, and a short newest one.
        let mut log = vec![prompt(0, false), text(1, false)];
        log.push(prompt(2, false));
        log.extend((3..43).map(|seq| text(seq, false)));
        log.extend([prompt(43, false), text(44, false)]);
        let log = log.concat();
        let budget = 10 * text(0, false).len();

        let walk = |budget: usize| {
            let log = log.clone();
            async move {
                let mut file = std::io::Cursor::new(log.clone().into_bytes());
                let (mut seqs, mut pages, mut end) = (Vec::new(), Vec::new(), log.len() as u64);
                loop {
                    let page = read_page("s", &mut file, end, 8, 7, budget).await.unwrap();
                    let begins = page.older_before.unwrap_or(0);
                    pages.push((page.events[0].seq, (end - begins) as usize, page.events.len()));
                    seqs.splice(0..0, page.events.iter().map(|e| e.seq));
                    match page.older_before {
                        Some(before) => end = before,
                        None => break (seqs, pages),
                    }
                }
            }
        };

        let (seqs, pages) = walk(budget).await;
        assert_eq!(seqs, (0..45).collect::<Vec<_>>());
        assert_eq!(pages[0].0, 43, "the newest turn alone: the one above it does not fit");
        assert!(pages.len() > 4, "the long turn took several pages: {pages:?}");
        assert!(pages.iter().all(|&(_, bytes, _)| bytes <= budget), "{pages:?}");
        // A line larger than the budget still goes, alone.
        let (seqs, pages) = walk(1).await;
        assert_eq!(seqs, (0..45).collect::<Vec<_>>());
        assert!(pages.iter().all(|&(_, _, events)| events == 1));
        // A budget the log fits in reads it as before.
        assert_eq!(walk(usize::MAX).await.1.len(), 1);
    }

    /// #204: a catch-up read past its budget answers nothing, and the client
    /// pages the tail back to its copy instead.
    #[tokio::test]
    async fn a_long_catch_up_is_paged_instead() {
        let log: String = (0..20u64).map(|seq| text(seq, false)).collect();
        let held = HashSet::from(["e0".to_string()]);
        let since = |budget| {
            let mut file = std::io::Cursor::new(log.clone().into_bytes());
            let held = held.clone();
            let end = log.len() as u64;
            async move { since_in("s", &mut file, end, &held, 7, budget).await.unwrap().map(|events| events.len()) }
        };
        assert_eq!(since(log.len()).await, Some(19));
        assert_eq!(since(log.len() / 2).await, None);
    }

    /// A kept copy gets back what follows the newest event it holds, whatever
    /// older ids it also names, and nothing where none of them were logged.
    #[tokio::test]
    async fn reads_only_what_follows_the_newest_held_event() {
        let events: Vec<String> = (0..6u64).map(|t| prompt(t, false)).collect();
        let log: String = events.concat();
        let id = |line: &str| serde_json::from_str::<Value>(line).unwrap()["id"].as_str().unwrap().to_owned();
        let since = |held: &[String]| {
            let mut file = std::io::Cursor::new(log.clone().into_bytes());
            let held: HashSet<String> = held.iter().cloned().collect();
            let len = log.len() as u64;
            async move {
                read_back("s", &mut file, len, 7, |buf, top| after_held(buf, top, &held))
                    .await
                    .unwrap()
                    .map(|(events, _)| events.iter().map(|e| e.seq).collect::<Vec<_>>())
            }
        };

        assert_eq!(since(&[id(&events[1]), id(&events[3]), "unlogged".into()]).await, Some(vec![4, 5]));
        assert_eq!(since(&[id(&events[5])]).await, Some(vec![]));
        assert_eq!(since(&["unlogged".into()]).await, None);
    }

    /// A log as a server killed mid-append leaves it: a line cut off with the
    /// next event glued on, one cut inside a character, and a fragment at the
    /// end. Every reader keeps each whole event, glued ones included.
    #[tokio::test]
    async fn torn_lines_cost_only_themselves() {
        // `json!` sorts keys; the log is written in field order, `id` first.
        let real = |line: String| {
            let event: AgentEvent = serde_json::from_str(&line).unwrap();
            format!("{}\n", serde_json::to_string(&event).unwrap())
        };
        let prompt = |seq| real(prompt(seq, false));
        let text = |seq| real(text(seq, false));
        let torn = |line: String, at: usize| line[..at].as_bytes().to_vec();
        let cut_prompt = prompt(2);
        let cut_prompt = torn(cut_prompt.clone(), cut_prompt.find(r#""subagent":null"#).unwrap() + 15);
        let wide = real(line(5, false, serde_json::json!({ "type": "assistant_text", "text": "é ✓ done" })));
        let mut cut_wide = wide.as_bytes()[..wide.find('✓').unwrap() + 1].to_vec();
        let tail = text(8);
        let log: Vec<u8> = [
            prompt(0).into_bytes(),
            text(1).into_bytes(),
            cut_prompt,
            text(3).into_bytes(),
            prompt(4).into_bytes(),
            {
                cut_wide.extend(prompt(6).into_bytes());
                cut_wide
            },
            text(7).into_bytes(),
            torn(tail.clone(), tail.len() / 2),
        ]
        .concat();
        let seqs = |events: &[AgentEvent]| events.iter().map(|e| e.seq).collect::<Vec<_>>();

        assert_eq!(seqs(&parse_log("s", &log)), [0, 1, 3, 4, 6, 7]);
        assert_eq!(max_seq_of(&log[..]).unwrap(), Some(7));

        let mut file = std::io::Cursor::new(log.clone());
        let page = read_page("s", &mut file, log.len() as u64, 1, 7, PAGE_BYTES).await.unwrap();
        assert_eq!(seqs(&page.events), [6, 7], "the glued prompt opens a turn");
        let page = read_page("s", &mut file, page.older_before.unwrap(), 2, 7, PAGE_BYTES).await.unwrap();
        assert_eq!((seqs(&page.events), page.older_before), (vec![0, 1, 3, 4], None));

        let held = HashSet::from(["e3".to_string()]);
        let since = read_back("s", &mut file, log.len() as u64, 7, |buf, top| after_held(buf, top, &held)).await;
        assert_eq!(seqs(&since.unwrap().unwrap().0), [4, 6, 7]);
    }
}

#[cfg(test)]
mod inbox_tests {
    use super::*;
    use crate::events::ImageRef;
    use crate::harness::Harness;

    fn event(payload: AgentEventPayload) -> AgentEvent {
        AgentEvent::mint("s".into(), Harness::ClaudeCode, 0, None, None, payload)
    }

    fn typed(text: &str) -> AgentEvent {
        user(text, None, false, 0)
    }

    fn user(text: &str, from: Option<&str>, kickoff: bool, images: usize) -> AgentEvent {
        event(AgentEventPayload::UserMessage {
            text: text.into(),
            images: vec![ImageRef { path: Some("/a.png".into()), url: None, mime_type: None }; images],
            issues: vec![],
            baseline: None,
            queued: false,
            from: from.map(|title| serde_json::from_value(serde_json::json!({"sessionId": "t", "title": title})).unwrap()),
            cwd: None,
            kickoff,
        })
    }

    fn reply(text: &str) -> AgentEvent {
        event(AgentEventPayload::AssistantText { block: None, text: text.into() })
    }

    fn reaction(on: &AgentEvent, emoji: &str, by_user: bool) -> AgentEvent {
        event(AgentEventPayload::Reaction { message_id: on.id.clone(), emoji: emoji.into(), by_user })
    }

    fn inbox_line_of(events: &[AgentEvent]) -> (Option<String>, u32) {
        let tail = tail_of(events);
        (tail.line, tail.since)
    }

    #[test]
    fn the_reply_reads_on_past_the_readers_message_and_the_line_does_not() {
        let events = [typed("hi"), reply("Hello"), typed("and now?")];
        let tail = tail_of(&events);
        assert_eq!(tail, Tail { reply: Some("Hello".into()), line: Some("You: and now?".into()), since: 0 });
    }

    #[test]
    fn an_open_cloud_sign_in_card_is_the_line_until_it_closes() {
        let task = crate::events::SecretTask {
            session_id: "t".into(),
            title: "Redo the settings cards".into(),
            machine: "cloud-1".into(),
            machine_id: "m".into(),
            request_id: "r".into(),
        };
        let asked = event(AgentEventPayload::AgentSignInRequested { request_id: "c".into(), harness: Harness::ClaudeCode, task: task.clone() });
        let events = [typed("Redo them on Cloud"), reply("On it."), asked.clone()];
        assert_eq!(inbox_line_of(&events).0.as_deref(), Some("Sign in to Claude"));
        let closed = event(AgentEventPayload::AgentSignInAnswered {
            request_id: "c".into(),
            harness: Harness::ClaudeCode,
            outcome: crate::events::SignInOutcome::Started,
            task,
        });
        assert_eq!(inbox_line_of(&[typed("Redo them on Cloud"), reply("On it."), asked, closed]).0.as_deref(), Some("On it."));
    }

    #[test]
    fn the_readers_own_words_keep_their_marks() {
        assert_eq!(inbox_line_of(&[typed("2*3 is 6")]).0.as_deref(), Some("You: 2*3 is 6"));
        assert_eq!(inbox_line_of(&[typed("```\nls -la\n```")]).0.as_deref(), Some("You: ``` ls -la ```"));
    }

    #[test]
    fn a_reply_loses_its_markdown() {
        let said = "## Done\n**Merged** — see [the PR](https://x/1) and `parse_args`, #908.\n\n```rust\nfn x() {}\n```\n> quoted";
        assert_eq!(
            inbox_line_of(&[typed("go"), reply(said)]).0.as_deref(),
            Some("Done Merged — see the PR and parse_args, #908. quoted")
        );
        // An unclosed fence keeps its words; `[` with no link stays.
        assert_eq!(plain("```sh\nmake [all]"), "sh make [all]");
    }

    /// Agents name issues, PRs and tickets as links (`harness/links.md`), so the
    /// inbox line reads their labels, a label's `#` kept even at a line's start.
    #[test]
    fn an_issue_link_reads_as_its_label() {
        let said = "[#84](https://github.com/acme/android/pull/84) is blocked.\nSo are [Android #84](https://github.com/acme/android/pull/84) and [PLO-637 App Attest](https://linear.app/acme/issue/PLO-637/app-attest).";
        assert_eq!(plain(said), "#84 is blocked. So are Android #84 and PLO-637 App Attest.");
    }

    #[test]
    fn a_quote_keeps_a_word_that_ends_at_the_cap() {
        let asked = typed("one two three four five six seven eights nine");
        let events = [asked.clone(), reaction(&asked, "👍", false)];
        assert_eq!(
            inbox_line_of(&events).0.as_deref(),
            Some("Reacted 👍 to \"one two three four five six seven eights…\"")
        );
    }

    #[test]
    fn a_cut_never_splits_an_emoji() {
        assert_eq!(cut("👨‍👩‍👧 family", 1), "👨‍👩‍👧…");
        assert_eq!(cut("🇳🇵🇳🇵🇳🇵", 2), "🇳🇵🇳🇵…");
        assert_eq!(cut("short", 40), "short");
    }

    /// A message with nothing to show — a lone zero-width space, no images —
    /// is no line, and nor is a reaction on one; the walk reads on past both.
    #[test]
    fn a_message_showing_nothing_is_read_past() {
        let blank = typed(" \u{200B} ");
        assert_eq!(inbox_line_of(&[reply("Hello"), blank.clone()]), (Some("Hello".into()), 0));
        let events = [reply("Hi"), blank.clone(), reaction(&blank, "👍", false)];
        assert_eq!(inbox_line_of(&events), (Some("Hi".into()), 0));
    }

    #[test]
    fn the_readers_own_message_is_the_line_once_it_is_newest() {
        let events = [reply("Hello"), typed("fix the\n  build   please")];
        assert_eq!(inbox_line_of(&events), (Some("You: fix the build please".into()), 0));
    }

    #[test]
    fn the_bots_reply_is_the_line_once_it_answers() {
        let events = [typed("hi"), reply("one"), reply("two")];
        assert_eq!(inbox_line_of(&events), (Some("two".into()), 2));
    }

    #[test]
    fn a_reaction_in_place_of_a_reply_quotes_the_message_it_is_on() {
        let asked = typed("thanks, that looks great to me and I will merge it after lunch today");
        let events = [reply("Done"), asked.clone(), reaction(&asked, "👍", false)];
        assert_eq!(
            inbox_line_of(&events),
            (Some("Reacted 👍 to \"thanks, that looks great to me and I…\"".into()), 0)
        );
    }

    #[test]
    fn a_reply_after_the_reaction_wins() {
        let asked = typed("ok");
        let events = [asked.clone(), reaction(&asked, "👀", false), reply("On it")];
        assert_eq!(inbox_line_of(&events), (Some("On it".into()), 1));
    }

    /// 👀 turning into ✅ once the work is done lands after the bot's reply,
    /// and must not hide it: the reply is the newest thing the bot said.
    #[test]
    fn a_reaction_after_a_reply_leaves_the_reply_as_the_line() {
        let asked = typed("fix the build");
        let events = [
            asked.clone(),
            reaction(&asked, "👀", false),
            reply("Fixed, PR is up"),
            reaction(&asked, "✅", false),
        ];
        assert_eq!(inbox_line_of(&events), (Some("Fixed, PR is up".into()), 1));
    }

    #[test]
    fn a_reaction_on_a_message_out_of_the_page_still_says_what_it_is() {
        let gone = typed("old");
        let events = [reaction(&gone, "✅", false)];
        assert_eq!(inbox_line_of(&events).0.as_deref(), Some("Reacted ✅ to your message"));
    }

    #[test]
    fn images_alone_are_named() {
        let pic = user("", None, false, 1);
        assert_eq!(inbox_line_of(&[pic.clone()]).0.as_deref(), Some("You: Image"));
        let reacted = [pic.clone(), reaction(&pic, "❤️", false)];
        assert_eq!(inbox_line_of(&reacted).0.as_deref(), Some("Reacted ❤️ to an image"));
        assert_eq!(inbox_line_of(&[user(" ", None, false, 3)]).0.as_deref(), Some("You: 3 images"));
    }

    /// A kickoff (the note telling the bot of the reader's reaction, Wain's
    /// own prompts), a task's report and the reader's own reaction are no one's line.
    #[test]
    fn hidden_notes_are_read_past() {
        let said = reply("Here is the plan");
        let events = [
            typed("plan it"),
            said.clone(),
            reaction(&said, "❤️", true),
            user("The user reacted ❤️ (love) to your message", None, true, 0),
            user("Task finished", Some("fix-build"), false, 0),
        ];
        assert_eq!(inbox_line_of(&events), (Some("Here is the plan".into()), 1));
    }

    #[test]
    fn a_reviews_turn_is_read_past() {
        let events = [
            typed("hi"),
            reply("Hello"),
            user(&format!("{} look back", crate::bots::learn::REVIEW), None, true, 0),
            reply("I learned nothing"),
        ];
        assert_eq!(inbox_line_of(&events), (Some("Hello".into()), 1));
    }
}
