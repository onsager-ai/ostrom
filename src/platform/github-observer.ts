import { execFile } from "node:child_process";
import { addAbortListener } from "node:events";
import { setImmediate } from "node:timers/promises";
import { promisify } from "node:util";

import { GitHubApp, type AppConfig } from "../github/app.ts";
import { isTrackedRepository } from "./config.ts";
import type { PlatformStore } from "./store.ts";
import type { GitHubMergedPrInput, GitHubPrObservation, GitHubPrState, GitHubRepositoryIdentity } from "./types.ts";

const exec = promisify(execFile);
type ReadGitHub = (path: string) => Promise<unknown>;

export class GitHubHttpError extends Error {
  readonly status: number;
  readonly retryAt: number | null;

  constructor(status: number, retryAt: number | null = null) {
    super(`GitHub API returned HTTP ${status}`);
    this.status = status;
    this.retryAt = retryAt;
  }
}

async function loadGitHubToken(signal: AbortSignal): Promise<string> {
  const envToken = process.env["GH_TOKEN"]?.trim() || process.env["GITHUB_TOKEN"]?.trim();
  if (envToken) return envToken;
  const { stdout } = await exec("gh", ["auth", "token", "--hostname", "github.com"], {
    signal, timeout: 5_000, maxBuffer: 16 * 1024,
    env: { ...process.env, GH_TOKEN: undefined, GITHUB_TOKEN: undefined, GH_PROMPT_DISABLED: "1", GH_DEBUG: "" },
  });
  return stdout;
}

async function withinDeadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let listener: ReturnType<typeof addAbortListener> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      listener = addAbortListener(signal, () => reject(signal.reason));
    })]);
  } finally {
    listener?.[Symbol.dispose]();
  }
}

export function createGitHubReader({
  fetcher = fetch, getToken = loadGitHubToken, maxCacheEntries = 512,
  now = Date.now, failureCooldownMs = 5 * 60_000, invalidateToken,
}: {
  fetcher?: typeof fetch;
  getToken?: (signal: AbortSignal) => string | Promise<string>;
  maxCacheEntries?: number;
  now?: () => number;
  failureCooldownMs?: number;
  invalidateToken?: () => void;
} = {}) {
  if (!Number.isSafeInteger(maxCacheEntries) || maxCacheEntries < 0) throw new RangeError("invalid GitHub cache size");
  const cache = new Map<string, { etag: string; body: unknown }>();
  let tokenPromise: Promise<string> | undefined;
  let failedUntilMs: number | undefined;

  async function loadToken(signal: AbortSignal): Promise<string> {
    try {
      const token = (await getToken(signal)).trim();
      if (token) return token;
    } catch {
      // Credential lookup errors can include subprocess output.
    }
    throw new Error("GitHub authentication token unavailable");
  }

  function getAuth(signal: AbortSignal): Promise<string> {
    if (tokenPromise) return tokenPromise;
    if (failedUntilMs !== undefined && now() < failedUntilMs) {
      throw new Error("GitHub authentication token unavailable");
    }
    failedUntilMs = undefined;
    tokenPromise = loadToken(signal).catch((error: unknown) => {
      if (!signal.aborted) failedUntilMs = now() + failureCooldownMs;
      tokenPromise = undefined;
      throw error;
    });
    return tokenPromise;
  }

  async function request(path: string, auth: Promise<string>, requestSignal: AbortSignal, cacheResponse: boolean) {
    const token = await withinDeadline(auth, requestSignal);
    const cached = cacheResponse && tokenPromise === auth ? cache.get(path) : undefined;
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
    const timeout = AbortSignal.timeout(5_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    if (requestSignal.aborted) throw new Error("GitHub API request failed");

    let auth = getAuth(requestSignal);
    let { response, cached } = await request(endpoint, auth, requestSignal, cacheResponse);
    if (response.status === 401) {
      await response.body?.cancel().catch(() => {});
      if (requestSignal.aborted) throw new Error("GitHub API request failed");
      if (tokenPromise === auth) {
        // Cached representations belong to the credential that fetched them.
        cache.clear();
        tokenPromise = undefined;
        invalidateToken?.();
      }
      auth = getAuth(requestSignal);
      ({ response, cached } = await request(endpoint, auth, requestSignal, cacheResponse));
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
      const retryAfter = response.headers.get("retry-after");
      const resetAt = Number(response.headers.get("x-ratelimit-reset")) * 1000;
      const throttled = response.status === 429 || (response.status === 403
        && (retryAfter !== null || response.headers.get("x-ratelimit-remaining") === "0"));
      const retryAt = !throttled ? null : Math.max(now() + 60_000,
        retryAfter !== null && /^\d+$/.test(retryAfter) ? now() + Number(retryAfter) * 1000 : 0,
        Number.isSafeInteger(resetAt) && response.headers.get("x-ratelimit-remaining") === "0" ? resetAt : 0);
      throw new GitHubHttpError(response.status, Number.isSafeInteger(retryAt) ? retryAt : throttled ? now() + 60_000 : null);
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

export function createGitHubAppReader(config: AppConfig, repositories: readonly string[],
  store: Pick<PlatformStore, "pinGitHubRepositoryIdentity">, fetcher = fetch,
) {
  const readers = new Map(repositories.map((repo) => {
    const repository = repo.toLowerCase();
    const app = new GitHubApp(config, repository, (url, options) =>
      fetcher(url, { ...options, redirect: "error" }));
    async function credentials(signal: AbortSignal) {
      const { token, installationId, repositoryId } = await app.repositoryCredentials(signal);
      signal.throwIfAborted();
      const identity = { installationId, repositoryId };
      return store.pinGitHubRepositoryIdentity(repository, identity) ? { token, identity } : undefined;
    }
    let identity: GitHubRepositoryIdentity | undefined;
    const read = createGitHubReader({
      fetcher, failureCooldownMs: 2 * 60_000, getToken: async (signal) => {
        const auth = await credentials(signal);
        if (auth === undefined) throw new Error("GitHub repository identity changed");
        identity = auth.identity;
        return auth.token;
      }, invalidateToken: () => app.invalidateToken(), maxCacheEntries: 128,
    });
    return [repository, {
      identity: async (signal: AbortSignal) => (await credentials(signal))?.identity,
      read: async (path: string, signal: AbortSignal, cacheResponse: boolean) => {
        const body = await read(path, signal, { cacheResponse });
        const pulls = /^repos\/[^/]+\/[^/]+\/pulls(?:\/(\d+)|\?)/.exec(path);
        if (pulls !== null) {
          const validate = (value: unknown) => {
            const pr = object(value);
            const baseRepo = object(object(pr["base"])["repo"]);
            const name = baseRepo["full_name"];
            if (identity === undefined || baseRepo["id"] !== identity.repositoryId || typeof name !== "string"
              || name.toLowerCase() !== repository || (pulls[1] !== undefined && pr["number"] !== Number(pulls[1]))) {
              throw new Error("GitHub PR identity changed");
            }
          };
          if (Array.isArray(body)) body.forEach(validate);
          else validate(body);
        }
        return body;
      },
    }] as const;
  }));
  let rateLimitedUntil = 0;
  return {
    rateLimitedUntil: () => rateLimitedUntil,
    identity: async (repository: string, signal: AbortSignal) => readers.get(repository)?.identity(signal),
    read: async (path: string, signal: AbortSignal, cacheResponse = true): Promise<unknown> => {
      signal.throwIfAborted();
      if (Date.now() < rateLimitedUntil) throw new GitHubHttpError(429, rateLimitedUntil);
      const repository = /^repos\/([^/]+\/[^/]+)\//.exec(path)?.[1];
      const reader = repository === undefined ? undefined : readers.get(repository.toLowerCase());
      if (reader === undefined) throw new Error("GitHub repository is not configured");
      try {
        return await reader.read(path, signal, cacheResponse);
      } catch (error) {
        if (error instanceof GitHubHttpError && error.retryAt !== null) {
          rateLimitedUntil = Math.max(rateLimitedUntil, error.retryAt);
        }
        throw error;
      }
    },
  };
}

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
  const validatedState: GitHubPrState = state;
  const mergedAt = nonEmptyString(pr["merged_at"]);
  return { headSha: headSha.toLowerCase(), isDraft, state: validatedState, merged: pr["merged"] === true || mergedAt !== null, mergedAt };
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

function prState(head: Awaited<ReturnType<typeof readPrHead>>): GitHubPrState {
  return head.merged ? "merged" : head.state;
}

function prMergedAt(head: Awaited<ReturnType<typeof readPrHead>>): string | null {
  if (!head.merged) return null;
  const time = Date.parse(head.mergedAt ?? "");
  if (!Number.isFinite(time)) throw new Error("GitHub merge timestamp unavailable");
  return new Date(time).toISOString();
}

const fallbackIntervalMs = 15 * 60_000;
const retryIntervalMs = 2 * 60_000;
const maxPrsPerTick = 4;

export async function reconcileGitHubPrs(store: PlatformStore, repositories: readonly string[],
  read: (path: string, signal: AbortSignal) => Promise<unknown>, signal: AbortSignal,
  { now = Date.now, requestBudgetMs = 5_000, rateLimitedUntil = (): number => 0 } = {},
): Promise<void> {
  const configured = repositories.map((repo) => repo.toLowerCase());
  const tickAt = now();
  if (signal.aborted || rateLimitedUntil() > tickAt) return;
  const queued = store.listGitHubPrWebhookTargets(configured, tickAt, maxPrsPerTick - 1);
  const fallback = store.listGitHubPrTargets(new Date(tickAt).toISOString(), 25, {
    repositories: configured, checkedBefore: new Date(tickAt - fallbackIntervalMs).toISOString(),
    limit: maxPrsPerTick - queued.length,
  });
  for (const target of [...queued, ...fallback.map((pr) => ({ ...pr, revision: null }))]) {
    if (signal.aborted || rateLimitedUntil() > now()) break;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(requestBudgetMs)]);
    const readWithinBudget = async (path: string) => {
      deadline.throwIfAborted();
      const result = await withinDeadline(read(path, deadline), deadline);
      deadline.throwIfAborted();
      return result;
    };
    const { repository, number } = target;
    let state: GitHubPrState | null = null;
    let mergedAt: string | null = null;
    let observation: GitHubPrObservation = {
      headSha: null, isDraft: target.isDraft, rollupState: "error", totalChecks: 0, failedChecks: 0,
    };
    let retryAt: number | null = null;
    try {
      const head = await readPrHead(repository, number, readWithinBudget);
      mergedAt = prMergedAt(head);
      state = prState(head);
      observation = { ...observation, headSha: head.headSha, isDraft: head.isDraft };
      const checks = await readPrChecks(repository, head, readWithinBudget);
      if (head.merged || head.state === "closed") {
        // A merge fixes the head permanently, but its checks can still be running.
        observation = head.merged && checks.rollupState === "pending" ? { ...checks, mergedChecked: false } : checks;
      } else {
        const current = await readPrHead(repository, number, readWithinBudget);
        mergedAt = prMergedAt(current);
        state = prState(current);
        if (current.headSha === head.headSha && state === prState(head)) {
          observation = { ...checks, isDraft: current.isDraft };
        } else {
          observation = { headSha: current.headSha, isDraft: current.isDraft,
            rollupState: state === "closed" ? "closed" : "pending", totalChecks: 0, failedChecks: 0 };
          if (state !== "closed") retryAt = now() + retryIntervalMs;
        }
      }
    } catch (error) {
      if (mergedAt === null) {
        state = null;
        observation = { ...observation, headSha: null, isDraft: target.isDraft };
      }
      retryAt = Math.max(now() + retryIntervalMs, error instanceof GitHubHttpError ? error.retryAt ?? 0 : 0);
    }
    if (signal.aborted) break;
    store.recordGitHubPrReconciliation(target, observation, state, mergedAt, retryAt);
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
