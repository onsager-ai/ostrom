import assert from "node:assert/strict";
import { test } from "node:test";

import { createGitHubReader, pollGitHubPrs, readGitHubPr, RepoSyncBackoff, syncTrackedRepoMerges } from "./github-observer.ts";
import { evaluatePolicyAndHealth } from "./policy-observer.ts";
import { PlatformStore } from "./store.ts";

const now = "2026-11-27T13:00:00.000Z";
const sha = "a".repeat(40);

test("GitHub reader shares one token lookup across concurrent and later requests", async (t) => {
  const getToken = t.mock.fn(async () => " token ");
  const fetcher = t.mock.fn<typeof fetch>(async (url, init) => {
    assert.match(String(url), /^https:\/\/api\.github\.com\/repos\/org\/repo\/pulls\/[123]$/);
    assert.deepEqual(init?.headers, {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "ostrom-platform",
      Authorization: "Bearer token",
    });
    assert.equal(init?.redirect, "manual");
    assert(init?.signal instanceof AbortSignal);
    return Response.json({});
  });
  const read = createGitHubReader({ getToken, fetcher });
  await Promise.all([read("repos/org/repo/pulls/1"), read("/repos/org/repo/pulls/2")]);
  await read("repos/org/repo/pulls/3");
  assert.equal(getToken.mock.callCount(), 1);
  assert.equal(fetcher.mock.callCount(), 3);
});

test("GitHub reader sends the cached ETag and returns the decoded body on 304", async () => {
  const path = "repos/org/repo/pulls/1";
  const body = { state: "open" };
  const etags: (string | null)[] = [];
  const read = createGitHubReader({
    getToken: () => "token",
    fetcher: async (_url, init) => {
      const etag = new Headers(init?.headers).get("If-None-Match");
      etags.push(etag);
      return etag ? new Response(null, { status: 304 }) : Response.json(body, { headers: { ETag: '"pr-1"' } });
    },
  });
  const original = await read(path);
  assert.deepEqual(original, body);
  assert.equal(await read(path), original);
  assert.deepEqual(etags, [null, '"pr-1"']);
});

test("GitHub reader shares a refresh for concurrent 401s and retries each request once", async (t) => {
  const getToken = t.mock.fn(() => "expired");
  getToken.mock.mockImplementationOnce(() => "refreshed", 1);
  const headers: (string | null)[] = [];
  const read = createGitHubReader({
    getToken,
    fetcher: async (url, init) => {
      const authorization = new Headers(init?.headers).get("Authorization");
      headers.push(authorization);
      if (String(url).endsWith("/1") && authorization === "Bearer refreshed") return Response.json({ state: "open" });
      return new Response("Unauthorized", { status: 401 });
    },
  });
  const first = read("repos/org/repo/pulls/1");
  const second = assert.rejects(read("repos/org/repo/pulls/2"), { message: "GitHub API returned HTTP 401" });
  await Promise.all([first, second]);
  assert.deepEqual(await first, { state: "open" });
  assert.equal(getToken.mock.callCount(), 2);
  assert.deepEqual(headers, ["Bearer expired", "Bearer expired", "Bearer refreshed", "Bearer refreshed"]);
});

for (const refresh of [false, true]) {
  test(`GitHub reader backs off and recovers from a failed ${refresh ? "401 refresh" : "initial token lookup"}`, async (t) => {
    let clock = 0;
    const failureCooldownMs = 100;
    const getToken = t.mock.fn(async () => "valid");
    if (refresh) getToken.mock.mockImplementationOnce(async () => "expired", 0);
    getToken.mock.mockImplementationOnce(async () => { throw new Error("lookup timed out"); }, refresh ? 1 : 0);
    const fetcher = t.mock.fn<typeof fetch>(async (_url, init) => {
      if (new Headers(init?.headers).get("Authorization") === "Bearer expired") {
        return new Response(null, { status: 401 });
      }
      return Response.json({ state: "open" });
    });
    const read = createGitHubReader({ getToken, fetcher, now: () => clock, failureCooldownMs });
    const first = "repos/org/repo/pulls/1";
    const second = "repos/org/repo/pulls/2";
    const error = { message: "GitHub authentication token unavailable" };
    await Promise.all([assert.rejects(read(first), error), assert.rejects(read(second), error)]);
    const callsAfterFailure = refresh ? 2 : 1;
    assert.equal(getToken.mock.callCount(), callsAfterFailure);

    clock = failureCooldownMs - 1;
    await assert.rejects(read(first), error);
    assert.equal(getToken.mock.callCount(), callsAfterFailure);
    assert.equal(fetcher.mock.callCount(), refresh ? 2 : 0);

    clock = failureCooldownMs;
    assert.deepEqual(await Promise.all([read(first), read(second)]), [{ state: "open" }, { state: "open" }]);
    assert.equal(getToken.mock.callCount(), callsAfterFailure + 1);
  });
}

for (const status of [200, 304]) {
  test(`GitHub reader keeps recently accessed paths after a ${status} response`, async () => {
    const requests: [string, string | null][] = [];
    const read = createGitHubReader({
      getToken: () => "token",
      maxCacheEntries: 2,
      fetcher: async (url, init) => {
        const path = new URL(String(url)).pathname;
        const etag = new Headers(init?.headers).get("If-None-Match");
        requests.push([path, etag]);
        if (etag && status === 304) return new Response(null, { status });
        return Response.json({}, { headers: { ETag: '"tag"' } });
      },
    });
    await read("first");
    await read("second");
    await read("first");
    await read("third");
    await read("first");
    await read("second");
    assert.deepEqual(requests, [
      ["/first", null], ["/second", null], ["/first", '"tag"'], ["/third", null], ["/first", '"tag"'], ["/second", null],
    ]);
  });
}

test("GitHub reader sanitizes token lookup, fetch, HTTP and JSON errors", async (t) => {
  const token = "sensitive-token";
  const fetcher = t.mock.fn<typeof fetch>(async () => { throw new Error(token); });
  const read = createGitHubReader({ getToken: () => token, fetcher });
  const path = "repos/org/repo/pulls/1";
  const missing = createGitHubReader({ fetcher, getToken: () => { throw new Error(token); } });
  await assert.rejects(missing(path), { message: "GitHub authentication token unavailable" });
  await assert.rejects(read(path), { message: "GitHub API request failed" });
  const forbidden = new Response(token, { status: 403 });
  fetcher.mock.mockImplementationOnce(async () => forbidden);
  await assert.rejects(read(path), { message: "GitHub API returned HTTP 403" });
  assert.equal(forbidden.bodyUsed, true);
  fetcher.mock.mockImplementationOnce(async () => new Response(token));
  await assert.rejects(read(path), { message: "invalid GitHub API response" });
});

test("GitHub reader rejects unsafe paths and never follows redirects", async (t) => {
  const getToken = t.mock.fn(() => "token");
  const fetcher = t.mock.fn<typeof fetch>(async () => new Response(null, {
    status: 301, headers: { Location: "https://example.com/elsewhere" },
  }));
  const read = createGitHubReader({ getToken, fetcher });
  for (const path of ["", "/", "https://example.com/elsewhere", "http://api.github.com/repos", "//example.com/repos",
    "\\example.com/repos", "repos/org/repo#fragment", "/\nrepos/org/repo"]) {
    await assert.rejects(read(path), { message: "invalid GitHub API path" });
  }
  assert.equal(getToken.mock.callCount(), 0);
  assert.equal(fetcher.mock.callCount(), 0);
  await assert.rejects(read("repos/org/repo"), { message: "GitHub API returned HTTP 301" });
  assert.equal(fetcher.mock.callCount(), 1);
});

test("GitHub reader forwards caller cancellation without exposing the abort reason", async () => {
  const controller = new AbortController();
  let requestSignal: AbortSignal | null | undefined;
  const read = createGitHubReader({
    getToken: () => "token",
    fetcher: async (_url, init) => {
      requestSignal = init?.signal;
      controller.abort("private abort reason");
      requestSignal?.throwIfAborted();
      return Response.json({});
    },
  });
  await assert.rejects(read("repos/org/repo/pulls/1", controller.signal), { message: "GitHub API request failed" });
  assert.equal(requestSignal?.aborted, true);
});

test("PR CI reads the exact head, counts the latest checks and statuses, and waits for completion", async () => {
  const paths: string[] = [];
  const observation = await readGitHubPr("org/repo", 42, async (path) => {
    paths.push(path);
    if (path.endsWith("/pulls/42")) return { state: "open", draft: true, head: { sha } };
    if (path.includes("/check-runs")) return { total_count: 2, check_runs: [
      { status: "completed", conclusion: "timed_out" },
      { status: "completed", conclusion: "neutral" },
    ] };
    return { statuses: [{ state: "pending" }, { state: "error" }] };
  });
  assert.deepEqual(observation, { headSha: sha, isDraft: true, rollupState: "pending", totalChecks: 4, failedChecks: 2 });
  assert.deepEqual(paths, [
    "repos/org/repo/pulls/42",
    `repos/org/repo/commits/${sha}/check-runs?filter=latest&per_page=100&page=1`,
    `repos/org/repo/commits/${sha}/status?per_page=100&page=1`,
  ]);
  assert.deepEqual(await readGitHubPr("org/repo", 42, async (path) => {
    assert.equal(path, "repos/org/repo/pulls/42");
    return { state: "closed", merged: false, merged_at: null, head: { sha } };
  }), { headSha: sha, isDraft: false, rollupState: "closed", totalChecks: 0, failedChecks: 0 });
  await assert.rejects(readGitHubPr("org/..", 42, async () => assert.fail("unsafe route")), /invalid GitHub PR/);
});

test("observes the final merged head once and suppresses CI alerts for merged PRs", async (t) => {
  let clock = "2026-11-26T07:00:00.000Z";
  const store = PlatformStore.open(":memory:", { now: () => clock });
  t.after(() => store.close());
  const repository = "org/repo";
  const hostId = "east";
  const threadId = "thread";
  const number = 42;
  store.reconcileT3Host({ hostId, label: "East", mcpUrl: "https://t3.example/mcp", originNamespace: null,
    connectionState: "connected" }, [{ threadId, runs: [],
    agent: { id: "worker", label: "Worker", role: "worker", connectorKind: "t3", hostId, externalRef: threadId, status: "idle" },
    prs: [{ hostId, threadId, prHost: "github.com", repository, number, url: "", source: "watch",
      state: "merged", watching: true, title: null, headBranch: null, baseBranch: null, isDraft: false }],
  }], { observedAt: now });
  store.recordT3PrWake({ hostId, threadId: "stale-watch", prHost: "github.com", repository, number,
    outcome: "check", summary: "Checking", occurredAt: now, watchEnded: false });
  const failure = { headSha: sha, isDraft: false, rollupState: "failure", totalChecks: 1, failedChecks: 1 } as const;
  store.recordGitHubPrCheck(repository, number, failure);
  clock = now;
  assert.deepEqual(evaluatePolicyAndHealth(store, { now }).events, []);

  const finalSha = "b".repeat(40);
  const mergedAt = "2026-11-26T08:00:00.000Z";
  const paths: string[] = [];
  await pollGitHubPrs(store, async (path) => {
    paths.push(path);
    if (path.endsWith("/pulls/42")) return { state: "closed", merged_at: mergedAt, head: { sha: finalSha } };
    if (path.includes("/check-runs")) return { check_runs: [] };
    return { statuses: [{ state: "failure" }] };
  });
  assert.deepEqual(paths, [
    "repos/org/repo/pulls/42",
    `repos/org/repo/commits/${finalSha}/check-runs?filter=latest&per_page=100&page=1`,
    `repos/org/repo/commits/${finalSha}/status?per_page=100&page=1`,
  ]);
  const final = store.listGitHubPrChecks()[0]!;
  assert(store.listT3ThreadPrs().every((pr) => pr.mergedAt === mergedAt));
  assert.equal(final.mergedCheckedAt, now);
  assert.equal(final.rollupState, "failure");
  assert.equal(final.consecutiveFailures, 2);
  assert.deepEqual(evaluatePolicyAndHealth(store, { now }).events, []);
  assert.deepEqual(store.listOpenPolicyEvents(), []);
  await pollGitHubPrs(store, async (path) => { paths.push(path); throw new Error("Unexpected fetch"); });
  assert.equal(paths.length, 3);
  assert.deepEqual(store.listGitHubPrChecks(), [final]);
});

test("backfills the newest unchecked merges within 14 UTC days and backs off errors for an hour", (t) => {
  let clock = "2026-11-27T12:00:00.000Z";
  const store = PlatformStore.open(":memory:", { now: () => clock });
  t.after(() => store.close());
  const hostId = "east";
  const threadId = "thread";
  const repository = "org/repo";
  const host = { hostId, label: "East", mcpUrl: "https://t3.example/mcp", originNamespace: null, connectionState: "connected" } as const;
  const link = (number: number, observedAt: string, state: "open" | "merged" = "merged") => {
    store.reconcileT3Host(host, [{ threadId, runs: [],
      agent: { id: "worker", label: "Worker", role: "worker", connectorKind: "t3", hostId, externalRef: threadId, status: "idle" },
      prs: [{ hostId, threadId, prHost: "github.com", repository, number, url: "", source: "manual", state,
        watching: false, title: null, headBranch: null, baseBranch: null, isDraft: false }],
    }], { observedAt });
    if (state === "merged") store.setThreadPrMergedAt("github.com", repository, number, observedAt);
  };
  link(1, "2026-11-13T23:59:59.999Z");
  link(2, "2026-11-14T00:00:00.000Z");
  link(3, "2026-11-25T11:00:00.000Z");
  link(4, "2026-11-26T11:00:00.000Z");
  link(5, "2026-11-27T11:00:00.000Z");
  link(6, now, "open");
  store.recordGitHubPrCheck(repository, 5, { headSha: sha, isDraft: false, rollupState: "pending",
    totalChecks: 0, failedChecks: 0, mergedChecked: true });
  store.recordGitHubPrCheck(repository, 4, { headSha: null, isDraft: false, rollupState: "error", totalChecks: 0, failedChecks: 0 });
  clock = now;
  const targets = (limit?: number) => store.listGitHubPrTargets(clock, limit).map(({ number }) => number);
  assert.deepEqual(targets(0), [6]);
  assert.deepEqual(targets(1), [6, 3]);
  assert.deepEqual(targets(), [6, 3, 2]);
  clock = "2026-11-27T13:00:00.001Z";
  assert.deepEqual(targets(), [6, 4, 3, 2]);
});

test("undated T3 merges stop polling when checked or closed and back off on open PRs and errors", async (t) => {
  let clock = now;
  const store = PlatformStore.open(":memory:", { now: () => clock });
  t.after(() => store.close());
  const hostId = "east", threadId = "thread", repository = "example-org/example-app";
  const reconcile = () => store.reconcileT3Host({ hostId, label: "East", mcpUrl: "https://t3.example/mcp",
    originNamespace: null, connectionState: "connected" }, [{ threadId, runs: [],
    agent: { id: "worker", label: "Worker", role: "worker", connectorKind: "t3", hostId, externalRef: threadId, status: "idle" },
    prs: [1, 2, 3, 4].map((number) => ({ hostId, threadId, prHost: "github.com", repository, number, url: "", source: "watch",
      state: "merged" as const, watching: false, title: null, headBranch: null, baseBranch: null, isDraft: false })),
  }], { observedAt: clock });
  reconcile();
  store.recordGitHubPrCheck(repository, 3, { headSha: sha, isDraft: false, rollupState: "success",
    totalChecks: 1, failedChecks: 0, mergedChecked: true });
  const fetched: string[] = [];
  const tick = () => pollGitHubPrs(store, async (path) => {
    if (path.includes("/check-runs")) return { check_runs: [] };
    if (path.includes("/commits/")) return { statuses: [] };
    fetched.push(path);
    if (path.endsWith("/pulls/1")) return { state: "closed", merged_at: null, head: { sha } };
    if (path.endsWith("/pulls/4")) return { state: "open", merged_at: null, head: { sha } };
    throw new Error("GitHub unavailable");
  });
  await tick();
  assert.equal(store.listT3ThreadPrs().find(({ number }) => number === 1)?.state, "closed");
  assert.equal(store.listGitHubPrChecks().find(({ number }) => number === 1)?.mergedCheckedAt, null);
  reconcile(); // A stale T3 snapshot can still report the closed PR as merged.
  clock = "2026-11-27T13:05:00.000Z";
  await tick();
  assert.deepEqual(fetched, [1, 2, 4].map((number) => `repos/${repository}/pulls/${number}`));
  clock = "2026-11-27T14:00:00.001Z";
  assert.deepEqual(store.listGitHubPrTargets().map(({ number }) => number), [2, 4]);
  store.upsertGitHubMergedPrs([{ repository, number: 1, mergedAt: clock }]);
  assert.deepEqual(store.listGitHubPrTargets().map(({ number }) => number), [1, 2, 4]);
});

test("warns when tracked merge sync reaches its page cap inside the lookback", async () => {
  const repository = "example-org/example-app";
  const warnings: string[] = [];
  const result = await syncTrackedRepoMerges(() => assert.fail("no merged PRs"), [repository], "2026-11-26T00:00:00.000Z", {
    maxPages: 1, read: async () => Array.from({ length: 100 }, () => ({ merged_at: null, updated_at: now })),
    log: (message) => warnings.push(message),
  });
  assert.deepEqual(result, { reposScanned: 1, mergedUpserted: 0, errors: [], failedRepos: [], succeededRepos: [repository] });
  assert.deepEqual(warnings, [`GitHub merge sync reached the 1-page limit for ${repository}. The lookback may be incomplete.`]);
});

test("tracked merge sync pages by update time and counts canonical merges with or without T3 links", async (t) => {
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  const repository = "example-org/example-app";
  const alias = "example-org/example-old-app";
  const other = "example-org/example-library";
  const missing = "example-org/example-missing";
  const hostId = "east", threadId = "thread";
  const mergedAt = "2026-11-26T10:00:00.000Z";
  const old = "2019-11-25T10:00:00.000Z";
  const status = { rollupState: "success", totalChecks: 1, failedChecks: 0, headSha: sha, isDraft: false } as const;
  store.reconcileT3Host({ hostId, label: "East", mcpUrl: "https://t3.example/mcp", originNamespace: null,
    connectionState: "connected" }, [{ threadId, runs: [],
    agent: { id: "worker", label: "Worker", role: "worker", connectorKind: "t3", hostId, externalRef: threadId, status: "idle" },
    prs: [42, 43, 99].map((number) => ({ hostId, threadId, prHost: "github.com", repository: repository.toUpperCase(), number, url: "",
      source: "watch", state: "merged" as const, watching: false, title: null, headBranch: null, baseBranch: null, isDraft: false })),
  }], { observedAt: now });
  store.setThreadPrMergedAt("github.com", repository, 99, mergedAt);
  store.recordGitHubPrCheck(repository, 43, { ...status, mergedChecked: true });
  store.recordGitHubPrCheck(other, 5, status);
  const paths: string[] = [];
  const logged: string[] = [];
  const merged = { number: 42, merged_at: mergedAt, updated_at: now, head: { sha },
    base: { ref: "main", repo: { full_name: repository.toUpperCase() } } };
  const closed = { merged_at: null, updated_at: old };
  const page = (repo: string, n: number) => `repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${n}`;
  const result = await syncTrackedRepoMerges((prs) => { store.upsertGitHubMergedPrs(prs); },
    [alias, missing, repository, other], "2026-11-12T13:00:00.000Z", { log: (message) => logged.push(message), read: async (path) => {
      paths.push(path);
      switch (path) {
        case page(alias, 1): return [merged, ...Array(99).fill(closed)];
        case page(alias, 2): return Array(100).fill(closed);
        case page(missing, 1): throw new Error("unavailable");
        case page(repository, 1): return [merged, { ...merged, number: 43, merged_at: old }, { ...closed, merged_at: "" }];
        case page(other, 1): return [{ number: 5, merged_at: mergedAt }];
        default: return assert.fail(`unexpected request ${path}`);
      }
    } });
  assert.deepEqual(paths, [page(alias, 1), page(alias, 2), page(missing, 1), page(repository, 1), page(other, 1)]);
  assert.deepEqual(result, { reposScanned: 4, mergedUpserted: 3, errors: [`GitHub merge sync failed for ${missing}`],
    failedRepos: [missing], succeededRepos: [alias, repository, other] });
  assert.deepEqual(logged, result.errors);
  assert.equal(store.listT3ThreadPrs().find(({ number }) => number === 42)?.mergedAt, mergedAt);
  assert.equal(store.listT3ThreadPrs().find(({ number }) => number === 43)?.mergedAt, old);
  assert.equal(store.readFactoryMetrics().ownerInteractionsPerUnit.mergedPrs7d, 2);
  assert.equal(store.readFactoryMetrics().ciVerifiedMergeRate.observedMergedPrs, 0);
  assert.equal(store.readFactoryMetrics().ciFailureRate.totalPrs, 2);
  assert(store.listGitHubPrTargets().some((target) => target.repository === other && target.number === 5));
  await pollGitHubPrs(store, async (path) => {
    if (path.includes("/pulls/")) return { state: "closed", merged_at: mergedAt, head: { sha } };
    if (path.includes("/check-runs")) return { check_runs: [] };
    return { statuses: [{ state: "success" }] };
  });
  assert.deepEqual(store.readFactoryMetrics().ciVerifiedMergeRate, {
    verifiedMergedPrs: 2, observedMergedPrs: 2, totalMergedPrs: 2, coverage: 1, rate: 1, windowDays: 7,
  });
});

test("repo sync doubles consecutive failure delays up to six hours and resets after success", () => {
  const minute = 60_000;
  const backoff = new RepoSyncBackoff(10 * minute);
  const healthy = "acme/healthy-repo", missing = "acme/missing-repo";
  let at = Date.parse(now);
  for (const delay of [10, 20, 40, 80, 160, 320, 360, 360]) {
    backoff.recordFailure(missing.toUpperCase(), at);
    assert.deepEqual(backoff.eligibleRepos([healthy, missing], at + delay * minute - 1), [healthy]);
    at += delay * minute;
    assert.deepEqual(backoff.eligibleRepos([healthy, missing], at), [healthy, missing]);
  }
  backoff.recordSuccess(missing);
  assert.deepEqual(backoff.eligibleRepos([missing.toUpperCase()], at), [missing.toUpperCase()]);
  backoff.recordFailure(missing, at);
  assert.deepEqual(backoff.eligibleRepos([missing], at + 10 * minute - 1), []);
  assert.deepEqual(backoff.eligibleRepos([missing], at + 10 * minute), [missing]);
  assert.equal(backoff.lookbackDays(missing), 14);
});

test("healthy repos switch to the shorter merge lookback while a failing repo keeps its backfill window", async () => {
  const interval = 10 * 60_000;
  const day = 86_400_000;
  const backoff = new RepoSyncBackoff(interval);
  const healthy = "acme/healthy-repo", missing = "acme/missing-repo";
  const repos = [healthy, missing];
  const updated = new Date(Date.parse(now) - 17 * day).toISOString();
  const requested: string[] = [];
  let missingAvailable = false;
  const tick = async (at: number) => {
    const { failedRepos, succeededRepos } = await syncTrackedRepoMerges(() => assert.fail("no merged PRs"),
      backoff.eligibleRepos(repos, at), (repo) => new Date(at - backoff.lookbackDays(repo) * day).toISOString(), {
        read: async (path) => {
          const repo = path.split("/").slice(1, 3).join("/");
          const page = new URLSearchParams(path.split("?")[1]).get("page");
          requested.push(`${repo} page ${page}`);
          if (repo === missing && !missingAvailable) throw new Error("unavailable");
          return page === "1" ? Array.from({ length: 100 }, () => ({ updated_at: updated })) : [];
        },
        log: () => {},
      });
    for (const repo of failedRepos) backoff.recordFailure(repo, at);
    for (const repo of succeededRepos) backoff.recordSuccess(repo);
    return requested.splice(0);
  };
  const start = Date.parse(now);
  assert.deepEqual(await tick(start), [`${healthy} page 1`, `${healthy} page 2`, `${missing} page 1`]);
  assert.deepEqual(await tick(start + interval), [`${healthy} page 1`, `${missing} page 1`]);
  assert.deepEqual(await tick(start + 2 * interval), [`${healthy} page 1`]);
  missingAvailable = true;
  assert.deepEqual(await tick(start + 3 * interval), [`${healthy} page 1`, `${missing} page 1`, `${missing} page 2`]);
  assert.deepEqual(await tick(start + 4 * interval), [`${healthy} page 1`, `${missing} page 1`]);
});

test("writes merge pages before fetching the next and keeps completed writes on a later page failure", async () => {
  const repo = "acme/healthy-repo";
  const events: string[] = [];
  const result = await syncTrackedRepoMerges(async (prs) => {
    await Promise.resolve();
    events.push(`write ${prs.map(({ number }) => number).join(",")}`);
  }, [repo], now, {
    read: async (path) => {
      const page = Number(new URLSearchParams(path.split("?")[1]).get("page"));
      events.push(`read ${page}`);
      if (page === 3) throw new Error("unavailable");
      const merge = (number: number) => ({ number, merged_at: now, updated_at: now });
      return [merge(1), merge(page), ...Array(98).fill({ updated_at: now })];
    },
    log: () => {},
  });
  assert.deepEqual(events, ["read 1", "write 1", "read 2", "write 2", "read 3"]);
  assert.equal(result.mergedUpserted, 2);
  assert.deepEqual(result.failedRepos, [repo]);
  assert.deepEqual(result.succeededRepos, []);
});

test("poll retains GitHub draft state across check and metadata errors", async (t) => {
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  store.upsertT3HostState({ hostId: "east", label: "East", mcpUrl: "https://t3.example/mcp",
    originNamespace: null, connectionState: "connected" });
  store.recordT3PrWake({ hostId: "east", repository: "org/repo", threadId: "thread", prHost: "github.com", number: 42,
    outcome: "check", summary: "Checking", occurredAt: now, watchEnded: false });
  for (const draft of [true, false]) {
    await pollGitHubPrs(store, async (path) => {
      if (path.endsWith("/pulls/42")) return { state: "open", draft, head: { sha } };
      throw new Error("check data unavailable");
    });
    assert.equal(store.listGitHubPrChecks()[0]?.rollupState, "error");
    assert.equal(store.listGitHubPrChecks()[0]?.isDraft, draft);
    await pollGitHubPrs(store, async () => { throw new Error("PR metadata unavailable"); });
    assert.equal(store.listGitHubPrChecks()[0]?.isDraft, draft);
  }
});

test("pages checks within a fixed limit", async () => {
  let calls = 0;
  await assert.rejects(readGitHubPr("org/repo", 1, async (path) => {
    if (path.endsWith("/pulls/1")) return { state: "open", head: { sha } };
    calls++;
    return { total_count: 501, check_runs: Array.from({ length: 100 }, () => ({ status: "completed", conclusion: "success" })) };
  }), /page limit/);
  assert.equal(calls, 5);
});

test("deduplicates watched PRs and creates one alert per failing streak until green", async (t) => {
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  for (const [hostId, repository] of [["east", "Org/Repo"], ["west", "org/repo"]] as const) {
    store.upsertT3HostState({ hostId, label: hostId, mcpUrl: "https://t3.example/mcp",
      originNamespace: null, connectionState: "connected" });
    store.recordT3PrWake({ hostId, repository, threadId: "thread", prHost: "github.com", number: 42,
      outcome: "check", summary: "Checking", occurredAt: now, watchEnded: false });
  }
  store.recordT3PrWake({ hostId: "east", repository: "org/other", threadId: "thread", prHost: "forge.example", number: 42,
    outcome: "check", summary: "Checking", occurredAt: now, watchEnded: false });

  let head = sha;
  let state = "failure";
  let prState = "open";
  let requests = 0;
  const tick = async () => {
    await pollGitHubPrs(store, async (path) => {
      if (path.endsWith("/pulls/42")) {
        requests++;
        return { state: prState, head: { sha: head } };
      }
      if (path.includes("check-runs")) return { check_runs: [] };
      return { statuses: [{ state }] };
    });
    return evaluatePolicyAndHealth(store, { now }).events.map((event) => event.ruleCode);
  };
  assert.deepEqual(await tick(), ["pr_green_ci"]);
  assert.equal(requests, 1);
  assert.deepEqual(await tick(), []);
  assert.equal(store.listGitHubPrChecks()[0]?.consecutiveFailures, 1);
  assert.equal(Object.getPrototypeOf(store.listGitHubPrChecks()[0]), Object.prototype);

  head = "b".repeat(40);
  state = "pending";
  assert.deepEqual(await tick(), []);
  assert.equal(store.listOpenPolicyEvents().length, 1);
  state = "failure";
  assert.deepEqual(await tick(), ["two_failure_stop"]);
  head = "c".repeat(40);
  assert.deepEqual(await tick(), []);
  head = sha;
  assert.deepEqual(await tick(), []);
  assert.equal(store.listGitHubPrChecks()[0]?.consecutiveFailures, 3);

  await pollGitHubPrs(store, async () => { throw new Error("sensitive stderr"); });
  assert.deepEqual(evaluatePolicyAndHealth(store, { now }).events, []);
  const error = store.listGitHubPrChecks()[0];
  assert.equal(error?.lastError, "GitHub PR checks unavailable");
  assert.equal(error?.consecutiveFailures, 3);

  state = "success";
  assert.deepEqual(await tick(), []);
  assert.equal(store.listGitHubPrChecks()[0]?.consecutiveFailures, 0);
  assert.equal(store.listOpenPolicyEvents().length, 0);
  state = "failure";
  assert.deepEqual(await tick(), ["pr_green_ci"]);
  head = "b".repeat(40);
  assert.deepEqual(await tick(), ["two_failure_stop"]);
  assert.equal(store.listGitHubPrChecks()[0]?.failureStreak, 2);
  prState = "closed";
  assert.deepEqual(await tick(), []);
  assert.equal(store.listOpenPolicyEvents().length, 0);
});
