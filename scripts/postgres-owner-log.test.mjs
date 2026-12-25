import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import postgres from "postgres";

import { startPlatformDashboard } from "../src/platform/dashboard.ts";
import { fixtureAccess } from "../src/platform/m4-adapter.fixture.ts";
import { createServerWritePolicyConfig, verifyDecisionOwner } from "../src/platform/m4-write-policy.ts";
import { latestPlatformSchemaVersion } from "../src/platform/migrations.ts";
import { createOwnerLogHandler } from "../src/platform/owner-log-api.ts";
import { postgresOwnerLogStore } from "../src/platform/postgres/owner-log.ts";
import { PlatformStore } from "../src/platform/store.ts";
import { importPostgresShadow } from "./import-postgres-shadow.mjs";
import { migratePostgresCurrentState } from "./migrate-postgres-inbox.mjs";
import { migratePostgresOwnerLog } from "./migrate-postgres-owner-log.mjs";

const testDsn = process.env.TEST_DATABASE_URL;
const time = "2026-12-25T08:00:00.000Z";
const entryId = "ol_0123456789abcdef01234567";
const otherEntry = "ol_000000000000000000000000";
const entries = "/v1/owner-log/entries";
const detail = `${entries}/${entryId}`;
const privacy = `${detail}/privacy`;

function createSnapshot(directory) {
  const path = join(directory, "platform.sqlite");
  const store = PlatformStore.open(path, { now: () => time });
  let decisionId;
  try {
    decisionId = store.createDecision({ authority: "owner", category: "direction", urgency: "digest",
      title: "Synthetic decision", recommendation: "Synthetic recommendation", requestedBy: "fixture" }).id;
    store.linkOwnerLogDecision(entryId, decisionId);
  } finally {
    store.close();
  }
  const db = new DatabaseSync(path);
  try { db.exec("PRAGMA journal_mode = DELETE"); } finally { db.close(); }
  chmodSync(path, 0o600);
  const bytes = readFileSync(path);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const manifest = join(directory, "manifest.json");
  const auxiliary = { bytes: 2, sha256: createHash("sha256").update("{}").digest("hex") };
  writeFileSync(manifest, JSON.stringify({ format: 2, platformSchemaVersion: latestPlatformSchemaVersion, files: {
    "platform-db": { bytes: bytes.length, sha256 }, "oauth-db": auxiliary, "tokens-file": auxiliary,
  } }), { mode: 0o600 });
  return { path, sha256, manifest, decisionId };
}

test("owner-log PostgreSQL migration and verified dashboard custody", {
  skip: !testDsn && "TEST_DATABASE_URL is required for the disposable PostgreSQL fixture",
}, async (t) => {
  const url = new URL(testDsn);
  assert(["postgres:", "postgresql:"].includes(url.protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    url.pathname === "/ostrom_test" && !url.search && !url.hash,
    "TEST_DATABASE_URL must point to a disposable localhost database named ostrom_test");
  const directory = mkdtempSync(join(tmpdir(), "ostrom-postgres-owner-log-"));
  const options = { max: 1, connect_timeout: 5, onnotice: () => {} };
  const sql = postgres(testDsn, options);
  const dashboardSql = postgres(testDsn, options);
  const concurrentSql = postgres(testDsn, options);
  const role = `ownerlog_${randomUUID().replaceAll("-", "")}`;
  let imported = false;
  let migrated = false;
  let ownerLogMigrated = false;
  let roleCreated = false;
  t.after(async () => {
    try {
      await Promise.all([dashboardSql.end({ timeout: 5 }), concurrentSql.end({ timeout: 5 })]);
      if (ownerLogMigrated) await sql`DROP SCHEMA ostrom_owner_log CASCADE`;
      if (migrated) await sql`DROP SCHEMA ostrom CASCADE`;
      if (imported) await sql`DROP SCHEMA ostrom_shadow CASCADE`;
      if (roleCreated) await sql`DROP ROLE ${sql(role)}`;
    } finally {
      await sql.end({ timeout: 5 });
      rmSync(directory, { recursive: true, force: true });
    }
  });

  const [database] = await sql`SELECT current_database() AS name,
    current_setting('server_version_num')::int / 10000 AS version,
    to_regnamespace('ostrom') IS NULL AND to_regnamespace('ostrom_shadow') IS NULL
      AND to_regnamespace('ostrom_owner_log') IS NULL AS clean`;
  assert.deepEqual(database, { name: "ostrom_test", version: 16, clean: true });
  const { path, sha256, manifest, decisionId } = createSnapshot(directory);
  await importPostgresShadow(sql, path, { manifest });
  imported = true;
  await migratePostgresCurrentState(sql);
  migrated = true;
  await assert.rejects(migratePostgresOwnerLog(sql, "0".repeat(64), role), /same verified snapshot/);
  await sql`UPDATE ostrom_shadow.owner_log_decision_links SET decision_id = 'orphaned-fixture'`;
  await assert.rejects(migratePostgresOwnerLog(sql, sha256, role), /copying and verifying decision links/);
  const [rollback] = await sql`SELECT to_regnamespace('ostrom_owner_log') IS NULL AS clean`;
  assert.equal(rollback.clean, true);
  await sql`UPDATE ostrom_shadow.owner_log_decision_links SET decision_id = ${decisionId}`;
  await sql`CREATE ROLE ${sql(role)} NOLOGIN`;
  roleCreated = true;
  await assert.rejects(migratePostgresOwnerLog(sql, sha256, role), /separate, unprivileged login/);
  await sql`ALTER ROLE ${sql(role)} LOGIN`;
  await sql`GRANT USAGE ON SCHEMA ostrom TO ${sql(role)}`;
  await assert.rejects(migratePostgresOwnerLog(sql, sha256, role), /dedicated to one service/);
  await sql`REVOKE USAGE ON SCHEMA ostrom FROM ${sql(role)}`;
  assert.deepEqual(await migratePostgresOwnerLog(sql, sha256, role), { links: 1 });
  ownerLogMigrated = true;
  await assert.rejects(migratePostgresOwnerLog(sql, sha256, role), /already exist/);

  await dashboardSql`SET ROLE ${dashboardSql(role)}`;
  await concurrentSql`SET ROLE ${concurrentSql(role)}`;
  await assert.rejects(dashboardSql`ALTER TABLE ostrom_owner_log.owner_log_audit DISABLE TRIGGER USER`, { code: "42501" });
  await assert.rejects(dashboardSql`DELETE FROM ostrom_owner_log.owner_log_audit`, { code: "42501" });
  await assert.rejects(dashboardSql`SELECT * FROM ostrom.decision`, { code: "42501" });

  const identity = { email: "owner@example.test", sub: "fixture-access-subject" };
  const policy = createServerWritePolicyConfig({ ownerEmails: [identity.email], ownerSub: identity.sub });
  assert.throws(() => verifyDecisionOwner({ ...identity, sub: "wrong-subject" }, policy), { code: "owner_identity_required" });
  const owner = verifyDecisionOwner(identity, policy);
  assert.throws(() => postgresOwnerLogStore(dashboardSql, { ...owner }), { code: "owner_identity_required" });
  const store = postgresOwnerLogStore(dashboardSql, owner);
  assert.deepEqual(Array.from(await store.listOwnerLogLinksForEntries([entryId])), [{ entryId, decisionId, createdAt: time }]);
  await assert.rejects(dashboardSql`SELECT * FROM ostrom_owner_log.owner_log_audit`, { code: "42501" });

  const concurrencyPeer = postgresOwnerLogStore(concurrentSql, owner);
  await Promise.all([store.linkOwnerLogDecision(otherEntry, decisionId), concurrencyPeer.linkOwnerLogDecision(otherEntry, decisionId)]);
  await Promise.all([store.unlinkOwnerLogDecision(otherEntry, decisionId), concurrencyPeer.unlinkOwnerLogDecision(otherEntry, decisionId)]);
  const concurrentAudit = await sql`SELECT action, actor_sub, outcome FROM ostrom_owner_log.owner_log_audit
    WHERE entry_id = ${otherEntry} ORDER BY action`;
  assert.deepEqual(Array.from(concurrentAudit), [
    { action: "link", actor_sub: identity.sub, outcome: "succeeded" },
    { action: "unlink", actor_sub: identity.sub, outcome: "succeeded" },
  ]);

  const file = join(directory, "token.json");
  writeFileSync(file, JSON.stringify({ token: "synthetic-bearer" }), { mode: 0o600 });
  const directoryUid = statSync(directory).uid;
  let effectiveUid = directoryUid === 42 ? 43 : 42;
  t.mock.method(process, "geteuid", () => effectiveUid);
  let calls = 0;
  let isPrivate = true;
  let missing = false;
  let upstreamPrivacyFailure = false;
  const confidential = "synthetic private entry text";
  const ownerLogOptions = { ownerLogBaseUrl: "https://semon.example.test",
    env: { OSTROM_AGENT_SESSION_DIR: directory, OSTROM_SEMON_OWNER_LOG_TOKEN_FILE: file },
    fetcher: async (input, init) => {
      calls += 1;
      assert.equal(init.headers.Authorization, "Bearer synthetic-bearer");
      const { pathname, searchParams } = new URL(input);
      const schema = "semon-owner-log/v1";
      const entry = { entryId, private: isPrivate, text: confidential };
      if (pathname.endsWith("/privacy")) {
        if (upstreamPrivacyFailure) return new Response("synthetic upstream failure", { status: 500 });
        isPrivate = JSON.parse(init.body).private;
        return Response.json({ schema, entryId, private: isPrivate, updatedAt: time });
      }
      if (pathname.endsWith("/entries")) {
        return Response.json({ schema, entries: isPrivate && searchParams.get("includePrivate") !== "true" ? [] : [entry] });
      }
      if (missing) return new Response(null, { status: 404 });
      return Response.json({ schema, entry });
    },
  };
  const handler = createOwnerLogHandler(ownerLogOptions, { postgres: dashboardSql });
  const dashboard = { surface: "dashboard", verifiedOwner: owner, sameOrigin: true,
    readOnly: false, readBody: async () => ({ private: false }) };
  async function call(method, path, status, context = dashboard) {
    let body;
    const headers = {};
    const response = { statusCode: 200, setHeader: (key, value) => { headers[key] = value; },
      end: (value) => { body = JSON.parse(value); } };
    await handler({ method, headers: { "cf-access-jwt-assertion": "unverified-fixture" } }, response, path, context);
    assert.equal(response.statusCode, status);
    assert.equal(headers["Cache-Control"], "no-store");
    return body;
  }

  await call("GET", detail, 403, { ...dashboard, verifiedOwner: undefined });
  await call("GET", detail, 403, { ...dashboard, verifiedOwner: { ...owner } });
  await call("GET", detail, 403, { surface: "socket", socketIsPrivate: () => true });
  await call("PUT", privacy, 403, { ...dashboard, sameOrigin: false });
  await call("PUT", privacy, 403, { ...dashboard, readOnly: true });
  for (const uid of [0, directoryUid]) {
    effectiveUid = uid;
    await call("GET", `${entries}?includePrivate=true`, 503);
    await call("PUT", privacy, 503);
  }
  assert.equal(calls, 0);
  effectiveUid = directoryUid === 42 ? 43 : 42;

  await t.test("dashboard verifies signed Access email and subject before PostgreSQL owner-log access", async () => {
    const access = fixtureAccess();
    const publicUrl = "https://dashboard.example.test";
    const options = { publicUrl, socketPath: join(directory, "unused.sock"), readOnly: true,
      ownerLogOptions, ownerLogPostgres: { postgres: dashboardSql, policy } };
    await assert.rejects(startPlatformDashboard(options), /requires Access/);
    const server = await startPlatformDashboard({ ...options, cfAccess: access.options });
    const target = new URL(server.url);
    const web = (jwt, method = "GET") => new Promise((resolve, reject) => {
      const req = request({ hostname: target.hostname, port: target.port, method, path: method === "GET" ? detail : privacy,
        headers: { host: new URL(publicUrl).host, origin: publicUrl, "cf-access-jwt-assertion": jwt },
      }, (response) => {
        response.on("error", reject);
        response.on("end", () => resolve(response.statusCode));
        response.resume();
      });
      req.on("error", reject);
      req.end();
    });
    try {
      for (const jwt of [access.assertion(identity.email), access.assertion(identity.email, { sub: "other" }),
        access.assertion("other@example.test", { sub: identity.sub })]) {
        assert.equal(await web(jwt), 403);
      }
      const good = access.assertion(identity.email, { sub: identity.sub });
      assert.equal(await web(good, "PUT"), 403);
      assert.equal(calls, 0);
      assert.equal(await web(good), 200);
    } finally {
      await server.close();
    }
  });

  assert.deepEqual((await call("GET", entries, 200)).entries, []);
  await call("GET", `${detail}?includePrivate=false`, 404);
  assert.deepEqual((await call("GET", `${entries}?includePrivate=true`, 200)).entries[0].linkedDecisionIds, [decisionId]);
  assert.equal((await call("PUT", privacy, 200)).private, false);
  assert.equal((await call("GET", detail, 200)).entry.private, false);
  const link = `${detail}/decisions/${decisionId}`;
  assert.deepEqual(await call("POST", link, 200), { linkedDecisionIds: [decisionId] });
  assert.deepEqual(Array.from(await store.listOwnerLogLinksForEntries([entryId])), [{ entryId, decisionId, createdAt: time }]);
  await call("POST", `${detail}/decisions/unknown-decision`, 404);
  missing = true;
  await call("POST", link, 404);
  assert.deepEqual(await call("DELETE", link, 200), { linkedDecisionIds: [] });
  assert.deepEqual(await call("DELETE", link, 200), { linkedDecisionIds: [] });
  await assert.rejects(migratePostgresOwnerLog(sql, sha256, role), /already exist/);
  assert.deepEqual(Array.from(await store.listOwnerLogLinksForEntries([entryId])), []);
  missing = false;

  await sql`REVOKE INSERT ON ostrom_owner_log.owner_log_audit FROM ${sql(role)}`;
  const beforePrivacy = calls;
  await call("PUT", privacy, 503);
  assert.equal(calls, beforePrivacy);
  await call("POST", link, 503);
  assert.deepEqual(Array.from(await store.listOwnerLogLinksForEntries([entryId])), []);
  await sql`GRANT INSERT ON ostrom_owner_log.owner_log_audit TO ${sql(role)}`;
  upstreamPrivacyFailure = true;
  await call("PUT", privacy, 503);

  const audit = await sql`SELECT request_id, actor_sub, action, outcome FROM ostrom_owner_log.owner_log_audit WHERE entry_id = ${entryId}
    ORDER BY action, outcome`;
  assert.deepEqual(audit.map(({ action, outcome }) => [action, outcome]),
    [["privacy", "attempted"], ["privacy", "attempted"], ["privacy", "succeeded"], ["unlink", "succeeded"]]);
  assert.equal(audit.filter((row) => row.request_id === audit[2].request_id).length, 2);
  assert(audit.every((row) => row.actor_sub === identity.sub));
  const [stored] = await sql`SELECT json_agg(a) AS rows FROM ostrom_owner_log.owner_log_audit a`;
  assert.doesNotMatch(JSON.stringify(stored.rows), /synthetic private entry text|synthetic-bearer|synthetic upstream failure/);
  await assert.rejects(sql`DELETE FROM ostrom_owner_log.owner_log_audit`, { code: "55000" });
  await assert.rejects(sql`TRUNCATE ostrom_owner_log.owner_log_audit`, { code: "55000" });
});
