use crate::{
    events::ApprovalPolicy,
    harness::claude_code::commands::SlashCommand,
    models::{Effort, Model, ModelId},
    session::{manager, Harness, QueuedMessage, SendOutcome},
    sink::Sink,
    store::{SessionIndexItem, SessionSnapshot, SessionStatus},
};
use std::collections::HashMap;
#[cfg(feature = "desktop")]
use tauri::{Emitter, Manager, WindowEvent};

/// `anyhow::bail!` for a function returning [`Fail`]: `bail!` returns the bare
/// `anyhow::Error`, which does not coerce, where `?` would have converted it.
macro_rules! fail {
    ($($t:tt)*) => {
        return Err(anyhow::anyhow!($($t)*).into())
    };
}

// The server's static engine under the app's name, so the transcription
// module spells one crate whichever build it is in. See Cargo.toml.
#[cfg(all(feature = "serve", not(feature = "desktop")))]
extern crate transcribe_serve as transcribe_cpp;

pub mod accounts;
pub mod agent_updates;
pub mod cloud_agents;
pub mod analytics;
pub mod apps;
pub mod attachments;
pub mod auto_continue;
pub mod binpath;
#[cfg(feature = "cef")]
#[path = "cef/cef.rs"]
pub mod cef;
// Compiled without the feature too: it needs nothing of CEF's, and that is
// what keeps its types in `events.ts` and its tests in a bare `cargo test`.
#[cfg(feature = "desktop")]
pub mod chromium;
#[cfg(all(feature = "desktop", target_os = "macos"))]
mod trackpad;
#[cfg(all(feature = "desktop", any(target_os = "linux", windows)))]
mod island;
#[cfg(feature = "desktop")]
mod cli;
#[cfg(feature = "desktop")]
mod deep_link;
// `wain browser` on a server: a headless Chromium under the same verbs the
// Mac's CEF answers. In the desktop build too, since that binary is also the
// Mac's background server. See HEADLESS-PLAN.md.
#[cfg(any(feature = "serve", feature = "desktop"))]
#[path = "headless/headless.rs"]
pub mod headless;
// The built-in terminal (#270): shells on the session's machine, held by
// whichever server runs the session, never by a window.
#[cfg(any(feature = "serve", feature = "desktop"))]
#[path = "terminal/terminal.rs"]
pub mod terminal;
// Without a browser too, for the same reason: its tests need no Chromium.
#[cfg_attr(not(any(feature = "cef", feature = "serve")), allow(dead_code))]
pub mod recording;
// The ffmpeg a Linux server downloads for itself when it has none (#169).
#[cfg(all(target_os = "linux", any(feature = "serve", feature = "desktop")))]
#[cfg_attr(not(any(feature = "cef", feature = "serve")), allow(dead_code))]
pub mod ffmpeg;
mod local_servers;
mod session_processes;
mod cloud_retirement;
pub mod platform;
pub mod docs;
pub mod download;
#[path = "events/events.rs"]
pub mod events;
pub mod files;
pub mod git;
pub mod cleanup;
pub mod github;
pub mod gh_signin;
pub mod tool_install;
pub mod idle;
#[path = "harness/harness.rs"]
pub mod harness;
#[cfg(target_os = "linux")]
pub mod ibus;
#[path = "issues/issues.rs"]
pub mod issues;
#[path = "models/models.rs"]
pub mod models;
#[cfg(feature = "desktop")]
pub mod notifications;
pub mod notify;
pub mod orchestration;
pub mod bots;
pub mod drafts;
pub mod projects;
pub mod push;
pub mod reads;
pub mod remote_reports;
pub mod remote_asks;
pub mod secrets;
pub mod browser_ask;
pub mod cloud_held;
pub mod held_flags;
pub mod library;
pub mod routines;
pub mod restart;
#[cfg(feature = "desktop")]
pub mod quit;
#[cfg(feature = "desktop")]
pub mod launchd;
// The desktop binary is the Mac's server too, run with `--serve`.
#[cfg(any(feature = "serve", feature = "desktop"))]
pub mod serve;
#[cfg(all(any(feature = "serve", feature = "desktop"), target_os = "linux", target_env = "gnu"))]
pub mod heap;
#[cfg(any(feature = "serve", feature = "desktop"))]
pub mod remote_access;
#[cfg(any(feature = "serve", feature = "desktop"))]
pub mod relay;
#[cfg(any(feature = "serve", feature = "desktop"))]
pub mod tailscale;
#[cfg(any(feature = "serve", feature = "desktop"))]
pub mod stalls;
#[cfg(any(feature = "serve", feature = "desktop"))]
#[path = "mcp/mcp.rs"]
pub mod mcp;
#[cfg(any(feature = "serve", feature = "desktop"))]
pub mod org_link;
#[cfg(any(feature = "serve", feature = "desktop"))]
pub mod wain_account;
// Every server reaches other machines on its own (#760).
#[cfg(any(feature = "serve", feature = "desktop"))]
pub mod machines;
#[cfg(any(feature = "serve", feature = "desktop"))]
pub mod cloud_machine;
#[cfg(any(feature = "serve", feature = "desktop"))]
mod cloud_pause;
#[cfg(any(feature = "serve", feature = "desktop"))]
pub mod archive;
#[cfg(any(feature = "serve", feature = "desktop"))]
pub mod cloud_github;
#[cfg(any(feature = "serve", feature = "desktop"))]
pub mod cloud_settings;
#[cfg(any(feature = "serve", feature = "desktop"))]
pub mod wain_cloud;
#[cfg(feature = "desktop")]
pub mod boat;
#[cfg(any(feature = "serve", feature = "desktop"))]
pub mod cloud;
#[cfg(any(feature = "serve", feature = "desktop"))]
pub mod cloud_tasks;
#[cfg(any(feature = "serve", feature = "desktop"))]
pub mod cloud_alerts;
#[cfg(feature = "desktop")]
pub mod file_picker;
#[cfg(feature = "desktop")]
pub mod network;
#[cfg(feature = "desktop")]
pub mod presence;
#[cfg(feature = "desktop")]
pub mod servers;
pub mod session;
pub mod share;
mod netwatch;
#[cfg(any(feature = "serve", feature = "desktop"))]
pub mod ssh;
pub mod settings;
pub mod sink;
#[cfg(feature = "desktop")]
pub mod star;
pub mod store;
pub mod task_pr;
pub mod thin;
pub mod cheap_model;
pub mod title;
#[cfg(any(feature = "serve", feature = "desktop"))]
#[path = "transcription/transcription.rs"]
pub mod transcription;
#[cfg(feature = "desktop")]
pub mod updater;
pub mod usage;

/// Whether this is a `tauri dev` build. Always false off the desktop: the dev
/// split exists so a dev app can run beside the release one, and a server
/// gets the same through `WAIN_HOME`.
pub fn is_dev() -> bool {
    #[cfg(feature = "desktop")]
    let dev = tauri::is_dev();
    #[cfg(not(feature = "desktop"))]
    let dev = false;
    dev
}

/// Each runtime thread's stack in a debug build, against tokio's 2 MiB. At
/// opt-level 0 an async fn's poll frame holds a slot for every `match` arm's
/// future at once, so the socket's dispatchers took about 1.85 MB to create a
/// session and an arm64 build went over (#315). Optimized frames overlap.
const DEBUG_THREAD_STACK: usize = 8 << 20;

/// The runtime `wain-serve` and the app's binary both run on.
pub fn runtime() -> tokio::runtime::Runtime {
    let mut builder = tokio::runtime::Builder::new_multi_thread();
    builder.enable_all();
    if cfg!(debug_assertions) {
        builder.thread_stack_size(DEBUG_THREAD_STACK);
    }
    builder.build().expect("could not start the async runtime")
}

pub(crate) static SERVER: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Whether this process is a server — `wain-serve`, or the app's binary run
/// as the Mac's background server — rather than the app with a window. One
/// binary is both on a Mac, so this is a reading at runtime, not a feature.
pub fn is_server() -> bool {
    SERVER.load(std::sync::atomic::Ordering::Relaxed)
}

/// Spawns onto the async runtime from anywhere, including a thread that is
/// not one of its workers — CEF's main thread calls `analytics::track`.
/// Tauri's runtime is global for that reason.
///
/// The server's is not, and one caller there is off it: the panic hook reports
/// through here from whichever thread panicked. `tokio::spawn` panics with no
/// runtime entered, and a panic inside the hook aborts the process — every
/// running agent with it — so such a task is dropped instead.
pub fn spawn<F>(task: F)
where
    F: std::future::Future + Send + 'static,
    F::Output: Send + 'static,
{
    #[cfg(feature = "desktop")]
    tauri::async_runtime::spawn(task);
    #[cfg(not(feature = "desktop"))]
    if let Ok(runtime) = tokio::runtime::Handle::try_current() {
        runtime.spawn(task);
    }
}

/// A command's failure as the frontend sees it: the outermost message, as a
/// string. `anyhow::Error` cannot cross the bridge itself, and the alternative
/// was a wrapper per command mapping it to `String`. Converts both ways, so a
/// function returning this still reads as `anyhow` to every caller in the crate.
pub struct Fail(anyhow::Error);

impl From<anyhow::Error> for Fail {
    fn from(e: anyhow::Error) -> Self {
        Self(e)
    }
}

impl From<Fail> for anyhow::Error {
    fn from(f: Fail) -> Self {
        f.0
    }
}

impl std::fmt::Debug for Fail {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(f)
    }
}

impl serde::Serialize for Fail {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.0.to_string())
    }
}

/// Makes aws-lc-rs the process's rustls provider, so every connection built
/// on the default (reqwest, the updater, `wss://`) offers X25519MLKEM768
/// first and falls back to X25519. Called first thing in `main`: opentunnel
/// installs ring when it starts, and the first install wins.
pub fn install_tls() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
}

/// The app's one HTTP client, shared because a `Client` owns the connection
/// pool. No timeout here: each caller sets its own on the request. Every
/// request goes through it, never `reqwest::Client::new()` or `reqwest::get`:
/// `reqwest` is built with `rustls-no-provider` and panics building a client
/// before a provider is installed.
pub fn http() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();

    CLIENT.get_or_init(|| {
        install_tls();
        reqwest::Client::builder()
            .user_agent(concat!("Wain/", env!("CARGO_PKG_VERSION")))
            .build()
            .expect("reqwest client")
    })
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn send_msg(
    session_id: &str,
    prompt: &str,
    attachment_paths: Vec<String>,
    // Deserialized straight into the enum rather than matched off a string: the
    // wire spelling is `Harness`'s own `snake_case`, so a third arm here was a
    // third list to keep in step and its failure was one word — "invalid
    // harness" — for a name the enum could have named.
    harness: Harness,
    model: ModelId,
    effort: Option<Effort>,
    permission_mode: ApprovalPolicy,
    fast: bool,
    cwd: &str,
    branch: Option<&str>,
    use_worktree: bool,
    worktree_name: Option<&str>,
    // A draft `wain draft new --base` saved, opened and sent from the
    // composer. `None` for everything else the composer sends.
    base_ref: Option<&str>,
    is_new_session: bool,
    // Issues a task is started *for*, from the issues page: named here so the
    // task is filed under them, where a `#` tag in the text only mentions.
    issue_ids: Option<Vec<String>>,
    // Where the reader typed it, handed to the agent beside the prompt. Absent
    // from a client older than the tag, and from a button's prompt.
    device: Option<session::Device>,
    // The client's clock with its offset, told to a bot alone.
    sent_at: Option<String>,
    codex_auto_review: Option<bool>,
    message_id: Option<uuid::Uuid>,
    sink: Sink,
) -> Result<SendOutcome, Fail> {
    // The tolerant `Deserialize` reads a name this build doesn't know as
    // `Other`, which is right off the index and wrong here: this is the
    // composer naming a harness to *start*, so an unknown one is a caller
    // error rather than a session some other build wrote.
    if !harness.names_a_cli() {
        fail!("invalid harness");
    }

    // Reported here rather than inside `SessionManager::send_msg`, which is the
    // chokepoint for *prompts* and not for people: the orchestration socket
    // reaches that function directly, both to relay a `wain session send` and
    // to start a session `wain session new` asked for, and an agent finishing
    // at 3am would mark the day active with nobody in the room. Only a client
    // somebody is typing into reaches this command — the app, the island, a
    // phone — so getting here means somebody pressed send. Not for another
    // Mac's app sending here: that reader was active on their own install, not
    // this one.
    if !analytics::client_counts() {
        analytics::track_active_day();
    }

    // A draft keeps its base as written, a session id among the spellings, so
    // it is resolved here the way `wain draft start` resolves it. The worktree
    // branch picker sends its branch here too, so the two follow one set of
    // rules.
    let base = match base_ref {
        Some(base) if is_new_session => Some(orchestration::resolve_base(base, cwd).await?),
        _ => None,
    };

    // A bot's chat runs in its folder, its tasks elsewhere: only the chat is
    // told the time, a bot being the one that keeps track of the reader's day.
    let origin = match device {
        Some(device) => {
            let dir = match is_new_session {
                true => None,
                false => store::get_session_index_item(session_id).await.ok().flatten().map(|i| i.cwd),
            };
            let in_chat = bots::bot_at(dir.as_deref().unwrap_or(cwd)).await.is_some();
            let sent_at = sent_at.as_deref().filter(|_| in_chat);
            Some(session::Origin::new(device, sent_at, chrono::Local::now().date_naive()))
        }
        None => None,
    };

    // Keep the nested dispatch future off the debug runtime's stack.
    let send = Box::pin(manager().send_msg(
            session_id,
            prompt,
            &attachment_paths,
            // Empty from the composer, which tags its issues in the prompt
            // text. The issues page names the one it starts a task for, as
            // `--issue` on the CLI does, since a start is not a mention.
            issue_ids.as_deref().unwrap_or_default(),
            harness,
            model,
            effort,
            permission_mode,
            fast,
            cwd,
            branch,
            use_worktree,
            worktree_name,
            base.as_ref(),
            is_new_session,
            // The composer never has a parent, and its prompts are the user's
            // own; only the orchestration socket sets either — or hides one.
            None,
            false,
            None,
            None,
            origin,
            None,
            // A client without the reviewer field can only request its own
            // base permission mode. In particular, its Auto means human review.
            Some(codex_auto_review.unwrap_or(false)),
            &sink,
        ));
    let send = cloud_pause::from_client(send);
    let outcome = match message_id {
        Some(id) if !is_new_session => cloud_pause::deliver(session_id, id, send).await?,
        _ => send.await?,
    };
    if !analytics::client_counts() {
        analytics::message_sent(session_id.to_string());
    }
    // The new entry rides back to the caller alone, so every other client — the
    // app beside an Island or a phone that started it — hears of it as `wain new`'s
    // sessions are heard of. The caller's own copy replaces itself.
    if let Some(snap) = &outcome.snapshot {
        sink.emit(orchestration::SESSION_CREATED, &snap.index_item).ok();
    }
    Ok(outcome)
}

/// Starts a session on a pull request's own branch, from the pull requests
/// page, in a tree Wain checks out on the head so the agent's push updates that
/// PR. With `bot`, it is that bot's task instead: hidden under its chat, on
/// the chat's own agent and picks, reporting back like a task the bot started,
/// and the bot is told the reader started it.
///
/// Its own command rather than a field on `send_msg`, so a server older than
/// the page answers `unknown command` before anything is made, instead of
/// ignoring the head and forking from the default branch.
#[cfg_attr(feature = "desktop", tauri::command)]
#[allow(clippy::too_many_arguments)]
async fn start_pr_session(
    session_id: String,
    prompt: String,
    harness: Harness,
    model: ModelId,
    effort: Option<Effort>,
    permission_mode: ApprovalPolicy,
    fast: bool,
    cwd: String,
    pr_head: git::PrHead,
    pr_number: u64,
    bot: Option<String>,
    sink: Sink,
) -> Result<store::SessionIndexItem, Fail> {
    if !harness.names_a_cli() {
        fail!("invalid harness");
    }
    if !analytics::client_counts() {
        analytics::track_active_day();
    }

    let (parent, harness, model, effort, permission_mode, fast) = match bot.as_deref() {
        Some(key) => {
            let bot = bots::find_bot(key).await?;
            let Some(chat) = bots::chat_of(&bot).await else {
                fail!("{} has no chat yet. Write to it once, then send it the pull request.", bot.name);
            };
            // A task inherits its bot's agent and picks, as one the bot starts
            // with `wain session new` does.
            (Some(chat.session_id), chat.harness, chat.model, chat.effort, chat.permission_mode, chat.fast)
        }
        None => (None, harness, model, effort, permission_mode, fast),
    };

    // Ours where a task of this checkout already recorded the branch: its
    // unpushed commits are work to carry on from, not a stale copy.
    let mut pr_head = pr_head;
    pr_head.ours = store::read_index()
        .await
        .unwrap_or_default()
        .iter()
        .any(|i| i.project_path == cwd && i.branch.as_deref() == Some(pr_head.branch.as_str()));
    let held = git::branch_checked_out(&cwd, &pr_head.branch).await;
    let remote = git::remote_for(&cwd, &pr_head.repo).await.unwrap_or_else(|| "origin".into());
    let prompt = with_push_line(&prompt, &pr_head.branch, &remote, held);

    let outcome = manager()
        .send_msg(
            &session_id,
            &prompt,
            &[],
            &[],
            harness,
            model,
            effort,
            permission_mode,
            fast,
            &cwd,
            None,
            true,
            None,
            Some(&git::Base::Pr(pr_head)),
            true,
            parent.as_deref(),
            parent.is_some(),
            None,
            None,
            None,
            None,
            None,
            &sink,
        )
        .await?;
    let Some(item) = outcome.snapshot.map(|s| s.index_item) else {
        fail!("the session started but returned no index entry");
    };
    sink.emit(orchestration::SESSION_CREATED, &item).ok();
    if parent.is_some() {
        // Named by number alone: the note is a list the bot trusts, and the
        // title, read off the prompt's first line, carries the PR's own, which
        // is the PR author's words. So would the branch.
        let named = store::SessionIndexItem { title: format!("PR #{pr_number}"), ..item.clone() };
        bots::note_since(&named, format!("the user started it on PR #{pr_number} from the pull requests page"), None, &sink)
            .await;
    }
    Ok(item)
}

/// The page's prompt with how this task pushes put after its first paragraph,
/// the PR's header. Said here, not by the page: only the server knows whether
/// another tree holds the branch, which leaves this one detached
/// ([`git::PrTree::Detached`]) and pushing by `HEAD:<branch>`.
fn with_push_line(prompt: &str, branch: &str, remote: &str, held: bool) -> String {
    let line = if held {
        format!(
            "Another task has {branch} checked out, so this tree is detached at its tip. Commit here and push with \
             `git push {remote} HEAD:{branch}` to update the pull request; do not open another. If the push is refused, \
             fetch and rebase onto {remote}/{branch} first."
        )
    } else {
        format!("This tree is on {branch}, the pull request's own branch. Push to it to update the pull request; do not open another.")
    };
    match prompt.split_once("\n\n") {
        Some((header, rest)) => format!("{header}\n\n{line}\n\n{rest}"),
        None => format!("{prompt}\n\n{line}"),
    }
}

/// Which agents can actually be run on this machine, and what to say about
/// one that can't.
///
/// Read when the composer mounts, so an agent with no CLI behind it is marked
/// before anybody writes a prompt for it. The resolution is cached in
/// `binpath`, so this is a filesystem check on the first call and free after —
/// but the first call can spawn a login shell, hence `async` and hence a
/// command rather than something the picker computes per render.
///
/// The cure travels with the answer. A row saying "not installed" and nothing
/// else is the errno reworded; naming the command and the page is the whole
/// point of asking.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn agent_availability() -> Vec<AgentAvailability> {
    let mut out = Vec::new();
    for harness in harness::Harness::ALL {
        let (reason, curable) = unavailable_reason(harness).await;

        out.push(AgentAvailability {
            harness,
            available: binpath::agent_available(harness).await,
            label: harness.label().to_string(),
            reason,
            // None where there is no command, as for fx on Windows: the notice
            // then offers the docs alone rather than copying nothing.
            install_command: (curable && !harness.install_command().is_empty())
                .then(|| harness.install_command().to_string()),
            docs_url: curable.then(|| harness.docs_url().to_string()),
            login_command: harness.login_command().to_string(),
            login_hint: harness.login_hint().map(str::to_string),
        });
    }
    out
}

/// What to say about an agent that cannot run, and whether the install command
/// is what fixes it.
///
/// Two answers, each with its own cure. A CLI that is not on the machine — or
/// a Codex too old to speak `app-server`, which resolves the same way — is
/// fixed by the installer, so the buttons ride along. One that is installed
/// draws the sentence alone, since an installer for a CLI sitting right there
/// cures nothing; every harness in `Harness::ALL` is drivable today, so that
/// one is built for each installed agent and drawn for none.
async fn unavailable_reason(harness: harness::Harness) -> (String, bool) {
    let label = harness.label();

    // Asked first: a CLI that is not on the machine is missing whatever this
    // build could do with it, and the install command is the answer.
    if !binpath::agent_installed(harness).await {
        return (
            format!("{label} isn't installed, so this session can't start."),
            true,
        );
    }

    (format!("Wain can't run {label} sessions yet."), false)
}

#[derive(serde::Serialize, ts_rs::TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
struct AgentAvailability {
    harness: harness::Harness,
    available: bool,
    label: String,
    /// The sentence the composer's notice draws. Built here for the reason the
    /// cure travels with the answer: a row saying "unavailable" and nothing
    /// else is the errno reworded.
    reason: String,
    /// What fixes it, where installing is what fixes it. `None` where the CLI
    /// is not the problem, so the notice draws no buttons rather than buttons
    /// that change nothing.
    install_command: Option<String>,
    docs_url: Option<String>,
    /// Read by a different notice from the two fields above it: those cure a
    /// CLI that is missing, this cures one that is logged out. Both are facts
    /// about the harness rather than about the machine, so they ride one read.
    login_command: String,
    /// What is left to do once `login_command` has run, for a harness whose
    /// command is not the whole cure. `None` for the two whose command is.
    login_hint: Option<String>,
}

/// The models a harness can run here.
///
/// Async because one harness's answer is not a table: pi is multi-provider, so
/// its list depends on which providers the reader has logged into and only pi
/// can say. That read is cached and cheap after the first, and it answers empty
/// rather than erroring — a reader with no provider configured is in an
/// ordinary state, and the picker draws its own empty row for it.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn list_models(sink: Sink, harness: Option<harness::Harness>) -> Vec<Model> {
    // Defaulted rather than required so a caller that predates the second
    // harness still gets the list it always got.
    match harness.unwrap_or(harness::Harness::ClaudeCode) {
        harness::Harness::Pi => harness::pi::models::list().await,
        harness::Harness::Fx => {
            harness::fx::models::check_table(&sink).await;
            harness::fx::models::list().await
        }
        harness::Harness::Grok => harness::grok::models::list().await,
        harness::Harness::OpenCode => harness::opencode::models::list().await,
        harness::Harness::Codex => harness::codex::models::list().await,
        harness::Harness::ClaudeCode => harness::claude_code::models::list(&sink).await,
        other => models::models_for(other),
    }
}

/// Drops pi's cached model list, so the next read asks pi again.
///
/// For the refresh a reader asks for by hand: they have just logged a provider
/// in, and waiting out the freshness window would read as the list being wrong.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn refresh_models() {
    harness::pi::models::forget();
    // Not just `forget`: fx serves the subscription providers from static
    // tables, so dropping the cache alone would still answer from a table. A
    // manual Refresh means "ask fx again", so probe the active provider now.
    harness::fx::models::refresh().await;
    // grok's is one `initialize` on a throwaway child, so the next read simply
    // asks again.
    harness::grok::models::forget();
    harness::opencode::models::forget();
    harness::codex::models::forget();
    harness::claude_code::models::forget();
}

/// Switches fx's active provider, which is what its model list is drawn from.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn set_fx_provider(provider: String) -> Result<(), String> {
    harness::fx::models::set_provider(&provider)
        .await
        .map_err(|e| format!("{e:#}"))
}


/// Reports a feature whose only chokepoint is in the frontend.
///
/// The backend reports its own — this exists for the handful, like the handoff
/// row's buttons, where the thing being measured is a click handler and nothing
/// in Rust can see it happen. Consent and the install id are still read inside
/// [`analytics::track`], so a call from the webview cannot report anything a
/// call from here would not.
///
/// Takes the feature as a `String` and does not validate it. The only caller is
/// this app's own frontend, and a list of permitted names here would be a
/// second copy of one the call sites already are. `target` and `via` are the
/// properties it carries, each an enum so the webview can only ever send their
/// few words — never a URL or a host. The client's platform is the `os` every
/// event has.
#[cfg_attr(feature = "desktop", tauri::command)]
fn track_feature(feature: String, target: Option<BrowserTarget>, via: Option<TakeoverVia>) {
    let mut props = serde_json::json!({ "feature": feature });
    if let Some(target) = target {
        props["target"] = serde_json::json!(target);
    }
    if let Some(via) = via {
        props["via"] = serde_json::json!(via);
    }
    analytics::track("feature_used", props);
}

/// Reports a use of the side panel (#223): a pick of "Side panel in new tasks",
/// the width a drag of its edge ended at, or a reset to the default. A bool
/// and a number, so nothing the reader wrote can ride along.
#[cfg_attr(feature = "desktop", tauri::command)]
fn track_side_panel(event: SidePanelEvent) {
    let props = match event {
        SidePanelEvent::NewTasks { shown } => serde_json::json!({ "feature": "side_panel_new_tasks", "shown": shown }),
        SidePanelEvent::Resized { width } => serde_json::json!({ "feature": "side_panel_resized", "width": width }),
        SidePanelEvent::Reset => serde_json::json!({ "feature": "side_panel_reset" }),
    };
    analytics::track("feature_used", props);
}

/// Counts an alert this app raised (#224), by kind and the surface it took:
/// `banner`, `island` or `card`. Both are closed sets in
/// [`analytics::alert_shown`], so the webview can send nothing else.
#[cfg_attr(feature = "desktop", tauri::command)]
fn track_alert(kind: String, surface: String) {
    analytics::alert_shown(&kind, &surface, "desktop");
}

/// Reports what the app alone sees of a terminal (#270): the reader opening
/// one, in a tab or the drawer, on This Mac or a server; terminals coming back
/// after a reconnect; one kept running at close. The server counts what the
/// agent does. Closed tags, never what was typed or shown.
#[cfg_attr(feature = "desktop", tauri::command)]
fn track_terminal(event: TerminalUse) {
    let props = match event {
        TerminalUse::Opened { place, remote } => {
            serde_json::json!({ "feature": "terminal_open", "by": "user", "place": place, "remote": remote })
        }
        TerminalUse::Reconnected => serde_json::json!({ "feature": "terminal_reconnected" }),
        TerminalUse::Kept => serde_json::json!({ "feature": "terminal_kept" }),
    };
    analytics::track("feature_used", props);
}

#[derive(serde::Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
enum TerminalUse {
    Opened { place: TerminalPlace, remote: bool },
    Reconnected,
    Kept,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
enum TerminalPlace {
    Tab,
    Drawer,
}

#[derive(serde::Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
enum SidePanelEvent {
    NewTasks { shown: bool },
    Resized { width: u32 },
    Reset,
}

/// Reports a click on an issue, pull request or ticket link in a chat (#191):
/// what it was, whether the app linked it from a bare ID, and where it opened.
/// Enums alone, so no URL or identifier can ride along.
#[cfg_attr(feature = "desktop", tauri::command)]
fn track_issue_link(kind: IssueLinkKind, bare: bool, destination: IssueLinkDestination) {
    analytics::track(
        "feature_used",
        serde_json::json!({ "feature": "issue_link", "kind": kind, "bare": bare, "destination": destination }),
    );
}

#[derive(serde::Deserialize, serde::Serialize, Clone, Copy)]
#[serde(rename_all = "snake_case")]
enum IssueLinkKind {
    LinearTicket,
    GithubIssue,
    GithubPr,
}

#[derive(serde::Deserialize, serde::Serialize, Clone, Copy)]
#[serde(rename_all = "snake_case")]
enum IssueLinkDestination {
    IssuesPanel,
    Browser,
}

/// Where the reader took over a server session's browser from (#168): the
/// agent's ask, the pane's strip, or logging in ahead from a new tab.
#[derive(serde::Deserialize, serde::Serialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum TakeoverVia {
    Ask,
    Strip,
    Ahead,
}

/// What a page the reader opened in Wain's browser was, as `browser_open`
/// reports it: a dev server on this machine or its network, or anything else.
#[derive(serde::Deserialize, serde::Serialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum BrowserTarget {
    Localhost,
    Site,
}

/// Reports a render error the frontend's crash screen caught: React's error
/// code and the component stack as `name@bundle:line:col` frames of our own
/// bundle. [`analytics::bundle_frames`] keeps only frames spelled from that
/// alphabet, so no message text or path can reach the event whatever the
/// caller sends (see [`analytics::error`]).
#[cfg_attr(feature = "desktop", tauri::command)]
fn track_render_error(code: Option<u32>, frames: Vec<String>) {
    let value = code.map_or("Render error".into(), |c| format!("React error #{c}"));
    analytics::exception(
        "render",
        "RenderError",
        &value,
        analytics::bundle_frames(frames),
        serde_json::json!({ "react_code": code }),
    );
}

/// Reports an uncaught error or rejected promise in the webview: the error's
/// constructor name and its frames of our own bundle, never its message. A
/// name that is not a plain identifier is sent as `Error`, since a thrown
/// non-`Error` value can be anything.
#[cfg_attr(feature = "desktop", tauri::command)]
fn track_js_error(name: String, rejection: bool, frames: Vec<String>) {
    let plain = name.len() <= 40
        && name.starts_with(|c: char| c.is_ascii_alphabetic())
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    let name = if plain { name.as_str() } else { "Error" };
    let value = if rejection { "Unhandled promise rejection" } else { "Uncaught error" };
    analytics::exception("uncaught", name, value, analytics::bundle_frames(frames), serde_json::json!({}));
}

/// The slash commands available in a directory, for the harness that will run
/// there. Cached per directory in the backend, so the composer may call this
/// whenever the project or the harness changes.
///
/// The harness is what makes this answer anything true. Every picker used to be
/// filled from Claude Code's `initialize` whatever the session ran on, so a pi
/// session offered `/compact`, `/dataviz` and 145 others pi has never heard of
/// — and typing one sent it as a prompt, because pi expands no command it does
/// not know.
///
/// Codex and fx answer with their **skills**, since the rest of what each draws
/// behind a slash is TUI actions Wain already owns in its chrome. Codex is asked
/// (`skills/list`); fx publishes nothing on the wire at all, so its roots are
/// walked on disk. Only `Other` answers none, which is the honest picker for a
/// CLI this build has never heard of.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn list_slash_commands(cwd: &str, harness: Harness) -> Result<Vec<SlashCommand>, Fail> {
    Ok(match harness {
        Harness::ClaudeCode => harness::claude_code::commands::list_commands(cwd).await?,
        Harness::Pi => harness::pi::commands::list_commands(cwd).await,
        Harness::Codex => harness::codex::commands::list_commands(cwd).await,
        Harness::Fx => harness::fx::commands::list_commands(cwd).await,
        // grok's list is the *wire's* — its own built-ins plus every skill it
        // found, published once a session opens — so it is read out of what a
        // live session last said rather than probed for. A directory no grok
        // session has run in answers an error, which the picker reads as a
        // probe that has not landed: the menu stays shut rather than claiming
        // grok has no commands. See `harness/grok/commands.rs`.
        Harness::Grok => harness::grok::commands::list_commands(cwd).await?,
        // grok's shape: the wire's list, cached once a session opens.
        Harness::OpenCode => harness::opencode::commands::list_commands(cwd).await?,
        Harness::Other(_) => Vec::new(),
    })
}

/// The committed side of the repo view's uncommitted list. Paired with a `None`
/// head on [`changes_since`], which snapshots the working tree to answer — so
/// the two together are "what have I changed but not committed".
///
/// Takes an owned `cwd` where every command around it borrows: an async command
/// with a borrowed argument has to return `Result`, and this cannot fail — a
/// `Result` here would be a lie the caller then has to handle.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn head_tree(cwd: String) -> Option<String> {
    git::head_tree(&cwd).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn work_status(cwd: String) -> git::WorkStatus {
    git::work_status(&cwd).await
}

/// Reads the checkout of the requested generation from the owner's current index.
#[cfg(any(feature = "serve", feature = "desktop"))]
async fn cloud_archive_work(session_id: &str, created: &str) -> Result<git::CloudArchiveWork, Fail> {
    let _lifecycle = session_processes::lock(session_id).await;
    let row = store::get_session_index_item(session_id).await?
        .filter(|row| row.created == created)
        .ok_or_else(|| anyhow::anyhow!("The session changed before Archive. Its data was kept."))?;
    Ok(git::cloud_archive_work(&row).await?)
}

/// One session's index entry, settled or not. The frontend holds one side of
/// the settled split, so a notice about a session on the other side asks here.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn session_index_item(session_id: &str) -> Result<Option<SessionIndexItem>, Fail> {
    Ok(store::get_session_index_item(session_id).await?)
}

/// Whether settling or deleting this session leaves its hidden children
/// running: a bot's task does. Asked before the act by a client holding a
/// child on another server, which the act here cannot reach.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn session_keeps_children(session_id: &str) -> Result<bool, Fail> {
    Ok(match store::get_session_index_item(session_id).await? {
        Some(item) => bots::keeps_children(&item).await,
        None => false,
    })
}

/// What removing this session's worktree would cost, for the dialog that asks.
///
/// Answers for a session with no worktree too — an all-zero, `exists: false`
/// reading — so the caller has one shape to render rather than a null to
/// branch on.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn worktree_disposition(session_id: &str) -> Result<git::WorktreeDisposition, Fail> {
    let item = store::get_session_index_item(session_id).await?;

    let Some(item) = item.filter(|i| i.worktree_name.is_some()) else {
        return Ok(git::WorktreeDisposition::default());
    };

    let path = store::worktree_path(&item.project_path, item.worktree_name.as_deref().unwrap());

    Ok(git::worktree_disposition(&path, &item.project_path).await)
}

/// Deletes the session's worktree and its branch, and moves the session to its
/// project root. The session, its transcript and its log all survive.
///
/// Returns the relocated index entry so the frontend replaces its row from
/// what the disk holds rather than from what it hoped the write would do —
/// `set_session_flags` makes the same bargain.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn remove_session_worktree(
    session_id: &str,
) -> Result<SessionIndexItem, Fail> {
    Ok(manager().remove_worktree(session_id).await?)
}

/// Finishes a queued merge at the owner and reports the checkout outcome.
#[cfg(any(feature = "serve", feature = "desktop"))]
async fn finish_held_merge(session_id: &str, created: &str, request: &str, sink: Sink) -> Result<held_flags::EndOutcome, Fail> {
    let outcome = finish_held_session(session_id, created, false, request, None, None, None, true, sink).await?;
    if !matches!(outcome, held_flags::EndOutcome::Applied { cleanup_warning: None, .. }) {
        return Ok(outcome);
    }
    let outcome = finish_held_merge_checkout(session_id, created, request).await?;
    if let held_flags::EndOutcome::Applied { item, cleanup_warning: None } = outcome {
        let target = store::ArchiveTarget { id: session_id.into(), created: created.into() };
        if store::recorded_merge_checkout_warning(&target, request).await? {
            return Ok(held_flags::EndOutcome::CheckoutKept { item, message: MERGE_CHECKOUT_KEPT.into() });
        }
        return Ok(held_flags::EndOutcome::Applied { item, cleanup_warning: None });
    }
    Ok(outcome)
}

#[cfg(any(feature = "serve", feature = "desktop"))]
const MERGE_CHECKOUT_KEPT: &str = "The checkout was kept because queued cleanup could not safely remove it.";

/// Reads a superseded merge's warning after fencing any late Archive request.
#[cfg(any(feature = "serve", feature = "desktop"))]
async fn superseded_merge_warning(session_id: &str, created: &str, request: &str) -> Result<Option<&'static str>, Fail> {
    let _cascade = session_processes::CASCADE.lock().await;
    let _lifecycle = session_processes::lock(session_id).await;
    let target = store::ArchiveTarget { id: session_id.into(), created: created.into() };
    if store::recorded_merge_checkout_warning(&target, request).await? {
        return Ok(Some(MERGE_CHECKOUT_KEPT));
    }
    store::fence_superseded_merge(&target, request).await?;
    Ok(None)
}

/// Preserves queued checkouts and completes any index-only recovery from older receipts.
#[cfg(any(feature = "serve", feature = "desktop"))]
async fn finish_held_merge_checkout(session_id: &str, created: &str, request: &str) -> Result<held_flags::EndOutcome, Fail> {
    use held_flags::EndOutcome;
    use store::HeldMergeCheckout::{Ready, Removed};
    // A parent reopen can change this row without taking its lifecycle lock.
    let _cascade = session_processes::CASCADE.lock().await;
    let _lifecycle = session_processes::lock(session_id).await;
    let Some(item) = store::get_session_index_item(session_id).await?.filter(|item| item.created == created) else {
        return Ok(EndOutcome::applied(None));
    };
    let Some(phase) = store::held_merge_checkout(&item, request)? else {
        return Ok(EndOutcome::applied(None));
    };
    if item.worktree_removed {
        return Ok(EndOutcome::applied(Some(item)));
    }
    if item.worktree_name.is_none() {
        return Ok(EndOutcome::applied(Some(item)));
    }
    if phase == Ready {
        manager().verify_shutdown_locked(session_id, false).await?;
    }
    // Git unlocks and removes by path, which can be rebound after verification.
    let relocate = store::held_merge_checkout_needs_relocation(&item).await.unwrap_or(false);
    let item = store::finish_held_merge_checkout(&item, request, phase, relocate).await?;
    if phase == Removed || item.is_none() {
        return Ok(EndOutcome::applied(item));
    }
    Ok(EndOutcome::CheckoutKept {
        item: item.map(Box::new),
        message: MERGE_CHECKOUT_KEPT.into(),
    })
}

/// The reader's rename: written, locked against later generated titles, and
/// announced on `session_title` like any other title so every row follows.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn rename_session(session_id: String, title: String, sink: Sink) -> Result<(), Fail> {
    let title = title.trim().to_string();
    if title.is_empty() {
        return Err(anyhow::anyhow!("A session title cannot be empty").into());
    }
    if store::rename_session(&session_id, &title).await?.is_some() {
        let event = title::SessionTitleEvent { session_id, title, title_locked: true };
        if let Err(e) = sink.emit("session_title", &event) {
            eprintln!("[rename emit err] {e}");
        }
    }
    Ok(())
}

/// What a settle does about a turn running in the session it settles.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum MidTurn {
    /// Refused, for the reader's settle and `wain session settle`.
    Refuse,
    /// Stopped, for a settle that must land whatever runs: a bot deleted.
    Stop,
}

/// Writes the flags, then closes processes and tabs for sessions that settled.
/// A settle mid-turn is refused: the sidebar's own check reads a status that
/// can be a send behind. `stop_any_turn` is the cascade settle's spelling (a
/// parent settling its children elsewhere): those stop whatever runs, as a
/// same-machine cascade child always has.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn set_session_flags(
    session_id: &str,
    archived: Option<bool>,
    pinned: Option<bool>,
    hidden: Option<bool>,
    aside: Option<bool>,
    stop_any_turn: Option<bool>,
    sink: Sink,
) -> Result<Option<SessionIndexItem>, Fail> {
    let locks = match archived {
        Some(_) => Some((session_processes::CASCADE.lock().await, session_processes::lock(session_id).await)),
        None => None,
    };
    let mid_turn = if stop_any_turn == Some(true) { MidTurn::Stop } else { MidTurn::Refuse };
    let item = write_session_flags(session_id, archived, pinned, hidden, aside, sink.clone(), locks, None, None, mid_turn).await?
        .map(|(item, _)| item);
    if archived == Some(true) && item.is_some() {
        announce_archive_verified(session_id, &sink);
    }
    Ok(item)
}

/// Cloud retirement follows a verified owner response, even though the index changes first.
fn announce_archive_verified(session_id: &str, sink: &Sink) {
    sink.emit("session_archive_verified", &serde_json::json!({ "sessionId": session_id })).ok();
}

/// Applies a paired reopen with Archive fences for the generations it changes.
#[cfg(any(feature = "serve", feature = "desktop"))]
async fn reopen_session_fenced(
    session_id: &str, reopen: store::ReopenRequest<'_>, pinned: Option<bool>, hidden: Option<bool>,
    aside: Option<bool>, sink: Sink,
) -> Result<Option<held_flags::Reopened>, Fail> {
    let locks = (session_processes::CASCADE.lock().await, session_processes::lock(session_id).await);
    Ok(write_session_flags(session_id, Some(false), pinned, hidden, aside, sink, Some(locks), None,
        Some(reopen), MidTurn::Refuse).await?.map(|(item, targets)| held_flags::Reopened { item, targets }))
}

/// Applies a generation-scoped held flag under the owner lifecycle lock.
#[cfg(any(feature = "serve", feature = "desktop"))]
async fn set_held_session_aside(session_id: &str, created: &str, pinned: Option<bool>, aside: Option<bool>, sink: Sink) -> Result<Option<SessionIndexItem>, Fail> {
    let _lifecycle = session_processes::lock(session_id).await;
    if !store::get_session_index_item(session_id).await?.is_some_and(|item| item.created == created) {
        return Ok(None);
    }
    set_session_flags(session_id, None, pinned, None, aside, None, sink).await
}

/// Reserves the owner lifecycle for Send ahead of an uncommitted queued archive.
#[cfg(any(feature = "serve", feature = "desktop"))]
async fn supersede_held_archive(session_id: &str, created: &str, request: &str) -> Result<(), Fail> {
    let _lifecycle = session_processes::lock(session_id).await;
    Ok(store::supersede_held_archive(session_id, created, request).await?)
}

// Hold the root and cascade locks until the index replacement commits.
async fn write_session_flags(
    session_id: &str,
    archived: Option<bool>,
    pinned: Option<bool>,
    hidden: Option<bool>,
    aside: Option<bool>,
    sink: Sink,
    locks: Option<(tokio::sync::MutexGuard<'static, ()>, tokio::sync::OwnedMutexGuard<()>)>,
    request: Option<store::ArchiveRequest<'_>>,
    reopen: Option<store::ReopenRequest<'_>>,
    mid_turn: MidTurn,
) -> Result<Option<(SessionIndexItem, Vec<store::ArchiveTarget>)>, Fail> {
    // Held across the flag write alone: a send waits on it, then finds the
    // session settled. Dropped before anything below takes the lock again.
    let idle = match (archived, mid_turn) {
        (Some(true), MidTurn::Refuse) => Some(manager().lock_idle(session_id).await?),
        _ => None,
    };
    let Some(previous) = store::get_session_index_item(session_id).await? else {
        return Ok(None);
    };
    if let Some(reopen) = reopen {
        reopen.check(store::reopen_version(session_id).await?)?;
    }
    store::check_archive_allowed(session_id, archived).await?;
    let cascade = match archived {
        Some(_) if bots::keeps_children(&previous).await => store::FlagCascade::Adopt,
        Some(true) => store::FlagCascade::Hidden(unlanded_work(session_id).await?),
        Some(false) => store::FlagCascade::Hidden(Vec::new()),
        None => store::FlagCascade::None,
    };
    #[cfg(unix)]
    if archived == Some(false) {
        // The retry worker must find the old launches even after reopening the rows.
        if previous.archived {
            preserve_cleanup(session_id).await;
        }
        if matches!(cascade, store::FlagCascade::Hidden(_)) {
            for child in store::hidden_descendants(session_id).await? {
                let _guard = session_processes::lock(&child).await;
                if store::get_session_index_item(&child).await?.is_some_and(|row| row.archived) {
                    preserve_cleanup(&child).await;
                }
            }
        }
    }
    let Some(write) = store::write_session_flags(session_id, archived, pinned, hidden, aside, cascade, request, reopen).await? else {
        return Ok(None);
    };
    drop(idle);
    drop(locks);
    let mut changed = write.adopted;
    changed.extend(write.targets.iter().chain(&write.detached).map(|target| target.id.clone()));
    orchestration::announce_change(&changed, &sink).await;
    if archived == Some(true) {
        let detached = finish_archive_detachments(&write.detached).await;
        settle_archived(&write.targets, &sink).await?;
        if let Some(request) = request {
            detached?;
            store::complete_archive(&store::ArchiveTarget::from(&write.item), request.id).await?;
        } else if let Err(error) = detached {
            eprintln!("could not finish detaching children of {session_id}: {error:?}");
        }
        return Ok(store::get_session_index_item(session_id).await?
            .filter(|row| row.archived && row.created == write.item.created).map(|row| (row, write.targets)));
    }
    Ok(Some((write.item, write.targets)))
}

#[cfg(unix)]
async fn preserve_cleanup(id: &str) {
    if let Err(e) = session_processes::mark_pending(id).await {
        eprintln!("[session processes] could not persist cleanup for {id}: {e:#}");
    }
}

/// Drives only the archived generations recorded by the committed cascade.
async fn settle_archived(targets: &[store::ArchiveTarget], sink: &Sink) -> Result<(), Fail> {
    let results = futures_util::future::join_all(targets.iter().map(|target| async move {
        let _guard = session_processes::lock(&target.id).await;
        if store::get_session_index_item(&target.id).await?.is_none_or(|row| {
            !row.archived || row.created != target.created
        }) {
            return Ok(());
        }
        notify::forget_chat(&target.id, sink).await;
        manager().settle_locked(&target.id, true, false).await
            .map_err(|error| anyhow::Error::from(ArchiveCleanupPending(error)))
    })).await;
    for result in results {
        result?;
    }
    Ok(())
}

#[derive(Debug)]
struct ArchiveCleanupPending(anyhow::Error);

impl std::fmt::Display for ArchiveCleanupPending {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:#}", self.0)
    }
}

impl std::error::Error for ArchiveCleanupPending {}

/// Identifies descendants whose unlanded work or bot chat should stay open.
async fn unlanded_work(parent: &str) -> Result<Vec<store::ArchiveTarget>, Fail> {
    let items = store::read_index().await?;
    let below: std::collections::HashSet<_> = store::hidden_descendants_in(&items, parent).into_iter().collect();
    let mut staying = Vec::new();
    for item in items.iter().filter(|i| !i.archived && below.contains(&i.session_id)) {
        if stays_behind(item).await {
            staying.push(store::ArchiveTarget::from(item));
        }
    }
    Ok(staying)
}

/// Applies a committed detachment only while the same row is still detached.
async fn finish_archive_detachments(targets: &[store::ArchiveTarget]) -> Result<(), Fail> {
    for target in targets {
        store::finish_report_detachment(target).await?;
    }
    Ok(())
}

/// Whether `item` stays open when the parent above it settles.
async fn stays_behind(item: &SessionIndexItem) -> bool {
    if bots::chat_bot(item).await.is_some() {
        return true;
    }
    match (&item.worktree_name, item.worktree_removed) {
        (Some(name), false) => git::holds_unlanded_work(&store::worktree_path(&item.project_path, name)).await,
        _ => false,
    }
}

/// Removes a session for good: its child, its index entry, and its log. `false`
/// means the index never held the id, which the sidebar treats the same as a
/// success — either way the row it was asked to remove is gone.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn delete_session(
    session_id: &str,
    sink: Sink,
) -> Result<bool, Fail> {
    let cascade = session_processes::CASCADE.lock().await;
    let lifecycle = session_processes::lock(session_id).await;
    let (deleted, _) = delete_session_locked(session_id, None, cascade, lifecycle, sink).await?;
    Ok(deleted)
}

/// Waking a Cloud owner may reveal a newer session at the cached ID.
#[cfg(any(feature = "desktop", feature = "serve"))]
async fn delete_session_generation(session_id: &str, created: &str, sink: Sink) -> Result<bool, Fail> {
    let cascade = session_processes::CASCADE.lock().await;
    let lifecycle = session_processes::lock(session_id).await;
    let row = store::get_session_index_item(session_id).await?;
    if row.as_ref().is_some_and(|row| row.created != created) {
        return Err(anyhow::anyhow!("The session changed before Delete. Its data was kept.").into());
    }
    let (deleted, _) = delete_session_locked(session_id, None, cascade, lifecycle, sink).await?;
    Ok(deleted)
}

async fn delete_session_locked(
    session_id: &str,
    request: Option<&str>,
    cascade: tokio::sync::MutexGuard<'static, ()>,
    lifecycle: tokio::sync::OwnedMutexGuard<()>,
    sink: Sink,
) -> Result<(bool, Option<String>), Fail> {
    let keeps = match store::get_session_index_item(session_id).await? {
        Some(item) => bots::keeps_children(&item).await,
        None => false,
    };
    let Some(plan) = store::prepare_delete(session_id, keeps, request).await? else {
        return Ok((false, None));
    };
    let mut guards = vec![lifecycle];
    for id in plan.ids().skip(1) {
        guards.push(session_processes::lock(id).await);
    }
    drop(cascade);
    store::check_delete(&plan).await?;

    manager().verify_shutdown_locked(session_id, true).await?;
    for result in futures_util::future::join_all(plan.ids().skip(1).map(|id| manager().verify_shutdown_locked(id, true))).await {
        result?;
    }

    let deleted = store::commit_delete(session_id, &plan, request).await?;
    orchestration::announce_change(&deleted.adopted, &sink).await;
    let root = deleted.rows.iter().find(|row| row.session_id == session_id).map(store::ArchiveTarget::from);
    for item in &deleted.rows {
        manager().finish_delete_locked(&item.session_id, &sink).await;
    }
    let has_worktrees = deleted.rows.iter().any(|item| !item.worktree_removed && item.worktree_name.is_some());
    if has_worktrees && request.is_none() {
        session::remove_worktrees_after_live_delete(deleted.rows, guards);
    } else {
        drop(guards);
        if let Some(warning) = &deleted.cleanup_warning {
            eprintln!("[session delete] {session_id}: {warning}");
        }
    }
    if let Some(root) = root {
        session::resume_delete_cleanup(root, sink);
    }
    Ok((true, deleted.cleanup_warning))
}

/// A queued end goes only to the row the client saw before losing its host.
/// A queued end lands as asked, turn or no turn: the reader already settled
/// this session once, and a replay refusing it would strand the request.
#[cfg(any(feature = "serve", feature = "desktop"))]
async fn finish_held_session(
    session_id: &str,
    created: &str,
    delete: bool,
    request: &str,
    pinned: Option<bool>,
    hidden: Option<bool>,
    aside: Option<bool>,
    remove_worktree: bool,
    sink: Sink,
) -> Result<held_flags::EndOutcome, Fail> {
    finish_held_session_midturn(session_id, created, delete, request, pinned, hidden, aside, remove_worktree, MidTurn::Stop, sink).await
}

/// [`finish_held_session`] naming what a turn running in the session does.
#[cfg(any(feature = "serve", feature = "desktop"))]
async fn finish_held_session_midturn(
    session_id: &str,
    created: &str,
    delete: bool,
    request: &str,
    pinned: Option<bool>,
    hidden: Option<bool>,
    aside: Option<bool>,
    remove_worktree: bool,
    mid_turn: MidTurn,
    sink: Sink,
) -> Result<held_flags::EndOutcome, Fail> {
    finish_session_end(session_id, created, delete, request, pinned, hidden, aside, remove_worktree, None, mid_turn, sink).await
}

#[cfg(any(feature = "serve", feature = "desktop"))]
async fn finish_session_end(
    session_id: &str,
    created: &str,
    delete: bool,
    request: &str,
    pinned: Option<bool>,
    hidden: Option<bool>,
    aside: Option<bool>,
    remove_worktree: bool,
    checkout: Option<&str>,
    mid_turn: MidTurn,
    sink: Sink,
) -> Result<held_flags::EndOutcome, Fail> {
    use held_flags::EndOutcome;
    if uuid::Uuid::parse_str(request).is_err() {
        return Ok(EndOutcome::Refused { message: "Invalid held action identifier".into() });
    }
    let cascade = session_processes::CASCADE.lock().await;
    let lifecycle = session_processes::lock(session_id).await;
    let Some(row) = store::get_session_index_item(session_id).await?.filter(|row| row.created == created) else {
        if checkout.is_some() {
            return Ok(EndOutcome::Refused { message: "The session changed before Archive. Its data was kept.".into() });
        }
        if delete {
            let target = store::ArchiveTarget { id: session_id.into(), created: created.into() };
            let cleanup_warning = store::recorded_delete_warning(&target, request).await?;
            session::resume_delete_cleanup(target, sink);
            return Ok(EndOutcome::Applied { item: None, cleanup_warning });
        }
        return Ok(EndOutcome::applied(None));
    };
    if delete {
        let deleted = bots::reader_did(
            session_id, Some(bots::Act::Deleted), &sink.clone(), delete_session_locked(session_id, Some(request), cascade, lifecycle, sink),
        ).await;
        if let Err(error) = &deleted {
            #[cfg(unix)]
            let unavailable = error.0.is::<session_processes::ScopedSignalsUnavailable>();
            #[cfg(not(unix))]
            let unavailable = false;
            if unavailable || error.0.is::<store::DeleteTargetChanged>() {
                return Ok(EndOutcome::Refused { message: error.0.to_string() });
            }
        }
        let (_, cleanup_warning) = deleted?;
        return Ok(EndOutcome::Applied { item: None, cleanup_warning });
    }
    let result = match store::recorded_archive(&row, request)? {
        Some(store::ArchiveReceipt::Complete(_)) => return Ok(EndOutcome::applied(None)),
        Some(store::ArchiveReceipt::Pending { targets, detached, .. }) => {
            drop(lifecycle);
            drop(cascade);
            async {
                finish_archive_detachments(&detached).await?;
                settle_archived(&targets, &sink).await?;
                store::complete_archive(&store::ArchiveTarget::from(&row), request).await?;
                Ok(None)
            }.await
        }
        None => {
            if let Some(checkout) = checkout {
                if git::cloud_archive_work(&row).await?.proof != checkout {
                    return Ok(EndOutcome::Refused { message: "The Cloud checkout changed before Archive. Check its work and try again.".into() });
                }
            }
            bots::reader_did(
                session_id, Some(bots::Act::Settled), &sink.clone(),
                write_session_flags(session_id, Some(true), pinned, hidden, aside, sink.clone(),
                    Some((cascade, lifecycle)), Some(store::ArchiveRequest { id: request, remove_worktree }), None, mid_turn),
            ).await.map(|result| result.map(|(item, _)| item))
        }
    };
    match result {
        Ok(item) => {
            if item.is_some() && !remove_worktree {
                announce_archive_verified(session_id, &sink);
            }
            Ok(EndOutcome::applied(item))
        }
        Err(error) if error.0.is::<store::BotChatArchiveRefused>() => {
            Ok(EndOutcome::Refused { message: error.0.to_string() })
        }
        Err(error) if error.0.is::<ArchiveCleanupPending>() => {
            let item = store::get_session_index_item(session_id).await?
                .filter(|item| item.created == created && item.archived);
            Ok(EndOutcome::Applied { item: item.map(Box::new), cleanup_warning: Some(error.0.to_string()) })
        }
        Err(error) => Err(error),
    }
}

/// Copies a session onto `fork_id`, to be carried on separately from the one it
/// came from. `worktree` gives the fork a tree of its own rather than leaving it
/// in the parent's directory.
///
/// The id comes from the caller for the same reason a new session's does: this
/// app chooses session ids and the CLI adopts them. Claude Code's
/// `--fork-session` honours `--session-id` like any other spawn, and grok's
/// `_x.ai/session/fork` takes a `newSessionId`; both are checked against the id
/// asked for rather than taken on trust.
///
/// Returns what the fork replays — the parent's log, already copied — so the
/// frontend can open it without a second read. Other clients hear of it on
/// `session_created`, as of any session they did not make.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn fork_session(
    session_id: &str,
    fork_id: &str,
    worktree: bool,
    sink: Sink,
) -> Result<SessionSnapshot, Fail> {
    let snapshot = manager().fork(session_id, fork_id, worktree).await?;
    sink.emit(orchestration::SESSION_CREATED, &snapshot.index_item).ok();

    analytics::feature_used("fork");

    Ok(snapshot)
}

/// Cuts a session loose from its parent, and says so to every client.
async fn detach_session(session_id: &str, sink: Sink) -> Result<Option<SessionIndexItem>, Fail> {
    let item = store::detach_session(session_id).await?;
    if let Some(item) = &item {
        sink.emit(orchestration::SESSION_CHANGED, item).ok();
    }
    Ok(item)
}

/// Stops the in-flight turn without killing the session — the CLI aborts its
/// tools and streaming, ends the turn, and stays alive for the next prompt.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn interrupt_session(
    session_id: &str,
    sink: Sink,
) -> Result<(), Fail> {
    Ok(manager().interrupt(session_id, &sink).await?)
}

/// Puts a session to sleep (#396): stops its turn, tasks, agent, terminals
/// and what they started, keeping conversation and worktree. Unconfirmed
/// with work live it answers the blockers and stops nothing; the reader's
/// go-ahead repeats with the blockers' `blocked_token`. Answers what was
/// stopped either way.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn sleep_session(
    session_id: &str,
    blocked_token: Option<String>,
    sink: Sink,
) -> Result<session::SleepOutcome, Fail> {
    Ok(manager().sleep(session_id, blocked_token.as_deref(), &sink).await?)
}

/// Wakes a sleeping session (#396). Clears the mark; the next send resumes
/// the same conversation through the ordinary path.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn wake_session(
    session_id: &str,
    sink: Sink,
) -> Result<session::SleepOutcome, Fail> {
    Ok(manager().wake(session_id, &sink).await?)
}

/// Stops one background task without touching the rest of the session.
///
/// Not reachable through `interrupt_session`, which ends the turn and leaves
/// every running task alone — a task is backgrounded to outlive its turn, so
/// killing one is its own ask. Idempotent — the CLI answers success for a task
/// it no longer holds.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn stop_task(
    session_id: &str,
    task_id: &str,
) -> Result<(), Fail> {
    Ok(manager().stop_task(session_id, task_id).await?)
}

/// Moves a task onto another agent ahead of the send that picked it (#1414).
/// Its own command so a server from before the switch answers `unknown
/// command` and the app sends nothing, rather than the old agent answering.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn switch_agent(
    session_id: &str,
    harness: Harness,
    model: ModelId,
    effort: Option<Effort>,
    permission_mode: ApprovalPolicy,
    fast: bool,
    sink: Sink,
) -> Result<(), Fail> {
    let item = store::get_session_index_item(session_id)
        .await?
        .ok_or_else(|| anyhow::anyhow!("no session {session_id}"))?;
    if item.harness != harness {
        session::runnable_model_spec(harness, &model).await?;
        let pick = store::AgentPick { model, effort, permission_mode, fast };
        manager().switch_agent(&item.session_id, harness, pick, &sink).await?;
    }
    Ok(())
}

/// Takes back the newest prompt still held for a running turn, returning its
/// text so the composer can restore it. `None` once the flush has written it —
/// past that point the CLI owns the prompt and there is no way to retract it.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn cancel_queued(
    session_id: &str,
    sink: Sink,
) -> Result<Option<QueuedMessage>, Fail> {
    Ok(manager().cancel_queued(session_id, &sink).await)
}

/// Answers a permission request the agent is blocked on. `option_id` names one
/// of the options carried on the `permission_requested` event — the standing
/// rule it may apply never leaves the backend, so the frontend cannot widen a
/// grant beyond what the CLI proposed.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn respond_permission(
    session_id: &str,
    request_id: &str,
    option_id: &str,
    sink: Sink,
) -> Result<(), Fail> {
    Ok(manager()
        .respond_permission(session_id, request_id, option_id, &sink)
        .await?)
}

/// Answers the questions on a `questions_asked` event. `answers` is keyed by
/// each question's verbatim text — the CLI matches on the string — and a
/// question left out of it is one the user skipped, which is a real answer
/// rather than a refusal.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn answer_questions(
    session_id: &str,
    request_id: &str,
    answers: HashMap<String, String>,
    sink: Sink,
) -> Result<(), Fail> {
    Ok(manager()
        .answer_questions(session_id, request_id, answers, &sink)
        .await?)
}

/// Moves a session's unread mark. The frontend calls this with `read` when the
/// user views the session, and without it when they ask for the mark back
/// from the row's menu. Returns the status as written, `None` when nothing
/// changed: the session was not in the state that moves, or the id is unknown.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn mark_session_read(
    session_id: &str,
    read: bool,
    sink: Sink,
) -> Result<Option<SessionStatus>, Fail> {
    let next = manager().mark_read(session_id, read).await?;
    // Unread rides the entry, never `session_status`: every listener there
    // reads `completed` as a turn finishing and would announce one.
    if next == Some(SessionStatus::Completed) {
        orchestration::announce_change(&[session_id.to_string()], &sink).await;
    }
    // The island keeps its own unread marks and hears of a read only here.
    if next == Some(SessionStatus::Idle) {
        let event = session::SessionStatusEvent {
            session_id: session_id.to_string(),
            status: SessionStatus::Idle,
            modified: None,
            finished: None,
        };
        if let Err(e) = sink.emit("session_status", &event) {
            eprintln!("[status emit err] {e}");
        }
    }
    Ok(next)
}

#[cfg(feature = "desktop")]
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Before the builder, so a panic while the app is still coming up — the
    // window nobody could report from — is covered like any other.
    analytics::install_panic_hook();

    deep_link::plugins(tauri::Builder::default())
        .plugin(tauri_plugin_macos_permissions::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        // Saves on `RunEvent::Exit`, which plugins see before the callback
        // below ends the process with `_exit`. On a Mac `setup` restores the
        // main window itself, to decide on full screen.
        .plugin({
            let state = tauri_plugin_window_state::Builder::new();
            #[cfg(target_os = "macos")]
            let state = state.skip_initial_state("main");
            state.build()
        })
        .manage(updater::PendingUpdate::default())
        .manage(quit::PendingQuit::default())
        .manage(transcription::recorder::TranscriptionState::default())
        .menu(quit::menu)
        .on_menu_event(|app, event| {
            if event.id() == quit::QUIT_ID {
                quit::request(app);
            } else if event.id() == updater::CHECK_UPDATE_ID {
                if let Err(e) = app.emit(updater::CHECK_UPDATE_REQUESTED, ()) {
                    eprintln!("[check update emit err] {e}");
                }
            }
        })
        .on_window_event(|window, event| {
            // The dialog answers with `confirm_quit`, which exits outright — so
            // this arm never has to let a close through.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                quit::request(window.app_handle());
            }
        })
        .setup(|app| {
            deep_link::setup(app.handle());
            // The configured scope names every home but one `WAIN_HOME` moved.
            // Both things the webview loads from disk: recordings alone left
            // every sent and tool-returned image broken under a moved home.
            if let Some(home) = store::home_override() {
                for dir in ["browser/recordings", "attachments"] {
                    let dir = home.join(dir);
                    let _ = std::fs::create_dir_all(&dir);
                    let _ = app.asset_protocol_scope().allow_directory(&dir, true);
                }
            }
            // Chromium first: it patches NSApp and starts its pump, and every
            // window already exists here for it to parent a view into.
            #[cfg(feature = "cef")]
            cef::init(app.handle());
            // Mac only: X11 reports a two-finger scroll with no phases, so a
            // swipe's start and lift could only be guessed from timing, the
            // route #445 took out.
            #[cfg(target_os = "macos")]
            trackpad::watch(app.handle());
            // GTK draws the menu as a bar inside the window, over the app's own
            // titlebar strip. The webview answers the edit chords without it.
            // The window manager's bar sat above that strip too, so it goes and
            // `WindowControls` draws its buttons. tauri.linux.conf.json already
            // says so; this is for the window-state plugin, which restores a
            // `decorated` flag saved by a build that still had the bar.
            #[cfg(any(target_os = "linux", windows))]
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.remove_menu();
                let _ = window.set_decorations(false);
            }
            // The window opens in full screen on the very first launch (no
            // state file yet) and after quitting in full screen. The plugin
            // saves the full-screen frame as the window's size, so restoring
            // it left a screen-sized window behind full screen; the configured
            // size, centred, is what leaving full screen gives instead.
            #[cfg(target_os = "macos")]
            if let Some(window) = app.get_webview_window("main") {
                use tauri_plugin_window_state::{AppHandleExt, StateFlags, WindowExt};
                let full = app.path().app_config_dir().is_ok_and(|dir| {
                    match std::fs::read(dir.join(app.handle().filename())) {
                        Err(e) => e.kind() == std::io::ErrorKind::NotFound,
                        Ok(bytes) => serde_json::from_slice::<serde_json::Value>(&bytes)
                            .is_ok_and(|v| v["main"]["fullscreen"] == true),
                    }
                });
                if full {
                    let frame = StateFlags::SIZE | StateFlags::POSITION | StateFlags::FULLSCREEN;
                    let _ = window.restore_state(StateFlags::all() - frame);
                    let _ = window.set_fullscreen(true);
                } else {
                    let _ = window.restore_state(StateFlags::all());
                }
            }
            cli::install();
            // Dictations kept past a failure. Pruning on write alone left the
            // last one on disk forever, since nothing else sweeps them and a
            // reader who gives up after one failure writes no more.
            tauri::async_runtime::spawn(transcription::recordings::prune());
            transcription::serve_host(app.handle());
            transcription::stop_on_sleep(app.handle());

            // Sessions live in the background server launchd runs from this
            // binary, which owns the data, the orchestration socket and
            // Remote access. The app is its client, through the same
            // connections remote servers use — a dead one costs its own row.
            // See MAC-SERVER-PLAN.md.
            let sink = Sink::from(app.handle());
            tauri::async_runtime::spawn(async move {
                if let Err(e) = launchd::ensure().await {
                    eprintln!("[launchd err] {e:#}");
                }
                servers::start(sink).await;
            });

            // Returns immediately: the id is minted inside the task `track`
            // spawns, so nothing on screen waits on a file read. The install
            // and version signal, never the activity one: this app is left open
            // for days, so launches undercount use badly.
            analytics::track("app_started", serde_json::json!({}));
            // The guaranteed half of `track_active_day`: `focus.ts` reports focus
            // *changes*, so a window that comes up already frontmost never
            // reports gaining it, and somebody who opens Wain, works and quits
            // without switching apps would go uncounted. Free to state beside
            // the other two sites — all three claim one daily key.
            analytics::track_active_day();

            Ok(())
        })
        .register_asynchronous_uri_scheme_protocol("wainserver", |_ctx, request, responder| {
            // `wainserver://localhost/?server=<id>&path=<path>`: a remote
            // server's file, fetched with its token in a header.
            let query = request.uri().query().unwrap_or_default().to_string();
            let range = request
                .headers()
                .get(tauri::http::header::RANGE)
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            tauri::async_runtime::spawn(async move {
                let (mut server, mut path) = (String::new(), String::new());
                for (key, value) in form_urlencoded::parse(query.as_bytes()) {
                    match &*key {
                        "server" => server = value.into_owned(),
                        "path" => path = value.into_owned(),
                        _ => {}
                    }
                }
                let fetched = match range {
                    Some(range) => servers::fetch_range(&server, &path, &range).await,
                    None => servers::fetch_file(&server, &path).await.map(|(kind, body)| servers::FetchedFile {
                        status: 200,
                        kind,
                        content_range: None,
                        body,
                    }),
                };
                let response = match fetched {
                    Ok(file) => {
                        let mut response = tauri::http::Response::builder()
                            .status(file.status)
                            .header("Content-Type", file.kind)
                            .header("Accept-Ranges", "bytes");
                        if let Some(content_range) = file.content_range {
                            response = response.header("Content-Range", content_range);
                        }
                        response.body(file.body)
                    }
                    Err(e) => {
                        eprintln!("[wainserver {server}] {path}: {e}");
                        tauri::http::Response::builder().status(404).body(Vec::new())
                    }
                };
                responder.respond(response.unwrap_or_default());
            });
        })
        .invoke_handler(tauri::generate_handler![
            // The app's own commands alone: what needs this Mac's screen, and
            // the connections to servers. Every core command goes to the
            // background server through `server_invoke`; `transport.ts`
            // lists these names again to tell the two apart, and a test holds
            // the two lists together.
            servers::list_servers,
            servers::local_server,
            servers::add_server,
            servers::remove_server,
            servers::server_unfinished,
            servers::save_server_cache,
            servers::server_caches,
            servers::reconnect_servers,
            servers::server_invoke,
            servers::server_cancel,
            servers::server_browser_frames,
            servers::server_frame_ack,
            servers::update_server,
            servers::restart_server_now,
            servers::servers_behind,
            servers::set_server_beta,
            servers::ignore_server_update,
            servers::check_server_update,
            servers::forward_port,
            servers::add_ssh_server,
            servers::cancel_add_server,
            servers::set_server_on,
            network::network_offline,
            network::network_hint,
            servers::rename_server,
            servers::set_server_address,
            servers::trust_host_key,
            servers::survey_server,
            servers::install_on_server,
            servers::run_server_login,
            servers::run_gh_login,
            star::note_merge_for_star,
            star::star_wain,
            servers::upload_attachment,
            servers::resume_boat,
            servers::extend_boat,
            servers::cloud_info,
            servers::drop_cloud_machine,
            servers::refresh_cloud_machines,
            servers::retire_cloud_machine,
            servers::save_cloud_transcript,
            servers::cloud_transcript,
            attachments::paste_attachments,
            attachments::snapshot_cloud_attachment,
            attachments::release_cloud_attachments,
            file_picker::pick_paths,
            // Here and not on the server: a video plays through this
            // webview's asset protocol, which only this process can widen.
            files::read_file,
            #[cfg(feature = "cef")]
            cef::browser_open,
            #[cfg(feature = "cef")]
            cef::browser_tabs,
            #[cfg(feature = "cef")]
            cef::browser_history,
            #[cfg(feature = "cef")]
            cef::browser_activate,
            #[cfg(feature = "cef")]
            cef::browser_close,
            #[cfg(feature = "cef")]
            cef::browser_move,
            #[cfg(feature = "cef")]
            cef::browser_nav,
            #[cfg(feature = "cef")]
            cef::browser_layout,
            #[cfg(feature = "cef")]
            cef::browser_pins,
            #[cfg(feature = "cef")]
            cef::browser_shutter_ready,
            #[cfg(feature = "cef")]
            cef::browser_devtools,
            #[cfg(feature = "cef")]
            cef::browser_pick,
            #[cfg(feature = "cef")]
            cef::browser_snapshot,
            #[cfg(feature = "cef")]
            cef::logins::browser_login_begin,
            #[cfg(feature = "cef")]
            cef::logins::browser_login_done,
            #[cfg(feature = "cef")]
            chromium::chromium_status,
            #[cfg(feature = "cef")]
            chromium::chromium_download,
            #[cfg(feature = "cef")]
            chromium::chromium_remove,
            notifications::notify_session,
            notifications::set_window_urgent,
            updater::check_update,
            updater::install_update,
            quit::confirm_quit,
            quit::dismiss_quit,
            apps::list_open_apps,
            apps::open_in_app,
            apps::configure_island,
            apps::island_running,
            apps::set_app_selection,
            apps::idle_seconds,
            apps::island_done,
            apps::island_prefs,
            apps::set_island_pref,
            apps::open_login_terminal,
            accounts::run_agent_login,
            agent_updates::update_agent_in_terminal,
            agent_updates::install_agent_in_terminal,
            github::install_gh_in_terminal,
            transcription::transcription_status,
            transcription::recorder::select_transcription_device,
            transcription::recorder::set_transcription_mute,
            transcription::recorder::set_transcribe_on,
            transcription::recorder::start_transcription,
            transcription::recorder::transcription_level,
            transcription::recorder::stop_transcription,
            transcription::recorder::retry_transcription,
            transcription::recorder::cancel_transcription,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, event| {
            // The record of what the output was before a dictation muted it
            // lives in this process and nowhere else, so quitting mid-recording
            // is the one ordinary way to leave a machine silent with nothing
            // left to undo it. Synchronous and blocking, since the runtime is
            // already going down and there is nothing to spawn onto. A hard
            // kill still gets past this — see `Known issues`.
            if matches!(event, tauri::RunEvent::Exit) {
                transcription::audio::restore_other_audio();
                #[cfg(feature = "cef")]
                cef::save_now();
                // Tao ends the process with `process::exit`, which runs the C
                // atexit chain — and ggml-metal's global device registry frees
                // its Metal residency sets there, after the Metal runtime is
                // already down, and `ggml_abort`s. So every quit filed a crash
                // report. `process::exit` skips every Rust destructor anyway,
                // so skipping the C half too costs nothing we still rely on.
                //
                // It skips the rest of Tauri's own exit arm too, which is where
                // `AppHandle::restart` relaunches from — so `restart` here is a
                // quit that never comes back. That was DRA-160; the updater
                // sets up its own relaunch before asking to exit.
                unsafe { libc::_exit(0) }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::with_push_line;

    #[cfg(any(feature = "serve", feature = "desktop"))]
    pub(crate) fn in_disposable_home(test: &str, run: impl std::future::Future<Output = ()>) {
        const FIXTURE: &str = "WAIN_TEST_SESSION_CASCADE";
        if std::env::var_os(FIXTURE).is_none() {
            let home = std::env::temp_dir().join(format!("wain-cascade-{}", uuid::Uuid::new_v4()));
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", test]).env(FIXTURE, "1").env("WAIN_HOME", &home)
                .env("WAIN_NO_ANALYTICS", "1").env_remove("WAIN_ENDPOINT").env_remove("WAIN_SESSION_ID")
                .status().unwrap();
            std::fs::remove_dir_all(&home).ok();
            assert!(status.success());
            return;
        }
        super::runtime().block_on(run);
    }

    #[cfg(any(feature = "serve", feature = "desktop"))]
    pub(crate) fn session_row(id: &str, path: &str, parent: Option<&str>) -> super::SessionIndexItem {
        use super::*;
        let mut row = SessionIndexItem::new(
            id, session::Harness::ClaudeCode, path, path, None, None,
            "Session cascade fixture", models::ModelId::new("opus"), None,
            events::ApprovalPolicy::Auto, false, parent,
        );
        row.hidden = parent.is_some();
        row
    }

    #[cfg(any(feature = "serve", feature = "desktop"))]
    #[test]
    fn queued_checkout_replay_loses_authority_when_the_session_reopens() {
        use super::*;
        in_disposable_home("tests::queued_checkout_replay_loses_authority_when_the_session_reopens", async {
            let home = store::get_home_app_dir().await.unwrap();
            let row = session_row("root", home.to_str().unwrap(), None);
            let created = row.created.clone();
            store::append_session_index_item(row).await.unwrap();
            let sink = Sink::new(|_, _| {});
            let request = uuid::Uuid::new_v4().to_string();
            finish_held_session("root", &created, false, &request, None, None, None, false, sink.clone()).await.unwrap();
            let row = store::get_session_index_item("root").await.unwrap().unwrap();
            assert!(matches!(store::held_merge_checkout(&row, &request).unwrap(), Some(store::HeldMergeCheckout::Ready)));

            set_session_flags("root", Some(false), None, None, None, None, sink.clone()).await.unwrap();
            set_session_flags("root", Some(true), None, None, None, None, sink.clone()).await.unwrap();
            let replay = finish_held_session("root", &created, false, &request, None, None, None, false, sink).await.unwrap();
            assert!(matches!(replay, held_flags::EndOutcome::Applied { item: None, cleanup_warning: None }));
            let row = store::get_session_index_item("root").await.unwrap().unwrap();
            assert!(row.archived);
            assert_eq!(row.created, created);
            assert!(store::held_merge_checkout(&row, &request).unwrap().is_none());
            let removal = finish_held_merge_checkout("root", &created, &request).await.unwrap();
            assert!(matches!(removal, held_flags::EndOutcome::Applied { item: None, cleanup_warning: None }));
        });
    }

    #[cfg(any(feature = "serve", feature = "desktop"))]
    #[test]
    fn a_send_fence_cancels_only_the_uncommitted_archive() {
        use super::*;
        in_disposable_home("tests::a_send_fence_cancels_only_the_uncommitted_archive", async {
            let home = store::get_home_app_dir().await.unwrap();
            let row = session_row("root", home.to_str().unwrap(), None);
            let created = row.created.clone();
            store::append_session_index_item(row).await.unwrap();
            let sink = Sink::new(|_, _| {});
            let cancelled = uuid::Uuid::new_v4().to_string();
            supersede_held_archive("root", &created, &cancelled).await.unwrap();
            finish_held_session("root", &created, false, &cancelled, None, None, None, false, sink.clone()).await.unwrap();
            assert!(!store::get_session_index_item("root").await.unwrap().unwrap().archived);

            let committed = uuid::Uuid::new_v4().to_string();
            finish_held_session("root", &created, false, &committed, None, None, None, false, sink).await.unwrap();
            assert!(supersede_held_archive("root", &created, &committed).await.is_err());
            let row = store::get_session_index_item("root").await.unwrap().unwrap();
            assert!(matches!(store::held_merge_checkout(&row, &committed).unwrap(), Some(store::HeldMergeCheckout::Ready)));
        });
    }

    #[cfg(any(feature = "serve", feature = "desktop"))]
    #[test]
    fn reopen_fences_only_the_generations_in_its_hidden_cascade() {
        use super::*;
        in_disposable_home("tests::reopen_fences_only_the_generations_in_its_hidden_cascade", async {
            let home = store::get_home_app_dir().await.unwrap();
            let dir = home.to_str().unwrap();
            let root = session_row("root", dir, None);
            let child = session_row("child", dir, Some("root"));
            let grandchild = session_row("grandchild", dir, Some("child"));
            let mut visible = session_row("visible", dir, Some("root"));
            visible.hidden = false;
            let sink = Sink::new(|_, _| {});
            for row in [&root, &child, &grandchild, &visible] {
                store::append_session_index_item(row.clone()).await.unwrap();
            }
            set_session_flags("root", Some(true), None, None, None, None, sink.clone()).await.unwrap();
            let mut fences: Vec<_> = [&child, &grandchild, &visible].into_iter().map(|row| store::ReopenFence {
                target: store::ArchiveTarget::from(row),
                request: uuid::Uuid::new_v4().to_string(),
            }).collect();
            fences.push(store::ReopenFence {
                target: store::ArchiveTarget { id: child.session_id.clone(), created: "earlier".into() },
                request: uuid::Uuid::new_v4().to_string(),
            });
            let version = store::reopen_version("root").await.unwrap().unwrap();
            let stale = store::ReopenRequest { created: "earlier", revision: &version.revision, fences: &fences };
            assert!(reopen_session_fenced("root", stale, None, None, None, sink.clone()).await.is_err());
            assert!(store::get_session_index_item("child").await.unwrap().unwrap().archived);
            let reopen = store::ReopenRequest { created: &root.created, revision: &version.revision, fences: &fences };
            let result = reopen_session_fenced("root", reopen, None, None, None, sink).await.unwrap().unwrap();
            let targets: std::collections::HashSet<_> = result.targets.into_iter().collect();
            assert_eq!(targets, [&root, &child, &grandchild].into_iter().map(store::ArchiveTarget::from).collect());
            for (fence, expected) in fences.iter().zip([true, true, false, false]) {
                let row = store::get_session_index_item(&fence.target.id).await.unwrap().unwrap();
                assert_eq!(store::recorded_archive(&row, &fence.request).unwrap().is_some(), expected);
                assert!(!row.archived);
            }
        });
    }

    #[cfg(any(feature = "serve", feature = "desktop"))]
    #[test]
    fn a_new_archive_invalidates_a_reopen_even_when_the_child_was_already_archived() {
        use super::*;
        in_disposable_home("tests::a_new_archive_invalidates_a_reopen_even_when_the_child_was_already_archived", async {
            let home = store::get_home_app_dir().await.unwrap();
            let dir = home.to_str().unwrap();
            let root = session_row("root", dir, None);
            let child = session_row("child", dir, Some("root"));
            let sink = Sink::new(|_, _| {});
            store::append_session_index_item(root.clone()).await.unwrap();
            store::append_session_index_item(child.clone()).await.unwrap();
            set_session_flags("root", Some(true), None, None, None, None, sink.clone()).await.unwrap();
            let version = store::reopen_version("root").await.unwrap().unwrap();
            let fences = [store::ReopenFence {
                target: store::ArchiveTarget::from(&child), request: uuid::Uuid::new_v4().to_string(),
            }];
            set_session_flags("child", Some(true), None, None, None, None, sink.clone()).await.unwrap();
            let reopen = store::ReopenRequest { created: &root.created, revision: &version.revision, fences: &fences };
            assert!(reopen_session_fenced("root", reopen, Some(true), None, None, sink).await.is_err());
            let root = store::get_session_index_item("root").await.unwrap().unwrap();
            let child = store::get_session_index_item("child").await.unwrap().unwrap();
            assert!(root.archived && child.archived && !root.pinned);
            assert!(store::recorded_archive(&child, &fences[0].request).unwrap().is_none());
        });
    }

    #[cfg(any(feature = "serve", feature = "desktop"))]
    #[test]
    fn queued_checkout_relocation_does_not_repeat_git() {
        use super::*;
        in_disposable_home("tests::queued_checkout_relocation_does_not_repeat_git", async {
            let home = store::get_home_app_dir().await.unwrap();
            let project = home.to_str().unwrap();
            let tree = store::worktree_path(project, "queued");
            let mut row = session_row("root", project, None);
            row.cwd = tree.clone();
            row.worktree_name = Some("queued".into());
            let created = row.created.clone();
            store::append_session_index_item(row).await.unwrap();
            let request = uuid::Uuid::new_v4().to_string();
            finish_held_session("root", &created, false, &request, None, None, None, false, Sink::new(|_, _| {})).await.unwrap();
            let mut row = store::get_session_index_item("root").await.unwrap().unwrap();
            std::fs::create_dir_all(&tree).unwrap();
            let replacement = std::path::Path::new(&tree).join("replacement.txt");
            std::fs::write(&replacement, "keep replacement data").unwrap();

            let result = finish_held_merge_checkout("root", &created, &request).await.unwrap();
            assert!(matches!(result, held_flags::EndOutcome::CheckoutKept { item: Some(row), .. }
                if row.cwd == tree && store::merge_checkout_preserved(&row)));
            row.unknown.insert("currentHeldArchiveRequest".into(), serde_json::json!({ "request": request, "checkout": "removed" }));
            store::append_session_index_item(row).await.unwrap();
            let result = finish_held_merge_checkout("root", &created, &request).await.unwrap();
            assert!(matches!(result, held_flags::EndOutcome::Applied { item: Some(row), cleanup_warning: None } if row.cwd == project && row.worktree_removed));
            assert_eq!(std::fs::read_to_string(replacement).unwrap(), "keep replacement data");
        });
    }

    #[cfg(any(feature = "serve", feature = "desktop"))]
    #[test]
    fn held_archive_resumes_an_interrupted_cascade() {
        use super::*;
        in_disposable_home("tests::held_archive_resumes_an_interrupted_cascade", async {
            let home = store::get_home_app_dir().await.unwrap();
            let path = home.to_str().unwrap();
            let sink = Sink::new(|_, _| {});
            let mut created = String::new();
            for id in ["root", "hidden", "reopened"] {
                let parent = (id != "root").then_some("root");
                let row = session_row(id, path, parent);
                if parent.is_none() {
                    created = row.created.clone();
                }
                store::append_session_index_item(row).await.unwrap();
                notify::set_chat_notify(id.into(), Some(notify::ChatMode::Muted), None, None, sink.clone()).await.unwrap();
            }

            let guards = [session_processes::lock("hidden").await, session_processes::lock("reopened").await];
            let index = home.join("sessions/index.json");
            let saved = index.with_extension("saved");
            let (corrupted, wait) = tokio::sync::oneshot::channel();
            let corrupted = std::sync::Mutex::new(Some(corrupted));
            let fault = Sink::new({
                let (index, saved) = (index.clone(), saved.clone());
                move |event, _| {
                    if event == notify::NOTIFY_CHANGED {
                        if let Some(corrupted) = corrupted.lock().unwrap().take() {
                            std::fs::rename(&index, &saved).unwrap();
                            std::fs::write(&index, "[unfinished read").unwrap();
                            corrupted.send(()).unwrap();
                        }
                    }
                }
            });
            let request = uuid::Uuid::new_v4().to_string();
            let first = tokio::spawn({
                let (created, request) = (created.clone(), request.clone());
                async move { finish_held_session("root", &created, false, &request, None, None, None, false, fault).await }
            });
            tokio::time::timeout(std::time::Duration::from_secs(5), wait).await.unwrap().unwrap();
            drop(guards);
            assert!(first.await.unwrap().is_err());
            std::fs::rename(saved, index).unwrap();
            assert!(matches!(store::recorded_archive(&store::get_session_index_item("root").await.unwrap().unwrap(), &request).unwrap(), Some(store::ArchiveReceipt::Pending { targets, .. }) if targets.len() == 3));
            assert!(store::get_session_index_item("hidden").await.unwrap().unwrap().archived);
            assert!(notify::state().await.chats.iter().any(|c| c.chat == "hidden"));

            set_session_flags("reopened", Some(false), None, None, None, None, sink.clone()).await.unwrap();
            let result = finish_held_session("root", &created, false, &request, None, None, None, false, sink).await.unwrap();
            assert!(matches!(result, held_flags::EndOutcome::Applied { cleanup_warning: None, .. }));
            assert!(matches!(store::recorded_archive(&store::get_session_index_item("root").await.unwrap().unwrap(), &request).unwrap(), Some(store::ArchiveReceipt::Complete(_))));
            assert!(!store::get_session_index_item("reopened").await.unwrap().unwrap().archived);
            let settings = notify::state().await.chats;
            assert!(!settings.iter().any(|c| c.chat == "hidden"));
            assert!(settings.iter().any(|c| c.chat == "reopened"));
        });
    }

    #[cfg(all(target_os = "macos", any(feature = "serve", feature = "desktop")))]
    #[test]
    fn archive_rename_failure_preserves_a_dirty_child_and_its_links() {
        use super::*;
        in_disposable_home("tests::archive_rename_failure_preserves_a_dirty_child_and_its_links", async {
            let home = store::get_home_app_dir().await.unwrap();
            let project = home.join("fixture-repo");
            std::fs::create_dir(&project).unwrap();
            let git = |args: &[&str]| {
                let result = std::process::Command::new("git").current_dir(&project).args(args).output().unwrap();
                assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
            };
            git(&["init", "--quiet"]);
            git(&["-c", "user.name=Wain fixture", "-c", "user.email=fixture@example.test", "commit", "--quiet", "--allow-empty", "-m", "Fixture"]);
            let project = project.to_str().unwrap();
            let tree = store::worktree_path(project, "dirty-child");
            git(&["worktree", "add", "--quiet", "-b", "worktree-dirty-child", &tree]);
            let dirty_file = std::path::Path::new(&tree).join("unlanded.txt");
            std::fs::write(&dirty_file, "uncommitted work").unwrap();

            let root = session_row("parent", project, None);
            let mut child = session_row("dirty", project, Some("parent"));
            child.cwd = tree;
            child.worktree_name = Some("dirty-child".into());
            let transcripts = [store::get_session_path("parent").await.unwrap(), store::get_session_path("dirty").await.unwrap()];
            for path in &transcripts {
                std::fs::write(path, "fixture transcript").unwrap();
            }
            store::append_session_index_item(root.clone()).await.unwrap();
            store::append_session_index_item(child).await.unwrap();
            remote_reports::owe("dirty").await.unwrap();
            let index = home.join("sessions/index.json");
            let original = std::fs::read(&index).unwrap();
            let flags = |mode| {
                assert!(std::process::Command::new("/usr/bin/chflags").arg(mode).arg(&index).status().unwrap().success());
            };
            let sink = Sink::new(|_, _| {});
            let request = uuid::Uuid::new_v4().to_string();
            flags("uchg");
            let first = finish_held_session("parent", &root.created, false, &request, None, None, None, false, sink.clone()).await;
            flags("nouchg");
            assert!(matches!(first, Err(error) if error.0.to_string().contains("could not replace")));
            assert_eq!(std::fs::read(&index).unwrap(), original);
            assert!(remote_reports::owed("dirty").await);
            for path in &transcripts {
                assert_eq!(std::fs::read_to_string(path).unwrap(), "fixture transcript");
            }

            let retry = finish_held_session("parent", &root.created, false, &request, None, None, None, false, sink).await.unwrap();
            assert!(matches!(retry, held_flags::EndOutcome::Applied { item: Some(item), .. } if item.archived));
            let child = store::get_session_index_item("dirty").await.unwrap().unwrap();
            assert!(!child.archived && !child.hidden && child.parent_session_id.is_none());
            assert!(!remote_reports::owed("dirty").await);
            assert_eq!(std::fs::read_to_string(dirty_file).unwrap(), "uncommitted work");
            for path in transcripts {
                assert_eq!(std::fs::read_to_string(path).unwrap(), "fixture transcript");
            }
        });
    }

    #[cfg(any(feature = "serve", feature = "desktop"))]
    #[test]
    fn held_delete_cannot_follow_a_reopened_or_replaced_child() {
        use super::*;
        in_disposable_home("tests::held_delete_cannot_follow_a_reopened_or_replaced_child", async {
            let home = store::get_home_app_dir().await.unwrap();
            let path = home.to_str().unwrap();
            let sink = Sink::new(|_, _| {});
            for (root_id, child_id, replace) in [("a", "child-a", false), ("b", "child-b", true)] {
                let root = session_row(root_id, path, None);
                let mut child = session_row(child_id, path, Some(root_id));
                child.archived = true;
                store::append_session_index_item(root.clone()).await.unwrap();
                store::append_session_index_item(child.clone()).await.unwrap();
                let log = store::get_session_path(child_id).await.unwrap();
                std::fs::write(&log, "newer transcript").unwrap();
                let request = uuid::Uuid::new_v4().to_string();
                store::prepare_delete(root_id, false, Some(&request)).await.unwrap();
                if replace {
                    child.created = "2000-01-01T00:00:00Z".into();
                    store::append_session_index_item(child).await.unwrap();
                } else {
                    set_session_flags(child_id, Some(false), None, None, None, None, sink.clone()).await.unwrap();
                    set_session_flags(child_id, Some(true), None, None, None, None, sink.clone()).await.unwrap();
                }
                let retry = finish_held_session(root_id, &root.created, true, &request, None, None, None, false, sink.clone()).await.unwrap();
                assert!(matches!(retry, held_flags::EndOutcome::Refused { .. }));
                assert!(store::get_session_index_item(root_id).await.unwrap().is_some());
                let child = store::get_session_index_item(child_id).await.unwrap().unwrap();
                assert!(child.archived && child.hidden && child.parent_session_id.as_deref() == Some(root_id));
                assert_eq!(std::fs::read_to_string(log).unwrap(), "newer transcript");
            }
        });
    }

    #[cfg(any(feature = "serve", feature = "desktop"))]
    #[test]
    fn committed_delete_cleanup_skips_a_replacement_after_an_index_write() {
        use super::*;
        const TEST: &str = "tests::committed_delete_cleanup_skips_a_replacement_after_an_index_write";
        const COMMIT_ONLY: &str = "WAIN_TEST_DELETE_COMMIT_ONLY";
        const REQUEST: &str = "019a0000-0000-7000-8000-000000000001";
        in_disposable_home(TEST, async {
            let home = store::get_home_app_dir().await.unwrap();
            let dir = home.to_str().unwrap();
            let parent_log = store::get_session_path("parent").await.unwrap();
            let child_log = store::get_session_path("child").await.unwrap();
            let root = store::ArchiveTarget { id: "parent".into(), created: "2000-01-01T00:00:00Z".into() };
            if std::env::var_os(COMMIT_ONLY).is_some() {
                let mut parent = session_row("parent", dir, None);
                parent.created = root.created;
                parent.worktree_name = Some("fixture".into());
                store::append_session_index_item(parent).await.unwrap();
                store::append_session_index_item(session_row("child", dir, Some("parent"))).await.unwrap();
                std::fs::write(&parent_log, "old parent").unwrap();
                std::fs::write(&child_log, "old child").unwrap();
                let plan = store::prepare_delete("parent", false, Some(REQUEST)).await.unwrap().unwrap();
                store::commit_delete("parent", &plan, Some(REQUEST)).await.unwrap();
                // The owner loses the reply and exits before scheduling cleanup.
                std::process::exit(42);
            }
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", TEST]).env(COMMIT_ONLY, "1").status().unwrap();
            assert_eq!(status.code(), Some(42));
            assert!(home.join("sessions/delete-prepared.json").exists());
            let receipts = home.join("sessions/delete-receipts.json");
            std::fs::create_dir(&receipts).unwrap();
            let mut replacement = session_row("child", dir, None);
            replacement.created = "2001-01-01T00:00:00Z".into();
            store::append_session_index_item(replacement.clone()).await.unwrap();
            std::fs::write(&child_log, "replacement transcript").unwrap();
            let sink = Sink::new(|_, _| {});
            session::resume_delete_cleanup(root.clone(), sink.clone());
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                while parent_log.exists() {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            }).await.unwrap();
            let repeated = finish_held_session("parent", &root.created, true, REQUEST, None, None, None, false, sink.clone()).await.unwrap();
            let replay = serde_json::to_value(repeated).unwrap();
            assert_eq!(replay["status"], "applied");
            assert!(replay["cleanupWarning"].as_str().unwrap().contains("checkout ownership could not be verified"));
            assert!(store::delete_cleanups().await.unwrap().iter().any(|job| job.target == root));

            std::fs::remove_dir(receipts).unwrap();
            session::resume_delete_cleanup(root.clone(), sink.clone());
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                while !store::delete_cleanups().await.unwrap().is_empty() {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            }).await.unwrap();
            let repeated = finish_held_session("parent", &root.created, true, REQUEST, None, None, None, false, sink.clone()).await.unwrap();
            assert_eq!(serde_json::to_value(repeated).unwrap(), replay);
            for (created, request) in [
                (root.created.as_str(), "019a0000-0000-7000-8000-000000000002"),
                ("2002-01-01T00:00:00Z", REQUEST),
            ] {
                let wrong = finish_held_session("parent", created, true, request, None, None, None, false, sink.clone()).await.unwrap();
                assert!(matches!(wrong, held_flags::EndOutcome::Applied { cleanup_warning: None, .. }));
            }
            assert_eq!(std::fs::read_to_string(child_log).unwrap(), "replacement transcript");
            assert_eq!(store::get_session_index_item("child").await.unwrap().unwrap().created, replacement.created);
        });
    }

    #[cfg(any(feature = "serve", feature = "desktop"))]
    #[test]
    fn a_quiet_held_delete_replays_after_a_lost_reply_and_receipt_fault() {
        use super::*;
        const TEST: &str = "tests::a_quiet_held_delete_replays_after_a_lost_reply_and_receipt_fault";
        const COMMIT_ONLY: &str = "WAIN_TEST_QUIET_DELETE_COMMIT";
        const REQUEST: &str = "019a0000-0000-7000-8000-000000000003";
        const CREATED: &str = "2026-12-01T00:00:00Z";
        in_disposable_home(TEST, async {
            let home = store::get_home_app_dir().await.unwrap();
            if std::env::var_os(COMMIT_ONLY).is_some() {
                let mut row = session_row("quiet", home.to_str().unwrap(), None);
                row.created = CREATED.into();
                store::append_session_index_item(row).await.unwrap();
                let plan = store::prepare_delete("quiet", false, Some(REQUEST)).await.unwrap().unwrap();
                store::commit_delete("quiet", &plan, Some(REQUEST)).await.unwrap();
                std::process::exit(44);
            }
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", TEST]).env(COMMIT_ONLY, "1").status().unwrap();
            assert_eq!(status.code(), Some(44));

            let receipts = home.join("sessions/delete-receipts.json");
            std::fs::create_dir(&receipts).unwrap();
            let sink = Sink::new(|_, _| {});
            let replay = finish_held_session("quiet", CREATED, true, REQUEST, None, None, None, false, sink.clone()).await.unwrap();
            assert!(matches!(replay, held_flags::EndOutcome::Applied { cleanup_warning: None, .. }));
            assert!(store::get_session_index_item("quiet").await.unwrap().is_none());
            std::fs::remove_dir(&receipts).unwrap();

            let result = finish_held_session("quiet", CREATED, true, REQUEST, None, None, None, false, sink.clone()).await.unwrap();
            assert!(matches!(result, held_flags::EndOutcome::Applied { cleanup_warning: None, .. }));
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                while !store::delete_cleanups().await.unwrap().is_empty() {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            }).await.unwrap();
            let saved: serde_json::Value = store::read_json(&receipts).await.unwrap();
            assert_eq!(saved[0].get("request").and_then(serde_json::Value::as_str), Some(REQUEST));
            assert_eq!(saved[0].get("cleanup_warning"), Some(&serde_json::Value::Null));

            for broken in ["unreadable receipt archive", "[]"] {
                std::fs::write(&receipts, broken).unwrap();
                let replay = finish_held_session("quiet", CREATED, true, REQUEST, None, None, None, false, sink.clone()).await;
                assert!(matches!(replay, Err(error) if error.0.is::<store::CommittedDeleteReceiptPending>()));
            }
            std::fs::write(&receipts, "unreadable receipt archive").unwrap();
            let other_request = "019a0000-0000-7000-8000-000000000004";
            for (created, request) in [(CREATED, other_request), ("2026-12-02T00:00:00Z", REQUEST)] {
                let replay = finish_held_session("quiet", created, true, request, None, None, None, false, sink.clone()).await;
                assert!(matches!(replay, Err(error) if !error.0.is::<store::CommittedDeleteReceiptPending>()));
            }
            std::fs::write(receipts, serde_json::to_vec(&saved).unwrap()).unwrap();
            let result = finish_held_session("quiet", CREATED, true, REQUEST, None, None, None, false, sink).await.unwrap();
            assert!(matches!(result, held_flags::EndOutcome::Applied { cleanup_warning: None, .. }));
        });
    }

    #[cfg(any(feature = "serve", feature = "desktop"))]
    #[test]
    fn recovering_delete_cleanup_preserves_checkout_data_from_an_older_job() {
        use super::*;
        const TEST: &str = "tests::recovering_delete_cleanup_preserves_checkout_data_from_an_older_job";
        in_disposable_home(TEST, async {
            let home = store::get_home_app_dir().await.unwrap();
            let project = home.join("project");
            std::fs::create_dir(&project).unwrap();
            let run = |cwd: &std::path::Path, args: &[&str]| {
                let output = std::process::Command::new("git").current_dir(cwd)
                    .args(["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test"])
                    .args(args).output().unwrap();
                assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
                String::from_utf8(output.stdout).unwrap()
            };
            run(&project, &["init", "-q"]);
            run(&project, &["commit", "-qm", "Fixture", "--allow-empty"]);
            let project_str = project.to_str().unwrap();
            let checkout = git::create_worktree(project_str, "fixture", "HEAD").await.unwrap();
            let dir = std::path::Path::new(&checkout);
            let modified = dir.join("uncommitted.txt");
            let registration = std::fs::read(dir.join(".git")).unwrap();
            std::fs::write(&modified, "keep checkout data").unwrap();
            let mut row = session_row("disposable", &checkout, None);
            row.project_path = project_str.into();
            row.worktree_name = Some("fixture".into());
            let target = store::ArchiveTarget::from(&row);
            store::append_session_index_item(row).await.unwrap();
            let transcript = store::get_session_path(&target.id).await.unwrap();
            std::fs::write(&transcript, "disposable transcript").unwrap();
            let plan = store::prepare_delete(&target.id, false, None).await.unwrap().unwrap();
            store::commit_delete(&target.id, &plan, None).await.unwrap();
            store::delete_cleanups().await.unwrap();
            let path = home.join("sessions/delete-cleanup.json");
            std::fs::write(&path, serde_json::to_vec(&serde_json::json!({"disposable": {
                "root": target, "target": target, "worktree": {"project": project_str, "name": "fixture", "generation": {"older_schema": true}}
            }})).unwrap()).unwrap();

            session::resume_delete_cleanup(target, Sink::new(|_, _| {}));
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                while !store::delete_cleanups().await.unwrap().is_empty() {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            }).await.unwrap();

            assert!(!transcript.exists());
            assert_eq!(std::fs::read_to_string(modified).unwrap(), "keep checkout data");
            assert_eq!(std::fs::read(dir.join(".git")).unwrap(), registration);
            assert_eq!(run(dir, &["branch", "--show-current"]).trim(), "worktree-fixture");
        });
    }

    #[cfg(all(target_os = "macos", any(feature = "serve", feature = "desktop")))]
    #[test]
    fn failed_recording_removal_keeps_the_delete_job() {
        use super::*;
        in_disposable_home("tests::failed_recording_removal_keeps_the_delete_job", async {
            let home = store::get_home_app_dir().await.unwrap();
            let id = uuid::Uuid::new_v4().to_string();
            let item = session_row(&id, home.to_str().unwrap(), None);
            store::append_session_index_item(item.clone()).await.unwrap();
            let folder = headless::browser_dir().join("recordings").join(&id);
            std::fs::create_dir_all(&folder).unwrap();
            let recording = folder.join("fixture.mp4");
            std::fs::write(&recording, "recording fixture").unwrap();
            let flags = |mode| assert!(std::process::Command::new("/usr/bin/chflags").arg(mode).arg(&recording).status().unwrap().success());

            let sink = Sink::new(|_, _| {});
            flags("uchg");
            let first = finish_held_session(&id, &item.created, true, &uuid::Uuid::new_v4().to_string(), None, None, None, false, sink.clone()).await;
            let removal = headless::automation::delete_recordings(&id);
            let jobs = store::delete_cleanups().await.unwrap();
            let kept = recording.exists();
            flags("nouchg");
            assert!(matches!(first.unwrap(), held_flags::EndOutcome::Applied { .. }));
            assert!(removal.is_err());
            assert!(jobs.iter().any(|job| job.target.id == id));
            assert!(kept);

            session::resume_delete_cleanup(store::ArchiveTarget::from(&item), sink);
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                while !store::delete_cleanups().await.unwrap().is_empty() {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            }).await.unwrap();
            assert!(!folder.exists());
        });
    }

    #[cfg(all(target_os = "macos", any(feature = "serve", feature = "desktop")))]
    #[test]
    fn delete_adoption_survives_a_failed_tracking_write() {
        use super::*;
        in_disposable_home("tests::delete_adoption_survives_a_failed_tracking_write", async {
            let home = store::get_home_app_dir().await.unwrap();
            let dir = home.to_str().unwrap();
            let above = session_row("bot", dir, None);
            let middle = session_row("middle", dir, Some("bot"));
            let parent = session_row("parent", dir, Some("middle"));
            store::append_session_index_item(above.clone()).await.unwrap();
            store::append_session_index_item(middle.clone()).await.unwrap();
            store::append_session_index_item(parent).await.unwrap();
            let _lifecycle = session_processes::lock("parent").await;
            let tracking = home.join("remote-tasks.json");
            std::fs::write(&tracking, r#"[{"machine":"paired","child":"remote-child","parent":"parent"}]"#).unwrap();
            let plan = store::prepare_delete("parent", true, None).await.unwrap().unwrap();
            store::commit_delete("parent", &plan, None).await.unwrap();
            let job = store::delete_cleanups().await.unwrap().pop().unwrap();
            let destination = job.adopt_to.as_ref().unwrap();
            assert_eq!(*destination, store::ArchiveTarget::from(&middle));
            let flags = |mode| assert!(std::process::Command::new("/usr/bin/chflags").arg(mode).arg(&tracking).status().unwrap().success());

            flags("uchg");
            let failed = remote_reports::adopt_deleted_locked(&job.target).await;
            assert!(failed.is_err());
            assert_eq!(remote_reports::parent_of("remote-child").await.as_deref(), Some("parent"));
            assert!(store::delete_cleanups().await.unwrap().iter().any(|persisted| persisted.adopt_to.as_ref() == Some(destination)));

            let plan = store::prepare_delete("middle", true, None).await.unwrap().unwrap();
            store::commit_delete("middle", &plan, None).await.unwrap();
            let mut restored = middle.clone();
            restored.created = "2026-12-08T00:00:00.123Z".into();
            restored.parent_session_id = None;
            store::append_session_index_item(restored.clone()).await.unwrap();
            let plan = store::prepare_delete("middle", true, None).await.unwrap().unwrap();
            store::commit_delete("middle", &plan, None).await.unwrap();
            let jobs = store::delete_cleanups().await.unwrap();
            assert!(jobs.iter().any(|job| job.target == store::ArchiveTarget::from(&restored) && job.adopt_to.is_none()));
            assert!(jobs.iter().any(|job| job.target == store::ArchiveTarget::from(&middle) && job.adopt_to == Some(store::ArchiveTarget::from(&above))));
            store::complete_delete_cleanup(&store::ArchiveTarget::from(&restored)).await.unwrap();
            assert!(store::delete_cleanups().await.unwrap().iter().any(|job| job.adopt_to.as_ref() == Some(destination)));
            store::complete_delete_cleanup(&store::ArchiveTarget::from(&middle)).await.unwrap();
            let jobs = store::delete_cleanups().await.unwrap();
            assert_eq!(jobs.len(), 1);
            assert_eq!(jobs[0].adopt_to, Some(store::ArchiveTarget::from(&above)));

            flags("nouchg");
            remote_reports::adopt_deleted_locked(&job.target).await.unwrap();
            remote_reports::adopt_deleted_locked(&job.target).await.unwrap();
            assert_eq!(remote_reports::parent_of("remote-child").await.as_deref(), Some("bot"));
        });
    }

    #[cfg(any(feature = "serve", feature = "desktop"))]
    #[test]
    fn known_report_routes_advance_when_a_legacy_link_is_ambiguous() {
        use super::*;
        in_disposable_home("tests::known_report_routes_advance_when_a_legacy_link_is_ambiguous", async {
            let home = store::get_home_app_dir().await.unwrap();
            let dir = home.to_str().unwrap();
            let bot = session_row("bot", dir, None);
            let original = session_row("parent", dir, Some("bot"));
            store::append_session_index_item(bot.clone()).await.unwrap();
            store::append_session_index_item(original.clone()).await.unwrap();
            let _lifecycle = session_processes::lock("parent").await;
            let plan = store::prepare_delete("parent", true, None).await.unwrap().unwrap();
            store::commit_delete("parent", &plan, None).await.unwrap();
            let mut replacement = original.clone();
            replacement.created = "2026-12-08T00:00:00.123Z".into();
            store::append_session_index_item(replacement.clone()).await.unwrap();
            let tracking = home.join("remote-tasks.json");
            let links = serde_json::json!([
                {"machine":"paired", "child":"exact", "parent":"parent", "parentCreated":original.created},
                {"machine":"paired", "child":"legacy", "parent":"parent"},
                {"machine":"paired", "child":"replacement", "parent":"parent", "parentCreated":replacement.created},
            ]);
            std::fs::write(&tracking, serde_json::to_vec(&links).unwrap()).unwrap();
            let from = store::ArchiveTarget::from(&original);

            assert!(!remote_reports::adopt_deleted_locked(&from).await.unwrap());
            let updated: serde_json::Value = store::read_json(&tracking).await.unwrap();
            assert_eq!(updated[0]["parent"], "bot");
            assert_eq!(updated[0]["parentCreated"], bot.created);
            assert_eq!(updated[1], links[1]);
            assert_eq!(updated[2], links[2]);
            assert!(store::delete_cleanups().await.unwrap().iter().any(|job| job.target == from));
        });
    }

    #[cfg(all(target_os = "macos", any(feature = "serve", feature = "desktop")))]
    #[test]
    fn stale_outbox_cannot_send_a_report_after_an_archive_detachment() {
        use super::*;
        in_disposable_home("tests::stale_outbox_cannot_send_a_report_after_an_archive_detachment", async {
            let home = store::get_home_app_dir().await.unwrap();
            let dir = home.to_str().unwrap();
            let outbox = home.join("parent-reports.json");
            for (parent, child, held) in [("local", "local-child", false), ("held", "held-child", true)] {
                let root = session_row(parent, dir, None);
                let row = session_row(child, dir, Some(parent));
                store::append_session_index_item(root).await.unwrap();
                store::append_session_index_item(row.clone()).await.unwrap();
                remote_reports::owe(child).await.unwrap();
                remote_reports::keep(child, parent, "Fixture", "queued report".into()).await.unwrap();
                let flags = |mode| assert!(std::process::Command::new("/usr/bin/chflags").arg(mode).arg(&outbox).status().unwrap().success());
                let request = held.then(|| uuid::Uuid::new_v4().to_string());
                let target = store::ArchiveTarget::from(&row);
                flags("uchg");
                let write = store::write_session_flags(parent, Some(true), None, None, None,
                    store::FlagCascade::Hidden(vec![target.clone()]), request.as_deref().map(|id| store::ArchiveRequest { id, remove_worktree: false }), None).await.unwrap().unwrap();
                let failed = finish_archive_detachments(&write.detached).await;
                let response = remote_reports::take(vec![child.into()], vec![], vec![], false, false).await;
                flags("nouchg");
                assert!(failed.is_err());
                let response = response.unwrap();
                assert!(response.reports.is_empty());
                assert_eq!(response.gone, [child]);
                assert!(std::fs::read_to_string(&outbox).unwrap().contains("queued report"));
                assert_eq!(store::pending_report_detachments().await.unwrap(), [target.clone()]);
                store::finish_report_detachment(&target).await.unwrap();
                assert!(store::pending_report_detachments().await.unwrap().is_empty());
                assert!(!std::fs::read_to_string(&outbox).unwrap().contains("queued report"));
            }
        });
    }

    /// The line lands after the PR's header, and says how this tree pushes.
    #[test]
    fn the_push_line_follows_the_header() {
        let prompt = "Pull request #7 \"Fix\" — url\nBranch fix into main.\n\n`gh pr view 7 --comments` has the rest.\n\nDo it.";
        let own = with_push_line(prompt, "fix", "upstream", false);
        assert!(own.starts_with("Pull request #7"));
        assert!(own.contains("into main.\n\nThis tree is on fix, the pull request's own branch."));
        assert!(own.ends_with("Do it."));

        let detached = with_push_line(prompt, "fix", "upstream", true);
        assert!(detached.contains("`git push upstream HEAD:fix`"), "{detached}");
        assert!(!detached.contains("This tree is on fix"));
    }

    /// Takes about `levels` × 32 KiB of stack: each frame's array stays alive
    /// across the call below it.
    #[cfg(debug_assertions)]
    fn deep(levels: usize) -> u8 {
        let frame = [levels as u8; 32 << 10];
        let below = if levels == 0 { 0 } else { deep(levels - 1) };
        below ^ std::hint::black_box(&frame)[0]
    }

    /// A debug build's workers have room past tokio's default 2 MiB, which the
    /// socket's dispatchers alone come close to when creating a session (#315).
    #[cfg(debug_assertions)]
    #[test]
    fn a_debug_runtime_gives_its_workers_room_past_tokios_default_stack() {
        let three_mib = 96;
        // Spawned, so it runs on a worker rather than the test's own thread.
        let ran = super::runtime().block_on(async { tokio::spawn(async move { deep(three_mib) }).await });
        assert!(ran.is_ok());
    }
}

