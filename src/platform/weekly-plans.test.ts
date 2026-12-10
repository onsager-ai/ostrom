import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { startPlatformApiServer } from "./api.ts";
import { mcpToolDefinitions } from "./capabilities.ts";
import { startPlatformDashboard } from "./dashboard.ts";
import { createHttpToken } from "./http-tokens.ts";
import { createOperatorMcpHandler } from "./mcp.ts";
import { runOstromCli } from "./ostrom-cli.ts";
import { PlatformConflictError, PlatformStore, PlatformValidationError } from "./store.ts";
import { readWeeklyPlanDraft, weeklyPlanCanonical } from "./weekly-plans.ts";

const week = "2026-12-07";
const now = "2026-12-08T12:00:00.000Z";
const catalog = {
  id: "catalog", title: "Check catalog records", metricName: "Catalog checks", metricUnit: "records",
  target: 12, comparison: ">=", evidenceCheckDate: "2026-12-10", evidence: "Count checked catalog records",
};
const inventory = { ...catalog, id: "inventory", title: "Check inventory records" };
const draft = {
  lane: "catalog", weekStart: week, expectedRevisionId: null, author: "fixture-writer",
  requestId: "initial", changeReason: "Create the weekly plan", objective: "Check catalog coverage",
  scopeRefs: ["fixture-scope"], keyResults: [catalog, inventory],
};

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-weekly-plans-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "platform.sqlite");
  const env = { XDG_RUNTIME_DIR: directory, XDG_STATE_HOME: directory };
  return { directory, path, env };
}

test("weekly plan version 1 canonical bytes and digest match the golden vector", () => {
  const input = readWeeklyPlanDraft({
    ...draft,
    objective: " Check café coverage ",
    scopeRefs: ["fixture-scope", "second-scope"],
    keyResults: [{
      declaredCurrent: { source: "fixture-source", observedAt: "2026-12-08T20:00:00+08:00", value: -0 },
      ...catalog, target: -0,
    }, { ...inventory, evidenceCheckDate: null }],
  }, (value) => new Date(String(value)).toISOString());
  const canonical = weeklyPlanCanonical(input, "plan-fixture", "rev-fixture", "lane-fixture");
  assert.equal(canonical, [
    '{"schemaVersion":1,"planId":"plan-fixture","revisionId":"rev-fixture","laneId":"lane-fixture","weekStart":"2026-12-07",',
    '"predecessorId":null,"objective":" Check café coverage ","scopeRefs":["fixture-scope","second-scope"],"keyResults":[',
    '{"id":"catalog","title":"Check catalog records","metricName":"Catalog checks","metricUnit":"records","target":0,',
    '"comparison":">=","evidenceCheckDate":"2026-12-10","evidence":"Count checked catalog records","goalId":null,',
    '"checkpointId":null,"declaredCurrent":{"value":0,"observedAt":"2026-12-08T12:00:00.000Z","source":"fixture-source"}},',
    '{"id":"inventory","title":"Check inventory records","metricName":"Catalog checks","metricUnit":"records","target":12,',
    '"comparison":">=","evidenceCheckDate":null,"evidence":"Count checked catalog records","goalId":null,',
    '"checkpointId":null,"declaredCurrent":null}]}',
  ].join(""));
  assert.equal(createHash("sha256").update(canonical).digest("hex"),
    "5d62509ce248e80cb75233c8c771f9707621ad3430f8625d91628fc9677ca513");
});

test("draft revisions bind the canonical content, retain history and make retries idempotent", (t) => {
  const { path } = fixture(t);
  let store = PlatformStore.open(path, { now: () => now });
  try {
    const lane = store.createLane({ slug: draft.lane, name: "Catalog", ownerHost: "fixture-host",
      ownerEnvId: "fixture-env", ownerThreadId: "fixture-thread" });
    const other = store.createLane({ slug: "inventory", name: "Inventory", ownerHost: "fixture-host",
      ownerEnvId: "fixture-env", ownerThreadId: "other-thread" });
    const legacy = store.setGoal({ laneId: lane.id, weekStart: week, statement: "Run weekly checks",
      metricName: "checks", metricTarget: 1, weeklyPlan: { objective: "Legacy plan" } });
    const wrongGoal = store.setGoal({ laneId: lane.id, weekStart: "2026-12-14", statement: "Next week",
      metricName: "checks", metricTarget: 2 });
    const checkpoint = store.addCheckpointAsOwner("fixture-env/fixture-thread", { laneSlug: lane.slug,
      kind: "ack", summary: "Checked the catalog" });
    const wrongCheckpoint = store.addCheckpointAsOwner("fixture-env/other-thread", { laneSlug: other.slug,
      kind: "ack", summary: "Checked inventory" });
    for (const keyResults of [
      [{ ...catalog, goalId: wrongGoal.id }],
      [{ ...catalog, checkpointId: wrongCheckpoint.id }],
      [{ ...catalog, declaredCurrent: { value: 0, observedAt: now } }],
      [catalog, catalog],
    ]) {
      assert.throws(() => store.createWeeklyPlanDraft({ ...draft, keyResults }), PlatformValidationError);
    }
    assert.throws(() => store.createWeeklyPlanDraft({ ...draft, status: "active" }), /unknown draft field/);
    assert.throws(() => store.createWeeklyPlanDraft({ ...draft, weekStart: "2026-12-08" }), /Monday/);
    assert.deepEqual(store.listWeeklyPlans(week, null, 20, null).plans, []);

    const kr = { ...catalog, goalId: legacy.id, checkpointId: checkpoint.id,
      declaredCurrent: { value: -0, observedAt: "2026-12-08T20:00:00+08:00" } };
    const input = { ...draft, keyResults: [kr, { ...inventory, evidenceCheckDate: null }] };
    const first = store.createWeeklyPlanDraft(input);
    const firstContent = first.content;
    assert.equal(first.schemaVersion, 1);
    assert.equal(firstContent.laneId, lane.id);
    assert.equal(firstContent.weekStart, week);
    assert.equal(firstContent.predecessorId, null);
    assert.deepEqual(firstContent.keyResults.map(({ id }) => id), [catalog.id, inventory.id]);
    assert.deepEqual(firstContent.keyResults[0]?.declaredCurrent, { value: 0, observedAt: now, source: null });
    assert.equal(firstContent.keyResults[0]?.goalId, legacy.id);
    assert.equal(firstContent.keyResults[0]?.checkpointId, checkpoint.id);
    assert.equal(firstContent.keyResults[1]?.evidenceCheckDate, null);
    assert.equal(first.digest, createHash("sha256").update(JSON.stringify(firstContent)).digest("hex"));
    assert.deepEqual(first.draft, { author: draft.author, attribution: "asserted", requestId: draft.requestId,
      changeReason: draft.changeReason, createdAt: now });
    assert.equal(first.measurementStatus, "unknown");

    const amended = { ...input, requestId: "amend", expectedRevisionId: first.revisionId, changeReason: "Raise the target",
      keyResults: [{ ...kr, target: 14 }, inventory] };
    const second = store.createWeeklyPlanDraft(amended);
    assert.notEqual(second.digest, first.digest);
    assert.equal(second.content.planId, firstContent.planId);
    assert.equal(second.content.predecessorId, first.revisionId);
    assert.throws(() => store.createWeeklyPlanDraft({ ...amended, requestId: "stale" }),
      (error) => error instanceof PlatformConflictError && error.message.includes(second.revisionId));
    assert.throws(() => store.createWeeklyPlanDraft({ ...input, keyResults: [...input.keyResults].reverse() }),
      /requestId already used/);

    store.close();
    const rolledBack = new DatabaseSync(path);
    try {
      rolledBack.exec("DELETE FROM platform_schema_version WHERE version >= 59");
      assert.equal(rolledBack.prepare("SELECT max(version) AS version FROM platform_schema_version").get()?.["version"], 58);
    } finally {
      rolledBack.close();
    }
    store = PlatformStore.open(path);
    const reordered = Object.fromEntries(Object.entries(kr).reverse());
    assert.deepEqual(store.createWeeklyPlanDraft({ ...input, keyResults: [reordered, input.keyResults[1]] }), first);
    const latest = store.showWeeklyPlan(firstContent.planId);
    assert.equal(latest.state, "pending");
    assert.equal(latest.approvedRevision, null);
    assert.equal(latest.proposedRevision.revisionId, second.revisionId);
    assert.deepEqual(latest.revision, second);
    const historical = store.showWeeklyPlan(firstContent.planId, first.revisionId);
    assert.deepEqual(historical.revision, first);
    assert.equal(historical.proposedRevision.revisionId, second.revisionId);
    assert.deepEqual(store.listGoals(lane.id).find(({ id }) => id === legacy.id), legacy);

    const raw = new DatabaseSync(path);
    try {
      assert.equal(raw.prepare("SELECT version FROM platform_schema_version WHERE version = 59").get()?.["version"], 59);
      raw.exec("PRAGMA foreign_keys = OFF");
      assert.throws(() => raw.exec("DELETE FROM weekly_plan"), /weekly plan identity is immutable/);
      assert.throws(() => raw.exec("UPDATE weekly_plan_revision SET change_reason = 'changed'"), /append-only/);
      assert.throws(() => raw.exec("DELETE FROM weekly_plan_revision"), /append-only/);
      assert.throws(() => raw.exec("INSERT OR REPLACE INTO weekly_plan_revision SELECT * FROM weekly_plan_revision"),
        /append-only/);
      assert.equal(raw.prepare("SELECT count(*) AS count FROM weekly_plan_revision").get()?.["count"], 2);
    } finally {
      raw.close();
    }
  } finally {
    store.close();
  }
});

test("private CLI, MCP and HTTP agree on lists and exact revisions, including generation-bound paging", async (t) => {
  const { directory, path, env } = fixture(t);
  const store = PlatformStore.open(path, { now: () => now });
  t.after(() => store.close());
  store.createLane({ slug: draft.lane, name: "Catalog" });
  store.createLane({ slug: "inventory", name: "Inventory" });
  const socketPath = join(directory, "platform.sock");
  const tokenFile = join(directory, "read.token");
  const tokensFile = join(directory, "tokens.json");
  const token = createHttpToken(tokensFile, "test-reader", "read,lane-write").token;
  writeFileSync(tokenFile, token, { mode: 0o600 });
  const server = await startPlatformApiServer({ store, socketPath, env, httpListen: "127.0.0.1:0", httpTokensFile: tokensFile });
  t.after(() => server.close());
  const { httpUrl } = server;
  assert(httpUrl);
  const headers = { authorization: `Bearer ${token}` };
  const cli = async (argv: string[], input?: unknown) => {
    let output = "";
    let errors = "";
    const status = await runOstromCli(["--json", "--socket", socketPath, "plan", ...argv], {
      env, stdout: { write: (value) => { output += value; } }, stderr: { write: (value) => { errors += value; } },
      ...(input === undefined ? {} : { stdin: Readable.from([JSON.stringify(input)]) }),
    });
    assert.equal(status, 0, errors);
    return JSON.parse(output) as unknown;
  };
  const first = await cli(["draft", "--stdin-json"], draft) as ReturnType<PlatformStore["createWeeklyPlanDraft"]>;
  const nextLane = store.createWeeklyPlanDraft({ ...draft, requestId: "inventory", lane: "inventory" });
  const handle = createOperatorMcpHandler({ apiUrl: httpUrl, tokenFile, env });
  const mcp = async (name: string, args: object) => {
    const reply = await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) as
      { result: { content: { text: string }[]; isError?: boolean } };
    assert.equal(reply.result.isError, undefined);
    return JSON.parse(reply.result.content[0]!.text) as unknown;
  };
  const listPath = `/v1/plans?week=${week}&limit=1`;
  const showPath = `/v1/plans/${first.content.planId}?revision=${first.revisionId}`;
  const request = (route: string, init = {}) => fetch(new URL(route, httpUrl), { headers, ...init });
  const list = await request(listPath);
  assert.equal(list.status, 200);
  assert.equal(list.headers.get("cache-control"), "no-store");
  const page = await list.json() as ReturnType<PlatformStore["listWeeklyPlans"]>;
  assert(page.nextCursor);
  assert.deepEqual(await cli(["list", "--week", week, "--limit", "1"]), page);
  assert.deepEqual(await mcp("weekly_plan_list", { week, limit: 1 }), page);
  const page2 = await (await request(`${listPath}&cursor=${page.nextCursor}`)).json() as typeof page;
  assert.equal(page2.nextCursor, null);
  assert.deepEqual([...page.plans, ...page2.plans].map(({ planId }) => planId),
    [first.content.planId, nextLane.content.planId].sort());
  assert.deepEqual(await cli(["list", "--week", week, "--limit", "1", "--cursor", page.nextCursor]), page2);
  assert.deepEqual(await mcp("weekly_plan_list", { week, limit: 1, cursor: page.nextCursor }), page2);
  assert.equal((await request(`${listPath}&cursor=${page.nextCursor}&lane=inventory`)).status, 400);
  assert.equal((await request(`/v1/plans?week=${week}&limit=201`)).status, 400);

  const amended = store.createWeeklyPlanDraft({ ...draft, requestId: "next", expectedRevisionId: first.revisionId });
  assert.equal((await request(`${listPath}&cursor=${page.nextCursor}`)).status, 409);
  const exact = await (await request(showPath)).json() as ReturnType<PlatformStore["showWeeklyPlan"]>;
  assert.deepEqual(exact.revision, first);
  assert.equal(exact.proposedRevision.revisionId, amended.revisionId);
  assert.deepEqual(await cli(["show", first.content.planId, "--revision", first.revisionId]), exact);
  assert.deepEqual(await mcp("weekly_plan_show", { id: first.content.planId, revision: first.revisionId }), exact);
  assert.equal((await request(`/v1/plans/${nextLane.content.planId}?revision=${first.revisionId}`)).status, 404);
  assert.equal((await request(showPath, { headers: {} })).status, 401);
  assert.equal((await request("/v1/plans", { method: "POST", body: JSON.stringify(draft) })).status, 403);
  assert(!mcpToolDefinitions("public_status").some(({ name }) => name.startsWith("weekly_plan_")));

  const dashboard = await startPlatformDashboard({ socketPath });
  t.after(() => dashboard.close());
  const url = new URL(dashboard.url);
  const bearer = new URLSearchParams(url.hash.slice(1)).get("token");
  assert.equal((await fetch(new URL(showPath, url), { headers: { authorization: `Bearer ${bearer}` } })).status, 404);
});
