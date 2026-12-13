import assert from "node:assert/strict";
import { test } from "node:test";

import { laneReportingWindow, readLaneCostOutcomes } from "./lane-cost-outcomes.ts";
import { parseSemonSpendV2 } from "./semon-api.ts";
import { semonSpendV2Fixture } from "./semon-api.fixture.ts";
import { PlatformStore } from "./store.ts";

test("lane spend requires exact, closed Semon bounds before using scope rows", async (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  store.createLane({ slug: "alpha", name: "Alpha" });
  const now = "2026-12-07T01:00:00Z";
  const window = laneReportingWindow(Date.parse(now), null, null);
  const fixture = semonSpendV2Fixture(now, { range: null, windowDay: window.lastDay });
  const [scope] = fixture.window.by_scope;
  const spend = { ...fixture.window, start: window.start, end: window.end, as_of: now, from_date: window.from,
    current: scope!, by_scope: [{ ...scope!, lane: "alpha" }], buckets: [] };
  for (const invalid of [
    { start: undefined },
    { start: "2026-11-30T00:00:00.000001Z" },
    { end: "2026-12-06T23:59:59Z" },
    { as_of: "2026-12-06T23:59:59Z" },
    { tz: "Asia/Shanghai" },
  ]) {
    const report = parseSemonSpendV2({ ...fixture, window: { ...spend, ...invalid } });
    const result = await readLaneCostOutcomes(store, { read: async () => ({ status: "ok", report, stale: false }) }, window, null);
    assert.equal(result.spendStatus, "missing");
    assert.match(result.spendReasons.join(" "), /bounds do not match/);
    assert.equal(result.lanes[0]?.cost, null);
    assert.equal(result.lanes[0]?.costPerOutcomeUsd, null);
  }

  const report = parseSemonSpendV2({ ...fixture,
    window: { ...spend, by_scope: [{ ...scope!, repo: null, unpriced_tokens: 2, unpriced_steps: 1 }] } });
  const result = await readLaneCostOutcomes(store, { read: async () => ({ status: "ok", report, stale: false }) }, window, "alpha");
  assert.equal(result.spendStatus, "partial");
  assert.equal(result.unassigned?.unpricedTokens, 2);
  assert.equal(result.lanes[0]?.costStatus, "missing");
  assert.equal(result.lanes[0]?.costPerOutcomeUsd, null);
});
