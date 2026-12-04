const cacheTtlMs = 30_000;
const queries = {
  diskPct: '100*(1-node_filesystem_avail_bytes{mountpoint="/"}/node_filesystem_size_bytes{mountpoint="/"})',
  memPct: "100*(1-node_memory_MemAvailable_bytes/node_memory_MemTotal_bytes)",
  failedUnits: 'count by (host) (node_systemd_unit_state{state="failed"} == 1)',
  tempC: "max by (host) (node_hwmon_temp_celsius)",
} as const;
type Metric = keyof typeof queries;

export type HostMetricSummary = {
  host: string;
  diskPct: number | null;
  memPct: number | null;
  tempC: number | null;
  failedUnits: number;
};
export type HostAlertSummary = {
  name: string;
  host: string | null;
  severity: "critical" | "warning" | "info";
  summary: string | null;
  startsAt: string | null;
};
export type HostMetricsReadout = {
  observedAt: string;
  hosts: HostMetricSummary[];
  alerts: HostAlertSummary[];
};

function fields(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
}

function label(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function hostMetricsReader(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch = fetch) {
  const prometheus = env["OSTROM_PROMETHEUS_URL"]?.trim().replace(/\/+$/, "");
  const alertmanager = env["OSTROM_ALERTMANAGER_URL"]?.trim().replace(/\/+$/, "");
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

  async function readAlerts(): Promise<HostAlertSummary[]> {
    if (!alertmanager) return [];
    const response = await getJson(`${alertmanager}/api/v2/alerts`, { active: "true", silenced: "false", inhibited: "false" });
    if (!Array.isArray(response)) throw new Error("Expected a list of Alertmanager alerts");
    return response.flatMap((entry: unknown): HostAlertSummary[] => {
      const alert = fields(entry);
      const labels = fields(alert?.["labels"]);
      const name = label(labels?.["alertname"]);
      if (!name) return [];
      const severity = label(labels?.["severity"]);
      return [{
        name,
        host: label(labels?.["host"]),
        severity: severity === "critical" || severity === "warning" ? severity : "info",
        summary: label(fields(alert?.["annotations"])?.["summary"]),
        startsAt: label(alert?.["startsAt"]),
      }];
    });
  }

  async function readHosts(): Promise<HostMetricSummary[]> {
    if (!prometheus) return [];
    const vectors = await Promise.all((Object.keys(queries) as Metric[]).map(async (metric) =>
      [metric, await vector(queries[metric])] as const));
    const hosts = new Map<string, HostMetricSummary>();
    for (const [metric, entries] of vectors) {
      for (const entry of entries) {
        const row = fields(entry);
        const host = label(fields(row?.["metric"])?.["host"]);
        const sample = row?.["value"];
        const raw = Array.isArray(sample) ? label(sample[1]) : null;
        const value = raw === null ? NaN : Number(raw);
        if (!host || !Number.isFinite(value)) continue;
        const summary = hosts.get(host) ?? { host, diskPct: null, memPct: null, tempC: null, failedUnits: 0 };
        summary[metric] = Math.max(summary[metric] ?? -Infinity, value);
        hosts.set(host, summary);
      }
    }
    return [...hosts.values()].sort((a, b) => a.host.localeCompare(b.host));
  }

  return async (now = new Date()): Promise<HostMetricsReadout | null> => {
    if (!prometheus && !alertmanager) return null;
    const at = now.getTime();
    if (cached && at >= cached.at && at - cached.at < cacheTtlMs) return cached.result;
    pending ??= Promise.all([readHosts(), readAlerts()])
      .then(([hosts, alerts]) => ({ observedAt: now.toISOString(), hosts, alerts }), () => null)
      .then((result) => {
        cached = { at, result };
        pending = undefined;
        return result;
      });
    return pending;
  };
}
