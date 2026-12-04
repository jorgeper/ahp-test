//! The client with no interface of its own, for an app to draw. It writes what there is to show on standard
//! output and reads what the person asked for on standard input, one JSON object to a line each way.
//! `web/src/types.ts` describes both directions.
//!
//! Out: `host` (the host, its agents, known folders), `sessions` (every row of the list), `chat` (the open
//! session's whole conversation), `turn` (one turn of it, new or changed), `notice` (something to tell the
//! person) and `down` (the connection is gone; the process ends after it).
use crate::{
    dump,
    log::Log,
    session::{Conversation, Host},
    view,
};
use ahp::SubscriptionEvent;
use ahp_types::{
    ROOT_RESOURCE_URI,
    actions::StateAction,
    state::{ResponsePart, SessionStatus, SessionSummary, ToolCallState},
};
use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io::{BufRead, Write},
    time::Duration,
};
use tokio::sync::mpsc;

#[derive(Deserialize, Debug)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Intent {
    /// Open a session, or none.
    Select {
        session: Option<String>,
    },
    /// Make a session and say the first thing in it. The app picks the address so it can show it at once.
    Create {
        session: String,
        agent: Option<String>,
        cwd: Option<String>,
        text: String,
        model: Option<String>,
    },
    Send {
        session: String,
        text: String,
        model: Option<String>,
    },
    /// Stop the turn that is running.
    Cancel {
        session: String,
    },
    /// Answer the tool call that is waiting, with one of the host's own answers when it offered some.
    Confirm {
        session: String,
        tool: String,
        yes: bool,
        option: Option<String>,
    },
    Rename {
        session: String,
        title: String,
    },
    Archive {
        session: String,
        on: bool,
    },
    Read {
        session: String,
        on: bool,
    },
    Remove {
        session: String,
    },
}

/// A turn that was sent and that the host has not echoed yet.
struct Sent {
    chat: String,
    id: String,
    text: String,
    model: Option<String>,
    /// When it was sent, as the page shows it.
    started: i64,
    at: std::time::Instant,
}

/// How long a sent turn is waited for before another may be sent in its place.
const ECHO_WAIT: Duration = Duration::from_secs(30);

/// What was last written, so that only what changed is written again.
#[derive(Default)]
struct Written {
    host: Option<Value>,
    sessions: Option<Value>,
    chat: Option<(Option<String>, Vec<Value>)>,
}

struct Serve<'a, 'b> {
    host: &'a mut Host<'b>,
    log: &'a mut Log,
    sessions: Vec<SessionSummary>,
    open: Option<Conversation>,
    sending: Option<Sent>,
    /// Sessions this run made on the host, so that a first message sent again does not make them twice.
    made: std::collections::HashSet<String>,
    /// The open session was marked unread by the person: it stays so until they leave or read it.
    unread: bool,
    written: Written,
}

/// Writes one message. A line is one message, so nothing else may print to standard output.
pub fn write(message: &Value) -> Result<()> {
    let mut out = std::io::stdout().lock();
    serde_json::to_writer(&mut out, message)?;
    out.write_all(b"\n")?;
    out.flush()?;
    Ok(())
}

impl Serve<'_, '_> {
    fn notice(&self, text: &str, session: Option<&str>) -> Result<()> {
        write(
            &json!({"type":"notice","tone":"error","text":self.host.auth.shown(text),"session":session}),
        )
    }

    fn insert(&mut self, summary: SessionSummary) {
        if let Some(old) = self
            .sessions
            .iter_mut()
            .find(|s| s.resource == summary.resource)
        {
            *old = summary;
        } else {
            self.sessions.insert(0, summary);
        }
    }

    /// The rows of the list. A session that is open but not yet in the host's catalog, as a new Copilot
    /// session is until its first turn, gets a row made from what is known of it.
    fn rows(&self) -> Vec<view::Row> {
        let auth = &self.host.auth;
        let mut rows: Vec<_> = self.sessions.iter().map(|s| view::row(s, auth)).collect();
        if let Some(open) = &self.open {
            let bits = SessionStatus::from_bits(open.session.status);
            match rows.iter_mut().find(|r| r.id == open.uri) {
                // The open session's own channels are ahead of the catalog. What it is doing is the chat's
                // to say: the session's own status does not follow its turns.
                Some(row) => {
                    row.title = auth.shown(&open.session.title);
                    row.status = view::status(open.chat.status);
                    // Looking at a session reads it, unless the person just said it is not read.
                    row.unread = self.unread;
                    row.archived = bits.contains(SessionStatus::IsArchived);
                }
                None => rows.insert(
                    0,
                    view::Row {
                        id: open.uri.clone(),
                        title: auth.shown(&open.session.title),
                        agent: open.session.provider.clone(),
                        cwd: open
                            .session
                            .working_directories
                            .as_ref()
                            .and_then(|d| d.first())
                            .map(|d| auth.shown(&view::path_of(d)))
                            .unwrap_or_default(),
                        status: view::status(open.chat.status),
                        unread: self.unread,
                        archived: bits.contains(SessionStatus::IsArchived),
                        updated: jiff::Timestamp::now().as_millisecond(),
                        activity: None,
                        changes: None,
                    },
                ),
            }
        }
        rows
    }

    /// Writes whatever is different from what was written before.
    fn emit(&mut self) -> Result<()> {
        let auth = &self.host.auth;
        let rows = self.rows();
        let mut folders: Vec<String> = self
            .host
            .directory()
            .map(|d| auth.shown(&view::path_of(d)))
            .into_iter()
            .collect();
        for row in &rows {
            if !row.cwd.is_empty() && !folders.contains(&row.cwd) {
                folders.push(row.cwd.clone());
            }
        }
        let host = json!({"type":"host",
            "host":view::host(self.host.target, &self.host.protocol),
            "agents":view::agents(&self.host.root, auth, self.host.delegated()),
            "agent":self.host.provider,
            "folders":folders});
        if self.written.host.as_ref() != Some(&host) {
            write(&host)?;
            self.written.host = Some(host);
        }

        let sessions = json!({"type":"sessions","sessions":rows});
        if self.written.sessions.as_ref() != Some(&sessions) {
            write(&sessions)?;
            self.written.sessions = Some(sessions);
        }

        let id = self.open.as_ref().map(|o| o.uri.clone());
        let mut turns = match &self.open {
            Some(open) => view::turns(&open.chat, auth),
            None => vec![],
        };
        if let (Some(open), Some(sent)) = (&self.open, &self.sending)
            && sent.chat == open.chat.resource
            && !turns.iter().any(|t| t.id == sent.id)
        {
            turns.push(view::sent(
                &sent.id,
                &sent.text,
                sent.model.as_deref(),
                sent.started,
                auth,
            ));
        }
        let turns: Vec<Value> = turns
            .iter()
            .map(serde_json::to_value)
            .collect::<Result<_, _>>()?;
        let before = self.written.chat.as_ref();
        let same_chat = before.is_some_and(|(was, _)| was == &id);
        let old: &[Value] = before.map(|(_, t)| t.as_slice()).unwrap_or_default();
        if let Some(kept) = changed_tail(old, &turns).filter(|_| same_chat) {
            for turn in &turns[kept..] {
                write(&json!({"type":"turn","session":id,"turn":turn}))?;
            }
        } else {
            write(&json!({"type":"chat","session":id,"turns":turns}))?;
        }
        self.written.chat = Some((id, turns));
        Ok(())
    }

    async fn leave(&mut self) -> Result<()> {
        self.sending = None;
        if let Some(open) = self.open.take() {
            for uri in [open.chat.resource.clone(), open.uri.clone()] {
                self.host
                    .client
                    .unsubscribe(uri)
                    .await
                    .map_err(|e| self.host.auth.error("unsubscribe", e))?;
            }
        }
        Ok(())
    }

    async fn select(&mut self, uri: &str) -> Result<()> {
        if self.open.as_ref().is_some_and(|o| o.uri == uri) {
            return Ok(());
        }
        let next = self.host.select(uri).await?;
        self.leave().await?;
        self.unread = false;
        let unread = !SessionStatus::from_bits(next.session.status).contains(SessionStatus::IsRead);
        self.open = Some(next);
        if unread {
            self.host
                .dispatch(uri, json!({"type":"session/isReadChanged","isRead":true}))
                .await?;
        }
        Ok(())
    }

    fn opened(&self, session: &str) -> Result<&Conversation> {
        self.open
            .as_ref()
            .filter(|o| o.uri == session)
            .context("that session is not the one open")
    }

    async fn send(&mut self, session: &str, text: String, model: Option<String>) -> Result<()> {
        ensure!(!text.trim().is_empty(), "there is nothing to send");
        // A turn the host never took must not block the session for good.
        if self
            .sending
            .as_ref()
            .is_some_and(|s| s.at.elapsed() > ECHO_WAIT)
        {
            self.sending = None;
        }
        ensure!(self.sending.is_none(), "a turn is already running");
        let open = self
            .open
            .as_ref()
            .filter(|o| o.uri == session)
            .context("that session is not the one open")?;
        let id = self
            .host
            .send(&open.session.provider, &open.chat, &text, model.as_deref())
            .await?;
        self.log
            .event("turn-sent", Some(&self.host.auth.safe(&text)))?;
        self.sending = Some(Sent {
            chat: open.chat.resource.clone(),
            id,
            text,
            model,
            started: jiff::Timestamp::now().as_millisecond(),
            at: std::time::Instant::now(),
        });
        Ok(())
    }

    async fn intent(&mut self, intent: Intent) -> Result<()> {
        match intent {
            Intent::Select { session: None } => self.leave().await?,
            Intent::Select {
                session: Some(session),
            } => self.select(&session).await?,
            Intent::Create {
                session,
                agent,
                cwd,
                text,
                model,
            } => {
                ensure!(!text.trim().is_empty(), "there is nothing to send");
                // Sent again after a failure further on, the session is already there.
                let uri = if self.made.contains(&session) {
                    session
                } else {
                    let uri = self
                        .host
                        .create_with(Some(session), agent.as_deref(), cwd.as_deref())
                        .await?;
                    self.made.insert(uri.clone());
                    self.log.event("session-created", None)?;
                    uri
                };
                self.select(&uri).await?;
                self.send(&uri, text, model).await?;
            }
            Intent::Send {
                session,
                text,
                model,
            } => self.send(&session, text, model).await?,
            Intent::Cancel { session } => {
                let open = self.opened(&session)?;
                let turn = open
                    .chat
                    .active_turn
                    .as_ref()
                    .context("no turn is running")?;
                self.host
                    .dispatch(
                        &open.chat.resource,
                        json!({"type":"chat/turnCancelled","turnId":turn.id,"duration":0}),
                    )
                    .await?;
            }
            Intent::Confirm {
                session,
                tool,
                yes,
                option,
            } => {
                let open = self.opened(&session)?;
                let turn = open
                    .chat
                    .active_turn
                    .as_ref()
                    .context("this is no longer waiting for an answer")?;
                let call = turn
                    .response_parts
                    .iter()
                    .find_map(|part| match part {
                        ResponsePart::ToolCall(t) => match &t.tool_call {
                            ToolCallState::PendingConfirmation(c) if c.tool_call_id == tool => {
                                Some(&t.tool_call)
                            }
                            ToolCallState::PendingResultConfirmation(c)
                                if c.tool_call_id == tool =>
                            {
                                Some(&t.tool_call)
                            }
                            _ => None,
                        },
                        _ => None,
                    })
                    .context("this is no longer waiting for an answer")?;
                let action = match call {
                    ToolCallState::PendingConfirmation(c) => {
                        let mut action = json!({"type":"chat/toolCallConfirmed","turnId":turn.id,
                            "toolCallId":tool,"approved":yes});
                        if yes {
                            action["confirmed"] = json!("user-action");
                        } else {
                            action["reason"] = json!("denied");
                            action["reasonMessage"] = json!("Denied by user");
                        }
                        // A host that offers its own answers is told which one was picked: the one asked
                        // for, or else its first yes or its first no.
                        let offered = c.options.as_deref().unwrap_or_default();
                        use ahp_types::state::ConfirmationOptionKind as Kind;
                        let want = if yes { Kind::Approve } else { Kind::Deny };
                        let picked = match &option {
                            // An answer of a kind this client does not know is a no, as the page draws it.
                            Some(id) => Some(
                                offered
                                    .iter()
                                    .find(|o| &o.id == id && (o.kind == Kind::Approve) == yes)
                                    .context("the host no longer offers that answer")?,
                            ),
                            None => offered.iter().find(|o| o.kind == want),
                        };
                        if let Some(picked) = picked {
                            action["selectedOptionId"] = json!(picked.id);
                        }
                        action
                    }
                    _ => json!({"type":"chat/toolCallResultConfirmed","turnId":turn.id,
                        "toolCallId":tool,"approved":yes}),
                };
                self.host.dispatch(&open.chat.resource, action).await?;
                self.log
                    .event(if yes { "tool-approved" } else { "tool-denied" }, None)?;
            }
            Intent::Rename { session, title } => {
                let title = title.trim();
                ensure!(!title.is_empty(), "a session needs a name");
                self.host
                    .dispatch(
                        &session,
                        json!({"type":"session/titleChanged","title":title}),
                    )
                    .await?;
            }
            Intent::Archive { session, on } => {
                self.host
                    .dispatch(
                        &session,
                        json!({"type":"session/isArchivedChanged","isArchived":on}),
                    )
                    .await?;
            }
            Intent::Read { session, on } => {
                if self.open.as_ref().is_some_and(|o| o.uri == session) {
                    self.unread = !on;
                }
                self.host
                    .dispatch(
                        &session,
                        json!({"type":"session/isReadChanged","isRead":on}),
                    )
                    .await?;
            }
            Intent::Remove { session } => {
                // The host first: a session it would not let go of stays open here.
                self.host
                    .client
                    .request::<_, Value>("disposeSession", json!({"channel":session}))
                    .await
                    .map_err(|e| self.host.auth.error("disposeSession", e))?;
                if self.open.as_ref().is_some_and(|o| o.uri == session) {
                    self.leave().await?;
                }
                self.made.remove(&session);
                // The host says so too, but a session that never reached its catalog has no such news.
                self.sessions.retain(|s| s.resource != session);
            }
        }
        Ok(())
    }

    async fn event(&mut self, ev: ahp::ClientEvent) -> Result<()> {
        match &ev.event {
            SubscriptionEvent::Action(a) => {
                if let Some(reason) = &a.rejection_reason {
                    self.notice(&format!("The host refused that: {reason}"), None)?;
                }
                if let StateAction::ChatTurnStarted(start) = &a.action
                    && self
                        .sending
                        .as_ref()
                        .is_some_and(|s| s.chat == a.channel && s.id == start.turn_id)
                {
                    self.sending = None;
                }
                if let StateAction::SessionCreationFailed(failed) = &a.action {
                    self.notice(
                        &format!("The session could not be started: {}", failed.error.message),
                        Some(&ev.channel),
                    )?;
                    self.sending = None;
                }
                if a.rejection_reason.is_some() {
                    self.sending = None;
                } else if ev.channel == ROOT_RESOURCE_URI {
                    ahp::apply_action_to_root(&mut self.host.root, &a.action);
                }
                if let Some(open) = &mut self.open {
                    open.apply(a);
                }
                if let StateAction::ChatTurnComplete(_) = &a.action {
                    self.log.event("turn-complete", None)?;
                }
            }
            SubscriptionEvent::SessionAdded(n) => self.insert(n.summary.clone()),
            SubscriptionEvent::SessionRemoved(n) => {
                self.sessions.retain(|s| s.resource != n.session);
                if self.open.as_ref().is_some_and(|o| o.uri == n.session) {
                    self.leave().await?;
                }
            }
            SubscriptionEvent::SessionSummaryChanged(n) => {
                if let Some(s) = self.sessions.iter_mut().find(|s| s.resource == n.session) {
                    let c = &n.changes;
                    if let Some(v) = &c.title {
                        s.title.clone_from(v);
                    }
                    if let Some(v) = c.status {
                        s.status = v;
                    }
                    if let Some(v) = &c.provider {
                        s.provider.clone_from(v);
                    }
                    if let Some(v) = &c.modified_at {
                        s.modified_at.clone_from(v);
                    }
                    if c.activity.is_some() {
                        s.activity.clone_from(&c.activity);
                    }
                    if c.working_directories.is_some() {
                        s.working_directories.clone_from(&c.working_directories);
                    }
                    if c.changes.is_some() {
                        s.changes.clone_from(&c.changes);
                    }
                }
            }
            SubscriptionEvent::AuthRequired(asked) => {
                // The credential it was given no longer serves: hand it a new one where that is allowed.
                if let Err(e) = self.host.sign_in_again(&asked.resource.resource).await {
                    self.notice(&format!("The host is asking for a sign-in, and it could not be done from here: {e}. Sign in to the agent on the host's own machine."), None)?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    async fn run(&mut self, mut lines: mpsc::Receiver<String>) -> Result<()> {
        if self.host.target.in_the_clear() {
            self.notice("This connection is not encrypted: the host's token and everything said can be read on the network between here and there. Use a wss:// address, or forward the port to this computer", None)?;
        }
        // Before anything is drawn, so the app does not show Copilot as signed out for a moment first.
        if let Err(e) = self.host.sign_in_ahead().await {
            self.notice(
                &format!("Copilot could not be signed in from here: {e}"),
                None,
            )?;
        }
        let items = dump::list_sessions(self.host.client).await?;
        for item in items.into_iter().rev() {
            // One session this client cannot read is left out; the rest are still shown.
            match serde_json::from_value(item) {
                Ok(summary) => self.insert(summary),
                Err(_) => self.log.event("session-unreadable", None)?,
            }
        }
        self.emit()?;
        loop {
            let result = tokio::select! {
                event = self.host.events.recv() => {
                    let mut result = self.event(event.context("the host closed the connection")?).await;
                    // What already arrived is taken in one go, so a fast answer is drawn once and not per word.
                    for _ in 0..256 {
                        if result.is_err() { break }
                        match tokio::time::timeout(Duration::ZERO, self.host.events.recv()).await {
                            Ok(Some(event)) => result = self.event(event).await,
                            Ok(None) => bail!("the host closed the connection"),
                            Err(_) => break,
                        }
                    }
                    result
                }
                line = lines.recv() => {
                    // The app closed its end: there is nobody left to draw for.
                    let Some(line) = line else { return Ok(()) };
                    if line.trim().is_empty() { continue }
                    match serde_json::from_str::<Intent>(&line) {
                        Ok(intent) => {
                            let session = match &intent {
                                Intent::Select { session } => session.clone(),
                                Intent::Create { session, .. } | Intent::Send { session, .. }
                                | Intent::Cancel { session } | Intent::Confirm { session, .. }
                                | Intent::Rename { session, .. } | Intent::Archive { session, .. }
                                | Intent::Read { session, .. } | Intent::Remove { session } => Some(session.clone()),
                            };
                            if let Err(e) = self.intent(intent).await {
                                self.notice(&e.to_string(), session.as_deref())?;
                            }
                            Ok(())
                        }
                        Err(_) => bail_soft("the app asked for something this version does not know"),
                    }
                }
            };
            // What went wrong is told to the person and the loop goes on. Only a failed write ends it: that
            // means the app is gone.
            if let Err(e) = result {
                self.notice(&e.to_string(), None)?;
            }
            self.emit()?;
        }
    }
}

/// While an answer streams, only its own turn differs, and only that is sent, not the whole conversation.
/// This is where the turns to send start, when sending those is enough: the last turn changed, or turns
/// were added after it. With a turn gone or another in its place, the page must be told all of it.
fn changed_tail(old: &[Value], new: &[Value]) -> Option<usize> {
    let kept = old.iter().zip(new).take_while(|(a, b)| a == b).count();
    let same_turn = kept == old.len() || new.get(kept).map(|t| &t["id"]) == Some(&old[kept]["id"]);
    (new.len() >= old.len() && kept + 1 >= old.len() && same_turn).then_some(kept)
}

fn bail_soft(text: &str) -> Result<()> {
    Err(anyhow::anyhow!("{text}"))
}

pub async fn run(host: &mut Host<'_>, log: &mut Log) -> Result<()> {
    // Standard input is read on a thread of its own, so a read that never returns cannot hold up the exit.
    let (tx, lines) = mpsc::channel(64);
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if tx.blocking_send(line).is_err() {
                break;
            }
        }
    });
    let mut serve = Serve {
        host,
        log,
        sessions: Vec::new(),
        open: None,
        sending: None,
        made: Default::default(),
        unread: false,
        written: Written::default(),
    };
    serve.run(lines).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_changed_or_added_last_turn_is_sent_alone() {
        let turn = |id: &str, text: &str| json!({"id":id,"text":text});
        let (a, b, b2, c) = (
            turn("a", ""),
            turn("b", "x"),
            turn("b", "xy"),
            turn("c", ""),
        );
        // Nothing before: everything is new.
        assert_eq!(changed_tail(&[], std::slice::from_ref(&a)), Some(0));
        // The last turn grew, and a turn was added after it.
        assert_eq!(
            changed_tail(&[a.clone(), b.clone()], &[a.clone(), b2.clone()]),
            Some(1)
        );
        assert_eq!(
            changed_tail(&[a.clone(), b.clone()], &[a.clone(), b2, c.clone()]),
            Some(1)
        );
        assert_eq!(
            changed_tail(&[a.clone(), b.clone()], &[a.clone(), b.clone(), c.clone()]),
            Some(2)
        );
        // The last turn was cut away and another sent in its place: the page would keep both.
        assert_eq!(changed_tail(&[a.clone(), b.clone()], &[a.clone(), c]), None);
        // A turn is gone, or an earlier one changed.
        assert_eq!(
            changed_tail(&[a.clone(), b.clone()], std::slice::from_ref(&a)),
            None
        );
        assert_eq!(changed_tail(&[a, b.clone()], &[b.clone(), b]), None);
    }
}
