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
    /// The automation that started it, when one did.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub automation: Option<String>,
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
    Ask(Ask),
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

/// Something the agent asks the person, with a field for each thing it wants to know.
#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Ask {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    /// An address the agent wants the person to open or look at.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub questions: Vec<Question>,
    /// "waiting" for the person, "answered", "skipped", or "gone" when the turn ended with no answer.
    pub state: &'static str,
}

#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    pub id: String,
    /// "text", "number", "integer", "boolean", "single-select" or "multi-select".
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub message: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub required: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<AskOption>,
    /// What the field starts as: a string, a number or a yes or no, as the kind has it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub initial: Option<serde_json::Value>,
    /// What was answered, in words, once it was.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
}

#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct AskOption {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub recommended: bool,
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
        automation: match &s.origin {
            Some(SessionOrigin::Automation(o)) => Some(o.automation.clone()),
            _ => None,
        },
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
    // The question is drawn as a question: the tool call the agent made to ask it says the same in code.
    let asks = source
        .iter()
        .any(|p| matches!(p, ResponsePart::InputRequest(_)));
    for part in source {
        match part {
            ResponsePart::ToolCall(p) if asks && tool_name(&p.tool_call) == "ask_user" => {}
            ResponsePart::InputRequest(p) => out.push(Part::Ask(ask(p, auth, live))),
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

fn tool_name(call: &ToolCallState) -> &str {
    match call {
        ToolCallState::Streaming(t) => &t.tool_name,
        ToolCallState::PendingConfirmation(t) => &t.tool_name,
        ToolCallState::Running(t) => &t.tool_name,
        ToolCallState::PendingResultConfirmation(t) => &t.tool_name,
        ToolCallState::Completed(t) => &t.tool_name,
        ToolCallState::Cancelled(t) => &t.tool_name,
        _ => "",
    }
}

fn ask(part: &InputRequestResponsePart, auth: &Auth, live: bool) -> Ask {
    let request = &part.request;
    let answers = request.answers.as_ref();
    let questions = request
        .questions
        .iter()
        .flatten()
        .filter_map(|q| {
            let (id, kind, title, message, required) = match q {
                ChatInputQuestion::Text(q) => (&q.id, "text", &q.title, &q.message, q.required),
                ChatInputQuestion::Number(q) => (&q.id, "number", &q.title, &q.message, q.required),
                ChatInputQuestion::Integer(q) => {
                    (&q.id, "integer", &q.title, &q.message, q.required)
                }
                ChatInputQuestion::Boolean(q) => {
                    (&q.id, "boolean", &q.title, &q.message, q.required)
                }
                ChatInputQuestion::SingleSelect(q) => {
                    (&q.id, "single-select", &q.title, &q.message, q.required)
                }
                ChatInputQuestion::MultiSelect(q) => {
                    (&q.id, "multi-select", &q.title, &q.message, q.required)
                }
                ChatInputQuestion::Unknown(_) => return None,
            };
            let options = match q {
                ChatInputQuestion::SingleSelect(q) => q.options.as_slice(),
                ChatInputQuestion::MultiSelect(q) => q.options.as_slice(),
                _ => &[],
            };
            let initial = match q {
                ChatInputQuestion::Text(q) => {
                    q.default_value.as_ref().map(|v| auth.shown(v).into())
                }
                ChatInputQuestion::Number(q) | ChatInputQuestion::Integer(q) => {
                    q.default_value.map(Into::into)
                }
                ChatInputQuestion::Boolean(q) => q.default_value.map(Into::into),
                _ => None,
            };
            let label = |id: &String| {
                options
                    .iter()
                    .find(|o| &o.id == id)
                    .map_or(id, |o| &o.label)
                    .clone()
            };
            let answer = answers.and_then(|a| a.get(id)).and_then(|a| match a {
                ChatInputAnswer::Draft(a) | ChatInputAnswer::Submitted(a) => Some(match &a.value {
                    ChatInputAnswerValue::Text(v) => v.value.clone(),
                    ChatInputAnswerValue::Number(v) => v.value.to_string(),
                    ChatInputAnswerValue::Boolean(v) => if v.value { "Yes" } else { "No" }.into(),
                    ChatInputAnswerValue::Selected(v) => label(&v.value),
                    ChatInputAnswerValue::SelectedMany(v) => {
                        v.value.iter().map(label).collect::<Vec<_>>().join(", ")
                    }
                    ChatInputAnswerValue::Unknown(_) => return None,
                }),
                ChatInputAnswer::Skipped(_) => None,
            });
            Some(Question {
                id: id.clone(),
                kind,
                // A title that only repeats the question adds nothing.
                title: title
                    .as_ref()
                    .filter(|t| *t != message)
                    .map(|t| auth.shown(t)),
                message: auth.shown(message),
                required: required.unwrap_or(false),
                options: options
                    .iter()
                    .map(|o| AskOption {
                        id: o.id.clone(),
                        label: auth.shown(&o.label),
                        description: o.description.as_ref().map(|d| auth.shown(d)),
                        recommended: o.recommended.unwrap_or(false),
                    })
                    .collect(),
                initial,
                answer: answer.filter(|a| !a.is_empty()).map(|a| auth.shown(&a)),
            })
        })
        .collect();
    Ask {
        id: request.id.clone(),
        message: request.message.as_ref().map(|m| auth.shown(m)),
        url: request.url.as_ref().map(|u| auth.shown(u)),
        questions,
        state: match part.response {
            Some(ChatInputResponseKind::Accept) => "answered",
            Some(_) => "skipped",
            None if live => "waiting",
            None => "gone",
        },
    }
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

/// A canvas an agent shows: its name, what it says of itself, who it is from, and where it can be opened.
/// Only an address a browser opens is passed on.
pub fn canvas(uri: &str, state: &serde_json::Value, auth: &Auth) -> serde_json::Value {
    let text = |key: &str| {
        state[key]
            .as_str()
            .filter(|t| !t.trim().is_empty())
            .map(|t| auth.shown(t))
    };
    serde_json::json!({
        "id":uri,
        "title":text("title").or_else(|| text("canvasId")).unwrap_or_else(|| "Canvas".into()),
        "status":text("status"),
        "from":text("extensionName").or_else(|| text("extensionId")),
        "url":state["uri"].as_str().filter(|u| u.starts_with("http://") || u.starts_with("https://")),
    })
}

/// The host's own settings that can be shown as one control each: a switch, a choice, a line of text or a
/// number. Lists and settings made of parts are left to the host's own tools. In the order of their titles.
pub fn settings(
    config: Option<&ahp_types::state::RootConfigState>,
    auth: &Auth,
) -> Vec<serde_json::Value> {
    let Some(config) = config else {
        return vec![];
    };
    let mut out: Vec<(String, serde_json::Value)> = config
        .schema
        .properties
        .iter()
        .filter_map(|(key, p)| {
            let choices: Vec<&str> = p
                .r#enum
                .iter()
                .flatten()
                .filter_map(|c| c.as_str())
                .collect();
            let kind = match p.r#type.as_str() {
                "boolean" => "switch",
                "string" if !choices.is_empty() => "choice",
                "string" => "text",
                "number" | "integer" => "number",
                _ => return None,
            };
            let plain = |v: &serde_json::Value| match v {
                serde_json::Value::String(s) => auth.shown(s).into(),
                other => other.clone(),
            };
            let title = if p.title.is_empty() { key.clone() } else { auth.shown(&p.title) };
            let mut item = serde_json::json!({
                "key":key,
                "title":title,
                "kind":kind,
                "readOnly":p.read_only.unwrap_or(false),
            });
            if let Some(d) = &p.description {
                item["description"] = auth.shown(d).into();
            }
            if kind == "choice" {
                let labels = p.enum_labels.as_deref().unwrap_or_default();
                item["choices"] = choices
                    .iter()
                    .enumerate()
                    .map(|(i, c)| serde_json::json!({"id":c,"label":labels.get(i).map(|l| auth.shown(l)).unwrap_or_else(|| c.to_string())}))
                    .collect();
            }
            if let Some(v) = config.values.get(key).filter(|v| !v.is_null()) {
                item["value"] = plain(v);
            }
            if let Some(d) = p.default.as_ref().and_then(|d| serde_json::to_value(d).ok()).filter(|d| !d.is_null()) {
                item["default"] = plain(&d);
            }
            Some((title.to_lowercase(), item))
        })
        .collect();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out.into_iter().map(|(_, item)| item).collect()
}

/// The folders in a folder, each with its whole path, and the folder above it. Paths are written the way
/// their own machine writes them, so a Windows folder is joined with backslashes.
pub fn folders(path: &str, listed: Option<&serde_json::Value>) -> serde_json::Value {
    let windows = path.contains('\\') || path.as_bytes().get(1) == Some(&b':');
    let sep = if windows { '\\' } else { '/' };
    let trimmed = path.trim_end_matches(['/', '\\']);
    let base = if trimmed.is_empty() { "" } else { trimmed };
    let parent = base.rfind(['/', '\\']).map(|at| {
        let up = &base[..at];
        // The top of a disk keeps its slash: "/" and "c:\".
        if up.is_empty() || up.ends_with(':') {
            format!("{up}{sep}")
        } else {
            up.to_string()
        }
    });
    let mut names: Vec<&str> = listed
        .and_then(|l| l.get("entries"))
        .and_then(|e| e.as_array())
        .into_iter()
        .flatten()
        .filter(|e| e["type"] == "directory")
        .filter_map(|e| e["name"].as_str())
        .collect();
    // Folders whose names begin with a dot are mostly not where work is: they come last.
    names.sort_by_key(|n| (n.starts_with('.'), n.to_lowercase()));
    let folders: Vec<serde_json::Value> = names
        .iter()
        .map(|name| serde_json::json!({"name":name,"path":format!("{base}{sep}{name}")}))
        .collect();
    let mut out =
        serde_json::json!({"path":if base.is_empty() { "/" } else { base },"folders":folders});
    if let Some(parent) = parent.filter(|_| !base.is_empty()) {
        out["parent"] = parent.into();
    }
    out
}

/// One thing the host suggests for a message being written, as the page lists it, and what goes along
/// with the message when it is picked. One that would put nothing in the message is left out: those
/// change a setting of the session, which this app does not do from the composer.
pub fn suggestion(
    item: &serde_json::Value,
    auth: &Auth,
) -> Option<(serde_json::Value, serde_json::Value)> {
    let insert = item.get("insertText")?.as_str().filter(|t| !t.is_empty())?;
    let attachment = item.get("attachment")?.clone();
    let label = attachment
        .get("label")
        .and_then(|l| l.as_str())
        .unwrap_or(insert);
    let meta = attachment.get("_meta");
    let command = meta.and_then(|m| m.get("command")).is_some();
    let mut shown = serde_json::json!({
        "label": auth.shown(label),
        "insert": auth.shown(insert),
        "kind": if command { "command" } else {
            match attachment.get("displayKind").and_then(|k| k.as_str()) {
                Some("directory") => "folder",
                _ => "file",
            }
        },
    });
    if let Some(d) = meta
        .and_then(|m| m.get("description"))
        .and_then(|d| d.as_str())
    {
        shown["description"] = auth.shown(d).into();
    }
    for (key, name) in [("rangeStart", "start"), ("rangeEnd", "end")] {
        if let Some(at) = item.get(key).and_then(|v| v.as_i64()) {
            shown[name] = at.into();
        }
    }
    Some((shown, attachment))
}

/// One of a session's chats, as its tab shows it.
#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct ChatTab {
    pub id: String,
    pub title: String,
    pub status: &'static str,
}

pub fn chat(c: &ChatSummary, auth: &Auth) -> ChatTab {
    ChatTab {
        id: c.resource.clone(),
        title: auth.shown(&c.title),
        status: status(c.status),
    }
}

/// Something said while a turn ran, waiting for its own.
#[derive(Serialize, Clone, PartialEq, Debug)]
pub struct Queued {
    pub id: String,
    pub text: String,
    /// Handed to the agent in the turn it is on, not kept for the next.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub steer: bool,
}

pub fn queued(message: &PendingMessage, auth: &Auth) -> Queued {
    Queued {
        id: message.id.clone(),
        text: auth.shown(&message.message.text),
        steer: message.kind == Some(PendingMessageKind::Steering),
    }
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
    fn a_question_from_the_agent_is_a_part_of_its_own() {
        // As the standalone host sent it: the tool call the agent asked with, then the question itself.
        let source: Vec<ResponsePart> = serde_json::from_value(json!([
            {"kind":"toolCall","toolCall":{"status":"running","toolCallId":"t","toolName":"ask_user","displayName":"Ask User",
                "invocationMessage":"Ask User","toolInput":"{}","confirmed":"not-needed"}},
            {"kind":"inputRequest","request":{"id":"r","message":"What next?","questions":[
                {"kind":"single-select","id":"area","title":"Area of work","message":"Area of work","required":false,
                    "options":[{"id":"review","label":"Review code"},{"id":"other","label":"Something else"}]},
                {"kind":"text","id":"details","title":"Details","message":"Describe the task.","required":true}],
                "answers":{"area":{"state":"submitted","value":{"kind":"selected","value":"review"}}}}},
        ]))
        .unwrap();
        let drawn = serde_json::to_value(parts(&source, &auth(), true)).unwrap();
        assert_eq!(
            drawn,
            json!([{"kind":"ask","id":"r","message":"What next?","state":"waiting","questions":[
                {"id":"area","kind":"single-select","message":"Area of work","answer":"Review code",
                    "options":[{"id":"review","label":"Review code"},{"id":"other","label":"Something else"}]},
                {"id":"details","kind":"text","title":"Details","message":"Describe the task.","required":true}]}])
        );
        // In a turn that ended, nobody is waiting for it any more.
        assert_eq!(
            serde_json::to_value(parts(&source, &auth(), false)).unwrap()[0]["state"],
            "gone"
        );
    }

    #[test]
    fn a_canvas_is_told_by_its_name_and_where_it_opens() {
        let state = json!({"instanceId":"i1","extensionId":"acme.board","extensionName":"Board","canvasId":"kanban",
            "title":"Sprint","status":"3 cards","uri":"http://127.0.0.1:4010/board"});
        assert_eq!(
            canvas("ahp-canvas:/c1", &state, &auth()),
            json!({"id":"ahp-canvas:/c1","title":"Sprint","status":"3 cards","from":"Board","url":"http://127.0.0.1:4010/board"})
        );
        // Without a live source, or with one a browser does not open, there is nowhere to go.
        let bare = canvas(
            "ahp-canvas:/c2",
            &json!({"canvasId":"kanban","extensionId":"acme.board","uri":"file:///etc/passwd"}),
            &auth(),
        );
        assert_eq!(bare["title"], "kanban");
        assert_eq!(bare["url"], serde_json::Value::Null);
        assert_eq!(
            canvas("ahp-canvas:/c3", &serde_json::Value::Null, &auth())["title"],
            "Canvas"
        );
    }

    #[test]
    fn host_settings_are_one_control_each() {
        let config: ahp_types::state::RootConfigState = serde_json::from_value(json!({
            "schema":{"type":"object","properties":{
                "sandbox":{"type":"object","title":"Agent Sandbox"},
                "automationsEnabled":{"type":"boolean","title":"Automations","description":"Whether this host may run automations."},
                "telemetryLevel":{"type":"string","title":"Telemetry Level","enum":["all","off"],"default":"all"},
                "http.proxy":{"type":"string","title":"HTTP Proxy"},
                "locked":{"type":"boolean","title":"Zed","readOnly":true}}},
            "values":{"automationsEnabled":true,"http.proxy":"http://u:hunter2hunter2@proxy"}}))
        .unwrap();
        let told = settings(Some(&config), &auth());
        assert_eq!(
            told.iter()
                .map(|s| s["key"].as_str().unwrap())
                .collect::<Vec<_>>(),
            [
                "automationsEnabled",
                "http.proxy",
                "telemetryLevel",
                "locked"
            ]
        );
        assert_eq!(told[0]["kind"], "switch");
        assert_eq!(told[0]["value"], true);
        // What this client holds as a secret is not shown, here as anywhere.
        assert_eq!(told[1]["value"], "http://u:[redacted]@proxy");
        assert_eq!(
            told[2]["choices"],
            json!([{"id":"all","label":"all"},{"id":"off","label":"off"}])
        );
        assert_eq!(told[2]["default"], "all");
        assert_eq!(told[3]["readOnly"], true);
    }

    #[test]
    fn folders_are_listed_with_their_paths_and_the_way_up() {
        let listed = json!({"entries":[{"name":"web","type":"directory"},{"name":"README.md","type":"file"},
            {"name":".git","type":"directory"},{"name":"Src","type":"directory"}]});
        assert_eq!(
            folders("/Users/ada/work/", Some(&listed)),
            json!({"path":"/Users/ada/work","parent":"/Users/ada","folders":[
                {"name":"Src","path":"/Users/ada/work/Src"},{"name":"web","path":"/Users/ada/work/web"},
                {"name":".git","path":"/Users/ada/work/.git"}]})
        );
        assert_eq!(folders("/Users", None)["parent"], "/");
        assert_eq!(folders("/", None), json!({"path":"/","folders":[]}));
        let windows = folders(
            "c:\\Users\\ada",
            Some(&json!({"entries":[{"name":"src","type":"directory"}]})),
        );
        assert_eq!(windows["folders"][0]["path"], "c:\\Users\\ada\\src");
        assert_eq!(windows["parent"], "c:\\Users");
        assert_eq!(folders("c:\\Users", None)["parent"], "c:\\");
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
