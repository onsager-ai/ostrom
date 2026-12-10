import type { IncomingMessage } from "node:http";

import { M4Control, dashboardOriginHeader, decisionRequestOrigin, isM4LaneWriteRoute, isM4WriteRoute, isOwnerDecisionWrite } from "./m4-control.ts";
import { M4WritePolicyError, type OwnerIdentity } from "./m4-write-policy.ts";
import { PlatformForbiddenError, PlatformValidationError } from "./store.ts";
import type { PlatformStore } from "./store.ts";

export interface M4Dispatch {
  control: M4Control;
  authenticate: (decisionWrite?: boolean) => Promise<string | OwnerIdentity | M4WritePolicyError>;
  authenticateLaneOwner?: () => Promise<OwnerIdentity | undefined>;
  headers?: IncomingMessage["headersDistinct"];
  decisionRecorded?: () => void;
}

export interface M4RouteIdentity {
  actor?: string;
  targetLaneId?: () => string | null | undefined;
}

export interface M4RouteResponse {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

const hostReadPattern = /^\/v1\/m4\/hosts\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/(projects|models|sessions)$/;

export function isM4OwnerReadRoute(route: string): boolean {
  return hostReadPattern.test(route) || route === "/v1/m4/audit" || route === "/v1/m4/settings" || route === "/v1/m4/connector-pairings";
}

export async function dispatchM4Route(
  store: PlatformStore,
  method: string | undefined,
  route: string,
  query: URLSearchParams,
  m4: M4Dispatch | undefined,
  identity: M4RouteIdentity,
  body: <T extends object>() => Promise<T>,
  ok: (body: unknown) => M4RouteResponse,
  readLimit: (query: URLSearchParams) => number | undefined,
): Promise<M4RouteResponse | undefined> {
  const get = method === "GET";
  const post = method === "POST";
  if (post && isM4LaneWriteRoute(route)) {
    identity.actor = "unverified";
    if (m4 === undefined) {
      throw new M4WritePolicyError("owner_identity_required", "a verified Cloudflare Access owner assertion is required");
    }
    const owner = m4.control.verifyLaneOwner(await m4.authenticateLaneOwner?.());
    identity.actor = owner.email;
    const result = m4.control.writeLane(route, await body<Record<string, unknown>>(), owner);
    identity.targetLaneId = () => result.body.id;
    return result;
  }
  if (m4 !== undefined && post && isM4WriteRoute(route)) {
    identity.actor = "unverified";
    const data = await body<Record<string, unknown>>();
    if (isOwnerDecisionWrite(route, data.action)) {
      const owner = await m4.authenticate(true);
      if (!(owner instanceof M4WritePolicyError)) identity.actor = typeof owner === "string" ? owner : owner.email;
      const headers = m4.headers ?? {};
      const dashboardOrigin = headers[dashboardOriginHeader];
      const origin = decisionRequestOrigin(headers, dashboardOrigin?.length === 1 ? dashboardOrigin[0] : undefined);
      if (origin === null) throw new PlatformForbiddenError("decision requires a same-origin dashboard request");
      const record = await m4.control.write(route, data, owner, origin);
      if (route !== "/v1/m4/confirmations") m4.decisionRecorded?.();
      return ok(record);
    }
    const owner = await m4.authenticate();
    if (!(owner instanceof M4WritePolicyError)) identity.actor = typeof owner === "string" ? owner : owner.email;
    return ok(await m4.control.write(route, owner instanceof M4WritePolicyError ? { action: data.action } : data, owner));
  }
  const hostRead = get ? hostReadPattern.exec(route) : null;
  const auditRead = get && route === "/v1/m4/audit";
  const settingsRead = get && route === "/v1/m4/settings";
  const pairingsRead = get && route === "/v1/m4/connector-pairings";
  if (hostRead !== null || auditRead || settingsRead || pairingsRead) {
    if (m4 === undefined) throw new M4WritePolicyError("policy_unconfigured", "M4 owner authentication is unavailable");
    m4.control.requireOwner(await m4.authenticate());
    if (hostRead?.[1] !== undefined && hostRead[2] !== undefined) return ok(await m4.control.read(hostRead[1], hostRead[2]));
    if (settingsRead) return ok(m4.control.readSettings());
    if (pairingsRead) return ok({ pairings: m4.control.listConnectorPairings() });
  }
  if (get && route === "/v1/m4/hosts") {
    const now = new Date();
    const hosts = store.listOrchestratorHosts(now.getTime()).slice(0, readLimit(query)).map((host) => ({
      ...host, capabilities: m4?.control.hostCapabilities(host) ?? [],
      connectorConnected: m4?.control.connectorConnected(host) ?? false,
    }));
    return ok({ generatedAt: now.toISOString(), hosts });
  }
  if (auditRead) {
    const limit = query.get("limit");
    if (limit !== null && !/^[0-9]+$/.test(limit)) throw new PlatformValidationError("invalid limit");
    return ok({
      generatedAt: new Date().toISOString(),
      entries: store.listOperatorAudit({
        limit: limit === null ? undefined : Number(limit),
        action: query.get("action") ?? undefined,
        hostId: query.get("hostId") ?? undefined,
      }),
    });
  }
  return undefined;
}
