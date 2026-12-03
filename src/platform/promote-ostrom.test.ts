import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const candidate = "a".repeat(40);
const previous = "b".repeat(40);
const entry = fileURLToPath(new URL("../../scripts/promote-ostrom.mjs", import.meta.url));
const workflow = { path: ".github/workflows/ci.yml", head_sha: candidate, check_suite_id: 7,
  run_number: 12, status: "completed", conclusion: "success" };
function green(name: "check" | "pwa-gate") {
  return { name, head_sha: candidate, status: "completed", conclusion: "success",
    app: { slug: "github-actions" }, check_suite: { id: 7 } };
}

function run(t: TestContext, checks: object[][], { dryRun = false, runStatus = workflow.status, explicitSha = true, local = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "promote-ostrom-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const deployed = join(dir, "deployed");
  const requests = join(dir, "requests");
  const database = join(dir, "fixture.sqlite");
  const restartScript = join(dir, "restart");
  const invocation = join(dir, "invocation");
  const checkoutHead = join(dir, "checkout-head");
  writeFileSync(database, "original database");
  writeFileSync(checkoutHead, previous);
  writeFileSync(restartScript, '#!/bin/sh\necho restarted >> "$FIXTURE_INVOCATION"\n', { mode: 0o700 });
  writeFileSync(requests, "");
  writeFileSync(join(dir, "gh"), `#!/usr/bin/env node
const fs = require("node:fs");
const [command, endpoint, ...flags] = process.argv.slice(2);
if (command !== "api" || !endpoint.startsWith("repos/onsager-ai/ostrom/")) process.exit(2);
fs.appendFileSync(process.env.FIXTURE_REQUESTS, endpoint + "\\n");
if (endpoint.endsWith("/git/ref/heads/main")) console.log(JSON.stringify({ object: { sha: "${candidate}" } }));
else if (!flags.includes("--paginate") || !flags.includes("--slurp")) process.exit(2);
else if (endpoint.includes("/actions/workflows/ci.yml/runs?head_sha=${candidate}&")) console.log(process.env.FIXTURE_RUNS);
else if (endpoint.includes("/commits/${candidate}/check-runs?")) console.log(process.env.FIXTURE_CHECKS);
else process.exit(2);
`, { mode: 0o700 });
  writeFileSync(join(dir, "ssh"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FIXTURE_DEPLOYED, args.slice(-2).join(" ") + "\\n");
if (args.at(-1).includes("'backup'")) console.log("/fixture/backup.sqlite\\n${previous}");
`, { mode: 0o700 });
  writeFileSync(deployed, "");
  // Any local rollout invocation is observable, even before its restart command runs.
  writeFileSync(join(dir, "bash"), '#!/bin/sh\necho local >> "$FIXTURE_DEPLOYED"\nexit 2\n', { mode: 0o700 });
  const args = ["--repo", "onsager-ai/ostrom"];
  if (local) args.push("--target-dir", dir, "--db-path", database, "--restart-cmd", restartScript);
  if (explicitSha) args.push("--sha", candidate);
  if (dryRun) args.push("--dry-run");
  const result = spawnSync(process.execPath, [entry, ...args], {
    encoding: "utf8",
    env: { ...process.env, PATH: dir + delimiter + process.env.PATH, OSTROM_DEPLOY_SSH: "platform.example.test", FIXTURE_INVOCATION: invocation,
      FIXTURE_DEPLOYED: deployed, FIXTURE_REQUESTS: requests,
      FIXTURE_RUNS: JSON.stringify([{ workflow_runs: [{ ...workflow, status: runStatus }] }]),
      FIXTURE_CHECKS: JSON.stringify(checks.map((check_runs) => ({ check_runs }))) },
  });
  return { ...result, deployed: readFileSync(deployed, "utf8"), requests: readFileSync(requests, "utf8"),
    head: readFileSync(checkoutHead, "utf8"), invocation: existsSync(invocation),
    backups: readdirSync(dir).filter((name) => name.endsWith(".bak")) };
}

test("promotion refuses incomplete and non-success check runs before any host command", (t) => {
  for (const status of ["queued", "in_progress"]) {
    const result = run(t, [[green("check"), { ...green("pwa-gate"), status, conclusion: null }]]);
    assert.equal(result.status, 1);
    assert.match(result.stdout, new RegExp(`ci / pwa-gate: status=${status} conclusion=null`));
    assert.equal(result.deployed, "");
  }
  for (const conclusion of ["failure", "skipped", "neutral", "cancelled", "timed_out"]) {
    const result = run(t, [[green("check"), { ...green("pwa-gate"), conclusion }]]);
    assert.equal(result.status, 1);
    assert.match(result.stdout, new RegExp(`ci / pwa-gate: status=completed conclusion=${conclusion}`));
    assert.match(result.stderr, new RegExp(`Promotion refused for ${candidate}.*requires completed/success`));
    assert.equal(result.deployed, "");
  }
});

test("missing, wrong-workflow and stale-SHA checks refuse promotion", (t) => {
  for (const [checks, reason] of [
    [[green("check")], /missing from the ci workflow suite/],
    [[green("check"), { ...green("pwa-gate"), check_suite: { id: 8 } }], /missing from the ci workflow suite/],
    [[green("check"), { ...green("pwa-gate"), head_sha: previous }], /stale check on/],
  ] as const) {
    const result = run(t, [[...checks]], { local: true });
    assert.equal(result.status, 1);
    assert.match(result.stderr, reason);
    assert.equal(result.deployed, "");
    assert.equal(result.head, previous);
    assert.equal(result.invocation, false);
    assert.deepEqual(result.backups, []);
  }
});

test("dry-run resolves the repository's main SHA and accepts its exact green checks across pages", (t) => {
  const result = run(t, [[green("check")], [green("pwa-gate")]], { dryRun: true, explicitSha: false });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`Dry run passed for ${candidate}`));
  assert.match(result.requests, new RegExp(`/git/ref/heads/main\\n.*head_sha=${candidate}.*\\n.*/commits/${candidate}/check-runs`));
  assert.equal(result.deployed, "");
});

test("a queued workflow rerun blocks old green checks", (t) => {
  const result = run(t, [[green("check"), green("pwa-gate")]], { runStatus: "queued" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ci workflow status=queued/);
  assert.equal(result.deployed, "");
});

test("green promotion requests a platform backup before sending the exact candidate to deploy", (t) => {
  const result = run(t, [[green("check"), green("pwa-gate")]]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.deployed.trim().split("\n").map((line) => line.split(" ").slice(0, 7)), [
    ["platform.example.test", "bash", "-s", "--", "'backup'", "''", `'${candidate}'`],
    ["platform.example.test", "bash", "-s", "--", "'deploy'", `'${previous}'`, `'${candidate}'`],
  ]);
  assert.match(result.deployed, /ostrom-platform[.]service.*ostrom-dashboard[.]service.*ostrom-status-mcp[.]service/);
  assert.match(result.stdout, new RegExp(`rollback SHA ${previous}`));
});
