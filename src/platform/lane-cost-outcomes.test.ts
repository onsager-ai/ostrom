import assert from "node:assert/strict";
import { test } from "node:test";

import { laneReportingWindow, readLaneCostOutcomes } from "./lane-cost-outcomes.ts";
import { parseSemonSpendLaneDaily } from "./semon-api.ts";
import { semonSpendLaneDailyFixture } from "./semon-api.fixture.ts";
import { PlatformStore } from "./store.ts";

const now = Date.parse("2026-12-07T01:00:00Z");
const midnight = (date: string) => `${date}T00:00:00.000Z`;
const cutoff = "2026-12-03T12:00:00.000Z";

test("rollover clips both edges and keeps partial-day pricing and attribution separate", async (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  store.createLane({ slug: "example-primary", name: "Example primary" });
  const report = parseSemonSpendLaneDaily(semonSpendLaneDailyFixture());
  const read = (from: string, to: string) => readLaneCostOutcomes(store,
    { readLaneDaily: async () => ({ status: "ok", report }) }, laneReportingWindow(now, from, to), null);

  const rollover = await read("2026-11-04", "2026-12-05");
  assert.equal(rollover.spendStatus, "partial");
  assert.equal(rollover.spendStale, true);
  assert.equal(rollover.spendAsOf, cutoff);
  assert.equal(rollover.spendSource?.snapshotAgeSeconds, report.snapshot_age_seconds);
  assert.equal(rollover.laneMapStatus, "configured");
  assert.equal(rollover.laneMapRevision, report.lane_map_revision);
  assert.equal(rollover.completeDays, 28);
  assert.deepEqual(rollover.observedWindow, { start: midnight("2026-11-05"), end: cutoff });
  assert.deepEqual(rollover.uncovered, [
    { start: midnight("2026-11-04"), end: midnight("2026-11-05") },
    { start: cutoff, end: midnight("2026-12-05") },
  ]);
  assert.equal(rollover.lanes[0]?.cost?.exactUsd, 1);
  assert.equal(rollover.lanes[0]?.costPerOutcomeUsd, null);
  assert.match(rollover.lanes[0]!.outcome.reason, /O1–O6/);
  assert.equal(rollover.unassigned, null);
  assert.deepEqual(rollover.partialDay, {
    start: midnight("2026-12-03"), end: cutoff, lanes: [],
    unassigned: {
      exactUsd: null, proxyUsd: 2, subscriptionListUsd: 3, pointEstimateUsd: 5, cacheUnknownRangeUsd: [0.4, 0.6],
      totalTokens: 250, unpricedTokens: 75, pricedSteps: 1, unpricedSteps: 1,
      cacheUnknownTokens: 75, cacheUnknownSteps: 1, usageRows: 3, planUsd: null,
    },
  });

  const closed = await read("2026-12-02", "2026-12-03");
  assert.equal(closed.completeDays, 1);
  assert.equal(closed.spendStatus, "observed");
  assert.deepEqual(closed.uncovered, []);
  assert.equal(closed.partialDay, null);
  assert.equal(closed.unassigned, null);

  const noUsage = await read("2026-12-01", "2026-12-02");
  assert.equal(noUsage.spendStatus, "observed");
  assert.equal(noUsage.lanes[0]?.costStatus, "no_usage");
  assert.equal(noUsage.lanes[0]?.cost, null);

  for (const [from, to] of [["2026-11-04", "2026-11-05"], ["2026-12-04", "2026-12-05"], ["2026-12-05", "2026-12-06"]] as const) {
    const missing = await read(from, to);
    assert.equal(missing.spendStatus, "missing");
    assert.deepEqual(missing.uncovered, [{ start: midnight(from), end: midnight(to) }]);
    assert.equal(missing.completeDays, 0);
    assert.equal(missing.observedWindow, null);
    assert.equal(missing.partialDay, null);
    assert.equal(missing.lanes[0]?.cost, null);
  }
});

test("complete-day unassigned usage stays visible under a lane filter", async (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  store.createLane({ slug: "example-primary", name: "Example primary" });
  const report = parseSemonSpendLaneDaily(semonSpendLaneDailyFixture());
  const asOf = midnight("2026-12-04");
  const completed = parseSemonSpendLaneDaily({
    ...report, as_of: asOf, stale: false, snapshot_age_seconds: 1, window: { ...report.window, end: asOf },
    days: report.days.map((day) => day.date === "2026-12-03" ? { ...day, coverage: "complete" } : day),
  });
  const window = laneReportingWindow(now, "2026-12-02", "2026-12-04");
  const result = await readLaneCostOutcomes(store,
    { readLaneDaily: async () => ({ status: "ok", report: completed }) }, window, "example-primary");
  assert.equal(result.spendStatus, "observed");
  assert.equal(result.partialDay, null);
  assert.equal(result.unassigned?.usageRows, 3);
  assert.equal(result.unassigned?.proxyUsd, 2);
  assert.equal(result.lanes[0]?.cost?.totalTokens, 100);
  assert.equal(result.lanes[0]?.cost?.proxyUsd, null);
});

test("missing snapshots leave the selected window uncovered", async (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  store.createLane({ slug: "example-primary", name: "Example primary" });
  const window = laneReportingWindow(now, "2026-12-02", "2026-12-03");
  for (const client of [undefined, { readLaneDaily: async () => ({ status: "unavailable" as const }) }]) {
    const result = await readLaneCostOutcomes(store, client, window, null);
    assert.equal(result.spendStatus, "missing");
    assert.deepEqual(result.uncovered, [{ start: window.start, end: window.end }]);
    assert.equal(result.spendStale, null);
    assert.equal(result.laneMapStatus, "unknown");
    assert.equal(result.laneMapRevision, null);
    assert.equal(result.lanes[0]?.cost, null);
    assert.equal(result.lanes[0]?.costPerOutcomeUsd, null);
  }
});

test("producer slugs outside the roster stay unassigned in complete and partial days", async (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  store.createLane({ slug: "example-primary", name: "Example primary" });
  const report = parseSemonSpendLaneDaily(semonSpendLaneDailyFixture());
  const unknownLane = { ...report.days.at(-3)!.lanes[0]!, lane: "retired-example" };
  const withUnknown = parseSemonSpendLaneDaily({
    ...report,
    days: report.days.map((day) => {
      if (day.date === "2026-12-02") return { ...day, lanes: [...day.lanes, unknownLane] };
      if (day.date === "2026-12-03") return { ...day, lanes: [unknownLane, ...day.lanes] };
      return day;
    }),
  });
  const window = laneReportingWindow(now, "2026-12-02", "2026-12-05");
  const read = (report: typeof withUnknown) => readLaneCostOutcomes(store,
    { readLaneDaily: async () => ({ status: "ok", report }) }, window, "example-primary");
  const result = await read(withUnknown);
  assert.equal(result.lanes[0]?.cost?.exactUsd, 1);
  assert.equal(result.unassigned?.exactUsd, 1);
  assert.equal(result.partialDay?.unassigned?.exactUsd, 1);
  assert.equal(result.partialDay?.unassigned?.proxyUsd, 2);
  assert.deepEqual(result.partialDay?.lanes, []);

  const revision = await read({ ...withUnknown, lane_map_revision: "b".repeat(64) });
  assert.equal(revision.laneMapRevision, "b".repeat(64));
  assert.equal(revision.spendSource?.manifestGeneration, result.spendSource?.manifestGeneration);
  assert.equal(revision.spendAsOf, result.spendAsOf);

  const unconfigured = await read(parseSemonSpendLaneDaily({
    ...report, lane_map_revision: "unconfigured",
    days: report.days.map((day) => ({
      ...day, lanes: day.lanes.map((row) => ({ ...row, lane: "unassigned" })),
    })),
  }));
  assert.equal(unconfigured.laneMapStatus, "unconfigured");
  assert.equal(unconfigured.laneMapRevision, "unconfigured");
  assert.equal(unconfigured.lanes[0]?.costStatus, "missing");
  assert.equal(unconfigured.unassigned?.exactUsd, 1);
});

test("the pinned parser rejects incorrect bounds, missing dates and invalid pricing rows", () => {
  const report = parseSemonSpendLaneDaily(semonSpendLaneDailyFixture());
  for (const lane_map_revision of [undefined, report.manifest_generation, "configured", "A".repeat(64)]) {
    assert.throws(() => parseSemonSpendLaneDaily({ ...report, lane_map_revision }), /invalid lane_map_revision/);
  }
  assert.throws(() => parseSemonSpendLaneDaily({
    ...report, window: { ...report.window, end: report.generated_at },
  }), /invalid window/);
  assert.throws(() => parseSemonSpendLaneDaily({
    ...report, window: { ...report.window, start: "2026-11-05T00:00:00.000001Z" },
  }), /invalid window.start/);
  assert.throws(() => parseSemonSpendLaneDaily({
    ...report, days: report.days.slice(1),
  }), /invalid days/);
  const day = report.days.at(-2)!;
  assert.throws(() => parseSemonSpendLaneDaily({
    ...report, days: [...report.days.slice(0, -2), { ...day, coverage: "complete" }, report.days.at(-1)!],
  }), /invalid days/);
  const [row] = day.lanes;
  assert.throws(() => parseSemonSpendLaneDaily({
    ...report, days: [...report.days.slice(0, -2), { ...day,
      lanes: [{ ...row, cost: { ...row!.cost, metered_proxy_usd: -1 } }] }, report.days.at(-1)!],
  }), /invalid days.*metered_proxy_usd/);
});
