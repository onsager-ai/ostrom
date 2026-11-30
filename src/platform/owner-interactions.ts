import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { OwnerInteractionCounts, OwnerInteractionDay, OwnerInteractionRollupInput } from "./types.ts";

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
  ["secretPrompts", items, "json_extract(payload_json, '$.startedAt')", "type = 'secret_request'"],
  ["secretSaved", items, "json_extract(payload_json, '$.completedAt')", `type = 'secret_request'
    AND json_extract(payload_json, '$.secretStatus') = 'saved'`],
] as const satisfies readonly (readonly [keyof OwnerInteractionCounts, string, string, string])[];

export function readNativeT3OwnerInteractions(dbPath: string, hostId: string): OwnerInteractionRollupInput {
  if (hostId.trim() === "") throw new Error("host ID must be non-empty");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const days = new Map<string, OwnerInteractionDay>();
  let coverageStartAt: string | null = null;
  let latestInteractionAt: string | null = null;
  try {
    db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 3000; BEGIN");
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((row) => row["name"]));
    for (const [metric, table, time, filter] of aggregates) {
      if (!tables.has(table)) continue;
      const rows = db.prepare(`SELECT substr(${time}, 1, 10) AS day, count(*) AS count,
        min(${time}) AS min_ts, max(${time}) AS max_ts FROM ${table}
        WHERE ${filter} AND ${time} IS NOT NULL GROUP BY day`).all();
      for (const row of rows) {
        const { day, count, min_ts: min, max_ts: max } = row as { day: string; count: number; min_ts: string; max_ts: string };
        const totals = days.get(day) ?? { day, typedMessages: 0, cardAnswers: 0, secretPrompts: 0, secretSaved: 0 };
        totals[metric] = count;
        days.set(day, totals);
        if (coverageStartAt === null || min < coverageStartAt) coverageStartAt = min;
        if (latestInteractionAt === null || max > latestInteractionAt) latestInteractionAt = max;
      }
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  return { hostId, coverageStartAt, latestInteractionAt, days: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)) };
}
