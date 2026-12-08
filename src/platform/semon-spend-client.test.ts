import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { semonFixtureTime, semonFixtureToken, semonFixtureUrl, semonSpendV2Fixture } from "./semon-api.fixture.ts";
import { createSemonSpendClient, semonSpendParams } from "./semon-spend-client.ts";

test("normalizes Semon spend queries and enforces calendar limits", () => {
  const now = Date.parse("2026-12-05T20:00:00Z");
  const params = (query: Parameters<typeof semonSpendParams>[0]) => semonSpendParams(query, now).toString();
  assert.equal(params({ range: "today" }), "range=today&granularity=hour&tz=UTC");
  assert.equal(params({ range: "24h", tz: "asia/shanghai" }), "from=2026-12-05&to=2026-12-06&granularity=hour&tz=Asia%2FShanghai");
  assert.equal(params({ range: "14d", tz: "Asia/Shanghai" }), "from=2026-11-23&to=2026-12-06&granularity=day&tz=Asia%2FShanghai");
  for (const range of ["7d", "30d", "90d"] as const) assert.equal(params({ range }), `range=${range}&granularity=day&tz=UTC`);
  assert.equal(params({ date: "2026-12-01" }), "date=2026-12-01&granularity=hour&tz=UTC");
  assert.equal(params({ from: "2026-09-08", to: "2026-12-06" }), "from=2026-09-08&to=2026-12-06&granularity=day&tz=UTC");
  assert.throws(() => params({ from: "2026-09-07", to: "2026-12-06" }), /1 to 90 calendar days/);
  assert.throws(() => params({ from: "2026-11-29", to: "2026-12-06", granularity: "hour" }), /1 to 7 calendar days/);
});

test("shares a timed-out refresh, holds its last observation for exactly 60s, and retains it on failure", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-semon-spend-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { token, tokenFile } = semonFixtureToken(directory);
  const schedule = globalThis.setTimeout;
  const cancel = globalThis.clearTimeout;
  const waitTimers = new Set<NodeJS.Timeout>();
  t.mock.method(globalThis, "setTimeout", (callback: (value: unknown) => void, ms: number, value: unknown) => {
    const timer = schedule(callback, ms, value);
    waitTimers.add(timer);
    return timer;
  });
  t.mock.method(globalThis, "clearTimeout", (timer: NodeJS.Timeout) => {
    waitTimers.delete(timer);
    cancel(timer);
  });
  let now = Date.parse(semonFixtureTime);
  let calls = 0;
  let release!: (response: Response) => void;
  let signal: AbortSignal | null | undefined;
  const fetcher: typeof fetch = async (input, init) => {
    calls++;
    assert.equal(String(input), semonFixtureUrl + "/api/analytics/spend?range=7d&granularity=day&tz=UTC");
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${token}`);
    assert.equal(init?.redirect, "error");
    signal = init?.signal;
    return new Promise<Response>((resolve) => { release = resolve; });
  };
  const client = createSemonSpendClient({ baseUrl: semonFixtureUrl, tokenFile, fetcher, now: () => now, requestTimeoutMs: 35 });
  const read = () => client.read({ range: "7d" });
  const keepAlive = delay(100);
  assert.deepEqual(await Promise.all([read(), client.read({ range: "7d", granularity: "day", tz: "Etc/UTC" })]),
    Array.from({ length: 2 }, () => ({ status: "unavailable", refreshing: true })));
  assert.equal(calls, 1);
  assert.equal(signal?.aborted, false);
  release(Response.json(semonSpendV2Fixture()));
  const first = await read();
  assert(first.status === "ok");
  assert.equal(first.stale, false);
  assert.equal(first.report.generated_at_utc, semonFixtureTime);
  now += 59_999;
  assert.deepEqual(await read(), first);
  assert.equal(calls, 1);
  now++;
  assert.deepEqual(await read(), { ...first, stale: true });
  assert.equal(calls, 2);
  release(new Response("missing", { status: 503 }));
  assert.deepEqual(await read(), { ...first, stale: true });
  const pending = read();
  while (calls < 3) await delay(1);
  const replacement = new Date(now).toISOString();
  release(Response.json(semonSpendV2Fixture(replacement)));
  const refreshed = await pending;
  assert(refreshed.status === "ok");
  assert.equal(refreshed.report.generated_at_utc, replacement);
  assert.equal(refreshed.stale, false);
  assert.equal(waitTimers.size, 0);
  await keepAlive;
});

test("the fixed bundle and an extra normalized window share the configured 150ms deadline", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-semon-bundle-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { tokenFile } = semonFixtureToken(directory);
  const calls = new Map<string, number>();
  const client = createSemonSpendClient({ baseUrl: semonFixtureUrl, tokenFile, requestTimeoutMs: 150,
    fetcher: async (url) => {
      const params = new URL(String(url)).searchParams;
      const key = params.toString();
      calls.set(key, (calls.get(key) ?? 0) + 1);
      const range = params.get("range");
      const payload = semonSpendV2Fixture(undefined, { range });
      if (range === "30d" || range === "90d") {
        return new Response(new ReadableStream({
          async start(controller) {
            await delay(650);
            controller.enqueue(new TextEncoder().encode(JSON.stringify(payload)));
            controller.close();
          },
        }));
      }
      return Response.json(payload);
    } });
  const started = performance.now();
  const [standard, extra] = await Promise.all([
    client.readBundle({ range: "7d", granularity: "day", tz: "Etc/UTC" }),
    client.readBundle({ range: "90d", tz: "Asia/Shanghai" }),
  ]);
  const elapsed = performance.now() - started;
  assert(elapsed >= 125 && elapsed <= 275, `bundle reads took ${elapsed.toFixed(0)} ms`);
  assert(standard.today && standard["7d"]);
  assert.equal(standard.requested, standard["7d"]);
  assert.equal(standard["30d"], null);
  assert.equal(extra.today, standard.today);
  assert.equal(extra["30d"], null);
  assert.equal(extra.requested, null);
  assert.deepEqual(calls, new Map([
    ["range=today&granularity=hour&tz=UTC", 1], ["range=7d&granularity=day&tz=UTC", 1],
    ["range=30d&granularity=day&tz=UTC", 1], ["range=90d&granularity=day&tz=Asia%2FShanghai", 1],
  ]));
  await delay(650);
  const warm = await client.readBundle({ range: "90d", tz: "Asia/Shanghai" });
  assert.equal(warm["30d"]?.window.range, "30d");
  assert.equal(warm.requested?.window.range, "90d");
  assert.equal([...calls.values()].reduce((sum, count) => sum + count, 0), 4);
});

test("evicts the oldest of 64 cached query results", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-semon-spend-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { tokenFile } = semonFixtureToken(directory);
  let calls = 0;
  const client = createSemonSpendClient({ baseUrl: semonFixtureUrl, tokenFile, fetcher: async () => {
    calls++;
    return Response.json(semonSpendV2Fixture());
  } });
  const date = (days: number) => new Date(Date.parse(semonFixtureTime) - days * 86_400_000).toISOString().slice(0, 10);
  for (let index = 0; index < 65; index++) assert.equal((await client.read({ date: date(index) })).status, "ok");
  await client.read({ date: date(1) });
  assert.equal(calls, 65);
  await client.read({ date: date(0) });
  assert.equal(calls, 66);
});

test("the fixed bundle keeps only today's cached report when its refresh fails after the TTL", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-semon-bundle-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { tokenFile } = semonFixtureToken(directory);
  let now = Date.parse(semonFixtureTime);
  const ranges: string[] = [];
  const client = createSemonSpendClient({ baseUrl: semonFixtureUrl, tokenFile, now: () => now, fetcher: async (url) => {
    const range = new URL(String(url)).searchParams.get("range")!;
    ranges.push(range);
    if (range === "today" && now > Date.parse(semonFixtureTime)) return new Response(null, { status: 503 });
    return Response.json(semonSpendV2Fixture(new Date(now).toISOString(), { range }));
  } });
  const fresh = await client.readBundle();
  assert.deepEqual(fresh.stale, { today: false, "7d": false, "30d": false, requested: false });
  assert(fresh.today && fresh["7d"] && fresh["30d"]);
  now += 60_001;
  const refreshed = await client.readBundle({ range: "today" });
  assert.deepEqual(refreshed.stale, { today: true, "7d": false, "30d": false, requested: true });
  assert.deepEqual(refreshed.today, fresh.today);
  assert.equal(refreshed.requested, refreshed.today);
  for (const range of ["7d", "30d"] as const) {
    assert.equal(refreshed[range]?.generated_at_utc, new Date(now).toISOString());
  }
  assert.deepEqual(ranges.sort(), ["30d", "30d", "7d", "7d", "today", "today"]);
  now += 30 * 60_000;
  assert.equal((await client.readBundle()).today, null);
});

test("fixed and requested windows use the viewer zone and expire across that zone's midnight", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-semon-bundle-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { tokenFile } = semonFixtureToken(directory);
  let now = Date.parse("2026-12-07T15:59:59Z");
  const calls: [string, string][] = [];
  const client = createSemonSpendClient({ baseUrl: semonFixtureUrl, tokenFile, now: () => now, fetcher: async (url) => {
    const params = new URL(String(url)).searchParams;
    const range = params.get("range")!;
    const tz = params.get("tz")!;
    calls.push([tz, range]);
    return Response.json(semonSpendV2Fixture(new Date(now).toISOString(), { range, tz }));
  } });
  for (const tz of ["Asia/Shanghai", "America/Los_Angeles", undefined]) {
    const report = await client.readBundle({ range: "today" }, tz);
    assert.equal(report.today?.window.tz, tz ?? "UTC");
    assert.equal(report.requested, report.today);
    assert.deepEqual(calls.splice(0).sort(), ["30d", "7d", "today"].map((range) => [tz ?? "UTC", range]));
  }
  now += 1_000;
  assert.equal((await client.readBundle(undefined, "Asia/Shanghai")).today?.generated_at_utc, new Date(now).toISOString());
  assert.deepEqual(calls.splice(0).sort(), ["30d", "7d", "today"].map((range) => ["Asia/Shanghai", range]));
  assert.notEqual((await client.readBundle(undefined, "America/Los_Angeles")).today?.generated_at_utc, new Date(now).toISOString());
  assert.deepEqual(calls, []);
});

test("unconfigured or insecure Semon origins never send credentials", async () => {
  const env = {};
  assert.deepEqual(await createSemonSpendClient({ env }).read({}), { status: "unconfigured" });
  let called = false;
  const insecure = createSemonSpendClient({ env, baseUrl: "http://example.test", tokenFile: "/unused",
    fetcher: async () => { called = true; throw new Error(); } });
  assert.deepEqual(await insecure.read({}), { status: "unavailable", refreshing: false });
  assert.equal(called, false);
});

test("caps foreground wait when a fresh-enough cached observation exists and waits full deadline once stale threshold passes", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-semon-stale-wait-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { tokenFile } = semonFixtureToken(directory);
  let now = Date.parse(semonFixtureTime);
  let refreshDelayMs = 0;
  const calls = new Map<string, number>();
  const fetcher: typeof fetch = async (url) => {
    const range = new URL(String(url)).searchParams.get("range")!;
    calls.set(range, (calls.get(range) ?? 0) + 1);
    const snapshotTime = new Date(now).toISOString();
    if (refreshDelayMs > 0) await delay(refreshDelayMs);
    return Response.json(semonSpendV2Fixture(snapshotTime, { range }));
  };

  const client = createSemonSpendClient({
    baseUrl: semonFixtureUrl, tokenFile, fetcher, now: () => now, requestTimeoutMs: 1_500, staleWaitMs: 80,
  });
  const warm = await client.readBundle();
  assert.deepEqual(warm.stale, { today: false, "7d": false, "30d": false, requested: false });
  assert(warm.today && warm["7d"] && warm["30d"]);
  assert.deepEqual(calls, new Map([["today", 1], ["7d", 1], ["30d", 1]]));

  now += 60_001;
  const refreshedAt = new Date(now).toISOString();
  refreshDelayMs = 550;
  const started = performance.now();
  const [first, second] = await Promise.all([client.readBundle(), client.readBundle()]);
  const elapsed = performance.now() - started;
  assert(elapsed < 400, `stale-while-revalidate bundle read took ${elapsed.toFixed(0)} ms`);
  for (const bundle of [first, second]) {
    assert.deepEqual(bundle.stale, { today: true, "7d": true, "30d": true, requested: false });
    assert.deepEqual(bundle.today, warm.today);
    assert.deepEqual(bundle["7d"], warm["7d"]);
    assert.deepEqual(bundle["30d"], warm["30d"]);
  }
  assert.deepEqual(calls, new Map([["today", 2], ["7d", 2], ["30d", 2]]));

  await delay(600);
  const updated = await client.readBundle();
  assert.deepEqual(updated.stale, { today: false, "7d": false, "30d": false, requested: false });
  for (const range of ["today", "7d", "30d"] as const) {
    assert.equal(updated[range]?.generated_at_utc, refreshedAt);
  }
  assert.deepEqual(calls, new Map([["today", 2], ["7d", 2], ["30d", 2]]));

  refreshDelayMs = 0;
  const expiredClient = createSemonSpendClient({
    baseUrl: semonFixtureUrl, tokenFile, fetcher, now: () => now, requestTimeoutMs: 1_000, staleWaitMs: 50,
  });
  const initial = await expiredClient.readBundle();
  assert.deepEqual(initial.stale, { today: false, "7d": false, "30d": false, requested: false });

  now += 31 * 60_000;
  const freshAfterExpiryAt = new Date(now).toISOString();
  refreshDelayMs = 250;
  const freshAfterExpiry = await expiredClient.readBundle();
  assert.deepEqual(freshAfterExpiry.stale, { today: false, "7d": false, "30d": false, requested: false });
  for (const range of ["today", "7d", "30d"] as const) {
    assert.equal(freshAfterExpiry[range]?.generated_at_utc, freshAfterExpiryAt);
  }
});
