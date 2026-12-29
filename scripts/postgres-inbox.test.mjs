import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import postgres from "postgres";

import { PlatformConflictError, PlatformForbiddenError, PlatformValidationError } from "../src/platform/errors.ts";
import { SYSTEM_DECISION_OUTBOX_SENDER_SLUG } from "../src/platform/lane-inbox.ts";
import {
  ackLaneInboxMessage, enqueueLaneInboxMessage, enqueueSystemDecisionNotice, listLaneInboxMessages,
} from "../src/platform/postgres/inbox.ts";
import {
  leaseNextLaneInboxMessage, pruneExpiredLaneInboxBodies, recordLaneInboxQueuedReceipt, releaseLaneInboxLease,
} from "../src/platform/postgres/inbox-leases.ts";
import { PlatformStore } from "../src/platform/store.ts";
import { importFixtureSnapshot } from "./postgres-snapshot-fixture.mjs";
import { migratePostgresInbox } from "./migrate-postgres-inbox.mjs";

const testDsn = process.env.TEST_DATABASE_URL;
const start = Date.parse("2026-12-21T12:00:00.000Z");
const iso = (offset = 0) => new Date(start + offset).toISOString();
const leaseTtlMs = 60_000;
const week = 7 * 86_400_000;

const message = (clientRequestId, extra = {}) => ({
  callerEnvironment: "fixture-env", callerThread: "alpha-thread", to: "beta", kind: "work_request",
  body: "Synthetic message", clientRequestId, nowMs: start, ...extra,
});
const reply = (clientRequestId, extra = {}) => message(clientRequestId, {
  callerThread: "beta-thread", to: "alpha", kind: "result", ...extra,
});
const lease = (extra = {}) => ({
  leaseOwner: "fixture-router", leaseTtlMs, pausedLaneSlugs: [], maxAttempts: 5, now: iso(), ...extra,
});
const leaseKey = ({ id, leaseOwner, leasedAt }) => ({ id, leaseOwner, leasedAt });
const betaInbox = { inbox: true, callerEnvironment: "fixture-env", callerThread: "beta-thread" };

function createSnapshot(path) {
  const store = PlatformStore.open(path, { now: () => new Date(start) });
  const chief = { thread: "chief-thread-1111zzzz", environmentId: "fixture-env" };
  const lane = { ownerHost: "fixture-host", ownerEnvId: chief.environmentId };
  try {
    store.createLane({ ...lane, slug: "chief", name: "Chief", role: "chief_pm", ownerThreadId: chief.thread });
    for (const slug of ["alpha", "beta"]) {
      store.createLane({ ...lane, slug, name: slug, role: slug === "beta" ? "memory" : "perception",
        ownerThreadId: `${slug}-thread`, group: "background" },
        undefined, chief);
    }
    store.enqueueLaneInboxMessage(message("import-first", { body: "First imported message" }));
    store.enqueueLaneInboxMessage(message("import-second", { body: "Second imported message" }));
  } finally {
    store.close();
  }

  const snapshot = new DatabaseSync(path);
  try {
    snapshot.exec("PRAGMA journal_mode = DELETE");
    // Both messages have the same timestamp. Their IDs sort opposite to their insertion order.
    snapshot.exec("UPDATE lane_inbox SET id = 'msg_ffffffffffff' WHERE client_request_id = 'import-first'");
    snapshot.exec("UPDATE lane_inbox SET id = 'msg_000000000000' WHERE client_request_id = 'import-second'");
  } finally {
    snapshot.close();
  }
  chmodSync(path, 0o600);
}

test("PostgreSQL inbox migration and write semantics", {
  skip: !testDsn && "TEST_DATABASE_URL is required for the disposable PostgreSQL fixture",
}, async (t) => {
  const url = URL.canParse(testDsn) ? new URL(testDsn) : null;
  assert(url && ["postgres:", "postgresql:"].includes(url.protocol) &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    url.pathname === "/ostrom_test" && !url.search && !url.hash,
    "TEST_DATABASE_URL must point to a disposable localhost database named ostrom_test");

  const dir = mkdtempSync(join(tmpdir(), "ostrom-inbox-"));
  const path = join(dir, "snapshot.sqlite");
  const connect = () => postgres(testDsn, { max: 1, connect_timeout: 5, onnotice: () => {} });
  const sql = connect();
  const peer = connect();
  let shadowCreated = false;
  let inboxCreated = false;
  t.after(async () => {
    try {
      if (inboxCreated) await sql`DROP SCHEMA ostrom CASCADE`;
      if (shadowCreated) await sql`DROP SCHEMA ostrom_shadow CASCADE`;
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
  createSnapshot(path);
  await importFixtureSnapshot(sql, path);
  shadowCreated = true;
  await migratePostgresInbox(sql);
  inboxCreated = true;
  const [alpha, beta] = await sql`SELECT role FROM ostrom.lane WHERE slug IN ('alpha', 'beta') ORDER BY slug`;
  assert.equal(alpha.role, "perception");
  assert.equal(beta.role, "memory");

  const clearInbox = () => sql`TRUNCATE ostrom.lane_inbox, ostrom.lane_inbox_seq`;

  await t.test("import preserves FIFO, request identity and the sender counter", async () => {
    const imported = await listLaneInboxMessages(sql, { ...betaInbox, unread: true });
    assert.deepEqual(imported.map(({ wbMsgId, body }) => [wbMsgId, body]), [
      ["alpha:1", "First imported message"],
      ["alpha:2", "Second imported message"],
    ]);
    const retry = await enqueueLaneInboxMessage(sql, message("import-first", { body: "First imported message" }));
    assert.deepEqual(retry, { deduplicated: true, message: imported[0] });
    await assert.rejects(enqueueLaneInboxMessage(sql, message("import-first")), PlatformConflictError);
    const next = await enqueueLaneInboxMessage(sql, message("after-import"));
    assert.equal(next.message.wbMsgId, "alpha:3");
    assert.equal((await leaseNextLaneInboxMessage(sql, lease()))?.id, imported[0].id);
  });

  await t.test("concurrent equal submissions deduplicate and conflicting submissions consume one sequence", async () => {
    await clearInbox();
    const same = message("same-request");
    const matches = await Promise.all([enqueueLaneInboxMessage(sql, same), enqueueLaneInboxMessage(peer, same)]);
    assert.deepEqual(matches.map(({ deduplicated }) => deduplicated).sort(), [false, true]);
    assert.deepEqual(matches[0].message, matches[1].message);
    assert.equal(matches[0].message.wbMsgId, "alpha:1");

    const raced = await Promise.allSettled([
      enqueueLaneInboxMessage(sql, message("conflicting-request", { body: "One" })),
      enqueueLaneInboxMessage(peer, message("conflicting-request", { body: "Two" })),
    ]);
    const winner = raced.find(({ status }) => status === "fulfilled");
    const conflict = raced.find(({ status }) => status === "rejected");
    assert.equal(winner?.value.deduplicated, false);
    assert.equal(winner.value.message.wbMsgId, "alpha:2");
    assert(conflict?.reason instanceof PlatformConflictError);
    assert.equal((await enqueueLaneInboxMessage(sql, message("after-race"))).message.wbMsgId, "alpha:3");
    assert.equal((await enqueueLaneInboxMessage(peer, reply("same-request"))).message.wbMsgId, "beta:1");
    assert.equal((await listLaneInboxMessages(sql, betaInbox)).length, 3);
  });

  await t.test("send, list and acknowledgment enforce lane identity", async () => {
    await clearInbox();
    for (const caller of [{ callerEnvironment: "other-env" }, { callerThread: "thread:delegated-task:child" }]) {
      await assert.rejects(enqueueLaneInboxMessage(sql, message("spoofed", caller)), PlatformForbiddenError);
    }
    const { message: row } = await enqueueLaneInboxMessage(sql, message("authorized"));
    assert.equal(row.wbMsgId, "alpha:1");
    await assert.rejects(listLaneInboxMessages(sql, { ...betaInbox, callerThread: "alpha-thread", lane: "beta" }),
      PlatformValidationError);
    await assert.rejects(ackLaneInboxMessage(sql, row.id, "fixture-env", "alpha-thread", iso()),
      PlatformForbiddenError);
    await assert.rejects(ackLaneInboxMessage(sql, row.id, "other-env", "beta-thread", iso()),
      PlatformForbiddenError);
    assert.equal((await listLaneInboxMessages(sql, betaInbox))[0]?.status, "queued");
    const acked = await ackLaneInboxMessage(sql, row.wbMsgId, "fixture-env", "beta-thread", iso(1));
    assert.equal(acked.status, "acked");
    assert.equal(acked.ackedAt, iso(1));
    assert.deepEqual(await ackLaneInboxMessage(sql, row.id, "fixture-env", "beta-thread", iso(2)), acked);
  });

  await t.test("a second connection skips the locked FIFO head without claiming it", async () => {
    await clearInbox();
    const { message: first } = await enqueueLaneInboxMessage(sql, message("locked-head"));
    const { message: second } = await enqueueLaneInboxMessage(sql, message("next-available"));
    await peer`SET lock_timeout = '2s'`;
    try {
      await sql.begin(async (lock) => {
        const [locked] = await lock`SELECT id FROM ostrom.lane_inbox WHERE id = ${first.id} FOR UPDATE`;
        assert.equal(locked?.id, first.id);
        const claimed = await leaseNextLaneInboxMessage(peer, lease({ leaseOwner: "peer-router" }));
        assert.equal(claimed?.id, second.id);
      });
    } finally {
      await peer`RESET lock_timeout`;
    }
    assert.equal((await leaseNextLaneInboxMessage(sql, lease()))?.id, first.id);
    assert.equal(await leaseNextLaneInboxMessage(peer, lease()), null);
  });

  await t.test("an expired lease cannot write a receipt or release a newer lease by the same owner", async () => {
    await clearInbox();
    const { message: original } = await enqueueLaneInboxMessage(sql, message("recover"));
    const first = await leaseNextLaneInboxMessage(sql, lease());
    const reclaimedAt = iso(leaseTtlMs);
    const second = await leaseNextLaneInboxMessage(peer, lease({ now: reclaimedAt }));
    assert.equal(first?.id, original.id);
    assert.equal(second?.id, original.id);
    assert.equal(second.leaseOwner, first.leaseOwner);
    assert.equal(second.leasedAt, reclaimedAt);
    assert.equal(second.attempts, 2);
    const receipt = { receiptId: "synthetic-receipt", queuedAtT3: reclaimedAt };
    assert.equal(await recordLaneInboxQueuedReceipt(sql, { ...leaseKey(first), ...receipt }, reclaimedAt), false);
    assert.equal(await releaseLaneInboxLease(sql, { ...leaseKey(first), error: "stale failure" }, reclaimedAt), false);
    assert.equal(await recordLaneInboxQueuedReceipt(peer, { ...leaseKey(second), ...receipt }, reclaimedAt), true);

    const restarted = connect();
    try {
      assert.equal(await leaseNextLaneInboxMessage(restarted, lease({ now: iso(2 * leaseTtlMs) })), null);
      const [stored] = await listLaneInboxMessages(restarted, betaInbox);
      assert.equal(stored?.t3ReceiptId, receipt.receiptId);
      assert.equal(stored?.queuedAtT3, receipt.queuedAtT3);
      assert.equal(stored?.attempts, 2);
      assert.equal(await pruneExpiredLaneInboxBodies(restarted, iso(leaseTtlMs + 2 * week - 1)), 0);
      assert.equal(await pruneExpiredLaneInboxBodies(restarted, iso(leaseTtlMs + 2 * week)), 1);
    } finally {
      await restarted.end({ timeout: 5 });
    }
  });

  await t.test("only the original delivery can record a late receipt after acknowledgement", async () => {
    await clearInbox();
    const { message: row } = await enqueueLaneInboxMessage(sql, message("early-ack"));
    const claimed = await leaseNextLaneInboxMessage(sql, lease());
    assert.equal(claimed?.id, row.id);
    const key = leaseKey(claimed);
    assert.equal(await recordLaneInboxQueuedReceipt(sql, { ...key, receiptId: " " }, iso(1)), false);
    const acked = await ackLaneInboxMessage(peer, row.id, "fixture-env", "beta-thread", iso(2));
    assert.equal(acked.status, "acked");
    assert.equal(acked.leaseOwner, null);
    assert.equal(acked.leasedAt, null);
    assert.equal(acked.queuedAtT3, null);
    const receipt = { ...key, receiptId: "accepted", queuedAtT3: iso(1) };
    assert.equal(await recordLaneInboxQueuedReceipt(sql, { ...receipt, leasedAt: iso(-1) }, iso(3)), false);
    assert.equal(await recordLaneInboxQueuedReceipt(sql, { ...receipt, leaseOwner: "other" }, iso(3)), false);
    assert.equal(await recordLaneInboxQueuedReceipt(sql, receipt, iso(3)), true);
    assert.equal(await recordLaneInboxQueuedReceipt(peer, { ...receipt, receiptId: "overwrite" }, iso(4)), false);
    const [stored] = await listLaneInboxMessages(peer, betaInbox);
    assert.equal(stored.t3ReceiptId, "accepted");
    assert.equal(stored.status, "acked");
    assert.equal(stored.ackedAt, iso(2));
    assert.equal(await leaseNextLaneInboxMessage(sql, lease({ now: iso(leaseTtlMs) })), null);
  });

  await t.test("paused and skipped rows stay queued while failed attempts retry and eventually die", async () => {
    await clearInbox();
    const { message: paused } = await enqueueLaneInboxMessage(sql, reply("paused"));
    const { message: skipped } = await enqueueLaneInboxMessage(sql, message("skipped"));
    const { message: available } = await enqueueLaneInboxMessage(sql, message("available"));
    const limits = { pausedLaneSlugs: ["alpha"], skippedIds: [skipped.id], maxAttempts: 2 };
    const first = await leaseNextLaneInboxMessage(sql, lease(limits));
    assert.equal(first?.id, available.id);
    assert.equal(first.attempts, 1);
    assert.equal(await releaseLaneInboxLease(sql, {
      ...leaseKey(first), maxAttempts: 2, error: "retryable failure",
    }, iso(1)), true);

    const retry = await leaseNextLaneInboxMessage(peer, lease({ ...limits, now: iso(2) }));
    assert.equal(retry?.id, available.id);
    assert.equal(retry.attempts, 2);
    assert.equal(retry.lastError, "retryable failure");
    assert.equal(await releaseLaneInboxLease(peer, {
      ...leaseKey(retry), maxAttempts: 2, error: "final failure",
    }, iso(3)), true);
    assert.equal(await leaseNextLaneInboxMessage(sql, lease({ ...limits, now: iso(4) })), null);
    const [dead] = await listLaneInboxMessages(sql, { lane: "beta", status: "dead" });
    assert.equal(dead?.id, available.id);
    assert.equal(dead?.lastError, "final failure");
    await assert.rejects(ackLaneInboxMessage(sql, available.id, "fixture-env", "beta-thread", iso(5)),
      PlatformConflictError);
    const queued = await listLaneInboxMessages(sql, { status: "queued" });
    assert.deepEqual(queued.map(({ id, attempts }) => [id, attempts]), [[skipped.id, 0], [paused.id, 0]]);
    assert.equal(await pruneExpiredLaneInboxBodies(sql, iso(week + 2)), 0);
    assert.equal(await pruneExpiredLaneInboxBodies(sql, iso(week + 3)), 1);
  });

  await t.test("replies acknowledge their source and pruning keeps the idempotency record", async () => {
    await clearInbox();
    const request = message("reply-source");
    const { message: source } = await enqueueLaneInboxMessage(sql, request);
    await enqueueLaneInboxMessage(sql, reply("reply", { reId: source.wbMsgId, nowMs: start + 1 }));
    assert.equal((await listLaneInboxMessages(sql, { ...betaInbox, unread: true })).length, 0);
    const [acked] = await listLaneInboxMessages(sql, { ...betaInbox, status: "acked" });
    assert.equal(acked?.id, source.id);
    assert.equal(acked?.ackedAt, iso(1));
    assert.equal(await pruneExpiredLaneInboxBodies(sql, iso(week)), 0);
    assert.equal(await pruneExpiredLaneInboxBodies(sql, iso(week + 1)), 1);
    const replay = await enqueueLaneInboxMessage(sql, { ...request, nowMs: start + week + 1 });
    assert.equal(replay.deduplicated, true);
    assert.equal(replay.message.id, source.id);
    assert.equal(replay.message.body, null);
    assert.equal(replay.message.bodySha256, source.bodySha256);
    assert.equal(replay.message.bodyPrunedAt, iso(week + 1));
    await assert.rejects(enqueueLaneInboxMessage(sql, { ...request, body: "Changed", nowMs: start + week + 2 }),
      PlatformConflictError);
  });

  await t.test("system notices preserve their sender and full outbox key", async () => {
    await clearInbox();
    const notice = {
      targetLaneSlug: "chief", body: "Synthetic decision notice",
      clientRequestId: `decision:${"d".repeat(128)}:resolve:fixture-audit`, wbMsgId: "dec-outbox:1", nowMs: start,
    };
    const { message: stored, deduplicated } = await enqueueSystemDecisionNotice(sql, notice);
    assert.equal(deduplicated, false);
    assert.deepEqual([stored.senderLaneId, stored.senderLaneSlug, stored.senderRole, stored.kind],
      [null, SYSTEM_DECISION_OUTBOX_SENDER_SLUG, "system", "decision"]);
    assert.equal(stored.clientRequestId, notice.clientRequestId);
    assert.deepEqual(await enqueueSystemDecisionNotice(peer, notice), { message: stored, deduplicated: true });
    await assert.rejects(enqueueSystemDecisionNotice(sql, { ...notice, body: "Different notice" }),
      PlatformConflictError);
  });

  await t.test("reply authorization only uses history retained in the published roster", async () => {
    await clearInbox();
    await sql`
      INSERT INTO ostrom.lane_owner_history (id, lane_id, env_id, thread_id, moved_at, moved_by, generation)
      SELECT h.id, l.id, 'fixture-env', h.thread, h.moved_at, 'fixture', h.generation
      FROM ostrom.lane l CROSS JOIN (VALUES
        ('older', 'former-2222yyyy', ${iso(-2)}::text, 2),
        ('recent', 'former-3333xxxx', ${iso(-1)}::text, 3)
      ) AS h(id, thread, moved_at, generation)
      WHERE l.slug = 'chief'`;
    const result = (id, reId) => enqueueLaneInboxMessage(sql, message(id, { to: "chief", kind: "result", reId }));
    await result("before-trimming", "2222yyyy:1");
    // Force history compaction without creating hundreds of fixture lanes.
    await sql`UPDATE ostrom.lane_owner_history SET env_id = repeat('x', 40960) WHERE id = 'older'`;
    await assert.rejects(result("trimmed", "2222yyyy:1"), PlatformForbiddenError);
    const retained = await result("retained", "3333xxxx:1");
    assert.equal(retained.message.wbMsgId, "alpha:2");
  });
});
