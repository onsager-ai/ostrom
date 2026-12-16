import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";

import { isAdoptionDay, offsetDay } from "./adoption.ts";
import { parseBillingHeadline, parseQuotaHeadroom, SemonDigestCostValidationError } from "./spend-digest-cost.ts";
import type { PlatformStore } from "./store.ts";
import type { Lane, OwnerInteractionCounts } from "./types.ts";

// Wire shapes from onsager-ai/semon@3932b059c24b35107aceedbc115f5976b10df656,
// crates/semon-cli/src/analytics_{api,completeness,spend,pilot_attempts,owner_interactions,tasks,communication}.*.
const endpointPaths = {
  spend: "/api/analytics/spend",
  completeness: "/api/analytics/completeness",
  "pilot-attempts": "/api/analytics/pilot-attempts?days=30",
  "owner-interactions": "/api/analytics/owner-interactions?days=35",
  tasks: "/api/analytics/tasks?days=7", // Keep the task report within the sync timeout.
  communication: "/api/analytics/communication", // Semon defaults to 7 days.
  checkpoints: "/api/analytics/checkpoints",
} as const;
export type SemonEndpoint = keyof typeof endpointPaths;
const allEndpoints = Object.keys(endpointPaths) as SemonEndpoint[];
const defaultEndpoints = allEndpoints.filter((endpoint) => endpoint !== "pilot-attempts");
const parityKinds = ["spend", "owner_interactions"] as const;
export type SemonParityKind = typeof parityKinds[number];

export class SemonApiValidationError extends Error {
  readonly endpoint: SemonEndpoint;

  constructor(endpoint: SemonEndpoint, detail: string) {
    super(`Semon ${endpointPaths[endpoint]}: ${detail}`);
    this.name = "SemonApiValidationError";
    this.endpoint = endpoint;
  }
}

export class SemonApiUpstreamError extends Error {
  readonly endpoint: SemonEndpoint | undefined;

  constructor(...args: [message: string] | [endpoint: SemonEndpoint, detail: string]) {
    super(args.length === 1 ? args[0] : `Semon ${endpointPaths[args[0]]}: ${args[1]}`);
    this.name = "SemonApiUpstreamError";
    this.endpoint = args.length === 2 ? args[0] : undefined;
  }
}

export class SemonSyncConfigError extends Error {}

type Validate<T> = (value: unknown, at: string, invalid: (at: string) => never) => T;

function checked<T>(accepts: (value: unknown) => value is T): Validate<T> {
  return (value, at, invalid) => accepts(value) ? value : invalid(at);
}

const string = checked((value): value is string => typeof value === "string");
const nonempty = checked((value): value is string => typeof value === "string" && value.trim().length > 0);
const bool = checked((value): value is boolean => typeof value === "boolean");
const count = checked((value): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
const signedAmount = checked((value): value is number => typeof value === "number" && Number.isFinite(value));
const amount = checked((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0);
const fraction = checked((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1);
const percent = checked((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100);
const day = checked(isAdoptionDay);
const hour = checked((value): value is string => typeof value === "string" &&
  /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3])$/.test(value) && isAdoptionDay(value.slice(0, 10)));
const timestamp = checked((value): value is string => typeof value === "string" &&
  /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?Z$/.test(value) && isAdoptionDay(value.slice(0, 10)));
const record = checked((value): value is Record<string, unknown> => value !== null &&
  typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype);

function oneOf<const T extends string | number | boolean>(...values: T[]): Validate<T> {
  return checked((value): value is T => values.some((candidate) => value === candidate));
}

function nullable<T>(validate: Validate<T>): Validate<T | null> {
  return (value, at, invalid) => value === null ? null : validate(value, at, invalid);
}

function optional<T>(validate: Validate<T>): Validate<T | undefined> {
  return (value, at, invalid) => value === undefined ? undefined : validate(value, at, invalid);
}

function rows<T>(validate: Validate<T>, { min = 0, max = Infinity } = {}): Validate<T[]> {
  return (value, at, invalid) => {
    if (!Array.isArray(value) || value.length < min || value.length > max) return invalid(at);
    return value.map((row, index) => validate(row, `${at}[${index}]`, invalid));
  };
}

function fields<T extends Record<string, Validate<unknown>>>(
  validators: T, { exact = false } = {},
): Validate<{ [K in keyof T]: ReturnType<T[K]> }> {
  return (value, at, invalid) => {
    const row = record(value, at, invalid);
    if (exact) {
      for (const key of Object.keys(row)) {
        if (!Object.hasOwn(validators, key)) invalid(at ? `${at}.${key}` : key);
      }
    }
    return Object.fromEntries(Object.entries(validators).map(([key, validate]) =>
      [key, validate(Object.hasOwn(row, key) ? row[key] : undefined, at ? `${at}.${key}` : key, invalid)],
    )) as { [K in keyof T]: ReturnType<T[K]> };
  };
}

const coverage = fields({
  total_tokens: count, priced_tokens: count, unpriced_tokens: count, unpriced_pct: percent,
  priced_steps: count, unpriced_steps: count,
});
const sourceIngest = fields({ lag_minutes: nullable(amount), last_ingest_utc: nullable(timestamp) });
export const semonSources = ["antigravity", "claude", "codex", "kiro", "t3"] as const;
const completeness = fields({
  schema: oneOf("semon-analytics-completeness/v1"),
  generated_at_utc: timestamp, snapshot: nonempty, asi_schema_version: optional(count),
  sources: fields({ antigravity: sourceIngest, claude: sourceIngest, codex: sourceIngest, kiro: sourceIngest, t3: sourceIngest }),
  alerts: fields({
    claude_silent_over_24h_with_t3_runs: bool, kiro_silent_over_24h_with_t3_runs: bool, unpriced_exceeds_5pct: bool,
  }),
  pricing_24h: coverage,
  t3_sources: rows(fields({
    host: nonempty, coverage_start_utc: nullable(timestamp), latest_interaction_utc: nullable(timestamp),
    latest_run_utc: nullable(timestamp), materialized_at_utc: nullable(timestamp),
  })),
  by_host_provider: optional(rows(fields({
    host: nonempty, provider: nonempty, t3_runs_24h: count, t3_runs_7d: count, t3_last_run_utc: nullable(timestamp),
    semon_sessions_24h: count, semon_sessions_7d: count, semon_steps_24h: count, semon_steps_7d: count,
    semon_turns_24h: count, semon_turns_7d: count, semon_last_seen_utc: nullable(timestamp), silent_over_24h_with_t3_runs: bool,
  }))),
});

const usdRange = checked((value): value is [number, number] => Array.isArray(value) && value.length === 2
  && value.every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0));

// onsager-ai/semon@a9801c622d0a108753cec63b0831595c92770bab,
// docs/reference/schemas/analytics-subscriptions-v1.schema.json.
export const semonSubscriptionsPath = "/api/analytics/subscriptions";
const nullableAmount = nullable(amount);
const nullValue = checked((value): value is null => value === null);
const subscriptionProvider = oneOf("google", "codex", "copilot", "kiro");
const subscriptionQuotaFields = {
  label: string, used: nullableAmount, remaining: nullableAmount, limit: nullableAmount, reset_at: nullable(timestamp),
  observed_burn_per_hour: nullableAmount, burn_lookback_seconds: nullable(count),
  time_to_exhaustion_seconds: nullableAmount, burn_unknown_reason: nullable(string),
};
const quotaObservation = <S extends "antigravity_quota_cache" | "magpie_quota_cache">(source: S) => fields({
  source: oneOf(source), observed_at: nullable(timestamp), stale: nullable(bool),
  used: nullableAmount, remaining: nullableAmount, limit: nullableAmount,
}, { exact: true });
const subscriptionQuota = fields({
  ...subscriptionQuotaFields,
  bucket_id: oneOf("gemini-5h", "gemini-weekly", "3p-weekly"), unit: oneOf("percent"), window: oneOf("5h", "weekly"),
  observation: quotaObservation("antigravity_quota_cache"),
  current_unknown_reason: nullable(oneOf(
    "quota_reset_missing", "quota_reset_invalid", "quota_reset_elapsed", "observation_in_future", "provider_reading_stale",
  )),
}, { exact: true });
const subscriptions = fields({
  schema: oneOf("semon-analytics-subscriptions/v1"),
  evaluated_at: timestamp,
  spend_snapshot: fields({ as_of: timestamp, stale: bool }, { exact: true }),
  subscriptions: rows(fields({
    subscription_id: nonempty, provider: oneOf("google"), plan_id: oneOf("google_ai_ultra"), plan_label: oneOf("Google AI Ultra"),
    lane_slugs: rows(string, { max: 0 }), lane_assignment: oneOf("unassigned"), lane_unknown_reason: string,
    quota_unknown_reason: nullable(string), quotas: rows(subscriptionQuota, { max: 3 }),
  }, { exact: true }), { min: 1, max: 1 }),
  gateway_overlay: fields({
    fetched_at: nullable(timestamp), stale: nullable(bool), unknown_reason: nullable(string),
    unassigned_quotas: rows(fields({
      ...subscriptionQuotaFields,
      provider: oneOf("copilot", "kiro", "codex", "grok"), subscription_id: nullValue, bucket_id: nullValue,
      lane_slugs: rows(string, { max: 0 }), lane_assignment: oneOf("unassigned"), assignment_unknown_reason: string,
      window: nullValue, window_unknown_reason: string, unit: oneOf("percent", "credits"),
      observation: quotaObservation("magpie_quota_cache"),
      current_unknown_reason: oneOf("provider_observation_time_unavailable"),
    }, { exact: true }), { max: 4 }),
  }, { exact: true }),
  billing: fields({
    window: fields({ start: nullable(timestamp), end: nullable(timestamp) }, { exact: true }),
    exact_billed_usd: nullableAmount, exact_billed_unknown_reason: nullable(string), verified_metered_usd: nullableAmount,
    subscription_list_equivalent: rows(fields({
      provider: subscriptionProvider, route: oneOf("antigravity", "codex", "copilot", "kiro"),
      kind: oneOf("point", "range"), today_usd: nullableAmount, today_usd_range: nullable(usdRange), unknown_reason: nullable(string),
    }, { exact: true }), { max: 4 }),
    recorded_plan_prices: rows(fields({
      provider: subscriptionProvider, plan_id: nullable(oneOf("google_ai_ultra")), label: string,
      monthly_usd: nullableAmount, daily_amortized_usd: nullableAmount, unknown_reason: nullable(string),
    }, { exact: true }), { max: 4 }),
  }, { exact: true }),
}, { exact: true });

export type SemonSubscriptions = ReturnType<typeof subscriptions>;

export function parseSemonSubscriptions(value: unknown): SemonSubscriptions {
  const invalid = (at: string): never => { throw new Error(`Semon ${semonSubscriptionsPath}: invalid ${at || "response"}`); };
  const report = subscriptions(value, "", invalid);
  const { quotas } = report.subscriptions[0]!;
  if (new Set(quotas.map(({ bucket_id }) => bucket_id)).size !== quotas.length
    || quotas.some(({ bucket_id, window }) => window !== (bucket_id === "gemini-5h" ? "5h" : "weekly"))) {
    invalid("subscriptions[0].quotas");
  }
  return report;
}

// onsager-ai/semon@347c16f40d749567d30d84d3a94dbcfc2539caf3,
// docs/reference/schemas/analytics-spend-lane-daily-v1.schema.json.
export const semonLaneDailyPath = "/api/analytics/spend/lane-daily";
const laneDailyTimestamp = checked((value): value is string => typeof value === "string" && /\.\d{3}Z$/.test(value)
  && new Date(value).toJSON() === value);
const laneDailyCost = fields({
  verified_metered_usd: nullable(amount), metered_proxy_usd: nullable(amount), subscription_list_usd: nullable(amount),
  cache_unknown_usd_range: nullable(usdRange), usd_est: nullable(amount), total_tokens: count, unpriced_tokens: count,
  priced_steps: count, unpriced_steps: count, cache_unknown_tokens: count, cache_unknown_steps: count, usage_rows: count,
}, { exact: true });
const spendLaneDaily = fields({
  schema: oneOf("semon-analytics-spend-lane-daily/v1"),
  manifest_generation: count,
  lane_map_revision: checked((value): value is string => typeof value === "string"
    && (value === "unconfigured" || /^[0-9a-f]{64}$/.test(value))),
  as_of: laneDailyTimestamp, evaluated_at: laneDailyTimestamp, generated_at: laneDailyTimestamp,
  window: fields({ range: oneOf("30d"), tz: oneOf("UTC"),
    start: laneDailyTimestamp, end: laneDailyTimestamp, calendar_end: laneDailyTimestamp }, { exact: true }),
  days: rows(fields({
    date: day, coverage: oneOf("complete", "partial", "unobserved"),
    lanes: rows(fields({
      lane: checked((value): value is string => typeof value === "string" && value.length <= 64 && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(value)),
      cost: laneDailyCost,
    }, { exact: true })),
  }, { exact: true })),
  served_from: oneOf("published_snapshot"), refresh_interval_seconds: oneOf(300), snapshot_age_seconds: count,
  stale: bool, stale_after_seconds: oneOf(900),
}, { exact: true });

export type SemonSpendLaneDaily = ReturnType<typeof spendLaneDaily>;

export function parseSemonSpendLaneDaily(value: unknown): SemonSpendLaneDaily {
  const invalid = (at: string): never => { throw new Error(`Semon ${semonLaneDailyPath}: invalid ${at || "response"}`); };
  const report = spendLaneDaily(value, "", invalid);
  const midnight = (date: string) => Date.parse(`${date}T00:00:00.000Z`);
  const evaluationDate = report.evaluated_at.slice(0, 10);
  const firstDate = offsetDay(evaluationDate, -29);
  const start = midnight(firstDate);
  const calendarEnd = midnight(offsetDay(evaluationDate, 1));
  const cutoff = Date.parse(report.as_of);
  if (Date.parse(report.window.start) !== start || Date.parse(report.window.calendar_end) !== calendarEnd
    || Date.parse(report.window.end) !== Math.min(calendarEnd, Math.max(start, cutoff))
    || Date.parse(report.generated_at) < Date.parse(report.evaluated_at)) invalid("window");
  if (report.days.length !== 30) invalid("days");
  for (const [index, entry] of report.days.entries()) {
    const date = offsetDay(firstDate, index);
    const expected = cutoff >= midnight(offsetDay(date, 1)) ? "complete" : cutoff > midnight(date) ? "partial" : "unobserved";
    if (entry.date !== date || entry.coverage !== expected || (expected === "unobserved" && entry.lanes.length > 0)
      || entry.lanes.some(({ lane }, position) => position > 0 && entry.lanes[position - 1]!.lane >= lane)) invalid(`days[${index}]`);
  }
  return report;
}

const cacheUnknownFields = {
  cache_unknown_tokens: optional(count), cache_unknown_steps: optional(count),
  cache_unknown_usd_range: optional(nullable(usdRange)),
};
const cacheEstimateSource = fields({
  harness: nonempty, model: nullable(string), route: optional(nullable(string)), fallback_level: nonempty,
  window_days: count, window_start: day, window_end: day, sample_size: count,
  estimate_backtest_error_pct: optional(nullable(signedAmount)),
  backtest_window_start: optional(nullable(day)),
  backtest_window_end: optional(nullable(day)),
  backtest_sample_size: optional(nullable(count)),
  shares: fields({ fresh: amount, cache_read: amount, cache_write_5m: amount, cache_write_1h: amount }),
});
type SemonCacheEstimateSource = Omit<ReturnType<typeof cacheEstimateSource>, "route"> & { route: string | null };
const cacheEstimateSources = rows((value: unknown, at: string, invalid: (at: string) => never): SemonCacheEstimateSource => {
  const source = cacheEstimateSource(value, at, invalid);
  const route = source.fallback_level === "harness" && !source.route?.trim()
    ? null : nonempty(source.route, `${at}.route`, invalid);
  return { ...source, route };
});
const parseCacheEstimateSources: Validate<SemonCacheEstimateSource[]> =
  (value, at, invalid) => value == null ? [] : cacheEstimateSources(value, at, invalid);
const cacheEstimateFields = {
  cache_estimated_usd: optional(amount), usd_estimated: optional(bool),
  cache_estimated_steps: optional(count), cache_estimated_tokens: optional(count),
  cache_range_only_steps: optional(count), cache_range_only_tokens: optional(count),
  cache_estimate_sources: parseCacheEstimateSources,
};
const priorCostFields = { prior_exact_usd: amount, prior_cache_estimated_usd: optional(amount) };
const costFields = {
  exact_usd: amount, metered_exact_usd: amount, metered_exact_plus_proxy_usd: amount,
  antigravity_list_usd: amount, exact_plus_proxy_usd: amount,
  total_tokens: count, unpriced_tokens: count, priced_steps: count, unpriced_steps: count,
};
const costFieldsV2 = { ...costFields, ...cacheUnknownFields, ...cacheEstimateFields };
const costV2 = fields(costFieldsV2);
const spendTotals = <T>(cost: Validate<T>) => fields({
  today: cost, "24h": cost, "7d": cost, "30d": cost, same_time_yesterday: optional(cost),
  eod_projection: optional(fields({
    elapsed_day_fraction: nullable(fraction), exact_projected_eod_usd: nullable(amount),
    exact_prev_7d_daily_usd: amount, exact_projected_vs_7d_ratio: nullable(amount),
    exact_plus_proxy_projected_eod_usd: nullable(amount), exact_plus_proxy_prev_7d_daily_usd: amount,
    exact_plus_proxy_projected_vs_7d_ratio: nullable(amount),
  })),
});
const spendFields = {
  date_utc: day, generated_at_utc: timestamp, snapshot: nonempty, asi_schema_version: optional(count),
  freshness: fields({
    date_utc: day, generated_at_utc: timestamp, latest_activity_utc: nullable(timestamp),
    latest_step_utc: nullable(timestamp), latest_turn_utc: nullable(timestamp), elapsed_day_fraction: nullable(fraction),
  }),
  completeness: optional(completeness),
  buckets: fields({ hourly_48h: rows(fields({ bucket: hour, ...costFields })), daily_90d: rows(fields({ bucket: day, ...costFields })) }),
  antigravity_quota: fields({
    source: oneOf("cache", "unavailable"), fetched_at_utc: nullable(timestamp), stale: bool,
    burn_proxy_5h_turns: count, burn_proxy_5h_tokens: count, burn_proxy_7d_tokens: count, burn_proxy_as_of_utc: nullable(timestamp),
    groups: rows(fields({ name: string, buckets: rows(fields({
      id: string, name: string, window: string, remaining_fraction: fraction, remaining_pct: percent,
      used_pct: percent, reset_time: nullable(timestamp),
    })) })),
  }),
};
const spendV1 = fields({
  schema: oneOf("semon-analytics-spend/v1"),
  ...spendFields,
  totals: spendTotals(fields(costFields)),
  pricing_coverage: fields({ today: coverage, prev_7d: coverage }),
  by_lane: rows(fields({ lane: string, ...costFields })),
  by_harness_model: rows(fields({ harness: nonempty, model: nullable(string), ...costFields })),
});

function entries<T>(validate: Validate<T>): Validate<Record<string, T>> {
  return (value, at, invalid) => Object.fromEntries(Object.entries(record(value, at, invalid))
    .map(([key, entry]) => [key, validate(entry, `${at}.${key}`, invalid)]));
}

const estimates = { usd_est: nullable(amount), usd_range: nullable(usdRange) };
const methods = entries(fields({ tokens: count, ...estimates }));
const coverageV2 = fields({
  total_tokens: count, priced_tokens: count, unpriced_tokens: count, unpriced_pct: percent, priced_pct: percent,
  exact_tokens: count, exact_pct: percent, proxy_tokens: count, proxy_pct: percent, range_tokens: count, range_pct: percent,
  priced_steps: optional(count), unpriced_steps: optional(count), by_method: methods, unpriced_by_cause: entries(count),
});
const scopeKeys = { host: nullable(string), workspace: nullable(string), repo: nullable(string), thread_id: nullable(string) };
const scopeV2 = { ...scopeKeys, lane: optional(nullable(string)), ...costFieldsV2, ...estimates, prev_7d_daily_avg_usd: nullable(amount) };
const scopeModelV2 = { ...scopeKeys, harness: nonempty, model: string, total_tokens: count, unpriced_tokens: count, ...estimates };
const modelV2 = { harness: nonempty, model: nullable(string), cache_unknown: bool, ...costFieldsV2, ...estimates, prev_7d_daily_avg_usd: nullable(amount) };
const routeV2 = {
  route: nonempty, access: nonempty, calls: count, tokens: count, ...estimates, ...cacheUnknownFields, ...cacheEstimateFields, by_method: methods,
};
const windowBucket = checked((value): value is string => isAdoptionDay(value) || typeof value === "string"
  && /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3])(?::00)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value)
  && isAdoptionDay(value.slice(0, 10)));
function billingField<T>(parse: (value: unknown) => T): Validate<T> {
  return (value, at, invalid) => {
    try {
      return parse(value);
    } catch (error) {
      if (error instanceof SemonDigestCostValidationError) return invalid(at);
      throw error;
    }
  };
}
// Spend v2 from onsager-ai/semon@8ca34aa62, analytics_spend.rs and analytics_spend_window.rs.
const spendV2 = fields({
  schema: oneOf("semon-analytics-spend/v2"),
  ...spendFields,
  totals: spendTotals(costV2),
  buckets: fields({
    hourly_48h: rows(fields({ bucket: hour, ...costFieldsV2 })),
    daily_90d: rows(fields({ bucket: day, ...costFieldsV2 })),
  }),
  pricing_coverage: fields({ today: coverageV2, prev_7d: coverageV2 }),
  window: fields({
    range: nullable(oneOf("today", "7d", "30d", "90d")), from_date: day, to_date: day,
    granularity: oneOf("hour", "day"), tz: nonempty, current: costV2, prior_comparable: costV2,
    start: optional(timestamp), end: optional(timestamp), as_of: optional(timestamp),
    ...cacheUnknownFields, ...cacheEstimateFields,
    buckets: rows(fields({ ...cacheUnknownFields, ...cacheEstimateFields, bucket: windowBucket, exact_usd: amount, metered_exact_plus_proxy_usd: amount,
      antigravity_list_usd: amount, exact_plus_proxy_usd: amount, total_tokens: count, partial: bool })),
    by_scope: rows(fields({ ...scopeV2, ...priorCostFields })),
    by_harness_model: rows(fields({ ...modelV2, ...priorCostFields })),
    by_route: optional(rows(fields({ ...routeV2, prior_cache_estimated_usd: optional(amount) }))),
  }),
  by_scope: rows(fields(scopeV2)),
  by_harness_model: rows(fields(modelV2)),
  by_route: rows(fields(routeV2)),
  by_scope_model: rows(fields(scopeModelV2)),
  billing_headline: billingField(parseBillingHeadline),
  quota_headroom: billingField(parseQuotaHeadroom),
  digest: fields({
    kiro_range: fields({ today_tokens: count, today_usd_midpoint: nullable(amount), today_usd_range: nullable(usdRange),
      prev_7d_daily_tokens: amount, prev_7d_daily_usd_midpoint: nullable(amount), prev_7d_daily_usd_range: nullable(usdRange),
      by_day: entries(fields(estimates)), excluded_from_ratio: bool }),
    eod_note: string, markdown_lines: rows(string),
  }),
});
export type SemonSpendV2 = ReturnType<typeof spendV2>;

export function parseSemonSpendV2(value: unknown): SemonSpendV2 {
  return spendV2(value, "", (at) => { throw new SemonApiValidationError("spend", `invalid ${at || "response"}`); });
}

const spend: Validate<ReturnType<typeof spendV1> | SemonSpendV2> = (value, at, invalid) => {
  const row = record(value, at, invalid);
  const schema = oneOf("semon-analytics-spend/v1", "semon-analytics-spend/v2")(row.schema, "schema", invalid);
  return (schema === "semon-analytics-spend/v2" ? spendV2 : spendV1)(value, at, invalid);
};

const pilotCounts = { confirmed: count, provisional: count, inFlight: count };
const outcomeCounts = fields({
  accepted: optional(count), failed: optional(count), early_stop: optional(count), blocked: optional(count),
});
const failureCounts = fields({
  review_finding: optional(count), ci_fail: optional(count), missed_requirement: optional(count),
  early_stop: optional(count), quota_or_route: optional(count),
});
const pilotAttempts = fields({
  schema: oneOf("semon-pilot-attempts/v1"), available: bool, t3StoreAvailable: bool, asiSnapshot: nullable(nonempty),
  windowDays: oneOf(30), generatedAt: timestamp, totals: fields({ ...pilotCounts, unjoined: count }),
  byCohort: rows(fields({
    jobKind: string, tier: string, ...pilotCounts, outcomes: outcomeCounts, failureReasons: failureCounts, timedAttempts: count,
    medianActiveDurationMs: nullable(amount), medianEstMin: nullable(amount),
  })),
  attempts: rows(fields({
    host: nonempty, bucket: oneOf("confirmed", "provisional", "in_flight"), attemptId: nonempty, attemptN: count,
    lane: string, jobKind: string, tier: string, model: string, estMin: nullable(amount),
    dispatchedAt: timestamp, handbackAt: nullable(timestamp), earlyStopAt: nullable(timestamp),
    outcome: nullable(oneOf("accepted", "failed", "early_stop", "blocked")),
    failureReason: nullable(oneOf("review_finding", "ci_fail", "missed_requirement", "early_stop", "quota_or_route")),
    verdict: nullable(oneOf("pass", "fail", "blocked")), headSha: nullable(string),
    parentThreadId: nullable(string), childThreadId: nullable(string), childRunId: nullable(string),
    runStatus: nullable(string), executedModel: nullable(string), runStartedAt: nullable(timestamp), runCompletedAt: nullable(timestamp),
    activeDurationMs: nullable(count), durationSource: nullable(oneOf("wall_clock_ms", "t3_run_id", "t3_thread_id")),
  })),
  unjoined: rows(fields({
    line: count, host: nullable(string), event: nullable(string), reason: nonempty,
    tsUtc: nullable(timestamp), attemptId: nullable(string), attemptN: nullable(count),
  })),
});

const interactionCounts = { typedMessages: count, cardAnswers: count, cardPrompts: count, secretPrompts: count, secretSaved: count };
const interactionSource = {
  hostId: nonempty, coverageStartAt: nullable(timestamp), latestInteractionAt: nullable(timestamp), materializedAt: nullable(timestamp),
};
const ownerInteractions = fields({
  schema: oneOf("semon-owner-interactions/v1"), windowDays: oneOf(35), generatedAt: timestamp, asiSnapshot: nonempty,
  sources: rows(fields({ ...interactionSource, latestRunAt: nullable(timestamp) })),
  hosts: rows(fields({
    ...interactionSource, days: rows(fields({ day, ...interactionCounts })), hours: rows(fields({ hourUtc: hour, ...interactionCounts })),
  })),
});

const signedCount = checked((value): value is number => typeof value === "number" && Number.isSafeInteger(value));
const signedFraction = checked((value): value is number => typeof value === "number" && Math.abs(value) <= 1);
const generation = checked((value): value is string => typeof value === "string" && /^\d+$/.test(value));
// WbMessage::is_valid in crates/semon-asi/src/projection/t3.rs.
const wbToken = checked((value): value is string => typeof value === "string" &&
  value.length > 0 && Buffer.byteLength(value) <= 160 && !/[\p{Cc}\p{White_Space}]/u.test(value));
const wbKind = checked((value): value is string => typeof value === "string" &&
  /^[a-z][a-z-]{0,31}$/.test(value));

const taskStatus = oneOf("open", "waiting_on_owner", "late", "done");
const byTaskStatus: Validate<Partial<Record<ReturnType<typeof taskStatus>, number>>> = (value, at, invalid) =>
  Object.fromEntries(Object.entries(record(value, at, invalid)).map(([status, total]) => {
    const path = `${at}.${status}`;
    return [taskStatus(status, path, invalid), count(total, path, invalid)];
  }));
const taskUsage = { workerActiveMinutes: amount, tokens: count, exactUsd: amount, exactPlusProxyUsd: amount };
const taskCounts = {
  taskCount: count, byStatus: byTaskStatus,
  plannedCount: count, unplannedCount: count, plannedShare: nullable(fraction), unplannedShare: nullable(fraction),
};
const taskTimingTotals = { estimateMinutes: amount, actualWallClockMinutes: amount, concurrentTaskOverlapCount: count };
const taskTotals = fields({ ...taskCounts, ...taskUsage, ...taskTimingTotals });
const taskLifecycle = {
  taskId: wbToken, goalId: nullable(wbToken), planned: bool, host: nonempty, lane: string, threadId: wbToken,
  openedAt: timestamp, closedAt: nullable(timestamp), status: taskStatus,
  initialEtaAt: nullable(timestamp), etaAt: nullable(timestamp), etaSource: nullable(oneOf("footer", "text_backfill")),
  etaRevisionCount: count, estimateMinutes: nullable(amount), actualWallClockMinutes: nullable(amount),
  deltaMinutes: nullable(signedAmount), isPastEta: bool,
  etaCompliance: fields({
    status: oneOf("footer_text_mismatch", "no_eta", "missing_footer_eta", "compliant"),
    statusRepliesTotal: count, withFooterEta: count, withTextEtaOnly: count,
    mismatchCount: count, maxMismatchMinutes: nullable(count),
  }),
};
const taskEvidence = {
  costAttributionCoverage: fields({
    attributedUsageRows: count, pricedTokens: count, pricedTokenFraction: nullable(fraction),
  }),
  replies: rows(fields({
    messageId: wbToken, kind: wbKind, host: nonempty, threadId: wbToken,
    observedAt: timestamp, goalId: nullable(wbToken),
  })),
};
const tasksV1 = fields({
  schema: oneOf("semon-analytics-tasks/v1"), generatedAt: timestamp, asiSnapshot: generation, windowDays: oneOf(30),
  totals: taskTotals,
  byGoal: rows(fields({ goalId: nullable(wbToken), planned: bool, totals: taskTotals })),
  byLane: rows(fields({ lane: string, totals: taskTotals, calibratedTaskCount: count, calibrationRatio: nullable(amount) })),
  tasks: rows(fields({ ...taskLifecycle, ...taskUsage, concurrentTaskOverlap: bool, ...taskEvidence })),
});

const separatedSpend = fields({
  tokens: count, pricedTokens: count, cacheUnknownTokens: count, unpricedTokens: count,
  meteredExactUsd: amount, meteredProxyUsd: amount, subscriptionListUsd: amount,
  meteredUsageRows: count, subscriptionUsageRows: count, pricingCatalogVersion: nullable(nonempty),
}, { exact: true });
const taskTotalsV2 = fields({
  ...taskCounts, workerActiveMinutes: amount, diagnosticWindowSpend: separatedSpend, diagnosticOnly: oneOf(true),
  ...taskTimingTotals,
});
const taskThreadRef = {
  host: nonempty, threadId: wbToken, parentThreadId: nullable(wbToken), threadRole: oneOf("root", "delegated_child"),
};
const taskSpendShare = fields({
  tokens: nullable(fraction), meteredExactUsd: nullable(fraction),
  meteredProxyUsd: nullable(fraction), subscriptionListUsd: nullable(fraction),
});
const laneOverheadTotals = {
  delegatedChildSpend: separatedSpend, rootOverheadSpend: separatedSpend, threadCount: count,
  delegatedChildThreadCount: count, rootThreadCount: count, unlinkedThreadCount: count, unpricedThreadCount: count,
  coverageShares: fields({ attributed: taskSpendShare, overhead: taskSpendShare, unlinked: taskSpendShare, unpriced: taskSpendShare }),
};
const taskWindowDays = checked((value): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 90);

// onsager-ai/semon@c16dc143d250baa7e686194c620789a2fff34aad, docs/reference/analytics-tasks.md.
const tasksV2 = fields({
  schema: oneOf("semon-analytics-tasks/v2"), generatedAt: timestamp, asiSnapshot: generation, windowDays: taskWindowDays,
  asOfMs: count, windowStartMs: count, windowEndMs: count, taskRollupScope: oneOf("page"),
  totals: taskTotalsV2,
  byGoal: rows(fields({ goalId: nullable(wbToken), planned: bool, totals: taskTotalsV2 })),
  byLane: rows(fields({ lane: string, totals: taskTotalsV2, calibratedTaskCount: count, calibrationRatio: nullable(amount) })),
  tasks: rows(fields({
    ...taskLifecycle, ...taskEvidence, workerActiveMinutes: amount,
    rootThreadId: wbToken, threadRefCount: count, threadRefsTruncated: bool, threadRefs: rows(fields(taskThreadRef)),
    spend: separatedSpend,
    attribution: fields({
      method: oneOf("thread_family_window"), diagnosticOnly: oneOf(true), overlap: bool, nativeSessionLinked: bool,
    }),
  })),
  threads: rows(fields({
    ...taskThreadRef, rootThreadId: wbToken, lane: nullable(string), spend: separatedSpend, nativeSessionLinked: bool,
    costAttributionCoverage: oneOf("none", "unpriced", "partial", "complete"),
  })),
  laneOverhead: fields({
    totals: fields(laneOverheadTotals),
    byLane: rows(fields({ lane: nullable(string), ...laneOverheadTotals })),
  }),
  pagination: fields({
    threads: fields({
      limit: count, totalCount: count, nextCursor: nullable(fields({ asOfMs: count, afterHost: nonempty, afterThreadId: wbToken })),
    }),
    tasks: fields({
      limit: count, totalCount: count, nextCursor: nullable(fields({ asOfMs: count, afterTaskId: wbToken })),
    }),
  }),
});

export type SemonTasksV1 = ReturnType<typeof tasksV1>;
export type SemonTasksV2 = ReturnType<typeof tasksV2>;
export type SemonTasks = SemonTasksV1 | SemonTasksV2;

const tasks: Validate<SemonTasks> = (value, at, invalid) => {
  const row = record(value, at, invalid);
  const schema = oneOf("semon-analytics-tasks/v1", "semon-analytics-tasks/v2")(row.schema, "schema", invalid);
  return (schema === "semon-analytics-tasks/v2" ? tasksV2 : tasksV1)(value, at, invalid);
};

const communicationCounts = fields({
  messages: count, directToChief: count, routineStatusDirect: count, routineStatusDirectShare: nullable(fraction),
  pickupCount: count, meanPickupMinutes: nullable(amount), triageKeep: count, triageDropCandidate: count,
  laneToCoaseCompleted: count, coaseToOwnerCompleted: count,
});
// Semon subtracts prior from current. Shares and means are null when either window lacks a value.
const communicationDelta = fields({
  messages: signedCount, directToChief: signedCount, routineStatusDirect: signedCount,
  routineStatusDirectShare: nullable(signedFraction), pickupCount: signedCount, meanPickupMinutes: nullable(signedAmount),
  triageKeep: signedCount, triageDropCandidate: signedCount, laneToCoaseCompleted: signedCount, coaseToOwnerCompleted: signedCount,
});
const turnaround = fields({ issued: count, open: count, completed: count, medianMinutes: nullable(amount) });
const turnaroundWindows = { current: turnaround, prior: turnaround };
const triageCounts = fields({ keep: count, dropCandidate: count });
const communication = fields({
  schema: oneOf("semon-analytics-communication/v1"), generatedAt: timestamp, asiSnapshot: generation,
  window: fields({
    days: oneOf(7), current: fields({ from: timestamp, through: timestamp }),
    prior: fields({ from: timestamp, until: timestamp }),
  }),
  sources: fields({ telemetryHosts: rows(nonempty), chiefThreadId: nullable(wbToken), triageDirectoryAvailable: bool }),
  summary: fields({ delta: communicationDelta, current: communicationCounts, prior: communicationCounts }),
  byLaneDay: rows(fields({ host: string, lane: string, day: timestamp, current: communicationCounts, prior: communicationCounts })),
  byPair: rows(fields({
    fromHost: nonempty, fromLane: string, toHost: nonempty, toLane: string,
    current: count, prior: count, routineStatusDirectCurrent: count, routineStatusDirectPrior: count,
    turnaroundCurrent: turnaround, turnaroundPrior: turnaround,
  })),
  queueBacklog: rows(fields({
    host: string, lane: string, status: oneOf("queued", "preparing", "starting"), count,
    oldestRequestedAt: nullable(timestamp), oldestAgeMinutes: amount,
  })),
  triage: fields({ available: bool, hosts: rows(nonempty), current: triageCounts, prior: triageCounts }),
  turnaround: fields({
    laneToCoase: fields(turnaroundWindows),
    coaseToOwner: fields({
      ...turnaroundWindows,
      openWaits: rows(fields({
        host: string, threadId: string, requestId: nullable(string), issuedAt: nullable(timestamp), ageMinutes: amount,
      })),
    }),
  }),
});

// Wire shape from onsager-ai/semon@2aace2b0, crates/semon-cli/src/analytics_checkpoints.rs.
const checkpoints = fields({
  schema: oneOf("semon-analytics-checkpoints/v1"),
  observedAt: timestamp, asiSnapshot: nonempty, storeUpdatedAt: nullable(timestamp),
  sources: rows(fields({
    host: nonempty, source: nonempty, kind: oneOf("harness", "t3"),
    lastEventAt: nullable(timestamp), lastIngestedAt: nullable(timestamp), lagSeconds: nullable(count), pendingBacklog: count,
    status: oneOf("ok", "quiet", "lagging", "error", "thermal_paused"), cause: nullable(nonempty),
  })),
  alerts: fields({ anyPendingOlderThan120s: bool, missingHeartbeatSources: rows(nonempty) }),
});

const validators = { spend, completeness, "pilot-attempts": pilotAttempts, "owner-interactions": ownerInteractions, tasks, communication, checkpoints };
type Reports = { [K in SemonEndpoint]: ReturnType<typeof validators[K]> };
export type SemonCompleteness = Reports["completeness"];
export type SemonCommunication = Reports["communication"];
export type SemonCheckpoints = Reports["checkpoints"];

export function parseSemonAnalytics<K extends SemonEndpoint>(endpoint: K, value: unknown): Reports[K] {
  return validators[endpoint](value, "", (at) => {
    throw new SemonApiValidationError(endpoint, `invalid ${at || "response"}`);
  }) as Reports[K];
}

export type SemonAnalyticsSnapshot = {
  endpoint: SemonEndpoint; schemaVersion: string; asiSnapshot: string | null; generatedAt: string; fetchedAt: string; payloadJson: string;
};
export type SemonParitySample = {
  recordedAt: string; kind: SemonParityKind; semonSnapshot: string;
  semonValue: unknown; nativeValue: unknown; delta: unknown;
};
export type SemonParityFilters = { kind?: SemonParityKind; limit?: number };

export function semonParityFilters(kind: string | null, rawLimit: string | null): SemonParityFilters {
  const limit = rawLimit === null || !/^\d+$/.test(rawLimit) ? NaN : Number(rawLimit);
  if (kind !== null && kind !== "spend" && kind !== "owner_interactions") {
    throw new SemonSyncConfigError(`kind must be ${parityKinds.join(" or ")}`);
  }
  if (rawLimit !== null && (!Number.isSafeInteger(limit) || limit < 1 || limit > 600)) {
    throw new SemonSyncConfigError("limit must be an integer from 1 to 600");
  }
  return { ...(kind === null ? {} : { kind }), ...(rawLimit === null ? {} : { limit }) };
}

function selectedEndpoints(value: unknown): readonly SemonEndpoint[] {
  if (value === undefined) return defaultEndpoints;
  if (typeof value !== "string") throw new SemonSyncConfigError("endpoints must be a comma-separated list");
  const names = value.split(",").map((name) => name.trim());
  if (names.some((name) => !Object.hasOwn(endpointPaths, name)) || new Set(names).size !== names.length) {
    throw new SemonSyncConfigError(`endpoints must select distinct entries from ${allEndpoints.join(", ")}`);
  }
  return names as SemonEndpoint[];
}

export async function readSemonReadToken(path: string, exactMode = false): Promise<string> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (exactMode ? (stat.mode & 0o7777) !== 0o600 : (stat.mode & 0o077) !== 0) || stat.size > 16_384) throw new Error();
      const value: unknown = JSON.parse(await file.readFile("utf8"));
      const tokenFile = record(value, "", () => { throw new Error(); });
      const token = tokenFile.token ?? tokenFile.readToken ?? tokenFile.bearerToken;
      if (typeof token !== "string" || !/^[A-Za-z0-9._~+\/-]+=*$/.test(token)) throw new Error();
      return token;
    } finally {
      await file.close();
    }
  } catch {
    throw new SemonSyncConfigError("tokenFile must be a private JSON file with mode 0600 containing a bearer token");
  }
}

export function semonOrigin(baseUrl: unknown, allowTestLoopback: boolean): URL {
  const url = typeof baseUrl === "string" && /^https?:\/\/[^/?#@\\\s]+\/?$/.test(baseUrl) ? URL.parse(baseUrl) : null;
  const testLoopback = allowTestLoopback && url?.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if (url === null || (url.protocol !== "https:" && !testLoopback)) {
    throw new SemonSyncConfigError("baseUrl must be an HTTPS origin");
  }
  return url;
}

async function syncConfig(input: unknown, fetcher: typeof fetch) {
  const { baseUrl, tokenFile, endpoints, ...extra } = record(input, "", () => {
    throw new SemonSyncConfigError("expected Semon sync options as a JSON object");
  });
  if (Object.keys(extra).length) throw new SemonSyncConfigError("unexpected Semon sync option");
  if (typeof tokenFile !== "string" || !isAbsolute(tokenFile) || tokenFile.includes("\0")) {
    throw new SemonSyncConfigError("tokenFile must be an absolute path");
  }
  const url = semonOrigin(baseUrl, fetcher !== fetch);
  const selected = selectedEndpoints(endpoints);
  return { url, endpoints: selected, token: await readSemonReadToken(tokenFile) };
}

export async function dryRunSemonAnalytics(input: unknown, fetcher = fetch) {
  const { endpoints } = await syncConfig(input, fetcher);
  return { dryRun: true, endpoints };
}

async function fetchReport(endpoint: SemonEndpoint, url: URL, token: string, fetcher: typeof fetch) {
  const signal = AbortSignal.timeout(30_000);
  let response: Response;
  try {
    response = await fetcher(new URL(endpointPaths[endpoint], url), {
      method: "GET", headers: { Accept: "application/json", Authorization: `Bearer ${token}` }, redirect: "error", signal,
    });
  } catch {
    throw new SemonApiUpstreamError(endpoint, signal.aborted ? "request timed out" : "request failed");
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new SemonApiUpstreamError(endpoint, `upstream HTTP ${response.status}`);
  }
  let raw: unknown;
  try {
    raw = await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) throw new SemonApiValidationError(endpoint, "invalid JSON");
    throw new SemonApiUpstreamError(endpoint, signal.aborted ? "request timed out" : "response could not be read");
  }
  const report = parseSemonAnalytics(endpoint, raw);
  return { endpoint, report, payloadJson: JSON.stringify(raw) };
}

function metadata({ payloadJson: _payload, ...metadata }: SemonAnalyticsSnapshot) {
  return metadata;
}

const taskStatusPriority = { late: 0, waiting_on_owner: 1, open: 2, done: 3 } as const;

function taskPricingStatus(tokens: number, costAttributionCoverage: SemonTasks["tasks"][number]["costAttributionCoverage"]):
  "exact" | "partly_priced" | "not_priced" {
  const { pricedTokens, pricedTokenFraction } = costAttributionCoverage;
  if (tokens === 0 || pricedTokens === 0 || pricedTokenFraction === null || pricedTokenFraction <= 0) return "not_priced";
  if (pricedTokens < tokens || pricedTokenFraction < 1) return "partly_priced";
  return "exact";
}

function summarizeTasks(store: PlatformStore, report: SemonTasks) {
  const agents = new Map(store.listAgents().map((agent) => [agent.id, agent]));
  const hostThreadKey = (host: string, threadId: string) => JSON.stringify([host, threadId]);
  const byHostThread = new Map<string, Lane | null>();
  const byThread = new Map<string, Lane | null>();
  const byExternalRef = new Map<string, Lane | null>();
  const byOwner = new Map<string, Lane | null>();
  const bySlug = new Map<string, string>();
  const indexLane = (index: Map<string, Lane | null>, key: string, lane: Lane) => {
    index.set(key, index.has(key) ? null : lane);
  };
  for (const lane of store.listLanes()) {
    bySlug.set(lane.slug, lane.name);
    if (lane.ownerAgentId === null) continue;
    const agent = agents.get(lane.ownerAgentId);
    if (agent === undefined) continue;
    const threadId = agent.externalRef.slice(agent.externalRef.indexOf("/") + 1);
    indexLane(byHostThread, hostThreadKey(agent.hostId, threadId), lane);
    indexLane(byThread, threadId, lane);
    if (agent.externalRef !== threadId) indexLane(byExternalRef, agent.externalRef, lane);
    indexLane(byOwner, agent.id, lane);
  }
  const { generatedAt, asiSnapshot, windowDays, totals, byLane, tasks } = report;
  const entries = tasks.sort((a, b) => Number(b.isPastEta) - Number(a.isPastEta)
    || taskStatusPriority[a.status] - taskStatusPriority[b.status]
    || Date.parse(b.openedAt) - Date.parse(a.openedAt));
  const summary = {
    generatedAt, asiSnapshot, windowDays, totals, byLane: byLane.slice(0, 100),
    tasks: entries.slice(0, 100).map(({ replies, ...task }) => {
      const match = task.lane === "unattributed" || task.lane.trim() === ""
        ? byHostThread.get(hostThreadKey(task.host, task.threadId)) ?? byThread.get(task.threadId)
          ?? byExternalRef.get(task.threadId) ?? byOwner.get(task.threadId)
        : undefined;
      const display = "spend" in task ? {
        ...task, tokens: task.spend.tokens, exactUsd: task.spend.meteredExactUsd,
        exactPlusProxyUsd: task.spend.meteredExactUsd + task.spend.meteredProxyUsd,
        concurrentTaskOverlap: task.attribution.overlap,
      } : task;
      return {
        ...display, lane: match?.slug ?? task.lane, laneName: match?.name ?? bySlug.get(task.lane) ?? null,
        pricingStatus: taskPricingStatus(display.tokens, task.costAttributionCoverage), replyCount: replies.length,
      };
    }),
  };
  if (report.schema === "semon-analytics-tasks/v1") return { ...summary, schema: report.schema };
  const { schema, laneOverhead, threads, pagination, asOfMs, windowStartMs, windowEndMs, taskRollupScope } = report;
  return { ...summary, schema, laneOverhead, threads: threads.slice(0, 500), pagination, asOfMs, windowStartMs, windowEndMs,
    taskRollupScope };
}

export function readSemonAnalytics(store: PlatformStore, liveSpend?: SemonSpendV2 | null, stale = false) {
  const snapshots = store.listSemonAnalyticsSnapshots();
  const payload = (endpoint: SemonEndpoint): unknown =>
    JSON.parse(snapshots.find((snapshot) => snapshot.endpoint === endpoint)?.payloadJson ?? "null");
  const rawCompleteness = payload("completeness");
  const rawPilot = payload("pilot-attempts");
  const rawCheckpoints = payload("checkpoints");
  const rawTasks = payload("tasks");
  const report = rawCompleteness === null ? null : parseSemonAnalytics("completeness", rawCompleteness);
  const pilot = rawPilot === null ? null : parseSemonAnalytics("pilot-attempts", rawPilot);
  const checkpointReport = rawCheckpoints === null ? null : parseSemonAnalytics("checkpoints", rawCheckpoints);
  const rawSpend = liveSpend === undefined ? payload("spend") : null;
  const spendReport = rawSpend === null ? liveSpend ?? null : parseSemonAnalytics("spend", rawSpend);
  const window = spendReport?.schema === "semon-analytics-spend/v2" ? spendReport.window : null;
  return {
    snapshots: snapshots.filter(({ endpoint }) => liveSpend === undefined || endpoint !== "spend").map(metadata),
    completeness: report === null ? null : {
      ...report, t3_sources: report.t3_sources.slice(0, 100), by_host_provider: report.by_host_provider?.slice(0, 100),
    },
    checkpoints: checkpointReport === null ? null : { ...checkpointReport, sources: checkpointReport.sources.slice(0, 100) },
    pilotAttempts: pilot === null ? null : {
      available: pilot.available, t3StoreAvailable: pilot.t3StoreAvailable, asiSnapshot: pilot.asiSnapshot,
      windowDays: pilot.windowDays, generatedAt: pilot.generatedAt, totals: pilot.totals, byCohort: pilot.byCohort.slice(0, 100),
    },
    tasks: rawTasks === null ? null : summarizeTasks(store, parseSemonAnalytics("tasks", rawTasks)),
    spend: spendReport === null ? null : {
      schema: spendReport.schema, dateUtc: spendReport.date_utc, generatedAt: spendReport.generated_at_utc,
      snapshot: spendReport.snapshot, totals: spendReport.totals, pricingCoverage: spendReport.pricing_coverage,
      ...(window && { window: { range: window.range, tz: window.tz, from_date: window.from_date, to_date: window.to_date,
        current: window.current, prior_comparable: window.prior_comparable } }),
      ...(stale && { stale }),
    },
    parity: store.listSemonParitySamples({ limit: 10 }),
  };
}

function difference(semon: number | null, native: number | null): number | null {
  return semon === null || native === null ? null : semon - native;
}

function spendParity(store: PlatformStore, report: Reports["spend"], recordedAt: string): SemonParitySample {
  const semonValue = { today: report.totals.today.exact_usd, "24h": report.totals["24h"].exact_usd };
  const nativeValue = store.readSemonSpendParityBaseline(report.date_utc, report.generated_at_utc);
  return { recordedAt, kind: "spend", semonSnapshot: report.snapshot, semonValue, nativeValue,
    delta: { today: difference(semonValue.today, nativeValue.today), "24h": difference(semonValue["24h"], nativeValue["24h"]) } };
}

function ownerInteractionTotal(counts: OwnerInteractionCounts): number {
  // Match Factory's ownerInteractions metric, including the fallback for older rollups.
  return counts.typedMessages + (counts.cardPrompts ?? counts.cardAnswers) + counts.secretPrompts;
}

function ownerInteractionParity(store: PlatformStore, report: Reports["owner-interactions"], recordedAt: string): SemonParitySample {
  const day = report.generatedAt.slice(0, 10);
  const from = offsetDay(day, 1 - report.windowDays);
  const native = store.readOwnerInteractionSummary({ from, through: day });
  const nativeHosts = new Map(native.sources.map((source) => [source.hostId, source]));
  const latestByHost = new Map(report.sources.map((source) => [source.hostId, source.materializedAt]));
  const nativeDays = Map.groupBy(native.days, ({ hostId }) => hostId);
  const slots = ["7d", "35d"] as const;
  const semonValues = new Map<string, Record<typeof slots[number], number | null>>();
  const nativeValues = new Map<string, Record<typeof slots[number], number | null>>();
  const deltas = new Map<string, Record<typeof slots[number], number | null>>();
  for (const host of report.hosts) {
    const source = nativeHosts.get(host.hostId);
    if (source?.coverageStartAt == null || host.coverageStartAt === null) continue;
    const firstCovered = [source.coverageStartAt.slice(0, 10), host.coverageStartAt.slice(0, 10)].sort()[1]!;
    const semonThrough = latestByHost.get(host.hostId) ?? report.generatedAt;
    const through = [day, semonThrough.slice(0, 10), source.lastSyncedAt.slice(0, 10)].sort()[0]!;
    const totals = (rows: (OwnerInteractionCounts & { day: string })[]) => {
      const sum = (since: string) => {
        const start = firstCovered > since ? firstCovered : since;
        if (start > through) return null;
        return rows.reduce((total, row) => row.day >= start && row.day <= through ? total + ownerInteractionTotal(row) : total, 0);
      };
      return { "7d": sum(offsetDay(day, -6)), "35d": sum(from) };
    };
    const semon = totals(host.days);
    const local = totals(nativeDays.get(host.hostId) ?? []);
    semonValues.set(host.hostId, semon);
    nativeValues.set(host.hostId, local);
    deltas.set(host.hostId, { "7d": difference(semon["7d"], local["7d"]), "35d": difference(semon["35d"], local["35d"]) });
  }
  return {
    recordedAt, kind: "owner_interactions", semonSnapshot: report.asiSnapshot,
    semonValue: Object.fromEntries(semonValues), nativeValue: Object.fromEntries(nativeValues), delta: Object.fromEntries(deltas),
  };
}

export async function syncSemonAnalytics(
  store: PlatformStore, input: unknown, { fetcher = fetch, now = () => new Date() }: { fetcher?: typeof fetch; now?: () => Date } = {},
) {
  const { url, endpoints, token } = await syncConfig(input, fetcher);
  const reports: Awaited<ReturnType<typeof fetchReport>>[] = [];
  const failures: SemonApiUpstreamError[] = [];
  // Parallel analytics requests can exceed Semon's in-flight DuckDB limit.
  for (const endpoint of endpoints) {
    try {
      reports.push(await fetchReport(endpoint, url, token, fetcher));
    } catch (error) {
      if (!(error instanceof SemonApiUpstreamError)) throw error;
      failures.push(error);
    }
  }
  let saved: SemonAnalyticsSnapshot[] = [];
  let paritySamples = 0;
  if (reports.length > 0) {
    const fetchedAt = now().toISOString();
    const snapshots = reports.map(({ endpoint, report, payloadJson }): SemonAnalyticsSnapshot => ({
      endpoint, schemaVersion: report.schema, payloadJson, fetchedAt,
      asiSnapshot: "snapshot" in report ? report.snapshot : report.asiSnapshot,
      generatedAt: "generated_at_utc" in report ? report.generated_at_utc
        : "observedAt" in report ? report.observedAt : report.generatedAt,
    }));
    const parity = reports.flatMap(({ report }) => {
      switch (report.schema) {
        case "semon-analytics-spend/v1":
        case "semon-analytics-spend/v2": return [spendParity(store, report, fetchedAt)];
        case "semon-owner-interactions/v1": return [ownerInteractionParity(store, report, fetchedAt)];
        default: return [];
      }
    });
    saved = store.recordSemonAnalyticsSync(snapshots, parity, fetchedAt);
    paritySamples = parity.length;
  }
  if (failures.length === 1) throw failures[0]!;
  if (failures.length > 1) throw new SemonApiUpstreamError(failures.map((error) => error.message).join("; "));
  return { snapshots: saved.map(metadata), paritySamples };
}
