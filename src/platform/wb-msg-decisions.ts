import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import { PlatformValidationError } from "./errors.ts";

export const wbMsgDecisionAuthorities = ["chief_pm", "coordinator", "ostrom"] as const;
export type WbMsgDecisionAuthority = typeof wbMsgDecisionAuthorities[number];

export interface WbMsgDecisionRecord {
  sourceHostId: string;
  sourceMessageId: string;
  createdAt: string;
  senderLaneId: string;
  recipientLaneId: string | null;
  authority: WbMsgDecisionAuthority;
  title: string;
  wbMsgId: string | null;
  wbMsgIdMismatch: boolean;
  re: string | null;
  from: string | null;
  to: string | null;
  sent: string | null;
  ownerCitation: string | null;
  citationVerified: boolean;
}

export interface WbMsgDecisionFilter {
  authority?: string | undefined;
  laneId?: string | undefined;
  limit?: number | undefined;
  ids?: readonly string[];
}

export const wbMsgDecisionsSchema = `
  CREATE TABLE IF NOT EXISTS wb_msg_decision (
    source_host_id TEXT NOT NULL,
    source_message_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    sender_lane_id TEXT NOT NULL REFERENCES lane(id),
    recipient_lane_id TEXT REFERENCES lane(id),
    authority TEXT NOT NULL CHECK (authority IN ('chief_pm', 'coordinator', 'ostrom')),
    title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 160),
    wb_msg_id TEXT,
    wb_msg_id_mismatch INTEGER NOT NULL CHECK (wb_msg_id_mismatch IN (0, 1)),
    footer_re TEXT,
    footer_from TEXT,
    footer_to TEXT,
    footer_sent TEXT,
    owner_citation TEXT,
    citation_verified INTEGER NOT NULL CHECK (citation_verified IN (0, 1)),
    CHECK (wb_msg_id_mismatch = 0 OR wb_msg_id IS NULL),
    CHECK (citation_verified = 0 OR owner_citation IS NOT NULL),
    PRIMARY KEY (source_host_id, source_message_id)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS wb_msg_decision_by_logical_id ON wb_msg_decision(sender_lane_id, wb_msg_id)
    WHERE wb_msg_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS wb_msg_decision_by_time ON wb_msg_decision(created_at DESC);
  CREATE TRIGGER IF NOT EXISTS wb_msg_decision_no_update BEFORE UPDATE ON wb_msg_decision
    BEGIN SELECT RAISE(ABORT, 'WB_MSG decisions are append-only'); END;
  CREATE TRIGGER IF NOT EXISTS wb_msg_decision_no_delete BEFORE DELETE ON wb_msg_decision
    BEGIN SELECT RAISE(ABORT, 'WB_MSG decisions are append-only'); END;
  -- Do not let INSERT OR REPLACE bypass the DELETE trigger.
  CREATE TRIGGER IF NOT EXISTS wb_msg_decision_no_replace BEFORE INSERT ON wb_msg_decision
    WHEN EXISTS (SELECT 1 FROM wb_msg_decision WHERE source_host_id = NEW.source_host_id
      AND source_message_id = NEW.source_message_id)
    BEGIN SELECT RAISE(ABORT, 'WB_MSG decisions are append-only'); END;
`;

// A sender can deliver the same decision to several recipients. Recipient, delivery time,
// and the claimed destination can vary across deliveries of the same logical decision.
export const wbMsgDecisionConflict = `EXISTS (SELECT 1 FROM wb_msg_decision other
  WHERE other.sender_lane_id = w.sender_lane_id AND other.wb_msg_id = w.wb_msg_id
    AND (other.title IS NOT w.title OR other.footer_re IS NOT w.footer_re
      OR other.footer_from IS NOT w.footer_from OR other.footer_sent IS NOT w.footer_sent
      OR other.owner_citation IS NOT w.owner_citation))`;

/** Accepts a sanitized record from a trusted in-process collector. */
export function appendWbMsgDecision(db: DatabaseSync, record: WbMsgDecisionRecord): boolean {
  const result = db.prepare(`INSERT INTO wb_msg_decision (
      source_host_id, source_message_id, created_at, sender_lane_id, recipient_lane_id, authority, title,
      wb_msg_id, wb_msg_id_mismatch, footer_re, footer_from, footer_to, footer_sent, owner_citation, citation_verified
    ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0
      WHERE NOT EXISTS (SELECT 1 FROM wb_msg_decision WHERE source_host_id = ? AND source_message_id = ?)`)
    .run(record.sourceHostId, record.sourceMessageId, record.createdAt, record.senderLaneId, record.recipientLaneId,
      record.authority, record.title, record.wbMsgId, Number(record.wbMsgIdMismatch), record.re, record.from, record.to,
      record.sent, record.ownerCitation, record.sourceHostId, record.sourceMessageId);
  return Number(result.changes) > 0;
}

type WbMsgDecisionRow = Omit<WbMsgDecisionRecord, "wbMsgIdMismatch" | "citationVerified">
  & { wbMsgIdMismatch: number; citationVerified: number; conflict: number };

export function listWbMsgDecisions(db: DatabaseSync, { authority, laneId, limit, ids }: WbMsgDecisionFilter) {
  if (ids !== undefined && ids.length > 100) throw new PlatformValidationError("at most 100 decision IDs are allowed");
  if (ids?.length === 0) return [];
  const idsClause = ids === undefined ? "" : `AND id IN (${ids.map(() => "?").join(", ")})`;
  const args: SQLInputValue[] = [authority ?? null, laneId ?? null, laneId ?? null, ...(ids ?? []), limit ?? -1];
  return db.prepare(`SELECT wb_msg_record FROM decision_read WHERE source = 'wb_msg'
      AND authority = coalesce(?, authority) AND (? IS NULL OR lane_id = ?) ${idsClause}
      ORDER BY created_at DESC, id, json_extract(wb_msg_record, '$.sourceHostId') LIMIT ?`)
    .all(...args).map((row) => {
      const { wbMsgIdMismatch, citationVerified, conflict, ...record } = JSON.parse(row["wb_msg_record"] as string) as WbMsgDecisionRow;
      return { ...record, source: "wb_msg" as const, wbMsgIdMismatch: wbMsgIdMismatch === 1,
        citationVerified: citationVerified === 1, conflict: conflict === 1 };
    });
}
