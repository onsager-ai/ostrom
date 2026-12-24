import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { dispatchPlatformRequest, PlatformApiClient, startPlatformApiServer } from "./api.ts";
import { availabilityReader } from "./availability.ts";
import { unknownBuild } from "./build.ts";
import { loadPlatformDisplayConfig } from "./config.ts";
import { hostMetricsReader, type HostMetricsReadout } from "./host-metrics.ts";
import type { readLaneDetail } from "./lane-detail.ts";
import { createOperatorMcpHandler } from "./mcp.ts";
import { listCurrentCheckpoints, listEffectiveDecisions, readCurrentStateAudit } from "./current-state.ts";
import { runOstromCli } from "./ostrom-cli.ts";
import { PlatformStore, t3AgentId } from "./store.ts";
import type { CapabilityWriteAuditEntry, Lane, LaneCheckinResponse, LaneNudgesResponse, PeersMarkdownResponse, ThreadContextMetric } from "./types.ts";

const coordinates = (threadId: string) => ({ ownerHost: "fixture-host", ownerEnvId: "fixture-env", ownerThreadId: threadId });

async function fixture(t: TestContext, options: NodeJS.ProcessEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ostrom-roster-"));
  const socketPath = join(dir, "platform.sock");
  const now = new Date();
  let clock = now;
  const env = { XDG_RUNTIME_DIR: dir, XDG_STATE_HOME: dir, T3CODE_THREAD_ID: "fixture-operator", OSTROM_MCP_WRITES: "1", ...options };
  const store = PlatformStore.open(":memory:", { ...loadPlatformDisplayConfig(env), now: () => clock });
  const server = await startPlatformApiServer({ store, socketPath, env });
  t.after(async () => {
    await server.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const handle = createOperatorMcpHandler({ socketPath, env });
  const call = async (name: string, args: object = {}) => await handle({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
  }) as { error?: { data: { code: string } }; result?: { isError?: boolean; content: { text: string }[] } };
  async function mcp<T>(name: string, args?: object): Promise<T> {
    const response = await call(name, args);
    assert(response.result && !response.result.isError, JSON.stringify(response));
    return JSON.parse(response.result.content[0]!.text) as T;
  }
  async function cli(...argv: string[]) {
    let stdout = "", stderr = "";
    const status = await runOstromCli(["--socket", socketPath, ...argv], {
      env, stdout: { write: (text) => { stdout += text; } }, stderr: { write: (text) => { stderr += text; } },
    });
    assert.equal(status, 0, stderr);
    return stdout;
  }
  async function cliJson<T>(...argv: string[]): Promise<T> {
    return JSON.parse(await cli("--json", ...argv)) as T;
  }
  const at = (hoursAgo: number) => new Date(+now - hoursAgo * 3_600_000);
  return { store, client: new PlatformApiClient(socketPath), now, setClock: (hoursAgo: number) => { clock = at(hoursAgo); },
    at, cli, cliJson, call, mcp };
}

test("operator MCP keeps roster reads available while writes are disabled by default", async () => {
  const store = PlatformStore.open(":memory:");
  try {
    const handle = createOperatorMcpHandler({ store, env: { T3CODE_THREAD_ID: "fixture-operator" } });
    const listed = await handle({ jsonrpc: "2.0", id: 1, method: "tools/list" }) as {
      result: { tools: { name: string }[] };
    };
    const names = listed.result.tools.map(({ name }) => name);
    for (const name of ["lane_checkin", "roster_render_peers", "lane_nudge_candidates"]) assert(names.includes(name));
    assert(!names.includes("lane_set"));

    const called = await handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "lane_set", arguments: {} } }) as {
      result: { isError: boolean; content: { text: string }[] };
    };
    assert.equal(called.result.isError, true);
    assert.equal(JSON.parse(called.result.content[0]!.text).code, "mcp_writes_disabled");
  } finally {
    store.close();
  }
});

test("current-state audit keeps current projections separate from historical evidence", async (t) => {
  const { store, client, cliJson, setClock, now, at } = await fixture(t);
  const lane = store.createLane({ slug: "fixture-current", name: "Current fixture", role: "lane" });
  setClock(48);
  store.upsertAgent({ id: "missing-agent", hostId: "fixture-host", connectorKind: "t3", role: "worker",
    externalRef: "fixture-agent", label: "Fixture agent", status: "idle" });
  const run = { id: "stale-current-run", agentId: "missing-agent", laneId: lane.id, connectorKind: "t3",
    hostId: "fixture-host", externalRunRef: "fixture-run" } as const;
  store.upsertRun({ ...run, status: "running" });
  setClock(0);
  store.createDecision({ authority: "owner", category: "direction", urgency: "digest", title: "Current decision",
    recommendation: "Keep", requestedBy: "fixture-manager", laneId: lane.id });
  store.createDecision({ authority: "owner", category: "direction", urgency: "digest", title: "Rejected history",
    recommendation: "Stop", requestedBy: "fixture-manager", laneId: lane.id });
  const rejected = store.listDecisions({ laneId: lane.id }).find(({ title }) => title === "Rejected history");
  assert(rejected);
  store.answerDecision(rejected.id, { status: "rejected", decidedBy: "fixture-manager", answer: null });

  // The run was updated 48 hours before the fixture clock. Exactly two hours is still fresh.
  assert(!readCurrentStateAudit(store, at(46)).gaps.some(({ kind }) => kind === "stale_active_run"));
  const audit = readCurrentStateAudit(store, now);
  assert.equal(audit.activeLaneCount, 1);
  assert.equal(audit.lanes[0]?.lane.id, lane.id);
  assert.equal(audit.lanes[0]?.decisions.length, 1);
  assert.equal(audit.activeRunCount, 1);
  assert.match(audit.revision, /^[0-9a-f]{64}$/);
  assert.equal(audit.effectiveDecisionCount, 1);
  assert(audit.gaps.some(({ kind, recordId }) => kind === "lane_owner_missing" && recordId === lane.id));
  assert(audit.gaps.some(({ kind, recordId }) => kind === "stale_active_run" && recordId === "stale-current-run"));
  const malformed = { ...audit.lanes[0]!.decisions[0]!, expiresAt: "not-a-timestamp" };
  const malformedStore = { listLanes: () => [lane], listDecisions: () => [malformed] } as unknown as import("./store.ts").PlatformStore;
  assert.deepEqual(listEffectiveDecisions(malformedStore, now), []);
  for (const coverage of Object.values(audit.entityCoverage)) {
    assert.equal(coverage.represented, false);
    assert.equal(coverage.observedCount, 0);
  }
  assert.deepEqual(listCurrentCheckpoints(store), []);
  assert.equal(listEffectiveDecisions(store, now, lane.id).length, 1);
  const api = await client.request<{ effectiveDecisionCount: number }>("GET", "/v1/current-state");
  assert.equal(typeof api.effectiveDecisionCount, "number");
  const asOf = await client.request<{ generatedAt: string }>("GET", "/v1/current-state?asOf=2026-12-20T00:00:00Z");
  assert.equal(asOf.generatedAt, "2026-12-20T00:00:00.000Z");
  await assert.rejects(client.request("GET", "/v1/current-state?asOf=invalid"), { status: 400 });
  assert.equal((await cliJson<{ activeLaneCount: number }>("current", "state")).activeLaneCount, 1);
  assert.equal((await cliJson<{ generatedAt: string }>("current", "state", "--as-of", "2026-12-20T00:00:00Z")).generatedAt, "2026-12-20T00:00:00.000Z");

  store.upsertRun({ ...run, id: "historical-run", externalRunRef: "fixture-historical-run", status: "completed",
    completedAt: at(24).toISOString() });
  assert.deepEqual(readCurrentStateAudit(store, now), audit);

  store.upsertRun({ ...run, status: "completed", completedAt: now.toISOString() });
  const settled = readCurrentStateAudit(store, now);
  assert.notEqual(settled.revision, audit.revision);
  assert.equal(settled.activeRunCount, 0);
  assert.deepEqual(settled.lanes[0]?.activeRuns, []);
});

test("current-state checkpoints use the latest active row per kind", async (t) => {
  const { store } = await fixture(t);
  const active = store.setLaneRoster("fixture-current-checkpoint", { name: "Current checkpoint", ...coordinates("checkpoint-thread") });
  const paused = store.setLaneRoster("fixture-paused-checkpoint", { name: "Paused checkpoint", status: "paused", ...coordinates("paused-thread") });
  store.upsertAgent({ id: active.ownerAgentId!, hostId: active.ownerHost!, connectorKind: "t3", role: "manager",
    externalRef: "fixture-env/checkpoint-thread", label: active.name, status: "idle" });
  store.upsertAgent({ id: paused.ownerAgentId!, hostId: paused.ownerHost!, connectorKind: "t3", role: "manager",
    externalRef: "fixture-env/paused-thread", label: paused.name, status: "idle" });
  store.addCheckpointAsOwner("checkpoint-thread", { kind: "status", summary: "Current status" });
  store.addCheckpointAsOwner("paused-thread", { kind: "status", summary: "Paused status" });
  const current = listCurrentCheckpoints(store);
  assert.deepEqual(current.map(({ laneSlug }) => laneSlug), ["fixture-current-checkpoint"]);
  assert.deepEqual(Object.keys(current[0]!.checkpoints[0]!).includes("row_number"), false);
});

test("roster upserts share owner resolution, validation and write audit across CLI, HTTP and MCP", async (t) => {
  const { store, client, cliJson, call, mcp } = await fixture(t);
  const path = "/v1/lanes/fixture-lane/roster";
  const owner = coordinates("fixture-thread-1");
  const created = await cliJson<Lane>("lane", "set", "fixture-lane", "--name", "Fixture Lane", "--priority", "4",
    "--owner-host", owner.ownerHost, "--owner-env-id", owner.ownerEnvId, "--owner-thread-id", owner.ownerThreadId,
    "--project-paths", "/fixture/project-a, /fixture/project-b", "--repositories", "fixture/org-a,fixture/org-b",
    "--silent-hours", "36.5");
  assert.deepEqual(created, {
    id: created.id, slug: "fixture-lane", name: "Fixture Lane", status: "active", role: "lane",
    priorityRank: 4, ...owner, ownerAgentId: t3AgentId(owner.ownerHost, owner.ownerEnvId, owner.ownerThreadId), ownerHarness: null, group: null,
    parkedReason: null, projectPaths: ["/fixture/project-a", "/fixture/project-b"], repositories: ["fixture/org-a", "fixture/org-b"],
    silentThresholdHours: 36.5, createdAt: created.createdAt, updatedAt: created.createdAt,
  });
  assert.equal(store.getAgent(created.ownerAgentId!)?.lastSeenAt, null);
  const parked = await client.request<Lane>("PUT", path, { status: "paused", parkedReason: "Awaiting a new assignment" });
  assert.deepEqual(parked, { ...created, status: "paused", parkedReason: "Awaiting a new assignment" });
  assert.equal((await client.request<Lane>("PUT", "/v1/lanes/fixture-http/roster", { name: "HTTP fixture" })).role, "lane");

  const second = coordinates("fixture-thread-2");
  const secondId = t3AgentId(second.ownerHost, second.ownerEnvId, second.ownerThreadId);
  const denied = await call("lane_set", { slug: created.slug, ownerAgentId: secondId });
  assert.equal(denied.result?.isError, true);
  assert.match(JSON.parse(denied.result!.content[0]!.text).error, /ostrom lane move/);
  await assert.rejects(client.request("PUT", path, { ...second, ownerAgentId: secondId }), { status: 400, message: /ostrom lane move/ });
  assert.equal((await mcp<Lane>("lane_set", { slug: "fixture-mcp", name: "MCP fixture", role: "observer" })).role, "observer");

  const cleared = await mcp<Lane>("lane_set", { slug: created.slug, parkedReason: null, silentThresholdHours: null });
  assert.deepEqual(cleared, { ...parked, parkedReason: null, silentThresholdHours: null });
  await client.request("PUT", path, { parkedReason: "Paused", silentThresholdHours: 12 });
  assert.deepEqual(await cliJson<Lane>("lane", "set", created.slug, "--parked-reason", "none", "--silent-hours", "default",
    "--project-paths", "", "--repositories", ""), { ...cleared, projectPaths: [], repositories: [] });

  for (const input of [
    { role: "manager" }, { silentThresholdHours: 0 }, { silentThresholdHours: "24" }, { priorityRank: 1.5 },
    { status: "parked" }, { parkedReason: 12 }, { projectPaths: [" /fixture/project"] }, { repositories: [""] },
    { ownerHost: second.ownerHost }, { ...second, ownerAgentId: created.ownerAgentId },
  ]) await assert.rejects(client.request("PUT", path, input), { status: 400 });
  await assert.rejects(client.request("PUT", "/v1/lanes/fixture-missing/roster", { role: "lane" }), { status: 400 });
  await assert.rejects(client.request("PUT", "/v1/lanes/%2F/roster", { name: "Invalid slug" }), { status: 400 });
  await assert.rejects(client.request("POST", "/v1/lanes", { slug: "checkin", name: "Reserved" }), { status: 400 });
  assert.equal((await call("lane_set", { slug: created.slug, caller_thread: second.ownerThreadId })).error?.data.code, "caller_identity_forbidden");
  assert.equal((await call("lane_set", { slug: created.slug, silentThresholdHours: 0 })).error?.data.code, "invalid_params");
  for (const surface of ["cli", "mcp", "http"] as const) {
    const entry: CapabilityWriteAuditEntry | undefined = store.listCapabilityWriteAudit({ interface: surface }).find(({ capabilityId, outcome, targetId }) =>
      capabilityId === "CAP-82" && outcome === "succeeded" && targetId === created.slug);
    assert(entry);
    assert.equal(entry.capabilityName, "lane_set");
    assert.equal(entry.actor, surface === "http" ? "operator socket" : "fixture-operator");
  }
  assert(store.listCapabilityWriteAudit({ interface: "http" }).some(({ capabilityId, outcome, errorCode }) =>
    capabilityId === "CAP-82" && outcome === "failed" && errorCode === "invalid_request"));
});

test("check-in reports activity and owner work and joins thread context on both lane routes", async (t) => {
  const { store, client, mcp, cli, cliJson, setClock, at, now } = await fixture(t);
  const observed = at(1);
  const context: ThreadContextMetric = { host: "fixture-host", threadId: "fixture-thread-chief", tokens: 350,
    maxTokens: 512, pct: 68.4, updatedAt: observed.toISOString() };
  const queries = new Map([
    ["fleet_thread_context_tokens", "350"],
    ["fleet_thread_context_max_tokens", "512"],
    ["fleet_thread_context_updated_timestamp_seconds", String(+observed / 1000)],
  ]);
  const readHostMetrics = hostMetricsReader({ OSTROM_PROMETHEUS_URL: "https://fixture-prometheus.example.test" }, async (request) => {
    const url = new URL(String(request));
    const value = queries.get(url.searchParams.get("query") ?? "");
    const result = value === undefined ? [] : [
      { metric: { host: context.host, thread: context.threadId }, value: [+observed / 1000, value] },
      { metric: { host: "fixture-other-host", thread: context.threadId }, value: [+observed / 1000, value === "350" ? "200" : value] },
    ];
    return Response.json({ status: "success", data: { resultType: "vector", result } });
  });
  const readWithMetrics = async <T>(path: string) => (await dispatchPlatformRequest(store, "GET", path, async () => undefined,
    undefined, { readHostMetrics, build: unknownBuild, readAvailability: availabilityReader({}), readQualityAudits: async () => ({ status: "unconfigured", audits: [] }) })).body as T;

  setClock(40);
  store.createLane({ slug: "fixture-chief", name: "Fixture Chief PM", role: "chief_pm", priorityRank: 100, ...coordinates(context.threadId) });
  const lane = store.setLaneRoster("fixture-checkin", { name: "Fixture Check-in", ...coordinates("fixture-thread-1") });
  store.setLaneRoster("fixture-parked", { name: "Fixture Parked", status: "archived", priorityRank: -2 });
  const custom = store.setLaneRoster("fixture-custom", { name: "Fixture Custom", priorityRank: 2, silentThresholdHours: 48,
    ...coordinates("fixture-thread-2") });
  const goal = store.setGoal({ laneId: lane.id, statement: "Ship fixture", metricName: "releases", metricTarget: 2, metricCurrent: 1 });
  const customGoal = store.setGoal({ laneId: custom.id, statement: "Check custom threshold", metricName: "checks", metricTarget: 1 });
  store.upsertAgent({ id: lane.ownerAgentId!, hostId: lane.ownerHost!, connectorKind: "t3", role: "manager",
    externalRef: "fixture-env/fixture-thread-1", label: lane.name, status: "idle", lastSeenAt: at(35).toISOString() });
  setClock(30);
  store.upsertRun({ id: "fixture-completed", agentId: lane.ownerAgentId!, connectorKind: "t3", hostId: lane.ownerHost!,
    externalRunRef: "fixture-run", status: "completed", completedAt: at(30).toISOString() });
  setClock(28.4);
  const { id, kind, summary, refId, createdAt } = store.addCheckpointAsOwner("fixture-thread-1",
    { kind: "status", summary: "Fixture update", refId: "fixture-ref" });
  setClock(0);
  store.recordPolicyEvent({ ruleCode: "two_failure_stop", laneId: lane.id, summary: "Fixture alert" });
  store.recordPolicyEvent({ ruleCode: "goal_stale", laneId: lane.id, summary: "Fixture triage" });
  store.createDecision({ authority: "owner", category: "release", urgency: "digest", title: "Approve fixture",
    recommendation: "Approve", requestedBy: "fixture-manager", laneId: lane.id });

  const active = await client.request<LaneCheckinResponse>("GET", "/v1/lanes/checkin");
  assert.equal(active.alertSourceStatus, "unconfigured");
  const alertDetail = await client.request<import("./types.ts").LaneDetailResponse>("GET", "/v1/lanes/fixture-checkin/detail");
  assert.equal(alertDetail.alertSourceStatus, active.alertSourceStatus);
  assert.deepEqual(alertDetail.monitoringAlerts, []);
  await assert.rejects(client.request("PUT", "/v1/lanes/checkin"), { status: 404 });
  assert.deepEqual(active.lanes.map(({ lane }) => lane.slug), ["fixture-chief", "fixture-checkin", "fixture-custom"]);
  assert.equal(active.lanes[0]?.context, null);
  assert.equal(active.lanes[0]?.isSilent, false);
  assert.equal(active.lanes[2]?.lastActivityAt, customGoal.updatedAt);
  assert.equal(active.lanes[2]?.silentHours, 40);
  assert.equal(active.lanes[2]?.isSilent, false);
  const checkin = active.lanes[1]!;
  assert.deepEqual(checkin.goal, { id: goal.id, statement: goal.statement, metricName: goal.metricName,
    metricCurrent: goal.metricCurrent, metricTarget: goal.metricTarget, metricUnit: goal.metricUnit,
    weekStart: goal.weekStart, completedAt: goal.completedAt });
  assert.deepEqual(checkin.latestCheckpoint, { id, kind, summary, refId, createdAt });
  assert.equal(checkin.lastActivityAt, createdAt);
  assert.equal(checkin.silentHours, 28.4);
  assert.equal(checkin.thresholdHours, 24);
  assert.equal(checkin.isSilent, true);
  assert.equal(checkin.activeRuns, 0);
  assert.equal(checkin.pendingOwnerDecisions, 1);
  assert.equal(checkin.openAlerts, 1);
  assert.deepEqual(checkin.firingAlerts, []);
  assert.equal(checkin.context, null);

  const readAll = await mcp<LaneCheckinResponse>("lane_checkin", { include_parked: true, silent_hours: 32 });
  assert.deepEqual(readAll.lanes.map(({ lane, thresholdHours }) => [lane.slug, thresholdHours]), [
    ["fixture-chief", 32], ["fixture-checkin", 32], ["fixture-custom", 48], ["fixture-parked", 32],
  ]);
  assert.equal(readAll.lanes[1]?.isSilent, false);
  assert.equal(readAll.lanes[3]?.isSilent, false);
  assert.deepEqual((await cliJson<LaneCheckinResponse>("lane", "checkin", "--silent-hours", "32", "--include-parked")).lanes, readAll.lanes);
  const table = await cli("lane", "checkin");
  assert.match(table, /^Lane\tRole\tStatus/m);
  assert.match(table, /fixture-chief\tchief_pm\tactive/);
  assert.equal(table.split("\n").find((row) => row.startsWith("fixture-checkin\t"))?.split("\t")[6], "1");
  assert.doesNotMatch(table, /fixture-parked/);
  assert.equal(store.readLaneCheckin({ now }).lanes[1]?.lastActivityAt, createdAt);
  const withMetrics = await readWithMetrics<LaneCheckinResponse>("/v1/lanes/checkin");
  assert.deepEqual(withMetrics.lanes[0]?.context, context);
  assert.equal(withMetrics.lanes[1]?.context, null);
  const detail = await readWithMetrics<ReturnType<typeof readLaneDetail>>("/v1/lanes/fixture-chief/detail");
  assert.deepEqual(detail.context, context);
  await assert.rejects(client.request("GET", "/v1/lanes/checkin?silentHours=0"), { status: 400 });
  await assert.rejects(client.request("GET", "/v1/lanes/checkin?includeParked=invalid"), { status: 400 });
});

test("check-in counts firing alerts by lane or host and reports alert availability after cache expiry", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let mode: "firing" | "empty" | "all-down" | "alerts-down" = "firing";
  const prometheus = createServer((request, response) => {
    const path = request.url?.split("?")[0];
    response.setHeader("Content-Type", "application/json");
    if (mode === "all-down" || (mode === "alerts-down" && (path === "/api/v1/alerts" || path === "/api/v2/alerts"))) {
      response.writeHead(503).end();
      return;
    }
    if (path === "/api/v2/alerts") {
      if (mode === "empty") response.end("[]");
      else response.writeHead(503).end();
      return;
    }
    if (path === "/api/v1/alerts") {
      const alerts = [
        { alertname: "FixtureHostAlert", host: "FIXTURE-HOST" },
        { alertname: "FixtureLaneAlert", lane: "FIXTURE-CHECKIN", host: "fixture-host" },
        { alertname: "FixtureLaneAlert", lane: "fixture-checkin", instance: "second" },
        { alertname: "FixtureLaneOtherAlert", lane: "fixture-checkin" },
        { alertname: "UnrelatedHostAlert", host: "other-host" },
        { alertname: "UnrelatedLaneAlert", lane: "other-lane", host: "fixture-host" },
      ].map((labels) => ({ state: "firing", labels }));
      response.end(JSON.stringify({ status: "success", data: { alerts } }));
    } else {
      response.end(JSON.stringify({ status: "success", data: { resultType: "vector", result: [] } }));
    }
  });
  await new Promise<void>((resolve) => { prometheus.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise<void>((resolve, reject) => {
    prometheus.close((error) => error ? reject(error) : resolve());
  }));
  const address = prometheus.address();
  assert(address && typeof address !== "string");
  const monitorUrl = `http://127.0.0.1:${address.port}`;
  const { store, client, cli, cliJson, mcp } = await fixture(t, {
    OSTROM_PROMETHEUS_URL: monitorUrl, OSTROM_ALERTMANAGER_URL: monitorUrl,
  });
  const lane = store.setLaneRoster("fixture-checkin", { name: "Fixture Check-in", ...coordinates("fixture-thread-1") });
  store.setLaneRoster("fixture-shared", { name: "Fixture Shared", ...coordinates("fixture-thread-2") });
  store.setLaneRoster("fixture-unowned", { name: "Fixture Unowned" });
  store.recordPolicyEvent({ ruleCode: "two_failure_stop", laneId: lane.id, summary: "Fixture policy alert" });

  const checkin = () => client.request<LaneCheckinResponse>("GET", "/v1/lanes/checkin");
  const { lanes, alertSourceStatus } = await checkin();
  assert.equal(alertSourceStatus, "observed");
  const bySlug = new Map(lanes.map((entry) => [entry.lane.slug, entry]));
  for (const [slug, openAlerts, names] of [
    ["fixture-checkin", 5, ["FixtureHostAlert", "FixtureLaneAlert", "FixtureLaneAlert", "FixtureLaneOtherAlert"]],
    ["fixture-shared", 1, ["FixtureHostAlert"]],
    ["fixture-unowned", 0, []],
  ] as const) {
    const entry = bySlug.get(slug);
    assert(entry);
    const detail = await client.request<import("./types.ts").LaneDetailResponse>("GET", `/v1/lanes/${slug}/detail`);
    assert.equal(detail.alertSourceStatus, alertSourceStatus);
    assert.deepEqual(detail.monitoringAlerts, entry.firingAlerts);
    assert.equal(entry.openAlerts, openAlerts);
    assert.deepEqual(entry.firingAlerts.map(({ name }) => name), names);
  }

  const table = await cli("lane", "checkin");
  assert(Buffer.byteLength(table) < 20 * 1024);
  const alertCells = (output: string) => {
    const [header, ...rows] = output.trimEnd().split("\n").map((row) => row.split("\t"));
    const alertsColumn = header!.indexOf("Alerts");
    return Object.fromEntries(rows.map((row) => [row[0], row[alertsColumn]]));
  };
  assert.deepEqual(alertCells(table), {
    "fixture-checkin": "5 (FixtureHostAlert, FixtureLaneAlert +1)",
    "fixture-shared": "1 (FixtureHostAlert)",
    "fixture-unowned": "0",
  });

  for (const [nextMode, status, suffix] of [
    ["empty", "observed", ""],
    ["all-down", "unavailable", " (alerts unavailable)"],
    ["alerts-down", "unavailable", " (alerts unavailable)"],
  ] as const) {
    mode = nextMode;
    t.mock.timers.tick(30_000);
    const result = await checkin();
    assert.equal(result.alertSourceStatus, status, mode);
    const detail = await client.request<import("./types.ts").LaneDetailResponse>("GET", "/v1/lanes/fixture-checkin/detail");
    assert.equal(detail.alertSourceStatus, status);
    assert.deepEqual(detail.monitoringAlerts, []);
    assert.deepEqual(result.lanes.map(({ openAlerts, firingAlerts }) => [openAlerts, firingAlerts]), [[1, []], [0, []], [0, []]], mode);
    assert.equal((await cliJson<LaneCheckinResponse>("lane", "checkin")).alertSourceStatus, status, mode);
    assert.equal((await mcp<LaneCheckinResponse>("lane_checkin")).alertSourceStatus, status, mode);
    assert.deepEqual(alertCells(await cli("lane", "checkin")), {
      "fixture-checkin": `1${suffix}`, "fixture-shared": `0${suffix}`, "fixture-unowned": `0${suffix}`,
    }, mode);
    for (const path of ["/v1/health/summary", "/v1/dashboard"]) {
      const { hostMetrics } = await client.request<{ hostMetrics: HostMetricsReadout | null }>("GET", path);
      if (mode === "all-down") {
        assert.equal(hostMetrics, null, path);
      } else {
        assert.equal(hostMetrics?.hostsAvailable, true, path);
        assert.equal(hostMetrics?.alertsAvailable, mode === "empty", path);
        assert.deepEqual(hostMetrics?.alerts, [], path);
      }
    }
  }
});

test("peers render as a deterministic seven-column table on all three interfaces", async (t) => {
  const { store, client, cli, cliJson, mcp, now } = await fixture(t);
  store.setLaneRoster("fixture-z", { name: "Fixture | tools\r\nLane", priorityRank: 1, ...coordinates("fixture-thread-1"),
    projectPaths: ["/fixture/project-a", "/fixture/project-b"], repositories: ["fixture/one", "fixture/two"] });
  store.setLaneRoster("fixture-a", { name: "Fixture paused", role: "observer", status: "paused", priorityRank: 1, parkedReason: "Wait | later",
    projectPaths: ["/fixture/hidden"], repositories: ["fixture/parked"] });
  store.setLaneRoster("fixture-b", { name: "Fixture archived", status: "archived", priorityRank: 2, parkedReason: "Archived" });
  store.createLane({ slug: "fixture-chief", name: "Fixture Chief PM", role: "chief_pm", priorityRank: 100 });
  const expected: Omit<PeersMarkdownResponse, "peers" | "truncated"> = {
    generatedAt: now.toISOString(), laneCount: 4, activeCount: 2, parkedCount: 2,
    markdown: [
      "| Name | Host | environmentId | threadId | State | Project | Repository |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      "| Fixture Chief PM |  |  |  | active |  |  |",
      "| Fixture paused |  |  |  | parked |  | fixture/parked (Wait \\| later) |",
      "| Fixture \\| tools<br>Lane | fixture-host | fixture-env | fixture-thread-1 | active | /fixture/project-a;/fixture/project-b | fixture/one; fixture/two |",
      "| Fixture archived |  |  |  | parked |  | Archived |",
      "",
    ].join("\n"),
  };
  for (const result of [store.renderPeersMarkdown(now), await client.request<PeersMarkdownResponse>("GET", "/v1/roster/peers"),
    await mcp<PeersMarkdownResponse>("roster_render_peers"), await cliJson<PeersMarkdownResponse>("roster", "peers")]) {
    const { peers, truncated, ...legacy } = result;
    assert(Number.isFinite(Date.parse(legacy.generatedAt)));
    assert.deepEqual(legacy, { ...expected, generatedAt: legacy.generatedAt });
    assert.equal(truncated, false);
    assert.deepEqual(peers.map(({ slug, host, environmentId, threadId, role, status, projectPaths, repositories }) =>
      [slug, host, environmentId, threadId, role, status, projectPaths, repositories]), [
      ["fixture-chief", null, null, null, "chief_pm", "active", [], []],
      ["fixture-a", null, null, null, "observer", "paused", ["/fixture/hidden"], ["fixture/parked"]],
      ["fixture-z", "fixture-host", "fixture-env", "fixture-thread-1", "lane", "active",
        ["/fixture/project-a", "/fixture/project-b"], ["fixture/one", "fixture/two"]],
      ["fixture-b", null, null, null, "lane", "archived", [], []],
    ]);
  }
  assert.equal(await cli("roster", "peers"), expected.markdown);
  const limited = await cliJson<PeersMarkdownResponse>("roster", "peers", "--limit", "2");
  assert.equal(limited.truncated, true);
  assert.equal(limited.laneCount, 4);
  assert.deepEqual(limited.peers.map(({ slug }) => slug), ["fixture-chief", "fixture-a"]);
  assert.equal(limited.markdown, expected.markdown.split("\n").slice(0, 4).join("\n") + "\n");
});

test("structured peers are capped even when Markdown is unrestricted", async (t) => {
  const { store, client } = await fixture(t);
  for (let index = 0; index <= 200; index++) {
    store.setLaneRoster(`fixture-${index}`, { name: `Fixture ${index}`, priorityRank: index + 1 });
  }
  const path = "/v1/roster/peers";
  const response = await client.request<PeersMarkdownResponse>("GET", path);
  assert.equal(response.laneCount, 201);
  assert.equal(response.peers.length, 200);
  assert.equal(response.truncated, true);
  assert.match(response.markdown, /\| Fixture 200 \|/);
  await assert.rejects(client.request("GET", path + "?limit=201"), { status: 400 });
});

test("peer source requires an exact environment and a complete T3 owner listing", async (t) => {
  const { store, now, at } = await fixture(t);
  const threadId = "fixture-exact-owner";
  store.setLaneRoster("fixture-owner", { name: "Fixture Owner", ...coordinates(threadId) });
  const source = () => store.renderPeersMarkdown(now).peers[0]!.source;
  const unknown = { status: "unknown", connectionState: null, lastCompleteOwnerListingAt: null, ownerListed: null };
  assert.deepEqual(source(), unknown);
  const host = { hostId: "fixture-host", label: "Fixture", mcpUrl: "http://fixture.invalid/mcp", originNamespace: null,
    environmentId: "fixture-env", connectionState: "connected" as const, lastReconciledAt: now.toISOString() };
  store.upsertT3HostState(host);
  const connectedUnknown = { ...unknown, connectionState: "connected" };
  assert.deepEqual(source(), connectedUnknown);
  const observedAt = at(4).toISOString();
  const thread = { threadId, title: "Fixture Owner", parentThreadId: null, relationshipToParent: null, settled: false };
  store.syncLaneOwnersFromT3(host.hostId, host.environmentId, [thread], { observedAt, completeThreadList: false });
  assert.deepEqual(source(), connectedUnknown);
  store.syncLaneOwnersFromT3(host.hostId, host.environmentId, [], { observedAt });
  assert.deepEqual(source(), { status: "observed", connectionState: "connected", lastCompleteOwnerListingAt: observedAt,
    ownerListed: false });
  store.syncLaneOwnersFromT3(host.hostId, host.environmentId, [thread], { observedAt });
  const observed = { status: "observed", connectionState: "connected", lastCompleteOwnerListingAt: observedAt, ownerListed: true };
  assert.deepEqual(source(), observed);
  store.upsertT3HostState({ ...host, partialCoverage: true });
  assert.deepEqual(source(), { ...observed, status: "unknown" });
  store.upsertT3HostState({ ...host, connectionState: "stale" });
  assert.deepEqual(source(), { ...observed, status: "stale", connectionState: "stale" });
  store.upsertT3HostState({ ...host, connectionState: "auth_expired" });
  assert.deepEqual(source(), { ...observed, status: "unavailable", connectionState: "auth_expired" });
  store.upsertT3HostState({ ...host, environmentId: "fixture-new-env" });
  assert.deepEqual(source(), unknown);
});

test("the nudge feed selects silent active lanes with routable owners and no live runs", async (t) => {
  const { store, client, mcp, cliJson, now, at, setClock } = await fixture(t, { OSTROM_SILENT_LANE_HOURS: "26" });
  setClock(50);
  const silent = store.setLaneRoster("fixture-silent", { name: "Fixture Silent", ...coordinates("fixture-thread-silent") });
  store.setLaneRoster("fixture-never", { name: "Fixture Never", ...coordinates("fixture-thread-never"), priorityRank: 2 });
  const recent = store.setLaneRoster("fixture-recent", { name: "Fixture Recent", ...coordinates("fixture-thread-recent") });
  const busy = store.setLaneRoster("fixture-busy", { name: "Fixture Busy", ...coordinates("fixture-thread-busy") });
  store.setLaneRoster("fixture-unowned", { name: "Fixture Unowned" });
  store.createLane({ slug: "fixture-chief", name: "Fixture Chief PM", role: "chief_pm", ...coordinates("fixture-thread-chief") });
  store.setLaneRoster("fixture-observer", { name: "Fixture Observer", role: "observer", ...coordinates("fixture-thread-observer") });
  store.setLaneRoster("fixture-parked", { name: "Fixture Parked", status: "paused", ...coordinates("fixture-thread-parked") });
  store.upsertRun({ id: "fixture-busy-run", agentId: busy.ownerAgentId!, connectorKind: "t3", hostId: busy.ownerHost!,
    externalRunRef: "fixture-run", status: "waiting_input" });
  setClock(28.4);
  const checkpoint = store.addCheckpointAsOwner(silent.ownerThreadId!, { kind: "ack", summary: "Fixture ack" });
  setClock(25);
  store.upsertAgent({ id: recent.ownerAgentId!, role: "manager", connectorKind: "t3", hostId: recent.ownerHost!,
    externalRef: "fixture-env/fixture-thread-recent", label: recent.name, status: "idle", lastSeenAt: at(25).toISOString() });
  const busyCheckin = store.readLaneCheckin({ now }).lanes.find(({ lane }) => lane.slug === busy.slug);
  assert.equal(busyCheckin?.isSilent, true);
  assert.equal(busyCheckin?.activeRuns, 1);
  const candidates = store.readLaneNudgeCandidates({ now }).candidates;
  assert.deepEqual(candidates, [
    { slug: silent.slug, name: silent.name, ...coordinates("fixture-thread-silent"), lastActivityAt: checkpoint.createdAt,
      silentHours: 28.4, thresholdHours: 26, latestCheckpointAt: checkpoint.createdAt,
      reason: "No checkpoint or agent activity in 28.4h (threshold 26h); no active runs.", suggestedMcpTool: "checkpoint_add" },
    { slug: "fixture-never", name: "Fixture Never", ...coordinates("fixture-thread-never"), lastActivityAt: null,
      silentHours: null, thresholdHours: 26, latestCheckpointAt: null,
      reason: "No recorded activity yet (threshold 26h); no active runs.", suggestedMcpTool: "checkpoint_add" },
  ]);
  assert.deepEqual(store.readLaneNudgeCandidates({ now }).candidates, candidates);
  assert.deepEqual((await client.request<LaneNudgesResponse>("GET", "/v1/lanes/nudges")).candidates, candidates);
  for (const response of [
    await client.request<LaneNudgesResponse>("GET", "/v1/lanes/nudges?silentHours=40"),
    await mcp<LaneNudgesResponse>("lane_nudge_candidates", { silent_hours: 40 }),
    await cliJson<LaneNudgesResponse>("lane", "nudges", "--silent-hours", "40"),
  ]) assert.deepEqual(response.candidates, [{ ...candidates[1], thresholdHours: 40,
    reason: "No recorded activity yet (threshold 40h); no active runs." }]);
  assert.equal(store.listCheckpoints().length, 1);
  assert.equal(store.listCapabilityWriteAudit().length, 0);
});
