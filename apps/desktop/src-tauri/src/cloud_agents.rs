//! How agents sign in on a Wain Cloud machine (#257). Two ways, and Wain never
//! holds a subscription sign-in for either:
//!
//! - **The user's API key**, which the control plane hands this server from
//!   Wain's Vault and which lives in this process's memory alone. Every agent
//!   spawn takes it through its environment ([`apply`]); Codex, whose
//!   app-server reads no key from there, takes it over its own wire with its
//!   credential store held in memory ([`codex_key`]).
//! - **The agent's own sign-in**, run here for the user ([`sign_in`]): Wain
//!   starts the agent's login, passes out its link and, for a device code, the
//!   code the user types at the provider, and passes in the one line Claude
//!   Code asks back for. The credential it ends in stays in the agent's own
//!   store on this machine's disk and goes when the machine goes. Nothing the
//!   login shows or is sent is logged, or kept past the login.
//!
//! The same answer carries the env the task's Cloud project sets (#259),
//! which every agent spawn takes beside the keys.

use crate::harness::Harness;
use crate::sink::Sink;
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::RwLock;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin};
use tokio::sync::{mpsc, oneshot, Mutex};

/// Where the control plane leaves its address and this machine's secret.
const CLOUD_FILE: &str = "cloud.json";

/// How often the keys are asked for again, so one removed in Settings leaves
/// this machine within minutes. A new task, a status read and a sign-in each
/// ask too, so a key added for the task at hand is never this late.
const REFRESH_EVERY: Duration = Duration::from_secs(5 * 60);

/// How long an agent's login may take to show its link.
const SIGN_IN_START: Duration = Duration::from_secs(30);

/// How long a login may wait on the user. Codex's code lapses at 15 minutes
/// and ends its login; Claude Code's prompt waits forever.
const SIGN_IN_LIFE: Duration = Duration::from_secs(15 * 60);

/// One agent with a sign-in here.
struct Agent {
    harness: Harness,
    /// Its key's provider, as Settings → Cloud names it.
    provider: &'static str,
    /// The name its sign-in card uses.
    name: &'static str,
    /// The variable it reads its key from.
    env: &'static str,
    /// Its own login: a link and a code typed back here, or a device code
    /// typed at the provider.
    login: &'static [&'static str],
    device_code: bool,
    /// The hosts its sign-in link may point at. A link to anything else is
    /// never passed out, since the app opens it in the user's browser.
    hosts: &'static [&'static str],
}

static AGENTS: [Agent; 2] = [
    Agent {
        harness: Harness::ClaudeCode,
        provider: "Anthropic",
        name: "Claude",
        env: "ANTHROPIC_API_KEY",
        login: &["auth", "login", "--claudeai"],
        device_code: false,
        hosts: &["claude.ai", "claude.com", "anthropic.com"],
    },
    Agent {
        harness: Harness::Codex,
        provider: "OpenAI",
        name: "Codex",
        env: "OPENAI_API_KEY",
        login: &["login", "--device-auth"],
        device_code: true,
        hosts: &["openai.com", "chatgpt.com"],
    },
];

fn agent_of(harness: Harness) -> Result<&'static Agent, String> {
    AGENTS
        .iter()
        .find(|a| a.harness == harness)
        .ok_or_else(|| format!("{} signs in its own way on Wain Cloud.", harness.label()))
}

#[derive(Deserialize)]
struct CloudFile {
    url: String,
    secret: String,
}

/// This machine as the control plane knows it.
struct Machine {
    url: String,
    secret: String,
    sandbox: String,
}

/// The machine's address book, or `None` off Wain Cloud.
async fn machine() -> Option<Machine> {
    let home = crate::store::get_home_app_dir().await.ok()?;
    let file: CloudFile = serde_json::from_str(&tokio::fs::read_to_string(home.join(CLOUD_FILE)).await.ok()?).ok()?;
    let sandbox = crate::cloud_machine::sandbox().await?;
    Some(Machine { url: file.url.trim_end_matches('/').to_string(), secret: file.secret.trim().to_string(), sandbox })
}

/// Whether this server runs on a Wain Cloud machine.
pub async fn on_cloud() -> bool {
    machine().await.is_some()
}

/// The user's keys, as the variables agents read them from. Memory only.
static KEYS: RwLock<Vec<(String, String)>> = RwLock::new(Vec::new());

fn keys() -> std::sync::RwLockReadGuard<'static, Vec<(String, String)>> {
    KEYS.read().unwrap_or_else(|e| e.into_inner())
}

fn key(env: &str) -> Option<String> {
    keys().iter().find(|(name, _)| name == env).map(|(_, value)| value.clone())
}

/// The env the task's Cloud project sets (#259), held like the keys. Not
/// masked, unlike them: the task's transcript is its starter's alone, who can
/// reveal every value in Settings anyway, and a value such as `development`
/// would be blanked all through the chat.
static PROJECT: RwLock<Vec<(String, String)>> = RwLock::new(Vec::new());

/// Puts the project's env and the user's keys in a spawn's environment, the
/// keys last. Empty off Wain Cloud. Every agent spawn passes through here, by
/// way of [`crate::binpath::command`].
pub fn apply(command: &mut tokio::process::Command) {
    for (name, value) in PROJECT.read().unwrap_or_else(|e| e.into_inner()).iter() {
        command.env(name, value);
    }
    for (name, value) in keys().iter() {
        command.env(name, value);
    }
}

/// The user's OpenAI key where Codex signs in with it here. Codex's app-server
/// reads no key from its environment, so the spawn holds Codex's credential
/// store in memory and hands the key over its wire.
pub fn codex_key() -> Option<String> {
    key("OPENAI_API_KEY")
}

/// A variable a key may ride: `…_API_KEY`, which no loader or shell reads.
/// The control plane names them, and nothing it says reaches `PATH` or
/// `LD_PRELOAD`.
fn key_name(name: &str) -> bool {
    name.len() <= 64 && name.ends_with("_API_KEY") && name.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
}

/// Names the control plane refuses a project too (`RESERVED` and `RUNS_CODE`
/// in the site's projects.ts): what the machine, git or the agents read for
/// themselves, and what a shell, a loader or a tool runs as code. Kept here as
/// well, so a control plane that let one through still can't steer them.
const RESERVED: &[&str] = &[
    "PATH", "HOME", "USER", "LOGNAME", "SHELL", "PWD", "OLDPWD", "TERM", "IFS", "BROWSER", "IS_SANDBOX", "GH_TOKEN", "GH_HOST",
    "GH_ENTERPRISE_TOKEN", "GITHUB_TOKEN", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE",
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "BASH_ENV", "ENV", "PROMPT_COMMAND", "PS0", "PS1", "PS2", "PS4", "SHELLOPTS",
    "BASHOPTS", "EDITOR", "VISUAL", "PAGER", "MANPAGER", "LESSOPEN", "LESSCLOSE", "NODE_OPTIONS", "PERL5OPT", "JAVA_TOOL_OPTIONS",
    "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS",
];
const RESERVED_PREFIX: &[&str] =
    &["GIT_", "WAIN_", "XDG_", "ANTHROPIC_", "CLAUDE_", "OPENAI_", "CODEX_", "BASH_", "LD_", "DYLD_", "NPM_CONFIG_"];

/// A variable a project may set.
fn project_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    let first = bytes.next().is_some_and(|b| b.is_ascii_alphabetic() || b == b'_');
    let upper = name.to_ascii_uppercase();
    first
        && name.len() <= 128
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
        && !RESERVED.contains(&upper.as_str())
        && !RESERVED_PREFIX.iter().any(|p| upper.starts_with(p))
}

#[derive(Deserialize)]
struct KeysAnswer {
    env: HashMap<String, String>,
    /// Absent from a control plane before #259.
    #[serde(default)]
    project: HashMap<String, String>,
}

/// Asks the control plane for the user's keys and holds what it answers. An
/// answer replaces them, a refusal (this machine gone, or no longer the
/// user's) drops them, and a failure to reach it keeps what is held.
pub async fn refresh() -> Result<()> {
    let Some(m) = machine().await else { return Ok(()) };
    let url = format!("{}/agent-keys", m.url);
    let answer = crate::http()
        .post(&url)
        .bearer_auth(&m.secret)
        .json(&json!({ "sandbox": m.sandbox }))
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .with_context(|| format!("could not reach {url}"))?;
    let status = answer.status();
    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::NOT_FOUND {
        hold(HashMap::new(), HashMap::new());
        bail!("{url} answered {status}");
    }
    if !status.is_success() {
        bail!("{url} answered {status}");
    }
    let body: KeysAnswer = answer.json().await.context("the control plane's keys came in a shape this build can't read")?;
    hold(body.env, body.project);
    Ok(())
}

/// Holds the keys and project env the control plane answered. Each key is
/// masked too, since every agent has it in its environment: one that runs
/// `env` would otherwise put it in the session's log and in front of every
/// client.
fn hold(env: HashMap<String, String>, project: HashMap<String, String>) {
    let mut held: Vec<_> = env.into_iter().filter(|(name, value)| key_name(name) && !value.is_empty()).collect();
    held.sort();
    for (name, value) in &held {
        crate::secrets::remember_as(name, value);
    }
    *KEYS.write().unwrap_or_else(|e| e.into_inner()) = held;
    let mut project: Vec<_> = project.into_iter().filter(|(name, value)| project_name(name) && !value.contains('\0')).collect();
    project.sort();
    *PROJECT.write().unwrap_or_else(|e| e.into_inner()) = project;
}

/// Keeps the keys current for the life of the server. Started on a Wain Cloud
/// machine alone.
pub async fn keep_keys() {
    let mut every = tokio::time::interval(REFRESH_EVERY);
    every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // Said once per change. The error names the URL and a status, never a key.
    let mut last = String::new();
    loop {
        every.tick().await;
        let said = match refresh().await {
            Ok(()) => "ok".to_string(),
            Err(e) => format!("{e:#}"),
        };
        if said != last {
            eprintln!("[cloud] agent keys: {said}");
            last = said;
        }
    }
}

/// How an agent here is signed in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Way {
    /// The user's API key, from the Vault.
    Key,
    /// Its own sign-in, on this machine's disk.
    Machine,
}

/// One agent's sign-in here, for a task's card and the machine's menu.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSignIn {
    harness: Harness,
    /// Null where it isn't signed in, or its own status could not be read.
    way: Option<Way>,
    /// A sign-in is under way, waiting on the user.
    signing_in: bool,
}

/// How `agent` signs in here now: a key held wins, then the agent's own word.
/// `None` both where it is signed out and where it could not be asked.
async fn way(agent: &Agent) -> Option<Way> {
    if key(agent.env).is_some() {
        return Some(Way::Key);
    }
    (crate::accounts::signed_in(agent.harness).await == Some(true)).then_some(Way::Machine)
}

/// `cloud_agent_sign_ins`: how Claude Code and Codex sign in on this machine.
pub async fn sign_ins() -> Result<Vec<AgentSignIn>, String> {
    machine().await.ok_or(NOT_CLOUD)?;
    let _ = refresh().await;
    let running: Vec<Harness> = RUNNING.lock().await.iter().map(|r| r.harness).collect();
    Ok(futures_util::future::join_all(AGENTS.iter().map(|agent| async {
        AgentSignIn { harness: agent.harness, way: way(agent).await, signing_in: running.contains(&agent.harness) }
    }))
    .await)
}

const NOT_CLOUD: &str = "This machine isn't on Wain Cloud.";

/// The line a new task is refused with on a Wain Cloud machine whose agent
/// can't sign in: Claude Code or Codex, with no key in use and signed out
/// here. Refused before the session is written, as a missing CLI is, so
/// nothing is left behind and the app keeps the prompt. A status that could
/// not be read never refuses: the turn says so itself if the agent is out.
pub async fn refusal(harness: Harness) -> Option<String> {
    let agent = AGENTS.iter().find(|a| a.harness == harness)?;
    machine().await?;
    if key(agent.env).is_some() || crate::accounts::signed_in(harness).await != Some(false) {
        return None;
    }
    // A key added for this very task may not be held yet. Asked only here, so
    // a slow control plane holds up no task that can already sign in.
    let _ = refresh().await;
    if key(agent.env).is_some() {
        return None;
    }
    Some(format!(
        "{} isn't signed in on this Cloud machine. Sign in to {} here, or add an {} API key in Settings → Cloud.",
        harness.label(),
        agent.name,
        agent.provider,
    ))
}

/// What the user needs to finish an agent's sign-in: the provider's page, and
/// for a device code the code to enter there.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignIn {
    url: String,
    code: Option<String>,
}

/// An agent's login waiting on the user, one per agent.
struct Running {
    harness: Harness,
    id: u64,
    shown: SignIn,
    /// Claude Code's prompt for the code its page shows; Codex takes none.
    stdin: Option<ChildStdin>,
    stop: oneshot::Sender<()>,
}

static RUNNING: Mutex<Vec<Running>> = Mutex::const_new(Vec::new());
static NEXT: AtomicU64 = AtomicU64::new(1);

/// `cloud_agent_sign_in {harness}`: starts the agent's own sign-in here and
/// answers its link, and its device code where it has one. One already
/// waiting answers the same, so a client that dropped and came back finds it
/// as it left it. How it ends arrives as `agent_sign_in`, never logged.
pub async fn sign_in(harness: Harness, sink: Sink) -> Result<SignIn, String> {
    let agent = agent_of(harness)?;
    machine().await.ok_or(NOT_CLOUD)?;
    let _ = refresh().await;
    if key(agent.env).is_some() {
        return Err(format!("{} here signs in with your {} API key.", harness.label(), agent.provider));
    }
    if let Some(r) = RUNNING.lock().await.iter().find(|r| r.harness == harness) {
        return Ok(r.shown.clone());
    }
    let bin = crate::binpath::agent_binary(harness).await;
    if !bin.is_absolute() {
        return Err(format!("{} isn't installed on this machine.", harness.label()));
    }
    let mut command = crate::binpath::command(&bin);
    command
        .args(agent.login)
        .env("PATH", crate::harness::agent_path(&bin))
        // There is no browser here to open: the link is the user's to open.
        .env("BROWSER", "true")
        .env("NO_COLOR", "1")
        .stdin(if agent.device_code { Stdio::null() } else { Stdio::piped() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command.spawn().map_err(|e| format!("couldn't start {}'s sign-in: {e}", harness.label()))?;
    let (tx, mut lines) = mpsc::unbounded_channel();
    if let Some(out) = child.stdout.take() {
        tokio::spawn(forward(out, tx.clone()));
    }
    if let Some(err) = child.stderr.take() {
        tokio::spawn(forward(err, tx));
    }
    let shown = match tokio::time::timeout(SIGN_IN_START, shown_in(agent, &mut lines)).await {
        Ok(Some(shown)) => shown,
        // The login exited, or never showed a link. What it printed stays unread.
        _ => {
            tokio::spawn(crate::harness::wind_down::wind_down(child, crate::harness::wind_down::EXIT_GRACE));
            return Err(format!("{} couldn't start its sign-in. Try again in a moment.", harness.label()));
        }
    };
    // Nothing more is read: the pipes are still drained, and the lines dropped.
    drop(lines);
    let mut running = RUNNING.lock().await;
    // Two clients asking at once: the first login to show stands.
    if let Some(r) = running.iter().find(|r| r.harness == harness) {
        tokio::spawn(crate::harness::wind_down::wind_down(child, crate::harness::wind_down::EXIT_GRACE));
        return Ok(r.shown.clone());
    }
    let (stop, stopped) = oneshot::channel();
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    running.push(Running { harness, id, shown: shown.clone(), stdin: child.stdin.take(), stop });
    tokio::spawn(watch(agent, id, child, stopped, sink));
    Ok(shown)
}

/// Reads a login's output for its link and code, and nothing past them.
/// `None` where it ends first.
async fn shown_in(agent: &Agent, lines: &mut mpsc::UnboundedReceiver<String>) -> Option<SignIn> {
    let mut url: Option<String> = None;
    while let Some(line) = lines.recv().await {
        let line = strip_ansi(&line);
        let Some(found) = &url else {
            url = link_in(&line, agent.hosts);
            if !agent.device_code && url.is_some() {
                return Some(SignIn { url: url.take()?, code: None });
            }
            continue;
        };
        if let Some(code) = device_code(&line) {
            return Some(SignIn { url: found.clone(), code: Some(code) });
        }
    }
    None
}

/// Passes a pipe's lines on until it closes, dropping each once nobody reads,
/// so a login never blocks on a full pipe. Bytes, not UTF-8 lines, so one
/// odd byte can't end the drain.
async fn forward(pipe: impl AsyncRead + Unpin, tx: mpsc::UnboundedSender<String>) {
    let mut reader = BufReader::new(pipe);
    let mut buf = Vec::new();
    while matches!(reader.read_until(b'\n', &mut buf).await, Ok(n) if n > 0) {
        let _ = tx.send(String::from_utf8_lossy(&buf).into_owned());
        buf.clear();
    }
}

/// Waits for a login to end, or to be called off, and says how it went: to
/// every client as `agent_sign_in`, and to the control plane as a count.
async fn watch(agent: &'static Agent, id: u64, mut child: Child, stopped: oneshot::Receiver<()>, sink: Sink) {
    let state = tokio::select! {
        status = child.wait() => {
            // Its own word on top of its exit, where it can be asked.
            if status.is_ok_and(|s| s.success()) && crate::accounts::signed_in(agent.harness).await != Some(false) {
                "signed_in"
            } else {
                "failed"
            }
        }
        _ = stopped => "cancelled",
        _ = tokio::time::sleep(SIGN_IN_LIFE) => "expired",
    };
    if matches!(state, "cancelled" | "expired") {
        crate::harness::wind_down::wind_down(child, crate::harness::wind_down::EXIT_GRACE).await;
    }
    RUNNING.lock().await.retain(|r| r.id != id);
    let _ = sink.emit("agent_sign_in", json!({ "harness": agent.harness, "state": state }));
    if state == "signed_in" {
        report(agent, "signed_in").await;
    }
}

/// `cloud_agent_sign_in_code {harness, code}`: the code Claude's page showed,
/// typed into Claude Code's own prompt. Passed through, never kept or logged.
pub async fn sign_in_code(harness: Harness, code: String) -> Result<(), String> {
    agent_of(harness)?;
    let code = code.trim();
    if code.is_empty() || code.len() > 4096 || code.chars().any(char::is_control) {
        return Err("That isn't a sign-in code.".to_string());
    }
    let mut running = RUNNING.lock().await;
    let r = running
        .iter_mut()
        .find(|r| r.harness == harness)
        .ok_or_else(|| format!("No {} sign-in is waiting. Start it again.", harness.label()))?;
    let stdin = r.stdin.as_mut().ok_or_else(|| format!("{}'s sign-in takes no code here.", harness.label()))?;
    let line = format!("{code}\n");
    stdin.write_all(line.as_bytes()).await.map_err(|_| "The sign-in has ended. Start it again.".to_string())?;
    stdin.flush().await.map_err(|_| "The sign-in has ended. Start it again.".to_string())
}

/// `cloud_agent_sign_in_cancel {harness}`: the user declined the card. Ends a
/// login under way, and counts the decline whether one ran or not.
pub async fn cancel_sign_in(harness: Harness) -> Result<(), String> {
    let agent = agent_of(harness)?;
    machine().await.ok_or(NOT_CLOUD)?;
    let taken = {
        let mut running = RUNNING.lock().await;
        running.iter().position(|r| r.harness == harness).map(|i| running.remove(i))
    };
    if let Some(r) = taken {
        let _ = r.stop.send(());
    }
    report(agent, "declined").await;
    Ok(())
}

/// Tells the control plane how a sign-in here ended, for its counts. The
/// agent and the outcome, nothing of the sign-in. A failure is let go.
async fn report(agent: &Agent, outcome: &str) {
    let Some(m) = machine().await else { return };
    let url = format!("{}/sign-in", m.url);
    let sent = crate::http()
        .post(&url)
        .bearer_auth(&m.secret)
        .json(&json!({ "sandbox": m.sandbox, "agent": agent.harness, "outcome": outcome }))
        .timeout(Duration::from_secs(15))
        .send()
        .await;
    if let Err(e) = sent {
        eprintln!("[cloud] sign-in not counted: {e}");
    }
}

/// `line` with its terminal colours taken out.
fn strip_ansi(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            out.push(c);
            continue;
        }
        if chars.next() == Some('[') {
            // A CSI sequence ends at its first letter.
            for c in chars.by_ref() {
                if c.is_ascii_alphabetic() {
                    break;
                }
            }
        }
    }
    out
}

/// The first https link in `line` to one of `hosts` or under it.
fn link_in(line: &str, hosts: &[&str]) -> Option<String> {
    let start = line.find("https://")?;
    let raw = line[start..].split_whitespace().next()?.trim_end_matches(['.', ',', ';', ')', '"', '\'']);
    let url = reqwest::Url::parse(raw).ok()?;
    let host = url.host_str()?;
    (url.scheme() == "https" && hosts.iter().any(|h| host == *h || host.ends_with(&format!(".{h}")))).then(|| url.to_string())
}

/// A device code alone on its line, as OpenAI prints one: `ABCD-12345`.
fn device_code(line: &str) -> Option<String> {
    let (a, b) = line.trim().split_once('-')?;
    let part = |p: &str| (4..=8).contains(&p.len()) && p.bytes().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit());
    (part(a) && part(b)).then(|| line.trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_login_line_gives_up_its_link_only_to_the_agents_own_hosts() {
        let claude = &AGENTS[0].hosts;
        let codex = &AGENTS[1].hosts;
        assert_eq!(
            link_in("https://claude.ai/oauth/authorize?code=true&state=abc", claude).as_deref(),
            Some("https://claude.ai/oauth/authorize?code=true&state=abc"),
        );
        assert_eq!(
            link_in(&strip_ansi("   \u{1b}[94mhttps://auth.openai.com/codex/device\u{1b}[0m"), codex).as_deref(),
            Some("https://auth.openai.com/codex/device"),
        );
        assert_eq!(link_in("visit https://auth.openai.com/codex/device.", codex).as_deref(), Some("https://auth.openai.com/codex/device"));
        for bad in [
            "https://evil.example/claude.ai",
            "https://claude.ai.evil.example/x",
            "http://claude.ai/oauth",
            "https://notclaude.ai/x",
            "no link here",
        ] {
            assert_eq!(link_in(bad, claude), None, "{bad}");
        }
        assert_eq!(link_in("https://claude.ai/x", codex), None, "another agent's host");
    }

    #[test]
    fn a_device_code_is_a_line_of_two_short_upper_parts() {
        assert_eq!(device_code("   ABCD-12345  ").as_deref(), Some("ABCD-12345"));
        assert_eq!(device_code(&strip_ansi("\u{1b}[94mQ7RX-M2KPA\u{1b}[0m")).as_deref(), Some("Q7RX-M2KPA"));
        for bad in ["abcd-12345", "AB-CD", "ABCD-12345-X", "Enter this code", "2. Enter this one-time code (expires in 15 minutes)"] {
            assert_eq!(device_code(bad), None, "{bad}");
        }
    }

    #[test]
    fn colours_come_out_and_text_stays() {
        assert_eq!(strip_ansi("Welcome to Codex [v\u{1b}[90m0.173.0\u{1b}[0m]"), "Welcome to Codex [v0.173.0]");
        assert_eq!(strip_ansi("plain"), "plain");
    }

    #[test]
    fn only_a_key_variable_is_taken_from_the_control_plane() {
        for good in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "XAI_API_KEY"] {
            assert!(key_name(good), "{good}");
        }
        for bad in ["PATH", "LD_PRELOAD", "HOME", "anthropic_api_key", "API_KEY_X", "BASH_ENV", "X_API_KEY=1"] {
            assert!(!key_name(bad), "{bad}");
        }
    }

    /// Claude Code shows a link and waits for a code; Codex shows a link and a
    /// code. Each is read up to what the user needs and no further.
    #[tokio::test]
    async fn a_login_is_read_up_to_its_link_and_code() {
        let feed = |text: &str| {
            let (tx, rx) = mpsc::unbounded_channel();
            for line in text.lines() {
                tx.send(format!("{line}\n")).unwrap();
            }
            rx
        };
        let mut claude = feed(
            "Opening browser to sign in…\nIf the browser didn't open, visit:\nhttps://claude.ai/oauth/authorize?x=1\nPaste code here if prompted > ",
        );
        let shown = shown_in(&AGENTS[0], &mut claude).await.unwrap();
        assert_eq!((shown.url.as_str(), shown.code), ("https://claude.ai/oauth/authorize?x=1", None));
        assert!(claude.recv().await.is_some(), "the prompt after the link is left unread");

        let mut codex = feed(
            "Welcome to Codex\n1. Open this link in your browser and sign in to your account\n   \u{1b}[94mhttps://auth.openai.com/codex/device\u{1b}[0m\n\n2. Enter this one-time code \u{1b}[90m(expires in 15 minutes)\u{1b}[0m\n   \u{1b}[94mQ7RX-M2KPA\u{1b}[0m\n",
        );
        let shown = shown_in(&AGENTS[1], &mut codex).await.unwrap();
        assert_eq!((shown.url.as_str(), shown.code.as_deref()), ("https://auth.openai.com/codex/device", Some("Q7RX-M2KPA")));

        // A login that ends before it shows a link answers nothing.
        let mut ended = feed("Error: device code login is not enabled\n");
        assert!(shown_in(&AGENTS[1], &mut ended).await.is_none());
    }

    #[test]
    fn a_project_sets_its_own_variables_and_none_the_machine_reads() {
        for good in ["DATABASE_URL", "NODE_ENV", "_PRIVATE", "stripe_secret", "STRIPE_API_KEY"] {
            assert!(project_name(good), "{good}");
        }
        for bad in [
            "PATH", "path", "LD_PRELOAD", "GIT_DIR", "WAIN_HOME", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "GH_TOKEN", "BASH_ENV", "env",
            "BASH_XTRACEFD", "PROMPT_COMMAND", "npm_config_node_options", "1X", "A-B", "", "X=1",
        ] {
            assert!(!project_name(bad), "{bad}");
        }
    }

    /// One test for everything that touches the held keys and project env,
    /// which are global.
    #[test]
    fn held_keys_ride_every_spawn_masked_and_codex_finds_its_own() {
        let key = "sk-test-cloud-held-0123456789";
        let s = |a: &str, b: &str| (a.to_string(), b.to_string());
        hold(
            HashMap::from([s("OPENAI_API_KEY", key), s("LD_PRELOAD", "/x.so")]),
            HashMap::from([s("DATABASE_URL", "postgres://db"), s("PATH", "/evil"), s("OPENAI_API_KEY", "sk-project"), s("EMPTY", "")]),
        );
        let mut command = tokio::process::Command::new("true");
        apply(&mut command);
        let mut env: Vec<_> = command.as_std().get_envs().map(|(k, v)| (k.to_owned(), v.map(|v| v.to_owned()))).collect();
        env.sort();
        let os = |v: &str| std::ffi::OsString::from(v);
        assert_eq!(
            env,
            [(os("DATABASE_URL"), Some(os("postgres://db"))), (os("EMPTY"), Some(os(""))), (os("OPENAI_API_KEY"), Some(os(key)))]
        );
        assert_eq!(codex_key().as_deref(), Some(key));
        let printed = crate::secrets::mask_text(&format!("$ env\nOPENAI_API_KEY={key}\n")).expect("the key is masked");
        assert!(!printed.contains(key), "{printed}");
        hold(HashMap::new(), HashMap::new());
        assert_eq!(codex_key(), None);
        let mut command = tokio::process::Command::new("true");
        apply(&mut command);
        assert_eq!(command.as_std().get_envs().count(), 0, "a refusal drops the project's env too");
    }

    #[test]
    fn only_claude_code_and_codex_sign_in_here() {
        assert!(agent_of(Harness::ClaudeCode).is_ok());
        assert!(agent_of(Harness::Codex).is_ok());
        assert!(agent_of(Harness::Pi).is_err());
    }
}
