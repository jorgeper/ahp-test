//! The files a session changed, as the host gathers them: its changesets, what is in the one that is
//! looked at, and the lines of one file's change.

use ahp_types::state::{
    Changeset, ChangesetOperation, ChangesetOperationScope, ChangesetOperationStatus,
    ChangesetState, ChangesetStatus,
};
use serde_json::{Value, json};

use crate::{auth::Auth, view::path_of};

/// The changesets of a session that can be looked at as they are: one whose address needs a turn
/// filled in is left out.
pub fn sets(all: &Option<Vec<Changeset>>, auth: &Auth) -> Vec<Value> {
    all.iter()
        .flatten()
        .filter(|c| !c.uri_template.contains('{'))
        .map(|c| {
            json!({"id":c.uri_template,"label":auth.shown(&c.label),
                "description":c.description.as_deref().map(|d| auth.shown(d))})
        })
        .collect()
}

/// Text the host gives as plain words or as markdown, as plain words.
fn words<T: serde::Serialize>(text: &Option<T>) -> Option<String> {
    match serde_json::to_value(text.as_ref()?).ok()? {
        Value::String(s) => Some(s),
        other => other
            .get("markdown")
            .or_else(|| other.get("value"))
            .and_then(Value::as_str)
            .map(String::from),
    }
}

fn operation(op: &ChangesetOperation, auth: &Auth) -> Value {
    json!({
        "id":op.id,
        "label":auth.shown(&op.label),
        "description":op.description.as_deref().map(|d| auth.shown(d)),
        "confirm":words(&op.confirmation).map(|c| auth.shown(&c)),
        "all":op.scopes.contains(&ChangesetOperationScope::Changeset),
        "file":op.scopes.contains(&ChangesetOperationScope::Resource),
        "state":match op.status {
            ChangesetOperationStatus::Running => "running",
            ChangesetOperationStatus::Disabled => "off",
            ChangesetOperationStatus::Error => "failed",
            _ => "ready",
        },
        "error":op.error.as_ref().map(|e| auth.shown(&e.message)),
    })
}

/// What is in a changeset: its files, with how each changed, and what can be done with them.
pub fn files(state: &ChangesetState, auth: &Auth) -> Value {
    let files: Vec<Value> = state
        .files
        .iter()
        .filter_map(|f| {
            let side = f.edit.after.as_ref().or(f.edit.before.as_ref())?;
            Some(json!({
                "id":f.id,
                "file":auth.shown(&path_of(&side.uri)),
                "added":f.edit.diff.as_ref().and_then(|d| d.added).unwrap_or(0),
                "removed":f.edit.diff.as_ref().and_then(|d| d.removed).unwrap_or(0),
                "how":match (&f.edit.before, &f.edit.after) {
                    (None, _) => "added",
                    (_, None) => "removed",
                    _ => "changed",
                },
            }))
        })
        .collect();
    json!({
        "state":match state.status {
            ChangesetStatus::Computing | ChangesetStatus::Recomputing => "working",
            ChangesetStatus::Error => "failed",
            _ => "ready",
        },
        "error":state.error.as_ref().map(|e| auth.shown(&e.message)),
        "files":files,
        "operations":state.operations.iter().flatten().map(|o| operation(o, auth)).collect::<Vec<_>>(),
    })
}

/// A file too long to show line by line is told by its counts alone.
const MOST: usize = 400_000;

/// The lines that differ between two texts, each group with three lines around it, the way a patch
/// shows them.
pub fn lines(before: &str, after: &str, auth: &Auth) -> Vec<Value> {
    if before.len() + after.len() > MOST {
        return vec![];
    }
    let diff = similar::TextDiff::from_lines(before, after);
    let mut out = Vec::new();
    for group in diff.grouped_ops(3) {
        let (Some(first), Some(last)) = (group.first(), group.last()) else {
            continue;
        };
        let old = first.old_range().start..last.old_range().end;
        let new = first.new_range().start..last.new_range().end;
        out.push(json!({"t":"@","text":format!("@@ -{},{} +{},{} @@",
            old.start + 1, old.len(), new.start + 1, new.len())}));
        for op in &group {
            for change in diff.iter_changes(op) {
                let t = match change.tag() {
                    similar::ChangeTag::Delete => "-",
                    similar::ChangeTag::Insert => "+",
                    similar::ChangeTag::Equal => " ",
                };
                let text = change.value().trim_end_matches(['\n', '\r']);
                out.push(json!({"t":t,"text":auth.shown(text)}));
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connect::Target;

    fn auth() -> Auth {
        Auth::new(&Target::address("ws://localhost/?tkn=hunter2hunter2").unwrap())
    }

    #[test]
    fn a_change_is_told_in_the_lines_that_differ_and_those_around_them() {
        let auth = auth();
        let before = "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\n";
        let after = "one\ntwo\nthree\nfour\nfive\nsix\nSEVEN\neight\nnine\n";
        let got = lines(before, after, &auth);
        let shown: Vec<String> = got
            .iter()
            .map(|l| {
                format!(
                    "{}{}",
                    l["t"].as_str().unwrap(),
                    l["text"].as_str().unwrap()
                )
            })
            .collect();
        assert_eq!(
            shown,
            [
                "@@@ -4,5 +4,6 @@",
                " four",
                " five",
                " six",
                "-seven",
                "+SEVEN",
                " eight",
                "+nine"
            ]
        );
        assert!(lines("same\n", "same\n", &auth).is_empty());
        // A file that is new is all added lines.
        assert_eq!(lines("", "hi\n", &auth).len(), 2);
    }

    #[test]
    fn a_changeset_is_told_by_its_files_and_what_can_be_done() {
        let state: ChangesetState = serde_json::from_value(json!({
            "status":"recomputing",
            "files":[
                {"id":"a","edit":{"after":{"uri":"file:///w/new.txt","content":{"uri":"x:/1"}},"diff":{"added":2,"removed":0}}},
                {"id":"b","edit":{"before":{"uri":"file:///w/hello.txt","content":{"uri":"x:/2"}},
                    "after":{"uri":"file:///w/hello.txt","content":{"uri":"x:/3"}},"diff":{"added":1,"removed":0}}}],
            "operations":[{"id":"discard-changes","label":"Discard Changes","scopes":["resource"],"status":"idle",
                "confirmation":"Discard '{0}'?"}]}))
        .unwrap();
        let told = files(&state, &auth());
        assert_eq!(told["state"], "working");
        assert_eq!(
            told["files"][0],
            json!({"id":"a","file":"/w/new.txt","added":2,"removed":0,"how":"added"})
        );
        assert_eq!(told["files"][1]["how"], "changed");
        assert_eq!(told["operations"][0]["file"], true);
        assert_eq!(told["operations"][0]["all"], false);
        assert_eq!(told["operations"][0]["confirm"], "Discard '{0}'?");
    }
}
