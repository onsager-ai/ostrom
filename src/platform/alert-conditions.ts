import { sha256Hex } from "./connector-protocol.ts";
import { PlatformValidationError } from "./errors.ts";
import { canonicalJson } from "./external-inbox-protocol.ts";

type AlertFields = Readonly<Record<string, string>>;

// Internal input for a trusted source adapter. Pass one alert at a time with its full labels.
// The source is a stable configured identity. Group keys and local fetch times are irrelevant.
export type AlertConditionObservation = {
  source: string;
  labels: AlertFields;
  startsAt: string;
} & (
  // Supply observedAt only when the source provides a timestamp for this observation.
  { status: "firing"; observedAt?: string; annotations?: AlertFields }
  | { status: "resolved"; resolvedAt: string }
);

export type AlertCondition = {
  startsAt: string;
  count: number;
  lastSeen: string | null;
  resolvedAt: string | null;
  annotations: AlertFields | null;
};

export function alertConditionKey(labels: AlertFields): string {
  if (Object.keys(labels).length === 0) throw new PlatformValidationError("alert labels are required");
  return sha256Hex(canonicalJson(labels));
}

export function alertEvidenceTime(value: string): string {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (match) {
    const [, second, fraction = "", zone] = match;
    const local = new Date(`${second}Z`);
    const utc = new Date(`${second}${zone}`);
    if (Number.isFinite(local.valueOf()) && Number.isFinite(utc.valueOf())
      && local.toISOString().slice(0, 19) === second) {
      const wholeSecond = utc.toISOString().slice(0, -5);
      // Keep source precision and make UTC times comparable as text.
      if (wholeSecond.length === 19) return `${wholeSecond}.${fraction.padEnd(9, "0")}Z`;
    }
  }
  throw new PlatformValidationError("alert evidence requires an RFC 3339 timestamp");
}
