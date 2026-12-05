//! Wain Cloud on the machine's side (#857): a `wain-serve` on the machine the
//! control plane started for one task, on boat or Instabox. It names its
//! machine and keeps it up while it works, saying whether it is idle (#256).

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
}

/// Tells the control plane, every minute, whether this machine is working, so
/// a busy one keeps pushing its auto-stop out, with the idle report behind
/// that answer. Runs for the life of the server; `cloud.json` is read per
/// beat, so one written after start counts.
pub async fn heartbeat(home: PathBuf, sandbox: String) {
    let mut every = tokio::time::interval(HEARTBEAT_EVERY);
    every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // Said once per change, not once a minute.
    let mut last = String::new();
    loop {
        every.tick().await;
        let report = crate::idle::report().await;
        let said = match beat(&home, &sandbox, &report).await {
            Ok(true) => "ok".to_string(),
            Ok(false) => continue,
            Err(e) => format!("{e:#}"),
        };
        if said != last {
            eprintln!("[cloud] heartbeat: {said}");
            last = said;
        }
    }
}

/// One `POST <url>/heartbeat`. `Ok(false)` where this home has no `cloud.json`.
/// `busy` stays beside the report for a control plane that reads only it.
async fn beat(home: &Path, sandbox: &str, report: &crate::idle::IdleReport) -> Result<bool> {
    let Ok(text) = tokio::fs::read_to_string(home.join(CLOUD_FILE)).await else {
        return Ok(false);
    };
    let cloud: CloudFile = serde_json::from_str(&text).context("cloud.json is not {url, secret}")?;
    let url = format!("{}/heartbeat", cloud.url.trim_end_matches('/'));
    let answer = crate::http()
        .post(&url)
        .bearer_auth(cloud.secret.trim())
        .json(&serde_json::json!({ "sandbox": sandbox, "busy": !report.idle, "idle": report, "disk": report.disk }))
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .with_context(|| format!("could not reach {url}"))?;
    if !answer.status().is_success() {
        anyhow::bail!("{url} answered {}", answer.status());
    }
    Ok(true)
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
    async fn a_beat_posts_the_sandbox_and_whether_it_is_busy() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let home = temp_home();
        assert!(!beat(&home, "bx_23456789", &report(true)).await.unwrap(), "no cloud.json, no beat");

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        std::fs::write(
            home.join(CLOUD_FILE),
            format!(r#"{{"url":"http://127.0.0.1:{port}/api/cloud/","secret":"machine-secret"}}"#),
        )
        .unwrap();
        let received = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut buf = [0; 4096];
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
            while !whole(&request) {
                let n = socket.read(&mut buf).await.unwrap();
                assert!(n > 0, "closed early");
                request.extend_from_slice(&buf[..n]);
            }
            socket.write_all(b"HTTP/1.1 204 No Content\r\n\r\n").await.unwrap();
            String::from_utf8(request).unwrap()
        });

        assert!(beat(&home, "bx_23456789", &report(true)).await.unwrap());
        let request = received.await.unwrap();
        let (head, body) = request.split_once("\r\n\r\n").unwrap();
        assert!(head.starts_with("POST /api/cloud/heartbeat HTTP/1.1\r\n"), "{head}");
        assert!(head.to_ascii_lowercase().contains("authorization: bearer machine-secret\r\n"), "{head}");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(body).unwrap(),
            serde_json::json!({
                "sandbox": "bx_23456789",
                "busy": true,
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
        std::fs::remove_dir_all(&home).unwrap();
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
        let err = beat(&home, "bx_23456789", &report(false)).await.unwrap_err();
        assert!(err.to_string().contains("401"), "{err:#}");
        std::fs::remove_dir_all(&home).unwrap();
    }
}
