import { sha256Hex } from "./connector-protocol.ts";
import type { HostAlertSummary, HostIncident, ThreadContextMetric } from "./types.ts";

export type { HostAlertSummary, ThreadContextMetric } from "./types.ts";

const hostTitles: Readonly<Record<string, string>> = {
  HostDown: "A host stopped responding",
  DiskUsageWarning: "A host is running low on disk space",
  DiskUsageCritical: "A host is nearly out of disk space",
  MemoryLowWarning: "A host is running low on memory",
  MemoryLowCritical: "A host is nearly out of memory",
  HostHighCPU: "A host is under heavy load",
  HostThermalWarning: "A host is running hot",
  HostThermalCritical: "A host reached a critical temperature",
  TrackedServiceDown: "A monitored service stopped responding",
  OstromSourceFreshnessUnhealthy: "Ostrom data updates are delayed",
  OstromSourceFreshnessScrapeFailed: "Ostrom data updates could not be checked",
  OstromDashboardProxyFailures: "The dashboard is having connection failures",
  OstromDashboardProxyCheckFailed: "The dashboard connection check failed",
  SemonMaterializeDaemonRestartLoop: "Semon is restarting repeatedly",
  SemonCheckpointUnhealthyWarning: "Semon data updates are delayed",
  SemonCheckpointStaleCritical: "Semon data updates have stalled",
};

export function hostIncidentTitle(name: string): string {
  return Object.hasOwn(hostTitles, name) ? hostTitles[name]! : "Host monitoring reported an incident";
}

const cacheTtlMs = 30_000;
export const SEMON_MATERIALIZE_RESTART_ALERT_RULE = "SemonMaterializeDaemonRestartLoop";
const semonMaterializeRestartsQuery = 'increase(fleet_systemd_unit_restarts_total{scope="user",unit="semon-materialize-daemon.service"}[1h])';
const queries = {
  diskPct: '100*(1-node_filesystem_avail_bytes{mountpoint="/"}/node_filesystem_size_bytes{mountpoint="/"})',
  memPct: "100*(1-node_memory_MemAvailable_bytes/node_memory_MemTotal_bytes)",
  failedUnits: 'count by (host) (node_systemd_unit_state{state="failed"} == 1)',
  tempC: "max by (host) (node_hwmon_temp_celsius)",
} as const;
type Metric = keyof typeof queries;
const contextQueries = {
  tokens: "fleet_thread_context_tokens",
  maxTokens: "fleet_thread_context_max_tokens",
  updatedAt: "fleet_thread_context_updated_timestamp_seconds",
} as const;
type ContextField = keyof typeof contextQueries;

export type HostMetricSummary = {
  host: string;
  diskPct: number | null;
  memPct: number | null;
  tempC: number | null;
  failedUnits: number;
};
export type HostMetricsReadout = {
  observedAt: string;
  hosts: HostMetricSummary[];
  hostsAvailable: boolean;
  alerts: HostAlertSummary[];
  alertsAvailable: boolean;
  threadContexts: ThreadContextMetric[];
  semonMaterializeDaemon: SemonMaterializeDaemonMetrics | null;
};
export type SemonMaterializeDaemonMetrics = {
  host: string | null;
  restarts1h: number | null;
  alertThreshold1h: number | null;
  alertRule: string;
  alertActive: boolean;
  exceedsThreshold: boolean;
  cause: string;
};

function fields(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
}

function label(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function vectorSample(entry: unknown) {
  const row = fields(entry);
  const metric = fields(row?.["metric"]);
  const host = label(metric?.["host"]);
  const sample = row?.["value"];
  const raw = Array.isArray(sample) ? label(sample[1]) : null;
  return { host, threadId: label(metric?.["thread"]), value: raw === null ? NaN : Number(raw) };
}

export function alertSource(configured: boolean, metrics: HostMetricsReadout | null) {
  const alertSourceStatus = !configured ? "unconfigured" as const
    : metrics?.alertsAvailable ? "observed" as const : "unavailable" as const;
  return { alertSourceStatus, hostAlerts: metrics?.alertsAvailable ? metrics.alerts : [] };
}

export function laneAlerts(lane: { slug: string; ownerHost: string | null }, alerts: readonly HostAlertSummary[]) {
  const slug = lane.slug.toLowerCase();
  const host = lane.ownerHost?.toLowerCase();
  return alerts.filter((alert) => alert.lane ? alert.lane.toLowerCase() === slug
    : Boolean(alert.host && alert.host.toLowerCase() === host));
}

export function findThreadContext(contexts: readonly ThreadContextMetric[] | undefined,
  ownerHost: string | null, ownerThreadId: string | null): ThreadContextMetric | null {
  if (contexts === undefined || ownerThreadId === null) return null;
  const exact = ownerHost === null ? undefined : contexts.find(({ host, threadId }) => host === ownerHost && threadId === ownerThreadId);
  if (exact !== undefined) return exact;
  const matches = contexts.filter(({ threadId }) => threadId === ownerThreadId);
  return matches.length === 1 ? matches[0]! : null;
}

type RestartRule = { threshold: number | null; state: "inactive" | "pending" | "firing" | null };

function summarizeMaterializeRestarts(entries: unknown[], alerts: HostAlertSummary[], ruleInfo: RestartRule | null): SemonMaterializeDaemonMetrics | null {
  let max: ReturnType<typeof vectorSample> | undefined;
  for (const entry of entries) {
    const sample = vectorSample(entry);
    if (Number.isFinite(sample.value) && sample.value >= 0 && (max === undefined || sample.value > max.value)) max = sample;
  }
  const alertRule = SEMON_MATERIALIZE_RESTART_ALERT_RULE;
  const activeAlert = alerts.find((alert) => alert.name === alertRule);
  const alertActive = Boolean(activeAlert) || ruleInfo?.state === "firing";
  const alertThreshold1h = ruleInfo?.threshold ?? null;
  const firingCause = activeAlert?.summary ?? "Alert firing: Semon materialize daemon restart loop";
  if (max === undefined) {
    return alertActive ? {
      host: activeAlert?.host ?? null, restarts1h: null, alertThreshold1h, alertRule, alertActive, exceedsThreshold: true,
      cause: firingCause,
    } : null;
  }
  const { host, value } = max;
  const aboveThreshold = alertThreshold1h !== null && value > alertThreshold1h;
  const exceedsThreshold = alertActive || aboveThreshold;
  const rounded = Math.round(value);
  const restartCount = rounded === 0 && value > 0 ? "<1 restart" : `${rounded} restart${rounded === 1 ? "" : "s"}`;
  const cause = alertActive ? activeAlert?.summary ?? (alertThreshold1h === null ? firingCause
    : `Alert firing: rule triggers above ${alertThreshold1h} restarts in 1h`)
    : alertThreshold1h === null ? `${restartCount} in 1h (alert rule threshold unavailable)`
    : aboveThreshold ? `Above ${alertThreshold1h} restarts/1h threshold${ruleInfo?.state === "pending" ? " (alert pending)" : ""}`
    : `${restartCount} in 1h (alert fires above ${alertThreshold1h}/1h)`;
  return { host, restarts1h: Math.round(value * 100) / 100, alertThreshold1h, alertRule, alertActive, exceedsThreshold, cause };
}

export function hostMetricsReader(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch = fetch,
  onIncidents?: (incidents: HostIncident[]) => void) {
  const prometheus = env["OSTROM_PROMETHEUS_URL"]?.trim().replace(/\/+$/, "");
  const alertmanager = env["OSTROM_ALERTMANAGER_URL"]?.trim().replace(/\/+$/, "");
  const configured = Boolean(prometheus || alertmanager);
  let cached: { at: number; result: HostMetricsReadout | null } | undefined;
  let pending: Promise<HostMetricsReadout | null> | undefined;

  async function getJson(url: string, params: Record<string, string>): Promise<unknown> {
    const endpoint = new URL(url);
    endpoint.search = new URLSearchParams(params).toString();
    const response = await fetchImpl(endpoint, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) throw new Error(`Host metrics request returned ${response.status}`);
    return response.json();
  }

  async function vector(query: string): Promise<unknown[]> {
    const response = fields(await getJson(`${prometheus}/api/v1/query`, { query }));
    const data = fields(response?.["data"]);
    if (response?.["status"] !== "success" || data?.["resultType"] !== "vector" || !Array.isArray(data["result"])) {
      throw new Error("Expected a Prometheus instant vector");
    }
    return data["result"];
  }

  async function readRestartRule(): Promise<RestartRule | null> {
    const response = fields(await getJson(`${prometheus}/api/v1/rules`, { type: "alert" }));
    const groups = fields(response?.["data"])?.["groups"];
    if (response?.["status"] !== "success" || !Array.isArray(groups)) return null;
    for (const group of groups) {
      const rules = fields(group)?.["rules"];
      if (!Array.isArray(rules)) continue;
      const rule = rules.map(fields).find((entry) => entry?.["name"] === SEMON_MATERIALIZE_RESTART_ALERT_RULE);
      if (!rule) continue;
      const threshold = Number(label(rule["query"])?.match(/>\s*(\d+(?:\.\d+)?)/)?.[1]);
      const state = rule["state"];
      return {
        threshold: Number.isFinite(threshold) ? threshold : null,
        state: state === "inactive" || state === "pending" || state === "firing" ? state : null,
      };
    }
    return null;
  }

  async function readAlerts(): Promise<{ alerts: HostAlertSummary[]; ok: boolean }> {
    if (alertmanager) {
      const response = await getJson(`${alertmanager}/api/v2/alerts`, { active: "true", silenced: "false", inhibited: "false" })
        .catch(() => null);
      if (Array.isArray(response)) return { alerts: summarizeAlerts(response, "startsAt"), ok: true };
    }
    if (!prometheus) return { alerts: [], ok: false };
    const response = fields(await getJson(`${prometheus}/api/v1/alerts`, {}).catch(() => null));
    const alerts = fields(response?.["data"])?.["alerts"];
    if (response?.["status"] !== "success" || !Array.isArray(alerts)) return { alerts: [], ok: false };
    const firing = alerts.filter((entry: unknown) => fields(entry)?.["state"] === "firing");
    return { alerts: summarizeAlerts(firing, "activeAt"), ok: true };
  }

  function summarizeAlerts(entries: unknown[], startField: "startsAt" | "activeAt"): HostAlertSummary[] {
    const incidents: HostIncident[] = [];
    const alerts = entries.flatMap((entry): HostAlertSummary[] => {
      const alert = fields(entry);
      const labels = fields(alert?.["labels"]);
      const name = label(labels?.["alertname"]);
      if (!name) return [];
      const lane = label(labels?.["lane"]);
      const severity = label(labels?.["severity"]);
      const summary: HostAlertSummary = {
        name,
        host: label(labels?.["host"]),
        ...(lane ? { lane } : {}),
        severity: severity === "critical" || severity === "warning" ? severity : "info",
        summary: label(fields(alert?.["annotations"])?.["summary"]),
        startsAt: label(alert?.[startField]),
      };
      const started = Date.parse(summary.startsAt ?? "");
      if (onIncidents && summary.severity !== "info" && Number.isFinite(started)) {
        const startsAt = new Date(started).toISOString();
        const identity = Object.entries(labels ?? {}).sort(([a], [b]) => a.localeCompare(b));
        const id = sha256Hex(JSON.stringify([identity, startsAt]));
        incidents.push({ ...summary, startsAt, id });
      }
      return [summary];
    });
    onIncidents?.(incidents);
    return alerts;
  }

  async function readHosts(): Promise<{ hosts: HostMetricSummary[]; ok: boolean }> {
    if (!prometheus) return { hosts: [], ok: false };
    const vectors = await Promise.all((Object.keys(queries) as Metric[]).map(async (metric) =>
      [metric, await vector(queries[metric])] as const));
    const hosts = new Map<string, HostMetricSummary>();
    for (const [metric, entries] of vectors) {
      for (const entry of entries) {
        const { host, value } = vectorSample(entry);
        if (!host || !Number.isFinite(value)) continue;
        const summary = hosts.get(host) ?? { host, diskPct: null, memPct: null, tempC: null, failedUnits: 0 };
        summary[metric] = Math.max(summary[metric] ?? -Infinity, value);
        hosts.set(host, summary);
      }
    }
    return { hosts: [...hosts.values()].sort((a, b) => a.host.localeCompare(b.host)), ok: true };
  }

  async function readThreadContexts(): Promise<ThreadContextMetric[]> {
    if (!prometheus) return [];
    const vectors = await Promise.all((Object.keys(contextQueries) as ContextField[]).map(async (field) =>
      [field, await vector(contextQueries[field]).catch(() => [])] as const));
    const contexts = new Map<string, ThreadContextMetric>();
    for (const [field, entries] of vectors) {
      for (const entry of entries) {
        const { host, threadId, value } = vectorSample(entry);
        if (threadId === null || !Number.isFinite(value) || value < 0) continue;
        const key = JSON.stringify([host, threadId]);
        const context = contexts.get(key) ?? { host, threadId, tokens: null, maxTokens: null, pct: null, updatedAt: null };
        if (field === "updatedAt") context.updatedAt = new Date(value * 1000).toJSON();
        else context[field] = value;
        contexts.set(key, context);
      }
    }
    return [...contexts.values()].map((context) => {
      const { tokens, maxTokens } = context;
      return { ...context, pct: tokens !== null && maxTokens !== null && maxTokens > 0 ? Math.round(tokens / maxTokens * 1000) / 10 : null };
    }).sort((a, b) => (a.host ?? "").localeCompare(b.host ?? "") || a.threadId.localeCompare(b.threadId));
  }

  async function read(now = new Date()): Promise<HostMetricsReadout | null> {
    if (!configured) return null;
    const at = now.getTime();
    if (cached && at >= cached.at && at - cached.at < cacheTtlMs) return cached.result;
    pending ??= Promise.all([readHosts().catch(() => ({ hosts: [], ok: false })), readAlerts(), readThreadContexts().catch(() => []),
      prometheus ? vector(semonMaterializeRestartsQuery).catch(() => []) : [],
      prometheus ? readRestartRule().catch(() => null) : null])
      .then(([hostsResult, alertsResult, threadContexts, restarts, rule]) => {
        if (!hostsResult.ok && !alertsResult.ok) return null;
        const { alerts } = alertsResult;
        return { observedAt: now.toISOString(), hosts: hostsResult.hosts, hostsAvailable: hostsResult.ok,
          alerts, alertsAvailable: alertsResult.ok, threadContexts,
          semonMaterializeDaemon: summarizeMaterializeRestarts(restarts, alerts, rule) };
      }, () => null)
      .then((result) => {
        cached = { at, result };
        pending = undefined;
        return result;
      });
    return pending;
  }
  return Object.assign(read, { configured });
}
