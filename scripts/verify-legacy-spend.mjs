import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { mock } from "node:test";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";

const day = 86_400_000;
const keyFor = (range) => `range=${range}&granularity=${range === "today" ? "hour" : "day"}&tz=UTC`;
const ranges = ["today", "7d", "30d"];
const digestWindow = "13:00Z";
const gap = "band held after 3 QA fails on legacy-producer rollups";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const money = (usd) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(usd);
const legacyRevision = "0ca55bfe0e5ba409fbf4370257a879db6fb4ce9f";
const legacyBinary = "99bd18ad2c83ce50ead539d06a2ed4c02306613e8527e48a1608d5419be74865";
const run = promisify(execFile);
const { values } = parseArgs({ options: {
  checkout: { type: "string" }, crossover: { type: "string" }, historical: { type: "string" },
  "historical-sha256": { type: "string" }, receipt: { type: "string" }, "control-only": { type: "boolean" },
} });
const control = values["control-only"];
const historicalInput = values.historical && values["historical-sha256"];
assert.ok(values.checkout && values.crossover && process.env.DUHEM_SIDECAR_DIR &&
  Boolean(values.historical) === Boolean(values["historical-sha256"]) &&
  (control ? !values.receipt : historicalInput && values.receipt),
"Set DUHEM_SIDECAR_DIR and pass --checkout, --crossover, --historical, --historical-sha256 and --receipt. Use --control-only for a spend-only diagnostic without a receipt.");

const checkout = resolve(values.checkout);
const git = (...args) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
const sha = git("rev-parse", "HEAD");
assert.equal(git("status", "--porcelain", "--untracked-files=no"), "", "Candidate checkout has tracked changes");
const load = (path) => import(pathToFileURL(join(checkout, path)).href);
const { PlatformStore } = await load("src/platform/store.ts");
const { PlatformApiClient, startPlatformApiServer } = await load("src/platform/api.ts");
const { startPlatformDashboard } = await load("src/platform/dashboard.ts");
const { chromium } = await import(pathToFileURL(join(process.env.DUHEM_SIDECAR_DIR, "node_modules/playwright/index.mjs")).href);

async function readCrossover(path) {
  const bytes = await readFile(path);
  const { producer, reports } = JSON.parse(bytes);
  assert.equal(producer.revision, legacyRevision, "Wrong crossover producer revision");
  assert.ok(typeof producer.evidence === "string" && producer.evidence.trim(), "Source needs a private custody reference");
  assert.equal(producer.input, "synthetic-native-events", "Wrong source kind for crossover");
  assert.equal(producer.sha256, legacyBinary, "Wrong crossover producer binary");

  const today = reports[keyFor("today")];
  const recordedAt = Date.parse(today.generated_at_utc);
  assert.ok(Number.isFinite(recordedAt), "Missing producer clock");
  for (const range of ranges) {
    const report = reports[keyFor(range)];
    assert.equal(report.window.range, range, `Capture is missing the original ${range} response`);
    assert.equal(report.window.tz, "UTC");
    assert.equal(report.date_utc, today.date_utc, "Reports must come from the same capture day");
    assert.ok(Math.abs(Date.parse(report.generated_at_utc) - recordedAt) <= 60_000, "Reports must come from the same capture");
    for (const field of ["cache_unknown_usd_range", "cache_unknown_tokens", "cache_unknown_steps"]) {
      assert.ok(!Object.hasOwn(report.totals[range], field), "Expected pre-#901 rollups");
    }
  }
  const yesterday = new Date(Date.parse(today.date_utc) - day).toISOString().slice(0, 10);
  const expected = {
    today: today.totals.today.exact_plus_proxy_usd,
    yesterday: today.buckets.daily_90d.find(({ bucket }) => bucket === yesterday)?.exact_plus_proxy_usd ?? 0,
    "7d": reports[keyFor("7d")].totals["7d"].exact_plus_proxy_usd,
    "30d": reports[keyFor("30d")].totals["30d"].exact_plus_proxy_usd,
  };
  assert.ok(Object.values(expected).every((usd) => Number.isFinite(usd) && usd >= 0) &&
    Object.values(expected).some((usd) => usd > 0), "Capture lacks usable spend");
  const week = reports[keyFor("7d")];
  const calendarTotal = week.window.buckets.reduce((sum, row) => sum + row.exact_plus_proxy_usd, 0);
  assert.ok(week.window.from_date === "2026-12-01" && today.date_utc === "2026-12-07" &&
    Math.abs(expected["7d"] - 10.2505) < 1e-9 && Math.abs(calendarTotal - 9.4085) < 1e-9,
    "The pinned November 30 crossover is absent from the producer responses");
  return { reports, recordedAt, expected, evidence: { input: producer.input, recordingSha256: sha256(bytes),
    producerRevision: producer.revision, producerSha256: producer.sha256 } };
}

async function readHistorical(path, expectedHash) {
  const bytes = await readFile(path);
  const recordingSha256 = sha256(bytes);
  assert.equal(recordingSha256, expectedHash, "Historical capture differs from its custody checksum");
  const report = JSON.parse(bytes);
  const recordedAt = Date.parse(report.generated_at_utc);
  assert.ok(Number.isFinite(recordedAt) && recordedAt < Date.parse("2026-12-07T07:30:00Z"),
    "Historical spend report must predate the #901 cutover");
  assert.ok(ranges.every((range) => report.totals[range] && !Object.hasOwn(report.totals[range], "cache_unknown_usd_range")),
    "Historical spend lacks pre-#901 combined rollups");
  return { reports: { "": report }, recordedAt, evidence: { input: "historical-spend-snapshot", recordingSha256 } };
}

async function replay({ reports, recordedAt, expected }) {
  // The receiver serves only original responses for the recorded queries.
  // Candidate code still performs its normal HTTP request, parsing and projection.
  const directory = await mkdtemp(join(tmpdir(), "ostrom-legacy-spend-"));
  const socketPath = join(directory, "api.sock");
  const token = randomBytes(32).toString("hex");
  const tokenFile = join(directory, "semon-token.json");
  const received = new Set();
  const upstream = createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    if (request.method !== "GET" || url.pathname !== "/api/analytics/spend" ||
        request.headers.authorization !== `Bearer ${token}`) return response.writeHead(403).end();
    const query = url.searchParams.toString();
    if (!Object.hasOwn(reports, query)) return response.writeHead(404).end();
    received.add(query);
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reports[query]));
  });
  let store, api, dashboard, browser;
  try {
    await writeFile(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
    await new Promise((done, fail) => upstream.once("error", fail).listen(0, "127.0.0.1", done));
    const clock = new Date(recordedAt);
    mock.timers.enable({ apis: ["Date"], now: recordedAt });
    store = PlatformStore.open(join(directory, "platform.sqlite"), { now: () => clock });
    const baseUrl = `http://127.0.0.1:${upstream.address().port}`;
    api = await startPlatformApiServer({ store, socketPath, env: { XDG_STATE_HOME: directory },
      semonFetch: fetch.bind(globalThis), ...(expected && { semonSpendOptions: { baseUrl, tokenFile } }) });
    const client = new PlatformApiClient(socketPath);
    const cli = async (...args) => (await run(process.execPath,
      [join(checkout, "src/platform/ostrom-cli.ts"), ...args, "--socket", socketPath], { timeout: 15_000 })).stdout;
    if (!expected) {
      const original = reports[""];
      const result = await client.request("POST", "/v1/semon/sync", { baseUrl, tokenFile, endpoints: "spend" });
      assert.equal(result.snapshots.length, 1, "Historical spend was not persisted");
      assert.ok(received.has(""), "Candidate did not fetch the original unparameterized report");
      const apiRead = await client.request("GET", "/v1/semon/analytics");
      const cliRead = JSON.parse(await cli("semon", "analytics", "--json"));
      for (const { spend } of [apiRead, cliRead]) {
        assert.equal(spend.generatedAt, original.generated_at_utc);
        assert.equal(spend.dateUtc, original.date_utc);
        assert.equal(spend.snapshot, original.snapshot);
        for (const range of ["today", "24h", "7d", "30d"]) {
          assert.ok(Number.isFinite(original.totals[range].exact_plus_proxy_usd), `Historical ${range} total is missing`);
          assert.equal(spend.totals[range].exact_plus_proxy_usd, original.totals[range].exact_plus_proxy_usd,
            `Stored analytics changed the historical ${range} total`);
        }
      }
      console.log("Historical spend snapshot: combined totals preserved through sync, analytics API and CLI");
      return;
    }
    const today = reports[keyFor("today")];
    const cost = (await client.request("GET", "/v1/dashboard?tz=UTC")).spend;
    assert.deepEqual(cost.windows.map(({ key }) => key).sort(), ["30d", "7d", "today", "yesterday"], "Unexpected cost windows");
    for (const key of ["7d", "30d", "today", "yesterday"]) {
      const window = cost.windows.find((entry) => entry.key === key);
      const { usdEst } = window;
      assert.ok(Number.isFinite(usdEst) && Math.abs(usdEst - expected[key]) < 1e-9,
        `Spend API ${key} changed the legacy producer's combined estimate`);
      assert.equal(window.cacheUnknownBand, undefined, `Spend API ${key} exposed a separate band`);
      if (key === "7d" || key === "30d") {
        const until = reports[keyFor(key)].generated_at_utc;
        assert.equal(window.rolling, true);
        assert.equal(window.until, until);
        assert.equal(window.since, new Date(Date.parse(until) - parseInt(key, 10) * day).toISOString());
      }
    }
    assert.ok(ranges.every((range) => received.has(keyFor(range))), "Candidate did not fetch all three producer windows");

    const digest = await cli("digest", "--window", digestWindow);
    assert.ok(digest.includes("**Metered cash (access=api)**") && digest.includes(today.date_utc),
      "Owner Digest did not consume the dated producer report");
    assert.ok(!digest.includes("**Cache-unknown cost band**"), "Owner Digest exposed a separate band");

    dashboard = await startPlatformDashboard({ socketPath });
    const url = new URL(dashboard.url);
    assert.equal((await fetch(new URL("/v1/dashboard", url))).status, 401, "Dashboard served spend without auth");
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, timezoneId: "UTC",
      locale: "en-US", serviceWorkers: "block" });
    page.setDefaultTimeout(8_000);
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort());
    await page.clock.setFixedTime(clock);
    const costPage = await page.goto(url.href);
    assert.equal(costPage.status(), 200, "Cost dashboard failed to load");
    await page.waitForFunction(() => !location.hash.startsWith("#token="));
    await page.evaluate(() => { location.hash = "#analytics/cost?range=7d"; });
    await page.locator("#analytics-cost .kpi-cell:first-child:not(.skel-kpi)").waitFor({ state: "visible" });
    assert.equal(await page.locator("#analytics-cost details.data-health").count(), 0, "Cost dashboard exposed the Data Health disclosure");
    assert.equal(await page.getByText("Cache-unknown cost band", { exact: true }).count(), 0, "Cost dashboard exposed a separate band");

    await page.evaluate(() => { location.hash = "#system?tab=data-health"; });
    const disclosure = page.locator("#system-data-health details.data-health");
    await disclosure.locator("summary").click();
    assert.match(await disclosure.innerText(), /Combined list-equivalent rollups/);
    assert.doesNotMatch(await disclosure.innerText(), /excluded from rollup total/i);
    for (const [key, expectedUsd] of Object.entries(expected)) {
      const label = key === "today" ? "Today" : key === "yesterday" ? "Yesterday" : key;
      const row = disclosure.locator(".rollup-window").filter({ hasText: new RegExp(`^${label}\\s`) });
      assert.equal(await row.locator(".rollup-amount").innerText(), money(expectedUsd), `Cost dashboard ${key} changed the combined estimate`);
    }
    assert.equal(await page.getByText("Cache-unknown cost band", { exact: true }).count(), 0, "Data Health exposed a separate band");

    if (!control) {
      const route = "/v1/control-model/health";
      const readout = await client.request("GET", route);
      const { exactRealCompute, flatSubscriptionShadow, proxyAndRangeEstimates: thirdClass } = readout.costPerDeliverable;
      const week = reports[keyFor("7d")].totals["7d"];
      assert.equal(readout.mode, "shadow_readout");
      assert.equal(readout.actuationEnabled, false);
      assert.equal(exactRealCompute.usd7d, week.metered_exact_usd);
      assert.equal(flatSubscriptionShadow.listUsd7d, week.antigravity_list_usd);
      assert.equal(thirdClass.status, "missing");
      assert.equal(thirdClass.gap, gap);
      for (const key of ["proxyUsd7d", "proxyUsdToday", "perMergedPr7d", "perGoalDone7d",
        "cacheUnknownUsdRange7d", "cacheUnknownTokens7d", "cacheUnknownSteps7d",
        "cacheUnknownUsdRangeToday", "cacheUnknownTokensToday", "cacheUnknownStepsToday"]) {
        assert.equal(thirdClass[key], null, `Missing estimate has a value in ${key}`);
      }
      assert.deepEqual(JSON.parse(await cli("control-model", "health", "--json")).costPerDeliverable, readout.costPerDeliverable);
      assert.ok(digest.includes("System health (shadow)") && digest.includes(`proxy & cache-unknown band [missing] · ${gap}`),
        "Owner Digest hid the missing third class");
      await page.evaluate(() => { location.hash = "#analytics/health"; });
      const row = page.locator(".system-health .health-money-row").filter({ hasText: "Proxy & cache-unknown band" });
      assert.match(await row.innerText(), /\bmissing\b/);
      await row.getByText(gap, { exact: true }).waitFor({ state: "visible" });
      console.log("Step 1A: missing third class checked through health API, CLI, Owner Digest and dashboard");
    }
    console.log("Authentic producer on synthetic events: combined legacy windows checked through API, Owner Digest and dashboard");
  } finally {
    await browser?.close();
    await dashboard?.close();
    await api?.close();
    store?.close();
    if (upstream.listening) await new Promise((done) => upstream.close(done));
    mock.timers.reset();
    await rm(directory, { recursive: true, force: true });
  }
}

try {
  const crossover = await readCrossover(values.crossover);
  await replay(crossover);
  if (historicalInput) {
    const historical = await readHistorical(values.historical, values["historical-sha256"]);
    await replay(historical);
    if (!control) {
      assert.equal(git("rev-parse", "HEAD"), sha, "Candidate revision changed during the replay");
      await writeFile(values.receipt, JSON.stringify({ sha, verdict: "pass", crossover: crossover.evidence,
        historical: historical.evidence }) + "\n",
        { flag: "wx", mode: 0o600 });
    }
  }
} catch (error) {
  console.error(`Legacy spend verification failed: ${error.message}`);
  process.exitCode = 1;
}
