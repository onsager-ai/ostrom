import { homeDecisionTitle } from "./recent.ts";
import { PlatformNotFoundError, PlatformValidationError } from "./store.ts";
import type { AnswerDecisionInput, CreateDecisionInput, DecisionFilter, PlatformStore, SupersedeDecisionInput } from "./store.ts";
import type { CapabilityInterface, Decision, DecisionAudit } from "./types.ts";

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
  project?: (decision: Decision) => Pick<Decision, "id" | "title">,
): DecisionReadResponse | undefined {
  const ok = (body: unknown): DecisionReadResponse => ({ status: 200, body });
  if (route === "/v1/decisions") {
    const ids = query.getAll("ids").flatMap((batch) => batch.split(","));
    if (ids.includes("")) throw new PlatformValidationError("ids must be a comma-separated list of decision IDs");
    const { status, authority, category, urgency, laneId, answeredBy } = Object.fromEntries(query) as DecisionFilter;
    const q = query.get("q")?.trim() || undefined;
    if (q !== undefined && (q.length > 200 || q.includes("\0"))) {
      throw new PlatformValidationError("q must be at most 200 characters and contain no NUL");
    }
    const rawOffset = query.get("offset") ?? "0";
    const offset = Number(rawOffset);
    if (!/^[0-9]+$/.test(rawOffset) || !Number.isSafeInteger(offset)) {
      throw new PlatformValidationError("offset must be a non-negative integer");
    }
    const view = query.get("view");
    if (project !== undefined && answeredBy !== undefined) {
      throw new PlatformValidationError("answeredBy is unavailable in this projection");
    }
    const history = project === undefined && view === "history";
    const limit = readLimit(query) ?? (view === "history" || answeredBy !== undefined || q !== undefined
      || category !== undefined || query.has("offset") ? 20 : undefined);
    const filter = { status, authority, category, urgency, laneId, answeredBy, history,
      ...(ids.length > 0 ? { ids } : {}) } as DecisionFilter;
    const display = project ?? (view === "home" ? (decision: Decision) => ({ ...decision, title: homeDecisionTitle(decision) }) : undefined);
    // Project the title before searching when the caller sees a redacted or rewritten title.
    if (display !== undefined && q !== undefined) {
      const fold = (value: string) => value.replace(/[A-Z]/g, (char) => char.toLowerCase());
      const term = fold(q);
      return ok(store.listDecisions(filter).map(display).filter(({ id, title }) =>
        fold(id).includes(term) || fold(title).includes(term)).slice(offset, offset + (limit ?? 20)));
    }
    const decisions = store.listDecisions({ ...filter, ...(q === undefined ? {} : { q }), limit, offset });
    return ok(display === undefined ? decisions : decisions.map(display));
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
      const entry = query.get("view") === "history"
        ? store.listDecisions({ ids: [id], history: true, limit: 1 })[0] : store.getDecision(id);
      if (entry == null) throw new PlatformNotFoundError(`decision ${id} not found`);
      if (entry.history !== undefined) entry.history.citingGoalIds = store.listGoalIdsCitingDecision(id);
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
    if (input.status === "approved" && store.getDecision(id)?.authority === "owner") {
      throw apiError(403, "Owner approval requires verified M4 confirmation");
    }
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
