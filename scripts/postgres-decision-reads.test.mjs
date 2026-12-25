import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import postgres from "postgres";

import { apiError, dispatchPlatformRequest } from "../src/platform/api.ts";
import { createHttpToken } from "../src/platform/http-tokens.ts";
import { loopbackAccess } from "../src/platform/http-routes.ts";
import { createServerWritePolicyConfig, verifyDecisionOwner } from "../src/platform/m4-write-policy.ts";
import { isDecisionReadRoute } from "../src/platform/postgres/decision-reads.ts";
import { startPostgresService } from "../src/platform/postgres/reader.ts";
import { PlatformStore } from "../src/platform/store.ts";
import { importFixtureSnapshot } from "./postgres-snapshot-fixture.mjs";
import { migratePostgresCurrentState } from "./migrate-postgres-inbox.mjs";

const testDsn = process.env.TEST_DATABASE_URL;
const earlier = "2026-12-21T11:00:00.000Z";
const latest = "2026-12-21T12:00:00.000Z";
const actor = { sub: "fixture-subject", email: "owner@example.test" };
const origin = "https://dashboard.example.test";
const decisions = "/v1/decisions";
const waits = "/v1/waits";

function createSnapshot(path) {
  let now = earlier;
  const store = PlatformStore.open(path, { now: () => now });
  const owner = verifyDecisionOwner(actor, createServerWritePolicyConfig({ ownerSub: actor.sub, ownerEmails: [actor.email] }));
  let auditIds;
  try {
    for (const slug of ["alpha", "beta"]) store.createLane({ id: `${slug}-lane`, slug, name: slug });
    const goal = store.setGoal({ id: "fixture-goal", laneId: "alpha-lane", statement: "Ship releases",
      metricName: "Releases", metricTarget: 2 });
    const entry = {
      authority: "owner", category: "release", urgency: "blocking_today", recommendation: "Approve release",
      requestedBy: "fixture-requester", evidence: { references: ["synthetic", null] }, options: ["Approve release", "Defer"],
    };
    const create = (id, fields = {}) => store.createDecision({ ...entry, id, title: `Review ${id}`, ...fields });
    create("approved", { laneId: "alpha-lane", followUpGoalId: goal.id, expiresAt: "2026-12-22T12:00:00.000Z" });
    now = latest;
    create("retracted", { laneId: "alpha-lane" });
    create("deferred", { laneId: "beta-lane", urgency: "digest" });
    create("Z-pending", { laneId: "alpha-lane", title: "Internal fixture\nSecond line" });
    create("a-chief", { authority: "chief_pm", urgency: "incident", title: "12345" });

    const confirm = (id, action) => {
      const { confirmationToken } = store.issueOwnerDecisionChallenge(id, action, owner);
      const decision = store.recordOwnerDecision(id, action, owner, confirmationToken, "Synthetic owner note", origin, null,
        { deliveryPath: "inbox" });
      const audit = store.pendingDecisionDeliveries().find((row) => row.decision_id === id && row.action === decision.status);
      assert(audit);
      return audit.audit_id;
    };
    const approved = confirm("approved", "approve");
    const deferred = confirm("deferred", "defer");
    store.recordDecisionDelivery(deferred, false);
    const original = confirm("retracted", "approve");
    store.recordDecisionDelivery(original, true, latest);
    const retraction = confirm("retracted", "retract");
    auditIds = { approved, deferred, original, retraction };

    for (const hostId of ["z-host", "A-host"]) {
      store.upsertT3HostState({ hostId, label: hostId, mcpUrl: "https://host.example.test/mcp",
        originNamespace: null, connectionState: "disconnected" });
    }
    const wait = (hostId, threadId, requestId, occurredAt = latest, kind = "user_input") => ({
      hostId, threadId, requestId, occurredAt, kind,
    });
    store.recordT3Wait({ ...wait("z-host", "thread", "older", earlier), questions: [{ question: "Synthetic question" }] });
    store.recordT3Wait({ ...wait("A-host", "thread", "a-request"), questions: null });
    store.recordT3Wait({ ...wait("A-host", "thread", "Z-request", latest, "approval"), questions: { choices: ["Allow"] } });
    store.recordT3Wait({ ...wait("A-host", "z-thread", "same-time"), questions: [] });
    store.recordT3Wait({ ...wait("z-host", "thread", "same-time"), questions: [] });
    const resolved = wait("A-host", "thread", "resolved", earlier);
    store.recordT3Wait({ ...resolved, questions: [{ question: "Resolved fixture data" }] });
    store.resolveT3Wait({ ...resolved, occurredAt: latest }, "answered");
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
  return auditIds;
}

test("decision and wait dispatch matches only the supported GET paths", () => {
  for (const path of [decisions, `${decisions}/fixture`, `${decisions}/fixture/verify`, `${decisions}/audit/fixture`, waits]) {
    assert.equal(isDecisionReadRoute(path), true, path);
    assert.equal(loopbackAccess("GET", path), "read", path);
  }
  for (const path of [
    `${decisions}/`, `${decisions}/fixture/verify/`, `${decisions}/audit/`, `${decisions}/fixture/answer`,
    `${decisions}/fixture/decide`, `${decisions}/fixture/follow-up-goal`, `${decisions}/fixture/self-resolve`,
    `${decisions}/fixture/supersede`, `${decisions}/self/create`, `${decisions}/fixture?view=home`,
    "/v1/hayek/decisions/fixture", "/v1/m4/audit", "/v1/m4/decisions/fixture/resolve",
    `${waits}/`, `${waits}/fixture`, `${waits}-extra`,
  ]) {
    assert.equal(isDecisionReadRoute(path), false, path);
  }
});

test("PostgreSQL decision and wait reads match the SQLite HTTP API", {
  skip: !testDsn && "TEST_DATABASE_URL is required for the disposable PostgreSQL fixture",
}, async (t) => {
  const url = URL.canParse(testDsn) ? new URL(testDsn) : null;
  assert(url && ["postgres:", "postgresql:"].includes(url.protocol) &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    url.pathname === "/ostrom_test" && !url.search && !url.hash,
    "TEST_DATABASE_URL must point to a disposable localhost database named ostrom_test");

  const dir = mkdtempSync(join(tmpdir(), "ostrom-decision-reads-"));
  const path = join(dir, "snapshot.sqlite");
  const sql = postgres(testDsn, { max: 1, connect_timeout: 5, onnotice: () => {} });
  let sqlite;
  let service;
  let shadowCreated = false;
  let ostromCreated = false;
  t.after(async () => {
    try {
      await service?.close();
    } finally {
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
          sqlite?.close();
          rmSync(dir, { recursive: true, force: true });
        }
      }
    }
  });

  const [database] = await sql`SELECT current_database() AS name,
    current_setting('server_version_num')::int / 10000 AS version,
    to_regnamespace('ostrom_shadow') IS NULL AND to_regnamespace('ostrom') IS NULL AS schemas_absent`;
  assert.equal(database.name, "ostrom_test");
  assert.equal(database.version, 16);
  assert.equal(database.schemas_absent, true, "A test schema already exists");
  const audits = createSnapshot(path);
  await importFixtureSnapshot(sql, path);
  shadowCreated = true;
  await migratePostgresCurrentState(sql);
  ostromCreated = true;
  sqlite = PlatformStore.open(path);

  const tenant = "decision-read-fixture";
  const httpTokensFile = join(dir, "tokens.json");
  const read = createHttpToken(httpTokensFile, "fixture-read", "read", { tenant }).token;
  const wrongTenant = createHttpToken(httpTokensFile, "fixture-other", "read", { tenant: "other" }).token;
  const write = createHttpToken(httpTokensFile, "fixture-write", "lane-write", { tenant, lane: "alpha" }).token;
  service = await startPostgresService({
    sql, httpListen: "127.0.0.1:0", httpTokensFile,
    env: { OSTROM_DEPLOYMENT_MODE: "fly", OSTROM_TENANT_ID: tenant },
  });

  const http = async (target, bearer, method = "GET") => {
    const headers = bearer ? { authorization: `Bearer ${bearer}` } : {};
    const response = await fetch(service.httpUrl + target, { method, headers });
    return { status: response.status, body: await response.json() };
  };
  const compare = async (target, status = 200) => {
    const expected = await dispatchPlatformRequest(sqlite, "GET", target, async () => {
      assert.fail("GET should not read a body");
    }).catch((error) => {
      const failure = apiError(error);
      return { status: failure.status, body: failure.payload() };
    });
    assert.equal(expected.status, status, target);
    const actual = await http(target, read);
    assert.deepEqual(actual, { status, body: expected.body }, target);
    return actual.body;
  };
  const auditPath = (id) => `${decisions}/audit/${id}`;

  await t.test("lists decisions with ordered IDs, filters, limit and home titles", async () => {
    const all = await compare(decisions);
    assert.deepEqual(all.map(({ id }) => id), ["Z-pending", "a-chief", "deferred", "retracted", "approved"]);
    assert.deepEqual((await compare(`${decisions}?status=pending&status=all&authority=owner&laneId=alpha-lane&limit=02&limit=1`))
      .map(({ id }) => id), ["Z-pending", "retracted"]);
    assert.deepEqual((await compare(`${decisions}?ids=approved,Z-pending&ids=Z-pending,deferred&urgency=blocking_today`))
      .map(({ id }) => id), ["Z-pending", "approved"]);
    assert.deepEqual((await compare(`${decisions}?status=retracted`)).map(({ id }) => id), ["retracted"]);
    assert.deepEqual((await compare(`${decisions}?view=home&status=pending`)).map(({ title }) => title),
      ["Review this decision", "View decision outcome"]);
    for (const query of ["ids=missing", "laneId=", "laneId=alpha-lane%00", "laneId=%27%20OR%201%3D1%20--", "limit=200"]) {
      await compare(`${decisions}?${query}`);
    }
    const overIdLimit = Array(101).fill("approved").join(",");
    for (const query of ["ids=approved,&limit=bad", "ids=", "ids=bad%2Fid", `ids=${overIdLimit}`,
      "status=unknown", "authority=OWNER", "urgency=", "limit=0", "limit=201", "limit=1.5", "limit=9007199254740992"]) {
      await compare(`${decisions}?${query}`, 400);
    }
  });

  await t.test("returns projected decision state, verification and owner audit results", async () => {
    const approved = await compare(`${decisions}/%61pproved`);
    assert.equal(approved.chosenOption, "Approve release");
    assert.equal(approved.ownerDeliveryStatus, "pending");
    assert.equal(approved.followUpGoalId, "fixture-goal");
    assert.equal(approved.followUpGoalStatus, "active");
    assert.equal((await compare(`${decisions}/approved/verify`)).valid, true);
    assert.equal((await compare(`${decisions}/retracted/verify`)).status, "retracted");
    assert.deepEqual(await compare(`${decisions}/missing/verify`),
      { valid: false, status: "not_found", reason: "decision missing not found", decision: null });
    await compare(`${decisions}/missing`, 404);
    await compare(`${decisions}/bad%2Fid/verify`, 400);
    await compare(`${decisions}/%FF`, 400);

    const audit = await compare(auditPath(audits.approved));
    assert.deepEqual(audit.actor, actor);
    assert.deepEqual(Object.keys(audit).sort(), [
      "action", "active", "actor", "audit_id", "confirmed_at", "decision_id", "decision_sha256",
      "delivery_status", "retracted_at", "retracted_audit_id", "wb_msg_id",
    ]);
    assert.equal((await compare(`${auditPath(audits.approved)}?expected_action=approved`)).valid, true);
    assert.equal((await compare(`${auditPath(audits.deferred)}?expected_action=approved`)).valid, false);
    const deferred = await compare(`${auditPath(audits.deferred)}?expected_action=deferred`);
    assert.equal(deferred.valid, true);
    assert.equal(deferred.delivery_status, "pending_retry");
    const original = await compare(`${auditPath(audits.original)}?expected_action=approved`);
    assert.equal(original.active, false);
    assert.equal(original.retracted_audit_id, audits.retraction);
    assert.equal(original.reason, "Decision audit is inactive (retracted)");
    assert.equal((await compare(auditPath(audits.retraction))).active, false);
    await compare(`${auditPath(audits.approved)}?expected_action=rejected`, 400);
    await compare(`${auditPath("missing")}?expected_action=rejected`, 404);
  });

  await t.test("lists open waits in SQLite order and ignores unsupported filter parameters", async () => {
    const open = await compare(waits);
    assert.deepEqual(open.map(({ requestId }) => requestId), ["older", "Z-request", "a-request", "same-time", "same-time"]);
    assert.deepEqual(open[0].questions, [{ question: "Synthetic question" }]);
    assert.deepEqual((await compare(`${waits}?hostId=missing&threadId=missing&limit=02&limit=1`)), open.slice(0, 2));
    await compare(`${waits}?limit=0`, 400);
    await compare(`${waits}?limit=invalid`, 400);
  });

  await t.test("requires read scope in the hosted tenant and leaves privileged routes unavailable", async () => {
    for (const route of [decisions, `${decisions}/approved`, `${decisions}/approved/verify`, auditPath(audits.approved), waits]) {
      assert.equal((await http(route)).status, 401);
      assert.equal((await http(route, wrongTenant)).status, 403);
      assert.equal((await http(route, write)).status, 403);
    }
    assert.equal((await http("/v1/m4/audit", read)).status, 403);
    assert.equal((await http("/v1/hayek/decisions", read)).status, 403);
    assert.equal((await http(decisions, write, "POST")).status, 403);
    assert.equal((await http(`${decisions}/approved/answer`, write, "POST")).status, 403);
  });
});
