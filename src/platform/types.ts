import type { CapabilityId } from "./capabilities.ts";
import type { DispatchFields, HandbackFields, ReviewFields } from "../pilot/wire.ts";
import type { SourceFreshness } from "./freshness.ts";
import type { DatedQualityAudit } from "./quality-audits.ts";
import type { SemonCacheEstimate } from "./semon-api.ts";
import type { SemonBillingHeadline, SemonQuotaHeadroom } from "./spend-digest-cost.ts";

export const decisionAuthorities = ["owner", "chief_pm"] as const;
export const decisionCategories = ["spending", "credentials", "infra_network", "release", "direction", "policy_exception", "weekly_plan", "owner_action", "routine"] as const;
export const decisionUrgencies = ["incident", "blocking_today", "digest"] as const;
export const decisionStatuses = ["pending", "approved", "rejected", "superseded", "expired", "resolved", "deferred", "retracted"] as const;
export const decisionQuickActions = ["approve", "defer", "reply"] as const;
export const policyRuleModes = ["observe", "gate"] as const;
export const frictionKinds = ["correction", "repeated_ask", "owner_intervention", "gate_block", "policy_break", "retro_action"] as const;
export const frictionStatuses = ["open", "selected", "kept", "reverted"] as const;
export const connectorKinds = ["t3", "semon", "github", "magpie", "kiro", "antigravity", "codex"] as const;
export const laneStatuses = ["active", "paused", "archived"] as const;
export const laneRoles = ["chief_pm", "coordinator", "lane", "observer", "memory", "perception"] as const;
export const laneHarnesses = ["claude", "codex", "antigravity"] as const;
export const laneSlugPattern = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const checkpointKinds = ["status", "shipped", "eta", "blocked", "ack"] as const;
export const announcementPriorities = ["info", "action"] as const;
export const budgetScopes = ["team", "lane", "agent"] as const;
export const budgetPeriods = ["daily", "weekly", "monthly"] as const;
export const spendSources = ["semon", "magpie"] as const;
export const agentRoles = ["chief_pm", "manager", "worker", "sentinel"] as const;
export const agentStatuses = ["active", "idle", "waiting", "offline", "unknown"] as const;
export const runStatuses = ["running", "waiting_input", "waiting_approval", "completed", "failed", "interrupted", "cancelled", "stalled"] as const;

export type DecisionAuthority = typeof decisionAuthorities[number];
export type DecisionCategory = typeof decisionCategories[number];
export type DecisionUrgency = typeof decisionUrgencies[number];
export type DecisionStatus = typeof decisionStatuses[number];
export type PolicyRuleMode = typeof policyRuleModes[number];
export type FrictionKind = typeof frictionKinds[number];
export type FrictionStatus = typeof frictionStatuses[number];
export type ConnectorKind = typeof connectorKinds[number];
export type LaneStatus = typeof laneStatuses[number];
export type LaneRole = typeof laneRoles[number];
export type LaneHarness = typeof laneHarnesses[number];
export type BudgetScope = typeof budgetScopes[number];
export type BudgetPeriod = typeof budgetPeriods[number];
export type SpendSourceKind = typeof spendSources[number];
export type AgentRole = typeof agentRoles[number];
export type AgentStatus = typeof agentStatuses[number];
export type RunStatus = typeof runStatuses[number];

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export type CapabilityInterface = "cli" | "mcp" | "http" | "hayek";

export const identityShadowStatuses = [
  "unsigned", "unknown_key", "revoked_key", "expired_timestamp", "replayed_nonce", "invalid_signature",
  "lane_mismatch", "verified", "verifier_error",
] as const;
export type IdentityShadowStatus = typeof identityShadowStatuses[number];
export interface IdentityShadowAttribution {
  identityStatus: IdentityShadowStatus | null;
  identityKeyId: string | null;
  identityLaneId: string | null;
}

export interface AgentIdentityKey {
  keyId: string;
  laneId: string;
  agentId: string | null;
  publicKeySpkiB64: string;
  status: "active" | "revoked";
  createdAt: string;
  revokedAt: string | null;
}

export interface CapabilityWriteAuditEntry extends IdentityShadowAttribution {
  id: number;
  occurredAt: string;
  capabilityId: CapabilityId;
  capabilityName: string;
  interface: CapabilityInterface;
  actor: string;
  targetId: string | null;
  outcome: "succeeded" | "failed";
  errorCode: string | null;
}

export type RecordCapabilityWriteAuditInput = Omit<CapabilityWriteAuditEntry,
  "id" | "occurredAt" | "targetId" | "errorCode" | keyof IdentityShadowAttribution> & Partial<IdentityShadowAttribution> & {
  targetId?: string | null;
  errorCode?: string | null;
};


export interface Lane {
  id: string;
  slug: string;
  name: string;
  status: LaneStatus;
  ownerAgentId: string | null;
  priorityRank: number;
  role: LaneRole;
  ownerHost: string | null;
  ownerEnvId: string | null;
  ownerThreadId: string | null;
  ownerHarness: LaneHarness | null;
  group: string | null;
  parkedReason: string | null;
  projectPaths: string[];
  repositories: string[];
  silentThresholdHours: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface AddCheckpointInput {
  kind: typeof checkpointKinds[number];
  summary: string;
  ownerLine?: string;
  evidence?: JsonValue;
  refId?: string;
}

export const etaWaitReasons = ["owner", "ci", "review"] as const;
export type EtaWaitReason = typeof etaWaitReasons[number];

export interface EtaTaskKey {
  lane: string;
  taskId: string;
}

export interface EtaEstimateInput extends EtaTaskKey {
  estMin: number;
}

export interface EtaStartInput extends EtaEstimateInput {
  goalId?: string | null;
}

export interface EtaDoneInput extends EtaTaskKey {
  waitMin?: number | null;
  waitReason?: EtaWaitReason | null;
}

interface EtaTaskEstimate {
  taskId: string;
  goalId: string | null;
  initialEstMin: number;
  estMin: number;
  startedAt: string;
}

interface EtaWait {
  waitMin: number | null;
  waitReason: EtaWaitReason | null;
}

export interface EtaTask extends EtaTaskEstimate, EtaWait {
  lane: string;
  completedAt: string | null;
  updatedAt: string;
}

export const etaBasis = { kind: "last_completed", n: 5, threshold: 1.5, min_slips: 3 } as const;

export interface EtaReport {
  schema: "ostrom.eta/v1";
  asOf: string;
  basis: typeof etaBasis;
  lanes: {
    lane: string;
    recurringSlip: boolean;
    completedWindowCount: number;
    slippedCount: number;
    recentCompleted: (EtaTaskEstimate & EtaWait & { completedAt: string; actualMin: number; slipped: boolean })[];
    openOverdue: (EtaTaskEstimate & { elapsedMin: number; overdue: true })[];
  }[];
}

export interface LaneCheckpoint {
  id: string;
  laneId: string;
  laneSlug: string;
  laneName: string;
  kind: AddCheckpointInput["kind"];
  summary: string;
  ownerLine: string | null;
  evidence: JsonValue;
  refId: string | null;
  actorThread: string;
  createdAt: string;
}

export type HomeShipment = Pick<LaneCheckpoint, "id" | "laneSlug" | "laneName" | "createdAt"> & {
  ownerLine: string;
  mergeIdentity: [source: "merge", observedSha: string] | [source: "lane-merge", laneSlug: string, claimedSha: string] | null;
  checkpointIds: string[];
};

export type ThreadContextMetric = {
  host: string | null;
  threadId: string;
  tokens: number | null;
  maxTokens: number | null;
  pct: number | null;
  updatedAt: string | null;
};

export type HostAlertSummary = {
  name: string;
  host: string | null;
  lane?: string;
  severity: "critical" | "warning" | "info";
  summary: string | null;
  startsAt: string | null;
};

export type HostIncident = Omit<HostAlertSummary, "startsAt"> & { id: string; startsAt: string };

export interface LaneCheckinEntry {
  lane: Omit<Lane, "ownerAgentId" | "createdAt" | "updatedAt">;
  goal: Pick<Goal, "id" | "statement" | "metricName" | "metricCurrent" | "metricTarget" | "metricUnit" | "weekStart" | "completedAt"> | null;
  latestCheckpoint: Pick<LaneCheckpoint, "id" | "kind" | "summary" | "refId" | "createdAt"> | null;
  lastActivityAt: string | null;
  silentHours: number | null;
  thresholdHours: number;
  isSilent: boolean;
  activeRuns: number;
  pendingOwnerDecisions: number;
  openAlerts: number;
  firingAlerts: HostAlertSummary[];
  context: ThreadContextMetric | null;
}

export interface LaneCheckinResponse {
  generatedAt: string;
  alertSourceStatus: "observed" | "unavailable" | "unconfigured";
  lanes: LaneCheckinEntry[];
}

export interface LaneNudgeCandidate extends Pick<Lane, "slug" | "name" | "ownerHost" | "ownerEnvId"> {
  ownerThreadId: string;
  lastActivityAt: string | null;
  silentHours: number | null;
  thresholdHours: number;
  latestCheckpointAt: string | null;
  reason: string;
  suggestedMcpTool: "checkpoint_add";
}

export interface LaneNudgesResponse {
  generatedAt: string;
  candidates: LaneNudgeCandidate[];
}

export const rosterPeersMaxRows = 200;
export const rosterPeersPath = "/v1/roster/peers";
export const rosterDisplayQuery = "includeDisplay";

export interface PeersMarkdownResponse {
  generatedAt: string;
  laneCount: number;
  activeCount: number;
  parkedCount: number;
  markdown: string;
  peers: RosterPeer[];
  truncated: boolean;
}

export interface LaneDisplayMetadata {
  readonly canonicalRepo?: string;
  readonly ownerProjectId?: string;
  readonly logoRepo?: string;
  readonly logoPath?: string;
}

export interface RosterPeer extends LaneDisplayMetadata {
  slug: string;
  name: string;
  host: string | null;
  environmentId: string | null;
  threadId: string | null;
  role: LaneRole;
  status: LaneStatus;
  repositories: string[];
  projectPaths: string[];
  source: {
    status: "observed" | "unknown" | "unavailable" | "stale";
    connectionState: T3HostState["connectionState"] | null;
    lastCompleteOwnerListingAt: string | null;
    ownerListed: boolean | null;
  };
}

export interface CreateAnnouncementInput {
  title: string;
  body: string;
  scopeLanes?: string[];
  priority?: typeof announcementPriorities[number];
  evidence?: JsonValue;
  expiresAt?: string;
}

export interface Announcement {
  id: string;
  title: string;
  body: string;
  scopeLanes: string[];
  priority: NonNullable<CreateAnnouncementInput["priority"]>;
  authorLaneId: string;
  authorLaneSlug: string;
  authorLaneName: string;
  authorThread: string;
  evidence: JsonValue;
  expiresAt: string | null;
  createdAt: string;
  readCount: number;
  targetLaneCount: number;
  readByLaneSlugs: string[];
  readByCaller: boolean | null;
}

export interface Goal {
  id: string;
  laneId: string;
  statement: string;
  metricName: string;
  metricUnit: string | null;
  metricSource: string | null;
  metricCurrent: number | null;
  metricTarget: number;
  weekStart: string;
  weeklyPlan: JsonValue;
  approvedDecisionId: string | null;
  completedAt: string | null;
  updatedAt: string;
}

export interface GoalAuditEvent {
  id: number;
  laneId: string;
  goalId: string;
  action: "set" | "complete";
  callerThread: string;
  detail: JsonValue;
  createdAt: string;
}

export type FollowUpGoalStatus = "active" | "completed";

export interface Decision {
  id: string;
  laneId: string | null;
  authority: DecisionAuthority;
  category: DecisionCategory;
  urgency: DecisionUrgency;
  title: string;
  evidence: JsonValue;
  recommendation: string;
  options: JsonValue;
  status: DecisionStatus;
  requestedBy: string;
  decidedBy: string | null;
  answer: JsonValue;
  chosenOption: string | null;
  followUpGoalId: string | null;
  followUpGoalStatus: FollowUpGoalStatus | null;
  rationale: string | null;
  supersededById: string | null;
  createdAt: string;
  decidedAt: string | null;
  expiresAt?: string;
  ownerDeliveryStatus?: DecisionDeliveryStatus;
}

export interface OwnerActionSloWindow {
  operatorActions: { succeeded: number; failed: number; denied: number };
  decisionDeliveries: { delivered: number; failed: number; pending: number };
  good: number;
  bad: number;
  total: number;
  successRatePct: number | null;
  errorBudgetAllowedFailures: number;
  burnRate: number;
  errorBudgetConsumedPct: number;
  errorBudgetRemainingPct: number;
  status: "no_data" | "healthy" | "burning" | "exhausted";
}

export interface OwnerActionSloSummary {
  targetPct: number;
  errorBudgetTotalPct: number;
  window24h: OwnerActionSloWindow;
  window7d: OwnerActionSloWindow;
  window30d: OwnerActionSloWindow;
}

export type DecisionDeliveryStatus = "pending" | "pending_retry" | "delivered" | "failed";
export type OwnerDecisionAction = "approve" | "defer" | "reject" | "retract";
export type DecisionAuditAction = "approved" | "deferred" | "rejected" | "retracted";

export interface DecisionAudit {
  audit_id: string;
  decision_id: string;
  action: DecisionAuditAction;
  actor: { sub: string; email: string };
  decision_sha256: string;
  confirmed_at: string;
  retracted_at: string | null;
  retracted_audit_id: string | null;
  active: boolean;
  delivery_status: DecisionDeliveryStatus;
  wb_msg_id: string;
}

export interface DecisionEvent {
  id: number;
  decisionId: string;
  kind: "created" | "answered" | "superseded" | "expired";
  actor: string;
  detail: JsonValue;
  createdAt: string;
}

export interface DecisionVerification {
  valid: boolean;
  status: DecisionStatus | "not_found";
  reason: string;
  decision: Decision | null;
}

export interface PolicyRule {
  id: string;
  code: string;
  sourceRef: string;
  mode: PolicyRuleMode;
  params: JsonValue;
  enabled: boolean;
  updatedAt: string;
}

export interface PolicyEvent {
  id: string;
  ruleCode: string;
  laneId: string | null;
  summary: string;
  detail: JsonValue;
  createdAt: string;
}

export interface DigestReminderItemInput {
  key: string;
  summary: string;
  laneSlug?: string | null;
  detail?: Record<string, JsonValue> | null;
}

export interface SyncDigestRemindersInput {
  source: string;
  reminders: DigestReminderItemInput[];
}

export interface FrictionEntry {
  id: string;
  kind: FrictionKind;
  summary: string;
  status: FrictionStatus;
  laneId: string | null;
  ruleCode: string | null;
  dueDate: string | null;
  retroDate: string | null;
  createdAt: string;
}

export interface UpdateFrictionInput {
  status?: FrictionStatus;
  kind?: FrictionKind;
  dueDate?: string | null;
  retroDate?: string | null;
  summary?: string;
}

export interface Budget {
  id: string;
  scopeKind: BudgetScope;
  scopeId: string | null;
  period: BudgetPeriod;
  capUsd: number;
  warnPct: number;
  spendSource: SpendSourceKind;
  enabled: boolean;
  updatedAt: string;
}

export interface SpendSnapshot {
  sessionUid: string;
  source: SpendSourceKind;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  usdEst: number | null;
  sourceReportedUsd: number | null;
  billedUsd: number | null;
  coverage: string | null;
  snapshotId: string | null;
  asOf: string | null;
  observedAt: string;
}

export type T3Delegation = {
  parentRef: string | null;
  awaitedThreadIds: string[];
  waitingFor?: "input" | "worker" | "ci" | null;
};

export interface Agent {
  id: string;
  role: AgentRole;
  laneId: string | null;
  connectorKind: ConnectorKind;
  hostId: string;
  externalRef: string;
  label: string;
  status: AgentStatus;
  lastSeenAt: string | null;
  delegation: T3Delegation | null;
  updatedAt: string;
}

export interface SemonSessionIdentity {
  originNamespace: string;
  nativeHarness: string;
  nativeSessionId: string;
}

export function isSemonKey(value: unknown): value is string {
  return typeof value === "string" && /^[\w.:@/+=-]{1,256}$/.test(value);
}

export interface Run {
  id: string;
  agentId: string;
  laneId: string | null;
  connectorKind: ConnectorKind;
  hostId: string;
  externalRunRef: string;
  status: RunStatus;
  model: string | null;
  startedAt: string | null;
  completedAt: string | null;
  failureCount: number;
  waitingDetail: JsonValue;
  semonSessionUid: string | null;
  semonIdentity: SemonSessionIdentity | null;
  updatedAt: string;
}

export interface T3HostState {
  hostId: string;
  label: string;
  mcpUrl: string;
  webUrl: string | null;
  originNamespace: string | null;
  environmentId: string | null;
  serverVersion: string | null;
  tokenExpiresAt: string | null;
  connectionState: "connecting" | "connected" | "stale" | "auth_expired" | "disconnected";
  lastReconciledAt: string | null;
  lastEventAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  failureStreak: number;
  partialCoverage: boolean;
  updatedAt: string;
}

export interface T3PendingWait {
  hostId: string;
  threadId: string;
  requestId: string;
  kind: "user_input" | "approval";
  questions: JsonValue;
  occurredAt: string;
  resolvedAt: string | null;
  resolution: string | null;
}

export interface T3ThreadPr {
  hostId: string;
  threadId: string;
  prHost: string;
  repository: string;
  number: number;
  url: string;
  source: string;
  state: "open" | "closed" | "merged" | null;
  watching: boolean;
  title: string | null;
  headBranch: string | null;
  baseBranch: string | null;
  isDraft: boolean | null;
  lastWakeOutcome: string | null;
  lastWakeSummary: string | null;
  lastWakeAt: string | null;
  mergedAt: string | null;
}

export interface OwnerInteractionCounts {
  typedMessages: number;
  cardAnswers: number;
  cardPrompts?: number | null;
  secretPrompts: number;
  secretSaved: number;
}

export interface OwnerInteractionDay extends OwnerInteractionCounts {
  day: string;
}

export interface OwnerInteractionHourRow extends OwnerInteractionCounts {
  hourUtc: string;
}

export interface OwnerInteractionRollupInput {
  hostId: string;
  coverageStartAt?: string | null;
  latestInteractionAt?: string | null;
  days: OwnerInteractionDay[];
  hours?: OwnerInteractionHourRow[];
}

export interface PilotMessage {
  provider: "antigravity" | "claude" | "codex";
  threadId: string;
  runId: string;
  messageId: string;
  at: string;
}

export interface PilotUnjoined {
  source: PilotMessage;
  kind: "dispatch" | "handback" | "review" | "multiple";
  reason: "malformed" | "unsupported_schema" | "wrong_origin" | "duplicate_dispatch" | "missing_dispatch"
    | "pre_launch_blocked" | "dispatch_mismatch" | "conflicting_terminal" | "review_mismatch" | "missing_handback";
  fields?: DispatchFields | HandbackFields | ReviewFields;
}

interface PilotAttempt {
  fields: HandbackFields;
  dispatch: PilotMessage;
  handback: PilotMessage;
  earlyStop: PilotMessage | null;
  review: PilotMessage | null;
}

export interface PilotAttemptReport {
  hostId: string;
  available: boolean;
  confirmed: PilotAttempt[];
  provisional: PilotAttempt[];
  unjoined: PilotUnjoined[];
}

export interface OwnerInteractionSource {
  hostId: string;
  coverageStartAt: string | null;
  latestInteractionAt: string | null;
  lastSyncedAt: string;
}

export interface OwnerInteractionSummary {
  sources: OwnerInteractionSource[];
  days: (OwnerInteractionDay & { hostId: string; updatedAt: string })[];
}

export interface FactoryMetrics {
  ownerInteractionsPerUnit: {
    mergedPrs7d: number;
    completedGoals7d: number;
    ownerInteractions7d: number;
    ownerResponses7d: number;
    typedMessages7d: number;
    cardAnswers7d: number;
    secretPrompts7d: number;
    secretSaved7d: number;
    interactionsPerDay7d: number | null;
    decisionPrompts7d: number;
    decisionPromptsPerDay7d: number | null;
    observedDays7d: number;
    coverageStartAt: string | null;
    hostCount: number;
    source: "native_t3" | "pending_wait_fallback";
    s5BaselinePerDay: number | null;
    s5BaselineSource: string | null;
    s5BaselineLabel?: string | null;
    value: number | null;
    interactionsPerMergedPr: number | null;
    interactionsPerGoalDone: number | null;
    responsesPerMergedPr: number | null;
    missingReason?: string;
    prevValue: number | null;
    wowDelta: number | null;
  };
  weeklyGoalsHit: { completed: number; total: number; rate: number | null; weekStart: string };
  goalCycleTime: { medianHours: number | null; sampleSize: number; windowDays: 14 };
  ciFailureRate: { totalPrs: number; observedPrs: number; failedPrs: number; twoFailureStops: number;
    coverage: number | null; rate: number | null };
  ownerEscalationsPerOutput: {
    ownerPrompts7d: number;
    ownerDecisions7d: number;
    ownerPageAlerts7d: number;
    totalEscalations7d: number;
    value: number | null;
  };
  ciVerifiedMergeRate: { verifiedMergedPrs: number; observedMergedPrs: number; totalMergedPrs: number;
    coverage: number | null; rate: number | null; windowDays: 7 };
  dailySeries14d: FactoryDay[];
}

export interface FactoryDay extends OwnerInteractionDay {
  mergedPrs: number;
  completedGoals: number;
  ownerInteractions: number;
  decisionPrompts: number;
}

type FactoryInteractionTotals = { [K in keyof OwnerInteractionCounts]: number | null } & {
  ownerInteractions: number | null;
  decisionPrompts: number | null;
};

export type FactoryBucket = FactoryInteractionTotals & Pick<FactoryDay, "mergedPrs" | "completedGoals"> & {
  bucket: string;
  label: string;
  pricedUsd: number | null;
  spendObservedAt?: string | null;
  pricedSteps: number | null;
  unpricedSteps: number | null;
  costPerGoalDone: number | null;
  costPerMergedPr: number | null;
};

export const factoryRanges = ["today", "24h", "7d", "14d", "30d", "90d"] as const;
export const factoryGranularities = ["hour", "day"] as const;
export interface FactoryRangeOptions {
  range?: string;
  from?: string;
  to?: string;
  granularity?: string;
  tz?: string;
}

export interface CalendarZone {
  timeZone: string;
  timeZoneOffset: string;
}

export type FactorySpendBucket = Pick<FactoryBucket, "bucket" | "label" | "pricedUsd" | "pricedSteps" | "unpricedSteps"
  | "spendObservedAt" | "costPerGoalDone" | "costPerMergedPr"> & {
    completedGoals: number | null;
    mergedPrs: number | null;
    partial: boolean;
    /** Selected spend interval when it differs from the UTC activity bucket. */
    spendInterval?: { from: string; to: string };
  };

export interface FactoryRangeMetrics extends CalendarZone {
  range: typeof factoryRanges[number] | "custom";
  from: string;
  to: string;
  /** Exclusive cutoff used for the Factory goal and merge counts. */
  countedThrough: string;
  granularity: typeof factoryGranularities[number];
  s5BaselinePerDay: number | null;
  s5BaselinePerBucket: number | null;
  s5BaselineLabel?: string | null;
  hourlyAvailable?: boolean;
  series: FactorySeriesBucket[];
  spendTimeZone: string;
  todayPricedUsd: number | null;
  todayTimeZone: string;
  todaySpendDate: string;
  /** Separate spend buckets for UTC daily fallback or multiple intervals in one UTC activity hour. */
  spendSeries?: FactorySpendBucket[];
  spend: { rollupPaused: boolean; observedAt: string | null; todayObservedAt: string | null; pricedUsd: number | null; pricedSteps: number; unpricedSteps: number; unpricedShare: number | null;
    stale?: boolean; todayStale?: boolean;
    estimatedUsd?: number; usdEstimated?: boolean;
    knownCacheProxyUsd?: number; antigravityListUsd?: number;
    completedGoals?: number; mergedPrs?: number;
    goalCostWindowUnverified?: boolean;
    prCostWindowUnverified?: boolean;
    costPerGoalDone: number | null;
    costPerMergedPr: number | null; bucketsWithSpend: number; bucketsMissingSpend: number; partialBackfill: boolean;
    missingReason?: string; missingSince?: string | null };
  ownerInteractionsPerUnit: FactoryInteractionTotals & Pick<FactoryDay, "mergedPrs" | "completedGoals">
    & Pick<FactoryMetrics["ownerInteractionsPerUnit"], "value" | "interactionsPerMergedPr" | "interactionsPerGoalDone" | "responsesPerMergedPr" | "coverageStartAt" | "hostCount" | "source" | "s5BaselineSource">
    & { ownerResponses: number | null; observedDays: number; interactionsPerDay: number | null; decisionPromptsPerDay: number | null;
      observedThroughAt?: string | null; missingReason?: string; missingSince?: string | null };
  weeklyGoalsHit: Omit<FactoryMetrics["weeklyGoalsHit"], "weekStart">;
  goalCycleTime: Omit<FactoryMetrics["goalCycleTime"], "windowDays"> & { windowDays: number };
  ciFailureRate: FactoryMetrics["ciFailureRate"];
  ownerEscalationsPerOutput: {
    ownerPrompts: number | null; ownerDecisions: number; ownerPageAlerts: number;
    totalEscalations: number | null; value: number | null;
  };
  ciVerifiedMergeRate: Omit<FactoryMetrics["ciVerifiedMergeRate"], "windowDays"> & { windowDays: number };
}

export type FactorySeriesBucket = FactoryBucket & Pick<FactorySpendBucket, "partial" | "spendInterval">;
export type FactoryResponse = FactoryRangeMetrics & { sourceFreshness: SourceFreshness[] };

export interface AnalyticsSpendDigest {
  dateUtc: string;
  generatedAtUtc: string;
  cacheEstimation?: { today: AnalyticsCacheEstimate; prev_7d: AnalyticsCacheEstimate };
  billingHeadline?: SemonBillingHeadline | null;
  quotaHeadroom?: SemonQuotaHeadroom;
  eodProjection: {
    elapsedDayFraction: number;
    exactProjectedUsd: number | null;
    exactPrev7dDailyUsd: number | null;
    exactVs7dRatio: number | null;
    combinedProjectedUsd: number | null;
    combinedVs7dRatio: number | null;
  } | null;
  pricingCoverage: {
    pricedPct: number | null;
    prev7dPricedPct: number | null;
    exactPct: number | null;
    proxyPct: number | null;
    rangePct: number | null;
    unpricedPct: number | null;
  } | null;
  byLane: { lane: string; todayUsd: number | null; prev7dDailyAvgUsd: number | null }[];
  byModel: { harness: string; model: string; todayUsd: number | null; prev7dDailyAvgUsd: number | null }[];
  byRoute: { route: string; access: string; calls: number; todayUsd: number | null }[];
  antigravityQuota: { quotaPct: number | null; limitHits24h: number | null; nextWeeklyResetUtc: string | null } | null;
}

export interface AnalyticsCacheEstimate {
  usd: number | null;
  range: [number, number] | null;
  estimatedTokens: number | null;
  unknownTokens: number | null;
  estimatedSteps: number | null;
  unknownSteps: number | null;
  cohorts: SemonCacheEstimate[];
}

export interface AnalyticsCacheEstimateSource {
  harness: string;
  model: string | null;
  route: string | null;
  fallbackLevel: string;
  windowDays: number;
  windowStart: string;
  windowEnd: string;
  sampleSize: number;
  backtestErrorPct: number | null;
  backtestWindowStart: string | null;
  backtestWindowEnd: string | null;
  backtestSampleSize: number | null;
}

export interface AnalyticsCostUnpriced {
  estimateSources?: AnalyticsCacheEstimateSource[];
  totalTokens: number;
  cacheRangeOnlyTokens: number;
  estimatedTokens: number;
  estimatedUsd: number;
  unpricedTokens: number;
  cacheUnknownTokens: number;
  cacheUnknownRange: [number, number] | null;
  antigravityListUsd: number;
  byHarness: {
    harness: string;
    tokens: number;
    unpricedTokens: number;
    cacheUnknownTokens: number;
    cacheUnknownRange: [number, number] | null;
  }[];
}

export interface AnalyticsWindowSpend {
  estimateSources?: AnalyticsCacheEstimateSource[];
  exactUsd: number;
  estimatedUsd: number;
  totalUsd: number;
  priorExactUsd: number;
  priorEstimatedUsd: number;
  priorTotalUsd: number;
  usdEstimated: boolean;
  cacheRangeOnlyTokens: number;
  antigravityListUsd: number;
  totalTokens: number;
  pricedSteps?: number;
  unpricedSteps?: number;
  unpricedTokens: number;
  cacheUnknownTokens: number;
  totalUnpricedTokens: number;
  cacheUnknownRange: [number, number] | null;
}

export interface AnalyticsWindowLaneSpend extends AnalyticsWindowSpend {
  lane: string;
  name: string;
  status: LaneStatus | "unmapped";
}

export interface AnalyticsWindowModelSpend extends AnalyticsWindowSpend {
  harness: string;
  model: string;
}

export interface AnalyticsWindowRouteSpend {
  label: string;
  access: string;
  calls: number;
  usdEst: number | null;
  usdRange: [number, number] | null;
  unpricedTokens: number;
  exactUsd?: number;
  estimatedUsd?: number;
  usdEstimated?: boolean;
  listEstUsd?: number;
  source: "window_route" | "window_harness";
}

export interface AnalyticsCostWindowBreakdown {
  comparisonBasis: "same_time_yesterday" | "semon_window";
  timeZone: string;
  bounds?: { start: string; end: string; asOf: string };
  byLane: AnalyticsWindowLaneSpend[];
  unmapped: AnalyticsWindowLaneSpend;
  byModel: AnalyticsWindowModelSpend[];
  byRoute: AnalyticsWindowRouteSpend[];
}

export interface AnalyticsTodaySpend {
  exactUsd: number | null;
  knownCacheProxyUsd: number;
  cacheEstimatedUsd?: number | null;
  cacheUnknownRange: [number, number] | null;
  antigravityListUsd: number;
  partial: boolean;
}

export interface AnalyticsTodaySpendBreakdown {
  total: AnalyticsTodaySpend;
  priorExactUsd: number | null;
  byLane: (AnalyticsTodaySpend & { lane: string })[];
  byModel: (AnalyticsTodaySpend & { harness: string; model: string })[];
  byRoute?: AnalyticsSpendDigest["byRoute"];
}

export interface FeedbackLoopStats {
  sampleCount: number;
  medianMinutes: number | null;
  p90Minutes: number | null;
}

export interface FeedbackLoopMetric {
  current: FeedbackLoopStats;
  prior: FeedbackLoopStats;
  deltaPct: number | null;
  source: string;
  cause: string;
}

export interface AnalyticsFeedbackLoops {
  workerSession: FeedbackLoopMetric;
  ownerDecisionWait: FeedbackLoopMetric & { openCount: number };
  taskTurnaround: FeedbackLoopMetric & { workerActiveMedianMinutes: number | null; pastEtaCount: number };
  dispatchToMerge: FeedbackLoopMetric;
}

export interface AnalyticsSummary extends Pick<FactoryRangeMetrics, "range" | "from" | "to" | "granularity" | "timeZone" | "timeZoneOffset" | "spendTimeZone">,
  Partial<Pick<FactoryRangeMetrics, "todayPricedUsd" | "series" | "spendSeries">> {
  spend: Pick<FactoryRangeMetrics["spend"], "rollupPaused" | "observedAt"> & Partial<FactoryRangeMetrics["spend"]>;
  delivery: {
    currentRange?: Pick<FactoryRangeMetrics, "countedThrough" | "ownerInteractionsPerUnit" | "weeklyGoalsHit" | "goalCycleTime"
      | "s5BaselineLabel" | "s5BaselinePerDay" | "s5BaselinePerBucket" | "hourlyAvailable">;
    priorRange: { from: string; to: string; series: FactorySeriesBucket[]; spendTimeZone?: string } | null;
    completeDelta: {
      completeDays: number;
      completeHours?: number;
      comparisonBasis?: "same_time_yesterday";
      mergedPrs: number;
      priorMergedPrs: number;
      completedGoals: number;
      priorCompletedGoals: number;
      ownerInteractions: number | null;
      priorOwnerInteractions: number | null;
      decisionPrompts: number | null;
      priorDecisionPrompts: number | null;
      pricedUsd: number | null;
      priorPricedUsd: number | null;
      costPerGoalDone: number | null;
      costPerMergedPr: number | null;
      priorCostPerGoalDone: number | null;
      priorCostPerMergedPr: number | null;
      interactionsPerMergedPr: number | null;
      priorInteractionsPerMergedPr: number | null;
    } | null;
    mergedPrsByRepo: { repository: string; current: number; prior: number }[];
    repositoryWindow?: {
      current: { from: string; to: string; total: number };
      prior: { from: string; to: string; total: number } | null;
    };
  };
  cost: {
    digest: AnalyticsSpendDigest | null;
    cacheEstimate?: AnalyticsCacheEstimate | null;
    todayBreakdown?: AnalyticsTodaySpendBreakdown | null;
    unpriced?: AnalyticsCostUnpriced | null;
    todayUnpriced?: AnalyticsCostUnpriced | null;
    windowBreakdown?: AnalyticsCostWindowBreakdown | null;
    completeDelta: {
      completeDays: number;
      completeHours?: number;
      comparisonBasis?: "same_time_yesterday" | "semon_window";
      priorPrCostWindowUnverified?: boolean;
      completedGoals?: number;
      priorCompletedGoals?: number | null;
      mergedPrs?: number;
      priorMergedPrs?: number | null;
      pricedUsd: number | null;
      priorPricedUsd: number | null;
      estimatedUsd?: number;
      priorEstimatedUsd?: number;
      costPerGoalDone: number | null;
      costPerMergedPr: number | null;
      priorCostPerGoalDone: number | null;
      priorCostPerMergedPr: number | null;
      pricedShare: number | null;
      priorPricedShare: number | null;
    } | null;
    todayCompare: {
      currentUsd: number | null;
      priorUsd: number | null;
      estimatedUsd?: number;
      priorEstimatedUsd?: number;
      mode: "same_time_yesterday" | "yesterday";
    };
  };
  quality: {
    feedbackLoops: AnalyticsFeedbackLoops;
    pilotSummary: {
      total: number;
      accepted: number;
      failed: number;
      earlyStop: number;
      blocked: number;
      byTier: { tier: string; total: number; accepted: number; failed: number }[];
      byReason: { reason: string; count: number }[];
    };
    repoChecks: { repository: string; prs: number; failingPrs: number; multiFailPrs: number }[];
    policyEvents: { ruleCode: string; inRangeCount: number; openCount: number }[];
    openFriction: { id: string; kind: string; ruleCode: string | null; summary: string; laneId: string | null; createdAt: string }[];
  };
  adoption: {
    trafficDaily: { day: string; views: number; uniqueVisitors: number; clones: number; uniqueCloners: number }[];
    socialProfiles: {
      platform: string; handle: string; label: string | null; snapshotDate: string; followersCount: number | null; postsCount: number | null;
    }[];
  };
}

export type ObservationStatus = "observed" | "unavailable" | "unconfigured";
export type GoalMetricInput = {
  metricInputStatus: ObservationStatus;
  metricInputReason?: string;
  measuredMetric: { source: string; value: number | null; observedAt: string | null } | null;
};
export type LaneDetailResponse = ReturnType<typeof import("./lane-detail.ts").readLaneDetail>;
export type LaneMonitoringAlerts = { alertSourceStatus: ObservationStatus; monitoringAlerts: HostAlertSummary[] };

export type AnalyticsSummaryResponse = AnalyticsSummary & {
  quality: { qualityAuditsStatus: ObservationStatus; datedAudits: DatedQualityAudit[]; auditFreshness: SourceFreshness };
};

export interface GitHubMergedPrInput {
  prHost?: string;
  repository: string;
  number: number;
  mergedAt: string;
  headSha?: string | null;
  mergeSha?: string | null;
  title?: string | null;
  baseRef?: string | null;
}

export interface GitHubPrObservation {
  headSha: string | null;
  isDraft: boolean;
  rollupState: "pending" | "success" | "failure" | "error" | "closed";
  totalChecks: number;
  failedChecks: number;
  mergedChecked?: boolean;
}

export interface GitHubPrCheck extends Omit<GitHubPrObservation, "mergedChecked"> {
  repository: string;
  number: number;
  consecutiveFailures: number;
  failureStreak: number;
  lastCheckedAt: string;
  mergedCheckedAt: string | null;
  lastError: string | null;
  updatedAt: string;
}

export interface SpendSummaryFilter {
  scopeKind: BudgetScope;
  scopeId: string | null;
  period: BudgetPeriod;
  source: SpendSourceKind;
}

export interface SpendRollup extends SpendSummaryFilter {
  since: string;
  until: string;
  sessionCount: number;
  unpricedCount: number;
  incompleteCount: number;
  usdEst: number | null;
  sourceReportedUsd: number | null;
  billedUsd: number | null;
  preferredUsd?: number | null;
  coverage: string | null;
  snapshotId: string | null;
  asOf: string | null;
  observedAt: string;
  dashboardEstimate?: DashboardSpendEstimate;
  buckets?: SpendBucketRollup[];
}

export interface SpendBucketRollup {
  granularity: "day" | "hour";
  bucket: string;
  source: SpendSourceKind;
  pricedUsd: number | null;
  pricedSteps: number;
  unpricedSteps: number;
  observedAt: string;
}

export const dashboardSpendWindowKeys = ["yesterday", "7d", "30d", "today"] as const;
export type DashboardSpendWindowKey = typeof dashboardSpendWindowKeys[number];
export type SpendMethodTokens = { exact: number; proxy: number; range: number };
export type SpendMethodShares = SpendMethodTokens & { unpriced?: number };

export interface DashboardSpendWindow {
  key: DashboardSpendWindowKey;
  since: string;
  until: string;
  usdEst: number | null;
  methodTokens: SpendMethodTokens | null;
  unpricedTokens?: number;
}

export interface DashboardSpendEstimate {
  windows: DashboardSpendWindow[];
}

export function dashboardSpendWindows(now: Date | string): DashboardSpendWindow[] {
  const until = new Date(now).toISOString();
  const midnight = Date.parse(until.slice(0, 10));
  return dashboardSpendWindowKeys.map((key, index) => ({
    key,
    since: new Date(midnight - [1, 7, 30, 0][index]! * 86_400_000).toISOString(),
    until: key === "today" ? until : new Date(midnight).toISOString(),
    usdEst: null,
    methodTokens: null,
  }));
}

// Wire format from onsager-ai/semon@9b4d1240fcc325cbcaf15f49d1b9f97aba1cfb29.
// Each USD field has its own valuation basis. The pilot never supplies a spend total.
export interface SemonPricingPilotReport {
  cohort: string;
  scenario: string;
  since_utc: string;
  until_utc: string;
  asi_snapshot: string;
  eligible_steps: number;
  eligible_tokens: number;
  supported_tokens: number;
  unsupported_tokens: number;
  unsupported_token_share_pct: number | null;
  supported_unpriced_tokens: number;
  verified_tokens: number;
  verified_native_list_usd: number | null;
  verified_token_coverage_pct: number | null;
  raw_verified_token_coverage_pct: number | null;
  requested_route_standard_list_scenario_usd: number | null;
  incremental_scenario_steps: number;
  incremental_scenario_tokens: number;
  plain_codex_estimate_label: string;
  plain_codex_estimate_usd: number | null;
  plain_codex_estimate_steps: number;
  plain_codex_estimate_tokens: number;
  verified_or_scenario_tokens: number;
  verified_or_scenario_token_coverage_pct: number | null;
  verified_or_scenario_95_pct_gate_met: boolean | null;
  raw_verified_or_scenario_token_coverage_pct: number | null;
  unvalued_tokens_by_cause: Record<string, { tokens: number; steps: number; supported: boolean }>;
  rate_history_fingerprint: string | null;
  billing_mode: string | null;
  reported_usd: number | null;
}

export function spendWindow(period: BudgetPeriod, now: Date | string): { since: string; until: string } {
  const until = new Date(now).toISOString();
  const start = new Date(`${until.slice(0, 10)}T00:00:00Z`);
  if (period === "weekly") start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
  if (period === "monthly") start.setUTCDate(1);
  return { since: start.toISOString(), until };
}

export interface AdoptionProduct {
  slug: string;
  name: string;
  laneSlug: string | null;
  repository: string;
  npmPackage: string | null;
}

export interface AdoptionReferrer {
  referrer: string;
  count: number;
  uniques: number;
}

export interface AdoptionSnapshot extends AdoptionProduct {
  archived: boolean;
  snapshotDate: string;
  capturedAt: string;
  stars: number;
  forks: number;
  views14d: number;
  uniqueVisitors14d: number;
  viewsWeek: number;
  uniqueVisitorsWeek: number;
  trafficWeekStart: string | null;
  trafficWeekComplete: boolean;
  clones14d: number;
  uniqueCloners14d: number;
  clonesWeek: number;
  uniqueClonersWeek: number;
  topReferrers: AdoptionReferrer[];
  npmDayDate: string | null;
  npmDownloadsDay: number | null;
  npmDownloads7d: number | null;
  outsideWindowStart: string;
  outsideWindowEnd: string;
  outsideIssues7d: number;
  outsidePrs7d: number;
}

export interface AdoptionDailyTraffic {
  day: string;
  views: number;
  uniqueVisitors: number;
  clones: number;
  uniqueCloners: number;
}

export interface AdoptionCapture {
  snapshot: AdoptionSnapshot;
  dailyTraffic: AdoptionDailyTraffic[];
}

export const adoptionDeltaFields = [
  "stars", "forks", "uniqueVisitorsWeek", "viewsWeek", "uniqueClonersWeek",
  "npmDownloadsDay", "npmDownloads7d", "outsideIssues7d", "outsidePrs7d",
] as const;

interface AdoptionSocialSnapshot {
  platform: "bluesky";
  handle: string | null;
  label: string | null;
  snapshotDate: string;
  capturedAt: string;
}

export interface AdoptionSocialProfileSnapshot extends AdoptionSocialSnapshot {
  actor: string;
  followersCount: number | null;
  postsCount: number | null;
}

export interface AdoptionPostSnapshot extends AdoptionSocialSnapshot {
  uri: string;
  actor: string | null;
  productSlug: string | null;
  postText: string | null;
  publishedAt: string | null;
  likeCount: number | null;
  repostCount: number | null;
  replyCount: number | null;
  quoteCount: number | null;
  viewsCount: number | null;
}

export const adoptionPostDeltaFields = ["likeCount", "repostCount", "replyCount", "quoteCount"] as const;

export interface AdoptionPublishedPostCapture {
  profiles: AdoptionSocialProfileSnapshot[];
  posts: AdoptionPostSnapshot[];
}

export interface AdoptionSocialProfileSummary {
  latest: AdoptionSocialProfileSnapshot;
  wow: { baselineDate: string; followersCount: number | null } | null;
}

export interface AdoptionPostSummary {
  latest: AdoptionPostSnapshot;
  wow: (Record<typeof adoptionPostDeltaFields[number], number | null> & { baselineDate: string }) | null;
}

export const adoptionPageViewDeltaFields = ["pageviewsDay", "visitorsDay", "pageviews7d", "visitors7d"] as const;

type AdoptionPageViewCounts = Record<typeof adoptionPageViewDeltaFields[number], number | null>;

export interface AdoptionPageViewSnapshot extends AdoptionPageViewCounts {
  platform: "vercel";
  projectSlug: string;
  projectName: string;
  requestPath: string;
  snapshotDate: string;
  capturedAt: string;
  windowDay: string;
  window7dStart: string;
  window7dEnd: string;
}

export interface AdoptionPageViewSummary {
  latest: AdoptionPageViewSnapshot;
  wow: (AdoptionPageViewCounts & { baselineDate: string }) | null;
}

export interface AdoptionPublicationEvent {
  externalId: string;
  campaignId: string;
  campaignSlug: string;
  postId: string;
  postSlug: string;
  title: string;
  channel: string;
  lang: string;
  mode: string;
  status: "posted";
  targetUrl: string | null;
  postedUrl: string | null;
  postedAt: string | null;
  capturedAt: string;
}

export interface AdoptionSummary {
  observedAt: string;
  products: Array<{
    latest: AdoptionSnapshot & { historyDays: number };
    wow: (Record<typeof adoptionDeltaFields[number], number | null> & { baselineDate: string }) | null;
    views7d: number | null;
    views7dDelta: number | null;
    clones7d: number | null;
    clones7dDelta: number | null;
  }>;
  publishedPosts: { profiles: AdoptionSocialProfileSummary[]; posts: AdoptionPostSummary[] };
  publications: AdoptionPublicationEvent[];
  pageViews: AdoptionPageViewSummary[];
}

export type AdoptionDetail = { key: string } & (
  { kind: "product"; snapshots: AdoptionSnapshot[]; dailyTraffic: AdoptionDailyTraffic[] }
  | { kind: "post"; snapshots: AdoptionPostSnapshot[] }
  | { kind: "page"; snapshots: AdoptionPageViewSnapshot[] }
);

export type ControlModelSignalStatus = "live" | "partial" | "stale" | "missing";

export interface ControlModelHealthSignal {
  status: ControlModelSignalStatus;
  source: string;
  observedAt: string | null;
  gap: string | null;
}

interface ControlModelDeliverableCounts {
  mergedPrs7d: number;
  completedGoals7d: number;
  completedTasks30d: number | null;
}

interface ControlModelUnitCost extends ControlModelHealthSignal {
  perMergedPr7d: number | null;
  perGoalDone7d: number | null;
}

interface ControlModelWindowedUnitCost extends ControlModelUnitCost {
  weekStatus: ControlModelSignalStatus;
  todayStatus: ControlModelSignalStatus;
  todayObservedAt: string | null;
}

export interface ControlModelHealthSnapshot {
  mode: "shadow_readout";
  actuationEnabled: false;
  generatedAt: string;
  windowDays: 7;
  knownGaps: { id: string; label: string; detail: string }[];
  advisory: ControlModelAdvisorySnapshot;
  costPerDeliverable: ControlModelHealthSignal & ControlModelDeliverableCounts & {
    exactRealCompute: ControlModelWindowedUnitCost & { usd7d: number | null; usdToday: number | null };
    flatSubscriptionShadow: ControlModelWindowedUnitCost & {
      listUsd7d: number | null;
      listUsdToday: number | null;
      recordedPlanName: string | null;
      recordedPlanMonthlyUsd: number | null;
      recordedPlanDailyUsd: number | null;
    };
    proxyAndRangeEstimates: ControlModelUnitCost & {
      proxyUsd7d: number | null;
      proxyUsdToday: number | null;
      cacheUnknownUsdRange7d: [number, number] | null;
      cacheUnknownTokens7d: number | null;
      cacheUnknownSteps7d: number | null;
      cacheUnknownUsdRangeToday: [number, number] | null;
      cacheUnknownTokensToday: number | null;
      cacheUnknownStepsToday: number | null;
    };
    pricingCoverage: { pricedPct: number; exactPct: number; proxyPct: number; rangePct: number; unpricedPct: number } | null;
  };
  quality: ControlModelHealthSignal & {
    firstPassCi: ControlModelHealthSignal & {
      passRate7d: number | null;
      observedPrs: number;
      failedPrs: number;
      verifiedMergedPrs: number;
      ciVerifiedMergeRate: number | null;
    };
    firstPassVerification: ControlModelHealthSignal & { passRate7d: number | null; sampleSize7d?: number | null };
    rework: ControlModelHealthSignal & {
      multiFailPrs7d: number;
      twoFailureStops7d: number;
      openCorrectionFriction: number;
      workerRetryRate: number | null;
    };
    reworkCost: ControlModelHealthSignal & { usd7d: null; shareOfExactCompute: null };
    incidents: ControlModelHealthSignal & {
      ownerActionSuccess7d: number | null;
      ownerActionErrorBudgetBurn7d: number | null;
      activeHostAlerts: number | null;
      hostLimitAlerts7d: number | null;
      structuredIncidents7d: null;
      unplannedReverts7d: null;
    };
  };
  throughput: ControlModelHealthSignal & ControlModelDeliverableCounts & {
    mergedPrsPerDay7d: number;
    completedGoalsPerDay7d: number;
    prAndGoalStatus: "live";
    tasksObservedAt: string | null;
    tasksStatus: "partial" | "stale" | "missing";
  };
  deliveryFlow: ControlModelHealthSignal & {
    ownerDecisionWaitMedianMin: number | null;
    ownerDecisionWaitP90Min: number | null;
    openOwnerWaits: number;
    taskTurnaroundMedianMin: number | null;
    taskTurnaroundP90Min: number | null;
    workerActiveMedianMin: number | null;
    dispatchToMergeMedianMin: number | null;
    dispatchToMergeP90Min: number | null;
    goalCycleMedianHours: number | null;
    goalCycleSampleSize: number;
    mergeToLiveMedianMin: null;
  };
  coordinationLoad: ControlModelHealthSignal & {
    taggedMessages7d: number | null;
    messagesPerMergedPr7d: number | null;
    messagesPerGoalDone7d: number | null;
    messagesToChief7d: number | null;
    routineDirectCount7d: number | null;
    routineDirectShare7d: number | null;
    chiefInboundShare7d: number | null;
    chiefInboundSharePrior7d: number | null;
    meanPickupMinutes: number | null;
    p90QueueWaitMinutes: number | null;
    laneToChiefMedianMinutes: number | null;
    chiefToOwnerMedianMinutes: number | null;
    queueBacklogCount: number | null;
    oldestQueueAgeMinutes: number | null;
  };
}

export const controlModelRuleIds = ["R1", "R2", "R3", "R4", "R5", "R6"] as const;
export type RuleId = typeof controlModelRuleIds[number];
export type ControlModelRuleAction = "recommend" | "warn" | "hold" | "no_change";
export type ControlModelLever = "agent_count" | "communication_budget" | "agent_count+model_mix" | "model_mix";

export interface ControlModelRuleInputs {
  workerRetryRate: number | null;
  reworkCostJoined: boolean;
  unitCost: number | null;
  unitCostTarget: number | null;
  firstPassAcceptance: number | null;
  firstPassSampleSize: number | null;
  stopRate: number | null;
  stopSampleSize: number | null;
  p90QueueWaitMin: number | null;
  readyBacklog: number | null;
  activeSlots: number | null;
  hostUtilizationPct: number | null;
  perAgentIdentity: boolean;
  hubShareFlatOrFalling: boolean | null;
}

export interface ControlModelRuleEvaluation {
  ruleId: RuleId;
  title: string;
  lever: ControlModelLever;
  action: ControlModelRuleAction;
  bypassConfirmation: boolean;
  deadbandPct: 10;
  confirmationWindows: 2;
  windowsConfirmed: number;
  recommendation: string;
  missingInputs: string[];
  evidence: Record<string, JsonValue>;
}

export interface ControlModelAdvisoryRecord extends ControlModelRuleEvaluation {
  id: string;
  evaluatedAt: string;
  windowKey: string;
}

export interface ControlModelAdvisoryLogStats {
  totalCount: number;
  firstEvaluatedAt: string | null;
  latestEvaluatedAt: string | null;
}

export interface ControlModelAdvisorySnapshot {
  mode: "shadow_advisory";
  actuationEnabled: false;
  deadbandPct: 10;
  confirmationWindows: 2;
  rules: ControlModelRuleEvaluation[];
  logStats: ControlModelAdvisoryLogStats;
  recentLog: ControlModelAdvisoryRecord[];
}

export interface ControlModelEvaluationResult {
  evaluatedAt: string;
  rules: ControlModelRuleEvaluation[];
  logStats: ControlModelAdvisoryLogStats;
}
