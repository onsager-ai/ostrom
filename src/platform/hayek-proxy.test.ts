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
import { startPlatformDashboard } from "./dashboard.ts";
import { hayekAssertionHeader, hayekRequestIdHeader } from "./hayek-routes.ts";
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

async function fixture(t: TestContext, { pin = true, apiHayek = true }: { pin?: boolean; apiHayek?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "ostrom-hayek-"));
  const socketPath = join(dir, "api.sock");
  const ownerSubPinPath = join(dir, "owner-sub.pin");
  const store = PlatformStore.open(":memory:");
  const close: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const stop of close.reverse()) await stop();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const access = fixtureAccess();
  let clock = Date.now();
  const now = () => clock;
  const api = await startPlatformApiServer({
    store, socketPath, ownerSubPinPath, fetchAccessJwks: access.options.fetchJwks, now,
    env: {
      ...access.env, XDG_STATE_HOME: dir, OSTROM_T3_TOKEN_PATH: join(dir, "missing-token"),
      OSTROM_M4_OWNER_EMAILS: owner.email,
      ...(pin ? { OSTROM_M4_OWNER_SUB: owner.sub } : {}),
      ...(apiHayek ? { OSTROM_HAYEK_ACCESS_AUD: hayekAud } : {}),
      OSTROM_M4_CHIEF_PM_SESSION_ID: "fixture-chief", OSTROM_M4_CHIEF_PM_ENVIRONMENT_ID: "fixture-environment",
    },
  });
  close.push(api.close);
  async function dashboard(hayekConfigured = true) {
    const server = await startPlatformDashboard({
      socketPath, publicUrl, cfAccess: access.options,
      ...(hayekConfigured ? { hayekAccess: { ...access.options, aud: hayekAud, now } } : {}),
    });
    close.push(server.close);
    const url = new URL(server.url);
    return (method: string, path: string, headers: OutgoingHttpHeaders = {}, body?: unknown) =>
      send({ hostname: url.hostname, port: url.port }, method, path, { host: new URL(publicUrl).host, ...headers }, body);
  }
  const hayekToken = (overrides: Record<string, unknown> = {}) => access.assertion(owner.email, { sub: owner.sub, aud: hayekAud, ...overrides });
  return {
    store, dashboard, hayekToken, ownerSubPinPath, now,
    advance: (ms: number) => { clock += ms; },
    mainToken: access.assertion(owner.email, { sub: owner.sub }),
    client: new PlatformApiClient(socketPath),
    direct: (method: string, path: string, headers: OutgoingHttpHeaders, body?: unknown) => send({ socketPath }, method, path, headers, body),
  };
}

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
