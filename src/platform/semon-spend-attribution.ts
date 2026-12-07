import type { SemonSpendV2 } from "./semon-api.ts";
import type { PlatformStore } from "./store.ts";
import type { CacheUnknownBand, Lane } from "./types.ts";

type Scope = Pick<SemonSpendV2["by_scope"][number], "host" | "workspace" | "repo" | "thread_id">;
export type ScopeLaneMapper = (scope: Scope) => string;

const hostThreadKey = (host: string, threadId: string) => JSON.stringify([host.toLowerCase(), threadId]);
const normalizePath = (path: string) => path.replace(/(.)\/+$/, "$1");
const canonicalRepository = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/;

function scopeRepository(repo: string | null) {
  const normalized = repo?.trim().toLowerCase().replace(/^https?:\/\//, "")
    .replace(/^[a-z0-9.-]+(?::\d+)?\/(?=[^/]+\/[^/]+$)/, "").replace(/\.git$/, "");
  return normalized && !normalized.startsWith("local-") && canonicalRepository.test(normalized) ? normalized : null;
}

function indexLane(index: Map<string, Set<Lane>>, key: string, lane: Lane) {
  const matches = index.get(key);
  if (matches) matches.add(lane);
  else index.set(key, new Set([lane]));
}

function uniqueLane(lanes: Set<Lane> | undefined) {
  return lanes?.size === 1 ? lanes.values().next().value : undefined;
}

function preferredLane(lanes: Set<Lane> | undefined) {
  return uniqueLane(lanes) ?? (lanes && uniqueLane(new Set([...lanes].filter(({ status }) => status === "active"))));
}

type ProjectPath = { host: string | null; path: string; lane: Lane };

function longestPaths(paths: ProjectPath[], workspace: string) {
  const matches = new Set<Lane>();
  let longest = 0;
  for (const { path, lane } of paths) {
    if (path.length < longest || !(workspace === path || workspace.startsWith(path === "/" ? path : path + "/"))) continue;
    if (path.length > longest) matches.clear();
    longest = path.length;
    matches.add(lane);
  }
  return matches;
}

export function createScopeLaneMapper(store: PlatformStore, lanes = store.listLanes()) {
  const lanesById = new Map(lanes.map((lane) => [lane.id, lane]));
  const agents = new Map(store.listAgents().map((agent) => [agent.id, agent]));
  const byHostThread = new Map<string, Set<Lane>>();
  const byThread = new Map<string, Set<Lane>>();
  const byRepo = new Map<string, Set<Lane>>();
  const paths: ProjectPath[] = [];
  const addThread = (host: string | null, threadId: string, lane: Lane) => {
    if (host !== null) indexLane(byHostThread, hostThreadKey(host, threadId), lane);
    indexLane(byThread, threadId, lane);
  };
  const addAgentThread = ({ hostId, externalRef }: { hostId: string; externalRef: string }, lane: Lane) =>
    addThread(hostId, externalRef.slice(externalRef.indexOf("/") + 1), lane);

  for (const lane of lanes) {
    const { ownerHost, ownerThreadId, ownerAgentId } = lane;
    if (ownerThreadId !== null) addThread(ownerHost, ownerThreadId, lane);
    const owner = ownerAgentId === null ? undefined : agents.get(ownerAgentId);
    if (owner) addAgentThread(owner, lane);
    for (const path of lane.projectPaths) paths.push({ host: ownerHost?.toLowerCase() ?? null, path: normalizePath(path), lane });
    for (const repository of lane.repositories) {
      const key = repository.trim().toLowerCase();
      if (canonicalRepository.test(key)) indexLane(byRepo, key, lane);
    }
  }
  for (const agent of agents.values()) {
    const lane = agent.laneId === null ? undefined : lanesById.get(agent.laneId);
    if (lane) addAgentThread(agent, lane);
  }
  const pathsByHost = Map.groupBy(paths, ({ host }) => host);

  const mapScopeToLane: ScopeLaneMapper = ({ host, workspace, repo, thread_id }) => {
    if (thread_id !== null) {
      const lane = uniqueLane(host === null ? byThread.get(thread_id) : byHostThread.get(hostThreadKey(host, thread_id)));
      if (lane) return lane.slug;
    }
    if (workspace !== null) {
      const directory = normalizePath(workspace);
      const local = host === null ? [] : pathsByHost.get(host.toLowerCase()) ?? [];
      const matches = longestPaths(local, directory);
      const lane = preferredLane(matches.size === 0 ? longestPaths(paths, directory) : matches);
      if (lane) return lane.slug;
    }
    const key = scopeRepository(repo);
    return (key === null ? undefined : preferredLane(byRepo.get(key)))?.slug ?? "unassigned";
  };
  return { lanesById, mapScopeToLane };
}

export const sumNullable = (a: number | null, b: number | null): number | null =>
  a === null && b === null ? null : (a ?? 0) + (b ?? 0);

export function sumUsdRange(a: [number, number] | null, b: [number, number] | null): [number, number] | null {
  return a === null || b === null ? a ?? b : [a[0] + b[0], a[1] + b[1]];
}

export type CacheUnknownCost = {
  cache_unknown_usd_range?: CacheUnknownBand["usdRange"] | undefined;
  cache_unknown_tokens?: CacheUnknownBand["tokens"] | undefined;
  cache_unknown_steps?: CacheUnknownBand["steps"] | undefined;
  usd_range?: CacheUnknownBand["usdRange"];
};

export function hasCacheUnknownFields(row: CacheUnknownCost): boolean {
  return row.cache_unknown_usd_range !== undefined || row.cache_unknown_tokens !== undefined || row.cache_unknown_steps !== undefined;
}

function cacheUnknownUsdRange(row: CacheUnknownCost): CacheUnknownBand["usdRange"] {
  if (row.cache_unknown_usd_range !== undefined) return row.cache_unknown_usd_range;
  return hasCacheUnknownFields(row) ? null : row.usd_range ?? null;
}

export function cacheUnknownBand(row: CacheUnknownCost | undefined): CacheUnknownBand | null {
  if (row === undefined) return null;
  const band = cacheUnknownUsage(row);
  return band.usdRange !== null || (band.tokens ?? 0) > 0 || (band.steps ?? 0) > 0 ? band : null;
}

function cacheUnknownUsage(row: CacheUnknownCost): CacheUnknownBand {
  return { usdRange: cacheUnknownUsdRange(row), tokens: row.cache_unknown_tokens ?? null, steps: row.cache_unknown_steps ?? null };
}

export function todayCacheUnknownBand(report: SemonSpendV2): CacheUnknownBand | null {
  if (hasCacheUnknownFields(report.totals.today)) return cacheUnknownBand(report.totals.today);
  const { today_tokens: tokens, today_usd_range: usdRange } = report.digest.kiro_range;
  return tokens > 0 || (usdRange !== null && usdRange[1] > 0) ? { usdRange, tokens, steps: null } : null;
}

export function todayCacheUnknownUsage(report: SemonSpendV2): CacheUnknownBand {
  const today = report.totals.today;
  return hasCacheUnknownFields(today) ? cacheUnknownUsage(today)
    : todayCacheUnknownBand(report) ?? { usdRange: null, tokens: report.digest.kiro_range.today_tokens, steps: null };
}

export const emptyCacheUnknownCost = {
  cache_unknown_usd_range: null as CacheUnknownBand["usdRange"],
  cache_unknown_tokens: null as CacheUnknownBand["tokens"], cache_unknown_steps: null as CacheUnknownBand["steps"],
};

export function addCacheUnknownCost(total: typeof emptyCacheUnknownCost, row: CacheUnknownCost) {
  total.cache_unknown_usd_range = sumUsdRange(total.cache_unknown_usd_range, cacheUnknownUsdRange(row));
  total.cache_unknown_tokens = sumNullable(total.cache_unknown_tokens, row.cache_unknown_tokens ?? null);
  total.cache_unknown_steps = sumNullable(total.cache_unknown_steps, row.cache_unknown_steps ?? null);
}

export type SpendEstimate = CacheUnknownCost & { usd_est: number | null };

export function knownCachePointUsd(row: SpendEstimate): number | null {
  // Legacy ranged rows put the blended midpoint in usd_est.
  return !hasCacheUnknownFields(row) && cacheUnknownUsdRange(row) !== null ? null : row.usd_est;
}

export function compareSpend(a: SpendEstimate, b: SpendEstimate) {
  const upper = (row: CacheUnknownCost) => cacheUnknownUsdRange(row)?.[1] ?? -1;
  return (knownCachePointUsd(b) ?? -1) - (knownCachePointUsd(a) ?? -1) || upper(b) - upper(a);
}

export function aggregateLaneSpend(rows: SemonSpendV2["by_scope"], mapScopeToLane: ScopeLaneMapper) {
  const byLane = new Map<string, typeof emptyCacheUnknownCost & {
    lane: string; exact_usd: number; priced_steps: number; unpriced_steps: number;
    total_tokens: number; usd_est: number | null; prev_7d_daily_avg_usd: number | null;
  }>();
  for (const row of rows) {
    const lane = mapScopeToLane(row);
    const total = byLane.get(lane) ?? {
      ...emptyCacheUnknownCost, lane, exact_usd: 0, priced_steps: 0, unpriced_steps: 0, total_tokens: 0, usd_est: null, prev_7d_daily_avg_usd: null,
    };
    total.exact_usd += row.exact_usd;
    total.priced_steps += row.priced_steps;
    total.unpriced_steps += row.unpriced_steps;
    total.total_tokens += row.total_tokens;
    total.usd_est = sumNullable(total.usd_est, knownCachePointUsd(row));
    addCacheUnknownCost(total, row);
    total.prev_7d_daily_avg_usd = sumNullable(total.prev_7d_daily_avg_usd, row.prev_7d_daily_avg_usd);
    byLane.set(lane, total);
  }
  return byLane;
}
