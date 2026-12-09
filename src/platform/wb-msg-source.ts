import { DatabaseSync } from "node:sqlite";

import { isValidUtcIsoMinuteTimestamp } from "./group-policy.ts";
import { privateTextPatterns } from "./status-mcp-redaction.ts";
import type { Lane } from "./types.ts";
import type { WbMsgDecisionAuthority, WbMsgDecisionRecord } from "./wb-msg-decisions.ts";

const backfillFrom = "2026-12-04T00:00:00.000Z";
const messages = "orchestration_v2_projection_messages";
const wbMsgIdPattern = /^([\da-f]{8}):[1-9]\d{0,19}$/i;
const address = /^[a-z\d][a-z\d_.:-]*\/[a-z\d][a-z\d_.:-]*$/i;
const ownerCitationPattern = /\b(owner:[\da-f]{8} \d{2}:\d{2}Z|audit_[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\b/i;

type LaneRef = Pick<Lane, "id" | "slug" | "role" | "ownerHost" | "ownerEnvId" | "ownerThreadId">;
type Cursor = { createdAt: string; messageId: string };
type Source = { hostId: string; environmentId: string };
type Delivery = Cursor & { recipient: string; sender: string | null; text: string };

function authorityOf(lane: LaneRef): WbMsgDecisionAuthority | null {
  if (lane.role === "chief_pm" || lane.role === "coordinator") return lane.role;
  return lane.slug === "ostrom" ? "ostrom" : null;
}

function titleOf(text: string): string {
  const first = text.split(/\r?\n/).find((line) => line.trim() !== "") ?? "";
  const plain = first.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\p{C}/gu, "");
  const redacted = privateTextPatterns.reduce((value, pattern) => value.replace(pattern, "[redacted]"), plain);
  return [...redacted.trim()].slice(0, 160).join("") || "Decision";
}

function readDecision(delivery: Delivery, source: Source, owners: ReadonlyMap<string, readonly LaneRef[]>) {
  const text = delivery.text.trimEnd();
  const boundary = text.lastIndexOf("\n");
  const body = text.slice(0, boundary);
  const footer = /^-- WB_MSG[ \t]+(.+)$/.exec(text.slice(boundary + 1));
  if (!footer || boundary < 0 || !body.trim() || /^-- WB_MSG\b/m.test(body)) return undefined;
  const fields = new Map<string, string>();
  for (const token of footer[1]!.split(/[ \t]+/)) {
    const field = /^([a-z_]+)=([^\s=]+)$/.exec(token);
    if (!field || fields.has(field[1]!)) return undefined;
    fields.set(field[1]!, field[2]!);
  }
  if (fields.get("kind") !== "decision") return undefined;
  const sender = delivery.sender === null ? undefined : owners.get(delivery.sender);
  if (sender?.length !== 1) return null;
  const authority = authorityOf(sender[0]!);
  if (authority === null) return null;
  const recipient = owners.get(delivery.recipient);
  const rawId = fields.get("id");
  const id = wbMsgIdPattern.exec(rawId ?? "");
  const wbMsgId = id && id[1]!.toLowerCase() === delivery.sender?.slice(-8).toLowerCase() ? rawId!.toLowerCase() : null;
  const fieldAddress = (key: string) => {
    const value = fields.get(key);
    return value && value.length <= 200 && address.test(value) && value.search(privateTextPatterns[0]!) === -1 ? value : null;
  };
  const sent = fields.get("sent");
  const re = fields.get("re");
  return {
    sourceHostId: source.hostId, sourceMessageId: delivery.messageId, createdAt: delivery.createdAt,
    senderLaneId: sender[0]!.id, recipientLaneId: recipient?.length === 1 ? recipient[0]!.id : null,
    authority, title: titleOf(body), wbMsgId, wbMsgIdMismatch: rawId !== undefined && wbMsgId === null,
    re: re && wbMsgIdPattern.test(re) ? re : null, from: fieldAddress("from"), to: fieldAddress("to"),
    sent: sent && isValidUtcIsoMinuteTimestamp(sent) ? sent : null,
    ownerCitation: ownerCitationPattern.exec(body)?.[1] ?? null, citationVerified: false,
  } satisfies WbMsgDecisionRecord;
}

/** One page from the host-local projection. Coverage is the observed source range, not a claim of completeness. */
export function readNativeWbMsgDecisionPage(dbPath: string, source: Source, lanes: readonly LaneRef[], after?: Cursor, limit = 250) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const records: WbMsgDecisionRecord[] = [];
  let droppedSenders = 0;
  let cursor = after;
  try {
    db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 3000; PRAGMA cache_size = -2000; PRAGMA mmap_size = 0; PRAGMA temp_store = FILE; BEGIN");
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(messages)) {
      return { hostId: source.hostId, coverage: null, records, droppedSenders, cursor };
    }
    const coverage = db.prepare(`SELECT min(created_at) AS firstAt, max(created_at) AS lastAt FROM ${messages}`).get() as
      { firstAt: string | null; lastAt: string | null };
    const owners = new Map<string, LaneRef[]>();
    for (const lane of lanes) {
      if (lane.ownerHost !== source.hostId || lane.ownerEnvId !== source.environmentId || lane.ownerThreadId === null) continue;
      const current = owners.get(lane.ownerThreadId) ?? [];
      current.push(lane);
      owners.set(lane.ownerThreadId, current);
    }
    const rows = db.prepare(`SELECT created_at AS createdAt, message_id AS messageId, thread_id AS recipient,
        CASE WHEN json_extract(payload_json, '$.createdBy') = 'agent'
            AND json_extract(payload_json, '$.creationSource') IN ('mcp', 'server')
            AND json_type(payload_json, '$.linkedSender') IS NULL
            AND json_type(payload_json, '$.delegatedCompletion') IS NULL
            AND json_type(payload_json, '$.notification') IS NULL
            AND json_type(payload_json, '$.senderThreadId') = 'text'
          THEN json_extract(payload_json, '$.senderThreadId') END AS sender,
        json_extract(payload_json, '$.text') AS text
      FROM ${messages}
      WHERE role = 'user' AND streaming = 0 AND created_at >= ? AND (created_at, message_id) > (?, ?)
        AND json_type(payload_json, '$.text') = 'text'
        AND instr(json_extract(payload_json, '$.text'), '-- WB_MSG') > 0
      ORDER BY created_at, message_id LIMIT ?`)
      .iterate(backfillFrom, after?.createdAt ?? backfillFrom, after?.messageId ?? "", limit);
    for (const row of rows) {
      const delivery = row as unknown as Delivery;
      cursor = { createdAt: delivery.createdAt, messageId: delivery.messageId };
      const decision = readDecision(delivery, source, owners);
      if (decision === null) droppedSenders++;
      else if (decision !== undefined) records.push(decision);
    }
    return { hostId: source.hostId, coverage: coverage.firstAt === null ? null : coverage, records, droppedSenders, cursor };
  } finally {
    db.close();
  }
}
