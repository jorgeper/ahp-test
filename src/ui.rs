use crate::{
    app::{Intent, View},
    model::Speaker,
};
use ahp_types::state::SessionStatus;
use anyhow::{Context, Result, ensure};
use crossterm::event::{Event, EventStream, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use futures_util::StreamExt;
use ratatui::{
    layout::{Constraint, Layout},
    prelude::*,
    widgets::{Block, List, ListItem, ListState, Paragraph, Wrap},
};
use std::io::IsTerminal;
use tokio::sync::{mpsc, watch};
use unicode_width::UnicodeWidthStr;

#[derive(Default)]
struct Editor {
    input: bool,
    selecting: bool,
    draft: String,
    notice: String,
    // Distance from the bottom of the transcript in wrapped lines.
    scroll: u16,
}

enum Key {
    Idle,
    Quit,
    Act(Intent),
}

impl Editor {
    fn key(&mut self, key: KeyEvent, v: &View) -> Key {
        if key.kind == KeyEventKind::Release {
            return Key::Idle;
        }
        if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c') {
            return Key::Quit;
        }
        self.notice.clear();
        match key.code {
            KeyCode::Tab | KeyCode::BackTab => self.input = !self.input,
            KeyCode::Char('q') if !self.input => return Key::Quit,
            KeyCode::PageUp => self.scroll = self.scroll.saturating_add(8),
            KeyCode::PageDown => self.scroll = self.scroll.saturating_sub(8),
            KeyCode::Char('n') if !self.input && !self.selecting => {
                self.selecting = true;
                self.draft.clear();
                self.notice = "Creating session…".into();
                return Key::Act(Intent::Create);
            }
            KeyCode::Up | KeyCode::Down if !self.input && !self.selecting && !v.rows.is_empty() => {
                let old = v
                    .rows
                    .iter()
                    .position(|r| Some(&r.uri) == v.selected.as_ref())
                    .unwrap_or(0);
                let idx = if key.code == KeyCode::Up {
                    old.saturating_sub(1)
                } else {
                    (old + 1).min(v.rows.len() - 1)
                };
                if Some(&v.rows[idx].uri) != v.selected.as_ref() {
                    self.selecting = true;
                    self.draft.clear();
                    return Key::Act(Intent::Select(v.rows[idx].uri.clone()));
                }
            }
            KeyCode::Char(c @ ('y' | 'd'))
                if !self.selecting && v.approval.is_some() && key.kind == KeyEventKind::Press =>
            {
                if let (Some(chat), Some(request)) = (&v.chat, &v.approval) {
                    return Key::Act(Intent::Confirm(chat.clone(), request.clone(), c == 'y'));
                }
            }
            KeyCode::Esc if let (Some(chat), Some(id)) = (&v.chat, &v.active) => {
                return Key::Act(Intent::Cancel(chat.clone(), id.clone()));
            }
            KeyCode::Enter if self.input && !self.draft.trim().is_empty() => {
                if self.selecting {
                    self.notice = "Opening the session. Press Enter when it is ready.".into();
                } else if v.active.is_some() {
                    self.notice = "A turn is running. Wait or press Esc to cancel.".into();
                } else if let Some(chat) = &v.chat {
                    self.scroll = 0;
                    return Key::Act(Intent::Send(chat.clone(), std::mem::take(&mut self.draft)));
                }
            }
            KeyCode::Backspace if self.input => {
                self.draft.pop();
            }
            KeyCode::Char(c)
                if self.input
                    && !c.is_control()
                    && !key
                        .modifiers
                        .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
            {
                if self.selecting {
                    self.draft.push(c);
                } else if v.active.is_some() {
                    self.notice = "A turn is running. Wait or press Esc to cancel.".into();
                } else if v.chat.is_none() {
                    self.notice = "Press Tab, then n to create a session.".into();
                } else {
                    self.draft.push(c);
                }
            }
            _ => {}
        }
        Key::Idle
    }

    fn draw(&self, f: &mut Frame, v: &View) {
        let [main, status] =
            Layout::vertical([Constraint::Min(0), Constraint::Length(1)]).areas(f.area());
        let [list, right] =
            Layout::horizontal([Constraint::Percentage(29), Constraint::Min(0)]).areas(main);
        let [conversation, input] =
            Layout::vertical([Constraint::Min(0), Constraint::Length(3)]).areas(right);
        let accent = Color::Cyan;
        let items = v.rows.iter().map(|r| {
            let title = if r.title.trim().is_empty() {
                "New session"
            } else {
                r.title.as_str()
            };
            let color = if r.mark() == "!" {
                Color::Yellow
            } else {
                Color::Reset
            };
            let mut style = Style::default().fg(color);
            if !r.status.contains(SessionStatus::IsRead) {
                style = style.bold();
            }
            ListItem::new(format!(
                "{} {}",
                r.mark(),
                title.lines().next().unwrap_or("")
            ))
            .style(style)
        });
        let mut state = ListState::default().with_selected(
            v.rows
                .iter()
                .position(|r| Some(&r.uri) == v.selected.as_ref()),
        );
        let block = Block::bordered()
            .title(" Sessions ")
            .border_style(if self.input { Color::DarkGray } else { accent });
        f.render_stateful_widget(
            List::new(items)
                .block(block)
                .highlight_style(Style::default().reversed())
                .highlight_symbol("› "),
            list,
            &mut state,
        );
        let title = v
            .rows
            .iter()
            .find(|r| Some(&r.uri) == v.selected.as_ref())
            .map(|r| r.title.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("Conversation");
        let block = Block::bordered()
            .title(format!(" {} ", title.lines().next().unwrap_or("")))
            .border_style(Color::DarkGray);
        let body = block.inner(conversation);
        f.render_widget(block, conversation);
        let mut lines = Vec::new();
        for entry in &v.messages {
            let (prefix, style) = match entry.0 {
                Speaker::User => ("you  ", Style::default().fg(accent).bold()),
                Speaker::Agent => ("copilot  ", Style::default().fg(Color::Green).bold()),
                Speaker::Tool => ("  ▸ ", Style::default().fg(Color::DarkGray)),
                Speaker::Question => ("    ", Style::default().fg(Color::Yellow)),
                Speaker::Error => ("error  ", Style::default().fg(Color::Red)),
            };
            if matches!(entry.0, Speaker::User) && !lines.is_empty() {
                lines.push(Line::default());
            }
            for (i, text) in entry.1.lines().enumerate() {
                lines.push(Line::from(vec![
                    Span::styled(if i == 0 { prefix } else { "" }, style),
                    Span::raw(text),
                ]));
            }
        }
        if lines.is_empty() {
            lines.push(Line::styled(
                if v.chat.is_some() {
                    "Tab to the input line to send a message."
                } else {
                    "Press n in Sessions to start a conversation."
                },
                Style::default().dim(),
            ));
        }
        let para = Paragraph::new(lines).wrap(Wrap { trim: false });
        let bottom = para
            .line_count(body.width)
            .saturating_sub(body.height as usize)
            .min(u16::MAX as usize) as u16;
        f.render_widget(para.scroll((bottom.saturating_sub(self.scroll), 0)), body);
        let block = Block::bordered()
            .title(" Message ")
            .border_style(if self.input { accent } else { Color::DarkGray });
        let body = block.inner(input);
        f.render_widget(block, input);
        let mut tail = self.draft.as_str();
        while tail.width() + 3 > body.width as usize && !tail.is_empty() {
            tail = &tail[tail.chars().next().unwrap().len_utf8()..];
        }
        f.render_widget(Paragraph::new(format!("> {tail}")), body);
        if self.input && body.width >= 3 && body.height > 0 {
            f.set_cursor_position((body.x + 2 + tail.width() as u16, body.y));
        }
        let needs = v
            .rows
            .iter()
            .filter(|r| r.status.contains(SessionStatus::InputNeeded))
            .count();
        let help = if !self.notice.is_empty() {
            &self.notice
        } else if !v.status.is_empty() {
            &v.status
        } else if self.input {
            "Enter send · Tab sessions · Ctrl+C quit"
        } else {
            "n new · Tab input · q quit"
        };
        let counts = format!(
            "{} · {} · {} sessions · {} need you",
            v.host,
            v.provider,
            v.rows.len(),
            needs
        );
        f.render_widget(
            Paragraph::new(Line::from(vec![
                Span::styled(format!(" {help} "), Style::default().fg(accent)),
                Span::raw(counts),
            ])),
            status,
        );
    }
}

pub async fn run(mut views: watch::Receiver<View>, intents: mpsc::Sender<Intent>) -> Result<()> {
    ensure!(
        std::io::stdout().is_terminal(),
        "the TUI needs a terminal; use --dump for JSON"
    );
    let mut terminal = ratatui::try_init()?;
    struct Restore;
    impl Drop for Restore {
        fn drop(&mut self) {
            ratatui::restore();
        }
    }
    let _restore = Restore;
    let mut events = EventStream::new();
    let mut editor = Editor::default();
    let mut last = None;
    loop {
        {
            let v = views.borrow_and_update();
            if last != v.selected {
                last = v.selected.clone();
                editor.scroll = 0;
                if !editor.selecting {
                    editor.draft.clear();
                }
                editor.selecting = false;
                editor.notice.clear();
            }
            if !v.status.is_empty() {
                editor.selecting = false;
                editor.notice.clear();
            }
            terminal.draw(|f| editor.draw(f, &v))?;
        }
        tokio::select! {
            changed=views.changed()=>{changed.context("host connection closed")?;}
            ev=events.next()=>match ev.context("terminal input closed")?? {
                Event::Key(key)=>match editor.key(key,&views.borrow()) {
                    Key::Idle=>{}, Key::Quit=>return Ok(()),
                    Key::Act(intent)=>{if intents.try_send(intent).is_err(){editor.selecting=false;editor.notice="Please wait for the host.".into();}}
                },
                Event::Resize(_,_)=>{},
                _=>continue
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Row;

    #[test]
    fn a_quick_switch_cannot_send_input_to_the_previous_chat() {
        let view = View {
            rows: ["a", "b"]
                .map(|id| Row {
                    uri: id.into(),
                    title: id.into(),
                    status: SessionStatus::Idle,
                })
                .into(),
            selected: Some("a".into()),
            chat: Some("old chat".into()),
            ..View::default()
        };
        let mut editor = Editor::default();
        let key = |code| KeyEvent::new(code, KeyModifiers::NONE);
        assert!(matches!(
            editor.key(key(KeyCode::Down), &view),
            Key::Act(Intent::Select(_))
        ));
        editor.key(key(KeyCode::Tab), &view);
        editor.key(key(KeyCode::Char('b')), &view);
        assert!(matches!(editor.key(key(KeyCode::Enter), &view), Key::Idle));
        assert_eq!(editor.draft, "b");
    }
}
