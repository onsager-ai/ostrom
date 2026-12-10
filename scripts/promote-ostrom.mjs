import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

const repository = "onsager-ai/ostrom";
const shaPattern = /^[a-f0-9]{40}$/;
const checksumPattern = /^[a-f0-9]{64}$/;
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
  const query = `branch=main&event=push&head_sha=${sha}&per_page=100`;
  const workflow = github(`${base}/actions/workflows/ci.yml/runs?${query}`, "workflow_runs")
    .filter((run) => run.event === "push" && run.head_branch === "main" && run.head_sha === sha &&
      run.path === ".github/workflows/ci.yml")
    .sort((a, b) => b.run_number - a.run_number)[0];
  if (!workflow) throw new Error("ci: missing push-to-main run for the exact SHA");
  const workflowState = `status=${workflow.status} conclusion=${workflow.conclusion}`;
  if (workflow.status !== "completed") {
    throw new Error(`ci: workflow ${workflowState} (${workflow.html_url})`);
  }

  // Use the latest attempt of this exact run. Other attempts and PR suites can have the same job name.
  const jobs = github(`${base}/actions/runs/${workflow.id}/attempts/${workflow.run_attempt}/jobs?per_page=100`, "jobs");
  for (const jobName of ["check", "pwa-gate"]) {
    const label = `ci / ${jobName}`;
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
  }
  if (workflow.conclusion !== "success") {
    throw new Error(`ci: workflow ${workflowState} (${workflow.html_url})`);
  }
}

const userFacingPath = (path) => path === "src/platform/dashboard.ts" ||
  path === "src/platform/dashboard-v2.html" || path === "src/platform/dashboard.html" ||
  path === "src/platform/dashboard-v2-source.ts" || path.startsWith("src/platform/dashboard-panels/") ||
  path.startsWith("src/platform/pwa/") || path.startsWith("apps/ios/");

const spendConsumerPath = (path) => /^src\/platform\/(?:api|cli|control-model-health|dashboard|digest(?:-cost-lines)?|ostrom-cli|semon-api|semon-spend-[\w-]+|spend-digest-cost|store|types)\.(?:ts|html)$/.test(path) ||
  path === "src/platform/dashboard-v2.html";

function validateDuhemPass(path, sha) {
  if (path === undefined) return;
  let attestation;
  try { attestation = JSON.parse(readFileSync(path, "utf8")); }
  catch (error) { throw new Error(`Invalid --duhem-pass file: ${error.message}`); }
  if (typeof attestation?.sha !== "string" || attestation.sha.toLowerCase() !== sha || attestation?.verdict !== "pass" ||
      attestation?.reviewer !== "duhem" || typeof attestation?.messageId !== "string" || !attestation.messageId.trim()) {
    throw new Error("--duhem-pass must attest verdict=pass, reviewer=duhem, a non-empty messageId, and the exact candidate SHA");
  }
  return attestation;
}

function requireLegacyReplay(attestation, sha) {
  const receipt = attestation?.legacySpend;
  if (receipt?.sha !== sha || receipt.verdict !== "pass" ||
      receipt.crossover?.input !== "synthetic-native-events" ||
      !checksumPattern.test(receipt.crossover.recordingSha256) ||
      !shaPattern.test(receipt.crossover.producerRevision) || !checksumPattern.test(receipt.crossover.producerSha256) ||
      receipt.historical?.input !== "historical-spend-snapshot" ||
      !checksumPattern.test(receipt.historical.recordingSha256) ||
      receipt.crossover.recordingSha256 === receipt.historical.recordingSha256) {
    throw new Error("An exact-SHA legacy spend replay pass with crossover and historical inputs is required in --duhem-pass");
  }
  console.log(`Duhem legacy spend replay: pass attested for ${sha}`);
}

function checkDuhemGate(repo, previous, sha, passPath) {
  const attestation = validateDuhemPass(passPath, sha);
  if (!shaPattern.test(previous)) throw new Error("Deployed host did not report a valid 40-hex HEAD SHA");
  if (previous === sha) {
    console.log("Duhem UX gate: skipped (candidate is already deployed)");
    return;
  }
  let files;
  try {
    const compare = github(`repos/${repo}/compare/${previous}...${sha}`);
    if (!Array.isArray(compare.files)) throw new Error("GitHub compare response has no files array");
    if (compare.files.length >= 300) throw new Error("GitHub compare response may have truncated file results");
    files = compare.files.flatMap((file) => [file.filename, file.previous_filename]).filter((path) => typeof path === "string");
  } catch (error) {
    if (!passPath) throw new Error(`Could not determine user-facing changes for ${previous}...${sha}: ${error.message}; --duhem-pass <file> is required per the standing Duhem UX gate`);
    requireLegacyReplay(attestation, sha);
    console.log(`Duhem UX gate: pass attested for ${sha}; diff unavailable (${error.message})`);
    return;
  }
  const uiFiles = files.filter(userFacingPath);
  if (uiFiles.length) {
    if (!passPath) throw new Error(`User-facing files changed (${uiFiles.join(", ")}); --duhem-pass <file> is required per the standing Duhem UX gate`);
    console.log(`Duhem UX gate: pass attested for ${sha} (${uiFiles.join(", ")})`);
  } else {
    console.log("Duhem UX gate: skipped (no user-facing files changed)");
  }
  if (files.some(spendConsumerPath)) requireLegacyReplay(attestation, sha);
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

function deployedHead(values, serviceMode) {
  const ssh = values["target-dir"] ? undefined : process.env.OSTROM_DEPLOY_SSH;
  if (ssh && !/^(?:[\w.-]+@)?[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(ssh)) throw new Error("Invalid OSTROM_DEPLOY_SSH");
  if (values["target-dir"]) {
    let head;
    try { head = execFileSync("git", ["-C", values["target-dir"], "rev-parse", "HEAD"], { encoding: "utf8" }).trim(); }
    catch { throw new Error("Could not determine deployed SHA from --target-dir"); }
    if (!shaPattern.test(head)) throw new Error("Deployed host did not report a valid 40-hex HEAD SHA");
    return head;
  }
  const head = platformCommand(ssh, ["head", "", "", "", "", "", serviceMode]);
  if (!shaPattern.test(head)) throw new Error("Deployed host did not report a valid 40-hex HEAD SHA");
  return head;
}

function rollout(values, sha, previous, serviceMode) {
  // An explicit disposable target defaults to local even if the operator has an SSH target set.
  const ssh = values["target-dir"] ? undefined : process.env.OSTROM_DEPLOY_SSH;
  if (ssh && !/^(?:[\w.-]+@)?[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(ssh)) throw new Error("Invalid OSTROM_DEPLOY_SSH");
  const units = values.units?.split(",") ?? platformUnits;
  if (units.some((unit) => !platformUnits.includes(unit))) throw new Error("--units must name Ostrom platform units");
  if (values["restart-cmd"] && (!values["target-dir"] || !values["db-path"] || !values["restart-cmd"].startsWith("/"))) {
    throw new Error("--restart-cmd requires a local --target-dir, --db-path and an absolute executable path");
  }

  const args = [sha, values["target-dir"] ?? "", values["db-path"] ?? "", values["restart-cmd"] ?? "", serviceMode, ...units];
  const [backup, backedUpPrevious] = platformCommand(ssh, ["backup", "", ...args]).split("\n");
  if (!shaPattern.test(backedUpPrevious ?? "") || !backup) throw new Error("Platform did not report the rollback SHA and SQLite backup");
  if (backedUpPrevious !== previous) {
    checkDuhemGate(repository, backedUpPrevious, sha, values["duhem-pass"]);
    previous = backedUpPrevious;
  }
  console.log(`Platform rollback SHA ${backedUpPrevious}, SQLite backup ${backup}`);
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
      "service-mode": { type: "string" },
      "duhem-pass": { type: "string" },
    },
  });
  if (values.repo !== repository) throw new Error(`--repo must be ${repository}`);
  const serviceMode = values["service-mode"] ?? process.env.OSTROM_SERVICE_MODE ?? "user";
  if (!["user", "system"].includes(serviceMode)) throw new Error("--service-mode must be user or system");
  sha = values.sha?.toLowerCase() ?? github(`repos/${values.repo}/git/ref/heads/main`).object?.sha;
  if (!shaPattern.test(sha ?? "")) throw new Error("Expected a 40-hex Git commit SHA");
  validateDuhemPass(values["duhem-pass"], sha);
  verifyChecks(values.repo, sha);
  if (values["dry-run"]) {
    let previous;
    if (values["target-dir"] || process.env.OSTROM_DEPLOY_SSH) {
      previous = deployedHead(values, serviceMode);
    }
    if (!previous) {
      if (values["duhem-pass"] !== undefined) console.log("Duhem UX gate: diff check deferred because the live SHA was not queried");
    } else checkDuhemGate(values.repo, previous, sha, values["duhem-pass"]);
    console.log(`Dry run passed for ${sha}`);
  } else {
    const previous = deployedHead(values, serviceMode);
    checkDuhemGate(values.repo, previous, sha, values["duhem-pass"]);
    rolloutStarted = true;
    rollout(values, sha, previous, serviceMode);
  }
} catch (error) {
  console.error(`${rolloutStarted ? "Promotion stopped" : "Promotion refused"} for ${sha ?? "unresolved SHA"}: ${error.message}`);
  process.exitCode = 1;
}
