/* Settings, on tofu's Settings sheet. Theme and motion really change; the rest is kept only while the page is
   open, to show what would be there. */

import { askText, getMotion, getTheme, initials, setMotion, setTheme, Settings, settingsGroup, toast, type Motion, type SettingsOptions, type Theme } from "tofu";
import { button, ico, make, seg } from "./dom.ts";
import type { Host } from "./api.ts";

const me = { name: "Ada Lovelace", login: "ada-l" };

function row(name: string, end: Node | null, sub = ""): HTMLElement {
  const r = make("div", "t-row");
  const main = make("span", "t-row-main");
  main.append(make("span", "", name));
  if (sub) main.append(make("small", "t-row-sub", sub));
  r.append(main);
  if (end) r.append(end);
  return r;
}

const value = (name: string, v: string, sub = "") => row(name, make("span", "t-row-value", v), sub);

/** A switch that remembers itself for as long as the page is open. */
const kept = new Map<string, boolean>();
function toggle(name: string, on: boolean, sub = ""): HTMLElement {
  const input = make("input", "t-switch");
  input.type = "checkbox";
  input.checked = kept.get(name) ?? on;
  input.setAttribute("aria-label", name);
  input.addEventListener("change", () => kept.set(name, input.checked));
  return row(name, input, sub);
}

function keys(name: string, ...press: string[]): HTMLElement {
  const end = make("span", "shortcuts");
  for (const k of press) end.append(make("kbd", "", k));
  return row(name, end);
}

/** For a real host: only what is true and what works. The mock's other pages show what could be there. */
function realOptions(host: Host, close: () => Promise<void>): SettingsOptions {
  const h = host.view.host;
  return {
    groups: [
      {
        title: "This app",
        pages: [
          {
            name: "Appearance",
            icon: "palette",
            sub: "Theme and motion",
            draw: () => [
              settingsGroup(undefined, [
                row("Theme", seg<Theme>("Theme", [["system", "System"], ["light", "Light"], ["dark", "Dark"]], getTheme(), setTheme)),
                row("Motion", seg<Motion>("Motion", [["system", "System"], ["full", "Full"], ["reduced", "Reduced"], ["off", "Off"]], getMotion(), setMotion)),
              ]),
            ],
          },
          {
            name: "Keyboard",
            icon: "terminal",
            sub: "Everything without the mouse",
            draw: () => [
              settingsGroup("Anywhere", [keys("Find a session or an action", "⌘", "K"), keys("New session", "N"), keys("Next and previous session", "J", "K"), keys("Write a message", "/")]),
              settingsGroup("In a conversation", [keys("Send", "Enter"), keys("A new line", "Shift", "Enter"), keys("Allow what is asked", "Y"), keys("Deny it", "D"), keys("Stop the turn", "Esc")]),
            ],
          },
        ],
      },
      {
        title: "Where agents run",
        pages: [
          {
            name: "Host",
            icon: "server",
            sub: "The machine this app is connected to",
            value: h.connected ? h.name : "Not connected",
            draw: () => [
              settingsGroup(
                undefined,
                [value("Name", h.name), value("Reached through", h.via || "Nothing yet"), value("Kind", h.kind || "Unknown"), value("Protocol", h.protocol || "Unknown"), row("Connection", make("span", h.connected ? "t-chip ok" : "t-chip warn", h.connected ? "Connected" : "Not connected"), host.problem ?? "")],
                "The host's address and tokens are kept in this Mac's keychain, not in the page.",
              ),
            ],
          },
          {
            name: "Agents",
            icon: "users",
            sub: "Who can do the work, and their models",
            value: String(host.view.agents.length),
            draw: () => [
              settingsGroup(
                undefined,
                host.view.agents.map((a) => row(a.name, make("span", a.signedIn ? "t-chip ok" : "t-chip warn", a.signedIn ? "Ready" : "Not signed in"), a.models.length === 1 ? "1 model" : `${a.models.length} models`)),
                "Agents and their models are the host's. An agent that is not signed in is signed in on the host's own machine.",
              ),
            ],
          },
        ],
      },
    ],
    foot: { name: "Change host", danger: true, act: () => void close().then(() => host.connect(false)) },
  };
}

export function makeSettings(host: Host): Settings {
  const options = (): SettingsOptions => (host.real ? realOptions(host, () => settings.close()) : mockOptions());
  const mockOptions = (): SettingsOptions => ({
    me: {
      name: me.name,
      sub: `Signed in to GitHub as ${me.login}`,
      picture: () => make("span", "t-avatar large", initials(me.name)),
      draw: () => [
        settingsGroup(undefined, [value("GitHub", me.login), value("Signed in through", "GitHub CLI")], "Your sign-in is kept by the GitHub CLI on this Mac. This app hands it only to a host it has checked is VS Code's, and never stores it."),
      ],
    },
    groups: [
      {
        title: "This app",
        pages: [
          {
            name: "Appearance",
            icon: "palette",
            sub: "Theme, motion, what a conversation shows",
            draw: () => [
              settingsGroup(undefined, [
                row("Theme", seg<Theme>("Theme", [["system", "System"], ["light", "Light"], ["dark", "Dark"]], getTheme(), setTheme)),
                row("Motion", seg<Motion>("Motion", [["system", "System"], ["full", "Full"], ["reduced", "Reduced"], ["off", "Off"]], getMotion(), setMotion)),
              ]),
              settingsGroup("Conversations", [
                toggle("Show the agent's thinking", true, "Folded, above the answer it led to"),
                toggle("Open a command's output while it runs", true),
                toggle("Show each edit as it is made", false, "Otherwise edits are a row you can open"),
              ]),
            ],
          },
          {
            name: "Notifications",
            icon: "bell",
            sub: "What tells you a session wants you",
            value: "On",
            draw: () => [
              settingsGroup("Tell me when", [toggle("A session needs my answer", true), toggle("A turn finishes", true, "Only for sessions that are not open"), toggle("A turn fails", true)]),
              settingsGroup(undefined, [toggle("Play a sound", false), toggle("Count sessions that need me on the app's icon", true)]),
            ],
          },
          {
            name: "Approvals",
            icon: "shield",
            sub: "What an agent must ask before doing",
            value: "Ask",
            draw: () => [
              settingsGroup("Ask me before", [toggle("Changing a file", true), toggle("Running a command", true), toggle("Reading outside the session's folder", true), toggle("Fetching from the web", true)], "The host is what holds an agent back. This app only gives your answer."),
              settingsGroup(
                "Always allowed",
                ["bun test", "rg", "git status"].map((cmd) => {
                  const end = button("t-btn small quiet danger", { text: "Remove", on: () => toast(`${cmd} will be asked about again`) });
                  const r = row("", end);
                  const name = make("span");
                  name.append(make("code", "", cmd));
                  r.querySelector(".t-row-main")!.replaceChildren(name);
                  return r;
                }),
                "Commands you chose Always allow for. They run without asking, in every session on this host.",
              ),
            ],
          },
          {
            name: "Keyboard",
            icon: "terminal",
            sub: "Everything without the mouse",
            draw: () => [
              settingsGroup("Anywhere", [keys("Find a session or an action", "⌘", "K"), keys("New session", "N"), keys("Next and previous session", "J", "K"), keys("Write a message", "/")]),
              settingsGroup("In a conversation", [keys("Send", "Enter"), keys("A new line", "Shift", "Enter"), keys("Allow what is asked", "Y"), keys("Deny it", "D"), keys("Stop the turn", "Esc")]),
            ],
          },
        ],
      },
      {
        title: "Where agents run",
        pages: [
          {
            name: "Hosts",
            icon: "server",
            sub: "The machines this app can reach",
            value: host.view.host.name,
            draw: () => {
              const dot = (cls: string) => make("span", `t-dot ${cls}`);
              const here = row(host.view.host.name, dot(host.view.host.connected ? "ok" : "warn"), `This Mac · ${host.view.host.kind} · connected`);
              const editor = row("VS Code window", button("t-btn small", { text: "Connect", on: () => toast("Would switch to the host in the VS Code window") }), "This Mac · inside the editor");
              const desk = row("desktop", make("span", "t-row-value", "Asleep"), "Dev tunnel · last seen yesterday");
              const add = make("button", "t-row");
              add.type = "button";
              const main = make("span", "t-row-main");
              main.append(make("span", "", "Add a host by address"));
              add.append(ico("add"), main);
              add.addEventListener("click", async () => {
                const address = await askText({ title: "Add a host", label: "Address", placeholder: "ws://127.0.0.1:8090/", ok: "Add" });
                if (address) toast(`Would connect to ${address}`);
              });
              return [settingsGroup("Found on this Mac", [here, editor]), settingsGroup("Through a tunnel", [desk]), settingsGroup(undefined, [add], "Hosts on this Mac are found by themselves. One connection is open at a time.")];
            },
          },
          {
            name: "Agents",
            icon: "users",
            sub: "Who can do the work, and their models",
            value: String(host.view.agents.length),
            draw: () => [
              settingsGroup(
                undefined,
                host.view.agents.map((a) =>
                  a.signedIn
                    ? row(a.name, make("span", "t-chip ok", "Signed in"), `${a.models.length} models`)
                    : row(a.name, button("t-btn small", { text: "Sign in", on: () => toast(`Would sign in to ${a.name} on the host`) }), "Not signed in on this host"),
                ),
                "Agents and their models are the host's. What is listed here is what it offers.",
              ),
            ],
          },
          {
            name: "Advanced",
            icon: "flask",
            sub: "Versions, the log",
            value: host.view.host.protocol,
            draw: () => [
              settingsGroup("Versions", [value("This app", "0.1.0"), value("Protocol", host.view.host.protocol), value("Host", "VS Code 1.147.0")]),
              settingsGroup("The log", [toggle("Write a log", false, "What happened and when, with no words from any conversation"), toggle("Include what was said", false, "Only while tracking down a problem")]),
            ],
          },
        ],
      },
    ],
    foot: {
      name: host.view.host.connected ? "Disconnect from this host" : "Connect again",
      danger: host.view.host.connected,
      act: () => void settings.close().then(() => host.connect(!host.view.host.connected)),
    },
  });
  const settings = new Settings(options());
  const open = settings.open.bind(settings);
  // What the rows say follows the host each time settings opens.
  settings.open = (page?: string) => {
    settings.update(options());
    open(page);
  };
  return settings;
}
