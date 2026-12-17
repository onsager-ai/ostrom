import { spendRollupPaused } from "./spend-rollup-status.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import type { T3ThreadListItem } from "../connectors/t3/index.ts";
import type { DispatchFields, FailureReason, HandbackFields } from "../pilot/wire.ts";
import { PlatformConflictError, PlatformForbiddenError, PlatformNotFoundError, PlatformValidationError } from "./errors.ts";
export { PlatformConflictError, PlatformForbiddenError, PlatformNotFoundError, PlatformValidationError } from "./errors.ts";
import { adoptionCaptureTime, isAdoptionCount, isAdoptionDay, isAdoptionPublicationUrl, offsetDay } from "./adoption.ts";
import { alertConditionKey, alertEvidenceTime, type AlertCondition, type AlertConditionObservation } from "./alert-conditions.ts";
import { canonicalMergeSha, checkpointEvidenceFields, checkpointPr,
  readableCheckpointPrTitle, readableOwnerTitle, validateCheckpointWriteInput } from "./checkpoint-validation.ts";
import {
  appendDecisionEvent as insertDecisionEvent, getDecision as readDecision,
  listDashboardDecisionActions as readDashboardDecisionActions, listDecisionEvents as readDecisionEvents,
  listDecisions as readDecisions, verifyDecisionAudit as readDecisionAudit,
  insertOwnerDecisionChallenge, latestDecisionEventId, latestDecisionEventTextId, getOwnerDecisionChallenge, getConsumedOwnerDecisionChallenge,
  getOriginalDecisionAuditId, updatePendingOwnerDecision, insertOwnerDecisionAudit,
  updateDecisionAnswer, listHomeDecisions,
  supersedeDecisionRow, expireDecisionRow, insertDecisionFollowUpGoal, insertDecisionRow, deleteDecisionFollowUpGoal, upsertDecisionFollowUpGoal,
} from "./decisions-store.ts";
import {
  enqueueDecisionDeliveryRow, decisionDeliverySloCounts, pendingDecisionDeliveries, recordDecisionDeliveryMismatchRow, recordDecisionDeliveryRow, recordDecisionInboxFailureRow,
} from "./decision-outbox-store.ts";
import type { DecisionDelivery, DecisionDeliveryPath } from "./decision-outbox-store.ts";
import { assertGroupMessageAllowed, evaluateStoreGroupMessagePolicy, isDelegatedWorkerThread } from "./group-policy.ts";
import { ackLaneInboxMessage as ackInboxRow, enqueueLaneInboxMessage as enqueueInboxRow, enqueueSystemDecisionNotice as enqueueSystemNoticeRow, leaseNextLaneInboxMessage as leaseInboxRow, listLaneInboxMessages as listInboxRows, pruneExpiredLaneInboxBodies as pruneInboxBodies, recordLaneInboxQueuedReceipt as recordInboxReceipt, releaseLaneInboxLease as releaseInboxLease } from "./lane-inbox.ts";
import { SYSTEM_DECISION_OUTBOX_SENDER_SLUG } from "./lane-inbox.ts";
import type { EnqueueLaneInboxInput, EnqueueLaneInboxResult, EnqueueSystemDecisionNoticeInput, LaneInboxLeaseKey, LaneInboxMessage, LeaseLaneInboxInput, ListLaneInboxFilter } from "./lane-inbox.ts";
import { isAdoptionPackage, isAdoptionRepository, isAdoptionRequestPath, isAdoptionSlug, isBlueskyActor, isBlueskyHandle, isBlueskyPostUri, isTrackedRepository, loadPlatformDisplayConfig, type PlatformDisplayConfig } from "./config.ts";
import { projectPrCheck, type PrCheckProjection, type PrReadinessEvidence, type PrWaitTarget } from "./github-pr-readiness.ts";
import { ProductCardStore } from "./product-card-store.ts";
import {
  readWeeklyPlanDraft, weeklyPlanCanonical, weeklyPlanHeadQuery, weeklyPlanPageLimit, weeklyPlanRevision,
  weeklyPlanRevisionColumns, weeklyPlanSchemaVersion, weeklyPlanSummary, weeklyPlanWeek,
  type WeeklyPlanHead, type WeeklyPlanRevisionRow,
} from "./weekly-plans.ts";
import { CONNECTOR_DAY_MS, CONNECTOR_MAX_TTL_DAYS, CONNECTOR_MIN_TTL_DAYS, sha256Hex } from "./connector-protocol.ts";
import { capOutboundConnectorTokenExpiry, readM4ControlSettings, updateM4CredentialTtlSettings } from "./m4-settings-store.ts";
import type { M4ControlSettings } from "./m4-settings-store.ts";
import { controlModelRules } from "./control-model-rules.ts";
import { canonicalJson, externalDecisionDigest, isExternalDecisionEvidence } from "./external-inbox-protocol.ts";
import type { ExternalChoice } from "./external-inbox-protocol.ts";
import { ExternalInboxStore, externalInboxSchema } from "./external-inbox-store.ts";
import type { TrialPrincipal } from "./external-inbox-store.ts";
import type { GoalMetricInput } from "./types.ts";
import { hayekDeepRequestIdPattern } from "./hayek-routes.ts";
import { isOwnerLogEntryId } from "./owner-log-custody.ts";
import { identityKeyIdPattern, isRegisteredIdentityKey } from "./identity-shadow.ts";
import { laneAlerts, findThreadContext } from "./host-metrics.ts";
import {
  M4WritePolicyError, assertHostAccessForAction, assertVerifiedOwnerActor, assertWritePolicyConfigured, assertWriteTargetAllowed, evaluateTokenExpiry,
  isVerifiedOwnerActor, operatorAuditActions, pendingQuestionGuard, policyErrorCodes, resolveSendDeliveryMode,
  sanitizeClientRequestId, validateConfirmation, validatePairingTokenExpiry,
} from "./m4-write-policy.ts";
import type { OperatorAction, OperatorAuditAction, OperatorConfirmation, PolicyErrorCode, ServerWritePolicyConfig, VerifiedDecisionOwner, VerifiedOwnerActor } from "./m4-write-policy.ts";
import { migrate, parseT3OwnerParts } from "./migrations.ts";
import { orchestratorKinds, sendDeliveryModes } from "./orchestrator-adapter.ts";
import type { HostAccessCeiling, OrchestratorHost, OrchestratorKind, OrchestratorSession, PairingCredential, SendDeliveryMode } from "./orchestrator-adapter.ts";
import { isOwnerPageAlert } from "./policy-alert-routing.ts";
import type { SemonAnalyticsSnapshot, SemonEndpoint, SemonParityFilters, SemonParitySample } from "./semon-api.ts";
import { parseSemonPricingPilotReport } from "./spend.ts";
import type { WindowedSpend } from "./semon-spend-client.ts";
import { liveAnalyticsCost, projectFactorySpend, projectPriorHourlySpend } from "./semon-spend-view.ts";
import { analyticsSpendDigest, normalizeDigestCostTime, parseSemonDigestCost, type SemonDigestCost } from "./spend-digest-cost.ts";
import { privateHostAgentIdentifiers } from "./status-mcp-redaction.ts";
import { eligibleTelegramCard, positiveId, telegramActionDigest, type TelegramChoice } from "./telegram-protocol.ts";
import { TelegramStore, type TelegramDeliveryStatus } from "./telegram-store.ts";
import {
  adoptionDeltaFields, adoptionPageViewDeltaFields, adoptionPostDeltaFields, agentRoles, agentStatuses, budgetPeriods, budgetScopes, connectorKinds, decisionAuthorities,
  decisionCategories, decisionQuickActions, decisionStatuses, decisionUrgencies, factoryGranularities, factoryRanges, frictionKinds, frictionStatuses,
  dashboardSpendWindows, isSemonKey, laneHarnesses, laneRoles, laneSlugPattern, laneStatuses, runStatuses, spendSources, spendWindow,
  announcementPriorities, checkpointKinds, controlModelRuleIds, etaBasis, etaWaitReasons,
  identityShadowStatuses, rosterPeersMaxRows,
} from "./types.ts";
import type {
  AdoptionDailyTraffic, AdoptionDetail, AdoptionSnapshot, AdoptionSummary, Agent, AnalyticsSummary, Budget, Decision, DecisionEvent, DecisionStatus, DecisionVerification, FrictionEntry,
  FactoryBucket, FactoryDay, FactoryMetrics, FactoryRangeMetrics, FactoryRangeOptions, FactorySeriesBucket, FactorySpendBucket, FrictionKind, FrictionStatus, Goal, GoalAuditEvent, JsonValue, Lane, LaneStatus, PolicyEvent, PolicyRule, Run, SpendBucketRollup, SpendRollup, SpendSnapshot,
  GitHubPrActivity, GitHubPrCheck, GitHubPrObservation, GitHubPrReconcileTarget, GitHubPrState, GitHubPrWebhookSignal,
  GitHubRepositoryIdentity,
  SemonPricingPilotReport, SemonSessionIdentity, SpendSummaryFilter, T3HostState, T3PendingWait, T3ThreadPr,
  AdoptionPageViewSnapshot, AdoptionPageViewSummary, AdoptionPostSnapshot, AdoptionPublicationEvent, AdoptionSocialProfileSnapshot,
  GitHubMergedPrInput, OwnerInteractionCounts, OwnerInteractionDay, OwnerInteractionRollupInput, OwnerInteractionSource,
  OwnerInteractionSummary, PilotAttemptReport, PilotMessage, PilotUnjoined, SyncDigestRemindersInput, UpdateFrictionInput,
  DashboardSpendEstimate, DecisionAudit, DecisionAuditAction, DecisionDeliveryStatus, OwnerActionSloSummary, OwnerActionSloWindow, OwnerDecisionAction,
  AddCheckpointInput, AnalyticsFeedbackLoops, Announcement, CreateAnnouncementInput, FeedbackLoopMetric, FeedbackLoopStats, HomeShipment, LaneCheckpoint,
  CapabilityWriteAuditEntry, RecordCapabilityWriteAuditInput,
  AgentIdentityKey, IdentityShadowStatus,
  ControlModelAdvisoryLogStats, ControlModelAdvisoryRecord, RuleId,
  HostAlertSummary, HostIncident, LaneCheckinEntry, LaneCheckinResponse, LaneNudgesResponse, PeersMarkdownResponse, RosterPeer, ThreadContextMetric,
  EtaDoneInput, EtaEstimateInput, EtaReport, EtaStartInput, EtaTask, EtaTaskKey,
} from "./types.ts";

export type { CapabilityWriteAuditEntry, CapabilityInterface, RecordCapabilityWriteAuditInput } from "./types.ts";

const capabilityWriteAuditColumns = `id, occurred_at AS occurredAt, capability_id AS capabilityId,
  capability_name AS capabilityName, interface, actor, target_id AS targetId, outcome, error_code AS errorCode,
  identity_status AS identityStatus, identity_key_id AS identityKeyId, identity_lane_id AS identityLaneId`;
const identityKeyColumns = `key_id AS keyId, lane_id AS laneId, agent_id AS agentId,
  public_key_spki_b64 AS publicKeySpkiB64, status, created_at AS createdAt, revoked_at AS revokedAt`;

const etaEstimateColumns = `task_id AS taskId, goal_id AS goalId, initial_est_min AS initialEstMin,
  est_min AS estMin, started_at AS startedAt`;
const etaCompletionColumns = "completed_at AS completedAt, wait_min AS waitMin, wait_reason AS waitReason";
const etaColumns = `${etaEstimateColumns}, ${etaCompletionColumns}, updated_at AS updatedAt`;
type EtaRow = Omit<EtaTask, "lane">;

const advisoryColumns = `id, evaluated_at AS evaluatedAt, window_key AS windowKey, rule_id AS ruleId,
  lever, action, bypass_confirmation AS bypassConfirmation, deadband_pct AS deadbandPct,
  confirmation_windows AS confirmationWindows, windows_confirmed AS windowsConfirmed, recommendation,
  missing_inputs_json AS missingInputsJson, evidence_json AS evidenceJson`;
type AdvisoryRow = Omit<ControlModelAdvisoryRecord, "title" | "bypassConfirmation" | "missingInputs" | "evidence">
  & { bypassConfirmation: number; missingInputsJson: string; evidenceJson: string };

function advisoryFromRow({ bypassConfirmation, missingInputsJson, evidenceJson, ...row }: AdvisoryRow): ControlModelAdvisoryRecord {
  return { ...row, title: controlModelRules[row.ruleId].title, bypassConfirmation: bypassConfirmation === 1,
    missingInputs: JSON.parse(missingInputsJson), evidence: JSON.parse(evidenceJson) };
}

export function decodeRouteParam(encoded: string): string {
  try { return decodeURIComponent(encoded); }
  catch (error) {
    if (error instanceof URIError) throw new PlatformValidationError("invalid percent-encoding in route parameter");
    throw error;
  }
}
export class M4AuditWriteError extends Error {
  constructor(cause: unknown) {
    super("The success audit could not be written", { cause });
    this.name = "M4AuditWriteError";
  }
}

const pilotBuckets = ["confirmed", "provisional"] as const;
type PilotBucket = typeof pilotBuckets[number];
type PilotAttempt = PilotAttemptReport["confirmed"][number];
type PilotMerge = { repo: string; number: number; mergedAt: string; sha: string };
type StoredPilotAttempt = PilotAttempt & {
  hostId: string; bucket: PilotBucket; recordedAt: string; updatedAt: string; ciVerifiedMerge: PilotMerge | null;
};
type StoredPilotUnjoined = PilotUnjoined & { hostId: string; recordedAt: string; updatedAt: string };
type PilotCohort = {
  jobKind: string; tier: string; confirmed: number; provisional: number; unjoined: number;
  outcomes: Partial<Record<HandbackFields["outcome"], number>>;
  failureReasons: Partial<Record<NonNullable<HandbackFields["failureReason"]>, number>>;
  ciVerifiedMerges: number;
};
interface PilotAttemptFilters {
  hostId?: string | undefined;
  jobKind?: string | undefined;
  tier?: string | undefined;
  bucket?: string | undefined;
  days?: number | undefined;
  limit?: number | undefined;
}

export class DecisionStateError extends Error {
  constructor(id: string, status: DecisionStatus, action: string) {
    super(`cannot ${action} decision ${id} with status ${status}`);
    this.name = "DecisionStateError";
  }
}

export class DecisionExpiredError extends Error {}

export class DecisionReplayError extends Error {
  readonly audit: DecisionAudit;
  constructor(audit: DecisionAudit) {
    super("This confirmation already recorded a decision");
    this.audit = audit;
  }
}

const decisionConfirmationTtlMs = 120_000;

export type { DecisionDelivery, DecisionDeliveryPath } from "./decision-outbox-store.ts";

type OptionalFields<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;

export type CreatePendingHostPairingInput = Pick<OrchestratorHost, "connectorKind" | "hostLabel" | "endpointUrl">
  & Partial<Pick<OrchestratorHost, "id" | "externalEnvironmentId">>
  & { createdBy: VerifiedOwnerActor; clientRequestId?: string };
interface HostOperatorInput extends OperatorConfirmation {
  hostId: string;
  actor: VerifiedOwnerActor;
  clientRequestId?: string;
}
export interface ApproveHostPairingInput extends HostOperatorInput {
  tokenSecretRef: string;
  tokenExpiresAt: string;
}
export interface SetHostFullAccessOptInInput extends HostOperatorInput {
  enabled: boolean;
  credential?: PairingCredential;
}
export type UnlinkHostPairingInput = HostOperatorInput;

type EnforceWritePolicyInput = HostOperatorInput & {
  targetRuntimeCeiling: HostAccessCeiling;
} & (
  | { action: "send"; session: Pick<OrchestratorSession, "sessionId" | "driver" | "hasPendingQuestion">; requestedMode: SendDeliveryMode }
  | { action: OperatorAction; sessionId?: string | null }
);

interface OperatorAuditDetail {
  channel?: "hayek";
  decisionId?: string;
  deliveryId?: string;
  replyId?: string;
  updateId?: number;
  forcedQueue?: boolean;
  guardReason?: typeof pendingQuestionGuard;
  policyDenial?: PolicyErrorCode;
}
const operatorAuditOutcomes = ["intent", "succeeded", "blocked", "failed", "denied"] as const;
export interface OperatorAuditEntry {
  id: number;
  occurredAt: string;
  actor: string;
  connectorKind: OrchestratorKind | null;
  hostId: string | null;
  targetSessionId: string | null;
  action: OperatorAuditAction;
  deliveryMode: SendDeliveryMode | null;
  reason: string | null;
  clientRequestId: string | null;
  outcome: typeof operatorAuditOutcomes[number];
  detail: OperatorAuditDetail;
}
export type RecordOperatorAuditInput = OptionalFields<Omit<OperatorAuditEntry, "id" | "occurredAt">,
  "hostId" | "targetSessionId" | "deliveryMode" | "reason" | "clientRequestId" | "detail">;
export interface OperatorAuditFilter {
  limit?: number | undefined;
  action?: string | undefined;
  hostId?: string | undefined;
}

const orchestratorHostColumns = `id, connector_kind AS connectorKind, host_label AS hostLabel, endpoint_url AS endpointUrl,
  external_environment_id AS externalEnvironmentId, status, access_ceiling AS accessCeiling, transport,
  connector_last_seen_at AS connectorLastSeenAt, connector_key_fingerprint AS keyFingerprint,
  full_access_opt_in AS fullAccessOptIn, full_access_approved_by AS fullAccessApprovedBy,
  full_access_approved_at AS fullAccessApprovedAt, token_expires_at AS tokenExpiresAt,
  created_by AS createdBy, created_at AS createdAt, updated_at AS updatedAt`;
type OrchestratorHostRow = Omit<OrchestratorHost, "fullAccessOptIn" | "expiryWarning" | "daysRemaining"> & { fullAccessOptIn: number };

const connectorPairingColumns = `id, user_code AS userCode, host_label AS hostLabel,
  connector_kind AS connectorKind, detected_tools_json AS detectedToolsJson, public_key_spki AS publicKeySpki,
  key_fingerprint AS keyFingerprint, status, host_id AS hostId, expires_at AS expiresAt, created_at AS createdAt`;
interface ConnectorPairingRow {
  id: string;
  userCode: string;
  hostLabel: string;
  connectorKind: OrchestratorKind;
  detectedToolsJson: string;
  publicKeySpki: string;
  keyFingerprint: string;
  status: "pending" | "approved" | "denied" | "expired" | "consumed";
  hostId: string | null;
  expiresAt: string;
  createdAt: string;
}

function orchestratorHostFromRow(row: OrchestratorHostRow, nowMs: number): OrchestratorHost {
  const { warning, daysRemaining } = evaluateTokenExpiry(row.tokenExpiresAt, nowMs);
  return { ...row, fullAccessOptIn: row.fullAccessOptIn === 1, expiryWarning: warning, daysRemaining };
}

const operatorAuditColumns = `id, occurred_at AS occurredAt, actor, connector_kind AS connectorKind, host_id AS hostId,
  target_session_id AS targetSessionId, action, delivery_mode AS deliveryMode, reason, client_request_id AS clientRequestId,
  outcome, detail_json AS detail`;
type OperatorAuditRow = Omit<OperatorAuditEntry, "detail"> & { detail: string };

function operatorAuditFromRow(row: OperatorAuditRow): OperatorAuditEntry {
  return { ...row, detail: JSON.parse(row.detail) as OperatorAuditDetail };
}

type LaneOwner = Pick<Lane, "ownerAgentId" | "ownerHost" | "ownerEnvId" | "ownerThreadId" | "ownerHarness">;
export type SetLaneRosterInput = Partial<Omit<Lane, "id" | "slug" | "createdAt" | "updatedAt">>;
export type CreateLaneInput = SetLaneRosterInput & Pick<Lane, "slug" | "name"> & { id?: string };
export type UpdateLaneInput = SetLaneRosterInput & { slug?: string };
type LaneMoveCaller = { thread: string; environmentId?: string | undefined };
type LaneGroupCaller = { thread: string; environmentId?: string | undefined };
export type MoveLaneInput = { to: string; harness?: NonNullable<Lane["ownerHarness"]> };
type RosterMeta = { generation: number; as_of: string };
type PreviousLaneThread = { env: string; thread: string; moved_at: string };
type RosterSnapshot = { etag: string; body: Buffer };

export function isPrivilegedLane(slug: unknown, role: unknown): boolean {
  return slug === "chief-of-staff" || slug === "coordinator" || role === "chief_pm" || role === "coordinator";
}

export function requireLaneOwnerIdentity(owner?: VerifiedOwnerActor): void {
  if (!isVerifiedOwnerActor(owner)) {
    throw new M4WritePolicyError("owner_identity_required", "a verified Cloudflare Access owner assertion is required on an owner lane route");
  }
}

export function laneWriteNeedsOwner(slug: string, current: Lane | null, input: UpdateLaneInput, move = false): boolean {
  if (current === null) return !move && isPrivilegedLane(slug, input.role);
  const changesRole = input.role !== undefined && input.role !== current.role;
  return (isPrivilegedLane(slug, current.role) && (move || changesRole || input.status !== undefined || input.group !== undefined))
    || (changesRole && isPrivilegedLane(slug, input.role));
}
type LaneCheckinOptions = {
  now?: Date;
  silentHours?: number;
  includeParked?: boolean;
  threadContexts?: readonly ThreadContextMetric[];
  hostAlerts?: readonly HostAlertSummary[];
  alertSourceStatus?: LaneCheckinResponse["alertSourceStatus"];
};
type T3LaneOwnerThread = Pick<T3ThreadListItem, "threadId" | "title" | "parentThreadId" |
  "relationshipToParent" | "delegatedFrom" | "settled"> & { archived?: boolean };

export function t3AgentId(hostId: string, environmentId: string, threadId: string): string {
  return JSON.stringify(["t3", hostId, environmentId, threadId]);
}

function laneOwner({ ownerAgentId, ownerHost, ownerEnvId, ownerThreadId, ownerHarness = null }: SetLaneRosterInput): LaneOwner | undefined {
  if (ownerAgentId != null) nonEmpty(ownerAgentId, "ownerAgentId");
  if (ownerHost === undefined && ownerEnvId === undefined && ownerThreadId === undefined) {
    if (ownerAgentId === undefined) return undefined;
    const parts = ownerAgentId === null ? null : parseT3OwnerParts(ownerAgentId);
    if (parts && (parts[0].length > 64 || parts[1].length > 128 || parts[2].length > 128)) {
      throw new PlatformValidationError("ownerHost, ownerEnvId and ownerThreadId exceed their maximum lengths");
    }
    return { ownerAgentId, ownerHost: parts?.[0] ?? null, ownerEnvId: parts?.[1] ?? null, ownerThreadId: parts?.[2] ?? null,
      ownerHarness: ownerAgentId === null ? null : ownerHarness };
  }

  nonEmpty(ownerHost, "ownerHost");
  nonEmpty(ownerEnvId, "ownerEnvId");
  nonEmpty(ownerThreadId, "ownerThreadId");
  if (ownerHost.length > 64) throw new PlatformValidationError("ownerHost must be at most 64 characters");
  if (ownerEnvId.length > 128) throw new PlatformValidationError("ownerEnvId must be at most 128 characters");
  if (ownerThreadId.length > 128) throw new PlatformValidationError("ownerThreadId must be at most 128 characters");
  if ([ownerHost, ownerEnvId, ownerThreadId].some((part) => part !== part.trim())) {
    throw new PlatformValidationError("ownerHost, ownerEnvId and ownerThreadId must be trimmed");
  }
  const id = t3AgentId(ownerHost, ownerEnvId, ownerThreadId);
  const parts = typeof ownerAgentId === "string" ? parseT3OwnerParts(ownerAgentId) : null;
  if (ownerAgentId !== undefined && (parts === null || t3AgentId(...parts) !== id)) {
    throw new PlatformValidationError("ownerAgentId must match ownerHost, ownerEnvId and ownerThreadId");
  }
  return { ownerAgentId: ownerAgentId ?? id, ownerHost, ownerEnvId, ownerThreadId, ownerHarness };
}

function rosterText(value: string, limit: number): string {
  return value.length <= limit ? value : Array.from(value).slice(0, limit).join("");
}

export type SetGoalInput = OptionalFields<Omit<Goal, "updatedAt" | "completedAt">, "id" | "metricUnit" | "metricCurrent" | "metricSource" | "weekStart" | "weeklyPlan" | "approvedDecisionId"> & { metricSource?: string | null };
export interface CompleteGoalOptions {
  weekStart?: string;
  metricCurrent?: number | null;
}
type GoalLaneReference = { laneId?: string; laneSlug?: string };

export type CreateDecisionInput = Pick<Decision, "authority" | "category" | "urgency" | "title" | "recommendation" | "requestedBy">
  & Partial<Pick<Decision, "id" | "laneId" | "evidence" | "options" | "expiresAt" | "followUpGoalId">>;
export type { DecisionFilter } from "./decisions-store.ts";
import type { DecisionFilter } from "./decisions-store.ts";
export interface OwnerDecisionRecordOptions {
  source?: "dashboard_v2" | "hayek";
  actorLabel?: string;
  deliveryPath?: DecisionDeliveryPath;
}
export interface AnswerDecisionInput {
  status: "approved" | "rejected";
  decidedBy: string;
  answer: JsonValue;
  rationale?: string | null;
}
export interface ResolveDecisionInput {
  action: typeof decisionQuickActions[number];
  note?: string;
  actor?: string;
  source?: string;
}
interface DecisionAction {
  actor: string;
  rationale?: string | null;
}
export interface SupersedeDecisionInput extends DecisionAction {
  supersededById: string;
}

export type RecordPolicyEventInput = OptionalFields<Omit<PolicyEvent, "createdAt">, "id" | "laneId" | "detail">;
export type RecordFrictionInput = OptionalFields<Omit<FrictionEntry, "createdAt">,
  "id" | "laneId" | "ruleCode" | "status" | "dueDate" | "retroDate">;
export type UpsertBudgetInput = OptionalFields<Omit<Budget, "updatedAt">, "id" | "scopeId" | "enabled">;
export type UpsertSpendSnapshotInput = Pick<SpendSnapshot, "sessionUid" | "source"> & Partial<Omit<SpendSnapshot, "sessionUid" | "source">>;
export type UpsertAgentInput = OptionalFields<Omit<Agent, "updatedAt">, "laneId" | "lastSeenAt" | "delegation">;
export type UpsertRunInput = OptionalFields<Omit<Run, "updatedAt">,
  "laneId" | "model" | "startedAt" | "completedAt" | "failureCount" | "waitingDetail" | "semonSessionUid" | "semonIdentity">;

export type T3HostUpdate = Pick<T3HostState, "hostId" | "label" | "mcpUrl" | "originNamespace" | "connectionState">
  & Partial<Omit<T3HostState, "hostId" | "label" | "mcpUrl" | "originNamespace" | "connectionState" | "updatedAt">>;
export type T3WaitInput = Omit<T3PendingWait, "resolvedAt" | "resolution">;
export type PrReadFilter = { state?: "open" | "closed" | "merged" | undefined; lane?: Lane | undefined; limit?: number | undefined };
type GitHubPrCheckFilter = PrReadFilter & { attentionOnly?: boolean; numbers?: readonly number[] };

export type T3PrInput = Omit<T3ThreadPr, "lastWakeOutcome" | "lastWakeSummary" | "lastWakeAt" | "mergedAt">;
export type T3PrWake = Pick<T3ThreadPr, "hostId" | "threadId" | "prHost" | "repository" | "number"> & {
  outcome: string;
  summary: string;
  occurredAt: string;
  watchEnded: boolean;
};
export interface T3ThreadSnapshot {
  threadId: string;
  agent: UpsertAgentInput;
  runs: Omit<UpsertRunInput, "semonSessionUid">[];
  waits?: T3WaitInput[];
  prs?: T3PrInput[];
}

const adoptionColumns = {
  slug: "product_slug",
  name: "name",
  laneSlug: "lane_slug",
  repository: "repository",
  npmPackage: "npm_package",
  archived: "archived",
  snapshotDate: "snapshot_date",
  capturedAt: "captured_at",
  stars: "stars",
  forks: "forks",
  views14d: "views_14d",
  uniqueVisitors14d: "unique_visitors_14d",
  viewsWeek: "views_week",
  uniqueVisitorsWeek: "unique_visitors_week",
  trafficWeekStart: "traffic_week_start",
  trafficWeekComplete: "traffic_week_complete",
  clones14d: "clones_14d",
  uniqueCloners14d: "unique_cloners_14d",
  clonesWeek: "clones_week",
  uniqueClonersWeek: "unique_cloners_week",
  topReferrers: "top_referrers_json",
  npmDayDate: "npm_day_date",
  npmDownloadsDay: "npm_downloads_day",
  npmDownloads7d: "npm_downloads_7d",
  outsideWindowStart: "outside_window_start",
  outsideWindowEnd: "outside_window_end",
  outsideIssues7d: "outside_issues_7d",
  outsidePrs7d: "outside_prs_7d",
} satisfies Record<keyof AdoptionSnapshot, string>;

const adoptionFields = Object.entries(adoptionColumns) as Array<[keyof AdoptionSnapshot, string]>;
const adoptionSelect = adoptionFields.map(([field, column]) => `s.${column} AS ${field}`).join(", ");
const adoptionUpsert = `INSERT INTO adoption_snapshot (${Object.values(adoptionColumns).join(", ")})
  VALUES (${adoptionFields.map(() => "?").join(", ")})
  ON CONFLICT (product_slug, snapshot_date) DO UPDATE SET
    ${adoptionFields.filter(([field]) => field !== "slug" && field !== "snapshotDate")
      .map(([, column]) => `${column} = excluded.${column}`).join(", ")}
  WHERE excluded.captured_at >= adoption_snapshot.captured_at`;

type AdoptionRow = Omit<AdoptionSnapshot, "archived" | "trafficWeekComplete" | "topReferrers"> & {
  archived: number;
  trafficWeekComplete: number;
  topReferrers: string;
};

function adoptionFromRow(row: AdoptionRow): AdoptionSnapshot {
  return {
    ...row, archived: row.archived === 1, trafficWeekComplete: row.trafficWeekComplete === 1,
    topReferrers: JSON.parse(row.topReferrers) as AdoptionSnapshot["topReferrers"],
  };
}

function validateAdoptionSnapshot(snapshot: AdoptionSnapshot): string {
  if (!isAdoptionSlug(snapshot.slug)
    || !isAdoptionRepository(snapshot.repository) || (snapshot.laneSlug !== null && !isAdoptionSlug(snapshot.laneSlug))
    || (snapshot.npmPackage !== null && !isAdoptionPackage(snapshot.npmPackage))) {
    throw new PlatformValidationError("invalid adoption product");
  }
  nonEmpty(snapshot.name, "name");
  const capturedAt = isoTimestamp(snapshot.capturedAt, "capturedAt");
  const day = snapshot.snapshotDate;
  if (!isAdoptionDay(day) || day !== capturedAt.slice(0, 10)
    || isoTimestamp(snapshot.outsideWindowStart, "outsideWindowStart") !== `${offsetDay(day, -7)}T00:00:00.000Z`
    || isoTimestamp(snapshot.outsideWindowEnd, "outsideWindowEnd") !== `${day}T00:00:00.000Z`) {
    throw new PlatformValidationError("invalid adoption snapshot date or outside window");
  }
  const weekStart = snapshot.trafficWeekStart;
  if (typeof snapshot.trafficWeekComplete !== "boolean"
    || (weekStart !== null && (!isAdoptionDay(weekStart) || weekStart > day))
    || snapshot.trafficWeekComplete !== (weekStart !== null && offsetDay(weekStart, 7) <= day)) {
    throw new PlatformValidationError("invalid adoption traffic week");
  }
  if (snapshot.npmPackage === null
    ? snapshot.npmDayDate !== null || snapshot.npmDownloadsDay !== null || snapshot.npmDownloads7d !== null
    : snapshot.npmDayDate !== offsetDay(day, -1) || !isAdoptionCount(snapshot.npmDownloadsDay)
      || !isAdoptionCount(snapshot.npmDownloads7d)) {
    throw new PlatformValidationError("invalid adoption npm downloads");
  }
  for (const field of ["stars", "forks", "views14d", "uniqueVisitors14d", "viewsWeek", "uniqueVisitorsWeek",
    "clones14d", "uniqueCloners14d", "clonesWeek", "uniqueClonersWeek", "outsideIssues7d", "outsidePrs7d"] as const) {
    if (!isAdoptionCount(snapshot[field])) throw new PlatformValidationError(`invalid adoption ${field}`);
  }
  if (!Array.isArray(snapshot.topReferrers) || snapshot.topReferrers.length > 10
    || !snapshot.topReferrers.every((entry) => entry !== null && typeof entry === "object"
      && typeof entry.referrer === "string" && entry.referrer.trim() !== "" && entry.referrer.length <= 1024
      && isAdoptionCount(entry.count) && isAdoptionCount(entry.uniques))) {
    throw new PlatformValidationError("invalid adoption referrers");
  }
  return capturedAt;
}

const socialProfileColumns = `platform, actor, handle, label, snapshot_date AS snapshotDate, captured_at AS capturedAt,
  followers_count AS followersCount, posts_count AS postsCount`;
const postSnapshotColumns = `platform, uri, actor, handle, product_slug AS productSlug, label,
  post_text AS postText, published_at AS publishedAt, snapshot_date AS snapshotDate, captured_at AS capturedAt,
  like_count AS likeCount, repost_count AS repostCount, reply_count AS replyCount, quote_count AS quoteCount, views_count AS viewsCount`;
const pageViewColumns = `platform, project_slug AS projectSlug, project_name AS projectName, request_path AS requestPath,
  snapshot_date AS snapshotDate, captured_at AS capturedAt, window_day AS windowDay,
  window_7d_start AS window7dStart, window_7d_end AS window7dEnd, pageviews_day AS pageviewsDay,
  visitors_day AS visitorsDay, pageviews_7d AS pageviews7d, visitors_7d AS visitors7d`;

function validateSocialSnapshot(value: unknown) {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new PlatformValidationError("expected a plain social snapshot object");
  }
  const row = value as Record<string, unknown>;
  const { platform, handle, label, snapshotDate, capturedAt } = row;
  if (platform !== "bluesky" || (handle !== null && !isBlueskyHandle(handle))
    || (label !== null && typeof label !== "string") || !isAdoptionDay(snapshotDate)
    || typeof capturedAt !== "string") {
    throw new PlatformValidationError("invalid social snapshot");
  }
  const time = isoTimestamp(capturedAt, "capturedAt");
  if (snapshotDate !== time.slice(0, 10)) throw new PlatformValidationError("invalid social snapshot date");
  return { row, platform, handle, label, snapshotDate, capturedAt: time } as const;
}

function socialCount(value: unknown, field: string): number | null {
  if (value === null || isAdoptionCount(value)) return value;
  throw new PlatformValidationError(`invalid social ${field}: expected null or a non-negative integer`);
}

function validateSocialProfile(value: unknown): AdoptionSocialProfileSnapshot {
  const { row, ...snapshot } = validateSocialSnapshot(value);
  if (!isBlueskyActor(row["actor"])) throw new PlatformValidationError("invalid social profile actor");
  return {
    ...snapshot, actor: row["actor"], followersCount: socialCount(row["followersCount"], "followersCount"),
    postsCount: socialCount(row["postsCount"], "postsCount"),
  };
}

function validatePostSnapshot(value: unknown): AdoptionPostSnapshot {
  const { row, ...snapshot } = validateSocialSnapshot(value);
  const { uri, actor, productSlug, postText, publishedAt } = row;
  if (!isBlueskyPostUri(uri) || (actor !== null && !isBlueskyActor(actor))
    || (productSlug !== null && !isAdoptionSlug(productSlug)) || (postText !== null && typeof postText !== "string")
    || (publishedAt !== null && typeof publishedAt !== "string")) {
    throw new PlatformValidationError("invalid published post snapshot");
  }
  return {
    ...snapshot, uri, actor, productSlug, postText,
    publishedAt: publishedAt === null ? null : isoTimestamp(publishedAt, "publishedAt"),
    likeCount: socialCount(row["likeCount"], "likeCount"), repostCount: socialCount(row["repostCount"], "repostCount"),
    replyCount: socialCount(row["replyCount"], "replyCount"), quoteCount: socialCount(row["quoteCount"], "quoteCount"),
    viewsCount: socialCount(row["viewsCount"], "viewsCount"),
  };
}

function countDelta(after: number | null, before: number | null): number | null {
  return after === null || before === null ? null : after - before;
}

function validatePageViewSnapshot(value: unknown): AdoptionPageViewSnapshot {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new PlatformValidationError("expected a plain page view snapshot object");
  }
  const row = value as Record<string, unknown>;
  const { platform, projectSlug, projectName, requestPath, snapshotDate, capturedAt, windowDay, window7dStart, window7dEnd } = row;
  if (platform !== "vercel" || !isAdoptionSlug(projectSlug) || typeof projectName !== "string" || projectName.trim() === ""
    || !isAdoptionRequestPath(requestPath) || !isAdoptionDay(snapshotDate) || typeof capturedAt !== "string") {
    throw new PlatformValidationError("invalid page view snapshot");
  }
  const time = isoTimestamp(capturedAt, "capturedAt");
  if (snapshotDate !== time.slice(0, 10) || !isAdoptionDay(windowDay) || windowDay !== offsetDay(snapshotDate, -1)
    || !isAdoptionDay(window7dStart) || window7dStart !== offsetDay(snapshotDate, -7) || window7dEnd !== windowDay) {
    throw new PlatformValidationError("invalid page view snapshot date or window");
  }
  const counts = {} as Pick<AdoptionPageViewSnapshot, typeof adoptionPageViewDeltaFields[number]>;
  for (const field of adoptionPageViewDeltaFields) {
    const count = row[field];
    if (count !== null && !isAdoptionCount(count)) throw new PlatformValidationError(`invalid page view ${field}: expected null or a non-negative integer`);
    counts[field] = count;
  }
  return { platform, projectSlug, projectName, requestPath, snapshotDate, capturedAt: time, windowDay, window7dStart, window7dEnd, ...counts };
}

const t3HostColumns = `host_id AS hostId, label, mcp_url AS mcpUrl, web_url AS webUrl, origin_namespace AS originNamespace,
  environment_id AS environmentId, server_version AS serverVersion, token_expires_at AS tokenExpiresAt,
  connection_state AS connectionState, last_reconciled_at AS lastReconciledAt, last_event_at AS lastEventAt,
  last_error AS lastError, consecutive_failures AS consecutiveFailures,
  partial_coverage AS partialCoverage,
  updated_at AS updatedAt`;
type T3HostRow = Omit<T3HostState, "partialCoverage"> & { partialCoverage: number };
const t3WaitColumns = `host_id AS hostId, thread_id AS threadId, request_id AS requestId, kind,
  questions_json AS questions, occurred_at AS occurredAt, resolved_at AS resolvedAt, resolution`;
const t3PrColumns = (state = "pr.state", mergedAt = "pr.merged_at") => `pr.host_id AS hostId, pr.thread_id AS threadId, pr.pr_host AS prHost,
  pr.repository, pr.number, pr.url, pr.source, ${state} AS state, pr.watching, pr.title,
  pr.head_branch AS headBranch, pr.base_branch AS baseBranch, pr.is_draft AS isDraft,
  pr.last_wake_outcome AS lastWakeOutcome, pr.last_wake_summary AS lastWakeSummary, pr.last_wake_at AS lastWakeAt,
  ${mergedAt} AS mergedAt`;
const t3PrOrder = "pr.last_wake_at DESC, pr.host_id, pr.thread_id, pr.pr_host, pr.repository, pr.number";
type T3PrRow = Omit<T3ThreadPr, "watching" | "isDraft"> & { watching: number; isDraft: number | null };
function t3PrFromRow(row: T3PrRow): T3ThreadPr {
  return { ...row, watching: row.watching === 1, isDraft: row.isDraft === null ? null : row.isDraft === 1 };
}
const lanePrThreadSql = `(
  (pr.host_id = ? AND pr.thread_id = ?) OR EXISTS (
    SELECT 1 FROM agent WHERE connector_kind = 't3' AND agent.host_id = pr.host_id
      AND substr(agent.external_ref, instr(agent.external_ref, '/') + 1) = pr.thread_id
      AND (agent.lane_id = ? OR agent.id = ?)
  )
)`;
const lanePrThreadParams = (lane?: Lane) =>
  [lane?.ownerHost ?? null, lane?.ownerThreadId ?? null, lane?.id ?? null, lane?.ownerAgentId ?? null] as const;

const linkedMergesSql = `SELECT lower(pr_host) AS pr_host, lower(repository) AS repository, number,
  min(merged_at) AS merged_at, max(watching) AS watching, max(is_draft) AS is_draft
  FROM t3_thread_pr WHERE state = 'merged' GROUP BY lower(pr_host), lower(repository), number`;
const trackedMergesSql = `SELECT lower(pr_host) AS pr_host, lower(repository) AS repository, number,
  min(merged_at) AS merged_at FROM github_merged_pr GROUP BY lower(pr_host), lower(repository), number`;
const ownerInteractionCountColumns = `typed_messages AS typedMessages, card_answers AS cardAnswers,
  card_prompts AS cardPrompts, secret_prompts AS secretPrompts, secret_saved AS secretSaved`;
const ownerInteractionSums = `sum(typed_messages) AS typedMessages, sum(card_answers) AS cardAnswers,
  sum(coalesce(card_prompts, card_answers)) AS cardPrompts,
  sum(secret_prompts) AS secretPrompts, sum(secret_saved) AS secretSaved`;
const ownerInteractionSourceColumns = `host_id AS hostId, coverage_start_at AS coverageStartAt,
  latest_interaction_at AS latestInteractionAt, last_synced_at AS lastSyncedAt`;
const semonSnapshotColumns = `endpoint, schema_version AS schemaVersion, nullif(asi_snapshot, '') AS asiSnapshot,
  generated_at AS generatedAt, fetched_at AS fetchedAt, payload_json AS payloadJson`;
const openGitHubPrsSql = (includeClosed = false, includeVerifiedOpen = false) => `SELECT lower(pr.repository) AS repository, pr.number,
  max(pr.watching) AS watching, max(pr.is_draft) AS is_draft, max(pr.last_wake_at) AS last_wake_at
  FROM t3_thread_pr AS pr LEFT JOIN merged ON merged.pr_host = 'github.com'
    AND merged.repository = lower(pr.repository) AND merged.number = pr.number
  WHERE lower(pr.pr_host) = 'github.com' AND merged.number IS NULL
    AND (pr.state = 'open' OR (pr.state IS NULL AND pr.watching = 1)
      ${includeClosed ? "OR pr.state = 'closed'" : ""}
      ${includeVerifiedOpen ? `OR (pr.state = 'closed' AND EXISTS (
        SELECT 1 FROM github_pr_check AS ci WHERE ci.repository = lower(pr.repository) AND ci.number = pr.number
          AND ci.verified_state = 'open'
      ))` : ""})
  GROUP BY lower(pr.repository), pr.number`;
const linkedGitHubPrTarget = `SELECT 1 FROM t3_thread_pr AS pr
  WHERE lower(pr.pr_host) = 'github.com' AND lower(pr.repository) = ? AND pr.number = ?
    AND (pr.state IS NOT NULL OR pr.watching = 1)`;
const githubPrActivityColumns = `sequence, repository, number, observed_at AS observedAt, state,
  head_sha AS headSha, rollup_state AS rollupState, is_draft AS isDraft,
  failed_checks AS failedChecks, review_activity AS reviewActivity, comment_activity AS commentActivity`;
type GitHubPrActivityRow = Omit<GitHubPrActivity, "source" | "isDraft" | "reviewActivity" | "commentActivity"> &
  { isDraft: number; reviewActivity: number; commentActivity: number };
type FactoryMergeBucket = { bucket: string; count: number; observed: number; verified: number };
type OwnerInteractionCoverage = { coverageStartAt: string | null; hostCount: number };
type CiCounts = Pick<FactoryMetrics["ciFailureRate"], "totalPrs" | "observedPrs" | "failedPrs" | "twoFailureStops">;
const observedCheckSql = `ci.rollup_state != 'error' AND (ci.merged_checked_at IS NOT NULL
  OR ci.rollup_state IN ('success', 'failure') OR ci.total_checks > 0)`;

const laneColumns = `id, slug, name, status, owner_agent_id AS ownerAgentId,
  priority_rank AS priorityRank, created_at AS createdAt, updated_at AS updatedAt,
  role, owner_host AS ownerHost, owner_env_id AS ownerEnvId, owner_thread_id AS ownerThreadId, owner_harness AS ownerHarness,
  parked_reason AS parkedReason, project_paths_json AS projectPathsJson, repositories_json AS repositoriesJson,
  silent_threshold_hours AS silentThresholdHours, lane_group AS "group"`;
type LaneRow = Omit<Lane, "projectPaths" | "repositories"> & { projectPathsJson: string; repositoriesJson: string };

function laneFromRow({ projectPathsJson, repositoriesJson, ...lane }: LaneRow): Lane {
  return { ...lane, projectPaths: JSON.parse(projectPathsJson) as string[], repositories: JSON.parse(repositoriesJson) as string[] };
}

const chiefPmFirst = (a: Lane, b: Lane) => Number(b.role === "chief_pm") - Number(a.role === "chief_pm");

const goalColumns = `id, lane_id AS laneId, statement, metric_name AS metricName,
  metric_unit AS metricUnit, metric_source AS metricSource, metric_current AS metricCurrent, metric_target AS metricTarget,
  week_start AS weekStart, weekly_plan_json AS weeklyPlan, approved_decision_id AS approvedDecisionId,
  completed_at AS completedAt, updated_at AS updatedAt`;
const goalAuditColumns = `id, lane_id AS laneId, goal_id AS goalId, action, caller_thread AS callerThread,
  detail_json AS detail, created_at AS createdAt`;
const policyEventColumns = `id, rule_code AS ruleCode, lane_id AS laneId, summary,
  detail_json AS detail, created_at AS createdAt`;
const frictionColumns = `id, kind, summary, status, lane_id AS laneId, rule_code AS ruleCode,
  created_at AS createdAt, due_date AS dueDate, retro_date AS retroDate`;
const budgetColumns = `id, scope_kind AS scopeKind, scope_id AS scopeId, period,
  cap_usd AS capUsd, warn_pct AS warnPct, spend_source AS spendSource, enabled, updated_at AS updatedAt`;
const spendColumns = `session_uid AS sessionUid, source, input_tokens AS inputTokens,
  output_tokens AS outputTokens, cached_tokens AS cachedTokens, usd_est AS usdEst,
  source_reported_usd AS sourceReportedUsd, billed_usd AS billedUsd, coverage,
  snapshot_id AS snapshotId, as_of AS asOf, observed_at AS observedAt`;
const spendRollupColumns = `scope_kind AS scopeKind, nullif(scope_id, '') AS scopeId, period, since, until, source,
  session_count AS sessionCount, unpriced_count AS unpricedCount, incomplete_count AS incompleteCount,
  usd_est AS usdEst, source_reported_usd AS sourceReportedUsd, billed_usd AS billedUsd, preferred_usd AS preferredUsd,
  coverage, snapshot_id AS snapshotId, as_of AS asOf, observed_at AS observedAt`;
type SpendRollupRow = SpendRollup & { dashboardEstimateJson: string | null };
function spendRollupFromRow(row: SpendRollupRow): SpendRollup {
  const { dashboardEstimateJson, ...rollup } = row;
  if (dashboardEstimateJson === null) return rollup;
  const { windows } = JSON.parse(dashboardEstimateJson) as DashboardSpendEstimate;
  return { ...rollup, dashboardEstimate: { windows } };
}
const agentColumns = `id, role, lane_id AS laneId, connector_kind AS connectorKind,
  host_id AS hostId, external_ref AS externalRef, label, status, last_seen_at AS lastSeenAt,
  delegation_json AS delegation, updated_at AS updatedAt`;
type AgentRow = Omit<Agent, "delegation"> & { delegation: string | null };
const liveRunStatuses = "'running', 'waiting_input', 'waiting_approval', 'stalled'";
function agentFromRow(row: AgentRow): Agent {
  return { ...row, delegation: row.delegation === null ? null : JSON.parse(row.delegation) as Agent["delegation"] };
}
const resolvedRunLane = `coalesce(
  r.lane_id,
  a.lane_id,
  (SELECT l.id FROM lane l WHERE l.owner_agent_id = r.agent_id
    ORDER BY (l.status = 'active') DESC, l.priority_rank, l.id LIMIT 1),
  (SELECT l.id FROM lane l
    WHERE l.owner_env_id IS NOT NULL AND l.owner_thread_id IS NOT NULL
      AND l.owner_env_id || '/' || l.owner_thread_id = json_extract(a.delegation_json, '$.parentRef')
    ORDER BY (l.status = 'active') DESC, (l.owner_host = r.host_id) DESC, l.priority_rank, l.id LIMIT 1)
)`;

function runColumns(prefix = "", lane = `${prefix}lane_id`): string {
  return `${prefix}id, ${prefix}agent_id AS agentId, ${lane} AS laneId, ${prefix}connector_kind AS connectorKind,
    ${prefix}host_id AS hostId, ${prefix}external_run_ref AS externalRunRef, ${prefix}status, ${prefix}model,
    ${prefix}started_at AS startedAt, ${prefix}completed_at AS completedAt, ${prefix}failure_count AS failureCount,
    ${prefix}waiting_detail_json AS waitingDetail, ${prefix}semon_session_uid AS semonSessionUid,
    ${prefix}semon_identity_json AS semonIdentity, ${prefix}updated_at AS updatedAt`;
}

const selectRuns = `SELECT ${runColumns("r.", resolvedRunLane)} FROM run r LEFT JOIN agent a ON a.id = r.agent_id`;

type PolicyRunOrder = [time: string, completedAt: string, id: string];

function comparePolicyRunOrder(a: PolicyRunOrder, b: PolicyRunOrder): number {
  // When localeCompare ties, the old stable sort kept the SQL ORDER BY id order.
  return a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]) || a[2].localeCompare(b[2])
    || Buffer.compare(Buffer.from(a[2]), Buffer.from(b[2]));
}

type JsonColumns<T, K extends keyof T> = Omit<T, K> & Record<K, string>;
type GoalRow = JsonColumns<Goal, "weeklyPlan">;
type GoalAuditRow = JsonColumns<GoalAuditEvent, "detail">;
type PolicyRuleRow = JsonColumns<Omit<PolicyRule, "enabled"> & { enabled: number }, "params">;
type PolicyEventRow = JsonColumns<PolicyEvent, "detail">;
type BudgetRow = Omit<Budget, "enabled"> & { enabled: number };
type RunRow = JsonColumns<Run, "waitingDetail" | "semonIdentity">;

type CheckpointRow = Omit<LaneCheckpoint, "evidence"> & { evidenceJson: string | null };
const checkpointColumns = `c.id, c.lane_id AS laneId, l.slug AS laneSlug, l.name AS laneName,
  c.kind, c.summary, c.owner_line AS ownerLine, c.evidence_json AS evidenceJson, c.ref_id AS refId,
  c.actor_thread AS actorThread, c.created_at AS createdAt`;

function checkpointFromRow({ evidenceJson, ...row }: CheckpointRow): LaneCheckpoint {
  return { ...row, evidence: evidenceJson === null ? null : decode(evidenceJson) };
}

type AnnouncementRow = Omit<Announcement, "evidence" | "scopeLanes" | "readCount" | "readByLaneSlugs" | "readByCaller"> & {
  evidenceJson: string | null;
  scopeLanesJson: string;
  readByLaneSlugsJson: string;
};
const announcementSelect = `SELECT a.id, a.title, a.body, a.priority,
  a.author_lane_id AS authorLaneId, author.slug AS authorLaneSlug, author.name AS authorLaneName,
  a.author_thread AS authorThread, a.evidence_json AS evidenceJson, a.scope_lanes_json AS scopeLanesJson,
  a.expires_at AS expiresAt, a.created_at AS createdAt,
  CASE WHEN a.scope_lanes_json = '[]' THEN (SELECT count(*) FROM lane WHERE status = 'active')
    ELSE json_array_length(a.scope_lanes_json) END AS targetLaneCount,
  (SELECT json_group_array(reader.slug ORDER BY reader.slug) FROM announcement_reads r
    JOIN lane reader ON reader.id = r.lane_id WHERE r.announcement_id = a.id) AS readByLaneSlugsJson
  FROM announcements a JOIN lane author ON author.id = a.author_lane_id`;

function announcementFromRow({ evidenceJson, scopeLanesJson, readByLaneSlugsJson, ...row }: AnnouncementRow,
  lane: Lane | null): Announcement {
  const readByLaneSlugs = JSON.parse(readByLaneSlugsJson) as string[];
  return { ...row, evidence: evidenceJson === null ? null : decode(evidenceJson), scopeLanes: JSON.parse(scopeLanesJson) as string[],
    readByLaneSlugs, readCount: readByLaneSlugs.length, readByCaller: lane === null ? null : readByLaneSlugs.includes(lane.slug) };
}

function newId(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

function nonEmpty(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new PlatformValidationError(`${field} must be non-empty text`);
  }
}

function etaMinutes(value: unknown, minimum: number, field: string): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) {
    throw new PlatformValidationError(`${field} must be an integer of at least ${minimum}`);
  }
}

function pathIdentifier(value: unknown, field: string): asserts value is string {
  // Starting with a letter or number excludes dot segments. The remaining characters exclude separators.
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
    throw new PlatformValidationError(`invalid ${field}: expected 1–128 letters, numbers, dots, underscores or hyphens, starting with a letter or number`);
  }
}

function validateOwnerLogEntryId(id: string): void {
  if (!isOwnerLogEntryId(id)) throw new PlatformValidationError("invalid owner-log entry ID");
}

function digestReminderPrefix(source: unknown): string {
  if (typeof source !== "string" || source !== source.trim() || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(source)) {
    throw new PlatformValidationError("invalid reminder source");
  }
  return `${source}:`;
}

function optionalText(value: unknown, field: string): void {
  if (value !== undefined && value !== null && typeof value !== "string") {
    throw new PlatformValidationError(`${field} must be text`);
  }
}

function validMetricSource(source: string): boolean {
  const github = /^github:merged_prs:([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)$/.exec(source);
  if (github !== null) return !github[2]!.endsWith(".git") && github[2] !== "." && github[2] !== "..";
  const npm = /^adoption:npm_7d:(@[a-z0-9][a-z0-9._~-]*\/[a-z0-9][a-z0-9._~-]*|[a-z0-9][a-z0-9._~-]*)$/.exec(source);
  return npm !== null || source === "ostrom:uptime_24h";
}

function choice(value: unknown, values: readonly string[], field: string): void {
  if (typeof value !== "string" || !values.includes(value)) {
    throw new PlatformValidationError(`${field} must be one of ${values.join(", ")}`);
  }
}

function number(value: unknown, field: string, { integer = false, min = -Infinity, max = Infinity } = {}): asserts value is number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max
    || (integer && !Number.isSafeInteger(value))) {
    throw new PlatformValidationError(`invalid ${field}`);
  }
}

function optionalNumber(value: unknown, field: string, range?: { integer?: boolean; min?: number }): void {
  if (value !== null && value !== undefined) number(value, field, range);
}

function positiveHours(value: unknown, field: string): void {
  number(value, field);
  if (value <= 0) throw new PlatformValidationError(`${field} must be positive`);
}

function validateLaneRoster(input: SetLaneRosterInput): void {
  const { name, status, role, priorityRank, parkedReason, projectPaths, repositories, silentThresholdHours, ownerHarness } = input;
  if (name !== undefined) nonEmpty(name, "name");
  if (status !== undefined) choice(status, laneStatuses, "status");
  if (role !== undefined) choice(role, laneRoles, "role");
  if (ownerHarness != null) choice(ownerHarness, laneHarnesses, "ownerHarness");
  if (priorityRank !== undefined) number(priorityRank, "priorityRank", { integer: true });
  optionalText(parkedReason, "parkedReason");
  for (const [field, items] of Object.entries({ projectPaths, repositories })) {
    if (items !== undefined && (!Array.isArray(items) || [...items].some((item: unknown) =>
      typeof item !== "string" || item === "" || item !== item.trim()))) {
      throw new PlatformValidationError(`${field} must be an array of non-empty trimmed strings`);
    }
  }
  if (silentThresholdHours != null) positiveHours(silentThresholdHours, "silentThresholdHours");
  if (input.group !== undefined && input.group !== null
    && (typeof input.group !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(input.group))) {
    throw new PlatformValidationError("group must be null or a lowercase identifier token of at most 64 characters");
  }
}

function validateWeekStart(week: unknown): void {
  if (typeof week !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(week)) {
    throw new PlatformValidationError("weekStart must be a YYYY-MM-DD date");
  }
  const date = new Date(week);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== week) {
    throw new PlatformValidationError("weekStart must be a valid date");
  }
}

function optionalFrictionDate(value: unknown, field: string): void {
  if (value === undefined || value === null) return;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)
    || new Date(`${value}T00:00:00Z`).toJSON()?.slice(0, 10) !== value) {
    throw new PlatformValidationError(`${field} must be a valid YYYY-MM-DD date`);
  }
}

function isoTimestamp(value: unknown, field: string): string {
  if (typeof value !== "string"
    || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    || new Date(`${value.slice(0, 10)}T00:00:00Z`).toJSON()?.slice(0, 10) !== value.slice(0, 10)) {
    throw new PlatformValidationError(`invalid ${field}: expected an ISO timestamp`);
  }
  const normalized = new Date(value).toJSON();
  if (normalized === null) throw new PlatformValidationError(`invalid ${field}: expected an ISO timestamp`);
  return normalized;
}

function hayekDeepRequestDecisionId(requestId: string): string {
  return `hayek_deep_${sha256Hex(requestId).slice(0, 24)}`;
}

function encodeDashboardEstimate(input: SpendRollup, until: string): string | null {
  const estimate = input.dashboardEstimate;
  if (estimate === undefined) return null;
  if (input.scopeKind !== "team" || input.period !== "daily" || input.source !== "semon"
    || !Array.isArray(estimate?.windows) || estimate.windows.length !== 4) {
    throw new PlatformValidationError("invalid dashboardEstimate");
  }
  const windows = dashboardSpendWindows(until).map((bounds, index) => {
    const window = estimate.windows[index];
    if (window?.key !== bounds.key || isoTimestamp(window.since, "window.since") !== bounds.since
      || isoTimestamp(window.until, "window.until") !== bounds.until) {
      throw new PlatformValidationError("invalid dashboardEstimate window");
    }
    const { usdEst, methodTokens, unpricedTokens } = window;
    if (unpricedTokens !== undefined) number(unpricedTokens, "window.unpricedTokens", { integer: true, min: 0, max: Number.MAX_SAFE_INTEGER });
    if (usdEst === null && methodTokens === null && !unpricedTokens) return bounds;
    if (!methodTokens) throw new PlatformValidationError("invalid dashboardEstimate method tokens");
    const { exact, proxy, range } = methodTokens;
    for (const count of [exact, proxy, range]) number(count, "window.methodTokens", { integer: true, min: 0 });
    if (usdEst !== null || !unpricedTokens || exact || proxy || range) number(usdEst, "window.usdEst", { min: 0 });
    return { ...bounds, usdEst, methodTokens: { exact, proxy, range },
      ...(unpricedTokens === undefined ? {} : { unpricedTokens }) };
  });
  return JSON.stringify({ windows });
}

const pilotCohortPattern = /^[a-z][a-z0-9_-]{0,63}$/;
const pilotHeadShaPattern = /^[0-9a-f]{40}$/;
const pilotReviewVerdicts = ["pass", "fail", "blocked"] as const;

function pilotObject(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new PlatformValidationError(`invalid ${field}: expected an object`);
  }
  return value as Record<string, unknown>;
}

function pilotToken(value: unknown, pattern: RegExp, field: string): string {
  if (typeof value !== "string" || !pattern.test(value)) throw new PlatformValidationError(`invalid ${field}`);
  return value;
}

function pilotChoice<T extends string>(value: unknown, choices: readonly T[], field: string): T {
  choice(value, choices, field);
  return value as T;
}

function pilotMessage(value: unknown): PilotMessage {
  const { provider, threadId, messageId, runId, at } = pilotObject(value, "pilot provenance");
  const id = /^[\x21-\x7E]{1,512}$/;
  return {
    provider: pilotChoice(provider, ["antigravity", "claude", "codex"], "provider"),
    threadId: pilotToken(threadId, id, "threadId"),
    runId: pilotToken(runId, id, "runId"),
    messageId: pilotToken(messageId, id, "messageId"),
    at: isoTimestamp(at, "observation time"),
  };
}

function pilotDispatch(fields: Record<string, unknown>): DispatchFields {
  const { attemptId, attemptN, jobKind, tier } = fields;
  number(attemptN, "attemptN", { integer: true, min: 1 });
  return {
    attemptId: pilotToken(attemptId, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i, "attemptId"),
    attemptN,
    jobKind: pilotToken(jobKind, pilotCohortPattern, "jobKind"),
    tier: pilotToken(tier, pilotCohortPattern, "tier"),
  };
}

function pilotReview(fields: Record<string, unknown>) {
  return {
    verdict: pilotChoice(fields["verdict"], pilotReviewVerdicts, "verdict"),
    headSha: pilotToken(fields["headSha"], pilotHeadShaPattern, "headSha"),
  };
}

function pilotFailureReason(value: unknown): FailureReason {
  if (value === "review_finding" || value === "ci_fail" || value === "missed_requirement" || value === "early_stop" || value === "quota_or_route") {
    return value;
  }
  throw new PlatformValidationError("invalid pilot failureReason");
}

function pilotHandback(fields: Record<string, unknown>): HandbackFields {
  const { outcome, failureReason, verdict, headSha } = fields;
  return {
    ...pilotDispatch(fields),
    outcome: pilotChoice(outcome, ["accepted", "failed", "early_stop", "blocked"], "outcome"),
    failureReason: failureReason === null ? null : pilotFailureReason(failureReason),
    verdict: verdict === null ? null : pilotChoice(verdict, pilotReviewVerdicts, "verdict"),
    headSha: headSha === null ? null : pilotToken(headSha, pilotHeadShaPattern, "headSha"),
  };
}

function pilotAttempt(value: unknown, bucket: PilotBucket): PilotAttempt {
  const { fields, dispatch, handback, review, earlyStop } = pilotObject(value, "pilot attempt");
  const parsed = pilotHandback(pilotObject(fields, "handback fields"));
  if ((parsed.outcome === "early_stop") !== (bucket === "provisional")) {
    throw new PlatformValidationError("pilot attempt outcome does not match its bucket");
  }
  return { fields: parsed, dispatch: pilotMessage(dispatch), handback: pilotMessage(handback),
    review: review === null ? null : pilotMessage(review), earlyStop: earlyStop === null ? null : pilotMessage(earlyStop) };
}

function pilotUnjoined(value: unknown): PilotUnjoined {
  const { source, kind, reason, fields } = pilotObject(value, "unjoined pilot record");
  const entry: PilotUnjoined = {
    source: pilotMessage(source),
    kind: pilotChoice(kind, ["dispatch", "handback", "review", "multiple"], "kind"),
    reason: pilotChoice(reason, ["malformed", "unsupported_schema", "wrong_origin", "duplicate_dispatch", "missing_dispatch",
      "pre_launch_blocked", "dispatch_mismatch", "conflicting_terminal", "review_mismatch", "missing_handback"], "reason"),
  };
  if (fields === undefined) return entry;
  const structured = pilotObject(fields, "unjoined fields");
  switch (entry.kind) {
    case "dispatch": return { ...entry, fields: pilotDispatch(structured) };
    case "handback": return { ...entry, fields: pilotHandback(structured) };
    case "review": return { ...entry, fields: pilotReview(structured) };
    case "multiple": throw new PlatformValidationError("multiple pilot records cannot include fields");
  }
}

export function validateSpendFilter({ scopeKind, scopeId, period, source }: SpendSummaryFilter): void {
  choice(scopeKind, budgetScopes, "scopeKind");
  choice(period, budgetPeriods, "period");
  choice(source, spendSources, "source");
  if (scopeKind !== "team") nonEmpty(scopeId, "scopeId");
  else if (scopeId !== null) throw new PlatformValidationError("team spend does not accept scopeId");
}

function optionalBoolean(value: unknown, field: string): void {
  if (value !== undefined && typeof value !== "boolean") throw new PlatformValidationError(`${field} must be boolean`);
}

function encode(value: JsonValue, field: string): string {
  try {
    const encoded = JSON.stringify(value, (_key, item: unknown) => {
      if (item === undefined || (typeof item === "number" && !Number.isFinite(item))) {
        throw new Error("invalid JSON value");
      }
      return item;
    });
    if (encoded !== undefined) return encoded;
  } catch {
    // Both invalid JSON values and serialization failures are input errors.
  }
  throw new PlatformValidationError(`${field} must be JSON`);
}

function decode(value: string): JsonValue {
  return JSON.parse(value) as JsonValue;
}

function decisionDigest({ title, recommendation, options }: Decision): string {
  return sha256Hex(canonicalJson({ title, recommendation, options }));
}

function goalFromRow(row: GoalRow): Goal {
  return { ...row, weeklyPlan: decode(row.weeklyPlan) };
}

export function goalStaleKey(laneId: string, goalId: string): string {
  return `goal:${laneId}:${goalId}`;
}

export function goalExceededKey(laneId: string, goalId: string): string {
  return `goal-exceeded:${laneId}:${goalId}`;
}

function runFromRow(row: RunRow): Run {
  return { ...row, waitingDetail: decode(row.waitingDetail), semonIdentity: JSON.parse(row.semonIdentity) as Run["semonIdentity"] };
}

export function weekOf(iso: string): string {
  const date = new Date(iso);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
}

const round1 = (value: number): number => Math.round(value * 10) / 10;
const round2 = (value: number): number => Math.round(value * 100) / 100;
const ratio = (numerator: number, denominator: number): number | null => denominator === 0 ? null : numerator / denominator;
const emptyOwnerCounts: OwnerInteractionCounts = { typedMessages: 0, cardAnswers: 0, secretPrompts: 0, secretSaved: 0 };
const hourMs = 3_600_000;
const dayMs = 24 * hourMs;

function ownerCounts({ typedMessages, cardAnswers, cardPrompts, secretPrompts, secretSaved }: OwnerInteractionCounts): OwnerInteractionCounts {
  if (![typedMessages, cardAnswers, secretPrompts, secretSaved].every(isAdoptionCount)
    || (cardPrompts != null && !isAdoptionCount(cardPrompts))) {
    throw new PlatformValidationError("owner interaction counts must be non-negative integers");
  }
  return { typedMessages, cardAnswers, ...(cardPrompts === undefined ? {} : { cardPrompts }), secretPrompts, secretSaved };
}

const rangeHours = { "24h": 24, "7d": 7 * 24, "14d": 14 * 24, "30d": 30 * 24, "90d": 90 * 24 } as const;
const missingInteractions = {
  typedMessages: null, cardAnswers: null, cardPrompts: null, secretPrompts: null, secretSaved: null, ownerInteractions: null, decisionPrompts: null,
};

const utcDay = (time: number) => new Date(time).toISOString().slice(0, 10);
const hourKey = (time: number) => new Date(time).toISOString().slice(0, 13);
const krTitleFields = ["title", "name", "label", "summary", "text", "step", "description"] as const;
const krTitles = (plan: JsonValue): string[] => {
  const items = Array.isArray(plan) ? plan
    : plan !== null && typeof plan === "object" && !Array.isArray(plan)
      ? [...(Array.isArray(plan.krs) ? plan.krs : []), ...(Array.isArray(plan.keyResults) ? plan.keyResults : [])] : [];
  return items.flatMap((item) => {
    if (typeof item === "string") return item.trim().length > 0 ? [item.trim()] : [];
    if (item === null || typeof item !== "object" || Array.isArray(item)) return [];
    const value = krTitleFields.map((field) => item[field]).find((field) => typeof field === "string" && field.trim().length > 0);
    return typeof value === "string" ? [value.trim()] : [];
  });
};
const invalidKrTitle = (title: string) => title.length > 60
  || /\b(?:weight|wt)\b|\(\s*\d+(?:\.\d+)?%\s*\)/i.test(title)
  || /\b\d{4}-\d{2}-\d{2}\b|\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(?:0?[1-9]|[12]\d|3[01])\b/i.test(title)
  || /\b(?:0?[1-9]|1[0-2])\/(?:0?[1-9]|[12]\d|3[01])\/\d{2,4}\b|\b(?:by|due|on|before|after|until|target)\s+(?:0?[1-9]|1[0-2])\/(?:0?[1-9]|[12]\d|3[01])\b/i.test(title)
  || /^\[Portfolio Obj/i.test(title);

export function calendarZone(tz = "UTC") {
  let date: Intl.DateTimeFormat;
  try {
    // Intl also accepts numeric offsets on newer runtimes. This API requires a named zone.
    if (/^[+-]/.test(tz)) throw new RangeError("offset");
    date = new Intl.DateTimeFormat("sv-SE", { timeZone: tz, calendar: "iso8601", numberingSystem: "latn",
      year: "numeric", month: "2-digit", day: "2-digit" });
  } catch {
    throw new PlatformValidationError("tz must be a valid IANA time zone");
  }
  const { timeZone } = date.resolvedOptions();
  const day = timeZone === "UTC" ? utcDay : (time: number) => date.format(time);
  const start = (key: string): number => {
    const midnight = Date.parse(key);
    if (timeZone === "UTC") return midnight;
    // Find the first instant of the calendar day, including when midnight is skipped.
    let low = midnight - dayMs;
    let high = midnight + dayMs;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (day(middle) < key) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  const offset = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "shortOffset" });
  const offsetAt = (time: number) =>
    offset.formatToParts(time).find(({ type }) => type === "timeZoneName")!.value.replace(/^GMT(?:[+-]0(?::00)?)?$/, "UTC").replace("GMT", "UTC");
  const hour = new Intl.DateTimeFormat("sv-SE", { timeZone, hourCycle: "h23",
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  const hourLabel = (time: number) => {
    const parts = Object.fromEntries(hour.formatToParts(time).map(({ type, value }) => [type, value]));
    return `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
  };
  return { timeZone, day, start, offsetAt, hourLabel };
}
type Calendar = ReturnType<typeof calendarZone>;

export function previousDayWindow(zone: Calendar, todayStart: number, elapsedMs: number) {
  const start = zone.start(offsetDay(zone.day(todayStart), -1));
  return { start, end: Math.min(todayStart, start + elapsedMs) };
}

function dayBuckets(start: number, end: number, zone: Calendar) {
  const last = zone.day(end - 1);
  const buckets: { bucket: string; time: number; until: number }[] = [];
  for (let bucket = zone.day(start), time = zone.start(bucket); bucket <= last;) {
    const next = offsetDay(bucket, 1);
    const until = zone.start(next);
    if (time < until) buckets.push({ bucket, time, until });
    bucket = next;
    time = until;
  }
  return buckets;
}

function countsByBucket(rows: { bucket: string; count: number }[], key: (bucket: string) => string) {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const bucket = key(row.bucket);
    counts.set(bucket, (counts.get(bucket) ?? 0) + row.count);
  }
  return counts;
}

function factoryBoundary(value: string, field: string, zone: Calendar): number {
  if (isAdoptionDay(value)) return zone.start(value);
  try {
    return Date.parse(adoptionCaptureTime(value));
  } catch {
    throw new PlatformValidationError(`invalid ${field}: expected a calendar date or ISO timestamp with a timezone`);
  }
}

export function factoryWindow(options: FactoryRangeOptions, now: number, zone: Calendar) {
  const custom = options.from !== undefined || options.to !== undefined;
  const preset = factoryRanges.find((range) => range === (options.range ?? "7d"));
  if (preset === undefined && !(custom && options.range === "custom")) throw new PlatformValidationError("range must be today, 24h, 7d, 14d, 30d, or 90d");
  if (custom && ((options.range !== undefined && options.range !== "custom") || options.from === undefined || options.to === undefined)) {
    throw new PlatformValidationError("provide either range or both from and to");
  }
  if (!custom && options.range === "custom") throw new PlatformValidationError("custom range requires from and to");
  const customFrom = options.from === undefined ? 0 : factoryBoundary(options.from, "from", zone);
  const customTo = options.to === undefined ? 0 : factoryBoundary(options.to, "to", zone);
  const dateSpan = isAdoptionDay(options.from) && isAdoptionDay(options.to) ? Date.parse(options.to) - Date.parse(options.from) : null;
  const span = custom ? customTo - customFrom : preset === "today" ? now - zone.start(zone.day(now)) + hourMs : rangeHours[preset!] * hourMs;
  if (span <= 0 || (dateSpan ?? span) > 90 * dayMs) throw new PlatformValidationError("from must precede to by at most 90 days");

  const requested = preset === "today" ? "hour" : options.granularity ?? (custom ? ((dateSpan ?? span) <= 48 * hourMs ? "hour" : "day") : preset === "24h" ? "hour" : "day");
  const granularity = factoryGranularities.find((value) => value === requested);
  if (granularity === undefined) throw new PlatformValidationError("granularity must be hour or day");
  const hourly = granularity === "hour";
  const endDay = offsetDay(zone.day(now), 1);
  const calendarPreset = !hourly && (preset !== "24h" || zone.timeZone !== "UTC");
  const end = custom ? customTo : calendarPreset ? zone.start(endDay)
    : Math.ceil((now + (preset === "today" ? 1 : 0)) / (hourly ? hourMs : dayMs)) * (hourly ? hourMs : dayMs);
  const start = custom ? customFrom : preset === "today" ? zone.start(zone.day(now))
    : calendarPreset ? zone.start(offsetDay(endDay, -span / dayMs)) : end - span;
  const firstHour = Math.floor(start / hourMs) * hourMs;
  const hourCount = Math.ceil((end - firstHour) / hourMs);
  if (hourly && hourCount > 168) throw new PlatformValidationError("hourly ranges may contain at most 168 buckets");
  const buckets = hourly ? Array.from({ length: hourCount }, (_, index) => {
    const time = firstHour + index * hourMs;
    return { bucket: hourKey(time), time, until: time + hourMs };
  }) : dayBuckets(start, end, zone);
  return {
    range: custom ? "custom" as const : preset!, from: new Date(start).toISOString(), to: new Date(end).toISOString(),
    granularity, buckets, start, end,
  };
}

function observedDays(startDay: string, endMs: number, coverageStartAt: string | null): number {
  const windowStart = Date.parse(startDay);
  const start = coverageStartAt === null ? windowStart : Math.max(windowStart, Date.parse(coverageStartAt));
  return round2(Math.max(0, Math.min(7, (endMs - start) / 86_400_000)));
}

function sumFactoryDays(days: FactoryDay[]) {
  return days.reduce((total, day) => ({
    mergedPrs: total.mergedPrs + day.mergedPrs,
    completedGoals: total.completedGoals + day.completedGoals,
    ownerInteractions: total.ownerInteractions + day.ownerInteractions,
    typedMessages: total.typedMessages + day.typedMessages,
    cardAnswers: total.cardAnswers + day.cardAnswers,
    cardPrompts: (total.cardPrompts ?? 0) + (day.cardPrompts ?? day.cardAnswers),
    secretPrompts: total.secretPrompts + day.secretPrompts,
    secretSaved: total.secretSaved + day.secretSaved,
  }), { mergedPrs: 0, completedGoals: 0, ownerInteractions: 0, ...emptyOwnerCounts });
}

type AnalyticsTotalField = "mergedPrs" | "completedGoals" | "ownerInteractions" | "decisionPrompts" | "pricedUsd";
type AnalyticsTotals = Record<AnalyticsTotalField, number> & {
  costPerGoalDone: number | null; costPerMergedPr: number | null; interactionsPerMergedPr: number | null;
};

function latestPricedObservation(rows: readonly SpendBucketRollup[]): string | null {
  return rows.reduce<string | null>((latest, { pricedUsd, observedAt }) =>
    Number.isFinite(pricedUsd) && (latest === null || observedAt > latest) ? observedAt : latest, null);
}

function factorySpendValues(spend: Pick<SpendBucketRollup, "pricedUsd" | "pricedSteps" | "unpricedSteps">
  & { observedAt: string | null } | undefined, completedGoals: number, mergedPrs: number) {
  const pricedUsd = spend?.pricedSteps && Number.isFinite(spend.pricedUsd) ? spend.pricedUsd : null;
  return { pricedUsd, spendObservedAt: pricedUsd === null ? null : spend?.observedAt ?? null,
    pricedSteps: spend?.pricedSteps ?? null, unpricedSteps: spend?.unpricedSteps ?? null,
    costPerGoalDone: pricedUsd === null ? null : ratio(pricedUsd, completedGoals),
    costPerMergedPr: pricedUsd === null ? null : ratio(pricedUsd, mergedPrs) };
}

function analyticsTotals(series: FactorySeriesBucket[]): AnalyticsTotals {
  const sum = (field: AnalyticsTotalField): number => series.reduce((total, bucket): number => total + (bucket[field] ?? 0), 0);
  const completedGoals = sum("completedGoals");
  const mergedPrs = sum("mergedPrs");
  const pricedUsd = sum("pricedUsd");
  const ownerInteractions = sum("ownerInteractions");
  const spendAvailable = series.some((bucket) => bucket.pricedUsd !== null);
  return {
    pricedUsd, ownerInteractions, mergedPrs, completedGoals, decisionPrompts: sum("decisionPrompts"),
    costPerGoalDone: spendAvailable ? ratio(pricedUsd, completedGoals) : null,
    costPerMergedPr: spendAvailable ? ratio(pricedUsd, mergedPrs) : null,
    interactionsPerMergedPr: series.some((bucket) => bucket.ownerInteractions !== null) ? ratio(ownerInteractions, mergedPrs) : null,
  };
}

function analyticsCompleteDelta(current: FactorySeriesBucket[], prior: FactorySeriesBucket[], localDays: boolean, hourly = false): AnalyticsSummary["delivery"]["completeDelta"] {
  const days: FactorySeriesBucket[] = [];
  const priorDays: FactorySeriesBucket[] = [];
  for (const [index, day] of current.entries()) {
    const priorDay = prior[index];
    if (day.partial || priorDay === undefined || priorDay.partial) continue;
    days.push(day);
    priorDays.push(priorDay);
  }
  if (!days.length) return null;
  const previous = analyticsTotals(priorDays);
  const totals = analyticsTotals(days);
  const paired = [...days, ...priorDays];
  const interactionsAvailable = !localDays && !hourly || paired.every(({ ownerInteractions }) => ownerInteractions !== null);
  const spendAvailable = !localDays && !hourly || paired.every(({ pricedUsd }) => pricedUsd !== null);
  return {
    completeDays: hourly ? 0 : days.length, ...(hourly ? { completeHours: days.length, comparisonBasis: "same_time_yesterday" as const } : {}), ...totals,
    ownerInteractions: interactionsAvailable ? totals.ownerInteractions : null,
    decisionPrompts: interactionsAvailable ? totals.decisionPrompts : null,
    interactionsPerMergedPr: interactionsAvailable ? totals.interactionsPerMergedPr : null,
    pricedUsd: spendAvailable ? totals.pricedUsd : null,
    costPerGoalDone: spendAvailable ? totals.costPerGoalDone : null,
    costPerMergedPr: spendAvailable ? totals.costPerMergedPr : null,
    priorMergedPrs: previous.mergedPrs, priorCompletedGoals: previous.completedGoals,
    priorOwnerInteractions: interactionsAvailable ? previous.ownerInteractions : null,
    priorDecisionPrompts: interactionsAvailable ? previous.decisionPrompts : null,
    priorInteractionsPerMergedPr: interactionsAvailable ? previous.interactionsPerMergedPr : null,
    priorPricedUsd: spendAvailable ? previous.pricedUsd : null,
    priorCostPerGoalDone: spendAvailable ? previous.costPerGoalDone : null,
    priorCostPerMergedPr: spendAvailable ? previous.costPerMergedPr : null,
  };
}

function feedbackLoopStats(samples: readonly unknown[]): FeedbackLoopStats {
  const sorted = samples.filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0)
    .sort((a, b) => a - b);
  const sampleCount = sorted.length;
  if (sampleCount === 0) return { sampleCount, medianMinutes: null, p90Minutes: null };
  const middle = Math.floor(sampleCount / 2);
  const median = sampleCount % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
  return {
    sampleCount, medianMinutes: Math.round(median * 100) / 100,
    p90Minutes: Math.round(sorted[Math.ceil(0.9 * sampleCount) - 1]! * 100) / 100,
  };
}

function feedbackLoopMetric(source: string, currentSamples: readonly unknown[], priorSamples: readonly unknown[]): FeedbackLoopMetric {
  const current = feedbackLoopStats(currentSamples);
  const prior = feedbackLoopStats(priorSamples);
  const deltaPct = current.medianMinutes !== null && prior.medianMinutes !== null && prior.medianMinutes > 0
    ? Math.round(((current.medianMinutes - prior.medianMinutes) / prior.medianMinutes) * 1000) / 10 : null;
  const { sampleCount } = current;
  const sampleLabel = `${sampleCount} sample${sampleCount === 1 ? "" : "s"}`;
  const cause = sampleCount === 0 ? "No timed samples in window"
    : deltaPct === null ? `${sampleLabel} in window, no prior baseline`
    : deltaPct === 0 ? `Unchanged vs prior window (${sampleLabel})`
    : `${Math.abs(deltaPct)}% ${deltaPct < 0 ? "faster" : "slower"} than prior window (${sampleLabel})`;
  return { current, prior, deltaPct, source, cause };
}

function semonFeedbackRows(snapshot: SemonAnalyticsSnapshot | null, key: "attempts" | "tasks"): Record<string, unknown>[] {
  if (snapshot === null) return [];
  try {
    const report = JSON.parse(snapshot.payloadJson) as Record<string, unknown> | null;
    const rows = report?.[key];
    return Array.isArray(rows)
      ? rows.filter((row): row is Record<string, unknown> => row !== null && typeof row === "object" && !Array.isArray(row))
      : [];
  } catch {
    return [];
  }
}

function analyticsCostCompleteDelta(current: FactorySpendBucket[], prior: FactorySpendBucket[], daysBack: number, hourly = false): AnalyticsSummary["cost"]["completeDelta"] {
  const priorByDay = new Map(prior.map((day) => [day.bucket, day]));
  const pairs = current.flatMap((day, index) => {
    const before = hourly ? prior[index] : priorByDay.get(offsetDay(day.bucket, -daysBack));
    return day.partial || day.pricedSteps === null || !before || before.partial || before.pricedSteps === null
      ? [] : [[day, before] as const];
  });
  if (!pairs.length) return null;
  const total = (index: 0 | 1) => {
    const days = pairs.map((pair) => pair[index]);
    const pricedUsd = days.some((day) => day.pricedUsd !== null)
      ? days.reduce((sum, day) => sum + (day.pricedUsd ?? 0), 0) : null;
    const completedGoals = days.reduce((sum, day) => sum + day.completedGoals, 0);
    const mergedPrs = days.reduce((sum, day) => sum + day.mergedPrs, 0);
    const pricedSteps = days.reduce((sum, day) => sum + (day.pricedSteps ?? 0), 0);
    const unpricedSteps = days.reduce((sum, day) => sum + (day.unpricedSteps ?? 0), 0);
    return { pricedUsd, completedGoals, mergedPrs, costPerGoalDone: pricedUsd === null ? null : ratio(pricedUsd, completedGoals),
      costPerMergedPr: pricedUsd === null ? null : ratio(pricedUsd, mergedPrs),
      pricedShare: ratio(pricedSteps, pricedSteps + unpricedSteps) };
  };
  const { pricedUsd: priorPricedUsd, completedGoals: priorCompletedGoals, mergedPrs: priorMergedPrs,
    costPerGoalDone: priorCostPerGoalDone, costPerMergedPr: priorCostPerMergedPr, pricedShare: priorPricedShare } = total(1);
  return { completeDays: hourly ? 0 : pairs.length,
    ...(hourly ? { completeHours: pairs.length, comparisonBasis: "same_time_yesterday" as const } : {}),
    ...total(0), priorPricedUsd, priorCompletedGoals, priorMergedPrs, priorCostPerGoalDone, priorCostPerMergedPr, priorPricedShare };
}

export function validateHostEndpoint(endpointUrl: string): string {
  const endpoint = URL.parse(endpointUrl);
  if (endpoint === null || !["https:", "http:"].includes(endpoint.protocol) || endpoint.username || endpoint.password
    || endpoint.href.includes("?") || endpoint.href.includes("#")) {
    throw new PlatformValidationError("endpointUrl must be an HTTP(S) URL without credentials, query or fragment");
  }
  if (endpoint.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname)) {
    throw new PlatformValidationError("endpointUrl must use HTTPS for non-loopback hosts");
  }
  return endpoint.href;
}

function isExternalInboxTrialDatabase(db: DatabaseSync): boolean {
  return db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'external_inbox_trial'").get() !== undefined;
}

export interface OwnerLogDecisionLink {
  entryId: string;
  decisionId: string;
  createdAt: string;
}

export class PlatformStore {
  private rosterSnapshot: RosterSnapshot | undefined;
  private readonly t3LaneOwnerLists = new Map<string, {
    environmentId: string; threads: readonly T3LaneOwnerThread[]; completeThreadList: boolean; observedAt: string | null;
  }>();
  private readonly db: DatabaseSync;
  private readonly clock: () => Date | string;
  private inbox: ExternalInboxStore | undefined;

  readonly displayConfig: Readonly<PlatformDisplayConfig>;

  getProductCard(id: string) {
    return new ProductCardStore(this.db).get(id);
  }

  listProductCards() {
    return new ProductCardStore(this.db).list();
  }

  getGitHubMainMergeTime(repository: string, mergeSha: string): string | null {
    const rows = this.all<{ mergedAt: string }>(`
      SELECT merged_at AS mergedAt FROM github_merged_pr
      WHERE pr_host = 'github.com' AND repository = ? AND base_ref = 'main' AND merge_sha = ?
      LIMIT 2`, repository.toLowerCase(), mergeSha);
    return rows.length === 1 ? rows[0]!.mergedAt : null;
  }

  private constructor(db: DatabaseSync, clock: () => Date | string, displayConfig: Partial<PlatformDisplayConfig> = {}) {
    this.displayConfig = { ...loadPlatformDisplayConfig({}), ...displayConfig };
    this.db = db;
    this.clock = clock;
    db.aggregate<string | null>("last_policy_run", {
      start: null,
      step: (latest, time, completedAt, id) => {
        const order: PolicyRunOrder = [time as string, completedAt as string, id as string];
        return latest === null || comparePolicyRunOrder(order, JSON.parse(latest) as PolicyRunOrder) > 0
          ? JSON.stringify(order) : latest;
      },
      result: (latest) => latest === null ? null : (JSON.parse(latest) as PolicyRunOrder)[2],
      directOnly: true,
    });
    db.function("policy_run_is_after", { deterministic: true, directOnly: true },
      (time, completedAt, id, priorTime, priorCompletedAt, priorId) => Number(comparePolicyRunOrder(
        [time as string, completedAt as string, id as string],
        [priorTime as string, priorCompletedAt as string, priorId as string],
      ) > 0));
  }

  static open(path: string, opts: Partial<PlatformDisplayConfig> & { now?: () => Date | string } = {}): PlatformStore {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON");
      if (isExternalInboxTrialDatabase(db)) throw new Error("Open the External-Agent Inbox trial through its dedicated store");
      db.exec("PRAGMA journal_mode = WAL");
      migrate(db);
      db.exec(`CREATE INDEX IF NOT EXISTS run_health_latest
        ON run(agent_id, coalesce(started_at, completed_at, updated_at) DESC, id);
        CREATE INDEX IF NOT EXISTS run_agent_by_id ON run(agent_id, id);
        CREATE INDEX IF NOT EXISTS run_spend_window ON run(julianday(started_at), semon_session_uid);
        CREATE INDEX IF NOT EXISTS run_spend_session ON run(semon_session_uid, julianday(started_at))
          WHERE semon_session_uid IS NOT NULL;
        CREATE INDEX IF NOT EXISTS agent_recent_health ON agent(updated_at DESC, id)`);
      const { now = () => new Date(), ...displayConfig } = opts;
      return new PlatformStore(db, now, displayConfig);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  static openExternalInboxTrial(path: string, options: {
    audience: string; allowlist: readonly TrialPrincipal[]; now?: () => number;
  }): { store: PlatformStore; inbox: ExternalInboxStore } {
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(options.audience)) throw new Error("Invalid trial audience");
    const directory = lstatSync(dirname(path));
    const uid = process.getuid?.();
    if (!directory.isDirectory() || (directory.mode & 0o077) !== 0 || (uid !== undefined && directory.uid !== uid)) {
      throw new Error("Trial database requires an owner-only directory");
    }
    let fresh = false;
    try {
      closeSync(openSync(path, "wx", 0o600));
      fresh = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const file = lstatSync(path);
    if (!file.isFile() || file.nlink !== 1 || (file.mode & 0o077) !== 0 || (uid !== undefined && file.uid !== uid)) {
      throw new Error("Trial database must be a regular owner-only file");
    }

    const db = new DatabaseSync(path);
    try {
      if (!fresh && !isExternalInboxTrialDatabase(db)) {
        throw new Error("Existing database is not an External-Agent Inbox trial store");
      }
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA journal_mode = DELETE; PRAGMA secure_delete = ON");
      migrate(db);
      const now = options.now ?? Date.now;
      const store = new PlatformStore(db, () => new Date(now()));
      if (fresh) {
        chmodSync(path, 0o600);
        store.transaction(() => {
          db.exec(externalInboxSchema);
          db.prepare("INSERT INTO external_inbox_trial VALUES (?)").run(options.audience);
        });
      }
      const inbox = new ExternalInboxStore(db, {
        transaction: (operation) => store.transaction(operation),
        create: (input) => store.createDecision(input),
        get: (id) => store.getDecision(id),
        answer: (id, status, actor, answer) => store.recordDecisionAnswer(id, { status, decidedBy: actor, answer }, answer),
        expire: (id) => { store.expireDecision(id, { actor: "external-inbox" }); },
        audit: (input) => { store.recordOperatorAudit(input); },
      }, now, options.audience);
      inbox.purge();
      inbox.loadAllowlist(options.allowlist);
      store.inbox = inbox;
      return { store, inbox };
    } catch (error) {
      db.close();
      throw error;
    }
  }

  get externalInboxTrialEnabled(): boolean {
    return this.inbox !== undefined;
  }

  checkExternalDecisionConfirmation(id: string, digest: unknown): string {
    const decision = this.requireDecisionState(id, ["pending"], "confirm");
    const expected = externalDecisionDigest(decision.evidence);
    if (this.inbox === undefined || expected === null || digest !== expected || decision.authority !== "owner") {
      throw new M4WritePolicyError("confirmation_required", "the displayed external action digest is required");
    }
    return expected;
  }

  resolveExternalDecision(id: string, choice: ExternalChoice, digest: string, actor: VerifiedOwnerActor): Decision {
    assertVerifiedOwnerActor(actor);
    const decision = this.inbox?.resolve(id, choice, digest, actor.email);
    if (decision == null) throw new M4WritePolicyError("invalid_input", "external action refused");
    return decision;
  }

  private assertGenericDecisionWrite(decision: Decision): void {
    if (isExternalDecisionEvidence(decision.evidence)) {
      throw new PlatformForbiddenError("external action requires digest-bound owner resolution");
    }
    if (decision.ownerDeliveryStatus !== undefined) {
      throw new PlatformForbiddenError("a recorded owner answer can only be retracted by the owner");
    }
  }

  openTelegramLoopback(options: ConstructorParameters<typeof TelegramStore>[2]): TelegramStore {
    return new TelegramStore(this.db, {
      transaction: (operation) => this.transaction(operation),
      getDecision: (id) => this.getDecision(id),
      buttonCard: (id) => this.telegramButtonCard(id),
      answerCard: (id, eventId, action, digest) => this.answerTelegramCard(id, eventId, action, digest),
      privateIdentifiers: () => {
        const identifiers = privateHostAgentIdentifiers(this.listT3HostStates(), this.listAgents());
        for (const host of this.listOrchestratorHosts()) {
          identifiers.push(host.id, host.hostLabel, host.endpointUrl);
          if (host.externalEnvironmentId !== null) identifiers.push(host.externalEnvironmentId);
        }
        return identifiers;
      },
      audit: (input) => { this.recordOperatorAudit(input); },
    }, options);
  }

  listTelegramDeliveryStatuses(): TelegramDeliveryStatus[] {
    if (this.get("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'telegram_delivery'") === null) return [];
    return this.all<TelegramDeliveryStatus>(`SELECT id, principal, kind, decision_id AS decisionId, state, attempts,
      accepted_at AS acceptedAt, CASE WHEN state = 'retry_wait' THEN due_at END AS nextAttemptAt, reason
      FROM telegram_delivery ORDER BY accepted_at DESC, rowid DESC LIMIT 50`);
  }

  private telegramButtonCard(id: string) {
    const decision = this.getDecision(id);
    if (!eligibleTelegramCard(decision)) return null;
    try {
      this.assertGenericDecisionWrite(decision);
    } catch (error) {
      if (error instanceof PlatformForbiddenError) return null;
      throw error;
    }
    const eventId = latestDecisionEventTextId({ get: this.get.bind(this) }, id);
    return eventId === null ? null : { decision, eventId };
  }

  // Only TelegramStore gets this entry point. Its transaction has verified the owner and the
  // single-use claim, and commits the answer with claim consumption, the receipt and the audit.
  private answerTelegramCard(id: string, eventId: string, action: TelegramChoice, digest: string): boolean {
    const card = this.telegramButtonCard(id);
    if (card === null || card.eventId !== eventId
      || telegramActionDigest(id, eventId, card.decision.recommendation, action) !== digest) return false;
    const status = action === "approve" ? "approved" : action === "reject" ? "rejected" : "deferred";
    const answer = action === "approve" ? card.decision.recommendation : null;
    this.recordDecisionAnswer(id, { status, answer, decidedBy: "owner:telegram" },
      { source: "telegram", choice: action, digest, status, resolution: answer });
    return true;
  }

  close(): void {
    this.db.close();
  }

  private laneInboxReader() {
    return {
      get: <T>(sql: string, ...args: SQLInputValue[]) => this.get<T>(sql, ...args),
      all: <T>(sql: string, ...args: SQLInputValue[]) => this.all<T>(sql, ...args),
      run: (sql: string, ...args: SQLInputValue[]) => this.db.prepare(sql).run(...args),
      exec: (sql: string) => this.db.exec(sql),
    };
  }

  enqueueLaneInboxMessage(input: EnqueueLaneInboxInput): EnqueueLaneInboxResult {
    const nowIso = input.nowMs === undefined ? this.now() : new Date(input.nowMs).toISOString();
    if (isDelegatedWorkerThread(input.callerThread)) throw new PlatformForbiddenError("Delegated workers cannot send lane inbox messages");
    assertGroupMessageAllowed(evaluateStoreGroupMessagePolicy(this, {
      channel: "ostrom_message_send", sender: { env: input.callerEnvironment, thread: input.callerThread }, target: { laneSlug: input.to },
      kind: input.kind, reId: input.reId, eta: input.eta, allowCorrelatedChiefStatusEta: true,
      nowMs: input.nowMs ?? Date.parse(nowIso),
    }));
    return enqueueInboxRow(this.laneInboxReader(), input, nowIso);
  }

  enqueueSystemDecisionNotice(input: EnqueueSystemDecisionNoticeInput): EnqueueLaneInboxResult {
    const nowIso = input.nowMs === undefined ? this.now() : new Date(input.nowMs).toISOString();
    assertGroupMessageAllowed(evaluateStoreGroupMessagePolicy(this, {
      channel: "router_queue_send", systemOrigin: "owner_decision_outbox", sender: {}, target: { laneSlug: input.targetLaneSlug },
      kind: "decision", reId: input.reId, nowMs: input.nowMs ?? Date.parse(nowIso),
    }));
    return enqueueSystemNoticeRow(this.laneInboxReader(), input, nowIso);
  }

  ackLaneInboxMessage(id: string, callerEnvironment: string, callerThread: string): LaneInboxMessage {
    if (isDelegatedWorkerThread(callerThread)) throw new PlatformForbiddenError("Delegated workers cannot acknowledge lane inbox messages");
    const lane = this.db.prepare("SELECT id FROM lane WHERE status='active' AND owner_env_id=? AND owner_thread_id=?").get(callerEnvironment, callerThread) as { id: string } | undefined;
    if (!lane) throw new PlatformForbiddenError("Caller is not an enrolled lane owner");
    return ackInboxRow(this.laneInboxReader(), id, lane.id, this.now());
  }

  listLaneInboxMessages(filter: ListLaneInboxFilter): LaneInboxMessage[] {
    return listInboxRows(this.laneInboxReader(), filter);
  }

  pruneExpiredLaneInboxBodies(nowIso: string): number {
    return pruneInboxBodies(this.laneInboxReader(), nowIso);
  }

  leaseNextLaneInboxMessage(input: LeaseLaneInboxInput): LaneInboxMessage | null { return leaseInboxRow(this.laneInboxReader(), input); }
  recordLaneInboxQueuedReceipt(input: LaneInboxLeaseKey): void {
    recordInboxReceipt(this.laneInboxReader(), input, this.now());
  }
  releaseLaneInboxLease(input: LaneInboxLeaseKey): void {
    releaseInboxLease(this.laneInboxReader(), input, this.now());
  }

  recordCapabilityWriteAudit(input: RecordCapabilityWriteAuditInput): CapabilityWriteAuditEntry {
    return this.write<CapabilityWriteAuditEntry>(`INSERT INTO capability_write_audit
      (occurred_at, capability_id, capability_name, interface, actor, target_id, outcome, error_code,
       identity_status, identity_key_id, identity_lane_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${capabilityWriteAuditColumns}`,
    this.now(), input.capabilityId, input.capabilityName, input.interface, input.actor,
    input.targetId ?? null, input.outcome, input.errorCode ?? null, input.identityStatus ?? null,
    input.identityKeyId && identityKeyIdPattern.test(input.identityKeyId) ? input.identityKeyId : null,
    input.identityLaneId ?? null);
  }

  listCapabilityWriteAudit(filter: Partial<Pick<CapabilityWriteAuditEntry,
    "capabilityId" | "interface" | "actor" | "outcome">> & { limit?: number } = {}): CapabilityWriteAuditEntry[] {
    return this.all<CapabilityWriteAuditEntry>(`SELECT ${capabilityWriteAuditColumns} FROM capability_write_audit
      WHERE capability_id = coalesce(?, capability_id) AND interface = coalesce(?, interface)
        AND actor = coalesce(?, actor) AND outcome = coalesce(?, outcome)
      ORDER BY occurred_at DESC, id DESC LIMIT ?`,
    filter.capabilityId ?? null, filter.interface ?? null, filter.actor ?? null, filter.outcome ?? null, filter.limit ?? -1);
  }

  registerIdentityKey({ lane, keyId, publicKeySpkiB64, agentId }: {
    lane: string; keyId: string; publicKeySpkiB64: string; agentId?: string;
  }): AgentIdentityKey {
    nonEmpty(lane, "lane");
    optionalText(agentId, "agentId");
    if (!isRegisteredIdentityKey(keyId, publicKeySpkiB64)) {
      throw new PlatformValidationError("expected an Ed25519 SPKI public key and its matching SHA-256 key ID");
    }
    return this.transaction(() => {
      const entry = this.getLaneBySlug(lane);
      if (entry === null) throw new PlatformNotFoundError("lane not found");
      if (this.getIdentityKey(keyId) !== null) throw new PlatformConflictError("identity key already registered");
      return this.write<AgentIdentityKey>(`INSERT INTO agent_identity_key
        (key_id, lane_id, agent_id, public_key_spki_b64, status, created_at)
        VALUES (?, ?, ?, ?, 'active', ?) RETURNING ${identityKeyColumns}`,
      keyId, entry.id, agentId ?? null, publicKeySpkiB64, this.now().slice(0, 19) + "Z");
    });
  }

  revokeIdentityKey(keyId: string): AgentIdentityKey {
    return this.transaction(() => {
      const key = this.getIdentityKey(keyId);
      if (key === null) throw new PlatformNotFoundError("identity key not found");
      if (key.status === "revoked") throw new PlatformConflictError("identity key already revoked");
      return this.write<AgentIdentityKey>(`UPDATE agent_identity_key SET status = 'revoked', revoked_at = ?
        WHERE key_id = ? RETURNING ${identityKeyColumns}`, this.now().slice(0, 19) + "Z", keyId);
    });
  }

  getIdentityKey(keyId: string): AgentIdentityKey | null {
    return this.get<AgentIdentityKey>(`SELECT ${identityKeyColumns} FROM agent_identity_key WHERE key_id = ?`, keyId);
  }

  listIdentityKeys(lane: string | null, status: string | null): AgentIdentityKey[] {
    if (status !== null && status !== "active" && status !== "revoked") {
      throw new PlatformValidationError("status must be active or revoked");
    }
    return this.all<AgentIdentityKey>(`SELECT ${identityKeyColumns} FROM agent_identity_key
      WHERE (? IS NULL OR lane_id = (SELECT id FROM lane WHERE slug = ?))
        AND (? IS NULL OR status = ?) ORDER BY created_at DESC, key_id`, lane, lane, status, status);
  }

  readIdentityShadow(audience: string, nowMs: number) {
    const now = new Date(nowMs).toISOString();
    const window = (windowHours: number) => {
      const since = new Date(nowMs - windowHours * 3_600_000).toISOString();
      const rows = this.all<{ status: IdentityShadowStatus; count: number }>(`SELECT identity_status AS status, count(*) AS count
        FROM capability_write_audit WHERE occurred_at BETWEEN ? AND ? AND identity_status IS NOT NULL GROUP BY identity_status`,
      since, now);
      const counts = new Map(rows.map(({ status, count }) => [status, count]));
      const byStatus = Object.fromEntries(identityShadowStatuses.map((status) => [status, counts.get(status) ?? 0]));
      return {
        windowHours, eligibleWrites: rows.reduce((total, { count }) => total + count, 0),
        verifiedCount: counts.get("verified") ?? 0, unsignedCount: counts.get("unsigned") ?? 0, byStatus,
      };
    };
    return {
      schema: "ostrom.identity-shadow/v1",
      asOf: now.slice(0, 19) + "Z",
      audience,
      custodyNote: "In shared-user shadow mode, verified means signed by a key registered to the lane held on that host, not proof of isolated per-lane custody.",
      windows: { "24h": window(24), "7d": window(168) },
    };
  }

  private now(): string {
    return new Date(this.clock().valueOf()).toISOString();
  }

  // Every query lists its columns explicitly. Copy SQLite's null-prototype rows at this boundary.
  private get<T>(sql: string, ...args: SQLInputValue[]): T | null {
    const row = this.db.prepare(sql).get(...args);
    return row === undefined ? null : { ...row } as unknown as T;
  }

  private all<T>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...args).map((row) => ({ ...row }) as unknown as T);
  }

  private write<T>(sql: string, ...args: SQLInputValue[]): T {
    const row = this.get<T>(sql, ...args);
    if (row === null) throw new Error("platform write returned no row");
    return row;
  }

  private transaction<T>(operation: () => T, mode: "read" | "write" = "write"): T {
    // Nested store operations share the outer transaction and its rollback.
    if (this.db.isTransaction) return operation();
    this.db.exec(mode === "read" ? "BEGIN" : "BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  createPendingHostPairing(input: CreatePendingHostPairingInput): OrchestratorHost {
    const id = input.id ?? newId("host");
    nonEmpty(id, "id");
    choice(input.connectorKind, orchestratorKinds, "connectorKind");
    nonEmpty(input.hostLabel, "hostLabel");
    nonEmpty(input.endpointUrl, "endpointUrl");
    if (!isVerifiedOwnerActor(input.createdBy)) {
      const error = new M4WritePolicyError("owner_identity_required", "a verified owner email is required");
      this.recordOperatorDenial(error, "pair_start", input.createdBy, input.connectorKind, id, input.clientRequestId);
      throw error;
    }
    optionalText(input.externalEnvironmentId, "externalEnvironmentId");
    const endpointUrl = validateHostEndpoint(input.endpointUrl);
    return this.transaction(() => {
      const now = this.now();
      const actor = input.createdBy.email;
      const row = this.write<OrchestratorHostRow>(`INSERT INTO orchestrator_host_pairing
        (id, connector_kind, host_label, endpoint_url, external_environment_id, status, created_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?) RETURNING ${orchestratorHostColumns}`,
      id, input.connectorKind, input.hostLabel.trim(), endpointUrl, input.externalEnvironmentId ?? null, actor, now, now);
      this.recordOperatorSuccess({ actor, connectorKind: row.connectorKind, hostId: id,
        action: "pair_start", clientRequestId: input.clientRequestId ?? null });
      return orchestratorHostFromRow(row, Date.parse(now));
    });
  }

  recordOperatorDenial(
    error: M4WritePolicyError, action: OperatorAuditAction, actor: unknown, connectorKind: OrchestratorKind | null,
    hostId: unknown, clientRequestId: unknown, targetSessionId?: unknown, decisionId?: string,
  ): void {
    this.recordOperatorAudit({
      actor: isVerifiedOwnerActor(actor) ? actor.email : "unverified", connectorKind,
      hostId: typeof hostId === "string" ? hostId : null,
      targetSessionId: typeof targetSessionId === "string" ? targetSessionId.trim() || null : null,
      clientRequestId: sanitizeClientRequestId(clientRequestId),
      action, reason: error.code, outcome: "denied",
      detail: { policyDenial: error.code, ...(decisionId === undefined ? {} : { decisionId }) },
    });
  }

  private withHostWritePolicy<T>(
    input: HostOperatorInput, action: OperatorAction, operation: (host: OrchestratorHost, now: string, nowMs: number) => T,
    targetSessionId?: string | null, mode: "read" | "write" = "write",
  ): T {
    let connectorKind: OrchestratorKind | null = null;
    try {
      return this.transaction(() => {
        const row = typeof input.hostId === "string"
          ? this.get<OrchestratorHostRow>(`SELECT ${orchestratorHostColumns} FROM orchestrator_host_pairing WHERE id = ?`, input.hostId)
          : null;
        connectorKind = row?.connectorKind ?? null;
        assertVerifiedOwnerActor(input.actor);
        if (row === null) throw new M4WritePolicyError("host_not_found", "orchestrator host not found");
        const now = this.now();
        const nowMs = Date.parse(now);
        return operation(orchestratorHostFromRow(row, nowMs), now, nowMs);
      }, mode);
    } catch (error) {
      // Record denials after rollback so rejected operations leave an audit row.
      if (error instanceof M4WritePolicyError) {
        this.recordOperatorDenial(error, action, input.actor, connectorKind, input.hostId, input.clientRequestId, targetSessionId);
      }
      throw error;
    }
  }

  enforceWritePolicy(
    input: EnforceWritePolicyInput, policyConfig: ServerWritePolicyConfig,
  ): ReturnType<typeof resolveSendDeliveryMode> | null {
    if (input.action === "pair_start") {
      try {
        assertWritePolicyConfigured(policyConfig);
        assertVerifiedOwnerActor(input.actor);
        validateConfirmation("pair_start", input);
      } catch (error) {
        if (error instanceof M4WritePolicyError) {
          this.recordOperatorDenial(error, input.action, input.actor, "t3", input.hostId, input.clientRequestId);
        }
        throw error;
      }
      return null;
    }
    const { action } = input;
    const sessionId = "session" in input ? input.session.sessionId : input.sessionId;
    return this.withHostWritePolicy(input, action, (host, _now, nowMs) => {
      assertWritePolicyConfigured(policyConfig);
      switch (action) {
        case "pair_approve":
          validateConfirmation(action, input);
          if (host.status !== "pending") throw new M4WritePolicyError("host_not_pending", "only pending host pairings can be approved");
          return null;
        case "full_access_enable":
        case "full_access_revoke":
          validateConfirmation(action, input);
          assertHostAccessForAction(host, "approval-required", action, nowMs);
          return null;
        case "unlink": {
          // A remote unlink can end the linked environment's MCP session (endedThere).
          const chiefEnvironment = policyConfig.chiefPmEnvironmentId;
          if (chiefEnvironment !== null && (host.id.toLowerCase() === chiefEnvironment
            || host.externalEnvironmentId?.trim().toLowerCase() === chiefEnvironment)) {
            throw new M4WritePolicyError("chief_pm_protected", "the Chief PM environment cannot be unlinked");
          }
          if (chiefEnvironment === null && host.externalEnvironmentId !== null) {
            throw new M4WritePolicyError("policy_unconfigured", "configure the Chief PM environment before unlinking a linked environment");
          }
          validateConfirmation(action, input);
          return null;
        }
        default:
          assertWriteTargetAllowed(action, { sessionId }, policyConfig);
          assertHostAccessForAction(host, input.targetRuntimeCeiling, action, nowMs);
          validateConfirmation(action, input);
          return "session" in input ? resolveSendDeliveryMode(input.session, input.requestedMode) : null;
      }
    }, sessionId, "read");
  }

  approveHostPairing(input: ApproveHostPairingInput): OrchestratorHost {
    return this.withHostWritePolicy(input, "pair_approve", (host, now, nowMs) => {
      validateConfirmation("pair_approve", input);
      if (typeof input.tokenSecretRef !== "string" || !input.tokenSecretRef.trim()) {
        throw new M4WritePolicyError("invalid_pairing_secret_ref", "tokenSecretRef must be non-empty text");
      }
      const expiresAt = validatePairingTokenExpiry(input.tokenExpiresAt, nowMs);
      if (host.status !== "pending") {
        throw new M4WritePolicyError("host_not_pending", "only pending host pairings can be approved");
      }
      const row = this.write<OrchestratorHostRow>(`UPDATE orchestrator_host_pairing
        SET status = 'reachable', token_secret_ref = ?, token_expires_at = ?, updated_at = ? WHERE id = ?
        RETURNING ${orchestratorHostColumns}`, input.tokenSecretRef, expiresAt, now, host.id);
      this.recordOperatorSuccess({ actor: input.actor.email, connectorKind: host.connectorKind, hostId: host.id,
        action: "pair_approve", clientRequestId: input.clientRequestId ?? null });
      return orchestratorHostFromRow(row, nowMs);
    });
  }

  setHostFullAccessOptIn(input: SetHostFullAccessOptInInput): OrchestratorHost {
    const action = input.enabled === true ? "full_access_enable" : "full_access_revoke";
    return this.withHostWritePolicy(input, action, (host, now, nowMs) => {
      if (typeof input.enabled !== "boolean") {
        throw new M4WritePolicyError("invalid_full_access_opt_in", "enabled must be boolean");
      }
      if (input.enabled) {
        validateConfirmation("full_access_enable", input);
        assertHostAccessForAction(host, "approval-required", action, nowMs);
      } else {
        if (host.status === "pending") throw new M4WritePolicyError("host_not_reachable", "pairing approval is required");
        if (host.status === "unlinked") throw new M4WritePolicyError("host_unlinked", "cannot revoke opt-in on an unlinked host");
      }
      const expiresAt = input.credential === undefined ? null : validatePairingTokenExpiry(input.credential.tokenExpiresAt, nowMs);
      // Preserve a stricter ceiling when revoking an opt-in that is already off.
      const ceiling = input.enabled ? "full-access" : host.accessCeiling === "read-only" ? "read-only" : "approval-required";
      const row = this.write<OrchestratorHostRow>(`UPDATE orchestrator_host_pairing SET access_ceiling = ?,
        full_access_opt_in = ?, full_access_approved_by = ?, full_access_approved_at = ?,
        token_secret_ref = coalesce(?, token_secret_ref), token_expires_at = coalesce(?, token_expires_at), updated_at = ? WHERE id = ?
        RETURNING ${orchestratorHostColumns}`,
      ceiling, input.enabled ? 1 : 0, input.enabled ? input.actor.email : null, input.enabled ? now : null, input.credential?.tokenSecretRef ?? null, expiresAt, now, host.id);
      this.recordOperatorSuccess({ actor: input.actor.email, connectorKind: host.connectorKind, hostId: host.id,
        action, clientRequestId: input.clientRequestId ?? null });
      return orchestratorHostFromRow(row, nowMs);
    });
  }

  unlinkHostPairing(input: UnlinkHostPairingInput): OrchestratorHost {
    return this.withHostWritePolicy(input, "unlink", (host, now, nowMs) => {
      validateConfirmation("unlink", input);
      if (host.status === "unlinked") return host;
      const row = this.write<OrchestratorHostRow>(`UPDATE orchestrator_host_pairing SET status = 'unlinked',
        token_secret_ref = NULL, token_expires_at = NULL, connector_token_hash = NULL,
        access_ceiling = CASE WHEN access_ceiling = 'full-access' THEN 'approval-required' ELSE access_ceiling END,
        full_access_opt_in = 0, full_access_approved_by = NULL, full_access_approved_at = NULL, updated_at = ?
        WHERE id = ? RETURNING ${orchestratorHostColumns}`, now, host.id);
      this.recordOperatorSuccess({ actor: input.actor.email, connectorKind: host.connectorKind, hostId: host.id,
        action: "unlink", reason: input.reason ?? null, clientRequestId: input.clientRequestId ?? null });
      return orchestratorHostFromRow(row, nowMs);
    });
  }

  getOrchestratorHost(id: string): OrchestratorHost | null {
    const row = this.get<OrchestratorHostRow>(`SELECT ${orchestratorHostColumns} FROM orchestrator_host_pairing WHERE id = ?`, id);
    return row === null ? null : orchestratorHostFromRow(row, Date.parse(this.now()));
  }

  getOrchestratorHostBinding(id: string, includeInactive = false) {
    return this.get<Pick<OrchestratorHost, "endpointUrl" | "externalEnvironmentId" | "accessCeiling"> & { tokenSecretRef: string }>(
      `SELECT endpoint_url AS endpointUrl, external_environment_id AS externalEnvironmentId, access_ceiling AS accessCeiling,
        token_secret_ref AS tokenSecretRef FROM orchestrator_host_pairing WHERE id = ? AND connector_kind = 't3'
        AND transport = 'inbound_oauth' AND token_secret_ref IS NOT NULL
        AND (? = 1 OR (status = 'reachable' AND token_expires_at > ?))`,
      id, Number(includeInactive), this.now());
  }

  listOrchestratorHosts(nowMs = Date.parse(this.now())): OrchestratorHost[] {
    return this.all<OrchestratorHostRow>(`SELECT ${orchestratorHostColumns} FROM orchestrator_host_pairing
      ORDER BY host_label, id`).map((row) => orchestratorHostFromRow(row, nowMs));
  }

  getM4ControlSettings(): M4ControlSettings {
    return readM4ControlSettings(<T>(sql: string, ...args: SQLInputValue[]) => this.get<T>(sql, ...args));
  }

  updateM4CredentialTtlDays({ credentialTtlDays, updatedBy, now = this.now(), clientRequestId }: {
    credentialTtlDays: unknown; updatedBy: VerifiedOwnerActor; now?: string; clientRequestId?: string | null;
  }): M4ControlSettings {
    assertVerifiedOwnerActor(updatedBy);
    number(credentialTtlDays, "credentialTtlDays", { integer: true, min: CONNECTOR_MIN_TTL_DAYS, max: CONNECTOR_MAX_TTL_DAYS });
    return this.transaction(() => {
      const settings = updateM4CredentialTtlSettings(<T>(sql: string, ...args: SQLInputValue[]) => this.write<T>(sql, ...args),
        credentialTtlDays, updatedBy.email, now);
      capOutboundConnectorTokenExpiry(this.db, credentialTtlDays, now);
      this.recordOperatorSuccess({ actor: updatedBy.email, action: "credential_ttl_update", connectorKind: null,
        clientRequestId: clientRequestId ?? null });
      return settings;
    });
  }

  createConnectorPairing(input: Pick<ConnectorPairingRow, "id" | "userCode" | "hostLabel" | "connectorKind" |
    "publicKeySpki" | "keyFingerprint" | "expiresAt" | "createdAt"> & { deviceCodeHash: string; detectedTools: string[] }): boolean {
    return this.transaction(() => {
      // Expire undelivered credentials before removing their pairing records.
      this.db.prepare(`UPDATE orchestrator_host_pairing SET status = 'expired',
        token_expires_at = min(token_expires_at, ?), updated_at = ?
        WHERE status = 'pending' AND EXISTS (
          SELECT 1 FROM connector_pairing_request AS pairing
          WHERE pairing.status = 'approved' AND pairing.expires_at <= ?
            AND pairing.host_id = orchestrator_host_pairing.id
            AND pairing.approved_at = orchestrator_host_pairing.connector_token_issued_at
        )`).run(input.createdAt, input.createdAt, input.createdAt);
      this.db.prepare("DELETE FROM connector_pairing_request WHERE expires_at <= ?").run(input.createdAt);
      const result = this.db.prepare(`INSERT INTO connector_pairing_request
        (id, device_code_hash, user_code, host_label, connector_kind, detected_tools_json, public_key_spki,
          key_fingerprint, status, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?) ON CONFLICT(user_code) DO NOTHING`)
        .run(input.id, input.deviceCodeHash, input.userCode, input.hostLabel, input.connectorKind,
          JSON.stringify(input.detectedTools), input.publicKeySpki, input.keyFingerprint, input.expiresAt, input.createdAt);
      return Number(result.changes) === 1;
    });
  }

  getConnectorPairingByDeviceHash(hash: string): ConnectorPairingRow | null {
    return this.get<ConnectorPairingRow>(`SELECT ${connectorPairingColumns} FROM connector_pairing_request WHERE device_code_hash = ?`, hash);
  }

  listPendingConnectorPairings(now = this.now()) {
    return this.all<ConnectorPairingRow>(`SELECT ${connectorPairingColumns} FROM connector_pairing_request
      WHERE status = 'pending' AND expires_at > ? ORDER BY created_at, id`, now)
      .map(({ id, userCode, hostLabel, connectorKind, detectedToolsJson, keyFingerprint, status, expiresAt, createdAt }) => ({
        id, userCode, hostLabel, connectorKind, detectedTools: JSON.parse(detectedToolsJson) as string[],
        keyFingerprint, status, expiresAt, createdAt,
      }));
  }

  private pendingConnectorPairing(userCode: string, now: string): ConnectorPairingRow {
    const pairing = this.get<ConnectorPairingRow>(`SELECT ${connectorPairingColumns} FROM connector_pairing_request
      WHERE user_code = ? AND status = 'pending' AND expires_at > ?`, userCode, now);
    if (pairing === null) throw new PlatformNotFoundError("pending connector pairing not found");
    return pairing;
  }

  approveConnectorPairing(input: {
    userCode: string; hostId: string | null; tokenHash: string; actor: VerifiedOwnerActor;
    now: string; clientRequestId: string | null;
  }) {
    assertVerifiedOwnerActor(input.actor);
    return this.transaction(() => {
      const pairing = this.pendingConnectorPairing(input.userCode, input.now);
      const hostId = input.hostId ?? newId("host");
      const expiresAt = new Date(Date.parse(input.now) + this.getM4ControlSettings().credentialTtlDays * CONNECTOR_DAY_MS).toISOString();
      const credential = [pairing.publicKeySpki, pairing.keyFingerprint, input.tokenHash, input.now, expiresAt];
      if (input.hostId === null) {
        this.db.prepare(`INSERT INTO orchestrator_host_pairing (id, connector_kind, host_label, endpoint_url, status, transport,
          connector_public_key_spki, connector_key_fingerprint, connector_token_hash, connector_token_issued_at,
          token_expires_at, created_by, created_at, updated_at)
          VALUES (?, ?, ?, '', 'pending', 'outbound_connector', ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(hostId, pairing.connectorKind, pairing.hostLabel, ...credential, input.actor.email, input.now, input.now);
      } else {
        const changed = this.db.prepare(`UPDATE orchestrator_host_pairing SET host_label = ?, status = 'pending',
          connector_public_key_spki = ?, connector_key_fingerprint = ?, connector_token_hash = ?,
          connector_token_issued_at = ?, token_expires_at = ?, connector_last_seen_at = NULL, updated_at = ?
          WHERE id = ? AND transport = 'outbound_connector' AND connector_kind = ?
          AND (status = 'unlinked' OR token_expires_at <= ?)`)
          .run(pairing.hostLabel, ...credential, input.now, hostId, pairing.connectorKind, input.now);
        if (Number(changed.changes) !== 1) {
          throw new PlatformValidationError("host must be an expired or unlinked outbound connector of the same kind");
        }
      }
      this.db.prepare(`UPDATE connector_pairing_request SET status = 'approved', host_id = ?, approved_by = ?, approved_at = ?
        WHERE id = ?`).run(hostId, input.actor.email, input.now, pairing.id);
      this.recordOperatorSuccess({ actor: input.actor.email, action: "connector_pair_approve", hostId,
        connectorKind: pairing.connectorKind, clientRequestId: input.clientRequestId });
      return { requestId: pairing.id, requestExpiresAt: pairing.expiresAt, hostId, expiresAt };
    });
  }

  denyConnectorPairing(input: { userCode: string; actor: VerifiedOwnerActor; now: string; clientRequestId: string | null }): void {
    assertVerifiedOwnerActor(input.actor);
    this.transaction(() => {
      const pairing = this.pendingConnectorPairing(input.userCode, input.now);
      this.db.prepare("UPDATE connector_pairing_request SET status = 'denied' WHERE id = ?").run(pairing.id);
      this.recordOperatorSuccess({ actor: input.actor.email, action: "connector_pair_deny",
        connectorKind: pairing.connectorKind, clientRequestId: input.clientRequestId });
    });
  }

  finishConnectorPairing(id: string, status: "expired" | "consumed", now: string): boolean {
    return this.transaction(() => {
      const pairing = this.get<{ hostId: string | null; approvedAt: string | null }>(
        `UPDATE connector_pairing_request SET status = ? WHERE id = ?
          AND (status = 'approved' OR (status = 'pending' AND ? = 'expired'))
          RETURNING host_id AS hostId, approved_at AS approvedAt`, status, id, status);
      if (!pairing) return false;
      if (status === "expired" && pairing.hostId !== null) {
        // An undelivered credential should never prevent a fresh owner approval.
        this.db.prepare(`UPDATE orchestrator_host_pairing SET status = 'expired',
          token_expires_at = min(token_expires_at, ?), updated_at = ?
          WHERE id = ? AND status = 'pending' AND connector_token_issued_at = ?`)
          .run(now, now, pairing.hostId, pairing.approvedAt);
      }
      return true;
    });
  }

  getConnectorCredential(hostId: string) {
    return this.get<{ status: OrchestratorHost["status"]; expiresAt: string | null; tokenHash: string | null; publicKeySpki: string | null }>(
      `SELECT status, token_expires_at AS expiresAt, connector_token_hash AS tokenHash,
        connector_public_key_spki AS publicKeySpki FROM orchestrator_host_pairing WHERE id = ? AND transport = 'outbound_connector'`, hostId);
  }

  touchConnectorHost(hostId: string, now: string, connected: boolean): void {
    this.db.prepare(`UPDATE orchestrator_host_pairing SET connector_last_seen_at = ?, updated_at = ?,
      status = CASE WHEN ? THEN 'reachable' ELSE status END
      WHERE id = ? AND transport = 'outbound_connector' AND status <> 'unlinked' AND token_expires_at > ?`)
      .run(now, now, Number(connected), hostId, now);
  }

  recordOperatorSuccess(input: Omit<RecordOperatorAuditInput, "outcome">): void {
    try {
      this.recordOperatorAudit({ ...input, outcome: "succeeded" });
    } catch (error) {
      throw new M4AuditWriteError(error);
    }
  }

  recordOperatorAudit(input: RecordOperatorAuditInput): OperatorAuditEntry {
    nonEmpty(input.actor, "actor");
    if (input.connectorKind !== null) choice(input.connectorKind, orchestratorKinds, "connectorKind");
    choice(input.action, operatorAuditActions, "action");
    choice(input.outcome, operatorAuditOutcomes, "outcome");
    if (input.deliveryMode != null) choice(input.deliveryMode, sendDeliveryModes, "deliveryMode");
    optionalText(input.hostId, "hostId");
    optionalText(input.targetSessionId, "targetSessionId");
    optionalText(input.clientRequestId, "clientRequestId");
    optionalText(input.reason, "reason");
    const reason = input.reason?.trim() || null;
    if (reason !== null && reason.length > 500) throw new PlatformValidationError("reason must be at most 500 characters");
    // Persist only known audit metadata. Connector responses and credentials are never audit detail.
    const detail: OperatorAuditDetail = {};
    if (input.detail?.channel === "hayek") detail.channel = "hayek";
    if (input.detail?.decisionId !== undefined) {
      pathIdentifier(input.detail.decisionId, "decision ID");
      detail.decisionId = input.detail.decisionId;
    }
    if (input.detail?.deliveryId !== undefined) {
      pathIdentifier(input.detail.deliveryId, "delivery ID");
      detail.deliveryId = input.detail.deliveryId;
    }
    if (input.detail?.replyId !== undefined) {
      pathIdentifier(input.detail.replyId, "reply ID");
      detail.replyId = input.detail.replyId;
    }
    if (positiveId(input.detail?.updateId)) detail.updateId = input.detail.updateId;
    if (typeof input.detail?.forcedQueue === "boolean") detail.forcedQueue = input.detail.forcedQueue;
    if (input.detail?.guardReason === pendingQuestionGuard) detail.guardReason = pendingQuestionGuard;
    if (input.detail?.policyDenial && policyErrorCodes.includes(input.detail.policyDenial)) {
      detail.policyDenial = input.detail.policyDenial;
    }
    const row = this.write<OperatorAuditRow>(`INSERT INTO operator_audit_log
      (occurred_at, actor, connector_kind, host_id, target_session_id, action, delivery_mode, reason, client_request_id,
      outcome, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${operatorAuditColumns}`,
    this.now(), input.actor.trim(), input.connectorKind, input.hostId ?? null, input.targetSessionId ?? null,
    input.action, input.deliveryMode ?? null, reason, input.clientRequestId ?? null, input.outcome, JSON.stringify(detail));
    return operatorAuditFromRow(row);
  }

  listOperatorAudit({ limit = 50, action, hostId }: OperatorAuditFilter = {}): OperatorAuditEntry[] {
    number(limit, "limit", { integer: true, min: 1, max: 200 });
    if (action !== undefined) nonEmpty(action, "action");
    if (hostId !== undefined) nonEmpty(hostId, "hostId");
    const filters: string[] = [];
    const values: SQLInputValue[] = [];
    if (action !== undefined) {
      filters.push("action = ?");
      values.push(action);
    }
    if (hostId !== undefined) {
      filters.push("host_id = ?");
      values.push(hostId);
    }
    const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
    return this.all<OperatorAuditRow>(`SELECT ${operatorAuditColumns} FROM operator_audit_log
      ${where} ORDER BY occurred_at DESC, id DESC LIMIT ?`, ...values, limit).map(operatorAuditFromRow);
  }

  recordControlModelAdvisories(records: readonly ControlModelAdvisoryRecord[]): void {
    this.transaction(() => {
      const insert = this.db.prepare(`INSERT INTO control_model_advisories (
        id, evaluated_at, window_key, rule_id, lever, action, bypass_confirmation, deadband_pct,
        confirmation_windows, windows_confirmed, recommendation, missing_inputs_json, evidence_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const item of records) {
        insert.run(item.id, item.evaluatedAt, item.windowKey, item.ruleId, item.lever, item.action,
          Number(item.bypassConfirmation), item.deadbandPct, item.confirmationWindows, item.windowsConfirmed,
          item.recommendation, JSON.stringify(item.missingInputs), JSON.stringify(item.evidence));
      }
    });
  }

  listControlModelAdvisories({ ruleId, limit = 20 }: { ruleId?: RuleId | undefined; limit?: number | undefined } = {}):
    ControlModelAdvisoryRecord[] {
    number(limit, "limit", { integer: true, min: 1, max: 200 });
    const order = "ORDER BY evaluated_at DESC, rowid DESC LIMIT ?";
    const rows = ruleId === undefined
      ? this.all<AdvisoryRow>(`SELECT ${advisoryColumns} FROM control_model_advisories ${order}`, limit)
      : this.all<AdvisoryRow>(`SELECT ${advisoryColumns} FROM control_model_advisories WHERE rule_id = ? ${order}`, ruleId, limit);
    return rows.map(advisoryFromRow);
  }

  latestControlModelAdvisories(window?: { from: string; to: string }): Map<RuleId, ControlModelAdvisoryRecord> {
    const latest = new Map<RuleId, ControlModelAdvisoryRecord>();
    const timeFilter = window === undefined ? "" : "AND evaluated_at >= ? AND evaluated_at < ?";
    const times = window === undefined ? [] : [window.from, window.to];
    for (const ruleId of controlModelRuleIds) {
      const row = this.get<AdvisoryRow>(`SELECT ${advisoryColumns} FROM control_model_advisories
        WHERE rule_id = ? ${timeFilter} ORDER BY evaluated_at DESC, rowid DESC LIMIT 1`, ruleId, ...times);
      if (row) latest.set(ruleId, advisoryFromRow(row));
    }
    return latest;
  }

  getControlModelAdvisoryStats(): ControlModelAdvisoryLogStats & { latestByRule: Map<RuleId, ControlModelAdvisoryRecord> } {
    const stats = this.write<ControlModelAdvisoryLogStats>(`SELECT count(*) AS totalCount,
      min(evaluated_at) AS firstEvaluatedAt, max(evaluated_at) AS latestEvaluatedAt FROM control_model_advisories`);
    return { ...stats, latestByRule: this.latestControlModelAdvisories() };
  }

  readOwnerActionSlo(now = new Date()): OwnerActionSloSummary {
    const targetPct = 99.5;
    const errorBudgetTotalPct = 0.5;
    const errorBudgetFraction = errorBudgetTotalPct / 100;
    const until = now.toISOString();
    const window = (days: number): OwnerActionSloWindow => {
      const since = new Date(now.getTime() - days * 86_400_000).toISOString();
      const operatorActions = this.write<OwnerActionSloWindow["operatorActions"]>(`SELECT
        count(*) FILTER (WHERE outcome = 'succeeded') AS succeeded,
        count(*) FILTER (WHERE outcome = 'failed') AS failed,
        count(*) FILTER (WHERE outcome = 'denied') AS denied
        FROM operator_audit_log WHERE occurred_at >= ? AND occurred_at <= ?`, since, until);
      const decisionDeliveries = decisionDeliverySloCounts({ write: this.write.bind(this) }, since, until);
      const good = operatorActions.succeeded + decisionDeliveries.delivered;
      const bad = operatorActions.failed + decisionDeliveries.failed;
      const total = good + bad;
      const burnRate = total === 0 ? 0 : (bad / total) / errorBudgetFraction;
      const errorBudgetRemainingPct = Math.max(0, 100 - burnRate * 100);
      return {
        operatorActions: { ...operatorActions }, decisionDeliveries: { ...decisionDeliveries }, good, bad, total,
        successRatePct: total === 0 ? null : (100 * good) / total,
        errorBudgetAllowedFailures: total * errorBudgetFraction,
        burnRate,
        errorBudgetConsumedPct: Math.min(100, burnRate * 100),
        errorBudgetRemainingPct,
        status: total === 0 ? "no_data" : errorBudgetRemainingPct <= 0 ? "exhausted" : burnRate >= 0.5 ? "burning" : "healthy",
      };
    };
    return { targetPct, errorBudgetTotalPct, window24h: window(1), window7d: window(7), window30d: window(30) };
  }

  recordAdoptionSnapshot(snapshot: AdoptionSnapshot, dailyTraffic: AdoptionDailyTraffic[]): void {
    if (snapshot === null || typeof snapshot !== "object" || Array.isArray(snapshot)) {
      throw new PlatformValidationError("expected snapshot object");
    }
    if (snapshot.archived !== undefined && typeof snapshot.archived !== "boolean") {
      throw new PlatformValidationError("invalid adoption archived: expected a boolean");
    }
    const archived = snapshot.archived ?? false;
    const capturedAt = validateAdoptionSnapshot(snapshot);
    if (!Array.isArray(dailyTraffic)) throw new PlatformValidationError("expected dailyTraffic array");
    const days = new Set<string>();
    for (const row of dailyTraffic) {
      if (row === null || typeof row !== "object" || !isAdoptionDay(row.day) || row.day > snapshot.snapshotDate
        || days.has(row.day) || ![row.views, row.uniqueVisitors, row.clones, row.uniqueCloners].every(isAdoptionCount)) {
        throw new PlatformValidationError("invalid or duplicate adoption daily traffic");
      }
      days.add(row.day);
    }
    const stored = {
      ...snapshot, capturedAt, archived: Number(archived), trafficWeekComplete: Number(snapshot.trafficWeekComplete),
      outsideWindowStart: isoTimestamp(snapshot.outsideWindowStart, "outsideWindowStart"),
      outsideWindowEnd: isoTimestamp(snapshot.outsideWindowEnd, "outsideWindowEnd"),
      topReferrers: JSON.stringify(snapshot.topReferrers.map(({ referrer, count, uniques }) => ({ referrer, count, uniques }))),
    };
    this.transaction(() => {
      this.db.prepare(adoptionUpsert).run(...adoptionFields.map(([field]) => stored[field]));
      const upsertDay = this.db.prepare(`INSERT INTO adoption_traffic_daily
        (product_slug, repository, day, views, unique_visitors, clones, unique_cloners, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (product_slug, day) DO UPDATE SET repository = excluded.repository,
          views = excluded.views, unique_visitors = excluded.unique_visitors,
          clones = excluded.clones, unique_cloners = excluded.unique_cloners, updated_at = excluded.updated_at
        WHERE excluded.updated_at >= adoption_traffic_daily.updated_at`);
      for (const { day, views, uniqueVisitors, clones, uniqueCloners } of dailyTraffic) {
        upsertDay.run(snapshot.slug, snapshot.repository, day, views, uniqueVisitors, clones, uniqueCloners, capturedAt);
      }
    });
  }

  recordPublishedPostSnapshots(profiles: unknown, posts: unknown): void {
    if (!Array.isArray(profiles) || !Array.isArray(posts)) {
      throw new PlatformValidationError("expected profiles and posts arrays");
    }
    const profileRows = Array.from(profiles, validateSocialProfile);
    const postRows = Array.from(posts, validatePostSnapshot);
    this.transaction(() => {
      const upsertProfile = this.db.prepare(`INSERT INTO adoption_social_profile
        (platform, actor, handle, label, snapshot_date, captured_at, followers_count, posts_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (platform, actor, snapshot_date) DO UPDATE SET
          handle = excluded.handle, label = excluded.label, captured_at = excluded.captured_at,
          followers_count = excluded.followers_count, posts_count = excluded.posts_count
        WHERE excluded.captured_at >= adoption_social_profile.captured_at`);
      for (const row of profileRows) {
        upsertProfile.run(row.platform, row.actor, row.handle, row.label, row.snapshotDate,
          row.capturedAt, row.followersCount, row.postsCount);
      }
      const upsertPost = this.db.prepare(`INSERT INTO adoption_post_snapshot
        (platform, uri, actor, handle, product_slug, label, post_text, published_at, snapshot_date, captured_at,
          like_count, repost_count, reply_count, quote_count, views_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (platform, uri, snapshot_date) DO UPDATE SET actor = excluded.actor, handle = excluded.handle,
          product_slug = excluded.product_slug, label = excluded.label, post_text = excluded.post_text,
          published_at = excluded.published_at, captured_at = excluded.captured_at, like_count = excluded.like_count,
          repost_count = excluded.repost_count, reply_count = excluded.reply_count, quote_count = excluded.quote_count,
          views_count = excluded.views_count
        WHERE excluded.captured_at >= adoption_post_snapshot.captured_at`);
      for (const row of postRows) {
        upsertPost.run(row.platform, row.uri, row.actor, row.handle, row.productSlug, row.label, row.postText,
          row.publishedAt, row.snapshotDate, row.capturedAt, row.likeCount, row.repostCount, row.replyCount, row.quoteCount, row.viewsCount);
      }
    });
  }

  recordPageViewSnapshots(rows: unknown): void {
    if (!Array.isArray(rows)) throw new PlatformValidationError("expected a pageViews array");
    const snapshots = Array.from(rows, validatePageViewSnapshot);
    this.transaction(() => {
      const upsert = this.db.prepare(`INSERT INTO adoption_page_view
        (platform, project_slug, project_name, request_path, snapshot_date, captured_at, window_day, window_7d_start,
          window_7d_end, pageviews_day, visitors_day, pageviews_7d, visitors_7d) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (platform, project_slug, request_path, snapshot_date) DO UPDATE SET
          project_name = excluded.project_name, captured_at = excluded.captured_at, window_day = excluded.window_day,
          window_7d_start = excluded.window_7d_start, window_7d_end = excluded.window_7d_end, pageviews_day = excluded.pageviews_day,
          visitors_day = excluded.visitors_day, pageviews_7d = excluded.pageviews_7d, visitors_7d = excluded.visitors_7d
        WHERE excluded.captured_at >= adoption_page_view.captured_at`);
      for (const row of snapshots) {
        upsert.run(row.platform, row.projectSlug, row.projectName, row.requestPath, row.snapshotDate, row.capturedAt,
          row.windowDay, row.window7dStart, row.window7dEnd, row.pageviewsDay, row.visitorsDay, row.pageviews7d, row.visitors7d);
      }
    });
  }

  recordPublicationEvents(events: readonly AdoptionPublicationEvent[], { feedCampaignId }: { feedCampaignId?: string } = {}): void {
    this.transaction(() => {
      const feedPrefix = "feed:";
      if ((feedCampaignId !== undefined && !feedCampaignId.startsWith(feedPrefix)) || events.some(({ campaignId }) =>
        feedCampaignId === undefined ? campaignId.startsWith(feedPrefix) : campaignId !== feedCampaignId)) {
        throw new PlatformValidationError("invalid campaign for publication replacement");
      }
      const upsert = this.db.prepare(`INSERT INTO adoption_publication_event
        (external_id, campaign_id, campaign_slug, post_id, post_slug, title, channel, lang, mode, status,
          target_url, posted_url, posted_at, captured_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (campaign_id, post_id, channel) DO UPDATE SET external_id = excluded.external_id,
          campaign_slug = excluded.campaign_slug, post_slug = excluded.post_slug, title = excluded.title,
          lang = excluded.lang, mode = excluded.mode, status = excluded.status, target_url = excluded.target_url,
          posted_url = excluded.posted_url, posted_at = excluded.posted_at, captured_at = excluded.captured_at`);
      for (const event of events) {
        for (const url of [event.targetUrl, event.postedUrl]) {
          if (url !== null && !isAdoptionPublicationUrl(url)) throw new PlatformValidationError("invalid publication URL");
        }
        upsert.run(event.externalId, event.campaignId, event.campaignSlug, event.postId, event.postSlug, event.title,
          event.channel, event.lang, event.mode, event.status, event.targetUrl, event.postedUrl, event.postedAt, event.capturedAt);
      }
      const scope = feedCampaignId === undefined ? "substr(campaign_id, 1, 5) <> ?" : "campaign_id = ?";
      this.db.prepare(`DELETE FROM adoption_publication_event WHERE ${scope} AND (campaign_id, post_id, channel) NOT IN (
        SELECT value ->> 0, value ->> 1, value ->> 2 FROM json_each(?))`)
        .run(feedCampaignId ?? feedPrefix, JSON.stringify(events.map(({ campaignId, postId, channel }) => [campaignId, postId, channel])));
    });
  }

  private readPageViews(): AdoptionPageViewSummary[] {
    return this.all<AdoptionPageViewSnapshot>(`SELECT ${pageViewColumns} FROM adoption_page_view
      JOIN (SELECT platform, project_slug, max(snapshot_date) AS snapshot_date FROM adoption_page_view
        GROUP BY platform, project_slug) USING (platform, project_slug, snapshot_date)
      ORDER BY pageviews_7d DESC NULLS LAST, project_slug, request_path`).map((latest) => {
      const { platform, projectSlug, requestPath, snapshotDate } = latest;
      const baseline = this.get<AdoptionPageViewSnapshot>(`SELECT ${pageViewColumns} FROM adoption_page_view
        WHERE platform = ? AND project_slug = ? AND request_path = ? AND snapshot_date BETWEEN ? AND ? ORDER BY snapshot_date DESC LIMIT 1`,
      platform, projectSlug, requestPath, offsetDay(snapshotDate, -10), offsetDay(snapshotDate, -7));
      if (baseline === null) return { latest, wow: null };
      const deltas = {} as Pick<AdoptionPageViewSnapshot, typeof adoptionPageViewDeltaFields[number]>;
      for (const field of adoptionPageViewDeltaFields) deltas[field] = countDelta(latest[field], baseline[field]);
      return { latest, wow: { baselineDate: baseline.snapshotDate, ...deltas } };
    });
  }

  private readPublishedPosts(): AdoptionSummary["publishedPosts"] {
    const profiles = this.all<AdoptionSocialProfileSnapshot>(`SELECT ${socialProfileColumns} FROM adoption_social_profile
      JOIN (SELECT platform, actor, max(snapshot_date) AS snapshot_date FROM adoption_social_profile GROUP BY platform, actor)
        USING (platform, actor, snapshot_date)
      ORDER BY actor`).map((latest) => {
      const { platform, actor, snapshotDate } = latest;
      const baseline = this.get<AdoptionSocialProfileSnapshot>(`SELECT ${socialProfileColumns} FROM adoption_social_profile
        WHERE platform = ? AND actor = ? AND snapshot_date BETWEEN ? AND ? ORDER BY snapshot_date DESC LIMIT 1`,
      platform, actor, offsetDay(snapshotDate, -10), offsetDay(snapshotDate, -7));
      return { latest, wow: baseline === null ? null : {
        baselineDate: baseline.snapshotDate, followersCount: countDelta(latest.followersCount, baseline.followersCount),
      } };
    });
    const posts = this.all<AdoptionPostSnapshot>(`SELECT ${postSnapshotColumns} FROM adoption_post_snapshot
      JOIN (SELECT platform, uri, max(snapshot_date) AS snapshot_date FROM adoption_post_snapshot GROUP BY platform, uri)
        USING (platform, uri, snapshot_date)
      ORDER BY published_at DESC, uri`).map((latest) => {
      const { platform, uri, snapshotDate } = latest;
      const baseline = this.get<AdoptionPostSnapshot>(`SELECT ${postSnapshotColumns} FROM adoption_post_snapshot
        WHERE platform = ? AND uri = ? AND snapshot_date BETWEEN ? AND ? ORDER BY snapshot_date DESC LIMIT 1`,
      platform, uri, offsetDay(snapshotDate, -10), offsetDay(snapshotDate, -7));
      const deltas = {} as Record<typeof adoptionPostDeltaFields[number], number | null>;
      if (baseline !== null) {
        for (const field of adoptionPostDeltaFields) deltas[field] = countDelta(latest[field], baseline[field]);
      }
      return { latest, wow: baseline === null ? null : { baselineDate: baseline.snapshotDate, ...deltas } };
    });
    return { profiles, posts };
  }

  // total_changes includes RETURNING statements and writes made through nested store helpers.
  readCacheVersion(): string {
    const row = this.get<{ local: number; external: number }>(
      "SELECT total_changes() AS local, data_version AS external FROM pragma_data_version")!;
    return `${row.local}/${row.external}`;
  }

  latestGoalUpdateAt(): string | null {
    return this.get<{ at: string | null }>("SELECT max(updated_at) AS at FROM goal")!.at;
  }

  readAdoptionFreshnessSnapshot(): (string | null)[] {
    // A backfilled older snapshot must not advance the current snapshot's freshness.
    const latest = (table: string, keys: string) => `SELECT max(s.captured_at) AS at FROM ${table} s
      JOIN (SELECT ${keys}, max(snapshot_date) AS snapshot_date FROM ${table} GROUP BY ${keys})
      USING (${keys}, snapshot_date)`;
    return this.all<{ at: string | null }>(`
      ${latest("adoption_snapshot", "product_slug")} UNION ALL
      ${latest("adoption_social_profile", "platform, actor")} UNION ALL
      ${latest("adoption_post_snapshot", "platform, uri")} UNION ALL
      ${latest("adoption_page_view", "platform, project_slug")} UNION ALL
      SELECT captured_at AS at FROM adoption_publication_event`).map(({ at }) => at);
  }

  readAdoptionSummary(nowIso = this.now()): AdoptionSummary {
    const observedAt = isoTimestamp(nowIso, "observedAt");
    return this.transaction(() => {
      const snapshots = this.all<AdoptionRow>(`SELECT ${adoptionSelect} FROM adoption_snapshot s
        JOIN (SELECT product_slug, max(snapshot_date) AS snapshot_date FROM adoption_snapshot GROUP BY product_slug) latest
          USING (product_slug, snapshot_date)
        ORDER BY s.product_slug`);
      const products = snapshots.map((row) => {
        const { slug, repository, snapshotDate } = row;
        const priorWeek = offsetDay(snapshotDate, -7);
        const baseline = this.get<AdoptionRow>(`SELECT ${adoptionSelect} FROM adoption_snapshot s
          WHERE product_slug = ? AND repository = ? COLLATE NOCASE AND snapshot_date BETWEEN ? AND ?
          ORDER BY snapshot_date DESC LIMIT 1`, slug, repository, offsetDay(snapshotDate, -10), priorWeek);
        const deltas = {} as Record<typeof adoptionDeltaFields[number], number | null>;
        if (baseline !== null) {
          const completeTrafficWeeks = row.trafficWeekComplete === 1 && baseline.trafficWeekComplete === 1;
          for (const key of adoptionDeltaFields) {
            const before = baseline[key];
            const after = row[key];
            const samePackage = !key.startsWith("npm") || row.npmPackage === baseline.npmPackage;
            const trafficMetric = key === "viewsWeek" || key === "uniqueVisitorsWeek" || key === "uniqueClonersWeek";
            const comparableTraffic = !trafficMetric || completeTrafficWeeks;
            deltas[key] = before === null || after === null || !samePackage || !comparableTraffic ? null : after - before;
          }
        }
        const wow = baseline === null ? null : { baselineDate: baseline.snapshotDate, ...deltas };

        const { historyDays = 0 } = this.get<{ historyDays: number }>(`SELECT count(*) AS historyDays
          FROM adoption_traffic_daily WHERE product_slug = ? AND repository = ? COLLATE NOCASE AND day <= ?`,
        slug, repository, snapshotDate) ?? {};
        const daily = this.all<Pick<AdoptionDailyTraffic, "day" | "views" | "clones">>(`SELECT day, views, clones
          FROM adoption_traffic_daily WHERE product_slug = ? AND repository = ? COLLATE NOCASE AND day >= ? AND day < ?
          ORDER BY day`, slug, repository, offsetDay(snapshotDate, -14), snapshotDate);
        const sum = (rows: typeof daily, field: "views" | "clones") => rows.reduce((total, day) => total + day[field], 0);
        // The range contains 14 complete UTC days, so 14 unique rows guarantee no gaps.
        const views7d = daily.length === 14 ? sum(daily.slice(7), "views") : null;
        const clones7d = daily.length === 14 ? sum(daily.slice(7), "clones") : null;
        return {
          latest: { ...adoptionFromRow(row), historyDays },
          wow, views7d, clones7d,
          views7dDelta: views7d === null ? null : views7d - sum(daily.slice(0, 7), "views"),
          clones7dDelta: clones7d === null ? null : clones7d - sum(daily.slice(0, 7), "clones"),
        };
      });
      const publications = this.all<AdoptionPublicationEvent>(`SELECT external_id AS externalId, campaign_id AS campaignId,
        campaign_slug AS campaignSlug, post_id AS postId, post_slug AS postSlug, title, channel, lang, mode, status,
        target_url AS targetUrl, posted_url AS postedUrl, posted_at AS postedAt, captured_at AS capturedAt
        FROM adoption_publication_event ORDER BY posted_at DESC, campaign_id, post_id, channel`);
      return { observedAt, products, publishedPosts: this.readPublishedPosts(), publications, pageViews: this.readPageViews() };
    }, "read");
  }

  readAdoptionDetail(kind: string | null, key: string | null): AdoptionDetail {
    if (key === null) throw new PlatformValidationError("adoption detail requires a key");
    if (kind === "product") {
      if (!isAdoptionSlug(key)) throw new PlatformValidationError("product key must be a slug");
      return this.transaction<AdoptionDetail>(() => {
        const latest = this.get<AdoptionRow>(`SELECT ${adoptionSelect} FROM adoption_snapshot s WHERE product_slug = ?
          ORDER BY snapshot_date DESC LIMIT 1`, key);
        if (latest === null) throw new PlatformNotFoundError("adoption product not found");
        const { repository, snapshotDate } = latest;
        const snapshots = this.all<AdoptionRow>(`SELECT ${adoptionSelect} FROM adoption_snapshot s
          WHERE product_slug = ? AND snapshot_date >= ? ORDER BY snapshot_date`, key, offsetDay(snapshotDate, -6));
        const dailyTraffic = this.all<AdoptionDailyTraffic>(`SELECT day, views, unique_visitors AS uniqueVisitors,
          clones, unique_cloners AS uniqueCloners FROM adoption_traffic_daily
          WHERE product_slug = ? AND repository = ? COLLATE NOCASE AND day >= ? AND day < ? ORDER BY day`,
        key, repository, offsetDay(snapshotDate, -7), snapshotDate);
        return { kind, key, snapshots: snapshots.map(adoptionFromRow), dailyTraffic };
      }, "read");
    }
    if (kind === "post") {
      if (!isBlueskyPostUri(key)) throw new PlatformValidationError("post key must be a Bluesky post URI");
      const snapshots = this.all<AdoptionPostSnapshot>(`SELECT ${postSnapshotColumns} FROM adoption_post_snapshot
        WHERE platform = 'bluesky' AND uri = ? AND snapshot_date >= date((
          SELECT max(snapshot_date) FROM adoption_post_snapshot WHERE platform = 'bluesky' AND uri = ?
        ), '-6 days') ORDER BY snapshot_date`, key, key);
      if (snapshots.length === 0) throw new PlatformNotFoundError("adoption post not found");
      return { kind, key, snapshots };
    }
    if (kind === "page") {
      const separator = key.indexOf(":");
      const project = key.slice(0, separator);
      const path = key.slice(separator + 1);
      if (separator < 0 || !isAdoptionSlug(project) || !isAdoptionRequestPath(path)) {
        throw new PlatformValidationError("page key must be projectSlug:/path");
      }
      const snapshots = this.all<AdoptionPageViewSnapshot>(`SELECT ${pageViewColumns} FROM adoption_page_view
        WHERE platform = 'vercel' AND project_slug = ? AND request_path = ? AND snapshot_date >= date((
          SELECT max(snapshot_date) FROM adoption_page_view WHERE platform = 'vercel' AND project_slug = ? AND request_path = ?
        ), '-6 days') ORDER BY snapshot_date`, project, path, project, path);
      if (snapshots.length === 0) throw new PlatformNotFoundError("adoption page not found");
      return { kind, key, snapshots };
    }
    throw new PlatformValidationError("kind must be product, post, or page");
  }

  private validateLane(id: string | null | undefined): void {
    if (id == null) return;
    nonEmpty(id, "laneId");
    if (this.getLaneById(id) === null) throw new PlatformValidationError(`unknown lane ${id}`);
  }

  private appendDecisionEvent(decisionId: string, kind: DecisionEvent["kind"], actor: string, detail: JsonValue, time: string): void {
    insertDecisionEvent(this.db, decisionId, kind, actor, detail, time, (value) => encode(value, "detail"));
  }

  createDecision(input: CreateDecisionInput): Decision {
    nonEmpty(input.title, "title");
    nonEmpty(input.recommendation, "recommendation");
    nonEmpty(input.requestedBy, "requestedBy");
    choice(input.authority, decisionAuthorities, "authority");
    choice(input.category, decisionCategories, "category");
    choice(input.urgency, decisionUrgencies, "urgency");
    const id = input.id === undefined ? newId("dec") : input.id;
    pathIdentifier(id, "decision ID");
    const expiresAt = input.expiresAt === undefined ? null : isoTimestamp(input.expiresAt, "expiresAt");
    const followUpGoalId = input.followUpGoalId ?? null;
    const time = this.now();
    return this.transaction(() => {
      this.validateLane(input.laneId);
      if (followUpGoalId !== null) {
        nonEmpty(followUpGoalId, "follow-up goal ID");
        if (this.get("SELECT 1 FROM goal WHERE id = ?", followUpGoalId) === null) {
          throw new PlatformValidationError(`unknown follow-up goal ${followUpGoalId}`);
        }
      }
      insertDecisionRow(this.db, () => [
        id, input.laneId ?? null, input.authority, input.category, input.urgency, input.title,
        encode(input.evidence ?? null, "evidence"), input.recommendation,
        encode(input.options === undefined ? [] : input.options, "options"), input.requestedBy, time, expiresAt,
      ]);
      if (followUpGoalId !== null) insertDecisionFollowUpGoal(this.db, id, followUpGoalId, time);
      this.appendDecisionEvent(id, "created", input.requestedBy, null, time);
      return this.getDecision(id)!;
    });
  }

  getHayekDeepRequest(requestId: string) {
    const decision = this.getDecision(hayekDeepRequestDecisionId(requestId));
    if (decision === null) return null;
    const { evidence } = decision;
    if (typeof evidence !== "object" || evidence === null || Array.isArray(evidence) ||
        evidence.kind !== "hayek_deep_request" || evidence.request_id !== requestId) return null;
    return { decision, evidence };
  }

  createHayekDeepRequest(input: Record<string, unknown>, serviceTokenCommonName: string) {
    const { request_id, workspace, caller_hash, request_text, untrusted_user_input, untrusted_input, created_at } = input;
    if (typeof request_id !== "string" || !hayekDeepRequestIdPattern.test(request_id)) {
      throw new PlatformValidationError("invalid request_id");
    }
    if (typeof workspace !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(workspace)) {
      throw new PlatformValidationError("invalid workspace");
    }
    if (typeof caller_hash !== "string" || !/^[0-9a-f]{16,64}$/.test(caller_hash)) {
      throw new PlatformValidationError("invalid caller_hash");
    }
    const requestText = typeof request_text === "string" ? request_text.trim() : "";
    if (!requestText || Buffer.byteLength(requestText, "utf8") > 2048 || requestText.includes("\0")) {
      throw new PlatformValidationError("invalid request_text");
    }
    if (untrusted_user_input === false || untrusted_input === false ||
        (untrusted_user_input !== true && untrusted_input !== true)) {
      throw new PlatformValidationError("expected untrusted_user_input or untrusted_input to be true");
    }
    function optionalKey(field: "page_key" | "thread_id", maxLength: number): string | null {
      const value = input[field];
      if (value === undefined || value === null) return null;
      const trimmed = typeof value === "string" ? value.trim() : "";
      if (!trimmed || /[\p{Cc}\p{Cf}]/u.test(trimmed) || Array.from(trimmed).length > maxLength) {
        throw new PlatformValidationError(`invalid ${field}`);
      }
      return trimmed;
    }
    const pageKey = optionalKey("page_key", 256);
    const threadId = optionalKey("thread_id", 128);
    const createdAt = created_at ?? this.now();
    if (typeof createdAt !== "string" || !/(?:Z|\+00:00)$/.test(createdAt)) {
      throw new PlatformValidationError("expected created_at to be an ISO timestamp in UTC");
    }
    isoTimestamp(createdAt, "created_at");

    return this.transaction(() => {
      const existing = this.getHayekDeepRequest(request_id);
      if (existing !== null) return { decision: existing.decision, created: false, requestId: request_id };
      const preview = Array.from(requestText.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim());
      const title = preview.length > 160 ? preview.slice(0, 160).join("").trimEnd() + "…" : preview.join("");
      const decision = this.createDecision({
        id: hayekDeepRequestDecisionId(request_id),
        laneId: this.getLaneBySlug("hayek")?.id ?? null,
        authority: "owner", category: "owner_action", urgency: "blocking_today", requestedBy: "hayek-portal",
        title: `Guest Deep Request (${workspace}): ${title}`,
        recommendation: "Review this untrusted guest Deep Request before authorizing any Hayek research or workspace publication.",
        options: ["Approve and queue research", "Reject"],
        evidence: { kind: "hayek_deep_request", untrusted_user_input: true, request_id, workspace, caller_hash,
          page_key: pageKey, thread_id: threadId, request_text: requestText, created_at: createdAt, submitted_via: serviceTokenCommonName },
      });
      return { decision, created: true, requestId: request_id };
    });
  }

  // M1 trusts the operator/Chief PM OS account with the private write socket (0700/0600)
  // and direct SQLite access. decidedBy is an operator attestation. Derive caller identity
  // before allowing Manager writes from other principals.
  answerDecision(id: string, input: AnswerDecisionInput): Decision {
    choice(input.status, ["approved", "rejected"], "status");
    nonEmpty(input.decidedBy, "decidedBy");
    optionalText(input.rationale, "rationale");
    return this.transaction(() => {
      this.assertGenericDecisionWrite(this.requireDecisionState(id, ["pending", "deferred"], "answer"));
      return this.recordDecisionAnswer(id, input, { status: input.status });
    });
  }

  resolveDecision(id: string, { action, note, actor = "owner", source = "dashboard_v2" }: ResolveDecisionInput): Decision {
    choice(action, decisionQuickActions, "action");
    nonEmpty(actor, "actor");
    nonEmpty(source, "source");
    if (note !== undefined && typeof note !== "string") throw new PlatformValidationError("note must be text");
    const text = note?.trim() || null;
    if (action === "reply" && text === null) throw new PlatformValidationError("reply requires a non-empty note");
    return this.transaction(() => {
      const allowed: DecisionStatus[] = action === "defer" ? ["pending"] : ["pending", "deferred"];
      const decision = this.requireDecisionState(id, allowed, action);
      this.assertGenericDecisionWrite(decision);
      const status = action === "approve" ? "approved" : action === "reply" ? "resolved" : "deferred";
      const answer = action === "approve" ? decision.recommendation : action === "reply" ? text : null;
      return this.recordDecisionAnswer(id, { status, decidedBy: actor, answer, rationale: action === "reply" ? null : text },
        { action, status, source, resolution: answer, note: text });
    });
  }

  issueOwnerDecisionChallenge(id: string, action: OwnerDecisionAction, actor: VerifiedDecisionOwner) {
    assertVerifiedOwnerActor(actor);
    return this.transaction(() => {
      const now = this.now();
      this.requireOwnerDecision(id, action, now);
      const confirmationToken = randomBytes(32).toString("base64url");
      insertOwnerDecisionChallenge(this.db, () => [randomUUID(), sha256Hex(confirmationToken), id, action, actor.sub,
        this.latestDecisionEvent(id), new Date(Date.parse(now) + decisionConfirmationTtlMs).toISOString()]);
      return { confirmationToken };
    });
  }

  private latestDecisionEvent(id: string): number {
    return latestDecisionEventId({ write: this.write.bind(this) }, id);
  }

  private requireOwnerDecision(id: string, action: OwnerDecisionAction, now: string): Decision {
    const decision = this.getDecision(id);
    if (decision === null) throw new PlatformNotFoundError(`decision ${id} not found`);
    if (decision.authority !== "owner" || isExternalDecisionEvidence(decision.evidence)) {
      throw new PlatformForbiddenError("decision requires a different approval path");
    }
    if (decision.status === "expired" || (action !== "retract" && decision.expiresAt !== undefined && decision.expiresAt <= now)) {
      throw new DecisionExpiredError("Decision expired");
    }
    const allowed = action === "retract"
      ? (decision.status === "approved" || decision.status === "deferred") && decision.ownerDeliveryStatus !== undefined
      : decision.status === "pending";
    if (!allowed) throw new DecisionStateError(id, decision.status, action);
    return decision;
  }

  recordOwnerDecision(id: string, action: OwnerDecisionAction, actor: VerifiedDecisionOwner,
    token: string, note: string | null, clientOrigin: string, explicitAnswer: string | null = null,
    { source = "dashboard_v2", actorLabel = actor.email, deliveryPath = "legacy" }: OwnerDecisionRecordOptions = {}): Decision {
    assertVerifiedOwnerActor(actor);
    return this.transaction(() => {
      const now = this.now();
      const tokenDigest = sha256Hex(token);
      const challenge = getOwnerDecisionChallenge({ get: this.get.bind(this) }, tokenDigest, id, action, actor.sub);
      if (challenge === null) throw new M4WritePolicyError("confirmation_required", "a valid confirmation token is required");
      // The unique audit link consumes the challenge in the same transaction as its outcome and delivery.
      const consumed = getConsumedOwnerDecisionChallenge({ get: this.get.bind(this) }, challenge.id);
      if (consumed !== null) throw new DecisionReplayError(this.verifyDecisionAudit(consumed.audit_id)!);
      if (challenge.expires_at <= now) throw new DecisionExpiredError("Confirmation expired");
      const decision = this.requireOwnerDecision(id, action, now);
      if (challenge.event_id !== this.latestDecisionEvent(id)) throw new DecisionStateError(id, decision.status, "confirm");
      const status: DecisionAuditAction = ({ approve: "approved", defer: "deferred", reject: "rejected", retract: "retracted" } as const)[action];
      const auditId = `audit_${randomUUID()}`;
      const verb = action === "retract" ? "retract" : "resolve";
      const clientRequestId = deliveryPath === "legacy"
        ? `decision:${id}:${verb}:${auditId}`
        : `decision:${id}:${auditId}`;
      let retracts: string | null = null;
      const answer = action === "approve" ? explicitAnswer ?? decision.recommendation
        : action === "reject" ? explicitAnswer ?? "Rejected" : null;
      if (action === "retract") {
        retracts = getOriginalDecisionAuditId({ write: this.write.bind(this) }, id).audit_id;
      } else {
        const changes = updatePendingOwnerDecision(this.db, status, actorLabel, now, () => encode(answer, "answer"), note, id);
        if (changes !== 1) throw new DecisionStateError(id, decision.status, action);
      }
      this.appendDecisionEvent(id, "answered", actorLabel, { action, status, source, resolution: answer, note }, now);
      insertOwnerDecisionAudit(this.db, auditId, id, actor.sub, actor.email, status, note, challenge.id,
        () => decisionDigest(decision), now, clientOrigin, retracts);
      enqueueDecisionDeliveryRow(this.db, auditId, clientRequestId, deliveryPath);
      if (action === "approve" || action === "defer" || (action === "reject" && source === "hayek")) {
        this.recordOperatorAudit({
          actor: actorLabel, action: action === "reject" ? "decision_resolve" : `decision_${action}`,
          connectorKind: null, clientRequestId, outcome: "succeeded",
          detail: { decisionId: id, deliveryId: auditId, ...(source === "hayek" ? { channel: source } : {}) },
        });
      }
      return this.getDecision(id)!;
    });
  }

  verifyDecisionAudit(auditId: string): DecisionAudit | null {
    return readDecisionAudit({ get: this.get.bind(this) }, auditId);
  }

  pendingDecisionDeliveries(): DecisionDelivery[] {
    return pendingDecisionDeliveries({ all: this.all.bind(this) }, SYSTEM_DECISION_OUTBOX_SENDER_SLUG);
  }

  recordDecisionDelivery(auditId: string, accepted: boolean, queuedAtT3?: string): void {
    recordDecisionDeliveryRow(this.db, auditId, accepted, accepted ? queuedAtT3 ?? this.now() : null, queuedAtT3);
  }

  recordDecisionInboxFailure({ decision_id, audit_id, inbox_attempts }: DecisionDelivery): string | undefined {
    return this.transaction(() => {
      if (recordDecisionInboxFailureRow(this.db, audit_id) === 0) return undefined;
      const summary = `Decision ${decision_id} audit ${audit_id} inbox delivery failed after ${inbox_attempts} attempts`;
      this.recordPolicyEvent({
        ruleCode: "decision_delivery_failed",
        summary,
        detail: { decisionId: decision_id, auditId: audit_id, attempts: inbox_attempts },
      });
      return summary;
    });
  }

  recordMissingDecisionDeliveryTarget({ decision_id, audit_id, delivery_path }: DecisionDelivery): string | undefined {
    return this.transaction(() => {
      const id = `decision_delivery_missing_target:${audit_id}`;
      if (this.get("SELECT id FROM policy_event WHERE id = ?", id) !== null) return undefined;
      const inbox = delivery_path === "inbox";
      if (inbox) this.recordDecisionDelivery(audit_id, false);
      const requiredTarget = inbox ? "exactly one active Chief of Staff lane with an enrolled owner" : "the legacy T3 environment and thread";
      const summary = `Decision ${decision_id} audit ${audit_id} cannot deliver without ${requiredTarget}`;
      this.recordPolicyEvent({
        id,
        ruleCode: "decision_delivery_failed",
        summary,
        detail: { decisionId: decision_id, auditId: audit_id, reason: inbox ? "missing_chief_target" : "missing_legacy_target" },
      });
      return summary;
    });
  }

  recordDecisionDeliveryMismatch({ decision_id, audit_id }: Pick<DecisionDelivery, "decision_id" | "audit_id">,
    maxMismatchRetries: number): string | undefined {
    return this.transaction(() => {
      const delivery = recordDecisionDeliveryMismatchRow({ get: this.get.bind(this) }, maxMismatchRetries, audit_id);
      if (delivery?.delivery_status !== "failed") return undefined;
      const mismatches = delivery.thread_mismatches;
      const summary = `Decision ${decision_id} audit ${audit_id} delivery failed after ${mismatches} wrong-thread responses from T3`;
      this.recordPolicyEvent({
        ruleCode: "decision_delivery_failed",
        summary,
        detail: { decisionId: decision_id, auditId: audit_id, mismatches },
      });
      return summary;
    });
  }

  private recordDecisionAnswer(id: string, input: Omit<AnswerDecisionInput, "status"> & {
    status: AnswerDecisionInput["status"] | "resolved" | "deferred";
  }, detail: JsonValue): Decision {
    const time = this.now();
    updateDecisionAnswer(this.db, () => [input.status, input.decidedBy, encode(input.answer, "answer"), input.rationale ?? null, time, id]);
    this.appendDecisionEvent(id, "answered", input.decidedBy, detail, time);
    return this.getDecision(id)!;
  }

  supersedeDecision(id: string, input: SupersedeDecisionInput): Decision {
    nonEmpty(input.actor, "actor");
    pathIdentifier(input.supersededById, "replacement decision ID");
    optionalText(input.rationale, "rationale");
    if (input.supersededById === id) throw new PlatformValidationError("a decision cannot supersede itself");
    return this.transaction(() => {
      this.assertGenericDecisionWrite(this.requireDecisionState(id, ["pending", "approved", "rejected", "resolved", "deferred"], "supersede"));
      if (this.getDecision(input.supersededById) === null) {
        throw new PlatformValidationError(`unknown replacement decision ${input.supersededById}`);
      }
      supersedeDecisionRow(this.db, () => [input.supersededById, id]);
      this.appendDecisionEvent(id, "superseded", input.actor,
        { supersededById: input.supersededById, rationale: input.rationale ?? null }, this.now());
      return this.getDecision(id)!;
    });
  }

  expireDecision(id: string, input: DecisionAction): Decision {
    nonEmpty(input.actor, "actor");
    optionalText(input.rationale, "rationale");
    return this.transaction(() => {
      const decision = this.requireDecisionState(id, ["pending", "deferred"], "expire");
      if (decision.ownerDeliveryStatus !== undefined) throw new DecisionStateError(id, decision.status, "expire");
      expireDecisionRow(this.db, id);
      this.appendDecisionEvent(id, "expired", input.actor, { rationale: input.rationale ?? null }, this.now());
      return this.getDecision(id)!;
    });
  }

  private requireDecisionState(id: string, allowed: readonly DecisionStatus[], action: string): Decision {
    const decision = this.getDecision(id);
    if (decision === null) throw new PlatformNotFoundError(`decision ${id} not found`);
    if (!allowed.includes(decision.status)) throw new DecisionStateError(id, decision.status, action);
    return decision;
  }

  getDecision(id: string): Decision | null {
    pathIdentifier(id, "decision ID");
    return readDecision({ get: this.get.bind(this) }, id);
  }

  listOwnerLogLinksForEntries(entryIds: string[]): OwnerLogDecisionLink[] {
    if (entryIds.length === 0) return [];
    entryIds.forEach(validateOwnerLogEntryId);
    return this.all<OwnerLogDecisionLink>(`SELECT entry_id AS entryId, decision_id AS decisionId, created_at AS createdAt
      FROM owner_log_decision_links WHERE entry_id IN (SELECT value FROM json_each(?))
      ORDER BY entry_id, decision_id`, JSON.stringify(entryIds)).map((link) => ({ ...link }));
  }

  listOwnerLogLinksForDecision(decisionId: string): OwnerLogDecisionLink[] {
    pathIdentifier(decisionId, "decision ID");
    return this.all<OwnerLogDecisionLink>(`SELECT entry_id AS entryId, decision_id AS decisionId, created_at AS createdAt
      FROM owner_log_decision_links WHERE decision_id = ? ORDER BY entry_id`, decisionId).map((link) => ({ ...link }));
  }

  linkOwnerLogDecision(entryId: string, decisionId: string, now = this.now()): void {
    validateOwnerLogEntryId(entryId);
    pathIdentifier(decisionId, "decision ID");
    const createdAt = isoTimestamp(now, "createdAt");
    this.transaction(() => {
      if (this.get("SELECT 1 FROM decision WHERE id = ?", decisionId) === null) {
        throw new PlatformNotFoundError("decision not found");
      }
      this.db.prepare(`INSERT INTO owner_log_decision_links (entry_id, decision_id, created_at)
        VALUES (?, ?, ?) ON CONFLICT(entry_id, decision_id) DO NOTHING`).run(entryId, decisionId, createdAt);
    });
  }

  unlinkOwnerLogDecision(entryId: string, decisionId: string): void {
    validateOwnerLogEntryId(entryId);
    pathIdentifier(decisionId, "decision ID");
    this.db.prepare("DELETE FROM owner_log_decision_links WHERE entry_id = ? AND decision_id = ?").run(entryId, decisionId);
  }

  linkDecisionFollowUpGoal(decisionId: string, goalId: string | null): Decision {
    return this.transaction(() => {
      if (this.getDecision(decisionId) === null) throw new PlatformNotFoundError(`decision ${decisionId} not found`);
      if (goalId !== null) {
        pathIdentifier(goalId, "follow-up goal ID");
        if (this.get("SELECT 1 FROM goal WHERE id = ?", goalId) === null) {
          throw new PlatformNotFoundError(`goal ${goalId} not found`);
        }
      }
      if (goalId === null) {
        deleteDecisionFollowUpGoal(this.db, decisionId);
      } else {
        upsertDecisionFollowUpGoal(this.db, () => [decisionId, goalId, this.now()]);
      }
      return this.getDecision(decisionId)!;
    });
  }

  listDecisions(filter: DecisionFilter = {}): Decision[] {
    const { status, authority, urgency, laneId, ids, limit } = filter;
    if (status !== undefined && status !== "all") choice(status, decisionStatuses, "status");
    if (authority !== undefined) choice(authority, decisionAuthorities, "authority");
    if (urgency !== undefined) choice(urgency, decisionUrgencies, "urgency");
    optionalText(laneId, "laneId");
    if (ids !== undefined) {
      if (ids.length > 100) throw new PlatformValidationError("at most 100 decision IDs are allowed");
      if (ids.length === 0) return [];
      for (const id of ids) pathIdentifier(id, "decision ID");
    }
    return readDecisions({ all: this.all.bind(this) }, filter);
  }

  listDecisionEvents(decisionId: string): DecisionEvent[] {
    pathIdentifier(decisionId, "decision ID");
    return readDecisionEvents({ all: this.all.bind(this) }, decisionId);
  }

  listHomeDecisions(since: string, until: string, limit: number) {
    return listHomeDecisions({ all: this.all.bind(this) }, since, until, limit);
  }

  listDashboardDecisionActions(since: string, until: string) {
    return readDashboardDecisionActions({ all: this.all.bind(this) }, since, until);
  }

  verifyDecision(id: string): DecisionVerification {
    const decision = this.getDecision(id);
    if (decision === null) return { valid: false, status: "not_found", reason: `decision ${id} not found`, decision };
    return {
      valid: decision.status === "approved",
      status: decision.status,
      reason: `decision ${id} is ${decision.status}`,
      decision,
    };
  }

  createLane(input: CreateLaneInput, actor?: VerifiedOwnerActor, caller?: LaneGroupCaller): Lane {
    if (typeof input.slug !== "string" || input.slug !== input.slug.trim()
      || !laneSlugPattern.test(input.slug)) {
      throw new PlatformValidationError("lane slug must be 1 to 64 lowercase letters, digits or hyphens and start and end with a letter or digit");
    }
    if (input.slug === "checkin" || input.slug === "nudges") {
      throw new PlatformValidationError("lane slug is reserved");
    }
    nonEmpty(input.name, "name");
    const { id = newId("lane"), status = "active", priorityRank = 0, role = "lane", parkedReason = null,
      projectPaths = [], repositories = [], silentThresholdHours = null } = input;
    nonEmpty(id, "id");
    validateLaneRoster(input);
    if (input.group !== undefined) this.requireLaneGroupAuthority(input.slug, role, actor, caller);
    const owner = laneOwner(input);
    const time = this.now();
    return this.transaction(() => {
      this.assertActiveOwnerAvailable(status, owner);
      this.registerRosterOwner(owner, input.name, role);
      const lane = laneFromRow(this.write<LaneRow>(`INSERT INTO lane (id, slug, name, status, owner_agent_id, priority_rank,
        created_at, updated_at, role, owner_host, owner_env_id, owner_thread_id, parked_reason, project_paths_json,
        repositories_json, silent_threshold_hours, owner_harness, lane_group)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${laneColumns}`,
      id, input.slug, input.name, status, owner?.ownerAgentId ?? null, priorityRank, time, time, role,
      owner?.ownerHost ?? null, owner?.ownerEnvId ?? null, owner?.ownerThreadId ?? null,
      parkedReason, JSON.stringify(projectPaths), JSON.stringify(repositories), silentThresholdHours, owner?.ownerHarness ?? null, input.group ?? null));
      this.bumpRoster(time);
      return lane;
    });
  }

  getLaneBySlug(slug: string): Lane | null {
    pathIdentifier(slug, "lane slug");
    const row = this.get<LaneRow>(`SELECT ${laneColumns} FROM lane WHERE slug = ?`, slug);
    return row === null ? null : laneFromRow(row);
  }

  updateLane(slug: string, input: UpdateLaneInput, owner?: VerifiedOwnerActor, caller?: LaneGroupCaller): Lane {
    pathIdentifier(slug, "lane slug");
    return this.transaction(() => {
      const current = this.getLaneBySlug(slug);
      if (current === null) throw new PlatformNotFoundError(`lane ${slug} not found`);
      if (laneWriteNeedsOwner(slug, current, input)) requireLaneOwnerIdentity(owner);
      if (input.group !== undefined) this.requireLaneGroupAuthority(slug, input.role ?? current.role, owner, caller);
      if (input.slug !== undefined && input.slug !== slug) {
        throw new PlatformValidationError("lane slug is immutable");
      }
      if ([input.ownerHost, input.ownerEnvId, input.ownerThreadId, input.ownerAgentId, input.ownerHarness]
        .some((value) => value !== undefined)) {
        throw new PlatformValidationError("use ostrom lane move to change lane ownership");
      }
      validateLaneRoster(input);
      const { name = current.name, status = current.status, role = current.role, priorityRank = current.priorityRank,
        parkedReason = current.parkedReason, projectPaths = current.projectPaths, repositories = current.repositories,
        silentThresholdHours = current.silentThresholdHours, group = current.group } = input;
      if (status !== current.status) this.assertActiveOwnerAvailable(status, current, current.id);
      const time = this.now();
      const lane = laneFromRow(this.write<LaneRow>(`UPDATE lane SET name = ?, status = ?, role = ?, priority_rank = ?, parked_reason = ?,
        project_paths_json = ?, repositories_json = ?, silent_threshold_hours = ?, lane_group = ?, updated_at = ?
        WHERE slug = ? RETURNING ${laneColumns}`,
      name, status, role, priorityRank, parkedReason,
      JSON.stringify(projectPaths), JSON.stringify(repositories), silentThresholdHours, group, time, slug));
      if (name !== current.name || status !== current.status || role !== current.role || parkedReason !== current.parkedReason
        || group !== current.group || !isDeepStrictEqual(projectPaths, current.projectPaths) || !isDeepStrictEqual(repositories, current.repositories)) {
        this.bumpRoster(time);
      }
      return lane;
    });
  }

  setLaneRoster(slug: string, input: UpdateLaneInput, owner?: VerifiedOwnerActor, caller?: LaneGroupCaller): Lane {
    return this.transaction(() => {
      if (this.getLaneBySlug(slug) !== null) return this.updateLane(slug, input, owner, caller);
      if (isPrivilegedLane(slug, input.role)) requireLaneOwnerIdentity(owner);
      if (input.slug !== undefined && input.slug !== slug) throw new PlatformValidationError("lane slug must match the route");
      const { name } = input;
      nonEmpty(name, "name");
      return this.createLane({ ...input, id: newId("lane"), slug, name }, owner, caller);
    });
  }

  private requireLaneGroupAuthority(slug: string, role: Lane["role"], owner?: VerifiedOwnerActor, caller?: LaneGroupCaller): void {
    if (isVerifiedOwnerActor(owner)) return;
    if (isPrivilegedLane(slug, role)) requireLaneOwnerIdentity(owner);
    const thread = caller?.thread;
    const chief = typeof thread !== "string" || thread.trim() === "" ? null : this.get<LaneRow>(`SELECT ${laneColumns} FROM lane
      WHERE status = 'active' AND (slug = 'chief-of-staff' OR role = 'chief_pm') AND owner_thread_id = ?
      AND (? IS NULL OR owner_env_id = ?) LIMIT 1`, thread, caller?.environmentId ?? null, caller?.environmentId ?? null);
    if (!chief) throw new PlatformForbiddenError("only a verified owner or active Chief of Staff can change a lane group");
  }

  moveLane(slug: string, input: MoveLaneInput, caller: VerifiedOwnerActor | (() => LaneMoveCaller)): Lane {
    return this.transaction(() => {
      const lane = this.getLaneBySlug(slug);
      if (!lane) throw new PlatformNotFoundError(`lane ${slug} not found`);
      let movedBy: string;
      if (isVerifiedOwnerActor(caller)) {
        movedBy = caller.email;
      } else {
        if (isPrivilegedLane(lane.slug, lane.role)) requireLaneOwnerIdentity();
        const { thread, environmentId } = caller();
        nonEmpty(thread, "caller thread");
        const matches = (candidate: Lane) => candidate.ownerThreadId === thread
          && (environmentId === undefined || candidate.ownerEnvId === environmentId);
        if (!matches(lane)) {
          const chiefs = this.all<LaneRow>(`SELECT ${laneColumns} FROM lane WHERE status = 'active'
            AND (slug = 'chief-of-staff' OR role = 'chief_pm')`).map(laneFromRow);
          if (!chiefs.some(matches)) {
            throw new PlatformForbiddenError("only the current lane owner, active Chief of Staff, or verified owner can move this lane");
          }
        }
        movedBy = thread;
      }
      const { to, harness } = input;
      const target = typeof to === "string"
        ? /^t3:([a-zA-Z0-9][a-zA-Z0-9._-]*)\/([a-zA-Z0-9][a-zA-Z0-9._:-]*)\/([a-zA-Z0-9][a-zA-Z0-9._:-]*)$/.exec(to) : null;
      if (target === null || target[0] !== to) throw new PlatformValidationError("move target must be t3:<host>/<env>/<thread>");
      if (harness !== undefined) choice(harness, laneHarnesses, "harness");
      const ownerHost = target[1]!;
      const ownerEnvId = target[2]!;
      const ownerThreadId = target[3]!;
      if (ownerHost.length > 64) throw new PlatformValidationError("ownerHost must be at most 64 characters");
      if (ownerEnvId.length > 128) throw new PlatformValidationError("ownerEnvId must be at most 128 characters");
      if (ownerThreadId.length > 128) throw new PlatformValidationError("ownerThreadId must be at most 128 characters");
      const sameThread = ownerHost === lane.ownerHost && ownerEnvId === lane.ownerEnvId && ownerThreadId === lane.ownerThreadId;
      const nextHarness = harness ?? null;
      if (sameThread && nextHarness === lane.ownerHarness) throw new PlatformValidationError("lane already owns this thread");
      if (sameThread) {
        const time = this.now();
        const updated = laneFromRow(this.write<LaneRow>(`UPDATE lane SET owner_harness = ?, updated_at = ? WHERE id = ? RETURNING ${laneColumns}`,
          nextHarness, time, lane.id));
        this.bumpRoster(time);
        return updated;
      }
      const owner = { ownerHost, ownerEnvId, ownerThreadId, ownerAgentId: t3AgentId(ownerHost, ownerEnvId, ownerThreadId),
        ownerHarness: nextHarness };
      this.assertActiveOwnerAvailable(lane.status, owner, lane.id);
      const time = this.now();
      const { generation } = this.get<RosterMeta>("SELECT generation FROM roster_meta WHERE id = 1")!;
      const nextGeneration = generation + 1;
      this.db.prepare(`INSERT INTO lane_owner_history (id, lane_id, host, env_id, thread_id, moved_at, moved_by, generation)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(String(nextGeneration).padStart(16, "0"), lane.id,
        lane.ownerHost, lane.ownerEnvId, lane.ownerThreadId, time, movedBy, nextGeneration);
      this.registerRosterOwner(owner, lane.name, lane.role);
      const updated = laneFromRow(this.write<LaneRow>(`UPDATE lane SET owner_host = ?, owner_env_id = ?, owner_thread_id = ?,
        owner_agent_id = ?, owner_harness = ?, updated_at = ? WHERE id = ? RETURNING ${laneColumns}`,
      ownerHost, ownerEnvId, ownerThreadId, owner.ownerAgentId, owner.ownerHarness, time, lane.id));
      this.bumpRoster(time);
      return updated;
    });
  }

  private assertActiveOwnerAvailable(status: LaneStatus, owner: LaneOwner | undefined, laneId = ""): void {
    if (status !== "active" || !owner || owner.ownerEnvId === null || owner.ownerThreadId === null) return;
    const collision = this.get<{ slug: string }>(`SELECT slug FROM lane WHERE status = 'active'
      AND owner_env_id = ? AND owner_thread_id = ? AND id <> ?`, owner.ownerEnvId, owner.ownerThreadId, laneId);
    if (collision) throw new PlatformConflictError(`this thread already owns active lane ${collision.slug}`);
  }

  private bumpRoster(time: string): void {
    this.db.prepare("UPDATE roster_meta SET generation = generation + 1, as_of = ? WHERE id = 1").run(time);
    this.rosterSnapshot = undefined;
  }

  readRosterSnapshot(): RosterSnapshot {
    if (this.rosterSnapshot !== undefined) return this.rosterSnapshot;
    return this.rosterSnapshot = this.transaction(() => {
      const { generation, as_of } = this.get<RosterMeta>("SELECT generation, as_of FROM roster_meta WHERE id = 1")!;
      const history = this.db.prepare(`SELECT env_id AS env, thread_id AS thread, moved_at FROM lane_owner_history
        WHERE lane_id = ? AND env_id IS NOT NULL AND thread_id IS NOT NULL ORDER BY moved_at DESC, id DESC LIMIT 5`);
      const lanes = this.all<LaneRow>(`SELECT ${laneColumns} FROM lane ORDER BY slug`).map((row) => {
        const lane = laneFromRow(row);
        const active = lane.status === "active";
        return { id: lane.slug, name: rosterText(lane.name, 120), state: active ? "active" : "parked", role: lane.role,
          host: lane.ownerHost, env: lane.ownerEnvId, thread: lane.ownerThreadId, harness: active ? lane.ownerHarness : null,
          ...(lane.group === null ? {} : { group: lane.group }),
          previous_threads: history.all(lane.id) as PreviousLaneThread[],
          paths: lane.projectPaths.slice(0, 16).map((value) => rosterText(value, 256)),
          repos: lane.repositories.slice(0, 16).map((value) => rosterText(value, 128)) };
      });
      const serialize = () => Buffer.from(JSON.stringify({ schema: "ostrom-roster/v1", generation, as_of, generated_at: as_of, lanes }));
      let body = serialize();
      if (body.byteLength > 40_960) {
        for (const lane of lanes) { lane.paths = []; lane.repos = []; }
        body = serialize();
      }
      if (body.byteLength > 40_960) {
        for (const lane of lanes) lane.previous_threads = lane.previous_threads.slice(0, 1);
        body = serialize();
      }
      if (body.byteLength > 40_960) {
        for (const lane of lanes) lane.previous_threads = [];
        body = serialize();
      }
      if (body.byteLength > 40_960) throw new Error("minimal roster snapshot exceeds 40,960 bytes");
      return { etag: `"ostrom-roster-v1-${generation}"`, body };
    }, "read");
  }

  private registerRosterOwner(owner: LaneOwner | undefined, label: string, role: Lane["role"]): void {
    if (!owner || owner.ownerAgentId === null || owner.ownerHost === null || this.getAgent(owner.ownerAgentId) !== null) return;
    // The roster may be written before telemetry sees the Manager. Keep the FK and leave lastSeenAt unset.
    this.upsertAgent({ id: owner.ownerAgentId, connectorKind: "t3", hostId: owner.ownerHost,
      externalRef: `${owner.ownerEnvId}/${owner.ownerThreadId}`, label,
      role: role === "chief_pm" ? "chief_pm" : "manager", status: "unknown" });
  }

  getLaneById(id: string): Lane | null {
    const row = this.get<LaneRow>(`SELECT ${laneColumns} FROM lane WHERE id = ?`, id);
    return row === null ? null : laneFromRow(row);
  }

  listLanes(limit = -1): Lane[] {
    return this.all<LaneRow>(`SELECT ${laneColumns} FROM lane ORDER BY priority_rank, slug LIMIT ?`, limit).map(laneFromRow);
  }

  private etaLane(slug: string): Lane {
    const lane = this.getLaneBySlug(slug);
    if (lane === null) throw new PlatformNotFoundError(`lane ${slug} not found`);
    return lane;
  }

  private getEta(laneId: string, taskId: string): EtaRow | null {
    return this.get<EtaRow>(`SELECT ${etaColumns} FROM lane_task_etas WHERE lane_id = ? AND task_id = ?`, laneId, taskId);
  }

  private etaTime(now = this.now()): string {
    return now.replace(/\.\d{3}Z$/, "Z");
  }

  startEta({ lane, taskId, estMin, goalId = null }: EtaStartInput): EtaTask {
    nonEmpty(taskId, "taskId");
    etaMinutes(estMin, 1, "estMin");
    if (goalId !== null) nonEmpty(goalId, "goalId");
    return this.transaction(() => {
      const laneId = this.etaLane(lane).id;
      const existing = this.getEta(laneId, taskId);
      if (existing !== null) {
        if (existing.initialEstMin !== estMin || existing.goalId !== goalId) {
          throw new PlatformConflictError("task ETA already started with a different initial estimate or goal");
        }
        return { lane, ...existing };
      }
      const now = this.etaTime();
      const row = this.write<EtaRow>(`INSERT INTO lane_task_etas
        (lane_id, task_id, goal_id, initial_est_min, est_min, started_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING ${etaColumns}`, laneId, taskId, goalId, estMin, estMin, now, now);
      return { lane, ...row };
    });
  }

  private changeEta({ lane, taskId }: EtaTaskKey, change: (laneId: string, row: EtaRow) => EtaRow): EtaTask {
    nonEmpty(taskId, "taskId");
    return this.transaction(() => {
      const laneId = this.etaLane(lane).id;
      const row = this.getEta(laneId, taskId);
      if (row === null) throw new PlatformNotFoundError("task ETA not found");
      return { lane, ...change(laneId, row) };
    });
  }

  updateEta(input: EtaEstimateInput): EtaTask {
    const { taskId, estMin } = input;
    etaMinutes(estMin, 1, "estMin");
    return this.changeEta(input, (laneId, row) => {
      if (row.completedAt !== null) throw new PlatformConflictError("task ETA is already completed");
      return this.write<EtaRow>(`UPDATE lane_task_etas SET est_min = ?, updated_at = ?
        WHERE lane_id = ? AND task_id = ? RETURNING ${etaColumns}`, estMin, this.etaTime(), laneId, taskId);
    });
  }

  completeEta(input: EtaDoneInput): EtaTask {
    const { taskId, waitMin = null, waitReason = null } = input;
    if ((waitMin === null) !== (waitReason === null)) {
      throw new PlatformValidationError("waitMin and waitReason must be supplied together");
    }
    if (waitMin !== null) etaMinutes(waitMin, 0, "waitMin");
    if (waitReason !== null) choice(waitReason, etaWaitReasons, "waitReason");
    return this.changeEta(input, (laneId, row) => {
      if (row.completedAt !== null) {
        if (row.waitMin !== waitMin || row.waitReason !== waitReason) {
          throw new PlatformConflictError("task ETA already completed with different wait details");
        }
        return row;
      }
      const now = this.etaTime();
      return this.write<EtaRow>(`UPDATE lane_task_etas SET completed_at = ?, wait_min = ?, wait_reason = ?, updated_at = ?
        WHERE lane_id = ? AND task_id = ? RETURNING ${etaColumns}`, now, waitMin, waitReason, now, laneId, taskId);
    });
  }

  readEtaReport(laneSlug?: string): EtaReport {
    return this.transaction(() => {
      const now = this.now();
      const nowMs = Date.parse(now);
      const lanes = laneSlug === undefined ? this.listLanes() : [this.etaLane(laneSlug)];
      return {
        schema: "ostrom.eta/v1", asOf: this.etaTime(now), basis: etaBasis,
        lanes: lanes.map(({ id, slug }) => {
          type Completed = Omit<EtaReport["lanes"][number]["recentCompleted"][number], "actualMin" | "slipped">;
          const recentCompleted = this.all<Completed>(`SELECT ${etaEstimateColumns}, ${etaCompletionColumns}
            FROM lane_task_etas WHERE lane_id = ? AND completed_at IS NOT NULL
            ORDER BY completed_at DESC, task_id DESC LIMIT ?`, id, etaBasis.n).map((row) => {
            const actualMin = (Date.parse(row.completedAt) - Date.parse(row.startedAt)) / 60_000;
            return { ...row, actualMin: Number(actualMin.toFixed(2)), slipped: actualMin > etaBasis.threshold * row.initialEstMin };
          });
          type Open = Omit<EtaReport["lanes"][number]["openOverdue"][number], "elapsedMin" | "overdue">;
          const openOverdue = this.all<Open>(`SELECT ${etaEstimateColumns} FROM lane_task_etas
            WHERE lane_id = ? AND completed_at IS NULL ORDER BY started_at, task_id`, id).flatMap((row) => {
            const elapsedMin = (nowMs - Date.parse(row.startedAt)) / 60_000;
            return elapsedMin > etaBasis.threshold * row.initialEstMin
              ? [{ ...row, elapsedMin: Number(elapsedMin.toFixed(2)), overdue: true as const }] : [];
          });
          const slippedCount = recentCompleted.filter(({ slipped }) => slipped).length;
          return { lane: slug, recurringSlip: slippedCount >= etaBasis.min_slips,
            completedWindowCount: recentCompleted.length, slippedCount, recentCompleted, openOverdue };
        }),
      };
    }, "read");
  }

  readLaneCheckin({ now = new Date(this.now()), silentHours = this.displayConfig.silentLaneHours, includeParked = false,
    threadContexts, hostAlerts = [], alertSourceStatus = "unconfigured" }: LaneCheckinOptions = {}): LaneCheckinResponse {
    positiveHours(silentHours, "silentHours");
    return this.transaction(() => {
      const lanes = this.listLanes().filter((lane) => includeParked || lane.status === "active")
        .sort((a, b) => chiefPmFirst(a, b) || Number(b.status === "active") - Number(a.status === "active"));
      // As in lane detail, an unattributed run belongs to the agent's lane, any lane it owns, or its delegated parent lane.
      const activity = this.all<{ laneId: string; latestRunAt: string | null; activeRuns: number }>(`
        SELECT target.id AS laneId, max(r.updated_at) AS latestRunAt,
          count(*) FILTER (WHERE r.status IN (${liveRunStatuses}) AND r.completed_at IS NULL) AS activeRuns
        FROM run r JOIN agent a ON a.id = r.agent_id
        JOIN lane target ON target.id = coalesce(r.lane_id, a.lane_id)
          OR (r.lane_id IS NULL AND target.owner_agent_id = a.id)
          OR target.id = ${resolvedRunLane}
        GROUP BY target.id`);
      const activityByLane = new Map(activity.map((row) => [row.laneId, row]));
      const alerts = this.listOpenPolicyEvents().filter(isOwnerPageAlert);
      const decisions = this.listDecisions({ authority: "owner", status: "pending" });
      const entries = lanes.map(({ ownerAgentId, createdAt: _createdAt, updatedAt: _updatedAt, ...lane }): LaneCheckinEntry => {
        const goal = this.getLatestGoal(lane.id);
        const checkpoint = this.listCheckpoints({ laneSlug: lane.slug, limit: 1 })[0];
        const owner = ownerAgentId === null ? null : this.getAgent(ownerAgentId);
        const run = activityByLane.get(lane.id);
        let lastActivityAt: string | null = null;
        let latestActivityMs = -Infinity;
        for (const at of [checkpoint?.createdAt, owner?.lastSeenAt, run?.latestRunAt, goal?.updatedAt]) {
          if (at == null) continue;
          const timestamp = Date.parse(at);
          if (timestamp > latestActivityMs) {
            lastActivityAt = at;
            latestActivityMs = timestamp;
          }
        }
        const hours = lastActivityAt === null ? null : Math.round(Math.max(0, now.getTime() - latestActivityMs) / 360_000) / 10;
        const thresholdHours = lane.silentThresholdHours ?? silentHours;
        const firingAlerts = laneAlerts(lane, hostAlerts);
        return {
          lane,
          goal: goal === null ? null : { id: goal.id, statement: goal.statement, metricName: goal.metricName,
            metricCurrent: goal.metricCurrent, metricTarget: goal.metricTarget, metricUnit: goal.metricUnit,
            weekStart: goal.weekStart, completedAt: goal.completedAt },
          latestCheckpoint: checkpoint === undefined ? null : { id: checkpoint.id, kind: checkpoint.kind,
            summary: checkpoint.summary, refId: checkpoint.refId, createdAt: checkpoint.createdAt },
          lastActivityAt,
          silentHours: hours, thresholdHours,
          isSilent: lane.status === "active" && lane.role === "lane" && (hours === null || hours >= thresholdHours),
          activeRuns: run?.activeRuns ?? 0,
          pendingOwnerDecisions: decisions.filter(({ laneId }) => laneId === lane.id).length,
          openAlerts: alerts.filter(({ laneId }) => laneId === lane.id).length + firingAlerts.length,
          firingAlerts,
          context: findThreadContext(threadContexts, lane.ownerHost, lane.ownerThreadId),
        };
      });
      return { generatedAt: now.toISOString(), alertSourceStatus, lanes: entries };
    }, "read");
  }

  readLaneNudgeCandidates(options?: Omit<LaneCheckinOptions, "includeParked">): LaneNudgesResponse {
    const { generatedAt, lanes } = this.readLaneCheckin(options);
    const candidates = lanes.flatMap(({ lane, isSilent, activeRuns, lastActivityAt, silentHours, thresholdHours,
      latestCheckpoint }) => {
      const { slug, name, ownerHost, ownerEnvId, ownerThreadId } = lane;
      if (!isSilent || activeRuns !== 0 || ownerThreadId === null) return [];
      const inactivity = silentHours === null ? "No recorded activity yet" : `No checkpoint or agent activity in ${silentHours}h`;
      return [{ slug, name, ownerHost, ownerEnvId, ownerThreadId, lastActivityAt, silentHours, thresholdHours,
        latestCheckpointAt: latestCheckpoint?.createdAt ?? null,
        reason: `${inactivity} (threshold ${thresholdHours}h); no active runs.`, suggestedMcpTool: "checkpoint_add" as const }];
    });
    return { generatedAt, candidates };
  }

  renderPeersMarkdown(now = new Date(), limit?: number): PeersMarkdownResponse {
    return this.transaction(() => this.readPeers(now, limit), "read");
  }

  private readPeers(now: Date, limit?: number): PeersMarkdownResponse {
    const lanes = this.listLanes().sort(chiefPmFirst);
    const activeCount = lanes.filter(({ status }) => status === "active").length;
    const cell = (value: string | null) => (value ?? "").replaceAll("\\", "\\\\").replaceAll("|", "\\|").replace(/\r\n?|\n/g, "<br>");
    const rows = lanes.slice(0, limit).map(({ name, ownerHost, ownerEnvId, ownerThreadId, status, projectPaths, repositories, parkedReason }) => {
      const active = status === "active";
      const repos = repositories.join("; ");
      const repository = !active && parkedReason ? (repos ? `${repos} (${parkedReason})` : parkedReason) : repos;
      return `| ${[name, ownerHost, ownerEnvId, ownerThreadId, active ? "active" : "parked",
        active ? projectPaths.join(";") : "", repository].map(cell).join(" | ")} |`;
    });
    const markdown = ["| Name | Host | environmentId | threadId | State | Project | Repository |",
      "| --- | --- | --- | --- | --- | --- | --- |", ...rows, ""].join("\n");
    const hosts = new Map(this.listT3HostStates().map((host) => [host.hostId, host]));
    const peers = lanes.slice(0, Math.min(limit ?? rosterPeersMaxRows, rosterPeersMaxRows)).map((lane): RosterPeer => ({
      slug: lane.slug, name: lane.name, host: lane.ownerHost, environmentId: lane.ownerEnvId, threadId: lane.ownerThreadId,
      role: lane.role, status: lane.status, repositories: lane.repositories, projectPaths: lane.projectPaths,
      source: this.readPeerSource(lane, hosts),
    }));
    return { generatedAt: now.toISOString(), laneCount: lanes.length, activeCount, parkedCount: lanes.length - activeCount,
      markdown, peers, truncated: peers.length < lanes.length };
  }

  private readPeerSource({ ownerHost, ownerEnvId, ownerThreadId }: Lane,
    hosts: ReadonlyMap<string, T3HostState>): RosterPeer["source"] {
    const host = ownerHost === null ? undefined : hosts.get(ownerHost);
    if (host === undefined || ownerEnvId === null || ownerThreadId === null || host.environmentId !== ownerEnvId) {
      return { status: "unknown", connectionState: null, lastCompleteOwnerListingAt: null, ownerListed: null };
    }
    const list = this.t3LaneOwnerLists.get(host.hostId);
    const completeList = list?.environmentId === ownerEnvId && list.completeThreadList ? list : undefined;
    const lastCompleteOwnerListingAt = completeList?.observedAt ?? null;
    const ownerListed = completeList?.observedAt != null ? completeList.threads.some(({ threadId }) => threadId === ownerThreadId) : null;
    const { connectionState } = host;
    const status = connectionState === "stale" ? "stale"
      : connectionState === "auth_expired" || connectionState === "disconnected" ? "unavailable"
      : connectionState === "connected" && !host.partialCoverage && ownerListed !== null ? "observed" : "unknown";
    return { status, connectionState, lastCompleteOwnerListingAt, ownerListed };
  }

  syncLaneOwnersFromT3(hostId: string, environmentId: string, threads: readonly T3LaneOwnerThread[],
    { completeThreadList = true, observedAt = null }: { completeThreadList?: boolean; observedAt?: string | null } = {}):
    { decisionId: string; laneSlug: string; previousOwnerAgent: string | null; nextOwnerAgent: string; reason: string }[] {
    this.t3LaneOwnerLists.set(hostId, { environmentId, threads, completeThreadList, observedAt });
    return this.transaction(() => {
      const hosts = this.listT3HostStates();
      // Wait for the initial listings before deciding that a title is unique.
      if (hosts.some((host) => host.connectionState === "connecting" || (host.connectionState === "connected"
        && this.t3LaneOwnerLists.get(host.hostId)?.environmentId !== host.environmentId))) return [];
      const online = new Map(hosts.filter((host) => host.connectionState === "connected")
        .map((host) => [host.hostId, host.environmentId]));
      const matches = new Map<string, string[]>();
      for (const [listedHost, list] of this.t3LaneOwnerLists) {
        if (listedHost !== hostId && online.get(listedHost) !== list.environmentId) continue;
        for (const thread of list.threads) {
          if (thread.archived || thread.settled || thread.parentThreadId !== null
            || thread.relationshipToParent !== null || thread.delegatedFrom) continue;
          const title = thread.title.trim().toLowerCase();
          const candidates = matches.get(title) ?? [];
          candidates.push(t3AgentId(listedHost, list.environmentId, thread.threadId));
          matches.set(title, candidates);
        }
      }
      const proposals: ReturnType<PlatformStore["syncLaneOwnersFromT3"]> = [];
      for (const lane of this.listLanes()) {
        if (lane.status !== "active") continue;
        const matchedTitle = lane.name.trim();
        const candidates = matches.get(matchedTitle.toLowerCase());
        if (candidates?.length !== 1) continue;
        const nextOwnerAgent = candidates[0]!;
        if (nextOwnerAgent === lane.ownerAgentId) continue;
        let reason = "lane has no assigned owner";
        if (lane.ownerAgentId) {
          const owner = this.getAgent(lane.ownerAgentId);
          if (owner?.connectorKind !== "t3") continue;
          const ownerList = this.t3LaneOwnerLists.get(owner.hostId);
          if (ownerList === undefined) continue;
          const ref = owner.externalRef;
          const slash = ref.indexOf("/");
          if (slash >= 0 && ref.slice(0, slash) !== ownerList.environmentId) continue;
          const threadId = slash >= 0 ? ref.slice(slash + 1) : ref;
          const previous = ownerList.threads.find((thread) => thread.threadId === threadId);
          if (previous === undefined ? !ownerList.completeThreadList : !previous.archived && !previous.settled) continue;
          reason = previous === undefined ? "previous owner thread is absent from complete T3 thread listing"
            : previous.archived ? "previous owner thread is archived" : "previous owner thread is settled";
        }
        const nextAgent = this.getAgent(nextOwnerAgent);
        if (nextAgent === null) continue;
        const pending = this.listDecisions({ status: "pending", laneId: lane.id });
        if (pending.some(({ evidence }) => typeof evidence === "object" && evidence !== null && !Array.isArray(evidence)
          && evidence.kind === "roster_owner_proposal" && evidence.previousOwnerAgentId === lane.ownerAgentId
          && evidence.proposedOwnerAgentId === nextOwnerAgent)) continue;
        const decision = this.createDecision({
          laneId: lane.id, authority: "chief_pm", category: "routine", urgency: "digest",
          requestedBy: "ostrom:t3-supervisor", title: `Proposed roster owner update for ${lane.slug}`,
          recommendation: `Verify the proposed owner, then use ostrom lane move ${lane.slug} if appropriate.`,
          evidence: { kind: "roster_owner_proposal", laneSlug: lane.slug, previousOwnerAgentId: lane.ownerAgentId,
            proposedOwnerAgentId: nextOwnerAgent, proposedHostId: nextAgent.hostId, proposedExternalRef: nextAgent.externalRef,
            matchedTitle, reason },
        });
        proposals.push({ decisionId: decision.id, laneSlug: lane.slug, previousOwnerAgent: lane.ownerAgentId, nextOwnerAgent, reason });
      }
      return proposals;
    });
  }

  updateLaneStatus(id: string, status: LaneStatus): Lane {
    return this.transaction(() => {
      const lane = this.getLaneById(id);
      if (lane === null) throw new PlatformNotFoundError(`lane ${id} not found`);
      return this.updateLane(lane.slug, { status });
    });
  }

  setGoal(input: SetGoalInput): Goal {
    nonEmpty(input.laneId, "laneId");
    nonEmpty(input.statement, "statement");
    nonEmpty(input.metricName, "metricName");
    number(input.metricTarget, "metricTarget");
    optionalNumber(input.metricCurrent, "metricCurrent");
    optionalText(input.metricUnit, "metricUnit");
    optionalText(input.metricSource, "metricSource");
    if (input.metricSource != null && !validMetricSource(input.metricSource)) {
      throw new PlatformValidationError("metricSource must be github:merged_prs:<owner>/<repo>, adoption:npm_7d:<package>, or ostrom:uptime_24h");
    }
    const id = input.id === undefined ? newId("goal") : input.id;
    nonEmpty(id, "id");
    const time = this.now();
    const week = input.weekStart === undefined ? weekOf(time) : input.weekStart;
    validateWeekStart(week);
    const weeklyPlan = encode(input.weeklyPlan ?? null, "weeklyPlan");
    const metricUnit = input.metricUnit ?? null;
    const approvedDecisionId = input.approvedDecisionId ?? null;
    return this.transaction(() => {
      this.validateLane(input.laneId);
      const previous = this.get<GoalRow>(`SELECT ${goalColumns} FROM goal WHERE lane_id = ? AND week_start = ?
        ORDER BY (completed_at IS NOT NULL), updated_at DESC, rowid DESC LIMIT 1`, input.laneId, week);
      const previousTitles = new Set(krTitles(previous !== null && previous.completedAt === null ? decode(previous.weeklyPlan) : null));
      for (const title of krTitles(input.weeklyPlan ?? null)) {
        if (!previousTitles.has(title) && invalidKrTitle(title)) {
          throw new PlatformValidationError(`KR title "${title}" must be at most 60 characters without weights, dates, or "[Portfolio Obj" prefix; put progress in current/target and schedule or actions in nextStep.`);
        }
      }
      if (approvedDecisionId !== null) {
        const decision = this.getDecision(approvedDecisionId);
        if (decision?.status !== "approved") {
          throw new PlatformValidationError(`decision ${approvedDecisionId} must be approved`);
        }
        if (decision.category !== "weekly_plan" || (decision.laneId !== null && decision.laneId !== input.laneId)) {
          throw new PlatformValidationError(`decision ${approvedDecisionId} must approve a weekly plan for this lane or the team`);
        }
        if (previous?.approvedDecisionId === approvedDecisionId
          && (previous.statement !== input.statement || previous.metricName !== input.metricName
            || previous.metricUnit !== metricUnit || (input.metricSource !== undefined && previous.metricSource !== input.metricSource)
            || previous.metricTarget !== input.metricTarget
            || !isDeepStrictEqual(decode(previous.weeklyPlan), decode(weeklyPlan)))) {
          throw new PlatformValidationError("a changed weekly plan requires a new approval");
        }
      }
      const row = this.write<GoalRow>(`INSERT INTO goal (id, lane_id, statement, metric_name, metric_unit, metric_source,
        metric_current, metric_target, week_start, weekly_plan_json, approved_decision_id, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (lane_id, week_start) WHERE completed_at IS NULL DO UPDATE SET statement = excluded.statement,
          metric_name = excluded.metric_name, metric_unit = excluded.metric_unit,
          metric_source = CASE WHEN ? THEN excluded.metric_source ELSE goal.metric_source END,
          metric_current = excluded.metric_current, metric_target = excluded.metric_target,
          weekly_plan_json = excluded.weekly_plan_json, approved_decision_id = excluded.approved_decision_id,
          updated_at = excluded.updated_at
        RETURNING ${goalColumns}`, id, input.laneId, input.statement, input.metricName, metricUnit,
      input.metricSource ?? null, input.metricCurrent ?? null, input.metricTarget, week, weeklyPlan, approvedDecisionId, time,
      Number(input.metricSource !== undefined));
      if (approvedDecisionId !== null) {
        upsertDecisionFollowUpGoal(this.db, () => [approvedDecisionId, row.id, time]);
      }
      return goalFromRow(row);
    });
  }

  createWeeklyPlanDraft(input: unknown) {
    const draft = readWeeklyPlanDraft(input, isoTimestamp);
    return this.transaction(() => {
      const lane = this.getLaneBySlug(draft.lane);
      if (lane === null) throw new PlatformNotFoundError(`lane ${draft.lane} not found`);
      const existing = this.get<WeeklyPlanRevisionRow & { planId: string }>(
        `SELECT ${weeklyPlanRevisionColumns}, plan_id AS planId FROM weekly_plan_revision WHERE author = ? AND request_id = ?`,
        draft.author, draft.requestId);
      if (existing !== null) {
        const canonical = weeklyPlanCanonical(draft, existing.planId, existing.revisionId, lane.id);
        if (canonical !== existing.canonical || draft.changeReason !== existing.changeReason) {
          throw new PlatformConflictError("weekly plan requestId already used with different input");
        }
        return weeklyPlanRevision(existing);
      }

      const head = this.get<WeeklyPlanHead>(`${weeklyPlanHeadQuery} WHERE p.lane_id = ? AND p.week_start = ?`,
        lane.id, draft.weekStart);
      const current = head?.revisionId ?? null;
      if (current !== draft.expectedRevisionId) {
        throw new PlatformConflictError(`weekly plan draft changed (current revision: ${current ?? "none"})`);
      }
      for (const { goalId, checkpointId } of draft.keyResults) {
        if (goalId !== null && this.get("SELECT id FROM goal WHERE id = ? AND lane_id = ? AND week_start = ?",
          goalId, lane.id, draft.weekStart) === null) {
          throw new PlatformValidationError("goalId must reference a goal for the plan lane and week");
        }
        if (checkpointId !== null && this.get("SELECT id FROM lane_checkpoints WHERE id = ? AND lane_id = ?",
          checkpointId, lane.id) === null) {
          throw new PlatformValidationError("checkpointId must reference a checkpoint for the plan lane");
        }
      }
      const planId = head?.planId ?? newId("plan");
      const revisionId = newId("rev");
      const canonical = weeklyPlanCanonical(draft, planId, revisionId, lane.id);
      if (head === null) {
        this.db.prepare("INSERT INTO weekly_plan (id, lane_id, week_start) VALUES (?, ?, ?)").run(planId, lane.id, draft.weekStart);
      }
      return weeklyPlanRevision(this.write<WeeklyPlanRevisionRow>(`INSERT INTO weekly_plan_revision
        (id, plan_id, predecessor_id, schema_version, digest, canonical_json, author, request_id, change_reason, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${weeklyPlanRevisionColumns}`,
      revisionId, planId, current, weeklyPlanSchemaVersion, sha256Hex(canonical), canonical,
      draft.author, draft.requestId, draft.changeReason, this.now()));
    });
  }

  listWeeklyPlans(week: string | null, laneSlug: string | null, limit: number, cursor: string | null) {
    const weekStart = weeklyPlanWeek(week);
    if (!Number.isInteger(limit) || limit < 1 || limit > weeklyPlanPageLimit) {
      throw new PlatformValidationError(`limit must be an integer from 1 to ${weeklyPlanPageLimit}`);
    }
    return this.transaction(() => {
      const lane = laneSlug === null ? null : this.getLaneBySlug(laneSlug);
      if (laneSlug !== null && lane === null) throw new PlatformNotFoundError(`lane ${laneSlug} not found`);
      const { revisions, roster } = this.get<{ revisions: number; roster: number }>(`SELECT
        (SELECT coalesce(max(sequence), 0) FROM weekly_plan_revision) AS revisions,
        generation AS roster FROM roster_meta WHERE id = 1`)!;
      const generation = `${revisions}:${roster}`;
      let after = "";
      if (cursor !== null) {
        if (!/^[A-Za-z0-9_-]{1,256}$/.test(cursor)) throw new PlatformValidationError("invalid weekly plan cursor");
        const [cursorWeek, cursorLane, cursorGeneration, cursorAfter, ...extra] =
          Buffer.from(cursor, "base64url").toString("utf8").split("|");
        if (extra.length > 0 || cursorWeek !== weekStart || cursorLane !== (laneSlug ?? "")
          || !cursorGeneration || !cursorAfter) throw new PlatformValidationError("invalid weekly plan cursor for this query");
        pathIdentifier(cursorAfter, "weekly plan cursor position");
        if (cursorGeneration !== generation) {
          throw new PlatformConflictError("weekly plan results changed; restart listing without the cursor");
        }
        after = cursorAfter;
      }
      const rows = this.all<WeeklyPlanHead>(`${weeklyPlanHeadQuery}
        WHERE p.week_start = ? AND p.id > ? ${lane === null ? "" : "AND p.lane_id = ?"}
        ORDER BY p.id LIMIT ?`, weekStart, after, ...(lane === null ? [] : [lane.id]), limit + 1);
      const plans = rows.slice(0, limit).map(weeklyPlanSummary);
      const nextCursor = rows.length > limit
        ? Buffer.from([weekStart, laneSlug ?? "", generation, plans.at(-1)!.planId].join("|")).toString("base64url")
        : null;
      return { weekStart, generation, plans, nextCursor };
    }, "read");
  }

  showWeeklyPlan(planId: string, revisionId: string | null = null) {
    pathIdentifier(planId, "plan ID");
    if (revisionId !== null) pathIdentifier(revisionId, "revision ID");
    return this.transaction(() => {
      const head = this.get<WeeklyPlanHead>(`${weeklyPlanHeadQuery} WHERE p.id = ?`, planId);
      if (head === null) throw new PlatformNotFoundError("weekly plan not found");
      const row = this.get<WeeklyPlanRevisionRow>(`SELECT ${weeklyPlanRevisionColumns}
        FROM weekly_plan_revision WHERE plan_id = ? AND id = ?`, planId, revisionId ?? head.revisionId);
      if (row === null) throw new PlatformNotFoundError("weekly plan revision not found");
      return { ...weeklyPlanSummary(head), revision: weeklyPlanRevision(row) };
    }, "read");
  }

  completeGoal(laneId: string, { weekStart, metricCurrent }: CompleteGoalOptions = {}): Goal {
    nonEmpty(laneId, "laneId");
    if (weekStart !== undefined) validateWeekStart(weekStart);
    optionalNumber(metricCurrent, "metricCurrent");
    const time = this.now();
    return this.transaction(() => {
      const row = this.get<GoalRow>(`UPDATE goal SET completed_at = ?, updated_at = ?,
        metric_current = CASE WHEN ? THEN ? ELSE metric_current END
        WHERE id = (
          SELECT id FROM goal WHERE lane_id = ? AND completed_at IS NULL AND week_start = coalesce(?, week_start)
          ORDER BY week_start DESC, updated_at DESC, rowid DESC LIMIT 1
        ) RETURNING ${goalColumns}`, time, time, Number(metricCurrent !== undefined), metricCurrent ?? null,
      laneId, weekStart ?? null);
      if (row === null) throw new PlatformNotFoundError(`no open goal for lane ${laneId}`);
      this.db.prepare(`UPDATE policy_event SET resolved_at = ?
        WHERE rule_code = 'goal_stale' AND dedupe_key = ? AND resolved_at IS NULL`).run(time, goalStaleKey(laneId, row.id));
      this.db.prepare(`UPDATE policy_event SET resolved_at = ?
        WHERE rule_code = 'goal_exceeded_unclosed' AND dedupe_key = ? AND resolved_at IS NULL`)
        .run(time, `goal-exceeded:${laneId}:${row.id}`);
      return goalFromRow(row);
    });
  }

  assertLaneOwnerThread(
    slug: string, callerThread: string, { laneId, laneSlug }: GoalLaneReference = {}, exact = false,
  ): Lane {
    nonEmpty(callerThread, "callerThread");
    if (callerThread !== callerThread.trim()) throw new PlatformValidationError("callerThread must be trimmed");
    const lane = this.getLaneBySlug(slug);
    if (lane === null) throw new PlatformNotFoundError(`lane ${slug} not found`);
    if ((laneId !== undefined && laneId !== lane.id) || (laneSlug !== undefined && laneSlug !== lane.slug)) {
      throw new PlatformForbiddenError(`goal request lane does not match route lane ${slug}`);
    }
    const owner = lane.ownerAgentId === null ? null : this.getAgent(lane.ownerAgentId);
    if (owner === null) throw new PlatformForbiddenError(`lane ${slug} has no registered owner agent`);
    const ref = owner.externalRef;
    const slash = ref.indexOf("/");
    const threadId = slash >= 0 ? ref.slice(slash + 1) : ref;
    if (callerThread !== ref && (exact || callerThread !== threadId)) {
      throw new PlatformForbiddenError(`callerThread does not match the owner of lane ${slug}`);
    }
    return lane;
  }

  laneForOwnerThread(callerThread: string, exact = false): Lane {
    nonEmpty(callerThread, "callerThread");
    if (callerThread !== callerThread.trim()) throw new PlatformValidationError("callerThread must be trimmed");
    const matches = this.listLanes().filter((lane) => {
      const owner = lane.ownerAgentId === null ? null : this.getAgent(lane.ownerAgentId);
      if (owner === null) return false;
      const ref = owner.externalRef;
      if (exact) return callerThread === ref;
      const slash = ref.indexOf("/");
      const threadId = slash >= 0 ? ref.slice(slash + 1) : ref;
      return callerThread === threadId || callerThread === ref;
    });
    if (matches.length !== 1) throw new PlatformForbiddenError("caller thread must identify exactly one owned lane");
    return matches[0]!;
  }

  addCheckpointAsOwner(callerThread: string, input: AddCheckpointInput & { laneSlug?: string; callerEnvironment?: string | undefined }): LaneCheckpoint {
    return this.transaction(() => {
      const { callerEnvironment, laneSlug } = input;
      const { kind, summary, ownerLine, refId, evidenceJson } = validateCheckpointWriteInput(callerThread, input, callerEnvironment);
      // Legacy calls without an environment can match a bare thread ID.
      const qualified = callerThread.includes("/");
      const exact = callerEnvironment !== undefined || qualified;
      const ownerRef = callerEnvironment !== undefined && !qualified
        ? `${callerEnvironment}/${callerThread}` : callerThread;
      const lane = laneSlug === undefined ? this.laneForOwnerThread(ownerRef, exact)
        : this.assertLaneOwnerThread(laneSlug, ownerRef, {}, exact);
      const id = newId("chk");
      const createdAt = this.now();
      this.db.prepare(`INSERT INTO lane_checkpoints (id, lane_id, kind, summary, owner_line, evidence_json, ref_id, actor_thread, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, lane.id, kind, summary, ownerLine, evidenceJson, refId, callerThread, createdAt);
      return checkpointFromRow(this.write<CheckpointRow>(`SELECT ${checkpointColumns}
        FROM lane_checkpoints c JOIN lane l ON l.id = c.lane_id WHERE c.id = ?`, id));
    });
  }

  getCheckpoint(id: string): (LaneCheckpoint & { pullRequestUrl: string | null }) | null {
    pathIdentifier(id, "checkpoint ID");
    const row = this.get<CheckpointRow>(`SELECT ${checkpointColumns} FROM lane_checkpoints c
      JOIN lane l ON l.id = c.lane_id WHERE c.id = ?`, id);
    if (row === null) return null;
    const checkpoint = checkpointFromRow(row);
    const pr = checkpointPr(checkpointEvidenceFields(checkpoint.evidence), checkpoint.refId, checkpoint.evidence);
    return { ...checkpoint, pullRequestUrl: pr ? `https://github.com/${pr.repository}/pull/${pr.number}` : null };
  }

  listHomeShipments(since: string, until: string, limit: number): HomeShipment[] {
    const rows = this.db.prepare(`SELECT ${checkpointColumns} FROM lane_checkpoints c
      JOIN lane l ON l.id = c.lane_id WHERE c.kind = 'shipped' AND c.created_at >= ? AND c.created_at <= ?
      ORDER BY c.created_at DESC, c.id DESC`).iterate(since, until);
    const byMerge = new Map<string, HomeShipment>();
    const items: HomeShipment[] = [];
    for (const row of rows) {
      const { id, laneSlug, laneName, createdAt, ownerLine, evidence, refId } = checkpointFromRow(row as unknown as CheckpointRow);
      const fields = checkpointEvidenceFields(evidence);
      const pr = checkpointPr(fields, refId, evidence);
      const merge = pr && this.get<{ mergeSha: string | null; title: string | null }>(
        "SELECT merge_sha AS mergeSha, title FROM github_merged_pr WHERE pr_host = 'github.com' AND repository = ? AND number = ?",
        pr.repository, pr.number);
      const observedSha = canonicalMergeSha(merge?.mergeSha);
      const claimedSha = canonicalMergeSha(fields.mergeSha)
        ?? canonicalMergeSha(fields.mergeCommitSha) ?? canonicalMergeSha(fields.merge_commit_sha);
      const mergeIdentity: HomeShipment["mergeIdentity"] = observedSha !== null ? ["merge", observedSha]
        : claimedSha !== null ? ["lane-merge", laneSlug, claimedSha] : null;
      const mergeKey = mergeIdentity === null ? null : JSON.stringify(mergeIdentity);
      const previous = mergeKey === null ? undefined : byMerge.get(mergeKey);
      if (previous) {
        previous.checkpointIds.push(id);
        continue;
      }
      if (items.length >= limit) continue;

      let line = readableOwnerTitle(ownerLine);
      if (line === null && pr) {
        const linked = this.get<{ title: string }>(`SELECT title FROM t3_thread_pr WHERE lower(pr_host) = 'github.com'
          AND lower(repository) = ? AND number = ? AND title IS NOT NULL ORDER BY host_id, thread_id LIMIT 1`,
        pr.repository, pr.number);
        line = readableCheckpointPrTitle(merge?.title ?? null) ?? readableCheckpointPrTitle(linked?.title ?? null);
      }
      if (line === null) continue;
      const item = { id, laneSlug, laneName, ownerLine: line, createdAt, mergeIdentity, checkpointIds: [id] };
      if (mergeKey !== null) byMerge.set(mergeKey, item);
      items.push(item);
    }
    return items;
  }

  rememberHostIncidents(incidents: readonly HostIncident[], since: string): void {
    this.transaction(() => {
      const insert = this.db.prepare(`INSERT INTO recent_host_incident (id, name, host, lane, severity, summary, starts_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET summary = excluded.summary
        WHERE excluded.summary IS NOT NULL AND excluded.summary IS NOT recent_host_incident.summary`);
      for (const { id, name, host, lane, severity, summary, startsAt } of incidents) {
        if (startsAt >= since) insert.run(id, name, host, lane ?? null, severity, summary, startsAt);
      }
      this.db.prepare("DELETE FROM recent_host_incident WHERE starts_at < ?").run(since);
    });
  }

  listHostIncidents(since: string, until: string, limit: number): HostIncident[] {
    return this.all<HostIncident>(`SELECT id, name, host, lane, severity, summary, starts_at AS startsAt
      FROM recent_host_incident WHERE starts_at BETWEEN ? AND ? ORDER BY starts_at DESC, id LIMIT ?`, since, until, limit);
  }

  getHostIncident(id: string): HostIncident | null {
    return this.get<HostIncident>(`SELECT id, name, host, lane, severity, summary, starts_at AS startsAt
      FROM recent_host_incident WHERE id = ?`, id);
  }

  getAlertCondition(source: string, labels: AlertConditionObservation["labels"]): AlertCondition | null {
    const row = this.get<Omit<AlertCondition, "annotations"> & { annotationsJson: string | null }>(
      `SELECT starts_at AS startsAt, count, last_seen AS lastSeen, resolved_at AS resolvedAt,
        annotations_json AS annotationsJson FROM alert_condition WHERE source = ? AND condition_key = ?`,
      source, alertConditionKey(labels));
    if (row === null) return null;
    const { annotationsJson, ...condition } = row;
    return { ...condition, annotations: annotationsJson === null ? null : JSON.parse(annotationsJson) };
  }

  recordAlertCondition(observation: AlertConditionObservation): void {
    const { source, labels, status } = observation;
    nonEmpty(source, "alert source");
    const key = alertConditionKey(labels);
    const startsAt = alertEvidenceTime(observation.startsAt);
    const evidenceAt = alertEvidenceTime(status === "resolved" ? observation.resolvedAt
      : observation.observedAt ?? observation.startsAt);
    if (evidenceAt < startsAt) throw new PlatformValidationError("alert evidence precedes the occurrence");

    this.transaction(() => {
      const current = this.get<Pick<AlertCondition, "startsAt" | "resolvedAt">>(`SELECT starts_at AS startsAt,
        resolved_at AS resolvedAt FROM alert_condition WHERE source = ? AND condition_key = ?`, source, key);
      if (current && (startsAt < current.startsAt || (startsAt === current.startsAt && current.resolvedAt !== null))) return;

      // Only an open current occurrence needs receipts. Its exact replays may arrive in any order.
      if (current && (startsAt > current.startsAt || status === "resolved")) {
        this.db.prepare("DELETE FROM alert_condition_evidence WHERE source = ? AND condition_key = ?").run(source, key);
      }
      if (!current || startsAt > current.startsAt) {
        this.db.prepare(`INSERT INTO alert_condition (source, condition_key, starts_at) VALUES (?, ?, ?)
          ON CONFLICT (source, condition_key) DO UPDATE SET starts_at = excluded.starts_at,
            count = 0, last_seen = NULL, resolved_at = NULL, annotations_json = NULL`).run(source, key, startsAt);
      }
      if (status === "resolved") {
        this.db.prepare("UPDATE alert_condition SET resolved_at = ? WHERE source = ? AND condition_key = ?")
          .run(evidenceAt, source, key);
        return;
      }

      // The occurrence start establishes the first firing. Further firings need their own source time.
      if (current?.startsAt === startsAt && observation.observedAt === undefined) return;

      const receipt = this.db.prepare(`INSERT INTO alert_condition_evidence (source, condition_key, evidence_key)
        VALUES (?, ?, ?) ON CONFLICT DO NOTHING`).run(source, key, evidenceAt);
      if (receipt.changes === 0) return;
      const annotationsJson = canonicalJson(observation.annotations ?? {});
      this.db.prepare(`UPDATE alert_condition SET count = count + 1,
        annotations_json = CASE WHEN last_seen IS NULL OR ? > last_seen THEN ? ELSE annotations_json END,
        last_seen = max(coalesce(last_seen, ?), ?) WHERE source = ? AND condition_key = ?`)
        .run(evidenceAt, annotationsJson, evidenceAt, evidenceAt, source, key);
    });
  }

  recentSeenKeys(viewer: string, keys: readonly string[]): Set<string> {
    return new Set(this.all<{ key: string }>(`SELECT event_key AS key FROM recent_seen WHERE viewer = ?
      AND event_key IN (SELECT value FROM json_each(?))`, viewer, JSON.stringify(keys)).map(({ key }) => key));
  }

  markRecentSeen(viewer: string, keys: readonly string[]): void {
    this.transaction(() => {
      const insert = this.db.prepare(`INSERT INTO recent_seen (viewer, event_key, seen_at) VALUES (?, ?, ?)
        ON CONFLICT DO NOTHING`);
      const at = this.now();
      for (const key of keys) insert.run(viewer, key, at);
    });
  }

  listCheckpoints({ laneSlug, kind, since, refId, limit = 50 }: {
    laneSlug?: string | undefined; kind?: string | undefined; since?: string | undefined;
    refId?: string | undefined; limit?: number | undefined;
  } = {}): LaneCheckpoint[] {
    number(limit, "limit", { integer: true, min: 1, max: 200 });
    const filters: string[] = [];
    const params: SQLInputValue[] = [];
    if (laneSlug !== undefined) {
      pathIdentifier(laneSlug, "lane slug");
      filters.push("l.slug = ?");
      params.push(laneSlug);
    }
    if (kind !== undefined) {
      choice(kind, checkpointKinds, "kind");
      filters.push("c.kind = ?");
      params.push(kind);
    }
    if (since !== undefined) {
      filters.push("c.created_at >= ?");
      params.push(isoTimestamp(since, "since"));
    }
    if (refId !== undefined) {
      nonEmpty(refId, "ref");
      filters.push("c.ref_id = ?");
      params.push(refId);
    }
    return this.all<CheckpointRow>(`SELECT ${checkpointColumns}
      FROM lane_checkpoints c JOIN lane l ON l.id = c.lane_id
      ${filters.length === 0 ? "" : `WHERE ${filters.join(" AND ")}`}
      ORDER BY c.created_at DESC, c.id DESC LIMIT ?`, ...params, limit).map(checkpointFromRow);
  }

  createAnnouncementAsOwner(callerThread: string, {
    title, body, scopeLanes = [], priority = "info", evidence, expiresAt,
  }: CreateAnnouncementInput): Announcement {
    return this.transaction(() => {
      const lane = this.laneForOwnerThread(callerThread);
      nonEmpty(title, "title");
      nonEmpty(body, "body");
      choice(priority, announcementPriorities, "priority");
      if (!Array.isArray(scopeLanes)) throw new PlatformValidationError("scopeLanes must be an array of lane slugs");
      const targets = scopeLanes.length === 1 && scopeLanes[0] === "all" ? [] : [...new Set(scopeLanes)];
      for (const slug of targets) {
        if (this.getLaneBySlug(slug) === null) throw new PlatformValidationError(`unknown lane slug ${slug}`);
      }
      const until = expiresAt === undefined ? null : isoTimestamp(expiresAt, "expiresAt");
      const id = newId("ann");
      const createdAt = this.now();
      this.db.prepare(`INSERT INTO announcements (id, title, body, scope_lanes_json, priority, author_lane_id, author_thread,
        evidence_json, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, title.trim(), body.trim(),
        encode(targets, "scopeLanes"), priority, lane.id, callerThread,
        evidence === undefined ? null : encode(evidence, "evidence"), until, createdAt);
      // Authors have already read their own announcements, including those addressed to other lanes.
      this.db.prepare("INSERT INTO announcement_reads (announcement_id, lane_id, read_at) VALUES (?, ?, ?)")
        .run(id, lane.id, createdAt);
      return announcementFromRow(this.write<AnnouncementRow>(`${announcementSelect} WHERE a.id = ?`, id), lane);
    });
  }

  listAnnouncements({ laneSlug, callerThread, unreadOnly = false, includeExpired = false, limit = 50, now = this.now() }: {
    laneSlug?: string | undefined; callerThread?: string | undefined; unreadOnly?: boolean; includeExpired?: boolean;
    limit?: number | undefined; now?: string;
  } = {}): Announcement[] {
    number(limit, "limit", { integer: true, min: 1, max: 200 });
    optionalBoolean(unreadOnly, "unreadOnly");
    optionalBoolean(includeExpired, "includeExpired");
    let lane = callerThread === undefined ? null : this.laneForOwnerThread(callerThread);
    if (laneSlug !== undefined) {
      if (lane !== null && lane.slug !== laneSlug) throw new PlatformForbiddenError("lane does not match caller lane");
      lane ??= this.getLaneBySlug(laneSlug);
      if (lane === null) throw new PlatformNotFoundError(`lane ${laneSlug} not found`);
    }
    if (unreadOnly && lane === null) throw new PlatformValidationError("unread announcements require a lane or callerThread");

    const filters: string[] = [];
    const params: SQLInputValue[] = [];
    if (!includeExpired) {
      filters.push("(a.expires_at IS NULL OR a.expires_at > ?)");
      params.push(isoTimestamp(now, "now"));
    }
    if (lane !== null) {
      filters.push(`((a.scope_lanes_json = '[]' AND ?) OR EXISTS (
        SELECT 1 FROM json_each(a.scope_lanes_json) WHERE value = ?))`);
      params.push(Number(lane.status === "active"), lane.slug);
      if (unreadOnly) {
        filters.push("NOT EXISTS (SELECT 1 FROM announcement_reads r WHERE r.announcement_id = a.id AND r.lane_id = ?)");
        params.push(lane.id);
      }
    }
    return this.all<AnnouncementRow>(`${announcementSelect}
      ${filters.length === 0 ? "" : `WHERE ${filters.join(" AND ")}`}
      ORDER BY a.created_at DESC, a.id DESC LIMIT ?`, ...params, limit).map((row) => announcementFromRow(row, lane));
  }

  markAnnouncementReadAsOwner(announcementId: string, callerThread: string): Announcement {
    return this.transaction(() => {
      const lane = this.laneForOwnerThread(callerThread);
      pathIdentifier(announcementId, "announcement id");
      if (this.get("SELECT id FROM announcements WHERE id = ?", announcementId) === null) {
        throw new PlatformNotFoundError(`announcement ${announcementId} not found`);
      }
      this.db.prepare(`INSERT INTO announcement_reads (announcement_id, lane_id, read_at) VALUES (?, ?, ?)
        ON CONFLICT (announcement_id, lane_id) DO NOTHING`).run(announcementId, lane.id, this.now());
      return announcementFromRow(this.write<AnnouncementRow>(`${announcementSelect} WHERE a.id = ?`, announcementId), lane);
    });
  }

  createDecisionAsOwner(callerThread: string, input: Omit<CreateDecisionInput, "laneId" | "requestedBy"> & {
    laneId?: string | null; laneSlug?: string; requestedBy?: string;
  }): Decision {
    const lane = input.laneSlug === undefined ? this.laneForOwnerThread(callerThread)
      : this.assertLaneOwnerThread(input.laneSlug, callerThread);
    if (input.laneId !== undefined && input.laneId !== lane.id) {
      throw new PlatformForbiddenError("decision lane does not match caller lane");
    }
    if (input.requestedBy !== undefined && input.requestedBy !== callerThread && input.requestedBy !== lane.slug) {
      throw new PlatformForbiddenError("requestedBy must identify the caller lane or thread");
    }
    return this.createDecision({ ...input, laneId: lane.id, requestedBy: input.requestedBy ?? callerThread });
  }

  resolveDecisionAsOwner(id: string, callerThread: string, status: "resolved" | "retracted", note?: string): Decision {
    choice(status, ["resolved", "retracted"], "status");
    nonEmpty(callerThread, "callerThread");
    optionalText(note, "note");
    const lane = this.laneForOwnerThread(callerThread);
    return this.transaction(() => {
      const decision = this.getDecision(id);
      if (decision === null) throw new PlatformNotFoundError(`decision ${id} not found`);
      if (decision.laneId !== lane.id) {
        throw new PlatformForbiddenError("decision does not belong to caller lane");
      }
      this.assertGenericDecisionWrite(decision);
      if (decision.status !== "pending") throw new DecisionStateError(id, decision.status, "resolve");
      const time = this.now();
      updateDecisionAnswer(this.db, () => [status, callerThread, encode(note ?? null, "answer"), note ?? null, time, id]);
      this.appendDecisionEvent(id, "answered", callerThread,
        { source: "lane_self", note: note ?? null }, time);
      return this.getDecision(id)!;
    });
  }

  setGoalAsOwner(slug: string, callerThread: string, input: Omit<SetGoalInput, "laneId"> & GoalLaneReference): { goal: Goal; audit: GoalAuditEvent } {
    return this.transaction(() => {
      const lane = this.assertLaneOwnerThread(slug, callerThread, input);
      const goal = this.setGoal({ ...input, laneId: lane.id });
      return { goal, audit: this.appendGoalAudit(goal, "set", callerThread) };
    });
  }

  completeGoalAsOwner(slug: string, callerThread: string, options?: CompleteGoalOptions & GoalLaneReference): { goal: Goal; audit: GoalAuditEvent } {
    return this.transaction(() => {
      const lane = this.assertLaneOwnerThread(slug, callerThread, options);
      const goal = this.completeGoal(lane.id, options);
      return { goal, audit: this.appendGoalAudit(goal, "complete", callerThread) };
    });
  }

  private appendGoalAudit(goal: Goal, action: GoalAuditEvent["action"], callerThread: string): GoalAuditEvent {
    const { statement, metricName, metricUnit, metricSource, metricCurrent, metricTarget, weekStart, completedAt } = goal;
    const detail = { statement, metricName, metricUnit, metricSource, metricCurrent, metricTarget, weekStart, completedAt };
    const row = this.write<GoalAuditRow>(`INSERT INTO goal_audit_log (lane_id, goal_id, action, caller_thread, detail_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?) RETURNING ${goalAuditColumns}`, goal.laneId, goal.id, action, callerThread,
    encode(detail, "detail"), goal.updatedAt);
    return { ...row, detail };
  }

  listGoalAuditEvents(laneId?: string, limit = -1): GoalAuditEvent[] {
    return this.all<GoalAuditRow>(`SELECT ${goalAuditColumns} FROM goal_audit_log
      WHERE lane_id = coalesce(?, lane_id) ORDER BY id DESC LIMIT ?`, laneId ?? null, limit)
      .map((row) => ({ ...row, detail: decode(row.detail) }));
  }

  getLatestGoal(laneId: string): Goal | null {
    const row = this.get<GoalRow>(`SELECT ${goalColumns} FROM goal WHERE lane_id = ?
      ORDER BY (completed_at IS NOT NULL), week_start DESC, updated_at DESC, rowid DESC LIMIT 1`, laneId);
    return row === null ? null : goalFromRow(row);
  }

  listGoals(laneId?: string): Goal[] {
    const select = `SELECT ${goalColumns} FROM goal`;
    const order = "ORDER BY week_start DESC, (completed_at IS NOT NULL), updated_at DESC, rowid DESC, id DESC";
    const rows = laneId === undefined ? this.all<GoalRow>(`${select} ${order}`)
      : this.all<GoalRow>(`${select} WHERE lane_id = ? ${order}`, laneId);
    return rows.map(goalFromRow);
  }

  listRecentMergedPrs(since: string, repository: string | readonly string[], limit = 10): { repository: string; number: number; title: string; mergedAt: string }[] {
    const repositories = typeof repository === "string" ? [repository.toLowerCase()] : [...new Set(repository.map((name) => name.toLowerCase()))];
    if (repositories.length === 0) return [];
    const matches = repositories.map(() => "(lower(m.repository) = ? OR lower(substr(m.repository, instr(m.repository, '/') + 1)) = ?)").join(" OR ");
    const params = repositories.flatMap((name) => [name, name]);
    return this.all(`SELECT m.repository, m.number,
        coalesce((SELECT t.title FROM t3_thread_pr AS t WHERE lower(t.pr_host) = lower(m.pr_host)
          AND lower(t.repository) = lower(m.repository) AND t.number = m.number ORDER BY t.host_id, t.thread_id LIMIT 1),
          'PR #' || m.number) AS title, m.merged_at AS mergedAt
      FROM github_merged_pr AS m WHERE m.merged_at >= ? AND (${matches})
      ORDER BY m.merged_at DESC, m.repository, m.number DESC LIMIT ?`, since, ...params, limit);
  }

  evaluateGoalMetricSource(goal: Goal, options?: { availabilityUptime24h?: number | null; availabilityObservedAt?: string | null }): GoalMetricInput {
    const source = goal.metricSource;
    if (!source) return { metricInputStatus: "unconfigured", measuredMetric: null };
    function measurement(value: number | null, observedAt: string | null, missingReason: string): GoalMetricInput {
      const measuredMetric = { source: source!, value, observedAt };
      return value === null ? { metricInputStatus: "unavailable", metricInputReason: missingReason, measuredMetric }
        : { metricInputStatus: "observed", measuredMetric };
    }
    if (source === "ostrom:uptime_24h") return measurement(options?.availabilityUptime24h ?? null,
      options?.availabilityObservedAt ?? null, "No uptime measurement for the last 24 hours");
    const github = /^github:merged_prs:(.+)$/.exec(source);
    if (github !== null) {
      const since = `${goal.weekStart}T00:00:00.000Z`;
      const row = this.get<{ value: number; observedAt: string | null }>(`SELECT count(*) AS value, max(merged_at) AS observedAt
        FROM github_merged_pr WHERE repository = ? AND merged_at >= ?`, github[1]!.toLowerCase(), since)!;
      return { metricInputStatus: "observed", measuredMetric: { source, value: row.value, observedAt: row.observedAt } };
    }
    const npm = /^adoption:npm_7d:(.+)$/.exec(source);
    if (npm !== null) {
      const row = this.get<{ value: number | null; observedAt: string | null }>(`SELECT npm_downloads_7d AS value, captured_at AS observedAt
        FROM adoption_snapshot WHERE npm_package = ? ORDER BY captured_at DESC, snapshot_date DESC LIMIT 1`, npm[1]!);
      return measurement(row?.value ?? null, row?.observedAt ?? null, "No adoption snapshot with a download count");
    }
    return { metricInputStatus: "unavailable", metricInputReason: "Unsupported metric source", measuredMetric: null };
  }

  listPolicyRules(): PolicyRule[] {
    return this.all<PolicyRuleRow>(`SELECT id, code, source_ref AS sourceRef, mode,
      params_json AS params, enabled, updated_at AS updatedAt FROM policy_rule ORDER BY code`)
      .map((row) => ({ ...row, params: decode(row.params), enabled: row.enabled === 1 }));
  }

  recordPolicyEvent(input: RecordPolicyEventInput): PolicyEvent {
    const id = input.id === undefined ? newId("pol") : input.id;
    nonEmpty(id, "id");
    nonEmpty(input.ruleCode, "ruleCode");
    nonEmpty(input.summary, "summary");
    this.validateLane(input.laneId);
    const row = this.write<PolicyEventRow>(`INSERT INTO policy_event (id, rule_code, lane_id, summary, detail_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?) RETURNING ${policyEventColumns}`,
    id, input.ruleCode, input.laneId ?? null, input.summary, encode(input.detail ?? null, "detail"), this.now());
    return { ...row, detail: decode(row.detail) };
  }

  listPolicyEvents(filter: { ruleCode?: string | undefined; laneId?: string | undefined; limit?: number | undefined } = {}): PolicyEvent[] {
    return this.all<PolicyEventRow>(`SELECT ${policyEventColumns} FROM policy_event
      WHERE rule_code = coalesce(?, rule_code) AND (? IS NULL OR lane_id = ?)
      ORDER BY created_at DESC, rowid DESC LIMIT ?`, filter.ruleCode ?? null, filter.laneId ?? null, filter.laneId ?? null, filter.limit ?? -1)
      .map((row) => ({ ...row, detail: decode(row.detail) }));
  }

  listRecentOwnerAlerts(since: string, limit: number, until?: string): (PolicyEvent & { resolvedAt: string | null })[] {
    return this.all<PolicyEventRow & { resolvedAt: string | null }>(`SELECT ${policyEventColumns}, resolved_at AS resolvedAt FROM policy_event
      WHERE (created_at >= ? AND (? IS NULL OR created_at <= ?))
        OR (resolved_at >= ? AND (? IS NULL OR resolved_at <= ?))
      ORDER BY max(created_at, coalesce(resolved_at, created_at)) DESC, rowid DESC`,
    since, until ?? null, until ?? null, since, until ?? null, until ?? null)
      .map((row) => ({ ...row, detail: decode(row.detail) }))
        .filter(isOwnerPageAlert).slice(0, limit);
  }

  getOwnerIncident(id: string): (PolicyEvent & { resolvedAt: string | null }) | null {
    const row = this.get<PolicyEventRow & { resolvedAt: string | null }>(`SELECT ${policyEventColumns},
      resolved_at AS resolvedAt FROM policy_event WHERE id = ?`, id);
    if (row === null) return null;
    const event = { ...row, detail: decode(row.detail) };
    return isOwnerPageAlert(event) ? event : null;
  }

  recordFriction(input: RecordFrictionInput): FrictionEntry {
    const id = input.id === undefined ? newId("fric") : input.id;
    const status = input.status === undefined ? "open" : input.status;
    nonEmpty(id, "id");
    nonEmpty(input.summary, "summary");
    choice(input.kind, frictionKinds, "kind");
    choice(status, frictionStatuses, "status");
    optionalFrictionDate(input.dueDate, "dueDate");
    optionalFrictionDate(input.retroDate, "retroDate");
    optionalText(input.ruleCode, "ruleCode");
    this.validateLane(input.laneId);
    return this.write<FrictionEntry>(`INSERT INTO friction_entry
      (id, kind, summary, status, lane_id, rule_code, created_at, due_date, retro_date)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${frictionColumns}`,
    id, input.kind, input.summary, status, input.laneId ?? null, input.ruleCode ?? null, this.now(),
    input.dueDate ?? null, input.retroDate ?? null);
  }

  listFriction({ status, kind, laneId, limit }: {
    status?: FrictionStatus; kind?: FrictionKind; laneId?: string; limit?: number | undefined;
  } = {}): FrictionEntry[] {
    if (status !== undefined) choice(status, frictionStatuses, "status");
    if (kind !== undefined) choice(kind, frictionKinds, "kind");
    return this.all<FrictionEntry>(`SELECT ${frictionColumns} FROM friction_entry
      WHERE status = coalesce(?, status) AND kind = coalesce(?, kind)
        AND (? IS NULL OR lane_id = ?)
      ORDER BY created_at DESC, rowid DESC LIMIT ?`, status ?? null, kind ?? null, laneId ?? null, laneId ?? null, limit ?? -1);
  }

  updateFriction(id: string, { status, kind, dueDate, retroDate, summary }: UpdateFrictionInput): FrictionEntry {
    nonEmpty(id, "id");
    if ([status, kind, dueDate, retroDate, summary].every((value) => value === undefined)) {
      throw new PlatformValidationError("at least one friction update field is required");
    }
    if (status !== undefined) choice(status, frictionStatuses, "status");
    if (kind !== undefined) choice(kind, frictionKinds, "kind");
    if (summary !== undefined) nonEmpty(summary, "summary");
    optionalFrictionDate(dueDate, "dueDate");
    optionalFrictionDate(retroDate, "retroDate");
    const row = this.get<FrictionEntry>(`UPDATE friction_entry
      SET status = coalesce(?, status), kind = coalesce(?, kind), summary = coalesce(?, summary),
        due_date = CASE WHEN ? THEN ? ELSE due_date END,
        retro_date = CASE WHEN ? THEN ? ELSE retro_date END
      WHERE id = ? RETURNING ${frictionColumns}`,
    status ?? null, kind ?? null, summary ?? null,
    Number(dueDate !== undefined), dueDate ?? null, Number(retroDate !== undefined), retroDate ?? null, id);
    if (row === null) throw new PlatformNotFoundError(`friction entry ${id} not found`);
    return row;
  }

  listStaleRetroActions(): FrictionEntry[] {
    return this.all<FrictionEntry>(`SELECT ${frictionColumns} FROM friction_entry
      WHERE kind = 'retro_action' AND status = 'open' AND retro_date IS NOT NULL
        AND retro_date < (SELECT max(retro_date) FROM friction_entry WHERE kind = 'retro_action' AND retro_date IS NOT NULL)
      ORDER BY retro_date ASC, due_date ASC, id ASC`);
  }

  countOwnerInterventionsByDay(sinceIso?: string): { day: string; count: number }[] {
    const since = sinceIso === undefined ? null : new Date(sinceIso);
    if (since !== null && !Number.isFinite(since.getTime())) throw new PlatformValidationError("invalid sinceIso");
    return this.all<{ day: string; count: number }>(`SELECT substr(created_at, 1, 10) AS day, count(*) AS count
      FROM friction_entry WHERE kind = 'owner_intervention' AND (? IS NULL OR created_at >= ?)
      GROUP BY day ORDER BY day`, since?.toISOString() ?? null, since?.toISOString() ?? null);
  }

  countOwnerQuestionCardsByDay(sinceIso?: string, zone = calendarZone()): { day: string; count: number }[] {
    const since = sinceIso === undefined ? null : new Date(sinceIso);
    if (since !== null && !Number.isFinite(since.getTime())) throw new PlatformValidationError("invalid sinceIso");
    const from = since?.toISOString() ?? null;
    const bucket = zone.timeZone === "UTC" ? "substr(occurred_at, 1, 10)" : "occurred_at";
    const rows = this.all<{ bucket: string; count: number }>(`SELECT ${bucket} AS bucket, count(*) AS count
      FROM t3_pending_wait WHERE kind = 'user_input' AND (? IS NULL OR occurred_at >= ?)
      GROUP BY bucket ORDER BY bucket`, from, from);
    return Array.from(countsByBucket(rows, (bucket) => zone.day(Date.parse(bucket))), ([day, count]) => ({ day, count }));
  }

  upsertOwnerInteractionRollup({ hostId, coverageStartAt, latestInteractionAt, days, hours }: OwnerInteractionRollupInput,
    replaceFromDay?: string): OwnerInteractionRollupInput {
    nonEmpty(hostId, "hostId");
    const coverageStart = coverageStartAt == null ? null : isoTimestamp(coverageStartAt, "coverageStartAt");
    const latestInteraction = latestInteractionAt == null ? null : isoTimestamp(latestInteractionAt, "latestInteractionAt");
    if (!Array.isArray(days)) throw new PlatformValidationError("days must be an array");
    const seen = new Set<string>();
    const daily = days.map((input) => {
      if (input == null || !isAdoptionDay(input.day) || seen.has(input.day)) {
        throw new PlatformValidationError("days must contain unique UTC dates (YYYY-MM-DD)");
      }
      const { day } = input;
      seen.add(day);
      return { day, ...ownerCounts(input) };
    });
    if (hours !== undefined && !Array.isArray(hours)) throw new PlatformValidationError("hours must be an array");
    const hourly = hours?.map((input) => {
      const hourUtc = input?.hourUtc;
      if (typeof hourUtc !== "string" || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3])$/.test(hourUtc)
        || !isAdoptionDay(hourUtc.slice(0, 10)) || seen.has(hourUtc)) {
        throw new PlatformValidationError("hours must contain unique UTC hours (YYYY-MM-DDTHH)");
      }
      seen.add(hourUtc);
      return { hourUtc, ...ownerCounts(input) };
    });
    const now = this.now();
    this.transaction(() => {
      this.db.prepare(`INSERT INTO owner_interaction_source (host_id, coverage_start_at, latest_interaction_at, last_synced_at)
        VALUES (?, ?, ?, ?) ON CONFLICT (host_id) DO UPDATE SET coverage_start_at = excluded.coverage_start_at,
          latest_interaction_at = excluded.latest_interaction_at, last_synced_at = excluded.last_synced_at`)
        .run(hostId, coverageStart, latestInteraction, now);
      this.db.prepare("DELETE FROM owner_interaction_rollup WHERE host_id = ? AND day >= ?").run(hostId, replaceFromDay ?? "");
      const insert = this.db.prepare(`INSERT INTO owner_interaction_rollup
        (host_id, day, typed_messages, card_answers, card_prompts, secret_prompts, secret_saved, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const { day, typedMessages, cardAnswers, cardPrompts, secretPrompts, secretSaved } of daily) {
        insert.run(hostId, day, typedMessages, cardAnswers, cardPrompts ?? null, secretPrompts, secretSaved, now);
      }
      if (hourly !== undefined) {
        const upsertHour = this.db.prepare(`INSERT INTO owner_interaction_hourly
          (host_id, hour_utc, typed_messages, card_answers, card_prompts, secret_prompts, secret_saved, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (host_id, hour_utc) DO UPDATE SET
            typed_messages = excluded.typed_messages, card_answers = excluded.card_answers,
            card_prompts = excluded.card_prompts,
            secret_prompts = excluded.secret_prompts, secret_saved = excluded.secret_saved, updated_at = excluded.updated_at`);
        for (const { hourUtc, typedMessages, cardAnswers, cardPrompts, secretPrompts, secretSaved } of hourly) {
          upsertHour.run(hostId, hourUtc, typedMessages, cardAnswers, cardPrompts ?? null, secretPrompts, secretSaved, now);
        }
      }
      const cutoff = new Date(Date.parse(now) - 45 * dayMs).toISOString().slice(0, 13);
      this.db.prepare("DELETE FROM owner_interaction_hourly WHERE hour_utc < ?").run(cutoff);
    });
    return { hostId, coverageStartAt: coverageStart, latestInteractionAt: latestInteraction, days: daily,
      ...(hourly === undefined ? {} : { hours: hourly }) };
  }

  readOwnerInteractionSources(): OwnerInteractionSource[] {
    return this.all<OwnerInteractionSource>(`SELECT ${ownerInteractionSourceColumns} FROM owner_interaction_source ORDER BY host_id`);
  }

  readOwnerInteractionSummary(range?: { from: string; through: string }): OwnerInteractionSummary {
    return {
      sources: this.readOwnerInteractionSources(),
      days: this.all<OwnerInteractionSummary["days"][number]>(`SELECT host_id AS hostId, day, ${ownerInteractionCountColumns},
        updated_at AS updatedAt FROM owner_interaction_rollup
        ${range === undefined ? "" : "WHERE day BETWEEN ? AND ?"} ORDER BY day, host_id`,
      ...(range === undefined ? [] : [range.from, range.through])),
    };
  }

  recordPilotAttempts(payload: unknown): { hostId: string; upsertedAttempts: number; upsertedUnjoined: number } {
    const input = pilotObject(payload, "pilot report");
    const { hostId, available, confirmed, provisional, unjoined } =
      "pilotAttempts" in input ? pilotObject(input["pilotAttempts"], "pilotAttempts") : input;
    pathIdentifier(hostId, "hostId");
    if (typeof available !== "boolean" || !Array.isArray(confirmed) || !Array.isArray(provisional) || !Array.isArray(unjoined)) {
      throw new PlatformValidationError("expected pilot report availability and confirmed, provisional and unjoined arrays");
    }
    if (!available && (confirmed.length || provisional.length || unjoined.length)) {
      throw new PlatformValidationError("unavailable pilot report cannot include records");
    }
    const result = { hostId, upsertedAttempts: 0, upsertedUnjoined: 0 };
    if (!available) return result;
    const now = this.now();
    return this.transaction(() => {
      const upsert = this.db.prepare(`INSERT INTO pilot_attempt
        (host_id, attempt_id, attempt_n, bucket, job_kind, tier, attempt_outcome, failure_reason, verdict, head_sha,
         provenance_json, recorded_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (host_id, attempt_id, attempt_n) DO UPDATE SET bucket = excluded.bucket, job_kind = excluded.job_kind,
          tier = excluded.tier, attempt_outcome = excluded.attempt_outcome, failure_reason = excluded.failure_reason,
          verdict = excluded.verdict, head_sha = excluded.head_sha, provenance_json = excluded.provenance_json,
          updated_at = excluded.updated_at
        WHERE (excluded.bucket = 'confirmed' AND pilot_attempt.bucket = 'provisional')
          OR (excluded.bucket = pilot_attempt.bucket
            AND json_extract(excluded.provenance_json, '$.handback.at') >=
              json_extract(pilot_attempt.provenance_json, '$.handback.at')
            AND (excluded.job_kind, excluded.tier, excluded.attempt_outcome, excluded.failure_reason,
              excluded.verdict, excluded.head_sha, excluded.provenance_json) IS NOT
              (pilot_attempt.job_kind, pilot_attempt.tier, pilot_attempt.attempt_outcome, pilot_attempt.failure_reason,
              pilot_attempt.verdict, pilot_attempt.head_sha, pilot_attempt.provenance_json))`);
      const clearUnjoined = this.db.prepare(`DELETE FROM pilot_attempt_unjoined WHERE host_id = ? AND message_id IN (?, ?, ?, ?)`);
      for (const [bucket, entries] of [["confirmed", confirmed], ["provisional", provisional]] as const) {
        for (const entry of entries) {
          const { fields, ...provenance } = pilotAttempt(entry, bucket);
          const { attemptId, attemptN, jobKind, tier, outcome, failureReason, verdict, headSha } = fields;
          const { dispatch, handback, earlyStop, review } = provenance;
          const { changes } = upsert.run(hostId, attemptId, attemptN, bucket, jobKind, tier, outcome, failureReason, verdict, headSha,
            JSON.stringify(provenance), now, now);
          if (changes) {
            result.upsertedAttempts += Number(changes);
            clearUnjoined.run(hostId, dispatch.messageId, handback.messageId, earlyStop?.messageId ?? null, review?.messageId ?? null);
          }
        }
      }
      // Unjoined rows represent whole source messages. Joined evidence wins even when the same
      // export lists another unjoined handback from that message, or an older export is replayed.
      const upsertUnjoined = this.db.prepare(`INSERT INTO pilot_attempt_unjoined
        (host_id, message_id, kind, reason, source_json, fields_json, recorded_at, updated_at)
        SELECT $host, $message, $kind, $reason, $source, $fields, $now, $now WHERE NOT EXISTS (
          SELECT 1 FROM pilot_attempt WHERE host_id = $host AND $message IN
            (dispatch_message_id, handback_message_id, review_message_id, early_stop_message_id)
        )
        ON CONFLICT (host_id, message_id) DO UPDATE SET kind = excluded.kind, reason = excluded.reason,
          source_json = excluded.source_json, fields_json = excluded.fields_json, updated_at = excluded.updated_at
        WHERE $observed >= pilot_attempt_unjoined.observed_at
          AND (excluded.kind, excluded.reason, excluded.source_json, excluded.fields_json) IS NOT
            (pilot_attempt_unjoined.kind, pilot_attempt_unjoined.reason, pilot_attempt_unjoined.source_json, pilot_attempt_unjoined.fields_json)`);
      for (const entry of unjoined) {
        const { source, fields, kind, reason } = pilotUnjoined(entry);
        result.upsertedUnjoined += Number(upsertUnjoined.run({
          $host: hostId, $message: source.messageId, $kind: kind, $reason: reason, $source: JSON.stringify(source),
          $fields: fields === undefined ? null : JSON.stringify(fields), $now: now, $observed: source.at,
        }).changes);
      }
      return result;
    });
  }

  listPilotAttempts({ hostId, jobKind, tier, bucket, days: windowDays = 30, limit }: PilotAttemptFilters = {}) {
    if (hostId !== undefined) pathIdentifier(hostId, "hostId");
    if (jobKind !== undefined) pilotToken(jobKind, pilotCohortPattern, "jobKind");
    if (tier !== undefined) pilotToken(tier, pilotCohortPattern, "tier");
    if (bucket !== undefined) choice(bucket, pilotBuckets, "bucket");
    number(windowDays, "days", { integer: true, min: 1, max: 90 });
    const generatedAt = this.now();
    // Use UTC calendar days to align with the daily owner rollups.
    const today = generatedAt.slice(0, 10);
    const from = offsetDay(today, 1 - windowDays);
    const filters = [hostId ?? null, jobKind ?? null, tier ?? null];
    return this.transaction(() => {
      type AttemptRow = Omit<StoredPilotAttempt, keyof PilotAttempt | "ciVerifiedMerge"> & {
        fields: string; provenance: string; ciVerifiedMerge: string | null;
      };
      // A head can be shared by several PRs. Attribute a merge only when the verified match is unique.
      const attempts = this.all<AttemptRow>(`
        WITH verified_merges AS (
          SELECT m.head_sha, json_object('repo', m.repository, 'number', m.number,
            'mergedAt', m.merged_at, 'sha', m.head_sha) AS detail
          FROM github_merged_pr m JOIN github_pr_check c ON c.repository = m.repository AND c.number = m.number
          WHERE m.pr_host = 'github.com' AND m.merged_at <= ? AND c.head_sha = m.head_sha
            AND c.merged_checked_at IS NOT NULL AND c.rollup_state = 'success' AND c.total_checks > 0
          GROUP BY m.head_sha HAVING count(*) = 1
        )
        SELECT p.host_id AS hostId, p.bucket,
          json_object('attemptId', p.attempt_id, 'attemptN', p.attempt_n, 'jobKind', p.job_kind, 'tier', p.tier,
            'outcome', p.attempt_outcome, 'failureReason', p.failure_reason, 'verdict', p.verdict, 'headSha', p.head_sha) AS fields,
          p.provenance_json AS provenance, p.recorded_at AS recordedAt, p.updated_at AS updatedAt,
          m.detail AS ciVerifiedMerge
        FROM pilot_attempt p LEFT JOIN verified_merges m ON m.head_sha = p.head_sha
        WHERE p.dispatched_at >= ? AND p.dispatched_at <= ?
          AND p.host_id = coalesce(?, p.host_id) AND p.job_kind = coalesce(?, p.job_kind) AND p.tier = coalesce(?, p.tier)
          AND p.bucket = coalesce(?, p.bucket)
        ORDER BY p.dispatched_at DESC, p.host_id, p.attempt_id, p.attempt_n`, generatedAt, from, generatedAt,
      ...filters, bucket ?? null)
        .map(({ provenance, fields, ciVerifiedMerge, ...row }): StoredPilotAttempt => ({
          ...row, fields: JSON.parse(fields) as HandbackFields, ...(JSON.parse(provenance) as Omit<PilotAttempt, "fields">),
          ciVerifiedMerge: ciVerifiedMerge === null ? null : JSON.parse(ciVerifiedMerge) as PilotMerge,
        }));
      const unjoined = this.all<Omit<StoredPilotUnjoined, "source" | "fields"> & { source: string; fields: string | null }>(
        `SELECT host_id AS hostId, kind, reason, source_json AS source, fields_json AS fields,
          recorded_at AS recordedAt, updated_at AS updatedAt FROM pilot_attempt_unjoined
        WHERE host_id = coalesce(?, host_id) AND job_kind IS coalesce(?, job_kind) AND tier IS coalesce(?, tier)
          AND observed_at >= ? AND observed_at <= ? ORDER BY observed_at DESC, host_id, message_id`, ...filters, from, generatedAt)
        .map(({ source, fields, ...row }): StoredPilotUnjoined => ({
          ...row, source: JSON.parse(source) as PilotMessage,
          ...(fields === null ? {} : { fields: JSON.parse(fields) as NonNullable<PilotUnjoined["fields"]> }),
        }));
      const { totalInteractions, mergedPrs } = this.get<{ totalInteractions: number; mergedPrs: number }>(`
        SELECT (SELECT coalesce(sum(typed_messages + card_answers + secret_prompts), 0)
          FROM owner_interaction_rollup WHERE day BETWEEN ? AND ?) AS totalInteractions,
          (SELECT count(*) FROM (${trackedMergesSql}) WHERE merged_at >= ? AND merged_at <= ?) AS mergedPrs`,
      from, today, from, generatedAt)!;
      const byCohort = new Map<string, PilotCohort & { merges: Set<string> }>();
      const cohortFor = ({ jobKind: kind, tier: level }: DispatchFields) => {
        const key = JSON.stringify([kind, level]);
        const existing = byCohort.get(key);
        if (existing !== undefined) return existing;
        const cohort: PilotCohort & { merges: Set<string> } = {
          jobKind: kind, tier: level, confirmed: 0, provisional: 0, unjoined: 0, outcomes: {},
          failureReasons: {}, ciVerifiedMerges: 0, merges: new Set<string>() };
        byCohort.set(key, cohort);
        return cohort;
      };
      const totals = { confirmed: 0, provisional: 0, unjoined: unjoined.length, ciVerifiedMerges: 0 };
      const verified = new Set<string>();
      for (const attempt of attempts) {
        const { fields, bucket: state, ciVerifiedMerge } = attempt;
        const cohort = cohortFor(fields);
        totals[state]++;
        cohort[state]++;
        const { outcome, failureReason } = fields;
        cohort.outcomes[outcome] = (cohort.outcomes[outcome] ?? 0) + 1;
        if (failureReason !== null) cohort.failureReasons[failureReason] = (cohort.failureReasons[failureReason] ?? 0) + 1;
        if (ciVerifiedMerge !== null) {
          const key = JSON.stringify([ciVerifiedMerge.repo, ciVerifiedMerge.number]);
          cohort.merges.add(key);
          verified.add(key);
        }
      }
      for (const { fields } of unjoined) {
        if (fields !== undefined && "jobKind" in fields) cohortFor(fields).unjoined++;
      }
      totals.ciVerifiedMerges = verified.size;
      return {
        windowDays, generatedAt, totals,
        byCohort: [...byCohort.values()]
          .sort((a, b) => a.jobKind.localeCompare(b.jobKind) || a.tier.localeCompare(b.tier))
          .map(({ merges, ...cohort }) => ({ ...cohort, ciVerifiedMerges: merges.size })),
        ownerInteractionsContext: {
          windowDays, totalInteractions, mergedPrs, interactionsPerMergedPr: mergedPrs === 0 ? null : round2(totalInteractions / mergedPrs),
          note: "Fleet-window context from owner_interaction_rollup + github_merged_pr (not per-attempt attributed)",
        },
        attempts: attempts.slice(0, limit), unjoined: unjoined.slice(0, limit),
      };
    }, "read");
  }

  private factoryMergeSource(): string {
    // Once populated, the tracked repository table is the sole Factory merge source, excluding untracked T3 links.
    return this.get("SELECT 1 FROM github_merged_pr LIMIT 1") === null
      ? `SELECT * FROM (${linkedMergesSql}) WHERE merged_at IS NOT NULL` : trackedMergesSql;
  }

  listGitHubMergesToday(now: string, zone = calendarZone()): { repository: string; number: number }[] {
    const dayStart = new Date(zone.start(zone.day(Date.parse(now)))).toISOString();
    return this.all(`SELECT repository, number FROM (${this.factoryMergeSource()})
      WHERE pr_host = 'github.com' AND merged_at >= ? AND merged_at <= ? ORDER BY repository, number`, dayStart, now);
  }

  private factoryMergeBuckets(from: string, to: string, bucketLength: 10 | 13 | null): FactoryMergeBucket[] {
    const bucket = bucketLength === null ? "merged.merged_at" : `substr(merged.merged_at, 1, ${bucketLength})`;
    return this.all<FactoryMergeBucket>(`WITH merged AS (${this.factoryMergeSource()})
      SELECT ${bucket} AS bucket, count(*) AS count,
        count(*) FILTER (WHERE ci.merged_checked_at IS NOT NULL) AS observed,
        count(*) FILTER (WHERE ci.merged_checked_at IS NOT NULL AND ci.rollup_state = 'success' AND ci.total_checks > 0) AS verified
      FROM merged LEFT JOIN github_pr_check AS ci ON merged.pr_host = 'github.com'
        AND ci.repository = merged.repository AND ci.number = merged.number
      WHERE merged.merged_at >= ? AND merged.merged_at < ? GROUP BY bucket`, from, to);
  }

  private factoryGoalBuckets(from: string, to: string, bucketLength: 10 | 13 | null) {
    const bucket = bucketLength === null ? "completed_at" : `substr(completed_at, 1, ${bucketLength})`;
    return this.all<{ bucket: string; count: number }>(`SELECT ${bucket} AS bucket, count(*) AS count
      FROM goal WHERE completed_at >= ? AND completed_at < ? GROUP BY bucket`, from, to);
  }

  private factoryGoalCycle(from: string, to: string) {
    const cycles = this.all<{ completedAt: string; setAt: string }>(`SELECT goal.completed_at AS completedAt, min(audit.created_at) AS setAt
      FROM goal JOIN goal_audit_log AS audit ON audit.goal_id = goal.id AND audit.action = 'set'
      WHERE goal.completed_at >= ? AND goal.completed_at < ? GROUP BY goal.id`, from, to)
      .map(({ completedAt, setAt }) => (Date.parse(completedAt) - Date.parse(setAt)) / 3_600_000)
      .sort((a, b) => a - b);
    const middle = Math.floor(cycles.length / 2);
    const medianHours = cycles.length === 0 ? null : (cycles[middle]! + cycles[Math.floor((cycles.length - 1) / 2)]!) / 2;
    return { medianHours, sampleSize: cycles.length };
  }

  private factoryCi(from: string, to: string, includeAllOpen = false): FactoryMetrics["ciFailureRate"] {
    const ci = this.get<CiCounts>(`
      WITH merged AS (${this.factoryMergeSource()}), open_github AS (${openGitHubPrsSql()}), candidates AS (
        SELECT repository, number FROM merged WHERE pr_host = 'github.com' AND merged_at >= ? AND merged_at < ?
        UNION SELECT repository, number FROM open_github WHERE (? = 1 OR (last_wake_at >= ? AND last_wake_at < ?))
        UNION SELECT ci.repository, ci.number FROM github_pr_check AS ci
          LEFT JOIN merged ON merged.pr_host = 'github.com' AND merged.repository = ci.repository AND merged.number = ci.number
          WHERE ci.updated_at >= ? AND ci.updated_at < ? AND merged.number IS NULL
            AND NOT (ci.rollup_state = 'closed' AND ci.total_checks = 0 AND ci.merged_checked_at IS NULL)
      )
      SELECT count(*) AS totalPrs, count(*) FILTER (WHERE ${observedCheckSql}) AS observedPrs,
        count(*) FILTER (WHERE ${observedCheckSql} AND
          (json_array_length(ci.failing_heads_json) >= 1 OR ci.rollup_state = 'failure')) AS failedPrs,
        count(*) FILTER (WHERE ${observedCheckSql} AND json_array_length(ci.failing_heads_json) >= 2) AS twoFailureStops
      FROM candidates LEFT JOIN github_pr_check AS ci USING (repository, number)`, from, to, Number(includeAllOpen), from, to, from, to)!;
    return { ...ci, coverage: ratio(ci.observedPrs, ci.totalPrs), rate: ratio(ci.failedPrs, ci.observedPrs) };
  }

  private factoryOwnerEscalations(from: string, to: string) {
    return this.get<{ ownerDecisions: number; ownerPageAlerts: number }>(`
      SELECT (SELECT count(*) FROM decision WHERE authority = 'owner' AND created_at >= ? AND created_at < ?) AS ownerDecisions,
        (SELECT count(*) FROM policy_event WHERE rule_code NOT IN ('goal_drift', 'goal_stale', 'goal_exceeded_unclosed', 'goal_duplicate_open', 'pr_green_ci', 'digest_reminder')
          AND coalesce(json_extract(detail_json, '$.routeTo'), '') NOT IN ('chief_pm', 'lane_manager', 'digest_reminder')
          AND coalesce(json_extract(detail_json, '$.ownerPage'), 1) != 0
          AND created_at >= ? AND created_at < ?) AS ownerPageAlerts`, from, to, from, to)!;
  }

  private factoryOwnerCoverage(nativeOnly = false) {
    const native = this.get<OwnerInteractionCoverage>(`SELECT min(coverage_start_at) AS coverageStartAt, count(*) AS hostCount
      FROM owner_interaction_source`)!;
    if (nativeOnly || native.hostCount > 0) return { ...native, source: "native_t3" as const };
    const fallback = this.get<OwnerInteractionCoverage>(`SELECT min(occurred_at) AS coverageStartAt, count(DISTINCT host_id) AS hostCount
      FROM t3_pending_wait WHERE kind = 'user_input'`)!;
    return { ...fallback, source: "pending_wait_fallback" as const };
  }

  readFactoryMetrics(nowIso = this.now(), promptBaseline = this.displayConfig.promptBaseline): FactoryMetrics {
    const timestamp = isoTimestamp(nowIso, "nowIso");
    const today = timestamp.slice(0, 10);
    const weekStart = weekOf(today);
    const start7d = offsetDay(today, -6);
    const start14d = offsetDay(today, -13);
    const tomorrow = offsetDay(today, 1);

    const merges = this.factoryMergeBuckets(start14d, tomorrow, 10);
    const completedByDay = this.all<{ day: string; count: number }>(`SELECT substr(completed_at, 1, 10) AS day, count(*) AS count
      FROM goal WHERE completed_at >= ? AND completed_at < ? GROUP BY day`, start14d, tomorrow);
    const mergesByDay = new Map(merges.map(({ bucket, count }) => [bucket, count]));
    const goalsByDay = new Map(completedByDay.map(({ day, count }) => [day, count]));
    const { source, coverageStartAt, hostCount } = this.factoryOwnerCoverage();
    const interactions = source === "native_t3" ? this.all<OwnerInteractionDay>(`SELECT day, ${ownerInteractionSums}
      FROM owner_interaction_rollup WHERE day >= ? AND day < ? GROUP BY day`, start14d, tomorrow)
      : this.countOwnerQuestionCardsByDay(start14d).map(({ day, count }) => ({ day, ...emptyOwnerCounts, cardAnswers: count }));
    const interactionsByDay = new Map(interactions.map(({ day, ...counts }) => [day, counts]));
    const dailySeries14d = Array.from({ length: 14 }, (_, index) => {
      const day = offsetDay(start14d, index);
      const mergedPrs = mergesByDay.get(day) ?? 0;
      const completedGoals = goalsByDay.get(day) ?? 0;
      const counts = interactionsByDay.get(day) ?? emptyOwnerCounts;
      const decisionPrompts = (counts.cardPrompts ?? counts.cardAnswers) + counts.secretPrompts;
      return { day, mergedPrs, completedGoals, ...counts,
        decisionPrompts, ownerInteractions: counts.typedMessages + decisionPrompts };
    });
    const { mergedPrs: mergedPrs7d, completedGoals: completedGoals7d,
      ownerInteractions: ownerInteractions7d, typedMessages: typedMessages7d, cardAnswers: cardAnswers7d,
      cardPrompts: cardPrompts7d,
      secretPrompts: secretPrompts7d, secretSaved: secretSaved7d } = sumFactoryDays(dailySeries14d.slice(7));
    const decisionPrompts7d = (cardPrompts7d ?? cardAnswers7d) + secretPrompts7d;
    const ownerResponses7d = typedMessages7d + cardAnswers7d + secretSaved7d;
    const observedDays7d = observedDays(start7d, Date.parse(timestamp), coverageStartAt);
    const previous = sumFactoryDays(dailySeries14d.slice(0, 7));
    const prevObservedDays = observedDays(start14d, Date.parse(start7d), coverageStartAt);
    const value = mergedPrs7d > 0 ? round2(ownerInteractions7d / mergedPrs7d) : null;
    const prevValue = previous.mergedPrs > 0 && prevObservedDays > 0 ? round2(previous.ownerInteractions / previous.mergedPrs) : null;

    const weekly = this.get<{ completed: number; total: number }>(`SELECT count(completed_at) AS completed, count(*) AS total
      FROM goal JOIN lane ON lane.id = goal.lane_id WHERE lane.status = 'active' AND goal.week_start = ?`, weekStart)!;
    const cycle = this.factoryGoalCycle(start14d, tomorrow);
    const ci = this.factoryCi(start7d, tomorrow, true);
    const { ownerDecisions: ownerDecisions7d, ownerPageAlerts: ownerPageAlerts7d } = this.factoryOwnerEscalations(start7d, tomorrow);
    const totalEscalations7d = decisionPrompts7d + ownerDecisions7d + ownerPageAlerts7d;
    const recentMerges = merges.filter(({ bucket }) => bucket >= start7d);
    const observedMergedPrs = recentMerges.reduce((total, { observed }) => total + observed, 0);
    const verifiedMergedPrs = recentMerges.reduce((total, { verified }) => total + verified, 0);

    return {
      ownerInteractionsPerUnit: { mergedPrs7d, completedGoals7d, ownerInteractions7d, ownerResponses7d,
        typedMessages7d, cardAnswers7d, secretPrompts7d, secretSaved7d, observedDays7d, coverageStartAt, hostCount, source,
        interactionsPerDay7d: observedDays7d > 0 ? round1(ownerInteractions7d / observedDays7d) : null,
        decisionPrompts7d, decisionPromptsPerDay7d: observedDays7d > 0 ? round1(decisionPrompts7d / observedDays7d) : null,
        s5BaselinePerDay: promptBaseline?.perDay ?? null, s5BaselineSource: promptBaseline?.source ?? null,
        s5BaselineLabel: promptBaseline?.label ?? null, value, prevValue,
        interactionsPerMergedPr: value,
        interactionsPerGoalDone: completedGoals7d > 0 ? round2(ownerInteractions7d / completedGoals7d) : null,
        ...(mergedPrs7d === 0 ? { missingReason: "No merged PRs in this range" } : {}),
        responsesPerMergedPr: mergedPrs7d > 0 ? round2(ownerResponses7d / mergedPrs7d) : null,
        wowDelta: value === null || prevValue === null ? null : round2(value - prevValue) },
      weeklyGoalsHit: { ...weekly, rate: ratio(weekly.completed, weekly.total), weekStart },
      goalCycleTime: { ...cycle, windowDays: 14 },
      ciFailureRate: ci,
      ownerEscalationsPerOutput: { ownerPrompts7d: decisionPrompts7d, ownerDecisions7d, ownerPageAlerts7d, totalEscalations7d,
        value: mergedPrs7d === 0 ? null : round1(totalEscalations7d / mergedPrs7d) },
      ciVerifiedMergeRate: { verifiedMergedPrs, observedMergedPrs, totalMergedPrs: mergedPrs7d,
        coverage: ratio(observedMergedPrs, mergedPrs7d), rate: ratio(verifiedMergedPrs, observedMergedPrs), windowDays: 7 },
      dailySeries14d,
    };
  }

  private factoryPartialDayInteractions(start: number, end: number, hostCount: number) {
    if (start % hourMs !== 0 || end % hourMs !== 0) return null;
    const row = this.get<OwnerInteractionCounts & { samples: number; hours: number; latestHour: string | null }>(`SELECT count(*) AS samples,
      count(DISTINCT hour_utc) AS hours, max(hour_utc) AS latestHour, ${ownerInteractionSums}
      FROM owner_interaction_hourly WHERE hour_utc IN (
        SELECT hour_utc FROM owner_interaction_hourly WHERE hour_utc >= ? AND hour_utc < ?
        GROUP BY hour_utc HAVING count(*) = ?)`, hourKey(start), hourKey(end), hostCount)!;
    return row.samples > 0 ? row : null;
  }

  private factorySpendRows(granularity: "day" | "hour", first: string, last: string) {
    return this.all<SpendBucketRollup>(`SELECT bucket, granularity, source,
      priced_usd_est AS pricedUsd, priced_steps AS pricedSteps, unpriced_steps AS unpricedSteps,
      observed_at AS observedAt FROM spend_bucket_rollup
      WHERE granularity = ? AND source = 'semon' AND bucket >= ? AND bucket <= ?`, granularity, first, last);
  }

  private factoryUtcSpendSeries(first: string, last: string, now: number) {
    const from = new Date(first).toISOString();
    const to = new Date(offsetDay(last, 1)).toISOString();
    const merges = new Map(this.factoryMergeBuckets(from, to, 10).map(({ bucket, count }) => [bucket, count]));
    const goals = new Map(this.factoryGoalBuckets(from, to, 10).map(({ bucket, count }) => [bucket, count]));
    const spendRows = new Map(this.factorySpendRows("day", first, last).map((row) => [row.bucket, row]));
    const series: FactorySpendBucket[] = dayBuckets(Date.parse(from), Date.parse(to), calendarZone()).map(({ bucket, until }) => {
      const mergedPrs = merges.get(bucket) ?? 0;
      const completedGoals = goals.get(bucket) ?? 0;
      return { bucket, label: bucket.slice(5), partial: until > now, mergedPrs, completedGoals,
        ...factorySpendValues(spendRows.get(bucket), completedGoals, mergedPrs) };
    });
    const observedAt = latestPricedObservation([...spendRows.values()].filter((row) => row.pricedSteps > 0));
    return { series, observedAt };
  }

  private analyticsTodaySpend(now: number, zone: Calendar): AnalyticsSummary["cost"]["todayCompare"] {
    const metered = (rows: SpendBucketRollup[]) => {
      const prices = rows.flatMap(({ pricedUsd, pricedSteps }) => pricedUsd !== null && pricedSteps > 0 ? [pricedUsd] : []);
      return prices.length ? prices.reduce((sum, price) => sum + price, 0) : null;
    };
    const start = zone.start(zone.day(now));
    const priorWindow = previousDayWindow(zone, start, now - start);
    const first = Math.ceil(start / hourMs) * hourMs;
    const priorFirst = Math.ceil(priorWindow.start / hourMs) * hourMs;
    const hours = Math.floor(Math.min(now - first, priorWindow.end - priorFirst) / hourMs);
    if (hours > 0) {
      const current = this.factorySpendRows("hour", hourKey(first), hourKey(first + (hours - 1) * hourMs));
      const prior = this.factorySpendRows("hour", hourKey(priorFirst), hourKey(priorFirst + (hours - 1) * hourMs));
      if (current.length === hours && prior.length === hours) {
        return { currentUsd: metered(current), priorUsd: metered(prior), mode: "same_time_yesterday" };
      }
    }
    // Legacy daily rollups are UTC aggregates and cannot be split at local midnight.
    const today = utcDay(now);
    const yesterday = offsetDay(today, -1);
    const days = this.factorySpendRows("day", yesterday, today);
    return { currentUsd: metered(days.filter(({ bucket }) => bucket === today)),
      priorUsd: metered(days.filter(({ bucket }) => bucket === yesterday)), mode: "yesterday" };
  }

  readFactoryMetricsForRange(
    options: FactoryRangeOptions = {}, nowIso = this.now(), promptBaseline = this.displayConfig.promptBaseline,
    includeRollupSpend = true,
  ): FactoryRangeMetrics {
    const now = Date.parse(isoTimestamp(nowIso, "nowIso"));
    const zone = calendarZone(options.tz);
    const { timeZone } = zone;
    const timeZoneOffset = zone.offsetAt(now);
    const { range, from, to, granularity, buckets, start, end } = factoryWindow(options, now, zone);
    const hourly = granularity === "hour";
    const localDays = !hourly && timeZone !== "UTC";
    const bucketLength = hourly ? 13 : localDays ? null : 10;
    const eventBucket = (key: string) => localDays ? zone.day(Date.parse(key)) : key;
    const observedEnd = Math.min(end, now + 1);
    const observedTo = new Date(observedEnd).toISOString();
    return this.transaction(() => {
      const merges = this.factoryMergeBuckets(from, observedTo, bucketLength);
      const mergesByBucket = countsByBucket(merges, eventBucket);
      const goalsByBucket = countsByBucket(this.factoryGoalBuckets(from, observedTo, bucketLength), eventBucket);
      const { source, coverageStartAt, hostCount } = this.factoryOwnerCoverage(hourly);
      const coverageStart = coverageStartAt === null ? null : Date.parse(coverageStartAt);
      const table = hourly ? "owner_interaction_hourly" : "owner_interaction_rollup";
      const column = hourly ? "hour_utc" : "day";
      const interactionsByBucket = new Map<string, OwnerInteractionCounts & { hosts: number }>();
      if (source === "pending_wait_fallback") {
        const bucket = bucketLength === null ? "occurred_at" : `substr(occurred_at, 1, ${bucketLength})`;
        const waits = this.all<{ bucket: string; count: number }>(`SELECT ${bucket} AS bucket, count(*) AS count
          FROM t3_pending_wait WHERE kind = 'user_input' AND occurred_at >= ? AND occurred_at < ? GROUP BY bucket`, from, to);
        for (const [bucket, count] of countsByBucket(waits, eventBucket)) {
          interactionsByBucket.set(bucket, { ...emptyOwnerCounts, cardAnswers: count, hosts: hostCount });
        }
      } else if (!localDays) {
        const interactions = this.all<OwnerInteractionCounts & { bucket: string; hosts: number }>(`SELECT ${column} AS bucket, count(*) AS hosts, ${ownerInteractionSums}
          FROM ${table} WHERE ${column} >= ? AND ${column} <= ? GROUP BY bucket`, buckets[0]!.bucket, buckets.at(-1)!.bucket);
        for (const item of interactions) interactionsByBucket.set(item.bucket, item);
      }

      // UTC hour starts determine membership. Never split the counts in a UTC hour across local days.
      const firstWholeHour = (time: number) => Math.ceil(time / hourMs) * hourMs;
      const localToday = zone.day(now);
      const localTodayStart = zone.start(localToday);
      const observedTodayEnd = now + 1;
      const todayHourStart = firstWholeHour(localTodayStart);
      const todayHourEnd = firstWholeHour(observedTodayEnd);
      const todayHourRows = includeRollupSpend && todayHourStart < todayHourEnd
        ? this.factorySpendRows("hour", hourKey(todayHourStart), hourKey(todayHourEnd - hourMs))
          .filter((row) => zone.day(Date.parse(`${row.bucket}:00:00Z`)) === localToday) : [];
      const pricedTodayHours = todayHourRows.filter((row) => Number.isFinite(row.pricedUsd));
      const pricedTodayDay = includeRollupSpend && pricedTodayHours.length === 0
        ? this.factorySpendRows("day", utcDay(now), utcDay(now)).find((row) => Number.isFinite(row.pricedUsd)) : undefined;
      const todayPricedUsd = pricedTodayHours.length > 0
        ? pricedTodayHours.reduce((sum, row) => sum + row.pricedUsd!, 0)
        : pricedTodayDay?.pricedUsd ?? null;
      const todayObservedAt = pricedTodayDay?.observedAt ?? latestPricedObservation(pricedTodayHours);
      const todayTimeZone = pricedTodayHours.length > 0 ? timeZone : "UTC";
      const todaySpendDate = pricedTodayHours.length > 0 ? localToday : utcDay(now);
      const spendHourStart = firstWholeHour(start);
      const spendHourEnd = firstWholeHour(observedEnd);
      const spendHours = includeRollupSpend && localDays && spendHourStart < spendHourEnd
        ? this.factorySpendRows("hour", hourKey(spendHourStart), hourKey(spendHourEnd - hourMs)) : [];
      const localSpend = spendHours.length > 0 && spendHours.length === (spendHourEnd - spendHourStart) / hourMs;
      const utcSpendFallback = includeRollupSpend && localDays && !localSpend;
      const spendTimeZone = utcSpendFallback ? "UTC" : timeZone;
      const spendByBucket = new Map<string, NonNullable<Parameters<typeof factorySpendValues>[0]>>();
      const spendRows = !includeRollupSpend ? [] : range === "today" ? todayHourRows
        : localDays ? (localSpend ? spendHours : []) : this.factorySpendRows(granularity, buckets[0]!.bucket, buckets.at(-1)!.bucket);
      for (const row of spendRows) {
        const bucket = localDays ? zone.day(Date.parse(`${row.bucket}:00:00Z`)) : row.bucket;
        const prior = spendByBucket.get(bucket);
        const pricedUsd = Number.isFinite(row.pricedUsd) ? row.pricedUsd : null;
        const previousAt = prior?.observedAt ?? null;
        spendByBucket.set(bucket, {
          pricedUsd: pricedUsd === null && prior?.pricedUsd == null ? null : (pricedUsd ?? 0) + (prior?.pricedUsd ?? 0),
          observedAt: pricedUsd !== null && (previousAt === null || row.observedAt > previousAt) ? row.observedAt : previousAt,
          pricedSteps: row.pricedSteps + (prior?.pricedSteps ?? 0),
          unpricedSteps: row.unpricedSteps + (prior?.unpricedSteps ?? 0),
        });
      }
      let observedMs = 0;
      let observedThroughAt: string | null = null;
      const series: FactorySeriesBucket[] = buckets.map(({ bucket, time, until }) => {
        const label = hourly ? zone.hourLabel(time) : bucket.slice(5);
        const mergedPrs = mergesByBucket.get(bucket) ?? 0;
        const completedGoals = goalsByBucket.get(bucket) ?? 0;
        const output = { bucket, label, mergedPrs, completedGoals,
          partial: time < start || until > Math.min(end, now),
          ...factorySpendValues(spendByBucket.get(bucket), completedGoals, mergedPrs) };
        const bucketObservedMs = Math.max(0, Math.min(until, end, now) - Math.max(time, start, coverageStart ?? start));
        if (!hourly && (coverageStart === null || bucketObservedMs === 0)) return { ...output, ...missingInteractions };
        const stored = interactionsByBucket.get(bucket);
        if (hourly && stored?.hosts !== hostCount) return { ...output, ...missingInteractions };
        let counts: OwnerInteractionCounts | null = stored ?? emptyOwnerCounts;
        let completeHours: number | null = null;
        let latestHour: string | null = null;
        if (source === "native_t3" && localDays) {
          const first = firstWholeHour(Math.max(time, start));
          const last = firstWholeHour(Math.min(until, observedEnd));
          const observed = first < last ? this.factoryPartialDayInteractions(first, last, hostCount) : null;
          completeHours = observed?.hours ?? null;
          latestHour = observed?.latestHour ?? null;
          counts = observed && (output.partial || observed.hours === (last - first) / hourMs) ? observed : null;
        } else if (source === "native_t3" && (time < start || until > end)) {
          // Whole hours can reconstruct a clipped UTC day. Native rollups have no finer timestamps.
          const observed = hourly ? null : this.factoryPartialDayInteractions(Math.max(time, start), Math.min(until, end), hostCount);
          completeHours = observed?.hours ?? null;
          counts = observed;
        }
        if (counts === null) return { ...output, ...missingInteractions };
        observedMs += completeHours === null ? bucketObservedMs : completeHours * hourMs;
        if (hourly) observedThroughAt = new Date(until).toISOString();
        if (localDays && latestHour && completeHours !== (firstWholeHour(Math.min(until, observedEnd)) - firstWholeHour(Math.max(time, start))) / hourMs) {
          const endOfHour = Date.parse(`${latestHour}:00:00Z`) + hourMs;
          observedThroughAt = new Date(endOfHour).toISOString();
        }
        const { typedMessages, cardAnswers, secretPrompts, secretSaved } = counts;
        const cardPrompts = counts.cardPrompts ?? cardAnswers;
        const decisionPrompts = cardPrompts + secretPrompts;
        return { ...output, typedMessages, cardAnswers, cardPrompts, secretPrompts, secretSaved,
          decisionPrompts, ownerInteractions: typedMessages + decisionPrompts };
      });
      const sum = (field: Exclude<keyof FactoryBucket, "bucket" | "label" | "spendObservedAt">) =>
        series.reduce((total, item) => total + (item[field] ?? 0), 0);
      const allObserved = series.every((item) => item.ownerInteractions !== null);
      const interactionsAvailable = observedMs > 0;
      const totals = interactionsAvailable ? {
        typedMessages: sum("typedMessages"), cardAnswers: sum("cardAnswers"), cardPrompts: sum("cardPrompts"), secretPrompts: sum("secretPrompts"),
        secretSaved: sum("secretSaved"), decisionPrompts: sum("decisionPrompts"), ownerInteractions: sum("ownerInteractions"),
      } : missingInteractions;
      const mergedPrs = sum("mergedPrs");
      const completedGoals = sum("completedGoals");
      let utcSpend: ReturnType<PlatformStore["factoryUtcSpendSeries"]> | undefined;
      if (utcSpendFallback) {
        // Price and output use the same full UTC days when only UTC day rollups are available.
        const utc = calendarZone();
        const utcToday = Date.parse(utcDay(now));
        const utcBuckets = range === "custom" ? dayBuckets(start, end, utc)
          : dayBuckets(utcToday - (buckets.length - 1) * dayMs, utcToday + dayMs, utc);
        utcSpend = this.factoryUtcSpendSeries(utcBuckets[0]!.bucket, utcBuckets.at(-1)!.bucket, now);
      }
      const spendSeries = utcSpend?.series;
      const spendBuckets = spendSeries ?? series;
      const sumSpend = (key: "pricedSteps" | "unpricedSteps" | "pricedUsd" | "completedGoals" | "mergedPrs") =>
        spendBuckets.reduce((total, row) => total + (row[key] ?? 0), 0);
      const spendGoals = sumSpend("completedGoals");
      const spendMergedPrs = sumSpend("mergedPrs");
      const pricedSteps = sumSpend("pricedSteps");
      const unpricedSteps = sumSpend("unpricedSteps");
      const bucketsWithSpend = spendBuckets.filter((item) => item.pricedSteps !== null).length;
      const bucketsMissingSpend = spendBuckets.length - bucketsWithSpend;
      const pricedUsd = spendBuckets.some((item) => item.pricedUsd !== null) ? sumSpend("pricedUsd") : null;
      const goalsWithoutMatchingSpend = spendBuckets.some(({ completedGoals, pricedUsd, partial }) =>
        completedGoals > 0 && (pricedUsd === null || partial));
      const pricedBuckets = new Set(series.filter((item) => item.pricedUsd !== null).map((item) => item.bucket));
      const observedAt = pricedUsd === null ? null : utcSpend ? utcSpend.observedAt
        : latestPricedObservation(spendRows.filter((row) =>
          pricedBuckets.has(localDays ? zone.day(Date.parse(`${row.bucket}:00:00Z`)) : row.bucket)));
      const ownerResponses = interactionsAvailable ? sum("typedMessages") + sum("cardAnswers") + sum("secretSaved") : null;
      const missingSince = !interactionsAvailable && source === "native_t3"
        ? this.get<{ lastSyncedAt: string | null }>("SELECT min(last_synced_at) AS lastSyncedAt FROM owner_interaction_source")?.lastSyncedAt ?? null
        : null;
      const observedDays = round2(observedMs / dayMs);
      const perMergedPr = (count: number | null, round: (value: number) => number) =>
        count === null || mergedPrs === 0 ? null : round(count / mergedPrs);
      const interactionsPerMergedPr = perMergedPr(totals.ownerInteractions, round2);
      const interactionsPerGoalDone = totals.ownerInteractions !== null && completedGoals > 0
        ? round2(totals.ownerInteractions / completedGoals) : null;

      // Include scheduled weeks overlapping the window, with hits timestamped inside the window.
      const weekly = this.get<{ completed: number; total: number }>(`SELECT
        count(*) FILTER (WHERE completed_at >= ? AND completed_at < ?) AS completed, count(*) AS total
        FROM goal JOIN lane ON lane.id = goal.lane_id
        WHERE lane.status = 'active' AND goal.week_start BETWEEN ? AND ?
          AND coalesce((SELECT min(created_at) FROM goal_audit_log WHERE goal_id = goal.id AND action = 'set'), goal.week_start) < ?`,
      from, to, weekOf(from), weekOf(new Date(end - 1).toISOString()), to)!;
      const { ownerDecisions, ownerPageAlerts } = this.factoryOwnerEscalations(from, to);
      const totalEscalations = totals.decisionPrompts === null ? null : totals.decisionPrompts + ownerDecisions + ownerPageAlerts;
      const observedMergedPrs = merges.reduce((total, { observed }) => total + observed, 0);
      const verifiedMergedPrs = merges.reduce((total, { verified }) => total + verified, 0);
      const windowDays = (end - start) / dayMs;
      return {
        range, from, to, countedThrough: observedTo, granularity, series, timeZone, timeZoneOffset, spendTimeZone, todayPricedUsd, todayTimeZone, todaySpendDate,
        ...(spendSeries ? { spendSeries } : {}),
        s5BaselinePerDay: promptBaseline?.perDay ?? null, s5BaselineLabel: promptBaseline?.label ?? null,
        s5BaselinePerBucket: promptBaseline === null ? null : hourly ? round1(promptBaseline.perDay / 24) : promptBaseline.perDay,
        spend: { rollupPaused: includeRollupSpend && spendRollupPaused(), observedAt, todayObservedAt, pricedUsd, pricedSteps, unpricedSteps, unpricedShare: ratio(unpricedSteps, pricedSteps + unpricedSteps),
          completedGoals: spendGoals, mergedPrs: spendMergedPrs,
          ...(pricedUsd !== null && goalsWithoutMatchingSpend && { goalCostWindowUnverified: true }),
          costPerGoalDone: pricedUsd === null ? null : ratio(pricedUsd, spendGoals),
          costPerMergedPr: pricedUsd === null ? null : ratio(pricedUsd, spendMergedPrs),
          bucketsWithSpend, bucketsMissingSpend, partialBackfill: bucketsWithSpend > 0 && bucketsMissingSpend > 0,
          ...(pricedUsd === null || spendGoals === 0 ? {
            missingReason: pricedUsd === null ? "Unavailable" : "No goals done in this range · not measured yet: Ostrom measuring by 2026-12-08",
            missingSince: null } : {}) },
        ...(hourly ? { hourlyAvailable: allObserved } : {}),
        ownerInteractionsPerUnit: { ...totals, mergedPrs, completedGoals, ownerResponses,
          source, coverageStartAt, hostCount, s5BaselineSource: promptBaseline?.source ?? null, observedDays,
          ...((hourly || localDays && observedThroughAt) ? { observedThroughAt } : {}),
          ...(!interactionsAvailable || mergedPrs === 0 ? {
            missingReason: !interactionsAvailable ? coverageStartAt === null ? "Owner interaction feed not synced yet"
                : missingSince !== null && now - Date.parse(missingSince) > 2 * hourMs
                  ? "Owner interaction feed stopped" : "Waiting for hourly sync"
              : "No merged PRs in this range",
            missingSince } : {}),
          interactionsPerDay: totals.ownerInteractions === null || observedMs === 0 ? null : round1(totals.ownerInteractions * dayMs / observedMs),
          decisionPromptsPerDay: totals.decisionPrompts === null || observedMs === 0 ? null : round1(totals.decisionPrompts * dayMs / observedMs),
          value: interactionsPerMergedPr, interactionsPerMergedPr, interactionsPerGoalDone,
          responsesPerMergedPr: perMergedPr(ownerResponses, round2) },
        weeklyGoalsHit: { ...weekly, rate: ratio(weekly.completed, weekly.total) },
        goalCycleTime: { ...this.factoryGoalCycle(from, to), windowDays },
        ciFailureRate: this.factoryCi(from, to),
        ownerEscalationsPerOutput: { ownerPrompts: totals.decisionPrompts, ownerDecisions, ownerPageAlerts,
          totalEscalations, value: perMergedPr(totalEscalations, round1) },
        ciVerifiedMergeRate: { verifiedMergedPrs, observedMergedPrs, totalMergedPrs: mergedPrs, windowDays,
          coverage: ratio(observedMergedPrs, mergedPrs), rate: ratio(verifiedMergedPrs, observedMergedPrs) },
      };
    }, "read");
  }

  readAnalyticsSummary(options: FactoryRangeOptions = {}, nowIso: string = this.now(), liveSpend?: WindowedSpend): AnalyticsSummary {
    return this.transaction((): AnalyticsSummary => {
      const includeRollupSpend = liveSpend === undefined;
      const base = this.readFactoryMetricsForRange(options, nowIso, undefined, includeRollupSpend);
      const current = liveSpend === undefined ? base : projectFactorySpend(base, liveSpend);
      const { range, from, to, granularity, timeZone, timeZoneOffset, spendTimeZone } = current;
      const fromMs = Date.parse(from);
      const now = Date.parse(nowIso);
      const localDays = granularity === "day" && timeZone !== "UTC";
      const zone = calendarZone(timeZone);
      const firstDay = current.series[0]!.bucket;
      const today = range === "today";
      const priorDay = localDays && fromMs === zone.start(firstDay)
        ? offsetDay(firstDay, -Math.min(current.series.length, 90)) : null;
      const elapsedMs = Math.max(0, Math.min(now - fromMs, Date.parse(to) - fromMs));
      const priorToday = today ? previousDayWindow(zone, fromMs, elapsedMs) : null;
      const priorFrom = new Date(priorToday?.start ??
        (priorDay === null ? fromMs - (Date.parse(to) - fromMs) : zone.start(priorDay))).toISOString();
      const priorTo = priorToday === null ? from : new Date(priorToday.end).toISOString();
      const priorOptions = priorDay === null ? { from: priorFrom, to: priorTo } : { from: priorDay, to: firstDay };
      const prior = (today ? priorFrom < priorTo : granularity === "day" && range !== "24h" && (!localDays || priorDay !== null))
        ? this.readFactoryMetricsForRange({ ...priorOptions, granularity, tz: timeZone }, nowIso, undefined, includeRollupSpend) : null;
      const priorRange = prior === null ? null : {
        from: prior.from, to: prior.to, series: today && liveSpend !== undefined
          ? projectPriorHourlySpend(prior, liveSpend) : prior.series,
        ...(localDays ? { spendTimeZone: prior.spendTimeZone } : {}),
      };
      const completeDelta = priorRange === null ? null : analyticsCompleteDelta(
        includeRollupSpend || today ? current.series : base.series, priorRange.series, localDays || !includeRollupSpend, today);
      let costDelta: AnalyticsSummary["cost"]["completeDelta"] = null;
      if (prior !== null && includeRollupSpend) {
        const daysBack = today ? 1 : (Date.parse(firstDay) - Date.parse(prior.series[0]!.bucket)) / dayMs;
        let currentSpend = current.spendSeries ?? current.series;
        let priorSpend = prior.spendSeries ?? prior.series;
        if (spendTimeZone !== prior.spendTimeZone) {
          // Compare both periods on UTC day rollups when only one has a full set of hourly rows.
          const firstUtc = range === "custom" ? utcDay(fromMs) : offsetDay(utcDay(now), 1 - current.series.length);
          const lastUtc = range === "custom" ? utcDay(Date.parse(to) - 1) : utcDay(now);
          currentSpend = current.spendSeries ?? this.factoryUtcSpendSeries(firstUtc, lastUtc, now).series;
          priorSpend = prior.spendSeries ?? this.factoryUtcSpendSeries(offsetDay(firstUtc, -daysBack), offsetDay(lastUtc, -daysBack), now).series;
        }
        costDelta = analyticsCostCompleteDelta(currentSpend, priorSpend, daysBack, today);
      }
      const mergedPrsByRepo = this.all<AnalyticsSummary["delivery"]["mergedPrsByRepo"][number]>(`SELECT repository,
        count(*) FILTER (WHERE merged_at >= ?) AS current, count(*) FILTER (WHERE merged_at < ?) AS prior
        FROM github_merged_pr WHERE merged_at >= ? AND merged_at < ? GROUP BY repository
        HAVING count(*) FILTER (WHERE merged_at >= ?) > 0 OR count(*) FILTER (WHERE merged_at < ?) > 0
        ORDER BY current DESC, prior DESC, repository ASC LIMIT 10`, from, priorTo, priorFrom,
      current.countedThrough, from, priorTo);
      const repositoryWindow = {
        current: { from, to: current.countedThrough, total: current.ownerInteractionsPerUnit.mergedPrs },
        prior: prior?.from === priorFrom && prior.countedThrough === priorTo
          ? { from: priorFrom, to: priorTo, total: prior.ownerInteractionsPerUnit.mergedPrs } : null,
      };
      const { countedThrough, ownerInteractionsPerUnit, weeklyGoalsHit, goalCycleTime, s5BaselineLabel,
        s5BaselinePerDay, s5BaselinePerBucket, hourlyAvailable } = current;
      const currentRange = { countedThrough, ownerInteractionsPerUnit, weeklyGoalsHit, goalCycleTime,
        ...(s5BaselineLabel !== undefined ? { s5BaselineLabel } : {}),
        s5BaselinePerDay, s5BaselinePerBucket,
        ...(hourlyAvailable !== undefined ? { hourlyAvailable } : {}) };
      const digest = includeRollupSpend
        ? this.get<{ payload_json: string }>("SELECT payload_json FROM spend_digest_readout ORDER BY date_utc DESC LIMIT 1") : null;
      return {
        range, from, to, granularity, timeZone, timeZoneOffset, spendTimeZone,
        spend: includeRollupSpend ? {
          rollupPaused: current.spend.rollupPaused, observedAt: current.spend.observedAt,
          ...(current.spend.completedGoals !== undefined && { completedGoals: current.spend.completedGoals }),
          ...(current.spend.mergedPrs !== undefined && { mergedPrs: current.spend.mergedPrs }),
        } : current.spend,
        series: current.series,
        ...(!includeRollupSpend && { todayPricedUsd: current.todayPricedUsd }),
        delivery: { currentRange, priorRange, completeDelta, mergedPrsByRepo, repositoryWindow },
        cost: liveSpend !== undefined ? liveAnalyticsCost(this, liveSpend, current, repositoryWindow.prior?.total ?? null) : {
          digest: digest === null ? null : analyticsSpendDigest(parseSemonDigestCost(JSON.parse(digest.payload_json))),
          completeDelta: costDelta, todayCompare: this.analyticsTodaySpend(now, zone) },
        quality: this.readAnalyticsQuality(from, to, priorFrom, priorTo),
        adoption: {
          trafficDaily: this.all(`WITH recent AS (
            SELECT day, sum(views) AS views, sum(unique_visitors) AS uniqueVisitors,
              sum(clones) AS clones, sum(unique_cloners) AS uniqueCloners
            FROM adoption_traffic_daily GROUP BY day ORDER BY day DESC LIMIT 14
          ) SELECT day, views, uniqueVisitors, clones, uniqueCloners FROM recent ORDER BY day ASC`),
          socialProfiles: this.all(`WITH ranked AS (
            SELECT platform, handle, label, snapshot_date AS snapshotDate, followers_count AS followersCount, posts_count AS postsCount,
              row_number() OVER (PARTITION BY platform, handle ORDER BY snapshot_date DESC, captured_at DESC, actor) AS rank
            FROM adoption_social_profile WHERE handle IS NOT NULL
          ) SELECT platform, handle, label, snapshotDate, followersCount, postsCount FROM ranked
          WHERE rank = 1 ORDER BY platform, handle`),
        },
      };
    }, "read");
  }

  private readAnalyticsQuality(from: string, to: string, priorFrom: string, priorTo: string): AnalyticsSummary["quality"] {
    type PilotSummary = AnalyticsSummary["quality"]["pilotSummary"];
    const pilotCounts = this.get<Omit<PilotSummary, "byTier" | "byReason">>(`SELECT count(*) AS total,
      count(*) FILTER (WHERE attempt_outcome = 'accepted') AS accepted, count(*) FILTER (WHERE attempt_outcome = 'failed') AS failed,
      count(*) FILTER (WHERE attempt_outcome = 'early_stop') AS earlyStop, count(*) FILTER (WHERE attempt_outcome = 'blocked') AS blocked
      FROM pilot_attempt WHERE recorded_at >= ? AND recorded_at < ?`, from, to)!;
    return {
      feedbackLoops: this.readFeedbackLoops(from, to, priorFrom, priorTo),
      pilotSummary: {
        ...pilotCounts,
        byTier: this.all(`SELECT tier, count(*) AS total, count(*) FILTER (WHERE attempt_outcome = 'accepted') AS accepted,
          count(*) FILTER (WHERE attempt_outcome = 'failed') AS failed FROM pilot_attempt
          WHERE recorded_at >= ? AND recorded_at < ? GROUP BY tier ORDER BY total DESC, tier ASC`, from, to),
        byReason: this.all(`SELECT failure_reason AS reason, count(*) AS count FROM pilot_attempt
          WHERE recorded_at >= ? AND recorded_at < ? AND failure_reason IS NOT NULL
          GROUP BY failure_reason ORDER BY count DESC, reason ASC`, from, to),
      },
      repoChecks: this.all(`SELECT repository, count(*) AS prs,
        count(*) FILTER (WHERE failed_checks > 0 OR rollup_state = 'failure') AS failingPrs,
        count(*) FILTER (WHERE consecutive_failures > 1) AS multiFailPrs FROM github_pr_check
        WHERE updated_at >= ? AND updated_at < ? GROUP BY repository ORDER BY prs DESC, repository ASC LIMIT 10`, from, to),
      policyEvents: this.all(`SELECT rule_code AS ruleCode,
        count(*) FILTER (WHERE created_at >= ? AND created_at < ?) AS inRangeCount,
        count(*) FILTER (WHERE resolved_at IS NULL) AS openCount FROM policy_event
        GROUP BY rule_code ORDER BY inRangeCount DESC, openCount DESC, ruleCode ASC`, from, to),
      openFriction: this.all(`SELECT id, kind, rule_code AS ruleCode, summary, lane_id AS laneId, created_at AS createdAt
        FROM friction_entry WHERE status = 'open' AND kind != 'retro_action' ORDER BY created_at DESC, id ASC LIMIT 10`),
    };
  }

  readFeedbackLoops(from: string, to: string, priorFrom: string, priorTo: string): AnalyticsFeedbackLoops {
    const inWindow = (start: string, end: string) => {
      const startMs = Date.parse(start);
      const endMs = Date.parse(end);
      return (value: unknown) => {
        const timestamp = typeof value === "string" ? Date.parse(value) : NaN;
        return timestamp >= startMs && timestamp < endMs;
      };
    };
    const inCurrent = inWindow(from, to);
    const inPrior = inWindow(priorFrom, priorTo);
    const attempts = semonFeedbackRows(this.getSemonAnalyticsSnapshot("pilot-attempts"), "attempts");
    const sessionMinutes = ({ activeDurationMs }: Record<string, unknown>) =>
      typeof activeDurationMs === "number" ? activeDurationMs / 60_000 : null;
    const tasks = semonFeedbackRows(this.getSemonAnalyticsSnapshot("tasks"), "tasks");
    const currentTasks = tasks.filter((task) => inCurrent(task["closedAt"] ?? task["openedAt"]));
    const priorTasks = tasks.filter((task) => inPrior(task["closedAt"] ?? task["openedAt"]));
    const decisions = this.all<{ at: string; minutes: number | null }>(
      `SELECT decided_at AS at, (julianday(decided_at) - julianday(created_at)) * 1440 AS minutes
        FROM decision WHERE authority = 'owner' AND decided_at >= ? AND decided_at < ? AND decided_at >= created_at`, priorFrom, to);
    const merges = this.all<{ at: string; minutes: number | null }>(
      `WITH dispatch AS (
        SELECT head_sha, min(dispatched_at) AS dispatched_at FROM pilot_attempt WHERE head_sha IS NOT NULL GROUP BY head_sha
      ) SELECT merged_at AS at, (julianday(merged_at) - julianday(dispatched_at)) * 1440 AS minutes
        FROM github_merged_pr JOIN dispatch USING (head_sha)
        WHERE merged_at >= ? AND merged_at < ? AND merged_at >= dispatched_at`, priorFrom, to);
    const timedMetric = (source: string, rows: typeof decisions) => feedbackLoopMetric(source,
      rows.filter(({ at }) => inCurrent(at)).map(({ minutes }) => minutes),
      rows.filter(({ at }) => inPrior(at)).map(({ minutes }) => minutes));
    return {
      workerSession: feedbackLoopMetric("Semon pilot",
        attempts.filter((row) => inCurrent(row["dispatchedAt"])).map(sessionMinutes),
        attempts.filter((row) => inPrior(row["dispatchedAt"])).map(sessionMinutes)),
      ownerDecisionWait: {
        ...timedMetric("Ostrom decisions", decisions),
        openCount: this.get<{ count: number }>(
          "SELECT count(*) AS count FROM decision WHERE authority = 'owner' AND status = 'pending'")!.count,
      },
      taskTurnaround: {
        ...feedbackLoopMetric("Semon tasks", currentTasks.map((task) => task["actualWallClockMinutes"]),
          priorTasks.map((task) => task["actualWallClockMinutes"])),
        workerActiveMedianMinutes: feedbackLoopStats(currentTasks.map((task) => task["workerActiveMinutes"])
          .filter((value) => typeof value === "number" && value > 0)).medianMinutes,
        pastEtaCount: tasks.filter((task) => task["isPastEta"] === true).length,
      },
      dispatchToMerge: timedMetric("GitHub + pilot", merges),
    };
  }

  upsertBudget(input: UpsertBudgetInput): Budget {
    const id = input.id === undefined ? newId("budget") : input.id;
    nonEmpty(id, "id");
    choice(input.scopeKind, budgetScopes, "scopeKind");
    choice(input.period, budgetPeriods, "period");
    choice(input.spendSource, spendSources, "spendSource");
    number(input.capUsd, "capUsd", { min: 0 });
    number(input.warnPct, "warnPct", { min: 0, max: 100 });
    optionalBoolean(input.enabled, "enabled");
    if (input.scopeKind === "team") {
      if (input.scopeId != null) throw new PlatformValidationError("team budgets do not accept scopeId");
    } else {
      nonEmpty(input.scopeId, "scopeId");
      if (input.scopeKind === "lane") this.validateLane(input.scopeId);
      else if (this.get<{ id: string }>("SELECT id FROM agent WHERE id = ?", input.scopeId) === null) {
        throw new PlatformValidationError(`unknown agent ${input.scopeId}`);
      }
    }
    const row = this.write<BudgetRow>(`INSERT INTO budget (id, scope_kind, scope_id, period, cap_usd, warn_pct, spend_source, enabled, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (scope_kind, coalesce(scope_id, ''), period) DO UPDATE SET cap_usd = excluded.cap_usd,
        warn_pct = excluded.warn_pct, spend_source = excluded.spend_source, enabled = excluded.enabled,
        updated_at = excluded.updated_at
      RETURNING ${budgetColumns}`,
    id, input.scopeKind, input.scopeId ?? null, input.period, input.capUsd, input.warnPct,
    input.spendSource, input.enabled === false ? 0 : 1, this.now());
    return { ...row, enabled: row.enabled === 1 };
  }

  listBudgets(limit = -1): Budget[] {
    return this.all<BudgetRow>(`SELECT ${budgetColumns} FROM budget ORDER BY scope_kind, scope_id, period LIMIT ?`, limit)
      .map((row) => ({ ...row, enabled: row.enabled === 1 }));
  }

  upsertSpendSnapshot(input: UpsertSpendSnapshotInput): SpendSnapshot {
    nonEmpty(input.sessionUid, "sessionUid");
    choice(input.source, spendSources, "source");
    optionalNumber(input.inputTokens, "inputTokens", { integer: true, min: 0 });
    optionalNumber(input.outputTokens, "outputTokens", { integer: true, min: 0 });
    optionalNumber(input.cachedTokens, "cachedTokens", { integer: true, min: 0 });
    optionalNumber(input.usdEst, "usdEst");
    optionalNumber(input.sourceReportedUsd, "sourceReportedUsd");
    optionalNumber(input.billedUsd, "billedUsd");
    optionalText(input.coverage, "coverage");
    optionalText(input.snapshotId, "snapshotId");
    optionalText(input.asOf, "asOf");
    optionalText(input.observedAt, "observedAt");
    return this.write<SpendSnapshot>(`INSERT INTO spend_snapshot (
      session_uid, source, input_tokens, output_tokens, cached_tokens, usd_est, source_reported_usd, billed_usd,
      coverage, snapshot_id, as_of, observed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (session_uid) DO UPDATE SET source = excluded.source, input_tokens = excluded.input_tokens,
        output_tokens = excluded.output_tokens, cached_tokens = excluded.cached_tokens, usd_est = excluded.usd_est,
        source_reported_usd = excluded.source_reported_usd, billed_usd = excluded.billed_usd,
        coverage = excluded.coverage, snapshot_id = excluded.snapshot_id, as_of = excluded.as_of, observed_at = excluded.observed_at, refresh_failed = 0
      RETURNING ${spendColumns}`, input.sessionUid, input.source, input.inputTokens ?? null, input.outputTokens ?? null,
    input.cachedTokens ?? null, input.usdEst ?? null, input.sourceReportedUsd ?? null, input.billedUsd ?? null,
    input.coverage ?? null, input.snapshotId ?? null, input.asOf ?? null, input.observedAt ?? this.now());
  }

  getSpendSnapshot(sessionUid: string): SpendSnapshot | null {
    return this.get<SpendSnapshot>(`SELECT ${spendColumns} FROM spend_snapshot WHERE session_uid = ?`, sessionUid);
  }

  recordSemonPricingPilotReport(input: unknown): SemonPricingPilotReport {
    const report = parseSemonPricingPilotReport(input);
    this.db.prepare(`INSERT INTO semon_pricing_pilot (id, report_json) VALUES (1, ?)
      ON CONFLICT (id) DO UPDATE SET report_json = excluded.report_json`).run(JSON.stringify(report));
    return report;
  }

  getSemonPricingPilotReport(): SemonPricingPilotReport | null {
    const row = this.get<{ report_json: string }>("SELECT report_json FROM semon_pricing_pilot WHERE id = 1");
    return row === null ? null : parseSemonPricingPilotReport(JSON.parse(row.report_json));
  }

  recordSemonDigestCost(input: unknown): SemonDigestCost {
    const report = parseSemonDigestCost(input);
    const row = this.db.prepare(`INSERT INTO spend_digest_readout
      (date_utc, generated_at_utc, schema_version, freshness_json, payload_json, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (date_utc) DO UPDATE SET generated_at_utc = excluded.generated_at_utc,
        schema_version = excluded.schema_version, freshness_json = excluded.freshness_json,
        payload_json = excluded.payload_json, recorded_at = excluded.recorded_at
      WHERE excluded.generated_at_utc >= spend_digest_readout.generated_at_utc
        AND excluded.payload_json <> spend_digest_readout.payload_json
      RETURNING date_utc`).get(report.date_utc, normalizeDigestCostTime(report.generated_at_utc), report.schema,
      JSON.stringify(report.freshness), JSON.stringify(report), this.now());
    if (row !== undefined) return report;
    // A conflict means there is already a row for this UTC day.
    const saved = this.get<{ payload_json: string }>("SELECT payload_json FROM spend_digest_readout WHERE date_utc = ?", report.date_utc)!;
    return parseSemonDigestCost(JSON.parse(saved.payload_json));
  }

  latestSemonDigestCost(asOf: string): SemonDigestCost | null {
    const row = this.get<{ payload_json: string }>(`SELECT payload_json FROM spend_digest_readout
      WHERE date_utc <= ? AND generated_at_utc <= ? ORDER BY date_utc DESC LIMIT 1`, asOf.slice(0, 10), normalizeDigestCostTime(asOf));
    return row === null ? null : parseSemonDigestCost(JSON.parse(row.payload_json));
  }

  readSemonSpendParityBaseline(day: string, asOf: string) {
    const report = this.latestSemonDigestCost(asOf);
    const projection = report?.date_utc === day ? report.eod_projection : undefined;
    const fraction = projection?.["elapsed_day_fraction"];
    const projected = projection?.["fact_step_projected_eod_usd_est"];
    const digestExact = typeof fraction === "number" && fraction > 0 && fraction <= 1
      && typeof projected === "number" && Number.isFinite(projected) && projected >= 0 ? fraction * projected : null;
    const daily = this.getSpendRollup({ scopeKind: "team", scopeId: null, period: "daily", source: "semon" }, `${day}T00:00:00Z`);
    const asOfMs = Date.parse(asOf);
    // Legacy prices are available by UTC hour. The first bucket includes the portion before the rolling cutoff.
    const hours = this.factorySpendRows("hour", hourKey(asOfMs - dayMs), hourKey(asOfMs));
    const prices = hours.flatMap(({ pricedUsd }) => pricedUsd === null ? [] : [pricedUsd]);
    return {
      today: digestExact ?? daily?.usdEst ?? this.factorySpendRows("day", day, day)[0]?.pricedUsd ?? null,
      "24h": prices.length === 0 ? null : prices.reduce((sum, price) => sum + price, 0),
    };
  }

  upsertSemonAnalyticsSnapshot(snapshot: SemonAnalyticsSnapshot): SemonAnalyticsSnapshot {
    const { endpoint, schemaVersion, asiSnapshot, generatedAt, fetchedAt, payloadJson } = snapshot;
    // Normalize UTC precision before comparing reports from overlapping syncs.
    const orderedTime = generatedAt.replace(/(?:\.(\d+))?Z$/, (_, fraction: string | undefined) =>
      `.${(fraction ?? "").padEnd(9, "0")}Z`);
    return this.get<SemonAnalyticsSnapshot>(`INSERT INTO semon_analytics_snapshot
      (endpoint, schema_version, asi_snapshot, generated_at, fetched_at, payload_json) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (endpoint) DO UPDATE SET schema_version = excluded.schema_version, asi_snapshot = excluded.asi_snapshot,
        generated_at = excluded.generated_at, fetched_at = excluded.fetched_at, payload_json = excluded.payload_json
      WHERE excluded.generated_at > semon_analytics_snapshot.generated_at
        OR (excluded.generated_at = semon_analytics_snapshot.generated_at AND excluded.fetched_at >= semon_analytics_snapshot.fetched_at)
      RETURNING ${semonSnapshotColumns}`, endpoint, schemaVersion, asiSnapshot ?? "", orderedTime, fetchedAt, payloadJson)
      ?? this.getSemonAnalyticsSnapshot(endpoint)!;
  }

  getSemonAnalyticsSnapshot(endpoint: SemonEndpoint): SemonAnalyticsSnapshot | null {
    return this.get<SemonAnalyticsSnapshot>(`SELECT ${semonSnapshotColumns} FROM semon_analytics_snapshot WHERE endpoint = ?`, endpoint);
  }

  listSemonAnalyticsSnapshots(): SemonAnalyticsSnapshot[] {
    return this.all<SemonAnalyticsSnapshot>(`SELECT ${semonSnapshotColumns} FROM semon_analytics_snapshot ORDER BY endpoint`);
  }

  recordSemonParitySample({ recordedAt, kind, semonSnapshot, semonValue, nativeValue, delta }: SemonParitySample): void {
    this.db.prepare(`INSERT INTO semon_parity_log (recorded_at, kind, semon_snapshot, semon_value_json, native_value_json, delta_json)
      VALUES (?, ?, ?, ?, ?, ?)`).run(recordedAt, kind, semonSnapshot, JSON.stringify(semonValue), JSON.stringify(nativeValue), JSON.stringify(delta));
  }

  listSemonParitySamples({ kind, limit = 50 }: SemonParityFilters = {}): (SemonParitySample & { id: number })[] {
    return this.all<Omit<SemonParitySample, "semonValue" | "nativeValue" | "delta"> & {
      id: number; semonJson: string; nativeJson: string; deltaJson: string;
    }>(`SELECT id, recorded_at AS recordedAt, kind, semon_snapshot AS semonSnapshot,
      semon_value_json AS semonJson, native_value_json AS nativeJson, delta_json AS deltaJson FROM semon_parity_log
      ${kind === undefined ? "" : "WHERE kind = ?"} ORDER BY recorded_at DESC, id DESC LIMIT ?`,
    ...(kind === undefined ? [] : [kind]), limit).map(({ semonJson, nativeJson, deltaJson, ...row }) => ({
      ...row, semonValue: JSON.parse(semonJson), nativeValue: JSON.parse(nativeJson), delta: JSON.parse(deltaJson),
    }));
  }

  recordSemonAnalyticsSync(snapshots: readonly SemonAnalyticsSnapshot[], samples: readonly SemonParitySample[], fetchedAt: string) {
    return this.transaction(() => {
      const saved = snapshots.map((snapshot) => this.upsertSemonAnalyticsSnapshot(snapshot));
      for (const sample of samples) this.recordSemonParitySample(sample);
      const cutoff = new Date(Date.parse(fetchedAt) - 2 * dayMs).toISOString();
      this.db.prepare("DELETE FROM semon_parity_log WHERE recorded_at < ?").run(cutoff);
      return saved;
    });
  }

  countDigestMergedPrsByRepository(from: string, day: string, until: string) {
    return this.all<{ repository: string; today: number; prior: number }>(`WITH merged AS (${trackedMergesSql})
      SELECT repository, count(*) FILTER (WHERE merged_at >= ?) AS today,
        count(*) FILTER (WHERE merged_at < ?) AS prior
      FROM merged WHERE pr_host = 'github.com' AND merged_at >= ? AND merged_at < ? GROUP BY repository`, day, day, from, until);
  }

  upsertSpendRollup(input: SpendRollup): SpendRollup {
    return this.transaction(() => this.writeSpendRollup(input));
  }

  private writeSpendRollup(input: SpendRollup): SpendRollup {
    validateSpendFilter(input);
    const { scopeKind, scopeId, period, source, sessionCount, unpricedCount, incompleteCount,
      usdEst, sourceReportedUsd, billedUsd, preferredUsd, coverage, snapshotId, asOf } = input;
    const since = isoTimestamp(input.since, "since");
    const until = isoTimestamp(input.until, "until");
    const observedAt = isoTimestamp(input.observedAt, "observedAt");
    if (Date.parse(since) > Date.parse(until)) throw new PlatformValidationError("since must not be after until");
    number(sessionCount, "sessionCount", { integer: true, min: 0 });
    number(unpricedCount, "unpricedCount", { integer: true, min: 0 });
    number(incompleteCount, "incompleteCount", { integer: true, min: 0 });
    if (usdEst !== null) number(usdEst, "usdEst", { min: 0 });
    if (sourceReportedUsd !== null) number(sourceReportedUsd, "sourceReportedUsd", { min: 0 });
    if (billedUsd !== null) number(billedUsd, "billedUsd", { min: 0 });
    optionalNumber(preferredUsd, "preferredUsd", { min: 0 });
    optionalText(coverage, "coverage");
    optionalText(snapshotId, "snapshotId");
    optionalText(asOf, "asOf");
    const dashboardEstimateJson = encodeDashboardEstimate(input, until);
    let normalizedBuckets: SpendBucketRollup[] | undefined;
    if (input.buckets !== undefined) {
      if (scopeKind !== "team" || source !== "semon" || !Array.isArray(input.buckets)) {
        throw new PlatformValidationError("buckets require a Semon team rollup");
      }
      const seen = new Set<string>();
      normalizedBuckets = [];
      for (const bucket of input.buckets) {
        if (bucket == null || !factoryGranularities.includes(bucket.granularity)
          || bucket.source !== source || !new RegExp(bucket.granularity === "day"
            ? "^\\d{4}-\\d{2}-\\d{2}$" : "^\\d{4}-\\d{2}-\\d{2}T(?:[01]\\d|2[0-3])$").test(bucket.bucket)
          || !isAdoptionDay(bucket.bucket.slice(0, 10)) || seen.has(`${bucket.granularity}:${bucket.bucket}`)) {
          throw new PlatformValidationError("invalid spend bucket");
        }
        seen.add(`${bucket.granularity}:${bucket.bucket}`);
        number(bucket.pricedSteps, "pricedSteps", { integer: true, min: 0 });
        number(bucket.unpricedSteps, "unpricedSteps", { integer: true, min: 0 });
        if (bucket.pricedUsd !== null) number(bucket.pricedUsd, "pricedUsd", { min: 0 });
        if (bucket.pricedSteps === 0 && bucket.pricedUsd !== null) throw new PlatformValidationError("unpriced bucket cannot have USD");
        normalizedBuckets.push({ ...bucket, observedAt: isoTimestamp(bucket.observedAt, "bucket observedAt") });
      }
      const upsert = this.db.prepare(`INSERT INTO spend_bucket_rollup
        (granularity, bucket, source, priced_usd_est, priced_steps, unpriced_steps, observed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (granularity, bucket, source) DO UPDATE SET
        priced_usd_est = excluded.priced_usd_est, priced_steps = excluded.priced_steps,
        unpriced_steps = excluded.unpriced_steps, observed_at = excluded.observed_at
        WHERE excluded.observed_at >= spend_bucket_rollup.observed_at`);
      for (const bucket of normalizedBuckets) upsert.run(bucket.granularity, bucket.bucket, bucket.source,
        bucket.pricedUsd, bucket.pricedSteps, bucket.unpricedSteps, bucket.observedAt);
    }
    const row = this.write<SpendRollupRow>(`INSERT INTO spend_rollup (scope_kind, scope_id, period, since, until, source,
      session_count, unpriced_count, incomplete_count, usd_est, source_reported_usd, billed_usd, preferred_usd,
      coverage, snapshot_id, as_of, observed_at, dashboard_estimate_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (scope_kind, scope_id, period, since, source) DO UPDATE SET until = excluded.until,
        session_count = excluded.session_count, unpriced_count = excluded.unpriced_count,
        incomplete_count = excluded.incomplete_count, usd_est = excluded.usd_est, source_reported_usd = excluded.source_reported_usd,
        billed_usd = excluded.billed_usd, preferred_usd = excluded.preferred_usd, coverage = excluded.coverage,
        snapshot_id = excluded.snapshot_id, as_of = excluded.as_of, observed_at = excluded.observed_at,
        dashboard_estimate_json = CASE WHEN excluded.dashboard_estimate_json IS NOT NULL
          AND excluded.until >= coalesce(json_extract(spend_rollup.dashboard_estimate_json, '$.windows[3].until'), '')
          THEN excluded.dashboard_estimate_json ELSE spend_rollup.dashboard_estimate_json END
      RETURNING ${spendRollupColumns}, dashboard_estimate_json AS dashboardEstimateJson`,
    scopeKind, scopeId ?? "", period, since, until, source, sessionCount, unpricedCount,
    incompleteCount, usdEst, sourceReportedUsd, billedUsd, preferredUsd ?? null, coverage ?? null, snapshotId ?? null,
    asOf ?? null, observedAt, dashboardEstimateJson);
    return normalizedBuckets === undefined ? spendRollupFromRow(row) : { ...spendRollupFromRow(row), buckets: normalizedBuckets };
  }

  upsertSpendRollups(inputs: readonly SpendRollup[]): SpendRollup[] {
    return this.transaction(() => inputs.map((input) => this.upsertSpendRollup(input)));
  }

  getSpendRollup(filter: SpendSummaryFilter, since: string): SpendRollup | null {
    validateSpendFilter(filter);
    const row = this.get<SpendRollupRow>(`SELECT ${spendRollupColumns}, dashboard_estimate_json AS dashboardEstimateJson FROM spend_rollup
      WHERE scope_kind = ? AND scope_id = ? AND period = ? AND since = ? AND source = ?`,
    filter.scopeKind, filter.scopeId ?? "", filter.period, isoTimestamp(since, "since"), filter.source);
    return row === null ? null : spendRollupFromRow(row);
  }

  latestSemonSpendRollupAt(): string | null {
    return this.get<{ observedAt: string | null }>(
      "SELECT max(observed_at) AS observedAt FROM spend_rollup WHERE source = 'semon'")?.observedAt ?? null;
  }

  markSemonRefreshFailed(sessionUids: readonly string[]): void {
    this.db.prepare(`UPDATE spend_snapshot SET refresh_failed = 1
      WHERE source = 'semon' AND session_uid IN (SELECT value FROM json_each(?))`)
      .run(JSON.stringify(sessionUids));
  }

  summarizeSpend(filter: SpendSummaryFilter, now: Date | string, { includeSessionSnapshots = true } = {}) {
    const { scopeKind, scopeId, period, source } = filter;
    validateSpendFilter(filter);
    const { since, until } = spendWindow(period, now);

    return { ...filter, since, until, ...this.write<{
      sessionCount: number; snapshotCount: number; unpricedCount: number; incompleteCount: number;
      unlinkedRunCount: number; missingSnapshotCount: number; staleSnapshotCount: number; incompleteRunCount: number;
      usdEst: number | null; sourceReportedUsd: number | null; billedUsd: number | null;
      preferredUsd: number | null; estimatedCount: number; reportedCount: number; billedCount: number;
      coverage: string | null;
    }>(`WITH scoped_runs AS NOT MATERIALIZED (
      SELECT semon_session_uid AS uid, julianday(started_at) AS started_at
      FROM run ${scopeKind === "team" ? "" : scopeKind === "lane" ? "WHERE lane_id = ?" : "WHERE agent_id = ?"}
    ), sessions AS (
      SELECT uid, min(started_at) AS started_at FROM scoped_runs WHERE uid IS NOT NULL GROUP BY uid
    ), run_coverage AS (
      SELECT count(*) FILTER (WHERE r.uid IS NULL) AS unlinked,
        count(*) FILTER (WHERE r.uid IS NOT NULL AND snapshot.session_uid IS NULL) AS missing,
        count(DISTINCT r.uid) FILTER (WHERE snapshot.refresh_failed = 1) AS stale,
        count(*) FILTER (WHERE snapshot.coverage IS NOT 'complete' OR snapshot.refresh_failed = 1
          OR coalesce(snapshot.billed_usd, snapshot.source_reported_usd, snapshot.usd_est) IS NULL) AS incomplete
      FROM scoped_runs r LEFT JOIN spend_snapshot snapshot ON snapshot.session_uid = r.uid AND snapshot.source = ?
      WHERE r.started_at BETWEEN julianday(?) AND julianday(?)
    )
    SELECT count(*) AS sessionCount, count(s.session_uid) AS snapshotCount,
      (SELECT unlinked FROM run_coverage) AS unlinkedRunCount,
      (SELECT missing FROM run_coverage) AS missingSnapshotCount,
      (SELECT stale FROM run_coverage) AS staleSnapshotCount,
      (SELECT incomplete FROM run_coverage) AS incompleteRunCount,
      count(*) FILTER (WHERE coalesce(billed_usd, source_reported_usd, usd_est) IS NULL) AS unpricedCount,
      count(*) FILTER (WHERE s.coverage IS NOT 'complete' OR s.refresh_failed = 1) AS incompleteCount,
      sum(usd_est) AS usdEst, sum(source_reported_usd) AS sourceReportedUsd, sum(billed_usd) AS billedUsd,
      sum(coalesce(billed_usd, source_reported_usd, usd_est)) AS preferredUsd,
      count(*) FILTER (WHERE billed_usd IS NULL AND source_reported_usd IS NULL AND usd_est IS NOT NULL) AS estimatedCount,
      count(*) FILTER (WHERE billed_usd IS NULL AND source_reported_usd IS NOT NULL) AS reportedCount,
      count(billed_usd) AS billedCount, group_concat(DISTINCT s.coverage) AS coverage
    FROM sessions LEFT JOIN spend_snapshot s ON s.session_uid = sessions.uid AND s.source = ? AND ?
    WHERE sessions.started_at >= julianday(?) AND sessions.started_at <= julianday(?)`,
    ...(scopeKind === "team" ? [] : [scopeId]), source, since, until, source, Number(includeSessionSnapshots), since, until) };
  }

  upsertAgent(input: UpsertAgentInput): Agent {
    nonEmpty(input.id, "id");
    nonEmpty(input.hostId, "hostId");
    nonEmpty(input.externalRef, "externalRef");
    nonEmpty(input.label, "label");
    choice(input.role, agentRoles, "role");
    choice(input.status, agentStatuses, "status");
    choice(input.connectorKind, connectorKinds, "connectorKind");
    optionalText(input.lastSeenAt, "lastSeenAt");
    this.validateLane(input.laneId);
    const row = this.write<AgentRow>(`INSERT INTO agent (id, role, lane_id, connector_kind, host_id, external_ref, label, status,
      last_seen_at, delegation_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET role = excluded.role, lane_id = excluded.lane_id,
        connector_kind = excluded.connector_kind, host_id = excluded.host_id, external_ref = excluded.external_ref,
        label = excluded.label, status = excluded.status, last_seen_at = excluded.last_seen_at,
        delegation_json = excluded.delegation_json, updated_at = excluded.updated_at
      RETURNING ${agentColumns}`, input.id, input.role, input.laneId ?? null, input.connectorKind, input.hostId,
    input.externalRef, input.label, input.status, input.lastSeenAt ?? null,
    input.delegation == null ? null : encode(input.delegation, "delegation"), this.now());
    return agentFromRow(row);
  }

  listAgents(hostId?: string, limit = -1): Agent[] {
    const rows = hostId === undefined
      ? this.all<AgentRow>(`SELECT ${agentColumns} FROM agent ORDER BY id LIMIT ?`, limit)
      : this.all<AgentRow>(`SELECT ${agentColumns} FROM agent WHERE host_id = ? ORDER BY id LIMIT ?`, hostId, limit);
    return rows.map(agentFromRow);
  }

  listLaneMappedAgents(): Pick<Agent, "id" | "laneId" | "hostId" | "externalRef">[] {
    return this.all<{ id: string; lane_id: string | null; host_id: string; external_ref: string }>(
      `SELECT id, lane_id, host_id, external_ref FROM agent
       WHERE lane_id IS NOT NULL
          OR id IN (SELECT owner_agent_id FROM lane WHERE owner_agent_id IS NOT NULL)
       ORDER BY id`,
    ).map((row) => ({
      id: row.id,
      laneId: row.lane_id,
      hostId: row.host_id,
      externalRef: row.external_ref,
    }));
  }

  listLaneDetailAgents(lane: Lane): Agent[] {
    return this.all<AgentRow>(`SELECT ${agentColumns} FROM agent WHERE lane_id = ? OR id = ? OR id IN (
      SELECT r.agent_id FROM run r LEFT JOIN agent a ON a.id = r.agent_id
      WHERE ${resolvedRunLane} = ? AND r.status IN (${liveRunStatuses}) AND r.completed_at IS NULL
    ) ORDER BY id`, lane.id, lane.ownerAgentId, lane.id).map(agentFromRow);
  }

  listHealthAgents(recentSince: string, liveAgentIds: readonly string[]): Agent[] {
    return this.all<AgentRow>(`WITH required AS MATERIALIZED (
      SELECT id FROM agent
      WHERE (role IN ('manager', 'chief_pm', 'sentinel') AND updated_at >= ?) OR status IN ('active', 'waiting')
        OR id IN (SELECT owner_agent_id FROM lane WHERE owner_agent_id IS NOT NULL)
        OR id IN (SELECT value FROM json_each(?))
        OR (connector_kind = 't3' AND EXISTS (
          SELECT 1 FROM t3_pending_wait AS wait
          WHERE wait.host_id = agent.host_id AND wait.resolved_at IS NULL
            AND wait.thread_id = substr(agent.external_ref, instr(agent.external_ref, '/') + 1)
        ))
    ), recent AS (
      SELECT id FROM agent WHERE updated_at >= ? AND id NOT IN (SELECT id FROM required)
        AND EXISTS (SELECT 1 FROM run WHERE agent_id = agent.id AND status IN ('completed', 'failed', 'interrupted', 'cancelled'))
      ORDER BY updated_at DESC, id LIMIT 50
    )
    SELECT ${agentColumns} FROM agent WHERE id IN (SELECT id FROM required UNION ALL SELECT id FROM recent)
    ORDER BY id`, recentSince, JSON.stringify(liveAgentIds), recentSince).map(agentFromRow);
  }

  countLaneAgentHistory(): { laneId: string; finished: number; stale: number }[] {
    // Count inactive agents with settled runs, and offline agents without any run.
    return this.all(`WITH live AS (
      SELECT DISTINCT agent_id FROM run WHERE status IN (${liveRunStatuses})
    )
    SELECT coalesce(agent.lane_id, owner_lane.id) AS laneId,
      count(*) FILTER (WHERE live.agent_id IS NULL AND EXISTS (SELECT 1 FROM run WHERE agent_id = agent.id)) AS finished,
      count(*) FILTER (WHERE agent.status = 'offline' AND NOT EXISTS (SELECT 1 FROM run WHERE agent_id = agent.id)) AS stale
    FROM agent LEFT JOIN live ON live.agent_id = agent.id
    LEFT JOIN lane AS owner_lane ON agent.lane_id IS NULL AND owner_lane.owner_agent_id = agent.id
    WHERE coalesce(agent.lane_id, owner_lane.id) IS NOT NULL AND agent.status NOT IN ('active', 'waiting')
    GROUP BY laneId ORDER BY laneId`);
  }

  getAgent(id: string): Agent | null {
    const row = this.get<AgentRow>(`SELECT ${agentColumns} FROM agent WHERE id = ?`, id);
    return row === null ? null : agentFromRow(row);
  }

  upsertRun(input: UpsertRunInput): Run {
    nonEmpty(input.id, "id");
    nonEmpty(input.agentId, "agentId");
    nonEmpty(input.hostId, "hostId");
    nonEmpty(input.externalRunRef, "externalRunRef");
    choice(input.connectorKind, connectorKinds, "connectorKind");
    choice(input.status, runStatuses, "status");
    optionalText(input.model, "model");
    optionalText(input.startedAt, "startedAt");
    optionalText(input.completedAt, "completedAt");
    if (input.semonSessionUid != null) nonEmpty(input.semonSessionUid, "semonSessionUid");
    const identity = input.semonIdentity;
    if (identity != null && (!isSemonKey(identity.originNamespace) || !isSemonKey(identity.nativeHarness)
      || !isSemonKey(identity.nativeSessionId))) throw new PlatformValidationError("invalid Semon session identity");
    const identityJson = identity == null ? "null" : JSON.stringify({
      originNamespace: identity.originNamespace, nativeHarness: identity.nativeHarness, nativeSessionId: identity.nativeSessionId,
    });
    const failures = input.failureCount === undefined ? 0 : input.failureCount;
    number(failures, "failureCount", { integer: true, min: 0 });
    this.validateLane(input.laneId);
    const row = this.write<RunRow>(`INSERT INTO run (id, agent_id, lane_id, connector_kind, host_id, external_run_ref,
      status, model, started_at, completed_at, failure_count, waiting_detail_json, semon_session_uid, semon_identity_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET agent_id = excluded.agent_id, lane_id = excluded.lane_id,
        connector_kind = excluded.connector_kind, host_id = excluded.host_id, external_run_ref = excluded.external_run_ref,
        status = excluded.status, model = excluded.model, started_at = excluded.started_at,
        completed_at = excluded.completed_at, failure_count = excluded.failure_count,
        waiting_detail_json = excluded.waiting_detail_json, updated_at = excluded.updated_at,
        semon_identity_json = CASE
          WHEN ? THEN excluded.semon_identity_json
          WHEN run.connector_kind = excluded.connector_kind AND run.host_id = excluded.host_id
            AND run.external_run_ref = excluded.external_run_ref THEN run.semon_identity_json
          ELSE 'null'
        END,
        semon_session_uid = CASE
          WHEN ? THEN excluded.semon_session_uid
          WHEN run.connector_kind = excluded.connector_kind AND run.host_id = excluded.host_id
            AND run.external_run_ref = excluded.external_run_ref
            AND (? = 0 OR run.semon_identity_json = excluded.semon_identity_json) THEN run.semon_session_uid
        END
      RETURNING ${runColumns()}`, input.id, input.agentId, input.laneId ?? null, input.connectorKind, input.hostId,
    input.externalRunRef, input.status, input.model ?? null, input.startedAt ?? null, input.completedAt ?? null,
    failures, encode(input.waitingDetail ?? null, "waitingDetail"), input.semonSessionUid ?? null,
    identityJson, this.now(), Number(identity !== undefined), Number(input.semonSessionUid !== undefined), Number(identity !== undefined));
    return runFromRow(row);
  }

  listRuns({ active, lane, limit }: { active?: boolean | undefined; lane?: Lane | undefined; limit?: number | undefined } = {}): Run[] {
    if (active === undefined && lane === undefined && limit === undefined) {
      return this.all<RunRow>(`${selectRuns} ORDER BY r.id`).map(runFromRow);
    }
    const activeFlag = active === undefined ? null : Number(active);
    return this.all<RunRow>(`${selectRuns}
      WHERE (? IS NULL OR (r.status IN (${liveRunStatuses}) AND r.completed_at IS NULL) = ?)
        AND (? IS NULL OR ${resolvedRunLane} = ?)
      ORDER BY coalesce(r.started_at, r.completed_at, r.updated_at) DESC, r.id LIMIT ?`,
    activeFlag, activeFlag, lane?.id ?? null, lane?.id ?? null, limit ?? -1).map(runFromRow);
  }

  countHealthItems(): { activeRuns: number; pendingDecisions: number; openAlerts: number } {
    return this.get(`SELECT
      (SELECT count(*) FROM run WHERE status IN (${liveRunStatuses}) AND completed_at IS NULL) AS activeRuns,
      (SELECT count(*) FROM decision_read WHERE status = 'pending') AS pendingDecisions,
      (SELECT count(*) FROM policy_event WHERE resolved_at IS NULL) AS openAlerts`)!;
  }

  listLiveRuns(): Run[] {
    return this.all<RunRow>(`${selectRuns} WHERE r.status IN (${liveRunStatuses}) ORDER BY r.id`).map(runFromRow);
  }

  listFailureRuleSettledRuns(): Run[] {
    // The latest settled run is either the last reset or the last failure after it.
    // Keep only those rows and the trailing failures needed to identify the start of the streak.
    return this.all<RunRow>(`WITH resets AS MATERIALIZED (
      SELECT agent_id, last_policy_run(coalesce(started_at, completed_at, updated_at), coalesce(completed_at, ''), id) AS id
      FROM run WHERE status NOT IN (${liveRunStatuses}, 'failed') GROUP BY agent_id
    )
    ${selectRuns} WHERE r.id IN (
      SELECT id FROM resets
      UNION ALL
      SELECT failed.id FROM run AS failed
      LEFT JOIN resets USING (agent_id) LEFT JOIN run AS prior ON prior.id = resets.id
      WHERE failed.status = 'failed' AND (prior.id IS NULL OR policy_run_is_after(
        coalesce(failed.started_at, failed.completed_at, failed.updated_at), coalesce(failed.completed_at, ''), failed.id,
        coalesce(prior.started_at, prior.completed_at, prior.updated_at), coalesce(prior.completed_at, ''), prior.id))
    ) ORDER BY r.id`).map(runFromRow);
  }

  listLatestHealthRuns(agentIds: readonly string[]): Pick<Run, "id" | "agentId" | "status" | "model" | "startedAt" | "completedAt" | "updatedAt">[] {
    return this.all(`WITH requested AS (SELECT DISTINCT value AS agent FROM json_each(?))
    SELECT id, agent_id AS agentId, status, model, started_at AS startedAt, completed_at AS completedAt, updated_at AS updatedAt
    FROM requested JOIN run ON id = (SELECT r.id FROM run r WHERE r.agent_id = requested.agent
      ORDER BY coalesce(r.started_at, r.completed_at, r.updated_at) DESC, r.id LIMIT 1)
    ORDER BY (SELECT min(r.id) FROM run r WHERE r.agent_id = requested.agent)`, JSON.stringify(agentIds));
  }

  listT3LatestRunRefs(hostId: string): Map<string, string> {
    const rows = this.all<{ agentId: string; externalRunRef: string }>(`SELECT agentId, externalRunRef FROM (
      SELECT agent_id AS agentId, external_run_ref AS externalRunRef,
        row_number() OVER (PARTITION BY agent_id
          ORDER BY coalesce(started_at, completed_at, updated_at) DESC, completed_at DESC, id DESC) AS rank
      FROM run WHERE connector_kind = 't3' AND host_id = ?
    ) WHERE rank = 1`, hostId);
    return new Map(rows.map(({ agentId, externalRunRef }) => [agentId, externalRunRef]));
  }

  // The caller supplies the exact Semon UID; an external run reference is never used to infer it.
  linkRunSemonSession(runId: string, sessionUid: string): Run;
  linkRunSemonSession(runId: string, sessionUid: string, expectedIdentity: SemonSessionIdentity): Run | null;
  linkRunSemonSession(runId: string, sessionUid: string, expectedIdentity?: SemonSessionIdentity): Run | null {
    if (expectedIdentity === undefined && (!/^[\w.:@/+=,[\]"\\-]{1,4096}$/.test(runId) || runId === "." || runId === "..")) {
      throw new PlatformValidationError("invalid run ID");
    }
    if (!isSemonKey(sessionUid)) throw new PlatformValidationError("invalid Semon session UID");
    // Auto-linking uses a compare-and-set so an in-flight lookup cannot overwrite a verified link.
    const expected = expectedIdentity === undefined ? null : JSON.stringify(expectedIdentity);
    const row = this.get<RunRow>(`UPDATE run SET semon_session_uid = ?, updated_at = ?
      WHERE id = ? AND (? IS NULL OR (semon_session_uid IS NULL AND semon_identity_json = ?))
      RETURNING ${runColumns()}`, sessionUid, this.now(), runId, expected, expected);
    if (row === null && expectedIdentity === undefined) throw new PlatformNotFoundError(`run ${runId} not found`);
    return row === null ? null : runFromRow(row);
  }

  upsertT3HostState(input: T3HostUpdate): T3HostState {
    const current = this.get<T3HostRow>(`SELECT ${t3HostColumns} FROM t3_host_state WHERE host_id = ?`, input.hostId);
    const state = { webUrl: null, environmentId: null, serverVersion: null, tokenExpiresAt: null, lastReconciledAt: null,
      lastEventAt: null, lastError: null, consecutiveFailures: 0, partialCoverage: false, ...current, ...input };
    const row = this.write<T3HostRow>(`INSERT INTO t3_host_state (host_id, label, mcp_url, web_url, origin_namespace,
      environment_id, server_version, token_expires_at, connection_state, last_reconciled_at, last_event_at,
      last_error, consecutive_failures, partial_coverage, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (host_id) DO UPDATE SET label = excluded.label, mcp_url = excluded.mcp_url,
        web_url = excluded.web_url, origin_namespace = excluded.origin_namespace, environment_id = excluded.environment_id,
        server_version = excluded.server_version, token_expires_at = excluded.token_expires_at,
        connection_state = excluded.connection_state, last_reconciled_at = excluded.last_reconciled_at,
        last_event_at = excluded.last_event_at, last_error = excluded.last_error,
        consecutive_failures = excluded.consecutive_failures, partial_coverage = excluded.partial_coverage,
        updated_at = excluded.updated_at
      RETURNING ${t3HostColumns}`, state.hostId, state.label, state.mcpUrl, state.webUrl, state.originNamespace,
    state.environmentId, state.serverVersion, state.tokenExpiresAt, state.connectionState,
    state.lastReconciledAt, state.lastEventAt, state.lastError, state.consecutiveFailures, Number(state.partialCoverage), this.now());
    return { ...row, partialCoverage: row.partialCoverage === 1 };
  }

  listT3HostStates(limit = -1): T3HostState[] {
    return this.all<T3HostRow>(`SELECT ${t3HostColumns} FROM t3_host_state ORDER BY host_id LIMIT ?`, limit)
      .map((row) => ({ ...row, partialCoverage: row.partialCoverage === 1 }));
  }

  getT3Cursor(hostId: string, eventType: string): string | null {
    return this.get<{ cursor: string }>(
      "SELECT cursor FROM t3_cursor WHERE host_id = ? AND event_type = ?", hostId, eventType)?.cursor ?? null;
  }

  setT3Cursor(hostId: string, eventType: string, cursor: string | null): void {
    if (cursor === null) return;
    this.db.prepare(`INSERT INTO t3_cursor (host_id, event_type, cursor, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (host_id, event_type) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at
      WHERE t3_cursor.cursor <> excluded.cursor`).run(hostId, eventType, cursor, this.now());
  }

  clearT3CursorsForHost(hostId: string): void {
    this.db.prepare("DELETE FROM t3_cursor WHERE host_id = ?").run(hostId);
  }

  recordT3Wait(input: T3WaitInput, fromSnapshot = false): void {
    this.db.prepare(`INSERT INTO t3_pending_wait (host_id, thread_id, request_id, kind, questions_json, occurred_at)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (host_id, thread_id, request_id) DO UPDATE SET
        kind = excluded.kind, questions_json = excluded.questions_json,
        occurred_at = CASE WHEN t3_pending_wait.resolved_at IS NULL
          THEN min(t3_pending_wait.occurred_at, excluded.occurred_at) ELSE excluded.occurred_at END,
        resolved_at = NULL, resolution = NULL
      WHERE t3_pending_wait.resolved_at IS NULL OR (? AND t3_pending_wait.resolution = 'reconciled')`).run(
      input.hostId, input.threadId, input.requestId, input.kind, encode(input.questions, "questions"), input.occurredAt,
      Number(fromSnapshot));
  }

  resolveT3Wait(input: Omit<T3WaitInput, "questions">, resolution: string): void {
    // Keep a record even if resolution precedes the matching event on its separate stream.
    this.db.prepare(`INSERT INTO t3_pending_wait (host_id, thread_id, request_id, kind, questions_json,
      occurred_at, resolved_at, resolution) VALUES (?, ?, ?, ?, 'null', ?, ?, ?)
      ON CONFLICT (host_id, thread_id, request_id) DO UPDATE SET
        resolved_at = excluded.resolved_at, resolution = excluded.resolution
      WHERE t3_pending_wait.resolved_at IS NULL OR t3_pending_wait.resolution = 'reconciled'`).run(
      input.hostId, input.threadId, input.requestId, input.kind, input.occurredAt, input.occurredAt, resolution);
  }

  listOpenT3Waits(hostId?: string, threadId?: string, limit = -1): T3PendingWait[] {
    return this.all<JsonColumns<T3PendingWait, "questions">>(`SELECT ${t3WaitColumns} FROM t3_pending_wait
      WHERE resolved_at IS NULL AND host_id = coalesce(?, host_id) AND thread_id = coalesce(?, thread_id)
      ORDER BY occurred_at, host_id, thread_id, request_id LIMIT ?`, hostId ?? null, threadId ?? null, limit)
      .map((row) => ({ ...row, questions: decode(row.questions) }));
  }

  listDashboardT3Waits(): T3PendingWait[] {
    return this.all<JsonColumns<T3PendingWait, "questions">>(`SELECT ${t3WaitColumns} FROM t3_pending_wait AS wait
      WHERE resolved_at IS NULL AND EXISTS (
        SELECT 1 FROM agent WHERE agent.connector_kind = 't3' AND agent.host_id = wait.host_id
          AND substr(agent.external_ref, instr(agent.external_ref, '/') + 1) = wait.thread_id
          AND agent.status = 'waiting' AND (
            json_extract(agent.delegation_json, '$.waitingFor') = 'input'
            OR (json_type(agent.delegation_json, '$.waitingFor') IS NULL AND NOT EXISTS (
              SELECT 1 FROM run WHERE run.agent_id = agent.id
                AND run.status IN ('completed', 'cancelled', 'failed', 'interrupted')
                AND julianday(run.completed_at) >= julianday(wait.occurred_at)
            ))
          )
      ) ORDER BY occurred_at DESC, host_id, thread_id, request_id`)
      .map((row) => ({ ...row, questions: decode(row.questions) }));
  }

  setThreadPrMergedAt(prHost: string, repository: string, number: number, mergedAt: string): void {
    this.db.prepare(`UPDATE t3_thread_pr SET merged_at = ?
      WHERE lower(pr_host) = ? AND lower(repository) = ? AND number = ?`)
      .run(isoTimestamp(mergedAt, "mergedAt"), prHost.toLowerCase(), repository.toLowerCase(), number);
  }

  upsertGitHubMergedPrs(prs: readonly GitHubMergedPrInput[]): number {
    if (!Array.isArray(prs)) throw new PlatformValidationError("prs must be an array");
    const now = this.now();
    return this.transaction(() => {
      const upsert = this.db.prepare(`INSERT INTO github_merged_pr
        (pr_host, repository, number, merged_at, head_sha, base_ref, updated_at, merge_sha, title) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (pr_host, repository, number) DO UPDATE SET merged_at = excluded.merged_at,
          head_sha = coalesce(excluded.head_sha, github_merged_pr.head_sha),
          base_ref = coalesce(excluded.base_ref, github_merged_pr.base_ref), updated_at = excluded.updated_at,
          merge_sha = coalesce(excluded.merge_sha, github_merged_pr.merge_sha),
          title = coalesce(excluded.title, github_merged_pr.title)`);
      const backfill = this.db.prepare(`UPDATE t3_thread_pr SET merged_at = ?
        WHERE lower(pr_host) = ? AND lower(repository) = ? AND number = ? AND state = 'merged'`);
      const keys = new Set<string>();
      for (const input of prs) {
        if (input == null || !isTrackedRepository(input.repository) || !Number.isSafeInteger(input.number) || input.number < 1) {
          throw new PlatformValidationError("invalid merged PR: expected owner/repo and a positive PR number");
        }
        const { prHost = "github.com", number, headSha = null, baseRef = null } = input;
        nonEmpty(prHost, "prHost");
        if (headSha !== null) nonEmpty(headSha, "headSha");
        if (baseRef !== null) nonEmpty(baseRef, "baseRef");
        const host = prHost.toLowerCase();
        const repository = input.repository.toLowerCase();
        const mergedAt = isoTimestamp(input.mergedAt, "mergedAt");
        const title = input.title ?? null;
        if (title !== null) nonEmpty(title, "title");
        upsert.run(host, repository, number, mergedAt, headSha, baseRef, now, canonicalMergeSha(input.mergeSha), title);
        backfill.run(mergedAt, host, repository, number);
        keys.add(JSON.stringify([host, repository, number]));
      }
      return keys.size;
    });
  }

  listGitHubPrTargets(now = this.now(), maxMergedBackfill = 25,
    fallback?: { repositories: readonly string[]; checkedBefore: string; limit: number },
  ): { repository: string; number: number; watching: boolean; isDraft: boolean }[] {
    const timestamp = isoTimestamp(now, "now");
    const start14d = offsetDay(timestamp.slice(0, 10), -13);
    const oneHourAgo = new Date(Date.parse(timestamp) - 3_600_000).toISOString();
    const dueForFallback = (table: "merged" | "targets") => `
      ${table}.repository IN (SELECT repository FROM configured)
      AND (ci.last_checked_at IS NULL OR ci.last_checked_at <= (SELECT checked_before FROM cutoff))
      AND NOT EXISTS (SELECT 1 FROM github_pr_webhook_pending AS p
        WHERE p.repository = ${table}.repository AND p.number = ${table}.number)`;
    return this.all<{ repository: string; number: number; watching: number; isDraft: number | null }>(`
      WITH ${fallback === undefined ? "" : "configured(repository) AS (SELECT value FROM json_each(?)), cutoff(checked_before) AS (VALUES (?)), "}
      linked AS (${linkedMergesSql}), merged AS (
        SELECT pr_host, repository, number, min(merged_at) AS merged_at, max(watching) AS watching, max(is_draft) AS is_draft
        FROM (SELECT * FROM linked UNION ALL SELECT pr_host, repository, number, merged_at, 0, NULL FROM (${trackedMergesSql}))
        GROUP BY pr_host, repository, number
      ), open_github AS (${openGitHubPrsSql(fallback !== undefined, fallback === undefined)}), backfill AS (
        SELECT merged.repository, merged.number, merged.watching, merged.is_draft, merged.merged_at
        FROM merged LEFT JOIN github_pr_check AS ci USING (repository, number)
        WHERE merged.pr_host = 'github.com'
          ${fallback === undefined ? "" : `AND ${dueForFallback("merged")}`}
          AND ((merged.merged_at IS NULL AND ci.rollup_state IS NOT 'closed'
            AND (ci.last_checked_at IS NULL OR ci.last_checked_at < ?))
            OR (merged.merged_at >= ? AND merged.merged_at <= ?))
          AND ci.merged_checked_at IS NULL
          AND (ci.last_error IS NULL OR ci.last_checked_at < ?)
        ORDER BY merged.merged_at DESC, merged.repository, merged.number LIMIT ?
      ), targets AS (
        SELECT pr.repository, pr.number, pr.watching, pr.is_draft, NULL AS merged_at, 0 AS backfill
        FROM open_github AS pr LEFT JOIN github_pr_check AS ci USING (repository, number) WHERE ci.merged_checked_at IS NULL
        UNION ALL SELECT repository, number, watching, is_draft, merged_at, 1 FROM backfill
      )
      SELECT targets.repository, targets.number, targets.watching, targets.is_draft AS isDraft
      FROM targets ${fallback === undefined
        ? "ORDER BY targets.backfill, targets.merged_at DESC, targets.repository, targets.number"
        : `LEFT JOIN github_pr_check AS ci USING (repository, number)
          WHERE ${dueForFallback("targets")}
          ORDER BY ci.last_checked_at, targets.backfill, targets.repository, targets.number LIMIT ?`}`,
    ...(fallback === undefined ? [] : [JSON.stringify(fallback.repositories), fallback.checkedBefore]),
    oneHourAgo, start14d, timestamp, oneHourAgo, maxMergedBackfill,
    ...(fallback === undefined ? [] : [fallback.limit]))
      .map((row) => ({ ...row, watching: row.watching === 1, isDraft: row.isDraft === 1 }));
  }

  pinGitHubRepositoryIdentity(repository: string, { installationId, repositoryId }: GitHubRepositoryIdentity): boolean {
    this.db.prepare(`INSERT INTO github_pr_repository_identity (repository, installation_id, repository_id)
      VALUES (?, ?, ?) ON CONFLICT (repository) DO NOTHING`).run(repository, installationId, repositoryId);
    return this.get(`SELECT 1 FROM github_pr_repository_identity
      WHERE repository = ? AND installation_id = ? AND repository_id = ?`, repository, installationId, repositoryId) !== null;
  }

  hasGitHubPrWebhookDelivery(deliveryId: string): boolean {
    return this.get("SELECT 1 FROM github_pr_webhook_delivery WHERE delivery_id = ?", deliveryId) !== null;
  }

  recordGitHubPrWebhook(deliveryId: string, signal: GitHubPrWebhookSignal, now: number): "accepted" | "ignored" | "full" {
    const { repository, headSha, kind } = signal;
    return this.transaction(() => {
      if (this.hasGitHubPrWebhookDelivery(deliveryId)) return "ignored";
      const targets = this.all<{ number: number }>(`WITH candidates(number) AS (
        SELECT value FROM json_each(?) UNION SELECT number FROM github_pr_check WHERE repository = ? AND head_sha = ?
      )
      SELECT c.number FROM candidates AS c
      WHERE EXISTS (SELECT 1 FROM t3_thread_pr AS pr
        WHERE lower(pr.pr_host) = 'github.com' AND lower(pr.repository) = ? AND pr.number = c.number
          AND (pr.state IS NOT NULL OR pr.watching = 1))
        AND NOT EXISTS (SELECT 1 FROM github_pr_check AS ci
          WHERE ci.repository = ? AND ci.number = c.number AND ci.merged_checked_at IS NOT NULL)
      ORDER BY c.number LIMIT 100`, JSON.stringify(signal.numbers), repository, headSha, repository, repository);
      if (targets.length === 0) return "ignored";
      const { available } = this.get<{ available: number }>("SELECT 2048 - count(*) AS available FROM github_pr_webhook_pending")!;
      const existing = this.get<{ count: number }>(`SELECT count(*) AS count FROM github_pr_webhook_pending
        WHERE repository = ? AND number IN (SELECT value FROM json_each(?))`,
      repository, JSON.stringify(targets.map(({ number }) => number)))!;
      if (targets.length - existing.count > available) return "full";

      const { sequence } = this.write<{ sequence: number }>(`INSERT INTO github_pr_webhook_delivery (delivery_id)
        VALUES (?) RETURNING sequence`, deliveryId);
      const upsert = this.db.prepare(`INSERT INTO github_pr_webhook_pending
        (repository, number, revision, due_at, review_activity, comment_activity) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (repository, number) DO UPDATE SET revision = excluded.revision,
          review_activity = max(review_activity, excluded.review_activity),
          comment_activity = max(comment_activity, excluded.comment_activity)`);
      for (const { number } of targets) upsert.run(repository, number, sequence, now + 5_000,
        Number(kind === "review"), Number(kind === "comment"));
      this.db.prepare("DELETE FROM github_pr_webhook_delivery WHERE sequence <= ?").run(sequence - 16_384);
      return "accepted";
    });
  }

  listGitHubPrWebhookTargets(repositories: readonly string[], now: number, limit: number): GitHubPrReconcileTarget[] {
    const configured = JSON.stringify(repositories);
    const noLongerTracked = `(p.repository NOT IN (SELECT value FROM json_each(?))
      OR NOT EXISTS (SELECT 1 FROM t3_thread_pr AS pr
        WHERE lower(pr.pr_host) = 'github.com' AND lower(pr.repository) = p.repository AND pr.number = p.number
          AND (pr.state IS NOT NULL OR pr.watching = 1))
      OR EXISTS (SELECT 1 FROM github_pr_check AS ci
        WHERE ci.repository = p.repository AND ci.number = p.number AND ci.merged_checked_at IS NOT NULL))`;
    this.db.prepare(`DELETE FROM github_pr_webhook_pending AS p WHERE ${noLongerTracked}`).run(configured);
    return this.all<Omit<GitHubPrReconcileTarget, "isDraft"> & { isDraft: number }>(`
      SELECT p.repository, p.number, p.revision, coalesce(ci.is_draft, 0) AS isDraft
      FROM github_pr_webhook_pending AS p LEFT JOIN github_pr_check AS ci USING (repository, number)
      WHERE p.due_at <= ? ORDER BY p.due_at, p.revision, p.repository, p.number LIMIT ?`, now, limit)
      .map((row) => ({ ...row, isDraft: row.isDraft === 1 }));
  }

  recordGitHubPrReconciliation(target: GitHubPrReconcileTarget, observation: GitHubPrObservation,
    state: GitHubPrState | null, mergedAt: string | null, retryAt: number | null): void {
    const { repository, number, revision } = target;
    this.transaction(() => {
      if (revision !== null && this.get(linkedGitHubPrTarget, repository, number) === null) return;
      // The activity feed is bounded. Use the durable observation even after its transition ages out.
      const previous = this.get<{ state: GitHubPrState | null; headSha: string | null; rollupState: string;
        isDraft: number; failedChecks: number; mergedCheckedAt: string | null }>(`SELECT verified_state AS state, head_sha AS headSha,
        rollup_state AS rollupState, is_draft AS isDraft, failed_checks AS failedChecks, merged_checked_at AS mergedCheckedAt
        FROM github_pr_check WHERE repository = ? AND number = ?`, repository, number);
      if (previous?.mergedCheckedAt != null) return;
      if (mergedAt !== null) this.upsertGitHubMergedPrs([{ repository, number, mergedAt, headSha: observation.headSha }]);
      const observedAt = this.recordGitHubPrCheck(repository, number, observation, state);

      const { headSha, rollupState, isDraft, failedChecks } = observation;
      const activity = retryAt !== null || (revision === null && !observation.mergedChecked) ? null
        : this.get<{ review: number; comment: number }>(`DELETE FROM github_pr_webhook_pending
          WHERE repository = ? AND number = ? AND (revision = ? OR ? = 1)
          RETURNING review_activity AS review, comment_activity AS comment`,
        repository, number, revision, Number(observation.mergedChecked === true));
      const linked = this.get(linkedGitHubPrTarget, repository, number) !== null;
      if (retryAt !== null) {
        const updated = this.db.prepare("UPDATE github_pr_webhook_pending SET due_at = ? WHERE repository = ? AND number = ?")
          .run(retryAt, repository, number);
        if (updated.changes === 0 && linked && rollupState !== "error") {
          // Revision zero marks a retry created by fallback, with no webhook activity to consume.
          this.db.prepare(`INSERT INTO github_pr_webhook_pending
            (repository, number, revision, due_at, review_activity, comment_activity)
            SELECT ?, ?, 0, ?, 0, 0 WHERE (SELECT count(*) FROM github_pr_webhook_pending) < 2048`)
            .run(repository, number, retryAt);
        }
      }
      // On a read error the snapshot retains the last known head. Do not emit it as a new result.
      const changed = previous === null || previous.rollupState !== rollupState || previous.failedChecks !== failedChecks ||
        (state !== null && (previous.state !== state || previous.headSha !== headSha || previous.isDraft !== Number(isDraft)));
      let activitySequence: number | null = null;
      if (linked && (changed || activity?.review || activity?.comment)) {
        const { sequence } = this.write<{ sequence: number }>(`INSERT INTO github_pr_activity
          (repository, number, observed_at, state, head_sha, rollup_state, is_draft, failed_checks, review_activity, comment_activity)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING sequence`,
        repository, number, observedAt, state, headSha, rollupState, Number(isDraft),
        rollupState === "error" ? null : failedChecks, activity?.review ?? 0, activity?.comment ?? 0);
        activitySequence = sequence;
        this.db.prepare("DELETE FROM github_pr_activity WHERE sequence <= ?").run(sequence - 4096);
      }

      // Retain the current transition through errors and feed pruning. Comment and
      // review activity can advance the feed while the check transition stays the same.
      const priorJson = this.get<{ projection: string | null }>(`SELECT check_readiness_json AS projection
        FROM github_pr_check WHERE repository = ? AND number = ?`, repository, number)?.projection;
      const prior = priorJson == null ? null : JSON.parse(priorJson) as PrCheckProjection;
      if (linked && retryAt === null && state !== null && headSha !== null && rollupState !== "error") {
        const next = projectPrCheck(prior, { state, headSha, rollupState }, observedAt,
          activitySequence === null ? null : { sequence: activitySequence, observedAt });
        this.db.prepare(`UPDATE github_pr_check SET check_readiness_json = ? WHERE repository = ? AND number = ?`)
          .run(JSON.stringify(next), repository, number);
      } else if (prior !== null && (!linked || (headSha !== null && headSha !== prior.headSha))) {
        this.db.prepare(`UPDATE github_pr_check SET check_readiness_json = NULL WHERE repository = ? AND number = ?`)
          .run(repository, number);
      }
    });
  }

  readGitHubPrReadinessEvidence(repository: string, number: number, target: PrWaitTarget): PrReadinessEvidence {
    return this.transaction(() => {
      type Check = NonNullable<PrReadinessEvidence["check"]>;
      const row = this.get<Omit<Check, "projection"> & { projection: string | null }>(`
        SELECT verified_state AS state, head_sha AS headSha, rollup_state AS rollupState,
          last_checked_at AS lastCheckedAt, last_error AS lastError, check_readiness_json AS projection
        FROM github_pr_check WHERE repository = ? AND number = ?`, repository, number);
      const owners = this.all<PrReadinessEvidence["owners"][number]>(`
        SELECT id, status, owner_host AS ownerHost, owner_env_id AS ownerEnvId, owner_thread_id AS ownerThreadId
        FROM lane WHERE id = ? OR (status = 'active' AND owner_env_id = ? AND owner_thread_id = ?) LIMIT 2`,
      target.laneId, target.environmentId, target.threadId);
      return {
        check: row === null ? null : { ...row, projection: row.projection === null ? null : JSON.parse(row.projection) as PrCheckProjection },
        reconciliationPending: this.get(`SELECT 1 FROM github_pr_webhook_pending WHERE repository = ? AND number = ?`, repository, number) !== null,
        merged: row?.state === "merged" || this.get(`SELECT 1 FROM github_merged_pr
          WHERE pr_host = 'github.com' AND repository = ? AND number = ?`, repository, number) !== null,
        owners,
        lastOwnerMoveAt: this.get<{ movedAt: string }>(`SELECT moved_at AS movedAt FROM lane_owner_history
          WHERE lane_id = ? ORDER BY generation DESC LIMIT 1`, target.laneId)?.movedAt ?? null,
      };
    }, "read");
  }

  listGitHubPrActivity(after: number, limit: number): GitHubPrActivity[] {
    return this.all<GitHubPrActivityRow>(`SELECT ${githubPrActivityColumns},
        (SELECT ci.last_checked_at FROM github_pr_check ci
          WHERE ci.repository = a.repository AND ci.number = a.number AND ci.last_error IS NULL
            AND ci.head_sha = a.head_sha AND ci.verified_state = a.state AND ci.rollup_state = a.rollup_state
            AND ci.is_draft = a.is_draft AND (a.failed_checks IS NULL OR ci.failed_checks = a.failed_checks)
            AND a.sequence = (SELECT max(newest.sequence) FROM github_pr_activity newest
              WHERE newest.repository = a.repository AND newest.number = a.number)) AS lastConfirmedAt
      FROM github_pr_activity a WHERE sequence > ? ORDER BY sequence LIMIT ?`, after, limit)
      .map((row) => ({ ...row, source: "github-api" as const, isDraft: row.isDraft === 1,
        reviewActivity: row.reviewActivity === 1, commentActivity: row.commentActivity === 1 }));
  }

  latestGitHubMergeSyncAt(): string | null {
    return this.get<{ updatedAt: string | null }>("SELECT max(updated_at) AS updatedAt FROM github_merged_pr")?.updatedAt ?? null;
  }

  readGitHubPrCheckFreshness(): { lastSuccessAt: string | null; failures: number } {
    return this.get<{ lastSuccessAt: string | null; failures: number }>(`SELECT
      max(last_checked_at) FILTER (WHERE last_error IS NULL AND rollup_state != 'error') AS lastSuccessAt,
      count(*) FILTER (WHERE last_error IS NOT NULL OR rollup_state = 'error') AS failures
      FROM github_pr_check`)!;
  }

  listGitHubPrChecks(filter: GitHubPrCheckFilter & { includeState: true }): (GitHubPrCheck & { state: NonNullable<PrReadFilter["state"]> })[];
  listGitHubPrChecks(filter?: GitHubPrCheckFilter): GitHubPrCheck[];
  listGitHubPrChecks(filter: GitHubPrCheckFilter & { includeState?: boolean } = {}): GitHubPrCheck[] {
    const { state, lane, limit, includeState, attentionOnly, numbers } = filter;
    const links = `SELECT 1 FROM t3_thread_pr AS pr WHERE lower(pr.pr_host) = 'github.com'
      AND lower(pr.repository) = ci.repository AND pr.number = ci.number`;
    const prState = `CASE
      WHEN merged_checked_at IS NOT NULL OR EXISTS (
        SELECT 1 FROM github_merged_pr AS merged WHERE lower(merged.pr_host) = 'github.com'
          AND lower(merged.repository) = ci.repository AND merged.number = ci.number
      ) THEN 'merged'
      WHEN verified_state IS NOT NULL THEN verified_state
      WHEN EXISTS (${links} AND pr.state = 'merged') THEN 'merged'
      WHEN rollup_state = 'closed' OR EXISTS (${links} AND pr.state = 'closed') THEN 'closed'
      ELSE 'open' END`;
    return this.all<Omit<GitHubPrCheck, "isDraft"> & { isDraft: number }>(`SELECT repository, number,
      head_sha AS headSha, is_draft AS isDraft, rollup_state AS rollupState,
      total_checks AS totalChecks, failed_checks AS failedChecks, consecutive_failures AS consecutiveFailures,
      failure_streak AS failureStreak,
      last_checked_at AS lastCheckedAt, merged_checked_at AS mergedCheckedAt, last_error AS lastError, updated_at AS updatedAt
      ${includeState ? `, ${prState} AS state` : ""}
      FROM github_pr_check AS ci
      WHERE (? IS NULL OR ${prState} = ?)
        ${attentionOnly ? `AND is_draft <> 1 AND verified_state IS NOT 'closed' AND verified_state IS NOT 'merged'
          AND rollup_state IN ('failure', 'error', 'pending')` : ""}
        AND (? IS NULL OR EXISTS (
          SELECT 1 FROM json_each(?) AS repo
          WHERE repo.value = ci.repository OR repo.value = substr(ci.repository, instr(ci.repository, '/') + 1)
        )
          OR EXISTS (${links} AND ${lanePrThreadSql}))
        ${numbers === undefined ? "" : "AND number IN (SELECT value FROM json_each(?))"}
      ORDER BY ${limit === undefined ? "" : "updated_at DESC, "}repository, number LIMIT ?`,
    state ?? null, state ?? null, lane?.id ?? null, JSON.stringify(lane?.repositories.map((repo) => repo.toLowerCase()) ?? []),
    ...lanePrThreadParams(lane), ...(numbers === undefined ? [] : [JSON.stringify(numbers)]), limit ?? -1)
      .map((row) => ({ ...row, isDraft: row.isDraft === 1 }));
  }

  listHealthGitHubPrChecks(recentSince: string, recentLimit = 50): GitHubPrCheck[] {
    const statement = this.db.prepare(`WITH recent_closed AS (
      SELECT repository, number FROM github_pr_check
      WHERE (rollup_state = 'closed' OR merged_checked_at IS NOT NULL) AND updated_at >= ?
      ORDER BY updated_at DESC, repository, number LIMIT ?
    )
    SELECT repository, number, head_sha AS headSha, is_draft AS isDraft, rollup_state AS rollupState,
      total_checks AS totalChecks, failed_checks AS failedChecks, consecutive_failures AS consecutiveFailures,
      failure_streak AS failureStreak, last_checked_at AS lastCheckedAt, merged_checked_at AS mergedCheckedAt,
      last_error AS lastError, updated_at AS updatedAt
    FROM github_pr_check WHERE (rollup_state != 'closed' AND merged_checked_at IS NULL)
      OR (repository, number) IN (SELECT * FROM recent_closed)
    ORDER BY repository, number`);
    statement.setReturnArrays(true);
    return statement.all(recentSince, recentLimit).map((row) => {
      const [repository, number, headSha, isDraft, rollupState, totalChecks, failedChecks, consecutiveFailures,
        failureStreak, lastCheckedAt, mergedCheckedAt, lastError, updatedAt] = row as unknown as [
          string, number, string | null, number, GitHubPrCheck["rollupState"], number, number, number,
          number, string, string | null, string | null, string,
        ];
      return { repository, number, headSha, isDraft: isDraft === 1, rollupState, totalChecks, failedChecks,
        consecutiveFailures, failureStreak, lastCheckedAt, mergedCheckedAt, lastError, updatedAt };
    });
  }

  recordGitHubPrCheck(repository: string, number: number, check: GitHubPrObservation, state?: GitHubPrState | null): string {
    repository = repository.toLowerCase();
    return this.transaction(() => {
      const prior = this.get<{ failingHeads: string; failureStreak: number }>(`SELECT failing_heads_json AS failingHeads,
        failure_streak AS failureStreak
        FROM github_pr_check WHERE repository = ? AND number = ?`, repository, number);
      const reset = !check.mergedChecked && (check.rollupState === "success" || check.rollupState === "closed");
      const heads = prior === null || reset ? new Set<string>() : new Set(JSON.parse(prior.failingHeads) as string[]);
      let streak = prior?.failureStreak ?? 0;
      if (check.rollupState === "failure" && check.headSha !== null) {
        if (heads.size === 0) streak++;
        heads.add(check.headSha);
      }
      const now = this.now();
      const mergedCheckedAt = check.mergedChecked && check.rollupState !== "error" ? now : null;
      this.db.prepare(`INSERT INTO github_pr_check (repository, number, head_sha, is_draft, rollup_state, total_checks,
        failed_checks, consecutive_failures, failure_streak, failing_heads_json, last_checked_at, last_error, updated_at, merged_checked_at, verified_state)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (repository, number) DO UPDATE SET
        head_sha = coalesce(excluded.head_sha, github_pr_check.head_sha), rollup_state = excluded.rollup_state,
        is_draft = CASE WHEN excluded.head_sha IS NULL AND github_pr_check.head_sha IS NOT NULL
          THEN github_pr_check.is_draft ELSE excluded.is_draft END,
        total_checks = excluded.total_checks, failed_checks = excluded.failed_checks,
        consecutive_failures = excluded.consecutive_failures, failure_streak = excluded.failure_streak,
        failing_heads_json = excluded.failing_heads_json,
        last_checked_at = excluded.last_checked_at, last_error = excluded.last_error, updated_at = excluded.updated_at,
        merged_checked_at = excluded.merged_checked_at,
        verified_state = CASE WHEN ? = 1 THEN coalesce(excluded.verified_state, github_pr_check.verified_state)
          ELSE excluded.verified_state END,
        check_readiness_json = CASE WHEN ? = 1 THEN check_readiness_json ELSE NULL END
        WHERE github_pr_check.merged_checked_at IS NULL`)
        .run(repository, number, check.headSha, Number(check.isDraft), check.rollupState, check.totalChecks, check.failedChecks,
          heads.size, streak, JSON.stringify([...heads]), now, check.rollupState === "error" ? "GitHub PR checks unavailable" : null,
          now, mergedCheckedAt, state ?? null, Number(state !== undefined), Number(state !== undefined));
      if (state === undefined && check.rollupState === "closed") {
        this.db.prepare(`UPDATE t3_thread_pr SET state = 'closed'
          WHERE lower(pr_host) = 'github.com' AND lower(repository) = ? AND number = ?
            AND state = 'merged' AND merged_at IS NULL`).run(repository, number);
      }
      return now;
    });
  }

  private upsertT3Pr(pr: T3PrInput): void {
    this.db.prepare(`INSERT INTO t3_thread_pr (host_id, thread_id, pr_host, repository, number, url, source,
      state, watching, title, head_branch, base_branch, is_draft) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (host_id, thread_id, pr_host, repository, number) DO UPDATE SET url = excluded.url,
        source = excluded.source, state = excluded.state, watching = excluded.watching, title = excluded.title,
        head_branch = excluded.head_branch, base_branch = excluded.base_branch, is_draft = excluded.is_draft`)
      .run(pr.hostId, pr.threadId, pr.prHost, pr.repository, pr.number, pr.url, pr.source, pr.state,
        Number(pr.watching), pr.title, pr.headBranch, pr.baseBranch, pr.isDraft === null ? null : Number(pr.isDraft));
  }

  recordT3PrWake(wake: T3PrWake): void {
    this.db.prepare(`INSERT INTO t3_thread_pr (host_id, thread_id, pr_host, repository, number, url, source,
      watching, last_wake_outcome, last_wake_summary, last_wake_at) VALUES (?, ?, ?, ?, ?, '', 'watch', ?, ?, ?, ?)
      ON CONFLICT (host_id, thread_id, pr_host, repository, number) DO UPDATE SET
        watching = CASE WHEN ? THEN 0 ELSE t3_thread_pr.watching END,
        last_wake_outcome = excluded.last_wake_outcome, last_wake_summary = excluded.last_wake_summary,
        last_wake_at = excluded.last_wake_at
      WHERE t3_thread_pr.last_wake_at IS NULL OR t3_thread_pr.last_wake_at < excluded.last_wake_at`).run(
      wake.hostId, wake.threadId, wake.prHost, wake.repository, wake.number, Number(!wake.watchEnded),
      wake.outcome, wake.summary, wake.occurredAt, Number(wake.watchEnded));
  }

  listT3ThreadPrs(hostId?: string, threadId?: string,
    { state, lane, limit, offset = 0, openOrSince }: PrReadFilter & { offset?: number; openOrSince?: string } = {},
  ): T3ThreadPr[] {
    const since = openOrSince === undefined ? null : isoTimestamp(openOrSince, "openOrSince");
    const effectiveState = `CASE
      WHEN ci.merged_checked_at IS NOT NULL OR merged.merged_at IS NOT NULL THEN 'merged'
      WHEN ci.verified_state IS NOT NULL THEN ci.verified_state
      WHEN pr.state IN ('closed', 'merged') THEN pr.state
      WHEN ci.rollup_state = 'closed' THEN 'closed'
      ELSE pr.state END`;
    return this.all<T3PrRow>(`SELECT ${t3PrColumns(effectiveState, "coalesce(merged.merged_at, pr.merged_at)")} FROM t3_thread_pr AS pr
      LEFT JOIN github_pr_check AS ci ON lower(pr.pr_host) = 'github.com'
        AND ci.repository = lower(pr.repository) AND ci.number = pr.number
      LEFT JOIN github_merged_pr AS merged ON lower(pr.pr_host) = 'github.com'
        AND merged.pr_host = 'github.com' AND merged.repository = lower(pr.repository) AND merged.number = pr.number
      WHERE pr.host_id = coalesce(?, pr.host_id) AND pr.thread_id = coalesce(?, pr.thread_id)
        AND (? IS NULL OR ${effectiveState} = ?)
        AND (? IS NULL OR ${effectiveState} = 'open' OR pr.last_wake_at >= ? OR pr.merged_at >= ?
          OR merged.merged_at >= ? OR ci.merged_checked_at >= ? OR (ci.verified_state = 'closed' AND ci.last_checked_at >= ?))
        AND (? IS NULL OR ${lanePrThreadSql})
      ORDER BY ${since === null ? "" : `(${effectiveState} = 'open') IS TRUE DESC,
        coalesce(max(pr.last_wake_at, pr.merged_at), pr.last_wake_at, pr.merged_at) DESC, `}
        ${t3PrOrder} LIMIT ? OFFSET ?`,
    hostId ?? null, threadId ?? null, state ?? null, state ?? null, since, since, since, since, since, since,
    lane?.id ?? null, ...lanePrThreadParams(lane), limit ?? -1, offset)
      .map(t3PrFromRow);
  }

  listGitHubThreadPrMappings(numbers: readonly number[]): Pick<T3ThreadPr, "hostId" | "threadId" | "prHost" | "repository" | "number">[] {
    return this.all(`SELECT host_id AS hostId, thread_id AS threadId, pr_host AS prHost, repository, number
      FROM t3_thread_pr AS pr WHERE lower(pr_host) = 'github.com' AND number IN (SELECT value FROM json_each(?))
      ORDER BY ${t3PrOrder}`, JSON.stringify(numbers));
  }

  listLaneGitHubThreadPrs(lane: Lane, repositories: readonly string[]): T3ThreadPr[] {
    return this.all<T3PrRow>(`SELECT ${t3PrColumns()} FROM t3_thread_pr AS pr
      WHERE lower(pr_host) = 'github.com' AND (
        lower(substr(repository, instr(repository, '/') + 1)) IN (SELECT value FROM json_each(?))
        OR (host_id, thread_id) IN (
          SELECT host_id, substr(external_ref, instr(external_ref, '/') + 1) FROM agent
          WHERE connector_kind = 't3' AND (lane_id = ? OR id = ?)
        )
      ) ORDER BY ${t3PrOrder}`, JSON.stringify(repositories), lane.id, lane.ownerAgentId).map(t3PrFromRow);
  }

  private applyT3Thread(snapshot: T3ThreadSnapshot, observedAt: string): void {
    const { agent, runs, threadId, prs } = snapshot;
    const reason = agent.delegation?.waitingFor;
    const waits = agent.status !== "waiting" || (reason !== undefined && reason !== "input") ? [] : snapshot.waits;
    this.upsertAgent(agent);
    for (const run of runs) this.upsertRun(run);
    // If a previous active run has fallen outside T3's bounded history, stop counting it as live.
    this.db.prepare(`UPDATE run SET status = 'interrupted', completed_at = ?, updated_at = ?
      WHERE agent_id = ? AND status IN ('running', 'waiting_input', 'waiting_approval', 'stalled')
        AND id NOT IN (SELECT value FROM json_each(?))`).run(
      observedAt, observedAt, agent.id, JSON.stringify(runs.map((run) => run.id)));
    if (waits !== undefined) {
      for (const wait of waits) this.recordT3Wait(wait, true);
      this.db.prepare(`UPDATE t3_pending_wait SET resolved_at = ?, resolution = 'reconciled'
        WHERE host_id = ? AND thread_id = ? AND resolved_at IS NULL
          AND request_id NOT IN (SELECT value FROM json_each(?))`).run(
        observedAt, agent.hostId, threadId, JSON.stringify(waits.map((wait) => wait.requestId)));
    }
    if (prs !== undefined) {
      this.db.prepare("UPDATE t3_thread_pr SET watching = 0 WHERE host_id = ? AND thread_id = ?")
        .run(agent.hostId, threadId);
      for (const pr of prs) this.upsertT3Pr(pr);
    }
  }

  applyT3ThreadBatch(snapshots: readonly T3ThreadSnapshot[], observedAt: string): void {
    if (snapshots.length === 0) return;
    this.transaction(() => {
      for (const snapshot of snapshots) this.applyT3Thread(snapshot, observedAt);
    });
  }

  reconcileT3Host(host: T3HostUpdate, snapshots: T3ThreadSnapshot[], opts: {
    observedAt: string;
    listedAgentIds?: string[];
    listedThreadIds?: string[];
    removedThreads?: { threadId: string; agentId: string }[];
    anchors?: ReadonlyMap<string, string | null>;
    resetCursors?: boolean;
  }): T3HostState {
    return this.transaction(() => {
      const state = this.upsertT3HostState({ ...host, connectionState: "connected", lastReconciledAt: opts.observedAt,
        lastError: null, consecutiveFailures: 0 });
      if (opts.resetCursors) this.clearT3CursorsForHost(host.hostId);
      for (const [name, cursor] of opts.anchors ?? []) {
        if (cursor === null) this.db.prepare("DELETE FROM t3_cursor WHERE host_id = ? AND event_type = ?").run(host.hostId, name);
        else this.setT3Cursor(host.hostId, name, cursor);
      }
      if (snapshots.length > 0) this.applyT3ThreadBatch(snapshots, opts.observedAt);
      for (const { threadId, agentId } of opts.removedThreads ?? []) this.markT3ThreadRemoved(host.hostId, threadId, agentId);
      if (opts.listedAgentIds !== undefined) {
        const listed = JSON.stringify(opts.listedAgentIds);
        this.db.prepare(`UPDATE agent SET status = 'offline', updated_at = ?
          WHERE host_id = ? AND connector_kind = 't3' AND status <> 'offline'
            AND id NOT IN (SELECT value FROM json_each(?))`).run(opts.observedAt, host.hostId, listed);
        this.db.prepare(`UPDATE run SET status = 'interrupted', completed_at = ?, updated_at = ?
          WHERE host_id = ? AND connector_kind = 't3' AND status IN ('running', 'waiting_input', 'waiting_approval', 'stalled')
            AND agent_id NOT IN (SELECT value FROM json_each(?))`).run(opts.observedAt, opts.observedAt, host.hostId, listed);
      }
      if (opts.listedThreadIds !== undefined) {
        const listed = JSON.stringify(opts.listedThreadIds);
        this.db.prepare(`UPDATE t3_pending_wait SET resolved_at = ?, resolution = 'reconciled'
          WHERE host_id = ? AND resolved_at IS NULL AND thread_id NOT IN (SELECT value FROM json_each(?))`)
          .run(opts.observedAt, host.hostId, listed);
        this.db.prepare(`UPDATE t3_thread_pr SET watching = 0
          WHERE host_id = ? AND watching = 1 AND thread_id NOT IN (SELECT value FROM json_each(?))`)
          .run(host.hostId, listed);
      }
      return state;
    });
  }

  applyT3Event(hostId: string, eventType: string, cursor: string | null, occurredAt: string,
    snapshot: T3ThreadSnapshot | undefined, apply: () => void): void {
    this.transaction(() => {
      if (snapshot !== undefined) this.applyT3Thread(snapshot, this.now());
      apply();
      this.setT3Cursor(hostId, eventType, cursor);
      this.db.prepare(`UPDATE t3_host_state SET last_event_at = ?, updated_at = ?
        WHERE host_id = ? AND (last_event_at IS NULL OR last_event_at < ?)`)
        .run(occurredAt, this.now(), hostId, occurredAt);
    });
  }

  // Event handling calls this inside applyT3Event's transaction so removal and cursor commit together.
  markT3ThreadRemoved(hostId: string, threadId: string, agentId: string): void {
    const now = this.now();
    this.db.prepare("UPDATE agent SET status = 'offline', updated_at = ? WHERE id = ? AND status <> 'offline'")
      .run(now, agentId);
    this.db.prepare(`UPDATE run SET status = 'interrupted', completed_at = ?, updated_at = ?
      WHERE agent_id = ? AND status IN ('running', 'waiting_input', 'waiting_approval', 'stalled')`).run(now, now, agentId);
    this.db.prepare(`UPDATE t3_pending_wait SET resolved_at = ?, resolution = 'reconciled'
      WHERE host_id = ? AND thread_id = ? AND resolved_at IS NULL`).run(now, hostId, threadId);
    this.db.prepare("UPDATE t3_thread_pr SET watching = 0 WHERE host_id = ? AND thread_id = ? AND watching = 1")
      .run(hostId, threadId);
  }

  markRunStalled(id: string): void {
    this.db.prepare("UPDATE run SET status = 'stalled', updated_at = ? WHERE id = ? AND status = 'running'")
      .run(this.now(), id);
  }

  hasOpenPolicyEvent(ruleCode: string, dedupeKey: string): boolean {
    return this.get("SELECT 1 FROM policy_event WHERE rule_code = ? AND dedupe_key = ? AND resolved_at IS NULL",
      ruleCode, dedupeKey) !== null;
  }

  recordDedupedPolicyEvent(input: RecordPolicyEventInput, key: string, at: string, friction = false): PolicyEvent | null {
    return this.transaction(() => {
      const laneId = input.laneId ?? null;
      const detailJson = encode(input.detail ?? null, "detail");
      const row = this.get<PolicyEventRow>(`INSERT INTO policy_event
        (id, rule_code, lane_id, summary, detail_json, created_at, dedupe_key) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (rule_code, dedupe_key) WHERE resolved_at IS NULL AND dedupe_key IS NOT NULL DO NOTHING
        RETURNING ${policyEventColumns}`, newId("pol"), input.ruleCode, laneId, input.summary, detailJson, at, key);
      if (row === null) {
        if (friction) {
          const previous = this.get<Pick<PolicyEvent, "summary" | "laneId" | "createdAt">>(`SELECT summary,
            lane_id AS laneId, created_at AS createdAt FROM policy_event
            WHERE rule_code = ? AND dedupe_key = ? AND resolved_at IS NULL`, input.ruleCode, key);
          if (previous !== null && (previous.summary !== input.summary || previous.laneId !== laneId)) {
            this.db.prepare(`UPDATE friction_entry SET summary = ?, lane_id = ?
              WHERE kind = 'policy_break' AND status = 'open' AND rule_code = ? AND summary = ?
                AND lane_id IS ? AND created_at = ?`)
              .run(input.summary, laneId, input.ruleCode, previous.summary, previous.laneId, previous.createdAt);
          }
        }
        this.db.prepare(`UPDATE policy_event SET lane_id = ?, summary = ?, detail_json = ?
          WHERE rule_code = ? AND dedupe_key = ? AND resolved_at IS NULL
            AND (lane_id IS NOT ? OR summary IS NOT ? OR detail_json IS NOT ?)`)
          .run(laneId, input.summary, detailJson, input.ruleCode, key, laneId, input.summary, detailJson);
        return null;
      }
      if (friction) this.db.prepare(`INSERT INTO friction_entry (id, kind, summary, status, lane_id, rule_code, created_at)
        VALUES (?, 'policy_break', ?, 'open', ?, ?, ?)`).run(
        newId("fric"), row.summary, row.laneId, row.ruleCode, at);
      return { ...row, detail: decode(row.detail) };
    });
  }

  syncDigestReminders({ source, reminders }: SyncDigestRemindersInput): {
    source: string; reminders: PolicyEvent[]; resolvedCount: number;
  } {
    const prefix = digestReminderPrefix(source);
    if (!Array.isArray(reminders) || reminders.length > 200) {
      throw new PlatformValidationError("reminders must be an array of at most 200 items");
    }

    return this.transaction(() => {
      const activeKeys = new Set<string>();
      const now = this.now();
      for (const item of reminders) {
        if (item === null || typeof item !== "object" || Array.isArray(item)) {
          throw new PlatformValidationError("reminder must be an object");
        }
        const { key, summary, laneSlug, detail } = item;
        nonEmpty(key, "reminder key");
        if (key !== key.trim() || key.includes("\0")) {
          throw new PlatformValidationError("reminder key must be trimmed and contain no NUL characters");
        }
        const dedupeKey = prefix + key;
        if (activeKeys.has(dedupeKey)) throw new PlatformValidationError(`duplicate reminder key: ${key}`);
        activeKeys.add(dedupeKey);
        nonEmpty(summary, "reminder summary");
        if (detail != null && (typeof detail !== "object" || Array.isArray(detail)
          || ![Object.prototype, null].includes(Object.getPrototypeOf(detail)))) {
          throw new PlatformValidationError("reminder detail must be a plain JSON object");
        }

        let laneId: string | null = null;
        if (laneSlug != null && laneSlug !== "") {
          const lane = this.getLaneBySlug(laneSlug);
          if (lane === null) throw new PlatformNotFoundError(`lane ${laneSlug} not found`);
          laneId = lane.id;
        }
        this.recordDedupedPolicyEvent({
          ruleCode: "digest_reminder", laneId, summary,
          detail: { ...detail, source, key, routeTo: "digest_reminder", ownerPage: false },
        }, dedupeKey, now);
      }
      const { changes } = this.db.prepare(`UPDATE policy_event SET resolved_at = ?
        WHERE rule_code = 'digest_reminder' AND resolved_at IS NULL AND substr(dedupe_key, 1, length(?)) = ?
          AND dedupe_key NOT IN (SELECT value FROM json_each(?))`)
        .run(now, prefix, prefix, JSON.stringify([...activeKeys]));
      return { source, reminders: this.listDigestReminders(source), resolvedCount: Number(changes) };
    });
  }

  listDigestReminders(source?: string, limit = -1): PolicyEvent[] {
    const prefix = source === undefined ? null : digestReminderPrefix(source);
    return this.all<PolicyEventRow>(`SELECT ${policyEventColumns} FROM policy_event
      WHERE rule_code = 'digest_reminder' AND resolved_at IS NULL
        AND (? IS NULL OR substr(dedupe_key, 1, length(?)) = ?)
      ORDER BY created_at DESC, rowid DESC LIMIT ?`, prefix, prefix, prefix, limit)
      .map((row) => ({ ...row, detail: decode(row.detail) }));
  }

  resolveInactivePolicyEvents(ruleCode: string, activeKeys: readonly string[], at: string): number {
    return this.transaction(() => {
      const { changes } = this.db.prepare(`UPDATE policy_event SET resolved_at = ? WHERE rule_code = ? AND resolved_at IS NULL
        AND dedupe_key IS NOT NULL AND dedupe_key NOT IN (SELECT value FROM json_each(?))`)
        .run(at, ruleCode, JSON.stringify(activeKeys));
      this.db.prepare(`UPDATE friction_entry SET status = 'kept'
        WHERE kind = 'policy_break' AND status = 'open' AND rule_code = ? AND NOT EXISTS (
          SELECT 1 FROM policy_event
          WHERE rule_code = friction_entry.rule_code AND summary = friction_entry.summary AND resolved_at IS NULL
        )`).run(ruleCode);
      return Number(changes);
    });
  }

  resolvePolicyEventsForAgents(agentIds: readonly string[], at: string): void {
    if (agentIds.length === 0) return;
    const parked = new Set(agentIds);
    const ids = this.listOpenPolicyEvents().filter(({ detail }) => detail !== null && typeof detail === "object"
      && !Array.isArray(detail) && typeof detail.agentId === "string" && parked.has(detail.agentId)).map(({ id }) => id);
    if (ids.length === 0) return;
    this.transaction(() => {
      this.db.prepare(`UPDATE policy_event SET resolved_at = ? WHERE id IN (SELECT value FROM json_each(?))`)
        .run(at, JSON.stringify(ids));
      this.db.prepare(`UPDATE friction_entry SET status = 'kept'
        WHERE kind = 'policy_break' AND status = 'open' AND NOT EXISTS (
          SELECT 1 FROM policy_event
          WHERE rule_code = friction_entry.rule_code AND summary = friction_entry.summary AND resolved_at IS NULL
        )`).run();
    });
  }

  listOpenPolicyEvents(laneId?: string): PolicyEvent[] {
    return this.all<PolicyEventRow>(`SELECT ${policyEventColumns} FROM policy_event WHERE resolved_at IS NULL
      AND (? IS NULL OR lane_id = ?) ORDER BY created_at DESC, rowid DESC`, laneId ?? null, laneId ?? null)
      .map((row) => ({ ...row, detail: decode(row.detail) }));
  }

}
