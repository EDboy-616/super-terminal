import { parseArgs } from "./lib/release.mjs";
import { validateBuild } from "./lib/validation.mjs";

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.tag) {
    throw new Error("Usage: node scripts/release/verify-build.mjs --tag vX.Y.Z [--allow-untagged] [--expected-platform windows|macos|linux] [--expected-arch x64|arm64]");
  }
  const result = await validateBuild(args.tag, {
    requireTag: !args["allow-untagged"],
    expectedPlatform: args["expected-platform"],
    expectedArch: args["expected-arch"],
  });
  console.log(`Build validation passed: ${result.source.tag} on ${result.expected.platformId}/${result.expected.arch}`);
  console.log(`Backend: ${result.expected.terminalBackend}; Node: ${result.expected.node}; files: ${Object.keys(result.build.files).length}`);
}

await main();
