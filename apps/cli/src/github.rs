//! `wain github`: a Wain Cloud machine's GitHub token, for git and `gh` alone
//! (#254). Hidden: `wain-serve` points git's credential helper and its `gh`
//! shim here, and the token lives in the server's memory, never on disk. A
//! bot's machine reaches repos one at a time (#258), so there both name the
//! repo: git through the path it sends with `useHttpPath`, `gh` through its
//! own arguments or the folder's remote.

use clap::Subcommand;
use std::io::Read;
use wain_proto::{GithubToken, Request, Response};

use crate::{send, unexpected};

#[derive(Subcommand)]
pub enum GithubCommand {
    /// Print this machine's GitHub token, minted for its one repo, or on a
    /// bot's machine for the repo named.
    Token {
        /// The repo, `owner/name`.
        #[arg(long)]
        repo: Option<String>,
        /// Read the repo off `gh`'s own arguments, given after `--`, or else
        /// this folder's GitHub remote: the `gh` shim on a bot's machine.
        #[arg(long)]
        gh: bool,
        #[arg(last = true)]
        args: Vec<String>,
    },
    /// Git's credential helper protocol: `get` answers github.com over HTTPS,
    /// `store` and `erase` do nothing.
    Credential { operation: String },
}

/// `wain github token|credential`, asked of this machine's own server alone.
pub fn run(command: GithubCommand) -> Result<(), String> {
    match command {
        GithubCommand::Token { repo, gh, args } => {
            let repo = repo.or_else(|| gh.then(|| repo_of_gh(&args).or_else(origin_repo)).flatten());
            let (token, _) = token(repo)?;
            println!("{token}");
            Ok(())
        }
        GithubCommand::Credential { operation } => {
            let mut input = String::new();
            // Read whole even where unused, so git never writes into a closed pipe.
            std::io::stdin().read_to_string(&mut input).map_err(|e| e.to_string())?;
            if operation != "get" {
                return Ok(());
            }
            match answer(&input, token) {
                Ok(out) => print!("{out}"),
                // Said and left empty, so git goes on to whatever else it has.
                Err(e) => eprintln!("wain: {e}"),
            }
            Ok(())
        }
    }
}

fn token(repo: Option<String>) -> Result<(String, u64), String> {
    match send(Request::GithubToken(GithubToken { repo }))? {
        Response::GithubToken { token, expires_at } => Ok((token, expires_at)),
        Response::Error { message } => Err(message),
        other => Err(unexpected(other)),
    }
}

/// The helper's answer to a `get`: the token for github.com over HTTPS, and
/// nothing for any other host, where `token` is never asked. The repo is the
/// path git sends where `useHttpPath` is set, as on a bot's machine.
fn answer(input: &str, token: impl FnOnce(Option<String>) -> Result<(String, u64), String>) -> Result<String, String> {
    let field = |name: &str| input.lines().take_while(|l| !l.is_empty()).find_map(|l| l.strip_prefix(name)?.strip_prefix('='));
    if field("protocol") != Some("https") || field("host") != Some("github.com") {
        return Ok(String::new());
    }
    let (token, expires_at) = token(field("path").and_then(slug))?;
    // The expiry lets git 2.41+ drop a cached copy before GitHub would.
    Ok(format!("username=x-access-token\npassword={token}\npassword_expiry_utc={expires_at}\n"))
}

/// `owner/name` out of a repo as people and tools write it: bare, as a
/// github.com URL or SSH address, with or without `.git`, or a deeper path
/// under one (`/pull/1`). `None` for anything else, another host included.
fn slug(text: &str) -> Option<String> {
    let text = text.trim();
    let path = ["https://github.com/", "http://github.com/", "git@github.com:", "ssh://git@github.com/", "github.com/"]
        .iter()
        .find_map(|prefix| text.strip_prefix(prefix))
        .unwrap_or(if text.contains("://") || text.contains('@') { "" } else { text });
    let mut parts = path.trim_start_matches('/').split('/');
    let (owner, name) = (parts.next()?, parts.next()?.trim_end_matches(".git"));
    let ok = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b));
    (ok(owner) && ok(name) && !owner.starts_with('.') && name != "." && name != "..").then(|| format!("{owner}/{name}"))
}

/// The repo a `gh` run is about, off its own arguments: `--repo`/`-R`, the
/// repo a `gh repo <verb>` names, `gh api repos/<owner>/<name>/…`, or a
/// github.com URL anywhere in them.
fn repo_of_gh(args: &[String]) -> Option<String> {
    let mut it = args.iter().peekable();
    while let Some(arg) = it.next() {
        let value = match arg.as_str() {
            "-R" | "--repo" => it.peek().map(|v| v.as_str()),
            a => a.strip_prefix("--repo=").or_else(|| a.strip_prefix("-R").filter(|v| !v.is_empty())),
        };
        if let Some(repo) = value.and_then(slug) {
            return Some(repo);
        }
    }
    let positional: Vec<&str> = args.iter().map(String::as_str).filter(|a| !a.starts_with('-')).collect();
    match positional.as_slice() {
        ["repo", _verb, repo, ..] => {
            if let Some(repo) = slug(repo) {
                return Some(repo);
            }
        }
        // Any positional after `api`, since a flag's value (`-X POST`) reads as one too.
        ["api", rest @ ..] => {
            if let Some(repo) = rest.iter().find_map(|p| p.trim_start_matches('/').strip_prefix("repos/").and_then(slug)) {
                return Some(repo);
            }
        }
        _ => {}
    }
    args.iter().filter(|a| a.contains("github.com")).find_map(|a| slug(a))
}

/// This folder's `origin`, where it is on GitHub: what `gh` itself would pick.
fn origin_repo() -> Option<String> {
    let out = std::process::Command::new("git")
        .args(["remote", "get-url", "origin"])
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string()).and_then(|url| slug(&url))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_github_over_https_alone() {
        let got = answer("protocol=https\nhost=github.com\npath=acme/app.git\n", |repo| {
            assert_eq!(repo.as_deref(), Some("acme/app"), "the path names the repo");
            Ok(("ghs_x".into(), 1700000000))
        });
        assert_eq!(got.unwrap(), "username=x-access-token\npassword=ghs_x\npassword_expiry_utc=1700000000\n");
        for other in [
            "protocol=https\nhost=gitlab.com\n",
            "protocol=http\nhost=github.com\n",
            "protocol=https\nhost=github.com.evil.example\n",
            "protocol=https\nhost=github.com:8443\n",
            "protocol=https\n\nhost=github.com\n",
            "",
        ] {
            let asked = std::cell::Cell::new(false);
            let got = answer(other, |_| {
                asked.set(true);
                Ok(("ghs_x".into(), 0))
            });
            assert_eq!(got.unwrap(), "", "{other:?}");
            assert!(!asked.get(), "asked the server for {other:?}");
        }
    }

    #[test]
    fn a_refusal_is_passed_on() {
        let got = answer("protocol=https\nhost=github.com\n", |repo| {
            assert_eq!(repo, None, "no path, no repo: a task's machine");
            Err("Lost access to acme/app: you can't push to it any more.".into())
        });
        assert_eq!(got.unwrap_err(), "Lost access to acme/app: you can't push to it any more.");
    }

    #[test]
    fn a_repo_reads_however_it_is_written() {
        for (text, want) in [
            ("acme/app", Some("acme/app")),
            ("acme/app.git", Some("acme/app")),
            ("https://github.com/acme/app", Some("acme/app")),
            ("https://github.com/acme/app.git", Some("acme/app")),
            ("https://github.com/acme/app/pull/12", Some("acme/app")),
            ("git@github.com:acme/app.git", Some("acme/app")),
            ("github.com/acme/app", Some("acme/app")),
            ("https://gitlab.com/acme/app", None),
            ("git@gitlab.com:acme/app.git", None),
            ("acme", None),
            ("acme/..", None),
            ("ac me/app", None),
        ] {
            assert_eq!(slug(text).as_deref(), want, "{text:?}");
        }
    }

    #[test]
    fn gh_names_its_repo_in_its_arguments() {
        let args = |line: &str| line.split(' ').map(str::to_string).collect::<Vec<_>>();
        for (line, want) in [
            ("pr list -R acme/app", Some("acme/app")),
            ("pr list --repo acme/app", Some("acme/app")),
            ("pr list --repo=acme/app --state open", Some("acme/app")),
            ("issue view 3 -Racme/app", Some("acme/app")),
            ("repo clone acme/app", Some("acme/app")),
            ("repo view https://github.com/acme/app", Some("acme/app")),
            ("api repos/acme/app/pulls", Some("acme/app")),
            ("api /repos/acme/app", Some("acme/app")),
            ("api -X POST repos/acme/app/issues", Some("acme/app")),
            ("api --method PATCH repos/acme/app/pulls/3", Some("acme/app")),
            ("pr view https://github.com/acme/app/pull/4", Some("acme/app")),
            ("pr list", None),
            ("api user", None),
        ] {
            assert_eq!(repo_of_gh(&args(line)).as_deref(), want, "{line:?}");
        }
    }
}
