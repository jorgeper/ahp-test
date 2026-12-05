//! Local Agent Host Protocol client.
mod auth;
mod automations;
mod changes;
mod connect;
mod customs;
mod discovery;
mod dump;
mod log;
mod serve;
mod session;
mod view;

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
    /// No interface: speak JSON lines on standard input and output, for an app to draw.
    #[arg(long, conflicts_with_all = ["dump", "prompt"])]
    serve: bool,
    /// Provider used for new sessions.
    #[arg(long, default_value = "copilot")]
    provider: String,
    /// Absolute working directory on the host.
    #[arg(long)]
    cwd: Option<String>,
    /// Connect to an explicit WebSocket address, including its query string. An app passes it in the
    /// environment, where other programs cannot read the connection token off the command line.
    #[arg(
        long,
        value_name = "WS_URL",
        env = "AHP_ADDRESS",
        hide_env_values = true
    )]
    address: Option<String>,
    /// Access token of the dev tunnel that a wss:// address goes through.
    #[arg(
        long,
        value_name = "TOKEN",
        env = "AHP_TUNNEL_TOKEN",
        hide_env_values = true,
        requires = "address"
    )]
    tunnel_token: Option<String>,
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
    if args.serve {
        // The app reads standard output only, so the reason for stopping goes there, as the last message.
        let result = run(args).await;
        if let Err(error) = &result {
            serve::write(&serde_json::json!({"type":"down","text":error.to_string()}))?;
            std::process::exit(1);
        }
        // The thread reading standard input may never return.
        std::process::exit(0);
    }
    run(args).await
}

async fn run(args: Args) -> Result<()> {
    anyhow::ensure!(
        args.serve || args.dump || args.prompt.is_some(),
        "say what to do: --serve for an app, --dump, or --prompt"
    );
    let mut log = log::Log::open(args.log.as_deref(), args.log_content)?;
    let target = match args.address {
        Some(address) => connect::Target::address(&address)?.through_tunnel(args.tunnel_token)?,
        // Standard input carries the app's messages, so nothing may be asked on it.
        None if args.serve => connect::Target::from_entry(discovery::first(discovery::find()?)?)?,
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
                serve::run(&mut host, &mut log).await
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
