import type { Sql } from "postgres";

import { apiError, objectBody, PlatformApiError } from "../api.ts";
import { matchCapabilityWrite } from "../capabilities.ts";
import { PlatformNotFoundError, PlatformValidationError } from "../errors.ts";
import type { HttpToken } from "../http-tokens.ts";
import { decodeRouteParam } from "../store.ts";
import { lockBoundOwner } from "./lane-owner.ts";
import { recordCapabilityWriteAudit } from "./capability-audit.ts";
import {
  ackLaneInboxMessageInTransaction, enqueueLaneInboxMessageInTransaction, listLaneInboxMessages,
} from "./inbox.ts";

const callerFields = ["sender", "senderLane", "senderLaneSlug", "from", "callerThread", "callerEnvironment"];

function querySwitch(query: URLSearchParams, key: string): boolean {
  const value = query.get(key);
  if (value === null || value === "false" || value === "0") return false;
  if (value === "true" || value === "1") return true;
  throw new PlatformValidationError(`invalid ${key}: expected a boolean`);
}

function inboxBody(payload: unknown): Record<string, unknown> {
  const input = objectBody<Record<string, unknown>>(payload);
  if (callerFields.some((key) => Object.hasOwn(input, key))) {
    throw new PlatformApiError(403, "caller identity fields are supplied by the authenticated session", "caller_identity_forbidden");
  }
  return input;
}

export async function dispatchPostgresInbox(
  sql: Sql, method: string, route: string, query: URLSearchParams, token: HttpToken,
  readBody: () => Promise<unknown>, now: () => number,
): Promise<{ status: number; body: unknown }> {
  if (method === "GET" && route === "/v1/messages") {
    const rawLimit = query.get("limit");
    const limit = rawLimit === null ? 50 : Number(rawLimit);
    if (rawLimit !== null && !/^[0-9]+$/.test(rawLimit)) throw new PlatformValidationError("invalid limit");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new PlatformValidationError("limit must be an integer from 1 to 200");
    const status = query.get("status") ?? undefined;
    if (status !== undefined && status !== "queued" && status !== "leased" && status !== "acked" && status !== "dead") {
      throw new PlatformValidationError("invalid message status");
    }
    const body = await listLaneInboxMessages(sql, {
      inbox: querySwitch(query, "inbox"), unread: querySwitch(query, "unread"),
      lane: query.get("lane") ?? undefined, status, limit,
    }, token.lane);
    return { status: 200, body };
  }

  const send = method === "POST" && route === "/v1/messages/send";
  const ack = method === "POST" ? /^\/v1\/messages\/([^/]+)\/ack$/.exec(route)?.[1] : undefined;
  if (!send && ack === undefined) throw new PlatformNotFoundError("route not found");

  const { capabilityId, capabilityName } = matchCapabilityWrite(method, route)!;
  const audit = { capabilityId, capabilityName, actor: token.id, interface: "http" as const };
  const nowMs = now();
  const nowIso = new Date(nowMs).toISOString();
  let targetId = ack ?? null;
  try {
    if (ack !== undefined) targetId = decodeRouteParam(ack);
    const slug = token.lane;
    if (slug === undefined || token.ownerHost !== undefined) {
      throw new PlatformApiError(403, "authenticated caller environment and thread are required", "caller_identity_required");
    }
    const payload = await readBody();
    const input = targetId !== null && payload === undefined ? {} : inboxBody(payload);

    return await sql.begin("ISOLATION LEVEL READ COMMITTED", async (tx) => {
      const owner = await lockBoundOwner(tx, slug);
      if (targetId !== null) {
        const message = await ackLaneInboxMessageInTransaction(tx, targetId, owner.callerEnvironment, owner.callerThread, nowIso);
        await recordCapabilityWriteAudit(tx, { ...audit, targetId, outcome: "succeeded" }, nowIso, owner);
        return { status: 200, body: message };
      }

      const { to, kind, body, reId, eta, clientRequestId } = input;
      if (typeof to !== "string" || typeof kind !== "string" || typeof body !== "string") {
        throw new PlatformValidationError("to, kind, and body are required");
      }
      if ((reId !== undefined && typeof reId !== "string") || (eta !== undefined && typeof eta !== "string")
        || (clientRequestId !== undefined && typeof clientRequestId !== "string")) {
        throw new PlatformValidationError("reId, eta, and clientRequestId must be strings");
      }
      const result = await enqueueLaneInboxMessageInTransaction(tx, { callerEnvironment: owner.callerEnvironment,
        callerThread: owner.callerThread, to, kind, body, reId, eta, clientRequestId, nowMs });
      await recordCapabilityWriteAudit(tx, { ...audit, targetId: result.message.id, outcome: "succeeded" }, nowIso, owner);
      return { status: 201, body: result };
    });
  } catch (error) {
    try {
      // Keep an unrepresentable target percent-encoded in the failure audit.
      const target = targetId?.includes("\0") ? ack ?? null : targetId;
      await recordCapabilityWriteAudit(sql, { ...audit, targetId: target, outcome: "failed", errorCode: apiError(error).code }, nowIso);
    } catch { /* preserve the original error */ }
    throw error;
  }
}
