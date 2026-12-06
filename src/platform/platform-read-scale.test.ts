import assert from "node:assert/strict";
import { test } from "node:test";
import { readLaneDetail } from "./lane-detail.ts";
import { evaluatePolicyAndHealth } from "./policy-observer.ts";
import { PlatformStore, type UpsertRunInput } from "./store.ts";

const now = "2026-12-06T12:00:00.000Z";
const at = (minute: number) => new Date(Date.parse(now) + minute * 60_000).toISOString();

function seedRun(store: PlatformStore, agentId: string, id: string, status: UpsertRunInput["status"],
  fields: Pick<UpsertRunInput, "startedAt" | "completedAt" | "failureCount" | "laneId"> = {}) {
  return store.upsertRun({ id, agentId, hostId: "east", connectorKind: "t3", externalRunRef: id, status, ...fields });
}

test("failure-rule selection preserves legacy locale ordering and stable ID ties", (t) => {
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  const agent = store.upsertAgent({ id: "worker", role: "worker", connectorKind: "t3", hostId: "east",
    externalRef: "environment/worker", label: "Worker", status: "idle" });
  seedRun(store, agent.id, "older-failure", "failed", { startedAt: at(-2), failureCount: 4 });
  seedRun(store, agent.id, "Z", "failed", { startedAt: at(-1) });
  seedRun(store, agent.id, "z", "interrupted", { startedAt: at(-1) });
  seedRun(store, agent.id, "e\u0301", "failed", { completedAt: now });
  seedRun(store, agent.id, "é", "completed", { completedAt: now });
  seedRun(store, agent.id, "later-completion", "failed", { startedAt: now, completedAt: at(1) });
  seedRun(store, agent.id, "latest", "failed", { failureCount: 2 });

  const sorted = store.listRuns().sort((a, b) =>
    (a.startedAt ?? a.completedAt ?? a.updatedAt).localeCompare(b.startedAt ?? b.completedAt ?? b.updatedAt)
    || (a.completedAt ?? "").localeCompare(b.completedAt ?? "") || a.id.localeCompare(b.id));
  const expected = sorted.slice(sorted.findLastIndex(({ status }) => status !== "failed"));
  assert.deepEqual(new Set(store.listFailureRuleSettledRuns().map(({ id }) => id)), new Set(expected.map(({ id }) => id)));
});

test("policy evaluation and lane detail handle populated run and PR history", (t) => {
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  store.upsertT3HostState({ hostId: "east", label: "East", mcpUrl: "http://east.test", originNamespace: "east",
    connectionState: "connected" });
  const lane = store.createLane({ slug: "platform", name: "Platform" });
  for (let i = 0; i < 2_000; i++) {
    store.upsertAgent({ id: `agent-${i}`, label: `Agent ${i}`, role: "worker", status: "idle",
      hostId: "east", connectorKind: "t3", externalRef: `environment/thread-${i}`, laneId: i === 0 ? lane.id : null });
  }
  const ownedLane = store.updateLane(lane.slug, { ownerAgentId: "agent-1999" });
  for (let i = 0; i < 5_000; i++) {
    seedRun(store, `agent-${2 + i % 1_997}`, `history-${i}`, "completed", { startedAt: at(-i - 20) });
  }
  for (let i = 0; i < 3_000; i++) {
    store.recordT3PrWake({ hostId: "east", threadId: `thread-${2 + i % 1_997}`, prHost: "github.com",
      repository: "org/background", number: i + 100, outcome: "completed", summary: "Checks passed",
      occurredAt: at(-15), watchEnded: true });
  }
  for (const [id, minute, status, failureCount] of [
    ["old-failure", -15, "failed", 3], ["reset", -14, "completed", 3],
    ["first", -13, "failed", 0], ["second", -12, "failed", 0], ["latest", -11, "failed", 2],
  ] as const) seedRun(store, "agent-0", id, status, { startedAt: at(minute), failureCount });
  // Policy has always treated this as live, but Lane Detail excludes completed rows.
  seedRun(store, "agent-1999", "live-with-completion", "running", { startedAt: at(-1), completedAt: now, failureCount: 2 });
  seedRun(store, "agent-1999", "owner-live", "waiting_input", { startedAt: at(-2) });
  seedRun(store, "agent-1", "explicit-lane-live", "stalled", { laneId: lane.id, startedAt: at(-3) });
  const wake = { hostId: "east", prHost: "github.com", repository: "org/unaliased", number: 14,
    outcome: "failure", summary: "Checks failed", watchEnded: false };
  store.recordT3PrWake({ ...wake, threadId: "thread-1999", occurredAt: at(-5) });
  store.recordT3PrWake({ ...wake, threadId: "thread-1998", occurredAt: at(-4) });
  store.recordGitHubPrCheck(wake.repository, wake.number, {
    headSha: "a".repeat(40), isDraft: false, rollupState: "failure", totalChecks: 2, failedChecks: 1,
  });

  const listRuns = t.mock.method(store, "listRuns");
  const listPrs = t.mock.method(store, "listT3ThreadPrs");
  const start = performance.now();
  const health = evaluatePolicyAndHealth(store, { now });
  const evaluated = performance.now();
  const detail = readLaneDetail(store, ownedLane, new Date(now));
  const detailed = performance.now();
  t.diagnostic(`evaluatePolicyAndHealth ${(evaluated - start).toFixed(1)} ms, readLaneDetail ${(detailed - evaluated).toFixed(1)} ms`);
  assert(evaluated - start < 500, "policy evaluation should take less than 500 ms");
  assert(detailed - evaluated < 500, "lane detail should take less than 500 ms");
  assert.equal(listRuns.mock.callCount(), 0);
  assert.equal(listPrs.mock.callCount(), 0);
  assert.deepEqual(health.events.slice(0, 3).map(({ ruleCode, detail }) => [ruleCode, detail]), [
    ["two_failure_stop", { agentId: "agent-0", runIds: ["first", "second"] }],
    ["two_failure_stop", { runId: "live-with-completion", agentId: "agent-1999", failureCount: 2 }],
    ["two_failure_stop", { runId: "latest", agentId: "agent-0", failureCount: 2 }],
  ]);
  assert.deepEqual(health.events.slice(3).map(({ ruleCode, laneId, summary }) => [ruleCode, laneId, summary]), [
    ["pr_green_ci", lane.id, "Platform · org/unaliased#14: 1/2 checks failed"],
  ]);
  assert(store.hasOpenPolicyEvent("two_failure_stop", "streak:agent-0:second"));
  assert.deepEqual(detail.activeRuns, [
    { agentLabel: "Agent 1999", role: "worker", isLaneOwner: true, status: "waiting_input", model: null, startedAt: at(-2), harness: "t3" },
    { agentLabel: "Agent 1", role: "worker", isLaneOwner: false, status: "unknown", model: null, startedAt: at(-3), harness: "t3" },
  ]);
  assert.deepEqual(detail.prs.map(({ repository, number, rollupState, lastWakeAt }) => [repository, number, rollupState, lastWakeAt]), [
    ["org/unaliased", 14, "failure", at(-5)],
  ]);
});
