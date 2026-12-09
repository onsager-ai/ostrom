import type { SemonSpendV2 } from "./semon-api.ts";
import type { PlatformStore } from "./store.ts";
import type { AnalyticsWindowLaneSpend, Lane } from "./types.ts";

type Scope = Pick<SemonSpendV2["by_scope"][number], "host" | "workspace" | "repo" | "thread_id"> & { lane?: string | null | undefined };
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
  const agents = new Map(store.listLaneMappedAgents().map((agent) => [agent.id, agent]));
  const byHostThread = new Map<string, Set<Lane>>();
  const byThread = new Map<string, Set<Lane>>();
  const bySlug = new Map<string, Set<Lane>>();
  const byName = new Map<string, Set<Lane>>();
  const byRepo = new Map<string, Set<Lane>>();
  const paths: ProjectPath[] = [];
  const addThread = (host: string | null, threadId: string, lane: Lane) => {
    if (host !== null) indexLane(byHostThread, hostThreadKey(host, threadId), lane);
    indexLane(byThread, threadId, lane);
  };
  const addAgentThread = ({ hostId, externalRef }: { hostId: string; externalRef: string }, lane: Lane) =>
    addThread(hostId, externalRef.slice(externalRef.indexOf("/") + 1), lane);

  for (const lane of lanes) {
    indexLane(bySlug, lane.slug.toLowerCase(), lane);
    indexLane(byName, lane.name.trim().toLowerCase(), lane);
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

  const mapScopeToLane: ScopeLaneMapper = ({ host, workspace, repo, thread_id, lane: scopeLane }) => {
    const laneKey = scopeLane?.trim().toLowerCase();
    if (laneKey) {
      const lane = uniqueLane(bySlug.get(laneKey)) ?? uniqueLane(byName.get(laneKey));
      if (lane) return lane.slug;
    }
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

export function aggregateLaneSpend(rows: SemonSpendV2["by_scope"], mapScopeToLane: ScopeLaneMapper) {
  const byLane = new Map<string, {
    lane: string; exact_usd: number; priced_steps: number; unpriced_steps: number;
    total_tokens: number; usd_est: number | null; prev_7d_daily_avg_usd: number | null;
  }>();
  for (const row of rows) {
    const lane = mapScopeToLane(row);
    const total = byLane.get(lane) ?? {
      lane, exact_usd: 0, priced_steps: 0, unpriced_steps: 0, total_tokens: 0, usd_est: null, prev_7d_daily_avg_usd: null,
    };
    total.exact_usd += row.exact_usd;
    total.priced_steps += row.priced_steps;
    total.unpriced_steps += row.unpriced_steps;
    total.total_tokens += row.total_tokens;
    total.usd_est = sumNullable(total.usd_est, row.usd_est);
    total.prev_7d_daily_avg_usd = sumNullable(total.prev_7d_daily_avg_usd, row.prev_7d_daily_avg_usd);
    byLane.set(lane, total);
  }
  return byLane;
}

export function sumUsdRange(a: [number, number] | null, b: [number, number] | null | undefined): [number, number] | null {
  if (a == null) return b ?? null;
  return b == null ? a : [a[0] + b[0], a[1] + b[1]];
}

export function aggregateWindowLaneSpend(
  rows: SemonSpendV2["window"]["by_scope"], lanes: Lane[], mapScopeToLane: ScopeLaneMapper,
) {
  const zero = (lane: string, name: string, status: AnalyticsWindowLaneSpend["status"]): AnalyticsWindowLaneSpend => ({
    lane, name, status, exactUsd: 0, priorExactUsd: 0, antigravityListUsd: 0, totalTokens: 0,
    unpricedTokens: 0, cacheUnknownTokens: 0, totalUnpricedTokens: 0, cacheUnknownRange: null,
  });
  const totals = new Map(lanes.map(({ slug, name, status }) => [slug, zero(slug, name, status)]));
  const unmapped = zero("unassigned", "Other / unmapped", "unmapped");
  for (const row of rows) {
    const total = totals.get(mapScopeToLane(row)) ?? unmapped;
    const cacheUnknownTokens = row.cache_unknown_tokens ?? 0;
    total.exactUsd += row.exact_usd;
    total.priorExactUsd += row.prior_exact_usd;
    total.antigravityListUsd += row.antigravity_list_usd;
    total.totalTokens += row.total_tokens;
    total.unpricedTokens += row.unpriced_tokens;
    total.cacheUnknownTokens += cacheUnknownTokens;
    total.totalUnpricedTokens += row.unpriced_tokens + cacheUnknownTokens;
    total.cacheUnknownRange = sumUsdRange(total.cacheUnknownRange, row.cache_unknown_usd_range);
  }
  const byLane = [...totals.values()].sort((a, b) =>
    b.exactUsd - a.exactUsd || b.totalUnpricedTokens - a.totalUnpricedTokens || b.priorExactUsd - a.priorExactUsd
    || Number(b.status === "active") - Number(a.status === "active") || a.name.localeCompare(b.name));
  return { byLane, unmapped };
}
