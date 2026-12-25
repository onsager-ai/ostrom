import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { controlModelSpendFixture } from "../src/platform/control-model-health.fixture.ts";
import { readControlModelHealth } from "../src/platform/control-model-health.ts";
import { PlatformStore as FixtureStore } from "../src/platform/store.ts";
import { datedAuditFixture } from "../src/platform/quality-audits.fixture.ts";
import { recordedResponse, validateSanitizedFixture } from "./pwa-gate/sanitize-fixture.mjs";
import { seedPreview } from "./pwa-gate/seed.ts";

// Load the dashboard and service worker from the revision being previewed.
const source = pathToFileURL(join(process.cwd(), "src/platform/"));
const { startPlatformDashboard }: typeof import("../src/platform/dashboard.ts") = await import(new URL("dashboard.ts", source).href);
const fixture = process.env.PWA_GATE_FIXTURE
  ? validateSanitizedFixture(JSON.parse(await readFile(process.env.PWA_GATE_FIXTURE, "utf8")))
  : undefined;
if (fixture) process.env.PWA_GATE_NOW = fixture.capturedAt;
const now = new Date(process.env.PWA_GATE_NOW ?? Date.now());
const port = Number(process.env.PWA_GATE_PORT ?? 0);
if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("Invalid PWA_GATE_PORT");
const directory = await mkdtemp(join(tmpdir(), "ostrom-pwa-"));
const socketPath = join(directory, "api.sock");
const signal = new AbortController();
const stop = () => signal.abort();
process.once("SIGTERM", stop);
process.once("SIGINT", stop);

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function startApi() {
  if (fixture) {
    const store = FixtureStore.open(":memory:", { now: () => now });
    let health;
    try {
      seedPreview(store, now);
      health = readControlModelHealth(store, { now, liveSpend: controlModelSpendFixture(now.toISOString()) });
    } finally {
      store.close();
    }
    const server = createServer((incoming, outgoing) => {
      if (incoming.method !== "GET") {
        outgoing.writeHead(405, { Allow: "GET" }).end();
        return;
      }
      const result = incoming.url === "/v1/control-model/health" ? health : recordedResponse(fixture, incoming.url ?? "/");
      outgoing.writeHead(result === undefined ? 404 : 200, { "Content-Type": "application/json; charset=utf-8" });
      outgoing.end(JSON.stringify(result ?? { error: "No recorded response" }));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    return () => close(server);
  }

  const { startPlatformApiServer }: typeof import("../src/platform/api.ts") = await import(new URL("api.ts", source).href);
  const { PlatformStore }: typeof import("../src/platform/store.ts") = await import(new URL("store.ts", source).href);
  const store = PlatformStore.open(join(directory, "platform.sqlite"), { now: () => now });
  try {
    seedPreview(store, now);
    const auditsPath = join(directory, "quality-audits.json");
    await writeFile(auditsPath, JSON.stringify([datedAuditFixture]));
    // A run can cross midnight UTC. The API must select the same daily
    // spend digest that seedPreview wrote, even on a later browser visit.
    const api = await startPlatformApiServer({ store, socketPath, now: () => now.getTime(), env: {
      XDG_STATE_HOME: directory, OSTROM_QUALITY_AUDITS_PATH: auditsPath,
    } });
    return async () => {
      try { await api.close(); }
      finally { store.close(); }
    };
  } catch (error) {
    store.close();
    throw error;
  }
}

try {
  const closeApi = await startApi();
  try {
    // Only the loopback proxy holds the disposable bearer. It never reaches the browser or evidence.
    const publicUrl = new URL("https://preview.example.test");
    const tokenFile = join(directory, "dashboard-auth");
    const bearer = randomBytes(32).toString("hex");
    await writeFile(tokenFile, bearer, { mode: 0o600 });
    const dashboard = await startPlatformDashboard({ socketPath, publicUrl: publicUrl.origin, tokenFile });
    try {
      const target = new URL(dashboard.url);
      const server = createServer((incoming, outgoing) => {
        const path = incoming.url;
        const address = server.address();
        if (!path?.startsWith("/") || typeof address !== "object" || address === null
            || incoming.headers.host !== `127.0.0.1:${address.port}`) {
          outgoing.writeHead(403).end();
          return;
        }
        if (incoming.method !== "GET") {
          outgoing.writeHead(405, { Allow: "GET" }).end();
          return;
        }
        const upstream = request({
          hostname: target.hostname, port: target.port, path,
          headers: { host: publicUrl.host, authorization: `Bearer ${bearer}` },
        }, (response) => {
          outgoing.writeHead(response.statusCode ?? 502, response.headers);
          response.pipe(outgoing);
        });
        outgoing.once("close", () => upstream.destroy());
        upstream.once("error", () => {
          if (outgoing.headersSent) outgoing.destroy();
          else outgoing.writeHead(502).end();
        });
        upstream.end();
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", resolve);
      });
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Preview did not bind TCP");
        console.log(`http://127.0.0.1:${address.port}`);
        if (!signal.signal.aborted) {
          await new Promise<void>((resolve) => signal.signal.addEventListener("abort", () => resolve(), { once: true }));
        }
      } finally {
        await close(server);
      }
    } finally {
      await dashboard.close();
    }
  } finally {
    await closeApi();
  }
} finally {
  await rm(directory, { recursive: true, force: true });
  process.off("SIGTERM", stop);
  process.off("SIGINT", stop);
}
