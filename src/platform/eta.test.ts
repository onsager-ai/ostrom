import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { apiError, dispatchPlatformRequest, PlatformApiClient, startPlatformApiServer } from "./api.ts";
import { createHttpToken } from "./http-tokens.ts";
import { runOstromCli } from "./ostrom-cli.ts";
import { PlatformStore } from "./store.ts";
import type { EtaReport, EtaTask } from "./types.ts";

test("ETA writes reject client times and preserve records on identical retries", async (t) => {
  let now = "2026-01-01T08:00:00.789+08:00";
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  store.createLane({ slug: "example", name: "Example" });
  const call = (action: string, body: object) =>
    dispatchPlatformRequest(store, "POST", `/v1/eta/${action}`, async () => body)
      .catch((error: unknown) => { throw apiError(error); });
  const task = { lane: "example", taskId: "task" };
  const estimate = { ...task, estMin: 10 };
  const start = { ...estimate, goalId: "release" };

  await assert.rejects(call("start", { ...start, startedAt: now }), { status: 400 });
  await assert.rejects(call("start", { ...start, estMin: 1.5 }), { status: 400 });
  await assert.rejects(call("start", { ...start, lane: "missing" }), { status: 404 });
  await assert.rejects(call("update", estimate), { status: 404 });
  await assert.rejects(call("done", task), { status: 404 });
  const created = await call("start", start);
  assert.deepEqual(created.body, { ...task, goalId: "release", initialEstMin: 10, estMin: 10,
    startedAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    completedAt: null, waitMin: null, waitReason: null });
  now = "2026-01-01T00:05:00.456Z";
  assert.deepEqual(await call("start", start), { status: 200, body: created.body });
  const updated = await call("update", { ...estimate, estMin: 25 });
  assert.deepEqual(updated.body, { ...(created.body as EtaTask), estMin: 25, updatedAt: "2026-01-01T00:05:00Z" });
  assert.deepEqual(await call("start", start), updated);
  await assert.rejects(call("start", { ...start, estMin: 25 }), { status: 409 });
  await assert.rejects(call("start", { ...start, goalId: null }), { status: 409 });
  for (const details of [
    { waitMin: 0 }, { waitReason: "ci" }, { waitMin: -1, waitReason: "ci" }, { waitMin: 0, waitReason: "other" },
    { completedAt: now },
  ]) {
    await assert.rejects(call("done", { ...task, ...details }), { status: 400 });
  }
  const wait = { waitMin: 0, waitReason: "ci" };
  now = "2026-01-01T00:16:00.123Z";
  const done = await call("done", { ...task, ...wait });
  assert.deepEqual(done.body, { ...(updated.body as EtaTask), ...wait,
    completedAt: "2026-01-01T00:16:00Z", updatedAt: "2026-01-01T00:16:00Z" });
  now = "2026-01-01T00:20:00Z";
  assert.deepEqual(await call("done", { ...task, ...wait }), { status: 200, body: done.body });
  assert.deepEqual(await call("start", start), { status: 200, body: done.body });
  await assert.rejects(call("done", { ...task, ...wait, waitMin: 5 }), { status: 409 });
  await assert.rejects(call("done", { ...task, ...wait, waitReason: "review" }), { status: 409 });
  await assert.rejects(call("done", task), { status: 409 });
  await assert.rejects(call("update", estimate), { status: 409 });

  const withoutGoal = { ...estimate, taskId: "second" };
  assert.deepEqual(await call("start", { ...withoutGoal, goalId: null }), await call("start", withoutGoal));
  const second = { lane: withoutGoal.lane, taskId: withoutGoal.taskId };
  assert.deepEqual(await call("done", { ...second, waitMin: null, waitReason: null }), await call("done", second));
});

test("ETA report uses raw elapsed time and takes the five latest completions in deterministic order", (t) => {
  let now = "2026-01-01T00:00:00Z";
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  const lane = "example";
  store.createLane({ slug: lane, name: "Example" });
  store.createLane({ slug: "empty", name: "Empty" });
  for (const [taskId, estMin] of [["a", 10], ["b", 20], ["c", 10], ["d", 20], ["e", 9], ["f", 10]] as const) {
    store.startEta({ lane, taskId, estMin, goalId: "release" });
  }
  store.startEta({ lane, taskId: "overdue", estMin: 10 });
  store.startEta({ lane, taskId: "boundary", estMin: 20 });
  store.updateEta({ lane, taskId: "overdue", estMin: 100 });
  store.updateEta({ lane, taskId: "e", estMin: 100 });
  now = "2026-01-01T00:20:00Z";
  store.completeEta({ lane, taskId: "a" });
  now = "2026-01-01T00:30:00Z";
  for (const taskId of ["b", "c", "d", "e", "f"]) {
    store.completeEta({ lane, taskId, waitMin: 25, waitReason: "review" });
  }
  assert.deepEqual(store.readEtaReport("empty").lanes, [{
    lane: "empty", recurringSlip: false, completedWindowCount: 0, slippedCount: 0, recentCompleted: [], openOverdue: [],
  }]);
  const { lanes: [report], ...header } = store.readEtaReport(lane);
  assert.deepEqual(header, { schema: "ostrom.eta/v1", asOf: now,
    basis: { kind: "last_completed", n: 5, threshold: 1.5, min_slips: 3 } });
  assert(report);
  assert.equal(report.completedWindowCount, 5);
  assert.equal(report.slippedCount, 3);
  assert.equal(report.recurringSlip, true);
  assert.deepEqual(report.recentCompleted.map(({ taskId, slipped }) => [taskId, slipped]),
    [["f", true], ["e", true], ["d", false], ["c", true], ["b", false]]);
  assert.deepEqual(report.recentCompleted[1], {
    taskId: "e", goalId: "release", initialEstMin: 9, estMin: 100, startedAt: "2026-01-01T00:00:00Z",
    completedAt: now, actualMin: 30, slipped: true, waitMin: 25, waitReason: "review",
  });
  assert.deepEqual(report.openOverdue, [{
    taskId: "overdue", goalId: null, initialEstMin: 10, estMin: 100, startedAt: "2026-01-01T00:00:00Z",
    elapsedMin: 30, overdue: true,
  }]);
  now = "2026-01-01T00:30:01Z";
  assert.deepEqual(store.readEtaReport(lane).lanes[0]?.openOverdue.map(({ taskId, elapsedMin }) => [taskId, elapsedMin]),
    [["boundary", 30.02], ["overdue", 30.02]]);
  assert.equal(store.readEtaReport().lanes.length, 2);
});

test("ostrom eta uses the platform client on the Unix socket and authenticated loopback HTTP", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-eta-"));
  const socketPath = join(directory, "platform.sock");
  const httpTokensFile = join(directory, "tokens.json");
  const readerFile = join(directory, "reader.token");
  const writerFile = join(directory, "writer.token");
  const env = { XDG_RUNTIME_DIR: directory, XDG_STATE_HOME: directory };
  const store = PlatformStore.open(":memory:");
  store.createLane({ slug: "example", name: "Example" });
  writeFileSync(readerFile, createHttpToken(httpTokensFile, "reader", "read").token, { mode: 0o600 });
  writeFileSync(writerFile, createHttpToken(httpTokensFile, "writer", "read,lane-write").token, { mode: 0o600 });
  const server = await startPlatformApiServer({ store, socketPath, env, httpListen: "127.0.0.1:0", httpTokensFile });
  t.after(async () => {
    await server.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  assert(server.httpUrl);
  const reader = new PlatformApiClient(socketPath, { apiUrl: server.httpUrl, tokenFile: readerFile });
  const empty = await reader.request<EtaReport>("GET", "/v1/eta");
  assert.equal(empty.lanes[0]?.lane, "example");
  await assert.rejects(reader.request("GET", "/v1/eta?lane=missing"), { status: 404 });
  for (const action of ["start", "update", "done"]) {
    await assert.rejects(reader.request("POST", `/v1/eta/${action}`, {}), { status: 403 });
  }

  async function cli(transport: string[], args: string[], expectedCode = 0) {
    let out = "";
    let err = "";
    const code = await runOstromCli([...transport, "--json", "eta", ...args], {
      env, stdout: { write: (value) => { out += value; } }, stderr: { write: (value) => { err += value; } },
    });
    assert.equal(code, expectedCode, err);
    return JSON.parse(code === 0 ? out : err);
  }
  const socket = ["--socket", socketPath];
  const http = ["--api-url", server.httpUrl, "--token-file", writerFile];
  for (const [transport, taskId] of [[socket, "socket-task"], [http, "http-task"]] as const) {
    const taskFlags = ["--lane", "example", "--task", taskId];
    const start = await cli(transport, ["start", ...taskFlags, "--est-min", "10", "--goal", "release"]);
    assert.equal(start.initialEstMin, 10);
    const update = await cli(transport, ["update", ...taskFlags, "--est-min", "20"]);
    assert.equal(update.estMin, 20);
    await cli(transport, ["done", ...taskFlags, "--wait-min", "bad"], 2);
    const done = await cli(transport, ["done", ...taskFlags, "--wait-min", "0", "--wait-reason", "ci"]);
    assert.equal(done.waitMin, 0);
    assert.equal(done.waitReason, "ci");
    const report = await cli(transport, ["report", "--lane", "example"]);
    assert.equal(report.schema, "ostrom.eta/v1");
    assert((report as EtaReport).lanes[0]?.recentCompleted.some((task) => task.taskId === taskId));
  }
  for (const [action, flag] of [["start", "--started-at"], ["done", "--completed-at"]]) {
    const failure = await cli(socket, [action!, flag!, "2026-01-01T00:00:00Z"], 2);
    assert.match(failure.error, /unknown option/);
  }
});
