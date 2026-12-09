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
    Moved,
}

/// Reads the machine generation before the coordinator can reserve it.
#[cfg(any(feature = "serve", feature = "desktop"))]
pub(crate) async fn provider_identity() -> Result<String> {
    crate::cloud_machine::sandbox().await.context("Could not verify the Cloud owner's provider identity.")
}

/// A reconnected server can reserve only the originally selected provider machine.
#[cfg(any(feature = "serve", feature = "desktop"))]
pub(crate) async fn reserve_for(ticket: &str, provider_id: &str) -> Result<Reservation> {
    if provider_identity().await? != provider_id {
        return Ok(Reservation::Moved);
    }
    reserve(ticket).await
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
pub(crate) enum DropError {
    Refused(String),
    Uncertain(String),
    LeftOnBoat,
}

#[cfg(any(feature = "serve", feature = "desktop"))]
impl From<crate::cloud::Refused> for DropError {
    fn from(error: crate::cloud::Refused) -> Self {
        if error.status == 405 {
            Self::Refused("Update the Cloud control plane before retiring this machine.".into())
        } else if matches!(error.status, 400 | 401 | 403)
            || matches!(error.code.as_str(), "retirement_owner_changed" | "retirement_snapshot_unverified")
        {
            Self::Refused(error.message)
        } else {
            Self::Uncertain(error.message)
        }
    }
}

#[cfg(any(feature = "serve", feature = "desktop"))]
#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RetirementState {
    Active,
    Retired,
    LeftOnBoat,
    Unverified,
}

#[cfg(any(feature = "serve", feature = "desktop"))]
#[derive(Serialize, Deserialize)]
struct Attempt {
    ticket: String,
    #[serde(default)]
    provider_id: Option<String>,
    issued: bool,
    // Older unissued records could already have lost the owner's reply.
    #[serde(default = "legacy_reservation_pending")]
    reserving: bool,
    #[serde(default)]
    cancellation: Option<String>,
    #[serde(default)]
    left_on_boat: bool,
}

#[cfg(any(feature = "serve", feature = "desktop"))]
fn legacy_reservation_pending() -> bool { true }

#[cfg(any(feature = "serve", feature = "desktop"))]
impl Attempt {
    fn pending(&self) -> bool { self.reserving || self.issued }
}

#[cfg(any(feature = "serve", feature = "desktop"))]
fn attempt_name(key: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(key).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Keeps the registered route while a provider reply or fence cancellation is owed.
#[cfg(any(feature = "serve", feature = "desktop"))]
pub(crate) async fn retirement_pending(key: &str) -> Result<bool> {
    let path = crate::store::app_subdir("cloud-retirements").await?.join(format!("{}.json", attempt_name(key)));
    Ok(read_state::<Attempt>(&path).await?.is_some_and(|attempt| attempt.pending()))
}

#[cfg(any(feature = "serve", feature = "desktop"))]
const BOAT_PENDING: &str = "The Boat has not confirmed the machine was deleted.";

/// Retries the same owner fence after a lost reply without letting an uncertain delete release it.
#[cfg(any(feature = "serve", feature = "desktop"))]
pub(crate) async fn retire<Owner, Reply, Status, Check, Delete, Drop, Support, Probe>(
    key: &str, resume_only: bool, owner: Owner, status: Status, delete: Delete, supports: Support,
) -> Result<bool>
where
    Owner: Fn(&'static str, Value) -> Reply,
    Reply: Future<Output = Result<Value>>,
    Status: Fn(String) -> Check,
    Check: Future<Output = Result<RetirementState>>,
    Delete: FnOnce(String) -> Drop,
    Drop: Future<Output = std::result::Result<(), DropError>>,
    Support: FnOnce(String) -> Probe,
    Probe: Future<Output = Result<()>>,
{
    let name = attempt_name(key);
    let _guard = crate::store::lock_across_processes(&format!("cloud-retirement-{name}")).await
        .context("Could not coordinate the Cloud retirement")?;
    let path = crate::store::app_subdir("cloud-retirements").await?.join(format!("{name}.json"));
    let mut attempt = match read_state::<Attempt>(&path).await? {
        Some(saved) if resume_only && !saved.pending() => return Ok(false),
        Some(saved) => saved,
        None if resume_only => return Ok(false),
        None => Attempt { ticket: uuid::Uuid::new_v4().to_string(), provider_id: None, issued: false, reserving: false, cancellation: None, left_on_boat: false },
    };
    let cancel_args = json!({ "ticket": attempt.ticket });
    if let Some(message) = &attempt.cancellation {
        owner("cancel_cloud_retirement", cancel_args).await.context(message.clone())?;
        tokio::fs::remove_file(&path).await?;
        anyhow::bail!(message.clone());
    }
    let first_reservation = !attempt.pending();
    if first_reservation {
        let id = owner("cloud_retirement_provider", json!({})).await
            .context("Could not verify the Cloud owner before retirement")?;
        attempt.provider_id = Some(serde_json::from_value::<String>(id)?);
    }
    let provider_id = attempt.provider_id.clone().context("The original Cloud provider identity is unavailable.")?;
    if attempt.issued {
        match status(provider_id.clone()).await.context("Cloud retirement could not be confirmed")? {
            RetirementState::Retired => {
                tokio::fs::remove_file(&path).await.ok();
                return Ok(true);
            }
            RetirementState::LeftOnBoat => {
                attempt.left_on_boat = true;
                crate::store::write_private_atomic(&path, &serde_json::to_vec(&attempt)?)?;
            }
            RetirementState::Unverified => anyhow::bail!("The provider has not confirmed ownership or removal of this machine."),
            RetirementState::Active => {}
        }
    }
    supports(provider_id.clone()).await?;
    if first_reservation {
        attempt.reserving = true;
        crate::store::write_private_atomic(&path, &serde_json::to_vec(&attempt)?)?;
    }
    let args = json!({ "ticket": attempt.ticket, "providerId": provider_id });
    let result = match owner("reserve_cloud_retirement_for", args).await {
        Err(error) if first_reservation && error.to_string().trim_matches('"') == "unknown command reserve_cloud_retirement_for" => {
            tokio::fs::remove_file(&path).await?;
            return Err(error);
        }
        result => result?,
    };
    match serde_json::from_value::<Reservation>(result)? {
        Reservation::Busy if first_reservation => {
            tokio::fs::remove_file(&path).await?;
            return Ok(false);
        }
        Reservation::Busy => anyhow::bail!("Cloud retirement could not be confirmed."),
        Reservation::Retiring => {
            if first_reservation {
                tokio::fs::remove_file(&path).await?;
            }
            anyhow::bail!("Cloud retirement is already in progress.");
        }
        Reservation::Moved => {
            if first_reservation {
                tokio::fs::remove_file(&path).await?;
            }
            anyhow::bail!("The Cloud owner changed before retirement.");
        }
        Reservation::Held => {}
    }
    let first = !attempt.issued;
    attempt.reserving = false;
    attempt.issued = true;
    crate::store::write_private_atomic(&path, &serde_json::to_vec(&attempt)?)?;
    match delete(provider_id.clone()).await {
        Ok(()) => {
            if attempt.left_on_boat && status(provider_id).await? != RetirementState::Retired {
                anyhow::bail!(BOAT_PENDING);
            }
            tokio::fs::remove_file(&path).await.ok();
            Ok(true)
        }
        Err(DropError::Refused(message)) if first => {
            attempt.cancellation = Some(message.clone());
            crate::store::write_private_atomic(&path, &serde_json::to_vec(&attempt)?)?;
            owner("cancel_cloud_retirement", cancel_args).await.context(message.clone())?;
            tokio::fs::remove_file(&path).await?;
            anyhow::bail!(message)
        }
        Err(DropError::LeftOnBoat) => {
            attempt.left_on_boat = true;
            crate::store::write_private_atomic(&path, &serde_json::to_vec(&attempt)?)?;
            anyhow::bail!(BOAT_PENDING)
        }
        Err(DropError::Refused(message) | DropError::Uncertain(message)) => {
            anyhow::bail!("Cloud retirement could not be confirmed: {message}")
        }
    }
}

/// A bot deleting itself uses the same fence as a remotely retired task.
#[cfg(any(feature = "serve", feature = "desktop"))]
pub(crate) async fn retire_self() -> Result<bool> {
    retire("this-cloud-bot", false, |cmd, args| async move {
        match cmd {
            "cloud_retirement_provider" => Ok(json!(provider_identity().await?)),
            "reserve_cloud_retirement_for" => {
                let ticket = args["ticket"].as_str().context("Missing Cloud retirement ticket")?;
                let provider_id = args["providerId"].as_str().context("Missing Cloud provider identity")?;
                Ok(serde_json::to_value(reserve_for(ticket, provider_id).await?)?)
            }
            _ => {
                let ticket = args["ticket"].as_str().context("Missing Cloud retirement ticket")?;
                cancel(ticket).await?;
                Ok(Value::Null)
            }
        }
    }, |_| async { Ok(RetirementState::Active) }, |provider_id| async move {
        crate::wain_cloud::retire(&provider_id).await
    }, |provider_id| async move {
        crate::wain_cloud::retirement_supported(None, &provider_id).await
    }).await
}
