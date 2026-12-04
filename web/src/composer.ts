/* The field a message is written in, with what goes along with it: the model, files, and send or stop. */

import { toast } from "tofu";
import { $, base, button, ico, make, menu, menuItem } from "./dom.ts";
import { agentOf, busy, current, folderName, host, modelName, toBottom, ui, waitingTool } from "./state.ts";
import type { Session } from "./types.ts";

export const input = make("textarea");
export const withs = make("div", "p-composer-with");
export const modelLabel = make("span");
export const attachButton = button("t-btn icon quiet", { icon: "add", label: "Add a file from the folder" });
export const sendButton = button("t-btn icon primary", { label: "Send", on: () => sendOrStop() });
export const hint = make("div", "composer-hint");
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
  $("composer").append(box, hint, attachMenu, modelMenu);
  input.addEventListener("input", grow);
  input.addEventListener("keydown", (event) => {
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
  input.placeholder = !on ? "Not connected to the host" : s.draft ? "Describe what you want done" : s.status === "needs-you" ? "Waiting for your answer above" : working ? "The agent is working. Stop it to say something else." : "Reply, or ask for something else";
  modelLabel.textContent = modelName(s);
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
  if (busy(s)) return void toast("A turn is running. Stop it first, or wait for it.");
  host.send(s.id, text, ui.attached);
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
