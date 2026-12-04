//! What the app draws, as plain data: the host, its agents, the sessions, and one conversation in full.
//! `web/src/types.ts` describes the same shapes to the page; change both together.
use crate::{auth::Auth, connect::Target};
use ahp_types::{StringOrMarkdown, state::*};
use serde::Serialize;

#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct HostInfo {
    pub name: String,
    pub via: String,
    pub kind: String,
    pub protocol: String,
    pub connected: bool,
}

#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Agent {
    pub id: String,
    pub name: String,
    pub models: Vec<ModelInfo>,
    /// False when the agent still wants a sign-in before it will answer.
    pub signed_in: bool,
}

#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct ModelInfo {
    pub id: String,
    pub name: String,
}

#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub id: String,
    pub title: String,
    pub agent: String,
    pub cwd: String,
    pub status: &'static str,
    pub unread: bool,
    pub archived: bool,
    /// Milliseconds since 1970, as the host's clock had it.
    pub updated: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub changes: Option<Changes>,
}

#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct Changes {
    pub added: i64,
    pub removed: i64,
    pub files: i64,
}

#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Turn {
    pub id: String,
    pub prompt: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<String>,
    pub parts: Vec<Part>,
    pub state: &'static str,
    /// When a turn that is still running began, in milliseconds since 1970.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seconds: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Part {
    Markdown {
        text: String,
    },
    Thinking {
        text: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        seconds: Option<f64>,
    },
    Tool(Tool),
    Note {
        text: String,
    },
    Error {
        text: String,
    },
}

#[derive(Serialize, Clone, PartialEq, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Tool {
    pub id: String,
    pub tool: &'static str,
    pub title: String,
    pub state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    /// Files the call changes or will change. The lines themselves are not fetched yet.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub edits: Vec<Edit>,
    /// Set while the call waits for a yes or no.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub question: Option<String>,
    /// The answers the host offers in place of a plain yes or no.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<Choice>,
    /// True when the yes or no is about what the tool brought back, not about running it.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub result: bool,
}

#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct Edit {
    pub file: String,
    pub added: i64,
    pub removed: i64,
}

#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct Choice {
    pub id: String,
    pub label: String,
    pub kind: &'static str,
}

pub fn host(target: &Target, protocol: &str) -> HostInfo {
    let (name, via, kind) = target.describe();
    HostInfo {
        name,
        via,
        kind,
        protocol: protocol.into(),
        connected: true,
    }
}

/// `delegated` is true once this client has signed Copilot in itself: the host may list its models a moment
/// later, and until then it is still signed in.
pub fn agents(root: &RootState, auth: &Auth, delegated: bool) -> Vec<Agent> {
    root.agents
        .iter()
        .map(|a| Agent {
            id: a.provider.clone(),
            name: auth.shown(&a.display_name),
            models: a
                .models
                .iter()
                .map(|m| ModelInfo {
                    id: m.id.clone(),
                    name: auth.shown(&m.name),
                })
                .collect(),
            signed_in: !crate::session::needs_sign_in(a)
                || (delegated && matches!(a.provider.as_str(), "copilot" | "copilotcli")),
        })
        .collect()
}

pub fn status(bits: u32) -> &'static str {
    let status = SessionStatus::from_bits(bits);
    // Waiting for the person includes "in progress", so it is asked about first.
    if status.contains(SessionStatus::InputNeeded) {
        "needs-you"
    } else if status.contains(SessionStatus::InProgress) {
        "running"
    } else if status.contains(SessionStatus::Error) {
        "error"
    } else {
        "idle"
    }
}

pub fn row(s: &SessionSummary, auth: &Auth) -> Row {
    let bits = SessionStatus::from_bits(s.status);
    Row {
        id: s.resource.clone(),
        title: auth.shown(&s.title),
        agent: s.provider.clone(),
        cwd: s
            .working_directories
            .as_ref()
            .and_then(|d| d.first())
            .map(|d| auth.shown(&path_of(d)))
            .unwrap_or_default(),
        status: status(s.status),
        unread: !bits.contains(SessionStatus::IsRead),
        archived: bits.contains(SessionStatus::IsArchived),
        updated: millis(&s.modified_at).unwrap_or(0),
        activity: s
            .activity
            .as_ref()
            .map(|a| auth.shown(a))
            .filter(|a| !a.is_empty()),
        changes: s.changes.as_ref().map(|c| Changes {
            added: c.additions.unwrap_or(0),
            removed: c.deletions.unwrap_or(0),
            files: c.files.unwrap_or(0),
        }),
    }
}

/// The folder a `file://` address names, written the way its own machine writes it.
pub fn path_of(uri: &str) -> String {
    let Ok(url) = url::Url::parse(uri) else {
        return uri.into();
    };
    if url.scheme() != "file" {
        return uri.into();
    }
    let path = percent_encoding::percent_decode_str(url.path())
        .decode_utf8_lossy()
        .into_owned();
    let bytes = path.as_bytes();
    // `/c:/Users/ada` is a Windows folder.
    if bytes.len() >= 3 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b':' {
        return path[1..].replace('/', "\\");
    }
    path
}

fn millis(at: &str) -> Option<i64> {
    at.parse::<jiff::Timestamp>()
        .ok()
        .map(|t| t.as_millisecond())
}

fn words(value: &StringOrMarkdown) -> &str {
    match value {
        StringOrMarkdown::Plain(s) => s,
        StringOrMarkdown::Markdown { markdown } => markdown,
    }
}

/// A finished turn.
pub fn turn(t: &ahp_types::state::Turn, auth: &Auth) -> Turn {
    Turn {
        id: t.id.clone(),
        prompt: auth.shown(&t.message.text),
        files: files(&t.message),
        parts: parts(&t.response_parts, auth, false),
        state: match t.state {
            TurnState::Complete => "complete",
            TurnState::Cancelled => "cancelled",
            TurnState::Error => "error",
        },
        started: None,
        seconds: t.duration.map(|ms| ms as f64 / 1000.0),
        model: t
            .usage
            .as_ref()
            .and_then(|u| u.model.clone())
            .or_else(|| t.message.model.as_ref().map(|m| m.id.clone())),
    }
}

/// The turn that is being answered now.
pub fn active(t: &ActiveTurn, auth: &Auth) -> Turn {
    Turn {
        id: t.id.clone(),
        prompt: auth.shown(&t.message.text),
        files: files(&t.message),
        parts: parts(&t.response_parts, auth, true),
        state: "running",
        started: millis(&t.started_at),
        seconds: None,
        model: t.message.model.as_ref().map(|m| m.id.clone()),
    }
}

/// A turn that was sent and that the host has not echoed back yet.
pub fn sent(id: &str, text: &str, model: Option<&str>, started: i64, auth: &Auth) -> Turn {
    Turn {
        id: id.into(),
        prompt: auth.shown(text),
        files: vec![],
        parts: vec![],
        state: "running",
        started: Some(started),
        seconds: None,
        model: model.map(Into::into),
    }
}

fn files(message: &Message) -> Vec<String> {
    message
        .attachments
        .iter()
        .flatten()
        .filter_map(|a| match a {
            MessageAttachment::Simple(a) => Some(a.label.clone()),
            _ => None,
        })
        .collect()
}

fn parts(source: &[ResponsePart], auth: &Auth, live: bool) -> Vec<Part> {
    let mut out = Vec::new();
    for part in source {
        match part {
            ResponsePart::Markdown(p) if !p.content.is_empty() => out.push(Part::Markdown {
                text: auth.shown(&p.content),
            }),
            ResponsePart::Reasoning(p) if !p.content.is_empty() => out.push(Part::Thinking {
                text: auth.shown(&p.content),
                seconds: p.duration.map(|ms| ms as f64 / 1000.0),
            }),
            ResponsePart::SystemNotification(p) => out.push(Part::Note {
                text: auth.shown(words(&p.content)),
            }),
            ResponsePart::Error(p) => out.push(Part::Error {
                text: auth.shown(&p.error.message),
            }),
            ResponsePart::ToolCall(p) => {
                if let Some(tool) = tool(&p.tool_call, auth, live) {
                    out.push(Part::Tool(tool));
                }
            }
            _ => {}
        }
    }
    out
}

/// Which of the interface's few kinds of tool this is, going by its name.
fn kind(name: &str) -> &'static str {
    let name = name.to_ascii_lowercase();
    let has = |words: &[&str]| words.iter().any(|w| name.contains(w));
    if has(&["shell", "bash", "terminal", "command", "exec"]) {
        "shell"
    } else if has(&[
        "edit", "write", "create", "patch", "replace", "insert", "delete",
    ]) {
        "edit"
    } else if has(&["search", "grep", "glob", "find", "list"]) {
        "search"
    } else if has(&["fetch", "web", "http", "browser"]) {
        "fetch"
    } else if has(&["read", "view", "open", "cat"]) {
        "read"
    } else {
        "other"
    }
}

/// What a tool was given: the command when it has one, otherwise each thing it was told, a line apiece.
fn input(value: &Option<ToolInput>, auth: &Auth) -> Option<String> {
    let Some(ToolInput::Inline(text)) = value else {
        return None;
    };
    let parsed = serde_json::from_str::<serde_json::Value>(text).ok();
    let shown = match &parsed {
        Some(serde_json::Value::Object(map)) => {
            match ["command", "cmd", "script"]
                .iter()
                .find_map(|k| map.get(*k))
            {
                Some(serde_json::Value::String(command)) => command.clone(),
                _ => map
                    .iter()
                    .map(|(key, value)| match value {
                        serde_json::Value::String(s) => format!("{key}: {s}"),
                        other => format!("{key}: {other}"),
                    })
                    .collect::<Vec<_>>()
                    .join("\n"),
            }
        }
        _ => text.clone(),
    };
    Some(auth.shown(&plain(&shown))).filter(|s| !s.trim().is_empty())
}

/// Text without the colour and cursor codes a terminal would have obeyed.
fn plain(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            if c != '\r' {
                out.push(c);
            }
            continue;
        }
        match chars.peek() {
            Some('[') => {
                chars.next();
                for c in chars.by_ref() {
                    if ('@'..='~').contains(&c) {
                        break;
                    }
                }
            }
            Some(']') => {
                chars.next();
                while let Some(c) = chars.next() {
                    if c == '\u{7}' {
                        break;
                    }
                    if c == '\u{1b}' {
                        chars.next_if_eq(&'\\');
                        break;
                    }
                }
            }
            Some(_) => {
                chars.next();
            }
            None => {}
        }
    }
    out
}

fn output(content: &Option<Vec<ToolResultContent>>, auth: &Auth) -> (Option<String>, Vec<Edit>) {
    // A command's output often comes twice, once as what the terminal showed and once in the result's own
    // words: a piece that another one already holds is not said again.
    let mut pieces: Vec<&str> = Vec::new();
    let mut edits = Vec::new();
    for item in content.iter().flatten() {
        let piece = match item {
            ToolResultContent::Text(t) => t.text.as_str(),
            ToolResultContent::Terminal(t) => t
                .result
                .as_ref()
                .and_then(|r| r.preview.as_deref())
                .unwrap_or(""),
            ToolResultContent::FileEdit(e) => {
                if let Some(edit) = edit(e.before.as_ref(), e.after.as_ref(), e.diff.as_ref(), auth)
                {
                    edits.push(edit);
                }
                ""
            }
            _ => "",
        };
        let piece = piece.trim_end();
        if piece.is_empty() || pieces.iter().any(|had| had.contains(piece)) {
            continue;
        }
        pieces.retain(|had| !piece.contains(had));
        pieces.push(piece);
    }
    let text = auth.shown(plain(&pieces.join("\n")).trim_end());
    ((!text.is_empty()).then_some(text), edits)
}

fn edit(
    before: Option<&FileEditSide>,
    after: Option<&FileEditSide>,
    diff: Option<&FileEditDiffStats>,
    auth: &Auth,
) -> Option<Edit> {
    let side = after.or(before)?;
    Some(Edit {
        file: auth.shown(&path_of(&side.uri)),
        added: diff.and_then(|d| d.added).unwrap_or(0),
        removed: diff.and_then(|d| d.removed).unwrap_or(0),
    })
}

fn planned(edits: &Option<FileEditCollection>, auth: &Auth) -> Vec<Edit> {
    edits
        .iter()
        .flat_map(|c| &c.items)
        .filter_map(|e| edit(e.before.as_ref(), e.after.as_ref(), e.diff.as_ref(), auth))
        .collect()
}

fn choices(options: &Option<Vec<ConfirmationOption>>, auth: &Auth) -> Vec<Choice> {
    options
        .iter()
        .flatten()
        .map(|o| Choice {
            id: o.id.clone(),
            label: auth.shown(&o.label),
            kind: match o.kind {
                ConfirmationOptionKind::Approve => "approve",
                ConfirmationOptionKind::Deny => "deny",
                _ => "other",
            },
        })
        .collect()
}

/// A title that is one line, with the tool's own name when the host gave no words.
fn title(message: &str, display: &str, auth: &Auth) -> String {
    let line = message.lines().find(|l| !l.trim().is_empty()).unwrap_or("");
    auth.shown(if line.trim().is_empty() {
        display
    } else {
        line.trim()
    })
}

/// `live` is false for a turn that is over: nothing in it can still be waiting or running.
fn tool(call: &ToolCallState, auth: &Auth, live: bool) -> Option<Tool> {
    let stale = |state: &'static str| if live { state } else { "denied" };
    Some(match call {
        ToolCallState::Streaming(t) => Tool {
            id: t.tool_call_id.clone(),
            tool: kind(&t.tool_name),
            title: title(
                t.invocation_message.as_ref().map(words).unwrap_or(""),
                &t.display_name,
                auth,
            ),
            state: stale("preparing"),
            ..Tool::default()
        },
        ToolCallState::PendingConfirmation(t) => Tool {
            id: t.tool_call_id.clone(),
            tool: kind(&t.tool_name),
            title: title(words(&t.invocation_message), &t.display_name, auth),
            state: stale("waiting"),
            input: input(&t.tool_input, auth),
            edits: planned(&t.edits, auth),
            question: live.then(|| {
                auth.shown(
                    t.confirmation_title
                        .as_ref()
                        .map(words)
                        .filter(|q| !q.trim().is_empty())
                        .unwrap_or("Allow this?"),
                )
            }),
            options: if live {
                choices(&t.options, auth)
            } else {
                vec![]
            },
            ..Tool::default()
        },
        ToolCallState::Running(t) => {
            let (output, edits) = output(&t.content, auth);
            Tool {
                id: t.tool_call_id.clone(),
                tool: kind(&t.tool_name),
                title: title(words(&t.invocation_message), &t.display_name, auth),
                state: stale("running"),
                input: input(&t.tool_input, auth),
                output,
                edits,
                ..Tool::default()
            }
        }
        ToolCallState::AuthRequired(t) => Tool {
            id: t.tool_call_id.clone(),
            tool: kind(&t.tool_name),
            title: title(words(&t.invocation_message), &t.display_name, auth),
            state: stale("running"),
            input: input(&t.tool_input, auth),
            output: Some("This tool is waiting for a sign-in on the host.".into()),
            ..Tool::default()
        },
        ToolCallState::PendingResultConfirmation(t) => {
            let (output, edits) = output(&t.content, auth);
            Tool {
                id: t.tool_call_id.clone(),
                tool: kind(&t.tool_name),
                title: title(words(&t.past_tense_message), &t.display_name, auth),
                state: stale("waiting"),
                input: input(&t.tool_input, auth),
                output,
                edits,
                question: live.then(|| "Let the agent use this result?".into()),
                result: live,
                ..Tool::default()
            }
        }
        ToolCallState::Completed(t) => {
            let (output, edits) = output(&t.content, auth);
            Tool {
                id: t.tool_call_id.clone(),
                tool: kind(&t.tool_name),
                title: title(words(&t.past_tense_message), &t.display_name, auth),
                state: if t.success { "done" } else { "failed" },
                input: input(&t.tool_input, auth),
                output,
                edits,
                ..Tool::default()
            }
        }
        ToolCallState::Cancelled(t) => Tool {
            id: t.tool_call_id.clone(),
            tool: kind(&t.tool_name),
            title: title(words(&t.invocation_message), &t.display_name, auth),
            state: "denied",
            input: input(&t.tool_input, auth),
            ..Tool::default()
        },
        _ => return None,
    })
}

/// The whole conversation, oldest turn first.
pub fn turns(chat: &ChatState, auth: &Auth) -> Vec<Turn> {
    let mut out: Vec<Turn> = chat.turns.iter().map(|t| turn(t, auth)).collect();
    if let Some(t) = &chat.active_turn {
        out.push(active(t, auth));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use ahp_types::actions::ActionEnvelope;
    use serde::Deserialize;
    use serde_json::json;

    fn auth() -> Auth {
        Auth::new(&Target::address("ws://localhost/?tkn=hunter2hunter2").unwrap())
    }

    #[derive(Deserialize)]
    struct Recording {
        chat: ChatState,
        actions: Vec<ActionEnvelope>,
    }

    // The recordings of tool calls are written by hand from the protocol's types, not captured from a host.
    fn play(source: &str, mut each: impl FnMut(&ChatState, usize)) -> ChatState {
        let mut recording: Recording = serde_json::from_str(source).unwrap();
        for (i, envelope) in recording.actions.iter().enumerate() {
            ahp::reducers::apply_action_to_chat(&mut recording.chat, &envelope.action);
            each(&recording.chat, i);
        }
        recording.chat
    }

    #[test]
    fn the_output_of_a_command_is_said_once() {
        // As the standalone host sent it for `echo finished`: what the terminal showed, then the result.
        let content: Vec<ToolResultContent> = serde_json::from_value(json!([
            {"type":"terminal","resource":"ahp-terminal:/1","title":"sh","result":{"exitCode":0,"preview":"finished\n"}},
            {"type":"text","text":"finished\n<shellId: 0 completed with exit code 0>"},
            {"type":"text","text":"and then"},
        ]))
        .unwrap();
        let (text, edits) = output(&Some(content), &auth());
        assert_eq!(
            text.as_deref(),
            Some("finished\n<shellId: 0 completed with exit code 0>\nand then")
        );
        assert!(edits.is_empty());
    }

    #[test]
    fn copilot_is_signed_in_once_this_client_has_handed_it_a_credential() {
        let resource = json!([{"resource":"https://api.github.com","authorization_servers":[],"required":true}]);
        let root: RootState = serde_json::from_value(json!({"agents":[
            {"provider":"copilotcli","displayName":"Copilot","description":"","models":[],"protectedResources":resource},
            {"provider":"claude","displayName":"Claude","description":"","models":[],"protectedResources":resource},
            {"provider":"codex","displayName":"Codex","description":"","models":[]},
        ]}))
        .unwrap();
        let signed_in = |delegated| -> Vec<bool> {
            agents(&root, &auth(), delegated)
                .iter()
                .map(|a| a.signed_in)
                .collect()
        };
        assert_eq!(signed_in(false), [false, false, true]);
        assert_eq!(signed_in(true), [true, false, true]);
    }

    #[test]
    fn a_streamed_reply_is_one_running_turn_and_then_one_finished_turn() {
        let auth = auth();
        let mut running = 0;
        let chat = play(
            include_str!("../tests/fixtures/chat-stream.json"),
            |chat, _| {
                let turns = turns(chat, &auth);
                assert_eq!(turns.len(), 1);
                if turns[0].state == "running" {
                    running += 1;
                    assert!(turns[0].started.is_some());
                }
            },
        );
        assert_eq!(running, 3);
        let turns = turns(&chat, &auth);
        assert_eq!(turns[0].state, "complete");
        assert_eq!(turns[0].seconds, Some(1.128));
        assert_eq!(
            serde_json::to_value(&turns[0].parts).unwrap(),
            json!([{"kind":"markdown","text":"paper lantern"}])
        );
    }

    #[test]
    fn a_tool_call_goes_from_asking_to_done_and_keeps_secrets_out() {
        let auth = auth();
        let mut states = Vec::new();
        let chat = play(
            include_str!("../tests/fixtures/chat-tool.json"),
            |chat, _| {
                let turns = turns(chat, &auth);
                for part in &turns[0].parts {
                    if let Part::Tool(tool) = part
                        && states.last() != Some(&tool.state)
                    {
                        states.push(tool.state);
                    }
                }
            },
        );
        assert_eq!(states, ["preparing", "waiting", "running", "done"]);
        let turns = turns(&chat, &auth);
        let value = serde_json::to_value(&turns[0]).unwrap();
        assert_eq!(value["parts"][0]["kind"], "thinking");
        assert_eq!(value["parts"][0]["seconds"], 2.0);
        let tool = &value["parts"][1];
        assert_eq!(tool["tool"], "shell");
        assert_eq!(tool["input"], "bun test");
        assert_eq!(tool["title"], "Ran the tests");
        // The colour codes are gone and the connection token is not shown.
        assert_eq!(tool["output"], "2 pass\ntoken [redacted]");
        assert!(tool.get("question").is_none());
        assert_eq!(value["parts"][2]["text"], "Both tests pass.");
    }

    #[test]
    fn a_waiting_call_offers_the_hosts_own_answers() {
        let auth = auth();
        let mut seen = None;
        play(
            include_str!("../tests/fixtures/chat-tool.json"),
            |chat, _| {
                for part in turns(chat, &auth).remove(0).parts {
                    if let Part::Tool(tool) = part
                        && tool.state == "waiting"
                    {
                        seen = Some(tool);
                    }
                }
            },
        );
        let tool = seen.unwrap();
        assert_eq!(tool.question.as_deref(), Some("Run in terminal"));
        assert_eq!(
            serde_json::to_value(&tool.options).unwrap(),
            json!([{"id":"once","label":"Allow","kind":"approve"},
                   {"id":"session","label":"Allow in this session","kind":"approve"},
                   {"id":"no","label":"Deny","kind":"deny"}])
        );
    }

    #[test]
    fn rows_read_the_status_bits_and_the_folder() {
        let auth = auth();
        let summary = |status: u32, dir: &str| -> SessionSummary {
            serde_json::from_value(json!({"resource":"ahp-session:/a","provider":"copilotcli","title":"t",
                "status":status,"createdAt":"2026-12-01T00:00:00Z","modifiedAt":"2026-12-01T00:00:01Z",
                "workingDirectories":[dir],"changes":{"additions":3,"deletions":1,"files":2}}))
            .unwrap()
        };
        let r = row(&summary(24, "file:///c%3A/Users/ada/src/my%20shop"), &auth);
        assert_eq!((r.status, r.unread, r.archived), ("needs-you", true, false));
        assert_eq!(r.cwd, "c:\\Users\\ada\\src\\my shop");
        assert_eq!(r.updated, 1_796_083_201_000);
        assert_eq!(r.changes.unwrap().added, 3);
        let r = row(&summary(1 | 32 | 64, "file:///Users/ada/src/shop"), &auth);
        assert_eq!((r.status, r.unread, r.archived), ("idle", false, true));
        assert_eq!(r.cwd, "/Users/ada/src/shop");
        assert_eq!(row(&summary(8, "file:///x"), &auth).status, "running");
        assert_eq!(row(&summary(2 | 32, "file:///x"), &auth).status, "error");
    }
}
