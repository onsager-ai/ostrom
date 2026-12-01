import type { HostAccessCeiling, OrchestratorHost, OrchestratorSession, SendDeliveryMode, TokenExpiryWarning } from "./orchestrator-adapter.ts";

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
export type OperatorAction = typeof operatorActions[number];
type ConfirmedAction = Exclude<OperatorAction, "pair_start" | "full_access_revoke">;
export const policyErrorCodes = [
  "chief_pm_protected", "thread_id_required", "confirmation_required", "reason_required", "owner_confirmation_required",
  "host_expired", "host_unlinked", "host_read_only", "full_access_opt_in_required",
] as const;
export type PolicyErrorCode = typeof policyErrorCodes[number];

export interface WritePolicyConfig {
  chiefPmThreadId: string | null;
  protectedThreadIds?: readonly string[];
}

export class M4WritePolicyError extends Error {
  readonly code: PolicyErrorCode;

  constructor(code: PolicyErrorCode, message: string) {
    super(message);
    this.name = "M4WritePolicyError";
    this.code = code;
  }
}

export function assertWriteTargetAllowed(
  action: SessionWriteAction,
  target: { threadId?: string | null },
  policyConfig: WritePolicyConfig,
): void {
  const threadId = target.threadId?.trim().toLowerCase();
  if (!threadId) {
    if (action !== "start") throw new M4WritePolicyError("thread_id_required", `${action} requires a thread ID`);
    return;
  }
  if (threadId === policyConfig.chiefPmThreadId?.trim().toLowerCase()
    || policyConfig.protectedThreadIds?.some((id) => threadId === id.trim().toLowerCase())) {
    throw new M4WritePolicyError("chief_pm_protected", "writes to protected threads are prohibited");
  }
}

export const pendingQuestionGuard = "antigravity_pending_question";
export function resolveSendDeliveryMode(
  session: Pick<OrchestratorSession, "driver" | "hasPendingQuestion">, requestedMode: SendDeliveryMode,
): { effectiveMode: SendDeliveryMode; forcedQueue: boolean; guardReason: typeof pendingQuestionGuard | null } {
  if ((session.driver || "").trim().toLowerCase() === "antigravity" && session.hasPendingQuestion === true) {
    return { effectiveMode: "queue", forcedQueue: true, guardReason: pendingQuestionGuard };
  }
  return { effectiveMode: requestedMode, forcedQueue: false, guardReason: null };
}

export interface OperatorConfirmation {
  actor?: string;
  confirmed?: boolean;
  secondConfirmed?: boolean;
  reason?: string;
  ownerConfirmed?: boolean;
}

export function validateConfirmation(action: ConfirmedAction, confirmation: OperatorConfirmation): void {
  // The server supplies the actor from the authenticated operator identity.
  switch (action) {
    case "pair_approve":
    case "full_access_enable": {
      const actor = typeof confirmation.actor === "string" ? confirmation.actor.trim().toLowerCase() : "";
      if (confirmation.ownerConfirmed !== true || !actor || ["agent", "system", "anonymous"].includes(actor)) {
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
  host: Pick<OrchestratorHost, "status" | "accessCeiling" | "tokenExpiresAt" | "fullAccessOptIn">,
  targetRuntimeCeiling: HostAccessCeiling, action: OperatorAction, nowMs = Date.now(),
): void {
  if (host.status === "unlinked") {
    throw new M4WritePolicyError("host_unlinked", `cannot ${action} on an unlinked host`);
  }
  if (host.status === "expired" || evaluateTokenExpiry(host.tokenExpiresAt, nowMs).warning === "expired") {
    throw new M4WritePolicyError("host_expired", `cannot ${action} with an expired host pairing`);
  }
  if (host.accessCeiling === "read-only") {
    throw new M4WritePolicyError("host_read_only", `cannot ${action} on a read-only host`);
  }
  if (targetRuntimeCeiling === "full-access" && (host.accessCeiling !== "full-access" || !host.fullAccessOptIn)) {
    throw new M4WritePolicyError("full_access_opt_in_required", `${action} requires explicit owner opt-in for full-access`);
  }
}
