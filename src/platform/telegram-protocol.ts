import { timingSafeEqual } from "node:crypto";

import { decodedBase64, digestPattern, fields, object, sha256, uuidPattern } from "./external-inbox-protocol.ts";
import { containsPrivateStatusText } from "./status-mcp-redaction.ts";
import type { Decision } from "./types.ts";

export const telegramPrincipals = ["chief_pm", "fleet_manager"] as const;
export type TelegramPrincipal = typeof telegramPrincipals[number];
export const telegramChoices = ["approve", "reject", "defer"] as const;
export type TelegramChoice = typeof telegramChoices[number];
export const telegramAuditActions = [
  "telegram_submit", "telegram_delivery", "telegram_inbound", "telegram_resolve", "telegram_reply_ack",
] as const;
export const telegramBodyLimit = 4 * 1024;
export const telegramDeliveryPath = "/v1/telegram/deliveries";
export const telegramRepliesPath = "/v1/telegram/replies";
export const telegramDeliveryStatusPath = "/v1/operator/telegram/deliveries";

const incidentCategories = ["outage", "security", "data_loss", "spend_over_cap"] as const;
const digestWindows = ["01:00Z", "13:00Z"] as const;
export type TelegramPayload = { summary: string } & (
  | { kind: "owner_action"; decisionId: string; offerActions: boolean }
  | { kind: "incident"; category: typeof incidentCategories[number] }
  | { kind: "digest"; window: typeof digestWindows[number] }
);

export function eligibleTelegramCard(decision: Decision | null): decision is Decision {
  return decision !== null && decision.authority === "owner" && decision.status === "pending"
    && (decision.urgency === "incident" || decision.urgency === "blocking_today");
}

export function telegramActionDigest(id: string, eventId: string, recommendation: string, action: TelegramChoice): string {
  return sha256(JSON.stringify(["ostrom-telegram-decision-v1", id, eventId, recommendation, action]));
}

export function boundedText(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.isWellFormed() && value.length <= limit * 2
    && value.trim().length > 0 && [...value].length <= limit;
}

export function safeTelegramText(value: unknown, identifiers: Iterable<string>): value is string {
  // This includes bidi controls and invisible formatting characters.
  return boundedText(value, 300) && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
    && !containsPrivateStatusText(value, identifiers);
}

export function telegramPayload(value: unknown):
  { key: string; payload: TelegramPayload } | null {
  if (!object(value)) return null;
  const { idempotencyKey, kind, summary, decisionId, offerActions } = value;
  if (typeof idempotencyKey !== "string" || !uuidPattern.test(idempotencyKey) || !boundedText(summary, 300)) return null;
  const key = idempotencyKey.toLowerCase();
  const common = ["idempotencyKey", "kind", "summary"];
  if (kind === "owner_action" && fields(value, [...common, "decisionId"], ["offerActions"])
    && typeof decisionId === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(decisionId)
    && (offerActions === undefined || typeof offerActions === "boolean")) {
    return { key, payload: { kind, summary, decisionId, offerActions: offerActions ?? false } };
  }
  const category = incidentCategories.find((item) => item === value["category"]);
  if (kind === "incident" && category !== undefined && fields(value, [...common, "category"])) {
    return { key, payload: { kind, summary, category } };
  }
  const window = digestWindows.find((item) => item === value["window"]);
  if (kind === "digest" && window !== undefined && fields(value, [...common, "window"])) {
    return { key, payload: { kind, summary, window } };
  }
  return null;
}

export function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function telegramUpdateId(update: unknown): number | null {
  const id = object(update) ? update["update_id"] : null;
  return positiveId(id) && id < Number.MAX_SAFE_INTEGER ? id : null;
}

export function telegramCredentialLookup(pins: Readonly<Partial<Record<TelegramPrincipal, string>>>) {
  if (Object.keys(pins).some((key) => !telegramPrincipals.some((principal) => principal === key))
    || (pins.chief_pm !== undefined && pins.chief_pm === pins.fleet_manager)) {
    throw new Error("Invalid Telegram caller pins");
  }
  const digests = telegramPrincipals.map((principal) => {
    const pin = pins[principal];
    if (pin !== undefined && !digestPattern.test(pin)) throw new Error("Invalid Telegram caller pin");
    return { principal, digest: Buffer.from(pin ?? "00".repeat(32), "hex"), enabled: pin !== undefined };
  });
  return (authorization: string | null): TelegramPrincipal | null => {
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(authorization ?? "");
    if (match?.[1] === undefined || decodedBase64(match[1], "base64url", 32) === null) return null;
    const digest = Buffer.from(sha256(match[1]), "hex");
    let caller: TelegramPrincipal | null = null;
    for (const { principal, digest: pin, enabled } of digests) {
      if (timingSafeEqual(digest, pin) && enabled) caller = principal;
    }
    return caller;
  };
}
