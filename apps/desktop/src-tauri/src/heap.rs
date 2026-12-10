use std::{sync::Mutex, time::Duration};
use tokio::{sync::Notify, time::Instant};

const REPLY_BUDGET: usize = 1 << 20;
const QUIET: Duration = Duration::from_secs(1);
const MAX_INTERVAL: Duration = Duration::from_secs(60);

static REPLIES: Mutex<Replies> = Mutex::new(Replies {
    bytes: 0,
    deadline: None,
});
static WAKE: Notify = Notify::const_new();

#[derive(Default)]
struct Replies {
    bytes: usize,
    deadline: Option<Instant>,
}

/// Keep glibc's dynamic thresholds from retaining large free areas in worker arenas.
pub fn tune() {
    // SAFETY: These process-wide allocator settings are applied before starting workers.
    unsafe {
        libc::mallopt(libc::M_MMAP_THRESHOLD, 32 << 20);
        libc::mallopt(libc::M_TRIM_THRESHOLD, 8 << 20);
    }
}

/// Batch small sends together and wait for a quiet moment before trimming.
pub(crate) fn sent(bytes: usize) {
    let mut replies = REPLIES.lock().unwrap();
    if replies.deadline.is_some() {
        replies.deadline = Some(Instant::now() + QUIET);
        return;
    }
    replies.bytes = replies.bytes.saturating_add(bytes);
    if replies.bytes >= REPLY_BUDGET {
        replies.deadline = Some(Instant::now() + QUIET);
        WAKE.notify_one();
    }
}

async fn take_quiet_burst() {
    loop {
        let deadline = {
            let mut replies = REPLIES.lock().unwrap();
            if replies
                .deadline
                .is_some_and(|deadline| deadline <= Instant::now())
            {
                *replies = Replies::default();
                return;
            }
            replies.deadline
        };
        match deadline {
            Some(deadline) => tokio::time::sleep_until(deadline).await,
            None => WAKE.notified().await,
        }
    }
}

/// Reclaim freed memory after reply bursts and at least once per idle minute.
pub(crate) async fn keep_trimmed() {
    loop {
        tokio::select! {
            () = take_quiet_burst() => {}
            () = tokio::time::sleep(MAX_INTERVAL) => *REPLIES.lock().unwrap() = Replies::default(),
        }
        // SAFETY: glibc acquires its own arena locks while trimming.
        let _ = tokio::task::spawn_blocking(|| unsafe { libc::malloc_trim(0) }).await;
    }
}
