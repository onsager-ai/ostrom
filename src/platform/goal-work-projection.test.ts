import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { hookLineage } from "./fixtures/semon-hook-lineage-positive-excerpt.ts";
import { projectGoalWork, type GoalWorkProjectionInput } from "./goal-work-projection.ts";
import { PlatformStore } from "./store.ts";

const window = { since: "2026-11-30T00:00:00Z", until: "2026-12-02T00:00:00Z" };
const machine = "fixture-origin";
const dispatchKey = { machine_key: machine, delegate_id: "delegate-first" };
const initial = { machine_key: machine, child_thread_id: "thread-claude", child_run_id: "run-claude" };
const retry = { ...initial, child_run_id: "run-claude-retry" };
const orphan = { ...initial, child_run_id: "run-orphan" };
const costOrigin = "fixture-cost-origin";
const initialUsage = { producerOrigin: costOrigin, grain: "fact_step", stepUid: "step-initial" } as const;
const { fact_step: retryStep, valuation: retryValuation } = hookLineage.step_and_valuation;
const retryUsage = {
  producerOrigin: hookLineage.collector_origin_crosswalk.origin_id, grain: "fact_step", stepUid: retryStep.step_uid,
} as const;
const retryObservation = {
  usage: retryUsage, evidence: "verified_exclusive", incurredAt: retryValuation.incurred_at,
  valuationClass: retryValuation.valuation_class, usd: retryValuation.usd,
} as const;
const { origin_id: retryRunOrigin, run_key: retryRunKey } = hookLineage.t3_run_to_native_session;
const retryCostLink = { machine_key: retryRunOrigin, child_thread_id: retryRunKey.thread_id,
  child_run_id: retryRunKey.run_id, usage: retryUsage };
const orphanUsage = { ...initialUsage, stepUid: "step-orphan" };
const costSource = {
  revision: "synthetic-compute-valuations-v2", coverage: "complete_synthetic_fixture",
  asOf: "2026-12-02T01:00:00Z", window,
} satisfies GoalWorkProjectionInput["costSource"];

// Synthetic projection from Semon #967 at f3b33d55a444387a93abdbcd27d37d2dd687a819.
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
  threads: [
    { machine_key: machine, thread_id: "thread-codex", _gen: 14 },
    { machine_key: machine, thread_id: "thread-claude", _gen: 15 },
    { machine_key: machine, thread_id: "thread-custom", _gen: 15 },
  ],
  runs: [
    { machine_key: machine, thread_id: "thread-codex", run_id: "run-codex", status: "completed",
      requested_at: "2026-11-30T22:45:00Z", _gen: 16 },
    { machine_key: machine, thread_id: "thread-claude", run_id: "run-claude", status: "failed",
      requested_at: "2026-11-30T23:00:00Z", _gen: 17 },
    { machine_key: machine, thread_id: "thread-claude", run_id: "run-claude-retry", status: "completed",
      requested_at: "2026-12-01T00:10:00Z", _gen: 18 },
    { machine_key: machine, thread_id: "thread-claude", run_id: "run-orphan", status: "failed",
      requested_at: "2026-12-01T00:30:00Z", _gen: 18 },
    { machine_key: machine, thread_id: "thread-custom", run_id: "run-custom", status: "cancelled",
      requested_at: "2026-12-01T02:30:00.789Z", _gen: 18 },
  ],
  lineageSources: [{ machine_key: machine, lineage_coverage: "supported", runs_truncated: false, _gen: 16 }],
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
    costSource, verifiedCostOrigins: [costOrigin, retryUsage.producerOrigin],
    usageObservations: [
      { usage: initialUsage, evidence: "verified_exclusive",
        incurredAt: "2026-11-30T23:05:00Z", valuationClass: "exact_metered", usd: 1.25 },
      retryObservation,
      { usage: orphanUsage, evidence: "verified_exclusive",
        incurredAt: "2026-12-01T00:30:00Z", valuationClass: "exact_metered", usd: 0.25 },
    ] as const,
    costLinks: [{ ...initial, usage: initialUsage }, retryCostLink,
      { ...orphan, usage: orphanUsage }],
  } satisfies GoalWorkProjectionInput;
}

test("verified dispatch work joins a pinned KR, disjoint usage events and the independent receipt", (t) => {
  const input = agreement(t);
  const result = projectGoalWork(input);
  assert.equal(result.manifestGeneration, 20);
  assert.deepEqual(result.lineageSources, [
    { machine_key: machine, lineage_coverage: "supported", runs_truncated: false, _gen: 16 },
  ]);
  assert.deepEqual(result.output?.dispatch, { ...dispatchKey, parent_thread_id: "thread-codex",
    parent_run_id: "run-codex", parent_node_id: "root-codex", rowGeneration: 17,
    parentThreadGeneration: 14, parentRunGeneration: 16 });
  assert.deepEqual(result.output?.incurredAttempts, [
    { ...initial, status: "failed", evidence: "spawn_transfer", edgeGeneration: 18, threadGeneration: 15, runGeneration: 17 },
    { ...retry, status: "completed", evidence: "continuation", edgeGeneration: 19, threadGeneration: 15, runGeneration: 18 },
  ]);
  assert.equal(result.output?.target.revisionId, input.revision.revisionId);
  assert.equal(result.output?.target.krId, "catalog");
  assert.equal(result.output?.assignmentRevision, "assignment-fixture-v1");
  assert.deepEqual(result.output?.accepted, { attempt: retry, receiptRevision: "receipt-fixture-v1",
    checkpointId: input.acceptance.checkpoint.id, acceptedAt: "2026-12-01T01:00:00.000Z" });
  assert.deepEqual(result.costSource, {
    revision: "synthetic-compute-valuations-v2", coverage: "complete_synthetic_fixture",
    asOf: "2026-12-02T01:00:00Z", window: { since: "2026-11-30T00:00:00Z", until: "2026-12-02T00:00:00Z" },
  });
  assert.deepEqual(result.usageGaps, []);
  assert.deepEqual(result.costs.map(({ usage, valuationClass, usd, reason }) => [usage, valuationClass, usd, reason]), [
    [initialUsage, "exact_metered", 1.25, null], [retryUsage, "proxy", 0.75, null],
    [orphanUsage, "exact_metered", 0.25, "unmatched_attempt"],
  ]);
  const exact = result.costs.filter(({ valuationClass }) => valuationClass === "exact_metered");
  const proxy = result.costs.filter(({ valuationClass }) => valuationClass === "proxy");
  const total = (costs: typeof result.costs) => costs.reduce((sum, { usd }) => sum + usd, 0);
  const attributed = (costs: typeof result.costs) => total(costs.filter(({ reason }) => reason === null));
  const unassigned = (costs: typeof result.costs) => total(costs.filter(({ reason }) => reason !== null));
  assert.deepEqual([attributed(exact), unassigned(exact), total(exact)], [1.25, 0.25, 1.50]);
  assert.deepEqual([attributed(proxy), unassigned(proxy), total(proxy)], [0.75, 0, 0.75]);
  assert.deepEqual(result.unresolved, [
    { attempt: orphan, reason: "delegate_unmatched", rowGeneration: 19 },
    { dispatch: { machine_key: machine, delegate_id: "delegate-remote" }, remote_environment_id: "env-fixture",
      remote_thread_id: "thread-custom", remote_run_id: "run-custom", reason: "remote_origin_unmapped", rowGeneration: 17 },
  ]);
});

test("verified local edges remain unresolved without their exact endpoint rows", (t) => {
  const input = agreement(t);
  for (const endpoints of [
    { threads: lineage.threads.map((row) => row.thread_id === "thread-codex"
      ? { ...row, machine_key: "other-origin" } : row) },
    { threads: lineage.threads.filter((row) => row.thread_id !== "thread-claude") },
    { runs: lineage.runs.map((row) => row.run_id === "run-codex"
      ? { ...row, thread_id: "thread-claude" } : row) },
  ]) {
    const result = projectGoalWork({ ...input, lineage: { ...lineage, ...endpoints } });
    assert.equal(result.output, null);
    assert.deepEqual(result.unresolved.slice(0, 2), [
      { attempt: initial, reason: "unmatched_local_run", rowGeneration: 18 },
      { attempt: retry, reason: "unmatched_local_run", rowGeneration: 19 },
    ]);
    assert.deepEqual(result.costs.map(({ usd, reason }) => [usd, reason]), [
      [1.25, "unmatched_attempt"], [0.75, "unmatched_attempt"], [0.25, "unmatched_attempt"],
    ]);
  }
});

test("the pinned Semon retry valuation attaches through the resolved link to the independently accepted attempt", (t) => {
  const { collector_origin_crosswalk: registration, native_tool: native, call_to_step: call,
    step_and_valuation: { native_metering_source: metering }, t3_run_to_native_session: runLink,
    ostrom_continuation: continuation, measured_turn_context: context } = hookLineage;
  assert.equal(registration.provenance.linkage_status, "verified");
  assert.deepEqual(call.call_key, {
    origin_id: registration.origin_id, harness: native.harness,
    harness_session_id: native.request.sessionId, call_id: native.request.content_block.id,
  });
  assert.equal(native.origin_id, registration.origin_id);
  assert.equal(native.result.sessionId, native.request.sessionId);
  assert.equal(native.result.content_block.tool_use_id, call.call_key.call_id);
  assert.equal(native.result.content_block.is_error, false);
  assert.equal(call.provenance.linkage_status, "verified");
  assert.equal(call.source_join.native_message_id, native.request.message_id);
  assert.deepEqual(metering, { origin_id: native.origin_id, harness: native.harness,
    sessionId: native.request.sessionId, message_id: native.request.message_id });
  assert.equal(call.step_uid, retryStep.step_uid);
  assert.equal(retryStep.usage_owner, "exclusive");
  assert.equal(retryValuation.step_uid, retryStep.step_uid);
  assert.equal(retryValuation.usage_id, call.usage_id);
  assert.equal(retryValuation.usage_id, continuation.usage_id);
  assert.notEqual(retryValuation.usage_id, retryStep.step_uid);
  assert.equal(context.source_step_uid, retryStep.step_uid);
  assert.equal(context.context_tokens, 42_000);
  assert.equal(runLink.provenance.linkage_status, "verified");
  assert.equal(runLink.harness_session_id, native.request.sessionId);
  assert.equal(continuation.delegate_id, dispatchKey.delegate_id);
  assert.deepEqual([continuation.machine_key, continuation.child_thread_id, continuation.child_run_id],
    [retryRunOrigin, retryRunKey.thread_id, retryRunKey.run_id]);

  const input = agreement(t);
  const result = projectGoalWork(input);
  assert.deepEqual(result.costs.filter(({ valuationClass }) => valuationClass === "proxy"), [{
    usage: { producerOrigin: "fixture-origin", grain: "fact_step", stepUid: "step-fixture-retry" },
    incurredAt: "2026-12-01T00:12:00Z", valuationClass: "proxy", usd: 0.75,
    assignmentRevision: input.assignment.assignmentRevision, attempt: retry, reason: null,
  }]);
  assert.equal(projectGoalWork({ ...input, acceptance: null }).output?.accepted, null);
});

test("the ambient-only Semon variant leaves the retry value unassigned and preserves attempts and acceptance", (t) => {
  const { ambiguous_run_variant: ambient } = hookLineage;
  assert.equal(ambient.provenance.linkage_status, "ambient_hint");
  assert.equal(ambient.thread_id, retry.child_thread_id);
  assert.deepEqual(ambient.candidate_run_ids, [initial.child_run_id, retry.child_run_id]);
  const input = agreement(t);
  const verified = projectGoalWork(input);
  // The hook-side ambiguity removes only the usage link. The attempt edges and Ostrom receipt stay in scope.
  const result = projectGoalWork({ ...input, costLinks: input.costLinks.filter((link) => link !== retryCostLink) });
  assert.deepEqual(result.output, verified.output);
  assert.deepEqual(result.unresolved, verified.unresolved);
  assert.deepEqual(result.usageGaps, []);
  assert.deepEqual(result.costs, verified.costs.map((cost) => cost.valuationClass === "proxy"
    ? { ...cost, attempt: null, assignmentRevision: null, reason: "unmatched_attempt" } : cost));
});

test("repeated and reordered resolved retry facts and links preserve usage, attempts and acceptance", (t) => {
  const input = agreement(t);
  // Exercise Ostrom deduplication at the resolved seam. Hook rule replay is upstream of these inputs.
  const replay = projectGoalWork({
    ...input,
    usageObservations: [...input.usageObservations, { ...retryObservation }].reverse(),
    costLinks: [...input.costLinks, { ...retryCostLink }].reverse(),
  });
  const result = projectGoalWork(input);
  assert.deepEqual({
    ...replay, costs: replay.costs.toSorted((a, b) => a.incurredAt.localeCompare(b.incurredAt)),
  }, result);
});

test("cost links are idempotent and competing attempt keys keep the usage unassigned", (t) => {
  const input = agreement(t);
  const link = { ...retry, usage: retryUsage };
  assert.deepEqual(projectGoalWork({ ...input, costLinks: [...input.costLinks, link] }), projectGoalWork(input));
  const conflicting = projectGoalWork({ ...input, costLinks: [...input.costLinks, { ...link, ...initial }] });
  assert.equal(conflicting.costs[1]?.reason, "ambiguous_attempt");
});

test("identical qualified usage normalizes once and conflicting values are excluded in either order", (t) => {
  const input = agreement(t);
  const [first] = input.usageObservations;
  assert.deepEqual(projectGoalWork({
    ...input, usageObservations: [...input.usageObservations, { ...first }],
  }), projectGoalWork(input));

  for (const conflicting of [
    { ...first, usd: 2 }, { ...first, valuationClass: "proxy" as const }, { ...first, incurredAt: window.until },
  ]) {
    for (const usageObservations of [[first, conflicting], [conflicting, first]]) {
      const result = projectGoalWork({ ...input, usageObservations });
      assert.deepEqual(result.costs, []);
      assert.deepEqual(result.usageGaps, [{ usage: initialUsage, reason: "conflicting_usage_values" }]);
    }
  }
});

test("producer origin and fact grain qualify both values and links", (t) => {
  const input = agreement(t);
  const [first] = input.usageObservations;
  const otherOrigin = "another-verified-cost-origin";
  const otherUsage = { ...initialUsage, producerOrigin: otherOrigin };
  const turnUsage = { producerOrigin: costOrigin, grain: "turn_fact_without_steps",
    turnFactId: initialUsage.stepUid } as const;
  const result = projectGoalWork({
    ...input, verifiedCostOrigins: [costOrigin, otherOrigin],
    usageObservations: [
      first, { ...first, usage: otherUsage, incurredAt: "2026-12-01T00:11:00Z" },
      { ...first, usage: turnUsage, incurredAt: "2026-12-01T00:30:00Z" },
    ],
    costLinks: [{ ...initial, usage: initialUsage }, { ...retry, usage: otherUsage }, { ...orphan, usage: turnUsage }],
  });
  assert.deepEqual(result.costs.map(({ usage, attempt, reason }) => [usage, attempt, reason]), [
    [initialUsage, initial, null], [otherUsage, retry, null], [turnUsage, null, "unmatched_attempt"],
  ]);
});

test("copies, overlapping facts, unknown grain and unverified origins carry no value into the projection", (t) => {
  const input = agreement(t);
  const [first] = input.usageObservations;
  const { incurredAt, valuationClass, usd } = first;
  const unverified = { ...initialUsage, producerOrigin: "unverified-origin" };
  const result = projectGoalWork({
    ...input,
    usageObservations: [
      ...input.usageObservations, { ...first, usage: unverified },
      { incurredAt, valuationClass, usd, observationId: "copy", reason: "copied_usage" },
      { incurredAt, valuationClass, usd, observationId: "turn-with-steps", reason: "overlapping_usage" },
      { incurredAt, valuationClass, usd, observationId: "unknown", reason: "unproven_usage_grain" },
    ],
    costLinks: [...input.costLinks, { ...initial, usage: unverified }],
  });
  assert.deepEqual(result.costs, projectGoalWork(input).costs);
  assert.deepEqual(result.usageGaps, [
    { observationId: "copy", reason: "copied_usage" },
    { observationId: "turn-with-steps", reason: "overlapping_usage" },
    { observationId: "unknown", reason: "unproven_usage_grain" },
    { usage: unverified, reason: "unverified_producer_origin" },
  ]);
});

const mapping = { machine_key: machine, environment_id: "env-fixture", child_machine_key: "other-origin" };
const destinationSource = { machine_key: mapping.child_machine_key, lineage_coverage: "unavailable", _gen: 15 } as const;
const remoteThread = { machine_key: mapping.child_machine_key, thread_id: "thread-custom", _gen: 14 };
const remoteRun = { machine_key: mapping.child_machine_key, thread_id: "thread-custom", run_id: "run-custom",
  status: "cancelled", requested_at: "2026-12-01T02:30:00.789Z", _gen: 16 };

test("an exact remote match survives trimmed destination runs", (t) => {
  const input = agreement(t);
  const trimmedSource = { ...destinationSource, runs_truncated: true };
  const runs = [...lineage.runs, remoteRun];
  const mappedLineage = { ...lineage, threads: [...lineage.threads, remoteThread], runs, verifiedOrigins: [mapping],
    lineageSources: [...lineage.lineageSources, trimmedSource] };
  const wrongOrigin = projectGoalWork({
    ...input, lineage: { ...mappedLineage, verifiedOrigins: [{ ...mapping, machine_key: "unrelated-origin" }] },
  });
  assert(wrongOrigin.unresolved.some(({ reason }) => reason === "remote_origin_unmapped"));
  const mapped = projectGoalWork({ ...input, lineage: mappedLineage });
  assert.deepEqual(mapped.unresolved, [{ attempt: orphan, reason: "delegate_unmatched", rowGeneration: 19 }]);
  assert.deepEqual(mapped.output, projectGoalWork(input).output);
  assert.deepEqual(mapped.lineageSources[1], { ...trimmedSource, _gen: 15 });

  const remoteAttempt = { machine_key: remoteRun.machine_key, child_thread_id: remoteRun.thread_id,
    child_run_id: remoteRun.run_id };
  const assignedRemote = projectGoalWork({
    ...input, lineage: mappedLineage, assignment: { ...input.assignment, delegate_id: remoteDispatch.delegate_id },
    usageObservations: [{ ...input.usageObservations[0], incurredAt: "2026-12-01T02:31:00Z" }],
    costLinks: [{ ...remoteAttempt, usage: initialUsage }],
  });
  assert.deepEqual(assignedRemote.output?.incurredAttempts, [
    { ...remoteAttempt, status: "cancelled", evidence: "verified_remote_origin", edgeGeneration: 17,
      threadGeneration: 14, runGeneration: 16 },
  ]);
});

test("a retained destination run cannot resolve a remote reference when the destination thread was trimmed", (t) => {
  const input = agreement(t);
  const baseline = projectGoalWork(input);
  const result = projectGoalWork({
    ...input,
    lineage: { ...lineage, runs: [...lineage.runs, remoteRun], verifiedOrigins: [mapping],
      lineageSources: [...lineage.lineageSources, { ...destinationSource, runs_truncated: false }] },
  });
  assert.deepEqual(result.unresolved[1], { ...baseline.unresolved[1], reason: "remote_thread_coverage_incomplete" });
  assert.deepEqual(result.output, baseline.output);
  assert.deepEqual(result.costs, baseline.costs);
});

test("a missing exact remote run is unmatched only with explicitly complete destination run coverage", (t) => {
  const input = agreement(t);
  const threads = [...lineage.threads, remoteThread];
  const runs = [...lineage.runs, { ...remoteRun, thread_id: "different-thread" }];
  const unmapped = projectGoalWork(input).unresolved[1];
  for (const [sources, reason] of [
    [[], "remote_run_coverage_incomplete"],
    [[destinationSource], "remote_run_coverage_incomplete"],
    [[{ ...destinationSource, runs_truncated: null }], "remote_run_coverage_incomplete"],
    [[{ ...destinationSource, runs_truncated: true }], "remote_run_coverage_incomplete"],
    [[{ ...destinationSource, runs_truncated: false }], "remote_run_unmatched"],
  ] as const) {
    const lineageSources = [...lineage.lineageSources, ...sources];
    const result = projectGoalWork({
      ...input, lineage: { ...lineage, threads, runs, lineageSources, verifiedOrigins: [mapping] },
    });
    assert.deepEqual(result.unresolved[1], { ...unmapped, reason });
    assert.deepEqual(result.lineageSources, lineageSources);
  }
});

test("complete destination run coverage leaves an absent source run ID unresolved", (t) => {
  const input = agreement(t);
  const oldRemote = { ...remoteDispatch, delegate_id: "delegate-remote-old", remote_run_id: null,
    ambiguity_reason: "remote_run_missing" };
  const result = projectGoalWork({ ...input, lineage: {
    ...lineage, dispatches: [localDispatch, oldRemote], threads: [...lineage.threads, remoteThread],
    runs: [...lineage.runs, remoteRun],
    verifiedOrigins: [mapping], lineageSources: [...lineage.lineageSources, { ...destinationSource, runs_truncated: false }],
  } });
  assert.deepEqual(result.unresolved[1], {
    dispatch: { machine_key: machine, delegate_id: oldRemote.delegate_id }, remote_environment_id: "env-fixture",
    remote_thread_id: "thread-custom", remote_run_id: null, reason: "remote_run_missing", rowGeneration: 17,
  });
});

test("invalid source identifiers are coverage evidence without a dispatch ancestry claim", (t) => {
  const input = agreement(t);
  const lineageSources = [{ machine_key: machine, lineage_coverage: "invalid_identifiers",
    runs_truncated: false, _gen: 16 }] as const;
  const result = projectGoalWork({
    ...input, lineage: { ...lineage, lineageSources, dispatches: [], runEdges: [] },
  });
  assert.deepEqual(result.lineageSources, lineageSources);
  assert.equal(result.output, null);
  assert(result.costs.every(({ reason }) => reason === "unmatched_attempt"));
});

test("a cancellation link preserves the exact incurred attempt without counting acceptance", (t) => {
  const input = agreement(t);
  const result = projectGoalWork({
    ...input, acceptance: { ...input.acceptance, ...initial }, lineage: {
      ...lineage,
      runEdges: lineage.runEdges.map((row) => row.child_run_id === initial.child_run_id
        ? { ...row, evidence: "cancelled_run_id" } : row),
      runs: lineage.runs.map((row) => row.run_id === initial.child_run_id ? { ...row, status: "cancelled" } : row),
    },
  });
  assert.deepEqual(result.output?.incurredAttempts[0],
    { ...initial, status: "cancelled", evidence: "cancelled_run_id", edgeGeneration: 18, threadGeneration: 15, runGeneration: 17 });
  assert.equal(result.output?.accepted, null);
  assert.deepEqual(result.costs, projectGoalWork(input).costs);
});

test("the full UTC window includes its first instant and excludes its end", (t) => {
  const input = agreement(t);
  const runs = lineage.runs.map((run) => {
    if (run.run_id === initial.child_run_id) return { ...run, requested_at: window.since };
    if (run.run_id === retry.child_run_id) return { ...run, requested_at: window.until };
    return run;
  });
  const result = projectGoalWork({
    ...input, lineage: { ...lineage, runs }, usageObservations: [
      { usage: { ...initialUsage, stepUid: "step-start" }, evidence: "verified_exclusive",
        incurredAt: window.since, valuationClass: "exact_metered", usd: 1 },
      { usage: { ...initialUsage, stepUid: "step-end" }, evidence: "verified_exclusive",
        incurredAt: window.until, valuationClass: "proxy", usd: 1 },
    ],
    acceptance: { ...input.acceptance, checkpoint: { ...input.acceptance.checkpoint, createdAt: window.until } },
  });
  assert.deepEqual(result.costs.map(({ usage }) => usage), [{ ...initialUsage, stepUid: "step-start" }]);
  assert.deepEqual(result.output?.incurredAttempts, [
    { ...initial, status: "failed", evidence: "spawn_transfer", edgeGeneration: 18, threadGeneration: 15, runGeneration: 17 },
  ]);
  assert.equal(result.output?.accepted, null);
  assert.throws(() => projectGoalWork({
    ...input, costSource: { ...costSource, window: { ...window, until: "2026-12-03T00:00:00Z" } },
  }), /require the same UTC window/);
});

test("the completed retry needs its own exact receipt and the plan needs its own approval binding", (t) => {
  const input = agreement(t);
  assert.equal(projectGoalWork({ ...input, acceptance: null }).output?.accepted, null);
  assert.equal(projectGoalWork({ ...input, acceptance: { ...input.acceptance, machine_key: "other-origin" } }).output?.accepted, null);
  assert.equal(projectGoalWork({ ...input, approval: null }).output, null);
  assert.equal(projectGoalWork({ ...input, usageObservations: [] }).output?.accepted?.receiptRevision, "receipt-fixture-v1");
});
