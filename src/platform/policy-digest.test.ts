import assert from "node:assert/strict";
import { test } from "node:test";

import { adoptionSnapshot, blueskyPost, blueskyProfile, vercelPageView } from "./adoption.fixture.ts";
import { controlModelSpendFixture } from "./control-model-health.fixture.ts";
import { generateOwnerDigest } from "./digest.ts";
import { evaluatePolicyAndHealth, isOwnerPageAlert } from "./policy-observer.ts";
import { semonCommunicationFixture, semonSpendV2Fixture, semonTasksFixture } from "./semon-api.fixture.ts";
import { parseSemonSpendV2 } from "./semon-api.ts";
import { semonDigestCost, semonDigestCostWithBillingHeadline, semonDigestCostWithEstimates } from "./spend-digest-cost.fixture.ts";
import { PlatformStore } from "./store.ts";
import { spendWindow } from "./types.ts";

const now = "2026-11-27T13:00:00.000Z";
const earlier = "2026-11-27T12:00:00.000Z";
const promptBaseline = { perDay: 53, label: "Brief #17", source: null };

const semonSection = (markdown: string) => markdown.split("### Semon cost readout\n\n")[1]?.split("\n") ?? [];

test("the subscription projection status appears once in the weekly digest only", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const status = "Subscription quota and burn are pending Semon’s first verified projection.";
  for (const window of ["01:00Z", "13:00Z", "weekly"] as const) {
    const { markdown } = generateOwnerDigest(store, { window, now });
    assert.equal(markdown.split("\n").filter((line) => line === status).length, window === "weekly" ? 1 : 0);
  }
});

test("the live digest uses Semon's report time and never substitutes an old digest", (t) => {
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  store.recordSemonDigestCost(semonDigestCost());
  const lane = store.createLane({ slug: "example", name: "Example" });
  store.setGoal({ laneId: lane.id, statement: "Ship one", metricName: "Goals", metricTarget: 1 });
  store.completeGoal(lane.id);
  const report = parseSemonSpendV2(semonSpendV2Fixture(earlier));
  const weeklyAt = "2026-11-27T12:05:00.000Z";
  const weekly = parseSemonSpendV2(semonSpendV2Fixture(weeklyAt, { range: "7d" }));
  const digest = generateOwnerDigest(store, { window: "13:00Z", now,
    liveSpend: { today: report, "7d": weekly, "30d": report } });
  assert.match(digest.markdown, /Team monthly \(30d\) · Estimated USD 126 · as of 2026-11-27T12:00:00.000Z/);
  assert.match(digest.markdown, /Window spend ÷ goals finished \(not per-output cost\).*\$4\.00.*2026-11-27T12:05:00.000Z/);
  assert.match(digest.markdown, /Google AI Ultra/);
  assert.match(digest.markdown, /direct-api \/ api \$4/);
  assert.match(digest.markdown, /Codex · 50% used/);
  assert.match(digest.markdown, /End-of-day estimate from Semon.*2026-11-27T12:00:00.000Z/);
  assert.doesNotMatch(digest.markdown, /rollup paused/);
  const cold = generateOwnerDigest(store, { window: "weekly", now, liveSpend: { today: null, "7d": null, "30d": null } });
  assert.match(cold.markdown, /Spend: unavailable\./);
  assert.match(cold.markdown, /Semon cost readout unavailable\./);
  assert.doesNotMatch(cold.markdown, /rollup paused/);
});

test("the digest flags open actions from earlier retros without counting them as daily friction", (t) => {
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  const digest = () => generateOwnerDigest(store, { window: "13:00Z", now });
  const heading = "### Retro actions open across two retros";
  const correction = store.recordFriction({ kind: "correction", summary: "Clarify scope" });
  const first = store.recordFriction({ kind: "retro_action", id: "simplify-ci", summary: "Simplify CI",
    dueDate: "2026-11-26", retroDate: "2026-11-20" });
  const second = store.recordFriction({ kind: "retro_action", id: "review-timeouts", summary: "Review timeouts",
    retroDate: "2026-11-20" });
  store.recordFriction({ kind: "retro_action", summary: "Action with no retro date" });
  const initial = digest();
  assert.equal(initial.sections.openFrictionCount, 1);
  assert.deepEqual(initial.sections.topOpenFriction, correction);
  assert.deepEqual(initial.sections.staleRetroActions, []);
  assert(!initial.markdown.includes(heading));

  store.recordFriction({ kind: "retro_action", summary: "Action from the latest retro", retroDate: "2026-11-27", status: "kept" });
  const stale = digest();
  assert.deepEqual(stale.sections.staleRetroActions, [second, first]);
  assert(stale.markdown.includes(heading));
  assert(stale.markdown.includes("review-timeouts · Retro 2026-11-20 · no due date · Review timeouts"));
  assert(stale.markdown.includes("simplify-ci · Retro 2026-11-20 · Due 2026-11-26 · Simplify CI"));

  store.updateFriction(first.id, { status: "kept" });
  assert.deepEqual(digest().sections.staleRetroActions, [second]);
  store.updateFriction(second.id, { status: "reverted" });
  const closed = digest();
  assert.deepEqual(closed.sections.staleRetroActions, []);
  assert(!closed.markdown.includes(heading));
});

test("both daily digests render four Semon cost lines and use UTC merges from the canonical repository table", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  store.createLane({ name: "Agent Workbench", slug: "awb" });
  store.recordSemonDigestCost(semonDigestCost());
  const repository = "onsager-ai/agent-workbench";
  store.upsertGitHubMergedPrs([
    { repository, number: 1, mergedAt: "2026-12-02T00:00:00Z" },
    { repository: repository.toUpperCase(), number: 1, mergedAt: "2026-12-02T00:00:00Z" },
    { repository, number: 2, mergedAt: "2026-12-02T00:30:00Z" },
    { repository, number: 3, mergedAt: "2026-11-25T00:00:00Z" },
    { repository, number: 4, mergedAt: "2026-12-01T23:59:59Z" },
    { repository, number: 5, mergedAt: "2026-11-24T23:59:59Z" },
    { repository, number: 6, mergedAt: "2026-12-02T15:00:00Z" },
    { repository: "example/agent-workbench", number: 7, mergedAt: "2026-12-02T00:30:00Z" },
    { repository, number: 8, prHost: "github.example", mergedAt: "2026-12-02T00:30:00Z" },
  ]);

  const unrestricted = generateOwnerDigest(store, { window: "01:00Z", now: "2026-12-02T01:00:00Z" });
  assert.match(semonSection(unrestricted.markdown)[2]!, /agent-workbench \$2\.00 \(3 merged\)/);

  for (const window of ["01:00Z", "13:00Z"] as const) {
    const lines = semonSection(generateOwnerDigest(store, {
      window, now: `2026-12-02T${window.slice(0, 2)}:00:00Z`, digestMergeOwners: ["onsager-ai"],
      repoAliases: { awb: ["agent-workbench"] },
    }).markdown);
    assert.equal(lines.length, 4);
    assert.ok(lines.every((line) => line.endsWith("as of 2026-12-02T00:50:00.123456Z, rollup paused")));
    const [tokens, coverage, units, drivers] = lines as [string, string, string, string];
    assert.match(tokens, /300 tokens \(190 in \/ 50 out \/ 50 cache read \/ 10 cache write\), \$10\.00 vs 130 tokens, \$5\.00/);
    assert.match(tokens, /Lanes \(awb/);
    assert.match(tokens, /antigravity \/ gemini-pro.*claude \/ group\/auto-claude \(cache unknown\).*codex \/ gpt-6.2-sol/);
    assert.match(tokens, /snapshot fixture-snapshot · fact-step lag 10 min · repo known for 88.46% of step tokens · generated 2026-12-02T00:50:00.123456Z/);
    assert.match(coverage, /76.67% vs 92.31% prior 7 days/);
    assert.ok(coverage.includes("cache\\_unknown 30 tokens, antigravity\\_unpriced 40 tokens"));
    assert.doesNotMatch(coverage, /missing.rate|alias/);
    assert.ok(units.includes("awb $3.00 (2 merged) vs $7.00 (0.29 merged) · semon n/a (0 merged) vs n/a (0 merged)"));
    assert.ok(units.includes("unknown lane n/a (repo unattributed)"));
    assert.ok(drivers.includes("agent-workbench / codex / gpt-6.2-sol · $6.00 · priced"));
    assert.ok(drivers.includes("semon / codex / gpt-6.2-sol · $4.00 · priced"));
    assert.ok(drivers.includes("semon / antigravity / gemini-pro · unpriced · antigravity\\_unpriced"));
  }
  assert.deepEqual(semonSection(generateOwnerDigest(store, { window: "weekly", now: "2026-12-02T13:00:00Z" }).markdown), []);
});

test("daily digests date a prior-day Semon fallback and show one status line for missing or stale data", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const lines = (now: string) => semonSection(generateOwnerDigest(store, { window: "01:00Z", now }).markdown);
  assert.deepEqual(lines("2026-12-02T01:00:00Z"), ["- Semon cost readout unavailable. No snapshot has been recorded for this digest. · rollup paused (no rollup recorded)"]);
  store.recordSemonDigestCost(semonDigestCost("2026-12-01"));
  store.recordSemonDigestCost(semonDigestCost("2026-12-02", "2026-12-02T12:50:00Z"));
  store.upsertGitHubMergedPrs([
    { repository: "onsager-ai/agent-workbench", number: 1, mergedAt: "2026-12-01T15:00:00Z" },
    { repository: "onsager-ai/agent-workbench", number: 2, mergedAt: "2026-12-02T00:30:00Z" },
  ]);
  const fallback = lines("2026-12-02T01:00:00Z");
  assert.equal(fallback.length, 4);
  assert.match(fallback[0]!, /2026-12-01 UTC, prior-date snapshot/);
  assert.match(fallback[2]!, /agent-workbench \$6\.00 \(1 merged\) vs n\/a \(0 merged\)/);
  assert.match(lines("2026-12-02T13:00:00Z")[0]!, /2026-12-02 UTC vs prior 7-day daily average/);
  const stale = lines("2026-12-04T01:00:00Z");
  assert.equal(stale.length, 1);
  assert.ok(stale[0]!.endsWith("as of 2026-12-02T12:50:00Z, rollup paused"));
  assert.match(stale[0]!, /stale \(over 36 hours old\) · 2026-12-02 UTC · snapshot fixture-snapshot/);
});

test("the daily digest displays additive estimate views and pricing methods on the same four lines", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  store.recordSemonDigestCost(semonDigestCostWithEstimates());
  const lines = semonSection(generateOwnerDigest(store, { window: "13:00Z", now: "2026-12-02T13:00:00Z" }).markdown);
  assert.equal(lines.length, 4);
  assert.match(lines[0]!, /End-of-day list estimate \$288 at the current rate/);
  assert.match(lines[0]!, /Antigravity list equivalent \$6\.00 vs \$8\.00 per day.*Plan allocation \(Google AI Ultra\) \$0\.29 so far, \$8\.06 per full day/);
  assert.match(lines[1]!, /76.67% \(76.67% exact\) vs 92.31% \(92.31% exact\)/);
  assert.ok(lines[1]!.includes("Prior 7-day unpriced causes (antigravity\\_unpriced 70 tokens)"));
});

test("the daily digest leads with billing modes and retains spend ratios and quota headroom", (t) => {
  const now = "2026-12-02T13:00:00.000Z";
  const bucketObservedAt = "2026-12-02T11:20:00.000Z";
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  const report = semonDigestCostWithBillingHeadline();
  const antigravity_quota = { gemini_weekly_used_pct: 35.5, gemini_weekly_remaining_pct: 64.5,
    gemini_weekly_reset_utc: "2026-12-06T01:30:00Z", ag_quota_pct: 98 };
  store.recordSemonDigestCost({ ...report, antigravity_quota,
    eod_projection: { ...report.eod_projection, note: "End-of-day cash-burn projection $288 at the current rate." } });
  const digest = () => generateOwnerDigest(store, { window: "13:00Z", now });
  assert.match(digest().markdown, /\*\*Window spend ÷ goals finished \(not per-output cost\)\*\* · n\/a \(7-day Analytics Cost\) · rollup paused \(no rollup recorded\)/);

  store.upsertSpendRollup({ scopeKind: "team", scopeId: null, period: "daily", source: "semon", ...spendWindow("daily", now),
    observedAt: now, sessionCount: 1, unpricedCount: 0, incompleteCount: 0, usdEst: 24,
    sourceReportedUsd: null, billedUsd: null, coverage: "partial", snapshotId: null, asOf: null,
    buckets: [{ bucket: "2026-12-02", granularity: "day", source: "semon", pricedUsd: 24,
      pricedSteps: 1, unpricedSteps: 0, observedAt: bucketObservedAt }] });
  assert.match(digest().markdown, /\*\*Window spend ÷ goals finished \(not per-output cost\)\*\* · n\/a/);
  const lane = store.createLane({ name: "Delivery", slug: "delivery" });
  store.setGoal({ laneId: lane.id, statement: "Ship the API", metricName: "Releases", metricTarget: 1, weeklyPlan: [] });
  store.completeGoal(lane.id);

  const { markdown } = digest();
  const [cash, plans, usage, goalCost] = semonSection(markdown);
  assert.equal(cash, "- **Metered cash (access=api)** · 2026-12-02 UTC vs prior 7-day daily average · $0 vs $0.0002/day · magpie:openrouter $0 vs $0.0002/day" + ` · as of ${report.generated_at_utc}, rollup paused`);
  assert.equal(plans, "- **Subscription plan cost** · Google AI Ultra $250/mo ($8.06/day) · Copilot price not recorded · Kiro price not recorded · Codex price not recorded" + ` · as of ${report.generated_at_utc}, rollup paused`);
  assert.equal(usage, "- **Subscription usage (list-equivalent value)** · Antigravity $135.62 vs $118.25/day · Codex $162.79 vs $150.33/day · Copilot $0 vs unavailable · Kiro $6.77–$110.47" + ` · as of ${report.generated_at_utc}, rollup paused`);
  assert.equal(store.readFactoryMetricsForRange({ range: "7d" }, now).spend.costPerGoalDone, 24);
  assert.equal(goalCost, "- **Window spend ÷ goals finished (not per-output cost)** · $24.00 (7-day Analytics Cost)" + ` · as of ${bucketObservedAt}, rollup paused`);
  assert.match(markdown, /\*\*Window spend ÷ PRs merged \(not per-output cost\)\*\*/);
  assert.ok(markdown.includes("**Quota headroom** · Copilot: 98.1% used (1.9% remaining) until 2027-01-01"
    + " · Kiro: 733.53 / 10,000 credits used (7.3%) until 2027-01-01"
    + " · Antigravity weekly: 35.5% used, 64.5% remaining, resets 2026-12-06T01:30:00Z"));
  assert.match(markdown, /End-of-day estimated spend projection \$288 at the current rate/);
  assert.doesNotMatch(markdown, /cash-burn|Antigravity list equivalent|Plan allocation/i);

  store.recordSemonDigestCost({ ...report, generated_at_utc: "2026-12-02T12:00:00Z", antigravity_quota,
    quota_headroom: [...report.quota_headroom, { provider: "antigravity", label: "Antigravity", summary: "64.5% remaining",
      used_pct: 35.5, remaining_pct: 64.5, reset_at_utc: null }],
    billing_headline: { ...report.billing_headline, metered_cash: { today_usd: null, prev_7d_daily_avg_usd: null, routes: [] },
      subscription_list_equivalent: report.billing_headline.subscription_list_equivalent.map((row) =>
        row.kind === "range" ? { ...row, prev_7d_daily_avg_usd_min: 8.11, prev_7d_daily_avg_usd_max: 128.33 } : row) } });
  const updated = digest().markdown;
  assert.match(updated, /\*\*Metered cash \(access=api\)\*\* · 2026-12-02 UTC · unavailable today \(7-day baseline unavailable\)/);
  assert.match(updated, /Kiro \$6\.77–\$110\.47 vs \$8\.11–\$128\.33\/day/);
  assert.match(updated, /Antigravity: 64\.5% remaining/);
  assert.doesNotMatch(updated, /Antigravity weekly:/);
});

test("morning and evening digests qualify a partial metered cash baseline", (t) => {
  const store = PlatformStore.open(":memory:");
  t.after(() => store.close());
  const report = semonDigestCostWithBillingHeadline();
  store.recordSemonDigestCost({ ...semonDigestCost("2026-12-06"),
    billing_headline: { ...report.billing_headline, metered_cash: {
      today_usd: 5, prev_7d_daily_avg_usd: 1.25,
      routes: [
        { route: "magpie:openrouter", today_usd: 2, prev_7d_daily_avg_usd: 1.25 },
        { route: "magpie:copilot", today_usd: 3, prev_7d_daily_avg_usd: null },
      ],
    } } });

  for (const window of ["01:00Z", "13:00Z"] as const) {
    const { markdown } = generateOwnerDigest(store, { window, now: `2026-12-06T${window.slice(0, 2)}:00:00Z` });
    const [cash] = semonSection(markdown);
    assert.doesNotMatch(markdown, /\$5 vs \$1\.25\/day/, window);
    assert.equal(cash, "- **Metered cash (access=api)** · 2026-12-06 UTC · $5 today across 2 routes"
      + " · partial 7-day baseline $1.25/day (magpie:openrouter only; magpie:copilot baseline unavailable)"
      + " · magpie:openrouter $2 vs $1.25/day · magpie:copilot $3 (baseline unavailable) · as of 2026-12-06T00:50:00.123456Z, rollup paused", window);
  }
});

test("morning and evening digests compare metered cash using route coverage and activity", async (t) => {
  const { billing_headline } = semonDigestCostWithBillingHeadline();
  const report = semonDigestCost("2026-12-06");
  const copilotOnly = [{ route: "magpie:copilot", today_usd: 3, prev_7d_daily_avg_usd: null }];
  for (const { name, cash, expected, unexpected } of [
    {
      name: "observed empty",
      cash: { today_usd: 0, prev_7d_daily_avg_usd: 0, routes: [] },
      expected: " vs prior 7-day daily average · $0 vs $0/day",
    },
    {
      name: "measured zero on a covered route",
      cash: { today_usd: 0, prev_7d_daily_avg_usd: 0.00022955,
        routes: [{ route: "magpie:openrouter", today_usd: 0, prev_7d_daily_avg_usd: 0.00022955 }] },
      expected: " vs prior 7-day daily average · $0 vs $0.00022955/day · magpie:openrouter $0 vs $0.00022955/day",
    },
    {
      name: "full coverage with positive spend",
      cash: { today_usd: 2, prev_7d_daily_avg_usd: 1.25,
        routes: [{ route: "magpie:openrouter", today_usd: 2, prev_7d_daily_avg_usd: 1.25 }] },
      expected: " vs prior 7-day daily average · $2 vs $1.25/day · magpie:openrouter $2 vs $1.25/day",
    },
    {
      name: "unavailable",
      cash: { today_usd: 3, prev_7d_daily_avg_usd: null, routes: copilotOnly },
      expected: " · $3 today (7-day baseline unavailable) · magpie:copilot $3 (baseline unavailable)",
    },
    {
      name: "zero matching routes",
      cash: { today_usd: 3, prev_7d_daily_avg_usd: 0, routes: copilotOnly },
      expected: " · $3 today · comparable 7-day baseline unavailable (magpie:copilot baseline unavailable)"
        + " · magpie:copilot $3 (baseline unavailable)",
    },
    {
      name: "covered route with zero spend and disjoint activity",
      cash: { today_usd: 3, prev_7d_daily_avg_usd: 1.25,
        routes: [...copilotOnly, { route: "magpie:openrouter", today_usd: 0, prev_7d_daily_avg_usd: 1.25 }] },
      expected: " · $3 today · comparable 7-day baseline unavailable (magpie:copilot baseline unavailable)"
        + " · magpie:copilot $3 (baseline unavailable) · magpie:openrouter $0 vs $1.25/day",
      unexpected: /partial 7-day baseline|\$3 vs \$1\.25\/day/,
    },
    {
      name: "covered route with unknown activity",
      cash: { today_usd: 3, prev_7d_daily_avg_usd: 1.25,
        routes: [...copilotOnly, { route: "magpie:openrouter", today_usd: null, prev_7d_daily_avg_usd: 1.25 }] },
      expected: " · $3 today · comparable 7-day baseline unavailable (magpie:copilot baseline unavailable)"
        + " · magpie:copilot $3 (baseline unavailable) · magpie:openrouter unavailable vs $1.25/day",
    },
    {
      name: "positive spend without route coverage",
      cash: { today_usd: 4, prev_7d_daily_avg_usd: 1.25, routes: [] },
      expected: " · $4 today · comparable 7-day baseline unavailable (route coverage not reported)",
    },
    {
      name: "unknown spend without route coverage",
      cash: { today_usd: null, prev_7d_daily_avg_usd: 1.25, routes: [] },
      expected: " · unavailable today · comparable 7-day baseline unavailable (route coverage not reported)",
    },
  ]) {
    await t.test(name, (t) => {
      const store = PlatformStore.open(":memory:");
      t.after(() => store.close());
      store.recordSemonDigestCost({ ...report, billing_headline: { ...billing_headline, metered_cash: cash } });
      for (const window of ["01:00Z", "13:00Z"] as const) {
        const { markdown } = generateOwnerDigest(store, { window, now: `2026-12-06T${window.slice(0, 2)}:00:00Z` });
        const [line] = semonSection(markdown);
        assert.equal(line, `- **Metered cash (access=api)** · 2026-12-06 UTC${expected} · as of ${report.generated_at_utc}, rollup paused`, window);
        assert.doesNotMatch(markdown, /matched routes only|\$3 vs \$0\/day/, window);
        if (unexpected) assert.doesNotMatch(markdown, unexpected, window);
      }
    });
  }
});

test("daily Semon cost joins Crawlab and Kirzner repository aliases and preserves unmatched lane labels", (t) => {
  const store = PlatformStore.open(":memory:", { repoAliases: { crawlab: ["crawlab-pro", "crawlab-docs"], kirzner: ["marvinzhang.dev"] } });
  t.after(() => store.close());
  store.createLane({ slug: "crawlab", name: "Crawlab" });
  store.createLane({ slug: "kirzner", name: "Kirzner" });
  const report = semonDigestCost();
  const usage = report.by_lane[0]!;
  report.by_lane = [
    { ...usage, lane: "crawlab" },
    { ...usage, lane: "kirzner" },
    { ...usage, lane: "Ops · Chief of Staff" },
    { ...usage, lane: "Ops" },
    { ...usage, lane: "ops" },
    report.by_lane.find((row) => row.lane === "unknown")!,
  ];
  store.recordSemonDigestCost(report);
  store.upsertGitHubMergedPrs([
    { repository: "crawlab-team/crawlab-pro", number: 1, mergedAt: "2026-12-02T00:30:00Z" },
    { repository: "crawlab-team/crawlab-docs", number: 2, mergedAt: "2026-12-02T00:30:00Z" },
    { repository: "tikazyq/marvinzhang.dev", number: 3, mergedAt: "2026-12-02T00:30:00Z" },
    { repository: "onsager-ai/OPS", number: 4, mergedAt: "2026-12-02T00:30:00Z" },
  ]);

  const lines = semonSection(generateOwnerDigest(store, { window: "13:00Z", now: "2026-12-02T13:00:00Z" }).markdown);
  assert.match(lines[0]!, /Lanes \(crawlab .*kirzner .*Ops · Chief of Staff /);
  assert.match(lines[2]!, /crawlab \$3\.00 \(2 merged\)/);
  assert.match(lines[2]!, /kirzner \$6\.00 \(1 merged\)/);
  assert.match(lines[2]!, /Ops · Chief of Staff n\/a \(0 merged\)/);
  assert.match(lines[2]!, /Ops \$12\.00 \(1 merged\)/);
});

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
  const store = PlatformStore.open(":memory:", { now: () => now, promptBaseline });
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
    assert(digest.markdown.includes("### Factory\n\n- Owner interactions / merged PR: — · 25.0/day total "
      + "(0 typed + 1 cards + 0 secrets; 0.04d observed since 2026-11-27) · 25.0/day decision prompts vs S5 53/day (Brief #17) "
      + "· 0 merged PRs · 0 goals done · pending-wait fallback"));
    assert.match(digest.markdown, /Weekly goals hit · 0\/1 · 0%/);
    assert.match(digest.markdown, /Goal cycle time · — · n=0 completed \(14d\)/);
    assert.match(digest.markdown, /CI failure rate · — · 0\/0 failed · 0\/0 observed · 0 2-fail stops/);
    assert.match(digest.markdown, /Escalations \/ merged PR · — · 1 prompt \+ 2 decisions \+ 3 owner alerts/);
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
  assert(markdown.includes("Owner interactions / merged PR: 12.00 · 12.0/day total "
    + "(5 typed + 3 cards + 4 secrets; 1d observed since 2026-11-26) · 7.0/day decision prompts "
    + "· 1 merged PR · 0 goals done"));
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

test("daily owner digests include one system health line with separate money classes and gaps", (t) => {
  const store = PlatformStore.open(":memory:", { now: () => now });
  t.after(() => store.close());
  store.upsertGitHubMergedPrs([1, 2].map((number) => ({ repository: "example-org/example-app", number, mergedAt: earlier })));
  for (let index = 0; index < 4; index++) store.recordPolicyEvent({ ruleCode: "host_limits", summary: "Host limit fixture" });
  const line = (markdown: string) => markdown.split("### System health (shadow)\n\n")[1]?.split("\n")[0] ?? "";
  const live = line(generateOwnerDigest(store, {
    window: "13:00Z", now, liveSpend: controlModelSpendFixture(earlier),
  }).markdown);
  assert.match(live, /^- shadow · read-only · no actuation/);
  assert.match(live, /Window spend ÷ PRs merged \(not per-output cost\) · 7d\*\* \[partial\] exact real \[live\] \$6\.00\/PR · flat-plan shadow \[partial\] \$10\.00\/PR · proxy & cache-unknown band \[missing\] · band held after 3 QA fails on legacy-producer rollups/);
  assert.doesNotMatch(live, /\$16\.00\/PR/);
  assert.match(live, /Quality\*\* \[partial\].*rework cost missing.*QA first-pass missing.*owner-action SLO/);
  assert.match(live, /Throughput\*\* \[partial\].*PRs\/day.*goals\/day.*tasks/);
  assert.match(live, /Delivery flow\*\* \[partial\].*merge-to-live missing/);
  assert.match(live, /Coordination load\*\* \[missing\].*p90 wait missing/);
  assert.match(live, /Known gaps: per-agent identity, Semon rework-to-deliverable join, synced Semon tasks unavailable, synced communication unavailable/);
  assert.match(live, /Advisory R1–R6 \(shadow, ±10% deadband, 2-window, 0 actuation\): 1 recommend \(R1\), 1 warn \(R3\), 4 hold, 0 no_change/);
  const cold = line(generateOwnerDigest(store, { window: "01:00Z", now }).markdown);
  assert.match(cold, /Window spend ÷ PRs merged \(not per-output cost\) · 7d\*\* \[missing\] exact real \[missing\] —\/PR · flat-plan shadow \[missing\] —\/PR · proxy & cache-unknown band \[missing\] · band held after 3 QA fails on legacy-producer rollups/);
  assert.match(cold, /seven-day Semon spend unavailable/);
  assert.match(cold, /Semon \/api\/analytics\/communication \(synced snapshot\) \+ Ostrom deliverables, unobserved/);
  assert.equal(line(generateOwnerDigest(store, { window: "weekly", now }).markdown), "");
  assert.deepEqual(store.listControlModelAdvisories(), []);
});

for (const [status, observedAt, age] of [
  ["partial", earlier, "1h old"],
  ["stale", "2026-10-28T13:00:00.000Z", "30d old"],
] as const) {
  test(`daily digest shows every ${status} measure's source and observation age`, (t) => {
    const store = PlatformStore.open(":memory:", { now: () => now });
    t.after(() => store.close());
    store.upsertGitHubMergedPrs([1, 2].map((number) => ({ repository: "example-org/example-app", number, mergedAt: earlier })));
    const tasks = { ...semonTasksFixture(), generatedAt: observedAt };
    const communication = { ...semonCommunicationFixture(), generatedAt: observedAt };
    communication.window.current = { from: new Date(Date.parse(observedAt) - 7 * 86_400_000).toISOString(), through: observedAt };
    store.recordSemonAnalyticsSync([
      { endpoint: "tasks", schemaVersion: tasks.schema, asiSnapshot: null, generatedAt: observedAt,
        fetchedAt: now, payloadJson: JSON.stringify(tasks) },
      { endpoint: "communication", schemaVersion: communication.schema, asiSnapshot: null, generatedAt: observedAt,
        fetchedAt: now, payloadJson: JSON.stringify(communication) },
    ], [], now);
    const { markdown } = generateOwnerDigest(store, {
      window: "13:00Z", now, liveSpend: controlModelSpendFixture(observedAt),
      hostMetrics: {
        observedAt, hostsAvailable: false, hosts: [], alertsAvailable: true, alerts: [], threadContexts: [],
        semonMaterializeDaemon: null,
      },
    });
    const [line, blank] = markdown.split("### System health (shadow)\n\n")[1]!.split("\n");
    assert.equal(blank, "");
    const [, cost, quality, throughput, flow, coordination, gaps] = line!.split(" | ");
    const snapshotObservation = `observed ${observedAt} (${age})`;
    const localObservation = status === "stale" ? snapshotObservation : `observed ${now} (just now)`;
    const measures = [
      [cost, "Window spend ÷ PRs merged (not per-output cost) · 7d", "Semon /api/analytics/spend + Ostrom Factory + synced Semon tasks", snapshotObservation],
      [quality, "Quality", "Ostrom PR checks, policy events, friction, and owner-action SLO + host metrics", localObservation],
      [throughput, "Throughput", "Ostrom Factory PRs and goals + synced Semon tasks", localObservation],
      [flow, "Delivery flow", "Ostrom Analytics feedback loops and Factory goal cycle + synced Semon tasks", localObservation],
      [coordination, "Coordination load", "Semon /api/analytics/communication (synced snapshot) + Ostrom deliverables", snapshotObservation],
    ] as const;
    for (const [measure, label, source, observation] of measures) {
      assert(measure && measure.startsWith(`**${label}** [${status}]`));
      assert(measure.endsWith(`(${source}, ${observation})`));
    }
    assert(cost!.includes(`exact real [${status === "stale" ? "stale" : "live"}] $6.00/PR · flat-plan shadow [${status}] $10.00/PR`));
    assert.match(cost!, /proxy & cache-unknown band \[missing\] · band held after 3 QA fails/);
    assert.doesNotMatch(cost!, /\$16\.00\/PR/);
    assert.match(throughput!, /tasks 1 \(30d\)/);
    assert.match(coordination!, /1 msgs\/PR · 2 msgs to Chief/);
    if (status === "stale") {
      assert.match(gaps!, /seven-day Semon spend stale \(30d old\), today's Semon spend stale \(30d old\), synced Semon tasks stale \(30d old\), synced communication stale \(30d old\), host alerts stale \(30d old\)/);
    } else {
      assert.doesNotMatch(gaps!, /stale|unavailable/);
    }
  });
}
