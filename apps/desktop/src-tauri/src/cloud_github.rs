//! A Wain Cloud machine's GitHub access (#254): the token for its one repo,
//! held in `wain-serve`'s memory and minted again before it runs out, and the
//! git credential helper and `gh` shim that hand it to every agent. Nothing
//! here writes the token anywhere, since a machine's disk is saved whole once
//! it sleeps a day and outlives the task. A bot's own machine (#258) has no
//! one repo: it asks a token per repo with its machine secret, git naming the
//! repo by its path and the `gh` shim by `gh`'s own arguments.

use anyhow::{bail, Context, Result};
use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Where the control plane leaves this machine's grant, at create. Read here
/// for its `github` field alone; `cloud_machine` reads the rest.
const CLOUD_FILE: &str = "cloud.json";

/// A token with less than this left is minted again rather than handed out,
/// so a push or a `gh` call never starts on one about to die.
const REFRESH_BEFORE: u64 = 10 * 60;

/// Where the `gh` shim goes, under the home.
#[cfg(unix)]
const SHIM_DIR: &str = "bin";

/// The host every token is for. The helper answers nothing else.
#[cfg(unix)]
const GITHUB: &str = "https://github.com";

#[derive(Deserialize)]
struct CloudFile {
    url: String,
    #[serde(default)]
    secret: String,
    /// `bot` on a bot's own machine, which asks per repo.
    #[serde(default)]
    kind: Option<String>,
    /// Present where the control plane bound this machine to a repo, or
    /// named whom a bot's commits are from.
    #[serde(default)]
    github: Option<Github>,
}

impl CloudFile {
    fn bot(&self) -> bool {
        self.kind.as_deref() == Some("bot")
    }
}

#[derive(Deserialize)]
struct Github {
    /// Signed by the control plane; traded for a token, never sent to GitHub.
    /// None on a bot's machine.
    #[serde(default)]
    grant: Option<String>,
    #[serde(default)]
    author: Option<Author>,
}

/// Whom commits made here name: the user, by GitHub's noreply address.
#[derive(Deserialize)]
#[cfg_attr(not(unix), allow(dead_code))]
struct Author {
    name: String,
    email: String,
}

fn read_cloud_file(text: &str) -> Result<CloudFile> {
    serde_json::from_str(text).context("cloud.json is not {url, github}")
}

struct Held {
    token: String,
    expires_at: u64,
}

static HELD: tokio::sync::Mutex<Option<Held>> = tokio::sync::Mutex::const_new(None);
/// A bot's machine's tokens, one per repo.
static HELD_REPOS: std::sync::LazyLock<tokio::sync::Mutex<std::collections::HashMap<String, Held>>> =
    std::sync::LazyLock::new(Default::default);

fn now_unix() -> u64 {
    // Wall clock, not `Instant`: a machine paused for an hour must count it.
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Wain Cloud refusing this machine a token, as its 409 says it: what the
/// task's line shows. Its `Display` is the line itself, so git and `gh` pass
/// the same words on.
#[derive(Debug, Clone, PartialEq)]
struct Lost {
    repo: String,
    reason: String,
    message: String,
}

impl std::fmt::Display for Lost {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for Lost {}

/// The reason last put in the task's transcript, so a refusal that every git
/// call meets again is one line, not one per call. Cleared by a token.
static SHOWN: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// This machine's GitHub token and its expiry in unix seconds, minted by the
/// control plane where the one held has under ten minutes left. A lost access
/// also lands in the task's transcript, once per reason. A bot's machine
/// needs `repo` named and shows nothing: its refusal is one repo's, which the
/// agent reads off git's error and tells the user.
pub async fn github_token(repo: Option<String>, app: &crate::sink::Sink) -> Result<(String, u64)> {
    let home = crate::store::get_home_app_dir().await?;
    let text = tokio::fs::read_to_string(home.join(CLOUD_FILE)).await.unwrap_or_default();
    if read_cloud_file(&text).is_ok_and(|c| c.bot()) {
        let sandbox = crate::cloud_machine::sandbox().await.context("this machine doesn't know its Wain Cloud id")?;
        return repo_token_in(&home, &sandbox, repo.as_deref(), &HELD_REPOS, now_unix()).await;
    }
    let answer = token_in(&home, &HELD, now_unix()).await;
    let lost = answer.as_ref().err().and_then(|e| e.downcast_ref::<Lost>());
    if answer.is_ok() || lost.is_some() {
        if let Some(lost) = news(&SHOWN, lost) {
            show(lost, app).await;
        }
    }
    answer
}

/// Whether `lost` is a line the transcript doesn't already end on. A token
/// (`None`) forgets the last one, so access lost again later shows again.
fn news<'a>(shown: &std::sync::Mutex<Option<String>>, lost: Option<&'a Lost>) -> Option<&'a Lost> {
    let mut shown = shown.lock().unwrap_or_else(|e| e.into_inner());
    let reason = lost.map(|l| l.reason.clone());
    if *shown == reason {
        return None;
    }
    *shown = reason;
    lost
}

/// Logs `lost` into every live session here. A Cloud machine is one task's,
/// forks and the task's own children aside, and each of them lost it too.
async fn show(lost: &Lost, app: &crate::sink::Sink) {
    let Ok(items) = crate::store::read_index().await else { return };
    for item in items.iter().filter(|i| !i.archived) {
        let payload = crate::events::AgentEventPayload::CloudGithubLost {
            repo: lost.repo.clone(),
            reason: lost.reason.clone(),
            message: lost.message.clone(),
        };
        if let Err(e) = crate::session::manager().log_event(&item.session_id, item.harness, payload, app).await {
            eprintln!("[cloud] {}: {e:#}", item.session_id);
        }
    }
}

/// A bot's machine's token for `repo`, held per repo like [`token_in`]'s.
async fn repo_token_in(
    home: &Path,
    sandbox: &str,
    repo: Option<&str>,
    held: &tokio::sync::Mutex<std::collections::HashMap<String, Held>>,
    now: u64,
) -> Result<(String, u64)> {
    let Some(repo) = repo else {
        bail!("This bot's Cloud machine reaches GitHub one repo at a time: run gh inside a clone of the repo, or pass --repo owner/name.");
    };
    let key = repo.to_ascii_lowercase();
    let mut held = held.lock().await;
    if let Some(h) = held.get(&key).filter(|h| h.expires_at > now + REFRESH_BEFORE) {
        return Ok((h.token.clone(), h.expires_at));
    }
    let cloud = read_cloud_file(&tokio::fs::read_to_string(home.join(CLOUD_FILE)).await?)?;
    let url = format!("{}/github/repo-token", cloud.url.trim_end_matches('/'));
    let answer = crate::http()
        .post(&url)
        .bearer_auth(cloud.secret.trim())
        .json(&serde_json::json!({ "sandbox": sandbox, "repo": repo }))
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .with_context(|| format!("could not reach {url}"))?;
    let (token, expires_at) = read_token(answer).await?;
    held.insert(key, Held { token: token.clone(), expires_at });
    Ok((token, expires_at))
}

/// A token answer, or its refusal's own line: "… isn't one of Plorigo's
/// GitHub accounts", "Lost access to …". Passed on whole, so the agent sees
/// why git stopped and can tell the user; a lost access is typed as [`Lost`].
async fn read_token(answer: reqwest::Response) -> Result<(String, u64)> {
    let status = answer.status();
    let body: serde_json::Value = answer.json().await.unwrap_or_default();
    if !status.is_success() {
        let text = |key: &str| body[key].as_str().map(str::to_string);
        if let (Some("github"), Some(repo), Some(reason), Some(message)) =
            (body["error"].as_str(), text("repo"), text("reason"), text("message"))
        {
            return Err(Lost { repo, reason, message }.into());
        }
        match body["message"].as_str() {
            Some(message) => bail!("{message}"),
            None => bail!("Wain Cloud refused a GitHub token ({status})"),
        }
    }
    let (Some(token), Some(expires_at)) = (body["token"].as_str(), body["expiresAt"].as_u64()) else {
        bail!("Wain Cloud answered a GitHub token in a shape this build can't read");
    };
    Ok((token.to_string(), expires_at))
}

/// [`github_token`] against a given home and cache. The lock is held across
/// the mint, so callers arriving together share one.
async fn token_in(home: &Path, held: &tokio::sync::Mutex<Option<Held>>, now: u64) -> Result<(String, u64)> {
    let mut held = held.lock().await;
    if let Some(h) = held.as_ref().filter(|h| h.expires_at > now + REFRESH_BEFORE) {
        return Ok((h.token.clone(), h.expires_at));
    }
    let text = tokio::fs::read_to_string(home.join(CLOUD_FILE))
        .await
        .map_err(|_| anyhow::anyhow!("this machine is not on Wain Cloud, so it has no GitHub token"))?;
    let cloud = read_cloud_file(&text)?;
    let Some(grant) = cloud.github.and_then(|g| g.grant) else {
        bail!("Wain Cloud started this machine with no repo, so it has no GitHub token");
    };
    let url = format!("{}/github/token", cloud.url.trim_end_matches('/'));
    let answer = crate::http()
        .post(&url)
        .bearer_auth(grant.trim())
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .with_context(|| format!("could not reach {url}"))?;
    let (token, expires_at) = read_token(answer).await?;
    *held = Some(Held { token: token.clone(), expires_at });
    Ok((token, expires_at))
}

/// Points git and `gh` at this machine's GitHub token, for this process and
/// every child: a git credential helper and a `gh` shim, both asking the
/// server through `wain github`, and the user's name on commits. Nothing
/// written holds the token. Runs before the runtime's threads, which must not
/// see the environment move, and does nothing off Wain Cloud.
#[cfg(unix)]
pub fn prepare() {
    let Some(home) = crate::store::home_override().or_else(|| std::env::home_dir().map(|h| h.join(".wain"))) else {
        return;
    };
    let Some(cloud) = std::fs::read_to_string(home.join(CLOUD_FILE)).ok().and_then(|t| read_cloud_file(&t).ok()) else {
        return;
    };
    // A task's machine whose create wrote no grant: git and `gh` keep their own ways.
    let per_repo = cloud.bot();
    if !per_repo && !cloud.github.as_ref().is_some_and(|g| g.grant.is_some()) {
        return;
    }
    let author = cloud.github.and_then(|g| g.author);
    // The CLI installs beside `wain-serve`; a bare name leans on a PATH a
    // systemd unit may not have.
    let wain = std::env::current_exe()
        .ok()
        .map(|exe| exe.with_file_name("wain"))
        .filter(|p| p.is_file())
        .unwrap_or_else(|| PathBuf::from("wain"));
    let bin = home.join(SHIM_DIR);
    if let Err(e) = write_shim(&bin, &wain, per_repo) {
        eprintln!("[cloud] could not write the gh shim: {e:#}");
    } else {
        // First, so `binpath::gh` and every agent's shell find the shim.
        let path = std::env::var_os("PATH").unwrap_or_default();
        if let Ok(joined) = std::env::join_paths(std::iter::once(bin).chain(std::env::split_paths(&path))) {
            std::env::set_var("PATH", joined);
        }
    }
    let existing = std::env::var("GIT_CONFIG_COUNT").ok();
    for (key, value) in git_env(existing.as_deref(), &wain, author.as_ref(), per_repo) {
        std::env::set_var(key, value);
    }
}

#[cfg(unix)]
fn write_shim(bin: &Path, wain: &Path, per_repo: bool) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::create_dir_all(bin)?;
    let staged = bin.join(".gh.tmp");
    std::fs::write(&staged, gh_shim(wain, per_repo))?;
    std::fs::set_permissions(&staged, std::fs::Permissions::from_mode(0o755))?;
    std::fs::rename(&staged, bin.join("gh"))?;
    Ok(())
}

#[cfg(unix)]
fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

/// The `gh` on PATH ahead of the real one: it asks the server for the token,
/// hands it to that one run as `GH_TOKEN`, and execs the next `gh` on PATH.
/// A `GH_TOKEN` the caller set wins. On a bot's machine (`per_repo`) the CLI
/// is handed `gh`'s arguments, which name the repo the token is for.
#[cfg(unix)]
fn gh_shim(wain: &Path, per_repo: bool) -> String {
    format!(
        r#"#!/bin/sh
# Wain Cloud's gh: the real gh with this machine's GitHub token for this run
# alone. Written by wain-serve; the token is never on disk.
here=$(cd "$(dirname "$0")" && pwd -P)
if [ -z "$GH_TOKEN" ]; then
  # No token, no gh: a login left on disk must never stand in for the grant.
  token=$({wain} github token{ask}) || exit 1
  export GH_TOKEN="$token"
fi
IFS=:
for dir in $PATH; do
  [ -n "$dir" ] && [ -x "$dir/gh" ] || continue
  [ "$(cd "$dir" 2>/dev/null && pwd -P)" = "$here" ] && continue
  unset IFS
  exec "$dir/gh" "$@"
done
echo "gh: not installed" >&2
exit 127
"#,
        wain = sh_quote(&wain.to_string_lossy()),
        ask = if per_repo { r#" --gh -- "$@""# } else { "" },
    )
}

/// Git config as environment (`GIT_CONFIG_COUNT`), after any the caller set:
/// a credential helper for github.com alone, with the list emptied first so a
/// helper from a config file can't answer ahead of it, and the commit author.
/// `per_repo` has git send the repo's path, which a bot's machine asks by.
#[cfg(unix)]
fn git_env(existing: Option<&str>, wain: &Path, author: Option<&Author>, per_repo: bool) -> Vec<(String, String)> {
    let start: usize = existing.and_then(|n| n.trim().parse().ok()).unwrap_or(0);
    let helper = format!("credential.{GITHUB}.helper");
    let mut entries = vec![
        (helper.clone(), String::new()),
        (helper, format!("!{} github credential", sh_quote(&wain.to_string_lossy()))),
    ];
    if per_repo {
        entries.push((format!("credential.{GITHUB}.useHttpPath"), "true".into()));
    }
    if let Some(author) = author {
        entries.push(("user.name".into(), author.name.clone()));
        entries.push(("user.email".into(), author.email.clone()));
    }
    let mut env = Vec::new();
    for (i, (key, value)) in entries.iter().enumerate() {
        env.push((format!("GIT_CONFIG_KEY_{}", start + i), key.clone()));
        env.push((format!("GIT_CONFIG_VALUE_{}", start + i), value.clone()));
    }
    env.push(("GIT_CONFIG_COUNT".into(), (start + entries.len()).to_string()));
    env
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_home() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("wain-cloud-github-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// A control plane answering each request with the next of `answers`,
    /// recording the request line and bearer of each.
    async fn fake_plane(answers: Vec<(u16, &'static str)>) -> (u16, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = seen.clone();
        tokio::spawn(async move {
            for (status, body) in answers {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut head = Vec::new();
                let mut buf = [0; 4096];
                while !head.windows(4).any(|w| w == b"\r\n\r\n") {
                    let n = socket.read(&mut buf).await.unwrap();
                    head.extend_from_slice(&buf[..n]);
                }
                let head = String::from_utf8_lossy(&head).to_ascii_lowercase();
                let line = head.lines().next().unwrap_or_default().to_string();
                let auth = head.lines().find_map(|l| l.strip_prefix("authorization: ")).unwrap_or_default().to_string();
                log.lock().unwrap().push(format!("{line} | {auth}"));
                let reply = format!(
                    "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(reply.as_bytes()).await.unwrap();
            }
        });
        (port, seen)
    }

    fn cloud_file(home: &Path, port: u16, github: bool) {
        let grant = if github {
            r#","github":{"grant":"wgg1.abc.def","author":{"name":"octo","email":"42+octo@users.noreply.github.com"}}"#
        } else {
            ""
        };
        std::fs::write(
            home.join(CLOUD_FILE),
            format!(r#"{{"url":"http://127.0.0.1:{port}/api/cloud","secret":"machine-secret"{grant}}}"#),
        )
        .unwrap();
    }

    #[tokio::test]
    async fn a_token_is_held_until_ten_minutes_before_it_dies() {
        let home = temp_home();
        let (port, seen) = fake_plane(vec![
            (200, r#"{"token":"ghs_one","expiresAt":10000,"repo":"acme/app"}"#),
            (200, r#"{"token":"ghs_two","expiresAt":20000,"repo":"acme/app"}"#),
        ])
        .await;
        cloud_file(&home, port, true);
        let held = tokio::sync::Mutex::const_new(None);
        assert_eq!(token_in(&home, &held, 1000).await.unwrap(), ("ghs_one".into(), 10000));
        // Held: 9399 is still more than ten minutes before 10000.
        assert_eq!(token_in(&home, &held, 9399).await.unwrap().0, "ghs_one");
        assert_eq!(seen.lock().unwrap().len(), 1);
        // A wall clock past the margin, as after a long pause, mints again.
        assert_eq!(token_in(&home, &held, 9400).await.unwrap(), ("ghs_two".into(), 20000));
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        for request in seen.iter() {
            assert_eq!(request, "post /api/cloud/github/token http/1.1 | bearer wgg1.abc.def");
        }
        // Nothing beside cloud.json: the token stayed in memory.
        let files: Vec<_> = std::fs::read_dir(&home).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(files, [CLOUD_FILE]);
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[tokio::test]
    async fn a_lost_access_passes_its_line_on() {
        let home = temp_home();
        let (port, _) = fake_plane(vec![
            (
                409,
                r#"{"error":"github","reason":"no_push","repo":"acme/app","message":"Lost access to acme/app: you can't push to it any more."}"#,
            ),
            (502, r#"{}"#),
        ])
        .await;
        cloud_file(&home, port, true);
        let held = tokio::sync::Mutex::const_new(None);
        let err = token_in(&home, &held, 0).await.unwrap_err();
        assert_eq!(err.to_string(), "Lost access to acme/app: you can't push to it any more.");
        let lost = err.downcast_ref::<Lost>().expect("a lost access, typed");
        assert_eq!((lost.repo.as_str(), lost.reason.as_str()), ("acme/app", "no_push"));
        let err = token_in(&home, &held, 0).await.unwrap_err();
        assert!(err.to_string().contains("502"), "{err}");
        assert!(err.downcast_ref::<Lost>().is_none(), "an outage is no lost access");
        assert!(held.lock().await.is_none());
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn a_lost_access_shows_once_until_a_token_comes_back() {
        let shown = std::sync::Mutex::new(None);
        let lost = |reason: &str| Lost { repo: "acme/app".into(), reason: reason.into(), message: format!("Lost access: {reason}") };
        let (no_push, unlinked) = (lost("no_push"), lost("unlinked"));
        assert_eq!(news(&shown, Some(&no_push)), Some(&no_push));
        assert_eq!(news(&shown, Some(&no_push)), None, "every git call meets it again");
        assert_eq!(news(&shown, Some(&unlinked)), Some(&unlinked), "a new reason is a new line");
        assert_eq!(news(&shown, None), None);
        assert_eq!(news(&shown, Some(&unlinked)), Some(&unlinked), "lost again after a token");
    }

    #[tokio::test]
    async fn no_grant_no_token_and_no_call() {
        let home = temp_home();
        let held = tokio::sync::Mutex::const_new(None);
        let err = token_in(&home, &held, 0).await.unwrap_err().to_string();
        assert!(err.contains("not on Wain Cloud"), "{err}");
        // A port nothing listens on: reaching for it would fail differently.
        cloud_file(&home, 9, false);
        let err = token_in(&home, &held, 0).await.unwrap_err().to_string();
        assert!(err.contains("with no repo"), "{err}");
        std::fs::remove_dir_all(&home).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn git_config_rides_after_what_the_caller_set() {
        let author = Author { name: "octo".into(), email: "42+octo@users.noreply.github.com".into() };
        let env = git_env(Some("2"), Path::new("/home/u/.local/bin/wain"), Some(&author), false);
        let get = |k: &str| env.iter().find(|(key, _)| key == k).map(|(_, v)| v.as_str());
        assert_eq!(get("GIT_CONFIG_COUNT"), Some("6"));
        assert_eq!(get("GIT_CONFIG_KEY_2"), Some("credential.https://github.com.helper"));
        assert_eq!(get("GIT_CONFIG_VALUE_2"), Some(""));
        assert_eq!(get("GIT_CONFIG_VALUE_3"), Some("!'/home/u/.local/bin/wain' github credential"));
        assert_eq!(get("GIT_CONFIG_KEY_5"), Some("user.email"));
        assert_eq!(git_env(None, Path::new("wain"), None, false).last().unwrap().1, "2");
        let bot = git_env(None, Path::new("wain"), None, true);
        assert!(bot.contains(&("GIT_CONFIG_KEY_2".into(), "credential.https://github.com.useHttpPath".into())));
        assert!(bot.contains(&("GIT_CONFIG_VALUE_2".into(), "true".into())));
    }

    /// A `wain` standing in for the CLI: prints a token, or answers git's
    /// helper protocol as the real one does. Its name carries a quote, which
    /// the shim and the helper must survive.
    #[cfg(unix)]
    fn fake_wain(dir: &Path) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join("it's wain");
        std::fs::write(
            &path,
            "#!/bin/sh\ncat >/dev/null\ncase \"$2\" in\n  token) echo ghs_live ;;\n  credential) [ \"$3\" = get ] && printf 'username=x-access-token\\npassword=ghs_live\\n' ;;\nesac\n",
        )
        .unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[cfg(unix)]
    #[test]
    fn the_gh_shim_hands_the_real_gh_its_token_for_one_run_or_stops() {
        use std::os::unix::fs::PermissionsExt;
        let root = temp_home();
        let wain = fake_wain(&root);
        let bin = root.join(SHIM_DIR);
        write_shim(&bin, &wain, false).unwrap();
        let real = root.join("real");
        std::fs::create_dir_all(&real).unwrap();
        std::fs::write(real.join("gh"), "#!/bin/sh\necho \"token=$GH_TOKEN args=$*\"\n").unwrap();
        std::fs::set_permissions(real.join("gh"), std::fs::Permissions::from_mode(0o755)).unwrap();
        let path = format!("{}:{}:/usr/bin:/bin", bin.display(), real.display());
        let run = |token: Option<&str>| {
            let mut cmd = std::process::Command::new(bin.join("gh"));
            cmd.args(["pr", "view", "1"]).env("PATH", &path).env_remove("GH_TOKEN");
            if let Some(token) = token {
                cmd.env("GH_TOKEN", token);
            }
            let out = cmd.output().unwrap();
            assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
            String::from_utf8(out.stdout).unwrap()
        };
        assert_eq!(run(None), "token=ghs_live args=pr view 1\n");
        assert_eq!(run(Some("mine")), "token=mine args=pr view 1\n");
        // No token is ever written beside the shim.
        let files: Vec<_> = std::fs::read_dir(&bin).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(files, ["gh"]);
        assert!(!std::fs::read_to_string(bin.join("gh")).unwrap().contains("ghs_"));

        // A refused mint stops gh with the refusal, never running it on
        // whatever login sits in its own config.
        let refused = root.join("refused");
        let line = "wain: Lost access to acme/app: the Wain GitHub App was removed from acme.";
        std::fs::write(&refused, format!("#!/bin/sh\necho \"{line}\" >&2\nexit 1\n")).unwrap();
        std::fs::set_permissions(&refused, std::fs::Permissions::from_mode(0o755)).unwrap();
        let shut = root.join("shut");
        write_shim(&shut, &refused, false).unwrap();
        let out = std::process::Command::new(shut.join("gh"))
            .args(["pr", "view", "1"])
            .env("PATH", format!("{}:{}:/usr/bin:/bin", shut.display(), real.display()))
            .env_remove("GH_TOKEN")
            .output()
            .unwrap();
        assert!(!out.status.success());
        assert!(out.stdout.is_empty(), "gh ran: {}", String::from_utf8_lossy(&out.stdout));
        assert_eq!(String::from_utf8_lossy(&out.stderr), format!("{line}\n"));
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// Real git, reading the helper out of the environment alone, over a
    /// global config whose own helper must not answer first.
    #[cfg(unix)]
    #[test]
    fn git_asks_the_helper_for_github_and_nothing_else() {
        use std::io::Write;
        let root = temp_home();
        let wain = fake_wain(&root);
        let global = root.join("gitconfig");
        std::fs::write(&global, "[credential]\n\thelper = \"!f() { echo username=me; echo password=from_the_file; }; f\"\n").unwrap();
        let fill = |url: &str| {
            let mut cmd = std::process::Command::new("git");
            cmd.args(["credential", "fill"])
                .env("GIT_CONFIG_GLOBAL", &global)
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_TERMINAL_PROMPT", "0")
                .env_remove("GIT_CONFIG_COUNT");
            for (key, value) in git_env(None, &wain, None, false) {
                cmd.env(key, value);
            }
            let mut child = cmd
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn()
                .unwrap();
            writeln!(child.stdin.take().unwrap(), "url={url}\n").unwrap();
            let out = child.wait_with_output().unwrap();
            format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr))
        };
        let github = fill("https://github.com/acme/app.git");
        assert!(github.contains("username=x-access-token\npassword=ghs_live\n"), "{github}");
        let other = fill("https://gitlab.com/acme/app.git");
        assert!(other.contains("password=from_the_file"), "{other}");
        std::fs::remove_dir_all(&root).unwrap();
    }
}
