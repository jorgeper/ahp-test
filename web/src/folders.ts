/* Choosing a folder on the host's machine by looking through its folders, in a dialog. */

import { button, ico, make } from "./dom.ts";
import { host } from "./state.ts";
import type { FolderList } from "./types.ts";

/** Opens on `from`, or on the folder the host starts in. Resolves with the folder chosen, or nothing. */
export function chooseFolder(from?: string): Promise<string | null> {
  const dialog = make("dialog", "t-dialog folders");
  const title = make("h2", "t-dialog-title", "Choose a folder");
  const where = make("div", "folders-where");
  const list = make("ul", "folders-list");
  const acts = make("div", "t-dialog-acts");
  const choose = button("t-btn primary", { text: "Choose this folder", on: () => dialog.close("ok") });
  acts.append(button("t-btn", { text: "Cancel", on: () => dialog.close() }), choose);
  dialog.append(title, where, list, acts);
  document.body.append(dialog);
  let shown: FolderList | null = null;
  let asked = 0;

  const row = (name: string, path: string, up = false) => {
    const li = make("li");
    const b = make("button", "folders-row");
    b.type = "button";
    b.append(ico(up ? "up" : "folder"), make("span", "", name));
    b.addEventListener("click", () => void show(path));
    li.append(b);
    return li;
  };

  async function show(path?: string) {
    const mine = ++asked;
    list.setAttribute("aria-busy", "true");
    const got = await host.folders(path);
    if (mine !== asked) return;
    list.removeAttribute("aria-busy");
    if (!got) {
      where.textContent = path ?? "";
      list.replaceChildren(make("li", "folders-note", "The host did not answer."));
      return;
    }
    // A folder that cannot be read leaves the dialog where it was, and says why.
    if (got.error && shown) {
      list.prepend(make("li", "folders-note danger", got.error));
      return;
    }
    shown = got;
    where.textContent = got.path;
    where.title = got.path;
    choose.disabled = Boolean(got.error);
    const rows: Node[] = [];
    if (got.parent) rows.push(row("Up one folder", got.parent, true));
    if (got.error) rows.push(make("li", "folders-note danger", got.error));
    else if (!got.folders.length) rows.push(make("li", "folders-note", "No folders in here."));
    rows.push(...got.folders.map((f) => row(f.name, f.path)));
    list.replaceChildren(...rows);
    list.scrollTop = 0;
  }

  void show(from?.trim() || undefined);
  dialog.showModal();
  return new Promise((done) => {
    dialog.addEventListener("close", () => {
      dialog.remove();
      done(dialog.returnValue === "ok" && shown ? shown.path : null);
    });
  });
}
