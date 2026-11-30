import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { isTrackedRepository } from "./config.ts";
import type { PlatformStore } from "./store.ts";
import type { GitHubMergedPrInput, GitHubPrObservation } from "./types.ts";

const exec = promisify(execFile);
type ReadGitHub = (path: string) => Promise<unknown>;

async function readGitHub(path: string): Promise<unknown> {
  const args = ["api", "--hostname", "github.com", "-H", "X-GitHub-Api-Version: 2022-11-28", "--method", "GET", path];
  const { stdout } = await exec("gh", args, {
    timeout: 5_000, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_DEBUG: "" },
  });
  return JSON.parse(stdout) as unknown;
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
  for (const { repository, number, isDraft } of store.listGitHubPrTargets()) {
    if (signal?.aborted) return;
    let head: Awaited<ReturnType<typeof readPrHead>> | undefined;
    let observation: GitHubPrObservation;
    try {
      head = await readPrHead(repository, number, read);
      if (signal?.aborted) return;
      if (head.mergedAt !== null) store.setThreadPrMergedAt("github.com", repository, number, head.mergedAt);
      observation = await readPrChecks(repository, head, read);
    } catch {
      // Child process errors include stdout and stderr and may contain credentials.
      observation = { headSha: head?.headSha ?? null, isDraft: head?.isDraft ?? isDraft,
        rollupState: "error", totalChecks: 0, failedChecks: 0 };
    }
    if (signal?.aborted) return;
    store.recordGitHubPrCheck(repository, number, observation);
  }
}

type WriteMerges = (prs: GitHubMergedPrInput[]) => void | Promise<void>;

export async function syncTrackedRepoMerges(write: WriteMerges, trackedRepos: readonly string[], sinceIso: string,
  { read = readGitHub, maxPages = 10, signal, log = console.error }:
  { read?: ReadGitHub; maxPages?: number; signal?: AbortSignal; log?: (message: string) => void } = {},
): Promise<{ reposScanned: number; mergedUpserted: number; errors: string[] }> {
  const since = Date.parse(sinceIso);
  const written = new Set<string>();
  const errors: string[] = [];
  let reposScanned = 0;
  for (const repo of trackedRepos) {
    if (signal?.aborted) break;
    reposScanned++;
    try {
      const path = `${repositoryPath(repo)}/pulls?state=closed&sort=updated&direction=desc&per_page=100`;
      const merges = new Map<string, GitHubMergedPrInput>();
      for (let page = 1; page <= maxPages && !signal?.aborted; page++) {
        const result = await read(`${path}&page=${page}`);
        if (!Array.isArray(result) || result.length > 100) throw new Error("invalid GitHub pulls page");
        const batch = result.map(object);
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
          merges.set(key, { repository, number, mergedAt, headSha: nonEmptyString(head?.["sha"]), baseRef: nonEmptyString(base?.["ref"]) });
        }
        if (batch.length < 100 || batch.every((pr) => typeof pr["updated_at"] === "string" && Date.parse(pr["updated_at"]) < since)) break;
        if (page === maxPages) log(`GitHub merge sync reached the ${maxPages}-page limit for ${repo}. The lookback may be incomplete.`);
      }
      if (signal?.aborted) break;
      if (merges.size > 0) {
        await write([...merges.values()]);
        for (const key of merges.keys()) written.add(key);
      }
    } catch {
      if (signal?.aborted) break;
      // gh can include credentials in process output. Report only which repository failed.
      const message = `GitHub merge sync failed for ${repo}`;
      errors.push(message);
      log(message);
    }
  }
  return { reposScanned, mergedUpserted: written.size, errors };
}
