import assert from "node:assert/strict";
import test from "node:test";
import { semonSourceFreshness } from "./freshness.ts";
import { semonDigestCost } from "./spend-digest-cost.fixture.ts";
import { normalizeUtcTimestamp, parseSemonDigestCost } from "./spend-digest-cost.ts";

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
  assert.deepEqual(sources.map(({ source, stale, error }) => [source, stale, error]), [
    ["Semon · Claude", false, null], ["Semon · Codex", false, null], ["Semon · Antigravity", true, "collector_lag"],
    ["Semon · Kiro", true, "missing"], ["Semon · T3", true, null],
  ]);
  assert.equal(sources[0]?.lastSuccessAt, "2026-12-02T10:00:00.000Z");
  assert.equal(sources[1]?.lastSuccessAt, "2026-12-02T11:55:00.000Z");
  assert.equal(sources[3]?.lastSuccessAt, null);
  assert(sources.every((source) => !Object.hasOwn(source, "ageMinutes")));
  assert.equal(semonSourceFreshness(parsed, "2026-12-02T12:00:01Z")[0]?.stale, true);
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
