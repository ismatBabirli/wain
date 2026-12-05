//! The built-in terminal's text work, kept pure so it is tested apart from any
//! pty: the shell's marks read out of the byte stream, raw output turned into
//! the plain text an agent reads, secrets masked out of it, and key names.

use std::sync::LazyLock;

/// A shell-integration mark: the OSC 133 sequences our hooks print (the ones
/// VS Code and iTerm2 print too), and OSC 633;E for the command line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ShellMark {
    /// `133;A`, a prompt is about to be drawn.
    PromptStart,
    /// `133;B`, the prompt is drawn and what follows is the user's line.
    PromptEnd,
    /// `133;C`, Enter was pressed and the command's output follows.
    CommandStart,
    /// `133;D[;code]`, the command finished.
    CommandEnd(Option<i32>),
    /// `633;E;text`, the command line about to run.
    CommandLine(String),
}

/// A sequence longer than this is not ours: dropped, never buffered further.
const OSC_CAP: usize = 8 * 1024;

#[derive(Default, Clone, Copy, PartialEq, Eq)]
enum State {
    #[default]
    Ground,
    Esc,
    Osc,
    OscEsc,
}

/// Finds shell marks across chunk boundaries, so a mark split between two
/// reads is still found.
#[derive(Default)]
pub struct OscScanner {
    state: State,
    buf: Vec<u8>,
}

impl OscScanner {
    /// Each mark completed in `bytes`, with the index just past its
    /// terminator: the caller feeds the screen up to there before acting on it.
    pub fn scan(&mut self, bytes: &[u8]) -> Vec<(usize, ShellMark)> {
        let mut found = Vec::new();
        for (i, &b) in bytes.iter().enumerate() {
            self.state = match (self.state, b) {
                (State::Ground, 0x1b) => State::Esc,
                (State::Ground, _) => State::Ground,
                (State::Esc, b']') => {
                    self.buf.clear();
                    State::Osc
                }
                (State::Esc, 0x1b) => State::Esc,
                (State::Esc, _) => State::Ground,
                (State::Osc, 0x07) => {
                    found.extend(parse_mark(&self.buf).map(|m| (i + 1, m)));
                    State::Ground
                }
                (State::Osc, 0x1b) => State::OscEsc,
                (State::Osc, _) if self.buf.len() >= OSC_CAP => State::Ground,
                (State::Osc, b) => {
                    self.buf.push(b);
                    State::Osc
                }
                (State::OscEsc, b'\\') => {
                    found.extend(parse_mark(&self.buf).map(|m| (i + 1, m)));
                    State::Ground
                }
                // ESC inside an OSC with no backslash: the OSC is abandoned
                // and this ESC starts whatever comes next.
                (State::OscEsc, b']') => {
                    self.buf.clear();
                    State::Osc
                }
                (State::OscEsc, _) => State::Ground,
            };
        }
        found
    }
}

fn parse_mark(payload: &[u8]) -> Option<ShellMark> {
    let text = std::str::from_utf8(payload).ok()?;
    if let Some(line) = text.strip_prefix("633;E;") {
        return Some(ShellMark::CommandLine(line.trim().to_string()));
    }
    let rest = text.strip_prefix("133;")?;
    let mut parts = rest.split(';');
    Some(match parts.next()? {
        "A" => ShellMark::PromptStart,
        "B" => ShellMark::PromptEnd,
        "C" => ShellMark::CommandStart,
        "D" => ShellMark::CommandEnd(parts.next().and_then(|c| c.trim().parse().ok())),
        _ => return None,
    })
}

/// Raw terminal output as the lines a reader would see once it settled: escape
/// sequences dropped, a carriage return rewriting its line, backspace and
/// erase-in-line applied. A progress bar redrawn a hundred times reads as its
/// last frame. Line-oriented output only: a full-screen program is read off
/// the screen model instead.
pub fn plain(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    let mut out = String::new();
    let mut line: Vec<char> = Vec::new();
    let mut col = 0usize;
    let mut chars = text.chars().peekable();
    let put = |line: &mut Vec<char>, col: &mut usize, c: char| {
        while line.len() < *col {
            line.push(' ');
        }
        if *col < line.len() {
            line[*col] = c;
        } else {
            line.push(c);
        }
        *col += 1;
    };
    let flush = |out: &mut String, line: &mut Vec<char>| {
        let s: String = line.iter().collect();
        out.push_str(s.trim_end());
        out.push('\n');
        line.clear();
    };
    while let Some(c) = chars.next() {
        match c {
            '\x1b' => match chars.next() {
                Some('[') => {
                    let mut params = String::new();
                    let mut fin = None;
                    for n in chars.by_ref() {
                        if ('\x40'..='\x7e').contains(&n) {
                            fin = Some(n);
                            break;
                        }
                        params.push(n);
                    }
                    let n = params.parse::<usize>().unwrap_or(1).max(1);
                    match fin {
                        Some('K') => match params.as_str() {
                            "" | "0" => line.truncate(col),
                            "1" => line.iter_mut().take(col).for_each(|c| *c = ' '),
                            "2" => line.clear(),
                            _ => {}
                        },
                        Some('G') => col = n - 1,
                        Some('C') => col += n,
                        Some('D') => col = col.saturating_sub(n),
                        _ => {}
                    }
                }
                Some(']') => {
                    while let Some(n) = chars.next() {
                        if n == '\x07' {
                            break;
                        }
                        if n == '\x1b' {
                            chars.next();
                            break;
                        }
                    }
                }
                Some('(' | ')' | '*' | '+') => {
                    chars.next();
                }
                _ => {}
            },
            '\r' if chars.peek() == Some(&'\n') => {}
            '\r' => col = 0,
            '\n' => {
                flush(&mut out, &mut line);
                col = 0;
            }
            '\x08' => col = col.saturating_sub(1),
            '\t' => {
                let to = (col / 8 + 1) * 8;
                while col < to {
                    put(&mut line, &mut col, ' ');
                }
            }
            c if c.is_control() => {}
            c => put(&mut line, &mut col, c),
        }
    }
    if !line.is_empty() {
        flush(&mut out, &mut line);
    }
    out
}

/// The last `n` lines of `text`, with a note of how many came before.
pub fn tail(text: &str, n: usize) -> String {
    let lines: Vec<&str> = text.lines().collect();
    if lines.len() <= n {
        return text.to_string();
    }
    let cut = lines.len() - n;
    format!("(… {cut} earlier lines)\n{}\n", lines[cut..].join("\n"))
}

/// Common token shapes, each with the name it is masked under. Written to
/// under-match: a false positive hides a line the agent needed, so each
/// pattern carries its vendor's own prefix.
static TOKENS: LazyLock<Vec<(regex::Regex, &'static str)>> = LazyLock::new(|| {
    [
        (r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|\z)", "private key"),
        (r"\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})\b", "GitHub token"),
        (r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b", "AWS key"),
        (r"\bxox[abposr]-[A-Za-z0-9-]{10,}", "Slack token"),
        (r"\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}", "API key"),
        (r"\bAIza[0-9A-Za-z_-]{35}\b", "Google API key"),
        (r"\b[rs]k_live_[0-9A-Za-z]{16,}\b", "Stripe key"),
        (r"\bnpm_[A-Za-z0-9]{36}\b", "npm token"),
    ]
    .into_iter()
    .map(|(pattern, name)| (regex::Regex::new(pattern).expect("token pattern"), name))
    .collect()
});

/// `text` as the agent may read it: each Vault or secret-card value replaced by
/// its name, `[secret GH_TOKEN]`, and common token shapes by theirs. The
/// secret card promises a value never enters the model's context; a terminal
/// is the easiest way round that promise, so every agent read comes through
/// here.
pub fn mask(text: &str) -> String {
    let named = crate::secrets::mask_named(text).unwrap_or_else(|| text.to_string());
    mask_shapes(&named)
}

fn mask_shapes(text: &str) -> String {
    let mut out = std::borrow::Cow::Borrowed(text);
    for (pattern, name) in TOKENS.iter() {
        if pattern.is_match(&out) {
            out = std::borrow::Cow::Owned(pattern.replace_all(&out, format!("[secret {name}]").as_str()).into_owned());
        }
    }
    out.into_owned()
}

/// A key name as `wain terminal key` takes it — `Enter`, `Tab`, `Up`, `C-c`,
/// `Ctrl+d`, `^Z`, `F2` or a single character — as the bytes a terminal sends.
pub fn key_bytes(name: &str) -> Result<Vec<u8>, String> {
    let lower = name.to_ascii_lowercase();
    let fixed: Option<&[u8]> = match lower.as_str() {
        "enter" | "return" | "cr" => Some(b"\r"),
        "tab" => Some(b"\t"),
        "shift+tab" | "backtab" => Some(b"\x1b[Z"),
        "escape" | "esc" => Some(b"\x1b"),
        "backspace" | "bs" => Some(b"\x7f"),
        "space" => Some(b" "),
        "up" => Some(b"\x1b[A"),
        "down" => Some(b"\x1b[B"),
        "right" => Some(b"\x1b[C"),
        "left" => Some(b"\x1b[D"),
        "home" => Some(b"\x1b[H"),
        "end" => Some(b"\x1b[F"),
        "pageup" | "pgup" => Some(b"\x1b[5~"),
        "pagedown" | "pgdn" => Some(b"\x1b[6~"),
        "delete" | "del" => Some(b"\x1b[3~"),
        "insert" => Some(b"\x1b[2~"),
        "f1" => Some(b"\x1bOP"),
        "f2" => Some(b"\x1bOQ"),
        "f3" => Some(b"\x1bOR"),
        "f4" => Some(b"\x1bOS"),
        _ => None,
    };
    if let Some(bytes) = fixed {
        return Ok(bytes.to_vec());
    }
    let ctrl = lower
        .strip_prefix("c-")
        .or_else(|| lower.strip_prefix("ctrl+"))
        .or_else(|| lower.strip_prefix("ctrl-"))
        .or_else(|| lower.strip_prefix('^'));
    if let Some(rest) = ctrl {
        let mut chars = rest.chars();
        return match (chars.next(), chars.next()) {
            (Some(c), None) if c.is_ascii_alphabetic() || "@[\\]^_".contains(c) => {
                Ok(vec![(c.to_ascii_uppercase() as u8) & 0x1f])
            }
            _ => Err(format!("unknown key {name}")),
        };
    }
    let mut chars = name.chars();
    match (chars.next(), chars.next()) {
        (Some(c), None) => Ok(c.to_string().into_bytes()),
        _ => Err(format!(
            "unknown key {name}: use Enter, Tab, Escape, Backspace, Up, Down, Left, Right, Home, End, PageUp, \
             PageDown, Delete, F1–F4, C-<letter> or a single character"
        )),
    }
}

/// Whether `bytes` would stop or end what runs in the foreground: Ctrl-C,
/// Ctrl-D, Ctrl-Z or Ctrl-\.
pub fn interrupts(bytes: &[u8]) -> bool {
    bytes.iter().any(|b| matches!(b, 0x03 | 0x04 | 0x1a | 0x1c))
}

/// Whether a program's last line reads like it waits on an answer: `[y/N]`,
/// `Password:`, `Continue? `, `> `. Asked only after the output has gone
/// quiet, so a line that merely ends in a colon mid-stream never counts.
pub fn looks_like_question(line: &str) -> bool {
    let line = line.trim_end();
    if line.is_empty() {
        return false;
    }
    let lower = line.to_ascii_lowercase();
    lower.ends_with("[y/n]")
        || lower.ends_with("(y/n)")
        || lower.ends_with("[y/n]:")
        || lower.ends_with("(yes/no)")
        || lower.ends_with("(yes/no)?")
        || line.ends_with('?')
        || line.ends_with(':')
        || line.ends_with('>')
        || line.ends_with(')')
        || line.ends_with(']')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_marks_split_across_reads() {
        let mut scanner = OscScanner::default();
        let stream = b"\x1b]133;A\x07~ $ \x1b]133;B\x07ls\r\n\x1b]633;E;ls -la\x07\x1b]133;C\x07out\r\n\x1b]133;D;2\x1b\\";
        let mut all = Vec::new();
        for (n, chunk) in stream.chunks(3).enumerate() {
            for (at, mark) in scanner.scan(chunk) {
                all.push((n * 3 + at, mark));
            }
        }
        let marks: Vec<ShellMark> = all.iter().map(|(_, m)| m.clone()).collect();
        assert_eq!(
            marks,
            vec![
                ShellMark::PromptStart,
                ShellMark::PromptEnd,
                ShellMark::CommandLine("ls -la".into()),
                ShellMark::CommandStart,
                ShellMark::CommandEnd(Some(2)),
            ]
        );
        // Each index is just past its terminator.
        assert_eq!(all[0].0, 8);
        assert_eq!(all.last().unwrap().0, stream.len());
    }

    #[test]
    fn ignores_other_osc_and_a_runaway_one() {
        let mut scanner = OscScanner::default();
        assert!(scanner.scan(b"\x1b]0;title\x07\x1b]8;;http://x\x07").is_empty());
        let mut long = b"\x1b]133;".to_vec();
        long.extend(std::iter::repeat_n(b'x', OSC_CAP + 10));
        long.extend(b"\x07\x1b]133;C\x07");
        assert_eq!(scanner.scan(&long), vec![(long.len(), ShellMark::CommandStart)]);
    }

    #[test]
    fn plain_settles_progress_bars_and_drops_colour() {
        let raw = b"\x1b[32mok\x1b[0m one\r\n 10%\r 50%\r100% done\x1b[K\r\nab\x08c\n\x1b]8;;http://x\x07link\x1b]8;;\x07\r\n";
        assert_eq!(plain(raw), "ok one\n100% done\nac\nlink\n");
    }

    #[test]
    fn plain_erases_a_line_redrawn_shorter() {
        assert_eq!(plain(b"downloading 100 files\r\x1b[2Kdone\r\n"), "done\n");
        assert_eq!(plain(b"a\tb"), "a       b\n");
    }

    #[test]
    fn tail_says_what_it_cut() {
        assert_eq!(tail("a\nb\nc\n", 5), "a\nb\nc\n");
        assert_eq!(tail("a\nb\nc\n", 2), "(… 1 earlier lines)\nb\nc\n");
    }

    #[test]
    fn masks_token_shapes() {
        let gh = format!("ghp_{}", "a".repeat(36));
        let text = format!("token={gh} key AKIAABCDEFGHIJKLMNOP and sk-ant-{} end", "x".repeat(30));
        let masked = mask_shapes(&text);
        assert_eq!(masked, "token=[secret GitHub token] key [secret AWS key] and [secret API key] end");
        let pem = "a\n-----BEGIN OPENSSH PRIVATE KEY-----\nabc\ndef\n-----END OPENSSH PRIVATE KEY-----\nb";
        assert_eq!(mask_shapes(pem), "a\n[secret private key]\nb");
        // A word that merely starts like a token stays.
        assert_eq!(mask_shapes("ghp_short sk-1 npm_x"), "ghp_short sk-1 npm_x");
    }

    #[test]
    fn names_keys() {
        assert_eq!(key_bytes("Enter").unwrap(), b"\r");
        assert_eq!(key_bytes("C-c").unwrap(), vec![3]);
        assert_eq!(key_bytes("ctrl+D").unwrap(), vec![4]);
        assert_eq!(key_bytes("^z").unwrap(), vec![0x1a]);
        assert_eq!(key_bytes("Up").unwrap(), b"\x1b[A");
        assert_eq!(key_bytes("y").unwrap(), b"y");
        assert!(key_bytes("Hyper").is_err());
        assert!(interrupts(&key_bytes("C-c").unwrap()));
        assert!(!interrupts(b"y\r"));
    }

    #[test]
    fn reads_questions() {
        assert!(looks_like_question("Overwrite? [y/N]"));
        assert!(looks_like_question("Password:"));
        assert!(looks_like_question("Need to install the following packages: ok to proceed? (y) "));
        assert!(!looks_like_question("compiled 12 files"));
        assert!(!looks_like_question(""));
    }
}
