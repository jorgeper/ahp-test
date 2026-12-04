/* The pane beside the conversation: the files a session changed, or its details. */

import { Sheet } from "tofu";
import { count, drawDiff, fold } from "./chat.ts";
import { $, ago, button, ico, make, seg } from "./dom.ts";
import { drawHead } from "./head.ts";
import { agentOf, changes, current, folds, host, modelName, type SideTab, ui, wide } from "./state.ts";
import type { Session } from "./types.ts";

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

export function drawSide() {
  const pane = $("side");
  const s = current();
  if (!ui.side || !s || s.draft) {
    pane.hidden = true;
    return;
  }
  const bar = make("header", "t-bar solid");
  const row = make("div", "t-bar-in bar-row");
  const n = changes(s).length;
  row.append(
    seg<SideTab>("Show", [["changes", n ? `Changes ${n}` : "Changes"], ["details", "Details"]], ui.side, (tab) => {
      ui.side = tab;
      drawSide();
      drawHead();
    }),
    make("span", "t-spacer"),
    button("t-btn icon quiet", { icon: "close", label: "Close", on: () => showSide(ui.side!) }),
  );
  bar.append(row);
  const body = make("div", "side-body");
  body.append(...sideBody(s, ui.side));
  const scroller = make("div", "t-app-scroll");
  scroller.append(body);
  pane.hidden = false;
  pane.replaceChildren(bar, scroller);
}

/** Opens the pane on what is asked for, or closes it when that is already showing. Where there is no room for
 *  a third pane, the same thing comes up on a sheet. */
export function showSide(tab: SideTab) {
  const s = current();
  if (!s || s.draft) return;
  if (wide.matches) {
    ui.side = ui.side === tab ? null : tab;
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
