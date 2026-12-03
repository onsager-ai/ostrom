import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { OwnerInteractionCounts, OwnerInteractionDay, OwnerInteractionHourRow, OwnerInteractionRollupInput } from "./types.ts";
import { readPilotAttempts } from "./pilot-attempts.ts";
import type { PilotAttemptReport } from "./types.ts";

export function defaultNativeT3DbPath(env: NodeJS.ProcessEnv = process.env): string {
  return env["OSTROM_T3_STATE_DB"] || join(env["T3_HOME"] || join(homedir(), ".t3"), "userdata", "statev2.sqlite");
}

const messages = "orchestration_v2_projection_messages";
const requests = "orchestration_v2_projection_runtime_requests";
const items = "orchestration_v2_projection_turn_items";
const aggregates = [
  ["typedMessages", messages, "created_at", `role = 'user'
    AND json_extract(payload_json, '$.createdBy') = 'user'
    AND json_extract(payload_json, '$.creationSource') IN ('web', 'mobile', 'desktop')
    AND json_type(payload_json, '$.notification') IS NULL`],
  ["cardAnswers", requests, "resolved_at", `kind = 'user_input' AND status = 'resolved'
    AND json_type(payload_json, '$.answers') = 'object'`],
  ["cardPrompts", requests, "created_at", "kind IN ('user_input', 'command', 'file-read', 'file-change')"],
  ["secretPrompts", items, "json_extract(payload_json, '$.startedAt')", "type = 'secret_request'"],
  ["secretSaved", items, "json_extract(payload_json, '$.completedAt')", `type = 'secret_request'
    AND json_extract(payload_json, '$.secretStatus') = 'saved'`],
] as const satisfies readonly (readonly [keyof OwnerInteractionCounts, string, string, string])[];

const hourMs = 3_600_000;
const emptyCounts: OwnerInteractionCounts = { typedMessages: 0, cardAnswers: 0, cardPrompts: 0, secretPrompts: 0, secretSaved: 0 };

export function readNativeT3OwnerInteractions(dbPath: string, hostId: string, now?: Date): OwnerInteractionRollupInput;
export function readNativeT3OwnerInteractions(dbPath: string, hostId: string, now: Date | undefined, report: "pilot"): PilotAttemptReport;
export function readNativeT3OwnerInteractions(dbPath: string, hostId: string, now = new Date(), report?: "pilot"):
  OwnerInteractionRollupInput | PilotAttemptReport {
  if (hostId.trim() === "") throw new Error("host ID must be non-empty");
  const currentHour = Math.floor(now.getTime() / hourMs) * hourMs;
  const cutoff = currentHour - (35 * 24 - 1) * hourMs;
  const hourKey = (time: number) => new Date(time).toISOString().slice(0, 13);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const days = new Map<string, OwnerInteractionDay>();
  const hours = new Map<string, OwnerInteractionHourRow>();
  let hasSource = false;
  let coverageStartAt: string | null = null;
  let latestInteractionAt: string | null = null;
  try {
    db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 3000; BEGIN");
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((row) => row["name"]));
    if (report === "pilot") {
      const pilot = readPilotAttempts(db, tables, hostId);
      db.exec("COMMIT");
      return pilot;
    }
    for (const [metric, table, time, filter] of aggregates) {
      if (!tables.has(table)) continue;
      hasSource = true;
      // T3 stores UTC ISO timestamps. Group recent events by hour and fold the same counts into days.
      const rows = db.prepare(`SELECT CASE WHEN substr(${time}, 1, 13) BETWEEN ? AND ?
        THEN substr(${time}, 1, 13) ELSE substr(${time}, 1, 10) END AS bucket, count(*) AS count,
        min(${time}) AS min_ts, max(${time}) AS max_ts FROM ${table}
        WHERE ${filter} AND ${time} IS NOT NULL GROUP BY bucket`).all(hourKey(cutoff), hourKey(currentHour));
      for (const row of rows) {
        const { bucket, count, min_ts: min, max_ts: max } = row as { bucket: string; count: number; min_ts: string; max_ts: string };
        const day = bucket.slice(0, 10);
        const totals = days.get(day) ?? { day, ...emptyCounts };
        totals[metric] = (totals[metric] ?? 0) + count;
        days.set(day, totals);
        if (bucket.length === 13) {
          const hourly = hours.get(bucket) ?? { hourUtc: bucket, ...emptyCounts };
          hourly[metric] = count;
          hours.set(bucket, hourly);
        }
        if (coverageStartAt === null || min < coverageStartAt) coverageStartAt = min;
        if (latestInteractionAt === null || max > latestInteractionAt) latestInteractionAt = max;
      }
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  // An explicit zero marks a scanned bucket. Hours before the first known interaction stay unknown.
  const hourly: OwnerInteractionHourRow[] = [];
  if (hasSource) {
    const start = coverageStartAt === null ? currentHour : Math.floor(Date.parse(coverageStartAt) / hourMs) * hourMs;
    for (let time = Math.max(cutoff, start); time <= currentHour; time += hourMs) {
      const hourUtc = hourKey(time);
      hourly.push(hours.get(hourUtc) ?? { hourUtc, ...emptyCounts });
    }
  }
  return { hostId, coverageStartAt, latestInteractionAt, days: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)), hours: hourly };
}
