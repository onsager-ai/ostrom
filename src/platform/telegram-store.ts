import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import { decodedBase64, object, sha256 } from "./external-inbox-protocol.ts";
import type { RecordOperatorAuditInput } from "./store.ts";
import {
  boundedText, eligibleTelegramCard, positiveId, safeTelegramText, telegramActionDigest, telegramChoices, telegramUpdateId,
  type TelegramChoice, type TelegramPayload, type TelegramPrincipal,
} from "./telegram-protocol.ts";
import type { Decision } from "./types.ts";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const retention = 7 * day;
const replyCapacity = 200;

export const telegramSchema = `
  CREATE TABLE IF NOT EXISTS telegram_binding (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    fingerprint TEXT NOT NULL, generation TEXT NOT NULL,
    next_offset INTEGER, last_update_at INTEGER, send_paused_until INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS telegram_delivery (
    id TEXT PRIMARY KEY, generation TEXT NOT NULL, principal TEXT NOT NULL, sender_pin TEXT NOT NULL,
    idempotency_key TEXT NOT NULL, payload_digest TEXT NOT NULL, payload_json TEXT,
    kind TEXT NOT NULL, decision_id TEXT, accepted_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, due_at INTEGER NOT NULL,
    message_id INTEGER, reason TEXT,
    UNIQUE(principal, idempotency_key), UNIQUE(generation, message_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS telegram_delivery_queue ON telegram_delivery(state, due_at);
  CREATE INDEX IF NOT EXISTS telegram_delivery_retention ON telegram_delivery(accepted_at);
  CREATE TABLE IF NOT EXISTS telegram_claim (
    nonce_digest TEXT PRIMARY KEY, delivery_id TEXT NOT NULL REFERENCES telegram_delivery(id) ON DELETE CASCADE,
    decision_event_id TEXT NOT NULL, choice TEXT NOT NULL, action_digest TEXT NOT NULL, expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS telegram_claim_delivery ON telegram_claim(delivery_id);
  CREATE TABLE IF NOT EXISTS telegram_seen_update (
    generation TEXT NOT NULL, update_id INTEGER NOT NULL, received_at INTEGER NOT NULL,
    PRIMARY KEY(generation, update_id)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS telegram_reply (
    id TEXT PRIMARY KEY, generation TEXT NOT NULL, text TEXT NOT NULL,
    reply_to_message_id INTEGER, delivery_id TEXT, decision_id TEXT, received_at INTEGER NOT NULL,
    acknowledged_at INTEGER
  ) STRICT;
`;

type State = "queued" | "sending" | "sent" | "retry_wait" | "failed" | "delivery_unknown";
interface Receipt { id: string; state: State }
interface Delivery extends Receipt {
  principal: TelegramPrincipal;
  senderPin: string;
  payloadDigest: string;
  kind: TelegramPayload["kind"];
  payloadJson: string;
  decisionId: string | null;
  expiresAt: number;
  attempts: number;
}
const deliveryColumns = `id, state, principal, sender_pin AS senderPin, payload_digest AS payloadDigest,
  payload_json AS payloadJson, kind, decision_id AS decisionId, expires_at AS expiresAt, attempts`;
export interface TelegramDeliveryStatus extends Receipt {
  principal: TelegramPrincipal; kind: TelegramPayload["kind"]; decisionId: string | null; attempts: number;
  acceptedAt: number; nextAttemptAt: number | null; reason: string | null;
}

type DeliveryReason = "binding_changed" | "sender_revoked" | "queue_expired" | "card_ineligible" | "unsafe_summary"
  | "connection_failed" | "rate_limited" | "provider_refused" | "ambiguous_response" | "interrupted_send";

type AuditAction = Extract<RecordOperatorAuditInput["action"], `telegram_${string}`>;
type AuditReason = DeliveryReason | "invalid_payload" | "sender_not_allowed" | "idempotency_conflict" | "capacity"
  | "delivery_unavailable" | "invalid_update" | "foreign_owner" | "message_mismatch" | "invalid_reply" | "reply_capacity"
  | "invalid_callback" | "stale_callback" | "replayed_update" | "unknown_reply";
type AuditDetail = NonNullable<RecordOperatorAuditInput["detail"]>;
type TelegramAudit = (
  actor: string, action: AuditAction, outcome: RecordOperatorAuditInput["outcome"],
  reason?: AuditReason, detail?: AuditDetail,
) => void;

interface CardSnapshot { decision: Decision; eventId: string }
interface StoreAccess {
  transaction<T>(operation: () => T): T;
  getDecision(id: string): Decision | null;
  buttonCard(id: string): CardSnapshot | null;
  answerCard(id: string, eventId: string, choice: TelegramChoice, digest: string): boolean;
  privateIdentifiers(): string[];
  audit(input: RecordOperatorAuditInput): void;
}

export interface TelegramOwner { chatId: number; userId: number }
interface Claim {
  deliveryId: string; decisionEventId: string; choice: TelegramChoice; actionDigest: string; expiresAt: number;
}
type PendingClaim = Omit<Claim, "deliveryId" | "expiresAt"> & { nonceDigest: string };

export interface TelegramSendMessage {
  chat_id: number;
  text: string;
  link_preview_options: { is_disabled: true };
  reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] };
}
export interface SendClaim {
  delivery: Delivery; body: TelegramSendMessage; claims: PendingClaim[];
}

export type SendOutcome =
  | { kind: "sent"; messageId: number }
  | { kind: "retry"; reason: "connection_failed" | "rate_limited"; delay?: number }
  | { kind: "failed"; reason: "provider_refused" }
  | { kind: "delivery_unknown"; reason: "ambiguous_response" };

type Submission = { status: 202; body: Receipt } | {
  status: 400 | 409 | 429;
  body: { error: AuditReason; id?: string; state?: State };
};

export interface TelegramReply {
  id: string; text: string; deliveryId: string | null; decisionId: string | null; receivedAt: number;
}

interface CallbackAnswer { callbackId: string; text: "Recorded" | "Action unavailable" }

export class TelegramStore {
  private readonly db: DatabaseSync;
  private readonly access: StoreAccess;
  private readonly now: () => number;
  private readonly owner: TelegramOwner;
  private readonly pins: Readonly<Partial<Record<TelegramPrincipal, string>>>;
  private readonly generation: string;

  constructor(db: DatabaseSync, access: StoreAccess, options: {
    fingerprint: string; owner: TelegramOwner; pins: TelegramStore["pins"]; now: () => number;
  }) {
    this.db = db;
    this.access = access;
    this.owner = { ...options.owner };
    this.pins = { ...options.pins };
    this.now = options.now;
    this.generation = access.transaction(() => {
      db.exec(telegramSchema);
      const previous = this.get<{ fingerprint: string; generation: string }>(
        "SELECT fingerprint, generation FROM telegram_binding WHERE singleton = 1");
      const unchanged = previous?.fingerprint === options.fingerprint;
      const generation = previous !== null && unchanged ? previous.generation : randomUUID();
      if (!unchanged) {
        this.run("DELETE FROM telegram_binding");
        this.run("INSERT INTO telegram_binding (singleton, fingerprint, generation) VALUES (1, ?, ?)", options.fingerprint, generation);
        this.run("DELETE FROM telegram_claim");
        this.run("DELETE FROM telegram_reply");
        this.run("DELETE FROM telegram_seen_update");
      }
      for (const row of this.outstanding()) {
        if (row.generation !== generation || row.state === "sending") {
          this.finish(row, row.state === "sending" ? "delivery_unknown" : "failed",
            row.generation !== generation ? "binding_changed" : "interrupted_send");
        }
      }
      const time = this.now();
      this.sweepQueue(time);
      this.purge(time);
      return generation;
    });
  }

  private run(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).run(...args); }
  private get<T>(sql: string, ...args: SQLInputValue[]): T | null {
    return (this.db.prepare(sql).get(...args) as unknown as T | undefined) ?? null;
  }
  private all<T>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...args).map((row) => ({ ...row }) as unknown as T);
  }

  private readonly audit: TelegramAudit = (actor, action, outcome, reason, detail) => {
    this.access.audit({ actor, connectorKind: null, action, outcome,
      ...(reason === undefined ? {} : { reason }), ...(detail === undefined ? {} : { detail }) });
  };

  private deliveryDetail({ id, decisionId }: Pick<Delivery, "id" | "decisionId">): AuditDetail {
    return { deliveryId: id, ...(decisionId === null ? {} : { decisionId }) };
  }

  private outstanding() {
    return this.all<Delivery & { generation: string }>(`SELECT ${deliveryColumns}, generation FROM telegram_delivery
      WHERE state IN ('queued', 'retry_wait', 'sending') ORDER BY accepted_at, rowid`);
  }

  private purge(time: number): void {
    this.run("DELETE FROM telegram_claim WHERE expires_at <= ?", time);
    this.run("DELETE FROM telegram_reply WHERE received_at <= ?", time - retention);
    this.run("DELETE FROM telegram_seen_update WHERE received_at <= ?", time - retention);
    this.run("DELETE FROM telegram_delivery WHERE accepted_at <= ? AND state IN ('sent', 'failed', 'delivery_unknown')",
      time - retention);
  }

  denySubmission(actor: TelegramPrincipal, reason: "invalid_payload" | "sender_not_allowed"): void {
    this.audit(actor, "telegram_submit", "denied", reason);
  }

  submit(principal: TelegramPrincipal, key: string, payload: TelegramPayload): Submission {
    return this.access.transaction(() => {
      const time = this.now();
      this.purge(time);
      const json = JSON.stringify(payload);
      const digest = sha256(json);
      const existing = this.get<Delivery>(`SELECT ${deliveryColumns} FROM telegram_delivery
        WHERE principal = ? AND idempotency_key = ?`, principal, key);
      if (existing !== null) {
        const { id, state } = existing;
        const error = existing.payloadDigest !== digest ? "idempotency_conflict"
          : state === "failed" || state === "delivery_unknown" ? "delivery_unavailable" : null;
        if (error !== null) {
          this.audit(principal, "telegram_submit", "denied", error, this.deliveryDetail(existing));
          return { status: 409, body: { error, id, state } };
        }
        return { status: 202, body: { id, state } };
      }
      if (!safeTelegramText(payload.summary, this.access.privateIdentifiers())) {
        this.denySubmission(principal, "invalid_payload");
        return { status: 400, body: { error: "invalid_payload" } };
      }
      const decisionId = payload.kind === "owner_action" ? payload.decisionId : null;
      if (decisionId !== null && !eligibleTelegramCard(this.access.getDecision(decisionId))) {
        this.audit(principal, "telegram_submit", "denied", "card_ineligible");
        return { status: 409, body: { error: "card_ineligible" } };
      }
      const incident = payload.kind === "incident";
      const window = incident ? 15 * minute : hour;
      const recent = this.get<{ count: number }>(`SELECT count(*) AS count FROM telegram_delivery
        WHERE (kind = 'incident') = ? AND accepted_at > ?`, Number(incident), time - window)?.count ?? 0;
      const outstanding = this.sweepQueue(time);
      const nonIncidents = outstanding.filter((row) => row.kind !== "incident").length;
      if (recent >= (incident ? 3 : 6) || outstanding.length >= 20 || (!incident && nonIncidents >= 17)) {
        this.audit(principal, "telegram_submit", "denied", "capacity");
        return { status: 429, body: { error: "capacity" } };
      }
      const id = randomUUID();
      const senderPin = this.pins[principal];
      if (senderPin === undefined) throw new Error("Telegram principal is disabled");
      this.run(`INSERT INTO telegram_delivery (id, generation, principal, sender_pin, idempotency_key, payload_digest,
        payload_json, kind, decision_id, accepted_at, expires_at, state, due_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
      id, this.generation, principal, senderPin, key, digest, json, payload.kind, decisionId, time, time + window, time);
      this.audit(principal, "telegram_submit", "succeeded", undefined, this.deliveryDetail({ id, decisionId }));
      return { status: 202, body: { id, state: "queued" } };
    });
  }

  private sweepQueue(time: number): Delivery[] {
    return this.outstanding().filter((row) => {
      if (row.state === "sending") return true;
      if (row.senderPin !== this.pins[row.principal]) this.finish(row, "failed", "sender_revoked");
      else if (row.expiresAt <= time) this.finish(row, "failed", "queue_expired");
      else return true;
      return false;
    });
  }

  private finish(row: Delivery, state: "failed" | "delivery_unknown", reason: DeliveryReason): void {
    this.run("UPDATE telegram_delivery SET state = ?, reason = ?, payload_json = NULL WHERE id = ?", state, reason, row.id);
    this.audit(row.principal, "telegram_delivery", "failed", reason, this.deliveryDetail(row));
  }

  claimSend(): SendClaim | null {
    return this.access.transaction(() => {
      const time = this.now();
      this.purge(time);
      if (this.sweepQueue(time).some(({ state }) => state === "sending")) return null;
      const paused = this.get<{ pausedUntil: number | null }>("SELECT send_paused_until AS pausedUntil FROM telegram_binding")?.pausedUntil;
      if (paused != null && paused > time) return null;
      const row = this.get<Delivery>(`SELECT ${deliveryColumns} FROM telegram_delivery
        WHERE state IN ('queued', 'retry_wait') AND due_at <= ? AND generation = ?
        ORDER BY (kind = 'incident') DESC, accepted_at, rowid LIMIT 1`, time, this.generation);
      if (row === null) return null;
      const payload = JSON.parse(row.payloadJson) as TelegramPayload;
      if (payload.kind === "owner_action" && !eligibleTelegramCard(this.access.getDecision(payload.decisionId))) {
        this.finish(row, "failed", "card_ineligible");
        return null;
      }
      const identifiers = this.access.privateIdentifiers();
      if (!safeTelegramText(payload.summary, identifiers)) {
        this.finish(row, "failed", "unsafe_summary");
        return null;
      }
      const body: TelegramSendMessage = {
        chat_id: this.owner.chatId, text: payload.summary, link_preview_options: { is_disabled: true },
      };
      const claims: PendingClaim[] = [];
      const card = payload.kind === "owner_action" && payload.offerActions ? this.access.buttonCard(payload.decisionId) : null;
      if (card !== null && safeTelegramText(card.decision.recommendation, identifiers)) {
        const { decision, eventId } = card;
        body.text += `\n\nRecommendation: ${decision.recommendation}`;
        body.reply_markup = { inline_keyboard: [telegramChoices.map((choice) => {
          const nonce = randomBytes(16).toString("base64url");
          claims.push({ nonceDigest: sha256(nonce), decisionEventId: eventId, choice,
            actionDigest: telegramActionDigest(decision.id, eventId, decision.recommendation, choice) });
          return { text: choice[0]!.toUpperCase() + choice.slice(1), callback_data: nonce };
        })] };
      }
      this.run("UPDATE telegram_delivery SET state = 'sending', attempts = attempts + 1, reason = NULL WHERE id = ?", row.id);
      return { delivery: { ...row, state: "sending", attempts: row.attempts + 1 }, body, claims };
    });
  }

  completeSend({ delivery, claims }: SendClaim, result: SendOutcome): void {
    this.access.transaction(() => {
      const time = this.now();
      if (this.get<Receipt>("SELECT id, state FROM telegram_delivery WHERE id = ?", delivery.id)?.state !== "sending") return;
      if (result.kind === "sent") {
        // A valid binding yields a unique message ID. A reused provider ID cannot bind new claims.
        if (this.get<Receipt>("SELECT id, state FROM telegram_delivery WHERE generation = ? AND message_id = ?",
          this.generation, result.messageId) !== null) {
          this.finish(delivery, "delivery_unknown", "ambiguous_response");
          return;
        }
        this.run("UPDATE telegram_delivery SET state = 'sent', message_id = ?, payload_json = NULL WHERE id = ?",
          result.messageId, delivery.id);
        for (const claim of claims) {
          this.run("INSERT INTO telegram_claim VALUES (?, ?, ?, ?, ?, ?)",
            claim.nonceDigest, delivery.id, claim.decisionEventId, claim.choice, claim.actionDigest, time + 30 * minute);
        }
        this.audit(delivery.principal, "telegram_delivery", "succeeded", undefined, this.deliveryDetail(delivery));
      } else if (result.kind === "retry") {
        const delay = Math.max(delivery.attempts === 1 ? 10_000 : 30_000, result.delay ?? 0);
        if (result.reason === "rate_limited") this.run("UPDATE telegram_binding SET send_paused_until = ?", time + delay);
        if (delivery.attempts >= 3 || time + delay >= delivery.expiresAt) {
          this.finish(delivery, "failed", delivery.attempts >= 3 ? result.reason : "queue_expired");
        } else {
          this.run("UPDATE telegram_delivery SET state = 'retry_wait', reason = ?, due_at = ? WHERE id = ?",
            result.reason, time + delay, delivery.id);
          this.audit(delivery.principal, "telegram_delivery", "blocked", result.reason, this.deliveryDetail(delivery));
        }
      } else this.finish(delivery, result.kind, result.reason);
    });
  }

  pollOffset(): number | null {
    const time = this.now();
    return this.access.transaction(() => {
      this.purge(time);
      this.run("UPDATE telegram_binding SET next_offset = NULL WHERE last_update_at <= ?", time - 6 * day);
      return this.get<{ offset: number | null }>("SELECT next_offset AS offset FROM telegram_binding")?.offset ?? null;
    });
  }

  receive(value: unknown): CallbackAnswer | null {
    return this.access.transaction(() => {
      const updateId = telegramUpdateId(value);
      if (updateId === null || !object(value)) {
        this.audit("telegram:unverified", "telegram_inbound", "denied", "invalid_update");
        return null;
      }
      const time = this.now();
      const seen = this.run("INSERT OR IGNORE INTO telegram_seen_update VALUES (?, ?, ?)", this.generation, updateId, time);
      if (seen.changes === 0) {
        this.audit("telegram:unverified", "telegram_inbound", "denied", "replayed_update", { updateId });
        return this.replayedCallback(value);
      }
      let answer: CallbackAnswer | null = null;
      if (Object.hasOwn(value, "message") && !Object.hasOwn(value, "callback_query")) {
        this.receiveMessage(value["message"], updateId, time);
      } else if (Object.hasOwn(value, "callback_query") && !Object.hasOwn(value, "message")) {
        answer = this.receiveCallback(value["callback_query"], updateId, time);
      } else this.audit("telegram:unverified", "telegram_inbound", "denied", "invalid_update", { updateId });
      this.run("UPDATE telegram_binding SET next_offset = max(coalesce(next_offset, 0), ?), last_update_at = ?",
        updateId + 1, time);
      return answer;
    });
  }

  private ownerMessage(message: unknown): message is Record<string, unknown> {
    return object(message) && object(message["chat"]) && message["chat"]["type"] === "private"
      && message["chat"]["id"] === this.owner.chatId && positiveId(message["message_id"]);
  }

  private ownerUser(from: unknown): boolean {
    return object(from) && from["id"] === this.owner.userId && from["is_bot"] === false;
  }

  private receiveMessage(message: unknown, updateId: number, time: number): void {
    if (!this.ownerMessage(message) || !this.ownerUser(message["from"])) {
      this.audit("telegram:unverified", "telegram_inbound", "denied", "foreign_owner", { updateId });
      return;
    }
    const text = message["text"];
    if (!boundedText(text, 1_000)) {
      this.audit("owner:telegram", "telegram_inbound", "denied", "invalid_reply", { updateId });
      return;
    }
    const count = this.get<{ count: number }>("SELECT count(*) AS count FROM telegram_reply")?.count ?? 0;
    if (count >= replyCapacity) {
      const evicted = this.run(`DELETE FROM telegram_reply WHERE id = (
        SELECT id FROM telegram_reply WHERE acknowledged_at IS NOT NULL ORDER BY acknowledged_at, rowid LIMIT 1)`);
      if (evicted.changes === 0) {
        this.audit("owner:telegram", "telegram_inbound", "denied", "reply_capacity", { updateId });
        return;
      }
    }
    const reference = object(message["reply_to_message"]) ? message["reply_to_message"]["message_id"] : null;
    const replyTo = positiveId(reference) ? reference : null;
    const delivery = replyTo === null ? null : this.get<{ id: string; decisionId: string | null }>(
      "SELECT id, decision_id AS decisionId FROM telegram_delivery WHERE generation = ? AND message_id = ?", this.generation, replyTo);
    const replyId = randomUUID();
    this.run("INSERT INTO telegram_reply VALUES (?, ?, ?, ?, ?, ?, ?, NULL)",
      replyId, this.generation, text, replyTo, delivery?.id ?? null, delivery?.decisionId ?? null, time);
    this.audit("owner:telegram", "telegram_inbound", "succeeded", undefined,
      { updateId, replyId, ...(delivery === null ? {} : this.deliveryDetail(delivery)) });
  }

  private boundCallback(input: unknown): input is Record<string, unknown> & { id: string; message: Record<string, unknown> } {
    return object(input) && boundedText(input["id"], 128) && this.ownerUser(input["from"])
      && !Object.hasOwn(input, "inline_message_id") && this.ownerMessage(input["message"]) && positiveId(input["message"]["date"]);
  }

  private replayedCallback(update: Record<string, unknown>): CallbackAnswer | null {
    const callback = update["callback_query"];
    return !Object.hasOwn(update, "message") && this.boundCallback(callback)
      ? { callbackId: callback.id, text: "Action unavailable" } : null;
  }

  private receiveCallback(callback: unknown, updateId: number, time: number): CallbackAnswer | null {
    if (!this.boundCallback(callback)) {
      this.audit("telegram:unverified", "telegram_inbound", "denied", "foreign_owner", { updateId });
      return null;
    }
    const deny = (reason: AuditReason, detail: AuditDetail = {}) => {
      this.audit("owner:telegram", "telegram_resolve", "denied", reason, { updateId, ...detail });
      return { callbackId: callback.id, text: "Action unavailable" } as const;
    };
    const nonce = callback["data"];
    if (typeof nonce !== "string" || decodedBase64(nonce, "base64url", 16) === null) return deny("invalid_callback");
    const claim = this.get<Claim & { decisionId: string; messageId: number }>(`SELECT
      d.id AS deliveryId, d.decision_id AS decisionId, d.message_id AS messageId,
      c.decision_event_id AS decisionEventId, c.choice, c.action_digest AS actionDigest, c.expires_at AS expiresAt
      FROM telegram_claim c JOIN telegram_delivery d ON d.id = c.delivery_id
      WHERE c.nonce_digest = ? AND d.generation = ? AND d.state = 'sent'`, sha256(nonce), this.generation);
    if (claim === null || claim.expiresAt <= time) return deny("stale_callback");
    const detail = { decisionId: claim.decisionId, deliveryId: claim.deliveryId };
    if (callback.message["message_id"] !== claim.messageId) return deny("message_mismatch", detail);
    if (!this.access.answerCard(claim.decisionId, claim.decisionEventId, claim.choice, claim.actionDigest)) {
      return deny("stale_callback", detail);
    }
    this.run("DELETE FROM telegram_claim WHERE delivery_id = ?", claim.deliveryId);
    this.audit("owner:telegram", "telegram_resolve", "succeeded", undefined, { updateId, ...detail });
    return { callbackId: callback.id, text: "Recorded" };
  }

  replies(): TelegramReply[] {
    return this.all<TelegramReply>(`SELECT id, text, delivery_id AS deliveryId, decision_id AS decisionId,
      received_at AS receivedAt FROM telegram_reply WHERE generation = ? AND acknowledged_at IS NULL AND received_at > ?
      ORDER BY received_at, rowid LIMIT 50`, this.generation, this.now() - retention);
  }

  acknowledge(id: string): boolean {
    return this.access.transaction(() => {
      const time = this.now();
      this.purge(time);
      const row = this.get<{ acknowledgedAt: number | null; deliveryId: string | null; decisionId: string | null }>(
        "SELECT acknowledged_at AS acknowledgedAt, delivery_id AS deliveryId, decision_id AS decisionId FROM telegram_reply WHERE id = ? AND generation = ?",
        id, this.generation);
      if (row === null) {
        this.audit("chief_pm", "telegram_reply_ack", "denied", "unknown_reply");
        return false;
      }
      if (row.acknowledgedAt === null) {
        this.run("UPDATE telegram_reply SET acknowledged_at = ? WHERE id = ?", time, id);
        this.audit("chief_pm", "telegram_reply_ack", "succeeded", undefined, { replyId: id,
          ...(row.deliveryId === null ? {} : { deliveryId: row.deliveryId }),
          ...(row.decisionId === null ? {} : { decisionId: row.decisionId }) });
      }
      return true;
    });
  }
}
