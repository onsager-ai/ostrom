import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { Agent, request } from "node:http";
import type { RequestOptions } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { startPlatformApiServer } from "./api.ts";
import { runPlatformCli } from "./cli.ts";
import { startPlatformDashboard } from "./dashboard.ts";
import { createHttpToken } from "./http-tokens.ts";
import { maintenanceState } from "./maintenance.ts";
import { runOstromCli } from "./ostrom-cli.ts";
import { semonFixtureToken, semonFixtureUrl } from "./semon-api.fixture.ts";
import { PlatformStore } from "./store.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ostrom-maintenance-"));
  const directory = join(root, "ostrom");
  mkdirSync(directory, { mode: 0o700 });
  const marker = join(directory, "maintenance");
  return { root, directory, marker, env: { XDG_STATE_HOME: root, OSTROM_AUTOMATION_HOLD: "1" },
    fence: () => writeFileSync(marker, "", { mode: 0o600 }) };
}

function get(options: RequestOptions, onContinue?: () => void) {
  return new Promise<{ status: number | undefined; cache: string | undefined; reused: boolean }>((resolve, reject) => {
    const client = request(options, (response) => {
      response.resume();
      response.once("error", reject);
      response.once("end", () => resolve({
        status: response.statusCode, cache: response.headers["cache-control"], reused: client.reusedSocket,
      }));
    });
    if (onContinue !== undefined) client.once("continue", onContinue);
    client.once("error", reject).end();
  });
}

test("authenticated HTTP, private early routes and dashboard requests respect pause and resume", async (t) => {
  const { root, marker, env, fence } = fixture();
  const socketPath = join(root, "api.sock");
  const registry = join(root, "tokens.json");
  const { token } = createHttpToken(registry, "fixture", "read");
  const store = PlatformStore.open(":memory:");
  const api = await startPlatformApiServer({ store, socketPath, env, httpListen: "127.0.0.1:0", httpTokensFile: registry });
  t.after(async () => { await api.close(); store.close(); });
  const dashboard = await startPlatformDashboard({ socketPath, ownerLogOptions: { env } });
  t.after(() => dashboard.close());
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const http = new URL(api.httpUrl!);
  const dashboardUrl = new URL(dashboard.url);
  const options = { hostname: http.hostname, port: http.port, path: "/v1/lanes", agent,
    headers: { authorization: `Bearer ${token}` } };
  const dashboardOptions = { hostname: dashboardUrl.hostname, port: dashboardUrl.port };
  assert.equal((await get({ ...options, headers: {} })).status, 401);
  assert.equal((await get(options)).status, 200);
  assert.equal((await get({ ...dashboardOptions, path: "/" })).status, 200);

  // Let the agent return the completed socket to its idle pool.
  await delay(0);
  fence();
  assert.deepEqual(await get(options), { status: 503, cache: "no-store", reused: true });
  for (const path of ["/v1/lanes", "/v1/owner-log", "/v1/hayek/decisions"]) {
    for (const listener of [{ socketPath }, dashboardOptions]) {
      const refusal = await get({ ...listener, path });
      assert.equal(refusal.status, 503);
      assert.equal(refusal.cache, "no-store");
    }
  }
  let continued = false;
  const expected = await get({ ...options, method: "POST",
    headers: { ...options.headers, expect: "100-continue", "content-length": "1" } }, () => { continued = true; });
  assert.equal(expected.status, 503);
  assert.equal(continued, false);
  unlinkSync(marker);
  assert.equal((await get(options)).status, 200);
  assert.equal((await get({ ...dashboardOptions, path: "/" })).status, 200);
});

test("a new OAuth process honors the fence and direct CLI commands cannot create databases while fenced", async (t) => {
  const { root, marker, fence, env } = fixture();
  fence();
  const stateDir = join(root, "oauth");
  const dbPath = join(root, "direct.sqlite");
  const output = { write() {} };
  for (const args of [["--db", dbPath, "lane", "list"], ["status-mcp-approve", "--state-dir", stateDir]]) {
    assert.equal(await runPlatformCli(args, { env, stdout: output, stderr: output }), 1);
  }
  assert.equal(existsSync(dbPath), false);
  assert.equal(existsSync(stateDir), false);

  const script = fileURLToPath(new URL("./cli.ts", import.meta.url));
  const child = spawn(process.execPath, [script, "status-mcp", "--public-url", "https://status.example.test",
    "--state-dir", stateDir, "--socket", join(root, "api.sock"), "--json"], { env, stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(child, "exit");
  t.after(async () => {
    child.kill("SIGTERM");
    try { await exited; } finally { rmSync(root, { recursive: true, force: true }); }
  });
  const ready = await Promise.race([
    once(child.stdout, "data").then(([chunk]) => String(chunk)),
    exited.then(([code]) => { throw new Error(`Status MCP exited before listening (${code})`); }),
  ]);
  const { url } = JSON.parse(ready) as { url: string };
  const post = (path: string, body: unknown) => fetch(new URL(path, url), {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const registration = { redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"] };
  for (const [path, body] of [["/mcp", {}], ["/oauth/register", registration]]) {
    const response = await post(String(path), body);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
    await response.text();
  }
  unlinkSync(marker);
  const resumed = await post("/oauth/register", registration);
  assert.equal(resumed.status, 201);
  await resumed.text();
});

test("a disconnected client stays counted until its admitted handler completes", async (t) => {
  const { root, env, fence } = fixture();
  const socketPath = join(root, "api.sock");
  const store = PlatformStore.open(":memory:");
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const { tokenFile } = semonFixtureToken(root);
  const api = await startPlatformApiServer({ store, socketPath, env, semonFetch: async () => {
    started.resolve();
    await finish.promise;
    return new Response(null, { status: 503 });
  } });
  t.after(async () => {
    finish.resolve();
    await api.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const data = JSON.stringify({ baseUrl: semonFixtureUrl, tokenFile, endpoints: "tasks" });
  const client = request({ socketPath, method: "POST", path: "/v1/semon/sync",
    headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) } });
  client.on("error", () => {});
  const closed = new Promise<void>((resolve) => { client.once("close", resolve); });
  client.end(data);
  await started.promise;
  fence();
  client.destroy();
  await closed;
  assert.equal((await get({ socketPath, path: "/v1/lanes" })).status, 503);

  let sampled: unknown;
  t.mock.method(console, "info", (_message: string, record: unknown) => { sampled = record; });
  const expected = { surface: "api-socket", state: "fenced" };
  const sample = () => {
    process.emit("SIGUSR2", "SIGUSR2");
    return sampled;
  };
  assert.deepEqual(sample(), { ...expected, handlers: 1 });
  finish.resolve();
  for (let attempt = 0; attempt < 100; attempt++) {
    await delay(10);
    const record = sample();
    if (typeof record === "object" && record !== null && "handlers" in record && record.handlers === 0) break;
  }
  assert.deepEqual(sample(), { ...expected, handlers: 0 });
});

test("system maintenance covers alternate state directories and token registry writes", async (t) => {
  const { root, env, fence } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stat = fs.lstatSync;
  const parent = { uid: 0, mode: 0o750, isDirectory: () => true };
  let paused = true;
  t.mock.method(fs, "lstatSync", (path: string, options: fs.StatOptions) => {
    if (path === "/etc/ostrom") return parent;
    if (path === "/etc/ostrom/maintenance") return paused ? {} : undefined;
    return stat(path, options);
  });
  const other = { XDG_STATE_HOME: join(root, "elsewhere") };
  assert.equal(maintenanceState(env), "fenced");
  assert.equal(maintenanceState(other), "fenced");
  const file = join(root, "registry.json");
  let stdout = "";
  const code = await runOstromCli(["token", "create", "--tokens-file", file, "--id", "fixture", "--scopes", "read"], {
    env: other, stdout: { write(chunk) { stdout += chunk; } }, stderr: { write() {} },
  });
  assert.equal(code, 1);
  assert.equal(stdout, "");
  assert.equal(existsSync(file), false);
  fence();
  paused = false;
  assert.equal(maintenanceState(env), "fenced");
  assert.equal(maintenanceState(other), "open");
  parent.uid = 42;
  assert.equal(maintenanceState(other), "indeterminate");
});

test("marker lookup fails closed for an unprotected directory and a dangling marker", (t) => {
  const { root, directory, marker, env } = fixture();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(maintenanceState(env), "open");
  symlinkSync("missing", marker);
  assert.equal(maintenanceState(env), "fenced");
  unlinkSync(marker);
  chmodSync(directory, 0o770);
  assert.equal(maintenanceState(env), "indeterminate");
});
