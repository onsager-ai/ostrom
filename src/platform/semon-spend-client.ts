import { isAbsolute } from "node:path";

import { isAdoptionDay, offsetDay } from "./adoption.ts";
import { parseSemonSpendV2, readSemonReadToken, semonOrigin, type SemonSpendV2 } from "./semon-api.ts";
import { calendarZone, PlatformValidationError } from "./store.ts";

export type SemonSpendQuery = {
  granularity?: "hour" | "day";
  tz?: string;
} & (
  | { range?: "today" | "24h" | "7d" | "14d" | "30d" | "90d"; date?: never; from?: never; to?: never }
  | { range?: never; date: string; from?: never; to?: never }
  | { range?: "custom"; date?: never; from: string; to: string }
);

export type SemonSpendOptions = {
  baseUrl?: string;
  tokenFile?: string;
  requestTimeoutMs?: number;
  upstreamTimeoutMs?: number;
  fetcher?: typeof fetch;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
};

type ReadResult =
  | { status: "unconfigured" }
  | { status: "unavailable"; refreshing: boolean }
  | { status: "ok"; report: SemonSpendV2; stale: boolean };

const ttlMs = 60_000;
const maxEntries = 64;
const dayMs = 86_400_000;

export function semonSpendDayLimit(granularity: "hour" | "day") {
  return granularity === "hour" ? 7 : 90;
}

export function semonSpendParams(query: SemonSpendQuery, now: number): URLSearchParams {
  const { day, timeZone } = calendarZone(query.tz);
  const range = query.range ?? (query.from === undefined ? "today" : "custom");
  const shortCustom = query.from !== undefined && query.to !== undefined && Date.parse(query.to) - Date.parse(query.from) <= dayMs;
  const granularity = query.granularity ?? (range === "today" || range === "24h" || shortCustom ? "hour" : "day");
  let from = query.from;
  let to = query.to;
  if (range === "24h" || range === "14d") {
    to = day(now);
    from = offsetDay(to, range === "24h" ? -1 : -13);
  }
  const params = new URLSearchParams();
  if (query.date !== undefined) {
    if (!isAdoptionDay(query.date)) throw new PlatformValidationError("invalid spend date");
    params.set("date", query.date);
  } else if (from !== undefined && to !== undefined) {
    const days = (Date.parse(to) - Date.parse(from)) / dayMs + 1;
    const limit = semonSpendDayLimit(granularity);
    if (!isAdoptionDay(from) || !isAdoptionDay(to) || days < 1 || days > limit) {
      throw new PlatformValidationError(`Semon spend requires 1 to ${limit} calendar days for ${granularity} buckets`);
    }
    params.set("from", from);
    params.set("to", to);
  } else {
    if (granularity === "hour" && (range === "30d" || range === "90d")) {
      throw new PlatformValidationError("hourly spend ranges cannot exceed 7 calendar days");
    }
    params.set("range", range);
  }
  params.set("granularity", granularity);
  params.set("tz", timeZone);
  return params;
}

export function createSemonSpendClient({
  env = process.env, baseUrl = env["OSTROM_SEMON_BASE_URL"], tokenFile = env["OSTROM_SEMON_TOKEN_FILE"],
  requestTimeoutMs = Number(env["OSTROM_SEMON_SPEND_TIMEOUT_MS"] ?? 2_000),
  upstreamTimeoutMs = 30_000, fetcher = fetch, now = Date.now,
}: SemonSpendOptions = {}) {
  const configured = Boolean(baseUrl && tokenFile);
  const waitMs = Number.isInteger(requestTimeoutMs) && requestTimeoutMs > 0 && requestTimeoutMs <= 2_147_483_647
    ? requestTimeoutMs : 2_000;
  const cache = new Map<string, { report: SemonSpendV2; fetchedAtMs: number }>();
  const inFlight = new Map<string, Promise<SemonSpendV2 | null>>();

  async function refresh(key: string): Promise<SemonSpendV2 | null> {
    try {
      const origin = semonOrigin(baseUrl, fetcher !== fetch);
      if (!isAbsolute(tokenFile!)) return null;
      const signal = AbortSignal.timeout(upstreamTimeoutMs);
      const token = await readSemonReadToken(tokenFile!);
      const response = await fetcher(new URL(`/api/analytics/spend?${key}`, origin), {
        method: "GET", headers: { Accept: "application/json", Authorization: `Bearer ${token}` }, redirect: "error", signal,
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        return null;
      }
      const report = parseSemonSpendV2(await response.json());
      cache.delete(key);
      if (cache.size >= maxEntries) cache.delete(cache.keys().next().value!);
      cache.set(key, { report, fetchedAtMs: now() });
      return report;
    } catch {
      return null;
    }
  }

  return {
    configured,
    async read(query: SemonSpendQuery): Promise<ReadResult> {
      if (!configured) return { status: "unconfigured" };
      const key = semonSpendParams(query, now()).toString();
      const prior = cache.get(key);
      if (prior && now() - prior.fetchedAtMs < ttlMs) return { status: "ok", report: prior.report, stale: false };
      let pending = inFlight.get(key);
      if (pending === undefined) {
        pending = refresh(key).finally(() => inFlight.delete(key));
        inFlight.set(key, pending);
      }
      let timer: NodeJS.Timeout | undefined;
      const expired = Symbol();
      const deadline = new Promise<typeof expired>((resolve) => {
        timer = setTimeout(resolve, waitMs, expired).unref();
      });
      try {
        const result = await Promise.race([pending, deadline]);
        if (result !== expired && result !== null) return { status: "ok", report: result, stale: false };
        return prior ? { status: "ok", report: prior.report, stale: true }
          : { status: "unavailable", refreshing: result === expired };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export type SemonSpendClient = ReturnType<typeof createSemonSpendClient>;

export async function readLiveSpend(client: SemonSpendClient, query: SemonSpendQuery): Promise<SemonSpendV2 | null> {
  const result = await client.read(query);
  return result.status === "ok" ? result.report : null;
}
