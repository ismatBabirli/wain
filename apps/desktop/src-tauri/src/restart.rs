//! Sessions a server restart cut off carry on by themselves (#165).
//!
//! The exiting server leaves each cut turn `in_progress` on the index and
//! notes why it is going and which subagents it stops ([`note_exit`]); a
//! deliberate stop writes [`wain_proto::STOP_FILE`] before it signals. The next
//! start reads both ([`sweep`]) and schedules each cut session's resume on the
//! auto-continue machinery, two at a time, bot chats last. The resume is a
//! hidden prompt ([`prompt`]) saying what the cut stopped, so the agent checks
//! a push or a send took effect before it redoes it. A crash, a kill or a power
//! cut leaves no note, and reads as one.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::OnceLock;

use anyhow::Result;
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::events::{AgentEvent, AgentEventPayload, CutCause, CutOutcome};
use crate::harness::Harness;
use crate::orchestration::SESSION_CHANGED;
use crate::sink::Sink;
use crate::store::{self, Cut, SessionIndexItem};

/// Written by the exiting server: why it went, when, and what it cut.
const EXIT_FILE: &str = "serve-exit.json";
/// The last fifteen minutes of server starts, for the crash-loop guard.
const STARTS_FILE: &str = "serve-starts.json";

/// A cut older than this is not resumed: the machine came back days later.
const MAX_AGE: Duration = Duration::hours(24);
/// A cut this soon after the session's last resume is a crash loop.
const AGAIN_WITHIN: Duration = Duration::minutes(10);
/// Starts within [`LOOP_WINDOW`] that make a crash loop, this one included.
const LOOP_STARTS: usize = 3;
const LOOP_WINDOW: Duration = Duration::minutes(15);
/// When the first resumes go out, and how far apart each pair is: each Claude
/// Code child holds about 250 MB, so ten cuts never spawn ten agents at once.
const FIRST: Duration = Duration::seconds(5);
const GAP: Duration = Duration::seconds(10);

#[derive(Serialize, Deserialize)]
struct ExitNote {
    cause: CutCause,
    at: String,
    /// Each session the exit cut, with the subagents it stopped. Holds a
    /// session whose turn had ended while a subagent ran on, which the index
    /// reads as `completed`.
    #[serde(default)]
    cut: HashMap<String, Vec<String>>,
}

/// Called by a server on its way out, once sends are held and before its
/// agents are stopped.
pub async fn note_exit(cause: CutCause) {
    let Ok(home) = store::get_home_app_dir().await else { return };
    let cut = crate::session::manager().cut_by_exit().await.into_iter().collect();
    let note = ExitNote { cause, at: now(), cut };
    let written = match serde_json::to_vec(&note) {
        Ok(bytes) => store::write_atomic(&home.join(EXIT_FILE), bytes).await,
        Err(e) => Err(e.into()),
    };
    if let Err(e) = written {
        eprintln!("[restart] could not note the exit: {e:#}");
    }
}

/// At start, before any send: puts back the prompts the last server held
/// queued, for every session still here and not settled, so its next child
/// sends them. Answers the ids of the questions from other machines they
/// carry, which [`crate::remote_asks::forget_unanswered`] must keep.
pub async fn restore_held(sink: &Sink) -> Vec<String> {
    let Ok(home) = store::get_home_app_dir().await else { return Vec::new() };
    let items = match store::read_index().await {
        Ok(items) => items,
        Err(e) => {
            // Unread, nothing can be judged gone, so nothing is kept from now on either.
            eprintln!("[restart] could not restore what was held: {e:#}");
            return Vec::new();
        }
    };
    let live: HashSet<String> = items.into_iter().filter(|i| !i.archived).map(|i| i.session_id).collect();
    crate::session::restore_queues(&home, &live, sink)
}

/// After [`sweep`]: the asks the last server left armed, kept for the sessions
/// this start resumes. Any other has no turn left to answer it, and its next
/// turn, whenever the reader starts one, would answer something else. The far
/// questions they hold come back, for `remote_asks::forget_unanswered`.
pub async fn restore_asks() -> Vec<String> {
    let Ok(home) = store::get_home_app_dir().await else { return Vec::new() };
    crate::bots::talk::restore(home.join("asks.json"), resumes)
}

/// The sessions this start resumes, for routines: a run resumed in its own
/// session is not also run again.
static RESUMING: OnceLock<HashSet<String>> = OnceLock::new();

/// Whether this start is resuming `session_id`.
pub fn resumes(session_id: &str) -> bool {
    RESUMING.get().is_some_and(|ids| ids.contains(session_id))
}

/// Finds every session the last exit cut and schedules its resume, or logs
/// why it does not resume. `reset` is what [`store::reset_in_progress_sessions`]
/// just reset. Runs at start, before the stall judge and the routines, which
/// both read what it writes.
pub async fn sweep(reset: Vec<String>, sink: &Sink) {
    let resumed = match sweep_in(reset, sink).await {
        Ok(resumed) => resumed,
        Err(e) => {
            eprintln!("[restart] could not sweep: {e:#}");
            HashSet::new()
        }
    };
    let _ = RESUMING.set(resumed);
}

async fn sweep_in(reset: Vec<String>, sink: &Sink) -> Result<HashSet<String>> {
    let home = store::get_home_app_dir().await?;
    let exit: Option<ExitNote> =
        take(&home.join(EXIT_FILE)).and_then(|bytes| serde_json::from_slice(&bytes).ok());
    let stop = take(&home.join(wain_proto::STOP_FILE)).map(|bytes| String::from_utf8_lossy(&bytes).trim().to_string());
    let now = Utc::now();
    let looping = note_start(&home, now);

    let items = store::read_index().await?;
    let mut cut_ids: HashSet<&str> = reset.iter().map(String::as_str).collect();
    if let Some(exit) = &exit {
        cut_ids.extend(exit.cut.keys().map(String::as_str));
    }
    // A resume an earlier start scheduled that never went out, the server
    // going down again first: judged again, and staggered with the rest.
    let waiting = |i: &SessionIndexItem| i.cut.is_some() && i.continue_pending();
    let cuts: Vec<&SessionIndexItem> =
        items.iter().filter(|i| cut_ids.contains(i.session_id.as_str()) || waiting(i)).collect();
    if cuts.is_empty() {
        return Ok(HashSet::new());
    }

    let stopped = match stop.as_deref() {
        Some("quit") => Some(CutCause::Quit),
        Some(_) => Some(CutCause::ServerStop),
        None if sandbox_stopped(&home).await => Some(CutCause::SandboxStop),
        None => None,
    };
    let alive = agents_alive();
    let mut resume = Vec::new();
    let mut reports = Vec::new();
    for item in cuts {
        let kind = kind_of(item).await;
        let id = &item.session_id;
        // Never resumed and never drawn: settled, an agent this build cannot
        // run, a folder that is gone, or an agent that outlived the server
        // and would share the conversation with a second one.
        // A settled one is not reported either: its bot let it go.
        let skipped = if item.archived {
            Some(None)
        } else if !item.harness.names_a_cli() {
            Some(Some("this Wain cannot run its agent"))
        } else if !tokio::fs::metadata(&item.cwd).await.is_ok_and(|m| m.is_dir()) {
            Some(Some("its folder is gone"))
        } else if alive.contains(&(id.clone(), program(item.harness).to_string())) {
            Some(Some("its agent from before the restart is still running, cut off from Wain"))
        } else {
            None
        };
        if let Some(why) = skipped {
            track(item, kind, "skipped", None);
            if let Some(why) = why {
                reports.push((id.clone(), why.to_string()));
            }
            continue;
        }

        let earlier = item.cut.as_ref().filter(|_| waiting(item));
        let in_exit = exit.as_ref().and_then(|e| e.cut.get(id).map(|subagents| (e, subagents)));
        let subagents = match (earlier, in_exit) {
            (Some(cut), _) => cut.subagents.clone(),
            (None, Some((_, subagents))) => subagents.clone(),
            (None, None) => logged_subagents(id).await,
        };
        let (at, log_end) = match (earlier, &exit) {
            (Some(cut), _) => (cut.at.clone(), cut.log_end),
            (None, Some(exit)) => (exit.at.clone(), None),
            (None, None) => abrupt_boundary(id, now).await,
        };
        let cause = stopped
            .or(earlier.map(|c| c.cause))
            .or(exit.as_ref().map(|e| e.cause))
            .unwrap_or(CutCause::Crash);
        let cut = Cut { cause, subagents, at, log_end };
        let outcome = judge(&cut, item.resumed_at.as_deref(), stopped.is_some(), looping, now);
        track(item, kind, outcome_name(outcome), Some(cause));
        if outcome == CutOutcome::Resumed {
            resume.push((item, cut, kind));
            continue;
        }
        if let Ok(seq) = store::next_seq_by_session_id(id).await {
            log_line(id, item.harness, seq, outcome, &cut, sink).await;
        }
        // A bot's task says why on its row of the bot's "Waiting on you" card,
        // and a need also keeps the stall judge from waking the bot about it.
        let need = (kind == "bot_task").then(|| need_line(outcome).to_string());
        match store::set_cut(id, &now.to_rfc3339(), true, cut, need).await {
            Ok(Some(written)) => {
                sink.emit(SESSION_CHANGED, &written).ok();
            }
            Ok(None) => {}
            Err(e) => eprintln!("[restart] {id}: {e:#}"),
        }
        reports.push((id.clone(), not_resumed(outcome, cause).to_string()));
    }

    // Bot chats last, so a bot finds its tasks already working.
    resume.sort_by_key(|(_, _, kind)| *kind == "bot_chat");
    let mut resumed = HashSet::new();
    for (n, (item, cut, _)) in resume.iter().enumerate() {
        let at = (now + FIRST + GAP * (n / 2) as i32).to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
        match store::set_cut(&item.session_id, &at, false, cut.clone(), None).await {
            Ok(Some(written)) => {
                sink.emit(SESSION_CHANGED, &written).ok();
                resumed.insert(item.session_id.clone());
            }
            Ok(None) => {}
            Err(e) => eprintln!("[restart] could not schedule {}: {e:#}", item.session_id),
        }
    }

    // After the resumes, so a report never wakes a bot chat ahead of them.
    // A task that resumes reports when its resumed turn ends, as any does.
    // None after a deliberate stop or in a loop: a report is a send, which
    // wakes the bot chat, and that is the very model call both hold back.
    if !reports.is_empty() && stopped.is_none() && !looping {
        let wait = (FIRST + GAP * (resume.len() / 2 + 1) as i32).to_std().unwrap_or_default();
        let sink = sink.clone();
        tokio::spawn(async move {
            tokio::time::sleep(wait).await;
            for (id, why) in reports {
                let text = format!("(this task was cut off mid-turn by a server restart and has not resumed: {why}. The user can resume it.)");
                if let Err(e) = crate::orchestration::report_to_parent(id, text, sink.clone()).await {
                    eprintln!("[restart] report: {e:#}");
                }
            }
        });
    }
    Ok(resumed)
}

/// What becomes of one cut. `stopped` is a deliberate stop, which outranks
/// everything; `looping` is the server's own crash-loop guard.
fn judge(cut: &Cut, resumed_at: Option<&str>, stopped: bool, looping: bool, now: DateTime<Utc>) -> CutOutcome {
    let at = parse(&cut.at).unwrap_or(now);
    if stopped {
        CutOutcome::Stopped
    } else if looping {
        CutOutcome::CrashLoop
    } else if now - at > MAX_AGE {
        CutOutcome::TooOld
    } else if resumed_at.and_then(parse).is_some_and(|r| r <= at && at - r < AGAIN_WITHIN) {
        CutOutcome::CutAgain
    } else {
        CutOutcome::Resumed
    }
}

/// How the wire spells `outcome`.
fn outcome_name(outcome: CutOutcome) -> &'static str {
    match outcome {
        CutOutcome::Resumed => "resumed",
        CutOutcome::CutAgain => "cut_again",
        CutOutcome::Stopped => "stopped",
        CutOutcome::TooOld => "too_old",
        CutOutcome::CrashLoop => "crash_loop",
    }
}

/// The reason a bot hears for its task not resuming.
fn not_resumed(outcome: CutOutcome, cause: CutCause) -> &'static str {
    match (outcome, cause) {
        (CutOutcome::Stopped, CutCause::Quit) => "Wain was quit completely",
        (CutOutcome::Stopped, CutCause::SandboxStop) => "its sandbox stopped on its timer",
        (CutOutcome::Stopped, _) => "the server was stopped with `wain server stop`",
        (CutOutcome::CutAgain, _) => "it was cut off again within ten minutes of resuming, so it stays put to avoid a loop",
        (CutOutcome::TooOld, _) => "the cut was more than a day ago",
        (CutOutcome::CrashLoop, _) => "the server started three times in fifteen minutes",
        (CutOutcome::Resumed, _) => "it resumed",
    }
}

/// A not-resumed task's need line on its bot's card, as the reader reads it.
fn need_line(outcome: CutOutcome) -> &'static str {
    match outcome {
        CutOutcome::CutAgain => "Cut off by a restart twice",
        CutOutcome::Stopped => "Stopped with the server",
        _ => "Cut off by a restart",
    }
}

/// Logs the `restart_cut` line. `seq` is the caller's, from the live child's
/// counter where there is one.
pub async fn log_line(session_id: &str, harness: Harness, seq: u64, outcome: CutOutcome, cut: &Cut, app: &Sink) {
    let machine = Some(crate::platform::hostname()).filter(|h| !h.is_empty());
    let payload =
        AgentEventPayload::RestartCut {
            outcome,
            cause: cut.cause,
            subagents: cut.subagents.clone(),
            machine,
            // Whole seconds, which every client's date parser reads.
            at: parse(&cut.at).map(|t| t.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)),
        };
    let event = AgentEvent::mint(session_id.to_string(), harness, seq, None, None, payload);
    app.emit("agent_event", &event).ok();
    if let Err(e) = store::append_session_event(session_id, event).await {
        eprintln!("[restart] {session_id}: {e:#}");
    }
}

/// The hidden prompt that resumes a cut session.
pub async fn prompt(item: &SessionIndexItem, cut: &Cut) -> String {
    format!("{}Then carry on.]", told(item, cut).await)
}

/// What a send beating the resume carries ahead of its own words.
pub async fn note(item: &SessionIndexItem, cut: &Cut) -> String {
    format!("{}Then answer the message below.]\n\n", told(item, cut).await)
}

async fn told(item: &SessionIndexItem, cut: &Cut) -> String {
    let turn = last_turn(item, cut).await;
    words(item.harness, cut, &turn)
}

/// What the log says the cut turn was doing.
#[derive(Debug, Default, PartialEq)]
struct CutTurn {
    /// The tool call it left open, as one line.
    call: Option<String>,
    /// The newest prompt, where the reader or a relay wrote it.
    asked: Option<String>,
    /// The messages joined into the request that opened this turn, oldest first.
    queued_batch: Vec<String>,
    /// Prompts it was handed mid-turn and never read (#165).
    unread: Vec<String>,
}

/// [`told`]'s text, given what the log says the cut turn was doing.
fn words(harness: Harness, cut: &Cut, turn: &CutTurn) -> String {
    let (call, asked) = (turn.call.as_deref(), turn.asked.as_deref());
    let went = match cut.cause {
        CutCause::Update => "restarted for an update",
        CutCause::Quit | CutCause::ServerStop | CutCause::SandboxStop => "stopped",
        CutCause::Restart | CutCause::Crash => "restarted",
    };
    let mut text = format!(
        "[Wain: Wain's server {went} and cut your last turn off. Your processes and background tasks were stopped. "
    );
    if let Some(call) = call {
        text += &format!("The call running at the cut was `{call}`, and the restart stopped it. ");
    }
    if !cut.subagents.is_empty() {
        let names: Vec<String> = cut.subagents.iter().map(|d| format!("\"{d}\"")).collect();
        text += &format!("Background subagents that were stopped: {}. ", names.join(", "));
    }
    // fx killed outright may not have written the prompt it was working on to
    // its own history (harness/fx/fixtures/README.md), so it is said again.
    if !turn.queued_batch.is_empty() {
        text += "In case your history lost it, these are the messages you were working on, in order:\n\n";
        for message in &turn.queued_batch {
            text += &format!("<message>\n{message}\n</message>\n\n");
        }
    } else if let (Harness::Fx, Some(asked)) = (harness, asked) {
        text += &format!("In case your history lost it, the message you were working on was:\n\n<message>\n{asked}\n</message>\n\n");
    }
    // fx takes none mid-turn: its prompts wait in Wain's queue for the turn's end.
    if !matches!(harness, Harness::Fx) && !turn.unread.is_empty() {
        text += "These messages reached you during that turn after the last tool result you saw, so you never read them:\n\n";
        for message in &turn.unread {
            text += &format!("<message>\n{message}\n</message>\n\n");
        }
    }
    text += "Before you redo anything, check whether it already happened: a push, deploy, merge, migration, sent message or posted comment. Don't repeat one that took effect. ";
    if !cut.subagents.is_empty() {
        text += "Restart the subagents you still need. ";
    }
    text
}

/// What the newest turn was doing when it was cut.
async fn last_turn(item: &SessionIndexItem, cut: &Cut) -> CutTurn {
    let at = cut.log_end.is_none().then(|| parse(&cut.at)).flatten();
    let mut excluded_prompts = HashSet::new();
    if matches!(item.harness, Harness::Fx | Harness::OpenCode) {
        match queued_turn_at_cut(item, at, cut.log_end, &mut excluded_prompts).await {
            Ok(Some(turn)) => return turn,
            Ok(None) => {}
            Err(err) => eprintln!("[restart] {}: {err:#}", item.session_id),
        }
    }
    let found = store::find_newest_before(&item.session_id, cut.log_end, |events| {
        cut_turn(events, &item.cwd, at, &excluded_prompts)
    });
    found.await.ok().flatten().unwrap_or_default()
}

/// Reconstructs the interrupted RPC batch and any later activity without borrowing prompts from older sends.
async fn queued_turn_at_cut(
    item: &SessionIndexItem,
    cut: Option<DateTime<Utc>>,
    log_end: Option<u64>,
    excluded_prompts: &mut HashSet<String>,
) -> Result<Option<CutTurn>> {
    use AgentEventPayload as P;
    let mut failed = HashSet::new();
    let mut after = Vec::new();
    let found = store::find_newest_before(&item.session_id, log_end, |events| {
        for e in events.iter().rev().filter(|e| e.subagent.is_none()) {
            let before = before_cut(e, cut);
            match &e.payload {
                // A shutdown can record the write failure after it records the cut.
                P::QueuedTurnHandoffFailed { handoff_id, message_ids } => {
                    failed.insert(handoff_id.clone());
                    if let Some(ids) = message_ids {
                        excluded_prompts.extend(ids.iter().cloned());
                    }
                }
                P::QueuedTurnHandoff { message_ids } if !before || failed.contains(&e.id) => {
                    excluded_prompts.extend(message_ids.iter().cloned());
                }
                _ if !before => continue,
                P::TurnCompleted { .. } | P::RestartCut { .. } => return Some(None),
                P::QueuedTurnHandoff { message_ids } => {
                    return Some((!message_ids.is_empty()).then(|| message_ids.clone()));
                }
                P::ToolCallStarted { .. } | P::ToolCallCompleted { .. } | P::UserMessage { queued: false, .. } => {
                    after.push(e.clone());
                }
                _ => {}
            }
        }
        None
    }).await?.flatten();
    let Some(ids) = found else { return Ok(None) };

    let mut remaining: HashSet<_> = ids.iter().map(String::as_str).collect();
    let mut prompts = HashMap::new();
    store::find_newest_before(&item.session_id, log_end, |events| {
        for e in events {
            if let P::UserMessage { text, kickoff, queued: true, .. } = &e.payload {
                if e.subagent.is_none() && before_cut(e, cut) && remaining.remove(e.id.as_str()) && !kickoff {
                    prompts.insert(e.id.clone(), text.clone());
                }
            }
        }
        remaining.is_empty().then_some(())
    }).await?;

    after.reverse();
    let (call, unread) = cut_activity(&after, &item.cwd, cut, None, excluded_prompts);
    Ok(Some(CutTurn {
        call,
        asked: None,
        queued_batch: ids.into_iter().filter_map(|id| prompts.remove(&id)).collect(),
        unread,
    }))
}

fn before_cut(event: &AgentEvent, cut: Option<DateTime<Utc>>) -> bool {
    cut.zip(parse(&event.ts)).is_none_or(|(cut, ts)| ts < cut)
}

/// [`last_turn`] over one page of the log, oldest first; `None` where the page
/// holds no prompt, so the caller reads further back. The cut turn starts at
/// the newest prompt sent with no turn running, or the newest turn end where
/// later: a prompt sent mid-turn opens nothing, and a call an earlier turn left
/// open was not cut. A result or turn end logged from `cut` on is the exit's
/// own doing: a graceful one kills the running call before its agent goes.
fn cut_turn(
    events: &[AgentEvent],
    cwd: &str,
    cut: Option<DateTime<Utc>>,
    excluded_prompts: &HashSet<String>,
) -> Option<CutTurn> {
    use AgentEventPayload as P;
    let prompt = |e: &AgentEvent| {
        e.subagent.is_none()
            && matches!(e.payload, P::UserMessage { .. })
            && before_cut(e, cut)
            && !excluded_prompts.contains(&e.id)
    };
    let newest = events.iter().rposition(prompt);
    // A page holding mid-turn prompts alone starts its turn at its first.
    let at = events
        .iter()
        .rposition(|e| prompt(e) && matches!(e.payload, P::UserMessage { queued: false, .. }))
        .or_else(|| events.iter().position(prompt));
    let completed = events
        .iter()
        .rposition(|e| e.subagent.is_none() && before_cut(e, cut) && matches!(e.payload, P::TurnCompleted { .. }));
    let from = at.max(completed)?;
    let after = &events[from + 1..];
    let asked = newest.filter(|&i| i >= from).and_then(|i| match &events[i].payload {
        P::UserMessage { text, kickoff: false, .. } => Some(text.clone()),
        _ => None,
    });
    let opener = (Some(from) != at).then(|| after.iter().position(prompt)).flatten();
    let (call, unread) = cut_activity(after, cwd, cut, opener, excluded_prompts);
    Some(CutTurn { call, asked, unread, ..Default::default() })
}

/// The tool a restart cut and the later prompts still waiting to be read.
fn cut_activity(
    after: &[AgentEvent],
    cwd: &str,
    cut: Option<DateTime<Utc>>,
    opener: Option<usize>,
    excluded_prompts: &HashSet<String>,
) -> (Option<String>, Vec<String>) {
    use AgentEventPayload as P;
    let main = |e: &&AgentEvent| e.subagent.is_none();
    let before = |e: &AgentEvent| before_cut(e, cut);
    let done: HashSet<&str> = after
        .iter()
        .filter(|e| before(e))
        .filter_map(|e| match &e.payload {
            P::ToolCallCompleted { call_id, .. } => Some(call_id.as_str()),
            _ => None,
        })
        .collect();
    let call = after.iter().rev().filter(main).filter(|e| before(e)).find_map(|e| match &e.payload {
        P::ToolCallStarted { call_id, name, tool_type, input, title, .. } if !done.contains(call_id.as_str()) => {
            let line = crate::bots::tool_line(name, *tool_type, input, title.as_deref(), cwd);
            Some(line.trim_start_matches("- ").to_string())
        }
        _ => None,
    });
    // An agent takes a prompt sent mid-turn in at its next tool result, so one
    // sent after the last result the cut let through was never read.
    let read = after.iter().rposition(|e| main(&e) && before(e) && matches!(e.payload, P::ToolCallCompleted { .. }));
    let unread = after
        .iter()
        .enumerate()
        .filter(|(i, e)| read.is_none_or(|r| *i > r) && opener != Some(*i) && before(e))
        .filter_map(|(_, e)| match &e.payload {
            P::UserMessage { text, kickoff: false, .. } if e.subagent.is_none() && !excluded_prompts.contains(&e.id) => {
                Some(text.clone())
            }
            _ => None,
        })
        .collect();
    (call, unread)
}

/// The subagents a crash left out, off the newest task set the log holds:
/// the exit that would have noted them never ran.
async fn logged_subagents(session_id: &str) -> Vec<String> {
    let found = store::find_newest(session_id, |events| {
        events.iter().rev().find_map(|e| match &e.payload {
            AgentEventPayload::BackgroundTasksChanged { tasks } => Some(crate::session::subagents_of(tasks)),
            _ => None,
        })
    });
    found.await.ok().flatten().unwrap_or_default()
}

/// Captures log order for crash recovery. Modification time is only an estimate for display and retry age.
pub(crate) async fn abrupt_boundary(session_id: &str, now: DateTime<Utc>) -> (String, Option<u64>) {
    let metadata = match store::get_session_path(session_id).await {
        Ok(path) => tokio::fs::metadata(path).await.ok(),
        Err(_) => None,
    };
    let at = metadata.as_ref().and_then(|m| m.modified().ok()).map(DateTime::<Utc>::from).unwrap_or(now);
    (at.to_rfc3339(), Some(metadata.map_or(0, |m| m.len())))
}

/// One event per cut session: what it was and what became of it. Never its
/// text, title or path.
fn track(item: &SessionIndexItem, kind: &str, outcome: &str, cause: Option<CutCause>) {
    crate::analytics::track(
        "restart_cut",
        json!({ "harness": item.harness, "kind": kind, "outcome": outcome, "cause": cause }),
    );
}

/// `session`, `bot_chat`, `bot_task` or `routine`.
async fn kind_of(item: &SessionIndexItem) -> &'static str {
    if item.routine_run.is_some() {
        "routine"
    } else if crate::bots::chat_bot(item).await.is_some() {
        "bot_chat"
    } else if crate::bots::in_bot_tree(item).await {
        "bot_task"
    } else {
        "session"
    }
}

/// Records this start, answering whether it is the third in fifteen minutes:
/// a server crash-looping, where each session's own guard alone would still
/// let every cut session take the server down once.
fn note_start(home: &Path, now: DateTime<Utc>) -> bool {
    let path = home.join(STARTS_FILE);
    let mut starts: Vec<i64> = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    starts.retain(|&t| now.timestamp() - t < LOOP_WINDOW.num_seconds());
    starts.push(now.timestamp());
    if let Ok(bytes) = serde_json::to_vec(&starts) {
        let _ = std::fs::write(&path, bytes);
    }
    starts.len() >= LOOP_STARTS
}

/// A Wain Cloud machine stops on its provider's timer or is rebuilt from a
/// saved disk, and either way it was booted since the last server started.
/// Counted as a deliberate stop: a resume on wake would spend a model call
/// nobody asked for.
async fn sandbox_stopped(home: &Path) -> bool {
    booted_since(&home.join(crate::serve::PORT_FILE)) && crate::cloud_machine::machine_id().await.is_some()
}

/// Whether the machine booted after `file` was last written.
#[cfg(target_os = "linux")]
fn booted_since(file: &Path) -> bool {
    let Ok(stat) = std::fs::read_to_string("/proc/stat") else { return false };
    let Some(boot) = stat.lines().find_map(|l| l.strip_prefix("btime ")?.trim().parse::<u64>().ok()) else {
        return false;
    };
    let Ok(written) = std::fs::metadata(file).and_then(|m| m.modified()) else { return false };
    written.duration_since(std::time::UNIX_EPOCH).is_ok_and(|w| w.as_secs() < boot)
}

#[cfg(not(target_os = "linux"))]
fn booted_since(_: &Path) -> bool {
    false
}

/// The program name each harness's agent runs as.
fn program(harness: Harness) -> &'static str {
    match harness {
        Harness::ClaudeCode => "claude",
        Harness::Codex => "codex",
        Harness::Pi => "pi",
        Harness::Fx => "fx",
        Harness::Grok => "grok",
        Harness::OpenCode => "opencode",
        Harness::Other(_) => "",
    }
}

/// Agents still running from a server killed outright, by session id and
/// program name. A Linux server with no cgroup around it leaves them, where
/// systemd and launchd take the whole tree. Every agent carries its session in
/// `WAIN_SESSION_ID`, and so does everything it starts, so the program name
/// tells the agent from a dev server it left. Only Linux reads another
/// process's environment cheaply; elsewhere none is found.
// shortcut: Windows' killed server leaves orphans too, and they are not seen;
// reading a process's environment there means its PEB.
fn agents_alive() -> HashSet<(String, String)> {
    #[allow(unused_mut)]
    let mut alive = HashSet::new();
    #[cfg(target_os = "linux")]
    for entry in std::fs::read_dir("/proc").into_iter().flatten().flatten() {
        let Ok(environ) = std::fs::read(entry.path().join("environ")) else { continue };
        let Some(session) = environ.split(|&b| b == 0).find_map(|v| v.strip_prefix(b"WAIN_SESSION_ID=")) else {
            continue;
        };
        let Ok(cmdline) = std::fs::read(entry.path().join("cmdline")) else { continue };
        let session = String::from_utf8_lossy(session).into_owned();
        // A script runs as its interpreter, `node /path/claude`, so its name
        // is the second word.
        for word in cmdline.split(|&b| b == 0).take(2) {
            let name = Path::new(&*String::from_utf8_lossy(word)).file_name().map(|n| n.to_string_lossy().into_owned());
            if let Some(name) = name {
                alive.insert((session.clone(), name));
            }
        }
    }
    alive
}

/// Reads and deletes `path`, a note for this start alone.
fn take(path: &Path) -> Option<Vec<u8>> {
    let bytes = std::fs::read(path).ok()?;
    let _ = std::fs::remove_file(path);
    Some(bytes)
}

fn parse(at: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(at).ok().map(|t| t.with_timezone(&Utc))
}

fn now() -> String {
    Utc::now().to_rfc3339()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cut(at: DateTime<Utc>) -> Cut {
        Cut { cause: CutCause::Crash, subagents: vec![], at: at.to_rfc3339(), log_end: None }
    }

    #[test]
    fn a_cut_resumes_once_and_not_when_stopped_old_or_looping() {
        let now = Utc::now();
        let fresh = cut(now - Duration::minutes(1));
        assert_eq!(judge(&fresh, None, false, false, now), CutOutcome::Resumed);
        assert_eq!(judge(&fresh, None, true, true, now), CutOutcome::Stopped, "a deliberate stop outranks all");
        assert_eq!(judge(&fresh, None, false, true, now), CutOutcome::CrashLoop);
        assert_eq!(judge(&cut(now - Duration::hours(25)), None, false, false, now), CutOutcome::TooOld);

        let resumed = (now - Duration::minutes(6)).to_rfc3339();
        assert_eq!(judge(&fresh, Some(&resumed), false, false, now), CutOutcome::CutAgain, "cut 5 min after its resume");
        let long_ago = (now - Duration::minutes(30)).to_rfc3339();
        assert_eq!(judge(&fresh, Some(&long_ago), false, false, now), CutOutcome::Resumed, "cut 29 min after its resume");
        let later = (now + Duration::minutes(1)).to_rfc3339();
        assert_eq!(judge(&fresh, Some(&later), false, false, now), CutOutcome::Resumed, "a resume after the cut is not this cut's");
    }

    #[test]
    fn the_third_start_in_fifteen_minutes_is_a_loop() {
        let home = std::env::temp_dir().join(format!("wain-restart-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&home).unwrap();
        let t = Utc::now();
        assert!(!note_start(&home, t));
        assert!(!note_start(&home, t + Duration::minutes(5)));
        assert!(note_start(&home, t + Duration::minutes(10)));
        // The first two have aged out by now.
        assert!(!note_start(&home, t + Duration::minutes(40)));
        std::fs::remove_dir_all(&home).ok();
    }

    fn event(seq: u64, payload: serde_json::Value) -> AgentEvent {
        let payload: AgentEventPayload = serde_json::from_value(payload).unwrap();
        AgentEvent::mint("s".into(), Harness::Fx, seq, None, None, payload)
    }

    fn prompt_event(seq: u64, text: &str, kickoff: bool) -> AgentEvent {
        event(seq, json!({
            "type": "user_message", "text": text, "images": [], "issues": [], "baseline": null,
            "queued": false, "from": null, "cwd": null, "kickoff": kickoff,
        }))
    }

    /// A prompt sent while a turn ran, or handed over by a flush.
    fn queued_event(seq: u64, text: &str) -> AgentEvent {
        event(seq, json!({
            "type": "user_message", "text": text, "images": [], "issues": [], "baseline": null,
            "queued": true, "from": null, "cwd": null, "kickoff": false,
        }))
    }

    fn turn_end(seq: u64) -> AgentEvent {
        event(seq, json!({
            "type": "turn_completed", "status": "success", "stopReason": null, "finalText": null,
            "usage": null, "durationMs": null, "head": null, "authFailed": false,
        }))
    }

    fn call_of(turn: Option<CutTurn>) -> Option<String> {
        turn.unwrap().call
    }

    fn started(seq: u64, id: &str, command: &str) -> AgentEvent {
        event(seq, json!({
            "type": "tool_call_started", "callId": id, "name": "Bash", "toolType": "shell",
            "input": { "command": command }, "rawInput": null, "title": null,
        }))
    }

    fn done(seq: u64, id: &str) -> AgentEvent {
        event(seq, json!({
            "type": "tool_call_completed", "callId": id,
            "result": { "text": "", "isError": false },
        }))
    }

    #[test]
    fn the_cut_call_is_the_one_left_open_in_the_newest_turn() {
        let events = [
            prompt_event(0, "ship it", false),
            started(1, "a", "cargo test"),
            done(2, "a"),
            started(3, "b", "git push origin main"),
        ];
        let turn = cut_turn(&events, "/p", None, &HashSet::new()).unwrap();
        assert_eq!(turn.call.as_deref(), Some("ran git push origin main"));
        assert_eq!(turn.asked.as_deref(), Some("ship it"));
        assert!(turn.unread.is_empty());

        let mut ended = events.to_vec();
        ended.push(turn_end(4));
        assert_eq!(call_of(cut_turn(&ended, "/p", None, &HashSet::new())), None, "a call left open before the turn ended was not cut");

        let resumed = [prompt_event(0, "[Wain: …]", true), started(1, "c", "ls")];
        assert_eq!(
            cut_turn(&resumed, "/p", None, &HashSet::new()).unwrap(),
            CutTurn { call: Some("ran ls".into()), ..Default::default() },
            "Wain's own prompt is not restated",
        );
        assert_eq!(cut_turn(&[started(0, "d", "ls")], "/p", None, &HashSet::new()), None, "no prompt on the page: read further back");

        let mut killed = ended.clone();
        killed.insert(4, done(4, "b"));
        for (e, ts) in killed.iter_mut().zip(["12:00:00", "12:00:01", "12:00:02", "12:00:03", "12:00:09", "12:00:09"]) {
            e.ts = format!("2026-12-02T{ts}.000Z");
        }
        let exit = parse("2026-12-02T12:00:05+00:00");
        assert_eq!(call_of(cut_turn(&killed, "/p", None, &HashSet::new())), None);
        assert_eq!(
            call_of(cut_turn(&killed, "/p", exit, &HashSet::new())).as_deref(),
            Some("ran git push origin main"),
            "a result and a turn end the exit's own kill logged leave the call cut",
        );
    }

    /// A prompt sent while a tool ran is taken in at that tool's result, so
    /// one the cut beat was never read, and the call it arrived during is
    /// still the cut call (#165).
    #[test]
    fn a_prompt_sent_mid_tool_is_unread_and_opens_no_turn() {
        let events = [
            prompt_event(0, "ship it", false),
            started(1, "a", "cargo test"),
            queued_event(2, "also bump the version"),
            done(3, "a"),
            started(4, "b", "git push origin main"),
            queued_event(5, "and tag it"),
        ];
        let turn = cut_turn(&events, "/p", None, &HashSet::new()).unwrap();
        assert_eq!(turn.call.as_deref(), Some("ran git push origin main"));
        assert_eq!(turn.asked.as_deref(), Some("and tag it"));
        assert_eq!(turn.unread, ["and tag it"], "the first was read at cargo test's result");

        // A turn a flush opened after a turn end: its first prompt opened it.
        let flushed = [
            prompt_event(0, "ship it", false),
            turn_end(1),
            queued_event(2, "first"),
            queued_event(3, "second"),
            started(4, "c", "ls"),
        ];
        let turn = cut_turn(&flushed, "/p", None, &HashSet::new()).unwrap();
        assert_eq!(turn.call.as_deref(), Some("ran ls"));
        assert_eq!(turn.unread, ["second"]);

        let plain = Cut { cause: CutCause::Crash, subagents: vec![], at: now(), log_end: None };
        let text = words(Harness::ClaudeCode, &plain, &turn);
        assert!(text.contains("so you never read them:\n\n<message>\nsecond\n</message>"));
        assert!(!words(Harness::Fx, &plain, &turn).contains("never read"), "fx's wait in Wain's queue");
    }

    #[test]
    fn the_resume_names_the_call_the_subagents_and_restates_for_fx() {
        let cut = Cut { cause: CutCause::Update, subagents: vec!["Review the diff".into()], at: now(), log_end: None };
        let turn = CutTurn { call: Some("ran git push".into()), asked: Some("ship it".into()), ..Default::default() };
        let text = words(Harness::Fx, &cut, &turn);
        assert!(text.starts_with("[Wain: Wain's server restarted for an update and cut your last turn off."));
        assert!(text.contains("The call running at the cut was `ran git push`, and the restart stopped it."));
        assert!(text.contains(r#"Background subagents that were stopped: "Review the diff"."#));
        assert!(text.contains("<message>\nship it\n</message>"));
        assert!(text.contains("Restart the subagents you still need."));

        let plain = Cut { cause: CutCause::Crash, subagents: vec![], at: now(), log_end: None };
        let text = words(Harness::ClaudeCode, &plain, &CutTurn { asked: Some("ship it".into()), ..Default::default() });
        assert!(!text.contains("<message>"), "only fx is told its prompt again");
        assert!(!text.contains("subagents"));
        assert!(text.contains("check whether it already happened"));
    }

    #[test]
    fn an_unknown_cause_on_the_index_reads_as_a_restart() {
        let cut: Cut = serde_json::from_str(r#"{"cause":"solar_flare","at":"2026-12-02T10:00:00Z"}"#).unwrap();
        assert_eq!(cut.cause, CutCause::Restart);
        let cut: Cut = serde_json::from_str(r#"{"cause":"update","at":"2026-12-02T10:00:00Z"}"#).unwrap();
        assert_eq!(cut.cause, CutCause::Update);
    }
}
