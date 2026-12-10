import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { offsetDay } from "./adoption.ts";
import type { SemonTasksV2 } from "./semon-api.ts";

export const semonFixtureUrl = "https://semon.example.test";
export const semonFixtureTime = "2026-12-04T12:00:00.000Z";
export const semonFixtureRepo = "example-org/example";

export function semonFixtureToken(directory: string, key = "readToken", mode = 0o600) {
  const tokenFile = join(directory, "semon-read-token.json");
  const token = randomUUID();
  writeFileSync(tokenFile, JSON.stringify({ [key]: token }), { mode });
  return { token, tokenFile };
}

const coverage = {
  total_tokens: 10, priced_tokens: 10, unpriced_tokens: 0, unpriced_pct: 0, priced_steps: 3, unpriced_steps: 0,
};
const cost = (usd: number) => ({
  exact_usd: usd, metered_exact_usd: usd, metered_exact_plus_proxy_usd: usd + 1, antigravity_list_usd: 2,
  exact_plus_proxy_usd: usd + 3, total_tokens: 10, unpriced_tokens: 0, priced_steps: 3, unpriced_steps: 0,
});

export function semonCompletenessFixture(generated = semonFixtureTime) {
  const ingest = (minutes: number) => ({
    lag_minutes: minutes, last_ingest_utc: new Date(Date.parse(generated) - minutes * 60_000).toISOString(),
  });
  return {
    schema: "semon-analytics-completeness/v1",
    generated_at_utc: generated, snapshot: "12", asi_schema_version: 3,
    sources: {
      antigravity: ingest(118), claude: ingest(300), codex: ingest(5),
      kiro: { last_ingest_utc: null, lag_minutes: null }, t3: ingest(1),
    },
    t3_sources: [{
      host: "alpha", coverage_start_utc: "2026-11-17T00:00:00Z", latest_interaction_utc: null,
      latest_run_utc: null, materialized_at_utc: ingest(1).last_ingest_utc,
    }],
    alerts: {
      claude_silent_over_24h_with_t3_runs: false, kiro_silent_over_24h_with_t3_runs: false, unpriced_exceeds_5pct: false,
    },
    pricing_24h: coverage,
  };
}

export function semonCheckpointsFixture(observedAt = semonFixtureTime) {
  const storeUpdatedAt = "2026-12-04T11:59:00Z";
  const row = (host: string, source: string) => ({
    host, source, kind: "harness", lastEventAt: storeUpdatedAt, lastIngestedAt: storeUpdatedAt,
    lagSeconds: 60, pendingBacklog: 0, status: "ok", cause: null,
  });
  return {
    schema: "semon-analytics-checkpoints/v1", observedAt, asiSnapshot: "13", storeUpdatedAt,
    sources: [
      row("workstation-a", "codex"),
      { ...row("workstation-b", "claude"), status: "quiet", lastEventAt: null, lastIngestedAt: null, lagSeconds: null },
      { ...row("server-a", "t3"), kind: "t3", lastIngestedAt: "2026-12-04T11:58:00Z", status: "lagging",
        pendingBacklog: 2, cause: "More input to process" },
      { ...row("workstation-a", "antigravity"), status: "thermal_paused", cause: "Host temperature" },
      { ...row("workstation-b", "antigravity"), status: "error", cause: "Publishing failed" },
    ],
    alerts: { anyPendingOlderThan120s: true, missingHeartbeatSources: ["server-a/t3", "server-b/unknown"] },
  };
}

export function semonSpendFixture(generated = semonFixtureTime) {
  const day = generated.slice(0, 10);
  return {
    schema: "semon-analytics-spend/v1", date_utc: day, generated_at_utc: generated, snapshot: "12", asi_schema_version: 3,
    totals: { today: cost(9), "24h": cost(16), "7d": cost(44), "30d": cost(126) },
    pricing_coverage: { today: coverage, prev_7d: coverage },
    freshness: {
      date_utc: day, generated_at_utc: generated, latest_activity_utc: generated,
      latest_step_utc: generated, latest_turn_utc: null, elapsed_day_fraction: 0.5,
    },
    completeness: semonCompletenessFixture(generated),
    by_lane: [{ lane: "example", ...cost(9) }],
    by_harness_model: [{ harness: "codex", model: "example-model", ...cost(9) }],
    buckets: { hourly_48h: [{ bucket: generated.slice(0, 13), ...cost(3) }], daily_90d: [{ bucket: day, ...cost(9) }] },
    antigravity_quota: {
      source: "unavailable", fetched_at_utc: null, stale: false,
      burn_proxy_5h_turns: 0, burn_proxy_5h_tokens: 0, burn_proxy_7d_tokens: 0, burn_proxy_as_of_utc: null, groups: [],
    },
  };
}

export function semonSpendV2Fixture(generated = semonFixtureTime, {
  range = "7d", tz = "UTC", granularity = "day", todayUsd = 0, windowDay = generated.slice(0, 10),
}: { range?: string | null; tz?: string; granularity?: "hour" | "day"; todayUsd?: number; windowDay?: string } = {}) {
  const { by_lane: _legacyLanes, ...v1 } = semonSpendFixture(generated);
  const { priced_steps: _priced, unpriced_steps: _unpriced, ...tokenCoverage } = coverage;
  const estimate = { usd_est: 4, usd_range: null, prev_7d_daily_avg_usd: 2 };
  const scope = { host: null, workspace: null, repo: `github.com/${semonFixtureRepo}`, thread_id: null };
  const scopeSpend = { ...scope, ...cost(4), ...estimate };
  const model = { harness: "codex", model: "example-model", cache_unknown: false, ...cost(4), ...estimate };
  const detail = { usd_est: 4, usd_range: null, tokens: 10 };
  const methods = { "exact:catalog": detail };
  const pricing = { ...tokenCoverage, priced_pct: 100, exact_pct: 100, exact_tokens: 10,
    proxy_pct: 0, proxy_tokens: 0, range_pct: 0, range_tokens: 0, unpriced_by_cause: {}, by_method: methods };
  const start = offsetDay(windowDay, range === "today" ? 0 : -6);
  const offset = tz === "Asia/Shanghai" ? "+08:00" : "+00:00";
  const pricedKey = granularity === "hour" ? `${windowDay}T14:00${offset}` : offsetDay(windowDay, -1);
  const partialKey = granularity === "hour" ? `${windowDay}T15:00${offset}` : windowDay;
  return {
    ...v1, schema: "semon-analytics-spend/v2",
    totals: { ...v1.totals, today: cost(todayUsd), same_time_yesterday: cost(2) },
    window: {
      range, tz, granularity, from_date: start, to_date: windowDay,
      current: { ...cost(4), total_tokens: 18, unpriced_tokens: 8, unpriced_steps: 2 }, prior_comparable: cost(3),
      by_scope: [{ ...scopeSpend, prior_exact_usd: 3 }], by_harness_model: [{ ...model, prior_exact_usd: 3 }],
      buckets: [
        { bucket: pricedKey, exact_usd: 4, metered_exact_plus_proxy_usd: 4, antigravity_list_usd: 0,
          exact_plus_proxy_usd: 4, total_tokens: 10, partial: false },
        { bucket: partialKey, exact_usd: 0, metered_exact_plus_proxy_usd: 0, antigravity_list_usd: 0,
          exact_plus_proxy_usd: 0, total_tokens: 8, partial: true },
      ],
    },
    by_scope: [scopeSpend], by_harness_model: [model],
    by_route: [{ route: "direct-api", access: "api", calls: 1, ...detail, by_method: methods }],
    by_scope_model: [{ ...scope, harness: model.harness, model: model.model, total_tokens: 10, unpriced_tokens: 0,
      usd_est: detail.usd_est, usd_range: detail.usd_range }],
    pricing_coverage: { today: pricing, prev_7d: pricing },
    billing_headline: {
      metered_cash: { today_usd: 4, prev_7d_daily_avg_usd: null, routes: [] },
      subscription_plans: [{ provider: "google_ai_ultra", label: "Google AI Ultra", monthly_usd: 250, daily_amortized_usd: 8,
        status: "recorded" }],
      subscription_list_equivalent: [{ route: "kiro", label: "Kiro", kind: "range",
        today_usd_min: 0, today_usd_max: 1, prev_7d_daily_avg_usd_min: 0, prev_7d_daily_avg_usd_max: 1 }],
    },
    quota_headroom: [{ provider: "codex", label: "Codex", summary: "50% used", used_pct: 50,
      remaining_pct: 50, reset_at_utc: null }],
    digest: {
      kiro_range: { today_tokens: 0, today_usd_midpoint: 0, today_usd_range: [0, 0], prev_7d_daily_tokens: 0,
        prev_7d_daily_usd_midpoint: 0, prev_7d_daily_usd_range: [0, 0], by_day: {}, excluded_from_ratio: true },
      eod_note: "End-of-day estimate from Semon.", markdown_lines: ["Semon spend"],
    },
  };
}

export function semonSpendCacheCohortFixture() {
  const report = semonSpendV2Fixture("2026-12-03T01:30:00.000Z", { range: "today", granularity: "hour" });
  // Cache fields from docs/reference/fixtures/spend-v2/today-utc.json at Semon 9dc65f14.
  const cache = {
    cache_estimated_steps: 1, cache_estimated_tokens: 1_000_000, cache_estimated_usd: 0.432110874255,
    cache_range_only_steps: 0, cache_range_only_tokens: 0, cache_unknown_steps: 1, cache_unknown_tokens: 1_000_000,
    cache_unknown_usd_range: [0.2, 8], usd_estimated: true,
  };
  const cohort = {
    ...cache, harness: "claude", model: "claude-opus-5-5", donor_model: "claude-opus-5-5", basis: "direct_model",
    method: "token_weighted_known_split", training_start_utc: "2026-12-02", training_end_utc_exclusive: "2026-12-09",
    historical_error: { kind: "guarded_backtest_aggregate_error", absolute_pct: 20.7, observed_signed_pct: 20.7,
      test_start_utc: "2026-12-02", test_end_utc_exclusive: "2026-12-06" },
  };
  const { today_usd_midpoint: _today, prev_7d_daily_usd_midpoint: _prior, ...kiroRange } = report.digest.kiro_range;
  return { ...report, digest: { ...report.digest, kiro_range: kiroRange },
    totals: { ...report.totals, today: { ...report.totals.today, ...cache },
      prev_7d: { ...report.totals["7d"], ...cache, daily_avg: { cache_estimated_usd: cache.cache_estimated_usd / 7 } } },
    window: { ...report.window, cache_estimation: [cohort], current: { ...report.window.current, ...cache } },
    pricing_coverage: {
      today: { ...report.pricing_coverage.today, cache_estimated_pct: 99.95861713250714, cache_estimation: [cohort] },
      prev_7d: { ...report.pricing_coverage.prev_7d, cache_estimation: [cohort] },
    },
  };
}

export function semonSpendWindowFixture(...args: Parameters<typeof semonSpendV2Fixture>) {
  const report = semonSpendV2Fixture(...args);
  const { window } = report;
  const cache = { cache_unknown_tokens: 4, cache_unknown_steps: 1, cache_unknown_usd_range: [1, 2] };
  const scope = window.by_scope[0]!;
  const model = window.by_harness_model[0]!;
  const emptyCost = { ...cost(0), metered_exact_plus_proxy_usd: 0, exact_plus_proxy_usd: 0,
    antigravity_list_usd: 0, priced_steps: 0, total_tokens: 0, prior_exact_usd: 0 };
  const route = { ...report.by_route[0]!, route: "gateway:codex", access: "subscription" };
  return {
    ...report,
    totals: { ...report.totals, today: { ...report.totals.today, ...cache } },
    window: {
      ...window,
      current: { ...window.current, total_tokens: 30, ...cache },
      prior_comparable: { ...window.prior_comparable, cache_unknown_usd_range: null },
      by_scope: [
        { ...scope, lane: " ALPHA ", exact_usd: 3, prior_exact_usd: 2, total_tokens: 10, antigravity_list_usd: 0 },
        { ...scope, ...emptyCost, lane: " Beta lane ", total_tokens: 12, unpriced_tokens: 8, unpriced_steps: 2, ...cache },
        { ...scope, lane: null, repo: null, exact_usd: 1, prior_exact_usd: 1, total_tokens: 8 },
      ],
      by_harness_model: [
        { ...model, antigravity_list_usd: 0 },
        { ...model, ...emptyCost, cache_unknown: true, total_tokens: 4, ...cache },
        { ...model, ...emptyCost, harness: "gamma", model: "gamma-model", total_tokens: 8, unpriced_tokens: 8, unpriced_steps: 2 },
        { ...model, ...emptyCost, harness: "antigravity", model: "beta-model", total_tokens: 4, antigravity_list_usd: 2 },
        { ...model, ...emptyCost, harness: "codex", model: "<synthetic>", total_tokens: 2, priced_steps: 3 },
        { ...model, ...emptyCost, harness: "gamma", model: " <placeholder> ", total_tokens: 2, priced_steps: 3 },
        { ...model, ...emptyCost, model: " " },
        { ...model, ...emptyCost, model: "zero-model" },
      ],
      by_route: [
        route,
        { ...route, route: "codex", access: " Subscription ", calls: 1, usd_est: null, ...cache },
        { ...route, route: "gateway:google_ultra", calls: 1, usd_est: 2 },
        { ...route, route: "google_ai_ultra", calls: 1, usd_est: 1, usd_range: [1, 3] },
        { ...route, route: "Unmatched:codex", calls: 1, usd_est: null, usd_range: [0, 1] },
        { ...route, route: "gateway:gamma", access: " Unknown ", calls: 2, usd_est: null, usd_range: [1, 2] },
        { ...route, route: "gateway:example-api", access: "api", calls: 1, usd_est: 1 },
      ],
    },
  };
}

export function semonSpendCacheEstimateFixture(...args: Parameters<typeof semonSpendV2Fixture>) {
  const report = semonSpendWindowFixture(...args);
  const { window } = report;
  const estimateSource = {
    harness: "codex", model: null, route: null, fallback_level: "harness",
    window_days: 7, window_start: offsetDay(window.from_date, -7), window_end: offsetDay(window.from_date, -1),
    sample_size: 12, shares: { fresh: 0.25, cache_read: 0.5, cache_write_5m: 0.25, cache_write_1h: 0 },
    estimate_backtest_error_pct: -5, backtest_window_start: offsetDay(window.from_date, -14),
    backtest_window_end: offsetDay(window.from_date, -8), backtest_sample_size: 8,
  };
  const cacheEstimate = {
    cache_estimated_usd: 6, usd_estimated: true, cache_estimated_tokens: 4, cache_estimated_steps: 1,
    cache_range_only_tokens: 0, cache_range_only_steps: 0,
    cache_estimate_sources: [
      estimateSource, { ...estimateSource, model: "example-model", route: "codex", fallback_level: "model", estimate_backtest_error_pct: 10 },
      estimateSource,
    ],
  };
  return {
    ...report,
    buckets: {
      ...report.buckets,
      hourly_48h: [{
        ...report.buckets.hourly_48h[0]!, bucket: `${offsetDay(window.to_date, -1)}T00`,
        exact_usd: 0, metered_exact_usd: 0, metered_exact_plus_proxy_usd: 0, exact_plus_proxy_usd: 0,
        priced_steps: 0, unpriced_steps: 1, cache_estimated_usd: 2,
      }],
    },
    window: {
      ...window, ...cacheEstimate,
      current: { ...window.current, ...cacheEstimate },
      prior_comparable: { ...window.prior_comparable, cache_estimated_usd: 2 },
      buckets: window.buckets.map((row, index) => index === 1 ? { ...row, ...cacheEstimate } : row),
      by_scope: [
        { ...window.by_scope[0]!, prior_cache_estimated_usd: 2 },
        { ...window.by_scope[1]!, ...cacheEstimate, cache_estimated_usd: 5 },
        { ...window.by_scope[2]!, cache_estimated_usd: 1 },
      ],
      by_harness_model: window.by_harness_model.map((row, index) => index === 1
        ? { ...row, ...cacheEstimate, prior_cache_estimated_usd: 2 } : row),
      by_route: window.by_route.map((row, index) => index === 1
        ? { ...row, ...cacheEstimate, prior_cache_estimated_usd: 2 } : row),
    },
  };
}

export function semonPilotFixture(generatedAt = semonFixtureTime) {
  const stats = { confirmed: 0, provisional: 1, inFlight: 0 };
  return {
    schema: "semon-pilot-attempts/v1", available: true, t3StoreAvailable: false, asiSnapshot: null,
    windowDays: 30, generatedAt, totals: { ...stats, unjoined: 1 },
    byCohort: [{
      jobKind: "repo-change", tier: "sol", ...stats, outcomes: { accepted: 1 }, failureReasons: {},
      timedAttempts: 1, medianActiveDurationMs: 45_000, medianEstMin: 1.5,
    }],
    attempts: [{
      host: "alpha", bucket: "provisional", attemptId: "attempt-a", attemptN: 1, lane: "example",
      jobKind: "repo-change", tier: "sol", model: "example-model", estMin: 1.5, dispatchedAt: generatedAt,
      handbackAt: generatedAt, earlyStopAt: null, outcome: "accepted", failureReason: null, verdict: null, headSha: null,
      parentThreadId: null, childThreadId: null, childRunId: null, runStatus: null, executedModel: null,
      runStartedAt: null, runCompletedAt: null, activeDurationMs: 45_000, durationSource: "wall_clock_ms",
    }],
    unjoined: [{ line: 5, host: null, event: null, reason: "malformed", tsUtc: null, attemptId: null, attemptN: null }],
  };
}

export function interactionCount(typedMessages: number) {
  return { typedMessages, cardAnswers: 2, cardPrompts: 3, secretPrompts: 1, secretSaved: 1 };
}

export function semonOwnerFixture(generatedAt = semonFixtureTime) {
  const source = {
    hostId: "alpha", coverageStartAt: "2026-11-17T00:00:00Z", latestInteractionAt: generatedAt, materializedAt: generatedAt,
  };
  return {
    schema: "semon-owner-interactions/v1", windowDays: 35, generatedAt, asiSnapshot: "gen-12",
    sources: [{ ...source, latestRunAt: generatedAt }],
    hosts: [{
      ...source, days: [
        { day: "2026-11-18", ...interactionCount(10) },
        { day: "2026-11-26", ...interactionCount(3) },
        { day: "2026-12-03", ...interactionCount(4) },
        { day: "2026-12-04", ...interactionCount(2) },
      ],
      hours: [{ hourUtc: generatedAt.slice(0, 13), ...interactionCount(2) }],
    }],
  };
}

export function semonTasksFixture() {
  const openedAt = "2026-12-04T11:00:00.000Z";
  const closedAt = "2026-12-04T11:20:00.000Z";
  const etaAt = "2026-12-04T11:30:00.000Z";
  const taskUsage = { workerActiveMinutes: 12.5, tokens: 1200, exactUsd: 0.03, exactPlusProxyUsd: 0.05 };
  const totals = {
    taskCount: 1, byStatus: { done: 1 }, plannedCount: 1, unplannedCount: 0, plannedShare: 1, unplannedShare: 0,
    ...taskUsage, estimateMinutes: 30, actualWallClockMinutes: 20, concurrentTaskOverlapCount: 0,
  };
  const emptyTotals = {
    taskCount: 0, byStatus: {}, plannedCount: 0, unplannedCount: 0, plannedShare: null, unplannedShare: null,
    workerActiveMinutes: 0, tokens: 0, exactUsd: 0, exactPlusProxyUsd: 0,
    estimateMinutes: 0, actualWallClockMinutes: 0, concurrentTaskOverlapCount: 0,
  };
  return {
    schema: "semon-analytics-tasks/v1", generatedAt: semonFixtureTime, asiSnapshot: "12", windowDays: 30, totals,
    byGoal: [
      { goalId: null, planned: false, totals: emptyTotals },
      { goalId: "goal-example", planned: true, totals },
    ],
    byLane: [{ lane: "example", totals, calibratedTaskCount: 1, calibrationRatio: 20 / 30 }],
    tasks: [{
      taskId: "task-example", goalId: "goal-example", planned: true, host: "alpha", lane: "example", threadId: "thread-example",
      openedAt, closedAt, status: "done", initialEtaAt: etaAt, etaAt, etaSource: "footer", etaRevisionCount: 0,
      estimateMinutes: 30, actualWallClockMinutes: 20, deltaMinutes: -10, isPastEta: false,
      etaCompliance: {
        status: "compliant", statusRepliesTotal: 1, withFooterEta: 1,
        withTextEtaOnly: 0, mismatchCount: 0, maxMismatchMinutes: null,
      },
      ...taskUsage, concurrentTaskOverlap: false,
      costAttributionCoverage: { attributedUsageRows: 3, pricedTokens: 900, pricedTokenFraction: 0.75 },
      replies: [
        { messageId: "message-status", kind: "status", host: "alpha", threadId: "thread-example",
          observedAt: "2026-12-04T11:10:00.000Z", goalId: "goal-example" },
        { messageId: "message-result", kind: "result", host: "alpha", threadId: "thread-example",
          observedAt: closedAt, goalId: "goal-example" },
      ],
    }],
  };
}

export function semonTasksV2Fixture(withCursors = false, windowDays = 30): SemonTasksV2 {
  const asOfMs = Date.parse(semonFixtureTime);
  const threadRef = { host: "host-a", threadId: "root-demo", parentThreadId: null, threadRole: "root" } as const;
  const childRef = { ...threadRef, threadId: "child-demo", parentThreadId: threadRef.threadId, threadRole: "delegated_child" } as const;
  const lane = "sample-lane";
  const rootSpend = {
    tokens: 50, pricedTokens: 50, cacheUnknownTokens: 0, unpricedTokens: 0,
    meteredExactUsd: 1, meteredProxyUsd: 0, subscriptionListUsd: 0,
    meteredUsageRows: 1, subscriptionUsageRows: 0, pricingCatalogVersion: "catalog-demo",
  };
  const childSpend = {
    ...rootSpend, tokens: 100, pricedTokens: 80, unpricedTokens: 20,
    meteredExactUsd: 2, meteredProxyUsd: 0.5, subscriptionListUsd: 4, subscriptionUsageRows: 1,
  };
  const spend = { ...childSpend, tokens: 150, pricedTokens: 130, meteredExactUsd: 3, meteredUsageRows: 2 };
  const totals = {
    taskCount: 1, byStatus: { done: 1 }, plannedCount: 1, unplannedCount: 0, plannedShare: 1, unplannedShare: 0,
    workerActiveMinutes: 6, diagnosticWindowSpend: spend, diagnosticOnly: true as const,
    estimateMinutes: 10, actualWallClockMinutes: 10, concurrentTaskOverlapCount: 0,
  };
  const overheadTotals = {
    delegatedChildSpend: childSpend, rootOverheadSpend: rootSpend,
    threadCount: 2, delegatedChildThreadCount: 1, rootThreadCount: 1, unlinkedThreadCount: 0, unpricedThreadCount: 1,
    coverageShares: {
      attributed: { tokens: 2 / 3, meteredExactUsd: 2 / 3, meteredProxyUsd: 1, subscriptionListUsd: 1 },
      overhead: { tokens: 1 / 3, meteredExactUsd: 1 / 3, meteredProxyUsd: 0, subscriptionListUsd: 0 },
      unlinked: { tokens: 0, meteredExactUsd: 0, meteredProxyUsd: 0, subscriptionListUsd: 0 },
      unpriced: { tokens: 20 / 150, meteredExactUsd: null, meteredProxyUsd: null, subscriptionListUsd: null },
    },
  };
  const taskId = "task-demo";
  const goalId = "goal-demo";
  const openedAt = "2026-12-04T11:00:00.000Z";
  const closedAt = "2026-12-04T11:10:00.000Z";
  const threadFields = { rootThreadId: threadRef.threadId, lane, nativeSessionLinked: true };
  return {
    schema: "semon-analytics-tasks/v2", generatedAt: semonFixtureTime, asiSnapshot: "42", windowDays,
    asOfMs, windowStartMs: asOfMs - windowDays * 86_400_000, windowEndMs: asOfMs, taskRollupScope: "page",
    totals, byGoal: [{ goalId, planned: true, totals }],
    byLane: [{ lane, totals, calibratedTaskCount: 1, calibrationRatio: 1 }],
    tasks: [{
      taskId, goalId, planned: true, host: threadRef.host, lane, threadId: threadRef.threadId,
      rootThreadId: threadRef.threadId, threadRefCount: 2, threadRefsTruncated: false, threadRefs: [threadRef, childRef],
      openedAt, closedAt, status: "done", initialEtaAt: closedAt, etaAt: closedAt, etaSource: "footer",
      etaRevisionCount: 0, estimateMinutes: 10, actualWallClockMinutes: 10, deltaMinutes: 0, isPastEta: false,
      etaCompliance: {
        status: "compliant", statusRepliesTotal: 1, withFooterEta: 1, withTextEtaOnly: 0, mismatchCount: 0,
        maxMismatchMinutes: null,
      },
      workerActiveMinutes: 6, spend,
      attribution: { method: "thread_family_window", diagnosticOnly: true, overlap: false, nativeSessionLinked: true },
      costAttributionCoverage: { attributedUsageRows: 3, pricedTokens: 130, pricedTokenFraction: 130 / 150 },
      replies: [
        { messageId: "status-demo", kind: "status", host: threadRef.host, threadId: threadRef.threadId, observedAt: openedAt, goalId },
        { messageId: "result-demo", kind: "result", host: threadRef.host, threadId: threadRef.threadId, observedAt: closedAt, goalId },
      ],
    }],
    threads: [
      { ...childRef, ...threadFields, spend: childSpend, costAttributionCoverage: "partial" },
      { ...threadRef, ...threadFields, spend: rootSpend, costAttributionCoverage: "complete" },
    ],
    laneOverhead: { totals: overheadTotals, byLane: [{ lane, ...overheadTotals }] },
    pagination: {
      threads: {
        limit: 2, totalCount: withCursors ? 3 : 2,
        nextCursor: withCursors ? { asOfMs, afterHost: threadRef.host, afterThreadId: threadRef.threadId } : null,
      },
      tasks: { limit: 1, totalCount: withCursors ? 2 : 1, nextCursor: withCursors ? { asOfMs, afterTaskId: taskId } : null },
    },
  };
}

export function semonCommunicationFixture() {
  const currentFrom = "2026-11-27T12:00:00.000Z";
  const priorFrom = "2026-11-20T12:00:00.000Z";
  const emptyCounts = {
    messages: 0, directToChief: 0, routineStatusDirect: 0, routineStatusDirectShare: null,
    pickupCount: 0, meanPickupMinutes: null, triageKeep: 0, triageDropCandidate: 0,
    laneToCoaseCompleted: 0, coaseToOwnerCompleted: 0,
  };
  const current = { ...emptyCounts, messages: 2, directToChief: 2, routineStatusDirectShare: 0, pickupCount: 1, meanPickupMinutes: 1 };
  const prior = { ...emptyCounts, messages: 3, directToChief: 3, routineStatusDirect: 3, routineStatusDirectShare: 1 };
  const emptyTurnaround = { issued: 0, open: 0, completed: 0, medianMinutes: null };
  const openTurnaround = { ...emptyTurnaround, issued: 1, open: 1 };
  return {
    schema: "semon-analytics-communication/v1", generatedAt: semonFixtureTime, asiSnapshot: "12",
    window: { days: 7, current: { from: currentFrom, through: semonFixtureTime }, prior: { from: priorFrom, until: currentFrom } },
    sources: { telemetryHosts: ["alpha"], chiefThreadId: "thread-coordinator", triageDirectoryAvailable: false },
    summary: {
      current, prior,
      delta: { ...emptyCounts, messages: -1, directToChief: -1, routineStatusDirect: -3, routineStatusDirectShare: -1, pickupCount: 1 },
    },
    byLaneDay: [
      { host: "alpha", lane: "example", day: "2026-11-26T00:00:00.000Z", current: emptyCounts, prior },
      { host: "alpha", lane: "example", day: "2026-12-04T00:00:00.000Z", current, prior: emptyCounts },
    ],
    byPair: [{
      fromHost: "alpha", fromLane: "example", toHost: "alpha", toLane: "coase",
      current: 2, prior: 3, routineStatusDirectCurrent: 0, routineStatusDirectPrior: 3,
      turnaroundCurrent: openTurnaround, turnaroundPrior: emptyTurnaround,
    }],
    queueBacklog: [{
      host: "alpha", lane: "example", status: "queued", count: 1, oldestRequestedAt: "2026-12-04T11:55:00.000Z", oldestAgeMinutes: 5,
    }],
    triage: { available: false, hosts: [], current: { keep: 0, dropCandidate: 0 }, prior: { keep: 0, dropCandidate: 0 } },
    turnaround: {
      laneToCoase: { current: openTurnaround, prior: emptyTurnaround },
      coaseToOwner: {
        current: openTurnaround, prior: emptyTurnaround,
        openWaits: [{ host: "alpha", threadId: "thread-coordinator", requestId: "request-example",
          issuedAt: "2026-12-04T11:50:00.000Z", ageMinutes: 10 }],
      },
    },
  };
}
