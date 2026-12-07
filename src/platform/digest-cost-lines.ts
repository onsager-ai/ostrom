import { pausedRollupLabel, spendRollupPaused } from "./spend-rollup-status.ts";
import { isTrackedRepository, type PlatformDisplayConfig } from "./config.ts";
import { offsetDay } from "./adoption.ts";
import { laneForRepositoryName } from "./policy-observer.ts";
import type { SemonSpendV2 } from "./semon-api.ts";
import {
  addCacheUnknownCost, aggregateLaneSpend, cacheUnknownBand, compareSpend, emptyCacheUnknownCost, knownCachePointUsd,
  sumNullable, todayCacheUnknownBand, todayCacheUnknownUsage,
  type ScopeLaneMapper, type SpendEstimate,
} from "./semon-spend-attribution.ts";
import type { SharedSpendBundle } from "./semon-spend-client.ts";
import { normalizeUtcTimestamp, type DigestCostUsage, type SemonBillingHeadline, type SemonDigestCost } from "./spend-digest-cost.ts";
import type { PlatformStore } from "./store.ts";
import type { CacheUnknownBand, Lane } from "./types.ts";

const maxAgeMs = 36 * 60 * 60 * 1000;
const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const currency = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 });
const usd = (cost: number | null) => cost === null ? "unpriced" : currency.format(cost);
const headlineCurrency = new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD", minimumFractionDigits: 0, maximumFractionDigits: 8,
});
const headlineUsd = (cost: number | null) => cost === null ? "unavailable" : headlineCurrency.format(cost);

function dailyComparison(today: number | null, prior: number | null): string {
  return `${headlineUsd(today)} vs ${prior === null ? "unavailable" : `${headlineUsd(prior)}/day`}`;
}

function usdRange(min: number | null, max: number | null): string | null {
  return min === null || max === null ? null : `${headlineUsd(min)}–${headlineUsd(max)}`;
}

function billingHeadlineLines(
  { metered_cash: cash, subscription_plans: plans, subscription_list_equivalent: usage }: SemonBillingHeadline,
  date: string, clean: (text: string) => string,
): string[] {
  const missingBaselineRoutes = cash.routes.filter((row) => row.prev_7d_daily_avg_usd === null);
  const matchedBaselineRoutes = cash.routes.filter((row) => row.prev_7d_daily_avg_usd !== null);
  const activeMatchedRoutes = matchedBaselineRoutes.filter((row) => row.today_usd !== null && row.today_usd > 0);
  const cashToday = headlineUsd(cash.today_usd);
  let cashHeadline = `**Metered cash (access=api)** · ${date} UTC`;
  if (cash.prev_7d_daily_avg_usd === null) {
    cashHeadline += ` · ${cashToday} today (7-day baseline unavailable)`;
  } else if (cash.routes.length === 0 && (cash.today_usd === null || cash.today_usd > 0)) {
    cashHeadline += ` · ${cashToday} today · comparable 7-day baseline unavailable (route coverage not reported)`;
  } else if (missingBaselineRoutes.length === 0) {
    cashHeadline += ` vs prior 7-day daily average · ${dailyComparison(cash.today_usd, cash.prev_7d_daily_avg_usd)}`;
  } else {
    const missingLabel = missingBaselineRoutes.map((row) => clean(row.route)).join(", ");
    if (activeMatchedRoutes.length === 0) {
      cashHeadline += ` · ${cashToday} today · comparable 7-day baseline unavailable (${missingLabel} baseline unavailable)`;
    } else {
      const matchedLabel = matchedBaselineRoutes.map((row) => clean(row.route)).join(", ");
      cashHeadline += ` · ${cashToday} today across ${cash.routes.length} routes · partial 7-day baseline `
        + `${headlineUsd(cash.prev_7d_daily_avg_usd)}/day (${matchedLabel} only; ${missingLabel} baseline unavailable)`;
    }
  }
  const routes = cash.routes.map((row) => `${clean(row.route)} ${row.prev_7d_daily_avg_usd === null
    ? `${headlineUsd(row.today_usd)} (baseline unavailable)` : dailyComparison(row.today_usd, row.prev_7d_daily_avg_usd)}`);
  const planCosts = plans.map((plan) => `${clean(plan.label)} ` + (plan.status === "price_not_recorded" ? "price not recorded"
    : `${plan.monthly_usd === null ? "unavailable" : `${headlineUsd(plan.monthly_usd)}/mo`} `
      + `(${plan.daily_amortized_usd === null ? "unavailable" : `${headlineUsd(plan.daily_amortized_usd)}/day`})`));
  const usageValues = usage.map((row) => {
    if (row.kind === "point") return `${clean(row.label)} ${dailyComparison(row.today_usd, row.prev_7d_daily_avg_usd)}`;
    const today = usdRange(row.today_usd_min, row.today_usd_max);
    const prior = usdRange(row.prev_7d_daily_avg_usd_min, row.prev_7d_daily_avg_usd_max);
    return `${clean(row.label)} ${today ?? "unavailable"}${prior === null ? "" : ` vs ${prior}/day`}`;
  });
  return [
    [cashHeadline, ...routes].join(" · "),
    `**Subscription plan cost** · ${planCosts.join(" · ") || "unavailable"}`,
    `**Subscription usage (list-equivalent value)** · ${usageValues.join(" · ") || "unavailable"}`,
  ];
}

function sumEstimates(values: (number | null)[]): number | null {
  const priced = values.filter((value) => value !== null);
  return priced.length ? priced.reduce((sum, value) => sum + value, 0) : null;
}

function usageText(usage: DigestCostUsage[], showTotals = false): string {
  const sum = (key: "input_tokens" | "output_tokens" | "cache_read_tokens" | "cache_write_tokens" | "total_tokens") =>
    number.format(usage.reduce((total, row) => total + row[key], 0));
  const current = `${sum("input_tokens")} in / ${sum("output_tokens")} out / ${sum("cache_read_tokens")} cache read / ${sum("cache_write_tokens")} cache write`;
  const prior = number.format(usage.reduce((total, row) => total + row.prev_7d_daily_avg.tokens, 0));
  return `${showTotals ? `${sum("total_tokens")} tokens (` : ""}${current}${showTotals ? ")" : ""}, `
    + `${usd(sumEstimates(usage.map((row) => row.usd_est)))} vs ${prior} tokens, `
    + usd(sumEstimates(usage.map((row) => row.prev_7d_daily_avg.usd_est)));
}

function jsonObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function quotaHeadroomLines(report: SemonDigestCost, clean: (text: string) => string): string[] {
  const rows = report.quota_headroom ?? [];
  const summaries = rows.map(({ label, summary }) => `${clean(label)}: ${clean(summary)}`);
  if (!rows.some(({ provider }) => provider.toLowerCase() === "antigravity")) {
    const fields: Record<string, unknown> = report;
    const quota = jsonObject(fields.antigravity_quota);
    const weeklyReset = quota.gemini_weekly_reset_utc ?? quota.next_known_weekly_reset_utc;
    const reset = typeof weeklyReset === "string" ? normalizeUtcTimestamp(weeklyReset) : null;
    const weeklyUsed = quota.gemini_weekly_used_pct;
    const weeklyRemaining = quota.gemini_weekly_remaining_pct;
    const genericUsed = quota.ag_quota_pct;
    const parts = [
      typeof weeklyUsed === "number" ? `${number.format(weeklyUsed)}% used` : null,
      typeof weeklyRemaining === "number" ? `${number.format(weeklyRemaining)}% remaining` : null,
      reset === null ? null : `resets ${reset.replace(".000Z", "Z")}`,
    ].filter((part) => part !== null);
    if (parts.length > 0) summaries.push(`Antigravity weekly: ${parts.join(", ")}`);
    else if (!Object.hasOwn(quota, "gemini_weekly_used_pct") && typeof genericUsed === "number") {
      summaries.push(`Antigravity: ${number.format(genericUsed)}% used`);
    }
  }
  return summaries.length ? [`**Quota headroom** · ${summaries.join(" · ")}`] : [];
}

function optionalCostViews(report: SemonDigestCost, clean: (text: string) => string): string[] {
  const { eod_projection: projection, antigravity_views: views } = report;
  const displayUsd = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? usd(value) : "unavailable";
  const lines: string[] = [];
  if (projection != null) {
    lines.push(typeof projection["note"] === "string" ? clean(projection["note"].replace(/\bcash[-\s]+burn\b/gi, "estimated spend")) :
      `End-of-day list estimate ${displayUsd(projection["combined_list_projected_eod_usd_est"])}`);
  }
  if (report.billing_headline === undefined && views != null) {
    const list = jsonObject(views["list_equivalent"]);
    const plan = jsonObject(views["plan_amortized"]);
    const name = typeof plan["plan_name"] === "string" ? ` (${clean(plan["plan_name"])})` : "";
    lines.push(`Antigravity list equivalent ${displayUsd(jsonObject(list["today"])["usd_est"])} vs `
      + `${displayUsd(jsonObject(list["prev_7d_daily_avg"])["usd_est"])} per day in the prior 7 days · `
      + `Plan allocation${name} ${displayUsd(plan["today_prorated_usd"])} so far, ${displayUsd(plan["daily_prorated_usd"])} per full day`);
  }
  return lines;
}

function unpricedCauses(causes: Record<string, unknown>, clean: (text: string) => string): string {
  return Object.entries(causes).flatMap(([cause, tokens]) => typeof tokens === "number" && tokens > 0
    ? [`${clean(cause)} ${number.format(tokens)} tokens`] : []).join(", ") || "none";
}

function methodCoverage(value: unknown): string {
  const coverage = jsonObject(value);
  const shares = ["exact", "proxy", "range"].flatMap((method) => {
    const value = coverage[`${method}_pct`];
    return typeof value === "number" && value > 0 ? [`${number.format(value)}% ${method}`] : [];
  });
  return shares.length ? ` (${shares.join(", ")})` : "";
}

function costPerMerge(estimate: number | null, merges: number): string {
  if (merges === 0) return "n/a (0 merged)";
  return `${usd(estimate === null ? null : estimate / merges)} (${number.format(merges)} merged)`;
}

export function digestCostLines(
  store: PlatformStore, asOf: string, lanes: Lane[], clean: (text: string) => string,
  { digestMergeOwners = store.displayConfig.digestMergeOwners, repoAliases = store.displayConfig.repoAliases }:
    Partial<Pick<PlatformDisplayConfig, "digestMergeOwners" | "repoAliases">> = {},
): string[] {
  const report = store.latestSemonDigestCost(asOf);
  const suffix = spendRollupPaused() ? ` · ${pausedRollupLabel(report?.generated_at_utc)}` : "";
  if (report === null) return [`Semon cost readout unavailable. No snapshot has been recorded for this digest.${suffix}`];

  const asOfMs = Date.parse(asOf);
  const date = report.date_utc;
  const dayEnd = `${offsetDay(date, 1)}T00:00:00.000Z`;
  const { snapshot, fact_step_lag_minutes: lag, dim_repo_known_pct: repoKnownPct } = report.freshness;
  const freshness = `snapshot ${clean(snapshot ?? "unknown")} · fact-step lag ${lag === null ? "unknown" : `${number.format(lag)} min`} · `
    + `repo known for ${number.format(repoKnownPct)}% of step tokens · generated ${report.generated_at_utc}`;
  if (asOfMs - Math.min(Date.parse(report.generated_at_utc), Date.parse(dayEnd)) > maxAgeMs) {
    return [`Semon cost readout stale (over 36 hours old) · ${date} UTC · ${freshness}${suffix}`];
  }

  const bySlug = new Map(lanes.map((lane) => [lane.slug.toLowerCase(), lane]));
  const usageByLane = new Map<string, { label: string; usage: DigestCostUsage[] }>();
  for (const row of report.by_lane) {
    const matched = laneForRepositoryName(row.lane, bySlug, repoAliases);
    const laneKey = matched?.slug ?? row.lane.toLowerCase();
    const entry = usageByLane.get(laneKey) ?? { label: matched?.slug ?? row.lane, usage: [] };
    entry.usage.push(row);
    usageByLane.set(laneKey, entry);
  }
  const merges = new Map<string, { today: number; prior: number }>();
  const time = (day: string) => `${day}T00:00:00.000Z`;
  const until = asOf < dayEnd ? asOf : dayEnd;
  for (const { repository, today, prior } of store.countDigestMergedPrsByRepository(time(report.prev_7d_start_utc), time(date), until)) {
    if (!isTrackedRepository(repository)) continue;
    const [owner, repo] = repository.toLowerCase().split("/") as [string, string];
    if (digestMergeOwners != null && !digestMergeOwners.includes(owner)) continue;
    const matched = laneForRepositoryName(repo, bySlug, repoAliases);
    const laneKey = matched?.slug ?? repo.toLowerCase();
    const counts = merges.get(laneKey) ?? { today: 0, prior: 0 };
    counts.today += today;
    counts.prior += prior;
    merges.set(laneKey, counts);
  }

  const byLane = [...usageByLane].map(([, { label, usage }]) => `${clean(label)} ${usageText(usage)}`);
  const byModel = report.by_harness_model.map((row) =>
    `${clean(`${row.harness} / ${row.model}${row.cache_unknown ? " (cache unknown)" : ""}`)} ${usageText([row])}`);
  const unitCosts = [...usageByLane].map(([laneKey, { label, usage }]) => {
    if (laneKey === "unknown") return "unknown lane n/a (repo unattributed)";
    const counts = merges.get(laneKey) ?? { today: 0, prior: 0 };
    const today = costPerMerge(sumEstimates(usage.map((row) => row.usd_est)), counts.today);
    const prior = costPerMerge(sumEstimates(usage.map((row) => row.prev_7d_daily_avg.usd_est)), counts.prior / 7);
    return `${clean(label)} ${today} vs ${prior}`;
  });
  const coverage = report.pricing_coverage;
  const priorCoverage = jsonObject(jsonObject(coverage)["prev_7d"]);
  const priorCauses = priorCoverage["unpriced_by_cause"];
  const drivers = report.top_drivers_today.map((row) => {
    const causes = row.cause === "partially_priced" ? `, ${unpricedCauses(row.unpriced_by_cause, clean)}` : "";
    return `${clean(row.lane)} / ${clean(row.label)} · ${usd(row.usd_est)} · ${clean(row.cause)}${causes}`;
  });
  const previousDate = date === asOf.slice(0, 10) ? "" : ", prior-date snapshot";
  const headline = report.billing_headline;
  const factory7dSpend = headline === undefined ? null : store.readFactoryMetricsForRange({ range: "7d" }, asOf).spend;
  const goalCost = factory7dSpend?.costPerGoalDone ?? null;
  const goalCostSuffix = spendRollupPaused() ? ` · ${pausedRollupLabel(factory7dSpend?.observedAt ?? undefined)}` : "";
  return [
    ...(headline === undefined ? [] : [
      ...billingHeadlineLines(headline, date, clean).map((line) => line + suffix),
      `**Estimated cost per goal done** · ${goalCost === null ? "n/a" : usd(goalCost)} (7-day Analytics Cost)${goalCostSuffix}`,
    ]),
    ...[
      [`**Tokens & estimated USD** · ${date} UTC${previousDate} vs prior 7-day daily average · ${usageText(report.by_lane, true)}`,
        `Lanes (${byLane.join(" · ") || "none"})`, `Harness/model (${byModel.join(" · ") || "none"})`,
        ...optionalCostViews(report, clean), freshness].join(" · "),
      `**Priced coverage** · ${number.format(coverage.priced_pct)}%${methodCoverage(coverage)} vs `
        + `${number.format(coverage.prev_7d_priced_pct)}%${methodCoverage(priorCoverage)} prior 7 days · `
        + `Unpriced causes (${unpricedCauses(coverage.unpriced_by_cause, clean)})`
        + (priorCauses === undefined ? "" : ` · Prior 7-day unpriced causes (${unpricedCauses(jsonObject(priorCauses), clean)})`),
      `**Estimated cost per merged PR** · ${unitCosts.join(" · ") || "No lane usage"}`,
      ...quotaHeadroomLines(report, clean),
      `**Top 3 cost drivers** · ${drivers.join(" / ") || "none"}`,
    ].map((line) => line + suffix),
  ];
}

const byCostAndTokens = (a: SpendEstimate & { total_tokens: number }, b: typeof a) =>
  compareSpend(a, b) || b.total_tokens - a.total_tokens;

function cacheUnknownCounts({ usdRange, tokens, steps }: CacheUnknownBand) {
  const usage = [
    tokens !== null && (tokens > 0 || usdRange !== null) ? `${number.format(tokens)} tokens` : null,
    steps !== null ? `${number.format(steps)} steps` : null,
  ].filter(Boolean).join(", ");
  return usage ? ` (${usage})` : "";
}

function liveCostEstimate(row: SpendEstimate & { prev_7d_daily_avg_usd?: number | null }) {
  const band = cacheUnknownBand(row);
  const pointUsd = knownCachePointUsd(row);
  const point = row.prev_7d_daily_avg_usd !== undefined ? dailyComparison(pointUsd, row.prev_7d_daily_avg_usd) : headlineUsd(pointUsd);
  if (band === null) return point;
  const text = band.usdRange !== null ? `cache-unknown ${usdRange(...band.usdRange)}`
    : `cache-unknown unpriced${cacheUnknownCounts({ ...band, steps: band.tokens ? null : band.steps })}`;
  return pointUsd === null ? text : `${point} · ${text}`;
}

function liveCacheUnknownLine(report: SemonSpendV2) {
  const today = todayCacheUnknownBand(report);
  const { prev_7d_daily_tokens: priorTokens, prev_7d_daily_usd_range: priorRange } = report.digest.kiro_range;
  if (today === null && priorTokens === 0 && cacheUnknownBand(report.totals["7d"]) === null) return [];
  const usage = today ?? todayCacheUnknownUsage(report);
  const current = today === null ? usage.tokens === 0 || usage.steps === 0 ? "none" : "unavailable"
    : `${today.usdRange === null ? "unpriced" : usdRange(...today.usdRange)}${cacheUnknownCounts(today)}`;
  const prior = priorTokens === 0 ? "" : ` · prev 7d ${priorRange === null ? "unpriced" : `${usdRange(...priorRange)}/day`}`;
  return [`**Cache-unknown cost band** · Today ${current}${prior} · excluded from metered totals and EOD ratio`];
}

function liveCostDrivers(rows: SemonSpendV2["by_scope_model"], mapScopeToLane: ScopeLaneMapper) {
  const drivers = new Map<string, typeof emptyCacheUnknownCost & {
    lane: string; harness: string; model: string; total_tokens: number; unpriced_tokens: number; usd_est: number | null;
  }>();
  for (const row of rows) {
    const lane = mapScopeToLane(row);
    const { harness, model } = row;
    const key = JSON.stringify([lane, harness, model]);
    const total = drivers.get(key) ?? { ...emptyCacheUnknownCost, lane, harness, model, total_tokens: 0, unpriced_tokens: 0, usd_est: null };
    total.total_tokens += row.total_tokens;
    total.unpriced_tokens += row.unpriced_tokens;
    total.usd_est = sumNullable(total.usd_est, knownCachePointUsd(row));
    addCacheUnknownCost(total, row);
    drivers.set(key, total);
  }
  return [...drivers.values()].sort((a, b) => byCostAndTokens(a, b)
    || a.lane.localeCompare(b.lane) || a.harness.localeCompare(b.harness) || a.model.localeCompare(b.model)).slice(0, 3);
}

export function liveDigestCostLines(
  { today: report, "7d": weekly }: SharedSpendBundle, completedGoals: number, clean: (text: string) => string,
  mapScopeToLane: ScopeLaneMapper,
): string[] {
  const costPerGoal = completedGoals === 0 ? "n/a" : weekly === null ? "unavailable" : usd(weekly.window.current.exact_usd / completedGoals);
  const goalLine = `**Estimated cost per goal done** · ${costPerGoal} (7-day Analytics Cost)`
    + (weekly === null ? "" : ` · generated ${weekly.generated_at_utc}`);
  if (report === null) return ["Semon cost readout unavailable.", goalLine];
  const generated = ` · generated ${report.generated_at_utc}`;
  const { today, prev_7d: prior } = report.pricing_coverage;
  const usage = (row: Pick<SemonSpendV2["by_scope"][number], "total_tokens" | "prev_7d_daily_avg_usd"> &
    SpendEstimate) =>
    `${number.format(row.total_tokens)} tokens, ${liveCostEstimate(row)}`;
  const byLane = [...aggregateLaneSpend(report.by_scope, mapScopeToLane).values()]
    .sort((a, b) => byCostAndTokens(a, b) || a.lane.localeCompare(b.lane))
    .map((row) => `${clean(row.lane)} ${usage(row)}`);
  const byModel = [...report.by_harness_model].sort(byCostAndTokens).map((row) =>
    `${clean(`${row.harness} / ${row.model ?? "unknown"}${row.cache_unknown ? " (cache unknown)" : ""}`)} ${usage(row)}`);
  const byRoute = [...report.by_route].sort((a, b) => compareSpend(a, b) || b.tokens - a.tokens)
    .map((row) => `${clean(row.route)} / ${clean(row.access)} ${liveCostEstimate(row)}`);
  const drivers = liveCostDrivers(report.by_scope_model, mapScopeToLane).map((row) =>
    `${clean(row.lane)} / ${clean(`${row.harness} / ${row.model}`)} · ${liveCostEstimate(row)}`);
  const quotas = report.quota_headroom.map(({ label, summary }) => `${clean(label)} · ${clean(summary)}`);
  return [
    ...billingHeadlineLines(report.billing_headline, report.date_utc, clean).map((line) => line + generated),
    goalLine,
    ...[
      ...liveCacheUnknownLine(report),
      `**Tokens & estimated USD** · ${report.date_utc} UTC vs prior 7-day daily average · Lanes (${byLane.join(" · ") || "none"}) · Harness/model (${byModel.join(" · ") || "none"})`,
      `**By route and access** · ${byRoute.join(" · ") || "none"}`,
      `**Priced coverage** · ${number.format(today.priced_pct)}%${methodCoverage(today)} vs ${number.format(prior.priced_pct)}%${methodCoverage(prior)} prior 7 days · Unpriced causes (${unpricedCauses(today.unpriced_by_cause, clean)})`,
      `**Quota headroom** · ${quotas.join(" · ") || "unavailable"}`,
      `**Top 3 cost drivers** · ${drivers.join(" / ") || "none"}`,
      clean(report.digest.eod_note)
    ].map((line) => line + generated),
  ];
}
