//! Settings → Cloud as every client reads it (#254): the reader's Wain orgs,
//! each org's GitHub card and its Cloud projects (#259), asked of wainhq.com
//! with this server's own app sign-in. A phone holds no Wain account, so it sees what the desktop sees by
//! asking here. The site's answers pass through whole; `cloud_orgs` adds the
//! pages a client opens in the browser, so none of them names the site.

use std::time::Duration;

use serde_json::{json, Value};

/// The card reads every owner's install from GitHub, so it can take a while.
const TIMEOUT: Duration = Duration::from_secs(20);
/// Adding a project and Detect again read up to 80 of the repo's files, and
/// Build base starts a machine, all before they answer.
const SLOW: Duration = Duration::from_secs(60);

/// What every command but `cloud_orgs` answers while the server holds no
/// sign-in. Clients match on it, so keep it word for word.
pub const SIGNED_OUT: &str = "Sign in to Wain first.";

/// The site's own sentence where it sent one, else one for the status.
fn refusal(status: u16, body: &Value) -> String {
    match (status, body["message"].as_str()) {
        (_, Some(message)) => message.into(),
        (401, None) => SIGNED_OUT.into(),
        // A bare 404: no GitHub App on the site, or Cloud isn't open to the account.
        (404, None) => "Wain Cloud can't reach GitHub on this site yet.".into(),
        (500.., None) => format!("wainhq.com isn't answering right now ({status})."),
        _ => format!("wainhq.com answered {status}."),
    }
}

async fn call(
    held: &crate::wain_account::Held,
    method: reqwest::Method,
    path: &str,
    body: Option<&Value>,
    timeout: Duration,
) -> Result<Value, (u16, String)> {
    let mut request = crate::http().request(method, format!("{}{path}", held.site)).bearer_auth(&held.token).timeout(timeout);
    if let Some(body) = body {
        request = request.json(body);
    }
    let answer = request.send().await.map_err(|_| (0, "Couldn't reach wainhq.com.".to_string()))?;
    let status = answer.status().as_u16();
    let body: Value = answer.json().await.unwrap_or(Value::Null);
    if (200..300).contains(&status) {
        Ok(body)
    } else {
        Err((status, refusal(status, &body)))
    }
}

/// Whether `id`, one the site minted, can only name itself in a path.
fn plain_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// One call to an org's routes, `area` being `github`, `projects` or `billing`, refused
/// before it leaves where the org id could reach another path.
async fn org_call(org: &str, area: &str, method: reqwest::Method, rest: &str, body: Option<Value>, timeout: Duration) -> Result<Value, String> {
    if !plain_id(org) {
        return Err("No such organization.".into());
    }
    let held = crate::wain_account::held().await.ok_or(SIGNED_OUT)?;
    call(&held, method, &format!("/api/app/cloud/orgs/{org}/{area}{rest}"), body.as_ref(), timeout).await.map_err(|(_, e)| e)
}

async fn github_call(org: &str, method: reqwest::Method, rest: &str) -> Result<Value, String> {
    org_call(org, "github", method, rest, None, TIMEOUT).await
}

fn project_path(id: &str) -> Result<String, String> {
    if plain_id(id) {
        Ok(format!("/{id}"))
    } else {
        Err("No such project.".into())
    }
}

fn owner_path(owner: i64) -> Result<String, String> {
    if owner > 0 {
        Ok(format!("/{owner}"))
    } else {
        Err("No such GitHub account.".into())
    }
}

/// `cloud_orgs`: whether this server is signed in, the reader's orgs
/// (`{id, name, slug, manage}`), and the pages behind Create organization and
/// Link GitHub. Signed out, or a sign-in the site no longer takes, answers
/// `signedIn: false` so a client can draw its own state; `open: false` says
/// Cloud isn't here for this account.
pub async fn orgs() -> Result<Value, String> {
    let held = crate::wain_account::held().await;
    let site = held.as_ref().map_or_else(crate::org_link::site, |h| h.site.clone());
    // A bare 404: no GitHub App on the site, or Cloud isn't open to this
    // account yet (`WAIN_CLOUD_ACCOUNTS`); either way there is nothing to show.
    let mut open = true;
    let orgs = match &held {
        None => None,
        Some(held) => match call(held, reqwest::Method::GET, "/api/app/cloud/orgs", None, TIMEOUT).await {
            Ok(body) => Some(body["orgs"].clone()),
            Err((401, _)) => None,
            Err((404, _)) => {
                open = false;
                Some(json!([]))
            }
            Err((_, e)) => return Err(e),
        },
    };
    Ok(json!({
        "signedIn": orgs.is_some(),
        "open": open,
        "orgs": orgs.filter(Value::is_array).unwrap_or_else(|| json!([])),
        "siteUrl": site,
        "createOrgUrl": format!("{site}/app/new"),
        "linkGithubUrl": format!("{site}/app/link-github"),
    }))
}

/// `cloud_github {org}`: the GitHub card, `{account, canManage, owners}`.
pub async fn github(org: String) -> Result<Value, String> {
    github_call(&org, reqwest::Method::GET, "").await
}

/// `cloud_billing {org}`: the plan and usage cards (#255), the site's summary
/// whole: plan, month, included time used, credit, balance, warning, the
/// 30-day clock and the month's usage. Buying stays on the website.
pub async fn billing(org: String) -> Result<Value, String> {
    org_call(&org, "billing", reqwest::Method::GET, "", None, TIMEOUT).await
}

/// `cloud_github_connect {org}`: `{url}`, GitHub's install page, which the
/// client opens in the browser.
pub async fn connect(org: String) -> Result<Value, String> {
    github_call(&org, reqwest::Method::POST, "/connect").await
}

/// `cloud_github_disconnect {org, owner}`: `{removed}`. The app stays
/// installed on GitHub.
pub async fn disconnect(org: String, owner: i64) -> Result<Value, String> {
    github_call(&org, reqwest::Method::DELETE, &owner_path(owner)?).await
}

/// `cloud_github_repos {org, owner}`: `{selection, repos: [{id, fullName, private}]}`.
pub async fn repos(org: String, owner: i64) -> Result<Value, String> {
    github_call(&org, reqwest::Method::GET, &format!("{}/repos", owner_path(owner)?)).await
}

/// `cloud_projects {org}`: Settings → Cloud → Projects, `{projects: [{id,
/// repo, state, builtAt, step}]}`.
pub async fn projects(org: String) -> Result<Value, String> {
    org_call(&org, "projects", reqwest::Method::GET, "", None, TIMEOUT).await
}

/// `cloud_project_add {org, repo}`: Add project, one of the org's connected
/// repos, read from GitHub before it answers `{project}`.
pub async fn add_project(org: String, repo: String) -> Result<Value, String> {
    org_call(&org, "projects", reqwest::Method::POST, "", Some(json!({ "repo": repo })), SLOW).await
}

/// `cloud_project {org, id}`: `{project}`, its setup, state, base, newest
/// build with its steps and logs, and activity. Env comes as names alone.
pub async fn project(org: String, id: String) -> Result<Value, String> {
    org_call(&org, "projects", reqwest::Method::GET, &project_path(&id)?, None, TIMEOUT).await
}

/// `cloud_project_save {org, id, changes}`: saves the parts `changes` names
/// (`env`, `runtime`, `install`, `apps`), as the site reads them.
pub async fn save_project(org: String, id: String, changes: Value) -> Result<Value, String> {
    if !changes.is_object() {
        return Err("Nothing to save.".into());
    }
    org_call(&org, "projects", reqwest::Method::PATCH, &project_path(&id)?, Some(changes), TIMEOUT).await
}

/// `cloud_project_remove {org, id}`: Remove project, its setup and base.
pub async fn remove_project(org: String, id: String) -> Result<Value, String> {
    org_call(&org, "projects", reqwest::Method::DELETE, &project_path(&id)?, None, SLOW).await
}

/// `cloud_project_detect {org, id, apply?}`: Detect again, `{changes, kept,
/// project}`; `apply` is `true` or the parts to write.
pub async fn detect_project(org: String, id: String, apply: Option<Value>) -> Result<Value, String> {
    let rest = format!("{}/detect", project_path(&id)?);
    org_call(&org, "projects", reqwest::Method::POST, &rest, Some(json!({ "apply": apply })), SLOW).await
}

/// `cloud_project_reveal {org, id, name}`: one env value, `{name, value}`,
/// which the site logs before it answers. Never logged here.
pub async fn reveal_env(org: String, id: String, name: String) -> Result<Value, String> {
    let rest = format!("{}/reveal", project_path(&id)?);
    org_call(&org, "projects", reqwest::Method::POST, &rest, Some(json!({ "name": name })), TIMEOUT).await
}

/// `cloud_project_build {org, id}`: Build base or Rebuild, `{project}`.
pub async fn build_project(org: String, id: String) -> Result<Value, String> {
    let rest = format!("{}/build", project_path(&id)?);
    org_call(&org, "projects", reqwest::Method::POST, &rest, None, SLOW).await
}

/// `cloud_project_cancel {org, id}`: Cancel, `{project}`; the build's machine goes.
pub async fn cancel_build(org: String, id: String) -> Result<Value, String> {
    let rest = format!("{}/build", project_path(&id)?);
    org_call(&org, "projects", reqwest::Method::DELETE, &rest, None, SLOW).await
}

/// Whether `repo` is an `owner/name` GitHub could hold, which is also all a
/// query string needs of it.
fn repo_slug(repo: &str) -> bool {
    let mut parts = repo.split('/');
    let plain = |p: Option<&str>| p.is_some_and(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)));
    plain(parts.next()) && plain(parts.next()) && parts.next().is_none()
}

/// Reads the repo's bases and, when requested, its current GitHub push access.
pub async fn repo_projects(repo: String, check_push: Option<bool>) -> Result<Value, String> {
    if !repo_slug(&repo) {
        return Err("That isn't a GitHub repo.".into());
    }
    let held = crate::wain_account::held().await.ok_or(SIGNED_OUT)?;
    let check = if check_push == Some(true) { "&checkPush=1" } else { "" };
    call(&held, reqwest::Method::GET, &format!("/api/app/cloud/projects?repo={repo}{check}"), None, TIMEOUT).await.map_err(|(_, e)| e)
}

/// The path of one provider's account, for the providers Wain Cloud takes
/// keys for, so nothing else a client sends reaches the site's path.
fn account_path(provider: &str) -> Result<String, String> {
    match provider {
        "anthropic" | "openai" => Ok(format!("/api/app/cloud/accounts/{provider}")),
        _ => Err("Wain Cloud takes no API key for that.".into()),
    }
}

async fn account_call(method: reqwest::Method, path: &str, body: Option<Value>) -> Result<Value, String> {
    let held = crate::wain_account::held().await.ok_or(SIGNED_OUT)?;
    call(&held, method, path, body.as_ref(), TIMEOUT).await.map_err(|(_, e)| e)
}

/// `cloud_accounts`: Settings → Cloud → Your accounts (#257), `{accounts:
/// [{provider, name, agent, agentName, key: {last4, addedAt} | null, way}]}`.
/// The user's own, the same in every org.
pub async fn accounts() -> Result<Value, String> {
    account_call(reqwest::Method::GET, "/api/app/cloud/accounts", None).await
}

/// `cloud_account_save {provider, key}`: Add or Replace an API key, sealed
/// by the site, which makes it the way Cloud tasks sign in. Passed through,
/// never kept or logged here.
pub async fn save_account(provider: String, key: String) -> Result<Value, String> {
    account_call(reqwest::Method::PUT, &account_path(&provider)?, Some(json!({ "key": key }))).await
}

/// `cloud_account_way {provider, way}`: "key" or "machine".
pub async fn account_way(provider: String, way: String) -> Result<Value, String> {
    account_call(reqwest::Method::PATCH, &account_path(&provider)?, Some(json!({ "way": way }))).await
}

/// `cloud_account_remove {provider}`: Remove the key.
pub async fn remove_account(provider: String) -> Result<Value, String> {
    account_call(reqwest::Method::DELETE, &account_path(&provider)?, None).await
}

/// One call to the reader's own Boat routes (#260), which are the reader's
/// alone and name no org.
async fn boat_call(method: reqwest::Method, rest: &str, body: Option<Value>, timeout: Duration) -> Result<Value, String> {
    let held = crate::wain_account::held().await.ok_or(SIGNED_OUT)?;
    call(&held, method, &format!("/api/app/cloud/boat{rest}"), body.as_ref(), timeout).await.map_err(|(_, e)| e)
}

/// `cloud_boat`: Settings → Cloud → Your accounts → Boat, `{signIn,
/// available, terms: {version, accepted, url, changes}, boat}`, `boat` null
/// until one is connected. `url` is the published terms, `changes` what the
/// current version changed.
pub async fn boat() -> Result<Value, String> {
    boat_call(reqwest::Method::GET, "", None, TIMEOUT).await
}

/// `cloud_boat_key {key, terms?}`: connects Boat with an API key, which goes
/// to the site's Vault and nowhere else: never a log, never an answer.
/// `terms` is the Cloud terms version the client showed and the reader
/// accepted, where `cloud_boat` said they hadn't yet.
pub async fn boat_key(key: String, terms: Option<String>) -> Result<Value, String> {
    boat_call(reqwest::Method::PUT, "", Some(json!({ "key": key.trim(), "terms": terms })), TIMEOUT).await
}

/// `cloud_boat_connect {terms?}`: `{url}`, the site's page that starts Sign in
/// with Boat, which the client opens in the browser. `terms` as for
/// `cloud_boat_key`.
pub async fn boat_connect(terms: Option<String>) -> Result<Value, String> {
    boat_call(reqwest::Method::POST, "/connect", Some(json!({ "terms": terms })), TIMEOUT).await
}

/// `cloud_boat_terms {terms}`: accepts the Cloud terms version shown, for a
/// reader connected on an earlier one, and answers as `cloud_boat` does.
pub async fn boat_terms(terms: String) -> Result<Value, String> {
    boat_call(reqwest::Method::POST, "/terms", Some(json!({ "terms": terms })), TIMEOUT).await
}

/// `cloud_boat_test`: checks the connection with Boat now and answers as
/// `cloud_boat` does.
pub async fn boat_test() -> Result<Value, String> {
    boat_call(reqwest::Method::POST, "/test", None, TIMEOUT).await
}

/// `cloud_boat_remove {machines}`: forgets the Boat. With tasks on it the
/// site wants `delete` (their machines go first) or `keep`.
pub async fn boat_remove(machines: Option<String>) -> Result<Value, String> {
    let rest = match machines.as_deref() {
        None => String::new(),
        Some(m @ ("delete" | "keep")) => format!("?machines={m}"),
        Some(_) => return Err("Say whether to delete those machines or keep them.".into()),
    };
    boat_call(reqwest::Method::DELETE, &rest, None, SLOW).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refusals_read_as_the_sites_own_sentence() {
        let admin = json!({ "error": "not_admin", "message": "Only an admin of acme on GitHub can connect it." });
        assert_eq!(refusal(403, &admin), "Only an admin of acme on GitHub can connect it.");
        assert_eq!(refusal(401, &json!({ "error": "invalid_token" })), SIGNED_OUT);
        assert_eq!(refusal(404, &Value::Null), "Wain Cloud can't reach GitHub on this site yet.");
        assert_eq!(refusal(502, &Value::Null), "wainhq.com isn't answering right now (502).");
    }

    #[tokio::test]
    async fn an_org_or_owner_id_never_reaches_another_path() {
        for org in ["", "../me", "a/b", "a?b"] {
            assert_eq!(github(org.into()).await.unwrap_err(), "No such organization.", "{org}");
            assert_eq!(billing(org.into()).await.unwrap_err(), "No such organization.", "{org}");
        }
        assert_eq!(owner_path(0).unwrap_err(), "No such GitHub account.");
        assert_eq!(owner_path(42).unwrap(), "/42");
        for id in ["", "../x", "a/b", "a?b", "a#b"] {
            assert_eq!(project(String::from("acme"), id.into()).await.unwrap_err(), "No such project.", "{id}");
        }
        assert_eq!(project_path("3f2c-9a_b").unwrap(), "/3f2c-9a_b");
        assert_eq!(save_project("acme".into(), "p1".into(), json!("install")).await.unwrap_err(), "Nothing to save.");
        assert_eq!(boat_remove(Some("all&x=1".into())).await.unwrap_err(), "Say whether to delete those machines or keep them.");
    }

    #[tokio::test]
    async fn only_a_known_provider_reaches_the_accounts_path() {
        assert_eq!(account_path("anthropic").unwrap(), "/api/app/cloud/accounts/anthropic");
        assert_eq!(account_path("openai").unwrap(), "/api/app/cloud/accounts/openai");
        for bad in ["", "xai", "../orgs", "anthropic/x", "openai?x=1"] {
            assert_eq!(remove_account(bad.into()).await.unwrap_err(), "Wain Cloud takes no API key for that.", "{bad}");
        }
    }

    #[test]
    fn only_a_github_slug_reaches_the_query() {
        assert!(repo_slug("plorigo/wain") && repo_slug("a-b/c.d_e"));
        for repo in ["", "plorigo", "a/b/c", "a/b&x=1", "a/b#c", "/b", "a/", "a b/c"] {
            assert!(!repo_slug(repo), "{repo}");
        }
    }
}
