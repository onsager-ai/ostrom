import { isAdoptionDay, offsetDay } from "./adoption.ts";
import type { SemonSpendLaneDaily } from "./semon-api.ts";
import { sumNullable, sumUsdRange } from "./semon-spend-attribution.ts";
import type { SemonSpendClient } from "./semon-spend-client.ts";
import { PlatformNotFoundError, PlatformValidationError, weekOf, type PlatformStore } from "./store.ts";

export const laneCostOutcomesPath = "/v1/lane-cost-outcomes";

const midnight = (day: string) => `${day}T00:00:00.000Z`;
const maxReportingDays = 90;

export function laneReportingWindow(now: number, from: string | null, to: string | null) {
  const today = new Date(now).toISOString().slice(0, 10);
  if (from === null && to === null) {
    to = weekOf(today);
    from = offsetDay(to, -7);
  } else if (!isAdoptionDay(from) || !isAdoptionDay(to) || from >= to || to > today) {
    throw new PlatformValidationError("from and to must be YYYY-MM-DD UTC dates in ascending order, with to exclusive and no later than today");
  }
  if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > maxReportingDays) {
    throw new PlatformValidationError(`cost-outcomes supports up to ${maxReportingDays} calendar days`);
  }
  return { start: midnight(from), end: midnight(to), timeZone: "UTC" as const };
}

type DayLane = SemonSpendLaneDaily["days"][number]["lanes"][number];

function costTotals(rows: DayLane[] | undefined) {
  if (!rows?.length) return null;
  let exactUsd: number | null = null;
  let proxyUsd: number | null = null;
  let subscriptionListUsd: number | null = null;
  let pointEstimateUsd: number | null = null;
  let cacheUnknownRangeUsd: [number, number] | null = null;
  let rangeCoverageMissing = false;
  let totalTokens = 0;
  let unpricedTokens = 0;
  let pricedSteps = 0;
  let unpricedSteps = 0;
  let cacheUnknownTokens = 0;
  let cacheUnknownSteps = 0;
  let usageRows = 0;
  for (const { cost } of rows) {
    exactUsd = sumNullable(exactUsd, cost.verified_metered_usd);
    proxyUsd = sumNullable(proxyUsd, cost.metered_proxy_usd);
    subscriptionListUsd = sumNullable(subscriptionListUsd, cost.subscription_list_usd);
    pointEstimateUsd = sumNullable(pointEstimateUsd, cost.usd_est);
    cacheUnknownRangeUsd = sumUsdRange(cacheUnknownRangeUsd, cost.cache_unknown_usd_range);
    rangeCoverageMissing ||= cost.cache_unknown_usd_range === null && cost.cache_unknown_steps > 0;
    totalTokens += cost.total_tokens;
    unpricedTokens += cost.unpriced_tokens;
    pricedSteps += cost.priced_steps;
    unpricedSteps += cost.unpriced_steps;
    cacheUnknownTokens += cost.cache_unknown_tokens;
    cacheUnknownSteps += cost.cache_unknown_steps;
    usageRows += cost.usage_rows;
  }
  return {
    exactUsd, proxyUsd, subscriptionListUsd, pointEstimateUsd,
    cacheUnknownRangeUsd: rangeCoverageMissing ? null : cacheUnknownRangeUsd,
    totalTokens, unpricedTokens, pricedSteps, unpricedSteps, cacheUnknownTokens, cacheUnknownSteps, usageRows, planUsd: null,
  };
}

export async function readLaneCostOutcomes(
  store: PlatformStore, client: Pick<SemonSpendClient, "readLaneDaily"> | undefined,
  window: ReturnType<typeof laneReportingWindow>, laneSlug: string | null,
) {
  const lanes = store.listLanes();
  const selected = laneSlug === null ? lanes : lanes.filter(({ slug }) => slug === laneSlug);
  if (laneSlug !== null && selected.length === 0) throw new PlatformNotFoundError(`lane ${laneSlug} not found`);
  const { start, end } = window;
  const readout = await client?.readLaneDaily();
  const report = readout?.status === "ok" ? readout.report : null;
  const laneMapRevision = report?.lane_map_revision ?? null;
  const laneMapStatus = laneMapRevision === null ? "unknown"
    : laneMapRevision === "unconfigured" ? "unconfigured" : "configured";
  const roster = new Set(lanes.map(({ slug }) => slug));
  const attribution = ({ lane }: DayLane) =>
    laneMapStatus === "configured" && roster.has(lane) ? lane : "unassigned";

  const days = report?.days.filter(({ date }) => midnight(date) >= start && midnight(date) < end) ?? [];
  const completeDays = days.filter(({ coverage }) => coverage === "complete");
  const grouped = Map.groupBy(completeDays.flatMap(({ lanes }) => lanes), attribution);
  const unassigned = costTotals(grouped.get("unassigned"));

  const publishedStart = report?.window.start ?? end;
  const publishedEnd = report === null ? start
    : report.as_of < report.window.calendar_end ? report.as_of : report.window.calendar_end;
  const observedStart = publishedStart > start ? publishedStart : start;
  const observedEnd = publishedEnd < end ? publishedEnd : end;
  const observedWindow = observedStart < observedEnd ? { start: observedStart, end: observedEnd } : null;
  const uncovered = observedWindow === null ? [{ start, end }] : [
    ...(start < observedStart ? [{ start, end: observedStart }] : []),
    ...(observedEnd < end ? [{ start: observedEnd, end }] : []),
  ];
  const partial = days.find(({ coverage }) => coverage === "partial");
  const partialGroups = Map.groupBy(partial?.lanes ?? [], attribution);
  const partialDay = partial === undefined ? null : {
    start: midnight(partial.date),
    end: publishedEnd,
    lanes: [...partialGroups].filter(([lane]) => lane !== "unassigned" && (laneSlug === null || lane === laneSlug))
      .map(([lane, rows]) => ({ lane, cost: costTotals(rows)! })),
    unassigned: costTotals(partialGroups.get("unassigned")),
  };

  const completedInWindow = (completedAt: string | null) => completedAt !== null
    && Date.parse(completedAt) >= Date.parse(start) && Date.parse(completedAt) < Date.parse(end);
  const goalsByLane = Map.groupBy(store.listGoals().filter(({ weekStart, completedAt }) =>
    (midnight(weekStart) >= start && midnight(weekStart) < end)
    || completedInWindow(completedAt)), ({ laneId }) => laneId);
  const reasons = [
    ...(readout === undefined || readout.status === "unconfigured" ? ["Semon spend read transport is unconfigured."] : []),
    ...(readout?.status === "unavailable" ? ["Semon daily lane spend is unavailable."] : []),
    ...(report?.stale ? ["Semon marks the spend snapshot stale."] : []),
    ...(laneMapStatus === "unconfigured" ? ["Semon has no configured lane mapping. Observed spend is unassigned."] : []),
  ];
  return {
    window,
    spendObservedAt: report?.generated_at ?? null,
    spendAsOf: report?.as_of ?? null,
    spendStale: report?.stale ?? null,
    spendSource: report === null ? null : {
      servedFrom: report.served_from, evaluatedAt: report.evaluated_at, snapshotAgeSeconds: report.snapshot_age_seconds,
      staleAfterSeconds: report.stale_after_seconds, manifestGeneration: report.manifest_generation,
    },
    laneMapStatus,
    laneMapRevision,
    spendStatus: observedWindow === null ? "missing" : uncovered.length > 0 ? "partial" : "observed",
    spendReasons: reasons,
    observedWindow,
    uncovered,
    completeDays: completeDays.length,
    partialDay,
    planCostReason: "Semon spend does not provide lane-level plan allocations for this window.",
    unassigned,
    lanes: selected.map(({ id, slug }) => {
      const cost = slug === "unassigned" ? null : costTotals(grouped.get(slug));
      const goals = (goalsByLane.get(id) ?? []).map(({ id, weekStart, metricTarget, metricUnit, approvedDecisionId, completedAt }) => ({
        goalId: id, weekStart, target: metricTarget, unit: metricUnit, approvedDecisionId,
        completedAt: completedInWindow(completedAt) ? completedAt : null,
      }));
      return {
        lane: slug,
        costStatus: cost === null ? uncovered.length === 0 && laneMapStatus === "configured" ? "no_usage" : "missing"
          : uncovered.length > 0 ? "partial" : "observed",
        cost,
        outcome: { status: "missing", reason: "Verified O1–O6 outcome evidence for this lane and window is unavailable.", goals },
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
    `verified metered ${money(cost.exactUsd)} · metered proxy ${money(cost.proxyUsd)} · subscription list equivalent `
    + `${money(cost.subscriptionListUsd)} · point estimate ${money(cost.pointEstimateUsd)} · cache-unknown range `
    + `${cost.cacheUnknownRangeUsd?.map(money).join("–") ?? "—"} · ${cost.unpricedTokens} unpriced of ${cost.totalTokens} tokens `
    + `· ${cost.cacheUnknownTokens} cache-unknown tokens`;
  const { start, end } = result.window;
  const { partialDay } = result;
  return [
    `Lane cost and outcomes · ${start} to ${end} (exclusive)`,
    `Spend ${result.spendStatus} · ${result.completeDays} complete UTC days`
      + (result.spendAsOf === null ? "" : ` · Semon cutoff ${result.spendAsOf}`),
    ...(result.spendSource === null ? [] : [
      `Semon snapshot ${result.spendStale ? "stale" : "fresh"} · ${result.spendSource.snapshotAgeSeconds}s old at ${result.spendSource.evaluatedAt}`,
    ]),
    `Semon lane map ${result.laneMapStatus}${result.laneMapStatus === "configured" ? ` · revision ${result.laneMapRevision}` : ""}`,
    ...result.spendReasons,
    ...result.uncovered.map(({ start, end }) => `Uncovered · ${start} to ${end} (exclusive)`),
    result.planCostReason,
    ...(result.unassigned === null ? [] : [`Unassigned · ${costText(result.unassigned)}`]),
    ...(partialDay === null ? [] : [
      `Partial day shown separately · ${partialDay.start} to ${partialDay.end} (exclusive)`,
      ...partialDay.lanes.map(({ lane, cost }) => `  ${lane} · ${costText(cost)}`),
      ...(partialDay.unassigned === null ? [] : [`  Unassigned · ${costText(partialDay.unassigned)}`]),
    ]),
    ...result.lanes.flatMap(({ lane, costStatus, cost, outcome }) => [
      `${lane} · cost ${costStatus === "no_usage" ? "no recorded usage" : costStatus}${cost === null ? "" : ` · ${costText(cost)}`}`,
      ...outcome.goals.map(({ goalId, weekStart, target, unit, approvedDecisionId, completedAt }) =>
        `  Goal ${goalId} · week of ${weekStart} · target ${target}${unit === null ? "" : ` ${unit}`}`
        + (approvedDecisionId === null ? "" : ` · plan decision ${approvedDecisionId}`)
        + (completedAt === null ? "" : ` · completion recorded ${completedAt}`)),
      `  ${outcome.reason}`,
    ]),
  ].join("\n");
}
