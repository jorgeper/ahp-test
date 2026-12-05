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

type Chat = { resource: string; title: string; status: number; modifiedAt: string; turns: Json[]; activeTurn?: Json; queuedMessages?: Json[]; draft?: Json; turnsNextCursor?: string };

/** Turns from before the ones a chat starts with, by the cursor that asks for them. */
const earlier = new Map<string, Json[]>();
type Session = {
  uri: string;
  provider: string;
  title: string;
  status: number;
  dirs: string[];
  createdAt: string;
  modifiedAt: string;
  /** The chat that is being worked in: one of `chats`. The made-up agent works in one chat of a session at a time. */
  chat: Chat;
  chats: Chat[];
  listed: boolean;
  /** What the session is given beyond its agent. */
  customs?: Json[];
  /** The files the session changed, by address, and those of them that were accepted. */
  changed?: Map<string, Json>;
  accepted?: Set<string>;
  /** Called with the person's yes or no when a tool call is waiting. */
  answer?: (yes: boolean) => void;
  /** Set while a question waits: called with the action that completed it. */
  said?: (action: Json) => void;
  /** "Allow in this session" was picked: later tool calls here are not asked about. */
  allowed?: boolean;
  stop?: boolean;
  /** The automation and the run that started it, when one did. */
  origin?: Json;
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
  // Like the real host, it runs no automations until it is told it may.
  config: {
    schema: { type: "object", properties: { globalAutoApproveEnabled: { type: "boolean", title: "Global Auto Approve", description: "When on, every tool call is approved without asking." }, keepAwakeWhileWorking: { type: "string", title: "Keep Awake While Working", enum: ["never", "always", "whenPluggedIn"], description: "Controls when this host prevents idle sleep while a chat is working." }, "http.proxy": { type: "string", title: "HTTP Proxy", description: "The proxy URL used by network requests from the host." }, skillCharBudget: { type: "number", title: "Skill Character Budget" }, workspaceTrust: { type: "object", title: "Workspace Trust", readOnly: true }, ahpJsonlLoggingEnabled: { type: "boolean", title: "AHP Transport Logging", readOnly: true }, automationsEnabled: { type: "boolean", title: "Automations", description: "Whether this Agent Host may run automations.", default: false } } },
    values: { automationsEnabled: false } as Json,
  },
};

const AUTOMATIONS = "ahp-automations://";
/** The automations it keeps, as the entries a real host publishes. */
const automations: Json[] = [];

const summary = (s: Session) => ({
  resource: s.uri,
  provider: s.provider,
  title: s.title,
  status: s.status,
  createdAt: s.createdAt,
  modifiedAt: s.modifiedAt,
  workingDirectories: s.dirs,
  defaultChat: s.chat.resource,
  ...(s.origin ? { origin: s.origin } : {}),
});

/** A folder of skills, a plugin and an MCP server: one of each kind a session can be given. */
const customsFor = (): Json[] => [
  { type: "directory", id: "file:///c%3A/Users/ada/.agents/skills", uri: "file:///c%3A/Users/ada/.agents/skills", name: "skills", enabled: true, contents: "skill", writable: true, children: [
    { type: "skill", id: "skill-review", uri: "file:///c%3A/Users/ada/.agents/skills/review/SKILL.md", name: "review", description: "Review a change for bugs before it is merged.", enabled: true },
    { type: "skill", id: "skill-release", uri: "file:///c%3A/Users/ada/.agents/skills/release/SKILL.md", name: "release-notes", description: "Write release notes from the commits since the last tag.", enabled: true },
  ] },
  { type: "directory", id: "file:///c%3A/Users/ada/.copilot/agents", uri: "file:///c%3A/Users/ada/.copilot/agents", name: "agents", enabled: true, contents: "agent", writable: true },
  { type: "plugin", id: "plugin-browser", uri: "file:///c%3A/Users/ada/.copilot/plugins/browser", name: "Browser Use", enablement: [{ kind: "global", enabled: true }] },
  { type: "mcpServer", id: "mcp-github", uri: "mcp:/github", name: "github-mcp-server", enablement: [], state: { kind: "ready" } },
];

const chatSummary = (c: Chat) => ({ resource: c.resource, title: c.title, status: c.status, modifiedAt: c.modifiedAt });

/** The session a channel belongs to, with `chat` turned to the chat the channel names. */
function sessionOf(channel: string, turn = false): Session | undefined {
  const s = sessions.get(channel) ?? [...sessions.values()].find((x) => x.chats.some((c) => c.resource === channel));
  const chat = s?.chats.find((c) => c.resource === channel);
  if (s && chat && turn && !s.chat.activeTurn) s.chat = chat;
  return s;
}

const sessionState = (s: Session) => ({
  provider: s.provider,
  title: s.title,
  status: s.status,
  lifecycle: "ready",
  activeClients: [],
  workingDirectories: s.dirs,
  chats: s.chats.map(chatSummary),
  defaultChat: s.chats[0]!.resource,
  customizations: (s.customs ??= customsFor()),
  changesets: [
    { label: "Session", uriTemplate: `${s.uri}/changeset/session`, description: "Show all changes made in this session", changeKind: "session" },
    { label: "Working Set", uriTemplate: `${s.uri}/changeset/working-set`, description: "Show changes made in this session that have not been accepted", changeKind: "working-set" },
  ],
});

/** What is in one of a session's two changesets: all it changed, or what has not been accepted yet. */
function changeset(s: Session, which: string) {
  const working = which === "working-set";
  const files = [...(s.changed ?? [])].filter(([uri]) => !working || !s.accepted?.has(uri)).map(([uri, edit]) => ({ id: uri, edit }));
  const discard = { id: "discard-changes", label: "Discard Changes", icon: "discard", scopes: ["resource"], status: "idle", confirmation: "Are you sure you want to discard the session's changes to '{0}'? This action cannot be undone." };
  const operations = working ? [{ id: "accept-changes", label: "Accept Changes", icon: "check", scopes: ["resource"], status: "idle" }, { ...discard, confirmation: undefined }] : [discard];
  return { status: "ready", files, operations };
}

/** Tells whoever looks at the session's changesets what is in them now. */
function changedNow(s: Session) {
  for (const which of ["session", "working-set"]) {
    const { files, operations } = changeset(s, which);
    act(`${s.uri}/changeset/${which}`, { type: "changeset/contentChanged", files, operations });
  }
}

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
  const chat: Chat = { resource: `ahp-chat:/${crypto.randomUUID()}`, title, status, modifiedAt: at, turns: [] };
  const s: Session = { uri, provider, title, status, dirs: [dir], createdAt: at, modifiedAt: at, listed: false, chat, chats: [chat] };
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

  /** A question to the person, as the real host sends one: the agent's own tool call, then the question. What
   *  this returns is the answers by question id, or nothing when the person declined. */
  async ask(message: string, questions: Json[]): Promise<Json | undefined> {
    const toolCallId = `call${++this.made}`;
    const base = { toolCallId, toolName: "ask_user", displayName: "Ask User" };
    const call: Json = { kind: "toolCall", toolCall: { status: "streaming", ...base } };
    this.parts.push(call);
    this.emit({ type: "chat/toolCallStart", ...base });
    await this.wait(300);
    const ready = { ...base, invocationMessage: "Ask User", toolInput: JSON.stringify({ message }) };
    call.toolCall = { status: "running", ...ready, confirmed: "not-needed" };
    this.emit({ type: "chat/toolCallReady", toolCallId, invocationMessage: "Ask User", toolInput: ready.toolInput, confirmed: "not-needed" });
    const request: Json = { id: crypto.randomUUID(), message, questions };
    const part: Json = { kind: "inputRequest", request };
    this.parts.push(part);
    this.emit({ type: "chat/inputRequested", request: { ...request } });
    setStatus(this.s, NEEDS);
    const done = await new Promise<Json>((said) => (this.s.said = said));
    this.s.said = undefined;
    if (this.s.stop) throw new Stopped();
    part.response = done.response;
    if (done.answers) request.answers = done.answers;
    setStatus(this.s, RUNNING);
    const result = { success: true, pastTenseMessage: "Asked", content: [{ type: "text", text: JSON.stringify(done.answers ?? {}) }] };
    call.toolCall = { status: "completed", ...ready, ...result, confirmed: "not-needed" };
    this.emit({ type: "chat/toolCallComplete", toolCallId, result });
    return done.response === "accept" ? (done.answers ?? {}) : undefined;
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
    if (!o.fail && o.edits?.length) {
      this.s.changed ??= new Map();
      for (const edit of o.edits) this.s.changed.set(edit.after.uri, edit);
      changedNow(this.s);
    }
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

async function question(p: Player) {
  await p.think("I should find out what the person wants before I start.", 600);
  const answers = await p.ask("What would you like to work on? Pick a rough area, or describe it in your own words.", [
    { kind: "single-select", id: "area", title: "Area of work", message: "Area of work", required: false, options: [
      { id: "code_change", label: "Make a code change or fix a bug", recommended: true },
      { id: "review", label: "Review code or a pull request", description: "I read it and say what I would change." },
      { id: "explore", label: "Explore or explain existing code" },
    ] },
    { kind: "multi-select", id: "checks", title: "Checks", message: "What should I run when I am done?", options: [{ id: "tests", label: "The tests" }, { id: "lint", label: "The linter" }] },
    { kind: "text", id: "details", title: "Details", message: "Briefly describe the task.", required: true },
    { kind: "integer", id: "files", message: "How many files may I change at most?", min: 1 },
    { kind: "boolean", id: "commit", message: "Commit when it works?", defaultValue: false },
  ]);
  if (!answers) return void (await p.say("No answer, so I'll stop here. Tell me what you'd like when you're ready."));
  const said = (id: string) => answers[id]?.value?.value;
  await p.say(`Understood: **${said("area") ?? "no area"}**, "${said("details")}". I'll run ${(said("checks") ?? []).join(" and ") || "nothing"} afterwards, change at most ${said("files") ?? "any number of"} files, and ${said("commit") ? "commit" : "not commit"}.`);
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
    // What was said meanwhile is the next turn.
    if (state === "complete") next(s);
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

/** The canvases the stand-in agent has put up, by address: each as a client that follows it is told. */
const canvases = new Map<string, Json>();

/** Puts up a board beside the chat, then changes what it says of itself, as an extension would. */
async function board(p: Player) {
  await p.say("I've put a board up beside the chat.");
  const resource = `ahp-canvas:/${crypto.randomUUID()}`;
  const state = { instanceId: resource, extensionId: "standin.board", extensionName: "Board", canvasId: "kanban", title: "Sprint board", status: "Loading", uri: `http://127.0.0.1:${port}/canvas` };
  canvases.set(resource, state);
  (p.s.chat as Json).canvases = [...((p.s.chat as Json).canvases ?? []), { resource }];
  act(p.s.chat.resource, { type: "chat/canvasesChanged", canvases: (p.s.chat as Json).canvases });
  await p.wait(900);
  const next = { ...state, status: "3 cards" };
  canvases.set(resource, next);
  act(resource, { type: "canvas/stateChanged", canvas: next });
}

const scriptFor = (text: string) => (/\b(canvas|board)\b/i.test(text) ? board : /\b(ask|question)\b/i.test(text) ? question : /\b(explain|what|why|how|describe|tell)\b/i.test(text) ? explain : /\b(fail|error|break|crash)\b/i.test(text) ? fail : change);

/** Starts a turn from the first message that waits, as a host does when a chat falls idle. */
function next(s: Session) {
  const waiting = s.chat.queuedMessages?.shift();
  if (!waiting || s.chat.activeTurn) return;
  act(s.chat.resource, { type: "chat/pendingMessageRemoved", kind: waiting.kind ?? "queued", id: waiting.id });
  const turn = { id: crypto.randomUUID(), startedAt: now(), message: waiting.message, responseParts: [] };
  act(s.chat.resource, { type: "chat/turnStarted", turnId: turn.id, startedAt: turn.startedAt, message: turn.message });
  play(s, turn, scriptFor(String(waiting.message.text)));
}

// ---------- What is there when it starts ----------

const dir = "file:///c%3A/Users/ada/src";
{
  const a = make(`ahp-session:/${crypto.randomUUID()}`, "copilotcli", "Explain how the build works", `${dir}/shop`);
  a.listed = true;
  // A conversation that began before what is first shown of it.
  a.chat.turnsNextCursor = "before-t1";
  earlier.set("before-t1", [
    { id: "t0", startedAt: now(), duration: 3100, state: "complete", message: { text: "What is this project?", origin: { kind: "user" } }, responseParts: [{ kind: "markdown", id: "m0", content: "A small shop: a page, a greeting, and the tests for both." }] },
  ]);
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

// ---------- Automations ----------

/** Tells everyone how an automation now stands. A schedule that is followed is due tomorrow at nine: this
 *  stand-in does not read cron, and never starts a run by itself. */
function publish(entry: Json) {
  const scheduled = entry.definition.enabled && entry.definition.triggers.some((t: Json) => t.kind === "schedule");
  const next = new Date(Date.now() + 24 * 60 * 60 * 1000);
  next.setHours(9, 0, 0, 0);
  if (scheduled) entry.nextRunAt = next.toISOString();
  else delete entry.nextRunAt;
  act(AUTOMATIONS, { type: "automation/set", automation: structuredClone(entry) });
}

/** Runs an automation now: a session of its own, which says its piece and ends. */
function runAutomation(entry: Json): string {
  const run: Json = { resource: `ahp-automation-run:/${crypto.randomUUID()}`, automation: entry.resource, origin: { kind: "manual" }, lifecycle: { status: "pending", createdAt: now() }, sessionCount: 0 };
  entry.runs.unshift(run);
  publish(entry);
  const template = entry.definition.session;
  const s = make(`ahp-session:/${crypto.randomUUID()}`, template.provider ?? "copilotcli", entry.definition.title, template.workingDirectories?.[0] ?? `${dir}/shop`, RUNNING);
  s.origin = { kind: "automation", automation: entry.resource, run: run.resource };
  s.listed = true;
  notify("root/sessionAdded", { channel: ROOT, summary: summary(s) }, ROOT);
  run.lifecycle = { status: "running", createdAt: run.lifecycle.createdAt, startedAt: now() };
  run.primarySession = s.uri;
  run.sessionCount = 1;
  publish(entry);
  const message = { ...entry.definition.message };
  play(s, { id: crypto.randomUUID(), startedAt: now(), message, responseParts: [] }, async (p) => {
    await p.wait(1500);
    await p.say(`This is the run of **${entry.definition.title}**. A real host would now do what it was told: “${message.text}”`);
    run.lifecycle = { ...run.lifecycle, status: "completed", completedAt: now() };
    publish(entry);
  });
  return run.resource;
}

/** What a client asked to be done to the automations. Returns why not, when it is refused. */
function automate(action: Json): string | undefined {
  if (action.type === "root/configChanged") return void Object.assign(root.config.values, action.config);
  const at = automations.findIndex((a) => a.resource === action.resource);
  const entry = automations[at];
  switch (action.type) {
    case "automation/createRequested": {
      if (!root.config.values.automationsEnabled) return "Automations are disabled.";
      if (entry) return "That automation exists";
      if (action.definition.disableConditions?.some((c: Json) => c.kind !== "afterDate")) return "Each disable condition must have kind 'afterDate'.";
      const made = { resource: action.resource, definition: action.definition, runs: [], operations: ["update", "remove", "run"], createdAt: now(), modifiedAt: now() };
      automations.push(made);
      return void publish(made);
    }
    case "automation/updateRequested":
      if (!entry) return "No such automation";
      Object.assign(entry.definition, action.changes);
      entry.modifiedAt = now();
      return void publish(entry);
    case "automation/removed":
      if (!entry) return;
      automations.splice(at, 1);
      return void act(AUTOMATIONS, action);
    default:
      return `This stand-in host does not know ${action.type}`;
  }
}

// ---------- The protocol ----------

function request(ws: Socket, method: string, params: Json): Json {
  const s = sessionOf(params.channel, true);
  switch (method) {
    case "initialize":
      ws.data.id = params.clientId;
      return { protocolVersion: "1.0.0", serverSeq: seq, snapshots: [], defaultDirectory: `${dir}/shop` };
    case "subscribe": {
      ws.data.subs.add(params.channel);
      if (params.channel === ROOT) return { snapshot: { resource: ROOT, state: root, fromSeq: seq } };
      if (params.channel === AUTOMATIONS) return { snapshot: { resource: AUTOMATIONS, state: { entries: automations }, fromSeq: seq } };
      const canvas = canvases.get(params.channel);
      if (canvas) return { snapshot: { resource: params.channel, state: canvas, fromSeq: seq } };
      const shell = terminals.get(params.channel);
      if (shell) return { snapshot: { resource: params.channel, fromSeq: seq, state: { title: "sh", cwd: shell.cwd, cols: 80, rows: 24, isPty: true, lifecycle: { status: "running" }, claim: { kind: "client", clientId: ws.data.id }, content: [{ type: "unclassified", value: `Stand-in shell. Try: ls, pwd, echo, exit.\r\n${shell.cwd} $ ` }] } } };
      const set = /^(.*)\/changeset\/(session|working-set)$/.exec(params.channel);
      const of = set && sessions.get(set[1]!);
      if (of) return { snapshot: { resource: params.channel, state: changeset(of, set[2]!), fromSeq: seq } };
      if (!s) throw { code: -32602, message: "No such channel" };
      const state = params.channel === s.uri ? sessionState(s) : { ...s.chats.find((c) => c.resource === params.channel)! };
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
    case "fetchTurns": {
      const chat = s?.chats.find((c) => c.resource === params.channel);
      const turns = earlier.get(params.cursor);
      if (!chat || !turns) throw { code: -32602, message: "Unrecognised cursor" };
      chat.turns.unshift(...turns);
      chat.turnsNextCursor = undefined;
      act(chat.resource, { type: "chat/turnsLoaded", turns });
      return {};
    }
    case "createTerminal": {
      terminals.set(params.channel, { line: "", cwd: String(params.cwd ?? `${dir}/shop`).replace(/^file:\/\/\//, "").replace("%3A", ":") });
      return {};
    }
    case "disposeTerminal":
      terminals.delete(params.channel);
      return {};
    case "createChat": {
      const of = sessions.get(params.channel);
      if (!of) throw { code: -32602, message: "No such session" };
      const from = params.source && of.chats.find((c) => c.resource === params.source.chat);
      const upTo = from ? from.turns.findIndex((t: Json) => t.id === params.source.turnId) : -1;
      if (params.source && upTo < 0) throw { code: -32602, message: "No such turn to continue from" };
      const chat: Chat = { resource: params.chat, title: from ? `Forked: ${from.title}` : (params.title ?? ""), status: 1, modifiedAt: now(), turns: from ? structuredClone(from.turns.slice(0, upTo + 1)) : [] };
      of.chats.push(chat);
      act(of.uri, { type: "session/chatAdded", summary: chatSummary(chat) });
      return {};
    }
    case "disposeChat": {
      const of = sessionOf(params.channel);
      if (!of || of.chats.length < 2) throw { code: -32602, message: "A session keeps at least one chat" };
      of.chats = of.chats.filter((c) => c.resource !== params.channel);
      if (of.chat.resource === params.channel) of.chat = of.chats[0]!;
      act(of.uri, { type: "session/chatRemoved", chat: params.channel });
      return {};
    }
    case "resourceRead": {
      // The made-up files have a made-up before and after.
      const file = String(params.uri).split("/").pop();
      const before = `// ${file}\nexport function greet(name: string) {\n  return "Hello " + name;\n}\n`;
      const after = `// ${file}\nexport function greet(name?: string) {\n  const who = name?.trim() || "there";\n  return \`Hello, \${who}!\`;\n}\n`;
      return { data: String(params.uri).includes("/before/") ? before : after, encoding: "utf-8", contentType: "text/plain" };
    }
    case "invokeChangesetOperation": {
      const set = /^(.*)\/changeset\/(session|working-set)$/.exec(params.channel);
      const of = set && sessions.get(set[1]!);
      const uri = params.target?.resource;
      if (!of || !of.changed?.has(uri)) throw { code: -32602, message: "No such file among the changes" };
      const name = String(uri).split("/").pop();
      if (params.operationId === "accept-changes") (of.accepted ??= new Set()).add(uri);
      else of.changed.delete(uri);
      changedNow(of);
      return { message: { markdown: params.operationId === "accept-changes" ? `Accepted the changes to \`${name}\`.` : `Discarded the changes to \`${name}\`.` } };
    }
    case "resourceList": {
      // A small made-up disk: the folder the sessions work in, and a few beside and below it.
      const tree: Record<string, string[]> = {
        "file:///c%3A/": ["Users", "Windows"],
        "file:///c%3A/Users": ["ada"],
        "file:///c%3A/Users/ada": ["src", "Documents", ".config"],
        "file:///c%3A/Users/ada/src": ["shop", "site", "notes"],
        "file:///c%3A/Users/ada/src/shop": ["src", "tests"],
      };
      const at = String(params.uri).replace(/^file:\/\/\/c:/i, "file:///c%3A").replace(/(.)\/$/, "$1");
      const names = tree[at] ?? tree[`${at}/`];
      const parent = tree[at.slice(0, at.lastIndexOf("/"))];
      if (!names && !parent?.includes(at.slice(at.lastIndexOf("/") + 1))) throw Object.assign(new Error(`Directory not found: ${params.uri}`), { code: -32008 });
      return { entries: [...(names ?? []).map((name) => ({ name, type: "directory" })), { name: "notes.txt", type: "file" }] };
    }
    case "completions": {
      // The word the caret is in: files of the folder for a mention, a few commands for a slash.
      const word = /(^|\s)([@#/]\S*)$/.exec(String(params.text).slice(0, params.offset))?.[2];
      if (!word) return { items: [] };
      const range = { rangeStart: params.offset - word.length, rangeEnd: params.offset };
      const typed = word.slice(1).toLowerCase();
      const folder = s?.dirs[0] ?? `${dir}/shop`;
      const items =
        word[0] === "/"
          ? [
              { insertText: "/rename ", attachment: { type: "simple", label: "/rename", _meta: { command: "rename", description: "Rename this chat" } } },
              { insertText: "/review ", attachment: { type: "simple", label: "/review", _meta: { command: "review", description: "Review the changes so far" } } },
              { insertText: "", attachment: { type: "simple", label: "/autopilot on", _meta: { command: "autopilot", action: { applyConfig: { mode: "autopilot" } } } } },
            ]
          : ["package.json", "README.md", "src/greet.ts", "src/app.ts", "tests/greet.test.ts"].map((f) => ({ insertText: `${word[0]}${f.split("/").pop()}`, attachment: { type: "resource", label: f, uri: `${folder}/${f}`, displayKind: "document" } }));
      return { items: items.filter((i) => i.attachment.label.toLowerCase().includes(typed)).map((i) => ({ ...i, ...range })) };
    }
    case "runAutomation": {
      if (!root.config.values.automationsEnabled) throw { code: -32603, message: "Automations are disabled." };
      const entry = automations.find((a) => a.resource === params.automation);
      if (!entry) throw { code: -32602, message: "No such automation" };
      return { resource: runAutomation(entry) };
    }
    default:
      throw { code: -32601, message: `Method not found: ${method}` };
  }
}

/** The stand-in shells, by address: what is typed on the line so far, and the folder they are in. */
const terminals = new Map<string, { line: string; cwd: string }>();

/** A shell that knows four commands: enough to see typing, output and the end of one. */
function typed(channel: string, data: string) {
  const shell = terminals.get(channel);
  if (!shell) return;
  const say = (text: string) => act(channel, { type: "terminal/data", data: text });
  for (const key of data) {
    if (key === "\r") {
      const [cmd, ...rest] = shell.line.trim().split(/\s+/);
      shell.line = "";
      if (cmd === "exit") {
        say("\r\n");
        terminals.delete(channel);
        return act(channel, { type: "terminal/exited", exitCode: 0 });
      }
      const out = cmd === "ls" ? "README.md  package.json  \x1b[1;34msrc\x1b[0m  \x1b[1;34mtests\x1b[0m" : cmd === "pwd" ? shell.cwd : cmd === "echo" ? rest.join(" ") : cmd ? `sh: command not found: ${cmd}` : "";
      say(`\r\n${out}${out ? "\r\n" : ""}${shell.cwd} $ `);
    } else if (key === "\x7f") {
      if (shell.line) {
        shell.line = shell.line.slice(0, -1);
        say("\b \b");
      }
    } else if (key >= " ") {
      shell.line += key;
      say(key);
    }
  }
}

function dispatch(ws: Socket, params: Json) {
  if (terminals.has(params.channel)) {
    if (params.action.type === "terminal/input") typed(params.channel, params.action.data);
    return;
  }
  const s = sessionOf(params.channel, true);
  const action = params.action as Json;
  const origin = { clientId: ws.data.id, clientSeq: params.clientSeq };
  if (params.channel === ROOT || params.channel === AUTOMATIONS) {
    const why = automate(action);
    // What a client asks of the automations is not echoed as done: the host answers with how they now stand.
    if (why) ws.send(JSON.stringify({ jsonrpc: "2.0", method: "action", params: { channel: params.channel, serverSeq: ++seq, action, origin, rejectionReason: why } }));
    else if (params.channel === ROOT) act(ROOT, action, origin);
    return;
  }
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
      play(s, { id: action.turnId, startedAt: action.startedAt, message: action.message, responseParts: [] }, scriptFor(String(action.message.text)));
      return;
    }
    case "chat/pendingMessageSet":
      act(params.channel, action, origin);
      (s.chat.queuedMessages ??= []).push({ id: action.id, kind: action.kind, message: action.message });
      return next(s);
    case "chat/truncated": {
      if (s.chat.activeTurn) return refuse("A turn is running");
      const at = action.turnId ? s.chat.turns.findIndex((t) => t.id === action.turnId) : -1;
      if (action.turnId && at < 0) return refuse("No such turn");
      s.chat.turns = s.chat.turns.slice(0, at + 1);
      return act(params.channel, action, origin);
    }
    case "chat/draftChanged":
      s.chat.draft = action.draft;
      return act(params.channel, action, origin);
    case "chat/pendingMessageRemoved":
      act(params.channel, action, origin);
      s.chat.queuedMessages = s.chat.queuedMessages?.filter((m) => m.id !== action.id);
      return;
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
      s.said?.({ response: "cancel" });
      return s.answer?.(false);
    case "chat/inputCompleted":
      if (!s.said) return refuse("Nothing is waiting for an answer");
      act(params.channel, action, origin);
      return s.said(action);
    case "session/titleChanged":
      s.title = action.title;
      act(params.channel, action, origin);
      return changed({ title: s.title });
    case "session/isReadChanged":
      s.status = action.isRead ? s.status | READ : s.status & ~READ;
      act(params.channel, action, origin);
      return changed({ status: s.status });
    case "session/customizationToggled": {
      const all = (s.customs ??= customsFor());
      const found = all.find((c) => c.id === action.id) ?? all.flatMap((c) => c.children ?? []).find((c: Json) => c.id === action.id);
      if (!found) return;
      const on = action.enablement.find((d: Json) => d.kind === "session")?.enabled ?? true;
      if (found.type === "plugin" || found.type === "mcpServer") found.enablement = action.enablement;
      else found.enabled = on;
      return act(params.channel, action, origin);
    }
    case "session/mcpServerStartRequested":
    case "session/mcpServerStopRequested": {
      const found = (s.customs ??= customsFor()).find((c) => c.id === action.id);
      if (!found) return;
      found.state = { kind: action.type.endsWith("StopRequested") ? "stopped" : "ready" };
      return act(s.uri, { type: "session/customizationsChanged", customizations: s.customs });
    }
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
    // What a canvas shows is an ordinary page.
    if (new URL(req.url).pathname === "/canvas") return new Response("<!doctype html><title>Sprint board</title><h1>Sprint board</h1><p>To do: 2. Doing: 1. Done: 0.</p>", { headers: { "content-type": "text/html" } });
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
