//! `wain browser ask`: ask the user to log in to a site in this session's
//! server browser (#168), and `--cancel` to take the card back. The user types
//! into the page themselves; nothing they type crosses this wire.

use wain_proto::{AskLogin, Request, Response, SessionRef};

use super::{send, unexpected};

/// Posts the card, or with `cancel` takes it back, in `session_id`'s chat.
pub fn run(session_id: String, what: String, reason: Option<String>, url: Option<String>, cancel: bool) -> Result<(), String> {
    if cancel {
        return match send(Request::CancelLogin(SessionRef { session_id }))? {
            Response::LoginCancelled { withdrawn: true } => {
                println!("Took back the login card. It is gone from the chat, and no answer will come for it.");
                Ok(())
            }
            Response::LoginCancelled { withdrawn: false } => {
                println!("No login card is open in this chat: it was answered, declined or taken back already. Nothing changed.");
                Ok(())
            }
            Response::Error { message } => Err(message),
            other => Err(unexpected(other)),
        };
    }
    match send(Request::AskLogin(AskLogin { session_id, what, reason, url }))? {
        Response::LoginAsked { site, replaced, bot, .. } => {
            let place = if bot { "your bot's chat" } else { "this chat" };
            let again = if replaced { " It replaces the login card you posted before." } else { "" };
            println!(
                "Asked the user to log in to {site} in a card in {place}.{again} End your turn now and say you're waiting \
                 on it. They log in in this session's browser and click Done, and a message tells you, or tells you they \
                 declined. Never ask for a password in chat. Run `wain browser ask --cancel` if you find another way in."
            );
            Ok(())
        }
        Response::Error { message } => Err(message),
        other => Err(unexpected(other)),
    }
}
