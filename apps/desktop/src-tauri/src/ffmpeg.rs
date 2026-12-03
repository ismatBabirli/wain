//! A Linux server's own ffmpeg (#169), for `wain browser record` and `wain
//! video add` on a machine that has none: BtbN's static GPL build, mirrored
//! on downloads.wainhq.com with its sources and pinned in `ffmpeg.json`,
//! fetched into `<home>/ffmpeg/<version>/ffmpeg` with no root.
//!
//! One on `PATH` or in a system folder always wins (`recording::on_system`);
//! this is the fallback. Only a server downloads, at start (`prefetch`) or
//! when a recording first asks: `serve.lock` makes it the home's one writer.
//! Any process on the home finds what it downloaded.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use anyhow::{bail, Context, Result};
use serde::Deserialize;
use tokio::{fs, sync::Notify};

use crate::download::{Failure, Setup};

#[derive(Deserialize)]
struct Pins {
    version: String,
    x86_64: Pin,
    aarch64: Pin,
}

/// One arch's zip; `ffmpeg.json` also carries what CI builds it from.
#[derive(Deserialize)]
struct Pin {
    url: String,
    size: u64,
    sha256: String,
}

static PINS: LazyLock<Pins> =
    LazyLock::new(|| serde_json::from_str(include_str!("ffmpeg.json")).expect("ffmpeg.json is valid"));

fn pin() -> Option<&'static Pin> {
    match std::env::consts::ARCH {
        "x86_64" => Some(&PINS.x86_64),
        "aarch64" => Some(&PINS.aarch64),
        _ => None,
    }
}

enum Status {
    Idle,
    Downloading { received: u64, total: u64 },
    Unpacking,
    Failed(anyhow::Error),
}

static STATUS: Mutex<Status> = Mutex::new(Status::Idle);
/// One download loop at a time; a second request wakes the one in backoff.
static RUNNING: AtomicBool = AtomicBool::new(false);
static WAKE: Notify = Notify::const_new();

fn set(status: Status) {
    *STATUS.lock().unwrap() = status;
}

/// `<home>/ffmpeg`, read the way `headless::browser_dir` reads the home, since
/// the recorder asks from a thread of its own.
fn dir() -> PathBuf {
    crate::store::home_override()
        .unwrap_or_else(|| std::env::home_dir().unwrap_or_default().join(".wain"))
        .join("ffmpeg")
}

fn binary_in(dir: &Path) -> PathBuf {
    dir.join(&PINS.version).join("ffmpeg")
}

/// The downloaded ffmpeg, where it is on disk.
pub fn installed() -> Option<PathBuf> {
    Some(binary_in(&dir())).filter(|p| p.is_file())
}

/// Why there is no ffmpeg yet, as a clause the caller's sentence ends with.
/// On a server, starts the download, or wakes one waiting to retry.
pub fn missing() -> String {
    if !crate::SERVER.load(Ordering::Relaxed) {
        return "there is none on this machine; install it with your package manager".into();
    }
    let Some(pin) = pin() else {
        return format!("Wain has no ffmpeg for {} servers", std::env::consts::ARCH);
    };
    // Read before the retry below resets it, or a failure is never reported.
    let said = match &*STATUS.lock().unwrap() {
        Status::Downloading { received, total } => format!(
            "this server is still downloading it ({}%); try again in a minute",
            (received * 100).checked_div(*total).unwrap_or(0)
        ),
        Status::Unpacking => "this server is still downloading it (unpacking); try again in a minute".into(),
        Status::Failed(e) => {
            format!("this server could not download it ({e:#}) and is trying again; ask in a minute")
        }
        Status::Idle => "this server is still downloading it (0%); try again in a minute".into(),
    };
    if !matches!(*STATUS.lock().unwrap(), Status::Downloading { .. } | Status::Unpacking) {
        set(Status::Downloading { received: 0, total: pin.size });
        crate::spawn(run(dir(), pin));
    }
    said
}

/// The download at server start, so a first recording never waits on it.
/// Nothing where the system has an ffmpeg, and nothing on a disk with little
/// room left, where the first recording fetches it instead. Awaited, so the
/// server's downloads go one at a time.
pub async fn prefetch() {
    if crate::recording::on_system().is_some() {
        return;
    }
    let Some(pin) = pin() else { return };
    let dir = dir();
    if binary_in(&dir).is_file() {
        sweep(&dir).await;
        return;
    }
    let home = dir.parent().unwrap_or(&dir);
    let low = |free: &u64| *free < crate::download::PREFETCH_MIN_FREE;
    if let Some(free) = crate::download::free_bytes(home).filter(low) {
        eprintln!("[ffmpeg] {}MB free, so ffmpeg waits for its first use", free >> 20);
        return;
    }
    run(dir, pin).await;
}

/// The prefetch again, at once and whatever the disk says: a reader's Retry.
pub async fn retry() {
    let Some(pin) = pin() else { return };
    if crate::recording::on_system().is_some() || installed().is_some() {
        return;
    }
    run(dir(), pin).await;
}

/// This server's ffmpeg, for a client's pane: ready where the system has one.
pub fn setup() -> Setup {
    if crate::recording::on_system().is_some() || installed().is_some() {
        return Setup::Ready;
    }
    if pin().is_none() {
        return Setup::Failed(Failure::Unsupported);
    }
    match &*STATUS.lock().unwrap() {
        Status::Downloading { received, total } => Setup::setting_up(*received, *total),
        Status::Unpacking => Setup::setting_up(1, 1),
        Status::Failed(e) => Setup::Failed(crate::download::failure(e)),
        Status::Idle => Setup::Absent,
    }
}

/// Download with backoff. Each failure is reported as it happens; the next
/// ask wakes the wait rather than starting a second loop.
async fn run(dir: PathBuf, pin: &'static Pin) {
    if RUNNING.swap(true, Ordering::SeqCst) {
        // `notify_one`: a permit is stored if the loop is between publishing
        // the failure and starting to wait.
        WAKE.notify_one();
        return;
    }
    set(Status::Downloading { received: 0, total: pin.size });
    let backoff = [10, 30, 120, 600];
    let mut attempt = 0;
    loop {
        match download(&dir, pin).await {
            Ok(()) => {
                eprintln!("[ffmpeg] {} ready at {}", PINS.version, binary_in(&dir).display());
                set(Status::Idle);
                break;
            }
            Err(e) => {
                eprintln!("[ffmpeg download err] {e:#}");
                set(Status::Failed(e));
                // Said once, as Chromium's prefetch says its outcome, so a
                // reader of the log (cloud-snapshot.sh) knows it stopped.
                let Some(secs) = backoff.get(attempt) else {
                    eprintln!("[ffmpeg] {} is not ready; the next recording tries again", PINS.version);
                    break;
                };
                attempt += 1;
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(*secs)) => {}
                    _ = WAKE.notified() => {}
                }
                set(Status::Downloading { received: 0, total: pin.size });
            }
        }
    }
    RUNNING.store(false, Ordering::SeqCst);
}

/// Zip to `.part`, verified, its `ffmpeg` alone unpacked into a `.part`
/// directory, run once, renamed into place. The real path only ever holds a
/// binary that passed every check.
async fn download(dir: &Path, pin: &'static Pin) -> Result<()> {
    let version = &PINS.version;
    fs::create_dir_all(dir).await.with_context(|| format!("could not create {}", dir.display()))?;
    let part = dir.join(format!("{version}.zip.part"));
    let total = pin.size;
    let fetched = crate::download::download_verified(
        &pin.url,
        &part,
        total,
        &pin.sha256,
        || false,
        |received| set(Status::Downloading { received, total }),
    )
    .await;
    if let Err(e) = fetched {
        let _ = fs::remove_file(&part).await;
        return Err(e);
    }

    set(Status::Unpacking);
    let stage = dir.join(format!("{version}.part"));
    let _ = fs::remove_dir_all(&stage).await;
    let (from, binary) = (part.clone(), stage.join("ffmpeg"));
    let unpacked = tokio::task::spawn_blocking(move || unpack(&from, &binary)).await.context("unpack task failed")?;
    let _ = fs::remove_file(&part).await;
    unpacked.context("could not unpack ffmpeg")?;

    // An arch or a libc this build cannot run on says so here, not mid-recording.
    let ran = tokio::process::Command::new(stage.join("ffmpeg")).arg("-version").output().await;
    match ran {
        Ok(out) if out.status.success() => {}
        Ok(out) => bail!("the downloaded ffmpeg does not run here: {}", String::from_utf8_lossy(&out.stderr).trim()),
        Err(e) => bail!("the downloaded ffmpeg does not run here: {e}"),
    }

    let version_dir = dir.join(version);
    let _ = fs::remove_dir_all(&version_dir).await;
    fs::rename(&stage, &version_dir).await.context("could not move ffmpeg into place")?;
    sweep(dir).await;
    Ok(())
}

/// The zip's `ffmpeg` entry alone, executable; its licence and source notice
/// came with the download and are not kept.
fn unpack(zip: &Path, binary: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let mut archive = zip::ZipArchive::new(std::fs::File::open(zip)?)?;
    let mut entry = archive.by_name("ffmpeg").context("the archive has no ffmpeg")?;
    std::fs::create_dir_all(binary.parent().context("no parent")?)?;
    let mut out = std::fs::File::create(binary)?;
    std::io::copy(&mut entry, &mut out)?;
    out.set_permissions(std::fs::Permissions::from_mode(0o755))?;
    Ok(())
}

/// Everything in `<home>/ffmpeg` but the current version.
async fn sweep(dir: &Path) {
    let Ok(mut entries) = fs::read_dir(dir).await else { return };
    while let Ok(Some(entry)) = entries.next_entry().await {
        if entry.file_name().to_str() == Some(PINS.version.as_str()) {
            continue;
        }
        let path = entry.path();
        if path.is_dir() {
            let _ = fs::remove_dir_all(&path).await;
        } else {
            let _ = fs::remove_file(&path).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What CI publishes is what the server fetches: one folder per version
    /// on downloads.wainhq.com, sources beside the zips.
    #[test]
    fn pins_name_a_zip_per_arch_under_the_version() {
        for (arch, pin) in [("x86_64", &PINS.x86_64), ("aarch64", &PINS.aarch64)] {
            assert_eq!(
                pin.url,
                format!("https://downloads.wainhq.com/ffmpeg/{v}/wain-ffmpeg-{v}-{arch}.zip", v = PINS.version)
            );
            assert!(pin.size > 0);
            assert_eq!(pin.sha256.len(), 64);
            assert!(pin.sha256.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
        }
    }

    #[tokio::test]
    async fn sweep_keeps_only_the_current_version() {
        let dir = std::env::temp_dir().join(format!("wain-ffmpeg-sweep-{}", std::process::id()));
        for d in [PINS.version.as_str(), "n8.1-old", "n9.1-7-gb19b76de55.part"] {
            std::fs::create_dir_all(dir.join(d)).unwrap();
        }
        std::fs::write(dir.join(format!("{}.zip.part", PINS.version)), b"half").unwrap();
        sweep(&dir).await;
        let left: Vec<_> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(left, vec![std::ffi::OsString::from(&PINS.version)]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Only the binary comes out, executable, whatever else the zip holds.
    #[test]
    fn unpacks_the_binary_alone() {
        use std::io::Write;
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("wain-ffmpeg-unpack-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let zip_path = dir.join("f.zip");
        let mut writer = zip::ZipWriter::new(std::fs::File::create(&zip_path).unwrap());
        let options = zip::write::SimpleFileOptions::default().unix_permissions(0o644);
        for (name, body) in [("LICENSE.txt", "GPL"), ("ffmpeg", "#!/bin/sh\n"), ("SOURCES.txt", "here")] {
            writer.start_file(name, options).unwrap();
            writer.write_all(body.as_bytes()).unwrap();
        }
        writer.finish().unwrap();

        let binary = dir.join("stage/ffmpeg");
        unpack(&zip_path, &binary).unwrap();
        assert_eq!(std::fs::read_to_string(&binary).unwrap(), "#!/bin/sh\n");
        assert_eq!(binary.metadata().unwrap().permissions().mode() & 0o777, 0o755);
        assert_eq!(std::fs::read_dir(dir.join("stage")).unwrap().count(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The real zip through the real path: fetch, verify, unpack, run. ~70MB,
    /// and only once CI has published it, so ignored.
    #[tokio::test]
    #[ignore]
    async fn fetches_the_published_zip() {
        let dir = std::env::temp_dir().join(format!("wain-ffmpeg-real-{}", std::process::id()));
        download(&dir, pin().expect("an arch Wain ships ffmpeg for")).await.unwrap();
        let out = std::process::Command::new(binary_in(&dir)).args(["-hide_banner", "-encoders"]).output().unwrap();
        assert!(String::from_utf8_lossy(&out.stdout).contains("libx264"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
