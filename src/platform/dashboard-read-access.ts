import type { AccessClaims } from "./cloudflare-access.ts";
import { recentPath } from "./recent.ts";

export function dashboardAccessRole(claims: AccessClaims | undefined, clientId: string | undefined) {
  if (!claims) return "denied";
  if (claims.common_name !== undefined || claims.serviceToken) {
    // Cloudflare signs the full Client ID in common_name. Keep the comparison exact.
    return clientId && clientId === clientId.trim() && claims.common_name === clientId
      && claims.type === "app" && claims.sub === "" && claims.email === undefined ? "read-only" : "denied";
  }
  return claims.email?.trim() && claims.sub !== "" && (claims.type === undefined || claims.type === "app")
    ? "user" : "denied";
}

const dashboardReads = new Set([
  "/v1/health", "/v1/health/summary", "/v1/dashboard", recentPath,
  "/v1/hosts", "/v1/lanes", "/v1/goals", "/v1/decisions", "/v1/prs", "/v1/checkpoints",
  "/v1/factory", "/v1/analytics/summary", "/v1/adoption", "/v1/semon/analytics",
]);

export function isDashboardServiceRead(method: string | undefined, path: string): boolean {
  if (method !== "GET") return false;
  const separator = path.indexOf("?");
  const route = separator === -1 ? path : path.slice(0, separator);
  if (route === recentPath && separator !== -1 && new URLSearchParams(path.slice(separator + 1)).has("hostIncident")) return false;
  return dashboardReads.has(route) || /^\/v1\/lanes\/[a-z0-9-]+\/detail$/.test(route);
}
