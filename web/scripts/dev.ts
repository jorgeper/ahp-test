/* `bun run dev`: the real interface in a browser, talking to the core. This server does what the Mac app
   does around the page: it starts the core, passes its lines to the page over a WebSocket, and passes the
   page's back. It listens on this machine only, and what it is told of a host it keeps only in memory.

   bun run dev                         asks in the page which host to use
   bun run dev --fake                  starts the stand-in host (scripts/fakehost.ts) and uses that
   AHP_ADDRESS='ws://127.0.0.1:31546/?tkn=…' bun run dev
   AHP_ADDRESS='wss://…devtunnels.ms/?tkn=…' AHP_TUNNEL_TOKEN=… bun run dev

   The core is ../target/release/ahp-core or ../target/debug/ahp-core (`cargo build`), or AHP_CORE. */

import type { ServerWebSocket, Subprocess } from "bun";
import { existsSync } from "node:fs";
import page from "../index.html";

const root = new URL("../../", import.meta.url).pathname;
const core = process.env.AHP_CORE ?? [`${root}target/release/ahp-core`, `${root}target/debug/ahp-core`].find((p) => existsSync(p));
if (!core) {
  console.error("The core is not built. Run `cargo build` in the folder above, or set AHP_CORE to its path.");
  process.exit(1);
}

type Where = { address?: string; tunnelToken?: string };
let where: Where | null = process.env.AHP_ADDRESS ? { address: process.env.AHP_ADDRESS, tunnelToken: process.env.AHP_TUNNEL_TOKEN } : null;
if (process.argv.includes("--fake")) {
  const port = 31999;
  Bun.spawn(["bun", `${import.meta.dir}/fakehost.ts`, String(port)], { stdout: "inherit", stderr: "inherit" });
  await Bun.sleep(400);
  where = { address: `ws://127.0.0.1:${port}/?tkn=fake` };
}

const pages = new Set<ServerWebSocket<unknown>>();
let child: Subprocess<"pipe", "pipe", "inherit"> | null = null;
const toPages = (line: string) => {
  for (const ws of pages) ws.send(line);
};

function stop() {
  child?.kill();
  child = null;
}

/** Starts the core for the host in `where`, or for one found on this machine when no address is known. */
function start() {
  stop();
  const env: Record<string, string | undefined> = { ...process.env, AHP_ADDRESS: where?.address, AHP_TUNNEL_TOKEN: where?.tunnelToken };
  const mine = (child = Bun.spawn([core!, "--serve"], { stdin: "pipe", stdout: "pipe", stderr: "inherit", env }));
  void (async () => {
    let rest = "";
    const decoder = new TextDecoder();
    for await (const chunk of mine.stdout) {
      rest += decoder.decode(chunk, { stream: true });
      const lines = rest.split("\n");
      rest = lines.pop()!;
      for (const line of lines) if (line.trim() && child === mine) toPages(line);
    }
    // A core that ended without saying why is still news.
    if (child === mine) {
      child = null;
      if ((await mine.exited) !== 1) toPages(JSON.stringify({ type: "down", text: "The core stopped." }));
    }
  })();
}

function fromPage(raw: string) {
  const message = JSON.parse(raw) as { type: string; local?: boolean } & Where;
  switch (message.type) {
    case "ready":
      toPages(JSON.stringify({ type: "setup", saved: Boolean(where) }));
      // A page that came back finds the core as it was, and is told everything again.
      if (where) start();
      return;
    case "connect":
      if (message.address) where = { address: message.address, tunnelToken: message.tunnelToken };
      // A host on this machine is found by the core itself.
      else if (message.local) where = {};
      toPages(JSON.stringify({ type: "setup", saved: true }));
      return start();
    case "forget":
      where = null;
      return stop();
    case "notify":
    case "badge":
      // The Mac app shows these; a browser tab has its title.
      return;
    default:
      child?.stdin.write(`${raw}\n`);
      child?.stdin.flush();
  }
}

function serve(port: number) {
  return Bun.serve({
    port,
    hostname: "127.0.0.1",
    development: { hmr: true, console: true },
    routes: { "/": page },
    fetch(req, server) {
      const url = new URL(req.url);
      // Only a page from this server may drive the core: another site open in the browser may not.
      const from = req.headers.get("origin");
      if (url.pathname === "/core" && from && new URL(from).host === url.host && server.upgrade(req)) return;
      return new Response("Not found", { status: 404 });
    },
    websocket: {
      open: (ws) => void pages.add(ws),
      close: (ws) => void pages.delete(ws),
      message: (_ws, raw) => fromPage(String(raw)),
    },
  });
}

let server;
try {
  server = serve(Number(process.env.PORT ?? 3200));
} catch {
  server = serve(0);
}
process.on("exit", stop);
process.on("SIGINT", () => process.exit(0));
console.log(`\n  The app is at ${server.url}?core\n`);
