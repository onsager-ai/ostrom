import { isAdoptionDay, offsetDay } from "./adoption.ts";
import type { AnalyticsSpendDigest } from "./types.ts";

export const semonDigestCostSchema = "semon-digest-cost/v1";

export class SemonDigestCostValidationError extends Error {}

function invalid(path: string): never {
  throw new SemonDigestCostValidationError(`invalid Semon digest cost ${path}`);
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return invalid(path);
  return value as Record<string, unknown>;
}

function field<T>(row: Record<string, unknown>, key: string, accepts: (value: unknown) => value is T, path: string): T {
  const value = row[key];
  if (!Object.hasOwn(row, key) || !accepts(value)) return invalid(`${path}.${key}`);
  return value;
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function amount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function count(value: unknown): value is number {
  return amount(value) && Number.isSafeInteger(value);
}

function percent(value: unknown): value is number {
  return amount(value) && value <= 100;
}

function nullable<T>(accepts: (value: unknown) => value is T) {
  return (value: unknown): value is T | null => value === null || accepts(value);
}

function generatedTime(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(value)
    && isAdoptionDay(value.slice(0, 10));
}

export function normalizeDigestCostTime(value: string): string {
  // Store both Python's microseconds and the digest clock's milliseconds at the same width.
  return value.replace(/(?:\.(\d+))?(?:Z|\+00:00)$/, (_, fraction: string | undefined) =>
    `.${(fraction ?? "").padEnd(6, "0")}Z`);
}

function duckDbUtc(value: string): string {
  return value.replace(" ", "T").replace(/\+00(?::00)?$/, "Z");
}

function factTime(value: unknown): value is string {
  return typeof value === "string" && generatedTime(duckDbUtc(value));
}

export function normalizeUtcTimestamp(value: string | null): string | null {
  return factTime(value) ? new Date(duckDbUtc(value)).toISOString() : null;
}

type SemonSourceStatus = "fresh" | "stale" | "missing" | "coverage_unknown" | "quiet";

function sourceStatus(value: unknown): value is SemonSourceStatus {
  return value === "fresh" || value === "stale" || value === "missing" || value === "coverage_unknown" || value === "quiet";
}

function parseFreshnessSources(freshness: Record<string, unknown>) {
  if (!Object.hasOwn(freshness, "sources")) return undefined;
  const sources = record(freshness.sources, "freshness.sources");
  return Object.fromEntries(Object.entries(sources).map(([key, value]) => {
    if (!text(key)) return invalid("freshness.sources key");
    const path = `freshness.sources.${key}`;
    const entry = record(value, path);
    return [key, { ...entry,
      last_ingest_utc: field(entry, "last_ingest_utc", nullable(factTime), path),
      age_minutes: field(entry, "age_minutes", nullable(amount), path),
      status: field(entry, "status", sourceStatus, path),
      cause: field(entry, "cause", nullable((v): v is string => typeof v === "string"), path),
    }] as const;
  }));
}

function tokenCounts(value: unknown, path: string): Record<string, number> {
  return Object.fromEntries(Object.entries(record(value, path)).map(([key, entry]) => {
    if (!text(key) || !count(entry)) return invalid(`${path} entry`);
    return [key, entry];
  }));
}

function rows<T>(value: unknown, path: string, parse: (row: Record<string, unknown>, path: string) => T): T[] {
  if (!Array.isArray(value)) return invalid(path);
  return value.map((entry, index) => {
    const rowPath = `${path}[${index}]`;
    return parse(record(entry, rowPath), rowPath);
  });
}

function usage(row: Record<string, unknown>, path: string) {
  const priorPath = `${path}.prev_7d_daily_avg`;
  const prior = record(row["prev_7d_daily_avg"], priorPath);
  return {
    ...row,
    input_tokens: field(row, "input_tokens", count, path),
    output_tokens: field(row, "output_tokens", count, path),
    cache_read_tokens: field(row, "cache_read_tokens", count, path),
    cache_write_tokens: field(row, "cache_write_tokens", count, path),
    total_tokens: field(row, "total_tokens", count, path),
    usd_est: field(row, "usd_est", nullable(amount), path),
    prev_7d_daily_avg: { ...prior, tokens: field(prior, "tokens", amount, priorPath),
      usd_est: field(prior, "usd_est", nullable(amount), priorPath) },
  };
}

export type DigestCostUsage = ReturnType<typeof usage>;

function dailyUsd(row: Record<string, unknown>, path: string) {
  return {
    today_usd: field(row, "today_usd", nullable(amount), path),
    prev_7d_daily_avg_usd: field(row, "prev_7d_daily_avg_usd", nullable(amount), path),
  };
}

export function parseBillingHeadline(value: unknown) {
  const path = "billing_headline";
  const headline = record(value, path);
  const cashPath = `${path}.metered_cash`;
  const cash = record(headline.metered_cash, cashPath);
  return {
    ...headline,
    metered_cash: {
      ...cash,
      ...dailyUsd(cash, cashPath),
      routes: rows(cash.routes, `${cashPath}.routes`, (row, path) => ({
        ...row,
        route: field(row, "route", text, path),
        ...dailyUsd(row, path),
      })),
    },
    subscription_plans: rows(headline.subscription_plans, `${path}.subscription_plans`, (row, path) => ({
      ...row,
      provider: field(row, "provider", text, path),
      label: field(row, "label", text, path),
      monthly_usd: field(row, "monthly_usd", nullable(amount), path),
      daily_amortized_usd: field(row, "daily_amortized_usd", nullable(amount), path),
      status: field(row, "status", (value) => value === "recorded" || value === "price_not_recorded", path),
    })),
    subscription_list_equivalent: rows(headline.subscription_list_equivalent, `${path}.subscription_list_equivalent`, (row, path) => {
      const route = field(row, "route", text, path);
      const label = field(row, "label", text, path);
      const kind = field(row, "kind", (value) => value === "point" || value === "range", path);
      return kind === "point" ? { ...row, route, label, kind: "point" as const, ...dailyUsd(row, path) } : {
        ...row, route, label, kind: "range" as const,
        today_usd_min: field(row, "today_usd_min", nullable(amount), path),
        today_usd_max: field(row, "today_usd_max", nullable(amount), path),
        prev_7d_daily_avg_usd_min: field(row, "prev_7d_daily_avg_usd_min", nullable(amount), path),
        prev_7d_daily_avg_usd_max: field(row, "prev_7d_daily_avg_usd_max", nullable(amount), path),
      };
    }),
  };
}

export function parseQuotaHeadroom(value: unknown) {
  return rows(value, "quota_headroom", (row, path) => ({
    ...row,
    provider: field(row, "provider", text, path),
    label: field(row, "label", text, path),
    summary: field(row, "summary", text, path),
    used_pct: field(row, "used_pct", nullable(amount), path),
    remaining_pct: field(row, "remaining_pct", nullable(amount), path),
    reset_at_utc: field(row, "reset_at_utc", nullable(text), path),
    ...(Object.hasOwn(row, "credits_used") ? { credits_used: field(row, "credits_used", nullable(amount), path) } : {}),
    ...(Object.hasOwn(row, "credits_limit") ? { credits_limit: field(row, "credits_limit", nullable(amount), path) } : {}),
  }));
}

export type SemonBillingHeadline = ReturnType<typeof parseBillingHeadline>;
export type SemonQuotaHeadroom = ReturnType<typeof parseQuotaHeadroom>;

// Semon scripts/pricing/digest_cost_readout.py at 064f53d0971af4d15bef6dbd16fe95a4f7857dec.
// Billing headline and quota headroom were added at 24bce02a.
export function parseSemonDigestCost(value: unknown) {
  const { billing_headline: billingHeadline, quota_headroom: quotaHeadroom, ...report } = record(value, "payload");
  if (report["schema"] !== semonDigestCostSchema) return invalid("schema");
  const dateUtc = field(report, "date_utc", isAdoptionDay, "payload");
  const generatedAt = field(report, "generated_at_utc", generatedTime, "payload");
  if (generatedAt.slice(0, 10) < dateUtc) return invalid("generated_at_utc precedes date_utc");
  const priorStart = field(report, "prev_7d_start_utc", isAdoptionDay, "payload");
  const priorEnd = field(report, "prev_7d_end_utc", isAdoptionDay, "payload");
  if (priorStart !== offsetDay(dateUtc, -7)) return invalid("prev_7d_start_utc");
  if (priorEnd !== offsetDay(dateUtc, -1)) return invalid("prev_7d_end_utc");
  const freshnessPath = "freshness";
  const freshness = record(report[freshnessPath], freshnessPath);
  const coveragePath = "pricing_coverage";
  const coverage = record(report[coveragePath], coveragePath);
  const topDrivers = rows(report["top_drivers_today"], "top_drivers_today", (row, path) => ({
    ...row,
    label: field(row, "label", text, path),
    lane: field(row, "lane", text, path),
    harness: field(row, "harness", text, path),
    model: field(row, "model", text, path),
    tokens: field(row, "tokens", count, path),
    usd_est: field(row, "usd_est", nullable(amount), path),
    priced_tokens: field(row, "priced_tokens", count, path),
    unpriced_by_cause: tokenCounts(row["unpriced_by_cause"], `${path}.unpriced_by_cause`),
    cause: field(row, "cause", text, path),
  }));
  if (topDrivers.length > 3) return invalid("top_drivers_today (at most 3 rows)");

  // Keep additive JSON fields, including method breakdowns, without assigning them v1 semantics.
  const optionalView = (key: string) => report[key] == null ? undefined : record(report[key], key);
  const eodProjection = optionalView("eod_projection");
  const antigravityViews = optionalView("antigravity_views");
  const sources = parseFreshnessSources(freshness);
  return {
    ...report,
    schema: semonDigestCostSchema,
    date_utc: dateUtc,
    generated_at_utc: generatedAt,
    prev_7d_start_utc: priorStart,
    prev_7d_end_utc: priorEnd,
    freshness: {
      ...freshness,
      ...(sources === undefined ? {} : { sources }),
      snapshot: field(freshness, "snapshot", nullable(text), freshnessPath),
      fact_step_max_ts_utc: field(freshness, "fact_step_max_ts_utc", nullable(factTime), freshnessPath),
      fact_step_lag_minutes: field(freshness, "fact_step_lag_minutes", nullable(amount), freshnessPath),
      antigravity_max_ts_utc: field(freshness, "antigravity_max_ts_utc", nullable(factTime), freshnessPath),
      dim_repo_known_pct: field(freshness, "dim_repo_known_pct", percent, freshnessPath),
    },
    pricing_coverage: {
      ...coverage,
      priced_pct: field(coverage, "priced_pct", percent, coveragePath),
      priced_tokens: field(coverage, "priced_tokens", count, coveragePath),
      total_tokens: field(coverage, "total_tokens", count, coveragePath),
      fact_step_priced_pct: field(coverage, "fact_step_priced_pct", percent, coveragePath),
      unpriced_by_cause: tokenCounts(coverage["unpriced_by_cause"], `${coveragePath}.unpriced_by_cause`),
      prev_7d_priced_pct: field(coverage, "prev_7d_priced_pct", percent, coveragePath),
      prev_7d_fact_step_priced_pct: field(coverage, "prev_7d_fact_step_priced_pct", percent, coveragePath),
    },
    by_lane: rows(report["by_lane"], "by_lane", (row, path) => ({
      ...usage(row, path), lane: field(row, "lane", text, path),
    })),
    by_harness_model: rows(report["by_harness_model"], "by_harness_model", (row, path) => ({
      ...usage(row, path), harness: field(row, "harness", text, path), model: field(row, "model", text, path),
      cache_unknown: field(row, "cache_unknown", (entry) => typeof entry === "boolean", path),
      priced_tokens: field(row, "priced_tokens", count, path),
    })),
    top_drivers_today: topDrivers,
    ...(billingHeadline == null ? {} : { billing_headline: parseBillingHeadline(billingHeadline) }),
    ...(quotaHeadroom == null ? {} : { quota_headroom: parseQuotaHeadroom(quotaHeadroom) }),
    ...(eodProjection === undefined ? {} : { eod_projection: eodProjection }),
    ...(antigravityViews === undefined ? {} : { antigravity_views: antigravityViews }),
  };
}

export type SemonDigestCost = ReturnType<typeof parseSemonDigestCost>;

function analyticsObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function numericField(value: unknown, accepts: (value: unknown) => value is number = amount): number | null {
  return accepts(value) ? value : null;
}

function analyticsModels(rows: SemonDigestCost["by_harness_model"]): AnalyticsSpendDigest["byModel"] {
  const models = new Map<string, AnalyticsSpendDigest["byModel"][number] & { todayUsd: number }>();
  for (const { harness, model, usd_est, prev_7d_daily_avg } of rows) {
    // The digest can split one harness/model by whether cache usage is known.
    const key = JSON.stringify([harness, model]);
    const entry = models.get(key) ?? { harness, model, todayUsd: 0, prev7dDailyAvgUsd: null };
    entry.todayUsd += usd_est ?? 0;
    if (prev_7d_daily_avg.usd_est !== null) {
      entry.prev7dDailyAvgUsd = (entry.prev7dDailyAvgUsd ?? 0) + prev_7d_daily_avg.usd_est;
    }
    models.set(key, entry);
  }
  return [...models.values()].filter(({ todayUsd }) => todayUsd > 0)
    .sort((a, b) => b.todayUsd - a.todayUsd).slice(0, 10);
}

export function analyticsSpendDigest(report: SemonDigestCost): AnalyticsSpendDigest {
  const projection = analyticsObject(report.eod_projection);
  const fraction = projection?.["elapsed_day_fraction"];
  const fields: Record<string, unknown> = report;
  const coverage: Record<string, unknown> = report.pricing_coverage;
  const quota = analyticsObject(fields["antigravity_quota"]);
  const reset = quota?.["next_known_weekly_reset_utc"];
  const routes = fields["by_route"];
  const routeRows: unknown[] = Array.isArray(routes) ? routes : [];
  return {
    dateUtc: report.date_utc,
    generatedAtUtc: report.generated_at_utc,
    billingHeadline: report.billing_headline ?? null,
    quotaHeadroom: report.quota_headroom ?? [],
    eodProjection: projection && amount(fraction) && fraction <= 1 ? {
      elapsedDayFraction: fraction,
      exactProjectedUsd: numericField(projection["fact_step_projected_eod_usd_est"]),
      exactPrev7dDailyUsd: numericField(projection["fact_step_exact_prev_7d_daily_usd"]),
      exactVs7dRatio: numericField(projection["fact_step_projected_vs_7d_ratio"]),
      combinedProjectedUsd: numericField(projection["combined_list_projected_eod_usd_est"]),
      combinedVs7dRatio: numericField(projection["combined_projected_vs_7d_ratio"]),
    } : null,
    pricingCoverage: {
      pricedPct: report.pricing_coverage.priced_pct,
      prev7dPricedPct: report.pricing_coverage.prev_7d_priced_pct,
      exactPct: numericField(coverage["exact_pct"], percent),
      proxyPct: numericField(coverage["proxy_pct"], percent),
      rangePct: numericField(coverage["range_pct"], percent),
      unpricedPct: numericField(coverage["unpriced_pct"], percent),
    },
    byLane: report.by_lane.flatMap(({ lane, usd_est, prev_7d_daily_avg }) =>
      usd_est !== null && usd_est > 0 ? [{ lane, todayUsd: usd_est, prev7dDailyAvgUsd: prev_7d_daily_avg.usd_est }] : [])
      .sort((a, b): number => b.todayUsd - a.todayUsd).slice(0, 10),
    byModel: analyticsModels(report.by_harness_model),
    byRoute: routeRows.flatMap((value) => {
      const row = analyticsObject(value);
      if (row === null) return [];
      const { route, access, calls, usd_est } = row;
      return text(route) && text(access) && count(calls) && amount(usd_est) && usd_est > 0
        ? [{ route, access, calls, todayUsd: usd_est }] : [];
    }).sort((a, b): number => b.todayUsd - a.todayUsd),
    antigravityQuota: quota === null ? null : {
      quotaPct: numericField(quota["ag_quota_pct"], percent),
      limitHits24h: numericField(quota["ag_limit_hits_24h"], count),
      nextWeeklyResetUtc: normalizeUtcTimestamp(typeof reset === "string" ? reset : null),
    },
  };
}

function planSpendForDay(report: SemonDigestCost | null, day: string) {
  if (report?.date_utc !== day) return null;
  const plan = report.antigravity_views?.["plan_amortized"];
  if (plan === null || typeof plan !== "object" || Array.isArray(plan)) return null;
  const { plan_name, today_prorated_usd, daily_prorated_usd, monthly_plan_usd } = plan as Record<string, unknown>;
  if (!text(plan_name) || !amount(today_prorated_usd) || !amount(daily_prorated_usd)) return null;
  return { name: plan_name, todayUsd: today_prorated_usd, dailyUsd: daily_prorated_usd,
    monthlyUsd: amount(monthly_plan_usd) ? monthly_plan_usd : null };
}

export function semonPlanSpend(report: SemonDigestCost | null, day: string) {
  const plan = planSpendForDay(report, day);
  return plan === null ? null : { name: plan.name, todayUsd: plan.todayUsd, dailyUsd: plan.dailyUsd };
}

export function semonDashboardPlanSpend(report: SemonDigestCost | null, day: string) {
  const plan = planSpendForDay(report, day);
  return plan?.monthlyUsd == null ? null : { ...plan, planName: plan.name, monthlyUsd: plan.monthlyUsd,
    observedAt: report?.generated_at_utc };
}
