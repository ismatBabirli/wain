use super::{initialize, models, AcpProcess, Incoming};
use crate::{harness::wind_down::GentleChild, models::ModelId};
use anyhow::{ensure, Context, Result};
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, SystemTime},
};
use tokio::{sync::oneshot, time::Instant};
use uuid::Uuid;

const LEASE_TIME: Duration = Duration::from_secs(60);
const START_TIME: Duration = Duration::from_secs(8);

static SLOT: Mutex<Option<Slot>> = Mutex::new(None);

struct Slot {
    owner: Uuid,
    session_id: Uuid,
    expires: Instant,
    prepared: Option<Prepared>,
    _lifetime: oneshot::Sender<()>,
}

struct Lease(Uuid);

impl Drop for Lease {
    fn drop(&mut self) {
        let mut slot = SLOT.lock().unwrap();
        if slot.as_ref().is_some_and(|s| s.owner == self.0) {
            slot.take();
        }
    }
}

struct Prepared {
    process: Parked,
    hello: Value,
    cwd: String,
    bin: PathBuf,
    model: Option<String>,
    inputs: LaunchInputs,
}

struct Parked(Option<AcpProcess>);

impl Drop for Parked {
    fn drop(&mut self) {
        if let Some(process) = self.0.take() {
            process.client.close();
            drop(GentleChild::new(process.child));
        }
    }
}

#[derive(PartialEq)]
struct LaunchInputs {
    settings: Vec<u8>,
    executable: FileStamp,
    directory: FileStamp,
}

#[derive(PartialEq)]
struct FileStamp {
    modified: SystemTime,
    len: u64,
    #[cfg(unix)]
    identity: (u64, u64),
}

impl FileStamp {
    async fn read(path: &Path) -> Result<Self> {
        let metadata = tokio::fs::metadata(path).await?;
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Ok(Self {
            modified: metadata.modified()?,
            len: metadata.len(),
            #[cfg(unix)]
            identity: (metadata.dev(), metadata.ino()),
        })
    }
}

impl LaunchInputs {
    async fn read(bin: &Path, cwd: &str) -> Result<Self> {
        let path = std::env::home_dir()
            .context("no home dir")?
            .join(".fx/settings.json");
        let settings = tokio::fs::read(path).await?;
        // The ordinary submit path may update this setting. Warming must never
        // write it or adopt a process that started with the old value.
        ensure!(serde_json::from_slice::<Value>(&settings)?["session_titles"] == false);
        Ok(Self {
            settings,
            executable: FileStamp::read(bin).await?,
            directory: FileStamp::read(Path::new(cwd)).await?,
        })
    }
}

/// Holds one initialized, session-free Fx child until submit, cancellation or expiry.
pub(crate) async fn hold(id: String, cwd: String, model: ModelId) {
    let Ok(session_id) = Uuid::parse_str(&id) else {
        return;
    };
    if id != session_id.to_string() || !Path::new(&cwd).is_absolute() {
        return;
    }
    let lease = Lease(Uuid::new_v4());
    let expires = Instant::now() + LEASE_TIME;
    let (lifetime, mut retired) = oneshot::channel();
    *SLOT.lock().unwrap() = Some(Slot {
        owner: lease.0,
        session_id,
        expires,
        prepared: None,
        _lifetime: lifetime,
    });
    let prepared = tokio::select! {
        _ = &mut retired => return,
        result = tokio::time::timeout(START_TIME, prepare(&id, cwd, &model)) => {
            let Ok(Ok(prepared)) = result else { return };
            prepared
        }
    };
    {
        let mut slot = SLOT.lock().unwrap();
        let Some(slot) = slot.as_mut().filter(|s| s.owner == lease.0) else {
            return;
        };
        slot.prepared = Some(prepared);
    }
    // The serve connection cancels this request when the composer leaves.
    // The deadline still applies if the client keeps the connection open.
    tokio::select! {
        _ = retired => {}
        _ = tokio::time::sleep_until(expires) => {}
    }
}

async fn prepare(id: &str, cwd: String, model: &ModelId) -> Result<Prepared> {
    ensure!(std::env::var_os("FX_HOME").is_none());
    ensure!(!crate::cloud_agents::on_cloud().await);
    let bin = crate::binpath::fx().await;
    ensure!(bin.is_absolute());
    let inputs = LaunchInputs::read(&bin, &cwd).await?;
    let model = if model.is_unset() {
        None
    } else {
        Some(
            models::cached_model_arg(model)
                .await
                .context("model is not cached")?,
        )
    };
    let mut process = Parked(Some(AcpProcess::spawn(
        &bin,
        &cwd,
        id,
        model.as_deref(),
        false,
    ).await?));
    let hello = handshake(process.0.as_mut().expect("process is still parked")).await?;
    ensure!(LaunchInputs::read(&bin, &cwd).await? == inputs);
    Ok(Prepared {
        process,
        hello,
        cwd,
        bin,
        model,
        inputs,
    })
}

async fn handshake(process: &mut AcpProcess) -> Result<Value> {
    let initialize = initialize(&process.client);
    tokio::pin!(initialize);
    loop {
        tokio::select! {
            reply = &mut initialize => return reply,
            line = process.stdout.next_line() => {
                let line = line?.context("fx exited while initializing")?;
                ensure!(!matches!(process.client.accept(&line).await, Incoming::Request { .. }));
            }
        }
    }
}

/// Claims a ready child for the exact submitted session and launch inputs.
pub(super) async fn take(
    id: &str,
    cwd: &str,
    bin: &Path,
    model: Option<&str>,
) -> Option<(AcpProcess, Value)> {
    let id = Uuid::parse_str(id).ok()?;
    let mut slot = take_slot(id)?;
    let mut prepared = slot.prepared.take()?;
    if prepared.cwd != cwd
        || prepared.bin != bin
        || prepared.model.as_deref() != model
        || LaunchInputs::read(bin, cwd).await.ok().as_ref() != Some(&prepared.inputs)
        || Instant::now() >= slot.expires
        || !matches!(prepared.process.0.as_mut()?.child.try_wait(), Ok(None))
    {
        return None;
    }
    Some((prepared.process.0.take()?, prepared.hello))
}

fn take_slot(id: Uuid) -> Option<Slot> {
    let mut slot = SLOT.lock().unwrap();
    if slot.as_ref()?.session_id != id {
        return None;
    }
    slot.take().filter(|s| Instant::now() < s.expires)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cancellation_replacement_expiry_and_claim_are_scoped() {
        let install = |expires| {
            let lease = Lease(Uuid::new_v4());
            let session_id = Uuid::new_v4();
            let (lifetime, retired) = oneshot::channel();
            *SLOT.lock().unwrap() = Some(Slot {
                owner: lease.0,
                session_id,
                expires,
                prepared: None,
                _lifetime: lifetime,
            });
            (lease, session_id, retired)
        };

        let (old, old_id, retired) = install(Instant::now() + LEASE_TIME);
        let (current, current_id, released) = install(Instant::now() + LEASE_TIME);
        assert!(retired.await.is_err());
        drop(old);
        assert!(take_slot(old_id).is_none());
        assert!(take_slot(current_id).is_some());
        assert!(take_slot(current_id).is_none());
        assert!(released.await.is_err());
        drop(current);

        let (expired, id, released) = install(Instant::now());
        assert!(take_slot(id).is_none());
        assert!(released.await.is_err());
        drop(expired);

        let (cancelled, id, released) = install(Instant::now() + LEASE_TIME);
        drop(cancelled);
        assert!(take_slot(id).is_none());
        assert!(released.await.is_err());
    }
}
