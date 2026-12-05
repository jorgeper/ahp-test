/* The list of sessions down the side, and the line about the host under it. */

import { $, ago, base, button, ico, make, seg } from "./dom.ts";
import { busy, DAY, type Filter, folderName, go, host, redraw, ui, waitingAsk, waitingTool } from "./state.ts";
import type { Part, Session } from "./types.ts";

const plain = (md: string) => md.replace(/```[\s\S]*?```/g, " ").replace(/[#*`>|]/g, "").replace(/\s+/g, " ").trim();

/** What a row says under the title: what the session is doing, wants, or last said. */
function about(s: Session): { text: string; tone: "" | "warn" | "danger" } {
  // A real host keeps only the open conversation current: what is left of one seen earlier is old news.
  const turn = host.real && s.id !== ui.openId && !s.turns.at(-1)?.id.startsWith("pending-") ? undefined : s.turns.at(-1);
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
  const ask = waitingAsk(s);
  if (ask) return { text: ask.message ?? ask.questions[0]?.message ?? "Asks you something", tone: "warn" };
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

const filterSeg = seg<Filter>("Show", [["all", "All"], ["needs", "Needs you"], ["running", "Working"]], ui.filter, (f) => {
  ui.filter = f;
  drawList();
});
$("filter").append(filterSeg);

function sessionRow(s: Session): HTMLElement {
  const li = make("li");
  li.dataset.key = s.id;
  const row = make("button", s.unread ? "t-item unread" : "t-item");
  row.type = "button";
  if (s.id === ui.openId) row.setAttribute("aria-current", "true");
  const lead = make("span", "t-item-lead");
  const tile = make("span", "t-tile folder-tile", base(s.cwd).slice(0, 2));
  tile.style.setProperty("--tile", tileColour(base(s.cwd)));
  tile.title = s.cwd;
  lead.append(tile);
  const main = make("span", "t-item-main");
  const say = about(s);
  main.append(make("span", "t-item-title", s.title || "New session"), make("span", `t-item-sub ${say.tone}`, say.text));
  const end = make("span", "t-item-end");
  if (s.automation) {
    const by = ico("clock", 14);
    by.classList.add("row-auto");
    by.setAttribute("title", "Started by an automation");
    end.append(by);
  }
  if (s.status === "needs-you") end.append(make("span", "t-dot warn live"));
  else if (s.status === "running") end.append(make("span", "t-spinner"));
  else if (s.status === "error") end.append(make("span", "t-dot danger"));
  else if (s.unread) end.append(make("span", "t-dot dot-new"));
  end.append(make("span", "", ago(s.updated)));
  row.append(lead, main, end);
  row.addEventListener("click", () => go.select(s.id));
  li.append(row);
  return li;
}

export function drawList() {
  const all = host.view.sessions;
  const live = all.filter((s) => !s.archived);
  const needs = live.filter((s) => s.status === "needs-you");
  const running = live.filter((s) => s.status === "running");
  const [, needsButton, runningButton] = filterSeg.querySelectorAll("button");
  if (needsButton) needsButton.textContent = needs.length ? `Needs you ${needs.length}` : "Needs you";
  if (runningButton) runningButton.textContent = running.length ? `Working ${running.length}` : "Working";

  const groups: [string, Session[]][] = [];
  if (ui.filter === "needs") groups.push(["Needs you", needs]);
  else if (ui.filter === "running") groups.push(["Working", running]);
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
    if (ui.showArchived) groups.push(["Archived", all.filter((s) => s.archived)]);
  }

  const out: Node[] = [];
  ui.shown = [];
  for (const [name, sessions] of groups) {
    if (!sessions.length) continue;
    sessions.sort((a, b) => b.updated - a.updated);
    const head = make("div", "p-list-head", name);
    const list = make("ul", "t-list nav");
    list.append(...sessions.map(sessionRow));
    ui.shown.push(...sessions.map((s) => s.id));
    out.push(head, list);
  }
  if (!out.length) {
    const empty = make("div", "t-empty");
    if (ui.filter !== "all") empty.append(ico("check", 32), make("b", "", ui.filter === "needs" ? "Nothing needs you" : "Nothing is running"), "Sessions show here when they do.");
    else if (!host.view.host.connected) empty.append(ico("cloud", 32), make("b", "", "No host yet"), "Sessions show here once a host is connected.");
    else empty.append(ico("chat", 32), make("b", "", "No sessions yet"), "Start one with the + above.");
    out.push(empty);
  }
  const archived = all.filter((s) => s.archived).length;
  if (ui.filter === "all" && archived) {
    const more = make("div", "t-more");
    more.append(
      button("t-btn quiet small", {
        text: ui.showArchived ? "Hide archived" : `Show ${archived} archived`,
        on: () => {
          ui.showArchived = !ui.showArchived;
          drawList();
        },
      }),
    );
    out.push(more);
  }
  redraw($("sessions"), out);

  const h = host.view.host;
  const dot = make("span", h.connected ? "t-dot ok" : "t-dot warn live");
  $("hostline").replaceChildren(dot, make("span", "", h.connected ? `${h.name} · ${h.via} · protocol ${h.protocol}` : host.setup ? "No host" : `${h.name} · not connected`), make("kbd", "not-phone", "⌘K"));
  $("me-dot").className = h.connected ? "t-dot ok" : "t-dot warn";
  $("me-dot").title = h.connected ? "Connected" : "Not connected";
  document.title = needs.length ? `(${needs.length}) Agents` : "Agents";
}
