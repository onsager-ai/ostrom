import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { offsetDay } from "./adoption.ts";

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
export const emptyCacheUnknown = {
  cache_unknown_usd_range: null, cache_unknown_tokens: 0, cache_unknown_steps: 0,
};
const cost = (usd: number) => ({
  ...emptyCacheUnknown,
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
  const detail = { usd_est: 4, usd_range: null, tokens: 10, ...emptyCacheUnknown };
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
          exact_plus_proxy_usd: 4, total_tokens: 10, partial: false, ...emptyCacheUnknown },
        { bucket: partialKey, exact_usd: 0, metered_exact_plus_proxy_usd: 0, antigravity_list_usd: 0,
          exact_plus_proxy_usd: 0, total_tokens: 8, partial: true, ...emptyCacheUnknown },
      ],
    },
    by_scope: [scopeSpend], by_harness_model: [model],
    by_route: [{ route: "direct-api", access: "api", calls: 1, ...detail, by_method: methods }],
    by_scope_model: [{ ...scope, harness: model.harness, model: model.model, total_tokens: 10, unpriced_tokens: 0,
      usd_est: detail.usd_est, usd_range: detail.usd_range, ...emptyCacheUnknown }],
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

export function legacySemonSpendV2Fixture(generated = semonFixtureTime) {
  const report = semonSpendV2Fixture(generated, { todayUsd: 6 });
  const withoutCounters = <T extends typeof emptyCacheUnknown>({
    cache_unknown_usd_range: _range, cache_unknown_tokens: _tokens, cache_unknown_steps: _steps, ...row
  }: T) => row;
  const usdRange = [0.22, 4.02];
  const ranged = { usd_est: 2.12, usd_range: usdRange };
  Object.assign(report.digest.kiro_range, {
    today_tokens: 12_000, today_usd_range: usdRange, today_usd_midpoint: ranged.usd_est,
    prev_7d_daily_tokens: 8_000, prev_7d_daily_usd_range: [0.5, 2], prev_7d_daily_usd_midpoint: 1.25,
  });
  return {
    ...report,
    totals: {
      today: withoutCounters(report.totals.today), "24h": withoutCounters(report.totals["24h"]),
      "7d": withoutCounters(report.totals["7d"]), "30d": withoutCounters(report.totals["30d"]),
      same_time_yesterday: withoutCounters(report.totals.same_time_yesterday),
    },
    by_scope: report.by_scope.map((row) => ({ ...withoutCounters(row), ...ranged, total_tokens: 12_000 })),
    by_harness_model: report.by_harness_model.map((row) => ({ ...withoutCounters(row), ...ranged, total_tokens: 12_000 })),
    by_route: report.by_route.map((row) => ({ ...withoutCounters(row), ...ranged, tokens: 12_000 })),
    by_scope_model: report.by_scope_model.map((row) => ({ ...withoutCounters(row), ...ranged, total_tokens: 12_000 })),
  };
}

export function legacySemonRollupFixture(generated: string, range: string, combinedUsd = 3.6215) {
  const report = legacySemonSpendV2Fixture(generated);
  const { today_usd_midpoint: midpoint, today_usd_range: usdRange } = report.digest.kiro_range;
  const model = { ...report.by_harness_model[0]!, cache_unknown: true, exact_plus_proxy_usd: midpoint };
  const today = { ...report.totals.today, exact_usd: 1.5015, metered_exact_usd: 1.5015,
    antigravity_list_usd: 0, exact_plus_proxy_usd: combinedUsd };
  const yesterday = offsetDay(report.date_utc, -1);
  return {
    ...report,
    totals: { ...report.totals, today, "7d": today, "30d": today },
    buckets: { ...report.buckets, daily_90d: [{ ...today, bucket: yesterday }] },
    by_harness_model: [model],
    window: { ...report.window, range, by_harness_model: [{ ...model, prior_exact_usd: 0 }] },
    digest: { ...report.digest, kiro_range: { ...report.digest.kiro_range,
      by_day: { [yesterday]: { usd_est: midpoint, usd_range: usdRange } } } },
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
