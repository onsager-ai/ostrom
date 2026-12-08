import assert from "node:assert/strict";
import { test } from "node:test";

import { evaluatePolicyAndHealth, isChiefPmTriageAlert, isLaneManagerAlert, isOwnerPageAlert, laneForRepositoryName } from "./policy-observer.ts";
import { PlatformStore } from "./store.ts";
import type { RunStatus } from "./types.ts";

const now = "2026-11-27T13:00:00.000Z";

test("maps the marvinzhang.dev repository to the Kirzner lane", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const kirzner = store.createLane({ slug: "kirzner", name: "Kirzner" });
  const lanes = new Map([["kirzner", kirzner]]);
  assert.equal(laneForRepositoryName("marvinzhang.dev", lanes), undefined);
  assert.equal(laneForRepositoryName("marvinzhang.dev", lanes, { kirzner: ["marvinzhang.dev"] }), kirzner);
});

test("goal drift is always chief PM triage and never an owner page", () => {
  const event = { ruleCode: "goal_drift", detail: null };
  assert.equal(isChiefPmTriageAlert(event), true);
  assert.equal(isOwnerPageAlert(event), false);
});

test("flags exceeded open goals after grace and resolves them when completed or below target", (t) => {
  let clock = "2026-11-27T12:00:00.000Z";
  const store = PlatformStore.open(":memory:", { now: () => clock });
  t.after(() => store.close());
  const lane = store.createLane({ slug: "goal-flags", name: "Goal Flags" });
  const input = { laneId: lane.id, statement: "Ship", metricName: "items", metricCurrent: 2, metricTarget: 2 };
  const goal = store.setGoal(input);
  assert.equal(evaluatePolicyAndHealth(store, { now: clock }).events.some(({ ruleCode }) => ruleCode === "goal_exceeded_unclosed"), false);
  clock = "2026-11-28T12:00:00.000Z";
  let result = evaluatePolicyAndHealth(store, { now: clock });
  const event = result.events.find(({ ruleCode }) => ruleCode === "goal_exceeded_unclosed");
  assert.equal(event?.summary, "Goal Flags: goal reached target (2/2) but remains open after 24h");
  assert.equal(isChiefPmTriageAlert(event!), true);
  assert.equal(isOwnerPageAlert(event!), false);
  assert.equal(store.hasOpenPolicyEvent("goal_exceeded_unclosed", `goal-exceeded:${lane.id}:${goal.id}`), true);
  store.completeGoal(lane.id);
  assert.equal(store.hasOpenPolicyEvent("goal_exceeded_unclosed", `goal-exceeded:${lane.id}:${goal.id}`), false);
  const replacement = store.setGoal({ ...input, weekStart: "2026-11-23", metricCurrent: 2 });
  clock = "2026-11-29T12:00:00.000Z";
  result = evaluatePolicyAndHealth(store, { now: clock });
  const open = result.events.find(({ ruleCode }) => ruleCode === "goal_exceeded_unclosed");
  assert(open);
  store.setGoal({ ...input, weekStart: "2026-11-23", metricCurrent: 1 });
  evaluatePolicyAndHealth(store, { now: clock });
  assert.equal(store.hasOpenPolicyEvent("goal_exceeded_unclosed", `goal-exceeded:${lane.id}:${replacement.id}`), false);
});

test("scopes duplicate open goal alerts to the same lane and week", (t) => {
  let clock = now;
  const store = PlatformStore.open(":memory:", { now: () => clock });
  t.after(() => store.close());
  const lane = store.createLane({ slug: "duplicate", name: "Duplicate" });
  const goalInput = { laneId: lane.id, statement: "Ship", metricName: "items", metricTarget: 2 };
  store.setGoal({ ...goalInput, weekStart: "2026-11-23" });
  store.setGoal({ ...goalInput, weekStart: "2026-11-30" });
  assert.equal(evaluatePolicyAndHealth(store, { now: clock }).events.some(({ ruleCode }) => ruleCode === "goal_duplicate_open"), false);

  const listGoals = store.listGoals.bind(store);
  const currentWeekGoal = listGoals(lane.id).find((goal) => goal.weekStart === "2026-11-23");
  assert(currentWeekGoal);
  store.listGoals = (laneId) => {
    const goals = listGoals(laneId);
    return [...goals, { ...currentWeekGoal, id: `${currentWeekGoal.id}-duplicate` }];
  };
  const duplicateKey = `goal-duplicate:${lane.id}:2026-11-23`;
  let event = evaluatePolicyAndHealth(store, { now: clock }).events.find(({ ruleCode }) => ruleCode === "goal_duplicate_open");
  assert.equal(event?.summary, "Duplicate: 2 open goals for week 2026-11-23");
  assert.deepEqual(event?.detail, { laneSlug: "duplicate", weekStart: "2026-11-23",
    openGoalIds: [currentWeekGoal.id, `${currentWeekGoal.id}-duplicate`],
    openCount: 2, routeTo: "chief_pm", ownerPage: false });
  assert.equal(isChiefPmTriageAlert(event!), true);
  assert.equal(isOwnerPageAlert(event!), false);
  store.listGoals = listGoals;
  evaluatePolicyAndHealth(store, { now: clock });
  assert.equal(store.hasOpenPolicyEvent("goal_duplicate_open", duplicateKey), false);
});

test("keeps only the trailing failure streak open", () => {
  const store = PlatformStore.open(":memory:", { now: () => now });
  try {
    const agent = store.upsertAgent({
      id: "worker", label: "Worker", role: "worker", connectorKind: "t3", hostId: "east",
      externalRef: "environment/thread", status: "idle",
    });
    const record = (id: string, minute: number, status: "failed" | "completed") => {
      const startedAt = new Date(Date.parse("2026-11-27T12:00:00.000Z") + minute * 60_000).toISOString();
      store.upsertRun({ id, agentId: agent.id, connectorKind: agent.connectorKind, hostId: agent.hostId,
        externalRunRef: id, status, startedAt });
    };

    record("f1", 1, "failed");
    record("f2", 2, "failed");
    record("f3", 3, "failed");
    const first = evaluatePolicyAndHealth(store, { now });
    assert.deepEqual(first.events.map((event) => event.detail), [{ agentId: agent.id, runIds: ["f1", "f2"] }]);
    assert.equal(store.listOpenPolicyEvents().length, 1);
    assert(store.hasOpenPolicyEvent("two_failure_stop", "streak:worker:f2"));
    assert.deepEqual(evaluatePolicyAndHealth(store, { now }).events, []);
    const [firstFriction] = store.listFriction({ status: "open" });
    assert(firstFriction);
    assert.equal(firstFriction.kind, "policy_break");
    assert.equal(firstFriction.summary, "Worker failed two consecutive runs");

    record("completed", 4, "completed");
    assert.deepEqual(evaluatePolicyAndHealth(store, { now }).policyAlerts, []);
    assert(!store.hasOpenPolicyEvent("two_failure_stop", "streak:worker:f2"));
    assert.deepEqual(store.listFriction({ status: "open" }), []);
    assert.deepEqual(store.listFriction({ status: "kept" }), [{ ...firstFriction, status: "kept" }]);

    record("f4", 5, "failed");
    record("f5", 6, "failed");
    const second = evaluatePolicyAndHealth(store, { now });
    assert.deepEqual(second.events.map((event) => event.detail), [{ agentId: agent.id, runIds: ["f4", "f5"] }]);
    assert.equal(store.listOpenPolicyEvents().length, 1);
    assert(store.hasOpenPolicyEvent("two_failure_stop", "streak:worker:f5"));
    assert.deepEqual(evaluatePolicyAndHealth(store, { now }).events, []);
    const [secondFriction] = store.listFriction({ status: "open" });
    assert(secondFriction);
    assert.notEqual(secondFriction.id, firstFriction.id);
    assert.equal(store.listFriction({ status: "open" }).length, 1);
  } finally {
    store.close();
  }
});

test("parked agents do not create failure alerts and existing alerts resolve when an agent is parked", (t) => {
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  const paused = store.createLane({ slug: "paused-sentinel", name: "Sentinel", status: "paused" });
  const parked = store.upsertAgent({ id: "parked", label: "Semon PM (parked 2026-11-30)", role: "manager",
    connectorKind: "t3", hostId: "east", externalRef: "environment/parked", status: "idle" });
  const pausedAgent = store.upsertAgent({ id: "paused-agent", label: "Sentinel PM", role: "manager", laneId: paused.id,
    connectorKind: "t3", hostId: "east", externalRef: "environment/paused", status: "idle" });
  const record = (agentId: string, id: string, minute: number) => {
    const startedAt = new Date(Date.parse("2026-11-27T12:00:00.000Z") + minute * 60_000).toISOString();
    store.upsertRun({ id, agentId, connectorKind: "t3", hostId: "east", externalRunRef: id, status: "failed", startedAt });
  };
  record(parked.id, "parked-f1", 1);
  record(parked.id, "parked-f2", 2);
  record(pausedAgent.id, "paused-f1", 3);
  record(pausedAgent.id, "paused-f2", 4);
  assert.deepEqual(evaluatePolicyAndHealth(store, { now }).policyAlerts, []);

  const active = store.upsertAgent({ id: "active", label: "Sentinel PM", role: "manager", connectorKind: "t3",
    hostId: "east", externalRef: "environment/active", status: "idle" });
  record(active.id, "active-f1", 5);
  record(active.id, "active-f2", 6);
  assert.equal(evaluatePolicyAndHealth(store, { now }).policyAlerts.length, 1);
  store.upsertAgent({ ...active, label: "Sentinel PM (parked 2026-11-30)" });
  store.recordDedupedPolicyEvent({ ruleCode: "host_limits", laneId: null, summary: "Existing parked-agent alert",
    detail: { agentId: active.id } }, "fixture:parked", now);
  assert(store.hasOpenPolicyEvent("host_limits", "fixture:parked"));
  assert.deepEqual(evaluatePolicyAndHealth(store, { now }).policyAlerts, []);
  assert(!store.hasOpenPolicyEvent("host_limits", "fixture:parked"));
});

test("alerts once for stale open goals and resolves when progress or lane status changes", (t) => {
  let clock = "2026-11-26T12:00:00.000Z";
  const store = PlatformStore.open(":memory:", { now: () => clock });
  t.after(() => store.close());
  const lane = (id: string, status: "active" | "paused" | "archived" = "active") =>
    store.createLane({ id, slug: id, name: `${id} lane`, status, priorityRank: 1 });
  const active = lane("stale");
  const paused = lane("paused", "paused");
  const archived = lane("archived", "archived");
  const pauseMe = lane("pause-me");
  const recent = lane("recent");
  const met = lane("met");
  const goal = (laneId: string, id: string, metricCurrent: number | null = 0) => store.setGoal({
    id, laneId, statement: "Make progress", metricName: "items", metricCurrent, metricTarget: 2,
  });
  const staleGoal = goal(active.id, "stale-goal");
  goal(paused.id, "paused-goal");
  goal(archived.id, "archived-goal");
  goal(pauseMe.id, "pause-me-goal");
  clock = "2026-11-26T13:00:00.000Z";
  goal(recent.id, "recent-goal");
  goal(met.id, "met-goal", 2);

  clock = "2026-11-27T11:59:59.000Z";
  assert.deepEqual(evaluatePolicyAndHealth(store, { now: clock }).events, []);
  clock = "2026-11-27T12:00:00.000Z";
  const exactlyStale = evaluatePolicyAndHealth(store, { now: clock });
  assert.deepEqual(exactlyStale.events.map(({ laneId, ruleCode }) => [laneId, ruleCode]).sort(), [
    [active.id, "goal_stale"], [pauseMe.id, "goal_stale"],
  ].sort());
  const staleEvent = exactlyStale.events.find(({ laneId }) => laneId === active.id);
  assert.equal(staleEvent?.summary, "stale lane: no recorded goal update for 24h");
  assert.deepEqual(staleEvent?.detail, {
    laneSlug: "stale", goalId: "stale-goal", updatedAt: "2026-11-26T12:00:00.000Z", staleHours: 24,
    routeTo: "chief_pm", ownerPage: false,
  });
  assert.equal(isChiefPmTriageAlert(staleEvent!), true);
  assert.equal(isChiefPmTriageAlert({ ruleCode: "two_failure_stop", detail: null }), false);
  assert.equal(isChiefPmTriageAlert({ ruleCode: "two_failure_stop", detail: {} }), false);
  assert.equal(isChiefPmTriageAlert({ ruleCode: "other", detail: { routeTo: "chief_pm" } }), true);
  assert.equal(isChiefPmTriageAlert({ ruleCode: "other", detail: { ownerPage: false } }), false);
  assert.equal(isLaneManagerAlert({ ruleCode: "pr_green_ci", detail: null }), true);
  assert.equal(isOwnerPageAlert({ ruleCode: "pr_green_ci", detail: null }), false);
  assert.equal(isOwnerPageAlert({ ruleCode: "two_failure_stop", detail: {} }), true);
  assert.equal(isOwnerPageAlert({ ruleCode: "other", detail: { ownerPage: false } }), false);
  assert.deepEqual(evaluatePolicyAndHealth(store, { now: clock }).events, []);
  assert.equal(store.listOpenPolicyEvents().filter(({ ruleCode }) => ruleCode === "goal_stale").length, 2);

  clock = "2026-11-27T12:30:00.000Z";
  store.setGoal({ id: staleGoal.id, laneId: active.id, statement: "Make progress", metricName: "items",
    metricCurrent: 1, metricTarget: 2 });
  assert.equal(evaluatePolicyAndHealth(store, { now: clock }).policyAlerts.some(({ laneId, ruleCode }) =>
    ruleCode === "goal_stale" && laneId === active.id), false);

  assert.equal(evaluatePolicyAndHealth(store, { now: clock }).policyAlerts.filter(({ ruleCode }) => ruleCode === "goal_stale").length, 1);
  store.updateLane(pauseMe.slug, { status: "paused" });
  assert.equal(evaluatePolicyAndHealth(store, { now: clock }).policyAlerts.some(({ ruleCode }) => ruleCode === "goal_stale"), false);
});

test("completing a stale goal resolves its alert and a same-week replacement gets 24 hours", (t) => {
  let clock = "2026-11-23T12:00:00.000Z";
  const store = PlatformStore.open(":memory:", { now: () => clock });
  t.after(() => store.close());
  const lane = store.createLane({ slug: "releases", name: "Releases" });
  const input = { laneId: lane.id, statement: "Ship the release", metricName: "Releases", metricCurrent: 0,
    metricTarget: 1, weekStart: "2026-11-23" };
  const original = store.setGoal(input);
  const observe = () => evaluatePolicyAndHealth(store, { now: clock }).policyAlerts;
  const goalKey = (id: string) => `goal:${lane.id}:${id}`;

  clock = "2026-11-24T12:00:00.000Z";
  assert.equal(observe().length, 1);
  assert(store.hasOpenPolicyEvent("goal_stale", goalKey(original.id)));
  store.completeGoal(lane.id);
  assert(!store.hasOpenPolicyEvent("goal_stale", goalKey(original.id)));
  assert.deepEqual(observe(), []);
  assert.equal(store.listPolicyEvents({ ruleCode: "goal_stale" }).length, 1);

  clock = "2026-11-25T12:00:00.000Z";
  assert.deepEqual(observe(), []);
  const replacement = store.setGoal({ ...input, statement: "Ship the next release" });
  assert.deepEqual(observe(), []);
  clock = "2026-11-26T11:59:59.000Z";
  assert.deepEqual(observe(), []);
  clock = "2026-11-26T12:00:00.000Z";
  assert.equal(observe().length, 1);
  assert(store.hasOpenPolicyEvent("goal_stale", goalKey(replacement.id)));
  assert(!store.hasOpenPolicyEvent("goal_stale", goalKey(original.id)));
});

test("keeps repeated failures on live runs and the latest settled run", (t) => {
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  const agent = store.upsertAgent({ id: "worker", label: "Worker", role: "worker", connectorKind: "t3",
    hostId: "east", externalRef: "environment/thread", status: "active" });
  const record = (id: string, minute: number, status: RunStatus, failureCount: number) => {
    const startedAt = `2026-11-27T12:0${minute}:00.000Z`;
    store.upsertRun({ id, agentId: agent.id, connectorKind: agent.connectorKind, hostId: agent.hostId,
      externalRunRef: id, status, startedAt, failureCount });
  };
  const openRunAlerts = () => evaluatePolicyAndHealth(store, { now }).policyAlerts.map((alert) => alert.summary).sort();

  record("older", 1, "failed", 2);
  assert.deepEqual(openRunAlerts(), ["Run older recorded 2 failures"]);
  record("latest", 2, "completed", 2);
  record("live", 3, "running", 2);
  assert.deepEqual(openRunAlerts(), ["Run latest recorded 2 failures", "Run live recorded 2 failures"]);
  record("recovered", 4, "completed", 0);
  assert.deepEqual(openRunAlerts(), ["Run live recorded 2 failures"]);
  record("live", 3, "completed", 2);
  assert.deepEqual(openRunAlerts(), []);
});

test("GitHub draft state overrides linked T3 metadata and clears PR alerts", (t) => {
  let clock = now;
  const store = PlatformStore.open(":memory:", { now: () => clock });
  t.after(() => store.close());
  const hostId = "east";
  const repository = "org/repo";
  const number = 42;
  const lane = store.createLane({ slug: "repo", name: "Repo lane" });
  store.reconcileT3Host({ hostId, label: "East", mcpUrl: "https://t3.example/mcp", originNamespace: null,
    connectionState: "connected" }, [{
    threadId: "thread", runs: [], agent: { id: "manager", label: "Manager", role: "manager", connectorKind: "t3",
      hostId, externalRef: "environment/thread", status: "idle" },
    prs: [{ hostId, threadId: "thread", prHost: "github.com", repository, number,
      url: "https://github.com/org/repo/pull/42", source: "manual", state: "open", watching: true, title: null,
      headBranch: null, baseBranch: null, isDraft: false }],
  }], { observedAt: now });
  const record = (isDraft: boolean, head = "a", rollupState: "failure" | "pending" | "error" = "failure") => store.recordGitHubPrCheck(repository, number, {
    isDraft, headSha: head.repeat(40), rollupState, totalChecks: 1, failedChecks: 1,
  });
  const openRules = () => evaluatePolicyAndHealth(store, { now: clock }).policyAlerts.map((alert) => alert.ruleCode).sort();

  record(true);
  assert.deepEqual(openRules(), []);
  record(false);
  assert.deepEqual(openRules(), ["pr_green_ci"]);
  assert.equal(store.listOpenPolicyEvents()[0]?.summary, "Repo lane · org/repo#42: 1/1 checks failed");
  assert.equal(store.listOpenPolicyEvents()[0]?.laneId, lane.id);
  assert.equal((store.listOpenPolicyEvents()[0]?.detail as { laneSlug?: string }).laneSlug, "repo");
  record(false, "b");
  assert.deepEqual(openRules(), ["two_failure_stop"]);
  assert.equal(store.listOpenPolicyEvents()[0]?.summary,
    "Repo lane · org/repo#42: 1/1 checks failed (2 consecutive heads)");
  const twoFailureAlert = store.listOpenPolicyEvents()[0]!;
  const frictionCount = store.listFriction({ status: "open" }).length;
  assert.equal(frictionCount, 1);

  clock = "2026-11-27T13:01:00.000Z";
  record(false, "b", "pending");
  assert.deepEqual(evaluatePolicyAndHealth(store, { now: clock }).events, []);
  assert.equal(store.listOpenPolicyEvents()[0]?.summary, twoFailureAlert.summary);
  assert.equal(store.listFriction({ status: "open" }).length, frictionCount);

  clock = "2026-11-27T13:02:00.000Z";
  record(false, "b", "error");
  assert.deepEqual(evaluatePolicyAndHealth(store, { now: clock }).events, []);
  assert.equal(store.listOpenPolicyEvents()[0]?.summary, twoFailureAlert.summary);
  assert.equal(store.listFriction({ status: "open" }).length, frictionCount);

  clock = "2026-11-27T13:03:00.000Z";
  record(false, "c");
  assert.deepEqual(evaluatePolicyAndHealth(store, { now: clock }).events, []);
  const refreshed = store.listOpenPolicyEvents()[0]!;
  assert.equal(refreshed.id, twoFailureAlert.id);
  assert.equal(refreshed.createdAt, twoFailureAlert.createdAt);
  assert.equal(store.listOpenPolicyEvents().length, 1);
  assert.equal(store.listFriction({ status: "open" }).length, frictionCount);
  assert.equal(store.listFriction({ status: "open" })[0]?.summary, refreshed.summary);

  record(true, "b");
  assert.deepEqual(openRules(), []);
  assert.deepEqual(store.listFriction({ status: "open" }), []);
  assert.equal(store.listT3ThreadPrs()[0]?.isDraft, false);
});

test("refreshes open CI alert attribution without adding friction", (t) => {
  let clock = now;
  const store = PlatformStore.open(":memory:", { now: () => clock, repoAliases: { crawlab: ["crawlab-pro"] } });
  t.after(() => store.close());
  const repository = "org/crawlab-pro";
  store.reconcileT3Host({ hostId: "east", label: "East", mcpUrl: "https://t3.example/mcp", originNamespace: null,
    connectionState: "connected" }, [{
    threadId: "thread", runs: [], agent: { id: "manager", label: "Manager", role: "manager", connectorKind: "t3",
      hostId: "east", externalRef: "environment/thread", status: "idle" },
    prs: [{ hostId: "east", threadId: "thread", prHost: "github.com", repository, number: 9,
      url: "https://github.com/org/crawlab-pro/pull/9", source: "manual", state: "open", watching: true,
      title: null, headBranch: null, baseBranch: null, isDraft: false }],
  }], { observedAt: now });
  store.recordGitHubPrCheck(repository, 9, { isDraft: false, headSha: "a".repeat(40), rollupState: "error",
    totalChecks: 0, failedChecks: 0 });
  evaluatePolicyAndHealth(store, { now: clock });
  assert.equal(store.listOpenPolicyEvents()[0]?.summary,
    "org/crawlab-pro#9: CI error: GitHub PR checks unavailable");
  const original = store.listOpenPolicyEvents()[0]!;
  assert.equal(store.listFriction({ status: "open" }).length, 0);

  const lane = store.createLane({ slug: "crawlab", name: "Crawlab" });
  clock = "2026-11-27T13:01:00.000Z";
  evaluatePolicyAndHealth(store, { now: clock });
  const alert = store.listOpenPolicyEvents()[0];
  assert.equal(alert?.laneId, lane.id);
  assert.equal(alert?.summary, "Crawlab · org/crawlab-pro#9: CI error: GitHub PR checks unavailable");
  assert.equal(alert?.id, original.id);
  assert.equal(alert?.createdAt, original.createdAt);
  assert.equal(store.listOpenPolicyEvents().length, 1);
  assert.equal((alert?.detail as { laneSlug?: string }).laneSlug, "crawlab");
  assert.equal(store.listFriction({ status: "open" }).length, 0);
});

test("resolves a recovered fetch error but holds a real CI failure through its rerun", (t) => {
  let clock = now;
  const store = PlatformStore.open(":memory:", { now: () => clock });
  t.after(() => store.close());
  const repository = "org/repo";
  store.reconcileT3Host({ hostId: "east", label: "East", mcpUrl: "https://t3.example/mcp", originNamespace: null,
    connectionState: "connected" }, [{
    threadId: "thread", runs: [], agent: { id: "manager", label: "Manager", role: "manager", connectorKind: "t3",
      hostId: "east", externalRef: "environment/thread", status: "idle" },
    prs: [{ hostId: "east", threadId: "thread", prHost: "github.com", repository, number: 8,
      url: "https://github.com/org/repo/pull/8", source: "manual", state: "open", watching: true,
      title: null, headBranch: null, baseBranch: null, isDraft: false }],
  }], { observedAt: now });
  const record = (rollupState: "error" | "pending" | "failure" | "success", failedChecks: number, totalChecks: number) =>
    store.recordGitHubPrCheck(repository, 8, { isDraft: false, headSha: "a".repeat(40), rollupState, totalChecks, failedChecks });
  const evaluate = () => evaluatePolicyAndHealth(store, { now: clock });

  record("error", 0, 0);
  assert.deepEqual(evaluate().events.map(({ ruleCode }) => ruleCode), ["pr_green_ci"]);
  const fetchAlert = store.listOpenPolicyEvents()[0]!;
  assert.equal((fetchAlert.detail as { lastError?: string }).lastError, "GitHub PR checks unavailable");
  record("pending", 0, 0);
  assert.equal(store.listGitHubPrChecks()[0]?.lastError, null);
  assert.equal(store.listGitHubPrChecks()[0]?.consecutiveFailures, 0);
  assert.deepEqual(evaluate().policyAlerts, []);
  assert.equal(store.listOpenPolicyEvents().length, 0);

  clock = "2026-11-27T13:01:00.000Z";
  record("failure", 1, 1);
  assert.deepEqual(evaluate().events.map(({ ruleCode }) => ruleCode), ["pr_green_ci"]);
  const ciAlert = store.listOpenPolicyEvents()[0]!;
  assert.equal((ciAlert.detail as { ownerPage?: boolean; routeTo?: string }).ownerPage, false);
  assert.equal((ciAlert.detail as { ownerPage?: boolean; routeTo?: string }).routeTo, "lane_manager");
  record("pending", 0, 1);
  assert.equal(store.listGitHubPrChecks()[0]?.consecutiveFailures, 1);
  assert.deepEqual(evaluate().policyAlerts.map(({ ruleCode }) => ruleCode), ["pr_green_ci"]);
  record("success", 0, 1);
  assert.deepEqual(evaluate().policyAlerts, []);
  assert.equal(store.listOpenPolicyEvents().length, 0);
});

test("attributes PR alerts through the linked thread's lane owner", (t) => {
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  const agent = store.upsertAgent({ id: "owner", label: "Owner", role: "manager", connectorKind: "t3",
    hostId: "east", externalRef: "environment/nested-thread", status: "idle" });
  const lane = store.createLane({ slug: "the-lane", name: "The lane", ownerAgentId: agent.id });
  const repository = "org/unmatched-repository";
  store.reconcileT3Host({ hostId: "east", label: "East", mcpUrl: "https://t3.example/mcp", originNamespace: null,
    connectionState: "connected" }, [{
    threadId: "nested-thread", runs: [], agent,
    prs: [{ hostId: "east", threadId: "nested-thread", prHost: "GitHub.com", repository, number: 10,
      url: "https://github.com/org/unmatched-repository/pull/10", source: "manual", state: "open", watching: true,
      title: null, headBranch: null, baseBranch: null, isDraft: false }],
  }], { observedAt: now });
  store.recordGitHubPrCheck(repository, 10, { isDraft: false, headSha: "a".repeat(40), rollupState: "failure",
    totalChecks: 1, failedChecks: 1 });

  const alert = evaluatePolicyAndHealth(store, { now }).events[0];
  assert.equal(alert?.laneId, lane.id);
  assert.equal(alert?.summary, "The lane · org/unmatched-repository#10: 1/1 checks failed");
  assert.equal((alert?.detail as { laneSlug?: string }).laneSlug, "the-lane");
});
