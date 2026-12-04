//! Establish one authenticated WebSocket. Never include the request URI in diagnostics.
use crate::discovery::{Endpoint, Entry};
use ahp::{Client, ClientConfig, Transport, TransportError, TransportMessage};
use ahp_ws::{WebSocketTransport, WebSocketTransportError};
use anyhow::{Result, anyhow, ensure};
use futures_util::{SinkExt, StreamExt};
use std::io::ErrorKind;
use std::net::IpAddr;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_tungstenite::{
    WebSocketStream, client_async, connect_async,
    tungstenite::{Error as WsError, Message, client::IntoClientRequest, http::HeaderValue},
};
use url::Url;

pub struct Target {
    pub(crate) address: String,
    pub(crate) socket: Option<String>,
    pub(crate) registry_pid: Option<u32>,
    pub advertised_version: Option<String>,
    /// A dev tunnel access token, sent as a header so the tunnel lets the connection through.
    pub(crate) tunnel_token: Option<String>,
    /// The process at the other end of a local socket, once connected, where the system can say.
    pub(crate) peer: std::sync::OnceLock<u32>,
}

impl Target {
    pub fn address(address: &str) -> Result<Self> {
        let url = Url::parse(address).map_err(|_| anyhow!("invalid WebSocket address"))?;
        ensure!(
            matches!(url.scheme(), "ws" | "wss") && url.host().is_some(),
            "expected a ws:// or wss:// address"
        );
        ensure!(
            url.username().is_empty() && url.password().is_none() && url.fragment().is_none(),
            "WebSocket addresses must omit user information and fragments"
        );
        Ok(Self {
            // As the URL standard writes it, not as it was typed: `ws://host:1?tkn=…`, which is how the host
            // prints its own address, has no path, and sent as it stands the host answers HTTP 400.
            address: url.into(),
            socket: None,
            registry_pid: None,
            advertised_version: None,
            tunnel_token: None,
            peer: Default::default(),
        })
    }

    /// Whether the host's token and everything said would cross a network unencrypted: `ws://` to a machine
    /// other than this one.
    pub fn in_the_clear(&self) -> bool {
        self.socket.is_none()
            && Url::parse(&self.address).is_ok_and(|url| {
                url.scheme() == "ws"
                    && !matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
            })
    }

    pub fn from_entry(entry: Entry) -> Result<Self> {
        let mut url = Url::parse("ws://localhost/")?;
        let socket = match entry.endpoint {
            Endpoint::Socket { path } => Some(path),
            Endpoint::Tcp { host, port } => {
                if let Ok(ip) = host.parse::<IpAddr>() {
                    url.set_ip_host(ip)
                        .map_err(|_| anyhow!("invalid endpoint IP address"))?;
                } else {
                    let host = url::Host::parse(&host)
                        .map_err(|_| anyhow!("invalid endpoint hostname"))?;
                    url.set_host(Some(&host.to_string()))
                        .map_err(|_| anyhow!("invalid endpoint hostname"))?;
                }
                url.set_port(Some(port))
                    .map_err(|_| anyhow!("invalid endpoint port"))?;
                None
            }
        };
        if !entry.connection_token.is_empty() {
            url.query_pairs_mut()
                .append_pair("tkn", &entry.connection_token);
        }
        Ok(Self {
            address: url.into(),
            socket,
            registry_pid: Some(entry.pid),
            advertised_version: Some(entry.protocol_version),
            tunnel_token: None,
            peer: Default::default(),
        })
    }

    /// Adds the access token of the dev tunnel the address goes through.
    pub fn through_tunnel(mut self, token: Option<String>) -> Result<Self> {
        let token = token
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty());
        if let Some(token) = &token {
            let url =
                Url::parse(&self.address).map_err(|_| anyhow!("invalid WebSocket address"))?;
            ensure!(
                self.socket.is_none() && url.scheme() == "wss",
                "a tunnel access token is only sent over wss://"
            );
            ensure!(
                token.bytes().all(|b| b.is_ascii_graphic()),
                "the tunnel access token has characters a header cannot carry"
            );
        }
        self.tunnel_token = token;
        Ok(self)
    }

    /// The host's name, how it is reached, and what kind of host it is, in words for the interface.
    pub fn describe(&self) -> (String, String, String) {
        if self.registry_pid.is_some() {
            let kind = if self.socket.is_some() {
                "Editor host"
            } else {
                "Standalone host"
            };
            return ("This computer".into(), "Local".into(), kind.into());
        }
        let url = Url::parse(&self.address).expect("validated address");
        let host = url.host_str().unwrap_or("host").to_string();
        let local = matches!(host.as_str(), "127.0.0.1" | "[::1]" | "localhost");
        let via = if host.ends_with(".devtunnels.ms") {
            "Dev tunnel"
        } else if local {
            "Forwarded port"
        } else if url.scheme() == "wss" {
            "Secure WebSocket"
        } else {
            "WebSocket"
        };
        // A tunnel's address starts with its name, and that is the part a person recognises.
        let name = if host.ends_with(".devtunnels.ms") {
            host.split('.').next().unwrap_or(&host).to_string()
        } else if local {
            format!("localhost:{}", url.port_or_known_default().unwrap_or(80))
        } else {
            host
        };
        (name, via.into(), "Remote host".into())
    }

    pub fn query_secrets(&self) -> Vec<String> {
        let Ok(url) = Url::parse(&self.address) else {
            return vec![];
        };
        url.query_pairs()
            .filter(|(name, value)| {
                matches!(name.as_ref(), "tkn" | "token" | "access_token") && !value.is_empty()
            })
            .map(|(_, value)| value.into_owned())
            .chain(self.tunnel_token.clone())
            .collect()
    }

    pub async fn connect(&self) -> Result<Client> {
        if let Some(path) = &self.socket {
            #[cfg(unix)]
            let stream = tokio::net::UnixStream::connect(path).await?;
            // Who really answered on this socket: a credential is only handed to that very process.
            #[cfg(target_os = "macos")]
            if let Ok(pid) =
                nix::sys::socket::getsockopt(&stream, nix::sys::socket::sockopt::LocalPeerPid)
                && let Ok(pid) = u32::try_from(pid)
            {
                let _ = self.peer.set(pid);
            }
            #[cfg(windows)]
            let stream = tokio::net::windows::named_pipe::ClientOptions::new().open(path)?;
            let (ws, _) = client_async(self.address.as_str(), stream)
                .await
                .map_err(handshake_error)?;
            open(SocketTransport(ws)).await
        } else if let Some(token) = &self.tunnel_token {
            // Dev tunnels let a request through, and skip their warning page, when it carries this header.
            let mut request = self
                .address
                .as_str()
                .into_client_request()
                .map_err(|_| anyhow!("invalid WebSocket address"))?;
            request.headers_mut().insert(
                "X-Tunnel-Authorization",
                HeaderValue::from_str(&format!("tunnel {token}"))
                    .map_err(|_| anyhow!("the tunnel access token cannot be sent as a header"))?,
            );
            let (stream, _) = connect_async(request).await.map_err(handshake_error)?;
            open(WebSocketTransport::from_stream(stream)).await
        } else {
            let transport = WebSocketTransport::connect(&self.address)
                .await
                .map_err(|error| match error {
                    WebSocketTransportError::WebSocket(e) => handshake_error(e),
                    _ => anyhow!("invalid WebSocket address"),
                })?;
            open(transport).await
        }
    }
}

async fn open(transport: impl Transport) -> Result<Client> {
    // Events queue while the loop waits on the host for something else, and what does not fit is lost
    // for good: room for a long streamed answer, where the default holds 256.
    let config = ClientConfig {
        subscription_buffer: 16_384,
        ..ClientConfig::default()
    };
    Client::connect(transport, config)
        .await
        .map_err(|_| anyhow!("could not establish the AHP connection"))
}

fn handshake_error(error: WsError) -> anyhow::Error {
    match error {
        WsError::Http(response) if response.status().as_u16() == 403 => {
            anyhow!("the host refused the connection token (HTTP 403)")
        }
        WsError::Http(response) if response.status().as_u16() == 401 => {
            anyhow!(
                "the tunnel refused the connection: its access token is missing, wrong or expired (HTTP 401)"
            )
        }
        WsError::Http(response) => anyhow!(
            "WebSocket handshake refused (HTTP {})",
            response.status().as_u16()
        ),
        WsError::Io(e) if e.kind() == ErrorKind::ConnectionRefused => {
            anyhow!("connection refused by the host")
        }
        WsError::Io(e) => anyhow!("WebSocket connection failed ({})", e.kind()),
        WsError::Tls(_) => anyhow!("WebSocket TLS handshake failed"),
        _ => anyhow!("invalid WebSocket handshake"),
    }
}

// ahp-ws 1.1 accepts only TCP/TLS streams. Local editor endpoints use OS IPC.
struct SocketTransport<S>(WebSocketStream<S>);

impl<S: AsyncRead + AsyncWrite + Send + Unpin + 'static> Transport for SocketTransport<S> {
    async fn send(&mut self, message: TransportMessage) -> Result<(), TransportError> {
        let frame = match message {
            TransportMessage::Parsed(value) => Message::Text(
                serde_json::to_string(&value)
                    .map_err(|_| TransportError::Protocol("invalid AHP message".into()))?
                    .into(),
            ),
            TransportMessage::Text(text) => Message::Text(text.into()),
            TransportMessage::Binary(bytes) => Message::Binary(bytes.into()),
        };
        self.0
            .send(frame)
            .await
            .map_err(|_| TransportError::Io("socket write failed".into()))
    }

    async fn recv(&mut self) -> Result<Option<TransportMessage>, TransportError> {
        while let Some(frame) = self.0.next().await {
            match frame.map_err(|_| TransportError::Io("socket read failed".into()))? {
                Message::Text(text) => return Ok(Some(TransportMessage::Text(text.to_string()))),
                Message::Binary(bytes) => return Ok(Some(TransportMessage::Binary(bytes.into()))),
                Message::Close(_) => break,
                _ => continue,
            }
        }
        Ok(None)
    }

    async fn close(&mut self) -> Result<(), TransportError> {
        self.0
            .close(None)
            .await
            .map_err(|_| TransportError::Io("socket close failed".into()))
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use tokio::net::UnixListener;
    use tokio_tungstenite::{
        accept_hdr_async,
        tungstenite::handshake::server::{Request, Response},
    };

    #[test]
    fn only_ws_to_another_machine_is_in_the_clear() -> Result<()> {
        for (address, clear) in [
            ("ws://127.0.0.1:1/?tkn=x", false),
            ("ws://localhost:1/?tkn=x", false),
            ("ws://[::1]:1/?tkn=x", false),
            ("wss://example.devtunnels.ms/?tkn=x", false),
            ("ws://192.168.1.20:1/?tkn=x", true),
            ("ws://build-box:1/?tkn=x", true),
        ] {
            assert_eq!(Target::address(address)?.in_the_clear(), clear, "{address}");
        }
        Ok(())
    }

    #[tokio::test]
    async fn socket_upgrade_carries_the_encoded_token() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("host.sock");
        let listener = UnixListener::bind(&path)?;
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            #[allow(clippy::result_large_err)]
            let verify = |req: &Request, response: Response| {
                assert_eq!(req.uri().query(), Some("tkn=fixture%26value"));
                Ok(response)
            };
            let mut ws = accept_hdr_async(stream, verify).await.unwrap();
            while let Some(Ok(message)) = ws.next().await {
                if message.is_close() {
                    break;
                }
            }
        });
        let entry = serde_json::from_value(serde_json::json!({"schemaVersion":2,"type":"editor",
            "pid":1,"instanceId":"fixture","protocolVersion":"1.0.0","connectionToken":"fixture&value",
            "endpoint":{"type":"socket","path":path}}))?;
        Target::from_entry(entry)?.connect().await?.shutdown().await;
        server.await?;
        Ok(())
    }
}
