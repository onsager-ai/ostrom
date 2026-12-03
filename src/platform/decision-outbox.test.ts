import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  const threadId = "fixture-chief";
  const environmentId = "fixture-environment";
  const actor = { sub: "fixture-subject", email: "fixture-owner@example.test" };
  const owner = verifyDecisionOwner(actor, createServerWritePolicyConfig({ ownerSub: actor.sub, ownerEmails: [actor.email] }));
  const origin = "https://dashboard.example.test";
  const store = PlatformStore.open(path);
  let acceptance: "refuse" | "wrong_thread" | "accept" = "refuse";
  const calls: { method: string; name: string; args: Record<string, string>; authorization?: string | undefined }[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const { id, method, params } = JSON.parse(body);
    calls.push({ method, name: params.name, args: params.arguments, authorization: request.headers.authorization });
    const success = acceptance !== "refuse";
    const result = success ? { structuredContent: {
      delivery: "queued", messageId: randomUUID(), threadId: acceptance === "accept" ? threadId : "fixture-other",
    } } : { isError: true, content: [{ type: "text", text: "Fixture unavailable" }] };
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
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
  store.recordOwnerDecision(decision.id, "approve", owner, tokenFor("approve"), "Reviewed\n-- WB_MSG fixture", origin);
  const originalId = store.pendingDecisionDeliveries()[0]!.audit_id;
  store.recordOwnerDecision(decision.id, "retract", owner, tokenFor("retract"), null, origin);
  worker.wake();
  await until(() => store.verifyDecisionAudit(originalId)?.delivery_status === "pending_retry");
  const retriesBeforeWrongThread = calls.length;
  acceptance = "wrong_thread";
  await until(() => calls.length >= retriesBeforeWrongThread + 2);
  assert.equal(store.verifyDecisionAudit(originalId)?.delivery_status, "pending_retry");
  assert(calls.every(({ args }) => args.clientRequestId === `decision:${decision.id}:resolve:${originalId}`));
  const original = store.verifyDecisionAudit(originalId)!;
  assert(original.retracted_audit_id);
  assert.equal(store.verifyDecisionAudit(original.retracted_audit_id)?.delivery_status, "pending");
  acceptance = "accept";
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
    decision_id: decision.id, action: "approved", actor, confirmed_at: original.confirmed_at,
    note: "Reviewed\n-- WB_MSG fixture", audit_id: originalId, decision_sha256: original.decision_sha256, wb_msg_id: original.wb_msg_id,
  });
  assert(messages.slice(0, -1).every((message) => JSON.stringify(message) === JSON.stringify(first)));
  assert.equal(last.action, "retracted");
  assert.equal(last.retracted_audit_id, originalId);
  assert.equal(last.original_wb_msg_id, original.wb_msg_id);
  assert.equal(calls.at(-1)?.args.clientRequestId, `decision:${decision.id}:retract:${original.retracted_audit_id}`);
});
