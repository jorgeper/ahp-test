/* Drawing a conversation: each turn is what was said, then the parts of the answer in the order they came. */

import type { IconName } from "tofu";
import { button, clock, ico, make, took } from "./dom.ts";
import { markdown } from "./md.ts";
import type { Agent, Diff, Part, Session, ToolPart, Turn } from "./types.ts";

/** What the conversation can ask for. */
export type ChatActs = {
  /** `option` is one of the host's own answers, when it offered some. */
  /** Answers the tool call the card is for. */
  confirm: (part: ToolPart, yes: boolean, option?: string) => void;
  /** Only where "do not ask again" can be kept: a host that offers no such answer is not given the button. */
  always?: (part: ToolPart) => void;
  retry: (turn: Turn) => void;
};

/** Which steps the person opened or closed by hand; the rest open and close by themselves. */
export type Folds = Map<string, boolean>;

const toolIcon: Record<ToolPart["tool"], IconName> = { shell: "terminal", read: "file-text", edit: "edit", search: "search", fetch: "cloud", other: "activity" };

/** Every file a tool call changed, as one count. */
const total = (diffs: Diff[]) => ({ added: diffs.reduce((n, d) => n + d.added, 0), removed: diffs.reduce((n, d) => n + d.removed, 0) });

export function drawDiff(diff: Diff, head = true): HTMLElement {
  const box = make("div", "p-diff");
  if (head) {
    const top = make("div", "p-diff-head");
    top.append(ico("file-text"), make("span", "", diff.file), count(diff));
    box.append(top);
  }
  // Without its lines, a diff is the file's name and its counts.
  if (!diff.lines.length) return box;
  const body = make("div", "p-diff-body");
  for (const line of diff.lines) {
    const row = make("div", line.t === "+" ? "add" : line.t === "-" ? "del" : line.t === "@" ? "at" : "");
    row.dataset.sign = line.t === "@" || line.t === " " ? "" : line.t === "-" ? "−" : "+";
    row.textContent = line.text || " ";
    body.append(row);
  }
  box.append(body);
  return box;
}

export function count(diff: { added: number; removed: number }): HTMLElement {
  const box = make("span", "p-count");
  if (diff.added) box.append(make("span", "add", `+${diff.added}`));
  if (diff.removed) box.append(make("span", "del", `−${diff.removed}`));
  return box;
}

function mark(part: ToolPart): HTMLElement {
  const box = make("span", "p-mark");
  if (part.state === "running" || part.state === "preparing") box.append(make("span", "t-spinner"));
  else if (part.state === "failed") {
    box.classList.add("danger");
    box.append(ico("error"));
  } else if (part.state === "denied") box.append(ico("close"));
  else box.append(ico(toolIcon[part.tool]));
  return box;
}

/** A fold: a row that opens. It stays as the person left it; otherwise `open` decides. */
export function fold(id: string, folds: Folds, open: boolean, cls: string, summary: Node[], body: Node[]): HTMLElement {
  const d = make("details", cls);
  d.dataset.key = id;
  d.open = folds.get(id) ?? open;
  const s = make("summary");
  s.append(...summary);
  // The press comes before the fold moves, so this is where it is going.
  s.addEventListener("click", () => folds.set(id, !d.open));
  const b = make("div", "p-act-body");
  b.append(...body);
  d.append(s, b);
  return d;
}

function term(text: string, cmd = false): HTMLElement {
  return make("pre", cmd ? "p-term cmd" : "p-term", text);
}

function toolRow(part: ToolPart, folds: Folds): HTMLElement {
  const end = make("span", "p-act-end");
  const diffs = part.diffs ?? [];
  if (diffs.length) end.append(count(total(diffs)));
  if (part.state === "failed") end.append(make("span", "", "Failed"));
  else if (part.state === "denied") end.append(make("span", "", "Not allowed"));
  else if (part.state === "done" && part.seconds && part.seconds >= 2) end.append(make("span", "", took(part.seconds)));
  const what = make("span", "p-act-what", part.title);
  const body: Node[] = [];
  if (part.input) body.push(term(part.input, part.tool === "shell"));
  if (part.output) body.push(term(part.output));
  // One file's lines stand alone; several files, or a file with no lines to show, are named.
  for (const diff of diffs) if (diff.lines.length || diffs.length > 1) body.push(drawDiff(diff, diffs.length > 1 || !diff.lines.length));
  if (!body.length) {
    const row = make("div", "p-act");
    row.dataset.key = part.id;
    const s = make("summary");
    s.append(mark(part), what, end);
    row.append(s);
    return row;
  }
  const chev = ico("chevron-right");
  chev.classList.add("p-act-chev");
  end.append(chev);
  // A command that is running shows what it prints; an edit shows itself until the next thing happens.
  const open = part.state === "running" && part.tool === "shell";
  return fold(part.id, folds, open, "p-act", [mark(part), what, end], body);
}

function askCard(part: ToolPart, acts: ChatActs): HTMLElement {
  const card = make("div", "p-ask");
  card.dataset.key = part.id;
  card.setAttribute("role", "group");
  card.setAttribute("aria-label", "The agent asks for your answer");
  const title = make("div", "p-ask-title");
  title.append(ico("shield"), make("span", "", part.question ?? "Allow this?"));
  card.append(title);
  // An edit is asked about by the file it changes; what else it was given adds nothing.
  if (part.input && !(part.tool === "edit" && part.diffs?.length)) card.append(term(part.input, part.tool === "shell"));
  if (part.output) card.append(term(part.output));
  for (const diff of part.diffs ?? []) card.append(drawDiff(diff));
  const row = make("div", "p-ask-acts");
  // The host's own answers, when it offers some: the first yes is the one the Y key gives, the first no the D key.
  if (part.options?.length) {
    const yes = part.options.filter((o) => o.kind === "approve");
    const no = part.options.filter((o) => o.kind !== "approve");
    const one = (o: (typeof yes)[number], cls: string, key?: string) => {
      const b = button(cls, { text: o.label, on: () => acts.confirm(part, o.kind === "approve", o.id) });
      if (key) b.append(make("kbd", "", key));
      return b;
    };
    row.append(...yes.slice(1).map((o) => one(o, "t-btn quiet small")), make("span", "t-spacer"), ...no.map((o, i) => one(o, "t-btn", i === 0 ? "D" : undefined)), ...yes.slice(0, 1).map((o) => one(o, "t-btn primary", "Y")));
    card.append(row);
    return card;
  }
  if (part.result) {
    const deny = button("t-btn", { text: "Deny", on: () => acts.confirm(part, false) });
    deny.append(make("kbd", "", "D"));
    const allow = button("t-btn primary", { text: "Allow", on: () => acts.confirm(part, true) });
    allow.append(make("kbd", "", "Y"));
    row.append(make("span", "t-spacer"), deny, allow);
    card.append(row);
    return card;
  }
  const run = acts.always;
  const always = run
    ? button("t-btn quiet small", {
        text: part.tool === "edit" ? "Allow every edit in this session" : `Always allow ${part.input?.split(" ").slice(0, 2).join(" ") ?? "this"}`,
        on: () => run(part),
      })
    : "";
  const deny = button("t-btn", { text: "Deny", on: () => acts.confirm(part, false) });
  deny.append(make("kbd", "", "D"));
  const allow = button("t-btn primary", { text: part.tool === "edit" ? "Apply" : "Run", on: () => acts.confirm(part, true) });
  allow.append(make("kbd", "", "Y"));
  row.append(always, make("span", "t-spacer"), deny, allow);
  card.append(row);
  return card;
}

function prose(text: string, live: boolean): HTMLElement {
  const box = make("div", "p-prose");
  box.append(markdown(text));
  if (live) {
    let last = box.lastElementChild;
    if (last?.matches("ul, ol")) last = last.lastElementChild;
    if (last && !last.matches(".t-code, .p-prose-table")) last.classList.add("p-caret");
  }
  return box;
}

function drawParts(turn: Turn, folds: Folds, acts: ChatActs): Node[] {
  const out: Node[] = [];
  let group: HTMLElement | null = null;
  const running = turn.state === "running";
  turn.parts.forEach((part: Part, i) => {
    const last = i === turn.parts.length - 1;
    if (part.kind === "tool" && part.state !== "waiting") {
      if (!group) out.push((group = make("div", "p-acts")));
      group.append(toolRow(part, folds));
      return;
    }
    group = null;
    if (part.kind === "markdown") {
      if (part.text) out.push(prose(part.text, running && last));
    } else if (part.kind === "thinking") {
      const box = make("div", "p-acts");
      const m = make("span", "p-mark");
      const going = running && last && part.seconds === undefined;
      m.append(going ? make("span", "t-spinner") : ico("activity"));
      const chev = ico("chevron-right");
      chev.classList.add("p-act-chev");
      const end = make("span", "p-act-end");
      end.append(chev);
      const words = make("span", "p-act-what", going ? "Thinking" : `Thought for ${took(part.seconds ?? 1)}`);
      box.append(fold(`${turn.id}:${i}`, folds, false, "p-act quiet", [m, words, end], [make("div", "", part.text)]));
      out.push(box);
    } else if (part.kind === "tool") {
      out.push(askCard(part, acts));
    } else if (part.kind === "note") {
      out.push(make("div", "t-banner", part.text));
    } else {
      const banner = make("div", "t-banner danger");
      banner.setAttribute("role", "alert");
      banner.append(ico("error"), make("span", "t-spacer", part.text), button("t-btn small", { icon: "refresh", text: "Try again", on: () => acts.retry(turn) }));
      out.push(banner);
    }
  });
  return out;
}

export function drawTurn(turn: Turn, session: Session, agent: Agent | undefined, folds: Folds, acts: ChatActs): HTMLElement {
  const box = make("article", "p-turn");
  box.dataset.turn = box.dataset.key = turn.id;
  box.append(make("div", "p-said", turn.prompt));
  if (turn.files?.length) {
    const withs = make("div", "p-said-with");
    for (const f of turn.files) {
      const chip = make("span", "t-chip muted");
      chip.append(ico("file-text"), f);
      withs.append(chip);
    }
    box.append(withs);
  }
  const reply = make("div", "p-reply");
  reply.append(...drawParts(turn, folds, acts));
  const waiting = turn.parts.some((p) => p.kind === "tool" && p.state === "waiting");
  if (turn.state === "running" && !waiting) {
    const row = make("div", "working");
    const time = make("span", "", clock((Date.now() - (turn.started ?? Date.now())) / 1000));
    time.dataset.since = String(turn.started ?? Date.now());
    const hint = make("span", "not-phone");
    hint.append(" · ", make("kbd", "", "Esc"), " to stop");
    row.append(make("span", "t-spinner"), make("span", "", "Working"), time, hint);
    reply.append(row);
  }
  box.append(reply);
  if (turn.state !== "running") {
    const foot = make("div", "p-turn-foot");
    const model = agent?.models.find((m) => m.id === turn.model)?.name ?? turn.model;
    const words = [agent?.name ?? session.agent, model, turn.seconds === undefined ? undefined : took(turn.seconds)].filter(Boolean);
    if (turn.state === "cancelled") words.push("Stopped");
    foot.append(make("span", "", words.join(" · ")));
    const text = turn.parts.map((p) => (p.kind === "markdown" ? p.text : "")).filter(Boolean).join("\n\n");
    if (text) {
      const copy = button("t-btn icon small quiet", { icon: "copy", label: "Copy the answer" });
      copy.dataset.copy = text;
      foot.append(copy);
    }
    foot.append(button("t-btn icon small quiet", { icon: "refresh", label: "Ask again", on: () => acts.retry(turn) }));
    box.append(foot);
  }
  return box;
}
