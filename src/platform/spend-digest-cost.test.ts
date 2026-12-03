import assert from "node:assert/strict";
import test from "node:test";
import { semonSourceFreshness } from "./freshness.ts";
import { semonDigestCost, semonDigestCostWithEstimates } from "./spend-digest-cost.fixture.ts";
import { normalizeUtcTimestamp, parseSemonDigestCost, semonPlanSpend } from "./spend-digest-cost.ts";

test("Semon provider freshness ages from last ingest and preserves reported status and cause", () => {
  const base = semonDigestCost();
  const payload = { ...base, freshness: { ...base.freshness,
    as_of_utc: "2026-12-02T12:00:00Z", stale_threshold_minutes: 120, stale_sources: ["antigravity", "t3"],
    manifest_mtime_utc: "2026-12-02T11:59:00Z", generation: 42,
    warehouse_cursor_phase: { phase: "inventory", snapshot: 8, after_ordinal: 336, through_ordinal: 500 },
    sources: {
      claude: { last_ingest_utc: "2026-12-02 10:00:00+00", age_minutes: 1, status: "fresh", cause: null },
      codex: { last_ingest_utc: "2026-12-02 11:55:00+00:00", age_minutes: 0, status: "fresh", cause: null },
      antigravity: { last_ingest_utc: "2026-12-02T11:45:00Z", age_minutes: 240, status: "stale", cause: "collector_lag" },
      kiro: { last_ingest_utc: null, age_minutes: null, status: "missing", cause: null },
      t3: { last_ingest_utc: "2026-12-02T11:59:00Z", age_minutes: 1, status: "stale", cause: null },
    },
  } };
  const parsed = parseSemonDigestCost(payload);
  assert.deepEqual(parsed.freshness, payload.freshness);
  const sources = semonSourceFreshness(parsed, "2026-12-02T12:00:00Z");
  assert.deepEqual(sources.map(({ source, status, stale, cause }) => [source, status, stale, cause]), [
    ["Semon · Claude", "fresh", false, null], ["Semon · Codex", "fresh", false, null],
    ["Semon · Antigravity", "stale", true, "collector_lag"], ["Semon · Kiro", "missing", true, null], ["Semon · T3", "stale", true, null],
  ]);
  assert.equal(sources[0]?.lastSuccessAt, "2026-12-02T10:00:00.000Z");
  assert.equal(sources[1]?.lastSuccessAt, "2026-12-02T11:55:00.000Z");
  assert.equal(sources[3]?.lastSuccessAt, null);
  assert(sources.every((source) => !Object.hasOwn(source, "ageMinutes")));
  assert.equal(semonSourceFreshness(parsed, "2026-12-02T12:00:01Z")[0]?.status, "coverage_unknown");
});

test("pre-provider snapshots use the Antigravity and spend-step timestamps", () => {
  const parsed = parseSemonDigestCost(semonDigestCost());
  const sources = semonSourceFreshness(parsed, "2026-12-02T02:40:00Z");
  assert.deepEqual(sources.map(({ source, stale }) => [source, stale]), [
    ["Semon · Antigravity", false], ["Semon · Spend steps", false],
  ]);
  assert.equal(normalizeUtcTimestamp("2026-12-02 00:40:00.123456+00"), "2026-12-02T00:40:00.123Z");
  assert.equal(normalizeUtcTimestamp("2026-12-02T00:45:00Z"), "2026-12-02T00:45:00.000Z");
});

test("Semon cost payload accepts unknown coverage and quiet sources and exposes today's plan allocation", () => {
  const digest = semonDigestCostWithEstimates();
  const parsed = parseSemonDigestCost({ ...digest, freshness: { ...digest.freshness, sources: {
    kiro: { last_ingest_utc: null, age_minutes: null, status: "coverage_unknown", cause: "Fixture route unverified" },
    codex: { last_ingest_utc: null, age_minutes: null, status: "quiet", cause: null },
  } } });
  assert.equal(parsed.freshness.sources?.["kiro"]?.status, "coverage_unknown");
  assert.equal(parsed.freshness.sources?.["codex"]?.status, "quiet");
  assert.deepEqual(semonPlanSpend(parsed, parsed.date_utc), { name: "Google AI Ultra", todayUsd: 0.29, dailyUsd: 8.06 });
  assert.equal(semonPlanSpend(parsed, "2026-12-03"), null);
  assert.equal(semonPlanSpend({ ...parsed, antigravity_views: { plan_amortized: { plan_name: "Fixture", today_prorated_usd: -1 } } },
    parsed.date_utc), null);
});
