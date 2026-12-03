/* `bun run build`: the mock as plain files in dist/, to open from any static host or straight from the folder.
   Its links are relative. */

import { cp, rm } from "node:fs/promises";

const root = new URL("../", import.meta.url).pathname;
const out = `${root}dist`;
await rm(out, { recursive: true, force: true });

// Fonts stay files beside the page rather than being written into the stylesheet.
const result = await Bun.build({ entrypoints: [`${root}index.html`], outdir: out, minify: true, external: ["*.woff2"] });
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
await cp(`${root}node_modules/tofu/src/fonts`, `${out}/fonts`, { recursive: true });

let bytes = 0;
for (const o of result.outputs) bytes += o.size;
console.log(`dist: ${result.outputs.length} files and the fonts, ${Math.round(bytes / 1024)} KB`);
