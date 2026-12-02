//! Wain's browser pack (#169): the libraries `chrome-headless-shell` links
//! and a bare Linux lacks, and fonts with a fontconfig for a machine that has
//! none. browser-pack.yml builds it from Ubuntu 22.04, Wain's glibc floor, and
//! `browser-pack.json` pins it. No root, no package manager: it lands under
//! `<home>/chromium` beside Chromium, through the same verified download.
//!
//! **Only the gaps are filled.** The whole pack first on `LD_LIBRARY_PATH`
//! would load jammy's glib beside a newer system's GIO modules, which fails
//! ("undefined symbol: g_module_open_full"). So `ldd` runs with nothing added,
//! each soname it cannot find is linked from the pack into `libs/active/`, and
//! `ldd` runs again with that folder until nothing is missing: a pack
//! library's own needs show up a pass after it lands. The folder is rebuilt
//! once per server start, so a library apt installed since then wins.
//!
//! **Chromium's command alone carries it.** `LD_LIBRARY_PATH` and
//! `FONTCONFIG_FILE` go on that `Command`, never on the server's environment,
//! or every agent's shell and `git` would load the pack's libraries too.
//!
//! ```text
//! <home>/chromium/libs/<pack>/   lib/, licenses/, manifest.json
//! <home>/chromium/libs/active/   links to what this machine lacks
//! <home>/chromium/fonts/<pack>/  fonts/, fonts.conf.in, licenses/, manifest.json,
//!                                and the fonts.conf and cache/ written from it
//! ```

use std::collections::{BTreeSet, HashMap};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use anyhow::{Context, Result};
use serde::Deserialize;
use tokio::fs;

use super::download::Item;

#[derive(Deserialize)]
struct Pins {
    version: String,
    libs: HashMap<String, Pin>,
    fonts: Pin,
}

#[derive(Deserialize)]
struct Pin {
    url: String,
    size: u64,
    sha256: String,
}

/// Compiled in, so a binary only ever fetches the pack its own Chromium was
/// checked against.
static PINS: LazyLock<Pins> =
    LazyLock::new(|| serde_json::from_str(include_str!("browser-pack.json")).expect("browser-pack.json parses"));

/// The library zip's `manifest.json`, the two lists gap-filling reads.
#[derive(Deserialize)]
struct Manifest {
    /// Every soname the pack can stand in for.
    libs: Vec<String>,
    /// NSS's modules, which `libnss3` opens from its own folder and never
    /// through the loader, so `ldd` never names them.
    nss: Vec<String>,
}

impl Pin {
    fn item(&self, into: PathBuf, marker: &str) -> Item {
        Item { url: self.url.clone(), size: self.size, sha256: self.sha256.clone(), into, marker: marker.into() }
    }
}

fn libs_dir(dir: &Path) -> PathBuf {
    dir.join("libs").join(&PINS.version)
}

fn fonts_dir(dir: &Path) -> PathBuf {
    dir.join("fonts").join(&PINS.version)
}

fn active_dir(dir: &Path) -> PathBuf {
    dir.join("libs").join("active")
}

/// The library zip, where this machine might want it and it is not on disk
/// yet. Whether it is wanted is `gaps`'s answer, once Chromium is here to ask.
pub(super) fn libs(dir: &Path) -> Option<Item> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    let into = libs_dir(dir);
    let pin = PINS.libs.get(std::env::consts::ARCH)?;
    (!into.join("manifest.json").is_file()).then(|| pin.item(into, "manifest.json"))
}

/// The font zip, where the machine has no fontconfig of its own and it is not
/// on disk yet. Without a config Chromium 158's renderer aborts on its first page.
pub(super) fn fonts(dir: &Path) -> Option<Item> {
    if !cfg!(target_os = "linux") || system_fonts() {
        return None;
    }
    let into = fonts_dir(dir);
    (!into.join("fonts.conf.in").is_file()).then(|| PINS.fonts.item(into, "fonts.conf.in"))
}

/// Whether the machine configures fontconfig itself. Taken over only where it
/// does not, so a box set up with apt keeps its own fonts and rules; Wain's
/// config still lists the system's font folders.
fn system_fonts() -> bool {
    Path::new("/etc/fonts/fonts.conf").exists()
}

/// Whether anything is left to download before Chromium can start here.
pub(super) async fn wanted(dir: &Path, exe: &Path) -> bool {
    fonts(dir).is_some() || (libs(dir).is_some() && gaps(exe).await)
}

/// Whether the machine lacks any library Chromium links, asked with nothing
/// added to the library path.
pub(super) async fn gaps(exe: &Path) -> bool {
    match missing(&chromium_files(exe), None).await {
        Some(missing) => !missing.is_empty(),
        None => false,
    }
}

/// Chromium and its own libraries, which it opens at run time (SwiftShader,
/// EGL), so their needs count as its own.
fn chromium_files(exe: &Path) -> Vec<PathBuf> {
    let mut files = vec![exe.to_path_buf()];
    if let Some(Ok(entries)) = exe.parent().map(std::fs::read_dir) {
        let mut own: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_file() && p.file_name().is_some_and(|n| n.to_string_lossy().contains(".so")))
            .collect();
        own.sort();
        files.extend(own);
    }
    files
}

/// Every soname `ldd` cannot find for `files`, with `active` on the library
/// path. `None` where there is no `ldd` to ask, which leaves Chromium's own
/// loader error to say what is wrong.
async fn missing(files: &[PathBuf], active: Option<&Path>) -> Option<BTreeSet<String>> {
    let mut command = tokio::process::Command::new("ldd");
    command.args(files).env("LC_ALL", "C").kill_on_drop(true);
    if let Some(active) = active {
        command.env("LD_LIBRARY_PATH", library_path(active));
    }
    match command.output().await {
        // Non-zero whenever one file is not a dynamic object; the rest still print.
        Ok(out) => Some(parse_missing(&String::from_utf8_lossy(&out.stdout))),
        Err(e) => {
            eprintln!("[headless] could not run ldd ({e}); Chromium starts without the browser pack");
            None
        }
    }
}

fn parse_missing(ldd: &str) -> BTreeSet<String> {
    ldd.lines()
        .filter(|l| l.contains("=> not found"))
        .filter_map(|l| l.split_whitespace().next().map(str::to_string))
        .collect()
}

/// `active` ahead of whatever library path the server itself was given, so
/// Chromium still sees that one.
fn library_path(active: &Path) -> OsString {
    let mut path = active.as_os_str().to_os_string();
    if let Some(inherited) = std::env::var_os("LD_LIBRARY_PATH").filter(|v| !v.is_empty()) {
        path.push(":");
        path.push(inherited);
    }
    path
}

/// What Chromium's own command adds to its environment on this machine:
/// the gaps filled from the pack, and Wain's fonts where there is no
/// fontconfig. Once per server start (`download::browser` keeps the answer).
///
/// A library still missing afterwards is one the pack does not carry. That is
/// a bug in Wain, not something the machine's owner can be asked to fix, so
/// the sentence names it and the log keeps it.
pub(super) async fn prepare(dir: &Path, exe: &Path) -> Result<Vec<(&'static str, OsString)>, String> {
    if !cfg!(target_os = "linux") {
        return Ok(Vec::new());
    }
    // Absolute, since `WAIN_HOME` may not be and Chromium resolves both
    // variables from its own working directory.
    let dir = std::path::absolute(dir).map_err(|e| format!("Chromium could not get ready: {e}"))?;
    let mut env = Vec::new();
    let active = active_dir(&dir);
    let filled = gap_fill(&libs_dir(&dir), &active, &chromium_files(exe), missing)
        .await
        .map_err(|e| format!("Chromium could not get ready: {e:#}"))?;
    match filled {
        Fill::Nothing => {}
        Fill::Linked(linked) => {
            eprintln!("[headless] linked {} libraries from the browser pack: {}", linked.len(), linked.join(" "));
            env.push(("LD_LIBRARY_PATH", library_path(&active)));
        }
        Fill::Lacks(lacking) => {
            let lacking = lacking.into_iter().collect::<Vec<_>>().join(", ");
            eprintln!(
                "[headless] Wain bug: the browser pack {} for {} lacks {lacking}, which Chromium {} needs here",
                PINS.version,
                std::env::consts::ARCH,
                super::download::VERSION
            );
            return Err(format!(
                "Chromium cannot start on this server: it needs {lacking}, which Wain's browser pack does not \
                 carry. That is a bug in Wain, and it is in the server's log."
            ));
        }
    }
    if !system_fonts() {
        let conf = write_fonts_conf(&fonts_dir(&dir)).await.map_err(|e| format!("Chromium could not get ready: {e:#}"))?;
        env.push(("FONTCONFIG_FILE", conf.into_os_string()));
    }
    Ok(env)
}

enum Fill {
    /// The machine has every library.
    Nothing,
    /// These were linked, and now nothing is missing.
    Linked(Vec<String>),
    /// These are missing still, and the pack has none of them.
    Lacks(BTreeSet<String>),
}

/// `ldd`, link what it names from the pack, `ldd` again with those, until
/// nothing new turns up. `ask` is `missing`, but for the tests.
async fn gap_fill(
    pack: &Path,
    active: &Path,
    chromium: &[PathBuf],
    ask: impl AsyncFn(&[PathBuf], Option<&Path>) -> Option<BTreeSet<String>>,
) -> Result<Fill> {
    match fs::remove_dir_all(active).await {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            return Err(e).with_context(|| format!("could not clear {}", active.display()))
        }
        _ => {}
    }
    let Some(first) = ask(chromium, None).await else { return Ok(Fill::Nothing) };
    if first.is_empty() {
        return Ok(Fill::Nothing);
    }
    let manifest: Option<Manifest> = fs::read(pack.join("manifest.json"))
        .await
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok());
    let Some(manifest) = manifest else { return Ok(Fill::Lacks(first)) };
    fs::create_dir_all(active).await.with_context(|| format!("could not create {}", active.display()))?;

    let lib = pack.join("lib");
    let mut linked = Vec::new();
    // What each pass asks about: Chromium, and every library linked so far,
    // NSS's modules included, since softokn needs sqlite.
    let mut scan = chromium.to_vec();
    let mut lacking = BTreeSet::new();
    let mut round = first;
    loop {
        let mut grew = false;
        for soname in round {
            if lacking.contains(&soname) {
                continue;
            }
            // Linked and still not found is a pack library its loader
            // refuses, which only a new pack can fix.
            if linked.contains(&soname) || !manifest.libs.contains(&soname) {
                lacking.insert(soname);
                continue;
            }
            link(&lib, active, &soname).await?;
            scan.push(active.join(&soname));
            if soname == "libnss3.so" {
                for module in &manifest.nss {
                    link(&lib, active, module).await?;
                    if !module.ends_with(".chk") {
                        scan.push(active.join(module));
                    }
                }
            }
            linked.push(soname);
            grew = true;
        }
        if !grew {
            break;
        }
        round = ask(&scan, Some(active)).await.unwrap_or_default();
    }
    Ok(if lacking.is_empty() { Fill::Linked(linked) } else { Fill::Lacks(lacking) })
}

async fn link(from: &Path, active: &Path, name: &str) -> Result<()> {
    let target = from.join(name);
    let at = active.join(name);
    if fs::symlink_metadata(&at).await.is_ok() {
        return Ok(());
    }
    #[cfg(unix)]
    let linked = fs::symlink(&target, &at).await;
    #[cfg(not(unix))]
    let linked = fs::copy(&target, &at).await.map(|_| ());
    linked.with_context(|| format!("could not link {}", at.display()))
}

/// Writes `fonts.conf` beside the template with this home's absolute paths,
/// fontconfig's cache inside the home too, and answers its path. Rewritten
/// each start, so a home that moved still points at its own fonts.
async fn write_fonts_conf(fonts: &Path) -> Result<PathBuf> {
    let template = fs::read_to_string(fonts.join("fonts.conf.in"))
        .await
        .with_context(|| format!("could not read {}", fonts.join("fonts.conf.in").display()))?;
    let conf = fonts.join("fonts.conf");
    crate::store::write_atomic(&conf, fill_fonts_conf(&template, &fonts.join("fonts"), &fonts.join("cache"))).await?;
    Ok(conf)
}

fn fill_fonts_conf(template: &str, fonts: &Path, cache: &Path) -> String {
    let xml = |p: &Path| p.display().to_string().replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;");
    template.replace("@WAIN_FONTS@", &xml(fonts)).replace("@WAIN_FONT_CACHE@", &xml(cache))
}

/// Every pack folder but this binary's, and whatever a cut download left:
/// what a bump of the pack sweeps, whether or not this machine wants the new one.
pub(super) async fn sweep(dir: &Path) {
    if !cfg!(target_os = "linux") {
        return;
    }
    super::download::sweep(&dir.join("libs"), &[&PINS.version, "active"]).await;
    super::download::sweep(&dir.join("fonts"), &[&PINS.version]).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pins_name_the_pack_per_arch() {
        for arch in ["x86_64", "aarch64"] {
            let pin = &PINS.libs[arch];
            assert!(pin.url.ends_with(&format!("/browser-pack/{0}/wain-browser-libs-{0}-{arch}.zip", PINS.version)));
            assert!(pin.size > 0);
        }
        assert!(PINS.fonts.url.ends_with(&format!("/wain-browser-fonts-{}.zip", PINS.version)));
        for pin in PINS.libs.values().chain([&PINS.fonts]) {
            assert!(pin.url.starts_with("https://downloads.wainhq.com/"));
            assert_eq!(pin.sha256.len(), 64);
            assert!(pin.sha256.bytes().all(|b| b.is_ascii_hexdigit()));
        }
    }

    #[test]
    fn reads_only_the_missing_sonames() {
        let ldd = "/x/chrome-headless-shell:\n\
                   \tlinux-vdso.so.1 (0x00007ffd)\n\
                   \tlibnss3.so => not found\n\
                   \tlibglib-2.0.so.0 => /lib/x86_64-linux-gnu/libglib-2.0.so.0 (0x00007f)\n\
                   /x/libEGL.so:\n\
                   \tlibnss3.so => not found\n\
                   \tlibX11.so.6 => not found\n\
                   \tnot a dynamic executable\n";
        assert_eq!(parse_missing(ldd).into_iter().collect::<Vec<_>>(), ["libX11.so.6", "libnss3.so"]);
    }

    #[test]
    fn fonts_conf_takes_absolute_escaped_paths() {
        let filled = fill_fonts_conf(
            "<dir>@WAIN_FONTS@</dir><cachedir>@WAIN_FONT_CACHE@</cachedir>",
            Path::new("/srv/a&b/fonts"),
            Path::new("/srv/a&b/cache"),
        );
        assert_eq!(filled, "<dir>/srv/a&amp;b/fonts</dir><cachedir>/srv/a&amp;b/cache</cachedir>");
    }

    /// The template CI ships with is the one the server fills: both
    /// placeholders present, nothing else of the form left behind.
    #[test]
    fn fills_the_shipped_template() {
        let template = include_str!("../../../../../.github/scripts/browser-pack/fonts.conf.in");
        let filled = fill_fonts_conf(template, Path::new("/h/fonts"), Path::new("/h/cache"));
        assert!(filled.contains("<dir>/h/fonts</dir>") && filled.contains("<cachedir>/h/cache</cachedir>"));
        assert!(!filled.contains("@WAIN_"));
    }

    /// A machine as `ldd` sees it: what each file needs, and what the system
    /// has. A soname is found where the system has it or `active` links it.
    struct Machine {
        needs: HashMap<&'static str, Vec<&'static str>>,
        has: Vec<&'static str>,
    }

    impl Machine {
        async fn ask(&self, files: &[PathBuf], active: Option<&Path>) -> Option<BTreeSet<String>> {
            let mut missing = BTreeSet::new();
            for file in files {
                let name = file.file_name().unwrap().to_str().unwrap();
                for need in self.needs.get(name).into_iter().flatten() {
                    if !self.has.contains(need) && !active.is_some_and(|a| a.join(need).exists()) {
                        missing.insert(need.to_string());
                    }
                }
            }
            Some(missing)
        }
    }

    /// A pack holding `libs` and `nss` as empty files, and where its
    /// `active` folder goes.
    fn pack(libs: &[&str], nss: &[&str]) -> (PathBuf, PathBuf) {
        let root = std::env::temp_dir().join(format!("wain-pack-{}", uuid::Uuid::new_v4()));
        let lib = root.join("pack/lib");
        std::fs::create_dir_all(&lib).unwrap();
        for name in libs.iter().chain(nss) {
            std::fs::write(lib.join(name), b"").unwrap();
        }
        let manifest = serde_json::json!({ "libs": libs, "nss": nss });
        std::fs::write(root.join("pack/manifest.json"), manifest.to_string()).unwrap();
        (root.join("pack"), root.join("active"))
    }

    fn listed(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> =
            std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        names
    }

    #[tokio::test]
    async fn links_only_the_gaps_and_what_they_need_in_turn() {
        let machine = Machine {
            needs: HashMap::from([
                ("chrome", vec!["libglib-2.0.so.0", "libnss3.so", "libX11.so.6"]),
                ("libEGL.so", vec!["libX11.so.6"]),
                ("libX11.so.6", vec!["libxcb.so.1"]),
                ("libsoftokn3.so", vec!["libsqlite3.so.0"]),
            ]),
            has: vec!["libglib-2.0.so.0"],
        };
        let (pack, active) = pack(
            &["libglib-2.0.so.0", "libnss3.so", "libX11.so.6", "libxcb.so.1", "libsqlite3.so.0"],
            &["libsoftokn3.so", "libsoftokn3.chk"],
        );
        let chromium = [PathBuf::from("/c/chrome"), PathBuf::from("/c/libEGL.so")];
        let fill = gap_fill(&pack, &active, &chromium, async |f, a| machine.ask(f, a).await).await.unwrap();
        let Fill::Linked(order) = fill else { panic!("expected every gap filled") };
        // The system's own glib stays; X11's needs and NSS's land a pass later.
        assert_eq!(order, ["libX11.so.6", "libnss3.so", "libsqlite3.so.0", "libxcb.so.1"]);
        assert_eq!(
            listed(&active),
            ["libX11.so.6", "libnss3.so", "libsoftokn3.chk", "libsoftokn3.so", "libsqlite3.so.0", "libxcb.so.1"]
        );
        assert_eq!(std::fs::read_link(active.join("libnss3.so")).unwrap(), pack.join("lib/libnss3.so"));
        let _ = std::fs::remove_dir_all(pack.parent().unwrap());
    }

    /// A start after apt installed everything clears the last start's links.
    #[tokio::test]
    async fn a_complete_machine_takes_nothing() {
        let machine = Machine { needs: HashMap::from([("chrome", vec!["libnss3.so"])]), has: vec!["libnss3.so"] };
        let (pack, active) = pack(&["libnss3.so"], &[]);
        std::fs::create_dir_all(&active).unwrap();
        std::fs::write(active.join("libnss3.so"), b"").unwrap();
        let chromium = [PathBuf::from("chrome")];
        let fill = gap_fill(&pack, &active, &chromium, async |f, a| machine.ask(f, a).await);
        assert!(matches!(fill.await.unwrap(), Fill::Nothing));
        assert!(!active.exists());
        let _ = std::fs::remove_dir_all(pack.parent().unwrap());
    }

    #[tokio::test]
    async fn names_what_the_pack_lacks() {
        let machine = Machine {
            needs: HashMap::from([("chrome", vec!["libnss3.so"]), ("libnss3.so", vec!["libnew.so.1"])]),
            has: vec![],
        };
        let (pack, active) = pack(&["libnss3.so"], &[]);
        let chromium = [PathBuf::from("chrome")];
        let fill = gap_fill(&pack, &active, &chromium, async |f, a| machine.ask(f, a).await);
        let Fill::Lacks(lacking) = fill.await.unwrap() else { panic!("expected a gap the pack cannot fill") };
        assert_eq!(lacking.into_iter().collect::<Vec<_>>(), ["libnew.so.1"]);
        let _ = std::fs::remove_dir_all(pack.parent().unwrap());
    }
}
