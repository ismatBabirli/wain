use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    future::Future,
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use tokio::sync::{Mutex, RwLock, RwLockReadGuard, RwLockWriteGuard};
use uuid::Uuid;

use crate::{
    session::{manager, SendOutcome},
    sink::Sink,
    store,
};

const STATE_FILE: &str = "cloud-pause.json";
static PAUSE: RwLock<Option<Request>> = RwLock::const_new(None);
static HOLD: AtomicBool = AtomicBool::new(false);
static DELIVERY: Mutex<Option<(String, Uuid, serde_json::Value)>> = Mutex::const_new(None);
tokio::task_local! {
    static MESSAGE: (String, String);
}

/// Gives the delivery event and the queue entry the same identity as the request.
pub(crate) fn message_id(session: &str) -> Option<String> {
    MESSAGE
        .try_with(|(owner, id)| (owner == session).then(|| id.clone()))
        .ok()
        .flatten()
}

#[derive(Clone, Copy, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Phase {
    Scheduled,
    Pausing,
    Failed,
}

#[derive(Clone, Deserialize, Serialize)]
struct Request {
    session: String,
    id: Uuid,
    phase: Phase,
    stop: bool,
}

/// A suspended task may come back through a restored disk instead of memory.
pub(crate) async fn restore(home: &Path, sink: &Sink) {
    let Ok(bytes) = tokio::fs::read(home.join(STATE_FILE)).await else {
        return;
    };
    let Ok(request) = serde_json::from_slice::<Request>(&bytes) else {
        return;
    };
    let id = request.id;
    let restart = request.phase != Phase::Failed;
    *PAUSE.write().await = Some(request);
    HOLD.store(true, Ordering::Release);
    if restart {
        spawn(id, sink.clone());
    }
}

async fn save(request: Option<&Request>) -> Result<()> {
    let path = store::get_home_app_dir().await?.join(STATE_FILE);
    match request {
        Some(request) => store::write_atomic(&path, serde_json::to_vec(request)?).await,
        None => match tokio::fs::remove_file(path).await {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.into()),
        },
    }
}

/// Used at turn completion before reserving a slot for held work.
pub(crate) fn holds_queue() -> bool {
    HOLD.load(Ordering::Acquire)
}

/// Never wait on a pause writer from the agent's read loop.
pub(crate) fn queue_guard() -> Option<SendGuard> {
    PAUSE
        .try_read()
        .ok()
        .filter(|guard| guard.is_none())
        .map(SendGuard)
}

pub(crate) struct SendGuard(RwLockReadGuard<'static, Option<Request>>);

impl SendGuard {
    pub(crate) fn scheduled(&self) -> bool {
        self.0
            .as_ref()
            .is_some_and(|request| request.phase == Phase::Scheduled)
    }
}

/// A send can lift the fence once the control plane confirms the same pause ended.
pub(crate) async fn before_send(user_send: bool) -> Result<SendGuard> {
    let guard = PAUSE.read().await;
    let Some(request) = guard.as_ref() else {
        return Ok(SendGuard(guard));
    };
    if request.phase == Phase::Scheduled {
        return Ok(SendGuard(guard));
    }
    let (id, phase) = (request.id, request.phase);
    drop(guard);
    if user_send {
        let status = crate::cloud_machine::manual_pause(id, true).await?;
        if status == "resumed"
            || (phase == Phase::Failed && matches!(status.as_str(), "failed" | "unknown"))
        {
            let mut state = PAUSE.write().await;
            if state
                .as_ref()
                .is_some_and(|r| r.id == id && r.phase == phase)
            {
                save(None).await?;
                *state = None;
                HOLD.store(false, Ordering::Release);
                return Ok(SendGuard(RwLockWriteGuard::downgrade(state)));
            }
        }
    }
    bail!("The Cloud machine is pausing. Try again when it is ready.")
}

/// Returns the current fence state, including failures while the machine stays awake.
pub(crate) async fn status() -> serde_json::Value {
    let current = PAUSE.read().await.as_ref().map(|r| (r.id, r.phase));
    if let Some((id, Phase::Pausing)) = current {
        if crate::cloud_machine::manual_pause(id, true)
            .await
            .as_deref()
            .is_ok_and(|phase| phase == "failed")
        {
            let mut state = PAUSE.write().await;
            if let Some(request) = state
                .as_mut()
                .filter(|r| r.id == id && r.phase == Phase::Pausing)
            {
                request.phase = Phase::Failed;
                if let Err(e) = save(Some(request)).await {
                    eprintln!("[cloud pause] {e:#}");
                }
            }
        }
    }
    serde_json::json!({ "phase": PAUSE.read().await.as_ref().map(|r| r.phase) })
}

/// Runs the selected pause action on the task server so every client shares the same boundary.
pub(crate) async fn change(
    session: String,
    action: String,
    sink: Sink,
) -> Result<serde_json::Value, String> {
    change_inner(session, &action, &sink)
        .await
        .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "phase": PAUSE.read().await.as_ref().map(|r| r.phase) }))
}

async fn change_inner(session: String, action: &str, sink: &Sink) -> Result<()> {
    if !crate::cloud_machine::can_pause_task().await {
        bail!("Not a Cloud task machine.");
    }
    let mut state = PAUSE.write().await;
    if action == "cancel" {
        if state
            .as_ref()
            .is_some_and(|r| r.phase == Phase::Scheduled && r.session == session)
        {
            if !manager().turn_in_flight(&session).await {
                bail!("The Cloud machine is already pausing.");
            }
            save(None).await?;
            *state = None;
            HOLD.store(false, Ordering::Release);
        }
        return Ok(());
    }
    let busy = manager().turn_in_flight(&session).await;
    let request = match (action, state.as_ref()) {
        ("retry", Some(r)) if r.phase == Phase::Failed && r.session == session => Request {
            phase: Phase::Pausing,
            ..r.clone()
        },
        ("after_reply" | "now" | "stop", None) => {
            if action == "now" && busy {
                bail!("The task is replying. Choose when to pause.");
            }
            if store::get_session_index_item(&session).await?.is_none() {
                bail!("Session not found");
            }
            Request {
                session,
                id: Uuid::new_v4(),
                stop: action == "stop" && busy,
                phase: if action == "after_reply" && busy {
                    Phase::Scheduled
                } else {
                    Phase::Pausing
                },
            }
        }
        _ => bail!("The pause state changed. Try again."),
    };
    save(Some(&request)).await?;
    let id = request.id;
    *state = Some(request);
    HOLD.store(true, Ordering::Release);
    spawn(id, sink.clone());
    Ok(())
}

fn spawn(id: Uuid, sink: Sink) {
    tokio::spawn(async move {
        if let Err(e) = run(id, &sink).await {
            eprintln!("[cloud pause] {e:#}");
            let mut state = PAUSE.write().await;
            if let Some(request) = state.as_mut().filter(|r| r.id == id) {
                request.phase = Phase::Failed;
                if let Err(e) = save(Some(request)).await {
                    eprintln!("[cloud pause] {e:#}");
                }
            }
        }
    });
}

/// Reconciles a lost acknowledgement before a client retries any upload or send.
pub(crate) async fn receipt(session: &str, id: Uuid) -> Result<Option<SendOutcome>> {
    let recent = DELIVERY.lock().await;
    lookup(&recent, session, id).await
}

async fn lookup(
    recent: &Option<(String, Uuid, serde_json::Value)>,
    session: &str,
    id: Uuid,
) -> Result<Option<SendOutcome>> {
    if let Some((s, n, value)) = recent {
        if s == session && *n == id {
            return Ok(Some(serde_json::from_value(value.clone())?));
        }
    }
    match tokio::fs::read(receipt_path(session, id).await?).await {
        Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes)?)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

async fn run(id: Uuid, sink: &Sink) -> Result<()> {
    let (session, stop) = {
        let state = PAUSE.read().await;
        let Some(request) = state.as_ref().filter(|r| r.id == id) else {
            return Ok(());
        };
        (request.session.clone(), request.stop)
    };
    if stop && manager().turn_in_flight(&session).await {
        manager().interrupt(&session, sink).await?;
    }
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while manager().turn_in_flight(&session).await {
        if !PAUSE.read().await.as_ref().is_some_and(|r| r.id == id) {
            return Ok(());
        }
        if stop && tokio::time::Instant::now() >= deadline {
            bail!("The reply did not stop.");
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    {
        let mut state = PAUSE.write().await;
        let Some(request) = state.as_mut().filter(|r| r.id == id) else {
            return Ok(());
        };
        request.phase = Phase::Pausing;
        save(Some(request)).await?;
    }
    match crate::cloud_machine::manual_pause(id, false)
        .await?
        .as_str()
    {
        "paused" | "pausing" | "resumed" => Ok(()),
        _ => bail!("Cloud did not accept the pause."),
    }
}

/// A persisted receipt answers a replay even when the original connection lost its reply.
pub(crate) async fn deliver(
    session: &str,
    id: Uuid,
    send: impl Future<Output = Result<SendOutcome>>,
) -> Result<SendOutcome> {
    let mut recent = DELIVERY.lock().await;
    if let Some(outcome) = lookup(&recent, session, id).await? {
        return Ok(outcome);
    }
    let path = receipt_path(session, id).await?;
    let outcome = MESSAGE
        .scope((session.to_owned(), id.to_string()), send)
        .await?;
    let value = serde_json::to_value(&outcome)?;
    *recent = Some((session.to_owned(), id, value.clone()));
    store::write_atomic(&path, serde_json::to_vec(&value)?).await?;
    Ok(outcome)
}

async fn receipt_path(session: &str, id: Uuid) -> Result<std::path::PathBuf> {
    let session = Uuid::parse_str(session).context("Invalid session identity")?;
    let dir = store::get_home_app_dir()
        .await?
        .join("cloud-delivery")
        .join(session.to_string());
    tokio::fs::create_dir_all(&dir).await?;
    Ok(dir.join(id.to_string()))
}
