//! `wain://` links. Every link opens and focuses the app, and nothing reads
//! its path yet.
//!
//! The phones own `wain://connect`, the pairing QR. Nothing should send it to
//! the desktop, and here it focuses the app like any other link. Never log a
//! link: a pairing link carries a server's token.

use tauri::{AppHandle, Manager, Runtime};

/// Adds the two plugins a link needs. A link to a running app is a second
/// launch on Linux and Windows, so single-instance hands its arguments over
/// and exits; on a Mac, LaunchServices sends the running app an `Opened`
/// event instead.
///
/// A dev build skips both: worktree builds run side by side and beside the
/// release, all sharing one identifier, and the scheme belongs to the release.
pub fn plugins<R: Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    if crate::is_dev() {
        return builder;
    }
    // First, so a second copy exits before any other plugin starts.
    builder
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| focus(app)))
        .plugin(tauri_plugin_deep_link::init())
}

/// Listens for links and, in an AppImage, registers the scheme. A .deb, .rpm
/// and the Windows installers declare it at install, and a Mac bundle in its
/// Info.plist; an AppImage is never installed, so it writes its own handler
/// file pointing at wherever it sits now.
pub fn setup<R: Runtime>(app: &AppHandle<R>) {
    let Some(links) = app.try_state::<tauri_plugin_deep_link::DeepLink<R>>() else {
        return;
    };
    let handle = app.clone();
    links.on_open_url(move |_| focus(&handle));
    #[cfg(target_os = "linux")]
    if app.env().appimage.is_some() {
        if let Err(e) = links.register_all() {
            eprintln!("[deep link register err] {e}");
        }
    }
}

fn focus<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    /// Wain is an ADE, not a browser: it claims `wain://` and never `http` or
    /// `https`, on the desktop or as a phone's app link. An overlay config
    /// naming `deep-link` would replace the scheme list on its platform.
    #[test]
    fn claims_the_wain_scheme_alone() {
        let dir = env!("CARGO_MANIFEST_DIR");
        let main: Value = serde_json::from_str(&std::fs::read_to_string(format!("{dir}/tauri.conf.json")).unwrap()).unwrap();
        let links = &main["plugins"]["deep-link"];
        assert_eq!(links["desktop"], json!({ "schemes": ["wain"] }));
        assert!(links.get("mobile").is_none(), "no app links: {links}");
        let mut overlays = 0;
        for entry in std::fs::read_dir(dir).unwrap() {
            let name = entry.unwrap().file_name().into_string().unwrap();
            if !name.starts_with("tauri.") || !name.ends_with(".conf.json") || name == "tauri.conf.json" {
                continue;
            }
            let config: Value = serde_json::from_str(&std::fs::read_to_string(format!("{dir}/{name}")).unwrap()).unwrap();
            assert!(config["plugins"].get("deep-link").is_none(), "{name} names deep-link");
            overlays += 1;
        }
        assert!(overlays >= 8, "read {overlays} overlays");
    }
}
