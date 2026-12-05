/* The conversation itself, or what stands in its place: the form that asks for a host, the welcome to a new
   session. */

import { ask, toast } from "tofu";
import { drawTurn, type ChatActs } from "./chat.ts";
import { grow, input, yieldKeys } from "./composer.ts";
import { clearConnect, connectForm } from "./connect.ts";
import { button, ico, make, patch, seg } from "./dom.ts";
import { chooseFolder } from "./folders.ts";
import { agentOf, busy, current, folderName, folds, go, host, nearBottom, redraw, thread, toBottom, ui } from "./state.ts";
import type { Session } from "./types.ts";

const acts: ChatActs = {
  confirm: (part, yes, option) => ui.openId && host.confirm(ui.openId, yes, option, part.id),
  // A real host is only told yes or no: "do not ask again" is offered where the host offers it itself.
  always: host.real
    ? undefined
    : (part) => {
        toast(part.tool === "edit" ? "Edits in this session will not be asked about again" : `${part.input?.split(" ").slice(0, 2).join(" ")} will not be asked about again`);
        if (ui.openId) host.confirm(ui.openId, true, undefined, part.id);
      },
  answer: (part, answers) => ui.openId && host.answer(ui.openId, part.id, answers),
  edit: host.rewinds
    ? async (turn) => {
        const s = current();
        if (!s) return;
        if (busy(s)) return void toast("A turn is running. Stop it first, or wait for it.");
        const at = s.turns.findIndex((t) => t.id === turn.id);
        const after = s.turns.length - at - 1;
        const body = `${after ? `This message, its answer and the ${after === 1 ? "turn" : `${after} turns`} after it` : "This message and its answer"} are taken out of the conversation, and the message is put back in the field for you to change. Files that were changed stay as they are.`;
        if (!(await ask({ title: "Change this message?", body, ok: "Take it back", danger: true }))) return;
        host.rewind(s.id, s.turns[at - 1]?.id);
        go.write(turn.prompt);
      }
    : undefined,
  fork: host.manyChats ? (turn) => ui.openId && host.chatNew(ui.openId, turn.id) : undefined,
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

function welcome(s: Session): HTMLElement {
  const box = make("div", "welcome");
  const where = make("p");
  where.append("The agent works in a folder on ", make("b", "", host.view.host.name), ". Whether it asks before it changes a file or runs a command is up to how that host is set up.");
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
  picks.append(seg<string>("Agent", host.view.agents.map((a) => [a.id, a.name]), s.agent, (a) => host.setAgent(s.id, a), false), folders);
  // A real host's folders can be looked through, and one chosen.
  if (host.real) {
    picks.append(
      button("t-btn small", {
        icon: "folder",
        text: "Browse",
        on: async () => {
          const chosen = await chooseFolder(current()?.cwd);
          const now = current();
          if (chosen && now?.draft) {
            host.setFolder(now.id, chosen);
            // A field that is kept across a redraw keeps what was typed in it, so it is told here.
            if (folders instanceof HTMLInputElement) folders.value = chosen;
            drawThread();
          }
        },
      }),
    );
  }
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

export function drawThread(stick = false) {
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
    empty.append(ico("chat", 32), make("b", "", "No session open"), "Choose one from the list, or start a new one.", button("t-btn primary", { icon: "add", text: "New session", on: go.newSession }));
    thread.className = "";
    thread.style.height = "";
    thread.replaceChildren(empty);
    return;
  }
  if (s.draft) {
    thread.className = "";
    thread.style.height = "100%";
    // Kept while it is the same new session, so that the folder being typed keeps its place.
    const fresh = welcome(s);
    fresh.dataset.session = s.id;
    const old = thread.firstElementChild;
    if (old instanceof HTMLElement && old.dataset.session === s.id && thread.childElementCount === 1) patch(old, fresh);
    else thread.replaceChildren(fresh);
    return;
  }
  const near = nearBottom();
  thread.className = "p-thread";
  thread.style.height = "";
  // Turns that are as they were are left as they are, with what was selected or scrolled in them.
  const turns: HTMLElement[] = s.turns.map((t) => drawTurn(t, s, agentOf(s), folds, acts));
  // A long conversation comes in part: the rest is asked for when wanted.
  if (s.more) {
    const older = make("div", "p-older");
    older.dataset.key = "older";
    older.append(button("t-btn small", { icon: "up", text: "Show earlier turns", on: () => ui.openId && host.older(ui.openId) }));
    turns.unshift(older);
  }
  redraw(thread, turns);
  if (stick || near) toBottom();
}

/** Words are arriving: only the turn they belong to is drawn again. */
export function drawLastTurn() {
  const s = current();
  const turn = s?.turns.at(-1);
  const old = turn && [...thread.children].find((node) => node instanceof HTMLElement && node.dataset.turn === turn.id);
  if (!s || !turn || !old) return drawThread();
  const near = nearBottom();
  patch(old, drawTurn(turn, s, agentOf(s), folds, acts));
  if (near) toBottom();
  // A yes or no may have just been asked, or files changed: the keys and the count follow.
  yieldKeys(s);
}
