//! Wain Cloud on the machine's side (#857): a `wain-serve` on the machine the
//! control plane started for one task, on boat or Instabox. It names its
//! machine and keeps it up while it works, saying whether it is idle (#256).
//! On a bot's own machine (#258) it also says the bot's name and face and its
//! next routine, so Cloud wakes it in time, and asks before running a routine
//! late whether Cloud skipped it while the machine slept.

use anyhow::{Context, Result};
use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Where the control plane leaves its address and this machine's secret, at
/// create.
const CLOUD_FILE: &str = "cloud.json";

const HEARTBEAT_EVERY: Duration = Duration::from_secs(60);

/// Files a provider leaves its machine's id in, read where `BOAT_ID` is unset.
/// Instabox writes its machine's id there, bare, at every boot.
const ID_FILES: &[&str] = &["/etc/instabox/identity"];

/// This machine's id, as its provider names it, or `None` off Wain Cloud.
/// `BOAT_ID` is set for a login alone, and the systemd unit that runs
/// `wain-serve` is not one, so it is read through a login shell, once, at
/// start — after the id files, which cost nothing.
pub async fn machine_id() -> Option<String> {
    if let Some(id) = std::env::var("BOAT_ID").ok().filter(|id| id_shaped(id)) {
        return Some(id);
    }
    if let Some(id) = id_from_files(ID_FILES).await {
        return Some(id);
    }
    // A login shell is how a boat sandbox's unit passes its id here. Windows
    // has no such shell, and waiting ten seconds for one to fail buys nothing.
    #[cfg(not(unix))]
    return None;

    #[cfg(unix)]
    {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into());
        // Behind a marker, since an rc file is free to print on its own.
        let run = tokio::process::Command::new(shell)
            .args(["-l", "-c", "echo __WAIN_BOAT__; printenv BOAT_ID"])
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .output();
        let out = tokio::time::timeout(Duration::from_secs(10), run).await.ok()?.ok()?;
        let out = String::from_utf8(out.stdout).ok()?;
        let id = out.rsplit_once("__WAIN_BOAT__\n")?.1.trim();
        id_shaped(id).then(|| id.to_string())
    }
}

/// [`machine_id`], asked once for the life of the server.
pub async fn sandbox() -> Option<String> {
    static ID: tokio::sync::OnceCell<Option<String>> = tokio::sync::OnceCell::const_new();
    ID.get_or_init(machine_id).await.clone()
}

/// The first of `paths` holding an id alone.
async fn id_from_files(paths: &[impl AsRef<Path>]) -> Option<String> {
    for path in paths {
        if let Ok(text) = tokio::fs::read_to_string(path).await {
            let id = text.trim();
            if id_shaped(id) {
                return Some(id.to_string());
            }
        }
    }
    None
}

/// Any provider's id shape — boat's `bx_…`, Instabox's `m_…` — letters,
/// digits, `_` and `-`, starting with a letter or digit. Checked because the
/// value lands in a request; the control plane checks its provider's own
/// shape again.
fn id_shaped(id: &str) -> bool {
    id.len() <= 64
        && id.bytes().next().is_some_and(|b| b.is_ascii_alphanumeric())
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

#[derive(Deserialize)]
struct CloudFile {
    url: String,
    secret: String,
    /// `task` or `bot`; a file from before bots says nothing, and is a task's.
    #[serde(default)]
    kind: Option<String>,
    /// The IANA zone a bot's routines keep, the user's where they made it.
    #[serde(default)]
    timezone: Option<String>,
}

impl CloudFile {
    fn bot(&self) -> bool {
        self.kind.as_deref() == Some("bot")
    }
}

/// Where a bot's Cloud machine reaches the control plane, and its secret.
pub struct BotFile {
    pub url: String,
    pub secret: String,
}

async fn read_cloud_file(home: &Path) -> Option<CloudFile> {
    serde_json::from_str(&tokio::fs::read_to_string(home.join(CLOUD_FILE)).await.ok()?).ok()
}

/// The manual controls are available on machines provisioned for Cloud tasks.
pub(crate) async fn can_pause_task() -> bool {
    let Ok(home) = crate::store::get_home_app_dir().await else { return false };
    read_cloud_file(&home).await.is_some_and(|file| !file.bot())
}

/// Talks to the control plane as this task's machine.
pub(crate) async fn manual_pause(id: uuid::Uuid, status: bool) -> Result<String> {
    let home = crate::store::get_home_app_dir().await?;
    let cloud = read_cloud_file(&home).await.filter(|file| !file.bot()).context("Not a Cloud task machine")?;
    let sandbox = sandbox().await.context("No Cloud machine identity")?;
    let answer = crate::http()
        .post(format!("{}/pause", cloud.url.trim_end_matches('/')))
        .bearer_auth(cloud.secret.trim())
        .json(&serde_json::json!({ "sandbox": sandbox, "id": id, "status": status }))
        .timeout(Duration::from_secs(20))
        .send()
        .await?
        .error_for_status()?
        .json::<serde_json::Value>()
        .await?;
    Ok(answer["status"].as_str().context("No pause status from Cloud")?.to_owned())
}

/// This server's control plane, where it runs on a bot's own Cloud machine.
pub async fn bot_file() -> Option<BotFile> {
    let home = crate::store::get_home_app_dir().await.ok()?;
    read_cloud_file(&home).await.filter(CloudFile::bot).map(|f| BotFile { url: f.url, secret: f.secret })
}

/// Sets `TZ` to the zone a bot's machine was made in, so its routines' `--at`
/// times are the user's. Runs before the runtime's threads, which must not
/// see the environment move; a `TZ` already set wins.
pub fn prepare() {
    if std::env::var_os("TZ").is_some() {
        return;
    }
    let Some(home) = crate::store::home_override().or_else(|| std::env::home_dir().map(|h| h.join(".wain"))) else { return };
    let Some(zone) = std::fs::read_to_string(home.join(CLOUD_FILE))
        .ok()
        .and_then(|t| serde_json::from_str::<CloudFile>(&t).ok())
        .and_then(|f| f.timezone)
        .filter(|z| zone_shaped(z))
    else {
        return;
    };
    std::env::set_var("TZ", zone);
}

/// An IANA name, `Europe/Istanbul`: nothing that reads as a path or a POSIX rule.
fn zone_shaped(zone: &str) -> bool {
    zone.len() <= 64
        && zone.bytes().next().is_some_and(|b| b.is_ascii_alphabetic())
        && !zone.contains("..")
        && zone.bytes().all(|b| b.is_ascii_alphanumeric() || b"/_+-".contains(&b))
}

/// Tells the control plane, every minute, whether this machine is working, so
/// a busy one keeps pushing its auto-stop out, with the idle report behind
/// that answer. Runs for the life of the server; `cloud.json` is read per
/// beat, so one written after start counts.
pub async fn heartbeat(home: PathBuf, sandbox: String, sink: crate::sink::Sink) {
    let mut every = tokio::time::interval(HEARTBEAT_EVERY);
    every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // Said once per change, not once a minute.
    let mut last = String::new();
    let mut snapshot_wake = None;
    loop {
        every.tick().await;
        let report = crate::idle::report().await;
        let said = match beat(&home, &sandbox, &report, snapshot_wake.as_ref(), async |wake| {
            endpoint_reachable(&home, &wake.url, &sandbox).await
        }).await {
            Ok(Some(reply)) => {
                if reply.snapshot_wake.is_some() && reply.snapshot_wake != snapshot_wake {
                    every.reset_immediately();
                }
                snapshot_wake = reply.snapshot_wake;
                for line in reply.say {
                    tell_bot(line, &sink).await;
                }
                "ok".to_string()
            }
            Ok(None) => {
                snapshot_wake = None;
                continue;
            }
            Err(e) => format!("{e:#}"),
        };
        if said != last {
            eprintln!("[cloud] heartbeat: {said}");
            last = said;
        }
    }
}

/// One `POST <url>/heartbeat`, answering the lines Cloud has for the bot's
/// chat; `Ok(None)` where this home has no `cloud.json`. `busy` stays beside
/// the report for a control plane that reads only it, and `disk` too, which
/// Cloud grows past 90%.
async fn beat(
    home: &Path,
    sandbox: &str,
    report: &crate::idle::IdleReport,
    snapshot_wake: Option<&SnapshotWake>,
    probe: impl AsyncFnOnce(&SnapshotWake) -> bool,
) -> Result<Option<HeartbeatReply>> {
    let Ok(text) = tokio::fs::read_to_string(home.join(CLOUD_FILE)).await else {
        return Ok(None);
    };
    let cloud: CloudFile = serde_json::from_str(&text).context("cloud.json is not {url, secret}")?;
    let mut body = serde_json::json!({
        "sandbox": sandbox, "busy": !report.idle, "idle": report, "disk": report.disk,
        "snapshotWake": "request",
    });
    if cloud.bot() {
        let (bot, next) = bot_report().await;
        body["bot"] = bot;
        body["nextRoutineAt"] = serde_json::json!(next);
    }
    // Probe each echo because a failed heartbeat can retain its challenge.
    if let Some(wake) = snapshot_wake {
        if probe(wake).await {
            body["snapshotWake"] = serde_json::json!(wake.id);
            body["snapshotWakeUrl"] = serde_json::json!(wake.url);
        }
    }
    let url = format!("{}/heartbeat", cloud.url.trim_end_matches('/'));
    let answer = crate::http()
        .post(&url)
        .bearer_auth(cloud.secret.trim())
        .json(&body)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .with_context(|| format!("could not reach {url}"))?;
    if !answer.status().is_success() {
        anyhow::bail!("{url} answered {}", answer.status());
    }
    Ok(Some(heartbeat_reply(&answer.text().await.unwrap_or_default())))
}

#[derive(Debug, Default, PartialEq, Eq)]
struct HeartbeatReply {
    say: Vec<String>,
    snapshot_wake: Option<SnapshotWake>,
}

#[derive(Debug, PartialEq, Eq)]
struct SnapshotWake {
    id: String,
    url: String,
}

/// Proves the published route admits a real Wain client before echoing readiness.
async fn endpoint_reachable(home: &Path, url: &str, sandbox: &str) -> bool {
    let Ok(endpoint) = reqwest::Url::parse(url) else { return false };
    if endpoint.scheme() != "wss" || !endpoint.username().is_empty() || endpoint.password().is_some() {
        return false;
    }
    let Ok(token) = tokio::fs::read_to_string(home.join("serve-token")).await else { return false };
    matches!(tokio::time::timeout(Duration::from_secs(8), crate::machines::admit_cloud_owner(url, token.trim(), sandbox)).await, Ok(Ok(())))
}

/// A wake challenge names the exact endpoint the next heartbeat must prove.
fn heartbeat_reply(body: &str) -> HeartbeatReply {
    let body: serde_json::Value = serde_json::from_str(body).unwrap_or_default();
    let snapshot_wake = body["snapshotWake"].as_str().zip(body["snapshotWakeUrl"].as_str())
        .filter(|(id, _)| uuid::Uuid::parse_str(id).is_ok())
        .map(|(id, url)| SnapshotWake { id: id.to_owned(), url: url.to_owned() });
    HeartbeatReply {
        say: body["say"].as_array().into_iter().flatten().filter_map(|l| l.as_str().map(str::to_string)).collect(),
        snapshot_wake,
    }
}

/// The bot this machine is for, as Cloud lists it, and its next routine: the
/// first bot here, since a bot's machine holds the one it was made for.
async fn bot_report() -> (serde_json::Value, Option<String>) {
    let bot = crate::bots::list_bots().await.ok().and_then(|bots| bots.into_iter().next());
    let face = bot.map(|b| {
        let avatar = b.avatar.map(|a| serde_json::json!({ "shape": a.shape, "hue": a.hue }));
        serde_json::json!({ "name": b.name, "avatar": avatar })
    });
    (face.unwrap_or(serde_json::Value::Null), crate::routines::next_due().await)
}

/// Says `text` in the bot's chat, as a line that is no turn.
async fn tell_bot(text: String, sink: &crate::sink::Sink) {
    let Some(bot) = crate::bots::list_bots().await.ok().and_then(|bots| bots.into_iter().next()) else { return };
    let Some(chat) = crate::bots::chat_of(&bot).await else { return };
    let payload = crate::events::AgentEventPayload::Notice { text, model: None, routine: None };
    if let Err(e) = crate::session::manager().post_event(&chat.session_id, chat.harness, payload, sink).await {
        eprintln!("[cloud] could not tell the bot: {e:#}");
    }
}

/// Asked before a bot's routine runs late: whether Cloud skipped the slot
/// `due` while this machine slept, its org unable to pay, answering the line
/// the bot's chat shows. `None` off a bot's machine, or where Cloud can't be
/// asked: a run late is better than one lost.
pub async fn routine_skipped(due: chrono::DateTime<chrono::Utc>) -> Option<String> {
    let home = crate::store::get_home_app_dir().await.ok()?;
    let cloud = read_cloud_file(&home).await.filter(CloudFile::bot)?;
    let sandbox = sandbox().await?;
    let answer = crate::http()
        .post(format!("{}/routine", cloud.url.trim_end_matches('/')))
        .bearer_auth(cloud.secret.trim())
        .json(&serde_json::json!({ "sandbox": sandbox, "due": due.to_rfc3339() }))
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .ok()?;
    let body: serde_json::Value = answer.json().await.ok()?;
    body["skip"].as_str().map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_home() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("wain-cloud-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(dir.join("sessions")).unwrap();
        dir
    }

    #[test]
    fn only_an_id_shaped_value_is_taken() {
        for good in ["bx_23456789", "m_01kbx4c9qz7r2m8n5t3w6y1a0d", "abc-123"] {
            assert!(id_shaped(good), "{good:?}");
        }
        for bad in ["", "_bx", "-x", "bx_23 456", "bx_../x", "a/b", &format!("bx_{}", "a".repeat(80))] {
            assert!(!id_shaped(bad), "{bad:?}");
        }
    }

    /// Instabox's identity file, bare with a newline; a file holding anything
    /// else is passed over for the next.
    #[tokio::test]
    async fn an_id_file_names_the_machine() {
        let home = temp_home();
        let (junk, file, missing) = (home.join("junk"), home.join("identity"), home.join("missing"));
        std::fs::write(&junk, "not an id\n").unwrap();
        std::fs::write(&file, "m_01kbx4c9qz7r2m8n5t3w6y1a0d\n").unwrap();
        assert_eq!(id_from_files(&[&missing, &junk, &file]).await.as_deref(), Some("m_01kbx4c9qz7r2m8n5t3w6y1a0d"));
        assert_eq!(id_from_files(&[&missing, &junk]).await, None);
        std::fs::remove_dir_all(&home).unwrap();
    }

    fn report(busy: bool) -> crate::idle::IdleReport {
        crate::idle::IdleReport {
            idle: !busy,
            idle_seconds: if busy { 0 } else { 120 },
            last_activity_at: "2026-12-03T10:00:00Z".into(),
            busy: if busy {
                vec![crate::idle::Busy::Turn { session_id: Some("s1".into()), waiting: false }]
            } else {
                Vec::new()
            },
            last: Default::default(),
            disk: Some(crate::idle::Disk { used_bytes: 9 << 30, total_bytes: 10 << 30 }),
        }
    }

    /// The heartbeat as a control plane receives it, off a local listener.
    #[tokio::test]
    async fn a_beat_posts_busy_state_and_probes_again_after_a_failed_reply() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let home = temp_home();
        assert!(beat(&home, "bx_23456789", &report(true), None, async |_| false).await.unwrap().is_none(), "no cloud.json, no beat");

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        std::fs::write(
            home.join(CLOUD_FILE),
            format!(r#"{{"url":"http://127.0.0.1:{port}/api/cloud/","secret":"machine-secret"}}"#),
        )
        .unwrap();
        let challenge = "34950861-d387-42de-b7f5-de3c7856843d";
        let endpoint = "wss://fixture.example.test";
        let received = tokio::spawn(async move {
            // Head, then as much body as it says: the report nests objects,
            // so a chunk ending in `}` is not the end.
            let whole = |r: &[u8]| {
                let text = String::from_utf8_lossy(r);
                let Some((head, body)) = text.split_once("\r\n\r\n") else { return false };
                let len = head
                    .lines()
                    .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().to_string()))
                    .and_then(|v| v.parse::<usize>().ok())
                    .unwrap_or(0);
                body.len() >= len
            };
            let body = format!(r#"{{"snapshotWake":"{challenge}","snapshotWakeUrl":"{endpoint}"}}"#);
            let challenge_reply = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            let mut requests = Vec::new();
            for reply in [
                challenge_reply.as_str(),
                "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                challenge_reply.as_str(),
                "HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n",
            ] {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                let mut buf = [0; 4096];
                while !whole(&request) {
                    let n = socket.read(&mut buf).await.unwrap();
                    assert!(n > 0, "closed early");
                    request.extend_from_slice(&buf[..n]);
                }
                socket.write_all(reply.as_bytes()).await.unwrap();
                requests.push(String::from_utf8(request).unwrap());
            }
            requests
        });

        let reply = beat(&home, "bx_23456789", &report(true), None, async |_| false).await.unwrap().unwrap();
        assert_eq!(reply.snapshot_wake.as_ref().unwrap().id, challenge);
        let wake = reply.snapshot_wake.as_ref();
        assert!(beat(&home, "bx_23456789", &report(true), wake, async |_| true).await.unwrap_err().to_string().contains("503"));
        let retried = beat(&home, "bx_23456789", &report(true), wake, async |_| false).await.unwrap().unwrap();
        assert_eq!(retried, reply);
        assert_eq!(beat(&home, "bx_23456789", &report(true), wake, async |_| true).await.unwrap(), Some(HeartbeatReply::default()));
        let requests = received.await.unwrap();
        let request = &requests[0];
        let (head, body) = request.split_once("\r\n\r\n").unwrap();
        assert!(head.starts_with("POST /api/cloud/heartbeat HTTP/1.1\r\n"), "{head}");
        assert!(head.to_ascii_lowercase().contains("authorization: bearer machine-secret\r\n"), "{head}");
        let body = serde_json::from_str::<serde_json::Value>(body).unwrap();
        assert_eq!(
            body,
            serde_json::json!({
                "sandbox": "bx_23456789",
                "busy": true,
                "snapshotWake": "request",
                "idle": {
                    "idle": false,
                    "idleSeconds": 0,
                    "lastActivityAt": "2026-12-03T10:00:00Z",
                    "busy": [{ "kind": "turn", "sessionId": "s1", "waiting": false }],
                    "last": { "agent": null, "terminal": null, "browser": null, "typing": null },
                    "disk": { "usedBytes": 9u64 << 30, "totalBytes": 10u64 << 30 },
                },
                // Where the control plane reads it to grow the disk.
                "disk": { "usedBytes": 9u64 << 30, "totalBytes": 10u64 << 30 },
            })
        );
        for request in [&requests[1], &requests[3]] {
            let (_, echo) = request.split_once("\r\n\r\n").unwrap();
            let echo: serde_json::Value = serde_json::from_str(echo).unwrap();
            assert_eq!(echo["snapshotWake"], challenge);
            assert_eq!(echo["snapshotWakeUrl"], endpoint);
        }
        let (_, retry) = requests[2].split_once("\r\n\r\n").unwrap();
        let retry: serde_json::Value = serde_json::from_str(retry).unwrap();
        assert_eq!(retry["snapshotWake"], "request");
        assert!(retry.get("snapshotWakeUrl").is_none());
        std::fs::remove_dir_all(&home).unwrap();
    }

    /// A task's beat is answered empty; a bot's may carry lines for its chat.
    #[test]
    fn a_beat_answer_carries_lines_for_the_bot() {
        assert_eq!(heartbeat_reply(""), HeartbeatReply::default());
        assert_eq!(heartbeat_reply(r#"{"say":["This bot's disk is full."]}"#).say, ["This bot's disk is full."]);
        assert_eq!(heartbeat_reply(r#"{"say":[3, "kept"], "snapshotWake":"invalid"}"#).say, ["kept"]);
    }

    #[test]
    fn only_an_iana_zone_is_set() {
        for good in ["Europe/Istanbul", "America/Argentina/Buenos_Aires", "UTC", "Etc/GMT+3"] {
            assert!(zone_shaped(good), "{good:?}");
        }
        for bad in ["", "/etc/passwd", "../x", "Europe/../../x", ":Europe/Istanbul", "EST5EDT,M3.2.0,M11.1.0", "a b"] {
            assert!(!zone_shaped(bad), "{bad:?}");
        }
    }

    #[tokio::test]
    async fn a_refused_beat_says_so() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let home = temp_home();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        std::fs::write(home.join(CLOUD_FILE), format!(r#"{{"url":"http://127.0.0.1:{port}","secret":"wrong"}}"#)).unwrap();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _ = socket.read(&mut [0; 4096]).await;
            socket.write_all(b"HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n").await.unwrap();
        });
        let err = beat(&home, "bx_23456789", &report(false), None, async |_| false).await.unwrap_err();
        assert!(err.to_string().contains("401"), "{err:#}");
        std::fs::remove_dir_all(&home).unwrap();
    }
}
