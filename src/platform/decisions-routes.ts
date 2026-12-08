import { PlatformNotFoundError, PlatformValidationError } from "./store.ts";
import type { DecisionFilter, PlatformStore } from "./store.ts";
import type { DecisionAudit } from "./types.ts";

type DecisionReadResponse = { status: 200; body: unknown };

export function decisionAuditMismatch(audit: Pick<DecisionAudit, "active" | "action">, expected: "approved" | "deferred"): string | undefined {
  if (!audit.active) return "Decision audit is inactive (retracted)";
  if (audit.action !== expected) return `Decision audit action is '${audit.action}', expected '${expected}'`;
  return undefined;
}

export function decisionReadRoute(
  store: PlatformStore,
  route: string,
  query: URLSearchParams,
  readLimit: (query: URLSearchParams) => number | undefined,
): DecisionReadResponse | undefined {
  const ok = (body: unknown): DecisionReadResponse => ({ status: 200, body });
  if (route === "/v1/decisions") {
    const ids = query.getAll("ids").flatMap((batch) => batch.split(","));
    if (ids.includes("")) throw new PlatformValidationError("ids must be a comma-separated list of decision IDs");
    query.delete("ids");
    const filter = { ...Object.fromEntries(query), limit: readLimit(query) } as DecisionFilter;
    return ok(store.listDecisions(ids.length === 0 ? filter : { ...filter, ids }));
  }
  const auditId = /^\/v1\/decisions\/audit\/([^/]+)$/.exec(route)?.[1];
  if (auditId !== undefined) {
    const audit = store.verifyDecisionAudit(decodeURIComponent(auditId));
    if (audit === null) throw new PlatformNotFoundError("decision audit not found");
    const expected = query.get("expected_action");
    if (expected === null) return ok(audit);
    if (expected !== "approved" && expected !== "deferred") throw new PlatformValidationError("invalid expected_action");
    const reason = decisionAuditMismatch(audit, expected);
    return ok({ ...audit, valid: reason === undefined, ...(reason === undefined ? {} : { reason }) });
  }
  const decision = /^\/v1\/decisions\/([^/]+)(?:\/(verify|answer|decide|supersede|follow-up-goal))?$/.exec(route);
  if (decision?.[1] !== undefined) {
    const id = decodeURIComponent(decision[1]);
    if (decision[2] === "verify") return ok(store.verifyDecision(id));
    if (decision[2] === undefined) {
      const entry = store.getDecision(id);
      if (entry === null) throw new PlatformNotFoundError(`decision ${id} not found`);
      return ok(entry);
    }
  }
  return undefined;
}
