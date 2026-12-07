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
    path::Path,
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
    /// Sum of every removable row.
    pub reclaimable_bytes: u64,
    /// Sum of every row, kept or not.
    pub total_bytes: u64,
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
    let policy = settings::read().await.cleanup.usable();
    if !policy.auto {
        return None;
    }
    let preview = scan_with(policy, SystemTime::now()).await;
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
        if let Ok(mut items) = store::list_session_index_items(archived).await {
            sessions.append(&mut items);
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
            let tree = scan_tree(&project.path, &name, &path, &sessions, policy, now).await;
            items.extend(tree);
        }
    }

    items.sort_by(|a, b| a.kind.cmp(&b.kind).then_with(|| a.name.cmp(&b.name)));
    let reclaimable_bytes = items.iter().filter(|i| i.removable).map(|i| i.size_bytes).sum();
    let total_bytes = items.iter().map(|i| i.size_bytes).sum();

    CleanupPreview {
        machine,
        scanned_at: chrono::Local::now().to_rfc3339(),
        settings: policy,
        items,
        reclaimable_bytes,
        total_bytes,
    }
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
    let last_used = dir_modified(Path::new(path));
    let age = last_used.map(|t| now.duration_since(t).unwrap_or_default());

    // The tree's reading, plus what no git command can say.
    let disposition = git::worktree_disposition(path, project).await;
    // A directory that exists but is not a readable checkout is the case this
    // guard exists for: every git check would quietly answer zero.
    let readable = !Path::new(path).is_dir() || git::head_tree(path).await.is_some();

    let (removable, reason) = if !disposition.exists {
        (true, "The worktree is already gone; only its registration is left".to_string())
    } else if let Some(reason) = &disposition.locked_by {
        (false, format!("In use by another session ({reason})"))
    } else if !readable {
        (false, "Could not read this worktree, so its safety is unknown".to_string())
    } else if !ours.is_empty() {
        let open = ours.iter().any(|i| !i.archived);
        (
            false,
            if open {
                "A session still uses this worktree".to_string()
            } else {
                "A settled session can still be resumed from it".to_string()
            },
        )
    } else if disposition.changed_files > 0 {
        (false, format!("{} changed or untracked files would be lost", disposition.changed_files))
    } else if disposition.unpushed_commits > 0 {
        (false, format!("{} commits exist only on this branch", disposition.unpushed_commits))
    } else {
        (true, "No session, no local changes, no unpushed commits".to_string())
    };

    let expired = removable && age.is_some_and(|a| a >= days(policy.retention_days));
    let size = dir_size(Path::new(path));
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
        size_bytes: size,
        last_used: last_used.map(rfc3339),
        removable,
        expired,
        reason,
    }];

    for cache in CACHE_DIRS {
        let cache_path = Path::new(path).join(cache);
        if !cache_path.is_dir() {
            continue;
        }
        let (cache_removable, cache_reason) = cache_safety(&cache_path, &ours, &disposition).await;
        items.push(CleanupItem {
            id: format!("cache:{}", cache_path.to_string_lossy()),
            kind: CleanupKind::BuildCache,
            project: project.to_string(),
            name: cache.to_string(),
            path: cache_path.to_string_lossy().into_owned(),
            size_bytes: dir_size(&cache_path),
            last_used: dir_modified(&cache_path).map(rfc3339),
            removable: cache_removable,
            expired: cache_removable && age.is_some_and(|a| a >= days(policy.retention_days)),
            reason: cache_reason,
        });
    }

    items
}

/// Whether a cache inside `tree` is safe to remove right now. A cache is not
/// kept for the session the way the tree is: it can be rebuilt. But a build
/// holding it open loses its output, so a busy session or a held cargo lock
/// keeps it.
async fn cache_safety(
    cache: &Path,
    sessions: &[&SessionIndexItem],
    tree: &git::WorktreeDisposition,
) -> (bool, String) {
    if tree.locked_by.is_some() {
        return (false, "Protected: the worktree is in use by another session".to_string());
    }
    if sessions.iter().any(|s| s.status == SessionStatus::InProgress) {
        return (false, "Protected: a session in this worktree is running".to_string());
    }
    if cache.file_name().is_some_and(|n| n == "target") && cargo_lock_held(cache).await {
        return (false, "Protected: a cargo build is running".to_string());
    }
    (true, "Rebuildable, and no build is running".to_string())
}

/// Whether cargo holds its lock under this `target/`. Cargo takes an OS lock on
/// `<target>/<profile>/.cargo-lock` for the life of a build, so a non-blocking
/// try is an honest answer; a directory with no lock file has no build.
async fn cargo_lock_held(target: &Path) -> bool {
    for profile in ["debug", "release"] {
        let lock = target.join(profile).join(".cargo-lock");
        if !lock.exists() {
            continue;
        }
        if let Ok(file) = std::fs::OpenOptions::new().read(true).write(true).open(&lock) {
            #[cfg(unix)]
            {
                use std::os::fd::AsRawFd;
                // SAFETY: `file` owns a valid descriptor for this call, and
                // flock neither reads nor frees it.
                let held = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0;
                if held {
                    return true;
                }
                // Give it straight back; the lock was only a question.
                unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_UN) };
            }
        }
    }
    false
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
        let allowed = match item.kind {
            CleanupKind::Worktree => item.expired,
            CleanupKind::BuildCache => item.removable,
        };
        if !allowed {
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

/// One removal, re-establishing the tree's safety at the last moment: a scan
/// a minute ago is not a promise about now.
async fn remove(item: &CleanupItem) -> Result<()> {
    match item.kind {
        CleanupKind::Worktree => {
            if Path::new(&item.path).is_dir() {
                let disposition = git::worktree_disposition(&item.path, &item.project).await;
                if disposition.locked_by.is_some()
                    || disposition.changed_files > 0
                    || disposition.unpushed_commits > 0
                {
                    anyhow::bail!("It changed since the scan, so it was kept");
                }
            }
            let branch = git::current_branch(&item.path).await;
            git::remove_worktree(&item.project, &item.path, branch.as_deref()).await?;
        }
        CleanupKind::BuildCache => {
            let path = Path::new(&item.path);
            if !path.is_dir() {
                return Ok(());
            }
            if item.name == "target" && cargo_lock_held(path).await {
                anyhow::bail!("A cargo build started in it, so it was kept");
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

fn days(n: u32) -> Duration {
    Duration::from_secs(u64::from(n) * 86_400)
}

fn dir_modified(path: &Path) -> Option<SystemTime> {
    std::fs::symlink_metadata(path).ok()?.modified().ok()
}

fn rfc3339(t: SystemTime) -> String {
    chrono::DateTime::<chrono::Utc>::from(t).with_timezone(&chrono::Local).to_rfc3339()
}

/// A directory's apparent size, following no symlink, capped so a huge tree
/// cannot stall the scan. Errors count what was read: an estimate, never a
/// reason to call something unsafe.
fn dir_size(path: &Path) -> u64 {
    let mut total = 0u64;
    let mut seen = 0usize;
    let mut stack = vec![path.to_path_buf()];
    while let Some(next) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&next) else { continue };
        for entry in entries.flatten() {
            seen += 1;
            if seen > MAX_WALK_ENTRIES {
                return total;
            }
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_dir() {
                stack.push(entry.path());
            } else if meta.is_file() {
                total += meta.len();
            }
        }
    }
    total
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
        let rows = scan_tree(&project, "one", &at, &with_session, policy, long_ago).await;
        let tree_row = rows.iter().find(|r| r.kind == CleanupKind::Worktree).unwrap();
        assert!(!tree_row.removable, "a session kept it: {}", tree_row.reason);
        assert!(!tree_row.expired);

        // No session at all: clean, old and therefore removable.
        let rows = scan_tree(&project, "one", &at, &[], policy, long_ago).await;
        let tree_row = rows.iter().find(|r| r.kind == CleanupKind::Worktree).unwrap();
        assert!(tree_row.removable, "{}", tree_row.reason);
        assert!(tree_row.expired);

        // A dirty file protects it again, however old.
        std::fs::write(tree.join("new.txt"), "mine").unwrap();
        let rows = scan_tree(&project, "one", &at, &[], policy, long_ago).await;
        let tree_row = rows.iter().find(|r| r.kind == CleanupKind::Worktree).unwrap();
        assert!(!tree_row.removable);
        assert!(tree_row.reason.contains("changed or untracked"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
