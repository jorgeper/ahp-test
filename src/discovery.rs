//! Read VS Code's endpoint registry without modifying its files.
use anyhow::{Context, Result, anyhow, ensure};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Editor,
    Standalone,
}

impl Kind {
    fn name(self) -> &'static str {
        match self {
            Self::Editor => "editor",
            Self::Standalone => "standalone",
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Endpoint {
    Socket { path: String },
    Tcp { host: String, port: u16 },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    schema_version: u32,
    #[serde(rename = "type")]
    kind: Kind,
    pub pid: u32,
    instance_id: String,
    pub protocol_version: String,
    pub connection_token: String,
    pub endpoint: Endpoint,
}

impl Entry {
    fn filename(&self) -> String {
        let identity = format!("{}\0{}\0{}", self.kind.name(), self.pid, self.instance_id);
        format!("{:x}.json", Sha256::digest(identity))
    }

    fn valid(&self) -> bool {
        self.schema_version == 2
            && self.pid > 0
            && !self.instance_id.is_empty()
            && !self.protocol_version.is_empty()
            && match &self.endpoint {
                Endpoint::Socket { path } => !path.is_empty(),
                Endpoint::Tcp { host, port } => !host.is_empty() && *port != 0,
            }
    }
}

fn env_path(name: &str) -> Option<PathBuf> {
    env::var_os(name)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

fn user_data_dirs() -> Result<Vec<PathBuf>> {
    if let Some(path) = env_path("VSCODE_PORTABLE") {
        return Ok(vec![path.join("user-data")]);
    }
    let base = env_path("VSCODE_APPDATA")
        .or_else(dirs::config_dir)
        .context("cannot locate the VS Code user data directory")?;
    Ok(["Code", "Code - Insiders"]
        .map(|name| base.join(name))
        .into())
}

#[cfg(unix)]
fn alive(pid: u32) -> bool {
    use nix::{errno::Errno, sys::signal::kill, unistd::Pid};
    i32::try_from(pid).is_ok_and(|id| kill(Pid::from_raw(id), None) != Err(Errno::ESRCH))
}

#[cfg(windows)]
fn alive(pid: u32) -> bool {
    use sysinfo::{Pid, ProcessesToUpdate, System};
    let pid = Pid::from_u32(pid);
    let mut system = System::new();
    system.refresh_processes(ProcessesToUpdate::Some(&[pid]), true);
    system.process(pid).is_some()
}

fn regular_file(path: &Path) -> Option<Vec<u8>> {
    fs::symlink_metadata(path)
        .ok()?
        .is_file()
        .then(|| fs::read(path).ok())?
}

fn entries(dirs: &[PathBuf], alive: impl Fn(u32) -> bool) -> Result<Vec<Entry>> {
    let mut found = BTreeMap::new();
    for dir in dirs {
        let registry = dir.join("agent-host/local-endpoint");
        if let Some(bytes) = regular_file(&registry.join("metadata.json"))
            && let Ok(rows) = serde_json::from_slice::<Vec<serde_json::Value>>(&bytes)
        {
            for row in rows {
                if let Ok(entry) = serde_json::from_value::<Entry>(row)
                    && entry.valid()
                    && alive(entry.pid)
                {
                    found.entry(entry.filename()).or_insert(entry);
                }
            }
        }

        let files = match fs::read_dir(registry.join("entries")) {
            Ok(files) => files,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e).context("cannot read the local agent host registry"),
        };
        for file in files.flatten() {
            let path = file.path();
            if path.extension().is_none_or(|ext| ext != "json") {
                continue;
            }
            let Some(bytes) = regular_file(&path) else {
                continue;
            };
            let Ok(entry) = serde_json::from_slice::<Entry>(&bytes) else {
                continue;
            };
            let name = entry.filename();
            if file.file_name() == name.as_str() && entry.valid() && alive(entry.pid) {
                found.insert(name, entry);
            }
        }
    }
    Ok(found.into_values().collect())
}

pub fn find() -> Result<Vec<Entry>> {
    entries(&user_data_dirs()?, alive)
}

/// For an app, which cannot be asked at a prompt: the host started on its own before one inside an editor
/// window, since that one goes away with its window.
pub fn first(mut entries: Vec<Entry>) -> Result<Entry> {
    ensure!(
        !entries.is_empty(),
        "no agent host is running on this computer; start one with `code agent host`, or give an address"
    );
    let at = entries
        .iter()
        .position(|e| matches!(e.kind, Kind::Standalone))
        .unwrap_or(0);
    Ok(entries.remove(at))
}

pub fn choose(mut entries: Vec<Entry>) -> Result<Entry> {
    ensure!(
        !entries.is_empty(),
        "no local agent host found; start code agent host or use --address"
    );
    if entries.len() == 1 {
        return Ok(entries.remove(0));
    }
    let mut prompt = io::stderr().lock();
    for (i, entry) in entries.iter().enumerate() {
        writeln!(
            prompt,
            "{}. {} (PID {})",
            i + 1,
            entry.kind.name(),
            entry.pid
        )?;
    }
    write!(prompt, "Select a host [1-{}]: ", entries.len())?;
    prompt.flush()?;
    let mut input = String::new();
    io::stdin().read_line(&mut input)?;
    let i = input
        .trim()
        .parse::<usize>()
        .ok()
        .filter(|i| (1..=entries.len()).contains(i))
        .ok_or_else(|| anyhow!("enter a host number from the list"))?;
    Ok(entries.remove(i - 1))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn row(id: &str, pid: u32) -> Value {
        json!({"type":"standalone","schemaVersion":2,"instanceId":id,"pid":pid,
            "protocolVersion":"1.0.0","connectionToken":"","endpoint":{"type":"tcp","host":"::1","port":1234}})
    }

    #[test]
    fn reads_valid_entries_and_legacy_rows_independently() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let registry = tmp.path().join("agent-host/local-endpoint");
        let files = registry.join("entries");
        fs::create_dir_all(&files)?;
        let write = |row: Value| -> Result<()> {
            let entry: Entry = serde_json::from_value(row.clone())?;
            Ok(fs::write(files.join(entry.filename()), row.to_string())?)
        };
        let mut old = row("a", 41);
        old["endpoint"]["port"] = json!(1000);
        fs::write(
            registry.join("metadata.json"),
            json!([old, {}, row("legacy", 42)]).to_string(),
        )?;
        write(row("a", 41))?;
        write(row("dead", 99))?;
        let mut unsupported = row("old", 41);
        unsupported["schemaVersion"] = json!(1);
        write(unsupported)?;
        fs::write(files.join("broken.json"), "{")?;
        fs::write(files.join("wrong-name.json"), row("wrong", 41).to_string())?;
        let found = entries(&[tmp.path().into()], |pid| pid != 99)?;
        assert_eq!(found.len(), 2);
        assert!(found.iter().any(|e| e.instance_id == "legacy"));
        assert!(found.iter().any(
            |e| e.instance_id == "a" && matches!(e.endpoint, Endpoint::Tcp { port: 1234, .. })
        ));
        Ok(())
    }
}
