//! Settings → Cloud as every client reads it (#254): the reader's Wain orgs
//! and each org's GitHub card, asked of wainhq.com with this server's own app
//! sign-in. A phone holds no Wain account, so it sees what the desktop sees by
//! asking here. The site's answers pass through whole; `cloud_orgs` adds the
//! pages a client opens in the browser, so none of them names the site.

use std::time::Duration;

use serde_json::{json, Value};

/// The card reads every owner's install from GitHub, so it can take a while.
const TIMEOUT: Duration = Duration::from_secs(20);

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

async fn call(held: &crate::wain_account::Held, method: reqwest::Method, path: &str) -> Result<Value, (u16, String)> {
    let answer = crate::http()
        .request(method, format!("{}{path}", held.site))
        .bearer_auth(&held.token)
        .timeout(TIMEOUT)
        .send()
        .await
        .map_err(|_| (0, "Couldn't reach wainhq.com.".to_string()))?;
    let status = answer.status().as_u16();
    let body: Value = answer.json().await.unwrap_or(Value::Null);
    if (200..300).contains(&status) {
        Ok(body)
    } else {
        Err((status, refusal(status, &body)))
    }
}

/// One call to an org's routes, refused before it leaves where the org id
/// could reach another path.
async fn org_call(org: &str, method: reqwest::Method, rest: &str) -> Result<Value, String> {
    if org.is_empty() || !org.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err("No such organization.".into());
    }
    let held = crate::wain_account::held().await.ok_or(SIGNED_OUT)?;
    call(&held, method, &format!("/api/app/cloud/orgs/{org}{rest}")).await.map_err(|(_, e)| e)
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
        Some(held) => match call(held, reqwest::Method::GET, "/api/app/cloud/orgs").await {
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
    org_call(&org, reqwest::Method::GET, "/github").await
}

/// `cloud_billing {org}`: the plan and usage cards (#255), the site's summary
/// whole: plan, month, included time used, credit, balance, warning, the
/// 30-day clock and the month's usage. Buying stays on the website.
pub async fn billing(org: String) -> Result<Value, String> {
    org_call(&org, reqwest::Method::GET, "/billing").await
}

/// `cloud_github_connect {org}`: `{url}`, GitHub's install page, which the
/// client opens in the browser.
pub async fn connect(org: String) -> Result<Value, String> {
    org_call(&org, reqwest::Method::POST, "/github/connect").await
}

/// `cloud_github_disconnect {org, owner}`: `{removed}`. The app stays
/// installed on GitHub.
pub async fn disconnect(org: String, owner: i64) -> Result<Value, String> {
    org_call(&org, reqwest::Method::DELETE, &format!("/github{}", owner_path(owner)?)).await
}

/// `cloud_github_repos {org, owner}`: `{selection, repos: [{id, fullName, private}]}`.
pub async fn repos(org: String, owner: i64) -> Result<Value, String> {
    org_call(&org, reqwest::Method::GET, &format!("/github{}/repos", owner_path(owner)?)).await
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
    }
}
