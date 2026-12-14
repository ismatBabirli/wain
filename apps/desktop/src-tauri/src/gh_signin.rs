//! `gh`'s own sign-in in a pseudo-terminal, for the onboarding dialog off a
//! Mac (#530): the link and one-time code `gh auth login --web` draws, read
//! off its output. The credential lands in `gh`'s own store on this machine;
//! nothing here reads, copies or logs it. One sign-in at a time.

use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;

struct Run {
    child: Box<dyn Child + Send + Sync>,
    writer: Box<dyn Write + Send>,
    out: Arc<Mutex<String>>,
    /// The code drawn beside the link, so a failure never quotes it back.
    code: String,
    // Held: dropping the master hangs the child up.
    _master: Box<dyn MasterPty + Send>,
}

static RUN: Mutex<Option<Run>> = Mutex::new(None);

const URL_WAIT: Duration = Duration::from_secs(30);
/// How long one wait holds before answering "not yet"; the dialog asks again.
const POLL: Duration = Duration::from_secs(20);
/// A terminal's "where is the cursor" query (DSR 6).
const CURSOR_ASK: &str = "\x1b[6n";

#[derive(Serialize)]
pub struct GhLoginStart {
    url: String,
    code: String,
}

/// Text as a terminal would show it: escape sequences gone. Ink draws the
/// spaces between words as cursor moves right (C) or to a column (G), so
/// those read as one space.
fn plain(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\x1b' {
            out.push(c);
            continue;
        }
        match chars.next() {
            Some('[') => {
                for c in chars.by_ref() {
                    if ('@'..='~').contains(&c) {
                        if (c == 'C' || c == 'G') && !out.ends_with([' ', '\n']) {
                            out.push(' ');
                        }
                        break;
                    }
                }
            }
            Some(']') => {
                while let Some(c) = chars.next() {
                    if c == '\x07' {
                        break;
                    }
                    if c == '\x1b' && chars.peek() == Some(&'\\') {
                        chars.next();
                        break;
                    }
                }
            }
            _ => {}
        }
    }
    out
}

/// The first `https://github.com/login/device` link in `raw`, whole even
/// where the drawn text wraps it (an OSC 8 link carries it in the raw bytes).
fn find_link(raw: &str) -> Option<String> {
    let mut from = 0;
    while let Some(i) = raw[from..].find("https://github.com/login/device") {
        let start = from + i;
        let end = raw[start..]
            .find(|c: char| c.is_whitespace() || c == '\x07' || c == '\x1b' || c == '"')
            .map_or(raw.len(), |e| start + e);
        return Some(raw[start..end].trim_end_matches(['.', ',']).to_string());
    }
    None
}

/// What `gh` drew once it is ready for the reader: its link and device code.
fn ready(raw: &str) -> Option<GhLoginStart> {
    let text = plain(raw);
    let url = find_link(&text)?;
    let code = crate::github::device_code(&text)?;
    Some(GhLoginStart { url, code })
}

/// `gh`'s last words, where it ended some other way: the newest line that
/// says something, the one-time code aside.
fn last_words(text: &str, code: &str) -> String {
    text.lines()
        .map(str::trim)
        .filter(|l| l.chars().any(char::is_alphanumeric))
        .filter(|l| code.is_empty() || !l.contains(code))
        .next_back()
        .map(str::to_string)
        .unwrap_or_else(|| "GitHub didn't answer.".into())
}

fn end(run: Option<Run>) {
    if let Some(mut run) = run {
        let _ = run.child.kill();
        let _ = run.child.wait();
    }
}

fn take() -> Option<Run> {
    RUN.lock().unwrap().take()
}

/// gh's login as the dialog runs it: `workflow` beyond gh's defaults, or
/// GitHub refuses an agent's push to CI files.
const LOGIN_ARGS: &[&str] = &["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web", "--scopes", "workflow"];

/// Starts `gh auth login --web` here in a terminal and answers its link and
/// one-time code.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn gh_sign_in_start() -> Result<GhLoginStart, String> {
    let bin = crate::binpath::gh().await.filter(|p| p.is_absolute()).ok_or("GitHub CLI isn't installed here.")?;
    tokio::task::spawn_blocking(move || start_blocking(&bin))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{e:#}"))
}

fn start_blocking(bin: &std::path::Path) -> Result<GhLoginStart> {
    end(take());
    // Wide, so the link is never wrapped across lines.
    let pair = native_pty_system()
        .openpty(PtySize { rows: 40, cols: 1000, pixel_width: 0, pixel_height: 0 })
        .context("couldn't open a terminal for the sign-in")?;
    let mut cmd = CommandBuilder::new(bin);
    cmd.args(LOGIN_ARGS);
    cmd.env("PATH", crate::harness::agent_path(bin));
    // The reader opens the link from the dialog, on whichever machine they
    // sit at; this one may have no browser at all.
    cmd.env("BROWSER", "true");
    cmd.env("GH_BROWSER", "true");
    // No GH_PROMPT_DISABLED: it skips gh's "Authenticate Git with your GitHub
    // credentials?" question, and with it the git credential helper and the
    // workflow scope. That one question is answered below instead; the
    // hostname, protocol and web flags skip the rest.
    for token in ["GH_TOKEN", "GITHUB_TOKEN"] {
        cmd.env_remove(token);
    }
    if let Some(home) = std::env::home_dir() {
        cmd.cwd(home);
    }
    let child = pair.slave.spawn_command(cmd).with_context(|| "couldn't start GitHub's sign-in")?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader()?;
    let writer = pair.master.take_writer()?;
    let out = Arc::new(Mutex::new(String::new()));
    let sink = out.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 {
                break;
            }
            sink.lock().unwrap().push_str(&String::from_utf8_lossy(&buf[..n]));
        }
    });
    let run = Run { child, writer, out, code: String::new(), _master: pair.master };
    // In RUN from the first poll, so a Cancel while the code is still loading
    // finds and stops the process instead of taking nothing.
    *RUN.lock().unwrap() = Some(run);

    let deadline = Instant::now() + URL_WAIT;
    let mut answered = 0;
    let mut git_asked = 0;
    loop {
        let Some(mut run) = take() else {
            bail!("The sign-in was cancelled.");
        };
        let raw = run.out.lock().unwrap().clone();
        // Where the cursor is, as a terminal would say. Windows' ConPTY opens
        // by asking and holds the child's output until it hears back, so gh
        // there drew nothing at all.
        for _ in answered..raw.matches(CURSOR_ASK).count() {
            run.writer.write_all(b"\x1b[1;1R")?;
            run.writer.flush()?;
            answered += 1;
        }
        // "Authenticate Git with your GitHub credentials?" defaults to Yes;
        // Enter takes it, which sets gh up as git's credential helper. Capped
        // at one: gh redraws the question with its answer, and a second Enter
        // left queued would answer whatever gh asks next.
        let asked = plain(&raw).matches(GIT_ASK).count().min(1);
        for _ in git_asked..asked {
            run.writer.write_all(b"\r")?;
            run.writer.flush()?;
            git_asked += 1;
        }
        if let Some(start) = ready(&raw) {
            // Interactive gh shows the code, then waits on Enter ("Press Enter
            // to open …") before it opens anything or polls GitHub. One Enter,
            // answered here once, where the code and link are both drawn.
            if plain(&raw).contains("Press Enter") {
                run.writer.write_all(b"\r")?;
                run.writer.flush()?;
            }
            run.code = start.code.clone();
            *RUN.lock().unwrap() = Some(run);
            return Ok(start);
        }
        if run.child.try_wait().ok().flatten().is_some() || Instant::now() > deadline {
            let words = last_words(&plain(&raw), &run.code);
            end(Some(run));
            bail!("GitHub gave no sign-in link: {words}");
        }
        *RUN.lock().unwrap() = Some(run);
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// gh's one remaining question once hostname, protocol and web are flags.
const GIT_ASK: &str = "Authenticate Git with your GitHub credentials?";

/// Waits up to [`POLL`] for the device flow to finish: true once signed in,
/// false while it still waits. A failed flow answers `gh`'s own last line.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn gh_sign_in_wait() -> Result<bool, String> {
    tokio::task::spawn_blocking(wait_blocking).await.map_err(|e| e.to_string())?.map_err(|e| format!("{e:#}"))
}

fn wait_blocking() -> Result<bool> {
    let deadline = Instant::now() + POLL;
    loop {
        let Some(mut run) = take() else {
            bail!("The sign-in ended. Start again.")
        };
        if let Some(status) = run.child.try_wait().ok().flatten() {
            if status.success() {
                // The held "nobody" must not outlive the sign-in it preceded.
                crate::issues::github::forget_account();
                return Ok(true);
            }
            std::thread::sleep(Duration::from_millis(200));
            let text = plain(&run.out.lock().unwrap());
            let code = run.code.clone();
            bail!("{}", last_words(&text, &code));
        }
        *RUN.lock().unwrap() = Some(run);
        if Instant::now() > deadline {
            return Ok(false);
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}

/// Ends the sign-in the reader walked away from: the `gh` process is stopped.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn gh_sign_in_cancel() {
    let _ = tokio::task::spawn_blocking(|| end(take())).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    /// gh's default scopes leave out `workflow`, and without it GitHub
    /// refuses an agent's push to CI files.
    #[test]
    fn the_gh_sign_in_asks_for_workflow() {
        assert!(LOGIN_ARGS.windows(2).any(|w| w == ["--scopes", "workflow"]));
        assert!(LOGIN_ARGS.contains(&"--web"));
    }

    /// As gh 2.97.0 drew `auth login --web` with prompts off.
    #[test]
    fn reads_ghs_device_link_and_code() {
        let raw = "\r\n! First copy your one-time code: 1A2B-3C4D\r\nOpen this URL to continue in your web browser: https://github.com/login/device\r\n";
        let start = ready(raw).unwrap();
        assert_eq!(start.url, "https://github.com/login/device");
        assert_eq!(start.code, "1A2B-3C4D");
    }

    /// Interactive gh draws the code and link, then waits on Enter before
    /// polling; the parse must see through that line, not wait past it.
    #[test]
    fn reads_the_code_before_the_press_enter_line() {
        let raw = "? Authenticate Git with your GitHub credentials? Yes\r\n! First copy your one-time code: 1A2B-3C4D\r\nPress Enter to open https://github.com/login/device in your browser... \r\n";
        let start = ready(raw).unwrap();
        assert_eq!(start.url, "https://github.com/login/device");
        assert_eq!(start.code, "1A2B-3C4D");
        assert!(plain(raw).contains("Press Enter"));
    }

    /// As gh 2.107.0 draws it, the code in brackets, the clipboard named.
    #[test]
    fn reads_ghs_bracketed_device_code() {
        let raw = "\x1b[0;33m!\x1b[0m One-time code (\x1b[0;1;39m9497-68A4\x1b[0m) copied to clipboard\r\n\x1b[0;1;39mOpen this URL\x1b[0m to continue in your web browser: https://github.com/login/device\r\n";
        let start = ready(raw).unwrap();
        assert_eq!(start.url, "https://github.com/login/device");
        assert_eq!(start.code, "9497-68A4");
    }

    #[test]
    fn a_failure_names_ghs_last_words_never_the_code() {
        let text = "! First copy your one-time code: 1A2B-3C4D\nFailed to log in to github.com: timed out\n";
        assert_eq!(last_words(text, "1A2B-3C4D"), "Failed to log in to github.com: timed out");
        // No code drawn yet: every line survives the filter, or an early
        // failure would always read as no answer at all.
        assert_eq!(last_words("dial tcp: connection refused\n", ""), "dial tcp: connection refused");
        assert_eq!(last_words("", ""), "GitHub didn't answer.");
    }
}
