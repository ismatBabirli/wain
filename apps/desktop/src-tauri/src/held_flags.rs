//! Set aside, or brought back, while the session's server is down (#1050).
//!
//! A task on a stopped sandbox is often the very one somebody wants out of the
//! way, and only its own server can write its row. So the flag is held here,
//! beside this server's sessions, in `held-flags.json`: the app draws it at once
//! off `held_flags_changed`, and [`run`] writes it to the task's server once
//! that answers. The app asks for that write at once when it sees the server
//! reconnect (`flush_held_flags`), so the row never waits out a backoff.
//!
//! Ending a task can also wait for its host. Only that host can verify and
//! stop the processes it launched.

use crate::{events::now_rfc3339, store};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, LazyLock, Mutex},
};

/// This server's own id in a held flag's `machine` — the desktop's `local`,
/// also spelled by the desktop-only connection list.
pub(crate) const LOCAL: &str = "local";

/// One session's flag, waiting on its server.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Held {
    /// The machine's id in `servers.json`, the app's server id too.
    pub machine: String,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created: Option<String>,
    /// Absent on a held settle, which sets nothing else.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aside: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived: Option<bool>,
    /// The merge requested removal of the session's worktree.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub remove_worktree: bool,
    /// The branch the merged PR came from, on a settle the server held for a
    /// card merge. The settle lands only while the task is still idle on it:
    /// one that moved on while its machine was down keeps its work.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head: Option<String>,
    /// Archive or delete requested against a row the client already saw.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end: Option<End>,
    // Durable receipt retrieval has no sidebar overlay or queued mutation.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    receipt_only: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    archive_update_required: bool,
    /// When it was held. Bringing one back restarts the sidebar's three-day
    /// clock, so the app reads this as the row's `modified` until it lands.
    pub at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct End {
    pub created: String,
    pub delete: bool,
    pub request: String,
}

impl Held {
    /// The owner generation this action can change, when the caller knew it.
    pub(crate) fn generation(&self) -> Option<&str> {
        self.end.as_ref().map(|end| end.created.as_str()).or(self.created.as_deref())
    }

    /// Projects the queued action onto facts from its direct owner and generation.
    pub(crate) fn overlay(&self, owner: &str, item: &mut store::SessionIndexItem) {
        if self.machine != owner || self.session_id != item.session_id || self.receipt_only {
            return;
        }
        match self.generation() {
            Some(created) if created == item.created => {}
            None if self.archived.is_none() && !self.remove_worktree => {}
            _ => return,
        }
        item.aside = self.aside.unwrap_or(item.aside);
        item.pinned = self.pinned.unwrap_or(item.pinned);
        item.archived = self.end.as_ref().is_some_and(|end| end.delete) || self.archived.unwrap_or(item.archived);
        if self.aside == Some(false) {
            let held = chrono::DateTime::parse_from_rfc3339(&self.at);
            let modified = chrono::DateTime::parse_from_rfc3339(&item.modified);
            if matches!((held, modified), (Ok(held), Ok(modified)) if held > modified) {
                item.modified.clone_from(&self.at);
            }
        }
    }

    fn targets(&self, session_id: &str, created: Option<&str>, machine: Option<&str>) -> bool {
        !self.receipt_only && self.session_id == session_id && self.generation() == created
            && machine.is_none_or(|machine| self.machine == machine)
    }
}

fn supersede(list: &mut Vec<Held>, matches: impl Fn(&Held) -> bool) {
    list.retain_mut(|held| {
        if !matches(held) {
            return true;
        }
        // The action can be dropped even if its reply never reached this server.
        held.receipt_only = held.end.as_ref().is_some_and(|end| !end.delete);
        held.receipt_only
    });
}

/// A host acknowledges the action or refuses it. RPC errors leave it queued.
#[derive(Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub(crate) enum EndOutcome {
    Applied {
        item: Option<Box<store::SessionIndexItem>>,
        #[serde(default, skip_serializing_if = "Option::is_none", rename = "cleanupWarning")]
        cleanup_warning: Option<String>,
    },
    CheckoutKept { item: Option<Box<store::SessionIndexItem>>, message: String },
    Refused { message: String },
    ReceiptPending { message: String },
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Reopened {
    pub(crate) item: store::SessionIndexItem,
    pub(crate) targets: Vec<store::ArchiveTarget>,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
pub(crate) enum ReopenOwnerOp {
    Version,
    Fenced,
    Flags,
    Receipt,
    ReceiptSupport,
}

impl ReopenOwnerOp {
    /// The host bridge only carries reopen and receipt operations.
    pub(crate) fn command(self) -> &'static str {
        match self {
            Self::Version => "session_reopen_version",
            Self::Fenced => "reopen_session_fenced",
            Self::Flags => "set_session_flags",
            Self::Receipt => "superseded_merge_warning",
            Self::ReceiptSupport => "archive_fence_supported",
        }
    }

    /// An ambient receipt retry can use a relay but cannot dispatch an Archive.
    #[cfg(any(feature = "desktop", test))]
    pub(crate) fn relay_receipt(self) -> bool {
        matches!(self, Self::Receipt | Self::ReceiptSupport)
    }
}

#[derive(Serialize, Deserialize)]
pub(crate) struct ReopenOwnerCall {
    pub(crate) machine: String,
    pub(crate) op: ReopenOwnerOp,
    pub(crate) args: serde_json::Value,
}

#[derive(Serialize, Deserialize)]
pub(crate) enum ReopenOwnerReply {
    NoRoute,
    Transport(String),
    Answer(Result<serde_json::Value, serde_json::Value>),
}

pub(crate) const RELAY_RECEIPT_WAIT: std::time::Duration = std::time::Duration::from_secs(3);

impl EndOutcome {
    /// Acknowledges the request after the owner has recorded its effects.
    pub(crate) fn applied(item: Option<store::SessionIndexItem>) -> Self {
        Self::Applied { item: item.map(Box::new), cleanup_warning: None }
    }
}

/// The file is rewritten whole by the app's calls, the CLI's and the flush.
static FILE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn path() -> anyhow::Result<PathBuf> {
    Ok(store::get_home_app_dir().await?.join("held-flags.json"))
}

/// Every flag waiting on its server.
pub async fn list() -> Vec<Held> {
    read_queue().await.into_iter().filter(|held| !held.receipt_only).collect()
}

async fn read_queue() -> Vec<Held> {
    let Ok(path) = path().await else { return Vec::new() };
    store::read_json(&path).await.unwrap_or_default()
}

/// Which machine holds `session_id`, as far as a flag held for it says.
pub async fn machine_of(session_id: &str) -> Option<String> {
    list().await.into_iter().find(|h| h.session_id == session_id).map(|h| h.machine)
}

/// Rewrites the list through `change`, answering whether it moved.
async fn edit(change: impl FnOnce(&mut Vec<Held>)) -> anyhow::Result<bool> {
    let _guard = FILE.lock().await;
    let path = path().await?;
    let mut list: Vec<Held> = store::read_json(&path).await?;
    let before = list.clone();
    change(&mut list);
    if list == before {
        return Ok(false);
    }
    store::write_atomic(&path, serde_json::to_string_pretty(&list)?).await?;
    Ok(true)
}

/// Holds `aside` (and `pinned`) for `session_id` on `machine`, replacing what
/// was held for it: the newest press is the one the reader means.
pub async fn hold(machine: &str, session_id: &str, created: Option<&str>, aside: bool, pinned: Option<bool>) -> anyhow::Result<Held> {
    put(Held {
        machine: machine.into(),
        session_id: session_id.into(),
        created: created.map(str::to_owned),
        aside: Some(aside),
        pinned,
        archived: None,
        remove_worktree: false,
        head: None,
        end: None,
        receipt_only: false,
        archive_update_required: false,
        at: now_rfc3339(),
    })
    .await
}

/// Holds a settle for `session_id` on `machine`, whose PR was merged from here
/// while it was down.
pub async fn hold_settle(machine: &str, session_id: &str, created: Option<String>, remove_worktree: bool) -> anyhow::Result<Held> {
    let lock = machine_lock(machine);
    let _writing = lock.lock().await;
    put(Held {
        machine: machine.into(),
        session_id: session_id.into(),
        created: None,
        aside: None,
        pinned: None,
        archived: Some(true),
        remove_worktree,
        head: None,
        end: created.map(|created| End { created, delete: false, request: uuid::Uuid::new_v4().to_string() }),
        receipt_only: false,
        archive_update_required: false,
        at: now_rfc3339(),
    })
    .await
}

async fn put(held: Held) -> anyhow::Result<Held> {
    let lock = dispatch_lock(&held.machine);
    let _dispatch = lock.lock().await;
    edit(|list| {
        supersede(list, |h| h.targets(&held.session_id, held.generation(), Some(&held.machine)));
        list.push(held.clone());
    })
    .await?;
    Ok(held)
}

type MachineLocks = LazyLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>;
// Keep flushes, connected Send and unhold ordered across the host.
static MACHINES: MachineLocks = LazyLock::new(Default::default);
// A new held flag can replace later entries while the flush is between RPCs.
static DISPATCH: MachineLocks = LazyLock::new(Default::default);

fn machine_lock(machine: &str) -> Arc<tokio::sync::Mutex<()>> {
    lock_for(&MACHINES, machine)
}

fn dispatch_lock(machine: &str) -> Arc<tokio::sync::Mutex<()>> {
    lock_for(&DISPATCH, machine)
}

fn lock_for(locks: &MachineLocks, machine: &str) -> Arc<tokio::sync::Mutex<()>> {
    locks.lock().unwrap_or_else(|e| e.into_inner()).entry(machine.to_string()).or_default().clone()
}

/// Drops what is held for `session_id`, once any flush writing it has
/// finished, so the caller's own write to that server lands last. Answers
/// what was held, landed meanwhile or not: a flag that did land may need
/// undoing by the caller.
pub async fn unhold(session_id: &str, created: Option<&str>, machine: Option<&str>) -> anyhow::Result<Option<Held>> {
    let Some(held) = list().await.into_iter().find(|h| h.targets(session_id, created, machine)) else { return Ok(None) };
    let lock = machine_lock(&held.machine);
    let _writing = lock.lock().await;
    edit(|list| supersede(list, |h| h.targets(session_id, created, Some(&held.machine)))).await?;
    Ok(Some(held))
}

/// Flags a flush wrote lately, by session and the time they were held. What
/// [`release`] reads to tell a flag that landed during a send from one that
/// was dropped or replaced. Kept by age, never by count, so a burst of other
/// flags cannot push out one a send still in flight will ask about.
static LANDED: Mutex<Vec<(Held, std::time::Instant)>> = Mutex::new(Vec::new());

/// Outlasts any send, a sandbox's 6-minute resume included.
const LANDED_FOR: std::time::Duration = std::time::Duration::from_secs(30 * 60);

fn note_landed(held: &Held) {
    let mut landed = LANDED.lock().unwrap_or_else(|e| e.into_inner());
    landed.retain(|(_, when)| when.elapsed() < LANDED_FOR);
    landed.push((held.clone(), std::time::Instant::now()));
}

/// What became of a flag held when a send went out.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Released {
    /// Still held, and dropped now: it never reached the server.
    Held,
    /// A flush wrote it to the server, possibly after the send landed.
    Landed,
    /// The reader chose again since; that newer flag stays held.
    Newer,
    /// Dropped some other way.
    Gone,
}

/// Settles the flag held at `at` once a message has reached its session,
/// behind any flush writing it.
pub async fn release(session_id: &str, at: &str, created: Option<&str>, machine: Option<&str>) -> anyhow::Result<Released> {
    let Some(held) = list().await.into_iter().find(|h| h.targets(session_id, created, machine)) else {
        return Ok(took_landed(session_id, at, created, machine));
    };
    let lock = machine_lock(&held.machine);
    let _writing = lock.lock().await;
    let machine = Some(held.machine.as_str());
    match list().await.into_iter().find(|h| h.targets(session_id, created, machine)) {
        Some(held) if held.at == at => {
            edit(|list| supersede(list, |h| h == &held)).await?;
            Ok(Released::Held)
        }
        Some(_) => Ok(Released::Newer),
        None => Ok(took_landed(session_id, at, created, machine)),
    }
}

fn took_landed(session_id: &str, at: &str, created: Option<&str>, machine: Option<&str>) -> Released {
    let mut landed = LANDED.lock().unwrap_or_else(|e| e.into_inner());
    match landed.iter().position(|(held, _)| held.at == at && held.targets(session_id, created, machine)) {
        Some(i) => {
            landed.remove(i);
            Released::Landed
        }
        None => Released::Gone,
    }
}

#[cfg(any(feature = "serve", feature = "desktop"))]
mod flush {
    use super::*;
    use crate::{machines, sink::Sink};
    use serde_json::{json, Value};
    use std::collections::{HashMap, HashSet};
    use std::time::{Duration, Instant};

    /// How often a held flag is tried while nothing says its server is back.
    const POLL: Duration = Duration::from_secs(30);
    /// A stopped sandbox costs a login per try, so a dead one is tried every
    /// few minutes at most. The app's reconnect skips the wait.
    const BACKOFF_CAP: Duration = Duration::from_secs(300);
    const RELAY_ASIDE_UNSUPPORTED: &str = "Offline Set Aside is unavailable for this relayed host. Reconnect and try again.";
    const RELAY_SETTLE_UNSUPPORTED: &str = "Reconnect to the relayed host to archive the merged task.";
    const UPDATE_ARCHIVE_OWNER: &str = "Update Wain on that host and try again.";

    static BACKOFF: LazyLock<Mutex<HashMap<String, (Instant, Duration)>>> = LazyLock::new(Default::default);

    /// What `held_flags_changed` carries: everything still held, and the rows
    /// a flush just wrote, as their servers answered them.
    #[derive(Debug, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct Changed {
        pub held: Vec<Held>,
        pub landed: Vec<Landed>,
        #[serde(skip_serializing_if = "Vec::is_empty")]
        pub refused: Vec<String>,
    }

    #[derive(Debug, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct Landed {
        pub server: String,
        pub item: Value,
        /// Why a held settle's worktree removal failed, for the app's notice;
        /// the settle itself landed and is not tried again.
        #[serde(skip_serializing_if = "Option::is_none")]
        pub worktree_error: Option<String>,
    }

    #[derive(Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct CleanupWarning {
        id: String,
        machine: String,
        session_id: String,
        end: End,
        message: String,
    }

    impl CleanupWarning {
        fn belongs_to(&self, held: &Held) -> bool {
            self.machine == held.machine && self.session_id == held.session_id && held.end.as_ref() == Some(&self.end)
        }
    }

    async fn warnings_path() -> anyhow::Result<PathBuf> {
        Ok(path().await?.with_file_name("held-cleanup-warnings.json"))
    }

    async fn save_cleanup_warning(held: &Held, end: &End, message: String) -> anyhow::Result<()> {
        let _guard = FILE.lock().await;
        let path = warnings_path().await?;
        let mut warnings: Vec<CleanupWarning> = store::read_json(&path).await?;
        if !warnings.iter().any(|warning| warning.belongs_to(held)) {
            warnings.push(CleanupWarning {
                id: uuid::Uuid::new_v4().to_string(),
                machine: held.machine.clone(),
                session_id: held.session_id.clone(),
                end: end.clone(),
                message,
            });
            store::write_private_atomic(&path, &serde_json::to_vec(&warnings)?)?;
        }
        Ok(())
    }

    /// A warning becomes readable after its held request has been cleared.
    pub async fn pending_cleanup_warnings() -> anyhow::Result<Vec<CleanupWarning>> {
        let _guard = FILE.lock().await;
        let held: Vec<Held> = store::read_json(&path().await?).await?;
        let mut warnings: Vec<CleanupWarning> = store::read_json(&warnings_path().await?).await?;
        warnings.retain(|warning| !held.iter().any(|held| warning.belongs_to(held)));
        Ok(warnings)
    }

    /// Acknowledges warnings only after the desktop delivered them.
    pub async fn ack_cleanup_warnings(ids: Vec<String>) -> anyhow::Result<()> {
        let _guard = FILE.lock().await;
        let held: Vec<Held> = store::read_json(&path().await?).await?;
        let path = warnings_path().await?;
        let mut warnings: Vec<CleanupWarning> = store::read_json(&path).await?;
        let before = warnings.len();
        warnings.retain(|warning| !ids.contains(&warning.id) || held.iter().any(|held| warning.belongs_to(held)));
        if warnings.len() != before {
            store::write_private_atomic(&path, &serde_json::to_vec(&warnings)?)?;
        }
        Ok(())
    }

    #[cfg(test)]
    #[test]
    fn superseding_or_unholding_a_restored_row_keeps_the_old_delete() {
        const TEST: &str = "held_flags::flush::superseding_or_unholding_a_restored_row_keeps_the_old_delete";
        const ORIGINAL: &str = "2026-12-01T00:00:00Z";
        const RESTORED: &str = "2026-12-02T00:00:00Z";
        crate::tests::in_disposable_home(TEST, async {
            let old = put(Held {
                machine: "fixture-host".into(),
                session_id: "restored".into(),
                created: None,
                aside: None,
                pinned: None,
                archived: None,
                remove_worktree: false,
                head: None,
                end: Some(End { created: ORIGINAL.into(), delete: true, request: uuid::Uuid::new_v4().to_string() }),
                receipt_only: false,
                archive_update_required: false,
                at: ORIGINAL.into(),
            }).await.unwrap();
            hold("fixture-host", "restored", Some(RESTORED), true, None).await.unwrap();
            let new = hold_settle("fixture-host", "restored", Some(RESTORED.into()), true).await.unwrap();
            assert_eq!(list().await, vec![old.clone(), new.clone()]);
            assert!(unhold("restored", None, None).await.unwrap().is_none());
            assert_eq!(release("restored", &old.at, Some(RESTORED), Some("fixture-host")).await.unwrap(), Released::Newer);
            unhold("restored", Some(RESTORED), Some("fixture-host")).await.unwrap();
            assert_eq!(list().await, vec![old.clone()]);
            assert_eq!(read_queue().await, vec![old, Held { receipt_only: true, ..new }]);
        });
    }

    #[cfg(test)]
    #[test]
    fn set_aside_cannot_overtake_dispatch_or_leave_a_stale_archive() {
        const TEST: &str = "held_flags::flush::set_aside_cannot_overtake_dispatch_or_leave_a_stale_archive";
        crate::tests::in_disposable_home(TEST, async {
            let created = "2026-12-01T00:00:00Z";
            let old = hold_settle("fixture-host", "row", Some(created.into()), true).await.unwrap();
            let dispatch = dispatch_lock(&old.machine);
            let in_flight = dispatch.lock().await;
            let mut aside = Box::pin(hold(&old.machine, &old.session_id, Some(created), true, None));
            assert!(futures_util::poll!(&mut aside).is_pending());
            drop(in_flight);
            let new = aside.await.unwrap();

            assert!(lock_current_action(&old).await.is_none());
            let (_dispatch, pending) = lock_current_action(&new).await.unwrap();
            assert_eq!(pending, vec![Held { receipt_only: true, ..old }, new]);
        });
    }

    #[cfg(test)]
    #[test]
    fn a_waiting_owner_does_not_block_another_hosts_flush() {
        const TEST: &str = "held_flags::flush::a_waiting_owner_does_not_block_another_hosts_flush";
        crate::tests::in_disposable_home(TEST, async {
            let waiting = hold("a-waiting-host", "first", None, true, None).await.unwrap();
            hold("b-other-host", "second", None, true, None).await.unwrap();
            let lock = machine_lock(&waiting.machine);
            let guard = lock.lock().await;
            let flushing = tokio::spawn(async { flush(&Sink::new(|_, _| {}), None).await });
            tokio::time::timeout(Duration::from_secs(2), async {
                while list().await.len() > 1 {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }).await.unwrap();
            assert_eq!(list().await, vec![waiting]);
            drop(guard);
            flushing.await.unwrap();
        });
    }

    #[cfg(test)]
    #[test]
    fn relay_only_aside_is_refused_and_a_preexisting_overlay_is_cleared() {
        const TEST: &str = "held_flags::flush::relay_only_aside_is_refused_and_a_preexisting_overlay_is_cleared";
        crate::tests::in_disposable_home(TEST, async {
            let machine = "via-fixture";
            let created = "2026-12-01T00:00:00Z";
            let (notices, mut received) = tokio::sync::mpsc::unbounded_channel();
            let sink = Sink::new(move |name, payload| {
                if name == "held_flags_changed" {
                    notices.send(payload).unwrap();
                }
            });
            let refused = hold_and_announce(machine.into(), "new".into(), Some(created.into()), true, None, sink.clone()).await;
            assert_eq!(refused.unwrap_err(), RELAY_ASIDE_UNSUPPORTED);
            assert!(list().await.is_empty());
            assert!(received.try_recv().is_err());

            let archive = hold_settle(machine, "archive", Some(created.into()), true).await.unwrap();
            hold(machine, "old", Some(created), true, None).await.unwrap();
            hold(machine, "legacy", None, false, None).await.unwrap();
            flush(&sink, Some(machine)).await;
            assert_eq!(received.try_recv().unwrap()["refused"], json!([RELAY_ASIDE_UNSUPPORTED]));
            assert_eq!(read_queue().await, vec![archive]);
        });
    }

    #[cfg(test)]
    #[test]
    fn refusing_relay_only_merge_settle_preserves_older_archives() {
        const TEST: &str = "held_flags::flush::refusing_relay_only_merge_settle_preserves_older_archives";
        crate::tests::in_disposable_home(TEST, async {
            let machine = "via-fixture";
            let created = "2026-12-01T00:00:00Z";
            let sink = Sink::new(|name, _| assert_ne!(name, "held_flags_changed"));
            let refused = hold_settle_and_announce(machine.into(), "new".into(), Some(created.into()), true, sink.clone()).await;
            assert_eq!(refused.unwrap_err(), RELAY_SETTLE_UNSUPPORTED);
            assert!(list().await.is_empty());

            let older = hold_settle(machine, "old", Some(created.into()), true).await.unwrap();
            let refused = hold_settle_and_announce(machine.into(), "old".into(), Some(created.into()), false, sink.clone()).await;
            assert_eq!(refused.unwrap_err(), RELAY_SETTLE_UNSUPPORTED);
            let refused = hold_settle_and_announce(machine.into(), "new".into(), None, true, sink.clone()).await;
            assert_eq!(refused.unwrap_err(), RELAY_SETTLE_UNSUPPORTED);
            flush(&sink, Some(machine)).await;
            assert_eq!(read_queue().await, vec![older]);
        });
    }

    #[cfg(test)]
    #[test]
    fn a_saved_warning_survives_restart_before_the_held_request_clears() {
        const TEST: &str = "held_flags::flush::a_saved_warning_survives_restart_before_the_held_request_clears";
        const SAVE_ONLY: &str = "WAIN_TEST_SAVE_HELD_WARNING";
        crate::tests::in_disposable_home(TEST, async {
            if std::env::var_os(SAVE_ONLY).is_some() {
                let end = End { created: "2026-12-01T00:00:00Z".into(), delete: true, request: uuid::Uuid::new_v4().to_string() };
                let held = put(Held {
                    machine: "fixture-host".into(), session_id: "fixture-session".into(), end: Some(end.clone()),
                    created: None, aside: None, pinned: None, archived: None, remove_worktree: false, head: None, at: now_rfc3339(),
                    receipt_only: false,
                    archive_update_required: false,
                }).await.unwrap();
                let path = warnings_path().await.unwrap();
                std::fs::create_dir(&path).unwrap();
                assert!(save_cleanup_warning(&held, &end, "kept the checkout".into()).await.is_err());
                assert_eq!(list().await, vec![held.clone()]);
                std::fs::remove_dir(path).unwrap();
                save_cleanup_warning(&held, &end, "kept the checkout".into()).await.unwrap();
                std::process::exit(43);
            }
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", TEST]).env(SAVE_ONLY, "1").status().unwrap();
            assert_eq!(status.code(), Some(43));
            let held = list().await.pop().unwrap();
            let stored: Vec<CleanupWarning> = store::read_json(&warnings_path().await.unwrap()).await.unwrap();
            let id = stored[0].id.clone();
            assert!(pending_cleanup_warnings().await.unwrap().is_empty());
            ack_cleanup_warnings(vec![id.clone()]).await.unwrap();
            save_cleanup_warning(&held, held.end.as_ref().unwrap(), "keep the original warning".into()).await.unwrap();

            edit(|list| list.retain(|entry| entry != &held)).await.unwrap();
            let pending = pending_cleanup_warnings().await.unwrap();
            assert_eq!(pending.len(), 1);
            assert_eq!(pending[0].id, id);
            assert_eq!(pending[0].message, "kept the checkout");
            ack_cleanup_warnings(vec![id]).await.unwrap();
            assert!(pending_cleanup_warnings().await.unwrap().is_empty());
        });
    }

    /// Tells every client what is held now.
    pub async fn announce(sink: &Sink, landed: Vec<Landed>) {
        announce_results(sink, landed, Vec::new()).await;
    }

    /// Coordinates a remote CLI send with the flag held for the destination row.
    pub(crate) async fn send_with_held(
        saved: &machines::Saved, session_id: &str, sink: &Sink,
        send: impl std::future::Future<Output = anyhow::Result<wain_proto::Response>>,
    ) -> anyhow::Result<(wain_proto::Response, Option<Held>)> {
        let targeted = |held: &Held| {
            held.machine == saved.id && held.session_id == session_id && !held.end.as_ref().is_some_and(|end| end.delete)
        };
        if !list().await.iter().any(targeted) {
            return Ok((send.await?, None));
        }
        let lock = machine_lock(&saved.id);
        let writing = lock.lock().await;
        let candidates: Vec<_> = list().await.into_iter().filter(targeted).collect();
        let created = if candidates.iter().any(|held| held.generation().is_some()) {
            let row = tokio::time::timeout(machines::SWEEP, machines::call(saved, "session_index_item", json!({ "sessionId": session_id })))
                .await.map_err(|_| anyhow::anyhow!("{} did not answer in time", saved.name))?
                .map_err(anyhow::Error::msg)?;
            serde_json::from_value::<Option<store::SessionIndexItem>>(row)?.map(|row| row.created)
        } else {
            None
        };
        let held = created.as_deref().and_then(|created| candidates.iter().find(|held| held.generation() == Some(created)))
            .or_else(|| candidates.iter().find(|held| held.generation().is_none()));
        match held {
            Some(held) if held.archived == Some(true) => {
                if let Some(end) = &held.end {
                    // Fence the exact archive before sending, even if the Send reply will be lost.
                    machines::call_checked(saved, "supersede_held_archive", json!({
                        "sessionId": session_id, "created": end.created, "request": end.request,
                    })).await.map_err(|error| match error {
                        machines::CallError::Unsupported(_) => anyhow::anyhow!("Update Wain on that host before sending to a task with a queued Archive."),
                        error => anyhow::Error::msg(error.message()),
                    })?;
                }
                let response = send.await?;
                if matches!(response, wain_proto::Response::Sent { .. })
                    && edit(|list| supersede(list, |entry| entry == held)).await?
                {
                    announce(sink, Vec::new()).await;
                }
                Ok((response, None))
            }
            held => {
                drop(writing);
                Ok((send.await?, held.cloned()))
            }
        }
    }

    async fn announce_results(sink: &Sink, landed: Vec<Landed>, refused: Vec<String>) {
        let changed = Changed { held: list().await, landed, refused };
        if let Err(e) = sink.emit("held_flags_changed", &changed) {
            eprintln!("[held flags emit err] {e}");
        }
    }

    async fn unsaved_relay(machine: &str) -> anyhow::Result<bool> {
        Ok(machine.starts_with("via-") && !machines::try_load().await?.iter().any(|saved| saved.id == machine))
    }

    /// The serve command `hold_session_flags`: the app's Set aside on a row
    /// whose server is not connected.
    pub async fn hold_and_announce(
        machine: String,
        session_id: String,
        created: Option<String>,
        aside: bool,
        pinned: Option<bool>,
        sink: Sink,
    ) -> Result<Held, String> {
        if unsaved_relay(&machine).await.map_err(|error| error.to_string())? {
            return Err(RELAY_ASIDE_UNSUPPORTED.into());
        }
        let held = hold(&machine, &session_id, created.as_deref(), aside, pinned).await.map_err(|e| format!("{e:#}"))?;
        announce(&sink, Vec::new()).await;
        Ok(held)
    }

    /// The serve command `hold_session_settle`: a bot task's PR merged from here
    /// while its server is down.
    pub async fn hold_settle_and_announce(
        machine: String,
        session_id: String,
        created: Option<String>,
        remove_worktree: bool,
        sink: Sink,
    ) -> Result<Held, String> {
        if unsaved_relay(&machine).await.map_err(|error| error.to_string())? {
            return Err(RELAY_SETTLE_UNSUPPORTED.into());
        }
        let held = hold_settle(&machine, &session_id, created, remove_worktree).await.map_err(|e| format!("{e:#}"))?;
        announce(&sink, Vec::new()).await;
        Ok(held)
    }

    /// Holds an end against a known paired machine and a specific session row.
    pub async fn hold_end(
        machine: String,
        session_id: String,
        created: String,
        delete: bool,
        request: Option<String>,
        sink: Sink,
    ) -> Result<Held, String> {
        if !machines::load().await.iter().any(|saved| saved.id == machine)
            || session_id.is_empty()
            || chrono::DateTime::parse_from_rfc3339(&created).is_err()
        {
            return Err("Could not identify the session on its paired machine.".into());
        }
        let request = match request {
            Some(request) if uuid::Uuid::parse_str(&request).is_ok() => request,
            Some(_) => return Err("Invalid held action identifier".into()),
            None => uuid::Uuid::new_v4().to_string(),
        };
        let lock = machine_lock(&machine);
        let _writing = lock.lock().await;
        let held = put(Held {
            machine,
            session_id,
            created: None,
            aside: None,
            pinned: None,
            archived: (!delete).then_some(true),
            remove_worktree: false,
            head: None,
            end: Some(End { created, delete, request }),
            receipt_only: false,
            archive_update_required: false,
            at: now_rfc3339(),
        }).await.map_err(|e| format!("{e:#}"))?;
        announce(&sink, Vec::new()).await;
        Ok(held)
    }

    /// The serve command `unhold_session_flags`.
    pub async fn unhold_and_announce(session_id: String, created: Option<String>, machine: Option<String>, sink: Sink) -> Result<Option<Held>, String> {
        let dropped = unhold(&session_id, created.as_deref(), machine.as_deref()).await.map_err(|e| format!("{e:#}"))?;
        if dropped.is_some() {
            announce(&sink, Vec::new()).await;
        }
        Ok(dropped)
    }

    struct ReopenOwner<'a> {
        machine: &'a str,
        app_host: Option<u64>,
    }

    impl ReopenOwner<'_> {
        async fn call(&self, op: ReopenOwnerOp, args: Value) -> Result<Value, machines::CallError> {
            use machines::CallError;
            let command = op.command();
            if let Some(connection) = self.app_host {
                if let Some(reply) = call_app_owner(connection, self.machine, op, args.clone(), machines::SWEEP).await? {
                    return Ok(reply);
                }
            }
            let saved = machines::try_load().await.map_err(|error| CallError::Connection(error.to_string()))?
                .into_iter().find(|saved| saved.id == self.machine && !saved.off)
                .ok_or_else(|| CallError::Connection("Could not reach the session's server.".into()))?;
            tokio::time::timeout(machines::SWEEP, machines::call_checked(&saved, command, args))
                .await.unwrap_or_else(|_| Err(CallError::Connection("The session's server did not answer in time.".into())))
        }
    }

    fn wire_error(error: Value) -> String {
        error.as_str().map(str::to_owned).unwrap_or_else(|| error.to_string())
    }

    async fn call_app_owner(
        connection: u64, machine: &str, op: ReopenOwnerOp, args: Value, wait: Duration,
    ) -> Result<Option<Value>, machines::CallError> {
        use machines::CallError;
        let request = json!(ReopenOwnerCall { machine: machine.into(), op, args });
        let Some(reply) = crate::serve::host_call_on(connection, "reopen_owner_call", request, wait).await else {
            return Ok(None);
        };
        let reply = reply.map_err(|error| CallError::Connection(wire_error(error)))?;
        match serde_json::from_value(reply).map_err(|error| CallError::Refused(error.to_string()))? {
            ReopenOwnerReply::NoRoute => Ok(None),
            ReopenOwnerReply::Transport(error) => Err(CallError::Connection(error)),
            ReopenOwnerReply::Answer(answer) => answer.map(Some).map_err(|error| {
                let message = wire_error(error);
                if message == format!("unknown command {}", op.command()) {
                    CallError::Unsupported(message)
                } else {
                    CallError::Refused(message)
                }
            }),
        }
    }

    /// Lets the owner fence queued Archives in the index write that reopens their rows.
    pub async fn reopen_paired(
        machine: &str, session_id: &str, created: Option<&str>, pinned: Option<bool>, hidden: Option<bool>,
        aside: Option<bool>, sink: Sink, app_host: Option<u64>,
    ) -> anyhow::Result<Option<store::SessionIndexItem>> {
        let lock = machine_lock(machine);
        let _writing = lock.lock().await;
        let dispatch = dispatch_lock(machine);
        let _dispatch = dispatch.lock().await;
        let queued: Vec<Held> = store::read_json(&path().await?).await?;
        let fences: Vec<_> = queued.into_iter().filter(|held| held.machine == machine).filter_map(|held| {
            let end = held.end.filter(|end| !end.delete)?;
            Some(store::ReopenFence { target: store::ArchiveTarget { id: held.session_id, created: end.created }, request: end.request })
        }).collect();
        let owner = ReopenOwner { machine, app_host };
        let flags = json!({ "sessionId": session_id, "archived": false, "pinned": pinned, "hidden": hidden, "aside": aside });
        let (item, targets) = match owner.call(ReopenOwnerOp::Version, json!({ "sessionId": session_id })).await {
            Ok(version) => {
                let Some(version) = serde_json::from_value::<Option<store::ReopenVersion>>(version)? else { return Ok(None) };
                anyhow::ensure!(created.is_none_or(|created| created == version.created), "The session changed before it could be reopened.");
                let mut args = flags;
                args["created"] = json!(version.created);
                args["revision"] = json!(version.revision);
                args["fences"] = serde_json::to_value(&fences)?;
                let response = owner.call(ReopenOwnerOp::Fenced, args).await.map_err(reopen_error)?;
                let Some(reopened) = serde_json::from_value::<Option<Reopened>>(response)? else { return Ok(None) };
                (Some(reopened.item), reopened.targets)
            }
            Err(machines::CallError::Unsupported(_)) if fences.is_empty() => {
                let response = owner.call(ReopenOwnerOp::Flags, flags).await.map_err(|e| anyhow::anyhow!("{}", e.message()))?;
                (serde_json::from_value::<Option<store::SessionIndexItem>>(response)?, Vec::new())
            }
            Err(error) => return Err(reopen_error(error)),
        };
        if item.is_some() {
            match edit(|queue| supersede(queue, |held| {
                held.targets(session_id, created, Some(machine)) || held.targets(session_id, None, Some(machine))
                    || (held.end.as_ref().is_some_and(|end| !end.delete) && targets.iter().any(|target| {
                        held.targets(&target.id, Some(&target.created), Some(machine))
                    }))
            })).await {
                Ok(true) => announce(&sink, Vec::new()).await,
                Ok(false) => {}
                Err(error) => eprintln!("[held flags err] {error:#}"),
            }
        }
        Ok(item)
    }

    fn reopen_error(error: machines::CallError) -> anyhow::Error {
        match error {
            machines::CallError::Unsupported(_) => anyhow::anyhow!(UPDATE_ARCHIVE_OWNER),
            error => anyhow::Error::msg(error.message()),
        }
    }

    /// The serve command `release_held_flag`.
    pub async fn release_and_announce(session_id: String, at: String, created: Option<String>, machine: Option<String>, sink: Sink) -> Result<Released, String> {
        let released = release(&session_id, &at, created.as_deref(), machine.as_deref()).await.map_err(|e| format!("{e:#}"))?;
        if released == Released::Held {
            announce(&sink, Vec::new()).await;
        }
        Ok(released)
    }

    /// Runs for the life of the server. A file read per tick while nothing is
    /// held.
    pub async fn run(sink: Sink) {
        let mut tick = tokio::time::interval(POLL);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tick.tick().await;
            flush(&sink, None).await;
        }
    }

    /// The serve command `flush_held_flags`: `machine` just connected to the
    /// app, so its flags go now, whatever the backoff said.
    pub async fn flush_now(machine: String, sink: Sink) {
        BACKOFF.lock().unwrap_or_else(|e| e.into_inner()).remove(&machine);
        flush(&sink, Some(&machine)).await;
    }

    /// Whether `session_id` on `saved` is still idle and unsettled on `head`,
    /// the branch its PR merged from. `None` where the machine does not answer.
    async fn still_on(saved: &machines::Saved, session_id: &str, end: &End, head: &str) -> Option<bool> {
        let ask = |cmd: &'static str, args: Value| async move {
            tokio::time::timeout(machines::SWEEP, machines::call(saved, cmd, args)).await.ok()?.ok()
        };
        let row = ask("session_index_item", json!({ "sessionId": session_id })).await?;
        let Ok(Some(item)) = serde_json::from_value::<Option<crate::store::SessionIndexItem>>(row) else {
            return Some(false);
        };
        if item.created != end.created {
            return Some(false);
        }
        if item.archived {
            return Some(store::recorded_archive(&item, &end.request).ok()?.is_some());
        }
        if item.status == crate::store::SessionStatus::InProgress {
            return Some(false);
        }
        let observed = if item.worktree_removed {
            None
        } else {
            let status = ask("work_status", json!({ "cwd": item.cwd })).await?;
            // A detached HEAD may hold work the merge did not land.
            let Some(branch) = status.get("branch").and_then(Value::as_str) else { return Some(false) };
            Some(branch.to_string())
        };
        Some(crate::store::session_branch(&item, observed.as_deref()).as_deref() == Some(head))
    }

    enum ReceiptStatus {
        Saved,
        WarningPending,
        UpdateRequired,
    }

    enum ReceiptOwner<'a> {
        Saved(&'a machines::Saved),
        Relay(&'a str),
    }

    impl ReceiptOwner<'_> {
        fn name(&self) -> &str {
            match self {
                Self::Saved(saved) => &saved.name,
                Self::Relay(_) => "Paired host",
            }
        }

        async fn call(&self, op: ReopenOwnerOp, args: Value) -> Result<Value, machines::CallError> {
            match self {
                Self::Saved(saved) => machines::call_checked(saved, op.command(), args).await,
                Self::Relay(machine) => {
                    let routes = crate::serve::host_connections();
                    let slots = u32::try_from(routes.len() + 1).unwrap_or(u32::MAX);
                    let wait = RELAY_RECEIPT_WAIT.min(machines::SWEEP / slots);
                    for connection in routes {
                        match call_app_owner(connection, machine, op, args.clone(), wait).await {
                            Ok(Some(reply)) => return Ok(reply),
                            Ok(None) | Err(machines::CallError::Connection(_)) => continue,
                            Err(error) => return Err(error),
                        }
                    }
                    Err(machines::CallError::Connection("The paired host's relay is unavailable.".into()))
                }
            }
        }

        async fn supports_fence(&self) -> bool {
            match self {
                Self::Saved(saved) => matches!(machines::archive_fence_supported(saved).await, Ok(true)),
                Self::Relay(_) => self.call(ReopenOwnerOp::ReceiptSupport, Value::Null).await.ok().and_then(|value| value.as_bool()) == Some(true),
            }
        }
    }

    async fn settle_superseded_archive(held: &Held, owner: &ReceiptOwner<'_>) -> anyhow::Result<ReceiptStatus> {
        let end = held.end.as_ref().ok_or_else(|| anyhow::anyhow!("Superseded Archive has no request"))?;
        let response = tokio::time::timeout(machines::SWEEP, owner.call(ReopenOwnerOp::Receipt, json!({
            "sessionId": held.session_id, "created": end.created, "request": end.request,
        }))).await?;
        let response = match response {
            Ok(response) => response,
            Err(machines::CallError::Unsupported(_)) => return Ok(ReceiptStatus::UpdateRequired),
            Err(error) => return Err(anyhow::anyhow!("{}", error.message())),
        };
        if let Some(message) = serde_json::from_value::<Option<String>>(response)? {
            if let Err(error) = save_cleanup_warning(held, end, format!("{}: {message}", owner.name())).await {
                eprintln!("[held flags err] {}: {error:#}", owner.name());
                return Ok(ReceiptStatus::WarningPending);
            }
        }
        Ok(ReceiptStatus::Saved)
    }

    #[derive(Default)]
    struct ReceiptBatch {
        done: Vec<Held>,
        confirmed: Vec<Held>,
        refused: Vec<String>,
    }

    async fn flush_receipts(id: &str, owner: ReceiptOwner<'_>, receipts: Vec<Held>) -> ReceiptBatch {
        let mut batch = ReceiptBatch::default();
        if receipts.iter().any(|held| held.archive_update_required)
            && !matches!(tokio::time::timeout(machines::SWEEP, owner.supports_fence()).await, Ok(true))
        {
            return batch;
        }
        for held in receipts {
            match settle_superseded_archive(&held, &owner).await {
                Ok(ReceiptStatus::Saved) => batch.done.push(held),
                // The owner confirmed the fence even if saving its warning must retry.
                Ok(ReceiptStatus::WarningPending) => batch.confirmed.push(held),
                Ok(ReceiptStatus::UpdateRequired) => {
                    match edit(|queue| {
                        for receipt in queue.iter_mut().filter(|h| {
                            h.receipt_only && h.machine == id && !batch.done.contains(h) && !batch.confirmed.contains(h)
                        }) {
                            receipt.archive_update_required = true;
                        }
                    }).await {
                        Ok(_) => batch.refused.push(format!("Could not confirm the earlier Archive on {}. {UPDATE_ARCHIVE_OWNER}", owner.name())),
                        Err(error) => eprintln!("[held flags err] {error:#}"),
                    }
                    break;
                }
                Err(error) => eprintln!("[held flags err] {}: {error:#}", owner.name()),
            }
        }
        batch
    }

    // Check the snapshot entry under the same guard that a newer hold must acquire.
    async fn lock_current_action(held: &Held) -> Option<(tokio::sync::OwnedMutexGuard<()>, Vec<Held>)> {
        let guard = dispatch_lock(&held.machine).lock_owned().await;
        let queued = read_queue().await;
        queued.contains(held).then_some((guard, queued))
    }

    /// Writes each held flag to its server, `only` that machine's where given.
    /// A reconnect's flush and the timer's can overlap; each machine's lock
    /// and the re-read under it keep one flag from being written twice.
    async fn flush(sink: &Sink, only: Option<&str>) {
        let mut ids: Vec<String> = read_queue().await.into_iter().map(|h| h.machine).collect();
        ids.sort();
        ids.dedup();
        ids.retain(|id| only.is_none_or(|m| m == id));
        if ids.is_empty() {
            return;
        }
        let machines = machines::load().await;
        futures_util::future::join_all(ids.iter().map(|id| {
            let saved = machines.iter().find(|machine| machine.id == *id);
            flush_machine(sink, id, saved)
        })).await;
    }

    async fn flush_machine(sink: &Sink, id: &str, saved: Option<&machines::Saved>) {
        let (landed, refused, moved) = {
            let mut landed = Vec::new();
            let lock = machine_lock(id);
            let _writing = lock.lock().await;
            let mine: Vec<Held> = read_queue().await.into_iter().filter(|h| h.machine == id).collect();
            let mut done: Vec<Held> = Vec::new();
            let mut host_refusals = Vec::new();
            match saved {
                None if id.starts_with("via-") => {
                    let (receipts, actions): (Vec<_>, Vec<_>) = mine.into_iter().partition(|held| held.receipt_only);
                    let batch = flush_receipts(id, ReceiptOwner::Relay(id), receipts).await;
                    done = batch.done;
                    host_refusals = batch.refused;
                    let aside: Vec<_> = actions.into_iter().filter(|held| held.end.is_none() && held.aside.is_some()).collect();
                    if !aside.is_empty() {
                        host_refusals.push(RELAY_ASIDE_UNSUPPORTED.into());
                        done.extend(aside);
                    }
                }
                // Removed, token and all: nothing will ever reach it again.
                None => done.extend(mine.into_iter().filter(|held| held.end.is_none())),
                Some(saved) => {
                    let now = Instant::now();
                    let waiting = BACKOFF.lock().unwrap_or_else(|e| e.into_inner()).get(id).is_some_and(|(at, _)| now < *at);
                    if saved.off || waiting {
                        return;
                    }
                    let mut retrying = HashSet::new();
                    let (receipts, actions): (Vec<_>, Vec<_>) = mine.into_iter().partition(|held| held.receipt_only);
                    let ReceiptBatch { done: received, confirmed, refused } = flush_receipts(id, ReceiptOwner::Saved(saved), receipts).await;
                    done = received;
                    host_refusals = refused;
                    for held in actions {
                        let Some((_dispatch, queued)) = lock_current_action(&held).await else {
                            continue;
                        };
                        if !retrying.is_empty()
                            && (retrying.contains(&held.session_id) || held.end.is_none() || held.head.is_some() || held.remove_worktree)
                        {
                            // Only the owner-checked end can pass a pending receipt.
                            break;
                        }
                        if queued.iter().any(|receipt| {
                            receipt.receipt_only && receipt.machine == held.machine && receipt.session_id == held.session_id
                                && held.generation().is_none_or(|created| receipt.generation() == Some(created))
                                && !done.contains(receipt) && !confirmed.contains(receipt)
                        }) {
                            // An unconfirmed Archive can still arrive at the owner.
                            if held.end.is_some() {
                                break;
                            }
                            continue;
                        }
                        if held.end.is_none() && (held.archived.is_some() || held.head.is_some() || held.remove_worktree) {
                            // A legacy settle carries no generation for either effect.
                            done.push(held);
                            continue;
                        }
                        // A card merge's settle lands only on the task as it was merged.
                        if let (Some(head), Some(end)) = (&held.head, &held.end) {
                            match still_on(saved, &held.session_id, end, head).await {
                                Some(true) => {}
                                Some(false) => {
                                    done.push(held);
                                    continue;
                                }
                                // Not answering: waits like any failed write, so a
                                // sleeping machine is not asked every poll.
                                None => {
                                    let mut backoff = BACKOFF.lock().unwrap_or_else(|e| e.into_inner());
                                    let wait = backoff.get(id).map_or(POLL, |(_, w)| (*w * 2).min(BACKOFF_CAP));
                                    backoff.insert(id.to_owned(), (now + wait, wait));
                                    break;
                                }
                            }
                        }
                        let (command, args) = if let Some(end) = &held.end {
                            let command = if !end.delete && held.remove_worktree { "finish_held_merge" } else { "finish_held_session" };
                            (command, json!({
                                "sessionId": held.session_id,
                                "created": end.created,
                                "delete": end.delete,
                                "request": end.request,
                                "reportReceiptPending": end.delete,
                            }))
                        } else if let Some(created) = &held.created {
                            ("set_held_session_aside", json!({
                                "sessionId": held.session_id,
                                "created": created,
                                "aside": held.aside,
                                "pinned": held.pinned,
                            }))
                        } else { ("set_session_flags", json!({
                            "sessionId": held.session_id,
                            "aside": held.aside,
                            "pinned": held.pinned,
                            "archived": held.archived,
                        })) };
                        let call = |cmd: &'static str, args: Value| async move {
                            tokio::time::timeout(machines::SWEEP, machines::call_checked(saved, cmd, args))
                                .await
                                .unwrap_or_else(|_| Err(machines::CallError::Connection(format!("{} did not answer in time", saved.name))))
                        };
                        let result = call(command, args).await;
                        let result = if let Some(end) = &held.end {
                            let outcome = match result {
                                Ok(value) => serde_json::from_value::<EndOutcome>(value).map_err(|e| {
                                    machines::CallError::Refused(format!("Invalid held action response: {e}"))
                                }),
                                Err(machines::CallError::Unsupported(_)) => Ok(EndOutcome::Refused {
                                    message: "Update Wain on that host and try again.".into(),
                                }),
                                Err(e) => Err(e),
                            };
                            match outcome {
                                Ok(EndOutcome::Applied { item, cleanup_warning }) => {
                                    match cleanup_warning {
                                        Some(warning) if end.delete => {
                                            save_cleanup_warning(&held, end, format!("{}: {warning}", saved.name)).await
                                                .map(|()| (json!(item), None)).map_err(|e| machines::CallError::Refused(format!("{e:#}")))
                                        }
                                        Some(warning) => {
                                            host_refusals.push(format!("{}: {warning}", saved.name));
                                            if held.remove_worktree {
                                                let mut backoff = BACKOFF.lock().unwrap_or_else(|e| e.into_inner());
                                                let wait = backoff.get(id).map_or(POLL, |(_, w)| (*w * 2).min(BACKOFF_CAP));
                                                backoff.insert(id.to_owned(), (now + wait, wait));
                                                break;
                                            }
                                            Ok((json!(item), None))
                                        }
                                        None => Ok((json!(item), None)),
                                    }
                                }
                                Ok(EndOutcome::CheckoutKept { item, message }) => {
                                    save_cleanup_warning(&held, end, format!("{}: {message}", saved.name)).await
                                        .map(|()| (json!(item), None)).map_err(|e| machines::CallError::Refused(format!("{e:#}")))
                                }
                                Ok(EndOutcome::Refused { message }) => {
                                    let verb = if end.delete { "delete" } else { "archive" };
                                    host_refusals.push(format!("Could not {verb} the task on {}. {message}", saved.name));
                                    done.push(held);
                                    continue;
                                }
                                Ok(EndOutcome::ReceiptPending { message }) => {
                                    if !end.delete {
                                        eprintln!("[held flags err] {}: unexpected Delete receipt response", saved.name);
                                        break;
                                    }
                                    eprintln!("[held flags err] {}: {message}", saved.name);
                                    retrying.insert(held.session_id);
                                    continue;
                                }
                                Err(e) => Err(e),
                            }
                        } else {
                            match result {
                                Err(machines::CallError::Unsupported(_)) => {
                                    host_refusals.push(format!("Could not change Set Aside on {}. Update Wain on that host and try again.", saved.name));
                                    done.push(held);
                                    continue;
                                }
                                result => result.map(|item| (item, None)),
                            }
                        };
                        match result {
                            Ok((item, worktree_error)) => {
                                BACKOFF.lock().unwrap_or_else(|e| e.into_inner()).remove(id);
                                // Null is a session that server no longer has:
                                // nothing left to write it to.
                                if !item.is_null() {
                                    landed.push(Landed { server: id.to_owned(), item, worktree_error });
                                }
                                note_landed(&held);
                                done.push(held);
                            }
                            Err(e) => {
                                let disconnected = matches!(e, machines::CallError::Connection(_));
                                eprintln!("[held flags err] {}: {}", saved.name, e.message());
                                if disconnected {
                                    let mut backoff = BACKOFF.lock().unwrap_or_else(|e| e.into_inner());
                                    let wait = backoff.get(id).map_or(POLL, |(_, w)| (*w * 2).min(BACKOFF_CAP));
                                    backoff.insert(id.to_owned(), (now + wait, wait));
                                }
                                break;
                            }
                        }
                    }
                }
            }
            // Only the flag as it was sent: one pressed again meanwhile is
            // newer than what landed, and goes on the next flush.
            if !done.is_empty() {
                if let Err(e) = edit(|list| list.retain(|h| !done.contains(h))).await {
                    eprintln!("[held flags err] {e:#}");
                    return;
                }
            }
            (landed, host_refusals, !done.is_empty())
        };
        if moved || !refused.is_empty() {
            announce_results(sink, landed, refused).await;
        }
    }
}

#[cfg(any(feature = "serve", feature = "desktop"))]
pub use flush::{
    ack_cleanup_warnings, announce, flush_now, hold_and_announce, hold_end, hold_settle_and_announce, pending_cleanup_warnings,
    reopen_paired, release_and_announce, run, unhold_and_announce,
};

#[cfg(any(feature = "serve", feature = "desktop"))]
pub(crate) use flush::send_with_held;

#[cfg(test)]
mod tests {
    use super::*;

    fn aside(session_id: &str) -> Held {
        Held {
            machine: "m".into(),
            session_id: session_id.into(),
            created: None,
            aside: Some(true),
            pinned: None,
            archived: None,
            remove_worktree: false,
            head: None,
            end: None,
            receipt_only: false,
            archive_update_required: false,
            at: "2026-11-14T00:00:00Z".into(),
        }
    }

    #[test]
    fn a_held_flag_reads_back_as_written() {
        let held = Held { pinned: Some(false), ..aside("s") };
        let wire = serde_json::to_value(&held).unwrap();
        assert_eq!(wire["sessionId"], "s");
        assert_eq!(wire["pinned"], false);
        assert!(wire.get("archived").is_none() && wire.get("removeWorktree").is_none());
        assert_eq!(serde_json::from_value::<Held>(wire).unwrap(), held);
        // Bringing back takes no pin, and says none.
        let back = Held { pinned: None, aside: Some(false), ..held };
        assert!(serde_json::to_value(&back).unwrap().get("pinned").is_none());
    }

    /// A file from before held settles still reads, and a settle says nothing
    /// about set aside.
    #[test]
    fn a_held_settle_reads_back_and_older_files_still_parse() {
        let old: Held = serde_json::from_str(r#"{"machine":"m","sessionId":"s","aside":true,"at":"t"}"#).unwrap();
        assert_eq!((old.aside, old.archived, old.remove_worktree), (Some(true), None, false));
        let settle = Held { aside: None, archived: Some(true), remove_worktree: true, ..aside("s") };
        let wire = serde_json::to_value(&settle).unwrap();
        assert!(wire.get("aside").is_none());
        assert_eq!(wire["archived"], true);
        assert_eq!(wire["removeWorktree"], true);
        assert_eq!(serde_json::from_value::<Held>(wire).unwrap(), settle);
    }

    fn index_row(session_id: &str, created: &str) -> store::SessionIndexItem {
        serde_json::from_value(serde_json::json!({
            "sessionId": session_id, "harness": "claude_code", "cwd": "/r", "projectPath": "/r",
            "title": "t", "status": "idle", "created": created,
            "modified": "2026-11-01T00:00:00Z", "archived": false, "pinned": false, "aside": false,
        }))
        .unwrap()
    }

    /// A queued flag draws over its own generation only, from its own machine.
    #[test]
    fn overlay_applies_only_to_the_owner_generation() {
        let created = "2026-11-01T00:00:00Z";
        let mut flag = aside("s");
        flag.created = Some(created.into());
        flag.pinned = Some(true);
        let mut own = index_row("s", created);
        flag.overlay("m", &mut own);
        assert!(own.aside && own.pinned);
        // Another machine, another session, or a newer generation: untouched.
        let mut other = index_row("s", "2026-11-02T00:00:00Z");
        flag.overlay("m", &mut other);
        assert!(!other.aside && !other.pinned);
        let mut wrong_owner = index_row("s", created);
        flag.overlay("someone-else", &mut wrong_owner);
        assert!(!wrong_owner.aside);
    }

    /// A queued Archive settles its generation; a generationless settle, which
    /// named no row, settles none. Bringing back takes the held time as modified.
    #[test]
    fn overlay_settles_the_generation_and_restarts_the_clock_on_bring_back() {
        let created = "2026-11-01T00:00:00Z";
        let settle = Held {
            archived: Some(true), remove_worktree: true, aside: None,
            end: Some(End { created: created.into(), delete: false, request: "r".into() }),
            ..aside("s")
        };
        let mut own = index_row("s", created);
        settle.overlay("m", &mut own);
        assert!(own.archived);
        let mut newer = index_row("s", "2026-11-02T00:00:00Z");
        settle.overlay("m", &mut newer);
        assert!(!newer.archived);
        let nameless = Held { end: None, ..settle.clone() };
        let mut row = index_row("s", created);
        nameless.overlay("m", &mut row);
        assert!(!row.archived);

        let back = Held { aside: Some(false), at: "2026-11-03T00:00:00Z".into(), ..aside("s") };
        let mut aside_row = index_row("s", created);
        aside_row.aside = true;
        back.overlay("m", &mut aside_row);
        assert!(!aside_row.aside && aside_row.modified == "2026-11-03T00:00:00Z");
    }

    /// A send's undo goes only where the flush wrote that very flag, and once.
    #[test]
    fn only_the_flag_a_flush_wrote_reads_as_landed() {
        let held = aside("landed-test");
        note_landed(&held);
        assert_eq!(took_landed("landed-test", "2026-11-14T00:00:01Z", None, Some("m")), Released::Gone);
        assert_eq!(took_landed("landed-test", &held.at, None, Some("m")), Released::Landed);
        assert_eq!(took_landed("landed-test", &held.at, None, Some("m")), Released::Gone);
    }
}
