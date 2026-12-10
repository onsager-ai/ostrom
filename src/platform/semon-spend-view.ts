import { offsetDay } from "./adoption.ts";
import { readSpendSummary, type SpendSummaryReader } from "./budget-observer.ts";
import type { SemonCacheEstimate, SemonSpendV2 } from "./semon-api.ts";
import {
  addWindowSpend, aggregateLaneSpend, aggregateWindowLaneSpend, createScopeLaneMapper, emptyWindowSpend,
  mergeEstimateSources, sumNullable, sumUsdRange, trulyUnpricedTokens, unestimatedCacheTokens, type ScopeLaneMapper,
} from "./semon-spend-attribution.ts";
import { semonSpendDayLimit, type SemonSpendQuery, type SharedSpendBundle, type WindowedSpend } from "./semon-spend-client.ts";
import { calendarZone, previousDayWindow, type PlatformStore } from "./store.ts";
import { dashboardSpendWindows, spendWindow } from "./types.ts";
import type { AnalyticsCacheEstimate, AnalyticsCostUnpriced, AnalyticsCostWindowBreakdown, AnalyticsSpendDigest, AnalyticsSummary, AnalyticsTodaySpend,
  AnalyticsTodaySpendBreakdown, AnalyticsWindowModelSpend, AnalyticsWindowRouteSpend,
  FactoryRangeMetrics, FactorySeriesBucket, FactorySpendBucket,
} from "./types.ts";

const ratio = (numerator: number, denominator: number) => denominator === 0 ? null : numerator / denominator;
const dayMs = 86_400_000;
const hourMs = 3_600_000;

function windowRatios(pricedUsd: number | null, matched: boolean, { completedGoals, mergedPrs }: Pick<FactorySeriesBucket, "completedGoals" | "mergedPrs">) {
  const spend = matched ? pricedUsd : null;
  return {
    costPerGoalDone: spend === null ? null : ratio(spend, completedGoals),
    costPerMergedPr: spend === null ? null : ratio(spend, mergedPrs),
  };
}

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

type SpendInterval = { start: number; end: number };

function selectedSpendHour(bucket: string, zone: ReturnType<typeof calendarZone>): SpendInterval | null {
  const suffix = bucket.endsWith("Z") ? "Z" : bucket.slice(-6);
  const start = Date.parse(`${bucket.slice(0, 13)}:00:00${suffix}`);
  const end = start + hourMs;
  if (!Number.isFinite(start)) return null;
  const offset = suffix === "Z" ? 0 : Date.parse(`${bucket.slice(0, 13)}:00:00Z`) - start;
  const matches = (time: number) => {
    const name = zone.offsetAt(time);
    if (name === "UTC") return offset === 0;
    const [, sign, hours, minutes = "0"] = /^UTC([+-])(\d{1,2})(?::(\d{2}))?$/.exec(name) ?? [];
    return (sign === "-" ? -1 : 1) * (Number(hours) * 60 + Number(minutes)) * 60_000 === offset;
  };
  const startsInOffset = matches(start);
  const endsInOffset = matches(end - 1);
  if (startsInOffset && endsInOffset) return { start, end };
  if (!startsInOffset && !endsInOffset) return null;
  // Semon intersects the labeled wall-clock hour with the applicable timezone offset segment.
  let low = start + 1;
  let high = end - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (matches(middle) === startsInOffset) low = middle + 1;
    else high = middle;
  }
  return startsInOffset ? { start, end: low } : { start: low, end };
}

function windowExactUsd(
  bucket: TodayCacheCoverage & { exact_usd: number; total_tokens: number }, pricedSteps = 0, unpricedSteps?: number,
) {
  if (bucket.exact_usd > 0) return bucket.exact_usd;
  return !todayCacheUnknown(bucket) && (bucket.total_tokens === 0 || pricedSteps > 0 || unpricedSteps === 0) ? 0 : null;
}

type TodayMeteredCost = Pick<SpendWindow["current"],
  "metered_exact_plus_proxy_usd" | "exact_plus_proxy_usd" | "antigravity_list_usd" | "total_tokens"> & TodayCacheCoverage & {
    usd_est?: number | null;
  };

function hasMeteredZero(row: TodayMeteredCost, coverage?: SpendWindow["current"]) {
  if (!coverage || coverage.unpriced_steps !== 0 || coverage.unpriced_tokens !== 0) return false;
  const zero = (cost: TodayMeteredCost) => cost.metered_exact_plus_proxy_usd === 0 && cost.exact_plus_proxy_usd === 0
    && cost.antigravity_list_usd === 0 && (cost.usd_est ?? 0) === 0 && !todayCacheUnknown(cost);
  // Semon counts only native priced steps. Selected buckets need counts from the same interval.
  return zero(row) && zero(coverage)
    && (coverage.priced_steps > 0 || (row.total_tokens === 0 && coverage.total_tokens === 0));
}

function todayMeteredUsd(row: TodayMeteredCost, coverage?: SpendWindow["current"]) {
  if (row.metered_exact_plus_proxy_usd > 0) return row.metered_exact_plus_proxy_usd;
  return hasMeteredZero(row, coverage) ? 0 : null;
}

const todayTotalMeteredUsd = (row: SpendWindow["current"]) => todayMeteredUsd(row, row);

export function projectPriorHourlySpend(prior: FactoryRangeMetrics, { requested, today }: WindowedSpend): FactorySeriesBucket[] {
  // History contains whole UTC hours. A local window starting mid-hour has different bucket boundaries.
  if (Date.parse(prior.from) % hourMs !== 0) return prior.series;
  const report = requested?.buckets.hourly_48h.length ? requested : today;
  if (!report) return prior.series;
  const zone = calendarZone(prior.timeZone);
  const hours = new Map(report.buckets.hourly_48h.map((row) => [row.bucket, row]));
  return prior.series.map((row) => {
    const measured = hours.get(row.bucket);
    if (!measured || row.partial) return row;
    const start = Date.parse(`${row.bucket}:00:00Z`);
    if (!zone.hourLabel(start).endsWith(":00") || zone.offsetAt(start) !== zone.offsetAt(start + hourMs - 1)) return row;
    const pricedUsd = todayMeteredUsd(measured, measured);
    return { ...row, pricedUsd, spendObservedAt: pricedUsd === null ? null : report.generated_at_utc,
      pricedSteps: measured.priced_steps, unpricedSteps: measured.unpriced_steps,
      ...windowRatios(pricedUsd, !row.partial, row),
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

function selectedSpendReport({ requested, today }: WindowedSpend, range: FactoryRangeMetrics["range"]) {
  return requested ?? (range === "today" ? today : null);
}

function verifiedSpendBounds(window: SpendWindow | undefined) {
  const { start, end, as_of: asOf } = window ?? {};
  if (start && end && asOf && Date.parse(start) < Date.parse(end) && Date.parse(end) <= Date.parse(asOf)) {
    return { start, end, asOf };
  }
}

export function projectFactorySpend(metrics: FactoryRangeMetrics, bundle: WindowedSpend): FactoryRangeMetrics {
  const { today, stale } = bundle;
  const report = selectedSpendReport(bundle, metrics.range);
  const isToday = metrics.range === "today";
  const at = report?.generated_at_utc ?? null;
  const hourly = metrics.granularity === "hour";
  const window = report?.window;
  const partialWindow = partialCustomSpendWindow(metrics);
  const start = Date.parse(metrics.from);
  const end = Date.parse(metrics.to);
  const cutoff = at === null ? NaN : Date.parse(at);
  const zone = calendarZone(metrics.timeZone);
  type SpendPoint = { measured: SpendWindow["buckets"][number]; interval?: SpendInterval };
  const buckets = new Map<string, SpendPoint[]>();
  if (window?.granularity === metrics.granularity && window.tz === metrics.timeZone) {
    for (const measured of window.buckets) {
      const labelDay = measured.bucket.slice(0, 10);
      if (labelDay < window.from_date || labelDay > window.to_date) continue;
      if (!hourly) {
        if (measured.bucket.length === 10) buckets.set(measured.bucket, [{ measured }]);
        continue;
      }
      if (measured.bucket.length === 10) continue;
      const interval = selectedSpendHour(measured.bucket, zone);
      if (!interval || interval.start < start || interval.start > cutoff || interval.start >= end
        || (measured.partial ? Math.min(cutoff, interval.end) : interval.end) > end) continue;
      const key = new Date(interval.start).toISOString().slice(0, 13);
      const points = buckets.get(key);
      if (points) points.push({ measured, interval });
      else buckets.set(key, [{ measured, interval }]);
    }
  }
  const bounds = verifiedSpendBounds(window);
  const verifiedStart = Date.parse(bounds?.start ?? "");
  const verifiedEnd = Date.parse(bounds?.end ?? "");
  const sameZone = window?.tz === metrics.timeZone;
  const matchedTotal = sameZone && metrics.range !== "24h" && !partialWindow
    && verifiedStart === start && verifiedEnd === Date.parse(metrics.countedThrough);
  const history = new Map((hourly ? report?.buckets.hourly_48h : window?.tz === "UTC" ? report?.buckets.daily_90d : [])
    ?.map((row) => [row.bucket, row]));
  let bucketEstimatedUsd: number | undefined;
  const project = (row: FactorySeriesBucket, point?: SpendPoint): FactorySeriesBucket => {
    const measured = point?.measured;
    const interval = point?.interval;
    if (measured && partialWindow) {
      const { start, end, zone } = partialWindow;
      const bucketStart = interval?.start ?? zone.start(measured.bucket);
      const bucketEnd = interval?.end ?? zone.start(offsetDay(measured.bucket, 1));
      // An aggregate bucket cannot isolate spend across a custom boundary inside it.
      if (bucketStart < start || bucketEnd > end) return { ...row, ...windowRatios(null, false, row) };
    }
    const utc = history.get(row.bucket);
    const aligned = !hourly || (interval !== undefined && interval.start % hourMs === 0 && interval.end - interval.start === hourMs);
    const sameCutoff = !interval || measured?.partial === (cutoff < interval.end);
    const steps = aligned && sameCutoff && utc?.total_tokens === measured?.total_tokens ? utc : undefined;
    // Selected buckets omit pricing counts. Whole-window counts cannot resolve an ambiguous zero.
    let pricedUsd: number | null = null;
    if (measured) {
      if (isToday) {
        pricedUsd = todayMeteredUsd(measured, steps);
      } else {
        pricedUsd = hourly && measured.exact_usd === 0
          ? todayMeteredUsd(measured, steps) === 0 ? 0 : null
          : windowExactUsd(measured, steps?.priced_steps, steps?.unpriced_steps ?? window?.current.unpriced_steps);
      }
    }
    if (partialWindow && measured?.cache_estimated_usd !== undefined) {
      bucketEstimatedUsd = (bucketEstimatedUsd ?? 0) + measured.cache_estimated_usd;
    }
    const bucketStart = hourly ? Date.parse(`${row.bucket}:00:00Z`) : zone.start(row.bucket);
    const bucketEnd = hourly ? bucketStart + hourMs : zone.start(offsetDay(row.bucket, 1));
    const matchedBucket = measured !== undefined && sameZone && aligned && !row.partial && !measured.partial
      && bucketStart >= verifiedStart && bucketEnd <= verifiedEnd;
    return {
      ...row, partial: ((interval === undefined || aligned) && row.partial) || measured?.partial === true
        || (interval !== undefined && cutoff < interval.end),
      ...(interval && !aligned && { spendInterval: { from: new Date(interval.start).toISOString(), to: new Date(interval.end).toISOString() } }),
      pricedUsd, spendObservedAt: pricedUsd === null ? null : at,
      pricedSteps: steps?.priced_steps ?? null, unpricedSteps: steps?.unpriced_steps ?? null,
      ...windowRatios(pricedUsd, matchedBucket, row),
    };
  };
  const splitHours = [...buckets.values()].some((points) => points.length > 1);
  const series = metrics.series.map((row) => {
    const points = buckets.get(row.bucket);
    return project(row, points?.length === 1 ? points[0] : undefined);
  });
  // Keep split spend intervals out of the UTC activity series, where counts cannot be split.
  const spendSeries = splitHours ? series.flatMap<FactorySpendBucket>((row) => {
    const points = buckets.get(row.bucket);
    if (!points || points.length < 2) return [row];
    return points.map((point) => {
      const { bucket, label, partial, spendInterval, pricedUsd, spendObservedAt, pricedSteps, unpricedSteps } = project(row, point);
      return { bucket, label, partial, ...(spendInterval && { spendInterval }), pricedUsd,
        spendObservedAt: spendObservedAt ?? null, pricedSteps, unpricedSteps,
        completedGoals: null, mergedPrs: null, costPerGoalDone: null, costPerMergedPr: null };
    });
  }) : undefined;
  const spendRows = spendSeries ?? series;
  const bucketsWithSpend = spendRows.filter(({ pricedUsd }) => pricedUsd !== null).length;
  const bucketsMissingSpend = spendRows.length - bucketsWithSpend;
  const totals = metrics.range === "24h" ? report?.totals["24h"] : window?.current;
  const pricedUsd = partialWindow
    ? bucketsWithSpend === 0 ? null : spendRows.reduce((sum, row) => sum + (row.pricedUsd ?? 0), 0)
    : totals ? isToday ? todayTotalMeteredUsd(totals) : windowExactUsd(totals, totals.priced_steps, totals.unpriced_steps) : null;
  const estimatedUsd = isToday ? undefined : partialWindow ? bucketEstimatedUsd : totals?.cache_estimated_usd;
  // Use the same selected calendar window as the exact subtotal. The rolling UTC totals cover a different interval.
  const weekAmounts = metrics.range === "7d" && window?.range === "7d"
    && window.tz === metrics.timeZone && window.granularity === metrics.granularity
    && zone.start(window.from_date) === start && zone.start(offsetDay(window.to_date, 1)) === end
    && cutoff >= start && cutoff < end && (window.end === undefined || Date.parse(window.end) === cutoff)
    ? spendAmounts([window.current]) : null;
  const pricedSteps = partialWindow ? spendRows.reduce((sum, row) => sum + (row.pricedSteps ?? 0), 0) : totals?.priced_steps ?? 0;
  const unpricedSteps = partialWindow ? spendRows.reduce((sum, row) => sum + (row.unpricedSteps ?? 0), 0) : totals?.unpriced_steps ?? 0;
  const { completedGoals, mergedPrs } = metrics.ownerInteractionsPerUnit;
  const todayTotal = today ? spendAmounts([today.window?.current ?? today.totals.today]) : null;
  return {
    ...metrics, series, ...(spendSeries && { spendSeries }), spendTimeZone: metrics.timeZone,
    todayPricedUsd: todayTotal?.exactUsd ?? (todayTotal && todayTotal.knownCacheProxyUsd > 0 ? todayTotal.knownCacheProxyUsd : null),
    todayTimeZone: today?.window?.tz ?? metrics.timeZone,
    todaySpendDate: today?.window?.to_date ?? metrics.todaySpendDate,
    spend: {
      rollupPaused: false, observedAt: at, todayObservedAt: today?.generated_at_utc ?? null, pricedUsd, pricedSteps, unpricedSteps,
      ...(estimatedUsd !== undefined && { estimatedUsd, usdEstimated: true }),
      ...(weekAmounts && { knownCacheProxyUsd: weekAmounts.knownCacheProxyUsd, antigravityListUsd: weekAmounts.antigravityListUsd }),
      stale: (bundle.requested === null && metrics.range === "today" ? stale?.today : stale?.requested) === true,
      todayStale: stale?.today === true, completedGoals, mergedPrs,
      unpricedShare: ratio(unpricedSteps, pricedSteps + unpricedSteps), bucketsWithSpend, bucketsMissingSpend,
      partialBackfill: bucketsWithSpend > 0 && bucketsMissingSpend > 0,
      ...(pricedUsd !== null && !matchedTotal && { goalCostWindowUnverified: true, prCostWindowUnverified: true }),
      ...windowRatios(pricedUsd, matchedTotal, { completedGoals, mergedPrs }),
      ...(pricedUsd === null ? { missingReason: "Unavailable", missingSince: null } : {}),
    },
  };
}

function analyticsRoutes(rows: SemonSpendV2["by_route"]): AnalyticsSpendDigest["byRoute"] {
  return rows.map(({ route, access, calls, usd_est }) => ({ route, access, calls, todayUsd: usd_est }))
    .sort((a, b) => (b.todayUsd ?? -1) - (a.todayUsd ?? -1));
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
    cacheEstimation: {
      today: cacheEstimate(report.totals.today, today.cache_estimation),
      prev_7d: cacheEstimate(report.totals.prev_7d, prior.cache_estimation),
    },
    billingHeadline: report.billing_headline, quotaHeadroom: report.quota_headroom,
    eodProjection: projection?.elapsed_day_fraction == null ? null : {
      elapsedDayFraction: projection.elapsed_day_fraction,
      exactProjectedUsd: projection.exact_projected_eod_usd, exactPrev7dDailyUsd: projection.exact_prev_7d_daily_usd,
      exactVs7dRatio: projection.exact_projected_vs_7d_ratio,
      combinedProjectedUsd: projection.exact_plus_proxy_projected_eod_usd, combinedVs7dRatio: projection.exact_plus_proxy_projected_vs_7d_ratio,
    },
    pricingCoverage: {
      pricedPct: Math.max(0, today.priced_pct - (today.cache_estimated_pct ?? 0)),
      prev7dPricedPct: Math.max(0, prior.priced_pct - (prior.cache_estimated_pct ?? 0)), exactPct: today.exact_pct,
      proxyPct: today.proxy_pct, rangePct: today.range_pct, unpricedPct: today.unpriced_pct,
    },
    byLane: [...aggregateLaneSpend(report.by_scope, mapScopeToLane).values()].map((row) => ({ lane: row.lane, ...usage(row) }))
      .sort((a, b) => bySpend(a, b) || a.lane.localeCompare(b.lane)).slice(0, 10),
    byModel: report.by_harness_model.map((row) => ({ harness: row.harness, model: row.model ?? "Unknown", ...usage(row) }))
      .sort(bySpend).slice(0, 10),
    byRoute: analyticsRoutes(report.by_route),
    antigravityQuota: { ...report.antigravity_quota, quotaPct: quota?.used_pct ?? null, limitHits24h: null,
      nextWeeklyResetUtc: quota?.reset_time ?? null },
  };
}

type SpendWindow = SemonSpendV2["window"];
type WindowModelRow = SpendWindow["by_harness_model"][number];
type WindowModel = WindowModelRow & { model: string };

type TodayCacheCoverage = Pick<SpendWindow["current"], "cache_unknown_tokens" | "cache_unknown_steps" |
  "cache_unknown_usd_range" | "cache_estimated_tokens" | "cache_estimated_steps" | "cache_estimated_usd" |
  "cache_range_only_tokens" | "cache_range_only_steps"> & { cache_unknown?: boolean; usd_range?: [number, number] | null };
type TodayCost = SpendWindow["current"] & TodayMeteredCost;

function cacheEstimate(row?: TodayCacheCoverage, cohorts: SemonCacheEstimate[] = []): AnalyticsCacheEstimate {
  return { usd: row?.cache_estimated_usd ?? null, range: row?.cache_unknown_usd_range ?? null,
    estimatedTokens: row?.cache_estimated_tokens ?? null, unknownTokens: row?.cache_unknown_tokens ?? null,
    estimatedSteps: row?.cache_estimated_steps ?? null, unknownSteps: row?.cache_unknown_steps ?? null, cohorts };
}

function todayCacheUnknown(row: TodayCacheCoverage) {
  return row.cache_unknown === true || (row.cache_unknown_tokens ?? 0) > 0 || (row.cache_unknown_steps ?? 0) > 0
    || (row.cache_estimated_tokens ?? 0) > 0 || (row.cache_estimated_steps ?? 0) > 0 || row.cache_estimated_usd !== undefined
    || (row.cache_range_only_tokens ?? 0) > 0 || (row.cache_range_only_steps ?? 0) > 0
    || (row.cache_unknown_usd_range ?? row.usd_range) != null;
}

function hasTodayUsage(row: TodayCost) {
  return row.total_tokens > 0 || row.priced_steps > 0 || row.unpriced_steps > 0 || row.unpriced_tokens > 0
    || row.metered_exact_plus_proxy_usd > 0 || row.exact_plus_proxy_usd > 0 || row.antigravity_list_usd > 0
    || row.usd_est != null || todayCacheUnknown(row);
}

function spendAmounts(rows: TodayCost[]): AnalyticsTodaySpend {
  const total: AnalyticsTodaySpend = { exactUsd: null, knownCacheProxyUsd: 0, cacheUnknownRange: null, antigravityListUsd: 0, partial: false };
  let hasUsage = false;
  let exactUsd = 0;
  for (const row of rows) {
    const partial = row.unpriced_steps > 0 || row.unpriced_tokens > 0 || todayCacheUnknown(row);
    // Both producer versions exclude unknown-cache midpoints from the metered point.
    const proxy = Math.max(0, row.metered_exact_plus_proxy_usd - row.metered_exact_usd);
    hasUsage ||= hasTodayUsage(row);
    if (row.metered_exact_usd > 0 || ((row.priced_steps > 0 || row.usd_est === 0) && hasMeteredZero(row, row))) {
      exactUsd += row.metered_exact_usd;
      total.exactUsd = exactUsd;
    }
    total.knownCacheProxyUsd += proxy;
    if (row.cache_estimated_usd !== undefined) total.cacheEstimatedUsd = (total.cacheEstimatedUsd ?? 0) + row.cache_estimated_usd;
    total.cacheUnknownRange = sumUsdRange(total.cacheUnknownRange, row.cache_unknown_usd_range ?? row.usd_range);
    total.antigravityListUsd += row.antigravity_list_usd;
    total.partial ||= partial;
  }
  if (!hasUsage) total.exactUsd = 0;
  return total;
}

function todaySpendBreakdown(
  report: SemonSpendV2, metrics: FactoryRangeMetrics, mapScopeToLane: ScopeLaneMapper,
): AnalyticsTodaySpendBreakdown | null {
  const { window } = report;
  const zone = calendarZone(metrics.timeZone);
  const start = Date.parse(metrics.from);
  const cutoff = Date.parse(report.generated_at_utc);
  const day = zone.day(start);
  if (window.range !== "today" || window.tz !== metrics.timeZone || window.from_date !== day || window.to_date !== day
    || cutoff < start || cutoff > Date.parse(metrics.to) || zone.day(cutoff) !== day) return null;

  const total = spendAmounts([window.current]);
  const prior = spendAmounts([window.prior_comparable]);
  const elapsed = cutoff - start;
  const previous = previousDayWindow(zone, start, elapsed);
  // Row-level prior amounts carry no pricing coverage. Only the aggregate can be compared.
  const hasCacheCoverage = [window.current, window.prior_comparable].every((row) =>
    row.cache_unknown_steps !== undefined && row.cache_unknown_tokens !== undefined);
  const priorExactUsd = elapsed > 0 && previous.end - previous.start === elapsed
    && hasCacheCoverage && !total.partial && !prior.partial && total.knownCacheProxyUsd === 0 && prior.knownCacheProxyUsd === 0
    && total.exactUsd !== null && prior.exactUsd !== null ? prior.exactUsd : null;
  const bySpend = (a: AnalyticsTodaySpend, b: AnalyticsTodaySpend) =>
    (b.exactUsd ?? 0) + b.knownCacheProxyUsd - (a.exactUsd ?? 0) - a.knownCacheProxyUsd
    || Number(b.partial) - Number(a.partial) || b.antigravityListUsd - a.antigravityListUsd;
  const byLane = [...Map.groupBy(window.by_scope, mapScopeToLane)]
    .map(([lane, rows]) => ({ lane, ...spendAmounts(rows) }))
    .sort((a, b) => bySpend(a, b) || a.lane.localeCompare(b.lane)).slice(0, 10);
  const antigravitySubscription = report.billing_headline.subscription_list_equivalent.some(({ route, kind }) =>
    route === "antigravity" && kind === "point");
  const byModel = [...Map.groupBy(windowModelRows(window).filter(hasTodayUsage), ({ harness, model }) => JSON.stringify([harness, model]))]
    .map(([, rows]) => {
      const { harness, model } = rows[0]!;
      const spend = spendAmounts(rows);
      // The model estimate can include catalog and fallback list prices in the same row.
      if (harness === "antigravity" && antigravitySubscription) {
        spend.antigravityListUsd = rows.reduce((sum, row) => sum + (row.metered_exact_plus_proxy_usd === 0
          ? Math.max(row.antigravity_list_usd, row.usd_est ?? 0) : row.antigravity_list_usd), 0);
      }
      return { harness, model: model ?? "Unknown", ...spend };
    })
    .sort((a, b) => bySpend(a, b) || a.model.localeCompare(b.model)).slice(0, 10);
  return { total, priorExactUsd, byLane, byModel,
    ...(window.by_route !== undefined && { byRoute: analyticsRoutes(window.by_route) }) };
}

function windowModelRows(window: SpendWindow | undefined): WindowModelRow[] {
  return (window?.by_harness_model ?? []).filter((row) => row.model?.trim() !== "<synthetic>");
}

function windowUnpriced(current: SpendWindow["current"], models: WindowModelRow[]): AnalyticsCostUnpriced {
  const byHarness = new Map<string, AnalyticsCostUnpriced["byHarness"][number]>();
  for (const row of models) {
    const tokens = trulyUnpricedTokens(row);
    if (tokens === 0) continue;
    const cacheRangeOnlyTokens = unestimatedCacheTokens(row);
    const harness = row.harness;
    const total = byHarness.get(harness) ?? { harness, tokens: 0, unpricedTokens: 0, cacheUnknownTokens: 0, cacheUnknownRange: null };
    total.tokens += tokens;
    total.unpricedTokens += row.unpriced_tokens;
    total.cacheUnknownTokens += cacheRangeOnlyTokens;
    if (cacheRangeOnlyTokens > 0) {
      total.cacheUnknownRange = sumUsdRange(total.cacheUnknownRange, row.cache_unknown_usd_range ?? row.usd_range);
    }
    byHarness.set(harness, total);
  }
  const cacheRangeOnlyTokens = unestimatedCacheTokens(current);
  const unpriced: AnalyticsCostUnpriced = {
    totalTokens: trulyUnpricedTokens(current), unpricedTokens: current.unpriced_tokens,
    cacheUnknownTokens: current.cache_unknown_tokens ?? 0, cacheRangeOnlyTokens,
    estimatedTokens: current.cache_estimated_tokens ?? 0, estimatedUsd: current.cache_estimated_usd ?? 0,
    cacheUnknownRange: cacheRangeOnlyTokens > 0 ? current.cache_unknown_usd_range ?? null : null,
    antigravityListUsd: current.antigravity_list_usd,
    byHarness: [...byHarness.values()].sort((a, b) => b.tokens - a.tokens || a.harness.localeCompare(b.harness)),
  };
  mergeEstimateSources(unpriced, current.cache_estimate_sources);
  return unpriced;
}

function windowModels(rows: WindowModelRow[]): AnalyticsWindowModelSpend[] {
  const named = rows.filter((row): row is WindowModel => {
    const model = row.model?.trim();
    return !!model && !/^<.*>$/.test(model);
  });
  const byModel = new Map<string, AnalyticsWindowModelSpend>();
  for (const row of named) {
    const { harness, model } = row;
    const key = JSON.stringify([harness, model]);
    const total = byModel.get(key) ?? { harness, model, ...emptyWindowSpend() };
    addWindowSpend(total, row, row.cache_unknown_usd_range ?? row.usd_range);
    byModel.set(key, total);
  }
  return [...byModel.values()].filter((row) =>
    row.totalUsd > 0 || row.priorTotalUsd > 0 || row.antigravityListUsd > 0 || row.totalTokens > 0
    || row.totalUnpricedTokens > 0 || (row.pricedSteps ?? 0) > 0 || (row.unpricedSteps ?? 0) > 0)
    .sort((a, b) => {
      const spend = a.totalUsd > 0 || b.totalUsd > 0
        ? b.totalUsd - a.totalUsd
        : b.antigravityListUsd - a.antigravityListUsd || b.totalUnpricedTokens - a.totalUnpricedTokens;
      return spend || a.model.localeCompare(b.model);
    });
}

const routeLabels = new Map([
  ["google_ultra", "Google AI Ultra"], ["google_ai_ultra", "Google AI Ultra"],
  ["codex", "Codex"], ["kiro", "Kiro"], ["copilot", "Copilot"], ["openrouter", "OpenRouter"],
  ["claude", "Claude"], ["anthropic", "Anthropic"], ["openai", "OpenAI"],
]);

function compareWindowRoutes(a: AnalyticsWindowRouteSpend, b: AnalyticsWindowRouteSpend): number {
  return Number(a.label === "Other") - Number(b.label === "Other")
    || (b.usdEst ?? 0) - (a.usdEst ?? 0) || b.calls - a.calls || a.label.localeCompare(b.label);
}

function windowRoutes(rows: NonNullable<SpendWindow["by_route"]>): AnalyticsWindowRouteSpend[] {
  const byRoute = new Map<string, AnalyticsWindowRouteSpend>();
  for (const row of rows) {
    const route = row.route.trim().toLowerCase();
    const normalizedAccess = row.access.trim().toLowerCase();
    const other = route.startsWith("unmatched:") || normalizedAccess === "unknown";
    const key = route.slice(route.indexOf(":") + 1);
    const label = other ? "Other" : routeLabels.get(key) ?? key.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
    const access = other ? "other" : normalizedAccess;
    const group = JSON.stringify([label, access]);
    const total: AnalyticsWindowRouteSpend = byRoute.get(group) ?? { label, access, calls: 0, usdEst: null, usdRange: null, unpricedTokens: 0, source: "window_route" };
    total.calls += row.calls;
    const rangeOnlyTokens = unestimatedCacheTokens(row);
    const estimatedUsd = row.cache_estimated_usd ?? 0;
    const usdEst = row.usd_est ?? (estimatedUsd > 0 ? estimatedUsd : null);
    total.usdEst = sumNullable(total.usdEst, usdEst);
    if (row.cache_estimated_usd !== undefined) {
      total.estimatedUsd = (total.estimatedUsd ?? 0) + estimatedUsd;
      total.usdEstimated = total.estimatedUsd > 0;
    }
    const hasCacheEstimate = estimatedUsd > 0 || (row.cache_estimated_tokens ?? 0) > 0
      || (row.cache_unknown_tokens ?? 0) > rangeOnlyTokens;
    // A legacy route can still carry a proxy range alongside the point price.
    if (rangeOnlyTokens > 0 || usdEst === null || !hasCacheEstimate) {
      total.usdRange = sumUsdRange(total.usdRange, row.cache_unknown_usd_range ?? row.usd_range);
    }
    total.unpricedTokens += rangeOnlyTokens;
    byRoute.set(group, total);
  }
  return [...byRoute.values()].sort(compareWindowRoutes);
}

const harnessRouteLabels = new Map([["codex", "Codex"], ["antigravity", "Google AI Ultra"], ["claude", "Claude"]]);

function windowHarnessRoutes(rows: WindowModelRow[]): AnalyticsWindowRouteSpend[] {
  type RouteTotal = AnalyticsWindowRouteSpend & { exactUsd: number; listEstUsd: number };
  const byRoute = new Map<string, RouteTotal>();
  for (const row of rows) {
    const label = harnessRouteLabels.get(row.harness) ?? "Other";
    const total: RouteTotal = byRoute.get(label) ?? {
      label, access: label === "Other" ? "other" : "subscription", calls: 0, usdEst: null, usdRange: null,
      exactUsd: 0, listEstUsd: 0, unpricedTokens: 0, source: "window_harness",
    };
    total.calls += Math.max(row.priced_steps + row.unpriced_steps, row.cache_unknown_steps ?? 0);
    total.exactUsd += row.exact_usd;
    total.listEstUsd += row.antigravity_list_usd;
    if (row.cache_estimated_usd !== undefined) {
      total.estimatedUsd = (total.estimatedUsd ?? 0) + row.cache_estimated_usd;
      total.usdEstimated = total.estimatedUsd > 0;
    }
    if (unestimatedCacheTokens(row) > 0) total.usdRange = sumUsdRange(total.usdRange, row.cache_unknown_usd_range);
    total.unpricedTokens += trulyUnpricedTokens(row);
    byRoute.set(label, total);
  }
  return [...byRoute.values()]
    .map((row) => ({ ...row, usdEst: (row.exactUsd + (row.estimatedUsd ?? 0)) || row.listEstUsd || null }))
    .filter((row) => row.calls > 0 || row.usdEst !== null || row.usdRange !== null || row.unpricedTokens > 0)
    .sort(compareWindowRoutes);
}

export function liveAnalyticsCost(
  store: PlatformStore, bundle: WindowedSpend, metrics: FactoryRangeMetrics,
  priorMergedPrs: number | null,
): AnalyticsSummary["cost"] {
  const { today } = bundle;
  const activeReport = selectedSpendReport(bundle, metrics.range);
  const window = activeReport?.window;
  const activeWindow = window && metrics.range !== "24h" && !partialCustomSpendWindow(metrics) ? window : undefined;
  const bounds = verifiedSpendBounds(activeWindow);
  const todayWindow = today?.window;
  const models = windowModelRows(activeWindow);
  const comparisonBasis: AnalyticsCostWindowBreakdown["comparisonBasis"] =
    metrics.range === "today" ? "same_time_yesterday" : "semon_window";
  const lanes = activeWindow || today ? store.listLanes() : [];
  const mapper = activeWindow || today ? createScopeLaneMapper(store, lanes).mapScopeToLane : null;
  const unpriced = activeWindow ? windowUnpriced(activeWindow.current, models) : null;
  const comparableUsd = (bucket: SpendWindow["current"] | undefined) =>
    bucket ? windowExactUsd(bucket, bucket.priced_steps, bucket.unpriced_steps) : null;
  const todayComparableUsd = (bucket: SpendWindow["current"] | undefined) =>
    bucket ? todayTotalMeteredUsd(bucket) : null;
  const todayCurrent = todayWindow?.current ?? today?.totals.today;
  const todayPrior = todayWindow?.prior_comparable ?? today?.totals.same_time_yesterday;
  const isToday = metrics.range === "today";
  const todayBreakdown = isToday && activeReport && mapper ? todaySpendBreakdown(activeReport, metrics, mapper) : null;
  const selectedCacheWindow = activeWindow?.tz === metrics.timeZone && (!isToday || todayBreakdown) ? activeWindow : undefined;
  const cost = {
    digest: today && mapper && liveAnalyticsSpendDigest(today, mapper),
    cacheEstimate: selectedCacheWindow ? cacheEstimate(selectedCacheWindow.current, selectedCacheWindow.cache_estimation)
      : metrics.range === "24h" ? cacheEstimate(activeReport?.totals["24h"])
      : partialCustomSpendWindow(metrics) && metrics.spend.estimatedUsd !== undefined
        ? { ...cacheEstimate(), usd: metrics.spend.estimatedUsd } : null,
    ...(isToday && { todayBreakdown }),
    unpriced,
    todayUnpriced: todayWindow === activeWindow ? unpriced
      : todayWindow ? windowUnpriced(todayWindow.current, windowModelRows(todayWindow)) : null,
    windowBreakdown: activeWindow && mapper ? {
      comparisonBasis, timeZone: activeWindow.tz, ...aggregateWindowLaneSpend(activeWindow.by_scope, lanes, mapper),
      ...(bounds && { bounds }),
      byModel: windowModels(models),
      byRoute: activeWindow.by_route === undefined ? windowHarnessRoutes(models) : windowRoutes(activeWindow.by_route),
    } : null,
    todayCompare: {
      currentUsd: todayComparableUsd(todayCurrent), priorUsd: todayComparableUsd(todayPrior),
      mode: "same_time_yesterday" as const,
    },
  };
  if (!activeWindow) return { ...cost, completeDelta: null };
  const { current, prior_comparable: prior, from_date, to_date, buckets, granularity } = activeWindow;
  const { completedGoals, mergedPrs } = metrics.ownerInteractionsPerUnit;
  const compareUsd = isToday ? todayComparableUsd : comparableUsd;
  const priorUsd = compareUsd(prior);
  return {
    ...cost,
    completeDelta: {
      comparisonBasis, ...(!metrics.spend.goalCostWindowUnverified && { completedGoals }),
      priorCompletedGoals: null, mergedPrs, priorMergedPrs,
      completeDays: (Date.parse(to_date) - Date.parse(from_date)) / dayMs + 1,
      ...(granularity === "hour" && { completeHours: buckets.filter(({ partial }) => !partial).length }),
      pricedUsd: compareUsd(current), priorPricedUsd: priorUsd,
      ...(!isToday && current.cache_estimated_usd !== undefined && { estimatedUsd: current.cache_estimated_usd }),
      ...(!isToday && prior.cache_estimated_usd !== undefined && { priorEstimatedUsd: prior.cache_estimated_usd }),
      costPerGoalDone: metrics.spend.costPerGoalDone, costPerMergedPr: metrics.spend.costPerMergedPr,
      // Semon supplies exact bounds for the current window only.
      priorPrCostWindowUnverified: true, priorCostPerGoalDone: null, priorCostPerMergedPr: null,
      pricedShare: ratio(current.priced_steps, current.priced_steps + current.unpriced_steps),
      priorPricedShare: ratio(prior.priced_steps, prior.priced_steps + prior.unpriced_steps),
    },
  };
}
