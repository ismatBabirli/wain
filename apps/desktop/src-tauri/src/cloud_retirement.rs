//! Serializes admission of new work with a durable owner retirement fence.

use anyhow::{Context, Result};
use std::path::{Path, PathBuf};
use tokio::sync::{RwLock, RwLockReadGuard};

static ADMISSION: RwLock<()> = RwLock::const_new(());

async fn fence_path() -> Result<PathBuf> {
    Ok(crate::store::get_home_app_dir().await?.join("cloud-retirement.json"))
}

async fn read_state<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Option<T>> {
    match tokio::fs::read(path).await {
        Ok(bytes) => Ok(Some(serde_json::from_slice(&bytes).context("Could not read Cloud retirement state")?)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error).context("Could not open Cloud retirement state"),
    }
}

/// Keeps an admitted operation ahead of any retirement requested during it.
pub(crate) async fn admit() -> Result<RwLockReadGuard<'static, ()>> {
    let guard = ADMISSION.read().await;
    let ticket: Option<String> = read_state(&fence_path().await?).await?;
    anyhow::ensure!(ticket.is_none(), "Cloud retirement is in progress. New work could not start.");
    Ok(guard)
}

#[cfg(any(feature = "serve", feature = "desktop"))]
use serde::{Deserialize, Serialize};
#[cfg(any(feature = "serve", feature = "desktop"))]
use serde_json::{json, Value};
#[cfg(any(feature = "serve", feature = "desktop"))]
use std::future::Future;

#[cfg(any(feature = "serve", feature = "desktop"))]
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Reservation {
    Held,
    Busy,
    Retiring,
}

/// Reserves an idle owner before the coordinator can issue the provider delete.
#[cfg(any(feature = "serve", feature = "desktop"))]
pub(crate) async fn reserve(ticket: &str) -> Result<Reservation> {
    uuid::Uuid::parse_str(ticket).context("Invalid Cloud retirement ticket")?;
    let Ok(_exclusive) = ADMISSION.try_write() else { return Ok(Reservation::Busy) };
    let path = fence_path().await?;
    if let Some(active) = read_state::<String>(&path).await? {
        return Ok(if active == ticket { Reservation::Held } else { Reservation::Retiring });
    }
    if crate::bots::has_bots().await? || crate::store::read_index().await?.iter().any(|row| !row.archived)
        || crate::terminal::has_private_terminal()
    {
        return Ok(Reservation::Busy);
    }
    #[cfg(unix)]
    if crate::session_processes::shutdowns_verified().await? {
        crate::store::write_private_atomic(&path, &serde_json::to_vec(&ticket)?)?;
        return Ok(Reservation::Held);
    }
    Ok(Reservation::Busy)
}

/// Releases only the matching fence after deletion has been definitively refused.
#[cfg(any(feature = "serve", feature = "desktop"))]
pub(crate) async fn cancel(ticket: &str) -> Result<()> {
    let Ok(_exclusive) = ADMISSION.try_write() else { anyhow::bail!("The Cloud retirement fence is busy. Try again.") };
    let path = fence_path().await?;
    if read_state::<String>(&path).await?.as_deref() == Some(ticket) {
        tokio::fs::remove_file(path).await?;
    }
    Ok(())
}

#[cfg(any(feature = "serve", feature = "desktop"))]
pub(crate) struct DropError {
    pub(crate) message: String,
    pub(crate) refused: bool,
}

#[cfg(any(feature = "serve", feature = "desktop"))]
impl From<crate::cloud::Refused> for DropError {
    fn from(error: crate::cloud::Refused) -> Self {
        Self { refused: matches!(error.status, 401 | 403), message: error.message }
    }
}

#[cfg(any(feature = "serve", feature = "desktop"))]
#[derive(Serialize, Deserialize)]
struct Attempt {
    ticket: String,
    issued: bool,
}

/// Retries the same owner fence after a lost reply without letting an uncertain delete release it.
#[cfg(any(feature = "serve", feature = "desktop"))]
pub(crate) async fn retire<Owner, Reply, Delete>(key: &str, owner: Owner, delete: Delete) -> Result<bool>
where
    Owner: Fn(&'static str, Value) -> Reply,
    Reply: Future<Output = Result<Value>>,
    Delete: Future<Output = std::result::Result<(), DropError>>,
{
    use sha2::{Digest, Sha256};
    let name: String = Sha256::digest(key).iter().map(|byte| format!("{byte:02x}")).collect();
    let _guard = crate::store::lock_across_processes(&format!("cloud-retirement-{name}")).await
        .context("Could not coordinate the Cloud retirement")?;
    let path = crate::store::app_subdir("cloud-retirements").await?.join(format!("{name}.json"));
    let mut attempt = match read_state::<Attempt>(&path).await? {
        Some(saved) => saved,
        None => {
            let attempt = Attempt { ticket: uuid::Uuid::new_v4().to_string(), issued: false };
            crate::store::write_private_atomic(&path, &serde_json::to_vec(&attempt)?)?;
            attempt
        }
    };
    let args = json!({ "ticket": attempt.ticket });
    let result = owner("reserve_cloud_retirement", args.clone()).await?;
    match serde_json::from_value::<Reservation>(result)? {
        Reservation::Busy if !attempt.issued => return Ok(false),
        Reservation::Busy => anyhow::bail!("Cloud retirement could not be confirmed."),
        Reservation::Retiring => anyhow::bail!("Cloud retirement is already in progress."),
        Reservation::Held => {}
    }
    let first = !attempt.issued;
    attempt.issued = true;
    crate::store::write_private_atomic(&path, &serde_json::to_vec(&attempt)?)?;
    match delete.await {
        Ok(()) => {
            tokio::fs::remove_file(&path).await.ok();
            Ok(true)
        }
        Err(error) if error.refused && first => {
            owner("cancel_cloud_retirement", args).await.context(error.message.clone())?;
            tokio::fs::remove_file(&path).await.ok();
            anyhow::bail!(error.message)
        }
        Err(error) => anyhow::bail!("Cloud retirement could not be confirmed: {}", error.message),
    }
}

/// A bot deleting itself uses the same fence as a remotely retired task.
#[cfg(any(feature = "serve", feature = "desktop"))]
pub(crate) async fn retire_self() -> Result<bool> {
    retire("this-cloud-bot", |cmd, args| async move {
        let ticket = args["ticket"].as_str().context("Missing Cloud retirement ticket")?;
        if cmd == "reserve_cloud_retirement" {
            Ok(serde_json::to_value(reserve(ticket).await?)?)
        } else {
            cancel(ticket).await?;
            Ok(Value::Null)
        }
    }, async {
        crate::wain_cloud::retire().await.map_err(|message| DropError { message, refused: false })
    }).await
}
