import { mkdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { assertWindowsBuildHost } from "../../../scripts/release/lib/windows-runtime.mjs";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const distRoot = resolve(packageRoot, "dist");
assertWindowsBuildHost("terminal-core");
const { build } = await import("esbuild");

await rm(distRoot, { recursive: true, force: true });
await mkdir(distRoot, { recursive: true });

await build({
  entryPoints: [resolve(packageRoot, "src/server.ts")],
  outfile: resolve(distRoot, "server.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  external: ["node-pty"],
  banner: { js: "#!/usr/bin/env node" },
  minify: false,
  sourcemap: false,
  legalComments: "none",
  logLevel: "info",
});

console.log(`Built ${resolve(distRoot, "server.mjs")}`);
