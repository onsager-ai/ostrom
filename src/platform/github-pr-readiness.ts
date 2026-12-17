import { createHash } from "node:crypto";

import { isTrackedRepository } from "./config.ts";
import { isValidUtcIsoTimestamp } from "./group-policy.ts";
import type { PlatformStore } from "./store.ts";
import type { GitHubPrActivity, GitHubPrCheck, GitHubPrState, Lane } from "./types.ts";

type CheckTransition = Pick<GitHubPrActivity, "sequence" | "observedAt">;
type ConfirmedChecks = {
  state: GitHubPrState;
  headSha: string;
  rollupState: Exclude<GitHubPrActivity["rollupState"], "error">;
};

export type PrCheckProjection = ConfirmedChecks & {
  confirmedAt: string;
  transition: CheckTransition | null;
};

function validTransition(value: unknown, confirmedAt: string): value is CheckTransition {
  if (value === null || typeof value !== "object" || !("sequence" in value) || !("observedAt" in value)) return false;
  return typeof value.sequence === "number" && Number.isSafeInteger(value.sequence) && value.sequence > 0
    && typeof value.observedAt === "string" && isValidUtcIsoTimestamp(value.observedAt)
    && Date.parse(value.observedAt) <= Date.parse(confirmedAt);
}

// SQLite validates JSON syntax, but a partial record must never establish a transition.
export function parsePrCheckProjection(json: string | null | undefined): PrCheckProjection | null {
  if (json == null) return null;
  let value: unknown;
  try { value = JSON.parse(json); } catch { return null; }
  if (!value || typeof value !== "object") return null;
  const { state, headSha, rollupState, confirmedAt, transition } = value as Partial<PrCheckProjection>;
  if ((state !== "open" && state !== "closed" && state !== "merged")
    || typeof headSha !== "string" || !/^[a-f\d]{40}$/i.test(headSha)
    || (rollupState !== "pending" && rollupState !== "success" && rollupState !== "failure" && rollupState !== "closed")
    || typeof confirmedAt !== "string" || !isValidUtcIsoTimestamp(confirmedAt)) return null;
  if (transition !== null && (state !== "open" || (rollupState !== "success" && rollupState !== "failure")
    || !validTransition(transition, confirmedAt))) return null;
  return { state, headSha, rollupState, confirmedAt, transition };
}

// Errors suspend readiness without creating a new transition on recovery. A confirmed
// change of head, PR state, or rollup ends the previous transition.
export function projectPrCheck(
  prior: PrCheckProjection | null,
  current: ConfirmedChecks,
  confirmedAt: string,
  activity: CheckTransition | null,
): PrCheckProjection {
  const sameOpenHead = prior?.state === "open" && current.state === "open" && prior.headSha === current.headSha;
  let transition: CheckTransition | null = null;
  if (sameOpenHead && (current.rollupState === "success" || current.rollupState === "failure")) {
    transition = prior.rollupState === current.rollupState ? prior.transition : activity;
  }
  return { ...current, confirmedAt, transition };
}

export type PrWaitTarget = { laneId: string; host: string; environmentId: string; threadId: string };

// The consumer resolves this from the current approval and assignment, never from PR links.
// A changed approval, trigger, target, or head requires a new wait with a new ID and start time.
export type ApprovedPrWait = {
  state: "approved_wait";
  id: string;
  assignmentId: string;
  waitingSince: string;
  repository: string;
  number: number;
  headSha: string;
  trigger: "checks_settled";
  target: PrWaitTarget;
};

export type PrWait = ApprovedPrWait | { state: "unknown" | "ambiguous" | "closed" | "superseded" };

export type PrReadinessEvidence = {
  check: (Pick<GitHubPrCheck, "headSha" | "rollupState" | "lastCheckedAt" | "lastError">
    & { state: GitHubPrState | null; projection: PrCheckProjection | null }) | null;
  reconciliationPending: boolean;
  merged: boolean;
  owners: Pick<Lane, "id" | "status" | "ownerHost" | "ownerEnvId" | "ownerThreadId">[];
  lastOwnerMoveAt: string | null;
};

export type PrCheckNextStep = {
  eventId: string;
  deliveryKey: string;
  waitId: string;
  assignmentId: string;
  repository: string;
  number: number;
  headSha: string;
  target: PrWaitTarget;
  observedAt: string;
  action: "continue_approved_work" | "repair_failed_checks";
};

// The native reader must reconcile the delivery key with the existing inbox and native
// queue/turn evidence. Return null when either read is incomplete.
export type PrNativeEvidence = {
  deliveryKey: string;
  observedAt: string;
  validUntil: string;
  delivery: "absent" | "unresolved" | "queued" | "started" | "handled";
  activeTurn: boolean | null;
  activeWorker: boolean | null;
  queuedWake: boolean | null;
  pendingInput: boolean | null;
  onHold: boolean | null;
  healthyHost: boolean | null;
};

type DeferredReason = "wait_unknown" | "ambiguous_owner" | "owner_unavailable" | "lane_on_hold"
  | "reconciliation_pending" | "pr_evidence_missing" | "check_transition_unconfirmed"
  | "native_evidence_missing" | "delivery_unresolved" | "wake_queued" | "active_turn" | "active_worker"
  | "pending_input" | "on_hold" | "host_unhealthy";

export type PrReadiness =
  | { status: "ready"; step: PrCheckNextStep }
  | { status: "deferred"; reason: DeferredReason }
  | { status: "stale"; reason: "pr_evidence_stale" }
  | { status: "superseded"; reason: "wait_changed" | "owner_changed" | "head_changed" | "before_wait" | "transition_changed" }
  | { status: "closed"; reason: "wait_closed" | "pr_closed" }
  | { status: "handled"; reason: "native_started" | "native_handled" };

type ReadOptions = {
  maxPrAgeMs: number;
  now: () => number;
  expectedDeliveryKey?: string | undefined;
};

function identifyStep(
  store: Pick<PlatformStore, "readGitHubPrReadinessEvidence">,
  wait: PrWait | null,
  { maxPrAgeMs, now, expectedDeliveryKey }: ReadOptions,
): PrReadiness {
  if (wait === null) return { status: "deferred", reason: "wait_unknown" };
  if (wait.state !== "approved_wait") {
    switch (wait.state) {
      case "unknown": return { status: "deferred", reason: "wait_unknown" };
      case "ambiguous": return { status: "deferred", reason: "ambiguous_owner" };
      case "closed": return { status: "closed", reason: "wait_closed" };
      case "superseded": return { status: "superseded", reason: "wait_changed" };
    }
  }

  const waitingSince = Date.parse(wait.waitingSince);
  if (!wait.id || !wait.assignmentId || !isTrackedRepository(wait.repository) || !Number.isSafeInteger(wait.number) || wait.number < 1
    || !/^[a-f\d]{40}$/i.test(wait.headSha) || wait.trigger !== "checks_settled"
    || !Number.isFinite(waitingSince) || waitingSince > now()) {
    return { status: "deferred", reason: "wait_unknown" };
  }
  const repository = wait.repository.toLowerCase();
  const headSha = wait.headSha.toLowerCase();
  const { target, number } = wait;
  if (!target?.laneId || !target.host || !target.environmentId || !target.threadId) {
    return { status: "deferred", reason: "owner_unavailable" };
  }
  const { check, owners, lastOwnerMoveAt, merged, reconciliationPending } =
    store.readGitHubPrReadinessEvidence(repository, number, target);
  if (owners.length > 1) return { status: "deferred", reason: "ambiguous_owner" };
  const owner = owners[0];
  if (!owner || owner.id !== target.laneId || !owner.ownerHost || !owner.ownerEnvId || !owner.ownerThreadId) {
    return { status: "deferred", reason: "owner_unavailable" };
  }
  if (owner.ownerHost !== target.host || owner.ownerEnvId !== target.environmentId || owner.ownerThreadId !== target.threadId
    || (lastOwnerMoveAt !== null && Date.parse(lastOwnerMoveAt) >= waitingSince)) {
    return { status: "superseded", reason: "owner_changed" };
  }
  if (owner.status === "archived") return { status: "closed", reason: "wait_closed" };
  if (owner.status === "paused") return { status: "deferred", reason: "lane_on_hold" };
  if (merged) return { status: "closed", reason: "pr_closed" };
  if (reconciliationPending) return { status: "deferred", reason: "reconciliation_pending" };
  const current = check?.projection;
  if (!check || !current || check.lastError !== null || check.lastCheckedAt !== current.confirmedAt
    || check.state !== current.state || check.headSha !== current.headSha || check.rollupState !== current.rollupState) {
    return { status: "deferred", reason: "pr_evidence_missing" };
  }
  const age = now() - Date.parse(current.confirmedAt);
  if (!(Number.isFinite(maxPrAgeMs) && age >= 0 && age <= maxPrAgeMs)) {
    return { status: "stale", reason: "pr_evidence_stale" };
  }
  if (current.state !== "open") return { status: "closed", reason: "pr_closed" };
  if (current.headSha !== headSha) return { status: "superseded", reason: "head_changed" };
  const transition = current.transition;
  if (!transition || (current.rollupState !== "success" && current.rollupState !== "failure")) {
    return expectedDeliveryKey === undefined
      ? { status: "deferred", reason: "check_transition_unconfirmed" }
      : { status: "superseded", reason: "transition_changed" };
  }
  if (!validTransition(transition, current.confirmedAt)) return { status: "deferred", reason: "pr_evidence_missing" };
  if (Date.parse(transition.observedAt) <= waitingSince) return { status: "superseded", reason: "before_wait" };

  const eventId = `github-pr-check:${repository}#${number}:${headSha}:${transition.sequence}`;
  const deliveryKey = createHash("sha256").update(JSON.stringify([
    eventId, wait.assignmentId, wait.id, waitingSince, wait.trigger, target.laneId, target.host, target.environmentId, target.threadId,
  ])).digest("hex");
  if (expectedDeliveryKey !== undefined && deliveryKey !== expectedDeliveryKey) {
    return { status: "superseded", reason: "transition_changed" };
  }
  return { status: "ready", step: {
    eventId, deliveryKey, waitId: wait.id, assignmentId: wait.assignmentId, repository, number, headSha, target, observedAt: transition.observedAt,
    action: current.rollupState === "failure" ? "repair_failed_checks" : "continue_approved_work",
  } };
}

/**
 * Local consumer entry point. Re-run immediately before handoff, with the same delivery key
 * when retrying an earlier result. A ready result is a proposal and carries no delivery receipt.
 */
export async function checkGitHubPrReadiness(
  store: Pick<PlatformStore, "readGitHubPrReadinessEvidence">,
  readWait: () => PrWait | null,
  readNative: (step: Readonly<PrCheckNextStep>) => Promise<PrNativeEvidence | null>,
  { maxPrAgeMs, now = Date.now, expectedDeliveryKey }: {
    maxPrAgeMs: number;
    now?: () => number;
    expectedDeliveryKey?: string | undefined;
  },
): Promise<PrReadiness> {
  const first = identifyStep(store, readWait(), { maxPrAgeMs, now, expectedDeliveryKey });
  if (first.status !== "ready") return first;

  let native: PrNativeEvidence | null;
  try {
    native = await readNative(first.step);
  } catch {
    native = null;
  }
  const current = identifyStep(store, readWait(), { maxPrAgeMs, now, expectedDeliveryKey: first.step.deliveryKey });
  if (current.status !== "ready") return current;

  const checkedAt = now();
  if (!native || native.deliveryKey !== current.step.deliveryKey
    || !(Date.parse(native.observedAt) <= checkedAt && checkedAt < Date.parse(native.validUntil))) {
    return { status: "deferred", reason: "native_evidence_missing" };
  }
  switch (native.delivery) {
    case "started": return { status: "handled", reason: "native_started" };
    case "handled": return { status: "handled", reason: "native_handled" };
    case "queued": return { status: "deferred", reason: "wake_queued" };
    case "unresolved": return { status: "deferred", reason: "delivery_unresolved" };
    case "absent": break;
    default: return { status: "deferred", reason: "native_evidence_missing" };
  }
  if (native.queuedWake === true) return { status: "deferred", reason: "wake_queued" };
  if (native.activeTurn === true) return { status: "deferred", reason: "active_turn" };
  if (native.activeWorker === true) return { status: "deferred", reason: "active_worker" };
  if (native.pendingInput === true) return { status: "deferred", reason: "pending_input" };
  if (native.onHold === true) return { status: "deferred", reason: "on_hold" };
  if (native.healthyHost === false) return { status: "deferred", reason: "host_unhealthy" };
  if (native.queuedWake !== false || native.activeTurn !== false || native.activeWorker !== false
    || native.pendingInput !== false || native.onHold !== false || native.healthyHost !== true) {
    return { status: "deferred", reason: "native_evidence_missing" };
  }
  return current;
}
