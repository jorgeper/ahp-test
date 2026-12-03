/* The app: a list of sessions, the conversation open beside it, and a pane of changes and details. It reads
   the host's view and asks the host for things. The host is the core when there is one to talk to (inside the
   Mac app, or `?core` in a browser served by `bun run dev`), and otherwise the mock. */

import { ask, askText, getTheme, setTheme, Sheet, toast } from "tofu";
import { count, drawDiff, drawTurn, fold, type ChatActs, type Folds } from "./chat.ts";
import { $, ago, base, button, clock, ico, make, menu, menuItem, seg } from "./dom.ts";
import type { Host } from "./api.ts";
import { appWire, BridgeHost, socketWire } from "./bridge.ts";
import { clearConnect, connectForm } from "./connect.ts";
import { MockHost } from "./host.ts";
import { Palette, type Command } from "./palette.ts";
import { seed } from "./seed.ts";
import { makeSettings } from "./settings.ts";
import type { Diff, Part, Session, ToolPart } from "./types.ts";

const params = new URLSearchParams(location.search);
const wire = appWire() ?? (params.has("core") ? socketWire() : null);
const mock = wire ? null : new MockHost(seed());
const host: Host = mock ?? new BridgeHost(wire!);
if (mock && params.has("pace")) mock.pace = Number(params.get("pace"));
document.documentElement.classList.toggle("real", host.real);

const app = $("app");
const scroll = $("scroll");
const thread = $("thread");
const folds: Folds = new Map();
const wide = matchMedia("(min-width: 1180px)");
const phone = matchMedia("(max-width: 759.98px)");
const DAY = 24 * 60 * 60 * 1000;

type Filter = "all" | "needs" | "running";
type SideTab = "changes" | "details";

let openId: string | null = null;
let filter: Filter = "all";
let showArchived = false;
let side: SideTab | null = null;
let attached: string[] = [];
/** The sessions in the list, in the order shown: what J and K move through. */
let shown: string[] = [];

const current = () => host.find(openId);
const agentOf = (s: Session) => host.view.agents.find((a) => a.id === s.agent);
/** The model's name as a person reads it. A real host that was not told which to use picks its own. */
const modelName = (s: Session) => agentOf(s)?.models.find((m) => m.id === s.model)?.name ?? (s.model || (host.real ? "Default model" : ""));
/** A folder as it is shown: a home folder is written short. */
const folderName = (path: string) => path.replace(/^\/Users\/[^/]+/, "~");
const busy = (s: Session) => s.status === "running" || s.status === "needs-you";

function waitingTool(s: Session): ToolPart | undefined {
  return s.turns.at(-1)?.parts.find((p): p is ToolPart => p.kind === "tool" && p.state === "waiting");
}

/** Every file the session changed, with all its edits together. */
function changes(s: Session): Diff[] {
  const files = new Map<string, Diff>();
  for (const turn of s.turns) {
    for (const part of turn.parts) {
      if (part.kind !== "tool" || part.state !== "done") continue;
      for (const diff of part.diffs ?? []) {
        const had = files.get(diff.file);
        if (had) files.set(had.file, { file: had.file, added: had.added + diff.added, removed: had.removed + diff.removed, lines: [...had.lines, ...diff.lines] });
        else files.set(diff.file, diff);
      }
    }
  }
  return [...files.values()];
}

const plain = (md: string) => md.replace(/```[\s\S]*?```/g, " ").replace(/[#*`>|]/g, "").replace(/\s+/g, " ").trim();

/** What a row says under the title: what the session is doing, wants, or last said. */
function about(s: Session): { text: string; tone: "" | "warn" | "danger" } {
  const turn = s.turns.at(-1);
  if (s.draft) return { text: "Not started yet", tone: "" };
  // A real host sends a conversation only once it is opened: until then a row says what the host says of it.
  if (!turn) {
    if (!host.real) return { text: "Not started yet", tone: "" };
    if (s.status === "needs-you") return { text: s.activity ?? "Waiting for your answer", tone: "warn" };
    if (s.status === "error") return { text: s.activity ?? "The last turn failed", tone: "danger" };
    return { text: s.activity ?? (s.status === "running" ? "Working…" : folderName(s.cwd)), tone: "" };
  }
  const wait = waitingTool(s);
  if (wait) return { text: wait.tool === "edit" ? `Wants to edit ${wait.diffs?.[0]?.file ?? "a file"}` : wait.input ? `Wants to run ${wait.input}` : (wait.question ?? wait.title), tone: "warn" };
  const last = turn.parts.at(-1);
  if (s.status === "running") return { text: !last ? "Starting…" : last.kind === "tool" ? last.title : last.kind === "thinking" ? "Thinking…" : "Writing…", tone: "" };
  if (s.status === "error") {
    const error = turn.parts.findLast((p): p is Extract<Part, { kind: "error" }> => p.kind === "error");
    return { text: error?.text ?? "The last turn failed", tone: "danger" };
  }
  const said = turn.parts.findLast((p): p is Extract<Part, { kind: "markdown" }> => p.kind === "markdown");
  return { text: plain(said?.text ?? turn.prompt), tone: "" };
}

/** A colour for a folder, the same every time, dark enough for white letters. */
function tileColour(name: string): string {
  const hues = [212, 262, 330, 14, 176, 140];
  let sum = 0;
  for (const ch of name) sum = (sum * 31 + ch.charCodeAt(0)) >>> 0;
  return `hsl(${hues[sum % hues.length]} 44% 42%)`;
}

// ---------- The list ----------

const filterSeg = seg<Filter>("Show", [["all", "All"], ["needs", "Needs you"], ["running", "Working"]], filter, (f) => {
  filter = f;
  drawList();
});
$("filter").append(filterSeg);

function sessionRow(s: Session): HTMLElement {
  const li = make("li");
  const row = make("button", s.unread ? "t-item unread" : "t-item");
  row.type = "button";
  if (s.id === openId) row.setAttribute("aria-current", "true");
  const lead = make("span", "t-item-lead");
  const tile = make("span", "t-tile folder-tile", base(s.cwd).slice(0, 2));
  tile.style.setProperty("--tile", tileColour(base(s.cwd)));
  tile.title = s.cwd;
  lead.append(tile);
  const main = make("span", "t-item-main");
  const say = about(s);
  main.append(make("span", "t-item-title", s.title || "New session"), make("span", `t-item-sub ${say.tone}`, say.text));
  const end = make("span", "t-item-end");
  if (s.status === "needs-you") end.append(make("span", "t-dot warn live"));
  else if (s.status === "running") end.append(make("span", "t-spinner"));
  else if (s.status === "error") end.append(make("span", "t-dot danger"));
  else if (s.unread) end.append(make("span", "t-dot dot-new"));
  end.append(make("span", "", ago(s.updated)));
  row.append(lead, main, end);
  row.addEventListener("click", () => select(s.id));
  li.append(row);
  return li;
}

function drawList() {
  const all = host.view.sessions;
  const live = all.filter((s) => !s.archived);
  const needs = live.filter((s) => s.status === "needs-you");
  const running = live.filter((s) => s.status === "running");
  const [, needsButton, runningButton] = filterSeg.querySelectorAll("button");
  if (needsButton) needsButton.textContent = needs.length ? `Needs you ${needs.length}` : "Needs you";
  if (runningButton) runningButton.textContent = running.length ? `Working ${running.length}` : "Working";

  const groups: [string, Session[]][] = [];
  if (filter === "needs") groups.push(["Needs you", needs]);
  else if (filter === "running") groups.push(["Working", running]);
  else {
    const rest = live.filter((s) => !busy(s));
    const today = new Date().setHours(0, 0, 0, 0);
    groups.push(
      ["Needs you", needs],
      ["Working", running],
      ["Today", rest.filter((s) => s.updated >= today)],
      ["Yesterday", rest.filter((s) => s.updated < today && s.updated >= today - DAY)],
      ["Earlier", rest.filter((s) => s.updated < today - DAY)],
    );
    if (showArchived) groups.push(["Archived", all.filter((s) => s.archived)]);
  }

  const out: Node[] = [];
  shown = [];
  for (const [name, sessions] of groups) {
    if (!sessions.length) continue;
    sessions.sort((a, b) => b.updated - a.updated);
    const head = make("div", "p-list-head", name);
    const list = make("ul", "t-list nav");
    list.append(...sessions.map(sessionRow));
    shown.push(...sessions.map((s) => s.id));
    out.push(head, list);
  }
  if (!out.length) {
    const empty = make("div", "t-empty");
    if (filter !== "all") empty.append(ico("check", 32), make("b", "", filter === "needs" ? "Nothing needs you" : "Nothing is running"), "Sessions show here when they do.");
    else if (!host.view.host.connected) empty.append(ico("cloud", 32), make("b", "", "No host yet"), "Sessions show here once a host is connected.");
    else empty.append(ico("chat", 32), make("b", "", "No sessions yet"), "Start one with the + above.");
    out.push(empty);
  }
  const archived = all.filter((s) => s.archived).length;
  if (filter === "all" && archived) {
    const more = make("div", "t-more");
    more.append(
      button("t-btn quiet small", {
        text: showArchived ? "Hide archived" : `Show ${archived} archived`,
        on: () => {
          showArchived = !showArchived;
          drawList();
        },
      }),
    );
    out.push(more);
  }
  $("sessions").replaceChildren(...out);

  const h = host.view.host;
  const dot = make("span", h.connected ? "t-dot ok" : "t-dot warn live");
  $("hostline").replaceChildren(dot, make("span", "", h.connected ? `${h.name} · ${h.via} · protocol ${h.protocol}` : host.setup ? "No host" : `${h.name} · not connected`), make("kbd", "not-phone", "⌘K"));
  $("me-dot").className = h.connected ? "t-dot ok" : "t-dot warn";
  $("me-dot").title = h.connected ? "Connected" : "Not connected";
  document.title = needs.length ? `(${needs.length}) Agents` : "Agents";
}

// ---------- The bar over the conversation ----------

function drawHead() {
  const s = current();
  const back = button("t-btn icon quiet only-phone", { icon: "chevron-left", label: "Back to the list", on: () => (app.dataset.show = "list") });
  if (!s) return $("head").replaceChildren(back);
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
    changed.setAttribute("aria-pressed", String(side === "changes"));
    const more = button("t-btn icon quiet", { icon: "more", label: "More" });
    more.setAttribute("popovertarget", "more-menu");
    nodes.push(
      changed,
      more,
      menu("more-menu", [
        menuItem("Rename", { icon: "edit", on: () => void rename(s) }),
        menuItem(s.unread ? "Mark as read" : "Mark as unread", { icon: "eye-off", on: () => host.read(s.id, s.unread) }),
        menuItem("Details", { icon: "info", on: () => showSide("details") }),
        menuItem(s.archived ? "Take out of the archive" : "Archive", { icon: "archive", on: () => archive(s) }),
        "sep",
        menuItem("Delete", { icon: "delete", danger: true, on: () => void remove(s) }),
      ]),
    );
  }
  $("head").replaceChildren(...nodes);
}

async function rename(s: Session) {
  const title = await askText({ title: "Rename this session", value: s.title, ok: "Rename", required: true });
  if (title) host.rename(s.id, title);
}

function archive(s: Session) {
  const on = !s.archived;
  host.archive(s.id, on);
  if (on) {
    toast("Archived", { action: { label: "Undo", run: () => host.archive(s.id, false) } });
    if (s.id === openId) select(shown.find((id) => id !== s.id) ?? null, false);
  }
}

async function remove(s: Session) {
  const yes = await ask({ title: "Delete this session?", body: "Its conversation is removed from the host. Files it changed stay as they are.", ok: "Delete", danger: true });
  if (!yes) return;
  const gone = host.remove(s.id);
  if (gone) toast("Deleted", { action: { label: "Undo", run: () => host.restore(gone.session, gone.at) } });
  else toast("Deleted");
}

// ---------- The conversation ----------

const acts: ChatActs = {
  confirm: (yes, option) => openId && host.confirm(openId, yes, option),
  always: (part) => {
    toast(part.tool === "edit" ? "Edits in this session will not be asked about again" : `${part.input?.split(" ").slice(0, 2).join(" ")} will not be asked about again`);
    if (openId) host.confirm(openId, true);
  },
  retry: (turn) => {
    const s = current();
    if (!s) return;
    if (busy(s)) toast("A turn is running. Stop it first, or wait for it.");
    else {
      host.send(s.id, turn.prompt, turn.files);
      toBottom();
    }
  },
};

const nearBottom = () => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 90;
const toBottom = () => (scroll.scrollTop = scroll.scrollHeight);

function welcome(s: Session): HTMLElement {
  const box = make("div", "welcome");
  const where = make("p");
  where.append("The agent works in a folder on ", make("b", "", host.view.host.name), ". It asks before it changes a file or runs a command.");
  const picks = make("div", "welcome-picks");
  // On a real host any of its folders will do, so it is typed, with the ones used before on offer.
  const folders = host.real ? make("input", "t-input small folder-input") : make("select", "t-select small");
  folders.setAttribute("aria-label", "Folder");
  if (folders instanceof HTMLInputElement) {
    const known = make("datalist");
    known.id = "known-folders";
    for (const f of host.view.folders) known.append(make("option", "", f));
    folders.setAttribute("list", known.id);
    folders.value = s.cwd;
    folders.placeholder = "A folder on the host";
    folders.spellcheck = false;
    folders.autocapitalize = "off";
    folders.addEventListener("input", () => host.setFolder(s.id, folders.value));
    picks.append(known);
  } else {
    for (const f of host.view.folders) {
      const o = make("option", "", folderName(f));
      o.value = f;
      o.selected = f === s.cwd;
      folders.append(o);
    }
    folders.addEventListener("change", () => host.setFolder(s.id, folders.value));
  }
  picks.append(
    seg<string>("Agent", host.view.agents.map((a) => [a.id, a.name]), s.agent, (a) => host.setAgent(s.id, a), false),
    folders,
  );
  box.append(make("h1", "", "What should we work on?"), where, picks);
  const agent = agentOf(s);
  if (agent && !agent.signedIn) {
    const banner = make("div", "t-banner warn");
    if (host.real) banner.append(ico("lock"), make("span", "t-spacer", `${agent.name} is not signed in on this host yet. Sign in to it on the host's own machine first.`));
    else banner.append(ico("lock"), make("span", "t-spacer", `${agent.name} is not signed in on this host yet.`), button("t-btn small", { text: "Sign in", on: () => toast(`Would sign in to ${agent.name} on the host`) }));
    box.append(banner);
  }
  const ideas = make("div", "welcome-ideas");
  for (const idea of ["Explain how this project is laid out", "Make the greeting friendlier, and test it", "Run the build and tell me why it fails"]) {
    ideas.append(
      button("t-btn small", {
        text: idea,
        on: () => {
          input.value = idea;
          grow();
          input.focus();
        },
      }),
    );
  }
  box.append(ideas);
  return box;
}

let lastSetup = "";

function drawThread(stick = false) {
  const s = current();
  if (host.setup) {
    thread.className = "";
    thread.style.height = "100%";
    // The form is kept while the person types in it.
    if (!thread.querySelector(".connect") || lastSetup !== JSON.stringify(host.setup)) thread.replaceChildren(connectForm(host));
    lastSetup = JSON.stringify(host.setup);
    return;
  }
  if (lastSetup) clearConnect();
  lastSetup = "";
  if (!s) {
    const empty = make("div", "t-empty");
    empty.append(ico("chat", 32), make("b", "", "No session open"), "Choose one from the list, or start a new one.", button("t-btn primary", { icon: "add", text: "New session", on: newSession }));
    thread.className = "";
    thread.style.height = "";
    thread.replaceChildren(empty);
    return;
  }
  if (s.draft) {
    thread.className = "";
    thread.style.height = "100%";
    thread.replaceChildren(welcome(s));
    return;
  }
  const near = nearBottom();
  thread.className = "p-thread";
  thread.style.height = "";
  thread.replaceChildren(...s.turns.map((t) => drawTurn(t, s, agentOf(s), folds, acts)));
  if (stick || near) toBottom();
}

/** Words are arriving: only the turn they belong to is drawn again. */
function drawLastTurn() {
  const s = current();
  const turn = s?.turns.at(-1);
  const old = turn && thread.querySelector(`[data-turn="${turn.id}"]`);
  if (!s || !turn || !old) return drawThread();
  const near = nearBottom();
  old.replaceWith(drawTurn(turn, s, agentOf(s), folds, acts));
  if (near) toBottom();
}

// ---------- The composer ----------

const input = make("textarea");
const withs = make("div", "p-composer-with");
const modelLabel = make("span");
const attachButton = button("t-btn icon quiet", { icon: "add", label: "Add a file from the folder" });
const sendButton = button("t-btn icon primary", { label: "Send", on: () => sendOrStop() });
const hint = make("div", "composer-hint");
const attachMenu = menu("attach-menu", []);
const modelMenu = menu("model-menu", []);

function buildComposer() {
  const box = make("div", "p-composer");
  input.rows = 1;
  input.setAttribute("aria-label", "Message");
  const row = make("div", "p-composer-row");
  const attach = attachButton;
  attach.setAttribute("popovertarget", "attach-menu");
  // Sending files along is only drawn so far: the core does not do it yet.
  attach.hidden = host.real;
  const model = make("button", "p-pick");
  model.type = "button";
  model.setAttribute("popovertarget", "model-menu");
  model.setAttribute("aria-label", "Model");
  model.append(modelLabel, ico("chevron-down"));
  row.append(attach, model, make("span", "t-spacer"), sendButton);
  box.append(withs, input, row);
  $("composer").append(box, hint, attachMenu, modelMenu);
  input.addEventListener("input", grow);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      submit();
    }
  });
}

/** The field is as tall as what is written in it, up to a part of the window. */
function grow() {
  input.style.height = "auto";
  input.style.height = `${input.scrollHeight}px`;
}

function drawAttached() {
  withs.replaceChildren(
    ...attached.map((file) => {
      const chip = make("button", "t-chip muted");
      chip.type = "button";
      chip.title = "Take it away";
      chip.append(ico("file-text"), file, ico("close"));
      chip.addEventListener("click", () => {
        attached = attached.filter((f) => f !== file);
        drawAttached();
      });
      return chip;
    }),
  );
}

function syncComposer() {
  const s = current();
  $("composer").hidden = !s || Boolean(host.setup);
  if (!s) return;
  const on = host.view.host.connected;
  const working = busy(s);
  // When a yes or no is asked and nothing is being written, the keys Y and D must not land in the field.
  if (waitingTool(s) && document.activeElement === input && !input.value.trim()) input.blur();
  input.disabled = !on;
  input.placeholder = !on ? "Not connected to the host" : s.draft ? "Describe what you want done" : s.status === "needs-you" ? "Waiting for your answer above" : working ? "The agent is working. Stop it to say something else." : "Reply, or ask for something else";
  modelLabel.textContent = modelName(s);
  const stop = make("span", "stop-square");
  sendButton.replaceChildren(working ? stop : ico("up"));
  sendButton.className = working ? "t-btn icon" : "t-btn icon primary";
  sendButton.setAttribute("aria-label", working ? "Stop (Esc)" : "Send");
  sendButton.title = working ? "Stop (Esc)" : "Send";
  sendButton.disabled = !on;
  const agent = agentOf(s);
  const keys = make("span", "not-phone");
  keys.append(make("kbd", "", "Enter"), " to send · ", make("kbd", "", "Shift"), " ", make("kbd", "", "Enter"), " for a new line");
  hint.replaceChildren(keys, make("span", "", `${agent?.name ?? s.agent} on ${host.view.host.name} · ${folderName(s.cwd)}`));
  modelMenu.replaceChildren(make("div", "t-menu-label", `${agent?.name ?? s.agent}'s models`), ...(agent?.models ?? []).map((m) => menuItem(m.name, { current: m.id === s.model, on: () => host.setModel(s.id, m.id) })));
  const files = ["package.json", "README.md", "src/app.ts", "tests/app.test.ts"];
  attachMenu.replaceChildren(
    make("div", "t-menu-label", `From ${base(s.cwd)}`),
    ...files.map((f) =>
      menuItem(f, {
        icon: "file-text",
        on: () => {
          if (!attached.includes(f)) attached.push(f);
          drawAttached();
          input.focus();
        },
      }),
    ),
    make("div", "t-menu-sep"),
    menuItem("Choose another file…", { icon: "folder", on: () => toast("Would open the host's folder to choose from") }),
  );
}

function submit() {
  const s = current();
  const text = input.value.trim();
  if (!s || !text) return;
  if (busy(s)) return void toast("A turn is running. Stop it first, or wait for it.");
  host.send(s.id, text, attached);
  input.value = "";
  attached = [];
  drawAttached();
  grow();
  toBottom();
}

function sendOrStop() {
  const s = current();
  if (s && busy(s)) host.cancel(s.id);
  else submit();
}

// ---------- The side pane ----------

const sideSheet = new Sheet({ tall: true });

function sideBody(s: Session, tab: SideTab): Node[] {
  if (tab === "changes") {
    const files = changes(s);
    if (!files.length) {
      const empty = make("div", "t-empty");
      empty.append(ico("file-text", 32), make("b", "", "No files changed"), "Edits the agent makes in this session are gathered here.");
      return [empty];
    }
    const sum = make("div", "side-sum");
    sum.append(make("span", "", files.length === 1 ? "1 file changed" : `${files.length} files changed`), count({ added: files.reduce((n, f) => n + f.added, 0), removed: files.reduce((n, f) => n + f.removed, 0) }));
    const list = make("div", "p-acts");
    for (const file of files) {
      const lead = make("span", "p-mark");
      lead.append(ico("file-text"));
      const end = make("span", "p-act-end");
      const chev = ico("chevron-right");
      chev.classList.add("p-act-chev");
      end.append(count(file), chev);
      list.append(fold(`side:${s.id}:${file.file}`, folds, files.length <= 3, "p-act side-file", [lead, make("span", "p-act-what", file.file), end], [drawDiff(file, false)]));
    }
    return [sum, list];
  }
  const details = make("dl", "t-details");
  const add = (name: string, value: string, cls = "") => {
    const row = make("div");
    row.append(make("dt", "", name), make("dd", cls, value));
    details.append(row);
  };
  const steps = s.turns.reduce((n, t) => n + t.parts.filter((p) => p.kind === "tool").length, 0);
  add("Agent", agentOf(s)?.name ?? s.agent);
  add("Model", modelName(s));
  add("Folder", s.cwd, "mono wide");
  if (s.branch) add("Branch", s.branch, "mono");
  add("Host", `${host.view.host.name} · ${host.view.host.via}`);
  add("Turns", String(s.turns.length));
  add("Steps taken", String(steps));
  add("Last change", `${ago(s.updated)} ago`.replace("now ago", "Just now"));
  const copy = make("div", "t-copy");
  const value = make("input", "t-input t-copy-value");
  value.readOnly = true;
  value.value = host.real ? s.id : `ahp-session:/${s.id}`;
  value.setAttribute("aria-label", "Session address");
  const press = button("t-btn icon small quiet", { icon: "copy", label: "Copy" });
  press.dataset.copy = "";
  copy.append(value, press);
  return [details, make("div", "side-label", "Session address"), copy];
}

function drawSide() {
  const pane = $("side");
  const s = current();
  if (!side || !s || s.draft) {
    pane.hidden = true;
    return;
  }
  const bar = make("header", "t-bar solid");
  const row = make("div", "t-bar-in bar-row");
  const n = changes(s).length;
  row.append(
    seg<SideTab>("Show", [["changes", n ? `Changes ${n}` : "Changes"], ["details", "Details"]], side, (tab) => {
      side = tab;
      drawSide();
      drawHead();
    }),
    make("span", "t-spacer"),
    button("t-btn icon quiet", { icon: "close", label: "Close", on: () => showSide(side!) }),
  );
  bar.append(row);
  const body = make("div", "side-body");
  body.append(...sideBody(s, side));
  const scroller = make("div", "t-app-scroll");
  scroller.append(body);
  pane.hidden = false;
  pane.replaceChildren(bar, scroller);
}

/** Opens the pane on what is asked for, or closes it when that is already showing. Where there is no room for
 *  a third pane, the same thing comes up on a sheet. */
function showSide(tab: SideTab) {
  const s = current();
  if (!s || s.draft) return;
  if (wide.matches) {
    side = side === tab ? null : tab;
    drawSide();
    drawHead();
    return;
  }
  sideSheet.open({
    title: tab === "changes" ? "Changes" : "Details",
    draw: () => {
      const body = make("div", "side-body");
      body.append(...sideBody(s, tab));
      return body;
    },
  });
}

// ---------- Choosing, and keeping everything drawn ----------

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

function select(id: string | null, show = true) {
  const before = current();
  openId = id;
  host.select(id);
  attached = [];
  drawAttached();
  // A new session that was never written to is not kept.
  if (before?.draft && before.id !== id) host.remove(before.id);
  if (id) host.read(id, true);
  if (show) app.dataset.show = "main";
  drawAll();
  // A session that waits for a yes or no is answered with Y or D, which the field would swallow.
  const s = current();
  if (id && !phone.matches && !(s && waitingTool(s))) input.focus();
  else input.blur();
}

function newSession() {
  select(host.draft().id);
}

/** A real host's most recent session is opened once, when its list first comes, if there is room to show it. */
let opened = false;

host.onChange(({ id, list }) => {
  if (openId && !host.find(openId)) return select(shown.find((s) => host.find(s)) ?? null, false);
  if (host.real && !opened && !openId && host.view.host.connected && host.view.sessions.length) {
    opened = true;
    const first = host.view.sessions.filter((s) => !s.archived).sort((a, b) => b.updated - a.updated)[0];
    if (first && !phone.matches) return select(first.id, false);
  }
  if (!list) {
    if (id === openId) drawLastTurn();
    return;
  }
  drawList();
  if (id === null) drawStrip();
  if (id === openId || id === null) {
    drawHead();
    drawThread();
    syncComposer();
    drawSide();
  }
});

host.onAlert(({ session, why }) => {
  const words = why === "needs-you" ? "needs you" : why === "error" ? "failed" : "is finished";
  toast(`“${session.title}” ${words}`, { tone: why === "error" ? "bad" : undefined, action: { label: "Open", run: () => select(session.id) } });
});

host.onNotice((text) => toast(text, { tone: "bad" }));
host.onOpen((id) => {
  if (host.find(id)) select(id);
});

// How long things have been running, kept true once a second.
setInterval(() => {
  for (const node of document.querySelectorAll<HTMLElement>("[data-since]")) node.textContent = clock((Date.now() - Number(node.dataset.since)) / 1000);
}, 1000);

// ---------- Settings, the palette and the keyboard ----------

const settings = makeSettings(host);
$("me").addEventListener("click", () => settings.open());
$("new").addEventListener("click", newSession);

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
  else if (key === "j" || key === "k" || key === "arrowdown" || key === "arrowup") {
    const at = shown.indexOf(openId ?? "");
    const next = shown[Math.max(0, Math.min(shown.length - 1, at + (key === "j" || key === "arrowdown" ? 1 : -1)))];
    if (next && next !== openId) select(next, !phone.matches);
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
if (params.get("side") === "changes" || params.get("side") === "details") showSide(params.get("side") as SideTab);
if (params.has("palette")) openPalette();
if (params.has("settings")) settings.open(params.get("settings") || undefined);
if (mock && !params.has("still")) mock.start();
