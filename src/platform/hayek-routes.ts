export const hayekPrefix = "/v1/hayek/";
export const hayekAssertionHeader = "x-hayek-access-jwt-assertion";
export const hayekRequestIdHeader = "x-hayek-request-id";
export const hayekWriteBodyLimit = 16 * 1024;

const confirmationPath = "/v1/hayek/m4/confirmations";

export function hayekRouteMethod(path: string): "GET" | "POST" | undefined {
  if (/^\/v1\/hayek\/decisions(?:\/[^/]+)?$/.test(path)) return "GET";
  if (path === confirmationPath || /^\/v1\/hayek\/m4\/decisions\/[^/]+\/resolve$/.test(path)) return "POST";
  return undefined;
}

export function hayekDecisionActionAllowed(path: string, action: unknown): boolean {
  const allowed = path === confirmationPath ? ["decision_approve", "decision_defer", "decision_reject"] : ["approve", "defer", "reject"];
  return typeof action === "string" && allowed.includes(action);
}
