import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const excludedNames = new Set([".git", "node_modules", ".qoder", ".build-ui"]);
const steps = ["ci", "typecheck", "test", "build", "test:smoke"];

class VerificationError extends Error {
  constructor(message) {
    super(message);
    this.name = "VerificationError";
  }
}

function assert(condition, message) {
  if (!condition) throw new VerificationError(message);
}

function equal(actual, expected, label) {
  assert(
    actual === expected,
    `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
  );
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function sha256(path) {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

function isInside(parent, child) {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function samePath(left, right) {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function formatCommand(command, args) {
  return [command, ...args]
    .map((part) => (/\s/.test(part) ? JSON.stringify(part) : part))
    .join(" ");
}

function run(command, args, options = {}) {
  const { cwd, env = process.env, capture = false, label } = options;
  const display = label || formatCommand(command, args);
  console.log(`\n[run] ${display}`);
  if (cwd) console.log(`      cwd=${cwd}`);

  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      windowsHide: true,
      stdio: capture ? ["inherit", "pipe", "pipe"] : "inherit",
    });
    let stdout = "";
    let stderr = "";

    if (capture) {
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr?.on("data", (chunk) => {
        stderr += chunk;
      });
    }

    child.on("error", (error) => {
      reject(new VerificationError(`Could not start ${display}: ${error.message}`));
    });
    child.on("close", (code, signal) => {
      if (code === 0) {
        resolvePromise({ stdout, stderr, code, signal });
        return;
      }
      const detail = [
        `Command failed: ${display}`,
        `exit=${code ?? "unknown"} signal=${signal ?? "none"}`,
        stderr.trim() ? `stderr:\n${stderr.trim()}` : "",
        stdout.trim() ? `stdout:\n${stdout.trim()}` : "",
      ].filter(Boolean).join("\n");
      reject(new VerificationError(detail));
    });
  });
}

async function resolveNpmCli() {
  const candidates = [
    process.env.npm_execpath,
    join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"),
    "/usr/lib/node_modules/npm/bin/npm-cli.js",
    "/usr/local/lib/node_modules/npm/bin/npm-cli.js",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate;
  }
  throw new VerificationError("Could not locate npm-cli.js. Run this script with a standard Node.js installation.");
}

async function resolvePwsh() {
  const candidates = [];
  const programFiles = process.env.ProgramFiles || "C:\\Program Files";
  candidates.push(join(programFiles, "PowerShell", "7", "pwsh.exe"));
  for (const entry of (process.env.PATH || "").split(delimiter)) {
    if (!entry) continue;
    candidates.push(join(entry, "pwsh.exe"), join(entry, "pwsh"));
  }
  for (const candidate of candidates) {
    if (!(await exists(candidate))) continue;
    try {
      const result = execFileSync(
        candidate,
        ["-NoProfile", "-NoLogo", "-Command", "$PSVersionTable.PSVersion.Major"],
        { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
      ).trim();
      if (Number(result) >= 7) return candidate;
    } catch {
      // Try the next pwsh candidate.
    }
  }
  throw new VerificationError("PowerShell 7 (pwsh) is required on Windows but was not found.");
}

function childEnvironment(pwshPath) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if ([
      "npm_config_script_shell",
      "zcode_terminal_shell",
      "terminal_shell",
      "persistent_terminal_shell",
    ].includes(key.toLowerCase())) {
      delete env[key];
    }
  }
  env.CI = "1";
  env.npm_config_audit = "false";
  env.npm_config_fund = "false";
  env.npm_config_update_notifier = "false";
  if (pwshPath) {
    env.npm_config_script_shell = pwshPath;
    env.ZCODE_TERMINAL_SHELL = pwshPath;
    env.TERMINAL_SHELL = pwshPath;
    env.PERSISTENT_TERMINAL_SHELL = pwshPath;
  }
  return env;
}

async function runNpm(npmCli, args, cwd, env, capture = false) {
  return run(process.execPath, [npmCli, ...args], {
    cwd,
    env,
    capture,
    label: `npm ${args.join(" ")}`,
  });
}

async function copyWorktree(tempRoot) {
  assert(!isInside(repoRoot, tempRoot), "Temporary directory must be outside the repository.");
  const copyRoot = join(tempRoot, "repo");
  await cp(repoRoot, copyRoot, {
    recursive: true,
    filter(source) {
      const rel = relative(repoRoot, source);
      if (!rel) return true;
      return !rel.split(sep).some((part) => excludedNames.has(part.toLowerCase()));
    },
  });
  for (const name of excludedNames) {
    assert(!(await exists(join(copyRoot, name))), `Excluded path was copied: ${name}`);
  }
  return copyRoot;
}

async function verifyPackage({ npmCli, copyRoot, packageDir, label, env, afterBuild }) {
  const packageRoot = join(copyRoot, packageDir);
  const packageJson = await readJson(join(packageRoot, "package.json"));
  assert(await exists(join(packageRoot, "package-lock.json")), `${label}: package-lock.json is missing`);
  for (const step of steps) {
    if (step === "ci") {
      await runNpm(npmCli, ["ci", "--no-audit", "--no-fund"], packageRoot, env);
    } else {
      const args = step === "test" ? ["test"] : ["run", step];
      await runNpm(npmCli, args, packageRoot, env);
    }
    if (step === "build" && afterBuild) await afterBuild(packageJson);
  }
  return packageJson;
}

async function verifyCorePack({ npmCli, copyRoot, env, tempRoot, corePackage }) {
  const coreRoot = join(copyRoot, "packages/terminal-core");
  const packRoot = join(tempRoot, "pack");
  await mkdir(packRoot, { recursive: true });
  const packed = await runNpm(
    npmCli,
    ["pack", "--json", "--pack-destination", packRoot],
    coreRoot,
    env,
    true,
  );
  let entries;
  try {
    entries = JSON.parse(packed.stdout);
  } catch (error) {
    throw new VerificationError(`Could not parse npm pack JSON: ${error.message}`);
  }
  assert(Array.isArray(entries) && entries.length === 1, "npm pack must produce exactly one tarball");
  const entry = entries[0];
  equal(entry.name, corePackage.name, "packed package name");
  equal(entry.version, corePackage.version, "packed package version");
  assert(typeof entry.filename === "string" && entry.filename.endsWith(".tgz"), "npm pack did not report a .tgz tarball");
  equal(entry.filename, basename(entry.filename), "packed tarball filename");
  const packedFiles = new Set((entry.files || []).map((file) => file.path));
  for (const required of ["package.json", "dist/server.mjs"]) {
    assert(packedFiles.has(required), `Packed tarball is missing ${required}`);
  }
  const tarball = join(packRoot, entry.filename);
  assert(await exists(tarball), `Packed tarball does not exist: ${tarball}`);

  const consumerRoot = join(tempRoot, "consumer");
  await mkdir(consumerRoot, { recursive: true });
  await writeFile(
    join(consumerRoot, "package.json"),
    `${JSON.stringify({ name: "super-terminal-clean-install-consumer", version: "1.0.0", private: true, type: "module" }, null, 2)}\n`,
    "utf8",
  );
  await runNpm(npmCli, ["install", "--no-audit", "--no-fund", tarball], consumerRoot, env);

  const version = await runNpm(
    npmCli,
    ["exec", "--offline", "--no", "--", "persistent-terminal-mcp", "--version"],
    consumerRoot,
    env,
    true,
  );
  const versionText = version.stdout.trim();
  equal(versionText, corePackage.version, "installed persistent-terminal-mcp --version output");
  console.log(`[ok] installed CLI version: ${versionText}`);

  const help = await runNpm(
    npmCli,
    ["exec", "--offline", "--no", "--", "persistent-terminal-mcp", "--help"],
    consumerRoot,
    env,
    true,
  );
  assert(/Usage:/i.test(help.stdout), "Installed CLI --help output is missing Usage");
  assert(help.stdout.includes("persistent-terminal-mcp"), "Installed CLI --help output is missing the command name");
  assert(help.stdout.includes("--workspace"), "Installed CLI --help output is missing --workspace");
  console.log("[ok] installed CLI --help");
}

async function verifyPluginStage(copyRoot, pluginPackage) {
  const stageRoot = join(copyRoot, "plugins/zcode-persistent-terminal");
  const required = [
    "runtime/server.mjs",
    "ui/panel.html",
    ".zcode-plugin/plugin.json",
    "runtime/node_modules/node-pty/package.json",
  ];
  for (const name of required) {
    const path = join(stageRoot, name);
    assert(await exists(path), `Plugin stage is missing ${name}`);
    assert((await stat(path)).size > 0, `Plugin stage file is empty: ${name}`);
  }

  const manifest = await readJson(join(stageRoot, ".zcode-plugin/plugin.json"));
  equal(manifest.name, "zcode-persistent-terminal", "plugin manifest name");
  equal(manifest.version, pluginPackage.version, "plugin manifest version");
  assert(
    manifest.mcpServers?.terminal?.args?.includes("${ZCODE_PLUGIN_ROOT}/runtime/server.mjs"),
    "Plugin manifest does not launch runtime/server.mjs",
  );
  assert(
    manifest.ui?.surfaces?.some((surface) => surface.resourceUri?.endsWith(`/panel-${manifest.version}.html`)),
    "Plugin manifest UI resource URI does not match its version",
  );

  const nodePty = await readJson(join(stageRoot, "runtime/node_modules/node-pty/package.json"));
  equal(nodePty.name, "node-pty", "staged node-pty package name");
  equal(nodePty.version, pluginPackage.dependencies?.["node-pty"], "staged node-pty version");

  const build = await readJson(join(stageRoot, "BUILD.json"));
  equal(build.plugin, "zcode-persistent-terminal", "BUILD.json plugin");
  equal(build.version, manifest.version, "BUILD.json version");
  assert(build.files && typeof build.files === "object" && !Array.isArray(build.files), "BUILD.json files must be an object");
  for (const requiredHash of ["runtime/server.mjs", "ui/panel.html"]) {
    assert(Object.hasOwn(build.files, requiredHash), `BUILD.json is missing hash for ${requiredHash}`);
  }
  for (const [name, expectedHash] of Object.entries(build.files)) {
    assert(typeof expectedHash === "string" && /^[a-f0-9]{64}$/i.test(expectedHash), `Invalid BUILD.json hash for ${name}`);
    const path = resolve(stageRoot, name);
    assert(isInside(stageRoot, path), `Unsafe BUILD.json path: ${name}`);
    equal(await sha256(path), expectedHash.toLowerCase(), `BUILD.json hash for ${name}`);
  }
  console.log("[ok] plugin stage, manifest, node-pty, and BUILD.json hashes");
}

function gitBuffer(args) {
  return execFileSync("git", args, {
    cwd: repoRoot,
    encoding: null,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  });
}

async function snapshotTrackedState() {
  const parts = [
    ["status", gitBuffer(["status", "--porcelain=v1", "-z", "--untracked-files=no"])],
    ["unstaged", gitBuffer(["diff", "--binary", "--no-ext-diff", "--no-textconv", "--"])],
    ["staged", gitBuffer(["diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", "--"])],
    ["index", gitBuffer(["ls-files", "--stage", "-z", "--"])],
  ];
  const hash = createHash("sha256");
  for (const [label, data] of parts) {
    hash.update(label);
    hash.update("\0");
    hash.update(Buffer.from(String(data.length)));
    hash.update("\0");
    hash.update(data);
  }
  return {
    hash: hash.digest("hex"),
    status: parts[0][1].toString("utf8").replaceAll("\0", "\n").trim(),
  };
}

async function main() {
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  assert(nodeMajor >= 20, `Node.js 20 or newer is required; found ${process.version}`);

  const actualCwd = await realpath(process.cwd());
  const actualRoot = await realpath(repoRoot);
  assert(samePath(actualCwd, actualRoot), `Run this script from the repository root: ${repoRoot}`);
  const gitRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: repoRoot,
    encoding: "utf8",
    windowsHide: true,
  }).trim();
  assert(samePath(await realpath(gitRoot), actualRoot), "The script location is not the Git repository root");

  console.log(`Repository: ${repoRoot}`);
  console.log(`Node: ${process.version}`);
  const before = await snapshotTrackedState();
  console.log(`Tracked-state baseline: ${before.hash}`);

  const npmCli = await resolveNpmCli();
  const pwshPath = process.platform === "win32" ? await resolvePwsh() : null;
  if (pwshPath) console.log(`PowerShell: ${pwshPath}`);
  const env = childEnvironment(pwshPath);
  const gitCommit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
    windowsHide: true,
  }).trim();
  const sourceDateEpoch = execFileSync("git", ["show", "-s", "--format=%ct", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
    windowsHide: true,
  }).trim();
  assert(/^[a-f0-9]{40}$/i.test(gitCommit), "Could not resolve a valid Git commit for reproducible plugin builds");
  assert(/^\d+$/.test(sourceDateEpoch) && Number(sourceDateEpoch) > 0, "Could not resolve a positive SOURCE_DATE_EPOCH");
  env.SUPER_TERMINAL_GIT_COMMIT = gitCommit.toLowerCase();
  env.SOURCE_DATE_EPOCH = sourceDateEpoch;
  console.log(`Build metadata: ${gitCommit} @ ${sourceDateEpoch}`);

  let tempRoot;
  let failure;
  try {
    tempRoot = await mkdtemp(join(tmpdir(), "super-terminal-clean-install-"));
    console.log(`Temporary workspace: ${tempRoot}`);
    const copyRoot = await copyWorktree(tempRoot);
    console.log("[ok] working tree copied with uncommitted and untracked files");

    await run(process.execPath, ["scripts/release/set-version.mjs", "--check"], {
      cwd: copyRoot,
      env,
      label: "node scripts/release/set-version.mjs --check",
    });
    console.log("[ok] version references are consistent");

    const corePackage = await verifyPackage({
      npmCli,
      copyRoot,
      packageDir: "packages/terminal-core",
      label: "terminal-core",
      env,
    });
    console.log("[ok] terminal-core: npm ci, typecheck, test, build, test:smoke");

    await run(process.execPath, ["scripts/verify-integration-contract.mjs"], {
      cwd: copyRoot,
      env,
      label: "node scripts/verify-integration-contract.mjs",
    });
    console.log("[ok] Agent integration contract");

    const pluginPackage = await verifyPackage({
      npmCli,
      copyRoot,
      packageDir: "plugin-src/zcode-persistent-terminal",
      label: "zcode-persistent-terminal",
      env,
      afterBuild: (packageJson) => verifyPluginStage(copyRoot, packageJson),
    });
    console.log("[ok] plugin: npm ci, typecheck, test, build, stage checks, test:smoke");
    assert(pluginPackage.version, "Plugin package version is missing");

    await verifyCorePack({ npmCli, copyRoot, env, tempRoot, corePackage });
    console.log("[ok] terminal-core tarball installed in a fresh consumer; CLI --version and --help passed");
  } catch (error) {
    failure = error;
  } finally {
    try {
      const after = await snapshotTrackedState();
      if (after.hash !== before.hash) {
        const message = [
          "Original repository tracked state changed during verification.",
          `Before: ${before.hash}`,
          `After:  ${after.hash}`,
          before.status ? `Before status:\n${before.status}` : "",
          after.status ? `After status:\n${after.status}` : "",
        ].filter(Boolean).join("\n");
        failure = failure ? new Error(`${failure.message}\n\n${message}`) : new VerificationError(message);
      } else {
        console.log(`[ok] original repository tracked state unchanged: ${after.hash}`);
      }
    } catch (error) {
      failure = failure ? new Error(`${failure.message}\n\nTracked-state check failed: ${error.message}`) : error;
    }

    if (tempRoot) {
      try {
        await rm(tempRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
      } catch (error) {
        console.warn(`Warning: could not remove temporary workspace ${tempRoot}: ${error.message}`);
      }
    }
  }

  if (failure) throw failure;
  console.log("\nClean install and packaging verification passed.");
}

main().catch((error) => {
  console.error(`\nVerification failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
