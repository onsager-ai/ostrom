import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
// @ts-expect-error The dependency-free scanner is a JavaScript CLI.
import { addedLines, scanLine } from "../../scripts/check-public-leaks.mjs";

const messageId = ["deadbeef", "42"].join(":");
const goalId = "goal_" + "0123456789ab";
const checkpointId = "chk_" + "abcdef012345";
const host = "example-node-9";
const policy = "example-runbook.md";
const identifierDigests = new Set([host, policy].map((value) => createHash("sha256").update(value).digest("hex")));
const root = join(import.meta.dirname, "../..");
const scanner = join(root, "scripts/check-public-leaks.mjs");
const env = { ...process.env, PUBLIC_LEAK_BASE_SHA: "", PUBLIC_LEAK_MODE: "enforce", GITHUB_EVENT_NAME: "" };

test("recognizes message IDs, instance IDs and blocked identifiers regardless of case", () => {
  for (const [value, rule] of [
    [messageId, "wb-msg-id"],
    [goalId, "instance-id"],
    [checkpointId, "instance-id"],
    [host, "blocked-identifier"],
    [`${host}.md`, "blocked-identifier"],
    [policy, "blocked-identifier"],
  ] as const) {
    assert.deepEqual(scanLine(`See ${value}.`, identifierDigests), [rule]);
    assert.deepEqual(scanLine(`See ${value.toUpperCase()}.`, identifierDigests), [rule]);
  }
});

test("ignores capability names, timestamps, IPv6, commit hashes, URLs and ordinary words", () => {
  for (const line of [
    "goal_get goal_set goal_audit",
    "2026-12-07T01:05:00Z",
    "2001:db8::1",
    "deadbeef".repeat(5) + ":42",
    "https://example.com:8080",
    "read-only pwa-gate example-node-90",
    "example-runbook example-runbook.mdx",
  ]) {
    assert.deepEqual(scanLine(line, identifierDigests), [], line);
  }
});

test("reads only added lines and keeps their line numbers within a hunk", () => {
  const diff = [
    "diff --git a/sample.test.ts b/sample.test.ts",
    "--- a/sample.test.ts",
    "+++ b/sample.test.ts",
    "@@ -3,3 +3,3 @@",
    `-${goalId}`,
    ` ${checkpointId}`,
    `++++ ${messageId}`,
    " context",
  ].join("\n");

  assert.deepEqual([...addedLines(diff)], [{ lineNumber: 4, text: `+++ ${messageId}` }]);
});

test("checks all tracked files and added lines against the base", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "public-leaks-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "-q");
  mkdirSync(join(cwd, "src"));
  const testFile = join(cwd, "src", "sample.test.ts");
  const fixtureFile = join(cwd, "src", "sample.fixture.ts");
  const rootFile = join(cwd, "sample.txt");
  const binaryFile = join(cwd, "sample.bin");
  writeFileSync(testFile, `${goalId}\n${checkpointId}\n`);
  writeFileSync(fixtureFile, `${messageId}\n`);
  writeFileSync(rootFile, `${goalId}\n`);
  git("add", ".");
  git("-c", "user.name=Example", "-c", "user.email=test@example.com", "commit", "-qm", "Base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(testFile, `${checkpointId}\n+++ ${messageId}\n`);
  writeFileSync(binaryFile, `\0${goalId}\n`);
  git("add", ".");
  git("-c", "user.name=Example", "-c", "user.email=test@example.com", "commit", "-qm", "Change");

  const fullScan = spawnSync(process.execPath, [scanner], { cwd, encoding: "utf8", env });
  assert.equal(fullScan.status, 1, fullScan.stderr);
  assert.equal(fullScan.stderr, [
    "sample.bin:1: instance-id (matched instance ID)",
    "sample.txt:1: instance-id (matched instance ID)",
    "src/sample.fixture.ts:1: wb-msg-id (matched message ID)",
    "src/sample.test.ts:1: instance-id (matched instance ID)",
    "src/sample.test.ts:2: wb-msg-id (matched message ID)",
    "",
  ].join("\n"));
  assert.equal(fullScan.stdout, "");

  const reportOptions = { cwd, encoding: "utf8" as const, env: { ...env, PUBLIC_LEAK_MODE: "report-only" } };
  const report = spawnSync(process.execPath, [scanner], reportOptions);
  assert.equal(report.status, 0, report.stderr);
  assert.equal(report.stderr, fullScan.stderr);

  const missingBase = "f".repeat(40);
  for (const options of [{ cwd, encoding: "utf8" as const, env }, reportOptions]) {
    const failure = spawnSync(process.execPath, [scanner, "--base", missingBase], options);
    assert.equal(failure.status, 2, failure.stderr);
    assert.match(failure.stderr, /Public leak check: cannot compare the base commit with HEAD/);
  }

  // Keep the working tree clean of identifiers to isolate the committed diff scan.
  for (const file of [testFile, fixtureFile, rootFile, binaryFile]) writeFileSync(file, "Example\n");
  const result = spawnSync(process.execPath, [scanner, "--base", base], { cwd, encoding: "utf8", env });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr, "src/sample.test.ts:2: wb-msg-id (matched message ID)\n");
  assert.equal(result.stdout, "");
});

test("checks a shallow PR merge against its verified first parent when the event base is absent", (t) => {
  const source = mkdtempSync(join(tmpdir(), "public-leaks-pr-"));
  t.after(() => rmSync(source, { recursive: true, force: true }));
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-c", "user.name=Example", "-c", "user.email=test@example.com", ...args],
      { cwd: source, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "-qb", "main");
  git("commit", "--allow-empty", "-qm", "Event base");
  const eventBase = git("rev-parse", "HEAD");
  git("switch", "-qc", "feature");
  writeFileSync(join(source, "sample.txt"), `${messageId}\n`);
  git("add", "sample.txt");
  git("commit", "-qm", "Feature adds an identifier");
  const head = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  git("commit", "--allow-empty", "-qm", "Advance the base");
  const actualBase = git("rev-parse", "HEAD");
  git("merge", "--no-ff", "-qm", "Merge feature", "feature");
  const merge = git("rev-parse", "HEAD");
  const cwd = join(source, "checkout");
  git("clone", "--quiet", "--depth=2", pathToFileURL(source).href, cwd);
  assert.equal(git("-C", cwd, "rev-parse", "--is-shallow-repository"), "true");

  // Isolate the committed diff from the working tree scan.
  writeFileSync(join(cwd, "sample.txt"), "Example\n");
  const run = (mergeCheckout: string, prHead: string, mergeSha = merge) => spawnSync(process.execPath, [scanner], {
    cwd, encoding: "utf8", env: {
      ...env,
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_SHA: mergeSha,
      PUBLIC_LEAK_BASE_SHA: eventBase,
      PUBLIC_LEAK_PR_MERGE_CHECKOUT: mergeCheckout,
      PUBLIC_LEAK_PR_HEAD_SHA: prHead,
    },
  });
  const legacy = run("false", head);
  assert.equal(legacy.status, 2, legacy.stderr);
  assert.match(legacy.stderr, /cannot compare the base commit with HEAD/);

  const result = run("true", head);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr, "sample.txt:1: wb-msg-id (matched message ID)\n");

  for (const wrongHead of [actualBase, ""]) {
    const failure = run("true", wrongHead);
    assert.equal(failure.status, 2, failure.stderr);
    assert.match(failure.stderr, /second parent does not match the pull request head/);
  }

  const missingSha = run("true", head, "");
  assert.equal(missingSha.status, 2, missingSha.stderr);
  assert.match(missingSha.stderr, /checkout does not match the GitHub Actions merge SHA/);

  const otherBase = git("-C", cwd, "commit-tree", `${actualBase}^{tree}`, "-p", actualBase, "-m", "Different base");
  const otherMerge = git("-C", cwd, "commit-tree", `${merge}^{tree}`, "-p", otherBase, "-p", head, "-m", "Unexpected merge");
  git("-C", cwd, "switch", "--discard-changes", "--detach", otherMerge);
  const wrongMerge = run("true", head);
  assert.equal(wrongMerge.status, 2, wrongMerge.stderr);
  assert.match(wrongMerge.stderr, /checkout does not match the GitHub Actions merge SHA/);

  git("-C", cwd, "switch", "--discard-changes", "--detach", head);
  const missingMerge = run("true", head, head);
  assert.equal(missingMerge.status, 2, missingMerge.stderr);
  assert.match(missingMerge.stderr, /expected a two-parent pull request merge checkout/);
});

test("accepts all tracked files in this repository", () => {
  const result = spawnSync(process.execPath, [scanner], { cwd: root, encoding: "utf8", env });
  assert.equal(result.status, 0, result.stderr);
});
