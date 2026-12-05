/* The bridge between the page and the core, with the core played by hand: what the page asks for when
   connections come and go, and what it shows when a message could not be sent. Run with `bun test`. */

import { expect, test } from "bun:test";
import { BridgeHost, type Wire } from "../src/bridge.ts";
import type { FromCore, Row, ToCore, WireTurn } from "../src/types.ts";

function start() {
  const posted: ToCore[] = [];
  let tell: (message: FromCore) => void = () => {};
  const wire: Wire = { post: (m) => void posted.push(m), listen: (fn) => (tell = fn) };
  const host = new BridgeHost(wire);
  /** What the page asked for since this was last called, without what is for the app around it. */
  const asked = () => posted.splice(0).filter((m) => !["badge", "notify", "ready"].includes(m.type));
  return { host, tell: (m: FromCore) => tell(m), asked };
}

const row = (id: string, more: Partial<Row> = {}): Row => ({ id, title: `Session ${id}`, agent: "copilotcli", cwd: "/work", status: "idle", unread: false, archived: false, updated: 1, ...more });
const up: FromCore = { type: "host", host: { name: "box", via: "Local", kind: "", protocol: "1.0.0", connected: true }, agents: [{ id: "copilotcli", name: "Copilot", models: [], signedIn: true }], agent: "copilotcli", folders: ["/work"] };
const said = (id: string, prompt: string, state: WireTurn["state"] = "running"): WireTurn => ({ id, prompt, parts: [], state });

/** A page with a kept host, connected, with sessions a and b listed and a open. */
function connected() {
  const page = start();
  page.tell({ type: "setup", saved: true });
  page.tell(up);
  page.tell({ type: "sessions", sessions: [row("a"), row("b")] });
  page.host.select("a");
  page.tell({ type: "chat", session: "a", turns: [] });
  expect(page.asked()).toEqual([{ type: "select", session: "a" }]);
  return page;
}

test("a new core is asked again for the session that is open, after a wake with no word of the old one", () => {
  const page = connected();
  // The app starts another core, as it does when the Mac wakes: the page hears only this.
  page.tell({ type: "setup", saved: true });
  page.tell(up);
  expect(page.asked()).toEqual([]);
  page.tell({ type: "sessions", sessions: [row("a"), row("b")] });
  expect(page.asked()).toEqual([{ type: "select", session: "a" }]);
  // And only once: the list coming again asks for nothing.
  page.tell({ type: "sessions", sessions: [row("a"), row("b", { status: "running" })] });
  expect(page.asked()).toEqual([]);
});

test("a lost connection that comes back opens the same session again", () => {
  const page = connected();
  page.tell({ type: "down", text: "the host closed the connection" });
  expect(page.host.view.host.connected).toBe(false);
  expect(page.host.problem).toBe("The host closed the connection");
  page.tell({ type: "setup", saved: true });
  page.tell(up);
  page.tell({ type: "sessions", sessions: [row("a")] });
  expect(page.asked()).toEqual([{ type: "select", session: "a" }]);
});

test("a kept host that cannot be reached at launch is not asked for again", () => {
  const page = start();
  page.tell({ type: "setup", saved: true });
  page.tell({ type: "down", text: "timed out connecting to the agent host" });
  expect(page.host.setup).toBeNull();
  expect(page.host.problem).toBe("Timed out connecting to the agent host");
});

test("an address just typed that is refused keeps its form, with the reason", () => {
  const page = start();
  page.tell({ type: "setup", saved: false });
  page.host.connect(true, { address: "ws://127.0.0.1:1/?tkn=x" });
  expect(page.host.setup).toEqual({ busy: true });
  page.tell({ type: "setup", saved: true });
  page.tell({ type: "down", text: "timed out connecting to the agent host" });
  expect(page.host.setup).toEqual({ error: "Timed out connecting to the agent host", busy: false });
});

test("a first message that failed stays, and sending it again makes the session again", () => {
  const page = connected();
  const s = page.host.draft("copilotcli", "/nowhere");
  page.host.send(s.id, "Do the thing");
  expect(page.asked()).toEqual([{ type: "create", session: s.id, agent: "copilotcli", cwd: "/nowhere", text: "Do the thing", model: undefined }]);
  page.tell({ type: "notice", tone: "error", text: "that folder is not there", session: s.id });
  expect(s.status).toBe("error");
  expect(s.turns.at(-1)?.parts).toEqual([{ kind: "error", text: "That folder is not there" }]);
  // The host never listed it; it is still in the list, with its words.
  page.tell({ type: "sessions", sessions: [row("a"), row("b")] });
  expect(page.host.find(s.id)?.turns[0]?.prompt).toBe("Do the thing");
  page.host.send(s.id, "Do the thing");
  expect(page.asked()).toEqual([{ type: "create", session: s.id, agent: "copilotcli", cwd: "/nowhere", text: "Do the thing", model: undefined }]);
  // Once the host shows the turn, it is a session like any other.
  page.tell({ type: "sessions", sessions: [row(s.id, { title: "" }), row("a"), row("b")] });
  expect(page.host.find(s.id)?.title).toBe("Do the thing");
  page.tell({ type: "turn", session: s.id, turn: said("t1", "Do the thing") });
  expect(page.host.find(s.id)?.turns.map((t) => t.id)).toEqual(["t1"]);
  page.tell({ type: "turn", session: s.id, turn: said("t1", "Do the thing", "complete") });
  page.host.send(s.id, "And another");
  expect(page.asked()).toEqual([{ type: "send", session: s.id, text: "And another", model: undefined }]);
});

test("what was sent stays in view while the host has only shown what came before", () => {
  const page = connected();
  page.host.send("a", "Next thing");
  page.tell({ type: "chat", session: "a", turns: [said("t0", "Earlier", "complete")] });
  expect(page.host.find("a")?.turns.map((t) => t.prompt)).toEqual(["Earlier", "Next thing"]);
  page.tell({ type: "chat", session: "a", turns: [said("t0", "Earlier", "complete"), said("t1", "Next thing")] });
  expect(page.host.find("a")?.turns.map((t) => t.id)).toEqual(["t0", "t1"]);
});

test("a message on its way when the connection goes is marked as not taken", () => {
  const page = connected();
  page.host.send("a", "Next thing");
  page.tell({ type: "down", text: "the host closed the connection" });
  const turn = page.host.find("a")?.turns.at(-1);
  expect(turn?.state).toBe("error");
  expect(turn?.parts[0]).toEqual({ kind: "error", text: "The connection was lost before the host took this." });
});

test("an answer goes to the tool call it was given for", () => {
  const page = connected();
  const tool = (id: string) => ({ kind: "tool" as const, id, tool: "shell" as const, title: id, state: "waiting" as const });
  page.tell({ type: "turn", session: "a", turn: { ...said("t1", "Run two things"), parts: [tool("one"), tool("two")] } });
  page.host.confirm("a", true, undefined, "two");
  page.host.confirm("a", false);
  page.host.confirm("a", true, undefined, "gone");
  expect(page.asked()).toEqual([
    { type: "confirm", session: "a", tool: "two", yes: true, option: undefined },
    { type: "confirm", session: "a", tool: "one", yes: false, option: undefined },
  ]);
});

test("an answer to what the agent asked goes to the request it was asked in, and a skip carries no answers", () => {
  const page = connected();
  const asking: WireTurn = { id: "t1", prompt: "ask me", state: "running", parts: [{ kind: "ask", id: "r1", message: "Which?", state: "waiting", questions: [{ id: "area", kind: "single-select", message: "Area", options: [{ id: "x", label: "X" }] }] }] };
  page.tell({ type: "turn", session: "a", turn: asking });
  expect(page.host.find("a")?.turns.at(-1)?.parts[0]).toMatchObject({ kind: "ask", id: "r1", state: "waiting" });
  page.host.answer("a", "r1", { area: "x" });
  page.host.answer("a", "r1");
  expect(page.asked()).toEqual([
    { type: "answer", session: "a", request: "r1", answers: { area: "x" } },
    { type: "answer", session: "a", request: "r1", answers: undefined },
  ]);
});

test("the host's automations are kept as the core tells them, and what is asked of them is passed on", () => {
  const page = connected();
  let told = 0;
  page.host.onAutomations(() => told++);
  expect(page.host.automations).toEqual({ supported: false, on: false, items: [] });
  const one = { id: "ahp-automation:/a", title: "Morning check", prompt: "Run the tests", enabled: true, canUpdate: true, canRemove: true, canRun: true, runs: [] };
  page.tell({ type: "automations", supported: true, on: true, automations: [one] });
  expect(told).toBe(1);
  expect(page.host.automations).toEqual({ supported: true, on: true, items: [one] });
  // A session one of them started says which.
  page.tell({ type: "sessions", sessions: [row("a"), row("c", { automation: one.id })] });
  expect(page.host.find("c")?.automation).toBe(one.id);
  page.asked();
  const form = { title: "Evening check", prompt: "Run the tests", agent: "copilotcli", schedule: { cron: "30 18 * * 1-5", zone: "UTC" }, enabled: true };
  page.host.saveAutomation(form);
  page.host.saveAutomation(form, one.id);
  page.host.enableAutomation(one.id, false);
  page.host.runAutomation(one.id);
  page.host.removeAutomation(one.id);
  page.host.automationsOn(false);
  expect(page.asked()).toEqual([
    { type: "automationSave", id: undefined, ...form },
    { type: "automationSave", id: one.id, ...form },
    { type: "automationEnable", id: one.id, on: false },
    { type: "automationRun", id: one.id },
    { type: "automationRemove", id: one.id },
    { type: "automationsOn", on: false },
  ]);
});

test("what is said while a turn runs is kept with its session, and can be taken back", () => {
  const page = connected();
  page.host.queue("a", "and then the tests");
  page.tell({ type: "queued", session: "a", messages: [{ id: "q1", text: "and then the tests" }] });
  expect(page.host.find("a")?.queued).toEqual([{ id: "q1", text: "and then the tests" }]);
  page.host.unqueue("a", "q1");
  expect(page.asked()).toEqual([
    { type: "queue", session: "a", text: "and then the tests", model: undefined },
    { type: "unqueue", session: "a", id: "q1" },
  ]);
  page.tell({ type: "queued", session: "a", messages: [] });
  expect(page.host.find("a")?.queued).toEqual([]);
});

test("a session's chats are kept with it, and the page asks for another by the session and the chat", () => {
  const page = connected();
  page.tell({ type: "chats", session: "a", open: "c1", chats: [{ id: "c1", title: "", status: "idle" }, { id: "c2", title: "Side", status: "running" }] });
  expect(page.host.find("a")?.chat).toBe("c1");
  expect(page.host.find("a")?.chats?.map((c) => c.id)).toEqual(["c1", "c2"]);
  // The list coming again does not forget them.
  page.tell({ type: "sessions", sessions: [row("a"), row("b")] });
  expect(page.host.find("a")?.chats?.length).toBe(2);
  page.asked();
  page.host.chatNew("a");
  page.host.chatNew("a", "t1");
  page.host.chatSelect("a", "c2");
  page.host.chatRemove("a", "c2");
  expect(page.asked()).toEqual([
    { type: "chatNew", session: "a", fork: undefined },
    { type: "chatNew", session: "a", fork: "t1" },
    { type: "chatSelect", session: "a", chat: "c2" },
    { type: "chatRemove", session: "a", chat: "c2" },
  ]);
});

test("what the host suggests comes back to the question that asked, and what was picked goes with the message", async () => {
  const page = connected();
  const first = page.host.complete("a", "look at @re", 11);
  const second = page.host.complete("a", "look at @rea", 12);
  const [one, two] = page.asked() as Extract<ToCore, { type: "complete" }>[];
  expect(one).toMatchObject({ type: "complete", session: "a", text: "look at @re", offset: 11 });
  // Answered out of order, each still gets its own.
  page.tell({ type: "completions", session: "a", seq: two!.seq, items: [{ id: "s2", label: "README.md", insert: "@README.md", kind: "file", start: 8, end: 12 }] });
  page.tell({ type: "completions", session: "a", seq: one!.seq, items: [] });
  expect(await first).toEqual([]);
  expect((await second).map((s) => s.id)).toEqual(["s2"]);
  page.host.send("a", "look at @README.md", [], ["s2"]);
  expect(page.asked()).toEqual([{ type: "send", session: "a", text: "look at @README.md", model: undefined, attachments: ["s2"] }]);
  // A session the host has not been told of has nobody to ask.
  const draft = page.host.draft();
  expect(await page.host.complete(draft.id, "@", 1)).toEqual([]);
  expect(page.asked()).toEqual([]);
});

test("the folders of a folder come back to whoever asked for them", async () => {
  const page = connected();
  const asked = page.host.folders("/Users/ada");
  const [ask] = page.asked() as Extract<ToCore, { type: "folders" }>[];
  expect(ask).toMatchObject({ type: "folders", path: "/Users/ada" });
  page.tell({ type: "folders", seq: ask!.seq, path: "/Users/ada", parent: "/Users", folders: [{ name: "src", path: "/Users/ada/src" }] });
  expect(await asked).toEqual({ path: "/Users/ada", parent: "/Users", folders: [{ name: "src", path: "/Users/ada/src" }], error: undefined });
});

test("a session's gathered changes are kept with it, and a file's lines come back to whoever asked", async () => {
  const page = connected();
  page.tell({ type: "changes", session: "a", sets: [{ id: "a/changeset/session", label: "Session" }], set: null });
  expect(page.host.find("a")?.gathered?.set).toBeNull();
  page.host.watchChanges("a");
  page.tell({ type: "changes", session: "a", sets: [{ id: "a/changeset/session", label: "Session" }], set: "a/changeset/session", state: "ready", files: [{ id: "f1", file: "/w/a.ts", added: 2, removed: 1, how: "changed" }], operations: [{ id: "discard-changes", label: "Discard Changes", all: false, file: true, state: "ready" }] });
  expect(page.host.find("a")?.gathered?.files?.[0]?.file).toBe("/w/a.ts");
  page.asked();
  const lines = page.host.diff("a", "f1");
  const [ask] = page.asked() as Extract<ToCore, { type: "diff" }>[];
  expect(ask).toMatchObject({ type: "diff", session: "a", file: "f1" });
  page.tell({ type: "diff", session: "a", seq: ask!.seq, file: "f1", lines: [{ t: "+", text: "new" }] });
  expect(await lines).toEqual([{ t: "+", text: "new" }]);
  page.host.changeOp("a", "discard-changes", "f1");
  page.host.unwatchChanges("a");
  expect(page.asked()).toEqual([
    { type: "changeOp", session: "a", operation: "discard-changes", file: "f1" },
    { type: "changesClose", session: "a" },
  ]);
});

test("what a terminal says reaches whoever listens, and what is typed is sent to it", () => {
  const page = connected();
  const heard: string[] = [];
  page.host.onTerminal((m) => heard.push(m.type === "terminalExit" ? `exit ${m.code}` : m.type === "terminalTitle" ? m.title : m.data));
  page.host.terminalNew("ahp-terminal:/t1", "/w", 80, 24);
  page.host.terminalInput("ahp-terminal:/t1", "ls\r");
  page.host.terminalResize("ahp-terminal:/t1", 100, 30);
  page.host.terminalClose("ahp-terminal:/t1");
  expect(page.asked()).toEqual([
    { type: "terminalNew", id: "ahp-terminal:/t1", cwd: "/w", cols: 80, rows: 24 },
    { type: "terminalInput", id: "ahp-terminal:/t1", data: "ls\r" },
    { type: "terminalResize", id: "ahp-terminal:/t1", cols: 100, rows: 30 },
    { type: "terminalClose", id: "ahp-terminal:/t1" },
  ]);
  page.tell({ type: "terminal", id: "ahp-terminal:/t1", title: "zsh", data: "$ " });
  page.tell({ type: "terminalData", id: "ahp-terminal:/t1", data: "\u001b[1mhi\u001b[0m\r\n" });
  page.tell({ type: "terminalTitle", id: "ahp-terminal:/t1", title: "vim" });
  page.tell({ type: "terminalExit", id: "ahp-terminal:/t1", code: 0 });
  expect(heard).toEqual(["$ ", "\u001b[1mhi\u001b[0m\r\n", "vim", "exit 0"]);
});

test("the host's settings are kept, and a change is sent by its key", () => {
  const page = connected();
  page.tell({ type: "settings", settings: [{ key: "automationsEnabled", title: "Automations", kind: "switch", value: false, readOnly: false }] });
  expect(page.host.settings.map((s) => s.key)).toEqual(["automationsEnabled"]);
  page.asked();
  page.host.setSetting("automationsEnabled", true);
  expect(page.asked()).toEqual([{ type: "setting", key: "automationsEnabled", value: true }]);
  // Shown as changed until the host says how it is.
  expect(page.host.settings[0]?.value).toBe(true);
});

test("what a session is given is kept with it, and a switch is sent by the session and the thing", () => {
  const page = connected();
  page.tell({ type: "customizations", session: "a", items: [{ id: "p1", name: "Plug", kind: "plugin", on: true }, { id: "m1", name: "srv", kind: "mcpServer", on: true, state: "ready" }] });
  expect(page.host.find("a")?.customs?.map((c) => c.id)).toEqual(["p1", "m1"]);
  page.tell({ type: "sessions", sessions: [row("a"), row("b")] });
  expect(page.host.find("a")?.customs?.length).toBe(2);
  page.asked();
  page.host.customize("a", "p1", false);
  page.host.mcpServer("a", "m1", false);
  expect(page.asked()).toEqual([
    { type: "customize", session: "a", id: "p1", on: false },
    { type: "mcpServer", session: "a", id: "m1", run: false },
  ]);
});

test("earlier turns, taking a message back and the draft the host keeps", () => {
  const page = connected();
  page.tell({ type: "chat", session: "a", turns: [], more: true });
  expect(page.host.find("a")?.more).toBe(true);
  page.asked();
  page.host.older("a");
  page.host.rewind("a", "t1");
  page.host.draftText("a", "half a thought");
  // Said once: the host already has it.
  page.host.draftText("a", "half a thought");
  expect(page.asked()).toEqual([
    { type: "older", session: "a" },
    { type: "rewind", session: "a", turn: "t1" },
    { type: "draft", session: "a", text: "half a thought" },
  ]);
  const heard: string[] = [];
  page.host.onDraft((id, text) => heard.push(`${id}:${text}`));
  // The host saying back what this page told it is not news; another app's words are.
  page.tell({ type: "draft", session: "a", chat: "c1", text: "half a thought" });
  page.tell({ type: "draft", session: "a", chat: "c1", text: "from elsewhere" });
  expect(heard).toEqual(["a:from elsewhere"]);
  expect(page.host.find("a")?.hostDraft).toBe("from elsewhere");
});

test("what an agent shows beside the chat is kept with its session", () => {
  const page = connected();
  page.tell({ type: "canvases", session: "a", items: [{ id: "ahp-canvas:/c1", title: "Sprint board", status: "3 cards", from: "Board", url: "http://127.0.0.1:4010/board" }] });
  expect(page.host.find("a")?.canvases?.[0]).toMatchObject({ title: "Sprint board", url: "http://127.0.0.1:4010/board" });
  page.tell({ type: "sessions", sessions: [row("a"), row("b")] });
  expect(page.host.find("a")?.canvases?.length).toBe(1);
  page.tell({ type: "canvases", session: "a", items: [] });
  expect(page.host.find("a")?.canvases).toEqual([]);
});
