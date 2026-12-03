use crate::{
    dump,
    log::Log,
    model::{self, Approval, MessageLine, Model, Row},
    session::Host,
    ui,
};
use ahp::SubscriptionEvent;
use ahp_types::{
    ROOT_RESOURCE_URI,
    actions::StateAction,
    state::{ResponsePart, SessionStatus},
};
use anyhow::{Context, Result, ensure};
use serde_json::json;
use tokio::sync::{mpsc, watch};

#[derive(Default)]
pub struct View {
    pub host: String,
    pub provider: String,
    pub rows: Vec<Row>,
    pub selected: Option<String>,
    pub chat: Option<String>,
    pub messages: Vec<MessageLine>,
    pub active: Option<String>,
    pub approval: Option<Approval>,
    pub status: String,
}

pub enum Intent {
    Select(String),
    Create,
    Send(String, String),
    Cancel(String, String),
    Confirm(String, Approval, bool),
}

struct App<'a, 'b> {
    host: &'a mut Host<'b>,
    log: &'a mut Log,
    model: Model,
    // Dispatch is a notification. Guard the interval before the host echoes it.
    sending: Option<(String, String)>,
    status: String,
}

impl App<'_, '_> {
    fn view(&self) -> View {
        let open = self.model.open.as_ref();
        let mut rows: Vec<_> = self.model.visible().cloned().collect();
        for row in &mut rows {
            row.title = self.host.auth.safe(&row.title);
        }
        View {
            host: self.host.target.label(),
            provider: self.host.provider.clone(),
            rows,
            selected: open.map(|o| o.uri.clone()),
            chat: open.map(|o| o.chat.resource.clone()),
            active: open.and_then(|o| {
                o.chat
                    .active_turn
                    .as_ref()
                    .map(|t| t.id.clone())
                    .or_else(|| {
                        self.sending
                            .as_ref()
                            .filter(|(uri, _)| uri == &o.chat.resource)
                            .map(|(_, id)| id.clone())
                    })
            }),
            approval: open.and_then(|o| model::approval(&o.chat)),
            messages: open
                .map(|o| model::transcript(&o.chat, &self.host.auth))
                .unwrap_or_default(),
            status: self.status.clone(),
        }
    }

    async fn leave(&mut self) -> Result<()> {
        if let Some(open) = self.model.open.take() {
            for uri in [open.chat.resource, open.uri] {
                self.host
                    .client
                    .unsubscribe(uri)
                    .await
                    .map_err(|e| self.host.auth.error("unsubscribe", e))?;
            }
        }
        self.sending = None;
        Ok(())
    }

    async fn select(&mut self, uri: &str) -> Result<()> {
        if self.model.open.as_ref().is_some_and(|o| o.uri == uri) {
            return Ok(());
        }
        let next = self.host.select(uri).await?;
        self.leave().await?;
        let unread = !SessionStatus::from_bits(next.session.status).contains(SessionStatus::IsRead);
        self.model.install(next);
        if unread {
            self.host
                .dispatch(uri, json!({"type":"session/isReadChanged","isRead":true}))
                .await?;
        }
        Ok(())
    }

    async fn intent(&mut self, intent: Intent) -> Result<()> {
        self.status.clear();
        match intent {
            Intent::Create => {
                let uri = self.host.create().await?;
                self.select(&uri).await?;
                self.log.event("session-created", None)?;
            }
            Intent::Select(uri) => self.select(&uri).await?,
            Intent::Send(chat, text) => {
                let open = self.model.open.as_ref().context("select a session first")?;
                ensure!(
                    chat == open.chat.resource,
                    "selection changed; send again in the selected chat"
                );
                ensure!(self.sending.is_none(), "a turn is already running");
                let id = self
                    .host
                    .send(&open.session.provider, &open.chat, &text, None)
                    .await?;
                self.sending = Some((chat, id));
                self.log
                    .event("turn-sent", Some(&self.host.auth.safe(&text)))?;
            }
            Intent::Confirm(chat, expected, approved) => {
                let open = self.model.open.as_ref().context("select a session first")?;
                ensure!(
                    chat == open.chat.resource
                        && model::approval(&open.chat).as_ref() == Some(&expected),
                    "this approval is no longer pending"
                );
                let mut action = json!({"type":if expected.result {"chat/toolCallResultConfirmed"} else {"chat/toolCallConfirmed"},
                    "turnId":expected.turn,"toolCallId":expected.tool,"approved":approved});
                if !expected.result {
                    if approved {
                        action["confirmed"] = json!("user-action");
                    } else {
                        action["reason"] = json!("denied");
                        action["reasonMessage"] = json!("Denied by user");
                    }
                }
                self.host.dispatch(&chat, action).await?;
                self.log.event(
                    if approved {
                        "tool-approved"
                    } else {
                        "tool-denied"
                    },
                    None,
                )?;
            }
            Intent::Cancel(chat, id) => {
                let open = self.model.open.as_ref().context("select a session first")?;
                ensure!(
                    chat == open.chat.resource
                        && open.chat.active_turn.as_ref().is_some_and(|t| t.id == id),
                    "no running turn to cancel"
                );
                self.host
                    .dispatch(
                        &chat,
                        json!({"type":"chat/turnCancelled","turnId":id,"duration":0}),
                    )
                    .await?;
            }
        }
        Ok(())
    }

    async fn event(&mut self, ev: ahp::ClientEvent) -> Result<()> {
        if let SubscriptionEvent::Action(a) = &ev.event {
            if let Some(msg) = &a.rejection_reason {
                self.status = self.host.auth.safe(msg);
            }
            if let StateAction::ChatTurnStarted(start) = &a.action
                && self
                    .sending
                    .as_ref()
                    .is_some_and(|(chat, id)| chat == &a.channel && id == &start.turn_id)
            {
                self.sending = None;
            }
            if let Some(err) = model::turn_error(&a.action) {
                self.status = self.host.auth.safe(err);
            }
            if ev.channel == ROOT_RESOURCE_URI && a.rejection_reason.is_none() {
                ahp::apply_action_to_root(&mut self.host.root, &a.action);
            }
        }
        if let SubscriptionEvent::AuthRequired(_) = ev.event {
            self.status = "The host is requesting sign-in".into();
        }
        self.model.event(&ev.event);
        if let SubscriptionEvent::Action(a) = &ev.event
            && let StateAction::ChatTurnComplete(t) = &a.action
            && let Some(open) = &self.model.open
            && ev.channel == open.chat.resource
            && let Some(turn) = open.chat.turns.iter().find(|turn| turn.id == t.turn_id)
        {
            let text: String = turn
                .response_parts
                .iter()
                .filter_map(|part| {
                    if let ResponsePart::Markdown(m) = part {
                        Some(m.content.as_str())
                    } else {
                        None
                    }
                })
                .collect();
            self.log
                .event("turn-complete", Some(&self.host.auth.safe(&text)))?;
        }
        if !matches!(
            ev.event,
            SubscriptionEvent::Action(_) | SubscriptionEvent::AuthRequired(_)
        ) {
            if self
                .model
                .open
                .as_ref()
                .is_some_and(|o| !self.model.visible().any(|r| r.uri == o.uri))
            {
                self.leave().await?;
            }
            if self.model.open.is_none() {
                let first = self.model.visible().next().map(|r| r.uri.clone());
                if let Some(uri) = first {
                    self.select(&uri).await?;
                }
            }
        }
        Ok(())
    }

    async fn run(
        &mut self,
        mut intents: mpsc::Receiver<Intent>,
        views: watch::Sender<View>,
    ) -> Result<()> {
        let items = dump::list_sessions(self.host.client).await?;
        for item in items.into_iter().rev() {
            self.model
                .insert(serde_json::from_value(item).context("invalid session summary")?);
        }
        let first = self.model.visible().next().map(|r| r.uri.clone());
        if let Some(uri) = first
            && let Err(e) = self.select(&uri).await
        {
            self.status = self.host.auth.safe(&e.to_string());
        }
        views.send_replace(self.view());
        loop {
            let result = tokio::select! {
                event=self.host.events.recv()=>self.event(event.context("connection lost; the host disconnected")?).await,
                intent=intents.recv()=>match intent { Some(i)=>self.intent(i).await,None=>return Ok(()) },
            };
            if let Err(e) = result {
                self.status = self.host.auth.safe(&e.to_string());
            }
            views.send_replace(self.view());
        }
    }
}

pub async fn run(host: &mut Host<'_>, log: &mut Log) -> Result<()> {
    let mut app = App {
        host,
        log,
        model: Model::default(),
        sending: None,
        status: String::new(),
    };
    let (views, rx) = watch::channel(app.view());
    let (tx, intents) = mpsc::channel(16);
    tokio::select! {
        result=app.run(intents,views)=>result,
        result=ui::run(rx,tx)=>result,
    }
}
