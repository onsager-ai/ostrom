import { PlatformApiClient } from "./api.ts";
import type { generateOwnerDigest, DigestWindow } from "./digest.ts";
import { isOwnerPageAlert, type readPlatformHealth } from "./policy-observer.ts";
import { containsPrivateStatusText, mentionsPrivateIdentifier, privateHostAgentIdentifiers, privateTextPatterns } from "./status-mcp-redaction.ts";
import { decisionAuthorities, decisionCategories, decisionUrgencies, laneStatuses } from "./types.ts";
import type { AdoptionSummary, Decision, DecisionAudit, Goal, JsonValue, Lane } from "./types.ts";

type Health = ReturnType<typeof readPlatformHealth>;
type Digest = ReturnType<typeof generateOwnerDigest>;
type ReadPath = "/v1/adoption" | "/v1/health/summary" | "/v1/spend/summary" | "/v1/lanes" |
  "/v1/decisions?status=pending" | `/v1/digest?window=${DigestWindow}` | `/v1/decisions/audit/${string}`;

const policyCodes = ["authority_routing", "budget_cap", "two_failure_stop"] as const;
const finite = (value: number | null) => Number.isFinite(value) ? value : null;
const oneOf = (value: string, allowed: readonly string[]) => allowed.includes(value) ? value : null;
const timestamp = (value: string) =>
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ? value : null;
const markdownText = (value: string | null) =>
  (value ?? "").replace(/[\r\n]+/g, " ").replace(/[\\`*_{}\[\]<>#+!|]/g, "\\$&");

// Display fields can themselves contain references to the private records. Remove known
// identifiers and common URL, path, opaque ID and bearer formats before mapping them.
function textSanitizer(health: Health, digest: Digest, lanes: Lane[], decisions: Decision[]) {
  const denied = new Set<string>();
  const add = (...values: (string | null | undefined)[]) => {
    for (const value of values) if (typeof value === "string" && value.length > 1) denied.add(value.toLowerCase());
  };
  function addEvidence(value: JsonValue): void {
    const pending = [value];
    while (pending.length > 0) {
      const item = pending.pop();
      if (typeof item === "string" && item.length >= 4) add(item);
      else if (item !== null && typeof item === "object") {
        for (const child of Object.values(item)) pending.push(child);
      }
    }
  }
  for (const lane of lanes) add(lane.ownerAgentId);
  for (const lane of digest.sections.lanes) add(lane.ownerAgentId);
  for (const identifier of privateHostAgentIdentifiers(health.hosts, health.agents)) add(identifier);
  for (const host of health.hosts) add(host.tokenExpiresAt, host.lastError);
  for (const run of [...health.activeRuns, ...health.stalledRuns]) add(run.externalRunRef, run.semonSessionUid, run.semonIdentity?.nativeSessionId);
  for (const wait of health.waits) add(wait.threadId, wait.requestId);
  for (const pr of digest.sections.prs) add(pr.threadId, pr.repository, pr.headBranch, pr.url, pr.title, pr.lastWakeSummary);
  for (const pr of health.githubPrs) add(pr.repository);
  for (const decision of [...decisions, ...health.pendingOwnerDecisions]) {
    add(decision.requestedBy, decision.decidedBy);
    addEvidence(decision.evidence);
  }
  return (value: string): string => {
    if (typeof value !== "string") return "";
    if (mentionsPrivateIdentifier(value, denied)) return "[redacted]";
    return privateTextPatterns.reduce((text, pattern) => text.replace(pattern, "[redacted]"), value);
  };
}

function withGoal(goal: Goal | null, clean: (value: string) => string) {
  return goal === null ? null : {
    statement: clean(goal.statement),
    metricName: clean(goal.metricName),
    metricCurrent: finite(goal.metricCurrent),
    metricTarget: finite(goal.metricTarget),
    metricUnit: goal.metricUnit === null ? null : clean(goal.metricUnit),
    weekStart: /^\d{4}-\d\d-\d\d$/.test(goal.weekStart) ? goal.weekStart : null,
    approved: typeof goal.approvedDecisionId === "string" && goal.approvedDecisionId.length > 0,
  };
}

// Expose fixed numeric fields only. Product names, repositories and referrers are private here.
function adoptionCounts({ products }: AdoptionSummary) {
  return {
    products: products.length,
    stars: products.reduce((sum, { latest }) => sum + (finite(latest.stars) ?? 0), 0),
    forks: products.reduce((sum, { latest }) => sum + (finite(latest.forks) ?? 0), 0),
    uniqueVisitorsWeek: products.reduce((sum, { latest }) => sum + (finite(latest.uniqueVisitorsWeek) ?? 0), 0),
    uniqueClonersWeek: products.reduce((sum, { latest }) => sum + (finite(latest.uniqueClonersWeek) ?? 0), 0),
    npmDownloads7d: products.some(({ latest }) => finite(latest.npmDownloads7d) !== null)
      ? products.reduce((sum, { latest }) => sum + (finite(latest.npmDownloads7d) ?? 0), 0) : null,
    outsideIssues7d: products.reduce((sum, { latest }) => sum + (finite(latest.outsideIssues7d) ?? 0), 0),
    outsidePrs7d: products.reduce((sum, { latest }) => sum + (finite(latest.outsidePrs7d) ?? 0), 0),
  };
}

export function createStatusReader(socketPath: string) {
  const client = new PlatformApiClient(socketPath);
  const get = <T>(path: ReadPath) => client.request<T>("GET", path);
  const health = () => get<Health>("/v1/health/summary");
  const spend = () => get<Health["spend"]>("/v1/spend/summary");
  const digest = (window: DigestWindow) => get<Digest>(`/v1/digest?window=${window}`);

  function summary(snapshot: Health, spendSnapshot: Health["spend"], adoption: AdoptionSummary, generatedAt: string) {
    return {
      pendingOwnerDecisions: snapshot.pendingOwnerDecisions.length,
      activeRuns: snapshot.activeRuns.length,
      stalledRuns: snapshot.stalledRuns.length,
      openWaits: snapshot.waits.length,
      openPolicyAlerts: snapshot.policyAlerts.filter(isOwnerPageAlert).length,
      trackedAgents: snapshot.agents.length,
      connectedHosts: snapshot.hosts.filter(({ connectionState }) => connectionState === "connected").length,
      totalHosts: snapshot.hosts.length,
      spendStatus: spendSnapshot.status === "available" ? "available" : "unavailable",
      adoption: adoptionCounts(adoption),
      generatedAt,
    };
  }

  async function readDetails(window: DigestWindow) {
    const [snapshot, rawDigest, lanes, decisions] = await Promise.all([
      health(), digest(window), get<Lane[]>("/v1/lanes"), get<Decision[]>("/v1/decisions?status=pending"),
    ]);
    const clean = textSanitizer(snapshot, rawDigest, lanes, [...decisions, ...rawDigest.sections.decisions]);
    // The list route has no goals. The digest's structured lane records include them.
    const goals = new Map(rawDigest.sections.lanes.map(({ id, goal }) => [id, goal]));
    const slugs = new Map(lanes.map(({ id, slug }) => [id, clean(slug)]));
    return {
      snapshot,
      adoption: rawDigest.sections.adoption,
      lanes: lanes.map(({ id, slug, name, status, priorityRank }) => ({
        slug: clean(slug), name: clean(name), status: oneOf(status, laneStatuses),
        priorityRank: finite(priorityRank), goal: withGoal(goals.get(id) ?? null, clean),
      })),
      decisions: decisions.filter(({ status }) => status === "pending").map((decision) => ({
        id: /^dec_[0-9a-f]{12}$/.test(decision.id) ? decision.id : null,
        laneSlug: decision.laneId === null ? null : slugs.get(decision.laneId) ?? null,
        authority: oneOf(decision.authority, decisionAuthorities),
        category: oneOf(decision.category, decisionCategories),
        urgency: oneOf(decision.urgency, decisionUrgencies),
        title: clean(decision.title),
        recommendation: clean(decision.recommendation),
        options: Array.isArray(decision.options) ? decision.options.flatMap((option) =>
          typeof option === "string" ? [clean(option)] : []) : [],
        createdAt: timestamp(decision.createdAt),
      })),
    };
  }

  return {
    async statusSummary() {
      const [snapshot, spendSnapshot, adoption] = await Promise.all([health(), spend(), get<AdoptionSummary>("/v1/adoption")]);
      return summary(snapshot, spendSnapshot, adoption, new Date().toISOString());
    },
    async listLanes() {
      return (await readDetails("01:00Z")).lanes;
    },
    async listOpenDecisions() {
      return (await readDetails("01:00Z")).decisions;
    },
    async decisionVerify(auditId: string) {
      const audit = await get<DecisionAudit>(`/v1/decisions/audit/${encodeURIComponent(auditId)}`);
      return {
        audit_id: audit.audit_id,
        decision_id: containsPrivateStatusText(audit.decision_id, [audit.actor.sub, audit.actor.email]) ? null : audit.decision_id,
        action: audit.action,
        active: audit.active,
        decision_sha256: audit.decision_sha256,
        created_at: audit.confirmed_at,
      };
    },
    async readLatestDigest(window: DigestWindow) {
      const [{ snapshot, adoption, lanes, decisions }, spendSnapshot] = await Promise.all([readDetails(window), spend()]);
      const status = summary(snapshot, spendSnapshot, adoption, new Date().toISOString());
      const ownerAlerts = snapshot.policyAlerts.filter(isOwnerPageAlert);
      const alerts = policyCodes.map((code) => ({
        code, count: ownerAlerts.filter(({ ruleCode }) => code === ruleCode).length,
      })).filter(({ count }) => count > 0);
      const counts = status.adoption;
      const markdown = [
        `# Ostrom digest · ${window}`,
        `Generated ${status.generatedAt}`,
        `${status.pendingOwnerDecisions} pending owner decisions · ${status.activeRuns} active runs · ${status.stalledRuns} stalled runs · ${status.openWaits} open waits · ${status.openPolicyAlerts} policy alerts`,
        `Spend data: ${status.spendStatus}`,
        ...(counts.products ? ["### Open-source adoption",
          `${counts.products} tracked products · ${counts.stars} stars · ${counts.forks} forks · `
          + `${counts.uniqueVisitorsWeek} visitors · ${counts.uniqueClonersWeek} cloners · `
          + `${counts.npmDownloads7d ?? "—"} npm downloads · ${counts.outsideIssues7d} outside issues · ${counts.outsidePrs7d} outside PRs (7d)`] : []),
        "## Open decisions",
        ...decisions.map(({ title, recommendation, options }) =>
          `- ${markdownText(title)} · ${markdownText(recommendation)}${options.map((option) => ` · ${markdownText(option)}`).join("")}`),
        "## Lanes",
        ...lanes.map(({ name, status, goal }) => `- ${markdownText(name)} · ${status ?? ""}${goal
          ? ` · ${markdownText(goal.statement)} · ${markdownText(goal.metricName)} ${goal.metricCurrent ?? "unknown"}/${goal.metricTarget ?? "unknown"} ${markdownText(goal.metricUnit)}`
          : ""}`),
        "## Policy alerts",
        ...alerts.map(({ code, count }) => `- ${markdownText(code)} · ${count}`),
      ].join("\n");
      return { window, summary: status, markdown };
    },
  };
}
