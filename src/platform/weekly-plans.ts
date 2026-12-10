import { PlatformValidationError } from "./errors.ts";

export const weeklyPlansPath = "/v1/plans";
export const weeklyPlanItemPath = `${weeklyPlansPath}/:id`;
export const weeklyPlanPageLimit = 200;
export const weeklyPlanSchemaVersion = 1;

function fields(value: unknown, allowed: readonly string[], field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new PlatformValidationError(`${field} must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new PlatformValidationError(`unknown ${field} field: ${key}`);
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string, max = 512): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > max) {
    throw new PlatformValidationError(`${field} must contain 1–${max} characters of text`);
  }
  return value;
}

function numeric(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new PlatformValidationError(`${field} must be a finite number`);
  }
  return value === 0 ? 0 : value;
}

function date(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)
    || new Date(value).toJSON()?.slice(0, 10) !== value) {
    throw new PlatformValidationError(`${field} must be a valid YYYY-MM-DD date`);
  }
  return value;
}

export function weeklyPlanWeek(value: unknown): string {
  const week = date(value, "weekStart");
  if (new Date(week).getUTCDay() !== 1) throw new PlatformValidationError("weekStart must be a Monday in UTC");
  return week;
}

function identifier(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
    throw new PlatformValidationError(`invalid ${field}`);
  }
  return value;
}

function keyResult(value: unknown, normalizeTimestamp: (value: unknown, field: string) => string) {
  const kr = fields(value, ["id", "title", "metricName", "metricUnit", "target", "comparison",
    "evidenceCheckDate", "evidence", "goalId", "checkpointId", "declaredCurrent"], "key result");
  const { comparison } = kr;
  if (comparison !== ">=" && comparison !== "<=" && comparison !== "=" && comparison !== ">" && comparison !== "<") {
    throw new PlatformValidationError("comparison must be >=, <=, =, >, or <");
  }
  const checkpointId = kr.checkpointId == null ? null : identifier(kr.checkpointId, "checkpointId");
  let declaredCurrent: { value: number; observedAt: string; source: string | null } | null = null;
  if (kr.declaredCurrent != null) {
    const current = fields(kr.declaredCurrent, ["value", "observedAt", "source"], "declaredCurrent");
    const source = current.source == null ? null : text(current.source, "declaredCurrent.source");
    if (source === null && checkpointId === null) {
      throw new PlatformValidationError("declaredCurrent requires a source or checkpointId");
    }
    declaredCurrent = { value: numeric(current.value, "declaredCurrent.value"),
      observedAt: normalizeTimestamp(current.observedAt, "declaredCurrent.observedAt"), source };
  }
  // Field order here and in the revision envelope defines the version 1 digest bytes.
  return {
    id: identifier(kr.id, "key result ID"), title: text(kr.title, "title", 160),
    metricName: text(kr.metricName, "metricName", 160), metricUnit: text(kr.metricUnit, "metricUnit", 80),
    target: numeric(kr.target, "target"), comparison,
    evidenceCheckDate: kr.evidenceCheckDate == null ? null : date(kr.evidenceCheckDate, "evidenceCheckDate"),
    evidence: text(kr.evidence, "evidence"),
    goalId: kr.goalId == null ? null : identifier(kr.goalId, "goalId"),
    checkpointId, declaredCurrent,
  };
}

export function readWeeklyPlanDraft(value: unknown, normalizeTimestamp: (value: unknown, field: string) => string) {
  const input = fields(value, ["lane", "weekStart", "expectedRevisionId", "author", "requestId", "changeReason",
    "objective", "scopeRefs", "keyResults"], "draft");
  const { scopeRefs = [], keyResults } = input;
  if (!Array.isArray(scopeRefs) || scopeRefs.length > 16) {
    throw new PlatformValidationError("scopeRefs must be an array of at most 16 references");
  }
  if (!Array.isArray(keyResults) || keyResults.length < 1 || keyResults.length > 32) {
    throw new PlatformValidationError("keyResults must be an array of 1–32 key results");
  }
  const results = keyResults.map((kr) => keyResult(kr, normalizeTimestamp));
  if (new Set(results.map(({ id }) => id)).size !== results.length) {
    throw new PlatformValidationError("key result IDs must be unique within a revision");
  }
  return {
    lane: identifier(input.lane, "lane slug"), weekStart: weeklyPlanWeek(input.weekStart),
    expectedRevisionId: input.expectedRevisionId === null ? null : identifier(input.expectedRevisionId, "expectedRevisionId"),
    author: text(input.author, "author", 160), requestId: identifier(input.requestId, "requestId"),
    changeReason: text(input.changeReason, "changeReason"),
    objective: text(input.objective, "objective"),
    scopeRefs: scopeRefs.map((ref) => text(ref, "scope reference")), keyResults: results,
  };
}

type Draft = ReturnType<typeof readWeeklyPlanDraft>;
export type WeeklyPlanContent = {
  schemaVersion: typeof weeklyPlanSchemaVersion;
  planId: string;
  revisionId: string;
  laneId: string;
  weekStart: string;
  predecessorId: string | null;
  objective: Draft["objective"];
  scopeRefs: Draft["scopeRefs"];
  keyResults: Draft["keyResults"];
};

export function weeklyPlanCanonical(draft: Draft, planId: string, revisionId: string, laneId: string): string {
  const content: WeeklyPlanContent = {
    schemaVersion: weeklyPlanSchemaVersion, planId, revisionId, laneId, weekStart: draft.weekStart,
    predecessorId: draft.expectedRevisionId,
    objective: draft.objective, scopeRefs: draft.scopeRefs, keyResults: draft.keyResults,
  };
  return JSON.stringify(content);
}

export type WeeklyPlanRevisionRow = {
  revisionId: string; schemaVersion: number; digest: string; canonical: string;
  author: string; requestId: string; changeReason: string; createdAt: string;
};

export type WeeklyPlanHead = {
  planId: string; laneId: string; lane: string; weekStart: string;
  revisionId: string; schemaVersion: number; digest: string;
};

export const weeklyPlanHeadQuery = `SELECT p.id AS planId, p.lane_id AS laneId, l.slug AS lane,
  p.week_start AS weekStart, r.id AS revisionId, r.schema_version AS schemaVersion, r.digest
  FROM weekly_plan p JOIN lane l ON l.id = p.lane_id
  JOIN weekly_plan_revision r ON r.sequence = (
    SELECT sequence FROM weekly_plan_revision WHERE plan_id = p.id ORDER BY sequence DESC LIMIT 1
  )`;

export function weeklyPlanSummary(row: WeeklyPlanHead) {
  const { planId, laneId, lane, weekStart, revisionId, schemaVersion, digest } = row;
  return { planId, laneId, lane, weekStart, state: "pending" as const, approvedRevision: null,
    proposedRevision: { revisionId, schemaVersion, digest } };
}

export const weeklyPlanRevisionColumns = `id AS revisionId, schema_version AS schemaVersion,
  digest, canonical_json AS canonical, author, request_id AS requestId, change_reason AS changeReason, created_at AS createdAt`;

export function weeklyPlanRevision(row: WeeklyPlanRevisionRow) {
  const { canonical, revisionId, schemaVersion, digest, author, requestId, changeReason, createdAt } = row;
  const content = JSON.parse(canonical) as WeeklyPlanContent;
  return {
    revisionId, schemaVersion, digest, content,
    draft: { author, attribution: "asserted" as const, requestId, changeReason, createdAt },
    measurementStatus: "unknown" as const,
  };
}
