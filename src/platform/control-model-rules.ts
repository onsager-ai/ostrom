import { SEMON_STALE_THRESHOLD_MS } from "./freshness.ts";
import type {
  ControlModelAdvisoryRecord, ControlModelHealthSnapshot, ControlModelLever, ControlModelRuleEvaluation,
  ControlModelRuleInputs, RuleId,
} from "./types.ts";

type HealthSignals = Omit<ControlModelHealthSnapshot, "advisory">;
type EvaluationOptions = {
  priorByRule?: Map<RuleId, ControlModelAdvisoryRecord>;
  exactDailyVs7dRatio?: number | null;
  now?: string;
  overrides?: Partial<ControlModelRuleInputs>;
};

export const deadbandPct = 10;
export const confirmationWindows = 2;
export const controlModelWindowMs = 30 * 60_000;
export const controlModelRules = {
  R1: { title: "Safety, SLO & thermal shed", lever: "agent_count" },
  R2: { title: "Hub saturation & communication tightening", lever: "communication_budget" },
  R3: { title: "Spend brake", lever: "agent_count+model_mix" },
  R4: { title: "Model downshift", lever: "model_mix" },
  R5: { title: "Model upshift & stop rework", lever: "model_mix" },
  R6: { title: "Scale-up gate", lever: "agent_count" },
} as const satisfies Record<RuleId, { title: string; lever: ControlModelLever }>;

const upper = (target: number) => target * (100 + deadbandPct) / 100;
const lower = (target: number) => target * (100 - deadbandPct) / 100;
const nonNegative = (value: number | null): value is number => value !== null && Number.isFinite(value) && value >= 0;

export function applyConfirmation(
  triggered: boolean, prior?: ControlModelAdvisoryRecord, bypassConfirmation = false,
): Pick<ControlModelRuleEvaluation, "action" | "windowsConfirmed"> {
  if (!triggered) return { windowsConfirmed: 0, action: "no_change" };
  if (bypassConfirmation) return { windowsConfirmed: 1, action: "recommend" };
  const priorConfirmed = prior && (prior.action === "warn" || prior.action === "recommend") ? prior.windowsConfirmed : 0;
  const windowsConfirmed = Math.min(confirmationWindows, priorConfirmed + 1);
  return { windowsConfirmed, action: windowsConfirmed >= confirmationWindows ? "recommend" : "warn" };
}

export function evaluateControlModelRules(health: HealthSignals, options: EvaluationOptions = {}): ControlModelRuleEvaluation[] {
  const { incidents, rework, reworkCost, firstPassVerification } = health.quality;
  const { coordinationLoad: coordination } = health;
  const exact = health.costPerDeliverable.exactRealCompute;
  const exactUnavailable = exact.status === "missing" || exact.status === "stale"
    || exact.todayStatus === "stale" || exact.weekStatus === "stale";
  const coordinationUnavailable = coordination.status === "missing" || coordination.status === "stale";
  const dailyAverage = exactUnavailable || exact.usd7d === null ? null : exact.usd7d / 7;
  const exactSpendRatio = exactUnavailable ? null
    : options.exactDailyVs7dRatio !== undefined ? options.exactDailyVs7dRatio
    : exact.usdToday !== null && dailyAverage !== null && dailyAverage > 0 ? exact.usdToday / dailyAverage : null;

  const time = Date.parse(options.now ?? health.generatedAt);
  const fresh = (observedAt: string | null) =>
    observedAt !== null && time - Date.parse(observedAt) <= SEMON_STALE_THRESHOLD_MS;
  const verificationStale = firstPassVerification.status === "stale";
  const verificationObserved = firstPassVerification.status !== "missing" && !verificationStale;
  const hubShare = coordination.chiefInboundShare7d;
  const priorHubShare = coordination.chiefInboundSharePrior7d;
  const inputs: ControlModelRuleInputs = {
    workerRetryRate: rework.workerRetryRate,
    reworkCostJoined: reworkCost.status === "live",
    unitCost: null,
    unitCostTarget: null,
    firstPassAcceptance: verificationObserved ? firstPassVerification.passRate7d : null,
    firstPassSampleSize: verificationObserved ? firstPassVerification.sampleSize7d ?? null : null,
    stopRate: null,
    stopSampleSize: null,
    p90QueueWaitMin: coordination.p90QueueWaitMinutes,
    readyBacklog: null,
    activeSlots: null,
    hostUtilizationPct: null,
    perAgentIdentity: false,
    hubShareFlatOrFalling: hubShare === null || priorHubShare === null ? null : hubShare <= priorHubShare,
    ...options.overrides,
  };
  const evaluate = (ruleId: RuleId, evidence: ControlModelRuleEvaluation["evidence"], missingInputs: string[],
    { triggered = false, hold = false, bypassConfirmation = false, recommendation }: {
      triggered?: boolean; hold?: boolean; bypassConfirmation?: boolean; recommendation: string;
    }): ControlModelRuleEvaluation => ({
      ruleId, ...controlModelRules[ruleId], bypassConfirmation, deadbandPct, confirmationWindows, recommendation, missingInputs, evidence,
      ...(hold ? { action: "hold", windowsConfirmed: 0 } : applyConfirmation(triggered, options.priorByRule?.get(ruleId), bypassConfirmation)),
  });

  const { ownerActionErrorBudgetBurn7d: burn, hostLimitAlerts7d: hostAlerts } = incidents;
  // Host metrics age independently of the locally queried policy events and owner-action SLO.
  const hostFeedStale = incidents.status === "stale";
  const safetyUnavailable = incidents.status === "missing";
  const safetyActions = [
    ...(!safetyUnavailable && burn !== null && burn > 0.50 ? ["Pause affected work and freeze unrelated shipping until live recovery check passes"] : []),
    ...(!safetyUnavailable && hostAlerts !== null && hostAlerts > 3 ? ["Shed discretionary host load (x0.5, rounded down) and keep builds/checks on CI or dedicated build host"] : []),
  ];
  const safetyMissing = [
    ...(safetyUnavailable || burn === null ? ["owner_action_slo"] : []),
    ...(safetyUnavailable || hostAlerts === null ? ["host_limit_alerts"] : []),
    ...(hostFeedStale ? ["active_host_alerts"] : []),
  ];
  const safetyHold = safetyActions.length === 0 && (hostFeedStale || safetyMissing.length === 2);

  const { routineDirectShare7d, messagesPerMergedPr7d } = coordination;
  const { p90QueueWaitMin } = inputs;
  const communicationMissing = coordinationUnavailable || (routineDirectShare7d === null && messagesPerMergedPr7d === null);
  const queueMissing = !nonNegative(p90QueueWaitMin) || (coordinationUnavailable && options.overrides?.p90QueueWaitMin === undefined);
  const communicationHold = communicationMissing && queueMissing;
  const communicationTriggered = (!queueMissing && p90QueueWaitMin > upper(2))
    || (!communicationMissing && (
      (routineDirectShare7d !== null && routineDirectShare7d > upper(30) / 100)
      || (messagesPerMergedPr7d !== null && messagesPerMergedPr7d > upper(5))));
  // An observed zero baseline supports comparing dollar amounts, but yields no finite ratio for R6.
  const zeroBaselineObserved = options.exactDailyVs7dRatio === undefined
    && dailyAverage === 0 && exact.usdToday !== null;
  const spendStartedFromZero = zeroBaselineObserved && (exact.usdToday ?? 0) > 0;
  const spendMissing = exactSpendRatio === null && !zeroBaselineObserved;
  const spendHigh = spendStartedFromZero || (exactSpendRatio !== null && exactSpendRatio > upper(300) / 100);
  const spendTriggered = spendHigh || (exactSpendRatio !== null && exactSpendRatio > upper(150) / 100);

  const { firstPassAcceptance, firstPassSampleSize, workerRetryRate, reworkCostJoined, unitCost, unitCostTarget,
    stopRate, stopSampleSize, readyBacklog, activeSlots, hostUtilizationPct, perAgentIdentity, hubShareFlatOrFalling } = inputs;
  const retryMissing = [
    ...(workerRetryRate === null ? ["worker_retry_rate"] : []),
    ...(!reworkCostJoined ? ["rework_cost_join"] : []),
  ];
  const verificationMissing = verificationStale || firstPassAcceptance === null || firstPassSampleSize === null;
  const downshiftMissing = [
    ...retryMissing,
    ...(verificationMissing ? ["verification_first_pass"] : []),
    ...(reworkCostJoined && (unitCost === null || unitCostTarget === null) ? ["per_class_unit_cost"] : []),
  ];
  const downshift = firstPassAcceptance !== null && firstPassAcceptance >= 0.75
    && firstPassSampleSize !== null && firstPassSampleSize >= 30
    && unitCost !== null && unitCostTarget !== null && unitCost > upper(unitCostTarget);
  const upshift = (!verificationStale && firstPassAcceptance !== null && firstPassAcceptance < lower(45) / 100
    && firstPassSampleSize !== null && firstPassSampleSize >= 20)
    || (stopRate !== null && stopRate > upper(15) / 100 && stopSampleSize !== null && stopSampleSize >= 20);
  const stop = rework.twoFailureStops7d > 0;
  const upshiftActions = [
    ...(stop ? ["Freeze repeatedly failing task for written root-cause diagnosis before attempt 3"] : []),
    ...(upshift ? ["Upshift matched work one tier after diagnosis"] : []),
  ];
  const exactSpendFresh = options.exactDailyVs7dRatio !== undefined || (fresh(exact.observedAt) && fresh(exact.todayObservedAt));
  const scaleMissing = [
    ...(coordinationUnavailable || queueMissing || (options.overrides?.p90QueueWaitMin === undefined && !fresh(coordination.observedAt))
      ? ["chief_p90_queue_wait"] : []),
    ...(coordinationUnavailable ? ["coordination_communication_feed"] : []),
    ...(verificationStale || firstPassAcceptance === null || (options.overrides?.firstPassAcceptance === undefined && !fresh(firstPassVerification.observedAt))
      ? ["verification_first_pass"] : []),
    ...(!perAgentIdentity ? ["per_agent_identity"] : []),
    ...(hostUtilizationPct === null ? ["host_utilization"] : []),
    ...(exactSpendRatio === null || !exactSpendFresh ? ["exact_real_compute_spend"] : []),
    ...(coordinationUnavailable || hubShareFlatOrFalling === null
      || (options.overrides?.hubShareFlatOrFalling === undefined && !fresh(coordination.observedAt)) ? ["hub_share_trend"] : []),
    ...(!nonNegative(readyBacklog) || !nonNegative(activeSlots) ? ["ready_backlog_vs_slots"] : []),
  ];
  const scale = nonNegative(readyBacklog) && nonNegative(activeSlots) && readyBacklog > activeSlots
    && nonNegative(p90QueueWaitMin) && p90QueueWaitMin < lower(1)
    && hostUtilizationPct !== null && hostUtilizationPct < lower(75)
    && firstPassAcceptance !== null && firstPassAcceptance >= upper(55) / 100
    && exactSpendRatio !== null && exactSpendRatio < lower(120) / 100 && hubShareFlatOrFalling === true;

  return [
    evaluate("R1", { ownerActionErrorBudgetBurn7d: burn, hostLimitAlerts7d: hostAlerts,
      structuredIncidentAndRevertCounts: "partial" }, safetyMissing, {
      triggered: safetyActions.length > 0, bypassConfirmation: safetyActions.length > 0, hold: safetyHold,
      recommendation: safetyActions.join(". ") || (hostFeedStale ? "Wait for a current host-alert observation"
        : safetyHold ? "Wait for owner-action SLO or host-limit observations" : "Continue monitoring observed safety signals"),
    }),
    evaluate("R2", { routineDirectShare7d, messagesPerMergedPr7d, p90QueueWaitMin }, [
      ...(communicationMissing ? ["coordination_communication_feed"] : []),
      ...(queueMissing ? ["chief_p90_queue_wait"] : []),
    ], {
      triggered: communicationTriggered, hold: communicationHold,
      recommendation: communicationTriggered ? "Freeze additional slots into hub, shift routine status to pull reads, and batch non-urgent asks (5-10 min)"
        : communicationHold ? "Wait for communication observations" : "Keep the current communication budget",
    }),
    evaluate("R3", { exactUsdToday: exact.usdToday, exactDailyAverage7d: dailyAverage, exactSpendRatio, spendStartedFromZero },
      spendMissing ? ["exact_real_compute_spend"] : [], {
        triggered: spendTriggered, hold: spendMissing,
        recommendation: spendHigh
          ? "Send owner spend alert, check pricing coverage, and review discretionary admissions"
          : spendTriggered ? "Hold discretionary scale-up and review model routing"
          : spendMissing ? "Wait for comparable exact compute spend" : "Keep current spend controls",
      }),
    evaluate("R4", { firstPassAcceptance, firstPassSampleSize, workerRetryRate, reworkCostJoined, unitCost, unitCostTarget },
      downshiftMissing, {
        triggered: downshift, hold: downshiftMissing.length > 0,
        recommendation: downshiftMissing.length ? "Wait for per-class verification and rework data"
          : downshift ? "Shift comparable job class one tier down" : "Keep comparable work on its current tier",
      }),
    evaluate("R5", { twoFailureStops7d: rework.twoFailureStops7d, firstPassAcceptance, firstPassSampleSize, stopRate, stopSampleSize },
      retryMissing, {
        triggered: upshiftActions.length > 0, hold: upshiftActions.length === 0 && retryMissing.length > 0,
        recommendation: upshiftActions.join(". ") || (retryMissing.length
          ? "Wait for per-class retry and rework data" : "Keep matched work on its current tier"),
      }),
    evaluate("R6", { p90QueueWaitMin, hostUtilizationPct, firstPassAcceptance, exactSpendRatio, hubShareFlatOrFalling,
      perAgentIdentity, readyBacklog, activeSlots }, scaleMissing, {
      triggered: scale, hold: scaleMissing.length > 0,
      recommendation: scaleMissing.length ? "Keep capacity fixed until all gates have current observations"
        : scale ? "Add +1 slot for one reversible job class within host caps" : "Keep current slot count",
    }),
  ];
}
