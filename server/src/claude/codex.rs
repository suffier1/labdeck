//! Bind a Codex conversation to the foreground CLI, never to a folder's newest file.
//! The CLI may keep its open rollout in a separate app-server process. Neither a
//! node wrapper nor two terminals in the same directory should change that binding.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};

use super::locate::{self, Located, PaneProcess};
use super::menu::{At, Choice, Menu};
use super::status::{Last, LastKind, State};
use super::{reading, Info};
use crate::config::Config;

const MAX_PROCESSES: usize = 64;
const MAX_FDS: usize = 1024;
const MAX_META: u64 = 256 * 1024;

fn foreground(dir: &Path) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    // Check ownership before looking at arguments, also when running as root.
    if fs::metadata(dir).ok()?.uid() != unsafe { libc::geteuid() } { return None; }
    let stat = fs::read_to_string(dir.join("stat")).ok()?;
    let (name, rest) = stat.rsplit_once(')')?;
    if !name.ends_with("(codex") {
        return None;
    }
    let mut fields = rest.split_whitespace();
    let group = fields.nth(2)?;
    let tty = fields.nth(1)?;
    let front = fields.next()?;
    if tty == "0" || front != group {
        return None;
    }
    // Only a local interactive CLI. An exec/review command may also have a tty.
    let mut bytes = [0; 4096];
    let n = fs::File::open(dir.join("cmdline")).ok()?.read(&mut bytes).ok()?;
    let mut arguments = bytes[..n].split(|b| *b == 0).skip(1);
    while let Some(arg) = arguments.next() {
        match arg {
            b"exec" | b"e" | b"review" | b"app-server" | b"mcp" | b"mcp-server" | b"login" | b"logout" | b"update" | b"debug"
            | b"sandbox" | b"cloud" | b"apply" | b"--remote" | b"remote-control" => return None,
            b"-c" | b"--config" | b"-C" | b"--cd" | b"-m" | b"--model" | b"-p" | b"--profile" => {
                arguments.next();
            }
            _ if arg.starts_with(b"--remote=") => return None,
            _ if !arg.starts_with(b"-") => break,
            _ => (),
        }
    }
    fields.nth(13).map(str::to_owned) // /proc stat field 22, starttime
}

fn children(dir: &Path) -> Vec<u32> {
    // A Tokio worker can have spawned the app server.
    let mut out = Vec::new();
    for task in fs::read_dir(dir.join("task")).into_iter().flatten().flatten().take(256) {
        if let Ok(s) = fs::read_to_string(task.path().join("children")) {
            out.extend(
                s.split_whitespace()
                    .filter_map(|s| s.parse::<u32>().ok())
                    .take(MAX_PROCESSES - out.len()),
            );
        }
        if out.len() == MAX_PROCESSES {
            break;
        }
    }
    out
}

/// Search only the tree rooted at this tmux pane. A shell with a background
/// Codex is not a chat. Never walk a user's entire process tree per pane.
fn cli(proc: &Path, pane: &PaneProcess<'_>) -> Option<(u32, String)> {
    if !matches!(pane.command, "codex" | "node" | "nodejs") {
        return None;
    }
    let mut queue = vec![pane.pid];
    let mut match_ = None;
    let mut i = 0;
    while let Some(&pid) = queue.get(i) {
        i += 1;
        let dir = proc.join(pid.to_string());
        if let Some(start) = foreground(&dir) {
            if match_.is_some() {
                return None;
            }
            match_ = Some((pid, start));
        } else if i <= 8 {
            let children = children(&dir);
            if queue.len() + children.len() > MAX_PROCESSES {
                return None;
            }
            queue.extend(children);
        }
    }
    match_
}

fn rollout_id(path: &Path) -> Option<&str> {
    let name = path.file_name()?.to_str()?.strip_prefix("rollout-")?.strip_suffix(".jsonl")?;
    let id = name.get(20..)?;
    (name.as_bytes().get(19) == Some(&b'-') && locate::safe_id(id)).then_some(id)
}

fn primary(path: &Path) -> Option<bool> {
    let mut head = Vec::new();
    BufReader::new(reading::open(path).ok()?.take(MAX_META))
        .read_until(b'\n', &mut head)
        .ok()?;
    let value: serde_json::Value = serde_json::from_slice(&head).ok()?;
    let meta = &value["payload"];
    if value["type"] != "session_meta" || meta["id"].as_str()? != rollout_id(path)?.split('_').next()? {
        return None;
    }
    Some(meta["source"].get("subagent").is_none() && meta["source"] != "subagent")
}

/// Cut off unfinished subagents from earlier runs of a resumed conversation.
fn started(start: &str) -> i64 {
    let mut boot: libc::timespec = unsafe { std::mem::zeroed() };
    if unsafe { libc::clock_gettime(libc::CLOCK_BOOTTIME, &mut boot) } != 0 { return 0; }
    let ticks = unsafe { libc::sysconf(libc::_SC_CLK_TCK) }.max(1);
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    now.as_secs() as i64 - boot.tv_sec + start.parse::<i64>().unwrap_or_default() / ticks - 1
}

fn session(config: &Config, pid: u32, start: &str, cwd: &str) -> Option<Located> {
    let proc = &config.proc_dir;
    let dir = proc.join(pid.to_string());
    let mut owners = vec![pid];
    for child in children(&dir) {
        let path = proc.join(child.to_string());
        if fs::read_to_string(path.join("comm")).is_ok_and(|s| s.trim() == "codex") {
            owners.push(child);
        }
    }
    let sessions = config.account.join(".codex/sessions").canonicalize().ok();
    let mut paths = HashSet::new();
    for owner in owners {
        let files = fs::read_dir(proc.join(format!("{owner}/fd"))).ok()?;
        for (i, fd) in files.enumerate() {
            if i >= MAX_FDS {
                return None;
            }
            let Ok(path) = fs::read_link(fd.ok()?.path()) else { continue };
            if rollout_id(&path).is_none() {
                continue;
            }
            if !path.starts_with(sessions.as_ref()?) || path.canonicalize().ok()? != path || paths.len() >= 32 {
                return None;
            }
            paths.insert(path);
        }
    }
    let key = format!("{pid}-{start}");
    let (transcript, session_id) = if paths.is_empty() {
        (PathBuf::new(), format!("pending-{key}"))
    } else {
        let mut selected = None;
        for path in paths {
            if primary(&path)? {
                if selected.is_some() {
                    return None;
                }
                selected = Some(path);
            }
        }
        let path = selected?;
        let id = rollout_id(&path)?.to_owned();
        (path, id)
    };
    if foreground(&dir).as_deref()? != start {
        return None;
    }
    Some(Located {
        pid: Some(pid),
        process_id: Some(key),
        transcript,
        session_id,
        cwd: cwd.to_owned(),
        name: String::new(),
        started: started(start),
        background: 0,
        status_since: 0,
        status: None,
        waiting_for: None,
    })
}

pub(super) fn find(config: &Config, panes: &[PaneProcess<'_>], inside: &mut HashMap<u32, Located>, outside: Option<&mut Vec<Located>>) {
    let proc = &config.proc_dir;
    for pane in panes {
        if let Some((pid, start)) = cli(proc, pane) {
            inside.remove(&pane.pid);
            if let Some(found) = session(config, pid, &start, pane.path) {
                inside.insert(pane.pid, found);
            }
        }
    }
    // Only the Agents screen asks for sessions outside tmux.
    let Some(outside) = outside else { return };
    for entry in fs::read_dir(proc).into_iter().flatten().flatten() {
        let Some(pid) = entry.file_name().to_str().and_then(|s| s.parse::<u32>().ok()) else {
            continue;
        };
        let dir = entry.path();
        if !fs::read_to_string(dir.join("comm")).is_ok_and(|s| s.trim() == "codex") {
            continue;
        }
        if locate::pane_of(proc, pid, panes).is_some() {
            continue;
        }
        let Ok(cwd) = fs::read_link(dir.join("cwd")) else { continue };
        let Some(start) = foreground(&dir) else { continue };
        if let Some(found) = session(config, pid, &start, &cwd.to_string_lossy()) {
            if !found.transcript.as_os_str().is_empty() {
                outside.push(found);
            }
        }
    }
}

fn numbered(line: &str) -> Option<(bool, u32, &str)> {
    let text = line.trim_start();
    let pointed = text.starts_with('›');
    let (n, name) = text.strip_prefix('›').unwrap_or(text).trim_start().split_once(". ")?;
    if n.len() > 2 || n.starts_with('0') || !n.bytes().all(|c| c.is_ascii_digit()) || name.trim().is_empty() {
        return None;
    }
    Some((pointed, n.parse().ok()?, name.trim()))
}

fn footer(screen: &str) -> String {
    screen
        .lines()
        .rev()
        .filter(|s| !s.trim().is_empty())
        .take_while(|s| !s.trim_start().starts_with('›') && !s.trim_start().starts_with("──"))
        .take(2)
        .map(str::trim)
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase()
}

fn submission(line: &str) -> bool {
    line.contains("enter to submit answer") || line.contains("enter to submit all")
}

fn approval(line: &str) -> bool {
    line.contains("enter to confirm") && line.contains("to cancel")
}

fn cursor(position: &str) -> Option<(usize, usize)> {
    let (x, y) = position.split_once(' ')?;
    Some((x.parse().ok()?, y.parse().ok()?))
}

// Read capture-pane -e. Only a faint placeholder is a hint. SGR 2 inside
// an RGB or indexed colour is a colour component, not the faint attribute.
fn input_style(screen: &str, row: usize) -> Option<(String, bool)> {
    let mut plain = String::with_capacity(screen.len());
    let (mut faint, mut hint) = (false, true);
    for (y, line) in screen.lines().enumerate() {
        for (i, part) in line.split('\x1b').enumerate() {
            let mut text = part;
            if i != 0 {
                let (sgr, rest) = part.strip_prefix('[')?.split_once('m')?;
                let mut codes = sgr.split(';');
                while let Some(code) = codes.next() {
                    match code {
                        "" | "0" | "22" => faint = false,
                        "2" => faint = true,
                        "38" | "48" | "58" => match codes.next()? {
                            "2" => { codes.nth(2)?; }
                            "5" => { codes.next()?; }
                            _ => return None,
                        },
                        _ => (),
                    }
                }
                text = rest;
            }
            if y == row && !faint && text.contains(|c| c != ' ' && c != '›') {
                hint = false;
            }
            plain.push_str(text);
        }
        plain.push('\n');
    }
    Some((plain, hint))
}

// A blank first line can still have a draft on the next line. Only a rule
// or the CLI status line, separated by padding, may follow the input.
fn ends_here(screen: &str, row: usize) -> bool {
    let mut below = screen.lines().skip(row + 1).map(str::trim_end);
    let Some(next) = below.next() else { return true };
    if !next.is_empty() && !(next.starts_with("──") && next.chars().all(|c| c == '─')) {
        return false;
    }
    let mut rest = below.map(str::trim_start).filter(|line| !line.is_empty());
    let Some(status) = rest.next() else { return true };
    // After the first turn the model/title and the shortcuts can occupy separate
    // rows. Only accept the second row below a real (unindented) separator.
    // Typing hides the shortcuts but leaves any warning counter on its own row.
    let shortcuts = |line: &str| {
        if line.starts_with("? for shortcuts") || line.starts_with("← for agents · ? for shortcuts") {
            return true;
        }
        let Some((count, label)) = line.strip_prefix("⚠ ").and_then(|s| s.split_once(' ')) else { return false };
        count.parse::<u32>().is_ok_and(|n| n > 0)
            && matches!(label, "warning · f2 to view" | "warnings · f2 to view")
    };
    let model = status.starts_with("gpt-") && status.contains(" · ");
    match rest.next() {
        None => model || shortcuts(status) || status.ends_with("% context left"),
        Some(line) => !next.is_empty() && model && shortcuts(line) && rest.next().is_none(),
    }
}

/// Home puts the cursor before a draft at exactly the same column as an empty input.
pub fn empty_input(styled: &str, position: &str) -> bool {
    let Some((col, row)) = cursor(position) else { return false };
    let Some((screen, hint)) = input_style(styled, row) else { return false };
    let Some(line) = screen.lines().nth(row) else { return false };
    let prompt = line.trim_start_matches(' ');
    if col != line.len() - prompt.len() + 2 || !composer(&screen) || !ends_here(&screen, row) {
        return false;
    }
    match prompt.trim_end_matches(' ') {
        "›" => true,
        "› Ask Codex to do anything" | "› Ask a follow-up question" => hint,
        _ => false,
    }
}

/// Never submit an intervening edit, an unabsorbed paste or a collapsed preview.
pub fn pasted_input(styled: &str, position: &str, text: &str) -> bool {
    let Some((col, row)) = cursor(position) else { return false };
    let Some((screen, _)) = input_style(styled, row) else { return false };
    let lines: Vec<_> = screen.lines().collect();
    let Some(visible) = lines.get(..=row) else { return false };
    let Some(start) = visible.iter().rposition(|line| line.trim_start_matches(' ').starts_with('›')) else { return false };
    let first = visible[start].trim_start_matches(' ');
    let indent = visible[start].len() - first.len();
    let Some(mut last) = first.strip_prefix("› ") else { return false };
    let padding = " ".repeat(indent + 2);
    let Some(mut remaining) = text.strip_prefix(last) else { return false };
    for &line in &visible[start + 1..] {
        // A soft wrap has no newline in the original text.
        let rest = remaining.strip_prefix('\n').unwrap_or(remaining);
        if line.is_empty() && rest == remaining { return false; }
        let Some(part) = line.strip_prefix(&padding).or_else(|| line.is_empty().then_some("")) else { return false };
        let Some(rest) = rest.strip_prefix(part) else { return false };
        last = part;
        remaining = rest;
    }
    // A terminal column is not a byte offset for non-ASCII text.
    let at_end = if last.is_ascii() { col == padding.len() + last.len() } else { col > padding.len() };
    at_end && remaining.is_empty() && ends_here(&screen, row) && composer(&screen)
}

/// Only paste into a visible composer. A permission, login, picker or unseen
/// screen stays in the terminal. A pasted message itself may be a numbered list.
pub fn composer(screen: &str) -> bool {
    let tail = footer(screen);
    if tail.contains("to cancel") || tail.contains("to submit") || tail.contains("to confirm") || tail.contains("to add notes") {
        return false;
    }
    for line in screen.lines().rev().filter(|s| !s.trim().is_empty()).take(12) {
        let line = line.trim_start();
        if line.starts_with('›') {
            return numbered(line).is_none() || !screen.lines().rev().take(12).any(|s| numbered(s).is_some_and(|(p, _, _)| !p));
        }
    }
    false
}

/// Codex shows the question or command above a numbered list, and the usable
/// keys underneath. Keep every context line when comparing a stale answer.
/// Custom bindings, text fields and clipped lists stay in the terminal.
pub fn menu(screen: &str) -> Option<Menu> {
    let lines: Vec<_> = screen.lines().map(str::trim).filter(|s| !s.is_empty()).collect();
    let end = lines.iter().rposition(|line| {
        let l = line.to_ascii_lowercase();
        approval(&l) || submission(&l)
    })?;
    if end + 1 != lines.len() || lines[end].contains('⌃') || lines[end].to_ascii_lowercase().contains("clear notes") {
        return None;
    }
    let first = lines[..end].iter().rposition(|line| matches!(numbered(line), Some((_, 1, _))))?;
    let mut choices: Vec<Choice> = Vec::new();
    let mut at = None;
    for &line in &lines[first..end] {
        if let Some((pointed, number, text)) = numbered(line) {
            if number as usize != choices.len() + 1 {
                return None;
            }
            if pointed && at.replace(At::Choice(number)).is_some() {
                return None;
            }
            choices.push(Choice {
                number,
                label: text.into(),
                hint: String::new(),
                checked: None,
                typed: false,
                chosen: false,
            });
        } else {
            // Do not fold a second pointer or an incomplete option into another label.
            if line.starts_with('›') || line.trim_start_matches(|c: char| c.is_ascii_digit()) == "." {
                return None;
            }
            let choice = choices.last_mut()?;
            choice.label.push(' ');
            choice.label.push_str(line);
        }
    }
    let start = lines[..first].iter().rposition(|line| {
        line.starts_with("Would you like to ")
            || line.starts_with("Do you want to ")
            || line.starts_with("Question ")
            || line.starts_with("Implement this plan")
    })?;
    let head = lines[start];
    if choices.len() < 2
        || lines[start + 1..first].iter().any(|line| line.starts_with('›') || numbered(line).is_some())
        || lines[start..end].iter().any(|line| line.contains('…') || line.to_ascii_lowercase().contains("truncated"))
    {
        return None;
    }
    let question = head.starts_with("Question ");
    if question != submission(&lines[end].to_ascii_lowercase()) {
        return None;
    }
    let title = if question {
        lines.get(start + 1).copied().filter(|_| first > start + 1)?
    } else {
        head
    };
    let mut context = vec![head.to_string()];
    context.extend(lines[start + 1 + usize::from(question)..first].iter().map(|s| s.to_string()));
    if head.contains("following command") && !context.iter().any(|line| line.starts_with("$ ")) {
        return None;
    }
    Some(Menu {
        title: title.into(),
        context,
        choices,
        next: false,
        last: true,
        ask: None,
        switch: false,
        at: at?,
        field: false,
    })
}

pub(super) fn judge(located: Located, last: Last, modified: i64, screen: &str) -> Info {
    let tail = footer(screen);
    let prompt = menu(screen);
    let state = if approval(&tail) {
        State::Permission
    } else if submission(&tail)
        || tail.contains("to submit")
        || tail.contains("to cancel")
        || last.kind == LastKind::QuestionOpen && !composer(screen)
    {
        State::Question
    } else if matches!(last.kind, LastKind::Nothing | LastKind::Assistant) {
        State::Done
    } else {
        State::Working
    };
    let summary = prompt.map_or(last.summary, |m| m.title);
    let plan = summary.starts_with("Implement this plan");
    Info {
        located,
        state,
        summary,
        plan,
        since: modified,
    }
}

pub fn commands() -> Vec<super::commands::Command> {
    [
        ("compact", "대화 요약"),
        ("diff", "변경 내용 보기"),
        ("fork", "이 대화에서 분기"),
        ("mcp", "연결한 도구 보기"),
        ("model", "모델과 추론 수준"),
        ("new", "새 대화"),
        ("permissions", "권한 설정"),
        ("plan", "계획 모드"),
        ("resume", "이전 대화 이어가기"),
        ("review", "변경 내용 리뷰"),
        ("skills", "스킬 보기"),
        ("status", "현재 설정과 사용량"),
    ]
    .into_iter()
    .map(|(name, description)| super::commands::Command {
        name: name.into(),
        description: description.into(),
        source: "builtin",
    })
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_composer_accepts_a_paste() {
        assert!(composer(
            "• Output\n1. text\n2. text\n──\n› Ask Codex to do anything\n──\n  gpt-5 · ~\n"
        ));
        assert!(!composer("› 1. Yes\n  2. No\nEsc to cancel"));
        assert!(!composer(
            "› Type your answer (optional)\nenter to submit answer | esc to interrupt"
        ));
        assert!(!composer("Choose a model\n› 1. test\n  2. test2"));
        assert!(!composer("$ "));
        assert!(composer("› how to cancel this?\n──\ngpt-5 · ~"));
        assert!(empty_input("──\n› \n──", "2 1"));
        assert!(!empty_input("──\n› unanswered draft\n──", "16 1"));
        assert!(!empty_input("──\n› text\n──", "2 0"));
    }

    #[test]
    fn the_shortcuts_after_a_completed_turn_may_use_a_second_row() {
        let footer = "───\n  gpt-5 default · ~ · Check the first sample\n  ← for agents · ? for shortcuts      ⚠ 2 warnings · f2 to view";
        let before = format!("› \x1b[2mAsk Codex to do anything\x1b[0m\n{footer}");
        assert!(empty_input(&before, "2 0"));
        assert!(pasted_input(&format!("› reply\n{footer}"), "7 0", "reply"));
        let typing = footer.replace("← for agents · ? for shortcuts", "");
        assert!(pasted_input(&format!("› 두 번째 표본도 확인해 줘\n{typing}"), "26 0", "두 번째 표본도 확인해 줘"));
        assert!(!pasted_input(&format!("› reply\n{typing} more"), "7 0", "reply"));
        assert!(!pasted_input(&format!("› reply\n{}", typing.replace("⚠ 2", "⚠ unknown")), "7 0", "reply"));
        assert!(!empty_input(&before.replace("───", ""), "2 0"));
        assert!(!empty_input(&before.replace("← for agents", "new draft"), "2 0"));
        assert!(!empty_input(&format!("{before}\nextra"), "2 0"));
    }

    #[test]
    fn home_is_not_proof_of_an_empty_composer() {
        for hint in ["Ask Codex to do anything", "Ask a follow-up question"] {
            let styled = format!("\x1b[1m›\x1b[0m \x1b[2;48;2;2;10;20m{hint}\x1b[0m\n\n  gpt-5 · ~");
            assert!(empty_input(&styled, "2 0"));
            assert!(!empty_input(&styled, "3 0"));
            for style in ["", "\x1b[38;5;2m", "\x1b[48;2;0;2;2m", "\x1b[2;22m"] {
                assert!(!empty_input(&format!("› {style}{hint}"), "2 0"));
            }
            assert!(!empty_input(&format!("› \x1b[2m{hint} now"), "2 0"));
        }
        for draft in [
            "아직 작성 중", "Ask Codex", "\x1b[2mUnknown hint", "[Pasted Content 1234 chars]",
            "\n  second line", "\n\n  more text", "\n──\n› another prompt", "\n  ──my draft", "\n\n  notes · todo",
            "1. Yes\n  2. No\nPress enter to confirm or esc to cancel",
        ] {
            assert!(!empty_input(&format!("› {draft}"), "2 0"), "{draft}");
        }
    }

    #[test]
    fn enter_requires_the_visible_paste_without_any_other_draft() {
        assert!(pasted_input("› Check the first sample\n\n  gpt-5 · ~", "24 0", "Check the first sample"));
        assert!(pasted_input("\x1b[1m›\x1b[0m Check the first sample\n──\n  ? for shortcuts", "24 0", "Check the first sample"));
        assert!(pasted_input("› 두 번째 표본도 확인해 줘\n──", "26 0", "두 번째 표본도 확인해 줘"));
        assert!(pasted_input("› first\n  second\n──", "8 1", "first\nsecond"));
        assert!(pasted_input("› wrap\n  ped\n──", "5 1", "wrapped"));
        assert!(!pasted_input("› web", "2 0", "web"));
        assert!(!pasted_input("› web\n\n──", "2 1", "web"));
        for changed in [
            "› ", "› web and mine", "› my web", "› web\n  mine", "› web\n\n  another line",
            "› [Pasted Content 1000 chars]", "› web\nPress enter to confirm or esc to cancel",
        ] {
            assert!(!pasted_input(changed, "5 0", "web"), "{changed}");
        }
    }

    #[test]
    fn only_complete_prompts_with_an_explicit_choice_are_actionable() {
        let prompt = "Would you like to run the following command?\n $ echo test\n› 1. Yes, proceed (y)\n  2. No (esc)\nPress enter to confirm or esc to cancel";
        let m = menu(prompt).unwrap();
        assert_eq!(m.context.last().unwrap(), "$ echo test");
        assert_eq!(m.at, At::Choice(1));
        assert!(!composer(prompt));
        assert!(menu(&prompt.replace("echo test", "echo …")).is_none());
        assert!(menu(&prompt.replace("$ echo test", "Reason: test")).is_none());
        assert!(menu(&prompt.replace("Yes, proceed", "Yes, always …")).is_none());
        assert!(menu(&prompt.replace("› 1.", "1. Earlier choice\n› 1.")).is_none());
        assert!(menu(&prompt.replace("2. No (esc)", "2.")).is_none());
        assert!(menu(&prompt.replace("2.", "3.")).is_none());
        assert!(menu(&prompt.replace("›", " ")).is_none());
        assert!(menu(&format!("{prompt}\n› Ask Codex")).is_none());
        let ask = "Question 1/2\nWhich file?\n  1. A\n› 2. B\ntab to add notes | enter to submit answer | esc to interrupt";
        assert_eq!(menu(ask).unwrap().at, At::Choice(2));
    }
}
