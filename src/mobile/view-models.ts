import { toMobileDecision } from "./types.ts";
import type {
  AdoptionDto, DecisionDto, FactoryDto, GoalDto, HealthSummaryDto, LaneActivityDto,
  LaneDetailDto, LaneDto, SpendSummaryDto,
} from "./types.ts";

export const analyticsTabs = ["spend", "throughput", "quality", "adoption"] as const;
export type AnalyticsTab = typeof analyticsTabs[number];
export const laneStatuses = ["active", "paused", "archived"] as const;
export type Appearance = "system" | "light" | "dark";

type Context = { now: number; savedAt: string | null; source: "live" | "cache" | "demo" };
type DecisionOption = { label: string; detail: string | null; recommended: boolean; kind: "option" | "approve" | "reject" };
type LanesInput = { lanes: readonly LaneDto[]; goals: readonly GoalDto[] };
type AnalyticsInput = {
  lanes: readonly LaneDto[];
  factory: {
    to: FactoryDto["to"];
    series: readonly Pick<FactoryDto["series"][number], "label" | "pricedUsd">[];
    spend: Pick<FactoryDto["spend"], "pricedUsd" | "unpricedShare">;
    weeklyGoalsHit: Pick<FactoryDto["weeklyGoalsHit"], "rate">;
    goalCycleTime: Pick<FactoryDto["goalCycleTime"], "medianHours">;
    ciFailureRate: Pick<FactoryDto["ciFailureRate"], "rate" | "observedPrs">;
    ciVerifiedMergeRate: Pick<FactoryDto["ciVerifiedMergeRate"], "rate">;
    ownerInteractionsPerUnit: Pick<FactoryDto["ownerInteractionsPerUnit"], "mergedPrs" | "completedGoals">;
  } | null;
  spend: Pick<SpendSummaryDto, "observedAt" | "preferredUsd" | "coverage" | "lanes"> | null;
  adoption: {
    observedAt: AdoptionDto["observedAt"];
    products: readonly {
      latest: Pick<AdoptionDto["products"][number]["latest"], "slug" | "name" | "stars" | "npmDownloads7d">;
      views7d: number | null;
    }[];
  } | null;
};
type HealthInput = Pick<HealthSummaryDto, "generatedAt" | "build"> & {
  availability: Pick<HealthSummaryDto["availability"], "targetPct">
    & { window30d: Pick<HealthSummaryDto["availability"]["window30d"], "uptimePct"> };
}
  & { hosts: readonly Pick<HealthSummaryDto["hosts"][number], "connectionState">[] };
export type DashboardSnapshot = LanesInput & AnalyticsInput & { decisions: DecisionDto[]; health: HealthInput | null };

export function sourceSubtitle(context: Context, source: string, timestamp = context.savedAt): string {
  const time = Date.parse(timestamp ?? "");
  const minutes = Math.floor(Math.max(0, context.now - time) / 60_000);
  const age = !Number.isFinite(time) ? "No snapshot" : minutes < 1 ? "Just now"
    : minutes < 60 ? `${minutes} min old` : minutes < 1440 ? `${Math.floor(minutes / 60)} hr old` : `${Math.floor(minutes / 1440)} days old`;
  const label = context.source === "cache" ? `On-device cache · ${source}` : context.source === "demo" ? `Demo · ${source}` : source;
  return `${age} · ${label}`;
}

function decodeDetail(value: unknown): unknown {
  while (typeof value === "string" && /^[\[{"]/.test(value.trim())) {
    try { value = JSON.parse(value) as unknown; } catch { break; }
  }
  return value;
}

function firstText(...values: unknown[]): string | null {
  return values.find((value): value is string => typeof value === "string" && value.trim() !== "")?.trim() ?? null;
}

const recommendedMarker = /\(recommended\)/i;

function decisionOptions(raw: unknown, recommendation: string): DecisionOption[] {
  const list = decodeDetail(raw);
  if (list == null || (Array.isArray(list) && list.length === 0)) return [
    { label: "Approve", detail: null, recommended: false, kind: "approve" },
    { label: "Reject", detail: null, recommended: false, kind: "reject" },
  ];
  if (!Array.isArray(list)) return [];
  const options = list.flatMap((item: unknown): DecisionOption[] => {
    const value = decodeDetail(item);
    const entry = value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
    const label = firstText(value, entry["label"], entry["title"], entry["value"]);
    if (label === null) return [];
    const cleaned = label.replace(/\s*\(recommended\)/gi, "").trim();
    if (cleaned.toLowerCase() === "retract") return [];
    const recommended = entry["recommended"] === true || recommendedMarker.test(label)
      || cleaned.toLowerCase() === recommendation.trim().toLowerCase();
    return [{ label: cleaned || label, detail: firstText(entry["description"], entry["tradeoff"]), recommended, kind: "option" }];
  });
  return [...options.filter((option) => option.recommended), ...options.filter((option) => !option.recommended)];
}

function evidenceLinks(raw: unknown): { label: string; url: string }[] {
  const value = decodeDetail(raw);
  const entries = typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.entries(value as Record<string, unknown>)
    : (Array.isArray(value) ? value as unknown[] : [value]).map((item, index) => [`Evidence ${index + 1}`, item] as const);
  return entries.flatMap(([name, item]) => {
    const link = typeof item === "object" && item !== null ? item as Record<string, unknown> : {};
    const candidate = firstText(item, link["url"], link["href"]);
    if (candidate === null || !/^https?:\/\//i.test(candidate)) return [];
    try {
      const url = new URL(candidate);
      if (url.username || url.password) return [];
      const label = firstText(link["label"], link["title"]) ?? name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]/g, " ");
      return [{ label, url: url.href }];
    } catch {
      return [];
    }
  });
}

function currentWeek(context: Context): string {
  const parsed = context.savedAt ? Date.parse(context.savedAt) : Number.NaN;
  const baseMs = Number.isFinite(parsed) ? parsed : context.now;
  const date = new Date(baseMs);
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  return date.toISOString().slice(0, 10);
}

export function buildLanesViewModel({ lanes, goals }: LanesInput, context: Context) {
  const week = currentWeek(context);
  const goalsByLane = new Map<string, GoalDto>();
  for (const goal of goals) {
    if (goal.weekStart === week && !goalsByLane.has(goal.laneId)) goalsByLane.set(goal.laneId, goal);
  }
  const rows = lanes.map((lane) => {
    const goal = goalsByLane.get(lane.id);
    return { slug: lane.slug, title: lane.name, status: lane.status, goal: goal?.statement ?? "No weekly goal",
      subtitle: sourceSubtitle(context, goal ? "Lane registry and weekly goal" : "Lane registry", goal?.updatedAt ?? lane.updatedAt) };
  });
  return { statuses: laneStatuses, rows, subtitle: sourceSubtitle(context, "Lane registry") };
}

export function buildHomeViewModel({ decisions, lanes, goals, health }: Pick<DashboardSnapshot, "decisions" | "lanes" | "goals" | "health">, context: Context) {
  const laneNames = new Map(lanes.map(({ id, name }) => [id, name]));
  const cards = decisions.filter(({ status, authority }) => status === "pending" && authority !== "chief_pm").map((wire) => {
    const decision = toMobileDecision(wire);
    return {
      id: decision.id, title: decision.title, recommendation: decision.recommended,
      lane: laneNames.get(decision.laneId ?? "") ?? decision.requestedBy,
      options: decisionOptions(decision.options, decision.recommended), evidence: evidenceLinks(decision.evidence),
      reply: "Reply…", defer: "Defer", subtitle: sourceSubtitle(context, "Decision inbox", decision.updatedAt),
    };
  });
  const pulse = buildLanesViewModel({ lanes, goals }, context).rows.filter(({ status }) => status === "active");
  const hosts = health?.hosts ?? [];
  return {
    attention: { cards, subtitle: sourceSubtitle(context, "Decision inbox") },
    pulse: { rows: pulse, subtitle: sourceSubtitle(context, "Lane registry and weekly goals") },
    factory: { available: hosts.filter(({ connectionState }) => connectionState === "connected").length, total: hosts.length,
      subtitle: sourceSubtitle(context, "Fleet health", health?.generatedAt ?? null) },
  };
}

export function buildLaneDetailViewModel(detail: LaneDetailDto, activity: Pick<LaneActivityDto, "currentWeekGoal" | "prs" | "activeRuns"> | null, context: Context) {
  const week = currentWeek(context);
  const goal = activity?.currentWeekGoal ?? (detail.goal?.weekStart === week ? detail.goal : null);
  const prs = activity?.prs.filter(({ state }) => state === "open") ?? [];
  const workers = activity?.activeRuns.filter(({ role }) => role === "worker") ?? [];
  return {
    title: detail.name, status: detail.status,
    subtitle: sourceSubtitle(context, "Lane registry", detail.updatedAt),
    goal: { title: "Weekly goal", value: goal?.statement ?? "No weekly goal", subtitle: sourceSubtitle(context, "Weekly goals", goal?.updatedAt ?? null) },
    results: { title: "Key result", value: goal === null ? "No key result"
      : `${goal.metricName} · ${goal.metricCurrent ?? "Unreported"} of ${goal.metricTarget}${goal.metricUnit ? ` ${goal.metricUnit}` : ""}`,
      subtitle: sourceSubtitle(context, "Weekly goals", goal?.updatedAt ?? null) },
    prs: { title: "Live PRs", value: activity === null ? "Unavailable" : prs.map((pr) => `#${pr.number} ${pr.title ?? pr.repository}`).join("\n") || "No open PRs",
      subtitle: sourceSubtitle(context, "GitHub") },
    workers: { title: "Active Workers", value: activity === null ? "Unavailable"
      : workers.map(({ agentLabel, status }) => `${agentLabel} · ${status.replace(/_/g, " ")}`).join("\n") || "No active Workers",
      subtitle: sourceSubtitle(context, "T3 Code") },
  };
}

type Metric = { label: string; value: string };
type AnalyticsCard = { title: string; subtitle: string; metrics: Metric[]; bars?: { label: string; value: number | null }[] };
const money = (amount?: number | null): string => amount == null ? "Unavailable" : `$${amount.toFixed(2)}`;
const count = (amount?: number | null): string => amount == null ? "Unavailable" : String(amount);
const rate = (amount?: number | null): string => amount == null ? "Unavailable" : `${(amount * 100).toFixed(1)}%`;

export function buildAnalyticsViewModel({ lanes, spend, factory, adoption }: AnalyticsInput, context: Context) {
  const laneNames = new Map(lanes.map(({ id, name }) => [id, name]));
  const factorySubtitle = sourceSubtitle(context, "Factory metrics", factory?.to ?? null);
  const spendSubtitle = sourceSubtitle(context, "Semon spend", spend?.observedAt ?? null);
  const sections: Record<AnalyticsTab, AnalyticsCard[]> = {
    spend: [
      { title: "Spend", subtitle: spendSubtitle, metrics: [
        { label: "Estimated today", value: money(spend?.preferredUsd) },
        { label: "7-day priced spend", value: money(factory?.spend.pricedUsd) },
      ], bars: factory?.series.map(({ label, pricedUsd }) => ({ label, value: pricedUsd })) ?? [] },
      { title: "By lane", subtitle: spendSubtitle, metrics: spend?.lanes?.flatMap(({ laneId, preferredUsd }) => {
        const label = laneNames.get(laneId);
        return label === undefined ? [] : [{ label, value: money(preferredUsd) }];
      }) ?? [] },
      { title: "Coverage", subtitle: factorySubtitle, metrics: [
        { label: "Unpriced activity", value: rate(factory?.spend.unpricedShare) },
      ] },
    ],
    throughput: [{ title: "Throughput · 7 days", subtitle: factorySubtitle, metrics: [
      { label: "Goals done", value: count(factory?.ownerInteractionsPerUnit.completedGoals) },
      { label: "PRs merged", value: count(factory?.ownerInteractionsPerUnit.mergedPrs) },
      { label: "Weekly goals met", value: rate(factory?.weeklyGoalsHit.rate) },
      { label: "Median goal cycle", value: factory?.goalCycleTime.medianHours == null ? "Unavailable" : `${factory.goalCycleTime.medianHours.toFixed(1)} hr` },
    ] }],
    quality: [{ title: "Quality · 7 days", subtitle: factorySubtitle, metrics: [
      { label: "CI failure rate", value: rate(factory?.ciFailureRate.rate) },
      { label: "CI-verified merges", value: rate(factory?.ciVerifiedMergeRate.rate) },
      { label: "PRs with CI observations", value: count(factory?.ciFailureRate.observedPrs) },
    ] }],
    adoption: adoption?.products.length ? adoption.products.map(({ latest, views7d }) => ({
      title: latest.name, subtitle: sourceSubtitle(context, "GitHub and npm", adoption.observedAt),
      metrics: [
        { label: "GitHub stars", value: count(latest.stars) },
        { label: "GitHub views · 7 days", value: count(views7d) },
        { label: "npm downloads · 7 days", value: count(latest.npmDownloads7d) },
      ],
    })) : [{ title: "Adoption", subtitle: sourceSubtitle(context, "GitHub and npm", adoption?.observedAt ?? null), metrics: [] }],
  };
  return { tabs: analyticsTabs, sections };
}

export function buildSettingsViewModel(appearance: Appearance, health: HealthInput | null, context: Context) {
  const uptime = health?.availability.window30d.uptimePct;
  return {
    appearance: { value: appearance, subtitle: "Local preference · This iPhone" },
    availability: { value: uptime == null ? "Unavailable" : `${uptime.toFixed(1)}%`,
      target: health?.availability.targetPct ?? null, subtitle: sourceSubtitle(context, "Fleet health", health?.generatedAt ?? null) },
    account: { status: "Read-only preview — sign-in pending", subtitle: "Cloudflare Access" },
    build: { version: "1.0.0-m1", server: health?.build.shortSha ?? null, subtitle: "Bundled with app · Build metadata" },
  };
}
