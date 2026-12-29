import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { dispatchPlatformRequest, PlatformApiClient, PlatformApiError, startPlatformApiServer } from "./api.ts";
import {
  buildCliRegistry, callerIdentityFields, capabilities, capabilityRoutes, httpExceptions, lifecycleCommands,
  matchCapabilityWrite, mcpToolDefinitions, renderCapabilityReferenceMarkdown, resolveCapabilityRoute, scopedExceptions,
} from "./capabilities.ts";
import { accessForCapability } from "./access-model.ts";
import { runPlatformCli } from "./cli.ts";
import { hayekRouteMethod } from "./hayek-routes.ts";
import { loopbackAccess, loopbackRoutes } from "./http-routes.ts";
import { isM4WriteRoute } from "./m4-control.ts";
import { createServerWritePolicyConfig, verifyDecisionOwner } from "./m4-write-policy.ts";
import { createOperatorMcpHandler, runStdioMcp } from "./mcp.ts";
import { PlatformStore } from "./store.ts";
import type { Announcement, Decision, Goal, LaneCheckpoint } from "./types.ts";

const operatorTools = mcpToolDefinitions("operator");
const publicTools = mcpToolDefinitions("public_status");

test("access descriptors preserve the proof required by each permission", () => {
  for (const capability of capabilities) {
    assert.deepEqual(capability.access, accessForCapability(capability), capability.id);
    assert(capability.access.proof, capability.id);
    if (capability.permission === "lane_owner") assert.equal(capability.access.proof, "lane-caller");
    if (capability.permission === "lane_writer") assert.equal(capability.access.proof, "lane-token");
    if (capability.permission === "operator_socket") assert.equal(capability.access.proof, "local-socket");
  }
});

test("all capability IDs, schemas, exceptions, and interfaces trace to the registry", async () => {
  assert.deepEqual(capabilities.map(({ id }) => id),
    Array.from({ length: 121 }, (_, index) => `CAP-${String(index + 1).padStart(2, "0")}`));
  assert.equal(new Set(capabilities.map(({ name }) => name)).size, 121);
  assert.deepEqual(Object.keys(scopedExceptions), Array.from({ length: 26 }, (_, index) =>
    `E${String(index + 1).padStart(2, "0")}`));
  assert.deepEqual(httpExceptions.filter(({ exception }) => exception === "E25").map(({ method, path }) => [method, path]), [
    ["GET", "/v1/dashboard/recent"], ["POST", "/v1/dashboard/recent/seen"],
  ]);

  const { commands, aliases, remoteCommands, renderUsage } = buildCliRegistry();
  const commandSources = [
    ...capabilities.flatMap(({ cli }) => "command" in cli ? [cli] : []),
    ...lifecycleCommands.filter((entry) => !entry.unifiedOnly).map(({ cli }) => cli),
  ];
  assert.deepEqual(new Set(commands.keys()), new Set(commandSources.map(({ command }) => command)));
  assert.deepEqual(remoteCommands, new Set(commandSources.filter(({ remote }) => remote).map(({ command }) => command)));
  for (const [alias, command] of aliases) {
    assert(commandSources.some((source) => source.command === command && source.aliases?.includes(alias)), alias);
  }
  for (const entry of lifecycleCommands) {
    assert(entry.exception ? Object.hasOwn(scopedExceptions, entry.exception)
      : entry.capabilityIds?.length && entry.capabilityIds.every((id) => capabilities.some((capability) => capability.id === id)));
  }
  for (const entry of capabilities) {
    assert.match(entry.name, /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/);
    assert(entry.description.trim(), entry.id);
    assert.equal(entry.inputSchema.type, "object");
    assert.equal(entry.inputSchema.additionalProperties, false);
    for (const field of entry.inputSchema.required ?? []) assert(Object.hasOwn(entry.inputSchema.properties, field), entry.id);
    for (const surface of [entry.cli, entry.mcp, entry.http, entry.ui]) {
      if ("exception" in surface && surface.exception !== undefined) assert(Object.hasOwn(scopedExceptions, surface.exception));
    }
    if ("command" in entry.cli) {
      assert(commands.has(entry.cli.command), entry.id);
      assert(renderUsage("ostrom-platform").includes(entry.description), entry.id);
    }
    const { mcp, http } = entry;
    if ("tool" in mcp) {
      assert("command" in entry.cli && "path" in http, entry.id);
      assert.equal(operatorTools.find(({ name }) => name === mcp.tool)?.description, entry.description);
      if (mcp.route !== undefined) {
        const expected = resolveCapabilityRoute(http.method, mcp.route);
        assert(capabilityRoutes(http).some(({ method, path }) => method === expected.method && path === expected.path), entry.id);
      }
    }
  }

  assert.equal(operatorTools.length, 67);
  assert.equal(new Set(operatorTools.map(({ name }) => name)).size, 67);
  assert.deepEqual(publicTools.map(({ name }) => name),
    ["status_summary", "list_lanes", "list_open_decisions", "decision_verify", "read_latest_digest"]);
  assert(operatorTools.every(({ name }) => !name.startsWith("control_model_")));
  assert.equal(capabilities.find(({ id }) => id === "CAP-89")?.permission, "operator_socket");
  for (const tool of [...operatorTools, ...publicTools]) {
    assert.equal(tool.inputSchema.additionalProperties, false);
    for (const field of callerIdentityFields) assert(!Object.hasOwn(tool.inputSchema.properties, field), tool.name);
  }
  assert.equal(readFileSync(new URL("../../docs/platform-capabilities.md", import.meta.url), "utf8"),
    renderCapabilityReferenceMarkdown());
  let help = "";
  assert.equal(await runPlatformCli(["--help"], { stdout: { write: (text) => { help += text; } } }), 0);
  assert.equal(help, `${renderUsage("ostrom-platform")}\n`);
});

test("lane moves use the capability audit and snapshots are readable over loopback", () => {
  assert.deepEqual(matchCapabilityWrite("POST", "/v1/lanes/example/move"), {
    capabilityId: "CAP-105", capabilityName: "lane_move", action: undefined, target: "example", writeAudit: "audit_log",
  });
  assert.equal(loopbackAccess("GET", "/v1/roster/snapshot"), "read");
  assert.equal(loopbackAccess("POST", "/v1/lanes/example/move"), "socket-only");
  for (const path of ["/v1/m4/lanes", "/v1/m4/lanes/example/move", "/v1/m4/lanes/example/status"]) {
    const capability = matchCapabilityWrite("POST", path);
    assert(capability);
    assert.equal(capabilities.find(({ id }) => id === capability.capabilityId)?.permission, "verified_owner");
    assert.equal(loopbackAccess("POST", path), "socket-only");
  }
});

const registeredRoutes = [
  ...capabilities.flatMap(({ http }) => "path" in http ? capabilityRoutes(http) : []),
  ...httpExceptions,
];
const samplePath = (path: string) => path.replace(/:[a-zA-Z_]+/g, "fixture");

test("HTTP dispatch and scoped routes are covered in both directions", async (t) => {
  const { client } = await fixture(t);
  const knownPaths = [...new Set(registeredRoutes.map(({ path }) => samplePath(path)))];
  for (const file of ["api.ts", "m4-control.ts", "hayek-routes.ts"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    // Match literal subroutes and route regexes in the existing dispatchers.
    for (const [, path] of source.matchAll(/"(\/(?:v1|internal)\/[a-z0-9/-]+)"/g)) {
      assert(path && (path.endsWith("/") ? knownPaths.some((known) => known.startsWith(path)) : knownPaths.includes(path)),
        `Unregistered route in ${file}: ${path}`);
    }
    for (const [, pattern] of source.matchAll(/\/\^((?:\\\/v1\\\/|\\\/internal\\\/)[^\n]+?)\$\//g)) {
      const regex = new RegExp(`^${pattern}$`);
      assert(knownPaths.some((path) => regex.test(path)), `Unregistered route pattern in ${file}: ${pattern}`);
    }
  }

  for (const path of knownPaths) {
    const declared = new Set(registeredRoutes.filter((route) => samplePath(route.path) === path).map(({ method }) => method));
    if (path.startsWith("/v1/hayek/")) {
      assert.deepEqual(declared, new Set([hayekRouteMethod(path)]), path);
    }
    if (path.startsWith("/v1/m4/") && declared.has("POST")) assert(isM4WriteRoute(path), path);
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"] as const) {
      try {
        await client.request(method, path, method === "GET" ? undefined : {});
        assert(declared.has(method), `Unregistered HTTP handler: ${method} ${path}`);
      } catch (error) {
        if (!(error instanceof PlatformApiError)) throw error;
        const noHandler = error.message === "route not found" || error.status === 405;
        assert.equal(!noHandler, declared.has(method), `${method} ${path}: ${error.message}`);
      }
    }
  }
});

test("every registered platform route has explicit loopback access and authority stays on the socket", () => {
  assert.deepEqual(new Set(Object.keys(loopbackRoutes)),
    new Set(registeredRoutes.map(({ method, path }) => `${method} ${path}`)));
  for (const { method, path } of registeredRoutes) {
    const access = loopbackRoutes[`${method} ${path}`];
    assert.equal(loopbackAccess(method, samplePath(path)), access);
    if (access === "read") assert.equal(method, "GET", path);
    if (access === "lane-write") assert.notEqual(method, "GET", path);
    if (/^\/v1\/(?:owner-log|m4|hayek|managers)(?:\/|$)/.test(path)
      || (method !== "GET" && (path.startsWith("/v1/decisions/") && path !== "/v1/decisions/self/create"))
      || (method !== "GET" && /^\/v1\/lanes(?:\/[^/]+(?:\/roster)?)?$/.test(path))
      || path === "/v1/control-model/evaluate" || path.startsWith("/v1/dashboard/recent")) {
      assert.equal(access, "socket-only", `${method} ${path}`);
    }
  }
  for (const method of ["GET", "POST", "PUT", "PATCH"]) {
    assert.equal(loopbackAccess(method, "/v1/owner-log/entries"), "socket-only");
    assert.equal(loopbackAccess(method, "/v1/unknown"), "socket-only");
  }
});

async function fixture(t: TestContext, writes = false) {
  const directory = mkdtempSync(join(tmpdir(), "ostrom-capabilities-"));
  const socketPath = join(directory, "platform.sock");
  const now = new Date();
  const store = PlatformStore.open(":memory:", { now: () => now });
  const env = { XDG_STATE_HOME: directory, XDG_RUNTIME_DIR: directory, T3CODE_THREAD_ID: "fixture-thread",
    ...(writes ? { OSTROM_MCP_WRITES: "1" } : {}) };
  const server = await startPlatformApiServer({ store, socketPath, env });
  t.after(async () => {
    await server.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { store, env, socketPath, client: new PlatformApiClient(socketPath) };
}

type ToolReply = {
  result?: { content: { text: string }[]; isError?: boolean };
  error?: { code: number; message: string; data?: ReturnType<PlatformApiError["payload"]> };
};
const rpc = (method: string, params?: unknown) => ({ jsonrpc: "2.0", id: 1, method, params });
const toolRpc = (name: string, args: unknown = {}) => rpc("tools/call", { name, arguments: args });

function toolClient(handle: ReturnType<typeof createOperatorMcpHandler>) {
  const execute = async (name: string, args?: unknown) => await handle(toolRpc(name, args)) as ToolReply;
  const call = async <T = unknown>(name: string, args?: unknown): Promise<T> => {
    const response = await execute(name, args);
    assert(response.result && !response.result.isError, `${name}: ${JSON.stringify(response)}`);
    return JSON.parse(response.result.content[0]!.text) as T;
  };
  const error = async (name: string, args?: unknown): Promise<ReturnType<PlatformApiError["payload"]>> => {
    const response = await execute(name, args);
    assert(response.result?.isError, `${name}: ${JSON.stringify(response)}`);
    return JSON.parse(response.result.content[0]!.text) as ReturnType<PlatformApiError["payload"]>;
  };
  return { execute, call, error };
}

test("operator MCP is read-only by default and rejects identity arguments", async (t) => {
  const { store, env } = await fixture(t);
  const handle = createOperatorMcpHandler({ store, env: {} });
  const { execute, error } = toolClient(handle);
  for (const version of ["2025-06-18", "2026-07-28"]) {
    const initialized = await handle(rpc("initialize", { protocolVersion: version })) as { result: { protocolVersion: string } };
    assert.equal(initialized.result.protocolVersion, version);
  }
  assert.equal(await handle({ jsonrpc: "2.0", method: "notifications/initialized" }), undefined);
  assert.deepEqual(await handle(rpc("ping")), { jsonrpc: "2.0", id: 1, result: {} });
  const readOnlyTools = operatorTools.filter(({ name }) => capabilities.find(({ mcp }) =>
    "tool" in mcp && mcp.tool === name)?.mode === "read");
  assert.deepEqual(await handle(rpc("tools/list")), { jsonrpc: "2.0", id: 1, result: { tools: readOnlyTools } });
  assert.equal((await error("checkpoint_add", { kind: "ack", summary: "Seen" })).code, "mcp_writes_disabled");
  await assert.rejects(dispatchPlatformRequest(store, "POST", "/v1/checkpoints/self",
    async () => ({ kind: "ack", summary: "Denied MCP write" }), undefined, undefined,
    { headers: { "X-Ostrom-Interface": "mcp" }, env }), {
    status: 403,
    code: "mcp_writes_disabled",
    message: "Operator MCP writes are disabled by default until verified Manager identity is in place.",
  });
  const deniedAudit = store.listCapabilityWriteAudit({ interface: "mcp" }).at(-1);
  assert.equal(deniedAudit?.outcome, "failed");
  assert.equal(deniedAudit?.errorCode, "mcp_writes_disabled");
  const writeHandle = createOperatorMcpHandler({ store, env: { OSTROM_MCP_WRITES: "1" } });
  const { execute: executeWrite } = toolClient(writeHandle);
  assert.deepEqual(await writeHandle(rpc("tools/list")), { jsonrpc: "2.0", id: 1, result: { tools: operatorTools } });
  assert.equal((await toolClient(writeHandle).error("checkpoint_add", { kind: "ack", summary: "Seen" })).code, "caller_identity_required");
  for (const field of callerIdentityFields) {
    const reply = await executeWrite("checkpoint_add", { kind: "ack", summary: "Seen", [field]: "spoofed" });
    assert.equal(reply.error?.code, -32602);
    assert.equal(reply.error?.data?.code, "caller_identity_forbidden");
  }
  const unknown = await execute("not_a_tool");
  assert.equal(unknown.error?.code, -32602);
  assert(unknown.error?.data?.error && unknown.error.data.code && unknown.error.data.fix);
  for (const [name, args] of [
    ["checkpoint_add", { kind: "unknown", summary: "Seen" }],
    ["checkpoint_list", { limit: 1.5 }],
    ["reminder_sync", { source: "test", reminders: [{ key: "x", summary: "Seen", extra: true }] }],
    ["goal_set", { slug: "platform" }],
    ["host_list", { extra: true }],
    ["m4_stop_session", {}],
  ] as const) {
    const reply = await executeWrite(name, args);
    assert.equal(reply.error?.code, -32602, name);
    assert(reply.error?.data?.error && reply.error.data.code && reply.error.data.fix, name);
  }
});

test("operator MCP shares API data, lane checks, and audited writes", async (t) => {
  const { store, env, socketPath, client } = await fixture(t, true);
  const actor = store.upsertAgent({
    id: "fixture-manager", role: "manager", connectorKind: "t3", hostId: "fixture",
    externalRef: `environment/${env.T3CODE_THREAD_ID}`, label: "Fixture manager", status: "active",
  });
  const lane = store.createLane({ slug: "platform", name: "Platform", ownerAgentId: actor.id });
  const ownerThread = env.T3CODE_THREAD_ID;
  const handle = createOperatorMcpHandler({ socketPath, env });
  assert.equal(((await handle(rpc("tools/list")) as { result: { tools: unknown[] } }).result.tools).length, 67);
  const { call, error } = toolClient(handle);
  const template = { title: "Check parity", authority: "chief_pm", category: "routine", urgency: "digest", recommendation: "Proceed" } as const;

  // Changes to the environment after creation cannot change the server's caller.
  env.T3CODE_THREAD_ID = "different-thread";
  const checkpoint = await call<LaneCheckpoint>("checkpoint_add", { kind: "ack", summary: "Read the brief" });
  assert.equal(checkpoint.actorThread, ownerThread);
  assert.deepEqual(await call("checkpoint_list", { lane: lane.slug }), [checkpoint]);
  const shipment = { kind: "shipped", summary: "Merged the report changes" };
  assert.match((await error("checkpoint_add", shipment)).error, /ownerLine.*15 words/);
  assert.equal((await call<LaneCheckpoint>("checkpoint_add", {
    ...shipment, ownerLine: "Release Kit exports reports faster.",
  })).ownerLine, "Release Kit exports reports faster.");
  const announcement = await call<Announcement>("announcement_create", { title: "Ready", body: "Parity check" });
  assert.equal(announcement.authorThread, ownerThread);
  assert.equal((await call<Announcement>("announcement_read", { id: announcement.id })).readByCaller, true);
  assert.equal((await call<Announcement[]>("announcement_list", { lane: lane.slug }))[0]?.id, announcement.id);

  const { goal } = await call<{ goal: Goal }>("goal_set", {
    slug: lane.slug, statement: "Ship parity", metricName: "checks", metricTarget: 1,
  });
  assert.equal((await call<Goal>("goal_get", { slug: lane.slug })).id, goal.id);
  assert.equal((await call<Goal[]>("list_goals", { lane: lane.slug }))[0]?.id, goal.id);
  assert((await call<{ goal: Goal }>("goal_complete", { slug: lane.slug, metricCurrent: 1 })).goal.completedAt);
  const decision = await call<Decision>("decision_create", template);
  assert.equal(decision.requestedBy, ownerThread);
  assert.equal((await call<Decision>("decision_link_goal", { id: decision.id, goalId: goal.id })).followUpGoalId, goal.id);
  assert.equal((await call<Decision>("decision_link_goal", { id: decision.id, goalId: null })).followUpGoalId, null);
  assert.equal((await call<Decision>("decision_show", { id: decision.id })).id, decision.id);
  const answer = await call<Decision>("decision_answer", { id: decision.id, status: "approved", answer: "Proceed" });
  assert.equal(answer.decidedBy, ownerThread);
  assert.equal((await call<{ valid: boolean }>("decision_verify", { id: decision.id })).valid, true);
  const replacement = await call<Decision>("decision_create", { ...template, title: "Check again" });
  await call("decision_supersede", { id: decision.id, supersededById: replacement.id });
  assert.equal(store.listDecisionEvents(decision.id).at(-1)?.actor, ownerThread);
  assert.equal((await call<Decision>("decision_resolve", { id: replacement.id })).status, "resolved");
  const auditDecision = store.createDecision({ ...template, authority: "owner", requestedBy: lane.slug });
  const ownerIdentity = { sub: "fixture-subject", email: "fixture-owner@example.test" };
  const owner = verifyDecisionOwner(ownerIdentity, createServerWritePolicyConfig({
    ownerSub: ownerIdentity.sub, ownerEmails: [ownerIdentity.email],
  }));
  const challenge = store.issueOwnerDecisionChallenge(auditDecision.id, "defer", owner);
  store.recordOwnerDecision(auditDecision.id, "defer", owner, challenge.confirmationToken, null, "https://example.test");
  const audit = store.pendingDecisionDeliveries().find((entry) => entry.decision_id === auditDecision.id)!;
  assert.equal((await call<{ valid: boolean }>("decision_verify_audit", { audit_id: audit.audit_id, expected_action: "deferred" })).valid, true);
  assert.equal((await call<{ valid: boolean }>("decision_verify_audit", { audit_id: audit.audit_id, expected_action: "approved" })).valid, false);

  const friction = await call<{ id: string }>("friction_add", { kind: "correction", summary: "Clarify the tool", laneId: lane.id });
  assert.equal((await call<{ status: string }>("friction_update", { id: friction.id, status: "kept" })).status, "kept");
  const budget = await call<{ id: string }>("budget_set", {
    scopeKind: "team", period: "monthly", capUsd: 500, warnPct: 80, spendSource: "semon",
  });
  assert.equal((await call<{ id: string }[]>("budget_list"))[0]?.id, budget.id);
  const policyEvent = store.recordPolicyEvent({ ruleCode: "two_failure_stop", laneId: lane.id, summary: "Review attempts" });
  assert.deepEqual(await call("policy_events", { rule: policyEvent.ruleCode, lane: lane.slug, limit: 1 }), [policyEvent]);
  await call("reminder_sync", { source: "test", reminders: [{ key: "check", summary: "Run the checks", laneSlug: lane.slug }] });
  assert.equal((await call<unknown[]>("reminder_list", { source: "test" })).length, 1);

  for (const name of ["status_summary", "read_latest_digest", "list_lanes", "list_open_decisions", "spend_summary",
    "host_list", "wait_list", "pr_list", "github_pr_list", "agent_list", "run_list", "m4_hosts", "semon_analytics",
    "owner_interactions_summary", "pilot_attempts_list"]) await call(name);
  await call("lane_detail", { slug: lane.slug });
  await call("factory_analytics", { range: "7d", summary: true });
  const notFound = await error("friction_update", { id: "missing", summary: "Unreachable" });
  assert.equal(notFound.code, "not_found");
  assert(notFound.fix);
  const headers = { "X-Ostrom-Interface": "mcp", "X-Ostrom-Caller-Thread": ownerThread };
  for (const key of callerIdentityFields) {
    await assert.rejects(client.request("POST", "/v1/checkpoints/self", { kind: "ack", summary: "Seen", [key]: ownerThread }, headers),
      { status: 403, code: "caller_identity_forbidden" });
  }
  await assert.rejects(client.request("POST", "/v1/checkpoints/self", { callerThread: "other", kind: "ack", summary: "Seen" },
    { "X-Ostrom-Caller-Thread": ownerThread }), { status: 403, code: "caller_identity_forbidden" });
  const bodyAttributed = await client.request<LaneCheckpoint>("POST", "/v1/checkpoints/self",
    { callerThread: ownerThread, kind: "ack", summary: "Direct HTTP owner write" });
  assert.equal(store.listCapabilityWriteAudit({ interface: "http" }).find((entry) => entry.targetId === bodyAttributed.id)?.actor, ownerThread);
  await assert.rejects(client.request("POST", "/v1/checkpoints/self",
    { callerThread: "not-owner", kind: "ack", summary: "Rejected owner write" }));
  assert.equal(store.listCapabilityWriteAudit({ interface: "http" }).find((entry) => entry.outcome === "failed")?.actor, "operator socket");
  await assert.rejects(client.request("GET", "/v1/health", undefined, { "X-Ostrom-Interface": "hayek" }),
    { status: 400, code: "invalid_request" });

  const entries = store.listCapabilityWriteAudit({ interface: "mcp" });
  for (const capabilityId of ["CAP-10", "CAP-11", "CAP-18", "CAP-19", "CAP-20", "CAP-21", "CAP-23", "CAP-25", "CAP-26", "CAP-81"]) {
    const entry = entries.find((row) => row.capabilityId === capabilityId && row.outcome === "succeeded");
    assert(entry, capabilityId);
    assert.equal(entry.actor, ownerThread);
    assert.equal(entry.capabilityName, capabilities.find(({ id }) => id === capabilityId)?.name);
    assert(entry.targetId, capabilityId);
    assert.equal(entry.errorCode, null);
  }
  assert(entries.some((row) => row.capabilityId === "CAP-33" && row.targetId === "missing" && row.errorCode === notFound.code && row.outcome === "failed"));
  const directHttp = await client.request<{ id: string }>("POST", "/v1/friction", { kind: "correction", summary: "Record over HTTP" });
  assert(store.listCapabilityWriteAudit({ interface: "http" }).some((entry) =>
    entry.targetId === directHttp.id && entry.actor === "operator socket" && entry.outcome === "succeeded"));
});

test("stdio, direct database, CLI audit, and remote operator transport", async (t) => {
  const { store, client, socketPath, env } = await fixture(t);
  const handle = createOperatorMcpHandler({ store, env: { OSTROM_MCP_WRITES: "1" } });
  const answerInput = {
    title: "Confirm parity", authority: "chief_pm", category: "routine", urgency: "digest",
    recommendation: "Proceed", requestedBy: "fixture-reviewer",
  } as const;
  const decision = store.createDecision(answerInput);
  let output = "";
  await runStdioMcp(handle, {
    input: Readable.from([
      "invalid\n",
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n",
      JSON.stringify(toolRpc("decision_answer", { id: decision.id, status: "approved", answer: true })) + "\n",
    ]),
    output: { write: (text) => { output += text; } },
  });
  const [parseError, answer] = output.trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.equal(parseError.error.code, -32700);
  assert.equal(JSON.parse(answer.result.content[0].text).decidedBy, userInfo().username);
  assert.equal(store.listCapabilityWriteAudit({ interface: "mcp" })[0]?.actor, userInfo().username);

  const run = async (...argv: string[]) => {
    let stdout = "", stderr = "";
    const code = await runPlatformCli(["--json", "--socket", socketPath, ...argv], {
      env, stdin: Readable.from([]), stdout: { write: (text) => { stdout += text; } }, stderr: { write: (text) => { stderr += text; } },
    });
    return { code, stdout, stderr };
  };
  const next = store.createDecision(answerInput);
  const result = await run("decision", "answer", next.id, "--status", "approved", "--answer", "Done");
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).decidedBy, env.T3CODE_THREAD_ID);
  assert.equal(store.listCapabilityWriteAudit({ interface: "cli" })[0]?.actor, env.T3CODE_THREAD_ID);
  const lane = store.createLane({ slug: "command-lane", name: "Command lane" });
  const goal = store.setGoal({ laneId: lane.id, statement: "Check CLI", metricName: "checks", metricTarget: 1 });
  for (const [tokens, path] of [
    [["lane", "detail", lane.slug], `/v1/lanes/${lane.slug}/detail?limit=10`],
    [["policy", "events", "--rule", "two_failure_stop", "--lane", lane.slug, "--limit", "1"],
      `/v1/policy/events?rule=two_failure_stop&lane=${lane.slug}&limit=1`],
    [["semon", "analytics"], "/v1/semon/analytics"],
    [["owner-interactions", "summary"], "/v1/owner-interactions"],
    [["pilot-attempts", "list", "--days", "7"], "/v1/pilot-attempts?days=7&limit=20"],
    [["host", "list"], "/v1/hosts?limit=20"], [["wait", "list"], "/v1/waits?limit=20"], [["pr", "list"], "/v1/prs?state=open&limit=50"],
    [["github-pr", "list"], "/v1/github/prs?state=open&limit=50"], [["agent", "list"], "/v1/agents?limit=20"],
    [["run", "list"], "/v1/runs?active=true&limit=50"],
  ] as const) {
    const response = await run(...tokens);
    assert.equal(response.code, 0, response.stderr);
    const expected = await client.request("GET", path);
    const data = JSON.parse(response.stdout);
    if (tokens[0] === "lane") assert.equal(data.lane.id, lane.id);
    else assert.deepEqual(data, expected, path);
  }
  assert.equal((await run("m4", "host", "list")).code, 0);
  assert.equal((await run("factory", "analytics", "--range", "7d", "--summary")).code, 0);
  const linked = await run("decision", "link-goal", next.id, "--goal", goal.id);
  assert.equal(linked.code, 0, linked.stderr);
  assert.equal(JSON.parse(linked.stdout).followUpGoalId, goal.id);
  const cleared = await run("decision", "link-goal", next.id, "--goal", "none");
  assert.equal(cleared.code, 0, cleared.stderr);
  assert.equal(JSON.parse(cleared.stdout).followUpGoalId, null);
  const failed = await run("lane", "detail", "missing");
  assert.equal(failed.code, 1);
  const failure = JSON.parse(failed.stderr);
  await assert.rejects(client.request("GET", "/v1/lanes/missing/detail"), (error: unknown) => {
    assert(error instanceof PlatformApiError);
    assert.deepEqual(error.payload(), failure);
    return true;
  });
  assert.equal(failure.code, "not_found");
  assert(failure.fix);

  let disabledDbOutput = "";
  assert.equal(await runPlatformCli(["mcp", "--db", ":memory:"], {
    env, stdin: Readable.from([JSON.stringify(toolRpc("lane_create", { slug: "fixture", name: "Fixture" })) + "\n"]),
    stdout: { write: (text) => { disabledDbOutput += text; } },
  }), 0);
  const disabledReply = JSON.parse(disabledDbOutput) as ToolReply;
  assert.equal(disabledReply.result?.isError, true);
  assert.equal(JSON.parse(disabledReply.result!.content[0]!.text).code, "mcp_writes_disabled");
  for (const role of ["memory", "perception"]) {
    let dbOutput = "";
    assert.equal(await runPlatformCli(["mcp", "--db", ":memory:"], {
      env: { ...env, OSTROM_MCP_WRITES: "1" }, stdin: Readable.from([JSON.stringify(toolRpc("lane_create", { slug: "fixture", name: "Fixture", role })) + "\n"]),
      stdout: { write: (text) => { dbOutput += text; } },
    }), 0);
    const created = JSON.parse(JSON.parse(dbOutput).result.content[0].text);
    assert.equal(created.slug, "fixture");
    assert.equal(created.role, role);
  }

  const remoteConfig = join(env.XDG_STATE_HOME, "remote.json");
  writeFileSync(remoteConfig, JSON.stringify({ sshTarget: "fixture-ssh" }));
  const remote = createOperatorMcpHandler({
    env: { ...env, OSTROM_GOAL_CONFIG: remoteConfig, OSTROM_REMOTE: "fixture-ssh",
      T3CODE_THREAD_ID: "fixture-thread's" },
    ssh: (args, input) => {
      assert.equal(args.at(-1), "T3CODE_THREAD_ID='fixture-thread'\\''s' 'ostrom-platform' '--json' 'mcp' '--local'");
      assert.deepEqual(JSON.parse(input), toolRpc("host_list"));
      return { pid: 1, signal: null, status: 0, output: [], stderr: "",
        stdout: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "[]" }] } }) };
    },
  });
  assert.deepEqual(await toolClient(remote).call("host_list"), []);
});

test("stdio discards oversized frames and resumes at the next JSON-RPC line", async () => {
  let output = "";
  await runStdioMcp(async (request) => {
    const value = request as { method?: string };
    return value.method === "ping" ? { jsonrpc: "2.0", id: 2, result: {} } : undefined;
  }, {
    input: Readable.from([`${"x".repeat(1024 * 1024 + 1)}\n${JSON.stringify(rpc("ping"))}\n`]),
    output: { write: (text) => { output += text; } },
  });
  const [tooLarge, ping] = output.trimEnd().split("\n").map((line) => JSON.parse(line));
  assert.equal(tooLarge.error.code, -32600);
  assert.equal(tooLarge.error.data.code, "request_too_large");
  assert.deepEqual(ping, { jsonrpc: "2.0", id: 2, result: {} });
});
