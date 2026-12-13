//! Local web servers worth offering in the browser's empty state: the ones
//! belonging to *this* session's checkout.
//!
//! Two signals, since neither alone is right: anything listening under the
//! session's agent process is that session's server whoever asked for it,
//! and anything listening from a process whose working directory is inside
//! the session's tree is one the reader started by hand in that checkout.
//! Everything else on the machine — another worktree's server, databases,
//! daemons — is left out, so a list of one is the usual answer.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;
#[cfg_attr(windows, allow(unused_imports))]
use std::process::Command;

use crate::git::resolved;
use crate::session::manager;
use crate::store::get_session_index_item;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalServer {
    pub port: u16,
    pub process: String,
    /// Started under this session's agent, as against by hand in its tree.
    pub mine: bool,
    /// Its public link, where the reader or the agent shared it.
    pub share: Option<String>,
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn list_local_servers(
    session_id: String,
) -> Result<Vec<LocalServer>, String> {
    let root = manager().child_pid(&session_id).await;
    let cwd = get_session_index_item(&session_id)
        .await
        .map_err(|e| e.to_string())?
        .map(|item| PathBuf::from(item.cwd));
    let mut servers = tokio::task::spawn_blocking(move || discover(root, cwd.as_deref()))
        .await
        .map_err(|e| e.to_string())?;
    let shares = crate::share::list(Some(&session_id));
    for server in &mut servers {
        server.share = shares.iter().find(|s| s.port == server.port).map(|s| s.url.clone());
    }
    Ok(servers)
}

fn discover(root: Option<u32>, tree: Option<&Path>) -> Vec<LocalServer> {
    let mine = root.map(descendants).unwrap_or_default();
    let listeners = listening();
    let cwds = cwd_of(listeners.iter().map(|(pid, _, _)| *pid).collect());
    // lsof reports resolved paths, so a checkout reached through a symlink
    // never matched its own servers until the tree was resolved too.
    let tree = tree.map(resolved);
    let in_tree = |pid: u32| {
        tree.as_deref()
            .zip(cwds.get(&pid))
            .map(|(tree, cwd)| resolved(cwd).starts_with(tree))
            .unwrap_or(false)
    };
    // Wain's own DevTools port lists otherwise: a dev build runs from the tree.
    let me = std::process::id();
    let mut seen = HashSet::new();
    let mut out: Vec<LocalServer> = listeners
        .into_iter()
        .filter(|(pid, _, _)| *pid != me)
        .filter_map(|(pid, name, port)| {
            let is_mine = mine.contains(&pid);
            (is_mine || in_tree(pid)).then_some(LocalServer { port, process: name, mine: is_mine, share: None })
        })
        .filter(|s| seen.insert(s.port))
        .collect();
    out.sort_by_key(|s| (!s.mine, s.port));
    out
}

/// The ports anything under each root listens on, one list per root: a
/// terminal's shell, whose dev server the tab names (#270).
pub(crate) fn ports_under(roots: &[u32]) -> Vec<Vec<u16>> {
    let procs = processes();
    let listeners = listening();
    roots
        .iter()
        .map(|&root| {
            let tree = subtree(&procs.children, root);
            let mut ports: Vec<u16> = listeners.iter().filter(|(pid, _, _)| tree.contains(pid)).map(|(_, _, port)| *port).collect();
            ports.sort_unstable();
            ports.dedup();
            ports
        })
        .collect()
}

/// Every pid under `root`, `root` included.
pub(crate) fn descendants(root: u32) -> HashSet<u32> {
    subtree(&processes().children, root)
}

/// `root`'s subtree, or `None` when the process table could not be read: a
/// live root missing from the listing means the listing failed (no `ps`, an
/// empty one), and an empty answer must never read as "nothing runs there".
/// Callers about to stop something on the answer keep it running on `None`.
pub(crate) fn descendants_checked(root: u32) -> Option<HashSet<u32>> {
    let p = processes();
    p.args.contains_key(&root).then(|| subtree(&p.children, root))
}

/// The machine's processes: who started whom, and each one's command line.
#[derive(Default)]
struct Processes {
    children: HashMap<u32, Vec<u32>>,
    args: HashMap<u32, String>,
}

impl Processes {
    /// The bare program name: `bash` for `/bin/bash -c …`, `zsh` for a login
    /// shell's `-zsh`.
    fn name(&self, pid: u32) -> &str {
        let first = self.args.get(&pid).and_then(|a| a.split_whitespace().next()).unwrap_or_default();
        let base = first.rsplit(['/', '\\']).next().unwrap_or_default().trim_start_matches('-');
        // Windows names a process by its image, `bash.exe`.
        match base.len().checked_sub(4).and_then(|at| Some((at, base.get(at..)?))) {
            Some((at, ext)) if ext.eq_ignore_ascii_case(".exe") => &base[..at],
            _ => base,
        }
    }
}

/// Every process as `(pid, parent, command line)`, for a caller judging
/// processes by what they run.
#[cfg(unix)]
pub(crate) fn command_lines() -> Vec<(u32, u32, String)> {
    let p = processes();
    let parent: HashMap<u32, u32> = p
        .children
        .iter()
        .flat_map(|(ppid, kids)| kids.iter().map(move |kid| (*kid, *ppid)))
        .collect();
    p.args
        .into_iter()
        .map(|(pid, args)| (pid, parent.get(&pid).copied().unwrap_or(0), args))
        .collect()
}

#[cfg(unix)]
fn processes() -> Processes {
    // `ww`, or a long command line is cut to the terminal's width.
    let Ok(out) = Command::new("ps").args(["-axwwo", "pid=,ppid=,args="]).output() else {
        return Processes::default();
    };
    parse_ps(&String::from_utf8_lossy(&out.stdout))
}

/// The process table off a ToolHelp snapshot. Args are the image name alone:
/// a command line takes reading another process's memory.
///
/// Windows keeps a dead parent's pid on its children and reuses pids freely,
/// so a parent link is taken only from a process created before its child.
/// Without that check the walk could reach a stranger, and what it reaches is
/// killed.
#[cfg(windows)]
fn processes() -> Processes {
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

    fn created(pid: u32) -> Option<u64> {
        // SAFETY: the handle is checked and closed; the out pointers are locals.
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return None;
            }
            let zero = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
            let (mut c, mut e, mut k, mut u) = (zero, zero, zero, zero);
            let ok = GetProcessTimes(handle, &mut c, &mut e, &mut k, &mut u) != 0;
            CloseHandle(handle);
            ok.then(|| (u64::from(c.dwHighDateTime) << 32) | u64::from(c.dwLowDateTime))
        }
    }

    let mut rows = Vec::new();
    // SAFETY: the snapshot is checked and closed; `entry` carries its size.
    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE {
            return Processes::default();
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut more = Process32FirstW(snapshot, &mut entry) != 0;
        while more {
            let len = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(entry.szExeFile.len());
            let name = String::from_utf16_lossy(&entry.szExeFile[..len]);
            rows.push((entry.th32ProcessID, entry.th32ParentProcessID, name));
            more = Process32NextW(snapshot, &mut entry) != 0;
        }
        CloseHandle(snapshot);
    }

    let born: HashMap<u32, u64> = rows.iter().filter_map(|(pid, _, _)| Some((*pid, created(*pid)?))).collect();
    let mut p = Processes::default();
    for (pid, ppid, name) in rows {
        let older = matches!((born.get(&ppid), born.get(&pid)), (Some(parent), Some(child)) if parent <= child);
        if older && pid != ppid {
            p.children.entry(ppid).or_default().push(pid);
        }
        p.args.insert(pid, name);
    }
    p
}

/// `ps -o pid=,ppid=,args=`.
#[cfg_attr(windows, allow(dead_code))]
fn parse_ps(text: &str) -> Processes {
    let mut p = Processes::default();
    for line in text.lines() {
        let Some((pid, rest)) = line.trim_start().split_once(char::is_whitespace) else { continue };
        let rest = rest.trim_start();
        let (ppid, args) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
        let (Ok(pid), Ok(ppid)) = (pid.parse::<u32>(), ppid.parse::<u32>()) else { continue };
        p.children.entry(ppid).or_default().push(pid);
        p.args.insert(pid, args.trim().to_string());
    }
    p
}

/// Whether a command line is a test run: `npm test`, `pnpm test:e2e`,
/// `npx playwright test`, `cargo test`, `go test`, `python -m pytest`, `jest`,
/// `cypress run`, `node --test`.
///
/// Read off two places only, so a server named or configured like a test
/// (`node test_server.js`, `vite --config e2e.config.ts`) is still a server:
/// the program — a runner's own name, or the script or module a `node`,
/// `python` or `npx` runs, cut to its stem so `.bin/jest` and `jest.js` both
/// say `jest` — and the bare words after it, a subcommand like `test` or a
/// script name like `test:e2e`. Paths, options and an option's value are
/// passed over.
fn is_test_run(args: &str) -> bool {
    const RUNNERS: &[&str] = &["jest", "vitest", "mocha", "ava", "pytest", "nextest", "rspec", "phpunit", "karma", "cypress", "wdio"];
    const HOSTS: &[&str] = &["node", "python", "python3", "bun", "deno", "ruby", "npx", "bunx", "uvx"];
    let stem = |w: &str| w.rsplit('/').next().unwrap_or(w).split('.').next().unwrap_or_default().to_ascii_lowercase();
    let words: Vec<&str> = args.split_whitespace().collect();
    let mut at = 0;
    while words.get(at).is_some_and(|w| HOSTS.contains(&stem(w).as_str())) {
        at += 1;
        while let Some(w) = words.get(at).filter(|w| w.starts_with('-')) {
            at += 1;
            match *w {
                "--test" => return true,
                "-m" => break,
                _ => {}
            }
        }
    }
    let test_word = |w: &str| {
        let w = w.to_ascii_lowercase();
        !w.contains('/')
            && !w.contains('.')
            && (matches!(w.as_str(), "test" | "tests" | "e2e")
                || RUNNERS.contains(&w.as_str())
                || ["test:", "e2e:"].iter().any(|p| w.starts_with(p))
                || [":test", ":e2e"].iter().any(|s| w.ends_with(s)))
    };
    let Some(program) = words.get(at) else { return false };
    // `bun test` and `deno test`: past the host, the program is the subcommand.
    if RUNNERS.contains(&stem(program).as_str()) || test_word(program) {
        return true;
    }
    let mut option_value = false;
    words[at + 1..].iter().any(|w| {
        if w.starts_with('-') {
            option_value = !w.contains('=');
            return false;
        }
        !std::mem::take(&mut option_value) && test_word(w)
    })
}

/// What the session manager's serving sweep asks, per `(agent pid, background
/// shells)`: the ports those shells listen on where every one of them is a
/// server, else nothing.
///
/// Read off the OS rather than any harness's wire, since none says whether a
/// backgrounded command is a server, and a command's text is a poor guess at
/// it (`pnpm dev`, `cargo run`, `make serve`, a script). A server is what
/// listens on a port; a build or a test run, which the agent waits on, is not.
/// Each background shell is its own child of the agent — Claude Code runs every
/// Bash call as one — so a shell is serving when anything under it holds a
/// localhost listener. Counted rather than matched to tasks, since the wire
/// names no pid: a build beside a dev server is two tasks and one listening
/// shell, and stays working. Only shells count, so an MCP server the agent
/// spawned and that listens does not pass for one.
///
/// A test run can host a server of its own — Playwright's `webServer`, an
/// integration test binding a port — and it ends on its own, so the agent waits
/// on it. A shell counts only while nothing live under it is a test runner
/// ([`is_test_run`]), whose process lasts exactly as long as the run. The
/// shell's own command line is skipped: it holds the agent's whole script, so
/// a `cargo test && pnpm dev` already past its tests would still read as one.
/// CPU was the rejected signal: a dev server the reader is clicking through
/// burns it, and an e2e run waiting on a page sits idle. So was "the listener
/// is the shell's own command": `npm run dev` and `pnpm tauri dev` put wrappers
/// and a compiler around theirs, and Playwright puts its server under itself,
/// so the shape is per tool, not per intent.
pub(crate) fn serving(roots: &[(u32, usize)]) -> Vec<Vec<u16>> {
    let procs = processes();
    let mut ports_of: HashMap<u32, Vec<u16>> = HashMap::new();
    for (pid, _, port) in listening() {
        ports_of.entry(pid).or_default().push(port);
    }
    roots.iter().map(|&(root, shells)| serving_ports(&procs, &ports_of, root, shells)).collect()
}

fn serving_ports(procs: &Processes, ports_of: &HashMap<u32, Vec<u16>>, root: u32, shells: usize) -> Vec<u16> {
    #[cfg(unix)]
    const SHELLS: &[&str] = &["bash", "zsh", "sh", "dash", "fish"];
    // Claude's PowerShell tool runs PowerShell; Git Bash is still `bash`.
    #[cfg(windows)]
    const SHELLS: &[&str] = &["bash", "sh", "powershell", "pwsh", "cmd"];
    let mut ports = Vec::new();
    let mut listening = 0;
    for &child in procs.children.get(&root).into_iter().flatten() {
        // Case-blind, since Windows images keep whatever case they ship in.
        if !SHELLS.iter().any(|shell| shell.eq_ignore_ascii_case(procs.name(child))) {
            continue;
        }
        let tree = subtree(&procs.children, child);
        let testing = tree.iter().any(|&pid| pid != child && procs.args.get(&pid).is_some_and(|a| is_test_run(a)));
        let mut found: Vec<u16> = tree.iter().flat_map(|pid| ports_of.get(pid)).flatten().copied().collect();
        if !found.is_empty() && !testing {
            listening += 1;
            ports.append(&mut found);
        }
    }
    if listening < shells {
        return Vec::new();
    }
    ports.sort_unstable();
    ports.dedup();
    ports
}

fn subtree(children: &HashMap<u32, Vec<u32>>, root: u32) -> HashSet<u32> {
    let mut set = HashSet::from([root]);
    let mut stack = vec![root];
    while let Some(pid) = stack.pop() {
        for &c in children.get(&pid).into_iter().flatten() {
            if set.insert(c) {
                stack.push(c);
            }
        }
    }
    set
}

/// SIGKILLs everything under `root`, leaving `root` itself to its owner.
///
/// Read off the walk and signalled while the parent is still alive: a dead
/// parent's children are reparented and the walk loses them. The one statement
/// of that, so the two callers cannot drift — [`Session::kill_tree`] has a
/// `Session` to consume where a spawn that failed before one existed has only
/// a `Child`, and an agent left half-started is exactly when its MCP servers
/// are already running.
///
/// [`Session::kill_tree`]: crate::session::Session::kill_tree
pub(crate) async fn kill_descendants(root: u32) {
    let tree = tokio::task::spawn_blocking(move || descendants(root))
        .await
        .unwrap_or_default();
    for pid in tree.into_iter().filter(|&p| p != root) {
        // ponytail: a process group set at spawn would make this one signal
        // with no walk; four spawn sites to change if this bites.
        crate::platform::kill(pid);
    }
}

/// One listener a cleanup record says belongs to an ended session, with the
/// evidence to re-verify it before any signal: pid and port alone could be a
/// stranger's by the time a retry runs, so birth, name and cwd travel with it.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct OwnedRecord {
    pub session_id: String,
    pub pid: u32,
    pub port: u16,
    pub process: String,
    pub cwd: Option<PathBuf>,
    /// Windows creation time; Unix re-verifies by port, name and cwd instead.
    pub born: Option<u64>,
    /// A verified Delete journaled this before refusing: the row stays
    /// unarchived, yet cleanup is still owed — unlike a reopen, which
    /// makes the processes the session's again and moots the record.
    #[serde(default)]
    pub delete_owed: bool,
}

/// A listener still running after its session ended, for the review surface.
///
/// `verified` means a cleanup record ties it to the ended session by identity;
/// without one it is a candidate read off its working directory alone, shown
/// for review and left running until the reader stops it here.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LeftoverServer {
    pub pid: u32,
    pub port: u16,
    pub process: String,
    pub cwd: Option<String>,
    pub session_id: Option<String>,
    pub session_title: Option<String>,
    /// Kernel birth stamp, echoed back on Stop so the stop re-verifies the
    /// exact process that was displayed, not whichever holds the pid/port now.
    /// Decimal text: a Windows FILETIME overflows JS's exact-integer range.
    pub born: Option<String>,
    pub verified: bool,
    /// Cleanup already ran and could not verify this one's exit.
    pub pending: bool,
}

/// What ending one session owns by working directory, snapshotted before its
/// agent dies: afterwards the ancestry half of the evidence is gone.
pub(crate) struct SessionEndSnapshot {
    session_id: String,
    cwd_owned: Vec<OwnedRecord>,
    /// The session's exclusively-owned tree, when it has one: the boundary
    /// for what counts as sharing it (see [`tree_shared`]).
    tree: Option<PathBuf>,
    /// Agent and task-terminal descendants, for the non-Unix verify: no
    /// scope journal records them there, so only this snapshot can check.
    #[cfg(not(unix))]
    pub(crate) descendants: Vec<OwnedRecord>,
}

/// The journal of cleanup that could not verify an exit, one file per session
/// under `leftover-cleanup/`. The retry loop redrives it until every record's
/// process is gone, so a server outliving a failed stop stays stoppable.
fn pending_dir(home: &Path) -> PathBuf {
    home.join("leftover-cleanup")
}

/// One session's journal, strictly: a missing file is an empty journal, but
/// an unreadable or damaged one is an error — a verified Delete must not
/// read a broken journal as "nothing pending" over a reparented process
/// whose only ownership evidence was in it.
fn load_pending_strict(home: &Path, session_id: &str) -> Result<Vec<OwnedRecord>, String> {
    let path = pending_dir(home).join(format!("{session_id}.json"));
    match std::fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|e| format!("could not read pending cleanup for {session_id}: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(format!("could not read pending cleanup for {session_id}: {e}")),
    }
}

fn load_pending(home: &Path) -> Vec<OwnedRecord> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(pending_dir(home)) else { return out };
    for entry in entries.flatten() {
        if entry.path().extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        if let Ok(bytes) = std::fs::read(entry.path()) {
            if let Ok(mut records) = serde_json::from_slice::<Vec<OwnedRecord>>(&bytes) {
                out.append(&mut records);
            }
        }
    }
    out
}

fn save_pending(home: &Path, session_id: &str, records: &[OwnedRecord]) -> anyhow::Result<()> {
    let dir = pending_dir(home);
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(format!("{session_id}.json"));
    if records.is_empty() {
        let _ = std::fs::remove_file(&path);
        return Ok(());
    }
    crate::store::write_private_atomic(&path, &serde_json::to_vec(records)?)?;
    Ok(())
}

/// Every journal read-modify-write takes this: atomic replacement protects
/// one write, not the read-then-write sequence, and cleanup, retry and a
/// manual stop run concurrently on this one server.
static JOURNAL_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn journal_lock() -> std::sync::MutexGuard<'static, ()> {
    JOURNAL_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

/// Merges records into the session's journal file, deduped by pid and port.
fn record_pending(home: &Path, records: &[OwnedRecord]) {
    if records.is_empty() {
        return;
    }
    let _lock = journal_lock();
    let mut by_session: HashMap<&str, Vec<OwnedRecord>> = HashMap::new();
    for record in records {
        by_session.entry(&record.session_id).or_default().push(record.clone());
    }
    for (session_id, add) in by_session {
        let mut kept = load_pending(home)
            .into_iter()
            .filter(|r| r.session_id == session_id)
            .collect::<Vec<_>>();
        for record in add {
            // Keyed by identity, like drop_pending: a newer process reusing
            // pid+port under a different birth is a different record, and
            // deduping it away would leave it untracked when the stale one
            // is eventually dropped.
            if let Some(existing) = kept
                .iter_mut()
                .find(|r| r.pid == record.pid && r.port == record.port && r.born == record.born)
            {
                // Same identity re-journaled: a Delete obligation arriving
                // later upgrades the entry instead of being deduped away.
                existing.delete_owed |= record.delete_owed;
                continue;
            }
            kept.push(record);
        }
        if let Err(e) = save_pending(home, session_id, &kept) {
            eprintln!("[leftover servers] could not persist pending cleanup for {session_id}: {e:#}");
        }
    }
}

/// Drops finished records from the journal, re-reading under the lock so a
/// record appended while a stop ran is never overwritten by a stale list.
fn drop_pending(home: &Path, session_id: &str, done: &[OwnedRecord]) {
    if done.is_empty() {
        return;
    }
    let _lock = journal_lock();
    let kept: Vec<OwnedRecord> = load_pending(home)
        .into_iter()
        .filter(|r| {
            r.session_id != session_id
                || !done.iter().any(|d| d.pid == r.pid && d.port == r.port && d.born == r.born)
        })
        .filter(|r| r.session_id == session_id)
        .collect();
    if let Err(e) = save_pending(home, session_id, &kept) {
        eprintln!("[leftover servers] could not persist pending cleanup for {session_id}: {e:#}");
    }
}

/// Whether `pid` is gone for cleanup purposes: dead, or a zombie whose exit
/// nobody reaped — signal 0 still answers for the latter.
fn pid_gone(pid: u32) -> bool {
    if pid <= 1 || !crate::platform::pid_alive(pid) {
        return true;
    }
    #[cfg(unix)]
    {
        if let Ok(out) = Command::new("ps").args(["-p", &pid.to_string(), "-o", "stat="]).output() {
            let state = String::from_utf8_lossy(&out.stdout);
            if state.trim_start().starts_with('Z') {
                return true;
            }
        }
    }
    false
}

/// Signals one process: TERM where the platform has one, hard kill on
/// Windows. The check lives inside the signal path (audit token / pidfd on
/// Unix, one handle on Windows), so a pid reused between check and kill is
/// never signalled. No birth stamp, no signal: an inconclusive identity
/// fails closed and the record stays pending for a later, readable pass.
fn signal_pid(pid: u32, born: Option<u64>, terminate: bool) {
    if pid <= 1 || pid == std::process::id() {
        return;
    }
    let Some(b) = born else { return };
    #[cfg(unix)]
    {
        let how = if terminate { libc::SIGTERM } else { libc::SIGKILL };
        crate::session_processes::signal_born(pid, b, how);
    }
    #[cfg(not(unix))]
    {
        let _ = terminate;
        crate::platform::terminate_bound(pid, b);
    }
}

/// How `pid` stands against its recorded birth stamp. `Unknown` (the stamp
/// cannot be read) is neither alive-and-signalable nor gone: it counts as
/// still present for verification, and is never signalled.
#[derive(PartialEq)]
enum IdentityState {
    Alive,
    Gone,
    Unknown,
}

fn identity_state(pid: u32, born: Option<u64>) -> IdentityState {
    if pid_gone(pid) {
        return IdentityState::Gone;
    }
    match born {
        None => IdentityState::Alive,
        Some(b) => match birth_of(pid) {
            Some(x) if x == b => IdentityState::Alive,
            Some(_) => IdentityState::Gone,
            None => IdentityState::Unknown,
        },
    }
}

/// Whether `pid` is positively still the recorded process.
fn identity_alive(pid: u32, born: Option<u64>) -> bool {
    identity_state(pid, born) == IdentityState::Alive
}

/// The owned tree under `root`, admitted only while the root still is the
/// recorded incarnation and each member's parent chain reaches it — in two
/// consecutive process snapshots, with the same parent and the same birth
/// stamp in both. One snapshot is not enough: a pid reused between the
/// parent-link read and the birth read would enter with a valid stamp
/// belonging to an unrelated process, ancestry sampled for its predecessor.
/// A root that exited and whose pid was reused admits no children at all.
///
/// Members the two reads cannot settle (parent changed, birth became
/// unreadable, root exited mid-walk) come back separately as `unresolved`:
/// never signalled from this walk, but retained as survivor records so an
/// exit or reparent during the snapshot cannot silently drop a child that
/// may still be running — the caller journals them and retry re-verifies
/// each by its own recorded identity before any signal.
fn bound_tree(
    root: u32,
    root_born: Option<u64>,
) -> (HashMap<u32, Option<u64>>, Vec<(u32, Option<u64>, String)>) {
    let invert = |children: &HashMap<u32, Vec<u32>>| {
        let mut parent: HashMap<u32, u32> = HashMap::new();
        for (ppid, kids) in children {
            for kid in kids {
                parent.insert(*kid, *ppid);
            }
        }
        parent
    };
    let reaches = |parent: &HashMap<u32, u32>, mut cur: u32| {
        for _ in 0..128 {
            if cur == root {
                return true;
            }
            match parent.get(&cur) {
                Some(&p) => cur = p,
                None => return false,
            }
        }
        false
    };
    let first = processes();
    let parent1 = invert(&first.children);
    let candidates: Vec<u32> = subtree(&first.children, root).into_iter().filter(|&p| p != root).collect();
    let births1: HashMap<u32, Option<u64>> =
        candidates.iter().map(|&p| (p, birth_of(p))).collect();
    let root_bound = root_born.is_none() || birth_of(root) == root_born;
    let second = processes();
    let parent2 = invert(&second.children);
    let mut tree: HashMap<u32, Option<u64>> = HashMap::from([(root, root_born.or_else(|| birth_of(root)))]);
    let mut unresolved: Vec<(u32, Option<u64>, String)> = Vec::new();
    for pid in candidates {
        let settled = root_bound
            && parent1.get(&pid) == parent2.get(&pid)
            && reaches(&parent1, pid)
            && reaches(&parent2, pid)
            && birth_of(pid) == births1[&pid];
        if settled {
            tree.insert(pid, births1[&pid]);
        } else {
            unresolved.push((
                pid,
                births1[&pid],
                first.args.get(&pid).cloned().unwrap_or_default(),
            ));
        }
    }
    (tree, unresolved)
}

/// TERMs the whole owned tree, polls, KILLs survivors, polls again, and
/// answers whether every pid is verified gone. Identity is re-checked
/// before each signal round: a pid that died and was reused during the
/// grace keeps its number but not its birth, and is left alone.
fn terminate_tree(tree: &HashMap<u32, Option<u64>>) -> bool {
    let alive = |tree: &HashMap<u32, Option<u64>>| {
        tree.iter()
            .filter(|(&p, &b)| identity_state(p, b) != IdentityState::Gone)
            .count()
    };
    for (&pid, &born) in tree {
        if identity_alive(pid, born) {
            signal_pid(pid, born, true);
        }
    }
    let mut waited = Duration::ZERO;
    while waited < Duration::from_secs(5) && alive(tree) > 0 {
        std::thread::sleep(Duration::from_millis(100));
        waited += Duration::from_millis(100);
    }
    if alive(tree) > 0 {
        for (&pid, &born) in tree {
            if identity_alive(pid, born) {
                signal_pid(pid, born, false);
            }
        }
        waited = Duration::ZERO;
        while waited < Duration::from_secs(1) && alive(tree) > 0 {
            std::thread::sleep(Duration::from_millis(100));
            waited += Duration::from_millis(100);
        }
    }
    alive(tree) == 0
}

/// What a stop attempt settled. `survivors` are descendants still alive
/// after the listener itself died: once the parent is gone they reparent
/// and no later walk can find them, so their identities are captured here,
/// while the tree is still walked, and journaled by the caller.
struct TerminateOutcome {
    done: bool,
    survivors: Vec<OwnedRecord>,
}

impl TerminateOutcome {
    fn done() -> Self {
        Self { done: true, survivors: Vec::new() }
    }
    fn pending() -> Self {
        Self { done: false, survivors: Vec::new() }
    }
}

/// Re-verifies one record against the live process table, then stops its
/// tree. Identity is held across the whole stop:
///
/// - a positively different birth or name means the recorded process
///   already exited and the pid is a stranger's: the record is done, and
///   nothing is signalled;
/// - an unreadable birth, cwd or listener enumeration proves nothing, so
///   the record stays pending instead of being dropped or signalled blind —
///   a birthless record needs a positive name match before any signal;
/// - every signal round re-checks birth stamps (see [`terminate_tree`]).
fn terminate_record(record: &OwnedRecord) -> TerminateOutcome {
    if pid_gone(record.pid) {
        return TerminateOutcome::done();
    }
    // Establish the incarnation first, before any fallback evidence is
    // re-read: a birthless record adopts the stamp read now, and every
    // later read (name, cwd, the tree walk) must still describe that same
    // incarnation or nothing is signalled.
    let effective_born = match record.born {
        Some(born) => match birth_of(record.pid) {
            Some(b) if b == born => born,
            // Another process holds the pid now: the recorded one is gone.
            Some(_) => return TerminateOutcome::done(),
            // Unreadable: inconclusive, neither dropped nor signalled.
            None => return TerminateOutcome::pending(),
        },
        None => match birth_of(record.pid) {
            Some(b) => b,
            None => return TerminateOutcome::pending(),
        },
    };
    let listeners = listening_checked();
    if record.born.is_none() {
        // No stamp to hold (the read failed at snapshot time): only a
        // positive identification from this read authorizes any signal.
        if record.port != 0 {
            // An empty recorded name is no identification at all.
            if record.process.is_empty() {
                return TerminateOutcome::pending();
            }
            match &listeners {
                Some(list) => {
                    let Some((_, name, _)) =
                        list.iter().find(|(pid, _, port)| *pid == record.pid && *port == record.port)
                    else {
                        return TerminateOutcome::pending();
                    };
                    if *name != record.process {
                        return TerminateOutcome::done();
                    }
                }
                None => return TerminateOutcome::pending(),
            }
        } else {
            let procs = processes();
            match procs.args.get(&record.pid) {
                Some(current) if *current == record.process => {}
                Some(_) => return TerminateOutcome::done(),
                None => return TerminateOutcome::pending(),
            }
        }
    }
    if let Some(cwd) = &record.cwd {
        let now = cwd_of(vec![record.pid]);
        match now.get(&record.pid) {
            Some(p) if resolved(p) == resolved(cwd) => {}
            _ => return TerminateOutcome::pending(),
        }
    }
    let (tree, unresolved) = bound_tree(record.pid, Some(effective_born));
    let all_dead = terminate_tree(&tree);
    let procs = processes();
    let mut survivors: Vec<OwnedRecord> = tree
        .iter()
        .filter(|(&pid, &born)| pid != record.pid && identity_state(pid, born) != IdentityState::Gone)
        .map(|(&pid, &born)| OwnedRecord {
            session_id: record.session_id.clone(),
            pid,
            port: 0,
            process: procs.args.get(&pid).cloned().unwrap_or_default(),
            cwd: None,
            born,
            delete_owed: record.delete_owed,
        })
        .collect();
    // Unresolved members were never authorized to signal, but their
    // ownership evidence is retained: journaled here, each is re-verified
    // by its own identity on the next pass instead of being lost.
    survivors.extend(unresolved.into_iter().map(|(pid, born, process)| OwnedRecord {
        session_id: record.session_id.clone(),
        pid,
        port: 0,
        process,
        cwd: None,
        born,
        delete_owed: record.delete_owed,
    }));
    if !all_dead || !survivors.is_empty() {
        return TerminateOutcome { done: false, survivors };
    }
    if record.port == 0 {
        return TerminateOutcome::done();
    }
    match listening_checked() {
        Some(list) if !list.iter().any(|(pid, _, port)| *pid == record.pid && *port == record.port) => {
            TerminateOutcome::done()
        }
        _ => TerminateOutcome::pending(),
    }
}

/// Whether a pid is a process a live session owns: under an agent child, a
/// task terminal, or this server itself.
fn pending_matches(
    record: &OwnedRecord,
    pid: u32,
    port: u16,
    births: &HashMap<u32, Option<u64>>,
) -> bool {
    // Port 0 records are snapshotted descendants (Windows, where no scope
    // journal exists): they match their listener by pid and birth alone, so
    // a surviving descendant that holds a real port still surfaces.
    (record.port == port || record.port == 0)
        && record.pid == pid
        && record.born.map_or(true, |born| births.get(&pid).copied().flatten() == Some(born))
}

/// Classifies the machine's listeners into leftovers. A listener under a live
/// session is never one, whatever its cwd or records say; a pending record
/// verified by identity makes a leftover; a cwd inside an ended session's own
/// trees makes a candidate. Everything else is left out entirely.
#[allow(clippy::too_many_arguments)]
fn classify(
    listeners: &[(u32, String, u16)],
    cwds: &HashMap<u32, PathBuf>,
    births: &HashMap<u32, Option<u64>>,
    live_owned: &HashSet<u32>,
    ended: &[(String, String, Vec<PathBuf>)],
    pending: &[OwnedRecord],
    me: u32,
) -> Vec<LeftoverServer> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for (pid, name, port) in listeners {
        if *pid == me || *pid <= 1 || live_owned.contains(pid) || !seen.insert((*pid, *port)) {
            continue;
        }
        let cwd = cwds.get(pid).cloned();
        if let Some(record) = pending.iter().find(|r| pending_matches(r, *pid, *port, births)) {
            out.push(LeftoverServer {
                pid: *pid,
                port: *port,
                process: name.clone(),
                cwd: cwd.as_ref().map(|p| p.to_string_lossy().into_owned()),
                session_id: Some(record.session_id.clone()),
                session_title: ended.iter().find(|(id, _, _)| *id == record.session_id).map(|(_, t, _)| t.clone()),
                born: births.get(pid).copied().flatten().map(|b| b.to_string()),
                verified: true,
                pending: true,
            });
            continue;
        }
        let Some(cwd) = &cwd else { continue };
        let resolved_cwd = resolved(cwd);
        let Some((session_id, title, _)) = ended
            .iter()
            .find(|(_, _, trees)| trees.iter().any(|t| resolved_cwd.starts_with(t)))
        else {
            continue;
        };
        out.push(LeftoverServer {
            pid: *pid,
            port: *port,
            process: name.clone(),
            cwd: Some(cwd.to_string_lossy().into_owned()),
            session_id: Some(session_id.clone()),
            session_title: Some(title.clone()),
            born: births.get(pid).copied().flatten().map(|b| b.to_string()),
            verified: false,
            pending: false,
        });
    }
    out.sort_by_key(|s| (!s.verified, s.port));
    out
}

/// Live roots whose descendants are owned by sessions still running: every
/// non-archived session's agent child, every task terminal's shell. Gathered
/// here because child pids live behind the manager's async locks.
async fn live_roots() -> (Vec<crate::store::SessionIndexItem>, HashSet<u32>) {
    let items = crate::store::read_index().await.unwrap_or_default();
    let mut roots = HashSet::new();
    for item in items.iter().filter(|i| !i.archived) {
        if let Some(pid) = manager().child_pid(&item.session_id).await {
            roots.insert(pid);
        }
    }
    #[cfg(any(feature = "serve", feature = "desktop"))]
    roots.extend(crate::terminal::live_pids());
    (items, roots)
}

fn owned_under(roots: &HashSet<u32>) -> HashSet<u32> {
    let mut owned = HashSet::new();
    for &root in roots {
        owned.extend(descendants(root));
        owned.insert(root);
    }
    owned
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn list_leftover_servers() -> Result<Vec<LeftoverServer>, String> {
    let (items, roots) = live_roots().await;
    let home = crate::store::get_home_app_dir().await.map_err(|e| e.to_string())?;
    let pending = tokio::task::spawn_blocking(move || load_pending(&home))
        .await
        .map_err(|e| e.to_string())?;
    let ended: Vec<(String, String, Vec<PathBuf>)> = items
        .iter()
        .filter(|i| i.archived)
        .map(|i| {
            (
                i.session_id.clone(),
                i.title.clone(),
                vec![resolved(Path::new(&i.cwd)), resolved(Path::new(&i.project_path))],
            )
        })
        .collect();
    let live_owned = tokio::task::spawn_blocking(move || owned_under(&roots))
        .await
        .map_err(|e| e.to_string())?;
    tokio::task::spawn_blocking(move || {
        let listeners = listening();
        let cwds = cwd_of(listeners.iter().map(|(pid, _, _)| *pid).collect());
        let births: HashMap<u32, Option<u64>> = listeners
            .iter()
            .map(|(pid, _, _)| (*pid, birth_of(*pid)))
            .collect();
        classify(&listeners, &cwds, &births, &live_owned, &ended, &pending, std::process::id())
    })
    .await
    .map_err(|e| e.to_string())
}

/// Stops one leftover after re-verifying it against current evidence: it must
/// still classify as a leftover of an ended session (or a pending record's
/// own process), never merely hold the named port. Answered `true` when the
/// process is gone afterwards, `false` when it is not — in that case its
/// cleanup stays pending on this host and the retry loop keeps driving it.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn stop_leftover_server(
    pid: u32,
    port: u16,
    process: String,
    cwd: Option<String>,
    born: Option<String>,
) -> Result<bool, String> {
    let (items, roots) = live_roots().await;
    let home = crate::store::get_home_app_dir().await.map_err(|e| e.to_string())?;
    let ended: Vec<(String, String, Vec<PathBuf>)> = items
        .iter()
        .filter(|i| i.archived)
        .map(|i| (i.session_id.clone(), i.title.clone(), vec![resolved(Path::new(&i.cwd)), resolved(Path::new(&i.project_path))]))
        .collect();
    let live_owned = tokio::task::spawn_blocking(move || owned_under(&roots))
        .await
        .map_err(|e| e.to_string())?;
    let home2 = home.clone();
    tokio::task::spawn_blocking(move || {
        // An enumeration failure is inconclusive, never "no such row": say
        // so instead of reporting a stop that was never verified.
        let Some(listeners) = listening_checked() else {
            return Err("inconclusive".into());
        };
        let cwds = cwd_of(listeners.iter().map(|(pid, _, _)| *pid).collect());
        let births: HashMap<u32, Option<u64>> = listeners.iter().map(|(p, _, _)| (*p, birth_of(*p))).collect();
        let pending = load_pending(&home2);
        let rows = classify(&listeners, &cwds, &births, &live_owned, &ended, &pending, std::process::id());
        let Some(row) = rows.iter().find(|r| r.pid == pid && r.port == port) else {
            // Gone, or owned by a live session now: either way not stoppable here.
            return Ok(true);
        };
        // The stop must land on the process that was displayed, not on a
        // replacement that took the pid/port since: every echoed evidence
        // field has to match the fresh classification exactly.
        if row.process != process || row.cwd != cwd || row.born != born {
            // Changed since displayed: no retry is queued for a process
            // nobody has verified as the leftover.
            return Err("changed".into());
        }
        let record = pending
            .iter()
            .find(|r| pending_matches(r, pid, port, &births))
            .cloned()
            .unwrap_or_else(|| OwnedRecord {
                session_id: row.session_id.clone().unwrap_or_default(),
                pid,
                port,
                process: row.process.clone(),
                cwd: row.cwd.as_ref().map(PathBuf::from),
                born: births.get(&pid).copied().flatten(),
                delete_owed: false,
            });
        let outcome = terminate_record(&record);
        if outcome.done {
            drop_pending(&home2, &record.session_id, std::slice::from_ref(&record));
            if !outcome.survivors.is_empty() {
                record_pending(&home2, &outcome.survivors);
            }
            Ok(true)
        } else {
            let mut journal = vec![record.clone()];
            journal.extend(outcome.survivors);
            record_pending(&home2, &journal);
            Ok(false)
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Whether another live session shares the ending session's tree for this
/// listener. Sharing means it works *inside* the ending session's own tree
/// (a fork on the same worktree), not in a parent folder: a plain chat in
/// the project root shares nothing with a worktree under it, and counting
/// it would block every worktree auto-stop while any such chat is open.
fn tree_shared(listener_cwd: &Path, own_tree: Option<&Path>, others: &[PathBuf]) -> bool {
    match own_tree {
        // Another session working anywhere inside this session's own tree
        // shares it, wherever inside the tree the listener sits.
        Some(own) => others.iter().any(|t| t.starts_with(own)),
        None => others.iter().any(|t| listener_cwd.starts_with(t)),
    }
}

/// Snapshots what ending `session_id` owns before anything dies: listeners in
/// its own trees that no live session also owns (a shared checkout's server
/// belongs to whoever is still working there), plus — off Unix, where no
/// scope journal records the agent's descendants — those descendants
/// themselves, for verifying after the kill.
pub(crate) async fn snapshot_session_end(session_id: &str) -> SessionEndSnapshot {
    let (items, mut roots) = live_roots().await;
    let agent_pid = manager().child_pid(session_id).await;
    if let Some(pid) = agent_pid {
        roots.insert(pid);
    }
    #[cfg(not(unix))]
    let term_pids: Vec<u32> = {
        #[cfg(any(feature = "serve", feature = "desktop"))]
        {
            crate::terminal::live_pids_for(session_id)
        }
        #[cfg(not(any(feature = "serve", feature = "desktop")))]
        {
            Vec::new()
        }
    };
    let Some(item) = items.iter().find(|i| i.session_id == session_id).cloned() else {
        return SessionEndSnapshot {
            session_id: session_id.to_string(),
            cwd_owned: Vec::new(),
            tree: None,
            #[cfg(not(unix))]
            descendants: Vec::new(),
        };
    };
    // Only a tree nobody else works in is exclusively this session's. A
    // worktree session's cwd is its own; a plain session's cwd is the
    // project root, where the reader's own servers (an IDE `pnpm dev`, a
    // database) also live — matching those by cwd alone would stop
    // processes Wain never started, so for them cwd-owned listeners stay
    // candidates for the review surface instead of an automatic stop.
    let exclusive = resolved(Path::new(&item.cwd)) != resolved(Path::new(&item.project_path));
    let trees: Vec<PathBuf> = if exclusive {
        vec![resolved(Path::new(&item.cwd))]
    } else {
        Vec::new()
    };
    let shared: Vec<PathBuf> = items
        .iter()
        .filter(|i| !i.archived && i.session_id != session_id)
        .map(|i| resolved(Path::new(&i.cwd)))
        .collect();
    let session_id = session_id.to_string();
    let fallback_id = session_id.clone();
    let own_tree = trees.first().cloned();
    tokio::task::spawn_blocking(move || {
        let listeners = listening();
        let cwds = cwd_of(listeners.iter().map(|(pid, _, _)| *pid).collect());
        let live_owned = owned_under(&roots);
        let me = std::process::id();
        let mut cwd_owned = Vec::new();
        for (pid, name, port) in &listeners {
            if *pid == me || live_owned.contains(pid) {
                continue;
            }
            let Some(cwd) = cwds.get(pid) else { continue };
            let cwd = resolved(cwd);
            if !trees.iter().any(|t| cwd.starts_with(t)) {
                continue;
            }
            // Another live session works in this same tree: not exclusively
            // the ending session's, so it stays for them.
            if tree_shared(&cwd, own_tree.as_deref(), &shared) {
                continue;
            }
            cwd_owned.push(OwnedRecord {
                session_id: session_id.clone(),
                pid: *pid,
                port: *port,
                process: name.clone(),
                cwd: Some(cwd),
                born: birth_of(*pid),
                delete_owed: false,
            });
        }
        #[cfg(not(unix))]
        let descendants: Vec<OwnedRecord> = {
            let mut out = Vec::new();
            if let Some(root) = agent_pid {
                out.extend(descendant_records(&session_id, root));
            }
            for root in &term_pids {
                out.extend(descendant_records(&session_id, *root));
            }
            out
        };
        SessionEndSnapshot {
            session_id,
            cwd_owned,
            tree: own_tree,
            #[cfg(not(unix))]
            descendants,
        }
    })
    .await
    .unwrap_or_else(|_| SessionEndSnapshot {
        session_id: fallback_id,
        cwd_owned: Vec::new(),
        tree: None,
        #[cfg(not(unix))]
        descendants: Vec::new(),
    })
}

/// Stops the snapshot's cwd-owned listeners and verifies each exit, then
/// the session's journaled records: a reparented descendant from an earlier
/// attempt has no listener in a fresh snapshot, so the journal may be its
/// only remaining evidence, and a verified Delete must not pass over it.
/// Failures join the pending journal; `verify` turns any survivor into an
/// error so a delete can keep its data until cleanup completes.
pub(crate) async fn stop_cwd_owned(
    snapshot: &SessionEndSnapshot,
    verify: bool,
    delete_owed: bool,
) -> anyhow::Result<()> {
    let home = crate::store::get_home_app_dir().await?;
    let mut records = snapshot.cwd_owned.clone();
    if verify {
        for record in load_pending_strict(&home, &snapshot.session_id).map_err(|e| anyhow::anyhow!(e))? {
            if !records
                .iter()
                .any(|r| r.pid == record.pid && r.port == record.port && r.born == record.born)
            {
                records.push(record);
            }
        }
    }
    if records.is_empty() {
        return Ok(());
    }
    // Journaled records are older evidence: re-apply the live-owned and
    // shared-tree exclusions at signal time, or a second Delete could kill
    // a server another live session now shares this checkout with.
    let (items2, roots2) = live_roots().await;
    let shared2: Vec<PathBuf> = items2
        .iter()
        .filter(|i| !i.archived && i.session_id != snapshot.session_id)
        .map(|i| resolved(Path::new(&i.cwd)))
        .collect();
    let live_owned2 = tokio::task::spawn_blocking(move || owned_under(&roots2))
        .await
        .unwrap_or_default();
    let own_tree = snapshot.tree.clone();
    let (survivors, pending) = tokio::task::spawn_blocking(move || {
        let mut survivors = Vec::new();
        let mut pending = Vec::new();
        for r in &records {
            let shared_now = r.cwd.as_ref().is_some_and(|cwd| {
                let cwd = resolved(cwd);
                tree_shared(&cwd, own_tree.as_deref(), &shared2)
            });
            if live_owned2.contains(&r.pid) || shared_now {
                continue;
            }
            let outcome = terminate_record(r);
            if !outcome.done {
                pending.push(r.clone());
            }
            survivors.extend(outcome.survivors);
        }
        (survivors, pending)
    })
    .await
    .unwrap_or_default();
    if !pending.is_empty() || !survivors.is_empty() {
        let mut journal = pending.clone();
        journal.extend(survivors);
        if delete_owed {
            for record in &mut journal {
                record.delete_owed = true;
            }
        }
        record_pending(&home, &journal);
        let ports: Vec<String> = pending
            .iter()
            .map(|r| if r.port != 0 { r.port.to_string() } else { r.pid.to_string() })
            .collect();
        if verify {
            anyhow::bail!(
                "Could not stop every dev server of session {}. Still listening: {}. Its data was kept.",
                snapshot.session_id,
                ports.join(", ")
            );
        }
        eprintln!("[leftover servers] still listening after cleanup for {}: {}", snapshot.session_id, ports.join(", "));
    }
    Ok(())
}

/// Identity records for every process under `root`, taken while it still
/// lives: off Unix no scope journal outlives the agent, so this snapshot is
/// the only evidence a later verify can check a survivor against.
#[cfg(not(unix))]
pub(crate) fn descendant_records(session_id: &str, root: u32) -> Vec<OwnedRecord> {
    let procs = processes();
    descendants(root)
        .into_iter()
        .filter(|&pid| pid != root)
        .map(|pid| OwnedRecord {
            session_id: session_id.to_string(),
            pid,
            port: 0,
            process: procs.args.get(&pid).cloned().unwrap_or_default(),
            cwd: None,
            born: birth_of(pid),
            delete_owed: false,
        })
        .collect()
}

/// Polls already-signalled records until each verifies gone or the grace
/// runs out. Survivors join the pending journal; `verify` makes them an
/// error. Port 0 records (agent descendants) verify by pid identity alone;
/// listener records by their full evidence, through [`terminate_record`]'s
/// re-checks without another signal round.
#[cfg(not(unix))]
pub(crate) async fn verify_gone(
    records: &[OwnedRecord],
    verify: bool,
    delete_owed: bool,
) -> anyhow::Result<()> {
    if records.is_empty() {
        return Ok(());
    }
    let mut survivors: Vec<OwnedRecord> = records.to_vec();
    let mut waited = Duration::ZERO;
    while waited < Duration::from_secs(2) && !survivors.is_empty() {
        tokio::time::sleep(Duration::from_millis(100)).await;
        waited += Duration::from_millis(100);
        // A record whose birth read failed at snapshot time falls back to
        // its image name, never to the bare pid alone.
        let args = processes().args;
        survivors.retain(|r| {
            !pid_gone(r.pid)
                && match r.born {
                    // Unreadable birth is unknown, not gone: keep it.
                    Some(b) => birth_of(r.pid).map_or(true, |x| x == b),
                    None => match args.get(&r.pid) {
                        Some(a) => a == &r.process,
                        None => true,
                    },
                }
        });
    }
    // A survivor still holding its recorded port gets one full stop attempt:
    // TERM, grace, KILL, verified exit — the same path the retry loop drives.
    let mut still = Vec::new();
    for record in &survivors {
        if record.port != 0 {
            let record = record.clone();
            let outcome = tokio::task::spawn_blocking(move || terminate_record(&record))
                .await
                .unwrap_or_else(|_| TerminateOutcome::pending());
            if !outcome.survivors.is_empty() {
                still.extend(outcome.survivors);
            }
            if outcome.done {
                continue;
            }
        }
        still.push(record.clone());
    }
    if still.is_empty() {
        return Ok(());
    }
    let home = crate::store::get_home_app_dir().await?;
    let mut still = still;
    if delete_owed {
        for record in &mut still {
            record.delete_owed = true;
        }
    }
    record_pending(&home, &still);
    let label = still
        .iter()
        .map(|r| if r.port != 0 { r.port.to_string() } else { r.pid.to_string() })
        .collect::<Vec<_>>()
        .join(", ");
    if verify {
        anyhow::bail!("Could not verify every session process exited. Still running: {label}. Its data was kept.");
    }
    eprintln!("[leftover servers] session processes still running after cleanup: {label}");
    Ok(())
}

/// The retry loop: redrives the pending journal until each record verifies
/// gone. Records whose evidence stopped matching are dropped, never
/// signalled. A record is only ever stopped while its session's end still
/// stands: a session that is live again owns its processes once more, and
/// one whose tree a live session now shares is left for that session — the
/// record stays pending either way, under the session's lifecycle lock.
pub(crate) async fn run_leftover_retry() {
    let mut tick = tokio::time::interval(Duration::from_secs(30));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tick.tick().await;
        let Ok(home) = crate::store::get_home_app_dir().await else { continue };
        let mut by_session: HashMap<String, Vec<OwnedRecord>> = HashMap::new();
        for record in load_pending(&home) {
            by_session.entry(record.session_id.clone()).or_default().push(record);
        }
        for (session_id, records) in by_session {
            // Eligibility is read under the cascade lock, then the session's
            // own: a cascaded reopen takes them in that order (lib.rs), and
            // retry must not slip between its per-child locks and its commit
            // with a stale archive snapshot.
            let _cascade = crate::session_processes::CASCADE.lock().await;
            let _lifecycle = crate::session_processes::lock(&session_id).await;
            let item = match crate::store::get_session_index_item(&session_id).await {
                Ok(item) => item,
                // An unreadable index proves nothing about the end: skip
                // this tick rather than signalling on a stale snapshot.
                Err(_) => continue,
            };
            // Live again (unsettled): its processes are its own once more,
            // so ordinary records are moot and dropped. Records a verified
            // Delete journaled are owed cleanup even though the refused
            // Delete left the row unarchived — those stay and proceed.
            let (records, moot): (Vec<OwnedRecord>, Vec<OwnedRecord>) = match &item {
                Some(i) if !i.archived => records
                    .into_iter()
                    .partition(|r| r.delete_owed),
                _ => (records, Vec::new()),
            };
            if !moot.is_empty() {
                drop_pending(&home, &session_id, &moot);
            }
            if records.is_empty() {
                continue;
            }
            let (items, roots) = live_roots().await;
            let live_owned = tokio::task::spawn_blocking(move || owned_under(&roots))
                .await
                .unwrap_or_default();
            // The owed session's own row is unarchived (its Delete was
            // refused), so its tree counts as live here — exclude its own
            // item, or its owed listener is skipped as shared on every pass.
            // Another live session in the same tree still protects it.
            let live_trees: Vec<PathBuf> = items
                .iter()
                .filter(|i| !i.archived && i.session_id != session_id)
                .map(|i| resolved(Path::new(&i.cwd)))
                .collect();
            let home2 = home.clone();
            let records2 = records.clone();
            // Same own-tree rule as the snapshot: a plain chat's cwd is the
            // project root, which is no tree of its own — passing it as
            // Some would let any live task in the project block retries.
            let own_tree = item.as_ref().and_then(|i| {
                let cwd = resolved(Path::new(&i.cwd));
                (cwd != resolved(Path::new(&i.project_path))).then_some(cwd)
            });
            let (done, fresh) = tokio::task::spawn_blocking(move || {
                let excluded = |r: &OwnedRecord| {
                    if live_owned.contains(&r.pid) {
                        return true;
                    }
                    match &r.cwd {
                        Some(cwd) => {
                            let cwd = resolved(cwd);
                            tree_shared(&cwd, own_tree.as_deref(), &live_trees)
                        }
                        None => false,
                    }
                };
                let mut done = Vec::new();
                let mut fresh = Vec::new();
                for r in &records2 {
                    if excluded(r) {
                        continue;
                    }
                    let outcome = terminate_record(r);
                    if outcome.done {
                        done.push(r.clone());
                    }
                    fresh.extend(outcome.survivors);
                }
                (done, fresh)
            })
            .await
            .unwrap_or_default();
            drop_pending(&home2, &session_id, &done);
            if !fresh.is_empty() {
                record_pending(&home2, &fresh);
            }
        }
    }
}

/// A process's creation time where the platform hands one over: Windows'
/// FILETIME, which a reused pid does not share with its predecessor. Unix
/// has no equivalent here, so its records re-verify by port, name and cwd.
#[cfg(windows)]
pub(crate) fn birth_of(pid: u32) -> Option<u64> {
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME};
    use windows_sys::Win32::System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    // SAFETY: the handle is checked and closed; the out pointers are locals.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let zero = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
        let (mut c, mut e, mut k, mut u) = (zero, zero, zero, zero);
        let ok = GetProcessTimes(handle, &mut c, &mut e, &mut k, &mut u) != 0;
        CloseHandle(handle);
        ok.then(|| (u64::from(c.dwHighDateTime) << 32) | u64::from(c.dwLowDateTime))
    }
}

#[cfg(unix)]
fn birth_of(pid: u32) -> Option<u64> {
    crate::session_processes::birth_of(pid)
}

/// `(pid, process name, port)` for every TCP listener, via lsof's machine
/// format: one field per line, `p` opening a process and `n` naming a socket.
#[cfg(target_os = "macos")]
fn listening_checked() -> Option<Vec<(u32, String, u16)>> {
    // A spawn failure is `None`, never an empty list: cleanup must not read
    // a missing lsof as proof every listener is gone. An lsof that ran and
    // found nothing answers `Some(vec![])`.
    let out = Command::new("lsof")
        .args(["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"])
        .output()
        .ok()?;
    // lsof exits 1 when it ran and found nothing, which is a real empty
    // answer; any other failure (errors on stderr, exit >= 2, a signal) is
    // inconclusive and must not read as "no listeners".
    match out.status.code() {
        Some(0) | Some(1) if out.stderr.is_empty() => {}
        _ => return None,
    }
    Some(parse_lsof(&String::from_utf8_lossy(&out.stdout)))
}

/// Working directory per pid, for the listeners only. One lsof for the lot:
/// `-a` ands the pid list with the `cwd` descriptor.
#[cfg(target_os = "macos")]
fn cwd_of(pids: Vec<u32>) -> HashMap<u32, PathBuf> {
    if pids.is_empty() {
        return HashMap::new();
    }
    let list = pids.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
    let Ok(out) = Command::new("lsof").args(["-a", "-p", &list, "-d", "cwd", "-Fpn"]).output() else {
        return HashMap::new();
    };
    parse_cwds(&String::from_utf8_lossy(&out.stdout))
}

/// The same answer off `/proc`, since a fresh Ubuntu server has no lsof.
/// A socket's inode joins the listener table to the process holding it; only
/// processes this user may read are seen, which is every one it started.
#[cfg(target_os = "linux")]
fn listening_checked() -> Option<Vec<(u32, String, u16)>> {
    use std::fs;
    let mut any = false;
    let ports: HashMap<u64, u16> = ["/proc/net/tcp", "/proc/net/tcp6"]
        .iter()
        .filter_map(|f| {
            let text = fs::read_to_string(f).ok()?;
            any = true;
            Some(text)
        })
        .flat_map(|text| parse_proc_net(&text))
        .collect();
    if !any {
        return None;
    }
    let mut rows = Vec::new();
    let procs = fs::read_dir("/proc").ok()?;
    for entry in procs.flatten() {
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else { continue };
        let Ok(fds) = fs::read_dir(entry.path().join("fd")) else { continue };
        for fd in fds.flatten() {
            let Ok(link) = fs::read_link(fd.path()) else { continue };
            let inode = link.to_str().and_then(|l| l.strip_prefix("socket:[")?.strip_suffix(']')?.parse().ok());
            if let Some(&port) = inode.and_then(|i: u64| ports.get(&i)) {
                let name = fs::read_to_string(entry.path().join("comm")).unwrap_or_default();
                rows.push((pid, name.trim().to_string(), port));
            }
        }
    }
    Some(rows)
}

#[cfg(target_os = "linux")]
fn cwd_of(pids: Vec<u32>) -> HashMap<u32, PathBuf> {
    pids.into_iter()
        .filter_map(|pid| Some((pid, std::fs::read_link(format!("/proc/{pid}/cwd")).ok()?)))
        .collect()
}

/// Every loopback or wildcard TCP listener off the system's own tables, IPv4
/// and IPv6, named by image.
#[cfg(windows)]
fn listening_checked() -> Option<Vec<(u32, String, u16)>> {
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCP6ROW_OWNER_PID, MIB_TCPROW_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER,
    };
    use windows_sys::Win32::Networking::WinSock::{AF_INET, AF_INET6};

    /// The table for one family. A listener opening between the sizing call
    /// and the read grows the table past the buffer, which the call answers
    /// with the size it needs now, so it is asked again.
    fn table(family: u16) -> Option<Vec<u8>> {
        const ERROR_INSUFFICIENT_BUFFER: u32 = 122;
        let mut buf = Vec::new();
        let mut size = 0u32;
        for _ in 0..4 {
            buf.resize(size as usize, 0);
            let ptr = if buf.is_empty() { std::ptr::null_mut() } else { buf.as_mut_ptr().cast() };
            // SAFETY: `size` is the buffer's length, which the call writes
            // within or answers with the length it needs.
            match unsafe { GetExtendedTcpTable(ptr, &mut size, 0, family.into(), TCP_TABLE_OWNER_PID_LISTENER, 0) } {
                0 => return Some(buf),
                ERROR_INSUFFICIENT_BUFFER => size += 1024,
                _ => return None,
            }
        }
        None
    }

    /// The rows after the table's leading `u32` count, aligned as the
    /// system laid them out.
    fn rows<T: Copy>(buf: &[u8]) -> Vec<T> {
        if buf.len() < 4 {
            return Vec::new();
        }
        let count = u32::from_ne_bytes(buf[..4].try_into().unwrap()) as usize;
        let start = std::mem::align_of::<T>().max(4);
        (0..count)
            .filter_map(|i| {
                let at = start + i * std::mem::size_of::<T>();
                // SAFETY: bounds are checked; the system wrote `count` rows of `T`.
                (at + std::mem::size_of::<T>() <= buf.len()).then(|| unsafe { buf.as_ptr().add(at).cast::<T>().read_unaligned() })
            })
            .collect()
    }

    let port = |raw: u32| u16::from_be(raw as u16);
    let mut found: Vec<(u32, u16)> = rows::<MIB_TCPROW_OWNER_PID>(&table(AF_INET)?)
        .into_iter()
        // In network order: 127.x.x.x, or 0.0.0.0 for every address.
        .filter(|r| r.dwLocalAddr == 0 || r.dwLocalAddr & 0xff == 127)
        .map(|r| (r.dwOwningPid, port(r.dwLocalPort)))
        .collect();
    found.extend(
        rows::<MIB_TCP6ROW_OWNER_PID>(&table(AF_INET6)?)
            .into_iter()
            .filter(|r| {
                let a = r.ucLocalAddr;
                a == [0; 16] || a == std::net::Ipv6Addr::LOCALHOST.octets()
            })
            .map(|r| (r.dwOwningPid, port(r.dwLocalPort))),
    );
    let names = processes().args;
    Some(
        found
            .into_iter()
            .map(|(pid, port)| (pid, names.get(&pid).cloned().unwrap_or_default(), port))
            .collect(),
    )
}

/// The unchecked read for display paths: a failed enumeration shows nothing
/// there, where cleanup uses [`listening_checked`] and refuses to conclude.
fn listening() -> Vec<(u32, String, u16)> {
    listening_checked().unwrap_or_default()
}

/// A process's working directory sits in its own memory on Windows, so no
/// listener is matched by tree there; one under the agent still is.
#[cfg(windows)]
fn cwd_of(_: Vec<u32>) -> HashMap<u32, PathBuf> {
    HashMap::new()
}

/// `inode → port` for each loopback or wildcard listener in `/proc/net/tcp`
/// or `tcp6`. Addresses are hex in host byte order per 32-bit word, ports
/// plain hex; `0A` is LISTEN.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn parse_proc_net(text: &str) -> Vec<(u64, u16)> {
    const LOCAL: [&str; 3] = ["0100007F", "00000000000000000000000001000000", "0000000000000000FFFF00000100007F"];
    text.lines()
        .skip(1)
        .filter_map(|line| {
            let f: Vec<&str> = line.split_whitespace().collect();
            let (addr, port) = f.get(1)?.split_once(':')?;
            let local = LOCAL.contains(&addr) || addr.bytes().all(|b| b == b'0');
            (*f.get(3)? == "0A" && local).then_some(())?;
            Some((f.get(9)?.parse().ok()?, u16::from_str_radix(port, 16).ok()?))
        })
        .collect()
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn parse_cwds(text: &str) -> HashMap<u32, PathBuf> {
    let mut map = HashMap::new();
    let mut pid = 0u32;
    for line in text.lines() {
        match line.split_at(1) {
            ("p", rest) => pid = rest.parse().unwrap_or(0),
            ("n", rest) if pid != 0 => {
                map.insert(pid, PathBuf::from(rest));
            }
            _ => {}
        }
    }
    map
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn parse_lsof(text: &str) -> Vec<(u32, String, u16)> {
    let mut rows = Vec::new();
    let (mut pid, mut name) = (0u32, String::new());
    for line in text.lines() {
        match line.split_at(1) {
            ("p", rest) => pid = rest.parse().unwrap_or(0),
            ("c", rest) => name = rest.to_string(),
            ("n", rest) => {
                // `127.0.0.1:3000`, `[::1]:3000`, `*:3000`; loopback and
                // wildcard both answer on localhost.
                let Some((host, port)) = rest.rsplit_once(':') else { continue };
                let Ok(port) = port.parse::<u16>() else { continue };
                let local = matches!(host, "127.0.0.1" | "[::1]" | "*" | "localhost" | "0.0.0.0" | "[::]");
                if local && pid != 0 {
                    rows.push((pid, name.clone(), port));
                }
            }
            _ => {}
        }
    }
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A root the table cannot list is unverifiable, never childless: the
    /// sweep keeps such a terminal open rather than ending its shell.
    #[test]
    fn a_root_missing_from_the_table_is_unverifiable() {
        assert!(descendants_checked(std::process::id()).is_some(), "this process lists itself");
        assert!(descendants_checked(u32::MAX).is_none());
    }

    #[test]
    fn parses_lsof_machine_format() {
        let text = "p123\ncnode\nn[::1]:1420\np456\ncpostgres\nn127.0.0.1:5432\nn[::1]:5432\np789\ncsshd\nn10.0.0.5:22\n";
        let rows = parse_lsof(text);
        assert_eq!(rows[0], (123, "node".into(), 1420));
        assert_eq!(rows[1], (456, "postgres".into(), 5432));
        assert_eq!(rows.len(), 3, "a non-loopback bind is left out");
    }

    #[test]
    fn parses_proc_net() {
        let v4 = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   \
            0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000   501        0 111 1 0 100 0 0 10 0\n   \
            1: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000   501        0 222 1 0 100 0 0 10 0\n   \
            2: 0500000A:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 333 1 0 100 0 0 10 0\n   \
            3: 0100007F:0BB8 0100007F:D431 01 00000000:00000000 00:00000000 00000000   501        0 444 1 0 100 0 0 10 0\n";
        assert_eq!(parse_proc_net(v4), vec![(111, 3000), (222, 8080)], "a LAN bind and an open connection are left out");
        let v6 = "  sl  local_address remote_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n   \
            0: 00000000000000000000000001000000:1324 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000 501 0 555 1\n";
        assert_eq!(parse_proc_net(v6), vec![(555, 4900)]);
    }

    /// The real read, lsof on a Mac, `/proc` on Linux and the TCP table on
    /// Windows, finding a socket this process just opened, and where this
    /// process stands where the platform can say.
    #[test]
    fn finds_its_own_listener() {
        let socket = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = socket.local_addr().unwrap().port();
        let me = std::process::id();
        assert!(listening().iter().any(|(pid, _, p)| *pid == me && *p == port), "port {port} not listed");
        #[cfg(unix)]
        assert_eq!(cwd_of(vec![me]).get(&me).map(|p| resolved(p)), Some(resolved(&std::env::current_dir().unwrap())));
    }

    #[test]
    fn parses_ps_names() {
        let p = parse_ps("  10     1 /bin/zsh -c eval 'pnpm dev'\n  11    10 -zsh\n  12    10 node /x/node_modules/.bin/vite --port 5173\n");
        assert_eq!(p.name(10), "zsh");
        assert_eq!(p.name(11), "zsh");
        assert_eq!(p.name(12), "node");
        assert_eq!(p.args[&12], "node /x/node_modules/.bin/vite --port 5173");
        assert_eq!(p.children[&10], vec![11, 12]);
    }

    /// Windows' process table names images, so a shell is `bash.exe` there and
    /// must still count as one.
    #[test]
    fn names_a_windows_image_without_its_extension() {
        let mut p = Processes::default();
        for (pid, image) in [(1, "bash.exe"), (2, "NODE.EXE"), (3, r"C:\tools\zsh.exe"), (4, "exe")] {
            p.args.insert(pid, image.to_string());
        }
        assert_eq!(p.name(1), "bash");
        assert_eq!(p.name(2), "NODE");
        assert_eq!(p.name(3), "zsh");
        assert_eq!(p.name(4), "exe");
    }

    #[test]
    fn tells_a_test_run_from_a_server() {
        for run in [
            "npm test",
            "pnpm run test:e2e",
            "node /app/node_modules/.bin/playwright test",
            "cargo test --workspace",
            "go test ./...",
            "python -m pytest -x",
            "node /app/node_modules/jest/bin/jest.js",
            "npx cypress run",
            "node --test",
            "npm exec playwright test --reporter=line",
            "pnpm --filter web test",
            "sh -c playwright test",
            "cargo nextest run",
            "bun test",
            "deno test --allow-net",
            "bun run test:e2e",
        ] {
            assert!(is_test_run(run), "{run}");
        }
        for server in [
            "npm run dev",
            "node /app/node_modules/.bin/vite --port 5173",
            "node /repo/apps/desktop/scripts/tauri.mjs dev",
            "cargo run --bin api",
            "python -m http.server 8000",
            "next dev",
            "node /repo/test_server.js",
            "node_modules/.bin/vite --config e2e.config.ts",
            "npm run dev -- --mode test",
            "vite --root tests",
        ] {
            assert!(!is_test_run(server), "{server}");
        }
    }

    /// Playwright's `webServer` listens under the runner, so the shell holding
    /// it is a test run, not a server, until the runner exits.
    #[test]
    fn a_test_run_hosting_a_server_is_not_serving() {
        let procs = parse_ps(
            "10 1 bash -c eval 'npx playwright test'\n11 10 node /a/.bin/playwright test\n12 11 sh -c npm run dev\n13 12 node /a/.bin/vite\n\
             20 1 bash -c eval 'npx playwright test && npm run dev'\n21 20 node /a/.bin/vite\n",
        );
        let ports = HashMap::from([(13, vec![5180]), (21, vec![5173])]);
        assert_eq!(serving_ports(&procs, &ports, 1, 1), vec![5173], "the shell past its tests serves");
        assert!(serving_ports(&procs, &ports, 1, 2).is_empty(), "the one mid-run does not");
    }

    /// Agent 1 runs a dev server (bash 10 → node 11 on :5173), a build
    /// (bash 20 → cargo 21) and an MCP server listening on its own (node 30).
    #[test]
    fn serving_counts_listening_shells() {
        let procs = parse_ps("10 1 bash\n11 10 node\n20 1 bash\n21 20 cargo\n30 1 node\n");
        let ports = HashMap::from([(11, vec![5173, 24678]), (30, vec![9000])]);
        assert_eq!(serving_ports(&procs, &ports, 1, 1), vec![5173, 24678], "the server alone");
        assert!(serving_ports(&procs, &ports, 1, 2).is_empty(), "a build beside it keeps the agent working");
        let build_only = HashMap::from([(30, vec![9000])]);
        assert!(serving_ports(&procs, &build_only, 1, 1).is_empty(), "an MCP server's port is no shell's");
    }

    /// A dev server Claude's PowerShell tool started counts, as one under Git
    /// Bash does.
    #[test]
    #[cfg(windows)]
    fn a_powershell_serving_counts_on_windows() {
        let procs = parse_ps("10 1 powershell.exe\n11 10 node.exe\n20 1 bash.exe\n21 20 node.exe\n");
        let ports = HashMap::from([(11, vec![5173]), (21, vec![3000])]);
        assert_eq!(serving_ports(&procs, &ports, 1, 2), vec![3000, 5173]);
    }

    /// The ToolHelp walk reaches a real child, which is what kill and settle
    /// stand on.
    #[test]
    #[cfg(windows)]
    fn walks_a_real_child_on_windows() {
        let mut child = Command::new("cmd").args(["/c", "ping -n 10 127.0.0.1 >NUL"]).spawn().unwrap();
        let tree = descendants(std::process::id());
        let _ = child.kill();
        let _ = child.wait();
        assert!(tree.contains(&child.id()), "{tree:?}");
    }

    /// The real read: a shell under this process listening through a child.
    #[test]
    #[cfg(unix)]
    fn finds_a_real_shell_serving() {
        let mut shell = Command::new("sh")
            // `; true`, or the shell execs python and there is no shell to find.
            .args(["-c", "python3 -m http.server 0 --bind 127.0.0.1 >/dev/null 2>&1; true"])
            .spawn()
            .unwrap();
        let me = std::process::id();
        let mut found = Vec::new();
        for _ in 0..50 {
            found = serving(&[(me, 1)]).remove(0);
            if !found.is_empty() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        let _ = Command::new("pkill").args(["-P", &shell.id().to_string()]).status();
        let _ = shell.kill();
        let _ = shell.wait();
        assert!(!found.is_empty(), "the shell's server was not seen");
    }

    fn record(pid: u32, port: u16, cwd: Option<PathBuf>, born: Option<u64>) -> OwnedRecord {
        OwnedRecord {
            session_id: "s1".into(),
            pid,
            port,
            process: String::new(),
            cwd,
            born,
            delete_owed: false,
        }
    }

    /// Live-owned never lists; a pending record verifies; cwd in an ended
    /// session's tree is a candidate; everything else stays off the list.
    #[test]
    fn classifies_leftovers() {
        let listeners = vec![
            (10, "node".into(), 5173),
            (20, "python3".into(), 8000),
            (30, "node".into(), 3000),
            (40, "postgres".into(), 5432),
        ];
        let cwds: HashMap<u32, PathBuf> = [
            (20, PathBuf::from("/proj/ended/sub")),
            (30, PathBuf::from("/proj/ended")),
            (40, PathBuf::from("/elsewhere")),
        ]
        .into_iter()
        .collect();
        let births: HashMap<u32, Option<u64>> = listeners.iter().map(|(p, _, _)| (*p, None)).collect();
        let ended = vec![("s1".to_string(), "Ended chat".to_string(), vec![resolved(Path::new("/proj/ended"))])];
        let pending = vec![record(30, 3000, None, None)];
        let rows = classify(
            &listeners,
            &cwds,
            &births,
            &HashSet::from([10]),
            &ended,
            &pending,
            99,
        );
        assert_eq!(rows.len(), 2, "{rows:?}");
        let candidate = rows.iter().find(|r| r.pid == 20).expect("cwd candidate");
        assert!(!candidate.verified && !candidate.pending);
        assert_eq!(candidate.session_id.as_deref(), Some("s1"));
        assert_eq!(candidate.session_title.as_deref(), Some("Ended chat"));
        let verified = rows.iter().find(|r| r.pid == 30).expect("pending record");
        assert!(verified.verified && verified.pending);

        // A birth mismatch means the pid was reused: the record no longer
        // verifies it, and with no cwd tying it to the ended tree it is out.
        let births: HashMap<u32, Option<u64>> = [(30, Some(999))].into_iter().collect();
        let pending = vec![record(30, 3000, None, Some(123))];
        let rows = classify(
            &listeners,
            &HashMap::new(),
            &births,
            &HashSet::new(),
            &ended,
            &pending,
            99,
        );
        assert!(rows.iter().all(|r| r.pid != 30), "reused pid must not verify: {rows:?}");
    }

    /// A plain chat in the project root does not share a worktree under it;
    /// a fork inside the same worktree does.
    #[test]
    fn sharing_needs_work_inside_the_own_tree() {
        let own = PathBuf::from("/repo/.claude/worktrees/task");
        let listener = PathBuf::from("/repo/.claude/worktrees/task/app");
        assert!(tree_shared(&listener, Some(&own), &[PathBuf::from("/repo")]) == false);
        assert!(tree_shared(&listener, Some(&own), &[own.clone()]));
        assert!(tree_shared(&listener, Some(&own), &[PathBuf::from("/repo/.claude/worktrees/task/sub")]));
        assert!(!tree_shared(&listener, Some(&own), &[PathBuf::from("/other")]));
        // No own tree (plain session): the prefix rule stands as it was.
        assert!(tree_shared(&listener, None, &[PathBuf::from("/repo/.claude/worktrees/task")]));
        assert!(!tree_shared(&listener, None, &[PathBuf::from("/repo/.claude/worktrees/task/sub")]));
    }

    /// The real stop: a listener and the child it spawned both die on TERM
    /// and the port frees, verified against a record taken beforehand.
    #[test]
    #[cfg(unix)]
    fn stops_a_listeners_tree_and_frees_its_port() {
        let dir = std::env::temp_dir().join(format!("wain-leftover-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let probe = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = probe.local_addr().unwrap().port();
        drop(probe);
        let strip = dir.join("strip");
        // `exec` keeps one pid for the listener; the sleep is its child.
        let script = format!(
            "sleep 30 & echo $! > {}; exec python3 -m http.server {port} --bind 127.0.0.1 >/dev/null 2>&1",
            strip.display()
        );
        let mut child = Command::new("sh").args(["-c", &script]).current_dir(&dir).spawn().unwrap();
        let pid = child.id();
        let mut found = false;
        for _ in 0..50 {
            if listening().iter().any(|(p, _, pp)| *p == pid && *pp == port) {
                found = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(found, "listener never came up on {port}");
        let kid: u32 = std::fs::read_to_string(&strip).unwrap().trim().parse().unwrap();
        let process = listening()
            .iter()
            .find(|(p, _, pp)| *p == pid && *pp == port)
            .map(|(_, n, _)| n.clone())
            .unwrap_or_default();
        let record = OwnedRecord {
            session_id: "test".into(),
            pid,
            port,
            process,
            cwd: Some(PathBuf::from(&dir)),
            born: None,
            delete_owed: false,
        };
        let stopped = terminate_record(&record).done;
        // Read before any cleanup kill below: the assertion must judge what
        // production stopped, not what this test then kills itself.
        let kid_gone = pid_gone(kid);
        let _ = child.kill();
        let _ = child.wait();
        let _ = Command::new("kill").args(["-9", &kid.to_string()]).status();
        let free = std::net::TcpListener::bind(("127.0.0.1", port)).is_ok();
        std::fs::remove_dir_all(&dir).ok();
        assert!(stopped, "recorded listener was not verified stopped");
        assert!(kid_gone, "the listener's child survived");
        assert!(free, "port {port} still held");
    }

    #[test]
    fn parses_cwds() {
        let map = parse_cwds("p123\nfcwd\nn/Users/me/proj\np456\nfcwd\nn/tmp\n");
        assert_eq!(map[&123], PathBuf::from("/Users/me/proj"));
        assert_eq!(map[&456], PathBuf::from("/tmp"));
    }
}
