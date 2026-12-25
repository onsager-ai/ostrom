import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

import { saveToken } from "../src/connectors/t3/index.ts";
import { PlatformValidationError } from "../src/platform/errors.ts";
import { applyHeldT3Snapshot, collectHeldT3Once, recordHeldT3HostStatus } from "../src/platform/postgres/t3.ts";

const testDsn = process.env.TEST_DATABASE_URL;
const start = Date.parse("2026-12-21T12:00:00.000Z");
const iso = (seconds) => new Date(start + seconds * 1_000).toISOString();
const host = { hostId: "fixture-host", environmentId: "fixture-environment" };

test("PostgreSQL held T3 lifecycle preserves the last successful snapshot", {
  skip: !testDsn && "TEST_DATABASE_URL is required for the disposable PostgreSQL fixture",
}, async (t) => {
  const url = URL.canParse(testDsn) ? new URL(testDsn) : null;
  assert(url && ["postgres:", "postgresql:"].includes(url.protocol) &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    url.pathname === "/ostrom_test" && !url.search && !url.hash,
    "TEST_DATABASE_URL must point to a disposable localhost database named ostrom_test");

  const options = { max: 1, connect_timeout: 5, onnotice: () => {} };
  const sql = postgres(testDsn, options);
  const concurrent = postgres(testDsn, options);
  let created = false;
  t.after(async () => {
    try {
      if (created) await sql`DROP SCHEMA ostrom CASCADE`;
    } finally {
      await Promise.all([sql.end({ timeout: 5 }), concurrent.end({ timeout: 5 })]);
    }
  });
  const [database] = await sql`SELECT current_database() AS name,
    current_setting('server_version_num')::int / 10000 AS version,
    to_regnamespace('ostrom') IS NULL AS schema_absent`;
  assert.deepEqual(database, { name: "ostrom_test", version: 16, schema_absent: true });
  await sql.begin(async (tx) => {
    for (const migration of ["001-inbox", "002-decisions", "003-current-state", "005-t3"]) {
      await tx.file(fileURLToPath(new URL("../src/platform/postgres/" + migration + ".sql", import.meta.url)));
    }
  });
  created = true;

  await sql`INSERT INTO ostrom.t3_host_state (host_id, environment_id, label, mcp_url, web_url,
    origin_namespace, server_version, connection_state, token_expires_at, last_reconciled_at,
    last_event_at, consecutive_failures, updated_at, partial_coverage)
    VALUES (${host.hostId}, ${host.environmentId}, 'Fixture', 'https://fixture.example/mcp',
      'https://fixture.example/', 'fixture-origin', '0.1', 'connected', ${iso(50)},
      ${iso(1)}, ${iso(2)}, 0, ${iso(2)}, 1)`;
  const readHost = async () => (await sql`SELECT * FROM ostrom.t3_host_state`)[0];
  const initial = await readHost();
  const connecting = { connectionState: "connecting" };
  const stale = { connectionState: "stale", consecutiveFailures: 1 };
  const disconnected = { connectionState: "disconnected" };

  for (const binding of [{ ...host, hostId: "unknown" }, { ...host, environmentId: "wrong" }]) {
    await assert.rejects(recordHeldT3HostStatus(sql, binding, connecting, iso(3)), /unknown host binding/);
  }
  await assert.rejects(recordHeldT3HostStatus(sql, host, connecting, iso(2)), /Stale T3 host status/);
  await assert.rejects(recordHeldT3HostStatus(sql, host, { connectionState: "connected" }, iso(3)),
    PlatformValidationError);
  assert.deepEqual(Array.from(await sql`SELECT * FROM ostrom.t3_host_state`), [initial]);

  await recordHeldT3HostStatus(sql, host, { ...connecting, tokenExpiresAt: iso(60) }, iso(3));
  let expected = { ...initial, connection_state: "connecting", token_expires_at: iso(60), updated_at: iso(3) };
  assert.deepEqual(await readHost(), expected);
  await recordHeldT3HostStatus(sql, host, { ...stale, lastError: "synthetic sensitive server response" }, iso(5));
  expected = { ...expected, connection_state: "stale", consecutive_failures: "1",
    last_error: "T3 connection or reconciliation failed", updated_at: iso(5) };
  assert.deepEqual(await readHost(), expected);
  await assert.rejects(applyHeldT3Snapshot(sql, host, [], iso(4)), /Stale T3 snapshot/);
  assert.deepEqual(await readHost(), expected);

  await recordHeldT3HostStatus(sql, host, {
    connectionState: "auth_expired", tokenExpiresAt: null, consecutiveFailures: 2,
  }, iso(6));
  expected = { ...expected, connection_state: "auth_expired", token_expires_at: null, consecutive_failures: "2",
    last_error: "T3 authorization unavailable or expired", updated_at: iso(6) };
  assert.deepEqual(await readHost(), expected);
  await recordHeldT3HostStatus(sql, host, disconnected, iso(7));
  expected = { ...expected, connection_state: "disconnected", updated_at: iso(7) };
  assert.deepEqual(await readHost(), expected);

  const [older, newer] = await Promise.allSettled([
    recordHeldT3HostStatus(sql, host, stale, iso(8)),
    applyHeldT3Snapshot(concurrent, host, [], iso(9)),
  ]);
  if (older.status === "rejected") assert.match(older.reason.message, /Stale T3 host status/);
  assert.deepEqual(newer, { status: "fulfilled", value: undefined });
  expected = { ...expected, connection_state: "connected", consecutive_failures: "0", last_error: null,
    last_reconciled_at: iso(9), updated_at: iso(9) };
  assert.deepEqual(await readHost(), expected);
  await assert.rejects(recordHeldT3HostStatus(sql, host, disconnected, iso(8)), /Stale T3 host status/);
  assert.deepEqual(await readHost(), expected);

  await t.test("collector checks the binding and awaits a terminal status before returning", async (t) => {
    const tokensDir = await mkdtemp(join(tmpdir(), "ostrom-held-t3-"));
    t.after(() => rm(tokensDir, { recursive: true, force: true }));
    const target = { id: host.hostId, label: "Fixture", mcpUrl: initial.mcp_url };
    const requested = [];
    let reply;
    t.mock.method(globalThis, "fetch", async (url, init) => {
      assert.equal(String(url), target.mcpUrl);
      assert.equal(init.headers.authorization, "Bearer fixture");
      const rpc = JSON.parse(init.body);
      assert.equal(rpc.method, "tools/call");
      requested.push(rpc.params);
      const data = await reply(rpc.params, init.signal);
      if (data instanceof Response) return data;
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { structuredContent: data, content: [] } });
    });
    const collect = (seconds, { signal, config = target } = {}) => collectHeldT3Once(sql, config, {
      tokensDir, now: () => Date.parse(iso(seconds)), signal,
    });
    assert.deepEqual(await collect(10, { config: { ...target, mcpUrl: "https://other.example/mcp" } }),
      { status: "blocked", reason: "binding" });
    assert.deepEqual(await readHost(), expected);
    assert.deepEqual(await collect(11), { status: "blocked", reason: "authorization" });
    assert.deepEqual(requested, []);
    assert.equal((await readHost()).connection_state, "auth_expired");
    assert.equal((await readHost()).last_reconciled_at, iso(9));

    await saveToken(host.hostId, { accessToken: "fixture", expiresAt: Date.parse(iso(100)) }, tokensDir);
    reply = () => ({ environmentId: "elsewhere" });
    assert.deepEqual(await collect(12), { status: "blocked", reason: "environment" });
    assert.deepEqual(requested.map(({ name }) => name), ["t3_environment_read"]);
    assert.equal((await readHost()).connection_state, "stale");
    assert.equal((await readHost()).last_reconciled_at, iso(9));

    reply = ({ name }) => name === "t3_environment_read"
      ? { environmentId: host.environmentId } : new Response("fixture transport error", { status: 503 });
    assert.deepEqual(await collect(13), { status: "failed", reason: "observation" });
    assert.equal((await readHost()).consecutive_failures, "3");
    assert.equal((await readHost()).last_error, "T3 connection or reconciliation failed");
    assert.equal((await readHost()).last_reconciled_at, iso(9));

    const arrived = Promise.withResolvers();
    const abort = new AbortController();
    reply = (_, signal) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      arrived.resolve();
    });
    const pending = collect(14, { signal: abort.signal });
    await arrived.promise;
    assert.equal((await readHost()).connection_state, "connecting");
    abort.abort();
    assert.deepEqual(await pending, { status: "cancelled" });
    assert.equal((await readHost()).connection_state, "disconnected");
    assert.equal((await readHost()).last_reconciled_at, iso(9));

    requested.length = 0;
    const thread = { threadId: "fixture-thread", title: "Fixture Thread", status: "running",
      updatedAt: iso(14), activeRunId: "live", latestRunId: "live", pendingRequestCount: 0 };
    reply = ({ name }) => {
      if (name === "t3_environment_read") return { environmentId: host.environmentId };
      if (name === "t3_thread_list") return { threads: [thread], nextCursor: null };
      assert.equal(name, "t3_thread_read");
      return { thread, recentRuns: [
        { runId: "live", status: "running", model: "fixture", startedAt: iso(14), completedAt: null },
        { runId: "historical", status: "failed", model: "fixture", startedAt: iso(10), completedAt: iso(12) },
      ] };
    };
    assert.deepEqual(await collect(15), { status: "collected", threads: 1, missingThreads: 0 });
    assert.deepEqual(requested.map(({ name }) => name), ["t3_environment_read", "t3_thread_list", "t3_thread_read"]);
    assert.deepEqual(Array.from(await sql`SELECT status, external_run_ref FROM ostrom.run`),
      [{ status: "running", external_run_ref: "live" }]);
    const saved = await readHost();
    assert.equal(saved.connection_state, "connected");
    assert.equal(saved.consecutive_failures, "0");
    assert.equal(saved.last_error, null);
    assert.equal(saved.last_reconciled_at, new Date(Date.parse(iso(15)) + 1).toISOString());
    assert.equal(saved.last_event_at, initial.last_event_at);
    assert.equal(saved.partial_coverage, "1");
  });
});

test("held collector CLI rejects missing arguments and unavailable inputs without disclosing paths", () => {
  const entry = fileURLToPath(new URL("./collect-postgres-t3.mjs", import.meta.url));
  const run = (args) => spawnSync(process.execPath, ["--no-warnings", entry, ...args], { encoding: "utf8", timeout: 5000 });
  const missing = run(["--host", "fixture"]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /^Usage:/);
  const inaccessible = run(["--host", "fixture", "--hosts-config", "/missing-fixture/hosts",
    "--tokens-dir", "/missing-fixture/tokens", "--dsn-file", "/missing-fixture/connection"]);
  assert.equal(inaccessible.status, 1);
  assert.equal(inaccessible.stdout, "");
  assert.equal(inaccessible.stderr.trim(), "PostgreSQL T3 collector failed");
});
