// AWB v1 uses literal separators and a fixed field order.
const dispatchFields = "attempt_id=([0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})" +
  " · job_kind=([a-z][a-z0-9_-]{0,63}) · tier=([a-z][a-z0-9_-]{0,63}) · attempt_n=([1-9][0-9]*)";
const reviews = "verdict=(pass|fail|blocked) · head_sha=([0-9a-f]{40})";
const shortReview = "(pass|fail|blocked) head=([0-9a-f]{40})";
const dispatchLine = new RegExp(`^Pilot-Dispatch: schema=awb-dispatch/v1 · ${dispatchFields}$`);
const handbackLine = new RegExp(`^Pilot-Handback: schema=awb-handback/v1 · ${dispatchFields}` +
  " · attempt_outcome=(accepted|failed|early_stop|blocked)" +
  " · failure_reason=(review_finding|ci_fail|missed_requirement|early_stop|quota_or_route|null)" +
  " · verdict=(pass|fail|blocked|null) · head_sha=([0-9a-f]{40}|null)$");
const reviewLine = new RegExp(`^Review-Verdict: (?:${reviews}|${shortReview})$`);

export type ReviewVerdict = "pass" | "fail" | "blocked";
export type AttemptOutcome = "accepted" | "failed" | "early_stop" | "blocked";
export type FailureReason = "review_finding" | "ci_fail" | "missed_requirement" | "early_stop" | "quota_or_route";
export interface DispatchFields { attemptId: string; jobKind: string; tier: string; attemptN: number; }
export interface ReviewFields { verdict: ReviewVerdict; headSha: string; }
export interface HandbackFields extends DispatchFields {
  outcome: AttemptOutcome;
  failureReason: FailureReason | null;
  verdict: ReviewVerdict | null;
  headSha: string | null;
}

type Kind = "dispatch" | "handback" | "review";
export type PilotRecord = { kind: "dispatch"; fields: DispatchFields } |
  { kind: "handback"; fields: HandbackFields } |
  { kind: "review"; fields: ReviewFields } |
  { kind: Kind | "multiple"; invalid: "malformed" | "unsupported_schema" };

const prefixes = [["Pilot-Dispatch:", "dispatch"], ["Pilot-Handback:", "handback"], ["Review-Verdict:", "review"]] as const;
const prefixKind = (line: string) => prefixes.find(([prefix]) => line.startsWith(prefix))?.[1];
const prStatusLine = /^PR https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/[1-9][0-9]*, head [0-9a-f]{40}, checks and reviews \S.*$/;
const workbenchFooter = /^-- WB_MSG(?:[ \t]|$)/;

function plainLines(text: string): (string | null)[] {
  const lines = text.split(/\r?\n/);
  let fence: string | undefined;
  let quote = false;
  let inlineUntil = -1;
  return lines.map((line, index) => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    const delimiterRun = marker?.[1];
    if (fence !== undefined) {
      if (delimiterRun !== undefined && delimiterRun[0] === fence[0] &&
          delimiterRun.length >= fence.length && marker?.[2]?.trim() === "") fence = undefined;
      return null;
    }
    if (!line.trim()) {
      quote = false;
      return line;
    }
    if (/^ {0,3}>/.test(line)) {
      quote = true;
      return null;
    }
    if (delimiterRun !== undefined && (delimiterRun[0] === "~" || !marker?.[2]?.includes("`"))) {
      fence = delimiterRun;
      quote = false;
      return null;
    }
    if (quote || /^ {4}|^\t/.test(line) || index <= inlineUntil) return null;
    // A backtick span can cross a line break inside the same paragraph.
    if (line.includes("`")) {
      for (const opening of line.matchAll(/(?<![\\`])`+/g)) {
        const delimiter = opening[0];
        const closes = (candidate: string) => [...candidate.matchAll(/`+/g)].some((match) => match[0] === delimiter);
        if (closes(line.slice(opening.index + delimiter.length))) break;
        for (let next = index + 1; next < lines.length; next++) {
          const following = lines[next]!;
          if (!following.trim() || /^ {0,3}(?:>|~{3,}|`{3,}\S)/.test(following)) break;
          if (closes(following)) {
            inlineUntil = next;
            break;
          }
        }
        if (inlineUntil > index) break;
      }
    }
    return line;
  });
}

/** Recognizes plain tag prefixes for messages that cannot supply pilot evidence. */
export function pilotRecordKind(text: string): PilotRecord["kind"] | undefined {
  const kinds = plainLines(text).flatMap((line) => (line === null ? undefined : prefixKind(line)) ?? []);
  return kinds.length > 1 ? "multiple" : kinds[0];
}

function hasOnlyOutcomeFooters(lines: (string | null)[], outcomeIndex: number): boolean {
  return lines.slice(outcomeIndex + 1).every((line) =>
    line !== null && (line.trim() === "" || prStatusLine.test(line.trimEnd()) || workbenchFooter.test(line)));
}

export function parsePilotRecord(text: string, expectedKind?: Kind): PilotRecord | null {
  const lines = plainLines(text);
  const records = lines.flatMap((line, index) => {
    const kind = line === null ? undefined : prefixKind(line);
    return line !== null && kind !== undefined && (expectedKind === undefined || kind === expectedKind)
      ? [{ line: line.trimEnd(), index, kind }] : [];
  });
  if (records.length === 0) return null;
  if (records.length > 1) return { kind: "multiple", invalid: "malformed" };
  const { line, index, kind } = records[0]!;
  const invalid = { kind, invalid: "malformed" } as const;
  const outcomeIndex = lines.findLastIndex((line) => line?.startsWith("Outcome:") === true);
  const aboveOutcome = index === outcomeIndex - 1 && hasOnlyOutcomeFooters(lines, outcomeIndex);
  if (kind === "review") {
    const match = reviewLine.exec(line);
    return match !== null && (outcomeIndex === -1 || aboveOutcome)
      ? { kind, fields: { verdict: (match[1] ?? match[3]) as ReviewVerdict, headSha: match[2] ?? match[4]! } }
      : invalid;
  }
  const match = (kind === "dispatch" ? dispatchLine : handbackLine).exec(line);
  if (match === null) {
    const schema = /: schema=(\S+)/.exec(line)?.[1];
    const expected = kind === "dispatch" ? "awb-dispatch/v1" : "awb-handback/v1";
    return schema !== undefined && schema !== expected ? { kind, invalid: "unsupported_schema" } : invalid;
  }
  const attemptN = Number(match[4]);
  if (!Number.isSafeInteger(attemptN)) return invalid;
  const fields = { attemptId: match[1]!, jobKind: match[2]!, tier: match[3]!, attemptN };
  if (kind === "dispatch") return { kind, fields };
  if (outcomeIndex !== -1 && !aboveOutcome) return invalid;
  return { kind, fields: {
    ...fields, outcome: match[5] as AttemptOutcome, failureReason: match[6] === "null" ? null : match[6] as FailureReason,
    verdict: match[7] === "null" ? null : match[7] as ReviewVerdict, headSha: match[8] === "null" ? null : match[8]!,
  } };
}

/** Parses the handback block emitted by one manager turn. */
export function parsePilotHandbacks(text: string): PilotRecord[] | null {
  const lines = plainLines(text);
  const records = lines.flatMap((line, index) => line?.startsWith("Pilot-Handback:") ? [{ line, index }] : []);
  if (records.length === 0) return null;
  const malformed: PilotRecord = { kind: "handback", invalid: "malformed" };
  const attemptIds = new Set<string>();
  for (const { line } of records) {
    const attemptId = /attempt_id=([^ ·]+)/.exec(line)?.[1]?.toLowerCase();
    if (attemptId === undefined) continue;
    if (attemptIds.has(attemptId)) return [malformed];
    attemptIds.add(attemptId);
  }
  const outcomeIndex = lines.findLastIndex((line) => line?.startsWith("Outcome:") === true);
  if (outcomeIndex !== -1 && (!hasOnlyOutcomeFooters(lines, outcomeIndex) ||
      records.some(({ index }, i) => index !== outcomeIndex - records.length + i))) return [malformed];
  return records.map(({ line }) => {
    const parsed = parsePilotRecord(line, "handback");
    return parsed ?? malformed;
  });
}
