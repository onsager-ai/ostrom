import assert from "node:assert/strict";
import { test } from "node:test";

import { estimateDashboardSpend, parseDashboardRates, spendMethodShares } from "./dashboard-spend.ts";
import { emptySemonPricingPilot, semonPricingPilot } from "./spend.fixture.ts";
import {
  parseSemonPricingPilotReport, querySemonTeamRollups, refreshSpendSnapshots, SemonCliSpendSource, SemonPricingPilotValidationError,
} from "./spend.ts";
import { PlatformStore } from "./store.ts";

test("the pricing pilot reader agrees with the pinned Semon report, including empty cohorts", () => {
  for (const report of [semonPricingPilot, emptySemonPricingPilot]) {
    assert.deepEqual(parseSemonPricingPilotReport(JSON.parse(JSON.stringify(report))), report);
  }

  const report = {
    ...emptySemonPricingPilot,
    since_utc: "2026-12-01T01:25:00+00:00",
    until_utc: "2026-12-01T01:25:00.000001+00:00",
    plain_codex_estimate_label: "  estimate: requested-model list rate, served model unverified\n",
    billing_mode: null,
  };
  assert.deepEqual(parseSemonPricingPilotReport(report), report);
});

test("the pricing pilot reader rejects missing and malformed fields", () => {
  const entries = Object.entries(semonPricingPilot);
  for (const [field] of entries) {
    const missing = Object.fromEntries(entries.filter(([name]) => name !== field));
    assert.throws(() => parseSemonPricingPilotReport(missing), {
      message: `invalid Semon pricing pilot ${field}`,
    });
  }
  const malformed = [
    null, [], { ...semonPricingPilot, eligible_steps: -1 },
    { ...semonPricingPilot, eligible_tokens: Number.MAX_SAFE_INTEGER + 1 },
    { ...semonPricingPilot, verified_or_scenario_95_pct_gate_met: "false" },
    { ...semonPricingPilot, unsupported_token_share_pct: 101 },
    { ...semonPricingPilot, plain_codex_estimate_label: null },
    { ...semonPricingPilot, reported_usd: Infinity },
    { ...semonPricingPilot, requested_route_standard_list_scenario_usd: "0.005" },
    { ...semonPricingPilot, unvalued_tokens_by_cause: [] },
    { ...semonPricingPilot, unvalued_tokens_by_cause: { missing: { tokens: 1, steps: 1, supported: 1 } } },
    { ...semonPricingPilot, asi_snapshot: 41 },
    { ...semonPricingPilot, rate_history_fingerprint: "unknown" },
    { ...semonPricingPilot, since_utc: "2026-11-31T01:25:00Z" },
    { ...semonPricingPilot, since_utc: semonPricingPilot.until_utc },
  ];
  for (const value of malformed) {
    assert.throws(() => parseSemonPricingPilotReport(value), SemonPricingPilotValidationError);
  }
});

const factColumns = [
  "session_uid", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_5m_tokens",
  "cache_write_1h_tokens", "usd_est", "reported_usd", "usage_complete", "coverage", "as_of", "billed_usd",
];
const dimColumns = ["session_uid", "origin_namespace", "native_harness", "native_session_id"];
const schemaRelations = (relations: Record<string, string[]>) => Object.entries(relations).map(([name, cols]) =>
  ({ name, columns: cols.map((column) => ({ name: column })) }));
const schema = (tables: Record<string, string[]>, views: Record<string, string[]> = {}) =>
  ({ tables: schemaRelations(tables), views: schemaRelations(views) });

const stepColumns = ["session_uid", "ts", "usage_owner", "price_basis", "exact_usd", "price_version"];

test("Semon queries priced exclusive steps over half-open UTC spend windows", async () => {
  const now = "2026-12-03T03:15:45.678+08:00";
  const until = "2026-12-02T19:15:45.678Z";
  const starts = ["2026-12-02T00:00:00.000Z", "2026-11-30T00:00:00.000Z", "2026-12-01T00:00:00.000Z"];
  const sql = `SELECT
  count(DISTINCT session_uid) AS session_count,
  count(*) FILTER (WHERE usage_owner = 'exclusive') AS exclusive_steps,
  count(*) FILTER (WHERE usage_owner = 'exclusive' AND price_basis = 'exact') AS priced_steps,
  count(*) FILTER (WHERE usage_owner = 'exclusive' AND price_basis <> 'exact') AS unpriced_steps,
  count(*) FILTER (WHERE usage_owner <> 'exclusive') AS non_exclusive_steps,
  sum(exact_usd) FILTER (WHERE usage_owner = 'exclusive' AND price_basis = 'exact') AS priced_usd_est
FROM v_step_cost
WHERE epoch_ms(ts) >= ? AND epoch_ms(ts) < ?`;
  const calls: string[][] = [];
  const rollups = await querySemonTeamRollups("/path/with spaces/semon", now, async (bin, args) => {
    assert.equal(bin, "/path/with spaces/semon");
    calls.push(args);
    if (args[1] === "schema") return JSON.stringify(schema({}, { v_step_cost: stepColumns }));
    if (args[2]?.includes("GROUP BY bucket")) {
      assert.match(args[2], /FROM v_step_cost/);
      assert.match(args[2], /count\(\*\) FILTER \(WHERE price_basis = 'exact'\)/);
      assert.match(args[2], /count\(\*\) FILTER \(WHERE price_basis <> 'exact'\)/);
      assert.match(args[2], /sum\(exact_usd\) FILTER \(WHERE price_basis = 'exact'\)/);
      assert.match(args[2], /usage_owner = 'exclusive'/);
      assert.match(args[2], args[2].includes("%H") ? /strftime\(ts, '%Y-%m-%dT%H'\)/ : /strftime\(ts, '%Y-%m-%d'\)/);
      assert.deepEqual(args.slice(3, 5), ["--limit", args[2].includes("%H") ? "60" : "100"]);
      return JSON.stringify({ truncated: false, rows: args[2].includes("%H")
        ? [["2026-12-02T19", 0, 2, null]] : [["2026-12-02", 1, 2, 1.75]] });
    }
    const index = calls.length - 2;
    assert.deepEqual(args, ["query", "sql", sql, "--params", JSON.stringify([Date.parse(starts[index]!), Date.parse(until)])]);
    return JSON.stringify({ truncated: false, snapshot: `generation-${index}`, coverage: "complete",
      rows: [[2, 4, index === 0 ? 0 : 1, 3, 2, index === 0 ? null : 1.75]] });
  });
  assert.deepEqual(calls[0], ["query", "schema"]);
  assert.equal(calls.length, 6);
  const buckets = rollups[0]?.buckets;
  assert.deepEqual(buckets?.map(({ granularity, bucket, pricedSteps, unpricedSteps, pricedUsd }) =>
    [granularity, bucket, pricedSteps, unpricedSteps, pricedUsd]), [
    ["day", "2026-12-02", 1, 2, 1.75], ["hour", "2026-12-02T19", 0, 2, null],
  ]);
  assert.deepEqual(rollups.map(({ buckets: _buckets, ...rollup }) => rollup), ["daily", "weekly", "monthly"].map((period, index) => ({
    scopeKind: "team", scopeId: null, period, source: "semon", since: starts[index], until, observedAt: until,
    sessionCount: 2, unpricedCount: 3, incompleteCount: 5, usdEst: index === 0 ? null : 1.75,
    preferredUsd: index === 0 ? null : 1.75, sourceReportedUsd: null, billedUsd: null,
    coverage: "partial", snapshotId: `generation-${index}`, asOf: null,
  })));
});

test("Semon bucket query failures do not expose raw SQL", async () => {
  const rawSql = "CLI failed on SELECT secret_sql FROM v_step_cost";
  await assert.rejects(querySemonTeamRollups("semon", "2026-12-03T00:00:00Z", async (_bin, args) => {
    if (args[1] === "schema") return JSON.stringify(schema({}, { v_step_cost: stepColumns }));
    if (args[2]?.includes("GROUP BY bucket")) throw new Error(rawSql);
    return JSON.stringify({ truncated: false, rows: [[0, 0, 0, 0, 0, null]] });
  }), (error: unknown) => {
    assert(error instanceof Error);
    assert.equal(error.message, "Semon spend bucket query failed");
    assert(!error.message.includes(rawSql));
    return true;
  });
});

const dashboardSchema = schema({
  dim_session: ["session_uid", "harness_key"],
  dim_price: ["provider", "model", "rate_kind", "threshold_tokens", "unit", "usd_per_unit", "valid_from",
    "valid_to", "speed", "service_tier"],
}, {
  v_step_cost: [...stepColumns, ...factColumns.slice(1, 6), "date_key", "model_key", "cache_unknown", "prompt_size_tokens"],
  v_turn_cost: ["session_uid", "started_at", "run_id", "executed_model", "selected_model", "input_tokens",
    "output_tokens", "cached_input_tokens", "cache_creation_tokens", "usd_est"],
  fact_session: factColumns,
});

test("the dashboard loads Semon rates alongside unchanged calendar rollups", async () => {
  const now = "2026-12-03T03:39:00.000Z";
  const at = Date.parse("2026-12-03T02:00:00Z");
  const rateStart = Date.parse("2026-11-01T00:00:00Z");
  const rateChange = Date.parse("2026-11-30T00:00:00Z");
  const historical = Date.parse("2026-11-15T02:00:00Z");
  const rollups = await querySemonTeamRollups("semon", now, async (_bin, args) => {
    if (args[1] === "schema") return JSON.stringify(dashboardSchema);
    if (args[2]?.includes("GROUP BY bucket")) return JSON.stringify({ truncated: false, rows: [] });
    if (args[2]?.includes("FROM dim_price")) {
      assert.deepEqual(args.slice(3), ["--limit", "10000", "--params", JSON.stringify(["2026-11-03T00:00:00.000Z", now])]);
      assert.match(args[2], /speed IS NULL/);
      return JSON.stringify({ truncated: false, rows: [
        ["fixture", "metered-model", "input", null, "mtok", 2, rateStart, null],
        ["fixture", "metered-model", "input", 200000, "mtok", 4, rateStart, null],
        ["fixture", "metered-model", "output", null, "mtok", 10, rateStart, null],
        ["fixture", "metered-model", "output", 200000, "mtok", 15, rateStart, null],
        ["fixture", "metered-model", "cache_read", null, "mtok", 0.1, rateStart, null],
        ["fixture", "turn-model", "input", null, "mtok", 2, rateStart, null],
        ["fixture", "turn-model", "output", null, "mtok", 10, rateStart, rateChange],
        ["fixture", "turn-model", "output", null, "mtok", 30, rateChange, null],
      ] });
    }
    if (args[3] === "--params") return JSON.stringify({ truncated: false, rows: [[1, 1, 1, 0, 0, 3]] });
    assert.deepEqual(args.slice(3), ["--limit", "10000", "--params",
      JSON.stringify([20261103, 20261203, now, "2026-11-03T00:00:00.000Z", now])]);
    assert.match(args[2]!, /usage_owner = 'exclusive'/);
    assert.match(args[2]!, /FROM v_step_cost f JOIN dim_session/);
    assert.match(args[2]!, /f\.exact_usd/);
    assert.match(args[2]!, /sum\(exact_usd\)/);
    assert.match(args[2]!, /context_threshold, exact_usd IS NOT NULL/);
    assert.match(args[2]!, /FROM v_turn_cost t JOIN dim_session/);
    assert.match(args[2]!, /t.run_id IS NOT NULL/);
    assert.match(args[2]!, /prompt_size_tokens > 200000/);
    const yesterday = at - 86_400_000;
    const earlier = at - 172_800_000;
    return JSON.stringify({ truncated: false, rows: [
      ["step", 20261202, "catalog-model", false, 0, true, 1_000_000, 0, 0, 0, 0, 4, yesterday, yesterday, 1_000_000],
      ["step", 20261202, "onsager/codex/metered-model", false, 200000, true,
        1_000_000, 1_000_000, 0, 0, 0, null, yesterday, yesterday, 2_000_000],
      ["step", 20261201, "metered-model", true, 0, true, 1_000_000, 1_000_000, 0, 0, 0, null, earlier, earlier, 2_000_000],
      ["antigravity", 20261115, "turn-model", false, 0, false, 1_000_000, 1_000_000, 0, 0, 0, null, historical, historical, 2_000_000],
      ["antigravity", 20261203, "executed-unknown", false, 0, false, 1_000_000, 0, 0, 0, 0, 2, at + 1, at + 1, 1_000_000],
      ["step", 20261203, "catalog-model", false, 0, true, 1_000_000, 0, 0, 0, 0, 5, at, at, 1_000_000],
    ] });
  });
  assert.deepEqual(rollups.map(({ usdEst }) => usdEst), [3, 3, 3]);
  const estimate = rollups.find(({ period }) => period === "daily")?.dashboardEstimate;
  assert(estimate);
  assert.deepEqual(estimate.windows.map(({ key, usdEst, since, until }) => [key, usdEst, since, until]), [
    ["yesterday", 23, "2026-12-02T00:00:00.000Z", "2026-12-03T00:00:00.000Z"],
    ["7d", 34.05, "2026-11-26T00:00:00.000Z", "2026-12-03T00:00:00.000Z"],
    ["30d", 46.05, "2026-11-03T00:00:00.000Z", "2026-12-03T00:00:00.000Z"],
    ["today", 7, "2026-12-03T00:00:00.000Z", now],
  ]);
  assert.deepEqual(estimate.windows[1]?.methodTokens, { exact: 1_000_000, proxy: 2_000_000, range: 2_000_000 });
  assert.deepEqual(estimate.windows[2]?.methodTokens, { exact: 1_000_000, proxy: 4_000_000, range: 2_000_000 });
});

test("spend windows retain priced totals and round method shares across all tokens", () => {
  const now = "2026-12-03T02:00:00.000Z";
  const at = Date.parse(now);
  const yesterday = at - 86_400_000;
  const rates = parseDashboardRates([
    ["fixture", "metered-model", "input", null, "mtok", 2, 0, null],
  ]);
  const { windows } = estimateDashboardSpend(now, [
    ["step", 20261202, "new-model", false, 0, true, 100, 0, 0, 0, 0, null, yesterday, yesterday, 100],
    ["step", 20261202, "catalog-model", false, 0, true, 100, 0, 0, 0, 0, 4, yesterday, yesterday, 100],
    ["step", 20261202, "onsager/codex/metered-model", false, 0, true, 100, 0, 0, 0, 0, null, yesterday, yesterday, 100],
    ["step", 20261203, "metered-model", false, 0, true, 100, 10, 0, 0, 0, null, at, at, 110],
  ], rates);
  assert.deepEqual(windows.map(({ usdEst }) => usdEst), [4.0002, 4.0002, 4.0002, null]);
  assert.deepEqual(windows.map(({ unpricedTokens }) => unpricedTokens), [100, 100, 100, 110]);
  assert.deepEqual(windows.map(({ methodTokens, unpricedTokens }) => spendMethodShares(methodTokens, unpricedTokens)), [
    ...Array.from({ length: 3 }, () => ({ exact: 33.34, proxy: 33.33, range: 0, unpriced: 33.33 })),
    { exact: 0, proxy: 0, range: 0, unpriced: 100 },
  ]);
  assert.deepEqual(spendMethodShares({ exact: 1, proxy: 1, range: 1 }), { exact: 33.34, proxy: 33.33, range: 33.33 });
  assert.deepEqual(spendMethodShares({ exact: 0, proxy: 1, range: 0 }, 0), { exact: 0, proxy: 100, range: 0 });
  assert(estimateDashboardSpend(now, [], rates).windows.every(({ usdEst, methodTokens, unpricedTokens }) =>
    usdEst === 0 && unpricedTokens === 0 && spendMethodShares(methodTokens, unpricedTokens) === null));
});

test("an optional dashboard query failure preserves all standard Semon rollups", async (t) => {
  const now = "2026-12-03T03:39:00.000Z";
  const warn = t.mock.method(console, "warn", (..._args: unknown[]) => {});
  for (const failure of ["sql", "cap", "malformed", "schema"]) {
    const rollups = await querySemonTeamRollups("semon", now, async (_bin, args) => {
      if (args[1] === "schema") return JSON.stringify(failure === "schema"
        ? { ...dashboardSchema, tables: dashboardSchema.tables.filter(({ name }) => name !== "dim_price") } : dashboardSchema);
      if (args[2]?.includes("GROUP BY bucket")) return JSON.stringify({ truncated: false, rows: [] });
      if (args[3] === "--params") return JSON.stringify({ truncated: false, rows: [[1, 1, 1, 0, 0, 3]] });
      if (args[2]?.includes("FROM dim_price")) return JSON.stringify({ truncated: false, rows: [] });
      if (failure === "sql") throw new Error("raw CLI diagnostic");
      return JSON.stringify(failure === "cap" ? { truncated: true, rows: [] } : { truncated: false, rows: [[1]] });
    });
    assert.deepEqual(rollups.map(({ period, usdEst, dashboardEstimate }) => [period, usdEst, dashboardEstimate]),
      [["daily", 3, undefined], ["weekly", 3, undefined], ["monthly", 3, undefined]]);
  }
  assert.deepEqual(warn.mock.calls.map(({ arguments: args }) => args[0]), [
    "Dashboard spend estimate unavailable: Semon dashboard usage query failed",
    "Dashboard spend estimate unavailable: Semon query exceeded its row limit",
    "Dashboard spend estimate unavailable: invalid Semon dashboard spend group",
    "Dashboard spend estimate unavailable: unsupported Semon schema",
  ]);
});

test("Semon rollups reject schemas missing the v10 step view or required pricing fields", async () => {
  const now = "2026-11-27T13:00:00Z";
  const tables = { dim_session: dimColumns };
  for (const unsupported of [
    {},
    schema(tables, { fact_session: factColumns }),
    ...["price_basis", "exact_usd"].map((missing) =>
      schema(tables, { v_step_cost: stepColumns.filter((column) => column !== missing) })),
  ]) {
    await assert.rejects(querySemonTeamRollups("semon", now, async (_bin, args) => {
      assert.deepEqual(args, ["query", "schema"]);
      return JSON.stringify(unsupported);
    }), /unsupported Semon schema/);
  }
});

test("Semon rollups reject a truncated result", async () => {
  const now = "2026-11-27T13:00:00Z";
  await assert.rejects(querySemonTeamRollups("semon", now, async (_bin, args) => JSON.stringify(args[1] === "schema"
    ? schema({}, { v_step_cost: stepColumns })
    : { truncated: true, rows: [[2, 4, 1, 3, 2, 1.75]] })), /Semon query exceeded its row limit/);
});

test("Semon reads the session dimension table and session aggregate view from the same schema", async () => {
  const calls: string[][] = [];
  const source = new SemonCliSpendSource("/path/with spaces/semon", async (bin, args) => {
    assert.equal(bin, "/path/with spaces/semon");
    calls.push(args);
    if (args[1] === "schema") return JSON.stringify(schema({ dim_session: dimColumns }, { fact_session: factColumns }));
    assert.equal(args.length, 3);
    assert.equal(args[1], "sql");
    const query = args[2] ?? "";
    if (query.includes("dim_session")) {
      assert.match(query, /WHERE origin_namespace = 'origin-1' AND native_harness = 'codex' AND native_session_id = 'native:1' LIMIT 2/);
      return JSON.stringify({ truncated: false, rows: [["uid-1"]] });
    }
    assert.match(query, /FROM fact_session WHERE session_uid = 'uid-1' LIMIT 2/);
    assert(!query.includes("v_step_cost"));
    return JSON.stringify({ snapshot: "generation", truncated: false,
      rows: [[2, 3, 5, 7, 11, null, 0, false, 1.25, "partial", "2026-11-26T00:00:00Z"]] });
  });
  const identity = { originNamespace: "origin-1", nativeHarness: "codex", nativeSessionId: "native:1" };
  assert.equal(await source.resolveSessionUid(identity), "uid-1");
  const result = await source.getSnapshot("uid-1");
  assert.equal(result.status, "available");
  assert(result.snapshot);
  const { observedAt, ...snapshot } = result.snapshot;
  assert(Number.isFinite(Date.parse(observedAt)));
  assert.deepEqual(snapshot, {
    sessionUid: "uid-1", source: "semon", inputTokens: 2, outputTokens: 3, cachedTokens: 23,
    usdEst: null, sourceReportedUsd: 0, billedUsd: 1.25, snapshotId: "generation", asOf: "2026-11-26T00:00:00Z",
    coverage: "partial",
  });
  assert.equal(await source.resolveSessionUid({ ...identity, nativeSessionId: "' OR true --" }), null);
  assert.deepEqual(await source.getSnapshot("x'; DELETE"), { status: "invalid_session", snapshot: null });
  assert.deepEqual(calls[0], ["query", "schema"]);
  assert.equal(calls.length, 3);
});

test("Semon gracefully refuses missing or ambiguous identity and unavailable schema or CLI", async () => {
  const missing = new SemonCliSpendSource("semon", async (_bin, args) => {
    assert.deepEqual(args, ["query", "schema"]);
    return JSON.stringify(schema({ dim_session: ["session_uid"] }));
  });
  const identity = { originNamespace: "origin", nativeHarness: "codex", nativeSessionId: "native" };
  assert.equal(await missing.resolveSessionUid(identity), null);
  assert.equal((await missing.getSnapshot("uid")).status, "unavailable");
  const duplicate = new SemonCliSpendSource("semon", async (_bin, args) => JSON.stringify(args[1] === "schema"
    ? schema({ dim_session: dimColumns })
    : { truncated: false, rows: [["uid-1"], ["uid-2"]] }));
  assert.equal(await duplicate.resolveSessionUid(identity), null);
  const absent = new SemonCliSpendSource("missing-cli", async () => { throw new Error("ENOENT"); });
  assert.deepEqual(await absent.getSnapshot("uid"), { status: "unavailable", snapshot: null });
});

test("Semon supports the released fact schema without billed USD or an as-of timestamp", async () => {
  let rows: unknown[][] = [[0, 0, 0, 0, 0, null, null, true, null, null, null]];
  const source = new SemonCliSpendSource("semon", async (_bin, args) => {
    if (args[1] === "schema") return JSON.stringify({ views: schemaRelations({ fact_session: factColumns.slice(0, 9) }) });
    assert.match(args[2] ?? "", /usage_complete, NULL, NULL, NULL/);
    return JSON.stringify({ snapshot: "generation", truncated: false, rows });
  });
  const { snapshot } = await source.getSnapshot("uid");
  assert.equal(snapshot?.usdEst, null);
  assert.equal(snapshot?.sourceReportedUsd, null);
  assert.equal(snapshot?.billedUsd, null);
  assert.equal(snapshot?.asOf, null);
  assert.equal(snapshot?.cachedTokens, 0);
  assert.equal(snapshot?.coverage, "complete");
  rows = [];
  assert.equal((await source.getSnapshot("uid")).status, "not_found");
});

test("refresh links only exact native identities and skips a bad UID before a valid session", async (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const now = "2026-11-27T13:00:00Z";
  const agent = store.upsertAgent({ id: "worker", role: "worker", hostId: "east", connectorKind: "t3",
    externalRef: "thread", label: "Worker", status: "idle" });
  const run = { agentId: agent.id, hostId: "east", connectorKind: "t3", status: "completed", startedAt: now } as const;
  store.upsertRun({ ...run, id: "a", externalRunRef: "a", semonSessionUid: "unsupported uid" });
  store.upsertRun({ ...run, id: "b", externalRunRef: "b",
    semonIdentity: { originNamespace: "east", nativeHarness: "codex", nativeSessionId: "native-1" } });
  store.upsertRun({ ...run, id: "c", externalRunRef: "native-2", semonSessionUid: "linked" });
  store.upsertRun({ ...run, id: "d", externalRunRef: "native-1" });
  store.upsertSpendSnapshot({ source: "semon", sessionUid: "unsupported uid", usdEst: 9, coverage: "complete" });
  const queries: string[] = [];
  let fail = false;
  let omitIdentitySchema = false;
  let missLinkedSession = false;
  const makeSource = () => new SemonCliSpendSource("semon", async (_bin, args) => {
    if (args[1] === "schema") return JSON.stringify(schema(
      { dim_session: omitIdentitySchema ? ["session_uid"] : dimColumns }, { fact_session: factColumns }));
    const sql = args[2] ?? "";
    queries.push(sql);
    if (sql.includes("dim_session")) {
      assert.match(sql, /origin_namespace = 'east' AND native_harness = 'codex' AND native_session_id = 'native-1'/);
      return JSON.stringify({ truncated: false, rows: [["exact-uid"]] });
    }
    if (fail) throw new Error("process unavailable");
    if (missLinkedSession && sql.includes("'linked'")) return JSON.stringify({ truncated: false, rows: [] });
    return JSON.stringify({ truncated: false, rows: [[1, 2, 0, 0, 0, 3, null, true, null, null, null]] });
  });
  const signal = new AbortController().signal;
  const source = makeSource();
  const summary = () => store.summarizeSpend({ scopeKind: "team", scopeId: null, period: "daily", source: "semon" }, now);
  await refreshSpendSnapshots(store, source, signal);
  assert.deepEqual(store.listRuns().map((item) => item.semonSessionUid), ["unsupported uid", "exact-uid", "linked", null]);
  assert.equal(store.getSpendSnapshot("linked")?.usdEst, 3);
  assert.equal(store.getSpendSnapshot("exact-uid")?.usdEst, 3);
  assert.equal(summary().staleSnapshotCount, 1);
  assert.equal(queries.length, 3);
  missLinkedSession = true;
  await refreshSpendSnapshots(store, source, signal);
  assert.equal(summary().staleSnapshotCount, 2);
  assert.deepEqual(queries.slice(3).map((sql) => /FROM fact_session WHERE session_uid = '([^']+)'/.exec(sql)?.[1]),
    ["exact-uid", "linked"]);
  fail = true;
  await refreshSpendSnapshots(store, source, signal);
  assert.equal(summary().staleSnapshotCount, 3);
  fail = false;
  missLinkedSession = false;
  omitIdentitySchema = true;
  store.upsertRun({ ...run, id: "e", externalRunRef: "e",
    semonIdentity: { originNamespace: "east", nativeHarness: "codex", nativeSessionId: "native-3" } });
  await refreshSpendSnapshots(store, makeSource(), signal);
  assert.equal(store.listRuns().at(-1)?.semonSessionUid, null);
  assert.equal(summary().staleSnapshotCount, 1);
});
