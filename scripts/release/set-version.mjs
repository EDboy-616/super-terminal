import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assertOk,
  extractConst,
  formatJson,
  normalizeVersionInput,
  parseArgs,
  repoRoot,
} from "./lib/release.mjs";

const paths = {
  packageJson: "plugin-src/zcode-persistent-terminal/package.json",
  packageLock: "plugin-src/zcode-persistent-terminal/package-lock.json",
  sourceManifest: "plugin-src/zcode-persistent-terminal/.zcode-plugin/plugin.json",
  stagedManifest: "plugins/zcode-persistent-terminal/.zcode-plugin/plugin.json",
  marketplace: "plugins/marketplace.json",
  readme: "README.md",
  server: "plugin-src/zcode-persistent-terminal/src/server.ts",
};

const badgePattern = /(!\[Version\]\(https:\/\/img\.shields\.io\/badge\/version-)(.*?)-([0-9A-Fa-f]{6})(\))/;
const serverPattern = /(const\s+PLUGIN_VERSION\s*=\s*")[^"]*(";)/;

function escapeBadgeVersion(version) {
  return version.replaceAll("-", "--");
}

function marketplacePlugin(marketplace) {
  const plugin = marketplace.plugins?.find((entry) => entry.name === "zcode-persistent-terminal");
  assertOk(plugin, "plugins/marketplace.json is missing the zcode-persistent-terminal entry");
  return plugin;
}

function manifestUris(manifest) {
  return (manifest.ui?.surfaces || [])
    .map((surface) => surface.resourceUri)
    .filter((uri) => typeof uri === "string");
}

function checkManifest(manifest, version, label, errors) {
  if (manifest.version !== version) errors.push(`${label}: version is ${manifest.version}, expected ${version}`);
  const uris = manifestUris(manifest);
  assertOk(uris.length > 0, `${label}: no UI resource URI found`);
  for (const uri of uris) {
    if (!uri.endsWith(`/panel-${version}.html`)) {
      errors.push(`${label}: resource URI ${uri} does not match version ${version}`);
    }
  }
}

function updateManifest(manifest, version) {
  manifest.version = version;
  for (const surface of manifest.ui?.surfaces || []) {
    if (typeof surface.resourceUri !== "string") continue;
    const updated = surface.resourceUri.replace(/(\/panel-)[^/]+(\.html)$/, `$1${version}$2`);
    assertOk(updated !== surface.resourceUri, `Could not update manifest resource URI: ${surface.resourceUri}`);
    surface.resourceUri = updated;
  }
}

export async function checkPluginVersion(root = repoRoot, expectedVersion) {
  const packageJson = JSON.parse(await readFile(join(root, paths.packageJson), "utf8"));
  const version = expectedVersion || packageJson.version;
  const normalized = normalizeVersionInput(version);
  const errors = [];
  const records = [];

  if (packageJson.version !== normalized) {
    errors.push(`${paths.packageJson}: version is ${packageJson.version}, expected ${normalized}`);
  }
  records.push([paths.packageJson, packageJson.version]);

  const packageLock = JSON.parse(await readFile(join(root, paths.packageLock), "utf8"));
  if (packageLock.version !== normalized) {
    errors.push(`${paths.packageLock}: top-level version is ${packageLock.version}, expected ${normalized}`);
  }
  if (packageLock.packages?.[""]?.version !== normalized) {
    errors.push(`${paths.packageLock}: packages[\"\"].version is ${packageLock.packages?.[""]?.version}, expected ${normalized}`);
  }
  records.push([paths.packageLock, packageLock.version]);

  for (const [label, path] of [["source manifest", paths.sourceManifest], ["staged manifest", paths.stagedManifest]]) {
    const manifest = JSON.parse(await readFile(join(root, path), "utf8"));
    checkManifest(manifest, normalized, `${path} (${label})`, errors);
    records.push([path, manifest.version]);
  }

  const marketplace = JSON.parse(await readFile(join(root, paths.marketplace), "utf8"));
  const marketplaceVersion = marketplacePlugin(marketplace).version;
  if (marketplaceVersion !== normalized) {
    errors.push(`${paths.marketplace}: version is ${marketplaceVersion}, expected ${normalized}`);
  }
  records.push([paths.marketplace, marketplaceVersion]);

  const readme = await readFile(join(root, paths.readme), "utf8");
  const badge = readme.match(badgePattern);
  if (!badge) {
    errors.push(`${paths.readme}: version badge not found`);
  } else if (badge[2] !== escapeBadgeVersion(normalized)) {
    errors.push(`${paths.readme}: badge version is ${badge[2].replaceAll("--", "-")}, expected ${normalized}`);
  }
  records.push([paths.readme, badge?.[2]?.replaceAll("--", "-") || "missing"]);

  const server = await readFile(join(root, paths.server), "utf8");
  let serverVersion;
  try {
    serverVersion = extractConst(server, "PLUGIN_VERSION");
  } catch (error) {
    errors.push(`${paths.server}: ${error.message}`);
  }
  if (serverVersion !== normalized) {
    errors.push(`${paths.server}: PLUGIN_VERSION is ${serverVersion}, expected ${normalized}`);
  }
  records.push([paths.server, serverVersion || "missing"]);

  return { ok: errors.length === 0, version: normalized, records, errors };
}

export async function setPluginVersion(root, version) {
  const normalized = normalizeVersionInput(version);
  const updates = new Map();

  const packageJson = JSON.parse(await readFile(join(root, paths.packageJson), "utf8"));
  packageJson.version = normalized;
  updates.set(paths.packageJson, formatJson(packageJson));

  const packageLock = JSON.parse(await readFile(join(root, paths.packageLock), "utf8"));
  packageLock.version = normalized;
  assertOk(packageLock.packages?.[""], `${paths.packageLock}: missing root package entry`);
  packageLock.packages[""].version = normalized;
  updates.set(paths.packageLock, formatJson(packageLock));

  for (const path of [paths.sourceManifest, paths.stagedManifest]) {
    const manifest = JSON.parse(await readFile(join(root, path), "utf8"));
    updateManifest(manifest, normalized);
    updates.set(path, formatJson(manifest));
  }

  const marketplace = JSON.parse(await readFile(join(root, paths.marketplace), "utf8"));
  marketplacePlugin(marketplace).version = normalized;
  updates.set(paths.marketplace, formatJson(marketplace));

  const readme = await readFile(join(root, paths.readme), "utf8");
  assertOk(badgePattern.test(readme), `${paths.readme}: version badge not found`);
  updates.set(
    paths.readme,
    readme.replace(badgePattern, (_match, prefix, _version, color, suffix) => {
      return `${prefix}${escapeBadgeVersion(normalized)}-${color}${suffix}`;
    }),
  );

  const server = await readFile(join(root, paths.server), "utf8");
  assertOk(serverPattern.test(server), `${paths.server}: PLUGIN_VERSION not found`);
  updates.set(paths.server, server.replace(serverPattern, `$1${normalized}$2`));

  for (const [path, content] of updates) {
    await writeFile(join(root, path), content, "utf8");
  }
  return [...updates.keys()];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const check = args.check === true;
  assertOk(check || args.version, "Use --version <version> to update, or --check to verify");

  if (check) {
    const report = await checkPluginVersion(repoRoot, args.version);
    if (!report.ok) {
      for (const error of report.errors) console.error(`- ${error}`);
      process.exitCode = 1;
      return;
    }
    console.log(`Plugin version references are consistent: ${report.version}`);
    return;
  }

  const changed = await setPluginVersion(repoRoot, args.version);
  console.log(`Updated plugin version references to ${normalizeVersionInput(args.version)}:`);
  for (const path of changed) console.log(`- ${path}`);
  console.log("Run the builds afterward; BUILD.json and compiled outputs are intentionally not edited here.");
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("set-version.mjs")) {
  await main();
}
