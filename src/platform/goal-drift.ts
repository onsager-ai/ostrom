import { readFileSync, statSync } from "node:fs";
import type { PlatformStore } from "./store.ts";

type Confidence = "high" | "medium" | "low";
type Verdict = { laneSlug: string; goalId: string; verdict: "aligned" | "drifted" | "unverifiable"; confidence: Confidence; evidence: string[]; suggestedFix: string };
type SnapshotItem = Record<string, unknown> & { laneId: string; laneSlug: string; laneName: string; goalId: string; weekStart: string };
export type GoalDriftConfig = { provider: "openai" | "anthropic"; baseUrl?: string; apiKey: string; model: string };

export function buildGoalDriftSnapshot(store: PlatformStore, { now = new Date() }: { now?: Date | string } = {}) {
  const timestamp = new Date(now).toISOString();
  const since = new Date(new Date(timestamp).getTime() - 7 * 86400000).toISOString();
  const lanes = store.listLanes().filter((lane) => lane.status === "active" && !/\bparked\b/i.test(lane.name));
  const goals = store.listGoals().filter((goal) => goal.completedAt === null);
  const runs = store.listLiveRuns();
  const alerts = store.listOpenPolicyEvents();
  const pendingDecisions = store.listDecisions({ status: "pending" });
  const snapshot: SnapshotItem[] = [];
  for (const lane of lanes) for (const goal of goals.filter((item) => item.laneId === lane.id)) {
    const measuredMetric = store.evaluateGoalMetricSource(goal);
    const metricCurrent = goal.metricCurrent;
    const lanePrs = store.listRecentMergedPrs(since, lane.slug, 10);
    snapshot.push({ laneId: lane.id, laneSlug: lane.slug, laneName: lane.name, goalId: goal.id,
      weekStart: goal.weekStart, statement: goal.statement, metricName: goal.metricName, metricCurrent,
      metricTarget: goal.metricTarget, metricUnit: goal.metricUnit, metricSource: goal.metricSource,
      measuredMetric, measuredGap: measuredMetric?.value != null && metricCurrent !== null ? metricCurrent - measuredMetric.value : null,
      updatedAt: goal.updatedAt, nextStep: goal.weeklyPlan !== null && typeof goal.weeklyPlan === "object"
        && !Array.isArray(goal.weeklyPlan) && typeof goal.weeklyPlan.nextStep === "string" ? goal.weeklyPlan.nextStep : null,
      recentMergedPrs: lanePrs.map(({ title, number }) => ({ title, number })),
      openAlertCount: alerts.filter((event) => event.laneId === lane.id).length,
      pendingDecisionCount: pendingDecisions.filter((decision) => decision.laneId === lane.id).length,
      activeRunCount: runs.filter((run) => run.laneId === lane.id).length });
  }
  return { generatedAt: timestamp, goals: snapshot };
}

export function parseGoalDriftVerdicts(raw: string, validTargets: ReadonlyMap<string, ReadonlySet<string>>): Verdict[] {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error("goal drift judge returned malformed JSON"); }
  if (!Array.isArray(value)) throw new Error("goal drift judge response must be an array");
  return value.map((item, index) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) throw new Error(`goal drift verdict ${index} must be an object`);
    const v = item as Record<string, unknown>;
    if (typeof v.laneSlug !== "string" || !validTargets.has(v.laneSlug)) throw new Error(`goal drift verdict ${index} has unknown laneSlug`);
    if (typeof v.goalId !== "string" || !validTargets.get(v.laneSlug)!.has(v.goalId)) throw new Error(`goal drift verdict ${index} has unknown goalId for lane ${v.laneSlug}`);
    if (!( ["aligned", "drifted", "unverifiable"] as unknown[]).includes(v.verdict)) throw new Error(`goal drift verdict ${index} has invalid verdict`);
    if (!( ["high", "medium", "low"] as unknown[]).includes(v.confidence)) throw new Error(`goal drift verdict ${index} has invalid confidence`);
    if (!Array.isArray(v.evidence) || v.evidence.length === 0 || v.evidence.some((x) => typeof x !== "string" || x.trim() !== x || x.length === 0 || x.length > 500)) throw new Error(`goal drift verdict ${index} evidence must be non-empty trimmed strings up to 500 characters`);
    if (typeof v.suggestedFix !== "string" || v.suggestedFix.length > 1000) throw new Error(`goal drift verdict ${index} suggestedFix must be a string up to 1000 characters`);
    return v as Verdict;
  });
}

function readConfig(path: string): GoalDriftConfig {
  const stat = statSync(path);
  if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) throw new Error("goal drift config must not be group or world readable or writable (use mode 0600)");
  let config: unknown;
  try { config = JSON.parse(readFileSync(path, "utf8")); } catch { throw new Error("goal drift config must contain valid JSON"); }
  if (config === null || typeof config !== "object" || Array.isArray(config)) throw new Error("goal drift config must be an object");
  const c = config as Record<string, unknown>;
  if (!( ["openai", "anthropic"] as unknown[]).includes(c.provider) || typeof c.apiKey !== "string" || c.apiKey.trim() === "" || typeof c.model !== "string" || c.model.trim() === "" || (c.baseUrl !== undefined && typeof c.baseUrl !== "string")) throw new Error("goal drift config requires provider, apiKey, and model; baseUrl must be a string");
  return c as GoalDriftConfig;
}

export async function runGoalDriftAudit(store: PlatformStore, options: { now?: Date | string; dryRun?: boolean; judgeConfig?: string; env?: NodeJS.ProcessEnv; fetcher?: typeof fetch } = {}) {
  const snapshot = buildGoalDriftSnapshot(store, options);
  if (options.dryRun) return { dryRun: true, snapshot, verdicts: [], recorded: [], resolved: 0 };
  const path = options.judgeConfig ?? options.env?.OSTROM_GOAL_DRIFT_CONFIG ?? process.env.OSTROM_GOAL_DRIFT_CONFIG;
  if (!path) throw new Error("goal drift judge config path required via --judge-config or OSTROM_GOAL_DRIFT_CONFIG");
  const config = readConfig(path);
  const endpoint = (config.baseUrl ?? (config.provider === "openai" ? "https://api.openai.com/v1" : "https://api.anthropic.com/v1")).replace(/\/$/, "");
  const fetcher = options.fetcher ?? fetch;
  const prompt = `Judge each goal for drift using only supplied evidence. Return a JSON array with laneSlug, goalId, verdict (aligned|drifted|unverifiable), confidence (high|medium|low), evidence (string array), suggestedFix. Snapshot: ${JSON.stringify(snapshot)}`;
  const response = config.provider === "openai"
    ? await fetcher(`${endpoint}/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${config.apiKey}`, "content-type": "application/json" }, body: JSON.stringify({ model: config.model, messages: [{ role: "user", content: prompt }] }) })
    : await fetcher(`${endpoint}/messages`, { method: "POST", headers: { "x-api-key": config.apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model: config.model, max_tokens: 2000, messages: [{ role: "user", content: prompt }] }) });
  if (!response.ok) throw new Error(`goal drift judge HTTP ${response.status}`);
  const payload = await response.json() as any;
  const raw = config.provider === "openai" ? payload.choices?.[0]?.message?.content : payload.content?.find((part: any) => part.type === "text")?.text;
  const targets = new Map(snapshot.goals.map((goal) => [goal.laneSlug, new Set(snapshot.goals.filter((g) => g.laneSlug === goal.laneSlug).map((g) => g.goalId))]));
  const verdicts = parseGoalDriftVerdicts(raw, targets);
  const byTarget = new Map(snapshot.goals.map((goal) => [`${goal.laneSlug}\0${goal.goalId}`, goal]));
  const rule = store.listPolicyRules().find(({ code }) => code === "goal_drift");
  const minConfidence = (rule?.params as { minConfidence?: string } | undefined)?.minConfidence === "high" ? "high" : "medium";
  const rank = { low: 0, medium: 1, high: 2 };
  const activeKeys: string[] = [];
  const recorded: unknown[] = [];
  const now = new Date(options.now ?? new Date()).toISOString();
  for (const verdict of verdicts) {
    if (verdict.verdict !== "drifted" || rank[verdict.confidence] < rank[minConfidence]) continue;
    const target = byTarget.get(`${verdict.laneSlug}\0${verdict.goalId}`)!;
    const dedupeKey = `goal-drift:${target.laneId}:${target.goalId}:${target.weekStart}`;
    activeKeys.push(dedupeKey);
    const existing = store.listOpenPolicyEvents().find((event) => event.ruleCode === "goal_drift"
      && event.detail !== null && typeof event.detail === "object" && !Array.isArray(event.detail)
      && event.detail.goalId === target.goalId && event.detail.weekStart === target.weekStart);
    if (existing !== undefined && typeof existing.detail.confidence === "string"
      && rank[existing.detail.confidence as Confidence] > rank[verdict.confidence]) continue;
    recorded.push(store.recordDedupedPolicyEvent({ ruleCode: "goal_drift", laneId: target.laneId,
      summary: `${target.laneName}: goal drift suspected (${verdict.confidence}) — ${verdict.suggestedFix.slice(0, 120)}`,
      detail: { laneSlug: target.laneSlug, goalId: target.goalId, weekStart: target.weekStart, verdict: verdict.verdict,
        confidence: verdict.confidence, evidence: verdict.evidence, suggestedFix: verdict.suggestedFix,
        measuredMetric: target.measuredMetric, metricCurrent: target.metricCurrent, routeTo: "chief_pm", ownerPage: false } }, dedupeKey, now));
  }
  const resolved = store.resolveInactivePolicyEvents("goal_drift", activeKeys, now);
  return { dryRun: false, snapshot, verdicts, recorded, resolved };
}
