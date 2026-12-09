import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createTarGz, createZip } from "./lib/archive.mjs";
import {
  assertOk,
  formatJson,
  hashTree,
  listFiles,
  parseArgs,
  repoRoot,
  sha256,
} from "./lib/release.mjs";
import { validateBuild } from "./lib/validation.mjs";

function archiveMode(name) {
  return name.endsWith("/spawn-helper") || name.endsWith(".exe") ? 0o755 : 0o644;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.tag) throw new Error("Usage: node scripts/release/package.mjs --tag vX.Y.Z [--output release-assets] [--platform windows] [--arch x64] [--allow-untagged]");
  const output = resolve(repoRoot, args.output || "release-assets");
  assertOk(output !== repoRoot, "Output must not be the repository root");
  await mkdir(output, { recursive: true });

  const result = await validateBuild(args.tag, {
    requireTag: !args["allow-untagged"],
    expectedPlatform: args.platform,
    expectedArch: args.arch,
  });
  const { source, expected } = result;
  const pluginRoot = join(repoRoot, "plugins/zcode-persistent-terminal");
  const tempRoot = await mkdtemp(join(tmpdir(), "super-terminal-release-"));

  try {
    const coreStage = join(tempRoot, "terminal-core", "package");
    await mkdir(join(coreStage, "dist"), { recursive: true });
    await writeFile(join(coreStage, "package.json"), await readFile(join(repoRoot, "packages/terminal-core/package.json")));
    await writeFile(join(coreStage, "package-lock.json"), await readFile(join(repoRoot, "packages/terminal-core/package-lock.json")));
    await writeFile(join(coreStage, "README.md"), await readFile(join(repoRoot, "packages/terminal-core/README.md")));
    await writeFile(join(coreStage, "LICENSE"), await readFile(join(repoRoot, "LICENSE")));
    await writeFile(join(coreStage, "dist/server.mjs"), await readFile(join(repoRoot, "packages/terminal-core/dist/server.mjs")));

    const coreFiles = await hashTree(coreStage);
    const coreRelease = {
      schemaVersion: 1,
      project: "super-terminal",
      component: "terminal-core",
      tag: source.tag,
      version: source.version,
      prerelease: source.prerelease,
      gitCommit: source.gitCommit,
      packageVersion: source.coreVersion,
      license: source.license,
      build: {
        node: expected.node,
        platform: expected.platform,
        platformId: expected.platformId,
        arch: expected.arch,
        terminalBackend: expected.terminalBackend,
        sourceDateEpoch: source.sourceDateEpoch,
        builtAt: source.builtAt,
      },
      files: coreFiles,
    };
    await writeFile(join(coreStage, "RELEASE.json"), formatJson(coreRelease));

    const coreEntries = [];
    for (const name of await listFiles(coreStage)) {
      coreEntries.push({
        path: `package/${name}`,
        mode: name === "dist/server.mjs" ? 0o755 : 0o644,
        data: await readFile(join(coreStage, name)),
      });
    }
    const coreArchiveName = `terminal-core-${source.tag}-${expected.platformId}-${expected.arch}.tar.gz`;
    const coreArchive = createTarGz(coreEntries);
    await writeFile(join(output, coreArchiveName), coreArchive);

    const pluginEntries = [
      {
        path: "marketplace.json",
        mode: 0o644,
        data: await readFile(join(repoRoot, "plugins/marketplace.json")),
      },
    ];
    for (const name of await listFiles(pluginRoot)) {
      pluginEntries.push({
        path: `zcode-persistent-terminal/${name}`,
        mode: archiveMode(name),
        data: await readFile(join(pluginRoot, name)),
      });
    }
    const pluginArchiveName = `zcode-persistent-terminal-${source.tag}-${expected.platformId}-${expected.arch}.zip`;
    const pluginArchive = createZip(pluginEntries);
    await writeFile(join(output, pluginArchiveName), pluginArchive);

    const artifacts = [
      {
        name: coreArchiveName,
        kind: "terminal-core-tarball",
        sha256: sha256(coreArchive),
        size: coreArchive.length,
      },
      {
        name: pluginArchiveName,
        kind: "plugin-zip",
        sha256: sha256(pluginArchive),
        size: pluginArchive.length,
      },
    ].sort((left, right) => left.name.localeCompare(right.name, "en"));

    const metadata = {
      schemaVersion: 1,
      project: "super-terminal",
      tag: source.tag,
      version: source.version,
      prerelease: source.prerelease,
      gitCommit: source.gitCommit,
      sourceDateEpoch: source.sourceDateEpoch,
      coreVersion: source.coreVersion,
      license: source.license,
      platformId: expected.platformId,
      platform: expected.platform,
      arch: expected.arch,
      node: expected.node,
      terminalBackend: expected.terminalBackend,
      artifacts,
    };
    await writeFile(join(output, `${expected.platformId}-build.json`), formatJson(metadata), "utf8");
    console.log(`Packaged ${source.tag} for ${expected.platformId}/${expected.arch}:`);
    for (const artifact of artifacts) console.log(`- ${artifact.name} (${artifact.size} bytes)`);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

await main();
