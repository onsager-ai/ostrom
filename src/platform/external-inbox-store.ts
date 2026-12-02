import { randomUUID, verify, type KeyObject } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

import {
  actionDigest, decodedBase64, envelope, externalDecisionDigest, fixtureAction, fixtureParameters, messageIdentity,
  readCallerKey, requestSigningInput, sha256, strictJson, validSubmission, verifyAgentCard,
} from "./external-inbox-protocol.ts";
import type { AgentCardPin, ExternalChoice } from "./external-inbox-protocol.ts";
import type { Decision, JsonValue } from "./types.ts";
import type { CreateDecisionInput, RecordOperatorAuditInput } from "./store.ts";

const minute = 60_000;
const day = 24 * 60 * minute;
const receiptLifetime = 7 * day;
const identifier = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

type KeyStatus = "active" | "retired" | "revoked";
type FixtureStatus = "ready" | "waiting";
export interface TrialKey {
  id: string;
  spkiSha256: string;
  publicKey: string;
  status: KeyStatus;
}
export interface TrialPrincipal {
  id: string;
  enabled: boolean;
  action: typeof fixtureAction;
  card: AgentCardPin;
  keys: readonly TrialKey[];
}
interface Caller {
  principal: string;
  keyId: string;
}
interface RuntimeKey extends Caller {
  publicKey: KeyObject;
}
export interface RequestProof {
  keyId: string;
  timestamp: string;
  nonce: string;
  signature: string;
}
type Disposition = "invalid_envelope" | "invalid_params" | "capacity" | "pending" | "completed" |
  "rejected" | "dropped" | "expired" | "sponsor_disabled" | "integrity_failure";

interface Receipt {
  id: string;
  principal: string;
  sponsor_key: string;
  raw_body: Uint8Array | null;
  body_digest: string;
  message_digest: string | null;
  message_id: string | null;
  received_at: number;
  purge_at: number;
  decision_id: string | null;
  task_id: string | null;
  context_id: string | null;
  disposition: Disposition;
  artifact_id: string | null;
  fixture_status: FixtureStatus | null;
  executed_at: number | null;
}
const receiptColumns = `id, principal, sponsor_key, raw_body, body_digest, message_digest, message_id,
  received_at, purge_at, decision_id, task_id, context_id, disposition, artifact_id, fixture_status, executed_at`;
export type InboxResult =
  | { kind: "ok"; task: TrialTask }
  | { kind: "refused" | "not_found" | "conflict" | "rate" | "invalid_envelope" | "invalid_params" };

interface TrialTask {
  id: string;
  contextId: string;
  status: { state: "TASK_STATE_SUBMITTED" | "TASK_STATE_COMPLETED" };
  artifacts?: { artifactId: string; parts: [{ data: { status: FixtureStatus } }] }[];
}

interface DecisionStore {
  transaction<T>(operation: () => T): T;
  create(input: CreateDecisionInput): Decision;
  get(id: string): Decision | null;
  answer(id: string, status: "approved" | "rejected", actor: string, answer: JsonValue): Decision;
  expire(id: string): void;
  audit(input: RecordOperatorAuditInput): void;
}

export const externalInboxSchema = `
  CREATE TABLE external_inbox_trial (audience TEXT PRIMARY KEY) STRICT;
  CREATE TABLE external_inbox_principal (
    id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    card_digest TEXT NOT NULL
  ) STRICT;
  CREATE TABLE external_inbox_key (
    id TEXT PRIMARY KEY,
    principal TEXT NOT NULL REFERENCES external_inbox_principal(id),
    spki_digest TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK (status IN ('active', 'retired', 'revoked'))
  ) STRICT;
  CREATE TABLE external_inbox_nonce (
    principal TEXT NOT NULL REFERENCES external_inbox_principal(id),
    nonce TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (principal, nonce)
  ) STRICT;
  CREATE INDEX external_nonce_expiry ON external_inbox_nonce(expires_at);
  CREATE TABLE external_inbox_rate (
    principal TEXT NOT NULL REFERENCES external_inbox_principal(id),
    method TEXT NOT NULL,
    occurred_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX external_rate_time ON external_inbox_rate(occurred_at);
  CREATE TABLE external_inbox_receipt (
    id TEXT PRIMARY KEY,
    principal TEXT NOT NULL REFERENCES external_inbox_principal(id),
    sponsor_key TEXT NOT NULL REFERENCES external_inbox_key(id),
    raw_body BLOB,
    body_digest TEXT NOT NULL,
    message_digest TEXT,
    message_id TEXT,
    received_at INTEGER NOT NULL,
    purge_at INTEGER NOT NULL,
    retain_until INTEGER NOT NULL,
    decision_id TEXT UNIQUE REFERENCES decision(id),
    task_id TEXT UNIQUE,
    context_id TEXT,
    disposition TEXT NOT NULL CHECK (disposition IN ('invalid_envelope', 'invalid_params', 'capacity', 'pending',
      'completed', 'rejected', 'dropped', 'expired', 'sponsor_disabled', 'integrity_failure')),
    artifact_id TEXT,
    fixture_status TEXT CHECK (fixture_status IN ('ready', 'waiting')),
    executed_at INTEGER,
    UNIQUE (principal, message_id)
  ) STRICT;
  CREATE INDEX external_inbox_purge ON external_inbox_receipt(purge_at) WHERE raw_body IS NOT NULL;
  CREATE INDEX external_inbox_retention ON external_inbox_receipt(retain_until);
  CREATE TABLE external_inbox_event (
    id INTEGER PRIMARY KEY,
    occurred_at INTEGER NOT NULL,
    reason TEXT NOT NULL,
    receipt_id TEXT
  ) STRICT;
  CREATE INDEX external_inbox_event_time ON external_inbox_event(occurred_at);
  CREATE TABLE external_inbox_fixture (
    id TEXT PRIMARY KEY CHECK (id = 'demo'),
    status TEXT NOT NULL CHECK (status IN ('ready', 'waiting'))
  ) STRICT;
  INSERT INTO external_inbox_fixture VALUES ('demo', 'ready');
`;

function evidenceFor(quarantineId: string, principal: string, bodySha256: string, expiresAt: string) {
  return {
    kind: "external_action", quarantineId, bodySha256, action: fixtureAction, parameters: fixtureParameters,
    principal, actionDigest: actionDigest(principal, bodySha256, expiresAt), expiresAt,
    scope: `Disclose one synthetic fixture status (demo) to ${principal}. No writes.`,
  };
}

export class ExternalInboxStore {
  private readonly db: DatabaseSync;
  private readonly decisions: DecisionStore;
  private readonly now: () => number;
  readonly audience: string;
  private keys = new Map<string, RuntimeKey>();

  constructor(db: DatabaseSync, decisions: DecisionStore, now: () => number, audience: string) {
    this.db = db;
    this.decisions = decisions;
    this.now = now;
    this.audience = audience;
  }

  private get<T>(sql: string, ...params: SQLInputValue[]): T | null {
    return (this.db.prepare(sql).get(...params) as T | undefined) ?? null;
  }

  private run(sql: string, ...params: SQLInputValue[]): number {
    return Number(this.db.prepare(sql).run(...params).changes);
  }

  loadAllowlist(entries: readonly TrialPrincipal[]): void {
    const runtime = new Map<string, RuntimeKey>();
    const principals = new Set<string>();
    const keyIds = new Set<string>();
    const fingerprints = new Set<string>();
    for (const entry of entries) {
      if (typeof entry.enabled !== "boolean" || typeof entry.id !== "string" || !identifier.test(entry.id) || principals.has(entry.id) || entry.action !== fixtureAction) {
        throw new Error("Invalid trial principal");
      }
      verifyAgentCard(entry.card);
      principals.add(entry.id);
      for (const key of entry.keys) {
        if (typeof key.id !== "string" || !identifier.test(key.id) || keyIds.has(key.id) || fingerprints.has(key.spkiSha256)
          || !["active", "retired", "revoked"].includes(key.status)) throw new Error("Invalid trial key");
        const publicKey = readCallerKey(key.publicKey, key.spkiSha256);
        keyIds.add(key.id);
        fingerprints.add(key.spkiSha256);
        if (entry.enabled && key.status === "active") runtime.set(key.id, { principal: entry.id, keyId: key.id, publicKey });
      }
    }

    this.decisions.transaction(() => {
      const stored = this.get<{ audience: string }>("SELECT audience FROM external_inbox_trial");
      if (stored === null || stored.audience !== this.audience) throw new Error("Trial audience does not match the store");
      // An omitted principal is disabled. Keys omitted from enabled entries are retired;
      // their records remain available for checking pending sponsorship.
      this.run("UPDATE external_inbox_principal SET enabled = 0");
      for (const entry of entries) {
        this.run(`INSERT INTO external_inbox_principal (id, enabled, card_digest) VALUES (?, ?, ?)
          ON CONFLICT (id) DO UPDATE SET enabled = excluded.enabled, card_digest = excluded.card_digest`,
        entry.id, Number(entry.enabled), entry.card.sha256);
        for (const key of entry.keys) {
          const prior = this.get<{ principal: string; spki_digest: string; status: KeyStatus }>(
            "SELECT principal, spki_digest, status FROM external_inbox_key WHERE id = ?", key.id);
          if (prior !== null && (prior.principal !== entry.id || prior.spki_digest !== key.spkiSha256
            || (prior.status === "revoked" && key.status !== "revoked")
            || (prior.status === "retired" && key.status === "active"))) throw new Error("Trial key transition refused");
          this.run(`INSERT INTO external_inbox_key (id, principal, spki_digest, status) VALUES (?, ?, ?, ?)
            ON CONFLICT (id) DO UPDATE SET status = excluded.status`, key.id, entry.id, key.spkiSha256, key.status);
        }
        const storedKeys = this.db.prepare("SELECT id FROM external_inbox_key WHERE principal = ? AND status = 'active'").all(entry.id);
        for (const row of storedKeys) {
          const id = String(row["id"]);
          if (!keyIds.has(id)) this.run("UPDATE external_inbox_key SET status = 'retired' WHERE id = ?", id);
        }
      }
      for (const receipt of this.pendingWithoutSponsor()) this.endPending(receipt, "sponsor_disabled");
    });
    this.keys = runtime;
  }

  authenticate(proof: RequestProof, bodySha256: string): Caller | null {
    const key = this.keys.get(proof.keyId);
    const signature = decodedBase64(proof.signature, "base64", 64);
    const time = Number(proof.timestamp);
    const now = this.now();
    if (key === undefined || signature === null || !/^\d{1,16}$/.test(proof.timestamp) || !Number.isSafeInteger(time)
      || Math.abs(now - time) >= 30_000 || decodedBase64(proof.nonce, "base64url", 16) === null
      || !verify(null, requestSigningInput(this.audience, proof.keyId, proof.timestamp, proof.nonce, bodySha256),
        key.publicKey, signature)) return null;

    return this.decisions.transaction(() => {
      if (!this.keyAllowed(key.principal, key.keyId, true)) return null;
      this.run("DELETE FROM external_inbox_nonce WHERE expires_at <= ?", now);
      const consumed = this.run(`INSERT INTO external_inbox_nonce (principal, nonce, expires_at) VALUES (?, ?, ?)
        ON CONFLICT (principal, nonce) DO NOTHING`, key.principal, proof.nonce, now + minute);
      return consumed === 1 ? { principal: key.principal, keyId: key.keyId } : null;
    });
  }

  private keyAllowed(principal: string, keyId: string, active: boolean): boolean {
    return this.get(`SELECT 1 FROM external_inbox_key AS key JOIN external_inbox_principal AS principal
      ON principal.id = key.principal WHERE principal.id = ? AND principal.enabled = 1
      AND key.id = ? AND key.status ${active ? "= 'active'" : "<> 'revoked'"}`, principal, keyId) !== null;
  }

  private pendingWithoutSponsor(): Receipt[] {
    return this.db.prepare(`SELECT ${receiptColumns} FROM external_inbox_receipt AS receipt
      WHERE disposition = 'pending' AND NOT EXISTS (
        SELECT 1 FROM external_inbox_key AS key JOIN external_inbox_principal AS principal ON principal.id = key.principal
        WHERE key.id = receipt.sponsor_key AND principal.id = receipt.principal AND principal.enabled = 1 AND key.status <> 'revoked'
      )`).all() as unknown as Receipt[];
  }

  private useRate(caller: Caller, method: "SendMessage" | "GetTask", now: number): boolean {
    this.run("DELETE FROM external_inbox_rate WHERE occurred_at <= ?", now - minute);
    const count = this.get<{ n: number }>("SELECT count(*) AS n FROM external_inbox_rate WHERE principal = ? AND method = ?",
      caller.principal, method)?.n ?? 0;
    if (count >= (method === "SendMessage" ? 6 : 30)) return false;
    this.run("INSERT INTO external_inbox_rate (principal, method, occurred_at) VALUES (?, ?, ?)", caller.principal, method, now);
    return true;
  }

  auditTransport(reason: string): void {
    this.event(reason, null);
  }

  private event(reason: string, receiptId: string | null): void {
    this.run("INSERT INTO external_inbox_event (occurred_at, reason, receipt_id) VALUES (?, ?, ?)", this.now(), reason, receiptId);
  }

  submit(
    caller: Caller, params: unknown, rawBody: Buffer, bodySha256: string, validEnvelope: boolean,
  ): InboxResult {
    return this.decisions.transaction(() => {
      const now = this.now();
      this.purge();
      if (!this.keyAllowed(caller.principal, caller.keyId, true)) return { kind: "refused" };
      if (!this.useRate(caller, "SendMessage", now)) return { kind: "rate" };
      const identity = messageIdentity(params);
      const existing = identity === null ? null : this.get<Receipt>(
        `SELECT ${receiptColumns} FROM external_inbox_receipt WHERE principal = ? AND message_id = ?`,
        caller.principal, identity.messageId);
      const valid = validEnvelope && identity !== null && validSubmission(params);
      if (existing !== null) {
        if (existing.message_digest !== identity?.messageDigest) return { kind: "conflict" };
        if (existing.disposition === "invalid_envelope" || existing.disposition === "invalid_params") return this.result(existing);
        if (!valid) return { kind: validEnvelope ? "invalid_params" : "invalid_envelope" };
        return this.result(existing);
      }

      const id = randomUUID();
      const purgeAt = now + day;
      const invalid = validEnvelope ? "invalid_params" : "invalid_envelope";
      this.run(`INSERT INTO external_inbox_receipt (id, principal, sponsor_key, raw_body, body_digest,
        message_digest, message_id, received_at, purge_at, retain_until, disposition)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, caller.principal, caller.keyId, rawBody, bodySha256,
      identity?.messageDigest ?? null, identity?.messageId ?? null, now, purgeAt, now + receiptLifetime, invalid);
      this.event("received", id);
      if (!valid) {
        this.event(invalid, id);
        return { kind: invalid };
      }

      const pending = this.get<{ n: number }>(`SELECT count(*) AS n FROM external_inbox_receipt
        WHERE principal = ? AND disposition = 'pending'`, caller.principal)?.n ?? 0;
      if (pending >= 10) {
        this.run("UPDATE external_inbox_receipt SET disposition = 'capacity' WHERE id = ?", id);
        this.event("capacity", id);
        return { kind: "rate" };
      }

      const expiresAt = new Date(purgeAt).toISOString();
      const taskId = randomUUID();
      const contextId = randomUUID();
      const evidence = evidenceFor(id, caller.principal, bodySha256, expiresAt);
      const decision = this.decisions.create({
        authority: "owner", category: "owner_action", urgency: "digest", requestedBy: caller.principal,
        title: "Read synthetic fixture status",
        recommendation: "Review the recipient, scope and expiry before approving this read.",
        evidence, options: ["Approve", "Reject", "Quarantine-Drop"],
      });
      this.run(`UPDATE external_inbox_receipt SET decision_id = ?, task_id = ?, context_id = ?, disposition = 'pending' WHERE id = ?`,
        decision.id, taskId, contextId, id);
      this.event("promoted", id);
      return { kind: "ok", task: { id: taskId, contextId, status: { state: "TASK_STATE_SUBMITTED" } } };
    });
  }

  poll(caller: Caller, taskId: string | null): InboxResult {
    return this.decisions.transaction(() => {
      this.purge();
      if (!this.keyAllowed(caller.principal, caller.keyId, true)) return { kind: "refused" };
      if (!this.useRate(caller, "GetTask", this.now())) return { kind: "rate" };
      if (taskId === null) return { kind: "invalid_params" };
      const receipt = this.get<Receipt>(`SELECT ${receiptColumns} FROM external_inbox_receipt WHERE principal = ? AND task_id = ?`,
        caller.principal, taskId);
      return receipt === null ? { kind: "not_found" } : this.result(receipt);
    });
  }

  private result(receipt: Receipt): InboxResult {
    if (receipt.disposition === "invalid_envelope" || receipt.disposition === "invalid_params") return { kind: receipt.disposition };
    if (receipt.disposition === "capacity") return { kind: "rate" };
    if (receipt.task_id === null || receipt.context_id === null) return { kind: "refused" };
    if (receipt.disposition === "pending") {
      if (!this.keyAllowed(receipt.principal, receipt.sponsor_key, false)) {
        this.endPending(receipt, "sponsor_disabled");
        return { kind: "refused" };
      }
      return { kind: "ok", task: { id: receipt.task_id, contextId: receipt.context_id, status: { state: "TASK_STATE_SUBMITTED" } } };
    }
    if (receipt.disposition === "completed" && receipt.artifact_id !== null && receipt.fixture_status !== null) {
      return {
        kind: "ok", task: {
          id: receipt.task_id, contextId: receipt.context_id, status: { state: "TASK_STATE_COMPLETED" },
          artifacts: [{ artifactId: receipt.artifact_id, parts: [{ data: { status: receipt.fixture_status } }] }],
        },
      };
    }
    return { kind: "refused" };
  }

  private endPending(receipt: Receipt, disposition: "expired" | "sponsor_disabled" | "integrity_failure"): void {
    if (receipt.decision_id !== null && this.decisions.get(receipt.decision_id)?.status === "pending") {
      this.decisions.expire(receipt.decision_id);
    }
    this.run("UPDATE external_inbox_receipt SET disposition = ? WHERE id = ? AND disposition = 'pending'", disposition, receipt.id);
    this.event(disposition, receipt.id);
  }

  purge(): void {
    const now = this.now();
    this.decisions.transaction(() => {
      const due = this.db.prepare(`SELECT ${receiptColumns} FROM external_inbox_receipt WHERE (raw_body IS NOT NULL OR disposition = 'pending') AND purge_at <= ?`)
        .all(now) as unknown as Receipt[];
      for (const receipt of due) {
        if (receipt.disposition === "pending") this.endPending(receipt, "expired");
        this.eraseBody(receipt.id);
      }
      this.run("DELETE FROM external_inbox_receipt WHERE retain_until <= ?", now);
      this.run("DELETE FROM external_inbox_event WHERE occurred_at <= ?", now - receiptLifetime);
      this.run("DELETE FROM external_inbox_nonce WHERE expires_at <= ?", now);
      this.run("DELETE FROM external_inbox_rate WHERE occurred_at <= ?", now - minute);
    });
  }

  delayUntilPurge(): number | null {
    const next = this.get<{ at: number | null }>(`SELECT min(at) AS at FROM (
      SELECT min(purge_at) AS at FROM external_inbox_receipt WHERE raw_body IS NOT NULL
      UNION ALL SELECT min(retain_until) FROM external_inbox_receipt
      UNION ALL SELECT min(occurred_at) + ? FROM external_inbox_event
      UNION ALL SELECT min(expires_at) FROM external_inbox_nonce
      UNION ALL SELECT min(occurred_at) + ? FROM external_inbox_rate
    )`, receiptLifetime, minute)?.at;
    return next == null ? null : Math.max(1, next - this.now());
  }

  private eraseBody(id: string): void {
    if (this.run("UPDATE external_inbox_receipt SET raw_body = NULL WHERE id = ? AND raw_body IS NOT NULL", id) > 0) {
      this.event("purged", id);
    }
  }

  private byDecision(id: string): Receipt | null {
    return this.get<Receipt>(`SELECT ${receiptColumns} FROM external_inbox_receipt WHERE decision_id = ?`, id);
  }

  private checkExecution(receipt: Receipt, card: Decision, digest: string): boolean {
    if (receipt.raw_body === null || receipt.purge_at <= this.now() || receipt.executed_at !== null
      || receipt.task_id === null || receipt.context_id === null || receipt.disposition !== "pending"
      || receipt.decision_id !== card.id || card.authority !== "owner" || card.category !== "owner_action"
      || card.requestedBy !== receipt.principal || !this.keyAllowed(receipt.principal, receipt.sponsor_key, false)
      || sha256(receipt.raw_body) !== receipt.body_digest) return false;
    const expiresAt = new Date(receipt.purge_at).toISOString();
    const evidence = evidenceFor(receipt.id, receipt.principal, receipt.body_digest, expiresAt);
    if (digest !== evidence.actionDigest || !isDeepStrictEqual(card.options, ["Approve", "Reject", "Quarantine-Drop"])
      || !isDeepStrictEqual(card.evidence, evidence)) return false;
    try {
      const request = envelope(strictJson(receipt.raw_body));
      if (request?.method !== "SendMessage" || !validSubmission(request.params)) return false;
      const identity = messageIdentity(request.params);
      return identity !== null && identity.messageId === receipt.message_id && identity.messageDigest === receipt.message_digest;
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError) return false;
      throw error;
    }
  }

  resolve(id: string, choice: ExternalChoice, digest: string, owner: string): Decision | null {
    return this.decisions.transaction(() => {
      this.purge();
      const receipt = this.byDecision(id);
      const card = this.decisions.get(id);
      if (receipt === null || card === null || card.status !== "pending" || receipt.disposition !== "pending"
        || card.authority !== "owner" || externalDecisionDigest(card.evidence) !== digest) return null;
      const audit = (outcome: "succeeded" | "denied", reason: string) => this.decisions.audit({
        action: `external_inbox_${choice}`, actor: owner, connectorKind: null, outcome, reason, detail: { decisionId: id },
      });

      const answer = { choice, actionDigest: digest };
      if (choice !== "approve") {
        const decision = this.decisions.answer(id, "rejected", owner, answer);
        this.run("UPDATE external_inbox_receipt SET disposition = ? WHERE id = ?", choice === "reject" ? "rejected" : "dropped", receipt.id);
        this.event(choice, receipt.id);
        if (choice === "quarantine_drop") this.eraseBody(receipt.id);
        audit("succeeded", choice);
        return decision;
      }

      // A failed post-answer integrity check rolls back the answer and its event
      // before recording the terminal refusal in the same outer transaction.
      this.db.exec("SAVEPOINT external_approval");
      this.decisions.answer(id, "approved", owner, answer);
      const approved = this.decisions.get(id);
      const current = this.byDecision(id);
      if (approved === null || current === null || approved.status !== "approved" || approved.decidedBy !== owner
        || !isDeepStrictEqual(approved.answer, answer) || !this.checkExecution(current, approved, digest)) {
        this.db.exec("ROLLBACK TO external_approval; RELEASE external_approval");
        this.endPending(receipt, "integrity_failure");
        audit("denied", "integrity_failure");
        return null;
      }

      const fixture = this.get<{ status: FixtureStatus }>("SELECT status FROM external_inbox_fixture WHERE id = ?", fixtureParameters.fixtureId);
      if (fixture === null) {
        this.db.exec("ROLLBACK TO external_approval; RELEASE external_approval");
        this.endPending(receipt, "integrity_failure");
        audit("denied", "fixture_missing");
        return null;
      }
      this.run(`UPDATE external_inbox_receipt SET disposition = 'completed', fixture_status = ?,
        artifact_id = ?, executed_at = ? WHERE id = ?`, fixture.status, randomUUID(), this.now(), receipt.id);
      this.event("executed", receipt.id);
      audit("succeeded", "fixture_read");
      this.db.exec("RELEASE external_approval");
      return approved;
    });
  }
}
