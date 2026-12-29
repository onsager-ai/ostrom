import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

import { readCurrentStateAudit } from "../src/platform/current-state.ts";
import { createServerWritePolicyConfig, verifyDecisionOwner } from "../src/platform/m4-write-policy.ts";
import { readCurrentState } from "../src/platform/postgres/current-state.ts";
import { PlatformStore } from "../src/platform/store.ts";
import { importFixtureSnapshot, writeFixtureManifest } from "./postgres-snapshot-fixture.mjs";
import {
  inspectCaptureSource, installShadowCapture, projectionTables, pruneShadowChanges, retireShadowCapture, syncShadowProjection,
} from "./postgres-shadow-changes.mjs";
import { migratePostgresCurrentState } from "./migrate-postgres-inbox.mjs";
import { comparePostgresCurrentState, readPostgresCurrentState } from "./postgres-current-state.mjs";

const testDsn = process.env.TEST_DATABASE_URL;
const asOf = new Date("2026-12-21T12:00:00.000Z");
const cliPath = fileURLToPath(new URL("./postgres-current-state.mjs", import.meta.url));

function createSnapshot(path) {
  let clock = "2026-12-21T08:00:00.000Z";
  const store = PlatformStore.open(path, { now: () => clock });
  let audit;
  try {
    const lane = store.setLaneRoster("fixture-active", {
      name: "Synthetic active lane", ownerHost: "fixture-host", ownerEnvId: "fixture-env", ownerThreadId: "fixture-thread",
      priorityRank: 7, silentThresholdHours: 2.5,
    });
    const parked = store.createLane({ slug: "fixture-parked", name: "Synthetic parked lane", status: "paused" });
    store.upsertAgent({ id: "fixture-worker", hostId: "fixture-host", connectorKind: "t3", role: "worker",
      externalRef: "fixture-env/fixture-worker-thread", label: "Fixture worker", status: "idle",
      delegation: { parentRef: "fixture-env/fixture-thread", awaitedThreadIds: [] } });
    const run = { agentId: "fixture-worker", connectorKind: "t3", hostId: "fixture-host" };
    store.upsertRun({ ...run, id: "active-run", externalRunRef: "fixture-active-run", status: "waiting_input",
      failureCount: 3, waitingDetail: { source: "synthetic" } });
    store.upsertRun({ ...run, id: "completed-run", externalRunRef: "fixture-completed-run", status: "completed",
      completedAt: clock });
    store.addCheckpointAsOwner("fixture-thread", { kind: "status", summary: "Earlier status" });
    clock = "2026-12-21T11:00:00.000Z";
    store.addCheckpointAsOwner("fixture-thread", { kind: "status", summary: "Latest status",
      evidence: { generatedAt: "original synthetic value" } });
    const goal = store.setGoal({ laneId: lane.id, statement: "Synthetic follow-up", metricName: "count", metricTarget: 1 });
    const decision = { authority: "owner", category: "direction", urgency: "digest",
      recommendation: "Proceed with the fixture", requestedBy: "fixture-manager" };
    const approved = store.createDecision({ ...decision, title: "Synthetic lane decision", laneId: lane.id,
      followUpGoalId: goal.id });
    store.createDecision({ ...decision, title: "Synthetic global decision" });
    store.createDecision({ ...decision, title: "Synthetic expired decision", expiresAt: asOf.toISOString() });
    store.createDecision({ ...decision, title: "Synthetic parked decision", laneId: parked.id });
    const actor = { sub: "fixture-owner", email: "fixture-owner@example.test" };
    const owner = verifyDecisionOwner(actor, createServerWritePolicyConfig({ ownerSub: actor.sub, ownerEmails: [actor.email] }));
    const { confirmationToken } = store.issueOwnerDecisionChallenge(approved.id, "approve", owner);
    store.recordOwnerDecision(approved.id, "approve", owner, confirmationToken, null, "https://fixture.example.test",
      null, { deliveryPath: "inbox" });
    audit = readCurrentStateAudit(store, asOf);
  } finally {
    store.close();
  }

  const snapshot = new DatabaseSync(path);
  try {
    snapshot.exec("PRAGMA journal_mode = DELETE");
  } finally {
    snapshot.close();
  }
  chmodSync(path, 0o600);
  return audit;
}

function captureCommand(path, command, ...args) {
  return spawnSync(process.execPath, ["--no-warnings",
    fileURLToPath(new URL("./postgres-capture.mjs", import.meta.url)), command, "--source", path, ...args],
    { encoding: "utf8", timeout: 15000 });
}

function captureResult(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("operator binds capture to the inspected writer and observes replacements across restarts", t => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-operator-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "private.sqlite");
  const inspection = join(directory, "inspection.json");
  const run = (...args) => captureCommand(path, ...args);
  const inspect = () => writeFileSync(inspection, JSON.stringify(captureResult(run("inspect"))), { mode: 0o600 });
  const install = () => run("install", "--inspection", inspection);
  assert.equal(run("inspect").status, 1);
  assert.deepEqual(readdirSync(directory), []);
  createSnapshot(path);
  assert.equal(run("inspect").status, 1); // No journal mode conversion.
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.close();
  chmodSync(path, 0o644);
  assert.equal(run("inspect").status, 1);
  chmodSync(path, 0o600);
  assert.equal(run("inspect", "--source", path).status, 2);
  inspect();
  const copy = join(directory, "copy.sqlite");
  copyFileSync(path, copy);
  assert.equal(JSON.parse(captureCommand(copy, "install", "--inspection", inspection).stderr).reason, "source_changed");
  const writer = new DatabaseSync(path);
  writer.exec("UPDATE run SET failure_count = 6 WHERE id = 'active-run'");
  writer.close();
  assert.equal(JSON.parse(install().stderr).reason, "source_changed");
  inspect();
  const { epoch } = captureResult(install());
  assert.match(epoch, /^[A-F0-9]{32}$/);
  assert.equal(install().status, 1);
  const start = captureResult(run("status"));
  assert.equal(start.epoch, epoch);
  assert.equal(start.seq, 0);
  for (const id of ["first", "second"]) {
    const store = PlatformStore.open(path);
    try {
      assert.equal(store.db.prepare("PRAGMA recursive_triggers").get().recursive_triggers, 1);
      store.db.prepare(`INSERT OR REPLACE INTO lane
        (id, slug, name, status, priority_rank, created_at, updated_at)
        VALUES (?, 'replacement', 'Synthetic', 'active', 1, ?, ?)`).run(id, asOf.toISOString(), asOf.toISOString());
    } finally {
      store.close();
    }
  }
  const tip = captureResult(run("status"));
  assert.equal(tip.epoch, epoch);
  assert.equal(tip.cookie, start.cookie);
  assert.equal(tip.seq, 3); // Insert, displaced row deletion, insert.
  assert.equal(run("retire", "--epoch", "other").status, 1);
  assert.deepEqual(captureResult(run("status")), tip);
  assert.deepEqual(captureResult(run("retire", "--epoch", epoch)), { ok: true, retired: true });
  assert.equal(run("status").status, 1);
  const retired = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(retired.prepare("SELECT id FROM lane WHERE slug = 'replacement'").get().id, "second");
    assert.equal(retired.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name GLOB 'shadow_*'").get().n, 0);
  } finally {
    retired.close();
  }
});

test("offline capture timing uses a verified copy, leaves the original intact and rejects drift", t => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-timing-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "private.sqlite");
  createSnapshot(path);
  const manifest = writeFixtureManifest(path);
  const before = readFileSync(path);
  const run = () => spawnSync(process.execPath, ["--no-warnings",
    fileURLToPath(new URL("./rehearse-postgres-capture.mjs", import.meta.url)), "--snapshot", path, "--manifest", manifest],
    { env: { ...process.env, TMPDIR: directory }, encoding: "utf8", timeout: 15000 });
  const good = run();
  assert.equal(good.status, 0, good.stderr);
  const report = JSON.parse(good.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.snapshotSha256, JSON.parse(readFileSync(manifest)).files["platform-db"].sha256);
  assert.ok(report.installMs >= 0 && report.retireMs >= 0);
  assert.equal(report.syncByteLimit, 4 * 1024 * 1024);
  assert.ok(report.replacementBytes > 0 && report.replacementBytes < report.syncByteLimit);
  assert.equal(good.stdout.includes("fixture-active"), false);
  assert.ok(before.equals(readFileSync(path)));
  before[before.length - 1] ^= 1;
  writeFileSync(path, before);
  const bad = run();
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, "");
  assert.equal(bad.stderr.trim(), "Offline capture rehearsal failed");
  assert.deepEqual(readdirSync(directory).sort(), ["private.sqlite", "private.sqlite.manifest.json"]);
});

function openTestPostgres() {
  const url = new URL(testDsn);
  assert(["postgres:", "postgresql:"].includes(url.protocol));
  assert(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && url.pathname.length > 1 && !url.search && !url.hash,
    "TEST_DATABASE_URL must point to a disposable localhost database");
  return postgres(testDsn, { max: 1, onnotice: () => {} });
}

test("PostgreSQL shadow current-state read matches nonempty SQLite state and rejects drift", {
  skip: !testDsn && "TEST_DATABASE_URL is required for the disposable PostgreSQL fixture",
}, async (t) => {
  const sql = openTestPostgres();
  const directory = mkdtempSync(join(tmpdir(), "ostrom-current-state-"));
  const snapshotPath = join(directory, "snapshot # fixture.sqlite");
  const dsnPath = join(directory, "dsn");
  let imported = false;
  t.after(async () => {
    try {
      if (imported) await sql`DROP SCHEMA ostrom_shadow CASCADE`;
    } finally {
      await sql.end({ timeout: 5 });
      rmSync(directory, { recursive: true, force: true });
    }
  });

  const expected = createSnapshot(snapshotPath);
  const originalBytes = readFileSync(snapshotPath);
  writeFileSync(dsnPath, testDsn + "\n", { mode: 0o600 });
  const cli = () => spawnSync(process.execPath, ["--no-warnings", cliPath, "--snapshot", snapshotPath,
    "--dsn-file", dsnPath, "--as-of", asOf.toISOString()], { encoding: "utf8" });
  assert.equal(expected.activeLaneCount, 1);
  assert.equal(expected.activeRunCount, 1);
  assert.equal(expected.effectiveDecisionCount, 2);
  assert.equal(expected.currentCheckpointCount, 1);
  assert.equal(expected.entityCoverage.runEvent.observedCount, 0);
  const [active] = expected.lanes;
  assert.equal(active.lane.priorityRank, 7);
  assert.equal(active.lane.silentThresholdHours, 2.5);
  assert.equal(active.activeRuns[0].laneId, active.lane.id);
  assert.equal(active.activeRuns[0].failureCount, 3);
  assert.equal(active.decisions[0].ownerDeliveryStatus, "pending");
  assert.equal(active.decisions[0].followUpGoalStatus, "active");
  assert.equal(active.checkpoints[0].summary, "Latest status");
  assert(expected.gaps.some(({ kind }) => kind === "stale_active_run"));

  const [beforeImport] = await sql`SELECT to_regnamespace('ostrom_shadow') IS NULL AS absent`;
  assert.equal(beforeImport.absent, true, "A test schema already exists");
  await importFixtureSnapshot(sql, snapshotPath);
  imported = true;

  assert.deepEqual(await readPostgresCurrentState(sql, asOf), expected);
  const match = cli();
  assert.equal(match.status, 0);
  assert.equal(match.stderr, "");
  assert.deepEqual(JSON.parse(match.stdout), { ok: true, revisionEqual: true, contentEqual: true });

  // The revision omits generatedAt keys, including those nested in evidence.
  await sql`UPDATE ostrom_shadow.lane_checkpoints SET evidence_json = ${JSON.stringify({ generatedAt: "changed synthetic value" })}
    WHERE id = ${active.checkpoints[0].id}`;
  assert.deepEqual(await comparePostgresCurrentState(sql, snapshotPath, asOf),
    { ok: false, revisionEqual: true, contentEqual: false });
  const drift = cli();
  assert.equal(drift.status, 1);
  assert.equal(drift.stderr, "");
  assert.deepEqual(JSON.parse(drift.stdout), { ok: false, revisionEqual: true, contentEqual: false });

  await sql`UPDATE ostrom_shadow.lane SET name = 'Different synthetic lane' WHERE id = ${active.lane.id}`;
  assert.deepEqual(await comparePostgresCurrentState(sql, snapshotPath, asOf),
    { ok: false, revisionEqual: false, contentEqual: false });

  chmodSync(dsnPath, 0o644);
  const exposedDsn = cli();
  chmodSync(dsnPath, 0o600);
  assert.equal(exposedDsn.status, 1);
  assert.equal(exposedDsn.stdout, "");
  assert.equal(exposedDsn.stderr, "PostgreSQL current-state comparison failed\n");
  assert.deepEqual(readFileSync(snapshotPath), originalBytes);
  assert.deepEqual(readdirSync(directory).sort(), ["dsn", "snapshot # fixture.sqlite"]);
});

test("PostgreSQL application current state matches SQLite and reads independently of the shadow", {
  skip: !testDsn && "TEST_DATABASE_URL is required for the disposable PostgreSQL fixture",
}, async (t) => {
  const sql = openTestPostgres();
  const directory = mkdtempSync(join(tmpdir(), "ostrom-app-current-state-"));
  const snapshotPath = join(directory, "snapshot.sqlite");
  const dsnPath = join(directory, "dsn");
  const compareApplication = () => spawnSync(process.execPath, ["--no-warnings", cliPath, "--application",
    "--snapshot", snapshotPath, "--dsn-file", dsnPath, "--as-of", asOf.toISOString()], { encoding: "utf8" });
  let imported = false;
  let migrated = false;
  t.after(async () => {
    try {
      try {
        if (migrated) await sql`DROP SCHEMA ostrom CASCADE`;
      } finally {
        if (imported) await sql`DROP SCHEMA ostrom_shadow CASCADE`;
      }
    } finally {
      await sql.end({ timeout: 5 }).finally(() => rmSync(directory, { recursive: true, force: true }));
    }
  });

  const [schemas] = await sql`SELECT to_regnamespace('ostrom_shadow') IS NULL AND to_regnamespace('ostrom') IS NULL AS absent`;
  assert.equal(schemas.absent, true, "A test schema already exists");
  const expected = createSnapshot(snapshotPath);
  writeFileSync(dsnPath, testDsn + "\n", { mode: 0o600 });
  await importFixtureSnapshot(sql, snapshotPath);
  imported = true;
  // A matching shadow cannot substitute for a missing application schema.
  const missing = compareApplication();
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, "");
  assert.equal(missing.stderr, "PostgreSQL current-state comparison failed\n");
  await migratePostgresCurrentState(sql);
  migrated = true;

  const baseline = await readCurrentState(sql, asOf);
  assert.deepEqual(baseline, expected);

  await t.test("the v60 and v61 application schemas upgrade the lane role check in place", async () => {
    // Recreate the v60 check and history on an otherwise equivalent application schema.
    await sql.begin(async (tx) => {
      await tx`ALTER TABLE ostrom.lane
        DROP CONSTRAINT lane_role_check,
        ADD CONSTRAINT lane_role_check CHECK (role IN ('chief_pm', 'coordinator', 'lane', 'observer'))`;
      await tx`DELETE FROM ostrom.platform_schema_version WHERE version >= 61`;
    });
    const setRole = (role) => sql`UPDATE ostrom.lane SET role = ${role} WHERE slug = 'fixture-active' RETURNING role`;
    await assert.rejects(setRole("memory"), { code: "23514", constraint_name: "lane_role_check" });
    await sql.file(new URL("../src/platform/postgres/006-memory-lane-role.sql", import.meta.url));
    await setRole("memory");
    const generation = async () => Number((await sql`SELECT generation FROM ostrom.roster_meta WHERE id = 1`)[0].generation);
    const before = await generation();
    await assert.rejects(setRole("perception"), { code: "23514", constraint_name: "lane_role_check" });
    await sql.file(new URL("../src/platform/postgres/007-perception-lane-role.sql", import.meta.url));
    const [preserved] = await sql`SELECT role FROM ostrom.lane WHERE slug = 'fixture-active'`;
    assert.equal(preserved.role, "memory");
    assert.equal(await generation(), before + 1);
    const [updated] = await setRole("perception");
    assert.equal(updated.role, "perception");
    await assert.rejects(setRole("worker"), { code: "23514", constraint_name: "lane_role_check" });
    await setRole("lane");
    assert.deepEqual(await readCurrentState(sql, asOf), baseline);
  });

  await sql`UPDATE ostrom_shadow.run SET failure_count = 4 WHERE id = 'active-run'`;
  assert.notEqual((await readPostgresCurrentState(sql, asOf)).revision, expected.revision);
  assert.deepEqual(await readCurrentState(sql, asOf), expected);
  const match = compareApplication();
  assert.equal(match.status, 0);
  assert.deepEqual(JSON.parse(match.stdout), { ok: true, revisionEqual: true, contentEqual: true });

  await sql`UPDATE ostrom.run SET failure_count = 5 WHERE id = 'active-run'`;
  const withRunChange = await readCurrentState(sql, asOf);
  assert.notEqual(withRunChange.revision, baseline.revision);
  assert.equal(withRunChange.lanes[0].activeRuns[0].failureCount, 5);

  const [{ id: globalDecisionId }] = baseline.globalDecisions;
  await sql`UPDATE ostrom.decision SET status = 'expired' WHERE id = ${globalDecisionId}`;
  const withDecisionChange = await readCurrentState(sql, asOf);
  assert.notEqual(withDecisionChange.revision, withRunChange.revision);
  assert.deepEqual(withDecisionChange.globalDecisions, []);

  const [{ id: decisionId }] = baseline.lanes[0].decisions;
  await sql`UPDATE ostrom.decision_outbox SET delivery_status = 'inbox_retry'
    WHERE audit_id IN (SELECT audit_id FROM ostrom.decision_audit WHERE decision_id = ${decisionId})`;
  const withProjectionChange = await readCurrentState(sql, asOf);
  assert.notEqual(withProjectionChange.revision, withDecisionChange.revision);
  assert.equal(withProjectionChange.lanes[0].decisions[0].ownerDeliveryStatus, "pending_retry");

  await sql`DROP SCHEMA ostrom_shadow CASCADE`;
  imported = false;
  assert.deepEqual(await readCurrentState(sql, asOf), withProjectionChange);
  const drift = compareApplication();
  assert.equal(drift.status, 1);
  assert.equal(drift.stderr, "");
  assert.deepEqual(JSON.parse(drift.stdout), { ok: false, revisionEqual: false, contentEqual: false });
});

test("every table read by the SQLite current-state projection participates in capture", t => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-inputs-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "inputs.sqlite");
  createSnapshot(path);
  const store = PlatformStore.openReadOnlySnapshot(path);
  try {
    // Include tables behind views, correlated subqueries and covering indexes.
    const prepare = t.mock.method(DatabaseSync.prototype, "prepare");
    readCurrentStateAudit(store, asOf);
    const statements = prepare.mock.calls.map(call => call.arguments[0]);
    prepare.mock.restore();
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const roots = new Map(db.prepare("SELECT rootpage, tbl_name FROM sqlite_schema WHERE rootpage > 0")
        .all().map(row => [row.rootpage, row.tbl_name]));
      const inputs = new Set();
      for (const statement of statements) {
        for (const op of db.prepare("EXPLAIN " + statement).all()) {
          if (op.opcode === "OpenRead" && op.p3 === 0) inputs.add(roots.get(op.p2));
        }
      }
      assert.deepEqual(inputs, new Set(projectionTables));
    } finally {
      db.close();
    }
  } finally {
    store.close();
  }
});

test("tracked shadow applies whole committed prefixes and refuses forks, gaps and promotion", {
  skip: !testDsn && "TEST_DATABASE_URL is required for the disposable PostgreSQL fixture",
}, async t => {
  const sql = openTestPostgres();
  const directory = mkdtempSync(join(tmpdir(), "ostrom-changes-"));
  const path = join(directory, "source.sqlite");
  const fork = join(directory, "restore.sqlite");
  let imported = false;
  t.after(async () => {
    try {
      if (imported) await sql`DROP SCHEMA ostrom_shadow CASCADE`;
    } finally {
      await sql.end({ timeout: 5 });
      rmSync(directory, { recursive: true, force: true });
    }
  });

  createSnapshot(path);
  const source = new DatabaseSync(path);
  t.after(() => source.close());
  const sync = () => syncShadowProjection(source, sql);
  const parity = () => comparePostgresCurrentState(sql, path, asOf);
  installShadowCapture(source, inspectCaptureSource(source));
  source.exec("UPDATE run SET failure_count = 4 WHERE id = 'active-run'");
  copyFileSync(path, fork);
  await importFixtureSnapshot(sql, path);
  imported = true;
  await assert.rejects(migratePostgresCurrentState(sql), /manifest-bound shadow/);
  assert.deepEqual(await sync(), { applied: 0, sequence: 1 });
  const [worker] = await sql`SELECT * FROM ostrom_shadow.agent WHERE id = 'fixture-worker'`;
  assert.deepEqual(worker, { id: "fixture-worker", lane_id: null,
    delegation_json: JSON.stringify({ parentRef: "fixture-env/fixture-thread" }) });
  assert.equal((await parity()).ok, true);

  source.exec(`BEGIN;
    UPDATE run SET failure_count = 99;
    DELETE FROM run;
    ROLLBACK;`);
  assert.deepEqual(await sync(), { applied: 0, sequence: 1 });
  // Commit a new parent and its dependent run together under SQLite's FK checks.
  source.exec(`PRAGMA foreign_keys = ON;
    BEGIN;
    INSERT INTO agent (id, role, lane_id, connector_kind, host_id, external_ref, label, status, updated_at)
      SELECT 'next-worker', 'worker', id, 't3', 'fixture-host', 'fixture-env/next', 'Next', 'active', updated_at
      FROM lane WHERE slug = 'fixture-active';
    UPDATE run SET id = 'renamed', agent_id = 'next-worker', failure_count = 7 WHERE id = 'active-run';
    DELETE FROM run WHERE id = 'completed-run';
    UPDATE lane SET name = 'Changed' WHERE slug = 'fixture-active';
    UPDATE lane SET name = 'Final' WHERE slug = 'fixture-active';
    UPDATE decision_outbox SET delivery_status = 'inbox_retry';
    COMMIT;`);
  assert.equal((await parity()).ok, false);
  // Reject a late table insert and verify the earlier key replacements rolled back too.
  await sql`ALTER TABLE ostrom_shadow.lane ADD CONSTRAINT fail_batch CHECK (name <> 'Final')`;
  await assert.rejects(sync(), { code: "23514" });
  const [before] = await sql`SELECT seq::int, (SELECT count(*)::int FROM ostrom_shadow.run) AS runs,
    EXISTS (SELECT 1 FROM ostrom_shadow.agent WHERE id = 'next-worker') AS parent
    FROM ostrom_shadow.shadow_position`;
  assert.deepEqual({ ...before }, { seq: 1, runs: 1, parent: false });
  await sql`ALTER TABLE ostrom_shadow.lane DROP CONSTRAINT fail_batch`;
  assert.deepEqual(await sync(), { applied: 6, sequence: 7 });
  assert.deepEqual(await sync(), { applied: 0, sequence: 7 });
  const linked = await sql`SELECT r.id FROM ostrom_shadow.run r
    JOIN ostrom_shadow.agent a ON a.id = r.agent_id WHERE a.id = 'next-worker'`;
  assert.deepEqual(linked.map(row => row.id), ["renamed"]);
  assert.equal((await parity()).ok, true);
  const [outbox] = await sql`SELECT * FROM ostrom_shadow.decision_outbox`;
  assert.deepEqual(outbox, { ...source.prepare("SELECT audit_id, delivery_status FROM decision_outbox").get() });

  const restored = new DatabaseSync(fork);
  try {
    await assert.rejects(syncShadowProjection(restored, sql), /Incompatible source/);
    for (let i = 0; i < 7; i++) restored.exec("UPDATE run SET failure_count = failure_count + 1 WHERE id = 'active-run'");
    await assert.rejects(syncShadowProjection(restored, sql), /Divergent source/);
    restored.exec("UPDATE shadow_position SET epoch = hex(randomblob(16))");
    await assert.rejects(syncShadowProjection(restored, sql), /Incompatible source/);
  } finally {
    restored.close();
  }

  // A secondary unique-key replacement can silently delete a row when a
  // writer omits recursive_triggers. Matching positions alone cannot pass.
  const replace = id => source.prepare(`INSERT OR REPLACE INTO lane
    (id, slug, name, status, priority_rank, created_at, updated_at)
    VALUES (?, 'extra', 'Extra', 'active', 1, ?, ?)`).run(id, asOf.toISOString(), asOf.toISOString());
  source.exec("PRAGMA recursive_triggers = ON");
  replace("first");
  await sync();
  replace("second");
  assert.equal((await sync()).applied, 2);
  assert.equal((await parity()).ok, true);
  source.exec("PRAGMA recursive_triggers = OFF");
  replace("third");
  assert.equal((await sync()).applied, 1);
  assert.equal((await parity()).ok, false);

  source.exec("UPDATE run SET waiting_detail_json = json_quote(hex(zeroblob(2097152)))");
  await assert.rejects(sync(), /batch exceeds rehearsal limit/);
  source.exec("UPDATE run SET waiting_detail_json = 'null'");
  assert.equal((await sync()).applied, 2);

  source.exec("UPDATE run SET failure_count = 8; DELETE FROM shadow_changes WHERE seq = (SELECT max(seq) FROM shadow_changes)");
  await assert.rejects(sync(), /Incomplete change journal/);
  source.exec("DROP TRIGGER shadow_run_update");
  await assert.rejects(sync(), /Capture schema changed/);
});

test("tracked visibility follows expiry, lane changes, checkpoint fallback and audit-only retraction", {
  skip: !testDsn && "TEST_DATABASE_URL is required for the disposable PostgreSQL fixture",
}, async t => {
  const sql = openTestPostgres();
  const directory = mkdtempSync(join(tmpdir(), "ostrom-visibility-"));
  const path = join(directory, "source.sqlite");
  let imported = false;
  t.after(async () => {
    try {
      if (imported) await sql`DROP SCHEMA ostrom_shadow CASCADE`;
    } finally {
      await sql.end({ timeout: 5 });
      rmSync(directory, { recursive: true, force: true });
    }
  });
  createSnapshot(path);
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  const insert = db.prepare(`INSERT INTO decision
    (id, authority, category, urgency, title, evidence_json, recommendation, options_json,
     status, requested_by, answer_json, created_at, expires_at)
    VALUES (?, 'owner', 'direction', 'digest', ?, '[]', 'fixture', '[]',
      'pending', 'fixture', 'null', ?, ?)`);
  const expiry = new Date("2099-01-01T00:00:00Z");
  insert.run("deadline", "Temporary", asOf.toISOString(), expiry.toISOString());
  insert.run("malformed", "Private detail", asOf.toISOString(), "private bad timestamp");
  // Permit synthetic retention only in this disposable fixture before capture.
  db.exec("DROP TRIGGER lane_checkpoints_no_delete");
  installShadowCapture(db, inspectCaptureSource(db));
  await importFixtureSnapshot(sql, path);
  imported = true;
  const parity = async now => assert.equal((await comparePostgresCurrentState(sql, path, now)).ok, true);
  await parity(new Date(expiry.getTime() - 1));
  const [gap] = await sql`SELECT title, expires_at FROM ostrom_shadow.decision WHERE id = 'malformed'`;
  assert.deepEqual(gap, { title: "", expires_at: "invalid" });
  assert.deepEqual(await syncShadowProjection(db, sql, expiry), { applied: 0, sequence: 0 });
  assert.equal((await sql`SELECT id FROM ostrom_shadow.decision WHERE id = 'deadline'`).length, 0);
  await parity(expiry);

  const sync = async () => {
    await syncShadowProjection(db, sql, expiry);
    await parity(expiry);
  };
  const assertNoLinkedRows = async () => {
    for (const table of ["decision_audit", "decision_outbox", "decision_follow_up_goal", "goal"]) {
      assert.equal((await sql`SELECT 1 FROM ostrom_shadow.${sql(table)} LIMIT 1`).length, 0, table);
    }
    assert.equal((await sql`SELECT id FROM ostrom_shadow.decision WHERE lane_id IS NOT NULL`).length, 0);
  };
  db.exec("UPDATE lane SET status = 'paused' WHERE slug = 'fixture-active'");
  await sync();
  await assertNoLinkedRows();
  assert.equal((await sql`SELECT id FROM ostrom_shadow.lane_checkpoints`).length, 0);
  db.exec("UPDATE lane SET status = 'active' WHERE slug = 'fixture-active'");
  await sync();
  const latest = await sql`SELECT summary FROM ostrom_shadow.lane_checkpoints`;
  assert.deepEqual([...latest], [{ summary: "Latest status" }]);
  db.exec("DELETE FROM lane_checkpoints WHERE summary = 'Latest status'");
  await sync();
  const fallback = await sql`SELECT summary FROM ostrom_shadow.lane_checkpoints`;
  assert.deepEqual([...fallback], [{ summary: "Earlier status" }]);

  db.exec(`INSERT INTO decision_challenge (id, token_digest, decision_id, action, actor_sub, event_id, expires_at)
    SELECT 'undo', 'undo-token', decision_id, 'retract', actor_sub, event_id, expires_at
      FROM decision_challenge WHERE action = 'approve';
    INSERT INTO decision_audit (audit_id, decision_id, actor_sub, actor_email, action, challenge_id,
      decision_sha256, confirmed_at, client_origin, retracts_audit_id)
    SELECT 'undo-audit', decision_id, actor_sub, actor_email, 'retracted', 'undo',
      decision_sha256, confirmed_at, client_origin, audit_id FROM decision_audit WHERE action = 'approved'`);
  await sync();
  await assertNoLinkedRows();

  // A retraction is applied by decision_read before the malformed-expiry
  // marker is built. Neither the marker nor either audit may survive sync.
  db.exec(`INSERT INTO decision_challenge (id, token_digest, decision_id, action, actor_sub, event_id, expires_at)
    SELECT 'gap-' || id, 'gap-' || token_digest, 'malformed', action, actor_sub, event_id, expires_at
    FROM decision_challenge WHERE action IN ('approve', 'retract');
    INSERT INTO decision_audit (audit_id, decision_id, actor_sub, actor_email, action, challenge_id,
      decision_sha256, confirmed_at, client_origin, retracts_audit_id)
    SELECT 'gap-' || audit_id, 'malformed', actor_sub, actor_email, action, 'gap-' || challenge_id,
      decision_sha256, confirmed_at, client_origin, 'gap-' || retracts_audit_id
    FROM decision_audit WHERE action IN ('approved', 'retracted') ORDER BY action`);
  await sync();
  assert.equal((await sql`SELECT id FROM ostrom_shadow.decision WHERE id = 'malformed'`).length, 0);
  await assertNoLinkedRows();

  const [prior] = await sql`SELECT seq FROM ostrom_shadow.shadow_position`;
  db.exec(`INSERT INTO lane_checkpoints (id, lane_id, kind, summary, actor_thread, created_at)
    SELECT 'oversized', lane_id, kind, hex(zeroblob(2097152)), actor_thread, '2099-01-01T00:00:00Z'
    FROM lane_checkpoints WHERE summary = 'Earlier status'`);
  await assert.rejects(syncShadowProjection(db, sql, expiry), { reason: "projection_too_large" });
  const [unchanged] = await sql`SELECT seq FROM ostrom_shadow.shadow_position`;
  assert.deepEqual(unchanged, prior);
});

test("tracked probes see committed WAL state, retry only verified lag and never repair drift", {
  skip: !testDsn && "TEST_DATABASE_URL is required for the disposable PostgreSQL fixture",
}, async t => {
  const sql = openTestPostgres();
  const directory = mkdtempSync(join(tmpdir(), "ostrom-probe-"));
  const path = join(directory, "tracked.sqlite");
  const dsn = join(directory, "dsn");
  const script = fileURLToPath(new URL("./postgres-shadow-probe.mjs", import.meta.url));
  const cli = (command = "probe") => spawnSync(process.execPath,
    ["--no-warnings", script, command, "--source", path, "--dsn-file", dsn], { encoding: "utf8", timeout: 15000 });
  let imported = false;
  let writer;
  t.after(async () => {
    writer?.close();
    try {
      if (imported) await sql`DROP SCHEMA ostrom_shadow CASCADE`;
    } finally {
      await sql.end({ timeout: 5 });
      rmSync(directory, { recursive: true, force: true });
    }
  });
  createSnapshot(path);
  writeFileSync(dsn, testDsn + "\n", { mode: 0o600 });
  writer = new DatabaseSync(path);
  installShadowCapture(writer, inspectCaptureSource(writer));
  writer.close();
  writer = undefined;
  await importFixtureSnapshot(sql, path);
  imported = true;

  writer = new DatabaseSync(path);
  writer.exec("PRAGMA journal_mode = WAL; BEGIN IMMEDIATE; UPDATE run SET failure_count = 42 WHERE id = 'active-run'");
  const before = cli();
  assert.equal(before.status, 0, before.stderr);
  const [initial] = JSON.parse(before.stdout).attempts;
  assert.equal(initial.source, 0);
  assert.equal(initial.shadow, 0);
  assert.equal(initial.contentEqual, true);
  writer.exec("COMMIT");
  const lag = cli();
  assert.equal(lag.status, 3);
  assert.equal(JSON.parse(lag.stdout).reason, "lag");
  assert.deepEqual(JSON.parse(lag.stdout).attempts.map(a => [a.source, a.shadow, a.skew, a.ok]),
    [[1, 0, true, false], [1, 0, true, false]]);
  const sync = cli("sync");
  assert.equal(sync.status, 0, sync.stderr);
  assert.deepEqual(JSON.parse(sync.stdout), { ok: true, applied: 1, sequence: 1 });
  const after = cli();
  assert.equal(after.status, 0, after.stderr);
  const [matched] = JSON.parse(after.stdout).attempts;
  assert.equal(matched.baseline, initial.baseline);
  assert.equal(matched.source, 1);
  assert.equal(matched.shadow, 1);
  assert.equal(matched.revisionEqual && matched.contentEqual, true);

  await sql`UPDATE ostrom_shadow.lane_checkpoints SET evidence_json = '{"generatedAt":"private-drift"}'
    WHERE summary = 'Latest status'`;
  const drift = cli();
  assert.equal(drift.status, 1);
  assert.equal(JSON.parse(drift.stdout).reason, "drift");
  assert.equal(drift.stdout.includes("private-drift"), false);
  assert.deepEqual(JSON.parse(drift.stdout).attempts.map(a => [a.skew, a.revisionEqual, a.contentEqual]),
    [[false, true, false]]);
  await sql`UPDATE ostrom_shadow.shadow_position SET token = 'divergent'`;
  const fork = cli();
  assert.equal(fork.status, 1);
  assert.equal(fork.stdout, "");
  assert.deepEqual(JSON.parse(fork.stderr), { ok: false, reason: "divergent" });
  writer.exec("DROP TRIGGER shadow_run_insert");
  const schema = cli();
  assert.equal(schema.status, 1);
  assert.deepEqual(JSON.parse(schema.stderr), { ok: false, reason: "schema_changed" });
  chmodSync(dsn, 0o644);
  const unavailable = cli();
  assert.equal(unavailable.status, 1);
  assert.deepEqual(JSON.parse(unavailable.stderr), { ok: false, reason: "unavailable" });
  assert.equal(writer.prepare("SELECT seq FROM shadow_position").get().seq, 1);
});

test("capture rechecks the source, retains the acknowledged anchor and retires without rewinding writes", {
  skip: !testDsn && "TEST_DATABASE_URL is required for the disposable PostgreSQL fixture",
}, async t => {
  const sql = openTestPostgres();
  const directory = mkdtempSync(join(tmpdir(), "ostrom-capture-"));
  const path = join(directory, "writer.sqlite");
  let imported = false;
  let db;
  t.after(async () => {
    db?.close();
    try {
      if (imported) await sql`DROP SCHEMA ostrom_shadow CASCADE`;
    } finally {
      await sql.end({ timeout: 5 });
      rmSync(directory, { recursive: true, force: true });
    }
  });
  createSnapshot(path);
  db = new DatabaseSync(path);
  const stale = inspectCaptureSource(db);
  const update = count => db.prepare("UPDATE run SET failure_count = ? WHERE id = 'active-run'").run(count);
  const journal = () => db.prepare("SELECT seq FROM shadow_changes ORDER BY seq").all().map(row => row.seq);
  const installed = () => db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name GLOB 'shadow_*'").get().n;
  update(4);
  assert.throws(() => installShadowCapture(db, stale), /Source changed/);
  assert.equal(installed(), 0);
  const baseline = inspectCaptureSource(db);
  assert.throws(() => installShadowCapture(db, { ...baseline, schemaVersion: 0 }), /Source changed/);
  const { epoch } = installShadowCapture(db, baseline);
  db.close();
  db = undefined;
  const snapshot = join(directory, "baseline.sqlite");
  copyFileSync(path, snapshot);
  await importFixtureSnapshot(sql, snapshot);
  imported = true;

  const manifest = writeFixtureManifest(snapshot);
  const dsn = join(directory, "reader.url");
  writeFileSync(dsn, testDsn, { mode: 0o600 });
  const prune = (target, receipt) => captureCommand(path, "prune", "--epoch", target,
    "--manifest", receipt, "--dsn-file", dsn);
  db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  update(5);
  await syncShadowProjection(db, sql);
  const [prior] = await sql`SELECT seq, token FROM ostrom_shadow.shadow_position`;
  update(6);
  await syncShadowProjection(db, sql);
  update(7);
  const other = JSON.parse(readFileSync(manifest, "utf8"));
  other.files["platform-db"].sha256 = "0".repeat(64);
  const wrong = join(directory, "wrong.json");
  writeFileSync(wrong, JSON.stringify(other), { mode: 0o600 });
  assert.equal(JSON.parse(prune("other", manifest).stderr).reason, "baseline_changed");
  assert.equal(JSON.parse(prune(epoch, wrong).stderr).reason, "baseline_changed");
  assert.deepEqual(journal(), [1, 2, 3]);
  assert.deepEqual(captureResult(prune(epoch, manifest)), { ok: true, pruned: 1 });
  assert.deepEqual(journal(), [2, 3]);
  assert.deepEqual(await syncShadowProjection(db, sql), { applied: 1, sequence: 3 });
  // A restored shadow can have a valid marker that the source no longer retains.
  await sql`UPDATE ostrom_shadow.shadow_position SET seq = ${prior.seq}, token = ${prior.token}`;
  await assert.rejects(syncShadowProjection(db, sql), { reason: "divergent" });
  await assert.rejects(pruneShadowChanges(db, sql), { reason: "divergent" });
  assert.deepEqual(journal(), [2, 3]);
  await sql`DROP SCHEMA ostrom_shadow CASCADE`;
  imported = false;
  db.exec("PRAGMA journal_mode = DELETE");
  db.close();
  db = undefined;
  await importFixtureSnapshot(sql, path);
  imported = true;
  db = new DatabaseSync(path);
  assert.deepEqual(await syncShadowProjection(db, sql), { applied: 0, sequence: 3 });
  assert.equal((await comparePostgresCurrentState(sql, path, asOf)).ok, true);
  await sql`UPDATE ostrom_shadow.shadow_position SET token = 'wrong-fork'`;
  await assert.rejects(pruneShadowChanges(db, sql), /Divergent/);
  assert.deepEqual(journal(), [2, 3]);
  assert.throws(() => retireShadowCapture(db, "other"), /Unexpected capture epoch/);
  update(8);
  assert.deepEqual(journal(), [2, 3, 4]);
  retireShadowCapture(db, epoch);
  assert.equal(installed(), 0);
  assert.equal(db.prepare("SELECT failure_count AS n FROM run WHERE id = 'active-run'").get().n, 8);
  update(9);
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);

  const next = installShadowCapture(db, inspectCaptureSource(db));
  assert.notEqual(next.epoch, epoch);
  db.exec("DROP TRIGGER shadow_run_insert");
  const remaining = installed();
  assert.throws(() => retireShadowCapture(db, next.epoch), { reason: "schema_changed" });
  assert.equal(installed(), remaining);
  assert.equal(db.prepare("SELECT failure_count AS n FROM run WHERE id = 'active-run'").get().n, 9);
});
