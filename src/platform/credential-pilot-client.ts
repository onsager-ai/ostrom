import { randomUUID } from "node:crypto";

import { readPlatformVersion } from "./build.ts";
import type { PilotCall, PilotResult } from "./credential-pilot.ts";

const commands = [
  ["whoami", "whoami"],
  ["lane checkin", "lane_checkin"],
  ["checkpoint add", "checkpoint_add"],
  ["checkpoint list", "checkpoint_list"],
  ["checkpoint show", "checkpoint_show"],
] as const;

function denied(channel: "cli" | "mcp"): PilotResult {
  return {
    exitCode: 3, error_code: "access_denied", denial_reason: "scope_insufficient",
    message: "Unknown pilot request. Use " + commands.map(([cli, tool]) => channel === "cli" ? cli : tool).join(", ") + ".",
  };
}

function validation(message: string, write: boolean): PilotResult {
  return { exitCode: 2, ...(write && { write_state: "not_written" }), error_code: "validation_error", message };
}

function invoke(name: string, args: Record<string, unknown>, call: PilotCall): PilotResult {
  const write = name === "checkpoint_add";
  const key = typeof args.idempotency_key === "string" ? args.idempotency_key : undefined;
  let result: PilotResult;
  try {
    result = call(name, args);
  } catch {
    result = write
      ? { exitCode: 5, error_code: "unconfirmed", write_state: "unknown" }
      : { exitCode: 5, error_code: "unconfirmed", message: "No confirmed reply. Repeat the read if needed." };
  }
  const inactiveLookup = name === "checkpoint_list" && result.denial_reason === "enrollment_inactive";
  if (key === undefined || (!write && !inactiveLookup)) return result;
  return {
    ...result,
    idempotency_key: key,
    ...(write && (result.exitCode === 5 || result.exitCode === 6) && {
      reconcile_action: { tool: "checkpoint_list", args: { idempotency_key: key, limit: 1 } },
    }),
  };
}

function guidance(result: PilotResult): string | undefined {
  switch (result.denial_reason) {
    case "checkpoint_unavailable": return "List checkpoints in your authorized lane and use an ID from the results.";
    case "scope_insufficient": return "Use whoami on this channel to see your current permissions.";
    case "lane_mismatch": return "Run whoami to confirm your authorized lane, or omit the lane argument.";
    case "identity_override_denied": return "Remove the identity override.";
    case "lane_paused": return "Wait for the lane to be released.";
    case "enrollment_inactive":
      return "The pilot answered and is reachable. Use whoami on this channel to check enrollment. Give the operator your nonsecret session or last known binding reference and any outstanding operation key. Only the operator can enroll a session.";
  }
  switch (result.error_code) {
    case "storage_busy": return "No write began. Retry with the same operation key after the current write finishes.";
    case "unavailable_not_sent": return "Check that the pilot service is available before submitting again.";
    case "unconfirmed": return result.write_state === "unknown"
      ? "Look up the operation key before taking further action." : undefined;
    case "idempotency_conflict": return "Look up the original checkpoint by operation key.";
  }
}

function formatText(result: PilotResult, channel: "cli" | "mcp"): string {
  const { exitCode, reconcile_action, ...fields } = result;
  const lines = Object.entries(fields).map(([field, value]) =>
    `${field.replaceAll("_", " ")}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
  const next = guidance(result);
  if (next) lines.push(next);
  if (reconcile_action && channel === "mcp") {
    lines.push(JSON.stringify(reconcile_action));
  } else if (reconcile_action && typeof result.idempotency_key === "string") {
    const key = result.idempotency_key;
    const shellKey = /^[\w.-]+$/.test(key) && !key.startsWith("--") ? key : `'${key.replaceAll("'", "'\\''")}'`;
    const separator = key.startsWith("--") ? "=" : " ";
    lines.push(`ostrom checkpoint list --idempotency-key${separator}${shellKey} --limit 1`);
  }
  return lines.join("\n");
}

export function runPilotCli(argv: string[], call: PilotCall): { exitCode: number; output: string } {
  let json = false;
  let parseError: string | undefined;
  const words: string[] = [];
  const fields = new Map<string, unknown>();
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!;
    if (token === "--") {
      words.push(...argv.slice(index + 1));
      break;
    }
    if (token === "--json") {
      json = true;
      continue;
    }
    if (!token.startsWith("--")) {
      words.push(token);
      continue;
    }
    const equals = token.indexOf("=");
    const flag = equals === -1 ? token : token.slice(0, equals);
    const field = flag.slice(2).replaceAll("-", "_");
    const next = argv[index + 1];
    let value: string | boolean = true;
    if (equals !== -1) {
      value = token.slice(equals + 1);
    } else if (next !== undefined && !next.startsWith("--")) {
      value = next;
      index++;
    }
    if (fields.has(field)) parseError = `Pass ${flag} only once.`;
    fields.set(field, field === "limit" && typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value);
  }

  const finish = (result: PilotResult) => ({
    exitCode: result.exitCode,
    output: (json ? JSON.stringify(result) : formatText(result, "cli")) + "\n",
  });
  const first = words[0];
  const command = first === "whoami" ? first : `${first ?? ""} ${words[1] ?? ""}`;
  const name = commands.find(([cli]) => cli === command)?.[1];
  const write = name === "checkpoint_add";
  if (parseError) return finish(validation(parseError, write));
  if (first === "version") {
    if (words.length !== 1 || fields.size > 0) {
      return finish(validation("Pass only --json to version.", false));
    }
    const version = readPlatformVersion();
    const display = version.sha === null ? "unknown" : `${version.shortSha} (${version.sha})${version.dirty ? " dirty" : ""}`;
    return { exitCode: 0, output: (json ? JSON.stringify(version) : display) + "\n" };
  }
  if (name === undefined) return finish(denied("cli"));
  const positionals = words.slice(first === "whoami" ? 1 : 2);
  if (name === "checkpoint_show" && positionals.length === 1 && !fields.has("id")) {
    fields.set("id", positionals[0]);
  } else if (positionals.length > 0) {
    return finish(validation(`Unexpected argument for ${command}.`, write));
  }
  if (write && !fields.has("idempotency_key")) fields.set("idempotency_key", randomUUID());
  return finish(invoke(name, Object.fromEntries(fields), call));
}

export function callPilotTool(name: string, args: Record<string, unknown>, call: PilotCall) {
  let result: PilotResult;
  if (!commands.some(([, tool]) => tool === name)) {
    result = denied("mcp");
  } else if (name === "checkpoint_add" && (typeof args.idempotency_key !== "string" || args.idempotency_key.trim() === "")) {
    result = validation("Supply a nonempty idempotency_key before submitting checkpoint_add.", true);
  } else {
    result = invoke(name, args, call);
  }
  return {
    isError: result.exitCode !== 0,
    content: [{ type: "text" as const, text: formatText(result, "mcp") }],
    structuredContent: result,
  };
}
