//! Local Agent Host Protocol client.
mod app;
mod auth;
mod connect;
mod discovery;
mod dump;
mod log;
mod model;
mod session;
mod ui;

use anyhow::Result;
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
    /// Append diagnostic events to this file.
    #[arg(long, value_name = "FILE")]
    log: Option<std::path::PathBuf>,
    /// Include redacted message text in the diagnostic log.
    #[arg(long, requires = "log")]
    log_content: bool,
}

#[tokio::main]
async fn main() -> Result<()> {
    let args = Args::parse();
    let mut log = log::Log::open(args.log.as_deref(), args.log_content)?;
    let target = match args.address {
        Some(address) => connect::Target::address(&address)?,
        None => connect::Target::from_entry(discovery::choose(discovery::find()?)?)?,
    };
    let client = tokio::time::timeout(Duration::from_secs(10), target.connect())
        .await
        .map_err(|_| anyhow::anyhow!("timed out connecting to the agent host"))??;
    log.event("connected", None)?;
    if !args.dump {
        let result = async {
            let mut host =
                session::Host::open(&client, &target, &args.provider, args.cwd.as_deref()).await?;
            if let Some(prompt) = args.prompt {
                log.event("turn-requested", Some(&host.auth.safe(&prompt)))?;
                session::prompt(&mut host, &prompt).await
            } else {
                app::run(&mut host, &mut log).await
            }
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
