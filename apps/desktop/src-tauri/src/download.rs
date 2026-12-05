//! Streaming a large file to disk, verified before anything believes it.
//!
//! Chromium and the transcription models share the shape: hundreds of
//! megabytes into a `.part`, hashed as it lands, size and sha256 checked
//! before the caller renames it into place, progress reported every few
//! megabytes. The failure both guard against is the quiet one — a truncated
//! file that loads far enough to produce garbage rather than an error.

use std::path::Path;

use anyhow::{anyhow, bail, Context, Result};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio::{
    fs,
    io::{AsyncWriteExt, BufWriter},
};

/// Raised when the reader called the download off. Carried as an error so the
/// `.part` cleanup and the cancelled state share one path out.
#[derive(Debug)]
pub struct Cancelled;

impl std::fmt::Display for Cancelled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "download cancelled")
    }
}

impl std::error::Error for Cancelled {}

/// A download that never got its bytes: no answer, a refusal, or a cut
/// stream. Carries the host, since that is what a reader can go and check.
#[derive(Debug)]
pub struct Unreached {
    pub host: String,
    said: String,
}

impl std::fmt::Display for Unreached {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.said)
    }
}

/// How far a server is with a tool it fetches for itself (#169), as its
/// clients read it.
#[derive(Serialize, Debug, PartialEq)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Setup {
    /// Nothing on disk and nothing fetching: the first use starts it.
    Absent,
    /// Never 100 until it is [`Setup::Ready`]: unpacking follows the last byte.
    SettingUp { percent: u64 },
    Ready,
    Failed(Failure),
}

/// Why a fetch failed, in the terms a reader can act on.
#[derive(Serialize, Debug, PartialEq)]
#[serde(tag = "reason", rename_all = "snake_case")]
pub enum Failure {
    Disk,
    Network { host: String },
    /// No build for this machine's OS or architecture.
    Unsupported,
    Other { detail: String },
}

impl Setup {
    /// `received` of `total` bytes, as a percentage held under 100.
    pub fn setting_up(received: u64, total: u64) -> Setup {
        Setup::SettingUp { percent: (received * 100).checked_div(total).unwrap_or(0).min(99) }
    }
}

/// The reader's reason for `e`: a full disk wherever in the chain it was
/// met, the host for a download that never arrived, otherwise the sentence.
pub fn failure(e: &anyhow::Error) -> Failure {
    use std::io::ErrorKind::{QuotaExceeded, StorageFull};
    let full = e.chain().any(|cause| {
        cause.downcast_ref::<std::io::Error>().is_some_and(|io| matches!(io.kind(), StorageFull | QuotaExceeded))
    });
    if full {
        return Failure::Disk;
    }
    match e.downcast_ref::<Unreached>() {
        Some(unreached) => Failure::Network { host: unreached.host.clone() },
        None => Failure::Other { detail: format!("{e:#}") },
    }
}

/// Streams `url` into `part`, refusing the result unless it is exactly `size`
/// bytes hashing to `sha256`.
///
/// `cancelled` is asked between chunks — the one point where giving up leaves
/// nothing half written that the caller has to reason about — and `true`
/// answers [`Cancelled`]. `on_progress` is called with the bytes received
/// roughly every 4MB: one event per chunk is thousands of round trips to the
/// webview for a bar that redraws at screen resolution.
pub async fn download_verified(
    url: &str,
    part: &Path,
    size: u64,
    sha256: &str,
    mut cancelled: impl FnMut() -> bool,
    mut on_progress: impl FnMut(u64),
) -> Result<()> {
    let host = reqwest::Url::parse(url).ok().and_then(|u| u.host_str().map(str::to_string)).unwrap_or_default();
    let unreached = |said: &str| Unreached { host: host.clone(), said: said.into() };
    let mut response = crate::http()
        .get(url)
        .send()
        .await
        .with_context(|| unreached("could not reach the download server"))?;
    if !response.status().is_success() {
        return Err(anyhow!(unreached(&format!("download failed with status {}", response.status()))));
    }

    let file = fs::File::create(part)
        .await
        .context("could not open the download file")?;
    let mut writer = BufWriter::new(file);
    let mut hasher = Sha256::new();
    let mut received = 0u64;
    let mut last_emit = 0u64;

    while let Some(chunk) = response.chunk().await.with_context(|| unreached("the download was interrupted"))? {
        if cancelled() {
            return Err(Cancelled.into());
        }

        hasher.update(&chunk);
        writer
            .write_all(&chunk)
            .await
            .context("could not write the download to disk")?;
        received += chunk.len() as u64;

        if received - last_emit >= 4 << 20 {
            last_emit = received;
            on_progress(received);
        }
    }
    writer
        .flush()
        .await
        .context("could not finish writing the download")?;

    if received != size {
        bail!("downloaded {received} bytes where {size} were expected");
    }
    if hex(&hasher.finalize()) != sha256 {
        bail!("the download does not match its published checksum");
    }
    Ok(())
}

/// Free space under which a server fetches nothing ahead of its use (#169):
/// a prefetch is a guess at a tool the server may never need, and the disk is
/// the agents' first. Chromium alone lands about 600MB, zip and copy at once.
pub const PREFETCH_MIN_FREE: u64 = 2 << 30;

/// Bytes this user may still write on the filesystem holding `path`, or
/// `None` where that cannot be read.
#[cfg(unix)]
pub fn free_bytes(path: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut stat = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: a NUL-terminated path, and a buffer statvfs fills on success.
    if unsafe { libc::statvfs(path.as_ptr(), stat.as_mut_ptr()) } != 0 {
        return None;
    }
    // SAFETY: filled, since it answered 0.
    let stat = unsafe { stat.assume_init() };
    Some(u64::from(stat.f_bavail).saturating_mul(u64::from(stat.f_frsize)))
}

#[cfg(not(unix))]
pub fn free_bytes(_path: &Path) -> Option<u64> {
    None
}

/// Bytes used and in all on the filesystem holding `path`, or `None` where
/// that cannot be read: a Cloud machine's report, which grows its disk.
#[cfg(unix)]
pub fn disk_usage(path: &Path) -> Option<(u64, u64)> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut stat = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: a NUL-terminated path, and a buffer statvfs fills on success.
    if unsafe { libc::statvfs(path.as_ptr(), stat.as_mut_ptr()) } != 0 {
        return None;
    }
    // SAFETY: filled, since it answered 0.
    let stat = unsafe { stat.assume_init() };
    let block = u64::from(stat.f_frsize);
    let total = u64::from(stat.f_blocks).saturating_mul(block);
    let free = u64::from(stat.f_bfree).saturating_mul(block);
    Some((total.saturating_sub(free), total))
}

#[cfg(not(unix))]
pub fn disk_usage(_path: &Path) -> Option<(u64, u64)> {
    None
}

/// Lowercase, zero-padded hex: the spelling every pinned hash is written in.
/// sha2 0.11's digest no longer formats with `{:x}`.
fn hex(digest: &[u8]) -> String {
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The pinned hashes are compared against this spelling, so a hex that
    /// stopped zero-padding would fail every download silently.
    #[test]
    fn a_digest_prints_as_the_pinned_spelling() {
        let digest = hex(&Sha256::digest(b""));

        assert_eq!(
            digest,
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(digest.len(), 64);
    }

    #[test]
    fn a_full_disk_is_found_under_any_context() {
        let full = std::io::Error::from(std::io::ErrorKind::StorageFull);
        let e = anyhow::Error::new(full).context("could not unpack the archive").context("could not fetch the fonts");
        assert_eq!(failure(&e), Failure::Disk);
        let quota = anyhow::Error::new(std::io::Error::from(std::io::ErrorKind::QuotaExceeded));
        assert_eq!(failure(&quota), Failure::Disk);
    }

    #[test]
    fn an_unreached_host_is_named_through_outer_context() {
        let cut = std::io::Error::other("connection reset");
        let e = Err::<(), _>(cut)
            .context(Unreached { host: "downloads.wainhq.com".into(), said: "the download was interrupted".into() })
            .context("could not fetch the libraries Chromium needs")
            .unwrap_err();
        assert_eq!(failure(&e), Failure::Network { host: "downloads.wainhq.com".into() });
        assert_eq!(
            format!("{e:#}"),
            "could not fetch the libraries Chromium needs: the download was interrupted: connection reset"
        );
        let refused = anyhow!(Unreached { host: "storage.googleapis.com".into(), said: "status 503".into() });
        assert_eq!(failure(&refused), Failure::Network { host: "storage.googleapis.com".into() });
    }

    #[test]
    fn anything_else_keeps_its_sentence() {
        let e = anyhow!("the archive did not contain ffmpeg");
        assert_eq!(failure(&e), Failure::Other { detail: "the archive did not contain ffmpeg".into() });
    }

    /// The wire shape every client decodes.
    #[test]
    fn setup_serializes_flat() {
        use serde_json::json;
        let wire = |s: Setup| serde_json::to_value(s).unwrap();
        assert_eq!(wire(Setup::setting_up(42, 100)), json!({"state": "setting_up", "percent": 42}));
        assert_eq!(wire(Setup::setting_up(100, 100)), json!({"state": "setting_up", "percent": 99}));
        assert_eq!(wire(Setup::setting_up(5, 0)), json!({"state": "setting_up", "percent": 0}));
        assert_eq!(wire(Setup::Ready), json!({"state": "ready"}));
        assert_eq!(wire(Setup::Failed(Failure::Disk)), json!({"state": "failed", "reason": "disk"}));
        assert_eq!(
            wire(Setup::Failed(Failure::Network { host: "downloads.wainhq.com".into() })),
            json!({"state": "failed", "reason": "network", "host": "downloads.wainhq.com"})
        );
        assert_eq!(wire(Setup::Failed(Failure::Unsupported)), json!({"state": "failed", "reason": "unsupported"}));
    }

    #[cfg(unix)]
    #[test]
    fn reads_free_space() {
        assert!(free_bytes(&std::env::temp_dir()).is_some_and(|free| free > 0));
        assert!(free_bytes(Path::new("/no/such/place")).is_none());
    }
}
