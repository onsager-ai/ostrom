import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import type { OutgoingHttpHeaders, RequestOptions } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startPlatformApiServer } from "./api.ts";
import { startPlatformDashboard } from "./dashboard.ts";
import { fixtureAccess } from "./m4-adapter.fixture.ts";
import { PlatformStore } from "./store.ts";

const clientId = "00000000000000000000000000000001.access";
const origin = "https://dashboard.example.test";
const ownerEmail = "owner@example.test";
const ownerSub = "fixture-owner";
const assertionHeader = "cf-access-jwt-assertion";
const confidential = "synthetic-private-field";

function send(target: RequestOptions, method: string, path: string, headers: OutgoingHttpHeaders = {}, body?: object) {
  return new Promise<{ status: number | undefined; body: string; cache: string | undefined }>((resolve, reject) => {
    const json = body === undefined ? undefined : JSON.stringify(body);
    const outgoing = request({ ...target, path, method, headers: {
      ...(json === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(json) }), ...headers,
    } }, (incoming) => {
      let text = "";
      incoming.setEncoding("utf8");
      incoming.on("data", (chunk: string) => { text += chunk; });
      incoming.on("error", reject);
      incoming.on("end", () => resolve({ status: incoming.statusCode, body: text, cache: incoming.headers["cache-control"] }));
    });
    outgoing.on("error", reject);
    outgoing.end(json);
  });
}

test("the dashboard service principal reads projected dashboard data through both verified entrypoints", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "ostrom-dashboard-access-"));
  const socketPath = join(directory, "api.sock");
  const pin = join(directory, "owner-sub.pin");
  const access = fixtureAccess();
  const store = PlatformStore.open(":memory:");
  const close: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const stop of close.reverse()) await stop();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const now = new Date().toISOString();
  const alertmanager = createServer((_request, response) => response.end(JSON.stringify([{
    labels: { alertname: "DiskUsageCritical", host: "fixture-host", severity: "critical" },
    annotations: { summary: confidential }, startsAt: now,
  }]))).listen(0, "127.0.0.1");
  close.push(() => new Promise<void>((resolve) => alertmanager.close(() => resolve())));
  await once(alertmanager, "listening");
  const address = alertmanager.address();
  assert.ok(address && typeof address !== "string");

  const api = await startPlatformApiServer({ store, socketPath, ownerSubPinPath: pin,
    fetchAccessJwks: access.options.fetchJwks, env: {
      ...access.env, XDG_STATE_HOME: directory, OSTROM_DASHBOARD_READ_ACCESS_CLIENT_ID: clientId,
      OSTROM_M4_OWNER_EMAILS: ownerEmail, OSTROM_AVAILABILITY_FILE: join(directory, "no-probes"),
      OSTROM_ALERTMANAGER_URL: `http://127.0.0.1:${address.port}`,
    },
  });
  close.push(api.close);
  async function webServer(id?: string, apiSocket = socketPath) {
    const dashboard = await startPlatformDashboard({ socketPath: apiSocket, publicUrl: origin, cfAccess: access.options,
      ...(id === undefined ? {} : { readAccessClientId: id }), allowedDecisionOrigins: ["https://decisions.example.test"] });
    close.push(dashboard.close);
    const url = new URL(dashboard.url);
    return { hostname: url.hostname, port: url.port };
  }
  const web = await webServer(clientId);
  const unconfiguredWeb = await webServer();
  const noUpstream = await webServer(clientId, join(directory, "missing.sock"));
  const unconfiguredSocket = join(directory, "unconfigured.sock");
  const unconfiguredApi = await startPlatformApiServer({ store, socketPath: unconfiguredSocket,
    fetchAccessJwks: access.options.fetchJwks, env: { ...access.env, XDG_STATE_HOME: directory },
  });
  close.push(unconfiguredApi.close);
  const configuredWebOnly = await webServer(clientId, unconfiguredSocket);
  const socket = { socketPath };
  const serviceJwt = (extra: Record<string, unknown> = {}) => access.assertion("", {
    aud: [access.options.aud], type: "app", sub: "", email: undefined, common_name: clientId, ...extra,
  });
  const jwt = serviceJwt();
  const ownerJwt = access.assertion(ownerEmail, { type: "app", sub: ownerSub });
  const headers = (assertion: string | string[] = jwt): OutgoingHttpHeaders => ({
    host: new URL(origin).host, origin, [assertionHeader]: assertion, "sec-fetch-site": "same-origin", "x-ostrom-decision": "1",
  });

  const agent = store.upsertAgent({ id: "fixture-agent", externalRef: "fixture-env/thread-release", role: "manager",
    hostId: "fixture-host", connectorKind: "t3", label: "Release manager", status: "waiting",
    delegation: { parentRef: confidential, awaitedThreadIds: [confidential], waitingFor: "input" } });
  const lane = store.createLane({ slug: "release", name: "Release Kit", ownerAgentId: agent.id, projectPaths: [`/${confidential}`] });
  store.setGoal({ laneId: lane.id, statement: "Ship the release", metricName: "Releases", metricTarget: 2,
    weeklyPlan: { nextStep: "Check the dashboard", evidence: [confidential], steps: [{ text: "Review output", evidence: confidential }] } });
  const checkpoint = store.addCheckpointAsOwner("fixture-env/thread-release", { kind: "shipped", ownerLine: "Release Kit published the update.",
    summary: confidential, evidence: { url: "https://github.com/example/release/pull/2?private=1", technical: confidential } });
  const decision = store.createDecision({ authority: "owner", category: "release", urgency: "digest", title: "Review the release",
    recommendation: "Review the result", requestedBy: "Release Kit", evidence: { raw: confidential, actionUrl: "https://example.test/release" },
    options: [{ description: confidential }] });
  const incident = store.recordPolicyEvent({ ruleCode: "two_failure_stop", laneId: lane.id, summary: "Checks failed",
    detail: { repository: "example/release", number: 2, raw: confidential } });
  store.upsertT3HostState({ hostId: "fixture-host", label: "Fixture host", mcpUrl: `https://host.example.test/${confidential}`,
    originNamespace: null, connectionState: "connected", lastError: confidential });
  store.recordT3Wait({ hostId: "fixture-host", threadId: "thread-release", requestId: confidential,
    kind: "user_input", questions: [confidential], occurredAt: now });
  store.upsertRun({ id: "fixture-run", agentId: agent.id, hostId: agent.hostId, connectorKind: "t3",
    externalRunRef: confidential, status: "waiting_input", waitingDetail: { raw: confidential } });

  const page = await send(web, "GET", "/", headers());
  assert.equal(page.status, 200);
  assert.match(page.body, /data-dashboard-readonly="1"/);
  assert.equal(page.cache, "no-store");
  assert.equal((await send(web, "GET", "/manifest.webmanifest", headers())).status, 200);
  assert.equal((await send(unconfiguredWeb, "GET", "/v1/health", headers())).status, 403);
  assert.equal((await send(configuredWebOnly, "GET", "/v1/dashboard", headers())).status, 403);

  const positive = new Map([
    ["/v1/health", '"ok":true'], ["/v1/health/summary?compact=1", "Fixture host"],
    ["/v1/health/summary", "Fixture host"], ["/v1/dashboard", "Fixture host"], ["/v1/dashboard/recent", '"canMarkSeen":false'],
    ["/v1/hosts", "Fixture host"], ["/v1/lanes", "Release Kit"], ["/v1/goals", "Check the dashboard"],
    ["/v1/lanes/release/detail", "Ship the release"], ["/v1/prs?state=open", "[]"],
    ["/v1/decisions?status=all&view=home", "https://example.test/release"],
    [`/v1/checkpoints?id=${checkpoint.id}`, "https://github.com/example/release/pull/2"],
    ["/v1/factory?range=7d", '"range":"7d"'], ["/v1/analytics/summary", '"quality"'],
    ["/v1/adoption", '"products"'], ["/v1/semon/analytics", '"snapshots"'],
  ]);
  for (const target of [web, socket]) {
    for (const [path, snippet] of positive) {
      const response = await send(target, "GET", path, headers());
      assert.equal(response.status, 200, `${path}: ${response.body}`);
      assert.equal(response.cache, "no-store", path);
      assert.ok(response.body.includes(snippet), path);
      assert.ok(!response.body.includes(confidential), path);
      assert.doesNotMatch(response.body, /"(?:requestId|questions|waitingDetail|mcpUrl|options|projectPaths|threadContexts)"/, path);
    }
  }
  assert.equal(existsSync(pin), false);
  const recentIncidents = () => store.listHostIncidents(new Date(Date.now() - 86_400_000).toISOString(), new Date().toISOString(), 10);
  assert.deepEqual(recentIncidents(), [], "the service health and lane reads never persist monitoring incidents");

  const deny: [string, string, object?][] = [
    ["POST", "/v1/decisions", {}], ["POST", `/v1/decisions/${decision.id}/answer`, { status: "resolved" }],
    ["POST", `/v1/decisions/${decision.id}/decide`, { status: "approved" }],
    ["POST", "/v1/m4/confirmations", { action: "decision_approve", decisionId: decision.id }],
    ["POST", `/v1/m4/decisions/${decision.id}/resolve`, { action: "approve" }],
    ["POST", `/v1/m4/decisions/${decision.id}/retract`, {}], ["POST", "/v1/m4/hosts/test/full-access", {}],
    ["POST", "/v1/m4/connector-pairings/approve", {}], ["POST", "/v1/m4/hosts/pair/start", {}],
    ["POST", "/v1/m4/sessions/start", {}], ["POST", "/v1/m4/sessions/send", {}], ["POST", "/v1/m4/settings", {}],
    ["POST", "/v1/m4/lanes", {}], ["POST", "/v1/lanes", { slug: "attempted-write", name: "Attempted write" }],
    ["PUT", "/v1/lanes/release/goal", {}], ["PATCH", "/v1/lanes/release", {}], ["POST", "/v1/identity/keys", {}],
    ["POST", "/v1/managers/release/pause", {}], ["POST", "/v1/control-model/evaluate", {}],
    ["POST", "/v1/checkpoints/self", {}], ["POST", "/v1/messages/send", {}], ["POST", "/v1/dashboard/recent/seen", { keys: [] }],
    ["POST", "/v1/hayek/m4/deep-requests", {}], ["POST", "/v1/hayek/m4/confirmations", {}],
    ["PUT", "/v1/owner-log/entries/ol_0123456789abcdef01234567/privacy", { private: false }],
    ["DELETE", `/v1/owner-log/entries/ol_0123456789abcdef01234567/decisions/${decision.id}`],
    ["GET", "/v1/owner-log/entries?includePrivate=true"], ["GET", "/v1/owner-log/gaps"], ["GET", "/v1/owner-log/entries/ol_0123456789abcdef01234567"],
    ["GET", `/v1/decisions/${decision.id}`], ["GET", `/v1/decisions/${decision.id}/verify`], ["GET", "/v1/decisions/audit/test"],
    ["GET", "/v1/m4/audit"], ["GET", "/v1/m4/hosts/test/sessions"], ["GET", "/v1/m4/settings"],
    ["GET", "/v1/lanes/checkin"], ["GET", "/v1/lanes/nudges"], ["GET", "/v1/control-model/health"],
    ["GET", "/v1/dashboard/recent?range=7d?ignored&%68ostIncident=fixture"],
    ["GET", "/v1/digest"], ["GET", "/v1/runs"], ["GET", "/v1/messages"], ["GET", "/v1/roster/snapshot"],
    ["GET", "/review/fixture/"], ["GET", "/v1/unknown"], ["GET", `/v1/policy/events?incident=${incident.id}`],
    ["HEAD", "/v1/dashboard"], ["OPTIONS", "/v1/m4/confirmations"],
  ];
  for (const target of [noUpstream, socket]) {
    for (const [method, path, body] of deny) {
      assert.equal((await send(target, method, path, headers(), body)).status, 403, `${method} ${path}`);
    }
  }
  assert.equal((await send(web, "OPTIONS", "/v1/m4/confirmations", { ...headers(), origin: "https://decisions.example.test" })).status, 403);
  assert.equal(store.getDecision(decision.id)?.status, "pending");
  assert.equal(store.getLaneBySlug("attempted-write"), null);
  assert.deepEqual(store.listOperatorAudit(), []);

  const [header, payload, signature] = serviceJwt({ common_name: "00000000000000000000000000000002.access" }).split(".");
  const spoofed = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload!, "base64url").toString()), common_name: clientId })).toString("base64url");
  const tampered = `${header}.${spoofed}.${signature}`;
  const denied = [
    serviceJwt({ common_name: "00000000000000000000000000000002.access" }), serviceJwt({ common_name: `${clientId} ` }),
    serviceJwt({ common_name: clientId.toUpperCase() }), serviceJwt({ common_name: [clientId] }),
    serviceJwt({ common_name: undefined, service_token_id: clientId }), serviceJwt({ common_name: undefined }),
    serviceJwt({ sub: undefined }), serviceJwt({ type: undefined }), serviceJwt({ type: "org" }),
    serviceJwt({ email: ownerEmail, sub: ownerSub }), serviceJwt({ email: ownerEmail }), serviceJwt({ sub: ownerSub }),
    serviceJwt({ aud: "wrong-audience" }), serviceJwt({ iss: "https://wrong-team.cloudflareaccess.com" }),
    serviceJwt({ exp: Date.now() / 1000 - 1 }), serviceJwt({ exp: undefined }), tampered, [jwt, jwt],
  ];
  for (const target of [web, socket]) {
    for (const assertion of denied) assert.equal((await send(target, "GET", "/v1/dashboard", headers(assertion))).status, 403);
    assert.equal((await send(target, "POST", "/v1/m4/confirmations", headers(serviceJwt({ email: ownerEmail, sub: ownerSub })),
      { action: "decision_approve", decisionId: decision.id })).status, 403);
  }
  assert.equal((await send(web, "GET", "/v1/dashboard", { host: new URL(origin).host, "cf-access-client-id": clientId })).status, 403);
  assert.equal(existsSync(pin), false);

  const owner = await send(web, "GET", "/v1/dashboard", headers(ownerJwt));
  assert.equal(owner.status, 200);
  assert.ok(owner.body.includes(confidential));
  assert.equal(existsSync(pin), true);
  assert.equal(recentIncidents().length, 1, "owner health still records incidents");
  const trusted = await send(socket, "POST", "/v1/lanes", {}, { slug: "operator-write", name: "Operator write" });
  assert.equal(trusted.status, 201);
});
