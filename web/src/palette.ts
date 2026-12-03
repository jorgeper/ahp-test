/* The palette: one field that finds any session and any action, and does it on Enter. */

import type { IconName } from "tofu";
import { ico, make } from "./dom.ts";

export type Command = { name: string; icon: IconName; hint?: string; group: string; run: () => void };

export class Palette {
  readonly dialog = make("dialog", "p-palette");
  #input = make("input");
  #list = make("div", "p-palette-list");
  #commands: Command[] = [];
  #shown: Command[] = [];
  #at = 0;

  constructor() {
    this.dialog.setAttribute("aria-label", "Find a session or an action");
    const find = make("div", "p-palette-find");
    this.#input.type = "text";
    this.#input.placeholder = "Find a session, or do something";
    this.#input.setAttribute("aria-label", "Find");
    find.append(ico("search"), this.#input);
    const foot = make("div", "p-palette-foot");
    for (const [key, words] of [["↑↓", "to move"], ["Enter", "to open"], ["Esc", "to close"]] as const) {
      const hint = make("span");
      hint.append(make("kbd", "", key), ` ${words}`);
      foot.append(hint);
    }
    this.dialog.append(find, this.#list, foot);
    document.body.append(this.dialog);
    this.#input.addEventListener("input", () => this.#draw());
    this.#input.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        this.#move(event.key === "ArrowDown" ? 1 : -1);
      } else if (event.key === "Enter") {
        event.preventDefault();
        this.#run(this.#shown[this.#at]);
      }
    });
    // A press outside it closes it.
    this.dialog.addEventListener("click", (event) => {
      if (event.target === this.dialog) this.dialog.close();
    });
  }

  open(commands: Command[]) {
    this.#commands = commands;
    this.#input.value = "";
    this.#draw();
    if (!this.dialog.open) this.dialog.showModal();
    this.#input.focus();
  }

  #run(command: Command | undefined) {
    if (!command) return;
    this.dialog.close();
    command.run();
  }

  #move(by: number) {
    if (!this.#shown.length) return;
    this.#at = (this.#at + by + this.#shown.length) % this.#shown.length;
    this.#list.querySelectorAll(".t-menu-item").forEach((item, i) => {
      item.setAttribute("aria-selected", String(i === this.#at));
      if (i === this.#at) item.scrollIntoView({ block: "nearest" });
    });
  }

  #draw() {
    const words = this.#input.value.toLowerCase().split(/\s+/).filter(Boolean);
    this.#shown = this.#commands.filter((c) => words.every((w) => `${c.name} ${c.hint ?? ""} ${c.group}`.toLowerCase().includes(w)));
    this.#at = 0;
    this.#list.replaceChildren();
    let group = "";
    this.#shown.forEach((c, i) => {
      if (c.group !== group) this.#list.append(make("div", "t-menu-label", (group = c.group)));
      const item = make("button", "t-menu-item");
      item.type = "button";
      item.setAttribute("aria-selected", String(i === 0));
      item.append(ico(c.icon), make("span", "", c.name));
      if (c.hint) item.append(make("i", "", c.hint));
      item.addEventListener("click", () => this.#run(c));
      this.#list.append(item);
    });
    if (!this.#shown.length) this.#list.append(make("div", "t-empty", "Nothing by that name"));
  }
}
