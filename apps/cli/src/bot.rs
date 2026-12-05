use clap::{Args, Subcommand};
use wain_proto::{BotRef, BotSummary, CloudPick, CreateBot, RenameBot, Request, Response, SendToBot, SetBotGroup};

use super::{parent_session_id, send, send_with, unexpected, MACHINE};

#[derive(Subcommand)]
pub enum BotCommand {
    /// Make a bot: one long-lived chat with instructions and memory of its own.
    /// With --template it starts with a role, rules and three starter skills.
    New(NewBot),
    /// List bots: each one's chat, role, whether it is working, and its open tasks.
    Ls(BotLs),
    /// Message a bot. It lands in the bot's chat; with --ask its answer comes back to you.
    Send(BotSend),
    /// Rename a bot.
    Rename(BotRename),
    /// File a bot under a group in the sidebar, or take it out of one with --none.
    Group(BotGroup),
    /// Delete a bot: its chat is settled and its folder deleted.
    Rm(BotArg),
    /// Scheduled checks a bot runs on itself, which the user can see and stop.
    #[command(subcommand)]
    Routine(crate::routine::RoutineCommand),
    /// What a bot files in its Library, which the user opens from its side panel.
    #[command(subcommand)]
    Library(crate::library::LibraryCommand),
}

/// The colours a face can take, as the app's picker names them.
const COLOURS: [(&str, f64); 8] = [
    ("red", 25.0),
    ("orange", 50.0),
    ("amber", 80.0),
    ("green", 145.0),
    ("teal", 185.0),
    ("blue", 250.0),
    ("purple", 295.0),
    ("pink", 340.0),
];

#[derive(Args)]
pub struct NewBot {
    /// Its name. With --template, the template's own where left out,
    /// numbered when a bot already has it: "Designer 2".
    #[arg(required_unless_present = "template")]
    name: Option<String>,
    /// Start from a template: designer, senior-software-engineer or
    /// product-manager. The bot gets its role, rules, three starter skills
    /// and face, and sends no greeting: brief it with `wain bot send`.
    #[arg(long)]
    template: Option<String>,
    /// Its face: round, organic, boxy, capsule, nub, cloud, hexagon, sun or
    /// triangle. Picked at random without it, or the template's.
    #[arg(long)]
    shape: Option<String>,
    /// Its colour: red, orange, amber, green, teal, blue, purple, pink, or a
    /// hue in degrees. Picked at random without it, or the template's.
    #[arg(long, alias = "color")]
    colour: Option<String>,
    /// The group the sidebar files it under, such as the product it works
    /// on. One bot naming a group is what makes it; any case matches.
    #[arg(long)]
    group: Option<String>,
    /// With `--machine cloud`: its Cloud machine's size, 2cpu-4gb, 4cpu-8gb
    /// or 8cpu-16gb. The organization's default for bots without it.
    #[arg(long)]
    size: Option<String>,
    /// With `--machine cloud`: the organization that pays, by name, where
    /// you are in more than one on Plus or Pro.
    #[arg(long)]
    org: Option<String>,
}

/// `--machine` naming a fresh Wain Cloud machine, as `wain session new` takes it.
const CLOUD: &str = "cloud";

#[derive(Args)]
pub struct BotLs {
    /// One JSON array, for reading with a program.
    #[arg(long)]
    json: bool,
}

#[derive(Args)]
pub struct BotSend {
    /// The bot's name or id, as `wain bot ls` prints them.
    bot: String,
    /// The message. Write it for someone who cannot see your conversation.
    prompt: String,
    /// Wants an answer: Wain passes the bot's reply back to your chat when its
    /// turn ends. Without it nothing comes back on its own.
    #[arg(long)]
    ask: bool,
}

#[derive(Args)]
pub struct BotRename {
    /// The bot's name or id.
    bot: String,
    name: String,
}

#[derive(Args)]
pub struct BotGroup {
    /// The bot's name or id.
    bot: String,
    /// The group's name. Any case matches a group another bot is in.
    #[arg(required_unless_present = "none", conflicts_with = "none")]
    group: Option<String>,
    /// Take the bot out of its group.
    #[arg(long)]
    none: bool,
}

#[derive(Args)]
pub struct BotArg {
    /// The bot's name or id.
    bot: String,
}

/// Why `--machine` cannot carry `command`, or `None` where it can.
pub fn machine_refusal(command: &BotCommand) -> Option<String> {
    match command {
        BotCommand::Routine(command) => crate::routine::machine_refusal(command),
        BotCommand::Library(command) => crate::library::machine_refusal(command),
        _ => None,
    }
}

pub fn run(command: BotCommand) -> Result<(), String> {
    match command {
        BotCommand::New(args) => {
            let hue = args.colour.as_deref().map(hue).transpose()?;
            let cloud = (args.size.is_some() || args.org.is_some()).then(|| CloudPick { size: args.size, org: args.org });
            if cloud.is_some() && MACHINE.get().map(String::as_str) != Some(CLOUD) {
                return Err("--size and --org are for a bot on Cloud: add --machine cloud".into());
            }
            let request = Request::CreateBot(CreateBot {
                name: args.name.unwrap_or_default(),
                shape: args.shape,
                hue,
                group: args.group,
                template: args.template,
            });
            let bot = answered(send_with(request, cloud)?)?;
            println!("{}", bot.id);
            let machine = bot.machine.as_deref().or(MACHINE.get().map(String::as_str)).map(machine_flag).unwrap_or_default();
            eprintln!(
                "Made \"{}\". Its chat starts with the first message: `wain {machine}bot send \"{}\" \"<message>\"`.",
                bot.name, bot.name
            );
            Ok(())
        }
        BotCommand::Ls(args) => match send(Request::ListBots)? {
            Response::Bots { bots } => {
                if args.json {
                    println!("{}", serde_json::to_string_pretty(&bots).unwrap_or_default());
                } else if bots.is_empty() {
                    eprintln!("No bots.");
                } else {
                    for bot in &bots {
                        println!("{}", line(bot));
                        for detail in details(bot) {
                            println!("    {detail}");
                        }
                    }
                }
                Ok(())
            }
            Response::Error { message } => Err(message),
            other => Err(unexpected(other)),
        },
        BotCommand::Send(args) => {
            let request = Request::SendToBot(SendToBot {
                bot: args.bot,
                prompt: args.prompt,
                from_session_id: parent_session_id(),
                ask: args.ask,
            });
            match send(request)? {
                Response::BotSent { bot, queued } => {
                    // The app's chat reads this line back for the id, which
                    // still names the bot once the name typed here no longer
                    // does: keep the shape in step with `botTranscript.ts`.
                    let verb = if queued { "Queued for" } else { "Sent to" };
                    println!("{verb} bot \"{}\" ({}).", bot.name, bot.id);
                    if queued {
                        eprintln!("It is mid-turn and will pick it up.");
                    }
                    Ok(())
                }
                Response::Error { message } => Err(message),
                other => Err(unexpected(other)),
            }
        }
        BotCommand::Rename(args) => {
            let bot = answered(send(Request::RenameBot(RenameBot { bot: args.bot, name: args.name }))?)?;
            eprintln!("Renamed it \"{}\".", bot.name);
            Ok(())
        }
        BotCommand::Group(args) => {
            let bot = answered(send(Request::SetBotGroup(SetBotGroup { bot: args.bot, group: args.group }))?)?;
            match &bot.group {
                Some(group) => eprintln!("Filed \"{}\" under {group}.", bot.name),
                None => eprintln!("\"{}\" is in no group.", bot.name),
            }
            Ok(())
        }
        BotCommand::Rm(args) => {
            let bot = answered(send(Request::RemoveBot(BotRef { bot: args.bot }))?)?;
            eprintln!("Deleted \"{}\".", bot.name);
            Ok(())
        }
        BotCommand::Routine(command) => crate::routine::run(command),
        BotCommand::Library(command) => crate::library::run(command),
    }
}

/// `--machine <name> `, quoted where the name has a space: "Designer on Cloud".
fn machine_flag(name: &str) -> String {
    match name.contains(char::is_whitespace) {
        true => format!("--machine \"{name}\" "),
        false => format!("--machine {name} "),
    }
}

fn answered(response: Response) -> Result<BotSummary, String> {
    match response {
        Response::Bot { bot } => Ok(bot),
        Response::Error { message } => Err(message),
        other => Err(unexpected(other)),
    }
}

/// A project's own name, not the whole path. Either separator, whatever this
/// machine's: a bot's task can live on a Windows server named from a Mac.
fn project_name(path: &str) -> &str {
    path.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().filter(|n| !n.is_empty()).unwrap_or(path)
}

/// A colour by name, or a hue in degrees.
fn hue(colour: &str) -> Result<f64, String> {
    let colour = colour.trim().to_lowercase();
    if let Some((_, hue)) = COLOURS.iter().find(|(name, _)| *name == colour) {
        return Ok(*hue);
    }
    colour.parse::<f64>().map_err(|_| {
        let names: Vec<_> = COLOURS.iter().map(|(name, _)| *name).collect();
        format!("no colour {colour:?} — try {}, or a hue in degrees", names.join(", "))
    })
}

/// One bot per line: id, its chat's session (or a dash before it has one),
/// then its name and whether it is working.
fn line(bot: &BotSummary) -> String {
    let working = if bot.working { "  (working)" } else { "" };
    format!("{}  {:<36}  {}{working}", bot.id, bot.session_id.as_deref().unwrap_or("-"), bot.name)
}

/// The indented lines under a bot: its group, its role, then one per open task.
fn details(bot: &BotSummary) -> Vec<String> {
    let mut out: Vec<String> = bot.group.iter().map(|g| format!("group: {g}")).collect();
    out.push(format!("role: {}", bot.role.as_deref().unwrap_or("none written yet")));
    for task in &bot.tasks {
        let project = project_name(&task.project_path);
        let branch = task.branch.as_deref().map(|b| format!(", {b}")).unwrap_or_default();
        let working = if task.working { ", working" } else { "" };
        out.push(format!("task: \"{}\" ({}) in {project}{branch}{working}", task.title, task.session_id));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The machine a bot on Cloud lands on is named with spaces, so the line
    /// that tells the reader how to message it quotes it.
    #[test]
    fn a_machine_with_a_space_is_quoted() {
        assert_eq!(machine_flag("Designer on Cloud"), "--machine \"Designer on Cloud\" ");
        assert_eq!(machine_flag("vps"), "--machine vps ");
    }

    #[test]
    fn a_colour_is_a_name_or_degrees() {
        assert_eq!(hue("Teal"), Ok(185.0));
        assert_eq!(hue("200"), Ok(200.0));
        assert!(hue("mauve").unwrap_err().contains("teal"));
    }

    fn new(argv: &[&str]) -> Result<NewBot, clap::error::ErrorKind> {
        use clap::Parser;
        match crate::Cli::try_parse_from([&["wain", "bot", "new"][..], argv].concat()) {
            Ok(crate::Cli { command: crate::Command::Bot(BotCommand::New(new)), .. }) => Ok(new),
            Ok(_) => panic!("not bot new"),
            Err(e) => Err(e.kind()),
        }
    }

    #[test]
    fn new_takes_a_name_a_template_or_both() {
        let named = new(&["Ops"]).unwrap();
        assert_eq!((named.name.as_deref(), named.template), (Some("Ops"), None));
        let templated = new(&["--template", "designer", "--group", "Acme"]).unwrap();
        assert_eq!((templated.name, templated.template.as_deref()), (None, Some("designer")));
        assert_eq!(templated.group.as_deref(), Some("Acme"));
        let both = new(&["Acme: Designer", "--template", "designer", "--colour", "teal"]).unwrap();
        assert_eq!((both.name.as_deref(), both.template.as_deref()), (Some("Acme: Designer"), Some("designer")));
        assert_eq!(new(&[]).err(), Some(clap::error::ErrorKind::MissingRequiredArgument), "neither");
    }

    fn group(argv: &[&str]) -> Result<BotGroup, clap::error::ErrorKind> {
        use clap::Parser;
        match crate::Cli::try_parse_from([&["wain", "bot", "group"][..], argv].concat()) {
            Ok(crate::Cli { command: crate::Command::Bot(BotCommand::Group(group)), .. }) => Ok(group),
            Ok(_) => panic!("not bot group"),
            Err(e) => Err(e.kind()),
        }
    }

    #[test]
    fn group_takes_a_name_or_none_but_not_both() {
        let named = group(&["Wain: QA", "Wain"]).unwrap();
        assert_eq!((named.bot.as_str(), named.group.as_deref(), named.none), ("Wain: QA", Some("Wain"), false));
        let none = group(&["Wain: QA", "--none"]).unwrap();
        assert_eq!((none.group, none.none), (None, true));
        assert!(group(&["Wain: QA"]).is_err(), "neither");
        assert!(group(&["Wain: QA", "Wain", "--none"]).is_err(), "both");
    }

    #[test]
    fn ls_prints_a_group_only_where_there_is_one() {
        let mut bot = BotSummary {
            id: "b".into(),
            name: "Wain: QA".into(),
            path: "/b".into(),
            session_id: None,
            shape: None,
            hue: None,
            group: None,
            role: Some("Tests Wain.".into()),
            working: false,
            tasks: Vec::new(),
            machine: None,
        };
        assert_eq!(details(&bot), ["role: Tests Wain."]);
        bot.group = Some("Wain".into());
        assert_eq!(details(&bot), ["group: Wain", "role: Tests Wain."]);
    }

    #[test]
    fn a_task_names_its_project_not_its_whole_path() {
        assert_eq!(project_name(r"C:\work\my repo"), "my repo");
        assert_eq!(project_name("/work/my repo/"), "my repo");
    }
}
