//! The client with no interface of its own, for an app to draw. It writes what there is to show on standard
//! output and reads what the person asked for on standard input, one JSON object to a line each way.
//! `web/src/types.ts` describes both directions.
//!
//! Out: `host` (the host, its agents, known folders), `sessions` (every row of the list), `chat` (the open
//! session's whole conversation), `turn` (one turn of it, new or changed), `notice` (something to tell the
//! person) and `down` (the connection is gone; the process ends after it).
use crate::{
    automations, changes, customs, dump,
    log::Log,
    session::{Conversation, Host},
    view,
};
use ahp::SubscriptionEvent;
use ahp_types::{
    ROOT_RESOURCE_URI,
    actions::StateAction,
    state::{
        AutomationEntry, AutomationState, ResponsePart, SessionStatus, SessionSummary,
        SnapshotState, ToolCallState,
    },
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
    /// `attachments` names what was picked from the suggestions, each by the id it was suggested with.
    Send {
        session: String,
        text: String,
        model: Option<String>,
        #[serde(default)]
        attachments: Vec<String>,
    },
    /// Bring in the turns before the earliest one shown, where the host holds more of a long chat.
    Older {
        session: String,
    },
    /// Cut the open chat back to a turn, which stays; with no turn, to nothing. For saying an earlier
    /// message again in other words.
    Rewind {
        session: String,
        turn: Option<String>,
    },
    /// What is being written in the open chat and not sent yet, kept by the host so that another app
    /// on the same chat can go on with it.
    Draft {
        session: String,
        text: String,
    },
    /// Turn one of the session's customizations on or off, for this session.
    Customize {
        session: String,
        id: String,
        on: bool,
    },
    /// Start or stop one of the session's MCP servers.
    McpServer {
        session: String,
        id: String,
        run: bool,
    },
    /// Change one of the host's own settings.
    Setting {
        key: String,
        value: Value,
    },
    /// Open a shell on the host's machine, in a folder, at a size. The app picks the id.
    TerminalNew {
        id: String,
        cwd: Option<String>,
        cols: i64,
        rows: i64,
    },
    /// What was typed into a terminal.
    TerminalInput {
        id: String,
        data: String,
    },
    TerminalResize {
        id: String,
        cols: i64,
        rows: i64,
    },
    TerminalClose {
        id: String,
    },
    /// Look at the files a session changed: at the changeset named, or at the first the host offers.
    /// The core then keeps telling what is in it, until `changesClose` or another session is opened.
    Changes {
        session: String,
        set: Option<String>,
    },
    ChangesClose {
        session: String,
    },
    /// Ask for the lines of one file's change. `seq` comes back with the answer.
    Diff {
        session: String,
        file: String,
        seq: u64,
    },
    /// Do one of the things the host offers for the changes: for one file, or for all of them.
    ChangeOp {
        session: String,
        operation: String,
        file: Option<String>,
    },
    /// Ask which folders are in a folder on the host's machine, to choose one from. With no path, the
    /// folder the host starts in.
    Folders {
        path: Option<String>,
        seq: u64,
    },
    /// Ask what could be meant by what is being written: files, folders and commands, for the word the
    /// caret is in. `seq` comes back with the answer, so the page can tell which question it answers.
    Complete {
        session: String,
        text: String,
        offset: i64,
        seq: u64,
    },
    /// Say something while a turn runs: kept by the host and sent as the next turn, or with `steer` handed
    /// to the agent in the turn it is on.
    Queue {
        session: String,
        text: String,
        model: Option<String>,
        #[serde(default)]
        steer: bool,
    },
    /// Take back something that waits to be sent.
    Unqueue {
        session: String,
        id: String,
    },
    /// Start another chat in the session: an empty one, or with `fork` a copy of the open one up to and
    /// with that turn.
    ChatNew {
        session: String,
        fork: Option<String>,
    },
    /// Show another of the session's chats.
    ChatSelect {
        session: String,
        chat: String,
    },
    ChatRemove {
        session: String,
        chat: String,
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
    /// Answer what the agent asked, each question by its id, or decline to with no answers at all.
    Answer {
        session: String,
        request: String,
        answers: Option<serde_json::Map<String, Value>>,
    },
    Rename {
        session: String,
        title: String,
    },
    /// Let the host run automations, or stop it from running them.
    AutomationsOn {
        on: bool,
    },
    /// Keep an automation: a new one with no `id`, or the one named as the form now has it.
    AutomationSave {
        id: Option<String>,
        #[serde(flatten)]
        form: automations::Form,
    },
    /// Follow its schedule, or stop following it.
    AutomationEnable {
        id: String,
        on: bool,
    },
    /// Run it now, whatever its schedule says.
    AutomationRun {
        id: String,
    },
    AutomationRemove {
        id: String,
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
    automations: Option<Value>,
    queued: Option<Value>,
    chats: Option<Value>,
    changes: Option<Value>,
    settings: Option<Value>,
    canvases: Option<Value>,
    customs: Option<Value>,
    draft: Option<Value>,
    chat: Option<(Option<String>, Vec<Value>)>,
}

struct Serve<'a, 'b> {
    host: &'a mut Host<'b>,
    log: &'a mut Log,
    sessions: Vec<SessionSummary>,
    /// The host's automations, when it has such a thing at all.
    automations: Option<AutomationState>,
    open: Option<Conversation>,
    sending: Option<Sent>,
    /// Sessions this run made on the host, so that a first message sent again does not make them twice.
    made: std::collections::HashSet<String>,
    /// The open session was marked unread by the person: it stays so until they leave or read it.
    unread: bool,
    /// What the host last suggested for a message, by the id the page knows each by.
    suggested: std::collections::VecDeque<(String, Value)>,
    suggested_count: u64,
    /// The changeset that is looked at: its address, and what is in it.
    changes: Option<(String, ahp_types::state::ChangesetState)>,
    /// The canvases of the open chat that are followed, by address, each as the host last told it.
    canvases: Vec<(String, Value)>,
    /// The terminals this app opened on the host, by address.
    terminals: std::collections::HashSet<String>,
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
    /// Something the host said that is not a failure.
    fn said(&self, text: &str, session: Option<&str>) -> Result<()> {
        write(
            &json!({"type":"notice","tone":"info","text":self.host.auth.shown(text),"session":session}),
        )
    }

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
                        automation: None,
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

        // Whether the host may run them is one of its own settings, off until someone turns it on.
        let on = self
            .host
            .root
            .config
            .as_ref()
            .and_then(|c| c.values.get("automationsEnabled"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let automations = json!({"type":"automations","supported":self.automations.is_some(),"on":on,
            "automations":self.automations.iter().flat_map(|a| &a.entries)
                .map(|e| automations::automation(e, auth)).collect::<Vec<_>>()});
        if self.written.automations.as_ref() != Some(&automations) {
            write(&automations)?;
            self.written.automations = Some(automations);
        }

        // The chats of the open session, for a session that has more than the one it began with.
        let chats = json!({"type":"chats","session":self.open.as_ref().map(|o| &o.uri),
            "open":self.open.as_ref().map(|o| &o.chat.resource),
            "chats":self.open.iter().flat_map(|o| &o.session.chats)
                .filter(|c| c.interactivity != Some(ahp_types::state::ChatInteractivity::Hidden))
                .map(|c| view::chat(c, auth)).collect::<Vec<_>>()});
        if self.written.chats.as_ref() != Some(&chats) {
            if self.open.is_some() {
                write(&chats)?;
            }
            self.written.chats = Some(chats);
        }

        // What the host keeps of a message not sent yet in the open chat.
        let draft = json!({"type":"draft","session":self.open.as_ref().map(|o| &o.uri),
            "chat":self.open.as_ref().map(|o| &o.chat.resource),
            "text":self.open.as_ref().and_then(|o| o.chat.draft.as_ref()).map(|d| auth.shown(&d.text)).unwrap_or_default()});
        if self.written.draft.as_ref() != Some(&draft) {
            if self.open.is_some() {
                write(&draft)?;
            }
            self.written.draft = Some(draft);
        }

        let canvases = json!({"type":"canvases","session":self.open.as_ref().map(|o| &o.uri),
            "items":self.canvases.iter().map(|(uri, state)| view::canvas(uri, state, auth)).collect::<Vec<_>>()});
        if self.written.canvases.as_ref() != Some(&canvases) {
            if self.open.is_some() {
                write(&canvases)?;
            }
            self.written.canvases = Some(canvases);
        }

        let customs = json!({"type":"customizations","session":self.open.as_ref().map(|o| &o.uri),
            "items":self.open.as_ref().map(|o| customs::list(&o.session.customizations, auth)).unwrap_or_default()});
        if self.written.customs.as_ref() != Some(&customs) {
            if self.open.is_some() {
                write(&customs)?;
            }
            self.written.customs = Some(customs);
        }

        let settings = json!({"type":"settings","settings":view::settings(self.host.root.config.as_ref(), auth)});
        if self.written.settings.as_ref() != Some(&settings) {
            write(&settings)?;
            self.written.settings = Some(settings);
        }

        // The changes of the open session: the changesets the host offers, and what is in the one looked at.
        let mut changes = json!({"type":"changes","session":self.open.as_ref().map(|o| &o.uri),
            "sets":self.open.as_ref().map(|o| changes::sets(&o.session.changesets, auth)).unwrap_or_default(),
            "set":self.changes.as_ref().map(|(uri, _)| uri)});
        if let Some((_, state)) = &self.changes {
            for (key, value) in changes::files(state, auth)
                .as_object()
                .into_iter()
                .flatten()
            {
                changes[key] = value.clone();
            }
        }
        if self.written.changes.as_ref() != Some(&changes) {
            if self.open.is_some() {
                write(&changes)?;
            }
            self.written.changes = Some(changes);
        }

        let queued = json!({"type":"queued","session":self.open.as_ref().map(|o| &o.uri),
            "messages":self.open.iter().flat_map(|o| o.chat.queued_messages.iter().flatten())
                .map(|m| view::queued(m, auth)).collect::<Vec<_>>()});
        if self.written.queued.as_ref() != Some(&queued) {
            // With nothing open and nothing said before, there is nothing to tell.
            if self.written.queued.is_some() || queued["messages"] != json!([]) {
                write(&queued)?;
            }
            self.written.queued = Some(queued);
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
        // The chat is what the turns belong to: another chat of the same session is told in full.
        let key = self.open.as_ref().map(|o| o.chat.resource.clone());
        let before = self.written.chat.as_ref();
        let same_chat = before.is_some_and(|(was, _)| was == &key);
        let old: &[Value] = before.map(|(_, t)| t.as_slice()).unwrap_or_default();
        if let Some(kept) = changed_tail(old, &turns).filter(|_| same_chat) {
            for turn in &turns[kept..] {
                write(&json!({"type":"turn","session":id,"turn":turn}))?;
            }
        } else {
            let more = self
                .open
                .as_ref()
                .is_some_and(|o| o.chat.turns_next_cursor.is_some());
            write(&json!({"type":"chat","session":id,"turns":turns,"more":more}))?;
        }
        self.written.chat = Some((key, turns));
        Ok(())
    }

    async fn leave(&mut self) -> Result<()> {
        self.sending = None;
        self.unwatch().await;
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

    /// Follows the canvases the open chat shows now, and lets go of those it no longer does.
    async fn canvases_sync(&mut self) {
        let wanted: Vec<String> = self
            .open
            .iter()
            .flat_map(|o| o.chat.canvases.iter().flatten())
            .map(|c| c.resource.clone())
            .collect();
        if wanted.len() == self.canvases.len()
            && wanted
                .iter()
                .all(|w| self.canvases.iter().any(|(uri, _)| uri == w))
        {
            return;
        }
        let (kept, gone): (Vec<_>, Vec<_>) = std::mem::take(&mut self.canvases)
            .into_iter()
            .partition(|(uri, _)| wanted.contains(uri));
        self.canvases = kept;
        for (uri, _) in gone {
            let _ = self.host.client.unsubscribe(uri).await;
        }
        for uri in wanted {
            if self.canvases.iter().any(|(had, _)| *had == uri) {
                continue;
            }
            // Asked for plainly: all that is wanted of it is told here, and it comes whole each time.
            let state = match self
                .host
                .client
                .request::<_, Value>("subscribe", json!({"channel":uri}))
                .await
            {
                Ok(snap) => snap["snapshot"]["state"].clone(),
                // One that cannot be followed is still listed, by what little is known of it.
                Err(_) => Value::Null,
            };
            self.canvases.push((uri, state));
        }
    }

    /// Stops following the changeset that was looked at.
    async fn unwatch(&mut self) {
        if let Some((uri, _)) = self.changes.take() {
            let _ = self.host.client.unsubscribe(uri).await;
        }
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

    fn automation(&self, id: &str) -> Result<&AutomationEntry> {
        self.automations
            .iter()
            .flat_map(|a| &a.entries)
            .find(|e| e.resource == id)
            .context("that automation is no longer there")
    }

    fn opened(&self, session: &str) -> Result<&Conversation> {
        self.open
            .as_ref()
            .filter(|o| o.uri == session)
            .context("that session is not the one open")
    }

    /// What was picked from the suggestions, as the host gave it.
    fn attached(&self, ids: &[String]) -> Result<Vec<Value>> {
        ids.iter()
            .map(|id| {
                self.suggested
                    .iter()
                    .find(|(known, _)| known == id)
                    .map(|(_, attachment)| attachment.clone())
                    .context(
                        "something attached to this message is no longer on offer: pick it again",
                    )
            })
            .collect()
    }

    async fn send(
        &mut self,
        session: &str,
        text: String,
        model: Option<String>,
        attachments: Vec<Value>,
    ) -> Result<()> {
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
            .send(
                &open.session.provider,
                &open.chat,
                &text,
                model.as_deref(),
                attachments,
            )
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
                self.send(&uri, text, model, vec![]).await?;
            }
            Intent::Send {
                session,
                text,
                model,
                attachments,
            } => {
                let attachments = self.attached(&attachments)?;
                self.send(&session, text, model, attachments).await?
            }
            Intent::Older { session } => {
                let open = self.opened(&session)?;
                let Some(cursor) = &open.chat.turns_next_cursor else {
                    return Ok(());
                };
                // The host puts the turns into the chat before it answers: they come as an action.
                self.host
                    .client
                    .request::<_, Value>(
                        "fetchTurns",
                        json!({"channel":open.chat.resource,"cursor":cursor}),
                    )
                    .await
                    .map_err(|e| self.host.auth.error("fetchTurns", e))?;
            }
            Intent::Rewind { session, turn } => {
                let open = self.opened(&session)?;
                ensure!(
                    open.chat.active_turn.is_none(),
                    "a turn is running: stop it first, or wait for it"
                );
                if let Some(turn) = &turn {
                    ensure!(
                        open.chat.turns.iter().any(|t| t.id == *turn),
                        "that turn is no longer in the conversation"
                    );
                }
                let mut action = json!({"type":"chat/truncated"});
                if let Some(turn) = turn {
                    action["turnId"] = json!(turn);
                }
                self.host.dispatch(&open.chat.resource, action).await?;
                self.log.event("chat-truncated", None)?;
            }
            Intent::Draft { session, text } => {
                let open = self.opened(&session)?;
                let mut action = json!({"type":"chat/draftChanged"});
                if !text.is_empty() {
                    action["draft"] = json!({"text":text,"origin":{"kind":"user"}});
                }
                self.host.dispatch(&open.chat.resource, action).await?;
            }
            Intent::Customize { session, id, on } => {
                let open = self.opened(&session)?;
                let enablement = customs::toggled(&open.session.customizations, &id, on)
                    .context("the session no longer has that")?;
                self.host
                    .dispatch(
                        &session,
                        json!({"type":"session/customizationToggled","id":id,"enablement":enablement}),
                    )
                    .await?;
            }
            Intent::McpServer { session, id, run } => {
                self.opened(&session)?;
                let kind = if run {
                    "session/mcpServerStartRequested"
                } else {
                    "session/mcpServerStopRequested"
                };
                self.host
                    .dispatch(&session, json!({"type":kind,"id":id}))
                    .await?;
            }
            Intent::Setting { key, value } => {
                let schema = self
                    .host
                    .root
                    .config
                    .as_ref()
                    .and_then(|c| c.schema.properties.get(&key))
                    .context("this host has no such setting")?;
                ensure!(
                    !schema.read_only.unwrap_or(false),
                    "the host does not let this setting be changed from here"
                );
                let fits = match schema.r#type.as_str() {
                    "boolean" => value.is_boolean(),
                    "number" | "integer" => value.is_number(),
                    "string" => value.as_str().is_some_and(|v| {
                        schema
                            .r#enum
                            .as_ref()
                            .is_none_or(|choices| choices.iter().any(|c| c.as_str() == Some(v)))
                    }),
                    _ => false,
                };
                ensure!(fits, "that is not something this setting can be");
                let mut config = serde_json::Map::new();
                config.insert(key, value);
                self.host
                    .dispatch(
                        ROOT_RESOURCE_URI,
                        json!({"type":"root/configChanged","config":config}),
                    )
                    .await?;
                self.log.event("setting-changed", None)?;
            }
            Intent::TerminalNew {
                id,
                cwd,
                cols,
                rows,
            } => {
                ensure!(
                    id.starts_with("ahp-terminal:/"),
                    "that is not the address of a terminal"
                );
                let mut params = json!({"channel":id,"claim":{"kind":"client","clientId":self.host.id},
                    "cols":cols.clamp(20, 500),"rows":rows.clamp(5, 200)});
                if let Some(cwd) = cwd.filter(|c| !c.trim().is_empty()) {
                    params["cwd"] = json!(crate::session::directory_uri(cwd.trim())?);
                }
                self.host
                    .client
                    .request::<_, Value>("createTerminal", params)
                    .await
                    .map_err(|e| self.host.auth.error("createTerminal", e))?;
                // Asked for plainly, and read here: only what is on its screen so far is wanted.
                let snap = self
                    .host
                    .client
                    .request::<_, Value>("subscribe", json!({"channel":id}))
                    .await
                    .map_err(|e| self.host.auth.error("subscribe", e))?;
                let state = &snap["snapshot"]["state"];
                let so_far: String = state["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|part| part["value"].as_str().or(part["output"].as_str()))
                    .collect();
                self.terminals.insert(id.clone());
                write(&json!({"type":"terminal","id":id,
                    "title":self.host.auth.shown(state["title"].as_str().unwrap_or("Terminal")),
                    "data":self.host.auth.printed(&so_far)}))?;
                self.log.event("terminal-opened", None)?;
            }
            Intent::TerminalInput { id, data } => {
                ensure!(self.terminals.contains(&id), "that terminal is closed");
                self.host
                    .dispatch(&id, json!({"type":"terminal/input","data":data}))
                    .await?;
            }
            Intent::TerminalResize { id, cols, rows } => {
                ensure!(self.terminals.contains(&id), "that terminal is closed");
                self.host
                    .dispatch(
                        &id,
                        json!({"type":"terminal/resized","cols":cols.clamp(20, 500),"rows":rows.clamp(5, 200)}),
                    )
                    .await?;
            }
            Intent::TerminalClose { id } => {
                if self.terminals.remove(&id) {
                    let _ = self.host.client.unsubscribe(id.clone()).await;
                    self.host
                        .client
                        .request::<_, Value>("disposeTerminal", json!({"channel":id}))
                        .await
                        .map_err(|e| self.host.auth.error("disposeTerminal", e))?;
                }
            }
            Intent::Changes { session, set } => {
                let open = self.opened(&session)?;
                let offered: Vec<String> = open
                    .session
                    .changesets
                    .iter()
                    .flatten()
                    .filter(|c| !c.uri_template.contains('{'))
                    .map(|c| c.uri_template.clone())
                    .collect();
                let uri = match set {
                    Some(set) => {
                        ensure!(
                            offered.contains(&set),
                            "the host no longer offers those changes"
                        );
                        set
                    }
                    None => offered
                        .first()
                        .cloned()
                        .context("this host does not gather a session's changes")?,
                };
                if self.changes.as_ref().is_some_and(|(was, _)| *was == uri) {
                    return Ok(());
                }
                self.unwatch().await;
                // Asked for plainly: the address of a changeset looks like a session's, and the typed
                // call reads it as one.
                let snap = self
                    .host
                    .client
                    .request::<_, Value>("subscribe", json!({"channel":uri}))
                    .await
                    .map_err(|e| self.host.auth.error("subscribe", e))?;
                let state = serde_json::from_value(snap["snapshot"]["state"].clone())
                    .context("the host's changes could not be read")?;
                self.changes = Some((uri, state));
            }
            Intent::ChangesClose { session } => {
                self.opened(&session)?;
                self.unwatch().await;
            }
            Intent::Diff { session, file, seq } => {
                self.opened(&session)?;
                let edit = self
                    .changes
                    .as_ref()
                    .and_then(|(_, state)| state.files.iter().find(|f| f.id == file))
                    .map(|f| f.edit.clone())
                    .context("that file is no longer among the changes")?;
                let mut sides = Vec::new();
                for side in [&edit.before, &edit.after] {
                    sides.push(match side {
                        Some(side) => {
                            let read = self
                                .host
                                .client
                                .request::<_, Value>(
                                    "resourceRead",
                                    json!({"channel":session,"uri":side.content.uri}),
                                )
                                .await
                                .map_err(|e| self.host.auth.error("resourceRead", e))?;
                            // What is not text has no lines to show.
                            (read["encoding"] == "utf-8")
                                .then(|| read["data"].as_str().map(String::from))
                                .flatten()
                        }
                        None => Some(String::new()),
                    });
                }
                let lines = match (&sides[0], &sides[1]) {
                    (Some(before), Some(after)) => changes::lines(before, after, &self.host.auth),
                    _ => vec![],
                };
                write(
                    &json!({"type":"diff","session":session,"seq":seq,"file":file,"lines":lines}),
                )?;
            }
            Intent::ChangeOp {
                session,
                operation,
                file,
            } => {
                self.opened(&session)?;
                let (uri, state) = self
                    .changes
                    .as_ref()
                    .context("the changes are not being looked at")?;
                let mut params = json!({"channel":uri,"operationId":operation});
                if let Some(file) = &file {
                    let known = state
                        .files
                        .iter()
                        .find(|f| f.id == *file)
                        .context("that file is no longer among the changes")?;
                    let side = known.edit.after.as_ref().or(known.edit.before.as_ref());
                    params["target"] = json!({"kind":"resource",
                        "resource":side.map(|s| s.uri.as_str()).unwrap_or(file),"nonce":known.nonce});
                }
                let done = self
                    .host
                    .client
                    .request::<_, Value>("invokeChangesetOperation", params)
                    .await
                    .map_err(|e| self.host.auth.error("invokeChangesetOperation", e))?;
                // What the host has to say about it, when it says anything.
                if let Some(said) = done.get("message").and_then(|m| {
                    m.as_str()
                        .or_else(|| m.get("markdown").and_then(Value::as_str))
                }) {
                    self.said(said, Some(&session))?;
                }
                self.log.event("changes-operation", None)?;
            }
            Intent::Folders { path, seq } => {
                let auth = &self.host.auth;
                let path = match path.filter(|p| !p.trim().is_empty()) {
                    Some(path) => path.trim().to_string(),
                    None => self
                        .host
                        .directory()
                        .map(view::path_of)
                        .unwrap_or_else(|| "/".into()),
                };
                let listed = match crate::session::directory_uri(&path) {
                    Ok(uri) => self
                        .host
                        .client
                        .request::<_, Value>(
                            "resourceList",
                            json!({"channel":ROOT_RESOURCE_URI,"uri":uri}),
                        )
                        .await
                        .map_err(|e| auth.error("resourceList", e)),
                    Err(e) => Err(e),
                };
                let mut answer = view::folders(&path, listed.as_ref().ok());
                answer["type"] = json!("folders");
                answer["seq"] = json!(seq);
                if let Err(e) = listed {
                    answer["error"] = json!(auth.shown(&e.to_string()));
                }
                write(&answer)?;
            }
            Intent::Complete {
                session,
                text,
                offset,
                seq,
            } => {
                let result = self
                    .host
                    .client
                    .request::<_, Value>(
                        "completions",
                        json!({"channel":session,"kind":"userMessage","text":text,"offset":offset}),
                    )
                    .await;
                // Nothing to suggest is not something to tell the person about: a host may not do this at all.
                let items = result
                    .ok()
                    .and_then(|r| r.get("items").and_then(Value::as_array).cloned())
                    .unwrap_or_default();
                let items: Vec<Value> = items
                    .iter()
                    .filter_map(|item| view::suggestion(item, &self.host.auth))
                    .take(40)
                    .map(|(mut shown, attachment)| {
                        self.suggested_count += 1;
                        let id = format!("s{}", self.suggested_count);
                        shown["id"] = json!(id);
                        self.suggested.push_back((id, attachment));
                        shown
                    })
                    .collect();
                // What was suggested a long while ago is no longer on offer.
                while self.suggested.len() > 400 {
                    self.suggested.pop_front();
                }
                write(&json!({"type":"completions","session":session,"seq":seq,"items":items}))?;
            }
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
            Intent::ChatNew { session, fork } => {
                let open = self.opened(&session)?;
                let chat = format!("ahp-chat:/{}", uuid::Uuid::new_v4());
                let mut params = json!({"channel":session,"chat":chat});
                if let Some(turn) = fork {
                    params["source"] =
                        json!({"kind":"fork","chat":open.chat.resource,"turnId":turn});
                }
                self.host
                    .client
                    .request::<_, Value>("createChat", params)
                    .await
                    .map_err(|e| self.host.auth.error("createChat", e))?;
                self.sending = None;
                let open = self
                    .open
                    .as_mut()
                    .context("that session is not the one open")?;
                self.host.turn_to(open, &chat).await?;
                self.log.event("chat-created", None)?;
            }
            Intent::ChatSelect { session, chat } => {
                self.opened(&session)?;
                self.sending = None;
                let open = self
                    .open
                    .as_mut()
                    .context("that session is not the one open")?;
                self.host.turn_to(open, &chat).await?;
            }
            Intent::ChatRemove { session, chat } => {
                let open = self.opened(&session)?;
                ensure!(
                    open.session.chats.len() > 1,
                    "a session keeps at least one chat"
                );
                // The one that is shown gives way to another before it goes.
                if open.chat.resource == chat {
                    let other = open
                        .session
                        .default_chat
                        .iter()
                        .chain(open.session.chats.iter().map(|c| &c.resource))
                        .find(|c| **c != chat)
                        .cloned()
                        .context("a session keeps at least one chat")?;
                    self.sending = None;
                    let open = self
                        .open
                        .as_mut()
                        .context("that session is not the one open")?;
                    self.host.turn_to(open, &other).await?;
                }
                self.host
                    .client
                    .request::<_, Value>("disposeChat", json!({"channel":chat}))
                    .await
                    .map_err(|e| self.host.auth.error("disposeChat", e))?;
            }
            Intent::Queue {
                session,
                text,
                model,
                steer,
            } => {
                ensure!(!text.trim().is_empty(), "there is nothing to send");
                let open = self.opened(&session)?;
                let mut message = json!({"text":text.trim(),"origin":{"kind":"user"}});
                if let Some(model) = model {
                    message["model"] = json!({"id":model});
                }
                let action = json!({"type":"chat/pendingMessageSet","id":uuid::Uuid::new_v4().to_string(),
                    "kind":if steer { "steering" } else { "queued" },"message":message});
                self.host.dispatch(&open.chat.resource, action).await?;
                self.log.event("message-queued", None)?;
            }
            Intent::Unqueue { session, id } => {
                let open = self.opened(&session)?;
                let waiting = open
                    .chat
                    .queued_messages
                    .iter()
                    .flatten()
                    .find(|m| m.id == id)
                    .context("that message was already sent")?;
                let kind = match waiting.kind {
                    Some(ahp_types::state::PendingMessageKind::Steering) => "steering",
                    _ => "queued",
                };
                let action = json!({"type":"chat/pendingMessageRemoved","id":id,"kind":kind});
                self.host.dispatch(&open.chat.resource, action).await?;
            }
            Intent::Answer {
                session,
                request,
                answers,
            } => {
                let open = self.opened(&session)?;
                let asked = open
                    .chat
                    .active_turn
                    .iter()
                    .flat_map(|t| &t.response_parts)
                    .find_map(|part| match part {
                        ResponsePart::InputRequest(p)
                            if p.request.id == request && p.response.is_none() =>
                        {
                            Some(&p.request)
                        }
                        _ => None,
                    })
                    .context("this is no longer waiting for an answer")?;
                let action = match &answers {
                    Some(given) => json!({"type":"chat/inputCompleted","requestId":request,
                        "response":"accept","answers":answered(asked, given)?}),
                    None => {
                        json!({"type":"chat/inputCompleted","requestId":request,"response":"decline"})
                    }
                };
                self.host.dispatch(&open.chat.resource, action).await?;
                self.log.event(
                    if answers.is_some() {
                        "question-answered"
                    } else {
                        "question-declined"
                    },
                    None,
                )?;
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
            Intent::AutomationsOn { on } => {
                self.host
                    .dispatch(
                        ROOT_RESOURCE_URI,
                        json!({"type":"root/configChanged","config":{"automationsEnabled":on}}),
                    )
                    .await?;
                self.log.event(
                    if on {
                        "automations-on"
                    } else {
                        "automations-off"
                    },
                    None,
                )?;
            }
            Intent::AutomationSave { id, form } => {
                let folder = match form.cwd.as_deref().map(str::trim) {
                    Some(path) if !path.is_empty() => Some(crate::session::directory_uri(path)?),
                    _ => None,
                };
                let action = match &id {
                    Some(id) => {
                        let old = &self.automation(id)?.definition;
                        let definition = automations::definition(Some(old), &form, folder)?;
                        json!({"type":"automation/updateRequested","resource":id,
                            "changes":automations::patch(&definition)})
                    }
                    None => {
                        ensure!(self.automations.is_some(), "this host has no automations");
                        json!({"type":"automation/createRequested",
                            "resource":format!("ahp-automation:/{}", uuid::Uuid::new_v4()),
                            "definition":automations::definition(None, &form, folder)?})
                    }
                };
                self.host.dispatch(automations::CHANNEL, action).await?;
                self.log.event("automation-saved", None)?;
            }
            Intent::AutomationEnable { id, on } => {
                self.automation(&id)?;
                self.host
                    .dispatch(
                        automations::CHANNEL,
                        json!({"type":"automation/updateRequested","resource":id,"changes":{"enabled":on}}),
                    )
                    .await?;
            }
            Intent::AutomationRun { id } => {
                self.automation(&id)?;
                self.host
                    .client
                    .request::<_, Value>(
                        "runAutomation",
                        json!({"channel":automations::CHANNEL,"automation":id,
                            "requestId":uuid::Uuid::new_v4().to_string()}),
                    )
                    .await
                    .map_err(|e| self.host.auth.error("runAutomation", e))?;
                self.log.event("automation-run", None)?;
            }
            Intent::AutomationRemove { id } => {
                self.automation(&id)?;
                self.host
                    .dispatch(
                        automations::CHANNEL,
                        json!({"type":"automation/removed","resource":id}),
                    )
                    .await?;
                self.log.event("automation-removed", None)?;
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
                if a.rejection_reason.is_none()
                    && ev.channel == automations::CHANNEL
                    && let Some(state) = &mut self.automations
                {
                    ahp::reducers::apply_action_to_automation(state, &a.action);
                }
                // What a terminal of ours prints goes to the page as it comes.
                if a.rejection_reason.is_none() && self.terminals.contains(&ev.channel) {
                    match &a.action {
                        StateAction::TerminalData(d) => write(
                            &json!({"type":"terminalData","id":ev.channel,"data":self.host.auth.printed(&d.data)}),
                        )?,
                        StateAction::TerminalTitleChanged(t) => write(
                            &json!({"type":"terminalTitle","id":ev.channel,"title":self.host.auth.shown(&t.title)}),
                        )?,
                        StateAction::TerminalCleared(_) => write(
                            &json!({"type":"terminalData","id":ev.channel,"data":"\u{1b}[2J\u{1b}[3J\u{1b}[H"}),
                        )?,
                        StateAction::TerminalExited(e) => {
                            write(
                                &json!({"type":"terminalExit","id":ev.channel,"code":e.exit_code}),
                            )?;
                            self.terminals.remove(&ev.channel);
                        }
                        _ => {}
                    }
                }
                if a.rejection_reason.is_none()
                    && let StateAction::CanvasStateChanged(changed) = &a.action
                    && let Some((_, state)) =
                        self.canvases.iter_mut().find(|(uri, _)| *uri == ev.channel)
                {
                    *state = serde_json::to_value(&changed.canvas).unwrap_or(Value::Null);
                }
                if a.rejection_reason.is_none()
                    && let Some((uri, state)) = &mut self.changes
                    && *uri == ev.channel
                {
                    ahp::reducers::apply_action_to_changeset(state, &a.action);
                }
                if let Some(open) = &mut self.open {
                    open.apply(a);
                }
                if let StateAction::ChatTurnComplete(_) = &a.action {
                    self.log.event("turn-complete", None)?;
                }
                // The chat that was shown is gone from the session: another of its chats is shown.
                if let StateAction::SessionChatRemoved(gone) = &a.action
                    && let Some(open) = &mut self.open
                    && open.chat.resource == gone.chat
                    && let Some(other) = open
                        .session
                        .default_chat
                        .iter()
                        .chain(open.session.chats.iter().map(|c| &c.resource))
                        .find(|c| **c != gone.chat)
                        .cloned()
                {
                    self.sending = None;
                    self.host.turn_to(open, &other).await?;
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
        // A host that knows nothing of automations refuses this, and the app then shows none.
        if let Ok((result, _)) = self
            .host
            .client
            .subscribe(automations::CHANNEL.into())
            .await
            && let Some(SnapshotState::Automations(state)) = result.snapshot.map(|s| s.state)
        {
            self.automations = Some(*state);
        }
        self.canvases_sync().await;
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
                    // What goes wrong is said under the session it was asked of, when it names one.
                    let session = serde_json::from_str::<Value>(&line)
                        .ok()
                        .and_then(|v| v.get("session")?.as_str().map(String::from));
                    match serde_json::from_str::<Intent>(&line) {
                        Ok(intent) => {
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
            self.canvases_sync().await;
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

/// The page's answers in the protocol's shape, each as its question's kind wants it. A question left
/// empty is left out, unless it must be answered.
fn answered(
    asked: &ahp_types::state::ChatInputRequest,
    given: &serde_json::Map<String, Value>,
) -> Result<Value> {
    use ahp_types::state::ChatInputQuestion as Q;
    let mut out = serde_json::Map::new();
    for question in asked.questions.iter().flatten() {
        let (id, required) = match question {
            Q::Text(q) => (&q.id, q.required),
            Q::Number(q) | Q::Integer(q) => (&q.id, q.required),
            Q::Boolean(q) => (&q.id, q.required),
            Q::SingleSelect(q) => (&q.id, q.required),
            Q::MultiSelect(q) => (&q.id, q.required),
            Q::Unknown(_) => continue,
        };
        let value = given.get(id).filter(|v| match v {
            Value::Null => false,
            Value::String(s) => !s.trim().is_empty(),
            Value::Array(a) => !a.is_empty(),
            _ => true,
        });
        let Some(value) = value else {
            ensure!(
                required != Some(true),
                "one of the questions must be answered"
            );
            continue;
        };
        let wrong = || anyhow::anyhow!("an answer is not of the kind its question asks for");
        let value = match question {
            Q::Text(_) => json!({"kind":"text","value":value.as_str().ok_or_else(wrong)?}),
            Q::Number(_) => json!({"kind":"number","value":value.as_f64().ok_or_else(wrong)?}),
            Q::Integer(_) => {
                let n = value.as_f64().filter(|n| n.fract() == 0.0);
                json!({"kind":"number","value":n.context("that answer must be a whole number")?})
            }
            Q::Boolean(_) => json!({"kind":"boolean","value":value.as_bool().ok_or_else(wrong)?}),
            Q::SingleSelect(q) => {
                let picked = value.as_str().ok_or_else(wrong)?;
                ensure!(
                    q.options.iter().any(|o| o.id == picked),
                    "that is not one of the choices"
                );
                json!({"kind":"selected","value":picked})
            }
            Q::MultiSelect(q) => {
                let picked: Vec<&str> = value
                    .as_array()
                    .ok_or_else(wrong)?
                    .iter()
                    .map(|v| v.as_str().ok_or_else(wrong))
                    .collect::<Result<_>>()?;
                ensure!(
                    picked.iter().all(|p| q.options.iter().any(|o| o.id == *p)),
                    "that is not one of the choices"
                );
                json!({"kind":"selected-many","value":picked})
            }
            Q::Unknown(_) => continue,
        };
        out.insert(id.clone(), json!({"state":"submitted","value":value}));
    }
    Ok(Value::Object(out))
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
        automations: None,
        open: None,
        sending: None,
        made: Default::default(),
        unread: false,
        suggested: Default::default(),
        suggested_count: 0,
        changes: None,
        canvases: Vec::new(),
        terminals: Default::default(),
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

    #[test]
    fn answers_take_the_shape_their_questions_ask_for() -> Result<()> {
        let asked = serde_json::from_value(json!({"id":"r","questions":[
            {"kind":"single-select","id":"area","message":"Area","options":[{"id":"review","label":"Review"}]},
            {"kind":"multi-select","id":"tags","message":"Tags","options":[{"id":"a","label":"A"},{"id":"b","label":"B"}]},
            {"kind":"text","id":"details","message":"Details"},
            {"kind":"integer","id":"count","message":"How many"},
            {"kind":"boolean","id":"sure","message":"Sure?","required":true}]}))?;
        let given = |v: Value| v.as_object().unwrap().clone();
        assert_eq!(
            answered(
                &asked,
                &given(
                    json!({"area":"review","tags":["a","b"],"details":"  ","count":3,"sure":false})
                )
            )?,
            json!({"area":{"state":"submitted","value":{"kind":"selected","value":"review"}},
                "tags":{"state":"submitted","value":{"kind":"selected-many","value":["a","b"]}},
                "count":{"state":"submitted","value":{"kind":"number","value":3.0}},
                "sure":{"state":"submitted","value":{"kind":"boolean","value":false}}})
        );
        // A question that must be answered, a choice that was not offered, half of something.
        assert!(answered(&asked, &given(json!({"area":"review"}))).is_err());
        assert!(answered(&asked, &given(json!({"area":"other","sure":true}))).is_err());
        assert!(answered(&asked, &given(json!({"count":1.5,"sure":true}))).is_err());
        Ok(())
    }
}
