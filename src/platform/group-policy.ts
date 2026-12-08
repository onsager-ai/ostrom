import { PlatformForbiddenError } from "./errors.ts";

export const DEFAULT_LANE_GROUP = "foreground" as const;
export const DEFAULT_CONFIGURED_GROUPS = ["foreground", "background"] as const;
export const DEFAULT_ROSTER_MAX_AGE_MS = 5 * 60_000;
export const DEFAULT_CLOCK_SKEW_MS = 60_000;
export const NATIVE_CHIEF_ALLOWED_MESSAGE_KINDS = ["decision-request", "blocked", "alert"] as const;
export const INBOX_CHIEF_ALLOWED_MESSAGE_KINDS = ["decision-request", "blocked", "alert", "review-request", "merge-request", "escalation", "work-request"] as const;
export const CHIEF_ALLOWED_MESSAGE_KINDS = NATIVE_CHIEF_ALLOWED_MESSAGE_KINDS;
export const INBOX_TO_NATIVE_KIND_MAP: Readonly<Record<string, string>> = Object.freeze({ decision: "decision-request", decision_request: "decision-request", blocked: "blocked", alert: "alert", review_request: "review-request", merge_request: "merge-request", escalation: "escalation", work_request: "work-request", result: "result", status: "status" });
export const CHIEF_PREVIOUS_THREAD_MAX_AGE_MS = 30 * 86_400_000;

export type MessageChannel = "direct_t3_send" | "ostrom_message_send" | "router_queue_send";
export type CallerKind = "manager" | "worker" | "unknown";
export interface RosterLaneRecord {
  id: string; name?: string | undefined; state: string; role: string;
  host?: string | null | undefined; env?: string | null | undefined; thread?: string | null | undefined; group?: string | null | undefined;
  previous_threads?: readonly RosterPreviousThread[] | undefined;
}
export interface RosterPreviousThread { env?: string | null | undefined; thread?: string | null | undefined; moved_at?: string | null | undefined; }
export interface RosterSnapshotDocument {
  schema: "ostrom-roster/v1"; generation: number; as_of: string; generated_at?: string | undefined;
  lanes: readonly RosterLaneRecord[];
}
export type GroupPolicyReason =
  | "chief_direct_allowed" | "foreground_direct_allowed" | "legacy_worker_direct_preserved" | "background_peer_allowed" | "chief_inbox_allowed" | "foreground_to_background_inbox_allowed" | "router_queue_allowed"
  | "roster_unavailable" | "roster_invalid" | "roster_stale" | "roster_generation_changed" | "worker_denied" | "worker_background_send_denied" | "unenrolled_sender_denied" | "unenrolled_target_denied" | "target_inactive_denied" | "target_endpoint_missing" | "self_send_denied" | "unknown_group_denied" | "background_direct_send_denied" | "cross_group_direct_send_denied" | "cross_group_denied" | "target_not_inbox_eligible" | "chief_intake_kind_denied";
export interface GroupPolicyDecision {
  allow: boolean; reason: GroupPolicyReason; message: string; fix?: string | undefined;
  senderLaneSlug: string | null; senderGroup: string | null; targetLaneSlug: string | null; targetGroup: string | null; rosterGeneration: number | null;
}
export interface GroupMessagePolicyRequest {
  channel: MessageChannel; snapshot: unknown; fetchedAtMs?: number | null | undefined; nowMs?: number | undefined; maxAgeMs?: number | undefined; maxClockSkewMs?: number | undefined;
  configuredGroups?: readonly string[] | undefined; chiefAllowedKinds?: readonly string[] | undefined; expectedRosterGeneration?: number | undefined; callerKind?: CallerKind | undefined;
  verifiedChiefDirectAuthority?: boolean | undefined;
  systemOrigin?: "owner_decision_outbox" | undefined;
  sender: { laneSlug?: string | null | undefined; env?: string | null | undefined; thread?: string | null | undefined };
  target: { laneSlug?: string | null | undefined; env?: string | null | undefined; thread?: string | null | undefined };
  kind?: string | null | undefined;
  reId?: string | null | undefined; eta?: string | null | undefined; allowCorrelatedChiefStatusEta?: boolean | undefined;
}

export function resolveEffectiveGroup(group: unknown): string | null {
  if (group === undefined || group === null) return DEFAULT_LANE_GROUP;
  if (typeof group !== "string") return null;
  const trimmed = group.trim(); return trimmed === "" ? DEFAULT_LANE_GROUP : trimmed;
}
export function mapInboxKindToNativeKind(kind: string | null | undefined): string | null {
  const normalized = kind?.trim().toLowerCase() || null;
  if (normalized === null) return null;
  return Object.hasOwn(INBOX_TO_NATIVE_KIND_MAP, normalized) ? INBOX_TO_NATIVE_KIND_MAP[normalized]! : normalized;
}
export function isValidUtcIsoTimestamp(value: string | null | undefined): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z$/.test(trimmed)) return false;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().startsWith(trimmed.slice(0, 16));
}
export function isValidUtcIsoMinuteTimestamp(value: string | null | undefined): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/.test(trimmed)) return false;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === `${trimmed.slice(0, 16)}:00.000Z`;
}
export function chiefCorrelationPrefixes(chiefLane: Pick<RosterLaneRecord, "thread" | "previous_threads">, nowMs = Date.now(), maxAgeMs = CHIEF_PREVIOUS_THREAD_MAX_AGE_MS): string[] {
  const prefixes: string[] = [];
  const thread = chiefLane.thread;
  if (typeof thread === "string" && thread.trim().length >= 8) prefixes.push(thread.trim().slice(-8));
  for (const entry of chiefLane.previous_threads ?? []) {
    if (typeof entry.thread !== "string" || entry.thread.trim().length < 8 || typeof entry.moved_at !== "string") continue;
    const movedMs = Date.parse(entry.moved_at);
    const age = nowMs - movedMs;
    if (Number.isFinite(movedMs) && age >= 0 && age <= maxAgeMs) prefixes.push(entry.thread.trim().slice(-8));
  }
  return [...new Set(prefixes)];
}
export function isValidChiefCorrelationRef(reId: string | null | undefined, chiefLane: Pick<RosterLaneRecord, "thread" | "previous_threads">, nowMs = Date.now(), maxAgeMs = CHIEF_PREVIOUS_THREAD_MAX_AGE_MS): boolean {
  const match = reId?.trim().match(/^([^:\s]{8}):([1-9][0-9]*)$/);
  return match !== undefined && match !== null && chiefCorrelationPrefixes(chiefLane, nowMs, maxAgeMs).includes(match[1]!);
}
export function isChiefIntakeAllowed(input: { kind?: string | null | undefined; reId?: string | null | undefined; eta?: string | null | undefined; chiefLane: Pick<RosterLaneRecord, "thread" | "previous_threads">; nowMs?: number | undefined; chiefAllowedKinds?: readonly string[] | undefined; allowCorrelatedChiefStatusEta?: boolean | undefined }): boolean {
  const normalized = input.kind?.trim().toLowerCase() || null;
  if (normalized === null || normalized === "eta") return false;
  const allowed = input.chiefAllowedKinds ?? NATIVE_CHIEF_ALLOWED_MESSAGE_KINDS;
  if (allowed.includes(normalized)) return true;
  const correlated = isValidChiefCorrelationRef(input.reId, input.chiefLane, input.nowMs);
  if (normalized === "result") return correlated;
  if (normalized === "status") return input.allowCorrelatedChiefStatusEta === true && correlated && isValidUtcIsoMinuteTimestamp(input.eta);
  return false;
}
export function isConfiguredGroup(group: string, configuredGroups: readonly string[] = DEFAULT_CONFIGURED_GROUPS): boolean { return configuredGroups.includes(group); }

export function parseRosterSnapshot(raw: unknown): RosterSnapshotDocument | null {
  let value = raw;
  if (typeof raw === "string" || Buffer.isBuffer(raw)) {
    try { value = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8")); } catch { return null; }
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (record.schema !== "ostrom-roster/v1" || !Number.isSafeInteger(record.generation) || (record.generation as number) < 0 || typeof record.as_of !== "string" || !Array.isArray(record.lanes)) return null;
  const lanes: RosterLaneRecord[] = [];
  for (const item of record.lanes) {
    if (typeof item !== "object" || item === null) return null;
    const lane = item as Record<string, unknown>;
    if (typeof lane.id !== "string" || lane.id.trim() === "" || typeof lane.state !== "string" || typeof lane.role !== "string") return null;
    if (lane.group !== undefined && lane.group !== null && typeof lane.group !== "string") return null;
    if (lane.previous_threads !== undefined && (!Array.isArray(lane.previous_threads) || lane.previous_threads.some((entry) => typeof entry !== "object" || entry === null))) return null;
    lanes.push(lane as unknown as RosterLaneRecord);
  }
  return { schema: "ostrom-roster/v1", generation: record.generation as number, as_of: record.as_of, ...(typeof record.generated_at === "string" ? { generated_at: record.generated_at } : {}), lanes };
}
export function checkRosterFreshness(snapshot: unknown, options: { fetchedAtMs?: number | null | undefined; nowMs?: number | undefined; maxAgeMs?: number | undefined; maxClockSkewMs?: number | undefined } = {}): { fresh: boolean; reason: "roster_unavailable" | "roster_invalid" | "roster_stale" | null; snapshot: RosterSnapshotDocument | null; ageMs: number | null; generation: number | null } {
  if (snapshot == null) return { fresh: false, reason: "roster_unavailable", snapshot: null, ageMs: null, generation: null };
  const parsed = parseRosterSnapshot(snapshot);
  if (parsed === null) return { fresh: false, reason: "roster_invalid", snapshot: null, ageMs: null, generation: null };
  const now = options.nowMs ?? Date.now();
  const fetched = options.fetchedAtMs;
  if (fetched == null || !Number.isFinite(fetched)) return { fresh: false, reason: "roster_stale", snapshot: parsed, ageMs: null, generation: parsed.generation };
  const ageMs = now - fetched;
  const fresh = ageMs <= (options.maxAgeMs ?? DEFAULT_ROSTER_MAX_AGE_MS) && fetched - now <= (options.maxClockSkewMs ?? DEFAULT_CLOCK_SKEW_MS);
  return { fresh, reason: fresh ? null : "roster_stale", snapshot: parsed, ageMs, generation: parsed.generation };
}
export function resolveActiveLaneByIdentity(lanes: readonly RosterLaneRecord[], identity: { env?: string | null | undefined; thread?: string | null | undefined }): RosterLaneRecord | null {
  if (!identity.thread?.trim()) return null;
  const matches = lanes.filter((lane) => lane.state === "active" && lane.thread === identity.thread && (!identity.env?.trim() || lane.env === identity.env));
  return matches.length === 1 ? matches[0] ?? null : null;
}
export function resolveLaneBySlug(lanes: readonly RosterLaneRecord[], slug: string): RosterLaneRecord | null { return lanes.find((lane) => lane.id === slug.trim()) ?? null; }
export function isDelegatedWorkerThread(threadId: string | null | undefined): boolean { return threadId?.startsWith("thread:delegated-task:") ?? false; }

const messageFor = (reason: GroupPolicyReason): string => reason.replaceAll("_", " ");
function decision(allow: boolean, reason: GroupPolicyReason, sender: RosterLaneRecord | null = null, target: RosterLaneRecord | null = null, generation: number | null = null): GroupPolicyDecision {
  return { allow, reason, message: messageFor(reason), senderLaneSlug: sender?.id ?? null, senderGroup: sender ? resolveEffectiveGroup(sender.group) : null, targetLaneSlug: target?.id ?? null, targetGroup: target ? resolveEffectiveGroup(target.group) : null, rosterGeneration: generation };
}

export function evaluateGroupMessagePolicy(request: GroupMessagePolicyRequest): GroupPolicyDecision {
  const freshness = checkRosterFreshness(request.snapshot, request);
  const lanes = freshness.snapshot?.lanes ?? [];
  const configured = request.configuredGroups ?? DEFAULT_CONFIGURED_GROUPS;
  const kind = request.kind?.trim().toLowerCase() || null;
  const worker = request.callerKind === "worker" || isDelegatedWorkerThread(request.sender.thread);
  const bySender = (): RosterLaneRecord | null => request.sender.thread?.trim()
    ? resolveActiveLaneByIdentity(lanes, request.sender)
    : request.sender.laneSlug ? resolveLaneBySlug(lanes, request.sender.laneSlug) : null;
  const byTarget = (): RosterLaneRecord | null => {
    if (request.target.laneSlug) return resolveLaneBySlug(lanes, request.target.laneSlug);
    if (!request.target.thread?.trim()) return null;
    const matches = lanes.filter((lane) => lane.thread === request.target.thread && (!request.target.env?.trim() || lane.env === request.target.env));
    return matches.length === 1 ? matches[0] ?? null : null;
  };
  if (request.channel === "direct_t3_send" && request.verifiedChiefDirectAuthority && !worker) {
    const target = byTarget();
    if (target?.role === "chief_pm" && !isChiefIntakeAllowed({ kind, reId: request.reId, eta: request.eta, chiefLane: target, nowMs: request.nowMs, chiefAllowedKinds: request.chiefAllowedKinds ?? NATIVE_CHIEF_ALLOWED_MESSAGE_KINDS, allowCorrelatedChiefStatusEta: request.allowCorrelatedChiefStatusEta })) return decision(false, "chief_intake_kind_denied", bySender(), target, freshness.generation);
    return decision(true, "chief_direct_allowed", bySender(), target, freshness.generation);
  }
  if (request.channel === "direct_t3_send" && freshness.fresh) {
    const sender = bySender();
    if (sender?.role === "chief_pm" && sender.state === "active" && !worker) {
      const target = byTarget();
      if (target?.role === "chief_pm" && !isChiefIntakeAllowed({ kind, reId: request.reId, eta: request.eta, chiefLane: target, nowMs: request.nowMs, chiefAllowedKinds: request.chiefAllowedKinds ?? NATIVE_CHIEF_ALLOWED_MESSAGE_KINDS, allowCorrelatedChiefStatusEta: request.allowCorrelatedChiefStatusEta })) return decision(false, "chief_intake_kind_denied", sender, target, freshness.generation);
      return decision(true, "chief_direct_allowed", sender, target, freshness.generation);
    }
  }
  if (!freshness.fresh) return decision(false, freshness.reason ?? "roster_stale", null, null, freshness.generation);
  const sender = bySender();
  const target = byTarget();
  const senderGroup = sender ? resolveEffectiveGroup(sender.group) : null;
  const targetGroup = target ? resolveEffectiveGroup(target.group) : null;
  const deny = (reason: GroupPolicyReason): GroupPolicyDecision => decision(false, reason, sender, target, freshness.generation);
  if ((sender && senderGroup === null) || (target && targetGroup === null)) return deny("unknown_group_denied");
  if (request.channel === "direct_t3_send") {
    if (worker) {
      if (target) {
        if (!isConfiguredGroup(targetGroup!, configured)) return deny("unknown_group_denied");
        if (targetGroup !== "foreground") return deny("worker_background_send_denied");
      }
      return decision(true, "legacy_worker_direct_preserved", sender, target, freshness.generation);
    }
    if (!sender || sender.state !== "active") return deny("unenrolled_sender_denied");
    if (!isConfiguredGroup(senderGroup!, configured)) return deny("unknown_group_denied");
    if (senderGroup === "background") return deny("background_direct_send_denied");
    if (target) {
      if (target.state !== "active") return deny("target_inactive_denied");
      if (!isConfiguredGroup(targetGroup!, configured)) return deny("unknown_group_denied");
      if (targetGroup !== "foreground") return deny("cross_group_direct_send_denied");
      if (target.role === "chief_pm" && !isChiefIntakeAllowed({ kind, reId: request.reId, eta: request.eta, chiefLane: target, nowMs: request.nowMs, chiefAllowedKinds: request.chiefAllowedKinds ?? NATIVE_CHIEF_ALLOWED_MESSAGE_KINDS, allowCorrelatedChiefStatusEta: request.allowCorrelatedChiefStatusEta })) return deny("chief_intake_kind_denied");
    }
    return decision(true, "foreground_direct_allowed", sender, target, freshness.generation);
  }
  if (request.channel === "ostrom_message_send") {
    if (worker) return deny("worker_denied");
    if (!sender || sender.state !== "active") return deny("unenrolled_sender_denied");
    if (!target) return deny("unenrolled_target_denied");
    if (target.state !== "active") return deny("target_inactive_denied");
    if (target.id === sender.id) return deny("self_send_denied");
    if (!isConfiguredGroup(senderGroup!, configured) || !isConfiguredGroup(targetGroup!, configured)) return deny("unknown_group_denied");
    if (target.role === "chief_pm") return isChiefIntakeAllowed({ kind: mapInboxKindToNativeKind(request.kind), reId: request.reId, eta: request.eta, chiefLane: target, nowMs: request.nowMs, chiefAllowedKinds: request.chiefAllowedKinds ?? INBOX_CHIEF_ALLOWED_MESSAGE_KINDS, allowCorrelatedChiefStatusEta: request.allowCorrelatedChiefStatusEta }) ? decision(true, "chief_inbox_allowed", sender, target, freshness.generation) : deny("chief_intake_kind_denied");
    if (sender.role === "chief_pm") return targetGroup === "background" ? decision(true, "chief_inbox_allowed", sender, target, freshness.generation) : deny("target_not_inbox_eligible");
    if (senderGroup === "background") return targetGroup === "background" ? decision(true, "background_peer_allowed", sender, target, freshness.generation) : deny("cross_group_denied");
    return targetGroup === "background" ? decision(true, "foreground_to_background_inbox_allowed", sender, target, freshness.generation) : deny("target_not_inbox_eligible");
  }
  if (request.expectedRosterGeneration !== undefined && freshness.generation !== request.expectedRosterGeneration) return deny("roster_generation_changed");
  if (!target) return deny("unenrolled_target_denied");
  if (target.state !== "active") return deny("target_inactive_denied");
  if (!target.env || !target.thread) return deny("target_endpoint_missing");
  if (!isConfiguredGroup(targetGroup!, configured)) return deny("unknown_group_denied");
  if (targetGroup !== "background" && target.role !== "chief_pm") return deny("target_not_inbox_eligible");
  if (request.systemOrigin === "owner_decision_outbox") {
    if (mapInboxKindToNativeKind(request.kind) !== "decision-request") return deny("chief_intake_kind_denied");
    return decision(true, "router_queue_allowed", null, target, freshness.generation);
  }
  if (!sender || sender.state !== "active") return deny("unenrolled_sender_denied");
  if (sender.id === target.id) return deny("self_send_denied");
  if (!isConfiguredGroup(senderGroup!, configured)) return deny("unknown_group_denied");
  if (target.role === "chief_pm" && !isChiefIntakeAllowed({ kind: mapInboxKindToNativeKind(request.kind), reId: request.reId, eta: request.eta, chiefLane: target, nowMs: request.nowMs, chiefAllowedKinds: request.chiefAllowedKinds ?? INBOX_CHIEF_ALLOWED_MESSAGE_KINDS, allowCorrelatedChiefStatusEta: request.allowCorrelatedChiefStatusEta })) return deny("chief_intake_kind_denied");
  if (sender.role !== "chief_pm" && senderGroup === "background" && target.role !== "chief_pm" && targetGroup !== "background") return deny("cross_group_denied");
  return decision(true, "router_queue_allowed", sender, target, freshness.generation);
}

export interface RosterSnapshotReader { readRosterSnapshot(): { etag: string; body: Buffer }; }
export class GroupMessagePolicyError extends PlatformForbiddenError {
  readonly decision: GroupPolicyDecision;
  readonly reason: GroupPolicyReason;
  constructor(value: GroupPolicyDecision) { super(value.message); this.name = "GroupMessagePolicyError"; this.decision = value; this.reason = value.reason; }
}
export function evaluateStoreGroupMessagePolicy(reader: RosterSnapshotReader, request: Omit<GroupMessagePolicyRequest, "snapshot" | "fetchedAtMs">): GroupPolicyDecision {
  const snapshot = parseRosterSnapshot(reader.readRosterSnapshot().body);
  return evaluateGroupMessagePolicy({ ...request, snapshot, fetchedAtMs: request.nowMs ?? Date.now() });
}
export function assertGroupMessageAllowed(value: GroupPolicyDecision): void { if (!value.allow) throw new GroupMessagePolicyError(value); }
