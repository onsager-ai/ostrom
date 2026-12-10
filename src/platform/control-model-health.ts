import { randomUUID } from "node:crypto";
import { confirmationWindows, controlModelWindowMs, deadbandPct, evaluateControlModelRules } from "./control-model-rules.ts";
import { isOlderThan2h } from "./freshness.ts";
import type { HostMetricsReadout as HostMetricsSnapshot } from "./host-metrics.ts";
import { parseSemonAnalytics, type SemonSpendV2 } from "./semon-api.ts";
import type { SharedSpendBundle } from "./semon-spend-client.ts";
import { livePlanSpend } from "./semon-spend-view.ts";
import type { PlatformStore } from "./store.ts";
import type { ControlModelEvaluationResult, ControlModelHealthSnapshot } from "./types.ts";

const windowDays = 7;
const minuteMs = 60_000;
const hourMs = 60 * minuteMs;
const dayMs = 24 * hourMs;
const verificationGap = "No live shared QA first-pass/retry verdict rollup in Ostrom.";
const reworkCostGap = "Semon rework-to-deliverable join is missing: session/run spend is not joined to first attempts, retries, or re-check passes.";
const spendSource = "Semon /api/analytics/spend";
const heldProxyGap = "band held after 3 QA fails on legacy-producer rollups";

const ratio = (numerator: number | null, denominator: number) =>
  numerator === null || denominator === 0 ? null : numerator / denominator;

function earlierIso(first: string, second: string): string {
  return Date.parse(first) <= Date.parse(second) ? first : second;
}

function spendObservationAt(report: SemonSpendV2 | null | undefined): string | null {
  if (!report) return null;
  const { latest_activity_utc, latest_step_utc, latest_turn_utc } = report.freshness;
  const activityAt = latest_activity_utc ?? latest_step_utc ?? latest_turn_utc;
  return activityAt === null ? report.generated_at_utc : earlierIso(activityAt, report.generated_at_utc);
}

export function formatObservationAge(observedAt: string | null, now: Date | string): string {
  if (observedAt === null) return "unobserved";
  const elapsed = new Date(now).getTime() - Date.parse(observedAt);
  if (elapsed < minuteMs) return "just now";
  if (elapsed < hourMs) return `${Math.floor(elapsed / minuteMs)}m old`;
  if (elapsed < 2 * dayMs) return `${Math.floor(elapsed / hourMs)}h old`;
  return `${Math.floor(elapsed / dayMs)}d old`;
}

type HealthOptions = {
  now: Date | string;
  liveSpend?: SharedSpendBundle | undefined;
  hostMetrics?: HostMetricsSnapshot | null | undefined;
};

function readHealthSignals(store: PlatformStore, { now, liveSpend, hostMetrics }: HealthOptions):
  Omit<ControlModelHealthSnapshot, "advisory"> {
  const asOf = new Date(now);
  const generatedAt = asOf.toISOString();
  const factory = store.readFactoryMetricsForRange({ range: "7d" }, generatedAt, undefined, false);
  const { mergedPrs: mergedPrs7d, completedGoals: completedGoals7d } = factory.ownerInteractionsPerUnit;
  const { from, to } = factory;
  const inWindow = (timestamp: string) => timestamp >= from && timestamp <= generatedAt;
  const priorFrom = new Date(Date.parse(from) - windowDays * dayMs).toISOString();
  const { ownerDecisionWait, taskTurnaround, dispatchToMerge } = store.readFeedbackLoops(from, to, priorFrom, from);
  const snapshots = store.listSemonAnalyticsSnapshots();
  const taskSnapshot = snapshots.find(({ endpoint }) => endpoint === "tasks");
  const tasks = taskSnapshot && parseSemonAnalytics("tasks", JSON.parse(taskSnapshot.payloadJson));
  const communicationSnapshot = snapshots.find(({ endpoint }) => endpoint === "communication");
  const communication = communicationSnapshot && parseSemonAnalytics("communication", JSON.parse(communicationSnapshot.payloadJson));
  const tasksObservedAt = tasks?.generatedAt ?? null;
  const tasksStale = tasksObservedAt !== null && isOlderThan2h(tasksObservedAt, asOf);
  const commObservedAt = communication ? earlierIso(communication.window.current.through, communication.generatedAt) : null;
  const commStale = commObservedAt !== null && isOlderThan2h(commObservedAt, asOf);
  const counts = { mergedPrs7d, completedGoals7d, completedTasks30d: tasks ? tasks.totals.byStatus.done ?? 0 : null };
  const perUnit = (amount: number | null) => ({
    perMergedPr7d: ratio(amount, mergedPrs7d),
    perGoalDone7d: ratio(amount, completedGoals7d),
  });

  const weekReport = liveSpend?.["7d"];
  const todayReport = liveSpend?.today;
  const weekSpend = weekReport?.totals["7d"];
  const todaySpend = todayReport?.totals.today;
  const weekObservedAt = spendObservationAt(weekReport);
  const todayObservedAt = spendObservationAt(todayReport);
  const spendObservedAt = weekObservedAt ?? todayObservedAt;
  const weekRefreshStale = liveSpend?.stale?.["7d"] === true;
  const todayRefreshStale = liveSpend?.stale?.today === true;
  const weekStale = weekRefreshStale || (weekObservedAt !== null && isOlderThan2h(weekObservedAt, asOf));
  const todayStale = todayRefreshStale || (todayObservedAt !== null && isOlderThan2h(todayObservedAt, asOf));
  const spendStale = weekStale || todayStale;
  const exactUsd7d = weekSpend?.metered_exact_usd ?? null;
  const exactUsdToday = todaySpend?.metered_exact_usd ?? null;
  const listUsd7d = weekSpend?.antigravity_list_usd ?? null;
  const listUsdToday = todaySpend?.antigravity_list_usd ?? null;
  const exactWeekStatus = exactUsd7d === null ? "missing" : weekStale ? "stale" : "live";
  const flatWeekStatus = listUsd7d === null ? "missing" : weekStale ? "stale" : "partial";
  const plan = livePlanSpend(todayReport ?? weekReport ?? null);
  const pricing = todayReport?.pricing_coverage.today;

  const { ciFailureRate: ci, ciVerifiedMergeRate: verified, goalCycleTime: goalCycle } = factory;
  const multiFailPrs7d = store.listGitHubPrChecks().filter(({ updatedAt, consecutiveFailures }) =>
    consecutiveFailures > 1 && inWindow(updatedAt)).length;
  const openCorrectionFriction = store.listFriction({ status: "open" }).filter(({ kind }) =>
    kind === "correction" || kind === "policy_break").length;
  const hostLimitAlerts7d = store.listPolicyEvents({ ruleCode: "host_limits" }).filter(({ createdAt }) => inWindow(createdAt)).length;
  const ownerAction = store.readOwnerActionSlo(asOf).window7d;
  const activeHostAlerts = hostMetrics?.alertsAvailable ? hostMetrics.alerts.length : null;
  const hostAlertsObservedAt = hostMetrics?.alertsAvailable ? hostMetrics.observedAt : null;
  const hostAlertsStale = hostAlertsObservedAt !== null && isOlderThan2h(hostAlertsObservedAt, asOf);
  const traffic = communication?.summary.current;
  const priorTraffic = communication?.summary.prior;
  const taggedMessages7d = traffic?.messages ?? null;
  const queue = communication?.queueBacklog;
  const staleGap = (feed: string, observedAt: string | null) =>
    `${feed} is stale (${formatObservationAge(observedAt, asOf)}). `;
  const spendGap = (period: string, refreshStale: boolean, stale: boolean, observedAt: string | null) => {
    if (refreshStale) {
      return `${period} live Semon spend refresh failed. Showing a cached observation (${formatObservationAge(observedAt, asOf)}). `;
    }
    return stale ? staleGap(`${period} Semon spend`, observedAt) : "";
  };
  const spendGaps = spendGap("Seven-day", weekRefreshStale, weekStale, weekObservedAt)
    + spendGap("Today's", todayRefreshStale, todayStale, todayObservedAt);
  const tasksGap = tasksStale ? staleGap("The synced Semon task snapshot", tasksObservedAt) : "";
  const taskCountScope = tasks?.schema === "semon-analytics-tasks/v2" && tasks.pagination.tasks.nextCursor !== null
    ? "Task counts cover the first page of the synced report."
    : `Task counts come from a synced ${tasks?.windowDays ?? 7}-day report.`;
  const hostAlertsGap = hostAlertsStale ? staleGap("The host alert feed", hostAlertsObservedAt) : "";

  return {
    mode: "shadow_readout",
    actuationEnabled: false,
    generatedAt,
    windowDays,
    knownGaps: [
      { id: "per_agent_identity", label: "Per-agent identity",
        detail: "Signed per-agent identity is missing and is required before automated actuation or per-sender enforcement." },
      { id: "rework_cost_join", label: "Semon rework-to-deliverable join", detail: reworkCostGap },
      { id: "proxy_and_range_estimates", label: "Proxy & cache-unknown band", detail: heldProxyGap },
      { id: "verification_first_pass", label: "QA first-pass verification", detail: verificationGap },
      { id: "chief_p90_queue_wait", label: "Chief p90 queue wait",
        detail: "The Semon communication report does not expose Chief p90 queue wait." },
      { id: "promotion_timestamps_and_incidents", label: "Promotion timestamps and incident counts",
        detail: "Structured merge-to-live promotion timestamps and incident, revert, and thermal-shutdown counts per PR are missing." },
    ],
    costPerDeliverable: {
      ...counts,
      status: spendStale ? "stale" : weekReport || todayReport ? "partial" : "missing",
      source: `${spendSource} + Ostrom Factory + synced Semon tasks`,
      observedAt: spendObservedAt,
      gap: spendGaps
        + (!weekReport ? "Seven-day live Semon spend is unavailable. The fleet-wide accepted-deliverable denominator is missing."
          : "The fleet-wide accepted-deliverable denominator is missing. PRs and goals are counted separately."),
      exactRealCompute: {
        usd7d: exactUsd7d,
        usdToday: exactUsdToday,
        ...perUnit(exactUsd7d),
        status: weekRefreshStale || todayStale ? "stale" : exactWeekStatus,
        weekStatus: exactWeekStatus,
        todayStatus: exactUsdToday === null ? "missing" : todayStale ? "stale" : "live",
        source: `${spendSource} (metered_exact_usd)`,
        observedAt: weekObservedAt,
        todayObservedAt,
        gap: spendGaps + (exactUsd7d === null ? "Seven-day live Semon spend is unavailable."
          : "Fleet-wide accepted-unit denominator beyond merged PRs and goals is not unified yet."),
      },
      flatSubscriptionShadow: {
        listUsd7d,
        listUsdToday,
        ...perUnit(listUsd7d),
        recordedPlanName: plan?.planName ?? null,
        recordedPlanMonthlyUsd: plan?.monthlyUsd ?? null,
        recordedPlanDailyUsd: plan?.dailyUsd ?? null,
        status: weekRefreshStale || todayStale ? "stale" : flatWeekStatus,
        weekStatus: flatWeekStatus,
        todayStatus: listUsdToday === null ? "missing" : todayStale ? "stale" : "partial",
        source: `${spendSource} (antigravity_list_usd + subscription_plans)`,
        observedAt: spendObservedAt,
        todayObservedAt,
        gap: spendGaps + "Notional list-price valuation of flat-plan usage (zero marginal cash); kept separate from exact real compute.",
      },
      proxyAndRangeEstimates: {
        proxyUsd7d: null,
        proxyUsdToday: null,
        perMergedPr7d: null,
        perGoalDone7d: null,
        cacheUnknownUsdRange7d: null,
        cacheUnknownTokens7d: null,
        cacheUnknownSteps7d: null,
        cacheUnknownUsdRangeToday: null,
        cacheUnknownTokensToday: null,
        cacheUnknownStepsToday: null,
        status: "missing",
        source: `${spendSource} (proxy & cache-unknown band)`,
        observedAt: null,
        gap: heldProxyGap,
      },
      pricingCoverage: pricing ? {
        pricedPct: Math.max(0, pricing.priced_pct - (pricing.cache_estimated_pct ?? 0)),
        exactPct: pricing.exact_pct, proxyPct: pricing.proxy_pct,
        rangePct: pricing.range_pct, unpricedPct: pricing.unpriced_pct,
      } : null,
    },
    quality: {
      status: hostAlertsStale ? "stale" : "partial",
      source: "Ostrom PR checks, policy events, friction, and owner-action SLO + host metrics",
      observedAt: hostAlertsStale ? hostAlertsObservedAt : generatedAt,
      gap: hostAlertsGap + "Strict first-push CI, QA first-pass, Worker retries, rework spend, and structured incidents are missing."
        + (activeHostAlerts === null ? " The host alert feed is unavailable." : ""),
      firstPassCi: {
        passRate7d: ci.rate === null ? null : 1 - ci.rate,
        observedPrs: ci.observedPrs,
        failedPrs: ci.failedPrs,
        verifiedMergedPrs: verified.verifiedMergedPrs,
        ciVerifiedMergeRate: verified.rate,
        status: ci.observedPrs > 0 ? "partial" : "missing",
        source: "Ostrom GitHub PR check rollups",
        observedAt: ci.observedPrs > 0 ? generatedAt : null,
        gap: "Reflects observed PR check rollups; strict first-push verdict history is not stored separately.",
      },
      firstPassVerification: {
        passRate7d: null, status: "missing", source: "External QA verifier", observedAt: null, gap: verificationGap,
      },
      rework: {
        multiFailPrs7d,
        twoFailureStops7d: ci.twoFailureStops,
        openCorrectionFriction,
        workerRetryRate: null,
        status: "partial",
        source: "Ostrom PR checks, policy events & friction",
        observedAt: generatedAt,
        gap: "Covers multi-fail PRs, two-failure stops, and friction; Worker retry/re-dispatch rate is missing after legacy pilot attempts retired.",
      },
      reworkCost: {
        usd7d: null, shareOfExactCompute: null, status: "missing", source: "Semon + Ostrom", observedAt: null, gap: reworkCostGap,
      },
      incidents: {
        ownerActionSuccess7d: ownerAction.successRatePct,
        ownerActionErrorBudgetBurn7d: ownerAction.status === "no_data" ? null : ownerAction.burnRate,
        activeHostAlerts,
        hostLimitAlerts7d,
        structuredIncidents7d: null,
        unplannedReverts7d: null,
        status: hostAlertsStale ? "stale" : "partial",
        source: "Ostrom owner-action SLO, policy events & host metrics",
        observedAt: hostAlertsObservedAt ?? generatedAt,
        gap: hostAlertsGap + "Structured P0/P1 outage, rollback, thermal-shutdown, and unplanned-revert counts per PR are not yet recorded.",
      },
    },
    throughput: {
      ...counts,
      mergedPrsPerDay7d: mergedPrs7d / windowDays,
      completedGoalsPerDay7d: completedGoals7d / windowDays,
      prAndGoalStatus: "live",
      tasksObservedAt,
      tasksStatus: !tasks ? "missing" : tasksStale ? "stale" : "partial",
      status: tasksStale ? "stale" : "partial",
      source: "Ostrom Factory PRs and goals + synced Semon tasks",
      observedAt: tasksStale ? tasksObservedAt : generatedAt,
      gap: "The cross-lane accepted-deliverable registry is missing. "
        + (tasksStale ? tasksGap.trimEnd()
          : tasks ? taskCountScope : "The synced Semon task report is unavailable."),
    },
    deliveryFlow: {
      ownerDecisionWaitMedianMin: ownerDecisionWait.current.medianMinutes,
      ownerDecisionWaitP90Min: ownerDecisionWait.current.p90Minutes,
      openOwnerWaits: ownerDecisionWait.openCount,
      taskTurnaroundMedianMin: taskTurnaround.current.medianMinutes,
      taskTurnaroundP90Min: taskTurnaround.current.p90Minutes,
      workerActiveMedianMin: taskTurnaround.workerActiveMedianMinutes,
      dispatchToMergeMedianMin: dispatchToMerge.current.medianMinutes,
      dispatchToMergeP90Min: dispatchToMerge.current.p90Minutes,
      goalCycleMedianHours: goalCycle.medianHours,
      goalCycleSampleSize: goalCycle.sampleSize,
      mergeToLiveMedianMin: null,
      status: tasksStale ? "stale" : "partial",
      source: "Ostrom Analytics feedback loops and Factory goal cycle + synced Semon tasks",
      observedAt: tasksStale ? tasksObservedAt : generatedAt,
      gap: tasksGap + "Segments come from Ostrom waits, goals, and synced tasks; dispatch-to-merge lacks post-pilot linkage and structured merge-to-live promotion timestamps are missing.",
    },
    coordinationLoad: {
      taggedMessages7d,
      messagesPerMergedPr7d: ratio(taggedMessages7d, mergedPrs7d),
      messagesPerGoalDone7d: ratio(taggedMessages7d, completedGoals7d),
      messagesToChief7d: traffic?.directToChief ?? null,
      routineDirectCount7d: traffic?.routineStatusDirect ?? null,
      routineDirectShare7d: traffic?.routineStatusDirectShare ?? null,
      chiefInboundShare7d: ratio(traffic?.directToChief ?? null, taggedMessages7d ?? 0),
      chiefInboundSharePrior7d: ratio(priorTraffic?.directToChief ?? null, priorTraffic?.messages ?? 0),
      meanPickupMinutes: traffic?.meanPickupMinutes ?? null,
      p90QueueWaitMinutes: null,
      laneToChiefMedianMinutes: communication?.turnaround.laneToCoase.current.medianMinutes ?? null,
      chiefToOwnerMedianMinutes: communication?.turnaround.coaseToOwner.current.medianMinutes ?? null,
      queueBacklogCount: queue?.reduce((sum, { count }) => sum + count, 0) ?? null,
      oldestQueueAgeMinutes: queue?.length ? Math.max(...queue.map(({ oldestAgeMinutes }) => oldestAgeMinutes)) : null,
      status: !communication ? "missing" : commStale ? "stale" : "partial",
      source: "Semon /api/analytics/communication (synced snapshot) + Ostrom deliverables",
      observedAt: commObservedAt,
      gap: (commStale ? staleGap("The synced communication report", commObservedAt) : "")
        + "Traffic comes from the synced Semon snapshot; Chief p90 queue wait, bidirectional hub mapping via host/thread scopes, and signed per-agent identity are missing."
        + (communication ? "" : " The synced communication report is unavailable."),
    },
  };
}

function currentEvaluation(store: PlatformStore, health: ReturnType<typeof readHealthSignals>) {
  const start = Math.floor(Date.parse(health.generatedAt) / controlModelWindowMs) * controlModelWindowMs;
  const windowKey = new Date(start).toISOString();
  const priorByRule = store.latestControlModelAdvisories({
    from: new Date(start - controlModelWindowMs).toISOString(), to: windowKey,
  });
  return { windowKey, rules: evaluateControlModelRules(health, { priorByRule }) };
}

function readAdvisoryLogStats(store: PlatformStore) {
  const { totalCount, firstEvaluatedAt, latestEvaluatedAt } = store.getControlModelAdvisoryStats();
  return { totalCount, firstEvaluatedAt, latestEvaluatedAt };
}

export function readControlModelHealth(store: PlatformStore, options: HealthOptions): ControlModelHealthSnapshot {
  const health = readHealthSignals(store, options);
  return { ...health, advisory: {
    mode: "shadow_advisory", actuationEnabled: false, deadbandPct, confirmationWindows,
    rules: currentEvaluation(store, health).rules,
    logStats: readAdvisoryLogStats(store), recentLog: store.listControlModelAdvisories({ limit: 18 }),
  } };
}

export function recordControlModelEvaluation(store: PlatformStore, options: HealthOptions): ControlModelEvaluationResult {
  const health = readHealthSignals(store, options);
  const evaluatedAt = health.generatedAt;
  const { windowKey, rules } = currentEvaluation(store, health);
  store.recordControlModelAdvisories(rules.map((rule) => ({ ...rule, id: randomUUID(), evaluatedAt, windowKey })));
  return { evaluatedAt, rules, logStats: readAdvisoryLogStats(store) };
}

export function summarizeControlModelHealth(health: ControlModelHealthSnapshot) {
  const { costPerDeliverable: cost, quality, throughput, deliveryFlow: flow, coordinationLoad: coordination } = health;
  const { exactRealCompute: exact, flatSubscriptionShadow: flat, proxyAndRangeEstimates: proxy } = cost;
  const number = (value: number | null, digits = 1, suffix = "") =>
    value === null ? "—" : `${Number(value.toFixed(digits))}${suffix}`;
  const percent = (value: number | null) => number(value === null ? null : value * 100, 1, "%");
  const usd = (value: number | null) => value === null ? "—" : `$${value.toFixed(2)}`;
  const perPr = (value: number | null) => value === null ? "—/PR" : `${usd(value)}/PR`;
  const feeds = [
    ["seven-day Semon spend", exact.weekStatus, exact.observedAt],
    ["today's Semon spend", exact.todayStatus === "stale" ? "stale" : "partial", exact.todayObservedAt],
    ["synced Semon tasks", throughput.tasksStatus, throughput.tasksObservedAt],
    ["synced communication", coordination.status, coordination.observedAt],
    ["host alerts", quality.incidents.activeHostAlerts === null ? "missing" : quality.incidents.status, quality.incidents.observedAt],
  ] as const;
  const unavailable = feeds.flatMap(([feed, status, observedAt]) => {
    if (status === "missing") return [`${feed} unavailable`];
    if (status === "stale") return [`${feed} stale (${formatObservationAge(observedAt, health.generatedAt)})`];
    return [];
  });
  return {
    banner: "shadow · read-only · no actuation",
    measures: [
      { label: "Window spend ÷ PRs merged (not per-output cost) · 7d", signal: cost,
        text: `exact real [${exact.status}] ${perPr(exact.perMergedPr7d)} · flat-plan shadow [${flat.status}] ${perPr(flat.perMergedPr7d)} · `
          + `proxy & cache-unknown band [${proxy.status}]${proxy.gap ? ` · ${proxy.gap}` : ""}` },
      { label: "Quality", signal: quality,
        text: `CI first-pass ${percent(quality.firstPassCi.passRate7d)} · rework ${quality.rework.multiFailPrs7d} multi-fail / `
          + `${quality.rework.twoFailureStops7d} stops · rework cost missing · QA first-pass missing · `
          + `owner-action SLO ${number(quality.incidents.ownerActionSuccess7d, 1, "%")}` },
      { label: "Throughput", signal: throughput, text: `${number(throughput.mergedPrsPerDay7d)} PRs/day · `
        + `${number(throughput.completedGoalsPerDay7d)} goals/day · tasks ${throughput.completedTasks30d ?? "—"} (30d)` },
      { label: "Delivery flow", signal: flow,
        text: `decision wait ${number(flow.ownerDecisionWaitMedianMin, 1, "m")} · task turnaround ${number(flow.taskTurnaroundMedianMin, 1, "m")} · `
          + `goal cycle ${number(flow.goalCycleMedianHours, 1, "h")} · merge-to-live missing` },
      { label: "Coordination load", signal: coordination, text: `${number(coordination.messagesPerMergedPr7d)} msgs/PR · `
        + `${coordination.messagesToChief7d ?? "—"} msgs to Chief · ${percent(coordination.routineDirectShare7d)} routine direct · p90 wait missing` },
    ],
    unavailable,
  };
}
