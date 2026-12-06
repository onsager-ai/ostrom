import { constants } from "node:fs";
import { open } from "node:fs/promises";

import { adoptionCaptureTime, isAdoptionDay } from "./adoption.ts";

const maxAuditBytes = 256 * 1024;

export type DatedQualityAuditMetric = {
  label: string;
  value: string;
  detail?: string;
};
export type DatedQualityAuditRow = {
  label: string;
  value: string;
  note?: string;
};
export type DatedQualityAudit = {
  id: string;
  title: string;
  asOf: string;
  windowLabel: string;
  summary: string;
  metrics: DatedQualityAuditMetric[];
  breakdown: DatedQualityAuditRow[];
  notes: string[];
};

export function parseQualityAuditAsOf(asOf: string): string | null {
  const value = asOf.trim();
  if (isAdoptionDay(value as unknown)) return new Date(value).toISOString();
  const timestamp = value.replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d(?::\d\d)?) UTC$/, "$1T$2Z");
  try {
    return adoptionCaptureTime(timestamp);
  } catch {
    return null;
  }
}

function fields(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

function validEntries<T>(entries: unknown[], parse: (entry: unknown) => T | undefined, limit: number): T[] {
  const result: T[] = [];
  for (const entry of entries) {
    const item = parse(entry);
    if (item === undefined) continue;
    result.push(item);
    if (result.length === limit) break;
  }
  return result;
}

function metric(entry: unknown): DatedQualityAuditMetric | undefined {
  const input = fields(entry);
  const label = text(input?.["label"]);
  const value = text(input?.["value"]);
  const detail = text(input?.["detail"]);
  if (!label || !value) return undefined;
  return detail ? { label, value, detail } : { label, value };
}

function row(entry: unknown): DatedQualityAuditRow | undefined {
  const input = fields(entry);
  const label = text(input?.["label"]);
  const value = text(input?.["value"]);
  const note = text(input?.["note"]);
  if (!label || !value) return undefined;
  return note ? { label, value, note } : { label, value };
}

function audit(entry: unknown): DatedQualityAudit | undefined {
  const input = fields(entry);
  const id = text(input?.["id"]);
  const title = text(input?.["title"]);
  const asOf = text(input?.["asOf"]);
  const windowLabel = text(input?.["windowLabel"]);
  const summary = text(input?.["summary"]);
  const metrics = input?.["metrics"];
  const breakdown = input?.["breakdown"];
  const notes = input?.["notes"];
  if (!id || !title || !asOf || !windowLabel || !summary
    || !Array.isArray(metrics) || !Array.isArray(breakdown) || !Array.isArray(notes)) return undefined;
  return {
    id, title, asOf, windowLabel, summary,
    metrics: validEntries(metrics, metric, 8),
    breakdown: validEntries(breakdown, row, 32),
    notes: validEntries(notes, text, 8),
  };
}

export type QualityAuditObservation = { status: "observed" | "unconfigured"; audits: DatedQualityAudit[] }
  | { status: "unavailable"; audits: DatedQualityAudit[]; error: string };

export function qualityAuditsReader(env: NodeJS.ProcessEnv = process.env): () => Promise<QualityAuditObservation> {
  const path = env["OSTROM_QUALITY_AUDITS_PATH"]?.trim();
  if (!path) return async () => ({ status: "unconfigured", audits: [] });
  let cached: { contents: string; audits: DatedQualityAudit[] } | undefined;

  return async () => {
    try {
      const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        const { size } = info;
        if (!info.isFile()) throw new Error("expected a regular file");
        if (size > maxAuditBytes) throw new Error("file exceeds size limit");
        // Read at most one byte past the stat size to detect growth while reading.
        const buffer = Buffer.alloc(size + 1);
        let offset = 0;
        while (offset < buffer.length) {
          const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        if (offset !== size) throw new Error("file changed during read");
        const contents = buffer.toString("utf8", 0, size);
        if (cached?.contents === contents) return { status: "observed", audits: cached.audits };
        const parsed: unknown = JSON.parse(contents);
        if (!Array.isArray(parsed)) throw new Error("expected an array");
        const audits = validEntries(parsed, audit, 10);
        cached = { contents, audits };
        return { status: "observed", audits };
      } finally {
        await file.close();
      }
    } catch (error) {
      cached = undefined;
      const reason = error instanceof SyntaxError ? "invalid JSON"
        : error instanceof Error && "code" in error ? String(error.code)
        : error instanceof Error ? error.message : "read failed";
      return { status: "unavailable", audits: [], error: `Quality audits file unavailable: ${reason}` };
    }
  };
}
