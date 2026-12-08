//! Where each conversation was last read.
//!
//! One mark per conversation, kept on the server that holds it so a phone and a
//! Mac agree on where the reader left off and it survives a restart. A mark is
//! the session and `seq` of the newest event the reader has seen; a bot chat is
//! one conversation across every session it draws, keyed by the bot.

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

use anyhow::Result;
use serde::{Deserialize, Serialize};
use tokio::{fs, sync::Mutex};
use ts_rs::TS;

use crate::{
    store::{get_home_app_dir, read_json, write_atomic},
    Fail,
};

/// A place in one conversation: the session an event belongs to, and its seq.
///
/// `ts` is the event's time, carried for a client meeting a mark from a session
/// it no longer draws: seq only orders events inside one session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "events.ts")]
pub struct ReadMark {
    pub session_id: String,
    pub seq: u64,
    pub ts: String,
}

type Marks = BTreeMap<String, ReadMark>;

static READS_LOCK: Mutex<()> = Mutex::const_new(());

/// The key one conversation's mark lives under. A bot chat is the bot, not its
/// newest session, so a chat that switched agent keeps its place; everything
/// else is its own session.
pub fn conversation_key(session_id: &str, bot_id: Option<&str>) -> String {
    match bot_id {
        Some(bot) => format!("bot:{bot}"),
        None => format!("session:{session_id}"),
    }
}

async fn reads_path() -> Result<PathBuf> {
    Ok(get_home_app_dir().await?.join("reads.json"))
}

async fn load(path: &Path) -> Result<Marks> {
    read_json(path).await
}

async fn save(path: &Path, marks: &Marks) -> Result<()> {
    write_atomic(path, serde_json::to_vec(marks)?).await
}

/// Whether `next` is ahead of `held`: the same session further on, or a later
/// session the chat moved to. A mark never moves backwards.
fn ahead(held: &ReadMark, next: &ReadMark) -> bool {
    match held.session_id == next.session_id {
        // seq orders the main thread exactly; time is used only by a client
        // that cannot read it and writes 0. Subagent events share the counter's
        // range but restart it, so a later time must never beat a higher seq.
        true => next.seq > held.seq || (next.seq == 0 && next.ts > held.ts),
        // Another session is the chat's own later one, or a stale writer from an
        // older client; the time is the only order both share.
        false => next.ts >= held.ts,
    }
}

/// Stores `next` under `key` unless the mark there is already at or past it.
async fn set_at(path: &Path, key: &str, next: ReadMark) -> Result<Option<ReadMark>> {
    let mut marks = load(path).await?;
    if let Some(held) = marks.get(key) {
        if !ahead(held, &next) {
            return Ok(Some(held.clone()));
        }
    }
    marks.insert(key.to_string(), next.clone());
    save(path, &marks).await?;
    Ok(Some(next))
}

/// The mark for one conversation, `None` where it was never read.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn read_mark(session_id: String, bot_id: Option<String>) -> Result<Option<ReadMark>, Fail> {
    let _held = READS_LOCK.lock().await;
    let key = conversation_key(&session_id, bot_id.as_deref());
    Ok(load(&reads_path().await?).await?.remove(&key))
}

/// Moves one conversation's mark forward and answers what is stored.
///
/// `ts` is the RFC3339 time of the event at `seq`, used only to order a mark
/// against one from another session of the same bot chat.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn set_read_mark(
    session_id: String,
    seq: u64,
    ts: String,
    bot_id: Option<String>,
) -> Result<Option<ReadMark>, Fail> {
    let _held = READS_LOCK.lock().await;
    let key = conversation_key(&session_id, bot_id.as_deref());
    Ok(set_at(&reads_path().await?, &key, ReadMark { session_id, seq, ts }).await?)
}

/// Drops a bot's mark with the bot, so a deleted bot leaves nothing behind.
pub async fn forget_bot(bot_id: &str) -> Result<()> {
    let _held = READS_LOCK.lock().await;
    let path = reads_path().await?;
    let mut marks = load(&path).await?;
    if marks.remove(&format!("bot:{bot_id}")).is_some() {
        save(&path, &marks).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mark(session: &str, seq: u64, ts: &str) -> ReadMark {
        ReadMark { session_id: session.into(), seq, ts: ts.into() }
    }

    #[tokio::test]
    async fn a_mark_moves_forward_and_never_back() {
        let dir = std::env::temp_dir().join(format!("wain-reads-{}", uuid::Uuid::now_v7()));
        fs::create_dir_all(&dir).await.unwrap();
        let path = dir.join("reads.json");

        assert_eq!(set_at(&path, "session:a", mark("a", 3, "2026-01-01T00:00:03Z")).await.unwrap(), Some(mark("a", 3, "2026-01-01T00:00:03Z")));
        assert_eq!(set_at(&path, "session:a", mark("a", 2, "2026-01-01T00:00:02Z")).await.unwrap(), Some(mark("a", 3, "2026-01-01T00:00:03Z")));
        assert_eq!(set_at(&path, "session:a", mark("a", 9, "2026-01-01T00:00:09Z")).await.unwrap(), Some(mark("a", 9, "2026-01-01T00:00:09Z")));

        // A bot chat that switched agent moves to the newer session.
        assert_eq!(set_at(&path, "bot:b", mark("old", 40, "2026-01-01T00:00:40Z")).await.unwrap(), Some(mark("old", 40, "2026-01-01T00:00:40Z")));
        assert_eq!(set_at(&path, "bot:b", mark("new", 1, "2026-01-01T00:01:00Z")).await.unwrap(), Some(mark("new", 1, "2026-01-01T00:01:00Z")));
        assert_eq!(set_at(&path, "bot:b", mark("old", 41, "2026-01-01T00:00:41Z")).await.unwrap(), Some(mark("new", 1, "2026-01-01T00:01:00Z")));

        let marks = load(&path).await.unwrap();
        assert_eq!(marks.len(), 2);
        fs::remove_dir_all(&dir).await.ok();
    }

    #[test]
    fn a_bot_chat_keys_on_the_bot_and_a_task_on_its_session() {
        assert_eq!(conversation_key("s1", None), "session:s1");
        assert_eq!(conversation_key("s1", Some("b1")), "bot:b1");
    }
}
