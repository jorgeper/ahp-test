/* A shell on the host's machine, docked under the conversation. One at a time: it starts in the folder of the
 * session that is open, and stays up while other sessions are looked at. */

import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { $, button, make } from "./dom.ts";
import { current, host } from "./state.ts";

let term: Terminal | null = null;
let fit: FitAddon | null = null;
/** The address of the terminal on the host, while there is one. */
let id: string | null = null;
let over = false;
const title = make("span", "term-title", "Terminal");

/** One of the theme's colours as the terminal can take it: painted, and read back as red, green and blue. */
function colour(name: string): string | undefined {
  const ctx = make("canvas").getContext("2d", { willReadFrequently: true });
  const probe = make("span");
  probe.style.color = `var(${name})`;
  document.body.append(probe);
  const value = getComputedStyle(probe).color;
  probe.remove();
  if (!ctx || !value) return undefined;
  ctx.fillStyle = value;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return `#${[r, g, b].map((n) => (n ?? 0).toString(16).padStart(2, "0")).join("")}`;
}

/** The terminal in the colours of the app as it looks now, light or dark. */
const theme = () => ({ background: colour("--t-bg"), foreground: colour("--t-text"), cursor: colour("--t-accent"), cursorAccent: colour("--t-bg"), selectionBackground: colour("--t-accent-soft") });

function start() {
  if (!term || !fit) return;
  fit.fit();
  id = `ahp-terminal:/${crypto.randomUUID()}`;
  over = false;
  term.reset();
  title.textContent = "Terminal";
  const s = current();
  host.terminalNew(id, s && !s.draft ? s.cwd : undefined, term.cols, term.rows);
}

function close() {
  if (id) host.terminalClose(id);
  id = null;
  $("term").hidden = true;
}

export function terminalOpen(): boolean {
  return !$("term").hidden;
}

/** Shows the terminal, starting one if none runs, or puts it away. Putting it away ends its shell. */
export function toggleTerminal() {
  const dock = $("term");
  if (!dock.hidden) return close();
  dock.hidden = false;
  if (!term) {
    const bar = make("div", "term-bar");
    bar.append(title, make("span", "t-spacer"), button("t-btn icon small quiet", { icon: "close", label: "Close the terminal", on: close }));
    const screen = make("div", "term-screen");
    dock.append(bar, screen);
    term = new Terminal({
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--t-mono").trim() || "ui-monospace, Menlo, monospace",
      fontSize: 12.5,
      cursorBlink: true,
      macOptionIsMeta: true,
      scrollback: 5000,
      // Bold is drawn in the same colour: the bright ones are made for a dark screen.
      drawBoldTextInBrightColors: false,
    });
    fit = new FitAddon();
    term.loadAddon(fit);
    term.open(screen);
    term.onData((data) => {
      // After its shell has ended, any key starts another.
      if (over) return start();
      if (id) host.terminalInput(id, data);
    });
    term.onResize(({ cols, rows }) => id && !over && host.terminalResize(id, cols, rows));
    new ResizeObserver(() => !dock.hidden && fit?.fit()).observe(screen);
  }
  term.options.theme = theme();
  start();
  term.focus();
}

host.onTerminal((message) => {
  if (!term || message.id !== id) return;
  switch (message.type) {
    case "terminal":
      title.textContent = message.title || "Terminal";
      return term.write(message.data);
    case "terminalData":
      return term.write(message.data);
    case "terminalTitle":
      title.textContent = message.title || "Terminal";
      return;
    case "terminalExit":
      over = true;
      return term.write(`\r\n\x1b[2m[The shell ended${message.code ? ` with code ${message.code}` : ""}. Press a key to start another.]\x1b[0m\r\n`);
  }
});

// A terminal that could not be started says so in its own window.
host.onNotice((text) => {
  if (term && id && !$("term").hidden && /createTerminal|terminal/i.test(text)) {
    over = true;
    term.write(`\r\n\x1b[31m${text}\x1b[0m\r\n`);
  }
});
