/* A stand-in agent host, for trying the app when there is no real one to hand. It speaks enough of the Agent
   Host Protocol for the client to list sessions, open one, send, approve, stop, rename, archive and delete,
   and it answers with made-up work. It is written from the protocol's types, not copied from a real host's
   behaviour, so passing here does not prove anything about VS Code's host.

   bun scripts/fakehost.ts [port]            (default 31999; connect to ws://127.0.0.1:31999/?tkn=fake) */

import type { ServerWebSocket } from "bun";

const port = Number(process.argv[2] ?? 31999);
const ROOT = "ahp-root://";
const IDLE = 1, ERROR = 2, RUNNING = 8, NEEDS = 24, READ = 32, ARCHIVED = 64;
const pace = Number(process.env.FAKE_PACE ?? 1);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms * pace));
const now = () => new Date().toISOString();
type Json = Record<string, any>;
type Socket = ServerWebSocket<{ id: string; subs: Set<string> }>;

type Chat = { resource: string; title: string; status: number; modifiedAt: string; turns: Json[]; activeTurn?: Json };
type Session = {
  uri: string;
  provider: string;
  title: string;
  status: number;
  dirs: string[];
  createdAt: string;
  modifiedAt: string;
  chat: Chat;
  listed: boolean;
  /** Called with the person's yes or no when a tool call is waiting. */
  answer?: (yes: boolean) => void;
  /** "Allow in this session" was picked: later tool calls here are not asked about. */
  allowed?: boolean;
  stop?: boolean;
};

const sockets = new Set<Socket>();
const sessions = new Map<string, Session>();
let seq = 0;

const root = {
  agents: [
    {
      provider: "copilotcli",
      displayName: "Copilot",
      description: "GitHub Copilot",
      models: [
        { id: "auto", provider: "copilotcli", name: "Auto" },
        { id: "claude-sonnet-4.5", provider: "copilotcli", name: "Claude Sonnet 4.5" },
        { id: "gpt-5", provider: "copilotcli", name: "GPT-5" },
      ],
      protectedResources: [{ resource: "https://api.github.com", authorizationServers: ["https://github.com/login/oauth"], required: true }],
    },
    { provider: "claude", displayName: "Claude", description: "Claude Code", models: [{ id: "sonnet", provider: "claude", name: "Sonnet" }] },
    { provider: "codex", displayName: "Codex", description: "Codex", models: [] },
  ],
};

const summary = (s: Session) => ({
  resource: s.uri,
  provider: s.provider,
  title: s.title,
  status: s.status,
  createdAt: s.createdAt,
  modifiedAt: s.modifiedAt,
  workingDirectories: s.dirs,
  defaultChat: s.chat.resource,
});

const sessionState = (s: Session) => ({
  provider: s.provider,
  title: s.title,
  status: s.status,
  lifecycle: "ready",
  activeClients: [],
  workingDirectories: s.dirs,
  chats: [{ resource: s.chat.resource, title: s.chat.title, status: s.chat.status, modifiedAt: s.chat.modifiedAt }],
  defaultChat: s.chat.resource,
});

function notify(method: string, params: Json, channel: string) {
  const frame = JSON.stringify({ jsonrpc: "2.0", method, params });
  for (const ws of sockets) if (ws.data.subs.has(channel)) ws.send(frame);
}

/** An action everyone listening to the channel hears, in order. */
function act(channel: string, action: Json, origin?: Json) {
  notify("action", { channel, serverSeq: ++seq, action, ...(origin ? { origin } : {}) }, channel);
}

/** The session's activity changed: its row everywhere, and its chat's own status. */
function setStatus(s: Session, activity: number) {
  s.status = (s.status & (READ | ARCHIVED)) | activity;
  s.chat.status = s.status;
  s.modifiedAt = s.chat.modifiedAt = now();
  if (s.listed) notify("root/sessionSummaryChanged", { channel: ROOT, session: s.uri, changes: { status: s.status, modifiedAt: s.modifiedAt } }, ROOT);
}

function make(uri: string, provider: string, title: string, dir: string, status = IDLE | READ): Session {
  const at = now();
  const s: Session = { uri, provider, title, status, dirs: [dir], createdAt: at, modifiedAt: at, listed: false, chat: { resource: `ahp-chat:/${crypto.randomUUID()}`, title, status, modifiedAt: at, turns: [] } };
  sessions.set(uri, s);
  return s;
}

// ---------- Playing a turn ----------

class Stopped extends Error {}

/** What a script uses to answer: every step is sent as the action a host would send, and kept in the chat. */
class Player {
  made = 0;
  constructor(
    readonly s: Session,
    readonly turn: Json,
  ) {}

  get parts(): Json[] {
    return this.turn.responseParts;
  }

  async wait(ms: number) {
    await sleep(ms);
    if (this.s.stop) throw new Stopped();
  }

  emit(action: Json) {
    act(this.s.chat.resource, { turnId: this.turn.id, ...action });
  }

  async say(text: string) {
    const id = `part${++this.made}`;
    const pieces = text.match(/\s*\S+/g) ?? [];
    const part = { kind: "markdown", id, content: pieces.shift() ?? "" };
    this.parts.push(part);
    this.emit({ type: "chat/responsePart", part: { ...part } });
    for (const piece of pieces) {
      await this.wait(28);
      part.content += piece;
      this.emit({ type: "chat/delta", partId: id, content: piece });
    }
  }

  async think(text: string, ms: number) {
    const id = `part${++this.made}`;
    const part: Json = { kind: "reasoning", id, content: "", startedAt: now() };
    this.parts.push(part);
    this.emit({ type: "chat/responsePart", part: { ...part } });
    const pieces = text.match(/\s*\S+/g) ?? [];
    for (const piece of pieces) {
      await this.wait(ms / pieces.length);
      part.content += piece;
      this.emit({ type: "chat/reasoning", partId: id, content: piece });
    }
    part.duration = ms;
    this.emit({ type: "chat/reasoning", partId: id, content: "", duration: ms });
  }

  /** A tool call. With `ask` it waits for a yes or no first; the answer is what this returns. */
  async tool(o: { name: string; display: string; doing: string; done: string; input?: Json; ask?: string; output?: string; edits?: Json[]; fail?: boolean; ms?: number }): Promise<boolean> {
    const toolCallId = `call${++this.made}`;
    const base = { toolCallId, toolName: o.name, displayName: o.display };
    const part: Json = { kind: "toolCall", toolCall: { status: "streaming", ...base } };
    this.parts.push(part);
    this.emit({ type: "chat/toolCallStart", ...base });
    await this.wait(350);
    const toolInput = o.input ? JSON.stringify(o.input) : undefined;
    const ready = { ...base, invocationMessage: o.doing, toolInput };
    const options = [
      { id: "once", label: "Allow", kind: "approve" },
      { id: "session", label: "Allow in this session", kind: "approve" },
      { id: "no", label: "Deny", kind: "deny" },
    ];
    if (o.ask && !this.s.allowed) {
      const edits = o.edits ? { items: o.edits } : undefined;
      part.toolCall = { status: "pending-confirmation", ...ready, confirmationTitle: o.ask, options, edits };
      this.emit({ type: "chat/toolCallReady", toolCallId, invocationMessage: o.doing, toolInput, confirmationTitle: o.ask, options, edits });
      setStatus(this.s, NEEDS);
      const yes = await new Promise<boolean>((answer) => (this.s.answer = answer));
      this.s.answer = undefined;
      if (this.s.stop) throw new Stopped();
      setStatus(this.s, RUNNING);
      if (!yes) {
        part.toolCall = { status: "cancelled", ...ready, reason: "denied" };
        return false;
      }
    } else {
      this.emit({ type: "chat/toolCallReady", toolCallId, invocationMessage: o.doing, toolInput, confirmed: "not-needed" });
    }
    part.toolCall = { status: "running", ...ready, confirmed: o.ask ? "user-action" : "not-needed" };
    const content: Json[] = [];
    if (o.output !== undefined) {
      const text = { type: "text", text: "" };
      content.push(text);
      for (const line of o.output.split("\n")) {
        await this.wait((o.ms ?? 900) / (o.output.split("\n").length + 1));
        text.text += (text.text ? "\n" : "") + line;
        part.toolCall.content = [{ ...text }];
        this.emit({ type: "chat/toolCallContentChanged", toolCallId, content: [{ ...text }] });
      }
    } else await this.wait(o.ms ?? 600);
    for (const edit of o.edits ?? []) content.push({ type: "fileEdit", ...edit });
    const result = { success: !o.fail, pastTenseMessage: o.done, content };
    part.toolCall = { status: "completed", ...ready, ...result, confirmed: o.ask ? "user-action" : "not-needed" };
    this.emit({ type: "chat/toolCallComplete", toolCallId, result });
    return true;
  }
}

const fileEdit = (dir: string, file: string, added: number, removed: number) => {
  const uri = `${dir}/${file}`;
  return { before: { uri, content: { uri: `ahp-content:/before/${file}` } }, after: { uri, content: { uri: `ahp-content:/after/${file}` } }, diff: { added, removed } };
};

async function change(p: Player) {
  await p.think("The person wants a change made in this folder. I should look before I touch anything, make the smallest edit that does it, and run the tests.", 1800);
  await p.say("I'll look at how this is put together, make the change, and run the tests.");
  await p.tool({ name: "grep_search", display: "Search", doing: "Searching the source for greet", done: "Searched the source for greet", input: { query: "greet", path: "src" }, output: "src/greet.ts:3:export function greet(name: string) {\nsrc/app.ts:14:  console.log(greet(user.name));" });
  await p.tool({ name: "read_file", display: "Read file", doing: "Reading src/greet.ts", done: "Read src/greet.ts", input: { filePath: "src/greet.ts" } });
  await p.say("The change belongs in `src/greet.ts`.");
  const edits = [fileEdit(p.s.dirs[0]!, "src/greet.ts", 3, 1)];
  if (!(await p.tool({ name: "replace_string_in_file", display: "Edit file", doing: "Editing src/greet.ts", done: "Edited src/greet.ts", ask: "Edit src/greet.ts?", input: { filePath: "src/greet.ts" }, edits }))) {
    await p.say("I left the file as it was. Tell me what you'd like instead.");
    return;
  }
  if (!(await p.tool({ name: "run_in_terminal", display: "Run in terminal", doing: "Running the tests", done: "Ran the tests", ask: "Run in terminal", input: { command: "bun test" }, output: "bun test v1.4.5\n\n \u001b[32m✓\u001b[0m greet > meets a person by name [0.4ms]\n \u001b[32m✓\u001b[0m greet > meets someone with no name [0.1ms]\n\n 2 pass\n 0 fail", ms: 1500 }))) {
    await p.say("The edit is made, but I did not run the tests. Run `bun test` to check it.");
    return;
  }
  await p.say("Done. Here is what changed:\n\n- `greet()` now ends with an exclamation mark.\n- Someone with no name is met with **Hello, there!** instead of a dangling comma.\n\nBoth tests pass. Nothing is committed yet.");
}

async function explain(p: Player) {
  await p.tool({ name: "read_file", display: "Read file", doing: "Reading README.md", done: "Read README.md", input: { filePath: "README.md" } });
  await p.say("## The short answer\n\nIt is a small web app in three layers, and each one only talks to the one under it.\n\n| Folder | What it does |\n|---|---|\n| `src/app.ts` | Starts everything and holds the routes |\n| `src/auth/` | Signing in, and where to go afterwards |\n| `src/net/` | Every request to another service |\n\n```ts\nconst user = await auth.who(request);\n```\n\n> Nothing outside `src/net/` calls `fetch`. That is worth keeping true.");
}

async function fail(p: Player) {
  await p.say("I'll run it and see what happens.");
  await p.tool({ name: "run_in_terminal", display: "Run in terminal", doing: "Running the build", done: "Ran the build", input: { command: "bun run build" }, output: 'error: Could not resolve "./routes"\n    at src/app.ts:3:24', fail: true });
  throw new Error("The connection to the model was lost before the answer was finished. Try again.");
}

function play(s: Session, turn: Json, script: (p: Player) => Promise<void>) {
  s.stop = false;
  s.chat.activeTurn = turn;
  setStatus(s, RUNNING);
  const began = Date.now();
  const end = (state: string, action: Json) => {
    const duration = Date.now() - began;
    for (const part of turn.responseParts) {
      const call = part.toolCall;
      if (call && !["completed", "cancelled"].includes(call.status)) part.toolCall = { ...call, status: "cancelled", reason: "skipped", invocationMessage: call.invocationMessage ?? call.displayName };
    }
    s.chat.activeTurn = undefined;
    s.chat.turns.push({ id: turn.id, startedAt: turn.startedAt, duration, message: turn.message, responseParts: turn.responseParts, state });
    if (action.type) act(s.chat.resource, { turnId: turn.id, duration, ...action });
    // A turn that ended is news: unread until someone looks, and said so with the new state.
    s.status &= ~READ;
    setStatus(s, state === "error" ? ERROR : IDLE);
  };
  script(new Player(s, turn)).then(
    () => end("complete", { type: "chat/turnComplete" }),
    (error: unknown) => {
      // The person's own "stop" was already echoed to everyone as the action that ended the turn.
      if (error instanceof Stopped) return end("cancelled", {});
      const part = { kind: "error", error: { errorType: "model", message: String((error as Error).message) } };
      turn.responseParts.push(part);
      end("error", { type: "chat/error", part: { error: part.error } });
    },
  );
}

// ---------- What is there when it starts ----------

const dir = "file:///c%3A/Users/ada/src";
{
  const a = make(`ahp-session:/${crypto.randomUUID()}`, "copilotcli", "Explain how the build works", `${dir}/shop`);
  a.listed = true;
  a.chat.turns.push({
    id: "t1",
    startedAt: now(),
    duration: 9200,
    state: "complete",
    message: { text: "How does the build work?", origin: { kind: "user" }, model: { id: "claude-sonnet-4.5" } },
    responseParts: [
      { kind: "reasoning", id: "r", content: "A question, so I read and answer without editing.", duration: 1400 },
      { kind: "toolCall", toolCall: { status: "completed", toolCallId: "c1", toolName: "read_file", displayName: "Read file", invocationMessage: "Reading scripts/build.ts", toolInput: '{"filePath":"scripts/build.ts"}', success: true, pastTenseMessage: "Read scripts/build.ts", confirmed: "not-needed" } },
      { kind: "markdown", id: "m", content: "`bun run build` runs `scripts/build.ts`, which does two things:\n\n1. Bundles `index.html` and everything it pulls in into `dist/`.\n2. Copies the fonts next to it.\n\nThere is no other step." },
    ],
  });

  const b = make(`ahp-session:/${crypto.randomUUID()}`, "copilotcli", "Fix the login redirect", `${dir}/shop`, NEEDS);
  b.listed = true;
  const turn = { id: "t2", startedAt: now(), message: { text: "After signing in, people land on the home page instead of where they were going. Fix it.", origin: { kind: "user" } }, responseParts: [] as Json[] };
  b.chat.activeTurn = turn;
  const p = new Player(b, turn);
  const call = { toolCallId: "c2", toolName: "run_in_terminal", displayName: "Run in terminal", invocationMessage: "Running the redirect tests", toolInput: '{"command":"bun test tests/redirect.test.ts"}' };
  const options = [
    { id: "once", label: "Allow", kind: "approve" },
    { id: "no", label: "Deny", kind: "deny" },
  ];
  turn.responseParts.push({ kind: "markdown", id: "m1", content: "`safeRedirect()` threw away the query string. I fixed that and added two tests." }, { kind: "toolCall", toolCall: { status: "pending-confirmation", ...call, confirmationTitle: "Run in terminal", options } });
  // It was waiting when the host started, and carries on from the answer.
  new Promise<boolean>((answer) => (b.answer = answer)).then(async (yes) => {
    b.answer = undefined;
    const part = turn.responseParts[1]!;
    const began = Date.now();
    const finish = (state: string, action: Json) => {
      b.chat.activeTurn = undefined;
      b.chat.turns.push({ ...turn, duration: Date.now() - began, state });
      if (action.type) act(b.chat.resource, { turnId: turn.id, duration: Date.now() - began, ...action });
      setStatus(b, IDLE);
    };
    if (b.stop) return finish("cancelled", {});
    setStatus(b, RUNNING);
    try {
      if (yes) {
        const result = { success: true, pastTenseMessage: "Ran the redirect tests", content: [{ type: "text", text: " 5 pass\n 0 fail" }] };
        await p.wait(1200);
        part.toolCall = { status: "completed", ...call, ...result, confirmed: "user-action" };
        p.emit({ type: "chat/toolCallComplete", toolCallId: "c2", result });
        await p.say("Fixed. All five tests pass. The change is on `fix/login-redirect`, not yet committed.");
      } else {
        part.toolCall = { status: "cancelled", ...call, reason: "denied" };
        await p.say("I made both edits but did not run the tests.");
      }
      finish("complete", { type: "chat/turnComplete" });
    } catch {
      finish("cancelled", {});
    }
  });

  const c = make(`ahp-session:/${crypto.randomUUID()}`, "claude", "Sort the feature flags", `${dir}/atlas`, IDLE | READ | ARCHIVED);
  c.listed = true;
}

// ---------- The protocol ----------

function request(ws: Socket, method: string, params: Json): Json {
  const s = sessions.get(params.channel) ?? [...sessions.values()].find((x) => x.chat.resource === params.channel);
  switch (method) {
    case "initialize":
      ws.data.id = params.clientId;
      return { protocolVersion: "1.0.0", serverSeq: seq, snapshots: [], defaultDirectory: `${dir}/shop` };
    case "subscribe": {
      ws.data.subs.add(params.channel);
      if (params.channel === ROOT) return { snapshot: { resource: ROOT, state: root, fromSeq: seq } };
      if (!s) throw { code: -32602, message: "No such channel" };
      const state = params.channel === s.uri ? sessionState(s) : { ...s.chat };
      return { snapshot: { resource: params.channel, state, fromSeq: seq } };
    }
    case "listSessions":
      return { items: [...sessions.values()].filter((x) => x.listed).map(summary) };
    case "createSession": {
      if (sessions.has(params.channel)) throw { code: -32602, message: "That session exists" };
      make(params.channel, params.provider ?? "copilotcli", "", params.workingDirectories?.[0] ?? `${dir}/shop`);
      return {};
    }
    case "disposeSession": {
      if (!s) throw { code: -32602, message: "No such session" };
      s.stop = true;
      s.answer?.(false);
      sessions.delete(s.uri);
      if (s.listed) notify("root/sessionRemoved", { channel: ROOT, session: s.uri }, ROOT);
      return {};
    }
    case "authenticate":
      return {};
    default:
      throw { code: -32601, message: `Method not found: ${method}` };
  }
}

function dispatch(ws: Socket, params: Json) {
  const s = sessions.get(params.channel) ?? [...sessions.values()].find((x) => x.chat.resource === params.channel);
  const action = params.action as Json;
  const origin = { clientId: ws.data.id, clientSeq: params.clientSeq };
  if (!s) return;
  const refuse = (why: string) => {
    const frame = JSON.stringify({ jsonrpc: "2.0", method: "action", params: { channel: params.channel, serverSeq: ++seq, action, origin, rejectionReason: why } });
    ws.send(frame);
  };
  const changed = (changes: Json) => s.listed && notify("root/sessionSummaryChanged", { channel: ROOT, session: s.uri, changes }, ROOT);
  switch (action.type) {
    case "chat/turnStarted": {
      if (s.chat.activeTurn) return refuse("A turn is already running");
      act(params.channel, action, origin);
      if (!s.listed) {
        s.listed = true;
        s.title = s.chat.title = String(action.message.text).split("\n")[0]!.replace(/[.?!]+$/, "").slice(0, 48);
        notify("root/sessionAdded", { channel: ROOT, summary: summary(s) }, ROOT);
        act(s.uri, { type: "session/titleChanged", title: s.title });
      }
      const text = String(action.message.text);
      const script = /\b(explain|what|why|how|describe|tell)\b/i.test(text) ? explain : /\b(fail|error|break|crash)\b/i.test(text) ? fail : change;
      play(s, { id: action.turnId, startedAt: action.startedAt, message: action.message, responseParts: [] }, script);
      return;
    }
    case "chat/toolCallConfirmed":
    case "chat/toolCallResultConfirmed":
      if (!s.answer) return refuse("Nothing is waiting for an answer");
      act(params.channel, action, origin);
      if (action.approved && action.selectedOptionId === "session") s.allowed = true;
      return s.answer(Boolean(action.approved));
    case "chat/turnCancelled":
      if (!s.chat.activeTurn) return refuse("No turn is running");
      act(params.channel, action, origin);
      s.stop = true;
      return s.answer?.(false);
    case "session/titleChanged":
      s.title = action.title;
      act(params.channel, action, origin);
      return changed({ title: s.title });
    case "session/isReadChanged":
      s.status = action.isRead ? s.status | READ : s.status & ~READ;
      act(params.channel, action, origin);
      return changed({ status: s.status });
    case "session/isArchivedChanged":
      s.status = action.isArchived ? s.status | ARCHIVED : s.status & ~ARCHIVED;
      act(params.channel, action, origin);
      return changed({ status: s.status });
    default:
      refuse(`This stand-in host does not know ${action.type}`);
  }
}

Bun.serve<{ id: string; subs: Set<string> }, never>({
  port,
  hostname: "127.0.0.1",
  fetch(req, server) {
    // Like the real host, it wants its connection token.
    if (new URL(req.url).searchParams.get("tkn") !== "fake") return new Response("Forbidden", { status: 403 });
    return server.upgrade(req, { data: { id: "", subs: new Set<string>() } }) ? undefined : new Response("Expected a WebSocket", { status: 400 });
  },
  websocket: {
    open: (ws) => void sockets.add(ws),
    close: (ws) => void sockets.delete(ws),
    message(ws, raw) {
      const msg = JSON.parse(String(raw)) as Json;
      if (msg.id === undefined) {
        if (msg.method === "dispatchAction") dispatch(ws, msg.params);
        else if (msg.method === "unsubscribe") ws.data.subs.delete(msg.params.channel);
        return;
      }
      try {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: request(ws, msg.method, msg.params ?? {}) }));
      } catch (error) {
        const e = error as Json;
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: e.code ?? -32603, message: e.message ?? "Internal error" } }));
      }
    },
  },
});
console.error(`Stand-in agent host on ws://127.0.0.1:${port}/?tkn=fake`);
