import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { readPlatformVersion, unknownVersion } from "./build.ts";

test("readPlatformVersion reports local git metadata and working-tree changes", () => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-version-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, stdio: "ignore" });
  try {
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    writeFileSync(join(directory, "tracked.txt"), "clean\n");
    git("add", "tracked.txt");
    git("commit", "-qm", "initial");
    const clean = readPlatformVersion(directory);
    assert.equal(clean.dirty, false);
    assert.equal(clean.shortSha, clean.sha?.slice(0, 7));
    assert.ok(clean.committedAt);

    writeFileSync(join(directory, "tracked.txt"), "changed\n");
    assert.equal(readPlatformVersion(directory).dirty, true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("readPlatformVersion returns unknown metadata outside a git checkout", () => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-version-empty-"));
  try {
    assert.deepEqual(readPlatformVersion(directory), unknownVersion);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
