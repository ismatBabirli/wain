//! What a terminal needs from the OS: a pty running the login shell with
//! Wain's shell integration, the threads that feed it, and what can be read
//! off it from outside — the foreground command, whether it waits on a
//! password, and the processes to kill.

use super::Term;
use anyhow::{Context, Result};
use portable_pty::{CommandBuilder, NativePtySystem, PtySize, PtySystem};
use std::{
    io::{Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};

const ZSHENV: &str = include_str!("shell/zshenv.zsh");
const ZPROFILE: &str = include_str!("shell/zprofile.zsh");
const ZSHRC: &str = include_str!("shell/zshrc.zsh");
const BASH: &str = include_str!("shell/wain.bash");
const FISH: &str = include_str!("shell/wain.fish");
const PWSH: &str = include_str!("shell/wain.ps1");

pub(super) struct Spawned {
    pub master: Box<dyn portable_pty::MasterPty + Send>,
    pub reader: Box<dyn Read + Send>,
    pub writer: Box<dyn Write + Send>,
    pub child: Box<dyn portable_pty::Child + Send + Sync>,
    pub pid: Option<u32>,
}

/// The reader's login shell: the account's own on Unix (#270, decision 6),
/// PowerShell on Windows.
fn login_shell() -> PathBuf {
    #[cfg(unix)]
    {
        // SAFETY: getpwuid's record is read at once, before anything else
        // could call it again.
        let from_passwd = unsafe {
            let pw = libc::getpwuid(libc::getuid());
            (!pw.is_null() && !(*pw).pw_shell.is_null())
                .then(|| std::ffi::CStr::from_ptr((*pw).pw_shell).to_string_lossy().into_owned())
        };
        from_passwd
            .filter(|s| !s.is_empty() && Path::new(s).exists())
            .or_else(|| std::env::var("SHELL").ok().filter(|s| !s.is_empty()))
            .map_or_else(|| PathBuf::from("/bin/sh"), PathBuf::from)
    }
    #[cfg(windows)]
    {
        crate::binpath::search_path("pwsh").unwrap_or_else(|| PathBuf::from("powershell.exe"))
    }
}

/// Writes the integration scripts where the shells read them, each time a
/// terminal opens, so an update's scripts are the ones used.
async fn scripts() -> Result<PathBuf> {
    let dir = super::dir().context("the terminal folder is not ready")?.join("shell");
    let written = dir.clone();
    tokio::task::spawn_blocking(move || write_scripts(&written)).await??;
    Ok(dir)
}

pub(super) fn write_scripts(dir: &Path) -> std::io::Result<()> {
    let zsh = dir.join("zsh");
    std::fs::create_dir_all(&zsh)?;
    for (path, body) in [
        (zsh.join(".zshenv"), ZSHENV),
        (zsh.join(".zprofile"), ZPROFILE),
        (zsh.join(".zshrc"), ZSHRC),
        (dir.join("wain.bash"), BASH),
        (dir.join("wain.fish"), FISH),
        (dir.join("wain.ps1"), PWSH),
    ] {
        if std::fs::read_to_string(&path).ok().as_deref() != Some(body) {
            std::fs::write(&path, body)?;
        }
    }
    Ok(())
}

/// The shell, with what makes it report its commands (OSC 133). A shell
/// Wain knows no integration for still runs, and its commands are told off
/// the pty's foreground process instead.
pub(super) fn command(shell: &Path, scripts: &Path) -> CommandBuilder {
    let name = shell.file_stem().and_then(|n| n.to_str()).unwrap_or_default().to_ascii_lowercase();
    let mut cmd = CommandBuilder::new(shell);
    match name.as_str() {
        "zsh" => {
            // zsh reads its startup files from ZDOTDIR: ours source the
            // reader's, then add the hooks after theirs.
            let user = std::env::var_os("ZDOTDIR")
                .filter(|v| !v.is_empty())
                .or_else(|| std::env::home_dir().map(PathBuf::into_os_string))
                .unwrap_or_default();
            cmd.env("WAIN_USER_ZDOTDIR", user);
            cmd.env("ZDOTDIR", scripts.join("zsh"));
            cmd.arg("-l");
        }
        "bash" => {
            cmd.args(["--init-file".as_ref(), scripts.join("wain.bash").as_os_str()]);
            cmd.arg("-i");
        }
        "fish" => {
            let source = format!("source '{}'", scripts.join("wain.fish").display());
            cmd.args(["-l", "-C", &source]);
        }
        "pwsh" | "powershell" => {
            let source = format!(". '{}'", scripts.join("wain.ps1").display());
            cmd.args(["-NoLogo", "-NoExit", "-ExecutionPolicy", "Bypass", "-Command", &source]);
        }
        _ => {
            #[cfg(unix)]
            cmd.arg("-l");
        }
    }
    cmd
}

/// Starts the login shell on a new pty in `cwd`, with the agent's own
/// environment: `wain` in it reaches this server as the session.
pub(super) async fn spawn(cwd: &str, cols: u16, rows: u16, session_id: &str) -> Result<Spawned> {
    let scripts = scripts().await?;
    let shell = login_shell();
    let mut cmd = command(&shell, &scripts);
    cmd.cwd(cwd);
    cmd.env("WAIN_SESSION_ID", session_id);
    if let Some(endpoint) = crate::orchestration::child_endpoint() {
        cmd.env("WAIN_ENDPOINT", endpoint);
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "Wain");
    // A server started from a terminal hands down that terminal's own marks.
    for key in ["TERM_PROGRAM_VERSION", "TERM_SESSION_ID", "ITERM_SESSION_ID", "VSCODE_INJECTION", "VSCODE_SHELL_INTEGRATION"] {
        cmd.env_remove(key);
    }
    #[cfg(unix)]
    let launch = {
        let launch = crate::session_processes::Launch::new(session_id, true).await?;
        cmd.env(crate::session_processes::MARKER, launch.token());
        launch
    };
    #[cfg(unix)]
    return start(cmd, cols, rows, Some(launch)).await;
    #[cfg(not(unix))]
    start(cmd, cols, rows).await
}

/// Runs one program on a new pty in `cwd`, with no shell around it and none
/// of the session's own environment: an agent's sign-in, which must not
/// reach this server as the session (#257).
pub(super) async fn spawn_program(mut cmd: CommandBuilder, cwd: &str, cols: u16, rows: u16) -> Result<Spawned> {
    cmd.cwd(cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "Wain");
    for key in ["WAIN_SESSION_ID", "WAIN_ENDPOINT", "WAIN_TOKEN"] {
        cmd.env_remove(key);
    }
    start(cmd, cols, rows, #[cfg(unix)] None).await
}

async fn start(
    cmd: CommandBuilder,
    cols: u16,
    rows: u16,
    #[cfg(unix)] launch: Option<crate::session_processes::Launch>,
) -> Result<Spawned> {
    start_with(cmd, cols, rows, move |_pid| {
        #[cfg(unix)]
        if let Some(launch) = launch {
            launch.record(_pid)?;
        }
        Ok(())
    }).await
}

async fn start_with(
    cmd: CommandBuilder,
    cols: u16,
    rows: u16,
    record: impl FnOnce(Option<u32>) -> Result<()> + Send + 'static,
) -> Result<Spawned> {
    let size = PtySize { rows, cols, pixel_width: 0, pixel_height: 0 };
    tokio::task::spawn_blocking(move || {
        let pair = NativePtySystem::default().openpty(size).context("could not open a pty")?;
        let reader = pair.master.try_clone_reader().context("could not read the pty")?;
        let writer = pair.master.take_writer().context("could not write the pty")?;
        let child = pair.slave.spawn_command(cmd).context("could not start the program")?;
        // The slave stays open only in the child, so the shell's exit reads as EOF.
        drop(pair.slave);
        let pid = child.process_id();
        if let Err(error) = record(pid) {
            drop((reader, writer, pair.master));
            abort_spawn(child);
            return Err(error);
        }
        Ok(Spawned { master: pair.master, reader, writer, child, pid })
    })
    .await?
}

fn abort_spawn(mut child: Box<dyn portable_pty::Child + Send + Sync>) {
    // No waiter has the child yet, so its unreaped PID still belongs to this handle.
    if matches!(child.try_wait(), Ok(Some(_))) {
        return;
    }
    if let Err(e) = child.kill() {
        eprintln!("[terminal] could not stop an incomplete launch: {e}");
    }
    for _ in 0..20 {
        if matches!(child.try_wait(), Ok(Some(_))) {
            return;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    drop(wait_loop(child));
}

#[cfg(all(test, unix))]
#[tokio::test]
async fn failed_registration_stops_and_reaps_the_pty_child() {
    let pid = std::sync::Arc::new(std::sync::Mutex::new(None));
    let captured = pid.clone();
    let mut command = CommandBuilder::new("/bin/sleep");
    command.arg("2");
    let error = start_with(command, 80, 24, move |child_id| {
        *captured.lock().unwrap() = child_id;
        anyhow::bail!("test journal write failure");
    }).await.err().unwrap();
    assert_eq!(error.to_string(), "test journal write failure");
    assert!(!crate::platform::pid_alive(pid.lock().unwrap().unwrap()));
}

pub(super) fn write_loop(
    mut writer: Box<dyn Write + Send>,
    inputs: std::sync::mpsc::Receiver<(Vec<u64>, Vec<u8>, usize)>,
    term: std::sync::Arc<super::Term>,
) {
    std::thread::spawn(move || {
        while let Ok((seqs, bytes, reserved)) = inputs.recv() {
            term.writer_started(&seqs);
            let write_started = std::time::Instant::now();
            if writer.write_all(&bytes).and_then(|()| writer.flush()).is_err() {
                term.writer_failed(&seqs, reserved);
                while let Ok((seqs, _bytes, reserved)) = inputs.try_recv() {
                    term.writer_failed(&seqs, reserved);
                }
                break;
            }
            // Delivery is here, not at the channel send: the line becomes
            // visible to sleep's grace clock only once its bytes are written,
            // and only the bytes admission reserved are released — unreserved
            // agent/Stop writes must not drain reader backlog on paper.
            term.writer_delivered(&seqs, reserved, write_started);
        }
    });
}

pub(super) fn read_loop(mut reader: Box<dyn Read + Send>, chunks: tokio::sync::mpsc::Sender<Vec<u8>>) {
    std::thread::spawn(move || {
        let mut buf = vec![0u8; 16 * 1024];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if chunks.blocking_send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
            }
        }
    });
}

pub(super) fn wait_loop(mut child: Box<dyn portable_pty::Child + Send + Sync>) -> tokio::sync::oneshot::Receiver<Option<i32>> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        let code = child.wait().ok().map(|s| s.exit_code() as i32);
        let _ = tx.send(code);
    });
    rx
}

/// What the poll reads off a running terminal.
#[derive(Default)]
pub(super) struct Probe {
    /// The foreground command's name, where it is not the shell.
    pub foreground: Option<String>,
    /// Echo off with line editing on: a password prompt.
    pub password: bool,
    /// Line editing on, so a quiet program at a question waits on a line.
    pub line_mode: bool,
}

#[cfg(unix)]
pub(super) fn probe(term: &Term) -> Probe {
    let inner = super::lock(&term.inner);
    let Some(running) = &inner.running else { return Probe::default() };
    let mut probe = Probe::default();
    if let Some(fd) = running.master.as_raw_fd() {
        // SAFETY: termios is plain data and the descriptor is the master's own.
        let mut t: libc::termios = unsafe { std::mem::zeroed() };
        if unsafe { libc::tcgetattr(fd, &mut t) } == 0 {
            let canonical = t.c_lflag & libc::ICANON != 0;
            probe.line_mode = canonical;
            probe.password = canonical && t.c_lflag & libc::ECHO == 0;
        }
    }
    let leader = running.master.process_group_leader().map(|p| p as u32);
    // The shell itself in front: nothing runs, and an integrated shell's own
    // line editor turns echo off, which is no password.
    if leader.is_none() || leader == running.pid {
        probe.password = false;
        probe.line_mode = false;
    } else if !inner.integrated {
        probe.foreground = leader.and_then(process_name);
    }
    probe
}

/// ConPTY has no foreground process group: a password prompt cannot be told
/// apart, and a shell without integration (cmd.exe) reports no commands.
#[cfg(windows)]
pub(super) fn probe(_: &Term) -> Probe {
    Probe::default()
}

#[cfg(target_os = "macos")]
fn process_name(pid: u32) -> Option<String> {
    let mut buf = [0u8; 256];
    // SAFETY: the buffer is writable for its whole length.
    let n = unsafe { libc::proc_name(pid as i32, buf.as_mut_ptr().cast(), buf.len() as u32) };
    (n > 0).then(|| String::from_utf8_lossy(&buf[..n as usize]).into_owned())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn process_name(pid: u32) -> Option<String> {
    std::fs::read_to_string(format!("/proc/{pid}/comm")).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// The processes the running command is made of, for Stop to clean up after:
/// the foreground process group on Unix, everything under the shell on Windows.
#[cfg(unix)]
pub(super) async fn foreground(term: &Term) -> Vec<u32> {
    let (leader, shell) = {
        let inner = super::lock(&term.inner);
        let Some(running) = &inner.running else { return Vec::new() };
        (running.master.process_group_leader().map(|p| p as u32), running.pid)
    };
    let Some(group) = leader.filter(|&g| Some(g) != shell) else { return Vec::new() };
    tokio::task::spawn_blocking(move || {
        let Ok(out) = std::process::Command::new("ps").args(["-axo", "pid=,pgid="]).output() else { return vec![group] };
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter_map(|line| {
                let mut words = line.split_whitespace();
                let pid = words.next()?.parse::<u32>().ok()?;
                (words.next()?.parse::<u32>().ok()? == group).then_some(pid)
            })
            .collect()
    })
    .await
    .unwrap_or_default()
}

#[cfg(windows)]
pub(super) async fn foreground(term: &Term) -> Vec<u32> {
    let Some(shell) = super::lock(&term.inner).running.as_ref().and_then(|r| r.pid) else { return Vec::new() };
    tokio::task::spawn_blocking(move || crate::local_servers::descendants(shell).into_iter().filter(|&p| p != shell).collect())
        .await
        .unwrap_or_default()
}

/// Kills what is still alive of `pids`: a polite signal first, then for good.
pub(super) async fn kill_all(pids: Vec<u32>) {
    let alive: Vec<u32> = pids.into_iter().filter(|&p| crate::platform::pid_alive(p)).collect();
    if alive.is_empty() {
        return;
    }
    #[cfg(unix)]
    for &pid in &alive {
        // SAFETY: plain signal delivery.
        unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) };
    }
    kill_after_grace(alive).await;
}

/// How long a signalled process gets before SIGKILL: wind_down's grace,
/// since a `claude` cut off mid-refresh signs the whole machine out (#161).
const GRACE: Duration = Duration::from_secs(5);

/// SIGKILLs whatever of `pids` is still alive once they had [`GRACE`] to
/// exit, returning early once all have.
async fn kill_after_grace(pids: Vec<u32>) {
    #[cfg(unix)]
    {
        let deadline = std::time::Instant::now() + GRACE;
        while std::time::Instant::now() < deadline && pids.iter().any(|&p| crate::platform::pid_alive(p)) {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
    for pid in pids.into_iter().filter(|&p| crate::platform::pid_alive(p)) {
        crate::platform::kill(pid);
    }
}

/// Ends the shell and everything started in it, walked before the shell dies
/// so no orphan is missed.
pub(super) async fn kill_tree(shell: u32) {
    let tree: Vec<u32> = tokio::task::spawn_blocking(move || crate::local_servers::descendants(shell).into_iter().collect())
        .await
        .unwrap_or_default();
    #[cfg(unix)]
    {
        for &pid in &tree {
            // A shell asked to hang up passes it to its jobs; SIGTERM for the rest.
            let signal = if pid == shell { libc::SIGHUP } else { libc::SIGTERM };
            // SAFETY: plain signal delivery.
            unsafe { libc::kill(pid as libc::pid_t, signal) };
        }
    }
    kill_after_grace(tree).await;
}
