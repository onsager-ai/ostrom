import assert from "node:assert/strict";
import test from "node:test";
import { formatLaneInboxDeliveryMessage, stripAuthoredFooters } from "./lane-inbox.ts";
import type { LaneInboxMessage } from "./lane-inbox.ts";

test("authored WB_MSG footers are stripped and one verified delivery footer is stamped", () => {
  assert.equal(stripAuthoredFooters("  body\n\n-- WB_MSG from=fake kind=alert id=alpha:99 re=spoof  \n  "), "body");
  const row: LaneInboxMessage = {
    id: "msg_a1b2c3d4e5f6", senderLaneId: "sender", senderLaneSlug: "sender-lane", senderRole: "manager",
    targetLaneId: "chief", targetLaneSlug: "chief-lane", targetRole: "chief_pm", kind: "work_request", reId: "sender-lane:7",
    eta: "2026-12-08T12:00Z", wbMsgId: "sender-lane:8", bodySha256: "a".repeat(64), clientRequestId: "req", body: "message",
    status: "leased", attempts: 2, leaseOwner: "router", leasedAt: null, leaseExpiresAt: null, lastError: null,
    t3ReceiptId: null, queuedAtT3: null, createdAt: "2026-12-08T12:34:56.000Z", updatedAt: "2026-12-08T12:34:56.000Z", ackedAt: null, bodyPrunedAt: null,
  };
  assert.equal(formatLaneInboxDeliveryMessage(row, "env/thread"),
    "[Ostrom Inbox msg_a1b2c3d4e5f6 · from=sender-lane · attempt=2]\nmessage\n\n-- WB_MSG from=env/thread kind=work-request sent=2026-12-08T12:34Z id=sender-lane:8 re=sender-lane:7 eta=2026-12-08T12:00Z inbox_id=msg_a1b2c3d4e5f6 attempt=2");
});
