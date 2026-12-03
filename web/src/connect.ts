/* Asking which host to talk to: shown in place of a conversation while there is none. What is typed here goes
   to the app around the page, which keeps it in the keychain; the page does not hold on to it. */

import type { Host } from "./api.ts";
import { button, ico, make } from "./dom.ts";

function field(label: string, input: HTMLInputElement, hint: string): HTMLElement {
  const box = make("label", "t-field");
  box.append(make("span", "t-label", label), input, make("small", "t-hint", hint));
  return box;
}

/** What was typed, kept only until a host answers, so that a refused try does not have to be typed again. */
const typed = { address: "", token: "" };

export function clearConnect() {
  typed.address = typed.token = "";
}

export function connectForm(host: Host): HTMLElement {
  const box = make("form", "welcome connect");
  const busy = host.setup?.busy ?? false;
  const address = make("input", "t-input");
  address.name = "address";
  address.placeholder = "ws://127.0.0.1:31546/?tkn=…";
  address.required = true;
  address.autocomplete = "off";
  address.spellcheck = false;
  address.autocapitalize = "off";
  address.value = typed.address;
  address.addEventListener("input", () => (typed.address = address.value));
  const token = make("input", "t-input");
  token.name = "tunnel-token";
  token.type = "password";
  token.autocomplete = "off";
  token.placeholder = "Only for a wss:// address on devtunnels.ms";
  token.value = typed.token;
  token.addEventListener("input", () => (typed.token = token.value));
  const go = button("t-btn primary", { text: busy ? "Connecting…" : "Connect" });
  go.type = "submit";
  const local = button("t-btn", { text: "Look on this Mac", on: () => host.connect(true, { local: true }) });
  for (const control of [address, token, go, local]) control.disabled = busy;

  const say = make("p");
  say.append("Agents run on a machine with VS Code's agent host. Say where it is, with its connection token, and this app shows its sessions.");
  const fields = make("div", "t-stack connect-fields");
  fields.append(
    field("Host address", address, "A port forwarded to this Mac looks like ws://127.0.0.1:31546/?tkn=…"),
    field("Tunnel access token", token, "Leave empty for a forwarded port. It comes from devtunnel token and lasts a day."),
  );
  const acts = make("div", "welcome-picks");
  acts.append(local, go);
  box.append(make("h1", "", "Connect to a host"), say);
  if (host.setup?.error) {
    const banner = make("div", "t-banner danger");
    banner.setAttribute("role", "alert");
    banner.append(ico("error"), make("span", "t-spacer", host.setup.error));
    box.append(banner);
  }
  box.append(fields, acts);
  box.addEventListener("submit", (event) => {
    event.preventDefault();
    const where = address.value.trim();
    if (!where) return;
    host.connect(true, { address: where, tunnelToken: token.value.trim() || undefined });
  });
  return box;
}
