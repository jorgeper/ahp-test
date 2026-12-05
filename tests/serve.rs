//! `--serve` end to end through the executable: a scripted host on one side, the app's lines on the other.
use anyhow::Result;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Write},
    process::{Command, Stdio},
    sync::mpsc,
    time::Duration,
};
use tokio::net::TcpListener;
use tokio_tungstenite::{accept_async, tungstenite::Message};

const SESSION: &str = "ahp-session:/fixture";
const CHAT: &str = "ahp-chat:/fixture";

fn copilot(models: Value) -> Value {
    json!([{"provider":"copilotcli","displayName":"Copilot","description":"","models":models,
        "protectedResources":[{"resource":"https://api.github.com","resource_name":"GitHub",
            "authorization_servers":["https://github.com/login/oauth"],"required":true}]}])
}

/// The host's side: answers what the client asks, and plays one short answer when a turn is started. It
/// returns the actions dispatched to it, and each sign-in it was sent as `{"authenticate": resource}`.
async fn host(listener: TcpListener, agents: Value) -> Result<Vec<Value>> {
    let (stream, _) = listener.accept().await?;
    let mut socket = accept_async(stream).await?;
    let mut dispatched = Vec::new();
    let mut seq = 0;
    let mut asking = Value::Null;
    while let Some(frame) = socket.next().await {
        // The core may leave without a goodbye; either way it is done.
        let Ok(frame) = frame else { break };
        if frame.is_close() {
            break;
        }
        let request: Value = serde_json::from_str(frame.to_text()?)?;
        let channel = request["params"]["channel"].as_str().unwrap_or_default();
        let mut out = Vec::new();
        match request["method"].as_str().unwrap_or_default() {
            "initialize" => out.push(json!({"id":request["id"],"result":
                {"protocolVersion":"1.0.0","serverSeq":0,"snapshots":[],"defaultDirectory":"file:///c%3A/work"}})),
            "subscribe" => {
                let state = match channel {
                    "ahp-root://" => json!({"agents":agents}),
                    SESSION => json!({"provider":"copilotcli","title":"A session","status":33,"lifecycle":"ready",
                        "activeClients":[],"chats":[],"defaultChat":CHAT}),
                    _ => json!({"resource":CHAT,"title":"","status":33,"modifiedAt":"2026-12-01T00:00:00Z","turns":[]}),
                };
                out.push(json!({"id":request["id"],"result":{"snapshot":{"resource":channel,"state":state,"fromSeq":seq}}}));
            }
            "listSessions" => out.push(json!({"id":request["id"],"result":{"items":[{"resource":SESSION,
                "provider":"copilotcli","title":"A session","status":33,"createdAt":"2026-12-01T00:00:00Z",
                "modifiedAt":"2026-12-01T00:00:00Z","workingDirectories":["file:///c%3A/work"]}]}})),
            "dispatchAction" => {
                let action = request["params"]["action"].clone();
                dispatched.push(action.clone());
                // A turn that says "ask" is answered with a question, and ends once that is answered.
                if action["type"] == "chat/turnStarted" && action["message"]["text"] == "ask" {
                    asking = action["turnId"].clone();
                    for action in [
                        action,
                        json!({"type":"chat/inputRequested","request":{"id":"r1","message":"Which?","questions":[
                            {"kind":"single-select","id":"area","message":"Area","options":[{"id":"x","label":"X"}]},
                            {"kind":"text","id":"details","message":"Details"}]}}),
                    ] {
                        seq += 1;
                        out.push(json!({"method":"action","params":{"channel":CHAT,"serverSeq":seq,"action":action}}));
                    }
                } else if action["type"] == "chat/inputCompleted" {
                    for action in [
                        action,
                        json!({"type":"chat/turnComplete","turnId":asking,"duration":10}),
                    ] {
                        seq += 1;
                        out.push(json!({"method":"action","params":{"channel":CHAT,"serverSeq":seq,"action":action}}));
                    }
                } else if action["type"] == "chat/turnStarted" {
                    let turn = action["turnId"].clone();
                    for action in [
                        action,
                        json!({"type":"chat/responsePart","turnId":turn,"part":{"kind":"markdown","id":"p","content":"po"}}),
                        json!({"type":"chat/delta","turnId":turn,"partId":"p","content":"ng"}),
                        json!({"type":"chat/turnComplete","turnId":turn,"duration":1500}),
                    ] {
                        seq += 1;
                        out.push(json!({"method":"action","params":{"channel":CHAT,"serverSeq":seq,"action":action}}));
                    }
                }
            }
            "authenticate" => {
                dispatched.push(json!({"authenticate":request["params"]["resource"]}));
                out.push(json!({"id":request["id"],"result":{}}));
            }
            _ => {}
        }
        for mut message in out {
            message["jsonrpc"] = json!("2.0");
            socket.send(Message::text(message.to_string())).await?;
        }
    }
    Ok(dispatched)
}

// The test waits on the core's lines without yielding, so the host needs a thread of its own.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_app_lists_opens_and_sends_through_the_core() -> Result<()> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    // No slash before the question mark: this is how the host prints its own address.
    let address = format!("ws://{}?tkn=fixture-token", listener.local_addr()?);
    let host = tokio::spawn(host(
        listener,
        copilot(json!([{"id":"m1","provider":"copilotcli","name":"Model One"}])),
    ));

    let mut child = Command::new(env!("CARGO_BIN_EXE_ahp-core"))
        .arg("--serve")
        .env("AHP_ADDRESS", &address)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut stdin = child.stdin.take().unwrap();
    let (tx, lines) = mpsc::channel::<Value>();
    let stdout = child.stdout.take().unwrap();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let _ = tx.send(serde_json::from_str(&line).expect("every line is one JSON message"));
        }
    });
    // The next message of a kind; others before it are passed over.
    let next = |kind: &str| -> Value {
        loop {
            let message = lines
                .recv_timeout(Duration::from_secs(10))
                .unwrap_or_else(|_| panic!("no {kind} message came"));
            if message["type"] == kind {
                return message;
            }
        }
    };
    let mut say = |message: Value| writeln!(stdin, "{message}").unwrap();

    let first = next("host");
    assert_eq!(first["host"]["connected"], true);
    assert_eq!(first["host"]["via"], "Forwarded port");
    assert_eq!(first["agents"][0]["models"][0]["name"], "Model One");
    assert_eq!(first["folders"], json!(["c:\\work"]));
    let rows = next("sessions");
    assert_eq!(rows["sessions"][0]["id"], SESSION);
    assert_eq!(rows["sessions"][0]["status"], "idle");
    assert_eq!(rows["sessions"][0]["cwd"], "c:\\work");

    say(json!({"type":"select","session":SESSION}));
    let chat = loop {
        let chat = next("chat");
        if chat["session"] == SESSION {
            break chat;
        }
    };
    assert_eq!(chat["turns"], json!([]));

    say(json!({"type":"send","session":SESSION,"text":"ping","model":"m1"}));
    let last = loop {
        let turn = next("turn");
        assert_eq!(turn["turn"]["prompt"], "ping");
        if turn["turn"]["state"] == "complete" {
            break turn;
        }
    };
    assert_eq!(
        last["turn"]["parts"],
        json!([{"kind":"markdown","text":"pong"}])
    );
    assert_eq!(last["turn"]["seconds"], 1.5);
    assert_eq!(last["turn"]["model"], "m1");

    say(json!({"type":"confirm","session":SESSION,"tool":"none","yes":true}));
    assert_eq!(
        next("notice")["text"],
        "this is no longer waiting for an answer"
    );
    say(json!({"type":"dance"}));
    assert_eq!(next("notice")["tone"], "error");

    // The agent asks something: it is drawn as a question, and the answer goes back in the protocol's shape.
    say(json!({"type":"send","session":SESSION,"text":"ask"}));
    let asked = loop {
        let turn = next("turn");
        if turn["turn"]["parts"][0]["kind"] == "ask" {
            break turn;
        }
    };
    assert_eq!(asked["turn"]["parts"][0]["state"], "waiting");
    assert_eq!(asked["turn"]["parts"][0]["questions"][1]["kind"], "text");
    say(
        json!({"type":"answer","session":SESSION,"request":"r1","answers":{"area":"x","details":"hello"}}),
    );
    let answered = loop {
        let turn = next("turn");
        if turn["turn"]["state"] == "complete" {
            break turn;
        }
    };
    assert_eq!(answered["turn"]["parts"][0]["state"], "answered");
    assert_eq!(answered["turn"]["parts"][0]["questions"][0]["answer"], "X");
    say(json!({"type":"answer","session":SESSION,"request":"r1"}));
    assert_eq!(
        next("notice")["text"],
        "this is no longer waiting for an answer"
    );

    // Closing the app's end is how the app says it is done.
    drop(say);
    drop(stdin);
    let status = tokio::task::spawn_blocking(move || child.wait()).await??;
    assert!(status.success());
    let dispatched = host.await??;
    assert_eq!(dispatched.len(), 3);
    assert_eq!(
        dispatched[2],
        json!({"type":"chat/inputCompleted","requestId":"r1","response":"accept","answers":{
            "area":{"state":"submitted","value":{"kind":"selected","value":"x"}},
            "details":{"state":"submitted","value":{"kind":"text","value":"hello"}}}})
    );
    assert_eq!(dispatched[0]["message"]["text"], "ping");
    assert_eq!(dispatched[0]["message"]["model"]["id"], "m1");
    Ok(())
}

// Copilot waits for a sign-in, but a host at a typed address is never handed the GitHub CLI's credential:
// the core says why at once, and the agent stays signed out.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_host_at_a_typed_address_is_not_signed_in_from_here() -> Result<()> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let address = format!("ws://{}/?tkn=fixture-token", listener.local_addr()?);
    let host = tokio::spawn(host(listener, copilot(json!([]))));
    let mut child = Command::new(env!("CARGO_BIN_EXE_ahp-core"))
        .arg("--serve")
        .env("AHP_ADDRESS", &address)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let stdin = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut next = || -> Value { serde_json::from_str(&lines.next().unwrap().unwrap()).unwrap() };

    let notice = next();
    assert_eq!(notice["type"], "notice");
    assert!(
        notice["text"]
            .as_str()
            .unwrap()
            .starts_with("Copilot could not be signed in from here")
    );
    let first = next();
    assert_eq!(first["type"], "host");
    assert_eq!(first["agents"][0]["signedIn"], false);

    drop(stdin);
    let status = tokio::task::spawn_blocking(move || child.wait()).await??;
    assert!(status.success());
    assert_eq!(host.await??, Vec::<Value>::new());
    Ok(())
}

#[test]
fn a_host_that_cannot_be_reached_is_said_in_one_last_line() -> Result<()> {
    let output = Command::new(env!("CARGO_BIN_EXE_ahp-core"))
        .arg("--serve")
        .env("AHP_ADDRESS", "ws://127.0.0.1:1/?tkn=fixture-token")
        .stdin(Stdio::null())
        .output()?;
    assert_eq!(output.status.code(), Some(1));
    let line: Value = serde_json::from_slice(&output.stdout)?;
    assert_eq!(line["type"], "down");
    assert!(!line["text"].as_str().unwrap().contains("fixture-token"));
    Ok(())
}
