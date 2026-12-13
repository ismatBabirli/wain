//! Other machines a Wain server reaches for `wain --machine`, in every server
//! — a Linux `wain-serve`, a headless Mac, the Mac app's own background one
//! (#760). The list is `servers.json` beside this server's sessions, tokens in
//! `credentials.json` under `server:<id>`. Trust is per token: a machine
//! reaches whatever it was handed a token for, in either direction.
//!
//! A link is made per call — one socket, one request, closed — so nothing here
//! reconnects or pings. An SSH machine's login is the slow part and is kept
//! while `ssh` lives. The Mac app holds live connections of its own over the
//! same file for its screens ([`crate::servers`]); on a Mac the file has one
//! writer at a time, the app while it is open.

use crate::{ssh, store};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::Duration,
};
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, protocol::WebSocketConfig, Message};

/// How long a probe or a reconnect may take to be admitted.
pub const ADMIT: Duration = Duration::from_secs(5);

/// A forwarded `wain session new` makes a worktree and spawns an agent before
/// it answers.
const CALL: Duration = Duration::from_secs(120);

/// What asking every machine at once gives each: a cold SSH login included,
/// so a typo'd session id or a dead machine costs this and no more.
pub const SWEEP: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Saved {
    pub id: String,
    pub name: String,
    /// Empty for an SSH server, whose address is a port forwarded per connect.
    /// Always written: a build from before SSH requires it, and one entry it
    /// cannot parse is the whole list gone.
    #[serde(default)]
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh: Option<ssh::Target>,
    /// The reader turned the connection off; the row stays.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub off: bool,
    /// The server takes beta releases, which also means stable ones. Its own,
    /// never the app's. A bool rather than a channel enum: a value an older
    /// build cannot spell fails the line, and one line is the whole list.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub beta: bool,
    /// A release the reader chose to ignore. Only that one: a newer release
    /// is offered again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ignored: Option<String>,
    /// The boat sandbox this machine is, once it has said and boat agreed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub boat: Option<BoatLink>,
    /// The Wain Cloud machine this is, by its sandbox id (#857). Listed by the
    /// control plane, never added by hand, and drawn as no row of its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cloud: Option<String>,
    /// The Wain Cloud machine this server is, by the control plane's own id,
    /// where this server added it: a bot's own machine (#258), or a task's a
    /// bot on Cloud started. Woken through the control plane when it doesn't
    /// answer, since a paused machine has no server to answer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cloud_machine: Option<String>,
    /// The `os` its last welcome said, so Settings draws the right machine
    /// while it is off or unreachable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub os: Option<String>,
    /// Fields a newer build wrote, carried back untouched — the index's own
    /// `unknown` bargain, since this file is rewritten whole too.
    #[serde(flatten)]
    pub unknown: serde_json::Map<String, Value>,
}

/// Which boat sandbox a saved machine is, and where its login last reached it.
/// The address is how an alias is known to still be this sandbox's: one that no
/// longer points there has been aimed elsewhere and is left alone.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BoatLink {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
}

impl Saved {
    /// What a reader typed to add it: the SSH line, else the address.
    pub fn address(&self) -> String {
        self.ssh.as_ref().map(ssh::Target::line).unwrap_or_else(|| self.url.clone())
    }

    /// The name it gets when the reader gives none.
    pub fn unnamed(&self) -> String {
        match &self.ssh {
            Some(target) => target.host().to_string(),
            None => default_name(&self.url),
        }
    }
}

pub fn credential_name(id: &str) -> String {
    format!("server:{id}")
}

async fn path() -> anyhow::Result<std::path::PathBuf> {
    Ok(store::get_home_app_dir().await?.join("servers.json"))
}

/// Serializes `servers.json` rewrites, like every other whole-file write here.
static SAVE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// The saved list, read fresh: the Mac app may have changed it since.
pub async fn load() -> Vec<Saved> {
    try_load().await.unwrap_or_else(|e| {
        eprintln!("[servers read err] {e:#}");
        Vec::new()
    })
}

/// [`load`], telling a file that failed to read from one that lists none.
pub async fn try_load() -> anyhow::Result<Vec<Saved>> {
    store::read_json(&path().await?).await
}

pub async fn save(list: &[Saved]) -> Result<(), String> {
    let _guard = SAVE.lock().await;
    write(list).await
}

/// What every client hears after this server rewrites `servers.json` itself.
/// The Mac app reloads its list on it from its own server.
pub const SERVERS_WRITTEN: &str = "servers_written";

/// The server's own write, made only while no app is connected to it. One
/// that connected meanwhile read its list before this landed, so it is told
/// to read again; [`crate::serve`] tells every app that connects the same.
async fn write(list: &[Saved]) -> Result<(), String> {
    let path = path().await.map_err(|e| e.to_string())?;
    let body = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    store::write_atomic(&path, body).await.map_err(|e| format!("{e:#}"))?;
    tokio::spawn(crate::serve::host_call("reload_servers", Value::Null));
    // Broadcast too: an app connected but not answering as host — its turn
    // taken by a connection now gone — hears this alone.
    crate::serve::HUB.publish(SERVERS_WRITTEN, &Value::Null);
    tokio::spawn(announce_sharing());
    Ok(())
}

/// What `share_machines` answers and `machines_shared` carries: whether this
/// server shares its machines (#847), and which a client holding its token
/// reaches through it, by id and name. Off, those are the machines holding a
/// task of one of this server's bots (#53): the bot reaches them already, so
/// its reader gains no reach, and a client following this list is how the
/// bot's Tasks tab finds a task one hop further away.
pub async fn sharing() -> Value {
    let on = crate::settings::read().await.share_machines;
    let machines: Vec<Value> = relayed(on).await.iter().map(shared_entry).collect();
    json!({ "on": on, "machines": machines })
}

/// One machine as [`sharing`] lists it. `cloud` is its Wain Cloud machine's
/// id either way it was added, and `bot` marks a bot's own (#258), which a
/// phone draws as that bot's machine and never offers for a task.
fn shared_entry(s: &Saved) -> Value {
    let cloud = s.cloud.as_ref().or(s.cloud_machine.as_ref());
    let mut entry = json!({ "id": s.id, "name": s.name, "cloud": cloud });
    if s.cloud_machine.is_some() {
        entry["bot"] = json!(true);
    }
    entry
}

/// The machines a client reaches through this server, with sharing `on` or off.
async fn relayed(on: bool) -> Vec<Saved> {
    let tasks = match on {
        true => Default::default(),
        false => crate::remote_reports::tracked_machines().await,
    };
    relayable(load().await, on, &tasks)
}

/// [`relayed`]'s rule on a list in hand: every machine on with sharing on,
/// else the ones in `tasks`, and never one turned off. A Wain Cloud machine
/// always, a task's or a bot's own: it is the signed-in user's, which their
/// phone reaches through this server whatever sharing says (#256, #258).
fn relayable(list: Vec<Saved>, on: bool, tasks: &std::collections::HashSet<String>) -> Vec<Saved> {
    list.into_iter()
        .filter(|s| !s.off && (on || tasks.contains(&s.id) || s.cloud.is_some() || s.cloud_machine.is_some()))
        .collect()
}

/// The switch on Settings → Servers and `wain machine share`.
pub async fn set_sharing(on: bool) -> Result<Value, String> {
    crate::settings::update(|s| s.share_machines = on).await.map_err(|e| format!("{e:#}"))?;
    announce_sharing().await;
    Ok(sharing().await)
}

/// Tells every client what is shared now: after the switch, a list write, or a
/// bot's task landing on a machine or leaving its last one. The Mac app's own
/// list writes have no hub to tell, so a phone catches those up on its next connect.
pub async fn announce_sharing() {
    crate::serve::HUB.publish("machines_shared", &sharing().await);
    SHARING_MOVED.notify_waiters();
}

/// Woken on every change to what is shared, so a live relay can stop at once.
pub static SHARING_MOVED: tokio::sync::Notify = tokio::sync::Notify::const_new();

/// Whether `id` is shared still: [`sharing`] lists it.
pub async fn still_shared(id: &str) -> bool {
    shared(id).await.is_ok()
}

/// A machine [`sharing`] lists, by id.
async fn shared(id: &str) -> Result<Saved, String> {
    let on = crate::settings::read().await.share_machines;
    relayed(on).await.into_iter().find(|s| s.id == id).ok_or_else(|| match on {
        true => "this server shares no such machine".into(),
        false => "this server does not share its machines".into(),
    })
}

/// A socket to shared machine `id` that has said `hello` under that machine's
/// token and read nothing back, so its welcome or refusal reaches the client
/// the relay is for.
pub async fn relay(id: &str, mut hello: Value) -> Result<Socket, String> {
    let saved = shared(id).await?;
    let (url, token) = reach(&saved).await?;
    hello["token"] = token.into();
    let attempt = async {
        let (mut ws, _) = tokio_tungstenite::connect_async_with_config(&url, Some(socket_config()), true).await.map_err(|e| format!("could not reach {}: {e}", saved.name))?;
        ws.send(Message::text(hello.to_string())).await.map_err(|e| e.to_string())?;
        Ok(ws)
    };
    let opened = tokio::time::timeout(ADMIT, attempt).await.unwrap_or_else(|_| Err(format!("{} did not answer in time", saved.name)));
    if opened.is_err() {
        drop_login(&saved.id, &url);
    }
    opened
}

/// Where shared machine `id` serves `/file` and `/upload`, and its token.
pub async fn relay_http(id: &str) -> Result<(String, String), String> {
    http_reach(&shared(id).await?).await
}

/// Where `saved` serves `/file` and `/upload`, and its token.
pub async fn http_reach(saved: &Saved) -> Result<(String, String), String> {
    let (url, token) = reach(saved).await?;
    let base = match url.strip_prefix("wss://") {
        Some(rest) => format!("https://{rest}"),
        None => url.replacen("ws://", "http://", 1),
    };
    Ok((base, token))
}

/// Spelled the way a reader types it — `host:port`, `http://…`, `ws://…`, or
/// a tunnel's `https://…`/`wss://…` — and answered as the URL the socket opens.
pub fn normalize(url: &str) -> Result<String, String> {
    let url = url.trim().trim_end_matches('/');
    let url = if let Some(rest) = url.strip_prefix("http://") {
        format!("ws://{rest}")
    } else if let Some(rest) = url.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if url.starts_with("ws://") || url.starts_with("wss://") {
        url.to_string()
    } else {
        format!("ws://{url}")
    };
    let request = url.as_str().into_client_request().map_err(|e| format!("not an address: {e}"))?;
    if request.uri().host().is_none() {
        return Err("not an address: no host".into());
    }
    Ok(url)
}

/// The host, which is what a reader would call it if asked.
pub fn default_name(url: &str) -> String {
    url.into_client_request()
        .ok()
        .and_then(|r| r.uri().host().map(str::to_string))
        .unwrap_or_else(|| url.to_string())
}

/// A frame may run as large as a message. A server from before #204 sends a
/// whole transcript read as one frame, and past tungstenite's 16MiB frame cap
/// the socket dropped, and dropped again on every retry.
fn socket_config() -> WebSocketConfig {
    let config = WebSocketConfig::default();
    config.max_frame_size(config.max_message_size)
}

pub type Socket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// The server's first frame once admitted: its core version, the CLI release
/// it shipped in, and whether an update already landed on disk that it is not
/// running yet. A server from before sends none of them.
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
pub struct Welcome {
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub release: Option<String>,
    #[serde(default)]
    pub stale: bool,
    /// `std::env::consts::OS` on the server.
    #[serde(default)]
    pub os: Option<String>,
    /// The server took a hello's `forward`. One from before reads that hello as
    /// an ordinary client's and says nothing of it.
    #[serde(default)]
    pub forwarding: bool,
    /// The server takes a phone's dictation now. Always true from Wain.app's
    /// own server; from a `wain-serve`, only once a model is ready (#137).
    #[serde(default)]
    pub dictation: bool,
    /// The server runs a model and answers the transcription commands, model
    /// or not. Absent from a server older than #137.
    #[serde(default)]
    pub transcription: bool,
    /// Wain.app's own server, said outright. Absent from one older than
    /// #137, which [`Welcome::is_mac_app`] reads off `dictation` instead.
    #[serde(default)]
    pub app: Option<bool>,
    #[serde(default)]
    pub dev: bool,
    /// The server streams its session browsers and lets a reader drive them
    /// (#168); its version of that wire. Absent from one older.
    #[serde(default, rename = "liveBrowser")]
    pub live_browser: Option<u32>,
    /// The server can place its bots in spaces.
    #[serde(default, rename = "botSpaces")]
    pub bot_spaces: Option<u32>,
    /// The server makes a bot from a template (`create_template_bot`, #192).
    /// Absent from one older, which answers that `unknown command`.
    #[serde(default, rename = "botTemplates")]
    pub bot_templates: Option<u32>,
    /// The server decides what needs the reader and sends `alert` for it
    /// (#224). Absent from one older, whose clients judge from status.
    #[serde(default)]
    pub alerts: Option<u32>,
    /// The owner can confirm cancellation for a superseded Archive.
    #[serde(default, rename = "archiveFences")]
    pub archive_fences: bool,
    /// Settlement verifies shutdown and preserves checkouts that cannot be safely removed.
    #[serde(default, rename = "verifiedSettlement")]
    pub verified_settlement: bool,
    /// [`crate::serve::server_id`] of the token that admitted it, the same
    /// through a relay as reached directly.
    #[serde(default)]
    pub identity: Option<String>,
    /// The public address this server currently serves at (`wss://…`), where
    /// Remote access has attached one (#423). Absent from an older server.
    #[serde(default, rename = "remoteAddress")]
    pub remote_address: Option<String>,
}

impl Welcome {
    /// Wain.app's server on another Mac: it follows that app's updater, so it
    /// is measured against app releases and has no `update_server`.
    ///
    /// `dictation` alone said so until a `wain-serve` could transcribe too;
    /// it still answers for a server that does not say `app`.
    pub fn is_mac_app(&self) -> bool {
        self.app.unwrap_or(self.dictation) && self.release.is_none() && !self.dev
    }
}

/// How `admit_with` opens a refusal: the server answered, so retrying cannot help.
pub const REFUSED: &str = "the server refused: ";

/// Connects and says `hello`. Answers the admitted socket, or why not.
pub async fn admit_with(url: &str, hello: Value) -> Result<(Socket, Welcome), String> {
    let attempt = async {
        // `true` is TCP_NODELAY: without it a small frame after another waits
        // for the server's delayed ACK, ~40ms.
        let (mut ws, _) = tokio_tungstenite::connect_async_with_config(url, Some(socket_config()), true)
            .await
            .map_err(|e| unreached(url, format!("could not reach {url}: {e}")))?;
        ws.send(Message::text(hello.to_string()))
            .await
            .map_err(|e| e.to_string())?;
        loop {
            match ws.next().await {
                Some(Ok(Message::Text(text))) => {
                    let frame: Value = serde_json::from_str(&text).unwrap_or_default();
                    return match frame.get("err").and_then(Value::as_str) {
                        Some(err) => Err(format!("{REFUSED}{err}")),
                        None => Ok((ws, serde_json::from_value(frame).unwrap_or_default())),
                    };
                }
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                Some(Err(e)) => return Err(e.to_string()),
                _ => return Err("the server closed the connection".to_string()),
            }
        }
    };
    tokio::time::timeout(ADMIT, attempt)
        .await
        .unwrap_or_else(|_| Err(unreached(url, format!("{url} did not answer in time"))))
}

/// A tailnet address answers nobody off the tailnet, and its server has no
/// other way in by choice, so that is the whole of what to say.
fn unreached(url: &str, otherwise: String) -> String {
    let host = url.split("://").nth(1).unwrap_or(url).split(['/', ':']).next().unwrap_or_default();
    if host.ends_with(".ts.net") {
        "Only reachable over Tailscale. Turn Tailscale on here and it connects.".into()
    } else {
        otherwise
    }
}

/// SSH logins kept up between calls, by machine id. Dropping one kills `ssh`.
static TUNNELS: LazyLock<Mutex<HashMap<String, ssh::Tunnel>>> = LazyLock::new(Default::default);

/// Held across a login, per machine, so two calls at once share one rather
/// than the second replacing — and killing — the tunnel the first is using.
/// Per machine, or asking every machine at once logs into them in turn.
static OPENING: LazyLock<Mutex<HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(Default::default);

fn tunnels() -> std::sync::MutexGuard<'static, HashMap<String, ssh::Tunnel>> {
    TUNNELS.lock().unwrap_or_else(|e| e.into_inner())
}

fn opening(id: &str) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    OPENING.lock().unwrap_or_else(|e| e.into_inner()).entry(id.to_string()).or_default().clone()
}

/// Drops `id`'s kept login, after any login still opening for it, so one
/// finishing late cannot put itself back.
async fn forget(id: &str) {
    let opening = opening(id);
    let _opening = opening.lock().await;
    tunnels().remove(id);
}

/// A live tunnel's address and token.
fn kept(id: &str) -> Option<(String, String)> {
    let mut tunnels = tunnels();
    let tunnel = tunnels.get_mut(id)?;
    match tunnel.alive() {
        true => Some((format!("ws://127.0.0.1:{}", tunnel.port), tunnel.token.clone())),
        false => {
            tunnels.remove(id);
            None
        }
    }
}

/// Where `saved` answers and the token it takes, logging in first for an SSH
/// machine. One whose login fails still answers at the Remote access address
/// its last login read, where it had one.
async fn reach(saved: &Saved) -> Result<(String, String), String> {
    let token = crate::issues::credential(&credential_name(&saved.id)).await.unwrap_or_default();
    let Some(target) = &saved.ssh else {
        return Ok((saved.url.clone(), token));
    };
    let opening = opening(&saved.id);
    let _opening = opening.lock().await;
    if let Some(reach) = kept(&saved.id) {
        return Ok(reach);
    }
    match ssh::open(target, |_| {}).await {
        Ok(tunnel) => {
            let reach = (format!("ws://127.0.0.1:{}", tunnel.port), tunnel.token.clone());
            // Removed or turned off while this logged in: used once, not kept.
            if load().await.iter().any(|s| s.id == saved.id && !s.off) {
                tunnels().insert(saved.id.clone(), tunnel);
            } else {
                tokio::spawn(async move {
                    tokio::time::sleep(CALL).await;
                    drop(tunnel);
                });
            }
            Ok(reach)
        }
        Err(_) if !saved.url.is_empty() => Ok((saved.url.clone(), token)),
        Err(failure) => Err(explain(failure, &target.line())),
    }
}

/// A failed login as words, since nothing here draws a fix as a control.
/// Trusting a host key stays a person's decision, made in their own `ssh`,
/// never on an agent's say-so.
pub fn explain(failure: ssh::Failure, login: &str) -> String {
    let message = failure.message;
    match failure.fix {
        Some(ssh::Fix::Copy { command }) => format!("{message}\n  {command}"),
        Some(ssh::Fix::TrustHost { key_type, fingerprint, .. }) => format!(
            "{message} Its {key_type} key is {fingerprint}. If that is right, run `{login}` once in a \
             terminal to trust it, then add it again."
        ),
        Some(ssh::Fix::Install) if cfg!(feature = "desktop") => {
            format!("{message} Add it from the app's Settings → Servers, which can install it.")
        }
        Some(ssh::Fix::Install) => {
            format!("{message} Install it there first: curl -fsSL https://www.wainhq.com/install.sh | sh")
        }
        // A reconnect's fix, never an add's; the sentence already says it.
        Some(ssh::Fix::NewAddress) | None => message,
    }
}

async fn admit(url: &str, token: &str) -> Result<(Socket, Welcome), String> {
    admit_with(url, json!({ "v": crate::serve::PROTOCOL, "token": token })).await
}

/// An admitted socket to `saved`. A kept login the server refuses — its token
/// moved, its forward died with a dropped link or a restart there — is dropped
/// and logged into afresh at once: failing the call instead made every machine
/// read as holding nothing to a bare id's sweep after a laptop woke. With
/// `private`, an address that would carry the call in the clear is refused.
async fn connect(saved: &Saved, private: bool) -> Result<Socket, String> {
    connect_with_welcome(saved, private).await.map(|(ws, _)| ws)
}

async fn connect_with_welcome(saved: &Saved, private: bool) -> Result<(Socket, Welcome), String> {
    let was_kept = saved.ssh.is_some() && kept(&saved.id).is_some();
    let (url, token) = reach(saved).await?;
    // Checked on each address about to be used, not one read earlier: a login
    // that fails between the two falls back to another.
    refuse_plain(private, &url)?;
    match admit(&url, &token).await {
        Ok(admitted) => Ok(admitted),
        // Paused, as a Cloud machine is after ten idle minutes: woken, then
        // admitted wherever it answers.
        Err(e) if saved.cloud_machine.is_some() => wake_cloud(saved, &token, private).await.map_err(|woke| format!("{e} ({woke})")),
        Err(e) => {
            drop_login(&saved.id, &url);
            if !was_kept {
                return Err(e);
            }
            let (url, token) = reach(saved).await?;
            refuse_plain(private, &url)?;
            admit(&url, &token).await.inspect_err(|_| drop_login(&saved.id, &url))
        }
    }
}

/// Wakes a Cloud machine this server added through the control plane, and
/// admits once it answers. An address the wake moved is kept.
async fn wake_cloud(saved: &Saved, token: &str, private: bool) -> Result<(Socket, Welcome), String> {
    let id = saved.cloud_machine.as_deref().unwrap_or_default();
    let machine = crate::wain_cloud::ready(crate::wain_cloud::wake(id).await?).await?;
    let url = machine.url.unwrap_or_default();
    refuse_plain(private, &url)?;
    if url != saved.url {
        let _guard = SAVE.lock().await;
        let mut list = load().await;
        if let Some(row) = list.iter_mut().find(|s| s.id == saved.id) {
            row.url = url.clone();
            write(&list).await?;
        }
    }
    admit(&url, token).await
}

/// Rechecks the handshake after an older owner definitively refused cancellation.
pub(crate) async fn archive_fence_supported(saved: &Saved) -> Result<bool, String> {
    let (_, welcome) = connect_with_welcome(saved, false).await?;
    Ok(welcome.archive_fences)
}

/// Wakes the Cloud machine this server added as `cloud_machine` (#258), for a
/// phone's send to a paused bot, once it admits.
pub async fn wake_added(cloud_machine: &str) -> Result<(), String> {
    let saved = load()
        .await
        .into_iter()
        .find(|s| s.cloud_machine.as_deref() == Some(cloud_machine))
        .ok_or("Wain Cloud no longer has that machine.")?;
    let (_, token) = reach(&saved).await?;
    wake_cloud(&saved, &token, false).await.map(drop)
}

/// Whether `token` admits a client at `url`: a Cloud machine's server is up.
pub async fn admit_token(url: &str, token: &str) -> Result<(), String> {
    admit(url, token).await.map(|(ws, _)| drop(ws))
}

/// Verifies that the published endpoint reaches the exact Cloud provider machine.
pub(crate) async fn admit_cloud_owner(url: &str, token: &str, provider_id: &str) -> Result<(), String> {
    let (mut ws, _) = admit(url, token).await?;
    let result = command_on(&mut ws, "Wain Cloud", "cloud_retirement_provider", json!({})).await;
    ws.close(None).await.ok();
    if result.map_err(CallError::message)?.as_str() == Some(provider_id) {
        Ok(())
    } else {
        Err("The Cloud endpoint answered for a different machine.".into())
    }
}

/// Saves a Cloud machine this server made, admitted already: a bot's own
/// (#258), or a task's a bot on Cloud started. Named `name`, numbered where
/// another machine has it, since `--machine` picks by name.
pub async fn add_cloud(name: &str, url: String, token: &str, cloud_machine: &str) -> Result<Saved, String> {
    let _guard = SAVE.lock().await;
    let mut list = load().await;
    let taken = |n: &str| list.iter().any(|s| s.name == n);
    let name = std::iter::once(name.to_string())
        .chain((2..).map(|n| format!("{name} {n}")))
        .find(|n| !taken(n))
        .expect("an unbounded count finds a free name");
    let saved = Saved {
        id: uuid::Uuid::new_v4().simple().to_string()[..8].to_string(),
        name,
        url,
        ssh: None,
        off: false,
        beta: false,
        ignored: None,
        boat: None,
        cloud: None,
        cloud_machine: Some(cloud_machine.to_string()),
        os: None,
        unknown: Default::default(),
    };
    crate::issues::set_credential(&credential_name(&saved.id), Some(token)).await?;
    list.push(saved.clone());
    write(&list).await?;
    Ok(saved)
}

fn refuse_plain(private: bool, url: &str) -> Result<(), String> {
    if private && !private_url(url) {
        return Err(format!("it is reached over unencrypted {url}, so no secret goes there. Reach it over SSH or a wss:// address."));
    }
    Ok(())
}

/// Drops `id`'s kept login if it is the one at `url` — only the login that
/// failed, since a retry may have replaced it with a working one meanwhile.
fn drop_login(id: &str, url: &str) {
    let mut tunnels = tunnels();
    if tunnels.get(id).is_some_and(|t| format!("ws://127.0.0.1:{}", t.port) == url) {
        tunnels.remove(id);
    }
}

/// Runs serve command `cmd` on `saved`: connect, ask, close.
pub async fn call(saved: &Saved, cmd: &str, args: Value) -> Result<Value, String> {
    call_checked(saved, cmd, args).await.map_err(CallError::message)
}

/// [`call`], refused where the link would carry `args` in the clear: a
/// `ws://` address off this host. Loopback covers an SSH login's forward.
pub async fn call_private(saved: &Saved, cmd: &str, args: Value) -> Result<Value, String> {
    call_on(saved, cmd, args, true, false).await.map_err(CallError::message)
}

/// An answered command can be rejected even when its host is reachable.
pub(crate) enum CallError {
    Connection(String),
    Refused(String),
    Unsupported(String),
}

impl CallError {
    /// The original failure message for callers that only display it.
    pub(crate) fn message(self) -> String {
        match self {
            Self::Connection(message) | Self::Refused(message) | Self::Unsupported(message) => message,
        }
    }
}

/// Runs a command while preserving the difference between a reply and a disconnect.
pub(crate) async fn call_checked(saved: &Saved, cmd: &str, args: Value) -> Result<Value, CallError> {
    call_on(saved, cmd, args, false, false).await
}

/// Verifies support on the socket that will carry the settlement.
pub(crate) async fn call_verified_settlement(saved: &Saved, args: Value) -> Result<Value, String> {
    call_on(saved, "orchestrate", args, false, true).await.map_err(CallError::message)
}

/// `wss://`, or `ws://` to this host alone.
pub(crate) fn private_url(url: &str) -> bool {
    if url.starts_with("wss://") {
        return true;
    }
    let Some(rest) = url.strip_prefix("ws://") else { return false };
    let host = rest.split('/').next().unwrap_or_default();
    let host = host.rsplit_once(':').map_or(host, |(h, _)| h);
    matches!(host, "127.0.0.1" | "localhost" | "[::1]")
}

async fn call_on(saved: &Saved, cmd: &str, args: Value, private: bool, require_verified_settlement: bool) -> Result<Value, CallError> {
    let (mut ws, welcome) = connect_with_welcome(saved, private).await.map_err(|error| {
        let message = format!("{}: {error}", saved.name);
        if error.starts_with(REFUSED) {
            CallError::Refused(message)
        } else {
            CallError::Connection(message)
        }
    })?;
    if require_verified_settlement && !welcome.verified_settlement {
        return Err(CallError::Unsupported("Update Wain on the task's owner before forwarding settlement.".into()));
    }
    let result = command_on(&mut ws, &saved.name, cmd, args).await;
    ws.close(None).await.ok();
    result
}

/// Reads the command reply on the socket that admitted this client.
async fn command_on(ws: &mut Socket, name: &str, cmd: &str, args: Value) -> Result<Value, CallError> {
    ws.send(Message::text(json!({ "id": 1, "cmd": cmd, "args": args }).to_string()))
        .await
        .map_err(|e| CallError::Connection(e.to_string()))?;
    // Events and the opening `live_state` frame come first and are not ours.
    let answer = async {
        while let Some(message) = ws.next().await {
            let Some(text) = crate::serve::frame_in(message.map_err(|e| CallError::Connection(e.to_string()))?) else { continue };
            let Ok(frame) = serde_json::from_str::<Value>(&text) else { continue };
            if frame.get("id") != Some(&json!(1)) {
                continue;
            }
            return match frame.get("err") {
                Some(err) => {
                    let message = err.as_str().map(str::to_string).unwrap_or_else(|| err.to_string());
                    if message == format!("unknown command {cmd}") {
                        Err(CallError::Unsupported(message))
                    } else {
                        Err(CallError::Refused(message))
                    }
                }
                None => Ok(frame.get("ok").cloned().unwrap_or(Value::Null)),
            };
        }
        Err(CallError::Connection(format!("{name} closed the connection before it answered")))
    };
    tokio::time::timeout(CALL, answer)
        .await
        .unwrap_or_else(|_| Err(CallError::Connection(format!("{name} did not answer in time"))))
}

/// By name, or by id where two machines share one. An id wins outright, or a
/// machine renamed to another's id would make the cure ambiguous too.
pub fn find(list: &[Saved], name: &str) -> Result<Saved, String> {
    if let Some(saved) = list.iter().find(|s| s.id == name) {
        return Ok(saved.clone());
    }
    let matches: Vec<_> = list.iter().filter(|s| s.name == name).collect();
    match matches.as_slice() {
        [] => Err(format!("no machine named {name} — `wain machine ls` lists them")),
        [one] => Ok((*one).clone()),
        many => Err(format!(
            "{} machines are named {name} — name one by id: {}",
            many.len(),
            many.iter().map(|s| s.id.as_str()).collect::<Vec<_>>().join(", ")
        )),
    }
}

/// A machine to send a request to, refusing one turned off.
pub async fn on(name: &str) -> Result<Saved, String> {
    let saved = find(&load().await, name)?;
    match saved.off {
        true => Err(format!("{} is turned off — `wain machine connect {}` turns it on", saved.name, saved.name)),
        false => Ok(saved),
    }
}

/// A machine as `wain machine` answers it.
pub struct Row {
    pub saved: Saved,
    /// `connected`, `disconnected` or `off`, the app's own words.
    pub status: &'static str,
    pub error: Option<String>,
}

/// Whether `saved` answers now. Nothing here holds a connection open, so
/// "connected" means it admitted us just now.
async fn probe(saved: Saved) -> Row {
    if saved.off {
        return Row { saved, status: "off", error: None };
    }
    match connect(&saved, false).await {
        Ok(mut ws) => {
            ws.close(None).await.ok();
            Row { saved, status: "connected", error: None }
        }
        Err(e) => Row { saved, status: "disconnected", error: Some(e) },
    }
}

/// Every machine, each asked at once whether it answers.
pub async fn list() -> Vec<Row> {
    futures_util::future::join_all(load().await.into_iter().map(probe)).await
}

/// Sessions this server can message on other machines, for the `&` picker of a
/// session running here. Ids rather than machines, since this server and the
/// app each have their own name and id for one machine. One that fails to
/// answer reaches nothing: a tag on it would fail too.
pub async fn reachable_sessions() -> Vec<String> {
    let list: Vec<_> = load().await.into_iter().filter(|m| !m.off).collect();
    let asks = list
        .iter()
        .map(|m| tokio::time::timeout(SWEEP, call(m, "list_session_index_items", json!({ "archived": false }))));
    futures_util::future::join_all(asks)
        .await
        .into_iter()
        .filter_map(|answer| answer.ok()?.ok())
        .flat_map(session_ids)
        .collect()
}

fn session_ids(rows: Value) -> Vec<String> {
    let Value::Array(rows) = rows else { return Vec::new() };
    rows.iter().filter_map(|row| Some(row["sessionId"].as_str()?.to_string())).collect()
}

/// A name is how `--machine` picks one, so two may not share it. `except` is
/// the machine being renamed or re-added, which may keep its own.
fn refuse_taken(list: &[Saved], name: &str, except: Option<&str>) -> Result<(), String> {
    match list.iter().any(|s| Some(s.id.as_str()) != except && s.name == name) {
        true => Err(format!("another machine is already named {name} — pick another name")),
        false => Ok(()),
    }
}

/// Adds a machine by address and token, or by SSH login where `token` is
/// `None`. It must admit us first; only a machine that did is saved.
pub async fn add(name: String, address: String, token: Option<String>) -> Result<Row, String> {
    let name = Some(name.trim().to_string()).filter(|n| !n.is_empty());
    // A fresh login, which replaces any kept one once the row is saved.
    let mut fresh = None;
    let (mut saved, token) = match token {
        Some(token) => {
            let url = normalize(&address)?;
            let token = token.trim().to_string();
            if token.is_empty() {
                return Err("a token is required — it is in the server's serve-token file".into());
            }
            admit(&url, &token).await?.0.close(None).await.ok();
            let saved = Saved {
                id: String::new(),
                name: String::new(),
                url,
                ssh: None,
                off: false,
                beta: false,
                ignored: None,
                boat: None,
                cloud: None,
                cloud_machine: None,
                os: None,
                unknown: Default::default(),
            };
            (saved, Some(token))
        }
        None => {
            let target = ssh::parse(&address)?;
            let tunnel = ssh::open(&target, |_| {}).await.map_err(|f| explain(f, &target.line()))?;
            let url = format!("ws://127.0.0.1:{}", tunnel.port);
            if let Err(e) = admit(&url, &tunnel.token).await.map(|(ws, _)| drop(ws)) {
                return Err(tunnel.said().unwrap_or(e));
            }
            // The Remote access address, with the token, is the way in when a
            // later login fails; without one there is nothing to keep.
            let url = tunnel.address.as_deref().and_then(|a| normalize(a).ok()).unwrap_or_default();
            let token = (!url.is_empty()).then(|| tunnel.token.clone());
            fresh = Some(tunnel);
            let saved = Saved {
                id: String::new(),
                name: String::new(),
                url,
                ssh: Some(target),
                off: false,
                beta: false,
                ignored: None,
                boat: None,
                cloud: None,
                cloud_machine: None,
                os: None,
                unknown: Default::default(),
            };
            (saved, token)
        }
    };
    let _guard = SAVE.lock().await;
    let mut list = load().await;
    let same = |s: &Saved| match &saved.ssh {
        Some(target) => s.ssh.as_ref() == Some(target),
        None => s.ssh.is_none() && s.url == saved.url,
    };
    let existing = list.iter().position(same);
    saved.name = name.unwrap_or_else(|| saved.unnamed());
    refuse_taken(&list, &saved.name, existing.map(|at| list[at].id.as_str()))?;
    match existing {
        Some(at) => {
            saved.id = list[at].id.clone();
            saved.beta = list[at].beta;
            // Kept as the app's own re-add keeps it: without the link a stopped
            // sandbox has no Resume until some later login relearns it.
            saved.boat = saved.boat.take().or(list[at].boat.take());
            saved.ignored = list[at].ignored.take();
            saved.unknown = std::mem::take(&mut list[at].unknown);
            list[at] = saved.clone();
        }
        None => {
            saved.id = uuid::Uuid::new_v4().simple().to_string()[..8].to_string();
            list.push(saved.clone());
        }
    }
    crate::issues::set_credential(&credential_name(&saved.id), token.as_deref()).await?;
    write(&list).await?;
    drop(_guard);
    forget(&saved.id).await;
    if let Some(tunnel) = fresh {
        tunnels().insert(saved.id.clone(), tunnel);
    }
    Ok(Row { saved, status: "connected", error: None })
}

/// Takes the token and any open login with it.
pub async fn remove(name: &str) -> Result<Row, String> {
    let _guard = SAVE.lock().await;
    let mut list = load().await;
    let saved = find(&list, name)?;
    list.retain(|s| s.id != saved.id);
    write(&list).await?;
    crate::issues::set_credential(&credential_name(&saved.id), None).await?;
    drop(_guard);
    forget(&saved.id).await;
    Ok(Row { saved, status: "off", error: None })
}

/// Titles of `id`'s tasks that still look unfinished, for a warning before it
/// is removed. Read off the list the app keeps of it (`server-cache/<id>.json`,
/// #871), never the machine itself: the one being removed is usually stopped.
/// None where nothing was kept, a `wain-serve` with no app beside it.
pub async fn unfinished(id: &str) -> Vec<String> {
    let safe = !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    let Ok(dir) = store::app_subdir("server-cache").await else { return Vec::new() };
    if !safe {
        return Vec::new();
    }
    let Ok(body) = tokio::fs::read_to_string(dir.join(format!("{id}.json"))).await else { return Vec::new() };
    serde_json::from_str::<Value>(&body).map(|cache| unfinished_in(&cache)).unwrap_or_default()
}

/// Settled tasks are done. Of the rest, one mid-turn — a card waiting on the
/// reader holds the turn open too — one carrying a need line, or one whose PR
/// was last seen open (`prOpen`, which the app adds to each kept row). Read
/// field by field, since the frontend owns the shape.
fn unfinished_in(cache: &Value) -> Vec<String> {
    let rows = cache.get("sessions").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    rows.iter()
        .filter(|row| row.get("archived").and_then(Value::as_bool) != Some(true))
        .filter(|row| {
            row.get("status").and_then(Value::as_str) == Some("in_progress")
                || row.get("need").is_some_and(|n| !n.is_null())
                || row.get("prOpen").and_then(Value::as_bool) == Some(true)
        })
        .map(|row| row.get("title").and_then(Value::as_str).filter(|t| !t.is_empty()).unwrap_or("Untitled").to_string())
        .collect()
}

/// An empty name puts back the default, its host.
pub async fn rename(name: &str, new_name: &str) -> Result<Row, String> {
    let saved = {
        let _guard = SAVE.lock().await;
        let mut list = load().await;
        let id = find(&list, name)?.id;
        let at = list.iter().position(|s| s.id == id).expect("found above");
        let new_name =
            Some(new_name.trim()).filter(|n| !n.is_empty()).map(str::to_string).unwrap_or_else(|| list[at].unnamed());
        refuse_taken(&list, &new_name, Some(&id))?;
        list[at].name = new_name;
        write(&list).await?;
        list.swap_remove(at)
    };
    Ok(probe(saved).await)
}

/// Off keeps the row, its name and its token; requests to it are refused. On
/// answers whether it answers now.
pub async fn set_on(name: &str, on: bool) -> Result<Row, String> {
    let saved = {
        let _guard = SAVE.lock().await;
        let mut list = load().await;
        let id = find(&list, name)?.id;
        let at = list.iter().position(|s| s.id == id).expect("found above");
        list[at].off = !on;
        write(&list).await?;
        list.swap_remove(at)
    };
    if !on {
        forget(&saved.id).await;
    }
    Ok(probe(saved).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A `wain-serve` with a model says `dictation` too now, which alone used
    /// to mean Wain.app — and a local build of one carries no `release`. Its
    /// `app: false` is what keeps it from being updated as a Mac.
    #[test]
    fn a_transcribing_server_is_not_read_as_the_mac_app() {
        let welcome = |json: serde_json::Value| serde_json::from_value::<Welcome>(json).unwrap();

        assert!(!welcome(serde_json::json!({ "dictation": true, "transcription": true, "app": false })).is_mac_app());
        assert!(welcome(serde_json::json!({ "dictation": true, "transcription": true, "app": true })).is_mac_app());
        // A Mac from before `app`, and a `wain-serve` from before transcription.
        assert!(welcome(serde_json::json!({ "dictation": true })).is_mac_app());
        assert!(!welcome(serde_json::json!({ "dictation": false, "release": "0.20.7" })).is_mac_app());
    }

    #[tokio::test]
    async fn a_cloud_endpoint_must_answer_for_the_expected_provider() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (tcp, _) = listener.accept().await.unwrap();
                let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
                let hello = ws.next().await.unwrap().unwrap().into_text().unwrap();
                assert_eq!(serde_json::from_str::<Value>(&hello).unwrap()["token"], "fixture-token");
                ws.send(Message::text(json!({ "v": crate::serve::PROTOCOL }).to_string())).await.unwrap();
                let call = ws.next().await.unwrap().unwrap().into_text().unwrap();
                assert_eq!(serde_json::from_str::<Value>(&call).unwrap()["cmd"], "cloud_retirement_provider");
                ws.send(Message::text(json!({ "id": 1, "ok": "fixture-provider" }).to_string())).await.unwrap();
            }
        });
        assert!(admit_cloud_owner(&url, "fixture-token", "fixture-provider").await.is_ok());
        assert!(admit_cloud_owner(&url, "fixture-token", "another-provider").await.is_err());
        server.await.unwrap();
    }

    /// #204: an older server sends a 22.9MB transcript read as one frame,
    /// and the socket the app admits must read it rather than drop.
    #[tokio::test]
    async fn an_admitted_socket_reads_a_frame_past_16mib() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let big = "x".repeat(20 << 20);
        let sent = big.clone();
        tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            ws.next().await;
            ws.send(Message::text(json!({ "v": crate::serve::PROTOCOL }).to_string())).await.unwrap();
            ws.send(Message::text(sent)).await.unwrap();
            while ws.next().await.is_some() {}
        });
        let (mut ws, _) = admit_with(&url, json!({ "v": crate::serve::PROTOCOL })).await.unwrap();
        match ws.next().await {
            Some(Ok(Message::Text(text))) => assert_eq!(text.len(), big.len()),
            other => panic!("the frame did not arrive: {other:?}"),
        }
    }

    /// A kept login whose forward went dead — a dropped link, a restart there —
    /// heals inside the call that finds it, rather than failing that call and
    /// so reading to a bare id's sweep as a machine holding nothing.
    #[tokio::test]
    async fn a_kept_login_gone_stale_logs_in_again_within_the_call() {
        let dead = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dead_port = dead.local_addr().unwrap().port();
        drop(dead);
        let live = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", live.local_addr().unwrap());
        tokio::spawn(async move {
            let (tcp, _) = live.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            ws.next().await;
            ws.send(Message::text(json!({ "v": crate::serve::PROTOCOL }).to_string())).await.unwrap();
            while ws.next().await.is_some() {}
        });
        // The fresh login fails at once (nothing on port 1), and so falls back
        // to the Remote access address its last login read: the live server.
        let saved = Saved {
            id: format!("stale-{}", uuid::Uuid::new_v4().simple()),
            name: "vps".into(),
            url,
            ssh: Some(ssh::Target { dest: "nobody@127.0.0.1".into(), port: Some(1) }),
            off: false,
            beta: false,
            ignored: None,
            boat: None,
            cloud: None,
            cloud_machine: None,
            os: None,
            unknown: Default::default(),
        };
        tunnels().insert(saved.id.clone(), ssh::Tunnel::standing_in(dead_port));

        let ws = connect(&saved, false).await;
        assert!(ws.is_ok(), "{:?}", ws.err());
        assert!(kept(&saved.id).is_none(), "the stale login is gone");
    }

    #[test]
    fn a_tailnet_address_says_tailscale() {
        assert!(unreached("wss://box.tail1a2b.ts.net", "x".into()).contains("Tailscale"));
        assert!(unreached("wss://box.tail1a2b.ts.net:443/", "x".into()).contains("Tailscale"));
        assert_eq!(unreached("wss://a.relay.wainhq.com:4433", "x".into()), "x");
    }

    /// Sharing off still relays a machine holding a bot's task (#53), or that
    /// bot's Tasks tab reads empty on every client one hop away.
    #[test]
    fn sharing_off_relays_the_machines_holding_a_bots_task_alone() {
        let saved = |id: &str, off: bool| Saved {
            id: id.into(),
            name: id.into(),
            url: String::new(),
            ssh: None,
            off,
            beta: false,
            ignored: None,
            boat: None,
            cloud: None,
            cloud_machine: None,
            os: None,
            unknown: Default::default(),
        };
        let list = || vec![saved("task", false), saved("idle", false), saved("off-task", true)];
        let tasks = ["task".to_string(), "off-task".to_string()].into_iter().collect();
        let ids = |l: Vec<Saved>| l.into_iter().map(|s| s.id).collect::<Vec<_>>();
        assert_eq!(ids(relayable(list(), false, &tasks)), ["task"]);
        assert_eq!(ids(relayable(list(), true, &Default::default())), ["task", "idle"]);
        let cloud = Saved { cloud: Some("6f1c".into()), ..saved("cloud", false) };
        assert_eq!(ids(relayable(vec![cloud], false, &Default::default())), ["cloud"], "a Cloud task's machine is always the user's own");
        let bot = Saved { cloud_machine: Some("m1".into()), ..saved("bot", false) };
        assert_eq!(ids(relayable(vec![bot.clone()], false, &Default::default())), ["bot"], "so is a bot's own Cloud machine");
        assert_eq!(shared_entry(&bot), json!({ "id": "bot", "name": "bot", "cloud": "m1", "bot": true }));
        assert_eq!(shared_entry(&saved("box", false)), json!({ "id": "box", "name": "box", "cloud": null }));
    }

    /// A stopped machine's tasks can't be settled, so unsettled alone says
    /// nothing; only running, waiting or an open PR counts.
    #[test]
    fn unfinished_is_running_waiting_or_an_open_pr() {
        let cache = json!({ "sessions": [
            { "title": "Idle, PR merged", "status": "idle", "archived": false, "prOpen": false },
            { "title": "Done, unread", "status": "completed", "archived": false },
            { "title": "Running", "status": "in_progress", "archived": false },
            { "title": "Needs you", "status": "idle", "need": { "text": "Pick one", "at": "x" } },
            { "title": "PR open", "status": "idle", "prOpen": true },
            { "title": "Settled mid-turn", "status": "in_progress", "archived": true },
            { "title": "", "status": "in_progress" },
        ], "archived": [{ "title": "Other side", "status": "in_progress" }] });
        assert_eq!(unfinished_in(&cache), ["Running", "Needs you", "PR open", "Untitled"]);
        assert!(unfinished_in(&json!({})).is_empty());
    }

    #[test]
    fn normalizes_what_a_reader_types() {
        assert_eq!(normalize("127.0.0.1:7417").unwrap(), "ws://127.0.0.1:7417");
        assert_eq!(normalize("http://box:7417/").unwrap(), "ws://box:7417");
        assert_eq!(normalize(" ws://box:7417 ").unwrap(), "ws://box:7417");
        assert_eq!(normalize("https://a-b.trycloudflare.com/").unwrap(), "wss://a-b.trycloudflare.com");
        assert_eq!(normalize("wss://a-b.trycloudflare.com").unwrap(), "wss://a-b.trycloudflare.com");
        assert!(normalize("").is_err());
    }

    #[test]
    fn a_name_finds_one_machine_and_an_id_wins() {
        let saved = |id: &str, name: &str| Saved {
            id: id.into(),
            name: name.into(),
            url: format!("ws://{name}:7417"),
            ssh: None,
            off: false,
            beta: false,
            ignored: None,
            boat: None,
            cloud: None,
            cloud_machine: None,
            os: None,
            unknown: Default::default(),
        };
        let list = [saved("a1", "vps"), saved("b2", "box"), saved("c3", "box"), saved("d4", "a1")];
        assert_eq!(find(&list, "vps").unwrap().id, "a1");
        assert_eq!(find(&list, "a1").unwrap().name, "vps");
        assert!(find(&list, "box").unwrap_err().contains("b2, c3"));
        assert!(find(&list, "nope").is_err());
    }

    #[test]
    fn reachable_ids_tolerate_a_shape_they_cannot_read() {
        let rows = json!([{ "sessionId": "a" }, { "title": "no id" }, { "sessionId": "b" }]);
        assert_eq!(session_ids(rows), ["a", "b"]);
        assert!(session_ids(json!({ "err": "nope" })).is_empty());
    }

    #[test]
    fn trust_advice_names_the_whole_login() {
        let fix = ssh::Fix::TrustHost { host: "box".into(), key_type: "ED25519".into(), fingerprint: "SHA256:x".into() };
        let said = explain(ssh::Failure { message: "Never met box.".into(), fix: Some(fix), permanent: true }, "ssh -p 2222 me@box");
        assert!(said.contains("run `ssh -p 2222 me@box` once"), "{said}");
    }
}
