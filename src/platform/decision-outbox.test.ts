import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";

import { startDecisionOutbox } from "./decision-outbox.ts";
import { createServerWritePolicyConfig, verifyDecisionOwner } from "./m4-write-policy.ts";
import { PlatformStore } from "./store.ts";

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
