//! Delegate the existing GitHub CLI sign-in only to a verified local VS Code host.
use crate::{connect::Target, dump::redact_string};
use ahp::{Client, ClientError};
use ahp_types::{ROOT_RESOURCE_URI, state::ProtectedResourceMetadata};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::process::{Command, Stdio};

pub struct Auth {
    secrets: Vec<String>,
}

impl Auth {
    pub fn new(target: &Target) -> Self {
        Self {
            secrets: target.query_secrets(),
        }
    }

    pub fn safe(&self, text: &str) -> String {
        let mut text = text.to_string();
        redact_string(&mut text, &self.secrets);
        text.retain(|c| !c.is_control() || matches!(c, '\n' | '\t'));
        text
    }

    /// Text for the person's own screen. Only the credentials this client holds are masked: an answer may
    /// well talk about tokens, and `safe`, which is for logs, would blank all of it.
    pub fn shown(&self, text: &str) -> String {
        let mut text = text.to_string();
        for secret in &self.secrets {
            text = text.replace(secret, "[redacted]");
        }
        text.retain(|c| !c.is_control() || matches!(c, '\n' | '\t'));
        text
    }

    /// What a terminal prints, for the person's own screen: the credentials this client holds are masked,
    /// and the rest is left as it is, since a terminal is drawn by its control characters.
    pub fn printed(&self, text: &str) -> String {
        let mut text = text.to_string();
        for secret in &self.secrets {
            text = text.replace(secret, "[redacted]");
        }
        text
    }

    pub fn error(&self, method: &str, err: ClientError) -> anyhow::Error {
        if let ClientError::Rpc(rpc) = err {
            anyhow::anyhow!("{method}: {} (AHP {})", self.safe(&rpc.message), rpc.code)
        } else {
            crate::dump::failure(method, err)
        }
    }

    pub async fn authenticate(
        &mut self,
        client: &Client,
        target: &Target,
        resources: &[ProtectedResourceMetadata],
    ) -> Result<()> {
        let resource = resources
            .iter()
            .find(|r| {
                r.resource == "https://api.github.com"
                    && r.authorization_servers.as_ref().is_some_and(|servers| {
                        servers
                            .iter()
                            .any(|s| s == "https://github.com/login/oauth")
                    })
            })
            .context("Copilot did not advertise its GitHub authentication resource")?;
        // The checks and the GitHub CLI are other programs. They run off the loop, which goes on drawing and
        // listening, and are not waited for longer than this.
        let recipient = Recipient {
            pid: target.registry_pid,
            peer: target.peer.get().copied(),
            socket: target.socket.clone(),
            address: target.address.clone(),
        };
        let token = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            tokio::task::spawn_blocking(move || credential(&recipient)),
        )
        .await
        .map_err(|_| anyhow::anyhow!("the GitHub CLI or the check of the host took too long"))?
        .context("the sign-in could not be run")??;
        let token = token.as_str();
        self.secrets.push(token.into());
        let _: Value = client
            .request(
                "authenticate",
                json!({"channel": ROOT_RESOURCE_URI,
            "resource":resource.resource, "token": token}),
            )
            .await
            .map_err(|e| self.error("authenticate", e))?;
        Ok(())
    }
}

/// What of a target the check of its recipient needs, to take along to another thread.
struct Recipient {
    pid: Option<u32>,
    /// The process this client is in fact connected to, over a local socket.
    peer: Option<u32>,
    socket: Option<String>,
    address: String,
}

/// The GitHub CLI's credential, once the host is known to be the one it may go to.
fn credential(recipient: &Recipient) -> Result<String> {
    verify_recipient(recipient)?;
    let output = Command::new("gh")
        .args(["auth", "token", "--hostname", "github.com"])
        .env_remove("GH_DEBUG")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .context("GitHub CLI is required for Copilot sign-in")?;
    ensure!(
        output.status.success(),
        "sign in with gh auth login --hostname github.com first"
    );
    std::str::from_utf8(&output.stdout)
        .ok()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .context("GitHub CLI returned no credential")
}

// Registry files and initialize responses are claims made by the endpoint.
// Before forwarding an ambient credential, independently bind the socket to
// the local VS Code executable. Explicit addresses can use host-side sign-in.
#[cfg(target_os = "macos")]
fn verify_recipient(target: &Recipient) -> Result<()> {
    use std::path::Path;
    let Some(pid) = target.pid else {
        bail!("use local host discovery for GitHub sign-in, or sign in on the host")
    };
    // The registry names a process; the socket was answered by one. They must be the same, or what is
    // checked below is not what the credential would go to.
    ensure!(
        target.socket.is_none() || target.peer == Some(pid),
        "the registered host is not the process that answered on its socket"
    );
    let pid = pid.to_string();
    let exe = Command::new("/bin/ps")
        .args(["-p", &pid, "-o", "comm="])
        .output()?;
    let exe = std::str::from_utf8(&exe.stdout)?.trim();
    let name = Path::new(exe)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    ensure!(
        matches!(
            name,
            "code-tunnel"
                | "code-tunnel-insiders"
                | "Code Helper"
                | "Code - Insiders Helper"
                | "Code Helper (Plugin)"
                | "Code - Insiders Helper (Plugin)"
        ),
        "the registered process is not a VS Code host"
    );
    ensure!(
        Command::new("/usr/bin/codesign")
            .args([
                "--verify",
                "-R=anchor apple generic and certificate leaf[subject.OU] = \"UBF8T346G9\"",
                exe
            ])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()?
            .success(),
        "could not verify Microsoft's signature on the host"
    );
    let mut command = Command::new("/usr/sbin/lsof");
    command.args(["-nP", "-a", "-p", &pid, "-Fn"]);
    let endpoint = if let Some(path) = &target.socket {
        command.arg("-U");
        path.clone()
    } else {
        let url = url::Url::parse(&target.address)?;
        let host = url.host_str().unwrap_or("");
        ensure!(
            matches!(host, "127.0.0.1" | "[::1]"),
            "GitHub sign-in needs a verified loopback endpoint"
        );
        command.args(["-iTCP", "-sTCP:LISTEN"]);
        format!(
            "{host}:{}",
            url.port_or_known_default()
                .context("missing endpoint port")?
        )
    };
    let files = command.stderr(Stdio::null()).output()?;
    ensure!(
        files.status.success()
            && String::from_utf8_lossy(&files.stdout)
                .lines()
                .any(|l| l.strip_prefix('n') == Some(endpoint.as_str())),
        "the signed VS Code process does not own this endpoint"
    );
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn verify_recipient(_target: &Recipient) -> Result<()> {
    bail!(
        "sign in to Copilot on this host first; local credential delegation currently verifies macOS hosts"
    )
}
