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

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct DeferredWorktree {
    project: String,
    name: String,
    #[serde(default)]
    generation: Option<Generation>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Generation {
    token: String,
    tree: FileId,
    link: Link,
    admin: PathBuf,
    admin_id: FileId,
    backlink: Link,
    #[serde(default)]
    quarantine: Option<Quarantine>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Quarantine {
    checkout: PathBuf,
    registration: PathBuf,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct FileId {
    dev: u64,
    ino: u64,
    born: Option<SystemTime>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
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

pub(crate) struct WorktreeStage<'a> {
    project: &'a str,
    name: &'a str,
    dir: Option<PathBuf>,
    checkout: String,
    lock: Option<String>,
    acquired: Option<Generation>,
}

impl<'a> WorktreeStage<'a> {
    /// Gives Git a private location where the final path cannot be substituted.
    pub(crate) async fn new(project: &'a str, name: &'a str) -> Result<Self> {
        Self::prepare(project, name, true).await
    }

    /// Lets checkout hooks work at the final path, including hooks that initialize submodules.
    pub(crate) async fn for_create(project: &'a str, name: &'a str) -> Result<Self> {
        let hook =
            super::git_line(project, &["rev-parse", "--git-path", "hooks/post-checkout"]).await;
        let hook = match hook {
            Some(path) => match fs::metadata(Path::new(project).join(path)).await {
                Ok(meta) => {
                    meta.is_file() && (cfg!(windows) || crate::platform::mode(&meta) & 0o111 != 0)
                }
                Err(error) => error.kind() != io::ErrorKind::NotFound,
            },
            None => true,
        };
        let recurses =
            super::git_line(project, &["config", "--bool", "--get", "submodule.recurse"])
                .await
                .as_deref()
                == Some("true");
        Self::prepare(project, name, !(hook || recurses)).await
    }

    async fn prepare(project: &'a str, name: &'a str, staged: bool) -> Result<Self> {
        let parent = super::worktrees_dir(Path::new(project));
        let target = parent.join(name);
        if !super::is_managed_worktree(Path::new(project), &target) {
            bail!("invalid managed worktree name");
        }
        if metadata(&target).await?.is_some() {
            bail!("{} is already there", target.display());
        }
        fs::create_dir_all(&parent).await?;
        let dir = if staged {
            let dir = parent.join(format!(".wain-create-{}", Uuid::new_v4()));
            create_private_dir(&dir)?;
            Some(dir)
        } else {
            None
        };
        let checkout = dir
            .as_ref()
            .map_or(target, |dir| dir.join(name))
            .to_string_lossy()
            .into_owned();
        Ok(Self {
            project,
            name,
            dir,
            checkout,
            lock: None,
            acquired: None,
        })
    }

    pub(crate) fn path(&self) -> &str {
        &self.checkout
    }

    /// Asks Git itself to attest which registration it created for this checkout.
    pub(crate) async fn add(
        &mut self,
        config: &[&str],
        options: &[&str],
        start: &str,
    ) -> Result<()> {
        let reason = format!("Wain checkout {}", Uuid::new_v4());
        let mut args = config.to_vec();
        args.extend(["worktree", "add"]);
        if self.dir.is_some() {
            args.extend(["--lock", "--reason", &reason]);
        }
        args.extend(options);
        args.extend(["--end-of-options", &self.checkout, start]);
        if self.dir.is_none() {
            return super::run(self.project, &args).await;
        }
        match super::exec(self.project, &[("LC_ALL", "C")], &args).await {
            Ok(_) => self.lock = Some(reason),
            Err(error) if error.to_string().contains("unknown option `reason'") => {
                args.drain(config.len() + 2..config.len() + 5);
                super::run(self.project, &args).await?;
            }
            Err(error) => return Err(error),
        }
        self.acquired = Some(self.inspect().await?);
        Ok(())
    }

    async fn inspect(&self) -> Result<Generation> {
        let stage =
            DeferredWorktree::capture_at(self.project, self.name, Path::new(&self.checkout), None)
                .await?
                .and_then(|tree| tree.generation)
                .context("could not verify the staged Git worktree")?;
        if let Some(reason) = &self.lock {
            let lock = Link::read(&stage.admin.join("locked")).await?;
            if lock.is_none_or(|link| link.contents.trim() != reason) {
                bail!(
                    "Git could not confirm ownership of the staged worktree at {}",
                    self.checkout
                );
            }
        }
        if let Some(acquired) = &self.acquired {
            if !acquired.same_checkout(&stage)
                || acquired.link != stage.link
                || acquired.backlink != stage.backlink
            {
                bail!("the staged worktree or its Git registration changed");
            }
        }
        Ok(stage)
    }

    /// Revalidates the checkout and Git lock before archive restore writes files.
    pub(crate) async fn verified_restore_path(&self) -> Result<&Path> {
        if self.lock.is_none() || !self.inspect().await?.has_birth_identity() {
            bail!(
                "could not verify ownership before restoring files at {}",
                self.checkout
            );
        }
        Ok(Path::new(&self.checkout))
    }

    /// Carries the staged directory and registration identities across Git's move.
    pub(crate) async fn publish(self) -> Result<Option<DeferredWorktree>> {
        if self.dir.is_none() {
            return Ok(None);
        }
        let target = super::worktrees_dir(Path::new(self.project)).join(self.name);
        let staged = Path::new(&self.checkout);
        let before = self.inspect().await?;
        if metadata(&target).await?.is_some() {
            bail!(
                "{} is already there; new checkout kept at {}",
                target.display(),
                staged.display()
            );
        }
        if self.lock.is_some() {
            super::run(self.project, &["worktree", "unlock", &self.checkout]).await?;
        }
        super::run(
            self.project,
            &[
                "worktree",
                "move",
                &self.checkout,
                &target.to_string_lossy(),
            ],
        )
        .await
        .with_context(|| format!("could not publish worktree at {}", staged.display()))?;
        let published = DeferredWorktree::capture_at(self.project, self.name, &target, None)
            .await?
            .context("the published worktree could not be verified")?;
        let after = published
            .generation
            .as_ref()
            .context("the published worktree has no generation")?;
        if !before.same_checkout(after) {
            bail!("the worktree or its Git registration changed during creation");
        }
        Ok((self.lock.is_some() && after.has_birth_identity()).then_some(published))
    }
}

impl Drop for WorktreeStage<'_> {
    fn drop(&mut self) {
        // Failed publication can leave a valid staged checkout with user data.
        if let Some(dir) = &self.dir {
            let _ = std::fs::remove_dir(dir);
        }
    }
}

impl Generation {
    fn same_checkout(&self, other: &Self) -> bool {
        self.tree == other.tree && self.admin_id == other.admin_id && self.admin == other.admin
    }

    fn has_birth_identity(&self) -> bool {
        [&self.tree, &self.link.id, &self.admin_id, &self.backlink.id]
            .iter()
            .all(|id| id.born.is_some())
    }
}

impl DeferredWorktree {
    /// Accepts a Claude checkout only when its fresh Git lock names our launch.
    pub(crate) async fn capture_claude(
        project: &str,
        name: &str,
        pid: u32,
        launched: SystemTime,
    ) -> Result<Option<Self>> {
        let tree = super::worktrees_dir(Path::new(project)).join(name);
        if !super::is_managed_worktree(Path::new(project), &tree) {
            return Ok(None);
        }
        Self::capture_at(project, name, &tree, Some((pid, launched))).await
    }

    async fn capture_at(
        project: &str,
        name: &str,
        tree: &Path,
        claude: Option<(u32, SystemTime)>,
    ) -> Result<Option<Self>> {
        let Some(tree_id) = FileId::directory(tree).await? else {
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
        let common = super::resolved(&Path::new(project).join(common));
        let registrations = super::resolved(&common.join("worktrees"));
        if admin.parent() != Some(registrations.as_path()) {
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
        let artifacts = [&tree_id, &link.id, &admin_id, &backlink.id];
        if let Some((pid, launched)) = claude {
            let Some(lock) = Link::read(&admin.join("locked")).await? else {
                return Ok(None);
            };
            let reason = format!("claude session {name} (pid {pid} start ");
            let fresh = artifacts
                .into_iter()
                .chain([&lock.id])
                .all(|file| file.born.is_some_and(|born| born >= launched));
            if !lock.contents.starts_with(&reason) || !fresh {
                return Ok(None);
            }
        }
        if FileId::directory(tree).await?.as_ref() != Some(&tree_id)
            || Link::read(&tree.join(".git")).await?.as_ref() != Some(&link)
            || FileId::directory(&admin).await?.as_ref() != Some(&admin_id)
            || Link::read(&admin.join("gitdir")).await?.as_ref() != Some(&backlink)
        {
            return Ok(None);
        }
        let token = Uuid::new_v4().to_string();
        let checkout_parent = super::resolved(tree.parent().context("the checkout has no parent")?);
        let Some(checkout_parent_id) = FileId::directory(&checkout_parent).await? else {
            return Ok(None);
        };
        let Some(registrations_id) = FileId::directory(&registrations).await? else {
            return Ok(None);
        };
        if checkout_parent_id.dev != tree_id.dev || registrations_id.dev != admin_id.dev {
            return Ok(None);
        }
        let registration_parent = if FileId::directory(&common)
            .await?
            .is_some_and(|id| id.dev == admin_id.dev)
        {
            common
        } else {
            registrations
        };
        let quarantine = Quarantine {
            checkout: checkout_parent.join(format!(".wain-delete-{token}")),
            registration: registration_parent.join(format!(".wain-delete-admin-{token}")),
        };
        let generation = Generation {
            token,
            tree: tree_id,
            link,
            admin,
            admin_id,
            backlink,
            quarantine: Some(quarantine),
        };
        Ok(Some(Self {
            project: project.into(),
            name: name.into(),
            generation: Some(generation),
        }))
    }

    pub(crate) fn belongs_to(&self, row: &crate::store::SessionIndexItem) -> bool {
        !row.worktree_removed
            && row.worktree_name.as_deref() == Some(&self.name)
            && row.project_path == self.project
            && self.generation.is_some()
    }

    /// Answers whether rollback removed the captured, unclaimed checkout.
    pub(crate) async fn discard(&self) -> Result<bool> {
        self.sweep(true).await?;
        let removed = match &self.generation {
            Some(generation) => {
                marker(
                    &self.quarantine(generation)?.checkout,
                    "verified",
                    &generation.token,
                )
                .await?
            }
            None => false,
        };
        self.acknowledge().await?;
        Ok(removed)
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

    fn quarantine(&self, generation: &Generation) -> Result<Quarantine> {
        let token = Uuid::parse_str(&generation.token)?;
        Ok(generation.quarantine.clone().unwrap_or_else(|| {
            let checkout = self.tree().with_file_name(format!(".wain-delete-{token}"));
            Quarantine {
                registration: checkout.clone(),
                checkout,
            }
        }))
    }

    /// Moves and verifies candidates before removing either the checkout or its registration.
    pub(crate) async fn sweep(&self, may_capture: bool) -> Result<()> {
        let Some(generation) = &self.generation else {
            return Ok(());
        };
        let tree = self.tree();
        let quarantine = self.quarantine(generation)?;
        if generation.quarantine.is_some() {
            for (path, expected) in [
                (&quarantine.checkout, &generation.tree),
                (&quarantine.registration, &generation.admin_id),
            ] {
                let parent = path.parent().context("the quarantine has no parent")?;
                if FileId::directory(parent)
                    .await?
                    .is_none_or(|id| id.dev != expected.dev)
                {
                    bail!(
                        "the worktree filesystem is unavailable at {}",
                        parent.display()
                    );
                }
            }
        }
        if metadata(&quarantine.checkout).await?.is_none() {
            if !may_capture
                || FileId::directory(&tree).await?.as_ref() != Some(&generation.tree)
                || Link::read(&tree.join(".git")).await?.as_ref() != Some(&generation.link)
                || FileId::directory(&generation.admin).await?.as_ref()
                    != Some(&generation.admin_id)
                || Link::read(&generation.admin.join("gitdir")).await?.as_ref()
                    != Some(&generation.backlink)
            {
                return Ok(());
            }
            if let Some(reason) = super::live_lock(&tree.to_string_lossy(), &self.project).await {
                bail!("that worktree is in use by another session ({reason})");
            }
            create_private_dir(&quarantine.checkout)?;
        }
        check_private_dir(&quarantine.checkout).await?;
        let captured = quarantine.checkout.join("checkout");
        let admin = quarantine.registration.join("registration");
        if metadata(&quarantine.registration).await?.is_some() {
            check_private_dir(&quarantine.registration).await?;
        }
        if marker(&quarantine.checkout, "restore", &generation.token).await? {
            return restore(&captured, &tree, &admin, &generation.admin).await;
        }
        if marker(&quarantine.checkout, "retry", &generation.token).await? {
            restore(&captured, &tree, &admin, &generation.admin).await?;
            fs::remove_file(quarantine.checkout.join("retry")).await?;
        }
        if !marker(&quarantine.checkout, "verified", &generation.token).await? {
            let verified = async {
                if !may_capture || !capture(&tree, &captured).await? {
                    return Ok(false);
                }
                if FileId::directory(&captured).await?.as_ref() != Some(&generation.tree)
                    || Link::read(&captured.join(".git")).await?.as_ref() != Some(&generation.link)
                {
                    return Ok(false);
                }
                if metadata(&quarantine.registration).await?.is_none() {
                    create_private_dir(&quarantine.registration)?;
                }
                if quarantine.registration.parent() == generation.admin.parent()
                    && !marker(&quarantine.registration, "locked", &generation.token).await?
                {
                    // Git prune must leave a quarantine inside its worktrees directory alone.
                    write_marker(&quarantine.registration, "locked", &generation.token)?;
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
                let next = if verified.is_err() {
                    "retry"
                } else {
                    "restore"
                };
                write_marker(&quarantine.checkout, next, &generation.token)?;
                restore(&captured, &tree, &admin, &generation.admin).await?;
                return verified.map(|_| ());
            }
            write_marker(&quarantine.checkout, "verified", &generation.token)?;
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
        if quarantine.checkout != quarantine.registration
            && metadata(&quarantine.registration).await?.is_some()
        {
            check_private_dir(&quarantine.registration).await?;
            if quarantine.registration.parent() == generation.admin.parent()
                && marker(&quarantine.registration, "locked", &generation.token).await?
            {
                fs::remove_file(quarantine.registration.join("locked")).await?;
            }
            fs::remove_dir(&quarantine.registration).await?;
        }
        if metadata(&quarantine.checkout).await?.is_none() {
            return Ok(());
        }
        check_private_dir(&quarantine.checkout).await?;
        for name in ["verified", "restore"] {
            if marker(&quarantine.checkout, name, &generation.token).await? {
                fs::remove_file(quarantine.checkout.join(name)).await?;
            }
        }
        fs::remove_dir(quarantine.checkout).await?;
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
        let (_, plan) = super::super::create_worktree(&project, "fixture", "HEAD")
            .await
            .unwrap();
        let plan = plan.unwrap();
        (project, tree, plan)
    }

    #[test]
    fn publishing_preserves_a_checkout_installed_during_creation() {
        crate::tests::in_disposable_home("git::deferred_worktree::tests::publishing_preserves_a_checkout_installed_during_creation", async {
            let (project, _, _) = fixture().await;
            let mut stage = WorktreeStage::new(&project, "selected").await.unwrap();
            stage.add(&[], &["--quiet", "-b", "staged"], "HEAD").await.unwrap();
            let staged = PathBuf::from(stage.path());
            let final_path = super::super::worktrees_dir(Path::new(&project)).join("selected");
            super::super::run(&project, &["worktree", "add", "--quiet", "-b", "replacement", final_path.to_str().unwrap()]).await.unwrap();
            let registration = fs::read_to_string(final_path.join(".git")).await.unwrap();
            let dirty = final_path.join("uncommitted.txt");
            fs::write(&dirty, "replacement work").await.unwrap();

            assert!(stage.publish().await.unwrap_err().to_string().contains("is already there"));
            assert!(staged.join(".git").is_file());
            assert_eq!(fs::read_to_string(dirty).await.unwrap(), "replacement work");
            assert_eq!(fs::read_to_string(final_path.join(".git")).await.unwrap(), registration);
            assert_eq!(super::super::current_branch(final_path.to_str().unwrap()).await.as_deref(), Some("replacement"));
        });
    }

    #[test]
    fn publishing_requires_the_lock_from_the_git_add_operation() {
        crate::tests::in_disposable_home("git::deferred_worktree::tests::publishing_requires_the_lock_from_the_git_add_operation", async {
            let (project, _, _) = fixture().await;
            let mut stage = WorktreeStage::new(&project, "selected").await.unwrap();
            stage.add(&[], &["--quiet", "-b", "staged"], "HEAD").await.unwrap();
            let staged = PathBuf::from(stage.path());
            super::super::run(&project, &["worktree", "remove", "-f", "-f", stage.path()]).await.unwrap();
            super::super::run(&project, &["worktree", "add", "--quiet", "-b", "replacement", stage.path()]).await.unwrap();
            let registration = fs::read_to_string(staged.join(".git")).await.unwrap();

            assert!(stage.verified_restore_path().await.unwrap_err().to_string().contains("Git could not confirm ownership"));
            assert!(stage.publish().await.unwrap_err().to_string().contains("Git could not confirm ownership"));
            assert_eq!(fs::read_to_string(staged.join(".git")).await.unwrap(), registration);
            assert!(!super::super::worktrees_dir(Path::new(&project)).join("selected").exists());
        });
    }

    #[test]
    fn a_replacement_before_delete_never_becomes_owned() {
        crate::tests::in_disposable_home(
            "git::deferred_worktree::tests::a_replacement_before_delete_never_becomes_owned",
            async {
                let (project, tree, owned) = fixture().await;
                let mut row = crate::tests::session_row("owned", tree.to_str().unwrap(), None);
                row.project_path.clone_from(&project);
                row.worktree_name = Some("fixture".into());
                row.bind_worktree(&owned);
                crate::store::append_session_index_item(row.clone())
                    .await
                    .unwrap();
                let mut legacy = row;
                legacy.session_id = "legacy".into();
                legacy.clear_worktree_owner();

                super::super::run(
                    &project,
                    &["worktree", "remove", "--force", tree.to_str().unwrap()],
                )
                .await
                .unwrap();
                super::super::run(
                    &project,
                    &[
                        "worktree",
                        "add",
                        "--quiet",
                        "-b",
                        "replacement",
                        tree.to_str().unwrap(),
                    ],
                )
                .await
                .unwrap();
                let dirty = tree.join("uncommitted.txt");
                fs::write(&dirty, "replacement work").await.unwrap();
                let registration = fs::read_to_string(tree.join(".git")).await.unwrap();

                let plan = crate::store::prepare_delete("owned", false, None)
                    .await
                    .unwrap()
                    .unwrap();
                crate::store::commit_delete("owned", &plan).await.unwrap();
                let job = crate::store::delete_cleanups()
                    .await
                    .unwrap()
                    .pop()
                    .unwrap();
                let replay = job.worktree.unwrap();
                assert_eq!(
                    replay.generation.as_ref().unwrap().tree.ino,
                    owned.generation.as_ref().unwrap().tree.ino
                );
                replay.sweep(true).await.unwrap();
                replay.acknowledge().await.unwrap();

                assert_eq!(fs::read_to_string(dirty).await.unwrap(), "replacement work");
                assert_eq!(
                    fs::read_to_string(tree.join(".git")).await.unwrap(),
                    registration
                );
                let status = super::super::git(tree.to_str().unwrap(), &["status", "--porcelain"])
                    .await
                    .unwrap();
                assert!(status.contains("uncommitted.txt"));

                crate::store::append_session_index_item(legacy)
                    .await
                    .unwrap();
                let plan = crate::store::prepare_delete("legacy", false, None)
                    .await
                    .unwrap()
                    .unwrap();
                crate::store::commit_delete("legacy", &plan).await.unwrap();
                let jobs = crate::store::delete_cleanups().await.unwrap();
                assert!(jobs
                    .iter()
                    .any(|job| job.target.id == "legacy" && job.worktree.is_none()));
            },
        );
    }

    #[test]
    fn deferred_worktree_replays_a_quarantined_generation_without_recapturing() {
        crate::tests::in_disposable_home("git::deferred_worktree::tests::deferred_worktree_replays_a_quarantined_generation_without_recapturing", async {
            let (project, tree, plan) = fixture().await;
            let generation = plan.generation.as_ref().unwrap();
            let quarantine = plan.quarantine(generation).unwrap();
            create_private_dir(&quarantine.checkout).unwrap();
            create_private_dir(&quarantine.registration).unwrap();
            assert!(capture(&tree, &quarantine.checkout.join("checkout")).await.unwrap());
            assert!(capture(&generation.admin, &quarantine.registration.join("registration")).await.unwrap());
            super::super::run(&project, &["worktree", "add", "--quiet", "-b", "replacement", tree.to_str().unwrap()]).await.unwrap();
            let dirty = tree.join("uncommitted.txt");
            fs::write(&dirty, "replacement work").await.unwrap();

            let replay: DeferredWorktree = serde_json::from_slice(&serde_json::to_vec(&plan).unwrap()).unwrap();
            replay.sweep(true).await.unwrap();
            assert!(metadata(&quarantine.checkout.join("checkout")).await.unwrap().is_none());
            assert!(metadata(&quarantine.registration.join("registration")).await.unwrap().is_none());
            assert!(marker(&quarantine.checkout, "verified", &generation.token).await.unwrap());
            replay.sweep(true).await.unwrap();
            replay.acknowledge().await.unwrap();
            assert!(metadata(&quarantine.checkout).await.unwrap().is_none());
            assert!(metadata(&quarantine.registration).await.unwrap().is_none());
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
