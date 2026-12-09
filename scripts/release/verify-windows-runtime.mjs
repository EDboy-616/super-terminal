import { join } from "node:path";
import { parseArgs, repoRoot } from "./lib/release.mjs";
import {
  validateCorePluginParity,
  validateWindowsRuntimeArtifacts,
} from "./lib/windows-runtime.mjs";

function usage() {
  return [
    "Usage: node scripts/release/verify-windows-runtime.mjs (--package terminal-core|zcode-persistent-terminal | --all) [--parity-only]",
    "",
    "Validates generated Windows ConPTY artifacts, staged node-pty contents, and non-Windows startup fail-fast behavior.",
  ].join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help === true || args.help === "true") {
    console.log(usage());
    return;
  }
  if (args["parity-only"] === true || args["parity-only"] === "true") {
    await validateCorePluginParity(repoRoot);
    console.log("Core/plugin Windows terminal source and test parity verified.");
    return;
  }

  const all = args.all === true || args.all === "true";
  const packageName = args.package;
  if (!all && packageName !== "terminal-core" && packageName !== "zcode-persistent-terminal") {
    throw new Error(usage());
  }

  const targets = all
    ? ["terminal-core", "zcode-persistent-terminal"]
    : [packageName];
  for (const target of targets) {
    const checked = await validateWindowsRuntimeArtifacts({
      arch: process.arch,
      core: target === "terminal-core" ? join(repoRoot, "packages/terminal-core/dist/server.mjs") : undefined,
      plugin: target === "zcode-persistent-terminal" ? join(repoRoot, "plugins/zcode-persistent-terminal/runtime/server.mjs") : undefined,
      pluginRoot: target === "zcode-persistent-terminal" ? join(repoRoot, "plugins/zcode-persistent-terminal") : undefined,
    });
    console.log(`Windows runtime validation passed: ${target} (${checked.join(", ")})`);
  }
}

await main();
