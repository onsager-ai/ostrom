import { isAbsolute } from "node:path";

import { isAdoptionDay, offsetDay } from "./adoption.ts";
import { SEMON_STALE_THRESHOLD_MS } from "./freshness.ts";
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
  staleWaitMs?: number;
  upstreamTimeoutMs?: number;
  warmIntervalMs?: number;
  initialZones?: readonly string[];
  fetcher?: typeof fetch;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
};

type ReadResult =
  | { status: "unconfigured" }
  | { status: "unavailable"; refreshing: boolean }
  | { status: "ok"; report: SemonSpendV2; stale: boolean };

const ttlMs = 60_000;
const warmAgeMs = ttlMs - 15_000;
const inactiveZoneMs = 30 * 60_000;
const maxEntries = 64;
const dayMs = 86_400_000;
const maxRequestTimeoutMs = 2_000;
const defaultStaleWaitMs = 250;
const fixedRanges = ["today", "7d", "30d"] as const;
export type SharedSpendBundle = Record<typeof fixedRanges[number], SemonSpendV2 | null> & {
  stale?: Partial<Record<typeof fixedRanges[number] | "requested", boolean>> | undefined;
};
export type WindowedSpend = Pick<SharedSpendBundle, "today" | "stale"> & { requested: SemonSpendV2 | null };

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

function cacheKey(params: URLSearchParams, queryTime: number): string {
  const query = params.toString();
  // Presets resolve to different dates after midnight in the requested zone.
  return params.has("range") ? `${query}:${calendarZone(params.get("tz")!).day(queryTime)}` : query;
}

export function createSemonSpendClient({
  env = process.env, baseUrl = env["OSTROM_SEMON_BASE_URL"], tokenFile = env["OSTROM_SEMON_TOKEN_FILE"],
  requestTimeoutMs = Number(env["OSTROM_SEMON_SPEND_TIMEOUT_MS"] ?? maxRequestTimeoutMs),
  staleWaitMs = Number(env["OSTROM_SEMON_SPEND_STALE_WAIT_MS"] ?? defaultStaleWaitMs),
  upstreamTimeoutMs = 30_000, warmIntervalMs = warmAgeMs, initialZones = [], fetcher = fetch, now = Date.now,
}: SemonSpendOptions = {}) {
  const configured = Boolean(baseUrl && tokenFile);
  const waitMs = Number.isInteger(requestTimeoutMs) && requestTimeoutMs > 0
    ? Math.min(requestTimeoutMs, maxRequestTimeoutMs) : maxRequestTimeoutMs;
  const resolvedStaleWaitMs = Number.isInteger(staleWaitMs) && staleWaitMs >= 0
    ? Math.min(staleWaitMs, waitMs) : Math.min(defaultStaleWaitMs, waitMs);
  const cache = new Map<string, { report: SemonSpendV2; fetchedAtMs: number }>();
  const inFlight = new Map<string, Promise<SemonSpendV2 | null>>();
  let refreshQueue = Promise.resolve();
  const seededZones = new Set(["UTC", ...initialZones.map((tz) => calendarZone(tz).timeZone)]);
  const activeZones = new Map<string, number>();
  const warmCheckMs = Number.isInteger(warmIntervalMs) && warmIntervalMs > 0
    ? Math.min(warmIntervalMs, warmAgeMs) : warmAgeMs;
  let warmTimer: NodeJS.Timeout | undefined;

  async function refresh(query: string, key: string): Promise<SemonSpendV2 | null> {
    try {
      const origin = semonOrigin(baseUrl, fetcher !== fetch);
      if (!isAbsolute(tokenFile!)) return null;
      const token = await readSemonReadToken(tokenFile!);
      const response = await fetcher(new URL(`/api/analytics/spend?${query}`, origin), {
        method: "GET", headers: { Accept: "application/json", Authorization: `Bearer ${token}` }, redirect: "error",
        signal: AbortSignal.timeout(upstreamTimeoutMs),
      });
      if (!response.ok) {
        await response.body?.cancel();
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

  function enqueueRefresh(params: URLSearchParams, key: string): Promise<SemonSpendV2 | null> {
    // Semon holds one live query lock. Keep the slot until the response body is consumed.
    const pending = refreshQueue.then(() => refresh(params.toString(), key)).finally(() => inFlight.delete(key));
    inFlight.set(key, pending);
    refreshQueue = pending.then(() => undefined);
    return pending;
  }

  function warmActiveZones() {
    const queryTime = now();
    let nextCheckMs = warmCheckMs;
    for (const [tz, lastSeenMs] of activeZones) {
      if (!seededZones.has(tz) && queryTime - lastSeenMs >= inactiveZoneMs) {
        activeZones.delete(tz);
        continue;
      }
      for (const range of fixedRanges) {
        const params = semonSpendParams({ range, tz }, queryTime);
        const key = cacheKey(params, queryTime);
        if (inFlight.has(key)) continue;
        const prior = cache.get(key);
        const untilRefreshMs = prior === undefined ? 0 : prior.fetchedAtMs + warmAgeMs - queryTime;
        if (untilRefreshMs <= 0) enqueueRefresh(params, key);
        else nextCheckMs = Math.min(nextCheckMs, untilRefreshMs);
      }
    }
    // Entries can reach warming age between checks, particularly when a viewer joins mid-cycle.
    warmTimer = setTimeout(warmActiveZones, nextCheckMs).unref();
  }

  async function readKey(
    params: URLSearchParams, queryTime: number, deadlineMs: number, staleDeadlineMs: number,
  ): Promise<ReadResult> {
    if (!configured) return { status: "unconfigured" };
    const key = cacheKey(params, queryTime);
    const prior = cache.get(key);
    if (prior && now() - prior.fetchedAtMs < ttlMs) return { status: "ok", report: prior.report, stale: false };
    const existing = inFlight.get(key);
    const usablePrior = prior !== undefined && now() - prior.fetchedAtMs <= SEMON_STALE_THRESHOLD_MS;
    if (usablePrior && existing !== undefined) return { status: "ok", report: prior.report, stale: true };
    const pending = existing ?? enqueueRefresh(params, key);
    const effectiveDeadlineMs = usablePrior ? staleDeadlineMs : deadlineMs;
    let timer: NodeJS.Timeout | undefined;
    const expired = Symbol();
    const deadline = new Promise<typeof expired>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, Math.ceil(effectiveDeadlineMs - performance.now())), expired).unref();
    });
    try {
      const result = await Promise.race([pending, deadline]);
      if (result !== expired && result !== null && performance.now() <= effectiveDeadlineMs) {
        return { status: "ok", report: result, stale: false };
      }
      return prior && now() - prior.fetchedAtMs <= SEMON_STALE_THRESHOLD_MS
        ? { status: "ok", report: prior.report, stale: true }
        : { status: "unavailable", refreshing: result === expired };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    configured,
    startWarming(): void {
      if (!configured || warmTimer !== undefined) return;
      for (const tz of seededZones) activeZones.set(tz, now());
      warmTimer = setTimeout(warmActiveZones, warmCheckMs).unref();
    },
    close(): void {
      clearTimeout(warmTimer);
      warmTimer = undefined;
    },
    read(query: SemonSpendQuery): Promise<ReadResult> {
      const started = performance.now();
      const deadlineMs = started + waitMs;
      const staleDeadlineMs = started + resolvedStaleWaitMs;
      const queryTime = now();
      return configured ? readKey(semonSpendParams(query, queryTime), queryTime, deadlineMs, staleDeadlineMs)
        : Promise.resolve({ status: "unconfigured" });
    },
    async readBundle(extraQuery?: SemonSpendQuery | null, tz = "UTC"): Promise<SharedSpendBundle & WindowedSpend> {
      const started = performance.now();
      const deadlineMs = started + waitMs;
      const staleDeadlineMs = started + resolvedStaleWaitMs;
      const queryTime = now();
      const queries = fixedRanges.map((range) => semonSpendParams({ range, tz }, queryTime));
      const extra = extraQuery == null ? null : semonSpendParams({ tz, ...extraQuery }, queryTime);
      if (configured) activeZones.set(queries[0]!.get("tz")!, queryTime);
      let requestedIndex = extra === null ? -1 : queries.findIndex((query) => query.toString() === extra.toString());
      if (extra !== null && requestedIndex < 0) requestedIndex = queries.push(extra) - 1;
      const results = await Promise.all(queries.map((query) => readKey(query, queryTime, deadlineMs, staleDeadlineMs)));
      const reports = results.map((result) => result.status === "ok" ? result.report : null);
      const staleOf = (index: number) => {
        const result = results[index]!;
        return result?.status === "ok" && result.stale;
      };
      return { today: reports[0]!, "7d": reports[1]!, "30d": reports[2]!,
        stale: { today: staleOf(0), "7d": staleOf(1), "30d": staleOf(2), requested: staleOf(requestedIndex) },
        requested: reports[requestedIndex] ?? null };
    },
  };
}

export type SemonSpendClient = ReturnType<typeof createSemonSpendClient>;
