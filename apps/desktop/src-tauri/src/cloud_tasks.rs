//! Wain Cloud tasks as a Wain server places them (#256), for every client
//! alike: the desktop composer, `wain session new --machine cloud`, and the
//! phones, which hold no account of their own and reach Cloud through the
//! server they pair with. The server calls the site with its own sign-in
//! (`cloud.rs`), starts the task's machine, makes it one of its machines, and
//! clones the repo there. The prompt is the client's to send, since the
//! desktop uploads a message's pictures to the machine before it sends.
//!
//! The machine connections are the app's while it is open (`servers.rs`), so
//! a start or a wake is handed to it through `host_call`; with no app, the
//! server writes the machine into its own `servers.json` and reaches it itself.

use crate::{cloud, machines, projects::Project, sink::Sink};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;
use tokio::sync::OnceCell;

/// A machine just made answers within this once it has an address.
const REACH: Duration = Duration::from_secs(120);

/// `place_cloud_task`'s arguments. `org` is an org's id, slug or name, the
/// last two for the CLI's `--org`; without it the payer remembered for the
/// repo, or the one org holding it. `size` defaults to the size last picked.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Place {
    pub repo: String,
    #[serde(default)]
    pub org: Option<String>,
    #[serde(default)]
    pub size: Option<String>,
    /// The task's title, for the org's usage list.
    #[serde(default)]
    pub task: Option<String>,
    /// The harness the task runs, so the site says how it signs in (#257).
    #[serde(default)]
    pub agent: Option<String>,
    /// The client's own id for the task, carried on each step it hears.
    #[serde(default)]
    pub session_id: Option<String>,
    /// `desktop`, `cli`, `iphone`, `ipad` or `android`, for the counts.
    #[serde(default)]
    pub device: Option<String>,
    /// `boat` for a machine on the user's own Boat (#260), else Wain Cloud's.
    /// The site counts Boat's starts itself, so these counts leave them out.
    #[serde(default)]
    pub host: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Placed {
    /// The machine's id on this server's machine list.
    pub machine: String,
    /// The repo's checkout there.
    pub path: String,
    pub projects: Vec<Project>,
}

/// Which org pays for `repo`, out of `cloud_state`'s answer: the one named,
/// else the one remembered, else the only one holding it. Refused with the
/// picker's lines where none holds it or two do and none is named.
fn payer(state: &Value, org: Option<&str>) -> Result<Option<String>, String> {
    if state["signedIn"] == false {
        return Err(cloud::SIGNED_OUT.into());
    }
    let repo = &state["repo"];
    if let Some(no) = repo["refused"]["message"].as_str() {
        return Err(no.into());
    }
    let held: Vec<&Value> = repo["orgIds"]
        .as_array()
        .map(|ids| ids.iter().filter_map(|id| state["orgs"].as_array()?.iter().find(|o| o["id"] == *id)).collect())
        .unwrap_or_default();
    let names = || held.iter().filter_map(|o| o["name"].as_str()).collect::<Vec<_>>().join(", ");
    if let Some(wanted) = org {
        let named = |o: &&&Value| ["id", "slug", "name"].iter().any(|k| o[*k].as_str().is_some_and(|v| v.eq_ignore_ascii_case(wanted)));
        return match held.iter().find(named) {
            Some(o) => Ok(o["id"].as_str().map(String::from)),
            None => Err(format!("{wanted} doesn't pay for {}. Pick one: {}.", repo["slug"].as_str().unwrap_or_default(), names())),
        };
    }
    if let Some(remembered) = repo["payer"].as_str() {
        return Ok(Some(remembered.into()));
    }
    match held.as_slice() {
        [one] => Ok(one["id"].as_str().map(String::from)),
        _ => Err(format!("Which organization pays? Pick one: {}.", names())),
    }
}

fn step(sink: &Sink, p: &Place, step: &str, state: &str, message: Option<&str>) {
    let _ = sink.emit(
        "cloud_task_step",
        json!({ "sessionId": p.session_id, "repo": p.repo, "step": step, "state": state, "message": message }),
    );
}

/// The reason a start failed, for the counts: the site's code where it gave one.
fn reason(r: &cloud::Refused) -> &str {
    if r.code.is_empty() {
        "error"
    } else {
        &r.code
    }
}

/// The client a start came from, as a closed value: anything else a client
/// sends is counted as `other`, never carried into an event.
fn device_of(device: Option<&str>) -> &'static str {
    match device {
        None | Some("desktop") => "desktop",
        Some("cli") => "cli",
        Some("iphone") => "iphone",
        Some("ipad") => "ipad",
        Some("android") => "android",
        Some(_) => "other",
    }
}

/// Starts by the client's session id. A phone that loses its connection
/// mid-start is told the start failed while it runs on here, so its Retry
/// must get this start's machine back, never start a second one.
// shortcut: one entry per placed task for the server's life, a few hundred bytes; prune if a server ever places thousands.
static PLACING: LazyLock<Mutex<HashMap<String, Arc<OnceCell<Placed>>>>> = LazyLock::new(Default::default);

/// Runs `start` once per `key`: a repeat waits for the first and gets its
/// answer. A failed start leaves nothing behind, so the next call runs again.
async fn once_per<T: Clone>(
    cells: &Mutex<HashMap<String, Arc<OnceCell<T>>>>,
    key: Option<&str>,
    start: impl std::future::Future<Output = Result<T, String>>,
) -> Result<T, String> {
    let Some(key) = key else { return start.await };
    let cell = cells.lock().unwrap_or_else(|e| e.into_inner()).entry(key.to_string()).or_default().clone();
    cell.get_or_try_init(|| start).await.cloned()
}

/// Starts a machine for one task and clones its repo there, once per session
/// id. Each step is told as `cloud_task_step`; a failed one carries its line,
/// which is also the error. A machine whose clone failed is deleted, so a
/// retry starts clean.
pub async fn place(sink: &Sink, p: Place) -> Result<Placed, String> {
    let key = p.session_id.clone();
    once_per(&PLACING, key.as_deref(), place_once(sink, p)).await
}

async fn place_once(sink: &Sink, p: Place) -> Result<Placed, String> {
    step(sink, &p, "machine", "running", None);
    let device = device_of(p.device.as_deref());
    let counted = p.host.as_deref() != Some("boat");
    let failed = |sink: &Sink, p: &Place, which: &str, code: &str, line: String| {
        step(sink, p, which, "failed", Some(&line));
        if counted {
            crate::analytics::track("cloud_start_failed", json!({ "reason": code, "device": device }));
        }
        line
    };
    let state = match cloud::state(Some(&p.repo)).await {
        Ok(state) => state,
        Err(r) => return Err(failed(sink, &p, "machine", reason(&r), r.message.clone())),
    };
    let org = match payer(&state, p.org.as_deref()) {
        Ok(org) => org,
        Err(line) => {
            let code = if line == cloud::SIGNED_OUT { "signed_out" } else { "choose_org" };
            return Err(failed(sink, &p, "machine", code, line));
        }
    };
    let picks = cloud::picks().await;
    let size = p.size.clone().or(if counted { picks.size } else { picks.boat_size });
    // `device` is the client's, so the site counts a Boat start from a phone as that phone.
    let body = json!({ "repo": p.repo, "org": org, "size": size, "task": p.task, "agent": p.agent, "host": p.host, "device": device });
    let machine = match cloud::start(body).await {
        Ok(machine) => machine,
        Err(r) => return Err(failed(sink, &p, "machine", reason(&r), r.message.clone())),
    };
    let id = match adopt(&machine.id).await {
        Ok(id) => id,
        Err(line) => return Err(failed(sink, &p, "machine", "unreachable", line)),
    };
    step(sink, &p, "machine", "done", None);
    step(sink, &p, "clone", "running", None);
    let cloned = async {
        let saved = machines::on(&id).await?;
        let projects = machines::call(&saved, "clone_github_repo", json!({ "slug": p.repo })).await?;
        serde_json::from_value::<Vec<Project>>(projects).map_err(|e| e.to_string())
    };
    let projects = match cloned.await {
        Ok(projects) => projects,
        Err(e) => {
            drop_machine(&id, &machine.id).await;
            return Err(failed(sink, &p, "clone", "clone", format!("Couldn't clone {}: {e}", p.repo)));
        }
    };
    let name = p.repo.split('/').nth(1).unwrap_or_default();
    let Some(path) = projects.iter().find(|q| q.path.ends_with(&format!("/{name}"))).map(|q| q.path.clone()) else {
        drop_machine(&id, &machine.id).await;
        return Err(failed(sink, &p, "clone", "clone", format!("Couldn't clone {}: the machine didn't list it afterwards.", p.repo)));
    };
    step(sink, &p, "clone", "done", None);
    cloud::remember(&p.repo, size.as_deref(), org.as_deref(), !counted).await;
    if counted {
        crate::analytics::track("cloud_started", json!({ "size": size.as_deref().unwrap_or("default"), "device": device }));
    }
    Ok(Placed { machine: id, path, projects })
}

/// Makes Cloud machine `sandbox`, just made, one of this server's machines
/// and waits until it answers: through the app while it is open, else here.
/// One that never answers is deleted again.
async fn adopt(sandbox: &str) -> Result<String, String> {
    match crate::serve::host_call("start_cloud_machine", json!({ "sandbox": sandbox })).await {
        Some(Ok(id)) => return Ok(id.as_str().unwrap_or_default().to_string()),
        Some(Err(e)) => return Err(host_error(e)),
        None => {}
    }
    let reached = reach_here(sandbox).await;
    if reached.is_err() {
        let _ = cloud::delete(sandbox).await;
    }
    reached
}

/// The line an app's failed host call answered with.
fn host_error(e: Value) -> String {
    e.as_str().map(String::from).unwrap_or_else(|| e.to_string())
}

/// With no app to hold the connection: waits for the machine's address, writes
/// it into `servers.json` with its token, and waits until it answers.
async fn reach_here(sandbox: &str) -> Result<String, String> {
    let deadline = tokio::time::Instant::now() + cloud::START;
    let listed = loop {
        let found = cloud::list().await?.into_iter().find(|m| m.view.id == sandbox && m.url.is_some() && m.token.is_some());
        match found {
            Some(m) => break m,
            None if tokio::time::Instant::now() < deadline => tokio::time::sleep(Duration::from_secs(2)).await,
            None => return Err("Wain Cloud started a machine but never gave it an address.".into()),
        }
    };
    let url = machines::normalize(listed.url.as_deref().unwrap_or_default())?;
    let mut list = machines::try_load().await.map_err(|e| format!("{e:#}"))?;
    let saved = match list.iter_mut().find(|s| s.cloud.as_deref() == Some(sandbox)) {
        Some(row) => {
            row.url = url;
            row.off = false;
            row.clone()
        }
        None => {
            let id = uuid::Uuid::new_v4().simple().to_string()[..8].to_string();
            let row = machines::Saved {
                id,
                name: format!("cloud-{}", &sandbox[..sandbox.len().min(8)]),
                url,
                ssh: None,
                off: false,
                beta: false,
                ignored: None,
                boat: None,
                cloud: Some(sandbox.into()),
                cloud_machine: None,
                os: None,
                unknown: Default::default(),
            };
            list.push(row.clone());
            row
        }
    };
    crate::issues::set_credential(&machines::credential_name(&saved.id), listed.token.as_deref()).await?;
    machines::save(&list).await?;
    let deadline = tokio::time::Instant::now() + REACH;
    loop {
        match machines::call(&saved, "machine_idle", json!({})).await {
            Ok(_) => return Ok(saved.id),
            Err(_) if tokio::time::Instant::now() < deadline => tokio::time::sleep(Duration::from_secs(2)).await,
            Err(e) => return Err(format!("Wain Cloud started the machine, but Wain hasn't answered on it yet: {e}")),
        }
    }
}

/// Deletes a machine nothing came of, through the app where it holds it.
async fn drop_machine(id: &str, sandbox: &str) {
    let Ok(saved) = machines::on(id).await else { return };
    if !crate::orchestration::elsewhere::retirement_ready(&saved).await {
        return;
    }
    if crate::serve::host_call("drop_cloud_machine", json!({ "id": id })).await.is_none() {
        let _ = cloud::delete(sandbox).await;
        if let Ok(mut list) = machines::try_load().await {
            list.retain(|s| s.id != id);
            let _ = machines::save(&list).await;
        }
    }
}

/// `wake_cloud_machine {id}`: wakes a paused or saved task's machine and
/// answers once this server reaches it.
pub async fn wake(sandbox: String) -> Result<Value, String> {
    if !cloud::valid_id(&sandbox) {
        return Err("That isn't a Wain Cloud machine.".into());
    }
    let started = std::time::Instant::now();
    match crate::serve::host_call("wake_cloud_machine", json!({ "sandbox": sandbox })).await {
        Some(Ok(_)) => {}
        Some(Err(e)) => return Err(host_error(e)),
        None if machines::load().await.iter().any(|s| s.cloud_machine.as_deref() == Some(sandbox.as_str())) => {
            machines::wake_added(&sandbox).await?;
        }
        None => {
            cloud::resume(&sandbox).await?;
            reach_here(&sandbox).await?;
        }
    }
    crate::analytics::track("cloud_woken", json!({ "seconds": started.elapsed().as_secs() }));
    Ok(json!({ "phase": "awake" }))
}

/// `cloud_machines {}`: the user's Cloud machines as a header draws them, each
/// with the id of its row on this server's list. Never an address or a token.
/// A bot's own carries `bot` (#258), for its chat's header and lines.
pub async fn list() -> Result<Value, String> {
    let rows = machines::load().await;
    let machines: Vec<Value> = cloud::list()
        .await?
        .into_iter()
        .map(|m| {
            let mut view = serde_json::to_value(&m.view).unwrap_or_default();
            let row = rows.iter().find(|s| s.cloud.as_ref().or(s.cloud_machine.as_ref()) == Some(&m.view.id));
            view["server"] = json!(row.map(|s| &s.id));
            view
        })
        .collect();
    Ok(json!({ "machines": machines }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_repeat_start_gets_the_first_answer() {
        use std::sync::atomic::{AtomicU32, Ordering::SeqCst};
        let cells = Mutex::new(HashMap::new());
        let runs = AtomicU32::new(0);
        let start = || async {
            runs.fetch_add(1, SeqCst);
            tokio::time::sleep(Duration::from_millis(20)).await;
            Ok::<u32, String>(7)
        };
        let both = tokio::join!(once_per(&cells, Some("s1"), start()), once_per(&cells, Some("s1"), start()));
        assert_eq!(both, (Ok(7), Ok(7)));
        assert_eq!(once_per(&cells, Some("s1"), start()).await, Ok(7));
        assert_eq!(runs.load(SeqCst), 1);

        assert_eq!(once_per(&cells, Some("s2"), async { Err::<u32, _>("busy".to_string()) }).await, Err("busy".into()));
        assert_eq!(once_per(&cells, Some("s2"), start()).await, Ok(7), "a failed start is run again");
        assert_eq!(once_per(&cells, None, start()).await, Ok(7), "no session id, no sharing");
        assert_eq!(runs.load(SeqCst), 3);
    }

    #[test]
    fn a_device_is_counted_only_as_one_wain_knows() {
        assert_eq!(device_of(None), "desktop");
        assert_eq!(device_of(Some("ipad")), "ipad");
        assert_eq!(device_of(Some("ghp_secret")), "other");
    }

    fn state(held: &[&str], payer: Option<&str>) -> Value {
        json!({
            "orgs": [
                { "id": "o1", "slug": "plorigo", "name": "Plorigo" },
                { "id": "o2", "slug": "chatale", "name": "Chatale AI" },
            ],
            "repo": { "slug": "plorigo/wain", "orgIds": held, "payer": payer, "refused": null },
        })
    }

    #[test]
    fn the_payer_is_named_remembered_or_the_only_one() {
        assert_eq!(payer(&state(&["o1"], None), None), Ok(Some("o1".into())));
        assert_eq!(payer(&state(&["o1", "o2"], Some("o2")), None), Ok(Some("o2".into())));
        assert_eq!(payer(&state(&["o1", "o2"], Some("o2")), Some("plorigo")), Ok(Some("o1".into())));
        assert_eq!(payer(&state(&["o1", "o2"], None), Some("chatale ai")), Ok(Some("o2".into())));
        assert_eq!(payer(&state(&["o1", "o2"], None), None), Err("Which organization pays? Pick one: Plorigo, Chatale AI.".into()));
        assert_eq!(payer(&state(&["o1"], None), Some("Chatale AI")), Err("Chatale AI doesn't pay for plorigo/wain. Pick one: Plorigo.".into()));
    }

    #[test]
    fn a_repo_no_org_holds_says_connect() {
        let mut s = state(&[], None);
        s["repo"]["refused"] = json!({ "code": "no_org", "message": "Connect plorigo's GitHub to use Cloud." });
        assert_eq!(payer(&s, None), Err("Connect plorigo's GitHub to use Cloud.".into()));
        let out = json!({ "signedIn": false, "orgs": [], "repo": null });
        assert_eq!(payer(&out, Some("Plorigo")), Err(cloud::SIGNED_OUT.into()));
    }
}
