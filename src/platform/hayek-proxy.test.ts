import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import type { IncomingHttpHeaders, OutgoingHttpHeaders, RequestOptions } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { PlatformApiClient, startPlatformApiServer } from "./api.ts";
import { sha256Hex } from "./connector-protocol.ts";
import { startPlatformDashboard } from "./dashboard.ts";
import { hayekAssertionHeader, hayekDeepRequestsPath, hayekRequestIdHeader } from "./hayek-routes.ts";
import { fixtureAccess } from "./m4-adapter.fixture.ts";
import { createServerWritePolicyConfig, verifyDecisionOwner } from "./m4-write-policy.ts";
import { PlatformStore } from "./store.ts";
import type { CreateDecisionInput } from "./store.ts";
import type { Decision, OwnerActionSloSummary } from "./types.ts";

const owner = { email: "owner@example.test", sub: "fixture-owner-subject" };
const publicUrl = "https://ostrom.example";
const list = "/v1/hayek/decisions";
const confirmations = "/v1/hayek/m4/confirmations";
const hayekAud = "fixture-hayek-owner";
const cfAssertionHeader = "cf-access-jwt-assertion";
const serviceName = "hayek-portal-client.access";

const decisionInput = {
  authority: "owner", category: "weekly_plan", urgency: "digest", title: "Review the plan",
  recommendation: "Ship", requestedBy: "fixture-team",
} satisfies CreateDecisionInput;

function send(target: RequestOptions, method: string, path: string, headers: OutgoingHttpHeaders, data?: unknown) {
  const body = data === undefined ? undefined : JSON.stringify(data);
  return new Promise<{ status: number | undefined; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = request({
      ...target, method, path,
      headers: { ...(body === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(body) }), ...headers },
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function fixture(t: TestContext, { pin = true, apiHayek = true, servicePin }: {
  pin?: boolean; apiHayek?: boolean; servicePin?: string;
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), "ostrom-hayek-"));
  const socketPath = join(dir, "api.sock");
  const ownerSubPinPath = join(dir, "owner-sub.pin");
  let clock = Date.now();
  const now = () => clock;
  const store = PlatformStore.open(":memory:", { now: () => new Date(now()) });
  const close: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const stop of close.reverse()) await stop();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const access = fixtureAccess();
  const api = await startPlatformApiServer({
    store, socketPath, ownerSubPinPath, fetchAccessJwks: access.options.fetchJwks, now,
    env: {
      ...access.env, XDG_STATE_HOME: dir, OSTROM_T3_TOKEN_PATH: join(dir, "missing-token"),
      OSTROM_M4_OWNER_EMAILS: owner.email,
      ...(pin ? { OSTROM_M4_OWNER_SUB: owner.sub } : {}),
      ...(apiHayek ? { OSTROM_HAYEK_ACCESS_AUD: hayekAud } : {}),
      ...(servicePin === undefined ? {} : { OSTROM_HAYEK_SERVICE_TOKEN_COMMON_NAME: servicePin }),
      OSTROM_M4_CHIEF_PM_SESSION_ID: "fixture-chief", OSTROM_M4_CHIEF_PM_ENVIRONMENT_ID: "fixture-environment",
    },
  });
  close.push(api.close);
  async function dashboard(hayekConfigured = true, dashboardServicePin = servicePin) {
    const server = await startPlatformDashboard({
      socketPath, publicUrl, cfAccess: access.options,
      ...(hayekConfigured ? { hayekAccess: { ...access.options, aud: hayekAud, now } } : {}),
      ...(dashboardServicePin === undefined ? {} : { hayekServiceTokenCommonName: dashboardServicePin }),
    });
    close.push(server.close);
    const url = new URL(server.url);
    return (method: string, path: string, headers: OutgoingHttpHeaders = {}, body?: unknown) =>
      send({ hostname: url.hostname, port: url.port }, method, path, { host: new URL(publicUrl).host, ...headers }, body);
  }
  const hayekToken = (overrides: Record<string, unknown> = {}) => access.assertion(owner.email, { sub: owner.sub, aud: hayekAud, ...overrides });
  const serviceToken = (overrides: Record<string, unknown> = {}) =>
    hayekToken({ email: undefined, sub: undefined, common_name: serviceName, ...overrides });
  return {
    store, dashboard, hayekToken, serviceToken, ownerSubPinPath, now, mainAud: access.options.aud,
    advance: (ms: number) => { clock += ms; },
    mainToken: access.assertion(owner.email, { sub: owner.sub }),
    client: new PlatformApiClient(socketPath),
    direct: (method: string, path: string, headers: OutgoingHttpHeaders, body?: unknown) => send({ socketPath }, method, path, headers, body),
  };
}

const deepRequest = {
  request_id: "guest/question #1", workspace: "research", caller_hash: "a1b2c3d4e5f6a7b8",
  request_text: "  Could you research this?\n\tInclude sources.  ",
  untrusted_user_input: true,
};

test("Hayek Deep Requests create one owner card per request and reflect owner decisions", async (t) => {
  const f = await fixture(t, { servicePin: ` ${serviceName} ` });
  const proxy = await f.dashboard();
  const credentials = { [cfAssertionHeader]: f.serviceToken({ common_name: ` ${serviceName} ` }) };
  const requestPath = (id: string) => `${hayekDeepRequestsPath}/${encodeURIComponent(id)}`;
  const submit = (body: unknown) => proxy("POST", hayekDeepRequestsPath, credentials, body);
  const status = (id: string) => proxy("GET", requestPath(id), credentials);
  const concurrent = await Promise.all([submit(deepRequest), submit(deepRequest)]);
  assert.deepEqual(concurrent.map(({ status }) => status).sort(), [200, 201]);
  const id = `hayek_deep_${sha256Hex(deepRequest.request_id).slice(0, 24)}`;
  const pending = { request_id: deepRequest.request_id, decision_id: id, status: "pending_approval" };
  for (const response of concurrent) assert.deepEqual(JSON.parse(response.body), pending);
  const decision = f.store.getDecision(id)!;
  assert.deepEqual(f.store.listDecisions(), [decision]);
  assert.deepEqual([decision.authority, decision.category, decision.urgency, decision.status, decision.laneId, decision.requestedBy],
    ["owner", "owner_action", "blocking_today", "pending", null, "hayek-portal"]);
  assert.equal(decision.title, "Guest Deep Request (research): Could you research this? Include sources.");
  assert.deepEqual(decision.options, ["Approve and queue research", "Reject"]);
  assert.deepEqual(decision.evidence, {
    kind: "hayek_deep_request", untrusted_user_input: true, request_id: deepRequest.request_id,
    workspace: "research", caller_hash: deepRequest.caller_hash, request_text: deepRequest.request_text.trim(),
    page_key: null, thread_id: null, created_at: decision.createdAt, submitted_via: serviceName,
  });
  assert.deepEqual(f.store.listDecisionEvents(id).map(({ kind }) => kind), ["created"]);
  assert.deepEqual(f.store.listRuns(), []);
  assert.deepEqual(f.store.pendingDecisionDeliveries(), []);
  const audit = f.store.listCapabilityWriteAudit({ interface: "hayek", capabilityId: "CAP-86" });
  assert.equal(audit.length, 2);
  for (const row of audit) assert.deepEqual([row.actor, row.targetId, row.outcome], [`service:${serviceName}`, id, "succeeded"]);

  const lane = f.store.createLane({ slug: "hayek", name: "Hayek" });
  const alternate = {
    ...deepRequest, request_id: "spec-payload", untrusted_user_input: undefined, untrusted_input: true,
    request_text: ("a".repeat(159) + "🦉").repeat(2), caller_hash: "a".repeat(64),
    page_key: " article ", thread_id: " thread ", created_at: "2026-12-06T01:02:03Z",
  };
  const next = await submit(alternate);
  assert.equal(next.status, 201, next.body);
  const nextId = JSON.parse(next.body).decision_id as string;
  const nextDecision = f.store.getDecision(nextId)!;
  assert.equal(nextDecision.laneId, lane.id);
  assert.equal(nextDecision.title, `Guest Deep Request (research): ${"a".repeat(159)}🦉…`);
  assert.deepEqual(nextDecision.evidence, {
    kind: "hayek_deep_request", untrusted_user_input: true, request_id: alternate.request_id,
    workspace: "research", caller_hash: alternate.caller_hash, request_text: alternate.request_text,
    page_key: "article", thread_id: "thread", created_at: alternate.created_at, submitted_via: serviceName,
  });
  const firstStatus = await status(deepRequest.request_id);
  assert.equal(firstStatus.status, 200);
  assert.deepEqual(JSON.parse(firstStatus.body), {
    ...pending, workspace: "research", created_at: decision.createdAt, decided_at: null,
  });

  const ownerHeaders = { [hayekAssertionHeader]: f.hayekToken() };
  for (const [action, expected, requestId, decisionId] of [
    ["approve", "approved", deepRequest.request_id, id],
    ["reject", "rejected", alternate.request_id, nextId],
  ] as const) {
    const challenge = await proxy("POST", confirmations, ownerHeaders, { action: `decision_${action}`, decisionId });
    assert.equal(challenge.status, 200, challenge.body);
    const resolved = await proxy("POST", `/v1/hayek/m4/decisions/${decisionId}/resolve`, ownerHeaders, {
      action, ...JSON.parse(challenge.body) as { confirmationToken: string },
    });
    assert.equal(resolved.status, 200, resolved.body);
    const current = f.store.getDecision(decisionId)!;
    assert(current.decidedAt);
    const read = await status(requestId);
    assert.equal(read.status, 200);
    assert.deepEqual(JSON.parse(read.body), {
      request_id: requestId, decision_id: decisionId, status: expected,
      workspace: "research", created_at: current.createdAt, decided_at: current.decidedAt,
    });
  }
  const retry = await submit({ ...deepRequest, workspace: "another", request_text: "A different question" });
  assert.equal(retry.status, 200);
  assert.deepEqual(JSON.parse(retry.body), { ...pending, status: "approved" });
  assert.deepEqual(f.store.getDecision(id)?.evidence, decision.evidence);
  assert.equal(f.store.listDecisions().length, 2);
  assert.equal((await status("missing")).status, 404);
  f.store.createDecision({ ...decisionInput, id: `hayek_deep_${sha256Hex("unrelated").slice(0, 24)}` });
  assert.equal((await status("unrelated")).status, 404);
});

test("Hayek Deep Request service authentication is enforced at both HTTP boundaries", async (t) => {
  const f = await fixture(t, { servicePin: serviceName });
  const proxy = await f.dashboard();
  const token = f.serviceToken();
  const tampered = token.replace(/\.(.)[^.]*$/, (signature, first: string) =>
    `.${first === "A" ? "B" : "A"}${signature.slice(2)}`);
  const statusPath = `${hayekDeepRequestsPath}/missing`;
  for (const sendRequest of [proxy, f.direct]) {
    for (const credentials of [
      {}, { [hayekAssertionHeader]: token }, { [cfAssertionHeader]: [token, token] },
      { [cfAssertionHeader]: f.serviceToken({ aud: f.mainAud }) },
      { [cfAssertionHeader]: f.hayekToken() },
      { [cfAssertionHeader]: f.serviceToken({ common_name: "another-client.access" }) },
      { [cfAssertionHeader]: f.serviceToken({ exp: f.now() / 1000 - 1 }) },
      { [cfAssertionHeader]: f.serviceToken({ nbf: f.now() / 1000 + 30 }) },
      { [cfAssertionHeader]: tampered },
    ]) {
      assert.equal((await sendRequest("POST", hayekDeepRequestsPath, credentials, deepRequest)).status, 403);
      assert.equal((await sendRequest("GET", statusPath, credentials)).status, 403);
    }
    for (const serviceJwt of [token, f.serviceToken(owner)]) {
      const credentials = { [hayekAssertionHeader]: serviceJwt, [cfAssertionHeader]: serviceJwt };
      assert.equal((await sendRequest("GET", list, credentials)).status, 403);
      assert.equal((await sendRequest("GET", `${list}/example`, credentials)).status, 403);
      assert.equal((await sendRequest("POST", confirmations, credentials, { action: "decision_approve" })).status, 403);
      assert.equal((await sendRequest("POST", "/v1/hayek/m4/decisions/example/resolve", credentials, { action: "approve" })).status, 403);
    }
  }
  const apiPinOnly = await f.dashboard(true, "");
  const proxyPinMismatch = await f.dashboard(true, "proxy-only.access");
  const noProxyAudience = await f.dashboard(false);
  const credentials = { [cfAssertionHeader]: token };
  assert.equal((await apiPinOnly("GET", statusPath, { [cfAssertionHeader]: f.serviceToken({ common_name: "wrong.access" }) })).status, 403);
  assert.equal((await proxyPinMismatch("GET", statusPath, credentials)).status, 403);
  assert.equal((await noProxyAudience("GET", statusPath, credentials)).status, 403);
  const unconfigured = await fixture(t, { apiHayek: false });
  const configuredProxy = await unconfigured.dashboard();
  assert.equal((await configuredProxy("POST", hayekDeepRequestsPath, {
    [cfAssertionHeader]: unconfigured.serviceToken(),
  }, deepRequest)).status, 403);
  assert.deepEqual(f.store.listDecisions(), []);
});

test("Hayek Deep Request validates wire fields, methods and body limits", async (t) => {
  const f = await fixture(t);
  const proxy = await f.dashboard();
  const credentials = { [cfAssertionHeader]: f.serviceToken() };
  for (const sendRequest of [proxy, f.direct]) {
    const submit = (body: unknown) => sendRequest("POST", hayekDeepRequestsPath, credentials, body);
    assert.equal((await submit([])).status, 400);
    for (const overrides of [
      { request_id: "" }, { request_id: "a".repeat(129) }, { request_id: "a\u200bb" },
      { workspace: "Bad_Slug" }, { workspace: "a".repeat(33) }, { caller_hash: "ABCDEF1234567890" }, { caller_hash: "a".repeat(15) },
      { request_text: " " }, { request_text: "bad\0input" }, { request_text: "é".repeat(1025) },
      { untrusted_user_input: undefined }, { untrusted_user_input: false }, { untrusted_input: false },
      { untrusted_user_input: false, untrusted_input: true },
      { page_key: " " }, { page_key: "a".repeat(257) }, { thread_id: "abc\nxyz" }, { thread_id: "a".repeat(129) },
      { created_at: "2026-02-30T10:00:00Z" }, { created_at: "2026-12-06T01:02:03+01:00" }, { created_at: 123 },
    ]) {
      const response = await submit({ ...deepRequest, ...overrides });
      assert.equal(response.status, 400, JSON.stringify(overrides));
    }
    assert.equal((await submit({ ...deepRequest, padding: "x".repeat(16 * 1024) })).status, 413);
    assert.equal((await sendRequest("POST", hayekDeepRequestsPath, { ...credentials, "content-type": "text/plain" }, deepRequest)).status, 415);
    for (const [method, path, allowed] of [
      ["GET", hayekDeepRequestsPath, "POST"], ["POST", `${hayekDeepRequestsPath}/missing`, "GET"],
    ] as const) {
      const response = await sendRequest(method, path, credentials);
      assert.equal(response.status, 405);
      assert.equal(response.headers.allow, allowed);
    }
    for (const badId of ["%00", "%E2%80%8B", "a".repeat(129), "%ZZ"]) {
      assert.equal((await sendRequest("GET", `${hayekDeepRequestsPath}/${badId}`, credentials)).status, 400);
    }
  }
  for (const headers of [{ host: "other.example" }, { origin: "https://other.example" }]) {
    assert.equal((await proxy("POST", hayekDeepRequestsPath, { ...credentials, ...headers }, deepRequest)).status, 403);
  }
  assert.deepEqual(f.store.listDecisions(), []);
  assert.equal((await proxy("POST", hayekDeepRequestsPath, credentials, {
    ...deepRequest, request_text: "é".repeat(1024), page_key: null, thread_id: null, created_at: null,
  })).status, 201);
});

test("decisions expose chosen options and follow-up goals and support bounded batch reads", async (t) => {
  const { store, client } = await fixture(t);
  const lane = store.createLane({ slug: "fixture", name: "Fixture" });
  const first = store.createDecision({ ...decisionInput, id: "first", laneId: lane.id });
  const second = store.createDecision({ ...decisionInput, id: "second" });
  assert.deepEqual([first.chosenOption, first.followUpGoalId, first.followUpGoalStatus], [null, null, null]);
  const approved = store.answerDecision(first.id, { status: "approved", decidedBy: "owner", answer: " Ship " });
  assert.equal(approved.chosenOption, " Ship ");

  const goalInput = { laneId: lane.id, statement: "Ship", metricName: "Releases", metricTarget: 1 };
  const goal = store.setGoal({ ...goalInput, id: "fixture-goal" });
  assert.equal(store.setGoal({ ...goalInput, approvedDecisionId: first.id }).id, goal.id);
  assert.equal(store.getDecision(first.id)?.followUpGoalId, goal.id);
  assert.equal(store.getDecision(first.id)?.followUpGoalStatus, "active");
  assert.equal(store.createDecision({ ...decisionInput, followUpGoalId: goal.id }).followUpGoalStatus, "active");
  assert.throws(() => store.createDecision({ ...decisionInput, followUpGoalId: "unknown" }), /unknown follow-up goal/);

  const link = (goalId: unknown) => client.request<Decision>("POST", "/v1/decisions/second/follow-up-goal", { goalId });
  assert.equal((await link(goal.id)).followUpGoalStatus, "active");
  store.completeGoal(lane.id);
  assert.equal(store.getDecision(first.id)?.followUpGoalStatus, "completed");
  assert.equal((await link(goal.id)).followUpGoalStatus, "completed");
  assert.equal((await link(null)).followUpGoalId, null);
  await assert.rejects(link("unknown"), { status: 404 });
  await assert.rejects(link(undefined), { status: 400 });
  await assert.rejects(link(""), { status: 400 });

  store.answerDecision(second.id, { status: "rejected", decidedBy: "owner", answer: "  " });
  assert.equal(store.getDecision(second.id)?.chosenOption, null);
  const batch = await client.request<Decision[]>("GET", "/v1/decisions?ids=first,missing,first,second");
  assert.deepEqual(batch.map(({ id }) => id).sort(), ["first", "second"]);
  assert.deepEqual(await client.request("GET", "/v1/decisions?ids=first,second&status=rejected"), [store.getDecision(second.id)]);
  assert.deepEqual(store.listDecisions({ ids: [] }), []);
  for (const ids of ["", "first,,second", "first,%2Fsecond", Array(101).fill("first").join(",")]) {
    await assert.rejects(client.request("GET", `/v1/decisions?ids=${ids}`), { status: 400 });
  }
  await assert.rejects(client.request("GET", "/v1/decisions?ids=&ids=first"), { status: 400 });
});

test("Hayek proxy authenticates a pinned owner and exposes only decision reads and writes", async (t) => {
  const f = await fixture(t);
  const proxy = await f.dashboard();
  const first = f.store.createDecision({ ...decisionInput, id: "first" });
  const valid = f.hayekToken();
  const approval = { action: "decision_approve", decisionId: first.id };
  const mainHeader = { [cfAssertionHeader]: f.mainToken };
  for (const credentials of [
    mainHeader,
    { [cfAssertionHeader]: f.hayekToken({ email: undefined, sub: undefined }), "cf-access-client-id": "fixture", "cf-access-client-secret": "fixture" },
    { [hayekAssertionHeader]: f.mainToken },
    { [hayekAssertionHeader]: f.hayekToken({ exp: f.now() / 1000 - 1 }) },
    { [hayekAssertionHeader]: f.hayekToken({ nbf: f.now() / 1000 + 30 }) },
    { [hayekAssertionHeader]: f.hayekToken({ sub: "another-subject" }) },
    { [hayekAssertionHeader]: f.hayekToken({ email: "other@example.test" }) },
    { [hayekAssertionHeader]: [valid, valid] },
  ]) {
    for (const sendRequest of [proxy, f.direct]) {
      assert.equal((await sendRequest("GET", list, credentials)).status, 403);
      assert.equal((await sendRequest("POST", confirmations, credentials, approval)).status, 403);
    }
  }
  for (const missing of [{ email: undefined }, { sub: undefined }]) {
    assert.equal((await proxy("GET", list, { [hayekAssertionHeader]: f.hayekToken(missing) })).status, 403);
  }
  const noHayek = await f.dashboard(false);
  const headers = { ...mainHeader, [hayekAssertionHeader]: valid };
  assert.equal((await noHayek("GET", list, headers)).status, 403);
  assert.equal((await noHayek("POST", confirmations, headers, approval)).status, 403);
  assert.equal((await proxy("GET", list, { ...headers, host: "other.example" })).status, 403);
  assert.equal((await proxy("GET", list, { ...headers, origin: "https://other.example" })).status, 403);
  assert.equal((await proxy("GET", "/", { [hayekAssertionHeader]: valid })).status, 403);
  assert.equal((await proxy("GET", "/", mainHeader)).status, 200);
  assert.equal((await proxy("GET", "/v1/dashboard", mainHeader)).status, 200);
  assert.equal((await proxy("GET", "/v1/dashboard", { [cfAssertionHeader]: valid })).status, 403);

  const batch = await proxy("GET", `${list}?ids=first,unknown,first`, { ...headers, origin: publicUrl });
  assert.equal(batch.status, 200);
  assert.equal(batch.headers["access-control-allow-origin"], undefined);
  assert.deepEqual(JSON.parse(batch.body), [first]);
  const detail = await proxy("GET", `${list}/first`, headers);
  assert.equal(detail.status, 200);
  assert.deepEqual(JSON.parse(detail.body), first);

  for (const sendRequest of [proxy, f.direct]) {
    for (const path of ["/m4/decisions/first/retract", "/m4/sessions/send", "/m4/hosts", "/m4/audit", "/m4/settings", "/dashboard"]) {
      assert.equal((await sendRequest("GET", "/v1/hayek" + path, headers)).status, 404);
      assert.equal((await sendRequest("POST", "/v1/hayek" + path, headers, {})).status, 404);
    }
    assert.equal((await sendRequest("OPTIONS", list, headers)).status, 405);
    assert.equal((await sendRequest("GET", confirmations, headers)).status, 405);
    assert.equal((await sendRequest("POST", confirmations, { ...headers, "content-type": "text/plain" }, approval)).status, 415);
    assert.equal((await sendRequest("POST", confirmations, headers, { ...approval, padding: "x".repeat(16 * 1024) })).status, 413);
    assert.equal((await sendRequest("POST", confirmations, headers, [])).status, 400);
    assert.equal((await sendRequest("POST", confirmations, headers, { ...approval, action: "decision_retract" })).status, 403);
    assert.equal((await sendRequest("POST", confirmations, headers, { action: "send" })).status, 403);
    assert.equal((await sendRequest("POST", "/v1/hayek/m4/decisions/first/resolve", headers, { action: "retract" })).status, 403);
  }

  for (const [action, status, auditAction] of [
    ["approve", "approved", "decision_approve"], ["defer", "deferred", "decision_defer"], ["reject", "rejected", "decision_resolve"],
  ] as const) {
    const id = action === "approve" ? first.id : f.store.createDecision({ ...decisionInput, id: action }).id;
    const challenge = await proxy("POST", confirmations, headers, { action: `decision_${action}`, decisionId: id });
    assert.equal(challenge.status, 200, challenge.body);
    const path = `/v1/hayek/m4/decisions/${id}/resolve`;
    const body = { action, ...JSON.parse(challenge.body) as { confirmationToken: string }, ...(action === "approve" ? { answer: "Ship tomorrow" } : {}) };
    const resolved = await proxy("POST", path, headers, body);
    assert.equal(resolved.status, 200, resolved.body);
    const decision = JSON.parse(resolved.body) as Decision;
    assert.equal(decision.status, status);
    assert.equal(decision.chosenOption, action === "approve" ? "Ship tomorrow" : action === "reject" ? "Rejected" : null);
    assert.equal(decision.decidedBy, "owner via hayek");
    const event = f.store.listDecisionEvents(id).at(-1);
    assert.equal(event?.actor, "owner via hayek");
    assert.deepEqual(event?.detail, { action, status, source: "hayek", resolution: decision.answer, note: null });
    const audit = f.store.listOperatorAudit({ action: auditAction })[0];
    assert.equal(audit?.actor, "owner via hayek");
    assert.equal(audit?.detail.channel, "hayek");
    assert.deepEqual(f.store.verifyDecisionAudit(audit!.detail.deliveryId!)?.actor, owner);
    const replay = await proxy("POST", path, headers, body);
    assert.equal(replay.status, 409);
    assert.equal(JSON.parse(replay.body).code, "confirmation_consumed");
    const writes = f.store.listCapabilityWriteAudit({ interface: "hayek", capabilityId: "CAP-64" })
      .filter((entry) => entry.targetId === id);
    assert.deepEqual(writes.slice(0, 2).map(({ capabilityName, actor, outcome, errorCode }) =>
      ({ capabilityName, actor, outcome, errorCode })), [
      { capabilityName: "m4_resolve_decision", actor: "owner via hayek", outcome: "failed", errorCode: "confirmation_consumed" },
      { capabilityName: "m4_resolve_decision", actor: "owner via hayek", outcome: "succeeded", errorCode: null },
    ]);
  }
});

test("Hayek JWT jti scopes to decision actions while request IDs remain globally single-use", async (t) => {
  const f = await fixture(t);
  const proxy = await f.dashboard();
  const decisions = [f.store.createDecision(decisionInput), f.store.createDecision(decisionInput)];
  const headers = { [hayekAssertionHeader]: f.hayekToken({ jti: "session-jti", exp: f.now() / 1000 + 60 }) };
  assert.equal((await proxy("POST", confirmations, { ...headers, [hayekRequestIdHeader]: "x".repeat(129) },
    { action: "decision_approve", decisionId: decisions[0]!.id })).status, 400);
  assert.equal((await proxy("POST", confirmations, { ...headers, [hayekRequestIdHeader]: ["a", "b"] },
    { action: "decision_approve", decisionId: decisions[0]!.id })).status, 400);
  for (const [index, decision] of decisions.entries()) {
    const challenge = { action: "decision_approve", decisionId: decision.id };
    const issued = await proxy("POST", confirmations, { ...headers, [hayekRequestIdHeader]: `confirm-${index}` }, challenge);
    assert.equal(issued.status, 200, issued.body);
    const replayConfirm = await proxy("POST", confirmations, { ...headers, [hayekRequestIdHeader]: `confirm-replay-${index}` }, challenge);
    assert.equal(replayConfirm.status, 409);
    assert.equal(JSON.parse(replayConfirm.body).code, "replay_detected");
    const body = { action: "approve", ...JSON.parse(issued.body) as { confirmationToken: string } };
    const resolve = `/v1/hayek/m4/decisions/${decision.id}/resolve`;
    const resolved = await proxy("POST", resolve, { ...headers, [hayekRequestIdHeader]: `resolve-${index}` }, body);
    assert.equal(resolved.status, 200, resolved.body);
  }
  const requestReplay = await proxy("POST", confirmations, { ...headers, [hayekRequestIdHeader]: "confirm-0" },
    { action: "decision_approve", decisionId: decisions[1]!.id });
  assert.equal(requestReplay.status, 409);
  assert.equal(JSON.parse(requestReplay.body).code, "replay_detected");
});

test("Hayek replay keys normalize decision IDs and commit only after successful writes", async (t) => {
  const f = await fixture(t);
  const proxy = await f.dashboard();
  const decision = f.store.createDecision({ ...decisionInput, id: "trimmed-id" });
  const headers = { [hayekAssertionHeader]: f.hayekToken({ jti: "normalized-jti", exp: f.now() / 1000 + 60 }) };
  const body = { action: "decision_approve", decisionId: decision.id };
  assert.equal((await proxy("POST", confirmations, headers, body)).status, 200);
  const padded = await proxy("POST", confirmations, headers, { ...body, decisionId: ` ${decision.id} ` });
  assert.equal(padded.status, 409);
  assert.equal(JSON.parse(padded.body).code, "replay_detected");

  const retryDecision = f.store.createDecision({ ...decisionInput, id: "retry-id" });
  const retryHeaders = { [hayekAssertionHeader]: f.hayekToken({ jti: "retry-jti", exp: f.now() / 1000 + 60 }) };
  const retryRequestHeaders = { ...retryHeaders, [hayekRequestIdHeader]: "req-retry-same-key" };
  const invalid = await proxy("POST", confirmations, retryRequestHeaders,
    { action: "decision_approve", decisionId: retryDecision.id, secondStep: true });
  assert.equal(invalid.status, 400);
  const retry = await proxy("POST", confirmations, retryRequestHeaders,
    { action: "decision_approve", decisionId: retryDecision.id });
  assert.equal(retry.status, 200, retry.body);
  const { confirmationToken } = JSON.parse(retry.body) as { confirmationToken: string };
  const resolvePath = `/v1/hayek/m4/decisions/${retryDecision.id}/resolve`;
  const resolveHeaders = { ...retryHeaders, [hayekRequestIdHeader]: "req-resolve-retry" };
  const badResolve = await proxy("POST", resolvePath, resolveHeaders,
    { action: "approve", confirmationToken: "bad-token" });
  assert.equal(badResolve.status, 403);
  const goodResolve = await proxy("POST", resolvePath, resolveHeaders,
    { action: "approve", confirmationToken });
  assert.equal(goodResolve.status, 200, goodResolve.body);

  const concurrentDecision = f.store.createDecision({ ...decisionInput, id: "concurrent-retry-id" });
  const concurrentHeaders = { ...retryHeaders, [hayekRequestIdHeader]: "req-concurrent-same-key" };
  const concurrentBody = { action: "decision_approve", decisionId: concurrentDecision.id };
  const concurrent = await Promise.all([
    proxy("POST", confirmations, concurrentHeaders, concurrentBody),
    proxy("POST", confirmations, concurrentHeaders, concurrentBody),
  ]);
  assert.deepEqual(concurrent.map((response) => response.status).sort(), [200, 409]);
});

test("Hayek fails closed on the socket with missing configuration or an unpinned owner", async (t) => {
  await t.test("unconfigured socket", async (t) => {
    const f = await fixture(t, { apiHayek: false });
    const proxy = await f.dashboard();
    const headers = { [hayekAssertionHeader]: f.hayekToken() };
    assert.equal((await proxy("GET", list, headers)).status, 403);
    assert.equal((await f.direct("POST", confirmations, headers, { action: "decision_approve" })).status, 403);
  });
  await t.test("unpinned owner", async (t) => {
    const f = await fixture(t, { pin: false });
    const proxy = await f.dashboard();
    const headers = { [hayekAssertionHeader]: f.hayekToken(), [cfAssertionHeader]: f.mainToken };
    assert.equal((await f.direct("GET", list, headers)).status, 403);
    assert.equal((await proxy("GET", list, headers)).status, 403);
    assert.equal(existsSync(f.ownerSubPinPath), false);
    assert.equal((await f.direct("GET", "/v1/health", { [cfAssertionHeader]: f.mainToken })).status, 200);
    assert.equal(existsSync(f.ownerSubPinPath), true);
    assert.equal((await proxy("GET", list, headers)).status, 200);
  });
});

test("owner-action SLO is exposed by health and dashboard", async (t) => {
  const { client, store } = await fixture(t);
  store.recordOperatorAudit({ actor: owner.email, connectorKind: "t3", action: "send", outcome: "failed" });
  for (const path of ["/v1/health/summary", "/v1/dashboard"]) {
    const response = await client.request<{ ownerActionSlo: OwnerActionSloSummary }>("GET", path);
    assert.deepEqual(response.ownerActionSlo, store.readOwnerActionSlo());
    assert.equal(response.ownerActionSlo.window24h.status, "exhausted");
  }
});

test("owner-action SLO uses inclusive rolling windows and ignores nonterminal outcomes", (t) => {
  const now = new Date("2026-01-31T12:00:00.000Z");
  const day = 86_400_000;
  let clock = now.getTime();
  const store = PlatformStore.open(":memory:", { now: () => new Date(clock).toISOString() });
  t.after(() => store.close());
  const actor = verifyDecisionOwner(owner, createServerWritePolicyConfig({ ownerSub: owner.sub, ownerEmails: [owner.email] }));
  const record = (outcome: "succeeded" | "failed" | "denied" | "intent" | "blocked") =>
    store.recordOperatorAudit({ actor: owner.email, connectorKind: "t3", action: "send", outcome });
  const deliver = () => {
    const decision = store.createDecision(decisionInput);
    const { confirmationToken } = store.issueOwnerDecisionChallenge(decision.id, "reject", actor);
    store.recordOwnerDecision(decision.id, "reject", actor, confirmationToken, null, publicUrl);
    return store.pendingDecisionDeliveries().find(({ decision_id }) => decision_id === decision.id)!;
  };
  record("intent");
  record("blocked");
  record("denied");
  store.recordDecisionDelivery(deliver().audit_id, false);
  const empty = store.readOwnerActionSlo(now);
  assert.equal(empty.targetPct, 99.5);
  assert.equal(empty.errorBudgetTotalPct, 0.5);
  for (const window of [empty.window24h, empty.window7d, empty.window30d]) {
    assert.deepEqual(window, {
      operatorActions: { succeeded: 0, failed: 0, denied: 1 }, decisionDeliveries: { delivered: 0, failed: 0, pending: 1 },
      good: 0, bad: 0, total: 0, successRatePct: null, errorBudgetAllowedFailures: 0,
      burnRate: 0, errorBudgetConsumedPct: 0, errorBudgetRemainingPct: 100, status: "no_data",
    });
  }

  clock = now.getTime() - 7 * day;
  for (let i = 0; i < 199; i++) record("succeeded");
  record("failed");
  const atTarget = store.readOwnerActionSlo(now).window7d;
  assert.equal(atTarget.successRatePct, 99.5);
  assert.equal(atTarget.burnRate, 1);
  assert.equal(atTarget.status, "exhausted");
  clock = now.getTime() - day;
  store.recordDecisionDelivery(deliver().audit_id, true);
  clock = now.getTime() - 30 * day;
  store.recordDecisionDeliveryMismatch(deliver(), 1);
  clock--;
  record("failed");
  clock = now.getTime() + 1;
  record("failed");
  const { window24h, window7d, window30d } = store.readOwnerActionSlo(now);
  assert.equal(window24h.status, "healthy");
  assert.equal(window24h.successRatePct, 100);
  assert.deepEqual(window24h.decisionDeliveries, { delivered: 1, failed: 0, pending: 1 });
  assert.deepEqual(window7d.operatorActions, { succeeded: 199, failed: 1, denied: 1 });
  assert.equal(window7d.status, "burning");
  assert.equal(window7d.successRatePct, (100 * 200) / 201);
  assert.equal(window7d.burnRate, (1 / 201) / 0.005);
  assert.equal(window7d.errorBudgetAllowedFailures, 201 * 0.005);
  assert.equal(window7d.errorBudgetRemainingPct, 100 - window7d.burnRate * 100);
  assert.deepEqual(window30d.decisionDeliveries, { delivered: 1, failed: 1, pending: 1 });
  assert.equal(window30d.total, 202);
  assert.equal(window30d.burnRate, (2 / 202) / 0.005);
  assert.equal(window30d.errorBudgetConsumedPct, 100);
  assert.equal(window30d.errorBudgetRemainingPct, 0);
  assert.equal(window30d.status, "exhausted");
});
