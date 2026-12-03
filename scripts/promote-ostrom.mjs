import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

const repository = "onsager-ai/ostrom";
const shaPattern = /^[a-f0-9]{40}$/;
const deployment = fileURLToPath(new URL("./promote-ostrom-host.sh", import.meta.url));

function github(endpoint, pageKey) {
  const args = ["api", endpoint];
  if (pageKey) args.push("--paginate", "--slurp");
  const result = JSON.parse(execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }));
  return pageKey ? result.flatMap((page) => {
    if (!Array.isArray(page[pageKey])) throw new Error(`GitHub returned no ${pageKey} array`);
    return page[pageKey];
  }) : result;
}

function verifyChecks(repo, sha) {
  const base = `repos/${repo}`;
  const workflow = github(`${base}/actions/workflows/ci.yml/runs?head_sha=${sha}&per_page=100`, "workflow_runs")
    .filter((run) => run.head_sha === sha && run.path === ".github/workflows/ci.yml")
    .sort((a, b) => b.run_number - a.run_number)[0];
  const checks = github(`${base}/commits/${sha}/check-runs?filter=latest&per_page=100`, "check_runs");
  const refused = [];
  for (const name of ["check", "pwa-gate"]) {
    // The Checks API exposes the job name. The suite attributes it to ci.yml.
    const label = `ci / ${name}`;
    const sameSuite = checks.filter((check) => check.name === name && check.app?.slug === "github-actions" &&
      workflow?.check_suite_id && check.check_suite?.id === workflow.check_suite_id);
    const exact = sameSuite.filter((check) => check.head_sha === sha);
    if (exact.length !== 1) {
      const reason = exact.length ? "ambiguous checks" : sameSuite.length
        ? `stale check on ${sameSuite.map((check) => `${check.head_sha} (status=${check.status}, conclusion=${check.conclusion})`).join(", ")}`
        : "missing from the ci workflow suite";
      console.log(`${sha} ${label}: status=unverified conclusion=unverified (${reason})`);
      refused.push(`${label} ${reason}`);
      continue;
    }
    const { status, conclusion } = exact[0];
    console.log(`${sha} ${label}: status=${status} conclusion=${conclusion}`);
    if (status !== "completed" || conclusion !== "success") {
      refused.push(`${label} requires completed/success`);
    }
  }
  // A rerun can be queued before GitHub replaces its previous check runs.
  if (workflow?.status !== "completed" || workflow?.conclusion !== "success") {
    refused.push(`ci workflow status=${workflow?.status ?? "missing"} conclusion=${workflow?.conclusion ?? "missing"}`);
  }
  if (refused.length) throw new Error(refused.join(". "));
}

function readTargets() {
  const path = process.env.OSTROM_PROMOTION_CONFIG;
  if (!path) throw new Error("Set OSTROM_PROMOTION_CONFIG to the two-host deployment configuration");
  const config = JSON.parse(readFileSync(path, "utf8"));
  return ["platform", "worker"].map((role) => {
    const { ssh, checkout, database, units } = config[role] ?? {};
    const systemdUnit = role === "platform" ? /^ostrom-(platform|dashboard)\.service$/
      : /^(?:ostrom-connector|ostromd(?:@[\w.-]+)?)\.service$/;
    if (typeof ssh !== "string" || !/^(?:[\w.-]+@)?[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(ssh) ||
        typeof checkout !== "string" || !checkout.startsWith("/") ||
        typeof database !== "string" || !database.startsWith("/") ||
        !Array.isArray(units) || !units.length || units.some((unit) => typeof unit !== "string" || !systemdUnit.test(unit))) {
      throw new Error(`Invalid ${role} deployment target`);
    }
    return { role, ssh, checkout, database, units };
  });
}

const shellQuote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
function hostCommand(target, mode, sha, previous = "") {
  const args = [mode, sha, previous, target.checkout, target.database, ...target.units];
  const input = readFileSync(deployment);
  if (target.ssh === "local") {
    return execFileSync("bash", ["-s", "--", ...args], { input, encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] }).trim();
  }
  const command = "bash -s -- " + args.map(shellQuote).join(" ");
  return execFileSync("ssh", ["-o", "BatchMode=yes", "--", target.ssh, command], {
    input, encoding: "utf8", stdio: ["pipe", "pipe", "inherit"],
  }).trim();
}

let sha;
let rolloutStarted = false;
try {
  const { values } = parseArgs({
    options: { sha: { type: "string" }, repo: { type: "string", default: repository }, "dry-run": { type: "boolean" } },
  });
  if (values.repo !== repository) throw new Error(`--repo must be ${repository}`);
  sha = values.sha?.toLowerCase() ?? github(`repos/${values.repo}/git/ref/heads/main`).object?.sha;
  if (!shaPattern.test(sha ?? "")) throw new Error("Expected a 40-hex Git commit SHA");
  verifyChecks(values.repo, sha);
  if (values["dry-run"]) {
    console.log(`Dry run passed for ${sha}`);
  } else {
    const targets = readTargets();
    rolloutStarted = true;
    const backups = targets.map((target) => {
      const [previous, backup] = hostCommand(target, "backup", sha).split("\n");
      if (!shaPattern.test(previous ?? "") || !backup) throw new Error(`${target.role} did not report a rollback SHA and backup`);
      console.log(`${target.role} rollback SHA ${previous}, SQLite backup ${backup}`);
      return { target, previous };
    });
    for (const { target, previous } of backups) {
      const status = hostCommand(target, "deploy", sha, previous);
      console.log(`${target.role} deployed ${sha}\n${status}`);
    }
  }
} catch (error) {
  console.error(`${rolloutStarted ? "Promotion stopped" : "Promotion refused"} for ${sha ?? "unresolved SHA"}: ${error.message}`);
  process.exitCode = 1;
}
