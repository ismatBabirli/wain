//! `wain-relay`: Remote access for Wain servers, in place of opentunnel. See
//! README.md for the design and what a deploy needs.

mod bridge;
mod guard;
mod issuer;
mod limits;
mod log;
mod own;
mod plain;
mod proxy;
mod sni;
mod visitor;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use tokio::net::TcpListener;

use crate::issuer::{CaSettings, Challenges, Issuer, Issuing};

pub struct Relay {
    /// The relay's own name, `relay.wainhq.com`; servers are `<id>.` this.
    pub zone: String,
    /// The port visitors dial, given to each server for its address: 443,
    /// bar a relay under test.
    pub public_port: u16,
    pub instance: String,
    pub keys: Keys,
    pub limits: Arc<limits::Limits>,
    pub registry: bridge::Registry,
    pub issuing: Issuing,
    pub own: visitor::Own,
    /// TLS-ALPN-01 answers, for CAs checking a name.
    pub challenges: Challenges,
    /// Behind a proxy sending PROXY v2 (`RELAY_PROXY_PROTOCOL=1`): every
    /// connection's address is read from its header.
    pub proxied: bool,
    /// Set on SIGTERM: a server told to reconnect must not reattach here.
    pub draining: std::sync::atomic::AtomicBool,
}

/// Named keys, as `RELAY_KEYS=name:key,name:key`, so a contributor's server
/// is named in the logs; never the key. Anyone may attach without one, bar a
/// relay closed with `RELAY_CLOSED=1`, which takes named keys alone.
pub struct Keys {
    keys: Vec<(String, String)>,
    closed: bool,
}

impl Keys {
    fn parse(raw: &str, closed: bool) -> Self {
        let keys = raw
            .split(',')
            .filter_map(|pair| pair.trim().split_once(':'))
            .filter(|(_, k)| k.len() >= 16)
            .map(|(n, k)| (n.to_string(), k.to_string()))
            .collect();
        Self { keys, closed }
    }

    /// Who a bridge's `key` names for the logs: the person, `public`, or `None` where refused.
    pub fn label(&self, given: Option<&str>) -> Option<String> {
        if let Some(given) = given {
            for (name, key) in &self.keys {
                if same(given.as_bytes(), key.as_bytes()) {
                    return Some(name.clone());
                }
            }
        }
        (!self.closed).then(|| "public".to_string())
    }
}

/// Equal-time compare, so a key cannot be read back off how fast it fails.
fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.trim().is_empty())
}

fn port(name: &str, default: u16) -> u16 {
    env(name).and_then(|v| v.parse().ok()).unwrap_or(default)
}

/// Every address on `port`, IPv4 alone where the host has no IPv6, as a
/// container often has not.
async fn bind(port: u16) -> TcpListener {
    let bound = match TcpListener::bind(("::", port)).await {
        Ok(listener) => Ok(listener),
        Err(_) => TcpListener::bind(("0.0.0.0", port)).await,
    };
    bound.unwrap_or_else(|e| fail(&format!("port {port}: {e}")))
}

/// The CAs to ask, in order: Google Trust Services and ZeroSSL where their
/// EAB keys are given (`GOOGLE_EAB_KID`, `GOOGLE_EAB_HMAC_KEY`, and the same
/// for `ZEROSSL_`), then Let's Encrypt unless turned off.
/// `ACME_*_DIRECTORY` and `ACME_ROOT_CERT` point them at a test CA.
fn cas() -> Vec<CaSettings> {
    let root_cert = env("ACME_ROOT_CERT");
    let mut cas = Vec::new();
    for (name, directory) in [
        ("google", "https://dv.acme-v02.api.pki.goog/directory"),
        ("zerossl", instant_acme::ZeroSsl::Production.url()),
    ] {
        let up = name.to_ascii_uppercase();
        if let (Some(kid), Some(hmac)) = (env(&format!("{up}_EAB_KID")), env(&format!("{up}_EAB_HMAC_KEY"))) {
            cas.push(CaSettings {
                name: name.into(),
                directory: env(&format!("ACME_{up}_DIRECTORY")).unwrap_or_else(|| directory.into()),
                eab: Some((kid, hmac)),
                root_cert: root_cert.clone(),
            });
        }
    }
    if env("RELAY_NO_LETSENCRYPT").as_deref() != Some("1") {
        cas.push(CaSettings {
            name: "letsencrypt".into(),
            directory: env("ACME_LETSENCRYPT_DIRECTORY").unwrap_or_else(|| instant_acme::LetsEncrypt::Production.url().into()),
            eab: None,
            root_cert,
        });
    }
    cas
}

#[tokio::main]
async fn main() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let https_port = port("HTTPS_PORT", 443);
    let health_port = port("HEALTH_PORT", 8080);
    let proxied = env("RELAY_PROXY_PROTOCOL").as_deref() == Some("1");
    let zone = env("RELAY_ZONE").unwrap_or_else(|| "relay.localhost".into()).to_ascii_lowercase();
    let public_port = port("RELAY_PUBLIC_PORT", https_port);
    // systemd's StateDirectory= names it; anywhere else, beside the process.
    let state = PathBuf::from(env("STATE_DIRECTORY").or_else(|| env("RELAY_STATE_DIR")).unwrap_or_else(|| "state".into()));
    if let Err(e) = std::fs::create_dir_all(&state) {
        fail(&format!("{}: {e}", state.display()));
    }
    let instance = env("RELAY_INSTANCE").unwrap_or_else(|| wain_relay::encode_key(&bridge::random::<6>()));
    let keys = Keys::parse(&env("RELAY_KEYS").unwrap_or_default(), env("RELAY_CLOSED").as_deref() == Some("1"));
    let limits = Arc::new(limits::Limits::default());
    tokio::spawn(limits.clone().keep(state.join("blocked")));

    let challenges = Challenges::default();
    let issuer = if let Some(dir) = env("RELAY_DEV_CA") {
        let days = env("RELAY_DEV_DAYS").and_then(|d| d.parse().ok()).unwrap_or(90);
        Issuer::Dev(issuer::Dev::open(dir.into(), days).unwrap_or_else(|e| fail(&e)))
    } else {
        Issuer::Acme(issuer::Acme::open(cas(), &state, env("ACME_EMAIL"), challenges.clone()).await)
    };

    let relay = Arc::new(Relay {
        zone,
        public_port,
        instance,
        keys,
        limits,
        registry: bridge::Registry::default(),
        issuing: Issuing::new(issuer),
        own: Default::default(),
        challenges,
        proxied,
        draining: Default::default(),
    });
    let https = bind(https_port).await;
    let health = bind(health_port).await;
    log!(
        "relay.start",
        instance = relay.instance,
        zone = relay.zone,
        https = https_port,
        health = health_port,
        proxied = relay.proxied,
        public_port = relay.public_port,
        state = state.display(),
        keys = relay.keys.keys.len(),
        closed = relay.keys.closed,
    );
    tokio::spawn(visitor::listen(relay.clone(), https));
    tokio::spawn(plain::listen(relay.clone(), health));
    tokio::spawn(own::keep(relay.clone(), state));

    shutdown_signal().await;
    // Every server reconnects at once, onto whichever relay replaces this one.
    let (bridges, _) = relay.registry.counts();
    log!("relay.drain", bridges = bridges);
    relay.draining.store(true, std::sync::atomic::Ordering::SeqCst);
    relay.registry.drain("relay restarting");
    tokio::time::sleep(Duration::from_millis(500)).await;
}

fn fail(why: &str) -> ! {
    log!("relay.fatal", reason = why);
    std::process::exit(1)
}

async fn shutdown_signal() {
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("SIGTERM handler");
    tokio::select! {
        _ = term.recv() => {}
        _ = tokio::signal::ctrl_c() => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_name_their_holder_and_nobody_else() {
        let keys = Keys::parse("ismat:aaaaaaaaaaaaaaaa, alice:bbbbbbbbbbbbbbbb,short:abc", true);
        assert_eq!(keys.label(Some("aaaaaaaaaaaaaaaa")).as_deref(), Some("ismat"));
        assert_eq!(keys.label(Some("bbbbbbbbbbbbbbbb")).as_deref(), Some("alice"));
        assert_eq!(keys.label(Some("abc")), None, "a short key is never taken");
        assert_eq!(keys.label(None), None);
        let open = Keys::parse("ismat:aaaaaaaaaaaaaaaa", false);
        assert_eq!(open.label(None).as_deref(), Some("public"));
        assert_eq!(open.label(Some("aaaaaaaaaaaaaaaa")).as_deref(), Some("ismat"));
    }
}
