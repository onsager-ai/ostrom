import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { controlModelSpendFixture, expectedHeldEstimates } from "./control-model-health.fixture.ts";
import { readControlModelHealth } from "./control-model-health.ts";
import { evaluateControlModelRules } from "./control-model-rules.ts";
import { semonFixtureToken, semonFixtureUrl } from "./semon-api.fixture.ts";
import { createSemonSpendClient } from "./semon-spend-client.ts";
import { PlatformStore } from "./store.ts";
import { controlModelRuleIds, type RuleId } from "./types.ts";

const now = "2026-12-05T12:00:00.000Z";
const old = "2026-12-05T11:29:00.000Z";

function snapshot(t: TestContext) {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const health = readControlModelHealth(store, { now, liveSpend: controlModelSpendFixture(now) });
  health.coordinationLoad.status = "partial";
  return health;
}

function rule(health: ReturnType<typeof snapshot>, ruleId: RuleId,
  options?: Parameters<typeof evaluateControlModelRules>[1]) {
  return evaluateControlModelRules(health, options).find((item) => item.ruleId === ruleId)!;
}

test("unavailable signals hold their rules and the readout stays shadow-only", (t) => {
  const health = snapshot(t);
  const exact = health.costPerDeliverable.exactRealCompute;
  exact.status = "missing";
  health.coordinationLoad.status = "missing";
  assert.deepEqual(evaluateControlModelRules(health).map(({ ruleId, action, windowsConfirmed }) =>
    [ruleId, action, windowsConfirmed]), controlModelRuleIds.map((id) => [id, id === "R1" ? "no_change" : "hold", 0]));
  assert.deepEqual(rule(health, "R2").missingInputs, ["coordination_communication_feed", "chief_p90_queue_wait"]);
  assert.deepEqual(rule(health, "R3", { exactDailyVs7dRatio: 10 }).missingInputs, ["exact_real_compute_spend"]);
  assert.deepEqual(rule(health, "R4").missingInputs, ["worker_retry_rate", "rework_cost_join", "verification_first_pass"]);
  assert.deepEqual(rule(health, "R5").missingInputs, ["worker_retry_rate", "rework_cost_join"]);
  assert.deepEqual(rule(health, "R6").missingInputs, [
    "chief_p90_queue_wait", "coordination_communication_feed", "verification_first_pass", "per_agent_identity",
    "host_utilization", "exact_real_compute_spend", "hub_share_trend", "ready_backlog_vs_slots",
  ]);
  assert.equal(health.actuationEnabled, false);
  assert.equal(health.advisory.actuationEnabled, false);
});

test("R1 uses strict safety thresholds, reports partial incident counts and bypasses confirmation", (t) => {
  const health = snapshot(t);
  const { incidents } = health.quality;
  Object.assign(incidents, { ownerActionErrorBudgetBurn7d: 0.50, hostLimitAlerts7d: 3 });
  assert.equal(rule(health, "R1").action, "no_change");
  Object.assign(incidents, { ownerActionErrorBudgetBurn7d: 0.51, hostLimitAlerts7d: 4 });
  const advisory = rule(health, "R1");
  assert.deepEqual([advisory.action, advisory.bypassConfirmation, advisory.windowsConfirmed], ["recommend", true, 1]);
  assert.match(advisory.recommendation, /Pause affected work.*Shed discretionary host load/);
  assert.equal(advisory.evidence["structuredIncidentAndRevertCounts"], "partial");
  Object.assign(incidents, { ownerActionErrorBudgetBurn7d: null, hostLimitAlerts7d: null });
  assert.deepEqual(rule(health, "R1").missingInputs, ["owner_action_slo", "host_limit_alerts"]);
  assert.equal(rule(health, "R1").action, "hold");
  incidents.hostLimitAlerts7d = 4;
  assert.match(rule(health, "R1").recommendation, /^Shed discretionary host load/);
  assert.equal(rule(health, "R1").action, "recommend");
});

test("R2 suppresses changes inside the deadband and checks either live communication signal", (t) => {
  const health = snapshot(t);
  Object.assign(health.coordinationLoad, { status: "partial", routineDirectShare7d: 0.33, messagesPerMergedPr7d: 5.5 });
  assert.equal(rule(health, "R2").action, "no_change");
  health.coordinationLoad.routineDirectShare7d = 0.331;
  assert.equal(rule(health, "R2").action, "warn");
  health.coordinationLoad.routineDirectShare7d = null;
  health.coordinationLoad.messagesPerMergedPr7d = 5.501;
  const advisory = rule(health, "R2");
  assert.equal(advisory.action, "warn");
  assert.deepEqual(advisory.missingInputs, ["chief_p90_queue_wait"]);
});

test("R2 checks the queue wait in minutes even when it is the only available signal", (t) => {
  const health = snapshot(t);
  health.coordinationLoad.status = "missing";
  assert.equal(rule(health, "R2", { overrides: { p90QueueWaitMin: 2.2 } }).action, "no_change");
  const advisory = rule(health, "R2", { overrides: { p90QueueWaitMin: 2.21 } });
  assert.equal(advisory.action, "warn");
  assert.deepEqual(advisory.missingInputs, ["coordination_communication_feed"]);

  Object.assign(health.coordinationLoad, { status: "partial", p90QueueWaitMinutes: 2.21 });
  assert.equal(rule(health, "R2").action, "warn");
  health.coordinationLoad.status = "stale";
  assert.equal(rule(health, "R2").action, "hold");
  assert.equal(rule(health, "R2", { overrides: { p90QueueWaitMin: 2.21 } }).action, "warn");
});

test("R1 ignores stale host metrics and still reacts to current local safety signals", (t) => {
  const health = snapshot(t);
  const { incidents } = health.quality;
  Object.assign(incidents, { status: "stale", activeHostAlerts: 4, ownerActionErrorBudgetBurn7d: 0.50, hostLimitAlerts7d: 3 });
  const held = rule(health, "R1");
  assert.deepEqual([held.action, held.windowsConfirmed, held.missingInputs], ["hold", 0, ["active_host_alerts"]]);
  incidents.ownerActionErrorBudgetBurn7d = 0.51;
  assert.match(rule(health, "R1").recommendation, /^Pause affected work/);
  incidents.hostLimitAlerts7d = 4;
  assert.match(rule(health, "R1").recommendation, /Shed discretionary host load/);
  assert.equal(rule(health, "R1").action, "recommend");
});

test("R3 uses exact compute alone across both thresholds, including an observed zero baseline", (t) => {
  const health = snapshot(t);
  const costs = health.costPerDeliverable;
  costs.flatSubscriptionShadow.listUsdToday = 999;
  assert.deepEqual(costs.proxyAndRangeEstimates, expectedHeldEstimates);
  assert.equal(rule(health, "R3").evidence["exactSpendRatio"], 3 / (12 / 7));
  for (const [ratio, action, text] of [
    [1.65, "no_change", "Keep current spend controls"],
    [1.651, "warn", "Hold discretionary scale-up and review model routing"],
    [3.30, "warn", "Hold discretionary scale-up and review model routing"],
    [3.301, "warn", "Send owner spend alert, check pricing coverage, and review discretionary admissions"],
  ] as const) {
    const result = rule(health, "R3", { exactDailyVs7dRatio: ratio });
    assert.deepEqual([result.action, result.recommendation], [action, text]);
  }
  costs.exactRealCompute.usd7d = 0;
  costs.exactRealCompute.usdToday = null;
  assert.equal(rule(health, "R3").action, "hold");
  costs.exactRealCompute.usdToday = 0;
  assert.equal(rule(health, "R3").action, "no_change");
  costs.exactRealCompute.usdToday = 1;
  assert.match(rule(health, "R3").recommendation, /^Send owner spend alert/);
  assert.equal(rule(health, "R3").evidence["exactSpendRatio"], null);
});

test("R4 checks verified acceptance, sample size and comparable unit cost", (t) => {
  const health = snapshot(t);
  const overrides = {
    workerRetryRate: 0.05, reworkCostJoined: true, firstPassAcceptance: 0.75, firstPassSampleSize: 30, unitCost: 11, unitCostTarget: 10,
  };
  assert.equal(rule(health, "R4", { overrides }).action, "no_change");
  overrides.unitCost = 11.01;
  assert.equal(rule(health, "R4", { overrides }).action, "warn");
  assert.equal(rule(health, "R4", { overrides: { ...overrides, firstPassSampleSize: 29 } }).action, "no_change");
  assert.equal(rule(health, "R4", { overrides: { ...overrides, firstPassAcceptance: 0.749 } }).action, "no_change");
  assert.deepEqual(rule(health, "R4", { overrides: { ...overrides, unitCostTarget: null } }).missingInputs, ["per_class_unit_cost"]);
});

test("R5 can warn about a two-failure stop without a cost join, and upshift requires evidence", (t) => {
  const health = snapshot(t);
  health.quality.rework.twoFailureStops7d = 1;
  const stop = rule(health, "R5");
  assert.deepEqual([stop.action, stop.bypassConfirmation, stop.windowsConfirmed], ["warn", false, 1]);
  assert.match(stop.recommendation, /before attempt 3/);
  health.quality.rework.twoFailureStops7d = 0;
  const overrides = {
    workerRetryRate: 0, reworkCostJoined: true, firstPassAcceptance: 0.405, firstPassSampleSize: 20, stopRate: 0.165, stopSampleSize: 20,
  };
  assert.equal(rule(health, "R5", { overrides }).action, "no_change");
  assert.equal(rule(health, "R5", { overrides: { ...overrides, firstPassAcceptance: 0.404, firstPassSampleSize: 19 } }).action, "no_change");
  assert.match(rule(health, "R5", { overrides: { ...overrides, firstPassAcceptance: 0.404 } }).recommendation, /^Upshift/);
  assert.equal(rule(health, "R5", { overrides: { ...overrides, stopRate: 0.166, stopSampleSize: 19 } }).action, "no_change");
  assert.match(rule(health, "R5", { overrides: { ...overrides, stopRate: 0.166 } }).recommendation, /^Upshift/);
});

const passingScaleInputs = {
  p90QueueWaitMin: 0.89, readyBacklog: 4, activeSlots: 3,
  hostUtilizationPct: 50, firstPassAcceptance: 0.8, perAgentIdentity: true, hubShareFlatOrFalling: true,
};

test("R6 holds for missing capacity inputs and requires ready backlog to exceed active slots", (t) => {
  const health = snapshot(t);
  const options = { exactDailyVs7dRatio: 1 };
  for (const missing of [{ readyBacklog: null }, { activeSlots: null }]) {
    const overrides = { ...passingScaleInputs, ...missing };
    const result = rule(health, "R6", { ...options, overrides });
    assert.deepEqual([result.action, result.missingInputs], ["hold", ["ready_backlog_vs_slots"]]);
    assert.equal(result.evidence["readyBacklog"], overrides.readyBacklog);
    assert.equal(result.evidence["activeSlots"], overrides.activeSlots);
  }
  for (const readyBacklog of [3, 2]) {
    assert.equal(rule(health, "R6", { ...options, overrides: { ...passingScaleInputs, readyBacklog } }).action, "no_change");
  }
  const result = rule(health, "R6", { ...options, overrides: passingScaleInputs });
  assert.deepEqual([result.action, result.evidence["readyBacklog"], result.evidence["activeSlots"]], ["warn", 4, 3]);
});

test("zero observations are valid for R6 capacity and R2 and R6 queue wait", (t) => {
  const health = snapshot(t);
  const options = { exactDailyVs7dRatio: 1 };
  assert.equal(rule(health, "R6", { ...options, overrides: { ...passingScaleInputs, readyBacklog: 0, activeSlots: 0 } }).action,
    "no_change");
  assert.equal(rule(health, "R6", { ...options, overrides: { ...passingScaleInputs, readyBacklog: 1, activeSlots: 0 } }).action,
    "warn");
  const zeroWait = { ...options, overrides: { ...passingScaleInputs, p90QueueWaitMin: 0 } };
  assert.equal(rule(health, "R6", zeroWait).action, "warn");
  const r2 = rule(health, "R2", zeroWait);
  assert.equal(r2.action, "no_change");
  assert.ok(!r2.missingInputs.includes("chief_p90_queue_wait"));
});

test("negative and non-finite observations are missing for R6 capacity and R2 and R6 queue wait", (t) => {
  const health = snapshot(t);
  const options = { exactDailyVs7dRatio: 1 };
  for (const invalid of [
    { readyBacklog: -1, activeSlots: -2 }, { readyBacklog: 0, activeSlots: -1 },
    { readyBacklog: Number.NaN, activeSlots: 1 },
  ]) {
    const result = rule(health, "R6", { ...options, overrides: { ...passingScaleInputs, ...invalid } });
    assert.deepEqual([result.action, result.missingInputs], ["hold", ["ready_backlog_vs_slots"]]);
  }
  for (const p90QueueWaitMin of [-1, Number.POSITIVE_INFINITY]) {
    const invalidWait = { ...options, overrides: { ...passingScaleInputs, p90QueueWaitMin } };
    const r6 = rule(health, "R6", invalidWait);
    assert.deepEqual([r6.action, r6.missingInputs], ["hold", ["chief_p90_queue_wait"]]);
    const r2 = rule(health, "R2", invalidWait);
    assert.equal(r2.action, "hold");
    assert.ok(r2.missingInputs.includes("chief_p90_queue_wait"));
  }
});

test("R6 requires every gate to be observed, current and beyond its deadband", (t) => {
  const health = snapshot(t);
  const overrides = { ...passingScaleInputs, hostUtilizationPct: 67, firstPassAcceptance: 0.605 };
  const options = { overrides, exactDailyVs7dRatio: 1.07 };
  assert.equal(rule(health, "R6", options).action, "warn");
  assert.equal(rule(health, "R6", { ...options, exactDailyVs7dRatio: 1.08 }).action, "no_change");
  for (const blocked of [
    { p90QueueWaitMin: 0.9 }, { p90QueueWaitMin: 53 }, { hostUtilizationPct: 67.5 },
    { firstPassAcceptance: 0.604 }, { hubShareFlatOrFalling: false },
  ]) {
    assert.equal(rule(health, "R6", { ...options, overrides: { ...overrides, ...blocked } }).action, "no_change");
  }
  assert.deepEqual(rule(health, "R6", { ...options, overrides: { ...overrides, perAgentIdentity: false } }).missingInputs,
    ["per_agent_identity"]);
  Object.assign(health.quality.firstPassVerification, { status: "live", passRate7d: 0.7, observedAt: old });
  Object.assign(health.coordinationLoad, {
    status: "live", p90QueueWaitMinutes: 0.5, chiefInboundShare7d: 0.1, chiefInboundSharePrior7d: 0.2, observedAt: old,
  });
  health.costPerDeliverable.exactRealCompute.todayObservedAt = old;
  const stale = rule(health, "R6", { overrides: { readyBacklog: 4, activeSlots: 3, hostUtilizationPct: 50, perAgentIdentity: true } });
  assert.equal(stale.action, "hold");
  assert.deepEqual(stale.missingInputs, ["chief_p90_queue_wait", "verification_first_pass", "exact_real_compute_spend", "hub_share_trend"]);
});

test("stale communication holds R2 without a queue wait and R6 with otherwise passing inputs", (t) => {
  const health = snapshot(t);
  Object.assign(health.coordinationLoad, { status: "partial", routineDirectShare7d: 0.4, observedAt: now });
  const options = { overrides: passingScaleInputs, exactDailyVs7dRatio: 1 };
  assert.equal(rule(health, "R2").action, "warn");
  assert.equal(rule(health, "R6", options).action, "warn");

  health.coordinationLoad.status = "stale";
  const r2 = rule(health, "R2");
  const r6 = rule(health, "R6", options);
  assert.deepEqual([r2.action, r2.windowsConfirmed, r2.missingInputs],
    ["hold", 0, ["coordination_communication_feed", "chief_p90_queue_wait"]]);
  assert.deepEqual([r6.action, r6.windowsConfirmed, r6.missingInputs],
    ["hold", 0, ["chief_p90_queue_wait", "coordination_communication_feed", "hub_share_trend"]]);
});

test("historical spend holds R3 and R6", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const health = readControlModelHealth(store, { now, liveSpend: controlModelSpendFixture("2026-11-05T12:00:00.000Z") });
  health.coordinationLoad.status = "partial";
  assert.equal(health.costPerDeliverable.exactRealCompute.status, "stale");
  for (const ruleId of ["R3", "R6"] as const) {
    const result = rule(health, ruleId, { overrides: passingScaleInputs, exactDailyVs7dRatio: ruleId === "R3" ? 4 : 1 });
    assert.deepEqual([result.action, result.windowsConfirmed, result.missingInputs, result.evidence["exactSpendRatio"]],
      ["hold", 0, ["exact_real_compute_spend"], null]);
  }
});

for (const failedRange of ["7d", "today"] as const) {
  test(`a failed ${failedRange} refresh holds R3 and R6 with a recent cached observation`, async (t) => {
    const store = PlatformStore.open(":memory:");
    t.after(() => store.close());
    const directory = mkdtempSync(join(tmpdir(), "ostrom-rule-spend-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const { tokenFile } = semonFixtureToken(directory);
    const reports = controlModelSpendFixture(now);
    let clock = Date.parse(now);
    let failures = 0;
    const client = createSemonSpendClient({
      baseUrl: semonFixtureUrl, tokenFile, now: () => clock, fetcher: async (url) => {
        const range = new URL(String(url)).searchParams.get("range");
        if (range === failedRange && clock > Date.parse(now)) {
          failures++;
          return new Response(null, { status: 503 });
        }
        return Response.json(range === "today" ? reports.today : reports["7d"]);
      },
    });
    const read = async () => {
      const health = readControlModelHealth(store, { now: new Date(clock), liveSpend: await client.readBundle() });
      health.coordinationLoad.status = "partial";
      return health;
    };
    const options = { overrides: passingScaleInputs };
    const fresh = await read();
    assert.equal(rule(fresh, "R3").action, "warn");
    assert.equal(rule(fresh, "R6", options).action, "no_change");
    clock += 61_000;
    const stale = await read();
    const exact = stale.costPerDeliverable.exactRealCompute;
    assert.equal(failures, 1);
    assert.deepEqual([exact.status, exact.observedAt, exact.todayObservedAt], ["stale", now, now]);
    assert.deepEqual([exact.weekStatus, exact.todayStatus], failedRange === "today" ? ["live", "stale"] : ["stale", "live"]);
    for (const ruleId of ["R3", "R6"] as const) {
      const result = rule(stale, ruleId, options);
      assert.deepEqual([result.action, result.windowsConfirmed, result.missingInputs, result.evidence["exactSpendRatio"]],
        ["hold", 0, ["exact_real_compute_spend"], null]);
    }
    exact.status = "live";
    for (const ruleId of ["R3", "R6"] as const) {
      const result = rule(stale, ruleId, { ...options, exactDailyVs7dRatio: ruleId === "R3" ? 4 : 1 });
      assert.deepEqual([result.action, result.windowsConfirmed, result.missingInputs, result.evidence["exactSpendRatio"]],
        ["hold", 0, ["exact_real_compute_spend"], null]);
    }
  });
}

test("R2–R6 warn in the first window, recommend in the second and reset after a hold", (t) => {
  const health = snapshot(t);
  Object.assign(health.coordinationLoad, { status: "partial", routineDirectShare7d: 0.4 });
  health.quality.rework.twoFailureStops7d = 1;
  const options = { exactDailyVs7dRatio: 1, overrides: {
    ...passingScaleInputs,
    workerRetryRate: 0, reworkCostJoined: true, firstPassSampleSize: 30, unitCost: 12, unitCostTarget: 10,
  } };
  for (const ruleId of ["R2", "R3", "R4", "R5", "R6"] as const) {
    const input = ruleId === "R3" ? { ...options, exactDailyVs7dRatio: 2 } : options;
    const first = rule(health, ruleId, input);
    const prior = { ...first, id: "fixture", evaluatedAt: now, windowKey: now };
    const priorByRule = new Map([[ruleId, prior]]);
    assert.deepEqual([first.action, first.windowsConfirmed, first.deadbandPct, first.confirmationWindows], ["warn", 1, 10, 2]);
    const second = rule(health, ruleId, { ...input, priorByRule });
    assert.deepEqual([second.action, second.windowsConfirmed], ["recommend", 2]);
    priorByRule.set(ruleId, { ...prior, ...second });
    assert.equal(rule(health, ruleId, { ...input, priorByRule }).windowsConfirmed, 2);
    priorByRule.set(ruleId, { ...prior, action: "hold", windowsConfirmed: 0 });
    assert.equal(rule(health, ruleId, { ...input, priorByRule }).action, "warn");
  }
});
