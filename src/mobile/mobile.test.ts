import assert from "node:assert/strict";
import { test } from "node:test";
import { dispatchPlatformRequest } from "../platform/api.ts";
import type { readSpendSummary } from "../platform/budget-observer.ts";
import type { readLaneDetail } from "../platform/lane-detail.ts";
import type { readPlatformHealth } from "../platform/policy-observer.ts";
import { PlatformStore } from "../platform/store.ts";
import type { Decision, FactoryRangeMetrics, Goal, Lane } from "../platform/types.ts";
import { createMobileClient, loadWithCache } from "./api-client.ts";
import type { MobileFetch } from "./api-client.ts";
import { evaluateWriteGate, formatOfflineBanner, readSnapshot, saveSnapshot, signOut } from "./offline-cache.ts";
import type { KeyValueStore, SecretStore, Snapshot } from "./offline-cache.ts";
import { toMobileDecision } from "./types.ts";
import type { DecisionDto, FactoryDto, HealthSummaryDto, LaneActivityDto, LaneDetailDto, LaneDto, SpendSummaryDto } from "./types.ts";
import { buildAnalyticsViewModel, buildHomeViewModel, buildLaneDetailViewModel, buildSettingsViewModel } from "./view-models.ts";

const timestamp: string = "2026-12-04T12:05:00.000Z";
const context: Parameters<typeof buildHomeViewModel>[1] = { now: Date.parse(timestamp) + 5 * 60_000, savedAt: timestamp, source: "cache" };

function fixtureDecision(fields: Partial<Decision> = {}): Decision {
  return {
    id: "release", laneId: null, authority: "owner", category: "release", urgency: "blocking_today", status: "pending",
    title: "Release approval", recommendation: "Ship after the smoke check.", options: [],
    evidence: null, requestedBy: "Platform", decidedBy: null, answer: null, rationale: null, supersededById: null,
    chosenOption: null, followUpGoalId: null, followUpGoalStatus: null,
    createdAt: timestamp, decidedAt: null, ...fields,
  };
}

function memoryStore(): KeyValueStore {
  const entries: Map<string, string> = new Map();
  return {
    getItem: async (key: string): Promise<string | null> => entries.get(key) ?? null,
    setItem: async (key: string, value: string): Promise<void> => { entries.set(key, value); },
    getAllKeys: async (): Promise<string[]> => [...entries.keys()],
    removeItem: async (key: string): Promise<void> => { entries.delete(key); },
  };
}

function dispatchFetch(store: PlatformStore, paths: string[]): MobileFetch {
  return async (target: string, options: Parameters<MobileFetch>[1]): ReturnType<MobileFetch> => {
    const url = new URL(target);
    const path: string = url.pathname + url.search;
    paths.push(path);
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    assert.equal(options.credentials, "omit");
    assert.equal(options.headers["X-Test-Read"], "fixture");
    const result = await dispatchPlatformRequest(store, options.method, path, async (): Promise<never> => {
      throw new Error("GET should never read a request body");
    });
    const encoded: string = JSON.stringify(result.body);
    return { status: result.status, json: async (): Promise<unknown> => JSON.parse(encoded) as unknown };
  };
}

test("mobile DTOs agree with the real platform GET responses through JSON", async (): Promise<void> => {
  const store: PlatformStore = PlatformStore.open(":memory:", { now: (): string => timestamp });
  try {
    const lane: Lane = store.createLane({ slug: "platform", name: "Platform" });
    const goal: Goal = store.setGoal({ laneId: lane.id, statement: "Ship the preview", metricName: "Screens", metricTarget: 4 });
    const decision: Decision = store.createDecision({
      authority: "owner", category: "release", urgency: "blocking_today", title: "Release the preview",
      recommendation: "Ship", requestedBy: "Platform", laneId: lane.id,
      options: [{ label: "Ship", recommended: true }], evidence: { notes: "https://example.invalid/release" },
    });
    const paths: string[] = [];
    const client = createMobileClient({
      baseUrl: "https://example.invalid", fetchImpl: dispatchFetch(store, paths),
      getAuthHeaders: async (): Promise<Record<string, string>> => ({ "X-Test-Read": "fixture" }),
    });

    const expectedDecision: DecisionDto = decision;
    const wireDecisions: Decision[] = await client.getDecisions();
    assert.deepEqual(wireDecisions, [expectedDecision]);
    assert.deepEqual(toMobileDecision(expectedDecision), { ...decision, updatedAt: timestamp, recommended: "Ship" });

    const expectedLane: LaneDto = lane;
    const wireLanes: Lane[] = await client.getLanes();
    assert.deepEqual(wireLanes, [expectedLane]);
    const expectedDetail: LaneDetailDto = { ...lane, goal };
    assert.deepEqual(await client.getLaneDetail("platform"), expectedDetail);
    const activity: LaneActivityDto = await client.getLaneActivity("platform");
    const wireActivity: ReturnType<typeof readLaneDetail> = activity;
    assert.deepEqual(wireActivity.goal, goal);
    assert.deepEqual(wireActivity.prs, []);
    assert.deepEqual(wireActivity.activeRuns, []);
    assert.equal(wireActivity.context, null);
    assert.deepEqual(await client.getGoals(), [goal]);

    const factory: FactoryDto = await client.getFactory("7d");
    const wireFactory: FactoryRangeMetrics = factory;
    assert.equal(wireFactory.range, "7d");
    assert.ok("pricedUsd" in wireFactory.spend);
    assert.ok("cardPrompts" in wireFactory.ownerInteractionsPerUnit);
    assert.ok(wireFactory.series.length > 0);
    assert.ok(wireFactory.series.every((bucket: FactoryRangeMetrics["series"][number]): boolean => "cardPrompts" in bucket));
    assert.ok(Array.isArray(factory.sourceFreshness));

    const spend: SpendSummaryDto = await client.getSpendSummary();
    const wireSpend: ReturnType<typeof readSpendSummary> = spend;
    assert.equal(wireSpend.period, "daily");
    assert.equal(spend.lanes?.[0]?.laneId, lane.id);
    assert.ok(Array.isArray(spend.providerFreshness));

    const health: HealthSummaryDto = await client.getHealthSummary();
    const wireHealth: ReturnType<typeof readPlatformHealth> = health;
    assert.deepEqual(wireHealth.hosts, []);
    assert.ok("window30d" in health.availability);
    assert.ok("shortSha" in health.build);
    assert.ok(Array.isArray(health.sourceFreshness));
    assert.deepEqual((await client.getAdoption()).products, []);
    assert.deepEqual(paths, [
      "/v1/decisions?status=pending&authority=owner", "/v1/lanes", "/v1/lanes/platform",
      "/v1/lanes/platform/detail", "/v1/goals", "/v1/factory?range=7d",
      "/v1/spend/summary?period=daily&source=semon&rollupOnly=true&includeLanes=true", "/v1/health/summary", "/v1/adoption",
    ]);

    for (const field of ["goalCycleTime", "ciVerifiedMergeRate"] as const) {
      const partial: Partial<FactoryDto> = { ...factory };
      delete partial[field];
      const fetchImpl: MobileFetch = async (): ReturnType<MobileFetch> => ({
        status: 200, json: async (): Promise<unknown> => partial,
      });
      const incompleteClient = createMobileClient({
        baseUrl: "https://example.invalid", fetchImpl, getAuthHeaders: (): Record<string, string> => ({}),
      });
      await assert.rejects(incompleteClient.getFactory("7d"), /Unexpected Ostrom response/);
    }
  } finally {
    store.close();
  }
});

test("cache snapshots are isolated by account and wiped with secrets on sign-out", async (): Promise<void> => {
  const store: KeyValueStore = memoryStore();
  const cleared: string[] = [];
  const secretStore: SecretStore = { clear: async (id: string): Promise<void> => { cleared.push(id); } };
  const snapshot: Snapshot<string[]> = { savedAt: timestamp, data: ["release"] };
  await saveSnapshot(store, "a", "decisions", snapshot);
  await saveSnapshot(store, "a", "lanes/platform", { savedAt: timestamp, data: "Platform" });
  await saveSnapshot(store, "a:b", "decisions", { savedAt: timestamp, data: ["other"] });
  await store.setItem("theme", "dark");
  assert.deepEqual(await readSnapshot<string[]>(store, "a", "decisions"), snapshot);
  assert.deepEqual(await readSnapshot<string[]>(store, "a:b", "decisions"), { savedAt: timestamp, data: ["other"] });
  assert.ok((await store.getAllKeys()).includes("ostrom:v1:a:decisions"));
  await signOut("a", store, secretStore);
  assert.deepEqual(cleared, ["a"]);
  assert.deepEqual(await store.getAllKeys(), ["ostrom:v1:a%3Ab:decisions", "theme"]);
});

test("sign-out attempts both cleanup steps and propagates either failure", async (): Promise<void> => {
  for (const failedStep of ["cache", "secrets"] as const) {
    const failure: Error = new Error(`Could not clear ${failedStep}`);
    const cacheRemovals: string[] = [];
    const secretRemovals: string[] = [];
    const store: KeyValueStore = memoryStore();
    await saveSnapshot(store, "owner", "decisions", { savedAt: timestamp, data: ["release"] });
    const removeItem = store.removeItem;
    store.removeItem = async (key: string): Promise<void> => {
      cacheRemovals.push(key);
      if (failedStep === "cache") throw failure;
      await removeItem(key);
    };
    const secretStore: SecretStore = {
      clear: async (accountId: string): Promise<void> => {
        secretRemovals.push(accountId);
        if (failedStep === "secrets") throw failure;
      },
    };
    await assert.rejects(signOut("owner", store, secretStore), (error: unknown): boolean => error === failure);
    assert.deepEqual(cacheRemovals, ["ostrom:v1:owner:decisions"]);
    assert.deepEqual(secretRemovals, ["owner"]);
    assert.deepEqual(await store.getAllKeys(), failedStep === "cache" ? cacheRemovals : []);
  }
});

test("corrupt snapshots and unusable savedAt values are cache misses", async (): Promise<void> => {
  const store: KeyValueStore = memoryStore();
  for (const raw of ['{"data":', '{"data":["release"]}', '{"savedAt":"invalid","data":["release"]}']) {
    await store.setItem("ostrom:v1:owner:decisions", raw);
    assert.equal(await readSnapshot<string[]>(store, "owner", "decisions"), null, raw);
  }
});

test("write gate requires a refreshed pending decision and rejects stale state", (): void => {
  const decision = toMobileDecision(fixtureDecision());
  const online: boolean = true;
  const refreshedAfterReconnect: boolean = true;
  const matching = { online, refreshedAfterReconnect, decision, cachedDecision: decision };
  assert.deepEqual(evaluateWriteGate({ ...matching, online: false }), { allowed: false, reason: "Offline. Decisions are read-only." });
  assert.deepEqual(evaluateWriteGate({ ...matching, refreshedAfterReconnect: false }),
    { allowed: false, reason: "Refresh decisions after reconnecting." });
  assert.deepEqual(evaluateWriteGate(matching), { allowed: true });
  const newer: string = "2026-12-04T12:06:00.000Z";
  assert.match(gateReason(evaluateWriteGate({ ...matching, decision: { ...decision, updatedAt: newer } })), /stale/i);
  assert.match(gateReason(evaluateWriteGate({ ...matching, decision: { ...decision, status: "approved" } })), /stale/i);
  assert.match(gateReason(evaluateWriteGate({ ...matching, decision: null })), /stale/i);
  assert.match(gateReason(evaluateWriteGate({ ...matching, cachedDecision: { ...decision, status: "deferred" } })), /stale/i);
});

function gateReason(result: ReturnType<typeof evaluateWriteGate>): string {
  if (result.allowed) assert.fail("Expected the write gate to reject the decision.");
  return result.reason;
}

test("network failure falls back to the saved snapshot and UTC banner", async (): Promise<void> => {
  const store: KeyValueStore = memoryStore();
  let connected: boolean = true;
  const fetchImpl: MobileFetch = async (): ReturnType<MobileFetch> => {
    if (!connected) throw new TypeError("Network request failed");
    return { status: 200, json: async (): Promise<unknown> => [fixtureDecision()] };
  };
  const client = createMobileClient({ baseUrl: "http://127.0.0.1:3000", fetchImpl, getAuthHeaders: (): Record<string, string> => ({}) });
  const options = { store, accountId: "owner", resource: "decisions", load: client.getDecisions, now: (): Date => new Date(timestamp) };
  const fresh = await loadWithCache(options);
  assert.deepEqual(fresh, { data: [fixtureDecision()], savedAt: timestamp, offline: false });

  connected = false;
  assert.deepEqual(await loadWithCache(options), { ...fresh, offline: true });
  assert.deepEqual(await loadWithCache({ ...options, accountId: "different" }), { data: null, savedAt: null, offline: true });
  assert.equal(formatOfflineBanner(fresh.savedAt), "Offline · data from 12:05");
  assert.equal(formatOfflineBanner("2026-12-04T20:05:00+08:00"), "Offline · data from 12:05");
  assert.equal(formatOfflineBanner(null), "Offline · no cached snapshot");
  assert.equal(formatOfflineBanner("invalid"), "Offline · no cached snapshot");

  connected = true;
  const later: string = "2026-12-04T12:06:00.000Z";
  assert.equal((await loadWithCache({ ...options, now: (): Date => new Date(later) })).savedAt, later);
});

test("validates origins and surfaces HTTP and payload errors instead of using stale data", async (): Promise<void> => {
  const store: KeyValueStore = memoryStore();
  await saveSnapshot(store, "owner", "decisions", { savedAt: timestamp, data: [fixtureDecision()] });
  const fetchImpl: MobileFetch = async (): ReturnType<MobileFetch> => ({
    status: 401, json: async (): Promise<unknown> => ({ error: "Sign in", code: "authentication_required" }),
  });
  const getAuthHeaders = (): Record<string, string> => ({});
  for (const baseUrl of ["http://example.invalid", "ftp://localhost", "https://user:secret@example.invalid", "https://example.invalid/v1"]) {
    assert.throws((): void => { createMobileClient({ baseUrl, fetchImpl, getAuthHeaders }); }, /HTTPS origin/);
  }
  const client = createMobileClient({ baseUrl: "http://localhost:3000", fetchImpl, getAuthHeaders });
  await assert.rejects(loadWithCache({ store, accountId: "owner", resource: "decisions", load: client.getDecisions }),
    { name: "MobileHttpError", status: 401, code: "authentication_required", message: "Sign in" });

  const badFetch: MobileFetch = async (): ReturnType<MobileFetch> => ({
    status: 200, json: async (): Promise<unknown> => [{ id: "partial" }],
  });
  const bad = createMobileClient({ baseUrl: "https://example.invalid", fetchImpl: badFetch, getAuthHeaders });
  await assert.rejects(bad.getDecisions(), /Unexpected Ostrom response/);
});

test("lane detail rejects invalid slugs before issuing a request", (): void => {
  let requests: number = 0;
  const fetchImpl: MobileFetch = async (): ReturnType<MobileFetch> => {
    requests += 1;
    return { status: 200, json: async (): Promise<unknown> => ({}) };
  };
  const client = createMobileClient({
    baseUrl: "https://example.invalid", fetchImpl, getAuthHeaders: (): Record<string, string> => ({}),
  });
  for (const slug of ["", "../platform", "platform/detail", "platform%2Fdetail", "x".repeat(129)]) {
    assert.throws((): void => { void client.getLaneDetail(slug); }, /Invalid lane slug/);
  }
  assert.equal(requests, 0);
});

test("Home shows owner-pending decisions with real options and safe evidence", (): void => {
  const decision: Decision = fixtureDecision({
    options: ["Wait", { title: "Ship (Recommended)", recommended: true, tradeoff: "Check smoke tests first." }, "Retract"],
    evidence: {
      releaseNotes: "https://example.invalid/notes",
      checklist: { url: "http://example.invalid/check", label: "Checklist" },
      script: "javascript:alert(1)", data: "data:text/plain,secret",
      credentials: "https://user:secret@example.invalid/private", relative: "//example.invalid/notes",
    },
  });
  const model = buildHomeViewModel({
    decisions: [decision, fixtureDecision({ id: "chief", authority: "chief_pm" }), fixtureDecision({ id: "done", status: "approved" }),
      fixtureDecision({ id: "no-options" }), fixtureDecision({ id: "invalid-options", options: [{}] })],
    lanes: [], goals: [], health: null,
  }, context);
  assert.deepEqual(model.attention.cards.map(({ id }: { id: string }): string => id), ["release", "no-options", "invalid-options"]);
  const card = model.attention.cards[0];
  assert.ok(card);
  assert.equal(card.recommendation, decision.recommendation);
  assert.equal(card.reply, "Reply…");
  assert.equal(card.defer, "Defer");
  assert.match(card.subtitle, /5 min old · On-device cache · Decision inbox/);
  assert.deepEqual(card.options, [
    { label: "Ship", detail: "Check smoke tests first.", recommended: true, kind: "option" },
    { label: "Wait", detail: null, recommended: false, kind: "option" },
  ]);
  assert.deepEqual(card.evidence, [
    { label: "release Notes", url: "https://example.invalid/notes" },
    { label: "Checklist", url: "http://example.invalid/check" },
  ]);
  assert.deepEqual(model.attention.cards[1]?.options.map(({ label }: { label: string }): string => label), ["Approve", "Reject"]);
  assert.deepEqual(model.attention.cards[2]?.options, []);
  assert.doesNotMatch(JSON.stringify(model), /retract/i);
});

test("Home promotes recommended options and strips leading, inline and trailing markers", (): void => {
  const examples: ReadonlyArray<readonly [string, string]> = [
    ["(Recommended) Ship", "Ship"], ["Ship (recommended) now", "Ship now"], ["Ship (Recommended)", "Ship"],
  ];
  for (const [option, label] of examples) {
    const decision: Decision = fixtureDecision({ options: ["Wait", option] });
    const model = buildHomeViewModel({ decisions: [decision], lanes: [], goals: [], health: null }, context);
    assert.deepEqual(model.attention.cards[0]?.options, [
      { label, detail: null, recommended: true, kind: "option" },
      { label: "Wait", detail: null, recommended: false, kind: "option" },
    ], option);
  }
});

test("Pulse shows active lanes and their current weekly goals", (): void => {
  const active: Lane = {
    id: "lane-id", slug: "platform", name: "Platform", status: "active",
    ownerAgentId: null, createdAt: timestamp, updatedAt: timestamp, priorityRank: 1,
    role: "lane", ownerHost: null, ownerEnvId: null, ownerThreadId: null, ownerHarness: null, group: null, parkedReason: null,
    projectPaths: [], repositories: [], silentThresholdHours: null,
  };
  const paused: Lane = { ...active, id: "paused-id", slug: "paused", status: "paused" };
  const goal: Goal = {
    id: "goal", laneId: active.id, statement: "Ship four screens", metricName: "Screens", metricCurrent: 2, metricTarget: 4,
    metricUnit: null, metricSource: null, approvedDecisionId: null, completedAt: null, weekStart: "2026-11-30", weeklyPlan: null, updatedAt: timestamp,
  };
  const model = buildHomeViewModel({ lanes: [active, paused], goals: [goal], decisions: [], health: null }, context);
  assert.equal(model.pulse.rows.length, 1);
  assert.equal(model.pulse.rows[0]?.goal, goal.statement);
  const invalidDateModel = buildHomeViewModel(
    { lanes: [active], goals: [goal], decisions: [], health: null },
    { ...context, savedAt: "invalid" },
  );
  assert.equal(invalidDateModel.pulse.rows[0]?.goal, goal.statement);
  assert.equal(buildLaneDetailViewModel({ ...active, goal }, null, context).results.value, "Screens · 2 of 4");
});

test("Analytics shows no snapshot for missing spend even when the cache has a timestamp", (): void => {
  const analytics = buildAnalyticsViewModel({ lanes: [], factory: null, spend: null, adoption: null }, context);
  assert.equal(analytics.sections.spend[0]?.subtitle, "No snapshot · On-device cache · Semon spend");
  assert.equal(analytics.sections.spend[1]?.subtitle, "No snapshot · On-device cache · Semon spend");
});

test("Analytics populates Spend, Throughput, Quality and Adoption as its only tabs", (): void => {
  const lane: LaneDto = {
    id: "platform-id", slug: "platform", name: "Platform", status: "active", ownerAgentId: null,
    createdAt: timestamp, updatedAt: timestamp, priorityRank: 1,
    role: "lane", ownerHost: null, ownerEnvId: null, ownerThreadId: null, ownerHarness: null, group: null, parkedReason: null,
    projectPaths: [], repositories: [], silentThresholdHours: null,
  };
  const input: Parameters<typeof buildAnalyticsViewModel>[0] = {
    lanes: [lane],
    factory: {
      to: timestamp, series: [{ label: "Fri", pricedUsd: 6.5 }], spend: { pricedUsd: 32.5, unpricedShare: 0.25 },
      ownerInteractionsPerUnit: { completedGoals: 1, mergedPrs: 4 }, weeklyGoalsHit: { rate: 0.75 },
      goalCycleTime: { medianHours: 9.5 }, ciFailureRate: { rate: 0.2, observedPrs: 5 }, ciVerifiedMergeRate: { rate: 0.8 },
    },
    spend: { observedAt: timestamp, preferredUsd: 6.5, coverage: "complete",
      lanes: [{ laneId: lane.id, preferredUsd: 3.25, coverage: "complete" }] },
    adoption: { observedAt: timestamp, products: [{
      latest: { slug: "ostrom", name: "Ostrom", stars: 12, npmDownloads7d: 50 }, views7d: 25,
    }] },
  };
  const analytics = buildAnalyticsViewModel(input, context);
  const sections: string[] = ["spend", "throughput", "quality", "adoption"];
  assert.deepEqual(analytics.tabs, sections);
  assert.deepEqual(Object.keys(analytics.sections), sections);
  assert.deepEqual(analytics.sections.spend[0]?.metrics, [
    { label: "Estimated today", value: "$6.50" }, { label: "7-day priced spend", value: "$32.50" },
  ]);
  assert.deepEqual(analytics.sections.spend[0]?.bars, [{ label: "Fri", value: 6.5 }]);
  assert.deepEqual(analytics.sections.spend[1]?.metrics, [{ label: "Platform", value: "$3.25" }]);
  assert.deepEqual(analytics.sections.spend[2]?.metrics, [{ label: "Unpriced activity", value: "25.0%" }]);
  assert.deepEqual(analytics.sections.throughput[0]?.metrics, [
    { label: "Goals done", value: "1" }, { label: "PRs merged", value: "4" },
    { label: "Weekly goals met", value: "75.0%" }, { label: "Median goal cycle", value: "9.5 hr" },
  ]);
  assert.deepEqual(analytics.sections.quality[0]?.metrics, [
    { label: "CI failure rate", value: "20.0%" }, { label: "CI-verified merges", value: "80.0%" },
    { label: "PRs with CI observations", value: "5" },
  ]);
  assert.deepEqual(analytics.sections.adoption[0]?.metrics, [
    { label: "GitHub stars", value: "12" }, { label: "GitHub views · 7 days", value: "25" },
    { label: "npm downloads · 7 days", value: "50" },
  ]);
});

test("Settings shows appearance, availability, account status and build metadata", (): void => {
  const health: NonNullable<Parameters<typeof buildSettingsViewModel>[1]> = {
    generatedAt: timestamp, hosts: [], availability: { targetPct: 99, window30d: { uptimePct: 98.5 } },
    build: { shortSha: "abcdef0", sha: null, committedAt: null },
  };
  const settings = buildSettingsViewModel("dark", health, context);
  assert.equal(settings.appearance.value, "dark");
  assert.deepEqual(settings.availability, {
    value: "98.5%", target: 99, subtitle: "5 min old · On-device cache · Fleet health",
  });
  assert.equal(settings.account.status, "Read-only preview — sign-in pending");
  assert.equal(settings.build.version, "1.0.0-m1");
  assert.equal(settings.build.server, "abcdef0");
  const unavailable = buildSettingsViewModel("system", null, context);
  assert.deepEqual(unavailable.availability, {
    value: "Unavailable", target: null, subtitle: "No snapshot · On-device cache · Fleet health",
  });
  assert.equal(unavailable.build.server, null);
});
