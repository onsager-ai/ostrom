import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { collectKirznerAdoption } from "./adoption.ts";
import { createReadOnlyDashboardReader, dispatchPlatformRequest } from "./api.ts";
import { PlatformStore } from "./store.ts";

const confidential = "synthetic-private-field";

test("restricted dashboard reads expose the UI projection and deny other methods before dispatch", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "ostrom-dashboard-projection-"));
  const store = PlatformStore.open(":memory:");
  const now = new Date().toISOString();
  let metricsReads = 0;
  const alertmanager = createServer((_request, response) => {
    metricsReads++;
    response.end(JSON.stringify([{
      labels: { alertname: "DiskUsageCritical", host: "fixture-host", severity: "critical" },
      annotations: { summary: confidential }, startsAt: now,
    }]));
  }).listen(0, "127.0.0.1");
  t.after(async () => {
    await new Promise<void>((resolve) => alertmanager.close(() => resolve()));
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  await once(alertmanager, "listening");
  const address = alertmanager.address();
  assert.ok(address && typeof address !== "string");
  const read = createReadOnlyDashboardReader(store, {
    OSTROM_AVAILABILITY_FILE: join(directory, "no-probes"),
    OSTROM_ALERTMANAGER_URL: `http://127.0.0.1:${address.port}`,
  });

  const agent = store.upsertAgent({ id: "fixture-agent", externalRef: "fixture-env/thread-release", role: "manager",
    hostId: "fixture-host", connectorKind: "t3", label: "Release manager", status: "waiting",
    delegation: { parentRef: confidential, awaitedThreadIds: [confidential], waitingFor: "input" } });
  const lane = store.createLane({ slug: "release", name: "Release Kit", ownerAgentId: agent.id, projectPaths: [`/${confidential}`] });
  store.setGoal({ laneId: lane.id, statement: "Ship the release", metricName: "Releases", metricTarget: 2,
    weeklyPlan: { nextStep: "Check the dashboard", evidence: [confidential], steps: [{ text: "Review output", evidence: confidential }] } });
  const checkpoint = store.addCheckpointAsOwner("fixture-env/thread-release", { kind: "shipped", ownerLine: "Release Kit published the update.",
    summary: confidential, refId: "run:12", evidence: { url: "https://github.com/example/release/pull/2?private=1", technical: confidential } });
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

  const positive = new Map([
    ["/v1/health", '"ok":true'], ["/v1/health/summary?compact=1", "fixture-host"],
    ["/v1/health/summary", "Fixture host"], ["/v1/dashboard", "Fixture host"], ["/v1/dashboard/recent", '"canMarkSeen":false'],
    ["/v1/hosts", "Fixture host"], ["/v1/lanes", "Release Kit"], ["/v1/goals", "Check the dashboard"],
    ["/v1/lanes/release/detail", "Ship the release"], ["/v1/prs?state=open", "[]"],
    ["/v1/decisions?status=all&view=home", "https://example.test/release"],
    [`/v1/checkpoints?id=${checkpoint.id}`, "https://github.com/example/release/pull/2"],
    ["/v1/checkpoints", "https://github.com/example/release/pull/2"],
    ["/v1/factory?range=7d", '"range":"7d"'], ["/v1/analytics/summary", '"quality"'],
    ["/v1/adoption", '"products"'], ["/v1/semon/analytics", '"snapshots"'],
  ]);
  for (const [path, snippet] of positive) {
    const { status, body, headers } = await read("GET", path);
    const serialized = JSON.stringify(body);
    assert.equal(status, 200, `${path}: ${serialized}`);
    assert.equal(headers?.["cache-control"], "no-store", path);
    assert.ok(serialized.includes(snippet), `${path} should include ${snippet}`);
    assert.ok(!serialized.includes(confidential), path);
    assert.doesNotMatch(serialized, /"(?:requestId|questions|waitingDetail|mcpUrl|options|projectPaths|threadContexts)"/, path);
    if (path.startsWith("/v1/checkpoints")) assert.doesNotMatch(serialized, /"refId"/, path);
  }
  const hidden = store.createDecision({ id: "fixture-hidden-title", authority: "owner", category: "direction",
    urgency: "digest", title: `Review https://example.test/${confidential}`, recommendation: "Review scope",
    requestedBy: "Release Kit" });
  const historyPath = "/v1/decisions?view=history&limit=1&category=direction";
  for (const q of [confidential, "https://example.test"]) {
    const response = await read("GET", `${historyPath}&q=${encodeURIComponent(q)}`);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, []);
  }
  for (const q of ["Review this decision", hidden.id]) {
    const response = await read("GET", `${historyPath}&q=${encodeURIComponent(q)}`);
    assert.equal(response.status, 200);
    assert.match(JSON.stringify(response.body), /"id":"fixture-hidden-title"/);
    assert.doesNotMatch(JSON.stringify(response.body), /history|decidedBy|answerVerified|synthetic-private-field/);
  }
  assert.equal((await read("GET", `${historyPath}&answeredBy=owner`)).status, 400);
  assert.ok(metricsReads > 0, "reads can use monitoring data");
  assert.deepEqual(store.listHostIncidents(new Date(Date.now() - 86_400_000).toISOString(), new Date().toISOString(), 10),
    [], "reads never persist monitoring incidents");

  const deny: [string, string][] = [
    ["POST", "/v1/decisions"], ["POST", `/v1/decisions/${decision.id}/answer`],
    ["POST", `/v1/decisions/${decision.id}/decide`],
    ["POST", "/v1/m4/confirmations"],
    ["POST", `/v1/m4/decisions/${decision.id}/resolve`],
    ["POST", `/v1/m4/decisions/${decision.id}/retract`], ["POST", "/v1/m4/hosts/test/full-access"],
    ["POST", "/v1/m4/connector-pairings/approve"], ["POST", "/v1/m4/hosts/pair/start"],
    ["POST", "/v1/m4/sessions/start"], ["POST", "/v1/m4/sessions/send"], ["POST", "/v1/m4/settings"],
    ["POST", "/v1/m4/lanes"], ["POST", "/v1/lanes"],
    ["PUT", "/v1/lanes/release/goal"], ["PATCH", "/v1/lanes/release"], ["POST", "/v1/identity/keys"],
    ["POST", "/v1/managers/release/pause"], ["POST", "/v1/control-model/evaluate"],
    ["POST", "/v1/checkpoints/self"], ["POST", "/v1/messages/send"], ["POST", "/v1/dashboard/recent/seen"],
    ["POST", "/v1/hayek/m4/deep-requests"], ["POST", "/v1/hayek/m4/confirmations"],
    ["PUT", "/v1/owner-log/entries/ol_0123456789abcdef01234567/privacy"],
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
  const readsBeforeDenial = metricsReads;
  for (const [method, path] of deny) {
    const { status, headers } = await read(method, path);
    assert.equal(status, 403, `${method} ${path}`);
    assert.equal(headers?.["cache-control"], "no-store");
  }
  assert.equal(metricsReads, readsBeforeDenial);
  for (const path of [
    "/v1/checkpoints?ref=run%3A12", "/v1/checkpoints?ref=run%3A13", "/v1/checkpoints?ref=",
    `/v1/checkpoints?id=${checkpoint.id}&%72ef=run%3A12`,
  ]) {
    const { status, body, headers } = await read("GET", path);
    assert.equal(status, 403, path);
    assert.equal(headers?.["cache-control"], "no-store");
    assert.match(JSON.stringify(body), /"code":"forbidden"/, path);
  }
  assert.equal(store.getDecision(decision.id)?.status, "pending");
  assert.deepEqual(store.listLanes().map(({ slug }) => slug), ["release"]);
  assert.deepEqual(store.listOperatorAudit(), []);

  const trusted = await dispatchPlatformRequest(store, "GET", "/v1/dashboard", async () => undefined);
  assert.equal(trusted.status, 200);
  assert.ok(JSON.stringify(trusted.body).includes(confidential), "the existing operator response is unchanged");
  const write = await dispatchPlatformRequest(store, "POST", "/v1/lanes", async () => ({ slug: "operator-write", name: "Operator write" }));
  assert.equal(write.status, 201);
});

test("restricted lane detail builds activity from approved display fields before applying the limit", async (t) => {
  const now = Date.now();
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  let clock = at(9);
  const store = PlatformStore.open(":memory:", { now: () => clock });
  t.after(() => store.close());
  const { id: laneId } = store.createLane({ slug: "release", name: "Release" });
  store.setGoal({ laneId, statement: "Ship the release", metricName: "Releases", metricTarget: 1 });
  const decision = { laneId, authority: "owner", category: "release", urgency: "digest",
    title: "Approve the release", recommendation: "Approve", requestedBy: "Release team" } as const;
  clock = at(8);
  store.createDecision(decision);
  clock = at(7);
  store.createDecision({ ...decision, title: "private-decision-title\nInternal notes" });
  clock = at(6);
  const research = store.createDecision({ ...decision, id: "hayek_deep_fixture", title: "private-research-title",
    recommendation: "private-research-recommendation", evidence: { actionLabel: "private-research-evidence" } });
  clock = at(5);
  store.answerDecision(research.id, { status: "approved", decidedBy: "owner", answer: "private-research-answer" });
  store.recordDedupedPolicyEvent({ laneId, ruleCode: "digest_reminder", summary: "private-resolved-alert" }, "fixture", at(4));
  store.resolveInactivePolicyEvents("digest_reminder", [], at(3));
  clock = at(3);
  store.recordPolicyEvent({ laneId, ruleCode: "two_failure_stop", summary: "Release checks failed",
    detail: { raw: "private-alert-evidence" } });
  store.upsertT3HostState({ hostId: "fixture-host", label: "Fixture host", mcpUrl: "https://example.test/mcp",
    originNamespace: null, connectionState: "connected" });
  store.recordT3PrWake({ hostId: "fixture-host", threadId: "fixture-thread", prHost: "github.com",
    repository: "example/release", number: 3, occurredAt: at(2), watchEnded: false,
    outcome: "private-wake-outcome", summary: "private-wake-summary" });
  clock = at(1);
  store.recordPolicyEvent({ laneId, ruleCode: "goal_stale", summary: "private-open-alert" });

  const path = "/v1/lanes/release/detail";
  const read = createReadOnlyDashboardReader(store);
  const result = await read("GET", path);
  assert.equal(result.status, 200);
  assert.doesNotMatch(JSON.stringify(result.body), /private-/);
  const { timeline } = result.body as { timeline: unknown[] };
  assert.deepEqual(timeline, [
    { kind: "pr_wake", at: at(2), summary: "PR watch woke · example/release #3" },
    { kind: "policy_alert", at: at(3), summary: "Release checks failed" },
    { kind: "decision_answered", at: at(5), summary: "Decision answered · Review a research request" },
    { kind: "decision_created", at: at(6), summary: "Decision requested · Review a research request" },
    { kind: "decision_created", at: at(7), summary: "Decision requested · Review this decision" },
    { kind: "decision_created", at: at(8), summary: "Decision requested · Approve the release" },
    { kind: "goal_updated", at: at(9), summary: "Goal updated · Ship the release" },
  ]);
  const limited = await read("GET", `${path}?limit=1`);
  assert.equal(limited.status, 200);
  assert.deepEqual((limited.body as { timeline: unknown[] }).timeline, timeline.slice(0, 1));

  for (const endpoint of ["/v1/dashboard", "/v1/health/summary"]) {
    const restricted = await read("GET", endpoint);
    assert.equal(restricted.status, 200, endpoint);
    assert.doesNotMatch(JSON.stringify(restricted.body), /private-(?:open-alert|alert-evidence)/, endpoint);
    const { policyAlerts } = restricted.body as { policyAlerts: { summary: string }[] };
    assert.deepEqual(policyAlerts.map(({ summary }) => summary), ["Release checks failed"], endpoint);

    const trusted = await dispatchPlatformRequest(store, "GET", endpoint, async () => undefined);
    assert.equal(trusted.status, 200, endpoint);
    assert.match(JSON.stringify(trusted.body), /private-open-alert/, endpoint);
    assert.match(JSON.stringify(trusted.body), /private-alert-evidence/, endpoint);
  }

  const owner = await dispatchPlatformRequest(store, "GET", path, async () => undefined);
  const ownerTimeline = JSON.stringify((owner.body as { timeline: unknown[] }).timeline);
  for (const marker of ["decision-title", "research-title", "resolved-alert", "open-alert", "wake-outcome"]) {
    assert.ok(ownerTimeline.includes(`private-${marker}`), marker);
  }
});

test("restricted adoption shows published display fields from the monitoring feed", async (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const postedAt = "2026-11-30T04:05:00Z";
  const published = {
    id: "private-source-id", campaign_id: "private-campaign-id", campaign_slug: "private-campaign-slug",
    post_id: "private-post-id", post_slug: "private-post-slug", title: "Public release notes", channel: "bluesky",
    lang: "en", mode: "manual", status: "posted", posted_url: "https://example.test/public?ref=private-source-url",
    target_url: "https://example.test/private-target", posted_at: postedAt, evidence: "private-source-evidence",
  };
  const { publications } = await collectKirznerAdoption(
    { baseUrl: "https://example.test", actors: [], uris: [], projects: [] }, "fixture-token",
    async () => Response.json({ collected_at: null, accounts: [], posts: [], page_views: [],
      publications: [published, { ...published, id: "draft", post_id: "draft", status: "approved", title: "private-unpublished-title" }] }),
  );
  assert.ok(publications);
  store.recordPublicationEvents(publications);

  const result = await createReadOnlyDashboardReader(store)("GET", "/v1/adoption");
  assert.equal(result.status, 200);
  assert.deepEqual((result.body as { publications: unknown[] }).publications,
    [{ title: published.title, channel: published.channel, postedAt }]);
  assert.doesNotMatch(JSON.stringify(result.body), /private-/);

  const owner = await dispatchPlatformRequest(store, "GET", "/v1/adoption", async () => undefined);
  assert.equal(owner.status, 200);
  assert.deepEqual((owner.body as { publications: unknown[] }).publications, publications);
});
