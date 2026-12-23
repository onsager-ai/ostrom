import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { PlatformApiClient, PlatformApiError, startPlatformApiServer } from "./api.ts";
import { platformDeployment } from "./config.ts";
import { createHttpToken } from "./http-tokens.ts";
import { PlatformStore } from "./store.ts";

const writeToken = (path: string, token: string) => writeFileSync(path, token, { mode: 0o600 });

test("fly deployment configuration requires an explicit tenant", () => {
  assert.deepEqual(platformDeployment({}), { mode: "local" });
  assert.deepEqual(platformDeployment({ OSTROM_DEPLOYMENT_MODE: "fly", OSTROM_TENANT_ID: "internal" }), {
    mode: "fly", tenantId: "internal",
  });
  assert.throws(() => platformDeployment({ OSTROM_DEPLOYMENT_MODE: "fly" }), /OSTROM_TENANT_ID is required/);
  assert.throws(() => platformDeployment({ OSTROM_DEPLOYMENT_MODE: "fly", OSTROM_TENANT_ID: "internal team" }), /OSTROM_TENANT_ID/);
});

test("readiness and metrics use the live platform schema and counters", () => {
  const store = PlatformStore.open(":memory:");
  try {
    const readiness = store.readReadiness();
    assert.ok(readiness.schemaVersion > 0);
    assert.equal(typeof readiness.activeRuns, "number");
    assert.match(store.readMetrics(), /ostrom_platform_ready 1/);
    assert.match(store.readMetrics(), /ostrom_platform_schema_version /);
  } finally {
    store.close();
  }
});

test("hosted HTTP requires authentication and a matching tenant; socket-only routes stay denied", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-fly-readiness-"));
  const store = PlatformStore.open(":memory:");
  const socketPath = join(directory, "platform.sock");
  const tokensPath = join(directory, "tokens.json");
  const goodPath = join(directory, "good.token");
  const wrongPath = join(directory, "wrong.token");
  const missingTenantPath = join(directory, "missing-tenant.token");
  const good = createHttpToken(tokensPath, "valid", "read", { tenant: "internal" });
  const wrong = createHttpToken(tokensPath, "wrong", "read", { tenant: "other" });
  const missingTenant = createHttpToken(tokensPath, "missing-tenant", "read");
  writeToken(goodPath, good.token);
  writeToken(wrongPath, wrong.token);
  writeToken(missingTenantPath, missingTenant.token);
  try {
    const server = await startPlatformApiServer({
      store, socketPath, httpListen: "127.0.0.1:0", httpTokensFile: tokensPath,
      env: { OSTROM_DEPLOYMENT_MODE: "fly", OSTROM_TENANT_ID: "internal", XDG_STATE_HOME: directory },
    });
    try {
      assert(server.httpUrl);
      const valid = new PlatformApiClient(socketPath, { apiUrl: server.httpUrl, tokenFile: goodPath });
      const ready = await valid.request<{ ok: boolean }>("GET", "/v1/ready");
      assert.equal(ready.ok, true);
      assert.match(await valid.request<string>("GET", "/v1/metrics"), /ostrom_platform_ready 1/);
      await assert.rejects(valid.request("GET", "/v1/dashboard/recent"), (error: unknown) =>
        error instanceof PlatformApiError && error.status === 403);

      for (const tokenFile of [wrongPath, missingTenantPath]) {
        const client = new PlatformApiClient(socketPath, { apiUrl: server.httpUrl, tokenFile });
        await assert.rejects(client.request("GET", "/v1/ready"), (error: unknown) =>
          error instanceof PlatformApiError && error.status === 403 && error.code === "tenant_forbidden");
      }
      const unauthenticated = await fetch(`${server.httpUrl}/v1/ready`);
      assert.equal(unauthenticated.status, 401);
    } finally {
      await server.close();
    }
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("local HTTP preserves readiness without tenant binding", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-local-readiness-"));
  const store = PlatformStore.open(":memory:");
  const socketPath = join(directory, "platform.sock");
  const tokensPath = join(directory, "tokens.json");
  const tokenPath = join(directory, "client.token");
  const token = createHttpToken(tokensPath, "local", "read");
  writeToken(tokenPath, token.token);
  try {
    const server = await startPlatformApiServer({ store, socketPath, httpListen: "127.0.0.1:0", httpTokensFile: tokensPath,
      env: { OSTROM_DEPLOYMENT_MODE: "local", XDG_STATE_HOME: directory } });
    try {
      assert(server.httpUrl);
      const client = new PlatformApiClient(socketPath, { apiUrl: server.httpUrl, tokenFile: tokenPath });
      assert.equal((await client.request<{ ok: boolean }>("GET", "/v1/ready")).ok, true);
      assert.equal((await client.request<{ ok: boolean }>("GET", "/v1/health")).ok, true);
      assert.match(await client.request<string>("GET", "/v1/metrics"), /ostrom_platform_ready 1/);
      store.readReadiness = () => { throw new Error("private database detail"); };
      for (const route of ["/v1/ready", "/v1/metrics"]) {
        await assert.rejects(client.request("GET", route), (error: unknown) =>
          error instanceof PlatformApiError && error.status === 503 && !error.message.includes("private database detail"));
      }
    } finally {
      await server.close();
    }
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
