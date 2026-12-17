import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { AlertConditionObservation } from "./alert-conditions.ts";
import { latestPlatformSchemaVersion } from "./migrations.ts";
import { PlatformStore } from "./store.ts";

const source = "example-source";
const labels = { alertname: "ExampleAlert", instance: "example-a", severity: "warning" };
const first = "2026-12-10T00:00:00.000000001Z";
const next = "2026-12-10T00:00:00.000000002Z";
const repeat = "2026-12-10T00:02:00.000000000Z";
const end = "2026-12-10T00:03:00.000000000Z";
const firing = { source, labels, startsAt: first, status: "firing" } as const satisfies AlertConditionObservation;
const resolved = { source, labels, startsAt: first, status: "resolved", resolvedAt: end } as const satisfies AlertConditionObservation;

function memory(t: TestContext) {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  return store;
}

test("an alert keeps its identity across groups, label order and equivalent source times", (t) => {
  const store = memory(t);
  const sibling = { ...firing, labels: { ...labels, instance: "example-b" }, startsAt: next };
  for (const item of [firing, sibling]) store.recordAlertCondition(item);
  for (const item of [sibling, { ...firing, labels: { severity: "warning", instance: "example-a", alertname: "ExampleAlert" },
    startsAt: "2026-12-10T01:00:00.000000001+01:00" }]) store.recordAlertCondition(item);
  store.recordAlertCondition({ ...firing, source: "other-example-source" });
  store.recordAlertCondition({ ...firing, observedAt: repeat });

  assert.deepEqual(store.getAlertCondition(source, labels), {
    startsAt: first, count: 2, lastSeen: repeat, resolvedAt: null, annotations: {},
  });
  assert.deepEqual(store.getAlertCondition(source, sibling.labels), {
    startsAt: next, count: 1, lastSeen: next, resolvedAt: null, annotations: {},
  });
  assert.equal(store.getAlertCondition("other-example-source", labels)?.count, 1);
});

test("annotation changes without a new source time leave firing state unchanged", (t) => {
  const store = memory(t);
  const initial = { ...firing, annotations: { summary: "Initial" } };
  store.recordAlertCondition(initial);
  store.recordAlertCondition({ ...firing, annotations: { summary: "Changed" } });
  store.recordAlertCondition({ ...firing, observedAt: first, annotations: { summary: "Changed" } });
  assert.deepEqual(store.getAlertCondition(source, labels), {
    startsAt: first, count: 1, lastSeen: first, resolvedAt: null, annotations: { summary: "Initial" },
  });
});

test("an undated retry cannot add a firing after a timestamped first detection", (t) => {
  const store = memory(t);
  const latest = { ...firing, observedAt: repeat, annotations: { summary: "Latest" } };
  store.recordAlertCondition(latest);
  store.recordAlertCondition({ ...firing, annotations: { summary: "Changed" } });
  assert.deepEqual(store.getAlertCondition(source, labels), {
    startsAt: first, count: 1, lastSeen: repeat, resolvedAt: null, annotations: { summary: "Latest" },
  });
});

test("distinct source times count once and older observations cannot replace the latest details", (t) => {
  const store = memory(t);
  store.recordAlertCondition(firing);
  store.recordAlertCondition({ ...firing, observedAt: repeat, annotations: { summary: "Latest" } });
  store.recordAlertCondition({
    ...firing, observedAt: "2026-12-10T01:02:00+01:00", annotations: { summary: "Changed" },
  });
  store.recordAlertCondition({ ...firing, observedAt: next, annotations: { summary: "Earlier" } });
  store.recordAlertCondition({ ...firing, observedAt: next, annotations: { summary: "Changed" } });
  assert.deepEqual(store.getAlertCondition(source, labels), {
    startsAt: first, count: 3, lastSeen: repeat, resolvedAt: null, annotations: { summary: "Latest" },
  });
});

test("explicit resolution closes one occurrence and only a newer occurrence can reopen", (t) => {
  const store = memory(t);
  store.recordAlertCondition(firing);
  store.recordAlertCondition(resolved);
  store.recordAlertCondition(resolved);
  store.recordAlertCondition({ ...firing, observedAt: repeat });
  assert.deepEqual(store.getAlertCondition(source, labels), {
    startsAt: first, count: 1, lastSeen: first, resolvedAt: end, annotations: {},
  });

  store.recordAlertCondition({ ...firing, startsAt: next });
  store.recordAlertCondition(resolved);
  store.recordAlertCondition({ ...firing, observedAt: repeat });
  assert.deepEqual(store.getAlertCondition(source, labels), {
    startsAt: next, count: 1, lastSeen: next, resolvedAt: null, annotations: {},
  });
});

test("resolution delivered before firing records a closed occurrence without inventing firing evidence", (t) => {
  const store = memory(t);
  store.recordAlertCondition(firing);
  store.recordAlertCondition({ ...resolved, startsAt: next });
  store.recordAlertCondition({ ...firing, startsAt: next });
  store.recordAlertCondition(resolved);
  assert.deepEqual(store.getAlertCondition(source, labels), {
    startsAt: next, count: 0, lastSeen: null, resolvedAt: end, annotations: null,
  });
});

test("receipts survive reopening the database and roll back with condition state", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-alert-conditions-"));
  const path = join(directory, "platform.sqlite");
  const firstStore = PlatformStore.open(path);
  try {
    firstStore.recordAlertCondition(firing);
  } finally {
    firstStore.close();
  }
  const store = PlatformStore.open(path);
  const db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  assert.equal(store.getAlertCondition(source, labels)?.count, 1);
  store.recordAlertCondition({ ...firing, observedAt: first });
  assert.equal(store.getAlertCondition(source, labels)?.count, 1);

  db.exec(`CREATE TRIGGER reject_condition_update BEFORE UPDATE OF count ON alert_condition
    BEGIN SELECT raise(ABORT, 'condition rejected'); END`);
  assert.throws(() => store.recordAlertCondition({ ...firing, observedAt: repeat }), /condition rejected/);
  assert.equal(store.getAlertCondition(source, labels)?.count, 1);
  db.exec("DROP TRIGGER reject_condition_update");
  store.recordAlertCondition({ ...firing, observedAt: repeat });
  assert.equal(store.getAlertCondition(source, labels)?.count, 2);
  store.recordAlertCondition(resolved);
  assert.equal(db.prepare("SELECT count(*) AS count FROM alert_condition_evidence").get()?.["count"], 0);
});

test("marker-only rollback and schema 60 reapply preserve alert and weekly-plan state", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-alert-plan-rollback-"));
  const path = join(directory, "platform.sqlite");
  const store = PlatformStore.open(path);
  const lane = store.createLane({ slug: "alerts", name: "Alerts" });
  store.createWeeklyPlanDraft({ lane: "alerts", weekStart: "2026-12-07", author: "fixture", requestId: "draft-1",
    changeReason: "Initial plan", expectedRevisionId: null, objective: "Retain plan history", scopeRefs: [],
    keyResults: [{ id: "kr-1", title: "Retain records", metricName: "Rows", metricUnit: "rows", target: 1,
      comparison: ">=", evidence: "Review the retained rows" }] });
  store.recordAlertCondition(firing);
  store.recordAlertCondition({ ...firing, observedAt: repeat });
  store.close();

  const db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  db.exec("DELETE FROM platform_schema_version WHERE version >= 60");
  assert.equal(db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], 59);
  assert.equal(db.prepare("SELECT count(*) AS count FROM weekly_plan_revision").get()?.["count"], 1);
  assert.equal(db.prepare("SELECT count(*) AS count FROM alert_condition").get()?.["count"], 1);
  assert(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name = 'weekly_plan_revision_no_update'").get());
  assert(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name = 'weekly_plan_no_delete'").get());
  assert.throws(() => db.exec("UPDATE weekly_plan_revision SET change_reason = 'changed'"), /append-only/);
  assert.throws(() => db.exec("DELETE FROM weekly_plan"), /identity is immutable/);

  const reapplied = PlatformStore.open(path);
  t.after(() => reapplied.close());
  assert.equal(db.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], latestPlatformSchemaVersion);
  assert.equal(db.prepare("SELECT version FROM platform_schema_version WHERE version = 60").get()?.["version"], 60);
  assert.equal(reapplied.getAlertCondition(source, labels)?.count, 2);
  reapplied.recordAlertCondition({ ...firing, observedAt: repeat });
  assert.equal(reapplied.getAlertCondition(source, labels)?.count, 2);
  assert.equal(reapplied.listWeeklyPlans("2026-12-07", lane.slug, 10, null).plans.length, 1);
});
