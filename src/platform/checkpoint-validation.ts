import { PlatformForbiddenError, PlatformValidationError } from "./errors.ts";
import { isDelegatedWorkerThread, isValidUtcIsoMinuteTimestamp } from "./group-policy.ts";
import { checkpointKinds, type AddCheckpointInput, type JsonValue } from "./types.ts";

const asciiControls = /[\x00-\x1f\x7f]/;
const whitespaceOrControls = /[\x00-\x1f\x7f\s]/;
const invalidEtaReason = "ETA must be a valid UTC timestamp (YYYY-MM-DDTHH:MMZ)";
export const ownerLineRule = "Give one plain sentence of at most 15 words naming the product and what changed. Leave hashes, IDs, internal codes, and links in summary or evidence.";
const technicalReference = /https?:\/\/|[<>#`]|(?:^|[\s(])(?:--[\w-]+|[\w]+_[\w]+|[A-Z]{2,}-\d+|[\w-]+:\d+\b)|\b[0-9a-f]{7,}\b|\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/i;
const multiline = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const internalReferences = /\bBA\d+\s+M\d+\b|\bCoase\s+\d{4}\s+option\s+[A-Z]\b/i;

export function readableOwnerTitle(value: unknown): string | null {
  if (typeof value !== "string" || multiline.test(value)) return null;
  const text = value.trim();
  return text.length <= 150 && text.split(/\s+/u).length <= 15 && /\p{L}/u.test(text)
    && !technicalReference.test(text) && !internalReferences.test(text) ? text : null;
}

function validateOwnerLine(kind: AddCheckpointInput["kind"], value: unknown): string | null {
  if (kind !== "shipped" && value === undefined) return null;
  const text = readableOwnerTitle(value);
  if (text !== null && !/[.!?]\s+\S|[。！？]./u.test(text)) return text;
  throw new PlatformValidationError(
    `${kind} checkpoints require a readable ownerLine (CLI: --owner-line). ${ownerLineRule}`,
  );
}

export function readableCheckpointPrTitle(value: string | null): string | null {
  return value === null ? null : readableOwnerTitle(value.replace(/ +\(#[1-9]\d*\) *$/, ""));
}

export function canonicalMergeSha(value: unknown): string | null {
  return typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value) ? value.toLowerCase() : null;
}

export function checkpointEvidenceFields(evidence: JsonValue): Record<string, unknown> {
  return isPlainObject(evidence) ? evidence : {};
}

export function checkpointPr(evidence: Record<string, unknown>, refId: string | null, legacyEvidence: JsonValue) {
  const pattern = /^https:\/\/github\.com\/([a-z\d-]+\/(?!\.{1,2}\/)[\w.-]+)\/pull\/([1-9]\d*)\/?(?:[?#].*)?$/i;
  for (const value of [evidence.prUrl, evidence.pr, evidence.PR, evidence.url, refId, legacyEvidence]) {
    const match = typeof value === "string" ? pattern.exec(value) : null;
    if (match?.[1] && Number.isSafeInteger(Number(match[2]))) return { repository: match[1].toLowerCase(), number: Number(match[2]) };
  }
  if (typeof evidence.repository === "string" && /^[a-z\d-]+\/(?!\.{1,2}$)[\w.-]+$/i.test(evidence.repository)
      && typeof evidence.number === "number" && Number.isSafeInteger(evidence.number) && evidence.number > 0) {
    return { repository: evidence.repository.toLowerCase(), number: evidence.number };
  }
  return null;
}

export function validateCheckpointSenderIdentity(callerThread: unknown, callerEnvironment?: string): void {
  if (typeof callerThread !== "string" || !callerThread || callerThread !== callerThread.trim()
    || whitespaceOrControls.test(callerThread)) {
    throw new PlatformValidationError("callerThread must be a non-empty trimmed identifier without whitespace or control characters");
  }
  const slash = callerThread.indexOf("/");
  const thread = callerThread.slice(slash + 1);
  if (isDelegatedWorkerThread(thread) || isDelegatedWorkerThread(callerThread)) {
    throw new PlatformForbiddenError("delegated worker threads cannot write lane checkpoints");
  }
  if (slash < 0) return;
  const environment = callerThread.slice(0, slash);
  if (!environment || !thread) throw new PlatformValidationError("callerThread must include both environment and thread");
  const expectedEnvironment = callerEnvironment?.trim();
  if (expectedEnvironment && environment !== expectedEnvironment) {
    throw new PlatformForbiddenError("callerThread does not match the caller environment");
  }
}

export function hasWbMsgFooterLine(text: string): boolean {
  return /(?:^|[\r\n])[ \t]*-- WB_MSG\b/.test(text);
}

type SummaryEta = { status: "none" } | { status: "valid"; eta: string } | { status: "invalid"; reason: string };

export function extractCheckpointSummaryEta(summary: string): SummaryEta {
  const explicit = [...summary.matchAll(/\bETA[ \t]*:[ \t]*(?=(\S*))/gi)];
  if (explicit.length > 1) return { status: "invalid", reason: "summary must contain at most one ETA timestamp" };
  if (explicit.length === 1) {
    const eta = explicit[0]?.[1]?.replace(/[.,;!?]$/, "") ?? "";
    return isValidUtcIsoMinuteTimestamp(eta)
      ? { status: "valid", eta } : { status: "invalid", reason: invalidEtaReason };
  }
  return { status: "none" };
}

function validateReference(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || !value || whitespaceOrControls.test(value) || value.toLowerCase() === "none") {
    throw new PlatformValidationError(`${field} must be a non-empty reference without whitespace or control characters`);
  }
  const wbMsgPrefix = /^[0-9a-f]{8}:/i.exec(value);
  if (wbMsgPrefix && !/^[1-9][0-9]*$/.test(value.slice(wbMsgPrefix[0].length))) {
    throw new PlatformValidationError(`${field} must use a positive decimal WB_MSG ordinal`);
  }
}

export function validateCheckpointRefId(refId: unknown): string | null {
  if (refId === undefined) return null;
  if (typeof refId !== "string") throw new PlatformValidationError("refId must be a string");
  const ref = refId.trim();
  if (!ref) return null;
  if (asciiControls.test(refId) || hasWbMsgFooterLine(refId)) {
    throw new PlatformValidationError("refId must not contain control characters or a WB_MSG footer");
  }
  if (ref.length > 120) throw new PlatformValidationError("refId must be at most 120 characters");
  validateReference(ref, "refId");
  return ref;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function isCheckpointForRef(row: unknown, ref: string): boolean {
  if (!isPlainObject(row)) return false;
  const { id, laneId, laneSlug, laneName, kind, summary, ownerLine, refId, actorThread, createdAt } = row;
  // The API client and the store already decode evidence from JSON.
  return refId === ref && checkpointKinds.some((allowed) => allowed === kind)
    && (ownerLine === null || typeof ownerLine === "string") && Object.hasOwn(row, "evidence")
    && [id, laneId, laneSlug, laneName, summary, actorThread, createdAt].every((value) => typeof value === "string");
}

export function validateCheckpointEvidence(evidence: unknown): { encoded: string | null; eta: string | null } {
  if (evidence === undefined) return { encoded: null, eta: null };
  if (!isPlainObject(evidence)) throw new PlatformValidationError("evidence must be a JSON object");

  let eta: string | null = null;
  if (Object.hasOwn(evidence, "eta")) {
    if (typeof evidence.eta !== "string" || evidence.eta !== evidence.eta.trim() || !isValidUtcIsoMinuteTimestamp(evidence.eta)) {
      throw new PlatformValidationError(invalidEtaReason);
    }
    eta = evidence.eta;
  }
  for (const field of ["re", "wbMsgId"]) {
    if (Object.hasOwn(evidence, field)) validateReference(evidence[field], `evidence.${field}`);
  }
  if (Object.hasOwn(evidence, "sha256") && (typeof evidence.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(evidence.sha256))) {
    throw new PlatformValidationError("evidence.sha256 must contain 64 hexadecimal characters");
  }

  let encoded: string;
  try {
    encoded = JSON.stringify(evidence, function (this: Record<string, unknown>, key, value: unknown) {
      const original = this[key];
      if (value !== original || value === undefined || typeof value === "function" || typeof value === "symbol"
        || (typeof value === "number" && !Number.isFinite(value))) {
        throw new Error("invalid JSON value");
      }
      return value;
    });
  } catch {
    throw new PlatformValidationError("evidence must be JSON");
  }
  if (Buffer.byteLength(encoded, "utf8") > 16_384) {
    throw new PlatformValidationError("evidence must be at most 16384 UTF-8 bytes");
  }
  return { encoded, eta };
}

/**
 * Matches the AWB ETA format (YYYY-MM-DDTHH:MMZ). Supply one explicit summary ETA:
 * marker and/or evidence.eta for ETA checkpoints. Both must agree when supplied.
 */
export function validateCheckpointWriteInput(
  callerThread: unknown, { kind, summary, ownerLine, refId, evidence }: AddCheckpointInput, callerEnvironment?: string,
) {
  validateCheckpointSenderIdentity(callerThread, callerEnvironment);
  if (!checkpointKinds.includes(kind)) throw new PlatformValidationError(`kind must be one of ${checkpointKinds.join(", ")}`);
  const readableOwnerLine = validateOwnerLine(kind, ownerLine);
  if (typeof summary !== "string" || !summary.trim()) throw new PlatformValidationError("summary must be a non-empty string");
  const trimmedSummary = summary.trim();
  if (trimmedSummary.length > 1000) throw new PlatformValidationError("summary must be at most 1000 characters");
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(summary) || hasWbMsgFooterLine(trimmedSummary)) {
    throw new PlatformValidationError("summary must not contain disallowed control characters or a WB_MSG footer");
  }
  const summaryEta = extractCheckpointSummaryEta(trimmedSummary);
  if (summaryEta.status === "invalid") throw new PlatformValidationError(summaryEta.reason);
  const ref = validateCheckpointRefId(refId);
  const { encoded, eta } = validateCheckpointEvidence(evidence);
  if (eta !== null && summaryEta.status === "valid" && summaryEta.eta !== eta) {
    throw new PlatformValidationError("summary ETA and evidence.eta must match");
  }
  if (kind === "eta" && eta === null && summaryEta.status !== "valid") {
    throw new PlatformValidationError("eta checkpoints require a valid UTC timestamp in evidence.eta or summary (YYYY-MM-DDTHH:MMZ)");
  }
  return { kind, summary: trimmedSummary, ownerLine: readableOwnerLine, refId: ref, evidenceJson: encoded };
}
