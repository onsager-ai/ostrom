import assert from "node:assert/strict";
import { test } from "node:test";

import { controlModelSpendFixture } from "./control-model-health.fixture.ts";
import { readControlModelHealth } from "./control-model-health.ts";
import type { HostMetricsReadout } from "./host-metrics.ts";
import { legacySemonSpendV2Fixture, semonCommunicationFixture, semonTasksFixture } from "./semon-api.fixture.ts";
import { parseSemonSpendV2 } from "./semon-api.ts";
import { PlatformStore } from "./store.ts";

const now = "2026-12-05T12:00:00.000Z";
const sourceTime = "2026-12-05T11:00:00.000Z";

test("the shadow readout covers all five measures from their original feeds", (t) => {
  let clock = "2026-11-25T12:00:00.000Z";
  const store = PlatformStore.open(":memory:", { now: () => clock });
  t.after(() => store.close());
  const repository = "example-org/example-app";
  const failure = { isDraft: false, totalChecks: 1, failedChecks: 1, rollupState: "failure" } as const;
  store.recordGitHubPrCheck(repository, 8, { ...failure, headSha: "a" });
  store.recordGitHubPrCheck(repository, 8, { ...failure, headSha: "b" });
  store.recordPolicyEvent({ ruleCode: "host_limits", summary: "Old host limit" });

  clock = "2026-12-04T10:00:00.000Z";
  const owner = store.upsertAgent({ id: "release-owner", role: "manager", connectorKind: "t3", hostId: "alpha",
    externalRef: "environment/thread-owner", label: "Release manager", status: "active" });
  const lane = store.createLane({ slug: "release", name: "Release", ownerAgentId: owner.id });
  store.setGoalAsOwner(lane.slug, "thread-owner", { statement: "Ship an update", metricName: "updates", metricTarget: 1 });
  const decision = store.createDecision({ title: "Approve release", authority: "owner", urgency: "blocking_today",
    category: "release", recommendation: "Approve after review", requestedBy: "release" });
  clock = "2026-12-04T12:00:00.000Z";
  store.completeGoal(lane.id);
  store.resolveDecision(decision.id, { action: "approve" });
  store.createDecision({ title: "Set next milestone", authority: "owner", urgency: "blocking_today",
    category: "release", recommendation: "Set scope", requestedBy: "release" });
  store.upsertGitHubMergedPrs([1, 2].map((number) => ({ repository, number, mergedAt: clock })));
  store.recordGitHubPrCheck(repository, 1, { ...failure, headSha: "a", failedChecks: 0, rollupState: "success", mergedChecked: true });
  store.recordGitHubPrCheck(repository, 2, { ...failure, headSha: "a" });
  store.recordGitHubPrCheck(repository, 2, { ...failure, headSha: "b" });
  store.recordPolicyEvent({ ruleCode: "host_limits", summary: "Current host limit" });
  store.recordFriction({ kind: "correction", summary: "Clarify the request" });
  store.recordFriction({ kind: "policy_break", summary: "Record the exception" });
  store.recordFriction({ kind: "correction", status: "kept", summary: "Closed correction" });
  store.recordOperatorAudit({ actor: "owner", connectorKind: "t3", action: "send", outcome: "succeeded" });
  store.recordOperatorAudit({ actor: "owner", connectorKind: "t3", action: "send", outcome: "failed" });

  const tasks = semonTasksFixture();
  const comm = semonCommunicationFixture();
  comm.summary.current = { ...comm.summary.current, messages: 12, directToChief: 6, routineStatusDirect: 3, routineStatusDirectShare: 0.5 };
  comm.queueBacklog.push({ ...comm.queueBacklog[0]!, count: 3, oldestAgeMinutes: 22 });
  store.recordSemonAnalyticsSync([
    { endpoint: "tasks", schemaVersion: tasks.schema, asiSnapshot: null, generatedAt: tasks.generatedAt,
      fetchedAt: sourceTime, payloadJson: JSON.stringify(tasks) },
    { endpoint: "communication", schemaVersion: comm.schema, asiSnapshot: null, generatedAt: comm.generatedAt,
      fetchedAt: sourceTime, payloadJson: JSON.stringify(comm) },
  ], [], sourceTime);
  const hostMetrics: HostMetricsReadout = {
    observedAt: sourceTime, hostsAvailable: false, hosts: [], alertsAvailable: true, threadContexts: [],
    semonMaterializeDaemon: null,
    alerts: [{ name: "HostDiskWarning", host: "alpha", severity: "warning", summary: null, startsAt: sourceTime }],
  };
  const version = store.readCacheVersion();
  const health = readControlModelHealth(store, { now, liveSpend: controlModelSpendFixture(sourceTime), hostMetrics });
  assert.equal(store.readCacheVersion(), version);
  const { costPerDeliverable: cost, quality, throughput, deliveryFlow: flow, coordinationLoad: coordination } = health;
  assert.equal(health.mode, "shadow_readout");
  assert.equal(health.actuationEnabled, false);
  assert.equal(health.generatedAt, now);
  assert.equal(health.windowDays, 7);
  assert.deepEqual(health.knownGaps.map(({ id }) => id), [
    "per_agent_identity", "rework_cost_join", "verification_first_pass", "chief_p90_queue_wait", "promotion_timestamps_and_incidents",
  ]);
  assert.match(health.knownGaps[0]!.detail, /Signed per-agent identity is missing/);
  assert.match(health.knownGaps[1]!.detail, /Semon rework-to-deliverable join is missing/);
  for (const signal of [cost, quality, throughput, flow, coordination]) {
    assert.equal(signal.status, "partial");
    assert(signal.gap && signal.source && signal.observedAt);
  }
  const { exactRealCompute: exact, flatSubscriptionShadow: flat, proxyAndRangeEstimates: proxy, ...denominators } = cost;
  assert.deepEqual(Object.keys(denominators).sort(),
    ["completedGoals7d", "completedTasks30d", "gap", "mergedPrs7d", "observedAt", "pricingCoverage", "source", "status"]);
  assert.deepEqual([exact.status, exact.usd7d, exact.usdToday, exact.perMergedPr7d, exact.perGoalDone7d], ["live", 12, 3, 6, 12]);
  assert.deepEqual([flat.status, flat.listUsd7d, flat.listUsdToday, flat.perMergedPr7d, flat.perGoalDone7d], ["partial", 20, 7, 10, 20]);
  assert.deepEqual([proxy.status, proxy.proxyUsd7d, proxy.proxyUsdToday, proxy.perMergedPr7d, proxy.perGoalDone7d], ["partial", 6, 2, 3, 6]);
  assert.deepEqual([proxy.cacheUnknownUsdRange7d, proxy.cacheUnknownTokens7d, proxy.cacheUnknownSteps7d], [[2, 8], 90, 3]);
  assert.deepEqual([proxy.cacheUnknownUsdRangeToday, proxy.cacheUnknownTokensToday, proxy.cacheUnknownStepsToday], [[1, 3], 24, 2]);
  assert(flat.recordedPlanName);
  assert(flat.recordedPlanMonthlyUsd && flat.recordedPlanDailyUsd);
  assert.equal(cost.pricingCoverage?.pricedPct, 100);
  assert.equal(cost.observedAt, sourceTime);
  assert.equal(quality.firstPassCi.passRate7d, 0.5);
  assert.equal(quality.firstPassCi.verifiedMergedPrs, 1);
  assert.equal(quality.firstPassVerification.status, "missing");
  assert.equal(quality.reworkCost.status, "missing");
  assert.equal(quality.rework.multiFailPrs7d, 1);
  assert.equal(quality.rework.twoFailureStops7d, 1);
  assert.equal(quality.rework.openCorrectionFriction, 2);
  assert.equal(quality.incidents.ownerActionSuccess7d, 50);
  assert.equal(quality.incidents.ownerActionErrorBudgetBurn7d, 100);
  assert.equal(quality.incidents.activeHostAlerts, 1);
  assert.equal(quality.incidents.hostLimitAlerts7d, 1);
  assert.equal(quality.incidents.observedAt, sourceTime);
  assert.equal(throughput.prAndGoalStatus, "live");
  assert.equal(throughput.mergedPrsPerDay7d, 2 / 7);
  assert.equal(throughput.completedGoalsPerDay7d, 1 / 7);
  assert.equal(throughput.tasksStatus, "partial");
  assert.equal(throughput.completedTasks30d, 1);
  assert.equal(throughput.tasksObservedAt, tasks.generatedAt);
  assert.equal(flow.ownerDecisionWaitMedianMin, 120);
  assert.equal(flow.ownerDecisionWaitP90Min, 120);
  assert.equal(flow.openOwnerWaits, 1);
  assert.equal(flow.taskTurnaroundMedianMin, 20);
  assert.equal(flow.workerActiveMedianMin, 12.5);
  assert.equal(flow.goalCycleSampleSize, 1);
  assert.equal(flow.goalCycleMedianHours, 2);
  assert.equal(flow.mergeToLiveMedianMin, null);
  assert.equal(coordination.observedAt, comm.generatedAt);
  assert.equal(coordination.messagesPerMergedPr7d, 6);
  assert.equal(coordination.messagesPerGoalDone7d, 12);
  assert.equal(coordination.messagesToChief7d, 6);
  assert.equal(coordination.routineDirectCount7d, 3);
  assert.equal(coordination.routineDirectShare7d, 0.5);
  assert.equal(coordination.chiefInboundShare7d, 0.5);
  assert.equal(coordination.meanPickupMinutes, 1);
  assert.equal(coordination.queueBacklogCount, 4);
  assert.equal(coordination.oldestQueueAgeMinutes, 22);
  assert.equal(coordination.p90QueueWaitMinutes, null);
});

test("absent spend, communication, tasks, and alerts are distinguished from observed zeros", (t) => {
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  const health = readControlModelHealth(store, { now, hostMetrics: null });
  const { costPerDeliverable: cost, quality, throughput, deliveryFlow: flow, coordinationLoad: coordination } = health;
  for (const signal of [cost, cost.exactRealCompute, cost.flatSubscriptionShadow, cost.proxyAndRangeEstimates,
    quality.firstPassCi, quality.firstPassVerification, quality.reworkCost, coordination]) {
    assert.equal(signal.status, "missing");
    assert.equal(signal.observedAt, null);
    assert(signal.source && signal.gap);
  }
  assert.equal(cost.exactRealCompute.perMergedPr7d, null);
  const proxy = cost.proxyAndRangeEstimates;
  assert.deepEqual([proxy.cacheUnknownUsdRange7d, proxy.cacheUnknownTokens7d, proxy.cacheUnknownSteps7d], [null, null, null]);
  assert.deepEqual([proxy.cacheUnknownUsdRangeToday, proxy.cacheUnknownTokensToday, proxy.cacheUnknownStepsToday], [null, null, null]);
  assert.equal(cost.pricingCoverage, null);
  assert.equal(throughput.completedTasks30d, null);
  assert.equal(throughput.tasksStatus, "missing");
  assert.equal(throughput.completedGoals7d, 0);
  assert.equal(quality.incidents.activeHostAlerts, null);
  assert.equal(flow.taskTurnaroundMedianMin, null);
  assert.equal(coordination.queueBacklogCount, null);
  assert.equal(coordination.messagesToChief7d, null);
});

test("legacy spend uses the daily cache-unknown band and preserves a measured zero without a band", (t) => {
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  const fixture = legacySemonSpendV2Fixture(sourceTime);
  const week = parseSemonSpendV2(fixture);
  const estimates = (today: typeof week) => readControlModelHealth(store, {
    now, liveSpend: { today, "7d": week, "30d": null },
  }).costPerDeliverable.proxyAndRangeEstimates;
  const legacy = estimates(week);
  assert.deepEqual([legacy.cacheUnknownUsdRange7d, legacy.cacheUnknownTokens7d, legacy.cacheUnknownSteps7d], [null, null, null]);
  assert.deepEqual([legacy.cacheUnknownUsdRangeToday, legacy.cacheUnknownTokensToday, legacy.cacheUnknownStepsToday],
    [[0.22, 4.02], 12_000, null]);

  Object.assign(fixture.digest.kiro_range, { today_tokens: 0, today_usd_range: [0, 0], today_usd_midpoint: 0 });
  const zero = estimates(parseSemonSpendV2(fixture));
  assert.deepEqual([zero.cacheUnknownUsdRangeToday, zero.cacheUnknownTokensToday, zero.cacheUnknownStepsToday], [null, 0, null]);
});

test("modern spend preserves measured zeros and uses only the supplied cache-unknown counters", (t) => {
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  const fixture = legacySemonSpendV2Fixture(sourceTime);
  const report = parseSemonSpendV2({
    ...fixture, totals: {
      ...fixture.totals,
      today: { ...fixture.totals.today, cache_unknown_steps: 0 },
      "7d": { ...fixture.totals["7d"], cache_unknown_tokens: 0 },
    },
  });
  const proxy = readControlModelHealth(store, {
    now, liveSpend: { today: report, "7d": report, "30d": null },
  }).costPerDeliverable.proxyAndRangeEstimates;
  assert.deepEqual([proxy.cacheUnknownUsdRangeToday, proxy.cacheUnknownTokensToday, proxy.cacheUnknownStepsToday], [null, null, 0]);
  assert.deepEqual([proxy.cacheUnknownUsdRange7d, proxy.cacheUnknownTokens7d, proxy.cacheUnknownSteps7d], [null, 0, null]);
});

test("a single available spend window keeps its observation and plan metadata", (t) => {
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  const { today, "7d": week } = controlModelSpendFixture(sourceTime);
  const todayOnly = readControlModelHealth(store, { now, liveSpend: { today, "7d": null, "30d": null } }).costPerDeliverable;
  assert.equal(todayOnly.status, "partial");
  assert.equal(todayOnly.exactRealCompute.status, "missing");
  assert.equal(todayOnly.exactRealCompute.usdToday, 3);
  assert.equal(todayOnly.exactRealCompute.perMergedPr7d, null);
  assert.equal(todayOnly.exactRealCompute.observedAt, null);
  assert.equal(todayOnly.exactRealCompute.gap, "Seven-day live Semon spend is unavailable.");
  assert.equal(todayOnly.observedAt, sourceTime);

  const weekOnly = readControlModelHealth(store, { now, liveSpend: { today: null, "7d": week, "30d": null } }).costPerDeliverable;
  assert.equal(weekOnly.exactRealCompute.observedAt, sourceTime);
  assert.equal(weekOnly.exactRealCompute.usdToday, null);
  const plan = weekOnly.flatSubscriptionShadow;
  assert.deepEqual([plan.recordedPlanName, plan.recordedPlanMonthlyUsd, plan.recordedPlanDailyUsd],
    ["Google AI Ultra", 250, 8]);
});
