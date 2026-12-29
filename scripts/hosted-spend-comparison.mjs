import { equal } from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { semonFixtureToken, semonSpendV2Fixture } from "../src/platform/semon-api.fixture.ts";

const now = "2026-12-09T12:24:00.000Z";
const generated = "2026-12-09T12:23:00.000Z";
const zone = "Asia/Shanghai";
const day = "2026-12-09";
const todayQuery = "range=today&granularity=hour&tz=Asia%2FShanghai";
const route = `/v1/analytics/summary?${todayQuery}`;
const deadlineMs = 2_000;
const hardTimeoutMs = 5_000;
const todayPath = `/api/analytics/spend?${todayQuery}`;
const sha256 = (body) => createHash("sha256").update(body).digest("hex");
const fixtureBodies = Object.fromEntries(["today", "7d", "30d"].map((range) => {
  const granularity = range === "today" ? "hour" : "day";
  const report = semonSpendV2Fixture(generated, { range, tz: zone, granularity, todayUsd: 4 });
  const [priced] = report.window.buckets;
  const current = { ...report.window.current, metered_exact_plus_proxy_usd: 4, exact_plus_proxy_usd: 4,
    antigravity_list_usd: 0, total_tokens: 10, unpriced_tokens: 0, unpriced_steps: 0 };
  report.window = { ...report.window, current, buckets: [priced] };
  if (range === "30d") report.window.from_date = "2026-11-10";
  report.buckets.hourly_48h = [{ ...current, bucket: `${day}T06` }];
  report.totals.today = current;
  const params = new URLSearchParams({ range, granularity, tz: zone });
  return [`/api/analytics/spend?${params}`, Buffer.from(JSON.stringify(report))];
}));

function readSocket(socketPath, path) {
  return new Promise((resolve, reject) => {
    const call = request({ socketPath, path, method: "GET", agent: false, signal: AbortSignal.timeout(hardTimeoutMs) }, async (res) => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) });
      } catch (error) {
        reject(error);
      }
    });
    call.once("error", reject).end();
  }).catch((error) => ({ status: null, error: error.code ?? error.name }));
}

function summarize({ status, body, error }) {
  if (status !== 200) return { status, error: error ?? body?.error ?? null };
  const { range, from, to, granularity, timeZone, spendTimeZone, spend, series, todayPricedUsd } = body;
  return { status, range, from, to, granularity, timeZone, spendTimeZone, todayPricedUsd,
    pricedUsd: spend?.pricedUsd, bucketsWithSpend: spend?.bucketsWithSpend, bucketCount: series?.length,
    observedAt: spend?.observedAt, stale: spend?.stale, todayObservedAt: spend?.todayObservedAt, todayStale: spend?.todayStale };
}

async function runArm(checkout, mode) {
  const load = (path) => import(pathToFileURL(join(checkout, "src/platform", path)).href);
  const { PlatformStore } = await load("store.ts");
  const { startPlatformApiServer } = await load("api.ts");
  const { parseSemonSpendV2 } = await load("semon-api.ts");
  const directory = mkdtempSync(join(tmpdir(), "ostrom-spend-"));
  const socketPath = join(directory, "api.sock");
  const { token, tokenFile } = semonFixtureToken(directory);
  const origin = performance.now();
  const elapsed = () => Math.round(performance.now() - origin);
  const requests = [];
  const release = Promise.withResolvers();
  const todayFinished = Promise.withResolvers();
  const relay = createServer(async (req, res) => {
    const body = fixtureBodies[req.url];
    const authenticated = req.headers.authorization === `Bearer ${token}`;
    const status = !authenticated ? 403 : req.method === "GET" && body ? 200 : 404;
    const record = { method: req.method, path: req.url, authenticated, status,
      bodySha256: status === 200 ? sha256(body) : null, requestedAtMs: elapsed(), finishedAtMs: null };
    requests.push(record);
    res.once("finish", () => { record.finishedAtMs = elapsed(); });
    res.writeHead(status, { "content-type": "application/json" });
    if (status !== 200) return res.end("{}");
    if (req.url === todayPath) {
      res.once("close", todayFinished.resolve);
      res.once("finish", todayFinished.resolve);
      if (mode === "delayed") {
        res.flushHeaders();
        await release.promise;
      }
    }
    res.end(body);
  });

  let store, api;
  try {
    relay.listen(0, "127.0.0.1");
    await once(relay, "listening");
    mock.timers.enable({ apis: ["Date"], now: Date.parse(now) });
    store = PlatformStore.open(join(directory, "platform.sqlite"), { now: () => new Date() });
    api = await startPlatformApiServer({ store, socketPath, now: Date.now, controlModelIntervalMs: 0,
      env: { XDG_STATE_HOME: directory, OSTROM_DISPLAY_TIMEZONE: zone }, semonFetch: fetch.bind(globalThis),
      semonSpendOptions: { baseUrl: `http://127.0.0.1:${relay.address().port}`, tokenFile } });
    const health = await readSocket(socketPath, "/v1/health");
    const requestsBeforeSummary = requests.length;
    const firstStartedAtMs = elapsed();
    const first = summarize(await readSocket(socketPath, route));
    const firstReturnedAtMs = elapsed();
    const today = requests.find(({ path }) => path === todayPath);
    const todayFinishedBeforeFirst = today?.finishedAtMs != null;
    const releasedAtMs = mode === "delayed" ? elapsed() : null;
    release.resolve();
    let warm = null;
    if (mode === "delayed") {
      if (today && today.finishedAtMs === null) await todayFinished.promise;
      // A fresh socket read can join the refresh already consuming the released body.
      warm = summarize(await readSocket(socketPath, route));
    }
    let todaySchema = "accepted";
    try {
      parseSemonSpendV2(JSON.parse(fixtureBodies[todayPath]));
    } catch (error) {
      todaySchema = error.message;
    }
    return { mode, health, requestsBeforeSummary, firstStartedAtMs, firstReturnedAtMs, todayFinishedBeforeFirst,
      releasedAtMs, first, warm, todaySchema, requests };
  } finally {
    release.resolve();
    const closed = new Promise((resolve) => relay.close(resolve));
    relay.closeAllConnections();
    await closed;
    await api?.close();
    store?.close();
    mock.timers.reset();
    rmSync(directory, { recursive: true, force: true });
  }
}

const boundary = { status: 200, range: "today", from: "2026-12-08T16:00:00.000Z", to: "2026-12-09T13:00:00.000Z",
  granularity: "hour", timeZone: zone, spendTimeZone: zone, bucketCount: 21, stale: false, todayStale: false };
const available = { ...boundary, todayPricedUsd: 4, pricedUsd: 4, bucketsWithSpend: 1, observedAt: generated, todayObservedAt: generated };
const unavailable = { ...boundary, todayPricedUsd: null, pricedUsd: null, bucketsWithSpend: 0, observedAt: null, todayObservedAt: null };
const matches = (summary, expected) => Object.entries(expected).every(([key, value]) => summary?.[key] === value);

function evaluate(arm) {
  if (arm.error || arm.health.status !== 200 || arm.health.body?.ok !== true || arm.requestsBeforeSummary !== 0) return "inconclusive";
  const today = arm.requests.find(({ path }) => path === todayPath);
  if (!today || today.status !== 200 || !today.authenticated || today.finishedAtMs === null ||
      today.bodySha256 !== sha256(fixtureBodies[todayPath])) return "inconclusive";
  if (arm.mode === "immediate") {
    if (!arm.todayFinishedBeforeFirst) return "inconclusive";
    return arm.todaySchema === "accepted" && matches(arm.first, available) ? "pass" : "fail";
  }
  if (today.requestedAtMs > arm.firstReturnedAtMs || arm.todayFinishedBeforeFirst || today.finishedAtMs < arm.releasedAtMs ||
      arm.releasedAtMs - arm.firstStartedAtMs < deadlineMs) return "inconclusive";
  return arm.todaySchema === "accepted" && matches(arm.first, unavailable) && matches(arm.warm, available) ? "pass" : "fail";
}

const [firstArg, secondArg, outputArg] = process.argv.slice(2);
if (firstArg === "--arm") {
  writeFileSync(process.argv[5], JSON.stringify(await runArm(secondArg, outputArg)));
} else {
  const pins = { restored: "d01743b42ec8ae8609462efaf7e18ff10ba8beea", candidate: "d6f6b9271eade85e66ce27225a9e01911bdac418" };
  const results = {};
  for (const [label, checkout] of [["restored", firstArg], ["candidate", secondArg]]) {
    const revision = execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    equal(revision, pins[label]);
    results[label] = { revision };
    for (const mode of ["immediate", "delayed"]) {
      const output = `${outputArg}.${label}.${mode}`;
      const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--arm", checkout, mode, output],
        { timeout: 18_000, stdio: "inherit" });
      const arm = child.status === 0 ? JSON.parse(readFileSync(output, "utf8")) :
        { mode, error: child.error?.code ?? child.signal ?? `exit ${child.status}` };
      results[label][mode] = { ...arm, outcome: evaluate(arm) };
    }
  }
  const outcomes = Object.fromEntries(["immediate", "delayed"].map((mode) => [mode,
    results.restored[mode].outcome !== "pass" || results.candidate[mode].outcome === "inconclusive" ? "inconclusive" :
      results.candidate[mode].outcome === "pass" ? "parity" : "candidate regression"]));
  const hashes = Object.fromEntries(Object.entries(fixtureBodies).map(([path, body]) =>
    [path, sha256(body)]));
  const report = JSON.stringify({ now, request: `GET ${route}`, deadlineMs, hardTimeoutMs, expected: { available, unavailable },
    fixtureSha256: hashes, outcomes, results }, null, 2);
  writeFileSync(outputArg, report + "\n");
  console.log(report);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Synthetic Today spend comparison\n\n${Object.entries(outcomes)
    .map(([mode, verdict]) => `- ${mode} — ${verdict}`).join("\n")}\n\nFull evidence is in the ostrom-hosted-spend-comparison artifact.\n`);
}
