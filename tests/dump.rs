//! The manual smoke test uses a fresh host. Exercise populated pages through the executable.
use anyhow::Result;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::process::Command;
use tokio::net::TcpListener;
use tokio_tungstenite::{accept_async, tungstenite::Message};

#[tokio::test]
async fn dump_preserves_the_root_and_collects_every_page() -> Result<()> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let address = format!("ws://{}/", listener.local_addr()?);
    let child = tokio::task::spawn_blocking(move || {
        Command::new(env!("CARGO_BIN_EXE_ahp-core"))
            .args(["--dump", "--address", &address])
            .output()
    });
    let (stream, _) = listener.accept().await?;
    let mut socket = accept_async(stream).await?;
    let root = json!({"agents":[{"provider":"copilotcli"}],"_meta":{"example.feature":42}});
    for method in ["initialize", "subscribe", "listSessions", "listSessions"] {
        let frame = socket.next().await.expect("client closed early")?;
        let request: Value = serde_json::from_str(frame.to_text()?)?;
        assert_eq!(request["method"], method);
        assert_eq!(request["params"]["channel"], "ahp-root://");
        let reply = match method {
            "initialize" => json!({"protocolVersion":"1.0.0","serverSeq":0,"snapshots":[]}),
            "subscribe" => json!({"snapshot":{"resource":"ahp-root://","state":root,"fromSeq":0}}),
            _ if request["params"]["cursor"].is_null() => {
                json!({"items":[{"title":"first"}],"nextCursor":"page2"})
            }
            _ => {
                assert_eq!(request["params"]["cursor"], "page2");
                json!({"items":[{"title":"second"}]})
            }
        };
        socket
            .send(Message::text(
                json!({"jsonrpc":"2.0","id":request["id"],"result":reply}).to_string(),
            ))
            .await?;
    }
    let output = child.await??;
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let dump: Value = serde_json::from_slice(&output.stdout)?;
    assert_eq!(dump["root"], root);
    assert_eq!(
        dump["sessions"],
        json!([{"title":"first"},{"title":"second"}])
    );
    Ok(())
}
