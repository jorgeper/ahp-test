use anyhow::Result;
use std::{
    fs::{File, OpenOptions},
    io::Write,
    path::Path,
};

pub struct Log {
    file: Option<File>,
    content: bool,
}
impl Log {
    pub fn open(path: Option<&Path>, content: bool) -> Result<Self> {
        let mut options = OpenOptions::new();
        options.append(true).create(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        Ok(Self {
            file: path.map(|p| options.open(p)).transpose()?,
            content,
        })
    }
    // Callers supply static event names; optional content is already redacted.
    pub fn event(&mut self, event: &'static str, safe_content: Option<&str>) -> Result<()> {
        if let Some(file) = &mut self.file {
            let mut entry =
                serde_json::json!({"at":jiff::Timestamp::now().to_string(),"event":event});
            if self.content
                && let Some(s) = safe_content
            {
                entry["text"] = s.into();
            }
            writeln!(file, "{entry}")?;
        }
        Ok(())
    }
}
