import { readableOwnerTitle } from "./checkpoint-validation.ts";
import { sha256Hex } from "./connector-protocol.ts";
import { PlatformValidationError } from "./errors.ts";
import { hostIncidentTitle } from "./host-metrics.ts";
import { policyIncidentTitle } from "./policy-alert-routing.ts";
import type { PlatformStore } from "./store.ts";
import type { Decision } from "./types.ts";

export const recentPath = "/v1/dashboard/recent";
export const recentSeenPath = `${recentPath}/seen`;
export const recentMaxItems = 100;
const dayMs = 86_400_000;
export const recentHistoryMs = 7 * dayMs;

export function homeDecisionTitle({ authority, title }: Pick<Decision, "authority" | "title">): string {
  return readableOwnerTitle(title) ?? (authority === "owner" ? "Review this decision" : "View decision outcome");
}

type RecentRange = "24h" | "7d";
type RecentItem = {
  key: string;
  aliases: string[];
  category: "Shipped" | "Incidents" | "Next for you" | "Decided for you";
  product: string;
  line: string;
  at: string;
  href: string;
};

const eventKey = (...parts: string[]) => sha256Hex(JSON.stringify(parts));
const drillHref = (route: string, params: Record<string, string>) => `${route}?${new URLSearchParams(params)}`;
const productName = (name: string | undefined, fallback = "Ostrom") => readableOwnerTitle(name) ?? fallback;

export function recentRange(value: string | null): RecentRange {
  if (value === null || value === "24h") return "24h";
  if (value === "7d") return value;
  throw new PlatformValidationError("Recent range must be 24h or 7d");
}

function recentItems(store: PlatformStore, now: number, range: RecentRange, limit: number): RecentItem[] {
  const since = new Date(now - (range === "24h" ? dayMs : recentHistoryMs)).toISOString();
  const until = new Date(now).toISOString();
  const lanes = store.listLanes();
  const laneNames = new Map(lanes.map(({ id, name }) => [id, name]));
  const laneSlugs = new Map(lanes.map(({ slug, name }) => [slug, name]));
  const shipments: RecentItem[] = store.listHomeShipments(since, until, limit)
    .map(({ id, laneSlug, laneName, ownerLine, createdAt, mergeIdentity, checkpointIds }) => {
      const aliases = checkpointIds.map((checkpointId) => eventKey("checkpoint", checkpointId));
      return {
        key: mergeIdentity === null ? eventKey("checkpoint", id) : eventKey(...mergeIdentity), aliases,
        category: "Shipped", product: productName(laneName), line: ownerLine, at: createdAt,
        href: drillHref(`#lane/${encodeURIComponent(laneSlug)}`, { target: `checkpoint:${id}` }),
      };
    });
  const incidents: RecentItem[] = store.listRecentOwnerAlerts(since, limit, until).flatMap((event) => {
    const product = productName(laneNames.get(event.laneId ?? ""));
    const incident = (at: string, phase: "Opened" | "Resolved"): RecentItem => ({
      key: eventKey("policy", event.id, phase), aliases: [], category: "Incidents", product,
      line: `${phase}: ${policyIncidentTitle(event)}`, at,
      href: drillHref("#system", { tab: "alerts", target: `incident:${event.id}` }),
    });
    return [
      ...(event.createdAt >= since && event.createdAt <= until ? [incident(event.createdAt, "Opened")] : []),
      ...(event.resolvedAt && event.resolvedAt >= since && event.resolvedAt <= until ? [incident(event.resolvedAt, "Resolved")] : []),
    ];
  });
  const hosts: RecentItem[] = store.listHostIncidents(since, until, limit).map(({ id, name, lane, startsAt }) => ({
    key: eventKey("host", id), aliases: [], category: "Incidents",
    product: productName(laneSlugs.get(lane ?? ""), name.startsWith("Semon") ? "Semon" : name.startsWith("Ostrom") ? "Ostrom" : "Infrastructure"),
    line: hostIncidentTitle(name), at: startsAt,
    href: drillHref("#system", { tab: "alerts", target: `host-incident:${id}` }),
  }));
  const decisions: RecentItem[] = store.listHomeDecisions(since, until, limit).map((decision) => {
    const pending = decision.authority === "owner";
    const at = pending ? decision.createdAt : decision.decidedAt!;
    return {
      key: eventKey("decision", decision.id, pending ? "requested" : "answered", at), aliases: [],
      category: pending ? "Next for you" : "Decided for you",
      product: productName(laneNames.get(decision.laneId ?? "")),
      line: homeDecisionTitle(decision), at, href: `#decisions/decision/${encodeURIComponent(decision.id)}`,
    };
  });
  return [...shipments, ...incidents, ...hosts, ...decisions]
    .sort((a, b) => b.at.localeCompare(a.at) || a.key.localeCompare(b.key));
}

export function readRecent(store: PlatformStore, now: number, range: RecentRange, limit: number, viewer?: string) {
  const items = recentItems(store, now, range, limit + 1);
  const page = items.slice(0, limit);
  const seen = viewer ? store.recentSeenKeys(viewer, page.flatMap(({ key, aliases }) => [key, ...aliases])) : new Set<string>();
  return {
    hasMore: items.length > limit && limit < recentMaxItems,
    canMarkSeen: viewer !== undefined,
    items: page.map(({ key, aliases, ...item }) => ({ ...item, key, seen: seen.has(key) || aliases.some((alias) => seen.has(alias)) })),
  };
}

export function markRecent(store: PlatformStore, now: number, viewer: string, keys: unknown) {
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > recentMaxItems
      || keys.some((key) => typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key))) {
    throw new PlatformValidationError(`Send 1 to ${recentMaxItems} event keys from Recent.`);
  }
  const requested = new Set<string>(keys);
  const seen: string[] = [];
  const canonical = new Set<string>();
  // Verify current history and persist only explicitly requested entries. A later arrival has its own key.
  for (const { key, aliases } of recentItems(store, now, "7d", recentMaxItems * 2)) {
    const matches = [...new Set([key, ...aliases])].filter((candidate) => requested.has(candidate));
    if (matches.length === 0) continue;
    seen.push(...matches);
    canonical.add(key);
  }
  store.markRecentSeen(viewer, [...canonical]);
  return { seen };
}
