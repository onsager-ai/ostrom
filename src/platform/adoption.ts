import { isAdoptionRepository, validateAdoptionToken } from "./config.ts";
import type { AdoptionCapture, AdoptionDailyTraffic, AdoptionProduct, AdoptionReferrer } from "./types.ts";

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
