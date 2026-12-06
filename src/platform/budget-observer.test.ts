import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { readSpendSummary } from "./budget-observer.ts";
import { generateOwnerDigest } from "./digest.ts";
import { evaluatePolicyAndHealth } from "./policy-observer.ts";
import { PlatformStore } from "./store.ts";
import type { SpendRollup } from "./types.ts";

const now = "2026-11-27T13:00:00Z";
const filter = { scopeKind: "team", scopeId: null, period: "weekly", source: "semon" } as const;
const policy = { ...filter, capUsd: 10, warnPct: 70, spendSource: "semon" } as const;

function fixture(t: TestContext) {
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  const lane = store.createLane({ name: "Platform", slug: "platform" });
  const agent = store.upsertAgent({ id: "worker", label: "Worker", role: "worker", connectorKind: "t3", hostId: "east",
    laneId: lane.id, externalRef: "environment/thread", status: "active" });
  const addRun = (id: string, semonSessionUid: string | null, startedAt = "2026-11-27T12:00:00Z") => store.upsertRun({
    id, agentId: agent.id, laneId: lane.id, connectorKind: "t3", hostId: agent.hostId,
    status: "completed", externalRunRef: id, startedAt, semonSessionUid,
  });
  return { store, addRun, lane, agent };
}

test("budget summaries use UTC calendar windows and deduplicate session UIDs without mixing metrics", (t) => {
  const { store, addRun, lane, agent } = fixture(t);
  addRun("one", "uid-a", "2026-11-23T00:00:00Z");
  addRun("repeat", "uid-a");
  addRun("two", "uid-b");
  addRun("three", "uid-c");
  addRun("old", "outside", "2026-11-22T23:59:59Z");
  const save = (sessionUid: string, usdEst: number | null, sourceReportedUsd: number | null, billedUsd: number | null) =>
    store.upsertSpendSnapshot({ sessionUid, source: "semon", coverage: "complete", usdEst, sourceReportedUsd, billedUsd });
  save("uid-a", 7, 4, 3);
  save("uid-b", 6, 5, null);
  save("outside", 20, null, null);
  save("unlinked", 100, 100, 100);

  const summary = readSpendSummary(store, filter, now);
  assert.equal(summary.since, "2026-11-23T00:00:00.000Z");
  assert.equal(summary.sessionCount, 3);
  assert.equal(summary.snapshotCount, 2);
  assert.equal(summary.unpricedCount, 1);
  assert.equal(summary.incompleteCount, 1);
  assert.equal(summary.coverage, "partial");
  assert.equal(summary.sourceCoverage, "complete");
  assert.equal(summary.usdEst, 13);
  assert.equal(summary.sourceReportedUsd, 9);
  assert.equal(summary.billedUsd, 3);
  assert.equal(summary.preferredUsd, 8);
  assert.equal(summary.billedCount, 1);
  assert.equal(summary.reportedCount, 1);
  assert.equal(readSpendSummary(store, { ...filter, scopeKind: "lane", scopeId: lane.id }, now).preferredUsd, 8);
  assert.equal(readSpendSummary(store, { ...filter, scopeKind: "agent", scopeId: agent.id }, now).preferredUsd, 8);

  const daily = readSpendSummary(store, { ...filter, period: "daily" }, now);
  assert.equal(daily.billedUsd, null);
  assert.equal(daily.usdEst, 6);
  assert.equal(readSpendSummary(store, { ...filter, period: "monthly" }, now).usdEst, 33);
  const missing = readSpendSummary(store, { ...filter, source: "magpie" }, now);
  assert.equal(missing.status, "unavailable");
  assert.equal(missing.preferredUsd, null);
  assert.equal(missing.unpricedCount, 3);
});

test("spend falls back to the matching rollup only when per-run snapshots are absent", (t) => {
  const { store, addRun } = fixture(t);
  const rollup: SpendRollup = {
    ...filter, since: "2026-11-23T00:00:00.000Z", until: "2026-11-27T12:00:00.000Z",
    sessionCount: 5, unpricedCount: 0, incompleteCount: 0, coverage: "complete", usdEst: 10,
    sourceReportedUsd: 8, billedUsd: 6, preferredUsd: 12, snapshotId: "generation", asOf: "2026-11-27T11:00:00.000Z",
    observedAt: "2026-11-27T12:00:00.000Z",
  };
  const read = () => readSpendSummary(store, filter, now);
  assert.equal(read().status, "unavailable");
  store.upsertSpendRollup(rollup);
  assert.deepEqual(read(), {
    ...filter, since: rollup.since, until: "2026-11-27T13:00:00.000Z", status: "available", coverage: "complete",
    rollupPaused: true, sourceCoverage: "complete", sessionCount: 5, snapshotCount: 5, staleSnapshotCount: 0, unpricedCount: 0,
    incompleteCount: 0, unlinkedRunCount: 0, missingSnapshotCount: 0, incompleteRunCount: 0,
    usdEst: 10, sourceReportedUsd: 8, billedUsd: 6, preferredUsd: 12, estimatedCount: 0, reportedCount: 0, billedCount: 0,
    snapshotId: rollup.snapshotId, asOf: rollup.asOf, observedAt: rollup.observedAt,
  });
  store.upsertBudget({ ...policy, period: "monthly" });
  store.upsertSpendRollup({ ...rollup, period: "monthly", since: "2026-11-01T00:00:00.000Z" });
  for (const window of ["01:00Z", "13:00Z", "weekly"] as const) {
    const lines = generateOwnerDigest(store, { now, window }).markdown.split("\n").filter((line) => line.includes("Estimated USD"));
    assert.equal(lines.length, 2);
    assert.ok(lines.every((line) => line.endsWith(`as of ${rollup.observedAt}, rollup paused`)));
  }
  assert.equal(readSpendSummary(store, filter, "2026-11-28T12:00:00.000Z").coverage, "complete");
  const old = readSpendSummary(store, filter, "2026-11-28T12:00:00.001Z");
  assert.equal(old.status, "available");
  assert.equal(old.staleSnapshotCount, 5);
  assert.equal(old.coverage, "partial");
  assert.equal(readSpendSummary(store, filter, "2026-11-30T13:00:00Z").status, "unavailable");

  for (const incomplete of [{ unpricedCount: 1 }, { incompleteCount: 1 }, { coverage: "partial" }]) {
    store.upsertSpendRollup({ ...rollup, ...incomplete });
    assert.equal(read().coverage, "partial");
  }
  const { preferredUsd, ...withoutPreferred } = rollup;
  store.upsertSpendRollup(withoutPreferred);
  assert.equal(read().preferredUsd, 6);
  store.upsertSpendRollup({ ...withoutPreferred, usdEst: null, sourceReportedUsd: null, billedUsd: null });
  assert.equal(read().coverage, "unknown");

  store.upsertSpendRollup(rollup);
  addRun("one", "uid");
  store.upsertSpendSnapshot({ sessionUid: "uid", source: "semon", usdEst: 3, coverage: "complete" });
  assert.equal(read().preferredUsd, 3);
  assert.equal(read().snapshotCount, 1);
  assert.equal(read().observedAt, undefined);
});

test("a partial or stale rollup cannot clear budget alerts", (t) => {
  const { store } = fixture(t);
  store.upsertBudget(policy);
  const rollup: SpendRollup = {
    ...filter, since: "2026-11-23T00:00:00Z", until: now, observedAt: now,
    sessionCount: 10, unpricedCount: 0, incompleteCount: 0, coverage: "partial",
    usdEst: 12, sourceReportedUsd: null, billedUsd: null, asOf: null, snapshotId: null,
  };
  const alerts = () => evaluatePolicyAndHealth(store, { now }).policyAlerts.length;
  store.upsertSpendRollup(rollup);
  assert.equal(alerts(), 2);
  store.upsertSpendRollup({ ...rollup, usdEst: 1 });
  assert.equal(alerts(), 2);
  store.upsertSpendRollup({ ...rollup, usdEst: 1, coverage: "complete", observedAt: "2026-11-26T12:00:00Z" });
  assert.equal(alerts(), 2);
  store.upsertSpendRollup({ ...rollup, usdEst: 1, coverage: "complete" });
  assert.equal(alerts(), 0);
});

test("budget warnings and breaches dedupe, survive incomplete recovery, and resolve on confirmed recovery or disable", (t) => {
  const { store, addRun } = fixture(t);
  addRun("one", "uid");
  store.upsertBudget(policy);
  const save = (usdEst: number | null) => store.upsertSpendSnapshot({ sessionUid: "uid", source: "semon",
    coverage: "complete", usdEst });
  const read = () => evaluatePolicyAndHealth(store, { now });
  assert.equal(read().events.length, 0);
  save(7);
  assert.deepEqual(read().events.map((event) => event.summary), ["team weekly budget warning reached (USD 7 of 7)"]);
  save(10);
  assert.deepEqual(read().events.map((event) => event.summary), ["team weekly budget cap reached (USD 10 of 10)"]);
  assert.equal(read().events.length, 0);
  const digest = generateOwnerDigest(store, { now, window: "weekly" });
  assert.match(digest.markdown, /Estimated USD 10 · Reported USD unknown · Billed USD unknown · Coverage complete/);
  assert.equal(digest.sections.policyAlerts.length, 2);
  save(null);
  assert.equal(read().policyAlerts.length, 2);
  save(8);
  assert.equal(read().policyAlerts.length, 1);
  save(1);
  assert.equal(read().policyAlerts.length, 0);
  save(11);
  assert.equal(read().events.length, 2);
  store.upsertBudget({ ...policy, enabled: false });
  assert.equal(read().policyAlerts.length, 0);
});

test("unlinked and missing-snapshot runs keep a budget alert open until spend coverage is complete", (t) => {
  const { store, addRun } = fixture(t);
  addRun("one", "uid-a");
  store.upsertBudget(policy);
  const save = (sessionUid: string, usdEst: number) =>
    store.upsertSpendSnapshot({ sessionUid, source: "semon", coverage: "complete", usdEst });
  const read = () => evaluatePolicyAndHealth(store, { now });
  save("uid-a", 12);
  assert.equal(read().policyAlerts.length, 2);
  addRun("unlinked", null);
  addRun("missing", "uid-b");
  save("uid-a", 1);
  const partial = readSpendSummary(store, filter, now);
  assert.equal(partial.unlinkedRunCount, 1);
  assert.equal(partial.missingSnapshotCount, 1);
  assert.equal(partial.coverage, "partial");
  assert.equal(read().policyAlerts.length, 2);
  assert.equal(evaluatePolicyAndHealth(store, { now: "2026-11-30T13:00:00Z" }).policyAlerts.length, 2);
  store.linkRunSemonSession("unlinked", "uid-a");
  save("uid-b", 1);
  store.markSemonRefreshFailed(["uid-a"]);
  assert.equal(readSpendSummary(store, filter, now).coverage, "partial");
  assert.equal(read().policyAlerts.length, 2);
  save("uid-a", 1);
  assert.equal(readSpendSummary(store, filter, now).coverage, "complete");
  assert.equal(read().policyAlerts.length, 0);
});
