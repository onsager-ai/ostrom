import { readSnapshot, saveSnapshot } from "./offline-cache.ts";
import type { CacheResult, KeyValueStore } from "./offline-cache.ts";
import type {
  AdoptionDto, DecisionDto, FactoryDto, FactoryRange, GoalDto, HealthSummaryDto, LaneActivityDto,
  LaneDetailDto, LaneDto, SpendSummaryDto,
} from "./types.ts";

export type MobileFetch = (url: string, options: {
  method: "GET";
  headers: Record<string, string>;
  redirect: "error";
  credentials: "omit";
}) => Promise<{ status: number; json(): Promise<unknown> }>;

export class MobileHttpError extends Error {
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "MobileHttpError";
    this.status = status;
    this.code = code;
  }
  readonly status: number;
  readonly code: string | undefined;
}

export class MobileNetworkError extends Error {
  constructor(cause: unknown) {
    super("Could not reach Ostrom.", { cause });
    this.name = "MobileNetworkError";
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function hasFields(value: unknown, fields: readonly string[]): boolean {
  const object = record(value);
  return object !== null && fields.every((key) => Object.hasOwn(object, key));
}

function lanePath(slug: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(slug)) throw new Error("Invalid lane slug.");
  return `/v1/lanes/${encodeURIComponent(slug)}`;
}

export function createMobileClient({ baseUrl, fetchImpl, getAuthHeaders }: {
  baseUrl: string;
  fetchImpl: MobileFetch;
  getAuthHeaders: () => Record<string, string> | Promise<Record<string, string>>;
}) {
  const base = new URL(baseUrl);
  const local = base.protocol === "http:" && (base.hostname === "127.0.0.1" || base.hostname === "localhost");
  if ((!local && base.protocol !== "https:") || base.username || base.password || base.pathname !== "/" || base.search || base.hash) {
    throw new Error("Ostrom base URL must be an HTTPS origin or an HTTP localhost origin.");
  }

  async function get<T>(path: string, fields: readonly string[], list = false): Promise<T> {
    const headers = { Accept: "application/json", ...await getAuthHeaders() };
    let response: Awaited<ReturnType<MobileFetch>>;
    try {
      response = await fetchImpl(new URL(path, base).href, { method: "GET", headers, redirect: "error", credentials: "omit" });
    } catch (cause) {
      throw new MobileNetworkError(cause);
    }
    if (response.status < 200 || response.status >= 300) {
      const error = record(await response.json().catch(() => null));
      throw new MobileHttpError(response.status,
        typeof error?.["error"] === "string" ? error["error"] : `Ostrom returned HTTP ${response.status}.`,
        typeof error?.["code"] === "string" ? error["code"] : undefined);
    }
    const json = await response.json();
    if (!(list ? Array.isArray(json) && json.every((item) => hasFields(item, fields)) : hasFields(json, fields))) {
      throw new Error(`Unexpected Ostrom response for ${path}.`);
    }
    return json as T;
  }

  return {
    getDecisions: () => get<DecisionDto[]>("/v1/decisions?status=pending&authority=owner",
      ["id", "authority", "status", "title", "options", "recommendation", "evidence", "createdAt", "decidedAt"], true),
    getLanes: () => get<LaneDto[]>("/v1/lanes", ["id", "slug", "name", "status", "updatedAt"], true),
    getLaneDetail: (slug: string) => get<LaneDetailDto>(lanePath(slug), ["id", "slug", "name", "status", "updatedAt", "goal"]),
    getLaneActivity: (slug: string) => get<LaneActivityDto>(`${lanePath(slug)}/detail`, ["lane", "goal", "currentWeekGoal", "prs", "activeRuns"]),
    getGoals: () => get<GoalDto[]>("/v1/goals", ["id", "laneId", "statement", "weekStart", "updatedAt"], true),
    getSpendSummary: () => get<SpendSummaryDto>("/v1/spend/summary?period=daily&source=semon&rollupOnly=true&includeLanes=true",
      ["preferredUsd", "coverage", "providerFreshness"]),
    getFactory: (range: FactoryRange): Promise<FactoryDto> => get(`/v1/factory?range=${encodeURIComponent(range)}`,
      ["range", "to", "series", "spend", "weeklyGoalsHit", "goalCycleTime", "ciFailureRate", "ciVerifiedMergeRate",
        "ownerInteractionsPerUnit", "sourceFreshness"]),
    getHealthSummary: () => get<HealthSummaryDto>("/v1/health/summary", ["generatedAt", "hosts", "availability", "build", "sourceFreshness"]),
    getAdoption: () => get<AdoptionDto>("/v1/adoption", ["observedAt", "products", "sourceFreshness"]),
  };
}

export async function loadWithCache<T>({ store, accountId, resource, load, now = () => new Date() }: {
  store: KeyValueStore;
  accountId: string;
  resource: string;
  load: () => Promise<T>;
  now?: () => Date;
}): Promise<CacheResult<T>> {
  let data: T;
  try {
    data = await load();
  } catch (error) {
    if (!(error instanceof MobileNetworkError)) throw error;
    const snapshot = await readSnapshot<T>(store, accountId, resource);
    return snapshot === null ? { data: null, savedAt: null, offline: true } : { ...snapshot, offline: true };
  }
  const snapshot = { data, savedAt: now().toISOString() };
  await saveSnapshot(store, accountId, resource, snapshot);
  return { ...snapshot, offline: false };
}
