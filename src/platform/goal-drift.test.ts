import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildGoalDriftSnapshot, parseGoalDriftVerdicts, runGoalDriftAudit } from "./goal-drift.ts";
import { PlatformStore } from "./store.ts";

function fixture(t: import("node:test").TestContext) {
  const store = PlatformStore.open(":memory:", {
    now: () => "2026-12-04T00:30:00.000Z", repoAliases: { sample: ["sample-app"] },
  });
  t.after(() => store.close());
  const lane = store.createLane({ slug: "sample", name: "Sample" });
  const goal = store.setGoal({ laneId: lane.id, statement: "Ship work", metricName: "PRs", metricCurrent: 1,
    metricTarget: 3, metricSource: "github:merged_prs:team/sample", weekStart: "2026-11-30", weeklyPlan: { nextStep: "Review" } });
  store.upsertGitHubMergedPrs([{ repository: "team/sample", number: 4, mergedAt: "2026-12-03T00:00:00Z" }]);
  return { store, lane, goal };
}

test("snapshot includes open goals with measured values and excludes parked, inactive, and completed goals", (t) => {
  const { store, lane, goal } = fixture(t);
  const paused = store.createLane({ slug: "paused", name: "Paused", status: "paused" });
  store.setGoal({ laneId: paused.id, statement: "No", metricName: "x", metricTarget: 1 });
  const parked = store.createLane({ slug: "parked", name: "Parked lane" });
  store.setGoal({ laneId: parked.id, statement: "No", metricName: "x", metricTarget: 1 });
  store.completeGoal(lane.id);
  const result = buildGoalDriftSnapshot(store, { now: "2026-12-04T00:00:00Z" });
  assert.deepEqual(result.goals, []);
  const open = store.setGoal({ laneId: lane.id, statement: "Ship work", metricName: "PRs", metricCurrent: 1,
    metricTarget: 3, metricSource: "github:merged_prs:team/sample", weekStart: "2026-12-01" });
  store.upsertGitHubMergedPrs([{ repository: "team/sample-app", number: 5, mergedAt: "2026-12-03T01:00:00Z" }]);
  const snapshot = buildGoalDriftSnapshot(store, { now: "2026-12-04T00:00:00Z" }).goals[0]!;
  assert.equal(snapshot.goalId, open.id);
  assert.equal(snapshot.measuredMetric?.value, 1);
  assert.equal(snapshot.measuredGap, 0);
  assert.deepEqual(snapshot.recentMergedPrs.map(({ number }) => number), [5, 4]);
  assert.equal(snapshot.laneSlug, "sample");
});

test("strict verdict parser rejects unknown targets, invalid enums, empty evidence and malformed JSON", () => {
  const targets = new Map([["sample", new Set(["goal-1"])]]);
  const base = { laneSlug: "sample", goalId: "goal-1", verdict: "drifted", confidence: "medium", evidence: ["Measured 1"], suggestedFix: "Review" };
  assert.throws(() => parseGoalDriftVerdicts("no", targets), /malformed JSON/);
  for (const change of [{ goalId: "fake" }, { verdict: "maybe" }, { confidence: "certain" }, { evidence: [] }]) {
    assert.throws(() => parseGoalDriftVerdicts(JSON.stringify([{ ...base, ...change }]), targets));
  }
  assert.throws(() => parseGoalDriftVerdicts("{}", targets), /must be an array/);
  assert.throws(() => parseGoalDriftVerdicts(JSON.stringify([base, base]), targets), /duplicates a target/);
});

test("dry run does not fetch or record; mocked judge writes chief PM observation and aligned resolves it", async (t) => {
  const { store, lane, goal } = fixture(t);
  let calls = 0;
  const fetcher = async (_url: string | URL | Request, init?: RequestInit) => {
    calls++;
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, "test-model");
    return Response.json({ choices: [{ message: { content: JSON.stringify([{ laneSlug: "sample", goalId: goal.id,
      verdict: "drifted", confidence: "medium", evidence: ["Measured 1 vs target 3"], suggestedFix: "Replan" }]) } }] });
  };
  const dry = await runGoalDriftAudit(store, { dryRun: true, fetcher });
  assert.equal(dry.recorded.length, 0);
  assert.equal(calls, 0);
  const dir = mkdtempSync(join(tmpdir(), "goal-drift-"));
  const config = join(dir, "judge.json");
  writeFileSync(config, JSON.stringify({ provider: "openai", apiKey: "test", model: "test-model" }), { mode: 0o600 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const before = store.listGoals().map((g) => ({ id: g.id, updatedAt: g.updatedAt }));
  await runGoalDriftAudit(store, { judgeConfig: config, fetcher });
  const event = store.listOpenPolicyEvents().find((item) => item.ruleCode === "goal_drift")!;
  assert.equal(event.laneId, lane.id);
  assert.equal((event.detail as Record<string, unknown>).routeTo, "chief_pm");
  assert.equal((event.detail as Record<string, unknown>).ownerPage, false);
  assert.equal(store.hasOpenPolicyEvent("goal_drift", `goal-drift:${lane.id}:${goal.id}:${goal.weekStart}`), true);
  assert.deepEqual(store.listGoals().map((g) => ({ id: g.id, updatedAt: g.updatedAt })), before);
  const highFetch = async () => Response.json({ choices: [{ message: { content: JSON.stringify([{ laneSlug: "sample", goalId: goal.id,
    verdict: "drifted", confidence: "high", evidence: ["Measured 1 vs target 3", "No recent movement"], suggestedFix: "Reset next step" }]) } }] });
  await runGoalDriftAudit(store, { judgeConfig: config, fetcher: highFetch });
  assert.equal((store.listOpenPolicyEvents().find((item) => item.ruleCode === "goal_drift")!.detail as Record<string, unknown>).confidence, "high");
  const mediumFetch = async () => Response.json({ choices: [{ message: { content: JSON.stringify([{ laneSlug: "sample", goalId: goal.id,
    verdict: "drifted", confidence: "medium", evidence: ["Measured 1 vs target 3"], suggestedFix: "Review" }]) } }] });
  await runGoalDriftAudit(store, { judgeConfig: config, fetcher: mediumFetch });
  assert.equal((store.listOpenPolicyEvents().find((item) => item.ruleCode === "goal_drift")!.detail as Record<string, unknown>).confidence, "high");
  const alignedFetch = async () => Response.json({ choices: [{ message: { content: JSON.stringify([{ laneSlug: "sample", goalId: goal.id,
    verdict: "aligned", confidence: "high", evidence: ["On track"], suggestedFix: "Continue" }]) } }] });
  await runGoalDriftAudit(store, { judgeConfig: config, fetcher: alignedFetch });
  assert.equal(store.hasOpenPolicyEvent("goal_drift", `goal-drift:${lane.id}:${goal.id}:${goal.weekStart}`), false);
});

test("empty snapshot resolves without judge config or network call", async (t) => {
  const { store, lane, goal } = fixture(t);
  const dir = mkdtempSync(join(tmpdir(), "goal-drift-"));
  const config = join(dir, "judge.json");
  writeFileSync(config, JSON.stringify({ provider: "openai", apiKey: "test", model: "test-model" }), { mode: 0o600 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const drift = async () => Response.json({ choices: [{ message: { content: JSON.stringify([{ laneSlug: "sample", goalId: goal.id,
    verdict: "drifted", confidence: "high", evidence: ["Behind"], suggestedFix: "Replan" }]) } }] });
  await runGoalDriftAudit(store, { judgeConfig: config, fetcher: drift });
  store.completeGoal(lane.id);
  let calls = 0;
  const result = await runGoalDriftAudit(store, { fetcher: async () => { calls++; throw new Error("unexpected fetch"); } });
  assert.equal(calls, 0);
  assert.equal(result.resolved, 1);
});

test("disabled goal drift rule skips the judge", async (t) => {
  const { store } = fixture(t);
  const db = (store as unknown as { db: { prepare(sql: string): { run(...values: unknown[]): unknown } } }).db;
  db.prepare("UPDATE policy_rule SET enabled = 0 WHERE code = ?").run("goal_drift");
  let calls = 0;
  const result = await runGoalDriftAudit(store, { fetcher: async () => { calls++; throw new Error("unexpected fetch"); } });
  assert.equal(calls, 0);
  assert.equal(result.recorded.length, 0);
});

test("low minConfidence is honored", async (t) => {
  const { store, goal } = fixture(t);
  const db = (store as unknown as { db: { prepare(sql: string): { run(...values: unknown[]): unknown } } }).db;
  db.prepare("UPDATE policy_rule SET params_json = ? WHERE code = ?").run('{"minConfidence":"low"}', "goal_drift");
  const dir = mkdtempSync(join(tmpdir(), "goal-drift-"));
  const config = join(dir, "judge.json");
  writeFileSync(config, JSON.stringify({ provider: "openai", apiKey: "test", model: "test-model" }), { mode: 0o600 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fetcher = async () => Response.json({ choices: [{ message: { content: JSON.stringify([{ laneSlug: "sample", goalId: goal.id,
    verdict: "drifted", confidence: "low", evidence: ["Weak signal"], suggestedFix: "Check" }]) } }] });
  const result = await runGoalDriftAudit(store, { judgeConfig: config, fetcher });
  assert.equal(result.recorded.length, 1);
});

test("anthropic response is parsed and low confidence is skipped; unsafe config is rejected", async (t) => {
  const { store, goal } = fixture(t);
  const dir = mkdtempSync(join(tmpdir(), "goal-drift-"));
  const config = join(dir, "judge.json");
  writeFileSync(config, JSON.stringify({ provider: "anthropic", apiKey: "test", model: "test-model" }), { mode: 0o600 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fetcher = async (url: string | URL | Request) => {
    assert.match(String(url), /\/messages$/);
    return Response.json({ content: [{ type: "text", text: JSON.stringify([{ laneSlug: "sample", goalId: goal.id,
      verdict: "drifted", confidence: "low", evidence: ["Weak signal"], suggestedFix: "Check" }]) }] });
  };
  await runGoalDriftAudit(store, { judgeConfig: config, fetcher });
  assert.equal(store.listOpenPolicyEvents().some((event) => event.ruleCode === "goal_drift"), false);
  chmodSync(config, 0o644);
  await assert.rejects(runGoalDriftAudit(store, { judgeConfig: config, fetcher }), /mode 0600/);
  chmodSync(config, 0o600);
  writeFileSync(config, JSON.stringify({ provider: "openai" }), { mode: 0o600 });
  await assert.rejects(runGoalDriftAudit(store, { judgeConfig: config, fetcher }), /requires provider, apiKey, and model/);
});
