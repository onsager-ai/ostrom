import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

// @ts-expect-error The standalone operator command is a JavaScript CLI.
import { smokeCostPromotion } from "../../scripts/smoke-cost-promotion.mjs";

const run = promisify(execFile);
const script = fileURLToPath(new URL("../../scripts/smoke-cost-promotion.mjs", import.meta.url));
const requestLine = "GET /v1/analytics/summary?range=today&granularity=hour&tz=Asia%2FShanghai";
const upstreamLine = "GET /api/analytics/spend?range=today&granularity=hour&tz=Asia%2FShanghai";
const now = Date.parse("2026-12-09T12:24:00.000Z");
const midnight = "2026-12-08T16:00:00.000Z";
const observation = "2026-12-09T12:23:00.000Z";
const privateMarker = "synthetic-private-account-data";

function summary({ count = 1, observedAt = observation, price = observedAt === null ? null : count }: {
  count?: number; observedAt?: string | null; price?: number | null;
} = {}) {
  const series = Array.from({ length: 21 }, (_, hour) => ({
    bucket: new Date(Date.parse(midnight) + hour * 60 * 60_000).toISOString().slice(0, 13),
    pricedUsd: hour < count ? price : null,
  }));
  return { range: "today", granularity: "hour", timeZone: "Asia/Shanghai", spendTimeZone: "Asia/Shanghai",
    from: midnight, to: "2026-12-09T13:00:00.000Z", series, todayPricedUsd: price,
    spend: { bucketsWithSpend: count, observedAt, todayObservedAt: observedAt, pricedUsd: price },
    other: privateMarker };
}

async function fixture(t: TestContext, respond: (res: ServerResponse, attempt: number) => void) {
  const dir = mkdtempSync(join(tmpdir(), "cost-smoke-"));
  const socketPath = join(dir, "api.sock");
  const evidencePath = join(dir, "evidence.json");
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    respond(res, requests.length);
  });
  t.after(() => new Promise<void>((resolve) => {
    server.close(() => { rmSync(dir, { recursive: true, force: true }); resolve(); });
    server.closeAllConnections();
  }));
  server.listen(socketPath);
  await once(server, "listening");
  return { dir, socketPath, evidencePath, requests, evidence: () => JSON.parse(readFileSync(evidencePath, "utf8")) };
}

test("Cost smoke tolerates the proven cold response and keeps the exact socket bodies private", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const cold = JSON.stringify(summary({ count: 0, observedAt: null }));
  const warm = JSON.stringify(summary({ price: 0 }));
  const f = await fixture(t, (res, attempt) => res.end(attempt === 1 ? cold : warm));
  assert.equal(await smokeCostPromotion({ ...f, budgetMs: 2_000, retryMs: 10 }), "passed");
  assert.deepEqual(f.requests, [requestLine, requestLine]);
  const evidence = f.evidence();
  assert.equal(evidence.day, "2026-12-09");
  assert.equal(evidence.maxObservationAgeMs, 30 * 60_000);
  assert.deepEqual(evidence.attempts.map(({ status, result }: { status: number; result: string }) => [status, result]),
    [[200, "cold-unavailable"], [200, "passed"]]);
  assert.equal(evidence.attempts[0].startedAt, new Date(now).toISOString());
  assert(evidence.attempts[1].elapsedMs > evidence.attempts[0].elapsedMs);
  assert(evidence.probeElapsedMs >= evidence.attempts[1].elapsedMs);
  assert.deepEqual(evidence.attempts.map(({ bodyBase64 }: { bodyBase64: string }) => Buffer.from(bodyBase64, "base64").toString()),
    [cold, warm]);
  assert.equal(statSync(f.evidencePath).mode & 0o777, 0o600);
  // The only other entry is the existing socket. A smoke never invokes a rollout or rollback.
  assert.deepEqual(readdirSync(f.dir).sort(), ["api.sock", "evidence.json"]);
  await assert.rejects(smokeCostPromotion(f), { code: "EEXIST" });
  assert.equal(f.requests.length, 2);
});

test("Cost smoke exhausts one budget, clips a stalled response and identifies the missing upstream outcome", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const budgetMs = 500;
  const f = await fixture(t, (res, attempt) => {
    if (attempt === 1) res.end(JSON.stringify(summary({ count: 0, observedAt: null })));
    else res.write("{");
  });
  assert.equal(await smokeCostPromotion({ ...f, budgetMs, requestMs: 500, retryMs: 25 }), "cold-budget-exhausted");
  const evidence = f.evidence();
  assert.deepEqual(evidence.upstream, { request: upstreamLine, originalOutcome: "not-exposed-by-socket" });
  assert.deepEqual(f.requests, [requestLine, requestLine]);
  const [cold, stalled] = evidence.attempts;
  assert.equal(cold.result, "cold-unavailable");
  assert.equal(stalled.error, "socket-timeout");
  assert.equal(stalled.status, 200);
  assert.equal(stalled.bodyBase64, Buffer.from("{").toString("base64"));
  assert(stalled.timeoutMs < 500);
  assert(stalled.elapsedMs + stalled.timeoutMs <= budgetMs + 1);
});

test("Cost smoke stops at terminal socket responses", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const warm = summary();
  const cold = summary({ count: 0, observedAt: null });
  const examples = [
    ["wrong window", 200, { ...warm, from: "2026-12-09T00:00:00.000Z" }, "wrong-window"],
    ["stale observation", 200, summary({ observedAt: "2026-12-09T11:53:59Z" }), "stale-observation"],
    ["future observation", 200, summary({ observedAt: "2026-12-09T12:24:01Z" }), "invalid-observation"],
    ["fresh empty window", 200, summary({ count: 0 }), "empty-priced-buckets"],
    ["warm without series", 200, { ...warm, series: undefined }, "malformed-summary"],
    ["cold without series", 200, { ...cold, series: undefined }, "malformed-summary"],
    ["warm with a duplicate hour", 200,
      { ...warm, series: [warm.series[0], warm.series[0], ...warm.series.slice(2)] }, "malformed-summary"],
    ["warm with nonnumeric row price", 200,
      { ...warm, series: [{ ...warm.series[0], pricedUsd: "1" }, ...warm.series.slice(1)] }, "malformed-summary"],
    ["warm with null totals", 200,
      { ...warm, todayPricedUsd: null, spend: { ...warm.spend, pricedUsd: null } }, "malformed-summary"],
    ["warm with unequal totals", 200, { ...warm, todayPricedUsd: 2 }, "malformed-summary"],
    ["warm with wrong priced row count", 200,
      { ...warm, spend: { ...warm.spend, bucketsWithSpend: 2 } }, "malformed-summary"],
    ["invalid JSON", 200, "{", "malformed-summary"],
    ["socket HTTP error", 503, privateMarker, "socket-http-error"],
  ] as const;
  for (const [name, status, response, expected] of examples) {
    await t.test(name, async (sub) => {
      const f = await fixture(sub, (res) => {
        res.statusCode = status;
        res.end(typeof response === "string" ? response : JSON.stringify(response));
      });
      assert.equal(await smokeCostPromotion({ ...f, retryMs: 10 }), expected);
      assert.deepEqual(f.requests, [requestLine]);
      assert.equal(f.evidence().attempts[0].status, status);
    });
  }
});

test("the standalone command exits nonzero and keeps a failed response out of console output", async (t) => {
  const f = await fixture(t, (res) => { res.statusCode = 503; res.end(privateMarker); });
  await assert.rejects(run(process.execPath, [script, "--socket", f.socketPath, "--evidence", f.evidencePath], { timeout: 5_000 }),
    { code: 1, stdout: "", stderr: /^Cost smoke failed \(socket-http-error\)\. Evidence saved privately\. The socket does not expose the original Semon outcome\.\n$/ });
  assert.deepEqual(f.requests, [requestLine]);
  assert.equal(f.evidence().attempts[0].bodyBase64, Buffer.from(privateMarker).toString("base64"));
});
