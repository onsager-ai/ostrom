import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { latestPlatformSchemaVersion } from "./migrations.ts";
import { ProductCardStore } from "./product-card-store.ts";
import type { ProductCard } from "./product-card-types.ts";
import { PlatformStore } from "./store.ts";

const command = fileURLToPath(new URL("../../scripts/rollback-ostrom.mjs", import.meta.url));
const expectedOrigin = "https://github.com/onsager-ai/ostrom.git";

function readDatabase(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare("PRAGMA quick_check").get()?.["quick_check"], "ok");
    return db.prepare("SELECT value FROM marker").get()?.["value"];
  } finally {
    db.close();
  }
}

function writeDatabase(path: string, value: string) {
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS marker(value TEXT); DELETE FROM marker");
    db.prepare("INSERT INTO marker VALUES (?)").run(value);
  } finally {
    db.close();
  }
}

function fixture(t: TestContext, { schemaChange = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ostrom-rollback-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checkout = join(dir, "platform checkout");
  const cli = join(dir, "cli checkout");
  const remote = join(dir, "origin.git");
  const bin = join(dir, "bin");
  const database = join(dir, "platform.sqlite");
  const restart = join(bin, "restart service");
  const restarted = join(dir, "restarted");
  const failRestart = join(dir, "fail-restart");
  const systemCalls = join(dir, "systemctl.log");
  const healthCalls = join(dir, "curl.log");
  const systemPaths = join(dir, "system-paths.sh");
  const migrations = join(checkout, "src", "platform", "migrations.ts");
  mkdirSync(checkout);
  mkdirSync(join(checkout, "src", "platform"), { recursive: true });
  mkdirSync(bin);

  const gitBinary = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const gitAt = (cwd: string, ...args: string[]) => execFileSync(gitBinary, args, { cwd, env: gitEnv, encoding: "utf8" }).trim();
  const git = (...args: string[]) => gitAt(checkout, ...args);
  git("init", "--bare", "--initial-branch=main", remote);
  git("init", "--initial-branch=main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture");
  git("remote", "add", "origin", expectedOrigin);
  if (schemaChange) {
    writeFileSync(migrations, "export const migration = 'target';\n");
    git("add", "src/platform/migrations.ts");
  }
  git("commit", "--allow-empty", "-m", "known-good");
  const head = () => git("rev-parse", "HEAD");
  const target = head();
  if (schemaChange) {
    writeFileSync(migrations, "export const migration = 'current';\n");
    git("add", "src/platform/migrations.ts");
  }
  git("commit", "--allow-empty", "-m", "current-release");
  const current = head();
  git("push", remote, "HEAD:refs/heads/main");

  writeDatabase(database, "current state");
  writeFileSync(restart, `#!/bin/sh
printf 'restarted\\n' >> "$FIXTURE_RESTARTED"
test ! -e "$FIXTURE_FAIL_RESTART"
`, { mode: 0o700 });
  writeFileSync(join(bin, "git"), `#!/bin/sh
if [ "$1" = fetch ]; then
  exec "$FIXTURE_GIT" -c "url.file://$FIXTURE_REMOTE.insteadOf=${expectedOrigin}" "$@"
fi
exec "$FIXTURE_GIT" "$@"
`, { mode: 0o700 });
  writeFileSync(join(bin, "systemctl"), `#!/bin/sh
printf '%s\\n' "$*" >> "$FIXTURE_SYSTEM_CALLS"
test "$1" != --user || exit 1
if [ "$1" = show ]; then printf 'running\\n'; fi
`, { mode: 0o700 });
  writeFileSync(join(bin, "curl"), `#!/bin/sh
printf '%s\\n' "$*" >> "$FIXTURE_HEALTH_CALLS"
printf '200'
`, { mode: 0o700 });
  // Leave the real system paths untouched and fail if the script chooses different defaults.
  writeFileSync(systemPaths, `
cd() {
  [[ "$*" == "-- /opt/ostrom/current" ]] && builtin cd -- "$FIXTURE_CHECKOUT"
}
realpath() {
  [[ "$*" == "-e -- /var/lib/ostrom/platform.sqlite" ]] &&
    command realpath -e -- "$FIXTURE_DATABASE"
}
`);

  const env = {
    ...gitEnv, PATH: bin + delimiter + process.env.PATH, FIXTURE_GIT: gitBinary, FIXTURE_REMOTE: remote,
    OSTROM_DEPLOY_SSH: "disposable.invalid", FIXTURE_RESTARTED: restarted, FIXTURE_FAIL_RESTART: failRestart,
  };
  const run = (sha = target, ...options: string[]) => spawnSync(process.execPath, [
    command, "--sha", sha, "--target-dir", checkout, "--db-path", database, "--restart-cmd", restart, ...options,
  ], { encoding: "utf8", env });
  const runSystem = (...options: string[]) => spawnSync(process.execPath, [
    command, "--sha", target, "--service-mode", "system", ...options,
  ], { encoding: "utf8", env: {
    ...env, OSTROM_DEPLOY_SSH: undefined, BASH_ENV: systemPaths, FIXTURE_CHECKOUT: checkout, FIXTURE_DATABASE: database,
    FIXTURE_SYSTEM_CALLS: systemCalls, FIXTURE_HEALTH_CALLS: healthCalls,
  } });
  const snapshots = () => readdirSync(dir).filter((name) => name.endsWith(".bak")).map((name) => join(dir, name));
  function prepareCli() {
    git("clone", "--branch", "main", remote, cli);
    gitAt(cli, "remote", "set-url", "origin", expectedOrigin);
  }
  return { dir, checkout, cli, database, restarted, failRestart, target, current, head, git, gitAt, run, runSystem,
    systemCalls, healthCalls, snapshots, prepareCli };
}

test("rollback resets the platform and optional CLI and reports its elapsed time", (t) => {
  const { cli, database, gitAt, head, prepareCli, restarted, run, snapshots, target } = fixture(t);
  prepareCli();
  const result = run(target, "--cli-dir", cli);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(head(), target);
  assert.equal(gitAt(cli, "rev-parse", "HEAD"), target);
  assert(existsSync(restarted));
  assert.equal(readDatabase(database), "current state");
  const [snapshot] = snapshots();
  assert(snapshot);
  assert.equal(statSync(snapshot).mode & 0o777, 0o600);
  assert.equal(readDatabase(snapshot), "current state");
  assert.match(result.stdout, /Platform at [a-f0-9]{40}; health check passed/);
  const elapsed = /Elapsed (\d+\.\d{2}) seconds/.exec(result.stdout)?.[1];
  assert(elapsed !== undefined && Number(elapsed) <= 120, result.stdout);
});

test("rollback restores a checked backup and preserves previous safety snapshots on repeat", (t) => {
  const { current, database, dir, git, head, run, snapshots, target } = fixture(t);
  const backup = join(dir, "release's database.sqlite");
  writeDatabase(backup, "pre-release state");
  const first = run(target, "--backup", backup);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(head(), target);
  assert.equal(readDatabase(database), "pre-release state");
  assert.equal(statSync(database).mode & 0o777, 0o600);
  const [original] = snapshots();
  assert(original);

  git("reset", "--hard", current);
  writeDatabase(database, "state before retry");
  const retry = run(target, "--backup", backup);
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(snapshots().length, 2);
  assert.equal(readDatabase(original), "current state");
  const newer = snapshots().find((path) => path !== original);
  assert(newer);
  assert.equal(statSync(newer).mode & 0o777, 0o600);
  assert.equal(readDatabase(newer), "state before retry");
});

test("disposable system rollback replaces the database and keeps both copies private", (t) => {
  const { database, dir, head, restarted, run, snapshots, target } = fixture(t);
  const backup = join(dir, "pre-release.sqlite");
  writeDatabase(backup, "pre-release state");
  chmodSync(backup, 0o644);
  chmodSync(database, 0o644);
  const previous = statSync(database);

  const result = run(target, "--service-mode", "system", "--backup", backup);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(head(), target);
  assert(existsSync(restarted));
  assert.equal(readDatabase(database), "pre-release state");
  const restored = statSync(database);
  assert.notEqual(restored.ino, previous.ino);
  assert.equal(restored.mode & 0o777, 0o600);
  const [snapshot] = snapshots();
  assert(snapshot);
  assert.equal(readDatabase(snapshot), "current state");
  const safetyCopy = statSync(snapshot);
  assert.equal(safetyCopy.mode & 0o777, 0o600);
  assert.deepEqual([safetyCopy.uid, safetyCopy.gid], [restored.uid, restored.gid]);
  if (previous.uid !== 0) {
    assert.deepEqual([restored.uid, restored.gid], [previous.uid, previous.gid]);
  }
});

test("host restore applies database ownership and mode before atomic replacement", () => {
  const script = readFileSync(new URL("../../scripts/rollback-ostrom-host.sh", import.meta.url), "utf8");
  const restore = script.match(/python3 - "\$database" "\$staged_db" "\$service_mode" "\$snapshot" <<'PY'\n([\s\S]*?)\nos\.replace\(staged, database\)/)?.[1];
  assert(restore);
  assert.match(restore, /db_stat = database\.stat\(\)\nuid, gid = db_stat\.st_uid, db_stat\.st_gid/);
  assert.match(restore, /is_root = os\.geteuid\(\) == 0\nif service_mode == "system" and is_root and uid == 0:/);
  assert.match(restore, /pwd\.getpwnam\("ostrom"\)\n    except KeyError:\n        pass\n    else:\n        uid, gid = account\.pw_uid, account\.pw_gid/);
  assert.match(restore, /os\.chmod\(staged, 0o600\)/);
  assert.match(restore, /if is_root or \(uid, gid\) != \(staged_stat\.st_uid, staged_stat\.st_gid\):\n    os\.chown\(staged, uid, gid\)/);
  assert.match(restore, /if service_mode == "system" and is_root:\n    os\.chown\(snapshot, uid, gid\)/);
});

test("schema migration rollback requires a backup and preserves post-cutover state in its snapshot", (t) => {
  const { current, database, dir, head, restarted, run, snapshots, target } = fixture(t, { schemaChange: true });
  const refused = run();
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, new RegExp(`node scripts/rollback-ostrom\\.mjs --sha ${target} --backup /absolute/path/to/pre-release\\.bak`));
  assert.equal(head(), current);
  assert.equal(existsSync(restarted), false);
  assert.deepEqual(snapshots(), []);
  assert.equal(readDatabase(database), "current state");

  const backup = join(dir, "pre-release.bak");
  writeDatabase(backup, "pre-cutover state");
  const restored = run(target, "--backup", backup);
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(head(), target);
  assert.equal(readDatabase(database), "pre-cutover state");
  const [snapshot] = snapshots();
  assert(snapshot);
  assert.equal(readDatabase(snapshot), "current state");
  assert(restored.stdout.includes(`Restoring pre-cutover SQLite backup ${backup} (post-cutover writes preserved in ${snapshot})`));
});

test("a stopped schema 58 rollback retains Recent data when v57 writes and v58 returns", async (t) => {
  const { database, dir, head, runSystem, snapshots, systemCalls, target } = fixture(t, { schemaChange: true });
  const at = "2026-12-04T14:20:00.000Z";
  const store = PlatformStore.open(database, { now: () => at });
  const owner = store.upsertAgent({ id: "release-owner", externalRef: "release-thread", role: "manager",
    hostId: "example-host", connectorKind: "t3", label: "Release manager", status: "active" });
  const lane = store.createLane({ slug: "release", name: "Release Kit", ownerAgentId: owner.id });
  const checkpoint = store.addCheckpointAsOwner("release-thread", {
    kind: "shipped", summary: "Published reports", ownerLine: "Release Kit made reports easier to find.",
  });
  const mergeSha = "a".repeat(40);
  store.upsertGitHubMergedPrs([{ repository: "example/release", number: 1, mergedAt: at, mergeSha, title: "Publish reports" }]);
  store.rememberHostIncidents([{ id: "disk-alert", name: "DiskUsageCritical", host: "example-host", severity: "critical",
    summary: "Disk space is low", startsAt: at }], at);
  store.markRecentSeen("viewer", ["shipment"]);
  store.close();

  const prepared = join(dir, "schema-57.sqlite");
  const source = new DatabaseSync(database);
  const productId = "release-kit";
  let product: ProductCard;
  try {
    product = new ProductCardStore(source, () => at).set({
      id: productId, summary: "Release reports", ownerLaneId: lane.id, interfaces: [], users: ["owner"],
      links: { repo: "example/release", docs: [] }, updatedBy: "fixture-writer",
    });
    // Model a stopped schema 58 source using a marker-only rollback from the current schema.
    source.exec("DELETE FROM platform_schema_version WHERE version > 58");
    await backup(source, prepared);
  } finally {
    source.close();
  }
  const copy = new DatabaseSync(prepared);
  const version = (db: DatabaseSync) => db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"];
  try {
    assert.equal(version(copy), 58);
    copy.exec("DELETE FROM platform_schema_version WHERE version = 58");
    assert.equal(version(copy), 57);
  } finally {
    copy.close();
  }

  const result = runSystem("--backup", prepared);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(head(), target);
  assert.match(readFileSync(systemCalls, "utf8"), /^stop ostrom-platform\.service .*$/m);
  const [snapshot] = snapshots();
  assert(snapshot);
  const safety = new DatabaseSync(snapshot, { readOnly: true });
  try {
    assert.equal(version(safety), 58);
  } finally {
    safety.close();
  }

  // Use the explicit insert and upsert column lists of the v57 writers.
  const old = new DatabaseSync(database);
  try {
    assert.equal(version(old), 57);
    assert.deepEqual(new ProductCardStore(old).get(productId), product);
    old.prepare("INSERT INTO lane_checkpoints (id, lane_id, kind, summary, evidence_json, ref_id, actor_thread, created_at)"
      + " VALUES ('v57-write', ?, 'shipped', 'Old writer', NULL, NULL, 'release-thread', ?)").run(lane.id, at);
    old.prepare("INSERT INTO github_merged_pr (pr_host, repository, number, merged_at, head_sha, base_ref, updated_at)"
      + " VALUES ('github.com', 'example/release', 1, ?, NULL, NULL, ?)"
      + " ON CONFLICT (pr_host, repository, number) DO UPDATE SET merged_at = excluded.merged_at,"
      + " head_sha = coalesce(excluded.head_sha, github_merged_pr.head_sha),"
      + " base_ref = coalesce(excluded.base_ref, github_merged_pr.base_ref), updated_at = excluded.updated_at").run(at, at);
  } finally {
    old.close();
  }

  const reopened = PlatformStore.open(database, { now: () => at });
  t.after(() => reopened.close());
  assert.equal(reopened.getCheckpoint(checkpoint.id)?.ownerLine, checkpoint.ownerLine);
  assert.equal(reopened.getCheckpoint("v57-write")?.ownerLine, null);
  assert.equal(reopened.getHostIncident("disk-alert")?.summary, "Disk space is low");
  assert.deepEqual(reopened.recentSeenKeys("viewer", ["shipment"]), new Set(["shipment"]));
  const reapplied = new DatabaseSync(database, { readOnly: true });
  try {
    assert.equal(reapplied.prepare("SELECT version FROM platform_schema_version WHERE version = 58").get()?.["version"], 58);
    assert.equal(version(reapplied), latestPlatformSchemaVersion);
    assert.deepEqual(new ProductCardStore(reapplied).get(productId), product);
    const merge = reapplied.prepare("SELECT merge_sha, title FROM github_merged_pr WHERE number = 1").get();
    assert.equal(merge?.["merge_sha"], mergeSha);
    assert.equal(merge?.["title"], "Publish reports");
    assert.deepEqual(reapplied.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    reapplied.close();
  }
});

test("system rollback requires a backup across schema changes and uses the system paths and units", (t) => {
  const { current, database, dir, head, runSystem, systemCalls, healthCalls, snapshots, target } =
    fixture(t, { schemaChange: true });
  const units = ["ostrom-platform.service", "ostrom-dashboard.service", "ostrom-status-mcp.service"];
  const preflight = units.map((unit) => `cat ${unit}`);
  const calls = () => readFileSync(systemCalls, "utf8").trim().split("\n");
  const refused = runSystem();
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /Rollback crosses changes .* --backup \/absolute\/path\/to\/pre-release\.bak/);
  assert.equal(head(), current);
  assert.equal(readDatabase(database), "current state");
  assert.deepEqual(snapshots(), []);
  assert.deepEqual(calls(), preflight);
  assert.equal(existsSync(healthCalls), false);

  const backup = join(dir, "pre-release.sqlite");
  writeDatabase(backup, "pre-cutover state");
  const restored = runSystem("--backup", backup);
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(head(), target);
  assert.equal(readDatabase(database), "pre-cutover state");
  const [snapshot] = snapshots();
  assert(snapshot);
  assert.equal(readDatabase(snapshot), "current state");
  assert.deepEqual(calls(), [
    ...preflight, ...preflight, `stop ${units.join(" ")}`, `start ${units.join(" ")}`,
    ...units.flatMap((unit) => [`is-active --quiet ${unit}`, `show -p SubState --value ${unit}`]),
  ]);
  assert.match(readFileSync(healthCalls, "utf8"), /--unix-socket \/run\/ostrom\/platform\.sock .* http:\/\/localhost\/v1\/health/);
});

test("rollback rejects an invalid service mode before changing the checkout", (t) => {
  const { current, head, run, snapshots, target } = fixture(t);
  const result = run(target, "--service-mode", "invalid");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /--service-mode must be user or system/);
  assert.equal(head(), current);
  assert.deepEqual(snapshots(), []);
});

test("rollback refuses a dirty checkout, wrong branch, and malformed, unknown or untrusted SHAs", (t) => {
  const { checkout, current, git, head, restarted, run, snapshots, target } = fixture(t);
  function refuses(result: ReturnType<typeof run>, reason: RegExp) {
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, reason);
    assert.equal(existsSync(restarted), false);
    assert.deepEqual(snapshots(), []);
  }
  const untracked = join(checkout, "untracked");
  writeFileSync(untracked, "keep me");
  refuses(run(), /checkout has local changes/);
  rmSync(untracked);
  git("switch", "-c", "other");
  refuses(run(), /must be on branch main/);
  git("commit", "--allow-empty", "-m", "untrusted");
  const untrusted = head();
  git("switch", "main");
  refuses(run("invalid"), /requires a 40-hex/);
  refuses(run("0".repeat(40)), /not a commit in origin\/main history/);
  refuses(run(untrusted), /not a commit in origin\/main history/);
  assert.equal(head(), current);
  assert.notEqual(head(), target);
});

test("corrupt backup fails before mutation and a failed restart returns nonzero after resetting", (t) => {
  const { current, database, dir, failRestart, head, restarted, run, snapshots, target } = fixture(t);
  const corrupt = join(dir, "corrupt.sqlite");
  writeFileSync(corrupt, "not a database");
  const invalid = run(target, "--backup", corrupt);
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.match(invalid.stderr, /SQLite .*failed/);
  assert.equal(head(), current);
  assert.equal(existsSync(restarted), false);
  assert.deepEqual(snapshots(), []);
  assert.equal(readDatabase(database), "current state");

  writeFileSync(failRestart, "");
  const failed = run();
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /restart or health check failed/);
  assert.doesNotMatch(failed.stdout, /health check passed/);
  assert.match(failed.stdout, /Elapsed \d+\.\d{2} seconds/);
  assert.equal(head(), target);
  assert.equal(snapshots().length, 1);
});
