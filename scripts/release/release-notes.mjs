import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { normalizeVersionInput, parseArgs, repoRoot } from "./lib/release.mjs";

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.tag || !args.output) {
    throw new Error("Usage: node scripts/release/release-notes.mjs --tag vX.Y.Z --output <file>");
  }
  const version = normalizeVersionInput(args.tag);
  const changelog = await readFile(resolve(repoRoot, "CHANGELOG.md"), "utf8");
  const heading = new RegExp(`^## \\[${escapeRegExp(version)}\\][^\\n]*$`, "m");
  const match = heading.exec(changelog);
  if (!match) throw new Error(`CHANGELOG.md has no section for ${version}`);
  const start = match.index + match[0].length;
  const rest = changelog.slice(start);
  const nextHeading = /^## /m.exec(rest);
  const section = (nextHeading ? rest.slice(0, nextHeading.index) : rest).trim();
  if (!section) throw new Error(`CHANGELOG.md section for ${version} is empty`);
  const notes = `# Super Terminal ${args.tag}\n\n${section}\n\n---\n\n许可证：[MIT](LICENSE)。第三方许可证见插件包内的 \`THIRD_PARTY_NOTICES.md\` 与 \`licenses/\`。\n`;
  const output = resolve(repoRoot, args.output);
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, notes, "utf8");
  console.log(`Release notes written to ${output}`);
}

await main();
