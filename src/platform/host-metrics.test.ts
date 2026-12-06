import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { findThreadContext, hostMetricsReader, SEMON_MATERIALIZE_RESTART_ALERT_RULE } from "./host-metrics.ts";

const observed = new Date("2026-12-04T03:00:00Z");
const env = { OSTROM_PROMETHEUS_URL: " https://prometheus.example.test/ ", OSTROM_ALERTMANAGER_URL: " https://alerts.example.test " };
const sample = (host: string, value: string) => ({ metric: { host }, value: [observed.getTime() / 1000, value] });
const materializeQuery = 'increase(fleet_systemd_unit_restarts_total{scope="user",unit="semon-materialize-daemon.service"}[1h])';
const restartRules = (state = "inactive", query = `${materializeQuery} > 3`) => Response.json({
  status: "success",
  data: { groups: [{ rules: [{ name: SEMON_MATERIALIZE_RESTART_ALERT_RULE, query, state }] }] },
});
const queries = new Map([
  ['100*(1-node_filesystem_avail_bytes{mountpoint="/"}/node_filesystem_size_bytes{mountpoint="/"})',
    [sample("hp-code-2", "88.2"), sample("hp-code-2", "70"), sample("t3-sg", "+Inf"), sample("", "84")]],
  ["100*(1-node_memory_MemAvailable_bytes/node_memory_MemTotal_bytes)", [sample("hp-code-2", "53"), sample("t3-sg", "34")]],
  ['count by (host) (node_systemd_unit_state{state="failed"} == 1)', [sample("hp-code-2", "2")]],
  ["max by (host) (node_hwmon_temp_celsius)", [sample("hp-code-2", "58.4")]],
  [materializeQuery, [sample("host-a", "0")]],
  ["fleet_thread_context_tokens", []],
  ["fleet_thread_context_max_tokens", []],
  ["fleet_thread_context_updated_timestamp_seconds", []],
]);

test("host metrics stay disabled with unset or blank URLs", async () => {
  const unexpected: typeof fetch = async () => assert.fail("disabled host metrics reached fetch");
  for (const disabledEnv of [{}, { OSTROM_PROMETHEUS_URL: " ", OSTROM_ALERTMANAGER_URL: "\n" }]) {
    const read = hostMetricsReader(disabledEnv, unexpected);
    assert.equal(read.configured, false);
    assert.equal(await read(observed), null);
  }
});

test("host metrics merge Prometheus vectors by host and cache concurrent reads for 30s", async () => {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (request, init) => {
    const url = new URL(String(request));
    calls.push(url.href);
    assert(init?.signal);
    if (url.hostname === "alerts.example.test") {
      assert.equal(url.pathname, "/api/v2/alerts");
      assert.deepEqual(Object.fromEntries(url.searchParams), { active: "true", silenced: "false", inhibited: "false" });
      return Response.json([
        { labels: { alertname: "DiskUsageWarning", host: "hp-code-2", severity: "warning" },
          annotations: { summary: "Root disk is nearly full" }, startsAt: observed.toISOString() },
        { labels: { alertname: "HostDown", host: "t3-sg", lane: "fixture-lane", severity: "critical" } },
        { labels: { alertname: "Watchdog", severity: "other" } },
        { labels: { severity: "warning" } },
      ]);
    }
    assert.equal(url.hostname, "prometheus.example.test");
    if (url.pathname === "/api/v1/rules") {
      assert.equal(url.searchParams.get("type"), "alert");
      return restartRules();
    }
    assert.equal(url.pathname, "/api/v1/query");
    const rows = queries.get(url.searchParams.get("query") ?? "");
    assert(rows, url.href);
    return Response.json({ status: "success", data: { resultType: "vector", result: rows } });
  };

  const read = hostMetricsReader(env, fetchImpl);
  const [result, concurrent] = await Promise.all([read(observed), read(observed)]);
  assert.equal(concurrent, result);
  assert.deepEqual(result, {
    observedAt: observed.toISOString(),
    hostsAvailable: true,
    alertsAvailable: true,
    hosts: [
      { host: "hp-code-2", diskPct: 88.2, memPct: 53, tempC: 58.4, failedUnits: 2 },
      { host: "t3-sg", diskPct: null, memPct: 34, tempC: null, failedUnits: 0 },
    ],
    alerts: [
      { name: "DiskUsageWarning", host: "hp-code-2", severity: "warning", summary: "Root disk is nearly full", startsAt: observed.toISOString() },
      { name: "HostDown", host: "t3-sg", lane: "fixture-lane", severity: "critical", summary: null, startsAt: null },
      { name: "Watchdog", host: null, severity: "info", summary: null, startsAt: null },
    ],
    semonMaterializeDaemon: {
      host: "host-a", restarts1h: 0, alertThreshold1h: 3, alertRule: "SemonMaterializeDaemonRestartLoop",
      alertActive: false, exceedsThreshold: false, cause: "0 restarts in 1h (alert fires above 3/1h)",
    },
    threadContexts: [],
  });
  assert.equal(new Set(calls).size, 10);
  assert.equal(await read(new Date(+observed + 29_999)), result);
  assert.equal(calls.length, 10);
  const refreshed = await read(new Date(+observed + 30_000));
  assert.equal(refreshed?.observedAt, new Date(+observed + 30_000).toISOString());
  assert.equal(calls.length, 20);
});

test("host metrics accept a single configured source and keep HTTP failures soft", async () => {
  const alertEnv = { OSTROM_ALERTMANAGER_URL: env.OSTROM_ALERTMANAGER_URL };
  const read = hostMetricsReader(alertEnv, async (request) => {
    assert.equal(new URL(String(request)).pathname, "/api/v2/alerts");
    return Response.json([]);
  });
  assert.equal(read.configured, true);
  assert.deepEqual(await read(observed), {
    observedAt: observed.toISOString(), hosts: [], hostsAvailable: false, alerts: [], alertsAvailable: true,
    semonMaterializeDaemon: null, threadContexts: [],
  });
  const unavailable = hostMetricsReader(env, async () => new Response(null, { status: 503 }));
  assert.equal(unavailable.configured, true);
  assert.equal(await unavailable(observed), null);
});

test("Prometheus supplies firing alerts when Alertmanager is unconfigured", async () => {
  const activeAt = observed.toISOString();
  const read = hostMetricsReader({ OSTROM_PROMETHEUS_URL: env.OSTROM_PROMETHEUS_URL }, async (request) => {
    const url = new URL(String(request));
    if (url.pathname === "/api/v1/alerts") {
      return Response.json({ status: "success", data: { alerts: [
        { state: "firing", labels: { alertname: "HostDown", host: "fixture-host", severity: "critical" },
          annotations: { summary: "Host unreachable" }, activeAt },
        { state: "firing", labels: { alertname: "LaneStalled", lane: "fixture-lane" } },
        { state: "pending", labels: { alertname: "PendingAlert", host: "fixture-host" } },
        { state: "inactive", labels: { alertname: "InactiveAlert", host: "fixture-host" } },
      ] } });
    }
    if (url.pathname === "/api/v1/rules") return restartRules();
    assert.equal(url.pathname, "/api/v1/query");
    return Response.json({ status: "success", data: { resultType: "vector", result: [] } });
  });
  assert.deepEqual((await read(observed))?.alerts, [
    { name: "HostDown", host: "fixture-host", severity: "critical", summary: "Host unreachable", startsAt: activeAt },
    { name: "LaneStalled", host: null, lane: "fixture-lane", severity: "info", summary: null, startsAt: null },
  ]);
});

test("Alertmanager HTTP 503 falls back to Prometheus firing alerts and keeps host metrics", async () => {
  const activeAt = observed.toISOString();
  const read = hostMetricsReader(env, async (request) => {
    const url = new URL(String(request));
    if (url.pathname === "/api/v2/alerts") return new Response(null, { status: 503 });
    if (url.pathname === "/api/v1/alerts") {
      assert.equal(url.hostname, "prometheus.example.test");
      return Response.json({ status: "success", data: { alerts: [
        { state: "firing", labels: { alertname: "HostDown", host: "t3-sg", severity: "critical" }, activeAt },
        { state: "pending", labels: { alertname: "PendingAlert" } },
      ] } });
    }
    if (url.pathname === "/api/v1/rules") return restartRules();
    assert.equal(url.pathname, "/api/v1/query");
    return Response.json({ status: "success", data: { resultType: "vector", result: queries.get(url.searchParams.get("query") ?? "") } });
  });
  const result = await read(observed);
  assert.equal(result?.alertsAvailable, true);
  assert.deepEqual(result?.alerts, [{ name: "HostDown", host: "t3-sg", severity: "critical", summary: null, startsAt: activeAt }]);
  assert.deepEqual(result?.hosts, [
    { host: "hp-code-2", diskPct: 88.2, memPct: 53, tempC: 58.4, failedUnits: 2 },
    { host: "t3-sg", diskPct: null, memPct: 34, tempC: null, failedUnits: 0 },
  ]);
});

test("Prometheus query HTTP 503 leaves healthy Alertmanager alerts readable", async () => {
  const startsAt = observed.toISOString();
  const read = hostMetricsReader(env, async (request) => {
    const url = new URL(String(request));
    if (url.pathname === "/api/v2/alerts") {
      return Response.json([{ labels: { alertname: "HostDown", host: "t3-sg", severity: "critical" }, startsAt }]);
    }
    assert(url.pathname === "/api/v1/query" || url.pathname === "/api/v1/rules", url.href);
    return new Response(null, { status: 503 });
  });
  assert.deepEqual(await read(observed), {
    observedAt: startsAt,
    hosts: [],
    hostsAvailable: false,
    alertsAvailable: true,
    alerts: [{ name: "HostDown", host: "t3-sg", severity: "critical", summary: null, startsAt }],
    threadContexts: [],
    semonMaterializeDaemon: null,
  });
});

test("thread context vectors join by host and thread, preserving partial series", async () => {
  const threadSample = (host: string, thread: string, value: string) => ({ ...sample(host, value), metric: { host, thread } });
  const vectors = new Map([
    ["fleet_thread_context_tokens", [threadSample("fixture-host-a", "fixture-thread-1", "334"),
      threadSample("fixture-host-b", "fixture-thread-1", "12"), threadSample("", "fixture-thread-2", "50"),
      threadSample("fixture-host-a", "", "12"), threadSample("fixture-host-a", "fixture-thread-3", "NaN")]],
    ["fleet_thread_context_max_tokens", [threadSample("fixture-host-a", "fixture-thread-1", "768"),
      threadSample("fixture-host-b", "fixture-thread-1", "0")]],
    ["fleet_thread_context_updated_timestamp_seconds", [threadSample("fixture-host-a", "fixture-thread-1", String(+observed / 1000))]],
  ]);
  const read = hostMetricsReader({ OSTROM_PROMETHEUS_URL: env.OSTROM_PROMETHEUS_URL }, async (request) => {
    const url = new URL(String(request));
    if (url.pathname === "/api/v1/rules") return restartRules();
    return Response.json({ status: "success", data: { resultType: "vector", result: vectors.get(url.searchParams.get("query") ?? "") ?? [] } });
  });
  const result = await read(observed);
  assert(result);
  const { threadContexts } = result;
  assert.deepEqual(threadContexts, [
    { host: null, threadId: "fixture-thread-2", tokens: 50, maxTokens: null, pct: null, updatedAt: null },
    { host: "fixture-host-a", threadId: "fixture-thread-1", tokens: 334, maxTokens: 768, pct: 43.5, updatedAt: observed.toISOString() },
    { host: "fixture-host-b", threadId: "fixture-thread-1", tokens: 12, maxTokens: 0, pct: null, updatedAt: null },
  ]);
  assert.equal(findThreadContext(threadContexts, "fixture-host-b", "fixture-thread-1"), threadContexts[2]);
  assert.equal(findThreadContext(threadContexts, "fixture-moved-host", "fixture-thread-2"), threadContexts[0]);
  assert.equal(findThreadContext(threadContexts, "fixture-moved-host", "fixture-thread-1"), null);
  assert.equal(findThreadContext(threadContexts, null, "fixture-thread-1"), null);
  assert.equal(findThreadContext(threadContexts, null, null), null);
});

test("failed alert endpoints and context vectors keep successful host metrics available", async () => {
  const read = hostMetricsReader(env, async (request) => {
    const url = new URL(String(request));
    if (url.pathname === "/api/v2/alerts" || url.pathname === "/api/v1/alerts") return new Response(null, { status: 503 });
    const query = url.searchParams.get("query") ?? "";
    if (query.startsWith("fleet_thread_context_")) return new Response(null, { status: 503 });
    return Response.json({ status: "success", data: { resultType: "vector", result: queries.get(query) ?? [] } });
  });
  const result = await read(observed);
  assert.equal(result?.hostsAvailable, true);
  assert.equal(result?.alertsAvailable, false);
  assert.deepEqual(result?.threadContexts, []);
  assert.deepEqual(result?.alerts, []);
  assert.equal(result?.hosts.length, 2);
});

test("materialize restarts use the largest valid sample and the live alert's state", async () => {
  const read = hostMetricsReader(env, async (request) => {
    const url = new URL(String(request));
    if (url.pathname === "/api/v2/alerts") {
      return Response.json([{ labels: { alertname: "SemonMaterializeDaemonRestartLoop", host: "host-b" } }]);
    }
    if (url.pathname === "/api/v1/rules") return restartRules();
    const result = url.searchParams.get("query") === materializeQuery
      ? [sample("host-a", "3.001"), sample("host-b", "4.126"), sample("host-c", "+Inf"), sample("host-d", "-1")]
      : [];
    return Response.json({ status: "success", data: { resultType: "vector", result } });
  });
  assert.deepEqual((await read(observed))?.semonMaterializeDaemon, {
    host: "host-b", restarts1h: 4.13, alertThreshold1h: 3, alertRule: "SemonMaterializeDaemonRestartLoop",
    alertActive: true, exceedsThreshold: true, cause: "Alert firing: rule triggers above 3 restarts in 1h",
  });
});

test("materialize restart copy reports a positive fractional estimate", async () => {
  const read = hostMetricsReader({ OSTROM_PROMETHEUS_URL: env.OSTROM_PROMETHEUS_URL }, async (request) => {
    const url = new URL(String(request));
    if (url.pathname === "/api/v1/rules") return restartRules("inactive", `${materializeQuery} > 2.5`);
    const query = url.searchParams.get("query");
    const result = query === materializeQuery ? [sample("host-a", "0.25")] : [];
    return Response.json({ status: "success", data: { resultType: "vector", result } });
  });
  const daemon = (await read(observed))?.semonMaterializeDaemon;
  assert.equal(daemon?.restarts1h, 0.25);
  assert.equal(daemon?.alertThreshold1h, 2.5);
  assert.equal(daemon?.cause, "<1 restart in 1h (alert fires above 2.5/1h)");
});

test("materialize restart alert survives an empty vector from either alert source", async () => {
  for (const fromAlertmanager of [true, false]) {
    const read = hostMetricsReader(env, async (request) => {
      const url = new URL(String(request));
      if (url.pathname === "/api/v2/alerts") {
        return Response.json(fromAlertmanager ? [{
          labels: { alertname: SEMON_MATERIALIZE_RESTART_ALERT_RULE, host: "host-a" },
          annotations: { summary: "Too many daemon restarts" },
        }] : []);
      }
      if (url.pathname === "/api/v1/rules") return restartRules(fromAlertmanager ? "pending" : "firing");
      return Response.json({ status: "success", data: { resultType: "vector", result: [] } });
    });
    assert.deepEqual((await read(observed))?.semonMaterializeDaemon, {
      host: fromAlertmanager ? "host-a" : null, restarts1h: null, alertThreshold1h: 3,
      alertRule: SEMON_MATERIALIZE_RESTART_ALERT_RULE, alertActive: true, exceedsThreshold: true,
      cause: fromAlertmanager ? "Too many daemon restarts" : "Alert firing: Semon materialize daemon restart loop",
    });
  }
});

test("missing rules API keeps host metrics and reports no restart threshold", async () => {
  const read = hostMetricsReader({ OSTROM_PROMETHEUS_URL: env.OSTROM_PROMETHEUS_URL }, async (request) => {
    const url = new URL(String(request));
    if (url.pathname === "/api/v1/rules") return new Response(null, { status: 404 });
    const result = [sample("host-a", url.searchParams.get("query") === materializeQuery ? "4" : "50")];
    return Response.json({ status: "success", data: { resultType: "vector", result } });
  });
  const result = await read(observed);
  assert.deepEqual(result?.hosts, [{ host: "host-a", diskPct: 50, memPct: 50, tempC: 50, failedUnits: 50 }]);
  assert.deepEqual(result?.semonMaterializeDaemon, {
    host: "host-a", restarts1h: 4, alertThreshold1h: null, alertRule: SEMON_MATERIALIZE_RESTART_ALERT_RULE,
    alertActive: false, exceedsThreshold: false, cause: "4 restarts in 1h (alert rule threshold unavailable)",
  });
});

test("missing materialize telemetry leaves other host vectors readable", async () => {
  for (const daemonResponse of [Response.json({ status: "success", data: { resultType: "vector", result: [] } }),
    new Response(null, { status: 500 })]) {
    const read = hostMetricsReader({ OSTROM_PROMETHEUS_URL: env.OSTROM_PROMETHEUS_URL }, async (request) => {
      const query = new URL(String(request)).searchParams.get("query");
      if (query === materializeQuery) return daemonResponse;
      return Response.json({ status: "success", data: { resultType: "vector", result: [sample("host-a", "50")] } });
    });
    const result = await read(observed);
    assert.deepEqual(result?.hosts, [{ host: "host-a", diskPct: 50, memPct: 50, tempC: 50, failedUnits: 50 }]);
    assert.equal(result?.semonMaterializeDaemon, null);
  }
});

test("host metrics fail soft when the short request deadline aborts an upstream", { timeout: 3000 }, async () => {
  let abortReason: unknown;
  const read = hostMetricsReader({ OSTROM_ALERTMANAGER_URL: env.OSTROM_ALERTMANAGER_URL }, async (_request, init) => {
    const signal = init?.signal;
    assert(signal);
    try {
      await delay(2500, undefined, { signal });
      return Response.json([]);
    } catch (error) {
      abortReason = signal.reason;
      throw error;
    }
  });
  assert.equal(await read(observed), null);
  assert(abortReason instanceof DOMException);
  assert.equal(abortReason.name, "TimeoutError");
});
