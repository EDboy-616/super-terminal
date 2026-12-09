import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export function fail(message) {
  throw new Error(message);
}

export function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    fail(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

export function assertOk(condition, message) {
  if (!condition) fail(message);
}

export function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith("--")) fail(`Unexpected argument: ${argument}`);
    const equalsIndex = argument.indexOf("=");
    if (equalsIndex !== -1) {
      const key = argument.slice(2, equalsIndex);
      if (!key) fail(`Invalid argument: ${argument}`);
      result[key] = argument.slice(equalsIndex + 1);
      continue;
    }
    const key = argument.slice(2);
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) {
      result[key] = true;
    } else {
      result[key] = next;
      index += 1;
    }
  }
  return result;
}

export async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

export function formatJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export async function writeJson(path, value) {
  const { writeFile } = await import("node:fs/promises");
  await writeFile(path, formatJson(value), "utf8");
}

export function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

export async function listFiles(root, excluded = new Set()) {
  const files = [];
  async function walk(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const path = join(directory, entry.name);
      const name = relative(root, path).split(sep).join("/");
      if (excluded.has(name)) continue;
      if (entry.isSymbolicLink()) fail(`Symbolic links are not allowed in release input: ${name}`);
      if (entry.isDirectory()) {
        await walk(path);
      } else if (entry.isFile()) {
        files.push(name);
      }
    }
  }
  await walk(root);
  return files.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

export async function hashTree(root, excluded = new Set()) {
  const hashes = {};
  for (const name of await listFiles(root, excluded)) {
    hashes[name] = sha256(await readFile(join(root, name)));
  }
  return hashes;
}

export function git(args, cwd = repoRoot) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  }).trim();
}

export function resolveGitCommit(root = repoRoot) {
  const override = process.env.SUPER_TERMINAL_GIT_COMMIT?.trim();
  if (override) {
    assertOk(/^[0-9a-f]{40}$/i.test(override), "SUPER_TERMINAL_GIT_COMMIT must be a full Git commit SHA");
    return override.toLowerCase();
  }
  try {
    const commit = git(["rev-parse", "HEAD"], root);
    assertOk(/^[0-9a-f]{40}$/i.test(commit), `Invalid Git commit SHA: ${commit}`);
    return commit.toLowerCase();
  } catch {
    return null;
  }
}

export function getSourceDateEpoch(root = repoRoot, fallback = 0) {
  const raw = process.env.SOURCE_DATE_EPOCH?.trim();
  let value;
  if (raw) {
    value = Number(raw);
  } else {
    try {
      value = Number(git(["show", "-s", "--format=%ct", "HEAD"], root));
    } catch {
      value = fallback;
    }
  }
  assertOk(Number.isSafeInteger(value) && value >= 0, `Invalid SOURCE_DATE_EPOCH: ${String(value)}`);
  return value;
}

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export function normalizeVersionInput(value) {
  assertOk(typeof value === "string" && value.trim(), "A version is required");
  const version = value.trim().replace(/^v/, "");
  assertOk(SEMVER.test(version), `Invalid semantic version: ${value}`);
  return version;
}

export function parseTag(tag) {
  assertOk(typeof tag === "string" && tag.startsWith("v"), `Release tag must start with "v": ${tag}`);
  const version = normalizeVersionInput(tag);
  const match = SEMVER.exec(version);
  return {
    tag,
    version,
    prerelease: Boolean(match[2]),
    buildMetadata: match[3] || null,
  };
}

export function platformId(platform = process.platform) {
  const mapping = { win32: "windows", darwin: "macos", linux: "linux" };
  const id = mapping[platform];
  assertOk(id, `Unsupported release platform: ${platform}`);
  return id;
}

export function expectedBackend(platform = process.platform) {
  if (platform === "win32") return "conpty";
  if (platform === "darwin" || platform === "linux") return "posix";
  return fail(`Unsupported release platform: ${platform}`);
}

export function extractConst(source, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = source.match(new RegExp(`const\\s+${escaped}\\s*=\\s*["']([^"']+)["']`));
  assertOk(match, `Could not find const ${name} in source`);
  return match[1];
}

export function assertSafeArchivePath(name) {
  const normalized = name.replaceAll("\\", "/");
  assertOk(normalized && !normalized.startsWith("/"), `Unsafe absolute archive path: ${name}`);
  assertOk(!/^[A-Za-z]:\//.test(normalized), `Unsafe drive archive path: ${name}`);
  assertOk(!normalized.split("/").some((part) => part === ".."), `Unsafe parent archive path: ${name}`);
  return normalized;
}

export async function validateMitLicense(root = repoRoot) {
  const text = await readFile(join(root, "LICENSE"), "utf8");
  assertOk(text.includes("MIT License"), "LICENSE must be the MIT license");
  assertOk(text.includes("Copyright (c) 2026 EDboy-616"), "LICENSE copyright must be 2026 EDboy-616");
  assertOk(text.includes("Permission is hereby granted, free of charge"), "LICENSE text is incomplete");
  return "MIT";
}

export function isoFromEpoch(epoch) {
  return new Date(epoch * 1000).toISOString();
}

export function isFullCommitSha(value) {
  return typeof value === "string" && /^[0-9a-f]{40}$/i.test(value);
}
