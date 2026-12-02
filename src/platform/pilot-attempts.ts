import type { DatabaseSync } from "node:sqlite";

import { parsePilotHandbacks, parsePilotRecord, pilotRecordKind, type DispatchFields, type HandbackFields, type PilotRecord, type ReviewFields } from "../pilot/wire.ts";
import type { PilotAttemptReport, PilotMessage, PilotUnjoined } from "./types.ts";

const messages = "orchestration_v2_projection_messages";
const threads = "orchestration_v2_projection_threads";
const runs = "orchestration_v2_projection_runs";
const nodes = "orchestration_v2_projection_nodes";
const tasks = "orchestration_v2_projection_subagents";
const providerThreads = "orchestration_v2_projection_provider_threads";

interface Candidate extends PilotMessage {
  role: string;
  text: string;
  parentThreadId: string | null;
  childThread: number;
  managerBrief: number;
}

type Evidence<Fields> = { source: PilotMessage; fields: Fields };
type Attempt = PilotAttemptReport["confirmed"][number];
type Review = Evidence<ReviewFields> & { used: boolean };

function pairKey(manager: string, { attemptId, attemptN }: DispatchFields): string {
  return JSON.stringify([manager, attemptId, attemptN]);
}

function sourceOf(row: Candidate): PilotMessage {
  const { messageId, threadId, runId, provider, at } = row;
  return { messageId, threadId, runId, provider, at };
}

/** Reads on the caller's T3 snapshot. Message text never leaves this function. */
export function readPilotAttempts(db: DatabaseSync, tables: ReadonlySet<unknown>, hostId: string): PilotAttemptReport {
  const available = [messages, threads, runs, nodes, tasks, providerThreads].every((table) => tables.has(table));
  const report: PilotAttemptReport = { hostId, available, confirmed: [], provisional: [], unjoined: [] };
  if (!available) return report;

  const rows = db.prepare(`
    SELECT m.message_id AS messageId, m.thread_id AS threadId, m.run_id AS runId, m.updated_at AS at,
           CASE coalesce(pt.driver, r.provider)
             WHEN 'claudeAgent' THEN 'claude' ELSE coalesce(pt.driver, r.provider) END AS provider,
           m.role, json_extract(m.payload_json, '$.text') AS text, parent.thread_id AS parentThreadId,
           json_extract(t.payload_json, '$.lineage.relationshipToParent') IS 'subagent' AS childThread,
           (m.role = 'user' AND parent.thread_id IS NOT NULL AND r.ordinal = 1
            AND m.message_id = json_extract(r.payload_json, '$.userMessageId')
            AND json_extract(m.payload_json, '$.senderThreadId') = parent.thread_id
            AND json_extract(m.payload_json, '$.createdBy') = 'agent'
            AND json_extract(m.payload_json, '$.creationSource') IN ('mcp', 'server')) AS managerBrief
    FROM ${messages} m
    JOIN ${runs} r ON r.run_id = m.run_id AND r.thread_id = m.thread_id
    JOIN ${threads} t ON t.thread_id = m.thread_id
    LEFT JOIN ${nodes} n ON n.node_id = m.node_id AND n.run_id = m.run_id AND n.thread_id = m.thread_id
    LEFT JOIN ${providerThreads} pt ON pt.provider_thread_id = r.provider_thread_id
    LEFT JOIN ${tasks} task ON task.child_thread_id = m.thread_id AND task.origin = 'app_owned'
         AND task.subagent_id = json_extract(t.payload_json, '$.forkedFrom.nodeId')
         AND task.thread_id = json_extract(t.payload_json, '$.lineage.parentThreadId')
         AND json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
         AND json_extract(t.payload_json, '$.forkedFrom.type') = 'node'
    LEFT JOIN ${threads} parent ON parent.thread_id = task.thread_id
         AND json_extract(parent.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
    WHERE m.streaming = 0 AND coalesce(pt.driver, r.provider) IN ('antigravity', 'claudeAgent', 'codex')
      AND json_extract(r.payload_json, '$.startedAt') IS NOT NULL
      AND json_type(m.payload_json, '$.notification') IS NULL
      AND json_type(m.payload_json, '$.delegatedCompletion') IS NULL
      AND json_type(m.payload_json, '$.linkedSender') IS NULL
      AND json_type(m.payload_json, '$.text') = 'text'
      AND (m.role = 'user' AND r.status NOT IN ('queued', 'preparing', 'starting', 'rolled_back')
        OR m.role = 'assistant' AND r.status = 'completed' AND r.completed_at IS NOT NULL
          AND json_extract(m.payload_json, '$.createdBy') = 'agent'
          AND json_extract(m.payload_json, '$.creationSource') = 'provider'
          AND json_type(m.payload_json, '$.senderThreadId') IS NULL
          AND n.kind = 'assistant_message' AND n.status = 'completed' AND n.completed_at IS NOT NULL
          AND n.root_node_id = json_extract(r.payload_json, '$.rootNodeId'))
      AND (text LIKE '%Pilot-Dispatch:%' OR text LIKE '%Pilot-Handback:%' OR text LIKE '%Review-Verdict:%')
    ORDER BY m.updated_at, m.message_id
  `).iterate() as unknown as Iterable<Candidate>;

  const dispatches = new Map<string, Evidence<DispatchFields>>();
  const handbacks: Evidence<HandbackFields>[] = [];
  const reviews = new Map<string, Review[]>();
  const usedDispatches = new Set<string>();
  const reject = (source: PilotMessage, kind: PilotRecord["kind"], reason: PilotUnjoined["reason"],
    fields?: DispatchFields | ReviewFields | HandbackFields) => {
    report.unjoined.push({ source, kind, reason, ...(fields === undefined ? {} : { fields }) });
  };

  for (const row of rows) {
    const { parentThreadId } = row;
    const managerBrief = row.managerBrief === 1 && parentThreadId !== null;
    const workerReply = row.role === "assistant" && parentThreadId !== null;
    const managerReply = row.role === "assistant" && row.childThread === 0;
    const expectedKind = managerBrief ? "dispatch" : workerReply ? "review" : managerReply ? "handback" : undefined;
    const record = expectedKind === undefined || expectedKind === "handback" ? null : parsePilotRecord(row.text, expectedKind);
    const records = expectedKind === "handback" ? parsePilotHandbacks(row.text)
      : record === null ? null : [record];
    const source = sourceOf(row);
    if (records === null) {
      const kind = pilotRecordKind(row.text);
      if (kind !== undefined) reject(source, kind, "wrong_origin");
      continue;
    }
    for (const record of records) {
      if ("invalid" in record) {
        reject(source, record.kind, record.invalid);
        continue;
      }
      if (record.kind === "dispatch" && managerBrief) {
        const key = pairKey(parentThreadId, record.fields);
        if (dispatches.has(key)) reject(source, "dispatch", "duplicate_dispatch", record.fields);
        else dispatches.set(key, { source, fields: record.fields });
      } else if (record.kind === "handback" && managerReply) {
        handbacks.push({ source, fields: record.fields });
      } else if (record.kind === "review" && workerReply) {
        const existing = reviews.get(row.threadId) ?? [];
        existing.push({ source, fields: record.fields, used: false });
        reviews.set(row.threadId, existing);
      }
    }
  }

  const provisional = new Map<string, Attempt>();
  const terminal = new Map<string, Attempt>();
  for (const { source, fields } of handbacks) {
    const key = pairKey(source.threadId, fields);
    const dispatch = dispatches.get(key);
    if (dispatch === undefined || source.at < dispatch.source.at) {
      reject(source, "handback", fields.outcome === "blocked" ? "pre_launch_blocked" : "missing_dispatch", fields);
      continue;
    }
    if (dispatch.fields.jobKind !== fields.jobKind || dispatch.fields.tier !== fields.tier) {
      reject(source, "handback", "dispatch_mismatch", fields);
      continue;
    }
    const previous = terminal.get(key) ?? (fields.outcome === "early_stop" ? provisional.get(key) : undefined);
    if (previous !== undefined) {
      if (fields.outcome === "early_stop" || JSON.stringify(previous.fields) === JSON.stringify(fields)) continue;
      reject(source, "handback", "conflicting_terminal", fields);
      continue;
    }
    const earlyStop = provisional.get(key)?.handback;
    const review = reviews.get(dispatch.source.threadId)?.findLast((evidence) =>
      evidence.source.at >= dispatch.source.at && evidence.source.at <= source.at &&
      (earlyStop === undefined || evidence.source.at > earlyStop.at));
    if ((fields.jobKind === "review" && fields.outcome === "accepted" &&
          (fields.headSha === null || fields.verdict === null || earlyStop !== undefined && review === undefined)) ||
        (review !== undefined && (review.fields.headSha !== fields.headSha || review.fields.verdict !== fields.verdict))) {
      reject(source, "handback", "review_mismatch", fields);
      continue;
    }
    if (review !== undefined) review.used = true;
    const attempt = {
      fields, dispatch: dispatch.source, handback: source, review: review?.source ?? null, earlyStop: earlyStop ?? null,
    };
    usedDispatches.add(key);
    if (fields.outcome === "early_stop") provisional.set(key, attempt);
    else {
      provisional.delete(key);
      terminal.set(key, attempt);
    }
  }
  for (const [key, dispatch] of dispatches) {
    if (!usedDispatches.has(key)) reject(dispatch.source, "dispatch", "missing_handback", dispatch.fields);
  }
  for (const records of reviews.values()) {
    for (const { fields, source, used } of records) if (!used) reject(source, "review", "missing_handback", fields);
  }
  report.confirmed = [...terminal.values()];
  report.provisional = [...provisional.values()];
  return report;
}
