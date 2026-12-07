import { randomUUID } from "node:crypto";
import { confirmationWindows, controlModelWindowMs, deadbandPct, evaluateControlModelRules } from "./control-model-rules.ts";
import type { HostMetricsReadout as HostMetricsSnapshot } from "./host-metrics.ts";
import { parseSemonAnalytics } from "./semon-api.ts";
import type { SharedSpendBundle } from "./semon-spend-client.ts";
import { livePlanSpend } from "./semon-spend-view.ts";
import type { PlatformStore } from "./store.ts";
import type { ControlModelEvaluationResult, ControlModelHealthSnapshot } from "./types.ts";

const windowDays = 7;
const dayMs = 86_400_000;
const verificationGap = "No live shared QA first-pass/retry verdict rollup in Ostrom.";
const reworkCostGap = "Semon rework-to-deliverable join is missing: session/run spend is not joined to first attempts, retries, or re-check passes.";
const spendSource = "Semon /api/analytics/spend";
const heldProxyGap = "band held after 3 QA fails on legacy-producer rollups";

const ratio = (numerator: number | null, denominator: number) =>
  numerator === null || denominator === 0 ? null : numerator / denominator;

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
  const counts = { mergedPrs7d, completedGoals7d, completedTasks30d: tasks ? tasks.totals.byStatus.done ?? 0 : null };
  const perUnit = (amount: number | null) => ({
    perMergedPr7d: ratio(amount, mergedPrs7d),
    perGoalDone7d: ratio(amount, completedGoals7d),
  });

  const weekReport = liveSpend?.["7d"];
  const todayReport = liveSpend?.today;
  const weekSpend = weekReport?.totals["7d"];
  const todaySpend = todayReport?.totals.today;
  const spendObservedAt = weekReport?.generated_at_utc ?? todayReport?.generated_at_utc ?? null;
  const exactUsd7d = weekSpend?.metered_exact_usd ?? null;
  const listUsd7d = weekSpend?.antigravity_list_usd ?? null;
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
  const traffic = communication?.summary.current;
  const priorTraffic = communication?.summary.prior;
  const taggedMessages7d = traffic?.messages ?? null;
  const queue = communication?.queueBacklog;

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
      status: weekReport || todayReport ? "partial" : "missing",
      source: `${spendSource} + Ostrom Factory + synced Semon tasks`,
      observedAt: spendObservedAt,
      gap: !weekReport ? "Seven-day live Semon spend is unavailable. The fleet-wide accepted-deliverable denominator is missing."
        : "The fleet-wide accepted-deliverable denominator is missing. PRs and goals are counted separately.",
      exactRealCompute: {
        usd7d: exactUsd7d,
        usdToday: todaySpend?.metered_exact_usd ?? null,
        todayObservedAt: todayReport?.generated_at_utc ?? null,
        ...perUnit(exactUsd7d),
        status: exactUsd7d !== null ? "live" : "missing",
        source: `${spendSource} (metered_exact_usd)`,
        observedAt: weekReport?.generated_at_utc ?? null,
        gap: exactUsd7d === null ? "Seven-day live Semon spend is unavailable."
          : "Fleet-wide accepted-unit denominator beyond merged PRs and goals is not unified yet.",
      },
      flatSubscriptionShadow: {
        listUsd7d,
        listUsdToday: todaySpend?.antigravity_list_usd ?? null,
        ...perUnit(listUsd7d),
        recordedPlanName: plan?.planName ?? null,
        recordedPlanMonthlyUsd: plan?.monthlyUsd ?? null,
        recordedPlanDailyUsd: plan?.dailyUsd ?? null,
        status: listUsd7d !== null ? "partial" : "missing",
        source: `${spendSource} (antigravity_list_usd + subscription_plans)`,
        observedAt: spendObservedAt,
        gap: "Notional list-price valuation of flat-plan usage (zero marginal cash); kept separate from exact real compute.",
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
        pricedPct: pricing.priced_pct, exactPct: pricing.exact_pct, proxyPct: pricing.proxy_pct,
        rangePct: pricing.range_pct, unpricedPct: pricing.unpriced_pct,
      } : null,
    },
    quality: {
      status: "partial",
      source: "Ostrom PR checks, policy events, friction, and owner-action SLO + host metrics",
      observedAt: generatedAt,
      gap: "Strict first-push CI, QA first-pass, Worker retries, rework spend, and structured incidents are missing."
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
        status: "partial",
        source: "Ostrom owner-action SLO, policy events & host metrics",
        observedAt: hostMetrics?.alertsAvailable ? hostMetrics.observedAt : generatedAt,
        gap: "Structured P0/P1 outage, rollback, thermal-shutdown, and unplanned-revert counts per PR are not yet recorded.",
      },
    },
    throughput: {
      ...counts,
      mergedPrsPerDay7d: mergedPrs7d / windowDays,
      completedGoalsPerDay7d: completedGoals7d / windowDays,
      prAndGoalStatus: "live",
      tasksObservedAt: tasks?.generatedAt ?? null,
      tasksStatus: tasks ? "partial" : "missing",
      status: "partial",
      source: "Ostrom Factory PRs and goals + synced Semon tasks",
      observedAt: generatedAt,
      gap: "The cross-lane accepted-deliverable registry is missing. "
        + (tasks ? "Task counts come from a synced 30-day report." : "The synced Semon task report is unavailable."),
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
      status: "partial",
      source: "Ostrom Analytics feedback loops and Factory goal cycle",
      observedAt: generatedAt,
      gap: "Segments come from Ostrom waits, goals, and synced tasks; dispatch-to-merge lacks post-pilot linkage and structured merge-to-live promotion timestamps are missing.",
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
      status: communication ? "partial" : "missing",
      source: "Semon /api/analytics/communication (synced snapshot) + Ostrom deliverables",
      observedAt: communication?.generatedAt ?? null,
      gap: "Traffic comes from the synced Semon snapshot; Chief p90 queue wait, bidirectional hub mapping via host/thread scopes, and signed per-agent identity are missing."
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
  const unavailable = [
    ...(exact.status === "missing" ? ["seven-day Semon spend unavailable"] : []),
    ...(throughput.tasksStatus === "missing" ? ["synced Semon tasks unavailable"] : []),
    ...(coordination.status === "missing" ? ["synced communication unavailable"] : []),
    ...(quality.incidents.activeHostAlerts === null ? ["host alerts unavailable"] : []),
  ];
  return {
    banner: "shadow · read-only · no actuation",
    measures: [
      { label: "Cost / merged PR (7d)", signal: cost,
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
