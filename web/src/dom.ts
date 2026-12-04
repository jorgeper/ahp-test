/* Small helpers for making elements. Everything on the page is made from nodes, never from markup in a
   string, because what an agent writes must never run as part of the page. */

import type { IconName } from "tofu";

export const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

export function make<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
}

/** One of tofu's icons, the size of the words around it unless a size is given. */
export function ico(name: IconName, size?: number): HTMLElement {
  const node = document.createElement("tofu-icon");
  node.setAttribute("name", name);
  if (size) node.setAttribute("size", String(size));
  return node;
}

type ButtonOptions = { icon?: IconName; text?: string; label?: string; on?: (event: MouseEvent) => void };

export function button(cls: string, o: ButtonOptions): HTMLButtonElement {
  const b = make("button", cls);
  b.type = "button";
  if (o.icon) b.append(ico(o.icon));
  if (o.text) b.append(make("span", "", o.text));
  if (o.label) {
    b.setAttribute("aria-label", o.label);
    b.title = o.label;
  }
  if (o.on) b.addEventListener("click", o.on);
  return b;
}

/** A menu that pops up under its button: tofu places it and closes it when an item is chosen. */
export function menu(id: string, items: (HTMLElement | "sep" | string)[]): HTMLElement {
  const box = make("div", "t-menu");
  box.id = id;
  box.setAttribute("popover", "");
  for (const item of items) {
    if (item === "sep") box.append(make("div", "t-menu-sep"));
    else if (typeof item === "string") box.append(make("div", "t-menu-label", item));
    else box.append(item);
  }
  // Tofu puts a menu under its button. One whose button is at the foot of the window has no room there, so
  // it goes above instead.
  box.addEventListener("toggle", (event) => {
    if ((event as ToggleEvent).newState !== "open") return;
    const opener = document.querySelector(`[popovertarget="${CSS.escape(id)}"]`);
    if (!opener) return;
    const at = opener.getBoundingClientRect();
    const size = box.getBoundingClientRect();
    if (size.bottom > innerHeight - 8) box.style.top = `${Math.max(8, Math.round(at.top - size.height - 6))}px`;
  });
  return box;
}

export function menuItem(text: string, o: { icon?: IconName; sub?: string; current?: boolean; danger?: boolean; on: () => void }): HTMLElement {
  const b = make("button", "t-menu-item" + (o.danger ? " danger" : ""));
  b.type = "button";
  if (o.icon) b.append(ico(o.icon));
  const words = make("span", "", text);
  if (o.sub) words.append(make("small", "", o.sub));
  b.append(words);
  if (o.current) {
    b.setAttribute("aria-current", "true");
    const tick = ico("check");
    tick.style.marginLeft = "auto";
    b.append(tick);
  }
  b.addEventListener("click", o.on);
  return b;
}

/** A segmented control: one of a few choices. */
export function seg<T extends string>(label: string, choices: [T, string][], now: T, pick: (choice: T) => void, small = true): HTMLElement {
  const box = make("div", small ? "t-seg small" : "t-seg");
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", label);
  for (const [value, words] of choices) {
    const b = make("button", "", words);
    b.type = "button";
    b.setAttribute("aria-pressed", String(value === now));
    b.addEventListener("click", () => {
      for (const o of box.querySelectorAll("button")) o.setAttribute("aria-pressed", String(o === b));
      pick(value);
    });
    box.append(b);
  }
  return box;
}

/** "2m", "3h", "Tue": how long ago, in as few letters as a row has room for. */
export function ago(then: number, now = Date.now()): string {
  const mins = Math.round((now - then) / 60000);
  if (mins < 1) return "now";
  if (mins < 60) return `${mins}m`;
  if (mins < 60 * 24) return `${Math.round(mins / 60)}h`;
  if (mins < 60 * 24 * 7) return new Date(then).toLocaleDateString(undefined, { weekday: "short" });
  return new Date(then).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** "0:42", "3:07": how long something has run. */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** "48s", "2m 5s": how long something took. */
export function took(seconds: number): string {
  const s = Math.max(1, Math.round(seconds));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

/** The last name of a path: the folder itself. */
export function base(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
}

/** Whether two nodes would look and read the same. An icon draws itself once it is on the page, so one that
 *  is there and one that is not yet are the same when they name the same icon. */
function same(a: Node, b: Node): boolean {
  if (a.nodeType !== b.nodeType || a.nodeName !== b.nodeName) return false;
  if (!(a instanceof Element) || !(b instanceof Element)) return a.nodeValue === b.nodeValue;
  if (a.nodeName === "TOFU-ICON") return a.getAttribute("name") === b.getAttribute("name") && a.getAttribute("size") === b.getAttribute("size");
  const names = a.getAttributeNames();
  if (names.length !== b.getAttributeNames().length || names.some((name) => a.getAttribute(name) !== b.getAttribute(name))) return false;
  if (a.childNodes.length !== b.childNodes.length) return false;
  for (let i = 0; i < a.childNodes.length; i++) if (!same(a.childNodes[i]!, b.childNodes[i]!)) return false;
  return true;
}

/** Makes `old` look like `fresh`, touching only what differs. What stays the same stays the same node, so
 *  a selection in it, how far it was scrolled and whether it was open are kept while an answer streams in.
 *  Where the two cannot be matched up child by child, the fresh one takes the old one's place.
 *
 *  A node that is kept keeps what it does when pressed. So a control that changed is never mended, only
 *  replaced, and neither is anything whose `data-key` (the session, turn or step it stands for) changed. */
export function patch(old: Element, fresh: Element): void {
  if (same(old, fresh)) return;
  const elementsOnly = (e: Element) => e.childElementCount > 0 && e.childNodes.length === e.childElementCount;
  const key = (e: Element) => (e instanceof HTMLElement ? e.dataset.key : undefined);
  const control = /^(BUTTON|A|INPUT|TEXTAREA|SELECT|SUMMARY)$/.test(old.nodeName);
  if (old.nodeName !== fresh.nodeName || key(old) !== key(fresh) || control || !elementsOnly(old) || !elementsOnly(fresh)) {
    // Output that was being followed at its end is followed still; read further up, it stays there.
    const top = old.scrollTop;
    const atEnd = old.scrollHeight - old.scrollTop - old.clientHeight < 8;
    old.replaceWith(fresh);
    if (fresh.scrollHeight > fresh.clientHeight) fresh.scrollTop = atEnd ? fresh.scrollHeight : top;
    return;
  }
  for (const name of old.getAttributeNames()) if (!fresh.hasAttribute(name)) old.removeAttribute(name);
  for (const name of fresh.getAttributeNames()) if (old.getAttribute(name) !== fresh.getAttribute(name)) old.setAttribute(name, fresh.getAttribute(name)!);
  const was = [...old.children];
  const now = [...fresh.children];
  now.forEach((child, i) => (was[i] ? patch(was[i], child) : old.append(child)));
  for (const gone of was.slice(now.length)) gone.remove();
}
