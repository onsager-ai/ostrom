import { randomBytes } from "node:crypto";
import type { Sql, TransactionSql } from "postgres";
import { PlatformConflictError, PlatformForbiddenError, PlatformNotFoundError, PlatformValidationError } from "../errors.ts";
import { assertGroupMessageAllowed, evaluateGroupMessagePolicy, isDelegatedWorkerThread } from "../group-policy.ts";
import { buildRosterSnapshot, laneColumns, laneFromRow } from "../store.ts";
import { matchLaneInboxRetry, SYSTEM_DECISION_OUTBOX_SENDER_SLUG, validateLaneInboxMessage, validateSystemDecisionNotice } from "../lane-inbox.ts";
import type { EnqueueLaneInboxInput, EnqueueLaneInboxResult, EnqueueSystemDecisionNoticeInput, LaneInboxMessage, ListLaneInboxFilter } from "../lane-inbox.ts";
import { lockBoundOwner } from "./lane-owner.ts";
import { inboxColumns } from "./inbox-leases.ts";

type InboxLane = ReturnType<typeof laneFromRow>;
type InboxSender = { id: string | null; slug: string; role: string };
type ValidatedMessage = ReturnType<typeof validateLaneInboxMessage> | ReturnType<typeof validateSystemDecisionNotice>;

async function readEnqueueRoster(tx: TransactionSql) {
  // Use the published roster's size limit and history trimming for reply authorization.
  // Keep ownership stable until the enqueue commits.
  type Row = Parameters<typeof laneFromRow>[0] & { history: { env: string; thread: string; moved_at: string }[] };
  const rows = await tx<Row[]>`
    SELECT ${tx.unsafe(laneColumns)}, (
      SELECT coalesce(json_agg(h), '[]'::json) FROM (
        SELECT env_id AS env, thread_id AS thread, moved_at FROM ostrom.lane_owner_history
        WHERE lane_id = l.id AND env_id IS NOT NULL AND thread_id IS NOT NULL
        ORDER BY moved_at COLLATE "C" DESC, id COLLATE "C" DESC LIMIT 5
      ) h
    ) AS history
    FROM ostrom.lane l ORDER BY slug COLLATE "C" FOR SHARE OF l`;
  const [meta] = await tx<{ generation: string; as_of: string }[]>`
    SELECT generation::text, as_of FROM ostrom.roster_meta WHERE id = 1`;
  if (!meta) throw new PlatformForbiddenError("Roster unavailable");
  const entries = rows.map(({ history, ...row }) => ({ lane: laneFromRow(row), history }));
  const { body } = buildRosterSnapshot({ generation: Number(meta.generation), as_of: meta.as_of }, entries);
  return { lanes: entries.map(({ lane }) => lane), snapshot: body };
}

async function findRetry(tx: TransactionSql, sender: InboxSender, input: ValidatedMessage) {
  // The same sender's requests share a lock, even when its sequence row does not exist yet.
  await tx`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ostrom.lane_inbox'), pg_catalog.hashtext(${sender.slug}))`;
  const [row] = await tx<LaneInboxMessage[]>`
    SELECT ${tx.unsafe(inboxColumns)} FROM ostrom.lane_inbox
    WHERE sender_lane_slug = ${sender.slug} AND client_request_id = ${input.requestId}`;
  return row && matchLaneInboxRetry(row, input, sender.id);
}

async function insertMessage(
  tx: TransactionSql, sender: InboxSender, target: InboxLane, input: ValidatedMessage, wbMsgId: string, now: string,
): Promise<EnqueueLaneInboxResult> {
  const id = `msg_${randomBytes(6).toString("hex")}`;
  const [row] = await tx<LaneInboxMessage[]>`
    INSERT INTO ostrom.lane_inbox (
      id, sender_lane_id, sender_lane_slug, sender_role, target_lane_id, target_lane_slug, target_role,
      kind, re_id, eta, wb_msg_id, body_sha256, client_request_id, body, status, created_at, updated_at
    ) VALUES (
      ${id}, ${sender.id}, ${sender.slug}, ${sender.role}, ${target.id}, ${target.slug}, ${target.role},
      ${input.kind}, ${input.reId}, ${input.eta}, ${wbMsgId}, ${input.digest}, ${input.requestId}, ${input.body}, 'queued', ${now}, ${now}
    ) ON CONFLICT (wb_msg_id) DO NOTHING
    RETURNING ${tx.unsafe(inboxColumns)}`;
  if (!row) throw new PlatformConflictError("wb_msg_id already used for another message");
  return { message: row, deduplicated: false };
}

async function acknowledge(
  tx: TransactionSql, laneId: string, reference: string, now: string, matchWbMsgId: boolean,
) {
  const match = matchWbMsgId
    ? tx`(id = ${reference} OR wb_msg_id = ${reference}) AND acked_at IS NULL`
    : tx`id = ${reference}`;
  // Keep the lease owner and leased_at for a receipt already in flight. The projection hides them on acked rows.
  return tx<LaneInboxMessage[]>`
    UPDATE ostrom.lane_inbox
    SET status = 'acked', acked_at = ${now}, updated_at = ${now}, lease_expires_at = NULL
    WHERE target_lane_id = ${laneId} AND status IN ('queued', 'leased') AND ${match}
    RETURNING ${tx.unsafe(inboxColumns)}`;
}

export async function enqueueLaneInboxMessage(sql: Sql, input: EnqueueLaneInboxInput): Promise<EnqueueLaneInboxResult> {
  return sql.begin("ISOLATION LEVEL READ COMMITTED", (tx) => enqueueLaneInboxMessageInTransaction(tx, input));
}

export async function enqueueLaneInboxMessageInTransaction(
  tx: TransactionSql, input: EnqueueLaneInboxInput,
): Promise<EnqueueLaneInboxResult> {
  const nowMs = input.nowMs ?? Date.now();
  const now = new Date(nowMs).toISOString();
  if (isDelegatedWorkerThread(input.callerThread)) throw new PlatformForbiddenError("Delegated workers cannot send lane inbox messages");
  const to = input.to.trim();
  const { lanes, snapshot } = await readEnqueueRoster(tx);
  const target = lanes.find((lane) => lane.slug === to);
  assertGroupMessageAllowed(evaluateGroupMessagePolicy({ snapshot, fetchedAtMs: nowMs,
    channel: "ostrom_message_send", sender: { env: input.callerEnvironment, thread: input.callerThread },
    target: { laneSlug: input.to }, kind: input.kind, reId: input.reId, eta: input.eta,
    allowCorrelatedChiefStatusEta: true, nowMs,
  }));
  const message = validateLaneInboxMessage(input);
  const sender = lanes.find((lane) => lane.status === "active" && lane.ownerEnvId === input.callerEnvironment && lane.ownerThreadId === input.callerThread);
  if (!sender || !target) throw new PlatformNotFoundError("Enrolled sender or target lane not found");

  const retry = await findRetry(tx, sender, message);
  if (retry) return retry;
  const [sequence] = await tx<{ next_seq: string }[]>`
    INSERT INTO ostrom.lane_inbox_seq AS seq (lane_id, next_seq) VALUES (${sender.id}, 1)
    ON CONFLICT (lane_id) DO UPDATE SET next_seq = seq.next_seq + 1
    RETURNING next_seq::text`;
  const result = await insertMessage(tx, sender, target, message, `${sender.slug}:${sequence!.next_seq}`, now);
  if (message.reId !== null) await acknowledge(tx, sender.id, message.reId, now, true);
  return result;
}

async function enqueueSystemDecisionNoticeInTransaction(
  tx: TransactionSql, input: EnqueueSystemDecisionNoticeInput, now: string,
  { lanes, snapshot }: Awaited<ReturnType<typeof readEnqueueRoster>>,
): Promise<EnqueueLaneInboxResult> {
  const nowMs = Date.parse(now);
  const target = lanes.find((lane) => lane.slug === input.targetLaneSlug.trim());
  assertGroupMessageAllowed(evaluateGroupMessagePolicy({ snapshot, fetchedAtMs: nowMs,
    channel: "router_queue_send", systemOrigin: "owner_decision_outbox", sender: {},
    target: { laneSlug: input.targetLaneSlug }, kind: "decision", reId: input.reId, nowMs,
  }));
  const message = validateSystemDecisionNotice(input);
  if (!target) throw new PlatformNotFoundError("Target lane not found");
  const sender = { id: null, slug: SYSTEM_DECISION_OUTBOX_SENDER_SLUG, role: "system" };
  const retry = await findRetry(tx, sender, message);
  return retry ?? insertMessage(tx, sender, target, message, message.wbMsgId, now);
}

export async function enqueueSystemDecisionNotice(sql: Sql, input: EnqueueSystemDecisionNoticeInput): Promise<EnqueueLaneInboxResult> {
  const now = new Date(input.nowMs ?? Date.now()).toISOString();
  return sql.begin("ISOLATION LEVEL READ COMMITTED", async (tx) =>
    enqueueSystemDecisionNoticeInTransaction(tx, input, now, await readEnqueueRoster(tx)));
}

export async function enqueueChiefDecisionNoticeInTransaction(
  tx: TransactionSql, input: Omit<EnqueueSystemDecisionNoticeInput, "targetLaneSlug" | "nowMs">, now: string,
): Promise<EnqueueLaneInboxResult | null> {
  const roster = await readEnqueueRoster(tx);
  const chiefs = roster.lanes.filter(({ status, role }) => status === "active" && role === "chief_pm");
  const [chief] = chiefs;
  if (chiefs.length !== 1 || !chief?.ownerEnvId?.trim() || !chief.ownerThreadId?.trim()) return null;
  return enqueueSystemDecisionNoticeInTransaction(tx, { ...input, targetLaneSlug: chief.slug }, now, roster);
}

function lockCallerLane(tx: TransactionSql, env: string, thread: string) {
  return tx<{ id: string; slug: string }[]>`
    SELECT id, slug FROM ostrom.lane
    WHERE status = 'active' AND owner_env_id = ${env} AND owner_thread_id = ${thread}
    FOR SHARE`;
}

export async function ackLaneInboxMessage(
  sql: Sql, id: string, callerEnvironment: string, callerThread: string, now: string,
): Promise<LaneInboxMessage> {
  return sql.begin((tx) => ackLaneInboxMessageInTransaction(tx, id, callerEnvironment, callerThread, now));
}

export async function ackLaneInboxMessageInTransaction(
  tx: TransactionSql, id: string, callerEnvironment: string, callerThread: string, now: string,
): Promise<LaneInboxMessage> {
  if (isDelegatedWorkerThread(callerThread)) throw new PlatformForbiddenError("Delegated workers cannot acknowledge lane inbox messages");
  const [lane] = await lockCallerLane(tx, callerEnvironment, callerThread);
  if (!lane) throw new PlatformForbiddenError("Caller is not an enrolled lane owner");
  if (id.includes("\0")) throw new PlatformNotFoundError("Inbox message not found");
  const [row] = await tx<LaneInboxMessage[]>`
    SELECT ${tx.unsafe(inboxColumns)} FROM ostrom.lane_inbox
    WHERE id = ${id} OR wb_msg_id = ${id}
    ORDER BY (id = ${id}) DESC LIMIT 1 FOR UPDATE`;
  if (!row) throw new PlatformNotFoundError("Inbox message not found");
  if (row.targetLaneId !== lane.id) throw new PlatformForbiddenError("Inbox message belongs to another lane");
  if (row.status === "dead") throw new PlatformConflictError("Dead inbox message cannot be acknowledged");
  if (row.status === "acked") return row;
  const [acked] = await acknowledge(tx, lane.id, row.id, now, false);
  return acked!;
}

export async function listLaneInboxMessages(
  sql: Sql, filter: ListLaneInboxFilter, boundLaneSlug?: string,
): Promise<LaneInboxMessage[]> {
  const limit = Math.min(200, Math.max(1, filter.limit ?? 50));
  const direction = filter.unread ? "ASC" : "DESC";
  const read = async (query: Sql | TransactionSql, lane: string | undefined): Promise<LaneInboxMessage[]> => {
    if (lane?.includes("\0")) return [];
    const rows = await query<LaneInboxMessage[]>`
      SELECT ${query.unsafe(inboxColumns)} FROM ostrom.lane_inbox WHERE TRUE
        ${lane !== undefined ? query`AND target_lane_slug = ${lane}` : query``}
        ${filter.status ? query`AND status = ${filter.status}` : query``}
        ${filter.unread ? query`AND acked_at IS NULL AND status IN ('queued', 'leased')` : query``}
      ORDER BY created_at ${query.unsafe(direction)}, inbox_order ${query.unsafe(direction)} LIMIT ${limit}`;
    return [...rows];
  };
  if (!filter.inbox) return read(sql, filter.lane || undefined);
  return sql.begin(async (tx) => {
    const owner = boundLaneSlug === undefined ? undefined : await lockBoundOwner(tx, boundLaneSlug);
    const thread = owner?.callerThread ?? filter.callerThread;
    if (isDelegatedWorkerThread(thread)) throw new PlatformForbiddenError("Delegated workers cannot read the lane inbox");
    const slug = boundLaneSlug ?? (await lockCallerLane(tx, filter.callerEnvironment ?? "", thread ?? ""))[0]?.slug;
    if (!slug || (filter.lane !== undefined && filter.lane !== slug)) {
      throw new PlatformValidationError("Inbox identity or lane does not match authenticated caller");
    }
    return read(tx, slug);
  });
}
