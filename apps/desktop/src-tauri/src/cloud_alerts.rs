//! Wain Cloud's warnings on the phones (#255): an org at 80% of its month, at
//! $0, and 7 days and 1 day before its saved Cloud work is deleted, pushed
//! once each. The desktop raises its own from the same plan summary
//! (`useCloudBillingAlerts`); a phone holds no Wain account, so the server it
//! pairs with reads the summary for it. Only orgs the reader manages, or has
//! a Cloud machine in, are read, and only while some phone asked for alerts.
//!
//! The words carry no price and nothing pointing to buying, as the phones'
//! boards draw them ("Cloud 2 · Plans and spend").

use std::time::Duration;

use chrono::{DateTime, Utc};
use serde_json::Value;

use crate::{cloud, cloud_settings, push, store};

/// How often the summaries are read. A warning is a minute late at most on
/// the site's side, so five more here costs nothing.
const EVERY: Duration = Duration::from_secs(5 * 60);
const DAY_SECS: f64 = 86_400.0;
/// Enough for every org's few keys a month; the oldest go first.
const KEEP: usize = 60;

/// One warning, as the push says it.
#[derive(Debug, PartialEq)]
pub struct Alert {
    /// Sent once: the kind, the org, and the month or deletion it belongs to.
    pub key: String,
    /// Spent with it, so the 80% warning never follows the one at $0.
    pub also: Vec<String>,
    pub title: String,
    pub body: String,
}

/// What the reader holds in an org: any Cloud machine, and one paused at $0.
#[derive(Debug, Default, Clone, Copy)]
pub struct Holds {
    pub machine: bool,
    pub paused: bool,
}

/// "31 Jan", in UTC as the site's emails date it: the server's own zone says
/// nothing about the phone's.
fn day(at: &DateTime<Utc>) -> String {
    at.format("%-d %b").to_string()
}

fn time(v: &Value) -> Option<DateTime<Utc>> {
    v.as_str().and_then(|s| DateTime::parse_from_rfc3339(s).ok()).map(|d| d.with_timezone(&Utc))
}

/// The warning `summary` (the site's plan summary, as `cloud_billing`
/// answers it) calls for now, if any: the deletion inside its last week, to a
/// manager or anyone with a machine there; $0, to a manager or anyone whose
/// machine it paused; 80%, to a manager. The desktop's `billingAlert`, in the
/// phones' words.
pub fn alert_for(summary: &Value, manage: bool, holds: Holds, now: DateTime<Utc>) -> Option<Alert> {
    let org_id = summary["organization"]["id"].as_str()?;
    let org = summary["organization"]["name"].as_str()?;
    if let Some(deletes) = time(&summary["deletesAt"]) {
        let left = (deletes - now).num_seconds() as f64 / DAY_SECS;
        if left > 0.0 && left <= 7.0 && (manage || holds.machine) {
            let at = deletes.to_rfc3339();
            let on = day(&deletes);
            let (kind, body) = if left <= 1.0 {
                ("lapse1", format!("Tomorrow, {on}, {org}'s saved Cloud tasks, bots on Cloud and project setups will be deleted."))
            } else {
                ("lapse7", format!("{org}'s saved Cloud tasks, bots on Cloud and project setups will be deleted on {on}."))
            };
            return Some(Alert { key: format!("{kind}:{org_id}:{at}"), also: vec![format!("lapse7:{org_id}:{at}")], title: org.into(), body });
        }
    }
    let month = summary["period"]["start"].as_str().unwrap_or_default();
    let text = summary["warning"]["text"].as_str()?;
    match summary["warning"]["kind"].as_str()? {
        "out" if manage || holds.paused => Some(Alert {
            key: format!("out:{org_id}:{month}"),
            also: vec![format!("low:{org_id}:{month}")],
            title: org.into(),
            body: text.into(),
        }),
        "low" if manage => Some(Alert { key: format!("low:{org_id}:{month}"), also: vec![], title: org.into(), body: text.into() }),
        _ => None,
    }
}

async fn seen_path() -> Option<std::path::PathBuf> {
    Some(store::get_home_app_dir().await.ok()?.join("cloud-alerts.json"))
}

async fn seen() -> Vec<String> {
    let Some(path) = seen_path().await else { return vec![] };
    tokio::fs::read(path).await.ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// `keys` added to what was sent, newest last, the oldest dropped past [`KEEP`].
fn remember(mut seen: Vec<String>, keys: &[String]) -> Vec<String> {
    seen.retain(|k| !keys.contains(k));
    seen.extend(keys.iter().cloned());
    let over = seen.len().saturating_sub(KEEP);
    seen.drain(..over);
    seen
}

async fn mark_seen(keys: &[String]) {
    let Some(path) = seen_path().await else { return };
    let kept = remember(seen().await, keys);
    if let Ok(bytes) = serde_json::to_vec(&kept) {
        let _ = store::write_private_atomic(&path, &bytes);
    }
}

/// Reads each org's summary every [`EVERY`] and pushes what is due. Run once,
/// for the server's life.
pub async fn run() {
    // Seconds, for the phone proofs' stand-in site, which moves between states in seconds.
    let every = std::env::var("WAIN_CLOUD_ALERTS_EVERY").ok().and_then(|s| s.parse().ok()).map(Duration::from_secs);
    let mut tick = tokio::time::interval(every.unwrap_or(EVERY));
    loop {
        tick.tick().await;
        check().await;
    }
}

async fn check() {
    if !push::has_phones().await {
        return;
    }
    if !crate::notify::state().await.toggles.allows(crate::notify::AlertKind::Messages) {
        return;
    }
    let Ok(orgs) = cloud_settings::orgs().await else { return };
    if orgs["signedIn"] != true || orgs["open"] == false {
        return;
    }
    let machines = cloud::list().await.unwrap_or_default();
    let mut sent = seen().await;
    for org in orgs["orgs"].as_array().into_iter().flatten() {
        let Some(id) = org["id"].as_str() else { continue };
        let manage = org["manage"] == true;
        let mine: Vec<_> = machines.iter().filter(|m| m.view.org.id == id && m.view.phase != "deleted").collect();
        let holds = Holds {
            machine: !mine.is_empty(),
            paused: mine.iter().any(|m| m.view.phase == "paused" && m.view.paused_for.as_deref() == Some("no_credit")),
        };
        if !manage && !holds.machine {
            continue;
        }
        let Ok(summary) = cloud_settings::billing(id.into()).await else { continue };
        let Some(alert) = alert_for(&summary, manage, holds, Utc::now()) else { continue };
        if sent.contains(&alert.key) {
            continue;
        }
        let warning = alert.key.split(':').next().unwrap_or_default();
        if push::deliver_cloud(id, warning, &alert.title, &alert.body).await {
            let keys: Vec<String> = std::iter::once(alert.key).chain(alert.also).collect();
            mark_seen(&keys).await;
            sent = remember(sent, &keys);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn at(s: &str) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)
    }

    fn summary(warning: Value, deletes: Value) -> Value {
        json!({
            "organization": { "id": "org1", "name": "Plorigo" },
            "period": { "start": "2026-12-01T00:00:00.000Z", "end": "2027-01-01T00:00:00.000Z" },
            "warning": warning,
            "deletesAt": deletes,
        })
    }

    const LOW: &str = "Chatale AI has used 80% of its Cloud time this month: $0.90 left, about 9 hours at 4 vCPU.";
    const OUT: &str = "Plorigo is out of Cloud time. Its Cloud machines are paused.";

    #[test]
    fn eighty_percent_goes_to_managers_alone() {
        let s = summary(json!({ "kind": "low", "text": LOW }), Value::Null);
        let now = at("2026-12-18T09:41:00Z");
        let a = alert_for(&s, true, Holds::default(), now).unwrap();
        assert_eq!((a.title.as_str(), a.body.as_str()), ("Plorigo", LOW));
        assert_eq!(a.key, "low:org1:2026-12-01T00:00:00.000Z");
        assert!(alert_for(&s, false, Holds { machine: true, paused: true }, now).is_none());
    }

    #[test]
    fn zero_goes_to_managers_and_whoever_it_paused_and_spends_the_eighty() {
        let s = summary(json!({ "kind": "out", "text": OUT }), Value::Null);
        let now = at("2026-12-18T09:41:00Z");
        let a = alert_for(&s, false, Holds { machine: true, paused: true }, now).unwrap();
        assert_eq!(a.body, OUT);
        assert_eq!(a.also, vec!["low:org1:2026-12-01T00:00:00.000Z"]);
        assert!(alert_for(&s, false, Holds { machine: true, paused: false }, now).is_none());
        assert!(alert_for(&s, true, Holds::default(), now).is_some());
    }

    #[test]
    fn deletion_warns_a_week_and_a_day_before_with_no_buying_words() {
        let s = summary(Value::Null, json!("2027-01-31T12:00:00.000Z"));
        let week = alert_for(&s, true, Holds::default(), at("2027-01-24T13:00:00Z")).unwrap();
        assert_eq!(week.body, "Plorigo's saved Cloud tasks, bots on Cloud and project setups will be deleted on 31 Jan.");
        assert!(week.key.starts_with("lapse7:org1:"));
        let day = alert_for(&s, false, Holds { machine: true, paused: false }, at("2027-01-30T13:00:00Z")).unwrap();
        assert_eq!(day.body, "Tomorrow, 31 Jan, Plorigo's saved Cloud tasks, bots on Cloud and project setups will be deleted.");
        assert_eq!(day.also, vec![week.key.clone()]);
        // Too early, past, or nothing of the reader's there.
        assert!(alert_for(&s, true, Holds::default(), at("2027-01-20T12:00:00Z")).is_none());
        assert!(alert_for(&s, true, Holds::default(), at("2027-02-01T12:00:00Z")).is_none());
        assert!(alert_for(&s, false, Holds::default(), at("2027-01-30T13:00:00Z")).is_none());
        for a in [week, day] {
            for word in ["$", "credit", "plan", "wainhq"] {
                assert!(!a.body.contains(word), "{word} in {}", a.body);
            }
        }
    }

    #[test]
    fn deletion_comes_before_the_balance_and_credit_taking_over_is_quiet() {
        let s = summary(json!({ "kind": "out", "text": OUT }), json!("2027-01-31T12:00:00.000Z"));
        assert!(alert_for(&s, true, Holds::default(), at("2027-01-24T13:00:00Z")).unwrap().key.starts_with("lapse7"));
        let credit = summary(json!({ "kind": "credit", "text": "Plus's $20 is used up." }), Value::Null);
        assert!(alert_for(&credit, true, Holds::default(), at("2026-12-18T09:41:00Z")).is_none());
    }

    #[test]
    fn remembered_keys_stay_bounded_and_newest_last() {
        let many: Vec<String> = (0..KEEP).map(|i| i.to_string()).collect();
        let kept = remember(many, &["new".into(), "0".into()]);
        assert_eq!(kept.len(), KEEP);
        assert_eq!(kept.last().unwrap(), "0");
        assert!(kept.contains(&"new".to_string()) && !kept.contains(&"1".to_string()));
    }
}
