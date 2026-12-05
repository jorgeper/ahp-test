/* The app: a list of sessions, the conversation open beside it, and a pane of changes and details. It reads
   the host's view and asks the host for things. The host is the core when there is one to talk to (inside the
   Mac app, or `?core` in a browser served by `bun run dev`), and otherwise the mock.

   This file ties the parts together: choosing a session, drawing again when the host says something changed,
   the palette and the keyboard. What is shared between the parts is in `state.ts`. */

import { getTheme, setTheme, toast } from "tofu";
import { buildComposer, drawAttached, grow, input, syncComposer } from "./composer.ts";
import { openAutomations } from "./automations.ts";
import { $, base, button, clock, ico, make } from "./dom.ts";
import { archive, drawHead, rename } from "./head.ts";
import { drawList } from "./list.ts";
import { Palette, type Command } from "./palette.ts";
import { makeSettings } from "./settings.ts";
import { drawSide, refreshSheet, showSide } from "./side.ts";
import { terminalOpen, toggleTerminal } from "./terminal.ts";
import { app, busy, current, go, host, mock, params, phone, type SideTab, ui, waitingTool } from "./state.ts";
import { drawLastTurn, drawThread } from "./thread.ts";

function drawStrip() {
  const h = host.view.host;
  if (h.connected || host.setup) return $("strip").replaceChildren();
  const strip = make("div", "t-banner strip warn");
  strip.setAttribute("role", "status");
  if (!host.real) strip.append(make("span", "t-spinner"), make("span", "", `Lost the connection to ${h.name}. Trying again…`), button("t-btn small quiet", { text: "Connect now", on: () => host.connect(true) }));
  else if (host.problem) strip.append(ico("offline"), make("span", "t-spacer", `Not connected to ${h.name}: ${host.problem}`), button("t-btn small quiet", { text: "Change host", on: () => host.connect(false) }), button("t-btn small", { text: "Connect now", on: () => host.connect(true) }));
  else strip.append(make("span", "t-spinner"), make("span", "", "Connecting to the host…"));
  $("strip").replaceChildren(strip);
}

function drawAll() {
  drawList();
  drawHead();
  drawStrip();
  drawThread(true);
  syncComposer();
  drawSide();
}

/** What was being written in each session, kept while another one is looked at. */
const unsent = new Map<string, string>();

function select(id: string | null, show = true) {
  const before = current();
  if (ui.openId !== id) {
    if (ui.openId && input.value.trim()) unsent.set(ui.openId, input.value);
    else if (ui.openId) unsent.delete(ui.openId);
    input.value = (id && (unsent.get(id) || host.find(id)?.hostDraft)) || "";
  }
  ui.openId = id;
  host.select(id);
  ui.attached = [];
  drawAttached();
  // A new session that was never written to is not kept.
  if (before?.draft && before.id !== id) host.remove(before.id);
  if (id) host.read(id, true);
  if (show) app.dataset.show = "main";
  drawAll();
  grow();
  // A session that waits for a yes or no is answered with Y or D, which the field would swallow.
  const s = current();
  if (id && !phone.matches && !(s && waitingTool(s))) input.focus();
  else input.blur();
}

function newSession() {
  select(host.draft().id);
}

go.write = (text) => {
  input.value = text;
  grow();
  input.focus();
};

// What is being written is told to the host once the typing rests, so another app on the same chat has it;
// what was written there shows here when this field is empty.
let resting: ReturnType<typeof setTimeout> | undefined;
input.addEventListener("input", () => {
  clearTimeout(resting);
  const id = ui.openId;
  resting = setTimeout(() => id && id === ui.openId && host.draftText(id, input.value), 900);
});
host.onDraft((id, text) => {
  if (id === ui.openId && text && !input.value.trim() && document.activeElement !== input) {
    input.value = text;
    grow();
  }
});

go.select = select;
go.newSession = newSession;

/** A real host's most recent session is opened once, when its list first comes, if there is room to show it. */
let opened = false;

host.onChange(({ id, list }) => {
  if (ui.openId && !host.find(ui.openId)) return select(ui.shown.find((s) => host.find(s)) ?? null, false);
  if (wanted && host.find(wanted)) {
    const id = wanted;
    wanted = null;
    opened = true;
    return select(id);
  }
  if (host.real && !opened && !ui.openId && host.view.host.connected && host.view.sessions.length) {
    opened = true;
    const first = host.view.sessions.filter((s) => !s.archived).sort((a, b) => b.updated - a.updated)[0];
    if (first && !phone.matches) return select(first.id, false);
  }
  if (!list) {
    if (id === ui.openId) drawLastTurn();
    return;
  }
  drawList();
  if (id === null) drawStrip();
  if (id === ui.openId || id === null) {
    drawHead();
    drawThread();
    syncComposer();
    drawSide();
    refreshSheet();
  }
});

host.onAlert(({ session, why }) => {
  const words = why === "needs-you" ? "needs you" : why === "error" ? "failed" : "is finished";
  toast(`“${session.title}” ${words}`, { tone: why === "error" ? "bad" : undefined, action: { label: "Open", run: () => select(session.id) } });
});

host.onNotice((text, tone) => toast(text, tone === "info" ? {} : { tone: "bad" }));
/** A session the app asked for before the host had listed it: opened when it shows up. */
let wanted: string | null = null;
host.onOpen((id) => {
  if (host.find(id)) select(id);
  else wanted = id;
});

// How long things have been running, kept true once a second.
setInterval(() => {
  for (const node of document.querySelectorAll<HTMLElement>("[data-since]")) node.textContent = clock((Date.now() - Number(node.dataset.since)) / 1000);
}, 1000);

// ---------- Settings, the palette and the keyboard ----------

const settings = makeSettings(host);
$("me").addEventListener("click", () => settings.open());
$("new").addEventListener("click", newSession);

// Automations are offered where the host has them.
$("automations").addEventListener("click", openAutomations);
host.onAutomations(() => {
  $("automations").hidden = !host.automations.supported;
  // Sessions an automation started say so by its name.
  drawHead();
});

const palette = new Palette();
$("find").addEventListener("click", openPalette);

function openPalette() {
  const s = current();
  const commands: Command[] = [{ name: "New session", icon: "add", hint: "N", group: "Actions", run: newSession }];
  if (s && !s.draft) {
    commands.push(
      { name: "Show changes", icon: "file-text", group: "Actions", run: () => showSide("changes") },
      { name: "Show details", icon: "info", group: "Actions", run: () => showSide("details") },
      { name: "Rename this session", icon: "edit", group: "Actions", run: () => void rename(s) },
      { name: s.archived ? "Take this session out of the archive" : "Archive this session", icon: "archive", group: "Actions", run: () => archive(s) },
    );
  }
  if (host.terminals) commands.push({ name: terminalOpen() ? "Close the terminal" : "Open a terminal on the host", icon: "terminal", group: "Actions", run: toggleTerminal });
  if (host.automations.supported) commands.push({ name: "Automations", icon: "clock", group: "Actions", run: openAutomations });
  commands.push(
    { name: "Settings", icon: "settings", group: "Actions", run: () => settings.open() },
    { name: getTheme() === "dark" ? "Use the light theme" : "Use the dark theme", icon: getTheme() === "dark" ? "sun" : "moon", group: "Actions", run: () => setTheme(getTheme() === "dark" ? "light" : "dark") },
  );
  for (const one of host.view.sessions.filter((x) => !x.draft).sort((a, b) => b.updated - a.updated)) {
    commands.push({ name: one.title, icon: one.archived ? "archive" : "chat", hint: base(one.cwd), group: "Sessions", run: () => select(one.id) });
  }
  if (host.real) commands.push({ name: "Change host", icon: "server", group: "Actions", run: () => host.connect(false) });
  else
    commands.push(
      host.view.host.connected
        ? { name: "Lose the connection to the host", icon: "offline", group: "Try in this mock", run: () => host.connect(false) }
        : { name: "Connect to the host again", icon: "cloud", group: "Try in this mock", run: () => host.connect(true) },
      { name: "Start everything over", icon: "refresh", group: "Try in this mock", run: () => location.reload() },
    );
  palette.open(commands);
}

host.onCommand((name) => {
  if (name === "settings") settings.open();
  else if (name === "find") openPalette();
  else if (name === "new" && !host.setup) newSession();
});

document.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    openPalette();
    return;
  }
  if (document.querySelector("dialog[open], .t-menu:popover-open")) return;
  // Keys that belong to a word being composed are not commands.
  if (event.isComposing || event.keyCode === 229) return;
  const s = current();
  if (event.key === "Escape" && s && busy(s)) {
    event.preventDefault();
    host.cancel(s.id);
    return;
  }
  const typing = event.target instanceof HTMLElement && event.target.matches("input, textarea, select, [contenteditable]");
  if (typing || event.metaKey || event.ctrlKey || event.altKey) {
    if (event.key === "Escape" && event.target === input) input.blur();
    return;
  }
  const key = event.key.toLowerCase();
  if (host.setup) return;
  if (key === "n") newSession();
  else if (key === "/") input.focus();
  else if ((key === "y" || key === "d") && s && waitingTool(s)) host.confirm(s.id, key === "y");
  // J and K move through the list. The arrows are left to scroll the conversation.
  else if (key === "j" || key === "k") {
    const at = ui.shown.indexOf(ui.openId ?? "");
    const next = ui.shown[Math.max(0, Math.min(ui.shown.length - 1, at + (key === "j" ? 1 : -1)))];
    if (next && next !== ui.openId) select(next, !phone.matches);
  } else return;
  event.preventDefault();
});

// ---------- Start ----------

buildComposer();
if (host.real) {
  // The picture and name in the corner are the mock's made-up person.
  $("me").querySelector(".t-avatar")?.replaceWith(ico("server"));
  select(null, false);
} else if (params.has("new")) newSession();
else select(host.find(params.get("open")) ? params.get("open") : "s-redirect", params.has("show"));
if (params.get("side") === "changes" || params.get("side") === "details" || params.get("side") === "tools") showSide(params.get("side") as SideTab);
if (params.has("palette")) openPalette();
if (params.has("settings")) settings.open(params.get("settings") || undefined);
if (mock && !params.has("still")) mock.start();
