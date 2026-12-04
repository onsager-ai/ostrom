import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { request } from "node:http";
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { startPlatformApiServer } from "./api.ts";
import { runPlatformCli } from "./cli.ts";
import { startPlatformDashboard } from "./dashboard.ts";
import { fixtureAccess } from "./m4-adapter.fixture.ts";
import { PlatformStore } from "./store.ts";

const publicUrl = "https://ostrom.example";
const appOrigin = "https://app.example";
const evilOrigin = "https://evil.example";
const ownerEmail = "owner@example.test";
const ownerSub = "fixture-owner-subject";
const confirmations = "/v1/m4/confirmations";
const assertionHeader = "cf-access-jwt-assertion";

function send(base: URL, method: string, path: string, headers: OutgoingHttpHeaders, data?: object) {
  const supplied = Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== undefined));
  return new Promise<{ status: number | undefined; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = request(base, { path, method, headers: supplied }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body }));
      response.on("error", reject);
    });
    req.on("error", reject);
    req.end(data === undefined ? undefined : JSON.stringify(data));
  });
}

function corsHeaders(headers: IncomingHttpHeaders) {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => name.startsWith("access-control-")));
}

const credentialedCors = {
  "access-control-allow-origin": appOrigin,
  "access-control-allow-credentials": "true",
};

test("credentialed CORS is limited to the configured decision routes and preserves owner authentication", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ostrom-decision-cors-"));
  const socketPath = join(dir, "api.sock");
  const dbPath = join(dir, "platform.db");
  const store = PlatformStore.open(dbPath);
  let closeApi: (() => Promise<void>) | undefined;
  let closeDashboard: (() => Promise<void>) | undefined;
  t.after(async () => {
    await closeDashboard?.();
    await closeApi?.();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const access = fixtureAccess();
  const api = await startPlatformApiServer({
    store, socketPath, fetchAccessJwks: access.options.fetchJwks,
    env: {
      ...access.env, XDG_STATE_HOME: dir, OSTROM_T3_TOKEN_PATH: join(dir, "missing-t3-token"),
      OSTROM_M4_OWNER_EMAILS: ownerEmail, OSTROM_M4_OWNER_SUB: ownerSub,
      OSTROM_M4_CHIEF_PM_SESSION_ID: "fixture-chief", OSTROM_M4_CHIEF_PM_ENVIRONMENT_ID: "fixture-environment",
    },
  });
  closeApi = api.close;
  const dashboard = await startPlatformDashboard({
    socketPath, publicUrl, allowedDecisionOrigins: [appOrigin], cfAccess: access.options,
  });
  closeDashboard = dashboard.close;

  const base = new URL(dashboard.url);
  const decision = store.createDecision({
    authority: "owner", category: "release", urgency: "digest", title: "Review release",
    recommendation: "Ship after review", requestedBy: "fixture-team",
  });
  const list = "/v1/decisions";
  const detail = `${list}/${decision.id}`;
  const resolve = `/v1/m4/decisions/${decision.id}/resolve`;
  const retract = `/v1/m4/decisions/${decision.id}/retract`;
  const deniedPaths = [`${detail}/verify`, `${list}/audit/fixture-audit`, "/v1/dashboard",
    "/v1/m4/hosts/pair/start", "/v1/m4/hosts", "/v1/m4/sessions/send", "/v1/m4/audit"];
  const headers = { host: new URL(publicUrl).host, origin: appOrigin };
  const readHeaders = { ...headers, [assertionHeader]: access.assertion(ownerEmail, { sub: ownerSub }) };
  const writeHeaders = {
    ...readHeaders, "sec-fetch-site": "same-site", "content-type": "application/json; charset=utf-8", "x-ostrom-decision": "1",
  };
  const post = (path: string, data: object, extra: OutgoingHttpHeaders = {}) =>
    send(base, "POST", path, { ...writeHeaders, ...extra }, data);

  await t.test("preflights require a listed origin, the public host, and an exact decision path", async () => {
    const preflight = (path: string, method: string, extra: OutgoingHttpHeaders = {}) => send(base, "OPTIONS", path, {
      ...headers, "access-control-request-method": method,
      ...(method === "POST" ? { "access-control-request-headers": "content-type,x-ostrom-decision" } : {}),
      ...extra,
    });
    for (const [path, method] of [[list, "GET"], [detail, "GET"], [confirmations, "POST"], [resolve, "POST"], [retract, "POST"]] as const) {
      const allowed = await preflight(path, method);
      assert.equal(allowed.status, 204, path);
      assert.equal(allowed.body, "");
      assert.equal(allowed.headers.vary, "Origin");
      assert.deepEqual(corsHeaders(allowed.headers), {
        ...credentialedCors,
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "Content-Type, X-Ostrom-Decision",
        "access-control-max-age": "600",
      });
      for (const extra of [{ origin: evilOrigin }, { origin: "https://app.example:8443" }, { host: "other.example" }]) {
        const denied = await preflight(path, method, extra);
        assert.equal(denied.status, 405, path);
        assert.deepEqual(corsHeaders(denied.headers), {});
      }
    }
    for (const path of [...deniedPaths, `${resolve}/`]) {
      const denied = await preflight(path, "POST");
      assert.equal(denied.status, 405, path);
      assert.deepEqual(corsHeaders(denied.headers), {});
    }
  });

  await t.test("Access-authenticated decision reads include CORS on success and errors", async () => {
    for (const [path, status] of [[list, 200], [detail, 200], [`${list}/missing`, 404]] as const) {
      const response = await send(base, "GET", path, readHeaders);
      assert.equal(response.status, status, path);
      assert.deepEqual(corsHeaders(response.headers), credentialedCors);
      assert.equal(response.headers.vary, "Origin, Accept-Encoding");
    }
    const unauthenticated = await send(base, "GET", detail, headers);
    assert.equal(unauthenticated.status, 403);
    assert.deepEqual(corsHeaders(unauthenticated.headers), credentialedCors);
    for (const path of deniedPaths) {
      const denied = await send(base, "GET", path, readHeaders);
      assert.equal(denied.status, 403, path);
      assert.deepEqual(corsHeaders(denied.headers), {});
    }
    const deniedOrigin = await send(base, "GET", detail, { ...readHeaders, origin: evilOrigin });
    assert.equal(deniedOrigin.status, 403);
    assert.deepEqual(corsHeaders(deniedOrigin.headers), {});
  });

  const prepare = { action: "decision_defer", decisionId: decision.id };
  await t.test("only owner decision actions receive cross-origin write access", async () => {
    for (const [path, body] of [[confirmations, { action: "session_send" }], [resolve, { action: "external_inbox_approve" }],
      ["/v1/m4/hosts/pair/start", {}], ["/v1/m4/sessions/send", {}]] as const) {
      for (const fetchSite of ["same-site", "same-origin"]) {
        const denied = await post(path, body, { "sec-fetch-site": fetchSite });
        assert.equal(denied.status, 403, path);
        assert.deepEqual(corsHeaders(denied.headers), {});
      }
    }
    for (const extra of [{ origin: evilOrigin }, { origin: publicUrl }, { host: "other.example" }]) {
      const denied = await post(confirmations, prepare, extra);
      assert.equal(denied.status, 403);
      assert.deepEqual(corsHeaders(denied.headers), {});
    }
    for (const extra of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": undefined },
      { "content-type": "text/plain" }, { "x-ostrom-decision": undefined }, { "x-ostrom-decision": "2" }]) {
      const denied = await post(confirmations, prepare, extra);
      assert.equal(denied.status, 403);
      assert.deepEqual(corsHeaders(denied.headers), credentialedCors);
      assert.equal(denied.headers.vary, "Origin");
    }
    const sameOriginMetadata = await post(confirmations, prepare, { "sec-fetch-site": "same-origin" });
    assert.equal(sameOriginMetadata.status, 200);
    assert.deepEqual(corsHeaders(sameOriginMetadata.headers), credentialedCors);
  });

  await t.test("same-site owner deferral records the exact client origin and returns the note", async () => {
    const deniedAssertions = [undefined, "invalid-jwt", access.assertion(ownerEmail),
      access.assertion("viewer@example.test", { sub: ownerSub }), access.assertion(ownerEmail, { sub: "other-subject" })];
    for (const assertion of deniedAssertions) {
      const denied = await post(confirmations, prepare, { [assertionHeader]: assertion });
      assert.equal(denied.status, 403);
      assert.deepEqual(corsHeaders(denied.headers), credentialedCors);
    }
    const challenge = await post(confirmations, prepare);
    assert.equal(challenge.status, 200);
    assert.deepEqual(corsHeaders(challenge.headers), credentialedCors);
    assert.equal(challenge.headers.vary, "Origin, Accept-Encoding");
    const { confirmationToken } = JSON.parse(challenge.body) as { confirmationToken: string };
    assert.match(confirmationToken, /^[A-Za-z0-9_-]{43}$/);

    const note = "Follow-up: check details";
    const resolution = { action: "defer", note, confirmationToken };
    for (const assertion of deniedAssertions) {
      const denied = await post(resolve, resolution, { [assertionHeader]: assertion });
      assert.equal(denied.status, 403);
      assert.deepEqual(corsHeaders(denied.headers), credentialedCors);
    }
    const decided = await post(resolve, resolution, { "x-ostrom-dashboard-origin": evilOrigin });
    assert.equal(decided.status, 200);
    assert.deepEqual(corsHeaders(decided.headers), credentialedCors);
    assert.equal(decided.headers.vary, "Origin, Accept-Encoding");
    const response = await send(base, "GET", detail, readHeaders);
    assert.equal(response.status, 200);
    assert.deepEqual(corsHeaders(response.headers), credentialedCors);
    const { status, rationale } = JSON.parse(response.body) as { status: string; rationale: string };
    assert.equal(status, "deferred");
    assert.equal(rationale, note);

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const audit = db.prepare("SELECT client_origin FROM decision_audit WHERE decision_id = ? AND action = 'deferred'").get(decision.id);
      assert.equal(audit?.["client_origin"], appOrigin);
    } finally {
      db.close();
    }

    const retractChallenge = await post(confirmations, { action: "decision_retract", decisionId: decision.id });
    assert.equal(retractChallenge.status, 200);
    const retracted = await post(retract, JSON.parse(retractChallenge.body) as { confirmationToken: string });
    assert.equal(retracted.status, 200);
    assert.deepEqual(corsHeaders(retracted.headers), credentialedCors);
  });
});

test("the dashboard CLI validates allowed decision origins from the flag and environment", async () => {
  const accessFlags = ["--public-url", publicUrl, "--cf-access-team-domain", "https://fixture-team.cloudflareaccess.com",
    "--cf-access-aud", "fixture-audience"];
  async function run(args: string[], env: NodeJS.ProcessEnv = {}) {
    let stderr = "";
    const code = await runPlatformCli(["daemon", "dashboard", ...args], {
      env, stdout: { write: () => assert.fail("invalid dashboard configuration started a listener") },
      stderr: { write: (text) => { stderr += text; } },
    });
    assert.notEqual(code, 0);
    return stderr;
  }
  for (const origin of ["*", "https://*.example", "https://%2A.example", "http://app.example", `${appOrigin}/`, `${appOrigin}/path`,
    `${appOrigin}?x=1`, `${appOrigin}#hash`, "https://user@app.example", `${appOrigin}:`, `${appOrigin}:invalid`, `${appOrigin},`]) {
    assert.match(await run([...accessFlags, "--allowed-decision-origins", origin]), /allowed decision origin must be an HTTPS origin/);
  }
  assert.match(await run(["--allowed-decision-origins", appOrigin]), /require --public-url/);
  assert.match(await run([], { OSTROM_ALLOWED_DECISION_ORIGINS: appOrigin }), /require --public-url/);
  assert.match(await run(accessFlags, { OSTROM_ALLOWED_DECISION_ORIGINS: "https://staging.example, *" }), /must be an HTTPS origin/);
  assert.match(await run([...accessFlags, "--allowed-decision-origins", "*"], { OSTROM_ALLOWED_DECISION_ORIGINS: appOrigin }), /must be an HTTPS origin/);
});
