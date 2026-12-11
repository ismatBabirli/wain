use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    cell::Cell,
    collections::BTreeMap,
    future::Future,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex as SyncMutex,
    },
    time::Duration,
};
use tokio::sync::{Mutex, RwLock, RwLockReadGuard, RwLockWriteGuard};
use uuid::Uuid;

use crate::{
    session::{manager, QueuedMessage, SendOutcome},
    sink::Sink,
    store,
};

const STATE_FILE: &str = "cloud-pause.json";
static PAUSE: RwLock<Option<Request>> = RwLock::const_new(None);
static HOLD: AtomicBool = AtomicBool::new(false);
static DELIVERY: Mutex<BTreeMap<(String, Uuid), serde_json::Value>> =
    Mutex::const_new(BTreeMap::new());
static DRAINING: SyncMutex<BTreeMap<(String, String), QueuedMessage>> =
    SyncMutex::new(BTreeMap::new());
const PREPARED: &[u8] = b"pending\n";
const WRITING: &[u8] = b"writing\n";
const ACCEPTED: &[u8] = b"accepted\n";
const UNCONFIRMED: &str =
    "The Cloud machine could not confirm this message's delivery. Your draft is still here.";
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
fn accepted(session: &str, id: &str) {
    let _ = MESSAGE.try_with(|message| {
        if message.session == session && message.id == id {
            message.accepted.set(true);
        }
    });
}

/// Keeps the matching queue entry visible while it is off disk for dispatch.
pub(crate) fn draining(session: &str, batch: &[QueuedMessage]) -> Draining {
    let mut active = DRAINING.lock().unwrap();
    let keys = batch
        .iter()
        .map(|message| {
            let key = (session.to_owned(), message.id.clone());
            active.insert(key.clone(), message.clone());
            key
        })
        .collect();
    Draining(keys)
}

pub(crate) struct Draining(Vec<(String, String)>);

impl Drop for Draining {
    fn drop(&mut self) {
        let mut active = DRAINING.lock().unwrap();
        for key in &self.0 {
            active.remove(key);
        }
    }
}

pub(crate) struct Handoff {
    session: String,
    id: String,
    intent: std::path::PathBuf,
}

impl Handoff {
    /// Identifies an app's retryable reply even when the read loop flushes it later.
    pub(crate) async fn find(session: &str, id: &str) -> Result<Option<Self>> {
        let (Ok(session_uuid), Ok(uuid)) = (Uuid::parse_str(session), Uuid::parse_str(id)) else {
            return Ok(None);
        };
        let intent = store::get_home_app_dir()
            .await?
            .join("cloud-delivery")
            .join(session_uuid.to_string())
            .join(uuid.to_string())
            .with_extension("intent");
        if !tokio::fs::try_exists(&intent).await? {
            return Ok(None);
        }
        Ok(Some(Self {
            session: session.to_owned(),
            id: id.to_owned(),
            intent,
        }))
    }

    /// The prepared phase is safe to retry after a restart. The write phase needs evidence.
    pub(crate) async fn begin(&self) -> Result<()> {
        if read_delivery_file(&self.intent).await?.as_deref() != Some(PREPARED) {
            bail!("This Cloud message already has a handoff record.");
        }
        write_intent(&self.intent, WRITING).await
    }

    /// Only acceptance at the transport boundary can confirm a matching message.
    pub(crate) async fn finish(&self, result: &Result<()>) {
        if result
            .as_ref()
            .err()
            .is_some_and(|error| error.is::<crate::harness::rpc::ReplyMissing>())
        {
            return;
        }
        let sent = result.is_ok();
        if sent {
            accepted(&self.session, &self.id);
        }
        if let Err(error) = write_intent(&self.intent, if sent { ACCEPTED } else { PREPARED }).await
        {
            eprintln!("[cloud delivery handoff] {error:#}");
        }
    }
}

async fn write_intent(path: &Path, state: &'static [u8]) -> Result<()> {
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || store::write_private_atomic(&path, state)).await??;
    Ok(())
}

/// A dispatch can succeed even when later bookkeeping fails.
pub(crate) fn was_accepted() -> bool {
    MESSAGE
        .try_with(|message| message.accepted.get())
        .unwrap_or(false)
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
            if state
                .as_ref()
                .is_some_and(|r| r.id == id && (status == "resumed" || r.phase == phase))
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
    let mut state = pause_transition(&PAUSE, &session, action == "stop").await;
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

/// Queues the pause fence before interrupting a blocked write that holds a read guard.
async fn pause_transition<'a>(pause: &'a RwLock<Option<Request>>, session: &str, stop: bool) -> RwLockWriteGuard<'a, Option<Request>> {
    let stop = stop && pause.try_read().is_ok_and(|state| state.is_none());
    let write = pause.write();
    tokio::pin!(write);
    if !stop { return write.await; }
    tokio::select! {
        biased;
        state = &mut write => state,
        _ = std::future::ready(()) => {
            crate::harness::opencode::stop_handoff(session);
            write.await
        }
    }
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

#[derive(Serialize)]
pub(crate) struct MessageStatus {
    #[serde(flatten)]
    outcome: SendOutcome,
    uncertain: bool,
}

#[derive(Debug)]
struct Unconfirmed;

impl std::fmt::Display for Unconfirmed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(UNCONFIRMED)
    }
}

impl std::error::Error for Unconfirmed {}

/// Lets a client's recovery surface distinguish uncertain delivery from an accepted reply.
pub(crate) async fn receipt(session: &str, id: Uuid) -> Result<Option<MessageStatus>> {
    let recent = DELIVERY.lock().await;
    match lookup(&recent, session, id, &receipt_path(session, id).await?).await {
        Ok(outcome) => Ok(outcome.map(|outcome| MessageStatus {
            outcome,
            uncertain: false,
        })),
        Err(error) if error.is::<Unconfirmed>() => Ok(Some(MessageStatus {
            outcome: SendOutcome::default(),
            uncertain: true,
        })),
        Err(error) => Err(error),
    }
}

/// Answers what can be proven about a saved reply without admitting work.
pub(crate) async fn recovery_status(session: &str, id: Uuid) -> Result<&'static str> {
    let recent = DELIVERY.lock().await;
    let path = receipt_path(session, id).await?;
    match lookup(&recent, session, id, &path).await {
        Ok(Some(outcome)) if outcome.queued.is_some() => Ok("queued"),
        Ok(Some(_)) => Ok("sent"),
        // No receipt and no accepted intent: `deliver` never started, so the
        // same ID can safely retry under its lock instead of stranding here.
        Ok(None) => Ok("retryable"),
        Err(error) if error.is::<Unconfirmed>() => Ok("unconfirmed"),
        Err(error) => Err(error),
    }
}

async fn lookup(
    recent: &BTreeMap<(String, Uuid), serde_json::Value>,
    session: &str,
    id: Uuid,
    path: &Path,
) -> Result<Option<SendOutcome>> {
    let saved: Option<SendOutcome> = match recent.get(&(session.to_owned(), id)) {
        Some(value) => Some(serde_json::from_value(value.clone())?),
        None => match read_delivery_file(path).await? {
            Some(bytes) => Some(serde_json::from_slice(&bytes)?),
            None => None,
        },
    };
    if let Some(outcome) = saved.filter(|outcome| outcome.queued.is_none()) {
        return current_receipt(session, outcome).await.map(Some);
    }
    let marker = path.with_extension("intent");
    if !tokio::fs::try_exists(&marker).await? {
        return Ok(None);
    }
    let id = id.to_string();
    let queued = crate::session::persisted_message(session, &id)
        .await?
        .or_else(|| {
            DRAINING
                .lock()
                .unwrap()
                .get(&(session.to_owned(), id.clone()))
                .cloned()
        });
    let phase = read_delivery_file(&marker).await?;
    if phase.as_deref() == Some(ACCEPTED) {
        return current_receipt(session, SendOutcome::default())
            .await
            .map(Some);
    }
    if let Some(queued) = queued {
        return current_receipt(
            session,
            SendOutcome {
                queued: Some(queued),
                ..Default::default()
            },
        )
        .await
        .map(Some);
    }
    if phase.as_deref() == Some(WRITING) {
        // The receipt may have failed after dispatch, so recover from the matching transcript event.
        let events = store::list_session_events(session).await?;
        if events.iter().any(|event| {
            event.id == id
                && matches!(
                    event.payload,
                    crate::events::AgentEventPayload::UserMessage { .. }
                )
        }) {
            return current_receipt(session, SendOutcome::default())
                .await
                .map(Some);
        }
        return Err(Unconfirmed.into());
    }
    Ok(None)
}

async fn read_delivery_file(path: &Path) -> Result<Option<Vec<u8>>> {
    match tokio::fs::read(path).await {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

async fn current_receipt(session: &str, mut outcome: SendOutcome) -> Result<SendOutcome> {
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
    let _admission = crate::cloud_retirement::admit().await?;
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
    tokio::fs::create_dir_all(path.parent().context("No Cloud delivery directory")?).await?;
    let intent = path.with_extension("intent");
    write_intent(&intent, PREPARED).await?;
    let message = Delivery {
        session: session.to_owned(),
        id: id.to_string(),
        accepted: Cell::new(false),
    };
    let (outcome, accepted) = MESSAGE
        .scope(message, async { (send.await, was_accepted()) })
        .await;
    let outcome = match outcome {
        Ok(outcome) => outcome,
        Err(error) if accepted => {
            eprintln!("[cloud delivery] {error:#}");
            SendOutcome::default()
        }
        Err(error) => return Err(error),
    };
    if outcome.queued.is_some() {
        return Ok(outcome);
    }
    if !accepted {
        return Err(Unconfirmed.into());
    }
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
    Ok(dir.join(id.to_string()))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::harness::{codex::rpc::RpcClient, opencode::{self, OpenCodeSession}, rpc::Outbound};

    #[tokio::test]
    async fn a_reply_that_never_reached_the_server_is_retryable() {
        let session = Uuid::new_v4().to_string();
        assert_eq!(recovery_status(&session, Uuid::new_v4()).await.unwrap(), "retryable");
    }

    #[tokio::test]
    async fn stop_and_pause_cancels_the_blocked_write_before_waiting_for_its_read_guard() {
        let session = Uuid::new_v4().to_string();
        let pause = RwLock::new(None);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let child = OpenCodeSession::with_test_client(RpcClient::over(tx));
        let (blocked, wait_for_block) = tokio::sync::oneshot::channel();
        let send = async {
            let _guard = pause.read().await;
            opencode::start_turn(&child, &session, "A reply that is still writing", &[], None).await
        };
        let writer = async {
            let Some(Outbound::PreparedLine { prepare, written, control: Some(control), .. }) = rx.recv().await else {
                panic!("expected a cancellable OpenCode write");
            };
            prepare.await.unwrap();
            blocked.send(()).unwrap();
            control.stopped().await;
            assert!(pause.try_read().is_err(), "the queued pause fence wins before another reader");
            drop(written);
        };
        let stop = async {
            wait_for_block.await.unwrap();
            let _guard = pause_transition(&pause, &session, true).await;
        };
        let (result, (), ()) = tokio::time::timeout(Duration::from_secs(1), async { tokio::join!(send, writer, stop) }).await.unwrap();
        assert!(result.unwrap_err().is::<crate::harness::rpc::ReplyMissing>());
    }
}
