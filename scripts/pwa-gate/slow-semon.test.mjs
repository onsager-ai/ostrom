import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { startPlatformApiServer } from "../../src/platform/api.ts";
import { startPlatformDashboard } from "../../src/platform/dashboard.ts";
import { semonFixtureToken, semonSpendV2Fixture } from "../../src/platform/semon-api.fixture.ts";
import { PlatformStore } from "../../src/platform/store.ts";

// DUHEM_SIDECAR_DIR=... node --test scripts/pwa-gate/slow-semon.test.mjs
const { chromium } = await import(pathToFileURL(join(process.env.DUHEM_SIDECAR_DIR, "node_modules/playwright/index.mjs")).href);
const stamp = (iso) => iso.slice(0, 16).replace("T", " ") + " UTC";
const staleSpendDot = '[data-freshness-source="semon:spend"][data-freshness-state="stale"] button.stale-dot-btn[type="button"]';

async function assertStaleDetailButton(page) {
  const marker = page.locator(staleSpendDot);
  await marker.waitFor({ state: "visible" });
  assert.match(await marker.getAttribute("aria-label"), /Spend data is .* old/);
  await marker.focus();
  const detail = page.locator(`${staleSpendDot} + .stale-dot-detail p`);
  await detail.waitFor();
  const explanation = await detail.innerText();
  assert.match(explanation, /Spend data is .* old/);
  assert.doesNotMatch(explanation, /\d{4}-\d\d-\d\dT/u);
  await marker.press("Escape");
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  server.closeAllConnections();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

test("Chromium keeps Home and Analytics Cost responsive through cold and expired slow Semon reads", { timeout: 35_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "ostrom-slow-semon-"));
  // Keep the stale sample and its Today window on the same UTC day at any run time.
  const wallClock = Date.parse("2026-12-06T18:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: wallClock });
  const store = PlatformStore.open(":memory:");
  const lane = store.createLane({ slug: "ship", name: "Ship" });
  for (const statement of ["Release the API", "Release the dashboard"]) {
    store.setGoal({ laneId: lane.id, statement, metricName: "Releases", metricTarget: 1 });
    store.completeGoal(lane.id, { metricCurrent: 1 });
  }
  const { token, tokenFile } = semonFixtureToken(directory);
  const socketPath = join(directory, "api.sock");
  const originalTime = new Date(wallClock - 7 * 3_600_000).toISOString();
  const planTime = new Date(Date.parse(originalTime) + 120_000).toISOString();
  const monthlyTime = new Date(Date.parse(originalTime) - 2 * 3_600_000).toISOString();
  const observedTimes = { today: planTime, "7d": originalTime, "30d": monthlyTime };
  const nextTime = new Date(wallClock).toISOString();
  const windowDay = nextTime.slice(0, 10);
  let cacheOffset = 0;
  let upstream = Promise.withResolvers();
  const started = new Map();
  const finished = new Map();
  const semon = createServer(async (incoming, outgoing) => {
    const { pathname, searchParams } = new URL(incoming.url, "http://127.0.0.1");
    if (pathname !== "/api/analytics/spend" || incoming.headers.authorization !== `Bearer ${token}`) {
      outgoing.writeHead(403).end();
      return;
    }
    const range = searchParams.get("range");
    started.set(range, (started.get(range) ?? 0) + 1);
    const replacement = cacheOffset > 0;
    await upstream.promise;
    const report = semonSpendV2Fixture(replacement ? nextTime : observedTimes[range], {
      range, windowDay, tz: searchParams.get("tz"), granularity: searchParams.get("granularity"),
    });
    if (range === "today") {
      const usd = replacement ? 42 : 0;
      Object.assign(report.window.current, {
        exact_usd: usd, metered_exact_usd: usd, metered_exact_plus_proxy_usd: usd, exact_plus_proxy_usd: usd,
        antigravity_list_usd: 0, unpriced_tokens: 0, unpriced_steps: 0,
      });
    }
    if (range === "7d") {
      // Selected window amounts from Semon's 7d-utc.json at 39cdef8016cdaa97b3424b1d7ef486c5c8749706.
      Object.assign(report.window, { end: report.generated_at_utc });
      Object.assign(report.window.current, {
        exact_usd: 14, metered_exact_usd: 14, metered_exact_plus_proxy_usd: 42,
        antigravity_list_usd: 14, exact_plus_proxy_usd: 56,
        total_tokens: 2_000_828, priced_steps: 6, unpriced_steps: 2, unpriced_tokens: 32,
        cache_unknown_steps: 2, cache_unknown_tokens: 2_000_000, cache_unknown_usd_range: [0.4, 16],
        cache_estimated_steps: 2, cache_estimated_tokens: 2_000_000, cache_estimated_usd: 0.864221748509,
        cache_range_only_steps: 0, cache_range_only_tokens: 0, usd_estimated: true,
      });
      Object.assign(report.window.buckets[0], {
        exact_usd: 14, metered_exact_plus_proxy_usd: 42, antigravity_list_usd: 14, exact_plus_proxy_usd: 56,
      });
    }
    outgoing.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(report));
    finished.set(range, (finished.get(range) ?? 0) + 1);
  });
  let api, dashboard, proxy, browser;
  try {
    const baseUrl = await listen(semon);
    api = await startPlatformApiServer({
      socketPath, store, env: {}, semonFetch: (...args) => fetch(...args),
      semonSpendOptions: { baseUrl, tokenFile, now: () => Date.now() + cacheOffset },
    });
    const dashboardToken = "1".repeat(64);
    const dashboardTokenFile = join(directory, "dashboard-token");
    await writeFile(dashboardTokenFile, dashboardToken, { mode: 0o600 });
    const publicUrl = new URL("https://dashboard.example.test");
    dashboard = await startPlatformDashboard({ socketPath, publicUrl: publicUrl.origin, tokenFile: dashboardTokenFile });
    proxy = createServer((incoming, outgoing) => {
      const upstream = request(new URL(incoming.url, dashboard.url), {
        headers: { host: publicUrl.host, authorization: `Bearer ${dashboardToken}` },
      }, (response) => {
        outgoing.writeHead(response.statusCode, response.headers);
        response.pipe(outgoing);
      });
      upstream.once("error", () => {
        if (!outgoing.headersSent) outgoing.writeHead(502);
        outgoing.end();
      });
      outgoing.once("close", () => upstream.destroy());
      upstream.end();
    });
    const origin = await listen(proxy);
    browser = await chromium.launch();
    const errors = [];
    async function pageFor(hash, width, selector) {
      const page = await browser.newPage({ viewport: { width, height: 900 }, timezoneId: "UTC", serviceWorkers: "block" });
      await page.clock.setFixedTime(wallClock);
      const statuses = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
      page.on("response", (response) => {
        if (new URL(response.url()).pathname.startsWith("/v1/")) statuses.push(response.status());
      });
      return {
        page,
        async load(phase, expectedValue) {
          statuses.length = 0;
          const start = performance.now();
          const document = phase === "cold" ? await page.goto(origin + hash, { waitUntil: "domcontentloaded" })
            : await page.reload({ waitUntil: "domcontentloaded" });
          await page.waitForFunction(({ selector, expectedValue }) =>
            window.document.querySelector(selector)?.textContent?.includes(expectedValue), { selector, expectedValue });
          const elapsed = performance.now() - start;
          const label = await page.locator(selector).first().innerText();
          assert.doesNotMatch(label, /\b(?:updated|as of|synced|exact.priced|metered)\b|·\s*stale/i, label);
          assert.doesNotMatch(await page.locator("#view").innerText(), /rollup paused/);
          assert.equal(document.status(), 200);
          assert(statuses.length > 0 && statuses.every((status) => status === 200), JSON.stringify(statuses));
          assert(elapsed < 2500, `${hash} ${phase} took ${elapsed.toFixed(0)}ms`);
          t.diagnostic(`${hash} ${width}px ${phase} ${elapsed.toFixed(0)}ms, document 200, API ${statuses.join(",")}, ${label.replace(/\s+/g, " ")}`);
        },
      };
    }
    const home = await pageFor("#home", 390, ".pulse-spend-row");
    const cost = await pageFor("#analytics/cost?range=7d", 728, "#analytics-cost .kpi-cell:first-child");
    const loadBoth = (phase, today, range) => Promise.all([
      home.load(phase, today), cost.load(phase, range),
    ]);
    const ranges = ["today", "7d", "30d"];
    async function finishRefresh(count) {
      const previous = count === 1 ? new Map() : new Map(ranges.map((range) => [range, count - 1]));
      // Both views must render while Today is blocked and the other refreshes are queued.
      assert.deepEqual(finished, previous);
      assert.deepEqual(started, new Map(previous).set("today", count));
      upstream.resolve();
      while (ranges.some((range) => (finished.get(range) ?? 0) < count)) {
        await delay(50, undefined, { signal: t.signal });
      }
      const expected = new Map(ranges.map((range) => [range, count]));
      assert.deepEqual(started, expected);
      assert.deepEqual(finished, expected);
    }
    await loadBoth("cold", "spend unavailable", "Unavailable");
    await finishRefresh(1);
    await loadBoth("warm", "$0.00", "$14.00");
    const weeklySpend = cost.page.locator('#analytics-cost [data-drill-target="spend"]');
    assert.equal(await weeklySpend.locator(".kpi-val").innerText(), "$14.00");
    assert.equal(await weeklySpend.locator(".kpi-foot").innerText(),
      "Some usage not yet priced · Exact subtotal · $28.00 known-cache proxy · $0.86 estimated (cache split from backtest) · $14.00 plan list estimate");
    const goalCost = cost.page.locator('#analytics-cost [data-drill-target="cost-per-goal"] .kpi-val');
    assert.equal(await goalCost.innerText(), "$7.00");
    const cacheDetails = cost.page.locator("#analytics-cost details.cache-estimate-details");
    await cacheDetails.locator("summary").click();
    assert.match(await cacheDetails.innerText(), /\$0\.40–\$16\.00 cache range.*2,000,000 of 2,000,000 cache-unknown tokens estimated/s);
    assert.equal(await cost.page.locator("#analytics-cost .data-health").count(), 0);
    for (const page of [home.page, cost.page]) {
      await assertStaleDetailButton(page);
      assert.equal(await page.locator(".load-error").count(), 0);
    }
    const plan = await cost.page.locator("#analytics-cost .band").filter({ hasText: "Google AI Ultra · plan allocation" }).last().innerText();
    assert.doesNotMatch(plan, /as of|stale/i);
    const chart = cost.page.locator('#analytics-cost [data-metric="pricedUsd"]');
    const inspection = chart.locator(".analytics-readout");
    const hits = chart.locator(".analytics-hit");
    await hits.nth(await hits.count() - 2).dispatchEvent("click");
    const priced = await inspection.innerText();
    assert.match(priced, /\$14\.00/);
    assert.doesNotMatch(priced, /synced|as of/i);
    await hits.last().dispatchEvent("click");
    const unpriced = await inspection.innerText();
    assert.match(unpriced, /Unavailable.*In progress/s);
    assert.doesNotMatch(unpriced, /synced/);
    t.diagnostic(`Priced bucket ${priced.replace(/\s+/g, " ")}. Unpriced bucket ${unpriced.replace(/\s+/g, " ")}.`);
    const healthPage = await browser.newPage({ viewport: { width: 728, height: 900 }, timezoneId: "UTC", serviceWorkers: "block" });
    await healthPage.clock.setFixedTime(wallClock);
    await healthPage.goto(origin + "/#system?tab=data-health");
    const health = healthPage.locator("#system-data-health details.data-health");
    await health.locator("summary").click();
    for (const [range, heading] of [["today", /^Today \(/], ["7d", /^7d \(/], ["30d", /^30d \(/]]) {
      const row = health.locator(".rollup-window").filter({ hasText: heading });
      await row.waitFor({ state: "visible" });
      const label = await row.innerText();
      for (const [otherRange, observation] of Object.entries(observedTimes)) {
        const observationLabel = `as of ${stamp(observation)}`;
        assert.equal(label.includes(observationLabel), range === otherRange, label);
      }
    }
    await healthPage.close();
    cacheOffset = 60_001;
    upstream = Promise.withResolvers();
    await loadBoth("expired", "$0.00", "$14.00");
    for (const page of [home.page, cost.page]) {
      await assertStaleDetailButton(page);
      assert.equal(await page.locator(".load-error").count(), 0);
    }
    await finishRefresh(2);
    await loadBoth("refreshed", "$42.00", "$14.00");
    assert.deepEqual(errors, []);
  } finally {
    upstream.resolve();
    await browser?.close();
    if (proxy) await close(proxy);
    await dashboard?.close();
    await api?.close();
    await close(semon);
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
