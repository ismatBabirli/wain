//! Public addresses through Wain's own relay ([apps/relay](../../../relay)),
//! `relay.wainhq.com` unless `WAIN_RELAY` or the first line of
//! `<home>/relay-url` names another. See apps/relay/README.md.
//!
//! Blind: this process keeps the TLS key and ends TLS itself, and the relay
//! routes the raw bytes by SNI. So the token in a client's hello never leaves
//! an encrypted channel that ends here.
//!
//! One bridge WebSocket per address, pinged every 10s and given up after 30s
//! of silence, reconnected at once on a network change or a relay's drain,
//! else after a backoff capped at 8s. Remote access holds one ([`expose`]);
//! each shared dev server holds its own ([`Bridge`], [`crate::share`]).

use std::path::PathBuf;
use std::sync::{Arc, RwLock, Weak};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Context, Result};
use wain_relay::{codes, Control, Ordered, Outbound, Streams};
use futures_util::{FutureExt, SinkExt, StreamExt};
use tokio::sync::{mpsc, watch, Notify};
use tokio_rustls::TlsAcceptor;
use tokio_tungstenite::tungstenite::Message;

use crate::netwatch::Change;
use crate::store;

/// The file naming another relay for a home, beside `WAIN_RELAY`.
pub const URL_FILE: &str = "relay-url";
/// Every server's relay, short of one named.
pub const DEFAULT: &str = "wss://relay.wainhq.com/";

/// A first start waits on its certificate.
const READY_WAIT: Duration = Duration::from_secs(120);
const BACKOFF_MIN: Duration = Duration::from_millis(250);
/// Short: a server the phone cannot reach is the whole complaint, and a
/// reconnect costs the relay one handshake.
const BACKOFF_MAX: Duration = Duration::from_secs(8);
/// A session that lived this long starts the backoff over.
const STEADY: Duration = Duration::from_secs(30);
/// After a network change, a connected bridge must answer a ping this fast
/// or is taken for dead: its socket may sit on an address that is gone.
const PROBE: Duration = Duration::from_secs(5);
/// Renewed once less than a third of its life is left.
const RENEW_CHECK: Duration = Duration::from_secs(6 * 60 * 60);
const TLS_HANDSHAKE: Duration = Duration::from_secs(10);
/// A refused certificate is asked for again after this, doubling to
/// [`CERT_RETRY_MAX`]: the relay's DNS or Let's Encrypt may be down a while.
const CERT_RETRY: Duration = Duration::from_secs(30);
const CERT_RETRY_MAX: Duration = Duration::from_secs(15 * 60);
/// A write to the relay may stall no longer than this: a relay that stopped
/// reading must end the writer, and with it the session, rather than park it.
const WRITE_TIMEOUT: Duration = Duration::from_secs(10);
/// Connecting onward to the local server, per visitor.
const UPSTREAM_TIMEOUT: Duration = Duration::from_secs(10);
/// Closing a spent bridge socket: prompt, so the writer's reason reaches the
/// reader at once.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(1);

/// The waits one bridge session lives by. Tests shorten them.
#[derive(Debug, Clone, Copy)]
struct Timeouts {
    attach: Duration,
    idle: Duration,
    write: Duration,
    heartbeat: Duration,
}

impl Default for Timeouts {
    fn default() -> Self {
        Self { attach: wain_relay::ATTACH_TIMEOUT, idle: wain_relay::IDLE_TIMEOUT, write: WRITE_TIMEOUT, heartbeat: wain_relay::HEARTBEAT }
    }
}

/// The relay's base URL for this home.
pub async fn configured() -> String {
    let named = match std::env::var("WAIN_RELAY").ok().filter(|u| !u.trim().is_empty()) {
        Some(url) => Some(url),
        None => match store::get_home_app_dir().await {
            Ok(home) => tokio::fs::read_to_string(home.join(URL_FILE)).await.ok(),
            Err(_) => None,
        },
    };
    choose(named.as_deref())
}

/// What `WAIN_RELAY` or the file's text, if any, picks. `opentunnel`, once
/// the way back to it, now means ours, as an empty file does.
fn choose(named: Option<&str>) -> String {
    let first = named.and_then(|t| t.lines().next()).map(str::trim).filter(|u| !u.is_empty());
    match first {
        Some(url) if !url.eq_ignore_ascii_case("opentunnel") => url.to_string(),
        _ => DEFAULT.to_string(),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum State {
    Connecting,
    Connected,
    Reconnecting,
    Stopped,
}

#[derive(Debug, Clone)]
pub struct Status {
    pub state: State,
    /// `https://<id>.<zone>[:port]`, once attached with a certificate.
    pub url: Option<String>,
    pub last_error: Option<String>,
}

/// One running bridge, its address following the keys in its directory.
/// Dropping it ends the bridge, and every visitor on it.
pub struct Bridge {
    task: tokio::task::JoinHandle<()>,
    status: watch::Receiver<Status>,
    /// Held here alone; [`KICKS`] keeps a weak copy for network changes.
    _kick: Arc<Kick>,
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// Every live bridge's kick, so a network change reaches each.
static KICKS: std::sync::Mutex<Vec<Weak<Kick>>> = std::sync::Mutex::new(Vec::new());

impl Bridge {
    /// Bridges `base` to `target` (`host:port`) under the identity and
    /// certificate kept in `dir`, made there on first use. `scope` names it
    /// in the server log. `seed`, where given, derives that identity on its
    /// first making, so its address is recomputable from the seed's secret.
    pub fn open(base: &str, target: String, dir: PathBuf, scope: String, seed: Option<[u8; 32]>) -> Bridge {
        let (tx, rx) = watch::channel(Status { state: State::Connecting, url: None, last_error: None });
        let kick = Arc::new(Kick::default());
        {
            let mut kicks = KICKS.lock().unwrap_or_else(|e| e.into_inner());
            kicks.retain(|k| k.strong_count() > 0);
            kicks.push(Arc::downgrade(&kick));
        }
        let task = tokio::spawn(run(base.to_string(), target, Files::at(dir, seed), scope, tx, kick.clone()));
        follow_network();
        Bridge { task, status: rx, _kick: kick }
    }

    pub fn status(&self) -> watch::Receiver<Status> {
        self.status.clone()
    }

    /// The address once the relay has attached it and its certificate is in.
    pub async fn ready(&self) -> Result<String> {
        ready(self.status()).await
    }
}

/// Remote access's bridge, and the base and target it was opened for.
struct Live {
    bridge: Bridge,
    key: (String, String),
}

static LIVE: tokio::sync::Mutex<Option<Live>> = tokio::sync::Mutex::const_new(None);

/// The serve token's relay identity seed, where the token file is readable:
/// a migrated or fresh home derives its address from it, so a client still
/// holding the token can compute the new hostname while the old one is
/// unreachable (#423). A home with keys already made keeps them.
async fn token_seed() -> Option<[u8; 32]> {
    let home = store::get_home_app_dir().await.ok()?;
    let token = tokio::fs::read_to_string(home.join("serve-token")).await.ok()?;
    let token = token.trim();
    (token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit())).then(|| wain_relay::identity_seed(token))
}

/// Starts Remote access's bridge to `base` fronting `target` (`host:port`)
/// and answers the address once the relay has attached it and its
/// certificate is in.
pub async fn expose(base: String, target: String) -> Result<String> {
    // Resolved before the lock, so nothing awaits under it but the spawn.
    let dir = store::get_home_app_dir().await?.join("relay");
    let seed = token_seed().await;
    let status = {
        let mut live = LIVE.lock().await;
        if live.as_ref().is_none_or(|l| l.key != (base.clone(), target.clone()) || l.bridge.task.is_finished()) {
            *live = None;
            let bridge = Bridge::open(&base, target.clone(), dir, "relay".into(), seed);
            *live = Some(Live { bridge, key: (base, target) });
        }
        live.as_ref().expect("set above").bridge.status()
    };
    ready(status).await
}

async fn ready(mut status: watch::Receiver<Status>) -> Result<String> {
    let ready = tokio::time::timeout(READY_WAIT, async {
        loop {
            let now = status.borrow_and_update().clone();
            match (now.state, now.url) {
                (State::Connected, Some(url)) => return Ok(url),
                (State::Stopped, _) => return Err(anyhow!("the relay refused this server: {}", now.last_error.unwrap_or_default())),
                _ => {}
            }
            if status.changed().await.is_err() {
                return Err(anyhow!("the relay connection stopped"));
            }
        }
    })
    .await;
    match ready {
        Ok(answer) => answer,
        Err(_) => {
            let why = status.borrow().last_error.clone().unwrap_or_else(|| "no answer".into());
            Err(anyhow!("the relay did not attach this server in {}s: {why}", READY_WAIT.as_secs()))
        }
    }
}

/// Remote access's bridge state as it moves, while there is one.
pub async fn status() -> Option<watch::Receiver<Status>> {
    LIVE.lock().await.as_ref().map(|l| l.bridge.status())
}

/// Ends Remote access's bridge, and with it every visitor on it.
pub async fn withdraw() {
    *LIVE.lock().await = None;
}

/// Hands every network change to every live bridge, for the life of the
/// process: a waiting one tries now, a connected one is probed. Started with
/// the first bridge.
fn follow_network() {
    static STARTED: std::sync::Once = std::sync::Once::new();
    STARTED.call_once(|| {
        let mut changes = crate::netwatch::changes();
        tokio::spawn(async move {
            while let Some(change) = changes.recv().await {
                let kicks: Vec<_> = KICKS.lock().unwrap_or_else(|e| e.into_inner()).iter().filter_map(Weak::upgrade).collect();
                for kick in kicks {
                    kick.send(change);
                }
            }
        });
    });
}

/// A [`Change`] handed to the running bridge, the newest one kept.
#[derive(Default)]
struct Kick {
    notify: Notify,
    last: std::sync::Mutex<Option<Change>>,
}

impl Kick {
    fn send(&self, change: Change) {
        *self.last.lock().unwrap_or_else(|e| e.into_inner()) = Some(change);
        self.notify.notify_one();
    }

    async fn recv(&self) -> Change {
        loop {
            if let Some(change) = self.last.lock().unwrap_or_else(|e| e.into_inner()).take() {
                return change;
            }
            self.notify.notified().await;
        }
    }
}

/// One timestamped line in the server log, the only record of a bridge's
/// life: an outage is diagnosed afterwards by lining these up with the
/// machine's own network log.
pub fn log(scope: &str, what: &str) {
    eprintln!("[tunnel {scope} {}] {what}", chrono::Local::now().format("%Y-%m-%dT%H:%M:%S%:z"));
}

/// The keys a home keeps: which server this is, and the TLS key no one else
/// ever holds, with the certificate the relay got for it.
#[derive(Clone)]
struct Files {
    dir: PathBuf,
    /// Derives the identity on its first making, where given: Remote
    /// access's, from the serve token, so its address is recomputable.
    seed: Option<[u8; 32]>,
}

impl Files {
    fn at(dir: PathBuf, seed: Option<[u8; 32]>) -> Self {
        Self { dir, seed }
    }

    fn private(&self, name: &str, make: impl FnOnce() -> Result<Vec<u8>>) -> Result<Vec<u8>> {
        let path = self.dir.join(name);
        match std::fs::read(&path) {
            Ok(bytes) => return Ok(bytes),
            // Only a missing file is made afresh: a new identity is a new
            // address, which no paired phone knows.
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                return Err(e).with_context(|| format!("could not read {}", path.display()));
            }
            Err(_) => {}
        }
        std::fs::create_dir_all(&self.dir)?;
        let bytes = make()?;
        store::write_private_atomic(&path, &bytes).with_context(|| format!("could not write {}", path.display()))?;
        Ok(bytes)
    }

    /// Ed25519: the server's identity, its id being this key hashed. A
    /// seeded first making stores the raw seed — 32 bytes, where a random
    /// identity's PKCS#8 is 48 — and reloads from it. A seeded identity
    /// follows its token: where the stored seed is no longer the current
    /// token's, it is remade from the current one, so a rotated-out token's
    /// holder cannot keep signing as this server. The address moves, which
    /// a rotation already forces every client through.
    fn identity(&self) -> Result<ring::signature::Ed25519KeyPair> {
        use ring::signature::KeyPair;
        let path = self.dir.join("identity.pk8");
        let bytes = match std::fs::read(&path) {
            Ok(bytes) if bytes.len() == 32 && self.seed.is_some_and(|seed| seed[..] != bytes[..]) => {
                let seed = self.seed.expect("some, checked above").to_vec();
                let _ = std::fs::remove_file(self.cert_path());
                store::write_private_atomic(&path, &seed).with_context(|| format!("could not write {}", path.display()))?;
                seed
            }
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                std::fs::create_dir_all(&self.dir)?;
                let bytes = match self.seed {
                    Some(seed) => seed.to_vec(),
                    None => {
                        let rng = ring::rand::SystemRandom::new();
                        ring::signature::Ed25519KeyPair::generate_pkcs8(&rng).map_err(|e| anyhow!("{e}"))?.as_ref().to_vec()
                    }
                };
                store::write_private_atomic(&path, &bytes).with_context(|| format!("could not write {}", path.display()))?;
                bytes
            }
            Err(e) => return Err(e).with_context(|| format!("could not read {}", path.display())),
        };
        match bytes.len() {
            32 => ring::signature::Ed25519KeyPair::from_seed_unchecked(&bytes).map_err(|e| anyhow!("identity.pk8: {e}")),
            _ => ring::signature::Ed25519KeyPair::from_pkcs8(&bytes).map_err(|e| anyhow!("identity.pk8: {e}")),
        }
    }

    fn tls_key(&self) -> Result<rcgen::KeyPair> {
        let pem = self.private("tls-key.pem", || Ok(rcgen::KeyPair::generate()?.serialize_pem().into_bytes()))?;
        Ok(rcgen::KeyPair::from_pem(std::str::from_utf8(&pem)?)?)
    }

    fn cert_path(&self) -> PathBuf {
        self.dir.join("cert.pem")
    }
}

/// `base` (`wss://relay.wainhq.com/?key=…`) as the bridge's URL.
fn bridge_url(base: &str) -> String {
    let base = base.trim().replacen("https://", "wss://", 1).replacen("http://", "ws://", 1);
    let (head, query) = base.split_once('?').map_or((base.as_str(), None), |(h, q)| (h, Some(q)));
    let head = head.trim_end_matches('/').trim_end_matches(wain_relay::BRIDGE_PATH);
    match query {
        Some(q) => format!("{head}{}?{q}", wain_relay::BRIDGE_PATH),
        None => format!("{head}{}", wain_relay::BRIDGE_PATH),
    }
}

/// The visitor's address for `hostname`, the port left off at 443. One
/// label under the zone, so its certificate comes over HTTP-01, which issues
/// no wildcards; the token, not the name, is what keeps strangers out.
fn public_url(hostname: &str, port: u16) -> String {
    if port == 443 { format!("https://{hostname}") } else { format!("https://{hostname}:{port}") }
}

/// Jittered, doubling from [`BACKOFF_MIN`] to [`BACKOFF_MAX`].
fn backoff(attempt: u32) -> Duration {
    let base = BACKOFF_MIN.saturating_mul(1 << attempt.min(8)).min(BACKOFF_MAX);
    // Half to all of it, so servers dropped together do not return together.
    let jitter = 0.5 + (uuid::Uuid::new_v4().as_u128() % 1000) as f64 / 2000.0;
    base.mul_f64(jitter)
}

enum End {
    Fatal(String),
    Retry { reason: String, lasted: Duration, now: bool },
}

async fn run(base: String, target: String, files: Files, scope: String, status: watch::Sender<Status>, kick: Arc<Kick>) {
    let log = |what: &str| log(&scope, what);
    // Key files off the async runtime: a slow filesystem must not park the
    // reconnect loop before it starts.
    let prep_files = files.clone();
    let prepared = tokio::task::spawn_blocking(move || -> Result<_> {
        let identity = prep_files.identity()?;
        let tls_key = prep_files.tls_key()?;
        Ok((identity, tls_key))
    })
    .await
    .map_err(|e| anyhow!("{e}"))
    .and_then(|p| p);
    let (identity, tls_key) = match prepared {
        Ok(p) => p,
        Err(e) => {
            log(&format!("could not start: {e:#}"));
            status.send_modify(|s| {
                s.state = State::Stopped;
                s.last_error = Some(format!("{e:#}"));
            });
            return;
        }
    };
    let acceptor = Arc::new(RwLock::new(None));
    let mut bridge = BridgeState { identity, tls_key, files, target, scope: scope.clone(), acceptor, cert_wait: CERT_RETRY, timeouts: Timeouts::default() };
    let url = bridge_url(&base);
    let mut attempt = 0u32;
    loop {
        log(&format!("connecting to {}, attempt {attempt}", redact(&url)));
        // A panicked session is a dropped bridge like any other: logged and
        // retried here, never a task that ends with no line in the log.
        let began = Instant::now();
        let end = match std::panic::AssertUnwindSafe(bridge.session(&url, &status, &kick)).catch_unwind().await {
            Ok(end) => end,
            Err(payload) => End::Retry {
                reason: format!("bridge session panicked: {}", panic_text(payload)),
                lasted: began.elapsed(),
                now: false,
            },
        };
        match end {
            End::Fatal(why) => {
                log(&format!("stopped: {why}"));
                status.send_modify(|s| {
                    s.state = State::Stopped;
                    s.url = None;
                    s.last_error = Some(why);
                });
                return;
            }
            End::Retry { reason, lasted, now } => {
                if lasted >= STEADY {
                    attempt = 0;
                }
                let delay = if now { Duration::ZERO } else { backoff(attempt) };
                attempt = attempt.saturating_add(1);
                log(&format!("dropped after {}s: {reason}; reconnecting in {}ms", lasted.as_secs(), delay.as_millis()));
                status.send_modify(|s| {
                    s.state = State::Reconnecting;
                    s.last_error = Some(reason);
                });
                tokio::select! {
                    _ = tokio::time::sleep(delay) => {}
                    change = kick.recv() => log(&format!("{change}, reconnecting now")),
                }
            }
        }
    }
}

/// What a caught panic carries, for the dropped line.
fn panic_text(payload: Box<dyn std::any::Any + Send>) -> String {
    if let Some(text) = payload.downcast_ref::<&str>() {
        text.to_string()
    } else if let Some(text) = payload.downcast_ref::<String>() {
        text.clone()
    } else {
        "unknown".into()
    }
}

/// Never logs the relay URL's key.
fn redact(url: &str) -> String {
    match url.split_once('?') {
        Some((head, _)) => format!("{head}?…"),
        None => url.to_string(),
    }
}

struct BridgeState {
    identity: ring::signature::Ed25519KeyPair,
    tls_key: rcgen::KeyPair,
    files: Files,
    target: String,
    scope: String,
    acceptor: Arc<RwLock<Option<TlsAcceptor>>>,
    /// The next wait after a refused certificate, kept across reconnects.
    cert_wait: Duration,
    timeouts: Timeouts,
}

/// Never, for `None`.
async fn sleep_until_some(at: Option<tokio::time::Instant>) {
    match at {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending().await,
    }
}

impl BridgeState {
    fn log(&self, what: &str) {
        log(&self.scope, what);
    }

    async fn session(&mut self, url: &str, status: &watch::Sender<Status>, kick: &Kick) -> End {
        use ring::signature::KeyPair;
        let started = Instant::now();
        let retry = |reason: String| End::Retry { reason, lasted: started.elapsed(), now: false };
        let connect = tokio::time::timeout(self.timeouts.attach, tokio_tungstenite::connect_async(url)).await;
        let mut ws = match connect {
            Ok(Ok((ws, _))) => ws,
            Ok(Err(e)) => return retry(format!("connect: {e}")),
            Err(_) => return retry("connect timed out".into()),
        };
        let first = tokio::time::timeout(self.timeouts.attach, next_control(&mut ws)).await;
        let nonce = match first {
            Ok(Some(Control::Challenge { nonce, .. })) => nonce,
            Ok(_) => return retry("no challenge".into()),
            Err(_) => return retry("challenge timed out".into()),
        };
        let attach = Control::Attach {
            protocol: wain_relay::PROTOCOL,
            key: wain_relay::encode_key(self.identity.public_key().as_ref()),
            signature: wain_relay::encode_key(self.identity.sign(&wain_relay::attach_message(&nonce)).as_ref()),
            version: env!("CARGO_PKG_VERSION").into(),
        };
        match tokio::time::timeout(self.timeouts.write, ws.send(text(&attach))).await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => return retry(format!("write: {e}")),
            Err(_) => return retry("write timed out".into()),
        }
        let answer = tokio::time::timeout(self.timeouts.attach, next_control(&mut ws)).await;
        let (id, hostname, port, instance) = match answer {
            Ok(Some(Control::Attached { id, hostname, port, instance })) => (id, hostname, port, instance),
            Ok(Some(Control::AttachError { code, message })) if codes::is_fatal(&code) => return End::Fatal(format!("{code}: {message}")),
            Ok(Some(Control::AttachError { code, message })) => return retry(format!("{code}: {message}")),
            Ok(_) => return retry("no attach answer".into()),
            Err(_) => return retry("attach timed out".into()),
        };
        let address = public_url(&hostname, port);
        self.log(&format!("connected as {id} on relay {instance}, serving {address}"));

        let (mut sink, mut stream) = ws.split();
        let (control_tx, mut control_rx) = mpsc::unbounded_channel::<Control>();
        let (data_tx, mut data_rx) = mpsc::channel::<Ordered>(64);
        let out = Outbound { control: control_tx.clone(), data: data_tx };
        let (wrote_tx, mut wrote_rx) = tokio::sync::oneshot::channel::<String>();
        let poke = Arc::new(Notify::new());
        let ping_now = poke.clone();
        // Its own task, so a relay slow to read never stops this one reading.
        let timeouts = self.timeouts;
        let writer = tokio::spawn(async move {
            let why = write_bridge(sink, control_rx, data_rx, ping_now, timeouts).await;
            let _ = wrote_tx.send(why);
        });
        struct Abort(tokio::task::JoinHandle<()>);
        impl Drop for Abort {
            fn drop(&mut self) {
                self.0.abort();
            }
        }
        let _writer = Abort(writer);

        let streams = Streams::default();
        // On a drop as well as a return: a dropped [`Bridge`] aborts this
        // mid-loop, and each visitor's pump holds `streams`, whose map holds
        // the sender its own pump waits on, so none would ever end.
        struct ResetAll(Streams);
        impl Drop for ResetAll {
            fn drop(&mut self) {
                self.0.reset_all();
            }
        }
        let _reset = ResetAll(streams.clone());
        // What is on disk serves until a renewal lands, even inside its last third.
        let (loaded, fresh) = self.load_kept(&hostname).await;
        let ready = loaded.is_some();
        *self.acceptor.write().unwrap_or_else(|e| e.into_inner()) = loaded;
        let mut certifying = false;
        if !fresh {
            certifying = self.certify(&hostname, &control_tx);
        }
        status.send_modify(|s| {
            s.state = State::Connected;
            s.url = ready.then(|| address.clone());
            s.last_error = None;
        });
        let mut heard = tokio::time::Instant::now();
        let mut probe: Option<tokio::time::Instant> = None;
        let mut renew = tokio::time::interval(RENEW_CHECK);
        renew.tick().await;
        let mut cert_retry: Option<tokio::time::Instant> = None;
        let end = loop {
            let probe_at = probe.unwrap_or_else(|| heard + self.timeouts.idle);
            tokio::select! {
                msg = stream.next() => {
                    heard = tokio::time::Instant::now();
                    probe = None;
                    match msg {
                        Some(Ok(Message::Binary(frame))) => {
                            let Some((conn, payload)) = wain_relay::decode_data(&frame) else { continue };
                            if !streams.data(conn, payload) {
                                let _ = control_tx.send(Control::Reset { conn, reason: "window exceeded".into() });
                            }
                        }
                        Some(Ok(Message::Text(t))) => match serde_json::from_str::<Control>(&t) {
                            Ok(Control::Open { conn, peer, sni }) => self.open(conn, &peer, &sni, &hostname, &streams, &out),
                            Ok(Control::Window { conn, bytes }) => streams.window(conn, bytes),
                            Ok(Control::End { conn }) => streams.end(conn),
                            Ok(Control::Reset { conn, .. }) => streams.reset(conn),
                            Ok(Control::Certificate { chain }) => {
                                certifying = false;
                                self.cert_wait = CERT_RETRY;
                                match tokio::time::timeout(self.timeouts.write, self.install(&chain)).await {
                                    Ok(Ok(expiry)) => {
                                        self.log(&format!("certificate installed, expires {expiry}"));
                                        status.send_modify(|s| s.url = Some(address.clone()));
                                    }
                                    Ok(Err(e)) => self.log(&format!("certificate refused: {e:#}")),
                                    Err(_) => {
                                        self.log("certificate install timed out");
                                        // The blocking install may still land it and serve
                                        // visitors; look again soon and publish the
                                        // address then, rather than at the renew tick.
                                        cert_retry = Some(tokio::time::Instant::now() + Duration::from_secs(5));
                                    }
                                }
                            }
                            Ok(Control::CertificateError { reason }) => {
                                certifying = false;
                                let wait = self.cert_wait.min(CERT_RETRY_MAX);
                                self.cert_wait = (wait * 2).min(CERT_RETRY_MAX);
                                cert_retry = Some(tokio::time::Instant::now() + wait);
                                self.log(&format!("no certificate: {reason}; asking again in {}s", wait.as_secs()));
                                status.send_modify(|s| s.last_error = Some(format!("no certificate: {reason}")));
                            }
                            Ok(Control::Drain { reason }) => break End::Retry { reason: format!("relay drained: {reason}"), lasted: started.elapsed(), now: true },
                            _ => {}
                        },
                        Some(Ok(Message::Close(frame))) => break retry(format!("closed by relay: {}", frame.map(|f| f.to_string()).unwrap_or_default())),
                        Some(Ok(_)) => {}
                        Some(Err(e)) => break retry(format!("read: {e}")),
                        None => break retry("eof".into()),
                    }
                }
                _ = tokio::time::sleep_until(probe_at) => break retry(if probe.is_some() {
                    format!("no answer {}s after the network changed", PROBE.as_secs())
                } else {
                    format!("relay silent {}s", self.timeouts.idle.as_secs())
                }),
                why = &mut wrote_rx => break retry(why.unwrap_or_else(|_| "writer ended".into())),
                change = kick.recv() => {
                    // A ping the relay must answer within PROBE: the socket
                    // may sit on an address the machine no longer has.
                    self.log(&format!("{change}, probing the bridge"));
                    probe = Some(tokio::time::Instant::now() + PROBE);
                    poke.notify_one();
                }
                _ = renew.tick() => if !certifying && self.needs_certificate(&hostname).await {
                    certifying = self.certify(&hostname, &control_tx);
                },
                _ = sleep_until_some(cert_retry) => {
                    cert_retry = None;
                    if !certifying && self.needs_certificate(&hostname).await {
                        certifying = self.certify(&hostname, &control_tx);
                    } else if status.borrow().url.is_none() && !self.needs_certificate(&hostname).await {
                        // A timed-out install that landed late: visitors are
                        // served again, so the address goes out now.
                        status.send_modify(|s| s.url = Some(address.clone()));
                    }
                }
            }
        };
        end
    }

    /// Whether the kept certificate is missing, for another name, or into
    /// the last third of its life. One on disk that would not load, its key
    /// remade or its chain broken, is as good as missing. Off the async
    /// runtime: the bridge reader awaits this, and a synchronous read or
    /// parse there would park its idle watchdog with it.
    async fn needs_certificate(&self, hostname: &str) -> bool {
        if self.acceptor.read().unwrap_or_else(|e| e.into_inner()).is_none() {
            return true;
        }
        let Ok(pem) = tokio::fs::read(self.files.cert_path()).await else { return true };
        let host = hostname.to_string();
        let fresh = tokio::task::spawn_blocking(move || check_cert(&pem, &host)).await;
        !matches!(fresh, Ok(Ok(Some(true))))
    }

    /// The kept certificate loaded to serve with, and whether it is fresh.
    /// Off the async runtime, like [`Self::needs_certificate`].
    async fn load_kept(&self, hostname: &str) -> (Option<TlsAcceptor>, bool) {
        let path = self.files.cert_path();
        let host = hostname.to_string();
        let key = self.tls_key.serialize_pem();
        tokio::task::spawn_blocking(move || {
            let Some(pem) = std::fs::read(&path).ok().filter(|pem| matches!(check_cert(pem, &host), Ok(Some(_)))) else {
                return (None, false);
            };
            let fresh = matches!(check_cert(&pem, &host), Ok(Some(true)));
            let loaded = acceptor(&pem, key.as_bytes()).ok();
            // Fresh on disk but not loaded serves nobody, so it is asked for
            // again at once, as `needs_certificate` has always said.
            let serving = loaded.is_some();
            (loaded, fresh && serving)
        })
        .await
        .unwrap_or((None, false))
    }

    fn certify(&self, hostname: &str, out: &mpsc::UnboundedSender<Control>) -> bool {
        // The hostname as common name too: a CA refuses rcgen's default
        // subject ("rcgen self signed cert").
        let csr = rcgen::CertificateParams::new(vec![hostname.to_string()])
            .and_then(|mut p| {
                p.distinguished_name = rcgen::DistinguishedName::new();
                p.distinguished_name.push(rcgen::DnType::CommonName, hostname);
                p.serialize_request(&self.tls_key)
            })
            .and_then(|c| c.pem());
        match csr {
            Ok(csr) => {
                self.log("asking the relay for a certificate");
                out.send(Control::Certify { csr }).is_ok()
            }
            Err(e) => {
                self.log(&format!("could not make a CSR: {e}"));
                false
            }
        }
    }

    /// Saves `chain` and serves new visitors with it. Answers its expiry.
    /// Off the async runtime, like [`Self::needs_certificate`]: the bridge
    /// reader awaits this and must stay able to notice a dead relay.
    async fn install(&self, chain: &str) -> Result<String> {
        let chain = chain.to_string();
        let key = self.tls_key.serialize_pem();
        let path = self.files.cert_path();
        let shared = self.acceptor.clone();
        tokio::task::spawn_blocking(move || -> Result<String> {
            let acceptor = acceptor(chain.as_bytes(), key.as_bytes())?;
            let (_, pem) = x509_parser::pem::parse_x509_pem(chain.as_bytes())?;
            let expiry = pem.parse_x509()?.validity().not_after.to_string();
            store::write_private_atomic(&path, chain.as_bytes())?;
            *shared.write().unwrap_or_else(|e| e.into_inner()) = Some(acceptor);
            Ok(expiry)
        })
        .await
        .map_err(|e| anyhow!("certificate install task: {e}"))?
    }

    fn open(&self, conn: u32, peer: &str, sni: &str, hostname: &str, streams: &Streams, out: &Outbound) {
        let refuse = |reason: &str| {
            let _ = out.control.send(Control::Reset { conn, reason: reason.into() });
        };
        if sni != hostname {
            return refuse("not this server's name");
        }
        let Some(acceptor) = self.acceptor.read().unwrap_or_else(|e| e.into_inner()).clone() else {
            return refuse("no certificate yet");
        };
        self.log(&format!("visitor {conn} from {peer}"));
        let opened = streams.open(conn);
        let (near, far) = tokio::io::duplex(64 * 1024);
        let (streams, out, target, peer, scope) = (streams.clone(), out.clone(), self.target.clone(), peer.to_string(), self.scope.clone());
        tokio::spawn(async move {
            let pump = streams.pump(opened, near, out);
            let serve = async {
                let tls = tokio::time::timeout(TLS_HANDSHAKE, acceptor.accept(far))
                    .await
                    .map_err(|_| anyhow!("TLS handshake timed out"))?
                    .context("TLS handshake")?;
                let kex = tls.get_ref().1.negotiated_key_exchange_group().map(|g| g.name());
                log(&scope, &format!("visitor {conn} key exchange {kex:?}"));
                let mut upstream = tokio::time::timeout(UPSTREAM_TIMEOUT, tokio::net::TcpStream::connect(&target))
                    .await
                    .map_err(|_| anyhow!("connect {target} timed out"))?
                    .with_context(|| format!("connect {target}"))?;
                let _ = upstream.set_nodelay(true);
                let mut tls = tls;
                match tokio::io::copy_bidirectional(&mut tls, &mut upstream).await {
                    // A client that just closes its socket, as most do.
                    Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => Ok(()),
                    copied => copied.map(drop).context("copy"),
                }
            };
            let (pumped, served) = tokio::join!(pump, serve);
            if let Err(e) = served {
                log(&scope, &format!("visitor {conn} from {peer} closed: {e:#}"));
            } else if let Err(e) = pumped {
                log(&scope, &format!("visitor {conn} from {peer} closed: {e:?}"));
            }
        });
    }
}

/// `None` where `pem`'s leaf does not name `hostname` or has expired,
/// else whether a third of its life is left.
fn check_cert(pem: &[u8], hostname: &str) -> Result<Option<bool>> {
    let (_, pem) = x509_parser::pem::parse_x509_pem(pem)?;
    let cert = pem.parse_x509()?;
    let want = hostname.to_string();
    let names = cert
        .subject_alternative_name()?
        .map(|san| {
            san.value
                .general_names
                .iter()
                .filter_map(|n| match n {
                    x509_parser::extensions::GeneralName::DNSName(d) => Some(d.to_string()),
                    _ => None,
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let validity = cert.validity();
    let (from, to) = (validity.not_before.timestamp(), validity.not_after.timestamp());
    let now = chrono::Utc::now().timestamp();
    if !names.contains(&want) || now >= to {
        return Ok(None);
    }
    Ok(Some((to - now) * 3 > (to - from)))
}

fn acceptor(chain_pem: &[u8], key_pem: &[u8]) -> Result<TlsAcceptor> {
    use rustls::pki_types::pem::PemObject;
    use rustls::pki_types::{CertificateDer, PrivateKeyDer};
    let certs = CertificateDer::pem_slice_iter(chain_pem).collect::<std::result::Result<Vec<_>, _>>()?;
    let key = PrivateKeyDer::from_pem_slice(key_pem)?;
    let mut config = rustls::ServerConfig::builder_with_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(certs, key)?;
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(TlsAcceptor::from(Arc::new(config)))
}

/// Writes bridge frames until the queues close, a send fails, or a send
/// stalls past `timeouts.write` — a relay that stopped reading must end the
/// session through the reader's `wrote_rx`, not park this task forever.
/// Answers why it ended, for the reader's dropped line.
async fn write_bridge<S>(
    mut sink: S,
    mut control_rx: mpsc::UnboundedReceiver<Control>,
    mut data_rx: mpsc::Receiver<Ordered>,
    ping_now: Arc<Notify>,
    timeouts: Timeouts,
) -> String
where
    S: futures_util::Sink<Message> + Unpin,
    S::Error: std::fmt::Display,
{
    let mut ping = tokio::time::interval(timeouts.heartbeat);
    ping.tick().await;
    let why = loop {
        let msg = tokio::select! {
            biased;
            Some(c) = control_rx.recv() => text(&c),
            Some(o) = data_rx.recv() => match o {
                Ordered::Data(conn, bytes) => Message::Binary(wain_relay::encode_data(conn, &bytes).into()),
                Ordered::End(conn) => text(&Control::End { conn }),
            },
            _ = ping.tick() => Message::Ping(Default::default()),
            _ = ping_now.notified() => Message::Ping(Default::default()),
            else => break "closed".to_string(),
        };
        match tokio::time::timeout(timeouts.write, sink.send(msg)).await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => break format!("write: {e}"),
            Err(_) => break format!("write timed out after {}s", timeouts.write.as_secs()),
        }
    };
    let _ = tokio::time::timeout(CLOSE_TIMEOUT, sink.close()).await;
    why
}

async fn next_control<S>(ws: &mut S) -> Option<Control>
where
    S: futures_util::Stream<Item = std::result::Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin,
{
    while let Some(Ok(msg)) = ws.next().await {
        if let Message::Text(t) = msg {
            return serde_json::from_str(&t).ok();
        }
    }
    None
}

fn text(c: &Control) -> Message {
    Message::Text(serde_json::to_string(c).expect("controls serialize").into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_bridge_url_keeps_the_key_and_gains_the_path() {
        assert_eq!(bridge_url("wss://relay.wainhq.com"), "wss://relay.wainhq.com/v1/bridge");
        assert_eq!(bridge_url("https://relay.wainhq.com/?key=abc"), "wss://relay.wainhq.com/v1/bridge?key=abc");
        assert_eq!(bridge_url("ws://127.0.0.1:8080/v1/bridge?key=k"), "ws://127.0.0.1:8080/v1/bridge?key=k");
        assert_eq!(redact("wss://r/v1/bridge?key=secret"), "wss://r/v1/bridge?…");
    }

    #[test]
    fn every_server_takes_the_relay_unless_one_is_named() {
        assert_eq!(choose(None), DEFAULT);
        assert_eq!(choose(Some("\n")), DEFAULT, "an empty file is no choice");
        assert_eq!(choose(Some("wss://r.test/?key=k\nnotes")), "wss://r.test/?key=k");
        assert_eq!(choose(Some(" OpenTunnel \n")), DEFAULT, "opentunnel is gone, so ours");
    }

    #[test]
    fn a_token_derives_the_same_identity_and_hostname() {
        use ring::signature::KeyPair;
        let token = "a".repeat(64);
        let seed = wain_relay::identity_seed(&token);
        let pair = ring::signature::Ed25519KeyPair::from_seed_unchecked(&seed).unwrap();
        let want = format!("{}.{}", wain_relay::server_id(pair.public_key().as_ref()).to_ascii_lowercase(), wain_relay::DEFAULT_ZONE);
        assert_eq!(wain_relay::hostname_for_token(&token, wain_relay::DEFAULT_ZONE).as_deref(), Some(want.as_str()));
        assert_ne!(wain_relay::identity_seed(&token), wain_relay::identity_seed(&"b".repeat(64)));
        // The files a seeded bridge keeps reload to the same key.
        let dir = std::env::temp_dir().join(format!("wain-relay-seed-{}", std::process::id()));
        let files = Files::at(dir.clone(), Some(seed));
        let made = files.identity().unwrap();
        assert_eq!(made.public_key().as_ref(), pair.public_key().as_ref());
        let again = Files::at(dir.clone(), None).identity().unwrap();
        assert_eq!(again.public_key().as_ref(), pair.public_key().as_ref(), "kept on disk, seed or none");
        // A rotated token remakes the seeded identity: the old holder's key
        // signs as this server no longer, and its certificate is dropped.
        std::fs::write(dir.join("cert.pem"), "stale").unwrap();
        let rotated_seed = wain_relay::identity_seed(&"b".repeat(64));
        let rotated = Files::at(dir.clone(), Some(rotated_seed)).identity().unwrap();
        let rotated_pair = ring::signature::Ed25519KeyPair::from_seed_unchecked(&rotated_seed).unwrap();
        assert_eq!(rotated.public_key().as_ref(), rotated_pair.public_key().as_ref());
        assert_ne!(rotated.public_key().as_ref(), pair.public_key().as_ref());
        assert!(!dir.join("cert.pem").exists(), "the old name's certificate goes with it");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn addresses_drop_the_default_port() {
        assert_eq!(public_url("id.relay.wainhq.com", 443), "https://id.relay.wainhq.com");
        assert_eq!(public_url("id.relay.wainhq.com", 41234), "https://id.relay.wainhq.com:41234");
    }

    #[test]
    fn backoff_stays_under_its_cap() {
        assert!(backoff(0) <= BACKOFF_MIN && backoff(0) >= BACKOFF_MIN / 2);
        assert!((0..40).all(|n| backoff(n) <= BACKOFF_MAX));
    }

    #[test]
    fn a_certificate_is_kept_only_for_its_own_name_and_while_fresh() {
        let key = rcgen::KeyPair::generate().unwrap();
        let mut params = rcgen::CertificateParams::new(vec!["abc.relay.localhost".to_string()]).unwrap();
        let now = time::OffsetDateTime::now_utc();
        params.not_before = now - time::Duration::days(10);
        params.not_after = now + time::Duration::days(80);
        let fresh = params.self_signed(&key).unwrap().pem();
        assert_eq!(check_cert(fresh.as_bytes(), "abc.relay.localhost").unwrap(), Some(true));
        assert_eq!(check_cert(fresh.as_bytes(), "xyz.relay.localhost").unwrap(), None, "another server's name");
        params.not_before = now - time::Duration::days(70);
        params.not_after = now + time::Duration::days(20);
        let old = params.self_signed(&key).unwrap().pem();
        assert_eq!(check_cert(old.as_bytes(), "abc.relay.localhost").unwrap(), Some(false), "past two thirds of its life, still served");
        params.not_after = now - time::Duration::days(1);
        let gone = params.self_signed(&key).unwrap().pem();
        assert_eq!(check_cert(gone.as_bytes(), "abc.relay.localhost").unwrap(), None, "expired");
        assert!(acceptor(fresh.as_bytes(), key.serialize_pem().as_bytes()).is_ok());
    }

    #[tokio::test]
    async fn a_fresh_certificate_that_will_not_load_is_asked_for_again() {
        let dir = std::env::temp_dir().join(format!("wain-relay-files-{}", std::process::id()));
        let files = Files::at(dir.clone(), None);
        let host = "abc.relay.localhost";
        // Issued for a key this home no longer holds.
        let mut params = rcgen::CertificateParams::new(vec![host.to_string()]).unwrap();
        let now = time::OffsetDateTime::now_utc();
        (params.not_before, params.not_after) = (now - time::Duration::days(1), now + time::Duration::days(89));
        let other = rcgen::KeyPair::generate().unwrap();
        let cert = params.self_signed(&other).unwrap().pem();
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(files.cert_path(), &cert).unwrap();
        let tls_key = files.tls_key().unwrap();
        assert!(acceptor(cert.as_bytes(), tls_key.serialize_pem().as_bytes()).is_err());
        let bridge = BridgeState {
            identity: files.identity().unwrap(),
            tls_key,
            files,
            target: String::new(),
            scope: "test".into(),
            acceptor: Arc::new(RwLock::new(None)),
            cert_wait: CERT_RETRY,
            timeouts: Timeouts::default(),
        };
        assert!(bridge.needs_certificate(host).await, "fresh on disk, but nothing serves it");
        let (loaded, fresh) = bridge.load_kept(host).await;
        assert!(loaded.is_none() && !fresh, "and the session-start load asks again at once");
        let loaded = acceptor(cert.as_bytes(), other.serialize_pem().as_bytes()).unwrap();
        *bridge.acceptor.write().unwrap() = Some(loaded);
        assert!(!bridge.needs_certificate(host).await, "loaded and fresh");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A visitor's handshake here, and the app's own `wss://` and reqwest
    /// clients, which build on the process default `install_tls` sets.
    #[tokio::test]
    async fn tls_here_and_through_the_default_client_is_post_quantum() {
        use rustls::crypto::{aws_lc_rs, CryptoProvider};
        use rustls::NamedGroup;
        crate::install_tls();
        let key = rcgen::KeyPair::generate().unwrap();
        let cert = rcgen::CertificateParams::new(vec!["abc.relay.localhost".to_string()]).unwrap().self_signed(&key).unwrap();
        let mut roots = rustls::RootCertStore::empty();
        roots.add(cert.der().clone()).unwrap();
        let handshake = |server: TlsAcceptor, client: rustls::ClientConfig| async move {
            let (a, b) = tokio::io::duplex(1 << 16);
            let name = rustls::pki_types::ServerName::try_from("abc.relay.localhost").unwrap();
            let (served, dialed) = tokio::join!(server.accept(a), tokio_rustls::TlsConnector::from(Arc::new(client)).connect(name, b));
            let group = |g: Option<&'static dyn rustls::crypto::SupportedKxGroup>| g.map(|g| g.name());
            (group(served.unwrap().get_ref().1.negotiated_key_exchange_group()), group(dialed.unwrap().get_ref().1.negotiated_key_exchange_group()))
        };
        let ours = acceptor(cert.pem().as_bytes(), key.serialize_pem().as_bytes()).unwrap();
        let default = rustls::ClientConfig::builder().with_root_certificates(roots.clone()).with_no_client_auth();
        let hybrid = Some(NamedGroup::X25519MLKEM768);
        assert_eq!(handshake(ours.clone(), default.clone()).await, (hybrid, hybrid));

        // An app or server from before, on ring, offers no ML-KEM: both ways
        // still connect, on X25519.
        let classic = || CryptoProvider {
            kx_groups: vec![aws_lc_rs::kx_group::X25519, aws_lc_rs::kx_group::SECP256R1, aws_lc_rs::kx_group::SECP384R1],
            ..aws_lc_rs::default_provider()
        };
        let old_client = rustls::ClientConfig::builder_with_provider(Arc::new(classic()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_root_certificates(roots)
            .with_no_client_auth();
        let mut old_server = rustls::ServerConfig::builder_with_provider(Arc::new(classic()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![cert.der().clone()], rustls::pki_types::PrivateKeyDer::Pkcs8(key.serialize_der().into()))
            .unwrap();
        old_server.alpn_protocols = vec![b"http/1.1".to_vec()];
        let x25519 = Some(NamedGroup::X25519);
        assert_eq!(handshake(ours, old_client).await, (x25519, x25519));
        assert_eq!(handshake(TlsAcceptor::from(Arc::new(old_server)), default).await, (x25519, x25519));
    }

    #[test]
    fn an_unreadable_key_is_never_replaced() {
        let dir = std::env::temp_dir().join(format!("wain-relay-key-{}", std::process::id()));
        let files = Files::at(dir.clone(), None);
        // A directory where the key should be: unreadable, and not missing.
        std::fs::create_dir_all(dir.join("identity.pk8")).unwrap();
        assert!(files.identity().is_err());
        assert!(dir.join("identity.pk8").is_dir(), "left as it was");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// How a test relay misbehaves once the bridge attaches, or before it.
    #[derive(Clone, Copy)]
    enum RelayBehaviour {
        /// Drops the socket with no close frame and no TLS close_notify.
        CloseNow,
        /// Attaches, then never sends or answers again.
        Silent,
        /// Accepts the socket, then never sends the challenge.
        SilentAttach,
    }

    /// A relay on loopback doing one bad thing. Answers the bridge URL.
    async fn fake_relay(behaviour: RelayBehaviour) -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            if matches!(behaviour, RelayBehaviour::SilentAttach) {
                std::future::pending::<()>().await;
                return;
            }
            let challenge = Control::Challenge { protocol: wain_relay::PROTOCOL, nonce: "test".into() };
            ws.send(text(&challenge)).await.unwrap();
            ws.next().await;
            let attached = Control::Attached { id: "testid".into(), hostname: "testid.relay.localhost".into(), port: 443, instance: "test".into() };
            ws.send(text(&attached)).await.unwrap();
            match behaviour {
                RelayBehaviour::CloseNow => drop(ws),
                RelayBehaviour::Silent | RelayBehaviour::SilentAttach => std::future::pending::<()>().await,
            }
        });
        (format!("ws://{addr}"), handle)
    }

    fn test_bridge(dir: PathBuf, timeouts: Timeouts) -> BridgeState {
        let rng = ring::rand::SystemRandom::new();
        let pkcs8 = ring::signature::Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        BridgeState {
            identity: ring::signature::Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap(),
            tls_key: rcgen::KeyPair::generate().unwrap(),
            files: Files::at(dir, None),
            target: "127.0.0.1:1".into(),
            scope: "test".into(),
            acceptor: Arc::new(RwLock::new(None)),
            cert_wait: CERT_RETRY,
            timeouts,
        }
    }

    fn test_timeouts() -> Timeouts {
        Timeouts { attach: Duration::from_millis(300), idle: Duration::from_millis(200), write: Duration::from_millis(300), heartbeat: Duration::from_millis(50) }
    }

    fn test_dir(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!("wain-relay-{name}-{}-{}", std::process::id(), uuid::Uuid::new_v4().simple()))
    }

    /// One bad relay against one bridge session: the session must end in a
    /// retry, with a reason, inside the test's patience.
    async fn session_against(behaviour: RelayBehaviour) -> String {
        let (url, relay) = fake_relay(behaviour).await;
        let dir = test_dir("session");
        let mut bridge = test_bridge(dir.clone(), test_timeouts());
        let (tx, _rx) = watch::channel(Status { state: State::Connecting, url: None, last_error: None });
        let end = tokio::time::timeout(Duration::from_secs(5), bridge.session(&url, &tx, &Kick::default()))
            .await
            .expect("the session notices and ends");
        relay.abort();
        let _ = std::fs::remove_dir_all(dir);
        match end {
            End::Retry { reason, .. } => reason,
            End::Fatal(why) => panic!("a bad relay is retried, not fatal: {why}"),
        }
    }

    #[tokio::test]
    async fn a_relay_closing_tcp_without_close_notify_drops_the_bridge() {
        let reason = session_against(RelayBehaviour::CloseNow).await;
        assert!(reason.contains("read:") || reason.contains("eof") || reason.contains("closed"), "{reason}");
    }

    #[tokio::test]
    async fn a_relay_going_silent_after_attach_drops_the_bridge() {
        let reason = session_against(RelayBehaviour::Silent).await;
        assert!(reason.contains("silent"), "{reason}");
    }

    #[tokio::test]
    async fn a_relay_never_answering_the_challenge_drops_the_bridge() {
        let reason = session_against(RelayBehaviour::SilentAttach).await;
        assert!(reason.contains("timed out"), "{reason}");
    }

    /// A sink that never takes a frame: the relay that stopped reading.
    struct StallSink;

    impl futures_util::Sink<Message> for StallSink {
        type Error = tokio_tungstenite::tungstenite::Error;

        fn poll_ready(self: std::pin::Pin<&mut Self>, _cx: &mut std::task::Context<'_>) -> std::task::Poll<std::result::Result<(), Self::Error>> {
            std::task::Poll::Pending
        }

        fn start_send(self: std::pin::Pin<&mut Self>, _item: Message) -> std::result::Result<(), Self::Error> {
            Ok(())
        }

        fn poll_flush(self: std::pin::Pin<&mut Self>, _cx: &mut std::task::Context<'_>) -> std::task::Poll<std::result::Result<(), Self::Error>> {
            std::task::Poll::Pending
        }

        fn poll_close(self: std::pin::Pin<&mut Self>, _cx: &mut std::task::Context<'_>) -> std::task::Poll<std::result::Result<(), Self::Error>> {
            std::task::Poll::Ready(Ok(()))
        }
    }

    #[tokio::test]
    async fn a_writer_whose_relay_stopped_reading_gives_up() {
        let (control_tx, control_rx) = mpsc::unbounded_channel();
        let (_data_tx, data_rx) = mpsc::channel(1);
        let timeouts = Timeouts { write: Duration::from_millis(100), heartbeat: Duration::from_secs(3600), ..test_timeouts() };
        let writer = tokio::spawn(write_bridge(StallSink, control_rx, data_rx, Arc::new(Notify::new()), timeouts));
        control_tx.send(Control::Window { conn: 1, bytes: 8 }).unwrap();
        let why = tokio::time::timeout(Duration::from_secs(2), writer).await.expect("the writer gives up").unwrap();
        assert!(why.contains("timed out"), "{why}");
    }
}
