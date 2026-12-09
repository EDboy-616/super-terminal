import { appendFile } from "node:fs/promises";
import { parseArgs } from "./lib/release.mjs";
import { validateSource } from "./lib/validation.mjs";

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.tag) throw new Error("Usage: node scripts/release/verify-source.mjs --tag vX.Y.Z [--allow-untagged] [--github-output <path>]");
  const source = await validateSource(args.tag, { requireTag: !args["allow-untagged"] });
  console.log(`Source validation passed: ${source.tag} (plugin ${source.version}, terminal-core ${source.coreVersion}, ${source.license})`);
  console.log(`Commit: ${source.gitCommit}`);
  console.log(`SOURCE_DATE_EPOCH: ${source.sourceDateEpoch}`);

  if (args["github-output"]) {
    const lines = [
      `tag=${source.tag}`,
      `version=${source.version}`,
      `prerelease=${source.prerelease}`,
      `source_date_epoch=${source.sourceDateEpoch}`,
      `git_commit=${source.gitCommit}`,
      `core_version=${source.coreVersion}`,
      "license=MIT",
      "",
    ];
    await appendFile(args["github-output"], lines.join("\n"), "utf8");
  }
}

await main();
