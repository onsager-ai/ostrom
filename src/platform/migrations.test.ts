import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { recordControlModelEvaluation } from "./control-model-health.ts";
import { decisionReadWithFollowUpGoal, latestPlatformSchemaVersion } from "./migrations.ts";
import { PlatformStore } from "./store.ts";
import { controlModelRuleIds } from "./types.ts";
import { createServerWritePolicyConfig, verifyDecisionOwner, verifyOwnerActor } from "./m4-write-policy.ts";

const migrationOwner = () => {
  const email = "owner@example.test";
  return verifyOwnerActor({ email }, createServerWritePolicyConfig({ ownerEmails: [email] }).ownerEmails);
};

test("migration 49 adds an append-only advisory log and preserves existing tables and rollback data", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-migration-"));
  const path = join(directory, "platform.sqlite");
  const store = PlatformStore.open(path);
  const lane = store.createLane({ slug: "example", name: "Example" });
  store.close();
  const db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  db.exec("DROP TABLE control_model_advisories; DROP TABLE owner_log_decision_links; DROP TABLE lane_task_etas; DELETE FROM platform_schema_version WHERE version >= 49");
  const version = () => db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"];
  const existingSchema = () => db.prepare("SELECT * FROM sqlite_schema WHERE tbl_name NOT IN ('control_model_advisories', 'owner_log_decision_links', 'lane_task_etas') ORDER BY name").all();
  const schema = existingSchema();
  assert.equal(version(), 48);

  const migrated = PlatformStore.open(path);
  assert.equal(version(), latestPlatformSchemaVersion);
  assert.deepEqual(existingSchema(), schema);
  assert.deepEqual(migrated.getLaneBySlug(lane.slug), lane);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(db.prepare("PRAGMA integrity_check").get()?.["integrity_check"], "ok");
  assert.deepEqual(migrated.getControlModelAdvisoryStats(), {
    totalCount: 0, firstEvaluatedAt: null, latestEvaluatedAt: null, latestByRule: new Map(),
  });
  const first = "2026-12-05T12:00:00.000Z";
  const second = "2026-12-05T12:30:00.000Z";
  recordControlModelEvaluation(migrated, { now: first });
  recordControlModelEvaluation(migrated, { now: second });
  const rows = migrated.listControlModelAdvisories();
  const stats = migrated.getControlModelAdvisoryStats();
  assert.deepEqual([stats.totalCount, stats.firstEvaluatedAt, stats.latestEvaluatedAt], [12, first, second]);
  assert.deepEqual([...stats.latestByRule.keys()], [...controlModelRuleIds]);
  assert(stats.latestByRule.get("R1")?.evaluatedAt === second);
  assert(rows.slice(0, 6).every((row) => row.evaluatedAt === second));
  assert.deepEqual(migrated.listControlModelAdvisories({ ruleId: "R1", limit: 1 }), [stats.latestByRule.get("R1")]);
  assert.throws(() => migrated.listControlModelAdvisories({ limit: 201 }), /limit/);
  for (const sql of [
    "UPDATE control_model_advisories SET action = 'warn'",
    "DELETE FROM control_model_advisories",
    "INSERT OR REPLACE INTO control_model_advisories SELECT * FROM control_model_advisories",
  ]) {
    assert.throws(() => db.exec(sql), /control_model_advisories is append-only/);
  }
  const duplicate = rows[0]!;
  const batch = rows.slice(0, 6).map((row, index) => index === 5 ? duplicate : { ...row, id: `next-${index}` });
  assert.throws(() => migrated.recordControlModelAdvisories(batch), /control_model_advisories is append-only/);
  assert.deepEqual(migrated.listControlModelAdvisories(), rows);
  migrated.close();

  // The old binary checks the highest marker. Reverting it leaves both tables and history in place.
  db.exec("DELETE FROM platform_schema_version WHERE version >= 49");
  assert.equal(version(), 48);
  assert.deepEqual(existingSchema(), schema);
  const reapplied = PlatformStore.open(path);
  t.after(() => reapplied.close());
  assert.equal(version(), latestPlatformSchemaVersion);
  assert.deepEqual(reapplied.listControlModelAdvisories(), rows);
  assert.deepEqual(reapplied.getLaneBySlug(lane.slug), lane);
});

test("migration 50 adds pointer-only links and retains them across a v49 rollback", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-migration-"));
  const path = join(directory, "platform.sqlite");
  const initial = PlatformStore.open(path);
  const decision = initial.createDecision({
    authority: "owner", category: "release", urgency: "digest", title: "Review release",
    recommendation: "Ship after review", requestedBy: "fixture-team",
  });
  initial.close();
  const db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  db.exec("DROP TABLE owner_log_decision_links; DROP TABLE lane_task_etas; DELETE FROM platform_schema_version WHERE version >= 50");
  const version = () => db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"];
  assert.equal(version(), 49);

  const entryId = "ol_0123456789abcdef01234567";
  const createdAt = "2026-01-01T00:00:00.000Z";
  const link = { entryId, decisionId: decision.id, createdAt };
  const migrated = PlatformStore.open(path);
  assert.equal(version(), latestPlatformSchemaVersion);
  assert.deepEqual(db.prepare("PRAGMA table_info(owner_log_decision_links)").all().map((row) => row["name"]),
    ["entry_id", "decision_id", "created_at"]);
  assert.throws(() => migrated.linkOwnerLogDecision("ol_0" + "z".repeat(23), decision.id, createdAt), /invalid owner-log entry ID/);
  const insertLink = db.prepare("INSERT INTO owner_log_decision_links (entry_id, decision_id, created_at) VALUES (?, ?, ?)");
  for (const invalidEntryId of ["ol_0" + "z".repeat(23), "ol_0" + "A".repeat(23), "ol_" + "0".repeat(23)]) {
    assert.throws(() => insertLink.run(invalidEntryId, decision.id, createdAt), /CHECK constraint failed/);
  }
  assert.equal(insertLink.run(entryId, decision.id, createdAt).changes, 1);
  migrated.linkOwnerLogDecision(entryId, decision.id, "2026-01-02T00:00:00.000Z");
  assert.deepEqual(migrated.listOwnerLogLinksForEntries([entryId]), [link]);
  assert.deepEqual(migrated.listOwnerLogLinksForDecision(decision.id), [link]);
  assert.deepEqual(migrated.getDecision(decision.id), decision);
  migrated.close();

  db.exec("DELETE FROM platform_schema_version WHERE version >= 50");
  assert.equal(version(), 49);
  const reapplied = PlatformStore.open(path);
  t.after(() => reapplied.close());
  assert.equal(version(), latestPlatformSchemaVersion);
  assert.deepEqual(reapplied.listOwnerLogLinksForEntries([entryId]), [link]);
  const [foreignKey] = db.prepare("PRAGMA foreign_key_list(owner_log_decision_links)").all();
  assert.equal(foreignKey?.["table"], "decision");
  assert.equal(foreignKey?.["on_delete"], "CASCADE");
  reapplied.unlinkOwnerLogDecision(entryId, decision.id);
  assert.deepEqual(reapplied.listOwnerLogLinksForEntries([entryId]), []);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("migration 51 enforces ETA constraints and preserves records across a v50 rollback", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-migration-"));
  const path = join(directory, "platform.sqlite");
  const initial = PlatformStore.open(path);
  const lane = initial.createLane({ slug: "example", name: "Example" });
  initial.close();
  const db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  db.exec("PRAGMA foreign_keys = ON; DROP TABLE lane_task_etas; DELETE FROM platform_schema_version WHERE version >= 51");
  const version = () => db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"];
  const existingSchema = () => db.prepare("SELECT * FROM sqlite_schema WHERE tbl_name != 'lane_task_etas' ORDER BY name").all();
  const schema = existingSchema();
  assert.equal(version(), 50);
  PlatformStore.open(path).close();
  assert.equal(version(), latestPlatformSchemaVersion);
  assert.deepEqual(existingSchema(), schema);
  assert(db.prepare("PRAGMA index_list(lane_task_etas)").all().some(({ name }) => name === "idx_lane_task_etas_lane_completed"));

  const started = "2026-01-01T00:00:00Z";
  const completed = "2026-01-01T00:30:00Z";
  const insert = db.prepare(`INSERT INTO lane_task_etas
    (lane_id, task_id, initial_est_min, est_min, started_at, completed_at, wait_min, wait_reason, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  assert.throws(() => insert.run("missing-lane", "task", 10, 20, started, null, null, null, started), /FOREIGN KEY constraint failed/);
  for (const [task, initialEst, est, doneAt, waitMin, waitReason] of [
    ["   ", 10, 20, null, null, null],
    ["task", 0, 20, null, null, null],
    ["task", 10, -1, null, null, null],
    ["task", 10, 20, "2025-12-31T23:59:59Z", null, null],
    ["task", 10, 20, completed, -1, "ci"],
    ["task", 10, 20, completed, 5, "unknown"],
    ["task", 10, 20, completed, 0, null],
    ["task", 10, 20, completed, null, "ci"],
  ] as const) {
    assert.throws(() => insert.run(lane.id, task, initialEst, est, started, doneAt, waitMin, waitReason, started), /CHECK constraint failed/);
  }
  assert.throws(() => insert.run(lane.id, "task", 10, 20.5, started, null, null, null, started), /cannot store REAL value/);

  assert.equal(insert.run(lane.id, "task", 10, 20, started, null, null, null, started).changes, 1);
  assert.throws(() => insert.run(lane.id, "task", 10, 20, started, null, null, null, started), /UNIQUE constraint failed/);
  db.prepare("UPDATE lane_task_etas SET completed_at = ?, updated_at = ?, wait_min = 0, wait_reason = 'ci'").run(completed, completed);
  for (const assignment of [
    "initial_est_min = 15",
    "started_at = '2025-12-31T23:59:59Z'",
    "completed_at = NULL",
    "completed_at = '2026-01-01T01:00:00Z'",
  ]) {
    assert.throws(() => db.exec(`UPDATE lane_task_etas SET ${assignment}`), /immutable/);
  }

  const rows = () => db.prepare("SELECT * FROM lane_task_etas").all();
  const before = rows();
  db.exec("DELETE FROM platform_schema_version WHERE version >= 51");
  assert.equal(version(), 50);
  assert.deepEqual(rows(), before);
  PlatformStore.open(path).close();
  assert.equal(version(), latestPlatformSchemaVersion);
  assert.deepEqual(rows(), before);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  db.prepare("DELETE FROM lane WHERE id = ?").run(lane.id);
  assert.deepEqual(rows(), []);
});

test("migration 52 enforces key lifecycle and retains shadow history across a v51 rollback", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-migration-"));
  const path = join(directory, "platform.sqlite");
  const initial = PlatformStore.open(path);
  const lane = initial.createLane({ slug: "example", name: "Example" });
  const other = initial.createLane({ slug: "example-other", name: "Example other" });
  initial.close();
  const db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });

  db.exec(`PRAGMA foreign_keys = ON;
    DROP TABLE agent_identity_key;
    ALTER TABLE capability_write_audit DROP COLUMN identity_status;
    ALTER TABLE capability_write_audit DROP COLUMN identity_key_id;
    ALTER TABLE capability_write_audit DROP COLUMN identity_lane_id;
    DELETE FROM platform_schema_version WHERE version >= 52;`);
  const version = () => db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"];
  assert.equal(version(), 51);
  const oldWrite = db.prepare(`INSERT INTO capability_write_audit
    (occurred_at, capability_id, capability_name, interface, actor, target_id, outcome, error_code)
    VALUES (?, 'CAP-97', 'eta_start', 'http', 'fixture', NULL, 'succeeded', NULL)`);
  oldWrite.run("2026-01-01T00:00:00.000Z");
  const migrated = PlatformStore.open(path);
  assert.equal(version(), latestPlatformSchemaVersion);
  assert.equal(migrated.listCapabilityWriteAudit()[0]?.identityStatus, null);

  const keyId = "ed25519-" + "a".repeat(64);
  const secondKeyId = "ed25519-" + "b".repeat(64);
  const createdAt = "2026-01-01T00:00:00Z";
  const revokedAt = "2026-01-02T00:00:00Z";
  const insert = db.prepare(`INSERT INTO agent_identity_key
    (key_id, lane_id, agent_id, public_key_spki_b64, status, created_at, revoked_at)
    VALUES (?, ?, NULL, 'example-public-key', ?, ?, ?)`);
  for (const invalidId of ["invalid", "ed25519-" + "A".repeat(64), keyId + "\0extra"]) {
    assert.throws(() => insert.run(invalidId, lane.id, "active", createdAt, null), /CHECK constraint failed/);
  }
  assert.throws(() => insert.run(keyId, "missing-lane", "active", createdAt, null), /FOREIGN KEY constraint failed/);
  assert.throws(() => insert.run(keyId, lane.id, "other", createdAt, null), /CHECK constraint failed/);
  assert.throws(() => insert.run(keyId, lane.id, "active", createdAt, revokedAt), /CHECK constraint failed/);
  assert.throws(() => insert.run(keyId, lane.id, "revoked", createdAt, null), /CHECK constraint failed/);
  assert.throws(() => insert.run(keyId, lane.id, "active", "2026-01-01T00:00:00.000Z", null), /CHECK constraint failed/);

  insert.run(keyId, lane.id, "active", createdAt, null);
  insert.run(secondKeyId, lane.id, "active", createdAt, null);
  assert(db.prepare("PRAGMA index_list(agent_identity_key)").all().some(({ name }) => name === "idx_agent_identity_key_lane"));
  for (const [mutation, value] of [
    ["key_id", "ed25519-" + "f".repeat(64)], ["lane_id", other.id], ["agent_id", "example-agent"],
    ["public_key_spki_b64", "different-public-key"], ["created_at", revokedAt],
  ] as const) {
    assert.throws(() => db.prepare(`UPDATE agent_identity_key SET status = 'revoked', revoked_at = ?, ${mutation} = ?
      WHERE key_id = ?`).run(revokedAt, value, keyId), /identity keys can only be revoked/);
  }
  assert.throws(() => db.exec("UPDATE agent_identity_key SET status = status"), /identity keys can only be revoked/);
  const revoked = migrated.revokeIdentityKey(keyId);
  assert.equal(revoked.status, "revoked");
  assert.throws(() => db.exec("UPDATE agent_identity_key SET status = 'active', revoked_at = NULL WHERE status = 'revoked'"),
    /identity keys can only be revoked/);
  assert.throws(() => db.exec("INSERT OR REPLACE INTO agent_identity_key SELECT * FROM agent_identity_key"),
    /identity key already registered/);

  const audit = migrated.recordCapabilityWriteAudit({
    capabilityId: "CAP-97", capabilityName: "eta_start", interface: "http", actor: "fixture",
    outcome: "succeeded", identityStatus: "verified", identityKeyId: keyId, identityLaneId: lane.id,
  });
  migrated.close();
  db.exec("DELETE FROM platform_schema_version WHERE version > 51");
  assert.equal(version(), 51);
  oldWrite.run("2026-01-02T00:00:00.000Z");

  const reapplied = PlatformStore.open(path);
  t.after(() => reapplied.close());
  assert.equal(version(), latestPlatformSchemaVersion);
  assert.deepEqual(reapplied.getIdentityKey(keyId), revoked);
  assert.deepEqual(reapplied.listCapabilityWriteAudit().find((row) => row.id === audit.id), audit);
  assert.equal(reapplied.listCapabilityWriteAudit().filter((row) => row.identityStatus === null).length, 2);
  db.prepare("DELETE FROM lane WHERE id = ?").run(lane.id);
  assert.equal(reapplied.getIdentityKey(keyId), null);
  assert.equal(reapplied.getIdentityKey(secondKeyId), null);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("migration 53 rebuilds a v52 lane while preserving indexes, owner data and incoming foreign keys", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-migration-"));
  const path = join(directory, "platform.sqlite");
  const initial = PlatformStore.open(path);
  const lane = initial.createLane({ slug: "example", name: "Example", priorityRank: 7, role: "chief_pm",
    ownerHost: "example-host", ownerEnvId: "example-env", ownerThreadId: "example-thread",
    projectPaths: ["/work/example"], repositories: ["example/repo"], silentThresholdHours: 25 });
  const goal = initial.setGoal({ laneId: lane.id, statement: "Preserve the reference", metricName: "checks", metricTarget: 1 });
  initial.close();
  const db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  db.exec(`PRAGMA foreign_keys = OFF;
    DROP TABLE lane_owner_history;
    DROP TABLE roster_meta;
    DROP INDEX lane_active_owner_unique;
    ALTER TABLE lane DROP COLUMN owner_harness;
    ALTER TABLE lane DROP COLUMN lane_group;
    DELETE FROM platform_schema_version WHERE version >= 53;`);
  const laneSql = String(db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'lane'").get()?.["sql"]);
  db.exec(`${laneSql.replace(/^CREATE TABLE (?:"lane"|lane)/, "CREATE TABLE lane_v52").replace("'coordinator', ", "").replace(", 'memory', 'perception'", "")};
    INSERT INTO lane_v52 SELECT * FROM lane;
    DROP TABLE lane;
    ALTER TABLE lane_v52 RENAME TO lane;
    CREATE INDEX lane_fixture_priority ON lane(priority_rank);
    PRAGMA foreign_keys = ON;`);
  const version = () => db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"];
  assert.equal(version(), 52);
  assert.throws(() => db.exec("UPDATE lane SET role = 'coordinator'"), /CHECK constraint failed/);
  const duplicate = `INSERT INTO lane (id, slug, name, status, priority_rank, created_at, updated_at, owner_host, owner_env_id, owner_thread_id)
    SELECT 'duplicate', 'duplicate', name, ?, priority_rank, created_at, updated_at, owner_host, owner_env_id, owner_thread_id FROM lane WHERE id = ?`;
  db.prepare(duplicate).run("active", lane.id);
  assert.throws(() => PlatformStore.open(path), /UNIQUE constraint failed/);
  assert.equal(version(), 52);
  assert.equal(db.prepare("PRAGMA table_info(lane)").all().some(({ name }) => name === "owner_harness"), false);
  db.exec("DELETE FROM lane WHERE id = 'duplicate'");

  const migrated = PlatformStore.open(path);
  t.after(() => migrated.close());
  assert.equal(version(), latestPlatformSchemaVersion);
  assert.deepEqual(migrated.getLaneBySlug(lane.slug), lane);
  assert.deepEqual(migrated.getLatestGoal(lane.id), goal);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  const indexes = db.prepare("PRAGMA index_list(lane)").all();
  assert(indexes.some(({ name }) => name === "lane_fixture_priority"));
  assert(indexes.some((row) => row["name"] === "lane_active_owner_unique" && row["partial"] === 1 && row["unique"] === 1));
  const meta = db.prepare("SELECT id, generation, as_of FROM roster_meta").get();
  assert.equal(meta?.["id"], 1);
  assert.equal(meta?.["generation"], 1);
  assert.match(String(meta?.["as_of"]), /^\d{4}-\d\d-\d\dT.*Z$/);
  db.exec("UPDATE lane SET role = 'coordinator', owner_harness = 'antigravity'");
  assert.equal(migrated.getLaneBySlug(lane.slug)?.ownerHarness, "antigravity");
  assert.throws(() => db.exec("UPDATE lane SET owner_harness = 'unknown'"), /CHECK constraint failed/);
  assert.throws(() => db.prepare(duplicate).run("active", lane.id), /UNIQUE constraint failed/);
  db.prepare(duplicate).run("paused", lane.id);
  assert.throws(() => db.exec("UPDATE lane SET status = 'active' WHERE id = 'duplicate'"), /UNIQUE constraint failed/);
  assert.throws(() => db.exec("INSERT INTO roster_meta VALUES (2, 1, 'example')"), /CHECK constraint failed/);
  assert.throws(() => db.exec("INSERT INTO lane_owner_history VALUES ('a', 'missing', NULL, NULL, NULL, 'example', 'example', 1)"),
    /FOREIGN KEY constraint failed/);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("migration 54 adds nullable lane groups without disturbing existing lanes or foreign keys", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-migration-"));
  const path = join(directory, "platform.sqlite");
  const initial = PlatformStore.open(path);
  const lane = initial.createLane({ slug: "example", name: "Example" });
  initial.close();
  const db = new DatabaseSync(path);
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  db.exec("ALTER TABLE lane DROP COLUMN lane_group; DROP TABLE IF EXISTS lane_inbox; DROP TABLE IF EXISTS lane_inbox_seq; DELETE FROM platform_schema_version WHERE version >= 54");
  const migrated = PlatformStore.open(path);
  t.after(() => migrated.close());
  assert.equal(migrated.getLaneBySlug(lane.slug)?.group, null);
  migrated.updateLane(lane.slug, { group: "background" }, migrationOwner());
  assert.equal(migrated.getLaneBySlug(lane.slug)?.group, "background");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(db.prepare("PRAGMA integrity_check").get()?.["integrity_check"], "ok");
});

test("migration 56 defaults old outbox rows to legacy and preserves pinned paths on reapply", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-decision-migration-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "platform.sqlite");
  const actor = { email: "fixture-owner@example.test", sub: "fixture-subject" };
  const owner = verifyDecisionOwner(actor, createServerWritePolicyConfig({ ownerEmails: [actor.email], ownerSub: actor.sub }));
  const approve = (store: PlatformStore, id: string, deliveryPath?: "inbox") => {
    store.createDecision({ id, authority: "owner", title: id, category: "release", urgency: "digest",
      recommendation: "Approve", requestedBy: "fixture" });
    const { confirmationToken } = store.issueOwnerDecisionChallenge(id, "approve", owner);
    store.recordOwnerDecision(id, "approve", owner, confirmationToken, null, "https://dashboard.example.test", null,
      deliveryPath ? { deliveryPath } : undefined);
  };
  const initial = PlatformStore.open(path);
  approve(initial, "old-delivered");
  initial.recordDecisionDelivery(initial.pendingDecisionDeliveries()[0]!.audit_id, true);
  approve(initial, "old-pending");
  initial.close();
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec(`DROP VIEW decision_read;
    CREATE TABLE decision_outbox_v55 (
      audit_id TEXT PRIMARY KEY REFERENCES decision_audit(audit_id),
      client_request_id TEXT NOT NULL UNIQUE,
      wb_msg_id TEXT NOT NULL UNIQUE,
      delivery_status TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_status IN ('pending', 'pending_retry', 'delivered', 'failed')),
      delivered_at TEXT,
      thread_mismatches INTEGER NOT NULL DEFAULT 0 CHECK (thread_mismatches >= 0),
      CHECK ((delivery_status = 'delivered') = (delivered_at IS NOT NULL))
    ) STRICT;
    INSERT INTO decision_outbox_v55 (rowid, audit_id, client_request_id, wb_msg_id, delivery_status, delivered_at, thread_mismatches)
      SELECT rowid, audit_id, client_request_id, wb_msg_id, delivery_status, delivered_at, thread_mismatches FROM decision_outbox;
    DROP TABLE decision_outbox;
    ALTER TABLE decision_outbox_v55 RENAME TO decision_outbox;
    CREATE INDEX fixture_outbox_status ON decision_outbox(delivery_status) WHERE delivered_at IS NULL;
    CREATE TRIGGER fixture_outbox_mismatch_limit BEFORE UPDATE OF thread_mismatches ON decision_outbox
      WHEN NEW.thread_mismatches > 10
      BEGIN SELECT RAISE(ABORT, 'fixture mismatch limit'); END;
    ${decisionReadWithFollowUpGoal("o.delivery_status")}
    DELETE FROM platform_schema_version WHERE version >= 56;`);
  // Migration 56 intentionally refreshes decision_read. Every other non-table object should survive unchanged.
  const nonTableSchema = () => db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_schema
    WHERE type <> 'table' AND name <> 'decision_read' ORDER BY type, name`).all();
  const schemaBefore = nonTableSchema();
  const readView = () => db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'decision_read'").get();
  const oldView = readView();
  const oldRows = () => db.prepare(`SELECT rowid, audit_id, client_request_id, wb_msg_id, delivery_status, delivered_at, thread_mismatches
    FROM decision_outbox ORDER BY rowid LIMIT 2`).all();
  const before = oldRows();
  const migrated = PlatformStore.open(path);
  assert.deepEqual(oldRows(), before);
  assert.deepEqual(nonTableSchema(), schemaBefore);
  const refreshedView = readView();
  assert.notDeepEqual(refreshedView, oldView);
  assert.deepEqual(db.prepare("SELECT delivery_path FROM decision_outbox ORDER BY rowid").all().map((row) => row.delivery_path),
    ["legacy", "legacy"]);
  approve(migrated, "new-inbox", "inbox");
  const pending = migrated.pendingDecisionDeliveries();
  assert.deepEqual(pending.map((row) => row.decision_id), ["old-pending", "new-inbox"]);
  const [legacyEvent, inboxEvent] = pending;
  assert(legacyEvent);
  assert(inboxEvent);
  assert.equal(migrated.getDecision("new-inbox")?.ownerDeliveryStatus, "pending");
  const setStatus = db.prepare("UPDATE decision_outbox SET delivery_status = ? WHERE audit_id = ?");
  assert.throws(() => setStatus.run("pending", inboxEvent.audit_id), /CHECK constraint failed/);
  assert.throws(() => setStatus.run("inbox_retry", legacyEvent.audit_id), /CHECK constraint failed/);
  migrated.close();

  // A rollback of the activation keeps the column and pending inbox events.
  // Simulate reapplying the migration marker without starting the old sender.
  db.exec("DELETE FROM platform_schema_version WHERE version >= 56");
  const reopened = PlatformStore.open(path);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.pendingDecisionDeliveries(), pending);
  assert.deepEqual(nonTableSchema(), schemaBefore);
  assert.deepEqual(readView(), refreshedView);
  assert.throws(() => db.prepare("UPDATE decision_outbox SET thread_mismatches = 11 WHERE audit_id = ?").run(inboxEvent.audit_id),
    /fixture mismatch limit/);
  assert.deepEqual(oldRows(), before);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

const productSchemaVersion = 57;

test(`migration ${productSchemaVersion} adds product cards and preserves the previous-version backup`, (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-product-migration-"));
  const path = join(directory, "platform.sqlite");
  const backup = join(directory, "platform.sqlite.pre-product");
  const initial = PlatformStore.open(path);
  const lane = initial.createLane({ slug: "fixture-owner", name: "Fixture owner" });
  initial.close();
  const oldDb = new DatabaseSync(path);
  oldDb.exec("PRAGMA foreign_keys = ON");
  const previousVersion = productSchemaVersion - 1;
  const currentVersion = oldDb.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"] as number;
  const syntheticLaterVersion = currentVersion + 1;
  assert.ok(syntheticLaterVersion > productSchemaVersion);
  oldDb.prepare("INSERT INTO platform_schema_version (version) VALUES (?)").run(syntheticLaterVersion);
  assert.equal(oldDb.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], syntheticLaterVersion);
  // Reconstruct the pre-product schema before copying the backup.
  oldDb.exec(`DROP TABLE recent_seen;
    DROP TABLE recent_host_incident;
    DROP INDEX lane_checkpoints_shipped_by_time;
    ALTER TABLE lane_checkpoints DROP COLUMN owner_line;
    ALTER TABLE github_merged_pr DROP COLUMN merge_sha;
    ALTER TABLE github_merged_pr DROP COLUMN title;
    DROP TABLE product;
    DELETE FROM platform_schema_version WHERE version >= ${productSchemaVersion}`);
  assert.equal(oldDb.prepare("SELECT count(*) AS count FROM platform_schema_version WHERE version >= ?").get(productSchemaVersion)?.["count"], 0);
  assert.equal(oldDb.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], previousVersion);
  oldDb.close();
  copyFileSync(path, backup);

  const migrated = PlatformStore.open(path);
  t.after(() => { migrated.close(); rmSync(directory, { recursive: true, force: true }); });
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  assert.equal(db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], latestPlatformSchemaVersion);
  assert.equal(db.prepare("SELECT version FROM platform_schema_version WHERE version = ?").get(productSchemaVersion)?.["version"], productSchemaVersion);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_list(product)").all().map((row) => [row["table"], row["from"], row["on_delete"]]),
    [["lane", "owner_lane_id", "RESTRICT"]]);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(migrated.getLaneBySlug(lane.slug)?.id, lane.id);
  const insertProduct = db.prepare(`INSERT INTO product
    (id, summary, interfaces_json, owner_lane_id, users_json, links_json, updated_at, updated_by)
    VALUES (?, 'Synthetic product card', '[]', ?, '[]', '{"repo":"example/fixture","docs":[]}', '2026-12-09T00:00:00.000Z', 'fixture-writer')`);
  assert.throws(() => insertProduct.run("missing-owner", "missing"), /FOREIGN KEY constraint failed/);
  insertProduct.run("fixture-product", lane.id);
  assert.throws(() => db.prepare("DELETE FROM lane WHERE id = ?").run(lane.id), /FOREIGN KEY constraint failed/);

  const restored = new DatabaseSync(backup);
  assert.equal(restored.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], previousVersion);
  assert.equal(restored.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'product'").get(), undefined);
  const restoredLane = restored.prepare("SELECT id, slug FROM lane WHERE id = ?").get(lane.id);
  assert.equal(restoredLane?.["id"], lane.id);
  assert.equal(restoredLane?.["slug"], lane.slug);
  restored.close();
});

for (const version of [60, 61]) {
  test(`widening the v${version} lane role check preserves roster data and constraints`, (t) => {
    const directory = mkdtempSync(join(tmpdir(), "ostrom-migration-"));
    const path = join(directory, "platform.sqlite");
    const initial = PlatformStore.open(path);
    const lane = initial.createLane({
      slug: "fixture-lane", name: "Fixture lane", role: version === 61 ? "memory" : "observer", priorityRank: 7,
      ownerHost: "fixture-host", ownerEnvId: "fixture-env", ownerThreadId: "fixture-thread", ownerHarness: "codex",
      projectPaths: ["/work/fixture"], repositories: ["example/repo"], silentThresholdHours: 25,
    });
    const goal = initial.setGoal({ laneId: lane.id, statement: "Keep the reference", metricName: "checks", metricTarget: 1 });
    initial.close();

    const db = new DatabaseSync(path);
    t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
    const { sql } = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'lane'").get() as { sql: string };
    const generation = () => Number(db.prepare("SELECT generation FROM roster_meta WHERE id = 1").get()?.["generation"]);
    const before = generation();
    const addedRoles = version === 61 ? ", 'perception'" : ", 'memory', 'perception'";
    db.exec(`PRAGMA foreign_keys = OFF;
      ${sql.replace(/^CREATE TABLE "lane"/, "CREATE TABLE lane_previous").replace(addedRoles, "")};
      INSERT INTO lane_previous SELECT * FROM lane;
      UPDATE lane_previous SET rowid = 17;
      DROP TABLE lane;
      ALTER TABLE lane_previous RENAME TO lane;
      CREATE UNIQUE INDEX lane_active_owner_unique ON lane(owner_env_id, owner_thread_id)
        WHERE status = 'active' AND owner_env_id IS NOT NULL AND owner_thread_id IS NOT NULL;
      DELETE FROM platform_schema_version WHERE version > ${version};
      PRAGMA foreign_keys = ON;`);
    if (version === 60) assert.throws(() => db.exec("UPDATE lane SET role = 'memory'"), /CHECK constraint failed/);
    assert.throws(() => db.exec("UPDATE lane SET role = 'perception'"), /CHECK constraint failed/);

    const migrated = PlatformStore.open(path);
    t.after(() => migrated.close());
    assert.equal(db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], latestPlatformSchemaVersion);
    assert.deepEqual(migrated.getLaneBySlug(lane.slug), lane);
    assert.deepEqual(migrated.getLatestGoal(lane.id), goal);
    assert.equal(db.prepare("SELECT rowid FROM lane WHERE id = ?").get(lane.id)?.["rowid"], 17);
    assert.equal(generation(), before + (version === 61 ? 1 : 0));
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    assert.throws(() => db.exec("UPDATE lane SET owner_agent_id = 'missing'"), /FOREIGN KEY constraint failed/);
    assert.throws(() => db.exec("UPDATE lane SET role = 'worker'"), /CHECK constraint failed/);
    assert.throws(() => db.exec(`INSERT INTO lane (id, slug, name, status, priority_rank, created_at, updated_at, owner_env_id, owner_thread_id)
      SELECT 'duplicate', 'duplicate', name, status, priority_rank, created_at, updated_at, owner_env_id, owner_thread_id FROM lane`),
      /UNIQUE constraint failed/);
    db.exec(`INSERT INTO lane (id, slug, name, status, priority_rank, created_at, updated_at)
      VALUES ('defaults', 'defaults', 'Defaults', 'active', 0, 'fixture', 'fixture')`);
    assert.equal(migrated.getLaneBySlug("defaults")?.role, "lane");
    assert.equal(migrated.createLane({ slug: "fixture-memory", name: "Fixture memory", role: "memory" }).role, "memory");
    assert.equal(migrated.createLane({ slug: "fixture-perception", name: "Fixture perception", role: "perception" }).role, "perception");
  });
}
