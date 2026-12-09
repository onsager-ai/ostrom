import { PlatformNotFoundError, PlatformValidationError } from "./store.ts";
import type { AnswerDecisionInput, CreateDecisionInput, DecisionFilter, PlatformStore, SupersedeDecisionInput } from "./store.ts";
import type { CapabilityInterface } from "./types.ts";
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
    const source = query.get("source");
    if (source === "wb_msg") {
      const limit = readLimit(query);
      const status = query.get("status");
      if ((status !== null && status !== "all") || query.has("urgency")) return ok([]);
      return ok(store.listWbMsgDecisions({ authority: query.get("authority") ?? undefined,
        laneId: query.get("laneId") ?? undefined, limit, ...(ids.length === 0 ? {} : { ids }) }));
    }
    if (source !== null && source !== "manual") throw new PlatformValidationError("source must be manual or wb_msg");
    query.delete("ids");
    query.delete("source");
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

type DecisionWriteIdentity = {
  interface: CapabilityInterface;
  actor?: string;
  thread?: string;
  boundLaneSlug?: string;
  targetLaneId?: () => string | null | undefined;
};

type DecisionWriteResponse = { status: 200 | 201; body: unknown };
type DecisionWriteStore = Pick<PlatformStore,
  "createDecision" | "createDecisionAsOwner" | "getDecision" | "resolveDecisionAsOwner"
  | "answerDecision" | "supersedeDecision" | "linkDecisionFollowUpGoal">;

export async function decisionWriteRoute(
  store: DecisionWriteStore,
  method: string | undefined,
  route: string,
  identity: DecisionWriteIdentity,
  body: <T extends object>() => Promise<T>,
  callerThread: (input: { callerThread?: string }, identity: DecisionWriteIdentity) => string,
  callerActor: (identity: DecisionWriteIdentity) => string,
  apiError: (status: number, message: string) => Error,
): Promise<DecisionWriteResponse | undefined> {
  const post = method === "POST";
  const ok = (body: unknown): DecisionWriteResponse => ({ status: 200, body });
  const created = (body: unknown): DecisionWriteResponse => ({ status: 201, body });
  if (route === "/v1/decisions") {
    if (!post) return undefined;
    const input = await body<CreateDecisionInput>();
    identity.targetLaneId = () => input.laneId;
    return created(store.createDecision(input));
  }
  if (post && route === "/v1/decisions/self/create") {
    const input = await body<{ callerThread: string; laneSlug?: string } & CreateDecisionInput>();
    if (identity.boundLaneSlug !== undefined && input.laneSlug !== undefined && input.laneSlug !== identity.boundLaneSlug) {
      throw apiError(403, "This token cannot create decisions for another lane");
    }
    const thread = callerThread(input, identity);
    const result = store.createDecisionAsOwner(thread, input);
    identity.targetLaneId = () => result.laneId;
    identity.actor = thread;
    return ok(result);
  }
  const selfResolve = post ? /^\/v1\/decisions\/([^/]+)\/self-resolve$/.exec(route) : null;
  if (selfResolve?.[1] !== undefined) {
    const input = await body<{ callerThread: string; status: "resolved" | "retracted"; note?: string }>();
    const thread = callerThread(input, identity);
    const id = decodeURIComponent(selfResolve[1]);
    identity.targetLaneId = () => store.getDecision(id)?.laneId;
    const result = store.resolveDecisionAsOwner(id, thread, input.status, input.note);
    identity.actor = thread;
    return ok(result);
  }
  const decision = /^\/v1\/decisions\/([^/]+)(?:\/(verify|answer|decide|supersede|follow-up-goal))?$/.exec(route);
  if (decision?.[1] === undefined) return undefined;
  const id = decodeURIComponent(decision[1]);
  const action = decision[2];
  if (post) identity.targetLaneId = () => store.getDecision(id)?.laneId;
  if (post && (action === "answer" || action === "decide")) {
    const input = await body<AnswerDecisionInput>();
    return ok(store.answerDecision(id, identity.interface === "mcp" ? { ...input, decidedBy: callerActor(identity) } : input));
  }
  if (post && action === "supersede") {
    const input = await body<SupersedeDecisionInput>();
    return ok(store.supersedeDecision(id, identity.interface === "mcp" ? { ...input, actor: callerActor(identity) } : input));
  }
  if (post && action === "follow-up-goal") {
    const { goalId } = await body<{ goalId: string | null }>();
    return ok(store.linkDecisionFollowUpGoal(id, goalId));
  }
  return undefined;
}
