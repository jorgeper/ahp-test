//! Local Agent Host Protocol client.
mod connect;
mod discovery;
mod dump;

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
    /// Connect to an explicit WebSocket address, including its query string.
    #[arg(long, value_name = "WS_URL")]
    address: Option<String>,
}

#[tokio::main]
async fn main() -> Result<()> {
    let args = Args::parse();
    ensure!(args.dump, "use --dump to inspect the local host");
    let target = match args.address {
        Some(address) => connect::Target::address(&address)?,
        None => connect::Target::from_entry(discovery::choose(discovery::find()?)?)?,
    };
    let client = tokio::time::timeout(Duration::from_secs(10), target.connect())
        .await
        .map_err(|_| anyhow::anyhow!("timed out connecting to the agent host"))??;
    let result = dump::read(&client, &target).await;
    client.shutdown().await;
    let mut out = io::stdout().lock();
    serde_json::to_writer_pretty(&mut out, &result?)?;
    writeln!(out)?;
    Ok(())
}
