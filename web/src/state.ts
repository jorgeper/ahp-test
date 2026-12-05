/* What every part of the page shares: the host behind it, the few elements they all draw into, and what the
   person has chosen (`ui`). The parts are `list.ts`, `head.ts`, `thread.ts`, `composer.ts` and `side.ts`;
   `main.ts` ties them together and listens to the keyboard. */

import type { Host } from "./api.ts";
import { appWire, BridgeHost, socketWire } from "./bridge.ts";
import type { Folds } from "./chat.ts";
import { $, patch } from "./dom.ts";
import { MockHost } from "./host.ts";
import { seed } from "./seed.ts";
import type { AskPart, Diff, Session, ToolPart } from "./types.ts";

export const params = new URLSearchParams(location.search);
export const wire = appWire() ?? (params.has("core") ? socketWire() : null);
export const mock = wire ? null : new MockHost(seed());
export const host: Host = mock ?? new BridgeHost(wire!);
if (mock && params.has("pace")) mock.pace = Number(params.get("pace"));
document.documentElement.classList.toggle("real", host.real);

export const app = $("app");
export const scroll = $("scroll");
export const thread = $("thread");
export const folds: Folds = new Map();
export const wide = matchMedia("(min-width: 1180px)");
export const phone = matchMedia("(max-width: 759.98px)");
export const DAY = 24 * 60 * 60 * 1000;

export type Filter = "all" | "needs" | "running";
export type SideTab = "changes" | "tools" | "details";

/** What the person has chosen on the page. */
export const ui = {
  /** The session that is open. */
  openId: null as string | null,
  filter: "all" as Filter,
  showArchived: false,
  /** What the pane beside the conversation shows, when it is open. */
  side: null as SideTab | null,
  /** Files to send along with the next message. */
  attached: [] as string[],
  /** The sessions in the list, in the order shown: what J and K move through. */
  shown: [] as string[],
};

/** What the parts ask of the page as a whole. `main.ts` fills these in. */
export const go = {
  select: (_id: string | null, _show = true): void => {},
  newSession: (): void => {},
  /** Puts words in the field to be sent, in place of what is there. */
  write: (_text: string): void => {},
};

export const current = () => host.find(ui.openId);
export const agentOf = (s: Session) => host.view.agents.find((a) => a.id === s.agent);
/** The model's name as a person reads it. A real host that was not told which to use picks its own. */
export const modelName = (s: Session) => agentOf(s)?.models.find((m) => m.id === s.model)?.name ?? (s.model || (host.real ? "Default model" : ""));
/** A folder as it is shown: a home folder is written short. */
export const folderName = (path: string) => path.replace(/^\/Users\/[^/]+/, "~");
export const busy = (s: Session) => s.status === "running" || s.status === "needs-you";

export function waitingTool(s: Session): ToolPart | undefined {
  return s.turns.at(-1)?.parts.find((p): p is ToolPart => p.kind === "tool" && p.state === "waiting");
}

/** What the agent asked and nobody has answered yet. */
export function waitingAsk(s: Session): AskPart | undefined {
  return s.turns.at(-1)?.parts.find((p): p is AskPart => p.kind === "ask" && p.state === "waiting");
}

/** Every file the session changed, with all its edits together. */
export function changes(s: Session): Diff[] {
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

export const nearBottom = () => scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 90;
export const toBottom = () => (scroll.scrollTop = scroll.scrollHeight);

/** Draws `nodes` in `box`, leaving alone what is already as it should be: the row with the keyboard's focus,
 *  a menu that is open, a field being typed in. What a kept node does when pressed is what it did before, so
 *  nothing drawn this way may remember more of a session than its id. */
export function redraw(box: HTMLElement, nodes: Node[]) {
  const fresh = box.cloneNode(false) as HTMLElement;
  fresh.append(...nodes);
  const active = document.activeElement;
  const focused = active instanceof HTMLElement && box.contains(active) ? active.closest<HTMLElement>("[data-key]")?.dataset.key : undefined;
  // The box itself always stays: others hold on to it. With nothing in it to mend, it is filled anew.
  const mendable = (e: Element) => e.childElementCount > 0 && e.childNodes.length === e.childElementCount;
  if (mendable(box) && mendable(fresh)) patch(box, fresh);
  else box.replaceChildren(...fresh.childNodes);
  // The row the keyboard was on may have been drawn anew: it keeps the focus.
  if (focused && !document.activeElement?.closest("[data-key]")) {
    const again = [...document.querySelectorAll<HTMLElement>(`#${box.id} [data-key]`)].find((node) => node.dataset.key === focused);
    again?.querySelector("button")?.focus();
  }
}
