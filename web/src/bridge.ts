/* The real host, as the interface sees it. It keeps a copy of what the core last said (`view`) and turns what
   the person does into messages for the core. The core is the Rust client (`--serve`); what carries the
   messages is the Mac app's web view, or in a browser a WebSocket to `scripts/dev.ts`. */

import type { Alert, Change, Host, Setup, Where } from "./api.ts";
import type { Answer, AutomationForm, Automations, DiffLine, FolderList, FromCore, HostSetting, Session, Suggestion, TerminalMessage, ToCore, ToolPart, Turn, View, WireTurn } from "./types.ts";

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
  /** Whether the app around the page keeps a host to go back to. */
  #saved = false;
  /** A core was started or lost since the list last came: the next one knows nothing of what was open. */
  #fresh = false;
  #changes = new Set<(change: Change) => void>();
  #alerts = new Set<(alert: Alert) => void>();
  #notices = new Set<(text: string, tone?: "error" | "info") => void>();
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
  onNotice(fn: (text: string, tone?: "error" | "info") => void) {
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
        this.#saved = message.saved;
        // A kept host means a core is being started for it, with no session open.
        if (message.saved) this.#fresh = true;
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
      case "automations":
        this.automations = { supported: message.supported, on: message.on, items: message.automations };
        for (const fn of this.#automationChanges) fn();
        return;
      case "chat": {
        const s = this.find(message.session);
        if (!s) return;
        const turns = message.turns.map(fromWire);
        // What was sent and the host has not shown yet stays under what it did show.
        const last = turns.at(-1);
        const waiting = s.turns.filter((t) => t.id.startsWith("pending-") && !(last && last.prompt === t.prompt));
        s.turns = [...turns, ...waiting];
        s.more = message.more ?? false;
        this.#model(s);
        return this.#emit(s.id);
      }
      case "chats": {
        const s = this.find(message.session);
        if (!s) return;
        s.chats = message.chats;
        s.chat = message.open ?? undefined;
        return this.#emit(s.id);
      }
      case "draft": {
        const s = this.find(message.session);
        if (!s || (s.hostDraft ?? "") === message.text) return;
        s.hostDraft = message.text;
        for (const fn of this.#draftHears) fn(s.id, message.text);
        return;
      }
      case "canvases": {
        const s = this.find(message.session);
        if (!s) return;
        s.canvases = message.items;
        return this.#emit(s.id);
      }
      case "customizations": {
        const s = this.find(message.session);
        if (!s) return;
        s.customs = message.items;
        return this.#emit(s.id);
      }
      case "settings":
        this.settings = message.settings;
        return;
      case "terminal":
      case "terminalData":
      case "terminalTitle":
      case "terminalExit":
        for (const fn of this.#terminalHears) fn(message);
        return;
      case "changes": {
        const s = this.find(message.session);
        if (!s) return;
        const { type: _type, session: _session, ...gathered } = message;
        s.gathered = gathered;
        return this.#emit(s.id);
      }
      case "diff": {
        const done = this.#diffAnswers.get(message.seq);
        this.#diffAnswers.delete(message.seq);
        return done?.(message.lines);
      }
      case "folders": {
        const done = this.#folderAnswers.get(message.seq);
        this.#folderAnswers.delete(message.seq);
        return done?.({ path: message.path, parent: message.parent, folders: message.folders, error: message.error });
      }
      case "completions": {
        const done = this.#answers.get(message.seq);
        this.#answers.delete(message.seq);
        return done?.(message.items);
      }
      case "queued": {
        const s = this.find(message.session);
        if (!s) return;
        s.queued = message.messages;
        return this.#emit(s.id);
      }
      case "turn": {
        const s = this.find(message.session);
        if (!s) return;
        const turn = fromWire(message.turn);
        // What the page showed while it waited for the host gives way to what the host says.
        s.turns = s.turns.filter((t) => !t.id.startsWith("pending-"));
        this.#pending.delete(s.id);
        const at = s.turns.findIndex((t) => t.id === turn.id);
        // Its row says what it waits for, so the list is drawn again when that changes, not for every word.
        const waits = (t?: Turn) => t?.parts.filter((p) => (p.kind === "tool" || p.kind === "ask") && p.state === "waiting").map((p) => (p as { id: string }).id).join() ?? "";
        const asked = waits(s.turns[at]) !== waits(turn);
        if (at >= 0) s.turns[at] = turn;
        else s.turns.push(turn);
        this.#model(s);
        return this.#emit(s.id, at < 0 || asked || s.turns[at]!.state !== "running");
      }
      case "notice": {
        const s = this.find(message.session);
        const waiting = s?.turns.findLast((t) => t.id.startsWith("pending-") && t.state === "running");
        // A message that could not be sent is said under it, where the person is looking. A new session
        // stays in the list, so that it can be sent again.
        if (s && waiting) {
          waiting.state = "error";
          waiting.started = undefined;
          waiting.parts.push({ kind: "error", text: sentence(message.text) });
          s.status = "error";
          return this.#emit(s.id);
        }
        for (const fn of this.#notices) fn(sentence(message.text), message.tone);
        return;
      }
      case "down":
        this.view.host.connected = false;
        this.problem = sentence(message.text);
        this.#asked = null;
        this.#listed = false;
        this.#fresh = true;
        this.#stranded();
        // An address the person just gave, or no host kept at all: ask again. A kept host that cannot be
        // reached now is tried again without asking for what was already given.
        if (this.setup?.busy || (!this.#saved && !this.#everConnected)) this.setup = { error: this.problem, busy: false };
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
      // Until the host names a new session, it keeps the name the page gave it from its first words.
      const s: Session = { ...row, title: row.title || was?.title || "", turns: was?.turns ?? [], queued: was?.queued, chats: was?.chats, chat: was?.chat, gathered: was?.gathered, customs: was?.customs, more: was?.more, canvases: was?.canvases, hostDraft: was?.hostDraft, model: was?.model ?? this.#picked.get(row.id) ?? "" };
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
    for (const row of rows) this.#pending.delete(row.id);
    this.view.sessions = next;
    this.#listed = true;
    // A new core has no session open: ask again for the one the person is looking at.
    if (this.#fresh) {
      this.#fresh = false;
      this.#asked = null;
      this.select(this.#open);
    }
    this.#wire.post({ type: "badge", count: next.filter((s) => s.status === "needs-you" && !s.archived).length });
    const openAfter = JSON.stringify(this.#row(this.find(this.#open)));
    // Only the list is drawn again unless the open session's own row changed.
    this.#emit(openBefore === openAfter ? "" : this.#open);
  }

  /** With the connection gone, nothing that was on its way will be answered: say so where it was sent. */
  #stranded() {
    for (const s of this.view.sessions) {
      for (const turn of s.turns) {
        if (!turn.id.startsWith("pending-") || turn.state !== "running") continue;
        turn.state = "error";
        turn.started = undefined;
        turn.parts.push({ kind: "error", text: "The connection was lost before the host took this." });
        s.status = "error";
      }
    }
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

  #draftHears = new Set<(id: string, text: string) => void>();
  /** Told when the host's draft for a session changes by another hand than this page's. */
  onDraft(fn: (id: string, text: string) => void) {
    this.#draftHears.add(fn);
  }

  readonly rewinds = true;

  older(id: string) {
    this.#wire.post({ type: "older", session: id });
  }

  rewind(id: string, turn?: string) {
    this.#wire.post({ type: "rewind", session: id, turn });
  }

  draftText(id: string, text: string) {
    const s = this.find(id);
    // A session the host has not been told of has nowhere to keep it. What the host already has is not said again.
    if (!s || s.draft || this.#pending.has(id) || (s.hostDraft ?? "") === text) return;
    s.hostDraft = text;
    this.#wire.post({ type: "draft", session: id, text });
  }

  customize(id: string, custom: string, on: boolean) {
    this.#wire.post({ type: "customize", session: id, id: custom, on });
  }

  mcpServer(id: string, server: string, run: boolean) {
    this.#wire.post({ type: "mcpServer", session: id, id: server, run });
  }

  settings: HostSetting[] = [];

  setSetting(key: string, value: boolean | string | number) {
    // Shown as changed at once; the host's own word follows, and is what stays.
    const had = this.settings.find((s) => s.key === key);
    if (had) had.value = value;
    this.#wire.post({ type: "setting", key, value });
  }

  readonly terminals = true;
  #terminalHears = new Set<(message: TerminalMessage) => void>();

  terminalNew(id: string, cwd: string | undefined, cols: number, rows: number) {
    this.#wire.post({ type: "terminalNew", id, cwd, cols, rows });
  }

  terminalInput(id: string, data: string) {
    this.#wire.post({ type: "terminalInput", id, data });
  }

  terminalResize(id: string, cols: number, rows: number) {
    this.#wire.post({ type: "terminalResize", id, cols, rows });
  }

  terminalClose(id: string) {
    this.#wire.post({ type: "terminalClose", id });
  }

  onTerminal(fn: (message: TerminalMessage) => void) {
    this.#terminalHears.add(fn);
  }

  #diffAnswers = new Map<number, (lines: DiffLine[]) => void>();

  watchChanges(id: string, set?: string) {
    this.#wire.post({ type: "changes", session: id, set });
  }

  unwatchChanges(id: string) {
    this.#wire.post({ type: "changesClose", session: id });
  }

  diff(id: string, file: string): Promise<DiffLine[]> {
    const seq = ++this.#asks;
    this.#wire.post({ type: "diff", session: id, file, seq });
    return new Promise((done) => {
      this.#diffAnswers.set(seq, done);
      setTimeout(() => this.#diffAnswers.delete(seq) && done([]), 8000);
    });
  }

  changeOp(id: string, operation: string, file?: string) {
    this.#wire.post({ type: "changeOp", session: id, operation, file });
  }

  #folderAnswers = new Map<number, (list: FolderList | null) => void>();

  folders(path?: string): Promise<FolderList | null> {
    const seq = ++this.#asks;
    this.#wire.post({ type: "folders", path, seq });
    return new Promise((done) => {
      this.#folderAnswers.set(seq, done);
      setTimeout(() => this.#folderAnswers.delete(seq) && done(null), 8000);
    });
  }

  #asks = 0;
  #answers = new Map<number, (items: Suggestion[]) => void>();

  complete(id: string, text: string, offset: number): Promise<Suggestion[]> {
    const s = this.find(id);
    // A session the host has not been told of yet has nobody to ask.
    if (!s || s.draft || this.#pending.has(id)) return Promise.resolve([]);
    const seq = ++this.#asks;
    this.#wire.post({ type: "complete", session: id, text, offset, seq });
    return new Promise((done) => {
      this.#answers.set(seq, done);
      // A question that is never answered must not be waited on for good.
      setTimeout(() => this.#answers.delete(seq) && done([]), 5000);
    });
  }

  send(id: string, text: string, _files?: string[], picked?: string[]) {
    const s = this.find(id);
    if (!s) return;
    const model = this.#picked.get(id);
    // A new session, or one whose first message never reached the host: the core makes it, or finishes making it.
    if (s.draft || this.#pending.has(id)) {
      s.draft = false;
      s.title ||= text.split("\n")[0]!.replace(/[.?!]+$/, "").slice(0, 48);
      this.#pending.add(id);
      this.#asked = id;
      this.#wire.post({ type: "create", session: id, agent: s.agent, cwd: s.cwd.trim() || undefined, text, model });
    } else this.#wire.post({ type: "send", session: id, text, model, attachments: picked?.length ? picked : undefined });
    // Shown at once; the host's own account of the turn takes its place when it comes.
    s.turns.push({ id: `pending-${++made}`, prompt: text, parts: [], state: "running", started: Date.now(), model });
    s.status = "running";
    s.updated = Date.now();
    this.#emit(id);
  }

  queue(id: string, text: string) {
    this.#wire.post({ type: "queue", session: id, text, model: this.#picked.get(id) });
  }

  unqueue(id: string, message: string) {
    this.#wire.post({ type: "unqueue", session: id, id: message });
  }

  readonly manyChats = true;

  chatNew(id: string, fork?: string) {
    this.#wire.post({ type: "chatNew", session: id, fork });
  }

  chatSelect(id: string, chat: string) {
    this.#wire.post({ type: "chatSelect", session: id, chat });
  }

  chatRemove(id: string, chat: string) {
    this.#wire.post({ type: "chatRemove", session: id, chat });
  }

  cancel(id: string) {
    this.#wire.post({ type: "cancel", session: id });
  }

  confirm(id: string, yes: boolean, option?: string, tool?: string) {
    const waiting = (this.find(id)?.turns.at(-1)?.parts ?? []).filter((p): p is ToolPart => p.kind === "tool" && p.state === "waiting");
    const part = tool ? waiting.find((p) => p.id === tool) : waiting[0];
    if (part) this.#wire.post({ type: "confirm", session: id, tool: part.id, yes, option });
  }

  answer(id: string, request: string, answers?: Record<string, Answer>) {
    this.#wire.post({ type: "answer", session: id, request, answers });
  }

  rename(id: string, title: string) {
    this.#wire.post({ type: "rename", session: id, title });
  }

  automations: Automations = { supported: false, on: false, items: [] };
  #automationChanges: (() => void)[] = [];

  onAutomations(fn: () => void) {
    this.#automationChanges.push(fn);
  }

  automationsOn(on: boolean) {
    this.#wire.post({ type: "automationsOn", on });
  }

  saveAutomation(form: AutomationForm, id?: string) {
    this.#wire.post({ type: "automationSave", id, ...form });
  }

  enableAutomation(id: string, on: boolean) {
    this.#wire.post({ type: "automationEnable", id, on });
  }

  runAutomation(id: string) {
    this.#wire.post({ type: "automationRun", id });
  }

  removeAutomation(id: string) {
    this.#wire.post({ type: "automationRemove", id });
  }

  archive(id: string, on: boolean) {
    this.#wire.post({ type: "archive", session: id, on });
  }

  remove(id: string): undefined {
    const s = this.find(id);
    if (!s) return;
    // The host never heard of a draft, nor of a session whose first message failed.
    if (s.draft || (this.#pending.has(id) && s.status === "error")) {
      this.#pending.delete(id);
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
