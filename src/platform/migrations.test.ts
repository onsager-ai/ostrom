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
  db.exec("DROP TABLE control_model_advisories; DELETE FROM platform_schema_version WHERE version = 49");
  const version = () => db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"];
  const existingSchema = () => db.prepare("SELECT * FROM sqlite_schema WHERE tbl_name <> 'control_model_advisories' ORDER BY name").all();
  const schema = existingSchema();
  assert.equal(version(), 48);

  const migrated = PlatformStore.open(path);
  assert.equal(version(), 49);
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
  db.exec("DELETE FROM platform_schema_version WHERE version = 49");
  assert.equal(version(), 48);
  assert.deepEqual(existingSchema(), schema);
  const reapplied = PlatformStore.open(path);
  t.after(() => reapplied.close());
  assert.equal(version(), 49);
  assert.deepEqual(reapplied.listControlModelAdvisories(), rows);
  assert.deepEqual(reapplied.getLaneBySlug(lane.slug), lane);
});
