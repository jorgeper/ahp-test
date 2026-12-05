/* The field a message is written in, with what goes along with it: the model, files, and send or stop. */

import { toast } from "tofu";
import { $, base, button, ico, make, menu, menuItem } from "./dom.ts";
import { agentOf, busy, current, folderName, host, modelName, redraw, toBottom, ui, waitingTool } from "./state.ts";
import type { Session, Suggestion } from "./types.ts";

export const input = make("textarea");
export const withs = make("div", "p-composer-with");
export const modelLabel = make("span");
export const attachButton = button("t-btn icon quiet", { icon: "add", label: "Add a file from the folder" });
export const sendButton = button("t-btn icon primary", { label: "Send", on: () => sendOrStop() });
export const hint = make("div", "composer-hint");
/** What the host suggests for the word being written, in a list over the field. */
export const suggestBox = make("ul", "p-suggest");
let suggestions: Suggestion[] = [];
let chosen = 0;
let asked = 0;
/** Suggestions taken while writing this message: what goes along with it when it is sent. */
let taken: Suggestion[] = [];

const suggestIcon = { file: "file-text", folder: "folder", command: "terminal" } as const;

function drawSuggestions() {
  suggestBox.hidden = !suggestions.length;
  suggestBox.replaceChildren(
    ...suggestions.map((s, i) => {
      const row = make("li", "p-suggest-row");
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(i === chosen));
      const words = make("span", "p-suggest-words");
      words.append(make("span", "", s.label));
      if (s.description) words.append(make("small", "", s.description));
      row.append(ico(suggestIcon[s.kind]), words);
      // Before the field loses the caret to the press.
      row.addEventListener("mousedown", (event) => {
        event.preventDefault();
        take(s);
      });
      return row;
    }),
  );
  suggestBox.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
}

export function closeSuggestions() {
  asked++;
  suggestions = [];
  drawSuggestions();
}

function take(s: Suggestion) {
  const at = input.selectionStart ?? input.value.length;
  const start = s.start ?? at;
  const end = s.end ?? at;
  const insert = s.insert.endsWith(" ") ? s.insert : `${s.insert} `;
  input.value = input.value.slice(0, start) + insert + input.value.slice(end);
  input.setSelectionRange(start + insert.length, start + insert.length);
  taken.push(s);
  closeSuggestions();
  grow();
  input.focus();
}

/** Asks the host what the word at the caret could be, when it begins like a mention or a command. */
function suggest() {
  const s = current();
  const at = input.selectionStart ?? 0;
  const word = /(^|\s)([@#/]\S*)$/.exec(input.value.slice(0, at))?.[2];
  // A command is the first thing in a message; a mention can be anywhere.
  if (!s || !word || (word[0] === "/" && at !== word.length)) return closeSuggestions();
  const mine = ++asked;
  const text = input.value;
  setTimeout(async () => {
    if (mine !== asked) return;
    const items = await host.complete(s.id, text, at);
    if (mine !== asked || input.value !== text) return;
    suggestions = items.slice(0, 12);
    chosen = 0;
    drawSuggestions();
  }, 120);
}

/** What was said while the agent worked and waits its turn. */
export const queuedList = make("ul", "p-queued");
export const attachMenu = menu("attach-menu", []);
export const modelMenu = menu("model-menu", []);

export function buildComposer() {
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
  queuedList.setAttribute("aria-label", "Waiting to be sent");
  suggestBox.setAttribute("role", "listbox");
  suggestBox.setAttribute("aria-label", "Suggestions");
  suggestBox.hidden = true;
  $("composer").append(queuedList, suggestBox, box, hint, attachMenu, modelMenu);
  input.addEventListener("input", grow);
  input.addEventListener("input", suggest);
  input.addEventListener("blur", closeSuggestions);
  input.addEventListener("keydown", (event) => {
    // While something is suggested, the arrows choose, Enter and Tab take it, and Escape puts the list away.
    if (suggestions.length && !event.isComposing && event.keyCode !== 229) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        chosen = (chosen + (event.key === "ArrowDown" ? 1 : suggestions.length - 1)) % suggestions.length;
        return drawSuggestions();
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        return take(suggestions[chosen]!);
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        return closeSuggestions();
      }
    }
    // An Enter that picks a word being composed is not an Enter that sends; WebKit reports it as key 229.
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      submit();
    }
  });
}

/** The field is as tall as what is written in it, up to a part of the window. */
export function grow() {
  input.style.height = "auto";
  input.style.height = `${input.scrollHeight}px`;
}

export function drawAttached() {
  withs.replaceChildren(
    ...ui.attached.map((file) => {
      const chip = make("button", "t-chip muted");
      chip.type = "button";
      chip.title = "Take it away";
      chip.append(ico("file-text"), file, ico("close"));
      chip.addEventListener("click", () => {
        ui.attached = ui.attached.filter((f) => f !== file);
        drawAttached();
      });
      return chip;
    }),
  );
}

export function syncComposer() {
  const s = current();
  $("composer").hidden = !s || Boolean(host.setup);
  if (!s) return;
  const on = host.view.host.connected;
  const working = busy(s);
  yieldKeys(s);
  input.disabled = !on;
  input.placeholder = !on ? "Not connected to the host" : s.draft ? "Describe what you want done" : s.status === "needs-you" ? "Waiting for your answer above" : working ? "Say what comes next. It is sent when the agent is done." : "Reply, or ask for something else";
  modelLabel.textContent = modelName(s);
  queuedList.hidden = !s.queued?.length;
  redraw(
    queuedList,
    (s.queued ?? []).map((m) => {
      const row = make("li", "p-queued-row");
      row.dataset.key = m.id;
      row.append(ico("clock", 14), make("span", "t-spacer", m.text), button("t-btn icon small quiet", { icon: "close", label: "Do not send this", on: () => host.unqueue(s.id, m.id) }));
      return row;
    }),
  );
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
          if (!ui.attached.includes(f)) ui.attached.push(f);
          drawAttached();
          input.focus();
        },
      }),
    ),
    make("div", "t-menu-sep"),
    menuItem("Choose another file…", { icon: "folder", on: () => toast("Would open the host's folder to choose from") }),
  );
}

/** When a yes or no is asked and nothing is being written, the keys Y and D must not land in the field. */
export function yieldKeys(s: Session) {
  if (waitingTool(s) && document.activeElement === input && !input.value.trim()) input.blur();
}

export function submit() {
  const s = current();
  const text = input.value.trim();
  if (!s || !text) return;
  // Said while the agent works, it waits its turn. An answer the agent is waiting for is given above, not here.
  if (busy(s) && s.status === "needs-you") return void toast("The agent is waiting for your answer above.");
  // Only what is still written in the message goes along with it.
  const picked = taken.filter((t) => text.includes(t.insert.trim())).map((t) => t.id);
  taken = [];
  closeSuggestions();
  if (busy(s)) host.queue(s.id, text);
  else host.send(s.id, text, ui.attached, picked);
  input.value = "";
  ui.attached = [];
  drawAttached();
  grow();
  toBottom();
}

export function sendOrStop() {
  const s = current();
  if (s && busy(s)) host.cancel(s.id);
  else submit();
}
