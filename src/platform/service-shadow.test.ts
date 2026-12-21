import assert from "node:assert/strict";
import { test } from "node:test";

import { compareCurrentState } from "./service-shadow.ts";
import type { CurrentStateAudit } from "./current-state.ts";

const state = (activeRunCount = 1): CurrentStateAudit => ({
  schema: "ostrom.current-state/v1", generatedAt: "2026-12-20T00:00:00Z", revision: "revision-1", activeLaneCount: 1,
  activeRunCount, effectiveDecisionCount: 1, currentCheckpointCount: 1,
  lanes: [{
    lane: { id: "lane-1", slug: "lane-1", name: "Lane", status: "active", ownerAgentId: "agent-1", priorityRank: 1,
      role: "lane", ownerHost: "host", ownerEnvId: "env", ownerThreadId: "thread", ownerHarness: "claude", group: null,
      parkedReason: null, projectPaths: ["/repo"], repositories: ["org/repo"], silentThresholdHours: 24,
      createdAt: "2026-12-19T00:00:00Z", updatedAt: "2026-12-19T00:00:00Z" },
    decisions: [{ id: "decision-1", laneId: "lane-1", authority: "owner", category: "direction", urgency: "digest",
      title: "Proceed", evidence: null, recommendation: "Proceed", options: null, status: "pending", requestedBy: "owner",
      decidedBy: null, answer: null, chosenOption: null, followUpGoalId: null, followUpGoalStatus: null, rationale: null,
      supersededById: null, createdAt: "2026-12-19T00:00:00Z", decidedAt: null }],
    checkpoints: [{ id: "checkpoint-1", laneId: "lane-1", laneSlug: "lane-1", laneName: "Lane", kind: "status",
      summary: "Ready", ownerLine: null, evidence: null, refId: null, actorThread: "thread", createdAt: "2026-12-19T00:00:00Z" }],
    activeRuns: [{ id: "run-1", agentId: "agent-1", laneId: "lane-1", connectorKind: "t3", hostId: "host",
      externalRunRef: "run", status: "running", model: "model", startedAt: "2026-12-19T00:00:00Z", completedAt: null,
      failureCount: 0, waitingDetail: null, semonSessionUid: null, semonIdentity: null, updatedAt: "2026-12-19T00:00:00Z" }],
  }],
  globalDecisions: [], unassignedRuns: [], gaps: [],
  entityCoverage: {
    workItem: { represented: false, observedCount: activeRunCount, reason: "deferred" },
    assignment: { represented: false, observedCount: activeRunCount, reason: "deferred" },
    runEvent: { represented: false, observedCount: activeRunCount, reason: "deferred" },
  },
});

test("service shadow comparison ignores observation timestamps", () => {
  const local = state();
  const remote = { ...state(), generatedAt: "2026-12-20T00:01:00Z" };
  assert.deepEqual(compareCurrentState(local, remote), { schema: "ostrom.current-state/v1", matches: true, differences: [] });
});

test("service shadow comparison reports a canonical difference", () => {
  const result = compareCurrentState(state(), state(2));
  assert.equal(result.matches, false);
  assert.equal(result.differences[0]?.path, "$.activeRunCount");
});

test("service shadow comparison detects array and object shape drift", () => {
  const local = state();
  const remote = structuredClone(local);
  remote.lanes[0]!.decisions[0]!.answer = [];
  local.lanes[0]!.decisions[0]!.answer = {};
  const result = compareCurrentState(local, remote);
  assert.equal(result.matches, false);
  assert.equal(result.differences[0]?.path, "$.lanes[0].decisions[0].answer");
});

test("service shadow comparison includes business fields and tie-breaks gaps", () => {
  const local = state();
  const remote = structuredClone(local);
  remote.lanes[0]!.decisions[0]!.recommendation = "Stop";
  assert.equal(compareCurrentState(local, remote).matches, false);

  const first = structuredClone(local);
  const second = structuredClone(local);
  first.gaps = [
    { kind: "lane_owner_missing", laneId: "lane-b", laneSlug: "b", recordId: "same", detail: "b" },
    { kind: "lane_owner_missing", laneId: "lane-a", laneSlug: "a", recordId: "same", detail: "a" },
  ];
  second.gaps = [...first.gaps].reverse();
  assert.equal(compareCurrentState(first, second).matches, true);
});
