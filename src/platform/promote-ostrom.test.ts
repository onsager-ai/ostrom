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
const ci = { id: 10, file: "ci.yml", job: "check" };
const pwa = { id: 20, file: "pwa-gate.yml", job: "pwa-gate" };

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
  // Fetch against disposable refs while exercising the real origin check and all Git operations.
  writeFileSync(join(bin, "git"), `#!/bin/sh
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
  };
  const workflow = ({ id, file }: typeof ci, overrides: object = {}) => ({
    id, path: `.github/workflows/${file}`, head_sha: candidate, event: "push", head_branch: "main",
    run_number: 1, run_attempt: 2, status: "completed", conclusion: "success", html_url: `${runsUrl}/${id}`,
    ...overrides,
  });
  const job = ({ id, job }: typeof ci, overrides: object = {}) => ({
    name: job, head_sha: candidate, status: "completed", conclusion: "success", html_url: `${runsUrl}/${id}/job/${id}0`,
    ...overrides,
  });

  function run({ ciRuns = [workflow(ci)], pwaRuns = [workflow(pwa)], ciJobs = [job(ci)], pwaJobs = [job(pwa)],
    dryRun = false, explicitSha = true } = {}) {
    const base = "repos/onsager-ai/ostrom/actions";
    const responses = {
      [`${base}/workflows/ci.yml/runs`]: [{ workflow_runs: ciRuns }],
      [`${base}/workflows/pwa-gate.yml/runs`]: [{ workflow_runs: [] }, { workflow_runs: pwaRuns }],
      [`${base}/runs/10/attempts/2/jobs`]: [{ jobs: ciJobs }],
      [`${base}/runs/20/attempts/2/jobs`]: [{ jobs: pwaJobs }],
    };
    const args = ["--target-dir", checkout, "--db-path", database, "--restart-cmd", restart];
    if (explicitSha) args.push("--sha", candidate);
    if (dryRun) args.push("--dry-run");
    writeFileSync(requests, "");
    return spawnSync(process.execPath, [entry, ...args], {
      encoding: "utf8", env: { ...environment, FIXTURE_RESPONSES: JSON.stringify(responses) },
    });
  }

  const runHost = (mode: string, expectedHead: string) => spawnSync("bash", [
    hostScript, mode, expectedHead, candidate, checkout, database, restart,
  ], { encoding: "utf8", env: environment });
  const backups = () => readdirSync(dir).filter((name) => name.endsWith(".bak"));
  return { dbPath: database, dir, checkout, remote, git, previous, candidate, head, marker, blockRestart,
    npmMarker, requests, workflow, job, run, runHost, backups };
}

function refuseBeforeBackup(target: ReturnType<typeof fixture>, result: ReturnType<typeof target.run>, reason: RegExp) {
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, reason);
  assert.equal(target.head(), target.previous);
  assert.equal(existsSync(target.marker), false);
  assert.deepEqual(target.backups(), []);
}

test("promotion requires a push-to-main workflow on the exact SHA for both jobs", (t) => {
  const target = fixture(t);
  for (const overrides of [
    { event: "pull_request" }, { head_branch: "feature" }, { head_sha: target.previous }, { path: ".github/workflows/other.yml" },
  ]) {
    refuseBeforeBackup(target, target.run({ ciRuns: [target.workflow(ci, overrides)] }), /ci \/ check: missing push-to-main run/);
    refuseBeforeBackup(target, target.run({ pwaRuns: [target.workflow(pwa, overrides)] }), /pwa-gate: missing push-to-main run/);
  }
});

test("a failing main-push PWA flow refuses the rollout even when a newer PR run passed", (t) => {
  const target = fixture(t);
  const result = target.run({
    pwaRuns: [target.workflow(pwa, { event: "pull_request", run_number: 3 }),
      target.workflow(pwa, { conclusion: "failure", run_number: 2 })],
    pwaJobs: [target.job(pwa, { conclusion: "failure" })],
  });
  refuseBeforeBackup(target, result, /PWA Release Gate \/ pwa-gate: job status=completed conclusion=failure.*\/runs\/20\/job\/200/);
  assert.match(result.stdout, /ci \/ check: status=completed conclusion=success/);
  assert.doesNotMatch(result.stderr, /missing push-to-main/);
});

test("workflow and job status must both be completed and successful on the current attempt", (t) => {
  const target = fixture(t);
  for (const status of ["queued", "in_progress"]) {
    refuseBeforeBackup(target, target.run({
      pwaRuns: [target.workflow(pwa, { run_number: 2, status, conclusion: null }), target.workflow(pwa)],
    }), new RegExp(`pwa-gate: workflow status=${status} conclusion=null.*?/runs/20`));
  }
  for (const conclusion of ["failure", "skipped", "neutral", "cancelled", "timed_out"]) {
    refuseBeforeBackup(target, target.run({ ciJobs: [target.job(ci, { conclusion })] }),
      new RegExp(`ci / check: job status=completed conclusion=${conclusion}.*?/runs/10/job/100`));
  }
  refuseBeforeBackup(target, target.run({ ciRuns: [target.workflow(ci, { conclusion: "failure" })] }),
    /ci \/ check: workflow status=completed conclusion=failure/);
});

test("promotion refuses missing, ambiguous and stale jobs", (t) => {
  const target = fixture(t);
  for (const pwaJobs of [[], [target.job(pwa, { head_sha: target.previous })]]) {
    refuseBeforeBackup(target, target.run({ pwaJobs }), /pwa-gate: missing job on the exact SHA/);
  }
  refuseBeforeBackup(target, target.run({ pwaJobs: [target.job(pwa), target.job(pwa)] }),
    /pwa-gate: multiple jobs on the exact SHA/);
});

test("dry-run resolves main and checks the exact run attempts without changing the checkout", (t) => {
  const target = fixture(t);
  const result = target.run({ dryRun: true, explicitSha: false });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`Dry run passed for ${target.candidate}`));
  const requested = readFileSync(target.requests, "utf8");
  assert.match(requested, /\/git\/ref\/heads\/main/);
  for (const { file, id } of [ci, pwa]) {
    assert.ok(requested.includes(`/workflows/${file}/runs?branch=main&event=push&head_sha=${target.candidate}&`));
    assert.ok(requested.includes(`/runs/${id}/attempts/2/jobs?`));
  }
  assert.equal(target.head(), target.previous);
  assert.equal(existsSync(target.marker), false);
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
