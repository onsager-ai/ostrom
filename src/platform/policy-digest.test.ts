import assert from "node:assert/strict";
import { test } from "node:test";

import { adoptionSnapshot, blueskyPost, blueskyProfile, vercelPageView } from "./adoption.fixture.ts";
import { generateOwnerDigest } from "./digest.ts";
import { evaluatePolicyAndHealth, isOwnerPageAlert } from "./policy-observer.ts";
import { PlatformStore } from "./store.ts";

const now = "2026-11-27T13:00:00.000Z";
const earlier = "2026-11-27T12:00:00.000Z";

test("pluralizes the counts in the owner digest summary", () => {
  const store = PlatformStore.open(":memory:", { now: () => now });
  try {
    const summary = () => generateOwnerDigest(store, { window: "01:00Z", now }).summary;
    store.recordPolicyEvent({ ruleCode: "two_failure_stop", summary: "Repeated run failure" });
    assert.equal(summary(), "0 pending owner decisions · 0 stalled runs · 0 open waits · 1 policy alert");
    store.recordPolicyEvent({ ruleCode: "authority_routing", summary: "Authority mismatch" });
    assert.equal(summary(), "0 pending owner decisions · 0 stalled runs · 0 open waits · 2 policy alerts");
  } finally {
    store.close();
  }
});

test("observes failures and authority mismatches once, reports health, and generates deterministic digests", () => {
  const store = PlatformStore.open(":memory:", { now: () => now });
  try {
    const lane = store.createLane({ name: "Delivery", slug: "delivery" });
    store.setGoal({ laneId: lane.id, statement: "Ship updates weekly", metricName: "Releases", metricCurrent: 1,
      metricTarget: 2, weeklyPlan: ["Ship the API"] });
    const decision = (id: string, category: "owner_action" | "spending" | "routine", authority: "owner" | "chief_pm",
      urgency: "incident" | "digest" | "blocking_today") => store.createDecision({
      id, category, authority, urgency, laneId: lane.id, requestedBy: "Manager",
      title: id, recommendation: "Proceed", evidence: { required: true },
    });
    decision("owner-digest", "owner_action", "owner", "digest");
    decision("owner-now", "owner_action", "owner", "incident");
    const mismatch = decision("bad-routing", "spending", "chief_pm", "blocking_today");
    decision("routine", "routine", "chief_pm", "digest");
    const hostId = "east";
    store.upsertT3HostState({ hostId, label: "East", mcpUrl: "https://t3.example/mcp", originNamespace: null,
      connectionState: "stale", tokenExpiresAt: "2026-12-04T13:00:00.000Z" });
    store.recordT3Wait({ hostId, threadId: "thread", requestId: "q", kind: "user_input", questions: [{ question: "Continue?" }], occurredAt: earlier });
    store.recordT3Wait({ hostId, threadId: "thread", requestId: "a", kind: "approval", questions: null, occurredAt: earlier });
    store.recordT3PrWake({ hostId, threadId: "thread", prHost: "forge.example", repository: "org/repo", number: 4,
      outcome: "completed", summary: "CI passed", occurredAt: earlier, watchEnded: true });
    const agent = store.upsertAgent({ id: "worker", label: "Worker", role: "worker", connectorKind: "t3", hostId,
      laneId: lane.id, externalRef: "environment/thread", status: "active", lastSeenAt: earlier });
    const run = { agentId: agent.id, laneId: lane.id, hostId, connectorKind: "t3" as const, startedAt: earlier };
    store.upsertRun({ ...run, id: "fail-a", externalRunRef: "a", status: "failed", completedAt: "2026-11-27T12:05:00.000Z" });
    store.upsertRun({ ...run, id: "fail-b", externalRunRef: "b", status: "failed", completedAt: "2026-11-27T12:10:00.000Z" });
    store.upsertRun({ ...run, id: "stall", externalRunRef: "c", status: "running", failureCount: 2 });
    store.recordFriction({ kind: "owner_intervention", summary: "Owner clarified the scope" });

    const options = { now };
    const observed = evaluatePolicyAndHealth(store, options);
    assert.deepEqual(observed.events.map((event) => event.ruleCode), ["two_failure_stop", "two_failure_stop", "authority_routing"]);
    assert.equal(observed.stalledRuns[0]?.id, "stall");
    assert.equal(observed.unhealthyHosts[0]?.hostId, hostId);
    assert.equal(observed.tokenExpiryWarnings[0]?.remainingMs, 7 * 86_400_000);
    assert.equal(observed.waits.length, 2);
    assert(store.hasOpenPolicyEvent("authority_routing", mismatch.id));
    assert(store.hasOpenPolicyEvent("two_failure_stop", "streak:worker:fail-b"));
    assert.deepEqual(observed.events.find((event) => event.summary === "Worker failed two consecutive runs")?.detail,
      { agentId: "worker", runIds: ["fail-a", "fail-b"] });
    assert.deepEqual(evaluatePolicyAndHealth(store, options).events, []);
    assert.equal(store.listFriction({ status: "open" }).length, 3);
    evaluatePolicyAndHealth(store, { now, markStalled: true });
    assert.equal(store.listRuns().find((item) => item.id === "stall")?.status, "stalled");

    const digest = generateOwnerDigest(store, { window: "weekly", now });
    assert.deepEqual(digest, generateOwnerDigest(store, { window: "weekly", now }));
    assert.deepEqual(digest.sections.factory, store.readFactoryMetrics(now));
    assert(digest.markdown.includes("### Factory\n\n- Owner interactions / shipped unit: — · 25.0/day total "
      + "(0 typed + 1 cards + 0 secrets; 0.04d observed since 2026-11-27) · 25.0/day decision prompts vs S5 53/day (Brief #17) "
      + "· 0 merged PRs + 0 goals = 0 shipped units · pending-wait fallback"));
    assert.match(digest.markdown, /Weekly goals hit · 0\/1 · 0%/);
    assert.match(digest.markdown, /Goal cycle time · — · n=0 completed \(14d\)/);
    assert.match(digest.markdown, /CI failure rate · — · 0\/0 failed · 0\/0 observed · 0 2-fail stops/);
    assert.match(digest.markdown, /Escalations \/ unit · — · 1 prompt \+ 2 decisions \+ 3 owner alerts/);
    assert.match(digest.markdown, /CI-verified merges · — · 0\/0 CI pass · 0\/0 observed\n/);
    assert.deepEqual(digest.sections.decisions.slice(0, 2).map((item) => item.id), ["owner-now", "bad-routing"]);
    assert.equal(digest.sections.openFrictionCount, 3);
    assert.equal(digest.sections.interventionsByDay.length, 7);
    assert.deepEqual(digest.sections.interventionsByDay.at(-1), { day: "2026-11-27", count: 1 });
    assert.equal(digest.sections.ownerQuestionCardsByDay.length, 7);
    assert.deepEqual(digest.sections.ownerQuestionCardsByDay.at(-1), { day: "2026-11-27", count: 1 });
    assert.deepEqual(digest.sections.ownerQuestionCardsByDay.at(-2), { day: "2026-11-26", count: 0 });
    const dailyDigest = generateOwnerDigest(store, { window: "01:00Z", now });
    assert.deepEqual(dailyDigest.sections.ownerQuestionCardsByDay, [
      { day: "2026-11-26", count: 0 }, { day: "2026-11-27", count: 1 },
    ]);
    assert.equal(digest.sections.spend.status, "unavailable");
    assert.equal(digest.sections.spend.coverage, "unknown");
    for (const entry of ["owner-now", "Ship updates weekly", "unapproved", "stalled", "authority_routing", "two_failure_stop",
      "Open friction items: 3", "Spend: unavailable", "Continue?", "CI passed"]) assert(digest.markdown.includes(entry), entry);
    assert(digest.markdown.includes("Owner question cards by day: 2026-11-21 (0), 2026-11-22 (0), 2026-11-23 (0), 2026-11-24 (0), 2026-11-25 (0), 2026-11-26 (0), 2026-11-27 (1)."));

    store.expireDecision(mismatch.id, { actor: "Manager" });
    store.upsertRun({ ...run, id: "success", externalRunRef: "success", status: "completed",
      startedAt: "2026-11-27T12:11:00.000Z", completedAt: "2026-11-27T12:12:00.000Z" });
    evaluatePolicyAndHealth(store, options);
    assert.equal(store.hasOpenPolicyEvent("authority_routing", mismatch.id), false);
    assert.equal(store.hasOpenPolicyEvent("two_failure_stop", "streak:worker:fail-b"), false);
  } finally {
    store.close();
  }
});

test("the Factory digest reports separate interaction rates and flags low coverage on both CI metrics", (t) => {
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  const hostId = "east";
  const threadId = "thread";
  store.reconcileT3Host({ hostId, label: "East", mcpUrl: "https://t3.example/mcp", originNamespace: null,
    connectionState: "connected" }, [{ threadId, runs: [],
    agent: { id: "worker", label: "Worker", role: "worker", connectorKind: "t3", hostId, externalRef: threadId, status: "idle" },
    prs: [{ hostId, threadId, prHost: "github.com", repository: "org/repo", number: 1, url: "", source: "watch",
      state: "merged", watching: false, title: null, headBranch: null, baseBranch: null, isDraft: false }],
  }], { observedAt: earlier });
  store.setThreadPrMergedAt("github.com", "org/repo", 1, earlier);
  store.upsertOwnerInteractionRollup({ hostId, coverageStartAt: "2026-11-26T13:00:00Z", days: [
    { day: "2026-11-27", typedMessages: 5, cardAnswers: 3, secretPrompts: 4, secretSaved: 1 },
  ] });
  const { markdown } = generateOwnerDigest(store, { window: "13:00Z", now });
  assert(markdown.includes("Owner interactions / shipped unit: 12.00 · 12.0/day total "
    + "(5 typed + 3 cards + 4 secrets; 1d observed since 2026-11-26) · 7.0/day decision prompts vs S5 53/day (Brief #17) "
    + "· 1 merged PR + 0 goals = 1 shipped unit"));
  assert.match(markdown, /CI failure rate · — · 0\/0 failed · 0\/1 observed, low coverage <80% · 0 2-fail stops/);
  assert.match(markdown, /CI-verified merges · — · 0\/0 CI pass · 0\/1 observed, low coverage <80%/);
});

test("routes goal_stale to Chief PM triage without counting it as an owner policy alert", () => {
  const store = PlatformStore.open(":memory:", { now: () => now });
  try {
    store.recordPolicyEvent({ ruleCode: "goal_stale", summary: "Delivery: no recorded goal update for 24h",
      detail: { routeTo: "chief_pm", ownerPage: false } });
    const digest = generateOwnerDigest(store, { window: "01:00Z", now });
    assert.equal(digest.summary, "0 pending owner decisions · 0 stalled runs · 0 open waits · 0 policy alerts");
    assert.equal(digest.sections.policyAlerts.length, 1);
    assert(digest.markdown.includes("### Chief PM triage (not owner page)\n\n- goal_stale · Delivery: no recorded goal update for 24h"),
      digest.markdown);
  } finally {
    store.close();
  }
});

test("routes PR CI to the lane Manager and keeps repeated failures on the owner page", () => {
  const store = PlatformStore.open(":memory:", { now: () => now });
  try {
    store.recordPolicyEvent({ ruleCode: "pr_green_ci", summary: "Delivery: checks failed",
      detail: { routeTo: "lane_manager", ownerPage: false } });
    const singleFailure = generateOwnerDigest(store, { window: "01:00Z", now });
    assert.equal(singleFailure.summary, "0 pending owner decisions · 0 stalled runs · 0 open waits · 0 policy alerts");
    assert.equal(singleFailure.sections.policyAlerts.length, 1);
    assert(singleFailure.markdown.includes("### Lane Manager alerts (not owner page)\n\n- pr_green_ci · Delivery: checks failed"));

    store.recordPolicyEvent({ ruleCode: "two_failure_stop", summary: "Delivery: still red after two heads" });
    const repeatedFailure = generateOwnerDigest(store, { window: "01:00Z", now });
    assert.match(repeatedFailure.summary, /1 policy alert$/);
    assert(repeatedFailure.markdown.includes("two_failure_stop · Delivery: still red after two heads"));
  } finally {
    store.close();
  }
});

test("digest reminders stay open through policy evaluation and appear only in the reminder section", (t) => {
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  const source = "check-in";
  const summary = "Review *draft* notes";
  const { reminders } = store.syncDigestReminders({ source, reminders: [{ key: "review", summary }] });
  const observed = evaluatePolicyAndHealth(store, { now });
  assert.deepEqual(observed.events, []);
  assert.deepEqual(observed.policyAlerts, reminders);
  assert.deepEqual(store.listDigestReminders(source), reminders);
  assert.deepEqual(observed.policyAlerts.filter(isOwnerPageAlert), []);
  assert.deepEqual(observed.pendingOwnerDecisions, []);
  assert.deepEqual(store.listFriction(), []);

  const options = { window: "01:00Z", now } as const;
  const digest = generateOwnerDigest(store, options);
  assert.equal(digest.summary, "0 pending owner decisions · 0 stalled runs · 0 open waits · 0 policy alerts");
  assert.deepEqual(digest.sections.decisions, []);
  assert.equal(digest.sections.factory.ownerEscalationsPerOutput.ownerPageAlerts7d, 0);
  assert.ok(digest.markdown.includes("### Reminders (not owner page)\n\n- digest_reminder · Review \\*draft\\* notes"));

  store.syncDigestReminders({ source, reminders: [] });
  const cleared = generateOwnerDigest(store, options);
  assert.deepEqual(cleared.sections.policyAlerts, []);
  assert.ok(cleared.markdown.includes("### Reminders (not owner page)\n\nNone."));
  assert.ok(!cleared.markdown.includes("digest_reminder · Review"));
});

test("digest includes an adoption table with latest counts and week-over-week deltas", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const args = { window: "weekly", now: "2026-11-30T13:00:00Z" } as const;
  assert.doesNotMatch(generateOwnerDigest(store, args).markdown, /Open-source adoption/);
  store.recordAdoptionSnapshot(adoptionSnapshot("2026-11-23", { stars: 38, npmDownloads7d: 91 }), []);
  const latest = adoptionSnapshot("2026-11-30", { name: "Example | SDK", archived: true });
  store.recordAdoptionSnapshot(latest, []);
  const digest = generateOwnerDigest(store, args);
  assert.deepEqual(digest.sections.adoption.products[0]?.latest, { ...latest, historyDays: 0 });
  assert.match(digest.markdown, /### Open-source adoption/);
  assert.match(digest.markdown, /includes our own hosts\/CI, not adoption/);
  assert.match(digest.markdown, /Non-1P I\/PR 7d \(after exclusions; affiliation may be unknown\)\./);
  assert.match(digest.markdown, /Adoption signals: stars, unique visitors, and non-1P issues\/PRs/);
  assert.ok(digest.markdown.includes("| Example \\| SDK (archived) | 42 (+4) | 8 (0) | 19 (0) | 6 (0) | 87 (-4) | 3 (0) / 2 (0) |"));
});

test("digest includes published post counts, preserves missing counts, and escapes post text", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const args = { window: "13:00Z", now: "2026-11-30T13:00:00Z" } as const;
  assert.doesNotMatch(generateOwnerDigest(store, args).markdown, /Published posts/);
  store.recordPublishedPostSnapshots([blueskyProfile("2026-11-23", { followersCount: 119 })],
    [blueskyPost("2026-11-23", { likeCount: 9 })]);
  store.recordPublishedPostSnapshots([blueskyProfile()], [blueskyPost(undefined, { postText: "Launch | <example>" })]);
  const digest = generateOwnerDigest(store, args);
  assert.match(digest.markdown, /### Published posts\n\n- Bluesky · Example team · 2026-11-30 · 123 \(\+4\) followers/);
  assert.ok(digest.markdown.includes("Launch \\| \\<example\\> · 2026-11-20 · 12 (+3) likes · — reposts · 0 (0) replies · — quotes"));
  assert.equal(digest.sections.adoption.publishedPosts.posts[0]?.latest.viewsCount, null);
});

test("digest shows blog page views with escaped paths and unknown counts", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const args = { window: "13:00Z", now: "2026-11-30T13:00:00Z" } as const;
  assert.doesNotMatch(generateOwnerDigest(store, args).markdown, /Blog page views/);
  const requestPath = "/blog/<example>|page";
  store.recordPageViewSnapshots([
    vercelPageView("2026-11-23", { requestPath, pageviews7d: 9 }),
    vercelPageView(undefined, { requestPath, pageviews7d: 12, visitors7d: 0 }),
  ]);
  const { markdown } = generateOwnerDigest(store, args);
  assert.match(markdown, /### Blog page views\n\n\| Path \| Views 7d \| Visitors 7d \| Views \(day\) \|/);
  assert.ok(markdown.includes("| Example blog · /blog/\\<example\\>\\|page | 12 (+3) | 0 | — |"));
});
