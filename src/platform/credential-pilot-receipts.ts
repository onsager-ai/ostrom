import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";

import { validateCheckpointWriteInput } from "./checkpoint-validation.ts";
import { PlatformConflictError, PlatformForbiddenError, PlatformValidationError } from "./errors.ts";

export interface PilotAuthor {
  laneId: string;
  environmentId: string;
  threadId: string;
  credentialId: string;
  bindingId: string;
}

export interface PilotReceipt {
  checkpoint_id: string;
  laneId: string;
  kind: "status";
  summary: string;
  ownerLine: string | null;
  createdAt: string;
  idempotency_key: string;
  original_author: PilotAuthor;
  replayed: boolean;
}

export class PilotConflictError extends PlatformConflictError {}

export interface PilotStatusRow extends PilotAuthor, Record<string, SQLOutputValue> {
  checkpoint_id: string;
  summary: string;
  ownerLine: string | null;
  createdAt: string;
  idempotency_key: string;
}

const statusColumns = `id AS checkpoint_id, lane_id AS laneId, summary, owner_line AS ownerLine, created_at AS createdAt,
  idempotency_key, environment_id AS environmentId, thread_id AS threadId,
  credential_id AS credentialId, binding_id AS bindingId`;

/** Initialize the isolated pilot database. Each row is the status, receipt and success audit. */
export function initializePilotReceipts(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS pilot_status_receipts (
    id TEXT PRIMARY KEY,
    lane_id TEXT NOT NULL,
    summary TEXT NOT NULL,
    owner_line TEXT,
    created_at TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    environment_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    credential_id TEXT NOT NULL,
    binding_id TEXT NOT NULL,
    UNIQUE (lane_id, idempotency_key)
  ) STRICT`);
}

function validateIdentifier(value: unknown, field: string): void {
  if (typeof value !== "string" || value.length === 0 || /[\s\p{Cc}\p{Cs}]/u.test(value)) {
    throw new PlatformValidationError(`${field} must be a non-empty identifier without whitespace or control characters`);
  }
}

export function validateOperationKey(value: string): void {
  validateIdentifier(value, "idempotencyKey");
  if (value.length > 128) throw new PlatformValidationError("idempotencyKey must be at most 128 characters");
}

export function receiptFromRow(
  { environmentId, threadId, credentialId, bindingId, ...status }: PilotStatusRow, replayed: boolean,
): PilotReceipt {
  return {
    ...status,
    kind: "status",
    original_author: { laneId: status.laneId, environmentId, threadId, credentialId, bindingId },
    replayed,
  };
}

export interface PilotStatusInput {
  summary: string;
  ownerLine?: string;
  idempotencyKey: string;
}

export function normalizePilotStatus(author: PilotAuthor, input: PilotStatusInput) {
  if (author == null || input == null) throw new PlatformValidationError("author and status input are required");
  const { laneId, environmentId, threadId, credentialId, bindingId } = author;
  validateIdentifier(laneId, "laneId");
  validateIdentifier(environmentId, "environmentId");
  validateIdentifier(threadId, "threadId");
  validateIdentifier(credentialId, "credentialId");
  validateIdentifier(bindingId, "bindingId");
  const { idempotencyKey } = input;
  validateOperationKey(idempotencyKey);

  let normalized: ReturnType<typeof validateCheckpointWriteInput>;
  try {
    normalized = validateCheckpointWriteInput(`${environmentId}/${threadId}`, {
      kind: "status", summary: input.summary,
      ...(input.ownerLine === undefined ? {} : { ownerLine: input.ownerLine }),
    }, environmentId);
  } catch (error) {
    if (error instanceof PlatformForbiddenError) throw new PlatformValidationError(error.message);
    throw error;
  }
  const { summary, ownerLine } = normalized;
  // SQLite stores UTF-8. Reject malformed UTF-16 before comparing or writing the normalized text.
  if (!summary.isWellFormed() || (ownerLine !== null && !ownerLine.isWellFormed())) {
    throw new PlatformValidationError("summary and ownerLine must be well-formed Unicode");
  }

  return { summary, ownerLine, idempotencyKey };
}

/** The caller authorizes the bound author and holds an immediate transaction. */
export function appendPilotStatus(db: DatabaseSync, author: PilotAuthor, input: PilotStatusInput): PilotReceipt {
  const { summary, ownerLine, idempotencyKey } = normalizePilotStatus(author, input);
  const { laneId, environmentId, threadId, credentialId, bindingId } = author;
  const prior = db.prepare(`SELECT ${statusColumns} FROM pilot_status_receipts
    WHERE lane_id = ? AND idempotency_key = ?`).get(laneId, idempotencyKey) as PilotStatusRow | undefined;
  if (prior) {
    if (prior.summary !== summary || prior.ownerLine !== ownerLine) {
      throw new PilotConflictError("idempotencyKey already identifies a status with different content");
    }
    return receiptFromRow(prior, true);
  }

  const row = db.prepare(`INSERT INTO pilot_status_receipts (
    id, lane_id, summary, owner_line, created_at, idempotency_key, environment_id, thread_id, credential_id, binding_id
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${statusColumns}`).get(
    randomUUID(), laneId, summary, ownerLine, new Date().toISOString(), idempotencyKey,
    environmentId, threadId, credentialId, bindingId,
  ) as PilotStatusRow;
  return receiptFromRow(row, false);
}

/** The caller scopes laneId to the authorized reader and holds a transaction. */
export function listPilotStatuses(db: DatabaseSync, laneId: string,
  filter: { idempotencyKey?: string; id?: string; limit: number }): PilotReceipt[] {
  validateIdentifier(laneId, "laneId");
  if (filter == null) throw new PlatformValidationError("status filter is required");
  const { idempotencyKey, id, limit } = filter;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new PlatformValidationError("limit must be an integer between 1 and 200");
  }
  const where = ["lane_id = ?"];
  const params: SQLInputValue[] = [laneId];
  if (idempotencyKey !== undefined) {
    validateOperationKey(idempotencyKey);
    where.push("idempotency_key = ?");
    params.push(idempotencyKey);
  }
  if (id !== undefined) {
    validateIdentifier(id, "id");
    where.push("id = ?");
    params.push(id);
  }
  const rows = db.prepare(`SELECT ${statusColumns} FROM pilot_status_receipts
    WHERE ${where.join(" AND ")} ORDER BY rowid DESC LIMIT ?`).all(...params, limit) as PilotStatusRow[];
  return rows.map((row) => receiptFromRow(row, false));
}
