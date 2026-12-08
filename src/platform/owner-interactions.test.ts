import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

import { PlatformApiClient, startPlatformApiServer } from "./api.ts";
import { runPlatformCli } from "./cli.ts";
import { readNativeT3OwnerInteractions, readNativeT3OwnerInteractionsAsync } from "./owner-interactions.ts";
import { PlatformStore } from "./store.ts";

test("native T3 owner interaction collection returns daily history and the latest 35 days of hourly counts", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ostrom-native-t3-"));
  const path = join(dir, "statev2.sqlite");
  const db = new DatabaseSync(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  db.exec(`CREATE TABLE orchestration_v2_projection_messages (role TEXT, created_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_runtime_requests (kind TEXT, status TEXT, created_at TEXT, resolved_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_turn_items (type TEXT, payload_json TEXT)`);
  const old = "2026-10-20T00:00:00.000Z";
  const early = "2026-11-26T00:00:00.000Z";
  const first = "2026-11-27T12:00:00.000Z";
  const second = "2026-11-28T08:00:00.000Z";
  const last = "2026-11-29T00:00:00.000Z";
  const message = db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?)");
  const typed = { createdBy: "user", creationSource: "web", body: "message fixture" };
  message.run("user", old, JSON.stringify(typed));
  message.run("user", first, JSON.stringify(typed));
  for (const source of ["mobile", "desktop"]) message.run("user", second, JSON.stringify({ ...typed, creationSource: source }));
  message.run("user", "2026-11-28T15:00:00.000Z", JSON.stringify(typed));
  for (const [role, payload] of [
    ["assistant", typed], ["user", { ...typed, createdBy: "agent" }], ["user", { ...typed, creationSource: "api" }],
    ["user", { ...typed, notification: {} }], ["user", { ...typed, notification: null }],
  ] as const) message.run(role, early, JSON.stringify(payload));
  message.run("user", null, JSON.stringify(typed));

  const request = db.prepare("INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, ?, ?, ?, ?)");
  request.run("user_input", "resolved", first, second, '{"answers":{"choice":"fixture"}}');
  request.run("command", "resolved", early, second, '{}');
  request.run("file-read", "pending", second, null, '{}');
  request.run("file-change", "cancelled", second, last, '{}');
  request.run("user_input", "pending", early, null, '{}');
  request.run("user_input", "cancelled", early, null, '{}');
  request.run("user_input", "resolved", early, early, '{"answers":[]}');
  request.run("user_input", "resolved", early, early, '{}');
  request.run("approval", "resolved", early, early, '{"answers":{}}');

  const item = db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?)");
  item.run("secret_request", JSON.stringify({ startedAt: first, completedAt: last, secretStatus: "saved", value: "placeholder" }));
  item.run("secret_request", JSON.stringify({ startedAt: second, completedAt: second, secretStatus: "cancelled" }));
  item.run("secret_request", JSON.stringify({ startedAt: second }));
  item.run("other", JSON.stringify({ startedAt: early, completedAt: early, secretStatus: "saved" }));
  const exec = DatabaseSync.prototype.exec;
  const execMock = t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    exec.call(this, sql);
    if (sql.startsWith("PRAGMA query_only")) {
      assert.equal(this.prepare("PRAGMA query_only").get()?.["query_only"], 1);
      assert.equal(this.prepare("PRAGMA busy_timeout").get()?.["timeout"], 3000);
      assert.equal(this.prepare("PRAGMA cache_size").get()?.["cache_size"], -2000);
      assert.equal(this.prepare("PRAGMA mmap_size").get()?.["mmap_size"], 0);
    }
  });
  const now = new Date("2026-11-29T01:10:00Z");
  const { hours, ...rollup } = readNativeT3OwnerInteractions(path, "local", now);
  assert(execMock.mock.calls.some(({ arguments: [sql] }) => sql.startsWith("PRAGMA query_only")));
  assert.deepEqual(rollup, {
    hostId: "local", coverageStartAt: old, latestInteractionAt: last, days: [
      { day: "2026-10-20", typedMessages: 1, cardAnswers: 0, cardPrompts: 0, secretPrompts: 0, secretSaved: 0 },
      { day: "2026-11-26", typedMessages: 0, cardAnswers: 0, cardPrompts: 5, secretPrompts: 0, secretSaved: 0 },
      { day: "2026-11-27", typedMessages: 1, cardAnswers: 0, cardPrompts: 1, secretPrompts: 1, secretSaved: 0 },
      { day: "2026-11-28", typedMessages: 3, cardAnswers: 1, cardPrompts: 2, secretPrompts: 2, secretSaved: 0 },
      { day: "2026-11-29", typedMessages: 0, cardAnswers: 0, cardPrompts: 0, secretPrompts: 0, secretSaved: 1 },
    ],
  });
  assert(hours);
  assert.equal(hours.length, 35 * 24);
  assert.equal(hours[0]?.hourUtc, "2026-10-25T02");
  assert.deepEqual(hours.at(-1), { hourUtc: "2026-11-29T01", typedMessages: 0, cardAnswers: 0, cardPrompts: 0, secretPrompts: 0, secretSaved: 0 });
  assert.deepEqual(hours.filter(({ typedMessages, cardAnswers, cardPrompts, secretPrompts, secretSaved }) => typedMessages + cardAnswers + (cardPrompts ?? 0) + secretPrompts + secretSaved), [
    { hourUtc: "2026-11-26T00", typedMessages: 0, cardAnswers: 0, cardPrompts: 5, secretPrompts: 0, secretSaved: 0 },
    { hourUtc: "2026-11-27T12", typedMessages: 1, cardAnswers: 0, cardPrompts: 1, secretPrompts: 1, secretSaved: 0 },
    { hourUtc: "2026-11-28T08", typedMessages: 2, cardAnswers: 1, cardPrompts: 2, secretPrompts: 2, secretSaved: 0 },
    { hourUtc: "2026-11-28T15", typedMessages: 1, cardAnswers: 0, cardPrompts: 0, secretPrompts: 0, secretSaved: 0 },
    { hourUtc: "2026-11-29T00", typedMessages: 0, cardAnswers: 0, cardPrompts: 0, secretPrompts: 0, secretSaved: 1 },
  ]);
  assert.doesNotMatch(JSON.stringify({ rollup, hours }), /message fixture|choice|placeholder/);
  assert.deepEqual(await readNativeT3OwnerInteractionsAsync(path, "local", new AbortController().signal, now), { ...rollup, hours });
});

test("incremental owner interaction rollups keep historical days and replace complete rescanned days", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ostrom-owner-window-"));
  const path = join(dir, "statev2.sqlite");
  const db = new DatabaseSync(path);
  const now = new Date("2026-11-29T01:10:00Z");
  const store = PlatformStore.open(":memory:", { now: () => now.toISOString() });
  t.after(() => { store.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  db.exec("CREATE TABLE orchestration_v2_projection_messages (role TEXT, created_at TEXT, payload_json TEXT)");
  const insert = db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES ('user', ?, ?)");
  const typed = '{"createdBy":"user","creationSource":"web"}';
  insert.run("2026-10-20T00:00:00.000Z", typed);
  insert.run("2026-11-28T00:00:00.000Z", typed);
  const first = store.upsertOwnerInteractionRollup(readNativeT3OwnerInteractions(path, "local", now));
  db.exec("DELETE FROM orchestration_v2_projection_messages WHERE created_at >= '2026-11-28'");
  insert.run("2026-11-29T00:20:00.000Z", typed);
  const recent = await readNativeT3OwnerInteractionsAsync(path, "local", new AbortController().signal, now,
    { sinceIso: "2026-11-28T00:00:00.000Z", earlierCoverageStartAt: first.coverageStartAt ?? null });
  assert.deepEqual(recent.days.map(({ day }) => day), ["2026-11-29"]);
  assert.equal(recent.coverageStartAt, first.coverageStartAt);
  assert.equal(recent.latestInteractionAt, "2026-11-29T00:20:00.000Z");
  assert.equal(recent.hours?.[0]?.hourUtc, "2026-11-28T00");
  assert.equal(recent.hours?.[0]?.typedMessages, 0);
  store.upsertOwnerInteractionRollup(recent, "2026-11-28");
  assert.deepEqual(store.readOwnerInteractionSummary().days.map(({ day, typedMessages }) => [day, typedMessages]),
    [["2026-10-20", 1], ["2026-11-29", 1]]);
});

test("aborting an in-flight owner interaction collection stops the SQLite child", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ostrom-owner-abort-"));
  const path = join(dir, "statev2.sqlite");
  const db = new DatabaseSync(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  db.exec("CREATE TABLE orchestration_v2_projection_messages (role TEXT, created_at TEXT, payload_json TEXT); BEGIN EXCLUSIVE");
  const controller = new AbortController();
  const aborted = assert.rejects(readNativeT3OwnerInteractionsAsync(path, "local", controller.signal), { name: "AbortError" });
  await setImmediate();
  controller.abort();
  await aborted;
});

const reviewSha = "0123456789abcdef0123456789abcdef01234567";
const otherSha = "f".repeat(40);
const attemptId = (n: number) => `123e4567-e89b-42d3-a456-${n.toString().padStart(12, "0")}`;
const dispatch = (n: number, route = "review") =>
  `Pilot-Dispatch: schema=awb-dispatch/v1 · attempt_id=${attemptId(n)} · job_kind=${route} · tier=sol · attempt_n=1`;
const handback = (n: number, {
  outcome = "accepted", reason = "null", verdict = "fail", sha = reviewSha, route = "review",
} = {}) =>
  `Pilot-Handback: schema=awb-handback/v1 · attempt_id=${attemptId(n)} · job_kind=${route} · tier=sol · attempt_n=1` +
  ` · attempt_outcome=${outcome} · failure_reason=${reason} · verdict=${verdict} · head_sha=${sha}`;
const reviewLine = (sha = reviewSha) => `Review-Verdict: verdict=fail · head_sha=${sha}`;
const review = (sha = reviewSha) => `${reviewLine(sha)}\nOutcome: completed`;

function pilotFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "ostrom-pilot-"));
  const path = join(dir, "statev2.sqlite");
  const db = new DatabaseSync(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const table = "orchestration_v2_projection_";
  db.exec(`
    CREATE TABLE ${table}threads (thread_id TEXT PRIMARY KEY, payload_json TEXT);
    CREATE TABLE ${table}runs (
      run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, provider TEXT, provider_thread_id TEXT,
      status TEXT, completed_at TEXT, payload_json TEXT
    );
    CREATE TABLE ${table}nodes (
      node_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, root_node_id TEXT, kind TEXT, status TEXT, completed_at TEXT
    );
    CREATE TABLE ${table}provider_threads (provider_thread_id TEXT PRIMARY KEY, driver TEXT);
    CREATE TABLE ${table}subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT, child_thread_id TEXT, origin TEXT);
    CREATE TABLE ${table}messages (
      message_id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, node_id TEXT, role TEXT, streaming INTEGER,
      created_at TEXT, updated_at TEXT, payload_json TEXT
    );
  `);
  let counter = 0;
  function thread(id: string, parent?: string) {
    db.prepare(`INSERT INTO ${table}threads VALUES (?, ?)`).run(id, JSON.stringify(parent === undefined ? {} : {
      lineage: { parentThreadId: parent, relationshipToParent: "subagent" },
      forkedFrom: { type: "node", nodeId: `task-${id}` },
    }));
    if (parent !== undefined) db.prepare(`INSERT INTO ${table}subagents VALUES (?, ?, ?, 'app_owned')`).run(`task-${id}`, parent, id);
  }
  function message(id: string, threadId: string, provider: string, text: string, {
    parent, role = parent === undefined ? "assistant" : "user", streaming = 0, status = "completed", ordinal = 1,
    payload = {}, runFrom, node = {},
  }: {
    parent?: string; role?: "user" | "assistant"; streaming?: number; status?: string; ordinal?: number; payload?: object;
    runFrom?: string; node?: { runId?: string; rootNodeId?: string; status?: string };
  } = {}) {
    const at = new Date(Date.UTC(2026, 10, 29) + ++counter * 1000).toISOString();
    const runId = `run-${runFrom ?? id}`;
    const rootNodeId = `root-${runFrom ?? id}`;
    if (runFrom === undefined) {
      const providerThreadId = `native-${id}`;
      db.prepare(`INSERT OR REPLACE INTO ${table}provider_threads VALUES (?, ?)`).run(
        providerThreadId, provider === "claude" ? "claudeAgent" : provider,
      );
      db.prepare(`INSERT OR REPLACE INTO ${table}runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        runId, threadId, ordinal, `${provider}-fixture-instance`, providerThreadId, status, status === "completed" ? at : null,
        JSON.stringify({ startedAt: status === "queued" ? null : at, userMessageId: role === "user" ? id : "input", rootNodeId }),
      );
    }
    const assistant = role === "assistant";
    const nodeId = assistant ? `${provider}-item-${id}` : rootNodeId;
    const nodeStatus = node.status ?? status;
    db.prepare(`INSERT OR REPLACE INTO ${table}nodes VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      nodeId, threadId, node.runId ?? runId, node.rootNodeId ?? rootNodeId,
      assistant ? "assistant_message" : "root_turn", nodeStatus, nodeStatus === "completed" ? at : null,
    );
    db.prepare(`INSERT OR REPLACE INTO ${table}messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, threadId, runId, nodeId, role, streaming, at, at, JSON.stringify({
        createdBy: "agent", creationSource: role === "user" ? "mcp" : "provider",
        ...(parent === undefined ? {} : { senderThreadId: parent }), text, ...payload,
      }),
    );
  }
  const read = () => readNativeT3OwnerInteractions(path, "fixture-host", undefined, "pilot");
  return { path, thread, message, read };
}

test("pilot-attempts record accepts the collector CLI output directly over the socket", async (t) => {
  const { path, thread, message, read } = pilotFixture(t);
  thread("manager");
  thread("child-1", "manager");
  thread("child-2", "manager");
  message("dispatch-1", "child-1", "codex", dispatch(1, "repo-change"), { parent: "manager" });
  message("dispatch-2", "child-2", "codex", dispatch(2, "repo-change"), { parent: "manager" });
  message("handbacks", "manager", "claude", [
    handback(1, { route: "repo-change", verdict: "null" }),
    handback(2, { route: "repo-change", verdict: "pass", sha: "null" }),
  ].join("\n"));
  let exported = "";
  const failOnStderr = { write: (message: string) => assert.fail(message) };
  assert.equal(await runPlatformCli(["owner-interactions", "collect", "--host", "fixture-host", "--t3-db", path, "--pilot-attempts"], {
    stdout: { write: (chunk) => { exported += chunk; } }, stderr: failOnStderr,
  }), 0);
  const store = PlatformStore.open(":memory:", { now: () => "2026-11-29T12:00:00Z" });
  const socketPath = join(dirname(path), "platform.sock");
  const api = await startPlatformApiServer({ store, socketPath });
  t.after(async () => { await api.close(); store.close(); });
  let result = "";
  assert.equal(await runPlatformCli(["--socket", socketPath, "--json", "pilot-attempts", "record", "--stdin-json"], {
    stdin: Readable.from([exported]), stdout: { write: (chunk) => { result += chunk; } }, stderr: failOnStderr,
  }), 0);
  assert.deepEqual(JSON.parse(result), { hostId: "fixture-host", upsertedAttempts: 2, upsertedUnjoined: 0 });
  const { attempts } = await new PlatformApiClient(socketPath)
    .request<ReturnType<PlatformStore["listPilotAttempts"]>>("GET", "/v1/pilot-attempts");
  // The store lists attempts by dispatch time, newest first.
  assert.deepEqual(attempts.map(({ fields, dispatch, handback, review, earlyStop }) => ({
    fields, dispatch, handback, review, earlyStop,
  })), read().confirmed.toReversed());
  assert.deepEqual(attempts.map(({ fields }) => [fields.verdict, fields.headSha]), [["pass", null], [null, reviewSha]]);
});

test("pilot-attempts record batches large reports and aggregates upsert counts", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ostrom-pilot-batches-"));
  const socketPath = join(dir, "platform.sock");
  const store = PlatformStore.open(":memory:", { now: () => "2026-11-29T12:00:00Z" });
  const api = await startPlatformApiServer({ store, socketPath });
  t.after(async () => { await api.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });

  const report = {
    hostId: "fixture-host", available: true, confirmed: [], provisional: [], metadata: "kept",
    unjoined: Array.from({ length: 1_600 }, (_, index) => ({
      source: {
        provider: "codex", threadId: "fixture-thread", runId: "fixture-run",
        messageId: `${String(index).padStart(12, "0")}${"x".repeat(500)}`, at: "2026-11-29T12:00:00.000Z",
      }, kind: "multiple", reason: "malformed",
    })),
  };
  const input = JSON.stringify(report);
  assert.ok(Buffer.byteLength(input, "utf8") > 512 * 1024);
  assert.ok(Buffer.byteLength(input, "utf8") > 1024 * 1024);
  let output = "";
  let stderr = "";
  assert.equal(await runPlatformCli(["--socket", socketPath, "--json", "pilot-attempts", "record", "--stdin-json"], {
    stdin: Readable.from([input]), stdout: { write: (chunk) => { output += chunk; } },
    stderr: { write: (chunk) => { stderr += chunk; } },
  }), 0, stderr);
  assert.deepEqual(JSON.parse(output), { hostId: "fixture-host", upsertedAttempts: 0, upsertedUnjoined: 1_600 });
  assert.equal(store.listPilotAttempts().unjoined.length, 1_600);
});

test("pilot-attempts record rejects one oversized item before sending", async () => {
  let stderr = "";
  const report = {
    hostId: "fixture-host", available: true, confirmed: [], provisional: [],
    unjoined: [{ source: { provider: "codex", threadId: "thread", runId: "run", messageId: "message",
      at: "2026-11-29T12:00:00.000Z" }, kind: "multiple", reason: "malformed", extra: "x".repeat(512 * 1024) }],
  };
  assert.equal(await runPlatformCli(["--socket", "/does/not/exist", "pilot-attempts", "record", "--stdin-json"], {
    stdin: Readable.from([JSON.stringify(report)]), stdout: { write: () => undefined },
    stderr: { write: (chunk) => { stderr += chunk; } },
  }), 2);
  assert.match(stderr, /pilot-attempt record exceeds the 512 KiB request batch limit/);
});

test("one manager turn joins multiple handbacks to their separate attempts", (t) => {
  const { thread, message, read } = pilotFixture(t);
  thread("manager");
  thread("child", "manager");
  message("dispatch-1", "child", "codex", dispatch(1, "repo-change"), { parent: "manager" });
  message("dispatch-2", "child", "codex", dispatch(2, "repo-change"), { parent: "manager" });
  message("handbacks", "manager", "claude", `${handback(1, { route: "repo-change", verdict: "null", sha: reviewSha })}\n` +
    `${handback(2, { route: "repo-change", verdict: "pass", sha: "null" })}\nOutcome: completed`);
  message("dispatch-3", "child", "codex", dispatch(3, "repo-change"), { parent: "manager" });
  message("dispatch-4", "child", "codex", dispatch(4, "repo-change"), { parent: "manager" });
  message("handbacks-without-outcome", "manager", "claude", `${handback(3, { route: "repo-change" })}\n${handback(4, { route: "repo-change" })}`);
  const report = read();
  assert.deepEqual(report.confirmed.map(({ fields }) => [fields.attemptId, fields.verdict, fields.headSha]), [
    [attemptId(1), null, reviewSha], [attemptId(2), "pass", null],
    [attemptId(3), "fail", reviewSha], [attemptId(4), "fail", reviewSha],
  ]);
  assert.deepEqual(report.unjoined, []);
});

test("native T3 pilot attempt evidence joins across each provider with a clean export", (t) => {
  const { path, thread, message, read } = pilotFixture(t);
  const now = new Date("2026-11-29T00:10:00Z");
  thread("owner-thread");
  for (const creationSource of ["web", "mobile"]) {
    message(`typed-${creationSource}`, "owner-thread", "codex", "private owner message", {
      role: "user", payload: { createdBy: "user", creationSource },
    });
  }
  const before = readNativeT3OwnerInteractions(path, "fixture-host", now);
  const counts = { typedMessages: 2, cardAnswers: 0, cardPrompts: 0, secretPrompts: 0, secretSaved: 0 };
  assert.deepEqual(before.days, [{ day: "2026-11-29", ...counts }]);
  assert.deepEqual(before.hours, [{ hourUtc: "2026-11-29T00", ...counts }]);
  for (const [index, provider] of ["antigravity", "claude", "codex"].entries()) {
    const n = index + 1;
    const manager = `manager-${n}`;
    const worker = `worker-${n}`;
    thread(manager);
    thread(worker, manager);
    message(`brief-${n}`, worker, provider,
      `private brief\n\n${dispatch(n)}  \r\n\nEmit this template:\nReview-Verdict: verdict=<verdict> · head_sha=<sha>`,
      { parent: manager });
    const prStatus = `PR https://github.com/fixture/repo/pull/${n}, head ${reviewSha}, checks and reviews pending`;
    message(`review-${n}`, worker, provider,
      `private review\n\n${reviewLine()}  \r\nOutcome: completed\n${prStatus}`, { runFrom: `brief-${n}` });
    message(`handback-${n}`, manager, provider,
      `private handback\n\n${reviewLine()}\n\n${handback(n)}  \r\nOutcome: completed\n${prStatus}`);
  }
  const report = read();
  assert.equal(report.available, true);
  assert.equal(report.confirmed.length, 3);
  assert.deepEqual(report.confirmed.map((attempt) => [attempt.dispatch.provider, attempt.handback.provider, attempt.review?.provider]),
    ["antigravity", "claude", "codex"].map((provider) => [provider, provider, provider]));
  assert.deepEqual(report.confirmed[0]?.fields, {
    attemptId: attemptId(1), attemptN: 1, jobKind: "review", tier: "sol",
    outcome: "accepted", failureReason: null, verdict: "fail", headSha: reviewSha,
  });
  assert.deepEqual(report.provisional, []);
  assert.deepEqual(report.unjoined, []);
  assert.doesNotMatch(JSON.stringify(report), /private|Outcome:|Pilot-Dispatch:|Review-Verdict:/);
  assert.deepEqual(readNativeT3OwnerInteractions(path, "fixture-host", now), before);
});

test("native T3 pilot collection ignores code, quotes, relays, and unfinalized rows", (t) => {
  const { thread, message, read } = pilotFixture(t);
  thread("manager");
  thread("child", "manager");
  const line = handback(1);
  for (const [id, text] of [
    ["quoted", `> ${line}`], ["lazy-quote", `> private quote\n${line}`],
    ["fenced", "````text\n```\n" + line + "\n````"], ["tildes", "~~~\n" + line + "\n~~~"],
    ["inline", "`" + line + "`"], ["spanning-inline", "Sample ``code\n" + line + "\nend``"],
    ["indented", "    " + line],
  ] as const) message(id, "manager", "claude", text);
  message("stream", "manager", "claude", line, { streaming: 1 });
  message("not-final", "manager", "claude", line, { status: "running", node: { status: "completed" } });
  message("node-not-final", "manager", "claude", line, { node: { status: "running" } });
  message("foreign-node-run", "manager", "claude", line, { node: { runId: "run-not-final" } });
  message("foreign-node-root", "manager", "claude", line, { node: { rootNodeId: "root-not-final" } });
  message("notification", "manager", "claude", line, { payload: { notification: {} } });
  message("relay", "manager", "claude", line, { payload: { senderThreadId: "elsewhere" } });
  message("delegated-notice", "manager", "claude", line, { payload: { delegatedCompletion: {} } });
  message("linked-relay", "manager", "claude", line, { payload: { linkedSender: {} } });
  message("launch-queued", "child", "codex", dispatch(1), { parent: "manager", status: "queued" });
  message("relay-brief", "child", "codex", dispatch(1), { parent: "manager", payload: { notification: {} } });
  assert.deepEqual(read(), { hostId: "fixture-host", available: true, confirmed: [], provisional: [], unjoined: [] });
});

test("finalized wire lines with the wrong T3 role or lineage are visible as unjoined", (t) => {
  const { thread, message, read } = pilotFixture(t);
  thread("manager");
  thread("child", "manager");
  thread("orphan", "missing-manager");
  message("manager-dispatch", "manager", "claude", dispatch(1));
  message("user-dispatch", "manager", "claude", dispatch(1), {
    role: "user", payload: { createdBy: "user", creationSource: "web" },
  });
  message("orphan-dispatch", "orphan", "codex", dispatch(1), { parent: "missing-manager" });
  message("fake-brief", "child", "codex", dispatch(1), { parent: "third-party" });
  message("late-brief", "child", "codex", dispatch(1), { parent: "manager", ordinal: 2 });
  message("child-handback", "child", "codex", handback(1, { outcome: "blocked" }));
  message("user-handback", "manager", "claude", handback(1), { role: "user" });
  message("manager-verdict", "manager", "claude", review());
  message("user-verdict", "child", "codex", review(), { parent: "manager" });
  const report = read();
  assert.deepEqual(report.confirmed, []);
  assert.deepEqual(report.provisional, []);
  assert.deepEqual(report.unjoined.map(({ source, reason }) => [source.messageId, reason]), [
    "manager-dispatch", "user-dispatch", "orphan-dispatch", "fake-brief", "late-brief",
    "child-handback", "user-handback", "manager-verdict", "user-verdict",
  ].map((id) => [id, "wrong_origin"]));
});

test("Worker echoes and peer relays are classified by origin before wire validation", (t) => {
  const { thread, message, read } = pilotFixture(t);
  thread("manager");
  thread("child", "manager");
  const misplaced = "\nIntervening prose\nOutcome: completed";
  message("worker-echo", "child", "codex", handback(1) + misplaced);
  message("worker-mixed-echo", "child", "codex", `${dispatch(1)}\n${handback(1)}`);
  const relay = { role: "user", payload: { senderThreadId: "peer-fixture" } } as const;
  const footer = "\n-- WB_MSG kind=result re=none";
  message("relayed-dispatch", "manager", "codex", dispatch(1).replace("awb-dispatch/v1", "awb-dispatch/v2") + footer, relay);
  message("relayed-handback", "manager", "codex", handback(1) + misplaced + footer, relay);
  message("relayed-review", "manager", "codex", reviewLine() + misplaced + footer, relay);
  const report = read();
  assert.deepEqual(report.confirmed, []);
  assert.deepEqual(report.provisional, []);
  assert.deepEqual(report.unjoined.map(({ source, kind, reason, fields }) => [source.messageId, kind, reason, fields]), [
    ["worker-echo", "handback", "wrong_origin", undefined],
    ["worker-mixed-echo", "multiple", "wrong_origin", undefined],
    ["relayed-dispatch", "dispatch", "wrong_origin", undefined],
    ["relayed-handback", "handback", "wrong_origin", undefined],
    ["relayed-review", "review", "wrong_origin", undefined],
  ]);
});

test("multiple dispatches, multiple reviews and duplicate handback IDs remain malformed", (t) => {
  const { thread, message, read } = pilotFixture(t);
  thread("manager");
  thread("child", "manager");
  message("two-dispatches", "child", "codex", `${dispatch(1)}\n${dispatch(2)}`, { parent: "manager" });
  message("duplicate-handbacks", "manager", "codex",
    `${handback(1)}\n${handback(1).replace(attemptId(1), attemptId(1).toUpperCase())}`);
  message("two-reviews", "child", "codex", `${reviewLine()}\n${review()}`);
  const report = read();
  assert.deepEqual(report.confirmed, []);
  assert.deepEqual(report.provisional, []);
  assert.deepEqual(report.unjoined.map(({ source, kind, reason }) => [source.messageId, kind, reason]), [
    ["two-dispatches", "multiple", "malformed"],
    ["duplicate-handbacks", "handback", "malformed"],
    ["two-reviews", "multiple", "malformed"],
  ]);
});

test("early stop stays provisional, and source updates and terminal replays count once", (t) => {
  const { thread, message, read } = pilotFixture(t);
  thread("manager");
  thread("child", "manager");
  message("dispatch", "child", "codex", dispatch(1), { parent: "manager" });
  const early = handback(1, { outcome: "early_stop", reason: "early_stop", verdict: "null", sha: "null" });
  message("early", "manager", "antigravity", early);
  assert.equal(read().confirmed.length, 0);
  assert.equal(read().provisional[0]?.fields.outcome, "early_stop");
  message("early-replay", "manager", "antigravity", early);
  message("review", "child", "codex", `Review-Verdict: fail head=${reviewSha}\nOutcome: completed`, { ordinal: 2 });
  message("completion", "manager", "antigravity", handback(1));
  message("completion-replay-1", "manager", "antigravity", handback(1));
  message("completion-replay-2", "manager", "antigravity", handback(1));
  message("completion-replay-2", "manager", "antigravity", handback(1)); // projection update to the same source message
  message("late-early-replay", "manager", "antigravity", early);
  const report = read();
  assert.deepEqual(report.provisional, []);
  assert.deepEqual(report.unjoined, []);
  assert.equal(report.confirmed.length, 1);
  assert.equal(report.confirmed[0]?.earlyStop?.messageId, "early");
  assert.equal(report.confirmed[0]?.handback.messageId, "completion");
  assert.equal(report.confirmed[0]?.review?.messageId, "review");
});

test("an accepted review handback with a head SHA and no verdict stays unjoined", (t) => {
  const { thread, message, read } = pilotFixture(t);
  thread("manager");
  thread("child", "manager");
  message("dispatch", "child", "codex", dispatch(1), { parent: "manager" });
  message("no-verdict", "manager", "codex", handback(1, { verdict: "null" }));
  const report = read();
  assert.deepEqual(report.confirmed, []);
  assert.deepEqual(report.provisional, []);
  assert.deepEqual(report.unjoined.map(({ source, reason }) => [source.messageId, reason]), [
    ["no-verdict", "review_mismatch"],
    ["dispatch", "missing_handback"],
  ]);
});

test("unmatched and malformed rows remain visible outside confirmed attempts", (t) => {
  const { thread, message, read } = pilotFixture(t);
  thread("manager");
  thread("unrelated-manager");
  thread("child", "manager");
  message("dispatch", "child", "claude", dispatch(1), { parent: "manager" });
  message("review", "child", "claude", review(otherSha));
  message("wrong-head", "manager", "codex", handback(1));
  message("wrong-origin", "unrelated-manager", "codex", handback(1));
  message("wrong-tier", "manager", "codex", handback(1).replace("tier=sol", "tier=luna"));
  message("wrong-number", "manager", "codex", handback(1).replace("attempt_n=1", "attempt_n=2"));
  message("blocked", "manager", "codex", handback(2, { outcome: "blocked", reason: "quota_or_route", verdict: "null", sha: "null" }));
  message("malformed", "manager", "codex", handback(3).replace("tier=sol", "tier=private text"));
  message("invalid-attempt-number", "manager", "codex", handback(3).replace("attempt_n=1", "attempt_n=9007199254740992"));
  message("wrong-separator", "manager", "codex", handback(3).replaceAll(" · ", " | "));
  message("bad-outcome-trailer", "manager", "codex", handback(3) + "\nOutcome: completed\nother text");
  message("unsupported", "manager", "codex", handback(3).replace("awb-handback/v1", "awb-handback/v2"));
  const report = read();
  const reasons = Object.fromEntries(report.unjoined.map(({ source, reason }) => [source.messageId, reason]));
  assert.deepEqual(report.confirmed, []);
  assert.deepEqual(report.provisional, []);
  assert.deepEqual(reasons, {
    dispatch: "missing_handback", review: "missing_handback", "wrong-head": "review_mismatch",
    "wrong-origin": "missing_dispatch", "wrong-tier": "dispatch_mismatch", "wrong-number": "missing_dispatch",
    blocked: "pre_launch_blocked", malformed: "malformed", "invalid-attempt-number": "malformed",
    "wrong-separator": "malformed", "bad-outcome-trailer": "malformed", unsupported: "unsupported_schema",
  });
  assert.doesNotMatch(JSON.stringify(report), /private text|other text/);
});
