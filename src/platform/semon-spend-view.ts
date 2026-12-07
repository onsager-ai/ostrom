import { offsetDay } from "./adoption.ts";
import { readSpendSummary, type SpendSummaryReader } from "./budget-observer.ts";
import type { SemonSpendV2 } from "./semon-api.ts";
import {
  aggregateLaneSpend, cacheUnknownBand, compareSpend, createScopeLaneMapper, hasCacheUnknownFields, knownCachePointUsd,
  sumUsdRange, todayCacheUnknownBand, todayCacheUnknownUsage, type CacheUnknownCost, type ScopeLaneMapper, type SpendEstimate,
} from "./semon-spend-attribution.ts";
import { semonSpendDayLimit, type SemonSpendQuery, type SharedSpendBundle, type WindowedSpend } from "./semon-spend-client.ts";
import { calendarZone, type PlatformStore } from "./store.ts";
import { dashboardSpendWindows, spendWindow } from "./types.ts";
import type { AnalyticsSpendDigest, AnalyticsSummary, CacheUnknownBand, DashboardSpendWindow, FactoryRangeMetrics, FactorySeriesBucket } from "./types.ts";

const ratio = (numerator: number, denominator: number) => denominator === 0 ? null : numerator / denominator;
const dayMs = 86_400_000;
const hourMs = 3_600_000;

export function factorySpendQuery(
  { range, from, to, granularity }: Pick<FactoryRangeMetrics, "range" | "from" | "to" | "granularity">, tz: string,
): SemonSpendQuery | null {
  if (range !== "custom") return { range, granularity, tz };
  const zone = calendarZone(tz);
  // Factory's upper bound is exclusive, while Semon takes inclusive calendar dates.
  const firstDay = zone.day(Date.parse(from));
  const lastDay = zone.day(Date.parse(to) - 1);
  const days = (Date.parse(lastDay) - Date.parse(firstDay)) / dayMs + 1;
  return days > semonSpendDayLimit(granularity) ? null : { from: firstDay, to: lastDay, granularity, tz };
}

export function livePlanSpend(report: SemonSpendV2 | null) {
  const plan = report?.billing_headline.subscription_plans.find(({ provider, status }) =>
    provider === "google_ai_ultra" && status === "recorded");
  if (plan?.daily_amortized_usd == null || plan.monthly_usd === null) return null;
  const { label: name, monthly_usd: monthlyUsd, daily_amortized_usd: dailyUsd } = plan;
  const fraction = report?.freshness.elapsed_day_fraction;
  const todayUsd = fraction == null ? null : dailyUsd * fraction;
  return { planName: name, name, monthlyUsd, dailyUsd, todayUsd, observedAt: report?.generated_at_utc };
}

function legacyWindowCacheUnknown(report: SemonSpendV2, key: DashboardSpendWindow["key"]): {
  midpoint: number;
  band: CacheUnknownBand | null;
} {
  const { kiro_range: digest } = report.digest;
  if (key === "yesterday") {
    const day = digest.by_day[offsetDay(report.date_utc, -1)];
    return { midpoint: day?.usd_est ?? 0,
      band: day?.usd_range != null ? { usdRange: day.usd_range, tokens: null, steps: null } : null };
  }
  const models = key === "today" ? report.by_harness_model : report.window.by_harness_model;
  const legacyRows = models.filter((row) => row.cache_unknown && !hasCacheUnknownFields(row));
  const midpoint = legacyRows.reduce((sum, row) => sum + row.exact_plus_proxy_usd, 0);
  if (key === "today") {
    return { midpoint: legacyRows.length > 0 ? midpoint : digest.today_usd_midpoint ?? 0, band: todayCacheUnknownBand(report) };
  }
  return { midpoint, band: legacyRows.length > 0 ? {
    usdRange: legacyRows.reduce<CacheUnknownBand["usdRange"]>((sum, row) => sumUsdRange(sum, row.usd_range), null),
    tokens: legacyRows.reduce((sum, row) => sum + row.total_tokens, 0),
    steps: null,
  } : null };
}

export function liveDashboardSpend(bundle: SharedSpendBundle, now: Date) {
  const report = bundle.today;
  const yesterday = report && offsetDay(report.date_utc, -1);
  const yesterdayCost = report?.buckets.daily_90d.find(({ bucket }) => bucket === yesterday);
  const coverage = report?.pricing_coverage.today;
  const at = report?.generated_at_utc;
  return {
    rollupPaused: false,
    ...(report && { observedAt: at, asOf: report.freshness.latest_activity_utc ?? report.freshness.latest_step_utc ?? at }),
    windows: dashboardSpendWindows(at ?? now).map(({ methodTokens: _tokens, ...window }) => {
      const windowReport = window.key === "yesterday" ? report : bundle[window.key];
      const observedAt = windowReport?.generated_at_utc;
      const cost = window.key === "yesterday" ? yesterdayCost : windowReport?.totals[window.key];
      const days = window.key === "7d" ? 7 : window.key === "30d" ? 30 : 0;
      let usdEst = cost?.exact_plus_proxy_usd ?? (window.key === "yesterday" && report ? 0 : null);
      let band = cacheUnknownBand(cost);
      if (cost && windowReport && !hasCacheUnknownFields(cost)) {
        const floor = cost.exact_usd + cost.antigravity_list_usd;
        if (days > 0 && windowReport.window.range !== window.key) {
          usdEst = floor;
        } else {
          const legacy = legacyWindowCacheUnknown(windowReport, window.key);
          usdEst = Math.max(floor, Math.round((cost.exact_plus_proxy_usd - legacy.midpoint) * 1e12) / 1e12);
          band = legacy.band;
        }
      }
      return { ...window, usdEst, cacheUnknownBand: band,
        ...(observedAt !== undefined && { observedAt }),
        ...(observedAt !== undefined && days > 0 && {
          since: new Date(Date.parse(observedAt) - dayMs * days).toISOString(), until: observedAt, rolling: true,
        }),
        ...(window.key === "today" && coverage ? { methodShares: {
          exact: coverage.exact_pct, proxy: coverage.proxy_pct, range: coverage.range_pct, unpriced: coverage.unpriced_pct,
        } } : { methodShares: null }) };
    }),
    planSpend: livePlanSpend(report),
  };
}

export const spendRanges = { daily: "today", weekly: "7d", monthly: "30d" } as const;
const zeroSpend = { exact_usd: 0, priced_steps: 0, unpriced_steps: 0 };

function liveSpendSummary(
  report: SemonSpendV2 | null, filter: Parameters<SpendSummaryReader>[0], now: Date | string, laneCost?: typeof zeroSpend,
): ReturnType<SpendSummaryReader> {
  const { period, scopeKind } = filter;
  const cost = scopeKind === "team" ? report?.totals[spendRanges[period]] : laneCost;
  const preferredUsd = cost?.exact_usd ?? null;
  const until = report?.generated_at_utc;
  const since = report === null || until === undefined ? undefined
    : period === "daily" ? `${report.date_utc}T00:00:00.000Z`
      : scopeKind === "lane" ? `${report.window.from_date}T00:00:00.000Z`
      : new Date(Date.parse(until) - (period === "weekly" ? 7 : 30) * dayMs).toISOString();
  return {
    ...filter, ...spendWindow(period, now), rollupPaused: false,
    ...(cost !== undefined && since !== undefined && until !== undefined && { since, until }),
    status: cost === undefined ? "unavailable" : "available",
    ...(cost !== undefined && report !== null && { observedAt: report.generated_at_utc }),
    asOf: cost === undefined ? null : report?.freshness.latest_activity_utc ?? report?.generated_at_utc ?? null,
    snapshotId: cost === undefined ? null : report?.snapshot ?? null,
    coverage: cost === undefined ? "unknown" : cost.unpriced_steps > 0 ? "partial" : "complete",
    sourceCoverage: null, preferredUsd, usdEst: preferredUsd, sourceReportedUsd: null, billedUsd: null,
    ...(cost !== undefined && { pricedSteps: cost.priced_steps }),
    // Semon reports steps and tokens. It does not report session or run counts here.
    sessionCount: 0, snapshotCount: 0, unpricedCount: cost?.unpriced_steps ?? 0, incompleteCount: 0,
    unlinkedRunCount: 0, missingSnapshotCount: 0, staleSnapshotCount: 0, incompleteRunCount: 0,
    estimatedCount: 0, reportedCount: 0, billedCount: 0,
  };
}

export function liveSpendReader(
  store: PlatformStore, now: Date | string, bundle: SharedSpendBundle,
  { lanesById, mapScopeToLane } = createScopeLaneMapper(store),
): SpendSummaryReader {
  const laneSpend = new Map<keyof typeof spendRanges, ReturnType<typeof aggregateLaneSpend>>();
  return (filter) => {
    if (filter.source !== "semon") return readSpendSummary(store, filter, now);
    const { period, scopeKind, scopeId } = filter;
    const range = spendRanges[period];
    const report = bundle[range];
    const lane = scopeKind === "lane" && scopeId !== null ? lanesById.get(scopeId) : undefined;
    if (lane === undefined || report === null) return liveSpendSummary(report, filter, now);
    const rows = period === "daily" ? report.by_scope : report.window.range === range ? report.window.by_scope : undefined;
    if (rows === undefined) return liveSpendSummary(report, filter, now);
    let totals = laneSpend.get(period);
    if (totals === undefined) {
      totals = aggregateLaneSpend(rows, (scope) => mapScopeToLane(scope).toLowerCase());
      laneSpend.set(period, totals);
    }
    return liveSpendSummary(report, filter, now, totals.get(lane.slug.toLowerCase()) ?? zeroSpend);
  };
}

function spendBucketTime(bucket: string) {
  const offset = bucket.endsWith("Z") ? "Z" : bucket.slice(-6);
  return Date.parse(`${bucket.slice(0, 13)}:00:00${offset}`);
}

function partialCustomSpendWindow({ range, from, to, timeZone }: FactoryRangeMetrics) {
  if (range !== "custom") return null;
  const zone = calendarZone(timeZone);
  const start = Date.parse(from);
  const end = Date.parse(to);
  return start === zone.start(zone.day(start)) && end === zone.start(zone.day(end)) ? null : { start, end, zone };
}

export function projectFactorySpend(metrics: FactoryRangeMetrics, { requested: report, today }: WindowedSpend): FactoryRangeMetrics {
  const at = report?.generated_at_utc ?? null;
  const hourly = metrics.granularity === "hour";
  const window = report?.window;
  const partialWindow = partialCustomSpendWindow(metrics);
  const buckets = new Map(window?.buckets.map((row) =>
    [row.bucket.length > 10 ? new Date(spendBucketTime(row.bucket)).toISOString().slice(0, 13) : row.bucket, row]));
  const history = new Map((hourly ? report?.buckets.hourly_48h : window?.tz === "UTC" ? report?.buckets.daily_90d : [])
    ?.map((row) => [row.bucket, row]));
  const series = metrics.series.map((row) => {
    const measured = buckets.get(row.bucket);
    if (measured && partialWindow) {
      const { start, end, zone } = partialWindow;
      const bucketStart = hourly ? spendBucketTime(measured.bucket) : zone.start(measured.bucket);
      const bucketEnd = hourly ? bucketStart + hourMs : zone.start(offsetDay(measured.bucket, 1));
      // An aggregate bucket cannot isolate spend across a custom boundary inside it.
      if (bucketStart < start || bucketEnd > end) return row;
    }
    const utc = history.get(row.bucket);
    const aligned = !hourly || (measured !== undefined && spendBucketTime(measured.bucket) % hourMs === 0);
    const steps = aligned && utc?.total_tokens === measured?.total_tokens ? utc : undefined;
    // Semon emits zero for both empty buckets and buckets with usage but no exact price.
    const pricedUsd = measured && (measured.exact_usd > 0 || measured.total_tokens === 0
      || (steps?.priced_steps ?? 0) > 0 || window?.current.unpriced_steps === 0)
      ? measured.exact_usd : null;
    return {
      ...row, partial: row.partial || measured?.partial === true,
      pricedUsd, spendObservedAt: pricedUsd === null ? null : at,
      pricedSteps: steps?.priced_steps ?? null, unpricedSteps: steps?.unpriced_steps ?? null,
      costPerGoalDone: pricedUsd === null ? null : ratio(pricedUsd, row.completedGoals),
      costPerMergedPr: pricedUsd === null ? null : ratio(pricedUsd, row.mergedPrs),
    };
  });
  const bucketsWithSpend = series.filter(({ pricedUsd }) => pricedUsd !== null).length;
  const bucketsMissingSpend = series.length - bucketsWithSpend;
  const totals = metrics.range === "24h" ? report?.totals["24h"] : window?.current;
  const pricedUsd = partialWindow
    ? bucketsWithSpend === 0 ? null : series.reduce((sum, row) => sum + (row.pricedUsd ?? 0), 0)
    : totals?.exact_usd ?? null;
  const pricedSteps = partialWindow ? series.reduce((sum, row) => sum + (row.pricedSteps ?? 0), 0) : totals?.priced_steps ?? 0;
  const unpricedSteps = partialWindow ? series.reduce((sum, row) => sum + (row.unpricedSteps ?? 0), 0) : totals?.unpriced_steps ?? 0;
  const { completedGoals, mergedPrs } = metrics.ownerInteractionsPerUnit;
  return {
    ...metrics, series, spendTimeZone: metrics.timeZone,
    todayPricedUsd: today?.totals.today.metered_exact_usd ?? null, todayTimeZone: "UTC",
    todaySpendDate: today?.date_utc ?? metrics.todaySpendDate,
    spend: {
      rollupPaused: false, observedAt: at, todayObservedAt: today?.generated_at_utc ?? null, pricedUsd, pricedSteps, unpricedSteps,
      unpricedShare: ratio(unpricedSteps, pricedSteps + unpricedSteps), bucketsWithSpend, bucketsMissingSpend,
      partialBackfill: bucketsWithSpend > 0 && bucketsMissingSpend > 0,
      costPerGoalDone: pricedUsd === null ? null : ratio(pricedUsd, completedGoals),
      costPerMergedPr: pricedUsd === null ? null : ratio(pricedUsd, mergedPrs),
      ...(pricedUsd === null ? { missingReason: "Unavailable", missingSince: null } : {}),
    },
  };
}

export function liveAnalyticsSpendDigest(report: SemonSpendV2, mapScopeToLane: ScopeLaneMapper): AnalyticsSpendDigest {
  const { today, prev_7d: prior } = report.pricing_coverage;
  const projection = report.totals.eod_projection;
  const quota = report.antigravity_quota.groups.flatMap(({ buckets }) => buckets)
    .find(({ window }) => window === "weekly" || window === "7d");
  const todayBand = todayCacheUnknownBand(report);
  const last7d = cacheUnknownBand(report.totals["7d"]);
  const { prev_7d_daily_tokens: prev7dDailyTokens, prev_7d_daily_usd_range: priorRange } = report.digest.kiro_range;
  const breakdownBand = (row: CacheUnknownCost) => {
    const band = cacheUnknownBand(row);
    return band === null ? {} : { cacheUnknownUsdRange: band.usdRange, cacheUnknownTokens: band.tokens, cacheUnknownSteps: band.steps };
  };
  const usage = (row: SpendEstimate & Pick<SemonSpendV2["by_scope"][number], "prev_7d_daily_avg_usd">) =>
    ({ todayUsd: knownCachePointUsd(row), prev7dDailyAvgUsd: row.prev_7d_daily_avg_usd, ...breakdownBand(row) });
  const bySpend = (a: SpendEstimate, b: SpendEstimate, aTokens: number, bTokens: number) =>
    compareSpend(a, b) || bTokens - aTokens || (b.cache_unknown_tokens ?? 0) - (a.cache_unknown_tokens ?? 0);
  return {
    dateUtc: report.date_utc, generatedAtUtc: report.generated_at_utc,
    billingHeadline: report.billing_headline, quotaHeadroom: report.quota_headroom,
    eodProjection: projection?.elapsed_day_fraction == null ? null : {
      elapsedDayFraction: projection.elapsed_day_fraction,
      exactProjectedUsd: projection.exact_projected_eod_usd, exactPrev7dDailyUsd: projection.exact_prev_7d_daily_usd,
      exactVs7dRatio: projection.exact_projected_vs_7d_ratio,
      combinedProjectedUsd: projection.exact_plus_proxy_projected_eod_usd, combinedVs7dRatio: projection.exact_plus_proxy_projected_vs_7d_ratio,
    },
    pricingCoverage: {
      pricedPct: today.priced_pct, prev7dPricedPct: prior.priced_pct, exactPct: today.exact_pct,
      proxyPct: today.proxy_pct, rangePct: today.range_pct, unpricedPct: today.unpriced_pct,
    },
    cacheUnknownBand: todayBand || prev7dDailyTokens > 0 || last7d ? {
      today: todayBand ?? todayCacheUnknownUsage(report),
      prev7dDailyUsdRange: prev7dDailyTokens > 0 ? priorRange : null,
      prev7dDailyTokens, last7d,
    } : null,
    byLane: [...aggregateLaneSpend(report.by_scope, mapScopeToLane).values()]
      .sort((a, b) => bySpend(a, b, a.total_tokens, b.total_tokens) || a.lane.localeCompare(b.lane)).slice(0, 10)
      .map((row) => ({ lane: row.lane, ...usage(row) })),
    byModel: [...report.by_harness_model]
      .sort((a, b) => bySpend(a, b, a.total_tokens, b.total_tokens)
        || a.harness.localeCompare(b.harness) || (a.model ?? "").localeCompare(b.model ?? "")).slice(0, 10)
      .map((row) => ({ harness: row.harness, model: row.model ?? "Unknown", ...usage(row) })),
    byRoute: [...report.by_route]
      .sort((a, b) => bySpend(a, b, a.tokens, b.tokens) || a.route.localeCompare(b.route) || a.access.localeCompare(b.access))
      .map((row) => ({ route: row.route, access: row.access, calls: row.calls, todayUsd: knownCachePointUsd(row), ...breakdownBand(row) })),
    antigravityQuota: { ...report.antigravity_quota, quotaPct: quota?.used_pct ?? null, limitHits24h: null,
      nextWeeklyResetUtc: quota?.reset_time ?? null },
  };
}

export function liveAnalyticsCost(
  store: PlatformStore, { requested: report, today }: WindowedSpend, metrics: FactoryRangeMetrics,
  priorSeries: FactorySeriesBucket[] | undefined,
): AnalyticsSummary["cost"] {
  const window = report?.window;
  const todayCost = {
    digest: today && liveAnalyticsSpendDigest(today, createScopeLaneMapper(store).mapScopeToLane),
    todayCompare: { currentUsd: today?.totals.today.metered_exact_usd ?? null,
      priorUsd: today?.totals.same_time_yesterday?.metered_exact_usd ?? null, mode: "same_time_yesterday" as const },
  };
  if (!window || metrics.range === "24h" || partialCustomSpendWindow(metrics)) return { ...todayCost, completeDelta: null };
  const { current, prior_comparable: prior, from_date, to_date, buckets, granularity } = window;
  const priorCount = (field: "completedGoals" | "mergedPrs") =>
    priorSeries?.reduce((total, row) => total + row[field], 0) ?? 0;
  return {
    ...todayCost,
    completeDelta: {
      comparisonBasis: "semon_window",
      completeDays: (Date.parse(to_date) - Date.parse(from_date)) / dayMs + 1,
      ...(granularity === "hour" && { completeHours: buckets.filter(({ partial }) => !partial).length }),
      pricedUsd: current.exact_usd, priorPricedUsd: prior.exact_usd,
      costPerGoalDone: metrics.spend.costPerGoalDone, costPerMergedPr: metrics.spend.costPerMergedPr,
      priorCostPerGoalDone: ratio(prior.exact_usd, priorCount("completedGoals")),
      priorCostPerMergedPr: ratio(prior.exact_usd, priorCount("mergedPrs")),
      pricedShare: ratio(current.priced_steps, current.priced_steps + current.unpriced_steps),
      priorPricedShare: ratio(prior.priced_steps, prior.priced_steps + prior.unpriced_steps),
    },
  };
}
