//! Ending an agent CLI's child without cutting off a login refresh (#161).
//!
//! Claude Code refreshes its OAuth token once the access token has expired,
//! and the server rotates the refresh token as it answers. A child SIGKILLed
//! between the two leaves `.credentials.json` holding a refresh token already
//! spent: the next `claude` gets `invalid_grant` and blanks the login, and every
//! session on the machine fails until someone signs in again. Throwaway probes
//! killed 0.3s after they started did exactly that about once a day.
//!
//! So a child is let go, then asked, then killed: stdin closed, which ends a
//! stream-json CLI by itself (0.2s measured), a grace to exit, then `SIGTERM`,
//! which Claude Code handles (exit 143, 0.2s), a second grace, and `SIGKILL`
//! last. Windows has no `SIGTERM` and goes from the first wait to the kill.
//!
//! Children handed here are spawned **without** `kill_on_drop`. That flag is
//! the very kill this replaces, and a future dropped mid-wind-down — the
//! runtime shutting down — would otherwise end on it.

use std::{
    io,
    ops::{Deref, DerefMut},
    process::{ExitStatus, Output},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Child,
    time::{error::Elapsed, timeout},
};

/// How long a child with its stdin closed gets to exit by itself.
pub const EXIT_GRACE: Duration = Duration::from_secs(5);

/// How long it gets after `SIGTERM` before the kill.
const TERM_GRACE: Duration = Duration::from_secs(5);

/// Ends `child`: closes its stdin, waits `exit` for it to go by itself, then
/// `SIGTERM` and [`TERM_GRACE`], then `SIGKILL`. `None` only where even the
/// last wait failed.
pub async fn wind_down(child: Child, exit: Duration) -> Option<ExitStatus> {
    end(child, exit, TERM_GRACE).await
}

async fn end(mut child: Child, exit: Duration, term: Duration) -> Option<ExitStatus> {
    drop(child.stdin.take());
    if let Ok(status) = timeout(exit, child.wait()).await {
        return status.ok();
    }
    // Still unreaped here, so the pid is this child's and cannot have been
    // handed to another process.
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        // SAFETY: plain signal delivery to our own child.
        unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) };
        if let Ok(status) = timeout(term, child.wait()).await {
            return status.ok();
        }
    }
    #[cfg(not(unix))]
    let _ = term;
    child.kill().await.ok()?;
    child.wait().await.ok()
}

/// A child wound down in the background when dropped, however its owner's
/// future ends: a reply, an error, a timeout, or a caller that stopped
/// waiting. The caller is never held by the wind-down.
#[derive(Debug)]
pub struct GentleChild(Option<Child>);

impl GentleChild {
    pub fn new(child: Child) -> Self {
        Self(Some(child))
    }
}

impl Deref for GentleChild {
    type Target = Child;
    fn deref(&self) -> &Child {
        self.0.as_ref().expect("taken only on drop")
    }
}

impl DerefMut for GentleChild {
    fn deref_mut(&mut self) -> &mut Child {
        self.0.as_mut().expect("taken only on drop")
    }
}

impl Drop for GentleChild {
    fn drop(&mut self) {
        let Some(mut child) = self.0.take() else { return };
        if matches!(child.try_wait(), Ok(Some(_))) {
            return;
        }
        // With no runtime left to wait on, the child is let go: without
        // `kill_on_drop` it lives on, and its closed stdin ends it.
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(wind_down(child, EXIT_GRACE));
        }
    }
}

/// `wait_with_output` with a deadline that winds the child down rather than
/// killing it. The `Err` is the deadline passing, as `tokio::time::timeout`
/// answers; the child is then ended in the background.
pub async fn output_within(child: Child, deadline: Duration) -> Result<io::Result<Output>, Elapsed> {
    let mut child = GentleChild::new(child);
    // As `wait_with_output` does: a child reading an open stdin never ends.
    drop(child.stdin.take());
    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take();
    // Drained beside the wait, or a chatty child fills a pipe and never exits.
    timeout(deadline, async {
        let (status, stdout, stderr) =
            tokio::try_join!(child.wait(), read_all(stdout.as_mut()), read_all(stderr.as_mut()))?;
        Ok(Output { status, stdout, stderr })
    })
    .await
}

async fn read_all(pipe: Option<&mut (impl AsyncRead + Unpin)>) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    if let Some(pipe) = pipe {
        pipe.read_to_end(&mut bytes).await?;
    }
    Ok(bytes)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::process::ExitStatusExt;
    use std::process::Stdio;
    use std::time::Instant;
    use tokio::process::Command;

    const SHORT: Duration = Duration::from_millis(200);

    fn sh(script: &str) -> Child {
        Command::new("/bin/sh")
            .args(["-c", script])
            .stdin(Stdio::piped())
            .spawn()
            .unwrap()
    }

    /// A child that ends on EOF is never signalled: closing stdin is enough,
    /// and a clean exit is what a login refresh needs to finish.
    #[tokio::test]
    async fn a_child_that_exits_on_eof_is_never_signalled() {
        let child = Command::new("cat").stdin(Stdio::piped()).spawn().unwrap();
        let started = Instant::now();

        let status = end(child, Duration::from_secs(5), SHORT).await.unwrap();

        assert!(status.success(), "{status:?}");
        assert_eq!(status.signal(), None);
        assert!(started.elapsed() < Duration::from_secs(2), "{:?}", started.elapsed());
    }

    /// One that outlives the grace gets `SIGTERM`, which it can handle and
    /// exit on, before anything is killed. Exit 7 is the trap's own.
    #[tokio::test]
    async fn sigterm_comes_before_the_kill() {
        let child = sh("trap 'exit 7' TERM; while :; do sleep 0.05; done");

        let status = end(child, SHORT, Duration::from_secs(5)).await.unwrap();

        assert_eq!(status.code(), Some(7), "{status:?}");
    }

    /// Only a child that ignores `SIGTERM` too is killed.
    #[tokio::test]
    async fn the_kill_is_the_last_resort() {
        let child = sh("trap '' TERM; while :; do sleep 0.05; done");

        let status = end(child, SHORT, SHORT).await.unwrap();

        assert_eq!(status.signal(), Some(libc::SIGKILL), "{status:?}");
    }

    /// Dropping the guard returns at once and the child is still ended and
    /// reaped, off the caller's back. A zombie would still answer `kill -0`.
    #[tokio::test]
    async fn a_dropped_child_is_wound_down_in_the_background() {
        let child = GentleChild::new(Command::new("cat").stdin(Stdio::piped()).spawn().unwrap());
        let pid = child.id().unwrap();

        let started = Instant::now();
        drop(child);
        assert!(started.elapsed() < Duration::from_millis(50), "{:?}", started.elapsed());

        let gone = async {
            while crate::platform::pid_alive(pid) {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        timeout(Duration::from_secs(3), gone).await.expect("never reaped");
    }

    /// A deadline passing no longer kills the child where it stands: it is
    /// still alive just after, and then exits by itself and is reaped.
    #[tokio::test]
    async fn a_deadline_lets_the_child_finish_rather_than_killing_it() {
        let child = Command::new("/bin/sleep")
            .arg("0.6")
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let pid = child.id().unwrap();

        assert!(output_within(child, Duration::from_millis(100)).await.is_err());
        assert!(crate::platform::pid_alive(pid), "killed at the deadline");

        let gone = async {
            while crate::platform::pid_alive(pid) {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        timeout(Duration::from_secs(3), gone).await.expect("never reaped");
    }

    /// Within the deadline it answers as `wait_with_output` does, both
    /// streams read whatever the exit code.
    #[tokio::test]
    async fn within_the_deadline_both_streams_come_back() {
        let child = Command::new("/bin/sh")
            .args(["-c", "echo out; echo err >&2; exit 3"])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();

        let output = output_within(child, Duration::from_secs(5)).await.unwrap().unwrap();

        assert_eq!(output.status.code(), Some(3));
        assert_eq!(output.stdout, b"out\n");
        assert_eq!(output.stderr, b"err\n");
    }
}
