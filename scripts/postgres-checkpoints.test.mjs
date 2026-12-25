import assert from "node:assert/strict";
import { once } from "node:events";
import { ServerResponse } from "node:http";
import { createServer } from "node:https";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import postgres from "postgres";

import { PlatformForbiddenError, PlatformNotFoundError, PlatformValidationError } from "../src/platform/errors.ts";
import { recordCapabilityWriteAudit } from "../src/platform/postgres/capability-audit.ts";
import { addCheckpointAsOwner } from "../src/platform/postgres/checkpoints.ts";
import { PilotConflictError } from "../src/platform/credential-pilot-receipts.ts";
import { generateEd25519Keypair } from "../src/platform/connector-protocol.ts";
import { callPilotHttps, pilotHttpsHandler } from "../src/platform/credential-pilot-https.ts";
import { pilotCertificate } from "../src/platform/credential-pilot-tls.fixture.ts";
import { appendPilotReceipt, findPilotReceipt, PostgresCredentialPilot } from "../src/platform/postgres/pilot-receipts.ts";
import { readCurrentState } from "../src/platform/postgres/current-state.ts";
import { PlatformStore } from "../src/platform/store.ts";
import { importFixtureSnapshot } from "./postgres-snapshot-fixture.mjs";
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
  await importFixtureSnapshot(sql, path);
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
    identity_assurance: null, derived_owner_thread: null, owner_generation: null,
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

  await t.test("pilot receipts survive replacement without updating the operational checkpoint history", async (t) => {
    const other = postgres(testDsn, { max: 1, connect_timeout: 5, onnotice: () => {} });
    t.after(() => other.end({ timeout: 5 }));
    const previous = await history();
    // This table exists only in the guarded disposable database above.
    await sql`CREATE TABLE ostrom.pilot_status_receipts (
      id text PRIMARY KEY, lane_id text NOT NULL REFERENCES ostrom.lane(id),
      summary text NOT NULL, owner_line text, created_at text NOT NULL, idempotency_key text NOT NULL,
      environment_id text NOT NULL, thread_id text NOT NULL, credential_id text NOT NULL, binding_id text NOT NULL,
      UNIQUE (lane_id, idempotency_key)
    )`;
    const enrollment = {
      laneId: "active", lane: "active", host, environmentId: rosterEnv, threadId: thread,
      credentialId: "first", bindingId: "original", generation: 0, isCurrent: () => true,
    };
    const input = { summary: "  Reports are ready. ", idempotencyKey: "op_42" };
    const append = (db, binding = enrollment, body = input) =>
      db.begin("ISOLATION LEVEL READ COMMITTED", tx => appendPilotReceipt(tx, binding, body));
    const lookup = binding => sql.begin(tx => findPilotReceipt(tx, binding, input.idempotencyKey));
    // The imported legacy owner's external reference disagrees with the roster.
    await assert.rejects(append(sql), PlatformForbiddenError);
    await sql`UPDATE ostrom.agent SET external_ref = ${rosterEnv + "/" + thread}, last_seen_at = ${now}
      WHERE id = (SELECT owner_agent_id FROM ostrom.lane WHERE id = 'active')`;
    await assert.rejects(append(sql, { ...enrollment, isCurrent: () => false }), PlatformForbiddenError);
    await assert.rejects(append(sql, enrollment, { ...input, summary: " " }), PlatformValidationError);
    assert.equal(await lookup(enrollment), null);

    const results = await Promise.all([append(sql), append(other)]);
    assert.deepEqual(results.map(r => r.replayed).sort(), [false, true]);
    const original = results.find(r => !r.replayed);
    assert.equal(original.summary, "Reports are ready.");
    assert.deepEqual(results.find(r => r.replayed), { ...original, replayed: true });
    await assert.rejects(append(sql, enrollment, { ...input, ownerLine: "Reports now open faster." }), PilotConflictError);
    await assert.rejects(append(sql, enrollment, { ...input, summary: "Changed" }), PilotConflictError);

    // A granted write holds both locks to commit, even on replay.
    await sql.begin(async tx => {
      assert.equal((await appendPilotReceipt(tx, enrollment, input)).replayed, true);
      await assert.rejects(other`SELECT id FROM ostrom.lane WHERE id = 'active' FOR UPDATE NOWAIT`, { code: "55P03" });
      await assert.rejects(other`SELECT id FROM ostrom.agent WHERE lane_id = 'active' FOR UPDATE NOWAIT`, { code: "55P03" });
    });
    // Reverse order. Refuse lock contention, then re-evaluate the committed state.
    await sql.begin(async tx => {
      await tx`UPDATE ostrom.lane SET status = 'paused' WHERE id = 'active'`;
      await assert.rejects(other.begin(async competing => {
        await competing`SET LOCAL lock_timeout = '250ms'`;
        await appendPilotReceipt(competing, enrollment, { ...input, idempotencyKey: "blocked" });
      }), { code: "55P03" });
    });
    await assert.rejects(append(sql), PlatformForbiddenError);
    assert.deepEqual(await lookup(enrollment), original);
    await sql`UPDATE ostrom.lane SET status = 'active', owner_thread_id = 'changed' WHERE id = 'active'`;
    await assert.rejects(lookup(enrollment), PlatformForbiddenError);
    await assert.rejects(append(sql), PlatformForbiddenError);
    await sql.begin(async tx => {
      await tx`UPDATE ostrom.lane SET owner_thread_id = ${thread} WHERE id = 'active'`;
      await tx`INSERT INTO ostrom.lane_owner_history (id, lane_id, host, env_id, thread_id, moved_at, moved_by, generation)
        VALUES ('return', 'active', ${host}, ${rosterEnv}, 'changed', ${now}, 'fixture', 2)`;
    });
    await assert.rejects(append(sql), PlatformForbiddenError);
    const replacement = { ...enrollment, credentialId: "second", bindingId: "replacement", generation: 2 };
    assert.deepEqual(await lookup(replacement), original);
    assert.deepEqual(await append(other, replacement, { ...input, summary: original.summary }),
      { ...original, replayed: true });
    assert.equal(original.original_author.credentialId, "first");
    const [count] = await sql`SELECT count(*)::int AS n FROM ostrom.pilot_status_receipts`;
    assert.equal(count.n, 1);
    await t.test("HTTPS preserves scope and recovered receipts with a PostgreSQL authority", async t => {
      await exerciseHttps(t, sql, other);
    });
    assert.deepEqual(await history(), previous);
  });
});

async function exerciseHttps(t, sql, other) {
  const tls = pilotCertificate(t);
  const pairs = new Map();
  const tenant = "fixture";
  const session = { host, environmentId: rosterEnv, threadId: thread };
  let pilot = new PostgresCredentialPilot(sql);
  let handler = pilotHttpsHandler(pilot, tenant, pairs);
  let drop = false;
  const server = createServer(tls, async (req, res) => {
    if (!drop) return handler(req, res);
    drop = false;
    await handler(req, new ServerResponse(req));
    req.socket.destroy();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    pilot.close();
  });

  async function enroll() {
    const enrollment = await pilot.enroll("active", session);
    const { privateKeyPem, publicKeySpki } = generateEd25519Keypair();
    const credentialId = enrollment.session.credential_id;
    pairs.set(credentialId, { tenant, host, credentialId, publicKeySpki, expiresAt: Date.now() + 120_000 });
    return { tenant, host, credentialId, privateKeyPem, laneId: enrollment.laneId, ca: tls.cert,
      port: server.address().port, bearer: enrollment.copyFixtureKey() };
  }

  await assert.rejects(pilot.enroll("active", { ...session, threadId: "unknown" }), PlatformForbiddenError);
  const client = await enroll();
  const initial = await callPilotHttps(client, "whoami", {});
  assert.equal(initial.endpoint, "https");
  assert.equal(initial.identity_assurance, "enrolled_key_only");
  assert.equal(initial.can_write, true);
  assert.equal((await callPilotHttps(client, "decision_create", {})).denial_reason, "scope_insufficient");
  const input = { ...status, idempotency_key: "https_operation" };
  const write = (client, overrides = {}) => callPilotHttps(client, "checkpoint_add", { ...input, ...overrides });
  assert.equal((await write(client, { lane: "unowned" })).denial_reason, "lane_mismatch");
  assert.equal((await write(client, { kind: "shipped" })).denial_reason, "scope_insufficient");
  assert.equal((await write(client, { actor_thread: "other" })).denial_reason, "identity_override_denied");
  assert.equal((await write({ ...client, tenant: "elsewhere" })).exitCode, 3);

  drop = true;
  const lost = await write(client);
  assert.equal(lost.write_state, "unknown");
  pilot.close();
  pilot = new PostgresCredentialPilot(sql);
  handler = pilotHttpsHandler(pilot, tenant, pairs);
  const next = await enroll();
  assert.equal((await write(client)).denial_reason, "enrollment_inactive");
  const lookup = lost.reconcile_action;
  const recovered = await callPilotHttps(next, lookup.tool, lookup.args);
  assert.equal(recovered.checkpoints.length, 1);
  const [receipt] = recovered.checkpoints;
  assert.equal(receipt.original_author.credentialId, initial.credential_id);
  assert.equal((await write(next)).replayed, true);
  assert.equal((await write(next, { summary: "Changed" })).exitCode, 6);
  assert.deepEqual((await callPilotHttps(next, "checkpoint_show", { id: receipt.checkpoint_id })).checkpoint, receipt);
  assert.deepEqual((await callPilotHttps(next, "lane_checkin", {})).latest_status, receipt);
  await sql`UPDATE ostrom.lane SET status = 'paused' WHERE id = 'active'`;
  assert.equal((await write(next)).denial_reason, "lane_paused");
  assert.equal((await callPilotHttps(next, "whoami", {})).can_write, false);
  await sql`UPDATE ostrom.lane SET status = 'active' WHERE id = 'active'`;

  // Hold the pool's sole connection until the HTTP client receives a definite
  // refusal. A queued BEGIN can still start once this transaction releases it.
  await sql.begin(async tx => {
    await tx`SELECT 1`;
    const queued = await write(next, { idempotency_key: "queued" });
    assert.equal(queued.exitCode, 4);
    assert.equal(queued.write_state, "not_written");
  });
  assert.deepEqual((await callPilotHttps(next, "checkpoint_list", { idempotency_key: "queued" })).checkpoints, []);

  await sql`CREATE FUNCTION ostrom.delay_pilot_insert() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM pg_sleep(6);
      RETURN NEW;
    END;
  $$`;
  await sql`CREATE TRIGGER slow_pilot BEFORE INSERT ON ostrom.pilot_status_receipts
    FOR EACH ROW WHEN (NEW.idempotency_key = 'slow') EXECUTE FUNCTION ostrom.delay_pilot_insert()`;
  const slow = await write(next, { idempotency_key: "slow" });
  assert.equal(slow.exitCode, 4);
  assert.equal(slow.write_state, "not_written");

  const [{ pid }] = await sql`SELECT pg_backend_pid() AS pid`;
  const binding = (await callPilotHttps(next, "whoami", {})).binding_id;
  let pending;
  await other.begin(async tx => {
    await tx`SELECT id FROM ostrom.lane WHERE id = 'active' FOR UPDATE`;
    const busy = await write(next, { idempotency_key: "busy" });
    assert.equal(busy.error_code, "storage_busy");
    assert.equal(busy.write_state, "not_written");
    pending = write(next, { idempotency_key: "revoked" });
    // The fixture owns both single-connection pools. Revoke only after this
    // transaction is observed blocking the actual HTTPS request.
    const deadline = Date.now() + 2000;
    for (;;) {
      const [row] = await tx`SELECT pg_backend_pid() = ANY(pg_blocking_pids(${pid}::int)) AS blocked`;
      if (row.blocked) break;
      assert.ok(Date.now() < deadline, "HTTPS writer did not wait for the lane lock");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    pilot.revoke(binding);
  });
  assert.equal((await pending).denial_reason, "enrollment_inactive");
  const transient = await enroll();
  await sql`UPDATE ostrom.agent SET status = 'offline' WHERE lane_id = 'active'`;
  assert.equal((await write(transient)).denial_reason, "enrollment_inactive");
  await sql`UPDATE ostrom.agent SET status = 'idle' WHERE lane_id = 'active'`;
  assert.equal((await write(transient)).denial_reason, "enrollment_inactive");
  assert.equal((await write(await enroll())).replayed, true);
  const [row] = await sql`SELECT count(*)::int AS n FROM ostrom.pilot_status_receipts
    WHERE idempotency_key IN ('busy', 'revoked', 'queued', 'slow')`;
  assert.equal(row.n, 0);
}
