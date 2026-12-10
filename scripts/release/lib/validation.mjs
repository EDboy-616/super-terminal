import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assertEqual,
  assertOk,
  expectedBackend,
  extractConst,
  getSourceDateEpoch,
  git,
  hashTree,
  isFullCommitSha,
  isoFromEpoch,
  parseTag,
  platformId,
  readJson,
  repoRoot,
  resolveGitCommit,
  validateMitLicense,
} from "./release.mjs";
import { checkPluginVersion } from "../set-version.mjs";
import {
  validateGeneratedServer,
  validateWindowsNodePty,
} from "./windows-runtime.mjs";

export async function validateSource(tag, options = {}) {
  const root = options.root || repoRoot;
  const requireTag = options.requireTag !== false;
  const release = parseTag(tag);
  const versionReport = await checkPluginVersion(root, release.version);
  if (!versionReport.ok) {
    throw new Error(`Plugin version references are inconsistent:\n${versionReport.errors.map((error) => `- ${error}`).join("\n")}`);
  }

  const license = await validateMitLicense(root);
  const changelog = await readFile(join(root, "CHANGELOG.md"), "utf8");
  const changelogHeading = new RegExp(`^## \\[${release.version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\][^\\n]*$`, "m");
  assertOk(changelogHeading.test(changelog), `CHANGELOG.md has no section for ${release.version}`);

  const corePackage = await readJson(join(root, "packages/terminal-core/package.json"));
  const coreLock = await readJson(join(root, "packages/terminal-core/package-lock.json"));
  const coreServer = await readFile(join(root, "packages/terminal-core/src/server.ts"), "utf8");
  const coreSourceVersion = extractConst(coreServer, "VERSION");
  assertEqual(corePackage.name, "@super-terminal/terminal-core", "terminal-core package name");
  assertEqual(coreLock.version, corePackage.version, "terminal-core lockfile version");
  assertEqual(coreLock.packages?.[""]?.version, corePackage.version, "terminal-core lockfile root version");
  assertEqual(coreSourceVersion, corePackage.version, "terminal-core source VERSION");

  const gitCommit = resolveGitCommit(root);
  assertOk(gitCommit, "Could not resolve Git commit; set SUPER_TERMINAL_GIT_COMMIT when building from a source archive");
  if (requireTag) {
    const taggedCommit = git(["rev-parse", `refs/tags/${tag}^{commit}`], root).toLowerCase();
    assertEqual(taggedCommit, gitCommit, "tag target commit");
  }

  const sourceDateEpoch = getSourceDateEpoch(root);
  assertOk(sourceDateEpoch > 0, "SOURCE_DATE_EPOCH must resolve to a positive commit timestamp");

  return {
    ...release,
    gitCommit,
    sourceDateEpoch,
    builtAt: isoFromEpoch(sourceDateEpoch),
    coreVersion: corePackage.version,
    license,
  };
}

export async function validatePluginBuild(pluginRoot, expected) {
  assertEqual(expected.platform, "win32", "plugin build platform");
  assertEqual(expected.arch, "x64", "plugin build architecture");
  const build = await readJson(join(pluginRoot, "BUILD.json"));
  assertEqual(build.schemaVersion, 1, "BUILD.json schemaVersion");
  assertEqual(build.plugin, "zcode-persistent-terminal", "BUILD.json plugin");
  assertEqual(build.version, expected.version, "BUILD.json version");
  assertEqual(build.gitCommit, expected.gitCommit, "BUILD.json gitCommit");
  assertEqual(build.node, expected.node, "BUILD.json node");
  assertEqual(build.platform, expected.platform, "BUILD.json platform");
  assertEqual(build.arch, expected.arch, "BUILD.json arch");
  assertEqual(build.terminalBackend, expected.terminalBackend, "BUILD.json terminalBackend");
  assertEqual(build.sourceDateEpoch, expected.sourceDateEpoch, "BUILD.json sourceDateEpoch");
  assertEqual(build.builtAt, isoFromEpoch(expected.sourceDateEpoch), "BUILD.json builtAt");
  assertOk(isFullCommitSha(build.gitCommit), "BUILD.json gitCommit must be a full commit SHA");
  assertEqual(expected.terminalBackend, expectedBackend(expected.platform), "expected terminal backend");
  assertEqual(platformId(expected.platform), expected.platformId, "expected platform id");

  const actualFiles = await hashTree(pluginRoot, new Set(["BUILD.json"]));
  assertOk(build.files && typeof build.files === "object", "BUILD.json files must be an object");
  const expectedNames = Object.keys(build.files).sort();
  const actualNames = Object.keys(actualFiles).sort();
  assertEqual(actualNames.join("\n"), expectedNames.join("\n"), "BUILD.json file list");
  for (const [name, hash] of Object.entries(build.files)) {
    assertEqual(actualFiles[name], hash, `BUILD.json hash for ${name}`);
  }

  const license = await readFile(join(pluginRoot, "LICENSE"), "utf8");
  assertOk(license.includes("MIT License"), "Plugin archive must include the MIT LICENSE");
  await validateWindowsNodePty(pluginRoot, { arch: expected.arch });
  return build;
}

export async function validateBuild(tag, options = {}) {
  const root = options.root || repoRoot;
  const source = await validateSource(tag, { root, requireTag: options.requireTag });
  const currentPlatform = options.platform || process.platform;
  const currentArch = options.arch || process.arch;
  assertEqual(currentArch, "x64", "release architecture");
  const expected = {
    version: source.version,
    gitCommit: source.gitCommit,
    node: process.version,
    platform: currentPlatform,
    platformId: platformId(currentPlatform),
    arch: currentArch,
    terminalBackend: expectedBackend(currentPlatform),
    sourceDateEpoch: source.sourceDateEpoch,
  };
  if (options.expectedPlatform) {
    assertEqual(expected.platformId, options.expectedPlatform, "build platform");
  }
  if (options.expectedArch) {
    assertEqual(expected.arch, options.expectedArch, "build architecture");
  }
  const pluginRoot = options.pluginRoot || join(root, "plugins/zcode-persistent-terminal");
  const build = await validatePluginBuild(pluginRoot, expected);
  const coreDist = await validateGeneratedServer(join(root, "packages/terminal-core/dist/server.mjs"), "terminal-core");
  assertOk(coreDist.startsWith("#!/usr/bin/env node"), "terminal-core dist/server.mjs must retain its CLI shebang");
  await validateGeneratedServer(join(pluginRoot, "runtime/server.mjs"), "zcode-persistent-terminal");
  return { source, build, expected };
}
