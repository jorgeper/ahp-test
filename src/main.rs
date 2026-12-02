//! Local Agent Host Protocol client.
mod auth;
mod connect;
mod discovery;
mod dump;
mod session;

use anyhow::{Result, ensure};
use clap::Parser;
use std::io::{self, Write};
use std::time::Duration;

#[derive(Parser)]
#[command(version, about = "Inspect a VS Code agent host over AHP")]
struct Args {
    /// Print the root snapshot and full session catalog as JSON.
    #[arg(long)]
    dump: bool,
    /// Create a session, send one prompt and stream its reply.
    #[arg(long, conflicts_with = "dump")]
    prompt: Option<String>,
    /// Provider used for new sessions.
    #[arg(long, default_value = "copilot")]
    provider: String,
    /// Absolute working directory on the host.
    #[arg(long)]
    cwd: Option<String>,
    /// Connect to an explicit WebSocket address, including its query string.
    #[arg(long, value_name = "WS_URL")]
    address: Option<String>,
}

#[tokio::main]
async fn main() -> Result<()> {
    let args = Args::parse();
    ensure!(args.dump || args.prompt.is_some(), "use --dump or --prompt");
    let target = match args.address {
        Some(address) => connect::Target::address(&address)?,
        None => connect::Target::from_entry(discovery::choose(discovery::find()?)?)?,
    };
    let client = tokio::time::timeout(Duration::from_secs(10), target.connect())
        .await
        .map_err(|_| anyhow::anyhow!("timed out connecting to the agent host"))??;
    if let Some(prompt) = args.prompt {
        let result = async {
            let mut host =
                session::Host::open(&client, &target, &args.provider, args.cwd.as_deref()).await?;
            session::prompt(&mut host, &prompt).await
        }
        .await;
        client.shutdown().await;
        return result;
    }
    let result = dump::read(&client, &target).await;
    client.shutdown().await;
    let mut out = io::stdout().lock();
    serde_json::to_writer_pretty(&mut out, &result?)?;
    writeln!(out)?;
    Ok(())
}
