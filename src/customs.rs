//! What a session is made to know and able to use beyond the agent itself: folders of rules, skills and
//! agents, plugins, and MCP servers. Told to the page as a list with what is in each, and whether it is on.

use ahp_types::state::Customization;
use serde_json::{Value, json};

use crate::auth::Auth;

/// Whether something with explicit decisions is on: what was decided for the session, else for the
/// folder, else for everywhere, and on when nothing was decided.
fn decided(enablement: Option<&Value>) -> Option<bool> {
    let all = enablement?.as_array()?;
    ["session", "workspace", "global"].iter().find_map(|kind| {
        all.iter()
            .find(|d| d["kind"] == *kind)
            .and_then(|d| d["enabled"].as_bool())
    })
}

fn on(c: &Value) -> bool {
    decided(c.get("enablement"))
        .or(c["enabled"].as_bool())
        .unwrap_or(true)
}

/// How an MCP server is: running, starting, stopped, waiting to be signed in to, or failed.
fn server(c: &Value, auth: &Auth) -> (Option<&'static str>, Option<String>) {
    let state = c.get("state").or_else(|| c.get("status"));
    let kind = state.and_then(|s| s["kind"].as_str().or(s["status"].as_str()).or(s.as_str()));
    let told = match kind {
        Some("ready") => "ready",
        Some("starting") => "starting",
        Some("stopped") => "stopped",
        Some("authRequired") => "sign-in",
        Some("error") => "failed",
        _ => return (None, None),
    };
    let why = state
        .and_then(|s| s["error"]["message"].as_str())
        .map(|m| auth.shown(m));
    (Some(told), why)
}

fn child(c: &Value, auth: &Auth) -> Option<Value> {
    let mut out = json!({
        "id":c["id"].as_str()?,
        "name":auth.shown(c["name"].as_str().unwrap_or("")),
        "kind":c["type"].as_str().unwrap_or("other"),
        "on":on(c),
    });
    if let Some(d) = c["description"].as_str() {
        out["description"] = auth.shown(d).into();
    }
    if c["type"] == "mcpServer" {
        let (state, why) = server(c, auth);
        out["state"] = json!(state);
        out["error"] = json!(why);
    }
    Some(out)
}

/// The session's customizations, top level first, each with what it holds.
pub fn list(all: &Option<Vec<Customization>>, auth: &Auth) -> Vec<Value> {
    let Ok(Value::Array(all)) = serde_json::to_value(all.as_deref().unwrap_or_default()) else {
        return vec![];
    };
    all.iter()
        .filter_map(|c| {
            let mut out = child(c, auth)?;
            // A folder says what kind of thing it holds; its place tells two folders of one name apart.
            if let Some(holds) = c["contents"].as_str() {
                out["holds"] = holds.into();
            }
            if let Some(uri) = c["uri"].as_str().filter(|u| u.starts_with("file:")) {
                out["where"] = auth.shown(&crate::view::path_of(uri)).into();
            }
            if let Some(why) = c["load"]["error"]["message"]
                .as_str()
                .or(c["load"]["message"].as_str())
            {
                out["error"] = auth.shown(why).into();
            }
            // The same thing can be listed twice by a host: once is enough.
            let mut seen = std::collections::HashSet::new();
            out["children"] = c["children"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|k| seen.insert(k["id"].as_str().map(String::from)))
                .filter_map(|k| child(k, auth))
                .collect();
            Some(out)
        })
        .collect()
}

/// The decisions to send for turning something on or off in this session: the ones it had for other
/// places are kept, since what is sent replaces them all.
pub fn toggled(all: &Option<Vec<Customization>>, id: &str, on: bool) -> Option<Vec<Value>> {
    let Ok(Value::Array(all)) = serde_json::to_value(all.as_deref().unwrap_or_default()) else {
        return None;
    };
    let found = all.iter().find_map(|c| {
        if c["id"] == id {
            return Some(c);
        }
        c["children"].as_array()?.iter().find(|k| k["id"] == id)
    })?;
    let mut decisions: Vec<Value> = found["enablement"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|d| d["kind"] != "session")
        .cloned()
        .collect();
    decisions.push(json!({"kind":"session","enabled":on}));
    Some(decisions)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connect::Target;

    fn fixture() -> Option<Vec<Customization>> {
        serde_json::from_value(json!([
            {"type":"directory","id":"file:///h/.agents/skills","uri":"file:///h/.agents/skills","name":"skills",
             "enabled":true,"contents":"skill","writable":true,"children":[
                {"type":"skill","id":"/h/.agents/skills/a/SKILL.md","uri":"file:///h/.agents/skills/a/SKILL.md","name":"a","description":"Does a","enabled":false},
                {"type":"skill","id":"/h/.agents/skills/a/SKILL.md","uri":"file:///h/.agents/skills/a/SKILL.md","name":"a","description":"Does a","enabled":false}]},
            {"type":"plugin","id":"p1","uri":"file:///h/p1","name":"Plug",
             "enablement":[{"kind":"global","enabled":true},{"kind":"session","enabled":false}]}
        ]))
        .unwrap()
    }

    #[test]
    fn customizations_are_listed_with_what_they_hold_and_whether_they_are_on() {
        let auth = Auth::new(&Target::address("ws://localhost/?tkn=hunter2hunter2").unwrap());
        let told = list(&fixture(), &auth);
        assert_eq!(told[0]["kind"], "directory");
        assert_eq!(told[0]["holds"], "skill");
        assert_eq!(told[0]["where"], "/h/.agents/skills");
        assert_eq!(told[0]["on"], true);
        // Listed twice by the host, shown once.
        assert_eq!(told[0]["children"].as_array().unwrap().len(), 1);
        assert_eq!(told[0]["children"][0]["on"], false);
        // What was decided for the session wins over what was decided for everywhere.
        assert_eq!(told[1]["on"], false);
    }

    #[test]
    fn turning_something_on_for_the_session_keeps_what_was_decided_elsewhere() {
        assert_eq!(
            toggled(&fixture(), "p1", true).unwrap(),
            vec![
                json!({"kind":"global","enabled":true}),
                json!({"kind":"session","enabled":true})
            ]
        );
        assert_eq!(
            toggled(&fixture(), "/h/.agents/skills/a/SKILL.md", true).unwrap(),
            vec![json!({"kind":"session","enabled":true})]
        );
        assert!(toggled(&fixture(), "nope", true).is_none());
    }
}
