use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::LazyLock,
};

use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use tokio::{fs, io::AsyncReadExt, process::Command, sync::Mutex};
use ts_rs::TS;

use crate::{
    binpath,
    events::now_rfc3339,
    git,
    github::{self, PrUnavailable},
    sink::Sink,
    store::{config_dir, read_json, write_atomic},
    Fail,
};

/// A directory the user attached, and the root a session runs in. Distinct from
/// [`crate::store::SessionIndexItem::project_path`], which records where a
/// session *did* run — a project can be detached without rewriting history.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct Project {
    /// Canonicalized at attach time, so this is the only spelling of the path
    /// that ever reaches the index or the sidebar's grouping key.
    pub path: String,
    /// Folder name as of attaching. Cached so a project whose directory was
    /// since renamed or removed still has a label.
    pub name: String,
    /// The reader's label for this project's group (#453), or `None` to read as
    /// [`Project::name`]. Display only: renaming never touches the path or repo,
    /// and a blank rename clears back to the folder name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub display_name: Option<String>,
    /// Whether the project's group is collapsed in the session lists (#453).
    /// `None` from files written before grouping existed, which read expanded;
    /// collapsing back writes `None` again rather than a stored false.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub collapsed: Option<bool>,
    /// When the label above was last written (#453 review), so an explicit
    /// clear on one machine wins over a stale label on a sibling that
    /// reconnects later. Absent from files written before it existed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub label_at: Option<String>,
    /// When `collapsed` was last written, for the same reason: an expansion
    /// is a write too, and must outrank an older collapse elsewhere.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub collapsed_at: Option<String>,
    /// Which space the project belongs to, or `None` for one nobody filed.
    /// The tag is the whole record of a space — there is no spaces file — so a
    /// space exists exactly while some project names it, and the last project
    /// leaving takes it with them.
    #[serde(default)]
    pub space: Option<String>,
    /// The repository this checkout is of, so one repo on several machines reads
    /// as one project. Read from git on every list and never saved, since a
    /// remote can change under us. Absent from a server older than this field
    /// and from a repo with no shared remote, both of which group on `path`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub remote: Option<String>,
    /// Which project launch reopens, and nothing else. It was the sort key too,
    /// which moved every picker's rows on each pick; order is now the file's
    /// own, set by the reader in Settings.
    pub last_selected: String,
}

static PROJECTS_LOCK: Mutex<()> = Mutex::const_new(());
const REMOTE_WAIT: std::time::Duration = std::time::Duration::from_secs(3);

/// Resolves symlinks and drops any trailing slash, so `/x/proj` and `/x/proj/`
/// can't become two projects and split the sidebar's grouping. A leading `~/`
/// is the reader's home: typing a path on a server, they rarely know its
/// absolute spelling.
async fn canonical(path: &str) -> Result<String> {
    let expanded = expand(path)?;
    let resolved = crate::platform::canonicalize(&expanded)
        .await
        .with_context(|| format!("no such directory: {path}"))?;
    if !resolved.is_dir() {
        bail!("not a directory: {path}");
    }

    Ok(resolved.to_string_lossy().into_owned())
}

/// The path [`canonical`] would attach once a folder exists at `path`, for a
/// caller about to make it: the nearest existing folder resolved, the rest
/// joined back on. Refuses a relative path, and `..` in the part not yet there.
pub(crate) async fn resolve(path: &str) -> Result<String> {
    let expanded = expand(path)?;
    if !expanded.is_absolute() {
        bail!("not an absolute path: {path}");
    }
    let mut missing = Vec::new();
    let mut at = expanded.as_path();
    loop {
        match crate::platform::canonicalize(at).await {
            Ok(mut real) => {
                real.extend(missing.iter().rev());
                return Ok(real.to_string_lossy().into_owned());
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => match (at.file_name(), at.parent()) {
                (Some(name), Some(parent)) => {
                    missing.push(name.to_os_string());
                    at = parent;
                }
                _ => bail!("cannot resolve {path}"),
            },
            Err(e) => return Err(e).with_context(|| format!("cannot resolve {path}")),
        }
    }
}

fn expand(path: &str) -> Result<PathBuf> {
    Ok(match path.strip_prefix("~/") {
        Some(rest) => home()?.join(rest),
        None if path == "~" => home()?,
        None => PathBuf::from(path),
    })
}

fn home() -> Result<PathBuf> {
    std::env::home_dir().context("could not resolve home directory")
}

/// Reads `projects.json` in the reader's own order. A missing or empty file
/// means no projects yet, not an error — same convention as the session index.
///
/// Unsorted on purpose: files written before order was manual were saved
/// most-recent-first, so that is simply where an existing list starts.
pub async fn read_projects() -> Result<Vec<Project>, Fail> {
    Ok(read_json(&projects_path().await?).await?)
}

/// Every attached project, each with its remote read off git.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn list_projects() -> Result<Vec<Project>, Fail> {
    refresh_remotes().await;
    Ok(with_remotes(read_projects().await?))
}

/// Each project's remote as last read. Shared rather than local to a command, so
/// a checkout another request attached while this one read still answers its own.
static REMOTES: LazyLock<std::sync::Mutex<HashMap<String, Option<String>>>> = LazyLock::new(Default::default);

/// One checkout's remote. A stalled disk answers none rather than holding
/// everything back, and the checkout groups on its path until it recovers.
async fn refresh_remote(path: &str) {
    let found = tokio::time::timeout(REMOTE_WAIT, git::shared_remote(path)).await.ok().flatten();
    REMOTES.lock().unwrap_or_else(|e| e.into_inner()).insert(path.to_string(), found);
}

/// Every attached project's remote, one `git` at once per project. Every command
/// answering a list calls this first and takes the lock after: an answer is the
/// whole list and the client keeps the last to arrive, so git run after the write
/// let an older answer land last and put a removed project back.
async fn refresh_remotes() {
    let projects = read_projects().await.unwrap_or_default();
    futures_util::future::join_all(projects.iter().map(|p| refresh_remote(&p.path))).await;
}

fn with_remotes(projects: Vec<Project>) -> Vec<Project> {
    let remotes = REMOTES.lock().unwrap_or_else(|e| e.into_inner());
    projects
        .into_iter()
        .map(|project| {
            // Replies carry canonical UTC stamps or none (#453 review): a
            // malformed or offset-formatted stamp saved by an older build
            // must not outrank a valid one in a client's raw ranking.
            let label_at = project.label_at.as_deref().and_then(canonical_stamp);
            let collapsed_at = project.collapsed_at.as_deref().and_then(canonical_stamp);
            Project {
                remote: remotes.get(&project.path).cloned().flatten(),
                label_at,
                collapsed_at,
                ..project
            }
        })
        .collect()
}

async fn projects_path() -> Result<std::path::PathBuf> {
    Ok(config_dir().await?.join("projects.json"))
}

/// Caller must hold `PROJECTS_LOCK`: this rewrites the whole file, so a
/// concurrent writer would drop the other's entry.
async fn write_projects(projects: &[Project]) -> Result<()> {
    write_atomic(&projects_path().await?, serde_json::to_string(projects)?).await
}

/// Attaches a directory at the end of the list and selects it. Re-attaching a known project is a
/// no-op apart from the selection, so the picker's "Attach" can double as
/// "switch to one I already have" without growing duplicates.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn add_project(path: &str) -> Result<Vec<Project>, Fail> {
    let path = canonical(path).await?;
    refresh_remotes().await;
    refresh_remote(&path).await;

    let _guard = PROJECTS_LOCK.lock().await;
    let _across = crate::store::lock_across_processes("projects.json").await;
    let mut projects = read_projects().await?;
    let now = now_rfc3339();

    match projects.iter_mut().find(|p| p.path == path) {
        Some(existing) => existing.last_selected = now,
        None => projects.push(Project {
            name: basename(&path),
            display_name: None,
            collapsed: None,
            label_at: None,
            collapsed_at: None,
            path,
            space: None,
            remote: None,
            last_selected: now,
        }),
    }

    write_projects(&projects).await?;

    Ok(with_remotes(projects))
}

/// Detaches a project. Sessions that ran in it are untouched — they keep their
/// own recorded paths and stay in the sidebar.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn remove_project(path: &str) -> Result<Vec<Project>, Fail> {
    refresh_remotes().await;
    let _guard = PROJECTS_LOCK.lock().await;
    let _across = crate::store::lock_across_processes("projects.json").await;
    let mut projects = read_projects().await?;

    projects.retain(|p| p.path != path);
    write_projects(&projects).await?;

    Ok(with_remotes(projects))
}

/// Stamps a project as the most recently selected, which is what launch
/// reopens. Order is untouched. Unknown paths are ignored rather than inserted —
/// attaching is [`add_project`]'s job.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn set_last_selected_project(path: &str) -> Result<(), Fail> {
    let _guard = PROJECTS_LOCK.lock().await;
    let _across = crate::store::lock_across_processes("projects.json").await;
    let mut projects = read_projects().await?;

    let Some(project) = projects.iter_mut().find(|p| p.path == path) else {
        return Ok(());
    };

    project.last_selected = now_rfc3339();

    Ok(write_projects(&projects).await?)
}

/// Files a project under a space, or clears it with `None`. A blank name is
/// the same as clearing: an empty string would draw a nameless entry in the
/// switcher that nothing could ever be moved out of.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn set_project_space(path: &str, space: Option<String>) -> Result<Vec<Project>, Fail> {
    refresh_remotes().await;
    let _guard = PROJECTS_LOCK.lock().await;
    let _across = crate::store::lock_across_processes("projects.json").await;
    let mut projects = read_projects().await?;

    // By index, not `iter_mut().find()`: the borrow checker will not let the
    // not-found arm hand the list back while a mutable borrow of it is alive.
    let Some(i) = projects.iter().position(|p| p.path == path) else {
        return Ok(with_remotes(projects));
    };

    projects[i].space = normalize_space(space);
    write_projects(&projects).await?;

    Ok(with_remotes(projects))
}

/// Sets a project's group label (#453), or clears it back to the folder name
/// with a blank one. One checkout at a time: a group spanning machines is
/// renamed by the caller on every checkout it can reach, as a space is filed.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn rename_project(path: &str, name: Option<String>, at: Option<String>) -> Result<Vec<Project>, Fail> {
    refresh_remotes().await;
    let _guard = PROJECTS_LOCK.lock().await;
    let _across = crate::store::lock_across_processes("projects.json").await;
    let mut projects = read_projects().await?;
    let fallback = now_rfc3339();

    if rename_display(&mut projects, path, name, at.as_deref().unwrap_or(&fallback)) {
        write_projects(&projects).await?;
    }

    Ok(with_remotes(projects))
}

/// Collapses or expands a project's group (#453), on this checkout alone.
/// Collapsing hides rows only; sessions keep running.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn set_project_collapsed(path: &str, collapsed: bool, at: Option<String>) -> Result<Vec<Project>, Fail> {
    refresh_remotes().await;
    let _guard = PROJECTS_LOCK.lock().await;
    let _across = crate::store::lock_across_processes("projects.json").await;
    let mut projects = read_projects().await?;
    let fallback = now_rfc3339();

    if set_collapsed(&mut projects, path, collapsed, at.as_deref().unwrap_or(&fallback)) {
        write_projects(&projects).await?;
    }

    Ok(with_remotes(projects))
}

/// The edits [`rename_project`] and [`set_project_collapsed`] make, split from
/// the file so they can be tested. Each answers whether anything changed.
/// The stamp a group write carries (#453 review), normalized to UTC: the
/// caller's revision — one per user action, fanned out to every checkout —
/// unchanged. A host never promotes a write past its own stamp: a delayed
/// older action arriving after a newer one is rejected outright, so it
/// cannot win by being restamped. Ties (two clients advancing past the
/// same observed revision to the same millisecond) break on the payload,
/// deterministically on every host. An invalid incoming stamp is rejected
/// outright; a malformed stored stamp (written before validation existed)
/// loses to any valid one rather than blocking it forever.
fn canonical_stamp(at: &str) -> Option<String> {
    chrono::DateTime::parse_from_rfc3339(at)
        .ok()
        .map(|parsed| parsed.with_timezone(&chrono::Utc).to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}

/// Whether a write stamped `stamp` may land over `existing`: any valid
/// stamp beats none or a malformed stored one, a newer stamp always wins,
/// and an equal stamp goes to the greater payload (`incoming_wins`).
fn stamp_accepts(existing: &Option<String>, stamp: &str, incoming_wins_tie: bool) -> bool {
    let Some(have) = existing.as_deref().and_then(canonical_stamp) else { return true };
    stamp > have.as_str() || (stamp == have.as_str() && incoming_wins_tie)
}

fn rename_display(projects: &mut [Project], path: &str, name: Option<String>, at: &str) -> bool {
    let name = normalize_space(name);
    let Some(stamp) = canonical_stamp(at) else { return false };
    match projects.iter_mut().find(|p| p.path == path) {
        Some(project) => {
            if !stamp_accepts(&project.label_at, &stamp, name > project.display_name) {
                return false;
            }
            if project.display_name == name && project.label_at.as_deref() == Some(stamp.as_str()) {
                return false;
            }
            project.display_name = name;
            project.label_at = Some(stamp);
            true
        }
        _ => false,
    }
}

fn set_collapsed(projects: &mut [Project], path: &str, collapsed: bool, at: &str) -> bool {
    let collapsed = collapsed.then_some(true);
    let Some(stamp) = canonical_stamp(at) else { return false };
    match projects.iter_mut().find(|p| p.path == path) {
        Some(project) => {
            if !stamp_accepts(&project.collapsed_at, &stamp, collapsed > project.collapsed) {
                return false;
            }
            if project.collapsed == collapsed && project.collapsed_at.as_deref() == Some(stamp.as_str()) {
                return false;
            }
            project.collapsed = collapsed;
            project.collapsed_at = Some(stamp);
            true
        }
        _ => false,
    }
}

/// Steps a project `delta` places in the order every picker draws. Past either
/// end is a no-op rather than a wrap, matching the spaces list beside it.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn move_project(path: &str, delta: isize) -> Result<Vec<Project>, Fail> {
    refresh_remotes().await;
    let _guard = PROJECTS_LOCK.lock().await;
    let _across = crate::store::lock_across_processes("projects.json").await;
    let mut projects = read_projects().await?;

    if move_by(&mut projects, path, delta) {
        write_projects(&projects).await?;
    }

    Ok(with_remotes(projects))
}

/// The edit [`move_project`] makes, split from the file so it can be tested.
/// Answers whether anything moved.
fn move_by(projects: &mut Vec<Project>, path: &str, delta: isize) -> bool {
    let Some(from) = projects.iter().position(|p| p.path == path) else {
        return false;
    };
    let to = from as isize + delta;
    if delta == 0 || to < 0 || to >= projects.len() as isize {
        return false;
    }
    let project = projects.remove(from);
    projects.insert(to as usize, project);
    true
}

/// A blank name is the same as no space: an empty string would draw a nameless
/// entry in the switcher that nothing could ever be moved out of.
fn normalize_space(space: Option<String>) -> Option<String> {
    space.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// The edit [`retag_space`] makes, split from the file so it can be tested
/// without a `~/.wain` to write into. Answers whether anything moved.
fn retag(projects: &mut [Project], from: &str, to: Option<String>) -> bool {
    let to = normalize_space(to);
    let mut moved = false;

    for project in projects.iter_mut() {
        if project.space.as_deref() != Some(from) {
            continue;
        }
        project.space = to.clone();
        moved = true;
    }

    moved
}

/// Moves every project filed under one space to another, or out of any space
/// with `None` — a rename and a removal being the same operation.
///
/// One call rather than one per project, and that is the whole point: the
/// caller's own record of which spaces exist is updated beside this, so a run
/// of writes half of which failed would leave tags and that record describing
/// different worlds. Here it is one read, one edit and one write under the
/// lock, so it either all lands or none of it does.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn retag_space(from: &str, to: Option<String>) -> Result<Vec<Project>, Fail> {
    refresh_remotes().await;
    let _guard = PROJECTS_LOCK.lock().await;
    let _across = crate::store::lock_across_processes("projects.json").await;
    let mut projects = read_projects().await?;

    // A space nobody had filled yet carries no tag, so changing nothing is the
    // ordinary path for renaming one — and a rewrite that moves no value is one
    // every other reader of this file has to survive for no reason.
    if retag(&mut projects, from, to) {
        write_projects(&projects).await?;
    }

    Ok(with_remotes(projects))
}

// ── attaching from GitHub ─────────────────────────────────────────────────────

/// Where a picked repo is cloned, under the reader's real home — never
/// `WAIN_HOME`, which moves Wain's data, where a clone is the reader's work.
const CLONE_DIR: &str = "wain";
/// Under `CLONE_DIR`, where a clone runs until it is finished. Never a clone's
/// own root, so `local_copies` passes over it.
const STAGING_DIR: &str = ".cloning";

/// A repository the signed-in `gh` user can reach.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export, export_to = "events.ts")]
#[serde(rename_all = "camelCase")]
pub struct GithubRepo {
    /// `owner/name`.
    pub slug: String,
    #[serde(default)]
    pub description: Option<String>,
    /// Where it already lives on this machine: an attached project, or a
    /// directory in `~/wain` whose GitHub remote names it. Picking one of these
    /// attaches it rather than cloning again.
    #[serde(default)]
    pub path: Option<String>,
}

/// One line of git's progress while a repo clones.
#[derive(Debug, Clone, Serialize, TS)]
#[ts(export, export_to = "events.ts")]
pub struct CloneProgress {
    pub slug: String,
    pub line: String,
}

/// Every repository the signed-in `gh` user can reach — own, collaborator,
/// organisation member — newest push first, with the ones already on this
/// machine moved to the front.
///
/// Fails the way the PR panel's read does, so a missing or logged-out `gh`
/// arrives typed and the dialog draws the same setup reading.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn github_repos() -> Result<Vec<GithubRepo>, PrUnavailable> {
    let home = home().map_err(|e| PrUnavailable::Other(e.to_string()))?;
    let out = github::gh(
        &home.to_string_lossy(),
        &[
            "api",
            "--paginate",
            "user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member",
            "--jq",
            ".[] | {slug: .full_name, description}",
        ],
    )
    .await
    .map_err(github::unavailable)?;

    let mut repos = out
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(serde_json::from_str::<GithubRepo>)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| PrUnavailable::Other(format!("could not read gh's answer: {e}")))?;

    let here = local_copies(&home).await;
    for repo in &mut repos {
        repo.path = here.get(&repo.slug.to_lowercase()).cloned();
    }
    // Stable, so each half keeps gh's newest-first order.
    repos.sort_by_key(|repo| repo.path.is_none());

    Ok(repos)
}

/// Lowercased `owner/name` → where that repo already lives here. Attached
/// projects are read first and win, being the copy the reader chose.
async fn local_copies(home: &Path) -> HashMap<String, String> {
    let mut dirs: Vec<String> = read_projects()
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|p| p.path)
        .collect();
    let attached = dirs.len();
    if let Ok(mut entries) = fs::read_dir(home.join(CLONE_DIR)).await {
        while let Ok(Some(entry)) = entries.next_entry().await {
            dirs.push(entry.path().to_string_lossy().into_owned());
        }
    }

    let slugs = futures_util::future::join_all(dirs.iter().enumerate().map(|(i, dir)| async move {
        if i < attached { git::github_slug(dir).await } else { clone_of(dir).await }
    }))
    .await;
    let mut found = HashMap::new();
    for (dir, slug) in dirs.into_iter().zip(slugs) {
        if let Some(slug) = slug {
            found.entry(slug.to_lowercase()).or_insert(dir);
        }
    }
    found
}

/// Clones `slug` into `~/wain/<name>` and attaches it, emitting git's progress
/// as `clone_progress` while it runs.
///
/// A folder already there is attached where it is a clone of `slug` — the
/// reader cloned it before, or picked it twice — and refused otherwise, since
/// cloning beside it is impossible and over it would destroy something.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn clone_github_repo(slug: String, sink: Sink) -> Result<Vec<Project>, Fail> {
    let name = repo_name(&slug).ok_or_else(|| anyhow!("not a GitHub repository: {slug}"))?;
    let parent = home()?.join(CLONE_DIR);
    let dir = parent.join(name);
    let path = dir.to_string_lossy().into_owned();
    let shown = format!("~/{CLONE_DIR}/{name}");

    if fs::try_exists(&dir).await.unwrap_or(false) {
        return match clone_of(&path).await {
            Some(found) if found.eq_ignore_ascii_case(&slug) => add_project(&path).await,
            Some(found) => {
                Err(anyhow!("{shown} already holds {found}. Move it aside, or attach it by path.").into())
            }
            None => Err(anyhow!(
                "{shown} already exists and is not a clone of {slug}. Move it aside, or attach it by path."
            )
            .into()),
        };
    }

    // Cloned beside the destination and renamed in, so `~/wain/<name>` only
    // ever holds a finished clone: a half-downloaded or failed one is never
    // listed as Cloned or attached by a second pick. A leftover from a clone
    // that was killed is cleared first, or every retry fails on it; one clone
    // per name at a time is what makes that clearing safe.
    let Some(_running) = Running::claim(name) else {
        return Err(anyhow!("{shown} is already being cloned.").into());
    };
    let staging = parent.join(STAGING_DIR).join(name);
    let _ = fs::remove_dir_all(&staging).await;
    fs::create_dir_all(staging.parent().unwrap_or(&parent)).await.map_err(anyhow::Error::from)?;
    clone(&slug, &staging, &sink).await.map_err(|e| anyhow!(e))?;
    fs::rename(&staging, &dir).await.map_err(|e| anyhow!("could not move the clone into {shown}: {e}"))?;
    add_project(&path).await
}

/// A clone into `~/wain/<name>` in flight, released on drop so a failed or
/// cancelled clone frees the name too.
struct Running(String);

static RUNNING: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

impl Running {
    fn claim(name: &str) -> Option<Running> {
        let mut running = RUNNING.lock().unwrap_or_else(|e| e.into_inner());
        if running.iter().any(|n| n == name) {
            return None;
        }
        running.push(name.to_string());
        Some(Running(name.to_string()))
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        RUNNING.lock().unwrap_or_else(|e| e.into_inner()).retain(|n| n != &self.0);
    }
}

/// The GitHub repo `dir` is a clone of, read only where `dir` is a repository's
/// own root. A plain folder inside some other checkout answers that checkout's
/// remote, and attaching it would put sessions in a subfolder.
async fn clone_of(dir: &str) -> Option<String> {
    if !fs::try_exists(Path::new(dir).join(".git")).await.unwrap_or(false) {
        return None;
    }
    git::github_slug(dir).await
}

/// The name half of `owner/name`, or `None` unless both halves are spelled the
/// way GitHub allows: the name becomes a directory and the slug an argument to
/// `gh`, so a `..` or a leading `-` must never reach either.
fn repo_name(slug: &str) -> Option<&str> {
    let (owner, name) = slug.split_once('/')?;
    let fits = |s: &str| {
        !s.is_empty()
            && !s.starts_with('-')
            && s != "."
            && s != ".."
            && s.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
    };
    (fits(owner) && fits(name)).then_some(name)
}

/// `gh repo clone`, on gh's own protocol and login. `Err` is the tail of what
/// gh and git said, the sentence the reader would have seen in a terminal.
async fn clone(slug: &str, dir: &Path, sink: &Sink) -> Result<(), String> {
    let bin = binpath::gh().await.ok_or(github::NO_CLI)?;
    let mut child = Command::new(bin)
        .args(["repo", "clone", slug])
        .arg(dir)
        // git writes progress to a terminal alone unless asked.
        .args(["--", "--progress"])
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        // A credential prompt nobody can answer is a clone that never returns.
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("could not run gh: {e}"))?;

    let mut stderr = child.stderr.take().ok_or("gh gave no stderr")?;
    let mut buf = [0u8; 4096];
    let mut pending = String::new();
    // Lines ended by `\n` are messages; `\r` ends a progress redraw, which is
    // shown live and never kept for the error.
    let mut said: Vec<String> = Vec::new();
    loop {
        let n = stderr.read(&mut buf).await.map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        pending.push_str(&String::from_utf8_lossy(&buf[..n]));
        while let Some(end) = pending.find(['\r', '\n']) {
            let message = pending.as_bytes()[end] == b'\n';
            let line = pending[..end].trim().to_string();
            pending.drain(..=end);
            if line.is_empty() {
                continue;
            }
            let _ = sink.emit("clone_progress", CloneProgress { slug: slug.to_string(), line: line.clone() });
            if message && !line.starts_with("Cloning into") {
                said.push(line);
            }
        }
    }

    let status = child.wait().await.map_err(|e| e.to_string())?;
    if status.success() {
        return Ok(());
    }
    let tail = said[said.len().saturating_sub(4)..].join("\n");
    Err(if tail.is_empty() { "gh repo clone failed".to_string() } else { tail })
}

/// Trailing path segment. Mirrors the frontend's `basename` so a project's
/// cached label matches what the UI would derive from the path.
fn basename(path: &str) -> String {
    std::path::Path::new(path)
        .file_name()
        .map_or(path.to_string(), |name| name.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn resolve_names_a_folder_not_made_yet_as_canonical_would() {
        let root = std::env::temp_dir().join(format!("wain-resolve-{}", uuid::Uuid::now_v7().simple()));
        std::fs::create_dir_all(root.join("real")).unwrap();
        let real = canonical(root.join("real").to_str().unwrap()).await.unwrap();
        let at = |p: &str| format!("{}/{p}", root.display());

        assert_eq!(resolve(&at("real/")).await.unwrap(), real);
        assert_eq!(resolve(&at("real/new/deeper/")).await.unwrap(), format!("{real}/new/deeper"));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join("real"), root.join("link")).unwrap();
            assert_eq!(resolve(&at("link/new")).await.unwrap(), format!("{real}/new"));
        }
        assert_eq!(resolve("~/wain-no-such-folder").await.unwrap(), canonical("~").await.unwrap() + "/wain-no-such-folder");
        assert!(resolve("relative/proj").await.is_err());
        assert!(resolve(&at("real/new/../escape")).await.is_err());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_list_takes_each_projects_remote_and_none_for_a_path_not_read() {
        REMOTES.lock().unwrap().insert("/remotes-a".to_string(), Some("github.com/x/y".to_string()));
        let list = with_remotes(vec![filed("/remotes-a", None), filed("/remotes-b", None)]);
        assert_eq!(list[0].remote.as_deref(), Some("github.com/x/y"));
        assert_eq!(list[1].remote, None);
    }

    #[test]
    fn a_list_canonicalizes_saved_stamps_and_drops_malformed_ones() {
        let mut offset = filed("/remotes-a", None);
        offset.label_at = Some("2026-12-01T05:00:00+05:00".into());
        offset.collapsed_at = Some("garbage".into());
        let list = with_remotes(vec![offset]);
        assert_eq!(list[0].label_at.as_deref(), Some("2026-12-01T00:00:00.000Z"));
        assert_eq!(list[0].collapsed_at, None);
    }

    #[test]
    fn a_project_written_before_spaces_existed_still_reads() {
        // The file is rewritten whole, so one entry failing to parse is the
        // whole index of projects gone.
        let project: Project = serde_json::from_str(
            r#"{"path":"/a","name":"a","lastSelected":"2026-08-01T00:00:00Z"}"#,
        )
        .unwrap();

        assert_eq!(project.space, None);
    }

    #[test]
    fn a_project_written_before_groups_existed_reads_expanded_and_unnamed() {
        let project: Project = serde_json::from_str(
            r#"{"path":"/a","name":"a","lastSelected":"2026-08-01T00:00:00Z"}"#,
        )
        .unwrap();

        assert_eq!(project.display_name, None);
        assert_eq!(project.collapsed, None);
    }

    #[test]
    fn renaming_a_group_trims_and_a_blank_clears_back_to_the_folder() {
        let mut projects = vec![filed("/a", None), filed("/b", None)];

        assert!(rename_display(&mut projects, "/a", Some(" Wain app ".into()), "2026-12-01T00:00:00Z"));
        assert_eq!(projects[0].display_name.as_deref(), Some("Wain app"));
        assert_eq!(projects[0].label_at.as_deref(), Some("2026-12-01T00:00:00.000Z"));
        // Rewriting the same value still stamps: the stamp is what lets an
        // explicit clear on this checkout outrank a stale sibling.
        assert!(rename_display(&mut projects, "/a", Some("Wain app".into()), "2026-12-02T00:00:00Z"));
        assert_eq!(projects[0].label_at.as_deref(), Some("2026-12-02T00:00:00.000Z"));
        // A delayed older action is rejected, never promoted above the stamp.
        assert!(!rename_display(&mut projects, "/a", Some("Old name".into()), "2026-12-01T00:00:00Z"));
        assert_eq!(projects[0].display_name.as_deref(), Some("Wain app"));
        assert_eq!(projects[0].label_at.as_deref(), Some("2026-12-02T00:00:00.000Z"));
        // Same revision, greater payload wins the tie; lesser is rejected.
        assert!(rename_display(&mut projects, "/a", Some("Zebra".into()), "2026-12-02T00:00:00Z"));
        assert!(!rename_display(&mut projects, "/a", Some("Apple".into()), "2026-12-02T00:00:00Z"));
        assert_eq!(projects[0].display_name.as_deref(), Some("Zebra"));
        assert!(rename_display(&mut projects, "/a", Some("  ".into()), "2026-12-03T00:00:00Z"));
        assert_eq!(projects[0].display_name, None);
        assert_eq!(projects[0].label_at.as_deref(), Some("2026-12-03T00:00:00.000Z"));
        assert!(!rename_display(&mut projects, "/missing", Some("x".into()), "2026-12-03T00:00:00Z"));
        assert_eq!(projects[1].display_name, None);
    }

    #[test]
    fn collapsing_a_group_leaves_the_other_projects_alone() {
        let mut projects = vec![filed("/a", None), filed("/b", None)];

        assert!(set_collapsed(&mut projects, "/b", true, "2026-12-01T00:00:00Z"));
        assert_eq!(projects[0].collapsed, None);
        assert_eq!(projects[1].collapsed, Some(true));
        assert_eq!(projects[1].collapsed_at.as_deref(), Some("2026-12-01T00:00:00.000Z"));
        // Restamping the same value still advances the stamp.
        assert!(set_collapsed(&mut projects, "/b", true, "2026-12-02T00:00:00Z"));
        // A delayed older expand is rejected, not promoted above the stamp.
        assert!(!set_collapsed(&mut projects, "/b", false, "2026-12-01T00:00:00Z"));
        assert_eq!(projects[1].collapsed, Some(true));
        assert!(set_collapsed(&mut projects, "/b", false, "2026-12-03T00:00:00Z"));
        assert_eq!(projects[1].collapsed, None);
        assert_eq!(projects[1].collapsed_at.as_deref(), Some("2026-12-03T00:00:00.000Z"));
        assert!(!set_collapsed(&mut projects, "/missing", true, "2026-12-02T00:00:00Z"));
    }

    #[test]
    fn an_invalid_stamp_is_rejected_and_an_offset_stamp_normalizes_to_utc() {
        let mut projects = vec![filed("/a", None)];

        assert!(!rename_display(&mut projects, "/a", Some("X".into()), "not-a-time"));
        assert_eq!(projects[0].display_name, None);
        assert!(rename_display(&mut projects, "/a", Some("X".into()), "2026-12-01T05:00:00+05:00"));
        assert_eq!(projects[0].label_at.as_deref(), Some("2026-12-01T00:00:00.000Z"));

        // A malformed stored stamp loses to any valid one, not blocks forever.
        projects[0].label_at = Some("garbage".into());
        assert!(rename_display(&mut projects, "/a", Some("Y".into()), "2026-12-01T00:00:00Z"));
        assert_eq!(projects[0].display_name.as_deref(), Some("Y"));

        // Chronologically older, offset-formatted collapse cannot replace a
        // newer UTC expansion.
        let mut projects = vec![filed("/a", None)];
        assert!(set_collapsed(&mut projects, "/a", false, "2026-12-01T01:00:00Z"));
        assert!(!set_collapsed(&mut projects, "/a", true, "2026-12-01T05:30:00+05:00"));
        assert_eq!(projects[0].collapsed, None);
        assert_eq!(projects[0].collapsed_at.as_deref(), Some("2026-12-01T01:00:00.000Z"));
    }

    fn filed(path: &str, space: Option<&str>) -> Project {
        Project {
            path: path.into(),
            name: path.into(),
            display_name: None,
            collapsed: None,
            label_at: None,
            collapsed_at: None,
            space: space.map(Into::into),
            remote: None,
            last_selected: "2026-08-01T00:00:00Z".into(),
        }
    }

    #[test]
    fn move_by_steps_one_place_and_stops_at_the_ends() {
        let paths = |ps: &[Project]| ps.iter().map(|p| p.path.clone()).collect::<Vec<_>>();
        let mut projects = vec![filed("/a", None), filed("/b", None), filed("/c", None)];

        assert!(move_by(&mut projects, "/c", -1));
        assert_eq!(paths(&projects), ["/a", "/c", "/b"]);
        assert!(!move_by(&mut projects, "/a", -1));
        assert!(!move_by(&mut projects, "/b", 1));
        assert!(!move_by(&mut projects, "/missing", 1));
        assert_eq!(paths(&projects), ["/a", "/c", "/b"]);
    }

    #[test]
    fn retag_moves_one_space_and_leaves_the_rest() {
        let mut projects = vec![
            filed("/a", Some("Work")),
            filed("/b", Some("Personal")),
            filed("/c", None),
            filed("/d", Some("Work")),
        ];

        assert!(retag(&mut projects, "Work", Some("Client".into())));
        let spaces: Vec<_> = projects.iter().map(|p| p.space.as_deref()).collect();
        assert_eq!(spaces, [Some("Client"), Some("Personal"), None, Some("Client")]);
    }

    #[test]
    fn retag_to_nothing_is_how_a_space_is_removed() {
        let mut projects = vec![filed("/a", Some("Work")), filed("/b", Some("Personal"))];

        assert!(retag(&mut projects, "Work", None));
        assert_eq!(projects[0].space, None);
        assert_eq!(projects[1].space.as_deref(), Some("Personal"));
    }

    #[test]
    fn retagging_a_space_no_project_carries_writes_nothing() {
        // A space made and not yet filled is renamed in the caller's own list
        // alone, so the file must not be rewritten to change nothing.
        let mut projects = vec![filed("/a", Some("Work"))];

        assert!(!retag(&mut projects, "Empty", Some("Renamed".into())));
        assert_eq!(projects[0].space.as_deref(), Some("Work"));
    }

    #[test]
    fn a_blank_name_files_a_project_under_nothing() {
        // Otherwise the switcher draws a nameless entry nothing can leave.
        assert_eq!(normalize_space(Some("  ".into())), None);
        assert_eq!(normalize_space(Some(" Work ".into())), Some("Work".into()));
    }

    #[test]
    fn one_clone_per_name_until_it_ends() {
        let first = Running::claim("one-clone-test").unwrap();
        assert!(Running::claim("one-clone-test").is_none());
        drop(first);
        assert!(Running::claim("one-clone-test").is_some());
    }

    #[test]
    fn repo_name_takes_what_github_spells_and_nothing_else() {
        assert_eq!(repo_name("ismatbabirli/wain"), Some("wain"));
        assert_eq!(repo_name("acme/.github"), Some(".github"));
        assert_eq!(repo_name("a_b/c.d-e"), Some("c.d-e"));
        for bad in ["wain", "/wain", "acme/", "acme/..", "acme/.", "-x/y", "x/-y", "a/b/c", "a/b c", "a/b;rm"] {
            assert_eq!(repo_name(bad), None, "{bad}");
        }
    }

    #[test]
    fn basename_handles_trailing_slash_and_root() {
        assert_eq!(basename("/Users/y/proj"), "proj");
        assert_eq!(basename("/Users/y/proj/"), "proj");
        assert_eq!(basename("/"), "/");
    }
}
