/* The mock host: it keeps the made-up sessions and plays answers into them over time, the way the real host
   streams them. The interface only reads `view`, listens for changes, and calls the methods below, which are
   the same things it will ask of the real host. */

import type { Alert, Change, Host } from "./api.ts";
import { diff } from "./seed.ts";
import type { Answer, Automations, DiffLine, FolderList, HostSetting, Part, Session, Suggestion, ToolPart, Turn, View } from "./types.ts";

type Run = { stop: boolean; answer?: (yes: boolean) => void };
class Stopped extends Error {}
class Failed extends Error {}

let made = 0;
const newId = (kind: string) => `${kind}-m${++made}`;

export class MockHost implements Host {
  readonly view: View;
  readonly real = false;
  readonly setup = null;
  readonly problem = null;
  /** The session the person is looking at: what happens there is read at once. */
  open: string | null = null;
  /** Below 1 everything plays faster. */
  pace = 1;
  #runs = new Map<string, Run>();
  #changes = new Set<(change: Change) => void>();
  #alerts = new Set<(alert: Alert) => void>();

  constructor(view: View) {
    this.view = view;
  }

  onChange(fn: (change: Change) => void) {
    this.#changes.add(fn);
  }

  onAlert(fn: (alert: Alert) => void) {
    this.#alerts.add(fn);
  }

  // The mock has nothing of these to say.
  onNotice() {}
  onOpen() {}
  onCommand() {}

  select(id: string | null) {
    this.open = id;
  }

  emit(id: string | null, list = true) {
    for (const fn of this.#changes) fn({ id, list });
  }

  find(id: string | null): Session | undefined {
    return this.view.sessions.find((s) => s.id === id);
  }

  /** Carries on the turns that were under way when the mock opened. */
  start() {
    const redirect = this.find("s-redirect");
    const waiting = redirect?.turns.at(-1)?.parts.at(-1);
    if (redirect && waiting?.kind === "tool") {
      this.#play(redirect, redirect.turns.at(-1)!, async (p) => {
        if (!(await p.ask(waiting, "Run this command?", true))) {
          await p.say("I made both edits but did not run the tests. Run `bun test tests/redirect.test.ts` when you want to check them.");
          return;
        }
        await p.work(waiting, 1500, "bun test v1.4.5\n\ntests/redirect.test.ts:\n ✓ an address on this site is kept [0.6ms]\n ✓ another site is refused [0.2ms]\n ✓ the query string is kept [0.2ms]\n ✓ the place on the page is kept [0.1ms]\n ✓ a query string cannot smuggle in another site [0.2ms]\n\n 5 pass\n 0 fail\n Ran 5 tests across 1 file. [48ms]");
        waiting.title = "Ran the redirect tests";
        await p.say("Fixed. `safeRedirect()` now hands back the whole address, so people land where they asked to go:\n\n- `/orders?status=open&page=2` keeps its query string.\n- `/help#returns` keeps its place on the page.\n- An address on another site is still refused, and there is a test that a query string cannot be used to get around that.\n\nAll five tests pass. The change is on `fix/login-redirect`, not yet committed.");
      });
    }
    const retry = this.find("s-retry");
    if (retry) {
      this.#play(retry, retry.turns.at(-1)!, async (p) => {
        await p.wait(2500);
        await p.tool({ tool: "search", title: "Searched for fetch calls in src/net", input: 'rg -n "fetch\\(" src/net', output: "src/net/client.ts:18:  const res = await fetch(url, init);\nsrc/net/upload.ts:9:  const res = await fetch(url, { method: \"PUT\", body });" }, { ms: 1200 });
        await p.say("Every request but one goes through `get()` in `src/net/client.ts`, so the retry belongs there. Uploads call `fetch` on their own, and I'll leave those alone: sending a file twice is not safe to do without asking.\n\nThe plan:\n\n1. Try up to three times.\n2. Wait 200ms, then 400ms, between tries.\n3. Try again only when the network failed or the answer was a 503. Anything else is handed back at once.", 90);
        await p.wait(4000);
        const ok = await p.tool(
          {
            tool: "edit",
            title: "Edit src/net/client.ts",
            diffs: [
              diff(
              "src/net/client.ts",
              `@@ -16,6 +16,18 @@ async function get(url: string, tries: number) {
-  const res = await fetch(url, init);
-  return res;
+  for (let attempt = 1; ; attempt++) {
+    try {
+      const res = await fetch(url, init);
+      // Only "try again later" is tried again: any other answer is the answer.
+      if (res.status !== 503 || attempt === tries) return res;
+    } catch (error) {
+      // The network failed. Out of tries: the caller hears about it.
+      if (attempt === tries) throw error;
+    }
+    await sleep(100 * 2 ** attempt);
+  }
 }`,
              ),
            ],
          },
          { ask: "Apply this edit?", ms: 600 },
        );
        if (!ok) {
          await p.say("I left `src/net/client.ts` as it was. Tell me what you'd change about the plan.");
          return;
        }
        await p.tool({ tool: "shell", title: "Run the tests", input: "bun test src/net", output: "bun test v1.4.5\n\n ✓ client > retries a 503 [14.0ms]\n ✓ client > gives up after three tries [22.1ms]\n ✓ client > does not retry a 404 [0.4ms]\n\n 3 pass\n 0 fail" }, { ms: 1600 });
        await p.say("The retry is in `get()`, and the three tests for it pass. Uploads are unchanged.");
      });
    }
  }

  /** A new session that the host has not been told of yet: it becomes real when its first words are sent. */
  draft(agent = "copilot", cwd = this.view.folders[0] ?? "/"): Session {
    const old = this.view.sessions.find((s) => s.draft);
    if (old) return old;
    const models = this.view.agents.find((a) => a.id === agent)?.models ?? [];
    const session: Session = { id: newId("s"), title: "", agent, model: (models[1] ?? models[0])?.id ?? "Auto", cwd, branch: "main", status: "idle", unread: false, archived: false, updated: Date.now(), turns: [], draft: true };
    this.view.sessions.unshift(session);
    this.emit(session.id);
    return session;
  }

  send(id: string, text: string, files: string[] = []) {
    const s = this.find(id);
    if (!s || this.#runs.has(id)) return;
    if (s.draft) {
      s.draft = false;
      s.title = text.split("\n")[0]!.replace(/[.?!]+$/, "").slice(0, 48);
    }
    const turn: Turn = { id: newId("turn"), prompt: text, files: files.length ? files : undefined, parts: [], state: "running", started: Date.now(), model: s.model };
    s.turns.push(turn);
    s.updated = Date.now();
    const script = /\b(explain|what|why|how|describe|tell)\b/i.test(text) ? explain : /\b(fail|error|break|crash)\b/i.test(text) ? fail : change;
    this.#play(s, turn, script);
  }

  /** Stops the turn that is running. */
  cancel(id: string) {
    const run = this.#runs.get(id);
    if (!run) return;
    run.stop = true;
    run.answer?.(false);
  }

  /** The made-up host keeps what is said while a turn runs, and sends it when the turn is done. */
  queue(id: string, text: string) {
    const s = this.find(id);
    if (!s) return;
    (s.queued ??= []).push({ id: `q${Date.now()}${s.queued.length}`, text });
    this.emit(id);
    const wait = setInterval(() => {
      if (!this.find(id)) return clearInterval(wait);
      if (s.status === "running" || s.status === "needs-you") return;
      clearInterval(wait);
      const next = s.queued?.shift();
      this.emit(id);
      if (next) this.send(id, next.text);
    }, 300);
  }

  unqueue(id: string, message: string) {
    const s = this.find(id);
    if (!s) return;
    s.queued = s.queued?.filter((m) => m.id !== message);
    this.emit(id);
  }

  /** The made-up host suggests a few files of the made-up project, and two commands. */
  complete(_id: string, text: string, offset: number): Promise<Suggestion[]> {
    const word = /(^|\s)([@#/]\S*)$/.exec(text.slice(0, offset))?.[2];
    if (!word) return Promise.resolve([]);
    const start = offset - word.length;
    const all: Suggestion[] =
      word[0] === "/"
        ? [
            { id: "c1", label: "/rename", insert: "/rename ", kind: "command", description: "Rename this chat" },
            { id: "c2", label: "/review", insert: "/review ", kind: "command", description: "Review the changes so far" },
          ]
        : ["package.json", "README.md", "src/app.ts", "src/auth/redirect.ts", "tests/redirect.test.ts"].map((f, i) => ({ id: `f${i}`, label: f, insert: `${word[0]}${f.split("/").pop()}`, kind: "file" as const }));
    const typed = word.slice(1).toLowerCase();
    return Promise.resolve(all.filter((s) => s.label.toLowerCase().includes(typed)).map((s) => ({ ...s, start, end: offset })));
  }

  readonly rewinds = false;
  older() {}
  rewind() {}
  draftText() {}
  onDraft() {}
  customize() {}
  mcpServer() {}
  readonly settings: HostSetting[] = [];
  setSetting() {}

  /* The made-up host has no machine to open a shell on. */
  readonly terminals = false;
  terminalNew() {}
  terminalInput() {}
  terminalResize() {}
  terminalClose() {}
  onTerminal() {}

  /* The made-up host gathers no changes: the pane shows what the turns edited. */
  watchChanges() {}
  unwatchChanges() {}
  diff(): Promise<DiffLine[]> {
    return Promise.resolve([]);
  }
  changeOp() {}

  /** The made-up host's folders are the few it offers; there is nothing to look through. */
  folders(): Promise<FolderList | null> {
    return Promise.resolve(null);
  }

  /* The made-up sessions have one chat each. */
  readonly manyChats = false;
  chatNew() {}
  chatSelect() {}
  chatRemove() {}

  /** Yes or no to the tool call that is waiting. */
  confirm(id: string, yes: boolean) {
    this.#runs.get(id)?.answer?.(yes);
  }

  /** The made-up sessions ask nothing, but one that did is marked as answered. */
  answer(id: string, request: string, answers?: Record<string, Answer>) {
    const part = this.find(id)?.turns.at(-1)?.parts.find((p) => p.kind === "ask" && p.id === request);
    if (part?.kind !== "ask") return;
    part.state = answers ? "answered" : "skipped";
    for (const q of part.questions) {
      const said = answers?.[q.id];
      const label = (o: string) => q.options?.find((x) => x.id === o)?.label ?? o;
      if (said !== undefined) q.answer = Array.isArray(said) ? said.map(label).join(", ") : typeof said === "boolean" ? (said ? "Yes" : "No") : typeof said === "string" ? label(said) : String(said);
    }
    this.emit(id);
  }

  /* The made-up host has no automations: the app shows them only for a host that does. */
  readonly automations: Automations = { supported: false, on: false, items: [] };
  onAutomations() {}
  automationsOn() {}
  saveAutomation() {}
  enableAutomation() {}
  runAutomation() {}
  removeAutomation() {}

  rename(id: string, title: string) {
    const s = this.find(id);
    if (s) s.title = title;
    this.emit(id);
  }

  archive(id: string, on: boolean) {
    const s = this.find(id);
    if (s) s.archived = on;
    this.emit(id);
  }

  remove(id: string): { session: Session; at: number } | undefined {
    const at = this.view.sessions.findIndex((s) => s.id === id);
    if (at < 0) return;
    this.cancel(id);
    const [session] = this.view.sessions.splice(at, 1);
    this.emit(null);
    return { session: session!, at };
  }

  restore(session: Session, at: number) {
    this.view.sessions.splice(at, 0, session);
    this.emit(session.id);
  }

  read(id: string, on: boolean) {
    const s = this.find(id);
    if (!s || s.unread === !on) return;
    s.unread = !on;
    this.emit(id);
  }

  setModel(id: string, model: string) {
    const s = this.find(id);
    if (s) s.model = model;
    this.emit(id);
  }

  setAgent(id: string, agent: string) {
    const s = this.find(id);
    if (!s) return;
    s.agent = agent;
    const models = this.view.agents.find((a) => a.id === agent)?.models ?? [];
    if (!models.some((m) => m.id === s.model)) s.model = models[0]?.id ?? "Auto";
    this.emit(id);
  }

  setFolder(id: string, cwd: string) {
    const s = this.find(id);
    if (s) s.cwd = cwd;
    this.emit(id);
  }

  connect(on: boolean) {
    this.view.host.connected = on;
    this.emit(null);
  }

  alert(session: Session, why: Alert["why"]) {
    if (this.open === session.id) return;
    session.unread = true;
    for (const fn of this.#alerts) fn({ session, why });
  }

  #play(s: Session, turn: Turn, script: (p: Player) => Promise<void>) {
    const run: Run = { stop: false };
    this.#runs.set(s.id, run);
    turn.state = "running";
    turn.started ??= Date.now();
    // A session that opens already waiting keeps saying so.
    if (!turn.parts.some((p) => p.kind === "tool" && p.state === "waiting")) s.status = "running";
    this.emit(s.id);
    const end = (state: Turn["state"]) => {
      this.#runs.delete(s.id);
      for (const part of turn.parts) {
        if (part.kind === "tool" && (part.state === "waiting" || part.state === "running" || part.state === "preparing")) part.state = "denied";
      }
      turn.state = state;
      turn.seconds = (Date.now() - (turn.started ?? Date.now())) / 1000;
      turn.started = undefined;
      s.status = state === "error" ? "error" : "idle";
      s.updated = Date.now();
      if (state !== "cancelled") this.alert(s, state === "error" ? "error" : "done");
      this.emit(s.id);
    };
    script(new Player(this, s, turn, run)).then(
      () => end("complete"),
      (error: unknown) => {
        if (error instanceof Stopped) end("cancelled");
        else if (error instanceof Failed) end("error");
        else throw error;
      },
    );
  }
}

/** What a script uses to play a turn: say words, think, use a tool, wait for a yes. */
class Player {
  constructor(
    readonly host: MockHost,
    readonly session: Session,
    readonly turn: Turn,
    readonly run: Run,
  ) {}

  async wait(ms: number) {
    let left = ms * this.host.pace;
    while (left > 0) {
      if (this.run.stop) throw new Stopped();
      const step = Math.min(left, 80);
      await new Promise((done) => setTimeout(done, step));
      left -= step;
    }
    if (this.run.stop) throw new Stopped();
  }

  add<P extends Part>(part: P): P {
    this.turn.parts.push(part);
    this.host.emit(this.session.id, false);
    return part;
  }

  /** Words arriving a few at a time. `ms` is how long a piece waits; larger is slower. */
  async say(text: string, ms = 34) {
    const part = this.add<Extract<Part, { kind: "markdown" }>>({ kind: "markdown", text: "" });
    for (const piece of text.match(/\s*\S+/g) ?? []) {
      await this.wait(ms + Math.random() * ms);
      part.text += piece;
      this.host.emit(this.session.id, false);
    }
  }

  async think(text: string, seconds: number) {
    const part = this.add<Extract<Part, { kind: "thinking" }>>({ kind: "thinking", text: "" });
    const began = Date.now();
    for (const piece of text.match(/\s*\S+/g) ?? []) {
      await this.wait((seconds * 1000) / text.split(/\s+/).length);
      part.text += piece;
      this.host.emit(this.session.id, false);
    }
    part.seconds = Math.max(1, Math.round((Date.now() - began) / 1000));
    this.host.emit(this.session.id, false);
  }

  /** Waits for the person's yes or no. */
  async ask(part: ToolPart, question: string, already = false): Promise<boolean> {
    part.state = "waiting";
    part.question = question;
    this.session.status = "needs-you";
    // Something that was waiting when the mock opened is not news.
    if (!already) {
      this.session.updated = Date.now();
      this.host.alert(this.session, "needs-you");
      this.host.emit(this.session.id);
    }
    const yes = await new Promise<boolean>((answer) => (this.run.answer = answer));
    this.run.answer = undefined;
    if (this.run.stop) throw new Stopped();
    this.session.status = "running";
    part.question = undefined;
    if (!yes) part.state = "denied";
    this.host.emit(this.session.id);
    return yes;
  }

  /** The tool does its work: what it prints arrives a line at a time. */
  async work(part: ToolPart, ms: number, output?: string) {
    const began = Date.now();
    part.state = "running";
    part.output = output === undefined ? part.output : "";
    this.host.emit(this.session.id, false);
    const lines = output?.split("\n") ?? [];
    await this.wait(ms / 2);
    for (const line of lines) {
      await this.wait(ms / 2 / Math.max(1, lines.length));
      part.output += (part.output ? "\n" : "") + line;
      this.host.emit(this.session.id, false);
    }
    if (!lines.length) await this.wait(ms / 2);
    part.state = "done";
    part.seconds = Math.max(1, Math.round((Date.now() - began) / 1000 / Math.max(this.host.pace, 0.01)));
    this.host.emit(this.session.id, false);
  }

  async tool(spec: Omit<ToolPart, "kind" | "id" | "state">, o: { ask?: string; ms?: number } = {}): Promise<boolean> {
    const { output, ...rest } = spec;
    const part = this.add<ToolPart>({ kind: "tool", id: newId("tool"), state: "preparing", ...rest });
    await this.wait(450);
    if (o.ask && !(await this.ask(part, o.ask))) return false;
    await this.work(part, o.ms ?? 800, output);
    return true;
  }

  fail(text: string): never {
    this.add({ kind: "error", text });
    throw new Failed();
  }
}

// ---------- What the mock answers ----------

/** Asked for a change: look, edit (asking first), run the tests (asking first), say what was done. */
async function change(p: Player) {
  await p.think("The person wants a change made in this folder. I should see how it is laid out before touching anything, then make the smallest edit that does it, and run the tests.", 2.5);
  await p.say("I'll look at how this is put together, make the change, and run the tests.");
  await p.tool({ tool: "search", title: "Searched the source for where this is handled", input: 'rg -n "greet" src', output: "src/greet.ts:3:export function greet(name: string) {\nsrc/app.ts:14:  console.log(greet(user.name));" }, { ms: 900 });
  await p.tool({ tool: "read", title: "Read src/greet.ts" }, { ms: 600 });
  await p.say("The change belongs in `src/greet.ts`. This is the edit:");
  const edited = await p.tool(
    {
      tool: "edit",
      title: "Edit src/greet.ts",
      diffs: [
        diff(
        "src/greet.ts",
        `@@ -1,5 +1,8 @@
 /** The words a person is met with. */
 export function greet(name: string) {
-  return "Hello, " + name;
+  // Someone with no name yet is still met kindly.
+  const who = name.trim() || "there";
+  return \`Hello, \${who}!\`;
 }`,
        ),
      ],
    },
    { ask: "Apply this edit?", ms: 500 },
  );
  if (!edited) {
    await p.say("I left the file as it was. Tell me what you'd like instead.");
    return;
  }
  const ran = await p.tool({ tool: "shell", title: "Run the tests", input: "bun test", output: "bun test v1.4.5\n\n ✓ greet > meets a person by name [0.4ms]\n ✓ greet > meets someone with no name [0.1ms]\n\n 2 pass\n 0 fail\n Ran 2 tests across 1 file. [21ms]" }, { ask: "Run this command?", ms: 1700 });
  if (!ran) {
    await p.say("The edit is made, but I did not run the tests. Run `bun test` to check it.");
    return;
  }
  await p.say("Done. Here is what changed:\n\n- `greet()` now ends with an exclamation mark.\n- Someone with no name is met with **Hello, there!** instead of a dangling comma.\n\nBoth tests pass. Nothing is committed yet.");
}

/** Asked a question: an answer in words, with every kind of block. */
async function explain(p: Player) {
  await p.think("This is a question, not a request for a change, so I should read and answer without editing anything.", 2);
  await p.tool({ tool: "read", title: "Read README.md" }, { ms: 500 });
  await p.tool({ tool: "search", title: "Listed the source folders", input: "ls src", output: "app.ts\nauth/\ncache/\nconfig/\nnet/" }, { ms: 500 });
  await p.say("## The short answer\n\nIt is a small web app in three layers, and each one only talks to the one under it.\n\n| Folder | What it does |\n|---|---|\n| `src/app.ts` | Starts everything and holds the routes |\n| `src/auth/` | Signing in, and where to go afterwards |\n| `src/net/` | Every request to another service |\n| `src/cache/` | What is remembered between requests |\n\n## How a request moves\n\n1. A route in `app.ts` takes it.\n2. `auth` checks who is asking.\n3. The route asks `net` for what it needs, through `cache`.\n\n```ts\nconst user = await auth.who(request);\nconst orders = await cache.get(`orders:${user.id}`, () => net.get(\"/orders\"));\n```\n\n> Nothing outside `src/net/` calls `fetch`. That is worth keeping true.\n\nAsk me about any one of these and I'll go deeper.");
}

/** Asked for something that goes wrong, to show what that looks like. */
async function fail(p: Player) {
  await p.say("I'll run it and see what happens.");
  await p.tool({ tool: "shell", title: "Run the build", input: "bun run build", output: "$ bun scripts/build.ts\nerror: Could not resolve \"./routes\"\n    at src/app.ts:3:24" }, { ms: 900 });
  const last = p.turn.parts.at(-1);
  if (last?.kind === "tool") last.state = "failed";
  await p.say("The build fails because `src/app.ts` asks for `./routes`, which");
  p.fail("The connection to the model was lost before the answer was finished. Try again.");
}
