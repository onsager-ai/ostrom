import { GitHubHttpError, readGitHub } from "./github-observer.ts";
import type { ProductCard } from "./product-card-types.ts";

type Version = { kind: "release"; tag: string; sha: string } | { kind: "main"; sha: string };
type Freshness = { stale: boolean; staleReason: string | null };
type Release = { tag: string; publishedAt: number };
const graceMs = 7 * 24 * 60 * 60 * 1000;
const maxReleaseRows = 30;
const maxTagObjects = 5;
const maxComparedCommits = 100;

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("invalid GitHub object");
  return value as Record<string, unknown>;
}

function sha(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{40}$/.test(value)) throw new Error("invalid GitHub commit or tag SHA");
  return value;
}

function tagPath(tag: unknown): string {
  if (typeof tag !== "string" || !tag || tag.length > 255 || tag.includes("..") || tag.includes("@{")
    || /[\s\p{Cc}~^:?*\[\\]/u.test(tag) || tag.endsWith(".") || tag.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".lock"))) {
    throw new Error("invalid GitHub release tag");
  }
  return tag.split("/").map(encodeURIComponent).join("/");
}

function fullRelease(row: Record<string, unknown>): boolean {
  if (typeof row["draft"] !== "boolean" || typeof row["prerelease"] !== "boolean") throw new Error("invalid GitHub release flags");
  return !row["draft"] && !row["prerelease"];
}

function release(row: Record<string, unknown>, now: number): Release {
  const tag = row["tag_name"];
  const publishedAt = row["published_at"];
  if (typeof tag !== "string" || typeof publishedAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(publishedAt)) {
    throw new Error("invalid GitHub release");
  }
  const time = Date.parse(publishedAt);
  if (!Number.isFinite(time) || time > now) throw new Error("invalid GitHub publication time");
  return { tag, publishedAt: time };
}

type RepoReader = (path: string) => Promise<unknown>;

async function refObject(read: RepoReader, ref: string, encodedRef = ref) {
  const result = object(await read(`git/ref/${encodedRef}`));
  if (result["ref"] !== `refs/${ref}`) throw new Error("GitHub ref did not match");
  return object(result["object"]);
}

async function releaseCommit(read: RepoReader, tag: string): Promise<string> {
  let target = await refObject(read, `tags/${tag}`, `tags/${tagPath(tag)}`);
  for (let depth = 0; target["type"] === "tag" && depth < maxTagObjects; depth++) {
    const tagSha = sha(target["sha"]);
    const tagged = object(await read(`git/tags/${tagSha}`));
    if (tagged["sha"] !== tagSha) throw new Error("GitHub tag object did not match");
    target = object(tagged["object"]);
  }
  if (target["type"] !== "commit") throw new Error("GitHub tag does not resolve to a commit");
  return sha(target["sha"]);
}

async function latestRelease(read: RepoReader, now: number): Promise<Release | null> {
  let result: unknown;
  try {
    result = await read("releases/latest");
  } catch (error) {
    if (error instanceof GitHubHttpError && error.status === 404) return null;
    throw error;
  }
  const row = object(result);
  if (!fullRelease(row)) throw new Error("latest GitHub release is not a full release");
  return release(row, now);
}

async function isNewer(read: RepoReader, reviewed: string, candidate: string): Promise<boolean> {
  if (reviewed === candidate) return false;
  const comparison = object(await read(`compare/${reviewed}...${candidate}?per_page=1`));
  const status = comparison["status"];
  if (status === "behind" || status === "diverged") return false;
  if (status === "ahead" && object(comparison["merge_base_commit"])["sha"] === reviewed) return true;
  throw new Error("unknown GitHub commit ancestry");
}

async function firstNewerPublication(read: RepoReader, reviewed: string, latest: Release, now: number): Promise<number> {
  // GitHub's latest release can be selected independently of publication order.
  // Only a complete bounded listing can establish which newer release shipped first.
  const rows = await read(`releases?per_page=${maxReleaseRows + 1}`);
  if (!Array.isArray(rows) || rows.length > maxReleaseRows) throw new Error("GitHub release history is incomplete");
  const releases = rows.map(object).filter(fullRelease).map((row) => release(row, now));
  if (!releases.some(({ tag, publishedAt }) => tag === latest.tag && publishedAt === latest.publishedAt)) {
    throw new Error("latest GitHub release is missing from history");
  }
  const earlier = releases.filter(({ publishedAt }) => publishedAt < latest.publishedAt)
    .sort((a, b) => a.publishedAt - b.publishedAt);
  for (const entry of earlier) {
    const candidate = await releaseCommit(read, entry.tag);
    if (await isNewer(read, reviewed, candidate)) return entry.publishedAt;
  }
  return latest.publishedAt;
}

async function firstMainSuccessor(read: RepoReader, reviewed: string, main: string): Promise<string> {
  const comparison = object(await read(`compare/${reviewed}...${main}?per_page=${maxComparedCommits}`));
  const commits = comparison["commits"];
  if (comparison["status"] !== "ahead" || comparison["behind_by"] !== 0
    || object(comparison["merge_base_commit"])["sha"] !== reviewed
    || !Array.isArray(commits) || commits.length === 0 || commits.length > maxComparedCommits
    || comparison["total_commits"] !== commits.length || comparison["ahead_by"] !== commits.length) {
    throw new Error("incomplete GitHub comparison");
  }

  // Compare lists all reachable commits in the range, including merged side branches.
  const firstParents = new Map<string, string>();
  for (const entry of commits) {
    const commit = object(entry);
    const commitSha = sha(commit["sha"]);
    const parents = commit["parents"];
    if (commitSha === reviewed || firstParents.has(commitSha) || !Array.isArray(parents) || parents.length === 0) {
      throw new Error("invalid GitHub comparison commits");
    }
    firstParents.set(commitSha, sha(object(parents[0])["sha"]));
  }
  for (let child = main; ;) {
    const parent = firstParents.get(child);
    if (parent === reviewed) return child;
    if (parent === undefined) throw new Error("incomplete GitHub main first-parent history");
    firstParents.delete(child);
    child = parent;
  }
}

const current: Freshness = { stale: false, staleReason: null };
const stale = (staleReason: string): Freshness => ({ stale: true, staleReason });

export async function projectProductCard(
  card: ProductCard, now: number, github: typeof readGitHub = readGitHub,
  getMainMergeTime: (repository: string, mergeSha: string) => string | null = () => null,
) {
  const signal = AbortSignal.timeout(8_000);
  const repository = card.links.repo;
  const read: RepoReader = (path) => github(`repos/${repository}/${path}`, signal);
  let version: Version | null = null;
  let freshness: Freshness;
  try {
    if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(repository)) {
      throw new Error("invalid product repository");
    }
    const latest = await latestRelease(read, now);
    if (latest === null) {
      const main = await refObject(read, "heads/main");
      if (main["type"] !== "commit") throw new Error("invalid GitHub main ref");
      const tags = await read("tags?per_page=1");
      if (!Array.isArray(tags) || tags.length > 1) throw new Error("invalid GitHub tag listing");
      if (tags.length !== 0) return { ...card, version, ...stale("No published full release for the repository's tags.") };
      version = { kind: "main", sha: sha(main["sha"]) };
    } else {
      version = { kind: "release", tag: latest.tag, sha: await releaseCommit(read, latest.tag) };
    }
    if (card.reviewedAtRef === null) freshness = stale("The card has never been reviewed.");
    else if (card.reviewedAtRef === version.sha) freshness = current;
    else if (latest === null) {
      const successor = await firstMainSuccessor(read, sha(card.reviewedAtRef), version.sha);
      const mergedAt = getMainMergeTime(repository, successor);
      const landing = new Date(mergedAt ?? "");
      if (mergedAt === null || landing.toJSON() !== mergedAt || landing.getTime() > now) {
        throw new Error("invalid or missing main merge time");
      }
      freshness = now - landing.getTime() >= graceMs ? stale("A newer main commit landed at least seven days ago.") : current;
    } else if (!await isNewer(read, sha(card.reviewedAtRef), version.sha)) freshness = stale("The latest release is not a descendant of the reviewed commit.");
    else {
      const publishedAt = await firstNewerPublication(read, card.reviewedAtRef, latest, now);
      freshness = now - publishedAt >= graceMs ? stale("A newer release was published at least seven days ago.") : current;
    }
  } catch {
    freshness = stale(version === null ? "The effective GitHub version could not be verified."
      : version.kind === "main" ? "The landing time for the first newer main commit is unknown."
        : "The first newer release or its publication time could not be verified.");
  }
  return { ...card, version, ...freshness };
}
