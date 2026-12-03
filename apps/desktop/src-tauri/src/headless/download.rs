//! Getting Chrome for Testing's `chrome-headless-shell` onto a server, the
//! first time an agent asks for a browser or, on a Linux `wain-serve`, as soon
//! as it starts (#169) — and with it whichever half of Wain's browser pack
//! this machine wants (`pack.rs`). Each zip is the Mac's `chromium.rs` reading
//! without the app: zip to `.part`, size and sha256 checked, unpacked into a
//! `.part` directory, renamed into place, older versions swept. Nothing
//! reports progress but the sentence `wain browser` answers meanwhile, one
//! sentence for all of them.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use tokio::{fs, sync::Notify};

use super::pack;
use crate::download::{Failure, Setup};

/// Chrome for Testing's version. Every hash below is of that version's zip as
/// downloaded and checked by hand; Google publishes md5 and crc32c only.
pub const VERSION: &str = "158.0.8127.88";
const CDN: &str = "https://storage.googleapis.com/chrome-for-testing-public";

struct Zip {
    platform: &'static str,
    size: u64,
    sha256: &'static str,
}

const LINUX_X64: Zip = Zip {
    platform: "linux64",
    size: 132_091_593,
    sha256: "63401333cc587645bfaeea7f0c90958b327d249251e23954a47f30112ca23d5b",
};
const LINUX_ARM64: Zip = Zip {
    platform: "linux-arm64",
    size: 129_942_265,
    sha256: "9f89b7ef6574e4bbf6ddda9f17f1fab5626e93d6f7d852653232d0d3554df975",
};
const MAC_ARM64: Zip = Zip {
    platform: "mac-arm64",
    size: 105_060_087,
    sha256: "69320f6869c4defbbdac8b8fa83aef65dc63975e83bbd06899b75dbea5c464b3",
};
const MAC_X64: Zip = Zip {
    platform: "mac-x64",
    size: 112_314_759,
    sha256: "dc1ac31965cb2ec7794aed8c66127aceea304ae15353cd56fc4b8bde44091548",
};

const WIN_X64: Zip = Zip {
    platform: "win64",
    size: 127_879_225,
    sha256: "e935ea2d4633495b5e9ab7bc66bcd982806329c0ee9ecbafc1ac9596a3b34cdb",
};

fn zip() -> Option<&'static Zip> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => Some(&LINUX_X64),
        ("linux", "aarch64") => Some(&LINUX_ARM64),
        ("macos", "aarch64") => Some(&MAC_ARM64),
        ("macos", "x86_64") => Some(&MAC_X64),
        ("windows", "x86_64") => Some(&WIN_X64),
        _ => None,
    }
}

impl Zip {
    /// The archive's top-level directory, which is also its file stem.
    fn root(&self) -> String {
        format!("chrome-headless-shell-{}", self.platform)
    }

    fn url(&self) -> String {
        format!("{CDN}/{VERSION}/{}/{}.zip", self.platform, self.root())
    }

    fn item(&'static self, dir: &Path) -> Item {
        Item {
            url: self.url(),
            size: self.size,
            sha256: self.sha256.to_string(),
            into: dir.join(VERSION),
            marker: binary_in(Path::new(""), self),
        }
    }
}

/// One pinned zip and the folder it unpacks to.
pub(super) struct Item {
    pub url: String,
    pub size: u64,
    pub sha256: String,
    /// Renamed into place whole, so it only ever holds an archive that
    /// passed every check.
    pub into: PathBuf,
    /// What the archive must hold, relative to `into`.
    pub marker: PathBuf,
}

/// What a launch runs: the binary, and what its own command adds to the
/// environment on this machine (`pack::prepare`).
#[derive(Clone)]
pub struct Browser {
    pub exe: PathBuf,
    pub env: Vec<(&'static str, OsString)>,
}

enum Status {
    Absent,
    Downloading { received: u64, total: u64 },
    /// Bytes as they stood at the zip's last byte, so the percentage holds.
    Extracting { received: u64, total: u64 },
    Ready,
    Failed(anyhow::Error),
}

static STATUS: Mutex<Status> = Mutex::new(Status::Absent);
/// One download loop at a time; a second request wakes the one in backoff.
static RUNNING: AtomicBool = AtomicBool::new(false);
static WAKE: Notify = Notify::const_new();

fn set(status: Status) {
    *STATUS.lock().unwrap() = status;
}

fn busy() -> bool {
    matches!(*STATUS.lock().unwrap(), Status::Downloading { .. } | Status::Extracting { .. })
}

/// `<home>/chromium`, under `WAIN_HOME` where that is set.
async fn dir() -> Result<PathBuf> {
    Ok(crate::store::get_home_app_dir().await?.join("chromium"))
}

fn binary_in(version_dir: &Path, zip: &Zip) -> PathBuf {
    version_dir.join(zip.root()).join(if cfg!(windows) { "chrome-headless-shell.exe" } else { "chrome-headless-shell" })
}

/// Chromium and its environment, once everything it wants is on disk;
/// otherwise a download is started (or a failed one woken) and the answer is
/// the sentence the agent reads.
///
/// Kept while its binary is on disk once it answers: the pack's gaps are
/// worked out once per server start, so a library apt installed since the
/// last one wins.
pub async fn browser() -> Result<Browser, String> {
    static READY: tokio::sync::Mutex<Option<Browser>> = tokio::sync::Mutex::const_new(None);
    let mut ready = READY.lock().await;
    if let Some(browser) = ready.as_ref().filter(|b| b.exe.is_file()) {
        return Ok(browser.clone());
    }
    let zip = zip().ok_or_else(|| {
        format!(
            "there is no headless Chromium for {} {}",
            std::env::consts::OS,
            std::env::consts::ARCH
        )
    })?;
    let dir = dir().await.map_err(|e| format!("{e:#}"))?;
    let exe = binary_in(&dir.join(VERSION), zip);
    if !busy() && exe.is_file() && !pack::wanted(&dir, &exe).await {
        let browser = Browser { env: pack::prepare(&dir, &exe).await?, exe };
        *ready = Some(browser.clone());
        return Ok(browser);
    }
    // Read before the retry below resets it, or a failure is never reported:
    // every call answered "still downloading (0%)" and the agent polled forever.
    let reason = not_ready_reason();
    if !busy() {
        set(Status::Downloading { received: 0, total: zip.size });
        crate::spawn(run(dir, zip));
    }
    Err(reason)
}

/// Why a tab cannot open yet, in the Mac's words where they apply. The pack
/// counts as part of Chromium, so the agent polls one percentage to 100.
fn not_ready_reason() -> String {
    match &*STATUS.lock().unwrap() {
        Status::Downloading { received, total } => {
            format!("Chromium is still downloading ({}%)", (received * 100).checked_div(*total).unwrap_or(0))
        }
        Status::Extracting { .. } => "Chromium is still downloading (unpacking)".into(),
        Status::Failed(e) => {
            format!("Chromium could not be downloaded: {e:#}. Trying again; ask in a minute.")
        }
        Status::Absent | Status::Ready => "Chromium is still downloading (0%)".into(),
    }
}

/// Everything [`browser`] would fetch, fetched now: a Linux `wain-serve`'s
/// start, so a first install and every update both have a browser before an
/// agent asks for one. Returns once it is ready, the retries gave up, or the
/// disk is too full to try, which leaves the first `wain browser` to start it.
pub async fn prefetch() {
    let (Some(_), Ok(dir)) = (zip(), dir().await) else { return };
    let home = dir.parent().unwrap_or(&dir);
    let low = |free: &u64| *free < crate::download::PREFETCH_MIN_FREE;
    if let Some(free) = crate::download::free_bytes(home).filter(low) {
        eprintln!("[headless] {}MB free, so Chromium waits for its first use", free >> 20);
        return;
    }
    retry().await;
    match browser().await {
        Ok(_) => eprintln!("[headless] Chromium is ready"),
        Err(e) => eprintln!("[headless] Chromium is not ready: {e}"),
    }
}

/// The prefetch again, at once and whatever the disk says: a reader's Retry.
/// Wakes a loop waiting out its backoff, or starts one that gave up.
pub async fn retry() {
    let (Some(zip), Ok(dir)) = (zip(), dir().await) else { return };
    if !busy() {
        set(Status::Downloading { received: 0, total: zip.size });
        run(dir, zip).await;
    }
}

/// Chromium and its pack's state, for a client's pane (#168).
pub async fn setup() -> Setup {
    let Some(zip) = zip() else { return Setup::Failed(Failure::Unsupported) };
    match &*STATUS.lock().unwrap() {
        Status::Downloading { received, total } | Status::Extracting { received, total } => {
            return Setup::setting_up(*received, *total)
        }
        Status::Failed(e) => return Setup::Failed(crate::download::failure(e)),
        Status::Ready => return Setup::Ready,
        Status::Absent => {}
    }
    // Absent until something fetches, which a server that is not Linux's
    // never does at start: a Chromium already on disk is ready.
    match dir().await {
        Ok(dir) if binary_in(&dir.join(VERSION), zip).is_file() => Setup::Ready,
        _ => Setup::Absent,
    }
}

/// Download with backoff. Each failure is reported as it happens; the next
/// `wain browser` call wakes the wait rather than starting a second loop.
async fn run(dir: PathBuf, zip: &'static Zip) {
    if RUNNING.swap(true, Ordering::SeqCst) {
        // `notify_one`: a permit is stored if the loop is between publishing
        // the failure and starting to wait.
        WAKE.notify_one();
        return;
    }
    let backoff = [10, 30, 120, 600];
    let mut attempt = 0;
    loop {
        match fetch(&dir, zip).await {
            Ok(()) => break,
            Err(e) => {
                eprintln!("[headless chromium download err] {e:#}");
                set(Status::Failed(e));
                let Some(secs) = backoff.get(attempt) else { break };
                attempt += 1;
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(*secs)) => {}
                    _ = WAKE.notified() => {}
                }
                set(Status::Downloading { received: 0, total: zip.size });
            }
        }
    }
    RUNNING.store(false, Ordering::SeqCst);
}

/// Bytes across every zip one fetch wants, so the percentage covers them all.
struct Progress {
    done: u64,
    total: u64,
}

/// Chromium, then the pack's libraries where this machine lacks some, then
/// its fonts where the machine's own fall short (`pack::fonts`): one zip at a time.
async fn fetch(dir: &Path, zip: &'static Zip) -> Result<()> {
    pack::sweep(dir).await;
    let exe = binary_in(&dir.join(VERSION), zip);
    let chromium = (!exe.is_file()).then(|| zip.item(dir));
    // Only Chromium on disk can say whether its libraries are wanted, so
    // until then they are counted: dropping them later moves the percentage
    // on, never back.
    let libs = match pack::libs(dir) {
        Some(_) if chromium.is_none() && !pack::gaps(&exe).await => None,
        libs => libs,
    };
    let fonts = pack::fonts(dir).await;
    let total = [&chromium, &libs, &fonts].into_iter().flatten().map(|item| item.size).sum();
    let mut progress = Progress { done: 0, total };
    if let Some(item) = &chromium {
        get(item, &mut progress).await?;
        sweep(dir, &[VERSION, "libs", "fonts"]).await;
    }
    if let Some(item) = libs {
        if chromium.is_some() && !pack::gaps(&exe).await {
            progress.total -= item.size;
        } else {
            get(&item, &mut progress).await.context("could not fetch the libraries Chromium needs")?;
        }
    }
    if let Some(item) = fonts {
        get(&item, &mut progress).await.context("could not fetch Chromium's fonts")?;
    }
    set(Status::Ready);
    Ok(())
}

/// Zip to `.part`, verified, unpacked into a `.part` directory, renamed into
/// place. The real path only ever holds an archive that passed every check.
async fn get(item: &Item, progress: &mut Progress) -> Result<()> {
    let (Some(dir), Some(leaf)) = (item.into.parent(), item.into.file_name()) else {
        bail!("nowhere to unpack {}", item.url);
    };
    let leaf = leaf.to_string_lossy();
    fs::create_dir_all(dir).await.with_context(|| format!("could not create {}", dir.display()))?;
    let part = dir.join(format!("{leaf}.zip.part"));
    eprintln!("[headless] fetching {}", item.url);
    let (done, total) = (progress.done, progress.total);
    set(Status::Downloading { received: done, total });
    let fetched = crate::download::download_verified(
        &item.url,
        &part,
        item.size,
        &item.sha256,
        || false,
        |received| set(Status::Downloading { received: done + received, total }),
    )
    .await;
    if let Err(e) = fetched {
        let _ = fs::remove_file(&part).await;
        return Err(e);
    }

    set(Status::Extracting { received: done + item.size, total });
    let stage = dir.join(format!("{leaf}.part"));
    let _ = fs::remove_dir_all(&stage).await;
    let (from, into) = (part.clone(), stage.clone());
    // The `zip` crate rather than `unzip`, which a fresh Ubuntu has not got.
    // It sets each entry's unix mode, so the binary lands executable.
    let unpacked = tokio::task::spawn_blocking(move || -> Result<()> {
        let file = std::fs::File::open(&from)?;
        zip::ZipArchive::new(file)?.extract(&into)?;
        Ok(())
    })
    .await
    .context("unpack task failed")?;
    let _ = fs::remove_file(&part).await;
    unpacked.context("could not unpack the archive")?;
    if !stage.join(&item.marker).is_file() {
        bail!("the archive did not contain {}", item.marker.display());
    }

    let _ = fs::remove_dir_all(&item.into).await;
    fs::rename(&stage, &item.into).await.with_context(|| format!("could not move {} into place", item.into.display()))?;
    progress.done += item.size;
    Ok(())
}

/// Everything in `dir` but `keep`: older versions, and a cut download's `.part`s.
pub(super) async fn sweep(dir: &Path, keep: &[&str]) {
    let Ok(mut entries) = fs::read_dir(dir).await else { return };
    while let Ok(Some(entry)) = entries.next_entry().await {
        if keep.iter().any(|k| entry.file_name() == *k) {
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

    #[test]
    fn urls_are_chrome_for_testing_s() {
        assert_eq!(
            LINUX_ARM64.url(),
            "https://storage.googleapis.com/chrome-for-testing-public/158.0.8127.88/linux-arm64/chrome-headless-shell-linux-arm64.zip"
        );
        for z in [&LINUX_X64, &LINUX_ARM64, &MAC_ARM64, &MAC_X64] {
            assert_eq!(z.sha256.len(), 64);
            assert!(z.sha256.bytes().all(|b| b.is_ascii_hexdigit()));
        }
    }

    /// A pane reads one percentage across every zip, held through unpacking,
    /// and a failure with the reason the fetch met.
    #[tokio::test]
    async fn setup_reads_the_download_s_status() {
        set(Status::Downloading { received: 21, total: 50 });
        assert_eq!(setup().await, Setup::SettingUp { percent: 42 });
        set(Status::Extracting { received: 50, total: 50 });
        assert_eq!(setup().await, Setup::SettingUp { percent: 99 });
        let full = anyhow::Error::new(std::io::Error::from(std::io::ErrorKind::StorageFull));
        set(Status::Failed(full.context("could not unpack the archive")));
        assert_eq!(setup().await, Setup::Failed(Failure::Disk));
        set(Status::Ready);
        assert_eq!(setup().await, Setup::Ready);
        set(Status::Absent);
    }

    /// The pack's folders live beside Chromium's versions, so Chromium's own
    /// sweep must leave them.
    #[tokio::test]
    async fn sweeping_chromium_keeps_the_pack() {
        let dir = std::env::temp_dir().join(format!("wain-sweep-{}", uuid::Uuid::new_v4()));
        for name in ["157.0.1.2", VERSION, "libs/1", "fonts/1"] {
            std::fs::create_dir_all(dir.join(name)).unwrap();
        }
        std::fs::write(dir.join("157.0.1.2.zip.part"), b"").unwrap();
        sweep(&dir, &[VERSION, "libs", "fonts"]).await;
        let mut left: Vec<String> =
            std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        left.sort();
        assert_eq!(left, [VERSION, "fonts", "libs"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The real archive through the real path: fetch, verify, unpack. What a
    /// `zip` bump has to pass, since only a real archive says whether entry
    /// modes still land and the binary runs. ~100MB, so ignored.
    #[tokio::test]
    #[ignore]
    #[cfg(unix)]
    async fn unpacks_the_real_archive() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("wain-headless-{}", std::process::id()));
        let zip = zip().expect("a platform Chrome for Testing ships");
        let item = zip.item(&dir);
        get(&item, &mut Progress { done: 0, total: item.size }).await.unwrap();
        let binary = binary_in(&dir.join(VERSION), zip);
        assert!(binary.metadata().unwrap().permissions().mode() & 0o111 != 0);
        let out = std::process::Command::new(&binary).arg("--version").output().unwrap();
        assert!(String::from_utf8_lossy(&out.stdout).contains(VERSION));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
