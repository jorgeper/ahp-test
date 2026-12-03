/* The real host, as the interface sees it. It keeps a copy of what the core last said (`view`) and turns what
   the person does into messages for the core. The core is the Rust client (`--serve`); what carries the
   messages is the Mac app's web view, or in a browser a WebSocket to `scripts/dev.ts`. */

import type { Alert, Change, Host, Setup, Where } from "./api.ts";
import type { FromCore, Session, ToCore, ToolPart, Turn, View, WireTurn } from "./types.ts";

/** What carries messages to and from the core. */
export type Wire = { post(message: ToCore): void; listen(fn: (message: FromCore) => void): void };

type AppWindow = Window & {
  webkit?: { messageHandlers?: { agents?: { postMessage(message: unknown): void } } };
  agents?: { receive(message: FromCore): void };
};

/** The Mac app: it listens on a message handler and answers by calling `window.agents.receive`. */
export function appWire(): Wire | null {
  const w = window as AppWindow;
  const handler = w.webkit?.messageHandlers?.agents;
  if (!handler) return null;
  let listener: ((message: FromCore) => void) | null = null;
  const early: FromCore[] = [];
  w.agents = { receive: (message) => (listener ? listener(message) : void early.push(message)) };
  return {
    post: (message) => handler.postMessage(message),
    listen(fn) {
      listener = fn;
      for (const message of early.splice(0)) fn(message);
    },
  };
}

/** A browser: the server the page came from runs the core and passes its lines along. */
export function socketWire(path = "/core"): Wire {
  let listener: (message: FromCore) => void = () => {};
  const waiting: ToCore[] = [];
  let socket: WebSocket;
  const open = () => {
    socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${path}`);
    socket.addEventListener("open", () => {
      for (const message of waiting.splice(0)) socket.send(JSON.stringify(message));
    });
    socket.addEventListener("message", (event) => listener(JSON.parse(String(event.data)) as FromCore));
    socket.addEventListener("close", () => {
      listener({ type: "down", text: "The page lost its own server. Is `bun run dev` still running?" });
      setTimeout(open, 2000);
    });
  };
  open();
  return {
    post: (message) => (socket.readyState === WebSocket.OPEN ? socket.send(JSON.stringify(message)) : void waiting.push(message)),
    listen: (fn) => (listener = fn),
  };
}

let made = 0;

/** A new session's id. `crypto.randomUUID` is not there on every kind of page; random numbers are. */
function uuid(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = [...b].map((n) => n.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The core's reasons start small, as a program's do; on the page they are sentences. */
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function fromWire(turn: WireTurn): Turn {
  return {
    ...turn,
    parts: turn.parts.map((part) => {
      if (part.kind !== "tool") return part;
      const { edits, ...rest } = part;
      const tool: ToolPart = rest;
      if (edits?.length) tool.diffs = edits.map((e) => ({ ...e, lines: [] }));
      return tool;
    }),
  };
}

export class BridgeHost implements Host {
  readonly real = true;
  readonly view: View = { host: { name: "the host", via: "", kind: "", protocol: "", connected: false }, agents: [], sessions: [], folders: [] };
  setup: Setup | null = null;
  problem: string | null = null;
  #wire: Wire;
  #open: string | null = null;
  /** The session the core was last asked to open. */
  #asked: string | null = null;
  /** The agent the host starts new sessions with unless told otherwise. */
  #agent = "";
  /** The models the person picked, by session: only these are named to the host. */
  #picked = new Map<string, string>();
  /** Sessions that were sent to before the host listed them. */
  #pending = new Set<string>();
  #listed = false;
  #everConnected = false;
  #changes = new Set<(change: Change) => void>();
  #alerts = new Set<(alert: Alert) => void>();
  #notices = new Set<(text: string) => void>();
  #opens = new Set<(id: string) => void>();
  #commands = new Set<(name: string) => void>();

  constructor(wire: Wire) {
    this.#wire = wire;
    wire.listen((message) => this.#receive(message));
    wire.post({ type: "ready" });
  }

  onChange(fn: (change: Change) => void) {
    this.#changes.add(fn);
  }
  onAlert(fn: (alert: Alert) => void) {
    this.#alerts.add(fn);
  }
  onNotice(fn: (text: string) => void) {
    this.#notices.add(fn);
  }
  onOpen(fn: (id: string) => void) {
    this.#opens.add(fn);
  }
  onCommand(fn: (name: string) => void) {
    this.#commands.add(fn);
  }

  #emit(id: string | null, list = true) {
    for (const fn of this.#changes) fn({ id, list });
  }

  find(id: string | null): Session | undefined {
    return this.view.sessions.find((s) => s.id === id);
  }

  #receive(message: FromCore) {
    switch (message.type) {
      case "setup":
        // A try the person just asked for keeps its form up until the host answers or refuses.
        if (message.saved && this.setup?.busy) return;
        this.setup = message.saved ? null : { error: message.error, busy: false };
        if (message.saved) this.problem = null;
        return this.#emit(null);
      case "host":
        this.view.host = message.host;
        this.view.agents = message.agents;
        this.view.folders = message.folders;
        this.#agent = message.agent;
        this.#everConnected = true;
        this.setup = null;
        this.problem = null;
        return this.#emit(null);
      case "sessions":
        return this.#rows(message.sessions);
      case "chat": {
        const s = this.find(message.session);
        if (!s) return;
        s.turns = message.turns.map(fromWire);
        this.#pending.delete(s.id);
        this.#model(s);
        return this.#emit(s.id);
      }
      case "turn": {
        const s = this.find(message.session);
        if (!s) return;
        const turn = fromWire(message.turn);
        // What the page showed while it waited for the host gives way to what the host says.
        s.turns = s.turns.filter((t) => !t.id.startsWith("pending-"));
        const at = s.turns.findIndex((t) => t.id === turn.id);
        if (at >= 0) s.turns[at] = turn;
        else s.turns.push(turn);
        this.#model(s);
        return this.#emit(s.id, at < 0 || s.turns[at]!.state !== "running");
      }
      case "notice": {
        const s = this.find(message.session);
        const waiting = s?.turns.find((t) => t.id.startsWith("pending-"));
        // A first message that could not be sent is said under it, where the person is looking.
        if (s && waiting) {
          waiting.state = "error";
          waiting.started = undefined;
          waiting.parts.push({ kind: "error", text: sentence(message.text) });
          s.status = "error";
          this.#pending.delete(s.id);
          return this.#emit(s.id);
        }
        for (const fn of this.#notices) fn(sentence(message.text));
        return;
      }
      case "down":
        this.view.host.connected = false;
        this.problem = sentence(message.text);
        this.#asked = null;
        this.#listed = false;
        // A host that was never reached is most likely the wrong one: ask again.
        if (!this.#everConnected) this.setup = { error: this.problem, busy: false };
        return this.#emit(null);
      case "open":
        for (const fn of this.#opens) fn(message.session);
        return;
      case "command":
        for (const fn of this.#commands) fn(message.name);
        return;
    }
  }

  /** The model a session's row names: the one picked, or else the one that last answered. */
  #model(s: Session) {
    s.model = this.#picked.get(s.id) ?? s.turns.findLast((t) => t.model)?.model ?? "";
  }

  #rows(rows: Extract<FromCore, { type: "sessions" }>["sessions"]) {
    const old = new Map(this.view.sessions.map((s) => [s.id, s]));
    const openBefore = JSON.stringify(this.#row(old.get(this.#open ?? "")));
    const next: Session[] = rows.map((row) => {
      const was = old.get(row.id);
      const s: Session = { ...row, turns: was?.turns ?? [], model: was?.model ?? this.#picked.get(row.id) ?? "" };
      if (was && !was.draft && this.#listed && row.id !== this.#open && was.status !== row.status) {
        if (row.status === "needs-you") this.#alert(s, "needs-you");
        else if (row.status === "error") this.#alert(s, "error");
        else if (row.status === "idle" && (was.status === "running" || was.status === "needs-you")) this.#alert(s, "done");
      }
      return s;
    });
    // What the host has not listed yet stays where it was: a new session, written to or not.
    const listed = new Set(rows.map((r) => r.id));
    for (const s of [...this.view.sessions].reverse()) {
      if (!listed.has(s.id) && (s.draft || this.#pending.has(s.id))) next.unshift(s);
    }
    this.view.sessions = next;
    this.#listed = true;
    this.#wire.post({ type: "badge", count: next.filter((s) => s.status === "needs-you" && !s.archived).length });
    const openAfter = JSON.stringify(this.#row(this.find(this.#open)));
    // Only the list is drawn again unless the open session's own row changed.
    this.#emit(openBefore === openAfter ? "" : this.#open);
  }

  #row(s: Session | undefined) {
    return s && [s.title, s.status, s.unread, s.archived, s.cwd, s.agent];
  }

  #alert(session: Session, why: Alert["why"]) {
    for (const fn of this.#alerts) fn({ session, why });
    const body = why === "needs-you" ? "Needs your answer" : why === "error" ? "The last turn failed" : "Finished";
    this.#wire.post({ type: "notify", title: session.title || "A session", body, session: session.id });
  }

  select(id: string | null) {
    this.#open = id;
    const s = this.find(id);
    // The core only hears of sessions the host has: a new one is opened by its first message.
    const ask = s && !s.draft && !this.#pending.has(s.id) ? s.id : null;
    if (ask === this.#asked) return;
    this.#asked = ask;
    this.#wire.post({ type: "select", session: ask });
  }

  draft(agent = this.#agent, cwd = this.view.folders[0] ?? ""): Session {
    const old = this.view.sessions.find((s) => s.draft);
    if (old) return old;
    const session: Session = { id: `ahp-session:/${uuid()}`, title: "", agent: agent || (this.view.agents[0]?.id ?? ""), model: "", cwd, status: "idle", unread: false, archived: false, updated: Date.now(), turns: [], draft: true };
    this.view.sessions.unshift(session);
    this.#emit(session.id);
    return session;
  }

  send(id: string, text: string) {
    const s = this.find(id);
    if (!s) return;
    const model = this.#picked.get(id);
    if (s.draft) {
      s.draft = false;
      s.title = text.split("\n")[0]!.replace(/[.?!]+$/, "").slice(0, 48);
      this.#pending.add(id);
      this.#asked = id;
      this.#wire.post({ type: "create", session: id, agent: s.agent, cwd: s.cwd.trim() || undefined, text, model });
    } else this.#wire.post({ type: "send", session: id, text, model });
    // Shown at once; the host's own account of the turn takes its place when it comes.
    s.turns.push({ id: `pending-${++made}`, prompt: text, parts: [], state: "running", started: Date.now(), model });
    s.status = "running";
    s.updated = Date.now();
    this.#emit(id);
  }

  cancel(id: string) {
    this.#wire.post({ type: "cancel", session: id });
  }

  confirm(id: string, yes: boolean, option?: string) {
    const part = this.find(id)?.turns.at(-1)?.parts.find((p): p is ToolPart => p.kind === "tool" && p.state === "waiting");
    if (part) this.#wire.post({ type: "confirm", session: id, tool: part.id, yes, option });
  }

  rename(id: string, title: string) {
    this.#wire.post({ type: "rename", session: id, title });
  }

  archive(id: string, on: boolean) {
    this.#wire.post({ type: "archive", session: id, on });
  }

  remove(id: string): undefined {
    const s = this.find(id);
    if (!s) return;
    if (s.draft) {
      this.view.sessions = this.view.sessions.filter((x) => x !== s);
      this.#emit(null);
    } else this.#wire.post({ type: "remove", session: id });
  }

  restore() {}

  read(id: string, on: boolean) {
    const s = this.find(id);
    if (!s || s.draft || this.#pending.has(id) || s.unread === !on) return;
    this.#wire.post({ type: "read", session: id, on });
  }

  setModel(id: string, model: string) {
    const s = this.find(id);
    if (!s) return;
    this.#picked.set(id, model);
    s.model = model;
    this.#emit(id);
  }

  setAgent(id: string, agent: string) {
    const s = this.find(id);
    if (!s?.draft) return;
    s.agent = agent;
    this.#picked.delete(id);
    s.model = "";
    this.#emit(id);
  }

  setFolder(id: string, cwd: string) {
    const s = this.find(id);
    if (s?.draft) s.cwd = cwd;
  }

  connect(on: boolean, where?: Where) {
    if (!on) {
      this.#everConnected = false;
      this.view.host.connected = false;
      this.view.sessions = [];
      this.setup = { busy: false };
      this.#wire.post({ type: "forget" });
      return this.#emit(null);
    }
    if (this.setup) this.setup = { busy: true };
    this.problem = null;
    this.#wire.post({ type: "connect", ...where });
    this.#emit(null);
  }
}
