import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { dispatchPlatformRequest } from "./api.ts";
import { createGitHubAppReader, createGitHubReader, GitHubHttpError, reconcileGitHubPrs } from "./github-observer.ts";
import { checkGitHubPrReadiness, parsePrCheckProjection, type ApprovedPrWait, type PrCheckNextStep, type PrNativeEvidence,
  type PrReadiness, type PrWait } from "./github-pr-readiness.ts";
import { loadGitHubWebhookConfig, startGitHubPrWebhook } from "./github-webhook.ts";
import { loopbackAccess } from "./http-routes.ts";
import { evaluatePolicyAndHealth } from "./policy-observer.ts";
import { PlatformStore } from "./store.ts";

const repository = "example-org/example-repo";
const otherRepository = "other-org/example-repo";
const original = "a".repeat(40);
const current = "b".repeat(40);
const secret = Buffer.from("synthetic-webhook-secret-for-tests-only");
const repo = { full_name: repository, id: 123 };
const installation = { id: 456 };
const origin = { repository: repo, installation };
const readIdentity = async () => ({ repositoryId: repo.id, installationId: installation.id });
const pr = { number: 42, base: { repo }, head: { sha: original } };
const clockStart = Date.parse("2026-10-01T12:00:00Z");

function link(store: PlatformStore, { state = "open", watching = true, at = clockStart }:
  { state?: "open" | "closed"; watching?: boolean; at?: number } = {}) {
  const hostId = "host";
  store.reconcileT3Host({ hostId, mcpUrl: "https://example.com/mcp", originNamespace: null,
    label: "Host", connectionState: "connected" }, ["first", "second"].map((threadId) => ({
    threadId, runs: [],
    agent: { id: threadId, label: threadId, role: "worker" as const, connectorKind: "t3" as const, hostId, externalRef: threadId, status: "idle" as const },
    prs: [repository, otherRepository].map((repo) => ({ hostId, threadId, prHost: "github.com", repository: repo,
      number: 42, url: "", source: "watch" as const, state, watching, title: null,
      headBranch: null, baseBranch: null, isDraft: false })),
  })), { observedAt: new Date(at).toISOString() });
}

function fixture(t: TestContext, linked?: Parameters<typeof link>[1]) {
  let clock = clockStart;
  const now = () => clock;
  const store = PlatformStore.open(":memory:", { now: () => new Date(clock) });
  t.after(() => store.close());
  link(store, linked);
  const signal = new AbortController().signal;
  const tick = (read: Parameters<typeof reconcileGitHubPrs>[2], requestBudgetMs = 5_000) =>
    reconcileGitHubPrs(store, [repository], read, signal, { now, requestBudgetMs });
  const queue = (kind: "checks" | "lifecycle", headSha: string | null, numbers: number[] = [42]) =>
    store.recordGitHubPrWebhook(delivery(1), { repository, numbers, headSha, kind }, now());
  return { store, tick, queue, now, advance: (ms: number) => { clock += ms; } };
}

function delivery(id: number) {
  return `00000000-0000-0000-0000-${id.toString().padStart(12, "0")}`;
}

function request(url: string, event: string, id: number, payload: object, body = JSON.stringify(payload)) {
  const signature = createHmac("sha256", secret).update(JSON.stringify(payload)).digest("hex");
  return fetch(url, { method: "POST", body, headers: {
    "x-github-event": event, "x-github-delivery": delivery(id), "x-hub-signature-256": `sha256=${signature}`,
    "content-type": "application/json",
  } });
}

function gitHubReading(paths: string[], sha = original, checkState = "success", statusState?: "pending" | "failure") {
  return async (path: string) => {
    paths.push(path);
    if (path.endsWith("/pulls/42")) return { state: "open", head: { sha } };
    assert(path.includes(`/commits/${sha}/`), path);
    if (path.includes("/check-runs")) {
      return { check_runs: [checkState === "pending" ? { status: "queued" } : { status: "completed", conclusion: checkState }] };
    }
    return { statuses: statusState === undefined ? [] : [{ state: statusState }] };
  };
}

test("webhook opt-in requires a private secret file and central App configuration", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ostrom-pr-webhook-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "webhook-secret");
  writeFileSync(path, secret, { mode: 0o644 });
  chmodSync(path, 0o644);
  const env = { OSTROM_GITHUB_WEBHOOK_SECRET_FILE: path };
  assert.equal(await loadGitHubWebhookConfig(env, [repository]), undefined);
  const enabled = { ...env, OSTROM_GITHUB_WEBHOOK_PORT: "19201" };
  await assert.rejects(loadGitHubWebhookConfig(enabled, [repository]), /requires GitHub App/);
  await assert.rejects(loadGitHubWebhookConfig({
    ...enabled, OSTROM_GITHUB_APP_ID: "1", OSTROM_GITHUB_APP_KEY_FILE: "synthetic.pem",
  }, [repository]), /secret file must be private/);
  chmodSync(path, 0o600);
  assert.deepEqual((await loadGitHubWebhookConfig({
    ...enabled, OSTROM_GITHUB_APP_ID: "1", OSTROM_GITHUB_APP_KEY_FILE: "synthetic.pem",
  }, [repository]))?.secret, secret);
});

test("signed exact bytes enqueue a tracked PR once and persist across restart", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ostrom-pr-webhook-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "platform.sqlite");
  const store = PlatformStore.open(path);
  const payload = { ...origin, action: "synchronize", pull_request: pr };
  try {
    link(store);
    const webhook = await startGitHubPrWebhook(store, { port: 0, secret, repositories: [repository], readIdentity, now: () => clockStart });
    try {
      assert.equal((await request(webhook.url, "pull_request", 1, payload, ` ${JSON.stringify(payload)}`)).status, 401);
      assert.equal((await request(webhook.url, "pull_request", 1, payload)).status, 202);
      assert.equal((await request(webhook.url, "pull_request", 1, payload)).status, 204);
      assert.equal((await request(webhook.url, "pull_request", 2, { ...payload, pull_request: { ...pr, number: 99 } })).status, 204);
      assert.equal((await request(webhook.url, "pull_request", 3, { ...payload, repository: { full_name: otherRepository } })).status, 204);
      assert.equal((await request(webhook.url, "pull_request", 4, { ...payload, padding: "x".repeat(1024 * 1024) })).status, 413);
      assert.equal((await fetch(new URL("/v1/github/prs", webhook.url))).status, 404);
      assert.equal(loopbackAccess("GET", "/v1/github/pr-activity"), "socket-only");
      assert.deepEqual(store.listGitHubPrChecks(), []);
    } finally {
      await webhook.close();
    }
  } finally {
    store.close();
  }
  const reopened = PlatformStore.open(path);
  try {
    assert.equal(reopened.recordGitHubPrWebhook(delivery(1), { repository, numbers: [42], headSha: null, kind: "lifecycle" }, clockStart), "ignored");
    assert.deepEqual(reopened.listGitHubPrWebhookTargets([repository], clockStart + 5_000, 4)
      .map(({ repository, number }) => [repository, number]), [[repository, 42]]);
  } finally {
    reopened.close();
  }
});

test("check, review and PR comment signals coalesce without storing their text", async (t) => {
  const { store, tick, now, advance } = fixture(t);
  await tick(gitHubReading([]));
  const webhook = await startGitHubPrWebhook(store, { port: 0, secret, repositories: [repository], readIdentity, now });
  t.after(async () => { await webhook.close(); });
  const activityText = "synthetic-comment-that-must-never-reach-the-read-side";
  assert.equal((await request(webhook.url, "check_run", 1, {
    ...origin, action: "completed", check_run: { head_sha: original, pull_requests: [] },
  })).status, 202);
  assert.equal((await request(webhook.url, "pull_request_review", 2, {
    ...origin, action: "submitted", pull_request: pr, review: { id: 1, body: activityText },
  })).status, 202);
  assert.equal((await request(webhook.url, "issue_comment", 3, {
    ...origin, action: "created", issue: { number: 42 }, comment: { id: 2, body: activityText },
  })).status, 204);
  assert.equal((await request(webhook.url, "issue_comment", 3, {
    ...origin, action: "created", issue: { number: 42, pull_request: { url: "https://example.com/pr" } },
    comment: { id: 2, body: activityText },
  })).status, 202);
  await tick(async () => assert.fail("Debounce should suppress this tick"));
  advance(5_000);
  const paths: string[] = [];
  await tick(gitHubReading(paths));
  assert.equal(paths.length, 4);
  assert(paths.every((path) => path.startsWith(`repos/${repository}/`)));
  const { status, body } = await dispatchPlatformRequest(store, "GET", "/v1/github/pr-activity?after=1",
    async () => assert.fail("The handoff cannot read a body"));
  assert.equal(status, 200);
  assert.deepEqual(body, [{
    sequence: 2, repository, number: 42, observedAt: new Date(now()).toISOString(), state: "open",
    source: "github-api", lastConfirmedAt: new Date(now()).toISOString(),
    headSha: original, rollupState: "success", isDraft: false, failedChecks: 0, reviewActivity: true, commentActivity: true,
  }]);
  assert.deepEqual(store.listLaneInboxMessages({}), []);
  await tick(async () => assert.fail("The burst has already been reconciled"));
});

test("old status delivery and checks raced by a push cannot publish a stale failing rollup", async (t) => {
  const { store, tick, queue, advance } = fixture(t);
  await tick(gitHubReading([]));
  assert.equal(queue("checks", original, []), "accepted");
  advance(5_000);
  let prReads = 0;
  await tick(async (path) => {
    if (path.endsWith("/pulls/42")) return { state: "open", head: { sha: ++prReads === 1 ? original : current } };
    assert(path.includes(`/commits/${original}/`), path);
    if (path.includes("/check-runs")) return { check_runs: [{ status: "completed", conclusion: "failure" }] };
    return { statuses: [] };
  });
  const pending = store.listGitHubPrChecks()[0]!;
  assert.equal(pending.headSha, current);
  assert.equal(pending.rollupState, "pending");
  assert.equal(pending.failedChecks, 0);
  assert.equal(pending.consecutiveFailures, 0);
  advance(120_000);
  await tick(gitHubReading([], current));
  assert.equal(store.listGitHubPrActivity(2, 10)[0]?.rollupState, "success");
});

test("late old-head signals refresh the current result without duplicating it", async (t) => {
  const { store, tick, queue, advance, now } = fixture(t);
  await tick(gitHubReading([], current));
  const observedAt = new Date(now()).toISOString();
  assert.equal(queue("checks", original), "accepted");
  advance(5_000);
  await tick(gitHubReading([], current));
  const rows = store.listGitHubPrActivity(0, 10);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.headSha, current);
  assert.equal(rows[0]?.observedAt, observedAt);
  assert.equal(rows[0]?.lastConfirmedAt, new Date(now()).toISOString());
});

test("same-head failure, recovery and regression remain distinct", async (t) => {
  const { store, tick, advance, now } = fixture(t);
  for (const result of ["failure", "success", "failure"]) {
    advance(15 * 60_000);
    await tick(gitHubReading([], original, result));
  }
  const rows = store.listGitHubPrActivity(0, 10);
  assert.deepEqual(rows.map((row) => row.rollupState), ["failure", "success", "failure"]);
  assert.deepEqual(rows.map((row) => row.lastConfirmedAt), [null, null, new Date(now()).toISOString()]);
});

test("authorization and server errors invalidate green without repeated error notices", async (t) => {
  const { store, tick, advance, queue } = fixture(t);
  await tick(gitHubReading([]));
  assert.equal(queue("lifecycle", null), "accepted");
  advance(5_000);
  for (const status of [401, 503]) {
    await tick(async () => { throw new GitHubHttpError(status); });
    advance(120_000);
  }
  const rows = store.listGitHubPrActivity(0, 10);
  assert.deepEqual(rows.map((row) => row.rollupState), ["success", "error"]);
  assert.deepEqual(rows.map((row) => row.lastConfirmedAt), [null, null]);
  assert.deepEqual(store.listLaneInboxMessages({}), []);
});

test("fallback recovers a missing check delivery and then a missing merge delivery", async (t) => {
  const { store, tick, advance } = fixture(t);
  await tick(gitHubReading([], original, "failure"));
  advance(14 * 60_000);
  await tick(async () => assert.fail("Not due for fallback"));
  advance(60_000);
  await tick(gitHubReading([]));
  advance(15 * 60_000);
  const readMerged = (conclusion: string) => {
    const readChecks = gitHubReading([], original, conclusion);
    return async (path: string) => path.endsWith("/pulls/42")
      ? { state: "closed", merged: true, merged_at: "2026-10-01T12:29:59Z", head: { sha: original } }
      : readChecks(path);
  };
  await tick(readMerged("pending"));
  assert.equal(store.listGitHubPrChecks()[0]?.mergedCheckedAt, null);
  advance(15 * 60_000);
  await tick(readMerged("success"));
  assert.deepEqual(store.listGitHubPrActivity(0, 10).map(({ state, rollupState }) => [state, rollupState]),
    [["open", "failure"], ["open", "success"], ["merged", "pending"], ["merged", "success"]]);
  assert.equal(store.listGitHubPrChecks({ includeState: true })[0]?.state, "merged");
  advance(15 * 60_000);
  await tick(async () => assert.fail("Final merged observation is already recorded"));
});

test("a deadline records an explicit error and backs off before retrying", async (t) => {
  const { store, tick, queue, advance } = fixture(t);
  await tick(gitHubReading([]));
  assert.equal(queue("lifecycle", null), "accepted");
  advance(5_000);
  await tick(async (_path, signal) => {
    await delay(1_000, undefined, { signal });
    assert.fail("Expected the reconciliation deadline");
  }, 20);
  const error = store.listGitHubPrActivity(1, 10)[0]!;
  assert.equal(error.state, null);
  assert.equal(error.headSha, null);
  assert.equal(error.rollupState, "error");
  assert.equal(store.listGitHubPrChecks()[0]?.lastError, "GitHub PR checks unavailable");
  advance(30_000);
  await tick(async () => assert.fail("Timeout retries must back off"));
  advance(90_000);
  await tick(gitHubReading([], current, "failure"));
  assert.equal(store.listGitHubPrActivity(2, 10)[0]?.rollupState, "failure");
});

test("direct reader extracts GitHub's rate limit retry time", async () => {
  const read = createGitHubReader({
    now: () => clockStart, getToken: () => "synthetic-token",
    fetcher: async () => new Response(null, { status: 429, headers: { "retry-after": "90" } }),
  });
  await assert.rejects(read(`repos/${repository}/pulls/42`), (error: unknown) =>
    error instanceof GitHubHttpError && error.retryAt === clockStart + 90_000);
});

function approvedWait(store: PlatformStore, waitingSince: string): ApprovedPrWait {
  const lane = store.createLane({ slug: "example", name: "Example", ownerHost: "host",
    ownerEnvId: "example-env", ownerThreadId: "first" });
  return {
    state: "approved_wait", id: "wait-1", assignmentId: "assignment-1", waitingSince, repository, number: 42, headSha: original,
    trigger: "checks_settled", target: { laneId: lane.id, host: "host", environmentId: "example-env", threadId: "first" },
  };
}

function clearNative(step: Readonly<PrCheckNextStep>, now: number): PrNativeEvidence {
  return {
    deliveryKey: step.deliveryKey, observedAt: new Date(now).toISOString(), validUntil: new Date(now + 1_000).toISOString(),
    delivery: "absent", activeTurn: false, activeWorker: false, queuedWake: false, pendingInput: false, onHold: false,
    healthyHost: true,
  };
}

function readyStep(result: PrReadiness): PrCheckNextStep {
  assert(result.status === "ready", JSON.stringify(result));
  return result.step;
}

test("an approved wait keeps one identity across both observer paths for a missed check signal", async (t) => {
  const { store, tick, now, advance } = fixture(t);
  let wait: PrWait = { state: "unknown" };
  const check = (native: Partial<PrNativeEvidence> = {}, expectedDeliveryKey?: string) =>
    checkGitHubPrReadiness(store, () => wait, async (step) => ({ ...clearNative(step, now()), ...native }),
      { now, maxPrAgeMs: 15 * 60_000, expectedDeliveryKey });
  const approved = approvedWait(store, new Date(now()).toISOString());
  await tick(gitHubReading([], original, "pending"));
  assert.deepEqual(await check(), { status: "deferred", reason: "wait_unknown" });
  wait = approved;
  assert.deepEqual(await check(), { status: "deferred", reason: "check_transition_unconfirmed" });

  // No webhook was delivered. The reconciliation fallback observes the failure.
  advance(15 * 60_000);
  await tick(gitHubReading([], original, "failure"));
  const failed = readyStep(await check());
  assert.equal(failed.action, "repair_failed_checks");
  assert.equal(failed.eventId, `github-pr-check:${repository}#42:${original}:2`);
  assert.equal(failed.assignmentId, approved.assignmentId);
  assert.deepEqual(failed.target, approved.target);
  assert.deepEqual(await check({}, failed.deliveryKey), { status: "ready", step: failed });

  const deferred: [Partial<PrNativeEvidence>, string][] = [
    [{ delivery: "unresolved" }, "delivery_unresolved"], [{ delivery: "queued" }, "wake_queued"],
    [{ queuedWake: true }, "wake_queued"], [{ activeTurn: true }, "active_turn"],
    [{ activeWorker: true }, "active_worker"], [{ pendingInput: true }, "pending_input"],
    [{ onHold: true }, "on_hold"], [{ healthyHost: false }, "host_unhealthy"],
    [{ pendingInput: null }, "native_evidence_missing"],
    [{ validUntil: new Date(now()).toISOString() }, "native_evidence_missing"],
    [{ deliveryKey: "different-delivery" }, "native_evidence_missing"],
  ];
  for (const [native, reason] of deferred) {
    assert.deepEqual(await check(native, failed.deliveryKey), { status: "deferred", reason });
  }
  assert.deepEqual(await check({ delivery: "started" }), { status: "handled", reason: "native_started" });
  assert.deepEqual(await check({ delivery: "handled" }), { status: "handled", reason: "native_handled" });

  const webhook = await startGitHubPrWebhook(store, { port: 0, secret, repositories: [repository], readIdentity, now });
  t.after(async () => { await webhook.close(); });
  const payload = { ...origin, action: "completed", check_run: { head_sha: original } };
  assert.equal((await request(webhook.url, "check_run", 20, payload)).status, 202);
  assert.equal((await request(webhook.url, "check_run", 20, payload)).status, 204);
  assert.deepEqual(await check(), { status: "deferred", reason: "reconciliation_pending" });
  advance(5_000);
  await tick(async () => { throw new GitHubHttpError(503); });
  assert.deepEqual(await check({}, failed.deliveryKey), { status: "deferred", reason: "reconciliation_pending" });

  advance(2 * 60_000);
  await tick(gitHubReading([], original, "failure"));
  assert.deepEqual(await check({}, failed.deliveryKey), { status: "ready", step: failed });
  assert.deepEqual(await check({ delivery: "queued" }), { status: "deferred", reason: "wake_queued" });

  // An independent comment may append to the feed. It supplies no authority and
  // leaves the check event identity and native delivery lookup unchanged.
  assert.equal((await request(webhook.url, "pull_request_review", 21, {
    ...origin, action: "submitted", pull_request: pr, review: { id: 1 },
  })).status, 202);
  advance(5_000);
  await tick(gitHubReading([], original, "failure", "failure"));
  const reviewed = store.listGitHubPrActivity(0, 10).at(-1);
  assert.equal(reviewed?.reviewActivity, true);
  assert.equal(reviewed?.failedChecks, 2);
  assert.deepEqual(await check({ delivery: "started" }, failed.deliveryKey), { status: "handled", reason: "native_started" });

  wait = { ...approved, id: "late-wait", assignmentId: "assignment-2", waitingSince: new Date(now()).toISOString() };
  assert.deepEqual(await check(), { status: "superseded", reason: "before_wait" });
  wait = { ...approved, repository: otherRepository };
  assert.deepEqual(await check(), { status: "deferred", reason: "pr_evidence_missing" });
  wait = { state: "ambiguous" };
  assert.deepEqual(await check(), { status: "deferred", reason: "ambiguous_owner" });
  wait = approved;
  advance(15 * 60_000 + 1);
  assert.deepEqual(await check({}, failed.deliveryKey), { status: "stale", reason: "pr_evidence_stale" });
  await tick(gitHubReading([], original, "failure", "pending"));
  const unsettled = store.listGitHubPrActivity(0, 10).at(-1);
  assert.equal(unsettled?.failedChecks, 1);
  assert.equal(unsettled?.rollupState, "pending");
  assert.deepEqual(await check(), { status: "deferred", reason: "check_transition_unconfirmed" });
  assert.deepEqual(await check({}, failed.deliveryKey), { status: "superseded", reason: "transition_changed" });

  assert.equal((await request(webhook.url, "check_run", 22, payload)).status, 202);
  advance(5_000);
  await tick(gitHubReading([], original, "failure"));
  const regression = readyStep(await check());
  assert.notEqual(regression.eventId, failed.eventId);
  assert.notEqual(regression.deliveryKey, failed.deliveryKey);
  advance(15 * 60_000);
  await tick(gitHubReading([], original, "success"));
  const success = readyStep(await check());
  assert.equal(success.action, "continue_approved_work");
  assert.notEqual(success.eventId, regression.eventId);
  assert.deepEqual(await check({}, regression.deliveryKey), { status: "superseded", reason: "transition_changed" });

  advance(15 * 60_000);
  await tick(async () => ({ state: "closed", head: { sha: original } }));
  assert.deepEqual(await check(), { status: "closed", reason: "pr_closed" });
  advance(15 * 60_000);
  await tick(gitHubReading([]));
  assert.deepEqual(await check(), { status: "deferred", reason: "check_transition_unconfirmed" });
  assert.deepEqual(await check({}, success.deliveryKey), { status: "superseded", reason: "transition_changed" });
  assert.deepEqual(store.listLaneInboxMessages({}), []);
});

test("the handoff rechecks the current wait, lane owner and PR head after the native read", async (t) => {
  const { store, tick, now, advance, queue } = fixture(t);
  const approved = approvedWait(store, new Date(now()).toISOString());
  let wait: PrWait = approved;
  const check = (duringNativeRead: () => void | Promise<void> = () => {}) =>
    checkGitHubPrReadiness(store, () => wait, async (step) => {
      await duringNativeRead();
      return clearNative(step, now());
    }, { now, maxPrAgeMs: 15 * 60_000 });
  await tick(gitHubReading([], original, "pending"));
  advance(15 * 60_000);
  await tick(gitHubReading([]));
  readyStep(await check());

  assert.deepEqual(await check(() => { wait = { state: "superseded" }; }), { status: "superseded", reason: "wait_changed" });
  wait = approved;
  store.updateLane("example", { status: "paused" });
  assert.deepEqual(await check(), { status: "deferred", reason: "lane_on_hold" });
  store.updateLane("example", { status: "active" });

  assert.deepEqual(await check(async () => {
    assert.equal(queue("lifecycle", null), "accepted");
    advance(5_000);
    await tick(gitHubReading([], current, "pending"));
  }), { status: "superseded", reason: "head_changed" });

  wait = { ...approved, id: "wait-2", waitingSince: new Date(now()).toISOString(), headSha: current };
  advance(15 * 60_000);
  await tick(gitHubReading([], current, "success"));
  readyStep(await check());
  const move = (from: string, to: string) =>
    store.moveLane("example", { to: `t3:host/example-env/${to}` }, () => ({ environmentId: "example-env", thread: from }));
  assert.deepEqual(await check(() => { move("first", "second"); }), { status: "superseded", reason: "owner_changed" });
  advance(1);
  move("second", "first");
  assert.deepEqual(await check(), { status: "superseded", reason: "owner_changed" });
});

test("malformed persisted transitions cannot authorize a readiness step or survive refresh", async (t) => {
  assert.equal(parsePrCheckProjection("{"), null);
  const dir = mkdtempSync(join(tmpdir(), "ostrom-invalid-transition-"));
  const path = join(dir, "platform.sqlite");
  let clock = clockStart;
  const now = () => clock;
  const store = PlatformStore.open(path, { now: () => new Date(now()) });
  const db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  link(store);
  const wait = approvedWait(store, new Date(now()).toISOString());
  const observe = (result: string) => reconcileGitHubPrs(store, [repository], gitHubReading([], original, result),
    new AbortController().signal, { now });
  await observe("pending");
  clock += 15 * 60_000;
  await observe("success");
  const observedAt = new Date(now()).toISOString();
  const set = db.prepare("UPDATE github_pr_check SET check_readiness_json = ? WHERE repository = ? AND number = 42");
  let nativeReads = 0;
  const check = () => checkGitHubPrReadiness(store, () => wait, async () => {
    nativeReads++;
    return null;
  }, { now, maxPrAgeMs: 15 * 60_000 });
  for (const transition of [
    { observedAt }, { sequence: 0, observedAt }, { sequence: 1.5, observedAt },
    { sequence: Number.MAX_SAFE_INTEGER + 1, observedAt }, { sequence: 1 }, { sequence: 1, observedAt: "invalid" },
    { sequence: 1, observedAt: new Date(now() + 1).toISOString() },
  ]) {
    set.run(JSON.stringify({ state: "open", headSha: original, rollupState: "success", confirmedAt: observedAt, transition }), repository);
    assert.deepEqual(await check(), { status: "deferred", reason: "pr_evidence_missing" });
  }
  // A later refresh must not make the previously future-dated transition valid.
  clock += 15 * 60_000;
  await observe("success");
  assert.deepEqual(await check(), { status: "deferred", reason: "check_transition_unconfirmed" });
  assert.equal(nativeReads, 0);
});

test("a deferred transition stays readable after feed pruning and store restart", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ostrom-pr-readiness-"));
  const path = join(dir, "platform.sqlite");
  let clock = clockStart;
  const now = () => clock;
  const open = () => PlatformStore.open(path, { now: () => new Date(now()) });
  let store = open();
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  link(store);
  const wait = approvedWait(store, new Date(now()).toISOString());
  const signal = new AbortController().signal;
  const observe = (state: string) => reconcileGitHubPrs(store, [repository], gitHubReading([], original, state), signal, { now });
  const check = (native: Partial<PrNativeEvidence> = {}) =>
    checkGitHubPrReadiness(store, () => wait, async (step) => ({ ...clearNative(step, now()), ...native }),
      { now, maxPrAgeMs: 15 * 60_000 });
  await observe("pending");
  clock += 15 * 60_000;
  await observe("success");
  const before = readyStep(await check());
  assert.deepEqual(await check({ pendingInput: true }), { status: "deferred", reason: "pending_input" });

  // Simulate the feed retention boundary while keeping the current observation.
  const db = new DatabaseSync(path);
  try {
    db.exec("DELETE FROM github_pr_activity");
  } finally {
    db.close();
  }
  const reopened = open();
  store.close();
  store = reopened;
  assert.deepEqual(store.listGitHubPrActivity(0, 10), []);
  clock += 15 * 60_000;
  await observe("success");
  assert.deepEqual(await check(), { status: "ready", step: before });
  assert.deepEqual(await check({ delivery: "started" }), { status: "handled", reason: "native_started" });
});

function syntheticApp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "ostrom-synthetic-app-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keyFile = join(dir, "app.pem");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  return { appId: "1", keyFile, dbPath: join(dir, "platform.sqlite") };
}

test("signed events must match the App installation, pinned base repository and linked PR", async (t) => {
  const config = syntheticApp(t);
  let repositoryId = repo.id;
  let pull = pr;
  const fetcher: typeof fetch = async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === `/repos/${repository}/installation`) return Response.json(installation);
    if (path === `/app/installations/${installation.id}/access_tokens`) {
      return Response.json({ token: "synthetic-token", expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    }
    if (path === `/repos/${repository}`) return Response.json({ ...repo, id: repositoryId });
    assert.equal(path, `/repos/${repository}/pulls/42`);
    return Response.json(pull);
  };
  const payload = { ...origin, action: "reopened", pull_request: pr };
  let store = PlatformStore.open(config.dbPath);
  try {
    link(store);
    const app = createGitHubAppReader(config, [repository], store, fetcher);
    const webhook = await startGitHubPrWebhook(store, { port: 0, secret, repositories: [repository], readIdentity: app.identity });
    try {
      const cases = [
        { ...payload, installation: undefined },
        { ...payload, installation: { id: 999 } },
        { ...payload, repository: { ...repo, id: 999 }, pull_request: { ...pr, base: { repo: { ...repo, id: 999 } } } },
        { ...payload, pull_request: { ...pr, base: { repo: { ...repo, id: 999 } } } },
        { ...payload, pull_request: { ...pr, base: { repo: { ...repo, full_name: otherRepository } } } },
        { ...payload, pull_request: { ...pr, number: 999 } },
      ];
      for (const [index, candidate] of cases.entries()) {
        assert.equal((await request(webhook.url, "pull_request", index + 1, candidate)).status, 204);
      }
      assert.deepEqual(store.listGitHubPrWebhookTargets([repository], Date.now() + 5_000, 4), []);
      assert.equal((await request(webhook.url, "pull_request", 9, payload)).status, 202);
      pull = { ...pr, number: 999 };
      await assert.rejects(app.read(`repos/${repository}/pulls/42`, AbortSignal.timeout(5_000)), /PR identity changed/);
    } finally {
      await webhook.close();
    }
  } finally {
    store.close();
  }

  store = PlatformStore.open(config.dbPath);
  try {
    repositoryId = 999;
    const reused = { ...repo, id: repositoryId };
    const app = createGitHubAppReader(config, [repository], store, fetcher);
    const webhook = await startGitHubPrWebhook(store, { port: 0, secret, repositories: [repository], readIdentity: app.identity });
    try {
      assert.equal((await request(webhook.url, "pull_request", 10, {
        ...payload, repository: reused, pull_request: { ...pr, base: { repo: reused } },
      })).status, 204);
      assert.equal((await request(webhook.url, "pull_request", 11, payload)).status, 204);
      await assert.rejects(app.read(`repos/${repository}/pulls/42`, AbortSignal.timeout(5_000)), /authentication token unavailable/);
    } finally {
      await webhook.close();
    }
  } finally {
    store.close();
  }
});

for (const coldRead of ["installation", "access_tokens"]) {
  test(`the reconciliation deadline aborts a cold App ${coldRead} read`, async (t) => {
    const { store, tick, queue, advance } = fixture(t);
    const config = syntheticApp(t);
    assert.equal(queue("lifecycle", null), "accepted");
    advance(5_000);
    let abortObserved: Promise<boolean> | undefined;
    const app = createGitHubAppReader(config, [repository], store, async (url, options) => {
      if (String(url).endsWith(coldRead)) {
        assert(options?.signal instanceof AbortSignal);
        abortObserved = delay(10_000, false, { signal: options.signal }).catch(() => true);
        await abortObserved;
        throw new Error("fixture authentication request aborted");
      }
      assert.equal(String(url), `https://api.github.com/repos/${repository}/installation`);
      return Response.json(installation);
    });
    await tick(app.read, 750);
    assert(abortObserved);
    assert.equal(await abortObserved, true);
    assert.equal(store.listGitHubPrChecks()[0]?.rollupState, "error");
  });
}

test("a racing fallback head change creates a two-minute queue entry without webhook activity", async (t) => {
  const { store, tick, advance, now } = fixture(t);
  let prReads = 0;
  const checks = gitHubReading([], original, "failure");
  await tick(async (path) => path.endsWith("/pulls/42")
    ? { state: "open", head: { sha: ++prReads === 1 ? original : current } }
    : checks(path));
  assert.deepEqual(store.listGitHubPrWebhookTargets([repository], now() + 119_999, 4), []);
  assert.equal(store.listGitHubPrWebhookTargets([repository], now() + 120_000, 4)[0]?.number, 42);
  assert.equal(store.listGitHubPrChecks()[0]?.failedChecks, 0);
  advance(120_000);
  await tick(gitHubReading([], current, "success"));
  assert.deepEqual(store.listGitHubPrActivity(0, 10).map(({ rollupState, reviewActivity, commentActivity }) =>
    [rollupState, reviewActivity, commentActivity]), [["pending", false, false], ["success", false, false]]);
});

for (const watching of [false, true]) {
  test(`bounded fallback recovers a dropped reopen with watching ${watching ? "on" : "off"}`, async (t) => {
    const { store, tick, advance, now, queue } = fixture(t, { state: "closed", watching });
    const readView = async (route: string) => {
      const result = await dispatchPlatformRequest(store, "GET", route, async () => assert.fail("Expected a read"));
      assert.equal(result.status, 200);
      return (result.body as { repository: string; state: string; watching?: boolean }[])
        .filter((row) => row.repository === repository);
    };
    const assertState = async (state: string) => {
      const links = await readView(`/v1/prs?state=${state}`);
      assert.deepEqual(links.map((row) => [row.state, row.watching]), [[state, watching], [state, watching]]);
      assert.deepEqual((await readView(`/v1/github/prs?state=${state}`)).map((row) => row.state), [state]);
    };

    await tick(async (path) => {
      assert(path.endsWith("/pulls/42"));
      return { state: "closed", head: { sha: original } };
    });
    await assertState("closed");
    // T3 can still say open when the next GitHub read fails.
    link(store, { state: "open", watching, at: now() + 1 });
    assert.equal(queue("lifecycle", null), "accepted");
    advance(5_000);
    await tick(async () => { throw new GitHubHttpError(503); });
    await assertState("closed");
    assert.equal(evaluatePolicyAndHealth(store, { now: new Date(now()) }).events.some(({ ruleCode }) => ruleCode === "pr_green_ci"), false);

    advance(120_000);
    link(store, { state: "closed", watching, at: now() });
    await tick(async () => ({ state: "closed", head: { sha: original } }));
    advance(14 * 60_000);
    await tick(async () => assert.fail("Closed target reconciliation is bounded by the fallback interval"));
    advance(60_000);
    await tick(gitHubReading([], current));
    await assertState("open");

    advance(15 * 60_000);
    link(store, { state: "open", watching, at: now() });
    await tick(async (path) => {
      if (path.endsWith("/pulls/42")) {
        return { state: "closed", merged: true, merged_at: new Date(now() - 1).toISOString(), head: { sha: current } };
      }
      throw new GitHubHttpError(503);
    });
    await assertState("merged");
    assert.equal(store.listGitHubPrChecks()[0]?.rollupState, "error");
    assert.equal(evaluatePolicyAndHealth(store, { now: new Date(now()) }).events.some(({ ruleCode }) => ruleCode === "pr_green_ci"), false);
    const lane = store.createLane({ slug: "fixture", name: "Fixture" });
    assert.deepEqual(store.listLaneGitHubThreadPrs(lane, ["example-repo"])
      .filter((row) => row.repository === repository).map((row) => [row.state, row.watching]),
    [["open", watching], ["open", watching]]);
  });
}

test("the observer publishes a draft's failed check while its rollup stays pending", async (t) => {
  const { store, tick, advance, now } = fixture(t);
  const read = (failed: boolean) => async (path: string) => {
    if (path.endsWith("/pulls/42")) return { state: "open", draft: true, head: { sha: original } };
    if (path.includes("/check-runs")) {
      return { check_runs: [failed ? { status: "completed", conclusion: "failure" } : { status: "queued" }] };
    }
    return { statuses: [{ state: "pending" }] };
  };
  await tick(read(false));
  advance(15 * 60_000);
  await tick(read(true));
  assert.deepEqual(store.listGitHubPrActivity(0, 10).map(({ rollupState, failedChecks }) =>
    [rollupState, failedChecks]), [["pending", 0], ["pending", 1]]);
  const snapshot = store.listGitHubPrChecks()[0];
  assert.equal(snapshot?.isDraft, true);
  assert.equal(snapshot?.failedChecks, 1);
  assert.equal(snapshot?.consecutiveFailures, 0);
  assert.equal(evaluatePolicyAndHealth(store, { now: new Date(now()) }).events.some(({ ruleCode }) => ruleCode === "pr_green_ci"), false);
});
