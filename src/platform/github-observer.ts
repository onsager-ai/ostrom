import { execFile } from "node:child_process";
import { setImmediate } from "node:timers/promises";
import { promisify } from "node:util";

import { isTrackedRepository } from "./config.ts";
import type { PlatformStore } from "./store.ts";
import type { GitHubMergedPrInput, GitHubPrObservation } from "./types.ts";

const exec = promisify(execFile);
type ReadGitHub = (path: string) => Promise<unknown>;

export class GitHubHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`GitHub API returned HTTP ${status}`);
    this.status = status;
  }
}

async function loadGitHubToken(): Promise<string> {
  const envToken = process.env["GH_TOKEN"]?.trim() || process.env["GITHUB_TOKEN"]?.trim();
  if (envToken) return envToken;
  const { stdout } = await exec("gh", ["auth", "token", "--hostname", "github.com"], {
    timeout: 5_000, maxBuffer: 16 * 1024,
    env: { ...process.env, GH_TOKEN: undefined, GITHUB_TOKEN: undefined, GH_PROMPT_DISABLED: "1", GH_DEBUG: "" },
  });
  return stdout;
}

export function createGitHubReader({
  fetcher = fetch, getToken = loadGitHubToken, maxCacheEntries = 512,
  now = Date.now, failureCooldownMs = 5 * 60_000,
}: {
  fetcher?: typeof fetch;
  getToken?: () => string | Promise<string>;
  maxCacheEntries?: number;
  now?: () => number;
  failureCooldownMs?: number;
} = {}) {
  if (!Number.isSafeInteger(maxCacheEntries) || maxCacheEntries < 0) throw new RangeError("invalid GitHub cache size");
  const cache = new Map<string, { etag: string; body: unknown }>();
  let tokenPromise: Promise<string> | undefined;
  let failedUntilMs: number | undefined;

  async function loadToken(): Promise<string> {
    try {
      const token = (await getToken()).trim();
      if (token) return token;
    } catch {
      // Credential lookup errors can include subprocess output.
    }
    throw new Error("GitHub authentication token unavailable");
  }

  function getAuth(): Promise<string> {
    if (tokenPromise) return tokenPromise;
    if (failedUntilMs !== undefined && now() < failedUntilMs) {
      throw new Error("GitHub authentication token unavailable");
    }
    failedUntilMs = undefined;
    tokenPromise = loadToken().catch((error: unknown) => {
      failedUntilMs = now() + failureCooldownMs;
      tokenPromise = undefined;
      throw error;
    });
    return tokenPromise;
  }

  async function request(path: string, auth: Promise<string>, signal: AbortSignal | undefined, cacheResponse: boolean) {
    const token = await auth;
    const cached = cacheResponse && tokenPromise === auth ? cache.get(path) : undefined;
    const timeout = AbortSignal.timeout(5_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      requestSignal.throwIfAborted();
      const response = await fetcher(`https://api.github.com/${path}`, {
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "ostrom-platform",
          Authorization: `Bearer ${token}`,
          ...(cached ? { "If-None-Match": cached.etag } : {}),
        },
        signal: requestSignal,
        redirect: "manual",
      });
      return { response, cached };
    } catch {
      throw new Error("GitHub API request failed");
    }
  }

  return async function read(path: string, signal?: AbortSignal, { cacheResponse = true } = {}): Promise<unknown> {
    const endpoint = path.replace(/^\/+/, "");
    if (!endpoint || path.startsWith("//") || /^[a-z][a-z\d+.-]*:/i.test(endpoint) || /[\s\\#]/.test(endpoint)) {
      throw new Error("invalid GitHub API path");
    }
    if (signal?.aborted) throw new Error("GitHub API request failed");

    let auth = getAuth();
    let { response, cached } = await request(endpoint, auth, signal, cacheResponse);
    if (response.status === 401) {
      await response.body?.cancel().catch(() => {});
      if (signal?.aborted) throw new Error("GitHub API request failed");
      if (tokenPromise === auth) {
        // Cached representations belong to the credential that fetched them.
        cache.clear();
        tokenPromise = undefined;
      }
      auth = getAuth();
      ({ response, cached } = await request(endpoint, auth, signal, cacheResponse));
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 304 && cached) {
        if (tokenPromise === auth && cache.get(endpoint) === cached) {
          cache.delete(endpoint);
          cache.set(endpoint, cached);
        }
        return cached.body;
      }
      throw new GitHubHttpError(response.status);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new Error("invalid GitHub API response");
    }
    if (cacheResponse && response.status === 200 && tokenPromise === auth) {
      const etag = response.headers.get("etag");
      cache.delete(endpoint);
      if (etag) {
        cache.set(endpoint, { etag, body });
        if (cache.size > maxCacheEntries) {
          const oldest = cache.keys().next();
          if (!oldest.done) cache.delete(oldest.value);
        }
      }
    }
    return body;
  };
}

export const readGitHub = createGitHubReader();

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("invalid GitHub response");
  return value as Record<string, unknown>;
}

async function pages(read: ReadGitHub, path: string, field: string): Promise<unknown[]> {
  const rows: unknown[] = [];
  for (let page = 1; page <= 5; page++) {
    const result = object(await read(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`));
    const batch = result[field];
    if (!Array.isArray(batch) || batch.length > 100) throw new Error("invalid GitHub page");
    rows.push(...batch);
    const total = result["total_count"];
    if (typeof total === "number" ? total === rows.length : batch.length < 100) return rows;
    if (batch.length === 0) break;
  }
  throw new Error("GitHub page limit");
}

const passing = new Set(["success", "neutral", "skipped"]);
const failing = new Set(["failure", "error", "cancelled", "timed_out", "action_required", "startup_failure", "stale"]);

function repositoryPath(repository: string): string {
  if (!isTrackedRepository(repository) || repository.split("/").some((part) => part === "." || part === "..")) {
    throw new Error("invalid GitHub PR repository");
  }
  return `repos/${repository}`;
}

async function readPrHead(repository: string, number: number, read: ReadGitHub) {
  if (!Number.isSafeInteger(number) || number < 1) throw new Error("invalid GitHub PR");
  const base = repositoryPath(repository);
  const pr = object(await read(`${base}/pulls/${number}`));
  const headSha = object(pr["head"])["sha"];
  if (typeof headSha !== "string" || !/^[a-f\d]{40}$/i.test(headSha)) throw new Error("invalid GitHub head");
  const isDraft = pr["draft"] === true;
  const state = pr["state"];
  if (state !== "open" && state !== "closed") throw new Error("invalid GitHub PR state");
  const mergedAt = nonEmptyString(pr["merged_at"]);
  return { headSha, isDraft, state, merged: pr["merged"] === true || mergedAt !== null, mergedAt };
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

async function readPrChecks(repository: string, { headSha, isDraft, state, merged }: Awaited<ReturnType<typeof readPrHead>>,
  read: ReadGitHub): Promise<GitHubPrObservation> {
  if (state === "closed" && !merged) return { headSha, isDraft, rollupState: "closed", totalChecks: 0, failedChecks: 0 };
  const commit = `repos/${repository}/commits/${headSha}`;
  const checks = await pages(read, `${commit}/check-runs?filter=latest`, "check_runs");
  const statuses = await pages(read, `${commit}/status`, "statuses");
  // The combined status endpoint returns the latest status per context.
  const results = [
    ...checks.map((entry) => {
      const check = object(entry);
      return check["status"] === "completed" ? check["conclusion"] : "pending";
    }),
    ...statuses.map((entry) => object(entry)["state"]),
  ];
  const failedChecks = results.filter((state) => typeof state === "string" && failing.has(state)).length;
  // Report a pending rollup until every known check has settled.
  const pending = results.some((state) => typeof state !== "string" || (!passing.has(state) && !failing.has(state)));
  const rollupState = pending || results.length === 0 ? "pending" : failedChecks > 0 ? "failure" : "success";
  return { headSha, isDraft, rollupState, totalChecks: results.length, failedChecks, ...(merged ? { mergedChecked: true } : {}) };
}

export async function readGitHubPr(repository: string, number: number, read: ReadGitHub = readGitHub): Promise<GitHubPrObservation> {
  return readPrChecks(repository, await readPrHead(repository, number, read), read);
}

export async function pollGitHubPrs(store: PlatformStore, read: ReadGitHub = readGitHub, signal?: AbortSignal): Promise<void> {
  const readWithSignal = read === readGitHub ? (path: string) => readGitHub(path, signal) : read;
  for (const { repository, number, isDraft } of store.listGitHubPrTargets()) {
    if (signal?.aborted) return;
    let head: Awaited<ReturnType<typeof readPrHead>> | undefined;
    let observation: GitHubPrObservation;
    try {
      head = await readPrHead(repository, number, readWithSignal);
      if (signal?.aborted) return;
      if (head.mergedAt !== null) store.setThreadPrMergedAt("github.com", repository, number, head.mergedAt);
      observation = await readPrChecks(repository, head, readWithSignal);
    } catch {
      observation = { headSha: head?.headSha ?? null, isDraft: head?.isDraft ?? isDraft,
        rollupState: "error", totalChecks: 0, failedChecks: 0 };
    }
    if (signal?.aborted) return;
    store.recordGitHubPrCheck(repository, number, observation);
  }
}

type WriteMerges = (prs: GitHubMergedPrInput[]) => void | Promise<void>;

export class RepoSyncBackoff {
  readonly #baseIntervalMs: number;
  readonly #failed = new Map<string, { failures: number; nextEligibleAt: number }>();
  readonly #backfilled = new Set<string>();

  constructor(baseIntervalMs: number) {
    this.#baseIntervalMs = baseIntervalMs;
  }

  eligibleRepos(repos: readonly string[], nowMs: number): string[] {
    return repos.filter((repo) => (this.#failed.get(repo.toLowerCase())?.nextEligibleAt ?? -Infinity) <= nowMs);
  }

  lookbackDays(repo: string): number {
    return this.#backfilled.has(repo.toLowerCase()) ? 14 : 21;
  }

  recordFailure(repo: string, nowMs: number): void {
    const key = repo.toLowerCase();
    const failures = (this.#failed.get(key)?.failures ?? 0) + 1;
    const delay = Math.min(6 * 60 * 60_000, this.#baseIntervalMs * 2 ** (failures - 1));
    this.#failed.set(key, { failures, nextEligibleAt: nowMs + delay });
  }

  recordSuccess(repo: string): void {
    const key = repo.toLowerCase();
    this.#failed.delete(key);
    this.#backfilled.add(key);
  }
}

export async function syncTrackedRepoMerges(write: WriteMerges, trackedRepos: readonly string[],
  sinceIso: string | ((repo: string) => string),
  { read = readGitHub, maxPages = 10, signal, log = console.error }:
  { read?: ReadGitHub; maxPages?: number; signal?: AbortSignal; log?: (message: string) => void } = {},
): Promise<{ reposScanned: number; mergedUpserted: number; errors: string[]; failedRepos: string[]; succeededRepos: string[] }> {
  // Merge lists can contain large PR bodies. Keep only the current page in memory.
  const readPage = read === readGitHub ? (path: string) => readGitHub(path, signal, { cacheResponse: false }) : read;
  const written = new Set<string>();
  const errors: string[] = [];
  const failedRepos: string[] = [];
  const succeededRepos: string[] = [];
  let reposScanned = 0;
  for (const repo of trackedRepos) {
    await setImmediate();
    if (signal?.aborted) break;
    reposScanned++;
    try {
      const path = `${repositoryPath(repo)}/pulls?state=closed&sort=updated&direction=desc&per_page=100`;
      const since = Date.parse(typeof sinceIso === "string" ? sinceIso : sinceIso(repo));
      for (let page = 1; page <= maxPages && !signal?.aborted; page++) {
        const result = await readPage(`${path}&page=${page}`);
        if (signal?.aborted) break;
        if (!Array.isArray(result) || result.length > 100) throw new Error("invalid GitHub pulls page");
        const batch = result.map(object);
        const merges = new Map<string, GitHubMergedPrInput>();
        for (const pr of batch) {
          const mergedAt = nonEmptyString(pr["merged_at"]);
          if (mergedAt === null) continue;
          const number = pr["number"];
          if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) throw new Error("invalid GitHub PR number");
          const base = pr["base"] == null ? null : object(pr["base"]);
          const baseRepo = base?.["repo"] == null ? null : object(base["repo"]);
          const repository = nonEmptyString(baseRepo?.["full_name"]) ?? repo;
          const head = pr["head"] == null ? null : object(pr["head"]);
          const key = `${repository.toLowerCase()}#${number}`;
          if (written.has(key) || merges.has(key)) continue;
          merges.set(key, { repository, number, mergedAt, headSha: nonEmptyString(head?.["sha"]),
            baseRef: nonEmptyString(base?.["ref"]), mergeSha: nonEmptyString(pr["merge_commit_sha"]), title: nonEmptyString(pr["title"]) });
        }
        if (merges.size > 0) {
          await write([...merges.values()]);
          for (const key of merges.keys()) written.add(key);
        }
        if (batch.length < 100 || batch.every((pr) => typeof pr["updated_at"] === "string" && Date.parse(pr["updated_at"]) < since)) break;
        if (page === maxPages) log(`GitHub merge sync reached the ${maxPages}-page limit for ${repo}. The lookback may be incomplete.`);
        else await setImmediate();
      }
      if (signal?.aborted) break;
      succeededRepos.push(repo);
    } catch {
      if (signal?.aborted) break;
      const message = `GitHub merge sync failed for ${repo}`;
      failedRepos.push(repo);
      errors.push(message);
      log(message);
    }
  }
  return { reposScanned, mergedUpserted: written.size, errors, failedRepos, succeededRepos };
}
