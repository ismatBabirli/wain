//! The correlation core the two peer harnesses share: one task owning the
//! child's stdin, and the map of requests waiting on an answer.
//!
//! Framing stays with each harness — JSON-RPC for Codex, pi's flat `id`/`type`
//! lines — since that is where the two differ. What they do not differ on is
//! here: a request registers a slot before its line is written, an answer
//! settles the slot from wherever it was read, and giving up on an answer gives
//! up the slot too.

use anyhow::{bail, Result};
use serde_json::Value;
use std::{
    collections::HashMap,
    fmt::Display,
    future::Future,
    hash::Hash,
    pin::Pin,
    sync::{Arc, Mutex},
};
use tokio::{
    io::{AsyncWrite, AsyncWriteExt},
    process::ChildStdin,
    sync::{mpsc, oneshot, watch},
    time::Duration,
};

pub(crate) type WriteLog = Pin<Box<dyn Future<Output = Result<()>> + Send>>;

/// The request may already have been accepted when its response goes missing.
#[derive(Debug)]
pub(crate) struct ReplyMissing;

impl Display for ReplyMissing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("the agent did not acknowledge the request")
    }
}

impl std::error::Error for ReplyMissing {}

/// A recoverable send records its intent before writing and cancels it on a known failure.
pub struct WriteJournal {
    pub prepare: WriteLog,
    pub cancel: WriteLog,
}

/// What the writer task accepts.
///
/// `Close` exists because dropping a client cannot close stdin: every clone
/// holds a sender, and the read loop holds one for the life of the session. So
/// the only way to hand the child an EOF is to say so.
pub enum Outbound {
    Line(String),
    PreparedLine {
        line: String,
        prepare: WriteLog,
        written: oneshot::Sender<Result<()>>,
    },
    Close,
}

/// Spawns the one task allowed to write to `stdin`.
///
/// A queue rather than a lock because the read loop writes too. With a mutex
/// the reader would hold it across a line while answering an approval, and a
/// prompt arriving from the composer would wait behind it; worse, the reader
/// could block on a write while the thing unblocking that write is a line it
/// has not read yet.
pub fn spawn_writer(stdin: ChildStdin) -> mpsc::UnboundedSender<Outbound> {
    spawn_writer_with_output(stdin, None)
}

/// Stops the writer when its peer's reader reaches EOF, even if stdin is still open.
pub(crate) fn spawn_writer_with_output(
    mut stdin: ChildStdin,
    mut output_closed: Option<watch::Receiver<bool>>,
) -> mpsc::UnboundedSender<Outbound> {
    let (tx, mut rx) = mpsc::unbounded_channel::<Outbound>();

    tokio::spawn(async move {
        loop {
            let message = tokio::select! {
                biased;
                _ = output_ended(&mut output_closed) => break,
                message = rx.recv() => message,
            };
            let Some(message) = message else { break };
            match message {
                Outbound::Line(line) => {
                    if write_line(&mut stdin, line, &mut output_closed).await.is_err() {
                        break;
                    }
                }
                Outbound::PreparedLine { line, prepare, written } => {
                    if let Err(error) = prepare.await {
                        let _ = written.send(Err(error));
                        continue;
                    }
                    if let Err(error) = write_line(&mut stdin, line, &mut output_closed).await {
                        let error = error.context("writing to the agent's input pipe failed");
                        let _ = written.send(Err(error));
                        break;
                    }
                    let _ = written.send(Ok(()));
                }
                Outbound::Close => break,
            }
        }
    });

    tx
}

async fn output_ended(closed: &mut Option<watch::Receiver<bool>>) {
    match closed {
        Some(closed) => { let _ = closed.wait_for(|closed| *closed).await; }
        None => std::future::pending().await,
    }
}

async fn write_line(
    stdin: &mut ChildStdin,
    mut line: String,
    output_closed: &mut Option<watch::Receiver<bool>>,
) -> Result<()> {
    line.push('\n');
    let observed_eof = output_closed.clone();
    tokio::select! {
        biased;
        result = async {
            let mut remaining = line.as_bytes();
            while !remaining.is_empty() {
                let written = std::future::poll_fn(|cx| {
                    // A pipe that became writable again must not extend a partial frame after EOF.
                    let closed = observed_eof.as_ref().map(watch::Receiver::borrow);
                    if closed.as_ref().is_some_and(|closed| **closed) {
                        return std::task::Poll::Ready(Err(output_closed_error()));
                    }
                    Pin::new(&mut *stdin).poll_write(cx, remaining)
                }).await?;
                if written == 0 {
                    return Err(std::io::ErrorKind::WriteZero.into());
                }
                remaining = &remaining[written..];
            }
            Ok(())
        } => result,
        _ = output_ended(output_closed) => Err(output_closed_error()),
    }?;
    // The full frame may already have reached the child if flushing fails.
    stdin.flush().await.map_err(|error| anyhow::Error::new(ReplyMissing).context(error))
}

fn output_closed_error() -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::BrokenPipe, "the agent closed its output before the write completed")
}

/// The requests waiting on an answer, keyed by whatever id the harness mints.
///
/// A std mutex: nothing awaits under it, and the read loop settling an answer
/// must never park behind a request registering one.
pub struct Pending<K, E>(Arc<Mutex<HashMap<K, oneshot::Sender<Result<Value, E>>>>>);

impl<K, E> Clone for Pending<K, E> {
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}

impl<K, E> std::fmt::Debug for Pending<K, E> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Pending")
    }
}

impl<K: Eq + Hash, E: Display> Pending<K, E> {
    pub fn new() -> Self {
        Self(Arc::new(Mutex::new(HashMap::new())))
    }

    /// Opens a slot for `id`, before its line is written — what closes the race
    /// against an answer arriving before the write returns.
    pub fn register(&self, id: K) -> oneshot::Receiver<Result<Value, E>> {
        let (tx, rx) = oneshot::channel();
        self.0.lock().unwrap().insert(id, tx);
        rx
    }

    /// Hands `id`'s slot back, for a line that was never written.
    pub fn forget(&self, id: &K) {
        self.0.lock().unwrap().remove(id);
    }

    /// Delivers an answer to whoever waits on `id`. `false` for an id nobody
    /// waits on, which is odd but never fatal: the caller may have given up,
    /// or the child may be confused. Reported, never panicked on.
    pub fn settle(&self, id: &K, outcome: Result<Value, E>) -> bool {
        match self.0.lock().unwrap().remove(id) {
            // The receiver is gone when the caller timed out. Nothing to
            // report: it has already failed with a sentence naming the request.
            Some(waiter) => waiter.send(outcome).is_ok(),
            None => false,
        }
    }

    /// Fails every waiter at once, for a child whose stdout has ended.
    ///
    /// Dropping the senders is what answers them: `wait` reads a dropped sender
    /// as "exited". The map is shared with every clone of the client, so the
    /// child going took nothing with it, and a request in flight sat out its
    /// whole timeout — under the session's lock, with Stop and sends behind it.
    pub fn fail_all(&self) {
        self.0.lock().unwrap().clear();
    }

    /// Waits on a registered slot, up to `timeout`. `what` names the request
    /// and `who` the child, for the sentence a failure carries.
    pub async fn wait(
        &self,
        id: &K,
        rx: oneshot::Receiver<Result<Value, E>>,
        timeout: Duration,
        what: &str,
        who: &str,
    ) -> Result<Value> {
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(Ok(value))) => Ok(value),
            Ok(Ok(Err(err))) => bail!("{what} failed: {err}"),
            // The sender was dropped without answering: the read loop reached
            // the end of the child's output and called `fail_all`.
            Ok(Err(_)) => Err(anyhow::Error::new(ReplyMissing).context(format!("{what} was never answered — {who} exited"))),
            // Giving up on the answer has to give up the slot too, or an
            // unresponsive child leaks one entry per attempt.
            Err(_) => {
                self.forget(id);
                Err(anyhow::Error::new(ReplyMissing).context(format!("{what} went unanswered for {}s", timeout.as_secs())))
            }
        }
    }

    #[cfg(test)]
    pub fn is_empty(&self) -> bool {
        self.0.lock().unwrap().is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The read loop ending is the only notice a waiter gets that its child is
    /// gone. It must hear at once, in the "exited" words, and not sit out a
    /// timeout holding the session's lock.
    #[tokio::test]
    async fn a_waiter_learns_the_child_exited_without_waiting_out_its_timeout() {
        let pending: Pending<i64, String> = Pending::new();
        let rx = pending.register(7);

        pending.fail_all();
        assert!(pending.is_empty());

        let err = tokio::time::timeout(
            Duration::from_secs(1),
            pending.wait(&7, rx, Duration::from_secs(30), "turn/start", "the agent"),
        )
        .await
        .expect("the wait ended at once")
        .unwrap_err();
        assert!(err.to_string().contains("the agent exited"), "{err}");
        assert!(err.is::<ReplyMissing>());
    }
}
