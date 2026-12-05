/* The pane beside the conversation: the files a session changed, or its details. */

import { Sheet } from "tofu";
import { count, drawDiff, fold } from "./chat.ts";
import { ask } from "tofu";
import { $, ago, button, ico, make, seg } from "./dom.ts";
import { drawHead } from "./head.ts";
import { agentOf, changes, current, folds, host, modelName, type SideTab, ui, wide } from "./state.ts";
import type { ChangedFile, ChangeOp, Changes, Custom, DiffLine, Session } from "./types.ts";

const sideSheet = new Sheet({ tall: true });

/** The lines of the files' changes, as they were fetched: by session, changeset, file and its counts, so a file
 *  that changes again is fetched again. */
const fetched = new Map<string, DiffLine[]>();
const asking = new Set<string>();

function linesOf(s: Session, set: string, file: ChangedFile, again: () => void): DiffLine[] {
  const key = `${s.id}|${set}|${file.id}|${file.added}|${file.removed}`;
  const had = fetched.get(key);
  if (had || asking.has(key)) return had ?? [];
  asking.add(key);
  void host.diff(s.id, file.id).then((lines) => {
    asking.delete(key);
    fetched.set(key, lines);
    if (lines.length) again();
  });
  return [];
}

async function operate(s: Session, op: ChangeOp, file?: ChangedFile) {
  const name = file ? (file.file.split(/[\\/]/).pop() ?? file.file) : "all files";
  if (op.confirm && !(await ask({ title: `${op.label}?`, body: op.confirm.replaceAll("{0}", name), ok: op.label, danger: /discard|undo|revert|delete/i.test(op.id) }))) return;
  host.changeOp(s.id, op.id, file?.id);
}

const opIcon = (op: ChangeOp) => (/accept|keep/i.test(op.id) ? "check" : /discard|undo|revert/i.test(op.id) ? "undo" : "more");

/** The changes as the host gathers them: its changesets to choose from, the files of the one looked at, and
 *  what it offers to do with them. */
function gatheredBody(s: Session, g: Changes, again: () => void): Node[] {
  const out: Node[] = [];
  if (g.sets.length > 1 && g.set) out.push(seg<string>("Which changes", g.sets.map((c) => [c.id, c.label]), g.set, (set) => host.watchChanges(s.id, set)));
  const files = g.files ?? [];
  const ops = (g.operations ?? []).filter((o) => o.state !== "off");
  if (g.state === "failed") out.push(make("div", "side-note danger", g.error ?? "The host could not work out the changes."));
  if (!files.length) {
    const empty = make("div", "t-empty");
    empty.append(ico("file-text", 32), make("b", "", g.set ? "No files here" : "Looking…"), g.set ? (g.sets.find((c) => c.id === g.set)?.description ?? "") : "");
    return [...out, empty];
  }
  const sum = make("div", "side-sum");
  sum.append(make("span", "", files.length === 1 ? "1 file changed" : `${files.length} files changed`), count({ added: files.reduce((n, f) => n + f.added, 0), removed: files.reduce((n, f) => n + f.removed, 0) }));
  for (const op of ops.filter((o) => o.all)) sum.append(button("t-btn small", { text: op.label, on: () => void operate(s, op) }));
  const list = make("div", "p-acts");
  const perFile = ops.filter((o) => o.file);
  // Lines are fetched for a handful of files; a long list shows names and counts.
  const few = files.length <= 12;
  for (const file of files) {
    const lead = make("span", "p-mark");
    lead.append(ico(file.how === "added" ? "add" : file.how === "removed" ? "delete" : "file-text"));
    const end = make("span", "p-act-end");
    const chev = ico("chevron-right");
    chev.classList.add("p-act-chev");
    end.append(count(file), chev);
    const body: Node[] = [drawDiff({ file: file.file, added: file.added, removed: file.removed, lines: few && g.set ? linesOf(s, g.set, file, again) : [] }, false)];
    if (perFile.length) {
      const acts = make("div", "side-file-acts");
      for (const op of perFile) acts.append(button("t-btn small", { icon: opIcon(op), text: op.label.replace(/ changes$/i, ""), on: () => void operate(s, op, file) }));
      body.push(acts);
    }
    const name = make("span", "p-act-what", s.cwd && file.file.startsWith(s.cwd) && /[\\/]/.test(file.file[s.cwd.length] ?? "") ? file.file.slice(s.cwd.length + 1) : file.file);
    name.title = file.file;
    list.append(fold(`side:${s.id}:${file.id}`, folds, files.length <= 3, "p-act side-file", [lead, name, end], body));
  }
  return [...out, sum, list];
}

const holdsWords: Record<string, string> = { skill: "Skills", rule: "Rules", agent: "Agents", hook: "Hooks", prompt: "Prompts", mcpServer: "MCP servers" };
const stateWords = { ready: "Running", starting: "Starting", stopped: "Stopped", "sign-in": "Needs sign-in", failed: "Failed" } as const;

function customSwitch(s: Session, c: Custom): HTMLInputElement {
  const input = make("input", "t-switch small");
  input.type = "checkbox";
  input.checked = c.on;
  input.dataset.key = `sw:${c.id}`;
  input.setAttribute("aria-label", `${c.name}, in this session`);
  // The fold it sits in must not open or close with it.
  input.addEventListener("click", (event) => event.stopPropagation());
  input.addEventListener("change", () => host.customize(s.id, c.id, input.checked));
  return input;
}

function serverEnd(s: Session, c: Custom): Node[] {
  if (!c.state) return [];
  const chip = make("span", `t-chip ${c.state === "ready" ? "ok" : c.state === "failed" ? "danger" : c.state === "stopped" ? "" : "warn"}`, stateWords[c.state]);
  if (c.error) chip.title = c.error;
  const run = c.state === "stopped" || c.state === "failed";
  const act = button("t-btn small quiet", { text: run ? "Start" : "Stop", on: (event) => (event.stopPropagation(), host.mcpServer(s.id, c.id, run)) });
  return c.state === "sign-in" ? [chip] : [chip, act];
}

/** What the session is given beyond its agent, each with a switch for this session. */
function toolsBody(s: Session): Node[] {
  const all = s.customs ?? [];
  // A folder with nothing in it is nothing to turn on or off.
  const shown = all.filter((c) => c.kind !== "directory" || c.children?.length);
  if (!shown.length) {
    const empty = make("div", "t-empty");
    empty.append(ico("settings", 32), make("b", "", "Nothing extra"), "Skills, rules, plugins and MCP servers this session can use are listed here.");
    return [empty];
  }
  const list = make("div", "p-acts");
  for (const c of shown) {
    const kids = c.children ?? [];
    const lead = make("span", "p-mark");
    lead.append(ico(c.kind === "mcpServer" ? "server" : c.kind === "plugin" ? "flask" : "folder"));
    const what = make("span", "p-act-what");
    const sub = c.kind === "mcpServer" ? "MCP server" : c.kind === "plugin" ? "Plugin" : `${holdsWords[c.holds ?? ""] ?? "Folder"} · ${c.where ?? c.name}`;
    what.append(make("span", "", c.kind === "directory" ? `${holdsWords[c.holds ?? ""] ?? c.name} (${kids.length})` : c.name), make("small", "side-tool-sub", c.kind === "directory" ? (c.where ?? c.name) : sub));
    const end = make("span", "p-act-end");
    end.append(...serverEnd(s, c), customSwitch(s, c));
    if (!kids.length) {
      const row = make("div", "p-act side-tool");
      row.dataset.key = `tool:${c.id}`;
      const line = make("div", "side-tool-line");
      line.append(lead, what, end);
      row.append(line);
      list.append(row);
      continue;
    }
    const chev = ico("chevron-right");
    chev.classList.add("p-act-chev");
    end.append(chev);
    const rows = kids.map((k) => {
      const r = make("div", "side-tool-kid");
      r.dataset.key = `kid:${k.id}`;
      const words = make("span", "side-tool-words");
      words.append(make("span", "", k.name));
      if (k.description) {
        const d = make("small", "", k.description);
        d.title = k.description;
        words.append(d);
      }
      const kidEnd = make("span", "p-act-end");
      kidEnd.append(...serverEnd(s, k), customSwitch(s, k));
      r.append(words, kidEnd);
      // What is in something turned off is off with it.
      if (!c.on) r.classList.add("off");
      return r;
    });
    list.append(fold(`tool:${s.id}:${c.id}`, folds, false, "p-act side-tool", [lead, what, end], rows));
  }
  return [make("div", "side-note", "Turned on or off for this session only."), list];
}

function sideBody(s: Session, tab: SideTab, again: () => void = drawSide): Node[] {
  if (tab === "tools") return toolsBody(s);
  if (tab === "changes" && s.gathered?.sets.length) return gatheredBody(s, s.gathered, again);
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

/** Fills the sheet again, while one is up. */
let sheetFill: (() => void) | null = null;
export function refreshSheet() {
  if (sheetFill && document.querySelector(".side-body")?.isConnected) sheetFill();
}

/** The session whose gathered changes the host is asked to keep telling. */
let watched: string | null = null;

/** Asks the host for the open session's changes while they are shown, and lets go of them when they are not. */
function watch(s: Session | undefined, shown: boolean) {
  const want = shown && s?.gathered?.sets.length ? s.id : null;
  if (want === watched && (!want || s?.gathered?.set)) return;
  if (watched && watched !== want && host.find(watched)) host.unwatchChanges(watched);
  // Asked once: the answer comes as the session's changes, and this is then drawn again.
  if (want && want !== watched) host.watchChanges(want);
  watched = want;
}

export function drawSide() {
  const pane = $("side");
  const s = current();
  watch(s, ui.side === "changes" && !!s && !s.draft);
  if (!ui.side || !s || s.draft) {
    pane.hidden = true;
    return;
  }
  const bar = make("header", "t-bar solid");
  const row = make("div", "t-bar-in bar-row");
  const n = s.gathered?.set ? (s.gathered.files?.length ?? 0) : changes(s).length;
  row.append(
    seg<SideTab>("Show", [["changes", n ? `Changes ${n}` : "Changes"], ...(s.customs?.length ? ([["tools", "Tools"]] as [SideTab, string][]) : []), ["details", "Details"]], ui.side, (tab) => {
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
  if (tab === "changes" && s.gathered?.sets.length && !s.gathered.set) host.watchChanges(s.id);
  const body = make("div", "side-body");
  // On a sheet the body is filled again when the changes or their lines arrive.
  const fill = () => body.replaceChildren(...sideBody(host.find(s.id) ?? s, tab, fill));
  sheetFill = fill;
  sideSheet.open({
    title: tab === "changes" ? "Changes" : tab === "tools" ? "Tools" : "Details",
    draw: () => {
      fill();
      return body;
    },
  });
}
