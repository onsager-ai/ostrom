import { isAdoptionDay, offsetDay } from "./adoption.ts";
import { createScopeLaneMapper, sumNullable, sumUsdRange, trulyUnpricedTokens, unestimatedCacheTokens } from "./semon-spend-attribution.ts";
import { semonSpendDayLimit, type SemonSpendClient } from "./semon-spend-client.ts";
import type { SemonSpendV2 } from "./semon-api.ts";
import { PlatformNotFoundError, PlatformValidationError, weekOf, type PlatformStore } from "./store.ts";

export const laneCostOutcomesPath = "/v1/lane-cost-outcomes";

const midnight = (day: string) => `${day}T00:00:00.000Z`;

export function laneReportingWindow(now: number, from: string | null, to: string | null) {
  const today = new Date(now).toISOString().slice(0, 10);
  if (from === null && to === null) {
    to = weekOf(today);
    from = offsetDay(to, -7);
  } else if (!isAdoptionDay(from) || !isAdoptionDay(to) || from >= to || to > today) {
    throw new PlatformValidationError("from and to must be YYYY-MM-DD UTC dates in ascending order, with to exclusive and no later than today");
  }
  const maxDays = semonSpendDayLimit("day");
  const lastDay = offsetDay(to, -1);
  if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > maxDays) {
    throw new PlatformValidationError(`cost-outcomes supports up to ${maxDays} calendar days`);
  }
  return { start: midnight(from), end: midnight(to), from, lastDay, timeZone: "UTC" as const };
}

function readCostWindow(readout: Awaited<ReturnType<SemonSpendClient["read"]>> | undefined,
  { start, end, from, lastDay }: ReturnType<typeof laneReportingWindow>) {
  if (readout === undefined || readout.status === "unconfigured") {
    return { report: null, reason: "Semon spend read transport is unconfigured." };
  }
  if (readout.status === "unavailable") return { report: null, reason: "Semon spend read is unavailable." };
  if (readout.stale) return { report: null, reason: "Semon spend response is stale." };
  const { report } = readout;
  const { window } = report;
  const wholeSeconds = (value: string | undefined) => value?.replace(/\.0+Z$/, "Z");
  if (window.tz !== "UTC" || window.from_date !== from || window.to_date !== lastDay
    || wholeSeconds(window.start) !== wholeSeconds(start) || wholeSeconds(window.end) !== wholeSeconds(end)
    || !(Date.parse(window.as_of ?? "") >= Date.parse(end))) {
    return { report: null, reason: "Semon spend bounds do not match the reporting window." };
  }
  return { report, reason: null };
}

type ScopeSpend = SemonSpendV2["window"]["by_scope"][number];

function costTotals(rows: ScopeSpend[]) {
  let exactUsd = 0;
  let proxyUsd = 0;
  let subscriptionListUsd = 0;
  let estimateUsd: number | null = null;
  let rangeUsd: [number, number] | null = null;
  let rangeCoverageMissing = false;
  let unpricedTokens = 0;
  let totalTokens = 0;
  let unpricedSteps = 0;
  let pricedSteps = 0;
  for (const row of rows) {
    exactUsd += row.metered_exact_usd;
    proxyUsd += Math.max(0, row.metered_exact_plus_proxy_usd - row.metered_exact_usd);
    subscriptionListUsd += row.antigravity_list_usd;
    estimateUsd = sumNullable(estimateUsd, row.cache_estimated_usd ?? null);
    const range = row.usd_range ?? row.cache_unknown_usd_range;
    rangeUsd = sumUsdRange(rangeUsd, range);
    rangeCoverageMissing ||= range == null && unestimatedCacheTokens(row) > 0;
    unpricedTokens += trulyUnpricedTokens(row);
    totalTokens += row.total_tokens;
    unpricedSteps += row.unpriced_steps;
    pricedSteps += row.priced_steps;
  }
  return {
    exactUsd, proxyUsd, subscriptionListUsd, estimateUsd, rangeUsd: rangeCoverageMissing ? null : rangeUsd,
    totalTokens, unpricedTokens, pricedSteps, unpricedSteps, planUsd: null,
  };
}

export async function readLaneCostOutcomes(
  store: PlatformStore, client: Pick<SemonSpendClient, "read"> | undefined, window: ReturnType<typeof laneReportingWindow>, laneSlug: string | null,
) {
  const lanes = store.listLanes();
  const selected = laneSlug === null ? lanes : lanes.filter(({ slug }) => slug === laneSlug);
  if (laneSlug !== null && selected.length === 0) throw new PlatformNotFoundError(`lane ${laneSlug} not found`);
  const { start, end, timeZone, from, lastDay } = window;
  const { report, reason } = readCostWindow(await client?.read({ from, to: lastDay, granularity: "day", tz: timeZone }), window);
  const grouped = new Map<string, ScopeSpend[]>();
  let scopeCoveragePartial = false;
  let pricingPartial = false;
  let unassigned = null;
  if (report !== null) {
    const { mapScopeToLane } = createScopeLaneMapper(store, lanes);
    const { by_scope: scopes, current, buckets } = report.window;
    // Semon includes scopes present only in its comparison windows with no current usage.
    for (const row of scopes.filter((row) => row.total_tokens > 0 || row.priced_steps > 0 || row.unpriced_steps > 0
      || row.exact_plus_proxy_usd > 0 || row.cache_unknown_usd_range != null || row.usd_range != null || (row.cache_estimated_usd ?? 0) > 0)) {
      const lane = mapScopeToLane(row);
      const rows = grouped.get(lane);
      if (rows) rows.push(row);
      else grouped.set(lane, [row]);
    }
    const totals = costTotals(scopes);
    scopeCoveragePartial = buckets.some(({ partial }) => partial)
      || totals.totalTokens !== current.total_tokens || totals.pricedSteps !== current.priced_steps
      || totals.unpricedSteps !== current.unpriced_steps;
    pricingPartial = current.unpriced_steps > 0 || trulyUnpricedTokens(current) > 0;
    const unmapped = grouped.get("unassigned");
    if (unmapped) unassigned = costTotals(unmapped);
  }
  const completedInWindow = (completedAt: string | null) => completedAt !== null
    && Date.parse(completedAt) >= Date.parse(start) && Date.parse(completedAt) < Date.parse(end);
  const goalsByLane = Map.groupBy(store.listGoals().filter(({ weekStart, completedAt }) =>
    (midnight(weekStart) >= start && midnight(weekStart) < end)
    || completedInWindow(completedAt)), ({ laneId }) => laneId);
  const reasons = [
    ...(reason === null ? [] : [reason]),
    ...(scopeCoveragePartial ? ["Semon reports an incomplete window or incomplete scope totals."] : []),
    ...(unassigned === null ? [] : ["Some Semon spend has no lane attribution."]),
    ...(pricingPartial ? ["Semon reports usage without a price."] : []),
  ];
  return {
    window: { start, end, timeZone },
    spendObservedAt: report?.generated_at_utc ?? null,
    spendStatus: report === null ? "missing" : reasons.length > 0 ? "partial" : "observed",
    spendReasons: reasons,
    planCostReason: "Semon spend does not provide lane-level plan allocations for this window.",
    unassigned,
    lanes: selected.map(({ id, slug }) => {
      const rows = slug === "unassigned" ? undefined : grouped.get(slug);
      const cost = rows === undefined ? null : costTotals(rows);
      const goals = (goalsByLane.get(id) ?? []).map(({ id, weekStart, metricTarget, metricUnit, approvedDecisionId, completedAt }) => ({
        goalId: id, weekStart, target: metricTarget, unit: metricUnit, approvedDecisionId,
        completedAt: completedInWindow(completedAt) ? completedAt : null,
      }));
      return {
        lane: slug,
        costStatus: cost === null ? "missing"
          : scopeCoveragePartial || unassigned !== null || cost.unpricedTokens > 0 || cost.unpricedSteps > 0 ? "partial" : "observed",
        cost,
        outcome: { status: "missing", reason: "Verified outcome denominator unavailable for this lane and window.", goals },
        costPerOutcomeUsd: null,
      };
    }),
  };
}

export function laneCostOutcomesText(result: Awaited<ReturnType<typeof readLaneCostOutcomes>>) {
  const usd = new Intl.NumberFormat("en-US", {
    style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 6,
  });
  const money = (value: number | null) => value === null ? "—" : usd.format(value);
  const costText = (cost: NonNullable<(typeof result)["unassigned"]>) =>
    `exact ${money(cost.exactUsd)} · metered proxy ${money(cost.proxyUsd)} · subscription list equivalent `
    + `${money(cost.subscriptionListUsd)} · estimate ${money(cost.estimateUsd)} · range `
    + `${cost.rangeUsd?.map(money).join("–") ?? "—"} · ${cost.unpricedTokens} unpriced of ${cost.totalTokens} tokens`;
  const { start, end } = result.window;
  return [
    `Lane cost and outcomes · ${start} to ${end} (exclusive)`,
    `Spend ${result.spendStatus}${result.spendObservedAt === null ? "" : ` · Semon report ${result.spendObservedAt}`}`,
    ...result.spendReasons,
    result.planCostReason,
    ...(result.unassigned === null ? [] : [`Unassigned · ${costText(result.unassigned)}`]),
    ...result.lanes.flatMap(({ lane, costStatus, cost, outcome }) => [
      `${lane} · cost ${costStatus}${cost === null ? "" : ` · ${costText(cost)}`}`,
      ...outcome.goals.map(({ goalId, weekStart, target, unit, approvedDecisionId, completedAt }) =>
        `  Goal ${goalId} · week of ${weekStart} · target ${target}${unit === null ? "" : ` ${unit}`}`
        + (approvedDecisionId === null ? "" : ` · plan decision ${approvedDecisionId}`)
        + (completedAt === null ? "" : ` · completion recorded ${completedAt}`)),
      `  ${outcome.reason}`,
    ]),
  ].join("\n");
}
