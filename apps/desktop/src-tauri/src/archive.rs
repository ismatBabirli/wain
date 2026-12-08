//! A task's whole state as one file, and back (#256): what Wain Cloud keeps
//! of a task once its machine is deleted, and what a fresh machine is rebuilt
//! from. See docs/cloud.md.
//!
//! The archive is a gzipped tar: `manifest.json`, a git bundle, Wain's own log
//! and attachments, and each agent's session files under `agents/<n>/`. It
//! names no provider and no storage: [`archive_to`] writes to any writer and
//! [`restore_from`] reads from any reader.

use std::{
    io::{Read, Write},
    path::{Component, Path, PathBuf},
};

use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::process::Command;

use crate::{
    events::now_rfc3339,
    session::Harness,
    store::{SessionIndexItem, SessionStatus},
    Fail,
};

/// Bumped when a reader of the last format could not restore the new one.
const FORMAT: u32 = 1;

const MANIFEST: &str = "manifest.json";
const BUNDLE: &str = "repo.bundle";
const LOG: &str = "wain/log.jsonl";
const ATTACHMENTS: &str = "wain/attachments";

/// What the archive holds besides files, read first on restore.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub format: u32,
    pub created: String,
    /// The index entry as written, unknown keys included.
    pub session: Value,
    /// The attachments directory the log's image paths point into.
    pub attachments_dir: String,
    pub repo: RepoPart,
    pub agents: Vec<AgentPart>,
}

/// The checkout, as commits in `repo.bundle`. The working tree and the index
/// ride as two commits on top of `head`, so untracked files and what was
/// staged both come back.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoPart {
    /// `origin`'s URL, which a fresh machine clones. `None` makes the bundle
    /// self-contained, since no remote holds any of it.
    pub remote: Option<String>,
    /// `None` on a detached HEAD.
    pub branch: Option<String>,
    pub head: String,
    /// The index, as a commit whose parent is `head`.
    pub index: String,
    /// The working tree, tracked and untracked alike, as a commit whose parent
    /// is `index`.
    pub worktree: String,
}

/// One agent's session files, under `agents/<n>/` in the archive.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentPart {
    pub harness: Harness,
    pub store: Store,
    /// Paths relative to the store's root, as found.
    pub files: Vec<String>,
}

/// Where an agent keeps a conversation, as a root the restore maps onto this
/// machine's own. A cwd-keyed directory keeps the name it had, so a restore at
/// the same path writes it back verbatim and a moved one re-derives it.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Store {
    /// `~/.claude/projects/<dir>/`: `<id>.jsonl` and its `<id>/` folder of
    /// subagent transcripts and tool results.
    ClaudeProject { dir: String },
    /// `$CODEX_HOME`: the thread's rollout under `sessions/YYYY/MM/DD/`.
    Codex,
    /// `$GROK_HOME/sessions/<dir>/`: the session's own folder.
    Grok { dir: String },
    /// Wain's `pi-sessions/`: pi's resume handle is a file Wain names.
    Pi,
    /// `~/.fx/sessions/v2/`: the session's folder, plus its rows of fx's own
    /// index, which fx lists sessions from.
    Fx { index: Vec<String> },
    /// `opencode export`, imported again with `opencode import`: OpenCode
    /// keeps sessions in a database, and these two are its own way in and out.
    OpenCode,
}

/// Where each agent's store lives on this machine. A test builds one over
/// temp dirs.
#[derive(Debug, Clone)]
pub struct Homes {
    pub wain: PathBuf,
    pub claude: PathBuf,
    pub codex: PathBuf,
    pub grok: PathBuf,
    pub fx: PathBuf,
}

impl Homes {
    /// This machine's, honouring each CLI's own override.
    pub async fn here() -> Result<Self> {
        let home = std::env::home_dir().context("no home directory")?;
        let env = |name: &str| std::env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from);
        Ok(Self {
            wain: crate::store::get_home_app_dir().await?,
            claude: env("CLAUDE_CONFIG_DIR").unwrap_or_else(|| home.join(".claude")),
            codex: env("CODEX_HOME").unwrap_or_else(|| home.join(".codex")),
            grok: env("GROK_HOME").unwrap_or_else(|| home.join(".grok")),
            fx: home.join(".fx"),
        })
    }

    fn store_root(&self, store: &Store, cwd_dir: impl Fn(&str, fn(&str) -> String) -> String) -> PathBuf {
        match store {
            Store::ClaudeProject { dir } => self.claude.join("projects").join(cwd_dir(dir, claude_dir)),
            Store::Codex => self.codex.clone(),
            Store::Grok { dir } => self.grok.join("sessions").join(cwd_dir(dir, grok_dir)),
            Store::Pi => self.wain.join("pi-sessions"),
            Store::Fx { .. } => self.fx.join("sessions").join("v2"),
            Store::OpenCode => unreachable!("OpenCode imports through its CLI"),
        }
    }
}

/// What [`archive_session`] answers.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveSummary {
    pub path: String,
    pub bytes: u64,
    pub branch: Option<String>,
    pub agents: Vec<Harness>,
}

/// Writes `session_id`'s archive to `path`, through a `.partial` beside it so
/// a file at `path` is always whole.
pub async fn archive_session(session_id: String, path: String) -> Result<ArchiveSummary, Fail> {
    let partial = PathBuf::from(format!("{path}.partial"));
    let file = std::fs::File::create(&partial).with_context(|| format!("could not create {}", partial.display()))?;
    let manifest = match archive_to(&session_id, file).await {
        Ok(manifest) => manifest,
        Err(e) => {
            let _ = std::fs::remove_file(&partial);
            return Err(e.into());
        }
    };
    std::fs::rename(&partial, &path).with_context(|| format!("could not move the archive to {path}"))?;
    Ok(ArchiveSummary {
        bytes: std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0),
        path,
        branch: manifest.repo.branch,
        agents: manifest.agents.iter().map(|a| a.harness).collect(),
    })
}

/// Restores the archive at `path` as a session on this machine. The project
/// goes where it was unless `project_path` says otherwise, cloned there first
/// where nothing is.
pub async fn restore_session(
    path: String,
    project_path: Option<String>,
    sink: crate::sink::Sink,
) -> Result<SessionIndexItem, Fail> {
    let file = std::fs::File::open(&path).with_context(|| format!("could not open {path}"))?;
    let item = restore_from(file, project_path).await?;
    if let Err(e) = crate::projects::add_project(&item.project_path).await {
        eprintln!("[archive] could not attach {}: {e:?}", item.project_path);
    }
    sink.emit(crate::orchestration::SESSION_CHANGED, &item).ok();
    Ok(item)
}

/// Archives a session into `out`. Refused mid-turn, since the agent is still
/// writing what this reads.
pub async fn archive_to(session_id: &str, out: impl Write + Send + 'static) -> Result<Manifest> {
    let item = crate::store::get_session_index_item(session_id)
        .await?
        .with_context(|| format!("no session {session_id}"))?;
    if crate::session::manager().turn_in_flight(session_id).await {
        bail!("{session_id} is mid-turn; archive it once the turn ends");
    }
    let homes = Homes::here().await?;
    let staging = Staging::new("archive")?;
    let (manifest, files) = collect(&item, &homes, &staging.0).await?;
    tokio::task::spawn_blocking(move || {
        let written = write_tar(&manifest, files, out);
        drop(staging);
        written.map(|()| manifest)
    })
    .await
    .context("the archive writer stopped")?
}

/// Restores a session from `input`, adding it to the index. Refused where this
/// machine already has a session by that id.
pub async fn restore_from(input: impl Read + Send + 'static, project_path: Option<String>) -> Result<SessionIndexItem> {
    let staging = Staging::new("restore")?;
    let dir = staging.0.clone();
    tokio::task::spawn_blocking(move || unpack(input, &dir)).await.context("the archive reader stopped")??;
    let manifest = read_manifest(&staging.0)?;
    // Held from the check to the index write, so one archive restored twice at
    // once cannot pass the check twice.
    static RESTORING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _restoring = RESTORING.lock().await;
    let id = manifest.session["sessionId"].as_str().unwrap_or_default();
    let _lifecycle = crate::session_processes::lock(id).await;
    if crate::store::get_session_index_item(id).await?.is_some() {
        bail!("this machine already has session {id}");
    }
    // A restore into a project root checks a branch out there, which must
    // never happen under another session's checkout.
    let item: SessionIndexItem = serde_json::from_value(manifest.session.clone()).context("the archived session")?;
    // Resolved as `add_project` will attach it, or the row lists under a
    // project `projects.json` does not hold, and `~/x` clones into a `~` folder.
    let project = crate::projects::resolve(project_path.as_deref().unwrap_or(&item.project_path)).await?;
    if moved_cwd(&item, &project) == project {
        if let Some(other) = runs_in(&crate::store::read_index().await?, Path::new(&project)) {
            bail!("session {other} runs in {project}; restore into another folder");
        }
    }
    let homes = Homes::here().await?;
    let (mut item, undo) = restore_into(manifest, &staging.0, &homes, Some(project)).await?;
    // A restored ID starts a new lifetime for pending actions aimed at that row.
    item.created = crate::events::now_rfc3339();
    if let Err(e) = crate::store::append_session_index_item(item.clone()).await {
        undo.run().await;
        return Err(e);
    }
    Ok(item)
}

/// Gathers the manifest and the `(archive path, file on disk)` pairs the tar
/// is written from. The bundle is made under `staging`.
async fn collect(item: &SessionIndexItem, homes: &Homes, staging: &Path) -> Result<(Manifest, Vec<(String, PathBuf)>)> {
    if item.fork_from.is_some() {
        bail!("{} is a fork its agent has not made yet; send to it once before archiving", item.session_id);
    }
    let id = &item.session_id;
    let mut files = Vec::new();

    let log = homes.wain.join("sessions").join(format!("{id}.jsonl"));
    let kept_trees = match std::fs::read_to_string(&log) {
        Ok(text) => {
            files.push((LOG.to_string(), log));
            newest_snapshots(&text)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(e) => return Err(e).with_context(|| format!("could not read {}", log.display())),
    };
    let attachments = homes.wain.join("attachments").join(id);
    for rel in walk(&attachments)? {
        files.push((format!("{ATTACHMENTS}/{rel}"), attachments.join(&rel)));
    }

    let bundle = staging.join(BUNDLE);
    let repo = archive_repo(&item.cwd, id, &kept_trees, &bundle).await?;
    files.push((BUNDLE.to_string(), bundle));

    let mut agents = Vec::new();
    let mut harnesses = vec![item.harness];
    harnesses.extend(item.other_agents.iter().copied().filter(|h| *h != item.harness));
    for harness in harnesses {
        let Some((part, found)) = agent_files(harness, item, homes, staging).await? else { continue };
        let n = agents.len();
        files.extend(found.into_iter().map(|(rel, path)| (format!("agents/{n}/{rel}"), path)));
        agents.push(part);
    }

    let manifest = Manifest {
        format: FORMAT,
        created: now_rfc3339(),
        session: serde_json::to_value(item)?,
        attachments_dir: attachments.to_string_lossy().into_owned(),
        repo,
        agents,
    };
    Ok((manifest, files))
}

/// The trees the changes panel diffs: the newest prompt's baseline and the
/// newest turn's closing head. Both are loose objects no ref holds, so the
/// bundle carries them or the panel reads nothing after a restore.
fn newest_snapshots(log: &str) -> Vec<String> {
    let mut head = None;
    for line in log.lines().rev().filter(|l| l.contains("\"user_message\"") || l.contains("\"turn_completed\"")) {
        let Ok(event) = serde_json::from_str::<Value>(line) else { continue };
        let payload = &event["payload"];
        let tree = |key: &str| payload[key].as_str().map(str::to_string);
        match payload["type"].as_str() {
            Some("user_message") => {
                if let Some(baseline) = tree("baseline") {
                    return std::iter::once(baseline).chain(head).collect();
                }
            }
            Some("turn_completed") if head.is_none() => head = tree("head"),
            _ => {}
        }
    }
    head.into_iter().collect()
}

/// One agent's files for this session, or `None` where it kept none — a
/// session whose child never started, or a harness this build cannot read.
async fn agent_files(
    harness: Harness,
    item: &SessionIndexItem,
    homes: &Homes,
    staging: &Path,
) -> Result<Option<(AgentPart, Vec<(String, PathBuf)>)>> {
    let id = item.session_id.as_str();
    let thread = item.thread_id.as_deref().filter(|_| harness == item.harness);
    let found = |store: Store, root: PathBuf, rels: Vec<String>| {
        let files = rels.iter().map(|rel| (rel.clone(), root.join(rel))).collect();
        Some((AgentPart { harness, store, files: rels }, files))
    };
    Ok(match harness {
        Harness::ClaudeCode => {
            let projects = homes.claude.join("projects");
            let Some(dir) = dir_holding(&projects, &format!("{id}.jsonl"))? else { return Ok(None) };
            let root = projects.join(&dir);
            let mut rels = vec![format!("{id}.jsonl")];
            rels.extend(walk(&root.join(id))?.into_iter().map(|rel| format!("{id}/{rel}")));
            found(Store::ClaudeProject { dir }, root, rels)
        }
        Harness::Codex => {
            let Some(thread) = thread else { return Ok(None) };
            let suffix = format!("-{thread}.jsonl");
            let rels: Vec<String> = ["sessions", "archived_sessions"]
                .iter()
                .map(|top| Ok(walk(&homes.codex.join(top))?.into_iter().map(move |rel| format!("{top}/{rel}"))))
                .collect::<Result<Vec<_>>>()?
                .into_iter()
                .flatten()
                .filter(|rel| rel.ends_with(&suffix))
                .collect();
            if rels.is_empty() {
                return Ok(None);
            }
            found(Store::Codex, homes.codex.clone(), rels)
        }
        Harness::Grok => {
            let sessions = homes.grok.join("sessions");
            let Some(dir) = dir_holding(&sessions, id)? else { return Ok(None) };
            let root = sessions.join(&dir);
            let rels = walk(&root.join(id))?.into_iter().map(|rel| format!("{id}/{rel}")).collect();
            found(Store::Grok { dir }, root, rels)
        }
        Harness::Pi => {
            let root = homes.wain.join("pi-sessions");
            let rel = format!("{id}.jsonl");
            if !root.join(&rel).is_file() {
                return Ok(None);
            }
            found(Store::Pi, root, vec![rel])
        }
        Harness::Fx => {
            let Some(thread) = thread.filter(|t| safe_name(t)) else { return Ok(None) };
            let root = homes.fx.join("sessions").join("v2");
            // fx's own lock file names the process holding the session.
            let rels: Vec<String> = walk(&root.join(thread))?
                .into_iter()
                .filter(|rel| rel != "lock")
                .map(|rel| format!("{thread}/{rel}"))
                .collect();
            if rels.is_empty() {
                return Ok(None);
            }
            let index = std::fs::read_to_string(root.join("index.jsonl")).unwrap_or_default();
            let needle = format!("\"id\":\"{thread}\"");
            let index = index.lines().filter(|l| l.contains(&needle)).map(str::to_string).collect();
            found(Store::Fx { index }, root, rels)
        }
        Harness::OpenCode => {
            let Some(thread) = thread else { return Ok(None) };
            let out = crate::binpath::command(&crate::binpath::opencode().await)
                .args(["export", thread])
                .current_dir(&item.cwd)
                .stdin(std::process::Stdio::null())
                .kill_on_drop(true)
                .output()
                .await
                .context("could not run opencode export")?;
            if !out.status.success() {
                bail!("opencode export {thread}: {}", crate::git::stderr_or(&out, || "failed".into()));
            }
            let path = staging.join("opencode.json");
            std::fs::write(&path, json_tail(&out.stdout)?)?;
            Some((
                AgentPart { harness, store: Store::OpenCode, files: vec!["session.json".into()] },
                vec![("session.json".into(), path)],
            ))
        }
        Harness::Other(_) => None,
    })
}

/// `opencode export` prints a line of its own before the JSON on some builds.
fn json_tail(out: &[u8]) -> Result<Vec<u8>> {
    let start = out.iter().position(|b| *b == b'{').context("opencode export printed no JSON")?;
    Ok(out[start..].to_vec())
}

/// The name of the directory under `root` holding `child`, if any.
fn dir_holding(root: &Path, child: &str) -> Result<Option<String>> {
    let entries = match std::fs::read_dir(root) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e).with_context(|| format!("could not read {}", root.display())),
    };
    for entry in entries.flatten() {
        if entry.path().join(child).exists() {
            return Ok(Some(entry.file_name().to_string_lossy().into_owned()));
        }
    }
    Ok(None)
}

/// Every regular file under `dir`, as `/`-joined paths relative to it. A
/// missing `dir` is none.
fn walk(dir: &Path) -> Result<Vec<String>> {
    let mut out = Vec::new();
    let mut stack = vec![(dir.to_path_buf(), String::new())];
    while let Some((path, prefix)) = stack.pop() {
        let entries = match std::fs::read_dir(&path) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e).with_context(|| format!("could not read {}", path.display())),
        };
        for entry in entries {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let rel = if prefix.is_empty() { name } else { format!("{prefix}/{name}") };
            let kind = entry.file_type()?;
            if kind.is_dir() {
                stack.push((entry.path(), rel));
            } else if kind.is_file() {
                out.push(rel);
            }
        }
    }
    out.sort();
    Ok(out)
}

fn write_tar(manifest: &Manifest, files: Vec<(String, PathBuf)>, out: impl Write) -> Result<()> {
    let gz = flate2::write::GzEncoder::new(out, flate2::Compression::default());
    let mut tar = tar::Builder::new(gz);
    tar.mode(tar::HeaderMode::Deterministic);
    let body = serde_json::to_vec_pretty(manifest)?;
    let mut header = tar::Header::new_gnu();
    header.set_size(body.len() as u64);
    header.set_mode(0o600);
    header.set_cksum();
    tar.append_data(&mut header, MANIFEST, body.as_slice())?;
    for (name, path) in files {
        let mut file = std::fs::File::open(&path).with_context(|| format!("could not read {}", path.display()))?;
        tar.append_file(&name, &mut file).with_context(|| format!("could not archive {}", path.display()))?;
    }
    tar.into_inner()?.finish()?.flush()?;
    Ok(())
}

/// Unpacks into `dir`, taking regular files alone and refusing any path that
/// leaves it.
fn unpack(input: impl Read, dir: &Path) -> Result<()> {
    let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(input));
    for entry in tar.entries().context("not a Wain archive")? {
        let mut entry = entry.context("the archive is damaged")?;
        let path = entry.path()?.into_owned();
        if !path.components().all(|c| matches!(c, Component::Normal(_))) {
            bail!("the archive names a path outside itself: {}", path.display());
        }
        match entry.header().entry_type() {
            tar::EntryType::Regular => {}
            tar::EntryType::Directory => continue,
            other => bail!("the archive holds a {other:?} at {}, which no Wain archive does", path.display()),
        }
        let dest = dir.join(&path);
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)?;
        }
        entry.unpack(&dest).with_context(|| format!("could not unpack {}", path.display()))?;
    }
    Ok(())
}

/// The unpacked archive's manifest, refused where a newer build wrote it.
fn read_manifest(staging: &Path) -> Result<Manifest> {
    let manifest: Manifest = serde_json::from_slice(&std::fs::read(staging.join(MANIFEST)).context("no manifest")?)
        .context("the manifest is not one this build reads")?;
    if manifest.format > FORMAT {
        bail!("the archive is format {}, newer than this wain-serve reads; update it", manifest.format);
    }
    Ok(manifest)
}

/// Puts an unpacked archive back: the checkout, the agents' files and Wain's
/// log. Answers the index entry, which the caller writes, and what to undo
/// should that write fail; a failure here undoes itself.
async fn restore_into(
    manifest: Manifest,
    staging: &Path,
    homes: &Homes,
    project_path: Option<String>,
) -> Result<(SessionIndexItem, Undo)> {
    let mut item: SessionIndexItem =
        serde_json::from_value(manifest.session.clone()).context("the archived session")?;
    let id = item.session_id.clone();
    if !safe_name(&id) {
        bail!("the archive names an unsafe session id");
    }

    let project = project_path.unwrap_or_else(|| item.project_path.clone());
    let cwd = moved_cwd(&item, &project);
    let mut undo = Undo::default();
    if let Err(e) = put_back(&manifest, &item, staging, homes, &project, &cwd, &mut undo).await {
        undo.run().await;
        return Err(e);
    }
    item.cwd = cwd;
    item.project_path = project;
    item.worktree_removed = false;
    item.status = SessionStatus::Idle;
    Ok((item, undo))
}

/// [`restore_into`]'s writes, each noted in `undo` as it lands.
async fn put_back(
    manifest: &Manifest,
    item: &SessionIndexItem,
    staging: &Path,
    homes: &Homes,
    project: &str,
    cwd: &str,
    undo: &mut Undo,
) -> Result<()> {
    let id = &item.session_id;
    let (old_cwd, old_project) = (item.cwd.as_str(), item.project_path.as_str());
    restore_repo(&manifest.repo, id, &staging.join(BUNDLE), project, cwd, undo).await?;

    let moved = |dir: &str, encode: fn(&str) -> String| -> String {
        if old_cwd == cwd {
            dir.to_string()
        } else if dir == encode(old_cwd) {
            encode(cwd)
        } else if dir == encode(old_project) {
            encode(project)
        } else {
            dir.to_string()
        }
    };
    for (n, part) in manifest.agents.iter().enumerate() {
        restore_agent(n, part, homes, staging, &moved, old_cwd, cwd, undo).await?;
    }

    let attachments = homes.wain.join("attachments").join(id);
    for rel in walk(&staging.join(ATTACHMENTS))? {
        copy_into(&staging.join(ATTACHMENTS).join(&rel), &attachments.join(&rel), undo)?;
    }
    if let Ok(log) = std::fs::read_to_string(staging.join(LOG)) {
        let log = repoint(&log, &manifest.attachments_dir, &attachments.to_string_lossy());
        let sessions = homes.wain.join("sessions");
        std::fs::create_dir_all(&sessions)?;
        let path = sessions.join(format!("{id}.jsonl"));
        std::fs::write(&path, log)?;
        undo.files.push(path);
    }
    Ok(())
}

/// What a restore has written so far, taken back when a later step fails, so
/// a retry meets nothing of the first try. fx's index rows stay: their folder
/// goes, and a row naming no folder is one fx skips.
#[derive(Default)]
struct Undo {
    files: Vec<PathBuf>,
    /// An in-place restore's new project, removed whole.
    cloned: Option<PathBuf>,
    /// `(project, branch)`, made by this restore.
    branch: Option<(PathBuf, String)>,
    /// `(project, tree)`, added by this restore.
    worktree: Option<(PathBuf, String)>,
    /// `(project, branch or commit)` an existing project root was on before
    /// this restore checked the archive out there.
    checkout: Option<(PathBuf, String)>,
}

impl Undo {
    async fn run(self) {
        for file in self.files.iter().rev() {
            let _ = std::fs::remove_file(file);
        }
        if let Some(project) = self.cloned {
            let _ = std::fs::remove_dir_all(project);
            return;
        }
        if let Some((project, was)) = self.checkout {
            // The root was clean before (`place_checkout` refuses otherwise),
            // so whatever is untracked now came from the archive. Ignored
            // files are left alone.
            let _ = git(&project, &["checkout", "-q", "-f", &was]).await;
            let _ = git(&project, &["clean", "-q", "-f", "-d"]).await;
        }
        if let Some((project, tree)) = self.worktree {
            let _ = git(&project, &["worktree", "remove", "--force", &tree]).await;
        }
        if let Some((project, branch)) = self.branch {
            let _ = git(&project, &["branch", "-D", "--", &branch]).await;
        }
    }
}

/// A session on this machine, not settled, whose checkout is `dir` itself.
fn runs_in<'a>(sessions: &'a [SessionIndexItem], dir: &Path) -> Option<&'a str> {
    sessions.iter().find(|s| !s.archived && Path::new(&s.cwd) == dir).map(|s| s.session_id.as_str())
}

/// Where the session runs once its project sits at `project`: its worktree
/// there, or the same place inside the project it had.
fn moved_cwd(item: &SessionIndexItem, project: &str) -> String {
    if let Some(name) = item.worktree_name.as_deref().filter(|_| !item.worktree_removed) {
        return crate::store::worktree_path(project, name);
    }
    match Path::new(&item.cwd).strip_prefix(&item.project_path) {
        Ok(rel) if rel.as_os_str().is_empty() => project.to_string(),
        Ok(rel) => Path::new(project).join(rel).to_string_lossy().into_owned(),
        Err(_) => item.cwd.clone(),
    }
}

/// Image paths in the log point into the old machine's attachments folder.
/// Swapped as JSON text, so the log's lines stay as written otherwise —
/// parsing them through `AgentEvent` would drop what this build cannot name.
fn repoint(log: &str, from: &str, to: &str) -> String {
    if from == to {
        return log.to_string();
    }
    // With the separator, or `<id>` would also match a folder `<id>2`.
    let quote = |s: &str| {
        let s = format!("{}{}", s.trim_end_matches(std::path::MAIN_SEPARATOR), std::path::MAIN_SEPARATOR);
        serde_json::to_string(&s).map(|q| q[1..q.len() - 1].to_string()).unwrap_or_default()
    };
    log.replace(&quote(from), &quote(to))
}

async fn restore_agent(
    n: usize,
    part: &AgentPart,
    homes: &Homes,
    staging: &Path,
    moved: &impl Fn(&str, fn(&str) -> String) -> String,
    old_cwd: &str,
    cwd: &str,
    undo: &mut Undo,
) -> Result<()> {
    if let Store::ClaudeProject { dir } | Store::Grok { dir } = &part.store {
        if !safe_name(dir) {
            bail!("the archive names an unsafe folder for {}", part.harness.label());
        }
    }
    let from = staging.join("agents").join(n.to_string());
    for rel in &part.files {
        if rel.is_empty() || !Path::new(rel).components().all(|c| matches!(c, Component::Normal(_))) {
            bail!("the archive names an unsafe path for {}", part.harness.label());
        }
    }
    match &part.store {
        Store::OpenCode => {
            let file = from.join("session.json");
            if old_cwd != cwd {
                let mut export: Value = serde_json::from_slice(&std::fs::read(&file)?)?;
                replace_string(&mut export, old_cwd, cwd);
                std::fs::write(&file, serde_json::to_vec(&export)?)?;
            }
            let out = crate::binpath::command(&crate::binpath::opencode().await)
                .arg("import")
                .arg(&file)
                .current_dir(cwd)
                .stdin(std::process::Stdio::null())
                .kill_on_drop(true)
                .output()
                .await
                .context("could not run opencode import")?;
            if !out.status.success() {
                bail!("opencode import: {}", crate::git::stderr_or(&out, || "failed".into()));
            }
        }
        store => {
            let root = homes.store_root(store, moved);
            for rel in &part.files {
                copy_into(&from.join(rel), &root.join(rel), undo)?;
            }
            if let Store::Fx { index } = store {
                use std::io::Write as _;
                let mut open = std::fs::OpenOptions::new();
                open.create(true).append(true);
                #[cfg(unix)]
                std::os::unix::fs::OpenOptionsExt::mode(&mut open, 0o600);
                // fx opens a session's empty `lock` without creating it, and
                // answers "Session could not be loaded" where it is missing.
                if let Some(thread) = part.files.first().and_then(|rel| rel.split('/').next()) {
                    open.open(root.join(thread).join("lock"))?;
                    undo.files.push(root.join(thread).join("lock"));
                }
                if !index.is_empty() {
                    open.open(root.join("index.jsonl"))?.write_all(format!("{}\n", index.join("\n")).as_bytes())?;
                }
            }
        }
    }
    Ok(())
}

/// Every string in `value` equal to `from`, made `to`.
fn replace_string(value: &mut Value, from: &str, to: &str) {
    match value {
        Value::String(s) if s == from => *s = to.to_string(),
        Value::Array(items) => items.iter_mut().for_each(|v| replace_string(v, from, to)),
        Value::Object(map) => map.values_mut().for_each(|v| replace_string(v, from, to)),
        _ => {}
    }
}

/// Copies one file, refusing to write over one already there: a restore adds
/// a session and never replaces another's files.
fn copy_into(from: &Path, to: &Path, undo: &mut Undo) -> Result<()> {
    if to.exists() {
        bail!("{} is already there", to.display());
    }
    if let Some(parent) = to.parent() {
        private_dirs(parent)?;
    }
    std::fs::copy(from, to).with_context(|| format!("could not write {}", to.display()))?;
    undo.files.push(to.to_path_buf());
    crate::platform::set_mode(to, 0o600)?;
    Ok(())
}

/// `create_dir_all`, owner-only: these are agents' transcripts, and the tar
/// keeps no modes (`HeaderMode::Deterministic`).
fn private_dirs(dir: &Path) -> Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir).with_context(|| format!("could not create {}", dir.display()))
}

/// One path component, never a way out of the folder it is joined onto.
fn safe_name(name: &str) -> bool {
    !name.is_empty() && name != "." && name != ".." && !name.contains(['/', '\\', '\0'])
}

/// Claude Code's folder for a cwd under `~/.claude/projects`: every character
/// but a letter or digit becomes `-`.
fn claude_dir(cwd: &str) -> String {
    cwd.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

/// grok's folder for a cwd: percent-encoded, `.`, `-` and `_` left alone.
fn grok_dir(cwd: &str) -> String {
    cwd.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'.' | b'-' | b'_' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Commits the checkout's state and bundles what no remote holds. The refs the
/// bundle needs are made under `refs/wain-archive/<id>/` and removed after.
async fn archive_repo(cwd: &str, id: &str, kept_trees: &[String], bundle: &Path) -> Result<RepoPart> {
    let dir = Path::new(cwd);
    let head = git(dir, &["rev-parse", "--verify", "HEAD^{commit}"])
        .await
        .map_err(|e| anyhow!("{cwd} has no commit to archive from: {e:#}"))?;
    let branch = git(dir, &["symbolic-ref", "-q", "--short", "HEAD"]).await.ok().filter(|b| !b.is_empty());
    let remote = git(dir, &["remote", "get-url", "origin"]).await.ok().filter(|r| !r.is_empty());
    let worktree_tree = crate::git::snapshot_tree(cwd).await.context("could not snapshot the working tree")?;
    // An index mid-merge cannot be written as a tree; the working tree stands
    // in for it, so nothing reads as staged after the restore.
    let index_tree = match git(dir, &["write-tree"]).await {
        Ok(tree) => tree,
        Err(_) => worktree_tree.clone(),
    };
    let index = commit_tree(dir, &index_tree, Some(&head), "Wain archive: staged").await?;
    let worktree = commit_tree(dir, &worktree_tree, Some(&index), "Wain archive: working tree").await?;

    let prefix = format!("refs/wain-archive/{id}");
    let mut refs = vec![(format!("{prefix}/worktree"), worktree.clone())];
    for (n, tree) in kept_trees.iter().enumerate() {
        if git(dir, &["cat-file", "-e", &format!("{tree}^{{tree}}")]).await.is_ok() {
            let commit = commit_tree(dir, tree, None, "Wain archive: snapshot").await?;
            refs.push((format!("{prefix}/snapshot-{n}"), commit));
        }
    }
    let made = async {
        for (name, commit) in &refs {
            git(dir, &["update-ref", name, commit]).await?;
        }
        let bundle = bundle.to_str().context("the staging path is not UTF-8")?;
        let mut args = vec!["bundle", "create", bundle];
        args.extend(refs.iter().map(|(name, _)| name.as_str()));
        // `origin` alone: a restore clones or fetches nothing else, so a
        // commit only `upstream` holds would be a prerequisite it never has.
        if remote.is_some() {
            args.extend(["--not", "--remotes=origin"]);
        }
        git(dir, &args).await
    }
    .await;
    for (name, _) in &refs {
        let _ = git(dir, &["update-ref", "-d", name]).await;
    }
    made.context("could not bundle the branch")?;
    Ok(RepoPart { remote, branch, head, index, worktree })
}

async fn commit_tree(dir: &Path, tree: &str, parent: Option<&str>, message: &str) -> Result<String> {
    let mut args = vec!["commit-tree", tree, "-m", message];
    if let Some(parent) = parent {
        args.extend(["-p", parent]);
    }
    git(dir, &args).await
}

/// Makes the checkout at `cwd` what the archive held: clones `project` where
/// nothing is, adds the branch, then the worktree or checkout, then the
/// uncommitted work.
async fn restore_repo(repo: &RepoPart, id: &str, bundle: &Path, project: &str, cwd: &str, undo: &mut Undo) -> Result<()> {
    let project_dir = Path::new(project);
    let bundle = bundle.to_str().context("the staging path is not UTF-8")?;
    let staging = if project_dir.exists() {
        None
    } else {
        let parent = project_dir.parent().context("the project has no parent folder")?;
        let parent = std::path::absolute(parent)?;
        std::fs::create_dir_all(&parent)?;
        let staging = Staging::new_in(&parent, "restore-project")?;
        let stage = staging.0.join("project");
        let stage = stage.to_str().context("the staging path is not UTF-8")?;
        match &repo.remote {
            Some(remote) => git(&parent, &["clone", "-q", "--", remote, stage]).await,
            None => git(&parent, &["init", "-q", "--", stage]).await,
        }
        .context("could not make the project")?;
        Some(staging)
    };
    if staging.is_none() {
        let here = git(project_dir, &["remote", "get-url", "origin"]).await.ok();
        let same = match (&here, &repo.remote) {
            (Some(here), Some(there)) => crate::git::repo_key(here) == crate::git::repo_key(there),
            (None, None) => true,
            _ => false,
        };
        if !same {
            bail!("{project} is a checkout of something else; restore into another folder");
        }
        if repo.remote.is_some() {
            // The bundle leaves out what a remote already holds.
            git(project_dir, &["fetch", "-q", "origin"]).await.context("could not fetch origin")?;
        }
    }

    let staged_project = staging.as_ref().map(|staging| staging.0.join("project"));
    let mut repo_dir = staged_project.as_deref().unwrap_or(project_dir);
    git(repo_dir, &["bundle", "verify", "-q", bundle])
        .await
        .context("the archive's branch needs commits this checkout lacks")?;
    let prefix = format!("refs/wain-archive/{id}");
    let fetched = async {
        git(repo_dir, &["fetch", "-q", "--no-tags", bundle, &format!("{prefix}/*:{prefix}/*")]).await?;
        // With no remote on either side the check above proved nothing, and a
        // self-contained bundle verifies anywhere.
        if repo.remote.is_none() && staging.is_none() && !shares_history(repo_dir, &repo.head).await? {
            bail!("{project} is a checkout of something else; restore into another folder");
        }
        if let Some(staged_project) = &staged_project {
            prepare_clone_branch(repo, staged_project).await?;
            // A failed bundle must leave the destination available for retry.
            publish_project(staged_project, project_dir).with_context(|| format!("could not put the project at {project}"))?;
            repo_dir = project_dir;
            if Path::new(cwd) == project_dir {
                undo.cloned = Some(project_dir.to_path_buf());
            }
        }
        place_checkout(repo, project_dir, cwd, undo).await
    }
    .await;
    if let Ok(refs) = git(repo_dir, &["for-each-ref", "--format=%(refname)", &prefix]).await {
        for name in refs.lines() {
            let _ = git(repo_dir, &["update-ref", "-d", name]).await;
        }
    }
    fetched
}

/// Whether a branch at `dir` shares a first commit with `head`, which is what
/// makes two checkouts with no remote one repo. One with no branch yet holds
/// nothing to clash with.
async fn shares_history(dir: &Path, head: &str) -> Result<bool> {
    let ours = git(dir, &["rev-list", "--max-parents=0", "--branches"]).await?;
    if ours.is_empty() {
        return Ok(true);
    }
    let theirs = git(dir, &["rev-list", "--max-parents=0", head]).await?;
    Ok(theirs.lines().any(|root| ours.lines().any(|r| r == root)))
}

/// Only a private clone's default branch is safe to move to the archived commit.
async fn prepare_clone_branch(repo: &RepoPart, dir: &Path) -> Result<()> {
    if let Some(branch) = &repo.branch {
        let at = git(dir, &["rev-parse", "-q", "--verify", &format!("refs/heads/{branch}")]).await;
        if at.is_ok_and(|at| at != repo.head) {
            git(dir, &["checkout", "-q", "--detach"]).await?;
            git(dir, &["branch", "-f", "--no-track", "--", branch, &repo.head]).await?;
        }
    }
    Ok(())
}

async fn place_checkout(repo: &RepoPart, project_dir: &Path, cwd: &str, undo: &mut Undo) -> Result<()> {
    let target = Path::new(cwd);
    let in_place = target == project_dir;
    if in_place && !git(project_dir, &["status", "--porcelain"]).await?.is_empty() {
        bail!("{} has uncommitted changes; restore into another folder", project_dir.display());
    }
    if let Some(branch) = &repo.branch {
        let at = git(project_dir, &["rev-parse", "-q", "--verify", &format!("refs/heads/{branch}")]).await.ok();
        match at {
            Some(at) if at == repo.head => {}
            Some(_) => bail!("{branch} already exists here at another commit"),
            None => {
                git(project_dir, &["branch", "--no-track", "--", branch, &repo.head]).await?;
                undo.branch = Some((project_dir.to_path_buf(), branch.clone()));
            }
        }
    }
    if in_place {
        if undo.cloned.is_none() {
            let was = match git(project_dir, &["symbolic-ref", "-q", "--short", "HEAD"]).await {
                Ok(branch) if !branch.is_empty() => branch,
                _ => git(project_dir, &["rev-parse", "HEAD"]).await?,
            };
            undo.checkout = Some((project_dir.to_path_buf(), was));
        }
        match &repo.branch {
            Some(branch) => git(project_dir, &["checkout", "-q", branch]).await?,
            None => git(project_dir, &["checkout", "-q", "--detach", &repo.head]).await?,
        };
    } else {
        match std::fs::symlink_metadata(target) {
            Ok(_) => bail!("{cwd} is already there"),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {},
            Err(error) => return Err(error).with_context(|| format!("could not inspect {cwd}")),
        }
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        match &repo.branch {
            Some(branch) => git(project_dir, &["worktree", "add", "-q", cwd, branch]).await?,
            None => git(project_dir, &["worktree", "add", "-q", "--detach", cwd, &repo.head]).await?,
        };
        undo.worktree = Some((project_dir.to_path_buf(), cwd.to_string()));
    }
    git(target, &["read-tree", "-u", "--reset", &format!("{}^{{tree}}", repo.worktree)]).await?;
    git(target, &["read-tree", &format!("{}^{{tree}}", repo.index)]).await?;
    Ok(())
}

/// Publishes a private clone without replacing even an empty destination.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn publish_project(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let from = CString::new(from.as_os_str().as_bytes())?;
    let to = CString::new(to.as_os_str().as_bytes())?;
    #[cfg(target_os = "macos")]
    let result = unsafe { libc::renameatx_np(libc::AT_FDCWD, from.as_ptr(), libc::AT_FDCWD, to.as_ptr(), libc::RENAME_EXCL) };
    #[cfg(target_os = "linux")]
    let result = unsafe { libc::syscall(libc::SYS_renameat2, libc::AT_FDCWD, from.as_ptr(), libc::AT_FDCWD, to.as_ptr(), libc::RENAME_NOREPLACE) };
    if result == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
}

#[cfg(windows)]
fn publish_project(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::MoveFileW;

    let parent = to.parent().ok_or(std::io::ErrorKind::InvalidInput)?.canonicalize()?;
    let to = parent.join(to.file_name().ok_or(std::io::ErrorKind::InvalidInput)?);
    let from: Vec<u16> = from.canonicalize()?.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let to: Vec<u16> = to.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    if from[..from.len() - 1].contains(&0) || to[..to.len() - 1].contains(&0) {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    if unsafe { MoveFileW(from.as_ptr(), to.as_ptr()) } != 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
fn publish_project(_from: &Path, _to: &Path) -> std::io::Result<()> {
    Err(std::io::ErrorKind::Unsupported.into())
}

/// git with no hooks, no prompt and a fixed identity for the commits archiving
/// makes, answering trimmed stdout or git's own complaint.
async fn git(dir: &Path, args: &[&str]) -> Result<String> {
    let out = Command::new("git")
        .args(["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false"])
        .args(args)
        .current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_AUTHOR_NAME", "Wain")
        .env("GIT_AUTHOR_EMAIL", "archive@wainhq.com")
        .env("GIT_COMMITTER_NAME", "Wain")
        .env("GIT_COMMITTER_EMAIL", "archive@wainhq.com")
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true)
        .output()
        .await
        .with_context(|| format!("could not run git {}", args[0]))?;
    if !out.status.success() {
        bail!("git {}: {}", args[0], crate::git::stderr_or(&out, || "failed".into()));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// A temp folder removed on drop.
struct Staging(PathBuf);

impl Staging {
    fn new(what: &str) -> Result<Self> {
        Self::new_in(&std::env::temp_dir(), what)
    }

    fn new_in(parent: &Path, what: &str) -> Result<Self> {
        let dir = parent.join(format!(".wain-{what}-{}", uuid::Uuid::now_v7().simple()));
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&dir)?;
        Ok(Self(dir))
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sh(dir: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main"])
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim_end().to_string()
    }

    fn homes(root: &Path) -> Homes {
        Homes {
            wain: root.join("wain"),
            claude: root.join("claude"),
            codex: root.join("codex"),
            grok: root.join("grok"),
            fx: root.join("fx"),
        }
    }

    /// A task as the source machine holds it: a commit `origin` lacks (one
    /// `upstream` has), a staged edit edited again, an untracked file and a
    /// deletion, with Claude Code's transcript, and Wain's log with a picture.
    /// In a worktree, or in the project root on `in_root`'s branch.
    async fn source(root: &Path, in_root: Option<&str>) -> (SessionIndexItem, Homes) {
        let origin = root.join("origin.git");
        std::fs::create_dir_all(&origin).unwrap();
        sh(&origin, &["init", "-q", "--bare"]);
        let project = root.join("src/proj");
        std::fs::create_dir_all(&project).unwrap();
        sh(&project, &["init", "-q"]);
        sh(&project, &["remote", "add", "origin", origin.to_str().unwrap()]);
        std::fs::write(project.join("a.txt"), "a\n").unwrap();
        std::fs::write(project.join("gone.txt"), "gone\n").unwrap();
        std::fs::write(project.join(".gitignore"), "node_modules/\n").unwrap();
        sh(&project, &["add", "-A"]);
        sh(&project, &["commit", "-q", "-m", "first"]);
        sh(&project, &["push", "-q", "origin", "main"]);

        let id = "019a0000-0000-7000-8000-000000000001";
        let cwd = match in_root {
            Some(branch) => {
                sh(&project, &["checkout", "-q", "-B", branch]);
                project.clone()
            }
            None => {
                let cwd = project.join(".claude/worktrees/brisk-ivory");
                sh(&project, &["worktree", "add", "-q", "-b", "worktree-brisk-ivory", cwd.to_str().unwrap()]);
                cwd
            }
        };
        std::fs::write(cwd.join("b.txt"), "b\n").unwrap();
        sh(&cwd, &["add", "b.txt"]);
        sh(&cwd, &["commit", "-q", "-m", "local only"]);
        sh(&cwd, &["update-ref", "refs/remotes/upstream/main", "HEAD"]);
        std::fs::write(cwd.join("a.txt"), "a staged\n").unwrap();
        sh(&cwd, &["add", "a.txt"]);
        std::fs::write(cwd.join("a.txt"), "a staged then edited\n").unwrap();
        std::fs::write(cwd.join("new.txt"), "untracked\n").unwrap();
        std::fs::remove_file(cwd.join("gone.txt")).unwrap();
        std::fs::create_dir_all(cwd.join("node_modules")).unwrap();
        std::fs::write(cwd.join("node_modules/big.js"), "ignored\n").unwrap();

        let homes = homes(&root.join("home"));
        let cwd = cwd.to_str().unwrap().to_string();
        let claude = homes.claude.join("projects").join(claude_dir(&cwd));
        std::fs::create_dir_all(claude.join(id).join("subagents")).unwrap();
        std::fs::write(claude.join(format!("{id}.jsonl")), "{\"codeword\":\"heron\"}\n").unwrap();
        std::fs::write(claude.join(id).join("subagents/agent-1.jsonl"), "{}\n").unwrap();
        std::fs::write(claude.join("someone-else.jsonl"), "{}\n").unwrap();

        let attachments = homes.wain.join("attachments").join(id);
        std::fs::create_dir_all(&attachments).unwrap();
        std::fs::write(attachments.join("pic.png"), "png").unwrap();
        let baseline = crate::git::snapshot_tree(&cwd).await.unwrap();
        let log = format!(
            "{}\n",
            serde_json::json!({"id":"e1","sessionId":id,"harness":"claude_code","seq":0,"ts":"t","turnId":null,
                "subagent":null,"payload":{"type":"user_message","text":"hi","baseline":baseline,
                "images":[{"path":attachments.join("pic.png"),"mediaType":"image/png"}]}})
        );
        std::fs::create_dir_all(homes.wain.join("sessions")).unwrap();
        std::fs::write(homes.wain.join("sessions").join(format!("{id}.jsonl")), log).unwrap();

        let item = serde_json::from_value(serde_json::json!({
            "sessionId": id, "harness": "claude_code", "cwd": cwd,
            "projectPath": project, "branch": in_root.unwrap_or("worktree-brisk-ivory"),
            "worktreeName": if in_root.is_some() { None } else { Some("brisk-ivory") },
            "title": "Archive me", "created": "c", "modified": "m", "archived": false, "pinned": false,
            "status": "completed", "someFutureField": 7,
        }))
        .unwrap();
        (item, homes)
    }

    /// Archives, deletes `gone` as a deleted machine would be, and restores
    /// into `to`.
    async fn round_trip(
        item: &SessionIndexItem,
        from: &Homes,
        to: &Homes,
        project: Option<String>,
        gone: &Path,
    ) -> SessionIndexItem {
        let staging = Staging::new("test-archive").unwrap();
        let (manifest, files) = collect(item, from, &staging.0).await.unwrap();
        let mut bytes = Vec::new();
        write_tar(&manifest, files, &mut bytes).unwrap();
        drop(staging);
        std::fs::remove_dir_all(gone).unwrap();

        let staging = Staging::new("test-restore").unwrap();
        unpack(bytes.as_slice(), &staging.0).unwrap();
        let manifest = read_manifest(&staging.0).unwrap();
        restore_into(manifest, &staging.0, to, project).await.unwrap().0
    }

    fn check_checkout(cwd: &Path, branch: &str) {
        assert_eq!(sh(cwd, &["symbolic-ref", "--short", "HEAD"]), branch);
        assert_eq!(sh(cwd, &["log", "-1", "--format=%s"]), "local only");
        assert_eq!(std::fs::read_to_string(cwd.join("a.txt")).unwrap(), "a staged then edited\n");
        assert_eq!(sh(cwd, &["show", ":a.txt"]), "a staged", "the index is what was staged");
        assert_eq!(std::fs::read_to_string(cwd.join("new.txt")).unwrap(), "untracked\n");
        assert!(!cwd.join("gone.txt").exists());
        assert!(!cwd.join("node_modules").exists(), "ignored files stay behind");
        assert_eq!(sh(cwd, &["status", "--porcelain"]), "MM a.txt\n D gone.txt\n?? new.txt");
        assert!(sh(cwd, &["for-each-ref", "refs/wain-archive"]).is_empty(), "no archive refs left");
    }

    #[tokio::test]
    async fn a_task_comes_back_where_it_was() {
        let root = std::env::temp_dir().join(format!("wain-archive-{}", uuid::Uuid::now_v7().simple()));
        let (item, from) = source(&root, None).await;
        let to = homes(&root.join("fresh"));
        let restored = round_trip(&item, &from, &to, None, &root.join("src")).await;

        assert_eq!(restored.cwd, item.cwd);
        assert_eq!(restored.status, SessionStatus::Idle);
        assert_eq!(restored.unknown["someFutureField"], 7);
        check_checkout(Path::new(&restored.cwd), "worktree-brisk-ivory");

        let claude = to.claude.join("projects").join(claude_dir(&item.cwd));
        let id = &item.session_id;
        assert_eq!(std::fs::read_to_string(claude.join(format!("{id}.jsonl"))).unwrap(), "{\"codeword\":\"heron\"}\n");
        assert!(claude.join(id).join("subagents/agent-1.jsonl").is_file());
        assert!(!claude.join("someone-else.jsonl").exists(), "only this session's files");

        let log = std::fs::read_to_string(to.wain.join("sessions").join(format!("{id}.jsonl"))).unwrap();
        let pic = to.wain.join("attachments").join(id).join("pic.png");
        assert!(log.contains(pic.to_str().unwrap()), "{log}");
        assert_eq!(std::fs::read_to_string(&pic).unwrap(), "png");
        let first: Value = serde_json::from_str(log.lines().next().unwrap()).unwrap();
        let baseline = first["payload"]["baseline"].as_str().unwrap();
        sh(Path::new(&restored.cwd), &["cat-file", "-e", &format!("{baseline}^{{tree}}")]);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn a_task_restored_elsewhere_moves_its_paths() {
        let root = std::env::temp_dir().join(format!("wain-archive-{}", uuid::Uuid::now_v7().simple()));
        let (item, from) = source(&root, None).await;
        let to = homes(&root.join("fresh"));
        let project = root.join("elsewhere/proj").to_string_lossy().into_owned();
        let restored = round_trip(&item, &from, &to, Some(project.clone()), &root.join("home")).await;

        assert_eq!(restored.project_path, project);
        assert_eq!(restored.cwd, crate::store::worktree_path(&project, "brisk-ivory"));
        check_checkout(Path::new(&restored.cwd), "worktree-brisk-ivory");
        let claude = to.claude.join("projects").join(claude_dir(&restored.cwd));
        assert!(claude.join(format!("{}.jsonl", item.session_id)).is_file());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn a_worktree_target_collision_preserves_the_checkout_and_registration() {
        let root = std::env::temp_dir().join(format!("wain-archive-{}", uuid::Uuid::now_v7().simple()));
        let (item, from) = source(&root, None).await;
        let staging = Staging::new("test-archive").unwrap();
        let (manifest, _) = collect(&item, &from, &staging.0).await.unwrap();
        let project = PathBuf::from(&item.project_path);
        let checkout = PathBuf::from(&item.cwd);
        let registration = std::fs::read(checkout.join(".git")).unwrap();
        let mut undo = Undo::default();

        let error = place_checkout(&manifest.repo, &project, &item.cwd, &mut undo).await.unwrap_err();
        assert!(error.to_string().contains("already there"));
        undo.run().await;

        assert_eq!(std::fs::read_to_string(checkout.join("a.txt")).unwrap(), "a staged then edited\n");
        assert_eq!(std::fs::read(checkout.join(".git")).unwrap(), registration);
        assert_eq!(sh(&checkout, &["branch", "--show-current"]), "worktree-brisk-ivory");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn a_fresh_clone_can_retry_a_worktree_restore_after_an_early_bundle_failure() {
        let root = Staging::new("restore-retry").unwrap();
        let (item, from) = source(&root.0, None).await;
        let staging = Staging::new("test-archive").unwrap();
        let (mut manifest, _) = collect(&item, &from, &staging.0).await.unwrap();
        manifest.repo.branch = Some("main".into());
        let bundle = staging.0.join(BUNDLE);
        let bytes = std::fs::read(&bundle).unwrap();
        let header_end = bytes.windows(2).position(|bytes| bytes == b"\n\n").unwrap() + 2;
        let invalid = staging.0.join("bad.bundle");
        let truncated = staging.0.join("truncated.bundle");
        std::fs::write(&invalid, "invalid bundle").unwrap();
        std::fs::write(&truncated, &bytes[..header_end]).unwrap();

        let project = root.0.join("retry-project");
        let checkout = crate::git::worktrees_dir(&project).join("linked");
        let project_path = project.to_str().unwrap();
        let cwd = checkout.to_str().unwrap();
        for (broken, expected) in [(&invalid, "branch needs commits"), (&truncated, "git fetch")] {
            let error = restore_repo(&manifest.repo, &item.session_id, broken, project_path, cwd, &mut Undo::default())
                .await.unwrap_err();
            assert!(error.to_string().contains(expected), "{error:#}");
            assert!(!project.exists());
        }
        restore_repo(&manifest.repo, &item.session_id, &bundle, project_path, cwd, &mut Undo::default()).await.unwrap();
        check_checkout(&checkout, "main");
        assert_eq!(sh(&checkout, &["rev-parse", "HEAD"]), manifest.repo.head);

        let existing = root.0.join("ordinary-clone");
        sh(&root.0, &["clone", "-q", "-b", "main", manifest.repo.remote.as_deref().unwrap(), existing.to_str().unwrap()]);
        let original_tip = sh(&existing, &["rev-parse", "refs/heads/main"]);
        let target = crate::git::worktrees_dir(&existing).join("linked");
        let conflict = restore_repo(
            &manifest.repo, &item.session_id, &bundle, existing.to_str().unwrap(), target.to_str().unwrap(), &mut Undo::default(),
        ).await.unwrap_err();
        assert!(conflict.to_string().contains("main already exists here at another commit"));
        assert_eq!(sh(&existing, &["rev-parse", "refs/heads/main"]), original_tip);
        assert!(!target.exists());
    }

    #[tokio::test]
    async fn publishing_a_clone_preserves_a_competing_directory() {
        let root = Staging::new("publish-project").unwrap();
        let prepared = root.0.join("prepared");
        let occupied = root.0.join("occupied");
        std::fs::create_dir(&prepared).unwrap();
        std::fs::create_dir(&occupied).unwrap();
        std::fs::write(prepared.join("tracked.txt"), "prepared clone").unwrap();

        assert!(publish_project(&prepared, &occupied).is_err());
        assert!(prepared.join("tracked.txt").is_file());
        assert!(std::fs::read_dir(&occupied).unwrap().next().is_none());
    }

    #[tokio::test]
    async fn an_archive_tree_write_failure_releases_the_created_worktree_and_branch() {
        let root = std::env::temp_dir().join(format!("wain-archive-{}", uuid::Uuid::now_v7().simple()));
        let (item, from) = source(&root, None).await;
        let staging = Staging::new("test-archive").unwrap();
        let (mut manifest, _) = collect(&item, &from, &staging.0).await.unwrap();
        let project = PathBuf::from(&item.project_path);
        let checkout = crate::git::worktrees_dir(&project).join("restore-write-failure");
        let branch = "restore-write-failure";
        manifest.repo.branch = Some(branch.into());
        manifest.repo.worktree = "ffffffffffffffffffffffffffffffffffffffff".into();
        let mut undo = Undo::default();

        assert!(place_checkout(&manifest.repo, &project, checkout.to_str().unwrap(), &mut undo).await.is_err());
        assert!(checkout.join(".git").exists(), "the write failed after the checkout was made");
        undo.run().await;

        assert!(!checkout.exists());
        assert!(git(&project, &["rev-parse", "--verify", "refs/heads/restore-write-failure"]).await.is_err());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn a_failed_worktree_restore_releases_its_checkout_for_retry() {
        let root = std::env::temp_dir().join(format!("wain-archive-{}", uuid::Uuid::now_v7().simple()));
        let (item, from) = source(&root, None).await;
        let staging = Staging::new("test-archive").unwrap();
        let (manifest, files) = collect(&item, &from, &staging.0).await.unwrap();
        let mut bytes = Vec::new();
        write_tar(&manifest, files, &mut bytes).unwrap();
        std::fs::remove_dir_all(root.join("src")).unwrap();

        // The agent's file is already there, which fails the restore after the
        // clone, the branch and the worktree have all landed.
        let to = homes(&root.join("fresh"));
        let blocker = to.claude.join("projects").join(claude_dir(&item.cwd)).join(format!("{}.jsonl", item.session_id));
        std::fs::create_dir_all(blocker.parent().unwrap()).unwrap();
        std::fs::write(&blocker, "someone else's").unwrap();
        let restore = || async {
            let staging = Staging::new("test-restore").unwrap();
            unpack(bytes.as_slice(), &staging.0).unwrap();
            restore_into(read_manifest(&staging.0).unwrap(), &staging.0, &to, None).await.map(|(item, _)| item)
        };
        let err = restore().await.unwrap_err();
        assert!(err.to_string().contains("already there"), "{err:#}");
        assert!(Path::new(&item.project_path).exists(), "the clone stays available for retry");
        assert!(!Path::new(&item.cwd).exists(), "the failed restore releases its checkout");
        assert!(!to.wain.join("sessions").join(format!("{}.jsonl", item.session_id)).exists());

        std::fs::remove_file(&blocker).unwrap();
        let restored = restore().await.unwrap();
        check_checkout(Path::new(&restored.cwd), "worktree-brisk-ivory");
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// A clone makes `main` at `origin`'s tip, behind the archived commit.
    #[tokio::test]
    async fn a_task_on_the_default_branch_comes_back_over_a_fresh_clone() {
        let root = std::env::temp_dir().join(format!("wain-archive-{}", uuid::Uuid::now_v7().simple()));
        let (item, from) = source(&root, Some("main")).await;
        let to = homes(&root.join("fresh"));
        let restored = round_trip(&item, &from, &to, None, &root.join("src")).await;
        assert_eq!(restored.cwd, item.project_path);
        check_checkout(Path::new(&restored.cwd), "main");
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// With no `origin` on either side, only shared history says it is one repo.
    #[tokio::test]
    async fn a_repo_with_no_remote_comes_back_only_into_its_own_history() {
        let root = std::env::temp_dir().join(format!("wain-archive-{}", uuid::Uuid::now_v7().simple()));
        let (item, from) = source(&root, None).await;
        let project = Path::new(&item.project_path);
        sh(project, &["remote", "remove", "origin"]);
        let staging = Staging::new("test-archive").unwrap();
        let (manifest, files) = collect(&item, &from, &staging.0).await.unwrap();
        assert_eq!(manifest.repo.remote, None);
        let mut bytes = Vec::new();
        write_tar(&manifest, files, &mut bytes).unwrap();

        let to = homes(&root.join("fresh"));
        let restore = |into: PathBuf| {
            let bytes = bytes.clone();
            let to = &to;
            async move {
                let staging = Staging::new("test-restore").unwrap();
                unpack(bytes.as_slice(), &staging.0).unwrap();
                let into = into.to_str().unwrap().to_string();
                restore_into(read_manifest(&staging.0).unwrap(), &staging.0, to, Some(into)).await.map(|(item, _)| item)
            }
        };

        let stranger = root.join("stranger");
        std::fs::create_dir_all(&stranger).unwrap();
        sh(&stranger, &["init", "-q"]);
        std::fs::write(stranger.join("x.txt"), "x\n").unwrap();
        sh(&stranger, &["add", "-A"]);
        sh(&stranger, &["commit", "-q", "-m", "unrelated"]);
        let err = restore(stranger.clone()).await.unwrap_err();
        assert!(err.to_string().contains("something else"), "{err:#}");
        assert!(sh(&stranger, &["branch", "--list", "worktree-brisk-ivory"]).is_empty());

        let copy = root.join("copy");
        sh(&root, &["clone", "-q", project.to_str().unwrap(), copy.to_str().unwrap()]);
        sh(&copy, &["remote", "remove", "origin"]);
        let restored = restore(copy).await.unwrap();
        check_checkout(Path::new(&restored.cwd), "worktree-brisk-ivory");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn a_failed_restore_in_place_puts_the_project_back() {
        let root = std::env::temp_dir().join(format!("wain-archive-{}", uuid::Uuid::now_v7().simple()));
        let (item, from) = source(&root, Some("feature")).await;
        let staging = Staging::new("test-archive").unwrap();
        let (manifest, files) = collect(&item, &from, &staging.0).await.unwrap();
        let mut bytes = Vec::new();
        write_tar(&manifest, files, &mut bytes).unwrap();
        // The machine already holds a clean clone of the project, on `main`.
        let project = Path::new(&item.project_path);
        std::fs::remove_dir_all(project).unwrap();
        sh(&root, &["clone", "-q", root.join("origin.git").to_str().unwrap(), project.to_str().unwrap()]);

        let to = homes(&root.join("fresh"));
        let blocker = to.claude.join("projects").join(claude_dir(&item.cwd)).join(format!("{}.jsonl", item.session_id));
        std::fs::create_dir_all(blocker.parent().unwrap()).unwrap();
        std::fs::write(&blocker, "someone else's").unwrap();
        let restore = || async {
            let staging = Staging::new("test-restore").unwrap();
            unpack(bytes.as_slice(), &staging.0).unwrap();
            restore_into(read_manifest(&staging.0).unwrap(), &staging.0, &to, None).await.map(|(item, _)| item)
        };
        assert!(restore().await.is_err());
        assert_eq!(sh(project, &["symbolic-ref", "--short", "HEAD"]), "main");
        assert_eq!(sh(project, &["status", "--porcelain"]), "", "nothing of the archive left");
        assert!(sh(project, &["branch", "--list", "feature"]).is_empty());

        std::fs::remove_file(&blocker).unwrap();
        let restored = restore().await.unwrap();
        check_checkout(Path::new(&restored.cwd), "feature");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn an_fx_session_comes_back_with_its_lock_and_index_row() {
        let root = std::env::temp_dir().join(format!("wain-archive-{}", uuid::Uuid::now_v7().simple()));
        let staging = root.join("staging");
        std::fs::create_dir_all(staging.join("agents/0/T1/blobs")).unwrap();
        std::fs::write(staging.join("agents/0/T1/log.jsonl"), "{}\n").unwrap();
        std::fs::write(staging.join("agents/0/T1/blobs/ab"), "blob").unwrap();
        let row = r#"{"op":"put","id":"T1","crc":"00"}"#.to_string();
        let part = AgentPart {
            harness: Harness::Fx,
            store: Store::Fx { index: vec![row.clone()] },
            files: vec!["T1/blobs/ab".into(), "T1/log.jsonl".into()],
        };
        let to = homes(&root.join("fresh"));
        let keep = |dir: &str, _: fn(&str) -> String| dir.to_string();
        restore_agent(0, &part, &to, &staging, &keep, "/a", "/a", &mut Undo::default()).await.unwrap();

        let v2 = to.fx.join("sessions/v2");
        assert!(v2.join("T1/lock").is_file());
        assert_eq!(std::fs::read_to_string(v2.join("T1/log.jsonl")).unwrap(), "{}\n");
        assert_eq!(std::fs::read_to_string(v2.join("index.jsonl")).unwrap(), format!("{row}\n"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&v2.join("T1/log.jsonl")), 0o600);
            assert_eq!(mode(&v2.join("T1")), 0o700);
        }
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn the_newest_baseline_and_the_head_after_it_are_kept() {
        let line = |kind: &str, key: &str, tree: &str| serde_json::json!({"payload": {"type": kind, key: tree}}).to_string();
        let log = [
            line("user_message", "baseline", "b1"),
            line("turn_completed", "head", "h1"),
            line("user_message", "baseline", "b2"),
            line("turn_completed", "head", "h2"),
            line("turn_completed", "head", "h3"),
        ]
        .join("\n");
        assert_eq!(newest_snapshots(&log), ["b2", "h3"]);
        assert!(newest_snapshots("").is_empty());
    }

    #[test]
    fn an_archive_cannot_write_outside_its_folder() {
        let mut bytes = Vec::new();
        {
            let mut tar = tar::Builder::new(flate2::write::GzEncoder::new(&mut bytes, flate2::Compression::fast()));
            let mut header = tar::Header::new_gnu();
            header.set_size(1);
            // The builder refuses `..` itself, so the name goes in raw.
            let name = b"../escape";
            header.as_old_mut().name[..name.len()].copy_from_slice(name);
            header.set_cksum();
            tar.append(&header, &b"x"[..]).unwrap();
            tar.into_inner().unwrap().finish().unwrap();
        }
        let dir = Staging::new("test-unpack").unwrap();
        let err = unpack(bytes.as_slice(), &dir.0).unwrap_err();
        assert!(err.to_string().contains("outside"), "{err:#}");
        assert!(!dir.0.parent().unwrap().join("escape").exists());
    }

    #[test]
    fn stores_are_named_as_each_cli_names_them() {
        assert_eq!(
            claude_dir("/home/user/wain/.claude/worktrees/mellow-slate-bay"),
            "-home-user-wain--claude-worktrees-mellow-slate-bay"
        );
        assert_eq!(grok_dir("/Users/a b/my_repo.x"), "%2FUsers%2Fa%20b%2Fmy_repo.x");
        assert!(safe_name("ses_01"));
        for bad in ["", ".", "..", "a/b", "a\\b"] {
            assert!(!safe_name(bad), "{bad:?}");
        }
    }

    /// An in-place restore checks a branch out in the project root, so a
    /// session running there refuses it; a settled one, or one in a worktree
    /// of the same project, does not.
    #[test]
    fn a_restore_never_checks_out_under_another_session() {
        let session = |id: &str, cwd: &str, archived: bool| -> SessionIndexItem {
            serde_json::from_value(serde_json::json!({
                "sessionId": id, "harness": "claude_code", "cwd": cwd, "projectPath": "/w/proj",
                "title": "t", "created": "c", "modified": "m", "archived": archived, "pinned": false,
            }))
            .unwrap()
        };
        let root = Path::new("/w/proj");
        let worktree = session("tree", "/w/proj/.claude/worktrees/brisk-ivory", false);
        let settled = session("settled", "/w/proj", true);
        assert_eq!(runs_in(&[worktree.clone(), settled.clone()], root), None);
        let live = session("live", "/w/proj/", false);
        assert_eq!(runs_in(&[worktree, settled, live], root), Some("live"));
    }

    #[test]
    fn a_moved_log_points_at_its_new_pictures() {
        let log = r#"{"path":"/old/a/s/p.png"} {"path":"/old/a/s2/p.png"}"#;
        assert_eq!(
            repoint(log, "/old/a/s", "/new/a/s"),
            r#"{"path":"/new/a/s/p.png"} {"path":"/old/a/s2/p.png"}"#
        );
    }
}
