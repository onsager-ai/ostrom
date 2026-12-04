import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export const semonFixtureUrl = "https://semon.example.test";
export const semonFixtureTime = "2026-12-04T12:00:00.000Z";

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
