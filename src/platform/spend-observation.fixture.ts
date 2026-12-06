import { semonCompletenessFixture, semonSpendFixture } from "./semon-api.fixture.ts";
import { semonDigestCostWithBillingHeadline } from "./spend-digest-cost.fixture.ts";
import type { PlatformStore } from "./store.ts";
import { dashboardSpendWindows, spendWindow } from "./types.ts";

export const spendObservationFixture = {
  now: "2026-12-04T14:20:00.000Z",
  daily: "2026-12-04T10:20:00.000Z",
  range: "2026-12-04T11:20:00.000Z",
  today: "2026-12-04T11:10:00.000Z",
  monthly: "2026-12-04T12:20:00.000Z",
  lane: "2026-12-03T13:20:00.000Z",
  digest: "2026-12-04T13:40:00.000Z",
  live: "2026-12-04T14:18:00.000Z",
  ingest: "2026-12-04T14:19:00.000Z",
};

export function seedSpendObservation(store: PlatformStore, scenario: "unequal" | "missing" | "empty") {
  const times = spendObservationFixture;
  const lane = store.createLane({ slug: "release-engineering", name: "Release Engineering" });
  if (scenario !== "empty") {
    const completeness = semonCompletenessFixture(times.now);
    completeness.sources.codex.last_ingest_utc = times.ingest;
    const live = semonSpendFixture(times.live);
    for (const [endpoint, generatedAt, report] of [
      ["completeness", times.now, completeness],
      ["spend", times.live, live],
    ] as const) {
      store.upsertSemonAnalyticsSnapshot({ endpoint, schemaVersion: report.schema, asiSnapshot: report.snapshot,
        generatedAt, fetchedAt: times.now, payloadJson: JSON.stringify(report) });
    }
  }
  if (scenario !== "unequal") return;

  store.setGoal({ laneId: lane.id, statement: "Ship a release", metricName: "Releases", metricTarget: 1 });
  store.completeGoal(lane.id);
  store.recordSemonDigestCost({ ...semonDigestCostWithBillingHeadline(), date_utc: times.now.slice(0, 10),
    generated_at_utc: times.digest, prev_7d_start_utc: "2026-11-27", prev_7d_end_utc: "2026-12-03" });
  const common = { source: "semon", sessionCount: 1, unpricedCount: 0, incompleteCount: 0,
    sourceReportedUsd: null, billedUsd: null, coverage: "complete", snapshotId: null } as const;
  store.upsertSpendRollup({ ...common, scopeKind: "team", scopeId: null, period: "daily",
    ...spendWindow("daily", times.daily), observedAt: times.daily, asOf: times.ingest, usdEst: 52.65, preferredUsd: 52.65,
    dashboardEstimate: { windows: dashboardSpendWindows(times.daily).map((window) =>
      window.key === "today" ? { ...window, usdEst: 52.65, methodTokens: { exact: 1, proxy: 0, range: 0 } } : window) },
    buckets: [
      { bucket: "2026-12-04", granularity: "day", source: "semon", pricedUsd: 52.65,
        pricedSteps: 1, unpricedSteps: 0, observedAt: times.range },
      { bucket: "2026-12-04T10", granularity: "hour", source: "semon", pricedUsd: 52.65,
        pricedSteps: 1, unpricedSteps: 0, observedAt: times.today },
      { bucket: "2026-12-03", granularity: "day", source: "semon", pricedUsd: null,
        pricedSteps: 0, unpricedSteps: 1, observedAt: "2026-12-04T13:20:00.000Z" },
      { bucket: "2026-12-04T11", granularity: "hour", source: "semon", pricedUsd: null,
        pricedSteps: 0, unpricedSteps: 1, observedAt: "2026-12-04T13:20:00.000Z" },
    ],
  });
  store.upsertSpendRollup({ ...common, scopeKind: "team", scopeId: null, period: "monthly",
    ...spendWindow("monthly", times.monthly), observedAt: times.monthly, asOf: null, usdEst: 0, preferredUsd: 0 });
  store.upsertSpendRollup({ ...common, scopeKind: "lane", scopeId: lane.id, period: "weekly",
    ...spendWindow("weekly", times.lane), observedAt: times.lane, asOf: null, usdEst: 17, preferredUsd: 17 });
}
