import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dispatchPlatformRequest } from "./api.ts";
import { migrate } from "./migrations.ts";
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
  store.upsertAgent({ id: "agent-1999", label: "Agent 1999", role: "worker", status: "idle",
    hostId: "east", connectorKind: "t3", externalRef: "environment/thread-1999" });
  const lane = store.createLane({ slug: "platform", name: "Platform", ownerAgentId: "agent-1999" });
  for (let i = 0; i < 1_999; i++) {
    store.upsertAgent({ id: `agent-${i}`, label: `Agent ${i}`, role: "worker", status: "idle",
      hostId: "east", connectorKind: "t3", externalRef: `environment/thread-${i}`, laneId: i === 0 ? lane.id : null });
  }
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
  // The failure alert stays open even though health and lane detail exclude this completed run.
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
  const detail = readLaneDetail(store, lane, new Date(now));
  const detailed = performance.now();
  t.diagnostic(`evaluatePolicyAndHealth ${(evaluated - start).toFixed(1)} ms, readLaneDetail ${(detailed - evaluated).toFixed(1)} ms`);
  assert(evaluated - start < 500, "policy evaluation should take less than 500 ms");
  assert(detailed - evaluated < 500, "lane detail should take less than 500 ms");
  assert.equal(listRuns.mock.callCount(), 0);
  assert.equal(listPrs.mock.callCount(), 0);
  assert.deepEqual(health.activeRuns.map(({ id }) => id), ["explicit-lane-live", "owner-live"]);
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

test("cached reads observe local and external commits on a populated platform database", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "platform-reads-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "platform.sqlite");
  const writer = new DatabaseSync(path);
  t.after(() => writer.close());
  // Create the predecessor's schema before opening the optimized reader.
  migrate(writer);
  const version = () => writer.prepare("SELECT max(version) AS v FROM platform_schema_version").get()?.v;
  const previous = version();
  const store = PlatformStore.open(path);
  t.after(() => store.close());
  assert.equal(version(), previous);
  const generated = (count: number) => `WITH RECURSIVE seq(n) AS
    (VALUES(0) UNION ALL SELECT n + 1 FROM seq WHERE n + 1 < ${count})`;
  writer.exec(`
    ${generated(1500)} INSERT INTO agent(id, role, connector_kind, host_id, external_ref, label, status, updated_at)
      SELECT 'a' || n, CASE WHEN n < 5 THEN 'manager' ELSE 'worker' END, 't3', 'east', 'env/t' || n,
        'Agent ' || n, 'idle', strftime('%FT%fZ','now') FROM seq;
    ${generated(25000)} INSERT INTO run(id, agent_id, connector_kind, host_id, external_run_ref, status,
      failure_count, waiting_detail_json, updated_at)
      SELECT 'r' || n, 'a' || CASE WHEN n < 15000 THEN n % 5 ELSE n % 1500 END, 't3', 'east', 'run-' || n,
        'completed', 0, json_object('detail', printf('%01200d',n)), strftime('%FT%fZ','now') FROM seq;
  `);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const get = (route: string, reader = store) => dispatchPlatformRequest(reader, "GET", "/v1/" + route, async () => undefined);
  const calls = t.mock.method(store, "listHealthAgents");
  const dashboard = () => get("dashboard");
  const health = () => get("health/summary");
  const cold = performance.now();
  await dashboard();
  const mid = performance.now();
  await health();
  t.diagnostic(`cold dashboard ${(mid - cold).toFixed(1)} ms, health ${(performance.now() - mid).toFixed(1)} ms`);
  await Promise.all([dashboard(), health()]);
  assert.equal(calls.mock.callCount(), 2);
  const host = { hostId: "east", label: "Initial", originNamespace: "east", mcpUrl: "http://east.test",
    connectionState: "connected" } as const;
  store.upsertT3HostState(host);
  const hostLabel = async () => ((await health()).body as { hosts: { label: string }[] }).hosts[0]?.label;
  assert.equal(await hostLabel(), "Initial");
  writer.exec("UPDATE t3_host_state SET label = 'External' WHERE host_id = 'east'");
  assert.equal(await hostLabel(), "External");
  assert.equal(calls.mock.callCount(), 4);

  store.upsertT3HostState({ ...host, label: "Burst" });
  const routes = ["dashboard", "health/summary", "factory", "analytics/summary", "adoption", "decisions", "hosts"];
  const start = performance.now();
  const responses = await Promise.all([...routes, ...routes.slice(0, 5)].map((route) => get(route)));
  const elapsed = performance.now() - start;
  assert(responses.every(({ status }) => status === 200));
  assert.equal(calls.mock.callCount(), 6);
  t.diagnostic(`12 concurrent GETs with empty response caches ${elapsed.toFixed(1)} ms`);
  assert(elapsed < 500);
  const fresh = PlatformStore.open(path);
  try {
    for (const route of routes) assert.deepEqual((await get(route)).body, (await get(route, fresh)).body, route);
  } finally {
    fresh.close();
  }
  t.mock.timers.tick(5000);
  await health();
  assert.equal(calls.mock.callCount(), 7);
  assert.equal(writer.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
});
