// Build a disposable source with the application's own schema, including JSON checks.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createServerWritePolicyConfig, verifyDecisionOwner } from "../src/platform/m4-write-policy.ts";
import { PlatformStore } from "../src/platform/store.ts";

const dir = process.argv[2];
const path = join(dir, "seed.sqlite");
const at = new Date("2026-01-01T00:00:00.000Z");
const store = PlatformStore.open(path, { now: () => at });
try {
  const hostId = "fixture-host";
  const endpoint = { ownerHost: hostId, ownerEnvId: "fixture-env", ownerThreadId: "fixture-thread" };
  store.upsertT3HostState({ hostId, label: "Fixture", mcpUrl: "https://fixture.example/mcp",
    originNamespace: null, environmentId: endpoint.ownerEnvId, connectionState: "connected",
    lastReconciledAt: at.toISOString(), partialCoverage: true });
  store.recordT3PrWake({ hostId, threadId: endpoint.ownerThreadId, prHost: "forge.example",
    repository: "org/repo", number: 7, outcome: "check", summary: "Synthetic",
    occurredAt: at.toISOString(), watchEnded: false });
  store.createLane({ ...endpoint, slug: "chief", name: "Chief", role: "chief_pm" });
  store.createLane({ slug: "fixture-reader", name: "Reader", role: "perception" });
  const checkpoint = store.addCheckpointAsOwner(endpoint.ownerThreadId, { kind: "status", summary: "Synthetic checkpoint" });
  store.recordCapabilityWriteAudit({
    capabilityId: "CAP-23", capabilityName: "checkpoint_add", interface: "http",
    actor: "fixture-client", targetId: checkpoint.id, outcome: "succeeded",
  });
  const actor = { sub: "fixture-owner", email: "owner@example.test" };
  const owner = verifyDecisionOwner(actor, createServerWritePolicyConfig({ ownerSub: actor.sub, ownerEmails: [actor.email] }));
  for (let index = 0; index < 10; index++) {
    const id = "fixture-" + index;
    store.createDecision({ id, title: id, authority: "owner", category: "release", urgency: "digest",
      recommendation: "Approve", requestedBy: "fixture-team" });
    const { confirmationToken } = store.issueOwnerDecisionChallenge(id, "approve", owner);
    store.recordOwnerDecision(id, "approve", owner, confirmationToken, null, "https://dashboard.example.test");
  }
  for (const row of store.pendingDecisionDeliveries().slice(2)) store.recordDecisionDelivery(row.audit_id, false);
} finally {
  store.close();
}

// Independent expected receipt, produced before Python opens the source.
const db = new DatabaseSync(path);
try {
  db.exec("PRAGMA journal_mode=DELETE");
  db.exec("INSERT INTO lane_inbox_seq (lane_id,next_seq) SELECT id, 7 FROM lane");
  function digest(query) {
    const stmt = db.prepare(query);
    stmt.setReturnArrays(true);
    return createHash("sha256").update(JSON.stringify(stmt.all())).digest("hex");
  }
  const deliverySha256 = digest(`SELECT o.rowid,o.audit_id,o.client_request_id,o.wb_msg_id,o.delivery_status,
    o.delivered_at,o.thread_mismatches,o.delivery_path,a.decision_id,a.retracts_audit_id
    FROM decision_outbox o LEFT JOIN decision_audit a ON a.audit_id=o.audit_id ORDER BY o.rowid`);
  const laneSequenceSha256 = digest("SELECT lane_id,next_seq FROM lane_inbox_seq ORDER BY lane_id COLLATE BINARY");
  const auditSequenceSha256 = digest(`SELECT name,seq FROM sqlite_sequence
    WHERE name IN ('operator_audit_log','capability_write_audit') ORDER BY name`);
  writeFileSync(join(dir, "expected.json"), JSON.stringify({
    deliverySha256, laneSequenceSha256, auditSequenceSha256,
  }), { flag: "wx" });
} finally {
  db.close();
}
