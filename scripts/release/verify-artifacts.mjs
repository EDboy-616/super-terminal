import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  assertEqual,
  assertOk,
  assertSafeArchivePath,
  expectedBackend,
  formatJson,
  hashTree,
  isFullCommitSha,
  parseArgs,
  platformId,
  readJson,
  repoRoot,
  sha256,
} from "./lib/release.mjs";
import { validatePluginBuild, validateSource } from "./lib/validation.mjs";

const platformIds = ["windows", "macos", "linux"];

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    ...options,
  }).trim();
}

function archiveEntries(archivePath, kind) {
  const tarArgs = process.platform === "win32" ? ["--force-local", "-tzf", archivePath] : ["-tzf", archivePath];
  const output = kind === "terminal-core-tarball"
    ? run("tar", tarArgs)
    : run("unzip", ["-Z1", archivePath]);
  const entries = output.split(/\r?\n/).filter(Boolean);
  assertOk(entries.length > 0, `Archive is empty: ${archivePath}`);
  const names = entries.map((entry) => {
    assertOk(!entry.includes("\\"), `Archive paths must use forward slashes: ${entry}`);
    return assertSafeArchivePath(entry.replace(/\/$/, ""));
  });
  assertEqual(new Set(names).size, names.length, `Duplicate archive entries in ${archivePath}`);
  return names;
}

async function extractArchive(archivePath, destination, kind) {
  await mkdir(destination, { recursive: true });
  if (kind === "terminal-core-tarball") {
    const tarArgs = process.platform === "win32" ? ["--force-local", "-xzf", archivePath, "-C", destination] : ["-xzf", archivePath, "-C", destination];
    run("tar", tarArgs);
  } else {
    run("unzip", ["-q", archivePath, "-d", destination]);
  }
}

function validateMetadataShape(metadata, source, platform) {
  assertEqual(metadata.schemaVersion, 1, `${platform} metadata schemaVersion`);
  assertEqual(metadata.project, "super-terminal", `${platform} metadata project`);
  assertEqual(metadata.tag, source.tag, `${platform} metadata tag`);
  assertEqual(metadata.version, source.version, `${platform} metadata version`);
  assertEqual(metadata.prerelease, source.prerelease, `${platform} metadata prerelease`);
  assertEqual(metadata.gitCommit, source.gitCommit, `${platform} metadata gitCommit`);
  assertEqual(metadata.sourceDateEpoch, source.sourceDateEpoch, `${platform} metadata sourceDateEpoch`);
  assertEqual(metadata.coreVersion, source.coreVersion, `${platform} metadata coreVersion`);
  assertEqual(metadata.license, "MIT", `${platform} metadata license`);
  assertEqual(metadata.platformId, platform, `${platform} metadata platformId`);
  assertEqual(platformId(metadata.platform), platform, `${platform} metadata platform`);
  assertEqual(metadata.terminalBackend, expectedBackend(metadata.platform), `${platform} metadata terminalBackend`);
  assertOk(["x64", "arm64"].includes(metadata.arch), `${platform} metadata has unsupported arch: ${metadata.arch}`);
  assertOk(/^v\d+\.\d+\.\d+$/.test(metadata.node), `${platform} metadata has invalid Node version: ${metadata.node}`);
  assertOk(isFullCommitSha(metadata.gitCommit), `${platform} metadata gitCommit must be a full SHA`);
  assertOk(Array.isArray(metadata.artifacts) && metadata.artifacts.length === 2, `${platform} metadata must list two artifacts`);
}

async function validateCoreArchive(archivePath, artifact, metadata, source, tempRoot) {
  const entries = archiveEntries(archivePath, artifact.kind);
  assertOk(entries.includes("package/RELEASE.json"), `${artifact.name}: missing package/RELEASE.json`);
  const destination = join(tempRoot, `${metadata.platformId}-core`);
  await extractArchive(archivePath, destination, artifact.kind);
  const packageRoot = join(destination, "package");
  const release = await readJson(join(packageRoot, "RELEASE.json"));
  assertEqual(release.schemaVersion, 1, `${artifact.name}: RELEASE schemaVersion`);
  assertEqual(release.project, "super-terminal", `${artifact.name}: RELEASE project`);
  assertEqual(release.component, "terminal-core", `${artifact.name}: RELEASE component`);
  assertEqual(release.tag, source.tag, `${artifact.name}: RELEASE tag`);
  assertEqual(release.version, source.version, `${artifact.name}: RELEASE version`);
  assertEqual(release.prerelease, source.prerelease, `${artifact.name}: RELEASE prerelease`);
  assertEqual(release.gitCommit, source.gitCommit, `${artifact.name}: RELEASE gitCommit`);
  assertEqual(release.packageVersion, source.coreVersion, `${artifact.name}: RELEASE packageVersion`);
  assertEqual(release.license, "MIT", `${artifact.name}: RELEASE license`);
  assertEqual(release.build.node, metadata.node, `${artifact.name}: RELEASE node`);
  assertEqual(release.build.platform, metadata.platform, `${artifact.name}: RELEASE platform`);
  assertEqual(release.build.platformId, metadata.platformId, `${artifact.name}: RELEASE platformId`);
  assertEqual(release.build.arch, metadata.arch, `${artifact.name}: RELEASE arch`);
  assertEqual(release.build.terminalBackend, metadata.terminalBackend, `${artifact.name}: RELEASE backend`);
  assertEqual(release.build.sourceDateEpoch, source.sourceDateEpoch, `${artifact.name}: RELEASE sourceDateEpoch`);
  assertEqual(release.build.builtAt, source.builtAt, `${artifact.name}: RELEASE builtAt`);

  const actualFiles = await hashTree(packageRoot, new Set(["RELEASE.json"]));
  const expectedNames = Object.keys(release.files).sort();
  assertEqual(Object.keys(actualFiles).sort().join("\n"), expectedNames.join("\n"), `${artifact.name}: RELEASE file list`);
  for (const [name, hash] of Object.entries(release.files)) {
    assertEqual(actualFiles[name], hash, `${artifact.name}: RELEASE hash for ${name}`);
  }
  const packageJson = await readJson(join(packageRoot, "package.json"));
  const packageLock = await readJson(join(packageRoot, "package-lock.json"));
  assertEqual(packageJson.version, source.coreVersion, `${artifact.name}: package.json version`);
  assertEqual(packageLock.version, source.coreVersion, `${artifact.name}: package-lock.json version`);
  assertEqual(packageLock.packages?.[""]?.version, source.coreVersion, `${artifact.name}: package-lock root version`);
  const license = await readFile(join(packageRoot, "LICENSE"), "utf8");
  assertOk(license.includes("MIT License") && license.includes("Copyright (c) 2026 EDboy-616"), `${artifact.name}: invalid LICENSE`);
  const server = await readFile(join(packageRoot, "dist/server.mjs"), "utf8");
  assertOk(server.startsWith("#!/usr/bin/env node"), `${artifact.name}: missing CLI shebang`);
}

async function validatePluginArchive(archivePath, artifact, metadata, source, tempRoot) {
  const entries = archiveEntries(archivePath, artifact.kind);
  for (const required of ["marketplace.json", "zcode-persistent-terminal/BUILD.json", "zcode-persistent-terminal/LICENSE"]) {
    assertOk(entries.includes(required), `${artifact.name}: missing ${required}`);
  }
  const destination = join(tempRoot, `${metadata.platformId}-plugin`);
  await extractArchive(archivePath, destination, artifact.kind);
  const marketplace = await readJson(join(destination, "marketplace.json"));
  const marketplacePlugin = marketplace.plugins?.find((entry) => entry.name === "zcode-persistent-terminal");
  assertOk(marketplacePlugin, `${artifact.name}: marketplace plugin entry missing`);
  assertEqual(marketplacePlugin.version, source.version, `${artifact.name}: marketplace version`);

  const pluginRoot = join(destination, "zcode-persistent-terminal");
  await validatePluginBuild(pluginRoot, {
    version: source.version,
    gitCommit: source.gitCommit,
    node: metadata.node,
    platform: metadata.platform,
    platformId: metadata.platformId,
    arch: metadata.arch,
    terminalBackend: metadata.terminalBackend,
    sourceDateEpoch: source.sourceDateEpoch,
  });
  if (process.platform !== "win32") {
    for (const helper of [
      "runtime/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper",
      "runtime/node_modules/node-pty/prebuilds/darwin-x64/spawn-helper",
    ]) {
      const mode = (await stat(join(pluginRoot, helper))).mode;
      assertOk((mode & 0o111) !== 0, `${artifact.name}: ${helper} is not executable`);
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.tag || !args.assets) {
    throw new Error("Usage: node scripts/release/verify-artifacts.mjs --tag vX.Y.Z --assets <dir> [--allow-untagged] [--allow-partial]");
  }
  const assets = resolve(repoRoot, args.assets);
  const source = await validateSource(args.tag, { requireTag: !args["allow-untagged"] });
  const directoryEntries = await readdir(assets, { withFileTypes: true });
  const buildFiles = directoryEntries
    .filter((entry) => entry.isFile() && /^(windows|macos|linux)-build\.json$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  const foundPlatforms = buildFiles.map((name) => name.slice(0, -"-build.json".length));
  assertEqual(new Set(foundPlatforms).size, foundPlatforms.length, "Duplicate platform build metadata");
  if (args["allow-partial"]) {
    assertOk(foundPlatforms.length > 0, "No platform build metadata found");
  } else {
    assertEqual([...foundPlatforms].sort().join(","), [...platformIds].sort().join(","), "Release platform matrix");
  }

  const allowedFiles = new Set(buildFiles);
  const aggregatedArtifacts = [];
  const tempRoot = await mkdtemp(join(tmpdir(), "super-terminal-verify-"));
  try {
    for (const platform of foundPlatforms) {
      const metadataPath = join(assets, `${platform}-build.json`);
      const metadata = await readJson(metadataPath);
      validateMetadataShape(metadata, source, platform);
      const expectedNames = [
        `terminal-core-${source.tag}-${platform}-${metadata.arch}.tar.gz`,
        `zcode-persistent-terminal-${source.tag}-${platform}-${metadata.arch}.zip`,
      ].sort();
      const actualNames = metadata.artifacts.map((artifact) => artifact.name).sort();
      assertEqual(actualNames.join(","), expectedNames.join(","), `${platform} artifact names`);
      for (const artifact of metadata.artifacts) {
        assertOk(!artifact.name.includes("/") && !artifact.name.includes("\\") && artifact.name !== "." && artifact.name !== "..", `Unsafe artifact name: ${artifact.name}`);
        allowedFiles.add(artifact.name);
        const archivePath = join(assets, artifact.name);
        const data = await readFile(archivePath);
        assertEqual(data.length, artifact.size, `${artifact.name} size`);
        assertEqual(sha256(data), artifact.sha256, `${artifact.name} sha256`);
        if (artifact.kind === "terminal-core-tarball") {
          await validateCoreArchive(archivePath, artifact, metadata, source, tempRoot);
        } else {
          assertEqual(artifact.kind, "plugin-zip", `${artifact.name} kind`);
          await validatePluginArchive(archivePath, artifact, metadata, source, tempRoot);
        }
        aggregatedArtifacts.push({
          name: artifact.name,
          kind: artifact.kind,
          platformId: metadata.platformId,
          platform: metadata.platform,
          arch: metadata.arch,
          node: metadata.node,
          terminalBackend: metadata.terminalBackend,
          sha256: artifact.sha256,
          size: artifact.size,
        });
      }
    }

    for (const entry of directoryEntries) {
      if (entry.isFile()) {
        assertOk(allowedFiles.has(entry.name) || entry.name === "release-manifest.json" || entry.name === "SHA256SUMS", `Unexpected file in assets: ${entry.name}`);
      } else {
        throw new Error(`Unexpected directory in assets: ${entry.name}`);
      }
    }

    aggregatedArtifacts.sort((left, right) => left.name.localeCompare(right.name, "en"));
    const manifest = {
      schemaVersion: 1,
      project: "super-terminal",
      tag: source.tag,
      version: source.version,
      prerelease: source.prerelease,
      gitCommit: source.gitCommit,
      generatedAt: source.builtAt,
      sourceDateEpoch: source.sourceDateEpoch,
      coreVersion: source.coreVersion,
      license: source.license,
      artifacts: aggregatedArtifacts,
    };
    await writeFile(join(assets, "release-manifest.json"), formatJson(manifest), "utf8");
    for (const buildFile of buildFiles) await rm(join(assets, buildFile), { force: true });

    const checksumFiles = [...aggregatedArtifacts.map((artifact) => artifact.name), "release-manifest.json"].sort();
    const checksumLines = [];
    for (const name of checksumFiles) {
      checksumLines.push(`${sha256(await readFile(join(assets, name)))}  ${name}`);
    }
    await writeFile(join(assets, "SHA256SUMS"), `${checksumLines.join("\n")}\n`, "utf8");
    console.log(`Artifact validation passed: ${source.tag}, ${foundPlatforms.length} platform(s), ${aggregatedArtifacts.length} archives`);
    console.log(`Manifest: ${join(assets, "release-manifest.json")}`);
    console.log(`Checksums: ${join(assets, "SHA256SUMS")}`);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

await main();
