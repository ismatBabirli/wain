//! The process scopes Wain created for agent and task-terminal launches.

use anyhow::Result;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, Weak},
};

/// Serializes acquiring multiple lifecycle locks for a session tree.
pub(crate) static CASCADE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Orders creation of a session's work with archive, delete and cleanup retry.
pub(crate) async fn lock(id: &str) -> tokio::sync::OwnedMutexGuard<()> {
    type Locks = HashMap<String, Weak<tokio::sync::Mutex<()>>>;
    static LOCKS: std::sync::LazyLock<Mutex<Locks>> = std::sync::LazyLock::new(Default::default);
    let lock = {
        let mut locks = LOCKS.lock().unwrap_or_else(|e| e.into_inner());
        locks.retain(|_, lock| lock.strong_count() != 0);
        locks.get(id).and_then(Weak::upgrade).unwrap_or_else(|| {
            let lock = Arc::new(tokio::sync::Mutex::new(()));
            locks.insert(id.to_string(), Arc::downgrade(&lock));
            lock
        })
    };
    lock.lock_owned().await
}

/// Starts a harness with an exclusive process scope so its jobs outlive a
/// harness respawn but can still be identified when the session ends.
pub(crate) async fn spawn_agent(
    id: &str,
    cmd: &mut tokio::process::Command,
) -> Result<tokio::process::Child> {
    let _admission = crate::cloud_retirement::admit().await?;
    #[cfg(unix)]
    let launch = {
        let launch = Launch::new(id, false).await?;
        cmd.env(MARKER, launch.token());
        // SAFETY: setsid is async-signal-safe and touches only the new child.
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        launch
    };
    #[cfg(not(unix))]
    let _ = id;
    let child = cmd.spawn()?;
    #[cfg(unix)]
    if let Err(error) = launch.record(child.id()) {
        tokio::spawn(crate::harness::wind_down::wind_down(
            child,
            std::time::Duration::ZERO,
        ));
        return Err(error);
    }
    Ok(child)
}

#[cfg(unix)]
mod unix;
#[cfg(unix)]
pub(crate) use unix::*;
