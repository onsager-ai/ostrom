import { adoptionValue, pageViewTableRows, publishedPostLines } from "./adoption.ts";
import type { PlatformDisplayConfig } from "./config.ts";
import { formatObservationAge, readControlModelHealth, summarizeControlModelHealth } from "./control-model-health.ts";
import type { HostMetricsReadout } from "./host-metrics.ts";
import { pausedRollupLabel } from "./spend-rollup-status.ts";
import { digestCostLines, liveDigestCostLines } from "./digest-cost-lines.ts";
import { isChiefPmTriageAlert, isDigestReminderAlert, isLaneManagerAlert, isOwnerPageAlert,
  ownerQuestionCardsByDay as questionCardsByDay, pendingDecisions, readPlatformHealth } from "./policy-observer.ts";
import type { PlatformStore } from "./store.ts";
import { pendingSubscriptionProjection } from "./subscription.ts";
import type { SharedSpendBundle } from "./semon-spend-client.ts";
import { liveSpendReader } from "./semon-spend-view.ts";
import { createScopeLaneMapper } from "./semon-spend-attribution.ts";
import type { ControlModelHealthSnapshot, FactoryMetrics, JsonValue } from "./types.ts";

export const digestWindows = ["01:00Z", "13:00Z", "weekly"] as const;
export type DigestWindow = typeof digestWindows[number];

export function isDigestWindow(value: string): value is DigestWindow {
  return digestWindows.some((window) => window === value);
}

function markdownText(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/[\\`*_{}\[\]<>#+!|]/g, "\\$&");
}

function data(value: JsonValue): string {
  return markdownText(JSON.stringify(value));
}

function spendLine(spend: ReturnType<typeof readPlatformHealth>["spend"]): string {
  const suffix = spend.rollupPaused ? ` · ${pausedRollupLabel(spend.observedAt)}` : "";
  if (spend.status === "unavailable") return "Spend unavailable" + suffix;
  const unpriced = spend.source === "semon" && spend.observedAt !== undefined
    ? `${spend.unpricedCount} unpriced steps across ${spend.sessionCount} sessions`
    : `${spend.unpricedCount} of ${spend.sessionCount} sessions unpriced`;
  return `Estimated USD ${spend.usdEst ?? "unknown"} · Reported USD ${spend.sourceReportedUsd ?? "unknown"} · `
    + `Billed USD ${spend.billedUsd ?? "unknown"} · Coverage ${markdownText(spend.coverage ?? "unknown")} · `
    + `${unpriced} · `
    + `${spend.unlinkedRunCount} unlinked runs · ${spend.missingSnapshotCount} runs missing a snapshot · `
    + `${spend.staleSnapshotCount} stale snapshots` + suffix;
}

function bullets(lines: string[]): string {
  return lines.length === 0 ? "None." : lines.map((line) => `- ${line}`).join("\n");
}

function count(n: number, singular: string, plural = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : plural}`;
}

function factoryLines({ ownerInteractionsPerUnit: interactions, weeklyGoalsHit: goals, goalCycleTime: cycle, ciFailureRate: ci,
  ownerEscalationsPerOutput: escalations, ciVerifiedMergeRate: verified }: FactoryMetrics): string[] {
  const decimal = (value: number | null, suffix = "") => value === null ? "—" : `${value.toFixed(1)}${suffix}`;
  const percent = (rate: number | null) => rate === null ? "—" : `${Math.round(rate * 100)}%`;
  const coverage = (observed: number, total: number, fraction: number | null) =>
    `${observed}/${total} observed${fraction !== null && fraction < 0.8 ? ", low coverage <80%" : ""}`;
  const since = interactions.coverageStartAt === null ? "" : ` since ${interactions.coverageStartAt.slice(0, 10)}`;
  const fallback = interactions.source === "pending_wait_fallback" ? " · pending-wait fallback" : "";
  const label = interactions.s5BaselineLabel;
  const baseline = interactions.s5BaselinePerDay == null ? ""
    : ` vs S5 ${interactions.s5BaselinePerDay}/day${label ? ` (${label})` : ""}`;
  return [
    `Owner interactions / merged PR: ${interactions.value?.toFixed(2) ?? "—"} · ${decimal(interactions.interactionsPerDay7d, "/day")} total `
      + `(${interactions.typedMessages7d} typed + ${interactions.cardAnswers7d} cards + ${interactions.secretPrompts7d} secrets; `
      + `${interactions.observedDays7d}d observed${since}) · `
      + `${decimal(interactions.decisionPromptsPerDay7d, "/day")} decision prompts${baseline} · `
      + `${count(interactions.mergedPrs7d, "merged PR")} · `
      + `${count(interactions.completedGoals7d, "goal")} done${fallback}`,
    `Weekly goals hit · ${goals.completed}/${goals.total} · ${percent(goals.rate)}`,
    `Goal cycle time · ${decimal(cycle.medianHours, "h median")} · n=${cycle.sampleSize} completed (${cycle.windowDays}d)`,
    `CI failure rate · ${percent(ci.rate)} · ${ci.failedPrs}/${ci.observedPrs} failed · `
      + `${coverage(ci.observedPrs, ci.totalPrs, ci.coverage)} · ${ci.twoFailureStops} 2-fail stops`,
    `Escalations / merged PR · ${decimal(escalations.value)} · ${count(escalations.ownerPrompts7d, "prompt")} + `
      + `${count(escalations.ownerDecisions7d, "decision")} + ${count(escalations.ownerPageAlerts7d, "owner alert")}`,
    `CI-verified merges · ${percent(verified.rate)} · ${verified.verifiedMergedPrs}/${verified.observedMergedPrs} CI pass · `
      + coverage(verified.observedMergedPrs, verified.totalMergedPrs, verified.coverage),
  ];
}

function controlModelHealthLine(health: ControlModelHealthSnapshot): string {
  const { banner, measures, unavailable } = summarizeControlModelHealth(health);
  const { rules, deadbandPct, confirmationWindows } = health.advisory;
  const counts = (["recommend", "warn", "hold", "no_change"] as const).map((action) => {
    const matching = rules.filter((rule) => rule.action === action).map((rule) => rule.ruleId);
    const ids = matching.length && (action === "recommend" || action === "warn") ? ` (${matching.join(", ")})` : "";
    return `${matching.length} ${action}${ids}`;
  });
  const headlines = measures.map(({ label, signal, text }) => {
    const age = formatObservationAge(signal.observedAt, health.generatedAt);
    const observation = signal.observedAt === null ? age : `observed ${signal.observedAt} (${age})`;
    return `**${label}** [${signal.status}] ${text} (${signal.source}, ${observation})`;
  });
  return [banner, ...headlines,
    `Known gaps: ${["per-agent identity", "Semon rework-to-deliverable join", ...unavailable].join(", ")}`,
    `Advisory R1–R6 (shadow, ±${deadbandPct}% deadband, ${confirmationWindows}-window, 0 actuation): ${counts.join(", ")}`].join(" | ");
}

export function generateOwnerDigest(
  store: PlatformStore, { window, now, liveSpend, hostMetrics, ...costOptions }: {
    window: DigestWindow; now: Date | string; liveSpend?: SharedSpendBundle | undefined; hostMetrics?: HostMetricsReadout | null;
  }
    & Partial<Pick<PlatformDisplayConfig, "digestMergeOwners" | "repoAliases">>,
) {
  const generatedAt = new Date(now).toISOString();
  const decisions = pendingDecisions(store);
  const roster = store.listLanes();
  const lanes = roster.map((lane) => ({ ...lane, goal: store.getLatestGoal(lane.id) }));
  const liveReadout = liveSpend === undefined ? undefined : { bundle: liveSpend, attribution: createScopeLaneMapper(store, roster) };
  const health = readPlatformHealth(store, { now, ...(liveReadout && {
    readSpend: liveSpendReader(store, now, liveReadout.bundle, liveReadout.attribution),
  }) });
  const prs = store.listT3ThreadPrs().filter((pr) => pr.lastWakeAt !== null);
  const { policyAlerts, githubPrs, budgets, spend, factory } = health;
  const ownerAlerts = policyAlerts.filter(isOwnerPageAlert);
  const triageAlerts = policyAlerts.filter(isChiefPmTriageAlert);
  const laneManagerAlerts = policyAlerts.filter(isLaneManagerAlert);
  const reminders = policyAlerts.filter(isDigestReminderAlert);
  const friction = store.listFriction({ status: "open" }).filter(({ kind }) => kind !== "retro_action");
  const staleRetroActions = store.listStaleRetroActions();
  const days = window === "weekly" ? 7 : 2;
  const today = Date.parse(`${generatedAt.slice(0, 10)}T00:00:00Z`);
  const since = new Date(today - (days - 1) * 86_400_000).toISOString();
  const decisionActions = store.listDashboardDecisionActions(since, generatedAt);
  const counts = new Map(store.countOwnerInterventionsByDay(since).map(({ day, count }) => [day, count]));
  const interventionsByDay = Array.from({ length: days }, (_, index) => {
    const day = new Date(Date.parse(since) + index * 86_400_000).toISOString().slice(0, 10);
    return { day, count: counts.get(day) ?? 0 };
  });
  const ownerQuestionCardsByDay = questionCardsByDay(store, now, days);

  const adoption = store.readAdoptionSummary(generatedAt);
  const social = publishedPostLines(adoption.publishedPosts, markdownText);
  const sections = {
    decisions, decisionActions, lanes, agents: health.agents, activeRuns: health.activeRuns, stalledRuns: health.stalledRuns,
    waits: health.waits, prs, policyAlerts, interventionsByDay, ownerQuestionCardsByDay, openFrictionCount: friction.length,
    topOpenFriction: friction[0] ?? null, staleRetroActions, budgets, spend, githubPrs, adoption, factory,
  };
  const summary = [
    count(health.pendingOwnerDecisions.length, "pending owner decision"),
    count(health.stalledRuns.length, "stalled run"),
    count(health.waits.length, "open wait"),
    count(ownerAlerts.length, "policy alert"),
  ].join(" · ");
  const stalledIds = new Set(health.stalledRuns.map(({ id }) => id));
  const agentLabels = new Map(health.agents.map(({ id, label }) => [id, label]));
  const markdown = [
    `# Owner Digest · ${window}\n\nGenerated ${generatedAt}\n\n${summary}`,
    "## Open Owner Actions & Pending Decisions",
    bullets(decisions.map((decision) => `**${markdownText(decision.title)}** · ${markdownText(decision.id)} · `
      + `${decision.urgency} · ${decision.category} · ${decision.authority}\n`
      + `  Recommendation: ${markdownText(decision.recommendation)}\n  Evidence: ${data(decision.evidence)}`)),
    ...(decisionActions.length ? ["### Recent dashboard decisions", bullets(decisionActions.map(({ title, action, resolution, note }) =>
      `**${markdownText(title)}** · ${{ approve: "approved", defer: "deferred", reply: "replied", retract: "retracted" }[action]}`
      + (resolution === null ? "" : ` · ${markdownText(resolution)}`)
      + (note === null || note === resolution ? "" : ` · ${markdownText(note)}`)))] : []),
    "## Lanes, Goals & Weekly Plans",
    bullets(lanes.map(({ name, goal }) => goal === null ? `${markdownText(name)} · No goal`
      : `${markdownText(name)} · ${markdownText(goal.statement)} · ${markdownText(goal.metricName)} `
        + `${goal.metricCurrent ?? "unknown"}/${goal.metricTarget} ${markdownText(goal.metricUnit ?? "")}\n`
        + `  Week of ${goal.weekStart} · ${markdownText(goal.approvedDecisionId ?? "unapproved")} · Plan ${data(goal.weeklyPlan)}`)),
    "### Factory",
    bullets(factoryLines(factory)),
    ...(window === "weekly" ? [] : ["### System health (shadow)",
      bullets([controlModelHealthLine(readControlModelHealth(store, { now, liveSpend, hostMetrics }))])]),
    "## Cross-Host Agents, Runs & Waits",
    bullets(health.agents.map((agent) => `${markdownText(agent.hostId)} · ${markdownText(agent.label)} · ${agent.status}`)),
    "### Active and stalled runs",
    bullets(health.activeRuns.map((run) => `${markdownText(run.hostId)} · ${markdownText(agentLabels.get(run.agentId) ?? run.agentId)} · `
      + `${markdownText(run.externalRunRef)} · ${stalledIds.has(run.id) ? "stalled" : run.status}`)),
    "### Pending waits",
    bullets(health.waits.map((wait) => `${markdownText(wait.hostId)} · ${markdownText(wait.threadId)} · `
      + `${wait.kind === "approval" ? "approval" : `user_input · ${data(wait.questions)}`} · ${markdownText(wait.requestId)}`)),
    "### PR watch wakes",
    bullets(prs.map((pr) => `${markdownText(pr.hostId)} · ${markdownText(pr.repository)} #${pr.number} · `
      + `${markdownText(pr.lastWakeOutcome ?? "")} · ${markdownText(pr.lastWakeSummary ?? "")}`)),
    "### GitHub PR CI",
    bullets(githubPrs.map((pr) => `${markdownText(pr.repository)} #${pr.number} · ${pr.rollupState} · `
      + `${pr.failedChecks}/${pr.totalChecks} failed · ${pr.consecutiveFailures} consecutive failing heads · ${pr.lastCheckedAt}`)),
    "## Policy Alerts & Friction",
    bullets(ownerAlerts.map((event) => `${event.ruleCode} · ${markdownText(event.summary)}`)),
    "### Chief PM triage (not owner page)",
    bullets(triageAlerts.map((event) => `${event.ruleCode} · ${markdownText(event.summary)}`)),
    "### Lane Manager alerts (not owner page)",
    bullets(laneManagerAlerts.map((event) => `${event.ruleCode} · ${markdownText(event.summary)}`)),
    "### Reminders (not owner page)",
    bullets(reminders.map((event) => `${event.ruleCode} · ${markdownText(event.summary)}`)),
    `Open friction items: ${friction.length}. Top open item: ${markdownText(friction[0]?.summary ?? "None")}.`,
    `Owner interventions by day: ${interventionsByDay.map(({ day, count }) => `${day} (${count})`).join(", ")}.`,
    `Owner question cards by day: ${ownerQuestionCardsByDay.map(({ day, count }) => `${day} (${count})`).join(", ")}.`,
    ...(staleRetroActions.length ? ["### Retro actions open across two retros",
      bullets(staleRetroActions.map(({ id, retroDate, dueDate, summary }) =>
        `${markdownText(id)} · Retro ${retroDate} · ${dueDate === null ? "no due date" : `Due ${dueDate}`} · ${markdownText(summary)}`))] : []),
    ...(adoption.products.length ? [`### Open-source adoption
Non-1P I/PR 7d (after exclusions; affiliation may be unknown). Adoption signals: stars, unique visitors, and non-1P issues/PRs. Cloners 7d and npm 7d: includes our own hosts/CI, not adoption.

| Product | Stars | Forks | Visitors 7d | Cloners 7d | npm 7d | Non-1P I/PR 7d |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
${adoption.products.map(({ latest, wow }) => [
    markdownText(latest.name) + (latest.archived ? " (archived)" : ""),
    adoptionValue(latest.stars, wow?.stars), adoptionValue(latest.forks, wow?.forks),
    adoptionValue(latest.uniqueVisitorsWeek, wow?.uniqueVisitorsWeek) + (latest.trafficWeekComplete ? "" : " (partial)"),
    adoptionValue(latest.uniqueClonersWeek, wow?.uniqueClonersWeek),
    adoptionValue(latest.npmDownloads7d, wow?.npmDownloads7d),
    `${adoptionValue(latest.outsideIssues7d, wow?.outsideIssues7d)} / ${adoptionValue(latest.outsidePrs7d, wow?.outsidePrs7d)}`,
  ].join(" | ")).map((row) => `| ${row} |`).join("\n")}`] : []),
    ...(social.length ? ["### Published posts", bullets(social)] : []),
    ...(adoption.pageViews.length ? [`### Blog page views

| Path | Views 7d | Visitors 7d | Views (day) |
| --- | ---: | ---: | ---: |
${pageViewTableRows(adoption.pageViews, markdownText).map((row) => `| ${row.join(" | ")} |`).join("\n")}`] : []),
    "## Budgets & Spend",
    ...(window === "weekly" ? [pendingSubscriptionProjection] : []),
    bullets(sections.budgets.map((budget) => `${budget.scopeKind} ${markdownText(budget.scopeId ?? "")} · `
      + `${budget.period} cap USD ${budget.capUsd}${budget.enabled ? "" : " · disabled"} · `
      + (liveSpend === undefined || budget.spend.source !== "semon" ? spendLine(budget.spend)
        : budget.spend.preferredUsd === null ? "Spend unavailable" : `Estimated USD ${budget.spend.preferredUsd} · as of ${budget.spend.observedAt}`))),
    spend.status === "available" ? liveSpend === undefined ? `Team monthly · ${spendLine(spend)}`
      : `Team monthly (30d) · Estimated USD ${spend.usdEst} · as of ${spend.observedAt}`
      : `Spend: unavailable.${spend.rollupPaused ? " · " + pausedRollupLabel() : ""}`,
    ...(window === "weekly" && liveReadout === undefined ? [] : ["### Semon cost readout", bullets(liveReadout === undefined
      ? digestCostLines(store, generatedAt, lanes, markdownText, costOptions)
      : liveDigestCostLines(liveReadout.bundle, factory.ownerInteractionsPerUnit.completedGoals7d, markdownText,
        liveReadout.attribution.mapScopeToLane))]),
  ].join("\n\n");
  return { generatedAt, window, summary, markdown, sections };
}
