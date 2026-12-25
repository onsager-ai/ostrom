// Synthetic, single-tenant pilot. The operator owns this object. Give an agent
// only its bound call function. Nothing here registers a live route or listener.
import { randomBytes, randomUUID } from "node:crypto";
import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { validateCheckpointSenderIdentity } from "./checkpoint-validation.ts";
import {
  appendPilotStatus, initializePilotReceipts, listPilotStatuses, PilotConflictError, type PilotReceipt, type PilotStatusInput,
} from "./credential-pilot-receipts.ts";
import { PlatformForbiddenError, PlatformValidationError } from "./errors.ts";
import { isPrivilegedLane, PlatformStore, t3AgentId } from "./store.ts";

export type PilotResult = { exitCode: number; [key: string]: unknown };
export type PilotCall = (name: string, args: Record<string, unknown>) => PilotResult;

export interface PilotSession {
  host: string;
  environmentId: string;
  threadId: string;
}

export interface Binding extends PilotSession {
  lane: string;
  laneId: string;
  agentId: string;
  generation: number;
  bindingId: string;
  credentialId: string;
}

const allowed = new Map<string, string[]>([
  ["whoami", []],
  ["lane_checkin", ["lane"]],
  ["checkpoint_add", ["lane", "kind", "summary", "owner_line", "idempotency_key"]],
  ["checkpoint_list", ["lane", "limit", "idempotency_key"]],
  ["checkpoint_show", ["lane", "id"]],
]);

// The allowlist rejects every unknown argument. This set only determines
// whether the caller should correct a typo or remove an identity claim.
const identityFields = new Set([
  "host", "hostid", "environment", "environmentid", "thread", "threadid", "callerthread", "callerenvironment",
  "agent", "agentid", "actor", "actorthread", "owner", "role", "tenant", "tenantid", "credentialid", "bindingid", "token",
]);

export function denied(denial_reason: string): PilotResult {
  return { exitCode: 3, error_code: "access_denied", denial_reason };
}

function invalid(message: string): PilotResult {
  return { exitCode: 2, error_code: "validation_error", message };
}

export function describe(b: Binding) {
  return {
    binding_id: b.bindingId, credential_id: b.credentialId, key_scope: "routine-status",
    lane: b.lane, agent_id: b.agentId, host: b.host, environment_id: b.environmentId,
    thread_id: b.threadId, endpoint: "in-process",
  };
}

// Check the roster and independently observed manager on the same SQLite
// connection as the write. A roster placeholder alone has no last_seen_at.
function resolveOwner(db: DatabaseSync, lane: string, session: PilotSession) {
  const { host, environmentId, threadId } = session;
  const agentId = t3AgentId(host, environmentId, threadId);
  const row = db.prepare(`SELECT l.id, l.status, l.role, a.last_seen_at,
      (SELECT coalesce(max(generation), 0) FROM lane_owner_history WHERE lane_id = l.id) AS generation
    FROM lane l JOIN agent a ON a.id = l.owner_agent_id
    WHERE l.slug = ? AND l.owner_host = ? AND l.owner_env_id = ? AND l.owner_thread_id = ?
      AND a.id = ? AND a.host_id = l.owner_host AND a.external_ref = ?
      AND a.connector_kind = 't3' AND a.role = 'manager' AND a.delegation_json IS NULL
      AND a.lane_id = l.id AND a.last_seen_at IS NOT NULL AND a.status IN ('active','idle','waiting')
      AND NOT EXISTS (SELECT 1 FROM lane other WHERE other.id <> l.id AND other.status = 'active'
        AND other.owner_env_id = l.owner_env_id AND other.owner_thread_id = l.owner_thread_id)`)
    .get(lane, host, environmentId, threadId, agentId, environmentId + "/" + threadId);
  if (!row || row.role !== "lane" || isPrivilegedLane(lane, row.role) || row.status === "archived") return null;
  return { laneId: String(row.id), agentId, generation: Number(row.generation),
    lastSeenAt: String(row.last_seen_at), paused: row.status === "paused" };
}

// Only the test operator creates and removes disposable workspaces. A child can
// reopen one after a crash, but cannot supply a platform database path.
export function createPilotWorkspace() {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-credential-pilot-"));
  const remove = () => rmSync(directory, { recursive: true, force: true });
  try {
    const db = new DatabaseSync(join(directory, "synthetic.sqlite"));
    try { initializePilotReceipts(db); } finally { db.close(); }
    return { id: basename(directory), remove };
  } catch (error) {
    remove();
    throw error;
  }
}

export class CredentialPilot {
  readonly #path: string;
  readonly roster: PlatformStore;
  readonly #keys = new Map<string, Binding>();
  readonly #lease: DatabaseSync;
  #db: DatabaseSync;

  constructor(workspaceId: string) {
    if (!/^ostrom-credential-pilot-[a-zA-Z0-9]{6}$/.test(workspaceId)) {
      throw new PlatformValidationError("Expected a disposable pilot workspace ID");
    }
    const directory = join(tmpdir(), workspaceId);
    this.#path = join(directory, "synthetic.sqlite");
    if (!lstatSync(directory).isDirectory() || !lstatSync(this.#path).isFile()) {
      throw new PlatformValidationError("Expected a disposable pilot database");
    }
    // A separate SQLite lock dies with the process without blocking roster writes.
    this.#lease = new DatabaseSync(join(directory, "authority.lock.sqlite"));
    try {
      this.#lease.exec("BEGIN EXCLUSIVE");
      this.#db = new DatabaseSync(this.#path);
      try {
        // Check the pilot schema before allowing PlatformStore to migrate anything.
        this.#db.prepare("SELECT id FROM pilot_status_receipts LIMIT 0").all();
        this.roster = PlatformStore.open(this.#path);
      } catch (error) {
        this.#db.close();
        throw error;
      }
    } catch (error) {
      this.#lease.close();
      throw error;
    }
  }

  close(): void {
    this.#keys.clear();
    this.#db.close();
    this.roster.close();
    this.#lease.close();
  }

  // The roster stays open. This exercises key invalidation, not process death.
  resetAuthority(): void {
    this.#keys.clear();
    this.#db.close();
    this.#db = new DatabaseSync(this.#path);
  }

  list() {
    return Array.from(this.#keys.values(), describe);
  }

  revoke(bindingId: string) {
    for (const [key, binding] of this.#keys) {
      if (binding.bindingId === bindingId) {
        this.#keys.delete(key);
        return describe(binding);
      }
    }
    throw new PlatformValidationError("Unknown or stale binding ID");
  }

  preview(lane: string, session: PilotSession) {
    validateCheckpointSenderIdentity(session.environmentId + "/" + session.threadId, session.environmentId);
    const owner = resolveOwner(this.#db, lane, session);
    if (!owner || owner.paused) throw new PlatformForbiddenError("Expected an active, observed lane manager");
    const displaced = this.list().find((entry) => entry.lane === lane);
    return { lane, host: session.host, environmentId: session.environmentId, threadId: session.threadId,
      agentId: owner.agentId, laneId: owner.laneId, generation: owner.generation, displaced };
  }

  enroll(lane: string, session: PilotSession, replaceBindingId?: string) {
    const { displaced, ...owner } = this.preview(lane, session);
    if (displaced?.binding_id !== replaceBindingId) {
      throw new PlatformValidationError("Preview the session and supply the current binding ID for replacement");
    }
    const key = randomBytes(32).toString("base64url");
    const binding = { ...owner, bindingId: randomUUID(), credentialId: randomUUID() };
    // Synchronous operator actions cannot interleave with the call below.
    if (displaced) this.revoke(displaced.binding_id);
    this.#keys.set(key, binding);
    const call: PilotCall = (name, args) => {
      const result = this.present(key, name, args);
      if (result.denial_reason === "enrollment_inactive") {
        result.binding_id = binding.bindingId;
        result.credential_id = binding.credentialId;
        result.can_write = false;
      }
      return result;
    };
    // Operator-only copy for the synthetic cross-process test. Serializing
    // the enrollment or session metadata must never serialize the key.
    return { session: describe(binding), call, copyFixtureKey: () => key };
  }

  present(key: string, name: string, args: Record<string, unknown>,
    paired?: { host: string; credentialId: string }): PilotResult {
    if (paired) {
      const bound = this.#keys.get(key);
      if (!bound || paired.credentialId !== bound.credentialId || paired.host !== bound.host) {
        return denied("enrollment_inactive");
      }
    }
    const result = this.#call(key, name, args);
    if (name === "checkpoint_add" && result.exitCode !== 0 && result.write_state === undefined) {
      result.write_state = "not_written";
    }
    return result;
  }

  #call(key: string, name: string, args: Record<string, unknown>): PilotResult {
    const b = this.#keys.get(key);
    if (!b) return denied("enrollment_inactive");
    const db = this.#db;
    try {
      db.exec(name === "checkpoint_add" ? "BEGIN IMMEDIATE" : "BEGIN");
    } catch (error) {
      // Only BEGIN can prove contention prevented the write from starting.
      if (name === "checkpoint_add" && error instanceof Error && "errcode" in error && error.errcode === 5) {
        return { exitCode: 4, error_code: "storage_busy", write_state: "not_written" };
      }
      throw error;
    }
    try {
      const owner = resolveOwner(db, b.lane, b);
      let result: PilotResult;
      if (!owner || owner.laneId !== b.laneId || owner.generation !== b.generation) {
        this.#keys.delete(key);
        result = denied("enrollment_inactive");
      } else {
        result = this.#dispatch(b, owner, name, args);
      }
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      if (error instanceof PilotConflictError) return { exitCode: 6,
        error_code: "idempotency_conflict", idempotency_key: args.idempotency_key };
      if (error instanceof PlatformValidationError) return invalid(error.message);
      throw error;
    }
  }

  #dispatch(b: Binding, owner: { paused: boolean; lastSeenAt: string },
    name: string, args: Record<string, unknown>): PilotResult {
    const { laneId, lane, environmentId, threadId, credentialId, bindingId } = b;
    const operation = planPilotCall(b, owner, name, args);
    if ("exitCode" in operation) return operation;
    switch (operation.action) {
      case "checkin": {
        const waits = this.#db.prepare(`SELECT w.kind, w.occurred_at FROM t3_pending_wait w
          JOIN t3_host_state h ON h.host_id = w.host_id WHERE w.host_id = ? AND h.environment_id = ?
          AND w.thread_id = ? AND w.resolved_at IS NULL ORDER BY w.occurred_at DESC LIMIT 50`)
          .all(b.host, environmentId, threadId);
        return { exitCode: 0, lane, status: owner.paused ? "paused" : "active", waits,
          latest_status: listPilotStatuses(this.#db, laneId, { limit: 1 })[0] ?? null };
      }
      case "write":
        return pilotWritten(lane, appendPilotStatus(this.#db,
          { laneId, environmentId, threadId, credentialId, bindingId }, operation.input));
      case "list":
      case "show":
        return pilotRead(lane, operation.action, listPilotStatuses(this.#db, laneId, operation.filter));
    }
  }
}

type PilotOperation = { action: "checkin" } | { action: "write"; input: PilotStatusInput }
  | { action: "list" | "show"; filter: { limit: number; id?: string; idempotencyKey?: string } };

// Both stores run this policy after checking the enrolled owner under lock.
export function planPilotCall(b: Binding, owner: { paused: boolean; lastSeenAt: string },
  name: string, args: Record<string, unknown>): PilotResult | PilotOperation {
  const { lane } = b;
  const allowed_actions = owner.paused ? [] : ["checkpoint.status.add"];
  const fields = allowed.get(name);
  if (!fields) return { ...denied("scope_insufficient"), allowed_actions };
  if (!args || typeof args !== "object" || Array.isArray(args)) return invalid("Expected named arguments");
  for (const field of Object.keys(args)) {
    if (fields.includes(field)) continue;
    if (identityFields.has(field.replaceAll("_", "").toLowerCase())) return denied("identity_override_denied");
    return invalid("Unknown argument " + JSON.stringify(field));
  }
  if (args.lane !== undefined && args.lane !== lane) return { ...denied("lane_mismatch"), lane };
  const key = args.idempotency_key;
  if (key !== undefined && (typeof key !== "string" || !/^[a-zA-Z0-9_.-]{1,128}$/.test(key))) {
    return invalid("Invalid idempotency_key");
  }
  switch (name) {
    case "whoami":
      return { exitCode: 0, ...describe(b), identity_assurance: "enrolled_key_only",
        source: "in-process-enrollment", freshness: { last_seen_at: owner.lastSeenAt },
        can_write: !owner.paused, reason: owner.paused ? "lane_paused" : "routine-status",
        allowed_actions, allowed_reads: ["whoami", "lane_checkin", "checkpoint_list", "checkpoint_show"] };
    case "lane_checkin": {
      return { action: "checkin" };
    }
    case "checkpoint_add": {
      if (typeof args.kind !== "string" || !args.kind.trim()) return invalid("Expected kind status");
      if (args.kind !== "status") return { ...denied("scope_insufficient"), allowed_actions };
      if (owner.paused) return denied("lane_paused");
      if (typeof key !== "string" || typeof args.summary !== "string" ||
        (args.owner_line !== undefined && typeof args.owner_line !== "string")) {
        return invalid("Expected idempotency_key, summary and optional owner_line");
      }
      return { action: "write", input: { summary: args.summary, idempotencyKey: key,
        ...(args.owner_line === undefined ? {} : { ownerLine: args.owner_line }) } };
    }
    case "checkpoint_list": {
      const limit = args.limit === undefined ? 20 : args.limit;
      if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
        return invalid("Expected limit from 1 to 50");
      }
      return { action: "list", filter: { limit, ...(key === undefined ? {} : { idempotencyKey: key }) } };
    }
    case "checkpoint_show": {
      if (typeof args.id !== "string" || !args.id) return invalid("Expected checkpoint ID");
      return { action: "show", filter: { id: args.id, limit: 1 } };
    }
    default: return denied("scope_insufficient");
  }
}

export function pilotWritten(lane: string, receipt: PilotReceipt): PilotResult {
  return { exitCode: 0, lane, write_state: "committed", checkpoint_id: receipt.checkpoint_id,
    original_author: receipt.original_author, replayed: receipt.replayed, idempotency_key: receipt.idempotency_key };
}

export function pilotRead(lane: string, action: "list" | "show", checkpoints: PilotReceipt[]): PilotResult {
  if (action === "list") return { exitCode: 0, lane, checkpoints };
  return checkpoints[0] ? { exitCode: 0, lane, checkpoint: checkpoints[0] } : denied("checkpoint_unavailable");
}
