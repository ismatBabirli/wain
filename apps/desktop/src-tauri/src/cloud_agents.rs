//! How agents sign in on a Wain Cloud machine (#257). Two ways, and Wain never
//! holds a subscription sign-in for either:
//!
//! - **The user's API key**, which the control plane hands this server from
//!   Wain's Vault and which lives in this process's memory alone. Every agent
//!   spawn takes it through its environment ([`apply`]); Codex, whose
//!   app-server reads no key from there, takes it over its own wire with its
//!   credential store held in memory ([`codex_key`]).
//! - **The agent's own sign-in**, run here for the user ([`sign_in`]) in a
//!   private terminal in the task's own tab row: the user reads the login,
//!   clicks its link and types its code there, as on any machine of their
//!   own. Wain reads its output only as far as Claude's link, which the app
//!   opens, and nothing typed into it. The terminal keeps nothing on disk and
//!   the agent never sees it. The credential the login ends in stays in the
//!   agent's own store on this machine's disk and goes when the machine goes.
//!
//! The same answer carries the env the task's Cloud project sets (#259),
//! which every agent spawn takes beside the keys.

use crate::harness::Harness;
use crate::sink::Sink;
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::RwLock;
use std::time::Duration;
use tokio::sync::{oneshot, Mutex};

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

/// The name an agent's sign-in card uses: "Claude", "Codex".
pub fn sign_in_name(harness: Harness) -> &'static str {
    AGENTS.iter().find(|a| a.harness == harness).map_or(harness.label(), |a| a.name)
}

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

/// The server's sink, for starting held tasks (`cloud_held`) from a read
/// that has none. Set by [`keep_keys`].
static SINK: std::sync::OnceLock<Sink> = std::sync::OnceLock::new();

/// Keeps the keys current for the life of the server, and starts the tasks
/// held here once a key lets their agent sign in. Started on a Wain Cloud
/// machine alone.
pub async fn keep_keys(sink: Sink) {
    let _ = SINK.set(sink.clone());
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
        crate::cloud_held::release(&sink).await;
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
    /// A new task would be refused for it: no key held, and signed out here.
    needed: bool,
}

/// How `agent` signs in here now: a key held wins, then the agent's own word.
/// The status where it could not be asked is `None` both ways.
async fn sign_in_of(agent: &Agent, signing_in: bool) -> AgentSignIn {
    let held = key(agent.env).is_some();
    let signed = if held { None } else { crate::accounts::signed_in(agent.harness).await };
    let way = if held { Some(Way::Key) } else { (signed == Some(true)).then_some(Way::Machine) };
    AgentSignIn { harness: agent.harness, way, signing_in, needed: signed == Some(false) }
}

/// `cloud_agent_sign_ins`: how Claude Code and Codex sign in on this machine.
pub async fn sign_ins() -> Result<Vec<AgentSignIn>, String> {
    machine().await.ok_or(NOT_CLOUD)?;
    let _ = refresh().await;
    // A key added from a bot's card is read here first (`check_cloud_sign_in`).
    if let Some(sink) = SINK.get().cloned() {
        tokio::spawn(async move { crate::cloud_held::release(&sink).await });
    }
    let running: Vec<Harness> = RUNNING.lock().await.iter().map(|r| r.harness).collect();
    Ok(futures_util::future::join_all(AGENTS.iter().map(|agent| sign_in_of(agent, running.contains(&agent.harness)))).await)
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

/// What a task's card needs once an agent's sign-in starts: the private
/// terminal it runs in, which the app puts in the task's own Terminal tab,
/// and for Claude the link its page opens at. No terminal where the agent is
/// signed in here already, as after a drop that hid how a login ended.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignIn {
    terminal: Option<crate::terminal::TerminalInfo>,
    url: Option<String>,
}

/// An agent's login waiting on the user, one per agent.
struct Running {
    harness: Harness,
    term: Arc<crate::terminal::Term>,
    url: Option<String>,
    stop: oneshot::Sender<()>,
}

impl Running {
    fn shown(&self) -> SignIn {
        SignIn { terminal: Some(self.term.info()), url: self.url.clone() }
    }
}

static RUNNING: Mutex<Vec<Running>> = Mutex::const_new(Vec::new());

/// Sessions whose agent was signed in here for them, until their first
/// prompt logs "Signed in".
static SIGNED_FOR: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

/// `cloud_agent_sign_in {harness, sessionId}`: starts the agent's own login
/// here, in a private terminal in that task's tab row, and answers it. The
/// reader signs in there: Wain reads the login's output only up to Claude's
/// link, which the app opens, and nothing typed into it. One already waiting
/// answers the same, so a client that dropped and came back finds it as it
/// left it. How it ends arrives as `agent_sign_in`, never logged.
pub async fn sign_in(harness: Harness, session_id: String, sink: Sink) -> Result<SignIn, String> {
    let agent = agent_of(harness)?;
    machine().await.ok_or(NOT_CLOUD)?;
    let _ = refresh().await;
    if key(agent.env).is_some() {
        return Err(format!("{} here signs in with your {} API key.", harness.label(), agent.provider));
    }
    if let Some(r) = RUNNING.lock().await.iter().find(|r| r.harness == harness) {
        return Ok(r.shown());
    }
    if crate::accounts::signed_in(harness).await == Some(true) {
        return Ok(SignIn { terminal: None, url: None });
    }
    let bin = crate::binpath::agent_binary(harness).await;
    if !bin.is_absolute() {
        return Err(format!("{} isn't installed on this machine.", harness.label()));
    }
    let mut program = portable_pty::CommandBuilder::new(&bin);
    program.args(agent.login);
    program.env("PATH", crate::harness::agent_path(&bin));
    // There is no browser here: Claude's link is the reader's to open.
    program.env("BROWSER", "true");
    let home = std::env::home_dir().map(|h| h.to_string_lossy().into_owned()).unwrap_or_else(|| "/".into());
    let term = crate::terminal::open_private(&session_id, &home, program)
        .await
        .map_err(|e| format!("couldn't start {}'s sign-in: {e:#}", harness.label()))?;
    let url = if agent.device_code {
        None
    } else {
        // An empty answer where it ends or shows none: the terminal says why.
        tokio::time::timeout(SIGN_IN_START, term.watch(|bytes, ended| if ended.is_some() { Some(None) } else { link_of(bytes, agent.hosts).map(Some) }))
            .await
            .ok()
            .flatten()
    };
    let mut running = RUNNING.lock().await;
    // Two clients asking at once: the first login to show stands.
    if let Some(r) = running.iter().find(|r| r.harness == harness) {
        let _ = crate::terminal::end(&term.id).await;
        return Ok(r.shown());
    }
    let (stop, stopped) = oneshot::channel();
    let r = Running { harness, term: term.clone(), url, stop };
    let shown = r.shown();
    running.push(r);
    tokio::spawn(watch(agent, term, session_id, stopped, sink));
    Ok(shown)
}

/// The first link to one of `hosts` on a whole line of a login's output, so
/// a line still arriving is never taken for a shorter link.
fn link_of(bytes: &[u8], hosts: &[&str]) -> Option<String> {
    let text = crate::terminal::text::plain(bytes);
    let mut lines: Vec<&str> = text.split('\n').collect();
    lines.pop();
    lines.into_iter().find_map(|line| link_in(line, hosts))
}

/// Waits for a login to end, or to be called off, and says how it went: to
/// every client as `agent_sign_in`, and to the control plane as a count. One
/// that signed in or was called off takes its terminal with it, and what it
/// showed; a failed one stays on screen, read-only, saying why.
async fn watch(agent: &'static Agent, term: Arc<crate::terminal::Term>, session_id: String, stopped: oneshot::Receiver<()>, sink: Sink) {
    let state = tokio::select! {
        code = term.watch(|_, ended| ended.map(|e| e.code)) => {
            // Its own word on top of its exit, where it can be asked.
            if code == Some(0) && crate::accounts::signed_in(agent.harness).await != Some(false) {
                "signed_in"
            } else {
                "failed"
            }
        }
        _ = stopped => "cancelled",
        _ = tokio::time::sleep(SIGN_IN_LIFE) => "expired",
    };
    RUNNING.lock().await.retain(|r| !Arc::ptr_eq(&r.term, &term));
    if state != "failed" {
        let _ = crate::terminal::end(&term.id).await;
    }
    if state == "signed_in" {
        SIGNED_FOR.lock().unwrap_or_else(|e| e.into_inner()).push(session_id.clone());
    }
    let _ = sink.emit("agent_sign_in", json!({ "harness": agent.harness, "state": state, "sessionId": session_id }));
    if state == "signed_in" {
        report(agent, "signed_in").await;
        crate::cloud_held::release(&sink).await;
    }
}

/// Whether the user signed in here for `session_id`'s agent, asked once by
/// its first prompt, which logs the line saying so.
pub fn take_signed_in(session_id: &str) -> bool {
    let mut held = SIGNED_FOR.lock().unwrap_or_else(|e| e.into_inner());
    let before = held.len();
    held.retain(|s| s != session_id);
    held.len() != before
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

/// The first https link in `line` to one of `hosts` or under it.
fn link_in(line: &str, hosts: &[&str]) -> Option<String> {
    let start = line.find("https://")?;
    let raw = line[start..].split_whitespace().next()?.trim_end_matches(['.', ',', ';', ')', '"', '\'']);
    let url = reqwest::Url::parse(raw).ok()?;
    let host = url.host_str()?;
    (url.scheme() == "https" && hosts.iter().any(|h| host == *h || host.ends_with(&format!(".{h}")))).then(|| url.to_string())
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
            link_of(b"   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\r\n", codex).as_deref(),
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
    fn only_a_key_variable_is_taken_from_the_control_plane() {
        for good in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "XAI_API_KEY"] {
            assert!(key_name(good), "{good}");
        }
        for bad in ["PATH", "LD_PRELOAD", "HOME", "anthropic_api_key", "API_KEY_X", "BASH_ENV", "X_API_KEY=1"] {
            assert!(!key_name(bad), "{bad}");
        }
    }

    /// Claude Code prints its link as an OSC 8 hyperlink, as captured from
    /// `claude auth login --claudeai` on a pty; a line still arriving is no link.
    #[test]
    fn a_login_gives_up_its_link_once_the_line_is_whole() {
        let hosts = AGENTS[0].hosts;
        let link = "https://claude.ai/oauth/authorize?z-dCBIGzRLEwwCRFdG";
        let printed = format!(
            "Opening browser to sign in\u{2026}\r\nIf the browser didn't open, visit:\r\n\x1b]8;;{link}\x07{link}\x1b]8;;\x07\r\nPaste code here if prompted > "
        );
        assert_eq!(link_of(printed.as_bytes(), hosts).as_deref(), Some(link));
        let cut = printed.find("?z-").unwrap() + 4;
        assert_eq!(link_of(&printed.as_bytes()[..cut], hosts), None, "half a link");
        assert_eq!(link_of(b"Error: something went wrong\r\n", hosts), None);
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
