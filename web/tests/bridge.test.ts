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
