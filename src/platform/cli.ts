#!/usr/bin/env node

import { existsSync } from "node:fs";
import { access } from "node:fs/promises";
import { validateHeaderValue } from "node:http";
import { isIP } from "node:net";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { inspect } from "node:util";
import postgres from "postgres";
import { readDsn } from "./postgres/dsn.ts";
import { mintPostgresStatusApproval } from "./postgres/oauth.ts";
import { createServerWritePolicyConfig } from "./m4-write-policy.ts";

import {
  approveWithPairingCode, buildAuthorizationRequest, defaultT3TokenDirectory,
  discoverOAuthMetadata, exchangeAuthorizationCode, generatePkcePair, registerOAuthClient,
  saveToken, waitForLoopbackCallback,
} from "../connectors/t3/index.ts";

import {
  collectFeedsSocketPath, collectKirznerSocketPath, defaultPlatformDbPath, defaultPlatformSocketPath, dispatchPlatformRequest,
  apiError, decisionAuditMismatch, platformCallerHeaders, PlatformApiClient, PlatformApiError, rosterSnapshotMaxBytes, startPlatformApiServer, readOwnerSubPin,
} from "./api.ts";
import { createHttpToken, parseHttpApiUrl } from "./http-tokens.ts";
import { adoptionCaptureTime, adoptionValue, collectAdoptionProduct, pageViewTableRows, publishedPostLines, syncFeedPublications, syncKirznerAdoption } from "./adoption.ts";
import type { KirznerCollectionOptions } from "./adoption.ts";
import { buildCliRegistry, capabilities } from "./capabilities.ts";
import { isCheckpointForRef } from "./checkpoint-validation.ts";
import { remoteHttpTransport, remoteTransport } from "./cli-transport.ts";
import type { SshRunner } from "./cli-transport.ts";
import { defaultConnectorT3TokenPath, defaultHostsConfigPath, loadAdoptionProducts, loadAdoptionTokens,
  loadPlatformDisplayConfig, loadPlatformHosts, loadTrackedRepos } from "./config.ts";
import type { PlatformT3Host } from "./config.ts";
import { defaultLocalT3Url } from "./connector-state.ts";
import { authorizeConnectorT3, defaultT3OAuthTimeoutMs, revokeConnectorT3Token } from "./connector-t3-oauth.ts";
import { startPlatformDashboard } from "./dashboard.ts";
import { pollGitHubPrs, RepoSyncBackoff, syncTrackedRepoMerges } from "./github-observer.ts";
import { defaultNativeT3DbPath, readNativeT3OwnerInteractions, readNativeT3OwnerInteractionsAsync } from "./owner-interactions.ts";
import { SemonCliSpendSource, querySemonTeamRollups, refreshSpendSnapshots } from "./spend.ts";
import type { readLaneDetail } from "./lane-detail.ts";
import { formatObservationAge, summarizeControlModelHealth } from "./control-model-health.ts";
import { isDigestWindow } from "./digest.ts";
import { evaluatePolicyAndHealth } from "./policy-observer.ts";
import { dryRunSemonAnalytics } from "./semon-api.ts";
import { createOperatorMcpHandler, runStdioMcp } from "./mcp.ts";
import { startStatusMcp } from "./status-mcp.ts";
import { productsPath } from "./product-read-routes.ts";
import { weeklyPlansPath } from "./weekly-plans.ts";
import { defaultStatusStateDir, mintStatusApproval, statusPublicOrigin } from "./status-mcp-oauth.ts";
import { PlatformNotFoundError, PlatformStore } from "./store.ts";
import { T3HostSupervisor } from "./t3-supervisor.ts";
import type { AdoptionSummary, ControlModelAdvisoryRecord, ControlModelEvaluationResult, ControlModelHealthSnapshot, ControlModelRuleEvaluation, DecisionAudit, DecisionVerification, Goal, Lane, LaneCheckinResponse, PeersMarkdownResponse, GitHubPrCheck, Run, T3ThreadPr, LaneCheckpoint, JsonValue, OwnerInteractionRollupInput } from "./types.ts";
import type { CurrentStateAudit } from "./current-state.ts";

const { commands, aliases, remoteCommands, renderUsage: usage } = buildCliRegistry();

type Call = (method: Parameters<PlatformApiClient["request"]>[0], path: string, body?: unknown) => Promise<unknown>;
type Result = { data: unknown; exitCode?: number; text?: string; read?: boolean };

const readCommands = new Set(capabilities.flatMap(({ mode, cli }) => mode === "read" && "command" in cli ? [cli.command] : []));
const defaultReadBytes = 20_480;
const listLimit = "20";

function tsv(rows: readonly (readonly unknown[])[]): string {
  return rows.map((row) => row.map((cell) => String(cell ?? "").replace(/[\t\r\n]+/g, " ")).join("\t")).join("\n");
}

function controlModelRuleLine(rule: ControlModelRuleEvaluation): string {
  const confirmation = `${rule.windowsConfirmed}/${rule.confirmationWindows}${rule.bypassConfirmation ? " (immediate)" : ""}`;
  const missing = rule.missingInputs.length ? ` · missing ${rule.missingInputs.join(", ")}` : "";
  return `${rule.ruleId} · ${rule.action} · ${rule.lever} · ${confirmation} · ${rule.recommendation}${missing}`;
}

function shortenText(value: string, budget: number): string {
  const suffix = "…";
  return new TextDecoder().decode(Buffer.from(value).subarray(0, budget - Buffer.byteLength(suffix))).replace(/\uFFFD$/, "") + suffix;
}

function byteLength(value: JsonValue): number {
  return Buffer.byteLength(JSON.stringify(value));
}

// Keep complete list entries where they fit and preserve the shape of summary objects.
function fitReadJson(value: JsonValue, budget: number): JsonValue {
  if (byteLength(value) <= budget) return value;
  if (typeof value === "string") {
    let prefix = value.slice(0, budget);
    while (byteLength(prefix + "…") > budget && prefix.length > 0) prefix = prefix.slice(0, Math.floor(prefix.length / 2));
    return budget >= 5 ? prefix.toWellFormed() + "…" : "";
  }
  if (Array.isArray(value)) {
    const rows: JsonValue[] = [];
    let remaining = budget - 2;
    for (const row of value) {
      const size = byteLength(row) + Number(rows.length > 0);
      if (size > remaining) break;
      rows.push(row);
      remaining -= size;
    }
    return rows.length === 0 && value.length > 0 && budget >= 6 ? [fitReadJson(value[0]!, budget - 2)] : rows;
  }
  if (value === null || typeof value !== "object") return null;

  const reduced = { ...value };
  let excess = byteLength(reduced) - budget;
  while (excess > 0) {
    const entries = Object.entries(reduced);
    const [key, field] = entries.reduce((best, entry) => byteLength(entry[1]) > byteLength(best[1]) ? entry : best);
    const size = byteLength(field);
    if (size <= 4) return null;
    const fitted = fitReadJson(field, Math.max(4, size - excess));
    reduced[key] = fitted;
    excess -= size - byteLength(fitted);
  }
  return reduced;
}

function cliOutput(result: Result, json: boolean, bounded: boolean): { output: string; shortened: boolean } {
  const output = json ? JSON.stringify(result.data) : result.text ?? inspect(result.data, { depth: null, colors: false });
  if (!bounded || Buffer.byteLength(output) < defaultReadBytes) return { output, shortened: false };
  return {
    output: json ? JSON.stringify(fitReadJson(JSON.parse(output) as JsonValue, defaultReadBytes - 1))
      : shortenText(output, defaultReadBytes - 1),
    shortened: true,
  };
}

type CompactHealth = {
  generatedAt: string; build: { shortSha: string | null }; hostCount: number; unhealthyHosts: number;
  activeRuns: number; pendingDecisions: number; openAlerts: number;
  availability24h: { uptimePct: number | null }; spendAvailable: boolean;
  hosts: { hostId: string; connectionState: string; lastReconciledAt: string | null }[];
};

const pilotAttemptBatchLimit = 512 * 1024;
const decisionAuditIdPattern = /^audit_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function pilotAttemptBatches(payload: unknown): unknown[] {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return [payload];
  const envelope = payload as Record<string, unknown>;
  const wrapped = typeof envelope["pilotAttempts"] === "object" && envelope["pilotAttempts"] !== null
    && !Array.isArray(envelope["pilotAttempts"]);
  const report = (wrapped ? envelope["pilotAttempts"] : payload) as Record<string, unknown>;
  const fields = ["confirmed", "provisional", "unjoined"] as const;
  if (!fields.every((field) => Array.isArray(report[field]))) return [payload];
  const serializedBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
  if (serializedBytes(payload) <= pilotAttemptBatchLimit) return [payload];

  const makePayload = (arrays: Record<string, unknown[]>) => wrapped
    ? { ...envelope, pilotAttempts: { ...report, ...arrays } }
    : { ...report, ...arrays };
  const emptyArrays = () => Object.fromEntries(fields.map((field) => [field, []])) as Record<string, unknown[]>;
  const batches: unknown[] = [];
  let arrays = emptyArrays();
  let hasEntries = false;
  for (const field of fields) {
    for (const entry of report[field] as unknown[]) {
      arrays[field]!.push(entry);
      if (serializedBytes(makePayload(arrays)) <= pilotAttemptBatchLimit) {
        hasEntries = true;
        continue;
      }
      arrays[field]!.pop();
      if (!hasEntries) throw new UsageError("a pilot-attempt record exceeds the 512 KiB request batch limit");
      batches.push(makePayload(arrays));
      arrays = emptyArrays();
      arrays[field]!.push(entry);
      if (serializedBytes(makePayload(arrays)) > pilotAttemptBatchLimit) {
        throw new UsageError("a pilot-attempt record exceeds the 512 KiB request batch limit");
      }
      hasEntries = true;
    }
  }
  if (!hasEntries) throw new UsageError("pilot-attempt report metadata exceeds the 512 KiB request batch limit");
  batches.push(makePayload(arrays));
  return batches;
}

function aggregatePilotAttemptResults(results: unknown[]): unknown {
  if (results.length === 1) return results[0];
  let hostId: unknown;
  let upsertedAttempts = 0;
  let upsertedUnjoined = 0;
  for (const result of results) {
    if (typeof result !== "object" || result === null || Array.isArray(result)) {
      throw new Error("invalid pilot-attempt record response");
    }
    const response = result as Record<string, unknown>;
    if (typeof response["hostId"] !== "string" || typeof response["upsertedAttempts"] !== "number"
      || typeof response["upsertedUnjoined"] !== "number") {
      throw new Error("invalid pilot-attempt record response");
    }
    hostId = response["hostId"];
    upsertedAttempts += response["upsertedAttempts"];
    upsertedUnjoined += response["upsertedUnjoined"];
  }
  return { hostId, upsertedAttempts, upsertedUnjoined };
}

async function recordPilotAttempts(call: Call, payload: unknown): Promise<unknown> {
  const batches = pilotAttemptBatches(payload);
  const results: unknown[] = [];
  for (const batch of batches) results.push(await call("POST", "/v1/pilot-attempts", batch));
  return aggregatePilotAttemptResults(results);
}

interface CliIO {
  stdin?: Readable;
  fetcher?: typeof fetch;
  stdout?: { write(text: string | Buffer): unknown };
  stderr?: { write(text: string): unknown };
  env?: NodeJS.ProcessEnv;
}

interface OstromIO extends CliIO {
  ssh?: SshRunner;
}

class UsageError extends Error {}

const stdinJsonCommands = new Set(["goal-self", "decision-self", "checkpoint-self", "announcement-self"]);

function parse(argv: readonly string[]): { args: string[]; flags: Map<string, string>; json: boolean } {
  const args: string[] = [];
  const flags = new Map<string, string>();
  let json = false;
  const factoryAnalytics = argv.some((arg, index) => arg === "factory" && argv[index + 1] === "analytics");
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--json") {
      json = true;
    } else if (arg.startsWith("--") && !(arg === "--stdin-json" && stdinJsonCommands.has(args[0] ?? ""))) {
      const equals = arg.indexOf("=");
      const name = equals < 0 ? arg : arg.slice(0, equals);
      const switchFlag = name === "--dry-run" || name === "--browser" || name === "--posts-only" || name === "--pages-only" ||
        name === "--stdin-json" || name === "--pilot-attempts" || name === "--inbox" || name === "--unread" || name === "--include-expired" || name === "--include-parked" ||
        name === "--active" || name === "--all" || name === "--full" ||
        (name === "--summary" && factoryAnalytics) || name === "--local" || name === "--read-only";
      const value = equals < 0 ? (switchFlag ? "" : argv[++index]) : arg.slice(equals + 1);
      if (switchFlag && equals >= 0) throw new UsageError(`${name} takes no value`);
      if (value === undefined || (equals < 0 && value.startsWith("--"))) {
        throw new UsageError(`${name} requires a value`);
      }
      if (flags.has(name)) throw new UsageError(`duplicate option ${name}`);
      flags.set(name, value);
    } else {
      args.push(arg);
    }
  }
  return { args, flags, json };
}

function validateCommand(args: string[], flags: Map<string, string>, allowT3Auth = false, httpConfigured = false) {
  const names = args.map((_, index) => args.slice(0, index + 1).join(" "));
  const name = names.findLast((key) => commands.has(key) || aliases.has(key)) ?? "";
  const command = aliases.get(name) ?? name;
  const schema = commands.get(command);
  const operands = args.slice(name.split(" ").length);
  if (schema === undefined || (command === "auth t3" && !allowT3Auth)
    || (operands.length !== schema.operands && !(schema.optionalOperand && operands.length === 0))
    || operands.some((arg) => arg.trim() === "")) {
    throw new UsageError("invalid command or operands");
  }
  for (const flag of flags.keys()) {
    if (!schema.flags.includes(flag.slice(2)) && !(httpConfigured && flag === "--token-file")) {
      throw new UsageError(`unknown option ${flag}`);
    }
  }
  if (command === "checkpoint list" && flags.get("--ref")?.trim() === "") {
    throw new UsageError("--ref requires a non-empty value");
  }
  if (command === "friction update") {
    if (flags.size === 0) throw new UsageError("friction update requires at least one update flag");
    const status = flags.get("--status");
    if (status !== undefined && status !== "open" && status !== "kept" && status !== "reverted") {
      throw new UsageError("--status must be open, kept or reverted");
    }
  }
  return { command, operand: operands[0] ?? "" };
}

function parseJson(value: string | undefined, name: string): unknown {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new UsageError(`--${name} requires valid JSON`);
  }
}

function parseAnswer(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function parseNumber(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const numeric = Number(value);
  if (value.trim() === "" || !Number.isFinite(numeric)) throw new UsageError(`--${name} requires a number`);
  return numeric;
}

function pollInterval(value: string | undefined, name: string, allowZero = false): number | undefined {
  const ms = parseNumber(value, name);
  if (ms !== undefined && (!Number.isSafeInteger(ms) || (allowZero ? ms !== 0 && ms < 30_000 : ms < 30_000))) {
    throw new UsageError(allowZero ? `--${name} must be 0 or an integer of at least 30000` : `--${name} must be an integer of at least 30000`);
  }
  return ms;
}

function lookbackIso(days: number, now = Date.now()): string {
  return new Date(now - days * 86_400_000).toISOString();
}

function withQuery(path: string, values: Record<string, string | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) query.set(key, value);
  }
  return query.size === 0 ? path : `${path}?${query}`;
}

async function listCheckpoints(call: Call, ref: string | undefined, path: string): Promise<unknown> {
  const data = await call("GET", path);
  if (ref !== undefined && (!Array.isArray(data) || !data.every((row: unknown) => isCheckpointForRef(row, ref)))) {
    const fix = "Upgrade the Ostrom platform daemon to a version that supports checkpoint list --ref.";
    throw new PlatformApiError(502, `Invalid checkpoint list for --ref. ${fix}`, "incompatible_checkpoint_list", fix);
  }
  return data;
}

function flagReaders(flags: Map<string, string>) {
  const optional = (name: string) => flags.get(`--${name}`);
  const required = (name: string) => {
    const value = optional(name);
    if (value === undefined || value.trim() === "") throw new UsageError(`--${name} is required`);
    return value;
  };
  return { optional, required };
}

function goalFields(action: "set" | "complete", flags: Map<string, string>) {
  const { optional, required } = flagReaders(flags);
  const progress = { weekStart: optional("week"), metricCurrent: parseNumber(optional("current"), "current") };
  if (action === "complete") return progress;
  return {
    ...progress, statement: required("statement"), metricName: required("metric"),
    metricTarget: parseNumber(required("target"), "target"), metricUnit: optional("unit"),
    metricSource: optional("metric-source"),
    weeklyPlan: parseJson(optional("plan"), "plan"), approvedDecisionId: optional("approved-decision"),
  };
}

function goalSelfRequest(action: "set" | "complete", slug: string, flags: Map<string, string>, sessionThread?: string) {
  const { optional, required } = flagReaders(flags);
  const thread = optional("thread");
  if (sessionThread && thread !== undefined && thread !== sessionThread) {
    throw new UsageError("--thread must match T3CODE_THREAD_ID");
  }
  const callerThread = sessionThread || required("thread");
  if (callerThread !== callerThread.trim()) throw new UsageError("--thread must be trimmed");
  return { action, slug, callerThread, ...goalFields(action, flags) };
}

export function parseGoalSelfArgs(argv: readonly string[], sessionThread?: string) {
  const action = argv[0];
  if (action !== "set" && action !== "complete") throw new UsageError("expected set or complete");
  const { args, flags } = parse(["goal-self", ...argv]);
  validateCommand(args, flags);
  return goalSelfRequest(action, args[2]!, flags, sessionThread);
}

type GoalSelfRequest = { action: "set" | "complete"; slug: string; callerThread: string };

async function readGoalSelfRequest(stdin: Readable): Promise<GoalSelfRequest> {
  const payload = parseJson(await text(stdin), "stdin-json");
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new UsageError("--stdin-json requires a JSON object");
  }
  const { action, slug, callerThread } = payload as Partial<GoalSelfRequest>;
  if ((action !== "set" && action !== "complete") || typeof slug !== "string" || slug.trim() === ""
    || typeof callerThread !== "string" || callerThread === "" || callerThread !== callerThread.trim()) {
    throw new UsageError("--stdin-json requires action (set or complete), slug and callerThread");
  }
  return { ...payload, action, slug, callerThread };
}

function callGoalSelf(call: Call, { slug, ...body }: GoalSelfRequest): Promise<unknown> {
  return call("POST", `/v1/lanes/${encodeURIComponent(slug)}/goal/self`, body);
}

async function readCallerRequest(stdin: Readable, env: NodeJS.ProcessEnv): Promise<Record<string, unknown> & { callerThread: string }> {
  const payload = parseJson(await text(stdin), "stdin-json");
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new UsageError("--stdin-json requires a JSON object");
  }
  const { callerThread, ...request } = payload as Record<string, unknown>;
  if (typeof callerThread !== "string" || callerThread === "" || callerThread !== callerThread.trim()) {
    throw new UsageError("callerThread must be a non-empty trimmed string");
  }
  const sessionThread = env["T3CODE_THREAD_ID"]?.trim();
  if (sessionThread && callerThread !== sessionThread) {
    throw new UsageError("callerThread must match T3CODE_THREAD_ID");
  }
  return { ...request, callerThread };
}

type LaneFeedCommand = "checkpoint-self" | "announcement-self";

function laneFeedRequest(command: string, operand: string, flags: Map<string, string>, env: NodeJS.ProcessEnv):
  { command: LaneFeedCommand; body: Record<string, unknown> & { callerThread: string } } | undefined {
  const { optional, required } = flagReaders(flags);
  const caller = () => {
    const callerThread = env["T3CODE_THREAD_ID"]?.trim();
    if (!callerThread) throw new UsageError(`T3CODE_THREAD_ID is required for ${command}`);
    return callerThread;
  };
  switch (command) {
    case "checkpoint add":
      return { command: "checkpoint-self", body: {
        callerThread: caller(), kind: required("kind"), summary: required("summary"), laneSlug: optional("lane"),
        ownerLine: optional("owner-line"), evidence: parseJson(optional("evidence"), "evidence"), refId: optional("ref"),
      } };
    case "announcement create":
      return { command: "announcement-self", body: {
        callerThread: caller(), action: "create", title: required("title"), body: required("body"),
        scopeLanes: optional("lanes")?.split(",").map((slug) => slug.trim()), priority: optional("priority"),
        evidence: parseJson(optional("evidence"), "evidence"), expiresAt: optional("expires-at"),
      } };
    case "announcement read":
      return { command: "announcement-self", body: { callerThread: caller(), action: "read", id: operand } };
    case "announcement list":
      if (flags.has("--unread") && !flags.has("--lane")) {
        return { command: "announcement-self", body: {
          callerThread: caller(), action: "list", includeExpired: flags.has("--include-expired"), limit: optional("limit"),
        } };
      }
  }
  return undefined;
}

function callLaneFeedSelf(call: Call, command: LaneFeedCommand, request: Record<string, unknown> & { callerThread: string }) {
  if (command === "checkpoint-self") return call("POST", "/v1/checkpoints/self", request);
  const { action, id, ...input } = request;
  if (action === "create") return call("POST", "/v1/announcements/self", input);
  if (action === "read" && typeof id === "string") {
    return call("POST", `/v1/announcements/${encodeURIComponent(id)}/self-read`, { callerThread: request.callerThread });
  }
  if (action === "list") {
    const { limit, includeExpired } = input;
    if (limit !== undefined && typeof limit !== "string") throw new UsageError("limit must be text");
    if (includeExpired !== undefined && typeof includeExpired !== "boolean") throw new UsageError("includeExpired must be boolean");
    return call("GET", withQuery("/v1/announcements", {
      callerThread: request.callerThread, unread: "true", includeExpired: includeExpired ? "true" : undefined, limit: limit ?? listLimit,
    }));
  }
  throw new UsageError("--stdin-json action must be create, list, or read with an id");
}

async function collectAdoption(
  call: Call, flags: Map<string, string>, env: NodeJS.ProcessEnv, fetcher: typeof fetch,
  collectKirzner: (options: KirznerCollectionOptions) => ReturnType<typeof syncKirznerAdoption>,
  collectFeeds: (configFile: string, capturedAt: string) => ReturnType<typeof syncFeedPublications>,
): Promise<Result> {
  const { optional } = flagReaders(flags);
  const capturedAt = adoptionCaptureTime(optional("now") ?? new Date().toISOString());
  const postsOnly = flags.has("--posts-only");
  const pagesOnly = flags.has("--pages-only");
  if (postsOnly && pagesOnly) throw new UsageError("--posts-only and --pages-only are mutually exclusive");
  const recorded: string[] = [];
  const failed: Array<{ slug: string; reason: string }> = [];
  const lines: string[] = [];
  if (!postsOnly && !pagesOnly) {
    try {
      const [products, tokens] = await Promise.all([
        loadAdoptionProducts(optional("products-config"), env, optional("first-party-file")),
        loadAdoptionTokens(optional("tokens-file"), env),
      ]);
      for (const product of products) {
        try {
          const capture = await collectAdoptionProduct(product, tokens, capturedAt, fetcher);
          await call("POST", "/v1/adoption/snapshots", capture);
          recorded.push(product.slug);
        } catch (error) {
          failed.push({ slug: product.slug, reason: error instanceof Error ? error.message : "collection failed" });
        }
      }
      lines.push(`Recorded ${recorded.length} of ${products.length} products for ${capturedAt.slice(0, 10)}.`,
        ...failed.map(({ slug, reason }) => `${slug}: ${reason}`));
    } catch (error) {
      const reason = (error as Error).message;
      failed.push({ slug: "github", reason });
      lines.push(`GitHub adoption: ${reason}`);
    }
  }
  let publishedPosts;
  let pageViews;
  let publications;
  let feedPublications;
  const feedsConfig = optional("feeds-config") ?? env["OSTROM_ADOPTION_FEEDS_PATH"];
  if (!pagesOnly && feedsConfig?.trim()) {
    try {
      feedPublications = await collectFeeds(resolve(feedsConfig), capturedAt);
      if (feedPublications !== null) {
        failed.push(...feedPublications.failed);
        lines.push(`Synced ${feedPublications.publications} publication events from feeds.`,
          ...feedPublications.failed.map(({ slug, reason }) => `${slug}: ${reason}`));
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : "collection failed";
      failed.push({ slug: "feeds", reason });
      lines.push(`Adoption feeds: ${reason}`);
    }
  }
  try {
    const tokenFile = optional("kirzner-token-file");
    const configFile = optional("kirzner-config");
    const result = await collectKirzner({
      configFile: configFile === undefined ? undefined : resolve(configFile),
      tokenFile: tokenFile === undefined ? undefined : resolve(tokenFile),
      capturedAt, mode: postsOnly ? "posts" : pagesOnly ? "pages" : "full",
      ...(postsOnly && feedPublications != null ? { allowUnconfiguredPosts: true as const } : {}),
    });
    ({ publishedPosts, pageViews, publications } = result);
    if (publishedPosts !== undefined) {
      lines.push(`Recorded ${publishedPosts.profiles} Bluesky profiles and ${publishedPosts.posts} published posts from Kirzner.`);
    }
    if (pageViews !== undefined) {
      lines.push(`Recorded ${pageViews.snapshots} page view snapshots across ${pageViews.recorded.length} of ${result.projects} Vercel projects from Kirzner.`);
    }
    if (publications !== undefined) lines.push(`Synced ${publications} publication ${publications === 1 ? "event" : "events"} from Kirzner.`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "collection failed";
    failed.push({ slug: "kirzner", reason });
    lines.push(`Kirzner adoption: ${reason}`);
  }
  return {
    data: { capturedAt, recorded, failed, ...(publishedPosts === undefined ? {} : { publishedPosts }),
      ...(pageViews === undefined ? {} : { pageViews }), ...(publications === undefined ? {} : { publications }),
      ...(feedPublications == null ? {} : { feedPublications }) },
    exitCode: failed.length ? 1 : 0,
    text: lines.join("\n"),
  };
}

async function execute(call: Call, command: string, operand: string, flags: Map<string, string>, stdin: Readable, env: NodeJS.ProcessEnv): Promise<Result> {
  const { optional, required } = flagReaders(flags);
  const minutes = (name: string, minimum: number) => {
    const value = required(name);
    const number = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < minimum) {
      throw new UsageError(`--${name} must be an integer of at least ${minimum}`);
    }
    return number;
  };
  const laneId = async () => {
    const slug = optional("lane");
    if (slug === undefined) return undefined;
    const lane = await call("GET", `/v1/lanes/${encodeURIComponent(slug)}`) as Lane;
    return lane.id;
  };
  const safeId = (id: string) => /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/.test(id);
  const scopeId = () => {
    const value = optional("scope-id");
    if (value === undefined || safeId(value)) return value;
    if (optional("scope") === "agent") {
      // T3 agents use a JSON tuple as their stable platform ID.
      const parts: unknown = parseJson(value, "scope-id");
      if (Array.isArray(parts) && parts.length === 4 && parts[0] === "t3"
        && parts.slice(1).every((part: unknown) => typeof part === "string" && safeId(part))
        && JSON.stringify(parts) === value) return value;
    }
    throw new UsageError("--scope-id requires a safe ID");
  };
  const id = encodeURIComponent(operand);
  const limit = optional("limit") ?? listLimit;
  switch (command) {
    case "adoption summary": {
      const data = await call("GET", "/v1/adoption") as AdoptionSummary;
      const lines = data.products.map(({ latest, wow }) => [
        latest.name, latest.repository, latest.snapshotDate,
        adoptionValue(latest.stars, wow?.stars), adoptionValue(latest.forks, wow?.forks),
        adoptionValue(latest.uniqueVisitorsWeek, wow?.uniqueVisitorsWeek) + (latest.trafficWeekComplete ? "" : " (partial)"),
        adoptionValue(latest.uniqueClonersWeek, wow?.uniqueClonersWeek),
        adoptionValue(latest.npmDownloads7d, wow?.npmDownloads7d),
        `${adoptionValue(latest.outsideIssues7d, wow?.outsideIssues7d)} / ${adoptionValue(latest.outsidePrs7d, wow?.outsidePrs7d)}`,
      ].join("\t"));
      const sections: string[] = [];
      if (lines.length) {
        sections.push(["Product\tRepository\tSnapshot (UTC)\tStars\tForks\tVisitors 7d\tCloners 7d\tNpm 7d\tNon-1P I/PR 7d (after exclusions; affiliation may be unknown)", ...lines].join("\n"));
      }
      const social = data.publishedPosts ? publishedPostLines(data.publishedPosts) : [];
      if (social.length) sections.push(["Published posts", ...social].join("\n"));
      if (data.publications?.length) sections.push(`Publications\n${data.publications.length} posted events from Kirzner`);
      if (data.pageViews?.length) {
        sections.push(["Blog page views", "Path\tViews 7d\tVisitors 7d\tViews (day)",
          ...pageViewTableRows(data.pageViews).map((row) => row.join("\t"))].join("\n"));
      }
      return { data, text: sections.join("\n\n") || "No adoption snapshots yet." };
    }
    case "status": {
      if (flags.has("--full")) return { data: await call("GET", "/v1/health/summary") };
      const data = await call("GET", "/v1/health/summary?compact=true") as CompactHealth;
      return { data, text: tsv([
        ["Generated", data.generatedAt], ["Build", data.build.shortSha],
        ["Hosts", data.hostCount], ["Unhealthy hosts", data.unhealthyHosts], ["Active runs", data.activeRuns],
        ["Pending decisions", data.pendingDecisions], ["Open alerts", data.openAlerts],
        ["Availability 24h (%)", data.availability24h.uptimePct], ["Spend available", data.spendAvailable],
        ["Host", "Connection", "Last reconciled"],
        ...data.hosts.map(({ hostId, connectionState, lastReconciledAt }) => [hostId, connectionState, lastReconciledAt]),
      ]) };
    }
    case "control-model health": {
      const data = await call("GET", "/v1/control-model/health") as ControlModelHealthSnapshot;
      const { banner, measures, unavailable } = summarizeControlModelHealth(data);
      const lines = measures.map(({ label, signal, text }) =>
        `${label} [${signal.status}] · ${text}\n  ${signal.source} · `
        + (signal.observedAt === null ? "unobserved" : `observed ${signal.observedAt} (${formatObservationAge(signal.observedAt, data.generatedAt)})`)
        + (signal.gap ? `\n  ${signal.gap}` : ""));
      return { data, text: [`System health · ${banner} · ${data.generatedAt}`, ...lines, "Known gaps",
        ...data.knownGaps.map(({ label, detail }) => `- ${label} · ${detail}`), ...unavailable.map((gap) => `- ${gap}`),
        "Advisory Rules (R1–R6 · Shadow Only)", ...data.advisory.rules.map(controlModelRuleLine)].join("\n") };
    }
    case "control-model evaluate": {
      const data = await call("POST", "/v1/control-model/evaluate") as ControlModelEvaluationResult;
      return { data, text: [`Shadow evaluation recorded · ${data.evaluatedAt} · ${data.logStats.totalCount} rows logged`,
        ...data.rules.map(controlModelRuleLine)].join("\n") };
    }
    case "control-model log": {
      const path = withQuery("/v1/control-model/advisories", { rule: optional("rule"), limit: optional("limit") });
      const data = await call("GET", path) as ControlModelAdvisoryRecord[];
      return { data, text: data.length ? data.map((item) => `${item.evaluatedAt} · ${controlModelRuleLine(item)}`).join("\n")
        : "No shadow advisories recorded." };
    }
    case "digest": {
      const window = optional("window") ?? "01:00Z";
      if (!isDigestWindow(window)) throw new UsageError("--window must be 01:00Z, 13:00Z or weekly");
      const digest = await call("GET", withQuery("/v1/digest", { window })) as { markdown: string };
      return { data: digest, text: digest.markdown };
    }
    case "decision create":
      return { data: await call("POST", "/v1/decisions", {
        title: required("title"), authority: required("authority"), category: required("category"),
        urgency: required("urgency"), recommendation: required("recommendation"), requestedBy: required("requested-by"),
        evidence: parseJson(optional("evidence"), "evidence"), options: parseJson(optional("options"), "options"),
        laneId: await laneId(), expiresAt: optional("expires-at"),
      }) };
    case "manager pause":
    case "manager resume": {
      const paused = command === "manager pause";
      const data = await call("POST", `/v1/managers/${encodeURIComponent(operand)}/${paused ? "pause" : "resume"}`);
      return { data, text: paused ? `Paused inbox routing for ${operand}. In-flight sends settled.` : `Resumed inbox routing for ${operand}.` };
    }
    case "message send": {
      const callerThread = env["T3CODE_THREAD_ID"]?.trim() || env["T3_THREAD_ID"]?.trim();
      if (!callerThread) throw new UsageError("T3CODE_THREAD_ID is required for message send");
      const authoredBody = optional("body") ?? await text(stdin);
      return { data: await call("POST", "/v1/messages/send", {
        to: required("to"), kind: required("kind"), body: authoredBody,
        ...(optional("re") === undefined ? {} : { reId: optional("re") }),
        ...(optional("eta") === undefined ? {} : { eta: optional("eta") }),
        ...(optional("client-request-id") === undefined ? {} : { clientRequestId: optional("client-request-id") }),
      }) };
    }
    case "message ack": {
      const callerThread = env["T3CODE_THREAD_ID"]?.trim() || env["T3_THREAD_ID"]?.trim();
      if (!callerThread) throw new UsageError("T3CODE_THREAD_ID is required for message ack");
      return { data: await call("POST", `/v1/messages/${encodeURIComponent(operand)}/ack`, {}) };
    }
    case "message list":
      return { data: await call("GET", withQuery("/v1/messages", {
        inbox: flags.has("--inbox") ? "true" : undefined, unread: flags.has("--unread") ? "true" : undefined,
        lane: optional("lane"), status: optional("status"), limit: optional("limit"),
      })) };
    case "decision resolve": {
      const status = optional("status") ?? "resolved";
      if (status !== "resolved" && status !== "retracted") throw new UsageError("--status must be resolved or retracted");
      const callerThread = env["T3CODE_THREAD_ID"]?.trim();
      if (!callerThread) throw new UsageError("T3CODE_THREAD_ID is required for decision resolve");
      return { data: await call("POST", `/v1/decisions/${id}/self-resolve`, {
        callerThread, status, note: optional("note"),
      }) };
    }
    case "decision-self --stdin-json": {
      const request = await readCallerRequest(stdin, env);
      const { callerThread } = request;
      if (request["action"] === "create") {
        const { action: _action, ...input } = request;
        return { data: await call("POST", "/v1/decisions/self/create", { ...input, callerThread }) };
      }
      if (request["action"] === "resolve" && typeof request["id"] === "string") {
        if (request["status"] !== undefined && request["status"] !== "resolved" && request["status"] !== "retracted") {
          throw new UsageError("status must be resolved or retracted");
        }
        const { action: _action, id: decisionId, ...input } = request;
        return { data: await call("POST", `/v1/decisions/${encodeURIComponent(decisionId)}/self-resolve`, { ...input, callerThread }) };
      }
      throw new UsageError("--stdin-json action must be create or resolve");
    }
    case "checkpoint-self --stdin-json":
      return { data: await callLaneFeedSelf(call, "checkpoint-self", await readCallerRequest(stdin, env)) };
    case "announcement-self --stdin-json": {
      const request = await readCallerRequest(stdin, env);
      return { data: await callLaneFeedSelf(call, "announcement-self", request), read: request.action === "list" };
    }
    case "checkpoint list":
      return { data: await listCheckpoints(call, optional("ref"), withQuery("/v1/checkpoints", {
        ref: optional("ref"), lane: optional("lane"), kind: optional("kind"), since: optional("since"), limit,
      })) };
    case "checkpoint show":
      return { data: await call("GET", withQuery("/v1/checkpoints", { id: operand })), read: true };
    case "announcement list":
      return { data: await call("GET", withQuery("/v1/announcements", {
        lane: optional("lane"), unread: flags.has("--unread") ? "true" : undefined,
        includeExpired: flags.has("--include-expired") ? "true" : undefined, limit,
      })) };
    case "decision list":
      return { data: await call("GET", withQuery("/v1/decisions", {
        status: optional("status"), authority: optional("authority"), urgency: optional("urgency"), laneId: await laneId(), limit,
      })) };
    case "decision show":
      return { data: await call("GET", `/v1/decisions/${id}`) };
    case "decision answer":
      return { data: await call("POST", `/v1/decisions/${id}/answer`, {
        status: required("status"), decidedBy: flags.has("--by") ? required("by") : platformCallerHeaders("cli", env)["x-ostrom-caller-actor"], answer: parseAnswer(required("answer")),
        rationale: optional("rationale"),
      }) };
    case "decision supersede":
      return { data: await call("POST", `/v1/decisions/${id}/supersede`, {
        supersededById: required("by-decision"), actor: flags.has("--by") ? required("by") : platformCallerHeaders("cli", env)["x-ostrom-caller-actor"], rationale: optional("rationale"),
      }) };
    case "decision link-goal": {
      const goal = required("goal");
      return { data: await call("POST", `/v1/decisions/${id}/follow-up-goal`, { goalId: goal === "none" ? null : goal }) };
    }
    case "decision verify": {
      const explicitAuditId = flags.has("--audit") ? required("audit") : undefined;
      if (explicitAuditId !== undefined && operand !== "") throw new UsageError("provide only one ID for decision verify");
      if (explicitAuditId === undefined && operand === "") throw new UsageError("decision verify requires an ID");
      const auditId = explicitAuditId ?? (decisionAuditIdPattern.test(operand) ? operand : undefined);
      const expectedAction = optional("action");
      if (auditId !== undefined) {
        const action = expectedAction ?? "approved";
        if (action !== "approved" && action !== "deferred") throw new UsageError("--action must be approved or deferred");
        try {
          const audit = await call("GET", `/v1/decisions/audit/${encodeURIComponent(auditId)}`) as DecisionAudit;
          const reason = decisionAuditMismatch(audit, action);
          return reason === undefined ? { data: audit } : { data: { ...audit, reason }, exitCode: 1, text: reason };
        } catch (error) {
          if (!(error instanceof PlatformNotFoundError || (error instanceof PlatformApiError && error.status === 404))) throw error;
          const reason = "Decision audit not found";
          return { data: { audit_id: auditId, reason }, exitCode: 1, text: reason };
        }
      }
      if (expectedAction !== undefined) throw new UsageError("--action requires an audit ID");
      const result = await call("GET", `/v1/decisions/${id}/verify`) as DecisionVerification;
      return { data: result, exitCode: result.valid ? 0 : 1, text: result.reason };
    }
    case "lane create":
      return { data: await call("POST", "/v1/lanes", {
        slug: required("slug"), name: required("name"), priorityRank: parseNumber(optional("priority"), "priority"),
        role: optional("role"), ownerAgentId: optional("owner-agent"),
      }) };
    case "lane list":
      return { data: await call("GET", withQuery("/v1/lanes", { limit })) };
    case "eta start":
    case "eta update": {
      const estMin = minutes("est-min", 1);
      const key = { lane: required("lane"), taskId: required("task") };
      return { data: command === "eta start"
        ? await call("POST", "/v1/eta/start", { ...key, estMin, goalId: optional("goal") })
        : await call("POST", "/v1/eta/update", { ...key, estMin }) };
    }
    case "eta done": {
      const waitMin = flags.has("--wait-min") ? minutes("wait-min", 0) : undefined;
      return { data: await call("POST", "/v1/eta/done", {
        lane: required("lane"), taskId: required("task"), waitMin,
        waitReason: optional("wait-reason"),
      }) };
    }
    case "eta report":
      return { data: await call("GET", withQuery("/v1/eta", { lane: optional("lane") })) };
    case "lane show":
      return { data: await call("GET", `/v1/lanes/${id}`) };
    case "lane detail": {
      const data = await call("GET", withQuery(`/v1/lanes/${id}/detail`, { limit: optional("limit") ?? "10" })) as
        ReturnType<typeof readLaneDetail> & { activeRunCount: number; openPrCount: number; checkpoints: LaneCheckpoint[] };
      return { data, text: tsv([
        ["Lane", data.lane.slug, data.lane.status], ["Goal", data.goal?.statement ?? "—"],
        ["Active runs", data.activeRunCount], ["Open PRs", data.openPrCount],
        ["Recent checkpoints", "Kind", "Summary"],
        ...data.checkpoints.map(({ createdAt, kind, summary }) => [createdAt, kind, summary]),
      ]) };
    }
    case "lane update":
      return { data: await call("PATCH", `/v1/lanes/${id}`, {
        slug: optional("slug"), name: optional("name"), status: optional("status"), ownerAgentId: optional("owner-agent"),
        ownerHost: optional("owner-host"), ownerEnvId: optional("owner-env-id"), ownerThreadId: optional("owner-thread-id"),
        ownerHarness: optional("owner-harness"),
        priorityRank: parseNumber(optional("priority"), "priority"),
      }) };
    case "lane move":
      return { data: await call("POST", `/v1/lanes/${id}/move`, { to: required("to"), harness: optional("harness") }) };
    case "lane set": {
      const ownerAgent = optional("owner-agent");
      const parkedReason = optional("parked-reason");
      const silentHours = optional("silent-hours");
      const group = optional("group");
      const explicitCallerThread = optional("caller-thread");
      const runtimeThread = env["T3_THREAD_ID"]?.trim() || env["T3CODE_THREAD_ID"]?.trim();
      if (explicitCallerThread !== undefined && runtimeThread && explicitCallerThread !== runtimeThread) {
        throw new UsageError("--caller-thread must match the runtime thread");
      }
      const callerThread = explicitCallerThread ?? runtimeThread;
      const list = (name: string) => {
        const value = optional(name);
        return value === "" ? [] : value?.split(",").map((item) => item.trim());
      };
      return { data: await call("PUT", `/v1/lanes/${id}/roster`, {
        name: optional("name"), status: optional("status"), role: optional("role"),
        ownerAgentId: ownerAgent === "none" ? null : ownerAgent,
        ownerHost: optional("owner-host"), ownerEnvId: optional("owner-env-id"), ownerThreadId: optional("owner-thread-id"),
        ownerHarness: optional("owner-harness"),
        priorityRank: parseNumber(optional("priority"), "priority"), parkedReason: parkedReason === "none" ? null : parkedReason,
        projectPaths: list("project-paths"), repositories: list("repositories"),
        silentThresholdHours: silentHours === "default" ? null : parseNumber(silentHours, "silent-hours"),
        ...(group === undefined ? {} : { group: group === "none" ? null : group,
          ...(callerThread === undefined || callerThread === "" ? {} : { callerThread }) }),
      }) };
    }
    case "lane checkin": {
      const data = await call("GET", withQuery("/v1/lanes/checkin", {
        silentHours: optional("silent-hours"), includeParked: flags.has("--include-parked") ? "true" : undefined,
        limit: optional("limit"),
      })) as LaneCheckinResponse;
      const header = ["Lane", "Role", "Status", "Inactive / threshold", "Runs", "Owner decisions", "Alerts", "Context"];
      const rows = data.lanes.map(({ lane, silentHours, thresholdHours, isSilent, activeRuns, pendingOwnerDecisions, openAlerts, firingAlerts = [], context }) => {
        const names = [...new Set(firingAlerts.map(({ name }) => name))];
        const alerts = data.alertSourceStatus === "unavailable" ? `${openAlerts} (alerts unavailable)`
          : names.length === 0 ? openAlerts
          : `${openAlerts} (${names.slice(0, 2).join(", ")}${names.length > 2 ? ` +${names.length - 2}` : ""})`;
        return [
          lane.slug, lane.role, lane.status, `${silentHours === null ? "never" : `${silentHours}h`} / ${thresholdHours}h${isSilent ? " (silent)" : ""}`,
          activeRuns, pendingOwnerDecisions, alerts, context?.pct == null ? "—" : `${context.pct}%`,
        ];
      });
      return { data, text: tsv([header, ...rows]) };
    }
    case "current state": {
      const data = await call("GET", withQuery("/v1/current-state", { asOf: optional("as-of") })) as CurrentStateAudit;
      return { data };
    }
    case "lane nudges":
      return { data: await call("GET", withQuery("/v1/lanes/nudges", { silentHours: optional("silent-hours"), limit })) };
    case "roster peers": {
      const data = await call("GET", withQuery("/v1/roster/peers", { limit: optional("limit") })) as PeersMarkdownResponse;
      return { data, text: data.markdown.trimEnd() };
    }
    case "product list":
      return { data: await call("GET", productsPath) };
    case "product show":
      return { data: await call("GET", `${productsPath}/${id}`) };
    case "plan list":
      return { data: await call("GET", withQuery(weeklyPlansPath, {
        week: required("week"), lane: optional("lane"), limit, cursor: optional("cursor"),
      })) };
    case "plan show":
      return { data: await call("GET", withQuery(`${weeklyPlansPath}/${id}`, { revision: optional("revision") })) };
    case "plan draft":
      if (!flags.has("--stdin-json")) throw new UsageError("plan draft requires --stdin-json");
      return { data: await call("POST", weeklyPlansPath, parseJson(await text(stdin), "stdin-json")) };
    case "goal get": {
      if (operand !== "") {
        return { data: await call("GET", `/v1/lanes/${id}/goal`) };
      }
      const [goals, lanes] = await Promise.all([
        call("GET", "/v1/goals") as Promise<Goal[]>,
        call("GET", "/v1/lanes") as Promise<Lane[]>,
      ]);
      const remaining = new Set(lanes.filter((lane) => lane.status === "active").map((lane) => lane.id));
      const current = goals.filter((goal) => goal.completedAt === null && remaining.delete(goal.laneId));
      const slugByLaneId = new Map(lanes.map(({ id, slug }) => [id, slug]));
      return { data: await Promise.all(current.map(async (goal) => {
        const slug = slugByLaneId.get(goal.laneId)!;
        const measured = await call("GET", `/v1/lanes/${encodeURIComponent(slug)}/goal`) as (Goal & import("./types.ts").GoalMetricInput) | null;
        return measured?.id === goal.id ? measured : { ...goal, measuredMetric: null };
      })) };
    }
    case "goal set":
      return { data: await call("PUT", `/v1/lanes/${id}/goal`, goalFields("set", flags)) };
    case "goal complete":
      return { data: await call("POST", `/v1/lanes/${id}/goal/complete`, goalFields("complete", flags)) };
    case "goal audit":
      return { data: await call("GET", withQuery("/v1/goals/audit", { lane: optional("lane"), limit })) };
    case "goal-self set":
      return { data: await callGoalSelf(call, goalSelfRequest("set", operand, flags)) };
    case "goal-self complete":
      return { data: await callGoalSelf(call, goalSelfRequest("complete", operand, flags)) };
    case "goal-self --stdin-json":
      return { data: await callGoalSelf(call, await readGoalSelfRequest(stdin)) };
    case "budget set": {
      const enabled = optional("enabled");
      if (enabled !== undefined && enabled !== "true" && enabled !== "false") throw new UsageError("--enabled must be true or false");
      return { data: await call("PUT", "/v1/budgets", {
        scopeKind: required("scope"), scopeId: scopeId(), period: required("period"),
        capUsd: parseNumber(required("cap-usd"), "cap-usd"), warnPct: parseNumber(required("warn-pct"), "warn-pct"),
        spendSource: optional("source") ?? "semon", enabled: enabled !== "false",
      }) };
    }
    case "run link-semon":
      return { data: await call("PUT", `/v1/runs/${id}/semon-session`, { sessionUid: required("session-uid") }) };
    case "budget list":
      return { data: await call("GET", withQuery("/v1/budgets", { limit })) };
    case "spend summary":
      return { data: await call("GET", withQuery("/v1/spend/summary", {
        scopeKind: optional("scope"), scopeId: scopeId(), period: optional("period"), source: optional("source"),
      })) };
    case "spend record-rollup":
      return { data: await call("POST", "/v1/spend/rollups", parseJson(required("rollup"), "rollup")) };
    case "spend record-digest-cost":
      if (!flags.has("--stdin-json")) throw new UsageError("spend record-digest-cost requires --stdin-json");
      return { data: await call("POST", "/v1/spend/digest-cost", parseJson(await text(stdin), "stdin-json")) };
    case "spend record-pricing-pilot":
      if (!flags.has("--stdin-json")) throw new UsageError("spend record-pricing-pilot requires --stdin-json");
      return { data: await call("POST", "/v1/spend/pricing-pilot", parseJson(await text(stdin), "stdin-json")) };
    case "spend pricing-pilot":
      return { data: await call("GET", "/v1/spend/pricing-pilot") };
    case "semon parity":
      return { data: await call("GET", withQuery("/v1/semon/parity", { kind: optional("kind"), limit })) };
    case "factory sync-merges": {
      const days = parseNumber(optional("days"), "days") ?? 21;
      if (!Number.isSafeInteger(days) || days < 1) throw new UsageError("--days must be a positive integer");
      const repos = loadTrackedRepos(optional("tracked-repos-file"), env);
      const { reposScanned, mergedUpserted, errors } = await syncTrackedRepoMerges(async (prs) => { await call("POST", "/v1/github/merged-prs", { prs }); },
        repos, lookbackIso(days));
      return { data: { reposScanned, mergedUpserted, errors }, exitCode: errors.length === 0 ? 0 : 1 };
    }
    case "owner-interactions record-rollup":
      if (!flags.has("--stdin-json")) throw new UsageError("owner-interactions record-rollup requires --stdin-json");
      return { data: await call("POST", "/v1/owner-interactions/rollups", parseJson(await text(stdin), "stdin-json")) };
    case "pilot-attempts record":
      if (!flags.has("--stdin-json")) throw new UsageError("pilot-attempts record requires --stdin-json");
      return { data: await recordPilotAttempts(call, parseJson(await text(stdin), "stdin-json")) };
    case "policy list":
      return { data: await call("GET", "/v1/policy/rules") };
    case "policy events":
      return { data: await call("GET", withQuery("/v1/policy/events", {
        rule: optional("rule"), lane: optional("lane"), limit,
      })) };
    case "semon analytics":
      return { data: await call("GET", "/v1/semon/analytics") };
    case "factory analytics":
      return { data: await call("GET", withQuery(flags.has("--summary") ? "/v1/analytics/summary" : "/v1/factory", {
        range: optional("range"), from: optional("from"), to: optional("to"),
        granularity: optional("granularity"), tz: optional("tz"),
      })) };
    case "owner-interactions summary":
      return { data: await call("GET", "/v1/owner-interactions") };
    case "pilot-attempts list":
      return { data: await call("GET", withQuery("/v1/pilot-attempts", {
        host: optional("host"), jobKind: optional("job-kind"), tier: optional("tier"), bucket: optional("bucket"), days: optional("days"), limit,
      })) };
    case "adoption detail":
      return { data: await call("GET", withQuery("/v1/adoption/detail", { kind: required("kind"), key: required("key") })) };
    case "host list":
      return { data: await call("GET", withQuery("/v1/hosts", { limit })) };
    case "wait list":
      return { data: await call("GET", withQuery("/v1/waits", { limit })) };
    case "pr list":
    case "github-pr list": {
      const query = { state: optional("state") ?? "open", lane: optional("lane"), limit: optional("limit") ?? "50" };
      if (command === "pr list") {
        const requestedLimit = Number(query.limit);
        if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 200) {
          throw new UsageError("--limit must be an integer from 1 to 200");
        }
        const data = await call("GET", withQuery("/v1/prs", query)) as T3ThreadPr[];
        return { data, text: tsv([["Repo", "#", "State", "Thread", "Title"],
          ...data.map(({ repository, number, state, threadId, title }) => [repository, number, state, threadId, title])]) };
      }
      const data = await call("GET", withQuery("/v1/github/prs", query)) as (GitHubPrCheck & { state: string })[];
      return { data, text: tsv([["Repo", "#", "State", "Checks", "Head"],
        ...data.map(({ repository, number, state, rollupState, headSha }) => [repository, number, state, rollupState, headSha?.slice(0, 12)])]) };
    }
    case "agent list":
      return { data: await call("GET", withQuery("/v1/agents", { limit })) };
    case "run list": {
      if (flags.has("--active") && flags.has("--all")) throw new UsageError("choose either --active or --all");
      const data = await call("GET", withQuery("/v1/runs", {
        active: flags.has("--all") ? undefined : "true", lane: optional("lane"), limit: optional("limit") ?? "50",
      })) as Run[];
      return { data, text: tsv([["Run", "Lane", "Status", "Started", "Model"],
        ...data.map(({ id, laneId, status, startedAt, model }) => [id, laneId, status, startedAt, model])]) };
    }
    case "m4 host list":
      return { data: await call("GET", withQuery("/v1/m4/hosts", { limit })) };
    case "reminder sync":
      if (!flags.has("--stdin-json")) throw new UsageError("reminder sync requires --stdin-json");
      return { data: await call("POST", "/v1/reminders/sync", parseJson(await text(stdin), "stdin-json")) };
    case "reminder list":
      return { data: await call("GET", withQuery("/v1/reminders", { source: optional("source"), limit })) };
    case "friction add":
      return { data: await call("POST", "/v1/friction", {
        kind: required("kind"), summary: required("summary"), ruleCode: optional("rule"), laneId: await laneId(),
        dueDate: optional("due-date"), retroDate: optional("retro-date"),
      }) };
    case "friction list":
      return { data: await call("GET", withQuery("/v1/friction", { status: optional("status"), kind: optional("kind"), limit })) };
    case "friction update":
      return { data: await call("PATCH", `/v1/friction/${encodeURIComponent(operand)}`, {
        status: optional("status"), kind: optional("kind"), dueDate: optional("due-date"), retroDate: optional("retro-date"),
        summary: optional("summary"),
      }) };
    default:
      throw new UsageError("invalid command");
  }
}

async function waitForShutdown(start: () => void, tick?: (signal: AbortSignal) => Promise<void>): Promise<void> {
  const stop = Promise.withResolvers<void>();
  const controller = new AbortController();
  const onSignal = () => stop.resolve();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  let timer: ReturnType<typeof setInterval> | undefined;
  let pending: Promise<void> | undefined;
  const runTick = () => {
    if (pending !== undefined || tick === undefined) return;
    pending = tick(controller.signal).catch(stop.reject).finally(() => { pending = undefined; });
  };
  try {
    start();
    if (tick !== undefined) {
      runTick();
      timer = setInterval(runTick, 30_000);
    }
    await stop.promise;
  } finally {
    controller.abort();
    clearInterval(timer);
    await pending;
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

interface FactoryPolling {
  trackedRepos: string[];
  repoMergePollIntervalMs: number;
  t3StateDb: string;
  localHostId: string;
  ownerInteractionPollIntervalMs: number;
  log: (message: string) => void;
}

type OwnerInteractionBounds = Pick<OwnerInteractionRollupInput, "coverageStartAt" | "latestInteractionAt">;

async function collectLocalOwnerInteractions(store: PlatformStore, { t3StateDb, localHostId, log }: FactoryPolling,
  signal: AbortSignal, previous: OwnerInteractionBounds | undefined): Promise<OwnerInteractionBounds | undefined> {
  try {
    await access(t3StateDb);
    const now = new Date();
    // Recount complete UTC days, including the day before the last interaction.
    const latest = previous?.latestInteractionAt;
    let fromDay = latest == null ? undefined : lookbackIso(1, Date.parse(latest)).slice(0, 10);
    const window = fromDay === undefined ? undefined
      : { sinceIso: `${fromDay}T00:00:00.000Z`, earlierCoverageStartAt: previous?.coverageStartAt ?? null };
    let rollup = await readNativeT3OwnerInteractionsAsync(t3StateDb, localHostId, signal, now, window);
    if (fromDay !== undefined && rollup.latestInteractionAt === null) {
      // The source no longer contains the last reported event. Recover its current coverage.
      fromDay = undefined;
      rollup = await readNativeT3OwnerInteractionsAsync(t3StateDb, localHostId, signal, now);
    }
    signal.throwIfAborted();
    const { coverageStartAt, latestInteractionAt } = store.upsertOwnerInteractionRollup(rollup, fromDay);
    return { coverageStartAt: coverageStartAt ?? null, latestInteractionAt: latestInteractionAt ?? null };
  } catch (error) {
    if (!signal.aborted && (error as NodeJS.ErrnoException).code !== "ENOENT") log("Native T3 owner interaction collection failed");
    return previous;
  }
}

async function serve(dbPath: string, socketPath: string, hosts: readonly PlatformT3Host[] | undefined,
  tokensDir: string, started: (httpUrl?: string) => void, githubPollMs: number | undefined, semonBin: string | undefined,
  factory: FactoryPolling, env: NodeJS.ProcessEnv,
  listeners: Pick<Parameters<typeof startPlatformApiServer>[0], "connectorListen" | "connectorHost" | "httpListen" | "httpTokensFile">,
): Promise<void> {
  const store = PlatformStore.open(dbPath, loadPlatformDisplayConfig(env));
  try {
    const server = await startPlatformApiServer({ store, socketPath, env, ...listeners });
    let supervisor: T3HostSupervisor | undefined;
    try {
      if (hosts !== undefined) supervisor = new T3HostSupervisor(store, hosts, { tokensDir });
      const spend = semonBin === undefined ? undefined : new SemonCliSpendSource(semonBin);
      let nextGitHubPoll = 0;
      let nextRepoMergePoll = 0;
      const mergeBackoff = new RepoSyncBackoff(factory.repoMergePollIntervalMs);
      let nextOwnerInteractionPoll = 0;
      let ownerInteractionBounds: OwnerInteractionBounds | undefined;
      await waitForShutdown(() => started(server.httpUrl), async (signal) => {
        const observe = () => evaluatePolicyAndHealth(store, { now: new Date() });
        observe();
        const now = Date.now();
        const updates: Promise<void>[] = [];
        if (factory.ownerInteractionPollIntervalMs > 0 && now >= nextOwnerInteractionPoll) {
          nextOwnerInteractionPoll = now + factory.ownerInteractionPollIntervalMs;
          updates.push(collectLocalOwnerInteractions(store, factory, signal, ownerInteractionBounds)
            .then((bounds) => { ownerInteractionBounds = bounds; }));
        }
        const mergeDue = factory.trackedRepos.length > 0 && now >= nextRepoMergePoll;
        const checksDue = githubPollMs !== undefined && now >= nextGitHubPoll;
        const updateGitHub = async () => {
          if (mergeDue) {
            nextRepoMergePoll = now + factory.repoMergePollIntervalMs;
            const { failedRepos, succeededRepos } = await syncTrackedRepoMerges(
              (prs) => { store.upsertGitHubMergedPrs(prs); }, mergeBackoff.eligibleRepos(factory.trackedRepos, now),
              (repo) => lookbackIso(mergeBackoff.lookbackDays(repo), now),
              { signal, log: factory.log });
            for (const repo of failedRepos) mergeBackoff.recordFailure(repo, now);
            for (const repo of succeededRepos) mergeBackoff.recordSuccess(repo);
          }
          if (checksDue && !signal.aborted) {
            nextGitHubPoll = now + githubPollMs;
            await pollGitHubPrs(store, undefined, signal);
          }
        };
        if (mergeDue || checksDue) updates.push(updateGitHub());
        if (spend !== undefined) updates.push(refreshSpendSnapshots(store, spend, signal));
        const results = await Promise.allSettled(updates);
        for (const result of results) if (result.status === "rejected") throw result.reason;
        if (updates.length > 0 && !signal.aborted) observe();
      });
    } finally {
      try {
        await supervisor?.close();
      } finally {
        await server.close();
      }
    }
  } finally {
    store.close();
  }
}

async function authorizeT3(host: PlatformT3Host, pairingCode: string, tokensDir: string) {
  const { authorizationServer, protectedResource } = await discoverOAuthMetadata(host.mcpUrl);
  const callback = await waitForLoopbackCallback();
  const pkce = generatePkcePair();
  try {
    const registration = await registerOAuthClient(authorizationServer.registration_endpoint, {
      clientName: "Ostrom Platform (read-only)", redirectUris: [callback.redirectUri],
    });
    const auth = { clientId: registration.client_id, redirectUri: callback.redirectUri,
      challenge: pkce.challenge, state: pkce.state, resource: protectedResource.resource };
    const code = callback.waitForResult({ state: pkce.state, issuer: authorizationServer.issuer });
    // Keep failures before a redirect from leaving an unhandled callback rejection.
    void code.catch(() => undefined);
    const { redirectTo } = await approveWithPairingCode(authorizationServer.issuer, {
      authorization: buildAuthorizationRequest(auth), code: pairingCode,
    });
    const redirect = new URL(redirectTo);
    const expected = new URL(callback.redirectUri);
    if (redirect.origin !== expected.origin || redirect.pathname !== expected.pathname
      || redirect.username || redirect.password) throw new Error("T3 returned an unexpected callback");
    const response = await fetch(redirect, { redirect: "error", signal: AbortSignal.timeout(5_000) });
    await response.body?.cancel();
    if (!response.ok) throw new Error("T3 OAuth callback failed");
    const token = await exchangeAuthorizationCode(authorizationServer.token_endpoint, {
      clientId: auth.clientId, redirectUri: auth.redirectUri, verifier: pkce.verifier,
      resource: auth.resource, code: (await code).code,
    });
    await saveToken(host.id, token, tokensDir);
    return { hostId: host.id, access: "read-only", expiresAt: new Date(token.expiresAt).toISOString() };
  } finally {
    callback.close();
  }
}

async function runCli(argv: readonly string[], program: "ostrom" | "ostrom-platform", io: OstromIO): Promise<number> {
  const { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, env = process.env, fetcher = fetch, ssh } = io;
  const unified = program === "ostrom";
  if (argv.length === 1 && argv[0] === "--help") {
    stdout.write(`${usage(program)}\n`);
    return 0;
  }
  let database: postgres.Sql | undefined;
  let usingPostgres = false;
  function openPostgres(path: string) {
    usingPostgres = true;
    const dsn = readDsn(path);
    if (new URL(dsn).pathname.length <= 1) throw new UsageError("Expected an explicit PostgreSQL database");
    database = postgres(dsn, { max: 2, connect_timeout: 5, debug: false, onnotice: () => {},
      connection: { statement_timeout: "5000", lock_timeout: "1000" } });
    return database;
  }
  let json = argv.includes("--json");
  try {
    const parsed = parse(argv);
    json = parsed.json;
    const { args, flags } = parsed;
    const db = flags.get("--db");
    const socket = flags.get("--socket");
    const apiUrl = flags.get("--api-url") ?? env["OSTROM_API_URL"];
    flags.delete("--db");
    flags.delete("--socket");
    flags.delete("--api-url");
    const { command, operand } = validateCommand(args, flags, !unified, apiUrl !== undefined);
    const commandUsesTokenFile = commands.get(command)?.flags.includes("token-file");
    const tokenFile = (!commandUsesTokenFile ? flags.get("--token-file") : undefined) ?? env["OSTROM_API_TOKEN_FILE"];
    if (!commandUsesTokenFile) flags.delete("--token-file");
    if (db?.trim() === "" || socket?.trim() === "") throw new UsageError("database and socket paths must be non-empty");

    if (command === "token create") {
      if (db !== undefined || socket !== undefined) throw new UsageError("token create does not use --db or --socket");
      const { required, optional } = flagReaders(flags);
      const csv = (name: string) => optional(name)?.split(",");
      const result = createHttpToken(resolve(required("tokens-file")), required("id"), required("scopes"), {
        ...(optional("tenant") === undefined ? {} : { tenant: optional("tenant")! }),
        ...(optional("lane") === undefined ? {} : { lane: optional("lane")! }),
        ...(optional("owner-host") === undefined ? {} : { ownerHost: optional("owner-host")! }),
        ...(csv("reminder-sources") === undefined ? {} : { reminderSources: csv("reminder-sources")! }),
        ...(csv("owner-interaction-hosts") === undefined ? {} : { ownerInteractionHosts: csv("owner-interaction-hosts")! }),
      });
      stdout.write(`${json ? JSON.stringify(result) : result.token}\n`);
      return 0;
    }

    if (command === "decision outbox-auth" || command === "decision outbox-revoke") {
      const { optional } = flagReaders(flags);
      const t3Url = optional("t3-url") ?? env["OSTROM_T3_URL"] ?? defaultLocalT3Url;
      const t3TokenPath = optional("t3-token-path") ?? defaultConnectorT3TokenPath(env);
      const oauthOrigin = optional("t3-oauth-origin") ?? env["OSTROM_T3_OAUTH_ORIGIN"];
      if (!t3TokenPath.trim()) throw new UsageError("--t3-token-path requires a non-empty path");
      const signal = new AbortController().signal;
      if (command === "decision outbox-revoke") {
        const revoked = await revokeConnectorT3Token({ t3Url, t3TokenPath, oauthOrigin, signal });
        stdout.write(json ? `${JSON.stringify({ revoked })}\n` : revoked
          ? "Decision outbox token revoked.\n" : "No local decision outbox token found.\n");
        return 0;
      }
      const callbackPort = parseNumber(optional("callback-port"), "callback-port");
      if (callbackPort !== undefined && (!Number.isInteger(callbackPort) || callbackPort < 1 || callbackPort > 65_535)) {
        throw new UsageError("--callback-port must be an integer from 1 to 65535");
      }
      const timeoutSec = parseNumber(optional("timeout-sec"), "timeout-sec") ?? defaultT3OAuthTimeoutMs / 1000;
      if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec * 1000 > 2_147_483_647) {
        throw new UsageError("--timeout-sec must be an integer from 1 to 2147483");
      }
      await authorizeConnectorT3({
        t3Url, t3TokenPath, signal, clientName: "Ostrom decision outbox", timeoutMs: timeoutSec * 1000,
        oauth: {
          oauthOrigin, callbackPort: callbackPort ?? 0, input: io.stdin ?? (process.stdin.isTTY ? stdin : undefined),
          onApproval: (url) => {
            (json ? stderr : stdout).write(
              `Open this URL and choose approval-required access within the ${timeoutSec}-second callback window.\n${url.href}\n`
              + "If the browser cannot reach the callback, paste the redirected URL here and press Enter.\n",
            );
          },
        },
      });
      stdout.write(json ? `${JSON.stringify({ authorized: true })}\n` : "Decision outbox token saved.\n");
      return 0;
    }

    const hostsConfig = flags.get("--hosts-config");
    const explicitTokensDir = flags.get("--tokens-dir");
    if (hostsConfig?.trim() === "" || explicitTokensDir?.trim() === "") throw new UsageError("host config and token paths must be non-empty");

    if (command === "serve") {
      const path = socket ?? defaultPlatformSocketPath(env);
      const hosts = hostsConfig === undefined ? undefined : await loadPlatformHosts(hostsConfig);
      const { optional } = flagReaders(flags);
      const trackedRepos = loadTrackedRepos(optional("tracked-repos-file"), env);
      const githubPollMs = pollInterval(optional("github-poll-ms"), "github-poll-ms") ?? (trackedRepos.length > 0 ? 60_000 : undefined);
      const factory: FactoryPolling = {
        trackedRepos,
        repoMergePollIntervalMs: pollInterval(optional("repo-merge-poll-ms"), "repo-merge-poll-ms") ?? 600_000,
        t3StateDb: optional("t3-state-db") ?? defaultNativeT3DbPath(env),
        localHostId: optional("local-host-id") ?? (env["OSTROM_LOCAL_HOST_ID"]?.trim() || hostname()),
        ownerInteractionPollIntervalMs: pollInterval(optional("owner-interaction-poll-ms") ?? env["OSTROM_OWNER_INTERACTION_POLL_MS"], "owner-interaction-poll-ms", true) ?? 300_000,
        log: (message) => { stderr.write(`${program}: ${message}\n`); },
      };
      const semonBin = flags.get("--semon-bin");
      if (semonBin?.trim() === "") throw new UsageError("--semon-bin requires a non-empty path");
      await serve(db ?? defaultPlatformDbPath(env), path, hosts, explicitTokensDir ?? defaultT3TokenDirectory(), (httpUrl) => {
        stdout.write(json ? `${JSON.stringify({ socketPath: path, httpUrl })}\n`
          : `Listening on ${path}${httpUrl === undefined ? "" : ` and ${httpUrl}`}\n`);
      }, githubPollMs, semonBin, factory, env, {
        connectorListen: optional("connector-listen"), connectorHost: optional("connector-host"),
        httpListen: optional("http-listen"), httpTokensFile: optional("http-tokens-file"),
      });
      return 0;
    }

    if (command === "auth t3") {
      if (db !== undefined || socket !== undefined) throw new UsageError("auth t3 does not use --db or --socket");
      const pairingCode = flags.get("--pairing-code");
      if (flags.has("--browser") || !pairingCode?.trim()) {
        throw new UsageError("T3 v0.1.13 requires --pairing-code <code> to enforce read-only access");
      }
      const hosts = await loadPlatformHosts(hostsConfig ?? defaultHostsConfigPath(env));
      const host = hosts.find((entry) => entry.id === operand);
      if (host === undefined) throw new UsageError("unknown T3 host ID");
      const result = await authorizeT3(host, pairingCode, explicitTokensDir ?? defaultT3TokenDirectory());
      stdout.write(json ? `${JSON.stringify(result)}\n`
        : `Saved read-only authorization for ${result.hostId}. Expires ${result.expiresAt}.\n`);
      return 0;
    }

    if (command === "status-mcp" || command === "status-mcp-approve") {
      if (db !== undefined || (command === "status-mcp-approve" && socket !== undefined)) {
        throw new UsageError("unexpected database or socket option");
      }
      const dsn = flags.get("--oauth-dsn-file");
      if (dsn !== undefined && flags.has("--state-dir")) throw new UsageError("Choose --oauth-dsn-file or --state-dir");
      const stateDir = flags.get("--state-dir") ?? defaultStatusStateDir(env);
      if (!stateDir.trim()) throw new UsageError("--state-dir requires a non-empty path");
      if (command === "status-mcp-approve") {
        const ttl = parseNumber(flags.get("--ttl-sec"), "ttl-sec") ?? 600;
        if (!Number.isInteger(ttl) || ttl < 1 || ttl > 600) throw new UsageError("--ttl-sec must be an integer from 1 to 600");
        const code = dsn === undefined ? mintStatusApproval(stateDir, ttl) : await mintPostgresStatusApproval(openPostgres(dsn), ttl);
        stdout.write(json ? `${JSON.stringify({ code })}\n` : `${code}\n`);
        return 0;
      }
      const port = parseNumber(flags.get("--port"), "port") ?? 0;
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError("--port must be an integer from 0 to 65535");
      let publicUrl: string;
      try {
        publicUrl = statusPublicOrigin(flags.get("--public-url") ?? "");
      } catch (error) {
        throw new UsageError((error as Error).message);
      }
      const server = await startStatusMcp({ publicUrl, socketPath: socket ?? defaultPlatformSocketPath(env), port,
        ...(dsn === undefined ? { stateDir } : { postgres: openPostgres(dsn) }) });
      try {
        await waitForShutdown(() => {
          stdout.write(json ? `${JSON.stringify({ url: server.url })}\n` : `${server.url}\n`);
        });
      } finally {
        await server.close();
      }
      return 0;
    }

    if (command === "dashboard") {
      if (db !== undefined) throw new UsageError("dashboard requires a Unix socket");
      const port = parseNumber(flags.get("--port"), "port") ?? 0;
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError("--port must be an integer from 0 to 65535");
      const listenHost = (flags.get("--host") ?? env["OSTROM_DASHBOARD_HOST"])?.trim() || undefined;
      const readOnly = flags.has("--read-only") || env["OSTROM_DASHBOARD_READONLY"] === "1";
      const publicUrl = flags.get("--public-url");
      if (listenHost !== undefined && isIP(listenHost) === 0) throw new UsageError("--host must be an IP address");
      if (listenHost !== undefined && listenHost !== "127.0.0.1" && listenHost !== "::1" && publicUrl === undefined) {
        throw new UsageError("A non-loopback --host requires --public-url");
      }
      const tokenFile = flags.get("--token-file");
      const teamDomain = flags.get("--cf-access-team-domain");
      const aud = flags.get("--cf-access-aud");
      if (readOnly && flags.has("--hayek-cf-access-aud")) throw new UsageError("--read-only cannot be combined with --hayek-cf-access-aud");
      const hayekAud = readOnly ? undefined : flags.get("--hayek-cf-access-aud") ?? env["OSTROM_HAYEK_ACCESS_AUD"];
      const hayekServiceTokenCommonName = env["OSTROM_HAYEK_SERVICE_TOKEN_COMMON_NAME"]?.trim();
      const hayekTeamDomain = env["OSTROM_HAYEK_ACCESS_TEAM_DOMAIN"]?.trim() || teamDomain || env["OSTROM_CF_ACCESS_TEAM_DOMAIN"]?.trim() || undefined;
      const reviewDir = (flags.get("--review-dir") ?? env["OSTROM_REVIEW_DIR"])?.trim() || undefined;
      const decisionOrigins = (flags.get("--allowed-decision-origins") ?? env["OSTROM_ALLOWED_DECISION_ORIGINS"] ?? "").trim();
      const allowedDecisionOrigins = decisionOrigins === "" ? [] : decisionOrigins.split(",").map((origin) => origin.trim());
      if (tokenFile !== undefined && publicUrl === undefined) {
        throw new UsageError("--token-file requires --public-url");
      }
      if (hayekAud !== undefined && (hayekTeamDomain === undefined || publicUrl === undefined)) {
        throw new UsageError("Hayek Cloudflare Access requires a team domain and --public-url");
      }
      if ((aud !== undefined && teamDomain === undefined) || (teamDomain !== undefined && aud === undefined && hayekAud === undefined)) {
        throw new UsageError("--cf-access-team-domain and --cf-access-aud must be given together");
      }
      if (aud !== undefined && publicUrl === undefined) {
        throw new UsageError("--cf-access-team-domain and --cf-access-aud require --public-url");
      }
      if (allowedDecisionOrigins.length > 0 && publicUrl === undefined) {
        throw new UsageError("--allowed-decision-origins and OSTROM_ALLOWED_DECISION_ORIGINS require --public-url when set");
      }
      if (publicUrl !== undefined && tokenFile === undefined && aud === undefined) {
        throw new UsageError("--public-url requires --token-file or Cloudflare Access");
      }
      const ownerDsn = flags.get("--owner-log-dsn-file");
      if (ownerDsn !== undefined && (flags.has("--owner-log-db") || aud === undefined)) {
        throw new UsageError("--owner-log-dsn-file requires dashboard Access and excludes --owner-log-db");
      }
      const ownerLogStorage = ownerDsn === undefined
        ? { ownerLogDbPath: flags.get("--owner-log-db") ?? defaultPlatformDbPath(env) }
        : { ownerLogPostgres: { postgres: openPostgres(ownerDsn), policy: createServerWritePolicyConfig({
          ownerEmails: (env["OSTROM_M4_OWNER_EMAILS"] ?? "").split(",").filter((email) => email.trim()),
          ownerSub: env["OSTROM_M4_OWNER_SUB"] ?? await readOwnerSubPin(
            env["OSTROM_M4_OWNER_SUB_FILE"] ?? join(dirname(defaultPlatformDbPath(env)), "owner-sub.pin")),
        }) } };
      const dashboard = await startPlatformDashboard({
        socketPath: socket ?? defaultPlatformSocketPath(env), port, readOnly, allowedDecisionOrigins,
        ...ownerLogStorage, ownerLogOptions: { env },
        ...(listenHost !== undefined ? { listenHost } : {}),
        ...(publicUrl !== undefined ? { publicUrl } : {}),
        ...(tokenFile !== undefined ? { tokenFile } : {}),
        ...(reviewDir !== undefined ? { reviewDir: resolve(reviewDir) } : {}),
        ...(teamDomain !== undefined && aud !== undefined ? { cfAccess: { teamDomain, aud } } : {}),
        ...(hayekTeamDomain !== undefined && hayekAud !== undefined ? { hayekAccess: { teamDomain: hayekTeamDomain, aud: hayekAud } } : {}),
        ...(hayekServiceTokenCommonName ? { hayekServiceTokenCommonName } : {}),
      });
      try {
        await waitForShutdown(() => {
          stdout.write(json ? `${JSON.stringify({ url: dashboard.url })}\n` : `${dashboard.url}\n`);
        });
      } finally {
        await dashboard.close();
      }
      return 0;
    }

    if (db !== undefined && socket !== undefined) throw new UsageError("choose --db or --socket");
    if (apiUrl !== undefined && (db !== undefined || socket !== undefined)) throw new UsageError("API URL cannot be combined with --db or --socket");
    const managerControl = command === "manager pause" || command === "manager resume";
    if (managerControl && (db !== undefined || apiUrl !== undefined)) throw new UsageError(`${command} requires the platform daemon's Unix socket`);
    const socketPath = socket ?? defaultPlatformSocketPath(env);
    const remoteHttp = unified && !managerControl && apiUrl === undefined && db === undefined && socket === undefined
      ? remoteHttpTransport(socketPath, env) : undefined;
    const transport = remoteHttp === undefined ? { apiUrl, tokenFile } : { ...remoteHttp };
    if (command === "mcp") {
      const store = db === undefined ? undefined : PlatformStore.open(db, loadPlatformDisplayConfig(env));
      try {
        const handler = createOperatorMcpHandler({ store, socketPath: socket, local: flags.has("--local"), env, ssh, ...transport });
        await runStdioMcp(handler, { input: stdin, output: stdout });
        return 0;
      } finally {
        store?.close();
      }
    }
    const headers = platformCallerHeaders("cli", env);
    if (command === "goal audit-drift") {
      if (flags.has("--judge-config") && flags.get("--judge-config")?.trim() === "") throw new UsageError("--judge-config requires a non-empty path");
      const judgeConfig = flags.get("--judge-config");
      const request = { dryRun: flags.has("--dry-run"), ...(judgeConfig === undefined ? {} : { judgeConfig: resolve(judgeConfig) }) };
      const path = "/v1/goals/audit-drift";
      if (db === undefined) {
        const result = await new PlatformApiClient(socketPath, transport).request("POST", path, request, headers);
        stdout.write(`${JSON.stringify(result)}\n`);
        return 0;
      }
      const auditStore = PlatformStore.open(db, loadPlatformDisplayConfig(env));
      try {
        const result = await dispatchPlatformRequest(auditStore, "POST", path, async () => request, undefined, undefined, { headers, env });
        stdout.write(`${JSON.stringify(result.body)}\n`);
        return 0;
      } finally {
        auditStore.close();
      }
    }
    if (command === "pilot-attempts record" && db !== undefined) throw new UsageError("pilot-attempts record requires the platform socket");
    if (command === "plan draft" && db !== undefined) throw new UsageError("plan draft requires the platform socket");
    if (command === "owner-interactions collect") {
      if (db !== undefined || socket !== undefined) throw new UsageError("owner-interactions collect does not use --db or --socket");
      const { optional, required } = flagReaders(flags);
      const path = optional("t3-db") ?? defaultNativeT3DbPath(env);
      const host = required("host");
      const data = flags.has("--pilot-attempts") ? readNativeT3OwnerInteractions(path, host, undefined, "pilot")
        : readNativeT3OwnerInteractions(path, host);
      stdout.write(`${JSON.stringify(data)}\n`);
      return 0;
    }
    if (command === "spend query-semon") {
      const bin = flags.get("--semon-bin") ?? "semon";
      if (bin.trim() === "") throw new UsageError("--semon-bin requires a non-empty path");
      stdout.write(`${JSON.stringify(await querySemonTeamRollups(bin, new Date()))}\n`);
      return 0;
    }
    if (command === "semon sync") {
      const { optional, required } = flagReaders(flags);
      const options = { baseUrl: required("base-url"), tokenFile: resolve(required("token-file")), endpoints: optional("endpoints") };
      const sync = async () => {
        if (flags.has("--dry-run")) return dryRunSemonAnalytics(options, fetcher);
        if (db === undefined) return new PlatformApiClient(socketPath, transport).request("POST", "/v1/semon/sync", options, headers);
        const store = PlatformStore.open(db);
        try {
          const result = await dispatchPlatformRequest(store, "POST", "/v1/semon/sync", async () => options,
            undefined, undefined, { headers, env, semonFetch: fetcher });
          return result.body;
        } finally {
          store.close();
        }
      };
      const data = await sync();
      stdout.write(`${json ? JSON.stringify(data) : inspect(data, { depth: null, colors: false })}\n`);
      return 0;
    }
    const implicitTransport = db === undefined && socket === undefined;
    if (command === "roster snapshot") {
      if (db !== undefined) throw new UsageError("roster snapshot uses the Ostrom API socket or URL");
      const etag = flags.get("--if-none-match");
      if (etag !== undefined) {
        try {
          if (etag.trim() === "") throw new Error();
          validateHeaderValue("if-none-match", etag);
        } catch {
          throw new UsageError("--if-none-match requires a valid non-empty HTTP header value");
        }
      }
      if (apiUrl !== undefined && tokenFile === undefined) throw new UsageError("an API URL requires an API token file");
      if (argv.some((arg) => arg === "--api-url" || arg.startsWith("--api-url=")) && apiUrl !== undefined) {
        try { parseHttpApiUrl(apiUrl); } catch (error) { throw new UsageError((error as Error).message); }
      }
      const remoteSnapshot = unified && apiUrl === undefined && implicitTransport ? remoteTransport(socketPath, env, ssh) : undefined;
      if (remoteSnapshot) {
        const result = remoteSnapshot(argv, "", undefined, { limits: { timeout: 5_000, maxBuffer: rosterSnapshotMaxBytes } });
        if (result.status === 3) return 3;
        if (result.status !== 0) throw new Error(result.stderr.trim() || "remote roster snapshot failed");
        if (Buffer.byteLength(result.stdout) > rosterSnapshotMaxBytes) throw new Error(`roster snapshot exceeds ${rosterSnapshotMaxBytes} bytes`);
        stdout.write(result.stdout);
      } else {
        const bytes = await new PlatformApiClient(socketPath, transport).requestRosterSnapshot(etag);
        if (bytes === null) return 3;
        stdout.write(bytes);
      }
      return 0;
    }
    const remote = unified && apiUrl === undefined && implicitTransport && remoteCommands.has(command)
      ? remoteTransport(socketPath, env, ssh)
      : undefined;
    const sessionThread = unified ? env["T3CODE_THREAD_ID"]?.trim() : undefined;
    const feedRequest = laneFeedRequest(command, operand, flags, env);
    if (remote !== undefined && (command === "decision create" || command === "decision resolve") && !sessionThread) {
      throw new UsageError("T3CODE_THREAD_ID is required for remote decision writes");
    }
    let ownerRequest: GoalSelfRequest | undefined;
    let decisionSelfRequest: Record<string, unknown> | undefined;
    if (implicitTransport && (sessionThread || remote) && (command === "goal set" || command === "goal complete")) {
      if (!sessionThread) throw new UsageError("T3CODE_THREAD_ID is required for remote goal writes");
      ownerRequest = goalSelfRequest(command === "goal set" ? "set" : "complete", operand, flags, sessionThread);
    } else if (unified && (command === "goal-self set" || command === "goal-self complete")) {
      ownerRequest = goalSelfRequest(command === "goal-self set" ? "set" : "complete", operand, flags, sessionThread);
    } else if (unified && command === "goal-self --stdin-json") {
      ownerRequest = await readGoalSelfRequest(stdin);
      if (sessionThread && ownerRequest.callerThread !== sessionThread) {
        throw new UsageError("callerThread must match T3CODE_THREAD_ID");
      }
    }
    if (remote !== undefined && sessionThread && command === "decision create") {
      const { optional, required } = flagReaders(flags);
      decisionSelfRequest = {
        action: "create", callerThread: sessionThread, title: required("title"), authority: required("authority"),
        category: required("category"), urgency: required("urgency"), recommendation: required("recommendation"),
        requestedBy: optional("requested-by"), laneSlug: optional("lane"),
        evidence: parseJson(optional("evidence"), "evidence"), options: parseJson(optional("options"), "options"),
        expiresAt: optional("expires-at"),
      };
      if (decisionSelfRequest["requestedBy"] === undefined) delete decisionSelfRequest["requestedBy"];
    }
    if (remote !== undefined && sessionThread && command === "decision resolve") {
      const { optional } = flagReaders(flags);
      const status = optional("status") ?? "resolved";
      if (status !== "resolved" && status !== "retracted") throw new UsageError("--status must be resolved or retracted");
      decisionSelfRequest = { action: "resolve", id: operand, callerThread: sessionThread, status, note: optional("note") };
    }
    if (remote !== undefined) {
      let remoteArgv = argv;
      let remoteSession = command === "message send" || command === "message ack" || command === "message list" ? sessionThread : undefined;
      let remoteHeaders = command === "message send" || command === "message ack" || command === "message list"
        ? { callerEnvironment: headers["x-ostrom-caller-environment"] } : undefined;
      if (command === "message send" && !flags.has("--body")) {
        const bodyText = await text(stdin);
        remoteArgv = [...argv, "--body", bodyText];
      }
      const checkpointEnvironment = feedRequest?.command === "checkpoint-self" ? headers["x-ostrom-caller-environment"] : undefined;
      const result = feedRequest !== undefined
        ? remote([...(json ? ["--json"] : []), feedRequest.command, "--stdin-json"], `${JSON.stringify(feedRequest.body)}\n`,
          checkpointEnvironment === undefined ? undefined : feedRequest.body.callerThread, { callerEnvironment: checkpointEnvironment })
        : decisionSelfRequest !== undefined
        ? remote([...(json ? ["--json"] : []), "decision-self", "--stdin-json"], `${JSON.stringify(decisionSelfRequest)}\n`)
        : ownerRequest === undefined
          ? remote(remoteArgv, "", command === "decision link-goal" || command === "friction add" || command === "friction update"
            || command === "lane set" || command === "lane move" ? sessionThread : remoteSession,
            command === "lane move" ? { callerEnvironment: headers["x-ostrom-caller-environment"] } : remoteHeaders)
          : remote([...(json ? ["--json"] : []), "goal-self", "--stdin-json"], `${JSON.stringify(ownerRequest)}\n`);
      stdout.write(result.stdout);
      stderr.write(result.stderr);
      return result.status ?? 1;
    }

    const store = db === undefined ? undefined : PlatformStore.open(db, loadPlatformDisplayConfig(env));
    try {
      const client = new PlatformApiClient(socketPath, transport);
      const call: Call = store === undefined
        ? (method, path, data) => client.request(method, path, data, headers)
        : async (method, path, data) => (await dispatchPlatformRequest(store, method, path, async () => data,
          undefined, undefined, { headers, env })).body;
      let result: Result;
      if (command === "adoption collect") {
        result = await collectAdoption(call, flags, env, fetcher, (options) => {
          if (store !== undefined) return syncKirznerAdoption(store, options, env, fetcher);
          return client.request<Awaited<ReturnType<typeof syncKirznerAdoption>>>("POST", collectKirznerSocketPath, options, headers);
        }, (configFile, capturedAt) => {
          if (store !== undefined) return syncFeedPublications(store, configFile, capturedAt, env, fetcher);
          return client.request<Awaited<ReturnType<typeof syncFeedPublications>>>("POST", collectFeedsSocketPath, { configFile, capturedAt }, headers);
        });
      } else if (feedRequest !== undefined) {
        result = { data: await callLaneFeedSelf(call, feedRequest.command, feedRequest.body) };
      } else if (ownerRequest !== undefined) {
        result = { data: await callGoalSelf(call, ownerRequest) };
      } else {
        result = await execute(call, command, operand, flags, stdin, env);
      }
      const isRead = result.read || readCommands.has(command);
      const completeOutput = command === "lane checkin" || command === "current state" || command === "roster peers"
        || (json && (command === "control-model health" || command === "eta report"
          || command === "product list" || command === "product show" || command === "plan list" || command === "plan show"));
      const bounded = isRead && !completeOutput && !flags.has("--full") && !flags.has("--limit");
      const { output, shortened } = cliOutput(result, json, bounded);
      stdout.write(`${output}\n`);
      if (shortened) stderr.write("Read output shortened to 20 KiB. Use filters to narrow the results.\n");
      return result.exitCode ?? 0;
    } finally {
      store?.close();
    }
  } catch (error) {
    if (usingPostgres && !(error instanceof UsageError)) error = new Error("PostgreSQL service failed. Check private database and identity configuration.");
    const message = (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/g, " ");
    const failure = error instanceof UsageError
      ? new PlatformApiError(400, message, "invalid_usage", `Run ${program} --help for command syntax.`)
      : apiError(error);
    stderr.write(json ? `${JSON.stringify({ ...failure.payload(), error: message })}\n` : `${program}: ${message}\n`);
    return error instanceof UsageError ? 2 : 1;
  } finally {
    await database?.end({ timeout: 5 });
  }
}

export function runOstromCli(argv: readonly string[], io: OstromIO = {}): Promise<number> {
  return runCli(argv, "ostrom", io);
}

export function runPlatformCli(argv: readonly string[], io: CliIO = {}): Promise<number> {
  return runCli(argv, "ostrom-platform", io);
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  return runPlatformCli(argv);
}

if (import.meta.main) process.exitCode = await main();
