import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import postgres from "postgres";

import { createServerWritePolicyConfig, verifyDecisionOwner, verifyOwnerActor } from "../src/platform/m4-write-policy.ts";
import { processNextDecisionDelivery } from "../src/platform/postgres/decision-outbox.ts";
import {
  getDecision, issueOwnerDecisionChallenge, recordOwnerDecision, verifyDecisionAudit,
} from "../src/platform/postgres/decisions.ts";
import { ackLaneInboxMessage, listLaneInboxMessages } from "../src/platform/postgres/inbox.ts";
import {
  leaseNextLaneInboxMessage, recordLaneInboxQueuedReceipt, releaseLaneInboxLease,
} from "../src/platform/postgres/inbox-leases.ts";
import { DecisionExpiredError, DecisionReplayError, DecisionStateError, PlatformStore } from "../src/platform/store.ts";
import { importFixtureSnapshot } from "./postgres-snapshot-fixture.mjs";
import { migratePostgresDecisions } from "./migrate-postgres-inbox.mjs";

const testDsn = process.env.TEST_DATABASE_URL;
const start = Date.parse("2026-12-21T12:00:00.000Z");
const iso = (offset = 0) => new Date(start + offset).toISOString();
const origin = "https://dashboard.example.test";
const chief = { ownerHost: "fixture-host", ownerEnvId: "fixture-env", ownerThreadId: "chief-thread" };
const identity = { sub: "fixture-owner", email: "owner@example.test" };
const proveOwner = (actor) => verifyDecisionOwner(actor,
  createServerWritePolicyConfig({ ownerSub: actor.sub, ownerEmails: [actor.email] }));
const owner = proveOwner(identity);
const leaseKey = ({ id, leaseOwner, leasedAt }) => ({ id, leaseOwner, leasedAt });

function createSnapshot(path) {
  const store = PlatformStore.open(path, { now: () => new Date(start) });
  let history;
  try {
    store.createLane({ ...chief, slug: "chief", name: "Chief", role: "chief_pm" });
    const ids = ["legacy-pending", "legacy-retry", "challenges", "delivery", "rollback"];
    for (const id of ids) {
      store.createDecision({ id, title: id, authority: "owner", category: "release", urgency: "digest",
        recommendation: "Approve", requestedBy: "fixture-team" });
    }
    const legacyTokens = new Map();
    for (const id of ["legacy-pending", "legacy-retry"]) {
      const { confirmationToken } = store.issueOwnerDecisionChallenge(id, "approve", owner);
      store.recordOwnerDecision(id, "approve", owner, confirmationToken, "Imported note", origin);
      legacyTokens.set(id, confirmationToken);
    }
    const legacy = store.pendingDecisionDeliveries();
    const retry = legacy.find(({ decision_id }) => decision_id === "legacy-retry");
    assert(retry);
    store.recordDecisionDelivery(retry.audit_id, false);
    history = legacy.map(({ decision_id, audit_id }) => ({
      decision: store.getDecision(decision_id),
      audit: store.verifyDecisionAudit(audit_id),
      events: store.listDecisionEvents(decision_id),
      token: legacyTokens.get(decision_id),
    }));
  } finally {
    store.close();
  }

  const snapshot = new DatabaseSync(path);
  try {
    snapshot.exec("PRAGMA journal_mode = DELETE");
  } finally {
    snapshot.close();
  }
  chmodSync(path, 0o600);
  return history;
}

test("PostgreSQL owner decisions and inbox delivery", {
  skip: !testDsn && "TEST_DATABASE_URL is required for the disposable PostgreSQL fixture",
}, async (t) => {
  const url = URL.canParse(testDsn) ? new URL(testDsn) : null;
  assert(url && ["postgres:", "postgresql:"].includes(url.protocol) &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    url.pathname === "/ostrom_test" && !url.search && !url.hash,
    "TEST_DATABASE_URL must point to a disposable localhost database named ostrom_test");

  const dir = mkdtempSync(join(tmpdir(), "ostrom-decisions-"));
  const path = join(dir, "snapshot.sqlite");
  const connect = () => postgres(testDsn, { max: 1, connect_timeout: 5, onnotice: () => {} });
  const sql = connect();
  const peer = connect();
  let shadowCreated = false;
  let ostromCreated = false;
  t.after(async () => {
    try {
      try {
        if (ostromCreated) await sql`DROP SCHEMA ostrom CASCADE`;
      } finally {
        if (shadowCreated) await sql`DROP SCHEMA ostrom_shadow CASCADE`;
      }
    } finally {
      try {
        await Promise.all([sql.end({ timeout: 5 }), peer.end({ timeout: 5 })]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  const [database] = await sql`SELECT current_database() AS name,
    current_setting('server_version_num')::int / 10000 AS version,
    to_regnamespace('ostrom_shadow') IS NULL AND to_regnamespace('ostrom') IS NULL AS schemas_absent`;
  assert.equal(database.name, "ostrom_test");
  assert.equal(database.version, 16);
  assert.equal(database.schemas_absent, true, "A test schema already exists");
  const history = createSnapshot(path);
  await importFixtureSnapshot(sql, path);
  shadowCreated = true;
  await migratePostgresDecisions(sql);
  ostromCreated = true;

  const challenge = async (id, action = "approve", now = iso()) =>
    (await issueOwnerDecisionChallenge(sql, id, action, owner, now)).confirmationToken;
  const confirm = (connection, id, token, { action = "approve", actor = owner, now = iso(1) } = {}) =>
    recordOwnerDecision(connection, id, action, actor, token, "Fixture note", origin, now);
  const auditId = async (id, action = "approved") => {
    const rows = await sql`SELECT audit_id FROM ostrom.decision_audit WHERE decision_id = ${id} AND action = ${action}`;
    assert.equal(rows.length, 1);
    return rows[0].audit_id;
  };
  const deliveryStatus = async (id) => (await verifyDecisionAudit(sql, id))?.delivery_status;
  const deliveryAlerts = async (id) => {
    const rows = await sql`SELECT detail_json FROM ostrom.policy_event
      WHERE rule_code = 'decision_delivery_failed' AND detail_json::json ->> 'auditId' = ${id}`;
    return rows.map(({ detail_json }) => JSON.parse(detail_json));
  };
  const tick = (now, connection = sql) => processNextDecisionDelivery(connection, now);
  const messages = () => listLaneInboxMessages(sql, { lane: "chief" });
  const lease = (now, maxAttempts = 5) => leaseNextLaneInboxMessage(sql, {
    leaseOwner: "fixture-router", leaseTtlMs: 60_000, pausedLaneSlugs: [], maxAttempts, now,
  });

  await t.test("import preserves decision events and audits and keeps legacy deliveries out of the inbox", async () => {
    assert.equal(await tick(iso()), null);
    assert.deepEqual(await messages(), []);
    for (const { decision, audit, events, token } of history) {
      assert.deepEqual(await getDecision(sql, decision.id), decision);
      assert.deepEqual(await verifyDecisionAudit(sql, audit.audit_id), audit);
      const rows = await sql`SELECT id::int AS id, decision_id AS "decisionId", kind, actor,
        detail_json AS detail, created_at AS "createdAt"
        FROM ostrom.decision_event WHERE decision_id = ${decision.id} ORDER BY id`;
      assert.deepEqual(rows.map(({ detail, ...row }) => ({ ...row, detail: JSON.parse(detail) })), events);
      await assert.rejects(confirm(sql, decision.id, token), (error) => {
        assert(error instanceof DecisionReplayError);
        assert.deepEqual(error.audit, audit);
        return true;
      });
    }
  });

  await t.test("rejects unverified actors, wrong subjects, expired tokens and stale challenges", async () => {
    const id = "challenges";
    const token = await challenge(id);
    await assert.rejects(confirm(sql, id, token, { actor: identity }), { code: "owner_identity_required" });
    // A matching subject on an email-only proof has never been checked against the configured owner.
    const emailOnly = verifyOwnerActor(identity, createServerWritePolicyConfig({ ownerEmails: [identity.email] }).ownerEmails);
    await assert.rejects(issueOwnerDecisionChallenge(sql, id, "approve", emailOnly, iso()), { code: "owner_identity_required" });
    await assert.rejects(confirm(sql, id, token, { actor: emailOnly }), { code: "owner_identity_required" });
    const other = proveOwner({ ...identity, sub: "different-fixture-owner" });
    await assert.rejects(confirm(sql, id, token, { actor: other }), { code: "confirmation_required" });

    // Append a newer event while the decision is still pending to isolate the revision check.
    await sql`INSERT INTO ostrom.decision_event (decision_id, kind, actor, detail_json, created_at)
      SELECT decision_id, kind, actor, detail_json, ${iso(2)}
      FROM ostrom.decision_event WHERE decision_id = ${id} ORDER BY id DESC LIMIT 1`;
    await assert.rejects(confirm(sql, id, token, { now: iso(3) }), DecisionStateError);
    const freshToken = await challenge(id, "approve", iso(4));
    await assert.rejects(confirm(sql, id, freshToken, { now: iso(120_004) }), DecisionExpiredError);
    assert.equal((await getDecision(sql, id))?.status, "pending");
    const audits = await sql`SELECT audit_id FROM ostrom.decision_audit WHERE decision_id = ${id}`;
    assert.equal(audits.length, 0);
  });

  await t.test("one concurrent confirmation wins and retraction waits for the original queued receipt", async () => {
    const id = "delivery";
    const token = await challenge(id);
    const results = await Promise.allSettled([confirm(sql, id, token), confirm(peer, id, token)]);
    const accepted = results.filter(({ status }) => status === "fulfilled");
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0].value.status, "approved");
    const rejected = results.find(({ status }) => status === "rejected");
    assert(rejected?.reason instanceof DecisionReplayError);
    const originalId = await auditId(id);
    assert.deepEqual(rejected.reason.audit, await verifyDecisionAudit(sql, originalId));

    const retraction = await challenge(id, "retract", iso(2));
    assert.equal((await confirm(sql, id, retraction, { action: "retract", now: iso(3) })).status, "retracted");
    const retractionId = await auditId(id, "retracted");
    assert.equal((await verifyDecisionAudit(sql, originalId))?.retracted_audit_id, retractionId);

    await sql`UPDATE ostrom.lane SET owner_thread_id = NULL WHERE slug = 'chief'`;
    try {
      assert.equal(await tick(iso(4)), "retry");
      assert.equal(await deliveryStatus(originalId), "pending_retry");
      assert.equal(await deliveryStatus(retractionId), "pending");
      assert.deepEqual(await messages(), []);
      assert.equal(await tick(iso(5)), null);
      assert.deepEqual(await deliveryAlerts(originalId), [
        { decisionId: id, auditId: originalId, reason: "missing_chief_target" },
      ]);
    } finally {
      await sql`UPDATE ostrom.lane SET owner_thread_id = ${chief.ownerThreadId} WHERE slug = 'chief'`;
    }

    const reopenedAt = iso(60_000);
    const ticks = await Promise.all([tick(reopenedAt), tick(reopenedAt, peer)]);
    assert.equal(ticks.filter((result) => result === "enqueued").length, 1);
    assert.equal(ticks.filter((result) => result === null).length, 1);
    const original = await verifyDecisionAudit(sql, originalId);
    const queued = await messages();
    assert.deepEqual(queued.map(({ wbMsgId, reId }) => [wbMsgId, reId]), [[original.wb_msg_id, null]]);
    const [notice] = queued;
    const restarted = connect();
    try {
      assert.equal(await tick(iso(60_001), restarted), null);
      assert.deepEqual((await messages()).map(({ id }) => id), [notice.id]);

      const claimed = await lease(iso(60_002));
      assert.equal(claimed?.id, notice.id);
      await ackLaneInboxMessage(peer, notice.id, chief.ownerEnvId, chief.ownerThreadId, iso(60_003));
      assert.equal(await tick(iso(60_004), restarted), null);
      assert.equal(await deliveryStatus(originalId), "pending_retry");
      assert.equal(await deliveryStatus(retractionId), "pending");
      assert.equal((await messages()).length, 1);

      const receiptAt = iso(60_005);
      assert.equal(await recordLaneInboxQueuedReceipt(peer, {
        ...leaseKey(claimed), receiptId: "synthetic-original-receipt",
      }, receiptAt), true);
      assert.equal(await tick(iso(60_006), restarted), "delivered");
      assert.equal(await deliveryStatus(originalId), "delivered");
      const [outbox] = await sql`SELECT delivered_at FROM ostrom.decision_outbox WHERE audit_id = ${originalId}`;
      assert.equal(outbox.delivered_at, receiptAt);
      assert.equal(await tick(iso(60_007), restarted), "enqueued");
      const retracted = await verifyDecisionAudit(sql, retractionId);
      const rows = await messages();
      assert.equal(rows.length, 2);
      const followUp = rows.find(({ wbMsgId }) => wbMsgId === retracted.wb_msg_id);
      assert.equal(followUp?.reId, notice.wbMsgId);
      const followUpLease = await lease(iso(60_008));
      assert.equal(followUpLease?.id, followUp.id);
      assert.equal(await recordLaneInboxQueuedReceipt(peer, {
        ...leaseKey(followUpLease), receiptId: "synthetic-retraction-receipt",
      }, iso(60_009)), true);
      assert.equal(await tick(iso(60_010), restarted), "delivered");
      assert.equal(await deliveryStatus(retractionId), "delivered");
    } finally {
      await restarted.end({ timeout: 5 });
    }
  });

  await t.test("outbox insertion failure rolls back confirmation and a dead inbox notice fails delivery", async () => {
    const id = "rollback";
    const token = await challenge(id);
    const before = await getDecision(sql, id);
    const counts = () => sql`SELECT
      (SELECT count(*)::int FROM ostrom.decision_event WHERE decision_id = ${id}) AS events,
      (SELECT count(*)::int FROM ostrom.decision_audit WHERE decision_id = ${id}) AS audits,
      (SELECT count(*)::int FROM ostrom.decision_outbox) AS deliveries,
      (SELECT count(*)::int FROM ostrom.operator_audit_log) AS operator_audits`;
    const initialCounts = await counts();

    await sql`ALTER TABLE ostrom.decision_outbox ADD CONSTRAINT fixture_reject_outbox CHECK (false) NOT VALID`;
    try {
      await assert.rejects(confirm(sql, id, token), { code: "23514", constraint_name: "fixture_reject_outbox" });
      assert.deepEqual(await getDecision(peer, id), before);
      assert.deepEqual(await counts(), initialCounts);
    } finally {
      await sql`ALTER TABLE ostrom.decision_outbox DROP CONSTRAINT fixture_reject_outbox`;
    }

    assert.equal((await confirm(peer, id, token)).status, "approved");
    const failedId = await auditId(id);
    const now = iso(120_000);
    assert.equal(await tick(now), "enqueued");
    const claimed = await lease(now, 1);
    assert.equal(claimed?.wbMsgId, (await verifyDecisionAudit(sql, failedId))?.wb_msg_id);
    assert.equal(await releaseLaneInboxLease(peer, {
      ...leaseKey(claimed), maxAttempts: 1, error: "synthetic final failure",
    }, iso(120_001)), true);
    assert.equal(await tick(iso(120_002)), "failed");
    assert.equal(await deliveryStatus(failedId), "failed");
    assert.equal(await tick(iso(120_003)), null);
    assert.deepEqual(await deliveryAlerts(failedId), [{ decisionId: id, auditId: failedId, attempts: 1 }]);
    const dead = (await messages()).filter(({ wbMsgId }) => wbMsgId === claimed.wbMsgId);
    assert.deepEqual(dead.map(({ status, attempts }) => [status, attempts]), [["dead", 1]]);
    for (const { audit } of history) {
      assert.deepEqual(await verifyDecisionAudit(sql, audit.audit_id), audit);
    }
  });
});
