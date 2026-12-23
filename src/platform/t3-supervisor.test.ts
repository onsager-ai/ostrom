import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { loadToken, saveToken, T3McpClient } from "../connectors/t3/index.ts";
import type { T3MilestoneEvent, T3MilestoneName } from "../connectors/t3/index.ts";
import { runPlatformCli } from "./cli.ts";
import { heldT3Collector, loadPlatformHosts } from "./config.ts";
import { createServerWritePolicyConfig, verifyOwnerActor } from "./m4-write-policy.ts";
import { evaluatePolicyAndHealth, readPlatformHealth } from "./policy-observer.ts";
import { PlatformStore, t3AgentId } from "./store.ts";
import type { T3ThreadSnapshot } from "./store.ts";
import { reconcileT3HostOnce, T3HostSupervisor } from "./t3-supervisor.ts";

const time = "2026-11-27T01:00:00.000Z";
const later = "2026-11-27T01:01:00.000Z";
const prKey = { host: "forge.example", repository: "org/repo", number: 17 };

type Rpc = { id: number; method: string; params: {
  name: string; cursor?: string; arguments: {
    action?: string; requestId?: string; cursor?: number; threadId?: string;
    allProjects?: boolean; includeSubagents?: boolean; limit?: number; runLimit?: number; settled?: boolean; statuses?: string[];
  };
} };
type FixtureRun = { runId: string; status: string; startedAt: string; completedAt: string; model: string };

function idleThread(threadId: string, latestRunId: string | null = "run") {
  return { threadId, title: threadId, status: "idle", settled: false, latestRunId,
    parentThreadId: null as string | null, relationshipToParent: null as string | null,
    updatedAt: time, activeRunId: null, pendingRequestCount: 0 };
}

function frame(response: ServerResponse, name: string, params: unknown): void {
  const message = { jsonrpc: "2.0", method: "notifications/events/" + name, params };
  response.write("data: " + JSON.stringify(message) + "\n\n");
}

async function mockHost(id: string, options: { deny?: number; polling?: boolean; threads?: ReturnType<typeof idleThread>[] } = {}) {
  let epoch = 1;
  let activity = 0;
  let environmentReads = 0;
  const listRequests: Rpc["params"]["arguments"][] = [];
  const calls: string[] = [];
  const runLimits: (number | undefined)[] = [];
  let requests = 0;
  let threadReads = 0;
  const newerRuns: FixtureRun[] = [];
  let settledRuns: FixtureRun[] | undefined;
  let threadReadFailure: "structured" | "text" | "transient" | undefined;
  let nextEnvironment: Promise<void> | undefined;
  let runStatus = "waiting";
  let prState = "open";
  let watching = true;
  const pending = new Map<string, "user_input" | "approval">(options.threads === undefined ? [["initial", "user_input"]] : []);
  const streams = new Map<string, ServerResponse>();
  const retained: { event: T3MilestoneEvent; position: number }[] = [];
  const streamOpens: { cursor: string | undefined; name: string }[] = [];
  const polls: { cursor: string | undefined; at: number; name: string }[] = [];
  const cursor = () => "epoch" + epoch + "." + activity;
  const truncated = (value?: string) => value != null && !value.startsWith("epoch" + epoch + ".");
  const server = createServer(async (request, response) => {
    try {
      assert.equal(request.url, "/mcp");
      assert.equal(request.headers.authorization, "Bearer fixture");
      let input = "";
      for await (const chunk of request.setEncoding("utf8")) input += chunk;
      const rpc = JSON.parse(input) as Rpc;
      const { name, arguments: args } = rpc.params;
      calls.push(name === "t3_pending_request" ? name + "/" + args.action : name);
      requests++;
      if (options.deny !== undefined) {
        response.writeHead(options.deny).end("Access revoked");
        return;
      }
      if (rpc.method === "events/stream") {
        if (options.polling) {
          response.writeHead(405).end();
          return;
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        streams.set(name, response);
        streamOpens.push({ cursor: rpc.params.cursor, name });
        response.once("close", () => { if (streams.get(name) === response) streams.delete(name); });
        const lost = truncated(rpc.params.cursor);
        const from = Number(rpc.params.cursor?.split(".")[1]);
        const replay = lost ? [] : retained.filter(({ event, position }) => event.type === name && position > from);
        frame(response, "active", { cursor: replay.length ? rpc.params.cursor : cursor(), truncated: lost, heartbeatMs: 15_000 });
        for (const { event, position } of replay) {
          frame(response, "event", { eventId: event.id, name, timestamp: event.occurredAt,
            cursor: "epoch" + epoch + "." + position, data: event });
        }
        return;
      }
      let result: unknown;
      if (rpc.method === "events/poll") {
        polls.push({ cursor: rpc.params.cursor, at: performance.now(), name });
        result = { events: [], cursor: cursor(), truncated: truncated(rpc.params.cursor), hasMore: false, nextPollMs: 200 };
      } else {
        let data: unknown;
        const thread = { threadId: "thread", title: id, status: settledRuns?.[0]?.status ?? runStatus,
          settled: settledRuns !== undefined, latestRunId: settledRuns?.[0]?.runId ?? "run",
          relationshipToParent: null, updatedAt: later, activeRunId: settledRuns || runStatus === "completed" ? null : "run",
          pendingRequestCount: pending.size };
        switch (name) {
          case "t3_environment_read":
            environmentReads++;
            await nextEnvironment;
            data = { environmentId: "env-" + id, serverVersion: "test" };
            break;
          case "t3_thread_list": {
            listRequests.push(args);
            const threads = (options.threads ?? [thread]).filter((item) =>
              (args.settled === undefined || item.settled === args.settled)
              && (args.statuses === undefined || args.statuses.includes(item.status)));
            if (options.threads === undefined && args.cursor === undefined && threads.length > 0) {
              data = { threads: [], nextCursor: 1 };
              break;
            }
            const start = options.threads === undefined ? 0 : args.cursor ?? 0;
            const end = start + (args.limit ?? 50);
            data = { threads: threads.slice(start, end), nextCursor: end < threads.length ? end : null };
            break;
          }
          case "t3_thread_read":
            threadReads++;
            runLimits.push(args.runLimit);
            if (threadReadFailure !== undefined) {
              if (threadReadFailure === "transient") {
                response.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({
                  jsonrpc: "2.0", id: rpc.id, error: { code: -32000, data: { code: "thread_not_found" }, message: "Gone" },
                }));
                return;
              }
              const result = threadReadFailure === "text"
                ? { isError: true, content: [{ type: "text", text: "Thread thread is no longer available." }] }
                : { isError: true, content: [], structuredContent: { code: "thread_not_found", message: "Gone" } };
              response.writeHead(200, { "content-type": "application/json" })
                .end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
              return;
            }
            if (options.threads !== undefined) {
              const listed = options.threads.find(({ threadId }) => threadId === args.threadId);
              assert(listed, "unexpected thread detail read");
              const waiting = listed.status === "waiting";
              data = { thread: listed, recentRuns: listed.latestRunId === null ? [] : [{
                runId: listed.latestRunId, status: waiting ? "waiting" : "completed",
                startedAt: time, completedAt: waiting ? null : listed.updatedAt, model: "test",
              }] };
              break;
            }
            const runs = settledRuns ?? [{ runId: "run", status: runStatus, startedAt: time,
              completedAt: runStatus === "completed" ? later : null, model: "test" }];
            data = { thread, recentRuns: [...newerRuns, ...runs].slice(0, args.runLimit) };
            break;
          case "t3_pending_request":
            data = args.action === "list" ? { requestIds: [...pending].filter(([, kind]) => kind === "user_input").map(([key]) => key) }
              : { requestId: args.requestId, questions: [{ question: "Continue?" }] };
            break;
          case "list_thread_pull_requests":
            data = { pullRequests: options.threads === undefined ? [{ ...prKey, url: "https://forge.example/org/repo/pull/17", source: "manual", state: prState,
              watching, title: "Fix", headBranch: "fix", baseBranch: "main", isDraft: false }] : [], nextCursor: null };
            break;
          default:
            throw new Error("unexpected mock tool " + name);
        }
        result = { structuredContent: data, content: [] };
      }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
    } catch (error) {
      response.writeHead(500).end(String(error));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");

  function stream(name: T3MilestoneName): ServerResponse {
    const response = streams.get(name);
    assert(response, "missing stream " + name);
    return response;
  }

  return {
    host: { id, label: id, mcpUrl: "http://127.0.0.1:" + address.port + "/mcp" },
    get streamCount() { return streams.size; },
    get environmentReads() { return environmentReads; },
    listRequests,
    calls, runLimits, newerRuns,
    get threadReads() { return threadReads; },
    get requests() { return requests; },
    polls,
    streamOpens,
    pending,
    setStatus: (status: string) => { runStatus = status; },
    setPrState: (state: string) => { prState = state; },
    setSettledRuns: (runs: FixtureRun[]) => {
      settledRuns = runs;
      pending.clear();
      watching = false;
    },
    failThreadRead: (failure: typeof threadReadFailure) => { threadReadFailure = failure; },
    pauseEnvironment: (promise: Promise<void>) => { nextEnvironment = promise; },
    rotate: () => { epoch++; activity = 0; retained.length = 0; },
    heartbeat: () => { frame(stream("thread.run_settled"), "heartbeat", { cursor: cursor() }); },
    disconnect: () => { for (const response of streams.values()) response.end(); },
    revoke: () => { frame(stream("thread.run_settled"), "error", { error: { code: -32000, message: "Access revoked" } }); },
    gap: () => { frame(stream("thread.run_settled"), "active", { cursor: cursor(), truncated: true, heartbeatMs: 15_000 }); },
    retain(event: T3MilestoneEvent) { retained.push({ event, position: ++activity }); },
    emit(event: T3MilestoneEvent) {
      activity++;
      if (event.type === "pr.watch_wake" && event.watchEnded) watching = false;
      frame(stream(event.type), "event", { eventId: event.id, name: event.type, timestamp: event.occurredAt,
        cursor: cursor(), data: event });
    },
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

async function eventually(condition: () => boolean | undefined) {
  const deadline = performance.now() + 6_000;
  while (!condition()) {
    if (performance.now() >= deadline) assert.fail("mock T3 state did not converge");
    await delay(10);
  }
}

function envelope(id: string) {
  return { id, occurredAt: later, projectId: null, threadId: "thread", parentThreadId: null,
    actor: { type: "agent" as const }, isSubagentChild: false };
}

test("a hold selects one explicit host and excludes automation, history and other hosts", async (t) => {
  const [east, west] = await Promise.all([mockHost("east"), mockHost("west")]);
  const directory = await mkdtemp(join(tmpdir(), "ostrom-held-"));
  const store = PlatformStore.open(":memory:");
  let supervisor: T3HostSupervisor | undefined;
  t.after(async () => {
    await supervisor?.close();
    store.close();
    await Promise.all([east.close(), west.close(), rm(directory, { recursive: true, force: true })]);
  });
  const hosts = [west.host, east.host];
  const hold = { OSTROM_AUTOMATION_HOLD: "1" };
  const env = { ...hold, OSTROM_HELD_T3_HOST: "east", OSTROM_HELD_T3_ENVIRONMENT: "env-east" };
  assert.equal(heldT3Collector(hold, hosts), undefined);
  assert.throws(() => heldT3Collector(env, undefined));
  assert.throws(() => heldT3Collector({ ...env, OSTROM_AUTOMATION_HOLD: "0" }, hosts));
  assert.throws(() => heldT3Collector({ ...env, OSTROM_HELD_T3_HOST: "east,west" }, hosts));
  assert.throws(() => heldT3Collector({ ...hold, OSTROM_HELD_T3_HOST: "east" }, hosts));
  assert.throws(() => new T3HostSupervisor(store, hosts, { heldEnvironmentId: "env-east" }));
  const selected = heldT3Collector(env, hosts)!;
  const other = store.upsertT3HostState({ hostId: "west", label: "west", mcpUrl: west.host.mcpUrl,
    originNamespace: null, connectionState: "connected" });
  const lane = store.createLane({ slug: "fixture", name: "Fixture", ownerHost: "east",
    ownerEnvId: "env-east", ownerThreadId: "thread" });
  store.upsertT3HostState({ hostId: "east", label: "east", mcpUrl: east.host.mcpUrl,
    originNamespace: null, connectionState: "disconnected" });
  store.setT3Cursor("east", "thread.run_settled", "saved");
  await saveToken("east", { accessToken: "fixture", expiresAt: Date.now() + 60_000 }, directory);
  supervisor = new T3HostSupervisor(store, [selected.host], {
    tokensDir: directory, heldEnvironmentId: selected.environmentId,
  });
  await eventually(() => store.listT3HostStates().some((h) => h.hostId === "east" && h.connectionState === "connected"));
  await supervisor.close();
  supervisor = undefined;
  assert.equal(west.requests, 0);
  assert.deepEqual(store.listT3HostStates().find((h) => h.hostId === "west"), other);
  assert.deepEqual(store.getLaneBySlug("fixture"), lane);
  assert.equal(store.getT3Cursor("east", "thread.run_settled"), "saved");
  assert.deepEqual(store.listRuns().map((run) => run.status), ["waiting_input"]);
  assert.equal(store.listOpenT3Waits().length, 1);
  assert.deepEqual(store.listT3ThreadPrs(), []);
  assert.deepEqual(east.runLimits, [10]);
  assert.deepEqual(east.calls, ["t3_environment_read", "t3_thread_list", "t3_thread_list",
    "t3_thread_read", "t3_pending_request/list", "t3_pending_request/read"]);
  for (const args of east.listRequests) {
    assert.deepEqual(args.statuses, ["preparing", "queued", "starting", "running", "waiting"]);
  }
});

test("held snapshots include only current local roster owners after active work and read each once", async (t) => {
  const busy = { ...idleThread("busy"), status: "waiting", pendingRequestCount: 1 };
  const mock = await mockHost("east", { threads: [busy, idleThread("quiet"), idleThread("unassigned")] });
  const store = PlatformStore.open(":memory:");
  t.after(async () => { store.close(); await mock.close(); });
  const client = new T3McpClient(mock.host, "fixture");
  const refresh = (threadLimit: number) => reconcileT3HostOnce(client, store, mock.host,
    { heldEnvironmentId: "env-east", threadLimit });
  const owner = { ownerHost: "east", ownerEnvId: "env-east" };
  const quiet = store.createLane({ ...owner, slug: "a-quiet", name: "Quiet", ownerThreadId: "quiet" });
  store.createLane({ ...owner, slug: "busy", name: "Busy", ownerThreadId: "busy" });
  for (const status of ["paused", "archived"] as const) {
    store.createLane({ ...owner, slug: status, name: status, status, ownerThreadId: status });
  }
  store.createLane({ ...owner, slug: "remote", name: "Remote", ownerHost: "west", ownerThreadId: "remote" });
  store.createLane({ ...owner, slug: "other", name: "Other", ownerEnvId: "env-other", ownerThreadId: "other" });
  const roster = store.readRosterSnapshot();
  await refresh(1);
  assert.equal(store.getAgent(quiet.ownerAgentId!)?.status, "unknown");
  assert.equal(store.listOpenT3Waits()[0]?.threadId, "busy");
  await refresh(20);
  assert.equal(mock.threadReads, 3, "busy once per snapshot and quiet once despite overlapping sources");
  const observed = store.getAgent(quiet.ownerAgentId!)!;
  assert.equal(observed.status, "idle");
  assert.equal(observed.lastSeenAt, time);
  assert.equal(observed.laneId, null);
  assert.deepEqual(store.listRuns().map((run) => run.agentId), [t3AgentId("east", "env-east", "busy")]);
  assert.equal(store.listAgents().filter((agent) => agent.status === "unknown").length, 4);
  assert.equal(store.getAgent(t3AgentId("east", "env-east", "unassigned")), null);
  assert.deepEqual(store.readRosterSnapshot(), roster);
  assert.deepEqual(store.getLaneBySlug(quiet.slug), quiet);
  assert(!mock.calls.includes("list_thread_pull_requests"));
  assert.deepEqual(mock.polls, []);
});

test("held roster misses preserve uncertainty and a failed read cannot refresh the snapshot", async (t) => {
  const mock = await mockHost("east", { threads: [idleThread("quiet")] });
  const store = PlatformStore.open(":memory:");
  t.after(async () => { store.close(); await mock.close(); });
  const client = new T3McpClient(mock.host, "fixture");
  const lane = store.createLane({ slug: "quiet", name: "Quiet", ownerHost: "east",
    ownerEnvId: "env-east", ownerThreadId: "quiet" });
  const refresh = (at: string) => reconcileT3HostOnce(client, store, mock.host,
    { heldEnvironmentId: "env-east", now: () => new Date(at) });
  mock.failThreadRead("structured");
  await refresh(time);
  const agent = () => store.getAgent(lane.ownerAgentId!)!;
  assert.equal(agent().status, "unknown");
  assert.equal(agent().lastSeenAt, null);
  mock.failThreadRead(undefined);
  await refresh(later);
  assert.equal(agent().status, "idle");
  mock.failThreadRead("transient");
  await assert.rejects(refresh("2026-11-27T01:02:00.000Z"));
  assert.equal(store.listT3HostStates()[0]?.lastReconciledAt, later);
  assert.equal(agent().lastSeenAt, time);
  mock.failThreadRead("structured");
  await refresh("2026-11-27T01:03:00.000Z");
  assert.equal(agent().status, "unknown");
  assert.equal(agent().lastSeenAt, time);
  assert.deepEqual(store.listRuns(), []);
  assert.deepEqual(store.getLaneBySlug(lane.slug), lane);
});

test("held snapshots recover only outstanding work after restart and skip unrelated history", async (t) => {
  const mock = await mockHost("east");
  const directory = await mkdtemp(join(tmpdir(), "ostrom-held-"));
  const path = join(directory, "store.db");
  let store = PlatformStore.open(path);
  t.after(async () => {
    store.close();
    await mock.close();
    await rm(directory, { recursive: true, force: true });
  });
  const refresh = (heldEnvironmentId = "env-east") => reconcileT3HostOnce(
    new T3McpClient(mock.host, "fixture"), store, mock.host, { heldEnvironmentId });
  await assert.rejects(refresh("env-other"), /environment does not match/);
  assert.deepEqual(mock.calls, ["t3_environment_read"]);
  assert.deepEqual(store.listT3HostStates(), []);
  assert.equal((await refresh()).partialCoverage, true);
  assert.equal(store.listRuns({ active: true }).length, 1);
  assert.equal(store.listOpenT3Waits().length, 1);
  store.close();
  mock.setSettledRuns([
    { runId: "run", status: "completed", startedAt: time, completedAt: later, model: "test" },
    { runId: "older", status: "failed", startedAt: time, completedAt: time, model: "test" },
  ]);
  store = PlatformStore.open(path);
  assert.equal(store.listOpenT3Threads("east", "env-other").size, 0);
  assert.equal(store.listOpenT3Threads("west", "env-east").size, 0);
  await refresh();
  await refresh();
  assert.equal(mock.threadReads, 2);
  assert.deepEqual(mock.runLimits, [10, 10]);
  assert.deepEqual(store.listRuns().map((run) => [run.externalRunRef, run.status]), [["run", "completed"]]);
  assert.deepEqual(store.listOpenT3Waits(), []);
  assert.deepEqual(mock.polls, []);
  assert.deepEqual(mock.streamOpens, []);
});

test("held snapshots find the exact live run and its settlement behind a cancelled queue entry", async (t) => {
  const mock = await mockHost("east");
  const store = PlatformStore.open(":memory:");
  t.after(async () => { store.close(); await mock.close(); });
  const client = new T3McpClient(mock.host, "fixture");
  const refresh = () => reconcileT3HostOnce(client, store, mock.host, { heldEnvironmentId: "env-east" });
  mock.pending.clear();
  mock.setStatus("running");
  mock.newerRuns.push({ runId: "cancelled-queue", status: "cancelled", startedAt: later, completedAt: later, model: "other" });
  await refresh();
  assert.deepEqual(store.listRuns({ active: true }).map((run) => [run.externalRunRef, run.status, run.model]),
    [["run", "running", "test"]]);
  assert.equal(store.listAgents()[0]?.status, "active");
  mock.setSettledRuns([
    { runId: "run", status: "completed", startedAt: time, completedAt: later, model: "test" },
    { runId: "history", status: "failed", startedAt: time, completedAt: time, model: "other" },
  ]);
  await refresh();
  await refresh();
  assert.deepEqual(store.listRuns().map((run) => [run.externalRunRef, run.status, run.completedAt]),
    [["run", "completed", later]]);
  assert.deepEqual(store.listRuns({ active: true }), []);
  assert.equal(store.listAgents()[0]?.status, "idle");
  assert.deepEqual(mock.runLimits, [10, 10]);
  assert.deepEqual(mock.polls, []);
  assert.deepEqual(mock.streamOpens, []);
  assert(!mock.calls.includes("list_thread_pull_requests"));
});

test("a held run outside the window is never invented or prematurely interrupted", async (t) => {
  const mock = await mockHost("east");
  const store = PlatformStore.open(":memory:");
  t.after(async () => { store.close(); await mock.close(); });
  const client = new T3McpClient(mock.host, "fixture");
  const refresh = () => reconcileT3HostOnce(client, store, mock.host, { heldEnvironmentId: "env-east" });
  mock.pending.clear();
  mock.setStatus("running");
  const queue = Array.from({ length: 10 }, (_, index) => ({
    runId: "queue-" + index, status: "cancelled", startedAt: later, completedAt: later, model: "other",
  }));
  mock.newerRuns.push(...queue);
  await refresh();
  assert.deepEqual(store.listRuns(), []);
  assert.deepEqual(store.listOpenT3Threads("east", "env-east").get("thread"), new Set());
  mock.newerRuns.length = 0;
  await refresh();
  mock.newerRuns.push(...queue);
  await refresh();
  assert.deepEqual(store.listRuns({ active: true }).map((run) => run.externalRunRef), ["run"]);
  mock.setStatus("completed");
  await refresh();
  assert.equal(store.listAgents()[0]?.status, "idle");
  assert.deepEqual(store.listRuns({ active: true }), []);
  assert.deepEqual(store.listRuns().map((run) => [run.externalRunRef, run.status]), [["run", "interrupted"]]);
  assert.deepEqual(mock.runLimits, [10, 10, 10, 10]);
});

test("held snapshots resolve a wait without a live run and never import a different completion", async (t) => {
  const mock = await mockHost("east");
  const store = PlatformStore.open(":memory:");
  t.after(async () => { store.close(); await mock.close(); });
  const client = new T3McpClient(mock.host, "fixture");
  const refresh = () => reconcileT3HostOnce(client, store, mock.host, { heldEnvironmentId: "env-east" });
  await refresh();
  const [run] = store.listRuns();
  assert(run);
  store.upsertRun({ ...run, status: "interrupted", completedAt: later });
  assert.deepEqual(store.listOpenT3Threads("east", "env-east").get("thread"), new Set());
  mock.setSettledRuns([{ runId: "unseen", status: "completed", startedAt: time, completedAt: later, model: "test" }]);
  await refresh();
  assert.equal(mock.threadReads, 2);
  assert.deepEqual(store.listOpenT3Waits(), []);
  assert.deepEqual(store.listRuns().map((row) => row.externalRunRef), ["run"]);
});

test("a missing held thread clears open work but preserves the entire PR watch", async (t) => {
  const mock = await mockHost("east");
  const store = PlatformStore.open(":memory:");
  t.after(async () => { store.close(); await mock.close(); });
  const client = new T3McpClient(mock.host, "fixture");
  const refresh = () => reconcileT3HostOnce(client, store, mock.host, { heldEnvironmentId: "env-east" });
  await refresh();
  store.recordT3PrWake({ hostId: "east", threadId: "thread", prHost: prKey.host, repository: prKey.repository,
    number: prKey.number, outcome: "check", summary: "Checking", occurredAt: time, watchEnded: false });
  const before = store.listT3ThreadPrs();
  assert.equal(before[0]?.watching, true);
  mock.failThreadRead("structured");
  await refresh();
  assert.equal(store.listAgents()[0]?.status, "offline");
  assert.equal(store.listRuns()[0]?.status, "interrupted");
  assert.deepEqual(store.listOpenT3Waits(), []);
  assert.deepEqual(store.listT3ThreadPrs(), before);
  assert(!mock.calls.includes("list_thread_pull_requests"));
});

test("reconciles separate hosts, projects live milestones, and rebuilds after both gap signals", async () => {
  const [east, west] = await Promise.all([mockHost("east"), mockHost("west")]);
  const directory = await mkdtemp(join(tmpdir(), "ostrom-t3-"));
  const store = PlatformStore.open(":memory:");
  let supervisor: T3HostSupervisor | undefined;
  const hold = Promise.withResolvers<void>();
  try {
    for (const mock of [east, west]) await saveToken(mock.host.id, { accessToken: "fixture", expiresAt: Date.now() + 60_000 }, directory);
    west.pending.set("approval-startup", "approval");
    west.setPrState("merged");
    supervisor = new T3HostSupervisor(store, [{ ...east.host, webUrl: "https://t3-east.example" }, west.host],
      { tokensDir: directory, retryMs: 10 });
    await eventually(() => east.streamCount === 4 && west.streamCount === 4
      && store.listT3HostStates().every((host) => host.connectionState === "connected"));
    assert.deepEqual(store.listAgents().map((agent) => agent.externalRef), ["env-east/thread", "env-west/thread"]);
    assert.deepEqual(store.listT3HostStates().map((host) => host.webUrl), ["https://t3-east.example", null]);
    assert.deepEqual(store.listRuns().map((run) => run.status), ["waiting_input", "waiting_approval"]);
    assert.equal(store.listOpenT3Waits().length, 3);
    assert.equal(store.listT3ThreadPrs().length, 2);
    assert.equal(store.listT3ThreadPrs("west")[0]?.state, "merged");
    assert.equal(store.listT3ThreadPrs("west")[0]?.mergedAt, null);
    assert.deepEqual(east.listRequests.map(({ settled, cursor }) => [settled, cursor]),
      [[false, undefined], [false, 1], [undefined, undefined], [undefined, 1]]);
    for (const item of [store.listT3HostStates()[0], store.listOpenT3Waits()[0], store.listT3ThreadPrs()[0]]) {
      assert(item);
      assert.equal(Object.getPrototypeOf(item), Object.prototype);
    }
    const run = store.listRuns().find((item) => item.hostId === "east");
    assert(run);
    store.linkRunSemonSession(run.id, "semon-exact");

    east.pending.set("input", "user_input");
    east.emit({ ...envelope("needs"), type: "thread.needs_input", kind: "user_input", requestId: "input" });
    await eventually(() => store.listOpenT3Waits("east").some((wait) => wait.requestId === "input"));
    assert.deepEqual(store.listOpenT3Waits("east").find((wait) => wait.requestId === "input")?.questions, [{ question: "Continue?" }]);
    east.pending.set("approval", "approval");
    east.emit({ ...envelope("approval"), type: "thread.needs_input", kind: "approval", requestId: "approval" });
    await eventually(() => store.listRuns().find((item) => item.id === run.id)?.status === "waiting_approval");
    assert.equal(store.listOpenT3Waits("east").find((wait) => wait.requestId === "approval")?.kind, "approval");

    east.pending.delete("input");
    east.emit({ ...envelope("resolved"), type: "thread.input_resolved", kind: "user_input", requestId: "input", resolution: "resolved" });
    await eventually(() => !store.listOpenT3Waits("east").some((wait) => wait.requestId === "input"));
    east.pending.clear();
    east.setStatus("completed");
    east.emit({ ...envelope("settled"), type: "thread.run_settled", runId: "run", outcome: "completed" });
    await eventually(() => store.listRuns().find((item) => item.id === run.id)?.status === "completed");
    assert.deepEqual(store.listOpenT3Waits("east"), []);
    east.emit({ ...envelope("woke"), type: "pr.watch_wake", pullRequests: [prKey],
      outcome: "completed", summary: "Checks passed", watchEnded: true });
    await eventually(() => store.listT3ThreadPrs("east").some((pr) => pr.lastWakeSummary === "Checks passed"));
    assert.equal(store.listT3ThreadPrs("east")[0]?.watching, false);
    east.heartbeat();
    await eventually(() => store.getT3Cursor("east", "thread.run_settled") === "epoch1.5");

    // A restarted host rejects the old cursor after streaming falls back to polling.
    east.rotate();
    east.pending.set("recovered", "user_input");
    east.setStatus("waiting");
    east.disconnect();
    await eventually(() => east.polls.some((poll) => poll.cursor?.startsWith("epoch1."))
      && (["thread.run_settled", "thread.needs_input", "thread.input_resolved", "pr.watch_wake"] as const)
        .every((name) => store.getT3Cursor("east", name) === "epoch2.0"));
    assert(east.environmentReads >= 3);
    assert.deepEqual(store.listOpenT3Waits("east").map((wait) => wait.requestId), ["recovered"]);
    assert.equal(store.listRuns().find((item) => item.id === run.id)?.semonSessionUid, "semon-exact");
    assert.equal(store.listT3ThreadPrs("east")[0]?.lastWakeSummary, "Checks passed");

    west.pauseEnvironment(hold.promise);
    const unaffectedCursor = store.getT3Cursor("west", "pr.watch_wake");
    assert.equal(unaffectedCursor, "epoch1.0");
    west.retain({ ...envelope("retained-wake"), type: "pr.watch_wake", pullRequests: [prKey],
      outcome: "completed", summary: "Retained after the gap", watchEnded: false });
    west.gap();
    await eventually(() => west.environmentReads === 2
      && store.listT3HostStates().find((host) => host.hostId === "west")?.connectionState === "stale");
    hold.resolve();
    await eventually(() => west.streamCount === 4 && store.getT3Cursor("west", "thread.run_settled") === "epoch1.1"
      && store.listT3ThreadPrs("west")[0]?.lastWakeSummary === "Retained after the gap");
    assert.deepEqual(west.streamOpens.filter(({ name }) => name === "pr.watch_wake").map(({ cursor }) => cursor),
      [unaffectedCursor, unaffectedCursor]);
    assert(store.listT3HostStates().every((host) => host.connectionState === "connected" && host.lastError === null));
  } finally {
    hold.resolve();
    await supervisor?.close();
    store.close();
    await Promise.all([east.close(), west.close(), rm(directory, { recursive: true, force: true })]);
  }
});

test("yields between T3 write batches and preserves the final projection", async (t) => {
  const threads = Array.from({ length: 5 }, (_, index) => idleThread("thread-" + index));
  const mock = await mockHost("batched", { threads });
  const store = PlatformStore.open(":memory:", { now: () => time });
  const singleBatch = PlatformStore.open(":memory:", { now: () => time });
  t.after(async () => {
    store.close();
    singleBatch.close();
    await mock.close();
  });
  const client = new T3McpClient(mock.host, "fixture");
  const now = () => new Date(later);
  const apply = store.applyT3ThreadBatch.bind(store);
  const visibleCounts: number[] = [];
  t.mock.method(store, "applyT3ThreadBatch", (snapshots: readonly T3ThreadSnapshot[], observedAt: string) => {
    apply(snapshots, observedAt);
    setImmediate(() => visibleCounts.push(store.listAgents().length));
  });

  const state = await reconcileT3HostOnce(client, store, mock.host, { now, writeBatchSize: 2 });
  assert.deepEqual(visibleCounts, [2, 4, 5]);
  assert.equal(store.listRuns().length, 5);
  assert.equal(state.lastReconciledAt, later);
  assert.equal(state.partialCoverage, false);

  const expected = await reconcileT3HostOnce(client, singleBatch, mock.host, { now, writeBatchSize: 5 });
  assert.deepEqual(store.listAgents(), singleBatch.listAgents());
  assert.deepEqual(store.listRuns(), singleBatch.listRuns());
  assert.deepEqual(state, expected);
});

test("aborting between T3 write batches leaves reconciliation time and cursors unchanged", async (t) => {
  const threads = [idleThread("missing")];
  const mock = await mockHost("abort-batch", { threads });
  const store = PlatformStore.open(":memory:");
  t.after(async () => {
    store.close();
    await mock.close();
  });
  const client = new T3McpClient(mock.host, "fixture");
  await reconcileT3HostOnce(client, store, mock.host, { now: () => new Date(time) });
  store.setT3Cursor(mock.host.id, "thread.run_settled", "original");
  store.setT3Cursor(mock.host.id, "pr.watch_wake", "keep-on-abort");
  threads.splice(0, 1, ...Array.from({ length: 5 }, (_, index) => idleThread("thread-" + index)));

  const controller = new AbortController();
  const apply = store.applyT3ThreadBatch.bind(store);
  const writes = t.mock.method(store, "applyT3ThreadBatch", (snapshots: readonly T3ThreadSnapshot[], observedAt: string) => {
    apply(snapshots, observedAt);
    setImmediate(() => controller.abort());
  });
  await assert.rejects(reconcileT3HostOnce(client, store, mock.host, {
    now: () => new Date(later), writeBatchSize: 2, signal: controller.signal,
    anchors: new Map([["thread.run_settled", "replacement"]]), resetCursors: true,
  }), { name: "AbortError" });

  assert.equal(writes.mock.callCount(), 1);
  assert.deepEqual(store.listAgents().map(({ label, status }) => [label, status]),
    [["missing", "idle"], ["thread-0", "idle"], ["thread-1", "idle"]]);
  assert.equal(store.listT3HostStates()[0]?.lastReconciledAt, time);
  assert.equal(store.getT3Cursor(mock.host.id, "thread.run_settled"), "original");
  assert.equal(store.getT3Cursor(mock.host.id, "pr.watch_wake"), "keep-on-abort");
});

test("reconciles newly settled runs after downtime", async () => {
  const mock = await mockHost("outage");
  const store = PlatformStore.open(":memory:");
  try {
    const client = new T3McpClient(mock.host, "fixture");
    const run = (runId: string, status: string, minute: string) => ({
      runId, status, startedAt: "2026-11-27T01:" + minute + ":00.000Z",
      completedAt: "2026-11-27T01:" + minute + ":01.000Z", model: "test",
    });
    const first = run("initial-success", "completed", "01");
    mock.setSettledRuns([first]);
    const initial = await reconcileT3HostOnce(client, store, mock.host);
    assert.equal(initial.partialCoverage, false);
    assert.deepEqual(store.listRuns().map((item) => item.externalRunRef), [first.runId]);
    const [failedFirst, failedSecond] = [run("failed-first", "failed", "05"), run("failed-second", "failed", "07")];
    mock.setSettledRuns([failedSecond, failedFirst, first]);
    await reconcileT3HostOnce(client, store, mock.host);
    assert.equal(mock.threadReads, 2);
    assert.equal(store.listRuns().filter((item) => item.status === "failed").length, 2);
    const { events } = evaluatePolicyAndHealth(store, { now: later });
    assert.deepEqual(events.map((event) => event.ruleCode), ["two_failure_stop"]);
    await reconcileT3HostOnce(client, store, mock.host);
    assert.equal(mock.threadReads, 2, "unchanged settled threads do not need another detail read");
  } finally {
    store.close();
    await mock.close();
  }
});

test("covers unsettled threads and recent settlements when settled history exceeds the page limit", async () => {
  const earlier = "2026-11-27T00:59:00.000Z";
  const oldSettled = { ...idleThread("old-settled"), updatedAt: earlier, settled: true };
  const recent = idleThread("recent");
  const threads = [recent, oldSettled];
  const mock = await mockHost("history", { threads });
  const store = PlatformStore.open(":memory:");
  try {
    const client = new T3McpClient(mock.host, "fixture");
    await reconcileT3HostOnce(client, store, mock.host);
    mock.listRequests.length = 0;

    Object.assign(recent, { settled: true, updatedAt: later, latestRunId: "finished-during-outage" });
    threads.splice(1, 0, idleThread("new-unsettled"), ...Array.from({ length: 2_001 }, (_, index) =>
      ({ ...idleThread("historical-" + index, null), settled: true })),
      { ...idleThread("old-unsettled"), updatedAt: earlier });

    const state = await reconcileT3HostOnce(client, store, mock.host);
    assert.equal(state.partialCoverage, false);
    assert.equal(store.listT3HostStates()[0]?.partialCoverage, false);
    const listArgs = { allProjects: true, includeSubagents: true, limit: 50 };
    assert.deepEqual(mock.listRequests, [
      { ...listArgs, settled: false }, listArgs,
      ...Array.from({ length: 39 }, (_, index) => ({ ...listArgs, cursor: (index + 1) * 50 })),
    ]);
    assert.equal(mock.threadReads, 5, "the unsettled thread returned by both scans is read once");
    assert.deepEqual(store.listAgents().map((agent) => [agent.label, agent.status]).sort(), [
      ["new-unsettled", "idle"], ["old-settled", "idle"], ["old-unsettled", "idle"], ["recent", "idle"],
    ]);
    assert(store.listRuns().some((run) => run.externalRunRef === "finished-during-outage" && run.status === "completed"));
  } finally {
    store.close();
    await mock.close();
  }
});

test("reports partial coverage when the unsettled listing reaches its page limit", async () => {
  const threads = Array.from({ length: 51 }, (_, index) => idleThread("unsettled-" + index));
  const mock = await mockHost("unsettled", { threads });
  const store = PlatformStore.open(":memory:");
  try {
    const client = new T3McpClient(mock.host, "fixture");
    const state = await reconcileT3HostOnce(client, store, mock.host, { listPageLimit: 1 });
    assert.equal(state.partialCoverage, true);
    assert.equal(store.listT3HostStates()[0]?.partialCoverage, true);
    assert.deepEqual(mock.listRequests.map(({ settled, cursor }) => [settled, cursor]),
      [[false, undefined], [undefined, undefined]]);
    assert.equal(mock.threadReads, 50, "every listed candidate fits within the detail limit");
  } finally {
    store.close();
    await mock.close();
  }
});

test("full T3 reconciles propose lane owners and active-only lists cannot establish absence", async (t) => {
  const old = { ...idleThread("old"), title: " Blog " };
  const next = { ...idleThread("next"), title: "BLOG", status: "running" };
  const threads = [old];
  const mock = await mockHost("owner-sync", { threads });
  const store = PlatformStore.open(":memory:");
  t.after(async () => {
    await mock.close();
    store.close();
  });
  const client = new T3McpClient(mock.host, "fixture");
  const lane = store.createLane({ slug: "blog", name: "Blog" });
  const id = (threadId: string) => t3AgentId("owner-sync", "env-owner-sync", threadId);
  const decisions = () => store.listDecisions({ status: "pending", laneId: lane.id });
  const peerSource = () => store.renderPeersMarkdown().peers[0]?.source;
  await reconcileT3HostOnce(client, store, mock.host, { now: () => new Date(time) });
  assert.equal(store.getLaneBySlug("blog")?.ownerAgentId, null);
  assert.equal(decisions().length, 1);
  const email = "owner@example.test";
  store.moveLane("blog", { to: "t3:owner-sync/env-owner-sync/old" },
    verifyOwnerActor({ email }, createServerWritePolicyConfig({ ownerEmails: [email] }).ownerEmails));
  threads.splice(0, 1, next);
  await reconcileT3HostOnce(client, store, mock.host, { activeOnly: true, now: () => new Date(later) });
  assert.equal(store.getLaneBySlug("blog")?.ownerAgentId, id("old"));
  assert.equal(decisions().length, 1);
  assert.equal(peerSource()?.lastCompleteOwnerListingAt, time);
  assert.equal(peerSource()?.ownerListed, true);
  await reconcileT3HostOnce(client, store, mock.host, { now: () => new Date(later) });
  assert.equal(store.getLaneBySlug("blog")?.ownerAgentId, id("old"));
  assert.equal(peerSource()?.lastCompleteOwnerListingAt, later);
  assert.equal(peerSource()?.ownerListed, false);
  const pending = decisions();
  assert.equal(pending.length, 2);
  assert.ok(pending.some(({ evidence }) => evidence && typeof evidence === "object" && !Array.isArray(evidence)
    && evidence.proposedOwnerAgentId === id("next")));
});

for (const [field, update] of [
  ["updatedAt", { updatedAt: later, title: "Renamed" }],
  ["latestRunId", { latestRunId: "new-run" }],
  ["pendingRequestCount", { pendingRequestCount: 1 }],
] as const) {
  test(`skips an unchanged unsettled idle thread and re-reads it when ${field} changes`, async () => {
    const thread = idleThread("thread");
    const mock = await mockHost("idle", { threads: [thread] });
    const store = PlatformStore.open(":memory:");
    try {
      const client = new T3McpClient(mock.host, "fixture");
      const reconcile = () => reconcileT3HostOnce(client, store, mock.host, { now: () => new Date(later) });
      assert.equal((await reconcile()).partialCoverage, false);
      assert.equal(mock.threadReads, 1);
      assert.equal(store.listAgents()[0]?.lastSeenAt, time);

      assert.equal((await reconcile()).partialCoverage, false);
      assert.equal(mock.threadReads, 1);
      assert.equal(store.listAgents()[0]?.status, "idle");

      Object.assign(thread, update);
      assert.equal((await reconcile()).partialCoverage, false);
      assert.equal(mock.threadReads, 2);
    } finally {
      store.close();
      await mock.close();
    }
  });
}

test("finishes a capped reconcile by skipping idle threads read on the prior pass", async () => {
  const mock = await mockHost("capped", { threads: [idleThread("a"), idleThread("b"), idleThread("c")] });
  const store = PlatformStore.open(":memory:");
  try {
    const client = new T3McpClient(mock.host, "fixture");
    const reconcile = () => reconcileT3HostOnce(client, store, mock.host, { threadLimit: 2, listPageLimit: 2 });
    assert.equal((await reconcile()).partialCoverage, true);
    assert.equal(store.listT3HostStates()[0]?.partialCoverage, true);
    assert.equal(mock.threadReads, 2);
    assert.deepEqual(store.listAgents().map((agent) => agent.externalRef), ["env-capped/a", "env-capped/b"]);

    assert.equal((await reconcile()).partialCoverage, false);
    assert.equal(mock.threadReads, 3);
    assert.deepEqual(store.listAgents().map((agent) => [agent.externalRef, agent.status]),
      [["env-capped/a", "idle"], ["env-capped/b", "idle"], ["env-capped/c", "idle"]]);
  } finally {
    store.close();
    await mock.close();
  }
});

test("reconciliation records explicit delegation and active awaited children", async () => {
  const thread = { ...idleThread("worker-thread"), status: "waiting",
    relationshipToParent: "subagent", parentThreadId: "manager-thread",
    pendingBackgroundTasks: [{ kind: "subagent", childThreadId: "awaited-child", awaited: true },
      { kind: "subagent", childThreadId: "background-child" }, { kind: "command", awaited: true }] };
  const fork = { ...idleThread("fork-thread"), relationshipToParent: "fork", parentThreadId: "manager-thread" };
  const linked = { ...idleThread("linked-thread"), delegatedFrom: { environmentId: "other-env", threadId: "remote-parent" } };
  const mock = await mockHost("delegation", { threads: [thread, fork, linked] });
  const store = PlatformStore.open(":memory:");
  try {
    const client = new T3McpClient(mock.host, "fixture");
    await reconcileT3HostOnce(client, store, mock.host);
    assert.deepEqual(store.listAgents().map(({ label, delegation }) => [label, delegation]), [
      ["fork-thread", { parentRef: null, awaitedThreadIds: [], waitingFor: null }],
      ["linked-thread", { parentRef: "other-env/remote-parent", awaitedThreadIds: [], waitingFor: null }],
      ["worker-thread", { parentRef: "env-delegation/manager-thread", awaitedThreadIds: ["awaited-child"], waitingFor: "worker" }],
    ]);
    thread.pendingBackgroundTasks = [];
    thread.updatedAt = later;
    await reconcileT3HostOnce(client, store, mock.host);
    assert.deepEqual(store.listAgents().find(({ label }) => label === "worker-thread")?.delegation?.awaitedThreadIds, []);
  } finally {
    store.close();
    await mock.close();
  }
});

test("only waiting threads report a wait on their background tasks", async () => {
  const taskTypes = [
    ["worker", { kind: "subagent", childThreadId: "fixture-child", awaited: true }, ["fixture-child"]],
    ["ci", { kind: "monitor", description: "PR watch" }, []],
  ] as const;
  const statuses = ["running", "starting", "preparing", "queued", "waiting"] as const;
  const threads = statuses.flatMap((status) => taskTypes.map(([reason, task]) => ({
    ...idleThread(`${status}-${reason}`), status, pendingBackgroundTasks: [task],
  })));
  const mock = await mockHost("background-status", { threads });
  const store = PlatformStore.open(":memory:");
  try {
    await reconcileT3HostOnce(new T3McpClient(mock.host, "fixture"), store, mock.host);
    const agents = new Map(store.listAgents().map((agent) => [agent.label, agent]));
    for (const status of statuses) {
      for (const [reason, , awaitedThreadIds] of taskTypes) {
        const agent = agents.get(`${status}-${reason}`);
        assert(agent);
        assert.equal(agent.status, status === "waiting" ? "waiting" : "active");
        assert.deepEqual(agent.delegation, {
          parentRef: null, awaitedThreadIds, waitingFor: status === "waiting" ? reason : null,
        });
      }
    }
  } finally {
    store.close();
    await mock.close();
  }
});

test("reconcile clears stale requests on finished, archived, removed, and background-wait threads", async () => {
  const earlier = "2026-11-27T00:59:00.000Z";
  const finished = ["completed", "cancelled", "failed", "interrupted"].map((status) => ({
    ...idleThread(status), status, pendingRequestCount: 1,
  }));
  const archived = { ...idleThread("archived"), status: "waiting", archived: true, pendingRequestCount: 1 };
  const watch = { ...idleThread("watch"), status: "waiting", pendingRequestCount: 0,
    pendingBackgroundTasks: [{ kind: "monitor", description: "PR watch" }] };
  const worker = { ...idleThread("worker"), status: "waiting", pendingRequestCount: 0,
    pendingBackgroundTasks: [{ kind: "subagent" }] };
  const active = { ...idleThread("active"), status: "waiting", pendingRequestCount: 1 };
  const mock = await mockHost("cleanup", { threads: [...finished, archived, watch, worker, active] });
  const store = PlatformStore.open(":memory:");
  try {
    const client = new T3McpClient(mock.host, "fixture");
    store.upsertT3HostState({ hostId: mock.host.id, label: "Fixture", mcpUrl: mock.host.mcpUrl,
      originNamespace: null, connectionState: "connected" });
    for (const threadId of [...finished.map(({ threadId }) => threadId), "archived", "watch", "worker", "removed"]) {
      store.recordT3Wait({ hostId: mock.host.id, threadId, requestId: "stale", kind: "user_input",
        questions: [{ question: "Continue?" }], occurredAt: earlier });
    }
    mock.pending.set("live", "user_input");
    await reconcileT3HostOnce(client, store, mock.host);
    assert.deepEqual(store.listOpenT3Waits().map(({ threadId, requestId }) => [threadId, requestId]), [["active", "live"]]);
    const reasons = new Map(store.listAgents().map(({ label, status, delegation }) => [label, [status, delegation?.waitingFor]]));
    assert.deepEqual(reasons.get("active"), ["waiting", "input"]);
    assert.deepEqual(reasons.get("worker"), ["waiting", "worker"]);
    assert.deepEqual(reasons.get("watch"), ["waiting", "ci"]);
    for (const { title } of finished) assert.deepEqual(reasons.get(title), ["idle", null]);
    assert.deepEqual(reasons.get("archived"), ["offline", null]);
  } finally {
    store.close();
    await mock.close();
  }
});

test("background waits keep their runs live until completion, archive, or removal", async () => {
  const worker = { ...idleThread("worker"), status: "waiting", pendingBackgroundTasks: [{ kind: "subagent" }] };
  const ci = { ...idleThread("ci"), status: "waiting", archived: false,
    pendingBackgroundTasks: [{ kind: "monitor", description: "PR watch" }] };
  const removed = { ...worker, threadId: "removed", title: "removed" };
  const threads = [worker, ci, removed];
  const mock = await mockHost("background", { threads });
  const store = PlatformStore.open(":memory:");
  try {
    const client = new T3McpClient(mock.host, "fixture");
    const reconcile = () => reconcileT3HostOnce(client, store, mock.host);
    await reconcile();
    const health = readPlatformHealth(store, { now: "2026-11-27T03:00:00Z" });
    assert.deepEqual(health.stalledRuns, []);
    const labels = new Map(health.agents.map(({ id, label }) => [id, label]));
    assert.deepEqual(health.agents.map(({ label, status, delegation }) => [label, status, delegation?.waitingFor]),
      [["ci", "waiting", "ci"], ["removed", "waiting", "worker"], ["worker", "waiting", "worker"]]);
    assert.deepEqual(health.activeRuns.map(({ agentId, status, completedAt }) => [labels.get(agentId), status, completedAt]).sort(),
      [["ci", "running", null], ["removed", "running", null], ["worker", "running", null]]);

    worker.status = "completed";
    worker.updatedAt = later;
    ci.archived = true;
    ci.updatedAt = later;
    threads.pop();
    await reconcile();
    const runs = new Map(store.listRuns().map((run) => [labels.get(run.agentId), run]));
    assert.equal(runs.get("worker")?.status, "completed");
    assert.equal(runs.get("ci")?.status, "interrupted");
    assert.equal(runs.get("removed")?.status, "interrupted");
    assert([...runs.values()].every(({ completedAt }) => completedAt !== null));
    assert.deepEqual(store.listAgents().map(({ label, status }) => [label, status]),
      [["ci", "offline"], ["removed", "offline"], ["worker", "idle"]]);
  } finally {
    store.close();
    await mock.close();
  }
});

for (const failure of ["structured", "text", "transient"] as const) {
  test(`handles ${failure} thread reads on an earlier event`, async () => {
    const mock = await mockHost("deleted");
    const directory = await mkdtemp(join(tmpdir(), "ostrom-t3-deleted-"));
    const store = PlatformStore.open(":memory:");
    let supervisor: T3HostSupervisor | undefined;
    const hold = Promise.withResolvers<void>();
    try {
      await saveToken(mock.host.id, { accessToken: "fixture", expiresAt: Date.now() + 60_000 }, directory);
      supervisor = new T3HostSupervisor(store, [mock.host], { tokensDir: directory, retryMs: 10 });
      await eventually(() => mock.streamCount === 4);
      assert.equal(store.getT3Cursor(mock.host.id, "thread.run_settled"), "epoch1.0");
      mock.failThreadRead(failure);
      mock.emit({ ...envelope("retained-settlement"), type: "thread.run_settled", runId: "run", outcome: "completed" });
      if (failure === "transient") {
        mock.pauseEnvironment(hold.promise);
        await eventually(() => store.listT3HostStates()[0]?.connectionState === "stale" && mock.environmentReads >= 2);
        assert.equal(store.getT3Cursor(mock.host.id, "thread.run_settled"), "epoch1.0");
        assert.equal(store.listAgents()[0]?.status, "waiting");
      } else {
        await eventually(() => store.getT3Cursor(mock.host.id, "thread.run_settled") === "epoch1.1");
        assert.equal(store.listAgents()[0]?.status, "offline");
        assert.equal(store.listRuns()[0]?.status, "interrupted");
        assert.deepEqual(store.listOpenT3Waits(), []);
        assert.equal(store.listT3ThreadPrs()[0]?.watching, false);
        assert.equal(store.listT3HostStates()[0]?.connectionState, "connected");
        assert.equal(mock.environmentReads, 1, "a missing thread does not reconnect the host");
      }
    } finally {
      await supervisor?.close();
      hold.resolve();
      store.close();
      await Promise.all([mock.close(), rm(directory, { recursive: true, force: true })]);
    }
  });
}

test("stops requests on 401, 403, and revocation, and honors the server polling interval", async () => {
  const mocks = await Promise.all([
    mockHost("unauthorized", { deny: 401 }), mockHost("forbidden", { deny: 403 }),
    mockHost("revoked"), mockHost("polling", { polling: true }),
  ] as const);
  const [unauthorized, forbidden, revoked, polling] = mocks;
  const directory = await mkdtemp(join(tmpdir(), "ostrom-t3-"));
  const store = PlatformStore.open(":memory:");
  let supervisor: T3HostSupervisor | undefined;
  try {
    for (const mock of mocks) await saveToken(mock.host.id, { accessToken: "fixture", expiresAt: Date.now() + 60_000 }, directory);
    await saveToken("expired", { accessToken: "fixture", expiresAt: Date.now() - 1 }, directory);
    supervisor = new T3HostSupervisor(store, [...mocks.map((mock) => mock.host),
      { ...polling.host, id: "missing" }, { ...polling.host, id: "expired" }],
      { tokensDir: directory, retryMs: 10 });
    await eventually(() => revoked.streamCount === 4
      && store.listT3HostStates().filter((host) => host.connectionState === "auth_expired").length === 4);
    revoked.revoke();
    await eventually(() => store.listT3HostStates().filter((host) => host.connectionState === "auth_expired").length === 5);
    assert.equal(unauthorized.requests, 1);
    assert.equal(forbidden.requests, 1);
    const count = revoked.requests;
    const realPolls = () => polling.polls.filter(({ cursor, name }) => cursor !== undefined && name === "thread.run_settled");
    await eventually(() => realPolls().length >= 2);
    assert(realPolls()[1]!.at - realPolls()[0]!.at >= 180);
    assert.equal(revoked.requests, count);
    assert.equal(store.listT3HostStates().find((host) => host.hostId === "polling")?.connectionState, "connected");
  } finally {
    await supervisor?.close();
    store.close();
    await Promise.all([...mocks.map((mock) => mock.close()), rm(directory, { recursive: true, force: true })]);
  }
});

test("validates platform host identities and transport", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ostrom-t3-config-"));
  try {
    const path = join(directory, "hosts.json");
    const host = { id: "east", label: "East", mcpUrl: "https://t3.example/mcp", originNamespace: "test", laneSlug: "release" };
    const load = async (...hosts: unknown[]) => {
      await writeFile(path, JSON.stringify({ hosts }));
      return loadPlatformHosts(path);
    };
    assert.deepEqual(await load(host), [host]);
    for (const id of [".", "..", "foo/bar", "x".repeat(65)]) await assert.rejects(load({ ...host, id }), /IDs/);
    await assert.rejects(load(host, host), /IDs/);
    for (const mcpUrl of ["http://remote.example/mcp", "ftp://localhost/mcp", "https://user:pass@t3.example/mcp"]) {
      await assert.rejects(load({ ...host, mcpUrl }), /mcpUrl/);
    }
    assert.equal((await load({ ...host, mcpUrl: "http://localhost:8000/mcp" }))[0]?.id, host.id);
    const webHost = { ...host, mcpUrl: "http://127.0.0.1:8000/mcp", webUrl: "https://t3-east.example/" };
    assert.deepEqual(await load(webHost), [webHost]);
    assert.equal((await load({ ...webHost, webUrl: "https://t3-east.example" }))[0]?.webUrl, "https://t3-east.example");
    for (const webUrl of [null, "http://t3-east.example", "https://t3-east.example/mcp",
      "https://t3-east.example/.", "https://t3-east.example/?", "https://t3-east.example/#", "https://@t3-east.example",
      " https://t3-east.example", "https:t3-east.example"]) {
      await assert.rejects(load({ ...webHost, webUrl }), /webUrl/);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("auth CLI stores only a read-only OAuth grant and reports its expiry without credentials", async () => {
  let origin = "";
  const fixtureToken = "fixture-oauth-bearer";
  const widerToken = "fixture-extra-scopes";
  const fixturePairing = "fixture-pairing";
  let scope = "orchestration:read";
  const server = createServer(async (request, response) => {
    try {
      let input = "";
      for await (const chunk of request.setEncoding("utf8")) input += chunk;
      const json = (value: unknown) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
      switch (request.url) {
        case "/.well-known/oauth-authorization-server":
          json({ issuer: origin, authorization_endpoint: origin + "/authorize", registration_endpoint: origin + "/register",
            token_endpoint: origin + "/token", revocation_endpoint: origin + "/revoke" });
          break;
        case "/.well-known/oauth-protected-resource/mcp":
          json({ resource: origin + "/mcp", authorization_servers: [origin] });
          break;
        case "/register": {
          const data = JSON.parse(input) as { redirect_uris: string[] };
          assert.equal(new URL(data.redirect_uris[0]!).hostname, "127.0.0.1");
          json({ client_id: "client" });
          break;
        }
        case "/oauth/mcp/decision": {
          const { decision, authorization } = JSON.parse(input) as {
            decision: unknown; authorization: { redirect_uri: string; state: string; code_challenge_method: string };
          };
          assert.deepEqual(decision, { _tag: "pairing-code", access: "read-only", code: fixturePairing });
          assert.equal(authorization.code_challenge_method, "S256");
          const redirect = new URL(authorization.redirect_uri);
          redirect.search = new URLSearchParams({ state: authorization.state, iss: origin, code: "fixture-code" }).toString();
          json({ redirectTo: redirect.href });
          break;
        }
        case "/token":
          assert.equal(new URLSearchParams(input).get("code"), "fixture-code");
          json({ access_token: scope === "orchestration:read" ? fixtureToken : widerToken, token_type: "Bearer", expires_in: 60, scope });
          break;
        default:
          response.writeHead(404).end();
      }
    } catch (error) {
      response.writeHead(500).end(String(error));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  origin = "http://127.0.0.1:" + address.port;
  const directory = await mkdtemp(join(tmpdir(), "ostrom-platform-auth-"));
  try {
    const config = join(directory, "hosts.json");
    const tokensDir = join(directory, "tokens");
    await writeFile(config, JSON.stringify({ hosts: [{ id: "local", label: "Local", mcpUrl: origin + "/mcp" }] }));
    const authorize = async (...options: string[]) => {
      let output = "";
      let errors = "";
      const code = await runPlatformCli(["auth", "t3", "local", "--hosts-config", config, "--tokens-dir", tokensDir,
        ...options, "--json"], {
        stdout: { write: (text) => { output += text; } },
        stderr: { write: (text) => { errors += text; } },
      });
      assert(!(output + errors).includes(fixtureToken));
      assert(!(output + errors).includes(widerToken));
      assert(!(output + errors).includes(fixturePairing));
      return { code, output, errors };
    };
    for (const options of [[], ["--browser"], ["--browser", "--pairing-code", fixturePairing]]) {
      const refused = await authorize(...options);
      assert.equal(refused.code, 2);
      assert.equal(refused.output, "");
      assert.match(refused.errors, /T3 v0\.1\.13 requires --pairing-code <code> to enforce read-only access/);
    }
    const good = await authorize("--pairing-code", fixturePairing);
    assert.equal(good.code, 0, good.errors);
    const saved = await loadToken("local", tokensDir);
    assert.equal(saved?.accessToken, fixtureToken);
    assert.deepEqual(JSON.parse(good.output), {
      hostId: "local", access: "read-only", expiresAt: new Date(saved!.expiresAt).toISOString(),
    });
    scope += " orchestration:operate";
    const denied = await authorize("--pairing-code", fixturePairing);
    assert.equal(denied.code, 1);
    assert.match(denied.errors, /read-only bearer token/);
    assert.deepEqual(await loadToken("local", tokensDir), saved);
  } finally {
    server.close();
    server.closeAllConnections();
    await rm(directory, { recursive: true, force: true });
  }
});
