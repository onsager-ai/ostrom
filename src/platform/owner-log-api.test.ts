import assert from "node:assert/strict";
import { chmodSync, chownSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import type { RequestOptions } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startPlatformApiServer } from "./api.ts";
import { capabilities } from "./capabilities.ts";
import { startPlatformDashboard } from "./dashboard.ts";
import { fixtureAccess } from "./m4-adapter.fixture.ts";
import { createOperatorMcpHandler } from "./mcp.ts";
import { checkOwnerLogCustody } from "./owner-log-custody.ts";
import { PlatformStore } from "./store.ts";

const root = "/v1/owner-log";
const entries = root + "/entries";
const entryId = "ol_0123456789abcdef01234567";
const detail = entries + "/" + entryId;
const privacy = detail + "/privacy";
const origin = "https://dashboard.example.test";
const search = "fixture-secret-search";
const entryText = "Fixture confidential entry text";
const captured = "2026-02-01T08:00:00Z";
const generated = "2026-02-01T09:00:00Z";
const schema = "semon-owner-log/v1";
const cacheControl = "cache-control";
const assertion = "cf-access-jwt-assertion";

function send(target: RequestOptions, method: string, path: string, headers: Record<string, string> = {}, body?: string) {
  return new Promise<{ status: number | undefined; cache: string | undefined; text: string }>((resolve, reject) => {
    const req = request({ ...target, method, path, headers: {
      ...headers, ...(body === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }),
    } }, (response) => {
      response.setEncoding("utf8");
      let text = "";
      response.on("data", (chunk: string) => { text += chunk; });
      response.once("end", () => resolve({ status: response.statusCode, cache: response.headers[cacheControl], text }));
      response.once("error", reject);
    });
    req.once("error", reject);
    req.end(body);
  });
}

test("custody requires a directory owned by a different effective UID", () => {
  const inputs = { geteuid: () => 1000, statSync: () => ({ uid: 1001, isDirectory: () => true }), agentSessionDir: "/fixture" };
  assert.deepEqual(checkOwnerLogCustody(inputs), { ready: true });
  assert.deepEqual(checkOwnerLogCustody({ ...inputs, geteuid: undefined }), { ready: false });
  assert.deepEqual(checkOwnerLogCustody({ ...inputs, geteuid: () => 1001 }), { ready: false });
  assert.deepEqual(checkOwnerLogCustody({ ...inputs, statSync: () => { throw new Error("missing"); } }), { ready: false });
  assert.deepEqual(checkOwnerLogCustody({ ...inputs, statSync: () => ({ uid: 1001, isDirectory: () => false }) }), { ready: false });
});

test("owner-log dashboard and socket enforce custody, identity, origin and live reads", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ostrom-owner-log-"));
  const dbPath = join(dir, "platform.sqlite");
  const socketPath = join(dir, "platform.sock");
  const tokenFile = join(dir, "owner-log-token.json");
  const token = "fixture-owner-log-bearer";
  const ownDirectory = join(dir, "agent");
  mkdirSync(ownDirectory);
  let otherDirectory = "/";
  if (statSync(otherDirectory).uid === process.geteuid?.()) {
    otherDirectory = join(dir, "other");
    mkdirSync(otherDirectory);
    chownSync(otherDirectory, 1, 1);
  }
  writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  const store = PlatformStore.open(dbPath);
  const access = fixtureAccess();
  const env = { ...access.env, OSTROM_AGENT_SESSION_DIR: ownDirectory, OSTROM_SEMON_OWNER_LOG_TOKEN_FILE: tokenFile };
  const requests: { path: string; query: URLSearchParams; method: string | undefined; body: RequestInit["body"] }[] = [];
  let isPrivate = false;
  let upstream: "ok" | "error" | "bad-json" | "timeout" = "ok";
  const deniedLogs = t.mock.method(console, "error", () => {});
  const ownerLogOptions = {
    env, ownerLogBaseUrl: "https://semon.example.test", timeoutMs: 50,
    fetcher: (async (input, init) => {
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer " + token);
      assert.equal(init?.redirect, "error");
      const url = new URL(String(input));
      const { pathname: path, searchParams: query } = url;
      requests.push({ path, query, method: init?.method, body: init?.body });
      if (upstream === "error") throw new Error(url.href + " " + entryText + " " + token);
      if (upstream === "bad-json") return new Response(entryText);
      if (upstream === "timeout") {
        return new Promise<Response>((_resolve, reject) => {
          const keepAlive = setTimeout(() => {}, 200);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(keepAlive);
            reject(new Error(url.href));
          }, { once: true });
        });
      }
      const sentEntry = { entryId, private: isPrivate, excerpt: entryText, capturedAt: captured };
      const metadata = { schema, generatedAt: generated };
      switch (path) {
        case "/api/owner-log/entries":
          return Response.json({ ...metadata, latestCapturedAt: captured, nextCursor: "fixture-cursor", gapCount: 1,
            entries: isPrivate && query.get("includePrivate") !== "true" ? [] : [sentEntry] });
        case "/api/owner-log/entries/" + entryId:
          return Response.json({ ...metadata, entry: sentEntry });
        case "/api/owner-log/entries/" + entryId + "/privacy":
          isPrivate = (JSON.parse(String(init?.body)) as { private: boolean }).private;
          return Response.json({ schema, entryId, private: isPrivate, updatedAt: generated });
        case "/api/owner-log/gaps":
          return Response.json({ ...metadata, gaps: [{ kind: "fixture-gap" }] });
        default:
          return new Response(null, { status: 404 });
      }
    }) satisfies typeof fetch,
  };
  let closeApi: (() => Promise<void>) | undefined;
  let closeDashboard: (() => Promise<void>) | undefined;
  let closeUnverified: (() => Promise<void>) | undefined;
  t.after(async () => {
    await closeDashboard?.();
    await closeUnverified?.();
    await closeApi?.();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  closeApi = (await startPlatformApiServer({ store, socketPath, fetchAccessJwks: access.options.fetchJwks, env, ownerLogOptions })).close;
  const dashboard = await startPlatformDashboard({ socketPath, publicUrl: origin, cfAccess: access.options, ownerLogDbPath: dbPath, ownerLogOptions });
  closeDashboard = dashboard.close;
  const base = new URL(dashboard.url);
  const browser = { hostname: base.hostname, port: base.port };
  const decision = store.createDecision({
    authority: "owner", category: "release", urgency: "digest", title: "Review release",
    recommendation: "Wait for review", requestedBy: "fixture-team",
  });
  const link = detail + "/decisions/" + decision.id;
  const jwt = access.assertion("owner@example.test");
  const headers = { host: new URL(origin).host, [assertion]: jwt };
  const sameOrigin = { ...headers, origin };
  const writes = [["PUT", privacy, '{"private":true}'], ["POST", link, undefined], ["DELETE", link, undefined]] as const;

  async function checked(result: ReturnType<typeof send>, status: number, code?: string) {
    const reply = await result;
    assert.equal(reply.status, status, reply.text);
    assert.equal(reply.cache, "no-store");
    const value = JSON.parse(reply.text);
    if (code !== undefined) assert.deepEqual(value, { error: code, code });
    return value;
  }
  const web = (method: string, path: string, supplied: Record<string, string> = headers, body?: string) => send(browser, method, path, supplied, body);
  const socket = (method: string, path: string, body?: string) => send({ socketPath }, method, path, sameOrigin, body);

  for (const invalid of ["forged", "", access.assertion(" "), access.assertion("owner@example.test", { aud: "wrong" }),
    access.assertion("owner@example.test", { exp: Date.now() / 1000 - 1 }),
    access.assertion("owner@example.test", { common_name: "fixture-service" })]) {
    await checked(web("GET", entries, { ...headers, [assertion]: invalid }), 403, "forbidden");
  }
  const unverified = await startPlatformDashboard({ socketPath });
  closeUnverified = unverified.close;
  const unverifiedBase = new URL(unverified.url);
  await checked(send({ hostname: unverifiedBase.hostname, port: unverifiedBase.port }, "GET", entries, headers), 403, "forbidden");

  for (const blockedDirectory of [ownDirectory, join(dir, "missing")]) {
    env.OSTROM_AGENT_SESSION_DIR = blockedDirectory;
    await checked(web("GET", entries + "?includePrivate=true"), 503, "custody-not-ready");
    await checked(web("GET", detail + "?includePrivate=true"), 503, "custody-not-ready");
    for (const [method, path, body] of writes) await checked(web(method, path, sameOrigin, body), 503, "custody-not-ready");
    for (const path of [entries, detail, root + "/gaps"]) await checked(socket("GET", path), 503, "custody-not-ready");
    assert.deepEqual((await checked(web("GET", entries), 200)).entries[0].linkedDecisionIds, []);
    assert.equal(requests.at(-1)?.query.get("includePrivate"), "false");
    assert.ok(!(await checked(web("GET", detail), 200)).entry.private);
    assert.deepEqual((await checked(web("GET", root + "/gaps"), 200)).gaps, [{ kind: "fixture-gap" }]);
  }
  const filters = new URLSearchParams({
    since: "2026-02-01", until: "2026-02-02", q: search, kind: "message", ids: entryId,
    cursor: "fixture-cursor", limit: "2", includePrivate: "false",
  });
  const page = await checked(web("GET", entries + "?" + filters), 200);
  assert.deepEqual(page, { schema, generatedAt: generated, latestCapturedAt: captured, nextCursor: "fixture-cursor", gapCount: 1,
    entries: [{ entryId, private: false, excerpt: entryText, capturedAt: captured, linkedDecisionIds: [] }] });
  assert.deepEqual(requests.at(-1)?.query, filters);
  isPrivate = true;
  await checked(web("GET", detail), 404, "owner-log-entry-not-found");
  assert.deepEqual((await checked(web("GET", entries), 200)).entries, []);

  env.OSTROM_AGENT_SESSION_DIR = otherDirectory;
  await checked(web("PATCH", privacy, sameOrigin), 405, "method-not-allowed");
  await checked(web("GET", root + "/unknown"), 404, "not-found");
  await checked(web("GET", entries + "/invalid"), 400, "invalid-owner-log-entry-id");
  assert.equal((await checked(web("GET", entries + "?includePrivate=true"), 200)).entries[0].private, true);
  assert.equal((await checked(web("GET", detail), 200)).entry.private, true);
  for (const [method, path, body] of writes) {
    await checked(web(method, path, headers, body), 403, "forbidden");
    await checked(web(method, path, { ...headers, origin: "https://other.example.test" }, body), 403, "forbidden");
    await checked(socket(method, path, body), 403, "forbidden");
  }
  await checked(socket("GET", entries + "?includePrivate=true"), 403, "forbidden");
  await checked(socket("GET", detail + "?includePrivate=true"), 403, "forbidden");
  await checked(socket("GET", detail), 404, "owner-log-entry-not-found");
  chmodSync(socketPath, 0o660);
  await checked(socket("GET", entries), 403, "forbidden");
  chmodSync(socketPath, 0o600);
  await checked(web("PUT", privacy, sameOrigin, '{"private":"fixture-private-text"'), 400, "invalid-owner-log-privacy");
  assert.deepEqual(await checked(web("PUT", privacy, sameOrigin, '{"private":false}'), 200),
    { schema, entryId, private: false, updatedAt: generated });
  assert.deepEqual(requests.at(-1)?.body, '{"private":false}');
  assert.equal((await checked(socket("GET", detail), 200)).entry.private, false);
  await checked(web("POST", link, sameOrigin), 200);
  await checked(web("POST", link, sameOrigin), 200);
  assert.deepEqual((await checked(web("GET", detail), 200)).entry.linkedDecisionIds, [decision.id]);
  assert.deepEqual((await checked(web("GET", entries), 200)).entries[0].linkedDecisionIds, [decision.id]);

  // These surfaces still return ordinary decisions with a pointer present in the database.
  for (const path of ["/v1/decisions", "/v1/decisions/" + decision.id, "/v1/dashboard", "/v1/health/summary", "/v1/digest"]) {
    const reply = await socket("GET", path);
    assert.equal(reply.status, 200, reply.text);
    assert.doesNotMatch(reply.text, /owner_log_decision_links|entry_id|linkedDecisionIds|owner-log\/entries/);
    assert.ok(!reply.text.includes(entryId) && !reply.text.includes(entryText));
  }
  const mcp = createOperatorMcpHandler({ store, env: { OSTROM_MCP_WRITES: "1" } });
  const rpc = (method: string, params?: object) => mcp({ jsonrpc: "2.0", id: 1, method, params });
  assert.doesNotMatch(JSON.stringify(await rpc("tools/list")), /owner_log_|owner-log/);
  for (const capability of capabilities.filter(({ domain }) => domain === "Owner log")) {
    assert.match(JSON.stringify(await rpc("tools/call", { name: capability.name })), /Unknown tool/);
  }
  const decisions = JSON.stringify(await rpc("tools/call", { name: "list_open_decisions" }));
  assert.ok(decisions.includes(decision.id));
  assert.doesNotMatch(decisions, /owner_log_decision_links|entry_id|linkedDecisionIds/);
  assert.ok(!decisions.includes(entryId));

  assert.deepEqual(await checked(web("DELETE", link, sameOrigin), 200), { linkedDecisionIds: [] });
  for (const failure of ["error", "bad-json", "timeout"] as const) {
    upstream = failure;
    await checked(web("GET", entries + "?q=" + search), 503, "owner-log-unavailable");
  }
  const logged = JSON.stringify(deniedLogs.mock.calls.map(({ arguments: args }) => args));
  for (const sensitive of [search, entryText, token, "fixture-private-text"]) assert.ok(!logged.includes(sensitive));
  upstream = "ok";
  chmodSync(tokenFile, 0o640);
  const calls = requests.length;
  await checked(web("GET", entries), 503, "owner-log-unavailable");
  assert.equal(requests.length, calls);
});

test("the owner-log client requires its own URL and mode 0600 credential", async () => {
  const { createSemonOwnerLogClient } = await import("./semon-owner-log-client.ts");
  const onlyOtherCredentials = {
    OSTROM_SEMON_BASE_URL: "https://semon.example.test", OSTROM_SEMON_TOKEN_FILE: "/fixture-token",
    OSTROM_SEMON_OWNER_LOG_TOKEN: "fixture-inline-token",
  };
  for (const env of [onlyOtherCredentials, { ...onlyOtherCredentials, OSTROM_SEMON_OWNER_LOG_URL: "https://semon.example.test" },
    { ...onlyOtherCredentials, OSTROM_SEMON_OWNER_LOG_TOKEN_FILE: "/fixture-token" }]) {
    const client = createSemonOwnerLogClient({ env, fetcher: async () => { assert.fail("unconfigured client contacted Semon"); } });
    await assert.rejects(client.list(new URLSearchParams(), false), { status: 503, code: "owner-log-unconfigured" });
  }
});
