/* The bar over the conversation: what is open, what it is doing, and what can be done with it. */

import { ask, askText, toast } from "tofu";
import { $, base, button, clock, make, menu, menuItem } from "./dom.ts";
import { showSide } from "./side.ts";
import { app, changes, current, go, host, modelName, redraw, ui } from "./state.ts";
import type { Session } from "./types.ts";

export function drawHead() {
  const s = current();
  const back = button("t-btn icon quiet only-phone", { icon: "chevron-left", label: "Back to the list", on: () => (app.dataset.show = "list") });
  if (!s) return $("head").replaceChildren(back);
  // The menu may be kept from an earlier drawing: its items look the session up when they are pressed.
  const now = (run: (s: Session) => void) => () => {
    const s = current();
    if (s) run(s);
  };
  const title = make("div", "bar-title");
  title.append(make("b", "", s.draft ? "New session" : s.title), make("small", "", [base(s.cwd), s.branch, s.draft ? "" : modelName(s)].filter(Boolean).join(" · ")));
  const nodes: Node[] = [back, title];
  const turn = s.turns.at(-1);
  if (s.status === "needs-you") nodes.push(make("span", "t-chip warn not-phone", "Needs you"));
  else if (s.status === "running") {
    const chip = make("span", "t-chip not-phone", "Working ");
    const time = make("span", "", clock((Date.now() - (turn?.started ?? Date.now())) / 1000));
    time.dataset.since = String(turn?.started ?? Date.now());
    chip.append(time);
    nodes.push(chip);
  } else if (s.status === "error") nodes.push(make("span", "t-chip danger not-phone", "Failed"));
  if (!s.draft) {
    const files = changes(s);
    const changed = button("t-btn small quiet", { icon: "file-text", label: "Changes", on: () => showSide("changes") });
    if (files.length) changed.append(make("span", "count", String(files.length)));
    changed.setAttribute("aria-pressed", String(ui.side === "changes"));
    const more = button("t-btn icon quiet", { icon: "more", label: "More" });
    more.setAttribute("popovertarget", "more-menu");
    nodes.push(
      changed,
      more,
      menu("more-menu", [
        menuItem("Rename", { icon: "edit", on: now((s) => void rename(s)) }),
        menuItem(s.unread ? "Mark as read" : "Mark as unread", { icon: "eye-off", on: now((s) => host.read(s.id, s.unread)) }),
        menuItem("Details", { icon: "info", on: () => showSide("details") }),
        menuItem(s.archived ? "Take out of the archive" : "Archive", { icon: "archive", on: now(archive) }),
        "sep",
        menuItem("Delete", { icon: "delete", danger: true, on: now((s) => void remove(s)) }),
      ]),
    );
  }
  redraw($("head"), nodes);
}

export async function rename(s: Session) {
  const title = await askText({ title: "Rename this session", value: s.title, ok: "Rename", required: true });
  if (title) host.rename(s.id, title);
}

export function archive(s: Session) {
  const on = !s.archived;
  host.archive(s.id, on);
  if (on) {
    toast("Archived", { action: { label: "Undo", run: () => host.archive(s.id, false) } });
    if (s.id === ui.openId) go.select(ui.shown.find((id) => id !== s.id) ?? null, false);
  }
}

export async function remove(s: Session) {
  const yes = await ask({ title: "Delete this session?", body: "Its conversation is removed from the host. Files it changed stay as they are.", ok: "Delete", danger: true });
  if (!yes) return;
  const gone = host.remove(s.id);
  if (gone) toast("Deleted", { action: { label: "Undo", run: () => host.restore(gone.session, gone.at) } });
  else toast("Deleted");
}
