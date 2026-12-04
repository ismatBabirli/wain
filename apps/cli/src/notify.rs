use clap::{Args, Subcommand};
use wain_proto::{Request, Response, SetChatNotify};

use super::{parent_session_id, send, unexpected};

#[derive(Subcommand)]
pub enum NotifyCommand {
    /// Give one chat its own notification setting, on the user's word: a bot
    /// (its chat and every task under it) or one session. The user's own chat
    /// gets a line saying so, with Undo.
    Set(NotifySet),
    /// The user's notification switches, and every chat with its own setting.
    Ls,
}

#[derive(Args)]
pub struct NotifySet {
    /// A bot by name or id, or a session by id or exact title.
    chat: String,
    /// everything: every message and Done from it. mute: only its questions
    /// and approvals. mute-completely: nothing at all. default: back on the
    /// user's switches.
    #[arg(value_parser = ["everything", "mute", "mute-completely", "default"])]
    mode: String,
    /// How long it holds, like 30m, 2h or 1d. Without it, until changed.
    #[arg(long = "for", value_name = "DURATION")]
    duration: Option<String>,
}

pub fn run(command: NotifyCommand) -> Result<(), String> {
    let request = match command {
        NotifyCommand::Set(set) => Request::SetChatNotify(SetChatNotify {
            session_id: parent_session_id().unwrap_or_default(),
            chat: set.chat,
            mode: set.mode,
            duration: set.duration,
        }),
        NotifyCommand::Ls => Request::ListChatNotify,
    };
    match send(request)? {
        Response::ChatNotify { on, chats } => {
            let on = if on.is_empty() { "none".to_string() } else { on.join(", ") };
            println!("Switches on: {on}");
            if chats.is_empty() {
                println!("No chat has its own setting.");
            }
            for chat in chats {
                let until = chat.until.map(|u| format!(" until {u}")).unwrap_or_default();
                println!("{}: {}{until}", chat.name, chat.mode);
            }
            Ok(())
        }
        Response::Error { message } => Err(message),
        other => Err(unexpected(other)),
    }
}

/// `wain session for-user`: the turn running now, which another session or a
/// bot started, ends in a reply the user should hear about.
pub fn for_user() -> Result<(), String> {
    let session_id = parent_session_id().ok_or("run this from inside a Wain session: it marks that session's turn.")?;
    match send(Request::ForUser(wain_proto::SessionRef { session_id }))? {
        Response::ForUser => {
            eprintln!("Noted: this turn's reply notifies the user.");
            Ok(())
        }
        Response::Error { message } => Err(message),
        other => Err(unexpected(other)),
    }
}
