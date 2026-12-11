use clap::{Args, Subcommand};
use wain_proto::{Request, Response, TerminalAction, TerminalRequest};

use super::{parent_session_id, send, unexpected};

/// `wain terminal`: the session's built-in terminals, which the user sees too.
#[derive(Args)]
pub struct TerminalArgs {
    #[command(subcommand)]
    command: TerminalCommand,
    /// The session whose terminals these are. Defaults to the calling session.
    #[arg(long, global = true)]
    session: Option<String>,
    /// Print the answer as JSON.
    #[arg(long, global = true)]
    json: bool,
}

#[derive(Subcommand)]
enum TerminalCommand {
    /// List this session's terminals: what runs in each, ports, who opened it.
    Ls,
    /// Open a terminal of your own in the session's folder.
    New {
        #[arg(long)]
        name: Option<String>,
        /// The user explicitly asked for work to watch or use here: show it,
        /// instead of holding it back as routine agent background.
        #[arg(long)]
        visible: bool,
    },
    /// Read a terminal: the screen as it stands, everything since you last
    /// read with --new, or the last N lines with --lines.
    Read {
        /// Number, name or id. Defaults to the one you used last.
        terminal: Option<String>,
        #[arg(long)]
        new: bool,
        #[arg(long, value_name = "N")]
        lines: Option<usize>,
    },
    /// Type a command and Enter, once the user's line is empty and they have
    /// paused. Goes through the session's permission mode, like Bash.
    Run {
        #[arg(short, long)]
        terminal: Option<String>,
        /// In a new terminal of your own.
        #[arg(long)]
        new: bool,
        /// The new terminal's name, like "dev server".
        #[arg(long, requires = "new")]
        name: Option<String>,
        /// The user explicitly asked for work to watch or use, like running
        /// the app for them to try: show it, instead of holding it back as
        /// routine agent background.
        #[arg(long)]
        visible: bool,
        /// Wait until this text appears, like "ready on".
        #[arg(long, value_name = "TEXT")]
        wait_for: Option<String>,
        /// Wait until the command ends.
        #[arg(long)]
        wait_exit: bool,
        /// How long a wait lasts, in seconds (default 90, at most 600).
        #[arg(long, value_name = "SECS")]
        timeout: Option<u64>,
        #[arg(required = true, trailing_var_arg = true, allow_hyphen_values = true)]
        command: Vec<String>,
    },
    /// Type text into whatever runs there: an answer to a prompt, a REPL line.
    Type {
        #[arg(short, long)]
        terminal: Option<String>,
        /// Press Enter after it.
        #[arg(long)]
        enter: bool,
        text: String,
    },
    /// Press keys: Enter, Tab, Escape, Up, Down, Ctrl+C, Ctrl+D, q.
    Key {
        #[arg(short, long)]
        terminal: Option<String>,
        /// The user asked you to interrupt what they run there.
        #[arg(long)]
        user_asked: bool,
        #[arg(required = true)]
        keys: Vec<String>,
    },
    /// Wait for text to appear, or with --exit for the running command to end.
    Wait {
        terminal: Option<String>,
        #[arg(long = "for", value_name = "TEXT")]
        for_text: Option<String>,
        #[arg(long)]
        exit: bool,
        #[arg(long, value_name = "SECS")]
        timeout: Option<u64>,
    },
    /// Stop the running command (Ctrl-C). Again to kill it and what it started.
    Stop {
        terminal: Option<String>,
        /// The user asked you to stop a command they started.
        #[arg(long)]
        user_asked: bool,
    },
    /// End a terminal and everything started in it.
    End {
        terminal: Option<String>,
        /// The user asked you to end a terminal they opened.
        #[arg(long)]
        user_asked: bool,
    },
    /// Rename a terminal.
    Rename {
        #[arg(short, long)]
        terminal: Option<String>,
        name: String,
    },
}

pub fn run(args: TerminalArgs) -> Result<(), String> {
    let session_id = args
        .session
        .or_else(parent_session_id)
        .ok_or("which session's terminals? Pass --session <id>, or run this from inside a Wain session.")?;
    let action = match args.command {
        TerminalCommand::Ls => TerminalAction::List,
        TerminalCommand::New { name, visible } => TerminalAction::New { name, visible },
        TerminalCommand::Read { terminal, new, lines } => TerminalAction::Read { terminal, new, lines },
        TerminalCommand::Run { terminal, new, name, visible, wait_for, wait_exit, timeout, command } => TerminalAction::Run {
            terminal,
            command: command.join(" "),
            new,
            name,
            visible,
            wait_for,
            wait_exit,
            timeout_secs: timeout,
        },
        TerminalCommand::Type { terminal, enter, text } => TerminalAction::Type { terminal, text, enter },
        TerminalCommand::Key { terminal, user_asked, keys } => TerminalAction::Key { terminal, keys, user_asked },
        TerminalCommand::Wait { terminal, for_text, exit, timeout } => {
            TerminalAction::Wait { terminal, for_text, exit, timeout_secs: timeout }
        }
        TerminalCommand::Stop { terminal, user_asked } => TerminalAction::Stop { terminal, user_asked },
        TerminalCommand::End { terminal, user_asked } => TerminalAction::End { terminal, user_asked },
        TerminalCommand::Rename { terminal, name } => TerminalAction::Rename { terminal, name },
    };
    match send(Request::Terminal(TerminalRequest { session_id, action }))? {
        Response::Terminal { output, data } => {
            if args.json {
                println!("{}", serde_json::to_string_pretty(&data).unwrap_or_default());
            } else {
                println!("{output}");
            }
            Ok(())
        }
        Response::Error { message } => Err(message),
        other => Err(unexpected(other)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[derive(Parser)]
    struct Cli {
        #[command(subcommand)]
        command: Top,
    }

    #[derive(Subcommand)]
    enum Top {
        Terminal(TerminalArgs),
    }

    #[test]
    fn run_takes_the_rest_as_the_command() {
        let cli = Cli::try_parse_from(["wain", "terminal", "run", "-t", "2", "--wait-for", "ready", "pnpm", "dev", "--port", "3000"]).unwrap();
        let Top::Terminal(args) = cli.command;
        let TerminalCommand::Run { terminal, command, wait_for, .. } = args.command else { panic!("not run") };
        assert_eq!(terminal.as_deref(), Some("2"));
        assert_eq!(wait_for.as_deref(), Some("ready"));
        assert_eq!(command.join(" "), "pnpm dev --port 3000");
    }

    #[test]
    fn keys_and_reads_parse() {
        let cli = Cli::try_parse_from(["wain", "terminal", "key", "Ctrl+C", "--user-asked"]).unwrap();
        let Top::Terminal(args) = cli.command;
        assert!(matches!(args.command, TerminalCommand::Key { user_asked: true, ref keys, .. } if keys == &["Ctrl+C"]));
        let cli = Cli::try_parse_from(["wain", "terminal", "run", "--new", "--visible", "npm", "run", "dev"]).unwrap();
        let Top::Terminal(args) = cli.command;
        assert!(matches!(args.command, TerminalCommand::Run { new: true, visible: true, .. }));
        let cli = Cli::try_parse_from(["wain", "terminal", "new", "--visible"]).unwrap();
        let Top::Terminal(args) = cli.command;
        assert!(matches!(args.command, TerminalCommand::New { visible: true, .. }));
        let cli = Cli::try_parse_from(["wain", "terminal", "read", "dev server", "--new"]).unwrap();
        let Top::Terminal(args) = cli.command;
        assert!(matches!(args.command, TerminalCommand::Read { new: true, terminal: Some(ref t), .. } if t == "dev server"));
    }
}
