use super::rpc::{RpcClient, RpcError};
use crate::events::ApprovalPolicy;
use anyhow::{bail, Context, Result};
use serde::Serialize;
use serde_json::{json, Value};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalOptions {
    pub effective: Option<ApprovalPolicy>,
    pub reviewing: bool,
    pub reason: Option<String>,
    pub auto_allowed: bool,
    pub manual_allowed: bool,
}

fn permits(requirements: &Value, field: &str, value: &str) -> bool {
    match &requirements[field] {
        Value::Null => true,
        Value::Array(allowed) => allowed.iter().any(|entry| entry == value),
        _ => false,
    }
}

pub(super) fn confirmed(answer: &Value, mode: ApprovalPolicy, reviewer: &str) -> bool {
    answer["sandbox"]["type"] == "workspaceWrite"
        && answer["approvalPolicy"] == super::approval_for(mode).0
        && match (reviewer, answer["approvalsReviewer"].as_str()) {
            ("auto_review", Some("auto_review" | "guardian_subagent")) => true,
            ("user", Some("user") | None) => true,
            _ => false,
        }
}

fn unknown_reviewer(error: &anyhow::Error) -> bool {
    error.downcast_ref::<RpcError>().is_some_and(|error| {
        error.code == -32602 && error.message.contains("auto_review")
            && error.message.contains("unknown variant")
    })
}

/// Checks the actual app-server on the project host. A version string alone
/// can't prove support, since older servers can silently ignore request fields.
pub(super) async fn options(
    client: &RpcClient, cwd: &str, model: Option<&str>, review: bool, version: &str,
) -> Result<ApprovalOptions> {
    let requirements = match client.request("configRequirements/read", json!({})).await {
        Ok(answer) => answer.get("requirements").cloned().context("Codex omitted its host requirements")?,
        Err(error) if error.downcast_ref::<RpcError>().is_some_and(|e| e.code == -32601) => Value::Null,
        Err(error) => return Err(error.context("Couldn't read Codex host requirements")),
    };
    let workspace = permits(&requirements, "allowedSandboxModes", "workspace-write");
    let auto_allowed = workspace && permits(&requirements, "allowedApprovalPolicies", "on-request");
    let manual_allowed = workspace && permits(&requirements, "allowedApprovalPolicies", "untrusted");
    let mut options = ApprovalOptions {
        effective: None, reviewing: false, reason: None, auto_allowed, manual_allowed,
    };
    if !workspace {
        options.reason = Some("Host policy disallows Codex's workspace sandbox.".into());
        return Ok(options);
    }
    let review_managed_off = requirements["featureRequirements"]["guardian_approval"] == false;
    let review_configured_off = if review && auto_allowed && !review_managed_off {
        let config = match client.request("config/read", json!({"cwd": cwd})).await {
            Ok(config) => config,
            Err(error) if error.downcast_ref::<RpcError>().is_some_and(|e| e.code == -32601) => Value::Null,
            Err(error) => return Err(error.context("Couldn't read the host's Codex configuration")),
        };
        let feature = &config["config"]["features"]["guardian_approval"];
        feature == false || feature["enabled"] == false
    } else {
        false
    };
    if !auto_allowed {
        options.reason = Some("Host policy disallows Codex's on-request approval policy.".into());
    } else if review && review_managed_off {
        options.reason = Some("Host policy disables Codex automatic review.".into());
    } else if review_configured_off {
        options.reason = Some("Codex automatic review is disabled in this host's configuration.".into());
    }

    for (allowed, mode, reviewer) in [
        (review && auto_allowed && !review_managed_off && !review_configured_off, ApprovalPolicy::Auto, "auto_review"),
        (auto_allowed, ApprovalPolicy::Auto, "user"),
        (manual_allowed, ApprovalPolicy::Manual, "user"),
    ] {
        if !allowed {
            continue;
        }
        let mut params = json!({
            "cwd": cwd, "ephemeral": true, "sandbox": "workspace-write",
            "approvalPolicy": super::approval_for(mode).0, "approvalsReviewer": reviewer,
        });
        if let Some(model) = model {
            params["model"] = json!(model);
        }
        match client.request("thread/start", params).await {
            Ok(answer) if confirmed(&answer, mode, reviewer) => {
                options.effective = Some(mode);
                options.reviewing = reviewer == "auto_review";
                return Ok(options);
            }
            Ok(_) if reviewer == "auto_review" => {
                options.reason = Some(format!(
                    "Codex {version} did not enable automatic review on this host."
                ));
            }
            Err(error) if reviewer == "auto_review" && unknown_reviewer(&error) => {
                options.reason = Some(format!("Codex {version} does not support automatic review."));
            }
            Ok(_) => {
                options.reason = Some("Codex did not confirm a permitted human approval setting with the workspace sandbox.".into());
            }
            Err(error) => return Err(error.context("Codex refused to confirm its permission setting")),
        }
    }
    if options.reason.is_none() {
        bail!("Codex did not confirm a permitted permission setting");
    }
    Ok(options)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_exact_policy_sandbox_and_reviewer_for_automatic_review() {
        let mut opened = json!({
            "sandbox": {"type": "workspaceWrite"}, "approvalPolicy": "on-request",
            "approvalsReviewer": "auto_review",
        });
        assert!(confirmed(&opened, ApprovalPolicy::Auto, "auto_review"));
        assert!(!confirmed(&opened, ApprovalPolicy::Auto, "user"));
        opened["approvalsReviewer"] = Value::Null;
        assert!(!confirmed(&opened, ApprovalPolicy::Auto, "auto_review"));
        assert!(confirmed(&opened, ApprovalPolicy::Auto, "user"));
        opened["sandbox"]["type"] = json!("dangerFullAccess");
        assert!(!confirmed(&opened, ApprovalPolicy::Auto, "user"));
    }

    #[test]
    fn policy_can_allow_manual_and_disallow_auto() {
        let restrictions = json!({"allowedApprovalPolicies": ["untrusted"]});
        assert!(!permits(&restrictions, "allowedApprovalPolicies", "on-request"));
        assert!(permits(&restrictions, "allowedApprovalPolicies", "untrusted"));
        assert!(permits(&restrictions, "allowedSandboxModes", "workspace-write"));
        assert!(!permits(&json!({"allowedSandboxModes": []}), "allowedSandboxModes", "workspace-write"));
    }
}
