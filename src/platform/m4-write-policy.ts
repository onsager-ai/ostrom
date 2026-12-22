import type { HostAccessCeiling, OrchestratorHost, OrchestratorSession, SendDeliveryMode, TokenExpiryWarning } from "./orchestrator-adapter.ts";
import { externalChoices } from "./external-inbox-protocol.ts";
import { telegramAuditActions } from "./telegram-protocol.ts";
import { decisionQuickActions } from "./types.ts";

const dayMs = 86_400_000;

export function evaluateTokenExpiry(
  expiresAt: string | null | undefined, nowMs = Date.now(), warningDays = 7,
): { warning: TokenExpiryWarning; daysRemaining: number | null } {
  if (expiresAt == null) return { warning: "none", daysRemaining: null };
  const remainingMs = Date.parse(expiresAt) - nowMs;
  if (!Number.isFinite(remainingMs)) return { warning: "expired", daysRemaining: null };
  if (remainingMs <= 0) return { warning: "expired", daysRemaining: 0 };
  return {
    warning: remainingMs <= warningDays * dayMs ? "expiring_soon" : "none",
    daysRemaining: Math.ceil(remainingMs / dayMs),
  };
}

const sessionWriteActions = ["start", "send", "settle", "unsettle", "unarchive", "stop", "interrupt", "archive"] as const;
export type SessionWriteAction = typeof sessionWriteActions[number];

export const operatorActions = [
  ...sessionWriteActions, "unlink",
  "pair_start", "pair_approve", "full_access_enable", "full_access_revoke",
] as const;
export const connectorOwnerActions = ["credential_ttl_update", "connector_pair_approve", "connector_pair_deny"] as const;
export type ConnectorOwnerAction = typeof connectorOwnerActions[number];
export const destructiveActions: readonly string[] = ["stop", "interrupt", "archive", "unlink"];
export type OperatorAction = typeof operatorActions[number];
export const decisionOperatorActions = decisionQuickActions.map((action) => `decision_${action}` as const);
export type DecisionOperatorAction = typeof decisionOperatorActions[number];
export const externalDecisionOperatorActions = externalChoices.map((action) => `external_inbox_${action}` as const);
export type ExternalDecisionOperatorAction = typeof externalDecisionOperatorActions[number];
export const operatorAuditActions = [
  ...operatorActions, ...connectorOwnerActions, ...decisionOperatorActions, ...externalDecisionOperatorActions, ...telegramAuditActions,
  "lifecycle", "decision_resolve",
] as const;
export type OperatorAuditAction = typeof operatorAuditActions[number];
export const policyErrorCodes = [
  "policy_unconfigured", "chief_pm_protected", "session_id_required", "confirmation_required", "reason_required",
  "owner_confirmation_required", "owner_identity_required", "host_not_found", "host_not_pending",
  "host_not_reachable", "host_expired", "host_unlinked", "host_read_only", "full_access_opt_in_required",
  "invalid_token_expiry", "invalid_pairing_secret_ref", "invalid_full_access_opt_in", "connector_unsupported", "invalid_input",
] as const;
export type PolicyErrorCode = typeof policyErrorCodes[number];

const serverWritePolicyConfigBrand: unique symbol = Symbol("ServerWritePolicyConfig");
const serverOwnerAllowlistBrand: unique symbol = Symbol("ServerOwnerAllowlist");
type ServerOwnerAllowlist = readonly string[] & { readonly [serverOwnerAllowlistBrand]: true };

export interface ServerWritePolicyConfig {
  readonly [serverWritePolicyConfigBrand]: true;
  readonly chiefPmSessionId: string | null;
  readonly chiefPmEnvironmentId: string | null;
  readonly protectedSessionIds: readonly string[];
  readonly ownerEmails: ServerOwnerAllowlist;
  readonly ownerSub: string | null;
}

// Construct at the server configuration boundary, using deployment settings only.
export function createServerWritePolicyConfig(settings: {
  chiefPmSessionId?: string | null | undefined;
  chiefPmEnvironmentId?: string | null | undefined;
  protectedSessionIds?: readonly string[];
  ownerEmails: readonly string[];
  ownerSub?: string | (() => string | undefined) | undefined;
}): ServerWritePolicyConfig {
  const { ownerSub } = settings;
  return Object.freeze({
    [serverWritePolicyConfigBrand]: true as const,
    chiefPmSessionId: settings.chiefPmSessionId?.trim().toLowerCase() || null,
    chiefPmEnvironmentId: settings.chiefPmEnvironmentId?.trim().toLowerCase() || null,
    protectedSessionIds: Object.freeze((settings.protectedSessionIds ?? []).map((id) => id.trim().toLowerCase())),
    get ownerSub() {
      return (typeof ownerSub === "function" ? ownerSub() : ownerSub)?.trim() || null;
    },
    ownerEmails: Object.freeze(Object.assign(settings.ownerEmails.map(normalizeEmail), {
      [serverOwnerAllowlistBrand]: true as const,
    })),
  });
}

const ownerActorBrand: unique symbol = Symbol("VerifiedOwnerActor");
export type OwnerIdentity = { email: string; sub?: string };
export type VerifiedOwnerActor = Readonly<OwnerIdentity & { [ownerActorBrand]: true }>;
export type VerifiedDecisionOwner = VerifiedOwnerActor & { readonly sub: string };
const verifiedOwnerActors = new WeakSet<VerifiedOwnerActor>();
const verifiedDecisionOwners = new WeakSet<VerifiedOwnerActor>();

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function verifyOwnerActor(
  identity: OwnerIdentity | string | null | undefined, serverOwnerAllowlist: ServerOwnerAllowlist,
): VerifiedOwnerActor {
  const authenticatedEmail = typeof identity === "string" ? identity : identity?.email;
  const email = typeof authenticatedEmail === "string" ? normalizeEmail(authenticatedEmail) : "";
  if (!/^[^\s@]+@[^\s@]+$/.test(email) || serverOwnerAllowlist?.[serverOwnerAllowlistBrand] !== true
    || !serverOwnerAllowlist.includes(email)) {
    throw new M4WritePolicyError("owner_identity_required", "a verified owner email is required");
  }
  const sub = typeof identity === "object" ? identity?.sub : undefined;
  const actor: VerifiedOwnerActor = Object.freeze({ email, ...(sub === undefined ? {} : { sub }), [ownerActorBrand]: true as const });
  verifiedOwnerActors.add(actor);
  return actor;
}

export function verifyDecisionOwner(identity: OwnerIdentity | string, config: ServerWritePolicyConfig): VerifiedDecisionOwner {
  if (config.ownerEmails.length !== 1 || config.ownerSub === null) {
    throw new M4WritePolicyError("policy_unconfigured", "configure exactly one owner email and Cloudflare Access subject");
  }
  const actor = verifyOwnerActor(identity, config.ownerEmails);
  if (actor.sub !== config.ownerSub) {
    throw new M4WritePolicyError("owner_identity_required", "the verified Cloudflare Access subject must match the owner");
  }
  verifiedDecisionOwners.add(actor);
  return actor as VerifiedDecisionOwner;
}

export function assertVerifiedDecisionOwner(actor: unknown): asserts actor is VerifiedDecisionOwner {
  if (!verifiedDecisionOwners.has(actor as VerifiedOwnerActor)) {
    throw new M4WritePolicyError("owner_identity_required", "a verified decision owner is required");
  }
}

export function isVerifiedOwnerActor(actor: unknown): actor is VerifiedOwnerActor {
  return verifiedOwnerActors.has(actor as VerifiedOwnerActor);
}

export function assertVerifiedOwnerActor(actor: unknown): asserts actor is VerifiedOwnerActor {
  if (!isVerifiedOwnerActor(actor)) {
    throw new M4WritePolicyError("owner_identity_required", "a verified owner email is required");
  }
}

export class M4WritePolicyError extends Error {
  readonly code: PolicyErrorCode;

  constructor(code: PolicyErrorCode, message: string) {
    super(message);
    this.name = "M4WritePolicyError";
    this.code = code;
  }
}

export function sanitizeClientRequestId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
  return cleaned && cleaned.length <= 128 ? cleaned : null;
}

export function assertWritePolicyConfigured(config: ServerWritePolicyConfig): void {
  if (!config.chiefPmSessionId || !config.ownerEmails.some((email) => /^[^\s@]+@[^\s@]+$/.test(email))) {
    throw new M4WritePolicyError("policy_unconfigured", "configure a Chief PM session and owner email before writing");
  }
}

export function assertWriteTargetAllowed(
  action: SessionWriteAction,
  target: { sessionId?: string | null | undefined },
  policyConfig: ServerWritePolicyConfig,
): void {
  const chiefPmSessionId = policyConfig?.chiefPmSessionId?.trim().toLowerCase();
  if (policyConfig?.[serverWritePolicyConfigBrand] !== true || !chiefPmSessionId) {
    throw new M4WritePolicyError("policy_unconfigured", "the Chief PM session must be configured before writing");
  }
  const sessionId = typeof target.sessionId === "string" ? target.sessionId.trim().toLowerCase() : "";
  if (!sessionId) {
    if (action !== "start") throw new M4WritePolicyError("session_id_required", `${action} requires a session ID`);
    return;
  }
  if (sessionId === chiefPmSessionId || policyConfig.protectedSessionIds.includes(sessionId)) {
    throw new M4WritePolicyError("chief_pm_protected", "writes to protected sessions are prohibited");
  }
}

export function validatePairingTokenExpiry(expiresAt: string, nowMs: number): string {
  const remainingMs = (typeof expiresAt === "string" ? Date.parse(expiresAt) : NaN) - nowMs;
  if (!Number.isFinite(remainingMs) || remainingMs <= 0 || remainingMs > 31 * dayMs) {
    throw new M4WritePolicyError("invalid_token_expiry", "tokenExpiresAt must be a future timestamp within 31 days");
  }
  return new Date(expiresAt).toISOString();
}

declare const resolvedSendDeliveryModeBrand: unique symbol;
export type ResolvedSendDeliveryMode = SendDeliveryMode & { readonly [resolvedSendDeliveryModeBrand]: true };

export const pendingQuestionGuard = "antigravity_pending_question";
export function resolveSendDeliveryMode(
  session: Pick<OrchestratorSession, "driver" | "hasPendingQuestion">, requestedMode: SendDeliveryMode,
): { effectiveMode: ResolvedSendDeliveryMode; forcedQueue: boolean; guardReason: typeof pendingQuestionGuard | null } {
  const forcedQueue = (session.driver || "").trim().toLowerCase() === "antigravity" && session.hasPendingQuestion === true;
  return {
    effectiveMode: (forcedQueue ? "queue" : requestedMode) as ResolvedSendDeliveryMode,
    forcedQueue,
    guardReason: forcedQueue ? pendingQuestionGuard : null,
  };
}

export interface OperatorConfirmation {
  confirmed?: boolean;
  secondConfirmed?: boolean;
  reason?: string;
  ownerConfirmed?: boolean;
}

export function validateConfirmation(action: OperatorAction, confirmation: OperatorConfirmation): void {
  switch (action) {
    case "pair_approve":
    case "full_access_enable":
    case "full_access_revoke": {
      if (confirmation.ownerConfirmed !== true) {
        throw new M4WritePolicyError("owner_confirmation_required", `${action} requires explicit confirmation from a human owner`);
      }
      return;
    }
    case "stop":
    case "interrupt":
    case "archive":
    case "unlink": {
      if (confirmation.confirmed !== true || confirmation.secondConfirmed !== true) {
        throw new M4WritePolicyError("confirmation_required", `${action} requires two confirmations`);
      }
      const reason = typeof confirmation.reason === "string" ? confirmation.reason.trim() : "";
      if (reason.length === 0 || reason.length > 500) {
        throw new M4WritePolicyError("reason_required", `${action} requires a reason of 1–500 characters`);
      }
      return;
    }
    case "pair_start":
    case "start":
    case "send":
    case "settle":
    case "unsettle":
    case "unarchive":
      if (confirmation.confirmed !== true) {
        throw new M4WritePolicyError("confirmation_required", `${action} requires confirmation`);
      }
      return;
    default:
      throw new M4WritePolicyError("confirmation_required", "unsupported confirmation action");
  }
}

export function assertHostAccessForAction(
  host: Pick<OrchestratorHost, "status" | "accessCeiling" | "tokenExpiresAt" | "fullAccessOptIn"> & Partial<Pick<OrchestratorHost, "transport">>,
  targetRuntimeCeiling: HostAccessCeiling, action: OperatorAction, nowMs = Date.now(),
): void {
  if (host.status === "unlinked") {
    throw new M4WritePolicyError("host_unlinked", `cannot ${action} on an unlinked host`);
  }
  if (host.status === "expired" || evaluateTokenExpiry(host.tokenExpiresAt, nowMs).warning === "expired") {
    throw new M4WritePolicyError("host_expired", `cannot ${action} with an expired host pairing`);
  }
  if (host.status !== "reachable" && host.transport !== "outbound_connector") {
    throw new M4WritePolicyError("host_not_reachable", `cannot ${action} on a ${host.status} host pairing`);
  }
  if (host.accessCeiling === "read-only") {
    throw new M4WritePolicyError("host_read_only", `cannot ${action} on a read-only host`);
  }
  if (targetRuntimeCeiling === "full-access" && (host.accessCeiling !== "full-access" || !host.fullAccessOptIn)) {
    throw new M4WritePolicyError("full_access_opt_in_required", `${action} requires explicit owner opt-in for full-access`);
  }
}
