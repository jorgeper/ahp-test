use crate::{auth::Auth, connect::Target};
use ahp::{Client, ClientEventStream, SubscriptionEvent};
use ahp_types::{ROOT_RESOURCE_URI, SUPPORTED_PROTOCOL_VERSIONS, actions::StateAction, state::*};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::time::Duration;
use uuid::Uuid;

pub struct Host<'a> {
    pub client: &'a Client,
    pub target: &'a Target,
    pub auth: Auth,
    pub root: RootState,
    pub events: ClientEventStream,
    directory: Option<String>,
    authenticated: bool,
    pub provider: String,
    /// The name this client gave the host for itself: what a terminal of its own is claimed with.
    pub id: String,
    /// The protocol version the host chose.
    pub protocol: String,
}

impl<'a> Host<'a> {
    pub async fn open(
        client: &'a Client,
        target: &'a Target,
        provider: &str,
        cwd: Option<&str>,
    ) -> Result<Self> {
        let auth = Auth::new(target);
        let events = client.events();
        let id = format!("ahp-core-{}", Uuid::new_v4());
        let init = client
            .initialize(
                id.clone(),
                SUPPORTED_PROTOCOL_VERSIONS
                    .iter()
                    .map(|s| s.to_string())
                    .collect(),
                vec![],
            )
            .await
            .map_err(|e| auth.error("initialize", e))?;
        ensure!(
            SUPPORTED_PROTOCOL_VERSIONS.contains(&init.protocol_version.as_str()),
            "host selected an unsupported protocol version"
        );
        let snapshot = snapshot(client, &auth, ROOT_RESOURCE_URI).await?;
        let SnapshotState::Root(root) = snapshot.state else {
            bail!("host omitted its agents")
        };
        let provider = if provider == "copilot"
            && !root.agents.iter().any(|a| a.provider == "copilot")
            && root.agents.iter().any(|a| a.provider == "copilotcli")
        {
            "copilotcli"
        } else {
            provider
        };
        let directory = match cwd {
            Some(path) => Some(directory_uri(path)?),
            None => init.default_directory,
        };
        Ok(Self {
            client,
            target,
            auth,
            events,
            root: *root,
            provider: provider.into(),
            directory,
            authenticated: false,
            protocol: init.protocol_version,
            id,
        })
    }

    async fn sign_in(&mut self, provider: &str, challenged: bool) -> Result<bool> {
        // Only Copilot is signed in from here; any other agent is the host's own business.
        if !matches!(provider, "copilot" | "copilotcli") {
            return Ok(false);
        }
        let agent = self
            .root
            .agents
            .iter()
            .find(|a| a.provider == provider)
            .context("the requested provider is unavailable on this host")?;
        let resources = agent.protected_resources.as_deref().unwrap_or_default();
        if !challenged && (self.authenticated || !needs_sign_in(agent)) {
            return Ok(false);
        }
        self.auth
            .authenticate(self.client, self.target, resources)
            .await?;
        self.authenticated = true;
        Ok(true)
    }

    /// Signs Copilot in with the GitHub CLI's credential as soon as the host is reached, when the host says
    /// it still needs one, so the app does not first claim it is signed out. Only a verified local host is
    /// handed the credential; anywhere else this fails and the agent stays as the host says it is.
    pub async fn sign_in_ahead(&mut self) -> Result<()> {
        let waiting = self
            .root
            .agents
            .iter()
            .find(|a| matches!(a.provider.as_str(), "copilot" | "copilotcli") && needs_sign_in(a))
            .map(|a| a.provider.clone());
        if let Some(provider) = waiting {
            self.sign_in(&provider, false).await?;
        }
        Ok(())
    }

    /// The host asked for a sign-in although it was given one: the credential is fetched and handed over
    /// again. Until that works, Copilot is not counted as signed in.
    pub async fn sign_in_again(&mut self, resource: &str) -> Result<()> {
        ensure!(resource == "https://api.github.com", "it is not for GitHub");
        self.authenticated = false;
        let provider = self
            .root
            .agents
            .iter()
            .find(|a| matches!(a.provider.as_str(), "copilot" | "copilotcli"))
            .map(|a| a.provider.clone())
            .context("the host has no agent this client can sign in")?;
        self.sign_in(&provider, true).await?;
        Ok(())
    }

    /// Whether this client has already handed Copilot its credential on this connection.
    pub fn delegated(&self) -> bool {
        self.authenticated
    }

    /// The folder new sessions start in, as the host names it.
    pub fn directory(&self) -> Option<&str> {
        self.directory.as_deref()
    }

    pub async fn create(&mut self) -> Result<String> {
        self.create_with(None, None, None).await
    }

    /// Creates a session with another agent or in another folder than the ones this run was started with.
    pub async fn create_with(
        &mut self,
        uri: Option<String>,
        provider: Option<&str>,
        cwd: Option<&str>,
    ) -> Result<String> {
        let provider = provider.unwrap_or(&self.provider).to_string();
        let directory = match cwd {
            Some(path) => Some(directory_uri(path)?),
            None => self.directory.clone(),
        };
        let signed_in = self.sign_in(&provider, false).await?;
        let uri = match uri {
            // An address the app chose: it must be a session's and nothing else.
            Some(uri) => {
                ensure!(
                    uri.strip_prefix("ahp-session:/")
                        .is_some_and(|id| Uuid::parse_str(id).is_ok()),
                    "that is not a new session's address"
                );
                uri
            }
            None => format!("ahp-session:/{}", Uuid::new_v4()),
        };
        let mut params = json!({"channel":uri,"provider":provider});
        if let Some(dir) = &directory {
            params["workingDirectories"] = json!([dir]);
        }
        match self
            .client
            .request::<_, Value>("createSession", &params)
            .await
        {
            Err(ahp::ClientError::Rpc(rpc))
                if rpc.code == -32007
                    && matches!(provider.as_str(), "copilot" | "copilotcli")
                    && !signed_in =>
            {
                self.sign_in(&provider, true).await?;
                self.client
                    .request::<_, Value>("createSession", &params)
                    .await
                    .map_err(|e| self.auth.error("createSession", e))?;
            }
            result => {
                result.map_err(|e| self.auth.error("createSession", e))?;
            }
        }
        Ok(uri)
    }

    pub async fn select(&self, uri: &str) -> Result<Conversation> {
        let mut updates = self.client.events();
        let result = async {
            let snap = snapshot(self.client, &self.auth, uri).await?;
            let SnapshotState::Session(mut session) = snap.state else {
                bail!("host did not return a session")
            };
            let mut seq = snap.from_seq;
            // VS Code defers Copilot readiness until a draft receives its first turn.
            while matches!(
                session.lifecycle,
                SessionLifecycle::Ready | SessionLifecycle::Creating
            ) && session.default_chat.is_none()
            {
                let ev = updates
                    .recv()
                    .await
                    .context("connection lost during session creation")?;
                if ev.channel == uri
                    && let SubscriptionEvent::Action(a) = ev.event
                    && a.server_seq as i64 > seq
                {
                    ahp::apply_action_to_session(&mut session, &a.action);
                    seq = a.server_seq as i64;
                }
            }
            ensure!(
                matches!(
                    session.lifecycle,
                    SessionLifecycle::Ready | SessionLifecycle::Creating
                ),
                "session creation failed: {}",
                self.auth.safe(
                    session
                        .creation_error
                        .as_ref()
                        .map(|e| e.message.as_str())
                        .unwrap_or("host did not report a reason")
                )
            );
            let chat_uri = session
                .default_chat
                .as_ref()
                .context("session has no default chat")?;
            let snap = snapshot(self.client, &self.auth, chat_uri).await?;
            let SnapshotState::Chat(chat) = snap.state else {
                bail!("host did not return a chat")
            };
            Ok(Conversation {
                uri: uri.into(),
                session,
                session_seq: seq,
                chat,
                chat_seq: snap.from_seq,
            })
        };
        let result = tokio::time::timeout(Duration::from_secs(60), result)
            .await
            .unwrap_or_else(|_| {
                Err(anyhow::anyhow!(
                    "timed out waiting for the session to become ready"
                ))
            });
        if result.is_err() {
            let _ = self.client.unsubscribe(uri.into()).await;
        }
        result
    }

    /// Turns the conversation to another of the session's chats.
    pub async fn turn_to(&self, open: &mut Conversation, chat_uri: &str) -> Result<()> {
        if open.chat.resource == chat_uri {
            return Ok(());
        }
        let snap = snapshot(self.client, &self.auth, chat_uri).await?;
        let SnapshotState::Chat(chat) = snap.state else {
            bail!("host did not return a chat")
        };
        let old = std::mem::replace(&mut open.chat, chat);
        open.chat_seq = snap.from_seq;
        let _ = self.client.unsubscribe(old.resource.clone()).await;
        Ok(())
    }

    pub async fn send(
        &mut self,
        provider: &str,
        chat: &ChatState,
        text: &str,
        model: Option<&str>,
        attachments: Vec<Value>,
    ) -> Result<String> {
        ensure!(chat.active_turn.is_none(), "a turn is already running");
        self.sign_in(provider, false).await?;
        let id = Uuid::new_v4().to_string();
        let mut message = json!({"text":text,"origin":{"kind":"user"}});
        if let Some(model) = model {
            message["model"] = json!({"id":model});
        }
        if !attachments.is_empty() {
            message["attachments"] = json!(attachments);
        }
        self.dispatch(
            &chat.resource,
            json!({"type":"chat/turnStarted","turnId":id,
            "startedAt":jiff::Timestamp::now().to_string(),"message":message}),
        )
        .await?;
        Ok(id)
    }

    pub async fn dispatch(&self, uri: &str, action: Value) -> Result<()> {
        let action: StateAction = serde_json::from_value(action)?;
        self.client
            .dispatch(uri.into(), action)
            .await
            .map_err(|e| self.auth.error("dispatchAction", e))?;
        Ok(())
    }
}

/// What the host says about an agent: no models yet, and a resource it will not work without.
pub fn needs_sign_in(agent: &AgentInfo) -> bool {
    agent.models.is_empty()
        && agent
            .protected_resources
            .as_deref()
            .unwrap_or_default()
            .iter()
            .any(|r| r.required.unwrap_or(true))
}

pub fn directory_uri(path: &str) -> Result<String> {
    if path.starts_with("file://") {
        let url = url::Url::parse(path)?;
        ensure!(
            url.query().is_none() && url.fragment().is_none(),
            "expected a host directory"
        );
        return Ok(url.into());
    }
    // A folder the host names some other way than as a file (a remote or virtual one) goes back as it came.
    if let Some((scheme, _)) = path.split_once("://")
        && scheme.len() > 1
        && scheme
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
    {
        return Ok(url::Url::parse(path)
            .context("that folder's address is not one a host can be given")?
            .into());
    }
    // The path belongs to the host, whose operating system may differ from ours.
    let bytes = path.as_bytes();
    let normalized = if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'/' | b'\\')
    {
        format!("/{}", path.replace('\\', "/"))
    } else {
        ensure!(
            path.starts_with('/'),
            "--cwd needs an absolute path on the host"
        );
        path.into()
    };
    let mut url = url::Url::parse("file:///")?;
    url.set_path(&normalized);
    Ok(url.into())
}

async fn snapshot(client: &Client, auth: &Auth, uri: &str) -> Result<Snapshot> {
    let (result, _) = client
        .subscribe(uri.into())
        .await
        .map_err(|e| auth.error("subscribe", e))?;
    result
        .snapshot
        .context("host omitted the requested snapshot")
}

pub struct Conversation {
    pub uri: String,
    pub session: Box<SessionState>,
    pub chat: Box<ChatState>,
    session_seq: i64,
    chat_seq: i64,
}

impl Conversation {
    pub fn apply(&mut self, envelope: &ahp_types::actions::ActionEnvelope) {
        if envelope.rejection_reason.is_some() {
            return;
        }
        let seq = envelope.server_seq as i64;
        if envelope.channel == self.uri && seq > self.session_seq {
            ahp::apply_action_to_session(&mut self.session, &envelope.action);
            self.session_seq = seq;
        } else if envelope.channel == self.chat.resource && seq > self.chat_seq {
            ahp::reducers::apply_action_to_chat(&mut self.chat, &envelope.action);
            self.chat_seq = seq;
        }
    }
}

pub async fn prompt(host: &mut Host<'_>, prompt: &str) -> Result<()> {
    use std::io::{Write, stdout};
    let uri = host.create().await?;
    let mut open = host.select(&uri).await?;
    let mut ready = false;
    let id = host
        .send(&open.session.provider, &open.chat, prompt, None, vec![])
        .await?;
    let mut printed = 0;
    loop {
        let ev = tokio::time::timeout(Duration::from_secs(120), host.events.recv())
            .await
            .context("timed out waiting for the reply")?
            .context("connection lost")?;
        let SubscriptionEvent::Action(a) = ev.event else {
            continue;
        };
        if let Some(reason) = &a.rejection_reason {
            bail!("host refused the action: {}", host.auth.safe(reason));
        }
        open.apply(&a);
        if !ready && open.session.lifecycle == SessionLifecycle::Ready {
            eprintln!("Session ready: {}", host.auth.safe(&uri));
            ready = true;
        }
        if let Some(err) = &open.session.creation_error {
            bail!("session creation failed: {}", host.auth.safe(&err.message));
        }
        let completed = open.chat.turns.iter().find(|t| t.id == id);
        let parts = completed.map(|t| &t.response_parts).or_else(|| {
            open.chat
                .active_turn
                .as_ref()
                .filter(|t| t.id == id)
                .map(|t| &t.response_parts)
        });
        let Some(parts) = parts else { continue };
        let mut text = String::new();
        for p in parts {
            match p {
                ResponsePart::Markdown(p) => text.push_str(&p.content),
                ResponsePart::Error(p) => {
                    bail!("turn failed: {}", host.auth.safe(&p.error.message))
                }
                ResponsePart::ToolCall(t)
                    if matches!(t.tool_call, ToolCallState::PendingConfirmation(_)) =>
                {
                    bail!("tool approval required; the session is waiting")
                }
                _ => {}
            }
        }
        let end = if completed.is_some() {
            text.len()
        } else {
            text.rfind(char::is_whitespace).unwrap_or(0)
        };
        // A host may write a part anew, shorter or other than before: only what is whole and new is printed.
        if end > printed && text.is_char_boundary(printed) {
            print!("{}", host.auth.shown(&text[printed..end]));
            stdout().flush()?;
            printed = end;
        }
        if let Some(turn) = completed {
            ensure!(ready, "host did not report session readiness");
            ensure!(turn.state == TurnState::Complete, "turn did not complete");
            println!();
            return Ok(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folder_is_given_to_the_host_as_its_address() -> Result<()> {
        assert_eq!(
            directory_uri("/home/me/my work")?,
            "file:///home/me/my%20work"
        );
        assert_eq!(directory_uri("C:\\work\\app")?, "file:///C:/work/app");
        assert_eq!(directory_uri("file:///c%3A/work")?, "file:///c%3A/work");
        // Not a file at all: it goes back as the host named it.
        assert_eq!(
            directory_uri("vscode-remote://ssh-remote+box/home/me")?,
            "vscode-remote://ssh-remote+box/home/me"
        );
        assert!(directory_uri("work/app").is_err());
        Ok(())
    }
}
