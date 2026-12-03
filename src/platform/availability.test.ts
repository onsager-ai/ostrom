import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { PlatformApiClient, startPlatformApiServer } from "./api.ts";
import { availabilityReader } from "./availability.ts";
import type { PlatformBuild } from "./build.ts";
import { PlatformStore } from "./store.ts";

const now = new Date("2026-12-03T08:00:00Z");
const hourMs = 3_600_000;

function probe(hoursAgo: number, ok = true, at = now) {
  return JSON.stringify({
    schema: "ostrom-availability/v1", ts: new Date(at.getTime() - hoursAgo * hourMs).toISOString(), source: "fleet-fixture",
    ok, latency_ms: 14,
    checks: {
      platform_api: { ok, status: ok ? 200 : null, latency_ms: 5 },
      dashboard: { ok: true, status: 403, latency_ms: 4 },
      status_mcp: { ok: true, status: 200, latency_ms: 5 },
    },
    error: ok ? null : "Fixture transport failure",
  });
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "ostrom-availability-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "availability.jsonl");
  const env = { OSTROM_AVAILABILITY_FILE: path };
  return { dir, path, env, read: availabilityReader(env) };
}

test("Fleet JSONL summarizes rolling windows and counts a series of failed probes as one incident", async (t) => {
  const { path, read } = fixture(t);
  writeFileSync(path, [
    probe(30 * 24 + 1), probe(8 * 24), probe(30, false), "{broken line",
    probe(23, false), probe(21), probe(1, false), probe(0.05), probe(-1),
  ].join("\n"));
  const result = await read(now);
  assert.equal(result.status, "available");
  assert.deepEqual(result.window24h, { total: 4, okCount: 2, uptimePct: 50, incidentCount: 2 });
  assert.deepEqual(result.window7d, { total: 5, okCount: 2, uptimePct: 40, incidentCount: 2 });
  assert.deepEqual(result.window30d, { total: 6, okCount: 3, uptimePct: 50, incidentCount: 2 });
  assert.equal(result.observedHours, 191.95);
  assert.equal(result.targetPct, 99.5);
  assert.deepEqual(result.latest, {
    ts: "2026-12-03T07:57:00.000Z", ok: true, latencyMs: 14,
    checks: {
      platform_api: { ok: true, status: 200, latencyMs: 5 },
      dashboard: { ok: true, status: 403, latencyMs: 4 },
      status_mcp: { ok: true, status: 200, latencyMs: 5 },
    },
  });
  assert(Buffer.byteLength(JSON.stringify(result)) < 1024);
});

test("missing, empty, malformed and expired data have an unavailable summary", async (t) => {
  const { path, read } = fixture(t);
  assert.equal((await read(now)).status, "unavailable");
  for (const contents of ["", "[]\n{\nnull\n", probe(31 * 24)]) {
    writeFileSync(path, contents);
    const result = await read(now);
    assert.equal(result.status, "unavailable");
    assert.equal(result.latest, null);
    assert.deepEqual(result.window30d, { total: 0, okCount: 0, uptimePct: null, incidentCount: 0 });
  }
});

test("the six-minute threshold follows the clock even without a file update", async (t) => {
  const { path, read } = fixture(t);
  writeFileSync(path, probe(0.1, false));
  assert.equal((await read(now)).stale, false);
  const stale = await read(new Date(now.getTime() + 1));
  assert.equal(stale.stale, true);
  assert.equal(stale.latest?.ok, false);
});

test("reads the bounded tail and resumes after each complete line across appends and file rotation", async (t) => {
  const { path, read } = fixture(t);
  writeFileSync(path, probe(1) + "\n");
  truncateSync(path, 8 * 1024 * 1024 + 4096);
  const newest = probe(0.05);
  appendFileSync(path, "\n" + probe(0.1) + "\n" + newest.slice(0, 20));
  assert.equal((await read(now)).window24h.total, 1);
  appendFileSync(path, newest.slice(20));
  assert.equal((await read(now)).window24h.total, 2);
  appendFileSync(path, "\n");
  assert.equal((await read(now)).window24h.total, 2);
  renameSync(path, path + ".old");
  writeFileSync(path, probe(0.01, false) + "\n");
  const rotated = await read(now);
  assert.equal(rotated.window24h.total, 1);
  assert.equal(rotated.latest?.ok, false);
});

test("dashboard and health expose the same compact availability and startup build", async (t) => {
  const { dir, path, env } = fixture(t);
  writeFileSync(path, probe(0.05, true, new Date()) + "\n");
  const store = PlatformStore.open(":memory:");
  const socketPath = join(dir, "platform.sock");
  const server = await startPlatformApiServer({ store, socketPath, env });
  try {
    const client = new PlatformApiClient(socketPath);
    type Readouts = { build: PlatformBuild; availability: Awaited<ReturnType<ReturnType<typeof availabilityReader>>> };
    const summary = await client.request<Readouts>("GET", "/v1/health/summary");
    const dashboard = await client.request<Readouts>("GET", "/v1/dashboard");
    assert.equal(summary.availability.status, "available");
    assert.deepEqual(dashboard.availability, summary.availability);
    assert.deepEqual(dashboard.build, summary.build);
    if (summary.build.sha !== null) {
      assert.match(summary.build.sha, /^[a-f0-9]{40}$/);
      assert.equal(summary.build.shortSha, summary.build.sha.slice(0, 7));
      assert(Number.isFinite(Date.parse(summary.build.committedAt ?? "")));
    }
    rmSync(path);
    assert.equal((await client.request<Readouts>("GET", "/v1/health/summary")).availability.status, "unavailable");
  } finally {
    await server.close();
    store.close();
  }
});
