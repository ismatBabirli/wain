use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    cell::Cell,
    collections::BTreeMap,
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
static DELIVERY: Mutex<BTreeMap<(String, Uuid), serde_json::Value>> = Mutex::const_new(BTreeMap::new());
tokio::task_local! {
    static MESSAGE: Delivery;
    static CLIENT_SEND: ();
}

struct Delivery {
    session: String,
    id: String,
    accepted: Cell<bool>,
}

/// Marks an app's explicit send even when an older client leaves out its device.
pub(crate) async fn from_client<T>(send: impl Future<Output = T>) -> T {
    CLIENT_SEND.scope((), send).await
}

/// Automated follow-ups cannot lift the pause fence.
pub(crate) fn is_client_send() -> bool {
    CLIENT_SEND.try_with(|()| ()).is_ok()
}

/// Gives the delivery event and the queue entry the same identity as the request.
pub(crate) fn message_id(session: &str) -> Option<String> {
    MESSAGE
        .try_with(|message| (message.session == session).then(|| message.id.clone()))
        .ok()
        .flatten()
}

/// Records acceptance of this dispatch, independently of what else a batch drained.
pub(crate) fn accepted(session: &str, id: &str) {
    let _ = MESSAGE.try_with(|message| {
        if message.session == session && message.id == id {
            message.accepted.set(true);
        }
    });
}

/// A dispatch can succeed even when later bookkeeping fails.
pub(crate) fn was_accepted() -> bool {
    MESSAGE.try_with(|message| message.accepted.get()).unwrap_or(false)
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
            if state.is_none() {
                return Ok(SendGuard(RwLockWriteGuard::downgrade(state)));
            }
            if state.as_ref().is_some_and(|r| r.id == id && (status == "resumed" || r.phase == phase)) {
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
    lookup(&recent, session, id, &receipt_path(session, id).await?).await
}

async fn lookup(
    recent: &BTreeMap<(String, Uuid), serde_json::Value>,
    session: &str,
    id: Uuid,
    path: &Path,
) -> Result<Option<SendOutcome>> {
    if let Some(value) = recent.get(&(session.to_owned(), id)) {
        return current_receipt(session, id, serde_json::from_value(value.clone())?).await.map(Some);
    }
    match tokio::fs::read(path).await {
        Ok(bytes) => return current_receipt(session, id, serde_json::from_slice(&bytes)?).await.map(Some),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {},
        Err(e) => return Err(e.into()),
    }
    if !tokio::fs::try_exists(path.with_extension("intent")).await? {
        return Ok(None);
    }

    let id = id.to_string();
    let events = store::list_session_events(session).await?;
    let handed = events.iter().any(|event| event.id == id && matches!(event.payload, crate::events::AgentEventPayload::UserMessage { .. }));
    let queued = crate::session::persisted_message(session, &id).await?;
    if handed || queued.is_some() {
        let issues = store::get_session_index_item(session).await?.map(|item| item.issues).unwrap_or_default();
        return Ok(Some(SendOutcome { queued, issues, ..Default::default() }));
    }
    bail!("The Cloud machine could not confirm this message's delivery. Your draft is still here.")
}

/// Replay acknowledges the original send without putting an old queue row back on screen.
async fn current_receipt(session: &str, id: Uuid, mut outcome: SendOutcome) -> Result<SendOutcome> {
    if outcome.queued.is_some() {
        outcome.queued = crate::session::persisted_message(session, &id.to_string()).await?;
    }
    if let Some(item) = store::get_session_index_item(session).await? {
        outcome.issues = item.issues;
    }
    Ok(outcome)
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
    let path = receipt_path(session, id).await?;
    if let Some(outcome) = lookup(&recent, session, id, &path).await? {
        return Ok(outcome);
    }
    // A message can reach the child even if the command loses its connection or cannot save its receipt.
    let intent = path.with_extension("intent");
    let marker = intent.clone();
    tokio::task::spawn_blocking(move || store::write_private_atomic(&marker, b"pending\n")).await??;
    let message = Delivery { session: session.to_owned(), id: id.to_string(), accepted: Cell::new(false) };
    let (outcome, accepted) = MESSAGE.scope(message, async { (send.await, was_accepted()) }).await;
    let outcome = match outcome {
        Ok(outcome) => outcome,
        Err(error) if accepted => {
            eprintln!("[cloud delivery] {error:#}");
            SendOutcome::default()
        }
        Err(error) => {
            tokio::fs::remove_file(&intent).await?;
            return Err(error);
        }
    };
    let value = serde_json::to_value(&outcome)?;
    if let Err(error) = store::write_atomic(&path, serde_json::to_vec(&value)?).await {
        eprintln!("[cloud delivery receipt] {error:#}");
        recent.insert((session.to_owned(), id), value);
    } else if let Err(error) = tokio::fs::remove_file(intent).await {
        eprintln!("[cloud delivery intent] {error:#}");
    }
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
