import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { git, parseArgs, repoRoot } from "./lib/release.mjs";

export const WINDOWS_CI_CHECKS = Object.freeze([
  "terminal-core / windows-latest / Node 20",
  "terminal-core / windows-latest / Node 22",
  "terminal-core / windows-latest / Node 24",
  "zcode-persistent-terminal / windows-latest / Node 20",
  "zcode-persistent-terminal / windows-latest / Node 22",
  "zcode-persistent-terminal / windows-latest / Node 24",
  "Verify clean install / windows-latest / Node 22",
  "Adapter E2E / windows-latest",
  "Browser E2E",
]);

const CI_WORKFLOW = "CI";

function gh(args, options = {}) {
  return execFileSync("gh", args, {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
    ...options,
  }).trim();
}

function requiredContexts(statusChecks) {
  if (Array.isArray(statusChecks?.checks) && statusChecks.checks.length > 0) {
    return statusChecks.checks.map((check) => check.context).filter(Boolean);
  }
  return Array.isArray(statusChecks?.contexts) ? statusChecks.contexts.filter(Boolean) : [];
}

function desiredStatusChecks(statusChecks, checks) {
  return {
    strict: statusChecks?.strict === true,
    contexts: [...checks],
  };
}

function sameSet(left, right) {
  const normalize = (values) => [...new Set(values)].sort();
  return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right));
}

function isWindowsCheckCandidate(check) {
  return check.__typename === "CheckRun"
    && check.workflowName === CI_WORKFLOW
    && (check.name.includes("windows-latest") || check.name === "Browser E2E");
}

function runnerLabels(repo, check) {
  const match = /\/actions\/runs\/\d+\/job\/(\d+)(?:\/|$)/.exec(check.detailsUrl || "");
  assertJobUrl(match, check);
  const job = JSON.parse(gh(["api", `repos/${repo}/actions/jobs/${match[1]}`]));
  const labels = Array.isArray(job.labels) ? job.labels : [];
  assertJobLabels(labels, check);
  return labels;
}

function assertJobUrl(match, check) {
  if (!match) throw new Error(`Could not resolve the GitHub Actions job for check: ${check.name}`);
}

function assertJobLabels(labels, check) {
  if (labels.length === 0) throw new Error(`GitHub Actions job has no runner labels: ${check.name}`);
}

function latestChecksByName(checks) {
  const latest = new Map();
  for (const check of checks) {
    const current = latest.get(check.name);
    const timestamp = Date.parse(check.completedAt || check.startedAt || 0) || 0;
    const currentTimestamp = current ? Date.parse(current.completedAt || current.startedAt || 0) || 0 : -1;
    if (!current || timestamp >= currentTimestamp) latest.set(check.name, check);
  }
  return latest;
}

function usage() {
  return [
    "Usage: node scripts/release/configure-branch-protection.mjs [--apply] [--repo owner/repo] [--pr number] [--base main] [--require-success]",
    "",
    "By default this prints the proposed main branch-protection change without modifying GitHub.",
    "The required checks are taken from the current PR's nine stable CI checks whose job runner labels include windows-latest.",
    "Use --apply after the current PR has reported those checks; add --require-success to gate on green checks.",
  ].join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const apply = args.apply === true || args.apply === "true";
  const requireSuccess = args["require-success"] === true || args["require-success"] === "true";
  if (args.help === true || args.help === "true") {
    console.log(usage());
    return;
  }

  const repo = args.repo || gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"]);
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new Error(`Invalid repository: ${repo}`);
  const base = args.base || "main";
  const prArgs = ["pr", "view"];
  if (args.pr) {
    prArgs.push(String(args.pr));
  } else {
    const branch = git(["branch", "--show-current"], repoRoot);
    if (!branch || branch === "HEAD") throw new Error("Could not resolve the current branch; pass --pr <number>");
    prArgs.push(branch);
  }
  prArgs.push(
    "--repo", repo,
    "--json", "number,baseRefName,headRefName,headRefOid,statusCheckRollup",
  );
  const pr = JSON.parse(gh(prArgs));
  if (pr.baseRefName !== base) {
    throw new Error(`PR #${pr.number} targets ${pr.baseRefName}, not ${base}`);
  }

  const ciChecks = (pr.statusCheckRollup || []).filter((check) => (
    check.__typename === "CheckRun" && check.workflowName === CI_WORKFLOW
  ));
  const candidates = latestChecksByName(ciChecks.filter(isWindowsCheckCandidate));
  const windowsChecks = new Map();
  const ignoredNonWindowsChecks = new Set(
    ciChecks.filter((check) => !isWindowsCheckCandidate(check)).map((check) => check.name),
  );
  for (const [name, check] of candidates) {
    const labels = runnerLabels(repo, check);
    if (labels.includes("windows-latest")) {
      windowsChecks.set(name, { ...check, runnerLabels: labels });
    } else {
      ignoredNonWindowsChecks.add(name);
    }
  }
  const actualNames = [...windowsChecks.keys()];
  const missing = WINDOWS_CI_CHECKS.filter((name) => !windowsChecks.has(name));
  const unexpected = actualNames.filter((name) => !WINDOWS_CI_CHECKS.includes(name));
  if (missing.length > 0 || unexpected.length > 0) {
    const details = [];
    if (missing.length > 0) details.push(`missing: ${missing.join(", ")}`);
    if (unexpected.length > 0) details.push(`unexpected: ${unexpected.join(", ")}`);
    throw new Error(`PR #${pr.number} does not expose the expected Windows CI checks (${details.join("; ")}). Push the updated workflow and wait for CI before using --apply.`);
  }

  const currentWindowsChecks = [
    ...WINDOWS_CI_CHECKS.filter((name) => windowsChecks.has(name)),
    ...actualNames.filter((name) => !WINDOWS_CI_CHECKS.includes(name)).sort(),
  ];
  const selectedChecks = currentWindowsChecks.map((name) => {
    const check = windowsChecks.get(name);
    return {
      name,
      status: check.status,
      conclusion: check.conclusion,
      detailsUrl: check.detailsUrl,
      runnerLabels: check.runnerLabels,
    };
  });
  if (requireSuccess && selectedChecks.some((check) => check.conclusion !== "SUCCESS")) {
    throw new Error("--require-success was set, but at least one Windows CI check has not succeeded");
  }

  const statusChecksPath = `repos/${repo}/branches/${encodeURIComponent(base)}/protection/required_status_checks`;
  const statusChecks = JSON.parse(gh(["api", statusChecksPath]));
  const proposed = desiredStatusChecks(statusChecks, currentWindowsChecks);
  const report = {
    repo,
    workflow: CI_WORKFLOW,
    pr: pr.number,
    headRefName: pr.headRefName,
    headRefOid: pr.headRefOid,
    base,
    checks: selectedChecks,
    ignoredNonWindowsChecks: [...ignoredNonWindowsChecks].sort(),
    currentRequiredChecks: requiredContexts(statusChecks),
    proposedRequiredChecks: currentWindowsChecks,
    applied: false,
  };

  if (!apply) {
    console.log(JSON.stringify(report, null, 2));
    console.error("Dry run only. Re-run with --apply to update main branch protection.");
    return;
  }

  const requestRoot = await mkdtemp(join(tmpdir(), "super-terminal-branch-protection-"));
  const requestPath = join(requestRoot, "request.json");
  try {
    await writeFile(requestPath, `${JSON.stringify(proposed, null, 2)}\n`, "utf8");
    gh(["api", "--method", "PATCH", statusChecksPath, "--input", requestPath]);
  } finally {
    await rm(requestRoot, { recursive: true, force: true });
  }
  const updated = JSON.parse(gh(["api", statusChecksPath]));
  const updatedContexts = requiredContexts(updated);
  if (!sameSet(updatedContexts, currentWindowsChecks)) {
    throw new Error(`Branch-protection verification failed: expected ${currentWindowsChecks.join(", ")}, got ${updatedContexts.join(", ")}`);
  }
  console.log(JSON.stringify({
    ...report,
    applied: true,
    updatedRequiredChecks: updatedContexts,
  }, null, 2));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await main();
}
