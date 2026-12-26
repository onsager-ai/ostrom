import { chmodSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir, userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

import { syncFeedPublications, syncKirznerAdoption } from "./adoption.ts";
import { availabilityReader } from "./availability.ts";
import { spendRollupPaused } from "./spend-rollup-status.ts";
import { readBudgetsAndSpend, readSpendSummary } from "./budget-observer.ts";
import { readCurrentStateAudit } from "./current-state.ts";
import { readPlatformBuild, unknownBuild, type PlatformBuild } from "./build.ts";
import { callerIdentityFields, matchCapabilityWrite, routePattern } from "./capabilities.ts";
import type { CapabilityMethod as Method } from "./capabilities.ts";
import { cloudflareAccessVerifier } from "./cloudflare-access.ts";
import type { AccessClaims, CloudflareAccessOptions } from "./cloudflare-access.ts";
import { isReadOnlyDashboardRoute } from "./dashboard-read-routes.ts";
import {
  projectDashboardAdoption, projectDashboardAvailability, projectDashboardCheckpoint, projectDashboardDecision,
  projectDashboardFreshness, projectDashboardGoal, projectDashboardHealth, projectDashboardHost,
  projectDashboardLane, projectDashboardLaneDetail, projectDashboardLaneTimeline, projectDashboardPr, projectDashboardRecent,
  projectDashboardSemon,
} from "./dashboard-read-projection.ts";
import { spendMethodShares } from "./dashboard-spend.ts";
import { ConnectorError, ConnectorHub, parseConnectorListen, startConnectorEdgeServer } from "./connector-edge.ts";
import { loadOrCreateServerSigningKey, sha256Hex } from "./connector-protocol.ts";
import { defaultConnectorT3TokenPath, loadLaneDisplayMetadata, platformDeployment } from "./config.ts";
import { defaultLocalT3Url, readPrivateConnectorFile } from "./connector-state.ts";
import { readControlModelHealth, recordControlModelEvaluation } from "./control-model-health.ts";
import { controlModelWindowMs } from "./control-model-rules.ts";
import { startDecisionOutbox } from "./decision-outbox.ts";
import { decisionAuditMismatch, decisionReadRoute, decisionWriteRoute } from "./decisions-routes.ts";
import { startLaneInboxRouter } from "./lane-inbox-router.ts";
import type { LaneInboxStatus } from "./lane-inbox.ts";
import { generateOwnerDigest, isDigestWindow } from "./digest.ts";
import { GoalDriftConfigError, GoalDriftJudgeError, runGoalDriftAudit } from "./goal-drift.ts";
import {
  hayekAssertionHeader, hayekDecisionActionAllowed, hayekDeepRequestIdPattern, hayekDeepRequestPath, hayekDeepRequestsPath,
  hayekPrefix, hayekRequestIdHeader, hayekRouteMethod, hayekServiceAssertionHeader, hayekServiceIdentity, hayekWriteBodyLimit,
  mapDeepRequestStatus,
} from "./hayek-routes.ts";
import { alertSource, hostIncidentTitle, laneAlerts, hostMetricsReader } from "./host-metrics.ts";
import { loopbackAccess } from "./http-routes.ts";
import { GroupMessagePolicyError } from "./group-policy.ts";
import { authenticateHttpToken, loadHttpTokens, parseHttpApiUrl, parseHttpListen, readHttpClientToken } from "./http-tokens.ts";
import type { HttpToken } from "./http-tokens.ts";
import { createIdentityShadowVerifier } from "./identity-shadow.ts";
import { readLaneDetail } from "./lane-detail.ts";
import { M4BusyError, M4Control, dashboardOriginHeader, decisionRequestOrigin, isM4LaneWriteRoute, isOwnerDecisionWrite } from "./m4-control.ts";
import { dispatchM4Route } from "./m4-routes.ts";
import { M4WritePolicyError, createServerWritePolicyConfig, verifyDecisionOwner, verifyOwnerActor } from "./m4-write-policy.ts";
import type { M4Dispatch } from "./m4-routes.ts";
import type { OwnerIdentity } from "./m4-write-policy.ts";
import { adoptionFreshness, liveSemonSpendIngestAt, qualityAuditFreshness, readFactoryFreshness, readLiveSemonCompleteness, readSemonFreshness, readSourceFreshness, STALE_THRESHOLD_MS } from "./freshness.ts";
import { createOwnerLogHandler, isOwnerLogPath } from "./owner-log-api.ts";
import type { SemonOwnerLogOptions } from "./semon-owner-log-client.ts";
import { readPlatformHealthBase } from "./policy-observer.ts";
import { qualityAuditsReader } from "./quality-audits.ts";
import { policyIncidentTitle } from "./policy-alert-routing.ts";
import { markRecent, readRecent, recentHistoryMs, recentMaxItems,
  recentPath, recentRange, recentSeenPath } from "./recent.ts";
import type { readGitHub } from "./github-observer.ts";
import { productItemPattern, productReadResponse, productsPath } from "./product-read-routes.ts";
import { projectProductCard } from "./product-reads.ts";
import { weeklyPlanItemPath, weeklyPlanPageLimit, weeklyPlansPath } from "./weekly-plans.ts";
import { readSemonAnalytics, semonParityFilters, SemonApiUpstreamError, SemonApiValidationError, SemonSyncConfigError, syncSemonAnalytics } from "./semon-api.ts";
import { createSemonSpendClient, type SemonSpendClient, type SemonSpendOptions } from "./semon-spend-client.ts";
import { createScopeLaneMapper } from "./semon-spend-attribution.ts";
import { factorySpendQuery, liveDashboardSpend, livePlanSpend, liveSpendReader, projectFactorySpend, spendRanges } from "./semon-spend-view.ts";
import { SemonPricingPilotValidationError } from "./spend.ts";
import { semonDashboardPlanSpend, semonPlanSpend, SemonDigestCostValidationError } from "./spend-digest-cost.ts";
import { DecisionExpiredError, DecisionReplayError, DecisionStateError, M4AuditWriteError, PlatformConflictError, PlatformForbiddenError, PlatformNotFoundError, PlatformValidationError, calendarZone, decodeRouteParam, factoryWindow, isPrivilegedLane, isoTimestamp, laneNudgeCandidates, laneWriteNeedsOwner, requireLaneOwnerIdentity, validateSpendFilter } from "./store.ts";
import type {
  AnswerDecisionInput, CompleteGoalOptions, CreateDecisionInput, CreateLaneInput, LaneCheckinRequest, PlatformStore,
  MoveLaneInput, PrReadFilter, RecordFrictionInput, SetGoalInput, SupersedeDecisionInput, UpdateLaneInput, UpsertBudgetInput,
} from "./store.ts";
import { startTelegramLoopback, type TelegramLoopbackOptions } from "./telegram-loopback.ts";
import { telegramDeliveryStatusPath } from "./telegram-protocol.ts";
import { T3AdapterError, T3OrchestratorAdapter, T3PairingError } from "./t3-orchestrator-adapter.ts";
import { controlModelRuleIds, dashboardSpendWindows, rosterDisplayQuery, rosterPeersMaxRows, rosterPeersPath, spendWindow } from "./types.ts";
import type {
  AdoptionCapture, AdoptionPublishedPostCapture, AnalyticsSummaryResponse, FactoryRangeOptions, FactoryResponse, FrictionKind, FrictionStatus, SpendRollup, SpendSummaryFilter,
  GitHubMergedPrInput, OwnerInteractionRollupInput, SyncDigestRemindersInput, UpdateFrictionInput,
  AddCheckpointInput, CapabilityInterface, CreateAnnouncementInput, EtaDoneInput, EtaEstimateInput, EtaStartInput,
  IdentityShadowAttribution, LaneCheckinResponse, LaneDisplayMetadata, PeersMarkdownResponse, T3HostState,
} from "./types.ts";

const bodyLimit = 1024 * 1024;
export type { AnalyticsSummaryResponse } from "./types.ts";

type Readouts = {
  build: PlatformBuild;
  readAvailability: ReturnType<typeof availabilityReader>;
  readHostMetrics: ReturnType<typeof hostMetricsReader>;
  readQualityAudits: ReturnType<typeof qualityAuditsReader>;
  readProductGitHub?: typeof readGitHub | undefined;
  laneDisplayMetadata?: ReadonlyMap<string, LaneDisplayMetadata> | undefined;
};
const defaultReadouts: Readouts = {
  build: unknownBuild, readAvailability: availabilityReader(), readHostMetrics: hostMetricsReader({}),
  readQualityAudits: async () => ({ status: "unconfigured", audits: [] }),
};
export const collectKirznerSocketPath = "/internal/adoption/collect-kirzner";
export const collectFeedsSocketPath = "/internal/adoption/collect-feeds";

const errorDefaults: Readonly<Record<number, readonly [string, string]>> = {
  400: ["invalid_request", "Correct the request using the command help or capability reference."],
  401: ["authentication_required", "Sign in with the authorized account and retry."],
  403: ["forbidden", "Use the account or lane session authorized for this operation."],
  404: ["not_found", "Check the route and the resource ID, or list the available resources."],
  405: ["method_not_allowed", "Use the HTTP method listed for this capability."],
  409: ["conflict", "Read the current resource state before trying again."],
  410: ["expired", "Use an active resource or create a new request."],
  413: ["payload_too_large", "Reduce the request size and retry."],
  415: ["unsupported_media_type", "Send the request with Content-Type: application/json."],
  502: ["upstream_error", "Check the upstream service and its configuration before retrying."],
  503: ["platform_unavailable", "Check that the platform daemon is running and reachable."],
};
const identityFix = "Start Ostrom from the registered lane owner’s T3 session.";

export class PlatformApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fix: string;

  constructor(status: number, message: string, code?: string, fix?: string) {
    super(message);
    this.name = "PlatformApiError";
    this.status = status;
    const [defaultCode, defaultFix] = errorDefaults[status] ?? ["internal_error", "Check the platform daemon logs before retrying."];
    this.code = code || defaultCode;
    this.fix = fix || defaultFix;
  }

  payload() {
    return { error: this.message, code: this.code, fix: this.fix };
  }
}

export function requireLoopbackHttpToken(
  tokens: readonly HttpToken[], request: IncomingMessage, response: ServerResponse, tenantId?: string,
): HttpToken {
  const token = authenticateHttpToken(tokens, request.headersDistinct.authorization);
  if (token === undefined) {
    response.setHeader("WWW-Authenticate", "Bearer");
    throw new PlatformApiError(401, "A valid bearer token is required", "authentication_required",
      "Configure a valid Ostrom API token and retry.");
  }
  if (tenantId !== undefined && token.tenant !== tenantId) {
    throw new PlatformApiError(403, "This token is not authorized for the hosted tenant", "tenant_forbidden");
  }
  return token;
}

export function platformCallerHeaders(surface: "cli" | "mcp", env: NodeJS.ProcessEnv): Record<string, string> {
  const thread = env["T3CODE_THREAD_ID"]?.trim() || env["T3_THREAD_ID"]?.trim();
  const environment = env["T3CODE_ENVIRONMENT_ID"]?.trim();
  return {
    "x-ostrom-interface": surface,
    ...(thread ? { "x-ostrom-caller-thread": thread } : {}),
    ...(thread && environment ? { "x-ostrom-caller-environment": environment } : {}),
    "x-ostrom-caller-actor": thread || userInfo().username,
  };
}

export function mcpWritesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env["OSTROM_MCP_WRITES"] === "1";
}

type RequestHeaders = Readonly<Record<string, string | readonly string[] | undefined>>;
type RequestIdentity = {
  interface: CapabilityInterface;
  tokenId?: string;
  actor?: string;
  thread?: string;
  environment?: string;
  boundLaneSlug?: string;
  mcpReadOnly?: boolean;
  payload?: unknown;
  targetLaneId?: () => string | null | undefined;
  observeIdentity?: () => IdentityShadowAttribution;
};

function parseRequestIdentity(headers: RequestHeaders, identity: RequestIdentity): void {
  const one = (name: string) => {
    const values = Object.entries(headers).flatMap(([key, value]) =>
      key.toLowerCase() !== name || value === undefined ? [] : typeof value === "string" ? [value] : value);
    if (values.length > 1) throw new PlatformValidationError(`duplicate ${name}`);
    return values[0]?.trim();
  };
  const surface = one("x-ostrom-interface") ?? "http";
  if (surface !== "cli" && surface !== "mcp" && surface !== "http") {
    throw new PlatformValidationError("X-Ostrom-Interface must be cli, mcp or http");
  }
  identity.interface = surface;
  if (surface === "mcp" && one("x-ostrom-mcp-read-only") === "1") identity.mcpReadOnly = true;
  // The 0600 Unix socket is restricted to the operator account. The dashboard and
  // Hayek proxies construct their own upstream headers and do not forward these fields.
  const thread = one("x-ostrom-caller-thread");
  const environment = one("x-ostrom-caller-environment");
  const actor = one("x-ostrom-caller-actor");
  if (thread) identity.thread = thread;
  if (thread && environment) identity.environment = environment;
  const principal = thread || actor;
  if (principal) identity.actor = principal;
}

function callerThread(input: { callerThread?: string }, identity: RequestIdentity): string {
  if (identity.thread !== undefined) {
    if (input.callerThread !== undefined && input.callerThread !== identity.thread) {
      throw new PlatformApiError(403, "callerThread does not match authenticated caller",
        "caller_identity_forbidden", "Remove callerThread from the body or use the matching T3 session.");
    }
    return identity.thread;
  }
  if (identity.interface !== "mcp" && identity.tokenId === undefined && input.callerThread !== undefined) return input.callerThread;
  throw new PlatformApiError(403, "authenticated caller thread is required", "caller_identity_required", identityFix);
}

function callerActor(identity: RequestIdentity): string {
  if (identity.actor) return identity.actor;
  throw new PlatformApiError(403, "authenticated caller actor is required", "caller_identity_required", "Start the operator MCP from an authenticated OS session.");
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function validateMcpWriteIdentity(payload: unknown, identity: RequestIdentity): void {
  const input = record(payload);
  if (identity.interface === "mcp" && input && callerIdentityFields.some((key) => Object.hasOwn(input, key))) {
    throw new PlatformApiError(403, "caller identity fields are supplied by the authenticated session",
      "caller_identity_forbidden", "Remove identity fields from the request body.");
  }
}

type PlatformResponse = { status: number; body: unknown; headers?: Record<string, string> };
async function auditCapabilityWrite(store: PlatformStore, method: string | undefined, path: string,
  identity: RequestIdentity, operation: () => Promise<PlatformResponse>): Promise<PlatformResponse> {
  const capability = matchCapabilityWrite(method, path);
  if (capability === undefined || capability.writeAudit === "advisory_log" || capability.writeAudit === "revision_history") return operation();
  function append(outcome: "succeeded" | "failed", errorCode: string | null, result?: unknown) {
    const payload = record(identity.payload);
    const match = matchCapabilityWrite(method, path, payload?.action)!;
    const resultRecord = record(result);
    const reportedId = resultRecord?.id ?? resultRecord?.decision_id ?? resultRecord?.keyId ?? payload?.decisionId ?? payload?.sessionId ?? payload?.hostId
      ?? payload?.slug ?? payload?.id ?? payload?.laneSlug;
    const targetId = match.target === undefined
      ? typeof reportedId === "string" ? reportedId : null
      : decodeAuditTarget(match.target);
    let shadow: IdentityShadowAttribution | undefined;
    try {
      shadow = identity.observeIdentity?.();
      if (shadow?.identityStatus === "verified") {
        const targetLane = identity.targetLaneId?.();
        if (targetLane != null && targetLane !== shadow.identityLaneId) shadow.identityStatus = "lane_mismatch";
      }
    } catch {
      shadow = { identityStatus: "verifier_error", identityKeyId: shadow?.identityKeyId ?? null,
        identityLaneId: shadow?.identityLaneId ?? null };
    }
    store.recordCapabilityWriteAudit({
      capabilityId: match.capabilityId, capabilityName: match.capabilityName,
      interface: identity.interface, actor: identity.tokenId ?? identity.actor ?? "operator socket", targetId, outcome, errorCode,
      ...shadow,
    });
  }
  let result: PlatformResponse;
  try {
    result = await operation();
  } catch (error) {
    try { append("failed", apiError(error).code); } catch { /* preserve original error */ }
    throw error;
  }
  try {
    append("succeeded", null, result.body);
  } catch {
    throw new PlatformApiError(500, "The write succeeded, but the success audit could not be written",
      "audit_write_failed", "Read the current state and inspect the audit store before retrying.");
  }
  return result;
}

function decodeAuditTarget(encoded: string): string {
  try { return decodeURIComponent(encoded); }
  catch { return encoded; }
}

function stateDirectory(env: NodeJS.ProcessEnv): string {
  const state = env["XDG_STATE_HOME"] ?? "";
  return join(isAbsolute(state) ? state : join(homedir(), ".local", "state"), "ostrom");
}

export async function readOwnerSubPin(path: string): Promise<string> {
  const sub = (await readPrivateConnectorFile(path)).trim();
  if (!sub) throw new Error("Owner subject pin must be non-empty");
  return sub;
}

export function defaultPlatformDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateDirectory(env), "platform.sqlite");
}

export function defaultPlatformSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  const runtime = env["XDG_RUNTIME_DIR"] ?? "";
  return join(isAbsolute(runtime) ? join(runtime, "ostrom") : stateDirectory(env), "platform.sock");
}

export function objectBody<T extends object>(body: unknown): T {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new PlatformValidationError("expected a JSON object");
  }
  // The store validates domain fields on both the socket and direct database paths.
  return body as T;
}

function etaBody<T extends object>(value: unknown, ...fields: (keyof T)[]): T {
  const input = objectBody<T>(value);
  const extra = Object.keys(input).find((key) => !fields.includes(key as keyof T));
  if (extra !== undefined) throw new PlatformValidationError(`unknown ETA field: ${extra}`);
  return input;
}

export { decisionAuditMismatch };

function feedLimit(query: URLSearchParams): number | undefined {
  const limit = query.get("limit");
  if (limit === null) return undefined;
  if (!/^[0-9]+$/.test(limit)) throw new PlatformValidationError("invalid limit");
  return Number(limit);
}

function readLimit(query: URLSearchParams, max = 200): number | undefined {
  const limit = feedLimit(query);
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > max)) {
    throw new PlatformValidationError(`limit must be an integer from 1 to ${max}`);
  }
  return limit;
}

export async function laneActivityResponse(
  route: string, query: URLSearchParams, defaultHours: number, readHostMetrics: ReturnType<typeof hostMetricsReader>,
  now: Date, read: (options: LaneCheckinRequest) => LaneCheckinResponse | Promise<LaneCheckinResponse>,
) {
  const checkin = route === "/v1/lanes/checkin";
  const includeParked = checkin && querySwitch(query, "includeParked");
  const rawHours = query.get("silentHours");
  const silentHours = rawHours === null ? defaultHours : Number(rawHours);
  if (!Number.isFinite(silentHours) || silentHours <= 0) throw new PlatformValidationError("silentHours must be a positive finite number");
  const limit = readLimit(query);
  const metrics = await readHostMetrics(now);
  const result = await read({ now, silentHours, includeParked, threadContexts: metrics?.threadContexts ?? [],
    ...alertSource(readHostMetrics.configured, metrics) });
  if (checkin) return { ...result, lanes: result.lanes.slice(0, limit) };
  const nudges = laneNudgeCandidates(result);
  return { ...nudges, candidates: nudges.candidates.slice(0, limit) };
}

function readLaneFilter(store: PlatformStore, query: URLSearchParams) {
  const slug = query.get("lane");
  if (slug === null) return undefined;
  const lane = store.getLaneBySlug(slug);
  if (lane === null) throw new PlatformNotFoundError(`lane ${slug} not found`);
  return lane;
}

function readPrFilter(store: PlatformStore, query: URLSearchParams, maxLimit?: number): PrReadFilter {
  const state = query.get("state");
  if (state !== null && state !== "all" && state !== "open" && state !== "closed" && state !== "merged") {
    throw new PlatformValidationError("state must be open, closed, merged, or all");
  }
  return { state: state === null || state === "all" ? undefined : state, lane: readLaneFilter(store, query), limit: readLimit(query, maxLimit) };
}

export function querySwitch(query: URLSearchParams, key: string): boolean {
  const value = query.get(key);
  if (value === null || value === "false" || value === "0") return false;
  if (value === "true" || value === "1") return true;
  throw new PlatformValidationError(`invalid ${key}: expected a boolean`);
}

export async function optionalLaneDisplayMetadata(env: NodeJS.ProcessEnv) {
  try {
    return await loadLaneDisplayMetadata(env);
  } catch {
    console.error("Lane display metadata disabled because its configuration could not be loaded.");
    return undefined;
  }
}

export async function rosterPeersResponse(
  query: URLSearchParams, metadata: Readouts["laneDisplayMetadata"],
  read: (limit: number | undefined) => PeersMarkdownResponse | Promise<PeersMarkdownResponse>,
): Promise<PlatformResponse> {
  const includeDisplay = querySwitch(query, rosterDisplayQuery);
  const body = await read(readLimit(query, rosterPeersMaxRows));
  if (!includeDisplay) return { status: 200, body };
  if (metadata) body.peers = body.peers.map(peer => ({ ...peer, ...metadata.get(peer.slug) }));
  return { status: 200, body, headers: { "cache-control": "private, no-store" } };
}

export function compactHostStatus(hosts: Pick<T3HostState, "hostId" | "connectionState" | "lastReconciledAt">[]) {
  return {
    hostCount: hosts.length,
    hosts: hosts.slice(0, 25).map(({ hostId, connectionState, lastReconciledAt }) => ({
      hostId, connectionState, lastReconciledAt,
    })),
    unhealthyHosts: hosts.filter(({ connectionState }) =>
      ["stale", "disconnected", "auth_expired"].includes(connectionState)).length,
  };
}

export function viewerZone(query: URLSearchParams) {
  if (query.getAll("tz").length > 1) throw new PlatformValidationError("duplicate tz");
  return calendarZone(query.get("tz") ?? undefined);
}

interface PlatformRequestOptions {
  headers?: RequestHeaders;
  httpTokenId?: string;
  httpToken?: HttpToken;
  loopbackWriteDenied?: boolean;
  env?: NodeJS.ProcessEnv;
  semonFetch?: typeof fetch;
  semonSpendClient?: SemonSpendClient;
  now?: () => number;
  recentViewer?: string | undefined;
  instanceId?: string;
  observeIdentity?: () => IdentityShadowAttribution;
  laneInboxRouter?: Pick<ReturnType<typeof startLaneInboxRouter>,
    "pauseLane" | "resumeLane" | "waitForLaneSettled" | "pausedLanes"> | undefined;
}

function laneWriteRoute(method: string | undefined, route: string) {
  if (method === "POST" && route === "/v1/lanes") return { action: "create" };
  const match = /^\/v1\/lanes\/([^/]+)(?:\/(roster|move|status))?$/.exec(route);
  if (!match) return undefined;
  const action = match[2] ?? "update";
  const slug = decodeRouteParam(match[1]!);
  if ((method === "POST" && (action === "move" || action === "status"))
    || (method === "PUT" && (action === "roster" || action === "update"))
    || (method === "PATCH" && action === "update")) {
    return { action, slug };
  }
  return undefined;
}

async function denyPrivilegedLaneWrite(store: PlatformStore, method: string | undefined, path: string,
  readBody: (allowEmpty?: boolean) => Promise<unknown>,
): Promise<void> {
  const route = path.split("?", 1)[0]!;
  if (method === "POST" && isM4LaneWriteRoute(route)) requireLaneOwnerIdentity();
  const write = laneWriteRoute(method, route);
  if (!write) return;
  if (write.action === "create") {
    const input = record(await readBody(true));
    if (input && isPrivilegedLane(input.slug, input.role)) requireLaneOwnerIdentity();
  } else if (write.slug !== undefined) {
    const current = store.getLaneBySlug(write.slug);
    const input = write.action === "move" ? {} : record(await readBody(true)) as UpdateLaneInput | undefined;
    if ((current !== null || write.action === "roster") && laneWriteNeedsOwner(write.slug, current, input ?? {},
      write.action === "move" || write.action === "status")) {
      requireLaneOwnerIdentity();
    }
  }
}

function identityAudience(instanceId: string | undefined, env: NodeJS.ProcessEnv): string {
  return instanceId ?? env["OSTROM_INSTANCE_ID"] ?? "ostrom-platform";
}

async function controlModelSources(now: Date, readouts: Readouts, semonSpend?: SemonSpendClient) {
  const [liveSpend, hostMetrics] = await Promise.all([
    semonSpend?.readBundle(undefined, "UTC", ["today", "7d"]), readouts.readHostMetrics(now),
  ]);
  return { now, liveSpend, hostMetrics };
}

type ReadCacheEntry = { expires: number; value: unknown };
const readCaches = new WeakMap<PlatformStore, { version: string; entries: Map<string, ReadCacheEntry> }>();

// Cache the synchronous database projection. Availability, host metrics and audit files have independent lifetimes.
function cachedRead<T>(store: PlatformStore, route: string, query: URLSearchParams, load: () => T, day?: string): T {
  const normalized = new URLSearchParams(query);
  normalized.sort();
  const key = `${route}?${normalized}#${day ?? ""}`;
  const version = store.readCacheVersion();
  let cache = readCaches.get(store);
  if (!cache || cache.version !== version) {
    cache = { version, entries: new Map() };
    readCaches.set(store, cache);
  }
  const now = Date.now();
  const hit = cache.entries.get(key);
  if (hit && hit.expires > now && hit.expires <= now + 3000) return hit.value as T;
  const value = load();
  cache.entries.delete(key);
  if (cache.entries.size >= 32) cache.entries.delete(cache.entries.keys().next().value!);
  cache.entries.set(key, { expires: now + 3000, value });
  return value;
}

export async function dispatchPlatformRequest(
  store: PlatformStore, method: string | undefined, path: string, readBody: (allowEmpty?: boolean) => Promise<unknown>,
  m4?: M4Dispatch, readouts?: Readouts, options: PlatformRequestOptions = {},
): Promise<PlatformResponse> {
  const identity: RequestIdentity = { interface: "http",
    ...(options.observeIdentity === undefined ? {} : { observeIdentity: options.observeIdentity }),
    ...(options.httpTokenId === undefined ? {} : { tokenId: options.httpTokenId }) };
  const token = options.httpToken;
  const laneWrite = token !== undefined && loopbackAccess(method, path) === "lane-write";
  const route = path.split("?", 1)[0]!;
  const messageRead = method === "GET" && route === "/v1/messages";
  if ((laneWrite || messageRead) && (token?.lane !== undefined || token?.ownerHost !== undefined)) {
    let lane = token.lane === undefined ? null : store.getLaneBySlug(token.lane);
    const ownerHost = token.ownerHost;
    if (ownerHost !== undefined) {
      const readHeader = (name: string) => {
        const values = Object.entries(options.headers ?? {}).flatMap(([key, value]) => key.toLowerCase() !== name || value === undefined ? [] : typeof value === "string" ? [value] : value);
        if (values.length > 1) throw new PlatformApiError(403, "authenticated caller thread is required", "caller_identity_required");
        return values[0]?.trim();
      };
      const reqThread = readHeader("x-ostrom-caller-thread");
      if (reqThread) {
        const reqEnv = readHeader("x-ostrom-caller-environment");
        lane = store.listLanes().find((item) => item.status === "active" && item.ownerHost === ownerHost && item.ownerThreadId === reqThread && (reqEnv === undefined || item.ownerEnvId === reqEnv)) ?? null;
        if (lane?.role === "chief_pm" || lane?.slug === "chief-of-staff") lane = null;
      } else if (laneWrite) {
        throw new PlatformApiError(403, "authenticated caller thread is required", "caller_identity_required");
      }
    }
    if (lane?.status === "active" && lane.ownerThreadId && lane.ownerEnvId) {
      identity.thread = lane.ownerThreadId;
      identity.environment = lane.ownerEnvId;
      identity.actor = lane.ownerThreadId;
      identity.boundLaneSlug = lane.slug;
    } else if (laneWrite) {
      throw new PlatformApiError(403, "Bound lane is not active or missing registered thread identity");
    }
  }
  const inputs = readouts ?? (options.env === undefined ? defaultReadouts
    : { ...defaultReadouts, readHostMetrics: hostMetricsReader(options.env) });
  return auditCapabilityWrite(store, method, path, identity, async () => {
    if (identity.tokenId === undefined) parseRequestIdentity(options.headers ?? {}, identity);
    if (options.loopbackWriteDenied) {
      await denyPrivilegedLaneWrite(store, method, path, readBody);
      throw new PlatformApiError(403, "This token cannot access the route over loopback HTTP");
    }
    if (identity.interface === "mcp" && matchCapabilityWrite(method, path) !== undefined
      && (identity.mcpReadOnly || !mcpWritesEnabled(options.env ?? {}))) {
      await denyPrivilegedLaneWrite(store, method, path, readBody);
      throw new PlatformApiError(403,
        "Operator MCP writes are disabled by default until verified Manager identity is in place.",
        "mcp_writes_disabled",
        "Use ostrom CLI for writes, or set OSTROM_MCP_WRITES=1 on the platform daemon once verified caller identity is enabled.");
    }
    return dispatch(store, method, path, async (allowEmpty) => {
      const payload = await readBody(allowEmpty);
      identity.payload = payload;
      validateMcpWriteIdentity(payload, identity);
      return payload;
    }, m4, inputs, identity, options);
  });
}

const weeklyPlanItemPattern = routePattern(weeklyPlanItemPath);

// Trusted in-process entrypoint for the restricted projection. No listener calls it.
export function createReadOnlyDashboardReader(store: PlatformStore, env: NodeJS.ProcessEnv = {}) {
  const readouts: Readouts = {
    ...defaultReadouts, readAvailability: availabilityReader(env), readHostMetrics: hostMetricsReader(env),
  };
  return async (method: string | undefined, path: string): Promise<PlatformResponse> => {
    const headers = { "cache-control": "no-store" };
    if (!isReadOnlyDashboardRoute(method, path)) {
      return { status: 403, body: new PlatformApiError(403, "Forbidden").payload(), headers };
    }
    try {
      const result = await dispatch(store, method, path, async () => {
        throw new PlatformForbiddenError("A dashboard read cannot take a request body");
      }, undefined, readouts, { interface: "http" }, {}, true);
      return { ...result, headers };
    } catch (error) {
      const { status } = apiError(error);
      return { status, body: new PlatformApiError(status, "Dashboard read failed").payload(), headers };
    }
  };
}

async function dispatch(
  store: PlatformStore, method: string | undefined, path: string, readBody: (allowEmpty?: boolean) => Promise<unknown>,
  m4: M4Dispatch | undefined, readouts: Readouts, identity: RequestIdentity, options: PlatformRequestOptions, restrictedRead = false,
): Promise<PlatformResponse> {
  // Split the query before decoding identifiers so dot segments reach store validation.
  const separator = path.indexOf("?");
  const route = separator === -1 ? path : path.slice(0, separator);
  const query = new URLSearchParams(separator === -1 ? "" : path.slice(separator + 1));
  const get = method === "GET";
  const semonSpend = options.semonSpendClient?.configured ? options.semonSpendClient : undefined;
  const post = method === "POST";
  const put = method === "PUT";
  const ok = (body: unknown) => ({ status: 200, body });
  const created = (body: unknown) => ({ status: 201, body });
  const body = async <T extends object>() => objectBody<T>(await readBody());
  if (get && route === weeklyPlansPath) {
    return { ...ok(store.listWeeklyPlans(query.get("week"), query.get("lane"),
      readLimit(query, weeklyPlanPageLimit) ?? 20, query.get("cursor"))), headers: { "cache-control": "no-store" } };
  }
  const weeklyPlan = get ? weeklyPlanItemPattern.exec(route) : null;
  if (weeklyPlan !== null) {
    return { ...ok(store.showWeeklyPlan(decodeRouteParam(weeklyPlan[1]!), query.get("revision"))),
      headers: { "cache-control": "no-store" } };
  }
  if (post && route === weeklyPlansPath) {
    if (identity.interface === "mcp" || options.httpToken !== undefined) {
      throw new PlatformForbiddenError("weekly plan drafts require the private platform socket");
    }
    return created(store.createWeeklyPlanDraft(await readBody()));
  }
  if (get && route === recentPath) {
    const now = options.now?.() ?? Date.now();
    const hostId = query.get("hostIncident");
    if (hostId !== null) {
      const incident = store.getHostIncident(hostId);
      if (!incident) throw new PlatformNotFoundError("Host incident not found");
      return ok({ ...incident, title: hostIncidentTitle(incident.name) });
    }
    const range = recentRange(query.get("range"));
    await readouts.readHostMetrics(new Date(now));
    const recent = readRecent(store, now, range, readLimit(query, recentMaxItems) ?? 12, options.recentViewer);
    return ok(restrictedRead ? projectDashboardRecent(recent) : recent);
  }
  const managerControl = post ? /^\/v1\/managers\/([^/]+)\/(pause|resume)$/.exec(route) : null;
  if (managerControl) {
    const slug = decodeRouteParam(managerControl[1]!);
    const lane = store.getLaneBySlug(slug);
    if (lane === null) throw new PlatformNotFoundError(`lane ${slug} not found`);
    identity.targetLaneId = () => lane.id;
    const router = options.laneInboxRouter;
    if (router === undefined) throw new PlatformApiError(409, "The lane inbox router is inactive", "lane_inbox_router_inactive");
    if (managerControl[2] === "pause") {
      router.pauseLane(slug);
      await router.waitForLaneSettled(slug);
      return ok({ slug, paused: true, settled: true, pausedSlugs: router.pausedLanes() });
    }
    router.resumeLane(slug);
    return ok({ slug, paused: false, pausedSlugs: router.pausedLanes() });
  }
  if (get && route === "/v1/messages") {
    const limit = query.has("limit") ? readLimit(query) : 50;
    const status = query.get("status") ?? undefined;
    const validStatus: LaneInboxStatus | undefined = status === "queued" || status === "leased" || status === "acked" || status === "dead" ? status : undefined;
    if (status !== undefined && validStatus === undefined) throw new PlatformValidationError("invalid message status");
    return ok(store.listLaneInboxMessages({ inbox: querySwitch(query, "inbox"), unread: querySwitch(query, "unread"), lane: query.get("lane") ?? undefined, status: validStatus, limit, callerEnvironment: identity.environment, callerThread: identity.thread }));
  }
  if (post && route === "/v1/messages/send") {
    const input = await body<Record<string, unknown>>();
    const forbidden = ["sender", "senderLane", "senderLaneSlug", "from", "callerThread", "callerEnvironment"];
    if (forbidden.some((key) => Object.hasOwn(input, key))) throw new PlatformApiError(403, "caller identity fields are supplied by the authenticated session", "caller_identity_forbidden");
    if (!identity.thread || !identity.environment) throw new PlatformApiError(403, "authenticated caller environment and thread are required", "caller_identity_required");
    if (typeof input.to !== "string" || typeof input.kind !== "string" || typeof input.body !== "string") throw new PlatformValidationError("to, kind, and body are required");
    if ((input.reId !== undefined && typeof input.reId !== "string") || (input.eta !== undefined && typeof input.eta !== "string")
      || (input.clientRequestId !== undefined && typeof input.clientRequestId !== "string")) throw new PlatformValidationError("reId, eta, and clientRequestId must be strings");
    const result = store.enqueueLaneInboxMessage({ callerEnvironment: identity.environment, callerThread: identity.thread, to: input.to, kind: input.kind, body: input.body,
      ...(typeof input.reId === "string" ? { reId: input.reId } : {}), ...(typeof input.eta === "string" ? { eta: input.eta } : {}), ...(typeof input.clientRequestId === "string" ? { clientRequestId: input.clientRequestId } : {}) });
    return created(result);
  }
  const inboxAck = post ? /^\/v1\/messages\/([^/]+)\/ack$/.exec(route)?.[1] : undefined;
  if (inboxAck !== undefined) {
    const payload = await readBody(true);
    const input = payload === undefined ? {} : objectBody<Record<string, unknown>>(payload);
    if (["sender", "senderLane", "senderLaneSlug", "from", "callerThread", "callerEnvironment"].some((key) => Object.hasOwn(input, key))) throw new PlatformApiError(403, "caller identity fields are supplied by the authenticated session", "caller_identity_forbidden");
    if (!identity.thread || !identity.environment) throw new PlatformApiError(403, "authenticated caller environment and thread are required", "caller_identity_required");
    return ok(store.ackLaneInboxMessage(decodeRouteParam(inboxAck), identity.environment, identity.thread));
  }

  if (get && route === "/v1/health") return ok({ ok: true });
  if (get && (route === "/v1/ready" || route === "/v1/metrics")) {
    try {
      if (route === "/v1/metrics") {
        return { status: 200, body: Buffer.from(store.readMetrics(), "utf8"), headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8" } };
      }
      return ok({ ok: true, ...store.readReadiness() });
    } catch {
      throw new PlatformApiError(503, "Platform storage is unavailable or its schema is not current", "platform_unavailable");
    }
  }
  if (get && route === "/v1/roster/snapshot") {
    const { etag, body } = store.readRosterSnapshot();
    const result = rosterSnapshotStatus(etag, options.headers?.["if-none-match"]);
    return { ...result, body: result.status === 304 ? undefined : body };
  }
  if (get && route === "/v1/identity/keys") {
    return ok(store.listIdentityKeys(query.get("lane"), query.get("status")));
  }
  if (get) {
    const product = productItemPattern.exec(route);
    if (product !== null || route === productsPath) {
      const now = options.now?.() ?? Date.now();
      const project = (card: Parameters<typeof projectProductCard>[0]) =>
        projectProductCard(card, now, readouts.readProductGitHub, (repository, mergeSha) => store.getGitHubMainMergeTime(repository, mergeSha));
      const condition = options.headers?.["if-none-match"];
      if (product === null) return productReadResponse(await Promise.all(store.listProductCards().map(project)), condition);
      const card = store.getProductCard(decodeRouteParam(product[1]!));
      if (card === null) throw new PlatformNotFoundError("product not found");
      return productReadResponse(await project(card), condition);
    }
  }
  if (get && route === "/v1/identity/shadow") {
    return ok(store.readIdentityShadow(identityAudience(options.instanceId, options.env ?? process.env),
      options.now?.() ?? Date.now()));
  }
  if (post && route === "/v1/identity/keys") {
    const input = await body<Parameters<PlatformStore["registerIdentityKey"]>[0]>();
    identity.targetLaneId = () => store.getLaneBySlug(input.lane)?.id;
    return created(store.registerIdentityKey(input));
  }
  const revokedKey = post ? /^\/v1\/identity\/keys\/([^/]+)\/revoke$/.exec(route)?.[1] : undefined;
  if (revokedKey !== undefined) {
    const keyId = decodeURIComponent(revokedKey);
    identity.targetLaneId = () => store.getIdentityKey(keyId)?.laneId;
    await readBody(true);
    return ok(store.revokeIdentityKey(keyId));
  }
  const m4Route = await dispatchM4Route(store, method, route, query, m4, identity,
    body, ok, (params) => readLimit(params));
  if (m4Route !== undefined) return m4Route;
  if (get && route === "/v1/hosts") {
    const hosts = store.listT3HostStates(readLimit(query));
    return ok(restrictedRead ? hosts.map(projectDashboardHost) : hosts);
  }
  if (get && route === "/v1/waits") return ok(store.listOpenT3Waits(undefined, undefined, readLimit(query)));
  if (get && route === "/v1/eta") return ok(store.readEtaReport(query.get("lane") ?? undefined));
  if (post && route === "/v1/eta/start") {
    const input = etaBody<EtaStartInput>(await readBody(), "lane", "taskId", "estMin", "goalId");
    identity.targetLaneId = () => store.getLaneBySlug(input.lane)?.id;
    return ok(store.startEta(input));
  }
  if (post && route === "/v1/eta/update") {
    const input = etaBody<EtaEstimateInput>(await readBody(), "lane", "taskId", "estMin");
    identity.targetLaneId = () => store.getLaneBySlug(input.lane)?.id;
    return ok(store.updateEta(input));
  }
  if (post && route === "/v1/eta/done") {
    const input = etaBody<EtaDoneInput>(await readBody(), "lane", "taskId", "waitMin", "waitReason");
    identity.targetLaneId = () => store.getLaneBySlug(input.lane)?.id;
    return ok(store.completeEta(input));
  }
  if (get && route === "/v1/prs") {
    const filter = readPrFilter(store, query, 500);
    const rawOffset = query.get("offset") ?? "0";
    const offset = Number(rawOffset);
    if (!/^\d+$/.test(rawOffset) || !Number.isSafeInteger(offset) || query.getAll("offset").length > 1) {
      throw new PlatformValidationError("offset must be a non-negative integer");
    }
    const openOrSince = query.get("openOrSince");
    if (query.getAll("openOrSince").length > 1) throw new PlatformValidationError("duplicate openOrSince");
    if (openOrSince !== null && filter.state !== undefined) {
      throw new PlatformValidationError("openOrSince requires state=all or no state filter");
    }
    const prs = store.listT3ThreadPrs(undefined, undefined, {
      ...filter, limit: filter.limit ?? 200, offset, ...(openOrSince === null ? {} : { openOrSince }),
    });
    return ok(restrictedRead ? prs.map(projectDashboardPr) : prs);
  }
  if (get && route === "/v1/github/prs") {
    const filter = readPrFilter(store, query);
    return ok(query.has("state") || filter.lane !== undefined || filter.limit !== undefined
      ? store.listGitHubPrChecks({ ...filter, includeState: true }) : store.listGitHubPrChecks());
  }
  if (post && route === "/v1/github/merged-prs") {
    const { prs } = await body<{ prs: GitHubMergedPrInput[] }>();
    return ok({ mergedUpserted: store.upsertGitHubMergedPrs(prs) });
  }
  if (get && route === "/v1/owner-interactions") return ok(store.readOwnerInteractionSummary());
  if (post && (route === "/v1/owner-interactions/rollups" || route === "/v1/owner-interactions/rollup")) {
    const input = await body<OwnerInteractionRollupInput>();
    if (options.httpToken && (typeof input.hostId !== "string" || !options.httpToken.ownerInteractionHosts?.includes(input.hostId))) throw new PlatformApiError(403, "This token is not authorized for that host");
    return ok(store.upsertOwnerInteractionRollup(input));
  }
  if (post && route === "/v1/semon/sync") {
    let input = await readBody();
    if (identity.interface === "mcp") {
      const env = options.env ?? process.env;
      const baseUrl = env["OSTROM_SEMON_BASE_URL"];
      const tokenFile = env["OSTROM_SEMON_TOKEN_FILE"];
      if (!baseUrl || !tokenFile) {
        throw new PlatformApiError(400, "Semon sync credentials are not configured", "semon_sync_unconfigured",
          "Set OSTROM_SEMON_BASE_URL and OSTROM_SEMON_TOKEN_FILE on the platform host.");
      }
      const data = objectBody<Record<string, unknown>>(input);
      if (Object.keys(data).some((key) => key !== "endpoints")) {
        throw new PlatformValidationError("MCP Semon sync accepts only an endpoints filter");
      }
      input = { baseUrl, tokenFile, endpoints: data.endpoints };
    }
    return ok(await syncSemonAnalytics(store, input, { fetcher: options.semonFetch ?? fetch }));
  }
  if (get && route === "/v1/semon/analytics") {
    const zone = viewerZone(query);
    const bundle = await semonSpend?.readBundle(undefined, zone.timeZone);
    const analytics = readSemonAnalytics(store, bundle?.today, bundle?.stale?.today);
    return ok(restrictedRead ? projectDashboardSemon(analytics) : analytics);
  }
  if (get && route === "/v1/semon/parity") {
    return ok(store.listSemonParitySamples(semonParityFilters(query.get("kind"), query.get("limit"))));
  }
  if (route === "/v1/pilot-attempts") {
    if (post) return ok(store.recordPilotAttempts(await readBody()));
    if (get) {
      const days = query.get("days");
      if (days !== null && !/^[0-9]+$/.test(days)) throw new PlatformValidationError("invalid days");
      return ok(store.listPilotAttempts({
        hostId: query.get("host") ?? undefined, jobKind: query.get("jobKind") ?? undefined,
        tier: query.get("tier") ?? undefined, bucket: query.get("bucket") ?? undefined,
        days: days === null ? undefined : Number(days), limit: readLimit(query),
      }));
    }
  }
  if (get && (route === "/v1/factory" || route === "/v1/analytics/summary")) {
    const rangeOptions: FactoryRangeOptions = {};
    for (const [key, value] of query) {
      if (key !== "range" && key !== "from" && key !== "to" && key !== "granularity" && key !== "tz") {
        throw new PlatformValidationError("unexpected Factory query parameter");
      }
      if (rangeOptions[key] !== undefined) throw new PlatformValidationError(`duplicate ${key}`);
      rangeOptions[key] = value;
    }
    const now = new Date(options.now?.() ?? Date.now());
    const zone = calendarZone(rangeOptions.tz);
    const day = zone.day(now.getTime());
    const live = semonSpend?.readBundle(factorySpendQuery(factoryWindow(rangeOptions, now.getTime(), zone), zone.timeZone), zone.timeZone);
    if (route === "/v1/analytics/summary") {
      const [report, observation] = await Promise.all([live, readouts.readQualityAudits()]);
      const summary = report === undefined ? cachedRead(store, route, query, () => store.readAnalyticsSummary(rangeOptions), day)
        : store.readAnalyticsSummary(rangeOptions, now.toISOString(), report);
      const analytics = {
        ...summary,
        quality: { ...summary.quality, datedAudits: observation.audits, qualityAuditsStatus: observation.status, auditFreshness: qualityAuditFreshness(observation, new Date()) },
      } satisfies AnalyticsSummaryResponse;
      if (restrictedRead) return ok({ ...analytics, quality: { ...analytics.quality, datedAudits: [],
        openFriction: [], auditFreshness: projectDashboardFreshness(analytics.quality.auditFreshness) } });
      return ok(analytics);
    }
    const report = await live;
    const data = cachedRead(store, route, query, () => {
      const metrics = semonSpend === undefined ? store.readFactoryMetricsForRange(rangeOptions)
        : store.readFactoryMetricsForRange(rangeOptions, now.toISOString(), undefined, false);
      return { ...metrics, sourceFreshness: readFactoryFreshness(store, now, metrics.ownerInteractionsPerUnit.source) } satisfies FactoryResponse;
    }, day);
    const factory = report === undefined ? data : { ...projectFactorySpend(data, report), sourceFreshness: data.sourceFreshness };
    return ok(restrictedRead ? { ...factory, sourceFreshness: factory.sourceFreshness.map(projectDashboardFreshness) } : factory);
  }
  if (get && route === "/v1/adoption") {
    const adoption = cachedRead(store, route, query, () => store.readAdoptionSummary());
    const freshness = adoptionFreshness(adoption, adoption.observedAt);
    return ok(restrictedRead ? { ...projectDashboardAdoption(adoption), sourceFreshness: [projectDashboardFreshness(freshness)] }
      : { ...adoption, sourceFreshness: [freshness] });
  }
  if (get && route === "/v1/adoption/detail") return ok(store.readAdoptionDetail(query.get("kind"), query.get("key")));
  if (post && route === "/v1/adoption/snapshots") {
    const { snapshot, dailyTraffic } = await body<AdoptionCapture>();
    store.recordAdoptionSnapshot(snapshot, dailyTraffic);
    return created({ slug: snapshot.slug, snapshotDate: snapshot.snapshotDate });
  }
  if (post && route === "/v1/adoption/published-posts") {
    const { profiles, posts } = await body<AdoptionPublishedPostCapture>();
    store.recordPublishedPostSnapshots(profiles, posts);
    return created({ profiles: profiles.length, posts: posts.length });
  }
  if (post && route === "/v1/spend/rollups") {
    const payload = await readBody();
    return ok(Array.isArray(payload) ? store.upsertSpendRollups(payload.map(objectBody<SpendRollup>))
      : store.upsertSpendRollup(objectBody<SpendRollup>(payload)));
  }
  if (route === "/v1/spend/pricing-pilot") {
    if (get) return ok(store.getSemonPricingPilotReport());
    if (post) return ok(store.recordSemonPricingPilotReport(await readBody()));
  }
  if (post && route === "/v1/spend/digest-cost") return ok(store.recordSemonDigestCost(await readBody()));
  if (get && route === "/v1/spend/summary") {
    const zone = viewerZone(query);
    const filter = {
      scopeKind: query.get("scopeKind") ?? "team", scopeId: query.get("scopeId"),
      period: query.get("period") ?? "monthly", source: query.get("source") ?? "semon",
    } as SpendSummaryFilter;
    const now = new Date(options.now?.() ?? Date.now());
    if (semonSpend && filter.source === "semon") {
      validateSpendFilter(filter);
      const bundle = await semonSpend.readBundle(undefined, zone.timeZone);
      const report = bundle[spendRanges[filter.period]];
      const readSpend = liveSpendReader(store, now, bundle);
      const summary = { ...readSpend(filter), providerFreshness: readSemonFreshness(store, now, null,
        report?.completeness ?? readLiveSemonCompleteness(store, null), undefined, undefined, report?.generated_at_utc ?? null),
        ...(filter.scopeKind === "team" && filter.period === "daily" && { planSpend: livePlanSpend(report) }) };
      const lanes = filter.scopeKind === "team" && query.get("includeLanes") === "true"
        ? store.listLanes().map(({ id }) => {
          const { preferredUsd, coverage, observedAt } = readSpend({ ...filter, scopeKind: "lane", scopeId: id });
          return { laneId: id, preferredUsd, coverage, observedAt };
        }) : undefined;
      return ok({ ...summary, lanes });
    }
    const readOptions = { rollupOnly: query.get("rollupOnly") === "true" };
    const asOf = now.toISOString();
    const report = store.latestSemonDigestCost(asOf);
    const summary = { ...readSpendSummary(store, filter, now, readOptions), providerFreshness: readSemonFreshness(store, now, report),
      ...(filter.scopeKind === "team" && filter.source === "semon" && filter.period === "daily"
        ? { planSpend: semonPlanSpend(report, asOf.slice(0, 10)) } : {}) };
    if (filter.scopeKind === "team" && query.get("includeLanes") === "true") {
      const lanes = store.listLanes().map(({ id }) => {
        const { preferredUsd, coverage } = readSpendSummary(store, { ...filter, scopeKind: "lane", scopeId: id }, now, readOptions);
        return { laneId: id, preferredUsd, coverage };
      });
      return ok({ ...summary, lanes });
    }
    return ok(summary);
  }
  const { hostAlertOwner, defaultPolicyOwner, decisionDeliveryTarget, repoAliases } = store.displayConfig;
  const displayConfig = { hostAlertOwner, defaultPolicyOwner, decisionDeliveryTarget, repoAliases };
  if (get && (route === "/v1/dashboard" || route === "/v1/health/summary")) {
    const dashboard = route === "/v1/dashboard";
    if (query.getAll("tz").length > 1) throw new PlatformValidationError("duplicate tz");
    const zone = viewerZone(query);
    const now = new Date(options.now?.() ?? Date.now());
    const generatedAt = now.toISOString();
    if (!dashboard && querySwitch(query, "compact")) {
      const allHosts = store.listT3HostStates();
      const [availability, bundle] = await Promise.all([readouts.readAvailability(now), semonSpend?.readBundle(undefined, zone.timeZone)]);
      const filter = { scopeKind: "team", scopeId: null, period: "monthly", source: "semon" } as const;
      const spend = bundle === undefined ? readSpendSummary(store, filter, now) : liveSpendReader(store, now, bundle)(filter);
      return ok({
        generatedAt, build: readouts.build, ...compactHostStatus(allHosts),
        ...store.countHealthItems(),
        availability24h: availability.window24h, spendAvailable: spend.preferredUsd !== null,
      });
    }
    const [availability, hostMetrics, qualityAudits, bundle] = await Promise.all([
      readouts.readAvailability(now), readouts.readHostMetrics(now),
      readouts.readQualityAudits(), semonSpend?.readBundle(undefined, zone.timeZone),
    ]);
    const projectionDay = zone.day(now.getTime());
    const base = cachedRead(store, route, query, () => {
      const health = readPlatformHealthBase(store, { now, zone });
      return {
        ...health, displayConfig, ownerActionSlo: store.readOwnerActionSlo(now),
        staleThresholdMinutes: STALE_THRESHOLD_MS / 60_000,
        ...(dashboard ? {
          timeZone: zone.timeZone, timeZoneOffset: zone.offsetAt(now.getTime()), waits: store.listDashboardT3Waits(),
        } : {}),
      };
    }, projectionDay);
    const spend = bundle === undefined ? cachedRead(store, route + ":spend", query, () => {
      const digest = store.latestSemonDigestCost(generatedAt);
      const live = readLiveSemonCompleteness(store, digest);
      const summary = {
        ...readBudgetsAndSpend(store, now),
        hasSemonDigest: digest !== null,
        sourceFreshness: readSourceFreshness(store, now, readSemonFreshness(store, now, digest, live)),
      };
      if (!dashboard) return { ...summary, planSpend: semonDashboardPlanSpend(digest, generatedAt.slice(0, 10)) };
      const { since } = spendWindow("daily", now);
      const rollup = store.getSpendRollup({ scopeKind: "team", scopeId: null, period: "daily", source: "semon" }, since);
      const observedAt = rollup?.observedAt ?? null;
      const ingestAt = liveSemonSpendIngestAt(live);
      return {
        ...summary,
        spend: {
          rollupPaused: spendRollupPaused(),
          windows: (rollup?.dashboardEstimate?.windows ?? dashboardSpendWindows(now)).map(({ methodTokens, ...window }) => {
            const unpriced = window.unpricedTokens ?? 0;
            const total = methodTokens === null ? 0 : methodTokens.exact + methodTokens.proxy + methodTokens.range + unpriced;
            return { ...window, methodShares: spendMethodShares(methodTokens, unpriced),
              ...(window.key === "today" && total > 0 && { unpricedPct: 100 * unpriced / total }) };
          }),
          ...(observedAt === null ? {} : { observedAt }),
          ...(ingestAt === null ? {} : { asOf: ingestAt }),
          planSpend: semonDashboardPlanSpend(digest, since.slice(0, 10)),
        },
      };
    }, projectionDay) : (() => {
      const { budgets, mapper } = cachedRead(store, "health:live-spend-inputs", new URLSearchParams(), () => ({
        budgets: store.listBudgets(), mapper: createScopeLaneMapper(store),
      }));
      const report = bundle.today;
      return {
        ...readBudgetsAndSpend(store, now, liveSpendReader(store, now, bundle, mapper), budgets),
        hasSemonDigest: report !== null,
        sourceFreshness: readSourceFreshness(store, now, readSemonFreshness(store, now, null,
          report?.completeness ?? readLiveSemonCompleteness(store, null), undefined, undefined, report?.generated_at_utc ?? null)),
        ...(dashboard ? { spend: liveDashboardSpend(bundle, now, zone) } : { planSpend: livePlanSpend(report) }),
      };
    })();
    const sourceFreshness = [...spend.sourceFreshness, qualityAuditFreshness(qualityAudits, now)];
    if (restrictedRead) {
      const { displayConfig: { repoAliases }, ownerActionSlo, timeZone, timeZoneOffset, staleThresholdMinutes } = base;
      const materialize = hostMetrics?.semonMaterializeDaemon;
      const { cause: _materializeCause, ...materializeStatus } = materialize ?? {};
      return ok({ ...projectDashboardHealth(base), ...spend, displayConfig: { repoAliases }, ownerActionSlo, timeZone,
        timeZoneOffset, staleThresholdMinutes, generatedAt, build: readouts.build, availability: projectDashboardAvailability(availability),
        hostMetrics: hostMetrics && { observedAt: hostMetrics.observedAt, hosts: hostMetrics.hosts,
          hostsAvailable: hostMetrics.hostsAvailable, alertsAvailable: hostMetrics.alertsAvailable,
          alerts: hostMetrics.alerts.map(({ summary: _summary, ...alert }) => alert),
          semonMaterializeDaemon: materialize ? materializeStatus : null },
        sourceFreshness: sourceFreshness.map(projectDashboardFreshness) });
    }
    return ok({ ...base, ...spend, generatedAt, availability, hostMetrics, build: readouts.build, sourceFreshness });
  }
  if (get && route === "/v1/control-model/health") {
    return ok(readControlModelHealth(store, await controlModelSources(new Date(options.now?.() ?? Date.now()), readouts, semonSpend)));
  }
  if (post && route === "/v1/control-model/evaluate") {
    const payload = await readBody(true);
    if ((payload !== undefined && Object.keys(objectBody(payload)).length) || query.size) {
      throw new PlatformValidationError("control-model evaluate takes no inputs");
    }
    return ok(recordControlModelEvaluation(store, await controlModelSources(
      new Date(options.now?.() ?? Date.now()), readouts, semonSpend)));
  }
  if (get && route === "/v1/control-model/advisories") {
    const requested = query.get("rule");
    const ruleId = controlModelRuleIds.find((rule) => rule === requested);
    if (requested !== null && ruleId === undefined) throw new PlatformValidationError("rule must be R1 through R6");
    return ok(store.listControlModelAdvisories({ ruleId, limit: readLimit(query) }));
  }
  if (get && route === "/v1/digest") {
    const window = query.get("window") ?? "01:00Z";
    if (!isDigestWindow(window)) throw new PlatformValidationError("invalid digest window");
    const now = new Date();
    const [liveSpend, hostMetrics] = await Promise.all([
      semonSpend?.readBundle(), window === "weekly" ? null : readouts.readHostMetrics(now),
    ]);
    return ok(generateOwnerDigest(store, { window, now, liveSpend, hostMetrics,
      digestMergeOwners: store.displayConfig.digestMergeOwners, repoAliases }));
  }
  if (post && route === "/v1/checkpoints/self") {
    const input = await body<AddCheckpointInput & { callerThread: string; laneSlug?: string }>();
    if (Object.hasOwn(input, "callerEnvironment")) throw new PlatformApiError(403, "caller identity fields are supplied by the authenticated session", "caller_identity_forbidden");
    if (identity.boundLaneSlug !== undefined && input.laneSlug !== undefined && input.laneSlug !== identity.boundLaneSlug) throw new PlatformApiError(403, "This token cannot write checkpoints for another lane");
    const thread = callerThread(input, identity);
    const result = store.addCheckpointAsOwner(thread, { ...input, callerEnvironment: identity.environment });
    identity.targetLaneId = () => result.laneId;
    identity.actor = thread;
    return created(result);
  }
  if (get && route === "/v1/checkpoints") {
    const id = query.get("id");
    if (id !== null) {
      const checkpoint = store.getCheckpoint(id);
      if (!checkpoint || (query.has("lane") && checkpoint.laneSlug !== query.get("lane"))) {
        throw new PlatformNotFoundError("Checkpoint not found");
      }
      return ok(restrictedRead ? projectDashboardCheckpoint(checkpoint) : checkpoint);
    }
    const checkpoints = store.listCheckpoints({
      laneSlug: query.get("lane") ?? undefined, kind: query.get("kind") ?? undefined,
      since: query.get("since") ?? undefined, refId: query.get("ref") ?? undefined, limit: feedLimit(query),
    });
    return ok(restrictedRead ? checkpoints.map(projectDashboardCheckpoint) : checkpoints);
  }
  if (post && route === "/v1/announcements/self") {
    const input = await body<CreateAnnouncementInput & { callerThread: string }>();
    const thread = callerThread(input, identity);
    const result = store.createAnnouncementAsOwner(thread, input);
    identity.targetLaneId = () => result.authorLaneId;
    identity.actor = thread;
    return created(result);
  }
  if (get && route === "/v1/announcements") {
    return ok(store.listAnnouncements({
      laneSlug: query.get("lane") ?? undefined,
      callerThread: identity.interface === "mcp"
        ? (querySwitch(query, "unread") && !query.has("lane") ? identity.thread : undefined)
        : query.get("callerThread") ?? undefined,
      unreadOnly: querySwitch(query, "unread"), includeExpired: querySwitch(query, "includeExpired"), limit: feedLimit(query),
    }));
  }
  const announcementRead = post ? /^\/v1\/announcements\/([^/]+)\/self-read$/.exec(route)?.[1] : undefined;
  if (announcementRead !== undefined) {
    const input = await body<{ callerThread?: string }>();
    const thread = callerThread(input, identity);
    const result = store.markAnnouncementReadAsOwner(decodeURIComponent(announcementRead), thread);
    identity.targetLaneId = () => store.laneForOwnerThread(thread).id;
    identity.actor = thread;
    return ok(result);
  }
  if (get) {
    const response = decisionReadRoute(store, route, query, readLimit, restrictedRead ? projectDashboardDecision : undefined);
    if (response !== undefined) return response;
  }
  const decisionWrite = await decisionWriteRoute(store, method, route, identity, body, callerThread, callerActor,
    (status, message) => new PlatformApiError(status, message));
  if (decisionWrite !== undefined) return decisionWrite;
  if (route === "/v1/lanes") {
    if (get) {
      const lanes = store.listLanes(readLimit(query));
      return ok(restrictedRead ? lanes.map(projectDashboardLane) : lanes);
    }
    if (post) {
      const input = await body<CreateLaneInput & { callerThread?: string }>();
      if (isPrivilegedLane(input.slug, input.role)) requireLaneOwnerIdentity();
      const thread = input.group === undefined ? undefined : callerThread(input, identity);
      if (thread !== undefined) identity.actor = thread;
      const result = store.createLane(input, undefined, thread === undefined ? undefined : { thread, environmentId: identity.environment });
      identity.targetLaneId = () => result.id;
      return created(result);
    }
  }
  if (route === "/v1/lanes/checkin" || route === "/v1/lanes/nudges") {
    if (!get) throw new PlatformNotFoundError("route not found");
    return ok(await laneActivityResponse(route, query, store.displayConfig.silentLaneHours, readouts.readHostMetrics,
      new Date(options.now?.() ?? Date.now()), request => store.readLaneCheckin(request)));
  }
  if (get && route === "/v1/current-state") {
    const asOf = query.get("asOf");
    const now = asOf === null ? new Date(options.now?.() ?? Date.now()) : new Date(isoTimestamp(asOf, "asOf"));
    return ok(readCurrentStateAudit(store, now));
  }
  if (get && route === rosterPeersPath) {
    return rosterPeersResponse(query, readouts?.laneDisplayMetadata, limit => store.renderPeersMarkdown(new Date(), limit));
  }
  if (get && route === "/v1/goals") {
    const slug = query.get("lane");
    const entry = slug === null ? undefined : store.getLaneBySlug(slug);
    if (entry === null) throw new PlatformNotFoundError(`lane ${slug} not found`);
    const goals = store.listGoals(entry?.id);
    return ok(restrictedRead ? goals.map(projectDashboardGoal) : goals);
  }
  if (get && route === "/v1/goals/audit") {
    const slug = query.get("lane");
    if (slug === null) return ok(store.listGoalAuditEvents(undefined, readLimit(query)));
    const entry = store.getLaneBySlug(slug);
    if (entry === null) throw new PlatformNotFoundError(`lane ${slug} not found`);
    return ok(store.listGoalAuditEvents(entry.id, readLimit(query)));
  }
  if (post && route === "/v1/goals/audit-drift") {
    const input = await body<{ dryRun?: boolean; judgeConfig?: string }>();
    if (input.dryRun !== undefined && typeof input.dryRun !== "boolean") throw new PlatformValidationError("dryRun must be boolean");
    if (identity.interface === "mcp" && input.judgeConfig !== undefined) throw new PlatformValidationError("MCP goal drift uses the platform host judge configuration");
    if (input.judgeConfig !== undefined && typeof input.judgeConfig !== "string") throw new PlatformValidationError("judgeConfig must be a string");
    if (input.judgeConfig !== undefined && !isAbsolute(input.judgeConfig)) throw new PlatformValidationError("judgeConfig must be an absolute path");
    try {
      const now = new Date();
      const availability = await readouts.readAvailability(now);
      return ok(await runGoalDriftAudit(store, {
        now, availability: { availabilityUptime24h: availability.window24h.uptimePct, availabilityObservedAt: availability.latest?.ts ?? null },
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(input.dryRun === undefined ? {} : { dryRun: input.dryRun }),
        ...(input.judgeConfig === undefined ? {} : { judgeConfig: input.judgeConfig }),
      }));
    } catch (error) {
      if (error instanceof GoalDriftConfigError) throw new PlatformValidationError(error.message);
      if (error instanceof GoalDriftJudgeError) throw new PlatformApiError(502, error.message);
      throw error;
    }
  }
  const laneWrite = laneWriteRoute(method, route);
  if (laneWrite?.slug !== undefined) {
    const { slug, action } = laneWrite;
    if (slug === "checkin" || slug === "nudges") throw new PlatformNotFoundError("route not found");
    identity.targetLaneId = () => store.getLaneBySlug(slug)?.id;
    if (action === "move") {
      const input = await body<MoveLaneInput & { callerThread?: string }>();
      return ok(store.moveLane(slug, input, () => {
        const thread = callerThread(input, identity);
        identity.actor = thread;
        return { thread, environmentId: identity.environment };
      }));
    }
    const input = await body<UpdateLaneInput & { callerThread?: string }>();
    const thread = input.group === undefined ? undefined : callerThread(input, identity);
    if (thread !== undefined) identity.actor = thread;
    const caller = thread === undefined ? undefined : { thread, environmentId: identity.environment };
    if (action === "roster") return ok(store.setLaneRoster(slug, input, undefined, caller));
    if (action === "status") {
      if (input.status === undefined) throw new PlatformValidationError("status is required");
      return ok(store.updateLane(slug, { status: input.status }));
    }
    return ok(store.updateLane(slug, input, undefined, caller));
  }
  const lane = /^\/v1\/lanes\/([^/]+)(?:\/(detail|goal|goal\/complete|goal\/self))?$/.exec(route);
  const laneAction = lane?.[2];
  if (lane?.[1] !== undefined && ((laneAction === undefined && get)
    || (get && (laneAction === "detail" || laneAction === "goal"))
    || (put && laneAction === "goal") || (post && (laneAction === "goal/complete" || laneAction === "goal/self")))) {
    const slug = decodeRouteParam(lane[1]);
    if (identity.boundLaneSlug !== undefined && ["goal", "goal/complete", "goal/self"].includes(laneAction ?? "") && slug !== identity.boundLaneSlug) throw new PlatformApiError(403, "This token cannot modify goals for another lane");
    if (!get) identity.targetLaneId = () => store.getLaneBySlug(slug)?.id;
    if (laneAction === "goal/self") {
      const input = await body<{ callerThread: string; laneId?: string; laneSlug?: string } & (
        { action: "set" } & Omit<SetGoalInput, "laneId"> | { action: "complete" } & CompleteGoalOptions
      )>();
      const thread = callerThread(input, identity);
      if (input.action === "set") {
        const result = store.setGoalAsOwner(slug, thread, input);
        identity.actor = thread;
        return ok(result);
      }
      if (input.action === "complete") {
        const result = store.completeGoalAsOwner(slug, thread, input);
        identity.actor = thread;
        return ok(result);
      }
      throw new PlatformValidationError("action must be set or complete");
    }
    const entry = store.getLaneBySlug(slug);
    if (entry === null) throw new PlatformNotFoundError(`lane ${slug} not found`);
    if (get && laneAction === "detail") {
      const zone = viewerZone(query);
      const now = new Date();
      const [hostMetrics, bundle] = await Promise.all([readouts.readHostMetrics(now), semonSpend?.readBundle(undefined, zone.timeZone)]);
      const { alertSourceStatus, hostAlerts } = alertSource(readouts.readHostMetrics.configured, hostMetrics);
      const readSpend = bundle && liveSpendReader(store, now, bundle);
      const detail = readLaneDetail(store, entry, now, store.displayConfig.repoAliases, hostMetrics?.threadContexts, readLimit(query, 100),
        { alertSourceStatus, monitoringAlerts: laneAlerts(entry, hostAlerts) }, readSpend,
        restrictedRead ? projectDashboardLaneTimeline : undefined);
      const respond = (result: typeof detail) => ok(restrictedRead ? projectDashboardLaneDetail(result) : result);
      if (detail.goal?.metricSource !== "ostrom:uptime_24h") return respond(detail);
      const availability = await readouts.readAvailability(now);
      const metricInput = store.evaluateGoalMetricSource(detail.goal, {
        availabilityUptime24h: availability.window24h.uptimePct,
        availabilityObservedAt: availability.latest?.ts ?? null,
      });
      return respond({ ...detail, goal: { ...detail.goal, ...metricInput } });
    }
    if (get && laneAction === "goal") {
      const goal = store.getLatestGoal(entry.id);
      if (goal === null) return ok(null);
      const availability = goal.metricSource === "ostrom:uptime_24h" ? await readouts.readAvailability(new Date()) : null;
      return ok({ ...goal, ...store.evaluateGoalMetricSource(goal, availability === null ? undefined : {
        availabilityUptime24h: availability.window24h.uptimePct,
        availabilityObservedAt: availability.latest?.ts ?? null,
      }) });
    }
    if (get) return ok({ ...entry, goal: store.getLatestGoal(entry.id) });
    if (put) return ok(store.setGoal({ ...await body<Omit<SetGoalInput, "laneId">>(), laneId: entry.id }));
    const payload = await readBody(true);
    return ok(store.completeGoal(entry.id, payload === undefined ? undefined : objectBody<CompleteGoalOptions>(payload)));
  }
  if (get && route === "/v1/policy/rules") return ok(store.listPolicyRules());
  if (get && route === "/v1/policy/events") {
    const incident = query.get("incident");
    if (incident !== null) {
      const event = store.getOwnerIncident(incident);
      if (!event) throw new PlatformNotFoundError("Incident not found");
      return ok({ ...event, title: policyIncidentTitle(event) });
    }
    const ownerSince = query.get("ownerSince");
    if (ownerSince !== null) {
      const since = Date.parse(ownerSince);
      if (!Number.isFinite(since)) throw new PlatformValidationError("invalid ownerSince");
      return ok(store.listRecentOwnerAlerts(new Date(since).toISOString(), readLimit(query) ?? 25));
    }
    const lane = query.get("lane");
    const entry = lane === null ? null : store.getLaneBySlug(lane);
    if (lane !== null && entry === null) throw new PlatformNotFoundError(`lane ${lane} not found`);
    const limit = feedLimit(query);
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new PlatformValidationError("invalid limit");
    return ok(store.listPolicyEvents({
      ruleCode: query.get("rule") ?? query.get("ruleCode") ?? undefined,
      laneId: entry?.id ?? query.get("laneId") ?? undefined, limit,
    }));
  }
  if (post && route === "/v1/reminders/sync") {
    const input = await body<SyncDigestRemindersInput>();
    if (options.httpToken && (typeof input.source !== "string" || !options.httpToken.reminderSources?.includes(input.source))) throw new PlatformApiError(403, "This token is not authorized for that reminder source");
    return ok(store.syncDigestReminders(input));
  }
  if (get && route === "/v1/reminders") return ok(store.listDigestReminders(query.get("source") ?? undefined, readLimit(query)));
  if (route === "/v1/friction") {
    if (get) return ok(store.listFriction({ ...Object.fromEntries(query) as { status?: FrictionStatus; kind?: FrictionKind }, limit: readLimit(query) }));
    if (post) {
      const input = await body<RecordFrictionInput>();
      identity.targetLaneId = () => input.laneId;
      return created(store.recordFriction(input));
    }
  }
  const friction = /^\/v1\/friction\/([^/]+)$/.exec(route);
  if (method === "PATCH" && friction?.[1] !== undefined) {
    const result = store.updateFriction(decodeURIComponent(friction[1]), await body<UpdateFrictionInput>());
    identity.targetLaneId = () => result.laneId;
    return ok(result);
  }
  if (route === "/v1/budgets") {
    if (get) return ok(store.listBudgets(readLimit(query)));
    if (put) {
      const input = await body<UpsertBudgetInput>();
      if (input.scopeKind === "lane") identity.targetLaneId = () => input.scopeId;
      return ok(store.upsertBudget(input));
    }
  }
  if (get && route === "/v1/agents") return ok(store.listAgents(undefined, readLimit(query)));
  const semonLink = /^\/v1\/runs\/([^/]+)\/semon-session$/.exec(route);
  if (put && semonLink?.[1] !== undefined) {
    const { sessionUid } = await body<{ sessionUid: string }>();
    return ok(store.linkRunSemonSession(decodeURIComponent(semonLink[1]), sessionUid));
  }
  if (get && route === "/v1/runs") {
    const active = query.get("active");
    if (active !== null && active !== "true" && active !== "false") throw new PlatformValidationError("active must be true or false");
    return ok(store.listRuns({
      active: active === null ? undefined : active === "true", lane: readLaneFilter(store, query), limit: readLimit(query),
    }));
  }
  throw new PlatformNotFoundError("route not found");
}

export async function requestBody(
  request: IncomingMessage, allowEmpty = false, limit = bodyLimit, observe?: (body: Buffer) => void,
): Promise<unknown> {
  const tooLarge = () => new PlatformApiError(413, `request body exceeds ${limit === bodyLimit ? "1 MiB" : "16 KiB"}`);
  if (Number(request.headers["content-length"]) > limit) throw tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw tooLarge();
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  observe?.(bytes);
  const text = bytes.toString("utf8");
  if (allowEmpty && text.trim() === "") return undefined;
  return JSON.parse(text) as unknown;
}

export function rosterSnapshotStatus(etag: string, condition: RequestHeaders["if-none-match"]) {
  const tags = typeof condition === "string" ? condition : condition?.join(",") ?? "";
  const unchanged = tags.split(",").some((tag) => {
    const value = tag.trim();
    return value === "*" || value === etag || value === `W/${etag}`;
  });
  return { status: unchanged ? 304 : 200, headers: { etag, "cache-control": "private, no-cache" } };
}

export function reply(response: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void {
  response.setHeader("content-type", "application/json");
  for (const [name, value] of Object.entries(headers ?? {})) response.setHeader(name, value);
  response.statusCode = status;
  if (status === 304) response.end();
  else response.end(Buffer.isBuffer(body) ? body : `${JSON.stringify(body)}\n`);
}

function sqliteStatus(error: Error): number | undefined {
  if (!("code" in error) || error.code !== "ERR_SQLITE_ERROR" || !("errcode" in error)) return undefined;
  switch (error.errcode) {
    case 1555: // SQLITE_CONSTRAINT_PRIMARYKEY
    case 2067: // SQLITE_CONSTRAINT_UNIQUE
      return 409;
    case 1811: // SQLITE_CONSTRAINT_TRIGGER
      return error.message === "decision already exists" ? 409 : undefined;
    case 275: // SQLITE_CONSTRAINT_CHECK
    case 787: // SQLITE_CONSTRAINT_FOREIGNKEY
    case 1299: // SQLITE_CONSTRAINT_NOTNULL
    case 3091: // SQLITE_CONSTRAINT_DATATYPE
      return 400;
    default:
      return undefined;
  }
}

export function apiError(error: unknown): PlatformApiError {
  if (error instanceof GroupMessagePolicyError) return new PlatformApiError(403, error.message, error.reason, "Change the target or message kind to match lane messaging policy.");
  if (error instanceof PlatformApiError) return error;
  if (error instanceof ConnectorError) return new PlatformApiError(error.status, error.message, error.code);
  if (error instanceof M4WritePolicyError) return new PlatformApiError(403, error.message, error.code);
  if (error instanceof M4AuditWriteError) {
    return new PlatformApiError(500, "The T3 action succeeded, but the success audit could not be written", "audit_write_failed");
  }
  if (error instanceof M4BusyError) return new PlatformApiError(409, error.message);
  if (error instanceof T3PairingError) return new PlatformApiError(400, error.message);
  if (error instanceof T3AdapterError) return new PlatformApiError(502, error.message);
  if (error instanceof SemonApiUpstreamError || error instanceof SemonApiValidationError) {
    return new PlatformApiError(502, error.message);
  }
  if (error instanceof PlatformValidationError || error instanceof SemonPricingPilotValidationError
    || error instanceof SemonDigestCostValidationError || error instanceof SemonSyncConfigError
    || error instanceof SyntaxError || error instanceof URIError) {
    return new PlatformApiError(400, error.message);
  }
  if (error instanceof PlatformNotFoundError) return new PlatformApiError(404, error.message);
  if (error instanceof PlatformConflictError) return new PlatformApiError(409, error.message);
  if (error instanceof PlatformForbiddenError) return new PlatformApiError(403, error.message);
  if (error instanceof DecisionReplayError) return new PlatformApiError(409, error.message, "confirmation_consumed");
  if (error instanceof DecisionExpiredError) return new PlatformApiError(410, error.message, "decision_expired");
  if (error instanceof DecisionStateError) return new PlatformApiError(409, error.message);
  if (error instanceof Error) {
    if ("code" in error && (error.code === "ENOENT" || error.code === "ECONNREFUSED")) {
      return new PlatformApiError(503, error.message, "platform_unavailable", "Start the platform daemon or select a reachable socket.");
    }
    const status = sqliteStatus(error);
    if (status !== undefined) return new PlatformApiError(status, error.message);
  }
  return new PlatformApiError(500, "internal platform error");
}

export interface PlatformApiServer {
  telegramUrl?: string;
  httpUrl?: string;
  close(): Promise<void>;
}

export async function startPlatformApiServer({
  store, socketPath, env = process.env, fetchAccessJwks, fetchHayekAccessJwks = fetchAccessJwks, now = Date.now,
  instanceId, readProductGitHub,
  connectorListen = env["OSTROM_CONNECTOR_LISTEN"],
  connectorHost = env["OSTROM_CONNECTOR_HOST"], externalInboxTrialOwner, telegramLoopback,
  httpListen, httpTokensFile,
  kirznerFetch = fetch, adoptionFeedFetch = fetch, semonFetch = fetch, semonSpendOptions, ownerLogOptions,
  controlModelIntervalMs = process.env["NODE_TEST_CONTEXT"] === undefined ? controlModelWindowMs : 0,
  ownerSubPinPath = env["OSTROM_M4_OWNER_SUB_FILE"] ?? join(stateDirectory(env), "owner-sub.pin"),
}: {
  store: PlatformStore;
  socketPath: string;
  env?: NodeJS.ProcessEnv;
  fetchAccessJwks?: CloudflareAccessOptions["fetchJwks"];
  fetchHayekAccessJwks?: CloudflareAccessOptions["fetchJwks"];
  now?: () => number;
  readProductGitHub?: typeof readGitHub;
  instanceId?: string;
  connectorListen?: string | undefined;
  connectorHost?: string | undefined;
  externalInboxTrialOwner?: string;
  telegramLoopback?: TelegramLoopbackOptions;
  httpListen?: string | undefined;
  httpTokensFile?: string | undefined;
  kirznerFetch?: typeof fetch;
  adoptionFeedFetch?: typeof fetch;
  semonFetch?: typeof fetch;
  semonSpendOptions?: SemonSpendOptions;
  ownerLogOptions?: SemonOwnerLogOptions;
  controlModelIntervalMs?: number;
  ownerSubPinPath?: string;
}): Promise<PlatformApiServer> {
  const laneDisplayMetadata = await optionalLaneDisplayMetadata(env);
  const verifyIdentity = createIdentityShadowVerifier(identityAudience(instanceId, env),
    (keyId) => store.getIdentityKey(keyId), now);
  function shadowRequest(request: IncomingMessage, path: string) {
    let attribution: IdentityShadowAttribution | undefined;
    const observe = (bytes?: Buffer) => attribution ??= verifyIdentity(request.headersDistinct, request.method, path, bytes);
    return {
      observeIdentity: () => observe(),
      readBody: (allowEmpty?: boolean, limit?: number) => requestBody(request, allowEmpty, limit, observe),
    };
  }
  const httpAddress = httpListen === undefined ? undefined : parseHttpListen(httpListen);
  const deployment = platformDeployment(env);
  if (httpAddress !== undefined && httpTokensFile === undefined) throw new Error("--http-listen requires --http-tokens-file");
  if (httpAddress === undefined && httpTokensFile !== undefined) throw new Error("--http-tokens-file requires --http-listen");
  let httpTokens = httpTokensFile === undefined ? [] : loadHttpTokens(httpTokensFile);
  if (externalInboxTrialOwner !== undefined && (!store.externalInboxTrialEnabled || connectorListen !== undefined)) {
    throw new PlatformValidationError("the test owner is allowed only on a private External-Agent Inbox trial socket");
  }
  const parent = dirname(socketPath);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const stat = lstatSync(parent);
  const uid = process.getuid?.();
  if (stat.isSymbolicLink() || !stat.isDirectory() || (stat.mode & 0o077) !== 0
    || (uid !== undefined && stat.uid !== uid)) {
    throw new PlatformValidationError("socket parent must be a private directory owned by the current user");
  }
  const teamDomain = env["OSTROM_CF_ACCESS_TEAM_DOMAIN"];
  const aud = env["OSTROM_CF_ACCESS_AUD"];
  let verifyAccess: ReturnType<typeof cloudflareAccessVerifier> | undefined;
  try {
    if (teamDomain !== undefined || aud !== undefined) {
      verifyAccess = cloudflareAccessVerifier({
        teamDomain: teamDomain ?? "", aud: aud ?? "", ...(fetchAccessJwks === undefined ? {} : { fetchJwks: fetchAccessJwks }),
      });
    }
  } catch (error) {
    console.error("M4 owner routes disabled due to invalid Cloudflare Access configuration.", (error as Error).message);
  }
  const hayekAud = env["OSTROM_HAYEK_ACCESS_AUD"];
  const expectedHayekServiceName = env["OSTROM_HAYEK_SERVICE_TOKEN_COMMON_NAME"]?.trim();
  let verifyHayekAccess: typeof verifyAccess;
  try {
    if (hayekAud !== undefined) {
      if (hayekAud === aud) throw new Error("Hayek and dashboard Cloudflare Access require separate audiences");
      verifyHayekAccess = cloudflareAccessVerifier({
        teamDomain: env["OSTROM_HAYEK_ACCESS_TEAM_DOMAIN"]?.trim() || teamDomain || "",
        aud: hayekAud, now, clockSkewSeconds: 0,
        ...(fetchHayekAccessJwks === undefined ? {} : { fetchJwks: fetchHayekAccessJwks }),
      });
    }
  } catch (error) {
    console.error("Hayek routes disabled due to invalid Cloudflare Access configuration.", (error as Error).message);
  }
  const hayekWriteReplay = new Map<string, number>();
  function reserveHayekWriteReplay(requestIds: string[] | undefined, claims: Exclude<AccessClaims, false>,
    route: string, decisionId: string, action: string): () => void {
    const time = now();
    if (claims.exp !== undefined && claims.exp <= time / 1000) throw new PlatformForbiddenError("Forbidden");
    const requestId = requestIds?.[0];
    if (requestIds !== undefined && (requestIds.length !== 1 || requestId === undefined ||
        !/^[^\p{Cc}\p{Cf}]{1,128}$/u.test(requestId))) {
      throw new PlatformValidationError("expected a single Hayek request ID of 1–128 non-control characters");
    }
    const keys: string[] = [];
    if (requestId !== undefined) keys.push(`request:${sha256Hex(requestId)}`);
    if (claims.jti) keys.push(`jwt:${sha256Hex(JSON.stringify([route, decisionId, action, claims.jti]))}`);
    for (const [key, expiry] of hayekWriteReplay) {
      if (expiry <= time) hayekWriteReplay.delete(key);
    }
    if (keys.some((key) => hayekWriteReplay.has(key))) {
      throw new PlatformApiError(409, "Replayed Hayek request", "replay_detected");
    }
    // Retain live entries when full so earlier requests cannot be replayed.
    if (hayekWriteReplay.size + keys.length > 10_000) throw new PlatformApiError(503, "Hayek replay cache is full");
    const expiry = claims.exp === undefined ? time + 10 * 60_000 : Math.min(claims.exp * 1000, time + 86_400_000);
    for (const key of keys) hayekWriteReplay.set(key, expiry);
    return () => { for (const key of keys) hayekWriteReplay.delete(key); };
  }
  function authenticate(claims: AccessClaims | undefined, decisionWrite = false): string | OwnerIdentity | M4WritePolicyError {
    if (decisionWrite) {
      if (!claims || !claims.sub || !claims.email?.trim()) {
        throw new PlatformApiError(401, "a verified Cloudflare Access subject and email are required", "owner_identity_required");
      }
      return { email: claims.email, sub: claims.sub };
    }
    if (externalInboxTrialOwner !== undefined) return externalInboxTrialOwner;
    if (verifyAccess === undefined) {
      return new M4WritePolicyError("policy_unconfigured", "configure the Cloudflare Access team domain and audience");
    }
    if (!claims || !claims.email?.trim()) {
      return new M4WritePolicyError("owner_identity_required", "a verified Cloudflare Access email is required");
    }
    return { email: claims.email, ...(claims.sub === undefined ? {} : { sub: claims.sub }) };
  }
  const listener = connectorListen === undefined ? undefined : parseConnectorListen(connectorListen);
  const hub = listener === undefined ? undefined
    : new ConnectorHub(store, loadOrCreateServerSigningKey(join(stateDirectory(env), "connector")));
  const configuredOwnerSub = env["OSTROM_M4_OWNER_SUB"];
  const useOwnerSubPin = configuredOwnerSub === undefined && externalInboxTrialOwner === undefined;
  let ownerSub = configuredOwnerSub;
  if (useOwnerSubPin) {
    try {
      ownerSub = await readOwnerSubPin(ownerSubPinPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const policy = createServerWritePolicyConfig({
    chiefPmSessionId: externalInboxTrialOwner === undefined ? env["OSTROM_M4_CHIEF_PM_SESSION_ID"] : "trial-owner",
    chiefPmEnvironmentId: env["OSTROM_M4_CHIEF_PM_ENVIRONMENT_ID"],
    ownerSub: () => ownerSub,
    ownerEmails: externalInboxTrialOwner === undefined
      ? (env["OSTROM_M4_OWNER_EMAILS"] ?? "").split(",").filter((email) => email.trim() !== "")
      : [externalInboxTrialOwner],
  });
  const control = new M4Control(store, new T3OrchestratorAdapter({
    secretDirectory: join(stateDirectory(env), "t3-host-secrets"),
    redirectUri: env["OSTROM_M4_OAUTH_REDIRECT_URI"],
    binding: (id, includeInactive) => store.getOrchestratorHostBinding(id, includeInactive),
  }), policy, hub, env["OSTROM_DECISION_OUTBOX_INBOX_ENABLED"] === "1" ? "inbox" : "legacy");
  let decisionOutbox: ReturnType<typeof startDecisionOutbox> | undefined;
  let laneInboxRouter: ReturnType<typeof startLaneInboxRouter> | undefined;
  function startOutbox() {
    if (decisionOutbox === undefined && externalInboxTrialOwner === undefined && policy.ownerSub) {
      decisionOutbox = startDecisionOutbox(store, {
        threadId: env["OSTROM_M4_CHIEF_PM_SESSION_ID"]?.trim() || null,
        environmentId: env["OSTROM_M4_CHIEF_PM_ENVIRONMENT_ID"]?.trim() || null,
        t3Url: env["OSTROM_T3_URL"] ?? defaultLocalT3Url,
        tokenPath: env["OSTROM_T3_TOKEN_PATH"] ?? defaultConnectorT3TokenPath(env),
      });
    }
  }
  function startInboxRouter() {
    if (laneInboxRouter === undefined && externalInboxTrialOwner === undefined && env["OSTROM_INBOX_ROUTER_ENABLED"] === "1") {
      laneInboxRouter = startLaneInboxRouter(store, {
        t3Url: env["OSTROM_T3_URL"] ?? defaultLocalT3Url,
        tokenPath: env["OSTROM_T3_TOKEN_PATH"] ?? defaultConnectorT3TokenPath(env),
      });
    }
  }

  async function pinOwnerSub(claims: AccessClaims | undefined) {
    if (ownerSub !== undefined || !claims || !claims.email || !claims.sub || claims.sub !== claims.sub.trim()) return;
    try {
      verifyOwnerActor({ email: claims.email }, policy.ownerEmails);
    } catch (error) {
      if (error instanceof M4WritePolicyError) return;
      throw error;
    }
    const directory = dirname(ownerSubPinPath);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || (uid !== undefined && stat.uid !== uid)) {
      throw new Error("Owner subject pin directory must be private and owned by the current user");
    }
    try {
      writeFileSync(ownerSubPinPath, claims.sub + "\n", { flag: "wx", mode: 0o600 });
      ownerSub = claims.sub;
      console.log("sub pinned");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      ownerSub = await readOwnerSubPin(ownerSubPinPath);
    }
    startOutbox();
  }

  const readouts: Readouts = {
    readProductGitHub, laneDisplayMetadata,
    build: readPlatformBuild(), readAvailability: availabilityReader(env),
    readHostMetrics: hostMetricsReader(env, fetch, (incidents) => {
      store.rememberHostIncidents(incidents, new Date(now() - recentHistoryMs).toISOString());
    }),
    readQualityAudits: qualityAuditsReader(env),
  };
  const semonSpendClient = createSemonSpendClient({
    env, fetcher: semonFetch, now, ...semonSpendOptions,
  });
  const ownerLog = createOwnerLogHandler({ env, ...ownerLogOptions }, () => store);
  const socketIsPrivate = () => {
    try {
      const socket = lstatSync(socketPath);
      return socket.isSocket() && (socket.mode & 0o7777) === 0o600 && socket.uid === process.geteuid?.();
    } catch {
      return false;
    }
  };
  // Warm the bounded tail before serving requests. Later reads process newly appended lines.
  await readouts.readAvailability();
  const server = createServer(async (request, response) => {
    try {
      const path = request.url ?? "/";
      const pathname = path.split("?", 1)[0]!;
      if (isOwnerLogPath(pathname)) {
        return await ownerLog(request, response, path, { surface: "socket", socketIsPrivate });
      }
      if (pathname.startsWith(hayekPrefix)) {
        const method = hayekRouteMethod(pathname);
        if (method === undefined) throw new PlatformApiError(404, "Not found");
        if (request.method !== method) {
          response.setHeader("Allow", method);
          throw new PlatformApiError(405, "Method not allowed");
        }
        const headers = request.headersDistinct;
        const shadow = shadowRequest(request, path);
        const identity: RequestIdentity = { interface: "hayek", actor: "unverified", observeIdentity: shadow.observeIdentity };
        const encodedRequestId = hayekDeepRequestPath.exec(pathname)?.[1];
        const result = await auditCapabilityWrite(store, method, path, identity, async () => {
          if (pathname === hayekDeepRequestsPath || encodedRequestId !== undefined) {
            const claims = await verifyHayekAccess?.(headers[hayekServiceAssertionHeader]);
            const serviceName = hayekServiceIdentity(claims, expectedHayekServiceName);
            if (!serviceName) throw new PlatformForbiddenError("Forbidden");
            identity.actor = `service:${serviceName}`;
            if (encodedRequestId !== undefined) {
              const requestId = decodeURIComponent(encodedRequestId);
              if (!hayekDeepRequestIdPattern.test(requestId)) throw new PlatformValidationError("invalid request_id");
              const entry = store.getHayekDeepRequest(requestId);
              if (entry === null) throw new PlatformNotFoundError("Deep Request not found");
              const { decision, evidence } = entry;
              return { status: 200, body: {
                request_id: requestId, decision_id: decision.id, status: mapDeepRequestStatus(decision.status),
                workspace: evidence.workspace, created_at: decision.createdAt, decided_at: decision.decidedAt,
              } };
            }
            if (!/^application\/json\s*(?:;|$)/i.test(request.headers["content-type"] ?? "")) {
              throw new PlatformApiError(415, "Expected application/json");
            }
            const body = objectBody<Record<string, unknown>>(await shadow.readBody(false, hayekWriteBodyLimit));
            const { decision, created, requestId } = store.createHayekDeepRequest(body, serviceName);
            return { status: created ? 201 : 200, body: {
              request_id: requestId, decision_id: decision.id, status: mapDeepRequestStatus(decision.status),
            } };
          }
          const claims = await verifyHayekAccess?.(headers[hayekAssertionHeader]);
          if (!claims || claims.common_name || !claims.email || !claims.sub) throw new PlatformForbiddenError("Forbidden");
          const owner = verifyDecisionOwner({ email: claims.email, sub: claims.sub }, policy);
          identity.actor = "owner via hayek";
          if (method === "GET") {
            return dispatchPlatformRequest(store, method, `/v1/${path.slice(hayekPrefix.length)}`, () => requestBody(request));
          }
          if (!/^application\/json\s*(?:;|$)/i.test(request.headers["content-type"] ?? "")) {
            throw new PlatformApiError(415, "Expected application/json");
          }
          const body = objectBody<Record<string, unknown>>(await shadow.readBody(false, hayekWriteBodyLimit));
          identity.payload = body;
          if (!hayekDecisionActionAllowed(pathname, body.action)) throw new PlatformForbiddenError("Forbidden");
          const route = `/v1/${pathname.slice(hayekPrefix.length)}`;
          if (!isOwnerDecisionWrite(route, body.action)) throw new PlatformValidationError("invalid decision ID");
          const decisionId = route === "/v1/m4/confirmations"
            ? (typeof body.decisionId === "string" ? body.decisionId.trim() : "")
            : decodeURIComponent(route.match(/^\/v1\/m4\/decisions\/([^/]+)\/resolve$/)?.[1] ?? "");
          const releaseReplay = reserveHayekWriteReplay(headers[hayekRequestIdHeader], claims, route, decisionId,
            typeof body.action === "string" ? body.action : "");
          let updated: unknown;
          try {
            updated = await control.write(route, body, owner, "hayek");
          } catch (error) {
            releaseReplay();
            throw error;
          }
          if (route !== "/v1/m4/confirmations") decisionOutbox?.wake();
          return { status: 200, body: updated };
        });
        return reply(response, result.status, result.body);
      }
      const assertions = request.headersDistinct["cf-access-jwt-assertion"];
      let access: Promise<AccessClaims> | undefined;
      const requestAccess = () => externalInboxTrialOwner === undefined ? (access ??= verifyAccess?.(assertions)) : undefined;
      if (useOwnerSubPin && ownerSub === undefined && assertions !== undefined) await pinOwnerSub(await requestAccess());
      let recentViewer: string | undefined;
      if (pathname === recentPath || pathname === recentSeenPath) {
        const claims = await requestAccess();
        if (claims && claims.sub && claims.email?.trim() && !claims.common_name) {
          recentViewer = sha256Hex(JSON.stringify([teamDomain?.replace(/\/$/, ""), claims.sub]));
        }
        if (request.method === "POST" && pathname === recentSeenPath) {
          if (!recentViewer || !decisionRequestOrigin(request.headersDistinct, request.headers[dashboardOriginHeader] as string | undefined)) {
            throw new PlatformForbiddenError("Recent receipts require a verified viewer from the dashboard");
          }
          const { keys, ...extra } = objectBody<Record<string, unknown>>(await requestBody(request, false, 16 * 1024));
          if (Object.keys(extra).length) throw new PlatformValidationError("Send only the event keys from Recent");
          return reply(response, 200, markRecent(store, now(), recentViewer, keys));
        }
      }

      if (request.method === "GET" && request.url === telegramDeliveryStatusPath) {
        return reply(response, 200, { deliveries: store.listTelegramDeliveryStatuses() });
      }
      if (request.method === "POST" && request.url === collectKirznerSocketPath) {
        // The private socket can request a pull. Publication records come from Kirzner or configured feeds.
        const { configFile, tokenFile, capturedAt, mode, allowUnconfiguredPosts, ...extra } =
          objectBody<Record<string, unknown>>(await requestBody(request));
        if (Object.keys(extra).length || typeof capturedAt !== "string"
          || (mode !== "full" && mode !== "posts" && mode !== "pages")
          || (allowUnconfiguredPosts !== undefined && (allowUnconfiguredPosts !== true || mode !== "posts"))
          || (configFile !== undefined && (typeof configFile !== "string" || !isAbsolute(configFile)))
          || (tokenFile !== undefined && (typeof tokenFile !== "string" || !isAbsolute(tokenFile)))) {
          throw new PlatformValidationError("invalid Kirzner collection options");
        }
        try {
          return reply(response, 200, await syncKirznerAdoption(store, { configFile, tokenFile, capturedAt, mode,
            ...(allowUnconfiguredPosts === true ? { allowUnconfiguredPosts } : {}),
          }, env, kirznerFetch));
        } catch (error) {
          throw new PlatformApiError(502, error instanceof Error ? error.message : "Kirzner collection failed");
        }
      }
      if (request.method === "POST" && request.url === collectFeedsSocketPath) {
        const { configFile, capturedAt, ...extra } = objectBody<Record<string, unknown>>(await requestBody(request));
        if (Object.keys(extra).length || typeof capturedAt !== "string"
          || typeof configFile !== "string" || !isAbsolute(configFile)) {
          throw new PlatformValidationError("invalid feed collection options");
        }
        try {
          return reply(response, 200, await syncFeedPublications(store, configFile, capturedAt, env, adoptionFeedFetch));
        } catch (error) {
          throw new PlatformApiError(502, error instanceof Error ? error.message : "Feed collection failed");
        }
      }
      const shadow = shadowRequest(request, path);
      const result = await dispatchPlatformRequest(
        store, request.method, path, shadow.readBody, {
          control, authenticate: async (decisionWrite) => authenticate(await requestAccess(), decisionWrite),
          authenticateLaneOwner: async () => {
            const claims = await requestAccess();
            return claims && claims.email && !claims.common_name
              ? { email: claims.email, ...(claims.sub === undefined ? {} : { sub: claims.sub }) } : undefined;
          },
          headers: request.headersDistinct, decisionRecorded: () => decisionOutbox?.wake(),
        }, readouts, { headers: request.headersDistinct, env, semonFetch, semonSpendClient, now, laneInboxRouter,
          instanceId: identityAudience(instanceId, env), observeIdentity: shadow.observeIdentity, recentViewer },
      );
      if (request.method === "POST" && pathname === "/v1/messages/send") laneInboxRouter?.wake();
      reply(response, result.status, result.body, result.headers);
    } catch (error) {
      if (error instanceof DecisionReplayError) {
        return reply(response, 409, { ...apiError(error).payload(),
          outcome: error.audit.action, audit_id: error.audit.audit_id, delivery_status: error.audit.delivery_status });
      }
      const failure = apiError(error);
      if (failure.status === 413) {
        response.setHeader("connection", "close");
        request.resume();
      }
      reply(response, failure.status, failure.payload());
    }
  });

  const close = () => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });

  // Binding fails if another server owns this path. Node removes its own socket on close.
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      try {
        // Restrict access before yielding to any accepted requests.
        chmodSync(socketPath, 0o600);
        resolve();
      } catch (error) {
        void close().then(() => reject(error), reject);
      }
    });
  });
  let telegram: Awaited<ReturnType<typeof startTelegramLoopback>> | undefined;
  let loopback: ReturnType<typeof createServer> | undefined;
  let httpUrl: string | undefined;
  const reloadHttpTokens = () => {
    if (httpTokensFile === undefined) return;
    try {
      httpTokens = loadHttpTokens(httpTokensFile);
    } catch {
      console.error("Could not reload HTTP tokens. Keeping the previous token set.");
    }
  };
  const closeLoopback = async () => {
    process.off("SIGHUP", reloadHttpTokens);
    const server = loopback;
    if (server?.listening) await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  };
  try {
    if (httpAddress !== undefined) {
      const httpServer = createServer(async (request, response) => {
        try {
          const token = requireLoopbackHttpToken(
            httpTokens, request, response, deployment.mode === "fly" ? deployment.tenantId : undefined,
          );
          const path = request.url ?? "/";
          const access = loopbackAccess(request.method, path);
          const denied = access === "socket-only" || !token.scopes.includes(access);
          const route = path.split("?", 1)[0]!;
          if (denied && laneWriteRoute(request.method, route) === undefined
            && !(request.method === "POST" && isM4LaneWriteRoute(route))) {
            throw new PlatformApiError(403, "This token cannot access the route over loopback HTTP");
          }
          const shadow = shadowRequest(request, path);
          const result = await dispatchPlatformRequest(
            store, request.method, path, shadow.readBody, undefined, readouts,
            { httpTokenId: token.id, httpToken: token, headers: request.headersDistinct, loopbackWriteDenied: denied, env, semonFetch, semonSpendClient, now,
              instanceId: identityAudience(instanceId, env), observeIdentity: shadow.observeIdentity },
          );
          reply(response, result.status, result.body, result.headers);
        } catch (error) {
          response.setHeader("Connection", "close");
          const failure = apiError(error);
          reply(response, failure.status, failure.payload());
        }
      });
      loopback = httpServer;
      await new Promise<void>((resolve, reject) => {
        httpServer.once("error", reject);
        httpServer.listen(httpAddress, () => {
          httpServer.off("error", reject);
          resolve();
        });
      });
      const address = httpServer.address();
      if (address === null || typeof address === "string") throw new Error("Expected a bound loopback HTTP address");
      httpUrl = `http://${httpAddress.host === "::1" ? "[::1]" : httpAddress.host}:${address.port}`;
      process.on("SIGHUP", reloadHttpTokens);
    }
    if (telegramLoopback !== undefined) telegram = await startTelegramLoopback(store, telegramLoopback);
    const connector = listener === undefined || hub === undefined ? undefined
      : await startConnectorEdgeServer({ ...listener, store, hub, allowedHosts: connectorHost?.split(",") ?? [] });
    startOutbox();
    startInboxRouter();
    let pendingEvaluation: Promise<void> | undefined;
    const advisoryTimer = controlModelIntervalMs > 0 ? setInterval(() => {
      if (pendingEvaluation !== undefined) return;
      pendingEvaluation = controlModelSources(new Date(now()), readouts, semonSpendClient.configured ? semonSpendClient : undefined)
        .then((sources) => { recordControlModelEvaluation(store, sources); })
        .catch((error: unknown) => { console.error("Control Model shadow evaluation failed.", error); })
        .finally(() => { pendingEvaluation = undefined; });
    }, controlModelIntervalMs).unref() : undefined;
    return {
      ...(telegram === undefined ? {} : { telegramUrl: telegram.url }),
      ...(httpUrl === undefined ? {} : { httpUrl }),
      close: async () => {
        clearInterval(advisoryTimer);
        await Promise.all([connector?.close(), telegram?.close(), closeLoopback(), close()]);
        await pendingEvaluation;
        await decisionOutbox?.close();
        await laneInboxRouter?.close();
      },
    };
  } catch (error) {
    await Promise.all([telegram?.close(), closeLoopback(), close()]);
    await decisionOutbox?.close();
    await laneInboxRouter?.close();
    throw error;
  }
}

export interface PlatformApiTransport {
  apiUrl?: string | undefined;
  tokenFile?: string | undefined;
}

export const rosterSnapshotMaxBytes = 40_960;

export class PlatformApiClient {
  readonly socketPath: string;
  readonly #http: { protocol: "http:" | "https:"; hostname: string; port: number; token: string } | undefined;

  constructor(socketPath: string, { apiUrl, tokenFile }: PlatformApiTransport = {}) {
    this.socketPath = socketPath;
    if (apiUrl !== undefined) {
      const address = parseHttpApiUrl(apiUrl);
      if (tokenFile === undefined) throw new Error("Ostrom API URL requires an API token file");
      this.#http = { ...address, token: readHttpClientToken(tokenFile) };
    }
  }

  private target() {
    const http = this.#http;
    // Keep bearer tokens on a direct loopback connection.
    return http === undefined ? { socketPath: this.socketPath }
      : { protocol: http.protocol, hostname: http.hostname, port: http.port, agent: false as const };
  }

  requestRosterSnapshot(etag?: string): Promise<Buffer | null> {
    return new Promise((resolve, reject) => {
      const signal = AbortSignal.timeout(5_000);
      const connectionError = (error: Error) => reject(signal.aborted ? new Error("roster snapshot request timed out") : error);
      const headers = {
        ...(this.#http === undefined ? {} : { authorization: `Bearer ${this.#http.token}` }),
        ...(etag === undefined ? {} : { "if-none-match": etag }),
      };
      const request = (this.#http?.protocol === "https:" ? httpsRequest : httpRequest)({ ...this.target(), method: "GET", path: "/v1/roster/snapshot", headers, signal }, (response) => {
        switch (response.statusCode) {
          case 304:
            response.resume();
            resolve(null);
            return;
          case 200:
            break;
          default:
            reject(new Error(`roster snapshot returned HTTP ${response.statusCode ?? 500}`));
            response.destroy();
            return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.once("error", connectionError);
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > rosterSnapshotMaxBytes) {
            reject(new Error(`roster snapshot exceeds ${rosterSnapshotMaxBytes} bytes`));
            response.destroy();
          } else chunks.push(chunk);
        });
        response.once("end", () => {
          if (bytes <= rosterSnapshotMaxBytes) resolve(Buffer.concat(chunks, bytes));
        });
      });
      request.once("error", connectionError);
      request.end();
    });
  }

  request<T = unknown>(method: Method, path: string, body?: unknown, callerHeaders?: Record<string, string>): Promise<T> {
    return new Promise((resolve, reject) => {
      const encoded = body === undefined ? undefined : JSON.stringify(body);
      const http = this.#http;
      const headers = { ...(http === undefined ? callerHeaders : { authorization: `Bearer ${http.token}`,
        ...(callerHeaders?.["x-ostrom-caller-thread"] === undefined ? {} : { "x-ostrom-caller-thread": callerHeaders["x-ostrom-caller-thread"] }),
        ...(callerHeaders?.["x-ostrom-caller-environment"] === undefined ? {} : { "x-ostrom-caller-environment": callerHeaders["x-ostrom-caller-environment"] }),
      }), ...(encoded === undefined ? {} : {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(encoded),
      }) };
      const connectionError = (error: Error) => reject(http === undefined ? error : new PlatformApiError(
        503, "Could not reach the Ostrom loopback HTTP API", "platform_unavailable",
        "Check OSTROM_API_URL and whether the platform daemon is listening.",
      ));
      const request = (http?.protocol === "https:" ? httpsRequest : httpRequest)({ ...this.target(), method, path, headers }, (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => { text += chunk; });
        response.once("error", connectionError);
        response.once("end", () => {
          if (method === "GET" && path.split("?", 1)[0] === "/v1/metrics" &&
              response.statusCode === 200 && response.headers["content-type"]?.startsWith("text/plain")) {
            resolve(text as T);
            return;
          }
          try {
            const result: unknown = JSON.parse(text);
            const status = response.statusCode ?? 500;
            if (status >= 200 && status < 300) resolve(result as T);
            else {
              const message = typeof result === "object" && result !== null && "error" in result
                && typeof result.error === "string" ? result.error : `HTTP ${status}`;
              const code = typeof result === "object" && result !== null && "code" in result && typeof result.code === "string"
                ? result.code : undefined;
              const fix = typeof result === "object" && result !== null && "fix" in result && typeof result.fix === "string"
                ? result.fix : undefined;
              reject(new PlatformApiError(status, message, code, fix));
            }
          } catch (error) {
            reject(http === undefined ? error : new PlatformApiError(
              502, `Ostrom loopback HTTP API returned invalid JSON (HTTP ${response.statusCode ?? 500})`,
            ));
          }
        });
      });
      request.once("error", connectionError);
      request.end(encoded);
    });
  }
}
