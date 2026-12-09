import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { controlModelSpendFixture, expectedHeldEstimates } from "./control-model-health.fixture.ts";
import { formatObservationAge, readControlModelHealth, recordControlModelEvaluation, summarizeControlModelHealth } from "./control-model-health.ts";
import type { HostMetricsReadout } from "./host-metrics.ts";
import { semonCommunicationFixture, semonFixtureToken, semonFixtureUrl, semonSpendV2Fixture, semonTasksFixture,
  semonTasksV2Fixture } from "./semon-api.fixture.ts";
import { createSemonSpendClient } from "./semon-spend-client.ts";
import { PlatformStore } from "./store.ts";

const now = "2026-12-05T12:00:00.000Z";
const sourceTime = "2026-12-05T11:00:00.000Z";
const staleTime = "2026-11-05T12:00:00.000Z";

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

  const tasks = { ...semonTasksFixture(), generatedAt: sourceTime };
  const comm = { ...semonCommunicationFixture(), generatedAt: sourceTime };
  comm.window.current.through = sourceTime;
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
  assert.equal(health.advisory.mode, "shadow_advisory");
  assert.equal(health.advisory.actuationEnabled, false);
  assert.equal(health.advisory.logStats.totalCount, 0);
  assert.deepEqual(health.advisory.rules.map(({ action }) => action), ["recommend", "warn", "warn", "hold", "warn", "hold"]);
  assert.equal(health.generatedAt, now);
  assert.equal(health.windowDays, 7);
  assert.deepEqual(health.knownGaps.map(({ id }) => id), [
    "per_agent_identity", "rework_cost_join", "proxy_and_range_estimates", "verification_first_pass",
    "chief_p90_queue_wait", "promotion_timestamps_and_incidents",
  ]);
  assert.match(health.knownGaps[0]!.detail, /Signed per-agent identity is missing/);
  assert.match(health.knownGaps[1]!.detail, /Semon rework-to-deliverable join is missing/);
  assert.equal(health.knownGaps[2]!.detail, expectedHeldEstimates.gap);
  for (const signal of [cost, quality, throughput, flow, coordination]) {
    assert.equal(signal.status, "partial");
    assert(signal.gap && signal.source && signal.observedAt);
  }
  const { exactRealCompute: exact, flatSubscriptionShadow: flat, proxyAndRangeEstimates: proxy, ...denominators } = cost;
  assert.deepEqual(Object.keys(denominators).sort(),
    ["completedGoals7d", "completedTasks30d", "gap", "mergedPrs7d", "observedAt", "pricingCoverage", "source", "status"]);
  assert.deepEqual([exact.status, exact.usd7d, exact.usdToday, exact.perMergedPr7d, exact.perGoalDone7d], ["live", 12, 3, 6, 12]);
  assert.deepEqual([flat.status, flat.listUsd7d, flat.listUsdToday, flat.perMergedPr7d, flat.perGoalDone7d], ["partial", 20, 7, 10, 20]);
  assert.deepEqual(proxy, expectedHeldEstimates);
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
  assert.match(throughput.gap ?? "", /Task counts come from a synced 30-day report\./);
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

test("only logged observations from adjacent 30-minute windows advance confirmation", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const liveSpend = controlModelSpendFixture(now);
  const at = (clock: string) => ({ now: `2026-12-05T${clock}:00.000Z`, liveSpend });
  const spendAction = ({ rules }: ReturnType<typeof recordControlModelEvaluation>) => rules.find(({ ruleId }) => ruleId === "R3")?.action;
  const first = recordControlModelEvaluation(store, at("12:01"));
  assert.equal(spendAction(first), "warn");
  assert.equal(spendAction(recordControlModelEvaluation(store, at("12:29"))), "warn");
  const preview = readControlModelHealth(store, at("12:30"));
  assert.equal(preview.advisory.rules.find(({ ruleId }) => ruleId === "R3")?.action, "recommend");
  assert.equal(preview.advisory.logStats.totalCount, 12);
  assert.equal(spendAction(recordControlModelEvaluation(store, at("12:31"))), "recommend");
  assert.equal(spendAction(recordControlModelEvaluation(store, at("13:30"))), "warn");
  const current = readControlModelHealth(store, at("13:30")).advisory;
  assert.equal(current.logStats.totalCount, 24);
  assert.equal(current.recentLog.length, 18);
  assert.equal(current.recentLog[0]?.windowKey, "2026-12-05T13:30:00.000Z");
  assert.equal(current.recentLog.at(-1)?.windowKey, "2026-12-05T12:00:00.000Z");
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
  assert.deepEqual(cost.proxyAndRangeEstimates, expectedHeldEstimates);
  assert.equal(cost.pricingCoverage, null);
  assert.equal(throughput.completedTasks30d, null);
  assert.equal(throughput.tasksStatus, "missing");
  assert.equal(throughput.completedGoals7d, 0);
  assert.equal(quality.incidents.activeHostAlerts, null);
  assert.equal(flow.taskTurnaroundMedianMin, null);
  assert.equal(coordination.queueBacklogCount, null);
  assert.equal(coordination.messagesToChief7d, null);
});

test("control model reads a stored v2 task snapshot and uses the spend feed for cost", (t) => {
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  for (const [withCursors, expectedGap] of [
    [false, /Task counts come from a synced 7-day report\./],
    [true, /Task counts cover the first page of the synced report\./],
  ] as const) {
    const report = { ...semonTasksV2Fixture(withCursors, 7), generatedAt: sourceTime };
    store.upsertSemonAnalyticsSnapshot({
      endpoint: "tasks", schemaVersion: report.schema, asiSnapshot: report.asiSnapshot,
      generatedAt: report.generatedAt, fetchedAt: now, payloadJson: JSON.stringify(report),
    });
    const { throughput, costPerDeliverable } = readControlModelHealth(store, { now });
    assert.equal(throughput.tasksObservedAt, sourceTime);
    assert.equal(throughput.tasksStatus, "partial");
    assert.equal(throughput.completedTasks30d, report.totals.byStatus.done);
    assert.match(throughput.gap ?? "", expectedGap);
    assert.equal(costPerDeliverable.exactRealCompute.usd7d, null);
    assert.equal(costPerDeliverable.flatSubscriptionShadow.listUsd7d, null);
  }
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
  assert.equal(todayOnly.flatSubscriptionShadow.status, "missing");
  assert.deepEqual(todayOnly.proxyAndRangeEstimates, expectedHeldEstimates);

  const weekOnly = readControlModelHealth(store, { now, liveSpend: { today: null, "7d": week, "30d": null } }).costPerDeliverable;
  const { exactRealCompute: exact, flatSubscriptionShadow: plan } = weekOnly;
  assert.equal(exact.observedAt, sourceTime);
  assert.equal(exact.usdToday, null);
  assert.equal(exact.status, "live");
  assert.equal(exact.weekStatus, "live");
  assert.equal(plan.status, "partial");
  assert.equal(plan.weekStatus, "partial");
  for (const signal of [exact, plan]) {
    assert.equal(signal.todayStatus, "missing");
    assert.equal(signal.todayObservedAt, null);
  }
  assert.deepEqual(weekOnly.proxyAndRangeEstimates, expectedHeldEstimates);
  assert.deepEqual([plan.recordedPlanName, plan.recordedPlanMonthlyUsd, plan.recordedPlanDailyUsd],
    ["Google AI Ultra", 250, 8]);
});

for (const [scenario, generatedAt, activityAt] of [
  ["cached report", staleTime, now],
  ["fresh report with old activity", now, staleTime],
] as const) {
  test(`a ${scenario} preserves historical spend and flags the seven-day observation as stale`, (t) => {
    const store = PlatformStore.open(":memory:", { now: () => now });
    t.after(() => store.close());
    store.upsertGitHubMergedPrs([1, 2].map((number) => ({ repository: "example-org/example-app", number, mergedAt: sourceTime })));
    const liveSpend = controlModelSpendFixture(generatedAt);
    liveSpend["7d"]!.freshness.latest_activity_utc = activityAt;
    const { costPerDeliverable: cost } = readControlModelHealth(store, { now, liveSpend });
    for (const signal of [cost, cost.exactRealCompute, cost.flatSubscriptionShadow]) {
      assert.equal(signal.status, "stale");
      assert.equal(signal.observedAt, staleTime);
      assert.match(signal.gap ?? "", /^Seven-day Semon spend is stale \(30d old\)/);
    }
    const { exactRealCompute: exact, flatSubscriptionShadow: flat } = cost;
    assert.equal(cost.mergedPrs7d, 2);
    assert.deepEqual([exact.usd7d, exact.usdToday, exact.perMergedPr7d], [12, 3, 6]);
    assert.deepEqual([flat.listUsd7d, flat.listUsdToday, flat.perMergedPr7d], [20, 7, 10]);
    assert(flat.recordedPlanName);
    assert.deepEqual(cost.proxyAndRangeEstimates, expectedHeldEstimates);
  });
}

test("today's failed refresh marks recent cached spend stale alongside fresh weekly spend", async (t) => {
  let clock = Date.parse(now);
  const store = PlatformStore.open(":memory:", { now: () => new Date(clock) });
  t.after(() => store.close());
  store.upsertGitHubMergedPrs([{ repository: "example-org/example-app", number: 1, mergedAt: sourceTime }]);
  const lane = store.createLane({ slug: "release", name: "Release" });
  store.setGoal({ laneId: lane.id, statement: "Ship an update", metricName: "updates", metricTarget: 1 });
  store.completeGoal(lane.id);
  const directory = mkdtempSync(join(tmpdir(), "ostrom-health-spend-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { tokenFile } = semonFixtureToken(directory);
  const client = createSemonSpendClient({ baseUrl: semonFixtureUrl, tokenFile, now: () => clock, fetcher: async (url) => {
    const range = new URL(String(url)).searchParams.get("range");
    if (range === "today" && clock > Date.parse(now)) return new Response(null, { status: 503 });
    const at = new Date(clock).toISOString();
    return Response.json(range === "30d" ? semonSpendV2Fixture(at, { range })
      : controlModelSpendFixture(at)[range === "today" ? "today" : "7d"]);
  } });
  const read = async () => readControlModelHealth(store, {
    now: new Date(clock), liveSpend: await client.readBundle(),
  });
  const { costPerDeliverable: fresh } = await read();
  assert.equal(fresh.exactRealCompute.status, "live");
  clock += 60_001;
  const health = await read();
  const stale = health.costPerDeliverable;
  for (const signal of [stale, stale.exactRealCompute, stale.flatSubscriptionShadow]) {
    assert.equal(signal.status, "stale");
    assert.equal(signal.observedAt, new Date(clock).toISOString());
    assert.match(signal.gap ?? "", /^Today's live Semon spend refresh failed\. Showing a cached observation \(1m old\)/);
  }
  const { exactRealCompute: exact, flatSubscriptionShadow: flat } = stale;
  for (const key of ["exactRealCompute", "flatSubscriptionShadow"] as const) {
    const { status, gap, todayStatus, observedAt } = stale[key];
    assert.equal(todayStatus, "stale");
    assert.equal(stale[key].todayObservedAt, now);
    assert.deepEqual(stale[key], { ...fresh[key], status, gap, todayStatus, observedAt });
  }
  assert.equal(exact.weekStatus, "live");
  assert.equal(flat.weekStatus, "partial");
  assert.deepEqual([exact.usd7d, exact.usdToday, exact.perMergedPr7d, exact.perGoalDone7d], [12, 3, 12, 12]);
  assert.deepEqual([flat.listUsd7d, flat.listUsdToday, flat.perMergedPr7d, flat.perGoalDone7d], [20, 7, 20, 20]);
  assert.deepEqual(stale.proxyAndRangeEstimates, expectedHeldEstimates);
  const { unavailable } = summarizeControlModelHealth(health);
  assert(unavailable.includes("today's Semon spend stale (1m old)"));
  assert(!unavailable.some((gap) => gap.startsWith("seven-day Semon spend")));
});

test("recently fetched task and communication snapshots retain their historical observations and values", (t) => {
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  store.upsertGitHubMergedPrs([{ repository: "example-org/example-app", number: 1, mergedAt: sourceTime }]);
  const tasks = { ...semonTasksFixture(), generatedAt: staleTime };
  const comm = { ...semonCommunicationFixture(), generatedAt: now };
  comm.window.current = { from: "2026-10-29T12:00:00.000Z", through: staleTime };
  store.recordSemonAnalyticsSync([
    { endpoint: "tasks", schemaVersion: tasks.schema, asiSnapshot: null, generatedAt: tasks.generatedAt,
      fetchedAt: now, payloadJson: JSON.stringify(tasks) },
    { endpoint: "communication", schemaVersion: comm.schema, asiSnapshot: null, generatedAt: comm.generatedAt,
      fetchedAt: now, payloadJson: JSON.stringify(comm) },
  ], [], now);

  const { throughput, deliveryFlow, coordinationLoad } = readControlModelHealth(store, { now });
  for (const signal of [throughput, deliveryFlow, coordinationLoad]) {
    assert.equal(signal.status, "stale");
    assert.equal(signal.observedAt, staleTime);
    assert.match(signal.gap ?? "", /stale \(30d old\)/);
  }
  assert.equal(throughput.tasksStatus, "stale");
  assert.equal(throughput.tasksObservedAt, staleTime);
  assert.equal(throughput.prAndGoalStatus, "live");
  assert.deepEqual([throughput.completedTasks30d, throughput.mergedPrs7d, throughput.completedGoals7d], [1, 1, 0]);
  assert.equal(deliveryFlow.taskTurnaroundMedianMin, 20);
  assert.equal(deliveryFlow.workerActiveMedianMin, 12.5);
  assert.equal(coordinationLoad.taggedMessages7d, 2);
  assert.equal(coordinationLoad.messagesToChief7d, 2);
  assert.equal(coordinationLoad.messagesPerMergedPr7d, 2);
  assert.equal(coordinationLoad.meanPickupMinutes, 1);
  assert.equal(coordinationLoad.queueBacklogCount, 1);
  assert.equal(coordinationLoad.oldestQueueAgeMinutes, 5);
});

test("stale host alerts retain their count and observation timestamp", (t) => {
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  const observedAt = "2026-12-05T09:59:59.000Z";
  const hostMetrics: HostMetricsReadout = {
    observedAt, hostsAvailable: false, hosts: [], alertsAvailable: true, threadContexts: [],
    semonMaterializeDaemon: null,
    alerts: [{ name: "HostDiskWarning", host: "alpha", severity: "warning", summary: null, startsAt: observedAt }],
  };
  const { quality } = readControlModelHealth(store, { now, hostMetrics });
  for (const signal of [quality, quality.incidents]) {
    assert.equal(signal.status, "stale");
    assert.equal(signal.observedAt, observedAt);
    assert.match(signal.gap ?? "", /host alert feed is stale \(2h old\)/);
  }
  assert.equal(quality.incidents.activeHostAlerts, 1);
});

test("observation age uses whole minutes, hours, and days at their boundaries", () => {
  assert.equal(formatObservationAge(null, now), "unobserved");
  assert.equal(formatObservationAge("2026-12-05T11:59:01.000Z", now), "just now");
  assert.equal(formatObservationAge("2026-12-05T11:59:00.000Z", now), "1m old");
  assert.equal(formatObservationAge(sourceTime, now), "1h old");
  assert.equal(formatObservationAge("2026-12-03T12:00:01.000Z", now), "47h old");
  assert.equal(formatObservationAge("2026-12-03T12:00:00.000Z", new Date(now)), "2d old");
});
