import assert from "node:assert/strict";
import { test } from "node:test";

import { pollGitHubPrs, readGitHubPr } from "./github-observer.ts";
import { evaluatePolicyAndHealth } from "./policy-observer.ts";
import { PlatformStore } from "./store.ts";

const now = "2026-11-27T13:00:00.000Z";
const sha = "a".repeat(40);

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
  const store = PlatformStore.open(":memory:", { now: () => now });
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
  assert.deepEqual(evaluatePolicyAndHealth(store, { now }).events, []);

  const finalSha = "b".repeat(40);
  const paths: string[] = [];
  await pollGitHubPrs(store, async (path) => {
    paths.push(path);
    if (path.endsWith("/pulls/42")) return { state: "closed", merged_at: now, head: { sha: finalSha } };
    if (path.includes("/check-runs")) return { check_runs: [] };
    return { statuses: [{ state: "failure" }] };
  });
  assert.deepEqual(paths, [
    "repos/org/repo/pulls/42",
    `repos/org/repo/commits/${finalSha}/check-runs?filter=latest&per_page=100&page=1`,
    `repos/org/repo/commits/${finalSha}/status?per_page=100&page=1`,
  ]);
  const final = store.listGitHubPrChecks()[0]!;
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
  const link = (number: number, observedAt: string, state: "open" | "merged" = "merged") =>
    store.reconcileT3Host(host, [{ threadId, runs: [],
      agent: { id: "worker", label: "Worker", role: "worker", connectorKind: "t3", hostId, externalRef: threadId, status: "idle" },
      prs: [{ hostId, threadId, prHost: "github.com", repository, number, url: "", source: "manual", state,
        watching: false, title: null, headBranch: null, baseBranch: null, isDraft: false }],
    }], { observedAt });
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
