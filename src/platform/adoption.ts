import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

import {
  isAdoptionRepository, isAdoptionRequestPath, isAdoptionSlug, isBlueskyActor, isBlueskyHandle, isBlueskyPostUri,
  loadAdoptionKirznerConfig, loadAdoptionKirznerToken, validateAdoptionToken,
} from "./config.ts";
import type { AdoptionKirznerConfig } from "./config.ts";
import type { PlatformStore } from "./store.ts";
import type {
  AdoptionCapture, AdoptionDailyTraffic, AdoptionPageViewSnapshot, AdoptionPostSnapshot, AdoptionProduct, AdoptionPublishedPostCapture,
  AdoptionPublicationEvent, AdoptionReferrer, AdoptionSocialProfileSnapshot, AdoptionSummary,
} from "./types.ts";

const timeoutMs = 15_000;
const dayMs = 86_400_000;
const insiders = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

export function offsetDay(day: string, offset: number): string {
  return new Date(Date.parse(day) + offset * dayMs).toISOString().slice(0, 10);
}

export function isAdoptionDay(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value)
    && new Date(value).toJSON()?.slice(0, 10) === value;
}

export function adoptionCaptureTime(value: string): string {
  if (!/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(value)
    || !isAdoptionDay(value.slice(0, 10))) throw new Error("expected an ISO capture time with a timezone");
  const time = new Date(value).toJSON();
  if (!time || !isAdoptionDay(time.slice(0, 10))) throw new Error("invalid ISO capture time");
  return time;
}

export function isAdoptionCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("expected an object");
  return value as Record<string, unknown>;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("expected an array");
  return value;
}

function count(value: unknown): number {
  if (!isAdoptionCount(value)) throw new Error("expected an integer count");
  return value;
}

async function read<T>(
  fetcher: typeof fetch, url: string, label: string, parse: (value: unknown) => T, headers?: Record<string, string>,
): Promise<T> {
  let response: Response;
  try {
    response = await fetcher(url, {
      method: "GET", ...(headers === undefined ? {} : { headers }), redirect: "error", signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new Error(`${label} request failed`);
  }
  if (!response.ok) throw new Error(`${label} returned HTTP ${response.status}`);
  try {
    return parse(await response.json());
  } catch {
    throw new Error(`${label} returned invalid data`);
  }
}

function traffic(value: unknown, key: "views" | "clones") {
  const data = object(value);
  return {
    total: count(data["count"]), uniques: count(data["uniques"]),
    buckets: array(data[key]).map((value) => {
      const entry = object(value);
      const timestamp = entry["timestamp"];
      if (typeof timestamp !== "string" || !/^\d{4}-\d\d-\d\dT00:00:00(?:\.0+)?Z$/.test(timestamp)) {
        throw new Error("invalid bucket timestamp");
      }
      const day = timestamp.slice(0, 10);
      if (!isAdoptionDay(day)) throw new Error("invalid bucket day");
      return { day, total: count(entry["count"]), uniques: count(entry["uniques"]) };
    }),
  };
}

type TrafficBucket = ReturnType<typeof traffic>["buckets"][number];

function weekly(buckets: TrafficBucket[], snapshotDate: string) {
  const ordered = buckets.filter(({ day }) => day <= snapshotDate).sort((a, b) => b.day.localeCompare(a.day));
  const complete = ordered.find(({ day }) => offsetDay(day, 7) <= snapshotDate);
  const bucket = complete ?? ordered[0];
  return { start: bucket?.day ?? null, total: bucket?.total ?? 0, uniques: bucket?.uniques ?? 0, complete: complete !== undefined };
}

function referrers(value: unknown): AdoptionReferrer[] {
  return array(value).slice(0, 10).map((value) => {
    const { referrer, count: total, uniques } = object(value);
    if (typeof referrer !== "string" || referrer.trim() === "" || referrer.length > 1024) throw new Error("invalid referrer");
    return { referrer, count: count(total), uniques: count(uniques) };
  });
}

function outsideCounts(value: unknown, start: string, end: string, firstParty: Set<string>) {
  const items = array(value);
  let issues = 0;
  let prs = 0;
  const from = Date.parse(start);
  const until = Date.parse(end);
  for (const value of items) {
    const item = object(value);
    const createdAt = item["created_at"];
    if (typeof createdAt !== "string") throw new Error("missing issue timestamp");
    const created = Date.parse(createdAt);
    if (!Number.isFinite(created)) throw new Error("invalid issue timestamp");
    if (created < from || created >= until) continue;
    const association = item["author_association"];
    if (typeof association === "string" && insiders.has(association)) continue;
    const user = item["user"] == null ? {} : object(item["user"]);
    const login = typeof user["login"] === "string" ? user["login"].toLowerCase() : "";
    if (user["type"] === "Bot" || login.endsWith("[bot]") || firstParty.has(login)) continue;
    if (item["pull_request"]) prs++;
    else issues++;
  }
  return { issues, prs, pageSize: items.length };
}

export async function collectAdoptionProduct(
  product: AdoptionProduct & { firstPartyLogins: string[] }, tokens: ReadonlyMap<string, string>,
  capturedAt: string, fetcher: typeof fetch = fetch,
): Promise<AdoptionCapture> {
  const { firstPartyLogins, ...metadata } = product;
  if (!isAdoptionRepository(product.repository)) throw new Error("expected an adoption repository in owner/repo form");
  const owner = product.repository.split("/")[0]!.toLowerCase();
  const token = tokens.get(owner);
  if (token === undefined) throw new Error(`missing adoption token for repository owner ${owner}`);
  validateAdoptionToken(token);
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "ostrom-adoption-collector",
  };
  const github = <T>(path: string, label: string, parse: (value: unknown) => T) =>
    read(fetcher, `https://api.github.com/repos/${product.repository}${path}`, label, parse, headers);
  capturedAt = adoptionCaptureTime(capturedAt);
  const snapshotDate = capturedAt.slice(0, 10);
  const weekStart = offsetDay(snapshotDate, -7);
  const yesterday = offsetDay(snapshotDate, -1);
  const outsideWindowStart = `${weekStart}T00:00:00.000Z`;
  const outsideWindowEnd = `${snapshotDate}T00:00:00.000Z`;

  const data = await github("", "GitHub repository", object);
  if (data["private"] !== false) throw new Error(`refusing non-public repository ${product.repository}`);
  const archived = data["archived"] === true;
  const stars = count(data["stargazers_count"]);
  const forks = count(data["forks_count"]);
  const views = await github("/traffic/views?per=day", "GitHub daily views", (value) => traffic(value, "views"));
  const weeklyViews = await github("/traffic/views?per=week", "GitHub weekly views",
    (value) => weekly(traffic(value, "views").buckets, snapshotDate));
  const clones = await github("/traffic/clones?per=day", "GitHub daily clones", (value) => traffic(value, "clones"));
  const weeklyClones = await github("/traffic/clones?per=week", "GitHub weekly clones",
    (value) => weekly(traffic(value, "clones").buckets, snapshotDate));
  const topReferrers = await github("/traffic/popular/referrers", "GitHub referrers", referrers);

  const daily = new Map<string, AdoptionDailyTraffic>();
  for (const { day, total, uniques } of views.buckets) {
    daily.set(day, { day, views: total, uniqueVisitors: uniques, clones: 0, uniqueCloners: 0 });
  }
  for (const { day, total, uniques } of clones.buckets) {
    const views = daily.get(day);
    daily.set(day, { day, views: views?.views ?? 0, uniqueVisitors: views?.uniqueVisitors ?? 0, clones: total, uniqueCloners: uniques });
  }

  let npmDownloadsDay: number | null = null;
  let npmDownloads7d: number | null = null;
  const npmPackage = product.npmPackage;
  if (npmPackage !== null) {
    const npm = (range: string) => read(fetcher,
      `https://api.npmjs.org/downloads/point/${range}/${encodeURIComponent(npmPackage)}`,
      "npm download counts", (value) => count(object(value)["downloads"]));
    npmDownloadsDay = await npm(yesterday);
    npmDownloads7d = await npm(`${weekStart}:${yesterday}`);
  }

  const firstParty = new Set(firstPartyLogins.map((login) => login.toLowerCase()));
  let outsideIssues7d = 0;
  let outsidePrs7d = 0;
  for (let page = 1; page <= 5; page++) {
    const query = new URLSearchParams({ state: "all", since: outsideWindowStart, per_page: "100", page: String(page) });
    const { issues, prs, pageSize } = await github(`/issues?${query}`, "GitHub issues and pull requests",
      (value) => outsideCounts(value, outsideWindowStart, outsideWindowEnd, firstParty));
    outsideIssues7d += issues;
    outsidePrs7d += prs;
    if (pageSize < 100) break;
    if (page === 5) throw new Error(`outside issues/PRs exceeded 5-page cap for ${product.repository}`);
  }

  return {
    snapshot: {
      ...metadata, archived, stars, forks, snapshotDate, capturedAt,
      views14d: views.total, uniqueVisitors14d: views.uniques,
      viewsWeek: weeklyViews.total, uniqueVisitorsWeek: weeklyViews.uniques,
      trafficWeekStart: weeklyViews.start, trafficWeekComplete: weeklyViews.complete,
      clones14d: clones.total, uniqueCloners14d: clones.uniques,
      clonesWeek: weeklyClones.total, uniqueClonersWeek: weeklyClones.uniques,
      topReferrers, npmDayDate: product.npmPackage === null ? null : yesterday, npmDownloadsDay, npmDownloads7d,
      outsideWindowStart, outsideWindowEnd, outsideIssues7d, outsidePrs7d,
    },
    dailyTraffic: [...daily.values()].sort((a, b) => a.day.localeCompare(b.day)),
  };
}

export function adoptionValue(value: number | null, delta: number | null | undefined): string {
  return value === null ? "—" : `${value}${delta == null ? "" : ` (${delta > 0 ? "+" : ""}${delta})`}`;
}

export function pageViewTableRows(pageViews: AdoptionSummary["pageViews"], escape = (value: string) => value): string[][] {
  return pageViews.map(({ latest, wow }) => [
    `${escape(latest.projectName)} · ${escape(latest.requestPath)}`,
    adoptionValue(latest.pageviews7d, wow?.pageviews7d), adoptionValue(latest.visitors7d, wow?.visitors7d),
    adoptionValue(latest.pageviewsDay, wow?.pageviewsDay),
  ]);
}

function plainText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.replace(/\s+/g, " ").replace(/\p{Cc}/gu, "").trim() || undefined;
}

function timestamp(value: unknown): string {
  if (typeof value !== "string") throw new Error("expected a collection timestamp");
  return adoptionCaptureTime(value);
}

function kirznerSnapshot(row: Record<string, unknown>) {
  const snapshotDate = row["snapshot_date"];
  const capturedAt = timestamp(row["collected_at"]);
  if (!isAdoptionDay(snapshotDate) || capturedAt.slice(0, 10) !== snapshotDate) throw new Error("invalid snapshot date");
  return { snapshotDate, capturedAt };
}

function kirznerRows(value: unknown, platform: string): Record<string, unknown>[] {
  return array(value).map(object).filter((row) => {
    if (typeof row["platform"] !== "string") throw new Error("invalid snapshot platform");
    return row["platform"] === platform;
  });
}

function kirznerCount(value: unknown): number | null {
  return value === null ? null : count(value);
}

function nullableText(value: unknown): string | null {
  if (value === null || typeof value === "string") return value;
  throw new Error("expected text or null");
}

function kirznerBluesky(
  accounts: Record<string, unknown>[], entries: Record<string, unknown>[], config: AdoptionKirznerConfig,
): AdoptionPublishedPostCapture {
  const profiles: AdoptionSocialProfileSnapshot[] = [];
  const posts: AdoptionPostSnapshot[] = [];
  const selectedActor = (actor: string, handle: string) =>
    config.actors.find((entry) => entry.actor === actor || entry.actor.toLowerCase() === handle.toLowerCase());
  for (const row of accounts) {
    const { actor_id: actor, handle, label } = row;
    if (!isBlueskyActor(actor) || !isBlueskyHandle(handle) || typeof label !== "string") throw new Error("invalid Bluesky account");
    const configured = selectedActor(actor, handle);
    if (configured === undefined) continue;
    profiles.push({ ...kirznerSnapshot(row), platform: "bluesky", actor: configured.actor, handle, label: configured.label ?? label,
      followersCount: kirznerCount(row["followers"]), postsCount: kirznerCount(row["posts_count"]) });
  }
  for (const row of entries) {
    const { uri, actor_id: actor, handle, product_slug: productSlug, published_at: publishedAt } = row;
    if (!isBlueskyPostUri(uri) || !isBlueskyActor(actor) || !isBlueskyHandle(handle)) throw new Error("invalid Bluesky post");
    const handleUri = `at://${handle}/app.bsky.feed.post/${uri.split("/").at(-1)}`;
    const reference = config.uris.find((entry) => entry.uri === uri || entry.uri === handleUri);
    if (reference === undefined && selectedActor(actor, handle) === undefined) continue;
    if (productSlug !== null && !isAdoptionSlug(productSlug)) throw new Error("invalid Bluesky post product slug");
    const label = nullableText(row["label"]);
    const title = nullableText(row["title"]);
    posts.push({
      ...kirznerSnapshot(row), platform: "bluesky", uri, actor, handle,
      label: reference?.label ?? label ?? title, productSlug: reference?.productSlug ?? productSlug,
      postText: nullableText(row["text_excerpt"]), publishedAt: publishedAt === null ? null : timestamp(publishedAt),
      likeCount: kirznerCount(row["likes"]), repostCount: kirznerCount(row["reposts"]), replyCount: kirznerCount(row["replies"]),
      quoteCount: kirznerCount(row["quotes"]), viewsCount: kirznerCount(row["views"]),
    });
  }
  return { profiles, posts };
}

function kirznerPages(rows: Record<string, unknown>[], projects: AdoptionKirznerConfig["projects"]): AdoptionPageViewSnapshot[] {
  const snapshots: AdoptionPageViewSnapshot[] = [];
  for (const project of projects) {
    const entries = rows.filter((row) => row["project_slug"] === project.projectSlug)
      .map((row) => ({ row, ...kirznerSnapshot(row) }));
    const latest = entries.reduce((day, entry) => entry.snapshotDate > day ? entry.snapshotDate : day, "");
    for (const { row, snapshotDate, capturedAt } of entries) {
      if (snapshotDate !== latest) continue;
      const { request_path: requestPath, project_name: projectName,
        window_day: windowDay, window_7d_start: window7dStart, window_7d_end: window7dEnd } = row;
      if (!isAdoptionRequestPath(requestPath) || typeof projectName !== "string" || projectName.trim() === ""
        || !isAdoptionDay(windowDay) || windowDay !== offsetDay(snapshotDate, -1)
        || !isAdoptionDay(window7dStart) || window7dStart !== offsetDay(snapshotDate, -7) || window7dEnd !== windowDay) {
        throw new Error("invalid Vercel page view");
      }
      snapshots.push({
        platform: "vercel", projectSlug: project.slug, projectName, requestPath, snapshotDate, capturedAt,
        windowDay, window7dStart, window7dEnd, pageviewsDay: kirznerCount(row["pageviews_day"]),
        visitorsDay: kirznerCount(row["visitors_day"]), pageviews7d: kirznerCount(row["pageviews_7d"]),
        visitors7d: kirznerCount(row["visitors_7d"]),
      });
    }
  }
  return snapshots;
}

export function isAdoptionPublicationUrl(value: unknown): value is string {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value) || /[\s\\\p{Cc}]/u.test(value)) return false;
  const url = URL.parse(value);
  return url !== null && (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
}

function requiredText(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error("expected nonempty text");
  return value;
}

function publicationUrl(value: unknown): string | null {
  if (value == null) return null;
  if (!isAdoptionPublicationUrl(value)) throw new Error("invalid publication URL");
  return value;
}

function kirznerPublications(value: unknown, capturedAt: string): AdoptionPublicationEvent[] | undefined {
  // Older Kirzner builds omit the field. Only a supplied array describes the current set.
  if (value === undefined) return undefined;
  return array(value).flatMap((entry) => {
    try {
      const row = object(entry);
      if (row["status"] !== "posted") return [];
      const postedAt = row["posted_at"] == null ? null : requiredText(row["posted_at"]);
      if (postedAt !== null) timestamp(postedAt.toUpperCase());
      // Keep the source timestamp so the cache can reproduce the source ordering.
      return [{
        externalId: requiredText(row["id"]), campaignId: requiredText(row["campaign_id"]),
        campaignSlug: requiredText(row["campaign_slug"]), postId: requiredText(row["post_id"]),
        postSlug: requiredText(row["post_slug"]), title: requiredText(row["title"]), channel: requiredText(row["channel"]),
        lang: requiredText(row["lang"]), mode: requiredText(row["mode"]), status: "posted" as const,
        targetUrl: publicationUrl(row["target_url"]), postedUrl: publicationUrl(row["posted_url"]), postedAt, capturedAt,
      }];
    } catch {
      return [];
    }
  });
}

export async function collectKirznerAdoption(
  config: AdoptionKirznerConfig, token: string, fetcher: typeof fetch = fetch,
  { capturedAt = new Date().toISOString(), includePublications = true } = {},
): Promise<AdoptionPublishedPostCapture & { pageViews: AdoptionPageViewSnapshot[]; publications?: AdoptionPublicationEvent[] }> {
  return read(fetcher, new URL("/api/monitoring/summary", config.baseUrl).href, "Kirzner monitoring summary", (value) => {
    const summary = object(value);
    if (summary["collected_at"] !== null) timestamp(summary["collected_at"]);
    const accounts = kirznerRows(summary["accounts"], "bluesky");
    const posts = kirznerRows(summary["posts"], "bluesky");
    const pages = kirznerRows(summary["page_views"], "vercel");
    const publishedPosts = config.actors.length || config.uris.length
      ? kirznerBluesky(accounts, posts, config) : { profiles: [], posts: [] };
    const publications = includePublications ? kirznerPublications(summary["publications"], capturedAt) : undefined;
    return { ...publishedPosts, pageViews: kirznerPages(pages, config.projects), ...(publications === undefined ? {} : { publications }) };
  }, { Authorization: `Bearer ${token}`, Accept: "application/json" });
}

export interface KirznerCollectionOptions {
  configFile: string | undefined;
  tokenFile: string | undefined;
  capturedAt: string;
  mode: "full" | "posts" | "pages";
  allowUnconfiguredPosts?: true;
}

export async function syncKirznerAdoption(
  store: PlatformStore, options: KirznerCollectionOptions, env: NodeJS.ProcessEnv, fetcher: typeof fetch,
) {
  const { configFile, tokenFile, mode } = options;
  const config = await loadAdoptionKirznerConfig(configFile, env);
  const includePosts = mode !== "pages" && config !== null && (config.actors.length > 0 || config.uris.length > 0);
  const includePages = mode !== "posts" && config !== null && config.projects.length > 0;
  if (config === null || (mode !== "full" && !includePosts && !includePages)) {
    if (mode === "posts" && options.allowUnconfiguredPosts && configFile === undefined && tokenFile === undefined) return {};
    if (mode !== "full" || tokenFile !== undefined) throw new Error("Kirzner monitoring collection is unconfigured for this command");
    return {};
  }
  const token = await loadAdoptionKirznerToken(tokenFile, env);
  const { profiles, posts, pageViews, publications } = await collectKirznerAdoption({
    ...config, actors: includePosts ? config.actors : [], uris: includePosts ? config.uris : [],
    projects: includePages ? config.projects : [],
  }, token, fetcher, { capturedAt: adoptionCaptureTime(options.capturedAt), includePublications: mode === "full" });
  if (includePosts && (profiles.length || posts.length)) store.recordPublishedPostSnapshots(profiles, posts);
  if (includePages && pageViews.length) store.recordPageViewSnapshots(pageViews);
  if (publications !== undefined) store.recordPublicationEvents(publications);
  return {
    ...(includePosts ? { publishedPosts: { profiles: profiles.length, posts: posts.length, errors: [] } } : {}),
    ...(includePages ? { pageViews: { snapshots: pageViews.length, recorded: [...new Set(pageViews.map(({ projectSlug }) => projectSlug))] },
      projects: config.projects.length } : {}),
    ...(publications === undefined ? {} : { publications: publications.length }),
  };
}

from pathlib import Path
p = Path('src/platform/adoption.ts')
s = p.read_text()
s = 'import { createHash } from "node:crypto";\nimport { readFile } from "node:fs/promises";\n\n' + s
pos = s.index('export function publishedPostLines(')
p.write_text(s[:pos] + Path('/dev/stdin').read_text() + s[pos:])
export function publishedPostLines(
  { profiles, posts }: AdoptionSummary["publishedPosts"], text: (value: string) => string = (value) => value,
): string[] {
  const display = (value: string) => text(plainText(value) ?? "—");
  return [
    ...profiles.map(({ latest, wow }) => `Bluesky · ${display(latest.label ?? latest.handle ?? latest.actor)} · ${latest.snapshotDate} · `
      + `${adoptionValue(latest.followersCount, wow?.followersCount)} followers`),
    ...posts.map(({ latest, wow }) => `${display(latest.label ?? latest.postText ?? latest.uri)} · ${latest.publishedAt?.slice(0, 10) ?? "—"} · `
      + `${adoptionValue(latest.likeCount, wow?.likeCount)} likes · ${adoptionValue(latest.repostCount, wow?.repostCount)} reposts · `
      + `${adoptionValue(latest.replyCount, wow?.replyCount)} replies · ${adoptionValue(latest.quoteCount, wow?.quoteCount)} quotes`),
  ];
}

type RssFeed = { slug: string; label: string; url: string; lang: string };
type BlueskyFeed = { actor: string; label: string; limit: number };
type AdoptionFeedsConfig = { rss: RssFeed[]; bluesky: BlueskyFeed[] };

const maxFeedItems = 100;
const maxFeedBytes = 2 * 1024 * 1024;

export async function loadAdoptionFeedsConfig(
  path?: string, env: NodeJS.ProcessEnv = process.env,
): Promise<AdoptionFeedsConfig | null> {
  const file = path ?? env["OSTROM_ADOPTION_FEEDS_PATH"];
  if (!file?.trim()) return null;
  const encoded = await readFile(file, "utf8").catch(() => { throw new Error("cannot read adoption feeds config"); });
  let value: unknown;
  try {
    value = JSON.parse(encoded);
  } catch {
    throw new Error("invalid JSON in adoption feeds config");
  }
  const { rss: rawRss = [], bluesky: rawBluesky = [] } = object(value);
  const rss = array(rawRss);
  const bluesky = array(rawBluesky);
  if (rss.length + bluesky.length > 20) throw new Error("at most 20 adoption feeds are allowed");
  const config = {
    rss: rss.map((entry) => {
      const { slug, label, url, lang } = object(entry);
      if (!isAdoptionSlug(slug)) throw new Error("invalid RSS feed slug");
      if (!isAdoptionPublicationUrl(url) || new URL(url).protocol !== "https:" || new URL(url).hash) {
        throw new Error("invalid RSS feed URL: expected HTTPS without credentials or a fragment");
      }
      return { slug, url, label: requiredText(label), lang: requiredText(lang) };
    }),
    bluesky: bluesky.map((entry) => {
      const { actor, label, limit = 20 } = object(entry);
      if (!isBlueskyActor(actor)) throw new Error("invalid Bluesky feed actor");
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > maxFeedItems) {
        throw new Error("invalid Bluesky feed limit: expected an integer from 1 to 100");
      }
      return { actor: isBlueskyHandle(actor) ? actor.toLowerCase() : actor, label: requiredText(label), limit };
    }),
  };
  if (new Set(config.rss.map(({ slug }) => slug)).size !== rss.length
    || new Set(config.bluesky.map(({ actor }) => actor)).size !== bluesky.length) {
    throw new Error("adoption feeds must have unique slugs or actors");
  }
  return config;
}

const xmlEntities: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function xmlText(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos|#\d{1,7}|#x[\da-fA-F]{1,6});/g, (entity, key: string) => {
    if (!key.startsWith("#")) return xmlEntities[key]!;
    const hex = key.startsWith("#x");
    const point = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);
    return point > 0 && point <= 0x10ffff && (point < 0xd800 || point > 0xdfff)
      ? String.fromCodePoint(point) : entity;
  });
}

function rssCampaign({ slug }: RssFeed): string {
  return `feed:rss:${slug}`;
}

function blueskyCampaign({ actor }: BlueskyFeed): string {
  return `feed:bluesky:${actor}`;
}

export function parseFeedPublications(xml: string, feed: RssFeed, capturedAt: string): AdoptionPublicationEvent[] {
  const events = new Map<string, AdoptionPublicationEvent>();
  const stack: string[] = [];
  // Each repeated attribute starts with whitespace and consumes a complete quoted value.
  const tag = /<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/y;
  const attributes = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let entryPath: string[] = [];
  let sawContainer = false;
  let items = 0;
  let fields = new Map<string, string>();
  let field = "";
  let atomLink = "";
  let position = 0;

  function append(value: string) {
    if (field && items <= maxFeedItems) fields.set(field, (fields.get(field) ?? "") + value);
  }

  function finishEntry() {
    if (items > maxFeedItems) return;
    const rss = entryPath.length === 3;
    const title = fields.get("title")?.trim();
    const postedUrl = rss ? fields.get("link")?.trim() : atomLink.trim();
    if (!title || !isAdoptionPublicationUrl(postedUrl)) return;
    const identity = fields.get(rss ? "guid" : "id")?.trim() || postedUrl;
    const postedAt = fields.get(rss ? "pubDate" : "published")?.trim() || fields.get("updated")?.trim();
    const postId = createHash("sha256").update(identity).digest("hex");
    const campaignId = rssCampaign(feed);
    events.set(postId, {
      externalId: `${campaignId}:${postId}`, campaignId, campaignSlug: feed.slug, postId, postSlug: postId,
      title, channel: "blog", lang: feed.lang, mode: "rss", status: "posted", targetUrl: null, postedUrl,
      postedAt: postedAt ? new Date(postedAt).toJSON() : null, capturedAt,
    });
  }

  while (position < xml.length) {
    if (xml[position] !== "<") {
      const next = xml.indexOf("<", position);
      const text = xml.slice(position, next === -1 ? xml.length : next);
      if (stack.length === 0 && text.trim()) throw new Error("invalid RSS or Atom XML");
      append(xmlText(text));
      position += text.length;
      continue;
    }
    const special = xml.startsWith("<![CDATA[", position) ? ["<![CDATA[", "]]>"] as const
      : xml.startsWith("<!--", position) ? ["<!--", "-->"] as const
      : xml.startsWith("<?", position) ? ["<?", "?>"] as const : null;
    if (special !== null) {
      const [open, close] = special;
      const start = position + open.length;
      const end = xml.indexOf(close, start);
      if (end === -1 || (open === "<![CDATA[" && stack.length === 0)) throw new Error("invalid RSS or Atom XML");
      if (open === "<![CDATA[") append(xml.slice(start, end));
      position = end + close.length;
      continue;
    }
    tag.lastIndex = position;
    const match = tag.exec(xml);
    if (match === null) throw new Error("invalid RSS or Atom XML");
    const [, closing, name = "", rawAttributes = "", selfClosing] = match;
    position = tag.lastIndex;
    if (!closing) {
      if (stack.length === 0) {
        if (entryPath.length !== 0) throw new Error("invalid RSS or Atom XML");
        if (name === "rss") entryPath = ["rss", "channel", "item"];
        else if (name === "feed" || name.endsWith(":feed")) entryPath = [name, name.replace(/feed$/, "entry")];
        else throw new Error("expected an RSS or Atom feed");
      }
      if (stack.length === 64) throw new Error("RSS or Atom nesting limit exceeded");
      stack.push(name);
      if (stack.length === entryPath.length - 1 && stack.every((part, index) => part === entryPath[index])) {
        sawContainer = true;
      }
      if (stack.length === entryPath.length && stack.every((part, index) => part === entryPath[index])) {
        items++;
        fields = new Map();
        atomLink = "";
      }
      if (items > 0 && items <= maxFeedItems && stack.length === entryPath.length + 1
        && entryPath.every((part, index) => part === stack[index])) {
        const prefix = entryPath[0]!.slice(0, entryPath[0]!.lastIndexOf(":") + 1);
        field = name.startsWith(prefix) ? name.slice(prefix.length) : "";
        if (field === "link" && entryPath.length === 2 && !atomLink) {
          const attrs = new Map([...rawAttributes.matchAll(attributes)].map(([, key, double, single]) =>
            [key!, xmlText(double ?? single ?? "")]));
          const rel = attrs.get("rel");
          const href = attrs.get("href")?.trim();
          if ((rel === undefined || rel === "alternate") && isAdoptionPublicationUrl(href)) atomLink = href;
        }
      }
    }
    if (closing || selfClosing) {
      if (stack[stack.length - 1] !== name || (closing && (rawAttributes || selfClosing))) {
        throw new Error("invalid RSS or Atom XML");
      }
      if (stack.length === entryPath.length + 1) field = "";
      if (stack.length === entryPath.length && stack.every((part, index) => part === entryPath[index])) finishEntry();
      stack.pop();
    }
  }
  if (!sawContainer || stack.length !== 0) throw new Error("invalid RSS or Atom XML");
  return [...events.values()];
}

export function parseBlueskyFeedPublications(value: unknown, feed: BlueskyFeed, capturedAt: string): AdoptionPublicationEvent[] {
  const entries = array(object(value)["feed"]).slice(0, feed.limit);
  const campaignId = blueskyCampaign(feed);
  const events = new Map<string, AdoptionPublicationEvent>();
  for (const entry of entries) {
    try {
      const row = object(entry);
      if (row["reason"] != null && object(row["reason"])["$type"] === "app.bsky.feed.defs#reasonRepost") continue;
      const { uri, author, record } = object(row["post"]);
      const { did, handle } = object(author);
      if (!isBlueskyHandle(handle) || (isBlueskyHandle(feed.actor) ? handle.toLowerCase() !== feed.actor.toLowerCase() : did !== feed.actor)
        || !isBlueskyPostUri(uri)) continue;
      const rkey = uri.slice(uri.lastIndexOf("/") + 1);
      if (!/^[\w.:-]{1,512}$/.test(rkey) || rkey === "." || rkey === "..") continue;
      const { text, createdAt, langs, reply } = object(record);
      if (reply != null) continue;
      events.set(uri, {
        externalId: uri, campaignId, campaignSlug: feed.actor, postId: uri, postSlug: rkey,
        title: plainText(text) ?? feed.label, channel: "bluesky",
        lang: Array.isArray(langs) && typeof langs[0] === "string" ? langs[0] : "und",
        mode: "bluesky_feed", status: "posted", targetUrl: null,
        postedUrl: `https://bsky.app/profile/${handle}/post/${rkey}`, postedAt: timestamp(createdAt), capturedAt,
      });
    } catch {
      // Skip malformed entries while processing the remaining author posts.
    }
  }
  return [...events.values()];
}

async function readFeed(fetcher: typeof fetch, url: string): Promise<string> {
  const signal = AbortSignal.timeout(timeoutMs);
  const response = await fetcher(url, { redirect: "error", signal });
  if (!response.ok || Number(response.headers.get("content-length")) > maxFeedBytes) {
    await response.body?.cancel();
    throw new Error(response.ok ? "feed response exceeds 2 MiB" : `feed returned HTTP ${response.status}`);
  }
  if (!response.body) throw new Error("feed returned an empty body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks: string[] = [];
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxFeedBytes) throw new Error("feed response exceeds 2 MiB");
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } finally {
    await reader.cancel();
  }
}

export async function syncFeedPublications(
  store: PlatformStore, configFile: string | undefined, capturedAt: string,
  env: NodeJS.ProcessEnv = process.env, fetcher: typeof fetch = fetch,
) {
  const config = await loadAdoptionFeedsConfig(configFile, env);
  if (config === null) return null;
  const observedAt = adoptionCaptureTime(capturedAt);
  const failed: { slug: string; reason: string }[] = [];
  let publications = 0;
  async function sync(campaignId: string, collect: () => Promise<AdoptionPublicationEvent[]>) {
    try {
      const events = await collect();
      store.recordPublicationEvents(events, { feedCampaignId: campaignId });
      publications += events.length;
    } catch (error) {
      failed.push({ slug: campaignId, reason: error instanceof Error ? error.message : "collection failed" });
    }
  }
  for (const feed of config.rss) {
    await sync(rssCampaign(feed), async () => parseFeedPublications(await readFeed(fetcher, feed.url), feed, observedAt));
  }
  for (const feed of config.bluesky) {
    const url = new URL("https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed");
    url.search = new URLSearchParams({ actor: feed.actor, limit: String(feed.limit), filter: "posts_no_replies" }).toString();
    await sync(blueskyCampaign(feed), async () => {
      const body = await readFeed(fetcher, url.href);
      let value: unknown;
      try {
        value = JSON.parse(body);
      } catch {
        throw new Error("invalid Bluesky feed JSON");
      }
      return parseBlueskyFeedPublications(value, feed, observedAt);
    });
  }
  return { publications, failed };
}
