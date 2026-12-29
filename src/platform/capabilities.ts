import { ownerLineRule } from "./checkpoint-validation.ts";
import { accessDescriptor, type AccessDescriptor } from "./access-model.ts";
import { digestWindows } from "./digest.ts";
import { hayekDeepRequestsPath } from "./hayek-routes.ts";
import { productItemPath, productsPath } from "./product-read-routes.ts";
import { weeklyPlanItemPath, weeklyPlanPageLimit, weeklyPlansPath } from "./weekly-plans.ts";
import {
  announcementPriorities, budgetPeriods, budgetScopes, checkpointKinds, controlModelRuleIds, decisionAuthorities, decisionCategories,
  decisionStatuses, decisionUrgencies, etaWaitReasons, frictionKinds, frictionStatuses, laneHarnesses, laneRoles, laneStatuses, spendSources,
} from "./types.ts";

export const scopedExceptions = {
  E01: { surface: "Verified-owner M4 operations and Hayek owner routes", reason: "M4 owner controls require verified Access identity. Session and decision controls also use owner-initiated confirmations. The Hayek server proxy verifies the owner before forwarding its limited set of routes." },
  E02: { surface: "Platform daemon and HTTP token provisioning", reason: "Starts the platform API and pollers, or provisions a local HTTP credential." },
  E03: { surface: "Dashboard process", reason: "Starts the dashboard proxy." },
  E04: { surface: "MCP transports", reason: "Starts the external OAuth status listener or the operator stdio server." },
  E05: { surface: "Status MCP approval and OAuth routes", reason: "Issues or exchanges external connector credentials." },
  E06: { surface: "Connector daemon", reason: "Runs the outbound connector process." },
  E07: { surface: "T3 auth", reason: "Saves a local read credential for a host." },
  E08: { surface: "Connector pairing, renewal, diagnostics and edge protocol", reason: "Operates the local host connector. Owner-side approvals are covered by E01." },
  E09: { surface: "Decision outbox auth and revocation", reason: "Provisions or revokes delivery credentials." },
  E10: { surface: "Telegram loopback trial", reason: "Trial submission and delivery status." },
  E11: { surface: "External-Agent Inbox trial", reason: "Private trial CLI, test-owner socket, and trial-only M4 action variants." },
  E12: { surface: "Legacy ticket loop and daemon", reason: "The audit covers the current platform interfaces." },
  E13: { surface: "Classic dashboard, browser shell and liveness probe", reason: "Legacy UI, browser-local state, static delivery and machine liveness." },
  E14: { surface: "Raw telemetry and spend ingest", reason: "Local collectors and producer uploads are scoped out. Query views remain in scope." },
  E15: { surface: "Raw PR and adoption ingest", reason: "Upload routes and internal source-specific collectors are scoped out. User-triggered collectors are covered by E17." },
  E16: { surface: "Native iOS M1 preview", reason: "The read-only preview is paused and excluded from active UI coverage." },
  E17: { surface: "Host-local CLI collectors", reason: "CAP-40, CAP-45 and CAP-48 depend on local commands or files. There is no HTTP or MCP trigger for the complete operation." },
  E18: { surface: "Hayek guest Deep Request intake and status", reason: "The Hayek portal calls these HTTP endpoints with its Cloudflare Access service token. The owner reviews the resulting card in the decision inbox." },
  E19: { surface: "Control Model shadow readouts and evaluation", reason: "Shadow health and history are available through authenticated HTTP, CLI, and the dashboard. Manual evaluation is available on the private operator socket and records only advisory results." },
  E20: { surface: "Owner-log decision index", reason: "Owner-log routes and pointers are excluded from agent MCP, status MCP, status bundles, and digests. The dashboard verifies Cloudflare Access and the custody check gates private reads and writes." },
  E21: { surface: "Task ETA producer", reason: "Task ETA writes and reports are available through the CLI and HTTP API." },
  E22: { surface: "Shadow identity", reason: "Key administration and shadow reporting use the HTTP API." },
  E23: { surface: "Roster snapshot transport", reason: "Sync clients use raw HTTP response bytes and conditional reads." },
  E24: { surface: "Manager inbox routing controls", reason: "Pausing and resuming inbox routing require direct operator access to the private socket." },
  E25: { surface: "Dashboard Recent and seen receipts", reason: "Recent is a dashboard view. Seen receipts require a verified same-origin dashboard viewer." },
  E26: { surface: "Weekly plan drafts", reason: "Draft writes use the private operator socket. Each accepted new draft appends a revision with asserted author attribution as its audit record. Retries and rejected attempts append neither a revision nor a capability audit entry." },
} as const;

export const callerIdentityFields = ["callerThread", "caller_thread", "decidedBy", "decided_by", "actor"] as const;

export type ExceptionId = keyof typeof scopedExceptions;
interface ScopedException { exception: ExceptionId; reason: string }
type Digit = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
export type CapabilityId = `CAP-0${Exclude<Digit, 0>}` | `CAP-${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9}${Digit}` | `CAP-1${Digit}${Digit}`;
export type CapabilityMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type Permission = "public_status" | "authenticated_reader" | "lane_owner" | "lane_writer" | "operator_socket" | "verified_owner" | "hayek_service_token";

export type JsonSchema = true | {
  description?: string;
  type?: "string" | "boolean" | "number" | "integer" | "object" | "array" | "null";
  enum?: readonly string[];
  anyOf?: readonly JsonSchema[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  items?: JsonSchema;
  properties?: Readonly<Record<string, JsonSchema>>;
  required?: readonly string[];
  additionalProperties?: false;
};
interface InputSchema {
  type: "object";
  properties: Readonly<Record<string, JsonSchema>>;
  required?: readonly string[];
  additionalProperties: false;
}
export interface CliCapability {
  command: string;
  aliases?: readonly string[];
  operands: number;
  optionalOperand?: boolean;
  flags: readonly string[];
  remote?: boolean;
  syntax: string;
}
interface McpAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}
interface McpCapability {
  tool: string;
  publicStatus?: true;
  publicTool?: string;
  publicOrder?: number;
  publicInput?: InputSchema;
  annotations: McpAnnotations;
  // A capability may use a self-attributed route on MCP and a privileged route on CLI.
  route?: string;
  queryNames?: Readonly<Record<string, string>>;
}
interface HttpCapability {
  method: CapabilityMethod;
  path: string;
  altPaths?: readonly string[];
  action?: string;
  writeAudit?: "advisory_log" | "audit_log" | "revision_history";
}
export interface Capability {
  id: CapabilityId;
  name: string;
  domain: string;
  mode: "read" | "write";
  permission: Permission;
  access: AccessDescriptor;
  description: string;
  inputSchema: InputSchema;
  cli: CliCapability | ScopedException;
  mcp: McpCapability | ScopedException;
  http: HttpCapability | ScopedException;
  ui: { surface: string } | { status: "planned_p2" | "not_applicable"; exception?: ExceptionId; reason: string };
}

const ownerOnly: ScopedException = { exception: "E01", reason: "Requires the verified-owner flow." };
const hostLocal: ScopedException = { exception: "E17", reason: "Requires a host-local collector." };
const hayekServiceOnly: ScopedException = { exception: "E18", reason: "Requires the Hayek Access service token." };
const shadowOnly: ScopedException = { exception: "E19", reason: scopedExceptions.E19.reason };
const ownerLogOnly: ScopedException = { exception: "E20", reason: scopedExceptions.E20.reason };
const ownerLogUi = { status: "planned_p2", ...ownerLogOnly } as const;
const etaProducerOnly: ScopedException = { exception: "E21", reason: scopedExceptions.E21.reason };
const etaUi = { status: "not_applicable", ...etaProducerOnly } as const;
const identityApiOnly: ScopedException = { exception: "E22", reason: scopedExceptions.E22.reason };
const identityUi = { status: "not_applicable", ...identityApiOnly } as const;
const snapshotTransport: ScopedException = { exception: "E23", reason: scopedExceptions.E23.reason };
const snapshotUi = { status: "not_applicable", ...snapshotTransport } as const;
const managerSocketOnly: ScopedException = { exception: "E24", reason: scopedExceptions.E24.reason };
const plannedUi = { status: "planned_p2", reason: "Dashboard control is outside the initial parity work." } as const;

function cli(command: string, operands: number, flags: string, syntax: string,
  options: Pick<CliCapability, "optionalOperand" | "aliases" | "remote"> = {}): CliCapability {
  return { command, operands, flags: flags ? flags.split(" ") : [], syntax, ...options };
}

function schema(properties: InputSchema["properties"], required?: readonly string[]): InputSchema {
  return { type: "object", properties, ...(required === undefined ? {} : { required }), additionalProperties: false };
}

const str = { type: "string", minLength: 1 } as const;
const bool = { type: "boolean" } as const;
const num = { type: "number" } as const;
const integer = { type: "integer" } as const;
const positiveInt = { ...integer, minimum: 1 } as const;
const listReadLimit = { ...positiveInt, maximum: 200 } as const;
const positiveNumber = { ...num, exclusiveMinimum: 0 } as const;
const choice = (values: readonly string[]): JsonSchema => ({ type: "string", enum: values });
const prReadFilters = { state: choice(["open", "closed", "merged", "all"]), lane: str, limit: listReadLimit };
const nullable = (value: JsonSchema): JsonSchema => ({ anyOf: [value, { type: "null" }] });
const list = (items: JsonSchema): JsonSchema => ({ type: "array", items });
const goalOptions = { weekStart: str, metricCurrent: nullable(num) };
const etaTaskFields = { lane: str, taskId: str };
const etaEstimateFields = { ...etaTaskFields, estMin: { ...positiveInt, maximum: Number.MAX_SAFE_INTEGER } };
const laneCreateFields = { id: str, slug: str, name: str, status: choice(laneStatuses), role: choice(laneRoles),
  priorityRank: integer, ownerAgentId: nullable(str), ownerHost: str, ownerEnvId: str, ownerThreadId: str,
  ownerHarness: nullable(choice(laneHarnesses)), group: nullable(str), parkedReason: nullable(str),
  projectPaths: list(str), repositories: list(str), silentThresholdHours: nullable(positiveNumber) };
const laneMoveFields = { slug: str, to: str, harness: choice(laneHarnesses) };

function capability(
  id: CapabilityId, name: string, domain: string, mode: Capability["mode"], permission: Permission,
  description: string, cli: Capability["cli"], http: Capability["http"], ui: Capability["ui"],
  inputSchema: InputSchema, mcp: ScopedException | (Omit<McpCapability, "tool" | "annotations"> & {
    destructive?: true; idempotent?: true; openWorld?: true;
  }) = {},
): Capability {
  if ("exception" in mcp) return { id, name, domain, mode, permission, access: accessDescriptor(permission, mode), description, inputSchema, cli, http, ui, mcp };
  const { destructive = false, idempotent = mode === "read", openWorld = false, ...tool } = mcp;
  return {
    id, name, domain, mode, permission, access: accessDescriptor(permission, mode), description, inputSchema, cli, http, ui,
    mcp: { tool: name, ...tool, annotations: {
      readOnlyHint: mode === "read", destructiveHint: destructive, idempotentHint: idempotent, openWorldHint: openWorld,
    } },
  };
}

const goalGetCli = cli("goal get", 1, "", "goal get [slug]", { optionalOperand: true, remote: true });
const decisionVerifyCli = cli("decision verify", 1, "audit action", "decision verify <decision-id>", {
  optionalOperand: true, remote: true,
});

export const capabilities: readonly Capability[] = [
  capability("CAP-01", "status_summary", "Status & Digest", "read", "public_status",
    "Read compact platform health and spend availability. Use --full for the complete report.",
    cli("status", 0, "full", "status [--full]", { remote: true }), { method: "GET", path: "/v1/health/summary", altPaths: ["/v1/dashboard"] }, { surface: "Overview and health readouts" },
    schema({ compact: bool }), { publicStatus: true, publicOrder: 1, publicInput: schema({}) }),
  capability("CAP-02", "read_latest_digest", "Status & Digest", "read", "public_status",
    "Read the digest for the requested window.",
    cli("digest", 0, "window", "digest [--window 01:00Z|13:00Z|weekly]", { remote: true }), { method: "GET", path: "/v1/digest" }, { surface: "Digest window" },
    schema({ window: choice(digestWindows) }), { publicStatus: true, publicOrder: 5 }),
  capability("CAP-03", "list_lanes", "Lanes", "read", "public_status",
    "List lanes and their current goals.",
    cli("lane list", 0, "limit", "lane list [--limit N]", { remote: true }), { method: "GET", path: "/v1/lanes" }, { surface: "Lane directory" },
    schema({ limit: listReadLimit }), { publicStatus: true, publicOrder: 2, publicInput: schema({}) }),
  capability("CAP-04", "lane_show", "Lanes", "read", "authenticated_reader",
    "Read one lane.",
    cli("lane show", 1, "", "lane show <slug>", { remote: true }), { method: "GET", path: "/v1/lanes/:slug" }, { surface: "Lane profile" },
    schema({ slug: str }, ["slug"])),
  capability("CAP-05", "lane_detail", "Lanes", "read", "authenticated_reader",
    "Read lane activity and linked PRs. Defaults to 10 entries per section.",
    cli("lane detail", 1, "limit", "lane detail <slug> [--limit N]", { remote: true }), { method: "GET", path: "/v1/lanes/:slug/detail" }, { surface: "Lane timeline and PRs" },
    schema({ slug: str, limit: { ...positiveInt, maximum: 100 } }, ["slug"])),
  capability("CAP-06", "lane_create", "Lanes", "write", "operator_socket",
    "Create an ordinary lane.",
    cli("lane create", 0, "slug name role priority owner-agent", "lane create --slug SLUG --name NAME [--role lane|observer|memory|perception] [--priority N] [--owner-agent ID]"), { method: "POST", path: "/v1/lanes" }, plannedUi,
    schema(laneCreateFields, ["slug", "name"])),
  capability("CAP-07", "lane_update", "Lanes", "write", "operator_socket",
    "Update lane metadata or change the status of an ordinary lane.",
    cli("lane update", 1, "name status priority slug owner-agent owner-host owner-env-id owner-thread-id owner-harness",
      "lane update <slug> [--name TEXT] [--status active|paused|archived] [--priority N]"),
    { method: "PATCH", path: "/v1/lanes/:slug", altPaths: ["PUT /v1/lanes/:slug", "POST /v1/lanes/:slug/status"] }, plannedUi,
    schema({ slug: str, name: str, status: choice(laneStatuses), priorityRank: integer, role: choice(laneRoles),
      parkedReason: nullable(str), projectPaths: list(str), repositories: list(str) }, ["slug"])),
  capability("CAP-08", "list_goals", "Goals", "read", "authenticated_reader",
    "List goals.",
    goalGetCli, { method: "GET", path: "/v1/goals" }, { surface: "Lane directory goals" },
    schema({ lane: str })),
  capability("CAP-09", "goal_get", "Goals", "read", "authenticated_reader",
    "Read a lane goal and measured metric.",
    { ...goalGetCli, syntax: "goal get <slug>" }, { method: "GET", path: "/v1/lanes/:slug/goal" }, { surface: "Lane goal from detail" },
    schema({ slug: str }, ["slug"])),
  capability("CAP-10", "goal_set", "Goals", "write", "lane_owner",
    "Set goal.",
    cli("goal set", 1, "statement metric target current unit week plan approved-decision metric-source", "goal set <slug> --statement TEXT --metric NAME --target N [--current N] [--unit TEXT]\n                  [--week YYYY-MM-DD] [--plan JSON] [--approved-decision ID] [--metric-source TEXT]", { remote: true }), { method: "PUT", path: "/v1/lanes/:slug/goal", altPaths: ["POST /v1/lanes/:slug/goal/self"], action: "set" }, plannedUi,
    schema({ slug: str, statement: str, metricName: str, metricTarget: num, ...goalOptions, metricUnit: nullable(str), metricSource: nullable(str), weeklyPlan: true, approvedDecisionId: nullable(str) }, ["slug", "statement", "metricName", "metricTarget"]), { route: "POST /v1/lanes/:slug/goal/self" }),
  capability("CAP-11", "goal_complete", "Goals", "write", "lane_owner",
    "Complete goal.",
    cli("goal complete", 1, "week current", "goal complete <slug> [--week YYYY-MM-DD] [--current N]", { remote: true }), { method: "POST", path: "/v1/lanes/:slug/goal/complete", altPaths: ["/v1/lanes/:slug/goal/self"], action: "complete" }, plannedUi,
    schema({ slug: str, ...goalOptions }, ["slug"]), { route: "POST /v1/lanes/:slug/goal/self" }),
  capability("CAP-12", "goal_audit", "Goals", "read", "operator_socket",
    "Read goal audit history.",
    cli("goal audit", 0, "lane limit", "goal audit [--lane <slug>] [--limit N]", { remote: true }), { method: "GET", path: "/v1/goals/audit" }, plannedUi,
    schema({ lane: str, limit: listReadLimit })),
  capability("CAP-13", "goal_audit_drift", "Goals", "write", "operator_socket",
    "Run goal drift audit.",
    cli("goal audit-drift", 0, "dry-run judge-config", "goal audit-drift [--dry-run] [--judge-config <path>]"), { method: "POST", path: "/v1/goals/audit-drift" }, plannedUi,
    schema({ dryRun: bool }), { openWorld: true }),
  capability("CAP-14", "list_open_decisions", "Decisions", "read", "public_status",
    "List decisions and their options.",
    cli("decision list", 0, "status authority urgency lane limit", "decision list [--status STATUS] [--authority AUTHORITY] [--urgency URGENCY] [--lane SLUG] [--limit N]", { remote: true }), { method: "GET", path: "/v1/decisions", altPaths: ["/v1/hayek/decisions"] }, { surface: "Owner inbox and history" },
    schema({ status: choice([...decisionStatuses, "all"]), authority: choice(decisionAuthorities), urgency: choice(decisionUrgencies), laneId: str, ids: list(str), limit: listReadLimit }), { publicStatus: true, publicOrder: 3, publicInput: schema({}) }),
  capability("CAP-15", "decision_show", "Decisions", "read", "authenticated_reader",
    "Read one decision.",
    cli("decision show", 1, "", "decision show <id>", { remote: true }), { method: "GET", path: "/v1/decisions/:id", altPaths: ["/v1/hayek/decisions/:id"] }, { surface: "Selected decision from inbox records" },
    schema({ id: str }, ["id"])),
  capability("CAP-16", "decision_verify", "Decisions", "read", "authenticated_reader",
    "Verify decision by decision ID.",
    decisionVerifyCli, { method: "GET", path: "/v1/decisions/:id/verify" }, plannedUi,
    schema({ id: str }, ["id"])),
  capability("CAP-17", "decision_verify_audit", "Decisions", "read", "public_status",
    "Read a recorded owner decision's action and whether it is still active, by audit ID.",
    { ...decisionVerifyCli, syntax: "decision verify <audit-id> [--action approved|deferred]\n  decision verify --audit <audit-id> [--action approved|deferred]" }, { method: "GET", path: "/v1/decisions/audit/:audit_id" }, plannedUi,
    schema({ audit_id: { type: "string", minLength: 1, maxLength: 128 }, expected_action: choice(["approved", "deferred"]) }, ["audit_id"]), { publicStatus: true, publicOrder: 4, publicTool: "decision_verify" }),
  capability("CAP-18", "decision_create", "Decisions", "write", "lane_owner",
    "Create decision.",
    cli("decision create", 0, "title authority category urgency recommendation requested-by lane evidence options expires-at", "decision create --title TEXT --authority owner|chief_pm --category CATEGORY --urgency URGENCY\n                  --recommendation TEXT --requested-by ACTOR [--lane SLUG] [--evidence JSON] [--options JSON] [--expires-at ISO]", { remote: true }), { method: "POST", path: "/v1/decisions", altPaths: ["/v1/decisions/self/create"] }, plannedUi,
    schema({ id: str, title: str, authority: choice(decisionAuthorities), category: choice(decisionCategories), urgency: choice(decisionUrgencies), recommendation: str, laneSlug: str, evidence: true, options: true, expiresAt: str, followUpGoalId: nullable(str) }, ["title", "authority", "category", "urgency", "recommendation"]), { route: "POST /v1/decisions/self/create" }),
  capability("CAP-19", "decision_resolve", "Decisions", "write", "lane_owner",
    "Resolve or retract a lane's own decision.",
    cli("decision resolve", 1, "note status", "decision resolve <id> [--status resolved|retracted] [--note TEXT]", { remote: true }), { method: "POST", path: "/v1/decisions/:id/self-resolve" }, plannedUi,
    schema({ id: str, status: choice(["resolved", "retracted"]), note: str }, ["id"]), { destructive: true }),
  capability("CAP-20", "decision_answer", "Decisions", "write", "operator_socket",
    "Record approval or rejection on privileged socket.",
    cli("decision answer", 1, "status by answer rationale", "decision answer <id> --status approved|rejected [--by ACTOR] --answer TEXT_OR_JSON [--rationale TEXT]"), { method: "POST", path: "/v1/decisions/:id/answer", altPaths: ["/v1/decisions/:id/decide"] }, plannedUi,
    schema({ id: str, status: choice(["approved", "rejected"]), answer: true, rationale: nullable(str) }, ["id", "status", "answer"]), { destructive: true }),
  capability("CAP-21", "decision_supersede", "Decisions", "write", "operator_socket",
    "Supersede decision.",
    cli("decision supersede", 1, "by-decision by rationale", "decision supersede <id> --by-decision ID [--by ACTOR] [--rationale TEXT]"), { method: "POST", path: "/v1/decisions/:id/supersede" }, plannedUi,
    schema({ id: str, supersededById: str, rationale: nullable(str) }, ["id", "supersededById"]), { destructive: true }),
  capability("CAP-22", "checkpoint_list", "Checkpoints", "read", "authenticated_reader",
    "List checkpoints.",
    cli("checkpoint list", 0, "lane kind since ref limit", "checkpoint list [--lane SLUG] [--kind KIND] [--since ISO] [--ref ID] [--limit N]", { remote: true }), { method: "GET", path: "/v1/checkpoints" }, { surface: "Lane activity feed" },
    schema({ lane: str, kind: choice(checkpointKinds), since: str, limit: positiveInt })),
  capability("CAP-23", "checkpoint_add", "Checkpoints", "write", "lane_owner",
    "Add checkpoint.",
    cli("checkpoint add", 0, "lane kind summary owner-line evidence ref", "checkpoint add [--lane SLUG] --kind status|shipped|eta|blocked|ack --summary TEXT [--owner-line TEXT] [--evidence JSON] [--ref ID]", { remote: true }), { method: "POST", path: "/v1/checkpoints/self" }, plannedUi,
    schema({ laneSlug: str, kind: choice(checkpointKinds), summary: str,
      ownerLine: { type: "string", description: `Required for shipped checkpoints. ${ownerLineRule}` },
      evidence: true, refId: str }, ["kind", "summary"])),
  capability("CAP-24", "announcement_list", "Announcements", "read", "authenticated_reader",
    "List announcements.",
    cli("announcement list", 0, "unread lane include-expired limit", "announcement list [--unread] [--lane SLUG] [--include-expired] [--limit N]", { remote: true }), { method: "GET", path: "/v1/announcements" }, { surface: "Announcement feed" },
    schema({ lane: str, unread: bool, includeExpired: bool, limit: positiveInt })),
  capability("CAP-25", "announcement_create", "Announcements", "write", "lane_owner",
    "Publish announcement.",
    cli("announcement create", 0, "title body lanes priority evidence expires-at", "announcement create --title TEXT --body TEXT [--lanes a,b|all] [--priority info|action] [--evidence JSON] [--expires-at ISO]", { remote: true }), { method: "POST", path: "/v1/announcements/self" }, plannedUi,
    schema({ title: str, body: str, scopeLanes: list(str), priority: choice(announcementPriorities), evidence: true, expiresAt: str }, ["title", "body"])),
  capability("CAP-26", "announcement_read", "Announcements", "write", "lane_owner",
    "Mark announcement read per lane.",
    cli("announcement read", 1, "", "announcement read <id>", { remote: true }), { method: "POST", path: "/v1/announcements/:id/self-read" }, plannedUi,
    schema({ id: str }, ["id"]), { idempotent: true }),
  capability("CAP-27", "policy_list", "Policy & Reminders", "read", "authenticated_reader",
    "List policy rules.",
    cli("policy list", 0, "", "policy list", { remote: true }), { method: "GET", path: "/v1/policy/rules" }, plannedUi,
    schema({})),
  capability("CAP-28", "policy_events", "Policy & Reminders", "read", "authenticated_reader",
    "Read policy events.",
    cli("policy events", 0, "rule lane limit", "policy events [--rule CODE] [--lane SLUG] [--limit N]", { remote: true }), { method: "GET", path: "/v1/policy/events" }, { surface: "Open alerts from health" },
    schema({ rule: str, lane: str, limit: positiveInt })),
  capability("CAP-29", "reminder_list", "Policy & Reminders", "read", "authenticated_reader",
    "List reminders.",
    cli("reminder list", 0, "source limit", "reminder list [--source SOURCE] [--limit N]", { remote: true }), { method: "GET", path: "/v1/reminders" }, { surface: "Reminders inbox" },
    schema({ source: str, limit: listReadLimit })),
  capability("CAP-30", "reminder_sync", "Policy & Reminders", "write", "operator_socket",
    "Sync reminders.",
    cli("reminder sync", 0, "stdin-json", "reminder sync --stdin-json"), { method: "POST", path: "/v1/reminders/sync" }, plannedUi,
    schema({ source: str, reminders: list(schema({ key: str, summary: str, laneSlug: nullable(str), detail: nullable({ type: "object" }) }, ["key", "summary"])) }, ["source", "reminders"])),
  capability("CAP-31", "friction_list", "Friction", "read", "authenticated_reader",
    "List friction.",
    cli("friction list", 0, "status kind limit", "friction list [--status STATUS] [--kind KIND] [--limit N]", { remote: true }), { method: "GET", path: "/v1/friction" }, { surface: "Open friction" },
    schema({ status: choice(frictionStatuses), kind: choice(frictionKinds), limit: listReadLimit })),
  capability("CAP-32", "friction_add", "Friction", "write", "operator_socket",
    "Record friction.",
    cli("friction add", 0, "kind summary lane rule due-date retro-date", "friction log --kind KIND --summary TEXT [--lane SLUG] [--rule CODE] [--due-date YYYY-MM-DD] [--retro-date YYYY-MM-DD]", { aliases: ["friction log"], remote: true }), { method: "POST", path: "/v1/friction" }, plannedUi,
    schema({ id: str, kind: choice(frictionKinds), summary: str, laneId: nullable(str), ruleCode: nullable(str), status: choice(frictionStatuses), dueDate: nullable(str), retroDate: nullable(str) }, ["kind", "summary"])),
  capability("CAP-33", "friction_update", "Friction", "write", "operator_socket",
    "Update friction.",
    cli("friction update", 1, "status kind due-date retro-date summary", "friction update <id> [--status open|kept|reverted] [--kind KIND] [--due-date YYYY-MM-DD]\n                  [--retro-date YYYY-MM-DD] [--summary TEXT] (at least one flag)", { remote: true }), { method: "PATCH", path: "/v1/friction/:id" }, plannedUi,
    schema({ id: str, kind: choice(frictionKinds), summary: str, status: choice(frictionStatuses), dueDate: nullable(str), retroDate: nullable(str) }, ["id"]), { destructive: true }),
  capability("CAP-34", "budget_list", "Budgets & Spend", "read", "authenticated_reader",
    "List budgets.",
    cli("budget list", 0, "limit", "budget list [--limit N]", { remote: true }), { method: "GET", path: "/v1/budgets" }, { surface: "Budget readout from health" },
    schema({ limit: listReadLimit })),
  capability("CAP-35", "budget_set", "Budgets & Spend", "write", "operator_socket",
    "Set budget.",
    cli("budget set", 0, "scope scope-id period cap-usd warn-pct source enabled", "budget set --scope team|lane|agent [--scope-id ID] --period daily|weekly|monthly\n             --cap-usd N --warn-pct N [--source semon|magpie] [--enabled true|false]"), { method: "PUT", path: "/v1/budgets" }, plannedUi,
    schema({ id: str, scopeKind: choice(budgetScopes), scopeId: nullable(str), period: choice(budgetPeriods), capUsd: num, warnPct: num, spendSource: choice(spendSources), enabled: bool }, ["scopeKind", "period", "capUsd", "warnPct", "spendSource"]), { idempotent: true }),
  capability("CAP-36", "spend_summary", "Budgets & Spend", "read", "authenticated_reader",
    "Read spend summary.",
    cli("spend summary", 0, "scope scope-id period source", "spend summary [--scope team|lane|agent] [--scope-id ID] [--period daily|weekly|monthly] [--source semon|magpie]", { remote: true }), { method: "GET", path: "/v1/spend/summary" }, { surface: "Spend by period" },
    schema({ scopeKind: choice(budgetScopes), scopeId: str, period: choice(budgetPeriods), source: choice(spendSources), rollupOnly: bool, includeLanes: bool })),
  capability("CAP-37", "spend_pricing_pilot", "Budgets & Spend", "read", "operator_socket",
    "Read pricing pilot report.",
    cli("spend pricing-pilot", 0, "", "spend pricing-pilot", { remote: true }), { method: "GET", path: "/v1/spend/pricing-pilot" }, plannedUi,
    schema({})),
  capability("CAP-38", "semon_analytics", "Semon & Factory", "read", "authenticated_reader",
    "Read Semon analytics.",
    cli("semon analytics", 0, "", "semon analytics", { remote: true }), { method: "GET", path: "/v1/semon/analytics" }, { surface: "Semon analytics" },
    schema({})),
  capability("CAP-39", "semon_parity", "Semon & Factory", "read", "operator_socket",
    "Read Semon parity evidence.",
    cli("semon parity", 0, "kind limit", "semon parity [--kind spend|owner_interactions] [--limit N]", { remote: true }), { method: "GET", path: "/v1/semon/parity" }, plannedUi,
    schema({ kind: choice(["spend", "owner_interactions"]), limit: positiveInt })),
  capability("CAP-40", "spend_query_semon", "Semon & Factory", "read", "operator_socket",
    "Read native Semon team spend rollups.",
    cli("spend query-semon", 0, "semon-bin", "spend query-semon [--semon-bin <path>]"), hostLocal, plannedUi,
    schema({}), hostLocal),
  capability("CAP-41", "semon_sync", "Semon & Factory", "write", "operator_socket",
    "Sync Semon analytics using operator-configured credentials.",
    cli("semon sync", 0, "base-url token-file endpoints dry-run", "semon sync --base-url <https-url> --token-file <path> [--endpoints LIST] [--dry-run]"), { method: "POST", path: "/v1/semon/sync" }, plannedUi,
    schema({ endpoints: str }), { openWorld: true }),
  capability("CAP-42", "factory_analytics", "Semon & Factory", "read", "authenticated_reader",
    "Read factory analytics.",
    cli("factory analytics", 0, "range from to granularity tz summary", "factory analytics [--range R] [--from ISO] [--to ISO] [--granularity G] [--tz TZ] [--summary]", { remote: true }), { method: "GET", path: "/v1/factory", altPaths: ["/v1/analytics/summary"] }, { surface: "Analytics views" },
    schema({ range: str, from: str, to: str, granularity: str, tz: str, summary: bool })),
  capability("CAP-43", "owner_interactions_summary", "Semon & Factory", "read", "authenticated_reader",
    "Read owner interaction rollups.",
    cli("owner-interactions summary", 0, "", "owner-interactions summary", { remote: true }), { method: "GET", path: "/v1/owner-interactions" }, { surface: "Owner interaction trend" },
    schema({})),
  capability("CAP-44", "pilot_attempts_list", "Semon & Factory", "read", "authenticated_reader",
    "Read Worker pilot attempts.",
    cli("pilot-attempts list", 0, "host job-kind tier bucket days limit", "pilot-attempts list [--host H] [--job-kind K] [--tier T] [--bucket B] [--days N] [--limit N]", { remote: true }), { method: "GET", path: "/v1/pilot-attempts" }, { surface: "Pilot aggregates from factory analytics" },
    schema({ host: str, jobKind: str, tier: str, bucket: str, days: positiveInt, limit: listReadLimit })),
  capability("CAP-45", "factory_sync_merges", "Semon & Factory", "write", "operator_socket",
    "Sync merged PRs from tracked repositories.",
    cli("factory sync-merges", 0, "tracked-repos-file days", "factory sync-merges [--tracked-repos-file <path>] [--days N]"), hostLocal, plannedUi,
    schema({}), hostLocal),
  capability("CAP-46", "adoption_summary", "Adoption", "read", "authenticated_reader",
    "Read adoption summary.",
    cli("adoption summary", 0, "", "adoption summary", { remote: true }), { method: "GET", path: "/v1/adoption" }, { surface: "Adoption panel" },
    schema({})),
  capability("CAP-47", "adoption_detail", "Adoption", "read", "authenticated_reader",
    "Read adoption detail.",
    cli("adoption detail", 0, "kind key", "adoption detail --kind K --key KEY", { remote: true }), { method: "GET", path: "/v1/adoption/detail" }, { surface: "Adoption drill-down" },
    schema({ kind: str, key: str }, ["kind", "key"])),
  capability("CAP-48", "adoption_collect", "Adoption", "write", "operator_socket",
    "Collect adoption from configured sources.",
    cli("adoption collect", 0, "products-config tokens-file first-party-file kirzner-config kirzner-token-file feeds-config posts-only pages-only now", "adoption collect [--products-config <path>] [--tokens-file <path>] [--first-party-file <path>]\n                   [--kirzner-config <path>] [--kirzner-token-file <path>] [--feeds-config <path>]\n                   [--posts-only | --pages-only] [--now <iso>]"), hostLocal, plannedUi,
    schema({}), hostLocal),
  capability("CAP-49", "host_list", "Runs & Hosts", "read", "authenticated_reader",
    "Read fleet host status.",
    cli("host list", 0, "limit", "host list [--limit N]", { remote: true }), { method: "GET", path: "/v1/hosts" }, { surface: "Fleet host readout" },
    schema({ limit: listReadLimit })),
  capability("CAP-50", "wait_list", "Runs & Hosts", "read", "authenticated_reader",
    "Read open T3 waits.",
    cli("wait list", 0, "limit", "wait list [--limit N]", { remote: true }), { method: "GET", path: "/v1/waits" }, { surface: "Wait list from health" },
    schema({ limit: listReadLimit })),
  capability("CAP-51", "pr_list", "Runs & Hosts", "read", "authenticated_reader",
    "Read linked T3 PRs. Defaults to 50 open PRs.",
    cli("pr list", 0, "state lane limit", "pr list [--state open|closed|merged|all] [--lane SLUG] [--limit N]", { remote: true }), { method: "GET", path: "/v1/prs" }, { surface: "Operations PR list" },
    schema(prReadFilters)),
  capability("CAP-52", "github_pr_list", "Runs & Hosts", "read", "authenticated_reader",
    "Read GitHub PR checks. Defaults to 50 open PRs.",
    cli("github-pr list", 0, "state lane limit", "github-pr list [--state open|closed|merged|all] [--lane SLUG] [--limit N]", { remote: true }), { method: "GET", path: "/v1/github/prs" }, { surface: "Operations PR status" },
    schema(prReadFilters)),
  capability("CAP-53", "agent_list", "Runs & Hosts", "read", "authenticated_reader",
    "List agents.",
    cli("agent list", 0, "limit", "agent list [--limit N]", { remote: true }), { method: "GET", path: "/v1/agents" }, { surface: "Fleet sessions from health" },
    schema({ limit: listReadLimit })),
  capability("CAP-54", "run_list", "Runs & Hosts", "read", "authenticated_reader",
    "List operational records. Defaults to 50 active runs. Use Semon for execution history.",
    cli("run list", 0, "active all lane limit", "run list [--active | --all] [--lane SLUG] [--limit N]", { remote: true }), { method: "GET", path: "/v1/runs" }, { surface: "Active and stalled runs" },
    schema({ active: bool, lane: str, limit: listReadLimit })),
  capability("CAP-55", "run_link_semon", "Runs & Hosts", "write", "operator_socket",
    "Link run to a Semon session.",
    cli("run link-semon", 1, "session-uid", "run link-semon <run-id> --session-uid UID"), { method: "PUT", path: "/v1/runs/:id/semon-session" }, plannedUi,
    schema({ id: str, sessionUid: str }, ["id", "sessionUid"]), { idempotent: true }),
  capability("CAP-56", "m4_hosts", "M4 Owner Controls", "read", "authenticated_reader",
    "List orchestrator hosts and capabilities.",
    cli("m4 host list", 0, "limit", "m4 host list [--limit N]", { remote: true }), { method: "GET", path: "/v1/m4/hosts" }, { surface: "Control host list" },
    schema({ limit: listReadLimit })),
  capability("CAP-57", "m4_list_projects", "M4 Owner Controls", "read", "verified_owner",
    "List projects on a host.",
    ownerOnly, { method: "GET", path: "/v1/m4/hosts/:host/projects" }, { surface: "Project selector" },
    schema({}), ownerOnly),
  capability("CAP-58", "m4_list_models", "M4 Owner Controls", "read", "verified_owner",
    "List models on a host.",
    ownerOnly, { method: "GET", path: "/v1/m4/hosts/:host/models" }, { surface: "Model selector" },
    schema({}), ownerOnly),
  capability("CAP-59", "m4_list_sessions", "M4 Owner Controls", "read", "verified_owner",
    "List live sessions on a host.",
    ownerOnly, { method: "GET", path: "/v1/m4/hosts/:host/sessions" }, { surface: "Live session list" },
    schema({}), ownerOnly),
  capability("CAP-60", "m4_operator_audit", "M4 Owner Controls", "read", "verified_owner",
    "Read operator audit.",
    ownerOnly, { method: "GET", path: "/v1/m4/audit" }, { surface: "Audit feed" },
    schema({}), ownerOnly),
  capability("CAP-61", "m4_connector_settings", "M4 Owner Controls", "read", "verified_owner",
    "Read connector credential policy.",
    ownerOnly, { method: "GET", path: "/v1/m4/settings" }, { surface: "Settings card" },
    schema({}), ownerOnly),
  capability("CAP-62", "m4_list_connector_pairings", "M4 Owner Controls", "read", "verified_owner",
    "List pending connector pairings.",
    ownerOnly, { method: "GET", path: "/v1/m4/connector-pairings" }, { surface: "Pairing queue" },
    schema({}), ownerOnly),
  capability("CAP-63", "m4_request_confirmation", "M4 Owner Controls", "write", "verified_owner",
    "Request a confirmation.",
    ownerOnly, { method: "POST", path: "/v1/m4/confirmations", altPaths: ["/v1/hayek/m4/confirmations"] }, { surface: "Confirmation step" },
    schema({}), ownerOnly),
  capability("CAP-64", "m4_resolve_decision", "M4 Owner Controls", "write", "verified_owner",
    "Resolve an owner decision (approve, defer, reject or reply).",
    ownerOnly, { method: "POST", path: "/v1/m4/decisions/:id/resolve", altPaths: ["/v1/hayek/m4/decisions/:id/resolve"] }, { surface: "Decision quick actions" },
    schema({}), ownerOnly),
  capability("CAP-65", "m4_retract_decision", "M4 Owner Controls", "write", "verified_owner",
    "Retract an owner decision.",
    ownerOnly, { method: "POST", path: "/v1/m4/decisions/:id/retract" }, plannedUi,
    schema({}), ownerOnly),
  capability("CAP-66", "m4_start_pairing", "M4 Owner Controls", "write", "verified_owner",
    "Start direct host pairing.",
    ownerOnly, { method: "POST", path: "/v1/m4/hosts/pair/start" }, { surface: "Start pairing" },
    schema({}), ownerOnly),
  capability("CAP-67", "m4_complete_pairing", "M4 Owner Controls", "write", "verified_owner",
    "Complete direct host pairing.",
    ownerOnly, { method: "POST", path: "/v1/m4/hosts/:host/pair/complete" }, { surface: "Complete pairing" },
    schema({}), ownerOnly),
  capability("CAP-68", "m4_set_full_access", "M4 Owner Controls", "write", "verified_owner",
    "Enable or revoke full host access.",
    ownerOnly, { method: "POST", path: "/v1/m4/hosts/:host/full-access" }, { surface: "Full-access toggle" },
    schema({}), ownerOnly),
  capability("CAP-69", "m4_unlink_host", "M4 Owner Controls", "write", "verified_owner",
    "Unlink host.",
    ownerOnly, { method: "POST", path: "/v1/m4/hosts/:host/unlink" }, { surface: "Unlink host" },
    schema({}), ownerOnly),
  capability("CAP-70", "m4_update_settings", "M4 Owner Controls", "write", "verified_owner",
    "Update connector credential expiry cap.",
    ownerOnly, { method: "POST", path: "/v1/m4/settings" }, { surface: "Save expiry cap" },
    schema({}), ownerOnly),
  capability("CAP-71", "m4_approve_connector_pairing", "M4 Owner Controls", "write", "verified_owner",
    "Approve connector pairing.",
    ownerOnly, { method: "POST", path: "/v1/m4/connector-pairings/approve" }, { surface: "Approve pairing" },
    schema({}), ownerOnly),
  capability("CAP-72", "m4_deny_connector_pairing", "M4 Owner Controls", "write", "verified_owner",
    "Deny connector pairing.",
    ownerOnly, { method: "POST", path: "/v1/m4/connector-pairings/deny" }, { surface: "Deny pairing" },
    schema({}), ownerOnly),
  capability("CAP-73", "m4_start_session", "M4 Owner Controls", "write", "verified_owner",
    "Start session.",
    ownerOnly, { method: "POST", path: "/v1/m4/sessions/start" }, { surface: "Start thread" },
    schema({}), ownerOnly),
  capability("CAP-74", "m4_send_session", "M4 Owner Controls", "write", "verified_owner",
    "Send to session.",
    ownerOnly, { method: "POST", path: "/v1/m4/sessions/send" }, { surface: "Send message" },
    schema({}), ownerOnly),
  capability("CAP-75", "m4_interrupt_session", "M4 Owner Controls", "write", "verified_owner",
    "Interrupt session.",
    ownerOnly, { method: "POST", path: "/v1/m4/sessions/interrupt" }, { surface: "Interrupt" },
    schema({}), ownerOnly),
  capability("CAP-76", "m4_stop_session", "M4 Owner Controls", "write", "verified_owner",
    "Stop session.",
    ownerOnly, { method: "POST", path: "/v1/m4/sessions/stop" }, { surface: "Stop" },
    schema({}), ownerOnly),
  capability("CAP-77", "m4_settle_session", "M4 Owner Controls", "write", "verified_owner",
    "Settle session.",
    ownerOnly, { method: "POST", path: "/v1/m4/sessions/lifecycle", action: "settle" }, { surface: "Settle" },
    schema({}), ownerOnly),
  capability("CAP-78", "m4_unsettle_session", "M4 Owner Controls", "write", "verified_owner",
    "Unsettle session.",
    ownerOnly, { method: "POST", path: "/v1/m4/sessions/lifecycle", action: "unsettle" }, { surface: "Unsettle" },
    schema({}), ownerOnly),
  capability("CAP-79", "m4_archive_session", "M4 Owner Controls", "write", "verified_owner",
    "Archive session.",
    ownerOnly, { method: "POST", path: "/v1/m4/sessions/lifecycle", action: "archive" }, { surface: "Archive" },
    schema({}), ownerOnly),
  capability("CAP-80", "m4_unarchive_session", "M4 Owner Controls", "write", "verified_owner",
    "Unarchive session.",
    ownerOnly, { method: "POST", path: "/v1/m4/sessions/lifecycle", action: "unarchive" }, plannedUi,
    schema({}), ownerOnly),
  capability("CAP-81", "decision_link_goal", "Decisions", "write", "operator_socket",
    "Link or clear a decision’s follow-up goal.",
    cli("decision link-goal", 1, "goal", "decision link-goal <id> --goal <goal-id|none>", { remote: true }), { method: "POST", path: "/v1/decisions/:id/follow-up-goal" }, plannedUi,
    schema({ id: str, goalId: nullable(str) }, ["id", "goalId"]), { destructive: true, idempotent: true }),
  capability("CAP-82", "lane_set", "Lanes", "write", "operator_socket",
    "Create or update a lane in the organization roster. Owner flags apply on creation. Path and repository lists use commas.",
    cli("lane set", 1, "name status role owner-agent owner-host owner-env-id owner-thread-id owner-harness group caller-thread priority parked-reason project-paths repositories silent-hours",
      "lane set <slug> [--name TEXT] [--status active|paused|archived] [--role lane|observer|memory|perception]\n         [--owner-agent ID|none] [--owner-host H] [--owner-env-id E] [--owner-thread-id T] [--owner-harness HARNESS]\n         [--group NAME|none] [--priority N] [--parked-reason TEXT|none] [--project-paths LIST] [--repositories LIST] [--silent-hours N|default]", { remote: true }),
    { method: "PUT", path: "/v1/lanes/:slug/roster" }, plannedUi,
    schema({ slug: str, name: str, status: choice(laneStatuses), role: choice(laneRoles), ownerAgentId: nullable(str),
      ownerHost: str, ownerEnvId: str, ownerThreadId: str, ownerHarness: nullable(choice(laneHarnesses)), group: nullable(str), priorityRank: integer, parkedReason: nullable({ type: "string" }),
      projectPaths: list(str), repositories: list(str), silentThresholdHours: nullable(positiveNumber) }, ["slug"])),
  capability("CAP-83", "lane_checkin", "Lanes", "read", "authenticated_reader",
    "Read lane activity, goals, checkpoints, open owner items, and thread context. OSTROM_SILENT_LANE_HOURS defaults to 24.",
    cli("lane checkin", 0, "silent-hours include-parked limit", "lane checkin [--silent-hours N] [--include-parked] [--limit N]", { remote: true }),
    { method: "GET", path: "/v1/lanes/checkin" }, plannedUi,
    schema({ silent_hours: positiveNumber, include_parked: bool, limit: listReadLimit }),
    { queryNames: { silent_hours: "silentHours", include_parked: "includeParked" } }),
  capability("CAP-84", "roster_render_peers", "Lanes", "read", "authenticated_reader",
    "Render the roster as a peers.md table.",
    cli("roster peers", 0, "limit", "roster peers [--limit N]", { remote: true }), { method: "GET", path: "/v1/roster/peers" }, plannedUi,
    schema({ limit: listReadLimit })),
  capability("CAP-85", "lane_nudge_candidates", "Lanes", "read", "authenticated_reader",
    "List silent lanes with a registered owner thread and no active runs.",
    cli("lane nudges", 0, "silent-hours limit", "lane nudges [--silent-hours N] [--limit N]", { remote: true }),
    { method: "GET", path: "/v1/lanes/nudges" }, plannedUi,
    schema({ silent_hours: positiveNumber, limit: listReadLimit }), { queryNames: { silent_hours: "silentHours" } }),
  capability("CAP-86", "hayek_submit_deep_request", "Hayek", "write", "hayek_service_token",
    "Submit an untrusted guest Deep Request for owner approval, or return the existing decision on retry.",
    hayekServiceOnly, { method: "POST", path: hayekDeepRequestsPath }, { surface: "Owner inbox" },
    schema({
      request_id: { ...str, maxLength: 128 }, workspace: { ...str, maxLength: 32 },
      caller_hash: { ...str, minLength: 16, maxLength: 64 }, request_text: { ...str, maxLength: 2048 },
      untrusted_user_input: bool, untrusted_input: bool, page_key: nullable({ ...str, maxLength: 256 }),
      thread_id: nullable({ ...str, maxLength: 128 }), created_at: nullable(str),
    }, ["request_id", "workspace", "caller_hash", "request_text"]), hayekServiceOnly),
  capability("CAP-87", "hayek_get_deep_request", "Hayek", "read", "hayek_service_token",
    "Read the decision status of a guest Deep Request.",
    hayekServiceOnly, { method: "GET", path: `${hayekDeepRequestsPath}/:request_id` },
    { status: "not_applicable", ...hayekServiceOnly },
    schema({ request_id: { ...str, maxLength: 128 } }, ["request_id"]), hayekServiceOnly),
  capability("CAP-88", "control_model_health", "Semon & Factory", "read", "authenticated_reader",
    "Read whole-system health, current shadow advisories and recent advisory history.",
    cli("control-model health", 0, "", "control-model health [--json]", { remote: true }), { method: "GET", path: "/v1/control-model/health" },
    { surface: "Analytics Health tab" }, schema({}), shadowOnly),
  capability("CAP-89", "control_model_evaluate", "Semon & Factory", "write", "operator_socket",
    "Evaluate R1–R6 and append the shadow advisory results. There is no actuation.",
    cli("control-model evaluate", 0, "", "control-model evaluate [--json]", { remote: true }),
    { method: "POST", path: "/v1/control-model/evaluate", writeAudit: "advisory_log" },
    { status: "not_applicable", ...shadowOnly }, schema({}), shadowOnly),
  capability("CAP-90", "control_model_advisories", "Semon & Factory", "read", "authenticated_reader",
    "Read the append-only shadow advisory log, newest first.",
    cli("control-model log", 0, "rule limit", "control-model log [--rule R1..R6] [--limit N] [--json]", { remote: true }),
    { method: "GET", path: "/v1/control-model/advisories" }, { surface: "Analytics Health tab, recent shadow log" },
    schema({ rule: choice(controlModelRuleIds), limit: listReadLimit }), shadowOnly),
  capability("CAP-91", "owner_log_entries", "Owner log", "read", "verified_owner",
    "Search live owner-log entries and read their linked decision IDs.",
    ownerLogOnly, { method: "GET", path: "/v1/owner-log/entries" }, ownerLogUi,
    schema({ since: str, until: str, q: str, kind: str, ids: str, cursor: str, limit: listReadLimit, includePrivate: bool }), ownerLogOnly),
  capability("CAP-92", "owner_log_entry", "Owner log", "read", "verified_owner",
    "Read a live owner-log entry and its linked decision IDs.",
    ownerLogOnly, { method: "GET", path: "/v1/owner-log/entries/:entry_id" }, ownerLogUi,
    schema({ entry_id: str, includePrivate: bool }, ["entry_id"]), ownerLogOnly),
  capability("CAP-93", "owner_log_gaps", "Owner log", "read", "verified_owner",
    "Read gaps in owner-log coverage.",
    ownerLogOnly, { method: "GET", path: "/v1/owner-log/gaps" }, ownerLogUi,
    schema({ since: str, until: str, limit: listReadLimit }), ownerLogOnly),
  capability("CAP-94", "owner_log_privacy", "Owner log", "write", "verified_owner",
    "Update an entry’s privacy in Semon.",
    ownerLogOnly, { method: "PUT", path: "/v1/owner-log/entries/:entry_id/privacy" }, ownerLogUi,
    schema({ entry_id: str, private: bool }, ["entry_id", "private"]), ownerLogOnly),
  capability("CAP-95", "owner_log_link_decision", "Owner log", "write", "verified_owner",
    "Link a live owner-log entry to an Ostrom decision.",
    ownerLogOnly, { method: "POST", path: "/v1/owner-log/entries/:entry_id/decisions/:decision_id" }, ownerLogUi,
    schema({ entry_id: str, decision_id: str }, ["entry_id", "decision_id"]), ownerLogOnly),
  capability("CAP-96", "owner_log_unlink_decision", "Owner log", "write", "verified_owner",
    "Remove an owner-log entry’s link to an Ostrom decision.",
    ownerLogOnly, { method: "DELETE", path: "/v1/owner-log/entries/:entry_id/decisions/:decision_id" }, ownerLogUi,
    schema({ entry_id: str, decision_id: str }, ["entry_id", "decision_id"]), ownerLogOnly),
  capability("CAP-97", "eta_start", "Lanes", "write", "lane_writer",
    "Start a task ETA with a server timestamp. A retry with the same initial estimate and goal returns the existing task.",
    cli("eta start", 0, "lane task est-min goal", "eta start --lane <slug> --task <id> --est-min <N> [--goal <id>] [--json]", { remote: true }),
    { method: "POST", path: "/v1/eta/start" }, etaUi,
    schema({ ...etaEstimateFields, goalId: nullable(str) }, ["lane", "taskId", "estMin"]), etaProducerOnly),
  capability("CAP-98", "eta_update", "Lanes", "write", "lane_writer",
    "Revise the current estimate for an open task.",
    cli("eta update", 0, "lane task est-min", "eta update --lane <slug> --task <id> --est-min <N> [--json]", { remote: true }),
    { method: "POST", path: "/v1/eta/update" }, etaUi,
    schema(etaEstimateFields, ["lane", "taskId", "estMin"]), etaProducerOnly),
  capability("CAP-99", "eta_done", "Lanes", "write", "lane_writer",
    "Complete a task ETA with a server timestamp. A retry with the same wait details returns the existing task.",
    cli("eta done", 0, "lane task wait-min wait-reason", "eta done --lane <slug> --task <id> [--wait-min <N> --wait-reason owner|ci|review] [--json]", { remote: true }),
    { method: "POST", path: "/v1/eta/done" }, etaUi,
    schema({ ...etaTaskFields, waitMin: nullable({ ...integer, minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
      waitReason: nullable(choice(etaWaitReasons)) }, ["lane", "taskId"]), etaProducerOnly),
  capability("CAP-100", "eta_report", "Lanes", "read", "authenticated_reader",
    "Read ostrom.eta/v1 with overdue open tasks and slip counts over the last five completions per lane.",
    cli("eta report", 0, "lane", "eta report [--lane <slug>] [--json]", { remote: true }),
    { method: "GET", path: "/v1/eta" }, etaUi, schema({ lane: str }), etaProducerOnly),
  capability("CAP-101", "identity_key_register", "Shadow Identity", "write", "operator_socket",
    "Register an Ed25519 public key for a lane on the private socket.",
    identityApiOnly, { method: "POST", path: "/v1/identity/keys" }, identityUi,
    schema({ lane: str, keyId: str, publicKeySpkiB64: str, agentId: str }, ["lane", "keyId", "publicKeySpkiB64"]), identityApiOnly),
  capability("CAP-102", "identity_key_revoke", "Shadow Identity", "write", "operator_socket",
    "Revoke an active lane key on the private socket.",
    identityApiOnly, { method: "POST", path: "/v1/identity/keys/:keyId/revoke" }, identityUi,
    schema({ keyId: str }, ["keyId"]), identityApiOnly),
  capability("CAP-103", "identity_key_list", "Shadow Identity", "read", "authenticated_reader",
    "List registered lane public keys and their status.",
    identityApiOnly, { method: "GET", path: "/v1/identity/keys" }, identityUi,
    schema({ lane: str, status: choice(["active", "revoked"]) }), identityApiOnly),
  capability("CAP-104", "identity_shadow_summary", "Shadow Identity", "read", "authenticated_reader",
    "Read ostrom.identity-shadow/v1 attribution counts over 24 hours and seven days.",
    identityApiOnly, { method: "GET", path: "/v1/identity/shadow" }, identityUi, schema({}), identityApiOnly),
  capability("CAP-105", "lane_move", "Lanes", "write", "lane_owner",
    "Move an ordinary lane to a T3 thread and record its previous owner.",
    cli("lane move", 1, "to harness", "lane move <slug> --to t3:<host>/<env>/<thread> [--harness claude|codex|antigravity]", { remote: true }),
    { method: "POST", path: "/v1/lanes/:slug/move", writeAudit: "audit_log" }, plannedUi,
    schema(laneMoveFields, ["slug", "to"])),
  capability("CAP-106", "roster_snapshot", "Lanes", "read", "authenticated_reader",
    "Read the versioned roster snapshot as raw JSON, with optional ETag revalidation.",
    cli("roster snapshot", 0, "if-none-match", "roster snapshot [--if-none-match ETAG]", { remote: true }),
    { method: "GET", path: "/v1/roster/snapshot" }, snapshotUi, schema({}), snapshotTransport),
  capability("CAP-107", "owner_lane_create", "Lanes", "write", "verified_owner",
    "Create a lane using a verified Cloudflare Access owner assertion.",
    ownerOnly, { method: "POST", path: "/v1/m4/lanes" }, plannedUi, schema(laneCreateFields, ["slug", "name"]), ownerOnly),
  capability("CAP-108", "owner_lane_move", "Lanes", "write", "verified_owner",
    "Move a lane using a verified Cloudflare Access owner assertion.",
    ownerOnly, { method: "POST", path: "/v1/m4/lanes/:slug/move" }, plannedUi, schema(laneMoveFields, ["slug", "to"]), ownerOnly),
  capability("CAP-109", "owner_lane_status", "Lanes", "write", "verified_owner",
    "Change a lane status using a verified Cloudflare Access owner assertion.",
    ownerOnly, { method: "POST", path: "/v1/m4/lanes/:slug/status" }, plannedUi,
    schema({ slug: str, status: choice(laneStatuses) }, ["slug", "status"]), ownerOnly),
  capability("CAP-110", "owner_lane_group", "Lanes", "write", "verified_owner",
    "Change a lane group using a verified Cloudflare Access owner assertion.", ownerOnly,
    { method: "POST", path: "/v1/m4/lanes/:slug/group" }, plannedUi, schema({ slug: str, group: nullable(str) }, ["slug", "group"]), ownerOnly),
  capability("CAP-111", "message_send", "Messages", "write", "lane_owner",
    "Send a durable lane inbox message.", cli("message send", 0, "to kind re eta client-request-id body", "message send --to <lane-slug> --kind <kind> [--re <id>] [--eta <ISO-8601>] [--client-request-id <key>] [--body <text>]", { remote: true }),
    { method: "POST", path: "/v1/messages/send", writeAudit: "audit_log" }, plannedUi, schema({ to: str, kind: str, reId: str, eta: str, clientRequestId: str, body: str }, ["to", "kind", "body"])),
  capability("CAP-112", "message_ack", "Messages", "write", "lane_owner",
    "Acknowledge a lane inbox message.", cli("message ack", 1, "", "message ack <id>", { remote: true }),
    { method: "POST", path: "/v1/messages/:id/ack", writeAudit: "audit_log" }, plannedUi, schema({ id: str }, ["id"])),
  capability("CAP-113", "message_list", "Messages", "read", "authenticated_reader",
    "List lane inbox messages.", cli("message list", 0, "inbox unread lane status limit", "message list [--inbox] [--unread] [--lane <slug>] [--status queued|leased|acked|dead] [--limit <N>]", { remote: true }),
    { method: "GET", path: "/v1/messages" }, plannedUi, schema({ inbox: bool, unread: bool, lane: str, status: choice(["queued", "leased", "acked", "dead"]), limit: positiveInt })),
  capability("CAP-114", "manager_pause", "Messages", "write", "operator_socket",
    "Pause inbox routing for a lane and wait for its in-flight sends to settle.",
    cli("manager pause", 1, "", "manager pause <slug> [--json]"),
    { method: "POST", path: "/v1/managers/:slug/pause", writeAudit: "audit_log" }, plannedUi, schema({ slug: str }, ["slug"]), managerSocketOnly),
  capability("CAP-115", "manager_resume", "Messages", "write", "operator_socket",
    "Resume inbox routing for a lane.",
    cli("manager resume", 1, "", "manager resume <slug> [--json]"),
    { method: "POST", path: "/v1/managers/:slug/resume", writeAudit: "audit_log" }, plannedUi, schema({ slug: str }, ["slug"]), managerSocketOnly),
  capability("CAP-116", "product_list", "Products", "read", "authenticated_reader",
    "List product cards.", cli("product list", 0, "", "product list", { remote: true }),
    { method: "GET", path: productsPath }, plannedUi, schema({})),
  capability("CAP-117", "product_show", "Products", "read", "authenticated_reader",
    "Read a product card by ID.", cli("product show", 1, "", "product show <id>", { remote: true }),
    { method: "GET", path: productItemPath }, plannedUi, schema({ id: str }, ["id"])),
  capability("CAP-118", "weekly_plan_list", "Weekly Plans", "read", "authenticated_reader",
    "List weekly lane plan drafts for a UTC week.",
    cli("plan list", 0, "week lane limit cursor", "plan list --week DATE [--lane SLUG] [--limit N] [--cursor CURSOR]", { remote: true }),
    { method: "GET", path: weeklyPlansPath }, plannedUi,
    schema({ week: str, lane: str, limit: { ...positiveInt, maximum: weeklyPlanPageLimit }, cursor: str }, ["week"])),
  capability("CAP-119", "weekly_plan_show", "Weekly Plans", "read", "authenticated_reader",
    "Read a weekly lane plan or an exact revision.",
    cli("plan show", 1, "revision", "plan show <id> [--revision ID]", { remote: true }),
    { method: "GET", path: weeklyPlanItemPath }, plannedUi, schema({ id: str, revision: str }, ["id"])),
  capability("CAP-120", "weekly_plan_draft", "Weekly Plans", "write", "operator_socket",
    "Append a pending weekly lane plan revision.",
    cli("plan draft", 0, "stdin-json", "plan draft --stdin-json"),
    { method: "POST", path: weeklyPlansPath, writeAudit: "revision_history" }, plannedUi,
    schema({ lane: str, weekStart: str, expectedRevisionId: nullable(str), author: str, requestId: str, changeReason: str,
      objective: str, scopeRefs: list(str), keyResults: list({ type: "object" }) },
    ["lane", "weekStart", "expectedRevisionId", "author", "requestId", "changeReason", "objective", "keyResults"]),
    { exception: "E26", reason: scopedExceptions.E26.reason }),
  capability("CAP-121", "current_state", "Lanes", "read", "authenticated_reader",
    "Read the canonical current-state audit and data-gap report.",
    cli("current state", 0, "as-of", "current state [--as-of ISO_TIMESTAMP]", { remote: true }),
    { method: "GET", path: "/v1/current-state" }, plannedUi, schema({ as_of: str }, []), { queryNames: { as_of: "asOf" } }),
];

interface LifecycleCommand {
  cli: CliCapability;
  platformOnly?: true;
  unifiedOnly?: true;
  exception?: ExceptionId;
  description?: string;
  capabilityIds?: readonly CapabilityId[];
}

export const lifecycleCommands: readonly LifecycleCommand[] = [
  { cli: cli("serve", 0, "hosts-config tokens-dir connector-listen connector-host http-listen http-tokens-file github-poll-ms semon-bin tracked-repos-file t3-state-db local-host-id repo-merge-poll-ms owner-interaction-poll-ms", "daemon serve [--socket <path>] [--db <path>] [--hosts-config <path>] [--tokens-dir <path>]\n               [--connector-listen <loopback:port>] [--connector-host <hostname[,hostname...]>]\n               [--http-listen <loopback:port> --http-tokens-file <path>]\n               [--github-poll-ms N] [--semon-bin <path>]\n               [--tracked-repos-file <path>] [--t3-state-db <path>] [--local-host-id ID]\n               [--repo-merge-poll-ms N] [--owner-interaction-poll-ms N]", { aliases: ["daemon serve"] }), exception: "E02", description: "Start the platform API and pollers." },
  { cli: cli("dashboard", 0, "port host read-only public-url token-file cf-access-team-domain cf-access-aud hayek-cf-access-aud allowed-decision-origins review-dir owner-log-db owner-log-dsn-file", "daemon dashboard [--socket <path>] [--port <port>]  (default 0: pick an available port)\n                   [--host <ip>] [--read-only]\n                   [--public-url <https://...> [--token-file <path>]\n                    [--cf-access-team-domain <https://...> --cf-access-aud <audience>]\n                    [--hayek-cf-access-aud <audience>]\n                    [--allowed-decision-origins <https://origin[,https://origin...]>]]\n                   [--review-dir <path>] [--owner-log-db <path>] [--owner-log-dsn-file <path>]\n                   (allowed decision origins default to OSTROM_ALLOWED_DECISION_ORIGINS; OSTROM_REVIEW_DIR overrides the review directory default)", { aliases: ["daemon dashboard"] }), exception: "E03", description: "Serve the dashboard proxy." },
  { cli: cli("status-mcp", 0, "public-url port state-dir oauth-dsn-file", "daemon status-mcp --public-url <https://...> [--socket <path>] [--port 0] [--state-dir <path>] [--oauth-dsn-file <path>]", { aliases: ["daemon status-mcp"] }), exception: "E04", description: "Start the sanitized OAuth status MCP transport." },
  { cli: cli("token create", 0, "id scopes tokens-file tenant lane owner-host reminder-sources owner-interaction-hosts", "token create --id <consumer-id> --scopes <scope[,scope...]> --tokens-file <path> [--tenant <tenant-id>] [--lane <slug> | --owner-host <host-id>] [--reminder-sources <source[,source...]>] [--owner-interaction-hosts <host-id[,host-id...]>]"), exception: "E02", description: "Save an HTTP token hash and print the bearer token once." },
  { cli: cli("mcp", 0, "local", "mcp [--db <path> | --socket <path>] [--local]"), exception: "E04", description: "Start the operator MCP server over stdio." },
  { cli: cli("status-mcp-approve", 0, "state-dir ttl-sec oauth-dsn-file", "daemon status-mcp-approve [--state-dir <path>] [--oauth-dsn-file <path>] [--ttl-sec 600]", { aliases: ["daemon status-mcp-approve"] }), exception: "E05", description: "Mint an approval for an external status connector." },
  { cli: cli("auth t3", 1, "pairing-code browser hosts-config tokens-dir", "auth t3 <host-id> --pairing-code <code> [--hosts-config <path>] [--tokens-dir <path>]"), exception: "E07", description: "Save a T3 read credential.", platformOnly: true },
  { cli: cli("decision outbox-auth", 0, "t3-url t3-oauth-origin t3-token-path callback-port timeout-sec", "decision outbox-auth [--t3-url URL] [--t3-oauth-origin ORIGIN] [--t3-token-path PATH]\n                       [--callback-port PORT] [--timeout-sec SEC]"), exception: "E09", description: "Authorize decision outbox delivery." },
  { cli: cli("decision outbox-revoke", 0, "t3-url t3-oauth-origin t3-token-path", "decision outbox-revoke [--t3-url URL] [--t3-oauth-origin ORIGIN] [--t3-token-path PATH]"), exception: "E09", description: "Revoke decision outbox delivery credentials." },
  { cli: cli("owner-interactions collect", 0, "host t3-db pilot-attempts", "rollup interactions collect --host HOST_ID [--t3-db <path>] [--pilot-attempts]", { aliases: ["rollup interactions collect"] }), exception: "E14", description: "Collect local owner interaction telemetry." },
  { cli: cli("owner-interactions record-rollup", 0, "stdin-json", "rollup interactions record --stdin-json", { aliases: ["rollup interactions record"] }), exception: "E14", description: "Record owner interaction telemetry." },
  { cli: cli("pilot-attempts record", 0, "stdin-json", "rollup pilot-attempts record --stdin-json", { aliases: ["rollup pilot-attempts record"] }), exception: "E14", description: "Record Worker pilot telemetry." },
  { cli: cli("spend record-rollup", 0, "rollup", "spend record-rollup --rollup JSON"), exception: "E14", description: "Record a spend rollup." },
  { cli: cli("spend record-digest-cost", 0, "stdin-json", "spend record-digest-cost --stdin-json"), exception: "E14", description: "Record a Semon digest cost report." },
  { cli: cli("spend record-pricing-pilot", 0, "stdin-json", "spend record-pricing-pilot --stdin-json"), exception: "E14", description: "Record a Semon pricing pilot report." },
  { cli: cli("goal-self set", 1, "thread statement metric target current unit week plan approved-decision metric-source", "goal-self set <slug> --thread <threadId> --statement TEXT --metric NAME --target N\n                       [--current N] [--unit TEXT] [--week YYYY-MM-DD] [--plan JSON] [--approved-decision ID] [--metric-source TEXT]", { remote: true }), capabilityIds: ["CAP-10"] },
  { cli: cli("goal-self complete", 1, "thread week current", "goal-self complete <slug> --thread <threadId> [--week YYYY-MM-DD] [--current N]", { remote: true }), capabilityIds: ["CAP-11"] },
  { cli: cli("goal-self --stdin-json", 0, "", "goal-self --stdin-json", { remote: true }), capabilityIds: ["CAP-10", "CAP-11"] },
  { cli: cli("decision-self --stdin-json", 0, "", "decision-self --stdin-json"), capabilityIds: ["CAP-18", "CAP-19"] },
  { cli: cli("checkpoint show", 1, "", "checkpoint show <id>", { remote: true }), capabilityIds: ["CAP-22"], description: "Read one checkpoint by ID." },
  { cli: cli("checkpoint-self --stdin-json", 0, "", "checkpoint-self --stdin-json"), capabilityIds: ["CAP-23"] },
  { cli: cli("announcement-self --stdin-json", 0, "", "announcement-self --stdin-json"), capabilityIds: ["CAP-24", "CAP-25", "CAP-26"] },
  { cli: cli("connect", 0, "", "connect --help (operator and systemd use only)"), exception: "E08", description: "Pair or renew the outbound connector.", unifiedOnly: true },
  { cli: cli("connect --daemon", 0, "", "connect --daemon"), exception: "E06", description: "Run the outbound connector process.", unifiedOnly: true },
  { cli: cli("connector check", 0, "", "connector check"), exception: "E08", description: "Check outbound connector configuration.", unifiedOnly: true },
  { cli: cli("telegram", 0, "", "telegram --help (loopback trial)"), exception: "E10", description: "Open the Telegram loopback trial CLI.", unifiedOnly: true },
];

export const httpExceptions = [
  { method: "GET", path: "/v1/health", exception: "E13" },
  { method: "GET", path: "/v1/ready", exception: "E13" },
  { method: "GET", path: "/v1/metrics", exception: "E13" },
  { method: "GET", path: "/v1/dashboard/recent", exception: "E25" },
  { method: "POST", path: "/v1/dashboard/recent/seen", exception: "E25" },
  { method: "GET", path: "/v1/operator/telegram/deliveries", exception: "E10" },
  { method: "POST", path: "/v1/owner-interactions/rollups", exception: "E14" },
  { method: "POST", path: "/v1/owner-interactions/rollup", exception: "E14" },
  { method: "POST", path: "/v1/pilot-attempts", exception: "E14" },
  { method: "POST", path: "/v1/spend/rollups", exception: "E14" },
  { method: "POST", path: "/v1/spend/pricing-pilot", exception: "E14" },
  { method: "POST", path: "/v1/spend/digest-cost", exception: "E14" },
  { method: "POST", path: "/v1/github/merged-prs", exception: "E15" },
  { method: "POST", path: "/v1/adoption/snapshots", exception: "E15" },
  { method: "POST", path: "/v1/adoption/published-posts", exception: "E15" },
  { method: "POST", path: "/internal/adoption/collect-kirzner", exception: "E15" },
  { method: "POST", path: "/internal/adoption/collect-feeds", exception: "E15" },
] as const satisfies readonly (HttpCapability & { exception: ExceptionId })[];

const byId = new Map(capabilities.map((entry) => [entry.id, entry]));

function lifecycleDescription(entry: LifecycleCommand): string {
  return entry.description ?? entry.capabilityIds?.map((id) => byId.get(id)!.description).join(" ") ?? "";
}

export function buildCliRegistry() {
  const commands = new Map<string, CliCapability>();
  const aliases = new Map<string, string>();
  const remoteCommands = new Set<string>();
  const help: { syntax: string; description: string; platformOnly?: true; unifiedOnly?: true }[] = [];
  function register(spec: CliCapability, description: string, visibility?: Pick<LifecycleCommand, "platformOnly" | "unifiedOnly">) {
    if (!visibility?.unifiedOnly && !commands.has(spec.command)) commands.set(spec.command, spec);
    for (const alias of spec.aliases ?? []) aliases.set(alias, spec.command);
    if (spec.remote) remoteCommands.add(spec.command);
    help.push({ ...visibility, syntax: spec.syntax, description });
  }
  for (const entry of capabilities) {
    if ("command" in entry.cli) register(entry.cli, entry.description);
  }
  for (const entry of lifecycleCommands) register(entry.cli, lifecycleDescription(entry), entry);
  function renderUsage(program: "ostrom" | "ostrom-platform"): string {
    const lines = help
      .filter((item) => program === "ostrom" ? !item.platformOnly : !item.unifiedOnly)
      .map(({ syntax, description }) => `  ${syntax}\n    ${description}`);
    const version = program === "ostrom" ? "  version [--json]\n    Show the local checkout version without connecting to the platform service.\n" : "";
    return `usage: ${program} [--db <path> | --socket <path> | --api-url <url> --token-file <path>] [--json] <command>\n\n${version}${lines.join("\n")}\n\nDecision categories: ${decisionCategories.join(", ")}`;
  }
  return { commands, aliases, remoteCommands, renderUsage };
}

type McpScope = "public_status" | "operator";
export function mcpToolDefinitions(scope: McpScope) {
  const catalog = scope === "public_status" ? [...capabilities].sort((a, b) => {
    const order = ({ mcp }: Capability) => "publicOrder" in mcp ? mcp.publicOrder ?? 0 : 0;
    return order(a) - order(b);
  }) : capabilities;
  return catalog.flatMap(({ mcp, description, inputSchema }) => {
    if ("exception" in mcp || (scope === "public_status" && !mcp.publicStatus)) return [];
    return [{
      name: (scope === "public_status" ? mcp.publicTool : undefined) ?? mcp.tool,
      description, annotations: mcp.annotations,
      inputSchema: (scope === "public_status" ? mcp.publicInput : undefined) ?? inputSchema,
    }];
  });
}

export function resolveCapabilityRoute(method: CapabilityMethod, route: string) {
  const separator = route.indexOf(" ");
  return separator === -1 ? { method, path: route } : {
    method: route.slice(0, separator) as CapabilityMethod, path: route.slice(separator + 1),
  };
}

export function capabilityRoutes(http: HttpCapability): ReturnType<typeof resolveCapabilityRoute>[] {
  return [http.path, ...http.altPaths ?? []].map((route) => resolveCapabilityRoute(http.method, route));
}

export function routePattern(path: string) {
  const pattern = path.split("/").map((segment) => segment.startsWith(":")
    ? "([^/]+)" : segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("/");
  return new RegExp(`^${pattern}$`);
}

const writeRoutes = capabilities.flatMap((entry) => {
  if (entry.mode !== "write" || "exception" in entry.http) return [];
  const { action, writeAudit } = entry.http;
  return capabilityRoutes(entry.http).map(({ method, path }) => ({
    method, pattern: routePattern(path), id: entry.id, name: entry.name, action, writeAudit,
  }));
});

export function matchCapabilityWrite(method: string | undefined, path: string, action?: unknown) {
  const pathname = path.split("?", 1)[0]!;
  const matches = writeRoutes.flatMap((entry) => {
    if (entry.method !== method) return [];
    const match = entry.pattern.exec(pathname);
    return match === null ? [] : [{ capabilityId: entry.id, capabilityName: entry.name, action: entry.action, target: match[1],
      writeAudit: entry.writeAudit }];
  });
  return matches.find((match) => match.action === action) ?? matches[0];
}

export function capabilityScorecard() {
  return (["cli", "mcp", "http", "ui"] as const).map((surface) => {
    const scored = capabilities.filter((entry) => !("exception" in entry[surface]));
    const covered = scored.filter((entry) => surface !== "ui" || "surface" in entry.ui).length;
    return { surface, covered, eligible: scored.length, scoped: capabilities.length - scored.length };
  });
}

export function renderCapabilityReferenceMarkdown() {
  const cell = (value: string) => value.replaceAll("|", "\\|").replaceAll("\n", "<br>");
  const label = (value: string) => `\`${cell(value)}\``;
  const scorecard = capabilityScorecard().map(({ surface, covered, eligible, scoped }) =>
    `| ${{ cli: "CLI", mcp: "Operator MCP", http: "HTTP API", ui: "UI" }[surface]} | ${covered}/${eligible} | ${scoped} |`);
  const rows = capabilities.map((entry) => {
    const { id, domain, name, mode, permission, access, description, cli, mcp, http, ui } = entry;
    return `| ${id} | ${domain} | ${label(name)} | ${mode} | ${label(permission)} | ${access.tier} | ${access.binding} | ${access.operation} | ${cell(description)} | ${"exception" in cli ? cli.exception : cli.syntax.split("\n").map(label).join("<br>")} | ${"exception" in mcp ? mcp.exception : label(mcp.tool)} | ${"exception" in http ? http.exception : capabilityRoutes(http).map(({ method, path }) => label(`${method} ${path}`)).join("<br>")} | ${"surface" in ui ? cell(ui.surface) : ui.exception ?? ui.status} |`;
  });
  return [
    "# Platform capability reference", "",
    "Generated from `src/platform/capabilities.ts` by `npm run docs:capabilities`.", "",
    "## Coverage", "", "| Interface | Coverage | Scoped rows |", "| --- | ---: | ---: |", ...scorecard, "",
    "The external OAuth MCP listener serves five sanitized, read-only tools. The operator MCP uses the private socket, an explicit database, the configured SSH transport, or authenticated loopback HTTP.",
    "Operator MCP serves read-only tools by default and gates write tools behind `OSTROM_MCP_WRITES=1` until verified Manager identity is in place.",
    "Enable loopback HTTP on the daemon with `--http-listen 127.0.0.1:<port> --http-tokens-file <path>` (IPv6 uses `[::1]:<port>`). The registry requires mode 0600 and stores token hashes and scopes. Send SIGHUP to reload an updated registry.",
    "Use `ostrom token create` to provision a token. Save its stdout to a regular mode 0600 file owned by the consumer. Set `OSTROM_API_URL` and `OSTROM_API_TOKEN_FILE` for CLI or `ostrom mcp`. The CLI also accepts `--api-url` and `--token-file`; use the environment for the API credential when a command has its own `--token-file` option.",
    "An API URL selects HTTP exclusively. Give stdio MCP a read-scoped token when its process has no access to the platform database or private socket. The daemon requires the `lane-write` scope for routine lane writes and reserves authority operations for the private socket.",
    "Configure `OSTROM_SEMON_BASE_URL` and `OSTROM_SEMON_TOKEN_FILE` on the API host to enable Semon sync through MCP. Goal drift uses the host’s `OSTROM_GOAL_DRIFT_CONFIG`.",
    "",
    "The owner-log API uses the HTTPS origin in `OSTROM_SEMON_OWNER_LOG_URL` and a mode 0600 JSON file containing a bearer token at `OSTROM_SEMON_OWNER_LOG_TOKEN_FILE`. The dashboard uses the platform database at its default path. Set `--owner-log-db` to the daemon's database path if it uses a custom path.",
    "Private reads and mutations require the platform process and the agent session directory to have different Unix owners. The directory comes from `OSTROM_AGENT_SESSION_DIR`, then `T3CODE_HOME`, then `~/.t3`. Until custody is ready, verified dashboard users can read non-private entries and gaps. The socket serves non-private reads only when custody is ready and the socket is owned by the platform process with mode 0600.",
    "Dashboard mutations require the dashboard's own origin. Every owner-log response uses `Cache-Control: no-store`. Entry freshness comes from Semon's `latestCapturedAt`.",
    "",
    "Default human-facing platform CLI reads are capped at 20 KiB of stdout in text and JSON. The machine ingestion commands `spend query-semon` and `owner-interactions collect` write their complete JSON payloads without byte-cap truncation, preserving all daily and hourly buckets and all records. Lists that offer `--limit` generally request 20 rows, with 50 for PRs and runs and 10 per lane-detail section.",
    "The CLI reports any byte-cap shortening on stderr. An explicit `--limit` requests that many rows without the default byte cap. Use `status --full` for the complete health response.",
    "Using `ostrom checkpoint list --ref ID` over a Unix socket or HTTP requires an Ostrom platform daemon that supports the `ref` filter on `GET /v1/checkpoints`. The CLI fails if the daemon returns an invalid list or any checkpoint with a missing or different `refId`. The restricted dashboard reader rejects requests with the `ref` filter.",
    "",
    "The `ostrom.eta/v1` report flags tasks past 1.5 times their initial estimate and lanes with at least three slips among their last five completed tasks. Both use elapsed time, with any recorded wait shown separately. Use `ostrom eta report --json` for the complete payload.",
    "",
    "`ostrom roster snapshot` writes the raw `ostrom-roster/v1` JSON from the API. It uses a 5-second timeout and accepts up to 40,960 response bytes. Supply `--if-none-match` to revalidate an ETag. The command exits 0 for a snapshot, 3 for an unchanged snapshot, 2 for invalid usage, and 1 for transport or response errors.",
    "Lane slugs are immutable. Use `ostrom lane move` to change ownership. Creating, moving, or changing the status of a lane with the `chief-of-staff` or `coordinator` slug or the `chief_pm` or `coordinator` role requires a verified Cloudflare Access owner assertion on an M4 lane route.",
    "", "## Weekly lane plan drafts", "",
    "Use `ostrom plan draft --stdin-json` on the private socket or send the same JSON to `POST /v1/plans` over that socket. Set `lane` to the roster slug and `weekStart` to a Monday UTC date. Pass `expectedRevisionId: null` for a new plan, or the current proposed revision ID for an edit. Supply an `author` label, `requestId`, and `changeReason` with the `objective` and ordered `keyResults`. Optional `scopeRefs` hold commitment or scope references.",
    "",
    "The draft write takes a SQLite writer lock with `BEGIN IMMEDIATE` before checking the current revision and appends in the same transaction. A stale predecessor returns HTTP 409, including when a different request has already created the first revision. A retry with the same normalized input and change reason returns the original revision, even if the head has advanced. The pair `(author, requestId)` is shared across plans. The caller supplies `author` for attribution only. Any approval would require separate verified evidence of who approved it.",
    "",
    "Each key result has an `id`, `title`, `metricName`, `metricUnit`, numeric `target`, `comparison` (`>=`, `<=`, `=`, `>`, or `<`), and `evidence` definition or source. Use `evidenceCheckDate` for the planned UTC date or null if unknown. Optional `goalId` and `checkpointId` link existing records. A `declaredCurrent` value includes a number in `value`, an `observedAt` timestamp, and a `source` or linked checkpoint. The revision carries the declared value and reports measured progress as unknown.",
    "",
    "Drafts stay pending. Use `ostrom plan list --week YYYY-MM-DD` with a Monday UTC date to retrieve plan heads. Pass `nextCursor` to `--cursor` for the next page, and restart the list after a generation conflict. Use `ostrom plan show <id> --revision ID` to retrieve the revision's canonical content, schema version, SHA-256 digest and draft attribution.",
    "",
    "Version 1 hashes the UTF-8 bytes of compact, code-ordered JSON from `JSON.stringify` and returns lowercase hexadecimal. Version 1 does not use RFC 8785 (JCS) key sorting. The serializer builds the envelope and nested objects in the field order defined in [weekly-plans.ts](../src/platform/weekly-plans.ts), regardless of input key order. It preserves array order and string content, defaults omitted `scopeRefs` to an empty array, renders missing nullable key-result fields as `null`, normalizes numeric `-0` to `0`, and converts `observedAt` to ISO UTC with milliseconds. The digest covers the normalized content, including the schema version, plan, revision, lane and predecessor IDs. Draft attribution, the request ID, the change reason and the creation timestamp are stored separately.",
    "",
    "Schema 59 adds two plan tables. To roll back to a schema 58 daemon and retain draft history, follow the [stopped database-copy procedure](running.md#prepare-a-stopped-rollback-from-schema-58-to-57) with source version 59 and target version 58. Remove only marker 59 from the prepared copy and keep both plan tables, indexes and triggers. Restore that copy using the standard rollback script. Reapplying schema 59 retains the existing plan identities and revisions. Schema 60 adds alert-condition state; roll back to schema 59 with the [schema-60 procedure](running.md#prepare-a-stopped-rollback-from-schema-60-to-59), removing only marker 60 and retaining alert rows. Reapplying schema 60 preserves that state.",
    "",
    "## Shadow identity", "",
    "Register keys on the private socket with `POST /v1/identity/keys`. Supply the lane slug as `lane`, the base64 Ed25519 DER SubjectPublicKeyInfo as `publicKeySpkiB64`, and its lowercase SHA-256 hex digest prefixed with `ed25519-` as `keyId`. The optional `agentId` is reserved for future binding. A lane can have multiple active keys during rotation. Revoke an old key with `POST /v1/identity/keys/:keyId/revoke`. The read endpoint accepts optional `lane` and `status` filters.",
    "",
    "Sign the following eight UTF-8 lines with Ed25519. Join them with LF and omit a trailing LF.",
    "",
    "```text",
    "ostrom-write-intent/v1",
    "<AUDIENCE>",
    "<METHOD>",
    "<PATH_AND_QUERY>",
    "<BODY_SHA256_HEX>",
    "<TIMESTAMP>",
    "<NONCE>",
    "<KEY_ID>",
    "```", "",
    "The audience is the configured instance ID (`OSTROM_INSTANCE_ID`, default `ostrom-platform`). Use the uppercase method, the exact request target as sent including any query and percent-encoding, and the lowercase SHA-256 hex digest of the raw body bytes. Hash zero bytes for an empty body.",
    "Send the signing key ID, Unix timestamp in decimal seconds without leading zeros, 32-character lowercase hex nonce, and standard base64 signature as single values in `X-Ostrom-Key-Id`, `X-Ostrom-Timestamp`, `X-Ostrom-Nonce`, and `X-Ostrom-Signature`. The allowed clock skew is 300 seconds. The server remembers accepted key and nonce pairs in memory for 10 minutes, with replay tracking reset by a restart.",
    "",
    "`GET /v1/identity/shadow` counts observed capability write audits, including failed writes, over 24 hours and seven days. Historical audits without shadow data are excluded. Existing authorization and write outcomes apply independently of signature verification. The audit stores the shadow status, key ID, and registered lane ID.",
    "",
    "To roll back to a v51 daemon, stop the daemon and back up the database. Run `DELETE FROM platform_schema_version WHERE version = 52;` before starting v51. Keep the key registry and audit columns in place. Reapplying v52 preserves the keys and attribution history.",
    "", "## Capabilities", "",
    "| ID | Domain | Name | Mode | Permission | Tier | Binding | Operation | Description | CLI | Operator MCP | HTTP API | UI |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |", ...rows, "",
    "## External OAuth MCP tools", "", "| Tool | Description |", "| --- | --- |",
    ...mcpToolDefinitions("public_status").map(({ name, description }) => `| ${label(name)} | ${cell(description)} |`), "",
    "## Lifecycle and compatibility commands", "", "| CLI | Description | Scope |", "| --- | --- | --- |",
    ...lifecycleCommands.map((entry) =>
      `| ${entry.cli.syntax.split("\n").map(label).join("<br>")} | ${cell(lifecycleDescription(entry))} | ${entry.exception ?? entry.capabilityIds?.join(", ")} |`),
    "", "## Scoped exceptions", "", "| ID | Surface | Rationale |", "| --- | --- | --- |",
    ...Object.entries(scopedExceptions).map(([id, { surface, reason }]) => `| ${id} | ${cell(surface)} | ${cell(reason)} |`), "",
  ].join("\n");
}
