/* The bar over the conversation: what is open, what it is doing, and what can be done with it. */

import { ask, askText, toast } from "tofu";
import { $, base, button, clock, ico, make, menu, menuItem } from "./dom.ts";
import { startedBy } from "./automations.ts";
import { showSide } from "./side.ts";
import { toggleTerminal } from "./terminal.ts";
import { app, changes, current, go, host, modelName, redraw, ui } from "./state.ts";
import type { Session } from "./types.ts";

export function drawHead() {
  const s = current();
  const back = button("t-btn icon quiet only-phone", { icon: "chevron-left", label: "Back to the list", on: () => (app.dataset.show = "list") });
  if (!s) {
    drawChats();
    drawCanvases();
    return $("head").replaceChildren(back);
  }
  // The menu may be kept from an earlier drawing: its items look the session up when they are pressed.
  const now = (run: (s: Session) => void) => () => {
    const s = current();
    if (s) run(s);
  };
  const title = make("div", "bar-title");
  title.append(make("b", "", s.draft ? "New session" : s.title), make("small", "", [base(s.cwd), s.branch, s.draft ? "" : modelName(s), s.automation && `Started by ${startedBy(s.automation)}`].filter(Boolean).join(" · ")));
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
        ...(s.customs?.length ? [menuItem("Skills, plugins and servers", { icon: "settings", on: () => showSide("tools") })] : []),
        ...(host.terminals ? [menuItem("Terminal", { icon: "terminal", on: toggleTerminal })] : []),
        ...(host.manyChats ? [menuItem("New chat in this session", { icon: "chat", on: now((s) => host.chatNew(s.id)) })] : []),
        menuItem(s.archived ? "Take out of the archive" : "Archive", { icon: "archive", on: now(archive) }),
        "sep",
        menuItem("Delete", { icon: "delete", danger: true, on: now((s) => void remove(s)) }),
      ]),
    );
  }
  redraw($("head"), nodes);
  drawChats();
  drawCanvases();
}

/** What the agent shows beside the chat, each as a line with a way to open it. */
export function drawCanvases() {
  const s = current();
  const all = s?.canvases ?? [];
  const box = $("canvases");
  box.hidden = !all.length;
  if (box.hidden) return box.replaceChildren();
  const rows = all.map((c) => {
    const row = make("div", "canvas-row");
    row.dataset.key = c.id;
    const words = make("span", "canvas-words");
    words.append(make("b", "", c.title), make("small", "", [c.status, c.from && `from ${c.from}`].filter(Boolean).join(" · ")));
    row.append(ico("monitor"), words);
    if (c.url) {
      // A link, so the app hands it to the browser and a browser opens a tab.
      const open = make("a", "t-btn small", "Open");
      open.href = c.url;
      open.target = "_blank";
      open.rel = "noreferrer noopener";
      row.append(open);
    } else row.append(make("span", "t-chip muted", "Not available"));
    return row;
  });
  redraw(box, rows);
}

/** The session's chats as tabs, once it has more than the one it began with. */
export function drawChats() {
  const s = current();
  const chats = s?.chats ?? [];
  const box = $("chats");
  box.hidden = !s || chats.length < 2;
  if (!s || box.hidden) return box.replaceChildren();
  const tabs = make("div", "chat-tabs");
  tabs.setAttribute("role", "tablist");
  tabs.setAttribute("aria-label", "Chats in this session");
  chats.forEach((c, i) => {
    const tab = make("span", "chat-tab");
    tab.dataset.key = c.id;
    const open = button("chat-tab-name", { text: c.title || `Chat ${i + 1}`, on: () => host.chatSelect(s.id, c.id) });
    open.setAttribute("role", "tab");
    open.setAttribute("aria-selected", String(c.id === s.chat));
    if (c.status === "running") open.prepend(make("span", "t-spinner"));
    else if (c.status === "needs-you") open.prepend(make("span", "t-dot warn live"));
    tab.append(open, button("t-btn icon small quiet", { icon: "close", label: `Close ${c.title || `chat ${i + 1}`}`, on: () => void closeChat(s, c.id, c.title || `Chat ${i + 1}`) }));
    tabs.append(tab);
  });
  tabs.append(button("t-btn icon small quiet", { icon: "add", label: "New chat in this session", on: () => host.chatNew(s.id) }));
  redraw(box, [tabs]);
}

async function closeChat(s: Session, chat: string, name: string) {
  if (await ask({ title: `Close “${name}”?`, body: "Its conversation is removed from the host. The session's other chats stay.", ok: "Close", danger: true })) host.chatRemove(s.id, chat);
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
