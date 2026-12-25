// The embedding service authenticates
// principals and supplies authorized observations. AWB evaluates the rule.
import type { DatabaseSync } from "node:sqlite";
import { PlatformConflictError, PlatformForbiddenError, PlatformValidationError } from "./errors.ts";
import { isValidUtcIsoTimestamp } from "./group-policy.ts";

export type DutyPrincipal =
  | { scope: string; actor: string; role: "editor" | "approver" | "reader" }
  | { scope: string; actor: string; role: "target"; target: string };

// A live lookup by the embedding host, independent of activity telemetry.
export type DutyGrant = {
  actor: string; scope: string; validFrom: string; expiresAt: string; revoked: boolean;
} & ({ role: "reader" | "editor" | "approver"; email: string } |
  { role: "coordinator"; target: string; binding: string });

export function permitsDutyUse(grant: DutyGrant | null, actor: DutyPrincipal, email: string | undefined,
  binding: string | null, now: number): boolean {
  if (!grant || grant.revoked !== false || grant.actor !== actor.actor || grant.scope !== actor.scope ||
      !isValidUtcIsoTimestamp(grant.validFrom) || !isValidUtcIsoTimestamp(grant.expiresAt) ||
      !(Date.parse(grant.validFrom) <= now && now < Date.parse(grant.expiresAt))) return false;
  return actor.role === "target"
    ? grant.role === "coordinator" && grant.target === actor.target && !!binding && grant.binding === binding
    : grant.role !== "coordinator" && grant.role === actor.role && !!email && grant.email === email;
}

export interface ObjectiveFact {
  id: string;
  open: boolean;
  held?: boolean;
  dueAt?: string;
  assignmentCurrent?: boolean;
}

export interface DutyContext {
  // A stable binding, not a thread, host or key. Ambiguous bindings are unresolved.
  coordinators: readonly string[];
  objectives: readonly ObjectiveFact[];
  targets: readonly { id: string; online: boolean }[];
}

export function observations(context: DutyContext, at: string) {
  const binding = coordinator(context);
  return context.objectives.map(item => ({
    id: item.id, resource: "objectives",
    facts: { open: item.open, ...(isValidUtcIsoTimestamp(item.dueAt)
      ? { overdue: Date.parse(item.dueAt!) < Date.parse(at) } : {}) },
    // AWB requires a boolean hold flag. Incomplete observations must stay
    // unknown, even if their other conditions would match.
    held: item.held !== false, current: binding !== null && item.assignmentCurrent === true &&
      typeof item.held === "boolean" && typeof item.open === "boolean",
  }));
}

function coordinator(context: DutyContext) {
  return context.coordinators.length === 1 && context.coordinators[0]?.trim() ? context.coordinators[0] : null;
}

export function dutyAgents(enabled: boolean) {
  return { coordinator: { rules: enabled ? {
    "late-work": { resource: "objectives", when: ["open", "overdue"], warn: "Check what is blocking delivery." },
  } : {} } };
}

export type DutyOutcome = { id: string; outcome: "matched" | "held" | "clear" | "unknown" };
export type DutyEvaluator = (agents: ReturnType<typeof dutyAgents>, items: ReturnType<typeof observations>) => DutyOutcome[];

interface Revision {
  revision: number;
  base: number;
  restoreFrom: number | null;
  effectiveAt: string;
  enabled: boolean;
  agents: ReturnType<typeof dutyAgents>;
  targets: string[];
  binding: string | null;
  editor: string;
  createdAt: string;
  approvedBy: string | null;
  approvedAt: string | null;
  publishedBy: string | null;
  publishedAt: string | null;
}

function bad(message: string): never { throw new PlatformValidationError(message); }
function conflict(message: string): never { throw new PlatformConflictError(message); }
function denied(): never { throw new PlatformForbiddenError("Outside authorized duty scope"); }

function fields(body: unknown, keys: string[]): asserts body is Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).length !== keys.length || keys.some(k => !Object.hasOwn(body, k))) bad("Unexpected fields");
}

function timestamp(value: unknown) {
  if (typeof value !== "string" || !isValidUtcIsoTimestamp(value)) bad("Expected a UTC timestamp");
  return value.trim();
}

function effectiveAt(row: Revision) {
  return row.publishedAt ? Math.max(Date.parse(row.publishedAt), Date.parse(row.effectiveAt)) : Infinity;
}

export function managedDuties(db: DatabaseSync, scope: string, context: () => DutyContext,
  evaluate: DutyEvaluator, clock: () => Date = () => new Date()) {
  // A dedicated journal, separate from the platform database.
  db.exec(`CREATE TABLE IF NOT EXISTS duty_revision (
    scope TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY(scope,revision)) STRICT;
    CREATE TABLE IF NOT EXISTS duty_receipt (
    scope TEXT NOT NULL, target TEXT NOT NULL, revision INTEGER NOT NULL, applied_at TEXT NOT NULL,
    PRIMARY KEY(scope,target,revision)) STRICT;`);

  function checkRole(actor: DutyPrincipal, action: string) {
    if (!scope || actor.scope !== scope || !actor.actor.trim()) denied();
    // Reject requests outside the authenticated role before inspecting input
    // or looking up the proposed revision.
    const roles = {
      target: ["pull", "context", "receipt"], reader: ["status", "preview"],
      editor: ["status", "preview", "draft", "rollback"],
      approver: ["status", "preview", "approve", "publish"],
    };
    if (!Object.hasOwn(roles, actor.role) || !roles[actor.role].includes(action)) denied();
  }

  function execute(actor: DutyPrincipal, action: string, current: DutyContext, input: unknown = {}) {
    const now = clock().toISOString().replace(".000Z", "Z");
    const binding = coordinator(current);
    const targets = current.targets.map(t => t.id).sort();
    if (!targets.length || targets.some((id, i) => !id.trim() || id === targets[i - 1])) {
      conflict("Expected unique enrolled targets");
    }
    const history = db.prepare("SELECT body FROM duty_revision WHERE scope=? ORDER BY revision DESC")
      .all(scope).map(row => JSON.parse(String(row.body)) as Revision);
    const published = history.filter(r => r.publishedAt !== null);
    const head = published[0]?.revision ?? 0;
    const intended = published.find(r => effectiveAt(r) <= Date.parse(now));
    const valid = (r: Revision) => !!binding && r.binding === binding && !!r.agents &&
      r.targets?.length === targets.length && targets.every((id, i) => r.targets[i] === id);
    const save = (r: Revision) => {
      db.prepare(`INSERT INTO duty_revision(scope,revision,body) VALUES(?,?,?)
        ON CONFLICT(scope,revision) DO UPDATE SET body=excluded.body`).run(scope, r.revision, JSON.stringify(r));
      return r;
    };
    if (actor.role === "target") {
      const target = actor.target;
      if (!current.targets.some(t => t.id === target)) denied();
      if (action === "pull" || action === "context") {
        fields(input, []);
        if (!intended || !valid(intended)) conflict("No applicable publication");
        const { revision, base, publishedAt, effectiveAt: start } = intended;
        const publication = { scope, revision, base, publishedAt, effectiveAt: start, agents: intended.agents };
        if (action === "pull") return publication;
        // The first live advisory is for one recipient only. A shared
        // publication does not authorize sharing observations among targets.
        if (targets.length !== 1) denied();
        return { scope, role: "coordinator", sources: { objectives: ["open", "overdue"] },
          publication, observations: observations(current, now), now };
      }
      fields(input, ["scope", "revision", "appliedAt", "result"]);
      if (input.scope !== scope) denied();
      const row = published.find(r => r.revision === input.revision);
      const appliedAt = new Date(timestamp(input.appliedAt)).toISOString().replace(".000Z", "Z");
      // A target may finish loading a previously downloaded revision after
      // its successor takes effect. Record that fact without making it current.
      if (!row || !row.targets?.includes(target) || input.result !== "applied" || Date.parse(appliedAt) > Date.parse(now) ||
          Date.parse(appliedAt) < effectiveAt(row) ||
          published.some(newer => newer.revision > row.revision && effectiveAt(newer) <= effectiveAt(row))) {
        conflict("Revision was never effective by the reported application time");
      }
      const previous = db.prepare("SELECT applied_at FROM duty_receipt WHERE scope=? AND target=? AND revision=?")
        .get(scope, target, row.revision);
      if (previous && Date.parse(String(previous.applied_at)) !== Date.parse(appliedAt)) conflict("Conflicting adoption receipt");
      if (!previous) db.prepare("INSERT INTO duty_receipt VALUES(?,?,?,?)").run(scope, target, row.revision, appliedAt);
      return { target, revision: row.revision, appliedAt, result: "applied" };
    }
    if (action === "status") {
      fields(input, []);
      const targets = current.targets.map(({ id, online }) => {
        const receipts = db.prepare(`SELECT revision,applied_at AS appliedAt FROM duty_receipt
          WHERE scope=? AND target=? ORDER BY julianday(applied_at) DESC, revision DESC`).all(scope, id);
        const receipt = receipts[0];
        return { id, online, receipts, applied: receipt?.revision ?? null, appliedAt: receipt?.appliedAt ?? null,
          stale: !online || !intended || !valid(intended) || receipt?.revision !== intended.revision };
      });
      return { scope, head, intended: intended?.revision ?? null, intendedValid: !!intended && valid(intended),
        binding, history, targets, now };
    }
    if (action === "draft" || action === "rollback") {
      fields(input, ["base", "effectiveAt", action === "draft" ? "enabled" : "restoreFrom"]);
      if (input.base !== head) conflict("Reload the latest publication");
      const prior = action === "rollback" ? published.find(r => r.revision === input.restoreFrom) : undefined;
      if (action === "rollback" && !prior) bad("Expected a published source revision");
      if (prior && !prior.agents) conflict("Source revision has no stored policy");
      const enabled = prior ? prior.enabled : input.enabled;
      if (typeof enabled !== "boolean") bad("Expected a duty selection");
      return save({ revision: (history[0]?.revision ?? 0) + 1, base: head, restoreFrom: prior?.revision ?? null,
        effectiveAt: timestamp(input.effectiveAt), enabled, binding, targets, agents: prior ? prior.agents : dutyAgents(enabled),
        editor: actor.actor, createdAt: now,
        approvedBy: null, approvedAt: null, publishedBy: null, publishedAt: null });
    }
    fields(input, ["revision"]);
    const row = history.find(r => r.revision === input.revision);
    if (!row) bad("Unknown duty revision");
    if (action === "approve" || action === "publish") {
      if (!valid(row) || row.base !== head || row.publishedAt) conflict("Binding or base changed. Preview a new revision.");
    }
    if (action === "preview" || action === "approve" || action === "publish") {
      const facts = observations(current, now);
      if (!valid(row)) for (const item of facts) item.current = false;
      if (!row.agents) conflict("Missing policy. Create a new draft.");
      const outcomes = evaluate(structuredClone(row.agents), facts);
      const count = (value: DutyOutcome["outcome"]) => outcomes.filter(o => o.outcome === value).length;
      if (action === "preview") return { revision: row.revision, binding, validBinding: valid(row), outcomes,
        coverage: { matched: count("matched"), held: count("held"), clear: count("clear"), unknown: count("unknown") },
        advisory: [...new Set(outcomes.filter(o => o.outcome === "matched").map(o => o.id))],
        permissionChanges: [], ownershipChanges: [] };
    }
    if (action === "approve") {
      if (row.approvedAt) conflict("Already approved");
      return save({ ...row, approvedAt: now, approvedBy: actor.actor });
    }
    if (action === "publish") {
      if (!row.approvedAt) conflict("Approval required");
      return save({ ...row, publishedAt: now, publishedBy: actor.actor });
    }
    denied();
  }

  return (actor: DutyPrincipal, action: string, input?: unknown, authorized?: (binding: string | null) => boolean) => {
    checkRole(actor, action);
    db.exec(["status", "preview", "pull", "context"].includes(action) ? "BEGIN" : "BEGIN IMMEDIATE");
    try {
      const current = context();
      const binding = coordinator(current);
      // Parsing an HTTP body and waiting for the journal lock can outlive
      // admission. Recheck after evaluation too, before exposing or committing.
      if (authorized && !authorized(binding)) denied();
      const result = execute(actor, action, current, input);
      if (authorized && !authorized(binding)) denied();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
}
