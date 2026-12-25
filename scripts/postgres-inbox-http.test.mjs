import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import postgres from "postgres";

import { createHttpToken } from "../src/platform/http-tokens.ts";
import { startPostgresService } from "../src/platform/postgres/reader.ts";
import { PlatformStore } from "../src/platform/store.ts";
import { importFixtureSnapshot } from "./postgres-snapshot-fixture.mjs";
import { migratePostgresCurrentState } from "./migrate-postgres-inbox.mjs";

const testDsn = process.env.TEST_DATABASE_URL;
const now = Date.parse("2026-12-21T12:00:00.000Z");
const tenant = "inbox-fixture";
const sendRoute = "/v1/messages/send";
const listRoute = "/v1/messages";
const ackRoute = (id) => `/v1/messages/${encodeURIComponent(id)}/ack`;
const outgoing = { to: "beta", kind: "work_request", body: "Review the fixture", clientRequestId: "http-fixture" };

function createSnapshot(path) {
  const store = PlatformStore.open(path, { now: () => new Date(now) });
  const chief = { thread: "chief-thread-1111zzzz", environmentId: "fixture-env" };
  const lane = { ownerHost: "fixture-host", ownerEnvId: chief.environmentId };
  try {
    store.createLane({ ...lane, slug: "chief", name: "Chief", role: "chief_pm", ownerThreadId: chief.thread });
    for (const slug of ["alpha", "beta"]) {
      store.createLane({ ...lane, slug, name: slug, ownerThreadId: `${slug}-thread`, group: "background" },
        undefined, chief);
    }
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
}

test("PostgreSQL service enforces inbox authority and audits idempotent writes", {
  skip: !testDsn && "TEST_DATABASE_URL is required for the disposable PostgreSQL fixture",
}, async (t) => {
  const url = URL.canParse(testDsn) ? new URL(testDsn) : null;
  assert(url && ["postgres:", "postgresql:"].includes(url.protocol) &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    url.pathname === "/ostrom_test" && !url.search && !url.hash,
    "TEST_DATABASE_URL must point to a disposable localhost database named ostrom_test");

  const dir = mkdtempSync(join(tmpdir(), "ostrom-inbox-http-"));
  const sql = postgres(testDsn, { max: 2, connect_timeout: 5, onnotice: () => {} });
  let shadowCreated = false;
  let schemaCreated = false;
  let service;
  try {
    const [database] = await sql`SELECT current_database() AS name,
      current_setting('server_version_num')::int / 10000 AS version,
      to_regnamespace('ostrom_shadow') IS NULL AND to_regnamespace('ostrom') IS NULL AS schemas_absent`;
    assert.equal(database.name, "ostrom_test");
    assert.equal(database.version, 16);
    assert.equal(database.schemas_absent, true, "A test schema already exists");

    const snapshotPath = join(dir, "snapshot.sqlite");
    createSnapshot(snapshotPath);
    await importFixtureSnapshot(sql, snapshotPath);
    shadowCreated = true;
    await migratePostgresCurrentState(sql);
    schemaCreated = true;

    const httpTokensFile = join(dir, "tokens.json");
    const token = (id, scopes, bindings = {}) => createHttpToken(httpTokensFile, id, scopes, { tenant, ...bindings }).token;
    const alpha = token("alpha", "read,lane-write", { lane: "alpha" });
    const beta = token("beta", "read,lane-write", { lane: "beta" });
    const read = token("read", "read");
    const unbound = token("unbound", "lane-write");
    const host = token("host", "read,lane-write", { ownerHost: "fixture-host" });
    const otherTenant = token("other-tenant", "read,lane-write", { tenant: "other", lane: "beta" });
    const start = () => startPostgresService({
      sql, httpListen: "127.0.0.1:0", httpTokensFile,
      env: { OSTROM_DEPLOYMENT_MODE: "fly", OSTROM_TENANT_ID: tenant }, now: () => now,
    });

    service = await start();
    async function request(method, route, bearer, input, extraHeaders = {}) {
      const headers = { ...extraHeaders };
      if (bearer) headers.authorization = `Bearer ${bearer}`;
      if (input !== undefined) headers["content-type"] = "application/json";
      const response = await fetch(new URL(route, service.httpUrl), {
        method, headers, body: input === undefined ? undefined : JSON.stringify(input),
      });
      return { status: response.status, body: await response.json() };
    }

    const forged = { "x-ostrom-caller-thread": "beta-thread", "x-ostrom-caller-environment": "fixture-env" };
    await t.test("route access and caller identity come from the bearer token", async () => {
      assert.equal((await request("GET", listRoute)).status, 401);
      assert.equal((await request("GET", listRoute, otherTenant)).status, 403);
      assert.equal((await request("POST", sendRoute, read, outgoing)).status, 403);
      assert.equal((await request("GET", listRoute, unbound)).status, 403);
      for (const bearer of [host, unbound]) {
        assert.equal((await request("POST", sendRoute, bearer, outgoing, forged)).status, 403);
      }
      const denied = await request("POST", sendRoute, alpha, { ...outgoing, callerThread: "beta-thread" });
      assert.equal(denied.status, 403);
      assert.equal(denied.body.code, "caller_identity_forbidden");

      await sql`UPDATE ostrom.lane SET status = 'paused' WHERE slug = 'alpha'`;
      assert.equal((await request("POST", sendRoute, alpha, outgoing)).status, 403);
      await sql`UPDATE ostrom.lane SET status = 'active' WHERE slug = 'alpha'`;
      await sql`UPDATE ostrom.agent SET external_ref = 'fixture-env/different-thread' WHERE external_ref = 'fixture-env/alpha-thread'`;
      assert.equal((await request("POST", sendRoute, alpha, outgoing)).status, 403);
      await sql`UPDATE ostrom.agent SET external_ref = 'fixture-env/alpha-thread' WHERE external_ref = 'fixture-env/different-thread'`;

      const [inbox] = await sql`SELECT count(*)::int AS count FROM ostrom.lane_inbox`;
      assert.equal(inbox.count, 0);
    });

    await t.test("send, list and ack retain existing response and retry semantics", async () => {
      const sent = await request("POST", sendRoute, alpha, outgoing, forged);
      assert.equal(sent.status, 201);
      const { message, deduplicated } = sent.body;
      assert.equal(deduplicated, false);
      assert.equal(message.senderLaneSlug, "alpha");
      assert.equal(message.targetLaneSlug, "beta");
      assert.equal(message.wbMsgId, "alpha:1");
      await service.close();
      service = await start();
      assert.deepEqual(await request("POST", sendRoute, alpha, outgoing),
        { status: 201, body: { deduplicated: true, message } });
      assert.equal((await request("POST", sendRoute, alpha, { ...outgoing, body: "Different body" })).status, 409);

      const unread = `${listRoute}?inbox=true&unread=1&status=queued&limit=1`;
      assert.deepEqual(await request("GET", unread, beta), { status: 200, body: [message] });
      assert.deepEqual(await request("GET", unread, alpha, undefined, forged), { status: 200, body: [] });
      assert.deepEqual(await request("GET", `${listRoute}?lane=beta`, read), { status: 200, body: [message] });
      assert.deepEqual(await request("GET", listRoute + "?lane=beta%00", read), { status: 200, body: [] });
      assert.equal((await request("POST", ackRoute(message.id + "\0"), beta)).status, 404);
      assert.equal((await request("GET", unread, read, undefined, forged)).status, 400);
      assert.equal((await request("GET", `${unread}&lane=alpha`, beta)).status, 400);
      for (const query of ["limit=201", "limit=x", "status=missing", "inbox=yes", "unread=yes"]) {
        assert.equal((await request("GET", `${listRoute}?${query}`, beta)).status, 400);
      }

      assert.equal((await request("POST", ackRoute(message.id), alpha, undefined, forged)).status, 403);
      assert.equal((await request("POST", ackRoute(message.id), host, undefined, forged)).status, 403);
      assert.equal((await request("POST", ackRoute(message.id), beta, { sender: "alpha" })).status, 403);
      assert.equal((await request("POST", "/v1/messages/%/ack", beta)).status, 400);
      const ack = await request("POST", ackRoute(message.wbMsgId), beta);
      assert.equal(ack.status, 200);
      assert.equal(ack.body.status, "acked");
      assert.equal(ack.body.ackedAt, new Date(now).toISOString());
      assert.deepEqual(await request("POST", ackRoute(message.id), beta, {}), ack);
      assert.deepEqual(await request("GET", unread, beta), { status: 200, body: [] });

      const successes = await sql`
        SELECT capability_id, actor, target_id, interface FROM ostrom.capability_write_audit
        WHERE outcome = 'succeeded' ORDER BY id`;
      assert.deepEqual([...successes], [
        { capability_id: "CAP-111", actor: "alpha", target_id: message.id, interface: "http" },
        { capability_id: "CAP-111", actor: "alpha", target_id: message.id, interface: "http" },
        { capability_id: "CAP-112", actor: "beta", target_id: message.wbMsgId, interface: "http" },
        { capability_id: "CAP-112", actor: "beta", target_id: message.id, interface: "http" },
      ]);
      const attributed = await sql`
        SELECT actor, derived_owner_thread, owner_generation::text, identity_assurance
        FROM ostrom.capability_write_audit WHERE outcome = 'succeeded'`;
      assert.equal(attributed.length, 4);
      for (const row of attributed) {
        assert.equal(row.derived_owner_thread, row.actor + "-thread");
        assert.equal(row.identity_assurance, "lane-token");
        assert.equal(row.owner_generation, "0");
      }
      const failures = await sql`
        SELECT capability_id, actor, error_code FROM ostrom.capability_write_audit
        WHERE outcome = 'failed'`;
      for (const [capability_id, actor, error_code] of [
        ["CAP-111", "unbound", "caller_identity_required"],
        ["CAP-111", "host", "caller_identity_required"],
        ["CAP-112", "host", "caller_identity_required"],
        ["CAP-112", "beta", "not_found"],
        ["CAP-111", "alpha", "caller_identity_forbidden"],
        ["CAP-111", "alpha", "conflict"],
        ["CAP-112", "alpha", "forbidden"],
        ["CAP-112", "beta", "invalid_request"],
      ]) {
        assert(failures.some((row) => row.capability_id === capability_id && row.actor === actor && row.error_code === error_code),
          `Missing audit for ${capability_id} ${actor} ${error_code}`);
      }
    });

    await t.test("a failed success audit rolls back the send and its counter", async () => {
      const input = { ...outgoing, clientRequestId: "audit-rollback" };
      await sql`ALTER TABLE ostrom.capability_write_audit ADD CONSTRAINT fixture_reject_success
        CHECK (outcome <> 'succeeded') NOT VALID`;
      try {
        assert.equal((await request("POST", sendRoute, alpha, input)).status, 503);
        const [row] = await sql`SELECT id FROM ostrom.lane_inbox WHERE client_request_id = ${input.clientRequestId}`;
        assert.equal(row, undefined);
      } finally {
        await sql`ALTER TABLE ostrom.capability_write_audit DROP CONSTRAINT fixture_reject_success`;
      }
      const retry = await request("POST", sendRoute, alpha, input);
      assert.equal(retry.status, 201);
      assert.equal(retry.body.deduplicated, false);
      assert.equal(retry.body.message.wbMsgId, "alpha:2");
    });
  } finally {
    try {
      await service?.close();
      if (schemaCreated) await sql`DROP SCHEMA ostrom CASCADE`;
      if (shadowCreated) await sql`DROP SCHEMA ostrom_shadow CASCADE`;
    } finally {
      try {
        await sql.end({ timeout: 5 });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
});
