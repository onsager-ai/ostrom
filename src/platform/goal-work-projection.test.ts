import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { projectGoalWork, type GoalWorkProjectionInput } from "./goal-work-projection.ts";
import { PlatformStore } from "./store.ts";

const window = { since: "2026-11-30T00:00:00Z", until: "2026-12-02T00:00:00Z" };
const machine = "fixture-origin";
const dispatchKey = { machine_key: machine, delegate_id: "delegate-first" };
const initial = { machine_key: machine, child_thread_id: "thread-claude", child_run_id: "run-claude" };
const retry = { ...initial, child_run_id: "run-claude-retry" };
const orphan = { ...initial, child_run_id: "run-orphan" };

// Scalar projection witness from Semon #967 at 04d1e5bc453a88ff909305a9bc6598a3e5164de1.
// The initial run is bound by consumed spawn-1. The retry continues that run.
const localDispatch = {
  ...dispatchKey, parent_thread_id: "thread-codex", parent_run_id: "run-codex", parent_node_id: "root-codex",
  child_thread_id: "thread-claude", remote_environment_id: null, remote_thread_id: null, remote_run_id: null,
  ambiguity_reason: null, _gen: 17,
};
const remoteDispatch = {
  ...localDispatch, delegate_id: "delegate-remote", child_thread_id: null, remote_environment_id: "env-fixture",
  remote_thread_id: "thread-custom", remote_run_id: "run-custom", ambiguity_reason: "remote_origin_unmapped",
};
const lineage = {
  manifestGeneration: 20,
  dispatches: [localDispatch, remoteDispatch],
  runEdges: [
    { ...initial, delegate_id: "delegate-first", evidence: "spawn_transfer", ambiguity_reason: null, _gen: 18 },
    { ...retry, delegate_id: "delegate-first", evidence: "continuation", ambiguity_reason: null, _gen: 19 },
    { ...orphan, delegate_id: null, evidence: null, ambiguity_reason: "delegate_unmatched", _gen: 19 },
  ],
  runs: [
    { machine_key: machine, thread_id: "thread-claude", run_id: "run-claude", status: "failed",
      requested_at: "2026-11-30T23:00:00Z", _gen: 17 },
    { machine_key: machine, thread_id: "thread-claude", run_id: "run-claude-retry", status: "completed",
      requested_at: "2026-12-01T00:10:00Z", _gen: 18 },
    { machine_key: machine, thread_id: "thread-claude", run_id: "run-orphan", status: "failed",
      requested_at: "2026-12-01T00:30:00Z", _gen: 18 },
    { machine_key: machine, thread_id: "thread-custom", run_id: "run-custom", status: "cancelled",
      requested_at: "2026-12-01T02:30:00.789Z", _gen: 18 },
  ],
  verifiedOrigins: [],
} satisfies GoalWorkProjectionInput["lineage"];

function agreement(t: TestContext) {
  let now = window.since;
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  const lane = store.createLane({ slug: "fixture-catalog", name: "Fixture Catalog", ownerHost: "fixture-owner",
    ownerEnvId: "fixture-owner-env", ownerThreadId: "fixture-acceptor" });
  const decision = store.createDecision({
    laneId: lane.id, category: "weekly_plan", authority: "chief_pm", urgency: "digest",
    requestedBy: "fixture-catalog", title: "Approve the synthetic catalog goal", recommendation: "Approve the goal",
  });
  store.answerDecision(decision.id, { status: "approved", decidedBy: "fixture-approver", answer: "Approved" });
  const { id: goalId } = store.setGoal({ laneId: lane.id, weekStart: "2026-11-30", statement: "Check the catalog",
    metricName: "Accepted catalog check", metricTarget: 1, approvedDecisionId: decision.id });
  const goal = store.listGoals(lane.id).find(({ id }) => id === goalId);
  assert(goal);

  const kr = { id: "catalog", title: "Check the catalog", metricName: "Accepted catalog check", metricUnit: "checks",
    target: 1, comparison: ">=", evidenceCheckDate: "2026-12-01", evidence: "Independent acceptance checkpoint", goalId };
  const draft = { lane: lane.slug, weekStart: goal.weekStart, expectedRevisionId: null, author: "fixture-author",
    requestId: "fixture-draft", changeReason: "Initial revision", objective: "Check the catalog", keyResults: [kr] };
  const first = store.createWeeklyPlanDraft(draft);
  const planId = first.content.planId;
  now = "2026-12-01T01:00:00Z";
  const { id: checkpointId } = store.addCheckpointAsOwner("fixture-owner-env/fixture-acceptor", {
    laneSlug: lane.slug, kind: "ack", summary: "Accepted the catalog check from the retry",
  });
  const checkpoint = store.getCheckpoint(checkpointId);
  assert(checkpoint);
  const later = store.createWeeklyPlanDraft({ ...draft, expectedRevisionId: first.revisionId, requestId: "fixture-edit",
    changeReason: "Propose another check", keyResults: [{ ...kr, target: 2 }] });
  const { revision, approvedRevision, proposedRevision } = store.showWeeklyPlan(planId, first.revisionId);
  assert.equal(approvedRevision, null);
  assert.equal(proposedRevision.revisionId, later.revisionId);
  assert.equal(revision.revisionId, first.revisionId);

  const target = { goalId, planId, revisionId: revision.revisionId, digest: revision.digest, krId: kr.id };
  return {
    window, lineage, goal, revision,
    approval: { ...target, decisionId: decision.id, effective: window },
    assignment: { ...target, ...dispatchKey, effective: window, assignmentRevision: "assignment-fixture-v1" },
    acceptance: { ...target, ...retry, receiptRevision: "receipt-fixture-v1", checkpoint },
    costs: [
      { usageId: "usage-initial", incurredAt: "2026-11-30T23:05:00Z", valuationClass: "exact_metered", usd: 1.25 },
      { usageId: "usage-retry", incurredAt: "2026-12-01T00:12:00Z", valuationClass: "proxy", usd: 0.75 },
      { usageId: "usage-orphan", incurredAt: "2026-12-01T00:30:00Z", valuationClass: "exact_metered", usd: 0.25 },
    ],
    costLinks: [{ ...initial, usageId: "usage-initial" }, { ...retry, usageId: "usage-retry" },
      { ...orphan, usageId: "usage-orphan" }],
  } satisfies GoalWorkProjectionInput;
}

test("verified dispatch work joins a pinned KR, disjoint usage events and the independent receipt", (t) => {
  const input = agreement(t);
  const result = projectGoalWork(input);
  assert.equal(result.manifestGeneration, 20);
  assert.deepEqual(result.output?.dispatch, { ...dispatchKey, parent_thread_id: "thread-codex",
    parent_run_id: "run-codex", parent_node_id: "root-codex", rowGeneration: 17 });
  assert.deepEqual(result.output?.incurredAttempts, [
    { ...initial, status: "failed", evidence: "spawn_transfer", edgeGeneration: 18, runGeneration: 17 },
    { ...retry, status: "completed", evidence: "continuation", edgeGeneration: 19, runGeneration: 18 },
  ]);
  assert.equal(result.output?.target.revisionId, input.revision.revisionId);
  assert.equal(result.output?.target.krId, "catalog");
  assert.equal(result.output?.assignmentRevision, "assignment-fixture-v1");
  assert.deepEqual(result.output?.accepted, { attempt: retry, receiptRevision: "receipt-fixture-v1",
    checkpointId: input.acceptance.checkpoint.id, acceptedAt: "2026-12-01T01:00:00.000Z" });
  assert.deepEqual(result.costs.map(({ usageId, valuationClass, usd, reason }) => [usageId, valuationClass, usd, reason]), [
    ["usage-initial", "exact_metered", 1.25, null], ["usage-retry", "proxy", 0.75, null],
    ["usage-orphan", "exact_metered", 0.25, "unmatched_attempt"],
  ]);
  assert.deepEqual(result.unresolved, [
    { attempt: orphan, reason: "delegate_unmatched", rowGeneration: 19 },
    { dispatch: { machine_key: machine, delegate_id: "delegate-remote" }, remote_environment_id: "env-fixture",
      remote_thread_id: "thread-custom", remote_run_id: "run-custom", reason: "remote_origin_unmapped", rowGeneration: 17 },
  ]);
});

test("cost links are idempotent and competing attempt keys keep the usage unassigned", (t) => {
  const input = agreement(t);
  const link = { ...retry, usageId: "usage-retry" };
  assert.deepEqual(projectGoalWork({ ...input, costLinks: [...input.costLinks, link] }), projectGoalWork(input));
  const conflicting = projectGoalWork({ ...input, costLinks: [...input.costLinks, { ...link, ...initial }] });
  assert.equal(conflicting.costs.find(({ usageId }) => usageId === link.usageId)?.reason, "ambiguous_attempt");
});

test("a remote child requires a mapping for the dispatch origin and the exact destination run", (t) => {
  const input = agreement(t);
  const mapping = { machine_key: machine, environment_id: "env-fixture", child_machine_key: "other-origin" };
  const missingRun = projectGoalWork({ ...input, lineage: { ...lineage, verifiedOrigins: [mapping] } });
  assert.equal(missingRun.unresolved.find(({ reason }) => reason === "remote_run_unmatched")?.rowGeneration, 17);
  const remoteRun = { machine_key: "other-origin", thread_id: "thread-custom", run_id: "run-custom",
    status: "cancelled", requested_at: "2026-12-01T02:30:00.789Z", _gen: 16 };
  const runs = [...lineage.runs, remoteRun];
  const wrongOrigin = projectGoalWork({
    ...input, lineage: { ...lineage, runs, verifiedOrigins: [{ ...mapping, machine_key: "unrelated-origin" }] },
  });
  assert(wrongOrigin.unresolved.some(({ reason }) => reason === "remote_origin_unmapped"));
  const mapped = projectGoalWork({ ...input, lineage: { ...lineage, runs, verifiedOrigins: [mapping] } });
  assert.deepEqual(mapped.unresolved, [{ attempt: orphan, reason: "delegate_unmatched", rowGeneration: 19 }]);
  assert.equal(mapped.output?.dispatch.delegate_id, "delegate-first");
});

test("the full UTC window includes its first instant and excludes its end", (t) => {
  const input = agreement(t);
  const result = projectGoalWork({
    ...input, costs: [
      { usageId: "usage-start", incurredAt: window.since, valuationClass: "exact_metered", usd: 1 },
      { usageId: "usage-end", incurredAt: window.until, valuationClass: "proxy", usd: 1 },
    ],
    acceptance: { ...input.acceptance, checkpoint: { ...input.acceptance.checkpoint, createdAt: window.until } },
  });
  assert.deepEqual(result.costs.map(({ usageId }) => usageId), ["usage-start"]);
  assert.equal(result.output, null);
});

test("the completed retry needs its own exact receipt and the plan needs its own approval binding", (t) => {
  const input = agreement(t);
  assert.equal(projectGoalWork({ ...input, acceptance: null }).output?.accepted, null);
  assert.equal(projectGoalWork({ ...input, acceptance: { ...input.acceptance, machine_key: "other-origin" } }).output?.accepted, null);
  assert.equal(projectGoalWork({ ...input, approval: null }).output, null);
  assert.equal(projectGoalWork({ ...input, costs: [] }).output?.accepted?.receiptRevision, "receipt-fixture-v1");
});
