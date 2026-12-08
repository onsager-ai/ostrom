import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";

import { startDecisionOutbox } from "./decision-outbox.ts";
import { startLaneInboxRouter, type LaneInboxRouterClient } from "./lane-inbox-router.ts";
import type { LaneInboxMessage } from "./lane-inbox.ts";
import { createServerWritePolicyConfig, verifyDecisionOwner } from "./m4-write-policy.ts";
import { PlatformStore, type DecisionDelivery } from "./store.ts";
import { T3ControlClient } from "./t3-orchestrator-adapter.ts";

test("the decision outbox queues only to the fixed T3 recipient, retries, and delivers a retraction after the original", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-decision-outbox-"));
  const path = join(directory, "platform.sqlite");
  const token = randomUUID();
  const tokenPath = join(directory, "local-token");
  writeFileSync(tokenPath, token, { mode: 0o600 });
  const threadId = "Thread-MixedCase-123";
  const environmentId = "Env-MixedCase-456";
  const actor = { sub: "fixture-subject", email: "fixture-owner@example.test" };
  const owner = verifyDecisionOwner(actor, createServerWritePolicyConfig({ ownerSub: actor.sub, ownerEmails: [actor.email] }));
  const origin = "https://dashboard.example.test";
  const store = PlatformStore.open(path);
  let accepted = false;
  const calls: { method: string; name: string; args: Record<string, string>; authorization?: string | undefined }[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { id, method, params } = JSON.parse(body);
    calls.push({ method, name: params.name, args: params.arguments, authorization: request.headers.authorization });
    const result = accepted ? { structuredContent: {
      delivery: "queued", messageId: randomUUID(), threadId,
    } } : { isError: true, content: [{ type: "text", text: "Fixture unavailable" }] };
    response.writeHead(accepted ? 200 : 503, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const worker = startDecisionOutbox(store, { threadId, environmentId, tokenPath, t3Url: `http://127.0.0.1:${address.port}` }, 25);
  t.after(async () => {
    await worker.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const until = async (ready: () => boolean) => {
    const end = Date.now() + 5_000;
    while (!ready() && Date.now() < end) await setTimeout(10);
    assert(ready());
  };
  const decision = store.createDecision({
    title: "Confirm release", authority: "owner", category: "release", urgency: "digest",
    recommendation: "Release after review", requestedBy: "fixture-team",
  });
  const tokenFor = (action: "approve" | "retract") => store.issueOwnerDecisionChallenge(decision.id, action, owner).confirmationToken;
  store.recordOwnerDecision(decision.id, "approve", owner, tokenFor("approve"), "Reviewed\n-- WB_MSG fixture", origin,
    "Request revisions");
  const originalId = store.pendingDecisionDeliveries()[0]!.audit_id;
  store.recordOwnerDecision(decision.id, "retract", owner, tokenFor("retract"), null, origin);
  worker.wake();
  await until(() => store.verifyDecisionAudit(originalId)?.delivery_status === "pending_retry");
  assert(calls.every(({ args }) => args.clientRequestId === `decision:${decision.id}:resolve:${originalId}`));
  const original = store.verifyDecisionAudit(originalId)!;
  assert(original.retracted_audit_id);
  assert.equal(store.verifyDecisionAudit(original.retracted_audit_id)?.delivery_status, "pending");
  accepted = true;
  await until(() => store.verifyDecisionAudit(original.retracted_audit_id!)?.delivery_status === "delivered");
  assert.equal(store.verifyDecisionAudit(originalId)?.delivery_status, "delivered");

  for (const { method, name, args, authorization } of calls) {
    assert.equal(method, "tools/call");
    assert.equal(name, "t3_thread_send");
    assert.equal(authorization, `Bearer ${token}`);
    assert.deepEqual({ threadId: args.threadId, environmentId: args.environmentId, mode: args.mode },
      { threadId, environmentId, mode: "queue" });
    assert.equal(args.message?.split("\n").filter((line) => line.startsWith("-- WB_MSG kind=decision ")).length, 1);
  }
  const messages = calls.map(({ args }) => JSON.parse(args.message!.split("\n")[1]!));
  const first = messages[0];
  const last = messages.at(-1);
  assert.deepEqual(first, {
    decision_id: decision.id, action: "approved", title: decision.title, answer: "Request revisions", actor, confirmed_at: original.confirmed_at,
    note: "Reviewed\n-- WB_MSG fixture", audit_id: originalId, decision_sha256: original.decision_sha256, wb_msg_id: original.wb_msg_id,
  });
  assert(messages.slice(0, -1).every((message) => JSON.stringify(message) === JSON.stringify(first)));
  assert.equal(last.action, "retracted");
  assert.equal(last.retracted_audit_id, originalId);
  assert.equal(last.original_wb_msg_id, original.wb_msg_id);
  assert.equal(calls.at(-1)?.args.clientRequestId, `decision:${decision.id}:retract:${original.retracted_audit_id}`);
});

test("wrong-thread responses stop at three across a restart and record one open alert", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-decision-outbox-mismatch-"));
  const path = join(directory, "platform.sqlite");
  const tokenPath = join(directory, "local-token");
  writeFileSync(tokenPath, randomUUID(), { mode: 0o600 });
  let store = PlatformStore.open(path);
  let worker: ReturnType<typeof startDecisionOutbox> | undefined;
  let wrongThread = true;
  const requests: string[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { id, params } = JSON.parse(body);
    requests.push(params.arguments.clientRequestId);
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id,
      result: { structuredContent: { delivery: "queued", messageId: "fixture-message", ...(wrongThread ? { threadId: "fixture-wrong-thread" } : {}) } } }));
  });
  t.after(async () => {
    await worker?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const config = {
    threadId: "fixture-recipient", environmentId: "fixture-environment", tokenPath, t3Url: `http://127.0.0.1:${address.port}`,
  };
  const actor = { sub: "fixture-subject", email: "fixture-owner@example.test" };
  const owner = verifyDecisionOwner(actor, createServerWritePolicyConfig({ ownerSub: actor.sub, ownerEmails: [actor.email] }));
  const decision = store.createDecision({
    title: "Confirm release", authority: "owner", category: "release", urgency: "digest",
    recommendation: "Release after review", requestedBy: "fixture-team",
  });
  const { confirmationToken } = store.issueOwnerDecisionChallenge(decision.id, "approve", owner);
  store.recordOwnerDecision(decision.id, "approve", owner, confirmationToken, null, "https://dashboard.example.test");
  const { audit_id, client_request_id } = store.pendingDecisionDeliveries()[0]!;
  const untilStatus = async (status: "pending_retry" | "failed") => {
    const end = Date.now() + 5_000;
    while (store.verifyDecisionAudit(audit_id)?.delivery_status !== status && Date.now() < end) await setTimeout(10);
    assert.equal(store.verifyDecisionAudit(audit_id)?.delivery_status, status);
  };
  worker = startDecisionOutbox(store, config);
  await untilStatus("pending_retry");
  await worker.close();
  assert.equal(requests.length, 1);
  assert.deepEqual(store.listOpenPolicyEvents(), []);
  store.close();
  store = PlatformStore.open(path);
  worker = startDecisionOutbox(store, config, 25);
  await untilStatus("failed");
  worker.wake();
  await setTimeout(75);
  assert.deepEqual(requests, [client_request_id, client_request_id, client_request_id]);
  assert.deepEqual(store.pendingDecisionDeliveries(), []);
  assert.equal(store.getDecision(decision.id)?.ownerDeliveryStatus, "failed");
  const alerts = store.listOpenPolicyEvents();
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]?.ruleCode, "decision_delivery_failed");
  assert.deepEqual(alerts[0]?.detail, { decisionId: decision.id, auditId: audit_id, mismatches: 3 });
  const retractToken = store.issueOwnerDecisionChallenge(decision.id, "retract", owner).confirmationToken;
  const retracted = store.recordOwnerDecision(decision.id, "retract", owner, retractToken, null, "https://dashboard.example.test");
  wrongThread = false;
  const retractionAuditId = store.verifyDecisionAudit(audit_id)?.retracted_audit_id;
  assert(retractionAuditId);
  const untilRetractedDelivered = async () => {
    const end = Date.now() + 5_000;
    while (store.verifyDecisionAudit(retractionAuditId)?.delivery_status !== "delivered" && Date.now() < end) await setTimeout(10);
    assert.equal(store.verifyDecisionAudit(retractionAuditId)?.delivery_status, "delivered");
  };
  assert.equal(retracted.status, "retracted");
  assert(store.pendingDecisionDeliveries().some(({ audit_id: pendingId }) => pendingId === retractionAuditId));
  worker.wake();
  await untilRetractedDelivered();
});

test("an omitted response threadId warns and delivers without a mismatch alert", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-decision-outbox-no-thread-"));
  const path = join(directory, "platform.sqlite");
  const tokenPath = join(directory, "local-token");
  writeFileSync(tokenPath, randomUUID(), { mode: 0o600 });
  const store = PlatformStore.open(path);
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { id } = JSON.parse(body);
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id,
      result: { structuredContent: { delivery: "queued", messageId: "fixture-message" } } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const actor = { sub: "fixture-subject", email: "fixture-owner@example.test" };
  const owner = verifyDecisionOwner(actor, createServerWritePolicyConfig({ ownerSub: actor.sub, ownerEmails: [actor.email] }));
  const decision = store.createDecision({ title: "Confirm release", authority: "owner", category: "release", urgency: "digest",
    recommendation: "Release after review", requestedBy: "fixture-team" });
  const confirmation = store.issueOwnerDecisionChallenge(decision.id, "approve", owner).confirmationToken;
  store.recordOwnerDecision(decision.id, "approve", owner, confirmation, null, "https://dashboard.example.test");
  const auditId = store.pendingDecisionDeliveries()[0]!.audit_id;
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
  const worker = startDecisionOutbox(store, {
    threadId: "fixture-recipient", environmentId: "fixture-environment", tokenPath,
    t3Url: `http://127.0.0.1:${address.port}`,
  }, 30_000);
  t.after(async () => {
    console.warn = originalWarn;
    await worker.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const end = Date.now() + 5_000;
  while (store.verifyDecisionAudit(auditId)?.delivery_status !== "delivered" && Date.now() < end) await setTimeout(10);
  assert.equal(store.verifyDecisionAudit(auditId)?.delivery_status, "delivered");
  assert.equal(store.getDecision(decision.id)?.ownerDeliveryStatus, "delivered");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, new RegExp(`decision ${decision.id}, audit ${auditId}`));
  assert.deepEqual(store.listOpenPolicyEvents(), []);
  const db = new DatabaseSync(path, { readOnly: true });
  t.after(() => db.close());
  assert.equal((db.prepare("SELECT thread_mismatches FROM decision_outbox WHERE audit_id = ?").get(auditId) as { thread_mismatches: number }).thread_mismatches, 0);
});

test("a wake during delivery drains newly queued decisions immediately", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-decision-outbox-wakeup-"));
  const path = join(directory, "platform.sqlite");
  const token = randomUUID();
  const tokenPath = join(directory, "local-token");
  writeFileSync(tokenPath, token, { mode: 0o600 });
  const actor = { sub: "fixture-subject", email: "fixture-owner@example.test" };
  const owner = verifyDecisionOwner(actor, createServerWritePolicyConfig({ ownerSub: actor.sub, ownerEmails: [actor.email] }));
  const origin = "https://dashboard.example.test";
  const store = PlatformStore.open(path);
  let requestCount = 0;
  let releaseFirst!: () => void;
  let markFirstStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
  const firstResponse = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { id, params } = JSON.parse(body);
    requestCount += 1;
    if (requestCount === 1) {
      markFirstStarted();
      await firstResponse;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id,
      result: { structuredContent: { delivery: "queued", messageId: randomUUID(), threadId: params.arguments.threadId } } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const createApproved = (title: string) => {
    const decision = store.createDecision({ title, authority: "owner", category: "release", urgency: "digest",
      recommendation: "Approve", requestedBy: "fixture-team" });
    const confirmation = store.issueOwnerDecisionChallenge(decision.id, "approve", owner).confirmationToken;
    store.recordOwnerDecision(decision.id, "approve", owner, confirmation, null, origin);
    return decision.id;
  };
  const firstId = createApproved("First decision");
  const firstAuditId = store.pendingDecisionDeliveries().find(({ decision_id }) => decision_id === firstId)!.audit_id;
  const worker = startDecisionOutbox(store, {
    threadId: "Thread-MixedCase-123", environmentId: "Env-MixedCase-456", tokenPath,
    t3Url: `http://127.0.0.1:${address.port}`,
  }, 30_000);
  t.after(async () => {
    releaseFirst();
    await worker.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await firstStarted;
  const secondId = createApproved("Second decision");
  const secondAuditId = store.pendingDecisionDeliveries().find(({ decision_id }) => decision_id === secondId)!.audit_id;
  worker.wake();
  releaseFirst();
  const end = Date.now() + 5_000;
  while ((requestCount < 2
    || store.verifyDecisionAudit(firstAuditId)?.delivery_status !== "delivered"
    || store.verifyDecisionAudit(secondAuditId)?.delivery_status !== "delivered")
    && Date.now() < end) await setTimeout(10);
  assert.equal(requestCount, 2);
  assert.equal(store.verifyDecisionAudit(firstAuditId)?.delivery_status, "delivered");
  assert.equal(store.verifyDecisionAudit(secondAuditId)?.delivery_status, "delivered");
});

// The v55 drain treats every row returned by this query as a direct T3 send.
const v55PendingDecisionDeliveries = `SELECT a.audit_id, o.client_request_id, o.wb_msg_id, a.decision_id, a.action,
  a.actor_sub, a.actor_email, a.confirmed_at, a.note, a.decision_sha256, a.retracts_audit_id AS retracted_audit_id,
  original.wb_msg_id AS original_wb_msg_id, d.title, json_extract(d.answer_json, '$') AS answer
  FROM decision_outbox o JOIN decision_audit a USING (audit_id)
  JOIN decision d ON d.id = a.decision_id
  LEFT JOIN decision_outbox original ON original.audit_id = a.retracts_audit_id
  WHERE o.delivery_status IN ('pending', 'pending_retry')
    AND (original.audit_id IS NULL OR original.delivery_status IN ('delivered', 'failed'))
  ORDER BY o.rowid`;

test("inbox events stay out of the v55 drain through retries and rollback with an unreconciled receipt", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-decision-inbox-"));
  const path = join(directory, "platform.sqlite");
  const tokenPath = join(directory, "local-token");
  writeFileSync(tokenPath, randomUUID(), { mode: 0o600 });
  const config = { threadId: null, environmentId: "legacy-env", tokenPath, t3Url: "http://127.0.0.1:1" };
  const legacySend = t.mock.method(T3ControlClient.prototype, "call", async () => { throw new Error("unexpected legacy send"); });
  const warnings = t.mock.method(console, "warn", (..._args: unknown[]) => {});
  const alerts = t.mock.method(console, "error", () => {});
  const actor = { sub: "fixture-subject", email: "fixture-owner@example.test" };
  const owner = verifyDecisionOwner(actor, createServerWritePolicyConfig({ ownerSub: actor.sub, ownerEmails: [actor.email] }));
  const clock = { now: () => "2026-12-09T12:00:00.000Z" };
  let store = PlatformStore.open(path, clock);
  const db = new DatabaseSync(path);
  t.after(() => { db.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  const runProducer = async () => {
    const worker = startDecisionOutbox(store, config);
    try { await worker.wake(); } finally { await worker.close(); }
  };
  const legacyIds = ["legacy-pending", "legacy-retry"];
  for (const legacyId of legacyIds) {
    store.createDecision({ id: legacyId, title: legacyId, authority: "owner", category: "release", urgency: "digest",
      recommendation: "Approve", requestedBy: "fixture-team" });
    const { confirmationToken } = store.issueOwnerDecisionChallenge(legacyId, "approve", owner);
    store.recordOwnerDecision(legacyId, "approve", owner, confirmationToken, null, "https://dashboard.example.test");
  }
  const [legacyPending, legacyRetry] = store.pendingDecisionDeliveries();
  assert(legacyPending && legacyRetry);
  store.recordDecisionDelivery(legacyRetry.audit_id, false);
  const assertV55Drain = () => {
    assert.deepEqual(db.prepare(v55PendingDecisionDeliveries).all().map((row) => row.decision_id), legacyIds);
    assert.equal(store.verifyDecisionAudit(legacyPending.audit_id)?.delivery_status, "pending");
    assert.equal(store.verifyDecisionAudit(legacyRetry.audit_id)?.delivery_status, "pending_retry");
  };
  const title = "🐙".repeat(200) + "é";
  const { id } = store.createDecision({ id: "inbox-approval", title, authority: "owner", category: "release", urgency: "digest",
    recommendation: "Full answer", requestedBy: "fixture-team" });
  const { confirmationToken } = store.issueOwnerDecisionChallenge(id, "approve", owner);
  store.recordOwnerDecision(id, "approve", owner, confirmationToken, "Original note", "https://dashboard.example.test", null,
    { deliveryPath: "inbox" });
  const event = store.pendingDecisionDeliveries().find((row) => row.decision_id === id);
  assert(event);
  assert.equal(store.getDecision(id)?.ownerDeliveryStatus, "pending");
  assertV55Drain();
  const chief = store.createLane({ slug: "operations-lead", name: "Chief", role: "chief_pm",
    ownerHost: "host", ownerEnvId: "env", ownerThreadId: "chief-thread" });
  const otherChief = store.createLane({ slug: "other-lead", name: "Other Chief", role: "chief_pm" });
  const assertMissingTargetAlerts = () => {
    assert.deepEqual(store.listPolicyEvents({ ruleCode: "decision_delivery_failed" }).reverse().map(({ detail }) => detail), [
      ...[legacyPending, legacyRetry].map((row) => ({ decisionId: row.decision_id, auditId: row.audit_id, reason: "missing_legacy_target" })),
      { decisionId: id, auditId: event.audit_id, reason: "missing_chief_target" },
    ]);
    assert.equal(alerts.mock.callCount(), 3);
  };
  await runProducer();
  assert.equal(store.getDecision(id)?.status, "approved");
  assert.equal(store.verifyDecisionAudit(event.audit_id)?.delivery_status, "pending_retry");
  assert.equal(store.getDecision(id)?.ownerDeliveryStatus, "pending_retry");
  assertV55Drain();
  assert.deepEqual(store.listLaneInboxMessages({}), []);
  assert.equal(legacySend.mock.callCount(), 0);
  assertMissingTargetAlerts();

  store.close();
  store = PlatformStore.open(path, clock);
  store.updateLane(chief.slug, { status: "paused" }, owner);
  await runProducer();
  assert.deepEqual(store.listLaneInboxMessages({}), []);
  assertV55Drain();
  store.updateLane(otherChief.slug, { status: "paused" }, owner);
  await runProducer();
  assert.deepEqual(store.listLaneInboxMessages({}), []);
  assertMissingTargetAlerts();
  assert.equal(warnings.mock.callCount(), 0);
  store.updateLane(chief.slug, { status: "active" }, owner);
  const enqueueFailure = t.mock.method(store, "enqueueSystemDecisionNotice", (_input: Parameters<PlatformStore["enqueueSystemDecisionNotice"]>[0]) => {
    throw new Error("inbox unavailable");
  }, { times: 1 });
  await runProducer();
  const [message] = store.listLaneInboxMessages({});
  assert(message?.body);
  assert.equal(message.targetLaneSlug, chief.slug);
  assert.equal(message.wbMsgId, event.wb_msg_id);
  assert.equal(message.clientRequestId, `decision:${id}:${event.audit_id}`);
  assert.equal(message.reId, null);
  assert.deepEqual(enqueueFailure.mock.calls[0]?.arguments[0], {
    targetLaneSlug: message.targetLaneSlug, clientRequestId: message.clientRequestId,
    wbMsgId: message.wbMsgId, reId: undefined, body: message.body,
  });
  assert.equal(warnings.mock.callCount(), 1);
  assert.equal(warnings.mock.calls[0]?.arguments[1], "inbox unavailable");
  assert.deepEqual(JSON.parse(message.body), {
    decision_id: id, action: "approved", wb_msg_id: event.wb_msg_id, audit_id: event.audit_id,
    decision_sha256: event.decision_sha256, confirmed_at: event.confirmed_at,
    title: { text: "🐙".repeat(200), truncated: true, sha256: createHash("sha256").update(title).digest("hex") },
  });
  assert.equal(store.verifyDecisionAudit(event.audit_id)?.delivery_status, "pending_retry");
  assert.deepEqual(store.readOwnerActionSlo(new Date(clock.now())).window24h.decisionDeliveries,
    { pending: 3, delivered: 0, failed: 0 });
  assertV55Drain();
  await runProducer();
  assert.deepEqual(store.listLaneInboxMessages({}).map(({ id }) => id), [message.id]);

  const lease = store.leaseNextLaneInboxMessage({
    leaseOwner: "router", leaseTtlMs: 1000, pausedLaneSlugs: [], maxAttempts: 3, now: clock.now(),
  });
  assert.equal(lease?.id, message.id);
  assertV55Drain();
  store.releaseLaneInboxLease({ id: message.id, leaseOwner: "router", maxAttempts: 3, error: "T3 unavailable" });
  assert.equal(store.listLaneInboxMessages({})[0]?.status, "queued");
  assertV55Drain();

  const receiptTime = "2026-12-09T12:01:00.000Z";
  const router = startLaneInboxRouter(store, {
    tokenPath, autoStart: false, now: () => Date.parse(receiptTime),
    clientFactory: () => ({ sendQueuedMessage: async (args) => {
      assert.equal(args.threadId, "chief-thread");
      assert.equal(args.environmentId, "env");
      assert.equal(args.clientRequestId, `ostrom-decision-outbox:${message.clientRequestId}`);
      return { receiptId: "router-receipt" };
    } }),
  });
  try { await router.drainOnce(); } finally { await router.close(); }
  assert.equal(store.listLaneInboxMessages({})[0]?.queuedAtT3, receiptTime);
  assert.equal(store.verifyDecisionAudit(event.audit_id)?.delivery_status, "pending_retry");

  assertV55Drain();
  store.close();
  db.exec("DELETE FROM platform_schema_version WHERE version = 56");
  assert.deepEqual(db.prepare(v55PendingDecisionDeliveries).all().map((row) => row.decision_id), legacyIds);
  store = PlatformStore.open(path, clock);
  assert.equal(store.pruneExpiredLaneInboxBodies("2027-01-01T12:00:00.000Z"), 1);
  await runProducer();
  assert.equal(store.verifyDecisionAudit(event.audit_id)?.delivery_status, "delivered");
  assert.equal(store.verifyDecisionAudit(event.audit_id)?.decision_sha256, event.decision_sha256);
  assert.equal(store.listLaneInboxMessages({})[0]?.body, null);
  assert.equal(legacySend.mock.callCount(), 0);
  assert.equal(db.prepare("SELECT delivered_at FROM decision_outbox WHERE audit_id = ?").get(event.audit_id)?.delivered_at, receiptTime);
  assertV55Drain();
  assertMissingTargetAlerts();
});

test("maximum-length approval and retraction keys reach the Chief intact and reconcile from queued receipts", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-decision-inbox-max-key-"));
  const path = join(directory, "platform.sqlite");
  const clock = { now: () => "2026-12-09T12:00:00.000Z" };
  const store = PlatformStore.open(path, clock);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const config = { threadId: null, environmentId: null, tokenPath: "unused", t3Url: "http://127.0.0.1:1" };
  const runProducer = async () => { await startDecisionOutbox(store, config).close(); };
  const actor = { sub: "fixture-subject", email: "fixture-owner@example.test" };
  const owner = verifyDecisionOwner(actor, createServerWritePolicyConfig({ ownerSub: actor.sub, ownerEmails: [actor.email] }));
  const chief = store.createLane({ slug: "operations-lead", name: "Chief", role: "chief_pm",
    ownerHost: "host", ownerEnvId: "fixture-chief-env", ownerThreadId: "fixture-chief-thread" });
  const { id } = store.createDecision({ id: "d".repeat(128), title: "Release", authority: "owner", category: "release",
    urgency: "digest", recommendation: "Approve", requestedBy: "fixture-team" });
  assert.equal(id.length, 128);

  const notices: { event: DecisionDelivery; message: LaneInboxMessage }[] = [];
  for (const action of ["approve", "retract"] as const) {
    const { confirmationToken } = store.issueOwnerDecisionChallenge(id, action, owner);
    store.recordOwnerDecision(id, action, owner, confirmationToken, null, "https://dashboard.example.test", null,
      { deliveryPath: "inbox" });
    const [event] = store.pendingDecisionDeliveries();
    assert(event);
    const key = `decision:${id}:${event.audit_id}`;
    assert.equal(key.length, 180);
    await runProducer();
    const message = store.listLaneInboxMessages({}).find(({ wbMsgId }) => wbMsgId === event.wb_msg_id);
    assert(message?.body);
    assert.equal(message.clientRequestId, key);
    assert.equal(message.targetLaneSlug, chief.slug);
    const original = notices[0];
    assert.equal(message.reId, original?.message.wbMsgId ?? null);
    notices.push({ event, message });

    const started = Promise.withResolvers<Parameters<LaneInboxRouterClient["sendQueuedMessage"]>>();
    const receipt = Promise.withResolvers<{ receiptId: string; delivery: "queued" }>();
    const receiptValue = { receiptId: `receipt-${action}`, delivery: "queued" } as const;
    const receiptTime = "2026-12-09T12:01:00.000Z";
    const router = startLaneInboxRouter(store, { tokenPath: config.tokenPath, autoStart: false,
      now: () => Date.parse(receiptTime),
      clientFactory: () => ({ sendQueuedMessage: (...args) => {
        started.resolve(args);
        return receipt.promise;
      } }),
    });
    const draining = router.drainOnce();
    try {
      const [call, meta] = await Promise.race([started.promise, draining.then(() => {
        throw new Error("Router drained without requesting a queued T3 send");
      })]);
      assert.deepEqual([call.environmentId, call.threadId, call.mode, meta.inboxId],
        ["fixture-chief-env", "fixture-chief-thread", "queue", message.id]);
      assert.equal(call.clientRequestId, `ostrom-decision-outbox:${key}`);
      assert.equal(call.clientRequestId.length, 203);
      assert.match(call.message.split("\n").at(-1)!, /^-- WB_MSG from=native:ostrom:decision-outbox kind=decision /);
      assert(call.message.endsWith(`id=${message.wbMsgId} re=${original?.message.wbMsgId ?? "none"} inbox_id=${message.id} attempt=1`));
      const body = JSON.parse(call.message.split("\n")[1]!);
      assert.equal(body.action, action === "approve" ? "approved" : "retracted");
      assert.equal(body.audit_id, event.audit_id);
      assert.equal(body.decision_sha256, event.decision_sha256);
      if (original) {
        assert.equal(body.retracted_audit_id, original.event.audit_id);
        assert.equal(body.original_wb_msg_id, original.message.wbMsgId);
      }

      await runProducer();
      const rows = store.listLaneInboxMessages({});
      assert.equal(rows.length, notices.length);
      const leased = rows.find(({ id }) => id === message.id);
      assert.deepEqual([leased?.wbMsgId, leased?.clientRequestId, leased?.queuedAtT3, leased?.t3ReceiptId],
        [message.wbMsgId, key, null, null]);
      assert.equal(store.verifyDecisionAudit(event.audit_id)?.delivery_status, "pending");
    } finally {
      receipt.resolve(receiptValue);
      try { await draining; } finally { await router.close(); }
    }
    const delivered = store.listLaneInboxMessages({}).find((row) => row.id === message.id);
    assert.deepEqual([delivered?.t3ReceiptId, delivered?.queuedAtT3], [receiptValue.receiptId, receiptTime]);
    assert.equal(store.verifyDecisionAudit(event.audit_id)?.delivery_status, "pending");
    await runProducer();
    assert.equal(store.verifyDecisionAudit(event.audit_id)?.delivery_status, "delivered");
  }

  assert.equal(store.pruneExpiredLaneInboxBodies("2027-01-01T12:00:00.000Z"), 2);
  const pruned = store.listLaneInboxMessages({});
  for (const { event, message } of notices) {
    const row = pruned.find(({ id }) => id === message.id);
    assert.deepEqual([row?.body, row?.bodySha256, row?.wbMsgId], [null, message.bodySha256, message.wbMsgId]);
    const audit = store.verifyDecisionAudit(event.audit_id);
    assert.deepEqual([audit?.delivery_status, audit?.decision_sha256, audit?.wb_msg_id],
      ["delivered", event.decision_sha256, event.wb_msg_id]);
  }
});

test("inbox retraction correlates to the legacy audit and reports a dead inbox without falling back", async (t) => {
  const now = "2026-12-09T12:00:00.000Z";
  const directory = mkdtempSync(join(tmpdir(), "ostrom-decision-inbox-retraction-"));
  const path = join(directory, "platform.sqlite");
  const store = PlatformStore.open(path, { now: () => now });
  const db = new DatabaseSync(path);
  t.after(() => { db.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  t.mock.method(console, "error", () => {});
  const actor = { sub: "fixture-subject", email: "fixture-owner@example.test" };
  const owner = verifyDecisionOwner(actor, createServerWritePolicyConfig({ ownerSub: actor.sub, ownerEmails: [actor.email] }));
  store.createLane({ slug: "chief-of-staff", name: "Chief", role: "chief_pm",
    ownerHost: "host", ownerEnvId: "env", ownerThreadId: "chief-thread" });
  const { id } = store.createDecision({ id: "mixed", title: "Release", authority: "owner", category: "release", urgency: "digest",
    recommendation: "Approve", requestedBy: "fixture-team" });
  const token = (action: "approve" | "retract") => store.issueOwnerDecisionChallenge(id, action, owner).confirmationToken;
  const origin = "https://dashboard.example.test";
  store.recordOwnerDecision(id, "approve", owner, token("approve"), "Original note", origin);
  const [original] = store.pendingDecisionDeliveries();
  assert(original);
  const reason = "🐙".repeat(500) + "é";
  store.recordOwnerDecision(id, "retract", owner, token("retract"), reason, origin, null, { deliveryPath: "inbox" });
  const retractionAuditId = store.verifyDecisionAudit(original.audit_id)?.retracted_audit_id;
  assert(retractionAuditId);
  const producerPending = db.prepare(v55PendingDecisionDeliveries).all() as { audit_id: string }[];
  assert(producerPending.some(({ audit_id }) => audit_id === original.audit_id));
  assert(!producerPending.some(({ audit_id }) => audit_id === retractionAuditId));
  const config = { threadId: null, environmentId: null, tokenPath: "unused", t3Url: "http://127.0.0.1:1" };
  const runProducer = async () => { await startDecisionOutbox(store, config).close(); };
  store.recordDecisionDelivery(original.audit_id, true);
  await runProducer();

  const [event] = store.pendingDecisionDeliveries();
  const [message] = store.listLaneInboxMessages({});
  assert(event && message?.body);
  assert.deepEqual(JSON.parse(message.body), {
    decision_id: id, action: "retracted", wb_msg_id: event.wb_msg_id, audit_id: event.audit_id,
    decision_sha256: event.decision_sha256, confirmed_at: event.confirmed_at, title: { text: "Release" },
    retracted_audit_id: original.audit_id, original_wb_msg_id: original.wb_msg_id,
    reason: { text: "🐙".repeat(500), truncated: true, sha256: createHash("sha256").update(reason).digest("hex") },
  });
  assert.equal(message.reId, original.wb_msg_id);
  assert.equal(store.verifyDecisionAudit(original.audit_id)?.active, false);
  assert.equal(store.verifyDecisionAudit(event.audit_id)?.delivery_status, "pending");

  const lease = store.leaseNextLaneInboxMessage({ leaseOwner: "router", leaseTtlMs: 1000, pausedLaneSlugs: [], maxAttempts: 1, now });
  assert.equal(lease?.id, message.id);
  store.releaseLaneInboxLease({ id: message.id, leaseOwner: "router", maxAttempts: 1, error: "T3 unavailable" });
  assert.equal(store.listLaneInboxMessages({})[0]?.status, "dead");
  assert.equal(store.verifyDecisionAudit(event.audit_id)?.delivery_status, "pending");
  assert.deepEqual(db.prepare(v55PendingDecisionDeliveries).all(), []);
  await runProducer();
  await runProducer();
  assert.equal(store.verifyDecisionAudit(event.audit_id)?.delivery_status, "failed");
  assert.equal(store.verifyDecisionAudit(original.audit_id)?.delivery_status, "delivered");
  assert.equal(store.listLaneInboxMessages({})[0]?.lastError, "T3 unavailable");
  assert.deepEqual(store.listOpenPolicyEvents().map((alert) => [alert.ruleCode, alert.detail]),
    [["decision_delivery_failed", { decisionId: id, auditId: event.audit_id, attempts: 1 }]]);
});
