import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

import { readPlatformBuild } from "../src/platform/build.ts";
import { readCurrentStateAudit } from "../src/platform/current-state.ts";
import { createHttpToken } from "../src/platform/http-tokens.ts";
import { formatPostgresReaderHttpUrl, resolvePostgresReaderListen, startPostgresShadowReader } from "../src/platform/postgres/reader.ts";
import { PlatformStore } from "../src/platform/store.ts";
import { inspectCaptureSource, installShadowCapture, projectionTables, syncShadowProjection } from "./postgres-shadow-changes.mjs";
import { importFixtureSnapshot, writeFixtureManifest } from "./postgres-snapshot-fixture.mjs";
import { grantPostgresReaderService } from "./postgres-service-grants.mjs";

const cli = fileURLToPath(new URL("./serve-postgres-reader.mjs", import.meta.url));
const testDsn = process.env.TEST_DATABASE_URL;
const tenant = "fixture-tenant";
const deployment = { OSTROM_DEPLOYMENT_MODE: "fly", OSTROM_TENANT_ID: tenant };
const readerPassword = "fixture-reader-dsn-password";
const fixtureTime = "2026-12-21T08:00:00.000Z";
const asOf = "2026-12-21T12:00:00.000Z";
const childTimeout = 10_000;

const readerArgs = (dsn, tokens, listen = "127.0.0.1:0") =>
  ["--dsn-file", dsn, "--http-listen", listen, "--http-tokens-file", tokens];

function assertRedacted(output, secrets, context) {
  assert(secrets.every((secret) => !output.includes(secret)), `${context} leaked a fixture credential`);
}

test("hosted reader resolves the Fly alias as IPv6 and reports a literal private URL", async () => {
  const address = "fdaa:1:2::3";
  const listener = await resolvePostgresReaderListen("fly-local-6pn:8080", async (hostname, options) => {
    assert.equal(hostname, "fly-local-6pn");
    assert.deepEqual(options, { family: 6 });
    return { address, family: 6 };
  });
  assert.deepEqual(listener, { host: address, port: 8080 });
  assert.equal(formatPostgresReaderHttpUrl(listener.host, listener.port), "http://[fdaa:1:2::3]:8080");
});

test("hosted reader refuses invalid or missing private DNS results", async () => {
  for (const [address, family] of [
    ["192.0.2.1", 4], ["::", 6], ["::1", 6], ["2001:db8::1", 6], ["fdab::1", 6],
    ["fdaa:not-an-ip", 6], ["fdaa::1%eth0", 6], ["fdaa::1", 4],
  ]) {
    await assert.rejects(resolvePostgresReaderListen("fly-local-6pn:8080", async () => ({ address, family })),
      /must resolve to a Fly private IPv6 address/, address);
  }
  const lookupError = new Error("No IPv6 address found");
  await assert.rejects(resolvePostgresReaderListen("fly-local-6pn:8080", async () => { throw lookupError; }), lookupError);
});

test("hosted reader accepts loopback and rejects other listener inputs without DNS", async () => {
  const unexpectedLookup = () => { throw new Error("Unexpected DNS lookup"); };
  assert.deepEqual(await resolvePostgresReaderListen("127.0.0.1:0", unexpectedLookup), { host: "127.0.0.1", port: 0 });
  for (const input of ["[::1]:0", "::1:0"]) {
    const listener = await resolvePostgresReaderListen(input, unexpectedLookup);
    assert.deepEqual(listener, { host: "::1", port: 0 });
    assert.equal(formatPostgresReaderHttpUrl(listener.host, 8080), "http://[::1]:8080");
  }
  for (const input of [
    "0.0.0.0:8080", "[::]:8080", "[fdaa::1]:8080", "fdaa::1:8080", "192.0.2.1:8080",
    "reader.internal:8080", "fly-local-6pn:8081", "fly-local-6pn:8080\n",
  ]) {
    await assert.rejects(resolvePostgresReaderListen(input, unexpectedLookup), /--http-listen requires/, input);
  }
});

test("standalone PostgreSQL reader rejects invalid startup configuration", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ostrom-pg-reader-args-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dsnPath = join(dir, "reader.url");
  const tokensPath = join(dir, "reader-tokens.json");
  const { token } = createHttpToken(tokensPath, "fixture-read", "read", { tenant });
  const dsn = `postgres://fixture-reader:${readerPassword}@127.0.0.1:1/ostrom_test`;
  writeFileSync(dsnPath, dsn + "\n", { mode: 0o600 });
  const args = readerArgs(dsnPath, tokensPath);
  const reject = (label, argv, env = deployment) => {
    const result = spawnSync(process.execPath, ["--no-warnings", cli, ...argv], {
      env, encoding: "utf8", timeout: childTimeout, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
    });
    assert.ifError(result.error);
    assertRedacted(result.stdout + result.stderr, [dsn, readerPassword, token], label);
    assert.equal(result.signal, null, label);
    assert(Number.isInteger(result.status) && result.status > 0, label);
    assert.equal(result.stdout, "", label);
    assert.notEqual(result.stderr.trim(), "", label);
  };

  reject("unknown argument", [...args, "--unsupported", readerPassword]);
  reject("duplicate option", [...args, "--dsn-file", dsnPath]);
  reject("missing required option", args.slice(0, -2));
  reject("missing option value", args.slice(0, -1));
  reject("missing hosted tenant", args, { OSTROM_DEPLOYMENT_MODE: "fly" });
  reject("local mode", args, { OSTROM_DEPLOYMENT_MODE: "local", OSTROM_TENANT_ID: tenant });
  reject("non-loopback listener", readerArgs(dsnPath, tokensPath, "0.0.0.0:0"));
  const symlink = join(dir, "linked.url");
  symlinkSync(dsnPath, symlink);
  reject("symlinked DSN file", readerArgs(symlink, tokensPath));
  chmodSync(dsnPath, 0o644);
  reject("insecure DSN file", args);
  chmodSync(dsnPath, 0o600);
  writeFileSync(dsnPath, `postgres://fixture-reader:${readerPassword}@\n`);
  reject("malformed DSN", args);
});

function createSnapshot(path) {
  const store = PlatformStore.open(path, { now: () => fixtureTime });
  try {
    const lane = store.setLaneRoster("fixture-lane", {
      name: "Synthetic reader lane", ownerHost: "fixture-host", ownerEnvId: "fixture-env",
      ownerThreadId: "fixture-thread",
    });
    const owner = { ownerHost: "fixture-host", ownerEnvId: "fixture-env" };
    const chief = { thread: "setup-thread", environmentId: owner.ownerEnvId };
    store.createLane({ ...owner, slug: "setup", name: "Setup", role: "chief_pm", ownerThreadId: chief.thread });
    store.createLane({ ...owner, slug: "recipient", name: "Recipient", group: "background",
      ownerThreadId: "recipient-thread" }, undefined, chief);
    store.upsertAgent({ id: "fixture-agent", laneId: lane.id, role: "worker", connectorKind: "t3",
      hostId: "fixture-host", externalRef: "fixture-env/fixture-agent-thread", label: "Synthetic worker", status: "idle" });
    const run = { agentId: "fixture-agent", connectorKind: "t3", hostId: "fixture-host" };
    store.upsertRun({ ...run, id: "fixture-active", externalRunRef: "fixture-active-run", status: "waiting_input" });
    store.upsertRun({ ...run, id: "fixture-completed", externalRunRef: "fixture-completed-run",
      status: "completed", completedAt: fixtureTime });
    store.createDecision({ laneId: lane.id, title: "Synthetic decision", authority: "owner",
      category: "direction", urgency: "digest", recommendation: "Proceed", requestedBy: "fixture-manager" });
    store.setGoal({ laneId: lane.id, statement: "Verify the reader", metricName: "checks", metricTarget: 2, metricCurrent: 1 });
    store.addCheckpointAsOwner("fixture-thread", { kind: "status", summary: "Synthetic checkpoint" });
    store.recordPolicyEvent({ laneId: lane.id, ruleCode: "two_failure_stop", summary: "Synthetic policy alert" });
  } finally {
    store.close();
  }

  const db = new DatabaseSync(path);
  try {
    // Tied move times exercise the ID tie-breaker and the five-owner history bound.
    const move = db.prepare(`INSERT INTO lane_owner_history
      (id, lane_id, env_id, thread_id, moved_at, moved_by, generation)
      SELECT ?, id, ?, ?, ?, 'test', ? FROM lane WHERE slug = 'setup'`);
    for (let i = 1; i <= 7; ++i) {
      move.run("move-" + i, i === 7 ? null : "old-env", "old-thread-" + i, fixtureTime, i);
    }
    db.exec("UPDATE roster_meta SET generation = 8 WHERE id = 1");
    db.exec("PRAGMA journal_mode = DELETE");
  } finally {
    db.close();
  }
  chmodSync(path, 0o600);
  const snapshot = PlatformStore.openReadOnlySnapshot(path);
  try {
    return {
      roster: snapshot.readRosterSnapshot(),
      peers: snapshot.renderPeersMarkdown(new Date(asOf)),
      firstPeer: snapshot.renderPeersMarkdown(new Date(asOf), 1),
      firstAgentPage: snapshot.listAgents(undefined, 1),
      state: readCurrentStateAudit(snapshot, new Date(asOf)),
      ready: snapshot.readReadiness(),
      metrics: snapshot.readMetrics(),
    };
  } finally {
    snapshot.close();
  }
}

async function beforeDeadline(promise, operation) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out waiting for reader ${operation}`)), childTimeout);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

test("reader close waits for a disconnected in-flight handler to settle", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ostrom-pg-reader-drain-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tokensPath = join(dir, "tokens.json");
  const { token } = createHttpToken(tokensPath, "fixture-read", "read", { tenant });
  const started = Promise.withResolvers();
  const operation = Promise.withResolvers();
  const reader = await startPostgresShadowReader({
    sql: {}, httpListen: "127.0.0.1:0", httpTokensFile: tokensPath, env: deployment,
  }, async () => {
    started.resolve();
    return operation.promise;
  });
  const { hostname, port } = new URL(reader.httpUrl);
  const client = createConnection({ host: hostname, port: Number(port) });
  let closing;
  try {
    const disconnected = once(client, "close");
    client.write(`GET /v1/current-state HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${token}\r\n\r\n`);
    await beforeDeadline(started.promise, "blocked handler start");
    // Wait for the peer's FIN so the TCP connection itself cannot keep close pending.
    client.end();
    await beforeDeadline(disconnected, "client disconnect");

    let closed = false;
    closing = reader.close().then(() => { closed = true; });
    await setImmediate();
    assert.equal(closed, false, "close resolved while the handler was still running");
    operation.reject(new Error("fixture operation failed"));
    await beforeDeadline(closing, "handler failure drain");
    assert.equal(closed, true);
  } finally {
    client.destroy();
    operation.resolve({});
    if (!closing) await reader.close();
  }
});

function startReader(t, args, entry = cli, env = deployment) {
  const child = spawn(process.execPath, ["--no-warnings", entry, ...args], {
    env, stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = once(child, "close");
  let publish;
  const firstLine = new Promise((resolve) => { publish = resolve; });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
    const newline = stdout.indexOf("\n");
    if (newline >= 0) publish(stdout.slice(0, newline));
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const started = Promise.race([firstLine, closed.then(() => {
    throw new Error("Reader exited before publishing an HTTP URL");
  })]);
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await beforeDeadline(closed, "cleanup");
  });
  return { child, closed, started, output: () => ({ stdout, stderr }) };
}

test("standalone hosted PostgreSQL reader matches SQLite and exposes only authenticated reads", {
  skip: !testDsn && "TEST_DATABASE_URL is required for the disposable PostgreSQL fixture",
}, async (t) => {
  const url = URL.canParse(testDsn) ? new URL(testDsn) : null;
  assert(url && ["postgres:", "postgresql:"].includes(url.protocol) &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    url.pathname === "/ostrom_test" && !url.search && !url.hash,
    "TEST_DATABASE_URL must point to a disposable localhost database named ostrom_test");

  const dir = mkdtempSync(join(tmpdir(), "ostrom-pg-reader-"));
  const sql = postgres(testDsn, { max: 1, connect_timeout: 5, onnotice: () => {} });
  const role = "ostrom_reader_test";
  let shadowCreated = false;
  let schemaCreated = false;
  let roleCreated = false;
  const serviceRole = "ostrom_service_test";
  let serviceRoleCreated = false;
  try {
    const [database] = await sql`SELECT current_database() AS name,
      current_setting('server_version_num')::int / 10000 AS version,
      to_regnamespace('ostrom_shadow') IS NULL AND to_regnamespace('ostrom') IS NULL AS schemas_absent`;
    assert.equal(database.name, "ostrom_test");
    assert.equal(database.version, 16);
    assert.equal(database.schemas_absent, true, "A test schema already exists");

    const snapshotPath = join(dir, "snapshot.sqlite");
    const expected = createSnapshot(snapshotPath);
    assert.equal(expected.state.activeLaneCount, 3);
    assert.equal(expected.state.currentCheckpointCount, 1);
    assert.equal(expected.ready.activeRuns, 1);
    assert.equal(expected.ready.pendingDecisions, 1);
    assert.equal(expected.ready.openAlerts, 1);

    await importFixtureSnapshot(sql, snapshotPath);
    shadowCreated = true;
    const importPath = join(dir, "import.url");
    writeFileSync(importPath, testDsn, { mode: 0o600 });
    const migrate = () => spawnSync(process.execPath, [
      fileURLToPath(new URL("./migrate-postgres-inbox.mjs", import.meta.url)),
      "--current-state", "--dsn-file", importPath,
    ], { encoding: "utf8", timeout: childTimeout });
    const loaded = migrate();
    assert.equal(loaded.status, 0);
    schemaCreated = true;
    assert.equal(JSON.parse(loaded.stdout).tables, 25);
    const duplicate = migrate();
    assert.equal(duplicate.status, 1);
    assert.match(duplicate.stderr, /schema ostrom already exists/);
    assertRedacted(duplicate.stderr, [testDsn, importPath], "Migration failure");
    await sql`DROP SCHEMA ostrom_shadow CASCADE`;
    shadowCreated = false;

    // Use a separate login with no application privileges beyond schema usage and SELECT.
    await sql`CREATE ROLE ${sql(role)} LOGIN PASSWORD 'fixture-reader-dsn-password'`;
    roleCreated = true;
    await sql`GRANT USAGE ON SCHEMA ostrom TO ${sql(role)}`;
    await sql`GRANT SELECT ON ostrom.platform_schema_version, ostrom.lane, ostrom.agent, ostrom.run,
      ostrom.lane_checkpoints, ostrom.decision_read, ostrom.policy_event TO ${sql(role)}`;
    url.username = role;
    url.password = readerPassword;
    const readerDsn = url.href;
    const dsnPath = join(dir, "reader.url");
    const tokensPath = join(dir, "reader-tokens.json");
    writeFileSync(dsnPath, readerDsn + "\n", { mode: 0o600 });
    const { token } = createHttpToken(tokensPath, "fixture-read", "read", { tenant });
    const unbound = createHttpToken(tokensPath, "fixture-unbound", "read").token;
    const wrongTenant = createHttpToken(tokensPath, "fixture-wrong-tenant", "read", { tenant: "other-fixture" }).token;
    const writeOnly = createHttpToken(tokensPath, "fixture-write-only", "lane-write", { tenant }).token;
    const readWrite = createHttpToken(tokensPath, "fixture-read-write", "read,lane-write", { tenant }).token;
    await sql`CREATE ROLE ${sql(serviceRole)} LOGIN PASSWORD 'fixture-service-dsn-password'`;
    serviceRoleCreated = true;
    const serviceReads = await grantPostgresReaderService(sql, serviceRole, role);
    const serviceDsnPath = join(dir, "service.url");
    url.username = serviceRole;
    url.password = "fixture-service-dsn-password";
    writeFileSync(serviceDsnPath, url.href + "\n", { mode: 0o600 });
    const secrets = [url.href, url.password, readerDsn, readerPassword, token, unbound, wrongTenant, writeOnly, readWrite];
    const readInboxCounts = async () => (await sql`SELECT
      (SELECT count(*)::int FROM ostrom.lane_inbox) AS messages,
      (SELECT count(*)::int FROM ostrom.lane_inbox_seq) AS counters`)[0];
    const inboxBefore = await readInboxCounts();

    if (process.env.READER_IMAGE_POSTGRES_ID) {
      await t.test("private reader image serves the restricted PostgreSQL fixture", async () => {
        const { checkReaderImage } = await import("./postgres-reader-image.mjs");
        await checkReaderImage({ dsnPath, tokensPath, token, wrongTenant, tenant, expected, asOf });
      });
    }

    await t.test("read-only HTTP contract and graceful SIGTERM", async (t) => {
      const reader = startReader(t, readerArgs(dsnPath, tokensPath));
      const line = await beforeDeadline(reader.started, "startup");
      assertRedacted(line, secrets, "Startup announcement");
      const announcement = JSON.parse(line);
      const { httpUrl } = announcement;
      assert.deepEqual(announcement, { httpUrl });
      assert.match(httpUrl, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/);

      const request = async (path, { bearer = token, method = "GET", body } = {}) => {
        const headers = { connection: "close" };
        if (bearer !== null) headers.authorization = `Bearer ${bearer}`;
        if (body !== undefined) headers["content-type"] = "application/json";
        const response = await fetch(new URL(path, httpUrl), {
          method, headers, body: body === undefined ? undefined : JSON.stringify(body),
          redirect: "error", signal: AbortSignal.timeout(5_000),
        });
        const text = await response.text();
        assertRedacted(text, secrets, `${method} ${path}`);
        return { status: response.status, contentType: response.headers.get("content-type") ?? "", text };
      };
      const expectJson = async (path, status, options) => {
        const response = await request(path, options);
        assert.equal(response.status, status, `${options?.method ?? "GET"} ${path}`);
        assert.match(response.contentType, /^application\/json\b/);
        return JSON.parse(response.text);
      };
      const statePath = "/v1/current-state?asOf=" + encodeURIComponent(asOf);
      assert.deepEqual(await expectJson(statePath, 200), expected.state);
      await expectJson("/v1/current-state?asOf=not-a-date", 400);
      assert.deepEqual(await expectJson("/v1/ready", 200), { ok: true, ...expected.ready });
      const metrics = await request("/v1/metrics");
      assert.equal(metrics.status, 200);
      assert.match(metrics.contentType, /^text\/plain\b/);
      assert.equal(metrics.text, expected.metrics);
      assert.deepEqual(await expectJson("/v1/health", 200), { ok: true });

      for (const path of [statePath, "/v1/ready", "/v1/metrics", "/v1/health"]) {
        await expectJson(path, 401, { bearer: null });
        for (const bearer of [unbound, wrongTenant]) {
          assert.equal((await expectJson(path, 403, { bearer })).code, "tenant_forbidden");
        }
        await expectJson(path, 403, { bearer: writeOnly });
      }
      await expectJson(statePath, 200, { bearer: readWrite });
      await expectJson("/v1/decisions/self/create", 403, { method: "POST", bearer: readWrite, body: {} });
      await expectJson("/v1/lanes/fixture-lane/goal/self", 403, { method: "POST", bearer: readWrite, body: {} });
      await expectJson("/v1/health/summary?compact=true", 403, { bearer: readWrite });
      await expectJson("/v1/hosts", 403, { bearer: readWrite });
      await expectJson("/v1/agents", 403, { bearer: readWrite });
      await expectJson("/v1/lanes", 403, { bearer: readWrite });
      for (const route of ["/v1/lanes/fixture-lane", "/v1/lanes/fixture-lane/goal", "/v1/goals", "/v1/runs"]) {
        await expectJson(route, 403, { bearer: readWrite });
      }
      await expectJson("/v1/lanes/checkin", 403, { bearer: readWrite });
      await expectJson("/v1/lanes/nudges", 403, { bearer: readWrite });
      await expectJson("/v1/roster/snapshot", 403, { bearer: readWrite });
      await expectJson("/v1/roster/peers", 403, { bearer: readWrite });
      await expectJson("/v1/dashboard/recent", 403, { bearer: readWrite });
      await expectJson("/v1/no-such-route", 403, { bearer: readWrite });
      await expectJson(statePath, 403, { bearer: readWrite, method: "POST", body: {} });
      await expectJson("/v1/messages/send", 403, {
        bearer: readWrite, method: "POST",
        body: { to: "fixture-lane", kind: "work_request", body: "Synthetic message that must not be enqueued" },
      });
      assert.deepEqual(await readInboxCounts(), inboxBefore);
      assert.deepEqual(await expectJson(statePath, 200), expected.state);

      // Removing an interior migration leaves max(version) unchanged.
      const removed = await sql`DELETE FROM ostrom.platform_schema_version WHERE version = 2`;
      assert.equal(removed.count, 1);
      for (const path of ["/v1/ready", "/v1/metrics", statePath]) {
        assert.equal((await expectJson(path, 503)).code, "platform_unavailable");
      }
      assert.deepEqual(await expectJson("/v1/health", 200), { ok: true });
      await sql`INSERT INTO ostrom.platform_schema_version (version) VALUES (2)`;

      assert.equal(reader.child.kill("SIGTERM"), true);
      assert.deepEqual(await beforeDeadline(reader.closed, "SIGTERM shutdown"), [0, null]);
      const { stdout, stderr } = reader.output();
      assertRedacted(stdout + stderr, secrets, "Reader process output");
      assert.equal(stdout, line + "\n");
    });

    if (process.env.READER_IMAGE_POSTGRES_ID) {
      await t.test("packaged service deduplicates after restart and only the recipient can acknowledge", async () => {
        const { checkReaderImage } = await import("./postgres-reader-image.mjs");
        const sender = createHttpToken(tokensPath, "image-sender", "read,lane-write", { tenant, lane: "fixture-lane" }).token;
        const recipient = createHttpToken(tokensPath, "image-recipient", "read,lane-write", { tenant, lane: "recipient" }).token;
        secrets.push(sender, recipient);
        await checkReaderImage({ dsnPath: serviceDsnPath, tokensPath, token, wrongTenant, tenant, expected, asOf,
          profile: "service", inbox: { sender, recipient } });
        assert.deepEqual(await readInboxCounts(), { messages: 1, counters: 1 });
        const [row] = await sql`SELECT status, attempts::int, t3_receipt_id FROM ostrom.lane_inbox`;
        assert.deepEqual(row, { status: "acked", attempts: 0, t3_receipt_id: null });
      });
    }

    await t.test("compact status returns bounded host fields and counts all hosts with column grants", async (t) => {
      const entry = fileURLToPath(new URL("./serve-postgres-service.mjs", import.meta.url));
      const samples = join(dir, "health-checks.jsonl");
      const service = startReader(t, readerArgs(serviceDsnPath, tokensPath), entry,
        { ...deployment, OSTROM_AVAILABILITY_FILE: samples });
      const { httpUrl } = JSON.parse(await beforeDeadline(service.started, "status service startup"));
      const get = async (query, bearer, status, route = "/v1/health/summary") => {
        const response = await fetch(httpUrl + route + query, {
          headers: bearer ? { authorization: "Bearer " + bearer } : {}, signal: AbortSignal.timeout(5000),
        });
        const body = await response.json();
        assert.equal(response.status, status);
        if (status === 200) assert.equal(response.headers.get("cache-control"), "private, no-store");
        return body;
      };
      const compact = "?compact=true";
      await get(compact, null, 401);
      for (const bearer of [unbound, wrongTenant, writeOnly]) await get(compact, bearer, 403);
      for (const query of ["", "?compact=false"]) await get(query, token, 403);
      for (const query of ["?compact=invalid", "?compact=1&tz=UTC&tz=UTC", "?compact=1&tz=invalid"]) {
        await get(query, token, 400);
      }
      for (const route of ["/v1/lanes/fixture-lane", "/v1/lanes/fixture-lane/goal", "/v1/goals", "/v1/runs"]) {
        await get("", null, 401, route);
        for (const bearer of [unbound, wrongTenant, writeOnly]) await get("", bearer, 403, route);
      }
      const lane = await get("", token, 200, "/v1/lanes/fixture-lane");
      assert.equal(lane.goal.statement, "Verify the reader");
      const goalPath = "/v1/lanes/fixture-lane/goal";
      const getGoal = () => get("", token, 200, goalPath);
      assert.deepEqual(await getGoal(), { ...lane.goal, metricInputStatus: "unconfigured", measuredMetric: null });
      assert.equal(await get("", token, 200, "/v1/lanes/recipient/goal"), null);
      await get("", token, 404, "/v1/lanes/missing/goal");
      await sql`REVOKE SELECT ON ostrom.import_source FROM ${sql(serviceRole)}`;
      try {
        await get("", token, 503, goalPath);
      } finally {
        await sql`GRANT SELECT ON ostrom.import_source TO ${sql(serviceRole)}`;
      }
      assert.deepEqual(await get("?lane=fixture-lane", token, 200, "/v1/goals"), [lane.goal]);
      const active = await get("?lane=fixture-lane&active=true", token, 200, "/v1/runs");
      assert.deepEqual(active.map(row => row.id), ["fixture-active"]);
      await get("", token, 404, "/v1/lanes/unknown");
      await get("", token, 403, "/v1/lanes/fixture-lane/detail");
      const empty = await get(compact, token, 200);
      const { schemaVersion, ...counts } = expected.ready;
      assert.deepEqual(empty, {
        generatedAt: new Date(empty.generatedAt).toISOString(), build: readPlatformBuild(), ...counts,
        hosts: [], hostCount: 0, unhealthyHosts: 0, spendAvailable: false,
        availability24h: { total: 0, okCount: 0, uptimePct: null, incidentCount: 0 },
      });
      await sql`INSERT INTO ostrom.t3_host_state
        (host_id, label, mcp_url, connection_state, last_reconciled_at, last_error, consecutive_failures, updated_at)
        SELECT 'host-' || n, 'private', 'https://private.example.test',
          CASE WHEN n IN (10, 35) THEN 'stale' ELSE 'connected' END, ${fixtureTime}, 'private', 0, ${fixtureTime}
        FROM generate_series(35,10,-1) n`;
      try {
        for (const route of ["/v1/hosts", "/v1/agents"]) {
          await get("", null, 401, route);
          for (const bearer of [unbound, wrongTenant, writeOnly]) await get("", bearer, 403, route);
          await get("?limit=0", token, 400, route);
          const rows = await get("?limit=1", token, 200, route);
          assert.equal(rows.length, 1);
          if (route === "/v1/hosts") assert.equal(rows[0].hostId, "host-10");
          else assert.deepEqual(rows, expected.firstAgentPage);
        }
        const availabilityAt = new Date().toISOString();
        const setMetric = source => sql`UPDATE ostrom.goal SET metric_source = ${source} WHERE id = ${lane.goal.id}`;
        try {
          await setMetric("manual");
          assert.equal((await getGoal()).metricInputStatus, "unconfigured");
          for (const [source, reason] of [
            ["github:merged_prs:example/repo", "PostgreSQL service does not yet read GitHub merge metrics"],
            ["adoption:npm_7d:example-package", "PostgreSQL service does not yet read adoption snapshots"],
            ["unknown:source", "Unsupported metric source"],
            ["ostrom:uptime_24h", "No uptime measurement for the last 24 hours"],
          ]) {
            await setMetric(source);
            const measured = await getGoal();
            assert.equal(measured.metricSource, source);
            assert.equal(measured.metricInputStatus, "unavailable");
            assert.equal(measured.metricInputReason, reason);
            assert.deepEqual(measured.measuredMetric, source === "unknown:source" ? null : { source, value: null, observedAt: null });
          }
          const check = { ok: true, status: 200, latency_ms: 3 };
          writeFileSync(samples, JSON.stringify({
            schema: "ostrom-availability/v1", ts: availabilityAt, source: "test", ok: true, latency_ms: 9,
            checks: { platform_api: check, dashboard: check, status_mcp: check },
          }) + "\n", { mode: 0o600 });
          await setMetric("ostrom:uptime_24h");
          const uptime = await getGoal();
          assert.equal(uptime.metricInputStatus, "observed");
          assert.deepEqual(uptime.measuredMetric, { source: "ostrom:uptime_24h", value: 100, observedAt: availabilityAt });
        } finally {
          await setMetric(lane.goal.metricSource);
        }
        const result = await get("?compact=1&tz=UTC", token, 200);
        assert.deepEqual(result.availability24h, { total: 1, okCount: 1, uptimePct: 100, incidentCount: 0 });
        assert.equal(result.hostCount, 26);
        assert.equal(result.unhealthyHosts, 2);
        assert.deepEqual(result.hosts, Array.from({ length: 25 }, (_, index) => ({
          hostId: "host-" + (index + 10), connectionState: index === 0 ? "stale" : "connected", lastReconciledAt: fixtureTime,
        })));
        await sql`REVOKE SELECT (mcp_url) ON ostrom.t3_host_state FROM ${sql(serviceRole)}`;
        try {
          await get("", token, 503, "/v1/hosts");
          await get("", token, 503, "/v1/ready");
          await get(compact, token, 200);
        } finally {
          await sql`GRANT SELECT (mcp_url) ON ostrom.t3_host_state TO ${sql(serviceRole)}`;
        }
        await sql`REVOKE SELECT (last_reconciled_at) ON ostrom.t3_host_state FROM ${sql(serviceRole)}`;
        try {
          await get(compact, token, 503);
          const ready = await fetch(httpUrl + "/v1/ready", {
            headers: { authorization: "Bearer " + token }, signal: AbortSignal.timeout(5000),
          });
          assert.equal(ready.status, 503);
          await ready.text();
        } finally {
          await sql`GRANT SELECT (last_reconciled_at) ON ostrom.t3_host_state TO ${sql(serviceRole)}`;
        }
      } finally {
        await sql`DELETE FROM ostrom.t3_host_state WHERE host_id LIKE 'host-%'`;
        service.child.kill("SIGTERM");
        await beforeDeadline(service.closed, "status service shutdown");
      }
    });

    await t.test("application check-ins and nudge candidates match SQLite without sending anything", async (t) => {
      const entry = fileURLToPath(new URL("./serve-postgres-service.mjs", import.meta.url));
      const service = startReader(t, readerArgs(serviceDsnPath, tokensPath), entry,
        { ...deployment, OSTROM_SILENT_LANE_HOURS: "12" });
      const { httpUrl } = JSON.parse(await beforeDeadline(service.started, "check-in service startup"));
      const get = async (path, bearer, status) => {
        const response = await fetch(httpUrl + "/v1/lanes/" + path, {
          headers: bearer ? { authorization: "Bearer " + bearer } : {}, signal: AbortSignal.timeout(5000),
        });
        const body = await response.json();
        assert.equal(response.status, status);
        if (status === 200) assert.equal(response.headers.get("cache-control"), "private, no-store");
        return body;
      };
      const source = PlatformStore.openReadOnlySnapshot(snapshotPath);
      try {
        for (const route of ["checkin", "nudges"]) {
          await get(route, null, 401);
          for (const bearer of [unbound, wrongTenant, writeOnly]) await get(route, bearer, 403);
          for (const param of ["limit=0", "limit=201", "silentHours=0", "silentHours=Infinity"]) {
            await get(route + "?" + param, token, 400);
          }
        }
        await get("checkin?includeParked=maybe", token, 400);
        const checkin = await get("checkin", token, 200);
        assert.deepEqual(checkin, source.readLaneCheckin({ now: new Date(checkin.generatedAt), silentHours: 12 }));
        const lane = checkin.lanes.find(entry => entry.lane.slug === "fixture-lane");
        assert.equal(lane.activeRuns, 1);
        assert.equal(lane.openAlerts, 1);
        assert.equal(lane.pendingOwnerDecisions, 1);
        assert.equal(lane.goal.metricCurrent, 1);
        assert.equal(lane.latestCheckpoint.summary, "Synthetic checkpoint");
        const limited = await get("checkin?includeParked=1&limit=1&silentHours=2", token, 200);
        assert.equal(limited.lanes.length, 1);
        assert.equal(limited.lanes[0].lane.slug, "setup");
        assert.equal(limited.lanes[0].thresholdHours, 2);
        const nudges = await get("nudges?silentHours=1", token, 200);
        assert.deepEqual(nudges, source.readLaneNudgeCandidates({ now: new Date(nudges.generatedAt), silentHours: 1 }));
        assert.ok(!nudges.candidates.some(candidate => candidate.slug === "fixture-lane"));
        await sql`REVOKE SELECT ON ostrom.import_source FROM ${sql(serviceRole)}`;
        try {
          await get("checkin", token, 503);
          await get("nudges", token, 503);
        } finally {
          await sql`GRANT SELECT ON ostrom.import_source TO ${sql(serviceRole)}`;
        }
      } finally {
        source.close();
        service.child.kill("SIGTERM");
        await beforeDeadline(service.closed, "check-in service shutdown");
      }
    });

    await t.test("service roster matches SQLite bytes and validates the tenant before conditional reads", async (t) => {
      const entry = fileURLToPath(new URL("./serve-postgres-service.mjs", import.meta.url));
      const display = join(dir, "display.yml");
      writeFileSync(display, "lanes:\n  setup:\n    canonicalRepo: example/setup\n", { mode: 0o600 });
      const service = startReader(t, readerArgs(serviceDsnPath, tokensPath), entry,
        { ...deployment, OSTROM_LANE_DISPLAY_FILE: display });
      const { httpUrl } = JSON.parse(await beforeDeadline(service.started, "roster service startup"));
      const get = async (bearer, condition, status) => {
        const headers = { connection: "close" };
        if (bearer) headers.authorization = "Bearer " + bearer;
        if (condition) headers["if-none-match"] = condition;
        const response = await fetch(httpUrl + "/v1/roster/snapshot", { headers, signal: AbortSignal.timeout(5000) });
        const body = Buffer.from(await response.arrayBuffer());
        assert.equal(response.status, status);
        if (status === 200 || status === 304) assert.equal(response.headers.get("cache-control"), "private, no-cache");
        return { etag: response.headers.get("etag"), body };
      };
      const peers = async (bearer, query, status) => {
        const response = await fetch(httpUrl + "/v1/roster/peers" + query, {
          headers: bearer ? { authorization: "Bearer " + bearer } : {}, signal: AbortSignal.timeout(5000),
        });
        const body = await response.json();
        assert.equal(response.status, status);
        if (status !== 200) return;
        if (query.includes("includeDisplay=1")) assert.equal(response.headers.get("cache-control"), "private, no-store");
        assert.equal(new Date(body.generatedAt).toISOString(), body.generatedAt);
        return { ...body, generatedAt: asOf };
      };
      assert.deepEqual(await peers(token, "", 200), expected.peers);
      assert.deepEqual(await peers(token, "?limit=1&includeDisplay=false", 200), expected.firstPeer);
      const decorated = await peers(token, "?limit=1&includeDisplay=1", 200);
      assert.equal(decorated.peers[0].slug, "setup");
      assert.equal(decorated.peers[0].canonicalRepo, "example/setup");
      assert.equal(decorated.peers[0].source.status, "unknown");
      assert.equal(decorated.peers[0].source.ownerListed, null);
      assert.equal(decorated.truncated, true);
      assert.equal(decorated.laneCount, 3);
      for (const query of ["?limit=0", "?limit=201", "?includeDisplay=yes"]) await peers(token, query, 400);
      const { etag } = expected.roster;
      assert.deepEqual(await get(token, null, 200), expected.roster);
      // A conditional hit only needs the import binding and generation. A miss must read history.
      await sql`REVOKE SELECT ON ostrom.lane_owner_history FROM ${sql(serviceRole)}`;
      try {
        assert.deepEqual(await get(token, '"old", W/' + etag, 304), { etag, body: Buffer.alloc(0) });
        assert.deepEqual(await get(token, "*", 304), { etag, body: Buffer.alloc(0) });
        await get(token, '"old"', 503);
      } finally {
        await sql`GRANT SELECT ON ostrom.lane_owner_history TO ${sql(serviceRole)}`;
      }
      await sql`REVOKE SELECT ON ostrom.import_source FROM ${sql(serviceRole)}`;
      try {
        await get(token, etag, 503);
        await peers(token, "", 503);
      } finally {
        await sql`GRANT SELECT ON ostrom.import_source TO ${sql(serviceRole)}`;
      }
      for (const bearer of [null, unbound, wrongTenant, writeOnly]) {
        assert.equal((await get(bearer, "*", bearer ? 403 : 401)).etag, null);
        await peers(bearer, "?includeDisplay=1", bearer ? 403 : 401);
      }
      await sql`UPDATE ostrom.roster_meta SET generation = generation + 1 WHERE id = 1`;
      const refreshed = await get(token, etag, 200);
      assert.equal(refreshed.etag, '"ostrom-roster-v1-9"');
      assert.equal(JSON.parse(refreshed.body).generation, 9);
      service.child.kill("SIGTERM");
      assert.deepEqual(await beforeDeadline(service.closed, "roster service shutdown"), [0, null]);
    });

    await t.test("the service authenticates writes against a locked lane and persists across process restart", async (t) => {
      const entry = fileURLToPath(new URL("./serve-postgres-service.mjs", import.meta.url));
      const writer = createHttpToken(tokensPath, "fixture-writer", "lane-write", { tenant, lane: "fixture-lane" }).token;
      const foreign = createHttpToken(tokensPath, "fixture-foreign", "lane-write", { tenant: "other", lane: "fixture-lane" }).token;
      const host = createHttpToken(tokensPath, "fixture-host-write", "lane-write", { tenant, ownerHost: "fixture-host" }).token;
      const wrongRole = startReader(t, readerArgs(dsnPath, tokensPath), entry);
      const wrongBase = JSON.parse(await beforeDeadline(wrongRole.started, "restricted role startup")).httpUrl;
      const unavailable = await fetch(wrongBase + "/v1/ready", {
        headers: { authorization: "Bearer " + token, connection: "close" }, signal: AbortSignal.timeout(5000),
      });
      assert.equal(unavailable.status, 503);
      await unavailable.text();
      wrongRole.child.kill("SIGTERM");
      assert.deepEqual(await beforeDeadline(wrongRole.closed, "restricted role shutdown"), [0, null]);
      const args = readerArgs(serviceDsnPath, tokensPath);
      const service = startReader(t, args, entry);
      const { httpUrl } = JSON.parse(await beforeDeadline(service.started, "service startup"));
      const readiness = async () => {
        const response = await fetch(httpUrl + "/v1/ready", {
          headers: { authorization: "Bearer " + token, connection: "close" }, signal: AbortSignal.timeout(5000),
        });
        await response.text();
        return response.status;
      };
      assert.equal(await readiness(), 200);
      for (const table of serviceReads) {
        await sql`REVOKE SELECT ON ostrom.${sql(table)} FROM ${sql(serviceRole)}`;
        try {
          assert.equal(await readiness(), 503, table);
        } finally {
          await sql`GRANT SELECT ON ostrom.${sql(table)} TO ${sql(serviceRole)}`;
        }
      }
      for (const [table, privilege] of [["decision", "INSERT"], ["decision_event", "INSERT"],
        ["decision_follow_up_goal", "INSERT"], ["goal", "INSERT"], ["goal_audit_log", "INSERT"]]) {
        await sql`REVOKE ${sql.unsafe(privilege)} ON ostrom.${sql(table)} FROM ${sql(serviceRole)}`;
        try {
          assert.equal(await readiness(), 503, `${table} ${privilege}`);
        } finally {
          await sql`GRANT ${sql.unsafe(privilege)} ON ostrom.${sql(table)} TO ${sql(serviceRole)}`;
        }
      }
      for (const [table, privilege, column] of [["goal", "UPDATE", "completed_at"],
        ["decision_follow_up_goal", "UPDATE", "linked_at"], ["goal_audit_log", "SELECT", "id"],
        ["policy_event", "UPDATE", "resolved_at"]]) {
        await sql`REVOKE ${sql.unsafe(privilege)} (${sql(column)}) ON ostrom.${sql(table)} FROM ${sql(serviceRole)}`;
        try {
          assert.equal(await readiness(), 503, `${table}.${column} ${privilege}`);
        } finally {
          await sql`GRANT ${sql.unsafe(privilege)} (${sql(column)}) ON ostrom.${sql(table)} TO ${sql(serviceRole)}`;
        }
      }
      assert.equal(await readiness(), 200);
      const payload = { kind: "status", summary: "Hosted checkpoint", ownerLine: "Example service accepted the update." };
      const post = async (bearer, body, status, route = "/v1/checkpoints/self") => {
        const response = await fetch(httpUrl + route, {
          method: "POST", headers: { authorization: "Bearer " + bearer, "content-type": "application/json",
            "x-ostrom-caller-thread": "untrusted", connection: "close" },
          body: typeof body === "string" ? body : JSON.stringify(body), signal: AbortSignal.timeout(5000),
        });
        const text = await response.text();
        assertRedacted(text, [...secrets, writer, foreign, host], "write");
        assert.equal(response.status, status, route);
        return JSON.parse(text);
      };
      const selfGoalPath = "/v1/lanes/fixture-lane/goal/self";
      const selfGoal = { action: "set", callerThread: "fixture-thread", weekStart: "2026-12-28",
        statement: "Ship the PostgreSQL goal route", metricName: "acceptance cases", metricTarget: 3,
        metricCurrent: 1, metricUnit: "cases", weeklyPlan: ["Set goal", "Complete goal"] };
      await post(token, selfGoal, 403, selfGoalPath);
      await post(writer, selfGoal, 403, "/v1/lanes/recipient/goal/self");
      await post(writer, { ...selfGoal, callerThread: "foreign-thread" }, 403, selfGoalPath);
      await post(writer, { ...selfGoal, laneId: "other-lane-id" }, 403, selfGoalPath);
      await post(writer, { ...selfGoal, laneSlug: "recipient" }, 403, selfGoalPath);
      await post(writer, { ...selfGoal, callerEnvironment: "fixture-env" }, 403, selfGoalPath);
      await post(writer, { ...selfGoal, action: "delete" }, 400, selfGoalPath);
      await sql`REVOKE INSERT ON ostrom.goal_audit_log FROM ${sql(serviceRole)}`;
      try {
        await post(writer, selfGoal, 503, selfGoalPath);
        assert.equal((await sql`SELECT id FROM ostrom.goal WHERE statement = ${selfGoal.statement}`).length, 0);
      } finally {
        await sql`GRANT INSERT ON ostrom.goal_audit_log TO ${sql(serviceRole)}`;
      }
      await sql`SELECT setval('ostrom.goal_audit_log_id_seq', 9007199254740993, false)`;
      const setGoalResult = await post(writer, selfGoal, 200, selfGoalPath);
      assert.equal(setGoalResult.audit.id, "9007199254740993");
      assert.equal(setGoalResult.goal.statement, selfGoal.statement);
      assert.equal(setGoalResult.audit.action, "set");
      assert.equal(setGoalResult.audit.callerThread, "fixture-thread");
      await sql`INSERT INTO ostrom.decision (id, lane_id, authority, category, urgency, title, evidence_json,
        recommendation, options_json, status, requested_by, answer_json, created_at, decided_by, decided_at)
        VALUES ('hosted-week-plan-approval', ${setGoalResult.goal.laneId}, 'owner', 'weekly_plan', 'digest',
          'Approve hosted plan', '[]', 'Use this plan', '[]', 'approved', 'fixture-thread', 'null',
          ${fixtureTime}, 'fixture-owner', ${fixtureTime})`;
      const approvedGoalResult = await post(writer, { ...selfGoal, approvedDecisionId: "hosted-week-plan-approval" }, 200, selfGoalPath);
      assert.equal(approvedGoalResult.goal.approvedDecisionId, "hosted-week-plan-approval");
      const [followUp] = await sql`SELECT goal_id FROM ostrom.decision_follow_up_goal WHERE decision_id = 'hosted-week-plan-approval'`;
      assert.equal(followUp.goal_id, approvedGoalResult.goal.id);
      await post(writer, { ...selfGoal, approvedDecisionId: "hosted-week-plan-approval", weeklyPlan: ["Set goal", "Changed plan"] }, 400, selfGoalPath);
      await sql`INSERT INTO ostrom.policy_event (id, rule_code, lane_id, summary, detail_json, created_at, dedupe_key)
        VALUES ('old-goal-alert', 'goal_stale', ${setGoalResult.goal.laneId}, 'Stale goal', '{}', ${fixtureTime},
          ${`goal:${setGoalResult.goal.laneId}:${setGoalResult.goal.id}`})`;
      const completedGoalResult = await post(writer, { action: "complete", callerThread: "fixture-thread",
        weekStart: "2026-12-28", metricCurrent: 3 }, 200, selfGoalPath);
      const [alert] = await sql`SELECT resolved_at FROM ostrom.policy_event WHERE id = 'old-goal-alert'`;
      assert.equal(alert.resolved_at, completedGoalResult.goal.completedAt);
      assert.equal(completedGoalResult.goal.completedAt, completedGoalResult.goal.updatedAt);
      assert.equal(completedGoalResult.goal.metricCurrent, 3);
      assert.equal(completedGoalResult.audit.action, "complete");
      const goalAudits = await sql`SELECT action, caller_thread, goal_id FROM ostrom.goal_audit_log
        WHERE goal_id = ${setGoalResult.goal.id} ORDER BY id`;
      assert.deepEqual([...goalAudits], [
        { action: "set", caller_thread: "fixture-thread", goal_id: setGoalResult.goal.id },
        { action: "set", caller_thread: "fixture-thread", goal_id: setGoalResult.goal.id },
        { action: "complete", caller_thread: "fixture-thread", goal_id: setGoalResult.goal.id },
      ]);
      const goalWriteAudits = await sql`SELECT capability_id, actor, outcome, identity_assurance, derived_owner_thread
        FROM ostrom.capability_write_audit WHERE target_id = ${setGoalResult.goal.id} ORDER BY id`;
      assert.deepEqual([...goalWriteAudits], [
        { capability_id: "CAP-10", actor: "fixture-writer", outcome: "succeeded", identity_assurance: "lane-token", derived_owner_thread: "fixture-thread" },
        { capability_id: "CAP-10", actor: "fixture-writer", outcome: "succeeded", identity_assurance: "lane-token", derived_owner_thread: "fixture-thread" },
        { capability_id: "CAP-11", actor: "fixture-writer", outcome: "succeeded", identity_assurance: "lane-token", derived_owner_thread: "fixture-thread" },
      ]);
      const concurrent = await Promise.all([1, 2].map(metricCurrent =>
        post(writer, { ...selfGoal, metricCurrent, weekStart: "2027-01-04" }, 200, selfGoalPath)));
      assert.equal(concurrent[0].goal.id, concurrent[1].goal.id);
      assert.notEqual(concurrent[0].audit.id, concurrent[1].audit.id);
      for (const bearer of [token, foreign, readWrite, host]) await post(bearer, payload, 403);
      await post(writer, payload, 403, "/v1/lanes");
      await post(writer, payload, 403, "/v1/decisions/example/decide");
      await post(writer, "{", 400);
      await post(writer, [], 400);
      await post(writer, "x".repeat(1024 * 1024 + 1), 413);
      const rejected = await sql`SELECT actor, error_code FROM ostrom.capability_write_audit
        WHERE capability_id = 'CAP-23' AND outcome = 'failed' ORDER BY id`;
      assert.deepEqual([...rejected], [
        { actor: "fixture-read-write", error_code: "caller_identity_required" },
        { actor: "fixture-host-write", error_code: "caller_identity_required" },
        { actor: "fixture-writer", error_code: "invalid_request" },
        { actor: "fixture-writer", error_code: "invalid_request" },
        { actor: "fixture-writer", error_code: "payload_too_large" },
      ]);
      await post(writer, { ...payload, laneSlug: "other" }, 403);
      await post(writer, { ...payload, callerThread: "untrusted" }, 403);
      await post(writer, { ...payload, callerEnvironment: "fixture-env" }, 403);
      await sql`UPDATE ostrom.lane SET status = 'paused' WHERE slug = 'fixture-lane'`;
      await post(writer, payload, 403);
      await sql`UPDATE ostrom.lane SET status = 'active' WHERE slug = 'fixture-lane'`;
      const [source] = await sql`DELETE FROM ostrom.import_source RETURNING snapshot_sha256`;
      try {
        await post(writer, payload, 503);
        assert.equal(await readiness(), 503);
      } finally {
        await sql`INSERT INTO ostrom.import_source VALUES (${source.snapshot_sha256})`;
      }
      await sql`INSERT INTO ostrom.lane_owner_history (id, lane_id, thread_id, moved_at, moved_by, generation)
        SELECT 'fixture-move', id, 'previous-thread', updated_at, 'test', 7 FROM ostrom.lane WHERE slug = 'fixture-lane'`;
      const saved = await post(writer, payload, 201);
      assert.equal(saved.actorThread, "fixture-thread");
      assert.equal(saved.laneSlug, "fixture-lane");
      assert.equal((await sql`SELECT id FROM ostrom.lane_checkpoints WHERE summary = ${payload.summary}`).length, 1);
      const [audit] = await sql`SELECT actor, outcome, identity_assurance, derived_owner_thread, owner_generation::text, identity_lane_id
        FROM ostrom.capability_write_audit WHERE target_id = ${saved.id}`;
      assert.deepEqual(audit, { actor: "fixture-writer", outcome: "succeeded", identity_assurance: "lane-token",
        derived_owner_thread: "fixture-thread", owner_generation: "7", identity_lane_id: saved.laneId });

      const [goal] = await sql`SELECT id FROM ostrom.goal WHERE lane_id = ${saved.laneId}`;
      const [foreignGoal] = await sql`INSERT INTO ostrom.goal
        (id, lane_id, statement, metric_name, metric_target, week_start, weekly_plan_json, updated_at)
        SELECT 'foreign-goal', id, 'Foreign lane goal', 'items', 1, '2026-12-28', '[]', ${fixtureTime}
        FROM ostrom.lane WHERE slug = 'recipient' RETURNING id`;
      assert.ok(goal && foreignGoal);
      await sql`INSERT INTO ostrom.decision (id, authority, category, urgency, title, evidence_json, recommendation,
        options_json, status, requested_by, answer_json, created_at, decided_by, decided_at)
        VALUES ('team-approval', 'owner', 'weekly_plan', 'digest', 'Shared plan', '[]', 'Approve', '[]',
          'approved', 'fixture-thread', 'null', ${fixtureTime}, 'fixture-owner', ${fixtureTime})`;
      await sql`INSERT INTO ostrom.decision_follow_up_goal (decision_id, goal_id, linked_at)
        VALUES ('team-approval', ${foreignGoal.id}, ${fixtureTime})`;
      await post(writer, { ...selfGoal, approvedDecisionId: "team-approval", weekStart: "2027-01-11" }, 409, selfGoalPath);
      const [unchanged] = await sql`SELECT goal_id FROM ostrom.decision_follow_up_goal WHERE decision_id = 'team-approval'`;
      assert.equal(unchanged.goal_id, foreignGoal.id);
      assert.equal((await sql`SELECT id FROM ostrom.goal WHERE approved_decision_id = 'team-approval'`).length, 0);
      const decisionInput = { authority: "owner", category: "direction", urgency: "digest",
        title: "Hosted self decision", recommendation: "Review this request", followUpGoalId: goal.id,
        expiresAt: "2035-01-02T09:30:00+08:00" };
      await post(writeOnly, decisionInput, 403, "/v1/decisions/self/create");
      const [ownerLane] = await sql`SELECT id FROM ostrom.lane WHERE slug = 'fixture-lane'`;
      const created = await post(writer, decisionInput, 200, "/v1/decisions/self/create");
      assert.equal(created.laneId, ownerLane.id);
      assert.equal(created.requestedBy, "fixture-thread");
      assert.equal(created.followUpGoalId, goal.id);
      assert.equal(created.expiresAt, "2035-01-02T01:30:00.000Z");
      assert.equal(created.status, "pending");
      assert.equal(new Date(created.createdAt).toISOString(), created.createdAt);
      const [createdEvent] = await sql`SELECT actor, kind, created_at FROM ostrom.decision_event
        WHERE decision_id = ${created.id}`;
      assert.deepEqual(createdEvent, { actor: "fixture-thread", kind: "created", created_at: created.createdAt });
      await post(writer, { ...decisionInput, id: created.id }, 409, "/v1/decisions/self/create");
      await post(writer, { ...decisionInput, title: " " }, 400, "/v1/decisions/self/create");
      await post(writer, "{", 400, "/v1/decisions/self/create");
      await post(writer, { ...decisionInput, requestedBy: "spoofed" }, 403, "/v1/decisions/self/create");
      await post(writer, { ...decisionInput, laneSlug: "recipient" }, 403, "/v1/decisions/self/create");
      await post(writer, { ...decisionInput, callerThread: "spoofed" }, 403, "/v1/decisions/self/create");
      await post(writer, { ...decisionInput, callerEnvironment: "fixture-env" }, 403, "/v1/decisions/self/create");
      await post(writer, { ...decisionInput, followUpGoalId: foreignGoal.id }, 400, "/v1/decisions/self/create");
      await sql`UPDATE ostrom.lane SET status = 'paused' WHERE slug = 'fixture-lane'`;
      await post(writer, decisionInput, 403, "/v1/decisions/self/create");
      await sql`UPDATE ostrom.lane SET status = 'active' WHERE slug = 'fixture-lane'`;
      const [decisionAudit] = await sql`SELECT actor, outcome, identity_assurance, derived_owner_thread,
        owner_generation::text, identity_lane_id FROM ostrom.capability_write_audit
        WHERE capability_id = 'CAP-18' AND target_id = ${created.id}`;
      assert.deepEqual(decisionAudit, { actor: "fixture-writer", outcome: "succeeded", identity_assurance: "lane-token",
        derived_owner_thread: "fixture-thread", owner_generation: "7", identity_lane_id: created.laneId });
      const decisionFailures = await sql`SELECT outcome, error_code FROM ostrom.capability_write_audit
        WHERE capability_id = 'CAP-18' AND outcome = 'failed' ORDER BY id`;
      assert.deepEqual([...decisionFailures], [
        { outcome: "failed", error_code: "caller_identity_required" },
        { outcome: "failed", error_code: "conflict" },
        { outcome: "failed", error_code: "invalid_request" }, { outcome: "failed", error_code: "invalid_request" },
        { outcome: "failed", error_code: "forbidden" }, { outcome: "failed", error_code: "forbidden" },
        { outcome: "failed", error_code: "forbidden" }, { outcome: "failed", error_code: "forbidden" },
        { outcome: "failed", error_code: "invalid_request" },
        { outcome: "failed", error_code: "forbidden" },
      ]);
      service.child.kill("SIGTERM");
      assert.deepEqual(await beforeDeadline(service.closed, "service shutdown"), [0, null]);
      const restarted = startReader(t, args, entry);
      const base = JSON.parse(await beforeDeadline(restarted.started, "restart")).httpUrl;
      const get = async (path) => {
        const response = await fetch(base + path, {
          headers: { authorization: "Bearer " + token, connection: "close" }, signal: AbortSignal.timeout(5000),
        });
        assert.equal(response.status, 200);
        return response.json();
      };
      assert.deepEqual(await get("/v1/checkpoints?id=" + saved.id), { ...saved, pullRequestUrl: null });
      assert.equal((await get("/v1/decisions?ids=" + created.id))[0].id, created.id);
      assert.deepEqual((await get("/v1/lanes")).map(lane => lane.slug).sort(), ["fixture-lane", "recipient", "setup"]);
      const lanes = (await get("/v1/current-state")).lanes;
      assert.equal(lanes.find(entry => entry.lane.slug === "fixture-lane").checkpoints[0].id, saved.id);
      restarted.child.kill("SIGTERM");
      assert.deepEqual(await beforeDeadline(restarted.closed, "restart shutdown"), [0, null]);
    });

    await t.test("shadow-only grants suffice for authenticated comparison and reject lag, drift and wrong tenants", async (t) => {
      const source = new DatabaseSync(snapshotPath);
      t.after(() => source.close());
      // A database-wide reader can see omitted-from-HTTP data too. Model a new
      // private table and column without teaching the importer their names.
      source.exec(`
        CREATE TABLE private_fixture (value TEXT NOT NULL) STRICT;
        INSERT INTO private_fixture VALUES ('local-only');
        ALTER TABLE run ADD COLUMN private_fixture TEXT;
        UPDATE run SET private_fixture = 'private-initial' WHERE id = 'fixture-active';
        INSERT INTO decision (id, lane_id, authority, category, urgency, title, evidence_json,
          recommendation, options_json, status, requested_by, decided_by, answer_json, rationale,
          created_at, decided_at, expires_at)
        SELECT 'rejected-history', lane_id, authority, category, urgency, 'Historical request',
          '["history-only-evidence"]', recommendation, options_json, 'rejected', requested_by,
          'owner', '"history-only-answer"', 'history-only-rationale', created_at, created_at, NULL
        FROM decision WHERE title = 'Synthetic decision';
        INSERT INTO decision (id, lane_id, authority, category, urgency, title, evidence_json,
          recommendation, options_json, status, requested_by, answer_json, created_at, expires_at)
        SELECT 'expired-history', lane_id, authority, category, urgency, 'history-only-expired',
          evidence_json, recommendation, options_json, 'pending', requested_by, 'null',
          created_at, '2000-01-01T00:00:00.000Z' FROM decision WHERE title = 'Synthetic decision';
        INSERT INTO lane_checkpoints (id, lane_id, kind, summary, actor_thread, created_at)
        SELECT 'older-status', lane_id, kind, 'history-only-checkpoint', actor_thread, '2000-01-01T00:00:00.000Z'
        FROM lane_checkpoints WHERE summary = 'Synthetic checkpoint';
      `);
      assert.equal(source.prepare("SELECT count(*) AS n FROM decision WHERE id IN ('rejected-history', 'expired-history')").get().n, 2);
      assert.ok(source.prepare("SELECT id FROM lane_checkpoints WHERE id = 'older-status'").get());
      installShadowCapture(source, inspectCaptureSource(source));
      await importFixtureSnapshot(sql, snapshotPath);
      shadowCreated = true;
      // Inspect as the schema owner. The restricted HTTP login could hide a leak.
      const checkStorage = async () => {
        const columns = await sql`SELECT table_name, column_name FROM information_schema.columns
          WHERE table_schema = 'ostrom_shadow'`;
        assert.deepEqual([...new Set(columns.map(row => row.table_name))].sort(), [
          "agent", "decision", "decision_audit", "decision_follow_up_goal", "decision_outbox",
          "goal", "lane", "lane_checkpoints", "platform_schema_version", "run", "shadow_baseline", "shadow_position",
        ]);
        assert.equal(columns.some(row => row.column_name === "private_fixture"), false);
        const fields = name => columns.filter(row => row.table_name === name).map(row => row.column_name).sort();
        assert.deepEqual(fields("decision_audit"), ["action", "audit_id", "decision_id", "retracts_audit_id"]);
        assert.deepEqual(fields("decision_outbox"), ["audit_id", "delivery_status"]);
        assert.deepEqual(fields("goal"), ["completed_at", "id"]);
        assert.deepEqual(fields("decision_follow_up_goal"), ["decision_id", "goal_id"]);
      };
      await checkStorage();
      // HTTP parity alone cannot detect retained content visible to a database-wide reader.
      const checkHistory = async () => {
        const [row] = await sql`SELECT
          EXISTS (SELECT FROM ostrom_shadow.decision d WHERE to_jsonb(d)::text LIKE '%history-only-%') AS decisions,
          EXISTS (SELECT FROM ostrom_shadow.lane_checkpoints c WHERE to_jsonb(c)::text LIKE '%history-only-%') AS checkpoints`;
        assert.deepEqual({ ...row }, { decisions: false, checkpoints: false });
      };
      await checkHistory();
      const runIds = async () => (await sql`SELECT id FROM ostrom_shadow.run ORDER BY id`).map(row => row.id);
      assert.deepEqual(await runIds(), ["fixture-active"]);
      const manifest = writeFixtureManifest(snapshotPath);
      const client = join(dir, "probe.token");
      const probe = (httpUrl, bearer = token) => {
        writeFileSync(client, bearer, { mode: 0o600 });
        const result = spawnSync(process.execPath, ["--no-warnings",
          fileURLToPath(new URL("./postgres-shadow-probe.mjs", import.meta.url)), "probe-http",
          "--source", snapshotPath, "--manifest", manifest, "--api-url", httpUrl, "--token-file", client],
          { encoding: "utf8", timeout: 15000 });
        assertRedacted(result.stdout + result.stderr, [...secrets, "private-drift", "fixture-thread"], "HTTP comparison");
        return { status: result.status, report: JSON.parse(result.stdout || result.stderr) };
      };
      const ordinary = startReader(t, readerArgs(dsnPath, tokensPath));
      const normalUrl = JSON.parse(await beforeDeadline(ordinary.started, "ordinary reader startup")).httpUrl;
      assert.deepEqual(probe(normalUrl), { status: 1, report: { ok: false, reason: "not_shadow" } });
      ordinary.child.kill("SIGTERM");
      assert.deepEqual(await beforeDeadline(ordinary.closed, "ordinary reader shutdown"), [0, null]);

      // Remove all earlier reader grants before exercising the dedicated shadow profile.
      await sql`REVOKE SELECT ON ALL TABLES IN SCHEMA ostrom FROM ${sql(role)}`;
      await sql`REVOKE USAGE ON SCHEMA ostrom FROM ${sql(role)}`;
      await sql`GRANT USAGE ON SCHEMA ostrom_shadow TO ${sql(role)}`;
      for (const table of [...projectionTables, "platform_schema_version", "shadow_position", "shadow_baseline"]) {
        await sql`GRANT SELECT ON ostrom_shadow.${sql(table)} TO ${sql(role)}`;
      }
      if (process.env.READER_IMAGE_POSTGRES_ID) {
        await t.test("packaged shadow serves the tracked state with only reader mounts", async () => {
          const { checkReaderImage } = await import("./postgres-reader-image.mjs");
          const [position] = await sql`SELECT p.epoch, p.cookie, p.seq, p.token, b.snapshot_sha256
            FROM ostrom_shadow.shadow_position p CROSS JOIN ostrom_shadow.shadow_baseline b`;
          await checkReaderImage({ dsnPath, tokensPath, token, wrongTenant, tenant, asOf, profile: "shadow",
            expected: { state: expected.state, position } });
        });
      }
      const entry = fileURLToPath(new URL("./serve-postgres-shadow.mjs", import.meta.url));
      const child = startReader(t, readerArgs(dsnPath, tokensPath), entry);
      const { httpUrl } = JSON.parse(await beforeDeadline(child.started, "shadow startup"));
      const run = (bearer) => probe(httpUrl, bearer);
      const initial = run();
      assert.equal(initial.status, 0);
      assert.equal(initial.report.attempts[0].source, 0);
      assert.equal(initial.report.attempts[0].contentEqual, true);
      assert.ok(initial.report.attempts[0].httpMs >= 0);
      assert.deepEqual(run(wrongTenant), { status: 1, report: { ok: false, reason: "http_403" } });
      for (const [method, path] of [["GET", "/v1/lanes/checkin"], ["GET", "/v1/lanes/nudges"],
        ["GET", "/v1/hosts"], ["GET", "/v1/agents"],
        ["GET", "/v1/lanes/fixture-lane"], ["GET", "/v1/lanes/fixture-lane/goal"],
        ["GET", "/v1/goals"], ["GET", "/v1/runs"],
        ["GET", "/v1/metrics"], ["GET", "/v1/lanes"], ["GET", "/v1/roster/peers"],
        ["POST", "/v1/checkpoints/self"], ["POST", "/v1/decisions/self/create"],
        ["POST", "/v1/lanes/fixture-lane/goal/self"]]) {
        const response = await fetch(httpUrl + path, { method, headers: { authorization: "Bearer " + readWrite },
          signal: AbortSignal.timeout(5000) });
        assert.equal(response.status, 403);
        await response.text();
      }
      // Excluded text must never enter the sync decoder, which rejects embedded NULs.
      source.exec(`PRAGMA journal_mode = WAL;
        UPDATE run SET failure_count = 56, private_fixture = 'private-sync' || char(0)
        WHERE id = 'fixture-active'`);
      const lag = run();
      assert.equal(lag.status, 3);
      assert.equal(lag.report.attempts.length, 2);
      await syncShadowProjection(source, sql);
      await checkStorage();
      const after = run();
      assert.equal(after.status, 0);
      assert.equal(after.report.attempts[0].shadow, 1);
      source.exec(`UPDATE run SET status = 'completed', completed_at = updated_at WHERE id = 'fixture-active'`);
      await syncShadowProjection(source, sql);
      assert.deepEqual(await runIds(), []);
      assert.equal(run().status, 0);
      source.exec(`UPDATE run SET status = 'running', completed_at = NULL WHERE id = 'fixture-completed'`);
      await syncShadowProjection(source, sql);
      assert.deepEqual(await runIds(), ["fixture-completed"]);
      assert.equal(run().status, 0);
      source.exec(`
        UPDATE decision SET status = 'rejected', decided_by = 'owner', decided_at = created_at,
          answer_json = '"history-only-sync"', rationale = 'history-only-sync'
          WHERE title = 'Synthetic decision';
        INSERT INTO lane_checkpoints (id, lane_id, kind, summary, actor_thread, created_at)
        SELECT 'newer-status', lane_id, kind, 'Replacement checkpoint', actor_thread, '2026-12-21T09:00:00.000Z'
        FROM lane_checkpoints WHERE summary = 'Synthetic checkpoint';
      `);
      await syncShadowProjection(source, sql);
      await checkHistory();
      const [stale] = await sql`SELECT
        EXISTS (SELECT FROM ostrom_shadow.decision WHERE title = 'Synthetic decision') AS decision,
        EXISTS (SELECT FROM ostrom_shadow.lane_checkpoints WHERE summary = 'Synthetic checkpoint') AS checkpoint`;
      assert.deepEqual({ ...stale }, { decision: false, checkpoint: false });
      assert.equal(run().status, 0);
      await sql`UPDATE ostrom_shadow.lane SET name = 'private-drift' WHERE slug = 'fixture-lane'`;
      const drift = run();
      assert.equal(drift.status, 1);
      assert.equal(drift.report.reason, "drift");
      assert.equal(drift.report.attempts.length, 1);
      await sql`UPDATE ostrom_shadow.shadow_baseline SET snapshot_sha256 = repeat('a', 64)`;
      assert.deepEqual(run(), { status: 1, report: { ok: false, reason: "baseline_changed" } });
      child.child.kill("SIGTERM");
      assert.deepEqual(await beforeDeadline(child.closed, "shadow shutdown"), [0, null]);
    });
  } finally {
    try {
      try {
        if (schemaCreated) await sql`DROP SCHEMA ostrom CASCADE`;
      } finally {
        try {
          if (shadowCreated) await sql`DROP SCHEMA ostrom_shadow CASCADE`;
        } finally {
          if (serviceRoleCreated) await sql`DROP ROLE ${sql(serviceRole)}`;
          if (roleCreated) await sql`DROP ROLE ${sql(role)}`;
        }
      }
    } finally {
      try {
        await sql.end({ timeout: 5 });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  }
});
