import type { Sql } from "postgres";

import { PlatformApiError } from "../api.ts";
import { decisionAuditMismatch } from "../decisions-routes.ts";
import { decisionColumns, decisionFromRow } from "../decisions-store.ts";
import { PlatformNotFoundError, PlatformValidationError } from "../errors.ts";
import { homeDecisionTitle } from "../recent.ts";
import { pathIdentifier } from "../store.ts";
import { decisionAuthorities, decisionStatuses, decisionUrgencies } from "../types.ts";
import type { DecisionVerification, T3PendingWait } from "../types.ts";
import { getDecision, verifyDecisionAudit } from "./decisions.ts";

const decisionPath = /^\/v1\/decisions\/([^/?#]+)(?:\/(verify))?$/;
const auditPath = /^\/v1\/decisions\/audit\/([^/?#]+)$/;

type DecisionRow = Parameters<typeof decisionFromRow>[0];
type WaitRow = Omit<T3PendingWait, "questions"> & { questions: string };

export function isDecisionReadRoute(route: string): boolean {
  return route === "/v1/decisions" || route === "/v1/waits" || auditPath.test(route) || decisionPath.test(route);
}

function readLimit(query: URLSearchParams): number | null {
  const raw = query.get("limit");
  if (raw === null) return null;
  if (!/^[0-9]+$/.test(raw)) throw new PlatformValidationError("invalid limit");
  const limit = Number(raw);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw new PlatformValidationError("limit must be an integer from 1 to 200");
  }
  return limit;
}

function validateFilter(value: string | undefined, allowed: readonly string[], field: string): void {
  if (value !== undefined && !allowed.includes(value)) {
    throw new PlatformValidationError(`${field} must be one of ${allowed.join(", ")}`);
  }
}

async function listDecisions(sql: Sql, query: URLSearchParams) {
  const ids = query.getAll("ids").flatMap((batch) => batch.split(","));
  if (ids.includes("")) throw new PlatformValidationError("ids must be a comma-separated list of decision IDs");
  const limit = readLimit(query);
  const { status, authority, urgency, laneId } = Object.fromEntries(query);
  if (status !== "all") validateFilter(status, decisionStatuses, "status");
  validateFilter(authority, decisionAuthorities, "authority");
  validateFilter(urgency, decisionUrgencies, "urgency");
  if (ids.length > 100) throw new PlatformValidationError("at most 100 decision IDs are allowed");
  for (const id of ids) pathIdentifier(id, "decision ID");
  // PostgreSQL text cannot contain a NUL, so this exact lane ID cannot match.
  if (laneId?.includes("\0")) return [];

  const rows = await sql<DecisionRow[]>`
    SELECT ${sql.unsafe(decisionColumns)}, delivery_status AS "ownerDeliveryStatus"
    FROM ostrom.decision_read
    WHERE status = coalesce(${status === "all" ? null : status ?? null}, status)
      AND authority = coalesce(${authority ?? null}, authority)
      AND urgency = coalesce(${urgency ?? null}, urgency)
      ${laneId === undefined ? sql`` : sql`AND lane_id = ${laneId}`}
      ${ids.length === 0 ? sql`` : sql`AND id = ANY(${sql.array([...new Set(ids)])}::text[])`}
    ORDER BY created_at COLLATE "C" DESC, id COLLATE "C" LIMIT ${limit}::bigint`;
  const decisions = rows.map(decisionFromRow);
  return query.get("view") === "home"
    ? decisions.map((decision) => ({ ...decision, title: homeDecisionTitle(decision) }))
    : decisions;
}

async function listWaits(sql: Sql, query: URLSearchParams): Promise<T3PendingWait[]> {
  const limit = readLimit(query);
  const rows = await sql<WaitRow[]>`
    SELECT host_id AS "hostId", thread_id AS "threadId", request_id AS "requestId", kind,
      questions_json AS questions, occurred_at AS "occurredAt", resolved_at AS "resolvedAt", resolution
    FROM ostrom.t3_pending_wait WHERE resolved_at IS NULL
    ORDER BY occurred_at COLLATE "C", host_id COLLATE "C", thread_id COLLATE "C", request_id COLLATE "C"
    LIMIT ${limit}::bigint`;
  return rows.map((row) => ({ ...row, questions: JSON.parse(row.questions) as T3PendingWait["questions"] }));
}

async function readAudit(sql: Sql, id: string, query: URLSearchParams) {
  const audit = id.includes("\0") ? null : await verifyDecisionAudit(sql, id);
  if (audit === null) throw new PlatformNotFoundError("decision audit not found");
  const expected = query.get("expected_action");
  if (expected === null) return audit;
  if (expected !== "approved" && expected !== "deferred") throw new PlatformValidationError("invalid expected_action");
  const reason = decisionAuditMismatch(audit, expected);
  return { ...audit, valid: reason === undefined, ...(reason === undefined ? {} : { reason }) };
}

function verifyDecision(id: string, decision: DecisionVerification["decision"]): DecisionVerification {
  if (decision === null) return { valid: false, status: "not_found", reason: `decision ${id} not found`, decision };
  return { valid: decision.status === "approved", status: decision.status, reason: `decision ${id} is ${decision.status}`, decision };
}

export async function readDecisionRoute(sql: Sql, route: string, query: URLSearchParams): Promise<unknown> {
  if (route === "/v1/decisions") return listDecisions(sql, query);
  if (route === "/v1/waits") return listWaits(sql, query);
  const auditId = auditPath.exec(route)?.[1];
  if (auditId !== undefined) return readAudit(sql, decodeURIComponent(auditId), query);

  const match = decisionPath.exec(route);
  if (match?.[1] !== undefined) {
    const id = decodeURIComponent(match[1]);
    const decision = await getDecision(sql, id);
    if (match[2] === "verify") return verifyDecision(id, decision);
    if (decision === null) throw new PlatformNotFoundError(`decision ${id} not found`);
    return decision;
  }
  throw new PlatformApiError(404, "route not found");
}
