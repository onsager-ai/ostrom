import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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
  for (const [file, name, jobName] of [
    ["ci.yml", "ci", "check"],
    ["pwa-gate.yml", "PWA Release Gate", "pwa-gate"],
  ]) {
    const label = `${name} / ${jobName}`;
    const query = `branch=main&event=push&head_sha=${sha}&per_page=100`;
    const workflow = github(`${base}/actions/workflows/${file}/runs?${query}`, "workflow_runs")
      .filter((run) => run.event === "push" && run.head_branch === "main" && run.head_sha === sha &&
        run.path === `.github/workflows/${file}`)
      .sort((a, b) => b.run_number - a.run_number)[0];
    if (!workflow) throw new Error(`${label}: missing push-to-main run for the exact SHA`);
    const workflowState = `status=${workflow.status} conclusion=${workflow.conclusion}`;
    if (workflow.status !== "completed") {
      throw new Error(`${label}: workflow ${workflowState} (${workflow.html_url})`);
    }

    // Use the latest attempt of this exact run. Other attempts and PR suites can have the same job name.
    const jobs = github(`${base}/actions/runs/${workflow.id}/attempts/${workflow.run_attempt}/jobs?per_page=100`, "jobs");
    const exact = jobs.filter((job) => job.name === jobName && job.head_sha === sha);
    if (exact.length !== 1) {
      const reason = exact.length ? "multiple jobs on the exact SHA" : "missing job on the exact SHA";
      throw new Error(`${label}: ${reason}, workflow ${workflowState} (${workflow.html_url})`);
    }
    const { status, conclusion, html_url: url } = exact[0];
    console.log(`${sha} ${label}: status=${status} conclusion=${conclusion}`);
    if (status !== "completed" || conclusion !== "success") {
      throw new Error(`${label}: job status=${status} conclusion=${conclusion} (${url ?? workflow.html_url})`);
    }
    if (workflow.conclusion !== "success") {
      throw new Error(`${label}: workflow ${workflowState} (${workflow.html_url})`);
    }
  }
}

const platformUnits = ["ostrom-platform.service", "ostrom-dashboard.service", "ostrom-status-mcp.service"];
const shellQuote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

function platformCommand(ssh, args) {
  const input = readFileSync(deployment);
  const bound = { input, encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] };
  if (!ssh) return execFileSync("bash", ["-s", "--", ...args], bound).trim();
  const command = "bash -s -- " + args.map(shellQuote).join(" ");
  return execFileSync("ssh", ["-o", "BatchMode=yes", "--", ssh, command], bound).trim();
}

function rollout(values, sha) {
  // An explicit disposable target defaults to local even if the operator has an SSH target set.
  const ssh = values["target-dir"] ? undefined : process.env.OSTROM_DEPLOY_SSH;
  if (ssh && !/^(?:[\w.-]+@)?[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(ssh)) throw new Error("Invalid OSTROM_DEPLOY_SSH");
  const units = values.units?.split(",") ?? platformUnits;
  if (units.some((unit) => !platformUnits.includes(unit))) throw new Error("--units must name Ostrom platform units");
  if (values["restart-cmd"] && (!values["target-dir"] || !values["db-path"] || !values["restart-cmd"].startsWith("/"))) {
    throw new Error("--restart-cmd requires a local --target-dir, --db-path and an absolute executable path");
  }

  const args = [sha, values["target-dir"] ?? "", values["db-path"] ?? "", values["restart-cmd"] ?? "", ...units];
  const [backup, previous] = platformCommand(ssh, ["backup", "", ...args]).split("\n");
  if (!shaPattern.test(previous ?? "") || !backup) throw new Error("Platform did not report the rollback SHA and SQLite backup");
  console.log(`Platform rollback SHA ${previous}, SQLite backup ${backup}`);
  const status = platformCommand(ssh, ["deploy", previous, ...args]);
  console.log(`Platform deployed ${sha}\n${status}`);

  const defaultCliDir = join(homedir(), ".local/share/ostrom/ostrom-cli");
  const cliDir = values["cli-dir"] ?? (!values["target-dir"] && existsSync(defaultCliDir) ? defaultCliDir : undefined);
  if (cliDir) {
    const status = platformCommand(undefined, ["cli", "", sha, cliDir, "", ""]);
    console.log(`CLI checkout updated to ${sha}\n${status}`);
  }
}

let sha;
let rolloutStarted = false;
try {
  const { values } = parseArgs({
    options: {
      sha: { type: "string" }, repo: { type: "string", default: repository }, "dry-run": { type: "boolean" },
      "target-dir": { type: "string" }, "db-path": { type: "string" }, units: { type: "string" },
      "restart-cmd": { type: "string" }, "cli-dir": { type: "string" },
    },
  });
  if (values.repo !== repository) throw new Error(`--repo must be ${repository}`);
  sha = values.sha?.toLowerCase() ?? github(`repos/${values.repo}/git/ref/heads/main`).object?.sha;
  if (!shaPattern.test(sha ?? "")) throw new Error("Expected a 40-hex Git commit SHA");
  verifyChecks(values.repo, sha);
  if (values["dry-run"]) {
    console.log(`Dry run passed for ${sha}`);
  } else {
    rolloutStarted = true;
    rollout(values, sha);
  }
} catch (error) {
  console.error(`${rolloutStarted ? "Promotion stopped" : "Promotion refused"} for ${sha ?? "unresolved SHA"}: ${error.message}`);
  process.exitCode = 1;
}
