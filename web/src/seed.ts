/* The made-up sessions the mock starts with: one of each state a session can be in, and answers with every
   kind of part, so every piece of the interface has something to show. The people, folders and projects are
   invented. */

import type { Diff, DiffLine, Part, Session, Turn, View } from "./types.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** A diff written as text: each line starts with +, -, a space, or @ for where it is in the file. */
export function diff(file: string, text: string): Diff {
  const lines: DiffLine[] = text.split("\n").map((l) => ({ t: (l[0] === "+" || l[0] === "-" || l[0] === "@" ? l[0] : " ") as DiffLine["t"], text: l[0] === "@" ? l : l.slice(1) }));
  return { file, added: lines.filter((l) => l.t === "+").length, removed: lines.filter((l) => l.t === "-").length, lines };
}

/** In the mock a model's name is also what the host calls it. */
const models = (...names: string[]) => names.map((name) => ({ id: name, name }));

let made = 0;
const id = (kind: string) => `${kind}-${++made}`;

function turn(prompt: string, parts: Part[], o: Partial<Turn> = {}): Turn {
  return { id: id("turn"), prompt, parts, state: "complete", seconds: 31, model: "Claude Sonnet 5.5", ...o };
}

function tool(t: Omit<Extract<Part, { kind: "tool" }>, "kind" | "id" | "state"> & { state?: Extract<Part, { kind: "tool" }>["state"] }): Part {
  return { kind: "tool", id: id("tool"), state: "done", ...t };
}

const redirectFix = diff(
  "src/auth/redirect.ts",
  `@@ -12,9 +12,11 @@ export function safeRedirect(next: string | null, origin: string) {
   if (!next) return "/";
   const url = new URL(next, origin);
   // Never leave this site, whatever the address asks for.
   if (url.origin !== origin) return "/";
-  return url.pathname;
+  // Keep what the person asked for whole: the page, what they searched for,
+  // and the place on the page.
+  return url.pathname + url.search + url.hash;
 }`,
);

const redirectTest = diff(
  "tests/redirect.test.ts",
  `@@ -18,3 +18,15 @@ test("another site is refused", () => {
   expect(safeRedirect("https://elsewhere.example.net/", origin)).toBe("/");
 });
+
+test("the query string is kept", () => {
+  expect(safeRedirect("/orders?status=open&page=2", origin)).toBe("/orders?status=open&page=2");
+});
+
+test("the place on the page is kept", () => {
+  expect(safeRedirect("/help#returns", origin)).toBe("/help#returns");
+});
+
+test("a query string cannot smuggle in another site", () => {
+  expect(safeRedirect("//elsewhere.example.net/?next=/orders", origin)).toBe("/");
+});`,
);

const configA = diff(
  "src/config/load.ts",
  `@@ -4,10 +4,10 @@ export type Config = {
-  api_url: string;
-  retry_count: number;
-  cache_ttl_seconds: number;
+  apiUrl: string;
+  retryCount: number;
+  cacheTtlSeconds: number;
 };
 
 export function load(env: Record<string, string | undefined>): Config {
   return {
-    api_url: env.API_URL ?? "http://localhost:8080",
-    retry_count: Number(env.RETRY_COUNT ?? 3),
-    cache_ttl_seconds: Number(env.CACHE_TTL ?? 300),
+    apiUrl: env.API_URL ?? "http://localhost:8080",
+    retryCount: Number(env.RETRY_COUNT ?? 3),
+    cacheTtlSeconds: Number(env.CACHE_TTL ?? 300),
   };
 }`,
);

const configB = diff(
  "src/net/client.ts",
  `@@ -9,5 +9,5 @@ export function client(config: Config) {
-  const base = config.api_url;
-  const tries = config.retry_count;
+  const base = config.apiUrl;
+  const tries = config.retryCount;
   return { get: (path: string) => get(base + path, tries) };
 }`,
);

const configC = diff(
  "src/cache/store.ts",
  `@@ -21,3 +21,3 @@ export class Store {
   fresh(entry: Entry, now = Date.now()) {
-    return now - entry.at < this.config.cache_ttl_seconds * 1000;
+    return now - entry.at < this.config.cacheTtlSeconds * 1000;
   }`,
);

export function seed(now = Date.now()): View {
  const sessions: Session[] = [
    {
      id: "s-redirect",
      title: "Fix the login redirect",
      agent: "copilot",
      model: "Claude Sonnet 5.5",
      cwd: "/Users/ada/src/shop",
      branch: "fix/login-redirect",
      status: "needs-you",
      unread: true,
      archived: false,
      updated: now - 1 * MIN,
      turns: [
        turn(
          "After signing in, people land on the home page instead of the page they asked for. I think the redirect loses the query string. Can you find out why?",
          [
            { kind: "thinking", seconds: 4, text: "The sign-in page is given the address to go back to, most likely as a `next` parameter. I should find where that is read and what is done to it before the redirect. The bug is probably in how the address is checked for safety." },
            { kind: "markdown", text: "I'll trace where the address to go back to is kept during sign-in." },
            tool({ tool: "search", title: "Searched for `next` in src/auth", input: 'rg -n "next" src/auth', output: "src/auth/signin.ts:31:  const next = form.get(\"next\");\nsrc/auth/signin.ts:48:  return redirect(safeRedirect(next, origin));\nsrc/auth/redirect.ts:10:export function safeRedirect(next: string | null, origin: string) {", seconds: 1 }),
            tool({ tool: "read", title: "Read src/auth/redirect.ts", seconds: 1 }),
            tool({ tool: "read", title: "Read tests/redirect.test.ts", seconds: 1 }),
            {
              kind: "markdown",
              text: "Found it. `safeRedirect()` checks that the address stays on this site, which is right, but then it hands back only the path:\n\n```ts\nif (url.origin !== origin) return \"/\";\nreturn url.pathname;\n```\n\nSo `/orders?status=open&page=2` becomes `/orders`. Two things are lost:\n\n- **The query string**, which is what you saw.\n- **The fragment**, so a link to `/help#returns` opens at the top of the page.\n\nThe safety check itself is sound, and the tests only cover addresses with no query string, which is why nothing caught this. Shall I fix it and add tests for both?",
            },
          ],
          { seconds: 38 },
        ),
        turn(
          "Yes, fix it, and add a test.",
          [
            { kind: "markdown", text: "I'll keep the query string and the fragment, then cover both with tests." },
            tool({ tool: "edit", title: "Edited src/auth/redirect.ts", diffs: [redirectFix], seconds: 2 }),
            tool({ tool: "edit", title: "Edited tests/redirect.test.ts", diffs: [redirectTest], seconds: 3 }),
            tool({ tool: "shell", title: "Run the redirect tests", input: "bun test tests/redirect.test.ts", state: "waiting", question: "Run this command?" }),
          ],
          { state: "running", started: now - 74_000, seconds: undefined },
        ),
      ],
    },
    {
      id: "s-retry",
      title: "Add retry to fetch",
      agent: "copilot",
      model: "GPT-5",
      cwd: "/Users/ada/src/atlas",
      branch: "main",
      status: "running",
      unread: false,
      archived: false,
      updated: now - 2 * MIN,
      turns: [
        turn(
          "Wrap the fetch calls in src/net with a retry: three tries, backing off, and only for network errors and 503s.",
          [
            { kind: "thinking", seconds: 6, text: "There may already be a helper for this. I should read the network code before adding one, and check how errors are told apart: a 404 must not be tried again, and neither must a request that is not safe to repeat." },
            { kind: "markdown", text: "I'll read the network code first, to see whether there is one place every request goes through." },
            tool({ tool: "read", title: "Read src/net/client.ts", seconds: 1 }),
          ],
          { state: "running", started: now - 42_000, seconds: undefined, model: "GPT-5" },
        ),
      ],
    },
    {
      id: "s-config",
      title: "Rename config keys to camelCase",
      agent: "copilot",
      model: "Claude Sonnet 5.5",
      cwd: "/Users/ada/src/atlas",
      branch: "tidy/config-keys",
      status: "idle",
      unread: true,
      archived: false,
      updated: now - 26 * MIN,
      turns: [
        turn(
          "The config keys are snake_case and everything else is camelCase. Rename them everywhere, and keep reading the same environment variables.",
          [
            { kind: "markdown", text: "I'll find every key and every place one is read, then rename them together so nothing is left half done." },
            tool({ tool: "search", title: "Searched for the config keys", input: 'rg -n "api_url|retry_count|cache_ttl_seconds"', output: "src/config/load.ts:5:  api_url: string;\nsrc/config/load.ts:6:  retry_count: number;\nsrc/config/load.ts:7:  cache_ttl_seconds: number;\nsrc/config/load.ts:12:    api_url: env.API_URL ?? \"http://localhost:8080\",\nsrc/config/load.ts:13:    retry_count: Number(env.RETRY_COUNT ?? 3),\nsrc/config/load.ts:14:    cache_ttl_seconds: Number(env.CACHE_TTL ?? 300),\nsrc/net/client.ts:10:  const base = config.api_url;\nsrc/net/client.ts:11:  const tries = config.retry_count;\nsrc/cache/store.ts:22:    return now - entry.at < this.config.cache_ttl_seconds * 1000;", seconds: 1 }),
            tool({ tool: "edit", title: "Edited src/config/load.ts", diffs: [configA], seconds: 3 }),
            tool({ tool: "edit", title: "Edited src/net/client.ts", diffs: [configB], seconds: 2 }),
            tool({ tool: "edit", title: "Edited src/cache/store.ts", diffs: [configC], seconds: 2 }),
            tool({ tool: "shell", title: "Ran the type check", input: "bun run typecheck", output: "$ tsc --noEmit\n", seconds: 6 }),
            tool({ tool: "shell", title: "Ran the tests", input: "bun test", output: "bun test v1.4.5\n\n ✓ config > reads the environment [1.2ms]\n ✓ config > falls back to defaults [0.3ms]\n ✓ client > retries a 503 [14.0ms]\n ✓ store > an old entry is not fresh [0.4ms]\n\n 41 pass\n 0 fail\n Ran 41 tests across 9 files. [312ms]", seconds: 2 }),
            {
              kind: "markdown",
              text: "All three keys are renamed, in the type and in every place they are read:\n\n| Was | Now | Read from |\n|---|---|---|\n| `api_url` | `apiUrl` | `API_URL` |\n| `retry_count` | `retryCount` | `RETRY_COUNT` |\n| `cache_ttl_seconds` | `cacheTtlSeconds` | `CACHE_TTL` |\n\nThe environment variables are the same as before, so nothing that is deployed needs to change. The type check and all 41 tests pass.",
            },
          ],
          { seconds: 52 },
        ),
      ],
    },
    {
      id: "s-build",
      title: "Why is the build slow?",
      agent: "copilot",
      model: "Claude Opus 5.5",
      cwd: "/Users/ada/src/shop",
      branch: "main",
      status: "idle",
      unread: false,
      archived: false,
      updated: now - 3 * HOUR,
      turns: [
        turn(
          "The build went from about 20 seconds to over a minute this month. What happened?",
          [
            { kind: "thinking", seconds: 9, text: "I can time each step of the build and compare with what the history says changed this month. The likely causes are a new step, a cache that stopped working, or a dependency that got much bigger." },
            tool({ tool: "shell", title: "Timed each step of the build", input: "bun run build --timings", output: "clean        0.4s\ntypecheck   38.9s\nbundle       9.1s\nimages      14.6s\ncompress     2.2s\n────────────────\ntotal       65.2s", seconds: 66 }),
            tool({ tool: "shell", title: "Looked at what changed in the build this month", input: "git log --since='1 month ago' --oneline -- tsconfig.json scripts/build.ts", output: "a41c9e2 Check the tests' types in the build too\n7be03d1 Make product pictures in three sizes", seconds: 1 }),
            tool({ tool: "read", title: "Read tsconfig.json", seconds: 1 }),
            {
              kind: "markdown",
              text: "## Where the time goes\n\nTwo changes this month account for nearly all of it:\n\n| Step | Before | Now | Why |\n|---|---|---|---|\n| Type check | 9s | 39s | It now checks `tests/` too, with no saved state between runs |\n| Images | 3s | 15s | Every picture is made again in three sizes on every build |\n| Everything else | 11s | 11s | Unchanged |\n\n## What I'd do\n\n1. **Let the type check remember.** Turn on incremental checking so only what changed is checked again:\n\n```json\n{\n  \"compilerOptions\": {\n    \"incremental\": true,\n    \"tsBuildInfoFile\": \".cache/tsbuildinfo\"\n  }\n}\n```\n\n2. **Skip pictures that have not changed.** Name each output after a hash of its source, and make only the ones that are missing.\n\n> The first build after either change is as slow as today. Every one after it should be back near 20 seconds.\n\nWant me to make both changes on a branch?",
            },
          ],
          { seconds: 94, model: "Claude Opus 5.5" },
        ),
      ],
    },
    {
      id: "s-lint",
      title: "Upgrade the linter",
      agent: "copilot",
      model: "GPT-5",
      cwd: "/Users/ada/src/notes",
      branch: "main",
      status: "error",
      unread: false,
      archived: false,
      updated: now - 5 * HOUR,
      turns: [
        turn(
          "Upgrade the linter to the newest major version and fix whatever it complains about.",
          [
            { kind: "markdown", text: "I'll upgrade it, run it, and go through what it reports." },
            tool({ tool: "shell", title: "Upgraded the linter", input: "bun add -d eslint@latest", output: "bun add v1.4.5\n\ninstalled eslint@10.2.0\n\n1 package installed [2.31s]", seconds: 3 }),
            tool({ tool: "shell", title: "Ran the linter", input: "bun run lint", output: "Oops! Something went wrong! :(\n\nESLint: 10.2.0\n\nESLint couldn't find an eslint.config.js file.\nFrom ESLint v9, the default configuration file is eslint.config.js.", state: "failed", seconds: 1 }),
            { kind: "markdown", text: "The new version no longer reads `.eslintrc.json`. I'll move the rules into an `eslint.config.js`" },
            { kind: "error", text: "The answer stopped early: the model's rate limit was reached. Try again in a minute." },
          ],
          { state: "error", seconds: 19, model: "GPT-5" },
        ),
      ],
    },
    short("s-notes", "Write release notes for 2.3", "/Users/ada/src/shop", now - 1 * DAY - 2 * HOUR, "Write release notes for 2.3 from the merged pull requests since the last tag.", "Here are the notes, grouped by what people will notice:\n\n- **Orders** can be filtered by status and by date.\n- **Sign-in** remembers the page you asked for.\n- **Fixed:** a refund could be shown twice in the history.\n\nI left out the nine changes that only touch tests or the build."),
    short("s-flaky", "Flaky test in checkout", "/Users/ada/src/shop", now - 2 * DAY, "tests/checkout.test.ts fails about one run in ten. Find out why.", "It depends on the clock. The test makes an order \"today\" and then asks for today's orders, and when the two land on either side of midnight UTC the order is not found. I froze the clock in that test and ran it 200 times: no failures."),
    short("s-import", "Sketch the import pipeline", "/Users/ada/src/atlas", now - 4 * DAY, "Sketch how a CSV import could work: where it is checked, where it is stored, how a bad row is reported.", "A sketch in three steps: **read** the file as a stream and check each row against the schema, **stage** the good rows in a table of their own, and **swap** them in at once when the whole file is good. A bad row is reported with its line number and the reason, and nothing is stored until none are left."),
    short("s-tunnel", "Document the tunnel setup", "/Users/ada/src/notes", now - 9 * DAY, "Write a short page on how to reach the desktop from the laptop through the tunnel.", "The page is in `docs/tunnel.md`: starting the host with a tunnel, signing in on the laptop, and what to check when the two cannot see each other."),
    { ...short("s-flags", "Clean up dead feature flags", "/Users/ada/src/shop", now - 12 * DAY, "List the feature flags that are on for everyone and no longer needed.", "Seven flags are on for everyone and have been for more than a month. I listed them with where each is read."), archived: true },
  ];

  return {
    host: { name: "studio", via: "Local", kind: "Standalone host", protocol: "1.0.0", connected: true },
    agents: [
      { id: "copilot", name: "Copilot", signedIn: true, models: models("Auto", "Claude Sonnet 5.5", "Claude Opus 5.5", "Claude Haiku 5.5", "GPT-5", "GPT-5 mini", "Gemini 2.5 Pro") },
      { id: "claude", name: "Claude", signedIn: false, models: models("Claude Sonnet 5.5", "Claude Opus 5.5") },
      { id: "codex", name: "Codex", signedIn: false, models: models("GPT-5") },
    ],
    sessions,
    folders: ["/Users/ada/src/shop", "/Users/ada/src/atlas", "/Users/ada/src/notes"],
  };
}

function short(sid: string, title: string, cwd: string, updated: number, prompt: string, answer: string): Session {
  return {
    id: sid,
    title,
    agent: "copilot",
    model: "Claude Sonnet 5.5",
    cwd,
    branch: "main",
    status: "idle",
    unread: false,
    archived: false,
    updated,
    turns: [turn(prompt, [{ kind: "markdown", text: answer }], { seconds: 12 + (title.length % 30) })],
  };
}
