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
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

use anyhow::Result;
use serde::{Deserialize, Serialize};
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
    /// RFC3339, from the worktree's mtime. Absent where it could not be read.
    pub last_used: Option<String>,
    /// Every safety check passed, so it may be removed now.
    pub removable: bool,
    /// Removable and past the retention period, which is what automatic
    /// cleanup takes. A manually picked row need not be expired.
    pub expired: bool,
    /// Why it can go, or exactly which check is keeping it.
    pub reason: String,
}

/// Everything one scan found on this machine.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct CleanupPreview {
    /// The machine the files are on, so a phone knows what it is managing.
    pub machine: String,
    pub scanned_at: String,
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
    let saved = settings::update(|s| s.cleanup = next).await?;
    Ok(saved.cleanup)
}

/// Reads the machine without changing anything.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn scan_cleanup() -> CleanupPreview {
    let policy = settings::read().await.cleanup.usable();
    scan_with(policy, SystemTime::now()).await
}

/// Removes exactly the rows picked, each only after its checks pass again.
/// Ids are re-resolved through a fresh scan, so a client can never name a path
/// of its own.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn clean_cleanup(ids: Vec<String>) -> CleanupReport {
    let policy = settings::read().await.cleanup.usable();
    let preview = scan_with(policy, SystemTime::now()).await;
    clean_items(&preview.items, &ids).await
}

/// Starts the automatic pass: once a minute after launch, then every six
/// hours, each doing nothing unless the switch is on.
pub fn spawn_auto(sink: crate::sink::Sink) {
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
    auto_pass_at(SystemTime::now()).await
}

async fn auto_pass_at(now: SystemTime) -> Option<CleanupReport> {
    let policy = settings::read().await.cleanup.usable();
    if !policy.auto {
        return None;
    }
    let preview = scan_with(policy, now).await;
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
    Some(clean_items(&preview.items, &ids).await)
}

/// The scan proper, split off so tests can drive it with a fixed clock.
async fn scan_with(policy: CleanupSettings, now: SystemTime) -> CleanupPreview {
    let machine = machine_name();
    let projects = crate::projects::list_projects().await.unwrap_or_default();
    // Both sides of the settled split: an archived session is still resumable.
    let mut sessions: Vec<SessionIndexItem> = Vec::new();
    for archived in [false, true] {
        match store::list_session_index_items(archived).await {
            Ok(mut items) => sessions.append(&mut items),
            // No index means every tree could belong to a resumable session.
            // Offer nothing rather than guess, and say so.
            Err(_) => {
                return CleanupPreview {
                    machine,
                    scanned_at: chrono::Local::now().to_rfc3339(),
                    settings: policy,
                    items: Vec::new(),
                    reclaimable_bytes: 0,
                    total_bytes: 0,
                    note: Some("The session list could not be read, so cleanup is paused on this machine".to_string()),
                };
            }
        }
    }

    let mut items = Vec::new();
    for project in &projects {
        let dir = git::worktrees_dir(Path::new(&project.path));
        let Ok(mut entries) = tokio::fs::read_dir(&dir).await else { continue };
        while let Ok(Some(entry)) = entries.next_entry().await {
            let Ok(meta) = entry.metadata().await else { continue };
            if !meta.is_dir() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path().to_string_lossy().into_owned();
            // The index read above returned early on failure, so it is known here.
            let tree = scan_tree(&project.path, &name, &path, &sessions, true, policy, now).await;
            items.extend(tree);
        }
    }

    items.sort_by(|a, b| a.kind.cmp(&b.kind).then_with(|| a.name.cmp(&b.name)));
    let reclaimable_bytes = items.iter().filter(|i| taken_now(i)).map(|i| i.size_bytes).sum();
    let total_bytes = items.iter().map(|i| i.size_bytes).sum();

    CleanupPreview {
        machine,
        scanned_at: chrono::Local::now().to_rfc3339(),
        settings: policy,
        items,
        reclaimable_bytes,
        total_bytes,
        note: None,
    }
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
    /// A lock that keeps the tree: live, foreign, or one whose owner cannot be
    /// identified. A stale Wain session lock is not here, since it may clear.
    blocked_by: Option<String>,
    changed: u32,
    unpushed: u32,
    readable: bool,
}

/// One `git` call that reports failure instead of swallowing it.
async fn git_out(cwd: &Path, args: &[&str]) -> Result<String> {
    let out = tokio::process::Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .await?;
    if !out.status.success() {
        anyhow::bail!("git {} failed: {}", args.join(" "), String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// The `worktree` records of `worktree list --porcelain`, as (path, lock).
fn worktree_records(porcelain: &str) -> Vec<(PathBuf, Option<String>)> {
    let mut out = Vec::new();
    let mut current: Option<(PathBuf, Option<String>)> = None;
    for line in porcelain.lines() {
        if let Some(path) = line.strip_prefix("worktree ") {
            if let Some(done) = current.take() {
                out.push(done);
            }
            current = Some((git::resolved(Path::new(path.trim())), None));
        } else if let Some((_, lock)) = current.as_mut() {
            if line == "locked" || line.starts_with("locked ") {
                *lock = Some(line["locked".len()..].trim().to_string());
            }
        }
    }
    if let Some(done) = current {
        out.push(done);
    }
    out
}

/// The pid a Wain session lock names, and nothing else.
fn lock_pid(reason: &str) -> Option<u32> {
    let (_, rest) = reason.split_once("(pid ")?;
    rest.chars().take_while(char::is_ascii_digit).collect::<String>().parse().ok()
}

/// Whether a lock is one Wain may clear: a Claude session's lock whose process
/// is gone. Any other lock is kept, named or not: an explicit
/// `git worktree lock` for an external drive carries no pid, and unlocking it
/// is how a tree gets pulled out from under the reader.
fn stale_wain_lock(reason: &str) -> bool {
    reason.starts_with("claude session") && lock_pid(reason).is_some_and(|pid| !crate::platform::pid_alive(pid))
}

async fn read_tree(project: &Path, path: &Path) -> Reading {
    let mut reading = Reading {
        exists: path.is_dir(),
        registered: false,
        blocked_by: None,
        changed: 0,
        unpushed: 0,
        readable: false,
    };
    let Ok(porcelain) = git_out(project, &["worktree", "list", "--porcelain"]).await else { return reading };
    let records = worktree_records(&porcelain);
    let here = git::resolved(path);
    reading.registered = records.iter().any(|(p, _)| *p == here);
    if let Some((_, Some(lock))) = records.iter().find(|(p, _)| *p == here) {
        if !stale_wain_lock(lock) {
            reading.blocked_by = Some(if lock.is_empty() { "locked".to_string() } else { lock.clone() });
        }
    }
    // Explicit, since a repo can set `status.showUntrackedFiles=no` and then a
    // tree full of the reader's files reads as spotless.
    let Ok(status) = git_out(path, &["status", "--porcelain", "--untracked-files=normal"]).await else { return reading };
    reading.changed = status.lines().count() as u32;

    let branch = git_out(path, &["symbolic-ref", "--short", "-q", "HEAD"]).await.ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let exclude = branch.map(|b| format!("--exclude={b}"));
    let mut args = vec!["rev-list", "--count", "HEAD", "--not"];
    if let Some(ex) = exclude.as_deref() {
        args.push(ex);
    }
    args.extend(["--branches", "--remotes", "--tags", "--"]);
    let Ok(count) = git_out(path, &args).await else { return reading };
    reading.unpushed = count.trim().parse().unwrap_or(0);
    reading.readable = true;
    reading
}

/// One worktree and the caches inside it.
async fn scan_tree(
    project: &str,
    name: &str,
    path: &str,
    sessions: &[SessionIndexItem],
    index_known: bool,
    policy: CleanupSettings,
    now: SystemTime,
) -> Vec<CleanupItem> {
    let ours: Vec<&SessionIndexItem> = sessions.iter().filter(|i| belongs_to(i, project, name, path)).collect();
    let tree = Path::new(path);
    let reading = read_tree(Path::new(project), tree).await;
    let (size, newest) = dir_stats(tree);
    // Activity anywhere in the tree, not the root's own mtime: a write into an
    // existing subdirectory leaves the root untouched.
    let last_used = newest.or_else(|| ours.iter().filter_map(|s| session_modified(s)).max());
    let age = last_used.map(|t| now.duration_since(t).unwrap_or_default());

    let caches: Vec<(PathBuf, u64)> = cache_paths(tree).into_iter().map(|p| { let (n, _) = dir_stats(&p); (p, n) }).collect();
    let cache_bytes: u64 = caches.iter().map(|(_, n)| n).sum();
    let building = caches
        .iter()
        .any(|(p, _)| p.file_name().is_some_and(|n| n == "target") && cargo_lock_held(p));

    let (removable, reason) = if store::checkout_preserved_for_retention(tree).await.unwrap_or(true) {
        (false, "Kept: queued merge cleanup preserved this checkout".to_string())
    } else if !reading.exists {
        (true, "The worktree is already gone; only its registration is left".to_string())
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
        (true, "No session, no local changes, no unpushed commits".to_string())
    };

    let expired = removable && age.is_some_and(|a| a >= days(policy.retention_days));
    let reason = if removable && !expired {
        match age {
            Some(a) => format!("{reason}. Used {} days ago; keeps until {} days", a.as_secs() / 86_400, policy.retention_days),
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
        last_used: last_used.map(rfc3339),
        removable,
        expired,
        reason,
    }];

    for (cache_path, cache_size) in caches {
        let cache_name = cache_path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let (cache_removable, cache_reason) = cache_safety(&cache_path, tree, &ours, &reading).await;
        items.push(CleanupItem {
            id: format!("cache:{}", cache_path.to_string_lossy()),
            kind: CleanupKind::BuildCache,
            project: project.to_string(),
            name: cache_name,
            path: cache_path.to_string_lossy().into_owned(),
            size_bytes: cache_size,
            last_used: None,
            removable: cache_removable,
            expired: cache_removable,
            reason: cache_reason,
        });
    }

    items
}

fn cache_paths(tree: &Path) -> Vec<PathBuf> {
    CACHE_DIRS.iter().map(|n| tree.join(n)).filter(|p| p.is_dir()).collect()
}

/// Whether a cache inside `tree` is safe to remove right now. A cache can be
/// rebuilt, but only if it really is generated output: tracked files inside it
/// (a committed `dist/config.json`) or the reader's own untracked files keep it.
async fn cache_safety(cache: &Path, tree: &Path, sessions: &[&SessionIndexItem], reading: &Reading) -> (bool, String) {
    let name = cache.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    if reading.blocked_by.is_some() {
        return (false, "Protected: the worktree is in use or locked".to_string());
    }
    if sessions.iter().any(|s| s.status == SessionStatus::InProgress) {
        return (false, "Protected: a session in this worktree is running".to_string());
    }
    if name == "target" && cargo_lock_held(cache) {
        return (false, "Protected: a cargo build is running".to_string());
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
    (true, "Rebuildable, and no build is running".to_string())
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
        let Ok(file) = std::fs::OpenOptions::new().read(true).write(true).open(lock) else { return false };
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

/// Removes the picked rows, checking each one again first.
async fn clean_items(items: &[CleanupItem], ids: &[String]) -> CleanupReport {
    let mut report = CleanupReport::empty();
    for id in ids {
        let Some(item) = items.iter().find(|i| &i.id == id) else {
            report.skipped.push(CleanupSkipped {
                id: id.clone(),
                name: id.clone(),
                reason: "That item is no longer on this machine".to_string(),
            });
            continue;
        };
        // A manual pass takes a worktree only when it is past retention too,
        // by the design's decision: the same age and safety checks as
        // automatic. Caches are the exception, rebuildable and on demand.
        if !taken_now(item) {
            report.skipped.push(CleanupSkipped {
                id: item.id.clone(),
                name: item.name.clone(),
                reason: if item.removable { "Still inside the retention period".to_string() } else { item.reason.clone() },
            });
            continue;
        }
        match remove(item).await {
            Ok(()) => {
                report.freed_bytes += item.size_bytes;
                report.removed.push(CleanupRemoved {
                    id: item.id.clone(),
                    name: item.name.clone(),
                    size_bytes: item.size_bytes,
                });
            }
            Err(e) => report.skipped.push(CleanupSkipped {
                id: item.id.clone(),
                name: item.name.clone(),
                reason: format!("{e:#}"),
            }),
        }
    }
    report
}

/// One removal, re-establishing every check at the last moment: a scan a
/// minute ago is not a promise about now, and this is the only place that
/// deletes anything.
async fn remove(item: &CleanupItem) -> Result<()> {
    match item.kind {
        CleanupKind::Worktree => {
            // Sessions first: the index is the only record that a tree can be
            // resumed. A read failure keeps it, exactly as in the scan.
            let mut sessions = Vec::new();
            for archived in [false, true] {
                let mut items = store::list_session_index_items(archived)
                    .await
                    .map_err(|e| anyhow::anyhow!("could not read the session list: {e:?}"))?;
                sessions.append(&mut items);
            }
            if sessions.iter().any(|s| belongs_to(s, &item.project, &item.name, &item.path)) {
                anyhow::bail!("A session started using it, so it was kept");
            }

            let tree = Path::new(&item.path);
            let mut branch = None;
            if tree.is_dir() {
                let reading = read_tree(Path::new(&item.project), tree).await;
                if let Some(lock) = &reading.blocked_by {
                    anyhow::bail!("It is locked or in use ({lock}), so it was kept");
                }
                if !reading.readable {
                    anyhow::bail!("Its git state could not be read, so it was kept");
                }
                if !reading.registered {
                    anyhow::bail!("It is not a registered worktree of this project, so it was kept");
                }
                if reading.changed > 0 {
                    anyhow::bail!("It has local changes now, so it was kept");
                }
                if reading.unpushed > 0 {
                    anyhow::bail!("It has commits only it holds now, so it was kept");
                }
                if cache_paths(tree).iter().any(|c| c.file_name().is_some_and(|n| n == "target") && cargo_lock_held(c)) {
                    anyhow::bail!("A cargo build is running in it, so it was kept");
                }
                branch = git::current_branch(&item.path).await;
            }
            // Retention owns only this registration. Another checkout may be temporarily absent.
            if store::checkout_preserved_for_retention(tree).await? {
                anyhow::bail!("Queued merge cleanup preserved this checkout");
            }
            git::remove_worktree_targeted(&item.project, &item.path, branch.as_deref()).await?;
        }
        CleanupKind::BuildCache => {
            let path = Path::new(&item.path);
            if !path.is_dir() {
                return Ok(());
            }
            let tree = path.parent().unwrap_or(path);
            if item.name == "target" && cargo_lock_held(path) {
                anyhow::bail!("A cargo build started in it, so it was kept");
            }
            match git_out(tree, &["ls-files", "--", &item.name]).await {
                Ok(out) if out.trim().is_empty() => {}
                Ok(_) => anyhow::bail!("It holds tracked files, so it was kept"),
                Err(e) => anyhow::bail!("Could not check what it holds: {e:#}"),
            }
            match git_out(tree, &["status", "--porcelain", "--untracked-files=normal", "--", &item.name]).await {
                Ok(out) if out.trim().is_empty() => {}
                Ok(_) => anyhow::bail!("It holds files you changed, so it was kept"),
                Err(e) => anyhow::bail!("Could not check what it holds: {e:#}"),
            }
            tokio::fs::remove_dir_all(path).await?;
        }
    }
    Ok(())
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
fn dir_stats(path: &Path) -> (u64, Option<SystemTime>) {
    let mut total = 0u64;
    let mut newest: Option<SystemTime> = None;
    let mut seen = 0usize;
    let mut stack = vec![path.to_path_buf()];
    while let Some(next) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&next) else { continue };
        for entry in entries.flatten() {
            seen += 1;
            if seen > MAX_WALK_ENTRIES {
                return (total, newest);
            }
            let Ok(meta) = entry.metadata() else { continue };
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
    (total, newest)
}

fn dir_size(path: &Path) -> u64 {
    dir_stats(path).0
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
    use crate::session::Harness;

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
        assert_eq!(dir_size(&dir), 8);
        // A missing directory is zero, not a panic.
        assert_eq!(dir_size(&dir.join("nope")), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Protection is decided by the checks, not the clock: a fresh tree with a
    /// live session stays, and an old one with none may go.
    #[tokio::test]
    async fn age_alone_never_makes_a_worktree_removable() {
        let dir = std::env::temp_dir().join(format!("wain-cleanup-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let run = |args: &[&str]| std::process::Command::new("git").args(args).current_dir(&dir).output().unwrap();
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
        let rows = scan_tree(&project, "one", &at, &with_session, true, policy, long_ago).await;
        let tree_row = rows.iter().find(|r| r.kind == CleanupKind::Worktree).unwrap();
        assert!(!tree_row.removable, "a session kept it: {}", tree_row.reason);
        assert!(!tree_row.expired);

        // No session at all: clean, old and therefore removable.
        let rows = scan_tree(&project, "one", &at, &[], true, policy, long_ago).await;
        let tree_row = rows.iter().find(|r| r.kind == CleanupKind::Worktree).unwrap();
        assert!(tree_row.removable, "{}", tree_row.reason);
        assert!(tree_row.expired);

        // A dirty file protects it again, however old.
        std::fs::write(tree.join("new.txt"), "mine").unwrap();
        let rows = scan_tree(&project, "one", &at, &[], true, policy, long_ago).await;
        let tree_row = rows.iter().find(|r| r.kind == CleanupKind::Worktree).unwrap();
        assert!(!tree_row.removable);
        assert!(tree_row.reason.contains("local changes or untracked"), "{}", tree_row.reason);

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
            crate::projects::add_project(project_path).await.unwrap();
            set_cleanup_settings(true, 1).await.unwrap();

            let mut row = crate::tests::session_row("held-merge", project_path, None);
            row.cwd = tree.clone();
            row.worktree_name = Some("preserved".into());
            let created = row.created.clone();
            store::append_session_index_item(row).await.unwrap();
            let request = uuid::Uuid::new_v4().to_string();
            let sink = crate::Sink::new(|_, _| {});
            crate::finish_held_session("held-merge", &created, false, &request, None, None, None, true, sink.clone())
                .await.unwrap();
            run(&["worktree", "remove", "--force", &tree]);
            run(&["worktree", "add", "-q", &tree, "worktree-preserved"]);
            assert!(crate::delete_session("held-merge", sink.clone()).await.unwrap());
            drop(crate::session_processes::lock("held-merge").await);
            assert!(store::get_session_index_item("held-merge").await.unwrap().is_none());

            let mut row = crate::tests::session_row("returning-merge", project_path, None);
            row.cwd = returning.clone();
            row.worktree_name = Some("returning".into());
            let created = row.created.clone();
            store::append_session_index_item(row).await.unwrap();
            let request = uuid::Uuid::new_v4().to_string();
            crate::finish_held_session("returning-merge", &created, false, &request, None, None, None, true, sink.clone())
                .await.unwrap();
            crate::set_session_flags("returning-merge", Some(false), None, None, None, sink.clone()).await.unwrap();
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

            let next_year = SystemTime::now() + days(365);
            assert!(store::checkout_preserved_for_retention(Path::new(&returning)).await.unwrap());
            let report = auto_pass_at(next_year).await.unwrap();
            assert!(report.removed.iter().any(|removed| removed.name == "unrelated"));
            assert!(!Path::new(&unrelated).exists());
            assert_eq!(std::fs::read_to_string(registration.join("gitdir")).unwrap(), gitdir);
            std::fs::rename(&temporary, &returning).unwrap();
            assert!(store::checkout_preserved_for_retention(Path::new(&returning)).await.unwrap());
            assert_eq!(std::fs::read_to_string(Path::new(&returning).join("uncommitted")).unwrap(), "keep my work");
            std::fs::remove_file(Path::new(&returning).join("uncommitted")).unwrap();

            assert!(auto_pass_at(next_year).await.is_none());
            assert!(Path::new(&tree).join(".git").exists());
            assert!(Path::new(&returning).join(".git").exists());

            run(&["worktree", "remove", "--force", &tree]);
            run(&["worktree", "add", "-q", &tree, "worktree-preserved"]);
            run(&["worktree", "remove", "--force", &returning]);
            run(&["worktree", "add", "-q", &returning, "worktree-returning"]);
            let report = auto_pass_at(next_year).await.unwrap();
            assert!(report.removed.iter().any(|removed| removed.name == "preserved"));
            assert!(!Path::new(&tree).exists());
            assert!(report.removed.iter().any(|removed| removed.name == "returning"));
            assert!(!Path::new(&returning).exists());
        });
    }
}
