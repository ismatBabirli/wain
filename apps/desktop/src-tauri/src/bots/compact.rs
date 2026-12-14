//! Compacts a chat while its prompt cache is still warm, or on the next send
//! into one whose cache has already gone cold (#515, extending #131).
//!
//! A chat that sits idle past its provider's prompt-cache lifetime pays to
//! re-write the whole context on the next message. Compacting shortly before
//! that lapse is cheap (the summary reads the warm cache) and keeps the next
//! turn small; where the lapse already happened, compacting first still
//! shrinks every request after it.
//!
//! Judged off the chat's own log, not the live child: the idle reaper stops a
//! child after 15 minutes, long before a chat counts as idle here, and the
//! send path resumes it like any other. The machine running the chat decides:
//! this runs in the server (`serve.rs`), so desktop, phones and Cloud machines
//! share one behaviour. One setting gates it all
//! ([`crate::settings::AppSettings::idle_compaction_enabled`], on by default),
//! flipped from Settings → Agents on desktop, iPhone and Android alike.
//!
//! No harness Wain drives can write a summary and hold it unapplied (Claude
//! Code headless offers only an immediate `/compact`; OpenCode's background
//! summary is its own, not a host call), so the timer path applies at once,
//! as #131 always did. The precompute-and-apply-on-expiry pattern is not
//! available to a host app today.

use crate::{
    events::{AgentEvent, AgentEventPayload},
    harness::Harness,
    sink::Sink,
    store::SessionIndexItem,
};
use std::{path::PathBuf, time::Duration};

/// A chat qualifies over this many tokens, or over half its model's window
/// where that is smaller: a 150K chat on a 1M window qualifies, and so does a
/// 60K chat on a 100K window. Above about 30K the threshold is a question of
/// detail lost, not money — 100K is the line (#515).
pub const MIN_TOKENS: u64 = 100_000;

/// What the chat is sent. Claude Code, grok and OpenCode take it as their own
/// command; Codex, pi and fx are routed to their own compaction in the send
/// path.
pub const COMPACT: &str = "/compact";

/// Whether a send is a bare `/compact`, the one a harness's own compaction
/// call stands in for. Anything attached makes it a prompt for the model.
pub fn is_compact(prompt: &str, attachment_paths: &[String]) -> bool {
    prompt.trim() == COMPACT && attachment_paths.is_empty()
}

/// Why a Wain-started compaction is running, stamped onto its
/// `ContextCompacted` by the session layer: the row says why, and a harness
/// reports only its own `manual`/`auto`, which cannot tell Wain's timer from
/// Wain's compact-first.
pub const REASON_IDLE: &str = "idle";
/// See [`REASON_IDLE`]: the cold send's compact-first.
pub const REASON_BEFORE_SENDING: &str = "before_sending";

/// The reason marked for a session's next compaction, with when. A mark no
/// boundary claims within the window is dropped rather than stamping some
/// later manual compaction with a reason it never had.
static REASONS: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<String, (String, std::time::Instant)>>> =
    std::sync::LazyLock::new(Default::default);

/// How long a marked reason waits for its boundary.
const REASON_WINDOW: Duration = Duration::from_secs(15 * 60);

/// Notes that the compaction Wain is about to start in `session_id` runs for
/// `reason`. Called ahead of each of Wain's own `/compact` sends.
pub fn mark_reason(session_id: &str, reason: &str) {
    REASONS.lock().expect("reason registry poisoned").insert(session_id.to_string(), (reason.to_string(), std::time::Instant::now()));
}

/// Takes the reason marked for `session_id`, if one is still fresh.
pub fn take_reason(session_id: &str) -> Option<String> {
    let mut reasons = REASONS.lock().expect("reason registry poisoned");
    let (reason, at) = reasons.remove(session_id)?;
    (at.elapsed() <= REASON_WINDOW).then_some(reason)
}

/// Lowers both limits for testing: `WAIN_AUTO_COMPACT_IDLE_SECS` replaces
/// every harness's idle time (timer and cold alike),
/// `WAIN_AUTO_COMPACT_TOKENS` every harness's threshold, each with one value.
const IDLE_ENV: &str = "WAIN_AUTO_COMPACT_IDLE_SECS";
const TOKENS_ENV: &str = "WAIN_AUTO_COMPACT_TOKENS";

/// The idle and token overrides in force, if any.
fn limits() -> (Option<Duration>, Option<u64>) {
    let read = |key: &str| std::env::var(key).ok().and_then(|v| v.trim().parse::<u64>().ok());
    (read(IDLE_ENV).map(Duration::from_secs), read(TOKENS_ENV))
}

/// How long `harness` may sit idle before a compaction already worth starting
/// is given up on: long past a measured summary (~15s), short enough that a
/// send is never held hostage by one.
pub const COMPACT_TIMEOUT: Duration = Duration::from_secs(120);

/// How long the compact-first wait allows for a compaction to show any sign
/// of life (a turn opening, pi's flag, or the boundary itself) before reading
/// it as never started and letting the send go.
const START_GRACE: Duration = Duration::from_secs(20);

/// Whether a harness can be compacted on request. fx's is a child of its own,
/// started at its lowest threshold ([`crate::harness::fx::compact`]).
pub fn compacts(harness: Harness) -> bool {
    matches!(
        harness,
        Harness::ClaudeCode | Harness::Codex | Harness::Pi | Harness::Grok | Harness::OpenCode | Harness::Fx
    )
}

/// How long a provider keeps a prompt cache, as far as Wain can tell from
/// what the chat actually runs on. The timing follows from it:
/// [`CacheLifetime::compact_at`] is the timer that beats the lapse — `None`
/// where the lifetime is too short for a timer to pay — and
/// [`CacheLifetime::cold_after`] is when a send into the chat must assume the
/// cache is gone and compact first.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CacheLifetime {
    /// One hour: Claude Code on a subscription within plan usage.
    Hour,
    /// Thirty minutes: OpenAI's default for GPT-5.5 and later.
    ThirtyMinutes,
    /// Minutes: Claude Code on an API key or credits (5m), older OpenAI
    /// models (`in_memory`, 5–10m), Anthropic reached through pi/OpenCode
    /// (5m), and Grok — xAI publishes no TTL and entries can be evicted at
    /// any time, so no timer can reliably beat it.
    Short,
}

impl CacheLifetime {
    /// When the cache is gone: a send after this idle stretch compacts first.
    pub fn cold_after(self) -> Duration {
        match self {
            Self::Hour => Duration::from_secs(60 * 60),
            Self::ThirtyMinutes => Duration::from_secs(30 * 60),
            Self::Short => Duration::from_secs(5 * 60),
        }
    }

    /// When the timer compacts, just inside the lapse and with room for the
    /// summary itself. `None` on a short cache: by the time a minute-scale
    /// timer could fire, a 5-minute cache is already gone, and compacting
    /// then buys nothing a compact-first on the next send doesn't.
    pub fn compact_at(self) -> Option<Duration> {
        match self {
            // Claude Code's own terminal idle compaction fires at ~54m.
            Self::Hour => Some(Duration::from_secs(54 * 60)),
            Self::ThirtyMinutes => Some(Duration::from_secs(25 * 60)),
            Self::Short => None,
        }
    }
}

/// OpenAI's lifetime by model: GPT-5.5 and later keep a cache at least ~30
/// minutes (5.6+ guarantees 30m; 5.5 typically holds ~30m), earlier models
/// hold `in_memory` for 5–10 minutes. The model id is what the chat runs on,
/// so that is what is read — parsed loosely, since ids carry suffixes.
fn openai_lifetime(model: &str) -> CacheLifetime {
    let lower = model.to_ascii_lowercase();
    let Some(at) = lower.find("gpt-") else { return CacheLifetime::Short };
    let rest = &lower[at + 4..];
    let major: u32 = rest.chars().take_while(|c| c.is_ascii_digit()).collect::<String>().parse().unwrap_or(0);
    let minor: u32 = rest
        .trim_start_matches(|c: char| c.is_ascii_digit())
        .trim_start_matches('.')
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect::<String>()
        .parse()
        .unwrap_or(0);
    if (major, minor) >= (5, 5) { CacheLifetime::ThirtyMinutes } else { CacheLifetime::Short }
}

/// The provider a `provider/model` id names, lowercased, before the slash.
fn provider_of(model: &str) -> &str {
    match model.split('/').next() {
        Some(p) => p,
        None => model,
    }
}

/// What decides a Claude Code chat's lifetime, gathered off the machine
/// running it. Kept apart from the reading so the decision itself is one
/// pure function a test can pin.
#[derive(Debug, Default, PartialEq, Eq)]
struct ClaudeSignals {
    /// `1h` was asked for: `CLAUDE_CODE_PROMPT_CACHE_TTL=1h`,
    /// `ENABLE_PROMPT_CACHING_1H=1`, `promptCacheTtl: "1h"`, or a long pi-style
    /// retention reached Claude Code settings.
    force_hour: bool,
    /// `5m` was asked for, or caching is off (`FORCE_PROMPT_CACHING_5M`,
    /// `DISABLE_PROMPT_CACHING*`, TTL `5m`): every send is cold, which the
    /// short bucket already assumes.
    force_five: bool,
    /// An Anthropic API key is what the child runs on: process env, or the
    /// `env` map Claude Code itself reads in `~/.claude/settings.json`.
    api_key: bool,
    /// A subscription login: `CLAUDE_CODE_OAUTH_TOKEN`, or the credentials
    /// file an interactive sign-in leaves. On a Cloud machine the agent's own
    /// sign-in writes the same file, so this reads the same there.
    oauth: bool,
}

/// The lifetime those signals give. An explicit ask wins over how the chat
/// authenticates; an API key is five minutes even beside a stale login; and
/// with no evidence of a subscription the short bucket is the safe reading —
/// it only ever skips a timer, never invents one.
fn claude_lifetime(signals: &ClaudeSignals) -> CacheLifetime {
    if signals.force_five {
        return CacheLifetime::Short;
    }
    if signals.force_hour {
        return CacheLifetime::Hour;
    }
    if signals.api_key {
        return CacheLifetime::Short;
    }
    if signals.oauth {
        return CacheLifetime::Hour;
    }
    CacheLifetime::Short
}

/// Whether a value from the environment or Claude settings asks for an hour,
/// five minutes, or caching off. `1`/`0` truthiness is the CLI's own for the
/// `ENABLE_`/`FORCE_`/`DISABLE_` switches.
fn ttl_ask(value: &str) -> Option<CacheLifetime> {
    match value.trim().to_ascii_lowercase().as_str() {
        "1h" | "1hr" | "60m" => Some(CacheLifetime::Hour),
        "5m" | "5min" => Some(CacheLifetime::Short),
        _ => None,
    }
}

fn truthy(value: &str) -> bool {
    !matches!(value.trim().to_ascii_lowercase().as_str(), "" | "0" | "false" | "no")
}

/// The Claude signals in force on this machine: process env first, then the
/// `env` map and top-level keys of `~/.claude/settings.json` — the two places
/// the child being judged would itself read them from. Key *values* are never
/// kept, only that one is set.
fn claude_signals() -> ClaudeSignals {
    let mut signals = ClaudeSignals::default();
    let env = |key: &str| std::env::var(key).ok().filter(|v| !v.trim().is_empty());

    if env("CLAUDE_CODE_OAUTH_TOKEN").is_some() {
        signals.oauth = true;
    }
    if env("ANTHROPIC_API_KEY").is_some() || env("ANTHROPIC_AUTH_TOKEN").is_some() {
        signals.api_key = true;
    }
    apply_ttl_env(&mut signals, &env("CLAUDE_CODE_PROMPT_CACHE_TTL"));
    if env("FORCE_PROMPT_CACHING_5M").is_some_and(|v| truthy(&v)) {
        signals.force_five = true;
    }
    if env("ENABLE_PROMPT_CACHING_1H").is_some_and(|v| truthy(&v)) {
        signals.force_hour = true;
    }
    for key in ["DISABLE_PROMPT_CACHING", "DISABLE_PROMPT_CACHING_1H", "DISABLE_PROMPT_CACHING_5M"] {
        if env(key).is_some_and(|v| truthy(&v)) {
            signals.force_five = true;
        }
    }

    let dir = env("CLAUDE_CONFIG_DIR")
        .map(PathBuf::from)
        .or_else(|| std::env::home_dir().map(|h| h.join(".claude")));
    if let Some(dir) = dir {
        // A Mac keeps its interactive login in the Keychain, not this file
        // (`commands.rs` reads the same fact for its own sign-in detection),
        // so on macOS the absence of the file says nothing: what decides is
        // whether an API key is in force instead, which `claude_lifetime`
        // already ranks above the login.
        if dir.join(".credentials.json").is_file() || cfg!(target_os = "macos") {
            signals.oauth = true;
        }
        if let Ok(text) = std::fs::read_to_string(dir.join("settings.json")) {
            if let Ok(settings) = serde_json::from_str::<serde_json::Value>(&text) {
                if let Some(ttl) = settings.get("promptCacheTtl").and_then(|v| v.as_str()) {
                    apply_ttl_env(&mut signals, &Some(ttl.to_string()));
                }
                if let Some(env_map) = settings.get("env").and_then(|v| v.as_object()) {
                    let get = |k: &str| env_map.get(k).and_then(|v| v.as_str()).map(str::to_string);
                    apply_ttl_env(&mut signals, &get("CLAUDE_CODE_PROMPT_CACHE_TTL"));
                    if get("FORCE_PROMPT_CACHING_5M").is_some_and(|v| truthy(&v)) {
                        signals.force_five = true;
                    }
                    if get("ENABLE_PROMPT_CACHING_1H").is_some_and(|v| truthy(&v)) {
                        signals.force_hour = true;
                    }
                    if get("ANTHROPIC_API_KEY").is_some() || get("ANTHROPIC_AUTH_TOKEN").is_some() {
                        signals.api_key = true;
                    }
                }
            }
        }
    }
    signals
}

fn apply_ttl_env(signals: &mut ClaudeSignals, ttl: &Option<String>) {
    match ttl.as_deref().and_then(ttl_ask) {
        Some(CacheLifetime::Hour) => signals.force_hour = true,
        Some(_) => signals.force_five = true,
        None => {}
    }
}

/// The cache lifetime of a chat on `harness` running `model`, read off what
/// it runs on: Claude Code from the machine's env, settings and login (above);
/// Codex and OpenAI-backed pi/OpenCode from the model, whose cache retention
/// OpenAI sets per model; Anthropic reached through pi or OpenCode runs the
/// 5-minute API default (pi's long retention is an explicit opt-in, read from
/// its env); Grok's provider publishes no TTL, so it takes the short bucket.
pub fn lifetime_for(harness: Harness, model: &str) -> CacheLifetime {
    match harness {
        Harness::ClaudeCode => claude_lifetime(&claude_signals()),
        Harness::Codex => openai_lifetime(model),
        Harness::Pi | Harness::OpenCode => match provider_of(&model.to_ascii_lowercase()) {
            "openai" => openai_lifetime(model),
            "anthropic" if matches!(harness, Harness::Pi) => {
                match std::env::var("PI_CACHE_RETENTION").ok().as_deref() {
                    Some("long") => CacheLifetime::Hour,
                    _ => CacheLifetime::Short,
                }
            }
            _ => CacheLifetime::Short,
        },
        // xAI publishes no lifetime and evicts under load; a timer cannot
        // reliably beat an eviction, so Grok compacts first on a cold send.
        Harness::Grok => CacheLifetime::Short,
        // fx keeps the bucket the bot timer always gave it.
        Harness::Fx => CacheLifetime::ThirtyMinutes,
        Harness::Other(_) => CacheLifetime::Short,
    }
}

/// The tokens above which a chat is compacted, given its window: 100K, or
/// half the window where that is smaller.
fn threshold(max: Option<u64>, tokens: Option<u64>) -> u64 {
    if let Some(tokens) = tokens {
        return tokens;
    }
    match max.filter(|&max| max > 0) {
        Some(max) => MIN_TOKENS.min(max / 2),
        None => MIN_TOKENS,
    }
}

/// Whether `used` tokens over a `max` window qualify a chat for compaction.
fn qualifies(used: Option<u64>, max: Option<u64>, tokens: Option<u64>) -> bool {
    matches!((used, max), (Some(used), _) if used > threshold(max, tokens))
}

/// The occupancy a chat's log last read, as the composer's ring reads it.
pub async fn occupancy(session_id: &str) -> Option<u64> {
    crate::store::find_newest(session_id, |page| Some(read(page))).await.ok().flatten()?.used
}

/// What a chat's log says about compacting it.
#[derive(Debug, PartialEq)]
struct Reading {
    /// When anything last happened in the chat.
    last: Option<chrono::DateTime<chrono::Utc>>,
    /// A compaction is the newest thing the chat did, whoever asked for it:
    /// this idle stretch has had its one.
    compacted: bool,
    used: Option<u64>,
    max: Option<u64>,
    /// The newest main-thread `turn_completed` seq in the page: the
    /// compact-first wait's own-turn-ended signal, compared against the
    /// kickoff prompt's seq.
    last_turn_completed_seq: Option<u64>,
}

/// Whether an event is the chat doing something, as opposed to what a
/// compaction writes on its way through. Wain's own compact prompt is not.
fn is_activity(payload: &AgentEventPayload) -> bool {
    match payload {
        AgentEventPayload::UserMessage { text, kickoff, .. } => !(*kickoff && text == COMPACT),
        AgentEventPayload::AssistantText { .. } | AgentEventPayload::ToolCallStarted { .. } => true,
        _ => false,
    }
}

/// Reads the newest page of a chat's log, newest first. Occupancy follows the
/// composer's ring (`contextUsage` in useSessions.ts): a compaction settles
/// `used` on what it kept, else the newest turn's window does.
fn read(events: &[AgentEvent]) -> Reading {
    let last = events
        .last()
        .and_then(|e| chrono::DateTime::parse_from_rfc3339(&e.ts).ok())
        .map(|t| t.with_timezone(&chrono::Utc));
    let mut reading = Reading { last, compacted: false, used: None, max: None, last_turn_completed_seq: None };
    let mut active = false;
    let mut used_settled = false;
    for event in events.iter().rev().filter(|e| e.subagent.is_none()) {
        if matches!(event.payload, AgentEventPayload::TurnCompleted { .. }) {
            reading.last_turn_completed_seq = Some(event.seq);
            break;
        }
    }
    for event in events.iter().rev().filter(|e| e.subagent.is_none()) {
        match &event.payload {
            // A failed compaction (#532) kept what it kept nothing of: it
            // neither settles the reading nor counts as the compaction that
            // lowered it.
            AgentEventPayload::ContextCompacted { post_tokens, error: None, .. } => {
                if !active {
                    reading.compacted = true;
                }
                if !used_settled {
                    reading.used = *post_tokens;
                    used_settled = true;
                }
            }
            AgentEventPayload::TurnCompleted { usage: Some(usage), .. } => {
                if let Some(window) = &usage.context_window {
                    if !used_settled {
                        reading.used = Some(window.used_tokens);
                        used_settled = true;
                    }
                    reading.max = reading.max.or(Some(window.max_tokens));
                }
            }
            payload if is_activity(payload) => active = true,
            _ => {}
        }
        if used_settled && reading.max.is_some() && (active || reading.compacted) {
            break;
        }
    }
    reading
}

/// The idle stretch the log reading ended at, capped at zero for a clock
/// behind the log.
fn quiet_for(reading: &Reading, now: chrono::DateTime<chrono::Utc>) -> Option<Duration> {
    reading.last.map(|last| (now - last).to_std().unwrap_or_default())
}

/// Whether the timer should compact this chat now: it qualifies, this idle
/// stretch has had no compaction, and its lifetime has a timer at all. A
/// test override of the idle time gives every lifetime a timer, which is what
/// shortens a proof run.
fn due_timer(
    harness: Harness,
    model: &str,
    reading: &Reading,
    now: chrono::DateTime<chrono::Utc>,
    idle: Option<Duration>,
    tokens: Option<u64>,
) -> bool {
    if reading.compacted || !compacts(harness) {
        return false;
    }
    let lifetime = lifetime_for(harness, model);
    let at = match idle {
        Some(idle) => Some(idle),
        None => lifetime.compact_at(),
    };
    let (Some(at), Some(quiet)) = (at, quiet_for(reading, now)) else { return false };
    // Only while the cache is still warm: past the lapse a timer compaction
    // pays full price for a chat the reader may never reopen, and the cold
    // send's compact-first already covers the return. A test override of the
    // idle time lifts the bound, as it lifts the timer itself.
    let warm = idle.is_some() || quiet < lifetime.cold_after();
    quiet >= at && warm && qualifies(reading.used, reading.max, tokens)
}

/// Whether a send into this chat should compact first: it qualifies, this
/// idle stretch has had no compaction, and it has been idle past its cache's
/// lifetime — cold by the provider's own clock, not by a guess at it.
fn due_cold(
    harness: Harness,
    model: &str,
    reading: &Reading,
    now: chrono::DateTime<chrono::Utc>,
    idle: Option<Duration>,
    tokens: Option<u64>,
) -> bool {
    if reading.compacted || !compacts(harness) {
        return false;
    }
    let lifetime = lifetime_for(harness, model);
    let cold = idle.unwrap_or_else(|| lifetime.cold_after());
    let Some(quiet) = quiet_for(reading, now) else { return false };
    quiet >= cold && qualifies(reading.used, reading.max, tokens)
}

/// How often chats are judged: a minute, or quicker where the idle time was
/// lowered for a test.
fn tick(idle: Option<Duration>) -> Duration {
    (idle.unwrap_or(Duration::from_secs(60)) / 4).clamp(Duration::from_secs(5), Duration::from_secs(60))
}

/// Whether automatic idle compaction is on: the stored setting, on by
/// default. Read per pass and per send rather than cached, so the switch the
/// settings page will one day flip takes effect without a restart.
async fn enabled() -> bool {
    crate::settings::read().await.idle_compaction_enabled
}

/// Judges every chat here on a timer, for the life of the server: bot chats,
/// task sessions and plain sessions alike, on whichever machine holds them.
pub async fn run(sink: Sink) {
    let (idle, _) = limits();
    loop {
        tokio::time::sleep(tick(idle)).await;
        pass(&sink).await;
    }
}

async fn pass(sink: &Sink) {
    if !enabled().await {
        return;
    }
    let (idle, tokens) = limits();
    let live = crate::serve::live_flags();
    let Ok(items) = crate::store::list_session_index_items(false).await else { return };
    for chat in &items {
        if let Err(e) = consider(chat, &live, idle, tokens, sink).await {
            eprintln!("[auto compact {}] {e:#}", chat.session_id);
        }
    }
}

async fn consider(
    chat: &SessionIndexItem,
    live: &crate::serve::LiveFlags,
    idle: Option<Duration>,
    tokens: Option<u64>,
    sink: &Sink,
) -> anyhow::Result<()> {
    let id = &chat.session_id;
    if chat.archived || chat.fork_from.is_some() || !compacts(chat.harness) {
        return Ok(());
    }
    // A bot's older pre-switch chat is not its current one: judging it would
    // send `/compact` to the current chat (via `send_review`'s `current_chat`)
    // while this log never records the boundary, so it would re-fire every
    // tick of the window at a chat it is not judging.
    if crate::bots::current_chat(chat.clone()).await.session_id != *id {
        return Ok(());
    }
    if crate::cloud_held::holds(id) {
        return Ok(());
    }
    // Never mid-turn, never ahead of a queued message, never under a card.
    if live.queued.contains(id) || live.asking.contains(id) || crate::session::manager().turn_in_flight(id).await {
        return Ok(());
    }
    // fx compacts in a child of its own, and replacing the live one would stop
    // its background tasks.
    if chat.harness == Harness::Fx && live.tasks.contains(id) {
        return Ok(());
    }
    let Some(reading) = crate::store::find_newest(id, |page| Some(read(page))).await? else { return Ok(()) };
    if !due_timer(chat.harness, chat.model.as_str(), &reading, chrono::Utc::now(), idle, tokens) {
        return Ok(());
    }
    eprintln!(
        "[auto compact {id}] {} tokens, idle since {}",
        reading.used.unwrap_or_default(),
        reading.last.map(|t| t.to_rfc3339()).unwrap_or_default()
    );
    mark_reason(id, REASON_IDLE);
    crate::orchestration::send_review(id.clone(), COMPACT.to_string(), sink.clone()).await
}

/// Where a compact-first wait has reached its end, and why.
#[derive(Debug, PartialEq, Eq)]
enum WaitEnd {
    /// The boundary landed in the log: the summary is in.
    Compacted,
    /// A turn opened and closed without one: the compaction failed, or was
    /// stopped — either way the send proceeds on the full context.
    TurnEnded,
    /// Nothing ever opened: the compaction never started.
    NeverStarted,
    /// Still running at the timeout: interrupted so the send is not held.
    TimedOut,
}

/// The wait's verdict on one poll. `ended` counts consecutive polls with no
/// turn in flight, so a boundary still landing in the log gets its chance to
/// be seen as `Compacted` rather than raced by the turn's own close.
/// `turn_closed` is a `turn_completed` numbered past the kickoff's seq: the
/// compaction's own turn is over, whatever turn may have opened after it —
/// and a timeout interrupt is only ever reached while it is still open, so
/// it can only stop the compaction's own turn.
fn wait_verdict(
    compacted: bool,
    in_flight: bool,
    pi_compacting: bool,
    observed_in_flight: bool,
    ended_polls: u32,
    elapsed: Duration,
    turn_closed: bool,
) -> Option<WaitEnd> {
    if compacted {
        return Some(WaitEnd::Compacted);
    }
    if turn_closed {
        return Some(WaitEnd::TurnEnded);
    }
    if elapsed >= COMPACT_TIMEOUT {
        return Some(WaitEnd::TimedOut);
    }
    if observed_in_flight && !in_flight && !pi_compacting && ended_polls >= 2 {
        return Some(WaitEnd::TurnEnded);
    }
    if !observed_in_flight && !pi_compacting && elapsed >= START_GRACE {
        return Some(WaitEnd::NeverStarted);
    }
    None
}

/// Per-session mutexes serializing compact-first waits (see
/// [`crate::session::SessionManager::compact_first_if_cold`]): one entry per
/// session ever waited on, held by `Weak` so a dropped session's lock goes
/// with its last holder.
static COMPACT_FIRST_LOCKS: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<String, std::sync::Weak<tokio::sync::Mutex<()>>>>,
> = std::sync::LazyLock::new(Default::default);

/// Takes this session's compact-first hold.
async fn compact_first_guard(session_id: &str) -> tokio::sync::OwnedMutexGuard<()> {
    let lock = {
        let mut locks = COMPACT_FIRST_LOCKS.lock().expect("compact-first locks poisoned");
        locks.retain(|_, lock| lock.strong_count() != 0);
        locks.get(session_id).and_then(|weak| weak.upgrade()).unwrap_or_else(|| {
            let lock = std::sync::Arc::new(tokio::sync::Mutex::new(()));
            locks.insert(session_id.to_string(), std::sync::Arc::downgrade(&lock));
            lock
        })
    };
    lock.lock_owned().await
}

impl crate::session::SessionManager {
    /// Compacts a cold chat before the send that woke it (#515): a chat idle
    /// past its cache lifetime and over the threshold is compacted first,
    /// then the caller's send proceeds on the smaller context. Every failure
    /// — the compaction refusing, erroring, never starting, or outliving its
    /// timeout — falls through to the ordinary send on the full context:
    /// nothing here may cost the reader their message.
    ///
    /// Called from `send_msg` ahead of the session's lifecycle lock, which
    /// the compaction's own send takes; the bounded wait holds no lock.
    ///
    /// A second send arriving while this one waits must not get ahead of it
    /// or be mistaken for its compaction turn, so the whole check-and-wait
    /// runs under this session's compact-first mutex: a later send queues
    /// behind the wait here, not into the turn the wait is watching.
    pub async fn compact_first_if_cold(&self, session_id: &str, app: &Sink) {
        let _hold = compact_first_guard(session_id).await;
        let Ok(Some(chat)) = crate::store::get_session_index_item(session_id).await else { return };
        if chat.archived || chat.fork_from.is_some() || !compacts(chat.harness) {
            return;
        }
        // As on the timer: an old pre-switch bot chat must not judge (and
        // compact) the bot's current one.
        if crate::bots::current_chat(chat.clone()).await.session_id != chat.session_id {
            return;
        }
        if crate::cloud_held::holds(session_id) {
            return;
        }
        let live = crate::serve::live_flags();
        if live.queued.contains(session_id) || live.asking.contains(session_id) {
            return;
        }
        if self.turn_in_flight(session_id).await {
            return;
        }
        // fx compacts by swapping the child, which stops its background
        // tasks; a send into a chat carrying them compacts not at all.
        if chat.harness == Harness::Fx && self.has_outstanding_work(session_id).await {
            return;
        }
        if !enabled().await {
            return;
        }
        let (idle, tokens) = limits();
        let Some(reading) = crate::store::find_newest(session_id, |page| Some(read(page)))
            .await
            .ok()
            .flatten()
        else {
            return;
        };
        if !due_cold(chat.harness, chat.model.as_str(), &reading, chrono::Utc::now(), idle, tokens) {
            return;
        }
        let lifetime = lifetime_for(chat.harness, chat.model.as_str());
        eprintln!(
            "[compact first {session_id}] {} tokens cold for {lifetime:?}, idle since {}",
            reading.used.unwrap_or_default(),
            reading.last.map(|t| t.to_rfc3339()).unwrap_or_default()
        );
        mark_reason(session_id, REASON_BEFORE_SENDING);
        if let Err(e) = crate::orchestration::send_review(session_id.to_string(), COMPACT.to_string(), app.clone()).await {
            eprintln!("[compact first {session_id}] compaction did not start: {e:#}");
            return;
        }
        // The kickoff prompt's own seq, read back off the log: the first
        // `turn_completed` numbered past it closes this compaction's turn,
        // and only that turn's.
        let kickoff_seq = crate::store::find_newest(session_id, |page| {
            page.iter().rev().find_map(|e| match &e.payload {
                AgentEventPayload::UserMessage { text, kickoff, .. } if *kickoff && text == COMPACT => Some(e.seq),
                _ => None,
            })
        })
        .await
        .ok()
        .flatten();
        self.wait_for_compaction(session_id, app, kickoff_seq).await;
    }

    /// Waits out the compaction just started, bounded by [`COMPACT_TIMEOUT`]
    /// and the start grace, polling the turn tracker and the log. pi reports
    /// no turn while it compacts (its send closes a turn the compaction then
    /// publishes over), so its own flag is polled beside the tracker.
    async fn wait_for_compaction(&self, session_id: &str, app: &Sink, kickoff_seq: Option<u64>) {
        let started = std::time::Instant::now();
        let mut observed = false;
        let mut ended_polls = 0u32;
        loop {
            tokio::time::sleep(Duration::from_millis(250)).await;
            let reading = crate::store::find_newest(session_id, |page| Some(read(page))).await.ok().flatten();
            let compacted = reading.as_ref().is_some_and(|r| r.compacted);
            let in_flight = self.turn_in_flight(session_id).await;
            observed |= in_flight;
            if in_flight {
                ended_polls = 0;
            } else {
                ended_polls += 1;
            }
            let pi_compacting = crate::harness::pi::desk::find(session_id)
                .is_some_and(|desk| desk.compacting());
            // The compaction's own turn closed once a `turn_completed` is
            // numbered past the kickoff's seq — whatever turn opened after
            // it is not this wait's to judge or interrupt. pi's synthetic
            // close at send time also lands past it, so its own flag holds
            // the wait open instead. No kickoff seq found (a page cut)
            // leaves this to the other signals.
            let turn_closed = !pi_compacting
                && match (kickoff_seq, reading.as_ref().and_then(|r| r.last_turn_completed_seq)) {
                    (Some(kickoff), Some(ended)) => ended > kickoff,
                    _ => false,
                };
            match wait_verdict(compacted, in_flight, pi_compacting, observed, ended_polls, started.elapsed(), turn_closed) {
                Some(WaitEnd::Compacted) => return,
                Some(WaitEnd::TurnEnded | WaitEnd::NeverStarted) => {
                    eprintln!("[compact first {session_id}] compaction ended without a boundary; sending as-is");
                    return;
                }
                Some(WaitEnd::TimedOut) => {
                    eprintln!("[compact first {session_id}] compaction timed out; interrupting and sending as-is");
                    let _ = self.interrupt(session_id, app).await;
                    return;
                }
                None => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::{ContextWindow, TurnStatus, Usage};

    fn event(seq: u64, ts: &str, payload: AgentEventPayload) -> AgentEvent {
        let mut e = AgentEvent::mint("s".into(), Harness::ClaudeCode, seq, None, None, payload);
        e.ts = ts.into();
        e
    }

    fn user(text: &str, kickoff: bool) -> AgentEventPayload {
        serde_json::from_value(serde_json::json!({
            "type": "user_message", "text": text, "images": [], "issues": [], "kickoff": kickoff
        }))
        .unwrap()
    }

    fn turn(used: u64, max: u64) -> AgentEventPayload {
        AgentEventPayload::TurnCompleted {
            status: TurnStatus::Success,
            stop_reason: None,
            final_text: None,
            usage: Some(Usage {
                context_window: Some(ContextWindow { used_tokens: used, max_tokens: max }),
                ..Default::default()
            }),
            duration_ms: None,
            head: None,
            auth_failed: false,
        }
    }

    fn compacted(post: u64) -> AgentEventPayload {
        AgentEventPayload::ContextCompacted {
            trigger: Some("manual".into()),
            pre_tokens: None,
            post_tokens: Some(post),
            duration_ms: None,
            reason: None,
            error: None,
        }
    }

    fn at(ts: &str) -> chrono::DateTime<chrono::Utc> {
        chrono::DateTime::parse_from_rfc3339(ts).unwrap().with_timezone(&chrono::Utc)
    }

    fn chat(used: u64, max: u64) -> Vec<AgentEvent> {
        vec![
            event(1, "2026-11-29T10:00:00Z", user("hi", false)),
            event(2, "2026-11-29T10:00:05Z", AgentEventPayload::AssistantText { block: None, text: "hello".into() }),
            event(3, "2026-11-29T10:00:06Z", turn(used, max)),
        ]
    }

    #[test]
    fn qualifies_over_100k_or_half_the_window_if_smaller() {
        assert!(!qualifies(Some(100_000), Some(1_000_000), None));
        assert!(qualifies(Some(100_001), Some(1_000_000), None));
        // Half of a 200K window is the smaller line.
        assert!(!qualifies(Some(100_000), Some(200_000), None));
        assert!(qualifies(Some(100_001), Some(200_000), None));
        // A 120K window halves to 60K.
        assert!(!qualifies(Some(60_000), Some(120_000), None));
        assert!(qualifies(Some(60_001), Some(120_000), None));
        // No window read: the plain 100K line.
        assert!(qualifies(Some(150_000), None, None));
        assert!(!qualifies(Some(50_000), None, None));
        // A zeroed window (a compaction's closing turn) never lowers the line.
        assert!(!qualifies(Some(50_000), Some(0), None));
        assert!(!qualifies(None, Some(1_000_000), None));
        // The test override replaces the line whole.
        assert!(qualifies(Some(1_000), Some(1_000_000), Some(999)));
    }

    #[test]
    fn claude_lifetime_follows_how_the_chat_authenticates() {
        let oauth = ClaudeSignals { oauth: true, ..Default::default() };
        assert_eq!(claude_lifetime(&oauth), CacheLifetime::Hour);
        // An API key is five minutes even beside a stale login.
        let keyed = ClaudeSignals { oauth: true, api_key: true, ..Default::default() };
        assert_eq!(claude_lifetime(&keyed), CacheLifetime::Short);
        // An explicit ask wins over both.
        let asked_hour = ClaudeSignals { api_key: true, force_hour: true, ..Default::default() };
        assert_eq!(claude_lifetime(&asked_hour), CacheLifetime::Hour);
        let asked_five = ClaudeSignals { oauth: true, force_five: true, ..Default::default() };
        assert_eq!(claude_lifetime(&asked_five), CacheLifetime::Short);
        // No evidence of a subscription: short, never a guessed timer.
        assert_eq!(claude_lifetime(&ClaudeSignals::default()), CacheLifetime::Short);
    }

    #[test]
    fn openai_lifetime_follows_the_model() {
        assert_eq!(openai_lifetime("gpt-5.6"), CacheLifetime::ThirtyMinutes);
        assert_eq!(openai_lifetime("gpt-5.5-pro"), CacheLifetime::ThirtyMinutes);
        assert_eq!(openai_lifetime("gpt-6.1-sol"), CacheLifetime::ThirtyMinutes);
        assert_eq!(openai_lifetime("gpt-5.4"), CacheLifetime::Short);
        assert_eq!(openai_lifetime("gpt-4o"), CacheLifetime::Short);
        assert_eq!(openai_lifetime(""), CacheLifetime::Short);
    }

    #[test]
    fn lifetimes_time_the_timer_and_the_cold_line() {
        assert_eq!(CacheLifetime::Hour.compact_at(), Some(Duration::from_secs(54 * 60)));
        assert_eq!(CacheLifetime::Hour.cold_after(), Duration::from_secs(60 * 60));
        assert_eq!(CacheLifetime::ThirtyMinutes.compact_at(), Some(Duration::from_secs(25 * 60)));
        assert_eq!(CacheLifetime::ThirtyMinutes.cold_after(), Duration::from_secs(30 * 60));
        // A five-minute cache has no timer worth firing.
        assert_eq!(CacheLifetime::Short.compact_at(), None);
        assert_eq!(CacheLifetime::Short.cold_after(), Duration::from_secs(5 * 60));
    }

    /// The same 150K chat, three lifetimes: the hour cache compacts on its
    /// timer just before the lapse and is cold an hour in; a short cache
    /// never timers but is cold five minutes in. Grok and Anthropic-through-
    /// pi/OpenCode are short by construction, whatever the model says.
    #[test]
    fn a_150k_chat_times_by_its_lifetime() {
        let reading = read(&chat(150_000, 1_000_000));
        let timer_at = at("2026-11-29T10:55:00Z");
        let after_five = at("2026-11-29T10:06:00Z");
        let after_hour = at("2026-11-29T11:02:00Z");
        // Claude Code here reads this machine's signals, so drive the two
        // readings through the model-keyed harnesses instead.
        assert!(due_timer(Harness::Codex, "gpt-5.6", &reading, at("2026-11-29T10:26:00Z"), None, None));
        assert!(!due_timer(Harness::Codex, "gpt-5.6", &reading, after_five, None, None));
        assert!(!due_timer(Harness::Grok, "grok-4", &reading, after_hour, None, None));
        assert!(due_cold(Harness::Grok, "grok-4", &reading, after_five, None, None));
        assert!(!due_cold(Harness::Codex, "gpt-5.6", &reading, after_five, None, None));
        assert!(due_cold(Harness::Codex, "gpt-5.6", &reading, at("2026-11-29T10:31:00Z"), None, None));
        assert!(due_cold(Harness::Pi, "anthropic/claude-sonnet-5", &reading, after_five, None, None));
        assert!(due_cold(Harness::OpenCode, "anthropic/claude-sonnet-5", &reading, after_five, None, None));
        // Past the cold line the timer stands down: compacting cold on a
        // timer spends the full-price summary on chats nobody may reopen.
        assert!(!due_timer(Harness::Codex, "gpt-5.6", &reading, timer_at, None, None));
        // Under the threshold nothing is due on either path.
        let small = read(&chat(50_000, 1_000_000));
        assert!(!due_timer(Harness::Codex, "gpt-5.6", &small, timer_at, None, None));
        assert!(!due_cold(Harness::Grok, "grok-4", &small, after_hour, None, None));
    }

    /// The compaction writes events of its own, which must not read as the
    /// chat waking up: one idle stretch gets one compaction, on either path.
    #[test]
    fn a_compacted_stretch_is_left_alone() {
        let mut events = chat(300_000, 1_000_000);
        events.push(event(4, "2026-11-29T10:51:00Z", user(COMPACT, true)));
        events.push(event(5, "2026-11-29T10:51:30Z", compacted(9_000)));
        events.push(event(6, "2026-11-29T10:51:31Z", turn(0, 0)));
        let reading = read(&events);
        assert!(reading.compacted);
        // The compaction turn's own close is the newest turn_completed, and
        // it is numbered past the kickoff prompt's seq (4): the wait's
        // own-turn-ended signal reads exactly this pair.
        assert_eq!(reading.last_turn_completed_seq, Some(6));
        assert!(!due_timer(Harness::Codex, "gpt-5.6", &reading, at("2026-11-29T13:00:00Z"), None, Some(1)));
        assert!(!due_cold(Harness::Codex, "gpt-5.6", &reading, at("2026-11-29T13:00:00Z"), None, Some(1)));

        // A message after it starts a new stretch, judged on what is left.
        events.push(event(7, "2026-11-29T13:00:00Z", user("back", false)));
        events.push(event(8, "2026-11-29T13:00:05Z", turn(12_000, 1_000_000)));
        let reading = read(&events);
        assert!(!reading.compacted);
        assert_eq!(reading.used, Some(12_000));
        assert!(!due_cold(Harness::Grok, "grok-4", &reading, at("2026-11-29T14:00:00Z"), None, None));
    }

    #[test]
    fn the_test_override_lowers_both_limits() {
        let reading = read(&chat(5_000, 200_000));
        let idle = Some(Duration::from_secs(60));
        assert!(!due_timer(Harness::Grok, "grok-4", &reading, at("2026-11-29T10:00:30Z"), idle, Some(1_000)));
        assert!(due_timer(Harness::Grok, "grok-4", &reading, at("2026-11-29T10:01:10Z"), idle, Some(1_000)));
        assert!(due_cold(Harness::Grok, "grok-4", &reading, at("2026-11-29T10:01:10Z"), idle, Some(1_000)));
    }

    #[test]
    fn the_wait_ends_on_the_boundary_the_turn_end_or_the_grace() {
        let grace = START_GRACE;
        // The boundary wins whenever it lands, even mid-turn.
        assert_eq!(
            wait_verdict(true, true, false, true, 0, Duration::ZERO, false),
            Some(WaitEnd::Compacted)
        );
        // Still running: keep waiting.
        assert_eq!(wait_verdict(false, true, true, true, 0, Duration::from_secs(30), false), None);
        // pi compacts with no turn open: its flag holds the wait open.
        assert_eq!(wait_verdict(false, false, true, false, 9, Duration::from_secs(60), false), None);
        // A turn that opened and closed with no boundary: one ended poll is
        // the log settling, two is the verdict.
        assert_eq!(wait_verdict(false, false, false, true, 1, Duration::from_secs(9), false), None);
        assert_eq!(
            wait_verdict(false, false, false, true, 2, Duration::from_secs(9), false),
            Some(WaitEnd::TurnEnded)
        );
        // Nothing ever opened: the grace is the verdict.
        assert_eq!(wait_verdict(false, false, false, false, 9, grace - Duration::from_secs(1), false), None);
        assert_eq!(
            wait_verdict(false, false, false, false, 9, grace, false),
            Some(WaitEnd::NeverStarted)
        );
        // The timeout outranks everything but the boundary itself.
        assert_eq!(
            wait_verdict(false, true, false, true, 0, COMPACT_TIMEOUT, false),
            Some(WaitEnd::TimedOut)
        );
        assert_eq!(
            wait_verdict(true, true, false, true, 0, COMPACT_TIMEOUT, false),
            Some(WaitEnd::Compacted)
        );
        // The compaction's own turn closed (epoch moved): the wait ends even
        // though another turn is now in flight, and even at the timeout —
        // the interrupt only ever lands on the still-open compaction turn.
        assert_eq!(
            wait_verdict(false, true, false, true, 0, Duration::from_secs(9), true),
            Some(WaitEnd::TurnEnded)
        );
        assert_eq!(
            wait_verdict(false, true, false, true, 0, COMPACT_TIMEOUT, true),
            Some(WaitEnd::TurnEnded)
        );
    }

    /// A second compact-first for the same session waits behind the first:
    /// it cannot overtake the send whose compaction is still running.
    #[tokio::test]
    async fn the_compact_first_hold_serializes_one_session() {
        let first = compact_first_guard("s").await;
        let second = tokio::spawn(compact_first_guard("s"));
        // The Weak upgrade inside needs the owned arc; give the task a beat
        // to reach its lock, then prove it has not taken it.
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!second.is_finished());
        drop(first);
        let _second = tokio::time::timeout(Duration::from_secs(5), second)
            .await
            .expect("the second hold lands once the first drops")
            .expect("the holder task");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_mac_login_reads_as_oauth_even_without_the_credentials_file() {
        // macOS keeps the login in the Keychain; the file's absence there
        // cannot read as an API key. (An API key still wins in the lifetime,
        // over this.)
        assert!(claude_signals().oauth);
    }

    /// The stored setting defaults on, and a file that says off reads off:
    /// the gate the timer and compact-first both honour.
    #[tokio::test]
    async fn the_setting_defaults_on_and_reads_off() {
        let mut settings = crate::settings::AppSettings::default();
        assert!(settings.idle_compaction_enabled);
        settings.idle_compaction_enabled = false;
        let text = serde_json::to_string(&settings).unwrap();
        let back: crate::settings::AppSettings = serde_json::from_str(&text).unwrap();
        assert!(!back.idle_compaction_enabled);
        // A file predating the setting reads as on, not as a parse failure.
        let old: crate::settings::AppSettings = serde_json::from_str(r#"{"analyticsEnabled":true}"#).unwrap();
        assert!(old.idle_compaction_enabled);
    }
}
