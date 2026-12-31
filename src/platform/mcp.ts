import type { Readable } from "node:stream";

import { apiError, defaultPlatformSocketPath, dispatchPlatformRequest, mcpWritesEnabled, platformCallerHeaders, PlatformApiClient, PlatformApiError } from "./api.ts";
import type { PlatformApiTransport } from "./api.ts";
import {
  callerIdentityFields, capabilities, mcpToolDefinitions, resolveCapabilityRoute,
} from "./capabilities.ts";
import type { Capability, JsonSchema } from "./capabilities.ts";
import { remoteTransport } from "./cli-transport.ts";
import { requirePlatformAdmission } from "./maintenance.ts";
import type { SshRunner } from "./cli-transport.ts";
import type { PlatformStore } from "./store.ts";

const protocolVersion = "2025-06-18";
const maxStdioFrameBytes = 1024 * 1024;
const protocolVersions = [protocolVersion, "2026-07-28"];
const tools = mcpToolDefinitions("operator");
const operators = new Map(capabilities.flatMap((entry) =>
  "tool" in entry.mcp ? [[entry.mcp.tool, entry] as const] : []));
const laneWriteTools = new Set(["lane_create", "lane_update", "lane_set", "lane_move"]);

type RpcId = string | number | null;
type JsonObject = Record<string, unknown>;
type Handler = (request: unknown) => Promise<unknown>;

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function invalidValue(value: unknown, schema: JsonSchema, field: string): string | undefined {
  if (schema === true) return;
  if (schema.anyOf && !schema.anyOf.some((option) => invalidValue(value, option, field) === undefined)) {
    return `${field} does not match the allowed types`;
  }
  switch (schema.type) {
    case "object": {
      const entries = object(value);
      if (!entries) return `${field} must be an object`;
      for (const required of schema.required ?? []) {
        if (!Object.hasOwn(entries, required)) return `${field}.${required} is required`;
      }
      for (const [key, entry] of Object.entries(entries)) {
        const property = schema.properties && Object.hasOwn(schema.properties, key) ? schema.properties[key] : undefined;
        if (!property && schema.additionalProperties === false) return `Unknown argument: ${field}.${key}`;
        const issue = property && invalidValue(entry, property, `${field}.${key}`);
        if (issue) return issue;
      }
      break;
    }
    case "array": {
      if (!Array.isArray(value)) return `${field} must be an array`;
      if (schema.items) {
        for (const [index, entry] of value.entries()) {
          const issue = invalidValue(entry, schema.items, `${field}[${index}]`);
          if (issue) return issue;
        }
      }
      break;
    }
    case "string":
      if (typeof value !== "string") return `${field} must be a string`;
      if (schema.enum && !schema.enum.includes(value)) return `${field} must be one of: ${schema.enum.join(", ")}`;
      if (value.length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? Infinity)) {
        return `${field} has an invalid length`;
      }
      break;
    case "number":
    case "integer":
      if (typeof value !== "number" || !Number.isFinite(value) || (schema.type === "integer" && !Number.isInteger(value))) {
        return `${field} must be a finite ${schema.type}`;
      }
      if (schema.minimum !== undefined && value < schema.minimum) return `${field} must be at least ${schema.minimum}`;
      if (schema.maximum !== undefined && value > schema.maximum) return `${field} must be at most ${schema.maximum}`;
      if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) return `${field} must be greater than ${schema.exclusiveMinimum}`;
      break;
    case "boolean":
      if (typeof value !== "boolean") return `${field} must be boolean`;
      break;
    case "null":
      if (value !== null) return `${field} must be null`;
      break;
  }
  return undefined;
}

function operatorRequest(entry: Capability, args: JsonObject) {
  if ("exception" in entry.http || "exception" in entry.mcp) throw new Error("Missing operator route");
  const route = entry.name === "factory_analytics" && args.summary === true
    ? entry.http.altPaths![0]! : entry.mcp.route ?? entry.http.path;
  const { method, path } = resolveCapabilityRoute(entry.http.method, route);
  const fields = { ...args };
  const pathname = path.replace(/:([a-zA-Z_]+)/g, (_, key: string) => {
    const value = String(fields[key]);
    delete fields[key];
    return encodeURIComponent(value);
  });
  if (method === "GET") {
    if (entry.name === "factory_analytics") delete fields.summary;
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(fields)) query.set(entry.mcp.queryNames?.[key] ?? key, String(value));
    return { method, path: query.size ? `${pathname}?${query}` : pathname };
  }
  if (entry.http.action !== undefined) fields.action = entry.http.action;
  if (entry.name === "decision_resolve") fields.status ??= "resolved";
  return { method, path: pathname, body: fields };
}

function rpcError(id: RpcId, code: number, message: string, data?: unknown) {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

function content(data: unknown, isError = false) {
  return { ...(isError ? { isError } : {}), content: [{ type: "text", text: JSON.stringify(data) }] };
}

interface OperatorOptions extends PlatformApiTransport {
  store?: PlatformStore | undefined;
  socketPath?: string | undefined;
  local?: boolean | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  ssh?: SshRunner | undefined;
}

/** Operator-only MCP. The caller identity is bound to the process at creation. */
export function createOperatorMcpHandler({
  store, socketPath, local, env = process.env, ssh,
  apiUrl = env["OSTROM_API_URL"], tokenFile = env["OSTROM_API_TOKEN_FILE"],
}: OperatorOptions = {}): Handler {
  if (apiUrl !== undefined && (store !== undefined || socketPath !== undefined)) {
    throw new Error("API URL cannot be combined with a database or socket");
  }
  const writesEnabled = mcpWritesEnabled(env);
  const headers = platformCallerHeaders("mcp", env);
  if (!writesEnabled) headers["x-ostrom-mcp-read-only"] = "1";
  const callerThread = headers["x-ostrom-caller-thread"];
  const socket = socketPath ?? defaultPlatformSocketPath(env);
  const remote = apiUrl !== undefined || store || socketPath !== undefined || local ? undefined : remoteTransport(socket, env, ssh);
  const client = new PlatformApiClient(socket, { apiUrl, tokenFile });
  return async (value) => {
    const rpc = object(value);
    const rawId = rpc?.id;
    if (rpc?.jsonrpc !== "2.0" || typeof rpc.method !== "string" ||
      (rawId !== undefined && rawId !== null && typeof rawId !== "number" && typeof rawId !== "string")) {
      return rpcError(null, -32600, "Invalid Request");
    }
    if (rawId === undefined) return undefined;
    const result = (data: unknown) => ({ jsonrpc: "2.0", id: rawId, result: data });
    const params = object(rpc.params);
    switch (rpc.method) {
      case "initialize": {
        if (typeof params?.protocolVersion !== "string") return rpcError(rawId, -32602, "Invalid params");
        return result({
          protocolVersion: protocolVersions.includes(params.protocolVersion) ? params.protocolVersion : protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "ostrom-operator", version: "1.0.0" },
        });
      }
      case "ping": return result({});
      case "tools/list": return result({ tools: writesEnabled ? tools : tools.filter(({ name }) => operators.get(name)?.mode === "read") });
      case "tools/call": {
        const entry = typeof params?.name === "string" ? operators.get(params.name) : undefined;
        if (!entry) return rpcError(rawId, -32602, "Unknown tool", { error: "Unknown tool", code: "invalid_params", fix: "Choose a tool from tools/list." });
        const args = params?.arguments === undefined ? {} : object(params.arguments);
        const issue = args === undefined ? undefined : invalidValue(args, entry.inputSchema, "arguments");
        // Valid roster requests reach the platform so it can report the owner-only rule.
        const checkLanePolicy = laneWriteTools.has(entry.name) && args !== undefined && issue === undefined;
        if (!writesEnabled && entry.mode === "write" && !checkLanePolicy) return result(content({
          error: "Operator MCP writes are disabled by default until verified Manager identity is in place.",
          code: "mcp_writes_disabled",
          fix: "Use ostrom CLI for writes, or set OSTROM_MCP_WRITES=1 once verified caller identity is enabled.",
        }, true));
        if (!args) return rpcError(rawId, -32602, "Invalid tool arguments", { error: "Invalid tool arguments", code: "invalid_params", fix: "Pass arguments as a JSON object." });
        if (callerIdentityFields.some((key) => Object.hasOwn(args, key))) {
          const failure = new PlatformApiError(403, "caller identity fields are supplied by the authenticated session",
            "caller_identity_forbidden", "Remove identity fields from the tool arguments.");
          return rpcError(rawId, -32602, failure.message, failure.payload());
        }
        if (issue !== undefined) return rpcError(rawId, -32602, issue, { error: issue, code: "invalid_params", fix: "Match the tool input schema." });
        try {
          if (entry.permission === "lane_owner" && entry.name !== "lane_move" && callerThread === undefined) {
            throw new PlatformApiError(403, "authenticated caller thread is required", "caller_identity_required",
              "Start Ostrom from the registered lane owner’s T3 session.");
          }
          if (remote !== undefined) {
            // Send the same validated call to the remote operator MCP over SSH stdin.
            // Reusing its handler keeps self writes and audit attribution identical to local calls.
            const response = remote(["--json", "mcp", "--local"], `${JSON.stringify(rpc)}\n`, callerThread ?? "",
              { callerEnvironment: ["lane_move", "message_send", "message_ack", "message_list", "checkpoint_add"].includes(entry.name) ? headers["x-ostrom-caller-environment"] : undefined,
                mcpReadOnly: !writesEnabled && entry.mode === "write" });
            if (response.status !== 0) {
              throw new PlatformApiError(503, response.stderr.trim() || "Remote Ostrom MCP failed", "remote_unavailable",
                "Check SSH access and the installed Ostrom version on the platform host.");
            }
            try { return JSON.parse(response.stdout) as unknown; }
            catch { throw new PlatformApiError(502, "Remote Ostrom MCP returned invalid JSON", "upstream_error"); }
          }
          if (store !== undefined) requirePlatformAdmission(env);
          const { method, path, body } = operatorRequest(entry, args);
          const data = store === undefined ? await client.request(method, path, body, headers)
            : (await dispatchPlatformRequest(store, method, path, async () => body, undefined, undefined, { headers, env })).body;
          return result(content(data));
        } catch (error) {
          return result(content(apiError(error).payload(), true));
        }
      }
      default: return rpcError(rawId, -32601, "Method not found");
    }
  };
}

export async function runStdioMcp(handler: Handler, {
  input = process.stdin, output = process.stdout,
}: { input?: Readable; output?: { write(text: string): unknown } } = {}): Promise<void> {
  let chunks: Buffer[] = [];
  let lineBytes = 0;
  let oversized = false;
  const processLine = async () => {
    let line = Buffer.concat(chunks, lineBytes);
    chunks = []; lineBytes = 0;
    if (line.at(-1) === 13) line = line.subarray(0, -1);
    if (oversized) {
      oversized = false;
      output.write(`${JSON.stringify(rpcError(null, -32600, "Request exceeds 1 MiB limit", { error: "Request exceeds 1 MiB limit", code: "request_too_large", fix: "Keep each JSON-RPC line under 1 MiB." }))}\n`);
      return;
    }
    let request: unknown;
    try {
      request = JSON.parse(line.toString("utf8"));
    } catch {
      output.write(`${JSON.stringify(rpcError(null, -32700, "Parse error"))}\n`);
      return;
    }
    const response = await handler(request);
    if (response !== undefined) output.write(`${JSON.stringify(response)}\n`);
  };
  for await (const raw of input) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] !== 10) continue;
      const part = chunk.subarray(start, i);
      if (!oversized) {
        if (lineBytes + part.length > maxStdioFrameBytes) oversized = true;
        else if (part.length) { chunks.push(part); lineBytes += part.length; }
      }
      await processLine();
      start = i + 1;
    }
    const part = chunk.subarray(start);
    if (!oversized && part.length) {
      if (lineBytes + part.length > maxStdioFrameBytes) oversized = true;
      else { chunks.push(part); lineBytes += part.length; }
    }
  }
  if (oversized || lineBytes > 0) await processLine();
}
