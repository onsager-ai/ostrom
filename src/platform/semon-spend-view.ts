import { offsetDay } from "./adoption.ts";
import { readSpendSummary, type SpendSummaryReader } from "./budget-observer.ts";
import type { SemonSpendV2 } from "./semon-api.ts";
import { aggregateLaneSpend, createScopeLaneMapper, type ScopeLaneMapper } from "./semon-spend-attribution.ts";
import { semonSpendDayLimit, type SemonSpendQuery, type SharedSpendBundle, type WindowedSpend } from "./semon-spend-client.ts";
import { calendarZone, previousDayWindow, type PlatformStore } from "./store.ts";
import { dashboardSpendWindows, spendWindow } from "./types.ts";
import type { AnalyticsSpendDigest, AnalyticsSummary, FactoryRangeMetrics, FactorySeriesBucket } from "./types.ts";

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

export function liveDashboardSpend(bundle: SharedSpendBundle, now: Date, zone: ReturnType<typeof calendarZone>) {
  const report = bundle.today;
  const today = zone.start(zone.day(now.getTime()));
  const prior = previousDayWindow(zone, today, now.getTime() - today);
  const todayWindow = report?.window;
  const yesterdayCost = todayWindow?.prior_comparable ?? (zone.timeZone === "UTC" ? report?.buckets.daily_90d
    .find(({ bucket }) => bucket === zone.day(prior.start)) : undefined);
  // Semon's method breakdown is a UTC-day aggregate.
  const coverage = zone.timeZone === "UTC" ? report?.pricing_coverage.today : undefined;
  const at = report?.generated_at_utc;
  return {
    rollupPaused: false,
    ...(report && { observedAt: at, asOf: report.freshness.latest_activity_utc ?? report.freshness.latest_step_utc ?? at }),
    windows: dashboardSpendWindows(now).map(({ methodTokens: _tokens, ...window }) => {
      const windowReport = window.key === "yesterday" ? report : bundle[window.key];
      const observedAt = windowReport?.generated_at_utc;
      const cost = window.key === "yesterday" ? yesterdayCost : window.key === "today"
        ? todayWindow?.current ?? report?.totals.today : windowReport?.totals[window.key];
      const days = window.key === "7d" ? 7 : window.key === "30d" ? 30 : 0;
      return { ...window, usdEst: cost?.exact_plus_proxy_usd ?? null,
        stale: bundle.stale?.[window.key === "yesterday" ? "today" : window.key] === true,
        ...(window.key === "today" && { since: new Date(today).toISOString(),
          unpricedPct: cost && cost.total_tokens > 0 ? 100 * cost.unpriced_tokens / cost.total_tokens : null }),
        ...(window.key === "yesterday" && {
          since: new Date(prior.start).toISOString(), until: new Date(todayWindow ? prior.end : today).toISOString(),
          sameTime: Boolean(todayWindow),
        }),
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
  report: SemonSpendV2 | null, filter: Parameters<SpendSummaryReader>[0], now: Date | string,
  stale: boolean, laneCost?: typeof zeroSpend,
): ReturnType<SpendSummaryReader> {
  const { period, scopeKind } = filter;
  const todayWindow = period === "daily" && report?.window.range === "today" ? report.window : null;
  const cost = scopeKind === "team" ? todayWindow?.current ?? report?.totals[spendRanges[period]] : laneCost;
  const preferredUsd = cost?.exact_usd ?? null;
  const until = report?.generated_at_utc;
  const since = report === null || until === undefined ? undefined
    : todayWindow || (scopeKind === "lane" && period !== "daily")
      ? new Date(calendarZone(report.window.tz).start(report.window.from_date)).toISOString()
      : period === "daily" ? `${report.date_utc}T00:00:00.000Z`
      : new Date(Date.parse(until) - (period === "weekly" ? 7 : 30) * dayMs).toISOString();
  return {
    ...filter, ...spendWindow(period, now), rollupPaused: false, stale,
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
  mapper?: ReturnType<typeof createScopeLaneMapper>,
): SpendSummaryReader {
  let resolvedMapper = mapper;
  const laneSpend = new Map<keyof typeof spendRanges, ReturnType<typeof aggregateLaneSpend>>();
  return (filter) => {
    if (filter.source !== "semon") return readSpendSummary(store, filter, now);
    const { period, scopeKind, scopeId } = filter;
    const range = spendRanges[period];
    const report = bundle[range];
    const stale = bundle.stale?.[range] === true;
    if (scopeKind !== "lane" || scopeId === null || report === null) return liveSpendSummary(report, filter, now, stale);
    resolvedMapper ??= createScopeLaneMapper(store);
    const lane = resolvedMapper.lanesById.get(scopeId);
    if (lane === undefined) return liveSpendSummary(report, filter, now, stale);
    const rows = report.window.range === range ? report.window.by_scope : period === "daily" ? report.by_scope : undefined;
    if (rows === undefined) return liveSpendSummary(report, filter, now, stale);
    let totals = laneSpend.get(period);
    if (totals === undefined) {
      const { mapScopeToLane } = resolvedMapper;
      totals = aggregateLaneSpend(rows, (scope) => mapScopeToLane(scope).toLowerCase());
      laneSpend.set(period, totals);
    }
    return liveSpendSummary(report, filter, now, stale, totals.get(lane.slug.toLowerCase()) ?? zeroSpend);
  };
}

function spendBucketTime(bucket: string) {
  const offset = bucket.endsWith("Z") ? "Z" : bucket.slice(-6);
  return Date.parse(`${bucket.slice(0, 13)}:00:00${offset}`);
}

const hasExactSpend = (bucket: { exact_usd: number; total_tokens: number }, pricedSteps = 0, unpricedSteps?: number) =>
  bucket.exact_usd > 0 || bucket.total_tokens === 0 || pricedSteps > 0 || unpricedSteps === 0;

export function projectPriorHourlySpend(prior: FactoryRangeMetrics, { requested, today }: WindowedSpend): FactorySeriesBucket[] {
  // History contains whole UTC hours. A local window starting mid-hour has different bucket boundaries.
  if (Date.parse(prior.from) % hourMs !== 0) return prior.series;
  const report = requested?.buckets.hourly_48h.length ? requested : today;
  if (!report) return prior.series;
  const hours = new Map(report.buckets.hourly_48h.map((row) => [row.bucket, row]));
  return prior.series.map((row) => {
    const measured = hours.get(row.bucket);
    if (!measured) return row;
    const pricedUsd = hasExactSpend(measured, measured.priced_steps, measured.unpriced_steps) ? measured.exact_usd : null;
    return { ...row, pricedUsd, spendObservedAt: pricedUsd === null ? null : report.generated_at_utc,
      pricedSteps: measured.priced_steps, unpricedSteps: measured.unpriced_steps,
      costPerGoalDone: pricedUsd === null ? null : ratio(pricedUsd, row.completedGoals),
      costPerMergedPr: pricedUsd === null ? null : ratio(pricedUsd, row.mergedPrs),
    };
  });
}

function partialCustomSpendWindow({ range, from, to, timeZone }: FactoryRangeMetrics) {
  if (range !== "custom") return null;
  const zone = calendarZone(timeZone);
  const start = Date.parse(from);
  const end = Date.parse(to);
  return start === zone.start(zone.day(start)) && end === zone.start(zone.day(end)) ? null : { start, end, zone };
}

export function projectFactorySpend(metrics: FactoryRangeMetrics, { requested: report, today, stale }: WindowedSpend): FactoryRangeMetrics {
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
    const pricedUsd = measured && hasExactSpend(measured, steps?.priced_steps, steps?.unpriced_steps ?? window?.current.unpriced_steps)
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
    todayPricedUsd: today?.window?.current.exact_usd ?? today?.totals.today.metered_exact_usd ?? null,
    todayTimeZone: today?.window?.tz ?? metrics.timeZone,
    todaySpendDate: today?.window?.to_date ?? metrics.todaySpendDate,
    spend: {
      rollupPaused: false, observedAt: at, todayObservedAt: today?.generated_at_utc ?? null, pricedUsd, pricedSteps, unpricedSteps,
      stale: stale?.requested === true, todayStale: stale?.today === true,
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
  const usage = (row: Pick<SemonSpendV2["by_scope"][number], "usd_est" | "prev_7d_daily_avg_usd">) =>
    ({ todayUsd: row.usd_est, prev7dDailyAvgUsd: row.prev_7d_daily_avg_usd });
  const bySpend = (a: { todayUsd: number | null }, b: { todayUsd: number | null }) =>
    (b.todayUsd ?? -1) - (a.todayUsd ?? -1);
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
    byLane: [...aggregateLaneSpend(report.by_scope, mapScopeToLane).values()].map((row) => ({ lane: row.lane, ...usage(row) }))
      .sort((a, b) => bySpend(a, b) || a.lane.localeCompare(b.lane)).slice(0, 10),
    byModel: report.by_harness_model.map((row) => ({ harness: row.harness, model: row.model ?? "Unknown", ...usage(row) }))
      .sort(bySpend).slice(0, 10),
    byRoute: report.by_route.map(({ route, access, calls, usd_est }) => ({ route, access, calls, todayUsd: usd_est })).sort(bySpend),
    antigravityQuota: { ...report.antigravity_quota, quotaPct: quota?.used_pct ?? null, limitHits24h: null,
      nextWeeklyResetUtc: quota?.reset_time ?? null },
  };
}

export function liveAnalyticsCost(
  store: PlatformStore, { requested: report, today }: WindowedSpend, metrics: FactoryRangeMetrics,
  priorSeries: FactorySeriesBucket[] | undefined,
): AnalyticsSummary["cost"] {
  const window = (report ?? (metrics.range === "today" ? today : null))?.window;
  const comparableUsd = (bucket: SemonSpendV2["window"]["current"] | undefined) =>
    bucket && hasExactSpend(bucket, bucket.priced_steps, bucket.unpriced_steps) ? bucket.exact_usd : null;
  const todayCost = {
    digest: today && liveAnalyticsSpendDigest(today, createScopeLaneMapper(store).mapScopeToLane),
    todayCompare: { currentUsd: comparableUsd(today?.window?.current ?? today?.totals.today),
      priorUsd: comparableUsd(today?.window?.prior_comparable ?? today?.totals.same_time_yesterday),
      mode: "same_time_yesterday" as const },
  };
  if (!window || metrics.range === "24h" || partialCustomSpendWindow(metrics)) return { ...todayCost, completeDelta: null };
  const { current, prior_comparable: prior, from_date, to_date, buckets, granularity } = window;
  const priorCount = (field: "completedGoals" | "mergedPrs") =>
    priorSeries?.reduce((total, row) => total + row[field], 0) ?? 0;
  return {
    ...todayCost,
    completeDelta: {
      comparisonBasis: metrics.range === "today" ? "same_time_yesterday" : "semon_window",
      completeDays: (Date.parse(to_date) - Date.parse(from_date)) / dayMs + 1,
      ...(granularity === "hour" && { completeHours: buckets.filter(({ partial }) => !partial).length }),
      pricedUsd: comparableUsd(current), priorPricedUsd: comparableUsd(prior),
      costPerGoalDone: metrics.spend.costPerGoalDone, costPerMergedPr: metrics.spend.costPerMergedPr,
      priorCostPerGoalDone: comparableUsd(prior) === null ? null : ratio(prior.exact_usd, priorCount("completedGoals")),
      priorCostPerMergedPr: comparableUsd(prior) === null ? null : ratio(prior.exact_usd, priorCount("mergedPrs")),
      pricedShare: ratio(current.priced_steps, current.priced_steps + current.unpriced_steps),
      priorPricedShare: ratio(prior.priced_steps, prior.priced_steps + prior.unpriced_steps),
    },
  };
}
