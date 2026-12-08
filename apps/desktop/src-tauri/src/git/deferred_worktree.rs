//! Removes only the checkout and registration captured by a committed session delete.

use std::{
    io,
    path::{Path, PathBuf},
    time::SystemTime,
};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use tokio::fs;
use uuid::Uuid;

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct DeferredWorktree {
    project: String,
    name: String,
    #[serde(default)]
    generation: Option<Generation>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Generation {
    token: String,
    tree: FileId,
    link: Link,
    admin: PathBuf,
    admin_id: FileId,
    backlink: Link,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct FileId {
    dev: u64,
    ino: u64,
    born: Option<SystemTime>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct Link {
    id: FileId,
    modified: SystemTime,
    contents: String,
}

impl FileId {
    fn at(path: &Path, metadata: &std::fs::Metadata) -> Result<Self> {
        #[cfg(unix)]
        let (dev, ino) = {
            use std::os::unix::fs::MetadataExt;
            let _ = path;
            (metadata.dev(), metadata.ino())
        };
        #[cfg(windows)]
        let (dev, ino) =
            crate::platform::file_id(path).context("could not identify the worktree file")?;
        Ok(Self {
            dev,
            ino,
            born: metadata.created().ok(),
        })
    }

    async fn directory(path: &Path) -> Result<Option<Self>> {
        let Some(metadata) = metadata(path).await?.filter(|value| value.is_dir()) else {
            return Ok(None);
        };
        Ok(Some(Self::at(path, &metadata)?))
    }
}

impl Link {
    async fn read(path: &Path) -> Result<Option<Self>> {
        let Some(metadata) = metadata(path)
            .await?
            .filter(|value| value.is_file() && value.len() <= 16384)
        else {
            return Ok(None);
        };
        let id = FileId::at(path, &metadata)?;
        let modified = metadata.modified()?;
        let contents = fs::read_to_string(path).await?;
        let current = fs::symlink_metadata(path).await?;
        if !current.is_file()
            || FileId::at(path, &current)? != id
            || current.modified()? != modified
        {
            bail!("the worktree link changed while reading {}", path.display());
        }
        Ok(Some(Self {
            id,
            modified,
            contents,
        }))
    }
}

impl DeferredWorktree {
    /// Records both sides of Git's linked checkout before deleting the session row.
    pub(crate) async fn capture(project: &str, name: &str) -> Result<Option<Self>> {
        let tree = super::worktrees_dir(Path::new(project)).join(name);
        if !super::is_managed_worktree(Path::new(project), &tree) {
            return Ok(None);
        }
        let Some(tree_id) = FileId::directory(&tree).await? else {
            return Ok(None);
        };
        let Some(link) = Link::read(&tree.join(".git")).await? else {
            return Ok(None);
        };
        let Some(gitdir) = link.contents.trim().strip_prefix("gitdir: ") else {
            return Ok(None);
        };
        let admin = super::resolved(&tree.join(gitdir));
        let Some(common) = super::git_line(project, &["rev-parse", "--git-common-dir"]).await
        else {
            return Ok(None);
        };
        if admin.parent()
            != Some(&super::resolved(&Path::new(project).join(common)).join("worktrees"))
        {
            return Ok(None);
        }
        let Some(admin_id) = FileId::directory(&admin).await? else {
            return Ok(None);
        };
        let Some(backlink) = Link::read(&admin.join("gitdir")).await? else {
            return Ok(None);
        };
        if super::resolved(&admin.join(backlink.contents.trim()))
            != super::resolved(&tree.join(".git"))
        {
            return Ok(None);
        }
        let generation = Generation {
            token: Uuid::new_v4().to_string(),
            tree: tree_id,
            link,
            admin,
            admin_id,
            backlink,
        };
        Ok(Some(Self {
            project: project.into(),
            name: name.into(),
            generation: Some(generation),
        }))
    }

    /// Whether a current session claims this checkout, including aliases to its project path.
    pub(crate) fn claimed(&self, items: &[crate::store::SessionIndexItem]) -> bool {
        let project = super::resolved(Path::new(&self.project));
        items.iter().any(|row| {
            !row.worktree_removed
                && row.worktree_name.as_deref() == Some(&self.name)
                && super::resolved(Path::new(&row.project_path)) == project
        })
    }

    fn tree(&self) -> PathBuf {
        super::worktrees_dir(Path::new(&self.project)).join(&self.name)
    }

    fn quarantine(&self, generation: &Generation) -> Result<PathBuf> {
        let token = Uuid::parse_str(&generation.token)?;
        Ok(self.tree().with_file_name(format!(".wain-delete-{token}")))
    }

    /// Moves and verifies candidates before removing either the checkout or its registration.
    pub(crate) async fn sweep(&self, may_capture: bool) -> Result<()> {
        let Some(generation) = &self.generation else {
            return Ok(());
        };
        let tree = self.tree();
        let quarantine = self.quarantine(generation)?;
        if metadata(&quarantine).await?.is_none() {
            if !may_capture || metadata(&tree).await?.is_none() {
                return Ok(());
            }
            if let Some(reason) = super::live_lock(&tree.to_string_lossy(), &self.project).await {
                bail!("that worktree is in use by another session ({reason})");
            }
            create_private_dir(&quarantine)?;
        }
        check_private_dir(&quarantine).await?;
        let captured = quarantine.join("checkout");
        let admin = quarantine.join("registration");
        if marker(&quarantine, "restore", &generation.token).await? {
            return restore(&captured, &tree, &admin, &generation.admin).await;
        }
        if !marker(&quarantine, "verified", &generation.token).await? {
            let verified = async {
                if !may_capture || !capture(&tree, &captured).await? {
                    return Ok(false);
                }
                if FileId::directory(&captured).await?.as_ref() != Some(&generation.tree)
                    || Link::read(&captured.join(".git")).await?.as_ref() != Some(&generation.link)
                {
                    return Ok(false);
                }
                if !capture(&generation.admin, &admin).await?
                    || FileId::directory(&admin).await?.as_ref() != Some(&generation.admin_id)
                    || Link::read(&admin.join("gitdir")).await?.as_ref()
                        != Some(&generation.backlink)
                {
                    return Ok(false);
                }
                let lock = admin.join("locked");
                if metadata(&lock).await?.is_some() {
                    let lock = Link::read(&lock)
                        .await?
                        .context("could not verify the worktree lock")?;
                    if super::lock_owner_pid(&lock.contents).is_none_or(super::pid_is_alive) {
                        bail!("the worktree registration is still locked");
                    }
                }
                let items = crate::store::read_index().await?;
                Ok(!self.claimed(&items))
            }
            .await;
            if !matches!(verified, Ok(true)) {
                write_marker(&quarantine, "restore", &generation.token)?;
                restore(&captured, &tree, &admin, &generation.admin).await?;
                return verified.map(|_| ());
            }
            write_marker(&quarantine, "verified", &generation.token)?;
        }
        remove_verified(&captured, &generation.tree).await?;
        remove_verified(&admin, &generation.admin_id).await
    }

    /// Releases the private markers only after the cleanup record was acknowledged.
    pub(crate) async fn acknowledge(&self) -> Result<()> {
        let Some(generation) = &self.generation else {
            return Ok(());
        };
        let quarantine = self.quarantine(generation)?;
        if metadata(&quarantine).await?.is_none() {
            return Ok(());
        }
        check_private_dir(&quarantine).await?;
        for name in ["verified", "restore"] {
            if marker(&quarantine, name, &generation.token).await? {
                fs::remove_file(quarantine.join(name)).await?;
            }
        }
        fs::remove_dir(quarantine).await?;
        Ok(())
    }
}

#[cfg(all(test, any(feature = "serve", feature = "desktop")))]
mod tests {
    use super::*;

    async fn fixture() -> (String, PathBuf, DeferredWorktree) {
        let home = crate::store::get_home_app_dir().await.unwrap();
        let project = home.join("project");
        fs::create_dir(&project).await.unwrap();
        let project = project.to_str().unwrap().to_owned();
        super::super::run(&project, &["init", "--quiet"])
            .await
            .unwrap();
        super::super::run(
            &project,
            &[
                "-c",
                "user.name=Wain fixture",
                "-c",
                "user.email=fixture@example.test",
                "commit",
                "--quiet",
                "--allow-empty",
                "-m",
                "Fixture",
            ],
        )
        .await
        .unwrap();
        let tree = super::super::worktrees_dir(Path::new(&project)).join("fixture");
        super::super::run(
            &project,
            &[
                "worktree",
                "add",
                "--quiet",
                "-b",
                "worktree-fixture",
                tree.to_str().unwrap(),
            ],
        )
        .await
        .unwrap();
        let plan = DeferredWorktree::capture(&project, "fixture")
            .await
            .unwrap()
            .unwrap();
        (project, tree, plan)
    }

    #[test]
    fn deferred_worktree_restores_a_replacement_and_its_registration() {
        crate::tests::in_disposable_home("git::deferred_worktree::tests::deferred_worktree_restores_a_replacement_and_its_registration", async {
            let (project, tree, plan) = fixture().await;
            super::super::run(&project, &["worktree", "remove", "--force", tree.to_str().unwrap()]).await.unwrap();
            super::super::run(&project, &["worktree", "add", "--quiet", "-b", "replacement", tree.to_str().unwrap()]).await.unwrap();
            let dirty = tree.join("uncommitted.txt");
            fs::write(&dirty, "replacement work").await.unwrap();
            let registration = fs::read_to_string(tree.join(".git")).await.unwrap();

            plan.sweep(true).await.unwrap();
            // A failed cleanup acknowledgement runs the same intent again after restart.
            let replay: DeferredWorktree = serde_json::from_slice(&serde_json::to_vec(&plan).unwrap()).unwrap();
            replay.sweep(true).await.unwrap();
            replay.acknowledge().await.unwrap();

            assert_eq!(fs::read_to_string(dirty).await.unwrap(), "replacement work");
            assert_eq!(fs::read_to_string(tree.join(".git")).await.unwrap(), registration);
            let status = super::super::git(tree.to_str().unwrap(), &["status", "--porcelain"]).await.unwrap();
            assert!(status.contains("uncommitted.txt"));
        });
    }

    #[test]
    fn deferred_worktree_replays_a_quarantined_generation_without_recapturing() {
        crate::tests::in_disposable_home("git::deferred_worktree::tests::deferred_worktree_replays_a_quarantined_generation_without_recapturing", async {
            let (project, tree, plan) = fixture().await;
            let generation = plan.generation.as_ref().unwrap();
            let quarantine = plan.quarantine(generation).unwrap();
            create_private_dir(&quarantine).unwrap();
            assert!(capture(&tree, &quarantine.join("checkout")).await.unwrap());
            assert!(capture(&generation.admin, &quarantine.join("registration")).await.unwrap());
            super::super::run(&project, &["worktree", "add", "--quiet", "-b", "replacement", tree.to_str().unwrap()]).await.unwrap();
            let dirty = tree.join("uncommitted.txt");
            fs::write(&dirty, "replacement work").await.unwrap();

            let replay: DeferredWorktree = serde_json::from_slice(&serde_json::to_vec(&plan).unwrap()).unwrap();
            replay.sweep(true).await.unwrap();
            assert!(metadata(&quarantine.join("checkout")).await.unwrap().is_none());
            assert!(metadata(&quarantine.join("registration")).await.unwrap().is_none());
            assert!(marker(&quarantine, "verified", &generation.token).await.unwrap());
            replay.sweep(true).await.unwrap();
            replay.acknowledge().await.unwrap();
            assert_eq!(fs::read_to_string(dirty).await.unwrap(), "replacement work");
            assert!(super::super::git(tree.to_str().unwrap(), &["status", "--porcelain"]).await.unwrap().contains("uncommitted.txt"));
        });
    }
}

async fn metadata(path: &Path) -> Result<Option<std::fs::Metadata>> {
    match fs::symlink_metadata(path).await {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error).with_context(|| format!("could not inspect {}", path.display())),
    }
}

fn create_private_dir(path: &Path) -> Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .create(path)
        .with_context(|| format!("could not create {}", path.display()))
}

async fn check_private_dir(path: &Path) -> Result<()> {
    let metadata = fs::symlink_metadata(path).await?;
    if !metadata.is_dir() || crate::platform::mode(&metadata) & 0o077 != 0 {
        bail!("the worktree quarantine is not a private directory");
    }
    Ok(())
}

async fn marker(dir: &Path, name: &str, token: &str) -> Result<bool> {
    let Some(link) = Link::read(&dir.join(name)).await? else {
        return Ok(false);
    };
    if link.contents != token {
        bail!("the worktree quarantine marker is invalid");
    }
    Ok(true)
}

fn write_marker(dir: &Path, name: &str, token: &str) -> Result<()> {
    crate::store::write_private_atomic(&dir.join(name), token.as_bytes())?;
    Ok(())
}

async fn capture(source: &Path, destination: &Path) -> Result<bool> {
    if metadata(destination).await?.is_some() {
        return Ok(true);
    }
    match rename_exclusive(source, destination) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => {
            Err(error).with_context(|| format!("could not quarantine {}", source.display()))
        }
    }
}

async fn restore(tree: &Path, original: &Path, admin: &Path, original_admin: &Path) -> Result<()> {
    let mut result = Ok(());
    for (source, destination) in [(admin, original_admin), (tree, original)] {
        if metadata(source).await?.is_some() {
            if let Err(error) = rename_exclusive(source, destination) {
                result = Err(error).with_context(|| {
                    format!(
                        "could not restore {}; candidate preserved at {}",
                        destination.display(),
                        source.display()
                    )
                });
            }
        }
    }
    result
}

async fn remove_verified(path: &Path, expected: &FileId) -> Result<()> {
    if metadata(path).await?.is_some() {
        if FileId::directory(path).await?.as_ref() != Some(expected) {
            bail!("the quarantined directory changed: {}", path.display());
        }
        fs::remove_dir_all(path).await?;
    }
    Ok(())
}

fn rename_exclusive(source: &Path, destination: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::{ffi::CString, os::unix::ffi::OsStrExt};
        let source = CString::new(source.as_os_str().as_bytes())?;
        let destination = CString::new(destination.as_os_str().as_bytes())?;
        // SAFETY: the paths are NUL-terminated and the operation cannot overwrite a path.
        let code = unsafe {
            #[cfg(target_os = "macos")]
            {
                libc::renamex_np(source.as_ptr(), destination.as_ptr(), libc::RENAME_EXCL)
            }
            #[cfg(target_os = "linux")]
            {
                libc::renameat2(
                    libc::AT_FDCWD,
                    source.as_ptr(),
                    libc::AT_FDCWD,
                    destination.as_ptr(),
                    libc::RENAME_NOREPLACE,
                )
            }
        };
        if code == 0 {
            Ok(())
        } else {
            Err(io::Error::last_os_error())
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::MoveFileW;
        let wide = |path: &Path| {
            path.as_os_str()
                .encode_wide()
                .chain(Some(0))
                .collect::<Vec<_>>()
        };
        let (source, destination) = (wide(source), wide(destination));
        // SAFETY: MoveFileW takes two NUL-terminated paths and refuses replacement.
        if unsafe { MoveFileW(source.as_ptr(), destination.as_ptr()) } == 0 {
            Err(io::Error::last_os_error())
        } else {
            Ok(())
        }
    }
}
