import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../../scripts/promote-ostrom.mjs", import.meta.url));
const hostScript = fileURLToPath(new URL("../../scripts/promote-ostrom-host.sh", import.meta.url));
const repository = "https://github.com/onsager-ai/ostrom";
const runsUrl = repository + "/actions/runs";
const workflowId = 10;

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "promote-ostrom-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkout = join(dir, "checkout");
  const remote = join(dir, "origin.git");
  const bin = join(dir, "bin");
  const database = join(dir, "platform.sqlite");
  const restart = join(bin, "restart");
  const marker = join(dir, "restarts");
  const blockRestart = join(dir, "block-restart");
  const npmMarker = join(dir, "installs");
  const requests = join(dir, "requests");
  const systemCalls = join(dir, "systemctl.log");
  const systemPaths = join(dir, "system-paths.sh");
  mkdirSync(checkout);
  mkdirSync(bin);

  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const gitBinary = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const git = (...args: string[]) => execFileSync(gitBinary, args, { cwd: checkout, env, encoding: "utf8" }).trim();
  git("init", "--bare", "--initial-branch=main", remote);
  git("init", "--initial-branch=main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture");
  git("remote", "add", "origin", repository + ".git");
  git("commit", "--allow-empty", "-m", "previous");
  const head = () => git("rev-parse", "HEAD");
  const previous = head();
  git("commit", "--allow-empty", "-m", "candidate");
  const candidate = head();
  git("push", remote, "HEAD:refs/heads/main");
  git("reset", "--hard", previous);

  const db = new DatabaseSync(database);
  db.exec("CREATE TABLE marker (value TEXT); INSERT INTO marker VALUES ('prior')");
  db.close();

  writeFileSync(restart, `#!/bin/sh
printf 'restart\\n' >> "$FIXTURE_MARKER"
test ! -e "$FIXTURE_BLOCK_RESTART"
`, { mode: 0o700 });
  writeFileSync(join(bin, "npm"), '#!/bin/sh\nprintf "install\\n" >> "$FIXTURE_NPM_MARKER"\n', { mode: 0o700 });
  writeFileSync(join(bin, "systemctl"), `#!/bin/sh
printf '%s\\n' "$*" >> "$FIXTURE_SYSTEM_CALLS"
test "$1" != --user
`, { mode: 0o700 });
  // Map only the system defaults to the disposable fixture.
  writeFileSync(systemPaths, `
cd() {
  [[ "$1" == /opt/ostrom/current ]] && builtin cd -- "$FIXTURE_CHECKOUT"
}
python3() {
  [[ "$1" == - && "$2" == /var/lib/ostrom/platform.sqlite ]] &&
    command python3 - "$FIXTURE_DATABASE" "$3"
}
`);
  // Fetch against disposable refs while exercising the real origin check and all Git operations.
  writeFileSync(join(bin, "git"), `#!/bin/sh
if [ "$1" = -C ] && [ "$3" = rev-parse ] && [ "$4" = HEAD ] && [ "\${FIXTURE_DEPLOYED_HEAD+x}" = x ]; then
  printf '%s\\n' "$FIXTURE_DEPLOYED_HEAD"
  exit 0
fi
if [ "$1" = fetch ]; then
  exec "$FIXTURE_GIT" -c "url.file://$FIXTURE_REMOTE.insteadOf=${repository}.git" "$@"
fi
exec "$FIXTURE_GIT" "$@"
`, { mode: 0o700 });
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env node
const fs = require("node:fs");
const [command, endpoint, ...flags] = process.argv.slice(2);
if (command !== "api" || !endpoint.startsWith("repos/onsager-ai/ostrom/")) process.exit(2);
fs.appendFileSync(process.env.FIXTURE_REQUESTS, endpoint + "\\n");
if (endpoint.endsWith("/git/ref/heads/main")) {
  console.log(JSON.stringify({ object: { sha: process.env.FIXTURE_SHA } }));
} else if (endpoint.includes("/compare/")) {
  if (process.env.FIXTURE_COMPARE_ERROR) process.exit(2);
  console.log(process.env.FIXTURE_COMPARE_RESPONSE || JSON.stringify({ files: JSON.parse(process.env.FIXTURE_CHANGED_PATHS || "[]").map(filename => typeof filename === "string" ? ({ filename }) : filename) }));
} else {
  if (!flags.includes("--paginate") || !flags.includes("--slurp")) process.exit(2);
  const response = JSON.parse(process.env.FIXTURE_RESPONSES)[endpoint.split("?")[0]];
  if (!response) process.exit(2);
  console.log(JSON.stringify(response));
}
`, { mode: 0o700 });

  const environment = {
    ...env, PATH: bin + delimiter + process.env.PATH, FIXTURE_GIT: gitBinary, FIXTURE_REMOTE: remote,
    FIXTURE_MARKER: marker, FIXTURE_BLOCK_RESTART: blockRestart, FIXTURE_NPM_MARKER: npmMarker,
    FIXTURE_REQUESTS: requests, FIXTURE_SHA: candidate,
    FIXTURE_SYSTEM_CALLS: systemCalls, FIXTURE_CHECKOUT: checkout, FIXTURE_DATABASE: database,
  };
  const workflow = (overrides: object = {}) => ({
    id: workflowId, path: ".github/workflows/ci.yml", head_sha: candidate, event: "push", head_branch: "main",
    run_number: 1, run_attempt: 2, status: "completed", conclusion: "success", html_url: `${runsUrl}/${workflowId}`,
    ...overrides,
  });
  const job = (name: "check" | "pwa-gate", overrides: object = {}) => ({
    name, head_sha: candidate, status: "completed", conclusion: "success",
    html_url: `${runsUrl}/${workflowId}/job/${name === "check" ? 100 : 200}`,
    ...overrides,
  });

  function run({ ciRuns = [workflow()], ciJobs = [job("check"), job("pwa-gate")],
    dryRun = false, explicitSha = true, changedPaths = [], duhemPass, duhemPassPath, duhemPassRaw,
    compareResponse, compareError = false, targetDir = checkout, deploySsh, deployedHeadOutput, serviceMode } : { ciRuns?: object[]; ciJobs?: object[]; dryRun?: boolean;
      explicitSha?: boolean; changedPaths?: unknown[]; duhemPass?: unknown; duhemPassPath?: string;
      duhemPassRaw?: string; compareResponse?: string; compareError?: boolean; targetDir?: string | false;
      deploySsh?: string; deployedHeadOutput?: string; serviceMode?: string } = {}) {
    const base = "repos/onsager-ai/ostrom/actions";
    const responses = {
      [`${base}/workflows/ci.yml/runs`]: [{ workflow_runs: [] }, { workflow_runs: ciRuns }],
      [`${base}/runs/${workflowId}/attempts/2/jobs`]: [{ jobs: ciJobs }],
    };
    const args = targetDir === false ? [] : ["--target-dir", targetDir, "--db-path", database, "--restart-cmd", restart];
    if (serviceMode !== undefined) args.push("--service-mode", serviceMode);
    if (serviceMode === "system" && targetDir === false) args.push("--cli-dir", "");
    if (explicitSha) args.push("--sha", candidate);
    if (duhemPass !== undefined || duhemPassPath !== undefined || duhemPassRaw !== undefined) {
      const attestation = duhemPassPath !== undefined ? duhemPassPath : join(dir, "duhem-pass.json");
      if (duhemPassRaw !== undefined) writeFileSync(attestation, duhemPassRaw);
      else if (duhemPassPath === undefined) writeFileSync(attestation, JSON.stringify(duhemPass));
      args.push("--duhem-pass", attestation);
    }
    if (dryRun) args.push("--dry-run");
    writeFileSync(requests, "");
    return spawnSync(process.execPath, [entry, ...args], {
      encoding: "utf8", env: { ...environment, FIXTURE_RESPONSES: JSON.stringify(responses), FIXTURE_CHANGED_PATHS: JSON.stringify(changedPaths),
        FIXTURE_COMPARE_RESPONSE: compareResponse, FIXTURE_COMPARE_ERROR: compareError ? "1" : "",
        OSTROM_DEPLOY_SSH: deploySsh, FIXTURE_DEPLOYED_HEAD: deployedHeadOutput,
        BASH_ENV: serviceMode === "system" && targetDir === false ? systemPaths : undefined },
    });
  }

  const runHost = (mode: string, expectedHead: string) => spawnSync("bash", [
    hostScript, mode, expectedHead, candidate, checkout, database, restart,
  ], { encoding: "utf8", env: environment });
  const backups = () => readdirSync(dir).filter((name) => name.endsWith(".bak"));
  return { dbPath: database, dir, checkout, remote, git, previous, candidate, head, marker, blockRestart,
    npmMarker, requests, systemCalls, workflow, job, run, runHost, backups };
}

function refuseBeforeBackup(target: ReturnType<typeof fixture>, result: ReturnType<typeof target.run>, reason: RegExp) {
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, reason);
  assert.equal(target.head(), target.previous);
  assert.equal(existsSync(target.marker), false);
  assert.deepEqual(target.backups(), []);
}

function legacyPass(sha: string) {
  return {
    sha, verdict: "pass", reviewer: "duhem", messageId: "m1",
    legacySpend: {
      sha, verdict: "pass",
      crossover: { input: "synthetic-native-events", recordingSha256: "a".repeat(64),
        producerRevision: "b".repeat(40), producerSha256: "c".repeat(64) },
      historical: { input: "historical-spend-snapshot", recordingSha256: "d".repeat(64) },
    },
  };
}

test("system promotion uses the default checkout and database and restarts system units", (t) => {
  const target = fixture(t);
  const result = target.run({ targetDir: false, serviceMode: "system" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(target.head(), target.candidate);
  assert.equal(target.backups().length, 1);
  const calls = readFileSync(target.systemCalls, "utf8").trim().split("\n");
  const units = ["ostrom-platform.service", "ostrom-dashboard.service", "ostrom-status-mcp.service"];
  assert.deepEqual(calls, [
    ...units.map((unit) => `cat ${unit}`),
    `restart ${units.join(" ")}`,
    ...units.flatMap((unit) => [`is-active --quiet ${unit}`, `show ${unit} -p Id -p InvocationID`]),
  ]);
});

test("promotion rejects an invalid service mode before querying checks, including in a dry run", (t) => {
  const target = fixture(t);
  for (const dryRun of [false, true]) {
    refuseBeforeBackup(target, target.run({ serviceMode: "invalid", dryRun }), /--service-mode must be user or system/);
    assert.equal(readFileSync(target.requests, "utf8"), "");
  }
});

test("promotion requires a push-to-main workflow on the exact SHA for both jobs", (t) => {
  const target = fixture(t);
  for (const overrides of [
    { event: "pull_request" }, { head_branch: "feature" }, { head_sha: target.previous }, { path: ".github/workflows/other.yml" },
  ]) {
    refuseBeforeBackup(target, target.run({ ciRuns: [target.workflow(overrides)] }), /ci: missing push-to-main run/);
  }
});

test("a failing main-push PWA flow refuses the rollout even when a newer PR run passed", (t) => {
  const target = fixture(t);
  const result = target.run({
    ciRuns: [target.workflow({ event: "pull_request", run_number: 3 }),
      target.workflow({ conclusion: "failure", run_number: 2 })],
    ciJobs: [target.job("check"), target.job("pwa-gate", { conclusion: "failure" })],
  });
  refuseBeforeBackup(target, result, /ci \/ pwa-gate: job status=completed conclusion=failure.*\/runs\/10\/job\/200/);
  assert.match(result.stdout, /ci \/ check: status=completed conclusion=success/);
  assert.doesNotMatch(result.stderr, /missing push-to-main/);
});

test("workflow and job status must both be completed and successful on the current attempt", (t) => {
  const target = fixture(t);
  for (const status of ["queued", "in_progress"]) {
    refuseBeforeBackup(target, target.run({
      ciRuns: [target.workflow({ run_number: 2, status, conclusion: null }), target.workflow()],
    }), new RegExp(`ci: workflow status=${status} conclusion=null.*?/runs/10`));
  }
  for (const conclusion of ["failure", "skipped", "neutral", "cancelled", "timed_out"]) {
    refuseBeforeBackup(target, target.run({ ciJobs: [target.job("check", { conclusion })] }),
      new RegExp(`ci / check: job status=completed conclusion=${conclusion}.*?/runs/10/job/100`));
  }
  refuseBeforeBackup(target, target.run({ ciRuns: [target.workflow({ conclusion: "failure" })] }),
    /ci: workflow status=completed conclusion=failure/);
});

test("promotion refuses missing, ambiguous and stale jobs", (t) => {
  const target = fixture(t);
  for (const pwaJobs of [[], [target.job("pwa-gate", { head_sha: target.previous })]]) {
    refuseBeforeBackup(target, target.run({ ciJobs: [target.job("check"), ...pwaJobs] }), /pwa-gate: missing job on the exact SHA/);
  }
  refuseBeforeBackup(target, target.run({ ciJobs: [target.job("check"), target.job("pwa-gate"), target.job("pwa-gate")] }),
    /pwa-gate: multiple jobs on the exact SHA/);
});

test("dry-run resolves main and checks the exact run attempts without changing the checkout", (t) => {
  const target = fixture(t);
  const result = target.run({ dryRun: true, explicitSha: false });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`Dry run passed for ${target.candidate}`));
  const requested = readFileSync(target.requests, "utf8");
  assert.match(requested, /\/git\/ref\/heads\/main/);
  assert.ok(requested.includes(`/workflows/ci.yml/runs?branch=main&event=push&head_sha=${target.candidate}&`));
  assert.ok(requested.includes(`/runs/${workflowId}/attempts/2/jobs?`));
  assert.equal(target.head(), target.previous);
  assert.equal(existsSync(target.marker), false);
  assert.deepEqual(target.backups(), []);
});

test("Duhem UX gate refuses changed UI paths without an attestation", (t) => {
  const target = fixture(t);
  for (const changed of ["src/platform/dashboard-v2.html", "src/platform/pwa/sw.js"]) {
    const result = target.run({ changedPaths: [changed] });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /--duhem-pass <file> is required per the standing Duhem UX gate/);
    assert.equal(target.head(), target.previous);
    assert.equal(existsSync(target.marker), false);
    assert.deepEqual(target.backups(), []);
  }
});

test("Duhem UX gate validates candidate, verdict, reviewer and message id", (t) => {
  const target = fixture(t);
  for (const attestation of [
    { sha: target.previous, verdict: "pass", reviewer: "duhem", messageId: "m1" },
    { sha: target.candidate, verdict: "fail", reviewer: "duhem", messageId: "m1" },
    { sha: target.candidate, verdict: "pass", reviewer: "other", messageId: "m1" },
    { sha: target.candidate, verdict: "pass", reviewer: "duhem", messageId: " " },
    { sha: target.candidate, verdict: "pass", reviewer: "duhem" },
    { verdict: "pass", reviewer: "duhem", messageId: "m1" },
    { sha: 123, verdict: "pass", reviewer: "duhem", messageId: "m1" },
  ]) {
    const result = target.run({ changedPaths: ["apps/ios/App.swift"], duhemPass: attestation });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /--duhem-pass must attest/);
    assert.equal(target.head(), target.previous);
    assert.equal(existsSync(target.marker), false);
  }
});

test("Duhem pass file is required to be readable JSON and empty paths are not skipped", (t) => {
  const target = fixture(t);
  for (const args of [{ duhemPassRaw: "{" }, { duhemPassPath: join(target.dir, "missing.json") }, { duhemPassPath: "" }]) {
    const result = target.run(args);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Invalid --duhem-pass file/);
    assert.deepEqual(target.backups(), []);
  }
});

test("Duhem UX gate detects renamed files and fails closed for incomplete compare results", (t) => {
  const target = fixture(t);
  const pass = legacyPass(target.candidate);
  const renamed = target.run({ compareResponse: JSON.stringify({ files: [{ filename: "src/platform/router.ts", previous_filename: "apps/ios/App.swift" }] }) });
  assert.equal(renamed.status, 1, renamed.stderr);
  assert.match(renamed.stderr, /User-facing files changed/);
  for (const compareResponse of [JSON.stringify({}), JSON.stringify({ files: Array(300).fill({ filename: "x" }) })]) {
    const refused = target.run({ compareResponse });
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /Could not determine user-facing changes/);
    assert.deepEqual(target.backups(), []);
  }
  const compareFailure = target.run({ compareError: true });
  assert.equal(compareFailure.status, 1, compareFailure.stderr);
  assert.match(compareFailure.stderr, /--duhem-pass <file> is required/);
  const { legacySpend: _receipt, ...uxOnly } = pass;
  refuseBeforeBackup(target, target.run({ compareError: true, duhemPass: uxOnly }), /legacy spend replay pass/);
  assert.equal(target.run({ compareError: true, duhemPass: pass }).status, 0);
});

test("spend consumer changes require both historical and crossover evidence on the exact SHA", (t) => {
  const target = fixture(t);
  const changedPaths = ["src/platform/semon-spend-view.ts"];
  const pass = legacyPass(target.candidate);
  for (const legacySpend of [undefined, { ...pass.legacySpend, sha: target.previous },
    { ...pass.legacySpend, historical: pass.legacySpend.crossover }]) {
    refuseBeforeBackup(target, target.run({ changedPaths, duhemPass: { ...pass, legacySpend } }), /legacy spend replay pass/);
  }
  const result = target.run({ changedPaths, duhemPass: pass, dryRun: true });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Duhem legacy spend replay: pass attested/);
  assert.deepEqual(target.backups(), []);
});

test("invalid attestations are rejected on backend-only and dry-run paths", (t) => {
  const target = fixture(t);
  for (const options of [{ changedPaths: ["src/platform/router.ts"] }, { dryRun: true }]) {
    const result = target.run({ ...options, duhemPass: { sha: 5 } });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /--duhem-pass must attest/);
    assert.deepEqual(target.backups(), []);
  }
});

test("dry-run checks target diff and same-SHA rollout skips compare", (t) => {
  const target = fixture(t);
  const ui = target.run({ dryRun: true, changedPaths: ["src/platform/dashboard.html"] });
  assert.equal(ui.status, 1, ui.stderr);
  assert.match(ui.stderr, /User-facing files changed/);
  target.git("reset", "--hard", target.candidate);
  const same = target.run({ dryRun: true, duhemPass: { sha: target.candidate, verdict: "pass", reviewer: "duhem", messageId: "m1" } });
  assert.equal(same.status, 0, same.stderr);
  const requested = readFileSync(target.requests, "utf8");
  assert.equal(requested.includes("/compare/"), false);
  const deployed = target.run();
  assert.equal(deployed.status, 0, deployed.stderr);
  assert.match(deployed.stdout, /candidate is already deployed/);
  assert.equal(readFileSync(target.requests, "utf8").includes("/compare/"), false);
});

test("dry-run reports invalid SSH configuration directly", (t) => {
  const target = fixture(t);
  const result = target.run({ dryRun: true, targetDir: false, deploySsh: "bad host" });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Invalid OSTROM_DEPLOY_SSH/);
  assert.doesNotMatch(result.stderr, /--target-dir/);
  assert.deepEqual(target.backups(), []);
});

test("dry-run refuses empty and malformed deployed HEAD output before backup", (t) => {
  const target = fixture(t);
  for (const deployedHeadOutput of ["", "not-a-sha"]) {
    const result = target.run({ dryRun: true, deployedHeadOutput });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Promotion refused.*valid 40-hex HEAD SHA/);
    assert.deepEqual(target.backups(), []);
  }
});

test("Duhem UX gate accepts an exact pass and skips backend-only changes", (t) => {
  const target = fixture(t);
  const pass = { sha: target.candidate, verdict: "pass", reviewer: "duhem", messageId: "review-123" };
  const accepted = target.run({ changedPaths: ["src/platform/pwa/sw.js"], duhemPass: pass });
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /Duhem UX gate: pass attested/);

  const backendTarget = fixture(t);
  const backend = backendTarget.run({ changedPaths: ["src/platform/router.ts"] });
  assert.equal(backend.status, 0, backend.stderr);
  assert.match(backend.stdout, /Duhem UX gate: skipped \(no user-facing files changed\)/);
});

test("host head action reads the deployed SHA without creating a SQLite backup", (t) => {
  const target = fixture(t);
  const result = target.runHost("head", "");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), target.previous);
  assert.deepEqual(target.backups(), []);
});

test("promotion refuses a candidate outside origin/main and a diverged checkout", (t) => {
  const target = fixture(t);
  target.git("--git-dir", target.remote, "update-ref", "refs/heads/main", target.previous);
  refuseBeforeBackup(target, target.run(), /Candidate is not in origin\/main history/);
  target.git("--git-dir", target.remote, "update-ref", "refs/heads/main", target.candidate);
  target.git("commit", "--allow-empty", "-m", "diverged deployment");
  const diverged = target.head();
  const result = target.run();
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Candidate cannot fast-forward the deployment checkout/);
  assert.equal(target.head(), diverged);
  assert.equal(existsSync(target.marker), false);
  assert.deepEqual(target.backups(), []);
});

test("promotion refuses a dirty worktree or a detached checkout", (t) => {
  const target = fixture(t);
  const untracked = join(target.checkout, "untracked");
  writeFileSync(untracked, "keep");
  refuseBeforeBackup(target, target.run(), /Deployment checkout has local changes/);
  rmSync(untracked);
  target.git("switch", "--detach", target.previous);
  refuseBeforeBackup(target, target.run(), /Deployment checkout must be on branch main/);
});

test("deployment checks origin/main again after the backup", (t) => {
  const target = fixture(t);
  const backup = target.runHost("backup", "");
  assert.equal(backup.status, 0, backup.stderr);
  target.git("--git-dir", target.remote, "update-ref", "refs/heads/main", target.previous);
  const result = target.runHost("deploy", target.previous);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Candidate is not in origin\/main history/);
  assert.equal(target.head(), target.previous);
  assert.equal(existsSync(target.marker), false);
  assert.equal(target.backups().length, 1);
});

test("retry after a partial rollout fast-forwards main and preserves the verified original backup", (t) => {
  const target = fixture(t);
  writeFileSync(target.blockRestart, "");
  const first = target.run();
  assert.equal(first.status, 1, first.stderr);
  assert.match(first.stderr, /Promotion stopped/);
  assert.equal(target.head(), target.candidate);
  assert.equal(target.git("branch", "--show-current"), "main");
  assert.equal(readFileSync(target.marker, "utf8"), "restart\n");
  const prefix = `platform.sqlite.pre-${target.candidate.slice(0, 12)}`;
  const original = join(target.dir, prefix + ".bak");
  assert.deepEqual(target.backups(), [prefix + ".bak"]);
  const originalBytes = readFileSync(original);
  const originalStat = statSync(original);
  assert.equal(originalStat.mode & 0o777, 0o600);

  const db = new DatabaseSync(target.dbPath);
  db.exec("UPDATE marker SET value = 'partial rollout'");
  db.close();
  rmSync(target.blockRestart);
  const retry = target.run();
  assert.equal(retry.status, 0, retry.stderr);
  assert.match(retry.stderr, /Preserved original SQLite backup/);
  assert.equal(target.head(), target.candidate);
  assert.equal(target.git("branch", "--show-current"), "main");
  assert.equal(readFileSync(target.marker, "utf8"), "restart\nrestart\n");
  assert.equal(readFileSync(target.npmMarker, "utf8"), "install\n");
  assert.equal(target.backups().length, 2);
  assert.deepEqual(readFileSync(original), originalBytes);
  assert.equal(statSync(original).ino, originalStat.ino);
  const retryName = target.backups().find((name) => name.startsWith(prefix + ".retry-"));
  assert.ok(retryName);
  const retryBackup = join(target.dir, retryName);
  assert.equal(statSync(retryBackup).mode & 0o777, 0o600);
  const saved = new DatabaseSync(retryBackup, { readOnly: true });
  assert.equal(saved.prepare("SELECT value FROM marker").get()?.value, "partial rollout");
  saved.close();
});
