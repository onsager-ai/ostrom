import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import postgres from "postgres";

import { createServerWritePolicyConfig, verifyDecisionOwner } from "../src/platform/m4-write-policy.ts";
import { readCurrentState } from "../src/platform/postgres/current-state.ts";
import { ackLaneInboxMessage, enqueueLaneInboxMessage } from "../src/platform/postgres/inbox.ts";
import { leaseNextLaneInboxMessage, recordLaneInboxQueuedReceipt } from "../src/platform/postgres/inbox-leases.ts";
import { readReadiness } from "../src/platform/postgres/readiness.ts";
import { readHeldT3Work } from "../src/platform/postgres/t3.ts";
import { PlatformStore, t3AgentId } from "../src/platform/store.ts";
import { hash, secret } from "../src/platform/postgres/oauth-protocol.ts";
import { createPostgresStatusOAuth } from "../src/platform/postgres/oauth.ts";
import { postgresOwnerLogStore } from "../src/platform/postgres/owner-log.ts";
import { openStatusOAuthState } from "../src/platform/status-mcp-oauth.ts";
import { importPostgresOAuth } from "./import-postgres-oauth.mjs";
import { importPostgresShadow } from "./import-postgres-shadow.mjs";
import { migratePostgresOwnerLog } from "./migrate-postgres-owner-log.mjs";
import { writeFixtureManifest } from "./postgres-snapshot-fixture.mjs";
import { readManifest } from "./postgres-snapshot.mjs";
import { migratePostgresCurrentState } from "./migrate-postgres-inbox.mjs";
import { grantPostgresReaderService } from "./postgres-service-grants.mjs";
import { writeBoundGoal } from "../src/platform/postgres/goals.ts";

const fixtureTime = "2026-12-21T11:00:00.000Z";
const asOf = new Date("2026-12-21T12:00:00.000Z");
const inboxRequest = { callerEnvironment: "fixture-env", callerThread: "fixture-thread",
  to: "fixture-target", kind: "work_request", body: "Synthetic inbox message",
  clientRequestId: "fixture-restore", nowMs: Date.parse(fixtureTime) };
const lease = { leaseOwner: "fixture-router", leaseTtlMs: 60_000, pausedLaneSlugs: [], maxAttempts: 5, now: fixtureTime };
const fixtureUser = "ostrom_test";
const readerPassword = "ostrom-restore-fixture";
const pgOptions = ["--host=/var/run/postgresql", `--username=${fixtureUser}`, "--no-password"];

function docker(operation, args, input) {
  const result = spawnSync("docker", args, { input, timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024 });
  // The archive and subprocess diagnostics stay out of the test log.
  assert(!result.error, `${operation} failed (${result.error?.code})`);
  assert.equal(result.status, 0, `${operation} failed (${result.signal ?? "exit status"})`);
  return result.stdout;
}

const origin = "https://status.example.test";
const entryId = "ol_0123456789abcdef01234567";

function createOAuthSnapshot(dir) {
  const key = secret();
  const active = secret();
  const revoked = secret();
  const db = openStatusOAuthState(dir);
  try {
    db.prepare("INSERT INTO signing_key VALUES (1, ?)").run(key);
    const insert = db.prepare("INSERT INTO token VALUES (?, ?, 'status:read', ?)");
    for (const token of [active, revoked]) insert.run(hash(token), origin + "/mcp", Date.now() + 3_600_000);
  } finally {
    db.close();
  }
  return { key, active, revoked };
}

function createSnapshot(path) {
  let decisionId;
  const store = PlatformStore.open(path, { now: () => fixtureTime });
  const actor = { sub: "fixture-owner", email: "fixture-owner@example.test" };
  const owner = verifyDecisionOwner(actor, createServerWritePolicyConfig({ ownerSub: actor.sub, ownerEmails: [actor.email] }));
  const endpoint = { ownerHost: "fixture-host", ownerEnvId: "fixture-env" };
  try {
    const hostId = endpoint.ownerHost;
    store.upsertT3HostState({ hostId, label: "Fixture", mcpUrl: "https://fixture.example/mcp",
      originNamespace: null, environmentId: endpoint.ownerEnvId, connectionState: "connected",
      lastReconciledAt: fixtureTime, partialCoverage: true });
    store.setT3Cursor(hostId, "thread.run_settled", "saved-position");
    store.recordT3Wait({ hostId, threadId: "worker-thread", requestId: "pending", kind: "user_input",
      questions: [{ question: "Synthetic request" }], occurredAt: fixtureTime });
    store.resolveT3Wait({ hostId, threadId: "worker-thread", requestId: "finished", kind: "approval",
      occurredAt: fixtureTime }, "answered");
    store.recordT3PrWake({ hostId, threadId: "worker-thread", prHost: "forge.example", repository: "org/repo",
      number: 7, outcome: "check", summary: "Synthetic watch", occurredAt: fixtureTime, watchEnded: false });
    const lane = store.createLane({ ...endpoint, slug: "fixture-lane", name: "Synthetic restore lane",
      ownerThreadId: "previous-thread", group: "background" }, owner);
    store.moveLane(lane.slug, { to: "t3:fixture-host/fixture-env/fixture-thread" }, owner);
    store.createLane({ ...endpoint, slug: "fixture-target", name: "Synthetic inbox target",
      ownerThreadId: "target-thread", group: "background" }, owner);
    const { message } = store.enqueueLaneInboxMessage(inboxRequest);
    assert.equal(store.leaseNextLaneInboxMessage(lease)?.id, message.id);
    store.recordLaneInboxQueuedReceipt({ id: message.id, leaseOwner: lease.leaseOwner, receiptId: "accepted-before-import" });

    const agent = store.upsertAgent({ id: t3AgentId(hostId, endpoint.ownerEnvId, "worker-thread"),
      laneId: lane.id, role: "worker", connectorKind: "t3",
      hostId: endpoint.ownerHost, externalRef: "fixture-env/worker-thread", label: "Synthetic worker", status: "idle" });
    const run = { agentId: agent.id, connectorKind: "t3", hostId: endpoint.ownerHost };
    store.upsertRun({ ...run, id: "active-run", externalRunRef: "active-ref", status: "waiting_input",
      waitingDetail: { source: "synthetic" } });
    store.upsertRun({ ...run, id: "completed-run", externalRunRef: "completed-ref", status: "completed",
      completedAt: fixtureTime });
    const checkpoint = store.addCheckpointAsOwner("fixture-thread", { kind: "status", summary: "Synthetic checkpoint" });
    store.recordCapabilityWriteAudit({
      capabilityId: "CAP-23", capabilityName: "checkpoint_add", interface: "http",
      actor: "fixture-client", targetId: checkpoint.id, outcome: "succeeded", identityLaneId: lane.id,
    });
    store.recordPolicyEvent({ laneId: lane.id, ruleCode: "two_failure_stop", summary: "Synthetic policy alert" });

    const { goal } = store.setGoalAsOwner(lane.slug, "fixture-thread", {
      statement: "Synthetic follow-up", metricName: "count", metricTarget: 1.5,
    });
    const decision = store.createDecision({ laneId: lane.id, title: "Synthetic decision", authority: "owner",
      category: "direction", urgency: "digest", recommendation: "Proceed", requestedBy: "fixture-manager",
      followUpGoalId: goal.id });
    decisionId = decision.id;
    const { confirmationToken } = store.issueOwnerDecisionChallenge(decision.id, "approve", owner);
    store.recordOwnerDecision(decision.id, "approve", owner, confirmationToken, null, "https://fixture.example.test");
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
  return { decisionId, owner };
}

function connect(url) {
  return postgres(url.href, { max: 1, connect_timeout: 5, debug: false, onnotice: () => {} });
}

function connectAs(url, role) {
  const readerUrl = new URL(url);
  readerUrl.username = role;
  readerUrl.password = readerPassword;
  return connect(readerUrl);
}

async function readAsReader(url, role) {
  const reader = connectAs(url, role);
  try {
    await assert.rejects(reader`SELECT 1 FROM ostrom_status_oauth.token`, { code: "42501" });
    await assert.rejects(reader`SELECT 1 FROM ostrom_owner_log.owner_log_decision_links`, { code: "42501" });
    await assert.rejects(reader`SELECT id FROM ostrom.capability_write_audit LIMIT 1`, { code: "42501" });
    await assert.rejects(reader`SELECT id FROM ostrom.goal_audit_log LIMIT 1`, { code: "42501" });
    for (const table of ["t3_host_state", "t3_cursor", "t3_pending_wait", "t3_thread_pr"]) {
      await assert.rejects(reader`SELECT * FROM ostrom.${reader(table)} LIMIT 1`, { code: "42501" });
    }
    return { state: await readCurrentState(reader, asOf), ready: await readReadiness(reader) };
  } finally {
    await reader.end({ timeout: 5 });
  }
}

async function tableNames(sql) {
  const rows = await sql`SELECT tablename FROM pg_catalog.pg_tables
    WHERE schemaname = 'ostrom' ORDER BY tablename COLLATE "C"`;
  return rows.map(({ tablename }) => tablename);
}

async function tableContents(sql, name) {
  // Compare complete rows as text to preserve bigint precision and JSON stored as text.
  const [snapshot] = await sql`SELECT count(*)::int AS count, array_agg(body ORDER BY body COLLATE "C") AS rows
    FROM (SELECT row_to_json(entry)::text AS body FROM ostrom.${sql(name)} AS entry) AS contents`;
  return snapshot;
}

async function sequencePositions(sql) {
  const sequences = await sql`SELECT sequencename FROM pg_catalog.pg_sequences
    WHERE schemaname = 'ostrom' ORDER BY sequencename COLLATE "C"`;
  const positions = [];
  for (const { sequencename } of sequences) {
    const [position] = await sql`SELECT last_value::text, is_called FROM ostrom.${sql(sequencename)}`;
    positions.push({ sequencename, ...position });
  }
  return positions;
}

test("PostgreSQL custom archive restores all application data and reader access", async (t) => {
  assert(process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted",
    "The restore test requires a GitHub-hosted Actions runner");
  const dsn = process.env.TEST_DATABASE_URL ?? "";
  const url = URL.canParse(dsn) ? new URL(dsn) : null;
  assert(url && ["postgres:", "postgresql:"].includes(url.protocol) &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && url.pathname === "/ostrom_test" &&
    !url.search && !url.hash && url.username === fixtureUser && url.password === fixtureUser,
    "TEST_DATABASE_URL must point to the disposable localhost ostrom_test fixture");
  const service = process.env.RESTORE_POSTGRES_ID ?? "";
  assert(/^[a-f0-9]{64}$/.test(service), "RESTORE_POSTGRES_ID must identify the CI PostgreSQL service");
  const image = docker("Inspect PostgreSQL service", ["inspect", "--type=container", "--format", "{{.Config.Image}}", service]);
  assert(image.toString().trim() === "postgres:16-bookworm", "The restore test requires postgres:16-bookworm");

  const suffix = randomUUID().replaceAll("-", "");
  const restoreDb = `ostrom_restore_${suffix}`;
  const readerRole = `ostrom_reader_${suffix}`;
  const serviceRole = `ostrom_service_${suffix}`;
  const oauthRole = `ostrom_oauth_${suffix}`;
  const logRole = `ostrom_log_${suffix}`;
  const sql = connect(url);
  let ownsRoles = false;
  let ownsOAuth = false;
  let ownsLog = false;
  let ownsShadow = false;
  let ownsSchema = false;
  let ownsReader = false;
  let ownsService = false;
  t.after(async () => {
    try {
      await sql.begin(async (tx) => {
        if (ownsOAuth) await tx`DROP SCHEMA ostrom_status_oauth CASCADE`;
        if (ownsLog) await tx`DROP SCHEMA ostrom_owner_log CASCADE`;
        if (ownsShadow) await tx`DROP SCHEMA ostrom_shadow CASCADE`;
        if (ownsSchema) await tx`DROP SCHEMA ostrom CASCADE`;
        if (ownsService) await tx`DROP ROLE ${tx(serviceRole)}`;
        if (ownsReader) await tx`DROP ROLE ${tx(readerRole)}`;
        if (ownsRoles) await tx`DROP ROLE ${tx(oauthRole)}, ${tx(logRole)}`;
      });
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  const [source] = await sql`SELECT current_database() AS name, system_identifier::text AS cluster,
    current_setting('server_version_num')::int / 10000 AS version,
    to_regnamespace('ostrom') IS NULL AND to_regnamespace('ostrom_shadow') IS NULL
      AND to_regnamespace('ostrom_status_oauth') IS NULL AND to_regnamespace('ostrom_owner_log') IS NULL AS schemas_absent
    FROM pg_catalog.pg_control_system()`;
  assert.equal(source.name, "ostrom_test");
  assert.equal(source.version, 16);
  assert(source.schemas_absent, "A test schema already exists");
  const cluster = docker("Identify PostgreSQL service", ["exec", service, "psql", ...pgOptions,
    "--dbname=ostrom_test", "--no-psqlrc", "--tuples-only", "--no-align",
    "--command=SELECT system_identifier FROM pg_catalog.pg_control_system()"]);
  assert(cluster.toString().trim() === source.cluster, "The localhost fixture must be the Docker service database");

  const dir = mkdtempSync(join(tmpdir(), "ostrom-postgres-restore-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "snapshot.sqlite");
  const { owner, decisionId } = createSnapshot(path);
  const { key, active, revoked } = createOAuthSnapshot(dir);
  const oauthPath = join(dir, "oauth.sqlite");
  const manifest = writeFixtureManifest(path, oauthPath);
  await importPostgresShadow(sql, path, { manifest });
  ownsShadow = true;
  await migratePostgresCurrentState(sql);
  ownsSchema = true;
  await sql.begin(async (tx) => {
    for (const role of [logRole, oauthRole]) await tx`CREATE ROLE ${tx(role)} LOGIN PASSWORD 'ostrom-restore-fixture'`;
  });
  ownsRoles = true;
  await migratePostgresOwnerLog(sql, readManifest(manifest)["platform-db"].sha256, logRole);
  ownsLog = true;
  await importPostgresOAuth(sql, oauthPath, { manifest, runtimeRole: oauthRole });
  ownsOAuth = true;
  await sql`DROP SCHEMA ostrom_shadow CASCADE`;
  ownsShadow = false;

  // Only changes committed after import can distinguish this backup from the original SQLite inputs.
  const oauth = await createPostgresStatusOAuth(sql, origin);
  assert(await oauth.authenticate("Bearer " + revoked));
  await oauth.revoke(new URLSearchParams({ token: revoked }));
  await postgresOwnerLogStore(sql, owner).linkOwnerLogDecision(entryId, decisionId);
  const accepted = { ...inboxRequest, clientRequestId: "acked-after-import" };
  const { message } = await enqueueLaneInboxMessage(sql, accepted);
  const delivery = await leaseNextLaneInboxMessage(sql, lease);
  assert.equal(delivery?.id, message.id);
  await ackLaneInboxMessage(sql, message.id, "fixture-env", "target-thread", fixtureTime);
  assert(await recordLaneInboxQueuedReceipt(sql, { id: message.id, leaseOwner: lease.leaseOwner,
    leasedAt: delivery.leasedAt, receiptId: "accepted-after-import" }, fixtureTime));

  // Import requires a drained SQLite source. Only create an outstanding lease on the PostgreSQL side.
  const pending = await enqueueLaneInboxMessage(sql, { ...inboxRequest, clientRequestId: "pending-at-backup" });
  const original = await leaseNextLaneInboxMessage(sql, lease);
  assert.equal(original?.id, pending.message.id);
  assert.equal(original.attempts, 1);

  // Exercise absolute sequence position and the next-value flag independently of the stored rows.
  await sql`SELECT setval(pg_get_serial_sequence('ostrom.lane_inbox', 'inbox_order')::regclass, 41, false)`;
  await sql.begin(async (tx) => {
    await tx`CREATE ROLE ${tx(readerRole)} LOGIN PASSWORD 'ostrom-restore-fixture'`;
    await tx`CREATE ROLE ${tx(serviceRole)} LOGIN PASSWORD 'ostrom-restore-fixture'`;
    await tx`GRANT USAGE ON SCHEMA ostrom TO ${tx(readerRole)}`;
    await tx`GRANT SELECT ON ostrom.platform_schema_version, ostrom.lane, ostrom.agent, ostrom.run,
      ostrom.lane_checkpoints, ostrom.decision_read, ostrom.policy_event TO ${tx(readerRole)}`;
  });
  ownsReader = true;
  ownsService = true;
  await grantPostgresReaderService(sql, serviceRole, readerRole);

  const serviceDb = connectAs(url, serviceRole);
  try {
    assert.deepEqual(await readReadiness(serviceDb, "service"), await readReadiness(sql, "service"));
    const beforeBackupWrite = await writeBoundGoal(serviceDb, { id: "fixture-service-token", lane: "fixture-lane" },
      "fixture-lane", async () => ({ action: "set", callerThread: "fixture-thread", weekStart: "2026-12-21",
        statement: "Synthetic bound goal before backup", metricName: "restore checks", metricTarget: 3,
        metricCurrent: 1, metricUnit: "checks", weeklyPlan: ["Bound write", "Restore safely"] }), fixtureTime);
    assert.equal(beforeBackupWrite.goal.statement, "Synthetic bound goal before backup");
    assert.equal(beforeBackupWrite.audit.action, "set");
  } finally {
    await serviceDb.end({ timeout: 5 });
  }

  const host = { hostId: "fixture-host", environmentId: "fixture-env" };
  const work = await readHeldT3Work(sql, host);
  assert.deepEqual(work.roster, new Set(["fixture-thread", "target-thread"]));
  assert.deepEqual(work.open, new Map([["worker-thread", new Set(["active-ref"])]]));
  const expected = await readAsReader(url, readerRole);
  assert.equal(expected.state.activeRunCount, 1);
  assert.equal(expected.state.currentCheckpointCount, 1);
  assert.equal(expected.state.effectiveDecisionCount, 1);
  assert.equal(expected.ready.openAlerts, 1);
  const tables = await tableNames(sql);
  assert.equal(tables.length, 26); // 25 application tables plus the manifest binding
  const sourceContents = new Map();
  for (const table of tables) {
    const snapshot = await tableContents(sql, table);
    assert(snapshot.count > 0, `The source fixture is missing rows in ${table}`);
    sourceContents.set(table, snapshot);
  }
  const sequences = await sequencePositions(sql);
  assert.equal(sequences.length, 6);

  const archive = docker("Dump application schema", ["exec", service, "pg_dump", ...pgOptions,
    "--dbname=ostrom_test", "--schema=ostrom", "--schema=ostrom_owner_log", "--schema=ostrom_status_oauth",
    "--strict-names", "-Fc"]);
  assert(archive.length > 0, "The PostgreSQL archive is empty");

  await sql`CREATE DATABASE ${sql(restoreDb)} TEMPLATE template0`;
  let restored;
  try {
    docker("Restore application schema", ["exec", "-i", service, "pg_restore", ...pgOptions,
      `--dbname=${restoreDb}`, "--exit-on-error", "--single-transaction"], archive);
    const restoreUrl = new URL(url);
    restoreUrl.pathname = `/${restoreDb}`;
    restored = connect(restoreUrl);
    const [target] = await restored`SELECT current_database() AS name,
      to_regnamespace('ostrom_shadow') IS NULL AS shadow_absent`;
    assert.equal(target.name, restoreDb);
    assert(target.shadow_absent, "The archive restored an unexpected ostrom_shadow schema");

    assert.deepEqual(await tableNames(restored), tables, "Application tables differ after restore");
    for (const [table, before] of sourceContents) {
      const after = await tableContents(restored, table);
      assert.equal(after.count, before.count, `Row count differs in ${table}`);
      assert(isDeepStrictEqual(after.rows, before.rows), `Row content differs in ${table}`);
    }
    assert.deepEqual(await readHeldT3Work(restored, host), work);
    assert.deepEqual(await sequencePositions(restored), sequences, "Sequence positions differ after restore");
    assert(isDeepStrictEqual(await readAsReader(restoreUrl, readerRole), expected),
      "Application current state or reader readiness differs after restore");

    const restoredService = connectAs(restoreUrl, serviceRole);
    const restoredReader = connectAs(restoreUrl, readerRole);
    try {
      assert.deepEqual(await readReadiness(restoredService, "service"), await readReadiness(sql, "service"));
      await assert.rejects(restoredService`SELECT 1 FROM ostrom_status_oauth.token`, { code: "42501" });
      await assert.rejects(restoredService`SELECT 1 FROM ostrom_owner_log.owner_log_decision_links`, { code: "42501" });
      await assert.rejects(restoredReader`UPDATE ostrom.goal SET statement = 'reader write'`, { code: "42501" });
      await assert.rejects(restoredReader`INSERT INTO ostrom.goal (id) VALUES ('reader-write')`, { code: "42501" });
      const beforeAudit = await restored`SELECT id::text AS id, action, caller_thread FROM ostrom.goal_audit_log
        WHERE caller_thread = 'fixture-thread' ORDER BY id`;
      assert.deepEqual([...beforeAudit], [
        { id: "1", action: "set", caller_thread: "fixture-thread" },
        { id: "2", action: "set", caller_thread: "fixture-thread" },
      ]);
      const afterRestoreWrite = await writeBoundGoal(restoredService,
        { id: "fixture-service-token", lane: "fixture-lane" }, "fixture-lane",
        async () => ({ action: "set", callerThread: "fixture-thread", weekStart: "2026-12-21",
          statement: "Synthetic bound goal after restore", metricName: "restore checks", metricTarget: 4,
          metricCurrent: 2, metricUnit: "checks", weeklyPlan: ["Bound write", "Restore safely"] }),
        "2026-12-21T12:00:00.000Z");
      assert.equal(afterRestoreWrite.audit.id, 3);
      assert.equal(afterRestoreWrite.goal.statement, "Synthetic bound goal after restore");
      const audits = await restored`SELECT id::text AS id, action, caller_thread FROM ostrom.goal_audit_log
        WHERE caller_thread = 'fixture-thread' ORDER BY id`;
      assert.deepEqual([...audits], [
        { id: "1", action: "set", caller_thread: "fixture-thread" },
        { id: "2", action: "set", caller_thread: "fixture-thread" },
        { id: "3", action: "set", caller_thread: "fixture-thread" },
      ]);
    } finally {
      await Promise.all([restoredService.end({ timeout: 5 }), restoredReader.end({ timeout: 5 })]);
    }

    await t.test("restored service logins preserve owner audit and OAuth revocation in isolation", async () => {
      const logDb = connectAs(restoreUrl, logRole);
      const oauthDb = connectAs(restoreUrl, oauthRole);
      try {
        const [signing] = await oauthDb`SELECT key FROM ostrom_status_oauth.signing_key WHERE id = 1`;
        assert(signing?.key === key, "OAuth signing key changed after restore");
        const sessions = await createPostgresStatusOAuth(oauthDb, origin);
        assert(await sessions.authenticate("Bearer " + active));
        assert.equal(await sessions.authenticate("Bearer " + revoked), undefined);
        await assert.rejects(oauthDb`SELECT 1 FROM ostrom_owner_log.owner_log_decision_links`, { code: "42501" });
        await assert.rejects(logDb`SELECT 1 FROM ostrom_status_oauth.signing_key`, { code: "42501" });
        const log = postgresOwnerLogStore(logDb, owner);
        const links = await log.listOwnerLogLinksForEntries([entryId]);
        assert.deepEqual(links.map(link => link.decisionId), [decisionId]);
        await log.linkOwnerLogDecision(entryId, decisionId);
        const audit = await restored`SELECT action, outcome, decision_id FROM ostrom_owner_log.owner_log_audit
          WHERE entry_id = ${entryId}`;
        assert.deepEqual([...audit], [{ action: "link", outcome: "succeeded", decision_id: decisionId }]);
        await assert.rejects(restored`DELETE FROM ostrom_owner_log.owner_log_audit`, { code: "55000" });
      } finally {
        await Promise.all([logDb.end({ timeout: 5 }), oauthDb.end({ timeout: 5 })]);
      }
    });

    await t.test("restore retains receipts and only reclaims expired work", async () => {
      assert.equal(await leaseNextLaneInboxMessage(restored, lease), null);
      const retry = await enqueueLaneInboxMessage(restored, { ...inboxRequest, nowMs: asOf.getTime() });
      assert.equal(retry.deduplicated, true);
      assert.equal(retry.message.t3ReceiptId, "accepted-before-import");
      assert.equal(retry.message.queuedAtT3, fixtureTime);

      const now = asOf.toISOString();
      const duplicate = await enqueueLaneInboxMessage(restored, { ...accepted, nowMs: asOf.getTime() });
      assert.equal(duplicate.deduplicated, true);
      assert.equal(duplicate.message.id, message.id);
      assert.equal(duplicate.message.status, "acked");
      assert.equal(duplicate.message.ackedAt, fixtureTime);
      assert.equal(duplicate.message.t3ReceiptId, "accepted-after-import");
      const reclaimed = await leaseNextLaneInboxMessage(restored, { ...lease, now });
      assert.equal(reclaimed?.id, original.id);
      assert.equal(reclaimed.attempts, 2);
      const receipt = { id: original.id, leaseOwner: original.leaseOwner, receiptId: "accepted-after-restore" };
      assert.equal(await recordLaneInboxQueuedReceipt(restored, { ...receipt, leasedAt: original.leasedAt }, now), false);
      assert.equal(await recordLaneInboxQueuedReceipt(restored, { ...receipt, leasedAt: reclaimed.leasedAt }, now), true);
      assert.equal(await leaseNextLaneInboxMessage(restored, { ...lease, now }), null);

      const fresh = await enqueueLaneInboxMessage(restored, { ...inboxRequest, clientRequestId: "after-restore",
        nowMs: asOf.getTime() });
      assert.equal(fresh.message.wbMsgId, "fixture-lane:4");
      const [row] = await restored`SELECT inbox_order::int AS position FROM ostrom.lane_inbox WHERE id = ${fresh.message.id}`;
      assert.equal(row.position, 41);
      assert.equal((await leaseNextLaneInboxMessage(restored, { ...lease, now }))?.id, fresh.message.id);
    });
  } finally {
    try {
      await restored?.end({ timeout: 5 });
    } finally {
      await sql`DROP DATABASE ${sql(restoreDb)}`;
    }
  }
});
