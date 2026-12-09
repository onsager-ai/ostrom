import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

const blockedIdentifierDigests = new Set([
  "63475b0664946b7e837c0e08cccb1145a45230d5caf2f119288c6cec70702bf7",
  "def213051280580e752ae5f642c416f3fa9ea7e26a5b439a6435c8051f299de4",
  "6ec6ef8fa0a5024e7073a5e42a54cd32ed9e5f59f1269ade20582030c49e65fd",
  "f79716929d2ba49e070a78310a04091c1f1d40ebdfda82e3111869dd9ef917de",
  "204f5e76d58e8db485cbd18b3ceaf09b7e7cd9b46b2a72b5030dbc77444610a1",
  "677ba2531dcde64c2c9ebde20878b445ab67e36b8f63caf0c574632cebd3c864",
]);

const summaries = {
  "wb-msg-id": "matched message ID",
  "instance-id": "matched instance ID",
  "blocked-identifier": "matched blocked identifier digest",
};

export function scanLine(line, identifierDigests = blockedIdentifierDigests) {
  const rules = [];
  if (/(?<![0-9a-f:])[0-9a-f]{8}:[0-9]+(?![0-9a-f:])/i.test(line)) {
    rules.push("wb-msg-id");
  }
  if (/\b(?:goal|chk)_[0-9a-f]{8,}\b/i.test(line)) {
    rules.push("instance-id");
  }
  for (const [token, stem] of line.toLowerCase().matchAll(/\b([a-z][a-z0-9]*(?:-[a-z0-9]+)+)(?:\.md)?\b/g)) {
    const candidates = token === stem ? [token] : [token, stem];
    if (candidates.some((candidate) => identifierDigests.has(createHash("sha256").update(candidate).digest("hex")))) {
      rules.push("blocked-identifier");
      break;
    }
  }
  return rules;
}

export function* addedLines(diff) {
  let lineNumber;
  for (const line of diff.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      lineNumber = Number(hunk[1]);
    } else if (line.startsWith("diff --git ")) {
      lineNumber = undefined;
    } else if (lineNumber !== undefined) {
      if (line.startsWith("+")) yield { lineNumber, text: line.slice(1) };
      if (line.startsWith("+") || line.startsWith(" ")) lineNumber++;
    }
  }
}

function git(args, cwd, errorMessage) {
  const result = spawnSync("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(errorMessage);
  return result.stdout;
}

function prCheckoutBase(prHead, mergeSha) {
  const [checkout, base, head, extraParent] = git(["rev-list", "--parents", "-n", "1", "HEAD"], undefined,
    "cannot read pull request checkout parents").toString().trim().split(" ");
  if (checkout !== mergeSha) throw new Error("checkout does not match the GitHub Actions merge SHA");
  if (!base || !head || extraParent) throw new Error("expected a two-parent pull request merge checkout");
  if (head !== prHead) throw new Error("merge checkout second parent does not match the pull request head");
  git(["rev-parse", "--verify", `${head}^{commit}`], undefined, "missing pull request head commit in checkout");
  git(["rev-parse", "--verify", `${base}^{commit}`], undefined, "missing merge checkout first parent commit");
  return base;
}

function scanRepository(base) {
  const root = git(["rev-parse", "--show-toplevel"], undefined, "cannot find repository root")
    .toString().trimEnd();
  let found = false;
  function scan(file, lineNumber, line) {
    for (const rule of scanLine(line)) {
      const path = scanLine(file).length ? "<redacted path>" : file;
      console.error(`${path}:${lineNumber}: ${rule} (${summaries[rule]})`);
      found = true;
    }
  }

  const tracked = git(["ls-files", "-z"], root, "cannot list tracked files");
  for (const file of tracked.toString().split("\0").filter(Boolean)) {
    const path = join(root, file);
    const stat = lstatSync(path);
    if (!stat.isFile() && !stat.isSymbolicLink()) continue;
    const content = stat.isSymbolicLink() ? Buffer.from(readlinkSync(path)) : readFileSync(path);
    content.toString().split("\n").forEach((line, index) => scan(file, index + 1, line));
  }

  if (base) {
    const diffArgs = [
      "--literal-pathspecs", "diff", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv",
      "--ignore-submodules=all", "--diff-filter=ACMT",
    ];
    const changed = git([...diffArgs, "--name-only", "-z", base, "HEAD", "--"], root,
      "cannot compare the base commit with HEAD");
    for (const file of changed.toString().split("\0").filter(Boolean)) {
      const content = git(["cat-file", "blob", `HEAD:${file}`], root, "cannot read a changed file");
      if (content.includes(0)) continue;
      const diff = git([...diffArgs, "--text", "-U0", base, "HEAD", "--", file], root,
        "cannot read a changed file's diff");
      for (const { lineNumber, text } of addedLines(diff.toString())) {
        scan(file, lineNumber, text);
      }
    }
  }
  return found ? 1 : 0;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const base = args.length === 0 ? process.env.PUBLIC_LEAK_BASE_SHA : args[1];
  const mode = process.env.PUBLIC_LEAK_MODE ?? "enforce";
  const isPr = process.env.GITHUB_EVENT_NAME === "pull_request";
  const useMergeCheckout = args.length === 0 && isPr && process.env.PUBLIC_LEAK_PR_MERGE_CHECKOUT === "true";
  if (mode !== "report-only" && mode !== "enforce") {
    console.error("Public leak check: mode must be report-only or enforce");
    process.exitCode = 2;
  } else if ((args.length !== 0 && (args.length !== 2 || args[0] !== "--base" || !base)) ||
      (base && !/^[0-9a-f]{7,64}$/i.test(base))) {
    console.error("Usage: node scripts/check-public-leaks.mjs [--base <sha>]");
    process.exitCode = 2;
  } else if (!base && isPr && !useMergeCheckout) {
    console.error("Public leak check: missing base commit for pull request");
    process.exitCode = 2;
  } else {
    try {
      const scanBase = useMergeCheckout
        ? prCheckoutBase(process.env.PUBLIC_LEAK_PR_HEAD_SHA, process.env.GITHUB_SHA)
        : base;
      const findings = scanRepository(scanBase);
      process.exitCode = mode === "report-only" ? 0 : findings;
    } catch (error) {
      const message = error.code ? "cannot read a tracked file" : error.message;
      console.error(`Public leak check: ${message}`);
      process.exitCode = 2;
    }
  }
}
