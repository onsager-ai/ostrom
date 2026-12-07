import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { recordControlModelEvaluation } from "./control-model-health.ts";
import { PlatformStore } from "./store.ts";
import { controlModelRuleIds } from "./types.ts";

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
  assert.equal(version(), 52);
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
  assert.equal(version(), 52);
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
  assert.equal(version(), 52);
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
  assert.equal(version(), 52);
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
  assert.equal(version(), 52);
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
  assert.equal(version(), 52);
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
    DELETE FROM platform_schema_version WHERE version = 52;`);
  const version = () => db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"];
  assert.equal(version(), 51);
  const oldWrite = db.prepare(`INSERT INTO capability_write_audit
    (occurred_at, capability_id, capability_name, interface, actor, target_id, outcome, error_code)
    VALUES (?, 'CAP-97', 'eta_start', 'http', 'fixture', NULL, 'succeeded', NULL)`);
  oldWrite.run("2026-01-01T00:00:00.000Z");
  const migrated = PlatformStore.open(path);
  assert.equal(version(), 52);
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
  db.exec("DELETE FROM platform_schema_version WHERE version = 52");
  assert.equal(version(), 51);
  oldWrite.run("2026-01-02T00:00:00.000Z");

  const reapplied = PlatformStore.open(path);
  t.after(() => reapplied.close());
  assert.equal(version(), 52);
  assert.deepEqual(reapplied.getIdentityKey(keyId), revoked);
  assert.deepEqual(reapplied.listCapabilityWriteAudit().find((row) => row.id === audit.id), audit);
  assert.equal(reapplied.listCapabilityWriteAudit().filter((row) => row.identityStatus === null).length, 2);
  db.prepare("DELETE FROM lane WHERE id = ?").run(lane.id);
  assert.equal(reapplied.getIdentityKey(keyId), null);
  assert.equal(reapplied.getIdentityKey(secondKeyId), null);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});
