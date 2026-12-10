import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const fixtureVersion = "recorded-live-v1";
export const capturedAt = "2026-12-04T14:20:00.000Z";
export const timeZone = "Asia/Shanghai";

const omitted = Symbol("omitted");
const number = (value) => Number.isFinite(value);
const boolean = (value) => typeof value === "boolean";
const scalar = (accept, redact = (value) => accept(value) ? value : omitted) => ({ accept, redact });
const choices = (...values) => scalar((value) => values.includes(value));
const literal = (...values) => scalar((value) => values.includes(value), () => values[0]);
const safeCause = (...values) => scalar((value) => value === "cause unknown" || values.includes(value),
  (value) => values.includes(value) ? value : "cause unknown");
const matches = (pattern) => (value) => typeof value === "string" && pattern.test(value);
const fields = (names, rule) => Object.fromEntries(names.split(" ").map((name) => [name, rule]));

const isoDate = matches(/^\d{4}-\d{2}-\d{2}$/);
const isoInstant = matches(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/);
const isoHour = matches(/^\d{4}-\d{2}-\d{2}T\d{2}$/);
const instant = (value) => isoInstant(value) && Number.isFinite(Date.parse(value));
const calendar = (value) => instant(value) || isoDate(value) && Number.isFinite(Date.parse(value))
  || isoHour(value) && Number.isFinite(Date.parse(`${value}:00:00Z`));
const date = scalar(calendar, (value, { offset }) => {
  if (!calendar(value)) return omitted;
  const dateOnly = isoDate(value);
  const hourOnly = isoHour(value);
  const timestamp = dateOnly ? Date.parse(value) : Date.parse(hourOnly ? value + ":00:00Z" : value);
  const delta = dateOnly ? Math.trunc(offset / 86_400_000) * 86_400_000
    : hourOnly ? Math.trunc(offset / 3_600_000) * 3_600_000 : offset;
  const shifted = new Date(timestamp + delta).toISOString();
  return dateOnly ? shifted.slice(0, 10) : hourOnly ? shifted.slice(0, 13) : shifted;
});
const count = scalar(number);
const flag = scalar(boolean);

const hostLabels = ["host-alpha", "host-beta", "host-control"];
const lanes = [
  ["release-engineering", "Release Engineering"],
  ["documentation", "Documentation"],
  ["integration", "Integration"],
  ["maintenance", "Maintenance"],
];
const identity = (kind) => scalar(matches(new RegExp(`^${kind}-[1-9]\\d*$`)),
  (value, context) => typeof value === "string" ? context.alias(kind, value) : omitted);
const host = scalar((value) => hostLabels.includes(value) || matches(/^host-[4-9]\d*$|^host-[1-9]\d+$/)(value),
  (value, context) => typeof value === "string" ? context.alias("host", value) : omitted);
const laneId = identity("lane");
const agentId = identity("agent");
const threadId = identity("thread");
const decisionId = identity("decision");
const runId = identity("run");
const laneSlug = scalar((value) => lanes.some(([slug]) => slug === value) || matches(/^lane-[1-9]\d*$/)(value),
  (value, context) => {
    if (typeof value !== "string") return omitted;
    if (!context.laneSlugs.has(value)) context.laneSlugs.set(value, `lane-${context.laneSlugs.size + 1}`);
    return context.laneSlugs.get(value);
  });
const laneName = scalar((value) => lanes.some(([, name]) => name === value) || matches(/^Lane [1-9]\d*$/)(value),
  (_value, context, row) => {
    const index = Number(context.alias("lane", row.id).slice(5)) - 1;
    return lanes[index]?.[1] ?? `Lane ${index + 1}`;
  });
const threadTitle = scalar((value) => matches(/^Session [1-9]\d*$/)(value)
  || lanes.some(([, name]) => `${name} Manager` === value) || ["Mobile QA Worker", "Documentation Worker"].includes(value),
(_value, context, row) => `Session ${context.alias("agent", row.id).slice(6)}`);
const reference = (kind) => scalar(matches(new RegExp(`^fixture/${kind}-[1-9]\\d*$`)), (value, context) => {
  if (typeof value !== "string") return omitted;
  const nativeId = value.slice(value.indexOf("/") + 1);
  return `fixture/${context.alias(kind, nativeId)}`;
});
const url = literal("https://example.test/sign-in");
const prUrl = scalar(matches(/^https:\/\/example\.test\/pull\/[1-9]\d*$/),
  (_value, _context, row) => Number.isSafeInteger(row.number) && row.number > 0
    ? `https://example.test/pull/${row.number}` : omitted);
const repository = literal("example-org/release", "example-org/integration", "example-org/documentation");
const model = choices("gpt-6.2-sol", "claude-sonnet-4-6");
const connector = choices("t3", "semon", "github", "magpie", "kiro", "antigravity", "codex");
const runStatus = choices("running", "waiting_input", "waiting_approval", "completed", "failed", "interrupted", "cancelled", "stalled");
const policyCode = choices("authority_routing", "two_failure_stop", "pr_green_ci", "goal_stale", "goal_duplicate_open", "goal_exceeded_unclosed",
  "quiet_lane", "digest_reminder", "decision_delivery_failed", "host_limits", "registered_automation_only", "budget_cap", "budget_warning");
const goalTitle = literal("Ship the mobile release", "Complete the Documentation review", "Complete the Integration review");
const goal = {
  id: identity("goal"), laneId, statement: goalTitle, metricName: literal("Release readiness"),
  metricUnit: literal("milestones"), metricCurrent: count, metricTarget: count, weekStart: date,
  weeklyPlan: {
    objective: goalTitle, due: date,
    krs: [{ id: scalar(matches(/^KR[1-9]\d*$/), (value, context) =>
      typeof value === "string" ? context.alias("KR", value).replace("-", "") : omitted), score: count,
      title: literal("Verify narrow screens", "Review release notes", "Validate the backup", "Confirm the rollback", "Publish the candidate") }],
    milestones: [literal("Prepare the candidate build", "Complete mobile QA", "Approve the rollout")],
  },
  approvedDecisionId: decisionId, completedAt: date, updatedAt: date,
};
const lane = {
  id: laneId, slug: laneSlug, name: laneName, status: choices("active", "paused", "archived"),
  ownerAgentId: agentId, priorityRank: count, createdAt: date, updatedAt: date,
};
const decision = {
  id: decisionId, laneId, authority: choices("owner", "chief_pm"),
  category: choices("release", "owner_action", "routine", "direction", "weekly_plan"),
  urgency: choices("incident", "blocking_today", "digest"),
  status: choices("pending", "approved", "rejected", "superseded", "expired", "resolved", "deferred", "retracted"),
  title: literal("Approve the mobile release", "Sign in to review the demo"),
  evidence: { actionUrl: url, actionLabel: literal("Sign in"), summary: literal("The browser checks are ready for review.") },
  recommendation: literal("Roll out the mobile candidate after the browser checks pass.", "Sign in to confirm the preview is reachable."),
  options: [{ label: literal("Approve rollout", "Hold rollout"), recommended: flag }],
  requestedBy: agentId, createdAt: date, decidedAt: date, expiresAt: date,
};
const feedEvidence = scalar((value) => value === "The browser checks are ready for review."
  || value === "https://example.test/sign-in", () => "The browser checks are ready for review.");
const fixtureMergeSha = "a".repeat(40);
const checkpointEvidence = scalar((value) => feedEvidence.accept(value) || (
  value !== null && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).length === 2 && url.accept(value.url) && value.mergeSha === fixtureMergeSha
), (value) => value?.mergeSha === fixtureMergeSha && url.accept(value.url) ? { url: value.url, mergeSha: fixtureMergeSha }
  : "The browser checks are ready for review.");
const checkpoint = {
  id: identity("checkpoint"), laneId, laneSlug,
  laneName: scalar(laneName.accept, (value, context, row) => laneName.redact(value, context, { id: row.laneId })),
  kind: choices("shipped", "status", "blocked", "eta", "ack"),
  summary: literal("Complete mobile QA", "Release workflow finished after a retry (run:42)",
    "Verify narrow screens", "Confirm the rollback", "Review release notes"),
  ownerLine: literal("Release Kit now keeps the sign-in screen readable on narrow phones."),
  evidence: checkpointEvidence, refId: identity("ref"), createdAt: date,
};
const recent = {
  items: [{
    key: identity("recent"), category: choices("Shipped", "Incidents", "Next for you", "Decided for you"),
    product: literal("Release Kit", "Ostrom", "Release Engineering", "Infrastructure"),
    line: literal("Release Kit now keeps the sign-in screen readable on narrow phones.",
      "Opened: Repeated failures detected", "Approve the mobile release", "A host is nearly out of disk space"),
    at: date,
    href: literal("#lane/release-engineering?target=checkpoint%3Acheckpoint-1",
      "#system?tab=alerts&target=incident%3Aevent-1", "#decisions/decision/decision-1",
      "#system?tab=alerts&target=host-incident%3Ahost-incident-1"),
    seen: flag,
  }],
  hasMore: flag, canMarkSeen: choices(false),
};
const historicalHost = {
  id: identity("host-incident"), name: choices("DiskUsageCritical"),
  severity: choices("critical"), summary: literal("Disk usage exceeded the critical threshold."),
  title: literal("A host is nearly out of disk space"), startsAt: date,
};
const receiptCount = scalar((value) => Number.isSafeInteger(value) && value >= 0);
const announcement = {
  id: identity("announcement"), authorLaneId: laneId, authorLaneSlug: laneSlug,
  authorLaneName: scalar(laneName.accept, (value, context, row) => laneName.redact(value, context, { id: row.authorLaneId })),
  priority: choices("info", "action"), scopeLanes: [laneSlug], readByLaneSlugs: [laneSlug],
  title: literal("Approve the mobile release", "Review release notes"),
  body: literal("Roll out the mobile candidate after the browser checks pass.",
    "**Private candidate handoff**\n\nSee `notes/mobile-candidate-handoff` before wake."),
  evidence: feedEvidence, expiresAt: date, createdAt: date, readCount: receiptCount, targetLaneCount: receiptCount, readByCaller: flag,
};
const agent = {
  id: agentId, laneId, hostId: host, connectorKind: connector, externalRef: reference("thread"), label: threadTitle,
  role: choices("chief_pm", "manager", "worker", "sentinel"), status: choices("active", "idle", "waiting", "offline", "unknown"),
  lastSeenAt: date, updatedAt: date,
  delegation: { parentRef: reference("thread"), awaitedThreadIds: [threadId], waitingFor: choices("input", "worker", "ci") },
};
const latestRun = { agentId, model, status: runStatus, ...fields("startedAt completedAt updatedAt", date) };
const run = { ...latestRun, id: runId, laneId, hostId: host, connectorKind: connector, externalRunRef: reference("run"), failureCount: count };
const hostState = {
  hostId: host, label: scalar(host.accept, (_value, context, row) => host.redact(row.hostId, context)),
  connectionState: choices("connecting", "connected", "stale", "auth_expired", "disconnected"),
  ...fields("lastReconciledAt lastEventAt updatedAt", date), consecutiveFailures: count, partialCoverage: flag,
  lastError: literal("The last refresh failed."),
};
const wait = {
  hostId: host, threadId, requestId: identity("request"), kind: choices("user_input", "approval"),
  questions: [{ question: literal("Which release notes should ship?") }], occurredAt: date, resolvedAt: date,
};
const pr = {
  hostId: host, threadId, prHost: literal("github.com"), repository, number: count, url: prUrl,
  state: choices("open", "closed", "merged"), watching: flag, isDraft: flag,
  title: literal("Prepare mobile release", "Validate integration checks"),
  source: choices("watch", "manual"), lastWakeAt: date, mergedAt: date,
};
const check = {
  repository, number: count, isDraft: flag, rollupState: choices("pending", "success", "failure", "error", "closed"),
  ...fields("totalChecks failedChecks consecutiveFailures", count), ...fields("lastCheckedAt mergedCheckedAt updatedAt", date),
};
const merge = { repository, number: count, mergedAt: date };
const eta = literal("23:00", "23:30");
const policyEvent = {
  id: identity("event"), ruleCode: policyCode, laneId,
  summary: literal("Two checks failed on four consecutive heads."),
  detail: { repository, number: count, consecutiveFailures: count, eta, ownerPage: flag }, createdAt: date,
};
const friction = {
  id: identity("friction"), laneId, ruleCode: policyCode, kind: choices("correction", "repeated_ask", "gate_block", "retro_action"),
  status: choices("open", "selected", "kept", "reverted"), summary: literal("Reduce waiting for release checks."), createdAt: date,
};
const reminder = {
  id: identity("reminder"), laneId, summary: literal("Review the rollout checklist"), createdAt: date,
  detail: { summary: literal("Check the rollback steps before approving.") },
};
const freshnessFields = new Map([
  ["semon:codex", "Semon · Codex"], ["semon:claude", "Semon · Claude"], ["semon:rollup", "Semon · Spend rollup"],
  ["semon:spend", "Semon · Spend"],
  ["semon:t3", "Semon · T3"], ["semon:antigravity", "Semon · Antigravity"], ["semon:kiro", "Semon · Kiro"],
  ["semon:heartbeats", "Semon · Heartbeats"], ["semon:pricing", "Semon · Pricing"], ["quality:audits", "Quality audits"],
  ["github:prs", "GitHub PRs"], ["goals", "Lane goals"], ["adoption", "Adoption"],
]);
function freshnessIdentity(row, context) {
  if (row.group === "t3" || row.group === "interactions") {
    if (typeof row.key !== "string") return [];
    const id = row.key.slice(row.key.indexOf(":") + 1);
    const label = context.alias("host", id);
    return row.group === "t3" ? [`t3:${label}`, `T3 · ${label}`] : [`interaction:${label}`, `Interactions · ${label}`];
  }
  return freshnessFields.has(row.key) ? [row.key, freshnessFields.get(row.key)] : ["semon:rollup", "Semon · Spend rollup"];
}
const freshness = {
  key: scalar((value) => freshnessFields.has(value) || matches(/^(?:t3|interaction):host-(?:alpha|beta|control|[1-9]\d*)$/)(value),
    (_value, context, row) => freshnessIdentity(row, context)[0] ?? omitted),
  source: scalar((value) => [...freshnessFields.values()].includes(value)
    || matches(/^(?:T3|Interactions) · host-(?:alpha|beta|control|[1-9]\d*)$/)(value),
  (_value, context, row) => freshnessIdentity(row, context)[1] ?? omitted),
  group: choices("t3", "semon", "github", "goals", "adoption", "interactions", "quality"),
  lastSuccessAt: date, stale: flag, status: choices("fresh", "stale", "error", "coverage_unknown", "quiet", "missing"),
  cause: safeCause("The last refresh failed.", "Latest audit is 9d old (7d limit)"),
  error: literal("The last refresh failed."), detail: { eta },
};
const scope = choices("team", "lane", "agent");
const period = choices("daily", "weekly", "monthly");
const spend = {
  rollupPaused: flag,
  scopeKind: scope, scopeId: laneId, period, source: choices("semon", "magpie"),
  status: choices("available", "unavailable"), coverage: choices("full", "partial", "none", "unavailable"),
  ...fields("since until observedAt asOf", date),
  ...fields("usdEst preferredUsd billedUsd sourceReportedUsd sessionCount unpricedCount incompleteCount pricedSteps", count),
  providerFreshness: [freshness],
};
const budget = {
  id: identity("budget"), scopeKind: scope, scopeId: laneId, period, capUsd: count, warnPct: count,
  spendSource: choices("semon", "magpie"), enabled: flag, updatedAt: date,
};
const totals = ["ownerInteractions", "decisionPrompts", "typedMessages", "cardAnswers", "cardPrompts",
  "mergedPrs", "completedGoals"].join(" ");
const bucket = {
  bucket: date, label: date, partial: flag, spendObservedAt: date,
  ...fields(totals + " pricedUsd pricedSteps unpricedSteps costPerGoalDone costPerMergedPr", count),
};
const rangeInfo = {
  range: choices("today", "24h", "7d", "14d", "30d", "90d", "custom"), from: date, to: date, granularity: choices("day", "hour"),
  timeZone: literal(timeZone), timeZoneOffset: literal("+08:00"), spendTimeZone: choices("UTC", timeZone),
};
const factory = {
  ...rangeInfo, ...fields("s5BaselinePerDay s5BaselinePerBucket", count), s5BaselineLabel: literal("Nov"),
  countedThrough: date,
  hourlyAvailable: flag, series: [bucket], spendSeries: [bucket],
  todayPricedUsd: count, todayTimeZone: choices("UTC", timeZone), todaySpendDate: date, sourceFreshness: [freshness],
  spend: {
    ...fields("pricedUsd pricedSteps unpricedSteps unpricedShare completedGoals mergedPrs costPerGoalDone costPerMergedPr bucketsWithSpend bucketsMissingSpend", count),
    rollupPaused: flag, observedAt: date, todayObservedAt: date, partialBackfill: flag, stale: flag, todayStale: flag,
    goalCostWindowUnverified: flag, prCostWindowUnverified: flag,
    missingReason: literal("Unavailable", "No goals done in this range · not measured yet: Ostrom measuring by 2026-12-08"),
    missingSince: date,
  },
  ownerInteractionsPerUnit: {
    ...fields(totals + " value responsesPerMergedPr interactionsPerMergedPr interactionsPerGoalDone hostCount ownerResponses observedDays interactionsPerDay decisionPromptsPerDay", count),
    ...fields("coverageStartAt observedThroughAt missingSince", date), source: choices("native_t3", "legacy"),
    s5BaselineSource: literal("November baseline"),
    missingReason: literal("No merged PRs in this range", "Owner interaction feed not synced yet",
      "Owner interaction feed stopped", "Waiting for hourly sync"),
  },
  weeklyGoalsHit: fields("rate completed total", count),
  goalCycleTime: fields("medianHours sampleCount windowDays", count),
  ciFailureRate: fields("rate failedPrs observedPrs twoFailureStops", count),
  ownerEscalationsPerOutput: fields("ownerPrompts ownerDecisions ownerPageAlerts totalEscalations value", count),
  ciVerifiedMergeRate: fields("rate verifiedMergedPrs observedMergedPrs totalMergedPrs windowDays", count),
};
const comparison = {
  ...fields("completeDays completeHours pricedUsd priorPricedUsd costPerGoalDone costPerMergedPr priorCostPerGoalDone priorCostPerMergedPr pricedShare priorPricedShare", count),
  comparisonBasis: choices("same_time_yesterday", "semon_window"),
};
const traffic = { day: date, ...fields("views uniqueVisitors clones uniqueCloners", count) };
const social = {
  platform: choices("bluesky"), handle: literal("release-kit"), label: literal("Release Kit"),
  snapshotDate: date, followersCount: count, postsCount: count,
};
const feedbackStats = fields("sampleCount medianMinutes p90Minutes", count);
const feedbackLoop = (source) => ({
  current: feedbackStats, prior: feedbackStats, deltaPct: count, source: literal(source),
  cause: safeCause("22% faster than prior window (8 samples)", "18% slower than prior window (4 samples)",
    "2 samples in window, no prior baseline", "Unchanged vs prior window (3 samples)"),
});
const analytics = {
  ...rangeInfo,
  series: [bucket],
  delivery: {
    currentRange: {
      countedThrough: date, ownerInteractionsPerUnit: factory.ownerInteractionsPerUnit,
      weeklyGoalsHit: factory.weeklyGoalsHit, goalCycleTime: factory.goalCycleTime,
      ...fields("s5BaselinePerDay s5BaselinePerBucket", count), s5BaselineLabel: factory.s5BaselineLabel, hourlyAvailable: flag,
    },
    priorRange: { from: date, to: date, series: [bucket], spendTimeZone: choices("UTC", timeZone) },
    completeDelta: { ...comparison,
      ...fields("mergedPrs priorMergedPrs completedGoals priorCompletedGoals ownerInteractions priorOwnerInteractions decisionPrompts priorDecisionPrompts interactionsPerMergedPr priorInteractionsPerMergedPr", count) },
    mergedPrsByRepo: [{ repository, current: count, prior: count }],
    repositoryWindow: {
      current: { from: date, to: date, total: count },
      prior: { from: date, to: date, total: count },
    },
  },
  cost: {
    digest: {
      dateUtc: date, generatedAtUtc: date,
      eodProjection: fields("elapsedDayFraction exactProjectedUsd exactPrev7dDailyUsd exactVs7dRatio combinedProjectedUsd combinedVs7dRatio", count),
      pricingCoverage: fields("pricedPct prev7dPricedPct exactPct proxyPct rangePct unpricedPct", count),
      byLane: [{ lane: literal("Release Engineering", "Integration"), todayUsd: count, prev7dDailyAvgUsd: count }],
      byModel: [{ harness: choices("codex", "claude", "antigravity", "kiro"), model, todayUsd: count, prev7dDailyAvgUsd: count }],
      byRoute: [{ route: literal("direct-api"), access: choices("api", "login"), calls: count, todayUsd: count }],
      antigravityQuota: { quotaPct: count, limitHits24h: count, nextWeeklyResetUtc: date },
    },
    completeDelta: { ...comparison, ...fields("mergedPrs priorMergedPrs", count), priorPrCostWindowUnverified: flag },
    todayCompare: { currentUsd: count, priorUsd: count, mode: choices("same_time_yesterday", "yesterday") },
  },
  quality: {
    pilotSummary: {
      ...fields("total accepted failed earlyStop blocked", count),
      byTier: [{ tier: choices("luna", "sol"), ...fields("total accepted failed", count) }],
      byReason: [{ reason: choices("ci_fail", "review_finding"), count }],
    },
    repoChecks: [{ repository, ...fields("prs failingPrs multiFailPrs", count) }],
    policyEvents: [{ ruleCode: policyCode, inRangeCount: count, openCount: count }], openFriction: [friction],
    feedbackLoops: {
      workerSession: feedbackLoop("Semon pilot"),
      ownerDecisionWait: { ...feedbackLoop("Ostrom decisions"), openCount: count },
      taskTurnaround: { ...feedbackLoop("Semon tasks"), workerActiveMedianMinutes: count, pastEtaCount: count },
      dispatchToMerge: feedbackLoop("GitHub + pilot"),
    },
    auditFreshness: freshness,
    datedAudits: [{ title: literal("Release reliability review"), asOf: date, windowLabel: literal("Past 7 days"),
      summary: literal("The candidate passed its first review."),
      metrics: [{ label: literal("Verified merges"), value: literal("8 of 9"), detail: literal("Over the past week") }],
      breakdown: [{ label: literal("Release Engineering"), value: literal("8 of 9"), note: literal("Verified") }],
      notes: [literal("Includes reviewed release changes.")],
    }],
  },
  adoption: { trafficDaily: [traffic], socialProfiles: [social] },
};
const product = {
  slug: literal("release-kit"), name: literal("Release Kit"), laneSlug, repository, npmPackage: literal("release-kit"),
  snapshotDate: date, capturedAt: date, archived: flag, trafficWeekComplete: flag,
  ...fields("trafficWeekStart npmDayDate outsideWindowStart outsideWindowEnd", date),
  ...fields("stars forks views14d uniqueVisitors14d viewsWeek uniqueVisitorsWeek clones14d uniqueCloners14d clonesWeek uniqueClonersWeek npmDownloadsDay npmDownloads7d outsideIssues7d outsidePrs7d historyDays", count),
  topReferrers: [{ referrer: literal("example.test"), count, uniques: count }],
};
const pageViews = fields("pageviewsDay visitorsDay pageviews7d visitors7d", count);
const pageView = {
  ...pageViews, platform: choices("vercel"), projectSlug: literal("blog"), projectName: literal("Release Blog"),
  requestPath: literal("/blog/release-notes"), ...fields("snapshotDate capturedAt windowDay window7dStart window7dEnd", date),
};
const adoption = {
  observedAt: date, sourceFreshness: [freshness],
  products: [{ latest: product, ...fields("views7d views7dDelta clones7d clones7dDelta", count),
    wow: { baselineDate: date, ...fields("stars forks uniqueVisitorsWeek viewsWeek uniqueClonersWeek npmDownloadsDay npmDownloads7d outsideIssues7d outsidePrs7d", count) } }],
  publishedPosts: {
    profiles: [{ latest: { ...social, actor: literal("release-kit") }, wow: { baselineDate: date, followersCount: count } }],
    posts: [{ latest: { ...social, uri: literal("https://example.test/posts/release-notes"),
      postText: literal("The release candidate is ready"), publishedAt: date, ...fields("likeCount repostCount replyCount quoteCount viewsCount", count) },
    wow: { baselineDate: date, ...fields("likeCount repostCount replyCount quoteCount", count) } }],
  },
  publications: [{ ...fields("externalId campaignId postId", identity("publication")), campaignSlug: literal("release"),
    postSlug: literal("release-notes"), title: literal("Release notes"), channel: choices("blog", "bluesky"),
    lang: choices("en"), mode: choices("manual"), status: choices("posted"), targetUrl: literal("https://example.test/blog/release-notes"),
    postedUrl: literal("https://example.test/posts/release-notes"), postedAt: date, capturedAt: date }],
  pageViews: [{ latest: pageView, wow: { baselineDate: date, ...pageViews } }],
};
const dayCount = { day: date, count };
const availabilityWindow = fields("uptimePct samples failures", count);
const planSpend = {
  planName: literal("Google AI Ultra"), method: choices("plan-amortized"), observedAt: date,
  ...fields("monthlyUsd dailyUsd todayUsd", count),
};
const health = {
  generatedAt: date, hosts: [hostState], agents: [agent], activeRuns: [run], stalledRuns: [run], latestRuns: [latestRun],
  laneAgentCounts: [{ laneId, finished: count, stale: count }], githubPrs: [check], mergedPrsToday: [merge], policyAlerts: [policyEvent],
  waits: [wait], unhealthyHosts: [hostState], pendingOwnerDecisions: [decision], sourceFreshness: [freshness],
  staleThresholdMinutes: count, hasSemonDigest: flag, planSpend, budgets: [{ ...budget, spend }], spend,
  ownerQuestionCardsByDay: [dayCount],
  availability: {
    targetPct: count, observedHours: count, latest: { ts: date, ok: flag, latencyMs: count },
    ...fields("window24h window7d window30d", availabilityWindow),
  },
  hostMetrics: {
    observedAt: date,
    semonMaterializeDaemon: {
      host,
      // The visitor preserves null when a restart sample or rule threshold is absent.
      ...fields("restarts1h alertThreshold1h", count),
      ...fields("alertActive exceedsThreshold", flag),
      alertRule: literal("SemonMaterializeDaemonRestartLoop"),
      cause: safeCause("0 restarts in 1h (alert fires above 3/1h)", "Alert firing: Semon materialize daemon restart loop"),
    },
    hosts: [{ host, ...fields("diskPct memPct tempC failedUnits", count) }],
    alerts: [{ host, name: literal("Disk space"), severity: choices("warning", "critical"),
      summary: literal("Disk usage is above its warning threshold."), startsAt: date }],
  },
  build: { shortSha: literal("a1b2c3d"), committedAt: date },
};
const dashboard = {
  ...health, timeZone: literal(timeZone), timeZoneOffset: literal("+08:00"),
  spend: {
    rollupPaused: flag, observedAt: date, planSpend, windows: [{ key: choices("today", "yesterday", "7d", "30d"),
      ...fields("since until observedAt", date), usdEst: count, stale: flag, sameTime: flag, rolling: flag,
      methodShares: fields("exact proxy range unpriced", count) }],
  },
};
const digest = {
  generatedAt: date, window: choices("01:00Z", "13:00Z", "weekly"),
  summary: literal("2 pending owner decisions · 1 open wait · 1 policy alert"),
  markdown: literal("# Owner Digest\n\nReview the rollout and confirm preview access."),
  sections: {
    lanes: [{ ...lane, goal }], decisions: [decision], agents: [agent], activeRuns: [run], stalledRuns: [run], waits: [wait],
    prs: [pr], policyAlerts: [policyEvent], ownerQuestionCardsByDay: [dayCount], interventionsByDay: [dayCount],
    budgets: [{ ...budget, spend }], spend, githubPrs: [check], openFrictionCount: count, topOpenFriction: friction,
  },
};
const laneDetail = {
  lane, goal, currentWeekGoal: goal, goalHistory: [goal], prs: [pr], activeRuns: [run], recentAgents: [agent],
  spend, decisions: [decision], alerts: [policyEvent], friction: [friction],
  timeline: [{ kind: choices("pr_merged", "goal_updated", "pr_linked"), at: date, summary: literal("Merged the release checklist") }],
};
const controlHost = {
  id: host, hostLabel: scalar(host.accept, (_value, context, row) => host.redact(row.id, context)),
  connectorKind: connector, accessCeiling: choices("read-only", "approval-required"),
  status: choices("pending", "unlinked", "reachable", "unreachable", "expired"),
  authKind: choices("outbound", "oauth"), expiryWarning: choices("expired", "expiring_soon"),
  connectorConnected: flag, fullAccessOptIn: flag, capabilities: [choices("sessions", "projects", "models")],
};

const semonSchemas = {
  spend: "semon-analytics-spend/v1", completeness: "semon-analytics-completeness/v1",
  "pilot-attempts": "semon-pilot-attempts/v1", "owner-interactions": "semon-owner-interactions/v1",
  checkpoints: "semon-analytics-checkpoints/v1", tasks: "semon-analytics-tasks/v1",
  communication: "semon-analytics-communication/v1",
};
const snapshotId = scalar(matches(/^\d{1,20}$/));
const semonSource = choices("antigravity", "claude", "codex", "kiro", "t3", "unknown");
const heartbeatId = scalar((value) => typeof value === "string" && value.split("/").length === 2
  && host.accept(value.split("/")[0]) && semonSource.accept(value.split("/")[1]), (value, context) => {
  if (typeof value !== "string" || !value.includes("/")) return omitted;
  const [name, source] = value.split("/");
  return `${host.redact(name, context)}/${semonSource.accept(source) ? source : "unknown"}`;
});
const semonLane = scalar((value) => value === "unattributed" || laneSlug.accept(value),
  (value, context) => value === "unattributed" || value === "" ? "unattributed" : laneSlug.redact(value, context));
const semonLaneName = scalar(laneName.accept, (_value, context, row) => {
  const slug = semonLane.redact(row.lane, context);
  if (slug === omitted || slug === "unattributed") return null;
  return lanes.find(([key]) => key === slug)?.[1] ?? `Lane ${slug.slice(5)}`;
});
const coverage = fields("total_tokens priced_tokens unpriced_tokens unpriced_pct priced_steps unpriced_steps", count);
const costTotals = fields("exact_usd metered_exact_usd metered_exact_plus_proxy_usd antigravity_list_usd exact_plus_proxy_usd total_tokens unpriced_tokens priced_steps unpriced_steps", count);
const sourceIngest = { lag_minutes: count, last_ingest_utc: date };
const taskUsage = fields("workerActiveMinutes tokens exactUsd exactPlusProxyUsd", count);
const taskTotals = {
  ...taskUsage, ...fields("taskCount plannedCount unplannedCount plannedShare unplannedShare estimateMinutes actualWallClockMinutes concurrentTaskOverlapCount", count),
  byStatus: fields("open waiting_on_owner late done", count),
};
const pilotCounts = fields("confirmed provisional inFlight", count);
const parityWindows = fields("7d 35d", count);
const parityValues = scalar((value) => isObject(value) && Object.entries(value).every(([key, row]) =>
  key === "today" || key === "24h" ? row === null || number(row)
    : host.accept(key) && isObject(row) && Object.entries(row).every(([window, total]) => Object.hasOwn(parityWindows, window) && (total === null || number(total)))),
(value, context, parent) => {
  if (!isObject(value)) return omitted;
  if (parent.kind === "spend") return visit(fields("today 24h", count), value, "", context);
  return Object.fromEntries(Object.entries(value).flatMap(([key, row]) => isObject(row)
    ? [[host.redact(key, context), visit(parityWindows, row, "", context)]] : []));
});
const semonAnalytics = {
  snapshots: [{ endpoint: choices(...Object.keys(semonSchemas)), schemaVersion: choices(...Object.values(semonSchemas), "semon-analytics-spend/v2"),
    asiSnapshot: snapshotId, generatedAt: date, fetchedAt: date }],
  completeness: {
    schema: choices(semonSchemas.completeness), generated_at_utc: date, snapshot: snapshotId, asi_schema_version: count,
    sources: fields("antigravity claude codex kiro t3", sourceIngest),
    alerts: fields("claude_silent_over_24h_with_t3_runs kiro_silent_over_24h_with_t3_runs unpriced_exceeds_5pct", flag),
    pricing_24h: coverage,
    t3_sources: [{ host, ...fields("coverage_start_utc latest_interaction_utc latest_run_utc materialized_at_utc", date) }],
    by_host_provider: [{ host, provider: semonSource,
      ...fields("t3_runs_24h t3_runs_7d semon_sessions_24h semon_sessions_7d semon_steps_24h semon_steps_7d semon_turns_24h semon_turns_7d", count),
      ...fields("t3_last_run_utc semon_last_seen_utc", date), silent_over_24h_with_t3_runs: flag }],
  },
  checkpoints: {
    schema: choices(semonSchemas.checkpoints), asiSnapshot: snapshotId, observedAt: date, storeUpdatedAt: date,
    sources: [{ host, source: semonSource, kind: choices("harness", "t3"),
      lastEventAt: date, lastIngestedAt: date, lagSeconds: count, pendingBacklog: count,
      status: choices("ok", "quiet", "lagging", "error", "thermal_paused"),
      cause: safeCause("Ingest is within the lag cap") }],
    alerts: { anyPendingOlderThan120s: flag, missingHeartbeatSources: [heartbeatId] },
  },
  pilotAttempts: {
    available: flag, t3StoreAvailable: flag, asiSnapshot: snapshotId, windowDays: choices(30), generatedAt: date,
    totals: { ...pilotCounts, unjoined: count },
    byCohort: [{ ...pilotCounts, jobKind: choices("repo-change", "ci-log", "review"), tier: choices("luna", "sol", "terra"),
      outcomes: fields("accepted failed early_stop blocked", count),
      failureReasons: fields("review_finding ci_fail missed_requirement early_stop quota_or_route", count),
      ...fields("timedAttempts medianActiveDurationMs medianEstMin", count) }],
  },
  tasks: {
    schema: choices(semonSchemas.tasks), asiSnapshot: snapshotId, windowDays: choices(30), generatedAt: date,
    totals: taskTotals,
    byLane: [{ lane: semonLane, totals: taskTotals, calibratedTaskCount: count, calibrationRatio: count }],
    tasks: [{
      ...taskUsage, taskId: identity("task"), goalId: goal.id, planned: flag, host, lane: semonLane, laneName: semonLaneName, threadId,
      ...fields("openedAt closedAt initialEtaAt etaAt", date), status: choices("open", "waiting_on_owner", "late", "done"),
      etaSource: choices("footer", "text_backfill"), ...fields("etaRevisionCount estimateMinutes actualWallClockMinutes deltaMinutes replyCount", count),
      isPastEta: flag, concurrentTaskOverlap: flag, pricingStatus: choices("exact", "partly_priced", "not_priced"),
      etaCompliance: { status: choices("footer_text_mismatch", "no_eta", "missing_footer_eta", "compliant"),
        ...fields("statusRepliesTotal withFooterEta withTextEtaOnly mismatchCount maxMismatchMinutes", count) },
      costAttributionCoverage: fields("attributedUsageRows pricedTokens pricedTokenFraction", count),
    }],
  },
  spend: {
    schema: choices(semonSchemas.spend, "semon-analytics-spend/v2"), snapshot: snapshotId, dateUtc: date, generatedAt: date, stale: flag,
    window: { range: choices("today", "7d", "30d", "90d"), tz: choices("UTC", timeZone), from_date: date, to_date: date,
      current: costTotals, prior_comparable: costTotals },
    totals: { ...fields("today 24h 7d 30d same_time_yesterday", costTotals),
      eod_projection: fields("elapsed_day_fraction exact_projected_eod_usd exact_prev_7d_daily_usd exact_projected_vs_7d_ratio exact_plus_proxy_projected_eod_usd exact_plus_proxy_prev_7d_daily_usd exact_plus_proxy_projected_vs_7d_ratio", count) },
    pricingCoverage: { today: coverage, prev_7d: coverage },
  },
  parity: [{ kind: choices("spend", "owner_interactions"), recordedAt: date, semonSnapshot: snapshotId,
    ...fields("semonValue nativeValue delta", parityValues) }],
};

const routes = {
  "/v1/health": { ok: choices(true) },
  "/v1/dashboard": dashboard,
  "/v1/health/summary": health,
  "/v1/factory": factory,
  "/v1/analytics/summary": analytics,
  "/v1/semon/analytics": semonAnalytics,
  "/v1/decisions": [decision],
  "/v1/checkpoints": [checkpoint],
  "/v1/announcements": [announcement],
  "/v1/lanes": [lane],
  "/v1/goals": [goal],
  "/v1/agents": [agent],
  "/v1/runs": [run],
  "/v1/hosts": [hostState],
  "/v1/waits": [wait],
  "/v1/prs": [pr],
  "/v1/policy/events": [policyEvent],
  "/v1/policy/rules": [{ code: policyCode, mode: choices("observe", "gate"), enabled: flag, updatedAt: date }],
  "/v1/reminders": [reminder],
  "/v1/adoption": adoption,
  "/v1/spend/summary": spend,
  "/v1/budgets": [budget],
  "/v1/digest": digest,
  "/v1/m4/settings": { ...fields("credentialTtlDays minDays maxDays", count), updatedBy: literal("Fixture operator"), updatedAt: date },
  "/v1/m4/audit": { generatedAt: date, entries: [{
    action: choices("decision_approve", "credential_ttl_update"), actor: literal("Fixture operator"), hostId: host,
    occurredAt: date, outcome: choices("intent", "succeeded", "blocked", "failed", "denied"), detail: { decisionId },
  }] },
  "/v1/m4/hosts": { generatedAt: date, hosts: [controlHost] },
  // Only the empty collection is replayed. Pending pairing records carry approval material.
  "/v1/m4/connector-pairings": { pairings: [] },
  "/v1/friction": [friction],
};
const rangePath = /^\/v1\/(factory|analytics\/summary)\?range=(today|24h|14d|30d|custom)$/;
const spendPath = /^\/v1\/spend\/summary\?period=(daily|weekly)$/;
const digestPath = /^\/v1\/digest\?window=(13:00Z|weekly)$/;
const detailPath = /^\/v1\/lanes\/([^/]+)\/detail$/;
const adoptionDetailPath = "/v1/adoption/detail?kind=product&key=release-kit";

function responseSchema(path) {
  if (Object.hasOwn(routes, path)) return routes[path];
  if (path === "/v1/dashboard/recent") return recent;
  if (path === "/v1/dashboard/recent?hostIncident=host-incident-1") return historicalHost;
  const range = rangePath.exec(path);
  if (range) return routes[`/v1/${range[1]}`];
  if (spendPath.test(path)) return spend;
  if (digestPath.test(path)) return digest;
  const detail = detailPath.exec(path);
  if (detail && laneSlug.accept(detail[1])) return laneDetail;
  if (path === adoptionDetailPath) return { key: literal("release-kit"), kind: choices("product"), snapshots: [product], dailyTraffic: [traffic] };
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// Both projection and validation use the same recursive allowlist. Unknown keys are
// dropped on input and rejected in a committed recording, including inside arrays.
function visit(rule, value, path, context, parent) {
  if (typeof rule.accept === "function") {
    if (value === null) return null;
    if (context) return rule.redact(value, context, parent);
    if (rule.accept(value)) return value;
  } else if (Array.isArray(rule)) {
    if (Array.isArray(value)) {
      if (rule.length > 0) {
        const entries = value.map((item, index) => visit(rule[0], item, `${path}[${index}]`, context));
        return entries.filter((item) => item !== omitted);
      }
      if (context || value.length === 0) return [];
    }
  } else if (isObject(value)) {
    const result = {};
    const keys = context ? Object.keys(rule) : Object.keys(value);
    for (const key of keys) {
      if (!Object.hasOwn(rule, key)) throw new Error(`Unexpected field at ${path}`);
      if (!Object.hasOwn(value, key)) continue;
      const item = visit(rule[key], value[key], `${path}.${key}`, context, value);
      if (item !== omitted) result[key] = item;
    }
    return result;
  } else if (value === null) {
    return null;
  }
  if (context) return omitted;
  throw new Error(`Invalid value at ${path}`);
}

const forbidden = [
  /\.ts\.net\b/i,
  /\b(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b/,
  /[\w.+-]+@[\w.-]+\.[a-z]{2,}/i,
  /\b(?:bearer|token(?!s":)|secret|password|authorization|headers|cookie|sk-)|github_pat_|gh[pousr]_/i,
  /(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi,
];

export function validateSanitizedFixture(fixture) {
  const metadata = ["fixtureVersion", "capturedAt", "timeZone", "responses"];
  if (!isObject(fixture) || Object.keys(fixture).length !== metadata.length || !metadata.every((key) => Object.hasOwn(fixture, key))
      || fixture.fixtureVersion !== fixtureVersion
      || fixture.capturedAt !== capturedAt || fixture.timeZone !== timeZone || !isObject(fixture.responses)) {
    throw new Error("Invalid fixture metadata");
  }
  const serialized = JSON.stringify(fixture);
  if (forbidden.slice(0, -1).some((pattern) => pattern.test(serialized))
      || (serialized.match(forbidden.at(-1)) ?? []).some((domain) => !["example.test", "github.com"].includes(domain))) {
    throw new Error("Forbidden data in sanitized fixture");
  }
  for (const path of Object.keys(routes)) {
    if (!Object.hasOwn(fixture.responses, path) || fixture.responses[path] === null) {
      throw new Error(`Missing recorded response for ${path}`);
    }
  }
  for (const [path, value] of Object.entries(fixture.responses)) {
    const rule = responseSchema(path);
    if (!rule) throw new Error("Unexpected recorded response path");
    if (value === null || value === undefined) throw new Error(`Missing response body at ${path}`);
    visit(rule, value, path);
  }
  return fixture;
}

function responseKey(requestPath) {
  const { pathname, searchParams: query } = new URL(requestPath, "https://example.test");
  let key = pathname;
  if (pathname === "/v1/factory" || pathname === "/v1/analytics/summary") {
    const range = query.get("range") ?? (query.has("from") ? "custom" : "7d");
    if (range !== "7d") key += `?range=${range}`;
  } else if (pathname === "/v1/spend/summary" && query.has("period") && query.get("period") !== "monthly") {
    key += `?period=${query.get("period")}`;
  } else if (pathname === "/v1/digest" && query.has("window") && query.get("window") !== "01:00Z") {
    key += `?window=${query.get("window")}`;
  } else if (pathname === "/v1/dashboard/recent" && query.has("hostIncident")) {
    key += `?hostIncident=${query.get("hostIncident")}`;
  } else if (pathname === "/v1/adoption/detail") {
    key += `?kind=${query.get("kind")}&key=${query.get("key")}`;
  }
  return key;
}

export function recordedResponse(fixture, requestPath) {
  const key = responseKey(requestPath);
  if (/^\/v1\/decisions\/decision-[1-9]\d*$/.test(key)) {
    return fixture.responses["/v1/decisions"].find(({ id }) => key.endsWith("/" + id));
  }
  if (!Object.hasOwn(fixture.responses, key)) return undefined;
  const response = fixture.responses[key];
  const query = new URL(requestPath, "https://example.test").searchParams;
  if (key === "/v1/dashboard/recent") {
    const since = Date.parse(fixture.capturedAt) - (query.get("range") === "7d" ? 7 : 1) * 86_400_000;
    const items = response.items.filter(({ at }) => Date.parse(at) >= since);
    const limit = Number(query.get("limit") ?? 12);
    return { ...response, items: items.slice(0, limit), hasMore: items.length > limit };
  }
  if (key === "/v1/checkpoints" && query.has("id")) {
    const checkpoint = response.find(({ id, laneSlug }) => id === query.get("id") && laneSlug === query.get("lane"));
    return checkpoint ? { ...checkpoint, pullRequestUrl: checkpoint.kind === "shipped" ? "https://github.com/example-org/release/pull/12" : null }
      : undefined;
  }
  if (key === "/v1/policy/events" && query.has("incident")) {
    const event = response.find(({ id }) => id === query.get("incident"));
    return event ? { ...event, title: "Repeated failures detected" } : undefined;
  }
  if (key === "/v1/prs") {
    const state = query.get("state") ?? "all";
    const since = query.get("openOrSince");
    const time = ({ lastWakeAt, mergedAt }) => Math.max(
      lastWakeAt ? Date.parse(lastWakeAt) : -Infinity,
      mergedAt ? Date.parse(mergedAt) : -Infinity,
    );
    const rows = response.filter((pr) => (state === "all" || pr.state === state)
      && (since === null || pr.state === "open" || time(pr) >= Date.parse(since)));
    if (since !== null) rows.sort((a, b) => Number(b.state === "open") - Number(a.state === "open")
      || time(b) - time(a));
    const offset = Number(query.get("offset") ?? 0);
    return rows.slice(offset, offset + Number(query.get("limit") ?? 200));
  }
  if (key === "/v1/checkpoints" || key === "/v1/announcements") {
    const lane = query.get("lane");
    const limit = Number(query.get("limit") ?? 50);
    const rows = key === "/v1/checkpoints" && lane ? response.filter(({ laneSlug }) => laneSlug === lane) : response;
    return rows.slice(0, limit);
  }
  if (key !== "/v1/decisions") return response;
  const status = query.get("status") ?? "pending";
  const authority = query.get("authority");
  return response.filter((entry) => (status === "all" || entry.status === status) && (!authority || entry.authority === authority));
}

// Raw input is { capturedAt, responses } with URL paths and decoded JSON bodies.
// Capture files stay outside the repository. The error path never prints raw data.
export function sanitizeFixture(recording) {
  if (!instant(recording?.capturedAt) || !isObject(recording.responses)) throw new Error("Invalid recording");
  const aliases = new Map();
  const context = {
    offset: Date.parse(capturedAt) - Date.parse(recording.capturedAt),
    laneSlugs: new Map(),
    alias(kind, raw) {
      if (!aliases.has(kind)) aliases.set(kind, new Map());
      const ids = aliases.get(kind);
      if (!ids.has(raw)) ids.set(raw, ids.size + 1);
      const index = ids.get(raw);
      if (kind === "host") return hostLabels[index - 1] ?? `host-${index}`;
      return `${kind}-${index}`;
    },
  };
  for (const [index, item] of (recording.responses["/v1/lanes"] ?? []).entries()) {
    context.alias("lane", item.id);
    context.laneSlugs.set(item.slug, lanes[index]?.[0] ?? `lane-${index + 1}`);
  }
  for (const item of recording.responses["/v1/hosts"] ?? []) context.alias("host", item.hostId);
  const responses = {};
  for (const path of Object.keys(recording.responses).sort()) {
    if (!path.startsWith("/v1/")) continue;
    const canonical = responseKey(path);
    const detail = detailPath.exec(canonical);
    const key = detail ? `/v1/lanes/${laneSlug.redact(decodeURIComponent(detail[1]), context)}/detail` : canonical;
    const rule = responseSchema(key);
    if (!rule || Object.hasOwn(responses, key)) continue;
    const value = visit(rule, recording.responses[path], key, context);
    if (value !== omitted) responses[key] = value;
  }
  return validateSanitizedFixture({ fixtureVersion, capturedAt, timeZone, responses });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [, , mode, input, extra] = process.argv;
    if (!["--check", "--sanitize"].includes(mode) || !input || extra !== undefined) {
      throw new Error("Usage: sanitize-fixture.mjs (--check|--sanitize) <recording.json>");
    }
    const fixture = JSON.parse(readFileSync(input, "utf8"));
    if (mode === "--check") {
      validateSanitizedFixture(fixture);
      console.log(`${fixture.fixtureVersion}: validated ${Object.keys(fixture.responses).length} recorded responses`);
    } else {
      console.log(JSON.stringify(sanitizeFixture(fixture), null, 2));
    }
  } catch (error) {
    const message = /^((?:Invalid value|Unexpected field) at \/v1\/|Missing recorded response for \/v1\/|Forbidden data in|Invalid fixture metadata|Unexpected recorded response path)/.test(error.message)
      ? error.message : "Fixture rejected. Check the recording paths, fields and allowed values.";
    console.error(message);
    process.exitCode = 1;
  }
}
