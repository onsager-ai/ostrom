import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { controlModelSpendFixture, expectedHeldEstimates } from "./control-model-health.fixture.ts";
import { readControlModelHealth } from "./control-model-health.ts";
import { evaluateControlModelRules } from "./control-model-rules.ts";
import { PlatformStore } from "./store.ts";
import { controlModelRuleIds, type RuleId } from "./types.ts";

const now = "2026-12-05T12:00:00.000Z";
const old = "2026-12-05T11:29:00.000Z";

function snapshot(t: TestContext) {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  return readControlModelHealth(store, { now, liveSpend: controlModelSpendFixture(now) });
}

function rule(health: ReturnType<typeof snapshot>, ruleId: RuleId,
  options?: Parameters<typeof evaluateControlModelRules>[1]) {
  return evaluateControlModelRules(health, options).find((item) => item.ruleId === ruleId)!;
}

test("unavailable signals hold their rules and the readout stays shadow-only", (t) => {
  const health = snapshot(t);
  const exact = health.costPerDeliverable.exactRealCompute;
  exact.status = "missing";
  assert.deepEqual(evaluateControlModelRules(health).map(({ ruleId, action, windowsConfirmed }) =>
    [ruleId, action, windowsConfirmed]), controlModelRuleIds.map((id) => [id, id === "R1" ? "no_change" : "hold", 0]));
  assert.deepEqual(rule(health, "R2").missingInputs, ["coordination_communication_feed", "chief_p90_queue_wait"]);
  assert.deepEqual(rule(health, "R3", { exactDailyVs7dRatio: 10 }).missingInputs, ["exact_real_compute_spend"]);
  assert.deepEqual(rule(health, "R4").missingInputs, ["worker_retry_rate", "rework_cost_join", "verification_first_pass"]);
  assert.deepEqual(rule(health, "R5").missingInputs, ["worker_retry_rate", "rework_cost_join"]);
  assert.deepEqual(rule(health, "R6").missingInputs, [
    "chief_p90_queue_wait", "verification_first_pass", "per_agent_identity", "host_utilization", "exact_real_compute_spend", "hub_share_trend",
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

test("R6 requires every gate to be observed, current and beyond its deadband", (t) => {
  const health = snapshot(t);
  const overrides = {
    p90QueueWaitMin: 53, hostUtilizationPct: 67, firstPassAcceptance: 0.605, perAgentIdentity: true, hubShareFlatOrFalling: true,
  };
  const options = { overrides, exactDailyVs7dRatio: 1.07 };
  assert.equal(rule(health, "R6", options).action, "warn");
  assert.equal(rule(health, "R6", { ...options, exactDailyVs7dRatio: 1.08 }).action, "no_change");
  for (const blocked of [
    { p90QueueWaitMin: 54 }, { hostUtilizationPct: 67.5 }, { firstPassAcceptance: 0.604 }, { hubShareFlatOrFalling: false },
  ]) {
    assert.equal(rule(health, "R6", { ...options, overrides: { ...overrides, ...blocked } }).action, "no_change");
  }
  assert.deepEqual(rule(health, "R6", { ...options, overrides: { ...overrides, perAgentIdentity: false } }).missingInputs,
    ["per_agent_identity"]);
  Object.assign(health.quality.firstPassVerification, { status: "live", passRate7d: 0.7, observedAt: old });
  Object.assign(health.coordinationLoad, {
    status: "live", p90QueueWaitMinutes: 42, chiefInboundShare7d: 0.1, chiefInboundSharePrior7d: 0.2, observedAt: old,
  });
  health.costPerDeliverable.exactRealCompute.todayObservedAt = old;
  const stale = rule(health, "R6", { overrides: { hostUtilizationPct: 50, perAgentIdentity: true } });
  assert.equal(stale.action, "hold");
  assert.deepEqual(stale.missingInputs, ["chief_p90_queue_wait", "verification_first_pass", "exact_real_compute_spend", "hub_share_trend"]);
});

test("R2–R6 warn in the first window, recommend in the second and reset after a hold", (t) => {
  const health = snapshot(t);
  Object.assign(health.coordinationLoad, { status: "partial", routineDirectShare7d: 0.4 });
  health.quality.rework.twoFailureStops7d = 1;
  const options = { exactDailyVs7dRatio: 1, overrides: {
    workerRetryRate: 0, reworkCostJoined: true, firstPassAcceptance: 0.8, firstPassSampleSize: 30, unitCost: 12, unitCostTarget: 10,
    p90QueueWaitMin: 10, hostUtilizationPct: 50, perAgentIdentity: true, hubShareFlatOrFalling: true,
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
