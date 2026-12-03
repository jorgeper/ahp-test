/* `bun run mock`: serves the mock on this machine and opens it in the browser. Bun builds the page's script
   and styles as they are asked for, and reloads the page when a file changes.
   PORT=4000 bun run mock picks the port; --no-open leaves the browser alone. */

import page from "../index.html";

function serve(port: number) {
  return Bun.serve({ port, hostname: "localhost", development: { hmr: true, console: true }, routes: { "/": page } });
}

let server;
try {
  server = serve(Number(process.env.PORT ?? 3100));
} catch {
  server = serve(0);
}

console.log(`\n  The mock is at ${server.url}\n`);

if (!process.argv.includes("--no-open")) {
  const opener = process.platform === "darwin" ? ["open"] : process.platform === "win32" ? ["cmd", "/c", "start", ""] : ["xdg-open"];
  try {
    Bun.spawn([...opener, server.url.href], { stdout: "ignore", stderr: "ignore" });
  } catch {
    // No browser to open here: the address above is enough.
  }
}
