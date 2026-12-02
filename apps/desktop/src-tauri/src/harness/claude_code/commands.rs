//! The slash commands a directory has available, read out of the CLI itself.
//!
//! `system/init` carries a `slash_commands` list, but it only arrives once a
//! turn is underway — so it cannot answer "what may I type" for a composer with
//! no session behind it yet, which is the case the picker exists for. The
//! `initialize` control request answers the same question before any prompt and
//! without a model call, and carries a description and an argument hint per
//! command where `init` carries bare names.
//!
//! Reading `~/.claude/commands` and the plugin cache off disk would be the other
//! route and is deliberately not taken: the CLI merges user, project, plugin and
//! skill scopes and namespaces the results (`railway:deploy`), so a local walk
//! reproduces internals that are free to change and answers differently from the
//! CLI the moment they do.

use super::control::{ControlLine, ControlRequest};
use crate::harness::{wind_down::GentleChild, ProbeCache};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::LazyLock,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    time::timeout,
};
use ts_rs::TS;

/// One command the user may type. `name` carries no leading slash — the picker
/// adds it — and may be namespaced by its plugin (`railway:deploy`).
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct SlashCommand {
    pub name: String,
    #[serde(default)]
    pub description: String,
    /// What the command does with the rest of the line — `<model>`, `[name]`.
    /// Empty for most; the CLI sends `""` rather than omitting it.
    #[serde(default)]
    pub argument_hint: String,
    /// Other names that reach the same command. Absent on most.
    #[serde(default)]
    pub aliases: Vec<String>,
}

/// The first sentence of a skill's description.
///
/// Skill descriptions are written for the *model* — several hundred words of
/// trigger phrases — where the picker draws one line. Cut at the first full stop
/// rather than at a character count, so the row ends on a sentence.
///
/// Lives beside [`SlashCommand`] rather than in the harness that needed it
/// first: Codex reads its descriptions off `skills/list` and fx off the
/// `SKILL.md` on disk, and two copies of this would be two answers to "how long
/// is a row" in one menu.
pub fn first_sentence(description: &str) -> String {
    match description.find(". ") {
        Some(at) => description[..=at].to_string(),
        None => description.to_string(),
    }
}

/// The `initialize` reply, which carries far more than this — agents, models,
/// output styles, the account. Only `commands` is read here; `models` is read
/// by [`super::models`] off the same request, and a field modeled but unused is
/// one more shape to keep in step with the CLI.
#[derive(Debug, Deserialize)]
struct InitializeResponse {
    #[serde(default)]
    commands: Vec<SlashCommand>,
}

/// Commands the picker doesn't offer, because this app already owns what they
/// do.
///
/// `model` and `fast` are the composer's own controls. The CLI's copies work,
/// but they change the running child without telling the app, so the picker and
/// the session's real state would drift apart with nothing to reconcile them.
///
/// `clear` and `rename` reach past the CLI into state this app keeps itself —
/// session identity and the title on the index — and neither change comes back
/// on the wire, so the app would carry on describing a session that no longer
/// matches the one running.
///
/// Matched on the exact name, so a plugin's own `foo:model` is untouched.
/// Hidden rather than refused: typing one by hand still reaches the CLI. This is
/// the picker declining to suggest a footgun, not a sandbox.
const HIDDEN: [&str; 4] = ["clear", "fast", "model", "rename"];

fn supported(commands: Vec<SlashCommand>) -> Vec<SlashCommand> {
    commands
        .into_iter()
        .filter(|command| !HIDDEN.contains(&command.name.as_str()))
        .collect()
}

/// Probes are ~1.5s each, so the answer is kept for the life of the process.
///
/// Never invalidated: a plugin installed while the app is open needs a restart
/// to show up, which is the same bargain `binpath` makes and cheaper than
/// re-probing on every keystroke.
static CACHE: LazyLock<ProbeCache<Vec<SlashCommand>>> =
    LazyLock::new(|| ProbeCache::new(Duration::MAX));

/// A probe that hangs must not hold the picker open forever. Generous against
/// the ~1.5s measured: a cold CLI on a large repo is slower, and the cost of
/// waiting too long is one late menu where the cost of giving up too early is a
/// permanently empty one.
const PROBE_TIMEOUT: Duration = Duration::from_secs(15);

/// The slash commands available in `cwd`, cached after the first read.
pub async fn list_commands(cwd: &str) -> Result<Vec<SlashCommand>> {
    CACHE
        .get_or_probe(cwd, || async {
            let response: InitializeResponse = serde_json::from_value(initialize(cwd).await?)
                .context("the CLI's initialize reply had an unfamiliar shape")?;
            // Filtered before the cache, so the hidden set is applied once
            // rather than at every read.
            Ok(supported(response.commands))
        })
        .await
}

/// The `initialize` reply's payload, from a throwaway child started in `cwd`.
///
/// Refused with [`LoginDueRefresh`] while the login is about to expire, so a
/// probe is never the process that refreshes it (#161).
pub(super) async fn initialize(cwd: &str) -> Result<Value> {
    if login_due_refresh().await {
        bail!(LoginDueRefresh);
    }
    timeout(PROBE_TIMEOUT, probe(cwd))
        .await
        .context("timed out asking the CLI to initialize")?
}

/// Why a probe did not start: Claude Code's login is due a refresh, and a
/// probe must not be the one to do it. Nothing failed, so a later read asks
/// again.
#[derive(Debug)]
pub(super) struct LoginDueRefresh;

impl std::fmt::Display for LoginDueRefresh {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Claude Code's login is due a refresh, so no probe until a session has refreshed it")
    }
}

impl std::error::Error for LoginDueRefresh {}

/// How near `expiresAt` a probe stops starting. The CLI refreshes a few
/// minutes ahead of expiry, and a probe lives seconds.
const REFRESH_MARGIN: Duration = Duration::from_secs(10 * 60);

/// Each gives the CLI a login of its own, ahead of the stored claude.ai one in
/// its documented precedence: another provider, a bearer token, an API key, a
/// `setup-token` token. With one set, the stored login is never used or
/// refreshed, and a stale file left from an old sign-in would hold probes back
/// for good.
const OTHER_LOGINS: [&str; 10] = [
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CODE_USE_ANTHROPIC_AWS",
    "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
    "CLAUDE_CODE_USE_MANTLE",
    "CLAUDE_CODE_USE_GATEWAY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_API_KEY",
    "CLAUDE_CODE_OAUTH_TOKEN",
];

/// Whether the CLI would refresh its stored login if started now.
///
/// A probe started then begins a refresh it may not live to save: even wound
/// down gently, the CLI's own exit is not known to wait for one. A session runs
/// long enough to finish it, so probes wait for a session to do it.
///
/// Never where the CLI logs in another way ([`OTHER_LOGINS`], or an
/// `apiKeyHelper`), nor where no file exists: a Mac keeps the login in its
/// Keychain.
async fn login_due_refresh() -> bool {
    if other_login_in_env(|key| std::env::var_os(key)) {
        return false;
    }
    let Some(dir) = config_dir() else { return false };
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    login_due_in(&dir, now).await
}

/// Whether the environment the child inherits names another login.
fn other_login_in_env(var: impl Fn(&str) -> Option<std::ffi::OsString>) -> bool {
    OTHER_LOGINS.iter().any(|key| var(key).is_some_and(|value| !value.is_empty()))
}

/// Whether the CLI's own `settings.json` names another login: `apiKeyHelper`,
/// or one of [`OTHER_LOGINS`] in the `env` block it applies to itself. Read for
/// key names alone, so a key's value is never held.
fn other_login_in_settings(settings: &str) -> bool {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Settings {
        api_key_helper: Option<serde::de::IgnoredAny>,
        #[serde(default)]
        env: std::collections::HashMap<String, serde::de::IgnoredAny>,
    }
    serde_json::from_str::<Settings>(settings).is_ok_and(|settings| {
        settings.api_key_helper.is_some() || OTHER_LOGINS.iter().any(|key| settings.env.contains_key(*key))
    })
}

/// The CLI's own config directory: `$CLAUDE_CONFIG_DIR`, else `~/.claude`.
fn config_dir() -> Option<PathBuf> {
    std::env::var_os("CLAUDE_CONFIG_DIR")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::home_dir().map(|home| home.join(".claude")))
}

async fn login_due_in(dir: &Path, now: Duration) -> bool {
    let settings = tokio::fs::read_to_string(dir.join("settings.json")).await.unwrap_or_default();
    if other_login_in_settings(&settings) {
        return false;
    }
    let Ok(text) = tokio::fs::read_to_string(dir.join(".credentials.json")).await else {
        return false;
    };
    expires_at(&text).is_some_and(|at| due(at, now))
}

/// The stored login's `expiresAt`, in unix milliseconds. Deserialized into
/// that one field, so the tokens beside it are skipped and never held.
fn expires_at(credentials: &str) -> Option<u64> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Stored {
        claude_ai_oauth: Option<Login>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Login {
        expires_at: Option<u64>,
    }
    serde_json::from_str::<Stored>(credentials).ok()?.claude_ai_oauth?.expires_at
}

/// `0` is the CLI's own mark for a login it has blanked: nothing is left to
/// refresh, so a probe there runs as before.
fn due(expires_at_ms: u64, now: Duration) -> bool {
    expires_at_ms > 0 && u128::from(expires_at_ms) <= (now + REFRESH_MARGIN).as_millis()
}

/// Spawns a throwaway child purely to ask it what it can do, then lets it go.
///
/// The child is spawned exactly like a session's minus everything that decides
/// how a turn runs — no model, no permission mode, no session id — because none
/// of it changes the answer and every flag is one more way the probe can fail
/// where a session would not.
///
/// **Never killed on the way out** (#161). The reply lands ~0.3s in, while the
/// CLI may still be refreshing its login, and a kill then leaves a spent
/// refresh token on disk that logs the whole machine out. However this
/// returns — reply, error, timeout, a caller gone — [`GentleChild`] closes its
/// stdin and lets it exit by itself, in the background.
async fn probe(cwd: &str) -> Result<Value> {
    let bin = crate::binpath::claude().await;
    let child = crate::binpath::command(&bin)
        .args([
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
        ])
        .current_dir(cwd)
        // As every other spawn of it: an npm-installed `claude` is a node
        // script, and launchd's `PATH` holds no `node` to run it on.
        .env("PATH", crate::harness::agent_path(&bin))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .context("couldn't start claude to initialize")?;
    // Pipes borrowed, not taken: the guard drops stdin with the child, and
    // that close is the CLI's cue to exit.
    let mut child = GentleChild::new(child);

    let request = ControlLine::new(ControlRequest::Initialize);
    let stdin = child.stdin.as_mut().context("failed to take stdin")?;
    stdin
        .write_all(format!("{}\n", serde_json::to_string(&request)?).as_bytes())
        .await?;
    stdin.flush().await?;

    let stdout = child.stdout.as_mut().context("failed to take stdout")?;
    let mut lines = BufReader::new(stdout).lines();
    while let Some(line) = lines.next_line().await? {
        if let Some(response) = matching_response(&line, &request.request_id) {
            return Ok(response);
        }
    }

    // Stdout closed with no reply. The child is holding a stdin we never
    // closed, so this is the CLI declining rather than finishing.
    bail!("the CLI closed without answering the initialize request")
}

/// Picks our own reply out of the stream, returning its inner payload.
///
/// Parsed loosely rather than through [`parser::ClaudeCodeEvent`]: the probe
/// reads one reply and everything else on this stream is noise it must skip, so
/// a line it cannot classify is not a failure the way it would be in a session's
/// read loop.
///
/// [`parser::ClaudeCodeEvent`]: super::parser::ClaudeCodeEvent
fn matching_response(line: &str, request_id: &str) -> Option<Value> {
    let value: Value = serde_json::from_str(line).ok()?;

    if value.get("type")? != "control_response" {
        return None;
    }

    let response = value.get("response")?;
    if response.get("request_id")? != request_id {
        return None;
    }

    // An error subtype carries no `response` object, so this returns `None` and
    // the loop reads on until the stream ends — which reports the failure as the
    // timeout or the closed-stream bail rather than as a wrong answer.
    if response.get("subtype")? != "success" {
        return None;
    }

    response.get("response").cloned()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The reply double-wraps, like a permission decision does in the other
    /// direction: the outer `response` is the control-protocol envelope, the
    /// inner one the payload. Reading the wrong level yields no commands.
    #[test]
    fn reads_commands_out_of_the_doubly_wrapped_reply() {
        let line = r#"{"type":"control_response","response":{"subtype":"success","request_id":"req_1","response":{"commands":[{"name":"compact","description":"Free up context","argumentHint":"<instructions>"},{"name":"clear","description":"Start over","argumentHint":"[name]","aliases":["reset","new"]}],"agents":[]}}}"#;

        let payload = matching_response(line, "req_1").expect("our own reply");
        let response: InitializeResponse = serde_json::from_value(payload).unwrap();

        assert_eq!(response.commands.len(), 2);
        assert_eq!(response.commands[0].name, "compact");
        assert_eq!(response.commands[0].argument_hint, "<instructions>");
        assert!(response.commands[0].aliases.is_empty());
        assert_eq!(response.commands[1].aliases, vec!["reset", "new"]);
    }

    /// Every other line on the stream has to be skipped rather than failing the
    /// read — a hook event or a stray init would otherwise end the probe.
    #[test]
    fn skips_everything_that_is_not_our_reply() {
        for line in [
            r#"{"type":"system","subtype":"init","session_id":"s"}"#,
            r#"{"type":"control_response","response":{"subtype":"success","request_id":"someone_else","response":{"commands":[]}}}"#,
            r#"{"type":"control_response","response":{"subtype":"error","request_id":"req_1","error":"nope"}}"#,
            "not json at all",
            "",
        ] {
            assert!(matching_response(line, "req_1").is_none(), "{line}");
        }
    }

    /// The hidden set is exact-match, so a plugin that happens to name a
    /// command `model` keeps it — the conflict is with the CLI's own, not with
    /// the word.
    #[test]
    fn hides_only_the_commands_the_app_supersedes() {
        let commands = supported(vec![
            SlashCommand {
                name: "model".into(),
                description: "Set the AI model".into(),
                argument_hint: String::new(),
                aliases: vec![],
            },
            SlashCommand {
                name: "vendor:model".into(),
                description: "A plugin's own".into(),
                argument_hint: String::new(),
                aliases: vec![],
            },
            SlashCommand {
                name: "compact".into(),
                description: "Free up context".into(),
                argument_hint: String::new(),
                aliases: vec![],
            },
        ]);

        let names: Vec<&str> = commands.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, vec!["vendor:model", "compact"]);
    }

    /// A command with no arguments and no aliases is the common case, and the
    /// CLI omits `aliases` entirely for it.
    #[test]
    fn defaults_cover_the_fields_the_cli_omits() {
        let command: SlashCommand =
            serde_json::from_str(r#"{"name":"usage","description":"Show usage"}"#).unwrap();

        assert_eq!(command.argument_hint, "");
        assert!(command.aliases.is_empty());
    }

    /// The file's shape, tokens made up. Only `expiresAt` comes out of it.
    const STORED: &str = r#"{"claudeAiOauth":{"accessToken":"sk-ant-oat01-made-up","refreshToken":"sk-ant-ort01-made-up","expiresAt":1764000000000,"scopes":["user:inference"],"subscriptionType":"max"}}"#;

    #[test]
    fn reads_expires_at_alone() {
        assert_eq!(expires_at(STORED), Some(1_764_000_000_000));
        // An API key's file, an older shape, or not JSON: nothing to go on.
        assert_eq!(expires_at(r#"{"other":{}}"#), None);
        assert_eq!(expires_at(r#"{"claudeAiOauth":{"accessToken":"x"}}"#), None);
        assert_eq!(expires_at("not json"), None);
    }

    /// Due from ten minutes before expiry, and long past it; never for the
    /// `0` the CLI writes when it blanks a dead login.
    #[test]
    fn a_login_is_due_from_ten_minutes_before_it_expires() {
        let expiry = 1_764_000_000_000u64;
        let at = |ms: u64| Duration::from_millis(ms);

        assert!(!due(expiry, at(expiry - 11 * 60_000)));
        assert!(due(expiry, at(expiry - 9 * 60_000)));
        assert!(due(expiry, at(expiry + 8 * 3_600_000)));
        assert!(!due(0, at(expiry)));
    }

    /// Read from the directory given, never the reader's own `~/.claude`. A
    /// directory with no file is never due: a Keychain login or an API key.
    #[tokio::test]
    async fn the_check_reads_the_config_dir_it_is_given() {
        let dir = std::env::temp_dir().join(format!("wain-login-due-{}", std::process::id()));
        tokio::fs::create_dir_all(&dir).await.unwrap();
        let expiry = Duration::from_millis(1_764_000_000_000);

        assert!(!login_due_in(&dir, expiry).await, "no file");

        tokio::fs::write(dir.join(".credentials.json"), STORED).await.unwrap();
        assert!(login_due_in(&dir, expiry).await, "expiring");
        assert!(!login_due_in(&dir, expiry - Duration::from_secs(3_600)).await, "an hour left");

        // A stale file beside a key the CLI's own settings hand it is never
        // refreshed, so it must not hold probes back.
        tokio::fs::write(dir.join("settings.json"), r#"{"env":{"ANTHROPIC_API_KEY":"sk-made-up"}}"#)
            .await
            .unwrap();
        assert!(!login_due_in(&dir, expiry).await, "a key in settings");

        tokio::fs::remove_dir_all(&dir).await.unwrap();
    }

    /// Any login the CLI puts ahead of the stored one, in either place it
    /// reads one from, lifts the hold. An empty variable is no login.
    #[test]
    fn another_login_lifts_the_hold() {
        let env = |set: &'static str| {
            move |key: &str| (key == set).then(|| std::ffi::OsString::from("1"))
        };
        for key in OTHER_LOGINS {
            assert!(other_login_in_env(env(key)), "{key}");
        }
        assert!(!other_login_in_env(|_| None));
        assert!(!other_login_in_env(|key| (key == "ANTHROPIC_API_KEY").then(Default::default)));
        assert!(!other_login_in_env(env("CLAUDE_CODE_USE_POWERSHELL_TOOL")));

        assert!(other_login_in_settings(r#"{"apiKeyHelper":"~/bin/key.sh"}"#));
        assert!(other_login_in_settings(r#"{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}"#));
        assert!(!other_login_in_settings(r#"{"env":{"DISABLE_TELEMETRY":"1"},"model":"opus"}"#));
        assert!(!other_login_in_settings(r#"{"apiKeyHelper":null}"#));
        assert!(!other_login_in_settings(""));
    }
}

/// Hits the real CLI, so it's `#[ignore]`d: `cargo test -- --ignored
/// asks_the_real_cli` when changing the spawn or the reply shape above.
#[cfg(test)]
mod cli_tests {
    use super::*;

    /// The whole point of the probe is that it answers *before* a prompt, so
    /// this asserts a populated list without ever running a turn. `compact` is
    /// the check that built-ins are in there alongside the user's own skills —
    /// it is also the one command this app already knows the CLI honours over
    /// stdin.
    #[tokio::test]
    #[ignore]
    async fn asks_the_real_cli_for_its_commands() {
        let commands = list_commands(env!("CARGO_MANIFEST_DIR")).await.unwrap();

        assert!(commands.len() > 10, "got {} commands", commands.len());
        assert!(commands.iter().any(|c| c.name == "compact"));
        assert!(
            commands.iter().all(|c| !c.name.starts_with('/')),
            "names carry no leading slash; the picker adds it"
        );
    }
}
