import type { AccessClaims } from "./cloudflare-access.ts";
import type { DecisionStatus } from "./types.ts";

export const hayekPrefix = "/v1/hayek/";
export const hayekAssertionHeader = "x-hayek-access-jwt-assertion";
export const hayekServiceAssertionHeader = "cf-access-jwt-assertion";
export const hayekRequestIdHeader = "x-hayek-request-id";
export const hayekWriteBodyLimit = 16 * 1024;
export const hayekDeepRequestsPath = "/v1/hayek/m4/deep-requests";
export const hayekDeepRequestPath = /^\/v1\/hayek\/m4\/deep-requests\/([^/]+)$/;
export const hayekDeepRequestIdPattern = /^[^\p{Cc}\p{Cf}]{1,128}$/u;

const confirmationPath = "/v1/hayek/m4/confirmations";

export function hayekRouteMethod(path: string): "GET" | "POST" | undefined {
  if (path === hayekDeepRequestsPath) return "POST";
  if (hayekDeepRequestPath.test(path)) return "GET";
  if (/^\/v1\/hayek\/decisions(?:\/[^/]+)?$/.test(path)) return "GET";
  if (path === confirmationPath || /^\/v1\/hayek\/m4\/decisions\/[^/]+\/resolve$/.test(path)) return "POST";
  return undefined;
}

export function hayekServiceIdentity(claims: AccessClaims | undefined, expectedCommonName: string | undefined): string | undefined {
  const name = claims ? claims.common_name?.trim() || undefined : undefined;
  return !expectedCommonName || name === expectedCommonName ? name : undefined;
}

export function mapDeepRequestStatus(status: DecisionStatus): Exclude<DecisionStatus, "pending"> | "pending_approval" {
  return status === "pending" ? "pending_approval" : status;
}

export function hayekDecisionActionAllowed(path: string, action: unknown): boolean {
  const allowed = path === confirmationPath ? ["decision_approve", "decision_defer", "decision_reject"] : ["approve", "defer", "reject"];
  return typeof action === "string" && allowed.includes(action);
}
