import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import postgres from "postgres";

import { PlatformForbiddenError, PlatformNotFoundError, PlatformValidationError } from "../src/platform/errors.ts";
import { recordCapabilityWriteAudit } from "../src/platform/postgres/capability-audit.ts";
import { addCheckpointAsOwner } from "../src/platform/postgres/checkpoints.ts";
import { readCurrentState } from "../src/platform/postgres/current-state.ts";
import { PlatformStore } from "../src/platform/store.ts";
import { importPostgresShadow } from "./import-postgres-shadow.mjs";
import { migratePostgresCurrentState } from "./migrate-postgres-inbox.mjs";

const testDsn = process.env.TEST_DATABASE_URL;
const before = "2026-12-21T09:00:00.000Z";
const now = "2026-12-21T11:00:00.000Z";
const asOf = new Date("2026-12-21T12:00:00.000Z");
const status = { kind: "status", summary: "Synthetic status" };
const host = "fixture-host";
const thread = "shared-thread";
const registeredEnv = "registered-env";
const rosterEnv = "roster-env";
const callerContext = { tokenId: "fixture-token-id" };
const fakeBearer = "fixture-bearer-secret";

function createSnapshot(path) {
  const store = PlatformStore.open(path, { now: () => before });
  let older;
  try {
    const active = store.createLane({ id: "active", slug: "active", name: "Active fixture",
      ownerHost: host, ownerEnvId: rosterEnv, ownerThreadId: thread });
    // Ownership for checkpoints comes from the registered agent, even when the roster fields differ.
    store.upsertAgent({ id: active.ownerAgentId, laneId: active.id, role: "manager", connectorKind: "t3",
      hostId: host, externalRef: `${registeredEnv}/${thread}`, label: "Active owner", status: "idle" });
    store.createLane({ id: "paused", slug: "paused", name: "Paused fixture", status: "paused",
      ownerHost: host, ownerEnvId: "paused-env", ownerThreadId: thread });
    const legacy = store.upsertAgent({ id: "legacy-owner", role: "manager", connectorKind: "t3",
      hostId: host, externalRef: "legacy-thread", label: "Legacy owner", status: "idle" });
    store.createLane({ id: "legacy", slug: "legacy", name: "Legacy fixture", status: "paused", ownerAgentId: legacy.id });
    store.createLane({ id: "unowned", slug: "unowned", name: "Unowned fixture" });
    older = store.addCheckpointAsOwner(`${registeredEnv}/${thread}`, { ...status, summary: "Earlier status" });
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
  return older;
}

test("PostgreSQL checkpoint writes match SQLite ownership and project current state", {
  skip: !testDsn && "TEST_DATABASE_URL is required for the disposable PostgreSQL fixture",
}, async (t) => {
  const url = URL.canParse(testDsn) ? new URL(testDsn) : null;
  assert(url && ["postgres:", "postgresql:"].includes(url.protocol) &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    url.pathname === "/ostrom_test" && !url.search && !url.hash,
    "TEST_DATABASE_URL must point to a disposable localhost database named ostrom_test");

  const dir = mkdtempSync(join(tmpdir(), "ostrom-checkpoints-"));
  const path = join(dir, "snapshot.sqlite");
  const sql = postgres(testDsn, { max: 1, connect_timeout: 5, onnotice: () => {} });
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
        await sql.end({ timeout: 5 });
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
  const older = createSnapshot(path);
  await importPostgresShadow(sql, path);
  shadowCreated = true;
  await migratePostgresCurrentState(sql);
  ostromCreated = true;

  const write = (caller = thread, input = {}) => addCheckpointAsOwner(sql, caller, { ...status, ...input }, callerContext, now);
  const history = async () => [...await sql`SELECT id, lane_id, summary, actor_thread, created_at
    FROM ostrom.lane_checkpoints ORDER BY created_at, id`];
  const audits = async () => [...await sql`SELECT * FROM ostrom.capability_write_audit ORDER BY id`];
  const expectedAudit = {
    occurred_at: now, capability_id: "CAP-23", capability_name: "checkpoint_add", interface: "http",
    actor: callerContext.tokenId, identity_status: null, identity_key_id: null, identity_lane_id: null,
  };

  await t.test("writes are visible in current state while older and paused checkpoints stay in history", async () => {
    const initial = await readCurrentState(sql, asOf);
    assert.deepEqual(initial.lanes.find(({ lane }) => lane.slug === "active").checkpoints, [older]);

    const evidence = { re: "fixture-reference", detail: { passed: true } };
    const latest = await addCheckpointAsOwner(sql, thread, {
      ...status, callerEnvironment: registeredEnv, summary: " Latest status ",
      ownerLine: " Ostrom shows current checkpoints. ", evidence, refId: " fixture-reference ",
      actor: "fixture-spoofed-actor", tokenId: "fixture-spoofed-token-id", token: fakeBearer,
    }, callerContext, "2026-12-21T12:00:00+01:00");
    assert.match(latest.id, /^chk_[0-9a-f]{12}$/);
    assert.deepEqual(latest, {
      id: latest.id, laneId: "active", laneSlug: "active", laneName: "Active fixture", kind: "status",
      summary: "Latest status", ownerLine: "Ostrom shows current checkpoints.", evidence, refId: "fixture-reference",
      actorThread: thread, createdAt: now,
    });

    const paused = await write(thread, { laneSlug: "paused", summary: "Paused status" });
    assert.equal(paused.laneId, "paused");
    const qualified = await write(`paused-env/${thread}`);
    assert.equal(qualified.laneId, "paused");
    assert.equal(qualified.actorThread, `paused-env/${thread}`);
    const legacy = await write("legacy-thread", { summary: "Legacy status" });
    assert.equal(legacy.laneId, "legacy");
    assert.deepEqual((await audits()).map(({ id, ...audit }) => audit), [latest, paused, qualified, legacy]
      .map(({ id }) => ({ ...expectedAudit, target_id: id, outcome: "succeeded", error_code: null })));
    assert.deepEqual(await history(), [older, ...[latest, paused, qualified, legacy].sort((a, b) => a.id.localeCompare(b.id))]
      .map(({ id, laneId, summary, actorThread, createdAt }) => ({
        id, lane_id: laneId, summary, actor_thread: actorThread, created_at: createdAt,
      })));

    const current = await readCurrentState(sql, asOf);
    assert.equal(current.currentCheckpointCount, 1);
    assert.deepEqual(current.lanes.flatMap(({ checkpoints }) => checkpoints), [latest]);
  });

  await t.test("rejects wrong owners and environments, ambiguous bare threads, and unowned lanes", async () => {
    const previous = await history();
    const previousAudits = await audits();
    await assert.rejects(write(`paused-env/${thread}`, {
      laneSlug: "active", id: fakeBearer, tokenId: fakeBearer, token: fakeBearer,
    }), {
      message: "callerThread does not match the owner of lane active",
    });
    await assert.rejects(write(thread, { laneSlug: "active", callerEnvironment: rosterEnv }), PlatformForbiddenError);
    await assert.rejects(write(`${registeredEnv}/${thread}`, { callerEnvironment: rosterEnv }), {
      message: "callerThread does not match the caller environment",
    });
    await assert.rejects(write("legacy-thread", { callerEnvironment: registeredEnv }), PlatformForbiddenError);
    await assert.rejects(write(), {
      message: "caller thread must identify exactly one owned lane",
    });
    await assert.rejects(write("unknown-thread"), PlatformForbiddenError);
    await assert.rejects(write(thread, { laneSlug: "unowned" }), {
      message: "lane unowned has no registered owner agent",
    });
    await assert.rejects(write(thread, { laneSlug: "missing" }), PlatformNotFoundError);
    assert.deepEqual(await history(), previous);
    assert.deepEqual((await audits()).slice(previousAudits.length).map(({ id, ...audit }) => audit),
      [...Array(7).fill("forbidden"), "not_found"].map((error_code) => ({
        ...expectedAudit, target_id: null, outcome: "failed", error_code,
      })));
  });

  await t.test("validates sender, slug, checkpoint fields, and timestamp before writing", async () => {
    const previous = await history();
    const previousAudits = await audits();
    const caller = `${registeredEnv}/${thread}`;
    await assert.rejects(addCheckpointAsOwner(sql, caller, { ...status, tokenId: fakeBearer }, {}, now), {
      message: "token ID is required",
    });
    await assert.rejects(write(` ${caller}`), PlatformValidationError);
    await assert.rejects(write(`${registeredEnv}/thread:delegated-task:fixture`), PlatformForbiddenError);
    const invalidInputs = [
      { laneSlug: "../active" }, { kind: "unknown" }, { kind: "shipped" }, { kind: "eta" },
      { summary: " " }, { summary: "Ready\n-- WB_MSG" }, { refId: "invalid reference" }, { evidence: [] },
    ];
    for (const invalid of invalidInputs) {
      await assert.rejects(write(caller, invalid), PlatformValidationError);
    }
    await assert.rejects(addCheckpointAsOwner(sql, caller, status, callerContext, "invalid"), PlatformValidationError);
    assert.deepEqual(await history(), previous);
    assert.deepEqual((await audits()).slice(previousAudits.length).map(({ error_code }) => error_code),
      ["invalid_request", "forbidden", ...invalidInputs.map(() => "invalid_request")]);
  });

  await t.test("rolls back a checkpoint and its success audit when the audit insert fails", async () => {
    const previous = await history();
    const previousAudits = await audits();
    await sql`CREATE FUNCTION ostrom.reject_fixture_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'forced audit failure';
      END;
    $$`;
    await sql`CREATE TRIGGER reject_fixture_audit AFTER INSERT ON ostrom.capability_write_audit
      FOR EACH ROW EXECUTE FUNCTION ostrom.reject_fixture_audit()`;
    try {
      await assert.rejects(write(`${registeredEnv}/${thread}`), { message: "forced audit failure" });
      await assert.rejects(write("unknown-thread"), PlatformForbiddenError);
      assert.deepEqual(await history(), previous);
      assert.deepEqual(await audits(), previousAudits);
    } finally {
      await sql`DROP TRIGGER reject_fixture_audit ON ostrom.capability_write_audit`;
      await sql`DROP FUNCTION ostrom.reject_fixture_audit()`;
    }
  });

  await t.test("the audit writer preserves identity attribution and drops malformed key IDs", async () => {
    const keyId = `ed25519-${"a".repeat(64)}`;
    const input = {
      capabilityId: "CAP-23", capabilityName: "checkpoint_add", interface: "http", actor: callerContext.tokenId,
      outcome: "failed", errorCode: "forbidden", identityStatus: "lane_mismatch", identityLaneId: "active",
    };
    await sql`SELECT setval(pg_get_serial_sequence('ostrom.capability_write_audit', 'id')::regclass, 9007199254740993, false)`;
    const retained = await recordCapabilityWriteAudit(sql, { ...input, identityKeyId: keyId }, now);
    assert.deepEqual(retained, { ...input, identityKeyId: keyId, id: "9007199254740993", occurredAt: now, targetId: null });
    const filtered = await recordCapabilityWriteAudit(sql, { ...input, identityKeyId: fakeBearer }, now);
    assert.equal(filtered.identityKeyId, null);
    assert.equal((await audits()).at(-1).identity_key_id, null);
  });
});
