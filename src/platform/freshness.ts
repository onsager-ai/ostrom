import type { PlatformStore } from "./store.ts";
import { readSpendSummary } from "./budget-observer.ts";
import { semonSourceFreshness, STALE_THRESHOLD_MS, type SourceFreshness } from "./spend-digest-cost.ts";

export { STALE_THRESHOLD_MS };
export type { SourceFreshness };

function item(key: string, source: string, group: SourceFreshness["group"], value: string | null, now: Date | string,
  cause: string | null = null): SourceFreshness {
  const updatedAt = value === null || !Number.isFinite(Date.parse(value)) ? null : new Date(value).toISOString();
  const ageMinutes = updatedAt === null ? null : Math.max(0, (Date.parse(String(now)) - Date.parse(updatedAt)) / 60_000);
  return { key, source, group, updatedAt, ageMinutes, stale: updatedAt === null || Date.parse(String(now)) - Date.parse(updatedAt) > STALE_THRESHOLD_MS, cause };
}

export function readSourceFreshness(store: PlatformStore, now: Date | string): SourceFreshness[] {
  const timestamp = new Date(now).toISOString();
  const hosts = store.listT3HostStates().map((host) => {
    const candidates = [host.lastReconciledAt, host.lastEventAt].filter((value): value is string => value !== null && Number.isFinite(Date.parse(value)));
    const synced = candidates.sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? host.updatedAt;
    const entry = item(`t3:${host.hostId}`, `T3 · ${host.label || host.hostId}`, "t3", synced, timestamp,
      host.connectionState === "connected" ? null : host.lastError ? `${host.connectionState}: ${host.lastError}` : host.connectionState);
    return { ...entry, stale: entry.stale || ["stale", "disconnected", "auth_expired"].includes(host.connectionState) };
  });
  const digest = store.latestSemonDigestCost(timestamp);
  const semon = semonSourceFreshness(digest, timestamp);
  const rollup = readSpendSummary(store, { scopeKind: "team", scopeId: null, period: "monthly", source: "semon" }, timestamp);
  const spend = rollup.observedAt ? [item("semon:rollup", "Semon · Spend rollup", "semon", rollup.observedAt, timestamp)] : [];
  const checks = store.listGitHubPrChecks().flatMap(({ lastCheckedAt, updatedAt }) => [lastCheckedAt, updatedAt]).filter((v): v is string => v !== null);
  const github = checks.sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
  const goals = store.listGoals().filter(({ completedAt }) => completedAt === null).map(({ updatedAt }) => updatedAt).sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
  const adoption = store.readAdoptionSummary(timestamp);
  const latest = (times: string[]) => times.sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
  const adoptionFeeds = [
    item("adoption:github-npm", "Adoption · GitHub/npm", "adoption", latest(adoption.products.map(({ latest: product }) => product.capturedAt)), timestamp),
    item("adoption:bluesky", "Adoption · Bluesky posts", "adoption", latest([
      ...adoption.publishedPosts.profiles.map(({ latest: profile }) => profile.capturedAt),
      ...adoption.publishedPosts.posts.map(({ latest: post }) => post.capturedAt),
    ]), timestamp),
    item("adoption:blog", "Adoption · Blog views", "adoption", latest(adoption.pageViews.map(({ latest: page }) => page.capturedAt)), timestamp),
    item("adoption:publications", "Adoption · Publications", "adoption", latest(adoption.publications.map(({ capturedAt }) => capturedAt)), timestamp),
  ];
  const interactions = store.readOwnerInteractionSummary().sources.map((source) => item(`interaction:${source.hostId}`, `Interactions · ${source.hostId}`, "interactions", source.lastSyncedAt, timestamp));
  return [...hosts, ...semon, ...spend, item("github:prs", "GitHub PRs", "github", github, timestamp),
    item("goals", "Lane goals", "goals", goals, timestamp), ...adoptionFeeds, ...interactions];
}
