use super::*;
use std::io::{Read, Write};
use std::path::Path;

fn meta(id: &str, session: &str, number: u32) -> Meta {
    Meta {
        id: id.into(),
        session_id: session.into(),
        number,
        name: None,
        opened_by: Who::User,
        cwd: "/".into(),
        created_at: String::new(),
        kept: false,
        marks: Vec::new(),
        mark_seq: 0,
        log_start: 0,
        ended: None,
        last_exit: None,
        last_command: None,
        cols: 80,
        rows: 24,
        private: false,
        background: false,
    }
}

/// A terminal with no shell behind it, registered so `take` and `call` find it.
fn term_in(session: &str, number: u32) -> Arc<Term> {
    let id = uuid::Uuid::now_v7().to_string();
    let term = Arc::new(Term::new(meta(&id, session, number), Vec::new(), 0, None));
    lock(&TERMS).insert(id, term.clone());
    term
}

fn term() -> Arc<Term> {
    term_in(&uuid::Uuid::now_v7().to_string(), 1)
}

/// Marks a test terminal live: a real pty's master stands in, nothing reads it.
fn live(term: &Term) -> std::sync::mpsc::Receiver<(Vec<u64>, Vec<u8>, usize)> {
    let (input, keys) = std::sync::mpsc::channel();
    let pair = portable_pty::native_pty_system().openpty(portable_pty::PtySize::default()).unwrap();
    lock(&term.inner).running = Some(Running { master: pair.master, input, pid: None });
    keys
}

fn ingest(term: &Term, bytes: &[u8]) -> Effects {
    let mut fx = Effects::default();
    lock(&term.inner).ingest(&term.id, bytes, &mut fx);
    fx
}

fn subscribe(term: &Term, conn: u64) -> Arc<Outbox> {
    let outbox = Arc::new(Outbox::default());
    let sub = Sub { outbox: outbox.clone(), client: "c".into(), label: "Mac".into(), name: None, cols: 80, rows: 24, generation: 1, paste: false, line: Vec::new(), line_unknown: false, line_in_foreground: false };
    lock(&term.inner).subs.insert(conn, sub);
    outbox
}

fn events(frames: Vec<String>) -> Vec<Value> {
    frames.iter().map(|f| serde_json::from_str(f).unwrap()).collect()
}

fn output(events: &[Value]) -> String {
    events.iter().filter(|e| e["event"] == "terminal_output").map(|e| e["payload"]["data"].as_str().unwrap()).collect()
}

const PROMPT: &[u8] = b"\x1b]133;A\x07$ \x1b]133;B\x07";

#[test]
fn the_first_prompt_drops_what_the_probe_saw_the_shell_start() {
    let term = term();
    lock(&term.inner).start_command(Some("mv".into()), &mut Effects::default());
    ingest(&term, PROMPT);
    let inner = lock(&term.inner);
    assert!(inner.command.is_none(), "the shell's startup reads as a command that never ends");
    assert!(inner.at_prompt);
}

#[test]
fn shell_marks_open_and_close_a_command() {
    let term = term();
    ingest(&term, PROMPT);
    assert!(lock(&term.inner).at_prompt);
    assert_eq!(lock(&term.inner).prompt.as_ref().map(|p| p.col), Some(2));

    ingest(&term, b"ls\r\n\x1b]633;E;ls -la\x07\x1b]133;C\x07");
    let info = term.info();
    assert!(info.integrated);
    let command = info.command.expect("a command runs");
    assert_eq!((command.text.as_str(), command.by), ("ls -la", Who::User));

    let fx = ingest(&term, b"file\r\n\x1b]133;D;0\x07");
    assert!(fx.changed);
    assert!(fx.report.is_none(), "the user's own command is never reported to the agent");
    let info = term.info();
    assert!(info.command.is_none());
    assert_eq!((info.last_command.as_deref(), info.last_exit), (Some("ls -la"), Some(0)));
}

#[test]
fn the_agents_command_is_logged_and_reported() {
    let term = term();
    ingest(&term, PROMPT);
    lock(&term.inner).pending = Some(Pending { text: "pnpm test".into(), id: "cmd1".into(), at: Instant::now() });
    ingest(&term, b"pnpm test\r\n\x1b]633;E;pnpm test\x07\x1b]133;C\x07");
    let info = term.info();
    assert_eq!(info.command.as_ref().map(|c| c.by), Some(Who::Agent));
    assert_eq!(info.agent.as_ref().map(|a| a.state), Some(AgentState::Running));

    let fx = ingest(&term, b"1 failed\r\n\x1b]133;D;1\x07");
    match fx.logs.as_slice() {
        [AgentEventPayload::TerminalCommandEnded { command_id, exit_code, stopped, .. }] => {
            assert_eq!((command_id.as_str(), *exit_code, *stopped), ("cmd1", Some(1), false));
        }
        other => panic!("expected one ended row, got {other:?}"),
    }
    let report = fx.report.expect("nothing waited on it, so the agent is told");
    assert!(report.contains("pnpm test") && report.contains("code 1"), "{report}");
    assert!(term.info().agent.is_none());
}

#[test]
fn a_waited_command_is_not_reported_twice() {
    let term = term();
    ingest(&term, PROMPT);
    {
        let mut inner = lock(&term.inner);
        inner.pending = Some(Pending { text: "make".into(), id: "c".into(), at: Instant::now() });
    }
    let watch = Watch::new(&term);
    ingest(&term, b"\x1b]133;C\x07");
    let fx = ingest(&term, b"\x1b]133;D;0\x07");
    assert!(fx.report.is_none());
    assert_eq!(lock(&term.inner).last_done.as_ref().and_then(|d| d.agent_id.clone()).as_deref(), Some("c"));
    drop(watch);
    assert_eq!(lock(&term.inner).waits, 0);
}

#[test]
fn a_long_command_leaves_an_exit_mark() {
    let term = term();
    ingest(&term, PROMPT);
    ingest(&term, b"\x1b]633;E;cargo build\x07\x1b]133;C\x07");
    lock(&term.inner).command.as_mut().unwrap().since.0 = Instant::now() - Duration::from_secs(6);
    ingest(&term, b"done\r\n");
    let before = lock(&term.inner).end;
    ingest(&term, b"\x1b]133;D;0\x07$ ");
    let inner = lock(&term.inner);
    let mark = inner.meta.marks.last().expect("an exit mark");
    assert_eq!(mark.kind, MarkKind::Exited);
    assert_eq!(mark.command.as_deref(), Some("cargo build"));
    // Where the shell said the command ended, not where the chunk began.
    assert_eq!(mark.at, before + b"\x1b]133;D;0\x07".len() as u64);
}

#[test]
fn the_users_line_holds_the_agent_back() {
    let term = term();
    ingest(&term, PROMPT);
    assert!(!lock(&term.inner).user_line_dirty());
    ingest(&term, b"git sta");
    assert!(lock(&term.inner).user_line_dirty());

    // A right prompt drawn past a gap is not something the user typed.
    ingest(&term, b"\r\n");
    ingest(&term, PROMPT);
    ingest(&term, b"\x1b[70G10:42\x1b[3G");
    assert!(!lock(&term.inner).user_line_dirty());

    // Without integration, keystrokes since Enter are what count.
    let plain = self::term();
    lock(&plain.inner).user_typed = true;
    assert!(lock(&plain.inner).user_line_dirty());
}

#[test]
fn output_and_marks_reach_a_subscriber_in_order() {
    let term = term();
    let outbox = subscribe(&term, 1);
    ingest(&term, b"hello ");
    lock(&term.inner).add_mark(&term.id, MarkKind::Agent, None, None, None);
    ingest(&term, b"world");
    let got = events(take(&outbox));
    let kinds: Vec<&str> = got.iter().map(|e| e["event"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["terminal_output", "terminal_mark", "terminal_output"]);
    assert_eq!(got[0]["payload"]["at"], 0);
    assert_eq!(got[1]["payload"]["mark"]["at"], 6);
    assert_eq!(got[2]["payload"]["at"], 6);
    assert_eq!(output(&got), "hello world");
    assert!(take(&outbox).is_empty(), "nothing is sent twice");
}

#[test]
fn a_split_character_waits_for_its_last_byte() {
    let term = term();
    let outbox = subscribe(&term, 1);
    let euro = "€".as_bytes();
    ingest(&term, &[b"a".as_slice(), &euro[..2]].concat());
    assert_eq!(output(&events(take(&outbox))), "a");
    ingest(&term, &euro[2..]);
    assert_eq!(output(&events(take(&outbox))), "€");
}

#[test]
fn a_client_left_behind_the_ring_is_told_to_attach_again() {
    let term = term();
    let outbox = subscribe(&term, 1);
    ingest(&term, b"start");
    let line = vec![b'x'; 64 * 1024];
    for _ in 0..(RING / line.len() + 2) {
        ingest(&term, &line);
    }
    let got = events(take(&outbox));
    assert_eq!(got.len(), 1);
    assert_eq!(got[0]["event"], "terminal_reset");
    assert!(lock(&term.inner).ring.len() <= RING);
}

#[test]
fn attach_replies_with_the_scrollback_then_streams() {
    let term = term();
    ingest(&term, b"before");
    lock(&term.inner).add_mark(&term.id, MarkKind::Agent, None, None, None);
    let outbox = Arc::new(Outbox::default());
    let (replies, mut answers) = tokio::sync::mpsc::unbounded_channel();
    let args = json!({ "id": term.id, "cols": 100, "rows": 30, "client": "phone", "label": "iPhone", "show": false });
    call(7, &outbox, &replies, "terminal_attach", args, |answer| serde_json::to_string(&answer.unwrap()).unwrap());
    assert!(answers.try_recv().is_err(), "the attach reply went around the outbox");
    // Output landing before the writer runs still comes after the snapshot.
    ingest(&term, b" after");
    let frames = take(&outbox);
    let snapshot: Value = serde_json::from_str(&frames[0]).unwrap();
    assert_eq!(snapshot["start"], 0);
    let items = snapshot["items"].as_array().unwrap();
    assert_eq!(items[0]["data"], "before");
    assert_eq!(items[1]["mark"]["kind"], "agent");
    // Not shown, so the size stays the driver's.
    assert_eq!(snapshot["info"]["cols"], 80);

    assert_eq!(output(&events(frames[1..].to_vec())), " after");

    connection_closed(7);
    ingest(&term, b"!");
    assert!(take(&outbox).is_empty());
}

#[test]
fn a_shown_attach_takes_the_size() {
    let term = term();
    let _keys = live(&term);
    let outbox = Arc::new(Outbox::default());
    let (replies, _answers) = tokio::sync::mpsc::unbounded_channel();
    let args = json!({ "id": term.id, "cols": 100, "rows": 30, "client": "phone", "label": "iPhone", "show": true });
    call(8, &outbox, &replies, "terminal_attach", args, |_| String::new());
    let info = term.info();
    assert_eq!((info.cols, info.rows), (100, 30));
    assert_eq!(info.driver.map(|d| d.label).as_deref(), Some("iPhone"));
}

#[test]
fn finds_a_terminal_by_number_name_or_id() {
    let session = uuid::Uuid::now_v7().to_string();
    let first = term_in(&session, 1);
    let second = term_in(&session, 2);
    lock(&second.inner).meta.name = Some("dev server".into());
    assert_eq!(find(&session, Some("1")).unwrap().id, first.id);
    assert_eq!(find(&session, Some("Dev Server")).unwrap().id, second.id);
    assert_eq!(find(&session, Some(&second.id)).unwrap().id, second.id);
    let missing = find(&session, Some("9")).err().unwrap().to_string();
    assert!(missing.contains("Terminal (1)") && missing.contains("dev server (2)"), "{missing}");
    // Neither is running and none was used: no guess.
    assert!(find(&session, None).is_err());
    lock(&LAST_USED).insert(session.clone(), first.id.clone());
    assert_eq!(find(&session, None).unwrap().id, first.id);
}

/// When the terminal the agent used last is gone — swept idle (#425) — a
/// default lookup says so instead of guessing the reader's terminal, and a
/// bare `run` can tell closed from never-had-one and open fresh.
#[test]
fn a_gone_last_used_terminal_is_not_replaced_by_a_guess() {
    let session = uuid::Uuid::now_v7().to_string();
    let users = term_in(&session, 1);
    let _keys = live(&users);
    let agents = term_in(&session, 2);
    lock(&LAST_USED).insert(session.clone(), agents.id.clone());
    assert!(!last_used_gone(&session));
    lock(&TERMS).remove(&agents.id);
    assert!(last_used_gone(&session), "a swept terminal reads as gone, not as never used");
    let missing = find(&session, None).err().unwrap().to_string();
    assert!(missing.contains("used last is gone") && missing.contains("Terminal (1)"), "{missing}");
    // Never having used one still falls back to the only live terminal.
    lock(&LAST_USED).remove(&session);
    assert!(!last_used_gone(&session));
    assert_eq!(find(&session, None).unwrap().id, users.id);
}

/// A number the sweep freed is never handed out again in that session, so
/// a stale numeric target cannot land in a different shell.
#[test]
fn a_swept_number_is_not_handed_out_again() {
    let session = uuid::Uuid::now_v7().to_string();
    assert_eq!(next_number(&session, &[1]), 2);
    lock(&SWEPT_MAX).insert(session.clone(), 2);
    assert_eq!(next_number(&session, &[1]), 3, "2 was swept");
    assert_eq!(next_number(&session, &[1, 3]), 4);
    let fresh = uuid::Uuid::now_v7().to_string();
    assert_eq!(next_number(&fresh, &[2]), 1, "another session keeps its own numbers");
}

#[test]
fn ls_says_what_runs_and_who_started_it() {
    let term = term();
    ingest(&term, PROMPT);
    lock(&term.inner).pending = Some(Pending { text: "pnpm dev".into(), id: "x".into(), at: Instant::now() });
    ingest(&term, b"\x1b]133;C\x07");
    lock(&term.inner).ports = vec![5173];
    let line = describe(&term.info());
    assert_eq!(line, "1  Terminal  opened by the user  running `pnpm dev` (started by you)  :5173");
}

#[test]
fn output_is_cut_on_character_edges() {
    assert_eq!(whole_end("a€".as_bytes()), 4);
    assert_eq!(whole_end(&"a€".as_bytes()[..3]), 1);
    assert_eq!(whole_end(b""), 0);
    let text = "é".repeat(40_000);
    let mut items = Vec::new();
    push_output(&mut items, "t", 0, text.as_bytes());
    assert!(items.len() > 1);
    let joined: String = items.iter().map(|i| i["data"].as_str().unwrap()).collect();
    assert_eq!(joined, text);
    assert_eq!(items[1]["at"], items[0]["end"]);
}

fn tempdir() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("wain-terminal-{}", uuid::Uuid::now_v7()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn wait_until(what: &str, term: &Term, done: impl Fn(&Inner) -> bool) {
    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline {
        if done(&lock(&term.inner)) {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let inner = lock(&term.inner);
    panic!("timed out waiting for {what}; output:\n{:?}", String::from_utf8_lossy(&inner.ring));
}

/// The integration scripts in real shells, with an empty home so nothing of
/// this machine's own config is read: each must say where its prompt ends,
/// what command runs and how it exited.
#[cfg(unix)]
#[test]
fn real_shells_report_their_commands() {
    use portable_pty::{NativePtySystem, PtySize, PtySystem};
    let dir = tempdir();
    let scripts = dir.join("shell");
    pty::write_scripts(&scripts).unwrap();
    let home = dir.join("home");
    std::fs::create_dir_all(&home).unwrap();
    let mut tried = 0;
    for name in ["zsh", "bash", "fish"] {
        let Some(shell) = ["/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"]
            .iter()
            .map(|d| Path::new(d).join(name))
            .find(|p| p.exists())
        else {
            continue;
        };
        tried += 1;
        let mut cmd = pty::command(&shell, &scripts);
        cmd.cwd(&home);
        cmd.env("HOME", &home);
        cmd.env("XDG_CONFIG_HOME", home.join(".config"));
        cmd.env("BASH_SILENCE_DEPRECATION_WARNING", "1");
        cmd.env("HISTCONTROL", "ignorespace");
        if name == "zsh" {
            cmd.env("WAIN_USER_ZDOTDIR", &home);
        }
        let pair = NativePtySystem::default().openpty(PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 }).unwrap();
        let mut child = pair.slave.spawn_command(cmd).unwrap();
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader().unwrap();
        let mut writer = pair.master.take_writer().unwrap();
        let term = term();
        let feeding = term.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 4096];
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                ingest(&feeding, &buf[..n]);
            }
        });

        wait_until(&format!("{name}'s first prompt"), &term, |i| i.at_prompt);
        writer.write_all(b"echo wain-$((40+2))\r").unwrap();
        wait_until(&format!("{name} to report echo"), &term, |i| {
            i.last_done.as_ref().is_some_and(|d| d.text.starts_with("echo wain")) && i.at_prompt
        });
        {
            let inner = lock(&term.inner);
            let done = inner.last_done.clone().unwrap();
            assert_eq!(done.text, "echo wain-$((40+2))", "{name}");
            assert_eq!(done.code, Some(0), "{name}");
            assert!(text::plain(&inner.ring).contains("wain-42"), "{name}");
            assert!(!inner.user_line_dirty(), "{name}: an empty prompt reads as empty");
        }
        writer.write_all(b"false\r").unwrap();
        wait_until(&format!("{name} to report false"), &term, |i| i.last_done.as_ref().is_some_and(|d| d.text == "false"));
        assert_eq!(lock(&term.inner).last_done.as_ref().unwrap().code, Some(1), "{name}");
        // An empty Enter runs nothing, so it must not report `false` again.
        let (done, before) = {
            let inner = lock(&term.inner);
            (inner.last_done.as_ref().unwrap().id.clone(), inner.end)
        };
        writer.write_all(b"\r").unwrap();
        wait_until(&format!("{name}'s prompt after an empty Enter"), &term, |i| {
            let from = before.saturating_sub(i.start) as usize;
            i.ring.get(from..).is_some_and(|tail| tail.windows(8).any(|w| w == b"\x1b]133;A\x07"))
        });
        assert_eq!(lock(&term.inner).last_done.as_ref().unwrap().id, done, "{name}: an empty Enter read as a command");
        if name == "bash" {
            // Kept out of history, so `history 1` still names `false`.
            writer.write_all(b" echo spaced\r").unwrap();
            wait_until("bash to report a command kept out of history", &term, |i| {
                i.last_done.as_ref().is_some_and(|d| d.id != done) && i.at_prompt
            });
            assert_eq!(lock(&term.inner).last_done.as_ref().unwrap().text, "echo spaced");
        }
        writer.write_all(b"exit\r").unwrap();
        let _ = child.wait();
    }
    assert!(tried > 0, "no shell to test with");
    let _ = std::fs::remove_dir_all(dir);
}

/// The gate judges its refusals again after waiting: a command the reader
/// starts while the agent waits must refuse the agent's, not take its keys.
#[tokio::test]
async fn the_gate_checks_again_after_waiting() {
    let term = term();
    let _keys = live(&term);
    ingest(&term, PROMPT);
    lock(&term.inner).user_key_at = Some(Instant::now());
    let idle = |term: &Term| -> Result<()> {
        if lock(&term.inner).command.is_some() {
            bail!("busy");
        }
        Ok(())
    };
    let gated = tokio::spawn({
        let term = term.clone();
        async move { gate(&term, idle).await }
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!gated.is_finished(), "the gate let the agent in while the reader typed");
    ingest(&term, b"\x1b]633;E;ssh prod\x07\x1b]133;C\x07");
    lock(&term.inner).user_key_at = None;
    let refused = tokio::time::timeout(Duration::from_secs(2), gated).await.unwrap().unwrap();
    assert_eq!(refused.unwrap_err().to_string(), "busy");
    assert_eq!(lock(&term.inner).agent, None, "the strip still says the agent waits");
}

/// A new shell echoes what arrives before its first prompt above that prompt,
/// so the agent waits for it, and says nothing: the reader is not typing.
#[tokio::test]
async fn the_gate_waits_for_a_new_shells_first_prompt() {
    let term = term();
    let _keys = live(&term);
    let gated = tokio::spawn({
        let term = term.clone();
        async move { gate(&term, |_: &Term| Ok(())).await }
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!gated.is_finished(), "the agent typed before the shell drew its prompt");
    ingest(&term, PROMPT);
    let waited = tokio::time::timeout(Duration::from_secs(2), gated).await.unwrap().unwrap();
    assert_eq!(waited.unwrap(), None);
    assert_eq!(lock(&term.inner).agent, None);
}

/// A password prompt that comes up mid-typing stops the rest: neither the
/// Enter nor any later line goes into it.
#[tokio::test]
async fn typing_stops_at_a_password_prompt() {
    let term = term();
    let keys = live(&term);
    ingest(&term, PROMPT);
    let typing = tokio::spawn({
        let term = term.clone();
        async move { type_in(&term, "sudo true\nhunter2", true, None).await }
    });
    let mut typed = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(5);
    while !typed.ends_with(b"sudo true") && Instant::now() < deadline {
        while let Ok((_seqs, bytes, _reserved)) = keys.try_recv() {
            typed.extend(bytes);
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    }
    lock(&term.inner).waiting = Some(Waiting::Password);
    let refused = typing.await.unwrap().unwrap_err().to_string();
    assert!(refused.contains("password"), "{refused}");
    typed.extend(keys.try_iter().map(|(_, bytes, _)| bytes).flatten());
    assert_eq!(String::from_utf8_lossy(&typed), "sudo true");
}

/// A save landing after the tab closed must not bring the terminal back at the next start.
#[tokio::test(flavor = "multi_thread")]
async fn a_closed_terminal_stays_off_disk() {
    let dir = DIR.get_or_init(tempdir).clone();
    let term = term();
    let path = dir.join(format!("{}.json", term.id));
    term.save();
    let deadline = Instant::now() + Duration::from_secs(5);
    while !path.exists() && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(path.exists(), "the first save never landed");
    remove(&term).await;
    term.save();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!path.exists(), "a save after remove wrote the terminal back");
}

/// A Wain Cloud sign-in's terminal (#257) is the reader's alone: the agent
/// never finds it, and nothing of it lands on disk.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_private_terminal_stays_off_disk_and_out_of_the_agents_reach() {
    DIR.get_or_init(tempdir);
    let session = uuid::Uuid::now_v7().to_string();
    let shared_one = term_in(&session, 1);
    let mut program = portable_pty::CommandBuilder::new("/bin/sh");
    program.args(["-c", "echo signing in; exit 3"]);
    let private = open_private(&session, "/", program).await.unwrap();
    let info = private.info();
    assert!(info.private && info.number == 2, "{info:?}");
    let code = tokio::time::timeout(Duration::from_secs(10), private.watch(|_, ended| ended.map(|e| e.code))).await.unwrap();
    assert_eq!(code, Some(3));
    assert!(private.watch(|bytes, _| Some(text::plain(bytes))).await.contains("signing in"));
    for path in [meta_path(&private.id), log_path(&private.id)].into_iter().flatten() {
        assert!(!path.exists(), "{} was written", path.display());
    }
    assert_eq!(shared(&session).iter().map(|t| t.id.clone()).collect::<Vec<_>>(), [shared_one.id.clone()]);
    assert!(find(&session, Some("2")).is_err() && find(&session, Some(&private.id)).is_err());
}

/// The agent's own command line, echoed as it types, must not satisfy its
/// `--wait-for`: only what the command prints does.
#[tokio::test]
async fn a_wait_for_text_skips_the_typed_command() {
    let term = term();
    let _keys = live(&term);
    ingest(&term, PROMPT);
    let from = lock(&term.inner).end;
    lock(&term.inner).pending = Some(Pending { text: "echo; echo READY".into(), id: "c".into(), at: Instant::now() });
    ingest(&term, b"echo; echo READY\r\n");
    let waiting = tokio::spawn({
        let term = term.clone();
        async move { wait_on(&term, from, Some("READY"), Some("c".into()), Duration::from_secs(5)).await }
    });
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!waiting.is_finished(), "the echo alone settled the wait");
    ingest(&term, b"\x1b]633;E;echo; echo READY\x07\x1b]133;C\x07\r\nREADY\r\n");
    term.changed.notify_waiters();
    assert!(matches!(waiting.await.unwrap(), Settled::Found));

    // A command that ends without printing it settles on its end.
    ingest(&term, b"\x1b]133;D;0\x07");
    ingest(&term, PROMPT);
    let from = lock(&term.inner).end;
    lock(&term.inner).pending = Some(Pending { text: "true # READY".into(), id: "d".into(), at: Instant::now() });
    ingest(&term, b"true # READY\r\n\x1b]633;E;true # READY\x07\x1b]133;C\x07\x1b]133;D;0\x07");
    let settled = wait_on(&term, from, Some("READY"), Some("d".into()), Duration::from_secs(5)).await;
    assert!(matches!(settled, Settled::Exited(Done { code: Some(0), .. })));
}

#[test]
fn the_agent_stopping_its_own_command_is_not_reported_back() {
    let term = term();
    ingest(&term, PROMPT);
    lock(&term.inner).pending = Some(Pending { text: "pnpm dev".into(), id: "c".into(), at: Instant::now() });
    ingest(&term, b"\x1b]133;C\x07");
    {
        let mut inner = lock(&term.inner);
        let command_id = inner.command.as_ref().unwrap().id.clone();
        let id = term.id.clone();
        inner.add_mark(&id, MarkKind::Stopped, Some(&Stopper::Agent), None, None);
        inner.stop = Some(Stop { command_id, by: Stopper::Agent, pids: Vec::new() });
    }
    let fx = ingest(&term, b"^C\r\n\x1b]133;D;130\x07");
    assert!(fx.report.is_none());
    assert!(matches!(fx.logs.as_slice(), [AgentEventPayload::TerminalCommandEnded { stopped: true, stopped_by: None, .. }]));
    assert_eq!(lock(&term.inner).meta.marks.last().unwrap().who, Some(Who::Agent));
    assert_eq!(lock(&term.inner).meta.last_exit, None, "a stopped command reads as failed");

    // A new command forgets the last one's exit: cut off by a restart, it
    // would otherwise wear the failure of the command before it.
    ingest(&term, b"\x1b]133;C\x07\x1b]133;D;64\x07");
    assert_eq!(lock(&term.inner).meta.last_exit, Some(64));
    lock(&term.inner).pending = Some(Pending { text: "ping".into(), id: "e".into(), at: Instant::now() });
    let fx = ingest(&term, b"\x1b]133;C\x07");
    assert_eq!(lock(&term.inner).meta.last_exit, None, "a running command keeps the last one's exit");
    assert!(fx.meta, "the cleared exit is not saved, so a restart brings it back");
    lock(&term.inner).pending = None;
    lock(&term.inner).command = None;
    lock(&term.inner).agent = None;

    // The user's Stop is reported, by name.
    lock(&term.inner).pending = Some(Pending { text: "pnpm dev".into(), id: "d".into(), at: Instant::now() });
    ingest(&term, b"\x1b]133;C\x07");
    {
        let mut inner = lock(&term.inner);
        let command_id = inner.command.as_ref().unwrap().id.clone();
        inner.stop = Some(Stop { command_id, by: Stopper::User(Some("Ismat".into())), pids: Vec::new() });
    }
    let fx = ingest(&term, b"\x1b]133;D;130\x07");
    assert!(fx.report.unwrap().starts_with("Ismat stopped `pnpm dev`"));
}

/// An agent background terminal whose last command finished, was read, and
/// has been idle past the grace is the sweep's (#425); every hold-open shape
/// around it is not.
#[test]
fn an_idle_agent_background_terminal_waits_for_its_output_to_be_read() {
    let session = uuid::Uuid::now_v7().to_string();
    let term = term_in(&session, 1);
    {
        let mut inner = lock(&term.inner);
        inner.meta.opened_by = Who::Agent;
        inner.meta.background = true;
    }
    let _keys = live(&term);
    ingest(&term, PROMPT);
    {
        let mut inner = lock(&term.inner);
        inner.pending = Some(Pending { text: "true".into(), id: "c".into(), at: Instant::now() });
    }
    ingest(&term, b"\x1b]633;E;true\x07\x1b]133;C\x07");
    ingest(&term, b"done\r\n\x1b]133;D;0\x07");
    {
        let mut inner = lock(&term.inner);
        assert!(inner.finished_by_agent);
        // The prompt redraw after the exit is not the command's output:
        // reading only up to the finish is enough.
        inner.agent_read = inner.finished_end;
        inner.finished_at = Some(Instant::now() - Duration::from_secs(60));
    }
    assert!(lock(&term.inner).idle_to_close(), "read, finished, and long idle");
    assert!(term.info().background && describe(&term.info()).contains("background"));
    // Unread output holds it open, however long it has sat.
    {
        let mut inner = lock(&term.inner);
        inner.agent_read = 0;
    }
    assert!(!lock(&term.inner).idle_to_close());
    // A reader attached to it holds it open.
    let _outbox = subscribe(&term, 41);
    {
        let mut inner = lock(&term.inner);
        inner.agent_read = inner.finished_end;
    }
    assert!(!lock(&term.inner).idle_to_close());
    lock(&term.inner).subs.remove(&41);
    // Freshly finished is inside the grace.
    {
        let mut inner = lock(&term.inner);
        inner.finished_at = Some(Instant::now());
    }
    assert!(!lock(&term.inner).idle_to_close());
    // Shown work and the reader's own terminals are never the sweep's.
    {
        let mut inner = lock(&term.inner);
        inner.finished_at = Some(Instant::now() - Duration::from_secs(60));
        inner.meta.background = false;
    }
    assert!(!lock(&term.inner).idle_to_close());
    {
        let mut inner = lock(&term.inner);
        inner.meta.background = true;
        inner.meta.opened_by = Who::User;
    }
    assert!(!lock(&term.inner).idle_to_close());
}

/// A never-used agent shell closes on the same clock, and a command the
/// reader ran in an agent's terminal is not the agent's to sweep.
#[test]
fn a_never_used_agent_shell_sweeps_but_a_users_command_does_not() {
    let session = uuid::Uuid::now_v7().to_string();
    let term = term_in(&session, 1);
    {
        let mut inner = lock(&term.inner);
        inner.meta.opened_by = Who::Agent;
        inner.meta.background = true;
        inner.opened = Instant::now() - Duration::from_secs(60);
    }
    let _keys = live(&term);
    assert!(lock(&term.inner).idle_to_close(), "opened long ago, nothing ever ran");
    // The agent's own recent touch holds it open between steps, and a name
    // chosen for work not started yet holds it however long ago that was.
    {
        let mut inner = lock(&term.inner);
        inner.agent_seen = Some(Instant::now());
    }
    assert!(!lock(&term.inner).idle_to_close(), "the agent just looked at it");
    {
        let mut inner = lock(&term.inner);
        inner.agent_seen = None;
        inner.meta.name = Some("dev server".into());
    }
    assert!(!lock(&term.inner).idle_to_close(), "named for work not started yet");

    let other = term_in(&session, 2);
    {
        let mut inner = lock(&other.inner);
        inner.meta.opened_by = Who::Agent;
        inner.meta.background = true;
    }
    let _keys = live(&other);
    ingest(&other, PROMPT);
    ingest(&other, b"\x1b]633;E;ls\x07\x1b]133;C\x07");
    ingest(&other, b"\x1b]133;D;0\x07");
    {
        let mut inner = lock(&other.inner);
        assert!(!inner.finished_by_agent);
        inner.finished_at = Some(Instant::now() - Duration::from_secs(60));
        inner.agent_read = inner.end;
    }
    assert!(!lock(&other.inner).idle_to_close());
}

/// A shown attach is the reader taking a background terminal over (#425):
/// promoted at once, and the snapshot it answers already says so.
#[tokio::test(flavor = "multi_thread")]
async fn a_shown_attach_promotes_a_background_terminal() {
    let term = term();
    {
        let mut inner = lock(&term.inner);
        inner.meta.opened_by = Who::Agent;
        inner.meta.background = true;
    }
    let _keys = live(&term);
    let outbox = Arc::new(Outbox::default());
    let (replies, _answers) = tokio::sync::mpsc::unbounded_channel();
    let args = json!({ "id": term.id, "cols": 80, "rows": 24, "client": "phone", "label": "iPhone", "show": false });
    call(51, &outbox, &replies, "terminal_attach", args, |_| String::new());
    assert!(term.info().background, "a hidden attach only listens");

    let args = json!({ "id": term.id, "cols": 80, "rows": 24, "client": "phone", "label": "iPhone", "show": true });
    call(51, &outbox, &replies, "terminal_attach", args, |_| String::new());
    assert!(!term.info().background, "on screen is taken over");
}

/// Take over is explicit (#425 UI): its command promotes a background
/// terminal at once, while typing an answer to a password prompt does not —
/// answering keeps the run the agent's.
#[tokio::test(flavor = "multi_thread")]
async fn takeover_promotes_but_answering_a_password_does_not() {
    let term = term();
    {
        let mut inner = lock(&term.inner);
        inner.meta.opened_by = Who::Agent;
        inner.meta.background = true;
    }
    let _keys = live(&term);
    let _outbox = subscribe(&term, 9);
    lock(&term.inner).waiting = Some(Waiting::Password);
    input(&term, 9, 1, &[], b"secret\r").await.unwrap();
    assert!(term.info().background, "answering a password prompt keeps the agent's run");

    let outbox = Arc::new(Outbox::default());
    let (replies, _answers) = tokio::sync::mpsc::unbounded_channel();
    call(9, &outbox, &replies, "terminal_takeover", json!({ "id": term.id }), |_| String::new());
    assert!(!term.info().background, "Take over makes it the reader's");
}

/// The sweep's process guard: a shell with a live child under it — a
/// backgrounded server — is kept, however idle the prompt looks (#425).
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn the_sweep_keeps_a_terminal_with_a_live_child() {
    let session = uuid::Uuid::now_v7().to_string();
    let term = term_in(&session, 1);
    let mut child = std::process::Command::new("/bin/sh").args(["-c", "sleep 30 & wait"]).spawn().unwrap();
    {
        let mut inner = lock(&term.inner);
        inner.meta.opened_by = Who::Agent;
        inner.meta.background = true;
        inner.opened = Instant::now() - Duration::from_secs(60);
        let (input, _keys) = std::sync::mpsc::channel();
        let pair = portable_pty::native_pty_system().openpty(portable_pty::PtySize::default()).unwrap();
        inner.running = Some(Running { master: pair.master, input, pid: Some(child.id()) });
    }
    assert!(lock(&term.inner).idle_to_close(), "the prompt alone looks idle");
    // The backgrounded sleep may need a moment to exist under the shell.
    let deadline = Instant::now() + Duration::from_secs(5);
    while crate::local_servers::descendants(child.id()).len() < 2 && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    sweep_idle().await;
    assert!(get(&term.id).is_some(), "the backgrounded child holds the terminal open");
    let _ = child.kill();
    let _ = child.wait();
}

#[test]
fn answers_to_the_agent_are_masked_whole() {
    let token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789AB";
    let Response::Terminal { output, data } = answer(format!("ran `echo {token}`"), json!({ "lastCommand": format!("echo {token}") })) else {
        panic!("not a terminal answer")
    };
    assert!(!output.contains(token) && !data.to_string().contains(token), "{output} {data}");
    assert_eq!(data["lastCommand"], "echo [secret GitHub token]");
}

/// A kill gives the grace only to what is still running: a process that
/// exits on SIGTERM is not held for all of it.
#[cfg(unix)]
#[tokio::test]
async fn a_kill_returns_once_everything_exited() {
    let mut child = std::process::Command::new("sleep").arg("30").spawn().unwrap();
    let pid = child.id();
    // Reaped as the shell or launchd would, or it lingers as a zombie.
    let reaper = std::thread::spawn(move || child.wait());
    let started = Instant::now();
    pty::kill_all(vec![pid]).await;
    assert!(started.elapsed() < Duration::from_secs(2), "{:?}", started.elapsed());
    assert!(!reaper.join().unwrap().unwrap().success());
}
