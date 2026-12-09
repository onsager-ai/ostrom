import { closeSync, openSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const zone = "Asia/Shanghai";
const query = "range=today&granularity=hour&tz=Asia%2FShanghai";
const summaryPath = `/v1/analytics/summary?${query}`;
const hourMs = 60 * 60_000;
// The documented default for live Semon freshness (docs/platform.md).
const maxObservationAgeMs = 30 * 60_000;
const nextHour = (ms) => (Math.floor(ms / hourMs) + 1) * hourMs;

function readSummary(socketPath, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  return new Promise((resolve) => {
    let status = null;
    const chunks = [];
    const finish = (error) => resolve({ status, error, body: Buffer.concat(chunks) });
    const failed = () => finish(signal.aborted ? "socket-timeout" : "socket-error");
    const call = request({ socketPath, path: summaryPath, method: "GET", agent: false, signal }, (response) => {
      status = response.statusCode;
      response.on("data", (chunk) => chunks.push(chunk));
      response.once("error", failed);
      response.once("end", () => finish(null));
    });
    call.once("error", failed);
    call.end();
  });
}

function utcTimestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(value)) return NaN;
  const time = Date.parse(value);
  // Date.parse can normalize an impossible calendar date or 24:00.
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19) ? time : NaN;
}

function assess({ status, error, body }, midnight, sentAt, receivedAt) {
  if (status !== null && status !== 200) return "socket-http-error";
  if (error !== null) return error;
  let summary;
  try {
    summary = JSON.parse(body);
  } catch {
    return "malformed-summary";
  }
  const from = utcTimestamp(summary?.from);
  const to = utcTimestamp(summary?.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) ||
      [summary.range, summary.granularity, summary.timeZone, summary.spendTimeZone].some((value) => typeof value !== "string")) {
    return "malformed-summary";
  }
  if (summary.range !== "today" || summary.granularity !== "hour" || summary.timeZone !== zone || summary.spendTimeZone !== zone ||
      from !== midnight || to % hourMs !== 0 || to <= from || to > from + 24 * hourMs ||
      to < nextHour(sentAt) || to > nextHour(receivedAt)) return "wrong-window";

  const { series, spend, todayPricedUsd } = summary;
  const count = spend?.bucketsWithSpend;
  if (typeof spend?.rollupPaused === "boolean" && count === undefined && series === undefined &&
      spend.todayObservedAt === undefined) return "live-spend-not-exposed";
  if (!Array.isArray(series) || series.length !== (to - from) / hourMs) return "malformed-summary";
  let pricedRows = 0;
  for (const [index, row] of series.entries()) {
    if (row?.bucket !== new Date(from + index * hourMs).toISOString().slice(0, 13)) return "malformed-summary";
    if (row.pricedUsd === null) continue;
    if (!Number.isFinite(row.pricedUsd)) return "malformed-summary";
    pricedRows++;
  }
  if (count !== pricedRows) return "malformed-summary";
  if (count === 0 && spend.observedAt === null && spend.todayObservedAt === null &&
      spend.pricedUsd === null && todayPricedUsd === null) return "cold-unavailable";

  const observed = [utcTimestamp(spend.observedAt), utcTimestamp(spend.todayObservedAt)];
  if (observed.some((at) => !Number.isFinite(at) || at > receivedAt)) return "invalid-observation";
  if (observed.some((at) => receivedAt - at > maxObservationAgeMs)) return "stale-observation";
  // Both aggregate prices come from the same Semon window for Shanghai Today.
  if (!Number.isFinite(spend.pricedUsd) || spend.pricedUsd !== todayPricedUsd) return "malformed-summary";
  return count === 0 ? "empty-priced-buckets" : "passed";
}

export async function smokeCostPromotion({ socketPath, evidencePath, budgetMs = 35_000, requestMs = 4_000, retryMs = 1_000 }) {
  // Open before contacting the socket. Exclusive creation avoids following a symlink or overwriting evidence.
  const evidence = openSync(evidencePath, "wx", 0o600);
  try {
    const attempts = [];
    const startedAt = Date.now();
    const day = new Intl.DateTimeFormat("sv-SE", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(startedAt);
    const midnight = Date.parse(`${day}T00:00:00+08:00`);
    const start = performance.now();
    const deadline = start + budgetMs;
    let outcome = "budget-exhausted";
    while (performance.now() < deadline) {
      const sentAt = Date.now();
      const sent = performance.now();
      const timeoutMs = Math.min(requestMs, Math.floor(deadline - sent));
      if (timeoutMs <= 0) break;
      const response = await readSummary(socketPath, timeoutMs);
      const received = performance.now();
      const receivedAt = Date.now();
      const result = received >= deadline ? "past-deadline" : assess(response, midnight, sentAt, receivedAt);
      attempts.push({ startedAt: new Date(sentAt).toISOString(), elapsedMs: Math.round(sent - start),
        durationMs: Math.round(received - sent), timeoutMs, status: response.status, error: response.error,
        result, body: response.body });
      if (result === "past-deadline" || (result === "socket-timeout" && timeoutMs < requestMs)) break;
      if (result !== "cold-unavailable") {
        outcome = result;
        break;
      }
      outcome = "cold-budget-exhausted";
      const remaining = Math.floor(deadline - performance.now());
      if (remaining < 1) break;
      await sleep(Math.min(retryMs, remaining));
    }
    const probeElapsedMs = Math.round(performance.now() - start);
    const upstream = { request: `GET /api/analytics/spend?${query}`, originalOutcome: "not-exposed-by-socket" };
    writeFileSync(evidence, JSON.stringify({ request: `GET ${summaryPath}`, day, budgetMs, maxObservationAgeMs,
      probeElapsedMs, outcome, upstream,
      attempts: attempts.map(({ body, ...attempt }) => ({ ...attempt, bodyBase64: body.toString("base64") })),
    }, null, 2) + "\n");
    return outcome;
  } finally {
    closeSync(evidence);
  }
}

async function main() {
  let socketPath, evidencePath;
  try {
    const { values } = parseArgs({ options: { socket: { type: "string" }, evidence: { type: "string" } } });
    socketPath = values.socket;
    evidencePath = values.evidence;
    if (!socketPath || !evidencePath || !isAbsolute(socketPath) || !isAbsolute(evidencePath)) throw new Error();
  } catch {
    console.error("Usage: node scripts/smoke-cost-promotion.mjs --socket /absolute/path --evidence /absolute/new-file.json");
    return 1;
  }
  try {
    const outcome = await smokeCostPromotion({ socketPath, evidencePath });
    if (outcome === "passed") {
      console.log("Cost smoke passed. Evidence saved privately.");
      return 0;
    }
    console.error(`Cost smoke failed (${outcome}). Evidence saved privately. The socket does not expose the original Semon outcome.`);
  } catch {
    console.error("Cost smoke could not complete its check and save evidence. Check the socket and evidence paths and permissions.");
  }
  return 1;
}

if (import.meta.main) process.exitCode = await main();
