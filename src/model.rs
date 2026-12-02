//! View state for one host and the selected session's default chat.
use crate::{auth::Auth, session::Conversation};
use ahp::SubscriptionEvent;
use ahp_types::StringOrMarkdown;
use ahp_types::{actions::StateAction, state::*};

#[derive(Clone, Debug, PartialEq)]
pub struct Row {
    pub uri: String,
    pub title: String,
    pub status: SessionStatus,
}

impl Row {
    fn from_summary(s: SessionSummary) -> Self {
        Self {
            uri: s.resource,
            title: s.title,
            status: SessionStatus::from_bits(s.status),
        }
    }
    pub fn mark(&self) -> &'static str {
        if self.status.contains(SessionStatus::InputNeeded) {
            "!"
        } else if self.status.contains(SessionStatus::InProgress) {
            "●"
        } else if self.status.contains(SessionStatus::Error) {
            "×"
        } else {
            " "
        }
    }
}

#[derive(Default)]
pub struct Model {
    pub rows: Vec<Row>,
    pub open: Option<Conversation>,
}

impl Model {
    pub fn insert(&mut self, s: SessionSummary) {
        let row = Row::from_summary(s);
        if let Some(old) = self.rows.iter_mut().find(|r| r.uri == row.uri) {
            *old = row;
        } else {
            self.rows.insert(0, row);
        }
    }

    pub fn event(&mut self, event: &SubscriptionEvent) {
        match event {
            SubscriptionEvent::SessionAdded(n) => self.insert(n.summary.clone()),
            SubscriptionEvent::SessionRemoved(n) => self.rows.retain(|r| r.uri != n.session),
            SubscriptionEvent::SessionSummaryChanged(n) => {
                if let Some(row) = self.rows.iter_mut().find(|r| r.uri == n.session) {
                    if let Some(title) = &n.changes.title {
                        row.title.clone_from(title);
                    }
                    if let Some(status) = n.changes.status {
                        row.status = SessionStatus::from_bits(status);
                    }
                }
            }
            SubscriptionEvent::Action(a) => {
                if let Some(open) = &mut self.open {
                    open.apply(a);
                }
            }
            _ => {}
        }
    }

    pub fn visible(&self) -> impl Iterator<Item = &Row> {
        self.rows
            .iter()
            .filter(|r| !r.status.contains(SessionStatus::IsArchived))
    }

    pub fn install(&mut self, open: Conversation) {
        // A provisional Copilot draft may enter the host catalog only on first send.
        if !self.rows.iter().any(|r| r.uri == open.uri) {
            self.rows.insert(
                0,
                Row {
                    uri: open.uri.clone(),
                    title: open.session.title.clone(),
                    status: SessionStatus::from_bits(open.session.status),
                },
            );
        }
        self.open = Some(open);
    }
}

#[derive(Clone, PartialEq)]
pub struct Approval {
    pub turn: String,
    pub tool: String,
    pub result: bool,
}

pub fn approval(chat: &ChatState) -> Option<Approval> {
    let turn = chat.active_turn.as_ref()?;
    for part in &turn.response_parts {
        if let ResponsePart::ToolCall(t) = part {
            let (tool, result) = match &t.tool_call {
                ToolCallState::PendingConfirmation(t) => (&t.tool_call_id, false),
                ToolCallState::PendingResultConfirmation(t) => (&t.tool_call_id, true),
                _ => continue,
            };
            return Some(Approval {
                turn: turn.id.clone(),
                tool: tool.clone(),
                result,
            });
        }
    }
    None
}

pub enum Speaker {
    User,
    Agent,
    Tool,
    Question,
    Error,
}

pub struct MessageLine(pub Speaker, pub String);

fn message(value: &StringOrMarkdown) -> &str {
    match value {
        StringOrMarkdown::Plain(s) => s,
        StringOrMarkdown::Markdown { markdown } => markdown,
    }
}

pub fn transcript(chat: &ChatState, auth: &Auth) -> Vec<MessageLine> {
    let mut lines = Vec::new();
    let turns = chat
        .turns
        .iter()
        .map(|t| (&t.message, &t.response_parts))
        .chain(
            chat.active_turn
                .iter()
                .map(|t| (&t.message, &t.response_parts)),
        );
    for (prompt, parts) in turns {
        lines.push(MessageLine(Speaker::User, auth.safe(&prompt.text)));
        for part in parts {
            let (style, text) = match part {
                ResponsePart::Markdown(p) => (Speaker::Agent, p.content.as_str()),
                ResponsePart::Error(p) => (Speaker::Error, p.error.message.as_str()),
                ResponsePart::SystemNotification(p) => (Speaker::Tool, message(&p.content)),
                ResponsePart::ToolCall(p) => {
                    let (name, desc, status) = match &p.tool_call {
                        ToolCallState::Streaming(t) => (
                            &t.tool_name,
                            t.invocation_message.as_ref().map(message).unwrap_or(""),
                            "preparing",
                        ),
                        ToolCallState::PendingConfirmation(t) => {
                            (&t.tool_name, message(&t.invocation_message), "waiting")
                        }
                        ToolCallState::PendingResultConfirmation(t) => (
                            &t.tool_name,
                            message(&t.invocation_message),
                            "waiting on result",
                        ),
                        ToolCallState::Running(t) => {
                            (&t.tool_name, message(&t.invocation_message), "running")
                        }
                        ToolCallState::Completed(t) => (
                            &t.tool_name,
                            message(&t.past_tense_message),
                            if t.success { "done" } else { "failed" },
                        ),
                        ToolCallState::Cancelled(t) => (
                            &t.tool_name,
                            message(&t.invocation_message),
                            "denied / cancelled",
                        ),
                        ToolCallState::AuthRequired(t) => (
                            &t.tool_name,
                            message(&t.invocation_message),
                            "sign-in required",
                        ),
                        _ => continue,
                    };
                    lines.push(MessageLine(
                        Speaker::Tool,
                        auth.safe(&format!(
                            "{name} · {} · {status}",
                            desc.lines().next().unwrap_or("")
                        )),
                    ));
                    if let ToolCallState::PendingConfirmation(t) = &p.tool_call
                        && let Some(ToolInput::Inline(input)) = &t.tool_input
                    {
                        let parsed = serde_json::from_str::<serde_json::Value>(input).ok();
                        let detail = parsed
                            .as_ref()
                            .and_then(|v| v.get("command"))
                            .and_then(|v| v.as_str())
                            .unwrap_or(input);
                        lines.push(MessageLine(Speaker::Tool, auth.safe(detail)));
                    }
                    let question = match &p.tool_call {
                        ToolCallState::PendingConfirmation(t) => Some(
                            t.confirmation_title
                                .as_ref()
                                .map(message)
                                .unwrap_or("Allow this tool call?"),
                        ),
                        ToolCallState::PendingResultConfirmation(_) => {
                            Some("Allow this tool result?")
                        }
                        _ => None,
                    };
                    if let Some(q) = question {
                        lines.push(MessageLine(
                            Speaker::Question,
                            auth.safe(&format!("{q}  [y] approve  [d] deny")),
                        ));
                    }
                    continue;
                }
                _ => continue,
            };
            if !text.is_empty() {
                lines.push(MessageLine(style, auth.safe(text)));
            }
        }
    }
    lines
}

pub fn turn_error(action: &StateAction) -> Option<&str> {
    match action {
        StateAction::SessionCreationFailed(a) => Some(&a.error.message),
        StateAction::ChatError(a) => Some(&a.part.error.message),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connect::Target;
    use ahp_types::{
        actions::ActionEnvelope,
        notifications::{SessionAddedParams, SessionRemovedParams, SessionSummaryChangedParams},
    };
    use serde::Deserialize;
    use serde_json::json;

    #[test]
    fn recorded_chat_stream_becomes_one_completed_reply() {
        #[derive(Deserialize)]
        struct Recording {
            chat: ChatState,
            actions: Vec<ActionEnvelope>,
        }
        let mut recording: Recording =
            serde_json::from_str(include_str!("../tests/fixtures/chat-stream.json")).unwrap();
        let auth = Auth::new(&Target::address("ws://localhost/").unwrap());
        for envelope in recording.actions {
            ahp::reducers::apply_action_to_chat(&mut recording.chat, &envelope.action);
            if matches!(envelope.action, StateAction::ChatDelta(_)) {
                assert!(recording.chat.active_turn.is_some());
                assert_eq!(
                    transcript(&recording.chat, &auth).last().unwrap().1,
                    "paper lantern"
                );
            }
        }
        assert!(recording.chat.active_turn.is_none());
        assert_eq!(recording.chat.turns.len(), 1);
        let lines = transcript(&recording.chat, &auth);
        assert!(matches!(lines[0].0, Speaker::User));
        assert!(matches!(lines[1].0, Speaker::Agent));
        assert_eq!(lines[1].1, "paper lantern");
    }

    #[test]
    fn catalog_events_update_status_bits_titles_and_visibility() {
        let mut model = Model::default();
        let channel = ahp_types::ROOT_RESOURCE_URI;
        let uri = "ahp-session:/fixture";
        let added:SessionAddedParams=serde_json::from_value(json!({"channel":channel,"summary":{
            "resource":uri,"provider":"copilotcli","title":"draft","status":8,"createdAt":"2026-12-01T00:00:00Z","modifiedAt":"2026-12-01T00:00:00Z"
        }})).unwrap();
        model.event(&SubscriptionEvent::SessionAdded(added.clone()));
        model.event(&SubscriptionEvent::SessionAdded(added));
        assert_eq!(model.rows.len(), 1);
        assert_eq!(model.rows[0].mark(), "●");
        for (bits, mark, visible) in [
            (24 | 32, "!", true),
            (2 | 32, "×", true),
            (1 | 32 | 64, " ", false),
        ] {
            let changed: SessionSummaryChangedParams =
                serde_json::from_value(json!({"channel":channel,"session":uri,
                "changes":{"status":bits,"title":"updated"}}))
                .unwrap();
            model.event(&SubscriptionEvent::SessionSummaryChanged(changed));
            assert_eq!(model.rows[0].title, "updated");
            assert_eq!(model.rows[0].mark(), mark);
            assert!(model.rows[0].status.contains(SessionStatus::IsRead));
            assert_eq!(model.visible().count(), usize::from(visible));
        }
        model.event(&SubscriptionEvent::SessionRemoved(SessionRemovedParams {
            channel: channel.into(),
            session: uri.into(),
        }));
        assert!(model.rows.is_empty());
    }
}
