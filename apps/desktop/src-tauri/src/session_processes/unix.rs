use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    io,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

mod process;
use process::{boot, members, occupied_sessions, read, signal, Identity};

pub(crate) const MARKER: &str = "WAIN_PROCESS_SCOPE";

/// The kernel birth stamp for `pid` while it lives: a reused pid does not
/// share its predecessor's, which is what lets a cleanup caller tell them
/// apart before signalling.
pub(crate) fn birth_of(pid: u32) -> Option<u64> {
    process::read(pid).map(|p| p.identity.born())
}

/// Identity-bound signal for a pid recorded by birth stamp alone.
pub(crate) fn signal_born(pid: u32, born: u64, how: i32) -> bool {
    process::signal_birth(pid, born, how)
}
const TERM_GRACE: Duration = Duration::from_secs(5);
const VERIFY_GRACE: Duration = Duration::from_secs(1);
// Fx can prewarm a child for a composer that has no index row for 60s.
const UNINDEXED_GRACE: Duration = Duration::from_secs(120);

#[derive(Debug)]
pub(crate) struct ScopedSignalsUnavailable;

impl std::fmt::Display for ScopedSignalsUnavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("This host cannot safely signal the remaining session processes. Their cleanup is still pending.")
    }
}

impl std::error::Error for ScopedSignalsUnavailable {}

/// A random marker inherited only by this launch, corroborated by its OS
/// session. A nested PTY needs a verified parent chain to enter the record.
pub(crate) struct Launch {
    dir: PathBuf,
    id: String,
    token: String,
    boot: String,
    terminal: bool,
}

impl Launch {
    /// Prepares the journal before spawning so an unwritable home fails early.
    pub(crate) async fn new(id: &str, terminal: bool) -> Result<Self> {
        let dir = journal().await?;
        tokio::fs::create_dir_all(&dir).await?;
        Ok(Self {
            dir,
            id: id.to_string(),
            token: uuid::Uuid::new_v4().to_string(),
            boot: boot()?,
            terminal,
        })
    }

    /// The value set on the agent or terminal before it can start jobs.
    pub(crate) fn token(&self) -> &str {
        &self.token
    }

    /// Writes the scope while the launch still has its original child handle.
    pub(crate) fn record(self, pid: Option<u32>) -> Result<()> {
        let pid = pid.context("child had no process id")?;
        Scope {
            id: self.id,
            root: read(pid).filter(|p| p.sid == pid).map(|p| p.identity),
            sid: pid,
            token: self.token,
            boot: self.boot,
            terminal: self.terminal,
            nested: false,
            pending: false,
            owed: false,
            observed: Vec::new(),
        }
        .save(&self.dir)
    }
}

// Keep the records obtained by this server even if the filesystem fails later.
static RECORDED: LazyLock<Mutex<HashMap<PathBuf, Scope>>> = LazyLock::new(Default::default);

#[derive(Clone, Serialize, Deserialize)]
struct Scope {
    id: String,
    root: Option<Identity>,
    sid: u32,
    token: String,
    boot: String,
    terminal: bool,
    #[serde(default)]
    nested: bool,
    pending: bool,
    /// Cleanup still owed regardless of the row's state — marked by a settle
    /// or delete (whose verification can fail and leave the row active).
    /// A sleep's tentative mark leaves this false: its rollback, or the
    /// retry loop's awake-session skip, must never turn it into owed work.
    #[serde(default)]
    owed: bool,
    observed: Vec<Identity>,
}

impl Scope {
    fn path(&self, dir: &Path) -> PathBuf {
        dir.join(format!("{}.json", self.token))
    }

    fn save(&self, dir: &Path) -> Result<()> {
        let path = self.path(dir);
        RECORDED
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(path.clone(), self.clone());
        crate::store::write_private_atomic(&path, &serde_json::to_vec(self)?)?;
        Ok(())
    }

    fn remove(&self, dir: &Path) -> Result<()> {
        let path = self.path(dir);
        match std::fs::remove_file(&path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            result => result?,
        }
        RECORDED
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&path);
        Ok(())
    }

    // An occupied numeric SID can have been reused. A surviving birth ID or
    // the token in a member's environment ties it to the recorded launch.
    fn owned(&self) -> io::Result<Option<Vec<Identity>>> {
        let scan = members(self.sid)?;
        if scan.identities.is_empty() {
            return Ok((!scan.unreadable).then(Vec::new));
        }
        if scan.identities.iter().any(|p| {
            self.root.as_ref() == Some(p)
                || self.observed.contains(p)
                || (!self.nested && process::has_marker(*p, self.sid, &self.token))
        }) {
            Ok(Some(scan.identities))
        } else {
            Ok(None)
        }
    }

    fn clean(&mut self, dir: &Path, agent: Option<Identity>) -> Result<bool> {
        self.clean_until(
            dir,
            agent,
            process::scoped_signals_available(),
            TERM_GRACE * 2 + VERIFY_GRACE,
        )
    }

    fn clean_until(
        &mut self,
        dir: &Path,
        agent: Option<Identity>,
        can_signal: bool,
        timeout: Duration,
    ) -> Result<bool> {
        if self.boot != boot()? {
            self.discard_verified(dir);
            return Ok(true);
        }
        let start = Instant::now();
        let mut asked = HashMap::new();
        let mut empty = false;
        loop {
            let Some(owned) = self.owned()? else {
                return Ok(false);
            };
            let expires = start.elapsed();
            if owned.is_empty() {
                if empty {
                    self.discard_verified(dir);
                    return Ok(true);
                }
                // A launch can fork as the snapshot is being read.
                empty = true;
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
            empty = false;
            // Save evidence before signalling a parent that may leave orphans.
            if owned.iter().any(|p| !self.observed.contains(p)) {
                self.observed = owned.clone();
                if let Err(e) = self.save(dir) {
                    eprintln!("[session processes] could not persist observed processes: {e:#}");
                }
            }
            if expires >= timeout {
                return if can_signal { Ok(false) } else { Err(ScopedSignalsUnavailable.into()) };
            }
            if !can_signal {
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
            for p in owned.iter().copied().filter(|p| Some(*p) != agent) {
                let shell = self.terminal && p.pid == self.sid;
                if shell && owned.len() > 1 && expires < TERM_GRACE {
                    continue;
                }
                match asked.entry(p) {
                    std::collections::hash_map::Entry::Vacant(entry) => {
                        if signal(
                            p,
                            self.sid,
                            if shell { libc::SIGHUP } else { libc::SIGTERM },
                        ) {
                            entry.insert(Instant::now());
                        }
                    }
                    std::collections::hash_map::Entry::Occupied(entry)
                        if entry.get().elapsed() >= TERM_GRACE =>
                    {
                        signal(p, self.sid, libc::SIGKILL);
                    }
                    _ => {}
                }
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    fn discard_verified(&self, dir: &Path) {
        if let Err(error) = self.remove(dir) {
            eprintln!("[session processes] could not discard an ended scope: {error:#}");
        }
    }
}

async fn journal() -> Result<PathBuf> {
    Ok(crate::store::get_home_app_dir()
        .await?
        .join("process-scopes"))
}

/// An unreadable journal or any scope from this boot keeps the machine alive.
pub(crate) async fn shutdowns_verified() -> Result<bool> {
    let dir = journal().await?;
    tokio::task::spawn_blocking(move || {
        let inventory = scopes(&dir);
        if let Some(error) = inventory.incomplete {
            return Err(error);
        }
        let boot = boot()?;
        Ok(!inventory.scopes.iter().any(|scope| scope.boot == boot))
    }).await?
}

struct Inventory {
    scopes: Vec<Scope>,
    incomplete: Option<anyhow::Error>,
}

fn scopes(dir: &Path) -> Inventory {
    let mut records: HashMap<_, _> = RECORDED
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .filter(|(path, _)| path.parent() == Some(dir))
        .map(|(path, scope)| (path.clone(), scope.clone()))
        .collect();
    let mut incomplete = None;
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) => {
            if e.kind() != io::ErrorKind::NotFound {
                incomplete = Some(anyhow::Error::from(e).context("could not read the process scope journal"));
            }
            return Inventory { scopes: records.into_values().collect(), incomplete };
        }
    };
    for entry in entries {
        let path = match entry {
            Ok(entry) => entry.path(),
            Err(e) => {
                incomplete.get_or_insert_with(|| anyhow::Error::from(e).context("could not list the process scope journal"));
                continue;
            }
        };
        if path.extension().and_then(|e| e.to_str()) != Some("json") || records.contains_key(&path)
        {
            continue;
        }
        let scope: Scope = match read_scope(&path) {
            Ok(scope) => scope,
            Err(e) => {
                incomplete.get_or_insert_with(|| e.context(format!("could not read process scope {}", path.display())));
                continue;
            }
        };
        if uuid::Uuid::parse_str(&scope.token).is_ok() && path == scope.path(dir) {
            records.insert(path, scope);
        } else {
            incomplete.get_or_insert_with(|| anyhow::anyhow!("invalid process scope record {}", path.display()));
        }
    }
    Inventory { scopes: records.into_values().collect(), incomplete }
}

fn read_scope(path: &Path) -> Result<Scope> {
    let bytes = std::fs::read(path)?;
    let mut scope: Scope = serde_json::from_slice(&bytes)?;
    // Records from before `owed` existed: pending then meant a settle or
    // delete owed the cleanup, the only marks there were. An explicit
    // false — a sleep's tentative mark — stays false.
    if scope.pending
        && !scope.owed
        && serde_json::from_slice::<serde_json::Value>(&bytes)
            .is_ok_and(|value| value.get("owed").is_none())
    {
        scope.owed = true;
    }
    Ok(scope)
}

// Check twice because a scope's last visible parent can fork during a scan.
fn live_scopes(dir: &Path) -> Vec<Scope> {
    let Inventory { mut scopes, incomplete } = scopes(dir);
    if let Some(error) = incomplete {
        eprintln!("[session processes] {error:#}");
    }
    if !scopes.is_empty() {
        if let Err(e) = prune(dir, &mut scopes) {
            eprintln!("[session processes] could not check ended scopes: {e:#}");
        }
    }
    scopes
}

fn prune(dir: &Path, scopes: &mut Vec<Scope>) -> Result<()> {
    let boot = boot()?;
    let first = occupied_sessions()?;
    let needs_confirmation = scopes
        .iter()
        .any(|s| !s.pending && s.boot == boot && !first.contains(&s.sid));
    let second = if needs_confirmation {
        std::thread::sleep(Duration::from_millis(100));
        occupied_sessions()?
    } else {
        HashSet::new()
    };
    scopes.retain(|s| {
        let ended =
            s.boot != boot || (!s.pending && !first.contains(&s.sid) && !second.contains(&s.sid));
        if ended {
            if let Err(e) = s.remove(dir) {
                eprintln!("[session processes] could not prune a launch record: {e:#}");
            }
        }
        !ended
    });
    Ok(())
}

/// Marks this generation for cleanup before any process can be reparented,
/// owed: a settle or delete whose later verification fails still owes it.
pub(crate) async fn mark_pending(id: &str) -> Result<()> {
    mark(id, false, true).await
}

/// Marks for a sleep (#396): tentative, until the sleep's own cleanup runs.
/// Rolled back un-marked if the sleep fails here, and never owed to the
/// retry loop on an awake row.
pub(crate) async fn mark_tentative(id: &str) -> Result<()> {
    mark(id, false, false).await
}

/// The scope tokens already pending for `id`, for a caller about to mark
/// more and roll back on failure (sleep, #396): marking saves scope by
/// scope, so a failure midway leaves the earlier ones pending — and the
/// retry loop cleans pending scopes even of a session still awake.
pub(crate) async fn pending_tokens(id: &str) -> Result<std::collections::HashSet<String>> {
    let dir = journal().await?;
    let id = id.to_string();
    tokio::task::spawn_blocking(move || {
        Ok(scopes(&dir)
            .scopes
            .into_iter()
            .filter(|scope| scope.id == id && scope.pending)
            .map(|scope| scope.token)
            .collect())
    })
    .await?
}

/// Un-marks the scopes `id` gained pending marks since `before` was taken —
/// sleep's failed-mark rollback. Scopes pending before it are untouched:
/// they belong to an earlier cleanup still owed.
pub(crate) async fn unmark_new(id: &str, before: &std::collections::HashSet<String>) -> Result<()> {
    let dir = journal().await?;
    let (id, before) = (id.to_string(), before.clone());
    tokio::task::spawn_blocking(move || {
        let mut failure = None;
        for mut scope in scopes(&dir).scopes {
            if scope.id == id && scope.pending && !before.contains(&scope.token) {
                scope.pending = false;
                if let Err(e) = scope.save(&dir) {
                    failure.get_or_insert(e);
                }
            }
        }
        failure.map_or(Ok(()), Err)
    })
    .await?
}

fn old_enough(path: &Path) -> bool {
    std::fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|modified| modified.elapsed().ok())
        .is_some_and(|age| age >= UNINDEXED_GRACE)
}

fn record_nested(
    dir: &Path,
    records: &[Scope],
    scope: &Scope,
    table: &HashMap<u32, process::Process>,
    owed: bool,
) -> Result<()> {
    let Some(owned) = scope.owned()? else {
        return Ok(());
    };
    let mut failure = None;
    for root in process::nested_ptys(table, &owned, scope.sid) {
        if records
            .iter()
            .any(|record| record.root == Some(root) && record.boot == scope.boot)
        {
            continue;
        }
        // Live members share the PTY leader's OS session. Snapshot their births
        // before it exits so a known member can anchor a subsequent retry.
        let Some(observed) = process::nested_members(table, root) else {
            continue;
        };
        let nested = Scope {
            id: scope.id.clone(),
            root: Some(root),
            sid: root.pid,
            token: uuid::Uuid::new_v4().to_string(),
            boot: scope.boot.clone(),
            terminal: true,
            nested: true,
            pending: true,
            owed: owed || scope.owed,
            observed,
        };
        if let Err(e) = nested.save(dir) {
            failure.get_or_insert(e);
        }
    }
    failure.map_or(Ok(()), Err)
}

async fn mark(id: &str, unindexed: bool, owed: bool) -> Result<()> {
    let dir = journal().await?;
    let id = id.to_string();
    tokio::task::spawn_blocking(move || {
        let Inventory { scopes: records, incomplete } = scopes(&dir);
        // Owed marks upgrade scopes an earlier tentative mark left pending:
        // a settle after a failed sleep owes their cleanup in full.
        let mut failure = incomplete;
        if owed {
            for mut scope in records.iter().filter(|s| s.id == id && s.pending && !s.owed).cloned() {
                scope.owed = true;
                if let Err(e) = scope.save(&dir) {
                    failure.get_or_insert(e);
                }
            }
        }
        let candidates = records
            .iter()
            .filter(|s| s.id == id && !s.pending && (!unindexed || old_enough(&s.path(&dir))));
        let mut candidates = candidates.peekable();
        if candidates.peek().is_none() {
            return failure.map_or(Ok(()), Err);
        }
        let table = process::snapshot();
        let boot = boot();
        for mut scope in candidates.cloned() {
            if let (Ok(table), Ok(boot)) = (&table, &boot) {
                if scope.boot == *boot {
                    if let Err(e) = record_nested(&dir, &records, &scope, table, owed) {
                        failure.get_or_insert(e);
                    }
                }
            }
            scope.pending = true;
            scope.owed |= owed;
            if let Err(e) = scope.save(&dir) {
                failure.get_or_insert(e);
            }
        }
        if let Err(error) = table {
            failure.get_or_insert(error.into());
        }
        if let Err(error) = boot {
            failure.get_or_insert(error.into());
        }
        failure.map_or(Ok(()), Err)
    })
    .await?
}

/// Reaps only recorded scopes, leaving an incomplete one on disk for retry.
/// The harness retains responsibility for shutting down its own live root.
/// `owed_only` restricts the reap to scopes a settle or delete still owes —
/// the retry loop's awake-row arm, where a sleep's tentative marks must not
/// be cleaned under a session nobody stopped.
pub(crate) async fn clean_pending(id: &str, live_agent: Option<u32>, owed_only: bool) -> Result<bool> {
    let dir = journal().await?;
    let id = id.to_string();
    let (scopes, agent, incomplete) = tokio::task::spawn_blocking({
        let dir = dir.clone();
        move || {
            let agent = live_agent.and_then(read).map(|p| p.identity);
            let inventory = scopes(&dir);
            (
                inventory.scopes
                    .into_iter()
                    .filter(|s| s.id == id && s.pending && (!owed_only || s.owed))
                    .collect::<Vec<_>>(),
                agent,
                inventory.incomplete,
            )
        }
    })
    .await?;
    let tasks = scopes.into_iter().map(|mut scope| {
        let dir = dir.clone();
        tokio::task::spawn_blocking(move || scope.clean(&dir, agent))
    });
    let mut complete = true;
    let mut error = None;
    for result in futures_util::future::join_all(tasks).await {
        match result.map_err(anyhow::Error::from).and_then(|result| result) {
            Ok(clean) => complete &= clean,
            Err(e) if e.is::<ScopedSignalsUnavailable>() => error = Some(e),
            Err(e) => { error.get_or_insert(e); }
        }
    }
    incomplete.or(error).map_or(Ok(complete), Err)
}

/// Redrives interrupted cleanup on this host, including a restart between
/// writing the archive flag and marking the scopes.
pub(crate) async fn run() {
    let mut tick = tokio::time::interval(Duration::from_secs(30));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tick.tick().await;
        if let Err(e) = retry().await {
            eprintln!("[session processes] cleanup retry failed: {e:#}");
        }
    }
}

async fn retry() -> Result<()> {
    let dir = journal().await?;
    let scopes = tokio::task::spawn_blocking({
        let dir = dir.clone();
        move || live_scopes(&dir)
    })
    .await?;
    if scopes.is_empty() {
        return Ok(());
    }
    let index: HashMap<_, _> = crate::store::read_index()
        .await?
        .into_iter()
        .map(|item| (item.session_id, item.archived))
        .collect();
    // Tentative pending alone never cleans a session the index still holds
    // awake: a mark whose sleep then failed (its rollback included) would
    // otherwise stop that session's processes minutes later, unannounced.
    // What an awake row still owes is cleanup a settle or delete verified
    // against and failed — those scopes are marked owed, and only they
    // redrive here. The filter is a scan-time hint; the under-lock reading
    // below decides, so a session unsettled between the two is never
    // cleaned on the stale scan's say-so beyond what it owes.
    let ids: HashSet<_> = scopes
        .into_iter()
        .filter(|s| {
            s.owed
                || match index.get(&s.id) {
                    Some(&archived) => archived,
                    None => s.pending || old_enough(&s.path(&dir)),
                }
        })
        .map(|s| s.id)
        .collect();
    for id in ids {
        let _guard = super::lock(&id).await;
        match crate::store::get_session_index_item(&id).await? {
            Some(item) if item.archived => {
                if let Err(e) = mark_pending(&id).await {
                    eprintln!("[session processes] could not persist pending cleanup: {e:#}");
                }
                if let Err(e) = clean_pending(&id, None, false).await {
                    eprintln!("[session processes] cleanup retry failed: {e:#}");
                }
            }
            None => {
                if let Err(e) = mark(&id, true, true).await {
                    eprintln!("[session processes] could not persist pending cleanup: {e:#}");
                }
                if let Err(e) = clean_pending(&id, None, false).await {
                    eprintln!("[session processes] cleanup retry failed: {e:#}");
                }
            }
            Some(_) => {
                if let Err(e) = clean_pending(&id, None, true).await {
                    eprintln!("[session processes] cleanup retry failed: {e:#}");
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        net::{Ipv4Addr, TcpListener},
        process::{Command, Stdio},
        sync::atomic::{AtomicBool, Ordering},
    };

    const FIXTURE: &str = "WAIN_TEST_PROCESS_SCOPE";
    const FIXTURE_TEST: &str = "session_processes::unix::tests::disposable_process";

    fn child(mode: &str, dir: &Path) -> Command {
        let mut cmd = Command::new(std::env::current_exe().unwrap());
        cmd.args(["--exact", FIXTURE_TEST])
            .env(FIXTURE, mode)
            .env("WAIN_TEST_SCOPE_DIR", dir)
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        cmd
    }

    #[test]
    fn disposable_process() {
        let Ok(mode) = std::env::var(FIXTURE) else {
            return;
        };
        let dir = PathBuf::from(std::env::var_os("WAIN_TEST_SCOPE_DIR").unwrap());
        if mode == "launch" {
            child("listen", &dir).spawn().unwrap();
            return;
        }
        #[cfg(any(feature = "serve", feature = "desktop"))]
        if mode == "nested" {
            use portable_pty::{CommandBuilder, NativePtySystem, PtySize, PtySystem};
            let pair = NativePtySystem::default()
                .openpty(PtySize {
                    rows: 24,
                    cols: 80,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .unwrap();
            let mut command = CommandBuilder::new(std::env::current_exe().unwrap());
            command.args(["--exact", FIXTURE_TEST]);
            command.env(FIXTURE, "nested-wrapper");
            let mut shell = pair.slave.spawn_command(command).unwrap();
            drop(pair.slave);
            shell.wait().unwrap();
            return;
        }
        if mode == "nested-wrapper" {
            child("listen", &dir).spawn().unwrap().wait().unwrap();
            return;
        }
        static ENDED: AtomicBool = AtomicBool::new(false);
        extern "C" fn terminate(_: i32) {
            ENDED.store(true, Ordering::Relaxed);
        }
        // SAFETY: the test process's handler only sets an atomic flag.
        unsafe { libc::signal(libc::SIGTERM, terminate as *const () as libc::sighandler_t) };
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        std::fs::write(dir.join("port.tmp"), port.to_string()).unwrap();
        std::fs::rename(dir.join("port.tmp"), dir.join("port")).unwrap();
        let deadline = Instant::now() + Duration::from_secs(20);
        while !ENDED.load(Ordering::Relaxed) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        if ENDED.load(Ordering::Relaxed) {
            std::fs::write(dir.join("term"), []).unwrap();
        }
    }

    fn port(dir: &Path) -> u16 {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if let Ok(port) = std::fs::read_to_string(dir.join("port")) {
                return port.parse().unwrap();
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("fixture never bound a port");
    }

    #[test]
    #[cfg(any(feature = "serve", feature = "desktop"))]
    fn strict_delete_waits_for_an_incomplete_journal() {
        use crate::{finish_held_session, held_flags::EndOutcome, sink::Sink, store, tests};

        tests::in_disposable_home("session_processes::unix::tests::strict_delete_waits_for_an_incomplete_journal", async {
            let home = store::get_home_app_dir().await.unwrap();
            let root = tests::session_row("parent", home.to_str().unwrap(), None);
            store::append_session_index_item(root.clone()).await.unwrap();
            let transcript = store::get_session_path("parent").await.unwrap();
            std::fs::write(&transcript, "fixture transcript").unwrap();
            let journal = journal().await.unwrap();
            std::fs::create_dir_all(&journal).unwrap();
            let corrupt = journal.join(format!("{}.json", uuid::Uuid::new_v4()));
            std::fs::write(&corrupt, "[incomplete scope").unwrap();
            let sink = Sink::new(|_, _| {});
            let request = uuid::Uuid::new_v4().to_string();
            let result = finish_held_session("parent", &root.created, true, &request, None, None, None, false, sink.clone()).await;
            assert!(matches!(result, Err(error) if error.0.to_string().contains("Could not verify session cleanup")));
            assert_eq!(std::fs::read_to_string(&transcript).unwrap(), "fixture transcript");
            assert!(store::get_session_index_item("parent").await.unwrap().is_some());
            std::fs::remove_file(corrupt).unwrap();
            let retry = finish_held_session("parent", &root.created, true, &request, None, None, None, false, sink).await.unwrap();
            assert!(matches!(retry, EndOutcome::Applied { item: None, .. }));
            assert!(!transcript.exists());
        });
    }

    #[test]
    #[cfg(any(feature = "serve", feature = "desktop"))]
    fn refused_delete_keeps_hidden_rows_and_event_logs_until_cleanup_can_be_verified() {
        use crate::{finish_held_session, held_flags::EndOutcome, sink::Sink, store, tests};
        use std::os::unix::process::CommandExt;

        tests::in_disposable_home(
            "session_processes::unix::tests::refused_delete_keeps_hidden_rows_and_event_logs_until_cleanup_can_be_verified",
            async {
                let home = store::get_home_app_dir().await.unwrap();
                let path = home.to_str().unwrap();
                let root = tests::session_row("parent", path, None);
                let child = tests::session_row("hidden", path, Some("parent"));
                store::append_session_index_item(root.clone()).await.unwrap();
                store::append_session_index_item(child).await.unwrap();
                let logs = [store::get_session_path("parent").await.unwrap(), store::get_session_path("hidden").await.unwrap()];
                for path in &logs {
                    std::fs::write(path, "unchanged transcript").unwrap();
                }

                let mut command = Command::new("/bin/sleep");
                command.arg("15");
                // SAFETY: setsid only changes this disposable child.
                unsafe {
                    command.pre_exec(|| match libc::setsid() {
                        -1 => Err(io::Error::last_os_error()),
                        _ => Ok(()),
                    });
                }
                let mut process = command.spawn().unwrap();
                let dir = journal().await.unwrap();
                std::fs::create_dir_all(&dir).unwrap();
                Scope {
                    id: "parent".into(), root: None, sid: process.id(), token: uuid::Uuid::new_v4().to_string(),
                    boot: boot().unwrap(), terminal: false, nested: false, pending: true, owed: false, observed: Vec::new(),
                }.save(&dir).unwrap();
                let sink = Sink::new(|_, _| {});
                let request = uuid::Uuid::new_v4().to_string();
                let first = finish_held_session("parent", &root.created, true, &request, None, None, None, false, sink.clone()).await;
                let kept_running = process.try_wait().unwrap().is_none();
                process.kill().unwrap();
                process.wait().unwrap();
                assert!(kept_running);
                assert!(matches!(first, Err(error) if error.0.to_string().contains("still pending")));
                assert!(store::get_session_index_item("parent").await.unwrap().is_some());
                let child = store::get_session_index_item("hidden").await.unwrap().unwrap();
                assert!(child.hidden && child.parent_session_id.as_deref() == Some("parent"));
                for path in &logs {
                    assert_eq!(std::fs::read_to_string(path).unwrap(), "unchanged transcript");
                }

                let result = finish_held_session("parent", &root.created, true, &request, None, None, None, false, sink).await.unwrap();
                assert!(matches!(result, EndOutcome::Applied { item: None, .. }));
                for id in ["parent", "hidden"] {
                    assert!(store::get_session_index_item(id).await.unwrap().is_none());
                }
                assert!(logs.iter().all(|path| !path.exists()));
            },
        );
    }

    #[test]
    fn absent_scoped_signal_leaves_an_owned_listener_pending() {
        use std::os::unix::process::CommandExt;

        let token = uuid::Uuid::new_v4().to_string();
        let dir = std::env::temp_dir().join(format!("wain-process-scope-{token}"));
        std::fs::create_dir_all(&dir).unwrap();
        let mut command = child("listen", &dir);
        // SAFETY: setsid changes only the disposable child.
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() < 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
            });
        }
        let mut child = command.spawn().unwrap();
        let listening = port(&dir);
        let mut scope = Scope {
            id: "disposable".into(),
            root: Some(read(child.id()).unwrap().identity),
            sid: child.id(),
            token,
            boot: boot().unwrap(),
            terminal: false,
            nested: false,
            pending: true,
            owed: false,
            observed: Vec::new(),
        };
        scope.save(&dir).unwrap();
        let result = scope.clean_until(&dir, None, false, Duration::from_millis(200));
        let retained = read_scope(&scope.path(&dir)).unwrap();
        let alive = TcpListener::bind((Ipv4Addr::LOCALHOST, listening)).is_err();
        child.kill().unwrap();
        child.wait().unwrap();
        scope.remove(&dir).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
        assert!(result.unwrap_err().is::<ScopedSignalsUnavailable>());
        assert!(alive && retained.pending && retained.observed.contains(&scope.root.unwrap()));
        assert!(TcpListener::bind((Ipv4Addr::LOCALHOST, listening)).is_ok());
    }

    #[test]
    fn orphan_cleanup_verifies_the_launch_and_releases_its_port() {
        use std::os::unix::process::CommandExt;

        if !process::scoped_signals_available() {
            return;
        }

        let token = uuid::Uuid::new_v4().to_string();
        let dir = std::env::temp_dir().join(format!("wain-process-scope-{token}"));
        let external = dir.join("external");
        std::fs::create_dir_all(&external).unwrap();
        let mut cmd = child("launch", &dir);
        cmd.env(MARKER, &token);
        // SAFETY: setsid is async-signal-safe and touches only the test child.
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() < 0 {
                    Err(io::Error::last_os_error())
                } else {
                    Ok(())
                }
            })
        };
        let mut parent = cmd.spawn().unwrap();
        let sid = parent.id();
        assert!(parent.wait().unwrap().success());
        let listening = port(&dir);
        let mut outside = child("listen", &external)
            .env(MARKER, &token)
            .spawn()
            .unwrap();
        let shared_port = port(&external);
        let mut scope = Scope {
            id: "disposable".into(),
            root: None,
            sid,
            token: uuid::Uuid::new_v4().to_string(),
            boot: boot().unwrap(),
            terminal: false,
            nested: false,
            pending: true,
            owed: false,
            observed: Vec::new(),
        };
        scope.save(&dir).unwrap();
        assert!(!scope.clean(&dir, None).unwrap());
        assert!(scope.path(&dir).exists());
        assert!(TcpListener::bind((Ipv4Addr::LOCALHOST, listening)).is_err());
        scope.remove(&dir).unwrap();
        scope.token = token;
        scope.save(&dir).unwrap();
        assert!(scope.clean(&dir, None).unwrap());
        assert!(!scope.path(&dir).exists());
        assert!(dir.join("term").exists(), "the listener should get SIGTERM");
        assert!(TcpListener::bind((Ipv4Addr::LOCALHOST, listening)).is_ok());
        assert!(TcpListener::bind((Ipv4Addr::LOCALHOST, shared_port)).is_err());
        assert!(outside.try_wait().unwrap().is_none());
        outside.kill().unwrap();
        outside.wait().unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn stale_launches_are_pruned_without_settling_the_session() {
        use std::os::unix::process::CommandExt;

        let token = uuid::Uuid::new_v4().to_string();
        let dir = std::env::temp_dir().join(format!("wain-process-scope-{token}"));
        std::fs::create_dir_all(&dir).unwrap();
        let mut cmd = Command::new("/usr/bin/true");
        // SAFETY: setsid is async-signal-safe and touches only the test child.
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() < 0 {
                    Err(io::Error::last_os_error())
                } else {
                    Ok(())
                }
            })
        };
        let mut child = cmd.spawn().unwrap();
        let sid = child.id();
        child.wait().unwrap();
        let scope = Scope {
            id: "disposable".into(),
            root: None,
            sid,
            token,
            boot: boot().unwrap(),
            terminal: false,
            nested: false,
            pending: false,
            owed: false,
            observed: Vec::new(),
        };
        scope.save(&dir).unwrap();
        assert!(live_scopes(&dir).is_empty());
        assert!(!scope.path(&dir).exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(any(feature = "serve", feature = "desktop"))]
    #[test]
    fn a_live_nested_pty_can_be_cleaned_after_ownership_is_recorded() {
        use std::os::unix::process::CommandExt;

        if !process::scoped_signals_available() {
            return;
        }

        let token = uuid::Uuid::new_v4().to_string();
        let dir = std::env::temp_dir().join(format!("wain-process-scope-{token}"));
        std::fs::create_dir_all(&dir).unwrap();
        let mut command = child("nested", &dir);
        // SAFETY: setsid is async-signal-safe and only changes the disposable child.
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() < 0 {
                    Err(io::Error::last_os_error())
                } else {
                    Ok(())
                }
            })
        };
        let mut parent = command.spawn().unwrap();
        let listening = port(&dir);
        let scope = Scope {
            id: "disposable".into(),
            root: Some(read(parent.id()).unwrap().identity),
            sid: parent.id(),
            token,
            boot: boot().unwrap(),
            terminal: false,
            nested: false,
            pending: false,
            owed: false,
            observed: Vec::new(),
        };
        record_nested(&dir, &[], &scope, &process::snapshot().unwrap(), false).unwrap();
        let mut recorded = scopes(&dir).scopes;
        assert_eq!(recorded.len(), 1);
        let nested = recorded.first_mut().unwrap();
        assert_ne!(nested.sid, scope.sid);
        assert!(nested.clean(&dir, None).unwrap());
        assert!(parent.wait().unwrap().success());
        assert!(dir.join("term").exists());
        assert!(TcpListener::bind((Ipv4Addr::LOCALHOST, listening)).is_ok());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
