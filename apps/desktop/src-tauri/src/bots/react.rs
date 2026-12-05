//! Reactions: an emoji on a message, both ways. A bot reacts to the user's
//! newest message in place of a reply when it has nothing to say: Claude Code
//! bots through the `react` tool on Wain's in-process MCP server
//! ([no_reply](crate::harness::claude_code::no_reply)), every other harness
//! through `wain session react`. The user reacts back to the bot's messages
//! through [`react_to_message`].

use anyhow::{bail, Context, Result};

use crate::events::{AgentEvent, AgentEventPayload};
use crate::{session::manager, sink::Sink, Fail};

/// The reactions there are, each with the word that also names it. A short
/// fixed set, so each one keeps a single meaning the prompt can teach. The
/// user picks from the same one.
pub const EMOJI: [(&str, &str); 8] = [
    ("👀", "seen"),
    ("✅", "done"),
    ("🎉", "celebrate"),
    ("👍", "like"),
    ("👎", "dislike"),
    ("❤️", "love"),
    ("😂", "laugh"),
    ("😢", "sad"),
];

/// The emoji `said` names: one of [`EMOJI`], or its word. A variation selector
/// is ignored on both sides: some keyboards add one to ✅, and ❤ alone, without
/// it, draws as a text glyph, so the stored form keeps it.
pub fn emoji(said: &str) -> Option<&'static str> {
    let said = said.trim().trim_end_matches('\u{FE0F}');
    EMOJI
        .iter()
        .find(|(e, word)| e.trim_end_matches('\u{FE0F}') == said || word.eq_ignore_ascii_case(said))
        .map(|(e, _)| *e)
}

/// Whether `reply` says nothing but `emoji`: the bot writing its reaction out
/// again. Strict, so "Love it" or "❤️ thanks" are still replies.
pub fn echoes(reply: &str, emoji: &str) -> bool {
    let bare = |s: &str| -> String {
        s.chars().filter(|&c| c != '\u{FE0F}' && crate::events::has_text(c.encode_utf8(&mut [0; 4]))).collect()
    };
    let emoji = bare(emoji);
    !emoji.is_empty() && bare(reply) == emoji
}

/// The id of the newest message the user typed. A task's report, another
/// bot's message and Wain's own prompts are no one to react to.
pub fn target(events: &[AgentEvent]) -> Option<&str> {
    events.iter().rev().find_map(|e| match &e.payload {
        AgentEventPayload::UserMessage { from: None, kickoff: false, .. } if e.subagent.is_none() => Some(e.id.as_str()),
        _ => None,
    })
}

/// The bot's newest reaction on `message_id`, among `events`.
fn earlier_reaction<'a>(events: &'a [AgentEvent], message_id: &str) -> Option<&'a str> {
    events.iter().rev().find_map(|e| match &e.payload {
        AgentEventPayload::Reaction { message_id: on, emoji, by_user: false } if on == message_id => Some(emoji.as_str()),
        _ => None,
    })
}

/// Whether a bot moving its reaction from `earlier` to `now` tells the user
/// something (#224, open question 7): done, celebrating or sorry, put over an
/// earlier one. A first reaction is never a message.
pub fn changed_alerts(earlier: Option<&str>, now: &str) -> bool {
    earlier.is_some_and(|e| e != now) && ["✅", "🎉", "😢"].contains(&now)
}

/// The reaction `said` names, on the newest message the user typed in
/// `session_id`. Refused outside a bot's chat, where nothing draws one. A
/// changed one that [`changed_alerts`] raises a message alert.
pub async fn reaction(session_id: &str, cwd: &str, said: &str, app: &Sink) -> Result<AgentEventPayload> {
    if super::bot_at(cwd).await.is_none() {
        bail!("only a bot's chat takes reactions");
    }
    let Some(emoji) = emoji(said) else {
        let known: Vec<_> = EMOJI.iter().map(|(e, word)| format!("{e} ({word})")).collect();
        bail!("no reaction \"{said}\": pick one of {}", known.join(", "));
    };
    // shortcut: an earlier reaction is looked for in the page holding the
    // message, so one more than a page of turns later reads as first.
    let (message_id, earlier) = crate::store::find_newest(session_id, |events| {
        let id = target(events)?;
        Some((id.to_string(), earlier_reaction(events, id).map(str::to_string)))
    })
    .await?
    .context("the user has sent no message in this chat to react to")?;
    if changed_alerts(earlier.as_deref(), emoji) {
        crate::notify::raise(session_id, crate::notify::AlertKind::Messages, "Reacted", Some(emoji.to_string()), None, app);
    }
    Ok(AgentEventPayload::Reaction { message_id, emoji: emoji.to_string(), by_user: false })
}

/// The user's emoji on the bot's message `message_id` in `session_id`, one of
/// its chat's sessions. Logged as a badge on that message, replacing any
/// earlier one of theirs, then told to the bot as a hidden prompt, so it can
/// answer. The badge is all the reader sees of it, as a kickoff draws nothing.
/// Refused in a task: a task is talked to in words, not tapbacks.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn react_to_message(session_id: String, message_id: String, emoji: String, sink: Sink) -> Result<(), Fail> {
    let item = crate::store::get_session_index_item(&session_id).await?.context("no such session")?;
    let Some(picked) = self::emoji(&emoji) else {
        return Err(anyhow::anyhow!("no reaction \"{emoji}\"").into());
    };
    if item.routine_run.is_some() || super::bot_at(&item.cwd).await.is_none() {
        return Err(anyhow::anyhow!("only a bot's chat takes reactions").into());
    }
    // An earlier session of a bot's chat still holds its own messages, but its
    // agent is gone: the bot's newest chat is who hears about it.
    let to = super::chat_sessions(&item.cwd).await?.pop().unwrap_or_else(|| item.clone());
    if to.archived {
        return Err(anyhow::anyhow!("this chat is settled").into());
    }
    let reacted = crate::store::find_newest(&session_id, |events| {
        events.iter().find(|e| e.id == message_id).map(|e| match &e.payload {
            AgentEventPayload::AssistantText { text, .. } if e.subagent.is_none() => Some(text.clone()),
            _ => None,
        })
    })
    .await?
    .context("no such message")?
    .context("only the agent's messages take a reaction")?;
    let payload = AgentEventPayload::Reaction { message_id, emoji: picked.to_string(), by_user: true };
    manager().log_event(&session_id, item.harness, payload, &sink).await?;
    // Read when the 👍 lands, so a switch flipped since the bot's spawn counts.
    // Only for an agent that takes the permission: a chat moved to another
    // agent keeps the file, but hides the switch that would turn it off.
    let merges = picked == "👍"
        && super::auto_merge::speaks(to.harness)
        && super::auto_merge::is_on(std::path::Path::new(&item.cwd)).await;
    crate::orchestration::send_review(to.session_id, user_reaction_prompt(picked, &reacted, merges), sink).await?;
    Ok(())
}

/// How long a quote of the message reacted to runs, so the agent knows which
/// one without the prompt repeating a long reply whole.
const QUOTE_CAP: usize = 280;

/// What the agent is told of the user's reaction: the emoji, its word, and the
/// start of the message it is on. `merges`: a 👍 from a user who turned on
/// Auto merge, which approves landing a pull request the message is about.
pub fn user_reaction_prompt(emoji: &str, reacted: &str, merges: bool) -> String {
    let word = EMOJI.iter().find(|(e, _)| *e == emoji).map_or("", |(_, w)| w);
    let flat = reacted.split_whitespace().collect::<Vec<_>>().join(" ");
    let quote = match flat.char_indices().nth(QUOTE_CAP) {
        Some((at, _)) => format!("{}…", &flat[..at]),
        None => flat,
    };
    let merge = if merges {
        "\n\nAuto merge is on: if that message is about a task's finished work, this is the user's approval to land it. Merge it yourself as your Auto merge instructions say."
    } else {
        ""
    };
    format!(
        "The user reacted {emoji} ({word}) to your message:\n\n> {quote}\n\n\
         A reaction, not a typed message. Answer it the way you would a short message: briefly, and only with what it calls for.{merge}"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::MessageSender;
    use crate::harness::Harness;

    fn message(id: &str, from: Option<&str>, kickoff: bool) -> AgentEvent {
        let mut event = AgentEvent::mint(
            "s".into(),
            Harness::ClaudeCode,
            0,
            None,
            None,
            AgentEventPayload::UserMessage {
                text: "hi".into(),
                images: vec![],
                issues: vec![],
                baseline: None,
                queued: false,
                from: from.map(|title| MessageSender {
                    session_id: "task".into(),
                    title: title.into(),
                    machine: None,
                    bot_id: None,
                    routine: None,
                    ..Default::default()
                }),
                cwd: None,
                kickoff,
            },
        );
        event.id = id.into();
        event
    }

    #[test]
    fn names_an_emoji_by_itself_or_its_word() {
        assert_eq!(emoji("👀"), Some("👀"));
        assert_eq!(emoji(" Done "), Some("✅"));
        assert_eq!(emoji("✅\u{FE0F}"), Some("✅"));
        assert_eq!(emoji("celebrate"), Some("🎉"));
        assert_eq!(emoji("👍"), Some("👍"));
        assert_eq!(emoji("dislike"), Some("👎"));
        assert_eq!(emoji("❤"), Some("❤️"));
        assert_eq!(emoji("❤️"), Some("❤️"));
        assert_eq!(emoji("Laugh"), Some("😂"));
        assert_eq!(emoji("sad"), Some("😢"));
        assert_eq!(emoji("🔥"), None);
    }

    #[test]
    fn a_reply_echoes_only_the_bare_emoji() {
        assert!(echoes("❤️", "❤️"));
        assert!(echoes(" ❤\n", "❤️"));
        assert!(echoes("\u{200B}👍\u{200B}", "👍"));
        assert!(!echoes("❤️ thanks", "❤️"));
        assert!(!echoes("love", "❤️"));
        assert!(!echoes("👍", "❤️"));
        assert!(!echoes("", "❤️"));
    }

    #[test]
    fn reacts_to_the_newest_message_the_user_typed() {
        let events = [message("typed", None, false), message("report", Some("Task"), false), message("review", None, true)];
        assert_eq!(target(&events), Some("typed"));
        assert_eq!(target(&events[1..]), None);
    }

    #[test]
    fn row_25_only_a_changed_reaction_is_a_message() {
        // Row 25: a first reaction is not a message, whatever it is.
        assert!(!changed_alerts(None, "✅"));
        assert!(!changed_alerts(None, "👍"));
        // Open question 7: done, celebrate or sad over an earlier one is.
        assert!(changed_alerts(Some("👀"), "✅"));
        assert!(changed_alerts(Some("👍"), "🎉"));
        assert!(changed_alerts(Some("👀"), "😢"));
        assert!(!changed_alerts(Some("✅"), "✅"));
        assert!(!changed_alerts(Some("✅"), "👍"));

        let mut reacted = message("typed", None, false);
        reacted.id = "r".into();
        reacted.payload = AgentEventPayload::Reaction { message_id: "typed".into(), emoji: "👀".into(), by_user: false };
        let events = [message("typed", None, false), reacted];
        assert_eq!(earlier_reaction(&events, "typed"), Some("👀"));
        assert_eq!(earlier_reaction(&events, "other"), None);
    }

    #[test]
    fn tells_the_agent_which_message_and_quotes_a_long_one_short() {
        let told = user_reaction_prompt("👍", "Fixed the\n\nbug  in `parse`.", false);
        assert!(told.starts_with("The user reacted 👍 (like) to your message:"));
        assert!(told.contains("> Fixed the bug in `parse`.\n"));
        assert!(!told.contains("Auto merge"));

        let long = "ä".repeat(QUOTE_CAP + 50);
        let told = user_reaction_prompt("❤️", &long, false);
        assert!(told.contains(&format!("> {}…\n", "ä".repeat(QUOTE_CAP))));
    }

    #[test]
    fn a_thumbs_up_under_auto_merge_approves_the_merge() {
        let told = user_reaction_prompt("👍", "#12 is ready to merge.", true);
        assert!(told.contains("Auto merge is on") && told.contains("Auto merge instructions"));
    }
}
