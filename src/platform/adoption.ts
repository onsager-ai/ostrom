import { readFile } from "node:fs/promises";

import {
  isAdoptionRepository, isAdoptionRequestPath, isAdoptionSlug, isBlueskyActor, isBlueskyDid, isBlueskyHandle, isBlueskyPostUri, validateAdoptionToken,
} from "./config.ts";
import type { AdoptionBlueskyConfig, AdoptionVercelProject, BlueskyPostReference } from "./config.ts";
import type {
  AdoptionCapture, AdoptionDailyTraffic, AdoptionPageViewSnapshot, AdoptionPostSnapshot, AdoptionProduct, AdoptionPublishedPostCapture,
  AdoptionReferrer, AdoptionSummary,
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

function nullableCount(value: unknown): number | null {
  return isAdoptionCount(value) ? value : null;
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

function vercelPathCounts(value: unknown) {
  const counts = new Map<string, { pageviews: number | null; visitors: number | null }>();
  for (const entry of array(object(value)["data"])) {
    const { requestPath, pageviews, visitors } = object(entry);
    if (typeof requestPath !== "string") throw new Error("expected a Vercel request path");
    if (isAdoptionRequestPath(requestPath)) {
      counts.set(requestPath, { pageviews: nullableCount(pageviews), visitors: nullableCount(visitors) });
    }
  }
  return counts;
}

export async function collectVercelPageViews(
  project: AdoptionVercelProject, tokens: ReadonlyMap<string, string>, capturedAt: string, fetcher: typeof fetch = fetch,
): Promise<AdoptionPageViewSnapshot[]> {
  capturedAt = adoptionCaptureTime(capturedAt);
  const snapshotDate = capturedAt.slice(0, 10);
  const windowDay = offsetDay(snapshotDate, -1);
  const window7dStart = offsetDay(snapshotDate, -7);
  const snapshot = { platform: "vercel" as const, projectSlug: project.slug, projectName: project.name,
    snapshotDate, capturedAt, windowDay, window7dStart, window7dEnd: windowDay };
  const token = tokens.get(project.slug) ?? (project.teamId === null ? undefined : tokens.get(project.teamId))
    ?? tokens.get("default") ?? tokens.get("token");
  if (token === undefined) {
    const paths = project.trackedPaths.length ? project.trackedPaths : [project.pathPrefixes[0] ?? "/"];
    return paths.map((requestPath) => ({ ...snapshot, requestPath,
      pageviewsDay: null, visitorsDay: null, pageviews7d: null, visitors7d: null }));
  }

  const query = (start: string, window: string) => {
    const params = new URLSearchParams({ projectId: project.projectId, since: `${start}T00:00:00.000Z`,
      until: `${snapshotDate}T00:00:00.000Z`, by: "requestPath", limit: "100" });
    if (project.teamId !== null) params.set("teamId", project.teamId);
    return read(fetcher, `https://api.vercel.com/v1/query/web-analytics/visits/aggregate?${params}`,
      `Vercel Web Analytics ${window}`, vercelPathCounts, { Authorization: `Bearer ${token}`, Accept: "application/json" });
  };
  const [daily, weekly] = await Promise.all([query(windowDay, "1d"), query(window7dStart, "7d")]);
  const paths = new Set(project.trackedPaths);
  for (const path of [...daily.keys(), ...weekly.keys()]) {
    if (!project.pathPrefixes.length || project.pathPrefixes.some((prefix) => path.startsWith(prefix))) paths.add(path);
  }
  return [...paths].map((requestPath) => ({ ...snapshot, requestPath,
    pageviewsDay: daily.get(requestPath)?.pageviews ?? null, visitorsDay: daily.get(requestPath)?.visitors ?? null,
    pageviews7d: weekly.get(requestPath)?.pageviews ?? null, visitors7d: weekly.get(requestPath)?.visitors ?? null }));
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

function publicTimestamp(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    return adoptionCaptureTime(value);
  } catch {
    return null;
  }
}

function webPostUri(value: unknown, didByHandle: ReadonlyMap<string, string>): string | undefined {
  if (isBlueskyPostUri(value)) return value;
  const url = typeof value === "string" ? URL.parse(value) : null;
  if (url?.origin !== "https://bsky.app" || url.username || url.password) return undefined;
  const match = /^\/profile\/([^/]+)\/post\/([^/]+)$/.exec(url.pathname);
  if (match === null) return undefined;
  try {
    const actor = decodeURIComponent(match[1]!);
    const rkey = decodeURIComponent(match[2]!);
    const uri = `at://${didByHandle.get(actor.toLowerCase()) ?? actor}/app.bsky.feed.post/${rkey}`;
    if (isBlueskyActor(actor) && isBlueskyPostUri(uri)) return uri;
  } catch {
    // Invalid URL encoding cannot produce a post URI.
  }
  return undefined;
}

function reference(uri: string, row: Record<string, unknown>): BlueskyPostReference {
  const label = plainText(row["label"]) ?? plainText(row["item"]) ?? plainText(row["item_id"]) ?? plainText(row["itemId"]);
  const productSlug = row["productSlug"] ?? row["product_slug"];
  return { uri, ...(label === undefined ? {} : { label }), ...(isAdoptionSlug(productSlug) ? { productSlug } : {}) };
}

export async function collectPublishedPosts(
  config: AdoptionBlueskyConfig, capturedAt: string, fetcher: typeof fetch = fetch,
): Promise<AdoptionPublishedPostCapture & { errors: string[] }> {
  capturedAt = adoptionCaptureTime(capturedAt);
  const snapshot = { platform: "bluesky" as const, snapshotDate: capturedAt.slice(0, 10), capturedAt };
  const errors: string[] = [];
  const profiles: AdoptionPublishedPostCapture["profiles"] = [];
  const posts: AdoptionPostSnapshot[] = [];
  const references = new Map<string, BlueskyPostReference>();
  const didByActor = new Map<string, string>();
  const didByHandle = new Map<string, string>();
  const canonicalUri = (uri: string) => {
    const match = /^at:\/\/([^/]+)(\/app\.bsky\.feed\.post\/[^/]+)$/.exec(uri);
    const did = match && didByHandle.get(match[1]!.toLowerCase());
    return did ? `at://${did}${match[2]}` : uri;
  };
  const uriKey = (uri: string) => uri.replace(/^at:\/\/([^/]+)/, (_match, authority: string) => `at://${authority.toLowerCase()}`);
  const add = (post: BlueskyPostReference) => {
    if (!references.has(post.uri)) references.set(post.uri, post);
  };
  const bluesky = <T>(method: string, params: URLSearchParams, label: string, parse: (value: unknown) => T) =>
    read(fetcher, `https://public.api.bsky.app/xrpc/${method}?${params}`, label, parse);

  for (const post of config.uris) add(post);
  for (const { actor, label } of config.actors) {
    try {
      const profile = await bluesky("app.bsky.actor.getProfile", new URLSearchParams({ actor }), "Bluesky getProfile", object);
      const handle = isBlueskyHandle(profile["handle"]) ? profile["handle"] : null;
      const did = isBlueskyDid(profile["did"]) ? profile["did"] : isBlueskyDid(actor) ? actor : null;
      if (did !== null) {
        didByActor.set(actor, did);
        if (handle !== null) didByHandle.set(handle.toLowerCase(), did);
        if (isBlueskyHandle(actor)) didByHandle.set(actor.toLowerCase(), did);
      }
      profiles.push({ ...snapshot, actor, handle, label: label ?? null,
        followersCount: nullableCount(profile["followersCount"]), postsCount: nullableCount(profile["postsCount"]) });
    } catch (error) {
      errors.push(`${actor}: ${(error as Error).message}`);
    }
  }
  for (const [index, file] of config.kirznerCampaignFiles.entries()) {
    try {
      const records = array(object(JSON.parse(await readFile(file, "utf8")))["records"]).map(object);
      for (const row of records) {
        const uri = [row["uri"], row["post_uri"], row["reference"], row["url"], row["native_id"]].find(isBlueskyPostUri);
        if (uri !== undefined) add(reference(uri, row));
      }
    } catch {
      errors.push(`Kirzner campaign file ${index + 1} could not be read as campaign status JSON`);
    }
  }
  for (const [index, url] of config.kirznerPublishStatusUrls.entries()) {
    try {
      const items = await read(fetcher, url, `Kirzner publish status URL ${index + 1}`, (value) => array(object(value)["items"]).map(object));
      for (const row of items) {
        if (row["state"] !== "confirmed_public" || row["platform"] !== "bluesky") continue;
        const uri = webPostUri(row["public_url"], didByHandle);
        if (uri !== undefined) add(reference(uri, row));
      }
    } catch (error) {
      errors.push((error as Error).message);
    }
  }
  for (const { actor, discoverAuthorFeed } of config.actors) {
    if (!discoverAuthorFeed) continue;
    try {
      const params = new URLSearchParams({ actor, filter: "posts_no_replies", limit: "50" });
      const feed = await bluesky("app.bsky.feed.getAuthorFeed", params, "Bluesky getAuthorFeed",
        (value) => array(object(value)["feed"]).map((entry) => object(object(entry)["post"])));
      const did = didByActor.get(actor) ?? (isBlueskyDid(actor) ? actor : null);
      for (const post of feed) {
        const uri = post["uri"];
        if (!isBlueskyPostUri(uri)) continue;
        const authority = uri.split("/")[2]!;
        const author = post["author"] == null ? {} : object(post["author"]);
        const handle = author["handle"] ?? authority;
        if (did !== null ? (author["did"] ?? authority) === did
          : typeof handle === "string" && handle.toLowerCase() === actor.toLowerCase()) add({ uri });
      }
    } catch (error) {
      errors.push(`${actor}: ${(error as Error).message}`);
    }
  }

  const canonicalReferences = new Map<string, BlueskyPostReference>();
  for (const post of references.values()) {
    const uri = canonicalUri(post.uri);
    if (!canonicalReferences.has(uri)) canonicalReferences.set(uri, { ...post, uri });
  }
  const requested = [...canonicalReferences.values()];
  for (let start = 0; start < requested.length; start += 25) {
    const batch = requested.slice(start, start + 25);
    try {
      const params = new URLSearchParams();
      for (const { uri } of batch) params.append("uris", uri);
      const returned = await bluesky("app.bsky.feed.getPosts", params, `Bluesky getPosts batch ${start / 25 + 1}`,
        (value) => array(object(value)["posts"]).map(object));
      const byUri = new Map<string, Record<string, unknown>>();
      for (const post of returned) {
        const postUri = post["uri"];
        if (typeof postUri !== "string") continue;
        byUri.set(uriKey(postUri), post);
        const author = post["author"] == null ? {} : object(post["author"]);
        const authorHandle = author["handle"];
        const rkey = postUri.split("/").at(-1);
        if (isBlueskyHandle(authorHandle) && rkey) {
          byUri.set(uriKey(`at://${authorHandle}/app.bsky.feed.post/${rkey}`), post);
        }
      }
      const rows = batch.map(({ uri, label, productSlug }) => {
        const post = byUri.get(uriKey(uri));
        const responseUri = typeof post?.["uri"] === "string" ? canonicalUri(post["uri"]) : uri;
        const record = post?.["record"] == null ? {} : object(post["record"]);
        const author = post?.["author"] == null ? {} : object(post["author"]);
        const authority = uri.split("/")[2];
        const actor = isBlueskyDid(author["did"]) ? author["did"] : isBlueskyActor(authority) ? authority : null;
        const handle = isBlueskyHandle(author["handle"]) ? author["handle"] : null;
        const excerpt = plainText(record["text"]);
        return {
          ...snapshot, uri: responseUri, actor, handle, label: label ?? null, productSlug: productSlug ?? null,
          postText: excerpt === undefined ? null : Array.from(excerpt).slice(0, 120).join("").trimEnd(),
          publishedAt: publicTimestamp(record["createdAt"]),
          likeCount: nullableCount(post?.["likeCount"]), repostCount: nullableCount(post?.["repostCount"]),
          replyCount: nullableCount(post?.["replyCount"]), quoteCount: nullableCount(post?.["quoteCount"]), viewsCount: null,
        };
      });
      for (const row of rows) {
        const existing = posts.find((post) => post.uri === row.uri);
        if (existing) {
          existing.label ??= row.label;
          existing.productSlug ??= row.productSlug;
        } else {
          posts.push(row);
        }
      }
    } catch (error) {
      errors.push((error as Error).message);
    }
  }
  return { profiles, posts, errors };
}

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
