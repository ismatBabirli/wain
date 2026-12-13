//! Retention and storage cleanup for Wain-created worktrees and their caches.
//!
//! The scope is deliberately narrow: only direct children of
//! `<attached project>/.claude/worktrees/`, and only the cache directories
//! inside them. Anything else on the disk is somebody else's.
//!
//! Safety is the point of this module, not a filter on the end. A worktree is
//! removable only when every check answers, and a check that cannot run keeps
//! the tree. Age alone never makes anything eligible.

use std::{
    collections::BTreeSet,
    ffi::OsString,
    future::Future,
    hash::{DefaultHasher, Hash, Hasher},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, LazyLock, OnceLock, atomic::{AtomicBool, Ordering}},
    time::{Duration, SystemTime},
};

use anyhow::Result;
use serde::{Deserialize, Serialize};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin},
    sync::{watch, Mutex, MutexGuard},
};
use ts_rs::TS;

use crate::{
    git,
    settings::{self, AppSettings},
    store::{self, SessionIndexItem, SessionStatus},
};

/// What automatic cleanup keeps an unused worktree for. The issue's default;
/// any positive whole number is accepted, 29 included.
pub const DEFAULT_RETENTION_DAYS: u32 = 30;

/// How often the automatic pass looks again once it has started.
const AUTO_EVERY: Duration = Duration::from_secs(6 * 60 * 60);
/// A first pass waits a little, so it never competes with launch.
const AUTO_FIRST: Duration = Duration::from_secs(60);
const SCAN_EVERY: Duration = Duration::from_secs(12 * 60 * 60);
const REMOVAL_GRACE: Duration = Duration::from_secs(5);
const REMOVAL_REAP: Duration = Duration::from_secs(2);

/// Cache directories that can always be rebuilt. Only these names, inside a
/// Wain worktree, so an unrelated `target/` somewhere else is out of reach.
const CACHE_DIRS: &[&str] = &["target", "node_modules", ".next", "dist", ".gradle", "Pods", ".turbo"];

/// A cap on the size walk, so a pathological tree cannot hold the scan for
/// minutes. Reaching it leaves the estimate a lower bound, which is honest.
const MAX_WALK_ENTRIES: usize = 400_000;

/// The cleanup policy, stored in `settings.json` because the server acts on it
/// without a webview.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct CleanupSettings {
    /// Opt-in, and off unless turned on.
    pub auto: bool,
    /// Days since last use. Always at least one once saved.
    pub retention_days: u32,
}

impl Default for CleanupSettings {
    fn default() -> Self {
        Self { auto: false, retention_days: DEFAULT_RETENTION_DAYS }
    }
}

impl CleanupSettings {
    /// A stored value this build can act on: zero reads as the default rather
    /// than deleting everything the first moment automatic cleanup runs.
    pub(crate) fn usable(self) -> Self {
        Self {
            auto: self.auto,
            retention_days: if self.retention_days == 0 { DEFAULT_RETENTION_DAYS } else { self.retention_days },
        }
    }
}

/// What one preview row is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub enum CleanupKind {
    /// A worktree Wain's agent created.
    Worktree,
    /// A rebuildable directory inside one.
    BuildCache,
}

/// One row of the preview: what it is, where, how big, and why it can or
/// cannot go.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct CleanupItem {
    /// Stable across scans, and the only thing a client may send back.
    pub id: String,
    pub kind: CleanupKind,
    /// The attached project the worktree belongs to.
    pub project: String,
    /// The worktree's own name, or the cache directory's.
    pub name: String,
    pub path: String,
    pub size_bytes: u64,
    /// Worktree bytes including the caches listed separately.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub inclusive_size_bytes: Option<u64>,
    pub size_unavailable: bool,
    pub identity_token: Option<String>,
    pub tool: Option<String>,
    /// RFC3339, from the worktree's mtime. Absent where it could not be read.
    pub last_used: Option<String>,
    /// Every safety check passed, so it may be removed now.
    pub removable: bool,
    /// Removable and past the retention period, which is what automatic
    /// cleanup takes. A manually picked row need not be expired.
    pub expired: bool,
    /// Why it can go, or exactly which check is keeping it.
    pub reason: String,
    #[serde(skip)]
    #[ts(skip)]
    identity: Option<DirectoryIdentity>,
}

/// Everything one scan found on this machine.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct CleanupPreview {
    /// The machine the files are on, so a phone knows what it is managing.
    pub machine: String,
    pub scanned_at: String,
    /// Binds a confirmation to the snapshot issued by this host process.
    pub generation: String,
    pub settings: CleanupSettings,
    pub items: Vec<CleanupItem>,
    /// Sum of every row cleanup would really take now.
    pub reclaimable_bytes: u64,
    /// Sum of every row, kept or not.
    pub total_bytes: u64,
    /// Why nothing is offered, where the scan could not judge the machine
    /// (an unreadable session index). `None` on an ordinary scan.
    pub note: Option<String>,
}

/// The owner host's current attempt and most recent completed scan.
#[derive(Serialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct CleanupScanStatus {
    pub settings: CleanupSettings,
    pub scanning: bool,
    pub review_available: bool,
    pub error: Option<String>,
    pub preview: Option<CleanupPreview>,
}

#[derive(Clone, Default)]
struct ScanState {
    scanning: bool,
    error: Option<String>,
    preview: Option<Arc<CleanupPreview>>,
    invalidated: bool,
}

struct Scans {
    state: watch::Sender<ScanState>,
    cache: OnceLock<PathBuf>,
    // Publish the scan under the same lock used to validate and remove its rows.
    files: Mutex<()>,
    removals: Mutex<()>,
    stopping: AtomicBool,
    abort_removal: watch::Sender<bool>,
}

static SCANS: LazyLock<Arc<Scans>> = LazyLock::new(|| Arc::new(Scans::new()));

impl Scans {
    fn new() -> Self {
        Self {
            state: watch::Sender::new(ScanState::default()),
            cache: OnceLock::new(),
            files: Mutex::new(()),
            removals: Mutex::new(()),
            stopping: AtomicBool::new(false),
            abort_removal: watch::Sender::new(false),
        }
    }

    fn start(
        self: &Arc<Self>,
        scan: impl Future<Output = Result<CleanupPreview>> + Send + 'static,
    ) -> watch::Receiver<ScanState> {
        let receiver = self.state.subscribe();
        let started = self.state.send_if_modified(|s| {
            if s.scanning {
                return false;
            }
            s.scanning = true;
            s.error = None;
            true
        });
        if started {
            let scans = self.clone();
            tokio::spawn(async move {
                let _files = scans.files.lock().await;
                let result = scan.await;
                if let (Ok(preview), Some(path)) = (&result, scans.cache.get()) {
                    if let Err(error) = save_snapshot(path, preview).await {
                        eprintln!("Could not save the storage scan: {error:#}");
                    }
                }
                scans.state.send_modify(|s| {
                    s.scanning = false;
                    match result {
                        Ok(preview) => {
                            s.preview = Some(Arc::new(preview));
                            s.invalidated = false;
                        }
                        Err(error) => s.error = Some(error.to_string()),
                    }
                });
            });
        }
        receiver
    }

    fn request(self: &Arc<Self>) -> watch::Receiver<ScanState> {
        self.start(async { scan_with(cleanup_settings().await, SystemTime::now()).await })
    }

    fn begin_removal(&self) -> Result<MutexGuard<'_, ()>> {
        let removal = self.removals.try_lock().map_err(|_| anyhow::anyhow!("Cleanup is already running"))?;
        anyhow::ensure!(!self.stopping.load(Ordering::Acquire), "Wain is shutting down");
        Ok(removal)
    }

    async fn stop_removals(&self) {
        self.stopping.store(true, Ordering::Release);
        if tokio::time::timeout(REMOVAL_GRACE, self.removals.lock()).await.is_err() {
            self.abort_removal.send_replace(true);
            let _active = tokio::time::timeout(REMOVAL_REAP, self.removals.lock()).await;
        }
    }

    async fn removal_cancelled(&self) {
        let mut abort = self.abort_removal.subscribe();
        let _ = abort.wait_for(|requested| *requested).await;
    }
}

/// Lets the current removal release its Git transaction before the process exits.
pub async fn stop_removals() {
    SCANS.stop_removals().await;
}

async fn save_snapshot(path: &Path, preview: &CleanupPreview) -> Result<()> {
    store::write_atomic(path, serde_json::to_vec(preview)?).await
}

async fn load_snapshot(path: &Path) -> Option<CleanupPreview> {
    let mut preview: CleanupPreview = store::read_json(path).await.ok().flatten()?;
    // Only a scan from this process can authorize removal.
    preview.generation.clear();
    Some(preview)
}

async fn completed(mut scan: watch::Receiver<ScanState>) -> ScanState {
    scan.wait_for(|s| !s.scanning).await
        .map(|state| state.clone()).unwrap_or_default()
}

async fn schedule_scans(every: Duration, mut request: impl FnMut()) {
    let mut timer = tokio::time::interval(every);
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        timer.tick().await;
        request();
    }
}

/// One thing that really went.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct CleanupRemoved {
    pub id: String,
    pub name: String,
    pub size_bytes: u64,
}

/// One thing asked for that stayed, and why.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct CleanupSkipped {
    pub id: String,
    pub name: String,
    pub reason: String,
}

/// What a cleanup pass did, drawn under the page.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct CleanupReport {
    pub removed: Vec<CleanupRemoved>,
    pub skipped: Vec<CleanupSkipped>,
    pub freed_bytes: u64,
}

impl CleanupReport {
    fn empty() -> Self {
        Self { removed: Vec::new(), skipped: Vec::new(), freed_bytes: 0 }
    }
}

/// The saved policy. Read-only for a client that only wants to draw it.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn cleanup_settings() -> CleanupSettings {
    settings::read().await.cleanup.usable()
}

/// Saves the policy. A retention of zero is refused rather than clamped: the
/// field says any positive whole number, and silently changing what was typed
/// is how a reader ends up trusting a number nothing uses.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn set_cleanup_settings(auto: bool, retention_days: u32) -> Result<CleanupSettings, crate::Fail> {
    if retention_days == 0 {
        return Err(anyhow::anyhow!("Keep worktrees for at least one day").into());
    }
    let next = CleanupSettings { auto, retention_days };
    let previous = cleanup_settings().await;
    let saved = settings::update(|s| s.cleanup = next).await?;
    if previous.retention_days != retention_days {
        let running = SCANS.request();
        tokio::spawn(async move {
            let state = completed(running).await;
            if let Some(preview) = state.preview.filter(|_| state.error.is_none()) {
                if preview.settings.retention_days != cleanup_settings().await.retention_days {
                    SCANS.request();
                }
            }
        });
    }
    Ok(saved.cleanup)
}

/// Reads the last completed result and optionally starts or joins a refresh.
pub async fn cleanup_scan_status(refresh: Option<bool>) -> CleanupScanStatus {
    if refresh == Some(true) {
        SCANS.request();
    }
    let settings = cleanup_settings().await;
    let state = SCANS.state.borrow();
    CleanupScanStatus {
        settings,
        scanning: state.scanning,
        review_available: !state.scanning && !state.invalidated && state.preview.is_some()
            && !SCANS.stopping.load(Ordering::Acquire),
        error: state.error.clone(),
        preview: state.preview.as_deref().cloned(),
    }
}

/// Older clients wait for the same read-only scan and receive the original reply shape.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn scan_cleanup() -> CleanupPreview {
    let state = completed(SCANS.request()).await;
    if state.error.is_none() {
        if let Some(preview) = state.preview {
            return (*preview).clone();
        }
    }
    CleanupPreview {
        machine: machine_name(),
        scanned_at: chrono::Local::now().to_rfc3339(),
        generation: String::new(),
        settings: cleanup_settings().await,
        items: Vec::new(),
        reclaimable_bytes: 0,
        total_bytes: 0,
        note: state.error,
    }
}

/// Only confirmed IDs in an owner-issued snapshot reach the final safety checks.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn confirm_cleanup(ids: Vec<String>, generation: String) -> Result<CleanupReport, crate::Fail> {
    let _files = SCANS.files.try_lock()
        .map_err(|_| anyhow::anyhow!("Storage is busy. Review cleanup again after it finishes."))?;
    let _removal = SCANS.begin_removal()?;
    let preview = confirmed_preview(&SCANS.state.borrow(), Some(&generation))?;
    let report = clean_items(&preview.items, &ids, false).await;
    rescan_after_cleanup(&report);
    Ok(report)
}

fn confirmed_preview(state: &ScanState, generation: Option<&str>) -> Result<Arc<CleanupPreview>> {
    state.preview.as_ref().filter(|preview| {
        !state.scanning && !state.invalidated && !preview.generation.is_empty() && (match generation {
            Some(generation) => preview.generation == generation,
            None => state.error.is_none(),
        })
    }).cloned().ok_or_else(|| anyhow::anyhow!("Storage results changed. Refresh and review cleanup again."))
}

fn rescan_after_cleanup(report: &CleanupReport) {
    if !report.removed.is_empty() {
        SCANS.state.send_modify(|s| s.invalidated = true);
        if !SCANS.stopping.load(Ordering::Acquire) {
            SCANS.request();
        }
    }
}

/// Starts the read-only schedule and the separate, opt-in retention pass.
pub async fn start(sink: crate::sink::Sink, home: &Path) {
    let path = home.join("storage-scan.json");
    if let Some(preview) = load_snapshot(&path).await {
        SCANS.state.send_modify(|state| {
            state.preview = Some(Arc::new(preview));
            state.invalidated = true;
        });
    }
    let _ = SCANS.cache.set(path);
    tokio::spawn(schedule_scans(SCAN_EVERY, || { SCANS.request(); }));
    tokio::spawn(async move {
        tokio::time::sleep(AUTO_FIRST).await;
        loop {
            if let Some(report) = auto_pass().await {
                let _ = sink.emit("cleanup_ran", &report);
            }
            tokio::time::sleep(AUTO_EVERY).await;
        }
    });
}

/// One automatic pass, `None` where the switch is off or nothing was old
/// enough. Only expired rows are taken, and `expired` already required every
/// safety check.
pub async fn auto_pass() -> Option<CleanupReport> {
    if !cleanup_settings().await.auto {
        return None;
    }
    completed(SCANS.request()).await;
    let _files = SCANS.files.lock().await;
    let _removal = SCANS.begin_removal().ok()?;
    let preview = confirmed_preview(&SCANS.state.borrow(), None).ok()?;
    // Worktrees only: a cache is rebuilt when a person asks for it, never by
    // the clock.
    let ids: Vec<String> = preview
        .items
        .iter()
        .filter(|i| i.kind == CleanupKind::Worktree && i.expired)
        .map(|i| i.id.clone())
        .collect();
    if ids.is_empty() {
        return None;
    }
    let report = clean_items(&preview.items, &ids, true).await;
    rescan_after_cleanup(&report);
    Some(report)
}

/// The scan proper, split off so tests can drive it with a fixed clock.
async fn scan_with(policy: CleanupSettings, now: SystemTime) -> Result<CleanupPreview> {
    let machine = machine_name();
    let projects = crate::projects::read_projects().await
        .map_err(|e| anyhow::anyhow!("The project list could not be read: {e:?}"))?;
    let sessions = cleanup_sessions().await?;

    let mut items = Vec::new();
    for project in &projects {
        let dir = git::worktrees_dir(Path::new(&project.path));
        let mut entries = match tokio::fs::read_dir(&dir).await {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        while let Some(entry) = entries.next_entry().await? {
            if !entry.file_type().await?.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path().to_string_lossy().into_owned();
            let tree = scan_tree(&project.path, &name, &path, &sessions, policy, now).await;
            items.extend(tree);
        }
    }

    items.sort_by(|a, b| a.kind.cmp(&b.kind).then_with(|| a.name.cmp(&b.name)).then_with(|| a.path.cmp(&b.path)));
    let reclaimable_bytes = estimate_bytes(items.iter().filter(|i| taken_now(i)));
    let total_bytes = estimate_bytes(items.iter());

    Ok(CleanupPreview {
        machine,
        scanned_at: chrono::Local::now().to_rfc3339(),
        generation: uuid::Uuid::now_v7().to_string(),
        settings: policy,
        items,
        reclaimable_bytes,
        total_bytes,
        note: None,
    })
}

async fn cleanup_sessions() -> Result<Vec<SessionIndexItem>> {
    // Both sides of the settled split: an archived session is still resumable.
    let mut sessions: Vec<SessionIndexItem> = Vec::new();
    for archived in [false, true] {
        sessions.extend(store::list_session_index_items(archived).await
            .map_err(|_| anyhow::anyhow!("The session list could not be read, so cleanup is paused on this machine"))?);
    }
    Ok(sessions)
}

fn estimate_bytes<'a>(items: impl Iterator<Item = &'a CleanupItem> + Clone) -> u64 {
    let trees: std::collections::HashSet<_> = items.clone()
        .filter(|i| i.inclusive_size_bytes.is_some()).map(|i| Path::new(&i.path)).collect();
    items.filter(|i| i.kind != CleanupKind::BuildCache
        || !Path::new(&i.path).parent().is_some_and(|p| trees.contains(p)))
        .map(|i| i.inclusive_size_bytes.unwrap_or(i.size_bytes)).sum()
}

/// The one eligibility rule, shared by the preview's total and the cleanup
/// itself: a worktree needs both age and safety, a cache only safety.
fn taken_now(item: &CleanupItem) -> bool {
    match item.kind {
        CleanupKind::Worktree => item.expired,
        CleanupKind::BuildCache => item.removable,
    }
}

/// What git says about one worktree, read with commands that are allowed to
/// fail. A failure leaves `readable` false, which keeps the tree: every probe
/// below used to collapse into zero, and zero is the answer "clean".
struct Reading {
    exists: bool,
    registered: bool,
    /// An explicit or session lock protects the checkout until Git unlocks it.
    blocked_by: Option<String>,
    changed: u32,
    unpushed: u32,
    head: String,
    readable: bool,
}

/// Storage safety checks must finish without waiting on repository hooks or monitors.
fn storage_git(cwd: &Path) -> Result<tokio::process::Command> {
    // Git cannot find a hook under a regular file. This also works on Windows.
    let mut hooks = OsString::from("core.hooksPath=");
    hooks.push(std::env::current_exe()?);
    let mut command = tokio::process::Command::new("git");
    command.arg("-C").arg(cwd).arg("-c").arg(hooks)
        .args(["-c", "core.fsmonitor=false"]).env("GIT_TERMINAL_PROMPT", "0");
    Ok(command)
}

async fn git_out(cwd: &Path, args: &[&str]) -> Result<String> {
    let out = storage_git(cwd)?
        .args(args)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .kill_on_drop(true)
        .output()
        .await?;
    if !out.status.success() {
        anyhow::bail!("git {} failed: {}", args.join(" "), String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// Git's configured hooks are independent of its hook directory.
async fn configured_hook_overrides(cwd: &Path) -> Result<BTreeSet<String>> {
    let output = storage_git(cwd)?.args(["config", "--includes", "--null", "--name-only", "--get-regexp", r"^hook\..*\.command$"])
        // Only the config subcommand honors GIT_CONFIG. Discover the transaction's real config.
        .env_remove("GIT_CONFIG")
        .kill_on_drop(true).output().await?;
    if output.status.code() == Some(1) && output.stdout.is_empty() && output.stderr.is_empty() {
        return Ok(BTreeSet::new());
    }
    anyhow::ensure!(output.status.success(), "Could not check the repository's configured hooks");
    String::from_utf8(output.stdout)?.split_terminator('\0').map(|key| {
        let hook = key.strip_suffix(".command").filter(|name| name.starts_with("hook.") && !name.contains('='))
            .ok_or_else(|| anyhow::anyhow!("Could not disable a configured repository hook"))?;
        Ok(format!("{hook}.enabled=false"))
    }).collect()
}

#[derive(Default)]
struct WorktreeRecord {
    path: PathBuf,
    head: String,
    branch: Option<String>,
    lock: Option<String>,
}

/// Git's checked-out refs and locks from the same worktree listing.
fn worktree_records(porcelain: &str) -> Vec<WorktreeRecord> {
    let mut out = Vec::new();
    let mut current: Option<WorktreeRecord> = None;
    for line in porcelain.lines() {
        if let Some(path) = line.strip_prefix("worktree ") {
            if let Some(done) = current.take() {
                out.push(done);
            }
            current = Some(WorktreeRecord { path: git::resolved(Path::new(path.trim())), ..Default::default() });
        } else if let Some(record) = current.as_mut() {
            if line == "locked" || line.starts_with("locked ") {
                record.lock = Some(line["locked".len()..].trim().to_string());
            } else if let Some(head) = line.strip_prefix("HEAD ") {
                record.head = head.to_string();
            } else if let Some(branch) = line.strip_prefix("branch refs/heads/") {
                record.branch = Some(branch.to_string());
            }
        }
    }
    if let Some(done) = current {
        out.push(done);
    }
    out
}

async fn read_tree(project: &Path, path: &Path) -> Reading {
    let mut reading = Reading {
        exists: path.is_dir(),
        registered: false,
        blocked_by: None,
        changed: 0,
        unpushed: 0,
        head: String::new(),
        readable: false,
    };
    let Ok(porcelain) = git_out(project, &["worktree", "list", "--porcelain"]).await else { return reading };
    let records = worktree_records(&porcelain);
    let here = git::resolved(path);
    let Some(record) = records.into_iter().find(|record| record.path == here) else { return reading };
    reading.registered = true;
    if let Some(lock) = &record.lock {
        reading.blocked_by = Some(if lock.is_empty() { "locked".to_string() } else { lock.clone() });
    }
    // Explicit, since a repo can set `status.showUntrackedFiles=no` and then a
    // tree full of the reader's files reads as spotless.
    let Ok(status) = git_out(path, &["status", "--porcelain", "--untracked-files=normal"]).await else { return reading };
    reading.changed = status.lines().count() as u32;

    if record.head.is_empty() {
        return reading;
    }
    reading.head = record.head;
    let exclude = record.branch.as_ref().map(|b| format!("--exclude={b}"));
    let mut args = vec!["rev-list", "--count", reading.head.as_str(), "--not"];
    if let Some(ex) = exclude.as_deref() {
        args.push(ex);
    }
    args.extend(["--branches", "--remotes", "--tags", "--"]);
    let Ok(count) = git_out(path, &args).await else { return reading };
    let Ok(unpushed) = count.trim().parse() else { return reading };
    reading.unpushed = unpushed;
    reading.readable = true;
    reading
}

/// One worktree and the caches inside it.
async fn scan_tree(
    project: &str,
    name: &str,
    path: &str,
    sessions: &[SessionIndexItem],
    policy: CleanupSettings,
    now: SystemTime,
) -> Vec<CleanupItem> {
    let ours: Vec<&SessionIndexItem> = sessions.iter().filter(|i| belongs_to(i, project, name, path)).collect();
    let tree = Path::new(path);
    let identity = directory_identity(tree);
    let reading = read_tree(Path::new(project), tree).await;
    let dir = tree.to_path_buf();
    let (stats, caches) = tokio::task::spawn_blocking(move || {
        let stats = dir_stats(&dir);
        let caches = cache_paths(&dir).into_iter().map(|path| {
            let identity = directory_identity(&path);
            let stats = dir_stats(&path);
            (path, stats, identity)
        }).collect::<Vec<_>>();
        (stats, caches)
    }).await.unwrap_or_default();
    let (size, newest) = stats.unwrap_or_default();
    // Activity anywhere in the tree, not the root's own mtime: a write into an
    // existing subdirectory leaves the root untouched.
    let last_used = newest.or_else(|| ours.iter().filter_map(|s| session_modified(s)).max());
    let age = last_used.map(|t| now.duration_since(t).unwrap_or_default());

    let cache_bytes: u64 = caches.iter().filter_map(|(_, stats, _)| stats.map(|(n, _)| n)).sum();
    let building = caches
        .iter()
        .any(|(p, _, _)| p.file_name().is_some_and(|n| n == "target") && cargo_lock_held(p));

    let (removable, reason) = if store::checkout_preserved_for_retention(tree).await.unwrap_or(true) {
        (false, "Kept: queued merge cleanup preserved this checkout".to_string())
    } else if identity.is_none() || !reading.exists {
        (false, "Kept: the worktree could not be identified".to_string())
    } else if let Some(lock) = &reading.blocked_by {
        (false, format!("Kept: the worktree is locked or in use ({lock})"))
    } else if !reading.readable {
        (false, "Kept: its git state could not be read, so its safety cannot be established".to_string())
    } else if !reading.registered {
        (false, "Kept: it is not a registered worktree of this project".to_string())
    } else if !ours.is_empty() {
        let open = ours.iter().any(|i| !i.archived);
        (
            false,
            if open {
                "Kept: a session still uses this worktree".to_string()
            } else {
                "Kept: a settled session can still be resumed from it".to_string()
            },
        )
    } else if reading.changed > 0 {
        (false, format!("Kept: {} local changes or untracked files", reading.changed))
    } else if reading.unpushed > 0 {
        (false, format!("Kept: {} commits exist only on this branch", reading.unpushed))
    } else if building {
        (false, "Kept: a cargo build is running in it".to_string())
    } else if last_used.is_none() {
        (false, "Kept: last use is unknown, so its age cannot be established".to_string())
    } else {
        (true, format!("Unused {} days · eligible", age.unwrap_or_default().as_secs() / 86_400))
    };

    let expired = removable && age.is_some_and(|a| a >= days(policy.retention_days));
    let reason = if removable && !expired {
        match age {
            Some(a) => format!("Used {} days ago · kept for {} days", a.as_secs() / 86_400, policy.retention_days),
            None => format!("{reason}. Last use unknown, so automatic cleanup leaves it"),
        }
    } else {
        reason
    };

    let mut items = vec![CleanupItem {
        id: format!("worktree:{path}"),
        kind: CleanupKind::Worktree,
        project: project.to_string(),
        name: name.to_string(),
        path: path.to_string(),
        // The caches are their own rows, so the tree's size leaves them out
        // and the preview never counts one byte twice.
        size_bytes: size.saturating_sub(cache_bytes),
        inclusive_size_bytes: stats.map(|(size, _)| size),
        size_unavailable: stats.is_none(),
        identity_token: identity.as_ref().map(DirectoryIdentity::token),
        tool: None,
        last_used: last_used.map(rfc3339),
        removable,
        expired,
        reason,
        identity,
    }];

    for (cache_path, stats, identity) in caches {
        let cache_name = cache_path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let (cache_removable, cache_reason) = if identity.is_some() {
            cache_safety(&cache_path, tree, &ours, &reading).await
        } else {
            (false, "Protected: the cache could not be identified".into())
        };
        items.push(CleanupItem {
            id: format!("cache:{}", cache_path.to_string_lossy()),
            kind: CleanupKind::BuildCache,
            project: project.to_string(),
            tool: cache_tool(&cache_name, tree).map(str::to_string),
            name: cache_name,
            path: cache_path.to_string_lossy().into_owned(),
            size_bytes: stats.map_or(0, |(size, _)| size),
            inclusive_size_bytes: None,
            size_unavailable: stats.is_none(),
            identity_token: identity.as_ref().map(DirectoryIdentity::token),
            last_used: None,
            removable: cache_removable,
            expired: cache_removable,
            reason: cache_reason,
            identity,
        });
    }

    items
}

fn cache_paths(tree: &Path) -> Vec<PathBuf> {
    CACHE_DIRS.iter().map(|n| tree.join(n))
        .filter(|p| std::fs::symlink_metadata(p).is_ok_and(|m| m.is_dir())).collect()
}

fn cache_tool(name: &str, tree: &Path) -> Option<&'static str> {
    match name {
        "target" if tree.join("Cargo.toml").is_file() && !tree.join("pom.xml").is_file() => Some("Rust · Cargo"),
        "target" if tree.join("pom.xml").is_file() && !tree.join("Cargo.toml").is_file() => Some("Maven"),
        "node_modules" => Some("JavaScript dependencies"),
        ".next" => Some("Next.js"),
        ".gradle" => Some("Gradle"),
        "Pods" => Some("CocoaPods"),
        ".turbo" => Some("Turborepo"),
        _ => None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct DirectoryIdentity {
    created: Option<SystemTime>,
    #[cfg(unix)]
    device: u64,
    #[cfg(unix)]
    inode: u64,
}

impl DirectoryIdentity {
    fn token(&self) -> String {
        let mut hash = DefaultHasher::new();
        self.hash(&mut hash);
        format!("{:016x}", hash.finish())
    }
}

fn directory_identity(path: &Path) -> Option<DirectoryIdentity> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.is_dir() {
        return None;
    }
    let created = meta.created().ok();
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some(DirectoryIdentity { created, device: meta.dev(), inode: meta.ino() })
    }
    #[cfg(not(unix))]
    {
        Some(DirectoryIdentity { created: Some(created?) })
    }
}

/// Whether a cache inside `tree` is safe to remove right now. A cache can be
/// rebuilt, but only if it really is generated output: tracked files inside it
/// (a committed `dist/config.json`) or the reader's own untracked files keep it.
async fn cache_safety(cache: &Path, tree: &Path, sessions: &[&SessionIndexItem], reading: &Reading) -> (bool, String) {
    let name = cache.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    if reading.blocked_by.is_some() {
        return (false, "Protected: the worktree is in use or locked".to_string());
    }
    if !reading.registered || !reading.readable {
        return (false, "Protected: the worktree's safety could not be established".into());
    }
    if sessions.iter().any(|s| s.status == SessionStatus::InProgress) {
        return (false, "Protected: a session in this worktree is running".to_string());
    }
    match git_out(tree, &["ls-files", "--", &name]).await {
        Ok(out) if out.trim().is_empty() => {}
        Ok(_) => return (false, "Protected: it holds tracked files".to_string()),
        Err(_) => return (false, "Protected: could not check what it holds".to_string()),
    }
    match git_out(tree, &["status", "--porcelain", "--untracked-files=normal", "--", &name]).await {
        Ok(out) if out.trim().is_empty() => {}
        Ok(_) => return (false, "Protected: it holds files you changed".to_string()),
        Err(_) => return (false, "Protected: could not check what it holds".to_string()),
    }
    if name == "target" && cargo_lock_held(cache) {
        return (false, "Protected: a cargo build is running".to_string());
    }
    (true, "Rebuildable".to_string())
}

/// Whether cargo holds a lock under this `target/`. Every profile directory is
/// checked, not just debug and release: `cargo build --profile serve` locks
/// `target/serve/.cargo-lock`, and a scan that knew two names would delete the
/// output of a running build.
fn cargo_lock_held(target: &Path) -> bool {
    let mut locks = vec![target.join(".cargo-lock")];
    if let Ok(read) = std::fs::read_dir(target) {
        for entry in read.flatten() {
            if entry.path().is_dir() {
                locks.push(entry.path().join(".cargo-lock"));
            }
        }
    }
    locks.iter().any(|lock| {
        let file = match std::fs::File::open(lock) {
            Ok(file) => file,
            Err(error) => return error.kind() != std::io::ErrorKind::NotFound,
        };
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            // SAFETY: `file` owns a valid descriptor for this call, and flock
            // neither reads nor frees it.
            let held = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0;
            if !held {
                // Give it straight back; the lock was only a question.
                unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_UN) };
            }
            held
        }
        #[cfg(not(unix))]
        {
            false
        }
    })
}

/// Removes eligible worktrees before any selected caches they cover.
async fn clean_items(items: &[CleanupItem], ids: &[String], automatic: bool) -> CleanupReport {
    let mut report = CleanupReport::empty();
    let mut seen = std::collections::HashSet::new();
    let mut removed_trees = std::collections::HashSet::new();
    let mut picked: Vec<_> = ids.iter().filter(|id| seen.insert(*id))
        .map(|id| (id, items.iter().find(|item| &item.id == id))).collect();
    picked.sort_by_key(|(_, item)| item.map(|i| i.kind));
    for (id, item) in picked {
        let Some(item) = item else {
            report.skipped.push(CleanupSkipped {
                id: id.clone(), name: id.clone(), reason: "That item is no longer on this machine".into(),
            });
            continue;
        };
        let path = Path::new(&item.path);
        let covered = item.kind == CleanupKind::BuildCache
            && path.parent().is_some_and(|parent| removed_trees.contains(parent));
        let outcome = if !taken_now(item) {
            Err(anyhow::anyhow!("{}", item.reason))
        } else if covered {
            Ok(0)
        } else if SCANS.stopping.load(Ordering::Acquire) {
            Err(anyhow::anyhow!("Wain is shutting down"))
        } else {
            remove(item, items, automatic).await.map(|()| item.inclusive_size_bytes.unwrap_or(item.size_bytes))
        };
        match outcome {
            Ok(size_bytes) => {
                if item.kind == CleanupKind::Worktree {
                    removed_trees.insert(path);
                }
                report.freed_bytes += size_bytes;
                report.removed.push(CleanupRemoved { id: item.id.clone(), name: item.name.clone(), size_bytes });
            }
            Err(error) => report.skipped.push(CleanupSkipped {
                id: item.id.clone(), name: item.name.clone(), reason: format!("{error:#}"),
            }),
        }
    }
    report
}

fn same_directory(item: &CleanupItem) -> bool {
    item.identity.is_some() && item.identity == directory_identity(Path::new(&item.path))
}

/// Checks the current checkout, retention and directory identity before removing anything.
async fn remove(item: &CleanupItem, items: &[CleanupItem], automatic: bool) -> Result<()> {
    let path = Path::new(&item.path);
    let worktree = match item.kind {
        CleanupKind::Worktree => item,
        CleanupKind::BuildCache => items.iter().find(|i| i.kind == CleanupKind::Worktree
            && Some(Path::new(&i.path)) == path.parent())
            .ok_or_else(|| anyhow::anyhow!("The worktree could not be identified"))?,
    };
    let tree = Path::new(&worktree.path);
    let project = Path::new(&item.project);
    let checks = async {
        anyhow::ensure!(same_directory(item) && same_directory(worktree), "The directory changed after the scan");
        let projects = crate::projects::read_projects().await
            .map_err(|_| anyhow::anyhow!("The project list could not be read"))?;
        anyhow::ensure!(projects.iter().any(|p| p.path == item.project), "The project is no longer attached");
        anyhow::ensure!(tree.parent() == Some(git::worktrees_dir(project).as_path()), "The worktree is outside Wain's managed directory");
        if item.kind == CleanupKind::Worktree {
            let dir = tree.to_path_buf();
            let last_used = tokio::task::spawn_blocking(move || dir_stats(&dir)).await?
                .and_then(|(_, newest)| newest);
            let policy = cleanup_settings().await;
            anyhow::ensure!(!automatic || policy.auto, "Automatic cleanup is off");
            anyhow::ensure!(last_used.and_then(|time| time.elapsed().ok())
                .is_some_and(|age| age >= days(policy.retention_days)), "Last use is unknown or inside the retention period");
        }
        let reading = read_tree(project, tree).await;
        anyhow::ensure!(reading.registered && reading.readable, "The worktree's safety could not be established");
        let sessions = cleanup_sessions().await?;
        let ours: Vec<_> = sessions.iter().filter(|s| belongs_to(s, &worktree.project, &worktree.name, &worktree.path)).collect();
        match item.kind {
            CleanupKind::Worktree => {
                anyhow::ensure!(ours.is_empty(), "A session uses or can resume this worktree");
                anyhow::ensure!(reading.blocked_by.is_none(), "The worktree is locked or in use");
                anyhow::ensure!(reading.changed == 0, "It has local changes or untracked files");
                anyhow::ensure!(reading.unpushed == 0, "It has commits only it holds");
                anyhow::ensure!(!cache_paths(tree).iter().any(|c| c.file_name().is_some_and(|n| n == "target")
                    && cargo_lock_held(c)), "A cargo build is running");
                if automatic {
                    anyhow::ensure!(cleanup_settings().await.auto, "Automatic cleanup is off");
                }
            }
            CleanupKind::BuildCache => {
                anyhow::ensure!(path.file_name().and_then(|n| n.to_str()).is_some_and(|name| CACHE_DIRS.contains(&name)),
                    "The directory is outside the recognized cache list");
                let (safe, reason) = cache_safety(path, tree, &ours, &reading).await;
                anyhow::ensure!(safe, "{reason}");
                anyhow::ensure!(same_directory(item) && same_directory(worktree), "The cache or its worktree changed after the scan");
            }
        }
        Ok::<_, anyhow::Error>(reading)
    };
    let reading = tokio::select! {
        biased;
        _ = SCANS.removal_cancelled() => anyhow::bail!("Cleanup stopped for Wain shutdown"),
        checked = checks => checked?,
    };
    match item.kind {
        CleanupKind::Worktree => remove_checked_worktree(project, worktree, &reading).await?,
        CleanupKind::BuildCache => tokio::select! {
            biased;
            _ = SCANS.removal_cancelled() => anyhow::bail!("Cleanup stopped for Wain shutdown"),
            removed = tokio::fs::remove_dir_all(path) => removed?,
        },
    }
    Ok(())
}

/// Holds the linked worktree's HEAD steady until Git finishes the removal.
async fn remove_checked_worktree(project: &Path, worktree: &CleanupItem, reading: &Reading) -> Result<()> {
    let path = worktree.path.as_str();
    let tree = Path::new(path);
    let (tree_hooks, project_hooks) = tokio::select! {
        biased;
        _ = SCANS.removal_cancelled() => anyhow::bail!("Cleanup stopped for Wain shutdown"),
        hooks = async { tokio::try_join!(configured_hook_overrides(tree), configured_hook_overrides(project)) } => hooks?,
    };
    let mut remove = storage_git(project)?;
    remove.args(tree_hooks.union(&project_hooks).flat_map(|hook| ["-c", hook.as_str()]))
        .args(["-c", "status.showUntrackedFiles=normal", "worktree", "remove", "--", path])
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).kill_on_drop(true);
    let lock = tokio::select! {
        biased;
        _ = SCANS.removal_cancelled() => anyhow::bail!("Cleanup stopped for Wain shutdown"),
        lock = HeadLock::acquire(tree, &reading.head, &tree_hooks) => lock?,
    };
    let result = async {
        let preserved = tokio::select! {
            biased;
            _ = SCANS.removal_cancelled() => anyhow::bail!("Cleanup stopped for Wain shutdown"),
            preserved = store::checkout_preserved_for_retention(tree) => preserved?,
        };
        anyhow::ensure!(!preserved, "Queued merge cleanup preserved this checkout");
        anyhow::ensure!(same_directory(worktree), "The worktree changed after the scan");
        wait_for_git_removal(remove.spawn()?, &SCANS).await
    }.await;
    lock.release().await;
    result
}

async fn wait_for_git_removal(mut child: Child, scans: &Scans) -> Result<()> {
    let mut stderr = child.stderr.take().expect("piped Git stderr");
    let errors = tokio::spawn(async move {
        let mut text = Vec::new();
        let _ = stderr.read_to_end(&mut text).await;
        text
    });
    let status = tokio::select! {
        biased;
        _ = scans.removal_cancelled() => {
            let _ = child.kill().await;
            errors.abort();
            anyhow::bail!("Cleanup stopped for Wain shutdown");
        }
        status = child.wait() => status?,
    };
    let errors = errors.await.unwrap_or_default();
    anyhow::ensure!(status.success(), "git worktree remove failed: {}", String::from_utf8_lossy(&errors).trim());
    Ok(())
}

struct HeadLock {
    child: Child,
    input: ChildStdin,
}

impl HeadLock {
    async fn acquire(tree: &Path, head: &str, hooks: &BTreeSet<String>) -> Result<Self> {
        anyhow::ensure!(matches!(head.len(), 40 | 64) && head.bytes().all(|byte| byte.is_ascii_hexdigit()),
            "Git did not report a valid HEAD");
        // Git locks the active ref backend and releases the transaction when stdin closes.
        let mut child = storage_git(tree)?
            .args(hooks.iter().flat_map(|hook| ["-c", hook.as_str()]))
            .args(["update-ref", "--no-deref", "--stdin"])
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped())
            .spawn()?;
        let mut input = child.stdin.take().expect("piped Git stdin");
        let mut output = BufReader::new(child.stdout.take().expect("piped Git stdout")).lines();
        let request = format!("start\nverify HEAD {head}\nprepare\n");
        if let Err(error) = input.write_all(request.as_bytes()).await {
            drop(input);
            let _ = child.wait_with_output().await;
            return Err(error.into());
        }
        for expected in ["start: ok", "prepare: ok"] {
            if output.next_line().await?.as_deref() != Some(expected) {
                drop(input);
                let failed = child.wait_with_output().await?;
                anyhow::bail!("Could not lock the worktree's checkout: {}", String::from_utf8_lossy(&failed.stderr).trim());
            }
        }
        Ok(Self { child, input })
    }

    async fn release(mut self) {
        drop(self.input);
        let _ = self.child.wait().await;
    }
}

/// Whether an index entry names this worktree, by path or by its recorded name
/// and project. An older `wain new` filed a session under the caller's own
/// worktree, so the name pair is checked as well as the cwd.
fn belongs_to(item: &SessionIndexItem, project: &str, name: &str, path: &str) -> bool {
    if item.cwd == path {
        return true;
    }
    item.worktree_name.as_deref() == Some(name) && git::resolved(Path::new(&item.project_path)) == git::resolved(Path::new(project))
}

/// The index's modified stamp, the only record of when a session last ran.
fn session_modified(session: &SessionIndexItem) -> Option<SystemTime> {
    chrono::DateTime::parse_from_rfc3339(&session.modified)
        .ok()
        .map(|t| t.with_timezone(&chrono::Utc).into())
}

fn days(n: u32) -> Duration {
    Duration::from_secs(u64::from(n) * 86_400)
}



fn rfc3339(t: SystemTime) -> String {
    chrono::DateTime::<chrono::Utc>::from(t).with_timezone(&chrono::Local).to_rfc3339()
}


/// A directory's apparent size and the newest modification under it, following
/// no symlink, capped so a huge tree cannot stall the scan.
///
/// The newest time, not the root's own: writing into an existing subdirectory
/// leaves the root untouched, and reading the root alone made a busy worktree
/// look abandoned. Errors count what was read: the size is an estimate, and an
/// unreadable tree answers `None` for the time, which keeps it.
fn dir_stats(path: &Path) -> Option<(u64, Option<SystemTime>)> {
    let root = std::fs::read_dir(path).ok()?;
    let mut total = 0u64;
    let mut newest: Option<SystemTime> = None;
    let mut seen = 0usize;
    let mut complete = true;
    let mut stack = vec![path.to_path_buf()];
    let mut root = Some(root);
    while let Some(next) = stack.pop() {
        let Ok(entries) = root.take().map_or_else(|| std::fs::read_dir(next), Ok) else {
            complete = false;
            continue;
        };
        for entry in entries {
            seen += 1;
            if seen > MAX_WALK_ENTRIES {
                return Some((total, None));
            }
            let Ok(entry) = entry else { complete = false; continue };
            let Ok(meta) = entry.metadata() else { complete = false; continue };
            if let Ok(t) = meta.modified() {
                newest = Some(newest.map_or(t, |n| n.max(t)));
            }
            if meta.is_dir() {
                stack.push(entry.path());
            } else if meta.is_file() {
                total += meta.len();
            }
        }
    }
    Some((total, newest.filter(|_| complete)))
}

/// The machine's name, as a phone will show it. No hostname library is in the
/// tree, so this reads the environment both systems set and falls back to the
/// platform's own command.
fn machine_name() -> String {
    std::env::var("WAIN_MACHINE_NAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            std::process::Command::new("hostname")
                .output()
                .ok()
                .and_then(|o| String::from_utf8(o.stdout).ok())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "This machine".to_string())
}

/// The saved cleanup block, for a caller holding a whole [`AppSettings`].
pub fn of(settings: &AppSettings) -> CleanupSettings {
    settings.cleanup.usable()
}

/// Where a worktree's caches can be. Exposed for the docs test that keeps the
/// list honest with what the scanner walks.
pub fn cache_dirs() -> &'static [&'static str] {
    CACHE_DIRS
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn preview(generation: &str) -> CleanupPreview {
        CleanupPreview {
            machine: "Fixture".into(),
            scanned_at: "2026-12-08T08:42:00Z".into(),
            generation: generation.into(),
            settings: CleanupSettings::default(),
            items: Vec::new(),
            reclaimable_bytes: 0,
            total_bytes: 0,
            note: None,
        }
    }

    #[tokio::test(start_paused = true)]
    async fn scan_schedule_starts_without_a_client_and_repeats_at_twelve_hours() {
        let scans = Arc::new(AtomicUsize::new(0));
        let count = scans.clone();
        let schedule = tokio::spawn(schedule_scans(SCAN_EVERY, move || {
            count.fetch_add(1, Ordering::Relaxed);
        }));
        tokio::task::yield_now().await;
        assert_eq!(scans.load(Ordering::Relaxed), 1);
        tokio::time::advance(SCAN_EVERY - Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
        assert_eq!(scans.load(Ordering::Relaxed), 1);
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
        assert_eq!(scans.load(Ordering::Relaxed), 2);
        schedule.abort();
    }

    #[tokio::test]
    async fn clients_share_a_scan_and_a_failure_preserves_the_same_snapshot() {
        let scans = Arc::new(Scans::new());
        let (finish, wait) = tokio::sync::oneshot::channel();
        let first = scans.start(async {
            wait.await?;
            Ok(preview("first"))
        });
        let second = scans.start(async { panic!("scan must join the existing attempt") });
        let pending = second.borrow().clone();
        assert!(pending.scanning && pending.preview.is_none());
        finish.send(()).unwrap();
        let first = completed(first).await.preview.unwrap();
        let second = completed(second).await.preview.unwrap();
        assert!(Arc::ptr_eq(&first, &second));

        let failed = scans.start(async { anyhow::bail!("scan paused") });
        assert!(Arc::ptr_eq(&first, failed.borrow().preview.as_ref().unwrap()));
        assert!(confirmed_preview(&failed.borrow(), Some("first")).is_err());
        let result = completed(failed).await;
        assert_eq!(result.error.as_deref(), Some("scan paused"));
        assert!(Arc::ptr_eq(&first, result.preview.as_ref().unwrap()));
        assert!(confirmed_preview(&result, Some("first")).is_ok());
        assert!(confirmed_preview(&result, None).is_err());
        let newer = completed(scans.start(async { Ok(preview("newer")) })).await;
        assert!(confirmed_preview(&newer, Some("first")).is_err());
        let other = Arc::new(Scans::new());
        assert!(confirmed_preview(&other.state.borrow(), Some("newer")).is_err());
    }

    #[tokio::test]
    async fn shutdown_waits_for_the_active_removal_and_rejects_new_ones() {
        let scans = Arc::new(Scans::new());
        let removal = scans.begin_removal().unwrap();
        let shutdown = tokio::spawn({
            let scans = scans.clone();
            async move { scans.stop_removals().await }
        });
        tokio::task::yield_now().await;
        assert!(!shutdown.is_finished());
        drop(removal);
        shutdown.await.unwrap();
        assert!(scans.begin_removal().is_err());
    }

    #[cfg(unix)]
    #[tokio::test(start_paused = true)]
    async fn shutdown_reaps_a_stalled_git_removal() {
        let scans = Arc::new(Scans::new());
        let (ready, running) = tokio::sync::oneshot::channel();
        let cleanup = tokio::spawn({
            let scans = scans.clone();
            async move {
                let _removal = scans.begin_removal().unwrap();
                let child = tokio::process::Command::new("sleep").arg("30")
                    .stderr(Stdio::piped()).kill_on_drop(true).spawn().unwrap();
                let pid = child.id().unwrap();
                ready.send(()).unwrap();
                let stopped = wait_for_git_removal(child, &scans).await.unwrap_err();
                assert!(stopped.to_string().contains("Cleanup stopped"));
                assert!(!crate::platform::pid_alive(pid));
            }
        });
        running.await.unwrap();
        scans.stop_removals().await;
        cleanup.await.unwrap();
        assert!(scans.begin_removal().is_err());
    }

    #[tokio::test]
    async fn git_transaction_holds_a_detached_reftable_head() {
        let root = std::env::temp_dir().join(format!("wain-cleanup-{}", uuid::Uuid::now_v7()));
        tokio::fs::create_dir_all(&root).await.unwrap();
        if git_out(&root, &["init", "--ref-format=reftable"]).await.is_err() {
            tokio::fs::remove_dir_all(root).await.unwrap();
            return;
        }
        git_out(&root, &["config", "user.email", "storage@example.test"]).await.unwrap();
        git_out(&root, &["config", "user.name", "Storage test"]).await.unwrap();
        git_out(&root, &["commit", "--allow-empty", "-m", "base"]).await.unwrap();
        let tree = root.join("detached");
        git_out(&root, &["worktree", "add", "--detach", tree.to_str().unwrap()]).await.unwrap();
        let head = git_out(&tree, &["rev-parse", "--verify", "HEAD"]).await.unwrap();
        let lock = HeadLock::acquire(&tree, head.trim(), &BTreeSet::new()).await.unwrap();
        assert!(git_out(&tree, &["commit", "--allow-empty", "-m", "blocked"]).await.is_err());
        lock.release().await;
        assert!(git_out(&tree, &["commit", "--allow-empty", "-m", "unlocked"]).await.is_ok());
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    #[test]
    fn replaced_directory_does_not_match_even_when_its_path_is_reused() {
        let root = std::env::temp_dir().join(format!("wain-cleanup-{}", uuid::Uuid::now_v7()));
        let path = root.join("target");
        std::fs::create_dir_all(&path).unwrap();
        let previous = directory_identity(&path).unwrap();
        std::fs::rename(&path, root.join("old")).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert_ne!(previous, directory_identity(&path).unwrap());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn restart_recovers_the_completed_scan_but_retires_its_confirmation() {
        let root = std::env::temp_dir().join(format!("wain-cleanup-{}", uuid::Uuid::now_v7()));
        tokio::fs::create_dir_all(&root).await.unwrap();
        let path = root.join("snapshot.json");
        let saved = preview("original");
        save_snapshot(&path, &saved).await.unwrap();
        let recovered = load_snapshot(&path).await.unwrap();
        assert_eq!(recovered.scanned_at, saved.scanned_at);
        assert!(recovered.generation.is_empty());
        let state = ScanState { preview: Some(Arc::new(recovered)), ..ScanState::default() };
        assert!(confirmed_preview(&state, Some("original")).is_err());
        assert!(confirmed_preview(&state, None).is_err());
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    fn item(cwd: &str, archived: bool, status: SessionStatus) -> SessionIndexItem {
        let mut item = SessionIndexItem::new(
            "s",
            crate::harness::Harness::ClaudeCode,
            cwd,
            "/repo",
            Some("one"),
            None,
            "t",
            Default::default(),
            None,
            Default::default(),
            false,
            None,
        );
        item.archived = archived;
        item.status = status;
        item
    }

    /// The issue's own trap: 29 is a positive whole number and must be taken.
    #[test]
    fn retention_takes_any_positive_whole_number() {
        assert_eq!(CleanupSettings { auto: true, retention_days: 29 }.usable().retention_days, 29);
        assert_eq!(CleanupSettings { auto: true, retention_days: 1 }.usable().retention_days, 1);
        // A zero on disk reads as the default, never as "remove everything".
        assert_eq!(CleanupSettings { auto: true, retention_days: 0 }.usable().retention_days, DEFAULT_RETENTION_DAYS);
        assert_eq!(CleanupSettings::default().retention_days, 30);
        assert!(!CleanupSettings::default().auto);
    }

    #[test]
    fn a_session_is_matched_by_path_or_by_recorded_name() {
        let mut one = item("/repo/.claude/worktrees/one", false, SessionStatus::Idle);
        assert!(belongs_to(&one, "/repo", "one", "/repo/.claude/worktrees/one"));
        assert!(!belongs_to(&one, "/repo", "two", "/repo/.claude/worktrees/two"));

        // The old `wain new` filed under the caller's worktree: the cwd is
        // elsewhere but the project root and name still say which tree it is.
        one.cwd = "/elsewhere".into();
        one.project_path = "/repo/".into();
        assert!(belongs_to(&one, "/repo", "one", "/repo/.claude/worktrees/one"));
    }

    #[test]
    fn size_walk_adds_files_and_skips_nothing_silently() {
        let dir = std::env::temp_dir().join(format!("wain-cleanup-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(dir.join("a")).unwrap();
        std::fs::write(dir.join("a/one"), b"12345").unwrap();
        std::fs::write(dir.join("two"), b"123").unwrap();
        assert_eq!(dir_stats(&dir).map(|(size, _)| size), Some(8));
        assert!(dir_stats(&dir.join("nope")).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Protection is decided by the checks, not the clock: a fresh tree with a
    /// live session stays, and an old one with none may go.
    #[tokio::test]
    async fn age_alone_never_makes_a_worktree_removable() {
        let dir = std::env::temp_dir().join(format!("wain-cleanup-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let run = |args: &[&str]| std::process::Command::new("git").args(args).current_dir(&dir)
            .env_remove("GIT_CONFIG").output().unwrap();
        run(&["init", "-q", "-b", "main"]);
        run(&["config", "user.email", "t@t"]);
        run(&["config", "user.name", "t"]);
        std::fs::write(dir.join("f"), "x").unwrap();
        run(&["add", "."]);
        run(&["commit", "-qm", "first"]);
        let tree = dir.join(".claude/worktrees/one");
        run(&["worktree", "add", "-q", tree.to_str().unwrap(), "-b", "worktree-one"]);
        let at = tree.to_string_lossy().into_owned();
        let project = dir.to_string_lossy().into_owned();

        let policy = CleanupSettings { auto: false, retention_days: 1 };
        let long_ago = SystemTime::now() + Duration::from_secs(365 * 86_400);
        let with_session = vec![item(&at, false, SessionStatus::Idle)];
        let rows = scan_tree(&project, "one", &at, &with_session, policy, long_ago).await;
        let tree_row = rows.iter().find(|r| r.kind == CleanupKind::Worktree).unwrap();
        assert!(!tree_row.removable, "a session kept it: {}", tree_row.reason);
        assert!(!tree_row.expired);

        // No session at all: clean, old and therefore removable.
        let rows = scan_tree(&project, "one", &at, &[], policy, long_ago).await;
        let tree_row = rows.iter().find(|r| r.kind == CleanupKind::Worktree).unwrap();
        assert!(tree_row.removable, "{}", tree_row.reason);
        assert!(tree_row.expired);

        let checked = read_tree(Path::new(&project), &tree).await;
        // A dirty file protects it again, however old.
        run(&["config", "status.showUntrackedFiles", "no"]);
        std::fs::write(tree.join("new.txt"), "mine").unwrap();
        assert!(remove_checked_worktree(&dir, tree_row, &checked).await.is_err());
        assert_eq!(std::fs::read_to_string(tree.join("new.txt")).unwrap(), "mine");
        let rows = scan_tree(&project, "one", &at, &[], policy, long_ago).await;
        let tree_row = rows.iter().find(|r| r.kind == CleanupKind::Worktree).unwrap();
        assert!(!tree_row.removable);
        assert!(tree_row.reason.contains("local changes or untracked"), "{}", tree_row.reason);

        assert!(git_out(&tree, &["add", "new.txt"]).await.is_ok());
        assert!(git_out(&tree, &["commit", "-m", "new work"]).await.is_ok());
        assert!(remove_checked_worktree(&dir, tree_row, &checked).await.is_err());
        assert_eq!(std::fs::read_to_string(tree.join("new.txt")).unwrap(), "mine");

        assert!(git_out(&tree, &["checkout", "--detach"]).await.is_ok());
        let head = git_out(&tree, &["rev-parse", "--verify", "HEAD"]).await.unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let hooks = dir.join("test-hooks");
            std::fs::create_dir(&hooks).unwrap();
            let hook = hooks.join("reference-transaction");
            std::fs::write(&hook, "#!/bin/sh\nexit 1\n").unwrap();
            std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o700)).unwrap();
            assert!(run(&["config", "core.hooksPath", hooks.to_str().unwrap()]).status.success());
            assert!(run(&["config", "hook.storage-test.event", "reference-transaction"]).status.success());
            assert!(run(&["config", "hook.storage-test.command", hook.to_str().unwrap()]).status.success());
        }
        let hooks = configured_hook_overrides(&tree).await.unwrap();
        #[cfg(unix)]
        assert!(hooks.contains("hook.storage-test.enabled=false"));
        let lock = HeadLock::acquire(&tree, head.trim(), &hooks).await.unwrap();
        let commit = ["-c", "hook.storage-test.enabled=false", "commit", "--allow-empty", "-m", "detached"];
        assert!(git_out(&tree, &commit).await.is_err());
        lock.release().await;
        assert!(git_out(&tree, &commit).await.is_ok());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(any(feature = "serve", feature = "desktop"))]
    #[test]
    fn retention_preserves_only_the_checkout_left_by_queued_merge() {
        crate::tests::in_disposable_home("cleanup::tests::retention_preserves_only_the_checkout_left_by_queued_merge", async {
            let home = store::get_home_app_dir().await.unwrap();
            let project = home.join("repository");
            std::fs::create_dir(&project).unwrap();
            let project_path = project.to_str().unwrap();
            let run = |args: &[&str]| {
                let out = std::process::Command::new("git").args(args).current_dir(&project).output().unwrap();
                assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
                String::from_utf8(out.stdout).unwrap()
            };
            run(&["init", "-q", "-b", "main"]);
            run(&["config", "gc.worktreePruneExpire", "now"]);
            run(&["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-qm", "first"]);
            let tree = store::worktree_path(project_path, "preserved");
            let returning = store::worktree_path(project_path, "returning");
            let unrelated = store::worktree_path(project_path, "unrelated");
            let connected = store::worktree_path(project_path, "connected");
            run(&["worktree", "add", "-qb", "worktree-preserved", &tree]);
            run(&["worktree", "add", "-qb", "worktree-returning", &returning]);
            run(&["worktree", "add", "-qb", "worktree-unrelated", &unrelated]);
            run(&["worktree", "add", "-qb", "worktree-connected", &connected]);
            // Aged now, before any identity is recorded: backdating `.git`'s
            // mtime also rewrites its birth time on APFS (the clamped
            // birthtime follows an earlier mtime), which is half of the
            // recorded identity — aged afterwards, the preserved check
            // would rightly read the checkout as a different one. On Linux
            // birthtime is unaffected either way, so this is harmless there.
            let age_checkout = |path: &str| {
                std::fs::OpenOptions::new().write(true).open(Path::new(path).join(".git")).unwrap()
                    .set_modified(SystemTime::now() - days(2)).unwrap();
            };
            age_checkout(&tree);
            age_checkout(&returning);
            age_checkout(&unrelated);
            crate::projects::add_project(project_path).await.unwrap();
            set_cleanup_settings(true, 1).await.unwrap();
            completed(SCANS.request()).await;

            let mut row = crate::tests::session_row("held-merge", project_path, None);
            row.cwd = tree.clone();
            row.worktree_name = Some("preserved".into());
            let created = row.created.clone();
            store::append_session_index_item(row).await.unwrap();
            let request = uuid::Uuid::new_v4().to_string();
            let sink = crate::Sink::new(|_, _| {});
            crate::finish_held_session("held-merge", &created, false, &request, None, None, None, true, sink.clone())
                .await.unwrap();
            let original = home.join("original-checkout");
            let replacement = home.join("replacement-checkout");
            std::fs::rename(&tree, &original).unwrap();
            run(&["clone", "-q", "--local", ".", &tree]);
            std::fs::write(Path::new(&tree).join("replacement"), "different checkout").unwrap();
            assert!(crate::delete_session("held-merge", sink.clone()).await.unwrap());
            drop(crate::session_processes::lock("held-merge").await);
            assert!(store::get_session_index_item("held-merge").await.unwrap().is_none());
            assert_eq!(std::fs::read_to_string(Path::new(&tree).join("replacement")).unwrap(), "different checkout");
            assert!(!store::checkout_preserved_for_retention(Path::new(&tree)).await.unwrap());
            std::fs::rename(&tree, &replacement).unwrap();
            std::fs::rename(&original, &tree).unwrap();
            assert!(store::checkout_preserved_for_retention(Path::new(&tree)).await.unwrap());

            let mut row = crate::tests::session_row("returning-merge", project_path, None);
            row.cwd = returning.clone();
            row.worktree_name = Some("returning".into());
            let created = row.created.clone();
            store::append_session_index_item(row).await.unwrap();
            let request = uuid::Uuid::new_v4().to_string();
            crate::finish_held_session("returning-merge", &created, false, &request, None, None, None, true, sink.clone())
                .await.unwrap();
            crate::set_session_flags("returning-merge", Some(false), None, None, None, None, sink.clone()).await.unwrap();
            std::fs::write(Path::new(&returning).join("uncommitted"), "keep my work").unwrap();
            let link = std::fs::read_to_string(Path::new(&returning).join(".git")).unwrap();
            let registration = PathBuf::from(link.trim().strip_prefix("gitdir: ").unwrap());
            let gitdir = std::fs::read_to_string(registration.join("gitdir")).unwrap();
            let temporary = home.join("temporarily-absent");
            std::fs::rename(&returning, &temporary).unwrap();
            assert!(crate::delete_session("returning-merge", sink.clone()).await.unwrap());
            drop(crate::session_processes::lock("returning-merge").await);
            assert!(store::get_session_index_item("returning-merge").await.unwrap().is_none());

            let mut row = crate::tests::session_row("connected-delete", project_path, None);
            row.cwd = connected.clone();
            row.worktree_name = Some("connected".into());
            store::append_session_index_item(row).await.unwrap();
            assert!(crate::delete_session("connected-delete", sink).await.unwrap());
            drop(crate::session_processes::lock("connected-delete").await);
            assert!(!Path::new(&connected).exists());
            assert!(!run(&["worktree", "list", "--porcelain"]).contains(&connected));
            assert!(run(&["branch", "--list", "worktree-connected"]).is_empty());
            assert_eq!(std::fs::read_to_string(registration.join("gitdir")).unwrap(), gitdir);

            assert!(store::checkout_preserved_for_retention(Path::new(&returning)).await.unwrap());
            let report = auto_pass().await.unwrap();
            assert!(report.removed.iter().any(|removed| removed.name == "unrelated"));
            assert!(!Path::new(&unrelated).exists());
            assert!(!run(&["branch", "--list", "worktree-unrelated"]).is_empty());
            assert_eq!(std::fs::read_to_string(registration.join("gitdir")).unwrap(), gitdir);
            completed(SCANS.request()).await;
            std::fs::rename(&temporary, &returning).unwrap();
            assert!(store::checkout_preserved_for_retention(Path::new(&returning)).await.unwrap());
            assert_eq!(std::fs::read_to_string(Path::new(&returning).join("uncommitted")).unwrap(), "keep my work");
            std::fs::remove_file(Path::new(&returning).join("uncommitted")).unwrap();

            assert!(auto_pass().await.is_none());
            let preview = SCANS.state.borrow().preview.clone().unwrap();
            for path in [&tree, &returning] {
                // The scan's paths are resolved (`/private/var`), this test's are not (`/var`):
                // compare canonicalized, or the find misses on macOS alone.
                let resolved = std::fs::canonicalize(path).unwrap();
                let protected = preview.items.iter().find(|item| Path::new(&item.path) == resolved.as_path()).unwrap();
                assert!(!protected.removable);
                let reading = read_tree(&project, Path::new(path)).await;
                let error = remove_checked_worktree(&project, protected, &reading).await.unwrap_err();
                assert_eq!(error.to_string(), "Queued merge cleanup preserved this checkout");
                assert!(Path::new(path).join(".git").exists());
            }

            run(&["worktree", "remove", "--force", &tree]);
            run(&["worktree", "add", "-q", &tree, "worktree-preserved"]);
            run(&["worktree", "remove", "--force", &returning]);
            run(&["worktree", "add", "-q", &returning, "worktree-returning"]);
            age_checkout(&tree);
            age_checkout(&returning);
            let report = auto_pass().await.unwrap();
            assert!(report.removed.iter().any(|removed| removed.name == "preserved"));
            assert!(!Path::new(&tree).exists());
            assert!(report.removed.iter().any(|removed| removed.name == "returning"));
            assert!(!Path::new(&returning).exists());
        });
    }
}
