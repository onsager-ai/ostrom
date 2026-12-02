import assert from "node:assert/strict";
import test from "node:test";
import { semonDigestCost } from "./spend-digest-cost.fixture.ts";
import { normalizeUtcTimestamp, parseSemonDigestCost, semonSourceFreshness } from "./spend-digest-cost.ts";

test("Semon per-provider freshness is parsed and marked stale by status and the strict two-hour age", () => {
  const base = semonDigestCost();
  const payload = { ...base, freshness: { ...base.freshness, sources: {
    claude: { last_ingest_utc: "2026-12-02 10:00:00+00", age_minutes: 120, status: "fresh", cause: null },
    antigravity: { last_ingest_utc: "2026-12-02T08:00:00Z", age_minutes: 240, status: "stale", cause: "collector_lag" },
    kiro: { last_ingest_utc: null, age_minutes: null, status: "missing", cause: "no_rows" },
  } } };
  const parsed = parseSemonDigestCost(payload);
  assert.equal(parsed.freshness.stale_threshold_minutes ?? 120, 120);
  const sources = semonSourceFreshness(parsed, "2026-12-02T12:00:00Z");
  assert.equal(sources[0]?.source, "Semon · Claude");
  assert.equal(sources[0]?.stale, false);
  assert.equal(sources[1]?.stale, true);
  assert.equal(sources[1]?.cause, "collector_lag");
  assert.equal(sources[2]?.source, "Semon · Kiro");
  assert.equal(sources[2]?.stale, true);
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
