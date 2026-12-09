import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";

import { semonFixtureTime, semonFixtureToken, semonFixtureUrl, semonSpendCacheEstimateFixture, semonSpendV2Fixture } from "./semon-api.fixture.ts";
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

test("the client preserves optional route rows and cache estimates in the requested zone", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-semon-spend-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { tokenFile } = semonFixtureToken(directory);
  const payload = semonSpendCacheEstimateFixture(undefined, { range: "today", tz: "Asia/Shanghai" });
  const { by_route: routes, ...window } = payload.window;
  const client = createSemonSpendClient({
    baseUrl: semonFixtureUrl, tokenFile, now: () => Date.parse(semonFixtureTime),
    fetcher: async (url) => {
      const range = new URL(String(url)).searchParams.get("range");
      const routeFields = range === "today" ? { by_route: routes } : range === "7d" ? { by_route: [] } : {};
      return Response.json({ ...payload, window: { ...window, range, ...routeFields } });
    },
  });
  const bundle = await client.readBundle({ range: "7d" }, payload.window.tz);
  assert.equal(bundle.today?.window.tz, "Asia/Shanghai");
  assert.equal(bundle.today?.window.by_route?.[1]?.cache_unknown_steps, 1);
  assert.deepEqual(bundle.today?.window.current.cache_unknown_usd_range, [1, 2]);
  assert.equal(bundle.today?.window.current.cache_estimated_usd, 6);
  assert.equal(bundle.today?.window.current.usd_estimated, true);
  assert.equal(bundle.today?.window.by_route?.[1]?.prior_cache_estimated_usd, 2);
  assert.deepEqual(bundle.today?.window.current.cache_estimate_sources, payload.window.cache_estimate_sources);
  assert.deepEqual(bundle.requested?.window.by_route, []);
  assert(bundle["30d"]);
  assert.equal(bundle["30d"].window.by_route, undefined);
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
  const thirdStarted = Promise.withResolvers<void>();
  const fetcher: typeof fetch = async (input, init) => {
    calls++;
    assert.equal(String(input), semonFixtureUrl + "/api/analytics/spend?range=7d&granularity=day&tz=UTC");
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${token}`);
    assert.equal(init?.redirect, "error");
    signal = init?.signal;
    return new Promise<Response>((resolve) => {
      release = resolve;
      if (calls === 3) thirdStarted.resolve();
    });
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
  const failedCanceled = Promise.withResolvers<void>();
  release(new Response(new ReadableStream({
    cancel() { failedCanceled.resolve(); },
  }), { status: 503 }));
  assert.deepEqual(await read(), { ...first, stale: true });
  assert.equal(calls, 2);
  await failedCanceled.promise;
  await nextTurn(); // Let the failed refresh clear its in-flight entry.
  const pending = read();
  await thirdStarted.promise;
  assert.deepEqual(await read(), { ...first, stale: true });
  assert.equal(calls, 3);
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
  const client = createSemonSpendClient({ baseUrl: semonFixtureUrl, tokenFile, requestTimeoutMs: 150, upstreamTimeoutMs: 100,
    fetcher: async (url, init) => {
      assert.equal(init?.signal?.aborted, false);
      const params = new URL(String(url)).searchParams;
      const key = params.toString();
      calls.set(key, (calls.get(key) ?? 0) + 1);
      const range = params.get("range");
      const payload = semonSpendV2Fixture(undefined, { range });
      if (range === "30d") {
        return new Response(new ReadableStream({
          async start(controller) {
            await delay(350);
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
  assert.deepEqual([...calls.keys()], [
    "range=today&granularity=hour&tz=UTC", "range=7d&granularity=day&tz=UTC", "range=30d&granularity=day&tz=UTC",
  ]);
  await delay(350);
  const warm = await client.readBundle({ range: "90d", tz: "Asia/Shanghai" });
  assert.equal(warm["30d"]?.window.range, "30d");
  assert.equal(warm.requested?.window.range, "90d");
  assert.deepEqual(calls, new Map([
    ["range=today&granularity=hour&tz=UTC", 1], ["range=7d&granularity=day&tz=UTC", 1],
    ["range=30d&granularity=day&tz=UTC", 1], ["range=90d&granularity=day&tz=Asia%2FShanghai", 1],
  ]));
});

test("cold non-UTC bundles share four serialized queries without hitting the live query lock", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-semon-bundle-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { tokenFile } = semonFixtureToken(directory);
  const tz = "Asia/Shanghai";
  const calls: string[] = [];
  let inFlightCount = 0;
  let maxInFlight = 0;
  let busy = 0;
  const client = createSemonSpendClient({ baseUrl: semonFixtureUrl, tokenFile, fetcher: async (url) => {
    const params = new URL(String(url)).searchParams;
    const range = params.get("range")!;
    calls.push(range);
    inFlightCount++;
    maxInFlight = Math.max(maxInFlight, inFlightCount);
    try {
      if (inFlightCount > 1) {
        busy++;
        return Response.json({ error: "store_busy" }, { status: 503 });
      }
      await delay(10);
      return Response.json(semonSpendV2Fixture(undefined, { range, tz: params.get("tz")! }));
    } finally {
      inFlightCount--;
    }
  } });
  const [standard, extra] = await Promise.all([client.readBundle(undefined, tz), client.readBundle({ range: "90d" }, tz)]);
  for (const bundle of [standard, extra]) {
    for (const range of ["today", "7d", "30d"] as const) {
      assert.equal(bundle[range]?.window.range, range);
      assert.equal(bundle[range]?.window.tz, tz);
    }
  }
  assert.equal(extra.requested?.window.range, "90d");
  assert.equal(extra.requested?.window.tz, tz);
  assert.equal(busy, 0);
  assert.equal(maxInFlight, 1);
  assert.deepEqual(calls, ["today", "7d", "30d", "90d"]);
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

test("only the caller starting a refresh waits when a usable stale bundle exists", async (t) => {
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
  refreshDelayMs = 150;
  let firstReturned = false;
  const firstRead = client.readBundle().then((bundle) => {
    firstReturned = true;
    return bundle;
  });
  const second = await client.readBundle();
  assert.equal(firstReturned, false);
  const first = await firstRead;
  for (const bundle of [first, second]) {
    assert.deepEqual(bundle.stale, { today: true, "7d": true, "30d": true, requested: false });
    assert.deepEqual(bundle.today, warm.today);
    assert.deepEqual(bundle["7d"], warm["7d"]);
    assert.deepEqual(bundle["30d"], warm["30d"]);
  }
  await delay(500);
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
  refreshDelayMs = 150;
  const freshAfterExpiry = await expiredClient.readBundle();
  assert.deepEqual(freshAfterExpiry.stale, { today: false, "7d": false, "30d": false, requested: false });
  for (const range of ["today", "7d", "30d"] as const) {
    assert.equal(freshAfterExpiry[range]?.generated_at_utc, freshAfterExpiryAt);
  }
});

test("warms recently viewed timezone bundles before expiry and clears its timer on close", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-semon-warming-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { tokenFile } = semonFixtureToken(directory);
  const schedule = globalThis.setTimeout;
  const cancel = globalThis.clearTimeout;
  const timers = new Map<NodeJS.Timeout, { run: () => void; ms: number }>();
  t.mock.method(globalThis, "setTimeout", (callback: (...args: unknown[]) => void, ms: number, ...args: unknown[]) => {
    const timer = schedule(callback, ms, ...args);
    timers.set(timer, { run: () => callback(...args), ms });
    return timer;
  });
  t.mock.method(globalThis, "clearTimeout", (timer: NodeJS.Timeout) => {
    timers.delete(timer);
    cancel(timer);
  });

  const tz = "Asia/Shanghai";
  const ranges = ["today", "7d", "30d"] as const;
  const calls: string[] = [];
  const warmed = Promise.withResolvers<void>();
  let now = Date.parse(semonFixtureTime);
  const warmAtMs = now + 50_000;
  const client = createSemonSpendClient({ baseUrl: semonFixtureUrl, tokenFile, now: () => now, fetcher: async (url) => {
    const params = new URL(String(url)).searchParams;
    const range = params.get("range")!;
    const zone = params.get("tz")!;
    calls.push(`${zone}:${range}`);
    if (zone === tz && range === "30d" && now === warmAtMs) warmed.resolve();
    return Response.json(semonSpendV2Fixture(new Date(now).toISOString(), { range, tz: zone }));
  } });
  t.after(() => client.close());
  const tick = (scheduledMs: number, elapsedMs = scheduledMs) => {
    assert.equal(timers.size, 1);
    const [handle, timer] = [...timers.entries()][0]!;
    assert.equal(timer.ms, scheduledMs);
    assert.equal(handle.hasRef(), false);
    clearTimeout(handle);
    now += elapsedMs;
    timer.run();
  };

  assert.equal(timers.size, 0);
  client.startWarming();
  now += 5_000;
  const initial = await client.readBundle(undefined, "asia/shanghai");
  tick(45_000, 40_000);
  await client.readBundle();
  assert.deepEqual(calls, [...ranges.map((range) => `${tz}:${range}`), ...ranges.map((range) => `UTC:${range}`)]);
  tick(5_000);
  const warmedAt = new Date(now).toISOString();
  await warmed.promise;
  await nextTurn();

  now += 15_001;
  const current = await client.readBundle(undefined, tz);
  for (const range of ranges) {
    assert.equal(initial[range]?.window.tz, tz);
    assert.equal(current[range]?.generated_at_utc, warmedAt);
    assert.equal(current.stale?.[range], false);
  }
  assert.deepEqual(calls.slice(6), ranges.map((range) => `${tz}:${range}`));
  tick(40_000, 30 * 60_000);
  await client.readBundle();
  assert.deepEqual(calls.slice(9), ranges.map((range) => `UTC:${range}`));

  client.close();
  assert.equal(timers.size, 0);
});
