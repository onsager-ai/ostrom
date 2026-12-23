import { createHash, randomBytes } from "node:crypto";
import type { SQLInputValue } from "node:sqlite";
import { PlatformConflictError, PlatformForbiddenError, PlatformNotFoundError, PlatformValidationError } from "./errors.ts";
import { isValidUtcIsoTimestamp, mapInboxKindToNativeKind } from "./group-policy.ts";

export type LaneInboxStatus = "queued" | "leased" | "acked" | "dead";
export const SYSTEM_DECISION_OUTBOX_SENDER_SLUG = "ostrom-decision-outbox" as const;
export const SYSTEM_DECISION_OUTBOX_FROM = "native:ostrom:decision-outbox" as const;
export interface LaneInboxMessage {
  id: string; senderLaneId: string | null; senderLaneSlug: string; senderRole: string; targetLaneId: string; targetLaneSlug: string; targetRole: string;
  kind: string; reId: string | null; eta: string | null; wbMsgId: string; bodySha256: string; clientRequestId: string; body: string | null;
  status: LaneInboxStatus; attempts: number; leaseOwner: string | null; leasedAt: string | null; leaseExpiresAt: string | null; lastError: string | null;
  t3ReceiptId: string | null; queuedAtT3: string | null; createdAt: string; updatedAt: string; ackedAt: string | null; bodyPrunedAt: string | null;
}
export interface EnqueueLaneInboxInput { callerEnvironment: string; callerThread: string; to: string; kind: string; body: string; reId?: string | undefined; eta?: string | undefined; clientRequestId?: string | undefined; nowMs?: number | undefined; }
export interface EnqueueSystemDecisionNoticeInput { targetLaneSlug: string; body: string; clientRequestId: string; wbMsgId: string; reId?: string | undefined; nowMs?: number | undefined; }
export interface EnqueueLaneInboxResult { message: LaneInboxMessage; deduplicated: boolean; }
export interface ListLaneInboxFilter { inbox?: boolean | undefined; unread?: boolean | undefined; lane?: string | undefined; status?: LaneInboxStatus | undefined; limit?: number | undefined; callerEnvironment?: string | undefined; callerThread?: string | undefined; }
export interface LeaseLaneInboxInput { leaseOwner: string; leaseTtlMs: number; pausedLaneSlugs: readonly string[]; maxAttempts: number; now: string; skippedLaneSlugs?: readonly string[] | undefined; skippedIds?: readonly string[] | undefined; }
export interface LaneInboxLeaseKey { id: string; leaseOwner: string; receiptId?: string | undefined; queuedAtT3?: string | undefined; error?: string | undefined; countAttempt?: boolean | undefined; maxAttempts?: number | undefined; }
interface Reader { get<T>(sql: string, ...args: SQLInputValue[]): T | null; all<T>(sql: string, ...args: SQLInputValue[]): T[]; run(sql: string, ...args: SQLInputValue[]): { changes: number | bigint }; exec(sql: string): void; }
const columns = `id, sender_lane_id AS senderLaneId, sender_lane_slug AS senderLaneSlug, sender_role AS senderRole, target_lane_id AS targetLaneId,
 target_lane_slug AS targetLaneSlug, target_role AS targetRole, kind, re_id AS reId, eta, wb_msg_id AS wbMsgId, body_sha256 AS bodySha256,
 client_request_id AS clientRequestId, body, status, attempts, lease_owner AS leaseOwner, leased_at AS leasedAt,
 lease_expires_at AS leaseExpiresAt, last_error AS lastError, t3_receipt_id AS t3ReceiptId, queued_at_t3 AS queuedAtT3,
 created_at AS createdAt, updated_at AS updatedAt, acked_at AS ackedAt, body_pruned_at AS bodyPrunedAt`;
export function stripAuthoredFooters(body: string): string { return body.replace(/^\s*--\s*WB_MSG\b.*$/gim, "").trimEnd().trim(); }
export function formatLaneInboxDeliveryMessage(row: LaneInboxMessage, fromRef: string, sentUtcMinute = `${row.createdAt.slice(0, 16)}Z`): string {
  const isSystemDecision = row.senderLaneId === null && row.senderRole === "system"
    && row.senderLaneSlug === SYSTEM_DECISION_OUTBOX_SENDER_SLUG && row.kind === "decision";
  const wireKind = row.targetRole === "chief_pm" && !isSystemDecision ? mapInboxKindToNativeKind(row.kind) ?? row.kind : row.kind;
  return `[Ostrom Inbox ${row.id} · from=${row.senderLaneSlug} · attempt=${row.attempts}]\n${row.body ?? ""}\n\n-- WB_MSG from=${fromRef} kind=${wireKind} sent=${sentUtcMinute} id=${row.wbMsgId} re=${row.reId ?? "none"}${row.eta ? ` eta=${row.eta}` : ""} inbox_id=${row.id} attempt=${row.attempts}`;
}
export function validateLaneInboxMessage(input: EnqueueLaneInboxInput) {
  const to = input.to.trim(), kind = input.kind.trim(), trimmedBody = input.body.trim();
  if (Buffer.byteLength(trimmedBody, "utf8") > 65_536) throw new PlatformValidationError("Message body must be non-empty and at most 65536 UTF-8 bytes");
  const body = stripAuthoredFooters(trimmedBody);
  if (!to || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(kind)) throw new PlatformValidationError("Invalid lane or message kind");
  if (!body || Buffer.byteLength(body, "utf8") > 65_536) throw new PlatformValidationError("Message body must be non-empty and at most 65536 UTF-8 bytes");
  const reId = input.reId === undefined ? null : input.reId.trim();
  const eta = input.eta;
  if (reId !== null && reId === "") throw new PlatformValidationError("re must be non-empty");
  if (eta !== undefined && !isValidUtcIsoTimestamp(eta)) throw new PlatformValidationError("eta must be a UTC ISO timestamp");
  const requestId = input.clientRequestId === undefined ? `inb_req_${randomBytes(12).toString("hex")}` : input.clientRequestId.trim();
  if (!requestId || requestId.length > 128) throw new PlatformValidationError("client_request_id must be 1 to 128 characters");
  return { to, kind, body, reId, eta: eta ?? null, requestId, digest: createHash("sha256").update(body, "utf8").digest("hex") };
}

export function validateSystemDecisionNotice(input: EnqueueSystemDecisionNoticeInput) {
  const to = input.targetLaneSlug.trim();
  const requestId = input.clientRequestId.trim();
  const wbMsgId = input.wbMsgId.trim();
  const reId = input.reId === undefined ? null : input.reId.trim();
  const body = stripAuthoredFooters(input.body.trim());
  if (!to) throw new PlatformValidationError("target lane must be non-empty");
  if (!requestId || requestId.length > 256) throw new PlatformValidationError("client_request_id must be 1 to 256 characters");
  if (!wbMsgId || wbMsgId.length > 128) throw new PlatformValidationError("wb_msg_id must be 1 to 128 characters");
  if (reId !== null && !reId) throw new PlatformValidationError("re must be non-empty");
  if (!body || Buffer.byteLength(body, "utf8") > 65_536) throw new PlatformValidationError("Message body must be non-empty and at most 65536 UTF-8 bytes");
  return { to, kind: "decision", body, reId, eta: null, requestId, wbMsgId, digest: createHash("sha256").update(body, "utf8").digest("hex") };
}

export function matchLaneInboxRetry(
  existing: LaneInboxMessage,
  input: Pick<ReturnType<typeof validateLaneInboxMessage>, "to" | "kind" | "reId" | "eta" | "digest"> & { wbMsgId?: string },
  senderLaneId: string | null,
): EnqueueLaneInboxResult {
  if (existing.senderLaneId !== senderLaneId || existing.targetLaneSlug !== input.to || existing.kind !== input.kind
      || existing.reId !== input.reId || existing.eta !== input.eta || existing.bodySha256 !== input.digest
      || (input.wbMsgId !== undefined && existing.wbMsgId !== input.wbMsgId)) {
    throw new PlatformConflictError("client_request_id already used for another message");
  }
  return { message: existing, deduplicated: true };
}

export function enqueueLaneInboxMessage(db: Reader, input: EnqueueLaneInboxInput, now: string): EnqueueLaneInboxResult {
  const message = validateLaneInboxMessage(input);
  const { to, kind, body, reId, eta, requestId, digest } = message;
  const lanes = db.all<{ id: string; slug: string; role: string; owner_env_id: string | null; owner_thread_id: string | null }>("SELECT id, slug, role, owner_env_id, owner_thread_id FROM lane WHERE status = 'active'");
  const sender = lanes.find((x) => x.owner_env_id === input.callerEnvironment && x.owner_thread_id === input.callerThread);
  const target = lanes.find((x) => x.slug === to);
  if (!sender || !target) throw new PlatformNotFoundError("Enrolled sender or target lane not found");
  db.exec("BEGIN IMMEDIATE");
  try {
    const existing = db.get<LaneInboxMessage>(`SELECT ${columns} FROM lane_inbox WHERE sender_lane_slug = ? AND client_request_id = ?`, sender.slug, requestId);
    if (existing) {
      const result = matchLaneInboxRetry(existing, message, sender.id);
      db.exec("COMMIT"); return result;
    }
    const seq = db.get<{ next_seq: number }>("INSERT INTO lane_inbox_seq(lane_id,next_seq) VALUES (?,1) ON CONFLICT(lane_id) DO UPDATE SET next_seq=next_seq+1 RETURNING next_seq", sender.id)?.next_seq;
    const wbMsgId = `${sender.slug}:${seq}`;
    const id = `msg_${randomBytes(6).toString("hex")}`;
    db.run(`INSERT INTO lane_inbox(id,sender_lane_id,sender_lane_slug,sender_role,target_lane_id,target_lane_slug,target_role,kind,re_id,eta,wb_msg_id,body_sha256,client_request_id,body,status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'queued',?,?)`, id,sender.id,sender.slug,sender.role,target.id,target.slug,target.role,kind,reId,eta,wbMsgId,digest,requestId,body,now,now);
    if (reId !== null) db.run(`UPDATE lane_inbox SET status='acked', acked_at=?, updated_at=?, lease_owner=NULL, leased_at=NULL, lease_expires_at=NULL WHERE target_lane_id=? AND (id=? OR wb_msg_id=?) AND status IN ('queued','leased') AND acked_at IS NULL`, now,now,sender.id,reId,reId);
    const row = db.get<LaneInboxMessage>(`SELECT ${columns} FROM lane_inbox WHERE id=?`, id)!;
    db.exec("COMMIT"); return { message: row, deduplicated: false };
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}
export function enqueueSystemDecisionNotice(db: Reader, input: EnqueueSystemDecisionNoticeInput, now: string): EnqueueLaneInboxResult {
  const message = validateSystemDecisionNotice(input);
  const { to: targetSlug, requestId, wbMsgId, reId, body, digest } = message;
  const target = db.get<{ id: string; slug: string; role: string }>("SELECT id,slug,role FROM lane WHERE slug=? AND status='active'", targetSlug);
  if (!target) throw new PlatformNotFoundError("Target lane not found");
  db.exec("BEGIN IMMEDIATE");
  try {
    const existing = db.get<LaneInboxMessage>(`SELECT ${columns} FROM lane_inbox WHERE sender_lane_slug=? AND client_request_id=?`, SYSTEM_DECISION_OUTBOX_SENDER_SLUG, requestId);
    if (existing) {
      const result = matchLaneInboxRetry(existing, message, null);
      db.exec("COMMIT"); return result;
    }
    const id = `msg_${randomBytes(6).toString("hex")}`;
    db.run(`INSERT INTO lane_inbox(id,sender_lane_id,sender_lane_slug,sender_role,target_lane_id,target_lane_slug,target_role,kind,re_id,eta,wb_msg_id,body_sha256,client_request_id,body,status,created_at,updated_at)
      VALUES (?,NULL,?,'system',?,?,?,'decision',?,NULL,?,?,?,?,'queued',?,?)`, id,SYSTEM_DECISION_OUTBOX_SENDER_SLUG,target.id,target.slug,target.role,reId,wbMsgId,digest,requestId,body,now,now);
    const row = db.get<LaneInboxMessage>(`SELECT ${columns} FROM lane_inbox WHERE id=?`, id)!;
    db.exec("COMMIT"); return { message: row, deduplicated: false };
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}
export function ackLaneInboxMessage(db: Reader, id: string, targetLaneId: string, now: string): LaneInboxMessage {
  const row = db.get<LaneInboxMessage>(`SELECT ${columns} FROM lane_inbox WHERE id=? OR wb_msg_id=?`, id,id);
  if (!row) throw new PlatformNotFoundError("Inbox message not found");
  if (row.targetLaneId !== targetLaneId) throw new PlatformForbiddenError("Inbox message belongs to another lane");
  if (row.status === "dead") throw new PlatformConflictError("Dead inbox message cannot be acknowledged");
  if (row.status !== "acked") db.run("UPDATE lane_inbox SET status='acked',acked_at=?,updated_at=?,lease_owner=NULL,leased_at=NULL,lease_expires_at=NULL WHERE id=?",now,now,row.id);
  return db.get<LaneInboxMessage>(`SELECT ${columns} FROM lane_inbox WHERE id=?`,row.id)!;
}
export function listLaneInboxMessages(db: Reader, filter: ListLaneInboxFilter): LaneInboxMessage[] {
  let lane = filter.lane;
  if (filter.inbox) {
    const caller = db.get<{ slug: string }>("SELECT slug FROM lane WHERE status='active' AND owner_env_id=? AND owner_thread_id=?", filter.callerEnvironment ?? "", filter.callerThread ?? "");
    if (!caller || (lane !== undefined && lane !== caller.slug)) throw new PlatformValidationError("Inbox identity or lane does not match authenticated caller");
    lane = caller.slug;
  }
  const clauses: string[] = []; const args: SQLInputValue[] = [];
  if (lane) { clauses.push("target_lane_slug=?"); args.push(lane); }
  if (filter.status) { clauses.push("status=?"); args.push(filter.status); }
  if (filter.unread) clauses.push("acked_at IS NULL AND status IN ('queued','leased')");
  return db.all<LaneInboxMessage>(`SELECT ${columns} FROM lane_inbox ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY created_at ${filter.unread ? "ASC" : "DESC"}, rowid ${filter.unread ? "ASC" : "DESC"} LIMIT ?`, ...args, Math.min(200, Math.max(1, filter.limit ?? 50)));
}
export function pruneExpiredLaneInboxBodies(db: Reader, nowIso: string): number {
  const nowMs = Date.parse(nowIso);
  const sevenDaysAgo = new Date(nowMs - 7 * 86_400_000).toISOString();
  const fourteenDaysAgo = new Date(nowMs - 14 * 86_400_000).toISOString();
  return Number(db.run(`UPDATE lane_inbox SET body=NULL,body_pruned_at=?,updated_at=? WHERE body IS NOT NULL AND
    ((acked_at IS NOT NULL AND acked_at <= ?) OR (queued_at_t3 IS NOT NULL AND queued_at_t3 <= ?) OR (status='dead' AND updated_at <= ?))
  `, nowIso,nowIso,sevenDaysAgo,fourteenDaysAgo,sevenDaysAgo).changes);
}
export function leaseNextLaneInboxMessage(db: Reader, input: LeaseLaneInboxInput): LaneInboxMessage | null {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.run(`UPDATE lane_inbox SET status=CASE WHEN attempts>=? THEN 'dead' ELSE 'queued' END, lease_owner=NULL,leased_at=NULL,lease_expires_at=NULL,updated_at=?
      WHERE status='leased' AND lease_expires_at<=?`, input.maxAttempts,input.now,input.now);
    const excluded = [...new Set([...input.pausedLaneSlugs, ...(input.skippedLaneSlugs ?? [])])];
    const skippedIds = [...new Set(input.skippedIds ?? [])];
    const notIn = excluded.length ? `AND target_lane_slug NOT IN (${excluded.map(() => "?").join(",")})` : "";
    const idNotIn = skippedIds.length ? `AND id NOT IN (${skippedIds.map(() => "?").join(",")})` : "";
    const candidate = db.get<{ id: string }>(`SELECT id FROM lane_inbox WHERE status='queued' AND queued_at_t3 IS NULL ${notIn} ${idNotIn} ORDER BY created_at ASC,rowid ASC LIMIT 1`, ...excluded, ...skippedIds);
    if (!candidate) { db.exec("COMMIT"); return null; }
    db.run(`UPDATE lane_inbox SET status='leased',attempts=attempts+1,lease_owner=?,leased_at=?,lease_expires_at=?,updated_at=? WHERE id=? AND status='queued'`,
      input.leaseOwner,input.now,new Date(Date.parse(input.now)+input.leaseTtlMs).toISOString(),input.now,candidate.id);
    const row = db.get<LaneInboxMessage>(`SELECT ${columns} FROM lane_inbox WHERE id=?`, candidate.id);
    db.exec("COMMIT"); return row;
  } catch (error) { db.exec("ROLLBACK"); throw error; }
}
export function recordLaneInboxQueuedReceipt(db: Reader, input: LaneInboxLeaseKey, now: string): void {
  db.run(`UPDATE lane_inbox SET t3_receipt_id=?,queued_at_t3=?,status=CASE WHEN status='acked' THEN status ELSE 'queued' END,
    lease_owner=NULL,leased_at=NULL,lease_expires_at=NULL,last_error=NULL,updated_at=? WHERE id=? AND (status='acked' OR (status='leased' AND lease_owner=?))`,
    input.receiptId ?? null,input.queuedAtT3 ?? now,now,input.id,input.leaseOwner);
}
export function releaseLaneInboxLease(db: Reader, input: LaneInboxLeaseKey, now: string): void {
  const count = input.countAttempt !== false;
  db.run(`UPDATE lane_inbox SET status=CASE WHEN ?=0 THEN 'queued' WHEN attempts>=? THEN 'dead' ELSE 'queued' END,
    attempts=CASE WHEN ?=0 THEN max(0,attempts-1) ELSE attempts END,last_error=?,lease_owner=NULL,leased_at=NULL,lease_expires_at=NULL,updated_at=?
    WHERE id=? AND status='leased' AND lease_owner=?`, Number(count),input.maxAttempts ?? 5,Number(count),input.error ?? null,now,input.id,input.leaseOwner);
}
