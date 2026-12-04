use crate::connect::Target;
use ahp::{Client, ClientError};
use ahp_types::{ROOT_RESOURCE_URI, SUPPORTED_PROTOCOL_VERSIONS, commands::ListSessionsParams};
use anyhow::{Context, Result, anyhow, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;

pub(crate) fn failure(method: &str, err: ClientError) -> anyhow::Error {
    match err {
        ClientError::Rpc(rpc) if rpc.code == -32007 => {
            anyhow!("{method}: host requires sign-in (AHP -32007)")
        }
        ClientError::Rpc(rpc) => anyhow!("{method}: host rejected the request (AHP {})", rpc.code),
        ClientError::Deserialization(_) => anyhow!("{method}: unexpected response format"),
        ClientError::Cancelled => anyhow!("{method}: request timed out or was cancelled"),
        _ => anyhow!("{method}: lost the connection to the host"),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Page {
    items: Vec<Value>,
    next_cursor: Option<String>,
}

pub async fn read(client: &Client, target: &Target) -> Result<Value> {
    let versions = SUPPORTED_PROTOCOL_VERSIONS
        .iter()
        .copied()
        .map(String::from)
        .collect();
    let init = client
        .initialize(
            format!("ahp-core-{}", uuid::Uuid::new_v4()),
            versions,
            vec![],
        )
        .await
        .map_err(|e| failure("initialize", e))?;
    ensure!(
        SUPPORTED_PROTOCOL_VERSIONS.contains(&init.protocol_version.as_str()),
        "host selected an unsupported protocol version"
    );
    let mut subscription: Value = client
        .request("subscribe", json!({"channel": ROOT_RESOURCE_URI}))
        .await
        .map_err(|e| failure("subscribe", e))?;
    let root = subscription
        .pointer_mut("/snapshot/state")
        .context("host omitted the root snapshot")?
        .take();
    let sessions = list_sessions(client).await?;
    let mut dump = json!({
        "protocol": {"advertised":target.advertised_version, "offered":SUPPORTED_PROTOCOL_VERSIONS,
            "negotiated":init.protocol_version}, "root":root, "sessions":sessions
    });
    redact(&mut dump, &target.query_secrets());
    Ok(dump)
}

pub async fn list_sessions(client: &Client) -> Result<Vec<Value>> {
    let mut sessions = Vec::new();
    let mut cursor = None;
    let mut seen = HashSet::new();
    loop {
        let page: Page = client
            .request(
                "listSessions",
                ListSessionsParams {
                    channel: ROOT_RESOURCE_URI.into(),
                    limit: None,
                    cursor,
                    meta: None,
                },
            )
            .await
            .map_err(|e| failure("listSessions", e))?;
        sessions.extend(page.items);
        let Some(next) = page.next_cursor else { break };
        ensure!(
            seen.insert(next.clone()),
            "host repeated a session list cursor"
        );
        cursor = Some(next);
    }
    Ok(sessions)
}

// Extension metadata can contain credentials. Never echo handshake credentials,
// credential fields, or credential-bearing URLs supplied by the host.
fn redact(value: &mut Value, secrets: &[String]) {
    match value {
        Value::Object(obj) => {
            for (mut key, mut value) in std::mem::take(obj) {
                let field = key.to_ascii_lowercase().replace(['-', '_'], "");
                if field.ends_with("token")
                    || field.ends_with("secret")
                    || field.ends_with("password")
                    || field.ends_with("cookie")
                    || matches!(field.as_str(), "tokens" | "accesstokens" | "refreshtokens")
                    || matches!(
                        field.as_str(),
                        "authorization"
                            | "password"
                            | "clientsecret"
                            | "apikey"
                            | "credential"
                            | "credentials"
                            | "privatekey"
                            | "passphrase"
                    )
                {
                    value = json!("[redacted]");
                } else {
                    redact(&mut value, secrets);
                }
                redact_string(&mut key, secrets);
                obj.insert(key, value);
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|item| redact(item, secrets)),
        Value::String(s) => redact_string(s, secrets),
        _ => {}
    }
}

pub(crate) fn redact_string(s: &mut String, secrets: &[String]) {
    let lower = s.to_ascii_lowercase();
    if [
        "tkn=",
        "access_token=",
        "bearer ",
        "gho_",
        "ghp_",
        "ghu_",
        "ghs_",
        "ghr_",
        "github_pat_",
    ]
    .iter()
    .any(|p| lower.contains(p))
    {
        *s = "[redacted]".into();
    } else {
        for secret in secrets {
            *s = s.replace(secret, "[redacted]");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn redacts_credentials_in_nested_metadata_and_strings() {
        let mut output = json!({"_meta":[{"access_token":"fiction","link":"ws://host/?tkn=fiction",
            "note":"value is fiction","maxInputTokens":42,"fiction":"hidden key"}]});
        redact(&mut output, &["fiction".into()]);
        assert!(!output.to_string().contains("fiction"));
        assert_eq!(output["_meta"][0]["maxInputTokens"], 42);
        let mut output = json!({"clientSecret":"fiction","Set-Cookie":"fiction","private_key":"fiction",
            "dbPassword":"fiction","secretsCount":3});
        redact(&mut output, &[]);
        assert!(!output.to_string().contains("fiction"));
        assert_eq!(output["secretsCount"], 3);
    }
}
