//! Automations: a prompt the host runs by itself, on a schedule or when asked, each run in a session of
//! its own. This is what the app is shown of them, and how what its form holds becomes what the host keeps.
//! `web/src/types.ts` describes the same shapes to the page; change both together.
use crate::{auth::Auth, view};
use ahp_types::state::*;
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// The channel the host's automations are told on.
pub const CHANNEL: &str = "ahp-automations://";

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
pub struct Schedule {
    /// Five fields, as cron has them: minute, hour, day of the month, month, day of the week.
    pub cron: String,
    /// The time zone the fields are read in, by its name: "Europe/Lisbon".
    pub zone: String,
}

#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Automation {
    pub id: String,
    pub title: String,
    pub prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// Its first schedule. Without one it runs only when asked to.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schedule: Option<Schedule>,
    /// How many more things start it that this app does not show: further schedules, the host's own events.
    #[serde(skip_serializing_if = "is_zero")]
    pub other_triggers: usize,
    /// Whether its schedule is followed. Running it by hand works either way.
    pub enabled: bool,
    /// When it runs next, in milliseconds since 1970.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next: Option<i64>,
    /// The day after which the host stops following the schedule, as the host wrote it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub until: Option<String>,
    pub can_update: bool,
    pub can_remove: bool,
    pub can_run: bool,
    /// The runs the host still keeps, newest first.
    pub runs: Vec<Run>,
}

fn is_zero(n: &usize) -> bool {
    *n == 0
}

#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub id: String,
    /// "pending", "running", "completed", "failed" or "cancelled".
    pub status: &'static str,
    /// When it was made, and when it ended, in milliseconds since 1970.
    pub at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended: Option<i64>,
    /// The session to open to see what it did.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    /// Started by a person, not by the schedule.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub manual: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn millis(at: &str) -> i64 {
    at.parse::<jiff::Timestamp>()
        .map(|t| t.as_millisecond())
        .unwrap_or(0)
}

fn run(run: &AutomationRunSummary, auth: &Auth) -> Run {
    use AutomationRunLifecycle as L;
    let (status, at, ended, error) = match &run.lifecycle {
        L::Pending(l) => ("pending", &l.created_at, None, None),
        L::Running(l) => ("running", &l.created_at, None, None),
        L::Completed(l) => ("completed", &l.created_at, Some(&l.completed_at), None),
        L::Failed(l) => (
            "failed",
            &l.created_at,
            Some(&l.completed_at),
            Some(auth.shown(&l.error.message)),
        ),
        L::Cancelled(l) => ("cancelled", &l.created_at, Some(&l.completed_at), None),
    };
    Run {
        id: run.resource.clone(),
        status,
        at: millis(at),
        ended: ended.map(|at| millis(at)),
        session: run.primary_session.clone(),
        manual: matches!(run.origin, AutomationRunOrigin::Manual(_)),
        error,
    }
}

pub fn automation(entry: &AutomationEntry, auth: &Auth) -> Automation {
    let d = &entry.definition;
    let mut schedules = d.triggers.iter().filter_map(|t| match t {
        AutomationTrigger::Schedule(s) => Some(&s.schedule),
        _ => None,
    });
    let schedule = schedules.next().map(|s| Schedule {
        cron: s.expression.clone(),
        zone: s.time_zone.clone(),
    });
    let can = |op: AutomationOperation| entry.operations.contains(&op);
    Automation {
        id: entry.resource.clone(),
        title: auth.shown(&d.title),
        prompt: auth.shown(&d.message.text),
        agent: d.session.provider.clone(),
        model: d
            .session
            .model
            .as_ref()
            .or(d.message.model.as_ref())
            .map(|m| m.id.clone()),
        cwd: d
            .session
            .working_directories
            .as_ref()
            .and_then(|d| d.first())
            .map(|d| auth.shown(&view::path_of(d))),
        other_triggers: d.triggers.len() - usize::from(schedule.is_some()),
        schedule,
        enabled: d.enabled,
        next: entry.next_run_at.as_deref().map(millis),
        until: d.disable_conditions.iter().flatten().find_map(|c| match c {
            AutomationDisableCondition::AfterDate(c) => Some(c.date.clone()),
            _ => None,
        }),
        can_update: can(AutomationOperation::Update),
        can_remove: can(AutomationOperation::Remove),
        can_run: can(AutomationOperation::Run),
        runs: entry.runs.iter().map(|r| run(r, auth)).collect(),
    }
}

/// What the app's form holds for one automation.
#[derive(Deserialize, Debug, Clone)]
pub struct Form {
    pub title: String,
    pub prompt: String,
    pub agent: Option<String>,
    pub model: Option<String>,
    /// The folder as a person writes it. It is made into an address before this is used.
    pub cwd: Option<String>,
    pub schedule: Option<Schedule>,
    pub enabled: bool,
    /// The moment after which the schedule is no longer followed.
    pub until: Option<String>,
}

fn set(object: &mut Value, key: &str, value: Option<Value>) {
    if let Some(object) = object.as_object_mut() {
        match value {
            Some(value) => object.insert(key.into(), value),
            None => object.remove(key),
        };
    }
}

/// The definition the host is to keep: what the form holds, laid over what the automation already was, so
/// that what the form does not show (its other triggers, settings from a newer host) stays as it is.
/// `folder` is the form's folder as an address.
pub fn definition(
    old: Option<&AutomationDefinition>,
    form: &Form,
    folder: Option<String>,
) -> Result<Value> {
    let title = form.title.trim();
    ensure!(!title.is_empty(), "an automation needs a name");
    ensure!(
        !form.prompt.trim().is_empty(),
        "an automation needs something to say to the agent"
    );
    let mut d = match old {
        Some(old) => serde_json::to_value(old)?,
        None => json!({"message":{"origin":{"kind":"automation"}},"session":{},"triggers":[]}),
    };
    let model = form
        .model
        .as_ref()
        .filter(|m| !m.is_empty())
        .map(|m| json!({"id":m}));
    d["title"] = json!(title);
    d["enabled"] = json!(form.enabled);
    d["message"]["text"] = json!(form.prompt.trim());
    set(&mut d["message"], "model", model.clone());
    set(&mut d["session"], "model", model);
    set(
        &mut d["session"],
        "provider",
        form.agent
            .as_ref()
            .filter(|a| !a.is_empty())
            .map(|a| json!(a)),
    );
    set(
        &mut d["session"],
        "workingDirectories",
        folder.map(|f| json!([f])),
    );

    // The first schedule is the form's; any other trigger is kept as it was.
    let triggers = d["triggers"].as_array_mut().context("triggers")?;
    let at = triggers.iter().position(|t| t["kind"] == "schedule");
    match (&form.schedule, at) {
        (Some(s), at) => {
            let cron = s.cron.split_whitespace().collect::<Vec<_>>();
            ensure!(
                cron.len() == 5,
                "a schedule has five parts: minute, hour, day of the month, month, day of the week"
            );
            ensure!(!s.zone.trim().is_empty(), "a schedule needs a time zone");
            let schedule = json!({"expression":cron.join(" "),"timeZone":s.zone.trim()});
            match at {
                Some(at) => triggers[at]["schedule"] = schedule,
                None => {
                    let id = format!("schedule-{}", uuid::Uuid::new_v4().simple());
                    triggers.insert(0, json!({"kind":"schedule","id":id,"schedule":schedule}));
                }
            }
        }
        (None, Some(at)) => {
            triggers.remove(at);
        }
        (None, None) => {}
    }

    let mut conditions: Vec<Value> = d["disableConditions"]
        .as_array()
        .map(|c| {
            c.iter()
                .filter(|c| c["kind"] != "afterDate")
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    if let Some(until) = form.until.as_ref().filter(|u| !u.trim().is_empty()) {
        let at: jiff::Timestamp = until
            .trim()
            .parse()
            .ok()
            .context("the day to stop after is not a date this app can read")?;
        conditions.push(json!({"kind":"afterDate","date":at.to_string()}));
    }
    // An empty list takes away what was there; a new automation with none says nothing of it.
    let conditions = (!conditions.is_empty() || old.is_some()).then(|| json!(conditions));
    set(&mut d, "disableConditions", conditions);
    Ok(d)
}

/// The parts of a definition that an update carries: all that the form can change.
pub fn patch(definition: &Value) -> Value {
    let mut out = json!({});
    for key in [
        "title",
        "message",
        "session",
        "enabled",
        "triggers",
        "disableConditions",
    ] {
        if let Some(value) = definition.get(key) {
            out[key] = value.clone();
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connect::Target;

    fn form() -> Form {
        Form {
            title: " Morning check ".into(),
            prompt: "Run the tests".into(),
            agent: Some("copilotcli".into()),
            model: Some("m1".into()),
            cwd: Some("/work".into()),
            schedule: Some(Schedule {
                cron: "0  9 * * 1-5".into(),
                zone: "Europe/Lisbon".into(),
            }),
            enabled: true,
            until: None,
        }
    }

    #[test]
    fn a_new_automation_is_made_from_the_form() -> Result<()> {
        let mut d = definition(None, &form(), Some("file:///work".into()))?;
        let id = d["triggers"][0]["id"].take();
        assert!(id.as_str().unwrap().starts_with("schedule-"));
        assert_eq!(
            d,
            json!({"title":"Morning check","enabled":true,
                "message":{"text":"Run the tests","origin":{"kind":"automation"},"model":{"id":"m1"}},
                "session":{"provider":"copilotcli","model":{"id":"m1"},"workingDirectories":["file:///work"]},
                "triggers":[{"kind":"schedule","id":null,"schedule":{"expression":"0 9 * * 1-5","timeZone":"Europe/Lisbon"}}]})
        );
        // The host reads it as a definition.
        d["triggers"][0]["id"] = json!("t");
        serde_json::from_value::<AutomationDefinition>(d)?;
        Ok(())
    }

    #[test]
    fn an_edit_keeps_what_the_form_does_not_show() -> Result<()> {
        let old: AutomationDefinition = serde_json::from_value(
            json!({"title":"Old","enabled":true,
            "message":{"text":"Old words","origin":{"kind":"automation"},"model":{"id":"m0"},"fromLater":1},
            "session":{"provider":"claude","config":{"mode":"plan"},"workingDirectories":["file:///old","file:///second"]},
            "triggers":[{"kind":"event","id":"e","type":"push","title":"A push","events":[{"id":"push","title":"Push"}]},
                {"kind":"schedule","id":"keep","schedule":{"expression":"0 0 * * *","timeZone":"UTC"},"misfirePolicy":"skip"}],
            "disableConditions":[{"kind":"afterDate","date":"2027-01-01T00:00:00Z"}],
            "_meta":{"host":"thing"}}),
        )?;
        let mut edit = form();
        edit.schedule = None;
        edit.model = None;
        edit.until = Some("2027-06-01T00:00:00Z".into());
        let d = definition(Some(&old), &edit, None)?;
        assert_eq!(
            d["message"],
            json!({"text":"Run the tests","origin":{"kind":"automation"},"fromLater":1})
        );
        assert_eq!(
            d["session"],
            json!({"provider":"copilotcli","config":{"mode":"plan"}})
        );
        assert_eq!(d["triggers"].as_array().unwrap().len(), 1);
        assert_eq!(d["triggers"][0]["id"], "e");
        assert_eq!(
            d["disableConditions"],
            json!([{"kind":"afterDate","date":"2027-06-01T00:00:00Z"}])
        );
        assert_eq!(d["_meta"], json!({"host":"thing"}));
        // A schedule that is edited keeps its name and what else it was told.
        let d = definition(Some(&old), &form(), None)?;
        assert_eq!(
            d["triggers"][1],
            json!({"kind":"schedule","id":"keep","misfirePolicy":"skip",
                "schedule":{"expression":"0 9 * * 1-5","timeZone":"Europe/Lisbon"}})
        );
        assert_eq!(d["disableConditions"], json!([]));
        // Only what can be changed is sent as the change.
        assert!(patch(&d).get("_meta").is_none());
        assert_eq!(patch(&d)["title"], "Morning check");
        Ok(())
    }

    #[test]
    fn a_form_that_cannot_be_kept_is_refused() {
        let bad = |change: fn(&mut Form)| {
            let mut f = form();
            change(&mut f);
            definition(None, &f, None).is_err()
        };
        assert!(bad(|f| f.title = "  ".into()));
        assert!(bad(|f| f.prompt = String::new()));
        assert!(bad(|f| f.schedule.as_mut().unwrap().cron = "0 9 * *".into()));
        assert!(bad(|f| f.until = Some("next week".into())));
    }

    #[test]
    fn an_automation_is_shown_with_its_schedule_and_its_runs() -> Result<()> {
        let entry: AutomationEntry = serde_json::from_value(
            json!({"resource":"ahp-automation:/a",
            "definition":{"title":"Probe","message":{"text":"Say pong","origin":{"kind":"automation"},"model":{"id":"m1"}},
                "session":{"provider":"copilotcli","workingDirectories":["file:///c%3A/work"]},"enabled":true,
                "triggers":[{"kind":"schedule","id":"t1","schedule":{"expression":"0 9 * * 1-5","timeZone":"UTC"}}]},
            "nextRunAt":"2026-12-04T17:00:00.000Z",
            "runs":[{"resource":"ahp-automation-run:/r","automation":"ahp-automation:/a","origin":{"kind":"manual"},
                "lifecycle":{"status":"completed","createdAt":"2026-12-04T14:36:25.465Z","startedAt":"2026-12-04T14:36:25.468Z",
                    "completedAt":"2026-12-04T14:36:28.848Z"},"primarySession":"ahp-session:/s","sessionCount":1}],
            "operations":["update","run"],"createdAt":"2026-12-04T14:36:10.440Z","modifiedAt":"2026-12-04T14:36:11.908Z"}),
        )?;
        let auth = Auth::new(&Target::address("ws://localhost/?tkn=hunter2hunter2")?);
        assert_eq!(
            serde_json::to_value(automation(&entry, &auth))?,
            json!({"id":"ahp-automation:/a","title":"Probe","prompt":"Say pong","agent":"copilotcli","model":"m1",
                "cwd":"c:\\work","schedule":{"cron":"0 9 * * 1-5","zone":"UTC"},"enabled":true,"next":1796403600000i64,
                "canUpdate":true,"canRemove":false,"canRun":true,
                "runs":[{"id":"ahp-automation-run:/r","status":"completed","at":1796394985465i64,"ended":1796394988848i64,
                    "session":"ahp-session:/s","manual":true}]})
        );
        Ok(())
    }
}
